import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONFIG_FILENAME,
  CURRENT_SCHEMA_VERSION,
  DEPRECATED_KEYS,
  isAllowed,
  isReadOnlyDiagnostics,
  KNOWN_CONFIG_KEYS,
  LOCAL_CONFIG_FILENAME,
  legacyMigrationSkippedWarning,
  loadYawMcpConfig,
  type Profile,
  profileAllows,
  READONLY_DIAGNOSTICS_ENV,
  toProfile,
} from "../config-loader.js";
import { CONFIG_DIRNAME } from "../paths.js";

// Repo-relative path to the shipped schema: this file lives in src/tests/,
// the schema in schemas/ at the repo root.
const SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas");

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  // realpathSync both roots: the loader resolves paths physically, so on
  // macOS -- where os.tmpdir() sits under the /var -> /private/var symlink --
  // a logical `join(synthCwd, CONFIG_DIRNAME)` in an assertion never
  // byte-matches the /private/var spelling the loader returns.
  synthHome = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-cfg-home-")));
  // synthCwd lives INSIDE synthHome so walk-up terminates at the
  // synthetic home boundary rather than escaping past tmpdir into the
  // real user dir — where a real ~/.yaw-mcp/ on dev machines would
  // otherwise get claimed as the project config and leak into assertions.
  synthCwd = realpathSync(mkdtempSync(join(synthHome, "cwd-")));
});

afterEach(() => {
  // One rm is enough: synthCwd is created INSIDE synthHome, so the recursive
  // removal above already took it (a second rmSync on it was a no-op).
  rmSync(synthHome, { recursive: true, force: true });
});

// Writes <root>/.yaw-mcp/<filename> with the given JSON object.
function writeConfig(root: string, filename: string, obj: unknown): string {
  const dir = join(root, CONFIG_DIRNAME);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, filename);
  writeFileSync(p, JSON.stringify(obj, null, 2));
  return p;
}

function writeConfigRaw(root: string, filename: string, body: string): string {
  const dir = join(root, CONFIG_DIRNAME);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, filename);
  writeFileSync(p, body);
  return p;
}

describe("loadYawMcpConfig — defaults", () => {
  it("returns defaults when no files exist", async () => {
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.loadedFiles).toEqual([]);
    // ENOENT is the normal case for every scope a user hasn't configured;
    // warning on it would make `doctor` noisy for everyone (contrast: the
    // unreadable-file test in the fail-open block, which must warn).
    expect(r.warnings).toEqual([]);
    expect(r.projectConfigDir).toBeNull();
    expect(r.servers).toBeUndefined();
    expect(r.blocked).toBeUndefined();
  });
});

// `token` / `apiBase` used to drive the hosted backend. They are now inert,
// but the deprecation is SOFT: an existing config carrying either key must
// still load (allow/deny lists and installNudge intact) and must surface a
// warning telling the user to delete the key and revoke the PAT.
describe("loadYawMcpConfig — deprecated token / apiBase keys", () => {
  it("still loads a config carrying a token, and warns instead of failing", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, {
      version: 1,
      token: "mcp_pat_global_aaaa",
      servers: ["github"],
      blocked: ["slack"],
      installNudge: true,
    });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });

    // The file loaded: every non-deprecated field survived.
    expect(r.loadedFiles.map((f) => f.scope)).toEqual(["global"]);
    expect(r.servers).toEqual(["github"]);
    expect(r.blocked).toEqual(["slack"]);
    expect(r.installNudge).toBe(true);

    const w = r.warnings.find((x) => x.includes("'token'"));
    expect(w).toBeDefined();
    // Says what changed, where to fix it, and that the token is inert: the
    // service that issued it is retired, so there is no revoke step to send
    // the user looking for.
    expect(w).toMatch(/no longer used/);
    expect(w).toMatch(/local-only/);
    expect(w).toContain(join(synthHome, CONFIG_DIRNAME, CONFIG_FILENAME));
    expect(w).toMatch(/nowhere left to revoke that PAT: the hosted service that issued it is retired/);
    expect(w).not.toMatch(/at its source/);
  });

  it("warns for apiBase, without the PAT clause", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { apiBase: "https://corp.example" });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    const w = r.warnings.find((x) => x.includes("'apiBase'"));
    expect(w).toBeDefined();
    expect(w).toMatch(/no longer used/);
    expect(w).not.toMatch(/PAT/);
  });

  it("folds both keys into a single warning", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { token: "mcp_pat_aaaa", apiBase: "https://corp.example" });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("'token' and 'apiBase'");
    expect(r.warnings[0]).toMatch(/nowhere left to revoke that PAT/);
  });

  it("warns per file, so every scope holding a stale key gets named", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { token: "mcp_pat_global_aaaa" });
    writeConfig(synthCwd, CONFIG_FILENAME, { apiBase: "https://project.example" });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings.some((w) => w.includes(join(synthHome, CONFIG_DIRNAME)))).toBe(true);
    expect(r.warnings.some((w) => w.includes(join(synthCwd, CONFIG_DIRNAME)))).toBe(true);
  });

  it("warns on key PRESENCE, not on a usable value (an empty token still needs deleting)", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { token: "" });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("'token'"))).toBe(true);
  });

  it("does not warn for a config with no deprecated keys", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { version: 1, servers: ["github"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings).toEqual([]);
  });

  // A plaintext, non-loopback apiBase used to be rejected by validateApiBase.
  // It is now just another deprecated key: no URL validation, no throw --
  // nothing dials it. The env override (YAW_MCP_URL) is likewise inert; it
  // must not throw either, since nothing reads it any more.
  it("never throws on an unusable apiBase, and leaves the retired YAW_MCP_URL env var wholly inert", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { apiBase: "not a url at all" });
    const fromFile = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(fromFile.warnings.some((w) => w.includes("'apiBase'"))).toBe(true);

    // `resolves.toBeDefined()` alone could not fail -- the loader has never
    // read opts.env, so it asserted nothing about YAW_MCP_URL. Pin the real
    // contract instead: the env load must be INDISTINGUISHABLE from the
    // no-env one, and must not echo the value into a warning.
    const fromEnv = await loadYawMcpConfig({
      cwd: synthCwd,
      home: synthHome,
      env: { YAW_MCP_URL: "http://example.com" },
    });
    expect(fromEnv.warnings).toEqual(fromFile.warnings);
    expect(fromEnv.servers).toEqual(fromFile.servers);
    expect(fromEnv.blocked).toEqual(fromFile.blocked);
    expect(fromEnv.loadedFiles.map((f) => f.scope)).toEqual(fromFile.loadedFiles.map((f) => f.scope));
    expect(fromEnv.warnings.some((w) => w.includes("example.com"))).toBe(false);
  });
});

