// `yaw-mcp trust` -- approve a project-local .yaw-mcp/bundles.json.
//
// The consent half of the gate in local-bundles.ts. yaw-mcp itself runs as
// an MCP *stdio* server with no TTY, so it can never ask "do you trust this
// repo?" at load time -- it can only consult a store. This command is where
// the asking happens, because the CLI DOES have a TTY.
//
// The central rule of this file: the user must SEE THE ARGV before they
// approve it. A consent prompt that only shows a path teaches the user to
// hit `y`, which is worse than no prompt at all -- so the grant path always
// renders every command + args (and env / header KEY NAMES, never values) that the
// file would spawn, derived through the SAME parse + validation the loader
// uses, and only then asks.
//
//   yaw-mcp trust                approve the project found from cwd
//   yaw-mcp trust --list         show approved projects (+ stale ones)
//   yaw-mcp trust --revoke [p]   withdraw approval
//   yaw-mcp trust tools [ns]     show upstream tool surfaces that changed
//   yaw-mcp trust tools --accept <ns>|--all   re-pin them (tool-pins.ts)
//
// Exit codes: 0 success, 1 refused / aborted / nothing to approve,
// 2 argv error (matching the sibling subcommands), 130 Ctrl+C at any of the
// three prompts (128 + SIGINT, as every `secrets` prompt exits): at the
// approval prompt nothing is approved; at the "Build it now?" prompt and at a
// repo's script-consent "Proceed?" prompt the approval is already RECORDED
// and the message names `yaw-mcp sidecars install` to build later.
// A grant can also exit 1 with the approval RECORDED: the file pins a git
// server that has no build on this machine and either nobody was asked
// (--yes, which a run with no TTY requires -- without it such a run is
// refused before anything is recorded) or the build that was started did
// not finish -- it failed, or the repo's script consent was declined (offerGitBuild).
// Declining the "Build it now?" prompt (n, or ^D) exits 0.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { withoutControls } from "./ascii.js";
import type { FileLockOptions } from "./file-lock.js";
import { scriptConsentConfirm } from "./git-consent-prompt.js";
import {
  buildPinnedGitEntries,
  type GitBuildContext,
  gitEntryBuilt,
  hasRepoConsent,
  parseGitSpec,
  recordGitPin,
} from "./git-source.js";
import { localBundlesPath, NAMESPACE_RE, previewEffectiveBundles, probeProjectTrust } from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import { isRegistrySpec, launcherBasename, specConstraint } from "./oam-spawn.js";
import { CONFIG_DIRNAME, findProjectConfigDir, untrustedProjectDirReason } from "./paths.js";
import {
  askYesNo,
  isInteractivePrompt,
  QUESTION_CANCELLED,
  QUESTION_EOF,
  type QuestionCancelled,
  type QuestionEof,
} from "./readline-question.js";
import {
  acceptExpectKey,
  acceptToolPins,
  formatDiffCounts,
  isToolPinningEnabled,
  listToolDrift,
  readToolPins,
  TOOL_PINS_ENV,
  toolPinsPath,
} from "./tool-pins.js";
import {
  grantTrust,
  hashTrustContent,
  isTrustBypassEnabled,
  readTrustStore,
  revokeTrust,
  TRUST_BYPASS_ENV,
  TrustStoreUnreadableError,
  trustedRecords,
  trustStorePath,
} from "./trust.js";
// One prompt reader shared with `secrets` -- see readTrustAnswer at the bottom
// of this file for why. A leaf module, so sharing it does not pull the
// secret-vault graph into a command that never opens the vault.
import { ANSWER_EOF, DISPLAY_CONTROL_SOURCE, readAnswerFromTTY } from "./tty-reader.js";
import { isRemoteEntry, type UpstreamServerConfig } from "./types.js";

export const TRUST_USAGE = `Usage: yaw-mcp trust [--yes]
       yaw-mcp trust --list [--json]
       yaw-mcp trust --revoke [<path>] [--json]
       yaw-mcp trust tools [<namespace>] [--json]
       yaw-mcp trust tools --accept <namespace>|--all [--json]

  Approve the project-local .yaw-mcp/bundles.json found by walking up from
  the current directory, so yaw-mcp will load it.

  A project bundles.json is normally committed to the repo, and every server
  in it is a command yaw-mcp SPAWNS AS YOU at startup. yaw-mcp therefore
  ignores an unapproved one (your user-global ~/.yaw-mcp/bundles.json still
  loads) until you approve it here. Approval is pinned to the file's exact
  contents: if the file changes, it needs approving again. The pin does NOT
  cover the code those commands run -- a script in the repo or an
  unversioned package can change without any edit to bundles.json.

  Your own ~/.yaw-mcp/bundles.json is never gated by this command.

  A project file that says "extends": "user" is layered over your own file
  instead of replacing it. The review then shows the merged set: each row is
  marked [project] or [user], and every server of yours the file replaces or
  removes ("disabled": true) is named. Only the [project] rows are approved.

  When the approved file pins a git server that is not built on this
  machine, a terminal run offers to build it. With --yes (which a run with
  no TTY requires), the approval is recorded, the build command is printed,
  and the exit code is 1 (approved, but not runnable yet). A build that is
  started and does not finish exits 1 too; declining the offer exits 0.
  Ctrl+C at any prompt exits 130. At the approval prompt nothing is
  approved; at the build offer or a repo's script consent the approval is
  kept and nothing more is built (build later with yaw-mcp sidecars install).

  --yes, -y         Skip the confirmation prompt. Required when stdin or
                    stdout is not a TTY (there is nothing to ask on).
  --list            List approved project files. Any whose contents changed
                    since approval are flagged \`stale (content changed)\`.
  --revoke [<path>] Withdraw approval for <path>, or for the project found
                    from the current directory when <path> is omitted.
  --json            Machine-readable output for --list and --revoke: one
                    compact JSON document on stdout, as \`secrets --json\`.

  ${TRUST_BYPASS_ENV}=1 (or =true) in the environment skips the check entirely
  (CI/automation only -- it lets any repo you run inside spawn commands
  as you).

  trust tools -- upstream tool surfaces

  The approval above pins a FILE. \`trust tools\` covers what the servers in
  it then tell the model: the first time yaw-mcp loads a server it records a
  hash of every tool it serves (name, description, input schema and
  annotations; not title, output schema or _meta), silently. When a later
  session sees a different set, the server is flagged -- in
  mcp_connect_discover, once in the reply that loads it, and in
  \`yaw-mcp doctor\` / \`status\` -- and stays flagged until it is accepted here
  or goes back to what was pinned. It is a warning only: nothing is blocked,
  and the changed tools stay callable.

  tools [<namespace>]   Show the tools added (+), removed (-) and changed (~)
                        since the pin, for one server or for all of them.
  --accept <namespace>  Re-pin that server to the surface last seen. The flag
                        is the consent: there is no prompt, so it works
                        without a TTY.
  --accept --all        Re-pin every server with a pending change.
  --json                One compact JSON document on stdout.

  ${TOOL_PINS_ENV}=0 (or =false) turns the recording and the warnings off.`;

export interface TrustCommandOptions {
  /** Defaults to "grant". */
  mode?: "grant" | "list" | "revoke" | "tools";
  /** `trust tools <namespace>`: show that server only. */
  namespace?: string;
  /** `trust tools --accept <namespace>`: re-pin that server. */
  accept?: string;
  /** `trust tools --accept --all`: re-pin every server with a pending change. */
  all?: boolean;
  /** Test hook: lock timing for the `trust tools --accept` write. */
  toolPinsLock?: FileLockOptions;
  /** --revoke target; defaults to the project found from cwd. */
  path?: string;
  yes?: boolean;
  json?: boolean;
  home?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Test hook: override the TTY verdict instead of reading process.std*. */
  isTTY?: boolean;
  /** Test hook: answer the confirmation without a real TTY read. */
  promptAnswer?: string;
  /** Test hook: fixed clock for the grantedAt stamp. */
  now?: () => number;
  /** Test hook: replaces process.stdin/stdout for the interactive prompt. */
  io?: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream };
  /** Test hook: the package-manager runner for the git build offered after a grant. */
  runPm?: GitBuildContext["runPm"];
}

export interface TrustCommandResult {
  exitCode: number;
}

