// `yaw-mcp call <namespace> <tool> [args-json]` -- call ONE tool on ONE
// configured server and print the result.
//
// WHY IT EXISTS. Everything a user configures in bundles.json is reachable
// only by something that speaks MCP: an AI client, or the broker on its
// behalf. A git hook, a Makefile, a cron job, a shell function, an agent loop
// that is not MCP-shaped -- none of those can reach a single one of those
// servers, so the servers get configured twice (once for the model, once by
// hand for the script) or the script re-implements the API. This is the door
// for those callers: same bundles.json, same vault, same policy, one call, no
// protocol.
//
// WHAT IT IS NOT. It is not a session and it is not a shell. Nothing is loaded
// or kept: the upstream is connected, asked one question, and torn down (see
// transient-upstream.ts). Two `yaw-mcp call`s are two spawns -- for a batch,
// the broker's `mcp_connect_exec` pipeline is the right tool, and for
// something long-running an MCP client is.
//
// POLICY IS NOT OPTIONAL HERE. This entry point spawns a configured server's
// command with its resolved env, exactly as an activation does, so it clears
// the SAME gates: the server has to be enabled, allowed by the project profile
// and at or above YAW_MCP_MIN_COMPLIANCE, and the tool must not be on the
// `blockedTools` deny list, must clear the server's `toolPolicy` (allow-list,
// read-only) and, in the confirm tier, is run only after a yes typed on the
// terminal (tool-policy.ts). Skipping any of them would make every deny in the
// user's config a suggestion -- the model would be refused and a two-word
// shell command would not. The decision lives in spawn-gate.ts precisely so
// the broker and this command cannot drift apart on it.
//
// The grade that floor is measured against has TWO suppliers, and both have to
// be read here: bundles.json carries whatever the catalog claimed at add time,
// and ~/.yaw-mcp/grades.json carries the letter `yaw-mcp audit` MEASURED on
// this machine, which supersedes it. Gating on the un-overlaid server list is
// not a partial answer but an inert one -- to the gate an audited server is
// ungraded, and ungraded passes every floor. `yaw-mcp list`, `status` and the
// broker all apply the same overlay with the same precedence.
//
// STDOUT IS THE RESULT, VERBATIM. The tool's text content is written with no
// banner, no prefix and no escaping, because the caller is a script that will
// pipe it somewhere. That means a third-party server's bytes reach the
// terminal unfiltered, the same as `curl` -- diagnostics, which yaw-mcp writes
// itself, go to stderr and DO get their control bytes neutered (upstream tool
// names and upstream error text included: see every displaySafe below).
// Anything the caller needs to branch on is in the exit code, never in the
// text. The one exception to "stdout is the result" is a --json FAILURE: then
// stdout carries one {ok:false,error,exitCode} document (see fail() in
// callOnce), so a script parsing stdout never reads zero bytes as an answer.
//
// A CONSUMER THAT LEAVES EARLY IS NORMAL. `yaw-mcp call ... | head -1` closes
// stdout mid-answer. The remaining output is dropped and the exit code stands:
// a reader walking away says nothing about whether the tool answered. What
// must NOT happen is the process dying on the unhandled EPIPE, which skips
// the teardown in transient-upstream.ts and orphans the spawned child -- see
// createStreamWriter (logger.ts).
//
// Exit codes:
//   0  the tool ran and returned a result
//   1  the call did not produce one -- unknown server or tool, a bundles.json
//      that could not be loaded, the connect failed, the transport errored --
//      or the tool answered with isError
//   2  usage error, or a policy gate refused. Every gate but one answers
//      before anything is spawned; the exceptions are a `blockedTools` deny
//      (or an allow-list miss) that only shows once the server's real tool
//      list is known (a tool whose own name embeds the namespace), and the
//      tiers that read the tool's annotations (read-only, confirm). Those
//      refuse after the connect and before the tool is called