describe("loadYawMcpConfig — JSONC support", () => {
  it("strips line + block comments before parsing", async () => {
    writeConfigRaw(
      synthHome,
      CONFIG_FILENAME,
      `{
  // user-global config with comments
  "version": 1,
  "servers": ["github"], /* end-of-line block */
  "blocked": ["slack"]
}`,
    );
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["github"]);
    expect(r.blocked).toEqual(["slack"]);
    expect(r.warnings).toEqual([]);
  });
});

describe("loadYawMcpConfig — schema versioning", () => {
  it("warns when a file declares a newer schema version than this yaw-mcp supports", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { version: CURRENT_SCHEMA_VERSION + 1, servers: ["github"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["github"]);
    expect(r.warnings.some((w) => w.includes("schema version"))).toBe(true);
  });

  it("loads silently when version is current or absent", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { version: CURRENT_SCHEMA_VERSION, servers: ["x"] });
    const r1 = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r1.warnings).toEqual([]);
    // Also guards the absent-key side of the non-number regression below: a
    // missing version must not trigger the "'version' must be a number" warning.
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["x"] });
    const r2 = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r2.warnings).toEqual([]);
  });

  // Regression: a PRESENT but wrong-typed version collapsed to undefined and
  // skipped the newer-schema check entirely, so `"version": "2"` -- the
  // likeliest hand-edit typo in a file whose every other value is a string --
  // produced total silence for the one user who most needed the upgrade hint.
  it("warns when version is present but not a number", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { version: "2", servers: ["x"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    // Still loads: the rest of the file is usable, same soft-failure stance
    // as every other malformed field here.
    expect(r.servers).toEqual(["x"]);
    const w = r.warnings.find((x) => x.includes("'version' must be a number"));
    expect(w).toBeDefined();
    expect(w).toContain("found string");
    // And it is not ALSO reported as an unknown key.
    expect(r.warnings.some((x) => x.includes("unknown key"))).toBe(false);
  });
});

// The shipped JSON schema (schemas/yaw-mcp.config.v1.json) is
// additionalProperties:false and is fetched by editors over its raw
// GitHub URL, so it is a second, USER-VISIBLE spelling of the key list this
// loader enforces. Nothing in the repo referenced it and no test touched it,
// so a key added on one side only would have shown up as "invalid config" in
// the user's editor while loading fine -- or the reverse.
describe("shipped config JSON schema", () => {
  interface SchemaProperty {
    type?: string;
    minimum?: number;
    deprecated?: boolean;
    uniqueItems?: boolean;
    items?: { type?: string; minLength?: number };
  }
  const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, "yaw-mcp.config.v1.json"), "utf8")) as {
    additionalProperties?: boolean;
    properties?: Record<string, SchemaProperty>;
  };

  it("declares exactly the keys the loader knows, plus the deprecated ones it still tolerates", () => {
    // Deprecated keys stay in the schema on purpose: with
    // additionalProperties:false, removing them would mark every existing
    // user config invalid. They are warned about, not rejected, here too.
    const expected = [...KNOWN_CONFIG_KEYS, ...DEPRECATED_KEYS].sort();
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual(expected);
  });

  it("stays additionalProperties:false, which is what makes the key list a contract", () => {
    expect(schema.additionalProperties).toBe(false);
  });

  // Key NAMES alone were the whole contract, so every declared TYPE and
  // CONSTRAINT could drift from the loader without a failure. Pin the shapes
  // too. Where the loader is deliberately more lenient than the schema, the
  // gap is named here rather than left implicit -- the schema is the
  // editor-facing contract, the loader is soft-failing by design:
  //   - `version`: schema says integer >= 1; the loader accepts any number
  //     and only compares it against CURRENT_SCHEMA_VERSION.
  //   - `token` / `apiBase`: schema says string; the loader triggers its
  //     deprecation warning on key PRESENCE at any type.
  //   - `servers` / `blocked`: schema says uniqueItems; the loader does not
  //     dedupe `servers` (`blocked` unions through a Set, so it does).
  // The `items` assertions are deliberately per-keyword rather than a deep
  // equality, so ADDING a constraint (a namespace `pattern`, say) does not
  // fail here while REMOVING minLength/type still does.
  it("pins the declared type and constraints of every property, not just the key names", () => {
    const props = schema.properties ?? {};
    expect(props.$schema?.type).toBe("string");
    expect(props.version?.type).toBe("integer");
    expect(props.version?.minimum).toBe(1);
    expect(props.installNudge?.type).toBe("boolean");
    for (const key of DEPRECATED_KEYS) {
      expect(props[key]?.type).toBe("string");
      // The `deprecated` annotation is what makes an editor grey the key out;
      // without it the retained property reads as current.
      expect(props[key]?.deprecated).toBe(true);
    }
    for (const field of ["servers", "blocked"]) {
      expect(props[field]?.type).toBe("array");
      expect(props[field]?.uniqueItems).toBe(true);
      expect(props[field]?.items?.type).toBe("string");
      expect(props[field]?.items?.minLength).toBe(1);
    }
  });
});