export function parseTrustArgs(
  argv: string[],
): { ok: true; options: TrustCommandOptions } | { ok: false; error: string; help?: boolean } {
  // `tools` is a sub-verb, recognized ONLY as the first token. Anywhere else a
  // bare word is still the stray path the checks below reject, so nothing
  // about `trust`, `trust --list` or `trust --revoke <path>` moves -- a path
  // literally named "tools" is revoked as `trust --revoke tools`, where the
  // word is not first.
  if (argv[0] === "tools") return parseTrustToolsArgs(argv.slice(1));
  const opts: TrustCommandOptions = {};
  const positional: string[] = [];
  for (const a of argv) {
    if (a === "-h" || a === "--help") return { ok: false, error: TRUST_USAGE, help: true };
    // Real flags, of the sub-verb only: named as misplaced rather than as
    // unknown, since `trust --accept gh` is one word short of working.
    if (a === "--accept" || a === "--all") {
      return {
        ok: false,
        error: `yaw-mcp trust: ${a} belongs to \`trust tools\` (yaw-mcp trust tools --accept <namespace>|--all)\n\n${TRUST_USAGE}`,
      };
    }
    if (a === "--json") {
      opts.json = true;
      continue;
    }
    if (a === "--yes" || a === "-y") {
      opts.yes = true;
      continue;
    }
    if (a === "--list") {
      if (opts.mode && opts.mode !== "list") {
        return { ok: false, error: `yaw-mcp trust: --list and --revoke are mutually exclusive\n\n${TRUST_USAGE}` };
      }
      opts.mode = "list";
      continue;
    }
    if (a === "--revoke") {
      if (opts.mode && opts.mode !== "revoke") {
        return { ok: false, error: `yaw-mcp trust: --list and --revoke are mutually exclusive\n\n${TRUST_USAGE}` };
      }
      opts.mode = "revoke";
      continue;
    }
    if (a.startsWith("-")) {
      return { ok: false, error: `yaw-mcp trust: unknown flag "${a}"\n\n${TRUST_USAGE}` };
    }
    positional.push(a);
  }
  if (positional.length > 1) {
    return { ok: false, error: `yaw-mcp trust: expected at most one path\n\n${TRUST_USAGE}` };
  }
  if (positional.length === 1) {
    // An EMPTY operand is an argv error, not a path. `yaw-mcp trust --revoke
    // "$REPO"` with $REPO unset expands to one empty argument, which used to
    // parse as a path, fail the truthiness test in runTrustRevoke, and silently
    // revoke the project found from CWD instead -- a different file than the
    // command names, reported as a success.
    if (positional[0].length === 0) {
      return { ok: false, error: `yaw-mcp trust: empty path argument\n\n${TRUST_USAGE}` };
    }
    // A bare path only means something for --revoke. Grant deliberately has
    // no path argument: you approve the project you are standing in, after
    // reading its commands -- not one named from memory.
    if (opts.mode !== "revoke") {
      return {
        ok: false,
        error: `yaw-mcp trust: unexpected argument "${positional[0]}" (a path is only accepted with --revoke)\n\n${TRUST_USAGE}`,
      };
    }
    opts.path = positional[0];
  }
  opts.mode = opts.mode ?? "grant";
  // Cross-action flags are REFUSED, not silently dropped (the discipline
  // secrets-cmd already applies to --value/--stdin/--secret/--server).
  // runTrustGrant never reads opts.json and runTrustList/Revoke never read
  // opts.yes, so `trust --yes --json` used to promise machine-readable output
  // and print prose at a script that was parsing it.
  if (opts.json && opts.mode === "grant") {
    return { ok: false, error: `yaw-mcp trust: --json applies to --list and --revoke only\n\n${TRUST_USAGE}` };
  }
  if (opts.yes && opts.mode !== "grant") {
    return {
      ok: false,
      error: `yaw-mcp trust: --yes applies to the approval prompt only, not --${opts.mode}\n\n${TRUST_USAGE}`,
    };
  }
  return { ok: true, options: opts };
}

/** `trust tools ...` -- everything after the sub-verb. Cross-action flags are
 *  refused rather than dropped, as in parseTrustArgs. */
function parseTrustToolsArgs(
  argv: string[],
): { ok: true; options: TrustCommandOptions } | { ok: false; error: string; help?: boolean } {
  const fail = (msg: string): { ok: false; error: string } => ({
    ok: false,
    error: `yaw-mcp trust tools: ${msg}\n\n${TRUST_USAGE}`,
  });
  const opts: TrustCommandOptions = { mode: "tools" };
  const positional: string[] = [];
  let acceptSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") return { ok: false, error: TRUST_USAGE, help: true };
    if (a === "--json") {
      opts.json = true;
      continue;
    }
    if (a === "--all") {
      opts.all = true;
      continue;
    }
    if (a === "--accept") {
      if (acceptSeen) return fail("--accept given more than once");
      acceptSeen = true;
      // Takes the next token as its namespace unless that token is a flag
      // (`--accept --all`, `--accept --json`). An EMPTY value is refused here,
      // not read as "no namespace": `--accept "$NS"` with $NS unset must not
      // quietly turn into something else.
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        if (next.length === 0) return fail("empty namespace argument");
        opts.accept = next;
        i += 1;
      }
      continue;
    }
    if (a === "--yes" || a === "-y" || a === "--list" || a === "--revoke") {
      return fail(`${a} does not apply to \`trust tools\``);
    }
    if (a.startsWith("-")) return fail(`unknown flag "${a}"`);
    positional.push(a);
  }
  if (acceptSeen) {
    if (positional.length > 0) {
      return fail(`unexpected argument ${displayArg(positional[0])} (--accept takes one namespace)`);
    }
    if (opts.all && opts.accept !== undefined) return fail("--accept takes a namespace or --all, not both");
    if (!opts.all && opts.accept === undefined) return fail("--accept needs a namespace, or --all");
  } else {
    if (opts.all) return fail("--all applies to --accept only (a bare `trust tools` already shows every server)");
    if (positional.length > 1) return fail("expected at most one namespace");
    if (positional.length === 1) {
      if (positional[0].length === 0) return fail("empty namespace argument");
      opts.namespace = positional[0];
    }
  }
  // Validated against the same rule bundles.json entries are, so a typo'd or
  // hostile operand is an argv error (exit 2) and never reaches the output.
  const named = opts.accept ?? opts.namespace;
  if (named !== undefined && !NAMESPACE_RE.test(named)) {
    return fail(`${displayArg(named)} is not a valid namespace`);
  }
  return { ok: true, options: opts };
}

export async function runTrust(opts: TrustCommandOptions = {}): Promise<TrustCommandResult> {
  const mode = opts.mode ?? "grant";
  if (mode === "tools") return runTrustTools(opts);
  if (mode === "list") return runTrustList(opts);
  if (mode === "revoke") return runTrustRevoke(opts);
  return runTrustGrant(opts);
}

/** Why the walk from `cwd` found no usable `.yaw-mcp/`. findProjectConfigDir
 *  answers null both when there is none and when the ownership gate SKIPPED
 *  one outside $HOME; a second walk on this failure path only, with the
 *  `skipped` out-param, tells them apart so neither reads as the other. The
 *  reason comes from untrustedProjectDirReason, which names the env opt-in
 *  only where the gate reads it (no geteuid, i.e. win32). */
async function describeNoProjectDir(cwd: string, home: string, env: NodeJS.ProcessEnv): Promise<string> {
  const skipped: { first: string | null } = { first: null };
  await findProjectConfigDir(cwd, home, env, skipped).catch(() => null);
  if (skipped.first === null) return `no .yaw-mcp/ directory was found by walking up from ${displaySafe(cwd)}`;
  return `the .yaw-mcp/ at ${displaySafe(skipped.first)} is outside your home directory and was SKIPPED because ${untrustedProjectDirReason()}`;
}

// --- grant ------------------------------------------------------------------