import { homedir } from "node:os";
import { loadYawMcpConfig, toProfile } from "./config-loader.js";
import { closestNames } from "./fuzzy.js";
import { type GradesCache, readGradesCache } from "./grades-cache.js";
import { loadLocalBundles } from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import { findTool, formatToolNotFound, normalizeToolName } from "./read-tool.js";
import { askYesNo, isInteractivePrompt } from "./readline-question.js";
import {
  blockedToolsSource,
  complianceRefusalReason,
  effectiveProfile,
  isToolDenied,
  policyErrorText,
  resolveMinCompliance,
  spawnGateVerdict,
} from "./spawn-gate.js";
import { confirmOffHint, confirmWhy, toolRefusalReason, toolVerdict } from "./tool-policy.js";
import { TransientConnectError, withTransientUpstream } from "./transient-upstream.js";
import { displaySafe } from "./trust-cmd.js";
import type { UpstreamConnection, UpstreamServerConfig } from "./types.js";
import { resolveTimeoutEnv, shellActivationMessage, vaultShellRemedy } from "./upstream.js";

export const CALL_USAGE = `Usage: yaw-mcp call <namespace> <tool> [<json>] [flags]

  Call ONE tool on ONE server from your bundles.json and print the result, so a
  shell script, a git hook or a non-MCP agent loop can reach your configured
  servers (and the values in your vault) without speaking MCP.

  <namespace>  A server as shown by \`yaw-mcp list\`.
  <tool>       A tool on that server, bare ("search") or namespaced
               ("gh_search"). \`yaw-mcp call <namespace> <tool>\` with a tool
               that does not exist lists the ones that do.
  <json>       The tool's arguments, as a JSON OBJECT. Defaults to {}.

  The server is spawned for this one call and torn down again -- nothing is
  loaded, and two calls are two spawns. The result goes to stdout verbatim, so
  it can be piped; everything else goes to stderr.

Flags:
  --args <json>    The arguments object, as the flag form of the positional.
  --args-stdin     Read the arguments object from stdin instead. Use this
                   rather than fighting your shell's quoting.
  --json           Print the raw MCP result envelope instead of its text
                   content -- structuredContent, isError and non-text blocks
                   included. When the call fails (any exit 1 or 2 that is
                   not the tool's own isError answer) stdout is instead one
                   {"ok":false,"error":...,"exitCode":...} document; the
                   message is also on stderr.

Exit codes:
  0  the tool ran and returned a result
  1  it could not be called (unknown server or tool, a bundles.json that
     could not be loaded, connect or transport failure), or it answered
     with an error
  2  a usage error, or your config refuses this call

  The same policy a proxied call gets applies here: a disabled server, one your
  project profile blocks and one below YAW_MCP_MIN_COMPLIANCE are refused before
  the server is spawned, and a tool on the \`blockedTools\` deny list is refused
  before it is called (also before the spawn, unless the deny only matches the
  tool's name as the server itself lists it). A server's \`toolPolicy\` applies
  too: a tool off its allow-list, or a write tool on a read-only server, is
  refused, and a tool in the confirm tier asks [y/N] on the terminal first --
  with no terminal to ask on it is refused. See \`yaw-mcp policy show\`.`;

/** Default bound on the single tools/call this command makes, under the same
 *  operator knob the proxy's calls use (MCP_CALL_TIMEOUT, the SDK's 60s). The
 *  env is read inside runCall, through the shared resolver, from `opts.env`:
 *  a bad value falls back with one warn rather than becoming a 3ms or a
 *  24-day ceiling, and an injected env decides the way CallCommandOptions.env
 *  promises it does -- a module-load read of process.env ignored it. A shell
 *  caller that needs longer raises the same env var it would raise for the
 *  broker -- one knob, not a second one that only this door reads. */
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_ENV = "MCP_CALL_TIMEOUT";

/** The connect-run-teardown seam. Defaults to the real transient helper;
 *  tests inject a fake so the suite never spawns a child. Typed as the helper's
 *  own signature so an injected one cannot skip the teardown contract. */
export type ConnectSeam = <T>(
  config: UpstreamServerConfig,
  use: (connection: UpstreamConnection) => Promise<T>,
) => Promise<T>;