describe("loadYawMcpConfig — bad files are reported as policy errors", () => {
  it("malformed JSON in a local file is a policy error, and the other files still load", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["github"] });
    writeConfigRaw(synthCwd, LOCAL_CONFIG_FILENAME, "{ this is not json");
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["github"]);
    expect(r.loadedFiles.map((f) => f.scope)).toEqual(["global"]);
    expect(r.warnings.some((w) => w.includes("invalid JSON"))).toBe(true);
    expect(r.policyErrors?.[0]?.path).toBe(join(synthCwd, CONFIG_DIRNAME, LOCAL_CONFIG_FILENAME));
  });

  // V8's JSON.parse message quotes ~10 characters of source around the bad
  // token, and an unquoted pasted secret is such a token: the warning gets a
  // line:column and nothing of the source.
  it("an unquoted value in a malformed config file never reaches the warning", async () => {
    const token = "zq9Xv7Kp2Lm4Rt8Wn3Yb6Hc1Jd5Fg0";
    writeConfigRaw(synthCwd, LOCAL_CONFIG_FILENAME, `{\n  "servers": [${token}]\n}\n`);
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    const warning = r.warnings.find((w) => w.includes("invalid JSON")) ?? "";
    expect(warning).toContain("at line 2, column 15");
    for (let i = 0; i + 4 <= token.length; i++) expect(warning).not.toContain(token.slice(i, i + 4));
  });

  // The log("warn") line on stderr carries the path and the position only:
  // the JSON.parse message (with its slice of source) must not ride along.
  it("an unquoted value in a malformed config file never reaches stderr", async () => {
    const token = "zq9Xv7Kp2Lm4Rt8Wn3Yb6Hc1Jd5Fg0";
    writeConfigRaw(synthCwd, LOCAL_CONFIG_FILENAME, `{\n  "servers": [${token}]\n}\n`);
    const written: string[] = [];
    // Pinned: logger.ts resolves LOG_LEVEL from process.env per call, so an
    // ambient LOG_LEVEL=error would drop the warn line this test reads.
    vi.stubEnv("LOG_LEVEL", "warn");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
    const stderr = written.join("");
    expect(stderr).toContain("at line 2, column 15");
    for (let i = 0; i + 4 <= token.length; i++) expect(stderr).not.toContain(token.slice(i, i + 4));
  });

  it("warns when a config file exists but cannot be READ (not just when it won't parse)", async () => {
    // A config.json that is really a DIRECTORY reads as EISDIR on every
    // platform -- the portable stand-in for the field case (a root-owned
    // 0600 ~/.yaw-mcp/config.json left by a sudo-run install or a restored
    // backup, which reads EACCES). The lists in it cannot be known, so it is
    // a policy error rather than an absent file.
    const cfgPath = join(synthHome, CONFIG_DIRNAME, CONFIG_FILENAME);
    mkdirSync(cfgPath, { recursive: true });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.loadedFiles).toEqual([]);
    expect(r.servers).toBeUndefined();
    const w = r.warnings.find((x) => x.includes("could not be read"));
    expect(w).toBeDefined();
    expect(w).toContain(cfgPath);
    expect(r.policyErrors?.[0]?.path).toBe(cfgPath);
  });

  it("non-object root is a policy error", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify(["not", "an", "object"]));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.loadedFiles).toEqual([]);
    expect(r.warnings.some((w) => w.includes("must be a JSON object"))).toBe(true);
    expect(r.policyErrors).toHaveLength(1);
  });
});

describe("loadYawMcpConfig — servers/blocked merging", () => {
  // Each project list names one namespace the global list leaves out ("x",
  // "z"): with a subset alone, a pickServers that REPLACED the global list
  // with the project one would pass too. Intersecting drops it, and says so.
  it("project allow-list narrows global: an entry outside it is dropped, with a warning", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["a", "b"] });
    writeConfig(synthCwd, CONFIG_FILENAME, { servers: ["b", "x"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["b"]);
    expect(r.warnings.some((w) => w.includes("'x'") && w.includes("can only narrow"))).toBe(true);
  });

  it("local allow-list wins over project, within global", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["a", "c"] });
    writeConfig(synthCwd, CONFIG_FILENAME, { servers: ["a"] });
    writeConfig(synthCwd, LOCAL_CONFIG_FILENAME, { servers: ["c", "z"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["c"]);
    expect(r.warnings.some((w) => w.includes("'z'") && w.includes("can only narrow"))).toBe(true);
  });

  it("blocked unions across all scopes", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { blocked: ["a", "b"] });
    writeConfig(synthCwd, CONFIG_FILENAME, { blocked: ["b", "c"] });
    writeConfig(synthCwd, LOCAL_CONFIG_FILENAME, { blocked: ["d"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect((r.blocked ?? []).sort()).toEqual(["a", "b", "c", "d"]);
  });
});

