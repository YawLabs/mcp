import { parseAuditArgs, runAudit } from "./audit-cmd.js";
import { parseBundlesArgs, runBundlesCommand } from "./bundles-cmd.js";
import { parseCallArgs, runCall } from "./call-cmd.js";
import { clientChoices } from "./client-aliases.js";
import { readClientEnv } from "./client-config.js";
import { parseCompletionArgs, runCompletion } from "./completion-cmd.js";
import { runComplianceCommand } from "./compliance-cmd.js";
import { loadYawMcpConfig } from "./config-loader.js";
import { parseDoctorArgs, runDoctor } from "./doctor-cmd.js";
import { parseFoundryArgs, runFoundryExport } from "./foundry-cmd.js";
import { parseHealArgs, runHeal } from "./heal-cmd.js";
import { parseImportArgs, runImport } from "./import-cmd.js";
import { parseInitArgs, runInit } from "./init-cmd.js";
import { parseInstallArgs, parseUninstallArgs, runInstall, runUninstall } from "./install-cmd.js";
import { parseAddArgs, parseListArgs, parseRemoveArgs, runAdd, runList, runRemove } from "./local-add-cmd.js";
import { parseSetArgs, parseToggleArgs, runEnableDisable, runSet } from "./local-set-cmd.js";
import { log, setLogSurface } from "./logger.js";
import { parseLogsArgs, parseStatsArgs, runLogs, runStats } from "./logs-cmd.js";
import { parsePolicyArgs, runPolicy } from "./policy-cmd.js";
import { parseResetLearningArgs, RESET_LEARNING_USAGE, runResetLearning } from "./reset-learning-cmd.js";
import { parseSearchArgs, runSearch } from "./search-cmd.js";
import { parseSecretsArgs, runSecrets } from "./secrets-cmd.js";
import { decideServeMode } from "./serve-gate.js";
import { ConnectServer } from "./server.js";
import { parseShareArgs, runShare } from "./share-cmd.js";
import { registerShutdownTriggers, runShutdown } from "./shutdown-triggers.js";
import { parseSidecarsArgs, runSidecarsInstall } from "./sidecars-cmd.js";
import { parseStatusArgs, runStatus } from "./status-cmd.js";
import { retiredSubcommandReplacement, suggestFlag, suggestSubcommand } from "./subcommands.js";
import { parseTrustArgs, runTrust } from "./trust-cmd.js";
import { parseTryArgs, parseTryCleanupArgs, runTry, runTryCleanup } from "./try-cmd.js";
import { parseUpdateArgs, runUpdate } from "./update-cmd.js";
import { parseUpgradeArgs, runUpgrade } from "./upgrade-cmd.js";

// The known-subcommand / flag-alias dispatch table and the did-you-mean
// helpers (suggestSubcommand / suggestFlag) live in ./subcommands.js (a
// side-effect-free module) so the completion test can import the
// ground-truth dispatch table, and the suggestion logic can be unit
// tested, without booting this dispatcher.

declare const __VERSION__: string;

/** Column the help block's right-hand text starts at, and the width it wraps
 *  to. Both are properties of the two-column layout the whole block is written
 *  in, so a derived list has to respect them rather than run past the edge. */
const HELP_INDENT = " ".repeat(29);

/** Wrap a comma-separated list to the help block's text column.
 *
 *  The client list is DERIVED (`clientChoices`), not a literal, so it grows
 *  when a client or an alias lands -- and a literal that did not grow was
 *  simply FALSE: it named six clients while the parser accepted more. Wrapping
 *  here keeps the derivation and the layout: a further name wraps instead of
 *  soft-wrapping back to column 0 and breaking the two columns. */
function wrapHelpList(parts: readonly string[], width = 80): string {
  const lines: string[] = [];
  let current = "";
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    const piece = last ? part : `${part},`;
    const candidate = current === "" ? piece : `${current} ${piece}`;
    // +1 for the sentence's own full stop on the final line.
    if (HELP_INDENT.length + candidate.length + (last ? 1 : 0) > width && current !== "") {
      lines.push(current);
      current = piece;
    } else {
      current = candidate;
    }
  });
  lines.push(current);
  return lines.join(`\n${HELP_INDENT}`);
}

// Shared dispatch tail for the subcommand runners. Every `runX(...)`
// returns either a `{ exitCode }` result or a bare number; this funnels
// the promise through a single `.catch()` so a rejection (e.g.
// `runSecrets` on a corrupt vault) prints a clean
// `yaw-mcp <cmd>: <message>` to stderr and exits 1, instead of dumping a
// raw Node stack and bypassing the 2-for-usage / 1-for-error convention.
function dispatch(cmd: string, p: Promise<{ exitCode: number } | number>): void {
  // IMPORTANT: do NOT call process.exit() synchronously here. A bare
  // process.exit() force-flushes the event loop and can TRUNCATE buffered
  // stdout when the consumer is a slow pipe (e.g. `yaw-mcp doctor --json
  // | jq ...` on a large bundle, or `yaw-mcp audit --json | tee
  // ...`). Setting process.exitCode and returning lets Node drain
  // pending writes on its own; once the runner promise settles AND
  // stdout/stderr finish flushing, the process exits naturally with the
  // requested code. The runner has already awaited every print/write it
  // owns by the time the promise resolves, so no further awaits are
  // needed here.
  p.then((r) => {
    process.exitCode = typeof r === "number" ? r : r.exitCode;
  }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`yaw-mcp ${cmd}: ${msg}\n`);
    process.exitCode = 1;
  });
}

/** Parse result shape shared by every subcommand parser below. `help` is
 *  absent on the parsers that have no --help of their own. `jsonError` is the
 *  plain message for the --json stdout document, for a parser whose `error`
 *  is itself already JSON (secrets): without it the document would carry a
 *  JSON string inside its `error` field. */
type ParseResult<T> = { ok: true; options: T } | { ok: false; error: string; help?: boolean; jsonError?: string };

/** How run() lays out the --json argv-error document. "pretty" (2-space
 *  indent) is the shared default and matches the {ok:false} document `add`,
 *  `call` and `update` print for their runtime failures; "compact" is for a
 *  command whose every other --json envelope is one line (secrets). */
type JsonDocumentStyle = "pretty" | "compact";

/**
 * The parse-then-dispatch tail every `{ok}`-shaped subcommand shares: a
 * --help parse prints usage to stdout and exits 0, a real argv error goes to
 * stderr and exits 2, and anything else hands the options to the runner.
 *
 * Sets process.exitCode instead of calling process.exit(), for the SAME
 * reason dispatch() above and the top-level --help branch below do: a
 * synchronous exit force-flushes the event loop and can TRUNCATE a buffered
 * usage body when stdout is a slow pipe (`yaw-mcp install --help | less`).
 * This was open-coded in 13 branches, every one of which called
 * process.exit() right after the write -- the hazard the rest of the file
 * takes care to avoid. Returning lets Node drain the write and exit on its
 * own with the requested code.
 */
