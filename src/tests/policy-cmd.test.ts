// `yaw-mcp policy show` / `policy set`: argv parsing, the per-rule origins
// `show` prints, and `set`'s edits -- which file, what it writes, what it
// leaves alone (comments, CRLF), and what it refuses to touch.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadYawMcpConfig, toProfile } from "../config-loader.js";
import { parseJsonc } from "../jsonc.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { applyPolicySet, type PolicyCommandOptions, parsePolicyArgs, runPolicy } from "../policy-cmd.js";

let home: string;
let project: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "yaw-policy-")));
  project = join(home, "proj");
  mkdirSync(join(home, CONFIG_DIRNAME), { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(home, CONFIG_DIRNAME, "bundles.json"),
    JSON.stringify({
      version: 1,
      servers: [
        { namespace: "gh", name: "GitHub", command: "npx", args: ["-y", "gh-mcp"] },
        { namespace: "pg", name: "Postgres", command: "npx", args: ["-y", "pg-mcp"] },
        { namespace: "pg2", name: "Postgres again", command: "npx", args: ["-y", "pg-mcp"] },
      ],
    }),
  );
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const globalConfig = () => join(home, CONFIG_DIRNAME, "config.json");
const projectConfig = () => join(project, CONFIG_DIRNAME, "config.json");
const localConfig = () => join(project, CONFIG_DIRNAME, "config.local.json");
const readJson = (p: string) => parseJsonc(readFileSync(p, "utf8")) as Record<string, any>;

async function run(argv: string[], cwd = home) {
  const parsed = parsePolicyArgs(argv);
  if (!parsed.ok) throw new Error(`argv did not parse: ${parsed.error}`);
  const out: string[] = [];
  const err: string[] = [];
  const options: PolicyCommandOptions = {
    ...parsed.options,
    home,
    cwd,
    env: {},
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  };
  const r = await runPolicy(options);
  return { exitCode: r.exitCode, out: out.join(""), err: err.join("") };
}

describe("parsePolicyArgs", () => {
  it("parses show, with and without a namespace", () => {
    expect(parsePolicyArgs(["show"])).toEqual({ ok: true, options: { action: "show" } });
    expect(parsePolicyArgs(["show", "gh", "--json"])).toEqual({
      ok: true,
      options: { action: "show", namespace: "gh", json: true },
    });
  });

  it("parses each set rule", () => {
    const opts = (argv: string[]) => {
      const r = parsePolicyArgs(argv);
      if (!r.ok) throw new Error(r.error);
      return r.options;
    };
    expect(opts(["set", "pg", "read-only"])).toMatchObject({ rule: "read-only", on: true });
    expect(opts(["set", "pg", "read-only", "off"])).toMatchObject({ rule: "read-only", on: false });
    expect(opts(["set", "gh", "allow", "search_*", "get_issue"])).toMatchObject({
      rule: "allow",
      tools: ["search_*", "get_issue"],
    });
    expect(opts(["set", "gh", "block", "delete_repo", "--remove"])).toMatchObject({ rule: "block", remove: true });
    expect(opts(["set", "gh", "confirm", "on", "--scope", "project"])).toMatchObject({
      rule: "confirm",
      on: true,
      scope: "project",
    });
    expect(opts(["set", "gh", "confirm", "off", "--scope=local"])).toMatchObject({ on: false, scope: "local" });
    expect(opts(["set", "gh", "allow", "--remove"])).toMatchObject({ rule: "allow", tools: [], remove: true });
  });

  it.each([
    [["set"], "needs a <namespace>"],
    [["set", "gh"], "needs a rule"],
    [["set", "gh", "confirm"], "confirm needs on or off"],
    [["set", "gh", "confirm", "yes"], "takes on or off"],
    [["set", "gh", "allow"], "needs at least one <tool>"],
    [["set", "gh", "block", "--remove"], "needs at least one <tool>"],
    [["set", "gh", "allow", "*"], "not a valid tool name"],
    [["set", "gh", "allow", "bad name"], "not a valid tool name"],
    [["set", "gh", "frobnicate"], 'unknown rule "frobnicate"'],
    [["set", "gh", "read-only", "--remove"], "--remove does not apply"],
    [["set", "gh", "read-only", "--scope", "team"], "--scope takes one of"],
    [["show", "gh", "pg"], "at most one"],
    [["show", "--remove"], "apply to `set` only"],
    [["delete", "gh"], 'unknown action "delete"'],
    [["show", "--frob"], 'unknown flag "--frob"'],
  ])("rejects %j", (argv, needle) => {
    const r = parsePolicyArgs(argv);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(needle);
  });

  it("answers --help with the usage, flagged as help", () => {
    const r = parsePolicyArgs(["set", "--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.help).toBe(true);
      expect(r.error).toContain("yaw-mcp policy set <namespace>");
    }
  });
});

describe("policy set", () => {
  it("read-only writes toolPolicy.<ns>.readOnly to the global file, creating it, and says to restart", async () => {
    const r = await run(["set", "pg", "read-only"]);
    expect(r.exitCode).toBe(0);
    expect(readJson(globalConfig())).toEqual({ version: 1, toolPolicy: { pg: { readOnly: true } } });
    expect(r.out).toContain("read-only:     on");
    expect(r.out).toContain("Restart your MCP client");
    // What was written is what the loader enforces.
    const profile = toProfile(await loadYawMcpConfig({ home, cwd: home, env: {} }));
    expect(profile?.toolPolicy?.pg).toEqual({ readOnly: true });
  });

  it("read-only off removes the key rather than writing false, and a repeat is a no-op", async () => {
    await run(["set", "pg", "read-only"]);
    const off = await run(["set", "pg", "read-only", "off"]);
    expect(off.exitCode).toBe(0);
    expect(readJson(globalConfig()).toolPolicy.pg).toEqual({});
    const before = readFileSync(globalConfig(), "utf8");
    const again = await run(["set", "pg", "read-only", "off"]);
    expect(again.out).toContain("No change");
    expect(again.out).not.toContain("Restart your MCP client");
    expect(readFileSync(globalConfig(), "utf8")).toBe(before);
  });

  it("turning something off in a file that does not exist creates nothing", async () => {
    const r = await run(["set", "pg", "confirm", "off"]);
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain("No change");
    expect(existsSync(globalConfig())).toBe(false);
  });

  it("allow appends bare names, does not duplicate, and --remove takes them back off", async () => {
    await run(["set", "gh", "allow", "search_*", "get_issue"]);
    await run(["set", "gh", "allow", "get_issue", "create_issue"]);
    expect(readJson(globalConfig()).toolPolicy.gh.allowTools).toEqual(["search_*", "get_issue", "create_issue"]);
    await run(["set", "gh", "allow", "get_issue", "--remove"]);
    expect(readJson(globalConfig()).toolPolicy.gh.allowTools).toEqual(["search_*", "create_issue"]);
  });

  it("warns when --remove empties the allow-list, and `allow --remove` alone deletes it", async () => {
    await run(["set", "gh", "allow", "search"]);
    const emptied = await run(["set", "gh", "allow", "search", "--remove"]);
    expect(readJson(globalConfig()).toolPolicy.gh.allowTools).toEqual([]);
    expect(emptied.out).toContain("now EMPTY");
    expect(emptied.out).toContain("yaw-mcp policy set gh allow --remove");
    const lifted = await run(["set", "gh", "allow", "--remove"]);
    expect(lifted.exitCode).toBe(0);
    expect(readJson(globalConfig()).toolPolicy.gh).toEqual({});
  });

  it("block adds the wire name to blockedTools, and --remove takes it out", async () => {
    await run(["set", "gh", "block", "delete_repo", "drop_*"]);
    expect(readJson(globalConfig()).blockedTools).toEqual(["gh_delete_repo", "gh_drop_*"]);
    const profile = toProfile(await loadYawMcpConfig({ home, cwd: home, env: {} }));
    expect(profile?.blockedTools).toEqual(["gh_delete_repo", "gh_drop_*"]);
    await run(["set", "gh", "block", "delete_repo", "--remove"]);
    expect(readJson(globalConfig()).blockedTools).toEqual(["gh_drop_*"]);
  });

  it("confirm on / off toggles confirmDestructive", async () => {
    await run(["set", "gh", "confirm", "on"]);
    expect(readJson(globalConfig()).toolPolicy.gh).toEqual({ confirmDestructive: true });
    await run(["set", "gh", "confirm", "off"]);
    expect(readJson(globalConfig()).toolPolicy.gh).toEqual({});
  });

  it("--scope project and --scope local edit the project's files, leaving the global one alone", async () => {
    mkdirSync(join(project, CONFIG_DIRNAME), { recursive: true });
    await run(["set", "gh", "confirm", "on", "--scope", "project"], project);
    await run(["set", "gh", "read-only", "--scope", "local"], project);
    expect(readJson(projectConfig()).toolPolicy.gh).toEqual({ confirmDestructive: true });
    expect(readJson(localConfig()).toolPolicy.gh).toEqual({ readOnly: true });
    expect(existsSync(globalConfig())).toBe(false);
  });

  it("--scope project without a project .yaw-mcp/ is a usage error", async () => {
    const r = await run(["set", "gh", "confirm", "on", "--scope", "project"], project);
    expect(r.exitCode).toBe(2);
    expect(r.err).toContain("needs a project .yaw-mcp/ directory");
  });

  it("says so when another scope still turns the rule on", async () => {
    mkdirSync(join(project, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      projectConfig(),
      JSON.stringify({ toolPolicy: { gh: { readOnly: true } }, confirmDestructive: true }),
    );
    await run(["set", "gh", "read-only"], project);
    const off = await run(["set", "gh", "read-only", "off"], project);
    expect(off.out).toContain('"gh" is STILL read-only');
    expect(off.out).toContain(projectConfig());
    const confirm = await run(["set", "gh", "confirm", "off"], project);
    expect(confirm.out).toContain("STILL asks before destructive tools");
  });

  it("refuses an unknown namespace with a suggestion and writes nothing", async () => {
    const r = await run(["set", "ghh", "read-only"]);
    expect(r.exitCode).toBe(2);
    expect(r.err).toContain('no server named "ghh"');
    expect(r.err).toContain("Did you mean: gh");
    expect(existsSync(globalConfig())).toBe(false);
  });

  it("refuses to edit a file that does not parse, and leaves it byte-identical", async () => {
    const broken = '{ "toolPolicy": { "gh": ';
    writeFileSync(globalConfig(), broken);
    const r = await run(["set", "gh", "read-only"]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("was not edited");
    expect(r.err).toContain("not valid JSON");
    expect(readFileSync(globalConfig(), "utf8")).toBe(broken);
  });

  it("refuses to overwrite a toolPolicy of the wrong shape", async () => {
    writeFileSync(globalConfig(), JSON.stringify({ toolPolicy: { gh: { allowTools: "search" } } }));
    const r = await run(["set", "gh", "allow", "get_issue"]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain('"toolPolicy.gh.allowTools" is not an array');
  });

  it("keeps comments and CRLF line endings", async () => {
    const original = [
      "{",
      "  // my servers",
      '  "blockedTools": [',
      '    "gh_delete_repo" // never',
      "  ],",
      '  "toolPolicy": {',
      "    /* reads only */",
      '    "pg": { "readOnly": true }',
      "  }",
      "}",
      "",
    ].join("\r\n");
    writeFileSync(globalConfig(), original);
    await run(["set", "gh", "block", "drop_branch"]);
    await run(["set", "gh", "confirm", "on"]);
    const text = readFileSync(globalConfig(), "utf8");
    expect(text).toContain("// my servers");
    // The comma the new element needs goes in front of the comment, which
    // stays on its own element's line.
    expect(text).toContain('"gh_delete_repo", // never');
    expect(text).toContain("/* reads only */");
    expect(text.replace(/\r\n/g, "")).not.toContain("\n");
    const parsed = readJson(globalConfig());
    expect(parsed.blockedTools).toEqual(["gh_delete_repo", "gh_drop_branch"]);
    expect(parsed.toolPolicy).toEqual({ pg: { readOnly: true }, gh: { confirmDestructive: true } });
  });

  it("--json prints one document", async () => {
    const r = await run(["set", "pg", "read-only", "--json"]);
    const doc = JSON.parse(r.out);
    expect(doc).toMatchObject({ ok: true, changed: true, scope: "global", namespace: "pg", path: globalConfig() });
    expect(doc.policy.readOnly).toEqual([{ scope: "global", path: globalConfig() }]);
    const bad = await run(["set", "nope", "read-only", "--json"]);
    expect(JSON.parse(bad.out)).toMatchObject({ ok: false, exitCode: 2 });
  });
});

describe("applyPolicySet", () => {
  it("returns the text untouched when there is nothing to remove", () => {
    const src = '{ "version": 1 }\n';
    expect(applyPolicySet(src, "gh", "allow", { tools: ["x"], remove: true })).toEqual({ text: src });
    expect(applyPolicySet(src, "gh", "block", { tools: ["x"], remove: true })).toEqual({ text: src });
    expect(applyPolicySet(src, "gh", "read-only", { on: false })).toEqual({ text: src });
  });

  it("refuses a top level that is not an object", () => {
    expect(applyPolicySet("[]", "gh", "read-only", { on: true })).toEqual({
      error: "its top level is not a JSON object",
    });
  });
});

describe("policy show", () => {
  beforeEach(() => {
    mkdirSync(join(project, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      globalConfig(),
      JSON.stringify({
        blockedTools: ["gh_delete_repo", "pg*"],
        toolPolicy: { gh: { allowTools: ["search", "get_issue"] }, pg: { readOnly: true } },
        confirmTools: ["gh_create_*"],
      }),
    );
    writeFileSync(
      projectConfig(),
      JSON.stringify({ toolPolicy: { gh: { allowTools: ["search"], confirmDestructive: true } } }),
    );
    writeFileSync(localConfig(), JSON.stringify({ confirmDestructive: true }));
  });

  it("prints every rule with the scope and file it comes from", async () => {
    const r = await run(["show"], project);
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain(`blocked tool:  gh_delete_repo  (global: ${globalConfig()})`);
    expect(r.out).toContain(`allow tools:   search, get_issue  (global: ${globalConfig()})`);
    expect(r.out).toContain(`allow tools:   search  (project: ${projectConfig()})`);
    expect(r.out).toContain("a tool must be on every allow-list above");
    expect(r.out).toContain(`confirm:       destructive tools  (project: ${projectConfig()})`);
    expect(r.out).toContain(`confirm:       destructive tools, every server  (local: ${localConfig()})`);
    expect(r.out).toContain(`confirm tool:  gh_create_*  (global: ${globalConfig()})`);
    expect(r.out).toContain(`read-only:     on  (global: ${globalConfig()})`);
  });

  it("shows a wildcard deny under every server it covers, and a policy inherited through the launch identity", async () => {
    const r = await run(["show", "pg2"], project);
    expect(r.out).toContain("blocked tool:  pg*");
    expect(r.out).toContain('also bound by "pg"\'s tool policy (same launch identity)');
    expect(r.out).not.toContain("gh_delete_repo");
  });

  it("narrows to one server, and refuses a name that is neither installed nor in the policy", async () => {
    const one = await run(["show", "gh"], project);
    expect(one.out).toContain("allow tools:   search");
    expect(one.out).not.toContain("read-only:     on");
    const bad = await run(["show", "ghh"], project);
    expect(bad.exitCode).toBe(2);
    expect(bad.err).toContain("Did you mean: gh");
  });

  it("flags a policy for a namespace that is not installed", async () => {
    writeFileSync(localConfig(), JSON.stringify({ toolPolicy: { ghost: { readOnly: true } } }));
    const r = await run(["show"], project);
    expect(r.out).toContain("ghost  (not in bundles.json");
  });

  it("--json carries the same origins", async () => {
    const r = await run(["show", "gh", "--json"], project);
    const doc = JSON.parse(r.out);
    expect(doc.ok).toBe(true);
    expect(doc.servers).toHaveLength(1);
    expect(doc.servers[0].allowTools).toEqual([
      { scope: "project", path: projectConfig(), tools: ["search"] },
      { scope: "global", path: globalConfig(), tools: ["search", "get_issue"] },
    ]);
    expect(doc.global.confirmDestructive).toEqual([{ scope: "local", path: localConfig() }]);
    expect(doc.files.map((f: { scope: string }) => f.scope)).toEqual(["local", "project", "global"]);
  });

  it("says there is no policy when no config file exists, and writes nothing", async () => {
    rmSync(globalConfig());
    const r = await run(["show"]);
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain("there is no tool policy");
    expect(r.out).toContain("(no tool policy -- every tool is callable)");
    expect(existsSync(globalConfig())).toBe(false);
  });

  it("reports a broken policy file instead of hiding it", async () => {
    writeFileSync(globalConfig(), JSON.stringify({ toolPolicy: { gh: { readOnly: "yes" } } }));
    const r = await run(["show"]);
    expect(r.out).toContain("POLICY ERROR:");
    expect(r.out).toContain("'toolPolicy.gh.readOnly' must be true or false");
  });
});