describe("loadYawMcpConfig — non-string servers/blocked entries (fix F1)", () => {
  it("an all-invalid servers array is a policy error and allows nothing", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["github"] });
    writeConfigRaw(synthCwd, LOCAL_CONFIG_FILENAME, JSON.stringify({ servers: [123, { namespace: "x" }] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual([]);
    expect(r.policyErrors?.[0]?.message).toContain("'servers' has 2 non-string or empty entries");
    expect(isAllowed(r, "github")).toBe(false);
  });

  it("a non-string entry beside valid ones is a policy error", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ servers: ["github", 123, "slack"] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["github", "slack"]);
    expect(r.warnings.some((w) => w.includes("'servers' has 1 non-string or empty entry"))).toBe(true);
    expect(isAllowed(r, "github")).toBe(false);
  });

  it("blank entries are a policy error", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ servers: ["github", "", "  "] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["github"]);
    expect(r.warnings.some((w) => w.includes("'servers' has 2 non-string or empty entries"))).toBe(true);
    expect(r.policyErrors).toHaveLength(1);
  });

  it("warns on an unknown top-level key instead of ignoring it silently", async () => {
    // A typo like "blocke" was a silent no-op that fails OPEN to allow-all;
    // the shipped schema is additionalProperties:false.
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ blocke: ["slack"], $schema: "x" }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blocked).toBeUndefined();
    const w = r.warnings.find((x) => x.includes("unknown key 'blocke'"));
    expect(w).toBeDefined();
    // Exactly ONE unknown key: $schema is the editor pointer the schema
    // itself allows, so it must not appear as an unknown key (the singular
    // "key" and the absence of a quoted '$schema' pin that).
    expect(w).toMatch(/unknown key 'blocke' ignored/);
    expect(w).not.toContain("'$schema'");
  });

  it("a bare user-global { servers: [] } is the token-era installer scaffold and is healed (key removed on disk, servers undefined)", async () => {
    // Pre-1.0 `yaw-mcp install` seeded ~/.yaw-mcp/config.json with
    // { version, token }; an empty `servers` in it was a harmless no-op
    // until the fail-closed policy change made "Set means set" -- upgrading
    // installs then lost every server with no warning. The loader heals the
    // machine-written shape: key removed from disk and memory, before any
    // policy evaluation.
    const p = writeConfigRaw(
      synthHome,
      CONFIG_FILENAME,
      JSON.stringify({ version: 1, token: "mcp_pat_aaaa", servers: [] }),
    );
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toBeUndefined();
    expect(isAllowed(r, "github")).toBe(true);
    // Healed on disk: the key is gone from the file itself.
    expect(readFileSync(p, "utf8")).not.toContain('"servers"');
    // The scaffold's token still gets its deprecation warning -- the heal
    // removes the empty allow-list, not the user's cleanup task.
    expect(r.warnings.some((x) => x.includes("'token'"))).toBe(true);
  });

  it("a bare user-global { servers: [] } with NO other keys is also healed (install never wrote one, but the shape has no human marker)", async () => {
    const p = writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ servers: [] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toBeUndefined();
    expect(isAllowed(r, "github")).toBe(true);
    expect(readFileSync(p, "utf8")).not.toContain('"servers"');
  });

  it("the heal is announced in warnings, once, with the way to keep a deliberate empty list", async () => {
    // The heal turns "allow nothing" into "allow everything" on disk, and a
    // hand-written bare { servers: [] } has the same shape as the scaffold.
    // An info log alone never reaches doctor or mcp_connect_health, so the
    // person who meant the lockdown would not be told it was removed.
    const p = writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ servers: [] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    const healWarnings = r.warnings.filter((x) => x.includes("removed an empty 'servers' list"));
    expect(healWarnings).toHaveLength(1);
    expect(healWarnings[0]).toContain(p);
    expect(healWarnings[0]).toContain('"blocked": []');
    // One-time: the key is gone, so the next load has nothing to announce.
    const again = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(again.warnings.some((x) => x.includes("removed an empty 'servers' list"))).toBe(false);
  });

  it("the spelling the heal warning recommends really does survive the heal", async () => {
    const p = writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ servers: [], blocked: [] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual([]);
    expect(isAllowed(r, "github")).toBe(false);
    expect(readFileSync(p, "utf8")).toContain('"servers"');
    expect(r.warnings.some((x) => x.includes("removed an empty 'servers' list"))).toBe(false);
  });

  it("a hand-authored empty allow-list (any other key present) is preserved and still allows nothing", async () => {
    // The fail-closed semantics are untouched for a file a person wrote:
    // any key beyond the scaffold's own (`$schema`, `blocked`, `blockedTools`,
    // `installNudge`, ...) marks the empty list as deliberate.
    writeConfig(synthHome, CONFIG_FILENAME, { $schema: "https://example.com/schema.json", servers: [] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual([]);
    expect(isAllowed(r, "github")).toBe(false);
    expect(readFileSync(join(synthHome, CONFIG_DIRNAME, CONFIG_FILENAME), "utf8")).toContain('"servers"');
  });

  it("a project-scope empty allow-list is preserved (only the user-global file heals)", async () => {
    writeConfig(synthCwd, CONFIG_FILENAME, { servers: [] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual([]);
    expect(isAllowed(r, "github")).toBe(false);
  });

  it("a populated global allow-list is untouched by the heal", async () => {
    const p = writeConfig(synthHome, CONFIG_FILENAME, { version: 1, servers: ["github"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["github"]);
    expect(readFileSync(p, "utf8")).toContain('"servers"');
  });

  it("a read-only diagnostic load reports the scaffold without editing the file", async () => {
    const p = writeConfigRaw(
      synthHome,
      CONFIG_FILENAME,
      JSON.stringify({ version: 1, token: "mcp_pat_aaaa", servers: [] }),
    );
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {}, readOnly: true });
    expect(r.servers).toEqual([]);
    expect(r.warnings.some((x) => x.includes("'token'"))).toBe(true);
    expect(r.warnings.some((x) => x.includes("removed an empty 'servers' list"))).toBe(false);
    expect(readFileSync(p, "utf8")).toContain('"servers"');
  });
});

// filterStringArray runs on the BLOCKED field too. A damaged deny-list cannot be
// read as "deny less", so it refuses spawns exactly as a damaged allow-list does.
describe("loadYawMcpConfig — non-string blocked entries (fix F1, blocked field)", () => {
  it("a non-string entry beside valid ones is a policy error", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ blocked: ["slack", 42] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blocked).toEqual(["slack"]);
    expect(r.warnings.some((w) => w.includes("'blocked' has 1 non-string or empty entry"))).toBe(true);
    expect(r.policyErrors).toHaveLength(1);
  });

  it("an all-invalid blocked array is a policy error", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ blocked: [123] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blocked).toEqual([]);
    expect(isAllowed(r, "anything")).toBe(false);
  });

  it("a policyProblem message stays OUT of policyWarnings (it is already an error)", async () => {
    // The old fold (each policyErrors message copied into policyWarnings) made
    // every refusal surface print the broken file's message twice unless it
    // deduped (#230). The loader now keeps the two arrays disjoint: the error
    // reaches `warnings` and `policyErrors`, which the refusal surfaces print
    // directly; policyWarnings is unknown-keys only.
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ blocked: ["slack", 42] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    const message = r.policyErrors?.[0]?.message;
    expect(message).toBeDefined();
    expect(r.warnings).toContain(message);
    expect(r.policyWarnings).toBeUndefined();
    expect(toProfile(r)?.policyWarnings).toBeUndefined();
    // Still a policy ERROR: removing the fold never softened the refusal.
    expect(r.policyErrors).toHaveLength(1);
    expect(isAllowed(r, "slack")).toBe(false);
  });

  it("a genuinely empty blocked array is preserved (explicit, not all-invalid)", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { blocked: [] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blocked).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.policyErrors).toBeUndefined();
  });
});