export interface CallCommandOptions {
  namespace?: string;
  tool?: string;
  /** Raw JSON text for the tool's arguments. */
  argsJson?: string;
  /** Read the arguments JSON from `stdin` instead of `argsJson`. */
  argsStdin?: boolean;
  json?: boolean;
  home?: string;
  cwd?: string;
  /** Environment the command runs under. Threaded rather than defaulted inside
   *  the readers: the compliance floor and the project-trust gate both read it,
   *  and an embedded or test caller that injects an env expects THAT env to
   *  decide, not the real process's. */
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Test seam: replaces process.stdin for --args-stdin. */
  stdin?: NodeJS.ReadableStream;
  /** Test seam: replaces the transient connect. */
  connect?: ConnectSeam;
  /** The confirm tier's question (a tool that asks before it runs). `isTTY`
   *  forces whether it may be asked, `promptAnswer` is a canned answer, `io`
   *  replaces the streams it is asked on (stdin / STDERR by default). None is
   *  reachable from the command line. */
  isTTY?: boolean;
  promptAnswer?: string;
  io?: { stdin?: NodeJS.ReadableStream; stdout?: NodeJS.WritableStream };
}

export interface CallCommandResult {
  exitCode: number;
}

export function parseCallArgs(
  argv: string[],
): { ok: true; options: CallCommandOptions } | { ok: false; error: string; help?: boolean } {
  const opts: CallCommandOptions = {};
  const positional: string[] = [];
  let flagArgs: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { ok: false, error: CALL_USAGE, help: true };
    if (a === "--json") {
      opts.json = true;
      continue;
    }
    if (a === "--args-stdin") {
      opts.argsStdin = true;
      continue;
    }
    if (a === "--args") {
      const value = argv[i + 1];
      // A missing value, or one that reads as the next flag. Both mean the
      // user's arguments were never passed, and swallowing a flag as the
      // payload would send `--json` to the upstream as an argument string.
      if (value === undefined || value.startsWith("-")) {
        return { ok: false, error: `yaw-mcp call: --args needs a JSON object.\n${CALL_USAGE}` };
      }
      flagArgs = value;
      i++;
      continue;
    }
    if (a.startsWith("-")) return { ok: false, error: `yaw-mcp call: unknown flag "${a}"\n${CALL_USAGE}` };
    positional.push(a);
  }
  if (positional.length === 0) return { ok: false, error: CALL_USAGE };
  if (positional.length === 1) {
    return { ok: false, error: `yaw-mcp call: missing <tool>.\n${CALL_USAGE}` };
  }
  if (positional.length > 3) {
    return {
      ok: false,
      error: `yaw-mcp call: too many arguments -- the JSON object must be ONE argument, so quote it.\n${CALL_USAGE}`,
    };
  }
  opts.namespace = positional[0];
  opts.tool = positional[1];
  const inlineArgs = positional[2];
  // Two spellings of one argument, and no reading of "which wins" is obviously
  // right -- so neither is chosen. Silently preferring one is how a script
  // sends arguments its author cannot see in the command line.
  if (inlineArgs !== undefined && flagArgs !== undefined) {
    return {
      ok: false,
      error: `yaw-mcp call: pass the arguments either as the positional JSON or as --args, not both.\n${CALL_USAGE}`,
    };
  }
  // Same reasoning for --args-stdin: it is a THIRD spelling of the same thing.
  if (opts.argsStdin && (inlineArgs !== undefined || flagArgs !== undefined)) {
    return {
      ok: false,
      error: `yaw-mcp call: --args-stdin reads the arguments from stdin, so do not also pass them on the command line.\n${CALL_USAGE}`,
    };
  }
  const args = inlineArgs ?? flagArgs;
  if (args !== undefined) opts.argsJson = args;
  return { ok: true, options: opts };
}

/** Read all of `stream` as UTF-8. Used only for --args-stdin, where the whole
 *  payload has to be in hand before the call is built. */
async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Parse the caller's arguments text into the object MCP's `arguments` field
 *  takes. An array, a string, a number and null all parse as valid JSON and
 *  are all wrong here: handed to the upstream they come back as a schema error
 *  that names neither the flag the user typed nor the shape it wanted. */
function parseArgumentsObject(
  text: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, error: `yaw-mcp call: the arguments are not valid JSON (${(e as Error).message}).` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `yaw-mcp call: the arguments must be a JSON object like {"query":"..."}, not ${describeJson(parsed)}.`,
    };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/** English for the shape of a parsed JSON value, for the message above. `typeof`
 *  alone calls both null and an array "object", which are two of the three
 *  shapes a caller actually gets wrong. */
