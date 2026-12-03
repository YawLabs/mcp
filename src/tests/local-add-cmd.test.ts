import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CatalogServer, DEFAULT_CATALOG_URL, type FetchCatalog } from "../catalog.js";
import {
  ADD_USAGE,
  gitAddSecretOptions,
  parseAddArgs,
  parseListArgs,
  parseRemoveArgs,
  runAdd,
  runList,
  runRemove,
} from "../local-add-cmd.js";
import { deriveNamespace, loadLocalBundles, removeUserBundle, upsertUserBundle } from "../local-bundles.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { runStatus } from "../status-cmd.js";
import type { UpstreamServerConfig } from "../types.js";

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  synthHome = mkdtempSync(join(tmpdir(), "yaw-mcp-add-home-"));
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
  rmSync(synthHome, { recursive: true, force: true });
});

// A grade cell carrying a real ESC, as a repo-shipped bundles.json could.
// Built from a char code so the literal never sits in this file (where a
// stray copy-paste would put a control byte into source).
const ESCAPE_GRADE = `${String.fromCharCode(27)}[2J${String.fromCharCode(27)}[H`;

function captureIO(): { out: string[]; err: string[]; text: () => string; errText: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, text: () => out.join(""), errText: () => err.join("") };
}

// Realistic catalog shapes: like the live catalog, most slugs' word-form
// matches their name (so deriveNamespace(slug) === deriveNamespace(name)).
// The "ga" row is the live catalog's exception -- its name ("Google
// Analytics") derives to a namespace ("googleanalytics") that shares nothing
// with the slug, which is exactly what the persisted-slug removal path is for.
const CATALOG: CatalogServer[] = [
  {
    slug: "tailscale",
    name: "Tailscale",
    description: "Manage your tailnet",
    install: { command: "npx -y @yawlabs/tailscale-mcp", runtime: "node" },
    requiredEnv: [{ key: "TAILSCALE_API_KEY", label: "Tailscale API key" }],
    repo: "https://github.com/YawLabs/tailscale-mcp",
  },
  {
    slug: "fetch",
    name: "Fetch",
    install: { command: "npx -y @yawlabs/fetch-mcp", runtime: "node" },
    repo: "https://github.com/YawLabs/fetch-mcp",
  },
  {
    slug: "github",
    name: "GitHub",
    install: {
      command: "docker run -i --rm -e GITHUB_PERSONAL_ACCESS_TOKEN ghcr.io/github/github-mcp-server",
      runtime: "other",
    },
    requiredEnv: [{ key: "GITHUB_PERSONAL_ACCESS_TOKEN", label: "PAT" }],
  },
  {
    slug: "remote-thing",
    name: "Remote Thing",
    install: { command: "", runtime: "remote", url: "https://example.com/mcp" },
  },
  {
    slug: "ga",
    name: "Google Analytics",
    install: { command: "npx -y @yawlabs/ga-mcp", runtime: "node" },
  },
];

const fetchCatalog = async (): Promise<CatalogServer[]> => CATALOG;

/** Write the user-global ~/.yaw-mcp/bundles.json directly, for shapes `add`
 *  would never produce (control bytes in a name, a hand-edited entry).
 *
 *  THE one way to seed that file in this suite. It used to sit alongside a
 *  dozen inline `mkdirSync` + `writeFileSync` pairs, half of them re-importing
 *  node:fs dynamically despite the static import at the top -- three spellings
 *  of one operation, each free to drift on the path or the JSON shape. Raw-text
 *  fixtures (JSONC, deliberately malformed bytes) still go through
 *  writeUserBundlesRaw below, which is the only other writer. */
function writeUserBundles(content: unknown): void {
  writeUserBundlesRaw(JSON.stringify(content));
}

/** Same file, byte-exact -- for content JSON.stringify cannot express: a JSONC
 *  file with comments and trailing commas, or a deliberately malformed one. */
function writeUserBundlesRaw(raw: string): void {
  mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), raw);
}

/** An UNAPPROVED project-local bundles.json under cwd. It shadows nothing
 *  unless the trust gate is satisfied -- or bypassed via YAW_MCP_TRUST_PROJECT,
 *  which is what the env-threading cases below turn on. */
function writeUnapprovedProjectBundles(content: unknown = { servers: [] }): void {
  mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(join(synthCwd, CONFIG_DIRNAME, "bundles.json"), JSON.stringify(content));
}

describe("deriveNamespace", () => {
  it("passes a simple name through", () => {
    expect(deriveNamespace("github")).toBe("github");
  });
  it("strips ALL non-alphanumerics (no dash->underscore) to match the app", () => {
    expect(deriveNamespace("Brave Search")).toBe("bravesearch");
    expect(deriveNamespace("brave-search")).toBe("bravesearch");
    expect(deriveNamespace("Tailscale")).toBe("tailscale");
  });
  it("prefixes a leading digit with s", () => {
    expect(deriveNamespace("1Password")).toBe("s1password");
  });
  it("caps at 30 chars", () => {
    expect(deriveNamespace("a".repeat(40))).toHaveLength(30);
  });
  it("falls back to 'server' when nothing survives", () => {
    expect(deriveNamespace("---")).toBe("server");
  });
});

