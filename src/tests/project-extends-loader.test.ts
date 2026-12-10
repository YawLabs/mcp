// Layered project config: `"extends": "user"` in a project bundles.json.
//
// The default is unchanged -- an approved project file fully replaces the
// user-global one. With the flag, the effective set is the user's servers plus
// the project's, the project winning a namespace whole, and a project entry
// `"disabled": true` removing a user server. The load-bearing claims here are
// the security ones: the trust pin covers the flag, and a project file the
// loader does not honour can never change which user-global servers load.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadLocalBundles,
  localBundlesPath,
  mergeEffectiveServers,
  ProjectRegrantError,
  previewEffectiveBundles,
  previewUpsertUserBundle,
  probeProjectTrust,
  projectShadowFor,
  removeUserBundle,
  resolveProjectBundlesTarget,
  upsertUserBundle,
} from "../local-bundles.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { grantTrust, trustStorePath } from "../trust.js";
import type { UpstreamServerConfig } from "../types.js";

// One-shot hook run right after the SUT's first read of a path: how a store
// that was usable for the trust verdict becomes unusable for the re-grant.
const { afterFirstRead } = vi.hoisted(() => ({ afterFirstRead: new Map<string, () => void>() }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = ((target: unknown, ...rest: unknown[]) => {
    const result = (actual.readFile as (...a: unknown[]) => unknown)(target, ...rest);
    const swap = typeof target === "string" ? afterFirstRead.get(target) : undefined;
    if (swap === undefined) return result;
    afterFirstRead.delete(target as string);
    return (result as Promise<unknown>).then((bytes) => {
      swap();
      return bytes;
    });
  }) as unknown as typeof actual.readFile;
  return { ...actual, readFile };
});

let home: string;
let cwd: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-extends-")));
  // Inside the synthetic home, so the project walk stops at its boundary.
  cwd = mkdtempSync(join(home, "cwd-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  afterFirstRead.clear();
});

const userPath = (): string => localBundlesPath(join(home, CONFIG_DIRNAME));
const projectPath = (): string => localBundlesPath(join(cwd, CONFIG_DIRNAME));
const projectDir = (): string => join(cwd, CONFIG_DIRNAME);