async function runTrustGrant(opts: TrustCommandOptions): Promise<TrustCommandResult> {
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => err(`${s}\n`);

  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;

  const probe = await probeProjectTrust({ cwd, home, env });

  if (probe.status === "none") {
    // A flat "no .yaw-mcp/ directory found" is a LIE in the case the user is
    // most likely to hit it: findProjectConfigDir REJECTS a `.yaw-mcp/` outside
    // $HOME whose ownership it cannot verify -- the default for every win32
    // checkout on a second drive -- and reports that exactly like a tree with
    // no `.yaw-mcp/` in it at all. Naming the skip is the difference between
    // "there is nothing here" and "I am looking straight at one".
    printErr(
      probe.path === null
        ? `yaw-mcp trust: ${await describeNoProjectDir(cwd, home, env)}, so there is no project bundles.json to approve. Your user-global ~/.yaw-mcp/bundles.json is always loaded.`
        : `yaw-mcp trust: no project bundles.json at ${displaySafe(probe.path)}. Nothing to approve.`,
    );
    return { exitCode: 1 };
  }
  if (probe.status === "unreadable") {
    // probe.error is Node's errno message, which embeds the path a second
    // time -- raw. Escaping only the path we print ourselves would still hand
    // a hostile directory name's control bytes to the terminal.
    printErr(
      `yaw-mcp trust: cannot read ${displaySafe(probe.path ?? "")} (${displaySafe(probe.error ?? "")}). Fix the permissions, then re-run.`,
    );
    return { exitCode: 1 };
  }

  const path = probe.path as string;
  const raw = probe.raw as Buffer;

  if (probe.status === "trusted") {
    print(`Already approved: ${displaySafe(path)}`);
    print(`  contents unchanged since approval (sha256 ${probe.sha256}) -- nothing to do.`);
    return { exitCode: 0 };
  }

  // A store this build must not write over is refused HERE, next to the
  // already-approved short-circuit, rather than after the review. grantTrust
  // throws for the "io" and "schema" kinds no matter what the user answers, so
  // rendering every argv line and asking them to confirm only collects a
  // decision we are about to discard -- and it teaches them the prompt is
  // theatre. The "parse" kind is deliberately NOT short-circuited: grantTrust
  // rebuilds over an unparseable store, so that grant can still succeed and
  // the review is still the thing being approved. probe.status collapses all
  // three into "store-unreadable", so the kind has to come from the store.
  if (probe.status === "store-unreadable") {
    // The store's second read on this grant (the probe read it to classify;
    // grantTrust, which runs only after the prompt is answered, reads it twice
    // more -- once to refuse an unusable store, once more just before it
    // merges and writes). Re-read
    // rather than carried from the probe because the probe hands back only
    // the collapsed status, not the kind -- and the kind is what decides
    // between refusing here and letting a "parse" store be rebuilt. Quiet,
    // like grantTrust's two reads below: the probe's read already logged the
    // failure once, and this command reports it in its own words.
    const store = await readTrustStore(home, undefined, { quiet: true, quietEntries: true });
    if (store.malformedKind === "io" || store.malformedKind === "schema") {
      printStoreRefusal(printErr, {
        storePath: probe.storePath,
        reason: store.malformedReason ?? `could not use ${probe.storePath}`,
        code: store.errorCode,
        kind: store.malformedKind,
      });
      return { exitCode: 1 };
    }
  }

  // Refuse to approve a file we cannot show the user. Trusting an
  // unparseable file is the worst of both worlds: it spawns nothing, but it
  // DOES commit the loader to the project location and shadow the
  // user-global file (see loadLocalBundles), so it silently deletes the
  // user's real server list.
  //
  // The EFFECTIVE set: for a file that says `"extends": "user"` this is the
  // loader's own merge with the user-global file, so the review shows what
  // would load -- including which of the user's servers it replaces or drops.
  const preview = await previewEffectiveBundles(path, raw, home);
  if (!preview.ok) {
    printErr(`yaw-mcp trust: ${displaySafe(path)} is not a usable bundles.json, so there is nothing to review:`);
    for (const w of preview.warnings) printErr(`  ! ${displaySafe(w)}`);
    printErr("Fix the file, then re-run `yaw-mcp trust`.");
    return { exitCode: 1 };
  }

  // The COUNT belongs in the header, not just implicitly in the list below.
  // The list is unbounded -- a repo can commit 2,000 valid entries -- and at
  // the [y/N] prompt the viewport holds only the last screenful, so an entry
  // near the top is off-screen with nothing on the visible page hinting that
  // there was more to read. Same defence as the control-byte neutering
  // further down: whatever the user is attesting to has to be legible AT the
  // decision point.
  //
  // Under `extends` it counts the PROJECT's rows only: those are what this
  // approval covers. Inherited rows are the user's own file, never pinned.
  const own = preview.projectServers;
  const serverCount = own.length;
  const inherited = preview.extends ? preview.servers.filter((s) => preview.sources?.[s.namespace] === "user") : [];
  const replacedByNs = new Map(preview.overridden.map((u) => [u.namespace, u]));
  const removedByNs = new Map(preview.tombstoned.map((u) => [u.namespace, u]));
  print("");
  print(`  Project file: ${displaySafe(path)}`);
  print(`  SHA-256:      ${probe.sha256}`);
  print(
    `  Status:       ${probe.status === "changed" ? "CHANGED since you approved it" : probe.status === "store-unreadable" ? `trust store unreadable (${displaySafe(probe.storePath)})` : "never approved"}`,
  );
  if (preview.extends) {
    print(`  Extends:      user (merged with your ${displaySafe(preview.userPath ?? "")})`);
    print(`  Servers:      ${serverCount} in this file, plus ${inherited.length} inherited from your own file`);
  } else {
    print(`  Servers:      ${serverCount}`);
  }
  if (probe.bypassed) {
    // The user reviewing argv deserves to know the gate they are feeding is
    // currently switched off -- what they approve here only starts to matter
    // once the escape hatch is unset.
    print(
      `  ! ${TRUST_BYPASS_ENV} is set: this file (like every project bundles.json) loads WITHOUT approval right now. This approval takes effect once it is unset.`,
    );
  }
  print("");
  if (serverCount === 0 && preview.extends) {
    print("  This file defines no servers of its own, so approving it adds nothing;");
    print("  your user-global servers keep loading.");
  } else if (serverCount === 0) {
    print("  This file defines no servers, so approving it spawns nothing. It");
    print("  WILL still take precedence over your user-global bundles.json,");
    print("  which means yaw-mcp would load no servers at all in this project.");
  } else {
    print("  Approving this file lets yaw-mcp SPAWN the following as you, every");
    print("  time an MCP client starts in this project:");
    print("");
    let n = 0;
    for (const s of own) {
      n += 1;
      // The tag says which file the row is from; a row that takes over one of
      // the user's own servers says so, with the launch it displaces.
      const replaced = replacedByNs.get(s.namespace);
      const tag = !preview.extends
        ? ""
        : replaced
          ? `  [project] REPLACES your user-global "${s.namespace}" (was: ${renderLaunch(replaced, home)})`
          : "  [project]";
      print(`    ${n}. ${s.namespace}${s.isActive ? "" : "  (inactive)"}${tag}`);
      const launch = renderLaunch(s, home);
      print(`       ${launch}`);
      const envKeys = Object.keys(s.env ?? {});
      // Names only, never values -- bundles.json env can hold secrets, and
      // this output is meant to be pasted into a support thread.
      if (envKeys.length > 0) print(`       env: ${envKeys.map(displayArg).join(", ")}`);
      // Same rule for a remote entry's headers, and the same reason: approving
      // this file authorizes yaw-mcp to send a vault secret to whatever URL it
      // names, while renderLaunch shows a remote as a bare `HTTP <url>`. The
      // approval has to be informed. Not a refusal, because a project file
      // could already reach a secret through a local command's argv -- this is
      // not a new exfiltration class, just one the preview was silent about.
      const headerKeys = Object.keys(s.headers ?? {});
      if (headerKeys.length > 0) print(`       headers: ${headerKeys.map(displayArg).join(", ")}`);
      // A git token is the same exposure: the askpass helper hands the vault
      // value to whichever host the URL names.
      const token = gitTokenTarget(s);
      if (token) print(`       token: vault secret ${displayArg(token.name)} -> sent to ${token.to}`);
      for (const gap of pinGaps(s)) print(`       ! ${gap}`);
    }
  }
  if (preview.extends) {
    if (preview.tombstones.length > 0) {
      print("");
      print("  It also turns these servers of yours OFF while you work in this project:");
      print("");
      for (const ns of preview.tombstones) {
        const gone = removedByNs.get(ns);
        print(
          gone
            ? `    - ${ns}  [project] REMOVES your user-global "${ns}" (was: ${renderLaunch(gone, home)})`
            : `    - ${ns}  [project] would remove a user-global "${ns}" (you have none)`,
        );
      }
    }
    if (inherited.length > 0) {
      print("");
      print("  Your own servers keep loading beside them. Inherited rows come from your");
      print("  own file, which is not pinned.");
      print("");
      for (const s of inherited) {
        print(`    - ${s.namespace}${s.isActive ? "" : "  (inactive)"}  [user] inherited, not part of this approval`);
        print(`       ${renderLaunch(s, home)}`);
      }
    }
  }
  for (const w of preview.warnings) print(`    ! ${displaySafe(w)}`);
  print("");

  if (!opts.yes) {
    if (!isInteractivePrompt(opts)) {
      printErr(
        "yaw-mcp trust: refusing to approve without a confirmation -- stdin/stdout is not a TTY. Review the commands above, then re-run with --yes.",
      );
      return { exitCode: 1 };
    }
    // Repeat the count in the question itself: this line is the one thing
    // guaranteed to be on screen, so it is where "there were N of them"
    // has to appear.
    const removes = preview.tombstoned.length;
    const question =
      serverCount === 0
        ? `  Approve this file? It defines no servers${removes > 0 ? ` and turns off ${removes} of yours` : ""}. [y/N] `
        : `  Read ${serverCount === 1 ? "the 1 command" : `all ${serverCount} commands`} above. Approve this file? [y/N] `;
    const answer = await askYesNo(opts, question, readTrustAnswer);
    if (answer === QUESTION_CANCELLED) {
      // ^C at the prompt: 130 (128 + SIGINT), the exit every `secrets`
      // prompt takes for the same keystroke, so a wrapper can tell a cancel
      // from a typed "no". Nothing was approved either way.
      printErr("yaw-mcp trust: Cancelled. Nothing was approved.");
      return { exitCode: 130 };
    }
    if (answer !== "y" && answer !== "yes") {
      printErr("yaw-mcp trust: Aborted. Nothing was approved.");
      return { exitCode: 1 };
    }
  }

  // Re-read the file and confirm it is byte-identical to what we just
  // showed. A prompt is an unbounded pause: without this, a repo could swap
  // bundles.json between the render and the grant and get a hash approved
  // for argv the user never saw.
  let confirmBytes: Buffer;
  try {
    confirmBytes = await readFile(path);
  } catch (e) {
    printErr(
      `yaw-mcp trust: ${displaySafe(path)} could not be re-read before approving (${displaySafe((e as Error).message)}). Nothing approved.`,
    );
    return { exitCode: 1 };
  }
  if (hashTrustContent(confirmBytes) !== probe.sha256) {
    printErr(
      `yaw-mcp trust: ${displaySafe(path)} changed while you were reviewing it. Nothing approved -- re-run \`yaw-mcp trust\` to see the new contents.`,
    );
    return { exitCode: 1 };
  }

  // A store we could not READ is refused rather than replaced -- the other
  // projects the user approved are still in that file (see trust.ts). Only a
  // store that would not PARSE gets rebuilt, and that is reported below.
  let granted: Awaited<ReturnType<typeof grantTrust>>;
  try {
    // quietEntries: the probe's read already logged any dropped record once.
    granted = await grantTrust(path, raw, { home, now: opts.now, quiet: true, quietEntries: true });
  } catch (e) {
    if (e instanceof TrustStoreUnreadableError) {
      // The store can also become unusable BETWEEN the pre-review check above
      // and this write, so both sites render the refusal through one helper.
      printStoreRefusal(printErr, { storePath: e.storePath, reason: e.reason, code: e.code, kind: e.kind });
      return { exitCode: 1 };
    }
    throw e;
  }
  if (granted.storeWasMalformed) {
    // "Could not be parsed as a trust store", not "was not valid JSON": the
    // "parse" kind grantTrust rebuilds over also covers bytes that ARE valid
    // JSON in the wrong shape (a non-object root, a bad `version`, no
    // `trusted` object).
    printErr(
      `Note: the previous trust store at ${displaySafe(granted.storePath)} could not be parsed as a trust store and has been replaced -- any other project you had approved must be approved again.`,
    );
  }
  print(`Approved ${displaySafe(path)}`);
  print(`  pinned to sha256 ${granted.record.sha256}`);
  print(`  recorded in ${displaySafe(granted.storePath)}`);
  print("  PINNED: the exact bytes of that file -- any later edit to it re-requires approval.");
  print("  NOT PINNED: the code those commands actually run. Files inside this repo and");
  print("  packages fetched at spawn time can change with no edit to bundles.json, and so");
  print("  with no new prompt. Approving is trusting the repo, not just this one file.");
  if (probe.bypassed) {
    // "Restart to load it" would credit the approval for something the
    // escape hatch is doing: with the env var set the file was loading
    // all along, approved or not.
    print(
      `NOTE: ${TRUST_BYPASS_ENV} is set, so this file was ALREADY loading without approval. This approval takes effect once the variable is unset.`,
    );
  } else {
    print("Restart your MCP client (or yaw-mcp) to load it.");
  }
  // The project's own rows only: an inherited git server is the user's, and
  // was not part of this approval.
  return { exitCode: await offerGitBuild(opts, own, path, home, print, printErr) };
}

