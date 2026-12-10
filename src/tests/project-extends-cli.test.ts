// `--project` on add / remove / set / enable / disable, and the provenance
// list / status / doctor report when a project file says `"extends": "user"`.
//
// Every project write is held to the rule `add --git --project` already
// followed: it never widens trust. A file approved just before the edit is
// re-approved for the new bytes; one that was not stays unapproved, and the
// command says which.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CatalogServer } from "../catalog.js";
import { SUBCOMMAND_SPEC } from "../completion-cmd.js";
import { runDoctor as runDoctorUnstubbed } from "../doctor-cmd.js";
import {
  ADD_USAGE,
  parseAddArgs,
  parseRemoveArgs,
  REMOVE_USAGE,
  runAdd,
  runList,
  runRemove,
} from "../local-add-cmd.js";
import { BUNDLES_LOCK_NAME, localBundlesPath, probeProjectTrust } from "../local-bundles.js";
import {
  DISABLE_USAGE,
  ENABLE_USAGE,
  parseSetArgs,
  parseToggleArgs,
  runEnableDisable,
  runSet,
  SET_USAGE,
} from "../local-set-cmd.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { lock } from "../secrets-vault.js";
import { collectStatus, runStatus } from "../status-cmd.js";
import { grantTrust } from "../trust.js";

let home: string;
let cwd: string;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "yaw-mcp-extends-cli-")));
  cwd = mkdtempSync(join(home, "cwd-"));
});

afterEach(() => {
  lock();
  rmSync(home, { recursive: true, force: true });
});

const userPath = (): string => localBundlesPath(join(home, CONFIG_DIRNAME));
const projectDir = (): string => join(cwd, CONFIG_DIRNAME);
const projectPath = (): string => localBundlesPath(projectDir());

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

const trustStatus = async (): Promise<string> => (await probeProjectTrust({ home, cwd, env: {} })).status;

type Doc = { extends?: string; servers: Array<Record<string, unknown>> };
/** Tolerates the `//` comment lines the set fixtures carry. */
const readDoc = (path: string): Doc => JSON.parse(readFileSync(path, "utf8").replace(/^\s*\/\/.*$/gm, "")) as Doc;
const projectDoc = (): Doc => readDoc(projectPath());
const namespacesIn = (doc: Doc): unknown[] => doc.servers.map((s) => s.namespace);

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (s: string) => {
      out.push(s);
    },
    err: (s: string) => {
      err.push(s);
    },
    text: () => out.join(""),
    errText: () => err.join(""),
  };
}

const USER = {
  version: 1,
  servers: [
    { namespace: "github", name: "GitHub", command: "npx", args: ["-y", "gh-mcp"], env: { GITHUB_TOKEN: "t" } },
    { namespace: "fetch", name: "Fetch", command: "uvx", args: ["fetch-mcp"] },
  ],
};
const TEAM = { namespace: "team", name: "Team", command: "node", args: ["team.js"] };
const LAYERED = { version: 1, extends: "user", servers: [TEAM] };

const CATALOG: CatalogServer[] = [
  {
    slug: "fetch",
    name: "Fetch",
    install: { command: "npx -y @yawlabs/fetch-mcp", runtime: "node" },
    repo: "https://github.com/YawLabs/fetch-mcp",
  },
];
const fetchCatalog = async (): Promise<CatalogServer[]> => CATALOG;

// --------------------------------------------------------------------- add

