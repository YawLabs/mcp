// `yaw-mcp policy` -- read and edit the per-tool policy in config.json.
//
//   yaw-mcp policy show [<namespace>]
//   yaw-mcp policy set <namespace> read-only [on|off]
//   yaw-mcp policy set <namespace> allow <tool...>
//   yaw-mcp policy set <namespace> block <tool...>
//   yaw-mcp policy set <namespace> confirm on|off
//
// WHY IT EXISTS. The tool tiers (tool-policy.ts) are four keys spread over up
// to three files that merge tighten-only, and "why was this refused" has to be
// answerable without reading all three by hand: `show` prints each rule with
// the scope and file it came from. `set` is the same edit a text editor would
// make, made safely -- under a lock, against the file as it is on disk at that
// moment, keeping its comments and line endings -- and it is the command the
// refusal messages name.
//
// WHAT `set` CANNOT DO. It edits ONE file. Rules only tighten across scopes,
// so turning something off here does not turn it off if another scope's file
// also sets it; the command re-reads the merged result afterwards and says so.
// And a running MCP client keeps the policy it loaded at start: every `set`
// ends by saying to restart it.

import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "./atomic-write.js";
import {
  CONFIG_FILENAME,
  type ConfigScope,
  isBareToolEntry,
  isReadOnlyDiagnostics,
  LOCAL_CONFIG_FILENAME,
  type LoadedConfigFile,
  loadYawMcpConfig,
  type ResolvedConfig,
} from "./config-loader.js";
import { withFileLock } from "./file-lock.js";
import { closestNames } from "./fuzzy.js";
import { addJsoncArrayElement, editJsoncPath, parseJsonc, removeJsoncArrayElements } from "./jsonc.js";
import { loadLocalBundles } from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import { findProjectConfigDir, userConfigDir } from "./paths.js";
import { serverIdentity, sharedIdentity } from "./server-identity.js";
import { displaySafe } from "./trust-cmd.js";
import type { UpstreamServerConfig } from "./types.js";

export const POLICY_USAGE = `Usage: yaw-mcp policy show [<namespace>] [--json]
       yaw-mcp policy set <namespace> <rule> [--scope global|project|local] [--remove] [--json]

  Show or edit the per-tool policy yaw-mcp enforces on every call path (a
  proxied tools/call, mcp_connect_exec steps, mcp_connect_read_tool, the tool
  list, and \`yaw-mcp call\`).

  show             Every configured server's effective tool policy, each rule
                   with the scope and file it comes from. Name a server to
                   show just that one.

  set <namespace> <rule>, where <rule> is one of:
    read-only [on|off]   Refuse every tool the server does not annotate
                         readOnlyHint=true (unannotated tools included).
    allow <tool...>      Add tools to the server's allow-list. Once a server
                         has one, ONLY the listed tools are listed and
                         callable. A trailing * is a prefix ("get_*").
    block <tool...>      Add <namespace>_<tool> to the blockedTools deny-list.
    confirm on|off       Ask the user before a tool the server annotates
                         destructiveHint=true runs. A client that cannot be
                         asked is refused instead.

Flags:
  --scope <s>      Which config.json to edit: global (~/.yaw-mcp/config.json,
                   the default), project (.yaw-mcp/config.json) or local
                   (.yaw-mcp/config.local.json).
  --remove         With allow / block: remove the named tools from the list
                   instead of adding them. \`allow --remove\` with no tools
                   deletes the allow-list itself.
  --json           Machine-readable output.

  Tools are named as the SERVER names them (bare, without the "<namespace>_"
  prefix). Rules only tighten across scopes: a project file can add a
  restriction, never lift one set in your global file. Annotations are the
  server's own description of its tools and are not verified. Restart your MCP
  client after a change -- a running session keeps the policy it started with.`;

export type PolicyRule = "read-only" | "allow" | "block" | "confirm";

export interface PolicyCommandOptions {
  action: "show" | "set";
  namespace?: string;
  rule?: PolicyRule;
  /** read-only / confirm: the switch. */
  on?: boolean;
  /** allow / block: the bare tool names. */
  tools?: string[];
  scope?: ConfigScope;
  remove?: boolean;
  json?: boolean;
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
}

const SCOPES: readonly ConfigScope[] = ["global", "project", "local"];