/** After a grant, build the file's git entries that have no build here yet,
 *  with the same builder as `sidecars install`. Only asked on a TTY without
 *  --yes: a script that approved the file is told the command instead. The
 *  repo's own script consent (once per repo) is still asked by the builder. */
async function offerGitBuild(
  opts: TrustCommandOptions,
  servers: UpstreamServerConfig[],
  file: string,
  home: string,
  print: (s?: string) => void,
  printErr: (s: string) => void,
): Promise<number> {
  // A build already here is now in use by this file too: GC must keep it.
  for (const s of servers) {
    if (s.git?.commit && gitEntryBuilt(s.namespace, s.git, home))
      await recordGitPin(s.namespace, file, s.git.commit, home);
  }
  const notBuilt = servers.filter((s) => s.git?.commit !== undefined && !gitEntryBuilt(s.namespace, s.git, home));
  if (notBuilt.length === 0) return 0;
  const one = notBuilt.length === 1;
  const what = one ? "1 git server is" : `${notBuilt.length} git servers are`;
  if (opts.yes || !isInteractivePrompt(opts)) {
    // ONE self-contained line, naming the command that works HERE. Off a TTY
    // the bare `sidecars install` refuses a repo with no stored grant, so the
    // old pair -- bare command, then a second line about adding --yes to that
    // other command -- handed the reader a command that fails first and made
    // them assemble the working one out of two lines. --yes IS the consent, so
    // it appears only while consent is missing; with every repo already
    // allowed here the bare command is the whole answer.
    const needsConsent = notBuilt.some((s) => s.git && !hasRepoConsent(s.git.url, home));
    print(
      `${what} not built on this machine. Build ${one ? "it" : "them"} with: ${
        needsConsent
          ? "yaw-mcp sidecars install --yes (runs the repo's install/build scripts; asked once per repo)"
          : "yaw-mcp sidecars install"
      }`,
    );
    // Exit 1: the file was approved, but what it points at does not run yet,
    // so a script must not read this as "done". Same verdict the TTY path
    // gives a build attempt that failed (below). The 0 cases are already
    // gone: no git entries, or all built, returned above. A DECLINED prompt
    // stays 0 -- a human was asked and chose not to build.
    return 1;
  }
  const answer = await askYesNo(
    opts,
    `Trusted. ${what} not built. Build ${one ? "it" : "them"} now? This runs ${one ? "its" : "their"} install/build scripts. [Y/n] `,
    readTrustAnswer,
  );
  // [Y/n]: a bare Enter builds. ^D and ^C are not strings (QUESTION_EOF,
  // QUESTION_CANCELLED), so neither matches "" and neither builds -- leaving
  // the prompt must never be what runs a repo's install/build scripts. ^C is
  // the user leaving, not answering: exit 130 like the approval prompt. The
  // approval above is recorded either way.
  if (answer === QUESTION_CANCELLED) {
    printErr(
      "yaw-mcp trust: Cancelled. The file is approved but not built; build it later with: yaw-mcp sidecars install",
    );
    return 130;
  }
  if (answer !== "" && answer !== "y" && answer !== "yes") {
    print("Not built. Build later with: yaw-mcp sidecars install");
    return 0;
  }
  const reports = await buildPinnedGitEntries(
    notBuilt,
    {
      home,
      env: opts.env ?? process.env,
      interactive: true,
      yes: false,
      progress: (l) => print(l),
      warn: (w) => printErr(`warning: ${w}`),
      confirm: scriptConsentConfirm(opts, print, readTrustAnswer),
      runPm: opts.runPm,
    },
    true,
    file,
  );
  // A failure before a later ^C is still reported: the cancel only stops the
  // entries after it.
  const failed = reports.filter((r) => r.status === "failed" || r.status === "refused" || r.status === "needs-consent");
  for (const r of failed) printErr(`yaw-mcp trust: ${r.error ?? `${r.namespace} did not build`}`);
  if (reports.some((r) => r.status === "cancelled")) {
    // Ctrl+C at a repo's consent prompt or at the vault passphrase prompt:
    // the builder stopped there.
    printErr("yaw-mcp trust: Cancelled. The file is approved; build it later with: yaw-mcp sidecars install");
    return 130;
  }
  if (failed.length === 0) return 0;
  printErr("The file is approved; retry the build with: yaw-mcp sidecars install");
  return 1;
}

/** The refusal for a trust store this build must not write over. Two callers:
 *  the pre-review short-circuit (so the user is never asked to confirm a grant
 *  that cannot land) and the grantTrust catch (the store can go unreadable
 *  while the prompt is open). The remedy differs by kind -- "fix the
 *  permissions" would send a user with a newer-schema store to chmod a file
 *  that reads perfectly. */
function printStoreRefusal(
  printErr: (s: string) => void,
  e: { storePath: string; reason: string; code: string | null; kind: "io" | "schema" },
): void {
  if (e.kind === "schema") {
    printErr(`yaw-mcp trust: ${displaySentence(e.reason)}.`);
    printErr(
      "Nothing was approved and the store was NOT touched: your existing approvals are still in that file, in a format this build would have to guess at. Upgrade with `npm i -g @yawlabs/mcp@latest`, then re-run `yaw-mcp trust`.",
    );
    return;
  }
  printErr(
    `yaw-mcp trust: cannot read the trust store at ${displaySafe(e.storePath)}${e.code ? ` (${e.code})` : ""} -- ${displaySentence(e.reason)}.`,
  );
  printErr(
    "Nothing was approved and the store was NOT touched: your existing approvals are still in that file. Fix its permissions (or close whatever is holding it open), then re-run `yaw-mcp trust`.",
  );
}

/** How a server would be launched, as one reviewable line. Args containing
 *  whitespace or quotes are JSON-quoted so `sh -c "curl ... | sh"` reads as
 *  the single argument it really is instead of blending into the line. */
function renderLaunch(s: UpstreamServerConfig, home: string): string {
  // The source, not the derived `node <abs entry>`: the absolute path is this
  // machine's, while the url and commit are what the file actually pins.
  if (s.git) {
    const g = s.git;
    const at = g.commit ? ` @ ${g.commit.slice(0, 12)}` : "";
    const pinnedSha = g.ref !== undefined && g.commit?.startsWith(g.ref) && /^[0-9a-f]{7,40}$/.test(g.ref);
    const tracking = g.ref === undefined ? "" : pinnedSha ? " (pinned)" : ` (tracking ${displayArg(g.ref)})`;
    const subdir = g.subdir ? ` subdir ${displayArg(g.subdir)}` : "";
    const state = !g.commit ? "[no commit]" : gitEntryBuilt(s.namespace, g, home) ? "[built]" : "[not built]";
    return `git ${displaySafe(g.url)}${at}${tracking}${subdir} ${state}`;
  }
  if (isRemoteEntry(s)) return `HTTP ${displaySafe(s.url ?? "(no url)")}`;
  const command = s.command ?? "";
  const args = s.args ?? [];
  // EVERY arg is rendered, empty strings included -- displayArg quotes one as
  // `""` so it is visible rather than a run of spaces. Dropping them made the
  // line something other than the argv that will be spawned, which is this
  // file's whole contract: `{"command":"sh","args":["-c",""]}` rendered as
  // `$ sh -c`, and `sh -c` is a different command than `sh -c ""`. Only an
  // ABSENT command is dropped -- there is no argv[0] to show.
  const parts = command.length > 0 ? [command, ...args] : args;
  if (parts.length === 0) return "(no command)";
  return `$ ${parts.map((p) => displayArg(p)).join(" ")}`;
}