function run<T>(
  cmd: string,
  parsed: ParseResult<T>,
  runner: (options: T) => Promise<{ exitCode: number } | number>,
  jsonStyle: JsonDocumentStyle = "pretty",
): void {
  if (!parsed.ok) {
    if (parsed.help || !process.argv.includes("--json")) {
      (parsed.help ? process.stdout : process.stderr).write(`${parsed.error}\n`);
      process.exitCode = parsed.help ? 0 : 2;
      return;
    }
    // An argv error under --json still gets a DOCUMENT: a script piping stdout
    // to a parser must not receive zero bytes on a usage failure. The usage
    // body keeps going to stderr unchanged (the human-readable side), and the
    // exit code stays 2. Detected from argv rather than the parsed options
    // because a parser that rejected `--json` itself (or one that never
    // consumes it) must still be able to report in kind.
    const doc = { ok: false, error: parsed.jsonError ?? parsed.error, exitCode: 2 };
    process.stdout.write(`${jsonStyle === "compact" ? JSON.stringify(doc) : JSON.stringify(doc, null, 2)}\n`);
    process.stderr.write(`${parsed.error}\n`);
    process.exitCode = 2;
    return;
  }
  dispatch(cmd, runner(parsed.options));
}

// Subcommand dispatcher. `yaw-mcp` with no args (or with flags only) runs as
// the MCP server. Known subcommands branch off before the server is ever
// constructed, so `compliance`, `install`, and `doctor` never open a stdio
// transport. There is no auth gate to branch around: the hosted backend is
// retired, YAW_MCP_TOKEN is a dead legacy key (see internal-secret-env.ts),
// and every subcommand here is local-only.
const subcommand = process.argv[2];

// Every client env var, read by ONE reader and threaded into the three verbs
// this file feeds it to: install, uninstall and import. Their runners never
// read it themselves, so a test that calls one directly stays hermetic and
// cannot inherit a wrapper's env. `readClientEnv` is the single reader of
// these names (empty counts as UNSET, one rule in one place); three
// hand-rolled copies of that rule is how two commands came to disagree about
// whether an empty CLAUDE_CONFIG_DIR relocates anything.
//
// Those three are not the only consumers. doctor, try, heal and add's
// "nothing is wired" probe call `readClientEnv` inside their own runners,
// against the `env` option they are handed (doctor-cmd.ts, try-cmd.ts,
// heal-entries.ts, local-add-cmd.ts) -- same reader, different call site.
//
// Called from inside the three branches, not at the top of the dispatcher: a
// bare `yaw-mcp` (server mode; there is no `serve` verb) -- the one
// invocation every MCP client makes -- does no client
// config work in this file. (The server is not env-blind for all that: its
// startup heal pass reads these names through heal-entries.ts.) Only one
// branch runs per process, so this is still one read per invocation.
const clientEnvForVerb = (): ReturnType<typeof readClientEnv> => readClientEnv(process.env);

// Any subcommand at all means a person at a terminal, not a client speaking
// JSON-RPC -- the server launch is the one invocation with NO first argument
// (see the else branch at the bottom). Told here rather than inferred inside
// logger.ts, because only the dispatcher knows which of the two this process
// is. Structured records stop being written as raw JSON envelopes over the
// command's own report; warnings and errors survive as plain sentences, and
// YAW_MCP_LOG_LEVEL (not the unprefixed LOG_LEVEL, which only sets the level)
// restores the exact structured stream for support.
if (subcommand !== undefined) setLogSurface("cli");