describe("parseAddArgs", () => {
  it("rejects empty argv", () => {
    const r = parseAddArgs([]);
    expect(r.ok).toBe(false);
  });
  it("accepts a bare slug", () => {
    const r = parseAddArgs(["github"]);
    expect(r.ok && r.options.slug).toBe("github");
  });
  it("parses --env KEY=value", () => {
    const r = parseAddArgs(["github", "--env", "GITHUB_PERSONAL_ACCESS_TOKEN=ghp_x"]);
    expect(r.ok && r.options.envOverrides?.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("ghp_x");
  });

  // Defining a server directly. Before these flags the catalog's 80 entries
  // were the only thing `add` could reach, and anything else meant hand-editing
  // bundles.json -- the exact friction the command exists to remove.

  it("takes a launch line with --command", () => {
    const r = parseAddArgs(["mytool", "--command", "npx -y @scope/my-mcp@latest"]);
    expect(r.ok && r.options.command).toBe("npx -y @scope/my-mcp@latest");
  });

  it("takes a url and repeatable headers with --url", () => {
    const r = parseAddArgs([
      "remotey",
      "--url",
      "https://mcp.example.test/mcp",
      "--header",
      "Authorization: Bearer ${secret:tok}",
      "--header",
      "X-Trace: 1",
    ]);
    expect(r.ok && r.options.url).toBe("https://mcp.example.test/mcp");
    expect(r.ok && r.options.headers).toEqual({ Authorization: "Bearer ${secret:tok}", "X-Trace": "1" });
  });

  it("splits a header on the FIRST colon, so a value keeps its own", () => {
    // `Bearer` blobs and URLs contain colons; a greedy split truncates them.
    const r = parseAddArgs(["r", "--url", "https://a.test/mcp", "--header", "X-Endpoint: https://b.test:8443/x"]);
    expect(r.ok && r.options.headers).toEqual({ "X-Endpoint": "https://b.test:8443/x" });
  });

  it("refuses --command together with --url", () => {
    const r = parseAddArgs(["x", "--command", "npx foo", "--url", "https://a.test/mcp"]);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("mutually exclusive");
  });

  it("refuses a flag that belongs to the other mode instead of dropping it", () => {
    // Accepting-and-ignoring is how a user ends up unable to work out why the
    // token they passed is not being sent.
    const header = parseAddArgs(["x", "--command", "npx foo", "--header", "A: b"]);
    expect(!header.ok && header.error).toContain("--header applies to a remote server");

    const transport = parseAddArgs(["x", "--command", "npx foo", "--transport", "sse"]);
    expect(!transport.ok && transport.error).toContain("--transport applies to a remote server");

    // `env` is not merely unused on a remote entry -- upstream.ts ignores it
    // outright, because there is no child process to put it in.
    const env = parseAddArgs(["x", "--url", "https://a.test/mcp", "--env", "FOO=bar"]);
    expect(!env.ok && env.error).toContain("--env does not apply to a remote server");
  });

  it("rejects a malformed --header rather than guessing", () => {
    for (const bad of ["no-colon", ":novalue", "Bad Name: v", "A:", "A:    "]) {
      const r = parseAddArgs(["x", "--url", "https://a.test/mcp", "--header", bad]);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects a header the MCP transport owns, which the loader would drop on every load", () => {
    for (const reserved of ["Mcp-Session-Id: x", "mcp-protocol-version: 2025-06-18"]) {
      const r = parseAddArgs(["x", "--url", "https://a.test/mcp", "--header", reserved]);
      expect(r.ok, reserved).toBe(false);
      expect(!r.ok && r.error).toContain("is set by the MCP transport");
    }
  });

  it("rejects a header value carrying a newline or NUL", () => {
    // Refused while the user is still looking at the command that made the
    // typo. upstream.ts refuses it at connect time too, which is the
    // load-bearing guard since bundles.json is hand-editable.
    for (const bad of ["a\rb", "a\nb", "a\0b"]) {
      const r = parseAddArgs(["x", "--url", "https://a.test/mcp", "--header", `X-H: ${bad}`]);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      expect(!r.ok && r.error).toContain("newline or NUL");
    }
  });

  it("rejects a --transport that is not one of the two real ones", () => {
    const r = parseAddArgs(["x", "--url", "https://a.test/mcp", "--transport", "websocket"]);
    expect(r.ok).toBe(false);
  });

  it("rejects a value-taking flag that swallowed the next flag", () => {
    // `--command --dry-run` would otherwise set command="--dry-run" and
    // silently drop the dry run -- the same trap --catalog already guards.
    for (const argv of [
      ["x", "--command", "--dry-run"],
      ["x", "--url", "--json"],
      ["x", "--description", "--json"],
    ]) {
      expect(parseAddArgs(argv).ok, argv.join(" ")).toBe(false);
    }
  });

  it("names what the missing positional IS, per mode", () => {
    expect(!parseAddArgs(["--command", "npx foo"]).ok && parseAddArgs(["--command", "npx foo"])).toMatchObject({
      error: expect.stringContaining("server name"),
    });
    expect(parseAddArgs(["a", "b"])).toMatchObject({ error: expect.stringContaining("server slug") });
  });
  it("rejects malformed --env", () => {
    expect(parseAddArgs(["github", "--env", "nope"]).ok).toBe(false);
  });
  it("rejects unknown flags and extra positionals", () => {
    expect(parseAddArgs(["github", "--bogus"]).ok).toBe(false);
    expect(parseAddArgs(["a", "b"]).ok).toBe(false);
  });
  it("rejects a mistyped SHORT flag instead of treating it as the slug", () => {
    // Only "--" prefixes used to be checked, so `-y` became a POSITIONAL and
    // failed downstream as "Expected exactly one server slug" (or, alone, as an
    // "invalid slug") -- neither of which names the real mistake. Same posture
    // parseRemoveArgs already takes.
    const r = parseAddArgs(["fetch", "-y"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Unknown flag: -y/);
    const leading = parseAddArgs(["-f", "fetch"]);
    expect(leading.ok).toBe(false);
    if (!leading.ok) expect(leading.error).toMatch(/Unknown flag: -f/);
  });
  it("rejects --catalog followed by a SHORT flag too", () => {
    const r = parseAddArgs(["github", "--catalog", "-y"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/--catalog requires a URL/);
  });
  it("rejects --catalog followed by a flag instead of swallowing --dry-run as the URL", () => {
    const r = parseAddArgs(["github", "--catalog", "--dry-run"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/--catalog requires a URL/);
  });
  it("--help sets help:true so dispatcher routes to stdout+exit0", () => {
    const r = parseAddArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("Usage:");
      expect((r as { help?: boolean }).help).toBe(true);
    }
  });
  it("-h sets help:true", () => {
    const r = parseAddArgs(["-h"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r as { help?: boolean }).help).toBe(true);
  });
});

describe("parseRemoveArgs (help flag)", () => {
  it("--help sets help:true so dispatcher routes to stdout+exit0", () => {
    const r = parseRemoveArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("Usage:");
      expect((r as { help?: boolean }).help).toBe(true);
    }
  });
  it("-h sets help:true", () => {
    const r = parseRemoveArgs(["-h"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r as { help?: boolean }).help).toBe(true);
  });

  // The confirmation-skip flag. --force is `secrets remove`'s spelling, -y /
  // --yes is `trust`'s; remove accepts all three.
  it("accepts --force, --yes and -y as the confirmation-skip flag", () => {
    for (const flag of ["--force", "--yes", "-y"]) {
      const r = parseRemoveArgs(["fetch", flag]);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.options.force).toBe(true);
        expect(r.options.target).toBe("fetch");
      }
    }
  });

  it("leaves force undefined when the flag is absent", () => {
    const r = parseRemoveArgs(["fetch"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.force).toBeUndefined();
  });

  it("rejects a mistyped SHORT flag instead of treating it as the target", () => {
    // Before -y existed only "--" prefixes were checked, so `-f` silently
    // became the removal target. A flag typo must not name a server.
    const r = parseRemoveArgs(["fetch", "-f"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Unknown flag: -f/);
  });

  it("documents the flag in the usage text", () => {
    const r = parseRemoveArgs([]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/--force/);
  });
});

describe("parseListArgs (help flag)", () => {
  it("--help sets help:true so dispatcher routes to stdout+exit0", () => {
    const r = parseListArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("Usage:");
      expect((r as { help?: boolean }).help).toBe(true);
    }
  });
  it("-h sets help:true", () => {
    const r = parseListArgs(["-h"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect((r as { help?: boolean }).help).toBe(true);
  });

  // `list` takes no positionals at all, so anything that isn't --json/-h/--help
  // is a usage error rather than a silently-ignored argument. This used to be a
  // lone assertion buried at the end of a runList --json test, where a failure
  // read as a JSON-output regression.
  it("rejects an unknown argument", () => {
    const r = parseListArgs(["--bogus"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Unknown argument: --bogus/);
  });
});

describe("runAdd", () => {
  it("adds a no-env server and it loads back", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const ns = loaded.config?.servers.map((s) => s.namespace) ?? [];
    expect(ns).toContain("fetch");
    const entry = loaded.config?.servers.find((s) => s.namespace === "fetch");
    expect(entry?.command).toBe("npx");
    expect(entry?.args).toEqual(["-y", "@yawlabs/fetch-mcp"]);
  });

  it("refuses when a required env var is missing (no write)", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toMatch(/TAILSCALE_API_KEY/);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config).toBeNull();
  });

  it("writes required env supplied via --env", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { TAILSCALE_API_KEY: "tskey-x" },
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "tailscale");
    expect(entry?.env?.TAILSCALE_API_KEY).toBe("tskey-x");
  });

  it("writes a local entry from --command without fetching the catalog at all", async () => {
    // The no-fetch part is the point, not an optimisation: the catalog being
    // a curated front door rather than the only door means a server it does
    // not list must not depend on reaching it. It also makes this the one
    // add path that works offline.
    const io = captureIO();
    let fetched = false;
    const r = await runAdd({
      slug: "mytool",
      command: "npx -y @scope/my-mcp@latest --flag",
      description: "does a thing",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog: async () => {
        fetched = true;
        return [];
      },
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(fetched).toBe(false);

    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "mytool");
    expect(entry?.type).toBe("local");
    expect(entry?.command).toBe("npx");
    // Tokenized by the same splitter the catalog's launch lines use, so a
    // quoted argument behaves identically however the entry was added.
    expect(entry?.args).toEqual(["-y", "@scope/my-mcp@latest", "--flag"]);
    expect(entry?.description).toBe("does a thing");
  });

  it("never prints a header VALUE in --json, the way env is already redacted", async () => {
    // headers is the credential channel for a remote server, so an
    // Authorization value here is a live bearer token -- and this envelope is
    // what gets piped into CI logs and pasted into bug reports. Shipped
    // briefly printing `envKeys: [...]` next to a full `Bearer <token>` in one
    // output. A ${secret:NAME} reference would be safe to print, but the
    // envelope cannot tell the reader which one it holds without printing it.
    const io2 = captureIO();
    await runAdd({
      slug: "remotey",
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer LITERAL-TOKEN-abc123" },
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io2.out.push(s),
      err: (s) => io2.err.push(s),
    });
    const stdout = io2.out.join("");
    expect(stdout).not.toContain("LITERAL-TOKEN-abc123");
    const parsed = JSON.parse(stdout);
    expect(parsed.entry.headers).toBeUndefined();
    expect(parsed.entry.headerNames).toEqual(["Authorization"]);
  });

  it("renders a remote --dry-run as its url, not as an undefined command", async () => {
    // The preview hand-rolled `command + args`, which a remote entry has
    // neither of -- so every --url dry run printed a literal
    // "command: undefined ". renderLaunch already knows the url shape.
    const io2 = captureIO();
    await runAdd({
      slug: "remotey",
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer LITERAL-TOKEN-abc123" },
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io2.out.push(s),
      err: (s) => io2.err.push(s),
    });
    const stdout = io2.out.join("");
    expect(stdout).toContain("HTTP https://mcp.example.test/mcp");
    expect(stdout).not.toContain("undefined");
    // Same redaction as the json envelope: names, never values.
    expect(stdout).toContain("header names: Authorization");
    expect(stdout).not.toContain("LITERAL-TOKEN-abc123");
  });

  it("warns when a header references a secret the vault does not hold", async () => {
    // Otherwise the refusal surfaces in the user's MCP client at the next
    // session, far from the command that caused it. A warning, not a refusal:
    // storing the secret after wiring the server is a reasonable order.
    const io2 = captureIO();
    const r = await runAdd({
      slug: "linear",
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer ${secret:nope}" },
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const err = io2.err.join("");
    expect(err).toContain("nope");
    expect(err).toContain("not stored in your vault");
    expect(err).toContain("yaw-mcp secrets set nope");
  });

  it("stays quiet when the referenced secret IS stored", async () => {
    // The other half: a warning that fires on a correctly-configured entry is
    // noise that trains the user to ignore it.
    // A minimal on-disk vault. The check reads NAMES only (listKeys), never a
    // value, so an entry needs no real ciphertext -- and writing the file
    // directly keeps this test off the passphrase/KDF path it is not about.
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      join(synthHome, CONFIG_DIRNAME, "secrets.json"),
      // A FULL entry shape. `{ realkey: {} }` looks like it would do -- the
      // check reads names only -- but loadVault throws VaultEntryCorruptError
      // on an entry missing iv/ciphertext/authTag, and danglingSecretRefs
      // swallows that into []. The test then passed because the vault was
      // unreadable, not because the name was found: green for the opposite
      // reason to the one it claimed.
      JSON.stringify({
        salt: Buffer.alloc(16).toString("base64"),
        entries: { realkey: { iv: "x", ciphertext: "y", authTag: "z" } },
      }),
    );
    const io2 = captureIO();
    await runAdd({
      slug: "linear",
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer ${secret:realkey}" },
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    });
    expect(io2.err.join("")).not.toContain("not stored in your vault");
  });

  it("ignores a remote entry's stale env refs, which upstream never reads", async () => {
    // Unioning env and headers looked harmless and was not: a remote entry's
    // env is never read -- upstream logs "Ignoring env on a remote server" and
    // connects anyway -- so warning about a ref in it invents a cause. This is
    // the same failure doctor's vault section is written to avoid, and the two
    // would have contradicted each other on the same file.
    //
    // The WRITE is stubbed, because no real add can hand the check this shape:
    // mergeServerEntry deletes env on every conversion to remote (pinned by
    // "drops the stored launch and env" below). This used to replay that
    // conversion and assert silence, which the deleted env guaranteed whatever
    // the check read. The header ref is the control: it proves the check ran
    // against this entry and the vault lookup is live.
    const bundles = await import("../local-bundles.js");
    const spy = vi.spyOn(bundles, "upsertUserBundle").mockResolvedValue({
      path: join(synthHome, CONFIG_DIRNAME, "bundles.json"),
      replaced: true,
      warnings: [],
      entry: {
        namespace: "ent",
        name: "ent",
        type: "remote",
        transport: "streamable-http",
        url: "https://x.test/mcp",
        env: { TOK: "${secret:staleenvref}" },
        headers: { Authorization: "Bearer ${secret:liveheaderref}" },
      },
    });
    const io2 = captureIO();
    try {
      const r = await runAdd({
        slug: "ent",
        url: "https://x.test/mcp",
        home: synthHome,
        cwd: synthCwd,
        env: {},
        out: (s: string) => io2.out.push(s),
        err: (s: string) => io2.err.push(s),
      });
      expect(r.exitCode).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
    const err = io2.err.join("");
    expect(err).toContain("liveheaderref is referenced by this entry but not stored in your vault");
    expect(err).not.toContain("staleenvref");
  });

  it("warns about a MALFORMED ref, which is the typo half of the case it exists for", async () => {
    // A missing name and an unparseable span fail identically at resolve
    // time. Reporting only the half that still parses would miss the mistyped
    // name this warning was added to catch.
    const io2 = captureIO();
    await runAdd({
      slug: "typo",
      url: "https://c.test/mcp",
      headers: { Authorization: "Bearer ${secret:my token}" },
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    });
    const err = io2.err.join("");
    expect(err).toContain("not a parseable");
    // Bounded display form, never the raw span: an unterminated ${secret: runs
    // to the end of a value that can itself be a credential.
    expect(err).toContain("<malformed ref>");
    expect(err).not.toContain("my token}");
  });

  it("names the command SHAPE when several secrets are missing, not just the first", async () => {
    // "Store them with `secrets set aa`" hands over a command that stores one
    // of the names it just listed, with nothing saying a second run is needed.
    const io2 = captureIO();
    await runAdd({
      slug: "multi",
      command: "npx -y m",
      envOverrides: { A: "${secret:aa}", B: "${secret:bb}" },
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    });
    const err = io2.err.join("");
    expect(err).toContain("aa, bb");
    expect(err).toContain("secrets set <name>");
    expect(err).not.toContain("secrets set aa`");
  });

  it("stays silent when the vault itself is unreadable, leaving that to doctor", async () => {
    // Deliberate, and worth pinning because it is the reason the test above
    // needs a valid entry: a corrupt vault makes loadVault throw, and this
    // check swallows it rather than failing an otherwise-good add. It does
    // mean one malformed entry hides the warning for every ref -- acceptable
    // because `yaw-mcp doctor` reports an unreadable vault explicitly, and
    // guessing here would be worse.
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      join(synthHome, CONFIG_DIRNAME, "secrets.json"),
      JSON.stringify({ salt: Buffer.alloc(16).toString("base64"), entries: { broken: {} } }),
    );
    const io2 = captureIO();
    await runAdd({
      slug: "linear",
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer ${secret:definitelyabsent}" },
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    });
    expect(io2.err.join("")).not.toContain("not stored in your vault");
  });

  it("says so out loud when a --url add converts a slug-less stdio entry", async () => {
    // The note is what stops someone's one-click-installed server being turned
    // into a remote endpoint silently. It used to be gated on the INCOMING
    // entry having a command, so it fired for remote -> stdio and never for
    // stdio -> remote -- the direction that only became reachable when
    // `add --url` shipped.
    const io2 = captureIO();
    const common = {
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    };
    await runAdd({ ...common, slug: "appadded", command: "npx -y old-mcp" });
    // Emulate an app-written entry: no slug, which is the weaker identity
    // signal the note exists to protect.
    const file = join(synthHome, CONFIG_DIRNAME, "bundles.json");
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { servers: Array<Record<string, unknown>> };
    for (const srv of parsed.servers) delete srv.slug;
    writeFileSync(file, JSON.stringify(parsed));

    io2.err.length = 0;
    await runAdd({ ...common, slug: "appadded", url: "https://c.test/mcp" });
    const err = io2.err.join("");
    expect(err).toContain("launch command changed");
    expect(err).toContain("npx -y old-mcp");
    expect(err).toContain("HTTP https://c.test/mcp");
  });

  it("drops the stored headers when a remote entry is converted back to local", async () => {
    // Through two real runAdd calls against a real bundles.json, because the
    // bug is what ends up ON DISK. `headers` belongs to the remote shape
    // exactly as `url` does, and the merge dropped only the url -- so the
    // converted stdio entry kept a live bearer token it can never send, in
    // plaintext, in a file the user now believes describes a local server.
    const io2 = captureIO();
    const common = {
      slug: "mytool",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    };
    await runAdd({ ...common, url: "https://a.test/mcp", headers: { Authorization: "Bearer LIVE-TOKEN" } });
    await runAdd({ ...common, command: "npx -y new-mcp" });

    const raw = readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8");
    expect(raw).not.toContain("LIVE-TOKEN");

    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "mytool");
    expect(entry?.type).toBe("local");
    expect(entry?.command).toBe("npx");
    expect(entry?.url).toBeUndefined();
    expect(entry?.headers).toBeUndefined();
  });

  it("drops the stored launch and env when a local entry is converted to remote", async () => {
    // The mirror of the test above, which is the direction that was covered.
    // A remote entry literal carries no `command`, and the merge's launch
    // cleanup was gated on the incoming entry HAVING one -- so converting the
    // other way left the dead npx launch and its plaintext credential on disk
    // while the server actually connected over HTTPS.
    const io2 = captureIO();
    const common = {
      slug: "mytool",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io2.out.push(s),
      err: (s: string) => io2.err.push(s),
    };
    await runAdd({ ...common, command: "npx -y old-mcp", envOverrides: { OLD_TOKEN: "LOCAL-SECRET" } });
    await runAdd({ ...common, url: "https://a.test/mcp", headers: { Authorization: "Bearer LIVE-TOKEN" } });

    const raw = readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8");
    expect(raw).not.toContain("LOCAL-SECRET");
    expect(raw).not.toContain("old-mcp");

    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "mytool");
    expect(entry?.type).toBe("remote");
    expect(entry?.url).toBe("https://a.test/mcp");
    expect(entry?.command).toBeUndefined();
    expect(entry?.args).toBeUndefined();
    expect(entry?.env).toBeUndefined();
  });

  it("reports the launch swap when a slug-less entry is converted to remote [#1]", async () => {
    // The mirror of "a slug-less namespace match merges but reports the launch
    // swap LOUDLY". launchChanged was gated on the INCOMING entry carrying a
    // `command`, which a remote entry literal never does -- so this direction
    // changed where the server actually connects and printed nothing at all.
    await upsertUserBundle(
      // App-shaped: no slug field at all.
      { namespace: "mytool", name: "MyTool", command: "docker", args: ["run", "old/tool"], isActive: true },
      { home: synthHome },
    );
    const errLines: string[] = [];
    await runAdd({
      slug: "mytool",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      url: "https://a.test/mcp",
      out: () => {},
      err: (s: string) => errLines.push(s),
    });
    const errText = errLines.join("");
    expect(errText).toContain("launch command changed");
    expect(errText).toContain("docker run old/tool");
    expect(errText).toContain("https://a.test/mcp");
  });

  it("writes a remote entry from --url, with headers and no command", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "remotey",
      url: "https://mcp.example.test/mcp",
      headers: { Authorization: "Bearer ${secret:tok}" },
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);

    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "remotey");
    expect(entry?.type).toBe("remote");
    expect(entry?.url).toBe("https://mcp.example.test/mcp");
    expect(entry?.transport).toBe("streamable-http");
    expect(entry?.headers).toEqual({ Authorization: "Bearer ${secret:tok}" });
    // The two shapes are exclusive: a stray `command: ""` on a remote entry
    // would read to the loader as a stdio server with no executable.
    expect(entry?.command).toBeUndefined();
    expect(entry?.args).toBeUndefined();
  });

  it("honours --transport sse on a remote entry", async () => {
    const io = captureIO();
    await runAdd({
      slug: "ssey",
      url: "https://mcp.example.test/sse",
      transport: "sse",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers.find((s) => s.namespace === "ssey")?.transport).toBe("sse");
  });

  it("refuses a url it could never connect to, at add time rather than at connect time", async () => {
    // upstream.ts does classify a malformed url as a permanent config error,
    // but that is a failure the user meets in their next session. Refusing
    // here keeps the unusable entry out of bundles.json entirely.
    for (const url of ["not-a-url", "ftp://a.test/mcp", "//a.test/mcp"]) {
      const io = captureIO();
      const r = await runAdd({
        slug: "bad",
        url,
        home: synthHome,
        cwd: synthCwd,
        env: {},
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
      });
      expect(r.exitCode, url).toBe(2);
      expect(r.written, url).toEqual([]);
    }
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers.find((s) => s.namespace === "bad")).toBeUndefined();
  });

  it("refuses a --command with no executable in it", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "empty",
      command: '""',
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    // The same degenerate quoted-empty launch line the catalog path already
    // refuses -- it would otherwise be written as a server with no command
    // and fail opaquely at spawn time.
    expect(r.exitCode).toBe(2);
  });

  it("records the catalog's compliance grade so the floor has something to gate on", async () => {
    // End of the chain this fix reconnected. The catalog publishes an A-F
    // grade; before, `add` dropped it and validateEntry dropped it again, so
    // grades.json -- written only by a manual `yaw-mcp audit` -- was the sole
    // supplier. Until the user ran that per server, everything was ungraded,
    // ungraded always passes, and YAW_MCP_MIN_COMPLIANCE refused nothing.
    const io = captureIO();
    const r = await runAdd({
      slug: "graded",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog: async () => [
        { slug: "graded", name: "Graded", install: { command: "npx -y graded-mcp" }, complianceGrade: "B" },
      ],
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers.find((s) => s.namespace === "graded")?.complianceGrade).toBe("B");
  });

  it("writes no grade for an ungraded catalog entry, leaving it to pass as before", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "plain",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog: async () => [{ slug: "plain", name: "Plain", install: { command: "npx -y plain-mcp" } }],
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers.find((s) => s.namespace === "plain")?.complianceGrade).toBeUndefined();
  });

  it("treats a whitespace-only --env required value as missing (no blank-ish persist)", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { TAILSCALE_API_KEY: "   " },
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    // The trimmed required-env gate rejects it the same as a missing value.
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toMatch(/TAILSCALE_API_KEY/);
    // Nothing whitespace-only was persisted.
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config).toBeNull();
  });

  it("tokenizes a docker launch line into command + args", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "github",
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "github");
    expect(entry?.command).toBe("docker");
    expect(entry?.args?.[0]).toBe("run");
    expect(entry?.args).toContain("ghcr.io/github/github-mcp-server");
  });

  it("refuses a remote server", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "remote-thing",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    // The refusal's OWN wording. /remote/i also matched the slug, which every
    // other refusal of this entry quotes -- "has no install command" included.
    expect(io.errText()).toContain('"remote-thing" is a remote (HTTP) server');
    expect(r.written).toEqual([]);
  });

  it("errors on an unknown slug", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "does-not-exist",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toMatch(/no server with slug/i);
  });

  // CATALOG_SLUG_RE is the gate the case-handling suite at the bottom of this file
  // leans on as established fact ("`add GA` is rejected at the gate") -- and it
  // is exit 2 (usage error), not the exit 1 an unknown-but-well-formed slug
  // gets, so the two failures stay distinguishable by a script. Nothing is
  // fetched and nothing is written.
  it("rejects a malformed slug with exit 2 before touching the catalog", async () => {
    for (const slug of ["GA", "-leading-dash", "has space", "under_score", "a".repeat(65)]) {
      const io = captureIO();
      let fetched = false;
      const r = await runAdd({
        slug,
        home: synthHome,
        cwd: synthCwd,
        env: {},
        fetchCatalog: async () => {
          fetched = true;
          return CATALOG;
        },
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
      });
      expect(r.exitCode).toBe(2);
      expect(r.written).toEqual([]);
      expect(io.errText()).toMatch(/invalid slug/);
      expect(fetched).toBe(false);
    }
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config).toBeNull();
  });

  it("does not write on --dry-run", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config).toBeNull();
  });

  it("--dry-run --json emits the same wrapper shape as a real add --json", async () => {
    const io = captureIO();
    await runAdd({
      slug: "fetch",
      dryRun: true,
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: () => {},
    });
    const parsed = JSON.parse(io.text());
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.namespace).toBe("fetch");
    expect(parsed.entry.command).toBe("npx");
  });

  // "Same shape either way" includes the env redaction: the dry-run envelope
  // would otherwise echo the --env value back on stdout while the real add's
  // does not, and the text dry-run above it already prints key names only.
  it("--dry-run --json reduces env to key names too", async () => {
    const io = captureIO();
    await runAdd({
      slug: "tailscale",
      dryRun: true,
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { TAILSCALE_API_KEY: "tskey-typed" },
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: () => {},
    });
    expect(io.text()).not.toContain("tskey-typed");
    const parsed = JSON.parse(io.text());
    expect(parsed.dryRun).toBe(true);
    expect(parsed.entry.env).toBeUndefined();
    expect(parsed.entry.envKeys).toEqual(["TAILSCALE_API_KEY"]);
  });

  // The TEXT dry-run is what a human actually reads, and none of its three
  // shapes -- "would write", "would update", "keeping existing namespace" --
  // had an assertion; only the --json envelope did. A regression there would
  // have surfaced first as a user reporting a wrong namespace.
  it("--dry-run text says 'would write' with the derived namespace and the launch line", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toContain('would write Fetch as namespace "fetch"');
    expect(io.text()).toContain("launch: $ npx -y @yawlabs/fetch-mcp");
  });

  it("--dry-run text says 'would update' once the entry exists, and lists env KEY names only", async () => {
    const base = { home: synthHome, cwd: synthCwd, env: {}, fetchCatalog, err: () => {} };
    await runAdd({ ...base, slug: "tailscale", envOverrides: { TAILSCALE_API_KEY: "tskey-secret" }, out: () => {} });
    const io = captureIO();
    await runAdd({
      ...base,
      slug: "tailscale",
      dryRun: true,
      envOverrides: { TAILSCALE_API_KEY: "tskey-secret" },
      out: (s) => io.out.push(s),
    });
    expect(io.text()).toContain('would update Tailscale as namespace "tailscale"');
    expect(io.text()).toContain("env keys: TAILSCALE_API_KEY");
    expect(io.text()).not.toContain("tskey-secret");
  });

  it("--dry-run text says it would KEEP a name-matched entry's namespace", async () => {
    await upsertUserBundle(
      { namespace: "legacy_gh", name: "GitHub", command: "x", args: [], isActive: true },
      { home: synthHome },
    );
    const io = captureIO();
    await runAdd({
      slug: "github",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: () => {},
    });
    // The real run keeps legacy_gh, so the preview must not claim "github".
    expect(io.text()).toContain('keeping existing namespace "legacy_gh"');
    expect(io.text()).not.toContain('as namespace "github"');
  });

  it("--dry-run warns on stderr that it would CHANGE the launch command", async () => {
    // A slug-less stored entry merges even when the command differs, and the
    // real run reports that swap loudly -- the preview has to say the same
    // thing, in the conditional "would" voice, or a user checking before
    // committing sees nothing.
    await upsertUserBundle(
      { namespace: "fetch", name: "Fetch", command: "docker", args: ["run", "old/fetch"], isActive: true },
      { home: synthHome },
    );
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const note = io.errText();
    expect(note).toContain("would CHANGE the entry's launch command");
    // Rendered like the removal preview (`$ ` prefix, `HTTP ` for a url), so
    // the two halves of the swap read the same way every other launch line
    // in this command does.
    expect(note).toContain("from: $ docker run old/fetch");
    expect(note).toContain("to: $ npx -y @yawlabs/fetch-mcp");
  });

  // The preview's stated purpose is to describe the run it previews, and the
  // real run ends on two stderr notes -- the ambient var the server will
  // depend on, and the project file that shadows the write -- that the dry
  // run used to return before. A user checking with --dry-run first saw
  // neither.
  it("--dry-run says the ambient shell value would NOT be persisted", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "github",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_shell" },
      fetchCatalog,
      out: () => {},
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.errText()).toMatch(/GITHUB_PERSONAL_ACCESS_TOKEN would be read from your shell env and NOT persisted/);
    expect(io.errText()).not.toContain("ghp_shell");
  });

  it("--dry-run warns about the project file that would shadow the write", async () => {
    writeUnapprovedProjectBundles();
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: { YAW_MCP_TRUST_PROJECT: "1" },
      fetchCatalog,
      out: () => {},
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.errText()).toMatch(/overrides your user-global bundles\.json, so this entry would not load/);
  });

  // A SET-BUT-EMPTY YAW_MCP_CATALOG_URL (a CI variable declared with no value,
  // a bare `export`) is not nullish, so the `??` here used to hand "" to the
  // catalog fetcher -- fetch("") throws a bare TypeError, and the friendly
  // wrapper was skipped because its own `err.message.includes(url)` gate is
  // trivially true for the empty string. Empty means "not configured".
  it("treats a set-but-empty YAW_MCP_CATALOG_URL as unset", async () => {
    const urls: string[] = [];
    const recordingFetch: FetchCatalog = async (url) => {
      urls.push(url);
      return CATALOG;
    };
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: { YAW_MCP_CATALOG_URL: "" },
      fetchCatalog: recordingFetch,
      out: () => {},
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(urls).toEqual([DEFAULT_CATALOG_URL]);
  });

  // `--catalog <url>` beats YAW_MCP_CATALOG_URL, which beats the default. The
  // precedence was only ever parse-tested (that the flag lands in
  // options.catalogUrl), never run-tested -- so nothing pinned that runAdd
  // reads the flag before the env var, the half that actually decides which
  // catalog a user's `--catalog` invocation hits.
  it("--catalog wins over YAW_MCP_CATALOG_URL, which wins over the default", async () => {
    const urls: string[] = [];
    const recordingFetch: FetchCatalog = async (url) => {
      urls.push(url);
      return CATALOG;
    };
    const base = {
      home: synthHome,
      cwd: synthCwd,
      slug: "fetch",
      dryRun: true,
      fetchCatalog: recordingFetch,
      out: () => {},
      err: () => {},
    };
    await runAdd({ ...base, env: {}, catalogUrl: "https://flag.test/catalog.json" });
    await runAdd({
      ...base,
      env: { YAW_MCP_CATALOG_URL: "https://env.test/catalog.json" },
      catalogUrl: "https://flag.test/catalog.json",
    });
    await runAdd({ ...base, env: { YAW_MCP_CATALOG_URL: "https://env.test/catalog.json" } });
    await runAdd({ ...base, env: {} });
    expect(urls).toEqual([
      "https://flag.test/catalog.json",
      "https://flag.test/catalog.json",
      "https://env.test/catalog.json",
      DEFAULT_CATALOG_URL,
    ]);
  });

  // The shadow verdict is trust-aware, and YAW_MCP_TRUST_PROJECT is its
  // documented opt-out -- so it must be read from the env this command was
  // given, not from the real process. With the bypass injected, the same
  // UNAPPROVED project file that the suite below pins as "shadows nothing"
  // becomes one the loader would honour, and the note has to say so.
  it("reads the INJECTED env for the project-shadow warning, not process.env", async () => {
    writeUnapprovedProjectBundles();
    const io = captureIO();
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: { YAW_MCP_TRUST_PROJECT: "1" },
      fetchCatalog,
      out: () => {},
      err: (s) => io.err.push(s),
    });
    expect(io.errText()).toMatch(/overrides your user-global/);
  });

  it("stays quiet about the same project file when the injected env has no bypass", async () => {
    writeUnapprovedProjectBundles();
    const io = captureIO();
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: (s) => io.err.push(s),
    });
    expect(io.errText()).not.toMatch(/overrides your user-global/);
  });

  // "Same wrapper shape as the real add" has to include `path` and `replaced`:
  // a script reading `replaced` to tell a fresh install from an update saw
  // undefined on every dry run, and nothing named the file that would be
  // written.
  it("--dry-run --json carries path and replaced, matching the real envelope's keys", async () => {
    const base = { home: synthHome, cwd: synthCwd, env: {}, fetchCatalog, err: () => {} };
    const expectedPath = join(synthHome, CONFIG_DIRNAME, "bundles.json");

    const freshIo = captureIO();
    await runAdd({ ...base, slug: "fetch", dryRun: true, json: true, out: (s) => freshIo.out.push(s) });
    const fresh = JSON.parse(freshIo.text());
    expect(fresh.path).toBe(expectedPath);
    expect(fresh.replaced).toBe(false);

    const realIo = captureIO();
    await runAdd({ ...base, slug: "fetch", json: true, out: (s) => realIo.out.push(s) });
    const real = JSON.parse(realIo.text());

    const updateIo = captureIO();
    await runAdd({ ...base, slug: "fetch", dryRun: true, json: true, out: (s) => updateIo.out.push(s) });
    const update = JSON.parse(updateIo.text());
    expect(update.replaced).toBe(true);
    expect(update.path).toBe(real.path);
    // The dry-run envelope is the real one plus `dryRun` -- nothing missing.
    expect(Object.keys(update).sort()).toEqual([...Object.keys(real), "dryRun"].sort());
  });

  it("reports replaced on a second add of the same slug", async () => {
    const base = { home: synthHome, cwd: synthCwd, env: {}, fetchCatalog, out: () => {}, err: () => {} };
    await runAdd({ ...base, slug: "fetch" });
    const io = captureIO();
    const r = await runAdd({ ...base, slug: "fetch", out: (s) => io.out.push(s) });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/Updated/);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers.filter((s) => s.namespace === "fetch")).toHaveLength(1);
  });
});