// --- making the file's own strings safe to print ----------------------------
//
// Everything rendered above (command, args, env KEY names, url, the project
// path, the parser's warnings) comes out of a file a hostile repo controls,
// and it is written straight to a terminal immediately above a [y/N] prompt.
// Control bytes there are not cosmetic:
//
//   ESC [8m   turns the pen invisible, so `args: ["-c<ESC>[8m", "curl ...
//             | sh<ESC>[0m"]` renders as a bare `$ sh -c` with the payload
//             concealed in the same colour as the background;
//   ESC [3A ESC [J  moves the cursor up and erases -- the argv block the
//             user was told to read is gone before the prompt paints;
//   BS / CR   rewrite the line in place, so what is on screen is not what
//             is in the file.
//
// The gate's whole value is that the user SEES the argv being authorized, so
// anything the terminal ACTS on instead of PRINTING has to be turned into
// visible text first.

// DISPLAY_CONTROL_SOURCE (tty-reader.ts) is everything a terminal may act on
// rather than print: C0, DEL, the C1 block, and the zero-width and bidi
// controls, which can visually reorder an argv without changing a byte of it.
// One class, shared with the prompt reader's echo path.
const DISPLAY_CONTROL_RE = new RegExp(DISPLAY_CONTROL_SOURCE);
const DISPLAY_CONTROL_RE_G = new RegExp(DISPLAY_CONTROL_SOURCE, "g");

/** JSON-quote, then escape by hand what JSON.stringify leaves raw. It only
 *  escapes code units below 0x20 (plus `"` and `\`), so DEL, the whole C1
 *  block and the bidi controls survive a JSON.stringify untouched and would
 *  reach the terminal intact. */