function describeJson(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return `a ${typeof value}`;
}

/** Render one MCP content block for a terminal. Text blocks are their text,
 *  verbatim. Everything else -- image, audio, resource_link, embedded resource
 *  -- carries no text at all, and printing nothing for one would make an answer
 *  that DID arrive look like an empty one, so it is NAMED and the reader is
 *  pointed at the flag that shows the whole envelope. */
function renderContentBlock(block: { type?: unknown; text?: unknown }): string {
  if (typeof block.text === "string") return block.text;
  const type = typeof block.type === "string" ? block.type : "unknown";
  return `[${displaySafe(type)} content -- re-run with --json to see it]`;
}

/** The --json failure document: `{ok:false,error,exitCode}`, pretty-printed
 *  like the one `add` (local-add-cmd.ts) and index.ts's argv-error tail
 *  print, so a script reads every failure of the commands that take --json
 *  the same way. `error` is the stderr line, `yaw-mcp call:` prefix included,
 *  as `add`'s is. */
function jsonFailure(error: string, exitCode: number): string {
  return JSON.stringify({ ok: false, error, exitCode }, null, 2);
}

export async function runCall(opts: CallCommandOptions): Promise<CallCommandResult> {
  // Guarded writers, not bare `stream.write`. A script consuming this command
  // is entitled to stop reading -- `yaw-mcp call ... | head -1` is the shape
  // the whole command exists for -- and the next write then emits EPIPE on
  // stdout. Unhandled, that is Node taking the process down mid-await, which
  // SKIPS transient-upstream's teardown and orphans the spawned child (and
  // exits 1, the code documented below for "the tool answered with an
  // error"). createStreamWriter drops the rest of the output instead, so the
  // teardown runs and the exit code stays the one this command computed. See
  // logger.ts for why a try/catch alone does not cover it.
  const rawOut = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  // Whether stdout has carried anything yet. Under --json a failure prints
  // ONE {ok:false} document; a rejection that escapes after the result (or a
  // failure document) is already out must not add a second.
  let stdoutUsed = false;
  const out = (s: string): void => {
    stdoutUsed = true;
    rawOut(s);
  };
  try {
    return await callOnce(opts, out, err);
  } catch (e) {
    // A bug here rather than an upstream problem (see the end of callOnce).
    // The dispatcher prints `yaw-mcp call: <message>` on stderr and exits 1;
    // under --json stdout gets the matching document first.
    if (opts.json && !stdoutUsed) {
      out(`${jsonFailure(`yaw-mcp call: ${e instanceof Error ? e.message : String(e)}`, 1)}\n`);
    }
    throw e;
  }
}

