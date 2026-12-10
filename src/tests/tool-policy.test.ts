// Tool policy tiers: the pure verdict (tool-policy.ts), how config.json is
// parsed and merged into it (config-loader.ts), and how a per-server policy
// follows a server's launch identity (spawn-gate.ts effectiveProfile).

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CONFIG_FILENAME,
  LOCAL_CONFIG_FILENAME,
  loadYawMcpConfig,
  type Profile,
  TOOL_POLICY_KEYS,
  tightenNsToolPolicy,
  toProfile,
} from "../config-loader.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { effectiveProfile } from "../spawn-gate.js";
import {
  confirmOffHint,
  hidesFromLists,
  isRefusal,
  matchesToolEntry,
  toolPolicySource,
  toolRefusalReason,
  toolVerdict,
} from "../tool-policy.js";
import type { UpstreamServerConfig } from "../types.js";

const profile = (extra: Partial<Profile>): Profile => ({ path: "/h/.yaw-mcp/config.json", ...extra });

describe("toolVerdict", () => {
  it("allows everything with no profile, or a profile with no tool rules", () => {
    expect(toolVerdict(null, "gh", "delete_repo", undefined)).toEqual({ kind: "allow" });
    expect(toolVerdict(profile({ servers: ["gh"] }), "gh", "delete_repo", "unknown")).toEqual({ kind: "allow" });
  });

  it("the deny-list beats an allow-list that names the tool", () => {
    const p = profile({ blockedTools: ["gh_delete_repo"], toolPolicy: { gh: { allowLists: [["delete_repo"]] } } });
    expect(toolVerdict(p, "gh", "delete_repo", undefined)).toEqual({ kind: "blocked" });
  });

  it("an allow-list admits only what it names, by literal or trailing-star prefix", () => {
    const p = profile({ toolPolicy: { gh: { allowLists: [["search_*", "get_issue"]] } } });
    expect(toolVerdict(p, "gh", "search_code", undefined).kind).toBe("allow");
    expect(toolVerdict(p, "gh", "get_issue", undefined).kind).toBe("allow");
    expect(toolVerdict(p, "gh", "get_issues", undefined).kind).toBe("not-allowed");
    expect(toolVerdict(p, "gh", "delete_repo", undefined).kind).toBe("not-allowed");
    // Another server is not touched by gh's list.
    expect(toolVerdict(p, "pg", "delete_repo", undefined).kind).toBe("allow");
  });

  it("an empty allow-list allows nothing", () => {
    const p = profile({ toolPolicy: { gh: { allowLists: [[]] } } });
    expect(toolVerdict(p, "gh", "search", undefined).kind).toBe("not-allowed");
  });

  it("a tool has to be on every scope's allow-list", () => {
    const p = profile({ toolPolicy: { gh: { allowLists: [["search", "get_issue"], ["search"]] } } });
    expect(toolVerdict(p, "gh", "search", undefined).kind).toBe("allow");
    expect(toolVerdict(p, "gh", "get_issue", undefined).kind).toBe("not-allowed");
  });

  it("read-only passes readOnlyHint=true and refuses false, missing, and no annotations at all", () => {
    const p = profile({ toolPolicy: { pg: { readOnly: true } } });
    expect(toolVerdict(p, "pg", "select", { readOnlyHint: true })).toEqual({ kind: "allow" });
    expect(toolVerdict(p, "pg", "drop", { readOnlyHint: false })).toEqual({ kind: "read-only", annotated: true });
    expect(toolVerdict(p, "pg", "drop", { title: "Drop" })).toEqual({ kind: "read-only", annotated: true });
    expect(toolVerdict(p, "pg", "drop", {})).toEqual({ kind: "read-only", annotated: false });
    expect(toolVerdict(p, "pg", "drop", undefined)).toEqual({ kind: "read-only", annotated: false });
    // A truthy non-boolean is not the hint.
    expect(toolVerdict(p, "pg", "drop", { readOnlyHint: "true" }).kind).toBe("read-only");
  });

  it("read-only with unknown annotations is pending, not a refusal and not an allow", () => {
    const p = profile({ toolPolicy: { pg: { readOnly: true } } });
    const v = toolVerdict(p, "pg", "select", "unknown");
    expect(v).toEqual({ kind: "pending", why: "read-only" });
    expect(isRefusal(v)).toBe(false);
    expect(hidesFromLists(v)).toBe(true);
  });

  it("confirms a destructiveHint=true tool under the per-server or the global switch, and nothing else", () => {
    const perServer = profile({ toolPolicy: { fs: { confirmDestructive: true } } });
    const global = profile({ confirmDestructive: true });
    for (const p of [perServer, global]) {
      expect(toolVerdict(p, "fs", "rm", { destructiveHint: true })).toEqual({ kind: "confirm", why: "destructive" });
      expect(toolVerdict(p, "fs", "ls", { destructiveHint: false }).kind).toBe("allow");
      // Strictly true: an unannotated tool does not ask.
      expect(toolVerdict(p, "fs", "rm", undefined).kind).toBe("allow");
      expect(toolVerdict(p, "fs", "rm", "unknown")).toEqual({ kind: "pending", why: "confirm" });
    }
    expect(toolVerdict(perServer, "other", "rm", { destructiveHint: true }).kind).toBe("allow");
  });

  it("confirmTools asks whatever the annotations say, even when they are unknown", () => {
    const perServer = profile({ toolPolicy: { gh: { confirmTools: ["create_*"] } } });
    expect(toolVerdict(perServer, "gh", "create_issue", "unknown")).toEqual({ kind: "confirm", why: "confirmTools" });
    expect(toolVerdict(perServer, "gh", "search", undefined).kind).toBe("allow");
    const global = profile({ confirmTools: ["k8s_delete_*"] });
    expect(toolVerdict(global, "k8s", "delete_pod", undefined)).toEqual({ kind: "confirm", why: "confirmTools" });
    expect(toolVerdict(global, "k8s", "get_pod", undefined).kind).toBe("allow");
  });

  it("a refusal wins over a confirmation, and a confirm-tier tool stays listed", () => {
    const p = profile({ toolPolicy: { pg: { readOnly: true, confirmTools: ["drop"] } } });
    expect(toolVerdict(p, "pg", "drop", { destructiveHint: true }).kind).toBe("read-only");
    const confirm = toolVerdict(profile({ confirmTools: ["pg_drop"] }), "pg", "drop", undefined);
    expect(hidesFromLists(confirm)).toBe(false);
  });

  it("does not read an inherited Object.prototype member as a namespace's policy", () => {
    const p = profile({ toolPolicy: { gh: { readOnly: true } } });
    expect(toolVerdict(p, "constructor", "x", undefined).kind).toBe("allow");
  });

  it("a bare * matches nothing", () => {
    expect(matchesToolEntry("anything", ["*"])).toBe(false);
  });
});