// A field that is PRESENT but not an array at all: `"servers": "github"`,
// written to lock a session down to one server, must not leave it unrestricted.
describe("loadYawMcpConfig — non-array servers/blocked field", () => {
  it("reports a string 'servers' as a policy error", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ servers: "github" }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toBeUndefined();
    const w = r.warnings.find((x) => x.includes("'servers' must be an array"));
    expect(w).toBeDefined();
    expect(w).toContain("found string");
    expect(isAllowed(r, "github")).toBe(false);
    // The rest of the file still loads.
    expect(r.loadedFiles.map((f) => f.scope)).toEqual(["global"]);
  });

  it("warns for a non-array 'blocked' too, and names null as null rather than object", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ blocked: null, installNudge: true }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blocked).toBeUndefined();
    expect(r.installNudge).toBe(true);
    const w = r.warnings.find((x) => x.includes("'blocked' must be an array"));
    expect(w).toBeDefined();
    expect(w).toContain("found null");
  });

  it("stays silent for a field that is simply ABSENT (the normal case)", async () => {
    // The trap in this fix: warning on every non-array would warn on the
    // undefined that every unconfigured scope produces, making `doctor` noisy
    // for everyone. Only a PRESENT wrong-typed field is reported.
    writeConfig(synthHome, CONFIG_FILENAME, { blocked: ["slack"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings).toEqual([]);
  });
});

// Entries are kept trimmed, so `" github"` can match an installed namespace, and
// anything NAMESPACE_RE would reject is warned about but kept.
describe("loadYawMcpConfig — namespace shape of servers/blocked entries", () => {
  it("keeps the TRIMMED spelling, so a padded entry can still match an installed server", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ servers: [" github", "slack  "] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["github", "slack"]);
    expect(isAllowed(r, "github")).toBe(true);
    // Nothing was dropped and nothing looks malformed after the trim.
    expect(r.warnings).toEqual([]);
  });

  it("trims 'blocked' the same way (a padded deny becomes a real deny)", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ blocked: [" slack"] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blocked).toEqual(["slack"]);
    expect(isAllowed(r, "slack")).toBe(false);
  });

  it("warns about an unmatchable namespace but KEEPS it, so it allows nothing", async () => {
    writeConfigRaw(synthCwd, LOCAL_CONFIG_FILENAME, JSON.stringify({ servers: ["GitHub"] }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["GitHub"]);
    const w = r.warnings.find((x) => x.includes("is not a valid namespace"));
    expect(w).toBeDefined();
    expect(w).toContain("'GitHub'");
  });

  it("does not warn about well-formed namespaces", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["github", "postgres_2"], blocked: ["slack"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings).toEqual([]);
  });
});

describe("loadYawMcpConfig — walk-up project discovery", () => {
  it("finds .yaw-mcp/ in a parent directory", async () => {
    writeConfig(synthCwd, CONFIG_FILENAME, { servers: ["parent-scoped"] });
    const deep = join(synthCwd, "apps", "web", "src");
    mkdirSync(deep, { recursive: true });
    const r = await loadYawMcpConfig({ cwd: deep, home: synthHome, env: {} });
    expect(r.servers).toEqual(["parent-scoped"]);
    expect(r.loadedFiles.map((f) => f.scope)).toEqual(["project"]);
    expect(r.projectConfigDir).toBe(join(synthCwd, CONFIG_DIRNAME));
  });

  it("does not treat ~/.yaw-mcp/ as a project dir when cwd is under $HOME", async () => {
    // A `.yaw-mcp/` at $HOME is the user-global scope. findProjectConfigDir
    // stops exclusive of $HOME, so even cwd deep inside $HOME shouldn't
    // claim it as project.
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["github"] });
    const sub = join(synthHome, "projects", "p1");
    mkdirSync(sub, { recursive: true });
    const r = await loadYawMcpConfig({ cwd: sub, home: synthHome, env: {} });
    expect(r.projectConfigDir).toBeNull();
    expect(r.loadedFiles.map((f) => f.scope)).toEqual(["global"]);
  });
});