if (subcommand === "compliance") {
  dispatch("compliance", runComplianceCommand(process.argv.slice(3)));
} else if (subcommand === "audit") {
  run("audit", parseAuditArgs(process.argv.slice(3)), runAudit);
} else if (subcommand === "foundry") {
  // Plain shared tail: parseFoundryArgs sets `help: true` on --help like every
  // other parser here. This branch used to re-derive help by comparing the
  // error against FOUNDRY_USAGE and spread that verdict OVER the parser's
  // flag, so the flag was dead and any byte of drift between the two strings
  // sent `foundry --help` to stderr with exit 2.
  run("foundry", parseFoundryArgs(process.argv.slice(3)), runFoundryExport);
} else if (subcommand === "install") {
  // Rides the shared parse-then-dispatch tail, --help included:
  // parseInstallArgs signals it as `{ ok: false, error: USAGE, help: true }`
  // like parseUninstallArgs, so run() prints the usage to stdout with exit 0
  // (via process.exitCode -- the usage is multi-KB and must drain).
  const clientEnv = clientEnvForVerb();
  run("install", parseInstallArgs(process.argv.slice(3)), (options) =>
    runInstall({ ...options, claudeConfigDir: clientEnv.claudeConfigDir, clientEnv }),
  );
} else if (subcommand === "uninstall") {
  // Rides the shared parse-then-dispatch tail, as `install` above does.
  //
  // The env comes from the ONE reader above, not from a read of its own. It
  // matters as much on the subtract side -- under a Yaw Mode overlay the entry
  // lives in the wrapper's dir, and an uninstall that ignored the redirect
  // would report "nothing to do" while the real entry stayed wired.
  const clientEnv = clientEnvForVerb();
  run("uninstall", parseUninstallArgs(process.argv.slice(3)), (options) =>
    runUninstall({ ...options, claudeConfigDir: clientEnv.claudeConfigDir, clientEnv }),
  );
} else if (subcommand === "doctor") {
  // Argv parsing lives in doctor-cmd.ts (parseDoctorArgs) like every sibling
  // subcommand's, so the completion / help tests can import it -- importing
  // THIS file to test the branch is impossible, since the dispatcher runs at
  // import time. The branch is now just the shared parse-then-dispatch tail.
  run("doctor", parseDoctorArgs(process.argv.slice(3)), runDoctor);
} else if (subcommand === "heal") {
  run("heal", parseHealArgs(process.argv.slice(3)), runHeal);
} else if (subcommand === "reset-learning") {
  const parsed = parseResetLearningArgs(process.argv.slice(3));
  if (parsed.kind === "help") {
    process.stdout.write(`${RESET_LEARNING_USAGE}\n`);
    process.exitCode = 0;
  } else if (parsed.kind === "error") {
    process.stderr.write(`${parsed.error}\n`);
    process.exitCode = 2;
  } else {
    // parsed.options, not (): this branch is hand-rolled rather than riding the
    // generic run(...) tail, and calling with no arguments dropped the --force
    // the parser had just accepted -- leaving the confirmation gate with no
    // working bypass, so the command could not be used off a TTY at all.
    dispatch("reset-learning", runResetLearning(parsed.options));
  }
} else if (subcommand === "sidecars") {
  run("sidecars", parseSidecarsArgs(process.argv.slice(3)), runSidecarsInstall);
} else if (subcommand === "bundles") {
  run("bundles", parseBundlesArgs(process.argv.slice(3)), runBundlesCommand);
} else if (subcommand === "completion") {
  run("completion", parseCompletionArgs(process.argv.slice(3)), runCompletion);
} else if (subcommand === "upgrade") {
  run("upgrade", parseUpgradeArgs(process.argv.slice(3)), runUpgrade);
} else if (subcommand === "update") {
  run("update", parseUpdateArgs(process.argv.slice(3)), runUpdate);
} else if (subcommand === "share") {
  run("share", parseShareArgs(process.argv.slice(3)), runShare);
} else if (subcommand === "try") {
  run("try", parseTryArgs(process.argv.slice(3)), runTry);
} else if (subcommand === "try-cleanup") {
  run("try-cleanup", parseTryCleanupArgs(process.argv.slice(3)), runTryCleanup);
} else if (subcommand === "add") {
  run("add", parseAddArgs(process.argv.slice(3)), runAdd);
} else if (subcommand === "remove") {
  run("remove", parseRemoveArgs(process.argv.slice(3)), runRemove);
} else if (subcommand === "import") {
  // Same one reader. It matters as much on the READ side -- under a Yaw Mode
  // overlay the servers to import live in the wrapper's dir, and an import
  // that ignored the redirect would report the user has none.
  const clientEnv = clientEnvForVerb();
  run("import", parseImportArgs(process.argv.slice(3)), (options) =>
    runImport({ ...options, claudeConfigDir: clientEnv.claudeConfigDir, clientEnv }),
  );
} else if (subcommand === "init") {
  // detect -> import --all -> install --detected in one run, so it reads and
  // writes the same client files those two verbs do and takes the env from
  // the same one reader.
  const clientEnv = clientEnvForVerb();
  run("init", parseInitArgs(process.argv.slice(3)), (options) =>
    runInit({ ...options, claudeConfigDir: clientEnv.claudeConfigDir, clientEnv }),
  );
} else if (subcommand === "call") {
  // Under --json every failure leaves ONE {ok:false,error,exitCode} document
  // on stdout, in run()'s pretty layout: run() above writes it for an argv
  // error, and runCall writes it for its own (bad JSON arguments, unknown
  // server or tool, a policy refusal, a connect failure, a rejection). A tool
  // that answers with isError is not one of those: its stdout is the raw MCP
  // envelope, as on success (no `ok` field; isError:true, exit 1).
  run("call", parseCallArgs(process.argv.slice(3)), runCall);
} else if (subcommand === "search") {
  run("search", parseSearchArgs(process.argv.slice(3)), runSearch);
} else if (subcommand === "set") {
  run("set", parseSetArgs(process.argv.slice(3)), runSet);
} else if (subcommand === "enable" || subcommand === "disable") {
  // enable/disable share the WRITER with `set` -- they ARE `isActive=<bool>`,
  // and one target resolution is one thing to keep in step with `remove` --
  // but NOT the parser. parseSetArgs requires at least one `key=value`, so
  // routing these through it rejected every legitimate invocation of both
  // verbs with the wrong usage text.
  run(subcommand, parseToggleArgs(process.argv.slice(3), subcommand === "enable"), runEnableDisable);
} else if (subcommand === "list") {
  run("list", parseListArgs(process.argv.slice(3)), runList);
} else if (subcommand === "status") {
  // The one poll-safe snapshot command. It reads and never writes, so unlike
  // every neighbour here it is safe for a GUI to spawn on a timer -- see the
  // contract at the top of status-cmd.ts.
  run("status", parseStatusArgs(process.argv.slice(3)), runStatus);
} else if (subcommand === "logs") {
  // The two readers of the local call ledger (call-ledger.ts). Read-only, like
  // status: the ledger is written by the server process, never by these.
  run("logs", parseLogsArgs(process.argv.slice(3)), runLogs);
} else if (subcommand === "stats") {
  run("stats", parseStatsArgs(process.argv.slice(3)), runStats);
} else if (subcommand === "secrets") {
  // Compact: every other `secrets --json` envelope is one line, and the parser
  // hands the plain message over as `jsonError` (its `error` is the stderr
  // envelope), so stdout reads {"ok":false,"error":"<message>","exitCode":2}.
  run("secrets", parseSecretsArgs(process.argv.slice(3)), runSecrets, "compact");
} else if (subcommand === "trust") {
  run("trust", parseTrustArgs(process.argv.slice(3)), runTrust);
} else if (subcommand === "policy") {
  run("policy", parsePolicyArgs(process.argv.slice(3)), runPolicy);
} else if (subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
  process.stdout.write(`
  yaw-mcp -- one install, every MCP server, managed from one place.

  Quickstart:
    1. Install yaw-mcp      yaw-mcp install claude-code
    2. Verify setup         yaw-mcp doctor
    3. Add a server         yaw-mcp add <slug>   (browse https://yaw.sh/mcp/catalog/)

  Setup (connect a client to yaw-mcp):
    init                     One-command onboarding: detect the clients on this
                             machine, adopt the servers they already have
                             (\`import --all\`), offer to move their inline
                             credentials into the vault, and wire yaw-mcp into
                             each one (\`install --detected\`). Removes nothing
                             from a client unless you pass --remove-originals.
                             --dry-run, --json, --yes, --no-vault, --force,
                             --repair, --skip.
    install <client>         Connect one MCP client to yaw-mcp. This wires the
                             aggregator into the client; it does NOT add a
                             server (for that, see \`add\` below). <client> is
                             one of: ${wrapHelpList(clientChoices("install"))}.
                             For codex-cli it also adds
                             mcp_optional_startup_grace_ms = 0 to config.toml
                             when the file lacks it, even on a re-run over an
                             entry that is already correct, and leaves a value
                             you set alone (\`install --help\` has the rest).
    install --list           Show every MCP client config location on this
                             machine and whether yaw-mcp is wired into each.
                             The STATUS column is about YAW-MCP, not about the
                             client, and about the one server list that row
                             reads in its file (Claude Code's user and local
                             rows read the same .claude.json, each its own
                             list): \`installed\` means yaw-mcp is in that list,
                             \`other-entries\` that the list holds other
                             servers, \`no-entries\` that the file exists but
                             has no server in that list, \`not installed\` that
                             the file is absent, \`legacy: <key>\` that the only
                             yaw-mcp wiring there is a pre-rename entry,
                             \`malformed\` that the file does not parse,
                             \`not loading (comments or trailing commas)\`
                             that the file parses for yaw-mcp but its client
                             reads it as invalid JSON and so loads no server
                             from it, whatever the list holds,
                             \`unreadable: <reason>\` that its bytes could not
                             be read, \`check failed: <reason>\` that the file
                             was read but yaw-mcp's own check of that list
                             threw (a bug to report), and
                             \`not supported yet\` that yaw-mcp
                             cannot configure that client on this OS. An
                             \`installed\` or \`legacy\` row can add \`(other
                             drive case)\`, for a Claude Code local-scope entry
                             an older version left under the other
                             drive-letter spelling of this directory. An
                             \`installed\` row can also add \`(setting
                             missing)\` or \`(setting refused)\`: its file
                             lacks a top-level setting install adds (Codex
                             CLI's mcp_optional_startup_grace_ms), or sets it
                             to a value the client will not load, and a note
                             under the table says what to do. Read-only; no
                             writes.
    install --all            Install into every client yaw-mcp supports on this
                             OS. It plans from that list, not from a probe of
                             what you have installed (--list is the detecting
                             one), so it may create a config for a client that
                             is not on this machine.
    install --detected       Install into every client --list finds a config
                             file for -- --all, narrowed to the clients this
                             machine actually has.
    uninstall <client>       Unwire a client: removes the yaw-mcp entry (and,
                             for Claude Code and typed, the permissions.allow
                             grant they share -- kept, and named, while the
                             other still has its entry).
                             Your servers in bundles.json are untouched.

  Local servers (no account):
    add <slug>               Add an MCP server from the yaw.sh/mcp catalog to
                             your local ~/.yaw-mcp/bundles.json so yaw-mcp loads
                             it. Pass required env with --env KEY=value.
    add --git <url>[#ref]    Build a TypeScript MCP server from a git repo you
                             can read (private ones too) and pin its commit.
                             npm, pnpm and yarn repos; your own git auth.
    import <client>          Adopt the MCP servers a client already has into
                             your bundles.json, so yaw-mcp serves the servers
                             you already had instead of starting empty. The
                             client keeps launching them itself until you say
                             otherwise, so this offers to remove the originals
                             (never silently). A server bundles.json already
                             has in another form is asked about first, and
                             off a terminal needs --force. --dry-run, --scope,
                             --remove-originals, --keep-originals, --force.
                             An inline credential is offered to the vault
                             before it is written (--yes / --no-vault).
    import --all             The same, from every detected client at once, as
                             one merged plan: a server two clients share is
                             imported once, and one they define differently is
                             reported as a conflict (first kept, never merged).
    remove <slug>            Remove a server (by slug, namespace or name) from
                             bundles.json. Shows the server and the command it
                             launches, then confirms; --force skips the prompt
                             (and is required when there is no TTY to ask on).
    search [<text>]          Search the public catalog by name, tag, category
                             or description, and show what each match needs
                             before you add it. --json, --limit <n>.
    set <target> k=v ...     Change per-server fields in bundles.json without
                             hand-editing it: isActive, pinned, runtime,
                             connectTimeoutMs, description, env.KEY, and
                             headers.NAME on a remote server. \`env.KEY
                             --secret\` / \`headers.NAME --secret\` stores the
                             value in the vault and writes the reference.
                             \`pinned=true\` exempts a server from the idle
                             reaper -- worth it when the server is expensive
                             to start and a re-spawn costs more than the
                             memory it frees. Comments in the file survive.
                             --json for JSON.
    enable <target>          Mark a server loadable ("isActive": true).
    disable <target>         Keep a server out of the loaded set without
                             removing it, and without dropping its stored env.
    list                     List the servers yaw-mcp loads locally.
    call <ns> <tool> [json]  Call ONE tool on ONE configured server and print
                             the result, so a shell script, a git hook or a
                             non-MCP agent loop can reach your servers without
                             speaking MCP. The server is spawned for the call
                             and torn down again. Honours the same policy a
                             proxied call gets: a disabled server, a profile
                             block, the compliance floor, \`blockedTools\` and
                             the server's tool policy all refuse it, and a
                             confirm-tier tool asks [y/N] on the terminal.
                             --args, --args-stdin, --json.
    trust                    Approve this project's .yaw-mcp/bundles.json so
                             yaw-mcp loads it. A project file is usually
                             committed to the repo and every server in it is
                             a command yaw-mcp spawns AS YOU, so an unapproved
                             one is ignored (your user-global bundles.json
                             still loads). Shows the exact commands before
                             asking. \`--list\` / \`--revoke\` manage approvals.
                             \`trust tools [<ns>]\` shows servers whose tool
                             names, descriptions or schemas changed since
                             yaw-mcp first saw them (a warning, nothing is
                             blocked); \`trust tools --accept <ns>|--all\`
                             accepts the change.
    policy show [<ns>]       Show each server's effective tool policy -- the
                             blocked tools, allow-list, read-only mode and
                             confirm tier -- with the scope and file every
                             rule comes from. --json for JSON.
    policy set <ns> <rule>   Edit it: \`read-only [on|off]\`, \`allow <tool..>\`,
                             \`block <tool..>\` or \`confirm on|off\`. --scope
                             global|project|local picks the config.json
                             (global by default), --remove takes tools back
                             off a list. Restart your MCP client afterwards.
    try <slug>               Wire a one-off trial of a catalog MCP server
                             directly into your AI client (bypassing yaw-mcp).
                             No account needed; expires after --ttl (default
                             1h). Doctor GCs it after.
    try-cleanup <slug>       Remove a wired trial early.

  Inspection:
    status                   One read-only snapshot: servers loaded, which are
                             active and graded, whether the secret vault is
                             locked, and cross-session call counts. Writes
                             nothing and makes no network call, so a GUI can
                             poll it. \`--json\` is the machine-readable form.
    logs                     Show the tool calls yaw-mcp proxied, newest last,
                             from the local call ledger: server, tool, outcome,
                             duration and result size, plus policy refusals
                             and server loads and unloads. Argument values and
                             results are never recorded. --server, --tool,
                             --errors, --since, --limit, --json, --follow.
    stats                    Summarize that ledger per server: calls, error
                             rate, p50/p95 latency and the most-used tools.
                             --since <dur> (default 7d), --json.
    doctor                   Diagnose setup: config, clients, learning,
                             upgrade, flaky-namespace reliability rollup.
    bundles [list|match]     Browse curated multi-server bundles. \`list\` shows
                             all; \`match\` partitions against your enabled
                             local servers (ready vs. partially installed).

  Maintenance:
    heal                     Re-point client entries whose launch file no
                             longer exists -- what an app upgrade leaves
                             behind when it deletes the directory the entry
                             named. Only touches an oam entry that points
                             into an @yawlabs/mcp package tree and whose
                             launch file is missing (or not a file) -- a
                             hand-written entry of that shape included. Runs
                             automatically at startup; this is the manual
                             form.
    upgrade                  Show (or --run) the command that moves
                             @yawlabs/mcp to the latest version. On a Yaw
                             Terminal machine a global install goes to the
                             version Yaw bundles instead, up or down;
                             --latest overrides.
    update [<name>]          Move git servers (add --git) to the commit their
                             branch points at now, building it beside the
                             current one; a failed build changes nothing.
                             --check only asks the remote. --to <sha> goes
                             back to a kept build. Not yaw-mcp itself: that
                             is \`upgrade\`.
    share <name>             Print the one-line add --git command coworkers
                             paste to install a git server you run, and the
                             secrets they will be asked for. Never prints env
                             values or local paths. --pin for the exact commit.
    sidecars install         Install your servers into ~/.yaw-mcp/sidecars so
                             they run from one known version. Worth doing on
                             either runtime: yaw-mcp starts an npx server
                             from a copy already on disk (oam, or node when
                             oam is not hosting it), which cannot re-resolve
                             \`@latest\` the way npx did. Re-run to move them
                             forward; \`doctor\` shows the version each one is
                             on.
    reset-learning           Delete ~/.yaw-mcp/state.json: cross-session
                             learning, plus the cached tool lists, pack
                             history and pre-warm failures kept in it.
    completion <shell>       Print a shell completion script for bash, zsh,
                             fish, or powershell. Redirect to your
                             completions directory to install.

  Secrets:
    secrets <action>         Manage the local encrypted secret vault: set,
                             get, list, remove, unlock, lock, rotate, reset,
                             audit, recover, recovery.
                             Reference a stored value from any server's env
                             as \${secret:NAME}.

  Other:
    compliance <target>      Run the compliance suite against an MCP server
                             (88 tests on 2025-11-25, 103 on 2026-07-28) and
                             print the grade.
    audit <namespace>        Run the compliance suite against a stdio server
                             from your bundles.json and cache its A-F grade in
                             ~/.yaw-mcp/grades.json (shown in \`list\` + the
                             Yaw Terminal MCP panel).
    foundry export           MAINTAINER. Fold the opt-in dispatch harvest
                             (~/.yaw-mcp/foundry.jsonl, written only while
                             YAW_MCP_FOUNDRY is on) into the routing-regression
                             corpus the test gate replays. Needs a local
                             bundles.json for the server-catalog snapshot.
    help, --help, -h         Show this help.
    --version, -V            Print yaw-mcp version.

  Running \`yaw-mcp\` with no subcommand starts the MCP server, loading your
  servers from ~/.yaw-mcp/bundles.json. It runs entirely on your machine --
  there is no account and no sign-in. Most read-only subcommands accept
  \`--json\` for machine-readable output. Run \`yaw-mcp <subcommand> --help\`
  for per-subcommand flag details.

  Environment variables:
    Every "Set to \`0\`" opt-out below reads \`0\` or \`false\`, in any case,
    with surrounding whitespace ignored (cmd.exe's \`set VAR=0 && yaw-mcp\`
    keeps the space before \`&&\`, and still disables). Any other value --
    unset, empty, \`1\`, \`no\`, \`off\` -- leaves that feature on.

    YAW_MCP_STDIO                 Set to \`1\` to run the stdio MCP server even
                               when stdin is a terminal. A bare \`yaw-mcp\` on a
                               TTY prints what the command is and stops,
                               because no client is there to speak JSON-RPC;
                               this forces it to serve anyway (piping requests
                               in by hand, or a supervisor that spawns it under
                               a PTY). A client launch uses a pipe and is
                               unaffected either way.
    YAW_MCP_PROTOCOL              Which MCP protocol eras the stdio server
                               serves. \`auto\` (default) serves both: a
                               client that opens with server/discover gets
                               2026-07-28, one that opens with initialize gets
                               the 2025 protocol. \`legacy\` serves 2025 only
                               and answers server/discover method-not-found,
                               so a probing client falls back to initialize
                               (the server side of Claude Code's
                               MCP_PROTOCOL_NEGOTIATION=legacy).
    YAW_MCP_SERVER_CAP            Max concurrently active servers (default 6).
    YAW_MCP_TOOL_TOKEN_CAP        Ceiling on the ESTIMATED tokens of the loaded
                               tool surface, checked alongside SERVER_CAP
                               (default: off).
    YAW_MCP_MIN_COMPLIANCE        Minimum grade to auto-activate (A|B|C|D|F).
    YAW_MCP_AUTO_LOAD             Auto-activate the namespaces of the highest-
                               ranked recurring pack at startup, subject to
                               SERVER_CAP (default: off).
    YAW_MCP_AUTO_ACTIVATE         Set to \`0\` to disable discover's auto-activate
                               gate (default: a clearly-winning server is
                               activated in the same call).
    YAW_MCP_AUTO_UPGRADE          Set to \`0\` to disable the background
                               self-upgrade check at server startup (default:
                               stale global installs are upgraded in the
                               background -- npm, pnpm, and bun globals alike).
                               The check asks registry.npmjs.org regardless
                               of npm's configured registry; behind a lagging
                               mirror, set this to \`0\`. On a Yaw Terminal
                               machine a global install is checked against
                               the version Yaw bundles instead, with no
                               registry request: one behind it is moved up
                               to it, and \`0\` turns that off too.
    YAW_MCP_AUTO_HEAL             Set to \`0\` to disable the startup pass that
                               re-points client entries whose launch file no
                               longer exists -- what an app upgrade leaves
                               behind when it deletes the directory the entry
                               named (default: on; it only rewrites an oam
                               entry that points into an @yawlabs/mcp package
                               tree AND whose launch file is missing or not a
                               file).
    YAW_MCP_CONFIG_RELOAD         Set to \`0\` to stop re-reading bundles.json
                               while the session runs, restoring the pre-0.81
                               behaviour where an edit takes effect only after
                               an MCP client restart (default: the file is
                               re-read at meta-tool boundaries, so \`yaw-mcp
                               add\` and \`enable\` land without a restart).
    YAW_MCP_PREWARM               Set to \`0\` to stop spawning servers at
                               startup to learn their tool lists. Learning
                               is rare -- the list persists, and is re-learned
                               only once it ages out -- but the session that
                               does it starts the upstream twice, here and
                               again for the activate that follows, which
                               matters if that startup is not idempotent
                               (takes a lock, binds a port, writes a login
                               audit event). Off, a server whose tools are
                               not already known advertises none of them
                               until you activate it; \`discover\` still
                               lists it (default: on).
    YAW_MCP_SIDECAR_REFRESH       Set to \`0\` to disable the background check
                               that keeps managed sidecars (\`yaw-mcp sidecars
                               install\`) current. When a managed tree exists,
                               a server start, at most once a day, probes the
                               npm registry for the packages configured to
                               float (\`@latest\` or no version) and, when one
                               is behind, runs an \`npm install\`/\`npm update\`
                               in the sidecars root in the background. Never
                               runs without a
                               managed tree; explicit pins and ranges are
                               never moved (default: on).
    YAW_MCP_TOOL_PINS             Set to \`0\` to stop pinning upstream tool
                               surfaces. By default yaw-mcp records a hash of
                               each server's tools (name, description, input
                               schema, annotations) the first time it loads it
                               and warns, without blocking, when a later
                               session sees them changed; review with
                               \`yaw-mcp trust tools\` (default: on).
    YAW_MCP_PRUNE_RESPONSES       Set to \`0\` to disable response pruning.
    YAW_MCP_CALL_LEDGER           Set to \`0\` to stop recording tool calls in
                               the local call ledger (~/.yaw-mcp/calls.jsonl),
                               the file \`yaw-mcp logs\` and \`yaw-mcp stats\`
                               read. A line holds metadata only -- server,
                               tool, outcome, duration, result size, client
                               name -- never argument values or results, and
                               the file stays on this machine (default: on).
    YAW_MCP_EXEC_CONCURRENCY      Calls a mcp_connect_exec \`{parallel}\` or
                               \`forEach\` step may run at once (default 4;
                               can only LOWER the built-in cap).
    YAW_MCP_MAX_RESULT_BYTES      Hard ceiling on ONE proxied tool result; over it
                               the reply is CUT and says so (default 100000,
                               \`0\` disables).
    YAW_MCP_TOOL_EXPOSURE         How much of the catalog tools/list advertises.
                               \`gateway\` (default) exposes the meta-tools
                               plus loaded servers only; \`lite\` (the default
                               when the client is typed-cli) exposes only
                               mcp_connect_exec / find_tool / read_tool plus
                               loaded servers; \`full\` restores the
                               pre-gateway behavior and inlines the whole
                               catalog. Set, it wins over the client default.
                               Re-read per call -- a change lands on the next
                               tools/list without a restart.
    YAW_MCP_ROUTE_EFFORT          How hard dispatch tries to break ranking ties
                               with the client LLM: \`off\` | \`auto\` |
                               \`aggressive\` (default auto). The dispatch
                               tool's \`routeEffort\` argument overrides this
                               per call. Needs a client that supports MCP
                               sampling (2025 protocol); without one it has
                               no effect.
    YAW_MCP_REWARD_GRADER         Set to \`1\` to OPT IN to the LLM reward
                               grader: uncertain dispatch outcomes get a
                               second opinion via client sampling. It spends
                               the client's LLM budget and adds a round-trip,
                               so it is off by default.
    YAW_MCP_IDLE_THRESHOLD        Non-matching tool calls a loaded server
                               tolerates before it is unloaded (default 10).
                               Bursty servers earn more patience on top of
                               this. The older name
                               MCP_CONNECT_IDLE_THRESHOLD is still read as a
                               fallback.
    YAW_MCP_DEFAULT_RUNTIME       Default runtime for local node/npx servers
                               (\`oam\` or \`node\`). Servers without a per-
                               server \`runtime\` use this; per-server
                               \`"runtime": "node"\` opts out. Same knob as
                               bundles.json top-level \`defaultRuntime\`
                               (env wins). Unset = oam when it is installed
                               and meets the minimum version, else node.
    YAW_MCP_INSTALL_NUDGE         Set to \`1\` to let discover suggest installing
                               a first-party server for a CLI you use heavily
                               (default: off; config \`installNudge: true\` is
                               the other switch -- either one enables it).
    YAW_MCP_VAULT_PASSPHRASE      Unlocks the local secret vault
                               (~/.yaw-mcp/secrets.json). REQUIRED for
                               spawn-time \${secret:NAME} substitution: a
                               server whose env references a secret fails to
                               start without it, rather than passing the
                               literal placeholder through. Set it in
                               yaw-mcp's OWN env (the \`env\` block of the
                               yaw-mcp entry in your MCP client config), not
                               in the upstream server's -- it is stripped
                               from every child env. A client that supports
                               MCP elicitation prompts for it instead; the
                               passphrase typed there is held for that
                               session only, and the unlock is remembered
                               (next entry). Manage entries with
                               \`yaw-mcp secrets\`; when it is set, \`secrets
                               reset\` keys the fresh vault it creates under it.
    YAW_MCP_VAULT_REMEMBER_DAYS   How many days this device remembers a vault
                               unlock (the vault KEY, sealed by your OS
                               account's credential store), so later sessions
                               do not ask for the passphrase. Default 7; a
                               whole number 0-365, more is capped at 365.
                               \`0\` turns it off, and so does an invalid value
                               (anything that is not a whole number), with a
                               warning. While an unlock is remembered, any
                               process running as you can obtain the vault
                               key. \`yaw-mcp secrets lock\` forgets it. A
                               passphrase from YAW_MCP_VAULT_PASSPHRASE is
                               never remembered.
    YAW_MCP_VAULT_PASSPHRASE_NEW  The NEW passphrase for \`yaw-mcp secrets
                               rotate\`, so a re-wrap can run without a TTY.
                               Read only by \`rotate\`; without it (and
                               without a TTY to confirm on) rotate fails
                               rather than picking one for you.
    YAW_MCP_TRUST_PROJECT         Set to \`1\` to skip the consent check on a
                               project-local .yaw-mcp/bundles.json and load
                               it unconditionally. FOR CI/AUTOMATION ONLY --
                               it lets any repo you run yaw-mcp inside spawn
                               arbitrary commands as you. Default: the file
                               must be approved with \`yaw-mcp trust\`.
    YAW_MCP_ALLOW_UNOWNED_PROJECT_DIRS
                               Set to \`1\` to accept a .yaw-mcp/ directory
                               found outside $HOME whose owner cannot be
                               verified (every win32 checkout, since there
                               is no cheap ownership probe there). FOR
                               CI/AUTOMATION ONLY -- an unowned directory
                               on a writable volume lets a third party
                               inject YAW-MCP.md guidance into your model
                               context and apply config.json allow/block
                               lists. Default: such candidates are skipped
                               with a warning.
    YAW_MCP_DISABLE_PERSISTENCE   Disable cross-session state (learning, pack
                               history, doctor's registry cache, the call
                               ledger).
    YAW_MCP_FOUNDRY               Set to \`1\` to OPT IN to harvesting dispatch
                               traces to ~/.yaw-mcp/foundry.jsonl for routing
                               evals (default: off). Only a redacted, SORTED
                               token bag plus the chosen (ranked) and loaded
                               (served) namespaces are written -- never the
                               raw intent -- but ordinary words survive, so
                               do not enable it on intents that carry names
                               or other PII.
    YAW_MCP_READONLY_DIAGNOSTICS  Set to \`1\` to make \`doctor\` and \`bundles\`
                               write nothing, for a caller that runs them in
                               the background: expired \`yaw-mcp try\` trials
                               are reported as warnings instead of swept out
                               of client configs, and a pre-0.12 config file
                               is reported instead of moved into .yaw-mcp/
                               (default: off; \`status\` never writes).
    YAW_MCP_CATALOG_URL          Override the catalog \`add\`/\`try\` resolve slugs
                               against and \`search\` reads (default
                               https://yaw.sh/data/mcp-catalog.json).
    YAW_MCP_LOG_LEVEL             Same values as LOG_LEVEL (below), and wins
                               over it when both are set. Also makes
                               subcommands (\`list\`, \`doctor\`, ...) print the
                               server's JSON log lines on stderr instead of
                               plain warnings. An unrecognized value is
                               ignored, as for LOG_LEVEL.

  Environment variables without the YAW_MCP_ prefix (they name things yaw-mcp
  does not own):
    OAM_BIN                       The oam binary to run when a server is hosted
                               on the oam runtime. A name resolved against PATH
                               or an absolute path; set it when oam is installed
                               somewhere PATH does not reach. Default: \`oam\`
                               (\`oam.exe\` on Windows).
    OAM_MAX_HEAP_MB               Read by oam, not by yaw-mcp: raises the V8
                               heap cap oam applies to a hosted server (8 GiB
                               by default on oam 0.24.0 and later -- the oam
                               floor this build requires is 0.27.0 -- and
                               4 GiB before oam 0.24.0; can be lower inside a
                               memory-limited Linux container). Set it in that
                               server's \`env\` in bundles.json when a hosted
                               sidecar dies with a heap out-of-memory error, or
                               give that server
                               \`"runtime": "node"\`. oam also honors node's
                               own \`NODE_OPTIONS=--max-old-space-size=<mb>\`
                               in that \`env\`, or the flag on a \`node\`
                               launch, so one setting works on both runtimes;
                               either one takes precedence over
                               OAM_MAX_HEAP_MB, except =0 in NODE_OPTIONS,
                               which leaves OAM_MAX_HEAP_MB in charge on oam.
                               <mb> must be a whole number: 512m or 1.5 makes
                               the server exit 9 at startup on oam and node
                               alike. oam raises any cap below 16 to 16 and
                               says so in its out-of-memory message.
    MCP_CONNECT_TIMEOUT           Milliseconds to wait for a server's MCP
                               handshake (default 15000). This is the FALLBACK
                               only -- a server's own \`connectTimeoutMs\` in
                               bundles.json always wins, so one slow server does
                               not need the global ceiling raised. On a
                               saturated machine (CPU >= 50% busy over the wait)
                               a still-running local child gets this deadline
                               once more, never longer (unknown load, as on
                               oam before 0.19.2, counts as busy); a per-server
                               \`connectTimeoutMs\` is never extended.
    MCP_LIST_TIMEOUT              Milliseconds to wait for a server's tool/
                               resource/prompt inventory calls after the
                               handshake (default 15000).
    MCP_CALL_TIMEOUT              Milliseconds to wait for a single proxied
                               tools/call, resources/read or prompts/get
                               (default 60000, the SDK's own
                               bound) -- the last leg of a request that had
                               no override. Raise it for a server that is
                               legitimately slow (browser automation, a
                               large query, a cold first call): a timeout is
                               booked as an upstream error, so a healthy but
                               slow server is otherwise down-ranked in the
                               reliability lines \`discover\` renders.
    CLAUDE_CONFIG_DIR             Claude Code's config directory, honored by
                               \`install\`, \`uninstall\`, \`import\`, \`try\`,
                               \`doctor\` and \`heal\` whenever they locate
                               Claude Code's config, so a non-default
                               location is read and written instead of
                               ~/.claude. It also decides which settings.json
                               \`install typed\` adds the permissions.allow
                               grant to, since typed reads that same file;
                               typed's own ~/.config/typed/mcp.json does not
                               follow it, so that grant is scoped to the
                               directory, and install and uninstall say so --
                               except in a Yaw Mode pane, where YAW_MODE
                               (below) decides. It is Claude Code's knob, not
                               yaw-mcp's; the server reads it only for the
                               startup pass that re-points stale client
                               entries, the same one \`heal\` runs.
    APPDATA                       Windows' roaming app-data directory, honored
                               by \`install\` (and \`install --list\`),
                               \`uninstall\`, \`import\`, \`try\`, \`doctor\` and
                               \`heal\` when they locate a config under it
                               (Claude Desktop, VS Code, Zed, and Cline's
                               per-editor copies). Read through one helper, so
                               all six agree even where it is redirected away
                               from %USERPROFILE%\\AppData\\Roaming. \`add\`
                               reads these variables through the same helper
                               for its check that a client is wired; it never
                               writes a client config.
    XDG_CONFIG_HOME               Honored by the same six commands when they
                               locate Zed's settings.json or VS Code's user
                               mcp.json on Linux, and only when it is ABSOLUTE
                               (the rule Zed inherits from the dirs crate; VS
                               Code resolves a relative value against its own
                               launch directory, which yaw-mcp cannot know).
                               The Flatpak build of Zed reads
                               $FLATPAK_XDG_CONFIG_HOME instead, which
                               yaw-mcp does not follow.
    CLINE_MCP_SETTINGS_PATH       Cline's own three knobs, in this precedence,
    CLINE_DATA_DIR                honored by the same six commands when they
    CLINE_DIR                     locate Cline's shared cline_mcp_settings.json:
                               the first names the FILE, the second its data
                               directory, the third the directory above that.
                               Cline's per-editor copies are found by probing
                               and are not affected.
    CONTINUE_GLOBAL_DIR           Continue's global directory, honored by the
                               same six commands when they locate
                               <dir>/mcpServers/yaw-mcp.json. A relative value
                               is resolved against the current directory, as
                               Continue's own IDE core does -- note that
                               resolves against ITS working directory, not
                               this one, so an absolute value is safer.
    CODEX_HOME                    Codex's own state directory, honored by the
                               same six commands when they locate
                               <dir>/config.toml (it defaults to ~/.codex).
                               Codex requires the directory to EXIST and be a
                               directory; an empty value counts as unset. It
                               does not move a project's .codex/config.toml.
    TYPED_CLI_BUNDLE              The typed CLI bundle typed's launcher runs
                               (default ~/.config/typed/typed-cli/cli.mjs).
                               \`install typed\` reads that file and warns once
                               when it predates ~/.config/typed/mcp.json; it
                               says nothing when no bundle is there. It does
                               not move typed's mcp.json.
    YAW_MODE                      Set by Yaw Terminal in a Yaw Mode pane
                               (\`augment\` or \`fresh\`), whose
                               CLAUDE_CONFIG_DIR is a per-pane overlay that
                               does not keep its settings.json. With both set,
                               and CLAUDE_CONFIG_DIR a directory named
                               yaw-mode-* as Yaw names its overlays, \`install\`
                               and \`uninstall\` of Claude Code or typed at user
                               scope also add or remove the permissions.allow
                               grant in ~/.claude/settings.json (augment). In
                               a fresh pane only \`install\` says anything: a
                               note that what it wrote there goes with the
                               pane. A config dir of any other name is
                               handled as outside Yaw.
    LOG_LEVEL                     Verbosity of yaw-mcp's own JSON log lines on
                               stderr: \`debug\` | \`info\` | \`warn\` | \`error\`
                               (default info). For the server (the client's
                               log), \`debug\` is what to set when asking why
                               a server did not load. Subcommands drop debug
                               and info lines under LOG_LEVEL alone and keep
                               printing plain \`yaw-mcp: warning:\` lines, so
                               there it can only raise the threshold (warn,
                               error); for a subcommand's debug lines (\`call\`,
                               \`add --git\`, \`try\` start failures) set
                               YAW_MCP_LOG_LEVEL=debug.
    npm_config_prefix             npm's own global prefix, as npm exports it
                               into every \`npm run\` / \`npx\` child. When set,
                               a copy of yaw-mcp running under
                               <prefix>/lib/node_modules or
                               <prefix>/node_modules is treated as a global
                               npm install by the background self-upgrade,
                               which otherwise recognises only the default
                               prefixes, the version managers' layouts and
                               ~/.npm-global. \`yaw-mcp upgrade\` does not
                               need it: it asks \`npm prefix -g\` directly.
    VITEST                        Test-harness guard, set by vitest in every
                               worker and inherited by any yaw-mcp a test
                               suite spawns. Non-empty, it disables the
                               background self-upgrade and the sidecar
                               refresh entirely (no registry probe, no lock,
                               no memo, no \`npm install\`), and the probes
                               \`upgrade\` and \`doctor\` would otherwise run
                               against this machine (\`npm prefix -g\`,
                               \`oam --version\`, the registry). Not a user
                               knob: unset it only to test the real thing.

  Config resolution (highest precedence first) -- for the \`servers\` allow-list,
  the \`blocked\` deny-list and the \`blockedTools\` per-tool deny-list:
    1. <project>/.yaw-mcp/config.local.json   machine-local overrides (gitignore)
    2. <project>/.yaw-mcp/config.json         project-shared (checked in)
    3. ~/.yaw-mcp/config.json                 user-global default
  \`servers\`: the first project file setting it, narrowing the global list.
  \`blocked\`, \`blockedTools\`: the union of all files. \`toolPolicy\`,
  \`confirmDestructive\`, \`confirmTools\`: every file's restrictions apply
  (\`yaw-mcp policy show\`). A broken file stops every server;
  \`yaw-mcp doctor\` names it.

  yaw-mcp reads these config.json files ONCE, at startup. Restart the MCP
  client (or kill yaw-mcp; the client will respawn it) after editing one.
  bundles.json is the exception and needs no restart: it is re-read at the
  next mcp_connect_* call.

  The \`token\` and \`apiBase\` config keys, and the \`--token\` /
  \`--no-yaw-mcp-config\` install flags, are deprecated and ignored -- yaw-mcp
  no longer contacts a hosted API. They are still accepted, with a warning,
  so an old config file or setup script keeps working.
  If you have a token on disk, delete it. There is nowhere left to revoke
  it: the hosted service that issued it is retired, so deleting it is all
  there is to do.

  Docs:   https://yaw.sh/mcp
  Source: https://github.com/YawLabs/mcp

`);
  // Set exitCode instead of process.exit(0): this help body is several KB
  // and a synchronous exit can TRUNCATE it when stdout is a slow pipe
  // (`yaw-mcp --help | less`, or a terminal capturing to a file). Same
  // reasoning as dispatch() above -- nothing follows this branch, so
  // returning lets Node drain the write and exit 0 on its own.
  process.exitCode = 0;
} else if (subcommand === "--version" || subcommand === "-V") {
  // __VERSION__ is substituted at build time by tsup (see tsup.config.ts);
  // when running unbundled from source the declare leaves it as undefined,
  // so guard with typeof and fall back to "dev".
  process.stdout.write(`yaw-mcp ${typeof __VERSION__ !== "undefined" ? __VERSION__ : "dev"}\n`);
  process.exitCode = 0;
} else if (subcommand !== undefined && !subcommand.startsWith("-")) {
  // Bare positional first arg that isn't a known subcommand — almost
  // always a typo. Surface a "did you mean?" instead of falling through
  // to runServer, which would silently boot a stdio MCP server on a dead
  // prompt (there is no token to fail on -- yaw-mcp is local-only).
  //
  // The test is `!== undefined`, NOT truthiness: `yaw-mcp ""` passes an
  // empty first argument, which is a bare positional with no leading dash
  // and belongs here. Under the old truthy guard it fell through to the
  // else branch and was reported as `unknown flag ""` -- naming the wrong
  // category for an argument that has no dash in it at all.
  // A RETIRED verb answers first. It is a better answer than a fuzzy match --
  // the user did not make a typo, they typed a real command that no longer
  // exists -- and better than the generic --help pointer, which sends them
  // hunting for a replacement that has a name.
  const retired = retiredSubcommandReplacement(subcommand);
  const suggestions = suggestSubcommand(subcommand);
  const hint = retired
    ? ` That command was removed -- use \`yaw-mcp ${retired}\` instead.`
    : suggestions.length > 0
      ? ` Did you mean: ${suggestions.join(", ")}?`
      : " Run `yaw-mcp --help` for the list of subcommands.";
  process.stderr.write(`yaw-mcp: unknown subcommand "${subcommand}".${hint}\n`);
  process.exitCode = 2;
} else {
  // ANY leading-dash argument is an unknown flag: reject with exit 2 (plus
  // a did-you-mean when suggestFlag has a close match) instead of booting
  // the stdio server. The old pass-through defended "genuine long server
  // flags" -- but runServer reads no argv and the installers write none, so
  // the protected surface never existed, and `yaw-mcp --verbose` / `-x`
  // silently hung as an MCP server on a dead prompt (the exact
  // ship-blocker the --HELP test calls out). A bare `yaw-mcp` (subcommand
  // undefined) still starts the server -- that IS the server launch.
  if (subcommand !== undefined) {
    const flagSuggestions = suggestFlag(subcommand);
    const hint =
      flagSuggestions.length > 0
        ? ` Did you mean: ${flagSuggestions.join(", ")}?`
        : " Run `yaw-mcp --help` for the list of subcommands and flags.";
    process.stderr.write(`yaw-mcp: unknown flag "${subcommand}".${hint}\n`);
    process.exitCode = 2;
  } else {
    // A bare `yaw-mcp` is BOTH the MCP server launch and the first thing a
    // new user types. Told apart by stdin, not by argv -- the launch path
    // passes no flags either, so argv cannot separate them. On a terminal
    // (and only there) say what this command is and stop; on a pipe -- which
    // is every real client spawn -- serve exactly as before. See
    // serve-gate.ts for why `isTTY === true` cannot fire on a client launch.
    const decision = decideServeMode(process.stdin, process.env);
    if (decision.kind === "explain") {
      // stderr + exit 2, not stdout + 0: nothing was started, and a script
      // that ran `yaw-mcp` expecting a server must see that as a failure
      // rather than a silent no-op. The body is written the same
      // exitCode-not-exit way the help branch above is, so a slow pipe
      // (`yaw-mcp 2>&1 | less`) cannot truncate it.
      process.stderr.write(decision.text);
      process.exitCode = 2;
    } else {
      // Startup failure path. runServer() registers a last-resort
      // unhandledRejection handler (see below) BEFORE its first await, so a
      // fatal startup rejection would otherwise be swallowed by that
      // handler: logged as a JSON line, no server started, and the process
      // exiting 0 as if all was well. Attaching a real catch here
      // restores the "print the error and exit 1" contract. It only covers
      // the startup promise; a genuine POST-startup rejection (an orphaned
      // upstream connect that rejects late) still lands on the handler
      // inside runServer, which logs and keeps the server running.
      //
      // Be honest about how narrow that is. The two failure modes this
      // comment used to name cannot reach here:
      //   * an unreadable config dir -- loadYawMcpConfig does not reject by
      //     construction. readConfigAt turns EVERY read/parse error into a
      //     policy error and returns null, and both the legacy-path migration and
      //     the project-dir walk-up carry their own .catch().
      //   * a transport that fails to connect -- server.start() is
      //     fire-and-forget below with its OWN .catch(), which logs "Fatal
      //     startup error" and calls process.exit(1) directly. It never
      //     rejects the promise this catch is attached to.
      // What DOES land here is a throw in runServer's own body before that
      // hand-off: process.cwd() raising ENOENT on a deleted working dir
      // inside loadYawMcpConfig, or the ConnectServer constructor throwing.
      // The branch is a cheap net for those, not the config/transport guard
      // it was once described as. Startup-failure behavior is otherwise
      // owned by the server.start() catch.
      //
      // Same buffered-write reasoning as dispatch(): set process.exitCode
      // instead of calling process.exit(), so the stderr write is drained
      // before Node exits on its own.
      runServer().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`yaw-mcp: ${msg}\n`);
        process.exitCode = 1;
      });
    }
  }
}