export function parsePolicyArgs(
  argv: string[],
): { ok: true; options: PolicyCommandOptions } | { ok: false; error: string; help?: boolean } {
  const bad = (message: string) => ({ ok: false as const, error: `yaw-mcp policy: ${message}\n${POLICY_USAGE}` });
  const positional: string[] = [];
  let scope: ConfigScope | undefined;
  let remove = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { ok: false, error: POLICY_USAGE, help: true };
    if (a === "--json") {
      json = true;
    } else if (a === "--remove") {
      remove = true;
    } else if (a === "--scope" || a.startsWith("--scope=")) {
      const value = a === "--scope" ? argv[++i] : a.slice("--scope=".length);
      if (!value || !(SCOPES as readonly string[]).includes(value)) {
        return bad(`--scope takes one of ${SCOPES.join(", ")}.`);
      }
      scope = value as ConfigScope;
    } else if (a.startsWith("-")) {
      return bad(`unknown flag "${a}"`);
    } else {
      positional.push(a);
    }
  }
  const [action, namespace, rule, ...rest] = positional;
  if (action === undefined) return { ok: false, error: POLICY_USAGE };
  if (action === "show") {
    if (positional.length > 2) return bad("show takes at most one <namespace>.");
    if (scope !== undefined || remove) return bad("--scope and --remove apply to `set` only.");
    return { ok: true, options: { action: "show", ...(namespace ? { namespace } : {}), ...(json ? { json } : {}) } };
  }
  if (action !== "set") return bad(`unknown action "${action}" (expected show or set).`);
  if (!namespace) return bad("set needs a <namespace>.");
  if (!rule) return bad("set needs a rule: read-only, allow, block or confirm.");
  const base = { action: "set" as const, namespace, ...(scope ? { scope } : {}), ...(json ? { json } : {}) };
  if (rule === "read-only" || rule === "confirm") {
    if (remove) return bad(`--remove does not apply to ${rule}; use \`${rule} off\`.`);
    if (rest.length > 1) return bad(`${rule} takes on or off, nothing else.`);
    const sw = rest[0];
    // `read-only` alone means on: it is the form the feature is named for.
    // `confirm` has no such default -- "confirm" alone does not say which way.
    if (sw === undefined && rule === "confirm") return bad("confirm needs on or off.");
    if (sw !== undefined && sw !== "on" && sw !== "off") return bad(`${rule} takes on or off (found "${sw}").`);
    return { ok: true, options: { ...base, rule, on: sw !== "off" } };
  }
  if (rule === "allow" || rule === "block") {
    if (rest.length === 0 && !(rule === "allow" && remove)) return bad(`${rule} needs at least one <tool>.`);
    for (const tool of rest) {
      if (!isBareToolEntry(tool)) {
        return bad(
          `"${tool}" is not a valid tool name (letters, digits, '_', '.', ':', '-', with an optional single trailing '*').`,
        );
      }
    }
    return { ok: true, options: { ...base, rule, tools: rest, ...(remove ? { remove } : {}) } };
  }
  return bad(`unknown rule "${rule}" (expected read-only, allow, block or confirm).`);
}

/** Where one rule comes from. */
interface Origin {
  scope: ConfigScope;
  path: string;
}

/** One server's tool policy with the origin of every rule -- what `show`
 *  prints and `show --json` emits. */
export interface ServerPolicyView {
  namespace: string;
  /** False for a namespace a config file names that bundles.json does not. */
  configured: boolean;
  blockedTools: Array<Origin & { entry: string }>;
  /** One per declaring file: a tool must be on every one of them. */
  allowTools: Array<Origin & { tools: string[] }>;
  readOnly: Origin[];
  confirmDestructive: Origin[];
  confirmTools: Array<Origin & { entry: string }>;
  /** Other namespaces with the same launch identity whose policy binds this
   *  server too (spawn-gate.ts effectiveProfile). */
  alsoBoundBy: string[];
}

export interface PolicyView {
  /** Rules that apply to every server. */
  global: { confirmDestructive: Origin[]; confirmTools: Array<Origin & { entry: string }> };
  servers: ServerPolicyView[];
  /** blockedTools entries in the `<identity>#<tool>` form, which name a
   *  server by its launch rather than its namespace. */
  identityBlockedTools: Array<Origin & { entry: string }>;
}