async function callOnce(
  opts: CallCommandOptions,
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<CallCommandResult> {
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => err(`${s}\n`);
  // Every failure that is not the tool's own answer: the human line on stderr
  // (unchanged with or without --json), and under --json ONE {ok:false}
  // document on stdout, which carries nothing else on these paths. `detail`
  // is stderr-only text after the line (the usage body).
  const fail = (exitCode: number, message: string, detail?: string): CallCommandResult => {
    if (opts.json) print(jsonFailure(message, exitCode));
    printErr(detail === undefined ? message : `${message}\n${detail}`);
    return { exitCode };
  };
  // Resolved per call, from the env this call was handed (see the constant's
  // note above). `opts.env` undefined means the resolver's own process.env
  // default, which is what the CLI path gets.
  const callTimeoutMs = resolveTimeoutEnv(CALL_TIMEOUT_ENV, DEFAULT_CALL_TIMEOUT_MS, opts.env);

  const namespace = opts.namespace ?? "";
  const toolArg = opts.tool ?? "";
  if (!namespace || !toolArg) {
    // Unreachable from the CLI (parseCallArgs requires both), so this only
    // catches a programmatic caller. Exit 2 matches the parse layer.
    return fail(2, "yaw-mcp call: <namespace> and <tool> are both required.", CALL_USAGE);
  }

  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;

  // ARGUMENTS FIRST, before the config is even read: a malformed JSON object
  // is the user's own typo, and finding out about it after a spawn wastes the
  // spawn and buries the message under whatever the server printed on stderr.
  let argsText = opts.argsJson ?? "";
  if (opts.argsStdin) {
    try {
      argsText = await readAll(opts.stdin ?? process.stdin);
    } catch (e) {
      return fail(2, `yaw-mcp call: could not read the arguments from stdin (${(e as Error).message}).`);
    }
  }
  const parsedArgs = parseArgumentsObject(argsText);
  if (!parsedArgs.ok) return fail(2, parsedArgs.error);

  const loaded = await loadLocalBundles({ home, cwd, env });
  // Same posture as `list` and `audit`: a malformed entry the loader skipped
  // would otherwise be reported below as a missing namespace, with nothing
  // saying why. stderr keeps stdout consumable.
  for (const w of loaded.warnings) printErr(`warning: ${w}`);
  // A bundles.json the loader settled on and could not use (unreadable, not
  // JSON, a schema it refuses): `path` names the file and `config` is null.
  // Collapsed into an empty server list, that read as `no server named "X"`
  // -- a typo, to anyone reading the message -- while the namespace may well
  // be configured. It is still exit 1 (the tool could not be called; see the
  // header), but the message names the file. No file at all (`path` null) is
  // the ordinary unknown-server case below. Same split `audit` makes.
  if (loaded.config === null && loaded.path !== null) {
    return fail(
      1,
      `yaw-mcp call: could not load ${displaySafe(loaded.path)}, so "${displaySafe(namespace)}" cannot be looked up. Fix the file (see the warning above), then re-run.`,
    );
  }
  const servers = loaded.config?.servers ?? [];
  const server = servers.find((s) => s.namespace === namespace);
  if (!server) {
    const suggestions = closestNames(
      namespace,
      servers.map((s) => s.namespace),
      3,
    );
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    return fail(
      1,
      `yaw-mcp call: no server named "${displaySafe(namespace)}" in your bundles.json.${hint} Run \`yaw-mcp list\` to see what is configured.`,
    );
  }

  // Two independent reads, issued together: neither needs the other's result.
  //
  // The allow/deny lists and the per-tool denies come from the same resolver
  // the broker uses (config.json at local > project > global). Read even when
  // no config file exists -- toProfile answers null then, and every gate below
  // treats null as "no policy configured".
  //
  // The grade cache is what `yaw-mcp audit` WRITES, and it is the only
  // supplier of a LOCALLY MEASURED compliance letter -- bundles.json can only
  // carry what the catalog claimed at add time. Without this overlay the floor
  // gate below never saw an audited grade at all, so `list` printed GRADE F
  // for a server this command then happily spawned. readGradesCache never
  // throws (a missing or garbled cache is {}); the catch is the belt to that
  // braces, and it must degrade to "use the config letter", never to
  // "ungraded" -- ungraded passes every floor.
  const [profile, grades] = await Promise.all([
    loadYawMcpConfig({ cwd, home, env }).then(toProfile),
    readGradesCache(home).catch(() => ({}) as GradesCache),
  ]);

  // Cache HIT REPLACES the config letter, the same precedence the two existing
  // readers document (local-add-cmd.ts runList and server.ts
  // hydrateComplianceGrades): the cached one was measured against the bytes on
  // this machine, the config one is a catalog claim about a version that may
  // since have moved. A miss leaves the config value standing rather than
  // blanking it. Object.hasOwn, not a bare index: NAMESPACE_RE admits
  // `constructor` and `tostring`, and an inherited Object.prototype member
  // read as a hit would hand the gate a grade of `undefined` -- which passes.
  const cached = Object.hasOwn(grades, server.namespace) ? grades[server.namespace] : undefined;
  const graded = cached ? { ...server, complianceGrade: cached.grade } : server;

  // Denies follow a server's launch identity, so they are resolved against the
  // whole configured list: `ssh2` is refused when it is `ssh` under a new name.
  const toolPolicy = effectiveProfile(profile, servers);
  const refusal = spawnGateVerdict(graded, profile, resolveMinCompliance(env), servers);
  if (refusal) {
    // The CLI's rendering of the shared verdict. The remediation is what
    // differs from the broker's wording: there is no mcp_connect_* call to
    // wait for out here, so the fix is named as the command that makes it.
    let message: string;
    switch (refusal.kind) {
      case "disabled":
        message = `yaw-mcp call: "${refusal.namespace}" is configured but disabled, so it was not started. Run \`yaw-mcp enable ${refusal.namespace}\` to turn it back on.`;
        break;
      case "policy-invalid":
        message = `yaw-mcp call: "${refusal.namespace}" was not started. ${displaySafe(policyErrorText(refusal.errors))}`;
        break;
      case "profile":
        message = `yaw-mcp call: "${refusal.namespace}" is not allowed by the project profile at ${displaySafe(refusal.profilePath ?? "your yaw-mcp config")}${refusal.identity ? ` (it launches ${displaySafe(refusal.identity)}, the same server as a "blocked" entry), so it was not started. Remove that blocked entry to allow it; listing it in \`servers\` does not.` : ", so it was not started."}`;
        break;
      case "compliance":
        // displaySafe around the whole reason, not around the grade: the
        // grade is embedded by complianceRefusalReason (spawn-gate.ts) and
        // bundles.json's `complianceGrade` is only trimmed and upper-cased at
        // load, never checked against A-F -- so an unrecognized one is echoed
        // back verbatim. Quoting the sentence is the only lever this caller
        // has, and it fires only when a control byte is actually present.
        message = `yaw-mcp call: refusing to start "${refusal.namespace}": ${displaySafe(
          complianceRefusalReason(refusal.grade, refusal.min),
        )}. Unset YAW_MCP_MIN_COMPLIANCE (or lower it) to override.`;
        break;
    }
    return fail(2, message);
  }

  // The deny list, checked BEFORE the spawn. The wire name is
  // `<namespace>_<tool>` and both halves are arguments, so nothing has to run
  // for this answer -- and a denied tool must not cost a spawn.
  //
  // The connect has not fetched the server's tool list yet, so an argument
  // that starts with `<namespace>_` has two readings: the prefix stripped
  // (`gh_search` meaning `search`, wire `gh_search`) or the server's own name
  // (puppeteer's `puppeteer_navigate`, wire `puppeteer_puppeteer_navigate`,
  // #232). Both are checked and either deny refuses, so neither retyping the
  // argument nor a server whose own names embed its namespace gets a denied
  // tool a spawn. The post-connect check below runs against the REAL list.
  const strippedName = normalizeToolName(namespace, toolArg);
  const strippedWire = `${namespace}_${strippedName}`;
  const ownNameWire = `${namespace}_${toolArg}`;
  const deniedSource = () => displaySafe(blockedToolsSource(profile));
  if (isToolDenied(strippedWire, toolPolicy?.blockedTools)) {
    return fail(
      2,
      `yaw-mcp call: tool "${displaySafe(strippedWire)}" is blocked by the "blockedTools" list in ${deniedSource()}. Nothing was started.`,
    );
  }
  if (ownNameWire !== strippedWire && isToolDenied(ownNameWire, toolPolicy?.blockedTools)) {
    // Only the OTHER reading matched: say which, because "gh_gh_status is
    // blocked" names a tool the user never typed and that may not exist.
    // Still a refusal -- the reading cannot be ruled out before the spawn.
    return fail(
      2,
      `yaw-mcp call: "${displaySafe(toolArg)}" was also read as ${displaySafe(namespace)}'s own tool name "${displaySafe(
        toolArg,
      )}", served as "${displaySafe(ownNameWire)}", which is blocked by the "blockedTools" list in ${deniedSource()}. Both readings are checked before the server's tool list is known. Nothing was started. If you meant the tool "${displaySafe(
        strippedName,
      )}" (served as "${displaySafe(strippedWire)}"), pass the bare name: yaw-mcp call ${displaySafe(namespace)} ${displaySafe(strippedName)}`,
    );
  }

  // The allow-list, also before the spawn, on the same two readings. It holds
  // BARE tool names, so it is the one other tier that needs no tool list --
  // but only when NEITHER reading is on it: if one is, the real list decides
  // which the argument meant, and the post-connect check below is the
  // authority. Read-only and the confirm tier need the tool's annotations and
  // are always decided there.
  const bareReadings = [...new Set([strippedName, toolArg])];
  if (bareReadings.every((n) => toolVerdict(toolPolicy, namespace, n, "unknown").kind === "not-allowed")) {
    return fail(
      2,
      `yaw-mcp call: ${displaySafe(toolRefusalReason(profile, namespace, strippedName, { kind: "not-allowed" }))} Nothing was started.`,
    );
  }

  const connect: ConnectSeam = opts.connect ?? ((config, use) => withTransientUpstream(config, use));

  // `graded`, not `server`: the config that CLEARED the gate is the config
  // that gets spawned. They differ only in the compliance letter, but handing
  // the spawn the un-overlaid object is how a later reader picks up the one
  // the gate deliberately did not use.
  try {
    return await connect(graded, async (connection) => {
      // Re-normalize against the REAL tool list so an exact match beats
      // prefix-stripping: a server can expose a tool whose own name starts
      // with the namespace (`gh` + `gh_status`), and blindly stripping would
      // call a `status` that does not exist.
      const toolName = normalizeToolName(namespace, toolArg, connection.tools);
      const tool = findTool(connection.tools, toolName);
      if (!tool) {
        // displaySafe: every tool name in this sentence came off the UPSTREAM's
        // own tools/list, so without it a third-party server picks the bytes
        // that reach the terminal -- an erase-line escape in a tool name
        // rewrites the diagnostic yaw-mcp had just drawn. The header two
        // screens up promises the opposite for everything on stderr.
        return fail(1, `yaw-mcp call: ${displaySafe(formatToolNotFound(graded, toolName, connection.tools))}`);
      }
      // The deny, again, against the name that was actually resolved. The
      // pre-spawn check above cannot see the tool list, so this is the one
      // that is authoritative; the resolved name is always one of the two
      // readings checked there, which makes this the backstop.
      if (isToolDenied(tool.namespacedName, toolPolicy?.blockedTools)) {
        // Upstream-sourced too: `namespacedName` is `<namespace>_<the name the
        // server advertised>`, and a wildcard deny matches one carrying
        // control bytes even though a literal entry could not (TOOL_ENTRY_RE
        // in config-loader.ts refuses those).
        return fail(
          2,
          `yaw-mcp call: tool "${displaySafe(tool.namespacedName)}" is blocked by the "blockedTools" list in ${displaySafe(
            blockedToolsSource(profile),
          )}.`,
        );
      }
      // The other tiers, against the LIVE definition: the allow-list by the
      // tool's real name, read-only and the confirm tier by the annotations
      // the server just sent. Same decision as the broker's call gate
      // (tool-policy.ts); what differs is how the confirm tier asks.
      const verdict = toolVerdict(toolPolicy, namespace, tool.name, tool.annotations);
      if (verdict.kind === "not-allowed" || verdict.kind === "read-only") {
        return fail(2, `yaw-mcp call: ${displaySafe(toolRefusalReason(profile, namespace, tool.name, verdict))}`);
      }
      if (verdict.kind === "confirm") {
        // Asked on the terminal, question on STDERR: stdout is the result and
        // may be a pipe. No flag answers for the user -- a `--yes` would be
        // typed by exactly the script or agent this tier exists to stop -- so
        // with no terminal (or with stdin carrying the arguments) the call is
        // refused, naming the setting that turns the question off.
        const io = { stdin: opts.io?.stdin ?? process.stdin, stdout: opts.io?.stdout ?? process.stderr };
        const wire = displaySafe(tool.namespacedName);
        const canAsk =
          !opts.argsStdin && isInteractivePrompt({ isTTY: opts.isTTY, promptAnswer: opts.promptAnswer, io });
        if (!canAsk) {
          return fail(
            2,
            `yaw-mcp call: tool "${wire}" requires confirmation (${confirmWhy(verdict.why)}) and there is no terminal to ask on${opts.argsStdin ? " (stdin is carrying the arguments)" : ""}, so it was not called. ${displaySafe(confirmOffHint(profile, namespace, tool.name, verdict.why))}`,
          );
        }
        const shown = JSON.stringify(parsedArgs.value);
        const preview = displaySafe(shown.length > 300 ? `${shown.slice(0, 300)}... (truncated)` : shown);
        const answer = await askYesNo(
          { promptAnswer: opts.promptAnswer, io },
          `Run ${wire} on "${displaySafe(namespace)}"? yaw-mcp asks first because ${confirmWhy(verdict.why)}.\n  arguments: ${preview}\nRun it? [y/N] `,
        );
        if (answer !== "y" && answer !== "yes") {
          return fail(2, `yaw-mcp call: tool "${wire}" was not confirmed, so it was not called.`);
        }
      }

      let result: { content?: unknown; isError?: unknown; structuredContent?: unknown };
      try {
        result = (await connection.client.callTool(
          { name: tool.name, arguments: parsedArgs.value },
          // Second slot is the RESULT SCHEMA, not the options: passing options
          // there would silently replace CallToolResultSchema and take the
          // SDK's structured-output validation with it. Same shape as the
          // proxy's own call (proxy.ts routeToolCall).
          undefined,
          { timeout: callTimeoutMs },
        )) as { content?: unknown; isError?: unknown; structuredContent?: unknown };
      } catch (e) {
        // A transport-level failure: a timeout, a JSON-RPC error, a child that
        // died mid-call. Distinct from an `isError` RESULT, which is the
        // server answering.
        // Both halves are the upstream's: the name it advertised, and the
        // JSON-RPC error text it chose.
        return fail(
          1,
          `yaw-mcp call: ${displaySafe(tool.namespacedName)} failed: ${displaySafe((e as Error).message)}`,
        );
      }

      if (opts.json) {
        // The raw envelope, success and isError alike: an isError answer is
        // the server's own reply, not one of the failures fail() documents,
        // so it gets no {ok:false} document beside it.
        print(JSON.stringify(result));
      } else {
        const blocks = Array.isArray(result.content) ? result.content : [];
        for (const block of blocks) {
          print(renderContentBlock((block ?? {}) as { type?: unknown; text?: unknown }));
        }
        // A server that answers ONLY in `structuredContent` (an output schema
        // and no text mirror) printed nothing here and exited 0, which reads as
        // "the tool returned nothing". The answer DID arrive; say where it is.
        // Stderr, so a script's stdout stays what the tool said -- which is
        // nothing -- and the hint never lands in a pipe.
        if (blocks.length === 0 && result.structuredContent !== undefined) {
          printErr("[structured result only -- re-run with --json to see it]");
        }
      }
      // An `isError` result is a real answer -- the body is printed either way,
      // because the text IS the error message and a caller that only got a
      // non-zero code would have nothing to act on -- but a script has to be
      // able to tell it from success without parsing, so the code carries it.
      return { exitCode: result.isError === true ? 1 : 0 };
    });
  } catch (e) {
    if (e instanceof TransientConnectError) {
      // The widest upstream-text surface in the file: connectToUpstream puts
      // the child's own stderr TAIL into the ActivationError message, so any
      // server that fails to boot gets to write bytes onto this line. The
      // namespace is quoted too, for the same reason it is at the unknown-
      // server branch above -- it is an argument this process was handed.
      //
      // shellActivationMessage, not e.message: an ActivationError that carries
      // a config pointer ends "then activate it again", which is the wording
      // for an MCP session. There is nothing to activate from a shell, so the
      // helper swaps in "then run the command again."; any other cause (a
      // locked vault, a pointer-less failure) comes back as its own message.
      //
      // A vault failure gets the shell's fix appended (vaultShellRemedy): the
      // broker answers a locked vault with an in-session prompt, and there is
      // none here -- a fresh shell unlocks through `yaw-mcp secrets unlock`
      // (remembered by this device) or the env var.
      const remedy = vaultShellRemedy(e.cause);
      return fail(
        1,
        `yaw-mcp call: Could not connect to "${displaySafe(namespace)}": ${displaySafe(shellActivationMessage(e.cause))}${remedy ? `. ${remedy}.` : ""}`,
      );
    }
    // Anything else escaping the body is a bug here rather than an upstream
    // problem, and reporting it as "could not connect" would send the user to
    // check a server that started perfectly well. runCall writes the --json
    // document for it on the way out.
    throw e;
  }
}