describe("refusal wording", () => {
  it("names the key, the file and the command for an allow-list miss", () => {
    const p = profile({
      toolPolicy: { gh: { allowLists: [["search"]] } },
      toolPolicySources: { "gh.allowTools": ["/h/.yaw-mcp/config.json"] },
    });
    const text = toolRefusalReason(p, "gh", "delete_repo", { kind: "not-allowed" });
    expect(text).toContain('Tool "gh_delete_repo" is refused');
    expect(text).toContain('"toolPolicy.gh.allowTools" in /h/.yaw-mcp/config.json');
    expect(text).toContain("yaw-mcp policy set gh allow delete_repo");
  });

  it("says how to allow one tool on a read-only server, and tells unannotated from annotated", () => {
    const p = profile({
      toolPolicy: { pg: { readOnly: true } },
      toolPolicySources: { "pg.readOnly": ["/a/config.json", "/b/config.json"] },
    });
    const bare = toolRefusalReason(p, "pg", "drop", { kind: "read-only", annotated: false });
    expect(bare).toContain("carries no annotations");
    expect(bare).toContain("/a/config.json and /b/config.json");
    expect(bare).toContain("yaw-mcp policy set pg read-only off");
    expect(bare).toContain("yaw-mcp policy set pg allow drop");
    expect(toolRefusalReason(p, "pg", "drop", { kind: "read-only", annotated: true })).toContain(
      "is not annotated readOnlyHint=true",
    );
  });

  it("points at the launch-identity rule when the namespace has no entry of its own", () => {
    const p = profile({ toolPolicy: { ssh2: { readOnly: true } }, toolPolicySources: { "ssh.readOnly": ["/f"] } });
    expect(toolPolicySource(p, "ssh2", "readOnly")).toBeNull();
    expect(toolRefusalReason(p, "ssh2", "exec", { kind: "read-only", annotated: false })).toContain(
      "same launch command",
    );
  });

  it("the confirm-off hint names the global switch when that is what is on", () => {
    const p = profile({ confirmDestructive: true, toolPolicySources: { confirmDestructive: ["/g/config.json"] } });
    const hint = confirmOffHint(p, "fs", "rm", "destructive");
    expect(hint).toContain("yaw-mcp policy set fs confirm off");
    expect(hint).toContain('global "confirmDestructive" in /g/config.json');
    const listed = profile({ confirmTools: ["fs_rm"], toolPolicySources: { confirmTools: ["/g/config.json"] } });
    expect(confirmOffHint(listed, "fs", "rm", "confirmTools")).toContain('"confirmTools" in /g/config.json');
  });
});