/** Does a wire-name entry (`blockedTools`, global `confirmTools`) reach tools
 *  on `namespace`? A literal has to start with `<namespace>_`; a wildcard also
 *  counts when its prefix covers the whole `<namespace>_` head. */
function wireEntryReaches(entry: string, namespace: string): boolean {
  const head = `${namespace}_`;
  if (entry.startsWith(head)) return true;
  return entry.endsWith("*") && head.startsWith(entry.slice(0, -1)) && entry.length > 1;
}

/** Build the per-server view from the files a load read. Pure, for the tests. */
export function buildPolicyView(
  files: readonly LoadedConfigFile[],
  servers: readonly UpstreamServerConfig[],
  only?: string,
): PolicyView {
  const origin = (f: LoadedConfigFile): Origin => ({ scope: f.scope, path: f.path });
  const names = new Set(servers.map((s) => s.namespace));
  for (const f of files) for (const ns of Object.keys(f.toolPolicy ?? {})) names.add(ns);
  const identified = servers.map((s) => ({ namespace: s.namespace, identity: serverIdentity(s) }));
  const view: PolicyView = {
    global: { confirmDestructive: [], confirmTools: [] },
    servers: [],
    identityBlockedTools: [],
  };
  for (const f of files) {
    if (f.confirmDestructive) view.global.confirmDestructive.push(origin(f));
    for (const entry of f.confirmTools ?? []) view.global.confirmTools.push({ ...origin(f), entry });
    for (const entry of f.blockedTools ?? []) {
      if (entry.includes("#")) view.identityBlockedTools.push({ ...origin(f), entry });
    }
  }
  for (const namespace of [...names].sort()) {
    if (only !== undefined && namespace !== only) continue;
    const server: ServerPolicyView = {
      namespace,
      configured: servers.some((s) => s.namespace === namespace),
      blockedTools: [],
      allowTools: [],
      readOnly: [],
      confirmDestructive: [],
      confirmTools: [],
      alsoBoundBy: [],
    };
    for (const f of files) {
      for (const entry of f.blockedTools ?? []) {
        if (!entry.includes("#") && wireEntryReaches(entry, namespace)) {
          server.blockedTools.push({ ...origin(f), entry });
        }
      }
      const p = f.toolPolicy && Object.hasOwn(f.toolPolicy, namespace) ? f.toolPolicy[namespace] : undefined;
      if (!p) continue;
      if (p.allowTools) server.allowTools.push({ ...origin(f), tools: p.allowTools });
      if (p.readOnly) server.readOnly.push(origin(f));
      if (p.confirmDestructive) server.confirmDestructive.push(origin(f));
      for (const entry of p.confirmTools ?? []) server.confirmTools.push({ ...origin(f), entry });
    }
    const self = identified.find((s) => s.namespace === namespace);
    if (self) {
      for (const other of identified) {
        if (other === self || !sharedIdentity(self.identity, other.identity)) continue;
        if (files.some((f) => f.toolPolicy && Object.hasOwn(f.toolPolicy, other.namespace))) {
          server.alsoBoundBy.push(other.namespace);
        }
      }
    }
    view.servers.push(server);
  }
  return view;
}

const at = (o: Origin): string => `(${o.scope}: ${displaySafe(o.path)})`;

function renderServer(s: ServerPolicyView, global: PolicyView["global"]): string[] {
  const lines = [
    `${s.namespace}${s.configured ? "" : "  (not in bundles.json -- this policy matches no installed server)"}`,
  ];
  const before = lines.length;
  for (const b of s.blockedTools) lines.push(`  blocked tool:  ${b.entry}  ${at(b)}`);
  for (const a of s.allowTools) {
    lines.push(`  allow tools:   ${a.tools.join(", ") || "(nothing -- no tool is callable)"}  ${at(a)}`);
  }
  if (s.allowTools.length > 1) lines.push("                 a tool must be on every allow-list above");
  for (const o of s.readOnly) lines.push(`  read-only:     on  ${at(o)}`);
  for (const o of s.confirmDestructive) lines.push(`  confirm:       destructive tools  ${at(o)}`);
  for (const o of global.confirmDestructive) lines.push(`  confirm:       destructive tools, every server  ${at(o)}`);
  for (const c of s.confirmTools) lines.push(`  confirm tool:  ${c.entry}  ${at(c)}`);
  for (const c of global.confirmTools) {
    if (wireEntryReaches(c.entry, s.namespace)) lines.push(`  confirm tool:  ${c.entry}  ${at(c)}`);
  }
  for (const other of s.alsoBoundBy) {
    lines.push(`  also bound by "${other}"'s tool policy (same launch identity)`);
  }
  if (lines.length === before) lines.push("  (no tool policy -- every tool is callable)");
  return lines;
}