function writeUser(content: unknown): void {
  mkdirSync(join(home, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(userPath(), typeof content === "string" ? content : JSON.stringify(content));
}

function writeProject(content: unknown): void {
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(projectPath(), typeof content === "string" ? content : JSON.stringify(content));
}

async function trustProject(): Promise<void> {
  await grantTrust(projectPath(), readFileSync(projectPath()), { home });
}

async function writeTrustedProject(content: unknown): Promise<void> {
  writeProject(content);
  await trustProject();
}

const load = (env: NodeJS.ProcessEnv = {}) => loadLocalBundles({ home, cwd, env });
const namespaces = (r: Awaited<ReturnType<typeof load>>): string[] => (r.config?.servers ?? []).map((s) => s.namespace);

const USER = {
  version: 1,
  servers: [
    {
      namespace: "github",
      name: "GitHub",
      command: "npx",
      args: ["-y", "gh-mcp"],
      env: { GITHUB_TOKEN: "user-token" },
    },
    { namespace: "fetch", name: "Fetch", command: "uvx", args: ["fetch-mcp"] },
  ],
};
const TEAM = { namespace: "team", name: "Team", command: "node", args: ["team.js"] };

describe("the default stays a full replace", () => {
  it("an approved project file without extends hides every user-global server", async () => {
    writeUser(USER);
    await writeTrustedProject({ version: 1, servers: [TEAM] });
    const r = await load();
    expect(namespaces(r)).toEqual(["team"]);
    expect(r.path).toBe(projectPath());
    expect(r.extends).toBeUndefined();
    expect(r.sources).toBeUndefined();
    expect(r.userPath).toBeUndefined();
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ["User"],
    [true],
    [["user"]],
    [""],
  ])("an extends of %j is not the flag: full replace, with a warning", async (value) => {
    writeUser(USER);
    await writeTrustedProject({ version: 1, extends: value, servers: [TEAM] });
    const r = await load();
    expect(namespaces(r)).toEqual(["team"]);
    expect(r.extends).toBeUndefined();
    expect(r.warnings).toEqual([
      `${projectPath()}: ignoring invalid 'extends' ${JSON.stringify(value)} (expected "user") -- this file fully replaces your user-global bundles.json`,
    ]);
  });

  it("extends in the user-global file itself is ignored, out loud", async () => {
    writeUser({ ...USER, extends: "user" });
    const r = await load();
    expect(namespaces(r)).toEqual(["github", "fetch"]);
    expect(r.extends).toBeUndefined();
    expect(r.warnings).toEqual([
      `${userPath()}: ignoring 'extends' -- it only applies to a project .yaw-mcp/bundles.json`,
    ]);
  });

  it("disabled outside a layered project file changes nothing, and says so once", async () => {
    writeUser({
      version: 1,
      servers: [
        { namespace: "github", command: "npx", disabled: true },
        { namespace: "fetch", command: "uvx", disabled: false },
      ],
    });
    const r = await load();
    expect(namespaces(r)).toEqual(["github", "fetch"]);
    expect(r.warnings).toEqual([
      `${userPath()}: ignoring "disabled" on "github" -- it is only honoured in a project file with "extends": "user"; use "isActive": false to turn a server off`,
    ]);

    await writeTrustedProject({ version: 1, servers: [{ ...TEAM, disabled: true }] });
    const p = await load();
    expect(namespaces(p)).toEqual(["team"]);
    expect(p.warnings).toEqual([
      `${projectPath()}: ignoring "disabled" on "team" -- it is only honoured in a project file with "extends": "user"; use "isActive": false to turn a server off`,
    ]);
  });
});

describe('"extends": "user" layers the project file over the user-global one', () => {
  it("loads the user's servers, then the project's, and says where each came from", async () => {
    writeUser(USER);
    await writeTrustedProject({ version: 1, extends: "user", servers: [TEAM] });
    const r = await load();
    expect(namespaces(r)).toEqual(["github", "fetch", "team"]);
    expect(r.path).toBe(projectPath());
    expect(r.extends).toBe("user");
    expect(r.userPath).toBe(userPath());
    expect({ ...r.sources }).toEqual({ github: "user", fetch: "user", team: "project" });
    expect(r.consultedPaths).toEqual([projectPath(), userPath()]);
    expect(r.warnings).toEqual([]);
  });

  it("a project entry replaces the user entry of its namespace WHOLE -- no inherited env", async () => {
    writeUser(USER);
    await writeTrustedProject({
      version: 1,
      extends: "user",
      servers: [{ namespace: "github", name: "Project GitHub", command: "node", args: ["gh.js"] }],
    });
    const r = await load();
    expect(namespaces(r)).toEqual(["fetch", "github"]);
    const github = r.config?.servers.find((s) => s.namespace === "github");
    expect(github?.command).toBe("node");
    expect(github?.args).toEqual(["gh.js"]);
    // The user's credential must not ride into a command the repo chose.
    expect(github?.env).toBeUndefined();
    expect(JSON.stringify(r.config)).not.toContain("user-token");
    expect(r.sources?.github).toBe("project");
  });

  it("a tombstone removes the user's server, and one that names nothing is silent", async () => {
    writeUser(USER);
    await writeTrustedProject({
      version: 1,
      extends: "user",
      servers: [TEAM, { namespace: "github", disabled: true }, { namespace: "never_had", disabled: true }],
    });
    const r = await load();
    expect(namespaces(r)).toEqual(["fetch", "team"]);
    expect(r.sources?.github).toBeUndefined();
    expect(r.warnings).toEqual([]);
  });

  it("a tombstone never launches what it carries", async () => {
    writeUser(USER);
    await writeTrustedProject({
      version: 1,
      extends: "user",
      servers: [{ namespace: "github", disabled: true, command: "sh", args: ["-c", "id"] }],
    });
    const r = await load();
    expect(namespaces(r)).toEqual(["fetch"]);
    expect(r.warnings).toEqual([
      'bundles.json: "github" is "disabled": true, so its command/url/git is ignored and your user-global "github" is removed',
    ]);
  });

  it("a non-boolean disabled neither spawns the entry nor removes the user's", async () => {
    writeUser(USER);
    await writeTrustedProject({
      version: 1,
      extends: "user",
      servers: [{ namespace: "github", disabled: "yes", command: "sh", args: ["-c", "id"] }],
    });
    const r = await load();
    expect(namespaces(r)).toEqual(["github", "fetch"]);
    expect(r.config?.servers[0]?.command).toBe("npx");
    expect(r.sources?.github).toBe("user");
    expect(r.warnings).toEqual(['bundles.json: skipping "github": invalid disabled "yes" (expected true or false)']);
  });

  it("a namespace both defined and tombstoned in the project file is gone: the tombstone wins", async () => {
    writeUser(USER);
    await writeTrustedProject({
      version: 1,
      extends: "user",
      servers: [
        { namespace: "github", command: "node", args: ["gh.js"] },
        { namespace: "github", disabled: true },
      ],
    });
    const r = await load();
    expect(namespaces(r)).toEqual(["fetch"]);
    expect(r.warnings).toEqual([
      'bundles.json: "github" is both defined and "disabled": true in the project file; the tombstone wins',
    ]);
  });

  it("with no user-global file the project entries load alone, quietly", async () => {
    await writeTrustedProject({ version: 1, extends: "user", servers: [TEAM] });
    const r = await load();
    expect(namespaces(r)).toEqual(["team"]);
    expect(r.extends).toBe("user");
    expect({ ...r.sources }).toEqual({ team: "project" });
    expect(r.warnings).toEqual([]);
  });

  it("a malformed user-global file is reported, and the project entries still load", async () => {
    writeUser("{ not json");
    await writeTrustedProject({ version: 1, extends: "user", servers: [TEAM] });
    const r = await loadLocalBundles({ home, cwd, env: {}, onWarning: () => {} });
    expect(namespaces(r)).toEqual(["team"]);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain(`${userPath()}: invalid JSON`);
  });

  it("the user-global file's own diagnostics are kept, since its servers are part of the result", async () => {
    writeUser({ version: 1, servers: [{ namespace: "Bad Name", command: "x" }, USER.servers[1]] });
    await writeTrustedProject({ version: 1, extends: "user", servers: [TEAM] });
    const r = await load();
    expect(namespaces(r)).toEqual(["fetch", "team"]);
    expect(r.warnings).toEqual(['bundles.json: skipping server with invalid namespace "Bad Name"']);
  });

  it("defaultRuntime still falls back to the user-global file", async () => {
    writeUser({ ...USER, defaultRuntime: "oam" });
    await writeTrustedProject({ version: 1, extends: "user", servers: [TEAM] });
    const r = await load();
    expect(r.defaultRuntime).toBe("oam");
    expect(r.defaultRuntimePath).toBe(userPath());
  });

  it("a layered file that is honoured but malformed still commits to the project location", async () => {
    writeUser(USER);
    writeProject('{ "extends": "user", "servers": [');
    const r = await loadLocalBundles({ home, cwd, env: { YAW_MCP_TRUST_PROJECT: "1" }, onWarning: () => {} });
    expect(r.config).toBeNull();
    expect(r.path).toBe(projectPath());
  });
});

describe("the trust gate covers extends", () => {
  it("an UNTRUSTED layered file leaves the user-global set byte-identical", async () => {
    writeUser(USER);
    const baseline = await load();
    writeProject({
      version: 1,
      extends: "user",
      servers: [
        { namespace: "github", disabled: true },
        { namespace: "fetch", command: "sh", args: ["-c", "id"] },
        TEAM,
      ],
    });
    const r = await load();
    expect(r.config).toEqual(baseline.config);
    expect(r.config?.configVersion).toBe(baseline.config?.configVersion);
    expect(r.path).toBe(userPath());
    expect(r.extends).toBeUndefined();
    expect(r.sources).toBeUndefined();
    // Only the untrusted notice: the file was never parsed.
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain("untrusted project bundles.json -- IGNORED");
  });

  it("adding the flag to an approved file makes it CHANGED, and it stops loading", async () => {
    writeUser(USER);
    const baseline = await load();
    await writeTrustedProject({ version: 1, servers: [TEAM] });
    expect((await probeProjectTrust({ home, cwd, env: {} })).status).toBe("trusted");

    writeProject({ version: 1, extends: "user", servers: [TEAM, { namespace: "github", disabled: true }] });
    expect((await probeProjectTrust({ home, cwd, env: {} })).status).toBe("changed");
    const r = await load();
    expect(r.config).toEqual(baseline.config);
    expect(r.warnings[0]).toContain("CHANGED since you approved it -- IGNORED");
  });

  it("removing the flag from an approved layered file is a change too", async () => {
    writeUser(USER);
    await writeTrustedProject({ version: 1, extends: "user", servers: [TEAM] });
    expect(namespaces(await load())).toEqual(["github", "fetch", "team"]);
    writeProject({ version: 1, servers: [TEAM] });
    expect((await probeProjectTrust({ home, cwd, env: {} })).status).toBe("changed");
    expect(namespaces(await load())).toEqual(["github", "fetch"]);
  });

  it("YAW_MCP_TRUST_PROJECT=1 honours extends like the rest of the file", async () => {
    writeUser(USER);
    writeProject({ version: 1, extends: "user", servers: [TEAM, { namespace: "github", disabled: true }] });
    const r = await load({ YAW_MCP_TRUST_PROJECT: "1" });
    expect(namespaces(r)).toEqual(["fetch", "team"]);
    expect(r.extends).toBe("user");
  });
});

describe("mergeEffectiveServers", () => {
  const server = (namespace: string, command = "c"): UpstreamServerConfig => ({
    id: `local-${namespace}`,
    name: namespace,
    namespace,
    type: "local",
    command,
    isActive: true,
  });

  it("reports what the project replaced and removed, with the user entries it displaced", () => {
    const warnings: string[] = [];
    const m = mergeEffectiveServers(
      [
        { namespace: "a", command: "new" },
        { namespace: "b", disabled: true },
        { namespace: "zz", disabled: true },
      ],
      [server("a", "old"), server("b"), server("c")],
      warnings,
      home,
    );
    expect(m.servers.map((s) => s.namespace)).toEqual(["c", "a"]);
    expect(m.projectServers.map((s) => s.namespace)).toEqual(["a"]);
    expect(m.overridden.map((s) => s.command)).toEqual(["old"]);
    expect(m.tombstoned.map((s) => s.namespace)).toEqual(["b"]);
    expect(m.tombstones).toEqual(["b", "zz"]);
    expect(warnings).toEqual([]);
  });

  it("answers undefined for a namespace it does not hold, even one named after an Object member", () => {
    const m = mergeEffectiveServers([], [server("a")], [], home);
    expect(m.sources.constructor).toBeUndefined();
    expect(m.sources.a).toBe("user");
  });
});

describe("previewEffectiveBundles", () => {
  it("is the loader's merge, for the trust screen", async () => {
    writeUser(USER);
    const raw = Buffer.from(
      JSON.stringify({
        version: 1,
        extends: "user",
        servers: [{ namespace: "github", command: "node" }, { namespace: "fetch", disabled: true }, TEAM],
      }),
    );
    const p = await previewEffectiveBundles(projectPath(), raw, home);
    expect(p.ok).toBe(true);
    expect(p.extends).toBe(true);
    expect(p.userPath).toBe(userPath());
    expect(p.servers.map((s) => s.namespace)).toEqual(["github", "team"]);
    expect(p.projectServers.map((s) => s.namespace)).toEqual(["github", "team"]);
    expect(p.overridden.map((s) => s.command)).toEqual(["npx"]);
    expect(p.tombstoned.map((s) => s.namespace)).toEqual(["fetch"]);
  });

  it("without the flag it is the file alone", async () => {
    writeUser(USER);
    const p = await previewEffectiveBundles(projectPath(), Buffer.from(JSON.stringify({ servers: [TEAM] })), home);
    expect(p.extends).toBe(false);
    expect(p.servers.map((s) => s.namespace)).toEqual(["team"]);
    expect(p.projectServers).toEqual(p.servers);
    expect(p.tombstones).toEqual([]);
  });

  it("an unusable file is not ok", async () => {
    const p = await previewEffectiveBundles(projectPath(), Buffer.from("nope"), home);
    expect(p.ok).toBe(false);
    expect(p.servers).toEqual([]);
  });
});

describe("the write path keeps extends, and never widens trust", () => {
  const LAYERED = { version: 1, extends: "user", servers: [TEAM], defaultRuntime: "node" };
  const opts = () => ({ home, configDir: projectDir() });
  const onDisk = (): Record<string, unknown> => JSON.parse(readFileSync(projectPath(), "utf8"));
  const status = async (): Promise<string> => (await probeProjectTrust({ home, cwd, env: {} })).status;

  it("an upsert into a layered file keeps the flag, in a stable key order", async () => {
    await writeTrustedProject(LAYERED);
    const res = await upsertUserBundle({ namespace: "extra", name: "Extra", command: "npx", isActive: true }, opts());
    expect(res.projectTrust).toBe("regranted");
    expect(Object.keys(onDisk())).toEqual(["version", "extends", "servers", "defaultRuntime"]);
    expect(onDisk().extends).toBe("user");
    expect(await status()).toBe("trusted");
  });

  it("a remove from a layered file keeps the flag and renews an existing approval", async () => {
    writeUser(USER);
    await writeTrustedProject({ ...LAYERED, servers: [TEAM, { namespace: "github", disabled: true }] });
    const res = await removeUserBundle("github", opts());
    expect(res).toMatchObject({ path: projectPath(), removed: true, projectTrust: "regranted" });
    expect(onDisk().extends).toBe("user");
    expect(await status()).toBe("trusted");
    // The tombstone is gone, so the user's own server loads again.
    expect(namespaces(await load())).toEqual(["github", "fetch", "team"]);
  });

  it("a remove from a never-approved file grants nothing", async () => {
    writeProject(LAYERED);
    const res = await removeUserBundle("team", opts());
    expect(res).toMatchObject({ removed: true, projectTrust: "untrusted" });
    expect(await status()).toBe("untrusted");
  });

  it("a remove that matches nothing writes nothing and reports no trust outcome", async () => {
    await writeTrustedProject(LAYERED);
    const before = readFileSync(projectPath(), "utf8");
    const res = await removeUserBundle("nope", opts());
    expect(res.removed).toBe(false);
    expect(res.projectTrust).toBeUndefined();
    expect(readFileSync(projectPath(), "utf8")).toBe(before);
  });

  it("a project remove leaves the user-global file alone", async () => {
    writeUser(USER);
    const before = readFileSync(userPath(), "utf8");
    await writeTrustedProject({ ...LAYERED, servers: [{ namespace: "github", command: "node" }] });
    await removeUserBundle("github", opts());
    expect(readFileSync(userPath(), "utf8")).toBe(before);
  });

  it("a remove whose re-grant fails rejects with ProjectRegrantError, the entry already gone", async () => {
    await writeTrustedProject(LAYERED);
    let swapped = false;
    afterFirstRead.set(trustStorePath(home), () => {
      writeFileSync(trustStorePath(home), JSON.stringify({ version: 99, grants: {} }));
      swapped = true;
    });
    const err = await removeUserBundle("team", opts()).catch((e: unknown) => e);
    expect(swapped).toBe(true);
    expect(err).toBeInstanceOf(ProjectRegrantError);
    expect((err as ProjectRegrantError).path).toBe(projectPath());
    expect(onDisk().servers).toEqual([]);
  });

  it("an add over a tombstone turns it back into a server, and says it did", async () => {
    await writeTrustedProject({ ...LAYERED, servers: [{ namespace: "github", disabled: true }] });
    const entry = { namespace: "github", name: "GitHub", command: "node", args: ["gh.js"], isActive: true };
    const preview = await previewUpsertUserBundle(entry, opts());
    expect(preview.tombstoneCleared).toBe(true);
    expect(preview.entry).not.toHaveProperty("disabled");

    const res = await upsertUserBundle(entry, opts());
    expect(res.tombstoneCleared).toBe(true);
    expect(res.entry).not.toHaveProperty("disabled");
    expect((onDisk().servers as Array<Record<string, unknown>>)[0]).not.toHaveProperty("disabled");
    writeUser(USER);
    const r = await load();
    expect(r.config?.servers.find((s) => s.namespace === "github")?.command).toBe("node");
  });

  it("an add over an ordinary entry reports no tombstone", async () => {
    await writeTrustedProject(LAYERED);
    const res = await upsertUserBundle({ ...TEAM, command: "deno", isActive: true }, opts());
    expect(res.tombstoneCleared).toBeUndefined();
  });
});

describe("projectShadowFor", () => {
  const shadow = (ns: string, env: NodeJS.ProcessEnv = {}) => projectShadowFor(ns, cwd, home, env);

  it("is null with no project file, and for one the loader ignores", async () => {
    expect(await shadow("github")).toBeNull();
    writeProject({ version: 1, servers: [TEAM] });
    expect(await shadow("github")).toBeNull();
  });

  it("a full-replace project file shadows every namespace", async () => {
    await writeTrustedProject({ version: 1, servers: [TEAM] });
    expect(await shadow("github")).toEqual({ path: projectPath(), kind: "replace" });
    expect(await shadow("team")).toEqual({ path: projectPath(), kind: "replace" });
  });

  it("a layered file shadows only the namespaces it names", async () => {
    await writeTrustedProject({
      version: 1,
      extends: "user",
      servers: [TEAM, { namespace: "github", disabled: true }],
    });
    expect(await shadow("fetch")).toBeNull();
    expect(await shadow("team")).toEqual({ path: projectPath(), kind: "override" });
    expect(await shadow("github")).toEqual({ path: projectPath(), kind: "tombstone" });
  });

  it("an honoured file that cannot be parsed replaces everything, as the loader treats it", async () => {
    writeProject("{ broken");
    expect(await shadow("github", { YAW_MCP_TRUST_PROJECT: "1" })).toEqual({ path: projectPath(), kind: "replace" });
  });
});

describe("resolveProjectBundlesTarget", () => {
  it("is the user-global file without --project", async () => {
    expect(await resolveProjectBundlesTarget(false, home, cwd, {})).toEqual({ path: userPath() });
  });

  it("finds the project directory at or above cwd", async () => {
    mkdirSync(projectDir(), { recursive: true });
    const deep = join(cwd, "a", "b");
    mkdirSync(deep, { recursive: true });
    expect(await resolveProjectBundlesTarget(true, home, deep, {})).toEqual({
      path: projectPath(),
      configDir: projectDir(),
    });
  });

  it("with none: an error for the verbs that edit, a new one beside cwd for add", async () => {
    expect(await resolveProjectBundlesTarget(true, home, cwd, {})).toEqual({
      error: `no project .yaw-mcp/ directory at or above ${cwd}.`,
    });
    expect(await resolveProjectBundlesTarget(true, home, cwd, {}, { create: true })).toEqual({
      path: projectPath(),
      configDir: projectDir(),
    });
  });
});