describe("add --project", () => {
  async function add(extra: Parameters<typeof runAdd>[0]) {
    const io = capture();
    const r = await runAdd({ home, cwd, env: {}, fetchCatalog, out: io.out, err: io.err, ...extra });
    return { ...r, text: io.text(), err: io.errText() };
  }

  it("is no longer a git-only flag, and the usage says what it does", () => {
    expect(parseAddArgs(["mine", "--command", "npx -y x", "--project"])).toMatchObject({
      ok: true,
      options: { project: true },
    });
    expect(parseAddArgs(["fetch", "--project"])).toMatchObject({ ok: true, options: { project: true } });
    expect(ADD_USAGE).toContain("--project         Write the project's .yaw-mcp/bundles.json instead of");
  });

  it("--command writes the project file, starting one beside cwd, and leaves the user file alone", async () => {
    writeUser(USER);
    const before = readFileSync(userPath(), "utf8");
    const r = await add({ slug: "mine", command: "npx -y my-mcp", project: true });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([projectPath()]);
    expect(r.text).toContain(`Added mine (namespace "mine") in ${projectPath()}`);
    expect(namespacesIn(projectDoc())).toEqual(["mine"]);
    expect(projectDoc().servers[0]).toMatchObject({ command: "npx", args: ["-y", "my-mcp"] });
    expect(readFileSync(userPath(), "utf8")).toBe(before);
    // A brand-new project file was never approved, and the write does not approve it.
    expect(r.err).toContain(
      `Note: ${projectPath()} is not trusted on this machine, so it does not load until you run yaw-mcp trust.`,
    );
    expect(r.text).not.toContain("picks it up on its next");
    expect(await trustStatus()).toBe("untrusted");
  });

  it("renews an approval the file already had, and keeps extends", async () => {
    await writeTrustedProject(LAYERED);
    const r = await add({ slug: "mine", command: "npx -y my-mcp", project: true });
    expect(r.exitCode).toBe(0);
    expect(r.err).toContain(
      `Note: ${projectPath()} was trusted before this edit, so the new contents are trusted too.`,
    );
    expect(r.text).toContain("picks it up on its next");
    expect(projectDoc().extends).toBe("user");
    expect(namespacesIn(projectDoc())).toEqual(["team", "mine"]);
    expect(await trustStatus()).toBe("trusted");
  });

  it("--url and a catalog slug take it too", async () => {
    await writeTrustedProject(LAYERED);
    const remote = await add({ slug: "far", url: "https://example.test/mcp", project: true });
    expect(remote.exitCode).toBe(0);
    const catalog = await add({ slug: "fetch", project: true });
    expect(catalog.exitCode).toBe(0);
    expect(catalog.text).toContain(`Added Fetch (namespace "fetch") in ${projectPath()}`);
    expect(namespacesIn(projectDoc())).toEqual(["team", "far", "fetch"]);
    expect(projectDoc().servers[1]).toMatchObject({ type: "remote", url: "https://example.test/mcp" });
    expect(existsSync(userPath())).toBe(false);
    expect(await trustStatus()).toBe("trusted");
  });

  it("--json carries projectTrust", async () => {
    await writeTrustedProject(LAYERED);
    const r = await add({ slug: "mine", command: "npx -y my-mcp", project: true, json: true });
    expect(JSON.parse(r.text)).toMatchObject({
      ok: true,
      namespace: "mine",
      path: projectPath(),
      replaced: false,
      projectTrust: "regranted",
    });

    writeProject(LAYERED);
    const again = await add({ slug: "other", command: "npx -y other", project: true, json: true });
    expect(JSON.parse(again.text).projectTrust).toBe("untrusted");
  });

  it("a user-global add reports no projectTrust", async () => {
    const r = await add({ slug: "mine", command: "npx -y my-mcp", json: true });
    expect(JSON.parse(r.text)).not.toHaveProperty("projectTrust");
    expect(JSON.parse(r.text).path).toBe(userPath());
  });

  it("--dry-run names the project file, writes nothing, and says which side of the gate it is on", async () => {
    await writeTrustedProject(LAYERED);
    const before = readFileSync(projectPath(), "utf8");
    const r = await add({ slug: "mine", command: "npx -y my-mcp", project: true, dryRun: true, json: true });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(JSON.parse(r.text)).toMatchObject({ dryRun: true, path: projectPath(), replaced: false });
    expect(r.err).toContain(`Note: ${projectPath()} is trusted, so the new contents would be trusted too.`);
    expect(readFileSync(projectPath(), "utf8")).toBe(before);

    rmSync(projectDir(), { recursive: true, force: true });
    const fresh = await add({ slug: "mine", command: "npx -y my-mcp", project: true, dryRun: true });
    expect(fresh.err).toContain("is not trusted on this machine, so it would not load until you run yaw-mcp trust.");
    expect(existsSync(projectDir())).toBe(false);
  });

  it("warns that a literal --env value lands in a file that is usually committed, by name only", async () => {
    await writeTrustedProject(LAYERED);
    const r = await add({
      slug: "mine",
      command: "npx -y my-mcp",
      project: true,
      envOverrides: { API_KEY: "sk-PLAINTEXT-do-not-print", REF: "${secret:mine}" },
    });
    expect(r.err).toContain(
      `Note: ${projectPath()} is usually committed with the repo, and API_KEY was written to it in plain text.`,
    );
    expect(r.err).not.toContain("sk-PLAINTEXT-do-not-print");
    expect(r.err).not.toContain("REF was");

    const user = await add({ slug: "mine", command: "npx -y my-mcp", envOverrides: { API_KEY: "x" } });
    expect(user.err).not.toContain("usually committed");
  });

  it("over a tombstone, turns it back into a server and says so", async () => {
    writeUser(USER);
    await writeTrustedProject({ ...LAYERED, servers: [{ namespace: "github", disabled: true }] });
    const r = await add({ slug: "github", command: "node gh.js", project: true });
    expect(r.exitCode).toBe(0);
    expect(r.err).toContain(
      `Note: "github" was turned off in ${projectPath()} ("disabled": true); this add turned it back into a server.`,
    );
    expect(projectDoc().servers[0]).not.toHaveProperty("disabled");
    expect(projectDoc().servers[0]).toMatchObject({ namespace: "github", command: "node", args: ["gh.js"] });
  });

  it("with no --project the write is the user file, and the shadow note is per namespace", async () => {
    writeUser(USER);
    await writeTrustedProject({ ...LAYERED, servers: [TEAM, { namespace: "off", disabled: true }] });

    // A namespace the layered file does not name loads as written: no note.
    const free = await add({ slug: "mine", command: "npx -y my-mcp" });
    expect(free.written).toEqual([userPath()]);
    expect(free.err).not.toContain(projectPath());

    const overridden = await add({ slug: "team", command: "npx -y team" });
    expect(overridden.err).toContain(
      `Note: ${projectPath()} defines its own "team", which replaces this entry while you work in that project.`,
    );
    const tombstoned = await add({ slug: "off", command: "npx -y off" });
    expect(tombstoned.err).toContain(
      `Note: ${projectPath()} turns "off" off ("disabled": true), so this entry won't load in that project.`,
    );
    // The project file was not touched by any of them.
    expect(namespacesIn(projectDoc())).toEqual(["team", "off"]);
  });

  it("with no --project beside a full-replace file, keeps the whole-file note", async () => {
    await writeTrustedProject({ version: 1, servers: [TEAM] });
    const r = await add({ slug: "mine", command: "npx -y my-mcp" });
    expect(r.err).toContain(`Note: ${projectPath()} overrides your user-global bundles.json`);
  });
});