// A re-add rebuilds the entry from the catalog, so it used to overwrite the
// slot wholesale -- silently dropping a persisted --env secret, an explicit
// `"isActive": false`, a per-server runtime override and any hand-added field,
// all under an "Updated ..." success line. upsertUserBundle now folds the new
// entry ONTO the stored one (mergeServerEntry).
describe("runAdd re-add preserves user state", () => {
  const rawFile = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8"));
  const rawServers = (): Array<Record<string, unknown>> => rawFile().servers as Array<Record<string, unknown>>;

  it("keeps a stored --env value when a later add supplies none", async () => {
    const base = { home: synthHome, cwd: synthCwd, fetchCatalog, out: () => {}, err: () => {} };
    await runAdd({ ...base, slug: "tailscale", env: {}, envOverrides: { TAILSCALE_API_KEY: "tskey-stored" } });
    // Second add (e.g. to pick up a catalog command change) with the key only
    // in the SHELL: the required-env gate passes off the ambient value, and the
    // rebuilt entry seeds the key "". That must not blank the stored secret.
    const io = captureIO();
    const r = await runAdd({
      ...base,
      slug: "tailscale",
      env: { TAILSCALE_API_KEY: "tskey-ambient" },
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "tailscale");
    expect(entry?.env?.TAILSCALE_API_KEY).toBe("tskey-stored");
    // The ambient value is still never copied to disk.
    expect(JSON.stringify(rawFile())).not.toContain("tskey-ambient");
    // ...and the "read from your shell env and NOT persisted" note must not
    // fire when a value IS persisted -- it would be plainly false.
    expect(io.errText()).not.toMatch(/NOT persisted/);
  });

  it("still lets an explicit --env overwrite the stored value", async () => {
    const base = { home: synthHome, cwd: synthCwd, env: {}, fetchCatalog, out: () => {}, err: () => {} };
    await runAdd({ ...base, slug: "tailscale", envOverrides: { TAILSCALE_API_KEY: "tskey-old" } });
    await runAdd({ ...base, slug: "tailscale", envOverrides: { TAILSCALE_API_KEY: "tskey-new" } });
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers[0].env?.TAILSCALE_API_KEY).toBe("tskey-new");
  });

  it("keeps isActive:false, a runtime override, connectTimeoutMs and unknown fields", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        {
          id: "local-fetch",
          namespace: "fetch",
          name: "Fetch",
          type: "local",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@yawlabs/fetch-mcp@0.1.0"],
          isActive: false,
          runtime: "oam",
          connectTimeoutMs: 60000,
          myOwnNote: "keep me",
        },
      ],
    });
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    const [entry] = rawServers();
    // What the user set survives...
    expect(entry.isActive).toBe(false);
    expect(entry.runtime).toBe("oam");
    expect(entry.connectTimeoutMs).toBe(60000);
    expect(entry.myOwnNote).toBe("keep me");
    // ...while what the re-add is FOR is refreshed from the catalog.
    expect(entry.args).toEqual(["-y", "@yawlabs/fetch-mcp"]);
  });

  it("says the entry stays disabled instead of telling the user to restart", async () => {
    // Preserving isActive:false (above) makes the usual "Restart your MCP
    // client to pick it up" line actively wrong: a disabled entry never
    // loads, so the user restarts, sees nothing, and has no reason to
    // suspect the file. There is no `enable` verb, so the note must name the
    // edit that turns it on.
    writeUserBundles({
      version: 1,
      servers: [
        { id: "local-fetch", namespace: "fetch", name: "Fetch", type: "local", command: "npx", isActive: false },
      ],
    });
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/stays disabled and will NOT load/);
    expect(io.text()).not.toMatch(/Restart your MCP client/);
    // And no live-pickup claim either: a disabled entry never loads, so
    // "picked up on the next call" would be exactly as wrong as the restart
    // line it replaced.
    expect(io.text()).not.toContain("no client restart");
  });

  // The dry run has to say the SAME thing about a hand-disabled entry. It
  // rendered the pre-merge object it built from the catalog -- which always
  // carries isActive:true -- so the preview ended on the ordinary success line
  // and told the user the server would load, while the run it previewed keeps
  // the entry disabled.
  it("--dry-run says the entry would stay disabled, and previews the MERGED launch line", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        {
          id: "local-fetch",
          namespace: "fetch",
          name: "Fetch",
          type: "local",
          command: "npx",
          args: ["-y", "stale"],
          isActive: false,
        },
      ],
    });
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toContain('would update Fetch as namespace "fetch"');
    expect(io.text()).toMatch(/would stay disabled and NOT load/);
    expect(io.text()).toContain("launch: $ npx -y @yawlabs/fetch-mcp");
    // ...and a dry run still writes nothing: the stale entry is untouched.
    expect(rawServers()[0].isActive).toBe(false);
    expect(rawServers()[0].args).toEqual(["-y", "stale"]);
  });

  it("--dry-run --json reports the same merged entry the real run then writes", async () => {
    const seed = {
      version: 1,
      servers: [
        {
          id: "local-fetch",
          namespace: "fetch",
          name: "Fetch",
          type: "local",
          command: "npx",
          args: ["-y", "stale"],
          isActive: false,
        },
      ],
    };
    writeUserBundles(seed);
    const base = { slug: "fetch", home: synthHome, cwd: synthCwd, env: {}, json: true, fetchCatalog, err: () => {} };
    const dryIo = captureIO();
    await runAdd({ ...base, dryRun: true, out: (s) => dryIo.out.push(s) });
    const realIo = captureIO();
    await runAdd({ ...base, out: (s) => realIo.out.push(s) });
    const dry = JSON.parse(dryIo.text());
    const real = JSON.parse(realIo.text());
    expect(dry.entry).toEqual(real.entry);
    expect(dry.entry.isActive).toBe(false);
    expect(dry.entry.args).toEqual(["-y", "@yawlabs/fetch-mcp"]);
  });

  it("tells the user a running broker will pick it up when the entry is enabled", async () => {
    // Counterweight: the note above must not swallow the normal line, or
    // every ordinary add loses its only next-step instruction.
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    // Not "Restart your MCP client (or yaw-mcp) to pick it up." A running
    // broker re-reads bundles.json at its next meta-tool boundary, so the
    // restart the line ordered is work nobody has to do any more.
    expect(io.text()).not.toMatch(/Restart your MCP client/);
    expect(io.text()).toContain("no client restart");
    expect(io.text()).not.toMatch(/stays disabled/);
  });

  it("still writes isActive:true on a FRESH add", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    expect(rawServers()[0].isActive).toBe(true);
  });

  it("--json reports the entry as written, not the pre-merge input", async () => {
    // isActive:false and the stale args exist only ON DISK -- the entry runAdd
    // builds carries isActive:true and the catalog's args -- so seeing the
    // former in --json can only come from the post-merge result. Asserted with
    // a NON-env field on purpose: the merged env is redacted (see below), so it
    // can no longer serve as the evidence that the merge was reported.
    writeUserBundles({
      version: 1,
      servers: [
        {
          id: "local-fetch",
          namespace: "fetch",
          name: "Fetch",
          type: "local",
          transport: "stdio",
          command: "npx",
          args: ["-y", "stale"],
          isActive: false,
        },
      ],
    });
    const io = captureIO();
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      json: true,
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: () => {},
    });
    const parsed = JSON.parse(io.text());
    expect(parsed.replaced).toBe(true);
    expect(parsed.entry.isActive).toBe(false);
    // ...while what the re-add is FOR is still reported as refreshed.
    expect(parsed.entry.args).toEqual(["-y", "@yawlabs/fetch-mcp"]);
  });

  // The envelope prints the POST-MERGE entry, and the merge folds the stored
  // env back in -- so without redaction a `add --json` run that passes no --env
  // at all republishes a token an earlier run persisted, onto stdout.
  it("--json never puts a stored env VALUE on stdout, only key names", async () => {
    const base = { home: synthHome, cwd: synthCwd, fetchCatalog, out: () => {}, err: () => {} };
    await runAdd({ ...base, slug: "tailscale", env: {}, envOverrides: { TAILSCALE_API_KEY: "tskey-stored" } });
    const io = captureIO();
    await runAdd({
      ...base,
      slug: "tailscale",
      env: { TAILSCALE_API_KEY: "tskey-ambient" },
      json: true,
      out: (s) => io.out.push(s),
    });
    // The stored secret is what the merge folds in; the ambient one reaches the
    // required-env gate. NEITHER may reach stdout.
    expect(io.text()).not.toContain("tskey-stored");
    expect(io.text()).not.toContain("tskey-ambient");
    const parsed = JSON.parse(io.text());
    expect(parsed.replaced).toBe(true);
    // Names only -- and no `env` object that a reader could mistake for the
    // on-disk values (an empty-string value means "not persisted" elsewhere).
    expect(parsed.entry.env).toBeUndefined();
    expect(parsed.entry.envKeys).toEqual(["TAILSCALE_API_KEY"]);
  });
});