describe("tightenNsToolPolicy", () => {
  it("ORs the flags, unions confirmTools, and keeps each allow-list", () => {
    const merged = tightenNsToolPolicy(
      { allowLists: [["a", "b"]], confirmTools: ["x"] },
      { allowLists: [["a"]], readOnly: true, confirmTools: ["x", "y"] },
    );
    expect(merged).toEqual({ allowLists: [["a", "b"], ["a"]], readOnly: true, confirmTools: ["x", "y"] });
  });

  it("never turns a flag off, and does not repeat an identical allow-list", () => {
    const merged = tightenNsToolPolicy({ readOnly: true, allowLists: [["a", "b"]] }, { allowLists: [["b", "a"]] });
    expect(merged).toEqual({ readOnly: true, allowLists: [["a", "b"]] });
  });
});

describe("config.json toolPolicy: parse and merge", () => {
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-toolpolicy-")));
    cwd = join(home, "proj");
    mkdirSync(cwd, { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const write = (root: string, filename: string, obj: unknown): string => {
    const dir = join(root, CONFIG_DIRNAME);
    mkdirSync(dir, { recursive: true });
    const p = join(dir, filename);
    writeFileSync(p, typeof obj === "string" ? obj : JSON.stringify(obj, null, 2));
    return p;
  };
  const load = () => loadYawMcpConfig({ cwd, home, env: {} });

  it("loads a toolPolicy-only config into a non-null profile", async () => {
    const path = write(home, CONFIG_FILENAME, {
      toolPolicy: { gh: { allowTools: ["search_*"], confirmTools: ["create_issue"] }, pg: { readOnly: true } },
      confirmDestructive: true,
      confirmTools: ["k8s_delete_*"],
    });
    const config = await load();
    expect(config.warnings).toEqual([]);
    expect(config.policyErrors).toBeUndefined();
    const p = toProfile(config);
    expect(p).not.toBeNull();
    expect(p?.toolPolicy).toEqual({
      gh: { allowLists: [["search_*"]], confirmTools: ["create_issue"] },
      pg: { readOnly: true },
    });
    expect(p?.confirmDestructive).toBe(true);
    expect(p?.confirmTools).toEqual(["k8s_delete_*"]);
    expect(p?.toolPolicySources).toEqual({
      confirmDestructive: [path],
      confirmTools: [path],
      "gh.allowTools": [path],
      "gh.confirmTools": [path],
      "pg.readOnly": [path],
    });
  });

  it("merges scopes tighten-only: a project file cannot lift read-only or widen an allow-list", async () => {
    const globalPath = write(home, CONFIG_FILENAME, {
      toolPolicy: { gh: { allowTools: ["search"], readOnly: true, confirmDestructive: true } },
    });
    const projectPath = write(cwd, CONFIG_FILENAME, {
      toolPolicy: { gh: { allowTools: ["search", "delete_repo"], readOnly: false, confirmDestructive: false } },
    });
    const localPath = write(cwd, LOCAL_CONFIG_FILENAME, { toolPolicy: { gh: { confirmTools: ["search"] } } });
    const p = toProfile(await load());
    expect(p?.toolPolicy?.gh).toEqual({
      allowLists: [["search", "delete_repo"], ["search"]],
      readOnly: true,
      confirmDestructive: true,
      confirmTools: ["search"],
    });
    expect(toolVerdict(p ?? null, "gh", "delete_repo", { readOnlyHint: true }).kind).toBe("not-allowed");
    // A `false` is not a source: only the file that turns the rule ON is named.
    expect(p?.toolPolicySources?.["gh.readOnly"]).toEqual([globalPath]);
    expect(p?.toolPolicySources?.["gh.allowTools"]).toEqual([projectPath, globalPath]);
    expect(p?.toolPolicySources?.["gh.confirmTools"]).toEqual([localPath]);
  });

  it("global confirmDestructive is on when any scope sets it, and false elsewhere does not turn it off", async () => {
    write(home, CONFIG_FILENAME, { confirmDestructive: true });
    write(cwd, CONFIG_FILENAME, { confirmDestructive: false, confirmTools: ["gh_x"] });
    const config = await load();
    expect(config.confirmDestructive).toBe(true);
    expect(config.confirmTools).toEqual(["gh_x"]);
  });

  it.each([
    ["toolPolicy as an array", { toolPolicy: [] }, "'toolPolicy' must be an object"],
    ["a namespace entry that is not an object", { toolPolicy: { gh: true } }, "'toolPolicy.gh' must be an object"],
    [
      "readOnly as a string",
      { toolPolicy: { gh: { readOnly: "true" } } },
      "'toolPolicy.gh.readOnly' must be true or false",
    ],
    [
      "allowTools as a string",
      { toolPolicy: { gh: { allowTools: "search" } } },
      "'toolPolicy.gh.allowTools' must be an array",
    ],
    ["a non-string allowTools entry", { toolPolicy: { gh: { allowTools: [1] } } }, "non-string or empty"],
    ["global confirmDestructive as a number", { confirmDestructive: 1 }, "'confirmDestructive' must be true or false"],
    ["global confirmTools as an object", { confirmTools: {} }, "'confirmTools' must be an array"],
  ])("fails closed on %s", async (_name, body, needle) => {
    write(home, CONFIG_FILENAME, body);
    const config = await load();
    expect(config.policyErrors?.length).toBeGreaterThan(0);
    expect(config.policyErrors?.[0].message).toContain(needle);
    // A broken file still yields a profile, so the gates refuse.
    expect(toProfile(config)?.policyErrors?.length).toBeGreaterThan(0);
  });

  it("warns about an unknown member key with a suggestion, and repeats it as a policy warning", async () => {
    write(home, CONFIG_FILENAME, { toolPolicy: { gh: { readonly: true } } });
    const config = await load();
    expect(config.policyErrors).toBeUndefined();
    const warning = config.warnings.find((w) => w.includes("toolPolicy.gh.readonly"));
    expect(warning).toContain("did you mean 'readOnly'?");
    expect(config.policyWarnings).toEqual([warning]);
    // Nothing is enforced from the misspelled key.
    expect(toProfile(config)?.toolPolicy?.gh).toEqual({});
  });

  it("drops a bare * and a malformed tool name from a list with a warning, keeping the rest", async () => {
    write(home, CONFIG_FILENAME, { toolPolicy: { gh: { allowTools: ["*", "se arch", "search"] } } });
    const config = await load();
    expect(config.toolPolicy?.gh.allowLists).toEqual([["search"]]);
    expect(config.warnings.filter((w) => w.includes("is not a valid tool name"))).toHaveLength(2);
  });

  it("warns about a namespace key no server can have", async () => {
    write(home, CONFIG_FILENAME, { toolPolicy: { GitHub: { readOnly: true } } });
    const config = await load();
    expect(config.warnings.some((w) => w.includes("'toolPolicy' key 'GitHub' is not a valid namespace"))).toBe(true);
  });

  it("keeps the schema's toolPolicy member list in step with the loader's", () => {
    const schemaPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "yaw-mcp.config.v1.json");
    const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
    const toolPolicy = schema.properties.toolPolicy;
    expect(toolPolicy.additionalProperties).toBe(false);
    const [nsPattern] = Object.keys(toolPolicy.patternProperties);
    expect(nsPattern).toBe("^[a-z][a-z0-9_]{0,29}$");
    const ns = toolPolicy.patternProperties[nsPattern];
    expect(ns.additionalProperties).toBe(false);
    expect(Object.keys(ns.properties).sort()).toEqual([...TOOL_POLICY_KEYS].sort());
    expect(schema.properties.confirmDestructive.type).toBe("boolean");
    expect(schema.properties.confirmTools.type).toBe("array");
  });
});

describe("a tool policy follows the server's launch identity", () => {
  const server = (namespace: string, pkg: string): UpstreamServerConfig => ({
    id: namespace,
    name: namespace,
    namespace,
    type: "local",
    command: "npx",
    args: ["-y", pkg],
    isActive: true,
  });

  it("extends toolPolicy.ssh to ssh2 when both launch the same package", () => {
    const servers = [
      server("ssh", "@example/ssh-mcp"),
      server("ssh2", "@example/ssh-mcp"),
      server("gh", "@example/gh"),
    ];
    const p = profile({ toolPolicy: { ssh: { readOnly: true, allowLists: [["list_hosts"]] } } });
    const effective = effectiveProfile(p, servers);
    expect(effective?.toolPolicy?.ssh2).toEqual({ readOnly: true, allowLists: [["list_hosts"]] });
    expect(effective?.toolPolicy?.gh).toBeUndefined();
    expect(toolVerdict(effective ?? null, "ssh2", "exec_command", { readOnlyHint: true }).kind).toBe("not-allowed");
    expect(toolVerdict(effective ?? null, "ssh2", "list_hosts", undefined).kind).toBe("read-only");
    // The profile handed in is not mutated.
    expect(p.toolPolicy?.ssh2).toBeUndefined();
  });

  it("tighten-merges with a policy the second namespace already has", () => {
    const servers = [server("ssh", "@example/ssh-mcp"), server("ssh2", "@example/ssh-mcp")];
    const p = profile({ toolPolicy: { ssh: { readOnly: true }, ssh2: { confirmTools: ["exec"] } } });
    const effective = effectiveProfile(p, servers);
    expect(effective?.toolPolicy?.ssh2).toEqual({ confirmTools: ["exec"], readOnly: true });
    expect(effective?.toolPolicy?.ssh).toEqual({ readOnly: true, confirmTools: ["exec"] });
  });

  it("expands the global confirmTools list the way blockedTools is expanded", () => {
    const servers = [server("ssh", "@example/ssh-mcp"), server("ssh2", "@example/ssh-mcp")];
    const effective = effectiveProfile(profile({ confirmTools: ["ssh_exec_command"] }), servers);
    expect(effective?.confirmTools).toContain("ssh2_exec_command");
    expect(toolVerdict(effective ?? null, "ssh2", "exec_command", undefined)).toEqual({
      kind: "confirm",
      why: "confirmTools",
    });
  });
});