// ------------------------------------------------------------------ remove

describe("remove --project", () => {
  async function remove(extra: Parameters<typeof runRemove>[0]) {
    const io = capture();
    const r = await runRemove({ home, cwd, env: {}, isTTY: false, out: io.out, err: io.err, ...extra });
    return { ...r, text: io.text(), err: io.errText() };
  }

  it("parses, and the usage documents it", () => {
    expect(parseRemoveArgs(["team", "--project", "--force"])).toEqual({
      ok: true,
      options: { target: "team", project: true, force: true },
    });
    expect(REMOVE_USAGE).toContain("--project           Remove it from the project's .yaw-mcp/bundles.json");
  });

  it("exits 1 when there is no project directory to edit", async () => {
    writeUser(USER);
    const r = await remove({ target: "github", project: true, force: true });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(`yaw-mcp remove: no project .yaw-mcp/ directory at or above ${cwd}.`);
    expect(namespacesIn(readDoc(userPath()))).toEqual(["github", "fetch"]);
  });

  it("removes from the project file only, renewing its approval", async () => {
    writeUser({ ...USER, servers: [...USER.servers, TEAM] });
    const before = readFileSync(userPath(), "utf8");
    await writeTrustedProject({ ...LAYERED, servers: [TEAM, { namespace: "other", command: "x" }] });
    const r = await remove({ target: "team", project: true, force: true });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([projectPath()]);
    expect(r.text).toContain(`Removed "team" from ${projectPath()}.`);
    expect(namespacesIn(projectDoc())).toEqual(["other"]);
    expect(projectDoc().extends).toBe("user");
    expect(readFileSync(userPath(), "utf8")).toBe(before);
    expect(r.err).toContain(
      `Note: ${projectPath()} was trusted before this edit, so the new contents are trusted too.`,
    );
    // The project's "team" stood in front of the user's own.
    expect(r.err).toContain(`Note: your user-global "team" now loads in this project (${projectPath()} extends`);
    expect(await trustStatus()).toBe("trusted");
  });

  it("taking a tombstone out brings the user's server back, and says so", async () => {
    writeUser(USER);
    await writeTrustedProject({ ...LAYERED, servers: [TEAM, { namespace: "github", disabled: true }] });
    const r = await remove({ target: "github", project: true, force: true });
    expect(r.exitCode).toBe(0);
    expect(namespacesIn(projectDoc())).toEqual(["team"]);
    expect(r.err).toContain('Note: your user-global "github" now loads in this project');
  });

  it("says nothing about resurfacing when the file does not extend, or the user has no such server", async () => {
    writeUser(USER);
    await writeTrustedProject({ version: 1, servers: [TEAM, { namespace: "github", command: "node" }] });
    const full = await remove({ target: "github", project: true, force: true });
    expect(full.err).not.toContain("now loads in this project");

    await writeTrustedProject(LAYERED);
    const none = await remove({ target: "team", project: true, force: true });
    expect(none.err).not.toContain("now loads in this project");
  });

  it("a never-approved project file stays unapproved", async () => {
    writeProject(LAYERED);
    const r = await remove({ target: "team", project: true, force: true });
    expect(r.exitCode).toBe(0);
    expect(r.err).toContain("is not trusted on this machine, so it does not load until you run yaw-mcp trust.");
    expect(await trustStatus()).toBe("untrusted");
  });

  it("still needs --force off a terminal, and shows what it would have removed", async () => {
    await writeTrustedProject(LAYERED);
    const r = await remove({ target: "team", project: true });
    expect(r.exitCode).toBe(2);
    expect(r.text).toContain(`Remove from ${projectPath()}:`);
    expect(r.err).toContain('refusing to remove "team" without a confirmation');
    expect(namespacesIn(projectDoc())).toEqual(["team"]);
  });

  it("asks on a terminal, and a no leaves the file alone", async () => {
    await writeTrustedProject(LAYERED);
    const r = await remove({ target: "team", project: true, isTTY: true, promptAnswer: "n" });
    expect(r.exitCode).toBe(1);
    expect(namespacesIn(projectDoc())).toEqual(["team"]);
    const yes = await remove({ target: "team", project: true, isTTY: true, promptAnswer: "y" });
    expect(yes.exitCode).toBe(0);
    expect(namespacesIn(projectDoc())).toEqual([]);
  });

  it("a user-global miss names --project when the project file in effect has the server", async () => {
    writeUser(USER);
    await writeTrustedProject(LAYERED);
    const r = await remove({ target: "team", force: true });
    expect(r.exitCode).toBe(0);
    expect(r.text).toContain("nothing to do");
    expect(r.err).toContain(
      `Note: "team" is defined in the project-local ${projectPath()}; re-run with --project to remove it there.`,
    );
    expect(namespacesIn(projectDoc())).toEqual(["team"]);
  });

  it("a user-global remove beside a layered file notes only a namespace that file also defines", async () => {
    writeUser({ ...USER, servers: [...USER.servers, TEAM] });
    await writeTrustedProject(LAYERED);
    const quiet = await remove({ target: "fetch", force: true });
    expect(quiet.exitCode).toBe(0);
    expect(quiet.err).not.toContain(projectPath());

    const noted = await remove({ target: "team", force: true });
    expect(noted.err).toContain(
      `Note: ${projectPath()} defines its own "team", which keeps loading in that project. Remove it there with \`yaw-mcp remove team --project\`.`,
    );
  });
});