// Two separate facts, deliberately in two separate tests: that the loader
// CALLS the migrator at all, and that it calls it only once per (cwd, home).
// Asserting only the second is vacuous -- it passes unchanged if
// `migrateLegacyConfigPathsOnce` is deleted from loadYawMcpConfig outright,
// which proves nothing ran rather than that the memo is what stopped it.
describe("loadYawMcpConfig — legacy migration", () => {
  it("folds a pre-0.12 flat ~/.yaw-mcp.json into .yaw-mcp/config.json on the first load", async () => {
    const legacy = join(synthHome, ".yaw-mcp.json");
    writeFileSync(legacy, JSON.stringify({ servers: ["legacy_only"] }));

    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });

    // The 0.11.x allow-list survived the upgrade, which is only true if the
    // loader calls the migrator BEFORE resolving files. Deleting that call --
    // or moving it after the readConfigAt calls, equally invisible today --
    // turns this red.
    expect(r.servers).toEqual(["legacy_only"]);
    expect(r.loadedFiles.map((f) => f.scope)).toEqual(["global"]);
    // Renamed, not copied: the legacy path is gone and the new one exists.
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(join(synthHome, CONFIG_DIRNAME, CONFIG_FILENAME))).toBe(true);
  });

  it("does not re-walk for a (cwd, home) pair it has already migrated", async () => {
    // First load primes the memo (nothing to migrate yet).
    await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });

    // Drop a pre-0.12 flat config AFTER that first load, at PROJECT scope.
    // Scope matters: a second GLOBAL legacy file would prove nothing, because
    // the migrator is idempotent and deliberately leaves a legacy file alone
    // once ~/.yaw-mcp/config.json exists -- memo or no memo. This target does
    // NOT exist and the walker reaches synthCwd, so a re-walk would migrate it
    // into a project-scope config that then outranks global.
    const legacy = join(synthCwd, ".yaw-mcp.json");
    writeFileSync(legacy, JSON.stringify({ servers: ["project_legacy"] }));

    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toBeUndefined();
    expect(r.loadedFiles).toEqual([]);
    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(join(synthCwd, CONFIG_DIRNAME, CONFIG_FILENAME))).toBe(false);
  });
});

// `readOnly` is what YAW_MCP_READONLY_DIAGNOSTICS turns into for the
// diagnostic commands. Each case pairs "nothing moved" with "and it said so":
// a read-only load that skipped the move in silence would report a pre-0.12
// user's allow/deny lists as simply absent.
describe("loadYawMcpConfig — readOnly (no legacy migration)", () => {
  it("leaves a legacy ~/.yaw-mcp.json in place and warns that it was not loaded", async () => {
    const legacy = join(synthHome, ".yaw-mcp.json");
    writeFileSync(legacy, JSON.stringify({ servers: ["legacy_only"] }));
    const target = join(synthHome, CONFIG_DIRNAME, CONFIG_FILENAME);

    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {}, readOnly: true });

    expect(existsSync(legacy)).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(r.servers).toBeUndefined();
    expect(r.loadedFiles).toEqual([]);
    expect(r.warnings).toEqual([legacyMigrationSkippedWarning({ scope: "global", legacy, target })]);
    expect(r.warnings[0]).toContain("YAW_MCP_READONLY_DIAGNOSTICS");
  });

  it("leaves a legacy PROJECT file in place without creating the project .yaw-mcp/ directory", async () => {
    const legacy = join(synthCwd, ".yaw-mcp.json");
    writeFileSync(legacy, JSON.stringify({ blocked: ["slack"] }));

    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {}, readOnly: true });

    expect(existsSync(legacy)).toBe(true);
    // The migration's mkdir is skipped along with its rename.
    expect(existsSync(join(synthCwd, CONFIG_DIRNAME))).toBe(false);
    expect(r.blocked).toBeUndefined();
    expect(r.warnings).toEqual([
      legacyMigrationSkippedWarning({
        scope: "project",
        legacy,
        target: join(synthCwd, CONFIG_DIRNAME, CONFIG_FILENAME),
      }),
    ]);
  });

  it("does not warn about a legacy file a real run would not move either (target already populated)", async () => {
    // The plan runs migrateFile's own checks, so it names only files a real
    // run would rename -- not the orphan the migration deliberately ignores.
    writeFileSync(join(synthHome, ".yaw-mcp.json"), JSON.stringify({ servers: ["legacy_only"] }));
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["current"] });

    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {}, readOnly: true });

    expect(r.servers).toEqual(["current"]);
    expect(r.warnings).toEqual([]);
  });

  it("does not poison the per-process migration memo: a later ordinary load still migrates", async () => {
    // The memo means "the move has run for this (cwd, home)". A read-only
    // load that primed it would stop the next ordinary load in the same
    // process -- the server's own -- from ever migrating the file.
    const legacy = join(synthHome, ".yaw-mcp.json");
    writeFileSync(legacy, JSON.stringify({ servers: ["legacy_only"] }));

    await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {}, readOnly: true });
    expect(existsSync(legacy)).toBe(true);

    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.servers).toEqual(["legacy_only"]);
    expect(existsSync(legacy)).toBe(false);
    expect(r.warnings).toEqual([]);
  });

  it("is not switched on by the env var alone -- only the caller's readOnly decides", async () => {
    // The broker's own startup load passes no readOnly. A
    // YAW_MCP_READONLY_DIAGNOSTICS that leaked into a client's environment must
    // not stop the one process whose job is to fold the legacy file in.
    const legacy = join(synthHome, ".yaw-mcp.json");
    writeFileSync(legacy, JSON.stringify({ servers: ["legacy_only"] }));

    const r = await loadYawMcpConfig({
      cwd: synthCwd,
      home: synthHome,
      env: { YAW_MCP_READONLY_DIAGNOSTICS: "1" },
    });

    expect(r.servers).toEqual(["legacy_only"]);
    expect(existsSync(legacy)).toBe(false);
  });
});