async function loadServers(opts: PolicyCommandOptions, home: string, cwd: string) {
  return loadLocalBundles({ home, cwd, env: opts.env ?? process.env });
}

async function runShow(
  opts: PolicyCommandOptions,
  print: (s?: string) => void,
  fail: (exitCode: number, message: string) => { exitCode: number },
): Promise<{ exitCode: number }> {
  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const [config, bundles] = await Promise.all([
    loadYawMcpConfig({ cwd, home, env, readOnly: isReadOnlyDiagnostics(env) }),
    loadServers(opts, home, cwd),
  ]);
  const servers = bundles.config?.servers ?? [];
  const view = buildPolicyView(config.loadedFiles, servers, opts.namespace);
  if (opts.namespace !== undefined && view.servers.length === 0) {
    const known = buildPolicyView(config.loadedFiles, servers).servers.map((s) => s.namespace);
    const guesses = closestNames(opts.namespace, known, 3);
    return fail(
      2,
      `yaw-mcp policy: no server named "${displaySafe(opts.namespace)}" in your bundles.json or tool policy.${guesses.length > 0 ? ` Did you mean: ${guesses.join(", ")}?` : ""} Run \`yaw-mcp list\` to see what is configured.`,
    );
  }
  if (opts.json) {
    print(
      JSON.stringify(
        {
          ok: true,
          ...view,
          policyErrors: config.policyErrors ?? [],
          warnings: config.warnings,
          files: config.loadedFiles.map((f) => ({ scope: f.scope, path: f.path })),
        },
        null,
        2,
      ),
    );
    return { exitCode: 0 };
  }
  for (const e of config.policyErrors ?? []) print(`POLICY ERROR: ${displaySafe(e.message)}`);
  const errorMessages = new Set((config.policyErrors ?? []).map((e) => e.message));
  for (const w of config.warnings) if (!errorMessages.has(w)) print(`warning: ${displaySafe(w)}`);
  if (config.loadedFiles.length === 0) {
    print("No yaw-mcp config.json is loaded, so there is no tool policy: every tool on every server is callable.");
  } else {
    print("Tool policy from:");
    for (const f of config.loadedFiles) print(`  ${f.scope}: ${displaySafe(f.path)}`);
  }
  if (view.identityBlockedTools.length > 0) {
    print("");
    print("Blocked by launch identity (whatever namespace the server is under):");
    for (const b of view.identityBlockedTools) print(`  ${displaySafe(b.entry)}  ${at(b)}`);
  }
  for (const s of view.servers) {
    print("");
    for (const line of renderServer(s, view.global)) print(line);
  }
  if (view.servers.length === 0) {
    print("");
    print("No servers are configured. Add one with `yaw-mcp add <slug>`.");
  }
  print("");
  print(
    "Rules only tighten across scopes. Annotations (readOnlyHint, destructiveHint) are the server's own and are not verified.",
  );
  return { exitCode: 0 };
}