// ------------------------------------------------- set / enable / disable

const PROJECT_TEXT = `{
  // team servers -- keep this comment
  "version": 1,
  "extends": "user",
  "servers": [
    { "namespace": "team", "name": "Team", "command": "node", "args": ["team.js"], "env": { "OLD": "o" } },
    { "namespace": "github", "disabled": true }
  ]
}
`;

describe("set / enable / disable --project", () => {
  async function set(extra: Parameters<typeof runSet>[0]) {
    const io = capture();
    const r = await runSet({ home, cwd, env: {}, out: io.out, err: io.err, ...extra });
    return { ...r, text: io.text(), err: io.errText() };
  }
  async function toggle(enabled: boolean, extra: Parameters<typeof runSet>[0]) {
    const io = capture();
    const r = await runEnableDisable({ home, cwd, env: {}, out: io.out, err: io.err, enabled, ...extra });
    return { ...r, text: io.text(), err: io.errText() };
  }

  it("parses on all three verbs, and each usage documents it", () => {
    expect(parseSetArgs(["team", "pinned=true", "--project"])).toMatchObject({ ok: true, options: { project: true } });
    expect(parseToggleArgs(["team", "--project"], true)).toMatchObject({ ok: true, options: { project: true } });
    expect(parseToggleArgs(["--project", "team"], false)).toMatchObject({
      ok: true,
      options: { project: true, target: "team", enabled: false },
    });
    for (const usage of [SET_USAGE, ENABLE_USAGE, DISABLE_USAGE]) expect(usage).toContain("--project");
  });

  it("edits the project file in place -- comments kept -- and renews its approval", async () => {
    writeUser(USER);
    const userBefore = readFileSync(userPath(), "utf8");
    writeProject(PROJECT_TEXT);
    await trustProject();
    const r = await set({ target: "team", assignments: ["pinned=true", "env.NEW=v"], project: true });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([projectPath()]);
    expect(r.text).toContain(`Updated "team" in ${projectPath()}`);
    const text = readFileSync(projectPath(), "utf8");
    expect(text).toContain("// team servers -- keep this comment");
    expect(text).toContain('"extends": "user"');
    expect(projectDoc().servers[0]).toMatchObject({ pinned: true, env: { OLD: "o", NEW: "v" } });
    expect(readFileSync(userPath(), "utf8")).toBe(userBefore);
    expect(r.err).toContain(
      `Note: ${projectPath()} was trusted before this edit, so the new contents are trusted too.`,
    );
    expect(await trustStatus()).toBe("trusted");
  });

  it("on a never-approved file it writes, grants nothing, and says so", async () => {
    writeProject(PROJECT_TEXT);
    const r = await set({ target: "team", assignments: ["pinned=true"], project: true, json: true });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.text)).toMatchObject({
      ok: true,
      path: projectPath(),
      changed: true,
      projectTrust: "untrusted",
    });
    expect(r.err).toContain("is not trusted on this machine, so it does not load until you run yaw-mcp trust.");
    expect(await trustStatus()).toBe("untrusted");
  });

  it("takes the PROJECT directory's lock, never creating the user config dir", async () => {
    writeProject(PROJECT_TEXT);
    const r = await set({ target: "team", assignments: ["pinned=true"], project: true });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(home, CONFIG_DIRNAME))).toBe(false);
    // Released, not left behind.
    expect(existsSync(join(projectDir(), BUNDLES_LOCK_NAME))).toBe(false);
  });

  it("a no-op set reports no trust outcome and leaves the bytes alone", async () => {
    writeProject(PROJECT_TEXT);
    await trustProject();
    const r = await set({ target: "team", assignments: ["env.OLD=o"], project: true, json: true });
    expect(JSON.parse(r.text)).toMatchObject({ changed: false });
    expect(JSON.parse(r.text)).not.toHaveProperty("projectTrust");
    expect(readFileSync(projectPath(), "utf8")).toBe(PROJECT_TEXT);
    expect(r.err).toBe("");
  });

  it("disable and enable are the same edit on the project file", async () => {
    writeProject(PROJECT_TEXT);
    await trustProject();
    const off = await toggle(false, { target: "team", project: true });
    expect(off.exitCode).toBe(0);
    expect(projectDoc().servers[0]?.isActive).toBe(false);
    expect(await trustStatus()).toBe("trusted");
    const on = await toggle(true, { target: "team", project: true });
    expect(on.exitCode).toBe(0);
    expect(projectDoc().servers[0]?.isActive).toBe(true);
    expect(await trustStatus()).toBe("trusted");
  });

  it("refuses a tombstone under its own verb, naming the one that removes it", async () => {
    writeProject(PROJECT_TEXT);
    await trustProject();
    for (const run of [
      () => set({ target: "github", assignments: ["pinned=true"], project: true }),
      () => toggle(true, { target: "github", project: true }),
    ]) {
      const r = await run();
      expect(r.exitCode).toBe(1);
      expect(r.err).toContain(
        `"github" in ${projectPath()} is a tombstone ("disabled": true), not a server; remove it with \`yaw-mcp remove github --project\`.`,
      );
    }
    expect((await toggle(true, { target: "github", project: true })).err).toContain("yaw-mcp enable: ");
    expect(readFileSync(projectPath(), "utf8")).toBe(PROJECT_TEXT);
  });

  it("edits a disabled entry in a project file that does NOT extend", async () => {
    // `disabled` is a tombstone only under "extends": "user" -- anywhere else
    // the loader ignores it with a warning, so it is just an entry, and
    // refusing to edit it as a tombstone would be a lie about what it is.
    const noExtends = `{
  "version": 1,
  "servers": [
    { "namespace": "team", "name": "Team", "command": "node", "args": ["team.js"], "disabled": true }
  ]
}
`;
    writeProject(noExtends);
    await trustProject();
    const r = await set({ target: "team", assignments: ["pinned=true"], project: true });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(projectPath(), "utf8")).toContain('"pinned": true');
  });

  it("refuses to edit a file whose bytes are not valid UTF-8", async () => {
    // The edit is made on the utf8-decoded text but --project trust is taken
    // on the raw BYTES. A file that does not round-trip would be rewritten
    // with U+FFFD where the bad byte was, and re-granted -- approving bytes
    // the user never reviewed. Refusing is the safe answer.
    mkdirSync(projectDir(), { recursive: true });
    const valid = Buffer.from(PROJECT_TEXT, "utf8");
    // Splice a lone 0xFF into a comment, well before any JSON token.
    const bad = Buffer.concat([Buffer.from("// bad \xff byte\n", "latin1"), valid]);
    writeFileSync(projectPath(), bad);
    await trustProject();
    const r = await set({ target: "team", assignments: ["pinned=true"], project: true });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("not valid UTF-8");
    expect(readFileSync(projectPath()).equals(bad)).toBe(true);
  });

  it("a server only the user file has is not edited, and no tombstone is written for it", async () => {
    writeUser(USER);
    const userBefore = readFileSync(userPath(), "utf8");
    writeProject(PROJECT_TEXT);
    const r = await toggle(false, { target: "fetch", project: true });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(`yaw-mcp disable: no server named "fetch" in ${projectPath()}.`);
    expect(r.err).toContain(`"fetch" is in your user-global ${userPath()}: drop --project to edit it there.`);
    expect(r.err).toContain('add {"namespace": "fetch", "disabled": true}');
    expect(readFileSync(projectPath(), "utf8")).toBe(PROJECT_TEXT);
    expect(readFileSync(userPath(), "utf8")).toBe(userBefore);
  });

  it("exits 1 with no project directory, and with a directory but no file", async () => {
    const none = await set({ target: "team", assignments: ["pinned=true"], project: true });
    expect(none.exitCode).toBe(1);
    expect(none.err).toContain(`yaw-mcp set: no project .yaw-mcp/ directory at or above ${cwd}.`);

    mkdirSync(projectDir(), { recursive: true });
    const noFile = await set({ target: "team", assignments: ["pinned=true"], project: true });
    expect(noFile.exitCode).toBe(1);
    expect(noFile.err).toContain(
      `${projectPath()} does not exist. Add a server to it with \`yaw-mcp add <slug> --project\`.`,
    );
    expect(existsSync(projectPath())).toBe(false);
  });

  it("without --project, a miss names the flag when the project file in effect has the server", async () => {
    writeUser(USER);
    writeProject(PROJECT_TEXT);
    await trustProject();
    const r = await set({ target: "team", assignments: ["pinned=true"] });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain(`"team" is defined in ${projectPath()}: re-run with --project to edit it there.`);
    expect(readFileSync(projectPath(), "utf8")).toBe(PROJECT_TEXT);
  });

  it("without --project beside a layered file, the shadow note is per namespace", async () => {
    writeUser({ ...USER, servers: [...USER.servers, TEAM] });
    writeProject(PROJECT_TEXT);
    await trustProject();
    const free = await set({ target: "fetch", assignments: ["pinned=true"] });
    expect(free.exitCode).toBe(0);
    expect(free.err).toBe("");
    const overridden = await set({ target: "team", assignments: ["pinned=true"] });
    expect(overridden.err).toContain(`Note: ${projectPath()} defines its own "team"`);
    const tombstoned = await set({ target: "github", assignments: ["pinned=true"] });
    expect(tombstoned.err).toContain(`Note: ${projectPath()} turns "github" off ("disabled": true)`);
  });

  describe("--secret", () => {
    // A vault created at a (fake) terminal waits on a recovery-code
    // confirmation unless an agent drives it; pinned as local-set-secret does.
    let savedAiAgent: string | undefined;
    beforeAll(() => {
      savedAiAgent = process.env.AI_AGENT;
      process.env.AI_AGENT = "project-extends-cli.test";
    });
    afterAll(() => {
      if (savedAiAgent === undefined) delete process.env.AI_AGENT;
      else process.env.AI_AGENT = savedAiAgent;
    });

    it("stores the value in the vault and writes only the reference into the project file", async () => {
      writeProject(PROJECT_TEXT);
      await trustProject();
      const stdin = new PassThrough();
      stdin.end("tok-PLAINTEXT-never-on-disk\n");
      const r = await set({
        target: "team",
        assignments: ["env.API_TOKEN"],
        secret: true,
        project: true,
        env: { AI_AGENT: "project-extends-cli.test" },
        passphrase: "correct-horse-battery",
        isTTY: false,
        io: { stdin, stdout: new PassThrough() },
      });
      expect(r.exitCode).toBe(0);
      const text = readFileSync(projectPath(), "utf8");
      expect(text).toContain('"API_TOKEN": "${secret:team_api_token}"');
      expect(text).not.toContain("tok-PLAINTEXT-never-on-disk");
      expect(text).toContain("// team servers -- keep this comment");
      expect(await trustStatus()).toBe("trusted");
      expect(existsSync(join(projectDir(), BUNDLES_LOCK_NAME))).toBe(false);
    });

    it("refuses a derived name already referenced in the user-global parent", async () => {
      // The project file EXTENDS "user", so the parent's servers keep loading:
      // a `${secret:team_api_token}` there is a live collision with the name
      // this --secret run would derive, even though it is not in the project
      // file the edit reads. Scanning only the edited file missed it.
      writeUser({
        ...USER,
        servers: [
          ...USER.servers,
          { namespace: "gh2", name: "GH2", command: "npx", args: ["x"], env: { T: "${secret:team_api_token}" } },
        ],
      });
      writeProject(PROJECT_TEXT);
      await trustProject();
      const before = readFileSync(projectPath(), "utf8");
      const stdin = new PassThrough();
      stdin.end("tok-never-written\n");
      const r = await set({
        target: "team",
        assignments: ["env.API_TOKEN"],
        secret: true,
        project: true,
        env: { AI_AGENT: "project-extends-cli.test" },
        passphrase: "correct-horse-battery",
        isTTY: false,
        io: { stdin, stdout: new PassThrough() },
      });
      expect(r.exitCode).toBe(2);
      expect(r.err).toContain('"team_api_token" is already referenced by');
      expect(r.err).toContain("--secret-name NAME");
      expect(readFileSync(projectPath(), "utf8")).toBe(before);
    });
  });
});