describe("isReadOnlyDiagnostics", () => {
  it.each(["1", "true", "TRUE", "True", " 1 ", "true\t"])("is on for %j", (value) => {
    expect(isReadOnlyDiagnostics({ [READONLY_DIAGNOSTICS_ENV]: value })).toBe(true);
  });

  it.each(["0", "false", "yes", "on", "2", "", "   "])("is off for %j", (value) => {
    expect(isReadOnlyDiagnostics({ [READONLY_DIAGNOSTICS_ENV]: value })).toBe(false);
  });

  it("is off when unset", () => {
    expect(isReadOnlyDiagnostics({})).toBe(false);
  });

  it("names the variable the docs name", () => {
    expect(READONLY_DIAGNOSTICS_ENV).toBe("YAW_MCP_READONLY_DIAGNOSTICS");
  });
});

describe("isAllowed / profileAllows", () => {
  it("null rules allows everything", () => {
    expect(isAllowed(null, "github")).toBe(true);
    expect(profileAllows(null, "github")).toBe(true);
  });

  it("empty rules allows everything", () => {
    expect(isAllowed({}, "anything")).toBe(true);
  });

  it("allow-list restricts to listed namespaces", () => {
    expect(isAllowed({ servers: ["github", "postgres"] }, "github")).toBe(true);
    expect(isAllowed({ servers: ["github", "postgres"] }, "slack")).toBe(false);
  });

  it("empty allow-list allows nothing", () => {
    expect(isAllowed({ servers: [] }, "anything")).toBe(false);
  });

  it("a broken policy file allows nothing", () => {
    expect(isAllowed({ policyErrors: [{ path: "p", message: "m" }] }, "anything")).toBe(false);
  });

  it("deny-list blocks even if allow-list permits", () => {
    expect(isAllowed({ servers: ["github", "postgres"], blocked: ["postgres"] }, "postgres")).toBe(false);
  });

  it("deny-list alone blocks listed namespaces, allows others", () => {
    expect(isAllowed({ blocked: ["bad"] }, "bad")).toBe(false);
    expect(isAllowed({ blocked: ["bad"] }, "good")).toBe(true);
  });
});

// Production derives the Profile with loadYawMcpConfig + toProfile in one
// pass (server.ts), so the tests exercise that same pairing -- the old
// loadEffectiveProfile wrapper had no callers outside this file.
async function resolveProfile(cwd: string, home: string): Promise<Profile | null> {
  return toProfile(await loadYawMcpConfig({ cwd, home, env: {} }));
}

describe("toProfile (loadYawMcpConfig -> Profile)", () => {
  it("returns null when no allow/deny rules are set anywhere", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { version: 1, installNudge: true });
    const p = await resolveProfile(synthCwd, synthHome);
    expect(p).toBeNull();
  });

  it("returns a profile with servers + blocked when global sets them", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["github"], blocked: ["slack"] });
    const p = await resolveProfile(synthCwd, synthHome);
    expect(p).not.toBeNull();
    expect(p?.servers).toEqual(["github"]);
    expect(p?.blocked).toEqual(["slack"]);
    // Single-source (global-only) → no userPath needed, path IS the global.
    expect(p?.path).toContain(CONFIG_DIRNAME);
    expect(p?.userPath).toBeUndefined();
  });

  it("exposes both project and user paths when both contribute", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["github"] });
    writeConfig(synthCwd, CONFIG_FILENAME, { blocked: ["slack"] });
    const p = await resolveProfile(synthCwd, synthHome);
    expect(p).not.toBeNull();
    // Allow-list from global (project didn't set servers), blocked from project.
    expect(p?.servers).toEqual(["github"]);
    expect(p?.blocked).toEqual(["slack"]);
    expect(p?.path).toContain(join(synthCwd, CONFIG_DIRNAME));
    expect(p?.userPath).toContain(join(synthHome, CONFIG_DIRNAME));
  });

  it("names the files that declare blockedTools, not just the primary one", async () => {
    // REGRESSION: with a config.local.json loaded, `path` is that file and
    // `userPath` the global one, so a deny that lives in the committed project
    // config.json was attributed to files that do not contain it.
    const localFile = writeConfig(synthCwd, LOCAL_CONFIG_FILENAME, { servers: ["github"] });
    const projectFile = writeConfig(synthCwd, CONFIG_FILENAME, { blockedTools: ["github_delete_repo"] });
    const p = await resolveProfile(synthCwd, synthHome);
    expect(p?.path).toBe(localFile);
    expect(p?.userPath).toBeUndefined();
    expect(p?.blockedToolsPaths).toEqual([projectFile]);

    // Two declaring files: both, highest precedence first.
    const globalFile = writeConfig(synthHome, CONFIG_FILENAME, { blockedTools: ["slack_post"] });
    const both = await resolveProfile(synthCwd, synthHome);
    expect(both?.blockedToolsPaths).toEqual([projectFile, globalFile]);
    expect(both?.blockedTools).toEqual(["github_delete_repo", "slack_post"]);
  });

  it("leaves blockedToolsPaths unset when no file declares the key", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { blocked: ["slack"] });
    const p = await resolveProfile(synthCwd, synthHome);
    expect(p).not.toBeNull();
    expect(p?.blockedToolsPaths).toBeUndefined();
  });
});