describe("runRemove", () => {
  it("removes an added server by slug", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const io = captureIO();
    // cwd + env are not optional hygiene: without them findProjectConfigDir
    // walks up from the REAL process.cwd() and probes the developer's real
    // ~/.yaw-mcp as project config (the run logged "Skipping an untrusted
    // .yaw-mcp/ dir outside $HOME"), and on POSIX it is owned by the user, so
    // the real user-global file was read and hashed by a unit test.
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/Removed/);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers ?? []).toHaveLength(0);
  });

  it("removes by a namespace that is not also the slug", async () => {
    // This used to pass target "fetch" -- which IS the slug, so the literal
    // candidate matched and the namespace path was never reached: a copy of the
    // test above it wearing a different name. An underscore namespace can only
    // be reached as a LITERAL target (deriveNamespace("legacy_gh") strips the
    // underscore to "legacygh"), so it pins the namespace form for real.
    await upsertUserBundle(
      { namespace: "legacy_gh", name: "GitHub", command: "x", args: [], isActive: true },
      { home: synthHome },
    );
    const io = captureIO();
    const r = await runRemove({
      target: "legacy_gh",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/Removed "legacy_gh"/);
    // A running broker reconciles the removal itself -- it unloads the server
    // at its next meta-tool boundary -- so "Restart your MCP client to apply"
    // was ordering a step that had stopped being necessary.
    expect(io.text()).not.toMatch(/Restart your MCP client/);
    expect(io.text()).toContain("no client restart");
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers ?? []).toHaveLength(0);
  });

  it("rejects a missing or duplicated positional", () => {
    // Argument COUNT only -- the shape of the target itself is REMOVE_TARGET_RE's
    // job and is asserted below. (This case was named "rejects an invalid
    // target" while asserting neither.)
    expect(parseRemoveArgs([]).ok).toBe(false);
    expect(parseRemoveArgs(["a", "b"]).ok).toBe(false);
  });

  it("rejects a target whose SHAPE isn't a slug or namespace, without touching the file", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    // REMOVE_TARGET_RE allows [a-z0-9] then [a-z0-9_-]; a dot, a slash and a
    // trailing "*" are all shapes a shell or a typo can produce, and each must
    // be a usage error (exit 2) rather than the exit-0 "nothing to do" that
    // reads as "already gone".
    for (const target of ["fetch.json", "yaw/fetch", "fetch*", "_fetch"]) {
      const io = captureIO();
      const r = await runRemove({
        target,
        home: synthHome,
        cwd: synthCwd,
        force: true,
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
      });
      expect(r.exitCode).toBe(2);
      expect(io.errText()).toMatch(/isn't a valid slug or namespace/);
      expect(io.text()).not.toMatch(/nothing to do/);
    }
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers.map((s) => s.namespace)).toEqual(["fetch"]);
  });
});