// ------------------------------------------------------------- completion

describe("shell completion offers --project wherever it is accepted", () => {
  it.each(["add", "remove", "set", "enable", "disable", "update", "share"])("%s", (name) => {
    const spec = SUBCOMMAND_SPEC.find((s) => s.name === name);
    expect(spec?.flags).toContain("--project");
  });

  it("and not on a verb that does not take it", () => {
    expect(SUBCOMMAND_SPEC.find((s) => s.name === "list")?.flags).not.toContain("--project");
  });
});

// -------------------------------------------------------------- provenance

describe("list says which file each server came from, only under extends", () => {
  async function list(json: boolean) {
    const io = capture();
    const r = await runList({
      home,
      cwd,
      env: {},
      json,
      gradesReader: async () => ({}),
      out: io.out,
      err: io.err,
    });
    return { ...r, text: io.text() };
  }

  it("--json: extends, userPath and a per-server source", async () => {
    writeUser({ ...USER, servers: [{ ...USER.servers[0], env: { GITHUB_TOKEN: "t", SEEDED: "" } }, USER.servers[1]] });
    await writeTrustedProject({ ...LAYERED, servers: [{ ...TEAM, env: { TEAM_KEY: "" } }] });
    const doc = JSON.parse((await list(true)).text);
    expect(doc.path).toBe(projectPath());
    expect(doc.extends).toBe("user");
    expect(doc.userPath).toBe(userPath());
    expect(doc.servers.map((s: { namespace: string; source: string }) => [s.namespace, s.source])).toEqual([
      ["github", "user"],
      ["fetch", "user"],
      ["team", "project"],
    ]);
    // Raw env keys come from each server's OWN file, blank seeds included.
    expect(doc.servers[0].envKeys).toEqual(["GITHUB_TOKEN", "SEEDED"]);
    expect(doc.servers[2].envKeys).toEqual(["TEAM_KEY"]);
  });

  it("the table gains a SOURCE column and a footer naming both files", async () => {
    writeUser(USER);
    await writeTrustedProject(LAYERED);
    const { text } = await list(false);
    expect(text.split("\n")[0]).toMatch(/^NAMESPACE\s+NAME\s+STATUS\s+SOURCE\s+GRADE\s+LAUNCH$/);
    expect(text).toMatch(/^github\s+GitHub\s+active\s+user\s+-\s+npx -y gh-mcp$/m);
    expect(text).toMatch(/^team\s+Team\s+active\s+project\s+-\s+node team\.js$/m);
    expect(text).toContain(`3 servers: 1 from ${projectPath()}, 2 inherited from ${userPath()} ("extends": "user")`);
  });

  it("a full-replace project file and a user-global load carry none of it", async () => {
    writeUser(USER);
    const user = JSON.parse((await list(true)).text);
    expect(user).not.toHaveProperty("extends");
    expect(user.servers[0]).not.toHaveProperty("source");

    await writeTrustedProject({ version: 1, servers: [TEAM] });
    const full = JSON.parse((await list(true)).text);
    expect(full).not.toHaveProperty("extends");
    expect(full).not.toHaveProperty("userPath");
    expect(full.servers[0]).not.toHaveProperty("source");
    const table = (await list(false)).text;
    expect(table).not.toContain("SOURCE");
    expect(table).toContain(`1 server in ${projectPath()}`);
  });
});