describe("loadYawMcpConfig — installNudge flag", () => {
  it("is undefined when no scope sets it (off by default)", async () => {
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.installNudge).toBeUndefined();
  });

  it("reads installNudge:true from the global file", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { installNudge: true });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.installNudge).toBe(true);
  });

  it("reads installNudge:false explicitly", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { installNudge: false });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.installNudge).toBe(false);
  });

  it("most-specific scope wins (local:false overrides global:true)", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { installNudge: true });
    writeConfig(synthCwd, LOCAL_CONFIG_FILENAME, { installNudge: false });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.installNudge).toBe(false);
  });

  it("project scope wins over global when local is absent", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { installNudge: false });
    writeConfig(synthCwd, CONFIG_FILENAME, { installNudge: true });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.installNudge).toBe(true);
  });

  it("ignores a non-boolean installNudge (no coercion of a typo) and says so", async () => {
    writeConfigRaw(synthHome, CONFIG_FILENAME, JSON.stringify({ installNudge: "true" }));
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.installNudge).toBeUndefined();
    // A wrong-typed `version` has warned for a while; installNudge was
    // discarded in silence, so a user who opted in read their own config as
    // enabled while the nudge stayed off on every surface.
    const w = r.warnings.find((x) => x.includes("'installNudge' must be a boolean"));
    expect(w).toBeDefined();
    expect(w).toContain("found string");
  });

  it("does not warn about installNudge when the key is absent", async () => {
    writeConfig(synthHome, CONFIG_FILENAME, { servers: ["github"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((x) => x.includes("'installNudge'"))).toBe(false);
  });
});

describe("blockedTools", () => {
  it("loads tool names that NAMESPACE_RE would reject", async () => {
    // The entry validator is parameterized precisely because these are wire
    // tool names, not namespaces: NAMESPACE_RE is lowercase-only and caps at
    // 30 characters, which real tool names routinely exceed.
    writeConfig(synthHome, "config.json", {
      blockedTools: ["gh_delete_repo", "pg_drop_*", "srv_a_very_long_tool_name_that_exceeds_thirty"],
    });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blockedTools).toEqual(["gh_delete_repo", "pg_drop_*", "srv_a_very_long_tool_name_that_exceeds_thirty"]);
    expect(r.warnings).toEqual([]);
  });

  it("unions across scopes so a project config can add a deny but never subtract one", async () => {
    writeConfig(synthHome, "config.json", { blockedTools: ["gh_delete_repo"] });
    writeConfig(synthCwd, "config.json", { blockedTools: ["pg_drop_table"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect([...(r.blockedTools ?? [])].sort()).toEqual(["gh_delete_repo", "pg_drop_table"]);
  });

  it("warns on an entry that could never match a tool", async () => {
    writeConfig(synthHome, "config.json", { blockedTools: ["GH Delete"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("is not a valid tool name"))).toBe(true);
    // DROPPED as well as warned about, unlike servers/blocked. Those two fall
    // through to a parent scope when they empty, so dropping there would
    // promote a specific scope's deny into the parent's allow-all. blockedTools
    // has no allow-list counterpart and no fall-through, so keeping a rejected
    // entry only made the warning a lie -- a bare `*` was reported as
    // unmatchable and then enforced by the gate as deny-everything.
    expect(r.blockedTools).toEqual([]);
  });

  it("warns that a meta-tool cannot be blocked", async () => {
    writeConfig(synthHome, "config.json", { blockedTools: ["mcp_connect_exec"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("names a yaw-mcp meta-tool"))).toBe(true);
  });

  it("warns that an entry with no separator cannot be a wire name", async () => {
    // Almost always someone trying to block a whole server in the wrong key.
    writeConfig(synthHome, "config.json", { blockedTools: ["github"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("no '_' separator") && w.includes("use 'blocked'"))).toBe(true);
  });

  it("refuses a bare wildcard", async () => {
    // A deny that matches everything is far likelier a mistake than an
    // intent, and `blocked` is how a server gets turned off.
    writeConfig(synthHome, "config.json", { blockedTools: ["*"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("is not a valid tool name"))).toBe(true);
  });

  it("leaves the namespace warning wording untouched for servers and blocked", async () => {
    // The two validators are separate; this pins that parameterizing one did
    // not reword the other.
    writeConfig(synthHome, "config.json", { blocked: ["GitHub"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("is not a valid namespace") && w.includes("'GitHub'"))).toBe(true);
  });

  it("names tool names, not namespaces, in the shared array warnings", async () => {
    // REGRESSION: filterStringArray's own two warnings said "namespace" for
    // every field, so a mistyped blockedTools was described as a namespace list.
    writeConfig(synthHome, "config.json", { blockedTools: "github_delete_repo" });
    let r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("'blockedTools' must be an array of tool-name strings"))).toBe(true);
    writeConfig(synthHome, "config.json", { blockedTools: ["github_delete_repo", 7], blocked: ["gh", 7] });
    r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("'blockedTools' has 1") && w.includes("non-empty tool-name string"))).toBe(
      true,
    );
    expect(r.warnings.some((w) => w.includes("'blocked' has 1") && w.includes("non-empty namespace string"))).toBe(
      true,
    );
  });

  it("tells a too-long namespace about the length cap", async () => {
    writeConfig(synthHome, "config.json", { blocked: ["a".repeat(31)] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.warnings.some((w) => w.includes("is not a valid namespace") && w.includes("30 characters at most"))).toBe(
      true,
    );
  });

  it("is undefined when no scope sets it", async () => {
    writeConfig(synthHome, "config.json", { servers: ["gh"] });
    const r = await loadYawMcpConfig({ cwd: synthCwd, home: synthHome, env: {} });
    expect(r.blockedTools).toBeUndefined();
  });
});