/** The config file a `--scope` names, or the reason there is none. */
async function scopePath(
  scope: ConfigScope,
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ path: string } | { error: string }> {
  if (scope === "global") return { path: join(userConfigDir(home), CONFIG_FILENAME) };
  const dir = await findProjectConfigDir(cwd, home, env).catch(() => null);
  if (!dir) {
    return {
      error: `yaw-mcp policy: --scope ${scope} needs a project .yaw-mcp/ directory, and none was found from ${displaySafe(cwd)}. Create one (mkdir .yaw-mcp) or use --scope global.`,
    };
  }
  return { path: join(dir, scope === "local" ? LOCAL_CONFIG_FILENAME : CONFIG_FILENAME) };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Apply one `set` to a config file's text. Returns the new text, or a
 *  refusal when the file's existing shape is one an edit would have to
 *  overwrite (a `toolPolicy` that is not an object, a list that is not an
 *  array): the loader already reports those, and replacing what the user
 *  wrote there is not this command's call. Pure, for the tests. */
export function applyPolicySet(
  src: string,
  namespace: string,
  rule: PolicyRule,
  change: { on?: boolean; tools?: readonly string[]; remove?: boolean },
): { text: string } | { error: string } {
  let parsed: unknown;
  try {
    parsed = parseJsonc(src);
  } catch {
    return { error: "it is not valid JSON" };
  }
  if (!isPlainObject(parsed)) return { error: "its top level is not a JSON object" };
  const toolPolicy = parsed.toolPolicy;
  if (toolPolicy !== undefined && !isPlainObject(toolPolicy)) return { error: '"toolPolicy" is not an object' };
  const nsPolicy = toolPolicy && Object.hasOwn(toolPolicy, namespace) ? toolPolicy[namespace] : undefined;
  if (nsPolicy !== undefined && !isPlainObject(nsPolicy)) {
    return { error: `"toolPolicy.${namespace}" is not an object` };
  }
  let text = src;
  if (rule === "read-only" || rule === "confirm") {
    const key = rule === "read-only" ? "readOnly" : "confirmDestructive";
    if (change.on) {
      text = editJsoncPath(text, ["toolPolicy", namespace, key], true);
    } else if (nsPolicy && Object.hasOwn(nsPolicy, key)) {
      // Off is the key's absence: the flags OR across scopes, so `false` and
      // "not set" mean the same thing, and a leftover `false` reads as if it
      // could override another file's `true`.
      text = editJsoncPath(text, ["toolPolicy", namespace, key], undefined);
    }
    return { text };
  }
  const tools = change.tools ?? [];
  if (rule === "allow") {
    const existing = nsPolicy?.allowTools;
    if (existing !== undefined && !Array.isArray(existing)) {
      return { error: `"toolPolicy.${namespace}.allowTools" is not an array` };
    }
    const path = ["toolPolicy", namespace, "allowTools"];
    if (!change.remove) {
      for (const tool of tools) text = addJsoncArrayElement(text, path, tool);
    } else if (existing !== undefined) {
      text =
        tools.length === 0
          ? editJsoncPath(text, path, undefined)
          : removeJsoncArrayElements(text, path, (v) => typeof v === "string" && tools.includes(v));
    }
    return { text };
  }
  const existing = parsed.blockedTools;
  if (existing !== undefined && !Array.isArray(existing)) return { error: '"blockedTools" is not an array' };
  const wires = tools.map((t) => `${namespace}_${t}`);
  if (!change.remove) {
    for (const wire of wires) text = addJsoncArrayElement(text, ["blockedTools"], wire);
  } else if (existing !== undefined) {
    text = removeJsoncArrayElements(text, ["blockedTools"], (v) => typeof v === "string" && wires.includes(v));
  }
  return { text };
}

async function runSet(
  opts: PolicyCommandOptions,
  print: (s?: string) => void,
  fail: (exitCode: number, message: string) => { exitCode: number },
): Promise<{ exitCode: number }> {
  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const namespace = opts.namespace ?? "";
  const rule = opts.rule;
  if (!namespace || !rule) return fail(2, "yaw-mcp policy: set needs a <namespace> and a rule.");

  const bundles = await loadServers(opts, home, cwd);
  if (bundles.config === null && bundles.path !== null) {
    return fail(
      1,
      `yaw-mcp policy: could not load ${displaySafe(bundles.path)}, so "${displaySafe(namespace)}" cannot be looked up. Fix the file (\`yaw-mcp doctor\`), then re-run.`,
    );
  }
  const servers = bundles.config?.servers ?? [];
  if (!servers.some((s) => s.namespace === namespace)) {
    // A policy for a namespace that is not installed enforces nothing, and
    // the usual cause is a typo -- which would read as "done" and protect no
    // server. Refuse, and offer the names that exist.
    const guesses = closestNames(
      namespace,
      servers.map((s) => s.namespace),
      3,
    );
    return fail(
      2,
      `yaw-mcp policy: no server named "${displaySafe(namespace)}" in your bundles.json.${guesses.length > 0 ? ` Did you mean: ${guesses.join(", ")}?` : ""} Run \`yaw-mcp list\` to see what is configured.`,
    );
  }

  const scope = opts.scope ?? "global";
  const target = await scopePath(scope, home, cwd, env);
  if ("error" in target) return fail(2, target.error);
  const path = target.path;

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const outcome = await withFileLock(
    path,
    {},
    (lockPath) =>
      `${path} is locked by another yaw-mcp process (${lockPath}). Retry in a moment; if no yaw-mcp is running, delete that lock file.`,
    async (): Promise<{ changed: boolean } | { error: string }> => {
      // Read INSIDE the lock: the edit is made against the file as it stands
      // now, not as it stood when the command started.
      let src: string;
      let created = false;
      try {
        src = await readFile(path, "utf8");
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") return { error: `it could not be read (${code ?? (e as Error).message})` };
        src = '{\n  "version": 1\n}\n';
        created = true;
      }
      const applied = applyPolicySet(src, namespace, rule, {
        on: opts.on,
        tools: opts.tools,
        remove: opts.remove,
      });
      if ("error" in applied) return applied;
      if (applied.text === src && !created) return { changed: false };
      // Nothing to turn off in a file that does not exist: do not create one.
      if (created && applied.text === src) return { changed: false };
      await atomicWriteFile(path, applied.text);
      return { changed: true };
    },
  );
  if ("error" in outcome) {
    return fail(
      1,
      `yaw-mcp policy: ${displaySafe(path)} was not edited: ${outcome.error}. Fix the file by hand (\`yaw-mcp doctor\` reports what is wrong with it), then re-run.`,
    );
  }

  // The merged result, re-read: what is enforced is every scope's file
  // together, and that is what the user needs to see after editing one.
  const config: ResolvedConfig = await loadYawMcpConfig({ cwd, home, env, readOnly: true });
  const view = buildPolicyView(config.loadedFiles, servers, namespace);
  const server = view.servers[0];
  const notes: string[] = [];
  if (server) {
    const elsewhere = (origins: readonly Origin[]): string =>
      origins
        .filter((o) => o.path !== path)
        .map((o) => `${displaySafe(o.path)} (${o.scope})`)
        .join(", ");
    if (rule === "read-only" && !opts.on && server.readOnly.length > 0) {
      notes.push(`"${namespace}" is STILL read-only: it is also set in ${elsewhere(server.readOnly)}.`);
    }
    if (rule === "confirm" && !opts.on) {
      const still = [...server.confirmDestructive, ...view.global.confirmDestructive];
      if (still.length > 0) {
        notes.push(`"${namespace}" STILL asks before destructive tools: it is also set in ${elsewhere(still)}.`);
      }
    }
    if (rule === "allow" && !opts.remove && server.allowTools.length > 1) {
      notes.push(
        `"${namespace}" has an allow-list in more than one scope, and a tool must be on every one of them: adding it here does not allow a tool the other list leaves out.`,
      );
    }
    if (rule === "allow" && server.allowTools.some((a) => a.path === path && a.tools.length === 0)) {
      notes.push(
        `The allow-list in this file is now EMPTY, so no tool on "${namespace}" is callable. To lift the allow-list instead, run \`yaw-mcp policy set ${namespace} allow --remove\` with no tools.`,
      );
    }
  }
  if (opts.json) {
    print(
      JSON.stringify(
        { ok: true, changed: outcome.changed, path, scope, namespace, policy: server ?? null, notes },
        null,
        2,
      ),
    );
    return { exitCode: 0 };
  }
  print(
    outcome.changed
      ? `Updated ${displaySafe(path)} (${scope}).`
      : `No change: ${displaySafe(path)} (${scope}) already says that.`,
  );
  if (server) {
    print("");
    for (const line of renderServer(server, view.global)) print(line);
  }
  for (const note of notes) {
    print("");
    print(note);
  }
  for (const e of config.policyErrors ?? []) {
    print("");
    print(`POLICY ERROR: ${displaySafe(e.message)}`);
  }
  if (outcome.changed) {
    print("");
    print("Restart your MCP client: a running session keeps the policy it started with.");
  }
  return { exitCode: 0 };
}

export async function runPolicy(opts: PolicyCommandOptions): Promise<{ exitCode: number }> {
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  // The human line on stderr; under --json also one {ok:false} document on
  // stdout, the shape every other --json failure in this CLI has.
  const fail = (exitCode: number, message: string): { exitCode: number } => {
    if (opts.json) print(JSON.stringify({ ok: false, error: message, exitCode }, null, 2));
    err(`${message}\n`);
    return { exitCode };
  };
  return opts.action === "show" ? runShow(opts, print, fail) : runSet(opts, print, fail);
}