describe("status says which file each server came from, only under extends", () => {
  it("config.extends, config.userPath and a per-server source", async () => {
    writeUser(USER);
    await writeTrustedProject(LAYERED);
    const s = await collectStatus({ home, cwd, env: {} });
    expect(s.config).toMatchObject({ path: projectPath(), scope: "project", extends: "user", userPath: userPath() });
    expect(s.servers.map((x) => [x.namespace, x.source])).toEqual([
      ["github", "user"],
      ["fetch", "user"],
      ["team", "project"],
    ]);

    const io = capture();
    await runStatus({ home, cwd, env: {}, out: io.out, err: io.err });
    expect(io.text()).toContain(`config:   ${projectPath()} (project)\n`);
    expect(io.text()).toContain(`          extends ${userPath()} (user): 1 from the project file, 2 inherited\n`);
  });

  it("is absent for a full replace and for a user-global load", async () => {
    writeUser(USER);
    const user = await collectStatus({ home, cwd, env: {} });
    expect(user.config).not.toHaveProperty("extends");
    expect(user.config).not.toHaveProperty("userPath");
    expect(user.servers[0]).not.toHaveProperty("source");

    await writeTrustedProject({ version: 1, servers: [TEAM] });
    const full = await collectStatus({ home, cwd, env: {} });
    expect(full.config.scope).toBe("project");
    expect(full.config).not.toHaveProperty("extends");
    expect(full.servers[0]).not.toHaveProperty("source");
    const io = capture();
    await runStatus({ home, cwd, env: {}, out: io.out, err: io.err });
    // The line itself, not the bare word: the fixture's temp path spells it.
    expect(io.text()).not.toContain("          extends ");
    expect(io.text()).not.toContain("inherited");
  });
});