async function runServer(): Promise<void> {
  // Last-resort net for stray async failures. Without this a single
  // unhandled rejection (e.g. an orphaned upstream connect that rejects
  // late) can tear down the stdio transport with no trace. Log and keep
  // running rather than dying silently.
  //
  // Registered BEFORE the first await below, so nothing that goes wrong
  // while the config loads is left without a net. loadYawMcpConfig() itself
  // does not reject on a malformed config or a permissions error: those become
  // policy errors that refuse spawns (see the comment at the runServer() call) --
  // so this ordering is cheap insurance rather than a guard against a known
  // startup rejection.
  process.on("unhandledRejection", (e) => log("error", "unhandledRejection", { error: String(e) }));
  process.on("uncaughtException", (e) => log("error", "uncaughtException", { error: String(e) }));

  // Load config for its warnings (schema-version drift, malformed files,
  // retired `token` / `apiBase` keys still on disk) and for the allow/deny
  // lists. Server definitions come from ~/.yaw-mcp/bundles.json; an empty
  // (or absent) bundles.json is fine, yaw-mcp starts with an empty list.
  const config = await loadYawMcpConfig();

  // Surface non-fatal config warnings on startup so the user sees them
  // (e.g., loose file perms, schema-version mismatch). Doctor shows the
  // full picture; this is just a heads-up. The resolved config is handed to
  // server.start() below so the files are read ONCE and each warning is
  // logged once -- start() used to re-load them and drop its copy of the
  // warnings on the floor.
  for (const w of config.warnings) {
    log("warn", "Config warning", { warning: w });
  }

  log("info", "yaw-mcp startup", {
    hint: "loading servers from ~/.yaw-mcp/bundles.json (if present)",
  });

  const server = new ConnectServer();

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // The watchdog (ref'd, 10 s), the catch for a REJECTING
    // server.shutdown() and the two exit codes are runShutdown's, in
    // shutdown-triggers.ts -- a module a test can import, which this file is
    // not (it dispatches at import time).
    await runShutdown(() => server.shutdown(), { exit: (code) => process.exit(code), log });
  };

  // SIGTERM/SIGINT plus stdin end/close. The stdin half is what makes this
  // work on Windows, where a client ends the broker by closing the pipe
  // rather than by signalling it; without it shutdown() never ran there and
  // the upstream servers this process spawned were never torn down. See
  // shutdown-triggers.ts for why stdin is not resumed here.
  registerShutdownTriggers(shutdown, { proc: process, stdin: process.stdin });

  server.start({ config }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    log("error", "Fatal startup error", { error: msg });
    process.exit(1);
  });
}