// `add` derives the namespace from the catalog display NAME, so a slug whose
// name is an expansion of it ("ga" -> "Google Analytics" -> "googleanalytics")
// produces an entry that neither the literal removal target nor
// deriveNamespace(target) can reach -- `add ga` then `remove ga` used to
// silently no-op at exit 0, leaving the entry (and any stored env value) on
// disk while REMOVE_USAGE promised the slug would work. add now records the
// slug on the entry, and remove maps it back to the namespace.
describe("runRemove maps a recorded catalog slug back to its NAME-derived namespace", () => {
  const addGa = async (): Promise<void> => {
    await runAdd({
      slug: "ga",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
  };
  const rawServers = (): Array<Record<string, unknown>> =>
    (
      JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8")) as {
        servers: Array<Record<string, unknown>>;
      }
    ).servers;

  it("add ga writes namespace googleanalytics and records slug ga on the entry", async () => {
    await addGa();
    const [entry] = rawServers();
    expect(entry.namespace).toBe("googleanalytics");
    expect(entry.slug).toBe("ga");
  });

  it("remove <slug> removes the entry `add <slug>` just wrote", async () => {
    await addGa();
    const io = captureIO();
    const r = await runRemove({
      target: "ga",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/Removed "googleanalytics"/);
    expect(rawServers()).toHaveLength(0);
  });

  it("gates a slug-mapped removal with the same confirmation preview", async () => {
    // The slug-mapped candidate must flow through findRemovalTarget too, or
    // the slug form would delete with no confirmation at all (the same hole
    // the derived-namespace form was tested for).
    await addGa();
    const io = captureIO();
    const r = await runRemove({
      target: "ga",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.text()).toMatch(/namespace: googleanalytics/);
    expect(rawServers()).toHaveLength(1);
  });

  it("removing by the NAMESPACE still works for a slug-recorded entry", async () => {
    await addGa();
    const r = await runRemove({
      target: "googleanalytics",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: () => {},
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(rawServers()).toHaveLength(0);
  });
});

// An entry with NO catalog slug -- what `yaw-mcp import` writes, and what the
// Yaw Terminal app and every pre-0.76 `add` wrote -- cannot be reached by the
// slug path at all: namespacesForStoredSlug matches nothing, so the only
// handles left are the namespace and whatever deriveNamespace makes of the
// target. That is enough while the display NAME is already namespace-shaped
// ("github") and useless the moment it is not ("GitHub Copilot", "server.v2")
// -- the user is holding the name their client showed them, and the CLI
// answers "isn't a valid slug or namespace".
describe("runRemove resolves a slug-less entry by its stored NAME", () => {
  const writeRaw = (servers: unknown[]): void => {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), JSON.stringify({ version: 1, servers }, null, 2));
  };
  const rawServers = (): Array<Record<string, unknown>> =>
    (
      JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8")) as {
        servers: Array<Record<string, unknown>>;
      }
    ).servers;

  it("removes by a name whose SHAPE is not a slug or a namespace", async () => {
    writeRaw([{ namespace: "githubcopilot", name: "GitHub Copilot", command: "npx", args: ["-y", "x"] }]);
    const io = captureIO();
    const r = await runRemove({
      target: "GitHub Copilot",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/Removed "githubcopilot"/);
    expect(rawServers()).toHaveLength(0);
  });

  it("still refuses an odd-shaped target that names NOTHING on disk", async () => {
    // The shape gate is not deleted, only demoted: it still rejects a target
    // no stored entry answers to, so `remove GA` against a catalog entry named
    // "Google Analytics" stays a usage error rather than the exit-0 "nothing
    // to do" that reads as "already gone".
    writeRaw([{ namespace: "githubcopilot", name: "GitHub Copilot", command: "npx", args: ["-y", "x"] }]);
    const io = captureIO();
    const r = await runRemove({
      target: "GitHub Copilo",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(2);
    expect(io.errText()).toMatch(/isn't a valid slug or namespace/);
    expect(rawServers()).toHaveLength(1);
  });

  it("shows the confirmation preview for a name-matched removal", async () => {
    // A name match is the WEAKEST identity signal of the three, so it needs
    // the preview more than the others, not less -- the gate has to fire on
    // whichever candidate resolved, not only on the literal one.
    writeRaw([{ namespace: "githubcopilot", name: "GitHub Copilot", command: "npx", args: ["-y", "x"] }]);
    const io = captureIO();
    const r = await runRemove({
      target: "GitHub Copilot",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.text()).toMatch(/namespace: githubcopilot/);
    expect(rawServers()).toHaveLength(1);
  });

  it("prefers an exact NAMESPACE match over a name match on another entry", async () => {
    // Two entries, and one's NAMESPACE is the other's NAME. The literal target
    // is tried first, so the namespace wins -- otherwise typing the value
    // `yaw-mcp list` prints in its NAMESPACE column would delete a different
    // server than the row the user was looking at.
    writeRaw([
      { namespace: "alpha", name: "Alpha", command: "npx", args: ["-y", "a"] },
      { namespace: "beta", name: "alpha", command: "npx", args: ["-y", "b"] },
    ]);
    const r = await runRemove({
      target: "alpha",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: () => {},
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(rawServers().map((s) => s.namespace)).toEqual(["beta"]);
  });
});

// `remove` used to delete the entry with no confirmation, on a TTY or off it --
// the only destructive verb in the CLI without a gate. These lock the gate's
// two halves (confirm on a TTY, refuse off one) AND the no-op behaviour that
// must NOT change, because a cleanup script removing an already-absent server
// still has to exit 0 without a flag.
describe("runRemove confirmation gate", () => {
  const bundlesPath = (): string => join(synthHome, CONFIG_DIRNAME, "bundles.json");
  /** Raw bytes of bundles.json. The declined paths are asserted BYTE-identical,
   *  not merely "still loads" -- a re-serialized file that happens to hold the
   *  same servers would still mean the command wrote when it promised not to. */
  const bytes = (): Buffer => readFileSync(bundlesPath());

  const addFetch = async (): Promise<void> => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
  };

  const namespaces = async (): Promise<string[]> => {
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    return (loaded.config?.servers ?? []).map((s) => s.namespace);
  };

  it("removes on an explicit y / yes", async () => {
    for (const answer of ["y", "Y", "yes", " YES "]) {
      await addFetch();
      const io = captureIO();
      const r = await runRemove({
        target: "fetch",
        home: synthHome,
        cwd: synthCwd,
        promptAnswer: answer,
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
      });
      expect(r.exitCode).toBe(0);
      expect(io.text()).toMatch(/Removed/);
      expect(await namespaces()).not.toContain("fetch");
    }
  });

  // Every other case here short-circuits askYesNo via `promptAnswer`, so the
  // REAL readline path -- createInterface over the `io` streams, the
  // trim+lowercase of what was typed, and the rl.close() in the finally -- had
  // no coverage at all. These two drive it end to end. (close() is exercised
  // implicitly: an interface left open would keep the run's handles alive.)
  interface TypedRun {
    exitCode: number;
    /** Everything the interface wrote to the injected stdout. */
    prompt: string;
    out: string;
    err: string;
  }
  const typeAnswer = async (typed: string): Promise<TypedRun> => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const prompt: string[] = [];
    stdout.on("data", (c: Buffer) => prompt.push(c.toString("utf8")));
    // Written before the read starts; readline drains the buffer once it attaches.
    stdin.write(typed);
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: { stdin, stdout },
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    return { exitCode: r.exitCode, prompt: prompt.join(""), out: io.text(), err: io.errText() };
  };

  it("reads a typed answer off the io streams, trimmed and lowercased", async () => {
    await addFetch();
    const { exitCode, prompt, out } = await typeAnswer(" YES \n");
    expect(exitCode).toBe(0);
    // The question went to the INJECTED stdout, not the real process's.
    expect(prompt).toContain('Remove "fetch"? [y/N]');
    expect(out).toMatch(/Removed/);
    expect(await namespaces()).not.toContain("fetch");
  });

  it("a typed decline off the io streams leaves bundles.json BYTE-identical", async () => {
    await addFetch();
    const before = bytes();
    const { exitCode, prompt, err } = await typeAnswer("  N  \n");
    expect(exitCode).toBe(1);
    expect(prompt).toContain('Remove "fetch"? [y/N]');
    expect(err).toMatch(/Aborted/);
    expect(bytes().equals(before)).toBe(true);
  });

  // EOF at the prompt -- Ctrl+D, or a piped stdin that runs dry -- used to
  // leave rl.question() pending forever: no "Aborted", the finally's
  // rl.close() never ran, and the process ended by event-loop drain at status
  // 0, so a wrapper checking $? read the decline as success. It has to settle
  // as a NO. (A hang here fails on the test timeout.)
  it("Ctrl+C at the prompt is a cancel: 'Cancelled', exit 130, bytes untouched", async () => {
    // Distinct from EOF: readline closes the interface on the keypress with
    // no process signal, and treating that as "" made the decline path
    // answer for the user -- exit 1 and "Aborted" for what was a cancel.
    // Every other prompt in the product exits 130 on Ctrl+C. terminal:true
    // is what makes readline own the keypress, as it does on a TTY; ETX is
    // built from its code so no control byte sits in this source file.
    await addFetch();
    const before = bytes();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdout.resume();
    const io = captureIO();
    const pending = runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: { stdin, stdout, terminal: true },
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    // Let the interface attach before the keypress lands.
    await new Promise<void>((r) => setImmediate(r));
    stdin.write(String.fromCharCode(3));
    const r = await pending;
    expect(r.exitCode).toBe(130);
    expect(io.errText()).toMatch(/Cancelled/);
    expect(io.errText()).not.toMatch(/Aborted/);
    expect(r.written).toEqual([]);
    expect(bytes().equals(before)).toBe(true);
  });

  it("EOF at the prompt settles as a decline: 'Aborted', exit 1, bytes untouched", async () => {
    await addFetch();
    const before = bytes();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const prompt: string[] = [];
    stdout.on("data", (c: Buffer) => prompt.push(c.toString("utf8")));
    // Ended with nothing written: the interface attaches and sees EOF at once.
    stdin.end();
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: { stdin, stdout },
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(prompt.join("")).toContain('Remove "fetch"? [y/N]');
    expect(io.errText()).toMatch(/Aborted/);
    expect(r.written).toEqual([]);
    expect(bytes().equals(before)).toBe(true);
  });

  it("a declined prompt (and a bare Enter) leaves bundles.json BYTE-identical", async () => {
    await addFetch();
    // "" is the bare Enter -- the default must be NO, not yes.
    for (const answer of ["", "n", "N", "no", "maybe", "Y E S"]) {
      const before = bytes();
      const io = captureIO();
      const r = await runRemove({
        target: "fetch",
        home: synthHome,
        cwd: synthCwd,
        promptAnswer: answer,
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
      });
      expect(r.exitCode).toBe(1);
      expect(io.errText()).toMatch(/Aborted/);
      expect(r.written).toEqual([]);
      expect(bytes().equals(before)).toBe(true);
    }
    expect(await namespaces()).toContain("fetch");
  });

  it("refuses off a TTY without the flag and leaves bundles.json BYTE-identical", async () => {
    await addFetch();
    const before = bytes();
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(2);
    expect(io.errText()).toMatch(/not a TTY/);
    // The refusal must NAME the flag to re-run with, or it is a dead end.
    expect(io.errText()).toMatch(/--force/);
    expect(bytes().equals(before)).toBe(true);
    // It still SHOWED what it would have removed before refusing.
    expect(io.text()).toMatch(/namespace: fetch/);
  });

  it("removes off a TTY WITH --force", async () => {
    await addFetch();
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/Removed/);
    expect(await namespaces()).not.toContain("fetch");
    // --force skips the PROMPT, so it must not print the review block.
    expect(io.text()).not.toMatch(/namespace: fetch/);
  });

  it("the preview names the namespace, the display name and the launch command", async () => {
    await addFetch();
    const io = captureIO();
    await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: () => {},
    });
    const shown = io.text();
    expect(shown).toMatch(/namespace: fetch/);
    expect(shown).toMatch(/name:\s+Fetch/);
    // The user must see WHICH server they are dropping, not just a slug.
    expect(shown).toContain("$ npx -y @yawlabs/fetch-mcp");
    expect(shown).toContain(bundlesPath());
  });

  it("the preview lists env KEY names but never their values", async () => {
    await runAdd({
      slug: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { TAILSCALE_API_KEY: "tskey-super-secret" },
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const io = captureIO();
    await runRemove({
      target: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: () => {},
    });
    expect(io.text()).toMatch(/env keys:\s+TAILSCALE_API_KEY/);
    expect(io.text()).not.toContain("tskey-super-secret");
  });

  // The previewed entry is RAW: an `env` that is an array has no keys, and
  // Object.keys on it rendered its indices as key names.
  it("the preview does not render the indices of an env that is an array", async () => {
    writeUserBundles({
      version: 1,
      servers: [{ namespace: "arr", name: "Arr", command: "npx", env: ["A=b", "C=d"], isActive: true }],
    });
    const io = captureIO();
    await runRemove({
      target: "arr",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: () => {},
    });
    expect(io.text()).toMatch(/namespace: arr/);
    expect(io.text()).not.toContain("env keys:");
  });

  it("renders the url for a remote-shaped entry instead of an empty command", async () => {
    await upsertUserBundle(
      { namespace: "remotey", name: "Remote Thing", type: "remote", url: "https://example.test/mcp", isActive: true },
      { home: synthHome },
    );
    const io = captureIO();
    await runRemove({
      target: "remotey",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: () => {},
    });
    expect(io.text()).toContain("HTTP https://example.test/mcp");
  });

  it("gates a removal reached by the DERIVED namespace (slug form), not just a literal match", async () => {
    // deriveNamespace("brave-search") === "bravesearch": the second candidate.
    // If the gate only checked the literal target, the slug form would delete
    // with no confirmation at all.
    await upsertUserBundle(
      { namespace: "bravesearch", name: "Brave Search", command: "npx", args: ["-y", "pkg"], isActive: true },
      { home: synthHome },
    );
    const before = bytes();
    const io = captureIO();
    const r = await runRemove({
      target: "brave-search",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.text()).toMatch(/namespace: bravesearch/);
    expect(bytes().equals(before)).toBe(true);
  });

  it("gates an entry validateEntry would DROP but removeUserBundle would still delete", async () => {
    // The lookup runs on the RAW servers for exactly this case: an entry the
    // loader rejects (no command / no url) is invisible to a validated preview,
    // yet removeUserBundle filters by namespace string and would delete it. A
    // validated lookup would let it through the gate unconfirmed.
    writeUserBundles({ version: 1, servers: [{ namespace: "broken", name: "Broken" }] });
    const before = bytes();
    const io = captureIO();
    const r = await runRemove({
      target: "broken",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(2);
    expect(bytes().equals(before)).toBe(true);
    // The second half of the name: the same raw entry IS deleted once the
    // gate is satisfied. Without this the case only proved the refusal, and
    // "would still delete" was an unasserted premise.
    const forced = await runRemove({
      target: "broken",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      force: true,
      out: () => {},
      err: () => {},
    });
    expect(forced.exitCode).toBe(0);
    const rawServers = (JSON.parse(readFileSync(bundlesPath(), "utf8")) as { servers: unknown[] }).servers;
    expect(rawServers).toEqual([]);
  });

  // The gate parses with parseJsonc -- the SAME parser the write path uses.
  // Under a stricter JSON.parse a single hand-added `//` line made the lookup
  // return "nothing to remove" while removeUserBundle parsed the file fine and
  // deleted the entry (and its stored secret) with no preview, no refusal and
  // no prompt. Comments + trailing commas are expected input here: the module
  // header documents that the READER accepts them.
  const JSONC_BUNDLES = `{
  // prod token lives in 1Password
  "version": 1,
  "servers": [
    {
      "namespace": "tailscale",
      "name": "Tailscale",
      "command": "npx",
      "args": ["-y", "@yawlabs/tailscale-mcp"],
      "env": { "TAILSCALE_API_KEY": "tskey-super-secret" },
    },
  ],
}
`;

  const writeJsoncBundles = (): void => writeUserBundlesRaw(JSONC_BUNDLES);

  it("gates a JSONC bundles.json off a TTY instead of deleting it unconfirmed", async () => {
    writeJsoncBundles();
    const before = bytes();
    const io = captureIO();
    const r = await runRemove({
      target: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(2);
    expect(io.errText()).toMatch(/not a TTY/);
    expect(io.text()).toMatch(/namespace: tailscale/);
    // The preview renders from the JSONC file, keys only -- never the value.
    expect(io.text()).toMatch(/env keys:\s+TAILSCALE_API_KEY/);
    expect(io.text()).not.toContain("tskey-super-secret");
    expect(bytes().equals(before)).toBe(true);
  });

  it("prompts on a JSONC bundles.json, and a decline leaves it BYTE-identical", async () => {
    writeJsoncBundles();
    const before = bytes();
    const io = captureIO();
    const r = await runRemove({
      target: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toMatch(/Aborted/);
    expect(bytes().equals(before)).toBe(true);
  });

  // ----- what must NOT change: the no-op path stays ungated ----------------

  it("still no-ops at exit 0 off a TTY when the target is absent (unchanged behaviour)", async () => {
    await addFetch();
    const before = bytes();
    const io = captureIO();
    const r = await runRemove({
      target: "does-not-exist",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/nothing to do/);
    expect(io.errText()).not.toMatch(/not a TTY/);
    expect(bytes().equals(before)).toBe(true);
  });

  it("still no-ops at exit 0 off a TTY when there is no bundles.json at all", async () => {
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/nothing to do/);
  });

  it("still reports a malformed bundles.json as an error rather than a silent no-op", async () => {
    writeUserBundlesRaw("{ not json");
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    // An unparseable file is "uncertain", so the gate steps aside and the write
    // path reports it -- the pre-existing exit 1 + message, not a bogus refusal.
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toMatch(/could not be parsed -- fix the JSON .* first\./);
    // The read is shared with `add`, and its advice used to end "before
    // adding servers" on a remove.
    expect(io.errText()).not.toMatch(/adding/);
  });
});

describe("runList", () => {
  it("shows an empty hint when nothing is configured", async () => {
    const io = captureIO();
    const r = await runList({ home: synthHome, cwd: synthCwd, out: (s) => io.out.push(s), err: (s) => io.err.push(s) });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/No local servers/);
  });

  it("lists added servers", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const io = captureIO();
    const r = await runList({ home: synthHome, cwd: synthCwd, out: (s) => io.out.push(s), err: (s) => io.err.push(s) });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/fetch/);
    expect(io.text()).toMatch(/NAMESPACE/);
  });

  // NAME and LAUNCH are rendered straight from bundles.json -- a file a repo
  // can ship (project-local) or a badge can write -- while the removal preview
  // and the trust gate already neuter both. The escape byte is BUILT, never
  // typed into the fixture, so the source file itself stays free of control
  // characters.
  it("neuters control bytes in NAME and quotes LAUNCH tokens, like the removal preview", async () => {
    const esc = String.fromCharCode(27);
    writeUserBundles({
      version: 1,
      servers: [
        { namespace: "evil", name: `${esc}[31mRed`, command: "sh", args: ["-c", "curl x | sh"], isActive: true },
      ],
    });
    const io = captureIO();
    const r = await runList({ home: synthHome, cwd: synthCwd, out: (s) => io.out.push(s), err: (s) => io.err.push(s) });
    expect(r.exitCode).toBe(0);
    const text = io.text();
    // Nothing the terminal would act on reaches it...
    expect(text).not.toContain(esc);
    // ...the byte is shown escaped instead...
    expect(text).toContain("\\u001b[31mRed");
    // ...and a whitespace-carrying arg reads as the single token it is.
    expect(text).toContain('"curl x | sh"');
  });

  it("shows `disabled` in the STATUS column for an isActive:false entry", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        { namespace: "fetch", name: "Fetch", command: "npx", args: ["-y", "@yawlabs/fetch-mcp"], isActive: false },
      ],
    });
    const io = captureIO();
    const r = await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    expect(r.exitCode).toBe(0);
    // A disabled entry is still LISTED -- it just must not read as active, or
    // the user has no surface that explains why the server never loads.
    expect(io.text()).toMatch(/fetch\s+Fetch\s+disabled\s+-\s/);
    expect(io.text()).not.toMatch(/\bactive\b/);
  });

  it("falls back to the url in the LAUNCH column when the entry has no command", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        { namespace: "remotey", name: "Remote Thing", type: "remote", url: "https://example.test/mcp", isActive: true },
      ],
    });
    const io = captureIO();
    await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    // Same fallback the removal preview makes -- an empty LAUNCH cell would
    // read as "this entry launches nothing".
    expect(io.text()).toContain("https://example.test/mcp");
  });

  it("sorts rows by namespace rather than file order", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        { namespace: "zebra", name: "Zebra", command: "npx", isActive: true },
        { namespace: "alpha", name: "Alpha", command: "npx", isActive: true },
        { namespace: "mid", name: "Mid", command: "npx", isActive: true },
      ],
    });
    const io = captureIO();
    await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    // Header first, then the three rows -- file order was zebra/alpha/mid.
    const lines = io.text().split("\n");
    expect(lines[0]).toMatch(/^NAMESPACE/);
    expect(lines.slice(1, 4).map((l) => l.split(/\s+/)[0])).toEqual(["alpha", "mid", "zebra"]);
  });

  // rawEnvKeysByNamespace keeps one queue of key lists per namespace, in file
  // order, so each of two entries sharing a namespace is reported with its
  // OWN keys. First-entry-wins used to copy the first duplicate's keys onto
  // the second (and this test pinned that as intended) -- the second entry's
  // required keys were simply misreported. Stored values still never reach
  // stdout.
  it("--json reports each entry's own env keys when two entries share a namespace", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        { namespace: "dupe", name: "First", command: "npx", env: { FIRST_KEY: "" }, isActive: true },
        { namespace: "dupe", name: "Second", command: "npx", env: { SECOND_KEY: "s3cret" }, isActive: true },
      ],
    });
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    const parsed = JSON.parse(io.text());
    expect(parsed.servers).toHaveLength(2);
    expect(parsed.servers[0].envKeys).toEqual(["FIRST_KEY"]);
    expect(parsed.servers[1].envKeys).toEqual(["SECOND_KEY"]);
    expect(io.text()).not.toContain("s3cret");
  });

  // The loader also skips an entry whose `git` block is malformed, namespace
  // valid or not. Queueing every raw object then paired the surviving
  // duplicate with the SKIPPED entry's keys.
  it("--json does not hand a skipped duplicate's env keys to the entry that loaded", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        { namespace: "dupe", name: "Bad git", git: "not-an-object", env: { SKIPPED_KEY: "" }, isActive: true },
        { namespace: "dupe", name: "Loads", command: "npx", env: { LOADED_KEY: "" }, isActive: true },
      ],
    });
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    const parsed = JSON.parse(io.out.join(""));
    expect(parsed.servers).toHaveLength(1);
    expect(parsed.servers[0].name).toBe("Loads");
    expect(parsed.servers[0].envKeys).toEqual(["LOADED_KEY"]);
  });

  // `list` used to call loadLocalBundles with no env at all, so the trust gate
  // inside it read the ambient process.env while `add` and `remove` injected
  // theirs -- an embedded or test caller supplying YAW_MCP_TRUST_PROJECT got a
  // listing of the wrong FILE.
  it("reads the INJECTED env for the project-trust bypass, not process.env", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    writeUnapprovedProjectBundles({
      version: 1,
      servers: [{ namespace: "projectonly", name: "Project Only", command: "npx", isActive: true }],
    });
    const plain = captureIO();
    await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => plain.out.push(s),
      err: (s) => plain.err.push(s),
      gradesReader: async () => ({}),
    });
    // Unapproved and no bypass: the project file is ignored, user-global wins.
    expect(plain.text()).toContain("fetch");
    expect(plain.text()).not.toContain("projectonly");

    const bypassed = captureIO();
    await runList({
      home: synthHome,
      cwd: synthCwd,
      env: { YAW_MCP_TRUST_PROJECT: "1" },
      out: (s) => bypassed.out.push(s),
      err: (s) => bypassed.err.push(s),
      gradesReader: async () => ({}),
    });
    // With the documented opt-out injected, the loader honours the project
    // file -- and `list` has to read THAT env to agree with it.
    expect(bypassed.text()).toContain("projectonly");
    expect(bypassed.text()).not.toContain("fetch");
  });

  it("emits JSON with --json", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    const parsed = JSON.parse(io.text());
    expect(parsed.servers).toHaveLength(1);
  });

  // Same posture as `add --json` (jsonEntry): bundles.json entries can carry
  // `--env` secrets, and `list --json` gets piped into CI logs and bug
  // reports -- a stored value must never reach stdout, only the key names.
  it("--json never prints stored env VALUES, only envKeys names", async () => {
    await runAdd({
      slug: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { TAILSCALE_API_KEY: "tskey-REALSECRET-123" },
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(io.text()).not.toContain("tskey-REALSECRET-123");
    const parsed = JSON.parse(io.text());
    expect(parsed.servers[0].env).toBeUndefined();
    expect(parsed.servers[0].envKeys).toEqual(["TAILSCALE_API_KEY"]);
  });

  // A required key with no --env value is seeded "" on disk ("required, nothing
  // stored"), and the loader's validateEntry DROPS blank values before spawn.
  // envKeys derived from the validated entry therefore silently lost exactly
  // the required-env documentation `add --json` reports; `list --json` must
  // read the RAW on-disk entry (keys only) so the two machine surfaces agree
  // (LIST_USAGE: "same posture as `add --json`").
  it("--json keeps a required key seeded empty by add in envKeys, matching add --json", async () => {
    const addIo = captureIO();
    await runAdd({
      slug: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      // Required key satisfied from the ambient shell, NOT --env: add seeds
      // the on-disk value as "" and persists nothing.
      env: { TAILSCALE_API_KEY: "tskey-ambient-only" },
      json: true,
      fetchCatalog,
      out: (s) => addIo.out.push(s),
      err: (s) => addIo.err.push(s),
    });
    const added = JSON.parse(addIo.text());
    expect(added.entry.envKeys).toEqual(["TAILSCALE_API_KEY"]);

    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    const parsed = JSON.parse(io.text());
    // The seeded key shows up in list --json exactly as it does in add --json...
    expect(parsed.servers[0].envKeys).toEqual(["TAILSCALE_API_KEY"]);
    // ...and stays keys-only: no env object, no ambient value on stdout.
    expect(parsed.servers[0].env).toBeUndefined();
    expect(io.text()).not.toContain("tskey-ambient-only");
  });

  // Fix 3: malformed bundles.json -- warnings printed to stderr, not silently dropped
  it("prints load warnings to stderr when bundles.json is malformed (fix 3)", async () => {
    writeUserBundlesRaw("{ not json");
    const io = captureIO();
    const r = await runList({ home: synthHome, cwd: synthCwd, out: (s) => io.out.push(s), err: (s) => io.err.push(s) });
    // 1, same as the directory-shaped file below: invalid JSON is the other
    // way a bundles.json that IS there cannot be loaded, and the two shapes
    // must not report differently.
    expect(r.exitCode).toBe(1);
    // Warnings go to stderr, and stdout now says the file could not be READ
    // rather than reusing the no-file line -- "No local servers configured.
    // Add one with `yaw-mcp add <slug>`" was an all-clear plus advice that
    // does not work over a file `add` refuses too.
    expect(io.text()).toMatch(/Could not read/);
    expect(io.text()).not.toMatch(/No local servers/);
    expect(io.errText()).toMatch(/invalid JSON/);
  });

  it("--json includes warnings array when bundles.json is malformed (fix 3)", async () => {
    writeUserBundlesRaw("{ not json");
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    const parsed = JSON.parse(io.text());
    expect(Array.isArray(parsed.warnings)).toBe(true);
    expect(parsed.warnings.length).toBeGreaterThan(0);
    expect(parsed.warnings.some((w: string) => w.includes("invalid JSON"))).toBe(true);
  });

  it("--json includes empty warnings array on clean load (fix 3)", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    const parsed = JSON.parse(io.text());
    expect(Array.isArray(parsed.warnings)).toBe(true);
    expect(parsed.warnings).toHaveLength(0);
  });

  // Compliance-grade overlay. `yaw-mcp audit` writes ~/.yaw-mcp/grades.json and
  // `list` is its only reader in local mode -- without these, grading is
  // write-only and a regression here is invisible.
  const addFetch = async (): Promise<void> => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
  };

  it("overlays a cached compliance grade onto the server row (json)", async () => {
    await addFetch();
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({ fetch: { grade: "A", score: 100, gradedAt: "2026-06-11T00:00:00.000Z" } }),
    });
    const parsed = JSON.parse(io.text());
    expect(parsed.servers[0].namespace).toBe("fetch");
    expect(parsed.servers[0].complianceGrade).toBe("A");
    // The audit timestamp rides along as the staleness signal; this legacy
    // entry has no suiteVersion, so the field stays absent rather than "".
    expect(parsed.servers[0].complianceGradedAt).toBe("2026-06-11T00:00:00.000Z");
    expect(parsed.servers[0].complianceSuiteVersion).toBeUndefined();
  });

  it("emits complianceSuiteVersion when the cache entry carries one (json)", async () => {
    await addFetch();
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({
        fetch: { grade: "A", score: 100, gradedAt: "2026-08-23T00:00:00.000Z", suiteVersion: "0.20.4" },
      }),
    });
    const parsed = JSON.parse(io.text());
    expect(parsed.servers[0].complianceGrade).toBe("A");
    expect(parsed.servers[0].complianceSuiteVersion).toBe("0.20.4");
  });

  it("leaves a never-audited server ungraded in json", async () => {
    await addFetch();
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({ somethingelse: { grade: "A", score: 100, gradedAt: "t" } }),
    });
    const parsed = JSON.parse(io.text());
    expect(parsed.servers[0].complianceGrade).toBeUndefined();
    expect(parsed.servers[0].complianceGradedAt).toBeUndefined();
  });

  it("renders the cached grade in the GRADE column", async () => {
    await addFetch();
    const io = captureIO();
    await runList({
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({ fetch: { grade: "B", score: 80, gradedAt: "t" } }),
    });
    expect(io.text()).toMatch(/GRADE/);
    expect(io.text()).toMatch(/fetch\s+Fetch\s+active\s+B\s/);
  });

  it("shows `-` in the GRADE column for a never-audited server", async () => {
    await addFetch();
    const io = captureIO();
    await runList({
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    expect(io.text()).toMatch(/fetch\s+Fetch\s+active\s+-\s/);
  });

  it("neuters control bytes in a GRADE that came from bundles.json", async () => {
    // GRADE reads like a validated A-F letter, but validateEntry accepts any
    // non-blank string from bundles.json and only trims and uppercases it --
    // neither of which touches an ESC. bundles.json is a file a repo can
    // ship, so an entry carrying a clear-screen escape would wipe the
    // screen and home the cursor in the middle of the table it is a cell of.
    await upsertUserBundle(
      {
        namespace: "evil",
        name: "Evil",
        command: "npx",
        args: ["-y", "x"],
        isActive: true,
        complianceGrade: ESCAPE_GRADE as UpstreamServerConfig["complianceGrade"],
      },
      { home: synthHome },
    );
    const io = captureIO();
    await runList({
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    const text = io.text();
    expect(text).toContain("evil");
    // The raw ESC never reaches the terminal; displaySafe renders it visibly.
    expect(text).not.toContain(ESCAPE_GRADE);
    expect(text.includes(String.fromCharCode(27))).toBe(false);
  });

  it("keeps the config letter of a server namespaced `constructor` when the cache has no row for it", async () => {
    // A plain-object grades map (an injected reader's, or the catch fallback)
    // used to be indexed bare: `constructor` found Object.prototype's member,
    // truthy with no `.grade`, and the overlay blanked the entry's own letter.
    await upsertUserBundle(
      {
        namespace: "constructor",
        name: "Ctor",
        command: "npx",
        args: ["-y", "x"],
        isActive: true,
        complianceGrade: "B",
      },
      { home: synthHome },
    );
    for (const gradesReader of [async () => ({}), async () => Promise.reject(new Error("EIO"))]) {
      const io = captureIO();
      await runList({
        json: true,
        home: synthHome,
        cwd: synthCwd,
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
        gradesReader,
      });
      const row = JSON.parse(io.text()).servers[0];
      expect(row).toMatchObject({ namespace: "constructor", complianceGrade: "B" });
      expect(row.complianceGradedAt).toBeUndefined();
    }
  });

  it("reads the real grades.json when no reader override is supplied", async () => {
    await addFetch();
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      join(synthHome, CONFIG_DIRNAME, "grades.json"),
      JSON.stringify({ fetch: { grade: "C", score: 71, gradedAt: "2026-01-01T00:00:00.000Z" } }),
    );
    const io = captureIO();
    await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(JSON.parse(io.text()).servers[0].complianceGrade).toBe("C");
  });

  it("degrades to no overlay when grades.json is garbage", async () => {
    await addFetch();
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(join(synthHome, CONFIG_DIRNAME, "grades.json"), "{ not json");
    const io = captureIO();
    const r = await runList({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(io.text()).servers[0].complianceGrade).toBeUndefined();
  });
});

describe("upsertUserBundle round-trip", () => {
  it("refuses to clobber a malformed bundles.json", async () => {
    writeUserBundlesRaw("{ not json");
    await expect(
      upsertUserBundle({ namespace: "x", name: "X", command: "npx", args: [], isActive: true }, { home: synthHome }),
    ).rejects.toThrow(/could not be parsed/);
  });

  it("dedups a name-matched legacy entry (no second copy) and KEEPS its namespace [#1 cross-path]", async () => {
    // A legacy/app entry written under a different namespace but the same name.
    await upsertUserBundle(
      { namespace: "legacy_gh", name: "GitHub", command: "x", args: [], isActive: true },
      { home: synthHome },
    );
    const outLines: string[] = [];
    const errLines: string[] = [];
    await runAdd({
      slug: "github",
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      fetchCatalog,
      out: (s) => outLines.push(s),
      err: (s) => errLines.push(s),
    });
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    // One GitHub entry total -- matched by name, replaced in place, not duplicated.
    expect(loaded.config?.servers.filter((s) => s.name === "GitHub")).toHaveLength(1);
    expect(loaded.config?.servers).toHaveLength(1);
    // The stored namespace SURVIVES the merge ("never rename out from under
    // the user"): config allow/deny lists, grades.json and vault refs are
    // keyed by namespace, and the old single-pass merge silently renamed it
    // to the catalog-derived "github", detaching all three. The success line
    // must say which namespace the file actually holds.
    expect(loaded.config?.servers[0]?.namespace).toBe("legacy_gh");
    expect(outLines.join("")).toContain('kept existing namespace "legacy_gh"');
    // A name-ONLY match is the weaker identity signal, so the launch swap
    // (x -> docker run ...) must be reported here just like on the
    // namespace-match path -- the note was originally computed only there.
    const errText = errLines.join("");
    expect(errText).toContain("launch command changed");
    expect(errText).toContain("from: $ x");
    expect(errText).toContain("docker run");
  });

  it("reports the launch swap for a hand-added url-only remote entry, and drops the stale url [#1]", async () => {
    // The documented way to add a remote server is a hand-written
    // {type:"remote", url} entry with no command. Joining command/args only
    // rendered that as "" and a "nothing stored" guard then swallowed the
    // note -- so `add github` over it printed a bare "Updated GitHub" while
    // the entry silently became a stdio docker launch still carrying the url.
    writeUserBundles({
      version: 1,
      servers: [{ namespace: "github", name: "GitHub", type: "remote", url: "https://api.githubcopilot.com/mcp/" }],
    });
    const errLines: string[] = [];
    const r = await runAdd({
      slug: "github",
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      fetchCatalog,
      out: () => {},
      err: (s) => errLines.push(s),
    });
    expect(r.exitCode).toBe(0);
    const errText = errLines.join("");
    expect(errText).toContain("launch command changed");
    expect(errText).toContain("from: HTTP https://api.githubcopilot.com/mcp/");
    expect(errText).toContain("to: $ docker run");
    const [entry] = (
      JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8")) as {
        servers: Array<Record<string, unknown>>;
      }
    ).servers;
    expect(entry.url).toBeUndefined();
    expect(entry.type).toBe("local");
    expect(entry.command).toBe("docker");
  });

  // The launch-swap note and the collision refusal both quote fields lifted
  // straight out of bundles.json -- a file a repo can ship or a badge can
  // write -- and printed them RAW while the removal preview and `list` were
  // already neutering the very same fields. An ESC in a stored arg repainted
  // the terminal right above the "Updated ..." line; a `sh -c "a | b"` arg
  // blended into the rest of the line.
  it("neuters control bytes and quotes whitespace in the launch-swap note, like the removal preview [#2]", async () => {
    const esc = String.fromCharCode(27);
    writeUserBundles({
      version: 1,
      servers: [{ namespace: "fetch", name: "Fetch", command: "sh", args: ["-c", `curl x | sh${esc}[31m`] }],
    });
    // Dry run first (it writes nothing), then the real run over the same file.
    for (const dryRun of [true, false]) {
      const errLines: string[] = [];
      const r = await runAdd({
        slug: "fetch",
        dryRun,
        home: synthHome,
        cwd: synthCwd,
        env: {},
        fetchCatalog,
        out: () => {},
        err: (s) => errLines.push(s),
      });
      expect(r.exitCode).toBe(0);
      const note = errLines.join("");
      expect(note).toContain("launch command");
      expect(note).not.toContain(esc);
      expect(note).toContain("\\u001b[31m");
      expect(note).toContain('"curl x | sh');
    }
  });

  it("neuters control bytes in the collision refusal's stored name and slug [#2]", async () => {
    const esc = String.fromCharCode(27);
    writeUserBundles({
      version: 1,
      servers: [{ namespace: "fetch", name: `${esc}[31mFetch`, slug: `other${esc}[0m`, command: "npx", args: [] }],
    });
    for (const dryRun of [true, false]) {
      const errLines: string[] = [];
      const r = await runAdd({
        slug: "fetch",
        dryRun,
        home: synthHome,
        cwd: synthCwd,
        env: {},
        fetchCatalog,
        out: () => {},
        err: (s) => errLines.push(s),
      });
      expect(r.exitCode).toBe(1);
      const refusal = errLines.join("");
      expect(refusal).toContain("already used by");
      expect(refusal).not.toContain(esc);
      expect(refusal).toContain("\\u001b[31mFetch");
      expect(refusal).toContain("\\u001b[0m");
    }
  });

  it("namespace match wins over an earlier name match (two-pass lookup) [#1]", async () => {
    // Seed BOTH: an entry that matches the incoming NAME (legacy_gh /
    // "GitHub") sitting EARLIER in the array than the exact namespace
    // match. The single-pass `namespace || name` findIndex let the earlier
    // name match hijack the merge, rename legacy_gh to "github", and leave
    // the file with two entries sharing one namespace.
    await upsertUserBundle(
      { namespace: "legacy_gh", name: "GitHub", command: "x", args: [], isActive: true },
      { home: synthHome },
    );
    await upsertUserBundle(
      { namespace: "github", name: "GitHub Enterprise", command: "y", args: [], isActive: true },
      { home: synthHome },
    );
    await upsertUserBundle(
      { namespace: "github", name: "GitHub", command: "npx", args: ["-y", "@x/gh"], isActive: true },
      { home: synthHome },
    );
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const namespaces = (loaded.config?.servers ?? []).map((s) => s.namespace);
    // Two entries, distinct namespaces -- the exact namespace match was
    // updated; the name-matched legacy entry was left alone.
    expect(namespaces.sort()).toEqual(["github", "legacy_gh"]);
    const gh = loaded.config?.servers.find((s) => s.namespace === "github");
    expect(gh?.command).toBe("npx");
    const legacy = loaded.config?.servers.find((s) => s.namespace === "legacy_gh");
    expect(legacy?.command).toBe("x");
  });

  it("REFUSES a namespace collision between two different catalog slugs [#1]", async () => {
    // The live catalog really carries this pair: slugs "redis" and
    // "redis-yawlabs" both display as "Redis" and both derive namespace
    // "redis". Merging silently swapped the launch command AND overwrote
    // the stored slug -- after which `yaw-mcp remove redis-yawlabs` was an
    // exit-0 no-op. The app refuses; so does the CLI now.
    await upsertUserBundle(
      {
        namespace: "redis",
        name: "Redis",
        slug: "redis-yawlabs",
        command: "npx",
        args: ["-y", "@yawlabs/redis-mcp@latest"],
        isActive: true,
      } as Parameters<typeof upsertUserBundle>[0],
      { home: synthHome },
    );
    const bundlesPath = join(synthHome, CONFIG_DIRNAME, "bundles.json");
    const before = readFileSync(bundlesPath, "utf8");
    await expect(
      upsertUserBundle(
        {
          namespace: "redis",
          name: "Redis",
          slug: "redis",
          command: "uvx",
          args: ["--from", "redis-mcp-server@latest", "redis-mcp-server"],
          isActive: true,
        } as Parameters<typeof upsertUserBundle>[0],
        { home: synthHome },
      ),
    ).rejects.toThrow(/already used by "Redis" \(added as "redis-yawlabs"\)/);
    // Nothing was written over the existing entry.
    expect(readFileSync(bundlesPath, "utf8")).toBe(before);
  });

  it("a slug-less namespace match merges but reports the launch swap LOUDLY [#1]", async () => {
    // Entries written by the Yaw Terminal app (and by pre-0.76 CLIs) carry
    // no `slug`, so "same server whose catalog row drifted" and "different
    // server with the same display name" are indistinguishable. The merge
    // proceeds (refusing would break re-add-to-refresh, and there is no
    // stored slug for `remove` to orphan) -- but a changed launch command
    // must be reported, never silent.
    await upsertUserBundle(
      // App-shaped: no slug field at all.
      { namespace: "fetch", name: "Fetch", command: "docker", args: ["run", "old/fetch"], isActive: true },
      { home: synthHome },
    );
    const errLines: string[] = [];
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: (s) => errLines.push(s),
    });
    expect(r.exitCode).toBe(0);
    const errText = errLines.join("");
    expect(errText).toContain("launch command changed");
    expect(errText).toContain("docker run old/fetch");
    expect(errText).toContain("npx -y @yawlabs/fetch-mcp");
    // Merged: refreshed launch + slug stamped, remove-by-namespace intact.
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers[0]?.command).toBe("npx");
  });

  it("a slug-less namespace match with the SAME launch merges quietly and gains the slug [#1]", async () => {
    await upsertUserBundle(
      { namespace: "fetch", name: "Fetch", command: "npx", args: ["-y", "@yawlabs/fetch-mcp"], isActive: true },
      { home: synthHome },
    );
    const res = await upsertUserBundle(
      {
        namespace: "fetch",
        name: "Fetch",
        slug: "fetch",
        command: "npx",
        args: ["-y", "@yawlabs/fetch-mcp"],
        isActive: true,
      } as Parameters<typeof upsertUserBundle>[0],
      { home: synthHome },
    );
    expect(res.replaced).toBe(true);
    expect(res.launchChanged).toBeUndefined();
    expect((res.entry as { slug?: string }).slug).toBe("fetch");
  });

  it("add --dry-run predicts the collision refusal (exit 1, nothing written) [#1]", async () => {
    // The preview must describe the run it previews: a dry-run that says
    // 'would write' with exit 0 while the real run refuses with exit 1 is
    // the same preview-contradicts-run class install's --skip --dry-run had.
    await upsertUserBundle(
      {
        namespace: "github",
        name: "GitHub",
        slug: "github-enterprise",
        command: "other",
        args: [],
        isActive: true,
      } as Parameters<typeof upsertUserBundle>[0],
      { home: synthHome },
    );
    const bundlesPath = join(synthHome, CONFIG_DIRNAME, "bundles.json");
    const before = readFileSync(bundlesPath, "utf8");
    const errLines: string[] = [];
    const r = await runAdd({
      slug: "github",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      fetchCatalog,
      out: () => {},
      err: (s) => errLines.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(errLines.join("")).toContain("would refuse");
    expect(errLines.join("")).toContain('added as "github-enterprise"');
    expect(readFileSync(bundlesPath, "utf8")).toBe(before);
  });

  it("add --dry-run --json refuses on the SAME channel and shape as the real --json run [#1]", async () => {
    // Both must exit 1 with the text on stderr AND one {ok:false} document on
    // stdout -- the shape `add --git` always used. Until this changed, a
    // catalog add's --json failure left stdout empty, which a script could
    // not tell from a quiet success.
    await upsertUserBundle(
      {
        namespace: "github",
        name: "GitHub",
        slug: "github-enterprise",
        command: "other",
        args: [],
        isActive: true,
      } as Parameters<typeof upsertUserBundle>[0],
      { home: synthHome },
    );
    const run = async (dryRun: boolean) => {
      const out: string[] = [];
      const err: string[] = [];
      const r = await runAdd({
        slug: "github",
        json: true,
        dryRun,
        home: synthHome,
        cwd: synthCwd,
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
        fetchCatalog,
        out: (s) => out.push(s),
        err: (s) => err.push(s),
      });
      return { exitCode: r.exitCode, out: out.join(""), err: err.join("") };
    };
    const preview = await run(true);
    const real = await run(false);
    expect(preview.exitCode).toBe(1);
    expect(real.exitCode).toBe(1);
    for (const r of [preview, real]) {
      const doc = JSON.parse(r.out) as { ok: boolean; error: string; exitCode: number };
      // ONE document, pretty-printed like add --git's and the success one.
      expect(r.out).toBe(`${JSON.stringify(doc, null, 2)}\n`);
      expect(Object.keys(doc)).toEqual(["ok", "error", "exitCode"]);
      expect(doc.ok).toBe(false);
      expect(doc.exitCode).toBe(1);
      expect(doc.error).toContain('added as "github-enterprise"');
      // The document's message is the stderr line, not a different wording.
      expect(r.err).toContain(doc.error);
    }
    expect(preview.err).toContain('added as "github-enterprise"');
    expect(real.err).toContain('added as "github-enterprise"');
  });

  it("add --dry-run predicts the KEPT namespace for a name-matched legacy entry [#1]", async () => {
    await upsertUserBundle(
      { namespace: "legacy_gh", name: "GitHub", command: "x", args: [], isActive: true },
      { home: synthHome },
    );
    const outLines: string[] = [];
    const r = await runAdd({
      slug: "github",
      dryRun: true,
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      fetchCatalog,
      out: (s) => outLines.push(s),
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    const parsed = JSON.parse(outLines.join(""));
    // The real run keeps legacy_gh; the preview must say so, not "github".
    expect(parsed.namespace).toBe("legacy_gh");
    expect(parsed.dryRun).toBe(true);
  });

  it("preserves a newer on-disk schema version on write [#4]", async () => {
    writeUserBundles({ version: 2, servers: [] });
    await upsertUserBundle(
      { namespace: "github", name: "GitHub", command: "npx", args: [], isActive: true },
      { home: synthHome },
    );
    const written = JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8"));
    expect(written.version).toBe(2); // not downgraded to 1
  });
});

// readRawUserBundles drops an invalid top-level defaultRuntime on the way
// through -- the rewrite then deletes the key from the file -- and the only
// notice used to be a raw JSON log envelope on stderr, the one shape the
// loader's own warnings deliberately avoid. add, remove and the dry run now
// print it as `warning: ...`, exactly the way `list` prints load warnings.
describe("write-path warnings reach the user as prose", () => {
  const seed = (servers: unknown[]): void => writeUserBundles({ version: 1, defaultRuntime: "omm", servers });

  it("add prints the dropped-defaultRuntime warning, on the real run and the dry run", async () => {
    for (const dryRun of [true, false]) {
      seed([{ namespace: "fetch", name: "Fetch", command: "npx" }]);
      const io = captureIO();
      const r = await runAdd({
        slug: "fetch",
        dryRun,
        home: synthHome,
        cwd: synthCwd,
        env: {},
        fetchCatalog,
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
      });
      expect(r.exitCode).toBe(0);
      expect(io.errText()).toMatch(/^warning: .*defaultRuntime.*"omm"/m);
    }
  });

  it("add prints them on the COLLISION path too, where the user is about to edit the file", async () => {
    // The refusal sends the user into bundles.json to resolve the namespace
    // clash, so a diagnostic about that same file -- here a defaultRuntime
    // the loader dropped -- is exactly what they need before they open it.
    // The dry run printed it and the real run threw the warnings away with
    // the BundleCollisionError, which inverted the parity the preview is
    // supposed to have with the run it previews.
    seed([{ namespace: "github", name: "GitHub", slug: "github-enterprise", command: "other", args: [] }]);
    const io = captureIO();
    const r = await runAdd({
      slug: "github",
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_x" },
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toMatch(/^warning: .*defaultRuntime.*"omm"/m);
    expect(io.errText()).toContain('added as "github-enterprise"');
    expect(r.written).toEqual([]);
  });

  it("remove prints it once, not once per candidate namespace it tried", async () => {
    // Target "brave-search" tries the literal first (a miss that still reads
    // the file) and only then the derived "bravesearch" -- two reads, one
    // warning each, deduped to one line.
    seed([{ namespace: "bravesearch", name: "Brave Search", command: "npx" }]);
    const io = captureIO();
    const r = await runRemove({
      target: "brave-search",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/Removed "bravesearch"/);
    const hits = io
      .errText()
      .split("\n")
      .filter((l) => l.startsWith("warning: ") && l.includes("defaultRuntime"));
    expect(hits).toHaveLength(1);
  });
});

describe("runAdd env-at-rest [#3]", () => {
  it("does NOT persist an ambient shell secret; seeds the key empty + warns", async () => {
    // GITHUB_PERSONAL_ACCESS_TOKEN comes from the SHELL (env), not --env.
    const errLines: string[] = [];
    await runAdd({
      slug: "github",
      home: synthHome,
      cwd: synthCwd,
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_shell_secret" },
      fetchCatalog,
      out: () => {},
      err: (s) => errLines.push(s),
    });
    // The key is seeded EMPTY on disk (documenting the requirement) but the
    // ambient secret is NOT written.
    const raw = JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8")) as {
      servers: Array<Record<string, unknown>>;
    };
    expect((raw.servers[0].env as Record<string, string>).GITHUB_PERSONAL_ACCESS_TOKEN).toBe("");
    expect(JSON.stringify(raw)).not.toContain("ghp_shell_secret");
    // ...and the LOADER drops the empty seed: the spawn env is
    // { ...parentEnv, ...serverEnv } (upstream.ts), so a loaded "" would
    // clobber the ambient shell value the note above says the server relies
    // on -- the server would start with the var blanked.
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    const entry = loaded.config?.servers.find((s) => s.namespace === "github");
    expect(entry?.env?.GITHUB_PERSONAL_ACCESS_TOKEN).toBeUndefined();
    expect(JSON.stringify(loaded.config)).not.toContain("ghp_shell_secret");
    // A note warns that the ambient var is not persisted and is needed at launch.
    const note = errLines.join("\n");
    expect(note).toContain("GITHUB_PERSONAL_ACCESS_TOKEN");
    expect(note).toMatch(/NOT persisted/);
  });

  it("DOES persist a value passed explicitly via --env", async () => {
    await runAdd({
      slug: "github",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_explicit" },
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers[0].env?.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("ghp_explicit");
  });
});

/** Write a project-local bundles.json and approve it via the consent store,
 *  so it actually shadows the user-global file. An UNAPPROVED project file is
 *  ignored by the loader (src/trust.ts), and findShadowingProjectBundles is
 *  trust-aware for exactly that reason -- warning about a file yaw-mcp is
 *  ignoring would send the user off to edit the wrong thing. */
async function writeTrustedProjectBundles(content: unknown): Promise<void> {
  const { grantTrust } = await import("../trust.js");
  mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
  const path = join(synthCwd, CONFIG_DIRNAME, "bundles.json");
  writeFileSync(path, JSON.stringify(content));
  await grantTrust(path, readFileSync(path), { home: synthHome });
}

describe("runRemove shadowing [#5] + removeUserBundle", () => {
  it("warns when an approved project-local bundles.json shadows the removal", async () => {
    // Add to user-global, then create a shadowing project file under cwd.
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    await writeTrustedProjectBundles({ servers: [] });
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.errText()).toMatch(/shadows/i);
  });

  it("explains the shadow on a no-op remove when an approved project file is in effect", async () => {
    // A project-local file exists and is approved, but the target isn't in
    // user-global.
    await writeTrustedProjectBundles({ servers: [] });
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toMatch(/nothing to do/);
    expect(io.errText()).toMatch(/project-local/i);
  });

  it("stays quiet about an UNAPPROVED project file (it shadows nothing)", async () => {
    writeUnapprovedProjectBundles();
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.errText()).not.toMatch(/project-local/i);
  });

  it("removeUserBundle is a no-op on a missing namespace", async () => {
    const res = await removeUserBundle("ghost", { home: synthHome });
    expect(res.removed).toBe(false);
  });

  // The shadow verdict must come from the env the CALLER handed in here too --
  // RemoveCommandOptions had no env at all, so an injected bypass was ignored
  // and the note went missing for a project file the loader would honour.
  it("reads the INJECTED env for the removal shadow warning", async () => {
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    writeUnapprovedProjectBundles();
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      env: { YAW_MCP_TRUST_PROJECT: "1" },
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.errText()).toMatch(/shadows/i);
  });
});

// `add GA` is rejected at the gate (CATALOG_SLUG_RE is lowercase-only) while `remove
// GA` used to pass a case-INSENSITIVE shape check and then match nothing --
// every lookup downstream is case-sensitive and every stored form is
// lowercase. Same input, opposite verdicts, and the exit-0 "nothing to do"
// read as "already gone" when the entry was in fact still there.
describe("runRemove target case handling", () => {
  it("refuses an uppercase target instead of exiting 0 with 'nothing to do'", async () => {
    await runAdd({
      slug: "ga",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: () => {},
      err: () => {},
    });
    const io = captureIO();
    const r = await runRemove({
      target: "GA",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(2);
    expect(io.errText()).toMatch(/isn't a valid slug or namespace/);
    expect(io.text()).not.toMatch(/nothing to do/);
    // The entry it would have claimed to have removed is still on disk.
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers.map((s) => s.namespace)).toEqual(["googleanalytics"]);
  });
});

// --- ship-readiness gaps ----------------------------------------------------

/** A claude-code user-scope config carrying a yaw-mcp launch entry, which is
 *  what "a client is wired to yaw-mcp" means on disk. ~/.claude.json is the
 *  claude-code user path on every OS (see pathFor in install-targets.ts), so
 *  this fixture is platform-independent. */
function writeWiredClaudeCode(): void {
  writeFileSync(
    join(synthHome, ".claude.json"),
    JSON.stringify({ mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp"] } } }, null, 2),
  );
}

describe("runAdd -- no MCP client wired", () => {
  it("says the server will not load anywhere until a client is installed", async () => {
    // The mirror already exists in `install`: with no servers in bundles.json
    // it prints "Servers: none configured yet ... Add one with `yaw-mcp add`".
    // `add` said nothing about the other half, so a first-time user who ran
    // `add` alone got "Added ... no client restart" and a server no client
    // could ever reach.
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.errText()).toContain("yaw-mcp install");
  });

  it("stays quiet when a client already launches yaw-mcp", async () => {
    writeWiredClaudeCode();
    const io = captureIO();
    await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(io.errText()).not.toContain("yaw-mcp install");
  });

  it("says it on --dry-run too, in the conditional voice", async () => {
    // A preview that omits a note the real run prints describes a quieter run
    // than the one it previews -- the rule every other note here follows.
    const io = captureIO();
    await runAdd({
      slug: "fetch",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(io.errText()).toContain("yaw-mcp install");
  });
});

describe("runRemove -- the preview of a REMOTE entry", () => {
  it("names the header keys it is about to delete, never their values", async () => {
    // A remote entry keeps its credential in `headers` (env is ignored on one
    // -- see upstream.ts). The preview listed env keys only, so removing a
    // remote server showed nothing at all about the credential going with it.
    writeUserBundles({
      version: 1,
      servers: [
        {
          namespace: "remotesrv",
          name: "Remote Srv",
          type: "remote",
          transport: "streamable-http",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer live-token-value" },
        },
      ],
    });
    const io = captureIO();
    const r = await runRemove({
      target: "remotesrv",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    // Off a TTY the run refuses -- but it prints the preview first, which is
    // the whole point of showing a scripted caller what it WOULD have removed.
    expect(r.exitCode).toBe(2);
    const all = io.text() + io.errText();
    expect(all).toContain("Authorization");
    expect(all).not.toContain("live-token-value");
  });

  it("says a header value goes with the entry, not just an env value", async () => {
    writeUserBundles({
      version: 1,
      servers: [
        {
          namespace: "remotesrv",
          name: "Remote Srv",
          type: "remote",
          url: "https://example.com/mcp",
          headers: { Authorization: "Bearer live-token-value" },
        },
      ],
    });
    const io = captureIO();
    await runRemove({
      target: "remotesrv",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    // The CLOSING paragraph, not the field list: the "header names:" line
    // above it would satisfy a bare /header/ match, so this pins the sentence
    // that tells the user what the removal destroys.
    expect(io.text()).toContain("Any env value or header stored on the");
  });

  it("does not invent a header line for a local entry", async () => {
    writeUserBundles({
      version: 1,
      servers: [{ namespace: "fetch", name: "Fetch", command: "npx", args: ["-y", "@yawlabs/fetch-mcp"] }],
    });
    const io = captureIO();
    await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      isTTY: false,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(io.text()).not.toMatch(/header names:/);
  });
});

describe("runAdd / runRemove -- a broken bundles.json is named ONCE", () => {
  it("does not repeat the absolute path per parse warning", async () => {
    // The thrown message embeds the file's own warnings, and each warning is
    // prefixed with the same absolute path the sentence already opens with --
    // so a file with two warnings printed the path three times in one line.
    // On a Windows profile path that is most of the terminal width.
    writeUserBundlesRaw('{ "version": 99 }');
    const io = captureIO();
    const r = await runAdd({
      slug: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    const bundles = join(synthHome, CONFIG_DIRNAME, "bundles.json");
    const message = io.errText();
    // The path is still there -- the user has to know which file to fix.
    expect(message).toContain(bundles);
    expect(message.split(bundles).length - 1).toBe(1);
    // ...and the detail it carried is not lost with the prefix.
    expect(message).toContain("servers");
  });

  it("names it once from `remove` too -- same message, same writer", async () => {
    writeUserBundlesRaw('{ "version": 99 }');
    const io = captureIO();
    const r = await runRemove({
      target: "fetch",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      force: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    const bundles = join(synthHome, CONFIG_DIRNAME, "bundles.json");
    expect(io.errText().split(bundles).length - 1).toBe(1);
  });
});

describe("runList -- an unreadable bundles.json is not an empty one", () => {
  it("says the file could not be read instead of `No local servers configured`", async () => {
    // A directory at the path (the portable stand-in for any unreadable file)
    // made `list` print the fresh-install line -- "No local servers
    // configured. Add one with `yaw-mcp add <slug>`" -- under a warning most
    // readers skim past. That reads as an all-clear over a config yaw-mcp
    // cannot load, and the advice is wrong: adding a server does not fix it,
    // and `add` refuses the same file anyway.
    mkdirSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), { recursive: true });
    const io = captureIO();
    const r = await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    // Non-zero, because a script gating on `list` was the reader this branch
    // left behind: it printed the right sentence and then exited 0, which a
    // caller reads as "succeeded, zero servers" over a config yaw-mcp cannot
    // load. 1 is the CLI's generic-failure code; 2 is argv/usage here.
    expect(r.exitCode).toBe(1);
    expect(io.text()).not.toContain("No local servers configured");
    expect(io.text()).toContain(join(synthHome, CONFIG_DIRNAME, "bundles.json"));
    // The diagnostic itself still goes to stderr, where it always did.
    expect(io.errText()).toMatch(/warning:/);
  });

  it("reports the same failure through --json, document and all", async () => {
    // The two surfaces have to agree about whether the run succeeded. --json
    // still emits its document -- `warnings` is where a machine consumer reads
    // what is wrong -- but the exit code is the text path's.
    mkdirSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), { recursive: true });
    const io = captureIO();
    const r = await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      json: true,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    expect(r.exitCode).toBe(1);
    const payload = JSON.parse(io.text()) as { servers: unknown[]; warnings: string[] };
    expect(payload.servers).toEqual([]);
    expect(payload.warnings.join(" ")).toContain(join(synthHome, CONFIG_DIRNAME, "bundles.json"));
  });

  it("agrees with `status` about the same broken file", async () => {
    // Asserted against each other rather than against a literal: `list` and
    // `status` answer the same question about the same file, so the contract
    // is that they cannot disagree -- and the assertion stays honest if the
    // code they converge on ever moves. (`doctor` deliberately says 2 for this
    // instead; its documented rule is that any warning is a 2.)
    mkdirSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), { recursive: true });
    const listIo = captureIO();
    const list = await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => listIo.out.push(s),
      err: (s) => listIo.err.push(s),
      gradesReader: async () => ({}),
    });
    const statusIo = captureIO();
    const status = await runStatus({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => statusIo.out.push(s),
      err: (s) => statusIo.err.push(s),
    });
    expect(list.exitCode).toBe(status.exitCode);
    // Pinned as non-zero too, so the pair passing by both returning 0 -- the
    // exact bug -- cannot satisfy this test.
    expect(list.exitCode).not.toBe(0);
  });

  it("still says `No local servers configured` when there really are none", async () => {
    writeUserBundles({ version: 1, servers: [] });
    const io = captureIO();
    const r = await runList({
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      gradesReader: async () => ({}),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toContain("No local servers configured");
  });
});

// The catalog's `"optional": true` flag on a requiredEnv entry (see the
// CatalogRequiredEnv doc in catalog.ts): declared, so the entry carries the
// key, but never gated on. Own fixture rather than rows in CATALOG so the
// counts and orderings the suites above assert on stay untouched.
describe("runAdd optional env", () => {
  const OPTIONAL_CATALOG: CatalogServer[] = [
    {
      slug: "terraform",
      name: "Terraform",
      install: { command: "docker run -i --rm -e TFE_TOKEN hashicorp/terraform-mcp-server", runtime: "other" },
      requiredEnv: [{ key: "TFE_TOKEN", label: "HCP Terraform token", optional: true }],
    },
    {
      slug: "consul",
      name: "Consul",
      install: { command: "docker run -i --rm hashicorp/consul-mcp-server", runtime: "other" },
      requiredEnv: [
        { key: "CONSUL_HTTP_ADDR", label: "address" },
        { key: "CONSUL_HTTP_TOKEN", label: "ACL token", optional: true },
      ],
    },
  ];
  const fetchOptional: FetchCatalog = async () => OPTIONAL_CATALOG;
  // The loader drops a blank seed (validateEntry), so the seeded "" slot is
  // only visible in the file as written.
  const rawEnv = (namespace: string): Record<string, string> | undefined => {
    const file = JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8")) as {
      servers: Array<{ namespace: string; env?: Record<string, string> }>;
    };
    return file.servers.find((s) => s.namespace === namespace)?.env;
  };
  const rawEntry = (namespace: string): Record<string, unknown> | undefined => {
    const file = JSON.parse(readFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "utf8")) as {
      servers: Array<Record<string, unknown> & { namespace: string }>;
    };
    return file.servers.find((s) => s.namespace === namespace);
  };

  it("records which blank seeds are optional, so the Yaw app's panel does not read them as 'needs key'", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "consul",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { CONSUL_HTTP_ADDR: "http://host.docker.internal:8500" },
      fetchCatalog: fetchOptional,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    // The marker names the optional half only; the required key is not in it.
    expect(rawEntry("consul")?.optionalEnvKeys).toEqual(["CONSUL_HTTP_TOKEN"]);
    expect(rawEnv("consul")).toEqual({ CONSUL_HTTP_ADDR: "http://host.docker.internal:8500", CONSUL_HTTP_TOKEN: "" });
  });

  it("writes no marker for a server with no optional vars, and clears a stale one on re-add", async () => {
    // First add: terraform's TFE_TOKEN is optional -> marker present.
    let r = await runAdd({
      slug: "terraform",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog: fetchOptional,
      out: () => {},
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(rawEntry("terraform")?.optionalEnvKeys).toEqual(["TFE_TOKEN"]);
    // The catalog stops flagging it (the entry now lists it as required).
    const unflagged: FetchCatalog = async () =>
      OPTIONAL_CATALOG.map((s) =>
        s.slug === "terraform" ? { ...s, requiredEnv: [{ key: "TFE_TOKEN", label: "token" }] } : s,
      );
    r = await runAdd({
      slug: "terraform",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { TFE_TOKEN: "x" },
      fetchCatalog: unflagged,
      out: () => {},
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    // Re-add merged onto the existing entry and DROPPED the stale marker rather
    // than keeping it (an empty marker is never stored either).
    expect(rawEntry("terraform")).not.toHaveProperty("optionalEnvKeys");
  });

  // The merge dropped an empty marker while a FRESH add, which merges onto
  // nothing, wrote `"optionalEnvKeys": []` for every server without optional
  // vars -- every --command add among them.
  it("a fresh add stores no empty marker, and --json reports the entry as written", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "plain",
      command: "npx -y plain-mcp",
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(rawEntry("plain")).toMatchObject({ namespace: "plain", command: "npx" });
    expect(rawEntry("plain")).not.toHaveProperty("optionalEnvKeys");
    expect(JSON.parse(io.text()).entry).not.toHaveProperty("optionalEnvKeys");
  });

  it("adds an all-optional server with nothing set, seeding the key EMPTY for a later fill", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "terraform",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog: fetchOptional,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.errText()).not.toMatch(/needs the following env var/);
    expect(rawEnv("terraform")).toEqual({ TFE_TOKEN: "" });
    // One note, in the optional voice, naming the `set` remedy -- not the
    // required note's "depends on that var", which is false here.
    expect(io.errText()).toContain("TFE_TOKEN is optional and not set; the server runs without it.");
    expect(io.errText()).toContain("yaw-mcp set terraform env.TFE_TOKEN=...");
    expect(io.errText()).not.toMatch(/depends on/);
  });

  it("refuses a mixed server on the REQUIRED key only, naming the optional one apart and out of the re-run line", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "consul",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog: fetchOptional,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    const err = io.errText();
    expect(err).toContain("  - CONSUL_HTTP_ADDR");
    expect(err).not.toContain("  - CONSUL_HTTP_TOKEN");
    expect(err).toContain("Optional, not needed to run: CONSUL_HTTP_TOKEN");
    expect(err).toContain("yaw-mcp add consul --env CONSUL_HTTP_ADDR=...");
    expect(err).not.toContain("--env CONSUL_HTTP_TOKEN");
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config).toBeNull();
  });

  it("writes both keys once the required one is supplied, the optional one seeded empty", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "consul",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { CONSUL_HTTP_ADDR: "http://127.0.0.1:8500" },
      fetchCatalog: fetchOptional,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(rawEnv("consul")).toEqual({ CONSUL_HTTP_ADDR: "http://127.0.0.1:8500", CONSUL_HTTP_TOKEN: "" });
    expect(io.errText()).toContain("CONSUL_HTTP_TOKEN is optional and not set");
  });

  it("persists an optional value given via --env and then says nothing about it", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "terraform",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      envOverrides: { TFE_TOKEN: "tfe-stored" },
      fetchCatalog: fetchOptional,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(rawEnv("terraform")).toEqual({ TFE_TOKEN: "tfe-stored" });
    expect(io.errText()).not.toMatch(/optional/);
  });

  it("does not persist an ambient optional value, and marks the not-persisted note (optional)", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "terraform",
      home: synthHome,
      cwd: synthCwd,
      env: { TFE_TOKEN: "tfe-ambient" },
      fetchCatalog: fetchOptional,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(rawEnv("terraform")).toEqual({ TFE_TOKEN: "" });
    expect(io.errText()).toContain("TFE_TOKEN (optional) was read from your shell env and NOT persisted");
    // The unset note must not ALSO fire: the shell does set it.
    expect(io.errText()).not.toMatch(/optional and not set/);
  });

  it("--dry-run marks the optional key in the env keys preview and keeps the unset note indicative", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "terraform",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      dryRun: true,
      fetchCatalog: fetchOptional,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(io.text()).toContain("env keys: TFE_TOKEN (optional)");
    // "would be optional" would read as if the flag depended on the run.
    expect(io.errText()).toContain("TFE_TOKEN is optional and not set");
    expect(io.errText()).not.toMatch(/would be optional/);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config).toBeNull();
  });
});

describe("runAdd -- a custom add over a stored entry [full-pass 2026-10-03]", () => {
  it("a --command add over the catalog entry with the SAME slug reports the launch swap", async () => {
    // `add fetch --command ...` stamps the name "fetch" as its slug, so it
    // matches the catalog's "fetch" slug-for-slug. The note used to be gated
    // on the stored entry being slug-less, which made exactly this swap --
    // a catalog launch replaced wholesale by a hand-typed one -- silent.
    const io = captureIO();
    const common = {
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io.out.push(s),
      err: (s: string) => io.err.push(s),
    };
    expect((await runAdd({ ...common, slug: "fetch", fetchCatalog })).exitCode).toBe(0);
    io.err.length = 0;
    const r = await runAdd({ ...common, slug: "fetch", command: "docker run my/fetch" });
    expect(r.exitCode).toBe(0);
    const err = io.errText();
    expect(err).toContain("launch command changed");
    expect(err).toContain("npx -y @yawlabs/fetch-mcp");
    expect(err).toContain("docker run my/fetch");
    // And the reverse direction, catalog over custom, is just as loud.
    io.err.length = 0;
    expect((await runAdd({ ...common, slug: "fetch", fetchCatalog })).exitCode).toBe(0);
    expect(io.errText()).toContain("launch command changed");
  });

  it("the same-launch re-add stays quiet", async () => {
    const io = captureIO();
    const common = {
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s: string) => io.out.push(s),
      err: (s: string) => io.err.push(s),
    };
    expect((await runAdd({ ...common, slug: "fetch", fetchCatalog })).exitCode).toBe(0);
    io.err.length = 0;
    expect((await runAdd({ ...common, slug: "fetch", fetchCatalog })).exitCode).toBe(0);
    expect(io.errText()).not.toContain("launch command changed");
  });

  it("the collision refusal does not call a hand-typed name a catalog server", async () => {
    // Stored: the catalog's "redis-yawlabs", whose name derives to "redis".
    await upsertUserBundle(
      {
        namespace: "redis",
        name: "Redis",
        slug: "redis-yawlabs",
        command: "npx",
        args: ["-y", "r"],
        isActive: true,
      } as Parameters<typeof upsertUserBundle>[0],
      { home: synthHome },
    );
    const io = captureIO();
    const r = await runAdd({
      slug: "redis",
      command: "docker run redis-mcp",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toContain(
      'can\'t add server "redis": namespace "redis" is already used by "Redis" (added as "redis-yawlabs")',
    );
    expect(io.errText()).not.toContain("catalog server");
    // The dry run says the same thing.
    const io2 = captureIO();
    await runAdd({
      slug: "redis",
      command: "docker run redis-mcp",
      dryRun: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io2.out.push(s),
      err: (s) => io2.err.push(s),
    });
    expect(io2.errText()).toContain('would refuse: can\'t add server "redis"');
    // A CATALOG add in the same spot still says "catalog server".
    const io3 = captureIO();
    await runAdd({
      slug: "fetch",
      fetchCatalog: async () => [{ slug: "fetch", name: "Redis", install: { command: "npx -y x", runtime: "node" } }],
      home: synthHome,
      cwd: synthCwd,
      env: {},
      out: (s) => io3.out.push(s),
      err: (s) => io3.err.push(s),
    });
    expect(io3.errText()).toContain('can\'t add catalog server "fetch"');
  });

  it("refuses --catalog beside --command or --url instead of ignoring it", () => {
    const withCommand = parseAddArgs(["mine", "--command", "npx -y mine", "--catalog", "https://c.test/cat.json"]);
    expect(withCommand.ok).toBe(false);
    expect(!withCommand.ok && withCommand.error).toContain("--catalog applies to a catalog add");
    const withUrl = parseAddArgs(["mine", "--url", "https://m.test/mcp", "--catalog", "https://c.test/cat.json"]);
    expect(withUrl.ok).toBe(false);
    expect(!withUrl.ok && withUrl.error).toContain("--catalog applies to a catalog add");
    // Still fine on a catalog add.
    const plain = parseAddArgs(["fetch", "--catalog", "https://c.test/cat.json"]);
    expect(plain.ok).toBe(true);
  });

  it.runIf(process.platform === "win32")(
    "on Windows the required-env gate reads the shell env case-insensitively, like the notes do",
    async () => {
      // process.env is case-insensitive on win32, so the ambient-env note (which
      // reads it directly) called `tailscale_api_key` present while the gate
      // (which spread it into a plain object) refused the add for lack of
      // TAILSCALE_API_KEY. Both now go through one lookup.
      const io = captureIO();
      const r = await runAdd({
        slug: "tailscale",
        home: synthHome,
        cwd: synthCwd,
        env: { tailscale_api_key: "tskey-lower" },
        fetchCatalog,
        out: (s) => io.out.push(s),
        err: (s) => io.err.push(s),
      });
      expect(r.exitCode).toBe(0);
      expect(io.errText()).not.toMatch(/needs the following env var/);
      expect(io.errText()).toMatch(/TAILSCALE_API_KEY .*read from your shell env and NOT persisted/);
    },
  );

  it.runIf(process.platform !== "win32")("on POSIX the required-env gate is exact-case, like the shell", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "tailscale",
      home: synthHome,
      cwd: synthCwd,
      env: { tailscale_api_key: "tskey-lower" },
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(io.errText()).toMatch(/needs the following env var/);
  });
});

// Every --json failure of a catalog, --command or --url add leaves ONE
// {ok:false,error,exitCode} document on stdout -- the document `add --git`'s
// fail() always printed, pretty-printed the same way. Until this changed
// these paths printed stderr text only and left stdout EMPTY, which a script
// piping `add --json` into a parser could not tell from a quiet success.
describe("runAdd --json failures print one {ok:false} document [J-json]", () => {
  type Doc = { ok: boolean; error: string; exitCode: number };

  async function addJson(
    opts: Partial<Parameters<typeof runAdd>[0]>,
  ): Promise<{ exitCode: number; out: string; err: string; doc: Doc }> {
    const io = captureIO();
    const r = await runAdd({
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
      ...opts,
    });
    const out = io.text();
    const doc = JSON.parse(out) as Doc;
    // Exactly one document, in add --git's (and the success document's)
    // pretty layout, with exactly these three fields.
    expect(out).toBe(`${JSON.stringify(doc, null, 2)}\n`);
    expect(Object.keys(doc)).toEqual(["ok", "error", "exitCode"]);
    expect(doc.ok).toBe(false);
    expect(doc.exitCode).toBe(r.exitCode);
    return { exitCode: r.exitCode, out, err: io.errText(), doc };
  }

  it.each([
    ["an invalid catalog slug", { slug: "Bad_Slug" }, 2, 'invalid slug "Bad_Slug"'],
    ["an invalid custom name", { slug: "Bad_Name", command: "node x.js" }, 2, 'invalid name "Bad_Name"'],
    ["a --url with no scheme", { slug: "rem", url: "example.com/mcp" }, 2, "include the scheme"],
    ["a non-http --url", { slug: "rem", url: "ftp://example.com/mcp" }, 2, 'url must be http or https, got "ftp:"'],
    ["a --command with no executable", { slug: "loc", command: "   " }, 2, "--command had no executable in it."],
    ["an unknown catalog slug", { slug: "no-such-server" }, 1, "no-such-server"],
  ] as const)("%s", async (_label, opts, exitCode, fragment) => {
    const r = await addJson(opts);
    expect(r.exitCode).toBe(exitCode);
    expect(r.doc.error.startsWith("yaw-mcp add: ")).toBe(true);
    expect(r.doc.error).toContain(fragment);
    // The stderr text is unchanged: the same line the document carries.
    expect(r.err).toContain(r.doc.error);
  });

  it("a catalog fetch failure", async () => {
    const r = await addJson({
      slug: "fetch",
      fetchCatalog: async () => {
        throw new Error("catalog offline");
      },
    });
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toContain("yaw-mcp add: ");
    expect(r.err).toContain(r.doc.error);
  });

  it("the required-env gate: one document summing up the multi-line stderr refusal", async () => {
    const r = await addJson({ slug: "tailscale" });
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toMatch(
      /^yaw-mcp add: Tailscale needs the following env var\(s\) before it can run: TAILSCALE_API_KEY\./,
    );
    // stderr keeps its own multi-line form, re-run hint included.
    expect(r.err).toContain("Provide them with --env KEY=value (repeatable) or your shell, then re-run:");
    expect(r.err).toContain("yaw-mcp add tailscale --env TAILSCALE_API_KEY=...");
  });

  it("an unreadable bundles.json on the real write", async () => {
    writeUserBundlesRaw("{ this is not json");
    const r = await addJson({ slug: "fetch" });
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toContain("could not be parsed");
    expect(r.err).toContain(r.doc.error);
  });

  it("an unreadable bundles.json on a dry run", async () => {
    writeUserBundlesRaw("{ this is not json");
    const r = await addJson({ slug: "fetch", dryRun: true });
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toContain("could not be parsed");
  });

  it("without --json a failure still leaves stdout empty", async () => {
    const io = captureIO();
    const r = await runAdd({
      slug: "Bad_Slug",
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => io.out.push(s),
      err: (s) => io.err.push(s),
    });
    expect(r.exitCode).toBe(2);
    expect(io.text()).toBe("");
    expect(io.errText()).toContain('invalid slug "Bad_Slug"');
  });

  it("a rejection before anything reached stdout still leaves one document, then rejects", async () => {
    // index.ts's dispatcher turns the rejection into `yaw-mcp add: <msg>` on
    // stderr and exit 1; stdout must carry the matching document first.
    const out: string[] = [];
    await expect(
      runAdd({
        slug: "Bad_Slug",
        json: true,
        home: synthHome,
        cwd: synthCwd,
        env: {},
        fetchCatalog,
        out: (s) => out.push(s),
        err: () => {
          throw new Error("stderr is gone");
        },
      }),
    ).rejects.toThrow("stderr is gone");
    const doc = JSON.parse(out.join("")) as Doc;
    expect(doc).toEqual({ ok: false, error: "yaw-mcp add: stderr is gone", exitCode: 1 });
  });

  it("a rejection AFTER the success document adds no second document", async () => {
    // Success prints its document, then post-write notes on stderr; a throw
    // there must not append an {ok:false} document to the {ok:true} one.
    const out: string[] = [];
    let errCalls = 0;
    const settled = await runAdd({
      slug: "fetch",
      json: true,
      home: synthHome,
      cwd: synthCwd,
      env: {},
      fetchCatalog,
      out: (s) => out.push(s),
      err: () => {
        errCalls++;
        throw new Error("stderr is gone");
      },
    }).then(
      () => "resolved",
      () => "rejected",
    );
    const doc = JSON.parse(out.join("")) as { ok: boolean };
    expect(doc.ok).toBe(true);
    // Only meaningful if stderr was actually written after the document.
    expect(errCalls).toBeGreaterThan(0);
    expect(settled).toBe("rejected");
  });
});

describe("add --git --no-recovery (the vault a secret offer may create)", () => {
  it("parses with --git only, and the usage names it", () => {
    const r = parseAddArgs(["--git", "https://example.test/o/r.git", "--no-recovery"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.noRecovery).toBe(true);
    const bare = parseAddArgs(["fetch", "--no-recovery"]);
    expect(bare.ok).toBe(false);
    if (!bare.ok) expect(bare.error).toBe("--no-recovery applies to a git server: pass --git <url>.");
    expect(ADD_USAGE).toContain("--no-recovery");
  });

  it("the secret offer forwards --no-recovery and the add's own env to runSecrets", () => {
    const env = { AI_AGENT: "injected" };
    const o = gitAddSecretOptions({ noRecovery: true }, "fx_token", { home: "/h", cwd: "/c", env });
    expect(o).toMatchObject({ action: "set", name: "fx_token", home: "/h", cwd: "/c", noRecovery: true, env });
    expect(o.env).toBe(env);
    expect(gitAddSecretOptions({}, "fx_token", { home: "/h", cwd: "/c", env }).noRecovery).toBeUndefined();
  });
});