describe("doctor says which file each server came from, only under extends", () => {
  /** Same stub as doctor-cmd.test.ts: never spawn the host's real oam. */
  const oamNotInstalled = () => ({
    bin: null,
    binPath: null,
    version: null,
    belowMin: false,
    failure: null,
    failureDetail: null,
  });
  async function doctor(json: boolean): Promise<string> {
    const lines: string[] = [];
    await runDoctorUnstubbed({
      cwd,
      home,
      env: {},
      os: "linux",
      json,
      oamProbe: oamNotInstalled,
      skipRegistryCheck: true,
      out: (s) => lines.push(s),
    });
    return lines.join("");
  }

  it("names both files and tags every server row", async () => {
    writeUser(USER);
    await writeTrustedProject(LAYERED);
    const txt = await doctor(false);
    expect(txt).toContain(`    [project] ${projectPath()}  ("extends": "user")\n`);
    expect(txt).toContain(`    [user]    ${userPath()}\n`);
    expect(txt).toMatch(/^ {4}\[user\] {5}github\s/m);
    expect(txt).toMatch(/^ {4}\[user\] {5}fetch\s/m);
    expect(txt).toMatch(/^ {4}\[project\] {2}team\s/m);

    const parsed = JSON.parse(await doctor(true)) as {
      oamRuntime: { bundlesExtends?: unknown; servers: Array<{ namespace: string; source?: string }> };
    };
    expect(parsed.oamRuntime.bundlesExtends).toEqual({ path: projectPath(), userPath: userPath() });
    expect(parsed.oamRuntime.servers.map((s) => [s.namespace, s.source])).toEqual([
      ["github", "user"],
      ["fetch", "user"],
      ["team", "project"],
    ]);
  });

  it("carries no tags for a full-replace project file", async () => {
    writeUser(USER);
    await writeTrustedProject({ version: 1, servers: [TEAM] });
    const txt = await doctor(false);
    expect(txt).not.toContain("[project]");
    expect(txt).not.toContain("[user]");
    const parsed = JSON.parse(await doctor(true)) as {
      oamRuntime: { bundlesExtends?: unknown; servers: Array<Record<string, unknown>> };
    };
    expect(parsed.oamRuntime).not.toHaveProperty("bundlesExtends");
    expect(parsed.oamRuntime.servers[0]).not.toHaveProperty("source");
  });
});