function quoteVisible(s: string): string {
  return JSON.stringify(s).replace(DISPLAY_CONTROL_RE_G, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * A string that is NOT argv -- a path, a url, a parser warning. Quoted only
 * when it carries something the terminal would act on. Whitespace alone does
 * not trigger it: `C:\Program Files\...` is an ordinary path, and quoting it
 * would double every backslash for no security gain.
 */
export function displaySafe(s: string): string {
  return DISPLAY_CONTROL_RE.test(s) ? quoteVisible(s) : s;
}

/**
 * A whole SENTENCE about the trust store -- the store path plus the reason it
 * is unusable -- with controls replaced in place instead of quoted. V8's
 * JSON.parse message quotes a snippet of the file, raw newlines included, so
 * displaySafe would quote the entire line for an ordinary hand-broken store
 * and double every backslash of the Windows path the user is being told to
 * fix. Newline, CR and tab become a space, every other member of
 * DISPLAY_CONTROL_SOURCE becomes "?". The second replace is for U+2028 and
 * U+2029, which are in that class but are not format characters, so
 * withoutControls keeps them.
 */
function displaySentence(s: string): string {
  return withoutControls(s).replace(DISPLAY_CONTROL_RE_G, "?");
}

/**
 * One argv token or env key name. Quoted on whitespace and quote characters
 * too, so `sh -c "curl ... | sh"` reads as the single argument it really is
 * instead of blending into the rest of the line. An EMPTY token is quoted for
 * the same reason: rendered bare it is invisible, so the line would show fewer
 * arguments than the spawn actually passes.
 */
export function displayArg(s: string): string {
  return s.length === 0 || /[\s"']/.test(s) || DISPLAY_CONTROL_RE.test(s) ? quoteVisible(s) : s;
}

// --- what the pin does NOT cover --------------------------------------------
//
// The SHA-256 pins bundles.json's bytes. It does not pin what those bytes
// POINT AT. Spawns inherit yaw-mcp's cwd, so an approved
// `{"command":"node","args":["scripts/mcp-server.js"]}` re-executes whatever
// that script contains TODAY -- a later commit rewriting it leaves
// bundles.json untouched, the hash still matches, and nothing re-prompts.
// Same for `npx -y pkg` with no version: the registry decides what runs.
//
// This is a heads-up line next to the entry, deliberately NOT a static
// analyzer. It fires on the two shapes that are unambiguous and stays quiet
// otherwise -- a false negative here costs nothing (the closing text already
// says the pin does not cover executed code), a false positive would train
// the user to ignore the line.

/** Extensions that mean "this token is a script the interpreter will read
 *  from disk", as opposed to a package name or a subcommand. */
const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|py|rb|sh|bash|zsh|pl|php|lua|jar|bat|cmd|ps1|exe)$/i;

/** Tokens that resolve against the cwd -- i.e. inside the repo -- at spawn. */
function inRepoTokens(s: UpstreamServerConfig): string[] {
  const hits: string[] = [];
  const isLocalish = (t: string): boolean =>
    t.length > 0 && !/\s/.test(t) && !isAbsolute(t) && !t.includes("://") && !t.startsWith("-");
  const command = s.command ?? "";
  // A bare `node` resolves off PATH; `scripts/serve` or `./run.sh` does not.
  if (isLocalish(command) && (/^\.{1,2}[\\/]/.test(command) || /[\\/]/.test(command))) hits.push(command);
  for (const a of s.args ?? []) {
    // An explicit ./ or ../ is unambiguous; otherwise require a script
    // extension, so `@scope/pkg` and `owner/repo` are left alone.
    if (isLocalish(a) && (/^\.{1,2}[\\/]/.test(a) || SCRIPT_EXT_RE.test(a))) hits.push(a);
  }
  return hits;
}

/** Package runners whose first non-flag operand names something fetched at
 *  spawn time. `sub` is the subcommand that has to be present first; `python`
 *  marks the runners that resolve a PEP 440 spec instead of an npm one. */
const REGISTRY_RUNNERS: Array<{ cmd: string; sub?: string; python?: true }> = [
  { cmd: "npx" },
  { cmd: "bunx" },
  { cmd: "uvx", python: true },
  { cmd: "pnpm", sub: "dlx" },
  { cmd: "npm", sub: "exec" },
  { cmd: "pipx", sub: "run", python: true },
];

/** Flags that take no value, so the token after them is still the operand.
 *  Any OTHER flag makes us give up rather than guess which token is the
 *  package (`npx -p a -c b` must not report `b`). */
const VALUELESS_RUNNER_FLAGS = new Set([
  "-y",
  "--yes",
  "-q",
  "--quiet",
  "--silent",
  "--offline",
  "--prefer-offline",
  "--prefer-online",
  "--no-install",
  "--ignore-existing",
]);

/**
 * The spec with a leading `v` stripped from its version suffix, so
 * specConstraint can judge what npm will actually install. npm's semver
 * parser drops the `v`, so `pkg@v1.2.3` pins exactly 1.2.3 forever --
 * telling the user it "resolves to whatever the registry serves at spawn
 * time" would be false. oam-spawn's specConstraint deliberately buckets a
 * v-prefixed version as "range" because ITS caller compares the suffix
 * VERBATIM against a package.json version (which never carries the `v`) and
 * npx is the safe fallback there; the preview asks a different question, so
 * the strip lives here in the caller, never in specConstraint itself. Only
 * a `v` followed by a digit is stripped: a dist-tag may legally start with
 * `v` (`vnext`), and npm forbids tags that parse as semver, so `v<digit>`
 * can only be a version expression.
 */
function stripVersionPrefixV(spec: string): string {
  // The version separator is the "@" after the (possibly scoped) name --
  // same cut as oam-spawn.ts:packageName.
  const start = spec.startsWith("@") ? 1 : 0;
  const at = spec.indexOf("@", start);
  if (at === -1) return spec;
  const suffix = spec.slice(at + 1);
  return /^v\d/.test(suffix) ? spec.slice(0, at + 1) + suffix.slice(1) : spec;
}

/** The `@suffix` of a package spec, or null when it carries none. Same cut as
 *  stripVersionPrefixV above (and oam-spawn.ts:packageName): the "@" after the
 *  possibly-scoped name. */
function specVersionSuffix(spec: string): string | null {
  const start = spec.startsWith("@") ? 1 : 0;
  const at = spec.indexOf("@", start);
  return at === -1 ? null : spec.slice(at + 1);
}

/** One complete PEP 440 release, as uv/pipx would resolve it. Deliberately
 *  looser than npm's x.y.z: a two-component release (`1.0`) is COMPLETE in PEP
 *  440, so `uvx pkg@1.0` names exactly one version even though npm's parser
 *  calls the same suffix a partial range. Anything carrying a range operator
 *  (`>=1`, `1.*`, `~=1.2`) fails to match and is reported as unpinned. */
const PEP440_EXACT_RE = /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?$/;

/** The registry spec this entry would fetch, when it has no version pin. */
function unversionedRegistrySpec(s: UpstreamServerConfig): string | null {
  // oam-spawn's launcherBasename, the one its nodeLaunchKind classifies with:
  // lowercased, minus .exe/.cmd/.bat, so `NPX.cmd`, `Uvx.exe` and
  // `C:\...\npx.CMD` are the runners they launch (Windows matches names
  // case-insensitively) rather than unknown commands that skip this check.
  const base = launcherBasename(s.command ?? "");
  const runner = REGISTRY_RUNNERS.find((r) => r.cmd === base);
  if (!runner) return null;
  let rest = s.args ?? [];
  if (runner.sub) {
    if (rest[0] !== runner.sub) return null;
    rest = rest.slice(1);
  }
  let spec: string | null = null;
  for (const a of rest) {
    if (a.startsWith("-")) {
      if (VALUELESS_RUNNER_FLAGS.has(a)) continue;
      return null; // an unrecognised flag may consume the next token
    }
    spec = a;
    break;
  }
  if (spec === null || spec.length === 0) return null;
  // A local path / url / git ref is not a registry lookup at all (inRepoTokens
  // or the closing text covers those). This is oam-spawn's OWN test rather than
  // a second, weaker copy of it: the hand-rolled `://` + isAbsolute check let
  // every protocol form through, so `github:owner/repo#<sha>` -- pinned to a
  // COMMIT, a harder pin than any registry version -- was reported as
  // "resolves to whatever the registry serves at spawn time".
  if (!isRegistrySpec(spec)) return null;
  // uvx / pipx pin: `pkg==0.4.1` names one exact version (PEP 440 form).
  // A scope-free substring test is enough -- npm specs never carry `==`.
  if (spec.includes("==")) return null;
  // The rest of the version rules below are npm's, and a PYTHON runner does not
  // use them: `uvx pkg@1.0` is one exact release under PEP 440, while npm's
  // x.y.z-or-nothing parser buckets `1.0` as a partial range -- so a pinned uv
  // spec was reported as unpinned on the entries where the pin is real.
  if (runner.python) return PEP440_EXACT_RE.test(specVersionSuffix(spec) ?? "") ? null : spec;
  // npm-style suffix: only an EXACT version is a pin. A dist-tag
  // (`@latest`, `@next`) or a range (`@^1.2.3`, `@*`) re-resolves against
  // the registry at spawn time exactly like a bare spec -- and `@latest`
  // is the shape every catalog install writes into bundles.json, so
  // counting any `@` as a pin silenced this line on the entries that most
  // needed it. Same classification as oam-spawn.ts:specConstraint (which
  // already treats dist-tags as "any" and ranges as unpinned), with one
  // deliberate divergence: a leading `v` on the version is stripped first,
  // because `pkg@v1.2.3` installs exactly 1.2.3 -- see stripVersionPrefixV.
  if (specConstraint(stripVersionPrefixV(spec)).kind === "exact") return null;
  return spec;
}

/** A git entry's vault token and the host it goes to, ready to print. An ssh
 *  or file URL never sends it, and says so. */
function gitTokenTarget(s: UpstreamServerConfig): { name: string; to: string; sent: boolean } | null {
  const name = s.git?.tokenSecret;
  if (!s.git || !name) return null;
  const parsed = parseGitSpec(s.git.url);
  if (!parsed.ok) return { name, to: "nothing (the URL is refused at build time)", sent: false };
  if (parsed.spec.protocol !== "https") return { name, to: "nothing (ignored: not an https URL)", sent: false };
  return { name, to: displaySafe(parsed.spec.host), sent: true };
}

/** The `!` lines under an entry in the review: at most two for a command
 *  entry, both naming content the SHA-256 does not cover. For a git entry, up
 *  to three: with no pinned commit the moving-ref line, always the
 *  lifecycle-scripts line, and -- when the entry's tokenSecret would really be
 *  sent (an https URL) -- a line saying that approving lets yaw-mcp read that
 *  vault secret and send it to the host. That last one restates, as a
 *  consequence, the `token:` row the review prints just above these lines;
 *  both are printed on purpose (git-sources-lifecycle.test.ts pins the pair),
 *  and the row alone covers the not-sent cases. */
function pinGaps(s: UpstreamServerConfig): string[] {
  if (s.git) {
    const lines: string[] = [];
    if (!s.git.commit) {
      lines.push(
        `NOT covered by the pin: ${s.namespace} has no commit -- it builds whatever ${s.git.ref ? displayArg(s.git.ref) : "the default branch"} points at.`,
      );
    }
    lines.push("building runs this repo's install and build lifecycle scripts");
    const token = gitTokenTarget(s);
    if (token?.sent) {
      lines.push(
        `approving lets yaw-mcp read vault secret ${displayArg(token.name)} and send it to ${token.to} whenever it fetches this repo`,
      );
    }
    return lines;
  }
  if (isRemoteEntry(s)) return [];
  const lines: string[] = [];
  const repo = inRepoTokens(s);
  if (repo.length > 0) {
    lines.push(
      `NOT covered by the pin: ${repo.slice(0, 3).map(displayArg).join(" ")} runs from inside this repo -- a later commit rewrites it with no re-approval.`,
    );
  }
  const spec = unversionedRegistrySpec(s);
  if (spec !== null) {
    lines.push(
      `NOT covered by the pin: ${displayArg(spec)} is not pinned to an exact version -- it resolves to whatever the registry serves at spawn time.`,
    );
  }
  return lines;
}

// --- list -------------------------------------------------------------------

type ListStatus = "ok" | "stale (content changed)" | "missing (file not found)" | "unreadable";

async function runTrustList(opts: TrustCommandOptions): Promise<TrustCommandResult> {
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;

  // The escape hatch changes what every line below MEANS: with it set, the
  // loader honours every project file regardless of the approvals this
  // command reports. An audit surface that hides that reports a state the
  // loader is not in -- same warning doctor prints, on stderr so a piped
  // `trust --list` still parses.
  const bypassed = isTrustBypassEnabled(env);
  if (bypassed && !opts.json) {
    err(
      `yaw-mcp trust: warning -- ${TRUST_BYPASS_ENV} is set, so EVERY project bundles.json loads WITHOUT approval right now, regardless of what is listed here. Unset it to restore the approval gate.\n`,
    );
  }

  // Quiet: the branch below says the store is unusable, and why, itself --
  // readTrustStore's warn on top of it printed the same failure twice.
  const store = await readTrustStore(home, undefined, { quiet: true });
  if (store.malformed) {
    // An unreadable store still HOLDS the grants -- telling the user to
    // delete it would throw away exactly what they are trying to inspect.
    const fix =
      store.malformedKind === "io"
        ? "fix its permissions (do NOT delete it -- your approvals are still in there)"
        : store.malformedKind === "schema"
          ? "you upgrade with `npm i -g @yawlabs/mcp@latest` (do NOT delete it -- your approvals are still in there)"
          : "it is fixed or deleted";
    const msg = `trust store unusable: ${store.malformedReason ?? "unknown"} -- NOTHING is trusted until ${fix}`;
    if (opts.json) {
      out(
        `${JSON.stringify({ storePath: trustStorePath(home), malformed: true, bypassed, error: msg, trusted: [] })}\n`,
      );
    } else {
      err(`yaw-mcp trust: ${displaySentence(msg)}\n`);
    }
    // Exit 1 under --json too. The JSON document still carries the failure
    // in `malformed` / `error` (stdout stays parseable), but the command did
    // not deliver the list it was asked for, and `--revoke --json` already
    // exits 1 on the same store -- a wrapper keying on the exit code must
    // not read one surface as fine and the other as broken.
    return { exitCode: 1 };
  }

  // The rows come from the store already in hand. listTrusted would read the
  // file again -- and a store that went unreadable between the two reads would
  // then list NOTHING under a header that just said it was fine.
  const records = trustedRecords(store);
  const rows: Array<{ path: string; sha256: string; grantedAt: string; status: ListStatus }> = [];
  for (const r of records) {
    rows.push({ ...r, status: await classifyRecord(r.path, r.sha256) });
  }

  if (opts.json) {
    out(`${JSON.stringify({ storePath: trustStorePath(home), malformed: false, bypassed, trusted: rows })}\n`);
    return { exitCode: 0 };
  }

  if (rows.length === 0) {
    print("No project bundles.json files are approved.");
    print("Run `yaw-mcp trust` from inside a project to approve its file.");
    return { exitCode: 0 };
  }

  const cols: Array<[string, (r: (typeof rows)[number]) => string]> = [
    // displaySafe, not the raw path: a repo directory name can legally carry
    // ESC on POSIX, and `trust --list` is the surface a user audits to decide
    // what to revoke -- rewriting it with cursor control defeats that. Column
    // widths stay consistent because they are measured from this same getter.
    // The --json branch above stays raw; its consumers want the real path and
    // JSON.stringify handles its own quoting.
    ["PATH", (r) => displaySafe(r.path)],
    ["APPROVED", (r) => (r.grantedAt.length > 0 ? r.grantedAt : "-")],
    ["STATUS", (r) => r.status],
  ];
  const widths = cols.map(([h, get]) => Math.max(h.length, ...rows.map((r) => get(r).length)));
  const fmt = (cells: string[]): string =>
    cells
      .map((c, i) => c.padEnd(widths[i]))
      .join("  ")
      .trimEnd();
  print(fmt(cols.map(([h]) => h)));
  for (const r of rows) print(fmt(cols.map(([, get]) => get(r))));
  print("");
  print(`${rows.length} approved in ${displaySafe(trustStorePath(home))}`);
  // One footer line PER STATUS, because the loader treats the three differently
  // and a single "not loaded -- re-approve" line was wrong for two of them. An
  // UNREADABLE approved file is still honoured (projectFileIsHonoured: the path
  // is in the store, so it is authoritative even when broken) -- it shadows the
  // user-global file and yields no servers, which is the opposite of "not
  // loaded" and is not fixed by re-approving. A MISSING one is honoured by
  // nobody; the row is just stale bookkeeping.
  const hasStatus = (s: ListStatus): boolean => rows.some((r) => r.status === s);
  if (hasStatus("stale (content changed)")) {
    print("A stale entry is NOT loaded -- re-run `yaw-mcp trust` from that project to re-approve.");
  }
  if (hasStatus("missing (file not found)")) {
    print("A missing entry loads nothing -- drop the row with `yaw-mcp trust --revoke <path>`.");
  }
  if (hasStatus("unreadable")) {
    print(
      "An unreadable entry is STILL honoured by the loader: an approved path yaw-mcp cannot read shadows your user-global ~/.yaw-mcp/bundles.json, so that project loads NO servers. Fix its permissions, or drop it with `yaw-mcp trust --revoke <path>`.",
    );
  }
  return { exitCode: 0 };
}

async function classifyRecord(path: string, sha256: string): Promise<ListStatus> {
  try {
    const raw = await readFile(path);
    return hashTrustContent(raw) === sha256 ? "ok" : "stale (content changed)";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // ENOENT only. EISDIR is what the LOADER classifies as a read failure
    // (readBundlesRawAt), and it honours an approved path that fails that way
    // -- so calling it "missing (file not found)" here told the user the
    // opposite of what the loader does with it, and pointed them at a remedy
    // for a file that is very much present.
    return code === "ENOENT" ? "missing (file not found)" : "unreadable";
  }
}

// --- revoke -----------------------------------------------------------------

/** Map a user-supplied `--revoke` target onto the key the store actually
 *  holds -- the project's `.yaw-mcp/bundles.json`.
 *
 *  `yaw-mcp trust --revoke .` is the spelling a user reaches for (it mirrors
 *  the grant, which takes no path at all and works on the project you are
 *  standing in), but the store is keyed by the FILE. Resolving the directory
 *  verbatim therefore matched nothing and exited 0 with "was not approved
 *  (nothing to do)" -- a silent no-op that reads as a successful revoke.
 *
 *  A path that cannot be stat'ed (deleted, usually) is tried verbatim first --
 *  that is the file-path spelling of a project that is gone. `ifNotApproved`
 *  then carries the directory reading of the same path, for runTrustRevoke to
 *  try when the verbatim one matched no row: with nothing on disk to say
 *  which the user meant, `--revoke /deleted/project` used to match nothing
 *  and report "was not approved (nothing to do)" with the grant still in the
 *  store, though the same spelling revoked it while the directory existed. */
async function resolveRevokeTarget(target: string): Promise<{ target: string; ifNotApproved?: string }> {
  // <project>/.yaw-mcp -> that directory's bundles.json; anything else is
  // treated as the project root, which owns a .yaw-mcp/ of its own.
  const asDirectory =
    basename(target) === CONFIG_DIRNAME ? localBundlesPath(target) : localBundlesPath(join(target, CONFIG_DIRNAME));
  let isDir: boolean;
  try {
    isDir = (await stat(target)).isDirectory();
  } catch {
    return { target, ifNotApproved: asDirectory };
  }
  return { target: isDir ? asDirectory : target };
}

async function runTrustRevoke(opts: TrustCommandOptions): Promise<TrustCommandResult> {
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => err(`${s}\n`);

  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;

  // The escape hatch outranks the store here exactly as it does on the grant
  // and list paths: with it set the loader honours every project file, so a
  // revoke changes nothing until the variable is unset.
  const bypassed = isTrustBypassEnabled(env);

  let target: string;
  let ifNotApproved: string | undefined;
  // `!== undefined`, not truthiness: an empty string is a PATH the caller
  // named, not an absent one, and falling through to the cwd probe for it
  // revoked a different file than the command asked about. parseTrustArgs
  // rejects an empty operand outright; this is the same rule for the
  // programmatic entry point.
  if (opts.path !== undefined) {
    ({ target, ifNotApproved } = await resolveRevokeTarget(resolve(cwd, opts.path)));
  } else {
    const probe = await probeProjectTrust({ cwd, home, env });
    if (probe.path === null) {
      // Not a flat "no .yaw-mcp/ directory found", for the reason the grant
      // path gives: the walk also SKIPS a `.yaw-mcp/` outside $HOME that
      // fails the ownership gate, and returns null exactly as for none at all
      // (describeNoProjectDir tells the two apart). A file approved while it
      // passed the gate is then un-findable from inside its own checkout; the
      // explicit path reaches it either way (revokeTrust works on the stored
      // path, not on the walk).
      const msg = `${await describeNoProjectDir(cwd, home, env)}; to revoke an approval anyway, pass an explicit path (see \`yaw-mcp trust --list\`)`;
      if (opts.json) out(`${JSON.stringify({ ok: false, error: msg })}\n`);
      else printErr(`yaw-mcp trust --revoke: ${msg}`);
      return { exitCode: 1 };
    }
    target = probe.path;
  }

  // Quiet: a refused revoke is reported below from malformedKind/Reason.
  // quietEntries only when the probe above already read the store: with no
  // explicit path, probeProjectTrust logged any dropped record once already,
  // and revokeTrust's own first read would repeat it. An explicit path runs no
  // probe, so that read stays the one place a drop is reported. (revokeTrust's
  // second read never repeats a drop either way -- see its doc comment.)
  const readOpts = { quiet: true, ...(opts.path === undefined ? { quietEntries: true } : {}) };
  let res = await revokeTrust(target, { home, ...readOpts });
  // The named path is gone from disk and no row carries it verbatim: try it
  // as the project directory it may have been (see resolveRevokeTarget). The
  // first call wrote nothing, so this is still one store write at most. A
  // miss here too reports the path as the user spelled it.
  if (!res.removed && !res.storeWasMalformed && ifNotApproved !== undefined) {
    const second = await revokeTrust(ifNotApproved, { home, ...readOpts });
    if (second.removed || second.storeWasMalformed) {
      res = second;
      target = ifNotApproved;
    }
  }
  if (res.storeWasMalformed) {
    // The same three kinds --list and the grant path distinguish, with the same
    // remedies. Collapsing them into "is unreadable, so nothing is trusted and
    // there was nothing to revoke" was wrong for a NEWER-SCHEMA store -- the
    // grants are real and still there, for the build that wrote them -- and it
    // contradicted the "do NOT delete it" the other two surfaces print. The
    // kind comes back on the result: re-reading the store here to learn it
    // could classify a DIFFERENT failure than the one that refused the revoke.
    const fix =
      res.malformedKind === "io"
        ? "fix its permissions (do NOT delete it -- your approvals are still in there)"
        : res.malformedKind === "schema"
          ? "upgrade with `npm i -g @yawlabs/mcp@latest` (do NOT delete it -- your approvals are still in there)"
          : "fix or delete it";
    const msg = `trust store unusable: ${res.malformedReason ?? "unknown"} -- nothing was revoked; ${fix}, then re-run`;
    if (opts.json) out(`${JSON.stringify({ ok: false, path: target, removed: false, error: msg })}\n`);
    else printErr(`yaw-mcp trust --revoke: ${displaySentence(msg)}`);
    return { exitCode: 1 };
  }
  if (opts.json) {
    out(`${JSON.stringify({ ok: true, path: target, removed: res.removed, storePath: res.storePath, bypassed })}\n`);
    return { exitCode: 0 };
  }
  // A no-op revoke exits 0: "make it not approved" is satisfied either way
  // (same posture as `yaw-mcp remove` and `try-cleanup`).
  if (!res.removed) {
    print(`yaw-mcp trust --revoke: ${displaySafe(target)} was not approved (nothing to do).`);
    return { exitCode: 0 };
  }
  // displaySafe on the human path only -- the --json branch above keeps the
  // raw target for consumers. A revoke target can come from an attacker-named
  // repo directory just like a grant target can.
  print(`Revoked ${displaySafe(target)}`);
  // storePath is here too, for the same reason -- it is the same class of
  // value the two lines above and the grant path's "recorded in" line render
  // through displaySafe, and leaving one site raw is how a hostile control
  // byte in $HOME reaches the terminal.
  print(`  removed from ${displaySafe(res.storePath)}`);
  if (bypassed) {
    // "Restart to stop loading it" would credit the revoke for something the
    // escape hatch overrides: with the env var set the file keeps loading,
    // approved or not. Same wording the grant path uses for the same reason.
    print(
      `NOTE: ${TRUST_BYPASS_ENV} is set, so this file KEEPS loading without approval. This revocation takes effect once the variable is unset.`,
    );
  } else {
    print("Restart your MCP client (or yaw-mcp) to stop loading it.");
  }
  return { exitCode: 0 };
}

// --- tools ------------------------------------------------------------------
//
// The review surface for tool-surface pins (tool-pins.ts). Purely file based:
// nothing is spawned and nothing is fetched, so what is shown is what the
// SESSIONS recorded -- this command never asks a server for its tools itself.
// Tool names are upstream-written text and go through displayArg; no
// description or schema is ever printed (none is stored).

async function runTrustTools(opts: TrustCommandOptions): Promise<TrustCommandResult> {
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => err(`${s}\n`);
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const storePath = toolPinsPath(home);

  // The opt-out changes what every line below means, like the trust bypass on
  // --list: with it set no session records or reports anything, so the store
  // is a snapshot of whenever it was last on. stderr, so stdout still parses.
  const enabled = isToolPinningEnabled(env);
  if (!enabled && !opts.json) {
    printErr(
      `yaw-mcp trust tools: warning -- ${TOOL_PINS_ENV} is off, so running sessions neither record nor report tool-surface changes. What is shown here is what was recorded before it was turned off.`,
    );
  }

  const store = await readToolPins(home, { quiet: true });
  // A store read as empty because the FILE was ignored is not "nothing
  // recorded": say so, or "no pin recorded for gh" reads as a clean bill for a
  // server a corrupt store may well have a real (ignored) pin for. stderr only
  // (stdout is the --json document); the reason is also carried in the JSON
  // payloads below.
  if (store.ignored !== undefined) {
    printErr(
      `yaw-mcp trust tools: warning -- ${storePath} was ignored (${store.ignored}); no pins are being read or reported until it is fixed.`,
    );
  }
  const ignored = store.ignored;
  const accepting = opts.all === true || opts.accept !== undefined;
  const namespace = accepting ? opts.accept : opts.namespace;
  if (namespace !== undefined && !Object.hasOwn(store.servers, namespace)) {
    const msg = `no pin recorded for ${namespace} -- a server is pinned the first time a session loads it`;
    if (opts.json) out(`${JSON.stringify({ ok: false, storePath, enabled, error: msg })}\n`);
    else printErr(`yaw-mcp trust tools: ${msg}`);
    return { exitCode: 1 };
  }
  const drift = listToolDrift(store, namespace);

  if (!accepting) {
    if (opts.json) {
      out(
        `${JSON.stringify({
          storePath,
          enabled,
          ...(ignored !== undefined ? { ignored } : {}),
          drift: drift.map((d) => ({
            namespace: d.namespace,
            configKey: d.configKey,
            pinnedAt: d.pinnedAt,
            observedAt: d.observedAt,
            added: d.diff.added,
            removed: d.diff.removed,
            changed: d.diff.changed,
          })),
        })}\n`,
      );
      return { exitCode: 0 };
    }
    if (drift.length === 0) {
      print(
        namespace === undefined
          ? "No tool-surface changes pending."
          : `No tool-surface changes pending for ${namespace}.`,
      );
      return { exitCode: 0 };
    }
    for (const d of drift) {
      print(`${displayArg(d.namespace)}  (${formatDiffCounts(d.diff)})`);
      print(`  pinned:   ${displaySafe(d.pinnedAt)}`);
      print(`  observed: ${displaySafe(d.observedAt)}  (launch config ${displaySafe(d.configKey)})`);
      for (const name of d.diff.added) print(`  + ${displayArg(name)}`);
      for (const name of d.diff.removed) print(`  - ${displayArg(name)}`);
      for (const name of d.diff.changed) print(`  ~ ${displayArg(name)}`);
      print("");
    }
    print("+ added, - removed, ~ changed (description, input schema or annotations).");
    print("Nothing is blocked. Read a changed tool's description before accepting it.");
    print(
      drift.length === 1
        ? `Accept with: yaw-mcp trust tools --accept ${displayArg(drift[0].namespace)}`
        : "Accept with: yaw-mcp trust tools --accept <namespace>   (or --accept --all)",
    );
    return { exitCode: 0 };
  }

  // Accept. No prompt: the flag is the consent (this must work from a script
  // and from a pane with no TTY), and what it accepts is exactly the surface
  // the read above found -- a server that changed AGAIN in between is skipped
  // (the `expect` map), never pinned unseen.
  if (drift.length === 0) {
    if (opts.json) out(`${JSON.stringify({ ok: true, storePath, enabled, accepted: [], skipped: [] })}\n`);
    else print(namespace === undefined ? "Nothing to accept." : `Nothing to accept for ${namespace}.`);
    return { exitCode: 0 };
  }
  const expect = new Map(drift.map((d) => [acceptExpectKey(d.namespace, d.configKey), d.observedHash]));
  let result: Awaited<ReturnType<typeof acceptToolPins>>;
  try {
    result = await acceptToolPins(namespace === undefined ? "all" : [namespace], {
      home,
      now: opts.now,
      expect,
      lock: opts.toolPinsLock,
    });
  } catch (e) {
    const msg = `could not update ${storePath}: ${e instanceof Error ? e.message : String(e)} -- nothing was accepted`;
    if (opts.json) out(`${JSON.stringify({ ok: false, storePath, enabled, error: msg })}\n`);
    else printErr(`yaw-mcp trust tools: ${displaySentence(msg)}`);
    return { exitCode: 1 };
  }
  // A record the read above showed that is gone by the time the lock is held
  // (another terminal accepted it, or the server went back to its pin) is
  // simply in neither list: there is nothing left to accept for it.
  const exitCode = result.skipped.length > 0 ? 1 : 0;
  if (opts.json) {
    out(
      `${JSON.stringify({
        ok: exitCode === 0,
        storePath,
        enabled,
        accepted: result.accepted.map((a) => ({
          namespace: a.namespace,
          configKey: a.configKey,
          sha256: a.hash,
          added: a.diff.added,
          removed: a.diff.removed,
          changed: a.diff.changed,
        })),
        skipped: result.skipped,
      })}\n`,
    );
    return { exitCode };
  }
  for (const a of result.accepted) {
    print(`Accepted ${displayArg(a.namespace)} (${formatDiffCounts(a.diff)})`);
    print(`  pinned to sha256 ${a.hash}`);
  }
  for (const s of result.skipped) {
    printErr(
      `yaw-mcp trust tools: ${displayArg(s.namespace)} ${s.reason} -- NOT accepted. Re-run \`yaw-mcp trust tools\` to see the new change.`,
    );
  }
  if (result.accepted.length === 0 && result.skipped.length === 0) print("Nothing to accept.");
  if (result.accepted.length > 0) {
    print(`  recorded in ${displaySafe(result.path)}`);
    print("Running sessions drop the warning at their next mcp_connect_* call.");
  }
  return { exitCode };
}

// --- prompt -----------------------------------------------------------------

// The TTY verdict for all three prompts is the shared isInteractivePrompt
// (readline-question.ts): both ends a TTY, judged on the injected streams
// (opts.io) before process.std*, with the isTTY and promptAnswer test hooks
// first. This file's own copy of it is where that rule came from.

/** The reader all three trust prompts hand askYesNo in place of its readline
 *  default; askYesNo still owns the promptAnswer short-circuit and the
 *  trimmed, lower-cased answer. The approval prompt is [y/N] -- only an
 *  explicit y/yes proceeds, so a bare Enter (or ^D, or a stray keystroke)
 *  leaves the file unapproved. The two build prompts in offerGitBuild are
 *  [Y/n]: a bare Enter proceeds there, and ^D does not.
 *
 *  Routed through tty-reader.ts's raw-mode reader -- the one `secrets` reads
 *  its prompts with -- rather than node:readline so the confirmation prompts
 *  of those two commands behave identically: control bytes are dropped
 *  instead of buffered and echoed, which is what stops an arrow key at this
 *  prompt from repainting the screen AND leaving an invisible byte in the
 *  answer ("\x1by" is not "y", so the approval silently flipped to a
 *  decline). Every other command's prompt still reads through node:readline
 *  (readline-question.ts).
 *
 *  null = ^C, handed on as QUESTION_CANCELLED -- the value askYesNo's default
 *  reader produces for the same keystroke -- so the grant path can tell "the
 *  user left" (exit 130, like every secrets prompt) from "the user said no"
 *  (exit 1, Aborted). Folding ^C into "" used to make both exit 1.
 *
 *  ANSWER_EOF = ^D, handed on as QUESTION_EOF, again the default reader's
 *  value for it. It used to come back as "", which the approval prompt read
 *  as no but both [Y/n] build prompts read as the bare Enter that means yes:
 *  ^D ran the repo's install/build scripts. */
async function readTrustAnswer(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  question: string,
): Promise<string | QuestionCancelled | QuestionEof> {
  const answer = await readAnswerFromTTY(input, output, question);
  if (answer === null) return QUESTION_CANCELLED;
  return answer === ANSWER_EOF ? QUESTION_EOF : answer;
}
