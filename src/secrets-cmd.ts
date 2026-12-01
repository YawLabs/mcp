// `yaw-mcp secrets <action>` -- manage the encrypted secret vault at
// ~/.yaw-mcp/secrets.json.
//
// Actions: set / get / list / remove / unlock / lock / rotate / reset /
// audit / recover / recovery (new | remove). The vault is local-only; spawn-time
// substitution of ${secret:NAME} references in bundles.json env values lives
// in upstream.ts.
//
// Recovery codes: a vault created at a terminal carries a recovery slot, and
// its code is shown ONCE, on the prompt stream only (never io.out, io.err, a
// --json envelope, a log or the audit log), then confirmed by typing two of
// its groups back -- see issueRecoveryCode. An AI agent session (CLAUDECODE,
// AI_AGENT or another AGENT_SESSION_VARS marker in the INJECTED env, opts.env)
// never sees one: the vault is
// created without a slot and the user is nudged to add one at a terminal.
//
// Passphrase resolution (highest precedence first -- resolvePassphrase):
//   0. opts.passphrase, the embedder/test hook (the CLI parser never sets it)
//   1. YAW_MCP_VAULT_PASSPHRASE env var
//   2. Interactive prompt on the controlling TTY (both ends a TTY; raw mode
//      turns echo off, and a terminal that refuses raw mode is refused)
//   3. Error -- no passphrase available
//
// Destructive paths are gated the way install-cmd gates an existing-entry
// collision -- confirm on a TTY, and off a TTY either refuse naming the
// flag to re-run with (remove, and reset -- which asks for the word RESET
// rather than y/N; see runSecretsReset) or proceed with a message that says
// what really happened (set over an existing name). See the block in
// runSecrets for why remove and set differ. --force skips only the
// confirmation, never the passphrase.

import { createHash, randomInt } from "node:crypto";
import { chmod, copyFile, constants as fsConstants, readFile, realpath, unlink } from "node:fs/promises";
import { homedir, constants as osConstants } from "node:os";
import { resolve as resolvePath } from "node:path";
import { loadLocalBundles } from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import { isInteractivePrompt } from "./readline-question.js";
import {
  normalizeRecoveryGroup,
  parseRecoveryCode,
  RECOVERY_CODE_FORMAT_ERROR,
  RECOVERY_CODE_TYPO_ERROR,
  recoveryCodeGroups,
} from "./recovery-code.js";
import { type AuditEvent, type AuditEventKind, appendAuditEvent, readAuditLog } from "./secrets-audit.js";
import { hasUntypeableChar } from "./secrets-crypto.js";
import {
  checkVaultPassphrase,
  collectSecretRefNames,
  createVaultV3,
  getSecret,
  listKeys,
  loadVault,
  lock,
  newVault,
  type RecoveryState,
  recoveryStatus,
  rekeyVault,
  removeSecret,
  SECRET_NAME_RE,
  SECRETS_SCHEMA_VERSION,
  saveVault,
  setSecret,
  unlock,
  unlockWithRecoveryCode,
  VAULT_CHECK_CORRUPT_ERROR,
  VAULT_NO_RECOVERY_ERROR,
  VAULT_WRONG_PASSPHRASE_ERROR,
  VaultEntryCorruptError,
  VaultEntryUndecryptableError,
  type VaultFile,
  type VaultLoadWarning,
  type VaultPassphraseVerdict,
  vaultCheckCorruptHint,
  vaultPath,
  vaultVerifiesPassphrases,
} from "./secrets-vault.js";
import {
  CANCELLED,
  type Cancelled,
  MULTI_LINE,
  type MultiLine,
  NO_ECHO,
  type NoEcho,
  readLineFromTTY,
} from "./tty-reader.js";
import { isRemoteEntry } from "./types.js";
import {
  forgetVaultUnlock,
  type RememberOptions,
  rememberDays,
  rememberedUnlockDays,
  rememberedUnlockLooksUsable,
  rememberVaultUnlock,
  vaultUnlockPath,
} from "./vault-remember.js";

export const SECRETS_USAGE = `Usage: yaw-mcp secrets <action> [args]

  Manage your encrypted secret vault at ~/.yaw-mcp/secrets.json.

Actions:
  set <name>              Store a secret. At a terminal, prompts for the
                          value (one line, no echo; a bare Enter asks
                          again; a multi-line paste is refused). A piped
                          stdin is read whole, minus one trailing newline
                          -- the way in for a multi-line value. Or pass
                          --value <v>.
                          Setting a name that already exists REPLACES it
                          (confirmed first on a TTY; scripted runs proceed
                          and say "Replaced" instead of "Stored").
                          Then names the servers in bundles.json that
                          reference it. After a replace, a running
                          yaw-mcp keeps the OLD value in those it already
                          started until they restart: unload them
                          (mcp_connect_deactivate <ns>) or reconnect
                          yaw-mcp in your client.
  get <name>              Decrypt and print one secret value to stdout.
                          NOTE: this prints the secret in CLEARTEXT (with
                          or without --json). Redirect to a file or pipe
                          to a consumer; avoid running it interactively so
                          the value does not land in terminal scrollback.
                          With stdout redirected, the passphrase prompt is
                          shown on stderr while that is still a terminal.
  list                    Show vault entry names (values stay encrypted).
  remove <name>           Delete an entry. Unrecoverable, so it asks you
                          to confirm on a TTY (bare Enter = no) and refuses
                          without --force when there is no TTY to ask on.
  unlock                  Sign in once for later sessions: checks the
                          passphrase, then has this device REMEMBER the
                          unlock (see "Remembered unlock" below), so a
                          yaw-mcp your MCP client starts afterwards does not
                          ask for it. Stores nothing in the vault and needs
                          an OS credential store to seal the unlock with;
                          where there is none it refuses, and
                          YAW_MCP_VAULT_PASSPHRASE is the way instead. A
                          passphrase taken from YAW_MCP_VAULT_PASSPHRASE is
                          checked but NEVER remembered: that run exits 1
                          and says so (unset it and re-run at a terminal to
                          sign in). Exit 1 too when nothing was remembered
                          for any other reason.
  lock                    Sign out: forgets the unlock this device
                          remembered, so the next yaw-mcp session asks for
                          the passphrase again. Beyond that it is a no-op
                          from the CLI: it also forgets the key cached in
                          THIS process's memory, and every CLI run is its
                          own short-lived process. It CANNOT reach a yaw-mcp
                          server that is already running (that one keeps its
                          own cached key until it exits), does NOT change the
                          vault on disk (which only ever holds ciphertext),
                          and does NOT revoke anything. To cut off a running
                          server, stop the server. Exits 1, and says the
                          device is still signed in, when the remembered
                          unlock could not be removed.
  rotate                  Re-encrypt every entry under a NEW passphrase and
                          a fresh data key: the old passphrase, any old
                          recovery code and any backup of the old file
                          open only the old file. Re-keys the ENCRYPTION,
                          NOT the underlying token values -- a leaked token
                          is still leaked; rotate it at its source. Reads
                          the current passphrase, then the new one (env
                          YAW_MCP_VAULT_PASSPHRASE_NEW or a confirm-twice
                          TTY prompt). A vault with a recovery code gets a
                          NEW code, shown at the terminal, so rotating it
                          needs one -- or --no-recovery, which drops the
                          code. Also upgrades a vault file written under an
                          older schema to the current one (as does
                          \`recovery new\`); every other command leaves the
                          file's schema as it found it, and says so on
                          stderr when it is behind.
  reset                   Start the vault over when its passphrase is
                          forgotten and no recovery code was saved (with
                          one, use \`recover\`: it keeps every entry). Moves
                          the existing file aside as
                          secrets.json.reset-<timestamp>, next to it (it
                          still opens under the old passphrase, should that
                          turn up), prints the entry names it held (plaintext
                          keys, so no passphrase is needed) so you know what
                          to set again, and creates an empty vault under a
                          NEW passphrase -- confirmed twice on a TTY, or
                          YAW_MCP_VAULT_PASSPHRASE when it is set -- with a
                          new recovery code at a terminal. Asks you to type
                          RESET first, and refuses without --force when
                          there is no TTY to ask on or an AI agent is
                          driving (CLAUDECODE, AI_AGENT or another known
                          agent marker set). Refuses when the
                          passphrase it is given already opens the vault:
                          that is \`rotate\`, not a reset.
  recover [--file <path>] Get back into a vault whose passphrase is
                          forgotten, with the recovery code saved when it
                          was created. Every entry is kept. Needs a
                          terminal: the code is typed at a no-echo prompt,
                          never passed in argv or the env. Then asks for a
                          NEW passphrase (env YAW_MCP_VAULT_PASSPHRASE_NEW
                          or a confirm-twice TTY prompt -- never
                          YAW_MCP_VAULT_PASSPHRASE, which holds the old
                          one). The vault is re-keyed, so the code you used
                          stops working on it and a new code is shown in
                          its place (--file leaves the source copy
                          untouched, so the code you used still opens that
                          copy).
                          --file recovers a copy moved aside (a reset's
                          secrets.json.reset-<timestamp>) into the vault
                          path; it refuses (exit 2) when a vault is already
                          there -- move that one aside first. In an AI
                          agent session it refuses unless --no-recovery,
                          since the new code could not be shown.
  recovery new            Add a recovery code to the vault, or replace the
                          one it has (the old code stops working). Needs the
                          passphrase and a terminal to show the code on.
                          Upgrades an older-schema vault on the way.
  recovery remove         Drop the vault's recovery code (the vault is
                          re-keyed, so the old code opens nothing current).
                          Confirmed on a TTY; refuses without --force when
                          there is no TTY to ask on.
  audit [--secret NAME] [--server NS]
                          Show the local secret-resolution audit trail
                          (~/.yaw-mcp/secrets-audit.log): which secret
                          NAMES were injected into (or missing for) which
                          server, and when. Never shows a value. "missing"
                          also covers a name whose vault entry is there but
                          did not decrypt. A missing
                          row whose name starts with \`<malformed ref>\` is a
                          \${secret: reference that did not parse (a space
                          in the name, a dropped brace): fix the typo in
                          bundles.json. --secret matches that full marker
                          string, not the bare name.

Flags:
  --                      End of options: every argument after it is a
                          positional, so a name that starts with "-" can
                          be given (secrets get -- -name).
  --json                  Machine-readable output. stdout carries the result
                          envelope, one JSON line, and nothing else: at a
                          terminal the interactive prompts (passphrase,
                          value, confirmations) and their retry messages
                          go to stderr instead. Apart from those, stderr
                          carries one JSON object per line: {"warning":...}
                          lines (a
                          schema-behind file, a malformed check marker, a
                          short passphrase, a vault just created, rotated,
                          recovered or reset, a vault created without a
                          recovery code, a value printed in cleartext to a
                          terminal, a bundles.json or trust store that
                          \`set\` could not read or parse) and, on failure,
                          the {"ok":false,"error":...} envelope last -- an
                          argument error too (exit 2, no usage text). Key
                          on "warning" vs "ok", never on line position. An
                          argument error also puts one line on stdout,
                          {"ok":false,"error":...,"exitCode":2}, carrying
                          the same message as the stderr envelope.
  --value <v>             Inline secret value (set only). The value sits in
                          this process's argv, so it is visible to every
                          other local user via ps / /proc/<pid>/cmdline for
                          the whole run (which includes the ~100ms key
                          derivation), and it lands in your shell history.
                          For scripting pipe the value in on stdin;
                          interactively use the default no-echo prompt.
                          Cannot be combined with --stdin.
  --stdin                Read the value from stdin even when stdin is a
                          terminal (set only): raw, multi-line, until EOF,
                          and the terminal echoes it. A piped stdin is read
                          that way without the flag. Either way the value
                          never appears in argv. Cannot be combined with
                          --value.
  --force                Skip the destructive-action confirmation
                          (remove, reset, recovery remove, and a set that
                          overwrites an existing name). Required for remove,
                          reset and recovery remove
                          when stdin or stdout is not a TTY (both ends are
                          needed to ask). NEVER skips the passphrase or the
                          recovery code, and never lets recover --file
                          replace a vault already at the vault path.
                          Accepted and ignored on the other actions.
  --no-recovery          Create, reset, rotate or recover the vault
                          WITHOUT a recovery code (set, reset, rotate and
                          recover only; on set it matters only when the set
                          creates the vault). Rotate needs it to run
                          without a terminal on a vault that has a code --
                          the code is then dropped.
  --file <path>          (recover only) Recover the vault copy at <path>
                          instead of the one at the vault path.
  --secret <name>         (audit only) Filter to one secret name.
  --server <ns>           (audit only) Filter to one server namespace.

Passphrase:
  Set YAW_MCP_VAULT_PASSPHRASE in the env, or you will be prompted on
  the controlling TTY. The passphrase derives the encryption key via
  scrypt and is cached in memory for the lifetime of this yaw-mcp
  process; the on-disk vault only ever holds ciphertext. For rotate, the
  NEW passphrase comes from YAW_MCP_VAULT_PASSPHRASE_NEW (or a TTY
  confirm-twice prompt). A new passphrase may not contain a control
  character (a Tab, a newline): the prompt cannot take one, so a vault
  keyed under it could never be unlocked by typing it.

Remembered unlock:
  A passphrase that unlocks the vault -- typed at the in-session prompt your
  MCP client shows, or at \`yaw-mcp secrets unlock\` -- is remembered by this
  device for 7 days, so each new session does not ask again. A passphrase
  taken from YAW_MCP_VAULT_PASSPHRASE is never remembered. What is kept
  is the vault's KEY, never the passphrase, in ~/.yaw-mcp/vault-unlock.json,
  sealed by your OS user account's protected store (Windows DPAPI, the macOS
  Keychain, the Secret Service on Linux -- which needs secret-tool and a
  D-Bus session); with no such store nothing is remembered. A copy of the
  file is useless off this account, but while an unlock is remembered ANY
  process running as you -- every MCP server yaw-mcp starts included -- can
  obtain the vault key, and with it every secret in the vault.
  \`yaw-mcp secrets lock\` forgets it, and so does every rotate, recover,
  reset and \`recovery\` change (they re-key the vault).
  YAW_MCP_VAULT_REMEMBER_DAYS sets the number of days (a whole number 0-365;
  more is capped at 365); 0 turns it off, and so does any value that is not
  a whole number, with a warning.

Recovery code:
  Creating a vault at a terminal (the first set, or reset) shows a recovery
  code -- YAWR- and seven groups of four -- ONCE, and asks you to type two of
  its groups back before anything is saved. Write it down and keep it apart
  from the passphrase: it opens the vault on its own. It is shown only on the
  terminal you are typing at (the prompt stream) -- never in a redirected or
  captured stdout, a --json envelope, a log or the audit log -- and never shown
  in an AI agent session (CLAUDECODE, AI_AGENT or another known agent marker
  set): there, and off a terminal, the vault is created without one and
  \`recovery new\` adds one later. The markers, any one of them set to a
  non-empty value: CLAUDECODE, AI_AGENT, CLAUDE_CODE, CURSOR_AGENT,
  CODEX_SANDBOX, CODEX_THREAD_ID, GEMINI_CLI, OPENCODE, AUGMENT_AGENT. An
  agent harness that sets none of its own should export AI_AGENT. Everything
  is local -- no server, email or account is involved.

Forgot the passphrase?
  With the recovery code: \`yaw-mcp secrets recover\` keeps every entry and
  sets a new passphrase. Without one there is no way back in: the file holds
  only ciphertext, and there is no server or account behind it. An unlock
  this device still remembers keeps yaw-mcp's servers reading the secrets
  until it expires, but it cannot show an entry or set a new passphrase.
  \`yaw-mcp secrets reset\` is then the way back to a working vault: it
  moves the old file aside (kept, in case the passphrase turns up), lists
  the entry names you have to set again, and starts an empty vault under a
  new passphrase.`;

/** The actions, spelled once: the parser accepts exactly these and
 *  runSecrets refuses anything else before it reads the vault. Exported for
 *  completion-cmd.ts's drift test. */
export const SECRETS_ACTIONS = [
  "set",
  "get",
  "list",
  "remove",
  "unlock",
  "lock",
  "rotate",
  "reset",
  "audit",
  "recover",
  "recovery",
] as const;
type SecretsAction = (typeof SECRETS_ACTIONS)[number];

function isSecretsAction(a: unknown): a is SecretsAction {
  return typeof a === "string" && (SECRETS_ACTIONS as readonly string[]).includes(a);
}

/** `recovery`'s required subcommand. */
export const RECOVERY_SUBCOMMANDS = ["new", "remove"] as const;
type RecoverySubcommand = (typeof RECOVERY_SUBCOMMANDS)[number];

/** The actions --no-recovery applies to: the ones that write a new key slot
 *  set and would otherwise issue a code. */
const NO_RECOVERY_ACTIONS: readonly SecretsAction[] = ["set", "reset", "rotate", "recover"];

export interface SecretsCommandOptions {
  action?: SecretsAction;
  /** For `recovery`: which one (`new` or `remove`). */
  recoverySub?: RecoverySubcommand;
  /** --no-recovery: create / reset / rotate / recover without a recovery
   *  code. */
  noRecovery?: boolean;
  /** For `recover`: --file, the vault copy to recover (default: the vault
   *  path itself). */
  file?: string;
  /** The environment the AI-agent check reads (AGENT_SESSION_VARS:
   *  CLAUDECODE, AI_AGENT and the other known markers): a recovery code is
   *  never shown when any of them is set. Injectable because
   *  this repo's own test runs execute under CLAUDECODE; defaults to
   *  process.env. Only that check reads it. */
  env?: NodeJS.ProcessEnv;
  name?: string;
  value?: string;
  fromStdin?: boolean;
  json?: boolean;
  /** Skip the destructive-action confirmation (remove, reset, `recovery
   *  remove`, and a set that overwrites an existing name). Never skips the
   *  passphrase. */
  force?: boolean;
  /** For `audit`: filter to one secret name. */
  secretFilter?: string;
  /** For `audit`: filter to one server namespace. */
  serverFilter?: string;
  /** Test hook for the remembered unlock (`unlock`, `lock`, and the
   *  forgetting every re-key does): the sealer, env and clock
   *  vault-remember.ts would otherwise take from the host. */
  rememberOptions?: RememberOptions;
  /** Test hooks. */
  home?: string;
  /** Where `set` looks for a project bundles.json when it reports which
   *  servers reference the name (see secretConsumers). Defaults to
   *  process.cwd(), the same root every other CLI command loads from. */
  cwd?: string;
  /** For `set`: the caller writes `${secret:NAME}` into bundles.json right
   *  after this store (`yaw-mcp set <server> env.KEY --secret`), so the
   *  "no server references it yet -- point an env value at it" hint would
   *  tell the user to run the step already under way. Suppresses only that
   *  hint; the referenced-by and restart notes still print. */
  referenceFollows?: boolean;
  /** For `set`: the remedy appended when the value prompt cannot be shown
   *  (stdin a TTY, the prompt's end not), or was handed a multi-line paste.
   *  The default offers --value or a --stdin command line, which an embedder
   *  that keeps the value out of argv (`set --secret`) does not accept as
   *  spelled. */
  valueRemedy?: string;
  /** The passphrase (for `reset`: the NEW vault's). It takes the env var's
   *  place in the precedence -- ahead of it, and for `reset` checked against
   *  the old vault the same way -- but it is not reported as the env var:
   *  reset's `passphrase_source` reads "prompt" and its success line says
   *  "the new passphrase", since only YAW_MCP_VAULT_PASSPHRASE itself is
   *  reported as "env". */
  passphrase?: string;
  /** For `rotate`: the NEW passphrase (overrides env + TTY prompt in tests). */
  newPassphrase?: string;
  /** The streams the INTERACTIVE PROMPTS use: the raw-mode reader takes its
   *  bytes from `stdin` and writes its prompt text to `stdout` -- or, under
   *  --json, to `stderr` (process.stderr when it is not given), since stdout
   *  then carries only the result envelope. Nothing else goes through here.
   *  Every warning and error takes runSecrets's `io.err` callback instead --
   *  `stderr` used to be where the short-passphrase and cleartext warnings
   *  went, which meant an embedder supplying only the callbacks got those two
   *  lines on process.stderr and everything else through `err`. One sink
   *  for those now; `stderr` here is prompt text only, which keeps `err`
   *  one JSON object per line under --json. */
  io?: {
    stdin: NodeJS.ReadableStream;
    stdout: NodeJS.WritableStream;
    stderr?: NodeJS.WritableStream;
  };
}

/** The ONE output sink for everything that is not a prompt: results on
 *  `out`, and every error envelope, warning and nudge on `err`. Declared
 *  once and threaded through every helper, so an embedder that supplies
 *  the pair captures the whole command -- no helper IN THIS FILE reaches for
 *  process.stderr (or a stream in `opts.io`) on its own.
 *
 *  That includes the loader secretConsumers calls after a successful `set`:
 *  loadLocalBundles' own warn lines for an unreadable or invalid bundles.json
 *  arrive through its `onWarning` (as loadVault's do) and are written to
 *  `err` -- as a JSON line under --json -- rather than by logger.ts. */
export interface SecretsIo {
  out: (s: string) => void;
  err: (s: string) => void;
}

export function parseSecretsArgs(
  argv: string[],
): { ok: true; options: SecretsCommandOptions } | { ok: false; error: string; help?: boolean; jsonError?: string } {
  // An argv error under --json is the same one-line {"ok":false,"error":...}
  // envelope every runtime failure emits (the promise SECRETS_USAGE makes for
  // stderr), not the prose-plus-usage dump: index.ts's shared run() writes
  // `error` to stderr verbatim with exit 2, so the JSON is spelled here. That
  // run() ALSO writes a stdout document on a --json argv error, and takes its
  // `error` from `jsonError` -- the plain message, not this envelope string,
  // which would land double-encoded inside it -- as one compact line,
  // {"ok":false,"error":"<message>","exitCode":2}. The
  // flag is looked for anywhere in argv, not just before the bad token:
  // `secrets get --bogus --json` asked for JSON as surely as
  // `--json get --bogus` did. That matches what the loop below would find --
  // no flag takes a dash-leading value, so a "--json" token ahead of a `--`
  // end-of-options marker is always the flag (after `--` it is a positional,
  // so it is not looked for there). --help still prints the usage: asking
  // for it is asking for prose.
  const endOfOptions = argv.indexOf("--");
  const json = (endOfOptions === -1 ? argv : argv.slice(0, endOfOptions)).includes("--json");
  const opts: SecretsCommandOptions = {};
  // The prose label is read from opts.action when refuse() runs, so every
  // refusal made once the action is parsed reads `yaw-mcp secrets <action>:`
  // -- the label runSecrets's own refusals carry (failResult) -- and only the
  // ones made before it (an unknown or missing action, a bad flag ahead of
  // the action) read `yaw-mcp secrets:`. `secrets set X --bogus` used to say
  // `yaw-mcp secrets:` while `secrets set X --value ""` said
  // `yaw-mcp secrets set:`.
  // A refusal never echoes a token that looks like a recovery code (see
  // looksLikeRecoveryCode): the message lands on stderr and, under --json, in
  // the stdout envelope index.ts writes -- a code pasted into argv would be
  // copied into both. `shown` quotes a token for a message, or stands in for
  // one that looks like a code, and the refusal then says why.
  let redacted = false;
  const shown = (token: string): string => {
    if (!looksLikeRecoveryCode(token)) return `"${token}"`;
    redacted = true;
    return "(an argument shaped like a recovery code, not repeated here)";
  };
  const refuse = (raw: string): { ok: false; error: string; jsonError?: string } => {
    const msg = redacted ? `${raw}. ${RECOVERY_CODE_IN_ARGV_NOTE}` : raw;
    return json
      ? { ok: false, error: JSON.stringify({ ok: false, error: msg }), jsonError: msg }
      : { ok: false, error: `yaw-mcp secrets${opts.action ? ` ${opts.action}` : ""}: ${msg}\n\n${SECRETS_USAGE}` };
  };
  // After `--` every token is a positional: SECRET_NAME_RE allows a leading
  // "-", and without the marker such a name parsed as an unknown flag, so
  // get/remove/set could never address it.
  let positionalOnly = false;
  // The positional slots, filled in order: the action, then the one name.
  const positional = (a: string): ReturnType<typeof refuse> | undefined => {
    if (!opts.action) {
      if (!isSecretsAction(a)) return refuse(`unknown action ${shown(a)}`);
      opts.action = a;
      return undefined;
    }
    // `recovery` takes its subcommand in the slot a name would fill, and
    // takes no name after it.
    if (opts.action === "recovery" && opts.recoverySub === undefined) {
      if (!(RECOVERY_SUBCOMMANDS as readonly string[]).includes(a)) {
        return refuse(`unknown recovery subcommand ${shown(a)} -- use \`recovery new\` or \`recovery remove\``);
      }
      opts.recoverySub = a as RecoverySubcommand;
      return undefined;
    }
    // recover and recovery take no positional at all, and the likeliest one
    // is the code itself (whole, or one group per argument when typed with
    // spaces): refused at the FIRST stray token, which is never echoed.
    if (opts.action === "recover" || opts.action === "recovery") {
      if (looksLikeRecoveryCode(a)) redacted = true;
      const label = opts.action === "recovery" ? `recovery ${opts.recoverySub}` : "recover";
      return refuse(
        `${label} takes no <name> or other argument -- the recovery code is typed at a no-echo prompt, never passed on the command line`,
      );
    }
    if (!opts.name) {
      // A whole code in the <name> slot (`secrets get YAWR-...`) would be
      // echoed by every later message that names the secret.
      if (isRecoveryCodeShapedName(a)) {
        redacted = true;
        return refuse("the <name> given is shaped like a recovery code, so it is not used as a secret name");
      }
      opts.name = a;
      return undefined;
    }
    return refuse(`unexpected positional argument ${shown(a)}`);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (positionalOnly) {
      const refused = positional(a);
      if (refused) return refused;
      continue;
    }
    if (a === "--") {
      positionalOnly = true;
      continue;
    }
    if (a === "--help" || a === "-h") return { ok: false, error: SECRETS_USAGE, help: true };
    if (a === "--json") {
      opts.json = true;
      continue;
    }
    if (a === "--stdin") {
      opts.fromStdin = true;
      continue;
    }
    if (a === "--force") {
      opts.force = true;
      continue;
    }
    if (a === "--no-recovery") {
      opts.noRecovery = true;
      continue;
    }
    if (a === "--file") {
      const v = argv[++i];
      // Same rule as --value: a following flag is a MISSING value. A path
      // that really starts with "-" can be given as ./-name.
      if (v === undefined || v.startsWith("-")) {
        return refuse("--file requires a path (for one that starts with -, write ./-name)");
      }
      opts.file = v;
      continue;
    }
    if (a === "--value") {
      const v = argv[++i];
      // Reject a following flag (e.g. `secrets set NAME --value --json`)
      // instead of storing "--json" as the secret. For a value that really
      // begins with a dash, use `--stdin` (which reads the raw value).
      if (v === undefined || v.startsWith("-")) {
        return refuse("--value requires a value (for a dash-leading value use --stdin)");
      }
      opts.value = v;
      continue;
    }
    if (a === "--secret" || a === "--server") {
      const v = argv[++i];
      // Same rule as --value: a following flag is a MISSING value, not a
      // filter literally named "--json" -- `audit --secret --json` used to
      // store "--json" as the secret filter and print an empty trail. A
      // dash-leading value is never a real filter here: a namespace cannot
      // start with one. A dash-leading secret NAME is legal (SECRET_NAME_RE)
      // and reachable as a positional after `--`, but there is no such
      // escape for a flag's value, so --secret cannot filter on one.
      if (v === undefined || v.startsWith("-")) {
        return refuse(`${a} requires a value`);
      }
      if (a === "--secret") opts.secretFilter = v;
      else opts.serverFilter = v;
      continue;
    }
    if (a.startsWith("-")) {
      // Where a <name> is still expected and the token is a legal one, it
      // may well be a dash-leading name rather than a mistyped flag: say how
      // to pass it.
      const nameSlot =
        (opts.action === "set" || opts.action === "get" || opts.action === "remove") && opts.name === undefined;
      const hint =
        nameSlot && SECRET_NAME_RE.test(a) ? ` -- for a name that starts with "-", put \`--\` before it` : "";
      return refuse(`unknown flag ${shown(a)}${hint}`);
    }
    const refused = positional(a);
    if (refused) return refused;
  }
  if (!opts.action) return refuse("missing action");
  if (opts.action === "recovery" && opts.recoverySub === undefined) {
    return refuse("recovery needs a subcommand: `recovery new` or `recovery remove`");
  }
  // Reject a positional for the actions that take no <name>. Swallowing it
  // was SILENT and actively misleading: `secrets audit GH_TOKEN` parsed,
  // dropped the name, and printed the ENTIRE trail -- so an operator asking
  // "where did GH_TOKEN go" read other secrets' events as if they were
  // GH_TOKEN's. The mistake is a natural one (set/get/remove all take
  // <name> positionally), so the audit message names the flag that really
  // filters.
  if (opts.name !== undefined && opts.action !== "set" && opts.action !== "get" && opts.action !== "remove") {
    const quoted = shown(opts.name);
    const filter = redacted ? "<name>" : opts.name;
    const hint =
      opts.action === "audit"
        ? ` -- audit takes no <name>; filter with \`--secret ${filter}\` or \`--server ${filter}\``
        : ` -- ${opts.action} takes no <name>`;
    return refuse(`unexpected argument ${quoted}${hint}`);
  }
  if (opts.noRecovery && !NO_RECOVERY_ACTIONS.includes(opts.action)) {
    return refuse("--no-recovery applies to `set`, `reset`, `rotate` and `recover` only");
  }
  if (opts.file !== undefined && opts.action !== "recover") {
    return refuse("--file applies to `recover` only");
  }
  // The usage text marks these flags "(set only)" / "(audit only)", but the
  // parser used to accept and then silently drop them on every other action:
  // `secrets get NAME --stdin` and `secrets list --secret GH` both looked
  // like they did something. Refuse instead of ignoring. (--force is the one
  // flag still accepted everywhere and ignored off remove/reset/set, as the
  // usage text says: refusing it would turn a harmless `rotate --force` in
  // someone's script into an exit 2.)
  if (opts.action !== "set" && (opts.value !== undefined || opts.fromStdin)) {
    const flag = opts.value !== undefined ? "--value" : "--stdin";
    return refuse(`${flag} applies to \`set\` only`);
  }
  // Two sources for one value. runSecrets takes --value and never reads
  // stdin, so `set NAME --value v --stdin` used to store "v" while whatever
  // was piped in was dropped unread -- the same silent ignore as above.
  if (opts.value !== undefined && opts.fromStdin) {
    return refuse("--value and --stdin are mutually exclusive -- pass the value one way");
  }
  // An empty --value is refused HERE for the same reason the name check
  // below is: runSecrets's own "cannot be empty" check sits after the
  // passphrase prompt and the scrypt derivation, so `--value ""` cost the
  // user a passphrase entry before hearing the value was never acceptable.
  // runSecrets keeps its check as the backstop for programmatic callers.
  if (opts.value !== undefined && opts.value.length === 0) {
    return refuse("Secret value cannot be empty.");
  }
  if (opts.action !== "audit" && (opts.secretFilter !== undefined || opts.serverFilter !== undefined)) {
    const flag = opts.secretFilter !== undefined ? "--secret" : "--server";
    return refuse(`${flag} applies to \`audit\` only`);
  }
  if ((opts.action === "set" || opts.action === "get" || opts.action === "remove") && !opts.name) {
    return refuse("<name> is required");
  }
  // Reject a name no ${secret:NAME} reference could ever address BEFORE any
  // prompt or key derivation. setSecret enforces the same rule, but only
  // after resolvePassphrase, the ~100ms scrypt derivation and the no-echo
  // value prompt -- so `yaw-mcp secrets set "my token"` used to make the
  // user type two secrets before hearing the name was never valid. The
  // regex is IMPORTED from secrets-vault.js, never re-spelled here: a
  // duplicated copy of this pattern was itself a finding in this repo.
  // Only `set` is checked. get/remove already short-circuit to `No secret
  // named "..."` without a prompt, and a vault written before the rule
  // existed must stay readable/removable by its legacy name.
  if (opts.action === "set" && opts.name !== undefined && !SECRET_NAME_RE.test(opts.name)) {
    return refuse(
      `invalid secret name ${shown(opts.name)} -- use letters, digits, "_", "." or "-" only; other characters can never be referenced as \${secret:NAME}`,
    );
  }
  return { ok: true, options: opts };
}

/** What a refusal adds when it held back a token shaped like a recovery
 *  code. */
const RECOVERY_CODE_IN_ARGV_NOTE =
  "A recovery code is never passed on the command line -- `yaw-mcp secrets recover` asks for it at a no-echo prompt -- and one typed there is now in your shell history";

/** Whether `token` has the 28-symbol shape of a recovery code (prefix,
 *  separators and Crockford aliases allowed), whether or not its check
 *  symbols agree. */
function hasRecoveryCodeShape(token: string): { shaped: boolean; checksPass: boolean } {
  try {
    parseRecoveryCode(token).fill(0);
    return { shaped: true, checksPass: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    return { shaped: msg === RECOVERY_CODE_TYPO_ERROR, checksPass: false };
  }
}

/** A token an argument refusal must not echo: one that starts with the
 *  "YAWR" prefix (any case), or has a code's shape -- a mistyped code
 *  included. Broad on purpose: it only decides what a refusal quotes. */
function looksLikeRecoveryCode(token: string): boolean {
  return /^\s*yawr/i.test(token) || hasRecoveryCodeShape(token).shaped;
}

/** A <name> refused outright: a code's shape AND either the prefix or check
 *  symbols that agree -- narrow, so a real secret name (YAWR_TOKEN, or a long
 *  run of letters that happens to have 28 symbols) still parses. */
function isRecoveryCodeShapedName(token: string): boolean {
  const { shaped, checksPass } = hasRecoveryCodeShape(token);
  return shaped && (checksPass || /^\s*yawr/i.test(token));
}

export interface SecretsCommandResult {
  exitCode: number;
}

/** Every refusal runSecrets and its helpers print, rendered one way: under
 *  --json a one-line `{"ok":false,"error":...}` envelope on `err`, otherwise
 *  `yaw-mcp secrets <action>: <msg>` -- the action label always, so the same
 *  message never carries two prefixes depending on which copy caught it (the
 *  set block used to spell one refusal `secrets:` and its neighbours
 *  `secrets set:`). `action` is empty only for a call with no valid action.
 *  The argument refusals are parseSecretsArgs' own (index.ts prints them,
 *  with the usage text after the prose line) and follow the same label rule:
 *  `yaw-mcp secrets <action>:` once the action is parsed, `yaw-mcp secrets:`
 *  for one refused before it.
 *
 *  `detail` is a second prose line, indented under the first. Under --json it
 *  is appended to `error`, or with `detailAsHint` carried as its own `hint`
 *  field (get's decrypt failure keeps the raw crypto error apart from the
 *  fix). `fields` adds discriminators to the envelope (`cancelled`,
 *  `aborted`). Returns the result the caller hands back. */
function failResult(
  io: SecretsIo,
  json: boolean | undefined,
  action: string,
  msg: string,
  opts: { exitCode?: number; detail?: string; detailAsHint?: boolean; fields?: Record<string, unknown> } = {},
): SecretsCommandResult {
  const { exitCode = 1, detail, detailAsHint = false, fields } = opts;
  if (json) {
    const error = detail !== undefined && !detailAsHint ? `${msg} ${detail}` : msg;
    const hint = detail !== undefined && detailAsHint ? { hint: detail } : {};
    io.err(`${JSON.stringify({ ok: false, error, ...hint, ...fields })}\n`);
  } else {
    io.err(`yaw-mcp secrets${action ? ` ${action}` : ""}: ${msg}\n${detail !== undefined ? `  ${detail}\n` : ""}`);
  }
  return { exitCode };
}

/** One `err` line for a non-fatal condition loadVault met on a vault it still
 *  returned (VaultLoadWarning: a malformed check marker on a v1/v2 vault,
 *  which it ignores, or a malformed v3 recovery slot, which it keeps but
 *  cannot use). Every loadVault call in this file passes this as
 *  `onWarning`, which also stops loadVault logging on its own: its log()
 *  lines go to process.stderr, past
 *  the `io` sink, and on the CLI surface they are prose -- a malformed marker
 *  made list/get/set/remove/rotate SUCCEED under --json with a non-JSON line
 *  on stderr, and a vault that is not JSON (or cannot be read) put one ahead
 *  of the `{"ok":false}` envelope. Under --json the warning is its own JSON
 *  line with `warning` as the discriminator, like schemaBehindNotice's. */
function vaultLoadWarningNotice(io: SecretsIo, warning: VaultLoadWarning, json: boolean | undefined): void {
  if (json) {
    io.err(`${JSON.stringify({ warning: warning.kind, path: warning.path, message: warning.message })}\n`);
    return;
  }
  io.err(`yaw-mcp secrets: warning -- ${warning.path}: ${warning.message}.\n`);
}

/** The sentence for a vault file that exists but cannot be read: its path,
 *  and the errno (the error's message when it carries none). Both refusals
 *  for that state use it -- safeLoadVault's when loadVault's own read fails,
 *  vaultUnreadableResult's when the baseline fingerprint's read does -- so
 *  every action that refuses over it names the same file and cause. The
 *  path has to be added here: Node's message for a read-phase errno
 *  (EISDIR, EIO) names none, and loadVault rethrows that error as it got
 *  it. */
function vaultUnreadableMessage(path: string, error: NodeJS.ErrnoException): string {
  return `could not read the vault file at ${path} (${error.code ?? error.message}) -- fix that and re-run.`;
}

/** Wrap loadVault so a corrupt or unreadable on-disk vault surfaces a
 *  named, actionable message to the user rather than crashing the
 *  process. ENOENT still resolves to null (vault absent) -- only real
 *  errors throw out of loadVault. We catch them here and translate to
 *  a structured result the caller can return as exitCode:1: a corrupt
 *  entry gets its fix-by-hand hint, a failed read (an errno) gets
 *  vaultUnreadableMessage, and every other error -- each one loadVault
 *  builds with the path in it -- passes through as its message. loadVault's
 *  warnings come back through vaultLoadWarningNotice. */
async function safeLoadVault(
  path: string,
  io: SecretsIo,
  json: boolean | undefined,
  action: string,
): Promise<{ ok: true; vault: VaultFile | null } | { ok: false; result: SecretsCommandResult }> {
  try {
    return { ok: true, vault: await loadVault(path, { onWarning: (w) => vaultLoadWarningNotice(io, w, json) }) };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    // Branch on the ERROR TYPE, not on the message text. The old
    // /vault corrupt at entry (.+)$/ sniff is the discipline
    // unlockErrorMessage was fixed to avoid, and it failed for exactly the
    // input it most needed to handle: a legacy entry name containing a
    // newline defeats `.+$` (which cannot cross one), so the actionable hint
    // silently degraded to the raw message. NOTE: loadVault validates EVERY
    // entry, so `secrets remove <name>` cannot clear it either -- the fix has
    // to happen in the file itself.
    const name = err instanceof VaultEntryCorruptError ? err.entryName : undefined;
    // Same rule for a failed read: an errno `code` marks the error readFile
    // threw (the ones loadVault builds itself carry none). Passed through
    // bare, `list` and `get` on a vault that is a directory printed
    // "EISDIR: illegal operation on a directory, read", naming no file,
    // while set/remove/rotate/reset named it for the same state.
    const readError =
      err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string"
        ? (err as NodeJS.ErrnoException)
        : undefined;
    const msg = name
      ? `secret entry ${name} is corrupt, and every secrets command fails until it is gone. Delete the "${name}" key from ${path} by hand (or run \`yaw-mcp secrets reset\` to start the vault over -- it keeps the old file), then re-add it with \`yaw-mcp secrets set ${name}\`.`
      : readError
        ? vaultUnreadableMessage(path, readError)
        : raw;
    return { ok: false, result: failResult(io, json, action, msg) };
  }
}

/** "The vault file exists but could not be read", for the fingerprint
 *  guard below. A branded object (never a hex digest, never the null that
 *  means "file absent") carrying the read error so the refusal can name
 *  the real errno, as safeLoadVault does for get/list. An unreadable file at
 *  either end of the comparison must read as CHANGED (refuse to save),
 *  never as a match. */
interface VaultUnreadable {
  readonly unreadable: true;
  readonly error: NodeJS.ErrnoException;
}
type VaultFingerprint = string | null | VaultUnreadable;

function isVaultUnreadable(fp: VaultFingerprint): fp is VaultUnreadable {
  return typeof fp === "object" && fp !== null && fp.unreadable === true;
}

/** sha256 of the vault file's current bytes; null when the file does not
 *  exist. Same role as trust-cmd's re-read-before-grant hash. */
async function vaultFingerprint(path: string): Promise<VaultFingerprint> {
  try {
    return createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return e.code === "ENOENT" ? null : { unreadable: true, error: e };
  }
}

/** True when the vault on disk no longer matches the bytes the command
 *  loaded. Every mutating secrets action blocks on unbounded interactive
 *  pauses (confirmations, passphrase and value prompts) between its load
 *  and its save; without this check, a concurrent `secrets set` in
 *  another terminal -- or a `rotate` the user was just told succeeded --
 *  was silently reverted by the stale in-memory snapshot. Mirrors
 *  trust-cmd's "a prompt is an unbounded pause" re-read-and-refuse.
 *
 *  This is a re-check, NOT a lock: the window between it and the rename in
 *  saveVault stays open, so two scripted non-interactive writes started in
 *  the same instant can both pass it and the second rename wins. That is
 *  the accepted shape today -- the guard exists for the interactive pauses,
 *  which are seconds to minutes wide. If scripted parallel writes ever
 *  become a use case, the fix is an advisory lock file around the whole
 *  read-modify-write, not a tighter re-check. */
async function vaultChangedSinceLoad(path: string, baseline: VaultFingerprint): Promise<boolean> {
  const now = await vaultFingerprint(path);
  if (isVaultUnreadable(now) || isVaultUnreadable(baseline)) return true;
  return now !== baseline;
}

/** Refusal for a vault file that exists but could not be read for the
 *  baseline fingerprint. Emitted BEFORE any prompt: the pre-save re-check
 *  treats an unreadable baseline as "changed", so continuing would only
 *  collect the user's input and then refuse with the wrong reason. Its
 *  sentence is vaultUnreadableMessage's, the one get/list print through
 *  safeLoadVault for the identical on-disk state; the "Nothing was written."
 *  after it is this refusal's own, since only the actions that write reach
 *  it (set, remove, rotate, reset, recover -- for the vault path and for a
 *  --file source -- and recovery new|remove). */
function vaultUnreadableResult(
  io: SecretsIo,
  json: boolean | undefined,
  action: string,
  path: string,
  fp: VaultUnreadable,
): SecretsCommandResult {
  return failResult(io, json, action, `${vaultUnreadableMessage(path, fp.error)} Nothing was written.`);
}

/** Persist the vault. Returns null on success, or the CAUSE of the failure
 *  -- the errno when there is one, the message otherwise -- for the caller
 *  to word its own envelope around.
 *
 *  saveVault can reject for reasons that have nothing to do with the vault's
 *  contents -- EACCES on the config dir, ENOSPC, EXDEV on the atomic rename
 *  across a mount boundary. Awaited bare, that rejection unwound all the way
 *  to the CLI entry point, which prints prose (`yaw-mcp secrets: <msg>`) --
 *  so a `--json` caller that had received clean JSON envelopes for every
 *  other failure got a bare prose line on stderr for this one and its parse
 *  broke. saveVaultOrReport below is the sentence every action but `reset`
 *  wants; reset's disk state on a failed write is not "nothing was saved"
 *  (a copy of the old vault has already been taken), so it builds its own
 *  from the cause. */
async function trySaveVault(path: string, vault: VaultFile): Promise<string | null> {
  try {
    await saveVault(path, vault);
    return null;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return e.code ?? (err instanceof Error ? err.message : String(err));
  }
}

/** trySaveVault, with the failure rendered as this command's normal error
 *  envelope. Returns null on success, or the result the caller must return. */
async function saveVaultOrReport(
  path: string,
  vault: VaultFile,
  io: SecretsIo,
  json: boolean | undefined,
  action: string,
): Promise<SecretsCommandResult | null> {
  const cause = await trySaveVault(path, vault);
  if (cause === null) return null;
  return failResult(io, json, action, `could not write the vault file at ${path} (${cause}) -- nothing was saved.`);
}

/** Standard refusal for a vault that changed under a prompt. */
function vaultChangedResult(io: SecretsIo, json: boolean | undefined, action: string): SecretsCommandResult {
  return failResult(
    io,
    json,
    action,
    "the vault changed on disk while this command was waiting for input -- nothing was written. Re-run to work from the current vault.",
  );
}

/** Render an unlock() failure for the user.
 *
 *  unlock() reports the corrupt-verification-token case distinctly from a
 *  wrong passphrase, but it cannot name the file the vault came from, so
 *  the actionable fix hint is attached here. Compared against the exported
 *  constants rather than sniffed out of the message text -- the same
 *  discipline safeLoadVault's corrupt-entry hint should have had. The
 *  wrong-passphrase case gets the one pointer this command can offer: a
 *  passphrase that is FORGOTTEN, not mistyped, has no way back in, and until
 *  `reset` existed nothing anywhere said so -- `set` reported the wrong
 *  passphrase and exited 1, with no pointer. Every other unlock error passes
 *  through verbatim (VAULT_SLOT_DAMAGED_ERROR carries its own pointer at
 *  `recover`).
 *
 *  The forgotten-passphrase pointer names `recover` only when `vault` has a
 *  usable recovery slot: sending a user without a code to a command that
 *  will refuse them is worse than today's reset text. */
function unlockErrorMessage(err: unknown, path: string, vault?: VaultFile | null): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg === VAULT_CHECK_CORRUPT_ERROR) {
    return `${msg}. ${vaultCheckCorruptHint(path)}`;
  }
  if (msg === VAULT_WRONG_PASSPHRASE_ERROR) {
    if (vault && recoveryStatus(vault).state === "set") {
      return `${msg}. If it is forgotten, \`yaw-mcp secrets recover\` sets a new one with the vault's recovery code and keeps every entry (\`yaw-mcp secrets reset\` starts over without it).`;
    }
    return `${msg}. If it is forgotten, \`yaw-mcp secrets reset\` moves this vault aside and starts a new one (the old file is kept).`;
  }
  return msg;
}

/** Forget the unlock this device remembered for the vault at `path`, after a
 *  command REPLACED the vault's key (rotate, reset, recover, `recovery new`,
 *  `recovery remove`). Not load-bearing for correctness -- the record is bound
 *  to the old key slot, so the next look would discard it as stale -- but a
 *  key for a vault the user just re-keyed (often because the old passphrase
 *  leaked or was forgotten) should not sit on disk until then: it still opens
 *  a backup of the old file. Never throws. */
async function forgetRememberedUnlock(path: string, opts: SecretsCommandOptions): Promise<ForgetOutcome> {
  return await forgetVaultUnlock(path, opts.rememberOptions);
}

/** What forgetVaultUnlock answers: "cleared" (a record existed and is gone),
 *  "none" (nothing to forget) or "failed" (a record is still on disk). */
type ForgetOutcome = Awaited<ReturnType<typeof forgetVaultUnlock>>;

/** After a re-key: one line saying this device was signed out, only when a
 *  remembered unlock was really cleared -- and one on `err` when its record
 *  could not be removed. Human output only: the --json envelopes of the
 *  re-keying commands are unchanged. */
function signedOutNotice(io: SecretsIo, json: boolean | undefined, forgot: ForgetOutcome, path: string): void {
  if (json) return;
  if (forgot === "cleared") {
    io.out("This device was signed out: the unlock it remembered was for the old key and has been forgotten.\n");
  } else if (forgot === "failed") {
    io.err(
      `yaw-mcp secrets: warning -- could not remove ${vaultUnlockPath(path)}, the unlock this device remembered for the OLD key. Delete it by hand.\n`,
    );
  }
}

/** Standard result for a ^C at any prompt (passphrase, value, or
 *  confirmation). */
function cancelledResult(io: SecretsIo, json: boolean | undefined, action: string): SecretsCommandResult {
  return failResult(io, json, action, "Cancelled.", { exitCode: 130, fields: { cancelled: true } });
}

/** Standard result for a confirmation the user declined (or let default
 *  to no). Exit 1, matching install-cmd's "Aborted." abort path -- the
 *  command did not do what was asked, so it must not report success. */
function abortedResult(io: SecretsIo, json: boolean | undefined, action: string): SecretsCommandResult {
  return failResult(io, json, action, "Aborted.", { fields: { aborted: true } });
}

/** The terminal streams every prompt in this file uses and every TTY check
 *  looks at: `opts.io` when an embedder or test injected it, else the
 *  process's own. Spelled once -- the `opts.io?.x ?? process.x` pair used to
 *  be repeated at each prompt site. `stderr` is read only under --json (see
 *  promptStream). */
function termStreams(opts: Pick<SecretsCommandOptions, "io">): {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
} {
  return {
    stdin: (opts.io?.stdin ?? process.stdin) as NodeJS.ReadStream,
    stdout: opts.io?.stdout ?? process.stdout,
    stderr: opts.io?.stderr ?? process.stderr,
  };
}

/** Where the prompt text goes: the prompts themselves, reset's preamble and
 *  the "cannot be empty" / "did not match" retry lines -- the end promptEnd
 *  picks. stdout normally, the terminal the user is answering on; stderr
 *  under --json, and stderr when stdout is redirected but stderr is still the
 *  terminal. Always the stream, not the `io.err` callback, which stays one
 *  JSON object per line under --json. */
function promptStream(opts: SecretsCommandOptions): NodeJS.WritableStream {
  const { stdout, stderr } = termStreams(opts);
  return promptEnd(opts) === "stderr" ? stderr : stdout;
}

/** Which ends are a TTY. Reads the INJECTED streams (never process.stdin
 *  directly) so tests drive it the same way they drive the passphrase
 *  prompts. Split out from isInteractiveTTY because the refusal message
 *  has to name the end that ACTUALLY failed.
 *
 *  Each end is reported as it is; which output end a prompt needs is
 *  promptEnd's call (stdout normally, stderr under --json). */
function ttyEnds(opts: SecretsCommandOptions): { stdin: boolean; stdout: boolean; stderr: boolean } {
  const { stdin, stdout, stderr } = termStreams(opts);
  return {
    stdin: (stdin as { isTTY?: boolean }).isTTY === true,
    stdout: (stdout as { isTTY?: boolean }).isTTY === true,
    stderr: (stderr as { isTTY?: boolean }).isTTY === true,
  };
}

/** The output end the prompts are shown on -- the stream promptStream picks.
 *  Under --json that is stderr, and stdout is the result envelope, so stdout
 *  plays no part in whether a prompt can run: `secrets get GH --json >
 *  out.json` at a terminal must still prompt (on stderr) for the passphrase.
 *  A `--json 2>log` run must not -- the question would land in the log and
 *  leave the user typing at nothing.
 *
 *  Without --json it is stdout, unless stdout is redirected and stderr is
 *  still a terminal: then stderr, the same rule generalised. `secrets get GH
 *  > file` is the form SECRETS_USAGE recommends for `get`, and refusing its
 *  passphrase prompt because stdout is not a TTY made that advice work only
 *  with YAW_MCP_VAULT_PASSPHRASE set. The value still goes to stdout; only
 *  the questions move. An embedder that injected streams but no stderr has
 *  no second end to fall back to, so it keeps stdout (and the refusal). */
function promptEnd(opts: SecretsCommandOptions): "stdout" | "stderr" {
  if (opts.json) return "stderr";
  if (opts.io !== undefined && opts.io.stderr === undefined) return "stdout";
  const ends = ttyEnds(opts);
  return !ends.stdout && ends.stderr ? "stderr" : "stdout";
}

/** Can we prompt? Both ends must be a TTY: stdin to read the answer, and the
 *  end the question is shown on (promptEnd) -- the shared verdict
 *  (isInteractivePrompt in readline-question.ts) over this command's injected
 *  streams, with that end standing in for stdout. `secrets` has no isTTY /
 *  promptAnswer seam, so only the streams are handed on; ttyEnds above stays
 *  for the refusal that names WHICH end failed. */
function isInteractiveTTY(opts: SecretsCommandOptions): boolean {
  const { stdin } = termStreams(opts);
  return isInteractivePrompt({ io: { stdin, stdout: promptStream(opts) } });
}

/** Name the end(s) that are not a TTY, for the non-interactive refusal.
 *  Naming stdin unconditionally was wrong for the common
 *  `yaw-mcp secrets remove NAME 2>&1 | cat` shape: run from an interactive
 *  shell that has a perfectly good TTY stdin and only piped OUTPUT, so the
 *  message sent the user to inspect the wrong half of their pipeline. Under
 *  --json the output end judged is stderr (promptEnd), never stdout; without
 *  it, "stdout" stands for both output ends: promptEnd moves to stderr only
 *  when that one is a terminal, so when the output end is at fault, neither
 *  is a terminal. */
function nonTTYEnds(opts: SecretsCommandOptions): string {
  const ends = ttyEnds(opts);
  const end = promptEnd(opts);
  const why = opts.json ? " (--json writes the prompts there)" : "";
  if (!ends.stdin && !ends[end]) return `neither stdin nor ${end} is a TTY${why}`;
  if (!ends[end]) return `${end} is not a TTY${why}`;
  return "stdin is not a TTY";
}

/** The "cannot obtain a passphrase" refusal, worded for WHY resolvePassphrase
 *  or resolveNewPassphrase came back null -- there are three causes, and the
 *  one-size "Set X or run from a TTY so we can prompt" used to be printed for
 *  all of them, including to a user sitting at the TTY it sent them to:
 *
 *    - `supplied` is "": an embedder passed an empty passphrase hook
 *      (opts.passphrase / opts.newPassphrase), which counts as none.
 *    - The session IS interactive: the prompt ran and MAX_PASSPHRASE_PROMPTS
 *      attempts were used up -- every entry empty or, with `confirm`, the two
 *      entries never matching.
 *    - It is not: no prompt could be shown. The default wording sends the
 *      user to "a TTY" -- which is actively WRONG on Git Bash / MSYS, where
 *      the user IS sitting at a terminal but MSYS emulates it with named
 *      pipes, so Node reports isTTY false and the prompt can never fire.
 *      When the env says MSYS, name the real cause and the remedies instead
 *      of telling the user their terminal does not exist. MSYSTEM is set by
 *      every Git Bash flavour (MINGW64 / MINGW32 / UCRT64 / MSYS). */
function promptUnavailableMessage(
  opts: SecretsCommandOptions,
  required: string,
  envVar: string,
  how: { confirm?: boolean; supplied?: string } = {},
): string {
  if (how.supplied !== undefined && how.supplied.length === 0) {
    return `${required} The passphrase supplied by the caller is empty.`;
  }
  if (isInteractiveTTY(opts)) {
    const what = how.confirm
      ? `No passphrase was set after ${MAX_PASSPHRASE_PROMPTS} attempts: each entry was empty or the two entries did not match.`
      : `No passphrase was entered after ${MAX_PASSPHRASE_PROMPTS} attempts.`;
    return `${required} ${what} Run the command again, or set ${envVar}.`;
  }
  if ((process.env.MSYSTEM ?? "") !== "") {
    return `${required} Node cannot prompt under Git Bash/MSYS -- the terminal is emulated with pipes, not a TTY. Set ${envVar}, run under winpty (winpty yaw-mcp ...), or use PowerShell/cmd.`;
  }
  // Name the end that is redirected, as the value-prompt refusal does: a
  // `--json 2>err.log` run at a terminal otherwise read "run from a TTY" to
  // a user who is sitting at one.
  return `${required} Set ${envVar} or run from a TTY so we can prompt (${nonTTYEnds(opts)}).`;
}

/** Ask a destructive-action question on the TTY. Defaults to NO: only an
 *  explicit y/yes proceeds, so a bare Enter (or ^D, or anything else)
 *  leaves the vault alone. Echoes what is typed -- a confirmation is not
 *  a secret -- but otherwise shares the passphrase reader, so ^C still
 *  cancels the whole command instead of counting as "no". */
async function promptYesNo(opts: SecretsCommandOptions, question: string): Promise<boolean | Cancelled> {
  const answer = await readLineFromTTY(termStreams(opts).stdin, promptStream(opts), `${question} [y/N] `, true);
  if (answer === CANCELLED) return CANCELLED;
  const a = answer.trim().toLowerCase();
  return a === "y" || a === "yes";
}

/** Warn (never block) when an ACCEPTED passphrase is under the soft floor.
 *
 *  Applies to the env vars and every TTY prompt, not just the env var (the
 *  embedder hooks opts.passphrase / opts.newPassphrase are not warned).
 *  Warning only on the env path was backwards: the interactive prompt is
 *  the one place a human actually CHOOSES a passphrase, so `secrets set` on
 *  a fresh vault could create it under "abc" with no feedback while the
 *  equivalent YAW_MCP_VAULT_PASSPHRASE=abc run warned. Against the exfil
 *  threat model the vault is built for (offline attack on the stolen file),
 *  a 3-character passphrase is trivially brute-forced regardless of which
 *  path it came in on.
 *
 *  Always the `err` channel (stderr by default), never `out`: stdout
 *  carries `get`'s cleartext value and the --json envelopes, and a warning
 *  must never pollute either. The same `io.err` every error envelope takes,
 *  not a separate stream -- this used to write to `opts.io.stderr`, so an
 *  embedder supplying only the callbacks got this one line on
 *  process.stderr and everything else through `err`.
 *
 *  Under --json it is one JSON LINE, for the reason schemaBehindNotice gives:
 *  every failure envelope goes to `err` too, and this warning fires at the
 *  passphrase step -- BEFORE a `{"ok":false}` from the changed-on-disk
 *  re-check or a failed write -- so a prose line here made that stderr
 *  unparseable to a --json wrapper. `warning` is its discriminator. */
function warnIfShortPassphrase(
  io: SecretsIo,
  json: boolean | undefined,
  passphrase: string,
  subject: string,
  hint?: string,
): void {
  if (passphrase.length >= MIN_PASSPHRASE_WARN_LEN) return;
  if (json) {
    io.err(
      `${JSON.stringify({
        warning: "short-passphrase",
        subject,
        min_length: MIN_PASSPHRASE_WARN_LEN,
        ...(hint ? { hint } : {}),
      })}\n`,
    );
    return;
  }
  io.err(
    `yaw-mcp secrets: warning -- ${subject} is shorter than ${MIN_PASSPHRASE_WARN_LEN} characters; consider a longer passphrase.${
      hint ? ` ${hint}` : ""
    }\n`,
  );
}

/** One-time guidance printed when `set` CREATES the vault.
 *
 *  The gap this closes: STORING a secret and USING one happen in two
 *  different processes. `secrets set` runs in the user's own shell, where
 *  the passphrase was just supplied. The "${secret:NAME}" substitution runs
 *  inside the yaw-mcp that the MCP CLIENT spawns (upstream.ts's
 *  resolveServerEnv), which has its own environment and cannot prompt for
 *  anything. Set the passphrase only in the shell you typed this command
 *  in and you get a vault that works perfectly from the CLI and a server
 *  that refuses to start, with nothing on either surface connecting the
 *  two. No SUCCESS path in the CLI mentioned the env var at all before
 *  this -- it was discoverable by reading the README, or by hitting the
 *  failure and reading the error.
 *
 *  Fires on vault CREATION only: once per vault, at the one moment the
 *  user has just proven they intend to use secrets, and never again on the
 *  second or the hundredth `set`. doctor carries the standing check from
 *  there on, including for vaults created before this nudge existed.
 *
 *  Always stderr, even under --json: stdout carries the JSON envelope and
 *  `get`'s cleartext, and neither may be polluted. Same rule as
 *  warnIfShortPassphrase -- and, like it, one JSON line under --json rather
 *  than prose, so the stderr a wrapper parses stays JSON throughout. Reports
 *  only WHETHER the env var is set, never its value -- CLI output gets
 *  pasted into bug reports. */
function freshVaultNudge(io: SecretsIo, path: string, json: boolean | undefined): void {
  const envSet = (process.env.YAW_MCP_VAULT_PASSPHRASE ?? "").length > 0;
  if (json) {
    io.err(
      `${JSON.stringify({
        warning: "vault-created",
        path,
        env_set_here: envSet,
        hint: envSet
          ? "YAW_MCP_VAULT_PASSPHRASE is set in this shell; the yaw-mcp your MCP client launches has its own environment -- set it there too. `yaw-mcp doctor` reports whether it is set."
          : "set YAW_MCP_VAULT_PASSPHRASE in the environment your MCP client launches yaw-mcp from; without it a server referencing ${secret:...} asks in-session or fails to start. `yaw-mcp doctor` reports whether it is set.",
      })}\n`,
    );
    return;
  }
  // Plain quoted strings, not template literals: every line below carries a
  // literal "${secret:...}" that a template literal would try to interpolate.
  const lines = envSet
    ? [
        "  YAW_MCP_VAULT_PASSPHRASE is set in THIS shell, but ${secret:NAME} refs are resolved",
        "  by the yaw-mcp your MCP client launches, which has its own environment -- set it",
        "  there too, or that process starts locked. `yaw-mcp doctor` reports whether it is set.",
      ]
    : [
        "  yaw-mcp resolves ${secret:NAME} refs at server-spawn time and needs this passphrase",
        "  to do it. Set YAW_MCP_VAULT_PASSPHRASE in the environment your MCP client launches",
        "  yaw-mcp from. Without it, a server whose env references ${secret:...} asks for the",
        "  passphrase in-session (on clients that support elicitation) or fails to start.",
        "  `yaw-mcp doctor` reports whether it is set.",
      ];
  io.err(`yaw-mcp secrets: created the vault at ${path}.\n${lines.join("\n")}\n`);
}

/** One `err` line for a warning loadLocalBundles raised while secretConsumers
 *  read bundles.json. Under --json it is its own JSON line with `warning` as
 *  the discriminator, like vaultLoadWarningNotice's; `path` and the loader's
 *  other fields (a position, an errno -- never file content) ride along. */
function bundlesLoadWarningNotice(
  io: SecretsIo,
  warning: { message: string; data?: Record<string, unknown> },
  json: boolean | undefined,
): void {
  if (json) {
    io.err(`${JSON.stringify({ warning: "bundles-load", message: warning.message, ...warning.data })}\n`);
    return;
  }
  // The path, then where or why: the parse position bare (it already reads
  // "at line L, column C"), every other field as key=value (error=, code=).
  // Without them this line said a file was ignored and not where it broke.
  const data = warning.data ?? {};
  const details: string[] = [];
  if (typeof data.path === "string") details.push(data.path);
  if (typeof data.location === "string") details.push(data.location);
  for (const [k, v] of Object.entries(data)) {
    if (k === "path" || k === "location") continue;
    if (typeof v === "string" || typeof v === "number") details.push(`${k}=${v}`);
  }
  io.err(`yaw-mcp secrets: warning -- ${warning.message}${details.length > 0 ? ` (${details.join("; ")})` : ""}.\n`);
}

/** Run `fn` with everything written to process.stderr held back, and return
 *  it as lines alongside the result. For the one call below whose callee logs
 *  through logger.ts on paths that take no warning sink. The real write is
 *  restored before this returns, whether `fn` resolved or threw. */
async function withStderrHeld<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const real = process.stderr.write;
  let held = "";
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]): boolean => {
    held += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
    const done = rest[rest.length - 1];
    if (typeof done === "function") (done as () => void)();
    return true;
  }) as typeof process.stderr.write;
  try {
    const value = await fn();
    return { value, lines: held.split("\n").filter((l) => l !== "") };
  } finally {
    process.stderr.write = real;
  }
}

/** One `err` line, under --json, for a line the bundles load wrote to
 *  process.stderr itself. A logger.ts warn or error -- its plain CLI sentence
 *  (`yaw-mcp: warning: ...`) or its structured record ({level, msg, ...}) --
 *  becomes a {"warning":"bundles-load"} line like bundlesLoadWarningNotice's.
 *  Any other JSON object (a line that notice already wrote through a default
 *  `io.err`, a debug record the operator asked for) passes through as it is. */
function heldStderrLineNotice(io: SecretsIo, line: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    parsed = undefined;
  }
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const { level, msg, ts: _ts, ...data } = parsed as Record<string, unknown>;
    if ((level === "warn" || level === "error") && typeof msg === "string") {
      io.err(`${JSON.stringify({ ...data, warning: "bundles-load", message: msg })}\n`);
    } else {
      io.err(`${line}\n`);
    }
    return;
  }
  const message = line.replace(/^yaw-mcp: (?:warning|error): /, "");
  io.err(`${JSON.stringify({ warning: "bundles-load", message })}\n`);
}

/** Which configured servers reference `${secret:NAME}`, from the bundles.json
 *  every other CLI command loads (an approved project file, else the
 *  user-global one). `namespaces` is sorted and empty when nothing references
 *  the name, or when there is no bundles.json at all (`path` null).
 *
 *  null means UNKNOWN, not "none": the loader threw, or a bundles.json exists
 *  but did not parse. Reporting "no server uses this" off a file we could not
 *  read would talk the user out of the restart they actually need.
 *
 *  The map scanned per server is the one doctor's vault section scans, for
 *  the same reason: a local server's refs ride in `env`, a remote one's in
 *  `headers` (its `env` is never sent). The scan itself is secrets-vault's
 *  shared collectSecretRefNames, never a local matchAll over SECRET_REF_RE.
 *  A git entry also names a vault secret OUTSIDE those maps, as the bare
 *  NAME in `git.tokenSecret` (types.ts), and that counts as a reference too:
 *  the token is read at clone time, so a replaced one matters to that server.
 *
 *  This is the bundles.json THIS process resolves from ITS cwd. A running
 *  yaw-mcp resolved its own from the cwd its client launched it in, so the
 *  two can differ (a project file here, the user-global one there); the
 *  notice below words its restart advice with that in mind. */
async function secretConsumers(
  name: string,
  home: string,
  cwd: string | undefined,
  io: SecretsIo,
  json: boolean | undefined,
): Promise<{ path: string | null; namespaces: string[] } | null> {
  const load = () =>
    loadLocalBundles({
      cwd: cwd ?? process.cwd(),
      home,
      env: process.env,
      // The loader's own warn lines (an unreadable or invalid bundles.json),
      // taken through `io.err` instead of logger.ts: a prose line written
      // straight to process.stderr bypassed the sink, and under --json it broke
      // the one-JSON-object-per-line stderr SECRETS_USAGE describes.
      onWarning: (w) => bundlesLoadWarningNotice(io, w, json),
    }).catch(() => null);
  let loaded: Awaited<ReturnType<typeof load>>;
  if (json) {
    // That sink does not reach the load's project-dir walk or its trust-store
    // read: both still log through logger.ts (an untrusted .yaw-mcp/ outside
    // $HOME, a corrupt trust store), as prose on the CLI. Under --json those
    // lines are held and re-issued as JSON, so the contract above holds for
    // them too. In text mode they are left exactly where they were.
    const held = await withStderrHeld(load);
    for (const line of held.lines) heldStderrLineNotice(io, line);
    loaded = held.value;
  } else {
    loaded = await load();
  }
  if (loaded === null) return null;
  if (loaded.config === null) return loaded.path === null ? { path: null, namespaces: [] } : null;
  const namespaces = loaded.config.servers
    .filter((s) => s.git?.tokenSecret === name || collectSecretRefNames(isRemoteEntry(s) ? s.headers : s.env).has(name))
    .map((s) => s.namespace)
    .sort();
  return { path: loaded.path, namespaces };
}

/** The `err` lines after a successful `set` that connect the vault write to
 *  the servers that consume it. Prose mode only: under --json the same facts
 *  ride in the result envelope (referenced_by, running_servers_stale).
 *
 *  The REPLACE case is the one that bites. A running yaw-mcp re-reads the
 *  vault at every spawn, but a server it has ALREADY spawned got the old
 *  value in its child env and keeps it until that child restarts -- and this
 *  CLI process cannot reach the running server to restart it. Nothing used to
 *  say so: the upstream just kept failing auth (seen with Lemon Squeezy until
 *  the server was unloaded by hand). So a replace always says something --
 *  who references the name and how to restart them, or that nothing does.
 *  "Nothing does" is only true of the file this process read (see
 *  secretConsumers), so that line still carries the restart advice for a
 *  yaw-mcp a client launched against a different bundles.json.
 *
 *  A first-time store is NOT proof that nothing running is stale. Resolution
 *  is fail-closed, so a server spawned while the name was missing was
 *  refused -- but `secrets remove NAME` then `secrets set NAME` (the usual
 *  rotate-by-hand) is a first store too, and a child spawned before the
 *  remove still holds the value it started with. So a referenced name always
 *  gets the restart advice; a first store only words it as the remove case.
 *  With no reference it stays SILENT in an existing vault -- a hint on every
 *  `set` is noise a scripted caller cannot turn off, the rule freshVaultNudge
 *  follows -- and gives the wiring hint only alongside that once-per-vault
 *  nudge. `referenceFollows` drops that hint entirely: the caller is writing
 *  the reference itself.
 *
 *  Names and namespaces only; the value is never in scope here. */
function secretConsumersNotice(
  io: SecretsIo,
  name: string,
  consumers: { path: string | null; namespaces: string[] } | null,
  replacing: boolean,
  isFresh: boolean,
  referenceFollows: boolean,
): void {
  // The one literal "${secret:" is escaped here, once; every line below
  // interpolates `ref` rather than spelling the marker again.
  const ref = `\${secret:${name}}`;
  if (consumers === null) {
    if (replacing) {
      io.err(
        `yaw-mcp secrets: could not read bundles.json to check which servers reference ${ref}.\n` +
          "  A running yaw-mcp keeps the OLD value in any server it already started with it, until that\n" +
          "  server restarts: unload it (mcp_connect_deactivate <namespace>) or reconnect yaw-mcp in your client.\n",
      );
    }
    return;
  }
  const where = consumers.path ?? "bundles.json";
  if (consumers.namespaces.length > 0) {
    const list = consumers.namespaces.join(", ");
    if (replacing) {
      io.err(
        `yaw-mcp secrets: ${ref} is referenced by: ${list} (${where}).\n` +
          "  A running yaw-mcp keeps the OLD value in any of these it has already started, until it\n" +
          "  restarts. Unload each one (mcp_connect_deactivate <namespace>; the next call starts it\n" +
          "  with the new value), or reconnect yaw-mcp in your MCP client.\n",
      );
    } else {
      io.err(
        `yaw-mcp secrets: ${ref} is referenced by: ${list} (${where}).\n` +
          "  yaw-mcp reads the vault at each server start, so they pick it up the next time they start.\n" +
          "  One a running yaw-mcp started before an earlier `secrets remove` of this name still holds\n" +
          "  the value it started with: unload it (mcp_connect_deactivate <namespace>) or reconnect yaw-mcp.\n",
      );
    }
    return;
  }
  const otherProject = replacing
    ? "  If your MCP client launches yaw-mcp from another project, its bundles.json can differ from\n" +
      "  this one: a server there that already started with the OLD value keeps it until it restarts\n" +
      "  (mcp_connect_deactivate <namespace>, or reconnect yaw-mcp in your client).\n"
    : "";
  // referenceFollows drops ONLY the point-an-env-value hint: a replace still
  // owes the other-project restart lines, since a yaw-mcp launched against a
  // different bundles.json may hold a child started with the OLD value.
  if (referenceFollows) {
    if (replacing) io.err(`yaw-mcp secrets: no server in ${where} references ${ref} yet.\n${otherProject}`);
    return;
  }
  if (!replacing && !isFresh) return;
  io.err(
    `yaw-mcp secrets: no server in ${where} references ${ref} yet. To use it, point an env value at it:\n` +
      `  yaw-mcp set <server> env.KEY='${ref}'\n` +
      otherProject,
  );
}

/** One `err` line when a loaded vault is behind this build's schema.
 *
 *  The v2 name binding (secrets-vault.ts's AAD) only engages for a file
 *  that SAYS v2, and only the rekeyVault commands (`rotate`, `recovery new`)
 *  rewrite the version of an existing vault:
 *  setSecret spreads the vault it was given, so a v1 file stays v1 through
 *  years of `set`s -- every entry position-independent (a blob swapped
 *  between PROD and DEV still decrypts) while the vault header and the
 *  CHANGELOG describe the binding as shipped. No surface told the user:
 *  not `list`, not `set`, not doctor. This is that surface -- once per
 *  command that loads such a vault, on `err` (never `out`, which carries
 *  `get`'s cleartext and the --json envelopes; same rule as
 *  warnIfShortPassphrase, and like it, it fires under --json too). Only
 *  list and get/set/remove call it; rotate, recovery, recover and reset own
 *  their flows and do not (rotate and `recovery new` ARE the upgrade).
 *
 *  Under --json the notice is its own JSON LINE, not prose: every error
 *  envelope this command emits goes to `err` too, so a --json wrapper parses
 *  stderr line by line -- and a prose warning ahead of an `{"ok":false,...}`
 *  envelope made every failing list/get/set/remove on a pre-v2 vault
 *  unparseable to it. No `ok` key on this line: the warning is about the
 *  FILE, not the command, and `ok` is the discriminator the error envelopes
 *  carry -- a wrapper that read the first stderr line and keyed on `ok` took
 *  a failed command as fine when this line said `ok: true` ahead of the
 *  `{"ok":false}` envelope. `warning` is this line's discriminator. */
function schemaBehindNotice(io: SecretsIo, vault: VaultFile, path: string, json: boolean | undefined): void {
  const behind = vaultSchemaBehind(vault.version);
  if (behind === null) return;
  if (json) {
    io.err(
      `${JSON.stringify({
        warning: "schema-behind",
        schema: vault.version,
        current: SECRETS_SCHEMA_VERSION,
        missing: behind.missing,
        upgrade: [...VAULT_UPGRADE_COMMANDS],
        path,
      })}\n`,
    );
    return;
  }
  io.err(
    `yaw-mcp secrets: warning -- the vault at ${path} is schema v${vault.version} (this build writes v${SECRETS_SCHEMA_VERSION}): ${behind.why}. No other command upgrades the file.\n`,
  );
}

/** The commands that rewrite an older-schema vault as the current one, each
 *  with a fresh data key: both go through rekeyVault, which upgrades any
 *  older schema. */
export const VAULT_UPGRADE_COMMANDS = ["yaw-mcp secrets rotate", "yaw-mcp secrets recovery new"] as const;

/** VAULT_UPGRADE_COMMANDS as prose: "`a` or `b`". */
export const VAULT_UPGRADE_COMMANDS_TEXT = VAULT_UPGRADE_COMMANDS.map((c) => `\`${c}\``).join(" or ");

/** What an older-schema vault lacks and how to upgrade it, or null for the
 *  current schema (or a newer one). The ONE spelling of the per-version text:
 *  schemaBehindNotice here and doctor's `schema:` line both render it, so the
 *  two cannot drift apart. A v1 file lacks the name binding AND the recovery
 *  slot, a v2 file only the slot. */
export function vaultSchemaBehind(version: number): { missing: string[]; why: string } | null {
  if (version >= SECRETS_SCHEMA_VERSION) return null;
  const upgrade = `${VAULT_UPGRADE_COMMANDS_TEXT} upgrades to v${SECRETS_SCHEMA_VERSION}`;
  if (version < 2) {
    return {
      missing: ["name-binding", "recovery"],
      why: `entries are not bound to their names and the vault has no recovery code -- ${upgrade}`,
    };
  }
  return { missing: ["recovery"], why: `no recovery code support -- ${upgrade}` };
}

/** One `err` line after a command rewrote an older-schema vault as the
 *  current one (rotate, `recovery new`): a running yaw-mcp still holds what it
 *  read from the old file. */
function vaultUpgradedNotice(io: SecretsIo, from: number, path: string, json: boolean | undefined): void {
  if (from >= SECRETS_SCHEMA_VERSION) return;
  const hint = "restart any running yaw-mcp (Yaw Terminal or your MCP client) to pick up the upgraded vault";
  if (json) {
    io.err(`${JSON.stringify({ warning: "vault-upgraded", path, from, to: SECRETS_SCHEMA_VERSION, hint })}\n`);
    return;
  }
  io.err(
    `yaw-mcp secrets: upgraded the vault at ${path} from schema v${from} to v${SECRETS_SCHEMA_VERSION}; ${hint}.\n`,
  );
}

// ---------------------------------------------------------------------------
// Recovery codes: who may see one, how it is shown and confirmed, and the
// lines that stand in for it when it cannot be shown.
// ---------------------------------------------------------------------------

/** The variables that mark an AI agent's shell. AI_AGENT is the CONTRACT: a
 *  harness with no marker of its own sets it. The rest are the per-tool
 *  markers agents are known to export into the commands they run -- the
 *  plain-variable entries of std-env's agent table (4.1.0), minus REPL_ID and
 *  GOOSE_PROVIDER, which a human's own shell carries too. Best effort by
 *  nature: an agent that sets none of these is not recognised. */
const AGENT_SESSION_VARS = [
  "CLAUDECODE",
  "AI_AGENT",
  "CLAUDE_CODE",
  "CURSOR_AGENT",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "GEMINI_CLI",
  "OPENCODE",
  "AUGMENT_AGENT",
] as const;

/** Set when an AI agent drives this process: the first AGENT_SESSION_VARS
 *  name that is set. Read from the INJECTED env (opts.env) -- never process.env
 *  directly -- so tests running under CLAUDECODE can still drive the display
 *  path. Returns the variable's name, or null. */
function agentSessionVar(opts: SecretsCommandOptions): string | null {
  const env = opts.env ?? process.env;
  for (const name of AGENT_SESSION_VARS) {
    if ((env[name] ?? "") !== "") return name;
  }
  return null;
}

/** Why a recovery code cannot be shown right now, or null when it can:
 *  "interactive" is the usual both-ends-a-TTY test AND no agent session. */
function recoveryDisplayBlocker(
  opts: SecretsCommandOptions,
): { reason: "agent-session" | "no-terminal"; detail: string; variable?: string } | null {
  // The terminal first: off one there is nowhere to show a code whoever is
  // driving, and the reason then reads the same in and out of an agent.
  if (!isInteractiveTTY(opts)) return { reason: "no-terminal", detail: nonTTYEnds(opts) };
  const agent = agentSessionVar(opts);
  if (agent !== null) {
    return {
      reason: "agent-session",
      detail: `an AI agent session (${agent} is set) never displays a recovery code`,
      variable: agent,
    };
  }
  return null;
}

/** The nudge for a vault written without a recovery code because none could
 *  be shown (not for --no-recovery, which asked for exactly that). An agent
 *  session names the variable that marked it, as the refusals do: `variable`
 *  under --json, present for "agent-session" only. */
function noRecoveryCodeNudge(
  io: SecretsIo,
  json: boolean | undefined,
  blocker: { reason: "agent-session" | "no-terminal"; variable?: string },
): void {
  const agent = blocker.reason === "agent-session" ? blocker.variable : undefined;
  const why =
    blocker.reason !== "agent-session"
      ? "no terminal"
      : agent === undefined
        ? "an AI agent session"
        : `an AI agent session: ${agent} is set`;
  const hint = "Run `yaw-mcp secrets recovery new` in a terminal to add one.";
  if (json) {
    io.err(
      `${JSON.stringify({
        warning: "no-recovery-code",
        reason: blocker.reason,
        ...(agent === undefined ? {} : { variable: agent }),
        hint,
      })}\n`,
    );
    return;
  }
  io.err(`yaw-mcp secrets: No recovery code was created (${why}). ${hint}\n`);
}

/** One `err` line when a re-key dropped the vault's recovery code (rotate
 *  --no-recovery on a vault that had one, or any rotate of a vault whose
 *  recovery slot was malformed): the old code opens nothing current from
 *  here on, and nothing replaced it. `malformed` words it for the second
 *  case, where loadVault had kept the slot as-is (see VaultLoadWarning's
 *  "recovery-malformed") and the re-key is what removed it from the file. */
function recoveryDroppedNotice(io: SecretsIo, path: string, json: boolean | undefined, malformed = false): void {
  const hint = "`yaw-mcp secrets recovery new` adds a new one (at a terminal).";
  if (json) {
    io.err(
      `${JSON.stringify({ warning: "recovery-dropped", path, ...(malformed ? { malformed: true } : {}), hint })}\n`,
    );
    return;
  }
  const what = malformed ? "its malformed recovery slot was dropped by the re-key" : "the old code does not open it";
  io.err(`yaw-mcp secrets: warning -- the vault at ${path} no longer has a recovery code: ${what}. ${hint}\n`);
}

/** Enter / leave the terminal's alternate screen: the code is shown inside
 *  it, so leaving clears it from view (and from most scrollback). Harmless
 *  where unsupported. */
const ALT_SCREEN_ON = "\x1b[?1049h";
const ALT_SCREEN_OFF = "\x1b[?1049l";

/** How many times the user may get the two groups wrong before giving up. */
const RECOVERY_CONFIRM_ATTEMPTS = 3;

/** How many empty group answers (a bare Enter, ^D, spaces/dashes) IN A ROW
 *  are accepted before giving up -- any typed answer resets the count. They
 *  are NOT mismatches -- unlike the passphrase prompts,
 *  an empty entry here means "nothing was typed", not "typed wrong" -- so they
 *  do not burn RECOVERY_CONFIRM_ATTEMPTS. This separate bound is what still
 *  terminates the loop on an EOF'd/closed stdin, which answers "" forever
 *  (readLineFromTTY folds ^D and a stream end into ""), same role as
 *  MAX_PASSPHRASE_PROMPTS plays for the passphrase prompts. */
const RECOVERY_CONFIRM_MAX_EMPTY = 5;

/** Show `code` on the prompt stream and have the user type two of its seven
 *  groups back (distinct, chosen at random each attempt), up to
 *  RECOVERY_CONFIRM_ATTEMPTS attempts. An EMPTY answer (a bare Enter, ^D --
 *  which readLineFromTTY folds to "" -- or only spaces/dashes, which normalize
 *  away) re-prompts without consuming one: nothing was typed, so it is not a
 *  mismatch, and burning an attempt for it made the three tries vanish under
 *  the user's fingers. It is counted against RECOVERY_CONFIRM_MAX_EMPTY
 *  instead (consecutively -- a typed answer starts the count over), so a
 *  closed stdin that answers "" forever still ends the command
 *  -- with a line on the prompt stream that names WHY (the mismatch wording
 *  at the bottom of the loop never prints for empties, so without it the user
 *  would land on "Aborted -- nothing was saved." with no reason).
 *  Returns "confirmed", "exhausted" or CANCELLED (^C). Nothing has been saved
 *  when this runs, and on anything but "confirmed" the caller writes nothing.
 *
 *  The code goes to promptStream ONLY -- the terminal end the user answers
 *  on -- never io.out / io.err, so it cannot reach a --json envelope, a
 *  captured stdout, a log, or the audit log. The alternate screen is left on
 *  every exit, including ^C -- and including a signal that would kill the
 *  process (see leaveAltScreenOnSignal), which a `finally` never sees. */
async function issueRecoveryCode(
  opts: SecretsCommandOptions,
  code: string,
): Promise<"confirmed" | "exhausted" | Cancelled> {
  const { stdin } = termStreams(opts);
  const out = promptStream(opts);
  const groups = recoveryCodeGroups(code);
  out.write(ALT_SCREEN_ON);
  const detachSignals = leaveAltScreenOnSignal(out);
  try {
    out.write(
      "Your vault's RECOVERY CODE -- shown this once:\n\n" +
        `    ${code}\n\n` +
        "Write it down and keep it apart from the passphrase. With it, `yaw-mcp secrets recover`\n" +
        "opens the vault if the passphrase is forgotten -- and so can anyone else who has it.\n" +
        "It is not stored anywhere you can read it back, and this screen clears when you are done.\n\n",
    );
    // `empty` is only ever ended by the inner `return` below: every mismatch
    // `break` follows a typed answer, which zeroes it, so it is always 0 here.
    for (let attempt = 0, empty = 0; attempt < RECOVERY_CONFIRM_ATTEMPTS; ) {
      const first = randomInt(groups.length);
      let second = randomInt(groups.length - 1);
      if (second >= first) second++;
      const pair = [first, second];
      let ok = true;
      for (let i = 0; i < pair.length; i++) {
        const g = pair[i];
        const answer = await readLineFromTTY(stdin, out, `Type group ${g + 1} of 7 to confirm: `, true);
        if (answer === CANCELLED) return CANCELLED;
        const typed = normalizeRecoveryGroup(answer);
        if (typed.length === 0) {
          // Nothing typed (bare Enter, ^D, only spaces/dashes): re-prompt the
          // SAME group -- an empty entry is not a mismatch, so no attempt is
          // spent on it. Bounded by `empty` -- the CONSECUTIVE blanks, reset by
          // any typed answer below -- whose `return` here is what still ends
          // the command when a closed stdin answers "" forever.
          empty++;
          if (empty >= RECOVERY_CONFIRM_MAX_EMPTY) {
            // The "That does not match" line below never runs for empties, so
            // name the reason HERE: confirmRecoveryCodeOrFail reduces this
            // exit to "Aborted -- nothing was saved." with no cause (unlike
            // the wrong-group path, whose mismatch line explains it -- the
            // last one also off the alternate screen, for the same reason).
            // Leave the alternate screen BEFORE writing it -- the
            // `finally` below writes ALT_SCREEN_OFF again, and everything on
            // that screen is wiped by leaving it, so a line printed while
            // still on it would be erased before the user could read it. The
            // second OFF is a no-op on the primary screen.
            out.write(ALT_SCREEN_OFF);
            out.write(
              "No group was entered -- the prompt was left empty " +
                `${RECOVERY_CONFIRM_MAX_EMPTY} times in a row. Re-run the command when you have the code written down.\n`,
            );
            return "exhausted";
          }
          i--;
          continue;
        }
        // A typed answer (right or wrong) breaks the blank run: `empty` counts
        // consecutive empties only, so scattered blanks never reach the bound.
        empty = 0;
        if (typed !== groups[g]) {
          ok = false;
          break;
        }
      }
      if (ok) return "confirmed";
      attempt++;
      if (attempt < RECOVERY_CONFIRM_ATTEMPTS) {
        out.write("That does not match the code above. Check what you wrote down and try again.\n");
      } else {
        // The last mismatch ends the command: leave the alternate screen
        // first (as the empty-bound exit does) so the line survives it.
        out.write(ALT_SCREEN_OFF);
        out.write(`That does not match the code shown -- ${RECOVERY_CONFIRM_ATTEMPTS} attempts used.\n`);
      }
    }
    return "exhausted";
  } finally {
    detachSignals();
    out.write(ALT_SCREEN_OFF);
  }
}

/** While a code is on the alternate screen: a SIGINT (^C on a terminal that
 *  refused raw mode, where the group prompts read in cooked mode), SIGTERM
 *  (`timeout`, an IDE or tmux kill) or SIGHUP would end the process through
 *  node's default handler, which restores the terminal MODES but writes no
 *  escape bytes -- leaving the code on screen under the next shell prompt.
 *  These one-shot listeners leave the alternate screen first, then hand the
 *  signal back: with no other listener for it, it is re-raised so the
 *  process still dies of it (exit status included). A process 'exit'
 *  (process.exit from elsewhere) leaves it too. Returns the detach. */
function leaveAltScreenOnSignal(out: NodeJS.WritableStream): () => void {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const onExit = (): void => {
    out.write(ALT_SCREEN_OFF);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    detach();
    out.write(ALT_SCREEN_OFF);
    if (process.listenerCount(signal) > 0) return;
    try {
      process.kill(process.pid, signal);
    } catch {
      // A signal this platform cannot send to itself: exit as if it had.
      process.exit(128 + (osConstants.signals[signal] ?? 0));
    }
  };
  const detach = (): void => {
    for (const s of signals) process.removeListener(s, onSignal);
    process.removeListener("exit", onExit);
  };
  for (const s of signals) process.on(s, onSignal);
  process.on("exit", onExit);
  return detach;
}

/** Run issueRecoveryCode when `code` is set and turn its failure into this
 *  command's result: ^C is the usual 130, an exhausted confirm exit 1 with
 *  `abortHint` (how to get past it). Returns null when the caller may save. */
async function confirmRecoveryCodeOrFail(
  opts: SecretsCommandOptions,
  io: SecretsIo,
  action: string,
  code: string | undefined,
  abortHint: string,
): Promise<SecretsCommandResult | null> {
  if (code === undefined) return null;
  const confirmed = await issueRecoveryCode(opts, code);
  if (confirmed === CANCELLED) return cancelledResult(io, opts.json, action);
  if (confirmed === "exhausted") {
    return failResult(io, opts.json, action, `Aborted -- nothing was saved. ${abortHint}`, {
      fields: { aborted: true },
    });
  }
  return null;
}

/** Append vault-level audit events (names and kinds only -- the audit line
 *  has no field a code could ride in). Fail-open like every audit write. */
async function auditVaultEvents(home: string, kinds: AuditEventKind[]): Promise<void> {
  for (const event of kinds) await appendAuditEvent({ server: "", secret: "", event }, home);
}

/** The --json envelopes' `recovery` field: the vault-as-saved's recovery-code
 *  state, the FULL RecoveryState vocabulary -- exactly doctor's
 *  `vault.recovery` (same values, from the same recoveryStatus), so the two
 *  agree on an un-upgraded v1/v2 vault ("unsupported", which the old
 *  "set" | "none" collapse reported as a plain "none") and on a malformed
 *  slot ("malformed", likewise). Never null here: every caller holds a vault
 *  that was just written or loaded (doctor's null is only "no readable
 *  vault", a state no envelope on this side describes). Never the code. */
function recoveryField(vault: VaultFile): RecoveryState {
  return recoveryStatus(vault).state;
}

/** The two prompt labels and the warning subject of a confirm-twice
 *  passphrase entry. Two sets exist. CREATE_VAULT_LABELS is what a first
 *  `set` establishes the vault under. NEW_PASSPHRASE_LABELS is rotate's
 *  pair, and `reset` borrows it: a user whose defining state is NOT knowing
 *  the vault passphrase must not be shown the bare "Vault passphrase: "
 *  every unlock prompt opens with (under --force it would be the first line
 *  on screen), or the old passphrase typed from memory becomes the new
 *  vault's with nothing saying a NEW one was being chosen. */
interface PassphrasePromptLabels {
  first: string;
  confirm: string;
  /** How warnIfShortPassphrase names an accepted entry. */
  subject: string;
}
const CREATE_VAULT_LABELS: PassphrasePromptLabels = {
  first: "Vault passphrase: ",
  confirm: "Confirm passphrase: ",
  subject: "the passphrase you chose",
};
const NEW_PASSPHRASE_LABELS: PassphrasePromptLabels = {
  first: "New vault passphrase: ",
  confirm: "Confirm new passphrase: ",
  subject: "the new passphrase",
};

/** The confirm-twice TTY entry: the one loop behind vault creation
 *  (resolvePassphrase with `confirm`), rotate's new passphrase and reset's.
 *  Two entries must agree before anything is committed; an empty first entry
 *  (bare Enter or ^D) re-prompts; MAX_PASSPHRASE_PROMPTS attempts of either
 *  kind (empty or mismatched) give up (null), so a closed pipe or a held ^D
 *  never spins forever. The caller has already established that both ends
 *  are a TTY. These are the
 *  prompts where a human picks a vault's passphrase for good -- warn on a
 *  short one HERE or the weak choice is never mentioned. */
async function promptPassphraseTwice(
  opts: SecretsCommandOptions,
  io: SecretsIo,
  labels: PassphrasePromptLabels,
  note?: string,
): Promise<string | null | Cancelled | NoEcho> {
  const { stdin } = termStreams(opts);
  const out = promptStream(opts);
  for (let attempt = 0; attempt < MAX_PASSPHRASE_PROMPTS; attempt++) {
    // `note` rides at the head of the FIRST prompt, so it is written exactly
    // when that prompt is: readLineFromTTY writes nothing when it cannot turn
    // echo off (NO_ECHO), and a note above a prompt that never appears would
    // only precede the refusal.
    const prompt = attempt === 0 && note !== undefined ? `${note}${labels.first}` : labels.first;
    const first = await readLineFromTTY(stdin, out, prompt);
    if (first === CANCELLED || first === NO_ECHO) return first;
    if (first.length === 0) {
      out.write("Passphrase cannot be empty.\n");
      continue;
    }
    const second = await readLineFromTTY(stdin, out, labels.confirm);
    if (second === CANCELLED || second === NO_ECHO) return second;
    if (first === second) {
      warnIfShortPassphrase(io, opts.json, first, labels.subject);
      return first;
    }
    out.write("Passphrases did not match. Try again.\n");
  }
  return null;
}

/** Read the passphrase. Env var wins; falls back to a stdin prompt
 *  that disables terminal echo via raw mode. Returns null when no
 *  passphrase can be obtained (non-TTY + no env), CANCELLED when the
 *  user hit ^C at the prompt, or NO_ECHO when the terminal would not turn
 *  echo off (nothing was read). With `confirm` the TTY entry is made twice
 *  under `labels` (see PassphrasePromptLabels). */
async function resolvePassphrase(
  opts: SecretsCommandOptions,
  io: SecretsIo,
  confirm = false,
  labels: PassphrasePromptLabels = CREATE_VAULT_LABELS,
  note?: string,
): Promise<string | null | Cancelled | NoEcho> {
  if (opts.passphrase !== undefined) return opts.passphrase.length > 0 ? opts.passphrase : null;
  const fromEnv = process.env.YAW_MCP_VAULT_PASSPHRASE;
  // An empty env var ("") is treated the same as absent -- deriving a key
  // from "" would otherwise silently unlock any vault. The env path is
  // single-shot even when `confirm` is set: a scripted value has no second
  // entry to compare against, and a CI passphrase is not a typo to catch.
  if (typeof fromEnv === "string" && fromEnv.length > 0) {
    warnIfShortPassphrase(io, opts.json, fromEnv, "YAW_MCP_VAULT_PASSPHRASE");
    return fromEnv;
  }
  if (!isInteractiveTTY(opts)) return null;
  // Creating a vault: it has no check marker yet, so unlock() accepts ANY
  // passphrase -- a first-set typo would silently BECOME the vault's
  // (unrecoverable) passphrase. Confirm it twice, like rotate's
  // resolveNewPassphrase, so the two entries must agree before we commit.
  if (confirm) {
    // `note` is written only with the first prompt, on the prompt stream: it
    // exists to say WHY a confirm-twice prompt is appearing (see the
    // emptied-vault case in runSecrets). The env/opts paths above never show
    // a prompt that could surprise anyone, and a terminal that will not turn
    // echo off shows none either -- promptPassphraseTwice writes the note as
    // part of that prompt, so it is never printed above a NO_ECHO refusal.
    return promptPassphraseTwice(opts, io, labels, note);
  }
  // Reject an empty passphrase (bare Enter / EOF with nothing typed):
  // deriving a key from "" would otherwise unlock any vault. Re-prompt up
  // to a few times, then give up so we never spin forever on a closed pipe.
  const { stdin } = termStreams(opts);
  const out = promptStream(opts);
  for (let attempt = 0; attempt < MAX_PASSPHRASE_PROMPTS; attempt++) {
    const entered = await readLineFromTTY(stdin, out);
    if (entered === CANCELLED || entered === NO_ECHO) return entered;
    if (entered.length > 0) {
      // Unlocking an EXISTING vault. unlock() has NOT run yet, so this string
      // is just what was typed -- it may be a typo that is about to be rejected.
      // Describe it as "the passphrase you entered" (never as the vault's) and
      // make the rotate pointer conditional: a fat-fingered short entry must
      // not be told to re-key a passphrase that was never wrong. When the entry
      // IS the vault's, `secrets rotate` remains the fix -- a retype cannot
      // lengthen a passphrase already committed to the vault.
      warnIfShortPassphrase(
        io,
        opts.json,
        entered,
        "the passphrase you entered",
        "If it unlocks this vault, re-key it with `yaw-mcp secrets rotate`.",
      );
      return entered;
    }
    out.write("Passphrase cannot be empty.\n");
  }
  return null;
}

/** Resolve the NEW passphrase for `rotate`. Precedence:
 *    1. opts.newPassphrase (test hook)
 *    2. YAW_MCP_VAULT_PASSPHRASE_NEW env var
 *    3. TTY confirm-twice prompt (must match; non-empty)
 *  Returns null when none can be obtained (non-TTY + no env) or the two
 *  TTY entries disagree after the allowed prompts, CANCELLED when the
 *  user hit ^C at either prompt, and NO_ECHO when the terminal would not
 *  turn echo off. */
async function resolveNewPassphrase(
  opts: SecretsCommandOptions,
  io: SecretsIo,
): Promise<string | null | Cancelled | NoEcho> {
  if (opts.newPassphrase !== undefined) return opts.newPassphrase.length > 0 ? opts.newPassphrase : null;
  const fromEnv = process.env.YAW_MCP_VAULT_PASSPHRASE_NEW;
  if (typeof fromEnv === "string" && fromEnv.length > 0) {
    warnIfShortPassphrase(io, opts.json, fromEnv, "the new passphrase");
    return fromEnv;
  }
  if (!isInteractiveTTY(opts)) return null;
  return promptPassphraseTwice(opts, io, NEW_PASSPHRASE_LABELS);
}

/** Cap re-prompts for an empty entry so a closed/EOF stdin can't loop
 *  forever. Every no-echo prompt shares it: the passphrase prompts and the
 *  secret-value prompt (readStdinValue). */
const MAX_PASSPHRASE_PROMPTS = 3;

/** Soft floor for a passphrase: shorter than this triggers a stderr
 *  warning (never a hard block) on the env var, TTY creation prompt, TTY
 *  unlock prompt, and rotate's new passphrase -- every path but the embedder
 *  hooks (opts.passphrase / opts.newPassphrase). See warnIfShortPassphrase. */
const MIN_PASSPHRASE_WARN_LEN = 12;

/** The refusal for a NEW passphrase holding a character the terminal prompt
 *  cannot deliver (hasUntypeableChar): only a scripted one can -- the env var
 *  or an embedder's hook, since the prompt drops them -- and a vault keyed
 *  under it would open from the env and the in-session page but never at the
 *  prompt. null when the passphrase is fine. */
function untypeablePassphraseRefusal(passphrase: string): string | null {
  if (!hasUntypeableChar(passphrase)) return null;
  return "the new passphrase contains a control character (a Tab, a newline, ...), which the terminal prompt cannot take -- a vault keyed under it could never be unlocked by typing it. Choose a passphrase without control characters; nothing was changed.";
}

/** The refusal for NO_ECHO, worded like promptUnavailableMessage: what was
 *  required, why the prompt would not run, and the non-interactive way in. */
function noEchoRefusal(required: string, remedy: string): string {
  return `${required} Refusing to prompt: this terminal would not turn echo off, so what you type would be shown on screen. ${remedy}`;
}

/** Returned by readStdinValue when stdin is a TTY (so there is nothing piped
 *  to read) but the end the prompt is shown on (promptEnd) is not, so the
 *  prompt cannot be shown. Distinct from CANCELLED: the user did not decline
 *  anything, the command simply has no way to ask. */
const PROMPT_IMPOSSIBLE: unique symbol = Symbol("yaw-mcp:value-prompt-impossible");
type PromptImpossible = typeof PROMPT_IMPOSSIBLE;

/** Read the secret VALUE: the interactive no-echo prompt, or raw stdin when
 *  it is piped (or --stdin forces it).
 *
 *  The interactive branch needs BOTH ends of the terminal, the same rule
 *  isInteractiveTTY applies to every other prompt in this file. Gating on
 *  stdin.isTTY alone meant `yaw-mcp secrets set GH > out.json 2>&1` -- TTY
 *  stdin, every output end redirected -- wrote "Secret value: " INTO the
 *  redirect target, switched the terminal to raw no-echo mode, and then sat
 *  there waiting on a prompt the user could not see. Refusing is the honest
 *  answer; --value and a piped stdin are the scripted paths. (With only
 *  stdout redirected the prompt is shown on stderr -- see promptEnd.)
 *
 *  An empty entry (bare Enter, or ^D) re-prompts, up to
 *  MAX_PASSPHRASE_PROMPTS times like the passphrase prompts, and then comes
 *  back "" for runSecrets's "cannot be empty" refusal. Refusing on the first
 *  one cost the user the passphrase entry and scrypt derivation that run
 *  before this prompt -- the cost parseSecretsArgs refuses `--value ""` early
 *  to avoid.
 *
 *  A multi-line paste at the prompt comes back MULTI_LINE (see tty-reader.ts)
 *  for runSecrets to refuse, rather than as its first line. */
async function readStdinValue(
  opts: SecretsCommandOptions,
): Promise<string | Cancelled | PromptImpossible | NoEcho | MultiLine> {
  const { stdin } = termStreams(opts);
  const ends = ttyEnds(opts);
  if (ends.stdin && !opts.fromStdin) {
    if (!ends[promptEnd(opts)]) return PROMPT_IMPOSSIBLE;
    const out = promptStream(opts);
    for (let attempt = 0; attempt < MAX_PASSPHRASE_PROMPTS; attempt++) {
      // Pass the label as the reader's PROMPT rather than writing it first:
      // the reader writes its own prompt, so pre-writing one printed
      // "Secret value: Vault passphrase: " and asked the user for the wrong
      // thing at the value prompt. secretValue: a Tab in a pasted token is
      // part of it, and a multi-line paste is refused rather than cut to its
      // first line (see readLineFromTTY).
      const entered = await readLineFromTTY(stdin, out, "Secret value: ", false, true);
      if (entered === CANCELLED || entered === NO_ECHO || entered === MULTI_LINE || entered.length > 0) return entered;
      out.write("Secret value cannot be empty.\n");
    }
    return "";
  }
  // Piped stdin (or --stdin at a terminal) -- read all of it, then strip ONE
  // trailing newline, LF or CRLF: `echo v |` must store `v` (a stored `v\n`
  // fails auth wherever it is injected, and `get` hides it behind its own
  // newline), while anything before that last newline is the value.
  const chunks: string[] = [];
  stdin.setEncoding("utf8");
  for await (const chunk of stdin as unknown as AsyncIterable<string>) chunks.push(chunk);
  return chunks.join("").replace(/\r?\n$/, "");
}

export async function runSecrets(
  opts: SecretsCommandOptions,
  io: SecretsIo = {
    out: createStreamWriter(process.stdout),
    err: createStreamWriter(process.stderr),
  },
): Promise<SecretsCommandResult> {
  const home = opts.home ?? homedir();
  const path = vaultPath(home);

  // An action outside SECRETS_ACTIONS is refused FIRST, before the fingerprint,
  // the load, the passphrase prompt and the scrypt derivation -- the CLI
  // parser never lets one through, but `action` is optional for an embedder,
  // and the old fallthrough at the bottom made that caller pay for all four
  // to hear "unknown action", in prose even under --json. The `never` binding
  // at the bottom makes tsc name any new action with no branch below.
  if (!isSecretsAction(opts.action)) {
    return failResult(io, opts.json, "", `unknown action ${String(opts.action)}`, { exitCode: 2 });
  }

  // Lock is the only action that does not need a passphrase. From the CLI it
  // is effectively a no-op (see SECRETS_USAGE): this process's cache is the
  // only thing it can clear, and the process is about to exit anyway. The
  // output says exactly that -- "Vault locked." read as a revocation, and
  // the bare {locked:true} envelope let a script believe one had happened.
  //
  // What it DOES do across processes is sign out: it forgets the unlock this
  // device remembered (vault-remember.ts), so the next session asks again.
  if (opts.action === "lock") {
    lock();
    const forgot = await forgetVaultUnlock(path, opts.rememberOptions);
    if (forgot === "failed") {
      // The record is still on disk, so the sign-out did not happen: saying
      // "forgot" (or exiting 0) here would be a claim the next session
      // disproves by opening the vault without asking.
      const recordPath = vaultUnlockPath(path);
      return failResult(
        io,
        opts.json,
        "lock",
        `could not remove the unlock this device remembered (${recordPath}) -- this device is still signed in, and a yaw-mcp session started now may open the vault without asking.`,
        {
          detail:
            "Delete that file by hand (close whatever holds it open, or fix its permissions), or re-run. The passphrase cache of this process was cleared.",
          fields: {
            locked: true,
            scope: "this-process",
            remembered_unlock_cleared: false,
            reason: "remembered-unlock-not-removed",
            remembered_unlock_path: recordPath,
            running_servers_affected: false,
            vault_changed: false,
          },
        },
      );
    }
    const forgotten = forgot === "cleared";
    if (opts.json) {
      // `scope` is how far the lock reached: forgetting a remembered unlock is
      // device-wide (every later session), a bare cache clear is this process.
      io.out(
        `${JSON.stringify({ ok: true, locked: true, scope: forgotten ? "this-device" : "this-process", remembered_unlock_cleared: forgotten, running_servers_affected: false, vault_changed: false })}\n`,
      );
    } else {
      io.out(
        `${forgotten ? "Forgot the unlock this device remembered: the next yaw-mcp session asks for the passphrase again. " : ""}Passphrase cache cleared for this process only. A running yaw-mcp server keeps its own cached key until it exits, and the vault on disk is unchanged.\n`,
      );
    }
    return { exitCode: 0 };
  }

  if (opts.action === "unlock") {
    return await runSecretsUnlock(opts, io);
  }

  // rotate resolves BOTH passphrases itself (current + new), so it runs
  // ahead of the shared single-passphrase path below.
  if (opts.action === "rotate") {
    return await runSecretsRotate(opts, io);
  }

  // reset needs no CURRENT passphrase at all -- a forgotten one is its whole
  // reason to exist -- and takes the NEW one through the creation prompt, so
  // it runs ahead of the shared path too.
  if (opts.action === "reset") {
    return await runSecretsReset(opts, io);
  }

  // recover needs no passphrase either (it takes the recovery code instead),
  // and `recovery` re-keys like rotate: both own their whole flow.
  if (opts.action === "recover") {
    return await runSecretsRecover(opts, io);
  }
  if (opts.action === "recovery") {
    return await runSecretsRecovery(opts, io);
  }

  // audit is a read-only command -- no passphrase needed (it never
  // touches ciphertext, only the names/timestamps in the audit log).
  if (opts.action === "audit") {
    return await runSecretsAudit(opts, io);
  }

  if (opts.action === "list") {
    const loaded = await safeLoadVault(path, io, opts.json, "list");
    if (!loaded.ok) return loaded.result;
    const vault = loaded.vault;
    if (vault) schemaBehindNotice(io, vault, path, opts.json);
    const keys = vault ? listKeys(vault) : [];
    // `vault` here is the load result, not a second existsSync probe: two
    // reads of the same fact can disagree under a concurrent create, and
    // loadVault already distinguished absent (null) from unreadable (threw).
    // One compact line, like every other --json envelope (this one and
    // audit's used to be pretty-printed over several).
    if (opts.json) io.out(`${JSON.stringify({ ok: true, vault: vault !== null, keys })}\n`);
    else if (!vault) io.out(`No vault at ${path}. Run \`yaw-mcp secrets set <name>\` to create one.\n`);
    else if (keys.length === 0) io.out(`Vault at ${path} is empty.\n`);
    else {
      io.out(`Vault at ${path}\n`);
      for (const k of keys) io.out(`  ${k}\n`);
    }
    return { exitCode: 0 };
  }

  // One load for every remaining action -- the get/remove existence check
  // below and the mutate path share it (reading the file twice raced with
  // itself and doubled the I/O for no benefit).
  // Fingerprint the on-disk bytes BEFORE the load, not after: the mutating
  // actions re-check it immediately before their save and refuse if the
  // file moved (vaultChangedSinceLoad), and taking the baseline second
  // would open a load-to-baseline gap where a concurrent writer's bytes
  // become the baseline while the in-memory vault is the older parse --
  // the re-check would then pass and silently revert that write. In the
  // baseline-first order a write landing between the two reads makes the
  // re-check FAIL (refusal), the safe direction. get never saves, so it
  // skips the extra read.
  const baseline = opts.action === "get" ? null : await vaultFingerprint(path);
  // An unreadable baseline dooms every save (the re-check can never match),
  // so fail NOW with the real cause rather than after the confirmation,
  // scrypt derivation and value prompt with a misleading "changed on disk".
  if (isVaultUnreadable(baseline)) return vaultUnreadableResult(io, opts.json, opts.action, path, baseline);
  const loaded = await safeLoadVault(path, io, opts.json, opts.action);
  if (!loaded.ok) return loaded.result;
  // A `set` on a planted empty check-less v1/v2 file replaces it with a v3
  // vault (creatingVault, below), so the "no other command upgrades the file"
  // notice would contradict what this run does: that case gets
  // vaultUpgradedNotice after the save instead.
  const replacesLegacyVault = opts.action === "set" && loaded.vault !== null && !vaultVerifiesPassphrases(loaded.vault);
  if (loaded.vault && !replacesLegacyVault) schemaBehindNotice(io, loaded.vault, path, opts.json);

  // Short-circuit get/remove when the vault is missing or the entry
  // doesn't exist -- avoids prompting for a passphrase and paying the
  // scrypt derivation just to say "not found".
  //
  // This is the ONLY place the not-found message and its exit code live.
  // The get and remove bodies below used to repeat the same check against
  // the same (already-proven) vault; both copies were unreachable, and a
  // future edit to the wording or exit code here would have silently
  // diverged from them.
  if (opts.action === "get" || opts.action === "remove") {
    const name = opts.name as string;
    // Object.hasOwn, not `in`: entries comes from JSON.parse and inherits
    // Object.prototype, so `secrets get toString` would otherwise pass.
    if (!loaded.vault || !Object.hasOwn(loaded.vault.entries, name)) {
      return failResult(io, opts.json, opts.action, `No secret named "${name}" in the vault.`);
    }
  }

  // ----- destructive-action confirmation --------------------------------
  // Same shape as install-cmd's existing-entry collision gate: prompt when
  // stdin+stdout are a TTY, and when they are not, either refuse naming the
  // flag to re-run with, or proceed -- per action.
  //
  // The asymmetry between remove and set is deliberate:
  //   remove -- UNRECOVERABLE. The ciphertext is gone and nothing in this
  //             tool can bring it back, so a non-interactive run has to opt
  //             in explicitly with --force.
  //   set    -- an overwrite is a SWAP the user is performing with the new
  //             value already in hand, and re-setting a name is the normal
  //             credential-rotation path. Requiring --force there would
  //             break every rotation script, so a non-TTY run proceeds --
  //             the success message just has to say it REPLACED a value
  //             rather than claiming a fresh write.
  //
  // Both gates run BEFORE the passphrase prompt so a declined confirmation
  // never costs the user a passphrase entry. --force skips only the
  // confirmation: the passphrase and its scrypt derivation still happen.
  const replacing =
    opts.action === "set" && loaded.vault !== null && Object.hasOwn(loaded.vault.entries, opts.name as string);

  if (opts.action === "remove" && !opts.force) {
    if (isInteractiveTTY(opts)) {
      const confirmed = await promptYesNo(opts, `Permanently delete secret "${opts.name}"? This cannot be undone.`);
      if (confirmed === CANCELLED) return cancelledResult(io, opts.json, "remove");
      if (!confirmed) return abortedResult(io, opts.json, "remove");
    } else {
      return failResult(
        io,
        opts.json,
        "remove",
        `refusing to delete "${opts.name}" without confirmation and ${nonTTYEnds(opts)}.`,
        { exitCode: 2, detail: "Re-run with --force to delete it. This cannot be undone." },
      );
    }
  }

  if (replacing && !opts.force && isInteractiveTTY(opts)) {
    const confirmed = await promptYesNo(
      opts,
      `Secret "${opts.name}" already exists. Replace it? The stored value is overwritten.`,
    );
    if (confirmed === CANCELLED) return cancelledResult(io, opts.json, "set");
    if (!confirmed) return abortedResult(io, opts.json, "set");
  }

  // Remaining actions all need the vault + passphrase. "Fresh" is the load
  // result itself, not a second existsSync probe: the probe re-asked the
  // filesystem a fact the load already settled, and the two could disagree
  // under a concurrent create (file appears between load and probe -> the
  // in-memory vault is empty but the run says it is not creating one).
  // newVault() is only a typed stand-in for "no vault yet": only `set` gets
  // here without one (get/remove short-circuited above), and creatingVault
  // below replaces it with createVaultV3 before anything reads it.
  let vault = loaded.vault ?? newVault();
  const isFresh = loaded.vault === null;

  // A vault with no check marker AND no entries has nothing for unlock() to
  // verify a passphrase against, so it accepts ANY passphrase -- the first
  // interactive `set` silently ESTABLISHES the vault passphrase, and a typo
  // there creates a vault the user can never unlock again. Confirm it twice
  // on the TTY (like rotate's new passphrase). Only `set` reaches here on a
  // fresh vault -- get/remove short-circuit above -- and the env-var path
  // stays single-shot inside resolvePassphrase.
  //
  // Such a vault (fresh, or a planted empty check-less v1/v2 file) is never
  // written back as it is: `set` builds a NEW v3 vault around the passphrase
  // (createVaultV3), with a recovery code when one can be shown. A v3 vault
  // always verifies (its passphrase slot is the check), so it never lands here.
  // Decided from the LOAD result, not from the stand-in: what newVault()
  // happens to build must not decide whether a first `set` creates a vault.
  const creatingVault = opts.action === "set" && (loaded.vault === null || !vaultVerifiesPassphrases(loaded.vault));
  // A legacy (check-less) vault that `remove` emptied is indistinguishable
  // from a brand-new one to unlock(): nothing in it verifies a passphrase, so
  // the next `set` re-establishes one. That is the same confirm-twice prompt
  // a fresh vault gets -- but the user still has a vault FILE and may well
  // type its old passphrase from memory, so say what the prompt is doing
  // instead of letting whatever they type silently become the new one.
  // (A fresh vault needs no note: "Created vault" is the expected outcome.)
  const emptiedVaultNote =
    creatingVault && !isFresh
      ? `The vault at ${path} is empty, so it has no passphrase: the one you enter now becomes its passphrase.\n`
      : undefined;

  const passphrase = await resolvePassphrase(opts, io, creatingVault, CREATE_VAULT_LABELS, emptiedVaultNote);
  if (passphrase === CANCELLED) return cancelledResult(io, opts.json, opts.action);
  if (passphrase === NO_ECHO) {
    return failResult(
      io,
      opts.json,
      opts.action,
      noEchoRefusal("Passphrase required.", "Set YAW_MCP_VAULT_PASSPHRASE instead."),
    );
  }
  if (passphrase === null) {
    return failResult(
      io,
      opts.json,
      opts.action,
      promptUnavailableMessage(opts, "Passphrase required.", "YAW_MCP_VAULT_PASSPHRASE", {
        confirm: creatingVault,
        supplied: opts.passphrase,
      }),
    );
  }
  const untypeable = creatingVault ? untypeablePassphraseRefusal(passphrase) : null;
  if (untypeable !== null) return failResult(io, opts.json, opts.action, untypeable);

  // Creating a vault derives its key only once the vault exists (below, after
  // the value prompt): there is nothing to unlock yet.
  let key: Buffer | undefined;
  if (!creatingVault) {
    try {
      key = await unlock(vault, passphrase);
    } catch (err) {
      return failResult(io, opts.json, opts.action, unlockErrorMessage(err, path, loaded.vault));
    }
  }
  try {
    // ----- set ------------------------------------------------------------
    if (opts.action === "set") {
      const name = opts.name as string;
      let value: string;
      if (opts.value !== undefined) value = opts.value;
      else {
        const entered = await readStdinValue(opts);
        if (entered === CANCELLED) return cancelledResult(io, opts.json, "set");
        if (entered === NO_ECHO) {
          return failResult(
            io,
            opts.json,
            "set",
            noEchoRefusal("Secret value required.", "Pipe the value in with --stdin instead."),
          );
        }
        if (entered === MULTI_LINE) {
          // Nothing is stored: the first line alone would be a truncated
          // secret behind a "Stored secret" line.
          return failResult(
            io,
            opts.json,
            "set",
            `the value spans several lines, and the prompt takes one -- nothing was stored. ${opts.valueRemedy ?? "Pipe it in with --stdin instead (yaw-mcp secrets set NAME --stdin < file)."}`,
          );
        }
        if (entered === PROMPT_IMPOSSIBLE) {
          return failResult(
            io,
            opts.json,
            "set",
            `cannot prompt for the value: stdin is a TTY but ${nonTTYEnds(opts)}, so the prompt would be written into the redirect instead of shown. ${opts.valueRemedy ?? "Pass --value <v>, or pipe the value in with --stdin."}`,
          );
        }
        value = entered;
      }
      if (!value) return failResult(io, opts.json, "set", "Secret value cannot be empty.");
      // Creation order: passphrase -> value (above) -> generate the code ->
      // show it -> confirm it -> changed-on-disk check -> save. A ^C or a
      // failed confirmation anywhere before the save writes nothing.
      let issuedCode: string | undefined;
      let noCodeBlocker: ReturnType<typeof recoveryDisplayBlocker> = null;
      if (creatingVault) {
        const wantCode = opts.noRecovery !== true;
        // --stdin read the value from stdin to its END: the terminal is
        // still a TTY, but the confirmation prompts would read a spent
        // stream, fail all three attempts at once and abort a vault whose
        // code was already on screen. Treated as no terminal: no slot, and
        // the nudge.
        const stdinSpent = opts.value === undefined && opts.fromStdin === true;
        noCodeBlocker = !wantCode
          ? null
          : stdinSpent
            ? { reason: "no-terminal", detail: "stdin was read to its end for the value (--stdin)" }
            : recoveryDisplayBlocker(opts);
        try {
          const built = await createVaultV3(passphrase, { recovery: wantCode && noCodeBlocker === null });
          vault = built.vault;
          issuedCode = built.recoveryCode;
          key = await unlock(vault, passphrase);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return failResult(
            io,
            opts.json,
            "set",
            `could not derive the new vault's key (${msg}) -- nothing was saved.`,
          );
        }
      }
      try {
        // setSecret rejects a name no ${secret:NAME} reference could ever
        // address (spaces, colons, braces) -- surface that as a normal CLI
        // error instead of an unhandled rejection. For the CLI path
        // parseSecretsArgs already rejected it before any prompt; this is
        // the backstop for programmatic callers of runSecrets.
        vault = setSecret(vault, key as Buffer, name, value);
      } catch (err) {
        return failResult(io, opts.json, "set", err instanceof Error ? err.message : String(err));
      }
      const unconfirmed = await confirmRecoveryCodeOrFail(
        opts,
        io,
        "set",
        issuedCode,
        "Re-run, or pass --no-recovery to create the vault without a recovery code.",
      );
      if (unconfirmed) return unconfirmed;
      if (await vaultChangedSinceLoad(path, baseline)) return vaultChangedResult(io, opts.json, "set");
      // atomicWriteFile mkdirs the target dir, so no ensureVaultDir needed.
      const failed = await saveVaultOrReport(path, vault, io, opts.json, "set");
      if (failed) return failed;
      if (issuedCode !== undefined) await auditVaultEvents(home, ["recovery-issued"]);
      // "Replaced" vs "Stored" is the only signal a scripted run gets that it
      // just destroyed a previous value (the non-TTY path proceeds without a
      // confirmation), so the two cases must never print the same line.
      // Read AFTER the save: the vault write is the command, and a
      // bundles.json that will not load must never turn a stored secret into
      // a failed run. See secretConsumers for what null means.
      const consumers = await secretConsumers(name, home, opts.cwd, io, opts.json);
      if (opts.json) {
        io.out(
          `${JSON.stringify({
            ok: true,
            name,
            fresh_vault: isFresh,
            replaced: replacing,
            referenced_by: consumers?.namespaces ?? null,
            bundles_path: consumers?.path ?? null,
            // A running yaw-mcp's already-started children of these servers
            // MAY hold an old value -- the field a wrapper keys a reconnect
            // on. True whenever the name is referenced, replace or not: a
            // first store after `secrets remove` leaves a pre-remove child
            // stale, and this process cannot see the running one to tell.
            // null (like referenced_by) when bundles.json could not be read:
            // unknown, never "not stale". false is relative to bundles_path,
            // which may not be the file a client's yaw-mcp loaded.
            running_servers_stale: consumers === null ? null : consumers.namespaces.length > 0,
            // The saved vault's recovery-code state, full vocabulary -- the
            // same values doctor's `vault.recovery` reports. Never the code.
            recovery: recoveryField(vault),
          })}\n`,
        );
      } else if (replacing) io.out(`Replaced secret "${name}".\n`);
      else io.out(`${isFresh ? "Created vault and " : ""}Stored secret "${name}".\n`);
      // Creating the vault is the one moment the CLI can tell the user that
      // the passphrase has to reach the yaw-mcp their CLIENT spawns, not just
      // the shell they typed this in. See freshVaultNudge.
      if (isFresh) freshVaultNudge(io, path, opts.json);
      // A planted empty v1/v2 file was just replaced by a v3 vault: say so
      // (no-op for anything already current).
      if (replacesLegacyVault && loaded.vault) vaultUpgradedNotice(io, loaded.vault.version, path, opts.json);
      if (noCodeBlocker !== null) noRecoveryCodeNudge(io, opts.json, noCodeBlocker);
      if (!opts.json) secretConsumersNotice(io, name, consumers, replacing, isFresh, opts.referenceFollows === true);
      return { exitCode: 0 };
    }

    // ----- get ------------------------------------------------------------
    if (opts.action === "get") {
      const name = opts.name as string;
      try {
        // Non-null by construction: the short-circuit above returned exit 1
        // for a missing name (and for a missing vault) before the passphrase
        // prompt, so `vault` is `loaded.vault` with `name` present and
        // getSecret's own hasOwn check cannot fail. The not-found message
        // lives there, once.
        const value = getSecret(vault, key as Buffer, name) as string;
        // Warn (on `err`, never `out` -- keeps the value pipeable) when the
        // caller is interactive: `get` prints cleartext, so an interactive run
        // scrolls a secret into terminal scrollback. Skipped for piped/redirected
        // stdout, which is the intended consumption path. Under --json it is a
        // JSON line like every other warning (this was the last prose one, and
        // a pty-driven wrapper parsing stderr per SECRETS_USAGE choked on it).
        if (ttyEnds(opts).stdout) {
          if (opts.json) io.err(`${JSON.stringify({ warning: "cleartext-on-tty", name })}\n`);
          else {
            io.err(
              `yaw-mcp secrets: warning -- printing "${name}" in cleartext to your terminal; it will remain in scrollback.\n`,
            );
          }
        }
        if (opts.json) io.out(`${JSON.stringify({ ok: true, name, value })}\n`);
        else io.out(`${value}\n`);
        return { exitCode: 0 };
      } catch (err) {
        // The passphrase itself was already verified by unlock() above (via
        // the vault check stamp, or on a legacy vault with none, by some
        // entry decrypting), so "wrong passphrase" is NOT reachable here. What is: this
        // one entry is damaged, or it was written under a different key than
        // the rest of the vault by an older build.
        return failResult(io, opts.json, "get", err instanceof Error ? err.message : String(err), {
          detail: `Entry "${name}" failed to decrypt: it is corrupt, or it was written under a different passphrase than the rest of the vault. Remove it and set it again.`,
          detailAsHint: true,
        });
      }
    }

    // ----- remove ---------------------------------------------------------
    if (opts.action === "remove") {
      const name = opts.name as string;
      // Existence was proven by the short-circuit above (the single owner of
      // the not-found message), so removeSecret always has something to drop.
      if (await vaultChangedSinceLoad(path, baseline)) return vaultChangedResult(io, opts.json, "remove");
      vault = removeSecret(vault, name);
      const failed = await saveVaultOrReport(path, vault, io, opts.json, "remove");
      if (failed) return failed;
      if (opts.json) io.out(`${JSON.stringify({ ok: true, removed: name })}\n`);
      else io.out(`Removed "${name}".\n`);
      return { exitCode: 0 };
    }

    // Unreachable: the guard at the top admits only SECRETS_ACTIONS, and
    // each has returned above. Typed `never` so an action added to
    // SECRETS_ACTIONS without a branch here fails tsc instead of reaching this.
    const unhandled: never = opts.action;
    return failResult(io, opts.json, "", `unknown action ${String(unhandled)}`, { exitCode: 2 });
  } finally {
    // Zero this command's copy of the derived key on every exit path below
    // (set/get/remove, their refusals, and a throw). unlock() hands back a
    // COPY of its cache, so the cache is untouched and a later unlock() in
    // this process still short-circuits; only the copy stops outliving the
    // command in a heap dump. Best-effort, like the key.fill(0) inside
    // unlock() itself.
    key?.fill(0);
  }
}

/** `secrets unlock`: check the passphrase against the vault and have this
 *  device remember the unlock (vault-remember.ts), so a yaw-mcp started
 *  afterwards -- every MCP client session starts one -- does not ask. The
 *  terminal twin of the in-session prompt, and the only one a client without
 *  elicitation has. Writes nothing to the vault. */
async function runSecretsUnlock(opts: SecretsCommandOptions, io: SecretsIo): Promise<SecretsCommandResult> {
  const path = vaultPath(opts.home ?? homedir());
  const loaded = await safeLoadVault(path, io, opts.json, "unlock");
  if (!loaded.ok) return loaded.result;
  const vault = loaded.vault;
  if (!vault || !vaultVerifiesPassphrases(vault)) {
    return failResult(io, opts.json, "unlock", `No vault to unlock at ${path}.`, {
      detail: "Run `yaw-mcp secrets set <name>` to create one.",
    });
  }
  schemaBehindNotice(io, vault, path, opts.json);
  // Refused BEFORE the passphrase prompt: a host that cannot remember has
  // nothing to do with what would be typed.
  const days = rememberedUnlockDays(opts.rememberOptions);
  if (days === 0) {
    const off = rememberDays(opts.rememberOptions?.env) === 0;
    return failResult(
      io,
      opts.json,
      "unlock",
      off
        ? "remembering an unlock is turned off (YAW_MCP_VAULT_REMEMBER_DAYS=0, or a value that is not a whole number)."
        : "this machine has no OS credential store yaw-mcp can seal an unlock with, so there is nothing to remember it in.",
      {
        detail: off
          ? "Unset it, or set a whole number of days (1-365), and re-run."
          : "Set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env instead.",
      },
    );
  }
  const passphrase = await resolvePassphrase(opts, io);
  if (passphrase === CANCELLED) return cancelledResult(io, opts.json, "unlock");
  if (passphrase === NO_ECHO) {
    return failResult(
      io,
      opts.json,
      "unlock",
      noEchoRefusal("Passphrase required.", "Set YAW_MCP_VAULT_PASSPHRASE instead."),
    );
  }
  if (passphrase === null) {
    return failResult(
      io,
      opts.json,
      "unlock",
      promptUnavailableMessage(opts, "Passphrase required.", "YAW_MCP_VAULT_PASSPHRASE", {
        confirm: false,
        supplied: opts.passphrase,
      }),
    );
  }
  let key: Buffer;
  try {
    key = await unlock(vault, passphrase);
  } catch (err) {
    return failResult(io, opts.json, "unlock", unlockErrorMessage(err, path, vault));
  }
  // A passphrase that came from the env is verified (above) and NOT
  // remembered, as in the broker (unlockForResolve in upstream.ts): it
  // already persists wherever the operator put it, and remembering it here
  // would leave a key on disk that outlives the variable's removal. Same
  // test as resolvePassphrase's precedence: the opts hook is not the env var.
  const fromEnv = opts.passphrase === undefined && (process.env.YAW_MCP_VAULT_PASSPHRASE ?? "").length > 0;
  let kept = false;
  try {
    if (!fromEnv) kept = await rememberVaultUnlock(path, vault, key, opts.rememberOptions);
  } finally {
    key.fill(0);
    // This process has no further use for the key it just derived.
    lock();
  }
  if (fromEnv) {
    return failResult(
      io,
      opts.json,
      "unlock",
      "YAW_MCP_VAULT_PASSPHRASE opens the vault, but a passphrase supplied through the env is never remembered -- nothing was remembered.",
      {
        detail:
          "To sign this device in, unset YAW_MCP_VAULT_PASSPHRASE and re-run `yaw-mcp secrets unlock` at a terminal, which asks for the passphrase.",
        fields: { remembered: false, reason: "env-passphrase" },
      },
    );
  }
  if (!kept) {
    // rememberVaultUnlock answers false without saying why, and the pre-check
    // above already ruled out "off" and "no store": what is left is a seal the
    // store did not make or a record that could not be written.
    return failResult(
      io,
      opts.json,
      "unlock",
      `the passphrase is right, but the unlock could not be remembered: the OS credential store did not seal it, or ${vaultUnlockPath(path)} could not be written -- nothing was remembered.`,
      {
        detail:
          "Re-run (YAW_MCP_LOG_LEVEL=debug logs the cause), or set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env instead.",
      },
    );
  }
  if (opts.json) {
    io.out(`${JSON.stringify({ ok: true, unlocked: true, remembered_days: days })}\n`);
  } else {
    io.out(
      `Vault unlocked. This device remembers it for ${days} days: a yaw-mcp session started from now on does not ask for the passphrase. \`yaw-mcp secrets lock\` forgets it.\n`,
    );
  }
  return { exitCode: 0 };
}

/**
 * Re-encrypt the whole vault under a new passphrase.
 *
 * Flow:
 *   1. Load the local vault; error if none.
 *   2. Resolve + verify the CURRENT passphrase (unlock validates the key
 *      against vault.check, so a wrong current passphrase is rejected
 *      before any rotation).
 *   3. Resolve the NEW passphrase (env / TTY confirm-twice).
 *   4. rekeyVault decrypts every entry under the old key FIRST (aborting
 *      on any failure with the on-disk vault untouched), then re-encrypts
 *      under a FRESH data key wrapped by the new passphrase (and, when the
 *      vault had a recovery code, a NEW code -- shown and confirmed before
 *      anything is saved).
 *   5. Save atomically, lock() to drop the stale in-memory key.
 *
 *  A vault WITH a recovery code needs the new code shown, so a run that
 *  cannot show it (no terminal, or an AI agent session) is refused (exit 2)
 *  before any prompt unless --no-recovery, which drops the code instead. An
 *  older-schema vault comes out as the current schema.
 */
async function runSecretsRotate(opts: SecretsCommandOptions, io: SecretsIo): Promise<SecretsCommandResult> {
  const home = opts.home ?? homedir();
  const path = vaultPath(home);

  // safeLoadVault, not raw loadVault: a corrupt vault must come back as the
  // same {ok:false} envelope the sibling actions emit (and stay JSON under
  // --json) instead of escaping as a rejection the dispatcher formats.
  // Same pre-load fingerprint as runSecrets (baseline BEFORE the load so a
  // write straddling the two reads fails the re-check instead of slipping
  // under it): both passphrase prompts below are unbounded pauses, and
  // saving a rotation derived from a stale snapshot would revert whatever
  // landed in the meantime (or, the mirror image, a concurrent `set`
  // would revert this rotation).
  const baseline = await vaultFingerprint(path);
  // Same fail-fast as runSecrets: an unreadable baseline can never pass the
  // pre-save re-check, so refuse before either passphrase prompt.
  if (isVaultUnreadable(baseline)) return vaultUnreadableResult(io, opts.json, "rotate", path, baseline);
  const loaded = await safeLoadVault(path, io, opts.json, "rotate");
  if (!loaded.ok) return loaded.result;
  const vault = loaded.vault;
  if (!vault) {
    return failResult(
      io,
      opts.json,
      "rotate",
      `No vault at ${path} to rotate. Run \`yaw-mcp secrets set <name>\` first.`,
    );
  }

  // D2: every rotate re-keys, so a recovery code the vault has is replaced by
  // a NEW one (the old one must stop working) -- and the new one has to be
  // shown. Decided before any prompt, so a refusal costs no typing.
  const recoveryState = recoveryStatus(vault).state;
  const hadCode = recoveryState === "set";
  const wantCode = hadCode && opts.noRecovery !== true;
  // A malformed slot (loadVault kept it, unusable) gets no replacement code
  // -- there was no working one to replace -- but the re-key below still
  // removes it from the file, so the loss is reported like a dropped code:
  // the notice and the "recovery-removed" audit event.
  const dropsSlot = (hadCode && !wantCode) || recoveryState === "malformed";
  if (wantCode) {
    const blocker = recoveryDisplayBlocker(opts);
    if (blocker !== null) {
      return failResult(
        io,
        opts.json,
        "rotate",
        `this vault has a recovery code, and rotating replaces it with a new one that has to be shown on a terminal -- but ${blocker.detail}.`,
        {
          exitCode: 2,
          detail:
            "Run rotate at a terminal, or pass --no-recovery to rotate and DROP the recovery code (`yaw-mcp secrets recovery new` adds one later).",
        },
      );
    }
  }

  const currentPassphrase = await resolvePassphrase(opts, io);
  if (currentPassphrase === CANCELLED) return cancelledResult(io, opts.json, "rotate");
  if (currentPassphrase === NO_ECHO) {
    return failResult(
      io,
      opts.json,
      "rotate",
      noEchoRefusal("Current passphrase required.", "Set YAW_MCP_VAULT_PASSPHRASE instead."),
    );
  }
  if (currentPassphrase === null) {
    return failResult(
      io,
      opts.json,
      "rotate",
      promptUnavailableMessage(opts, "Current passphrase required.", "YAW_MCP_VAULT_PASSPHRASE", {
        supplied: opts.passphrase,
      }),
    );
  }

  let oldKey: Buffer;
  try {
    oldKey = await unlock(vault, currentPassphrase);
  } catch (err) {
    return failResult(io, opts.json, "rotate", unlockErrorMessage(err, path, vault));
  }
  try {
    const newPassphrase = await resolveNewPassphrase(opts, io);
    if (newPassphrase === CANCELLED) return cancelledResult(io, opts.json, "rotate");
    if (newPassphrase === NO_ECHO) {
      return failResult(
        io,
        opts.json,
        "rotate",
        noEchoRefusal("New passphrase required.", "Set YAW_MCP_VAULT_PASSPHRASE_NEW instead."),
      );
    }
    if (newPassphrase === null) {
      return failResult(
        io,
        opts.json,
        "rotate",
        promptUnavailableMessage(
          opts,
          "New passphrase required (and must be confirmed).",
          "YAW_MCP_VAULT_PASSPHRASE_NEW",
          { confirm: true, supplied: opts.newPassphrase },
        ),
      );
    }
    const untypeable = untypeablePassphraseRefusal(newPassphrase);
    if (untypeable !== null) return failResult(io, opts.json, "rotate", untypeable);

    let rotated: VaultFile;
    let issuedCode: string | undefined;
    try {
      // rekeyVault decrypts EVERY entry first; if any fails it throws
      // before re-encrypting, so the on-disk vault stays untouched.
      const built = await rekeyVault(vault, oldKey, newPassphrase, { recovery: wantCode });
      rotated = built.vault;
      issuedCode = built.recoveryCode;
    } catch (err) {
      // On-disk vault is untouched by definition (we never reached save).
      lock();
      return failResult(io, opts.json, "rotate", err instanceof Error ? err.message : String(err));
    }

    const unconfirmed = await confirmRecoveryCodeOrFail(
      opts,
      io,
      "rotate",
      issuedCode,
      "Re-run, or pass --no-recovery to rotate and drop the recovery code.",
    );
    if (unconfirmed) {
      lock();
      return unconfirmed;
    }

    if (await vaultChangedSinceLoad(path, baseline)) {
      // Belt-and-braces, NOT load-bearing: unlock() keys its cache on the
      // vault's identity (cachedSalt in secrets-vault.ts: the salt on v1/v2,
      // vault_id + passphrase-slot salt + slot digest on v3 -- v3CacheId), so
      // a key derived against the snapshot we just refused to overwrite can
      // never be handed to whatever replaced it -- which is why `set` and
      // `remove` take these same two exits without a lock() and still cannot
      // leak a stale key. rotate drops it anyway: holding a derived key for a
      // vault this command was just told it does not have is state with no
      // use left.
      lock();
      return vaultChangedResult(io, opts.json, "rotate");
    }
    const failed = await saveVaultOrReport(path, rotated, io, opts.json, "rotate");
    if (failed) {
      // Same belt-and-braces drop as the refusal above: the on-disk vault is
      // still the pre-rotation one (so the cached key remains valid for it),
      // but the caller was just told nothing was saved. Only the lock() on the
      // success path below is load-bearing -- there the salt really changed.
      lock();
      return failed;
    }
    // Drop the stale key derived from the OLD passphrase. The salt changed,
    // so the next secrets command must re-derive against the new passphrase.
    lock();
    // And the unlock this device remembered: it holds the OLD data key, which
    // the re-keyed vault no longer answers to (see forgetRememberedUnlock).
    const forgot = await forgetRememberedUnlock(path, opts);

    const count = Object.keys(rotated.entries).length;
    await auditVaultEvents(home, [
      "vault-rekeyed",
      ...(issuedCode !== undefined ? (["recovery-issued"] as const) : []),
      ...(dropsSlot ? (["recovery-removed"] as const) : []),
    ]);

    if (opts.json) {
      io.out(`${JSON.stringify({ ok: true, rotated: true, secret_count: count, recovery: recoveryField(rotated) })}\n`);
    } else {
      io.out(
        `Rotated ${count} secret${count === 1 ? "" : "s"} under a new passphrase and a fresh data key (encryption re-keyed, token values unchanged).\n`,
      );
      if (issuedCode !== undefined)
        io.out("A new recovery code replaced the old one; the old code no longer opens the vault.\n");
      // No promise of a prompt: with YAW_MCP_VAULT_PASSPHRASE set (the
      // documented deployment) the next command reads the env, not a TTY.
      io.out("Vault locked -- the next secrets command needs the NEW passphrase.\n");
    }
    signedOutNotice(io, opts.json, forgot, path);
    const envKeyed = opts.passphrase === undefined && (process.env.YAW_MCP_VAULT_PASSPHRASE ?? "").length > 0;
    rotateVaultNudge(io, path, opts.json, envKeyed);
    if (dropsSlot) recoveryDroppedNotice(io, path, opts.json, recoveryState === "malformed");
    vaultUpgradedNotice(io, vault.version, path, opts.json);
    return { exitCode: 0 };
  } finally {
    // Zero this command's copy of the OLD key on every exit, including the
    // new-passphrase refusals above and the rekeyVault throw. unlock() hands
    // back a COPY of its cache, so this touches nothing lock() does not
    // already own; it just stops the copy outliving the command in a heap
    // dump. Best-effort, like the key.fill(0) inside unlock() itself.
    oldKey.fill(0);
  }
}

/** Where `reset` parks the vault it replaces: `<vault path>.reset-<stamp>`,
 *  next to the vault. The stamp is the ISO 8601 instant with its colons
 *  replaced by dashes (`2026-09-23T18-04-05.123Z`): a colon is illegal in an
 *  NTFS file name, and the replacement keeps the name readable and
 *  sortable. `-2`, `-3`, ... follow when that exact name is taken
 *  (copyVaultAside bumps `attempt` on EEXIST), so two resets in one
 *  millisecond cannot land on one backup. Exported for tests. */
export function resetBackupPath(path: string, at: Date, attempt = 1): string {
  return `${path}.reset-${at.toISOString().replace(/:/g, "-")}${attempt > 1 ? `-${attempt}` : ""}`;
}

/** The entry NAMES in the vault file at `path`, read WITHOUT loadVault's
 *  validation. Names are plaintext object keys (only values are ciphertext),
 *  so this needs no passphrase -- and it must not need a well-formed vault
 *  either: a file loadVault refuses (a corrupt entry, a bad salt, a schema
 *  from a newer build) is exactly one a user may be resetting their way out
 *  of, and the corrupt-entry hint has always said "start the vault over".
 *  This reader never decrypts (names need no passphrase), so none of
 *  loadVault's guarantees are needed here; the one shape checked is the one
 *  the names depend on. (Reset's only decryption is the already-opens
 *  guard's key check, which runs solely on a vault loadVault accepted and,
 *  when the check marker is absent or damaged, tries entry values as
 *  canaries and discards what it recovers -- see verifyKey.) An `entries`
 *  that is an array is reported unreadable here, and loadVault refuses it
 *  too ("missing or invalid salt/entries"): no yaw-mcp ever writes that
 *  shape, and it holds no names either way. */
async function readVaultEntryNames(path: string): Promise<{ names: string[] } | { unreadable: string }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    return { unreadable: e.code ?? (err instanceof Error ? err.message : String(err)) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { unreadable: `not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { unreadable: "root is not a JSON object" };
  }
  const entries = (parsed as Record<string, unknown>).entries;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return { unreadable: '"entries" is missing or not an object' };
  }
  return { names: Object.keys(entries).sort() };
}

/** Copy the vault at `path` to its backup name, never over an existing
 *  file: COPYFILE_EXCL makes "that name is taken" an EEXIST from the kernel
 *  rather than a stat-then-copy race, and the suffix is bumped until a name
 *  is free. Reads THROUGH a symlinked vault (copyFile follows links), so the
 *  backup lands next to the vault PATH -- outside a dotfiles checkout the
 *  real file may live in, where an untracked ciphertext file is not wanted.
 *  Best-effort 0o600 on the copy afterwards, the guard every other
 *  secret-bearing write in the repo carries (saveVault, the audit log):
 *  copyFile carries the source mode on POSIX, but a vault widened by hand
 *  would otherwise be the one ciphertext file nothing ever narrows again.
 *  Returns the path the copy landed at. Throws what copyFile threw for
 *  anything but EEXIST; the caller words that. */
async function copyVaultAside(path: string, at: Date): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const target = resetBackupPath(path, at, attempt);
    try {
      await copyFile(path, target, fsConstants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST" && attempt < 100) continue;
      throw err;
    }
    if (process.platform !== "win32") await chmod(target, 0o600).catch(() => undefined);
    return target;
  }
}

/** The pointers a refused reset gives instead: what a user who has NOT lost
 *  the passphrase actually wants is one of these. */
const RESET_ALTERNATIVES =
  "To change the passphrase of a vault that opens, use `yaw-mcp secrets rotate`; to drop an entry from it, `yaw-mcp secrets remove <name>`; to add, replace or drop its recovery code, `yaw-mcp secrets recovery new` / `recovery remove`.";

/** The refusal for a passphrase that is already this vault's, worded for
 *  where it came from. On "marker-corrupt" the passphrase is right and the
 *  MARKER is broken: still nothing to reset (the entries are intact), but the
 *  way forward is the hand-fix, not `rotate` -- which refuses that vault
 *  too. */
function alreadyOpensMessage(
  verdict: Exclude<VaultPassphraseVerdict, "wrong" | "slot-damaged">,
  subject: string,
  path: string,
): string {
  if (verdict === "marker-corrupt") {
    return `${subject} is this vault's passphrase; it is the check marker in ${path} that is corrupt -- nothing to reset, and the vault was not touched. ${vaultCheckCorruptHint(path)}`;
  }
  return `${subject} already opens the vault at ${path} -- nothing to reset, and the vault was not touched. ${RESET_ALTERNATIVES}`;
}

/** reset's line when the guard's verdict is "slot-damaged": the passphrase
 *  slot cannot say whether `subject` is right, so the reset goes ahead (it
 *  may be exactly why the user is here) -- but not silently as if the
 *  passphrase were wrong. */
function slotDamagedNotice(
  io: SecretsIo,
  json: boolean | undefined,
  subject: string,
  path: string,
  vault: VaultFile,
): void {
  const pointer =
    recoveryStatus(vault).state === "set"
      ? "it has a recovery code: `yaw-mcp secrets recover` restores access with every entry kept"
      : "if a recovery code was saved, `yaw-mcp secrets recover` restores access with every entry kept";
  if (json) {
    io.err(`${JSON.stringify({ warning: "passphrase-slot-damaged", path, subject, hint: pointer })}\n`);
    return;
  }
  io.err(
    `yaw-mcp secrets reset: warning -- the passphrase slot of the vault at ${path} is damaged, so ${subject} could not be checked against it; ${pointer}.\n`,
  );
}

/** reset's pointer at `recover` for a vault that has a recovery code. */
function recoveryAvailableNotice(
  io: SecretsIo,
  json: boolean | undefined,
  created: string | null,
  entryCount: number | null,
): void {
  const date = created !== null ? created.slice(0, 10) : "unknown date";
  const keeps = entryCount === null ? "every entry" : `all ${entryCount} ${entryCount === 1 ? "entry" : "entries"}`;
  if (json) {
    io.err(
      `${JSON.stringify({ warning: "recovery-available", created, entries: entryCount, hint: "`yaw-mcp secrets recover` keeps every entry" })}\n`,
    );
    return;
  }
  io.err(
    `yaw-mcp secrets reset: this vault has a recovery code (created ${date}): \`yaw-mcp secrets recover\` keeps ${keeps}.\n`,
  );
}

/** The already-opens guard's check: checkVaultPassphrase with the derived
 *  key dropped whatever happens, and a THROW -- a key-derivation failure,
 *  which says nothing about the passphrase (see checkVaultPassphrase) --
 *  handed back as its message instead of escaping to the dispatcher as a
 *  prose line (under --json, a non-JSON line on stderr). reset refuses on it:
 *  a check that could not run is no ground for moving a vault aside. */
async function resetGuardVerdict(
  vault: VaultFile,
  candidate: string,
): Promise<VaultPassphraseVerdict | { failed: string }> {
  try {
    return await checkVaultPassphrase(vault, candidate);
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  } finally {
    lock();
  }
}

/** The refusal for a guard check that could not run. */
function guardFailedMessage(subject: string, path: string, cause: string): string {
  return `could not check ${subject} against the vault at ${path} (${cause}) -- nothing was changed.`;
}

/** What a reset costs on a device that still remembers an unlock for the
 *  vault: the last thing that can read its entries. Said before anything
 *  changes -- in the preamble at a terminal, on `err` under --force. The
 *  CLI has no path that reads entries with the remembered key, so the way
 *  to keep a value is to take it from where it is in use. */
const REMEMBERED_UNLOCK_RESET_LINES = [
  "This device still remembers an unlock for this vault: until it expires, yaw-mcp servers started here can still read these secrets.",
  "A reset discards that too. Copy out anything you need first (from the server that uses it, say):",
  "this CLI cannot read an entry without the passphrase or a recovery code.",
] as const;

/** What the TTY user reads before typing RESET: what the vault holds, where
 *  it goes, what a reset costs, and where the new passphrase will come from.
 *  Written to the PROMPT stream -- it is part of the dialogue, like the
 *  question after it -- never to io.out, which under --json carries only the
 *  envelope. Names come BEFORE the confirmation (and so before the passphrase
 *  prompt): they are what the decision is about. */
function resetPreamble(
  path: string,
  backup: string,
  names: Awaited<ReturnType<typeof readVaultEntryNames>>,
  envKeyed: boolean,
  remembered = false,
): string {
  const lines: string[] = [];
  if ("names" in names) {
    const n = names.names.length;
    lines.push(
      n === 0
        ? `The vault at ${path} has no entries.`
        : `The vault at ${path} holds ${n} ${n === 1 ? "entry" : "entries"}: ${names.names.join(", ")}`,
    );
  } else {
    lines.push(`The vault at ${path} could not be read (${names.unreadable}).`);
  }
  lines.push("A reset does NOT recover anything: without the passphrase or a recovery code, these secrets are lost.");
  if (remembered) lines.push(...REMEMBERED_UNLOCK_RESET_LINES);
  lines.push(`It will be moved to ${backup} -- it still opens under its old passphrase, should that turn up --`);
  lines.push("and an empty vault will be started in its place. Every entry has to be set again.");
  lines.push(
    envKeyed
      ? "The new vault will be keyed under the passphrase in YAW_MCP_VAULT_PASSPHRASE (set in this shell)."
      : "You will be asked to choose the new vault's passphrase next.",
  );
  return `${lines.join("\n")}\n`;
}

/** What a successful reset leaves the user to do elsewhere -- printed on
 *  `err` like freshVaultNudge, because it is guidance, not the result, and
 *  as one JSON line under --json for the same reason that nudge is.
 *
 *  Two processes hold the OLD passphrase after a reset and neither is told
 *  by the file: a yaw-mcp server that is already running keeps what it
 *  started with (its env, or an in-session prompt it already answered and
 *  will not repeat), and a YAW_MCP_VAULT_PASSPHRASE in a client config's
 *  `env` block is a value written down that now opens nothing. */
function resetVaultNudge(io: SecretsIo, path: string, json: boolean | undefined, envKeyed: boolean): void {
  if (json) {
    io.err(
      `${JSON.stringify({
        warning: "vault-reset",
        path,
        passphrase_source: envKeyed ? "env" : "prompt",
        hint: "A running yaw-mcp server keeps the passphrase it started with -- restart it (restart your MCP client) to use the new vault, and update YAW_MCP_VAULT_PASSPHRASE in any client config `env` block that carries the old value. `yaw-mcp doctor` reports whether the passphrase it sees unlocks the vault.",
      })}\n`,
    );
    return;
  }
  const lines = [
    "  A yaw-mcp server that is already running keeps the passphrase it started with and will not",
    "  open the new vault with it: restart it (restart your MCP client), or answer its in-session",
    "  prompt with the new passphrase if it offers one.",
    envKeyed
      ? "  The new vault is keyed under YAW_MCP_VAULT_PASSPHRASE as set in THIS shell; a client config"
      : "  A YAW_MCP_VAULT_PASSPHRASE in the `env` block of a client config still holds the OLD",
    envKeyed
      ? "  whose `env` block carries a different value still holds the OLD passphrase -- update it."
      : "  passphrase -- update it to the new one.",
    "  `yaw-mcp doctor` reports whether the passphrase it can see unlocks the vault.",
  ];
  io.err(`yaw-mcp secrets: the vault at ${path} was reset.\n${lines.join("\n")}\n`);
}

/** rotate's counterpart to resetVaultNudge: the same two holders of the OLD
 *  passphrase survive a rotation. A YAW_MCP_VAULT_PASSPHRASE still set to the
 *  old value is fed to the next command without a prompt and fails unlock
 *  with the wrong-passphrase message (which points at `reset`), and a running
 *  yaw-mcp server re-derives from its old value because the salt changed. */
function rotateVaultNudge(
  io: SecretsIo,
  path: string,
  json: boolean | undefined,
  envKeyed: boolean,
  warning: "vault-rotated" | "vault-recovered" = "vault-rotated",
  jsonFields: Record<string, unknown> = { passphrase_source: envKeyed ? "env" : "prompt" },
): void {
  if (json) {
    io.err(
      `${JSON.stringify({
        warning,
        path,
        ...jsonFields,
        hint: "Update YAW_MCP_VAULT_PASSPHRASE to the new passphrase wherever it is set (this shell, a shell profile, any client config `env` block) -- the old value no longer unlocks the vault. A running yaw-mcp server keeps the passphrase it started with -- restart it (restart your MCP client). `yaw-mcp doctor` reports whether the passphrase it sees unlocks the vault.",
      })}\n`,
    );
    return;
  }
  const lines = [
    envKeyed
      ? "  YAW_MCP_VAULT_PASSPHRASE in THIS shell still holds the OLD passphrase -- set it to the new one"
      : "  A YAW_MCP_VAULT_PASSPHRASE in a shell profile or a client config `env` block still holds the",
    envKeyed
      ? "  before the next secrets command, and update any shell profile or client config `env` block too."
      : "  OLD passphrase -- update it to the new one.",
    "  A yaw-mcp server that is already running keeps the passphrase it started with and can no longer",
    "  open the vault with it: restart it (restart your MCP client).",
    "  `yaw-mcp doctor` reports whether the passphrase it can see unlocks the vault.",
  ];
  io.err(`yaw-mcp secrets: the vault at ${path} was re-keyed under a new passphrase.\n${lines.join("\n")}\n`);
}

/**
 * Start the vault over when its passphrase is forgotten.
 *
 * There is nothing to recover -- the file holds ciphertext under a key
 * derived from the passphrase alone -- so a reset is a MOVE ASIDE plus a
 * fresh start: the old file is kept next to the new one (a passphrase
 * remembered later still opens it), its entry names are printed (plaintext
 * keys, no passphrase needed) because they are the list the user has to
 * re-enter, and an empty vault is written under a new passphrase.
 *
 * Flow, in this order for these reasons:
 *   1. Fingerprint, then read the entry names LENIENTLY (readVaultEntryNames)
 *      and, only for a file that read as a vault, parse it for the guard
 *      below (best-effort: a vault loadVault refuses is one reset exists
 *      for).
 *   2. A passphrase available WITHOUT a prompt -- the env var, or the test
 *      hook standing in for it -- is what the new vault would be keyed under
 *      (resolvePassphrase's precedence). If it already opens THIS vault
 *      there is nothing to reset: moving a working vault aside for an empty
 *      one under the SAME passphrase is pure loss. Refused before the user
 *      types RESET, so the refusal costs nothing. A passphrase that is right
 *      while only the check marker is damaged is refused the same way, with
 *      the hand-fix instead of a pointer at `rotate` (which refuses that
 *      vault too). A check that cannot run at all (a key-derivation failure)
 *      is refused as well, with nothing changed: it proves nothing either
 *      way.
 *   3. Confirmation: the word RESET typed on a TTY (case-insensitive, like
 *      every other gate in the CLI: typing the WORD is the deliberate act,
 *      and a reflexive y/yes/Enter carried over from remove's prompt is a
 *      no), or --force. Off a TTY without --force: refuse with exit 2, the
 *      way remove does. BEFORE any passphrase prompt, so a decline costs no
 *      typing.
 *   4. The new passphrase, through the same confirm-twice creation prompt a
 *      first `set` uses, under rotate's "New vault passphrase" labels.
 *   5. The TYPED passphrase gets the same check as the scripted one: a user
 *      who "forgot" it and then types it from memory has just proven it
 *      works, and that vault must not be moved aside either.
 *   6. The new vault is built IN MEMORY -- the scrypt derivation and the
 *      check marker -- before anything on disk changes, the way rotate
 *      derives before it re-checks and saves.
 *   7. The fingerprint re-check (the prompts above are unbounded pauses),
 *      then the old vault is COPIED aside and the new one is written over it
 *      through the same atomic write every other action uses.
 *
 * Copy-then-replace rather than rename-then-write, deliberately: the vault
 * path is never absent, so a process killed at any point leaves the old
 * vault where it was; a failed write leaves it untouched (atomicWriteFile
 * publishes by rename), so there is no rollback to get right; and a
 * symlinked vault is written THROUGH, exactly as set/remove/rotate write it,
 * instead of being severed. The copy is the only thing to tidy on failure.
 */
async function runSecretsReset(opts: SecretsCommandOptions, io: SecretsIo): Promise<SecretsCommandResult> {
  const home = opts.home ?? homedir();
  const path = vaultPath(home);
  const json = opts.json;
  const fail = (msg: string): SecretsCommandResult => failResult(io, json, "reset", msg);

  // An empty passphrase hook is no passphrase at all (resolvePassphrase
  // returns null for it, and it does NOT fall through to the env var), so the
  // reset could never finish. Refused here, before the fingerprint, the
  // already-opens guard and the RESET confirmation: refusing it only after
  // the user typed RESET made them confirm a reset that was never going to
  // happen.
  if (opts.passphrase === "") {
    return fail("New passphrase required. The passphrase supplied by the caller is empty.");
  }

  // Baseline BEFORE any read, as every mutating action takes it (see the
  // note above runSecrets's own): a write landing between the two reads then
  // fails the re-check instead of slipping under it.
  const baseline = await vaultFingerprint(path);
  if (isVaultUnreadable(baseline)) return vaultUnreadableResult(io, json, "reset", path, baseline);
  if (baseline === null) {
    return fail(`No vault at ${path} to reset. Run \`yaw-mcp secrets set <name>\` to create one.`);
  }

  const names = await readVaultEntryNames(path);
  // Parsed for the already-opens guard only, and only when the lenient read
  // found a vault-shaped file: one it refused would fail loadVault too (vault
  // stays null, the guard is skipped). onWarning, as at every loadVault call
  // here: loadVault then logs nothing itself, and a malformed check marker
  // comes out through io.err like every other line.
  let vault: VaultFile | null = null;
  if ("names" in names) {
    try {
      vault = await loadVault(path, { onWarning: (w) => vaultLoadWarningNotice(io, w, json) });
    } catch {
      // Corrupt or newer than this build: the guard below cannot run, and
      // reset is the way out of that state too.
      vault = null;
    }
  }
  // A vault with no check marker and no entries accepts every passphrase, so
  // "it unlocked" would claim what was never tested -- the guard is skipped
  // there, and the reset yields a properly stamped empty vault instead.
  const guardable = vault !== null && vaultVerifiesPassphrases(vault);

  // `??`, not `||`: a supplied hook wins over the env, as in
  // resolvePassphrase. (An EMPTY hook never gets here -- refused at the top.)
  const scripted = opts.passphrase ?? process.env.YAW_MCP_VAULT_PASSPHRASE ?? "";
  // Refused before the confirmation, like the guard below: a scripted value
  // is the only kind that can carry one (the prompt drops them).
  const untypeable = untypeablePassphraseRefusal(scripted);
  if (untypeable !== null) return fail(untypeable);
  if (guardable && vault !== null && scripted.length > 0) {
    // Named for where it came from: an embedder's opts.passphrase is not the
    // env var (which may not even be set), the rule the options doc states
    // and envKeyed below follows.
    const subject = opts.passphrase === undefined ? "YAW_MCP_VAULT_PASSPHRASE" : "the supplied passphrase";
    const verdict = await resetGuardVerdict(vault, scripted);
    if (typeof verdict === "object") return fail(guardFailedMessage(subject, path, verdict.failed));
    if (verdict === "slot-damaged") slotDamagedNotice(io, json, subject, path, vault);
    else if (verdict !== "wrong") return fail(alreadyOpensMessage(verdict, subject, path));
  }

  // A vault with a recovery code does not need a reset: `recover` keeps every
  // entry. Said on EVERY path, --force included, before anything changes.
  const oldRecovery = vault !== null ? recoveryStatus(vault) : null;
  if (oldRecovery?.state === "set") {
    recoveryAvailableNotice(io, json, oldRecovery.created, "names" in names ? names.names.length : null);
  }

  // A device that still remembers an unlock for THIS vault can still read it
  // (the broker does, in running sessions): the user is told before they
  // consent, since the reset forgets that unlock. Read-only look -- nothing
  // here opens the vault with the remembered key.
  const remembered = vault !== null && (await rememberedUnlockLooksUsable(path, vault, opts.rememberOptions));

  // Named once, before the preamble, so the path the user is shown is the
  // path the copy lands at (copyVaultAside only adds a suffix on EEXIST).
  const at = new Date();
  const envKeyed = opts.passphrase === undefined && (process.env.YAW_MCP_VAULT_PASSPHRASE ?? "").length > 0;

  if (!opts.force) {
    // An AI agent session is refused like a run with no terminal, even on a
    // TTY: the typed RESET is there to be a HUMAN's deliberate act, and an
    // agent that can type it has confirmed nothing. --force is the explicit
    // opt-in on both paths. (Off a TTY the refusal below already covers it,
    // in or out of an agent, with the wording scripts know.)
    const agent = isInteractiveTTY(opts) ? agentSessionVar(opts) : null;
    if (agent !== null) {
      return failResult(
        io,
        json,
        "reset",
        `refusing to reset the vault from an AI agent session (${agent} is set) without --force.`,
        {
          exitCode: 2,
          detail:
            "A reset gives up every entry in the vault (the old file is moved aside, not deleted, but nothing opens it without its passphrase or recovery code). Run `yaw-mcp secrets reset` yourself, at a terminal, or re-run with --force.",
        },
      );
    }
    if (isInteractiveTTY(opts)) {
      const out = promptStream(opts);
      out.write(resetPreamble(path, resetBackupPath(path, at), names, envKeyed, remembered));
      const answer = await readLineFromTTY(termStreams(opts).stdin, out, "Type RESET to continue: ", true);
      if (answer === CANCELLED) return cancelledResult(io, json, "reset");
      if (answer.trim().toLowerCase() !== "reset") return abortedResult(io, json, "reset");
    } else {
      return failResult(
        io,
        json,
        "reset",
        `refusing to reset the vault without confirmation and ${nonTTYEnds(opts)}.`,
        {
          exitCode: 2,
          detail:
            "Re-run with --force to reset it. The old vault is moved aside, not deleted, and every entry has to be set again.",
        },
      );
    }
  } else if (remembered) {
    // --force skips the preamble, not the fact.
    if (json) {
      io.err(
        `${JSON.stringify({ warning: "remembered-unlock-discarded", hint: REMEMBERED_UNLOCK_RESET_LINES.join(" ") })}\n`,
      );
    } else {
      io.err(`yaw-mcp secrets reset: ${REMEMBERED_UNLOCK_RESET_LINES.join(" ")}\n`);
    }
  }

  const passphrase = await resolvePassphrase(opts, io, true, NEW_PASSPHRASE_LABELS);
  if (passphrase === CANCELLED) return cancelledResult(io, json, "reset");
  if (passphrase === NO_ECHO) {
    return fail(noEchoRefusal("New passphrase required.", "Set YAW_MCP_VAULT_PASSPHRASE instead."));
  }
  if (passphrase === null) {
    return fail(
      promptUnavailableMessage(opts, "New passphrase required (and must be confirmed).", "YAW_MCP_VAULT_PASSPHRASE", {
        confirm: true,
      }),
    );
  }

  // The scripted value was checked above and the resolved passphrase IS that
  // value when one was available, so only a TYPED one is derived here.
  if (guardable && vault !== null && scripted.length === 0) {
    const verdict = await resetGuardVerdict(vault, passphrase);
    if (typeof verdict === "object") return fail(guardFailedMessage("that passphrase", path, verdict.failed));
    if (verdict === "slot-damaged") slotDamagedNotice(io, json, "that passphrase", path, vault);
    else if (verdict !== "wrong") return fail(alreadyOpensMessage(verdict, "that passphrase", path));
  }

  // The new vault, built in memory, with a recovery code when one can be
  // shown -- then shown and confirmed BEFORE anything on disk changes.
  const wantCode = opts.noRecovery !== true;
  const noCodeBlocker = wantCode ? recoveryDisplayBlocker(opts) : null;
  let fresh: VaultFile;
  let issuedCode: string | undefined;
  try {
    const built = await createVaultV3(passphrase, { recovery: wantCode && noCodeBlocker === null });
    fresh = built.vault;
    issuedCode = built.recoveryCode;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(`could not derive the new vault's key (${msg}) -- nothing was changed.`);
  }
  const unconfirmed = await confirmRecoveryCodeOrFail(
    opts,
    io,
    "reset",
    issuedCode,
    "Re-run, or pass --no-recovery to create the vault without a recovery code.",
  );
  if (unconfirmed) return unconfirmed;

  if (await vaultChangedSinceLoad(path, baseline)) return vaultChangedResult(io, json, "reset");

  let movedTo: string;
  try {
    movedTo = await copyVaultAside(path, at);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    const cause = e.code ?? (err instanceof Error ? err.message : String(err));
    return fail(`could not copy the vault aside next to ${path} (${cause}) -- nothing was changed.`);
  }

  const cause = await trySaveVault(path, fresh);
  if (cause !== null) {
    // atomicWriteFile publishes by rename, so a failed write leaves the old
    // vault at `path` exactly as it was; the copy is the only surplus.
    const stray = await unlink(movedTo).then(
      () => "",
      () => ` A copy of it was left at ${movedTo}.`,
    );
    return fail(`could not write the new vault at ${path} (${cause}) -- the old vault is untouched.${stray}`);
  }
  const forgot = await forgetRememberedUnlock(path, opts);

  // The vault-level trail rotate and recover leave: what happened to the
  // vault, the code issued for the new one, and -- when the old vault had a
  // code and the new one has none -- that the vault no longer has one.
  await auditVaultEvents(home, [
    "vault-reset",
    ...(issuedCode !== undefined ? (["recovery-issued"] as const) : []),
    ...(oldRecovery?.state === "set" && issuedCode === undefined ? (["recovery-removed"] as const) : []),
  ]);

  if (json) {
    io.out(
      `${JSON.stringify({
        ok: true,
        path,
        moved_to: movedTo,
        entries: "names" in names ? names.names : null,
        unreadable: "unreadable" in names ? names.unreadable : null,
        recovery: recoveryField(fresh),
      })}\n`,
    );
  } else {
    io.out(`Moved the old vault to ${movedTo}. It still opens under its old passphrase, should that turn up.\n`);
    if (oldRecovery?.state === "set") {
      io.out(
        `Its recovery code still opens that copy: move the new (empty) vault at ${path} aside, then \`yaw-mcp secrets recover --file ${movedTo}\` brings it back with every entry.\n`,
      );
    }
    io.out(
      `Created an empty vault at ${path} under ${envKeyed ? "the passphrase in YAW_MCP_VAULT_PASSPHRASE" : "the new passphrase"}.\n`,
    );
    if ("names" in names) {
      const n = names.names.length;
      if (n === 0) io.out("The old vault held no entries.\n");
      else {
        io.out(`Entries to set again (${n}): ${names.names.join(", ")}\n`);
        io.out("  yaw-mcp secrets set <name>   for each\n");
      }
    } else {
      io.out(`Could not read the old vault's entry names (${names.unreadable}); the file is kept at ${movedTo}.\n`);
    }
  }
  signedOutNotice(io, json, forgot, path);
  resetVaultNudge(io, path, json, envKeyed);
  if (noCodeBlocker !== null) noRecoveryCodeNudge(io, json, noCodeBlocker);
  return { exitCode: 0 };
}

/** Whether `a` and `b` name the same file: each is resolved and realpath'd
 *  (symlinks, 8.3 short names), falling back to the resolved spelling when it
 *  does not exist, and on win32 -- case-insensitive filesystems -- compared
 *  without regard to case. Exported for tests (`platform` is injectable). */
export async function isSameFilePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const canonical = async (p: string): Promise<string> => {
    const resolved = resolvePath(p);
    try {
      return await realpath(resolved);
    } catch {
      return resolved;
    }
  };
  const [x, y] = await Promise.all([canonical(a), canonical(b)]);
  return platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Get back into a vault whose passphrase is forgotten, with its recovery code.
 *
 * Flow, in this order:
 *   1. A terminal is required (exit 2 otherwise): the code is typed at a
 *      no-echo prompt and is never accepted from argv or the env.
 *   2. Fingerprint, then load the vault -- or, with --file, the moved-aside
 *      copy (refused, exit 2, while a vault sits at the vault path: the user
 *      moves it aside). An AI agent session is refused before this (exit 2)
 *      unless --no-recovery: the new code could not be shown.
 *      No usable recovery slot (v1/v2, or a v3 vault without one) is exit 1.
 *   3. The code, up to MAX_PASSPHRASE_PROMPTS tries for a mistyped one (a
 *      format or check-symbol error); a well-formed code that does not open
 *      this vault ends the command.
 *   4. The NEW passphrase: YAW_MCP_VAULT_PASSPHRASE_NEW or the confirm-twice
 *      prompt -- never YAW_MCP_VAULT_PASSPHRASE, which holds the passphrase
 *      that was lost (or a stale one) and must not silently become the new.
 *   5. rekeyVault with a FRESH data key, so the code just used (single-use)
 *      and the old passphrase open only the old file; a new code is issued
 *      when it can be shown, and confirmed before anything is saved.
 *   6. The changed-on-disk re-check, then the save.
 */
async function runSecretsRecover(opts: SecretsCommandOptions, io: SecretsIo): Promise<SecretsCommandResult> {
  const home = opts.home ?? homedir();
  const path = vaultPath(home);
  const json = opts.json;
  const fail = (msg: string, exitCode = 1): SecretsCommandResult => failResult(io, json, "recover", msg, { exitCode });

  if (!isInteractiveTTY(opts)) {
    return fail(
      `recover needs a terminal: the recovery code is typed at a no-echo prompt, never read from argv or the env (${nonTTYEnds(opts)}).`,
      2,
    );
  }
  // A recovery re-keys, so the code used here stops working and a NEW one
  // replaces it -- which has to be shown, and an AI agent session never
  // shows one. Going ahead would turn a vault that had a code into one that
  // has none after a single run, so it is refused (like rotate on a vault
  // with a code) before anything is read or typed, unless --no-recovery
  // asked for exactly that.
  if (opts.noRecovery !== true) {
    const agent = agentSessionVar(opts);
    if (agent !== null) {
      return failResult(
        io,
        json,
        "recover",
        `recovering replaces the recovery code with a new one that has to be shown on a terminal -- but an AI agent session (${agent} is set) never displays a recovery code.`,
        {
          exitCode: 2,
          detail:
            "Run `yaw-mcp secrets recover` yourself, at a terminal, or pass --no-recovery to recover WITHOUT a new code (`yaw-mcp secrets recovery new` adds one later).",
        },
      );
    }
  }

  const source = opts.file !== undefined ? resolvePath(opts.file) : path;
  // By identity, not spelling: `--file` naming the vault itself in another
  // case / symlink / 8.3 form is the in-place recover, not a copy that would
  // be refused for "replacing" the very file it names.
  const fromCopy = !(await isSameFilePath(source, path));

  const baseline = await vaultFingerprint(path);
  if (isVaultUnreadable(baseline)) return vaultUnreadableResult(io, json, "recover", path, baseline);
  let sourceBaseline: VaultFingerprint = baseline;
  if (fromCopy) {
    // Never over a vault: recover writes its result to the vault path, and
    // the one there may hold entries the copy does not. The user moves it.
    if (baseline !== null) {
      return fail(
        `a vault already exists at ${path}, and recovering ${source} would replace it -- nothing was changed. Move it aside first (rename it, or let \`yaw-mcp secrets reset\` move it -- reset then leaves a new empty vault there, which has to be moved aside too), then re-run.`,
        2,
      );
    }
    sourceBaseline = await vaultFingerprint(source);
    if (isVaultUnreadable(sourceBaseline)) {
      return vaultUnreadableResult(io, json, "recover", source, sourceBaseline);
    }
  }
  const loaded = await safeLoadVault(source, io, json, "recover");
  if (!loaded.ok) return loaded.result;
  const vault = loaded.vault;
  if (!vault) return fail(`No vault at ${source} to recover.`);
  const status = recoveryStatus(vault);
  if (status.state === "malformed") {
    return fail(
      "this vault's recovery slot is malformed, so no recovery code can open it -- `yaw-mcp secrets reset` starts over",
    );
  }
  if (status.state !== "set") return fail(VAULT_NO_RECOVERY_ERROR);

  const { stdin } = termStreams(opts);
  const out = promptStream(opts);
  let dek: Buffer | undefined;
  let lastTypo: string | undefined;
  for (let attempt = 0; attempt < MAX_PASSPHRASE_PROMPTS && dek === undefined; attempt++) {
    const typed = await readLineFromTTY(stdin, out, "Recovery code: ");
    if (typed === CANCELLED) return cancelledResult(io, json, "recover");
    if (typed === NO_ECHO) {
      return fail(noEchoRefusal("Recovery code required.", "Run recover at a terminal that can turn echo off."));
    }
    if (typed.trim().length === 0) {
      out.write("Recovery code cannot be empty.\n");
      continue;
    }
    try {
      dek = unlockWithRecoveryCode(vault, typed);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A mistyped code gets another try. The line names what is wrong with
      // its SHAPE and never echoes what was typed.
      if (msg === RECOVERY_CODE_FORMAT_ERROR || msg === RECOVERY_CODE_TYPO_ERROR) {
        lastTypo = msg;
        out.write(`That is ${msg === RECOVERY_CODE_TYPO_ERROR ? "a " : ""}${msg}. Check it and try again.\n`);
        continue;
      }
      if (msg === VAULT_CHECK_CORRUPT_ERROR) return fail(`${msg}. ${vaultCheckCorruptHint(source)}`);
      return fail(`${msg}. Nothing was changed.`);
    }
  }
  if (dek === undefined) {
    return fail(
      lastTypo !== undefined
        ? `${lastTypo} -- no valid recovery code after ${MAX_PASSPHRASE_PROMPTS} attempts. Nothing was changed.`
        : `No recovery code was entered after ${MAX_PASSPHRASE_PROMPTS} attempts. Nothing was changed.`,
    );
  }
  const key: Buffer = dek;

  try {
    const newPassphrase = await resolveNewPassphrase(opts, io);
    if (newPassphrase === CANCELLED) return cancelledResult(io, json, "recover");
    if (newPassphrase === NO_ECHO) {
      return fail(noEchoRefusal("New passphrase required.", "Set YAW_MCP_VAULT_PASSPHRASE_NEW instead."));
    }
    if (newPassphrase === null) {
      return fail(
        promptUnavailableMessage(
          opts,
          "New passphrase required (and must be confirmed).",
          "YAW_MCP_VAULT_PASSPHRASE_NEW",
          { confirm: true, supplied: opts.newPassphrase },
        ),
      );
    }
    const untypeable = untypeablePassphraseRefusal(newPassphrase);
    if (untypeable !== null) return fail(untypeable);

    // Both blockers were refused at the top (no terminal, an agent session),
    // so a code is issued whenever one is wanted.
    const wantCode = opts.noRecovery !== true;
    let recovered: VaultFile;
    let issuedCode: string | undefined;
    try {
      const built = await rekeyVault(vault, key, newPassphrase, {
        recovery: wantCode,
        operation: "recover",
      });
      recovered = built.vault;
      issuedCode = built.recoveryCode;
    } catch (err) {
      // rekeyVault words this one for recover (no `secrets remove`, which
      // needs the lost passphrase); it cannot name the file, so that is added
      // here.
      if (err instanceof VaultEntryUndecryptableError) {
        return fail(`${err.message} The vault file is ${source}; nothing was changed.`);
      }
      return fail(err instanceof Error ? err.message : String(err));
    }
    const unconfirmed = await confirmRecoveryCodeOrFail(
      opts,
      io,
      "recover",
      issuedCode,
      "Re-run recover (the code you used still works until a recovery is saved), or pass --no-recovery.",
    );
    if (unconfirmed) return unconfirmed;

    // With --file the vault path was empty at load; this re-check also refuses
    // a vault that appeared there since.
    if (
      (await vaultChangedSinceLoad(path, baseline)) ||
      (fromCopy && (await vaultChangedSinceLoad(source, sourceBaseline)))
    ) {
      return vaultChangedResult(io, json, "recover");
    }

    const failed = await saveVaultOrReport(path, recovered, io, json, "recover");
    if (failed) return failed;
    // Any cached key belongs to a file that no longer exists.
    lock();
    const forgot = await forgetRememberedUnlock(path, opts);
    // recover only runs on a vault that HAS a code (status "set" above), so
    // a recovery that issued none dropped it -- the same event, and the same
    // notice below, rotate --no-recovery gives.
    const droppedCode = issuedCode === undefined;
    await auditVaultEvents(home, [
      "recovery-used",
      "vault-rekeyed",
      ...(issuedCode !== undefined ? (["recovery-issued"] as const) : []),
      ...(droppedCode ? (["recovery-removed"] as const) : []),
    ]);

    const count = Object.keys(recovered.entries).length;
    if (json) {
      io.out(
        `${JSON.stringify({
          ok: true,
          recovered: true,
          path,
          source,
          secret_count: count,
          recovery: recoveryField(recovered),
        })}\n`,
      );
    } else {
      // fromCopy only rewrites `path`; the source copy is untouched, so the
      // code just used still opens IT -- claiming it "no longer opens it" sent
      // the reader of a moved-aside copy to look for a vault that is fine.
      io.out(
        `Recovered the vault at ${path}${fromCopy ? ` from ${source}` : ""}: ${count} secret${count === 1 ? "" : "s"} kept, now under the new passphrase and a fresh data key.`,
      );
      io.out(
        fromCopy
          ? ` The source copy at ${source} is unchanged and still opens under the recovery code you used; the recovered vault at ${path} is under the new passphrase${issuedCode !== undefined ? " and a fresh recovery code (shown on the confirmation screen just now -- write it down; that screen has cleared)" : ""}.\n`
          : " The recovery code you used no longer opens it.\n",
      );
      if (issuedCode !== undefined && !fromCopy) io.out("A new recovery code replaced it.\n");
    }
    signedOutNotice(io, json, forgot, path);
    // recover never READS YAW_MCP_VAULT_PASSPHRASE: `envKeyed` only says it is
    // still set (to the lost/old value) for the prose nudge. The JSON line's
    // passphrase_source names where the NEW passphrase came from, same
    // precedence as resolveNewPassphrase (the opts hook counts as "prompt",
    // as rotate's does), and the stale env var rides in its own field.
    const envKeyed = (process.env.YAW_MCP_VAULT_PASSPHRASE ?? "").length > 0;
    const newFromEnv = opts.newPassphrase === undefined && (process.env.YAW_MCP_VAULT_PASSPHRASE_NEW ?? "").length > 0;
    rotateVaultNudge(io, path, json, envKeyed, "vault-recovered", {
      passphrase_source: newFromEnv ? "env" : "prompt",
      stale_env_set: envKeyed,
    });
    if (droppedCode) recoveryDroppedNotice(io, path, json);
    return { exitCode: 0 };
  } finally {
    key.fill(0);
  }
}

/**
 * `recovery new` / `recovery remove`: add, replace or drop the vault's
 * recovery code. Both RE-KEY (rekeyVault, same passphrase, fresh data key),
 * so a replaced or removed code -- and any backup of the old file -- opens
 * nothing current. `new` needs the code shown, so it refuses (exit 2) where
 * it cannot be; `remove` is confirmed like `secrets remove`. `new` also
 * upgrades an older-schema vault.
 */
async function runSecretsRecovery(opts: SecretsCommandOptions, io: SecretsIo): Promise<SecretsCommandResult> {
  const home = opts.home ?? homedir();
  const path = vaultPath(home);
  const json = opts.json;
  const sub = opts.recoverySub;
  if (sub !== "new" && sub !== "remove") {
    return failResult(io, json, "recovery", "recovery needs a subcommand: `recovery new` or `recovery remove`", {
      exitCode: 2,
    });
  }
  const label = `recovery ${sub}`;
  const fail = (msg: string, extra: Parameters<typeof failResult>[4] = {}): SecretsCommandResult =>
    failResult(io, json, label, msg, extra);

  if (sub === "new") {
    const blocker = recoveryDisplayBlocker(opts);
    if (blocker !== null) {
      return fail(`a recovery code has to be shown on a terminal, but ${blocker.detail}.`, {
        exitCode: 2,
        detail: "Run `yaw-mcp secrets recovery new` yourself, at a terminal.",
      });
    }
  }

  const baseline = await vaultFingerprint(path);
  if (isVaultUnreadable(baseline)) return vaultUnreadableResult(io, json, label, path, baseline);
  const loaded = await safeLoadVault(path, io, json, label);
  if (!loaded.ok) return loaded.result;
  const vault = loaded.vault;
  if (!vault) {
    return fail(
      `No vault at ${path}. \`yaw-mcp secrets set <name>\` creates one (with a recovery code, at a terminal).`,
    );
  }
  const status = recoveryStatus(vault);

  if (sub === "remove") {
    if (status.state !== "set" && status.state !== "malformed") {
      return fail("this vault has no recovery code to remove.");
    }
    if (!opts.force) {
      if (isInteractiveTTY(opts)) {
        const confirmed = await promptYesNo(
          opts,
          "Remove the vault's recovery code? Without it, a forgotten passphrase means starting over with `secrets reset`.",
        );
        if (confirmed === CANCELLED) return cancelledResult(io, json, label);
        if (!confirmed) return abortedResult(io, json, label);
      } else {
        return fail(`refusing to remove the recovery code without confirmation and ${nonTTYEnds(opts)}.`, {
          exitCode: 2,
          detail: "Re-run with --force to remove it.",
        });
      }
    }
  }

  // A legacy vault with no check marker and no entries (one `remove` emptied)
  // verifies no passphrase: unlock() accepts any, and the re-key below would
  // build the new v3 passphrase slot under whatever was typed. That is a vault
  // being established, so the entry is confirmed twice under the creation
  // labels, with the same note `set` shows for it. (`remove` never reaches
  // here on such a vault: v1/v2 have no recovery slot to remove.)
  const establishing = !vaultVerifiesPassphrases(vault);
  const passphrase = await resolvePassphrase(
    opts,
    io,
    establishing,
    CREATE_VAULT_LABELS,
    establishing
      ? `The vault at ${path} is empty, so it has no passphrase: the one you enter now becomes its passphrase.\n`
      : undefined,
  );
  if (passphrase === CANCELLED) return cancelledResult(io, json, label);
  if (passphrase === NO_ECHO) {
    return fail(noEchoRefusal("Passphrase required.", "Set YAW_MCP_VAULT_PASSPHRASE instead."));
  }
  if (passphrase === null) {
    return fail(
      promptUnavailableMessage(opts, "Passphrase required.", "YAW_MCP_VAULT_PASSPHRASE", {
        confirm: establishing,
        supplied: opts.passphrase,
      }),
    );
  }
  const untypeable = establishing ? untypeablePassphraseRefusal(passphrase) : null;
  if (untypeable !== null) return fail(untypeable);

  let key: Buffer;
  try {
    key = await unlock(vault, passphrase);
  } catch (err) {
    return fail(unlockErrorMessage(err, path, vault));
  }
  try {
    let rekeyed: VaultFile;
    let issuedCode: string | undefined;
    try {
      const built = await rekeyVault(vault, key, passphrase, { recovery: sub === "new", operation: label });
      rekeyed = built.vault;
      issuedCode = built.recoveryCode;
    } catch (err) {
      lock();
      return fail(err instanceof Error ? err.message : String(err));
    }
    const unconfirmed = await confirmRecoveryCodeOrFail(
      opts,
      io,
      label,
      issuedCode,
      `Re-run \`yaw-mcp secrets ${label}\`; the vault was not changed.`,
    );
    if (unconfirmed) {
      lock();
      return unconfirmed;
    }
    if (await vaultChangedSinceLoad(path, baseline)) {
      lock();
      return vaultChangedResult(io, json, label);
    }
    const failed = await saveVaultOrReport(path, rekeyed, io, json, label);
    lock();
    if (failed) return failed;
    const forgot = await forgetRememberedUnlock(path, opts);
    await auditVaultEvents(home, [sub === "new" ? "recovery-issued" : "recovery-removed", "vault-rekeyed"]);

    const count = Object.keys(rekeyed.entries).length;
    const reenc = `${count} secret${count === 1 ? "" : "s"} re-encrypted under a fresh data key`;
    if (json) {
      io.out(
        `${JSON.stringify({
          ok: true,
          ...(sub === "new" ? { issued: true } : { removed: true }),
          path,
          secret_count: count,
          recovery: recoveryField(rekeyed),
        })}\n`,
      );
    } else if (sub === "new") {
      io.out(
        `Issued a new recovery code for the vault at ${path} (${reenc}). ${status.state === "set" ? "The previous code" : "Any earlier code"} no longer opens it.\n`,
      );
    } else {
      io.out(`Removed the recovery code from the vault at ${path} (${reenc}); the old code no longer opens it.\n`);
    }
    signedOutNotice(io, json, forgot, path);
    vaultUpgradedNotice(io, vault.version, path, json);
    return { exitCode: 0 };
  } finally {
    key.fill(0);
  }
}

/** Render + filter the local secret-resolution audit log. Read-only; never
 *  decrypts anything (the log holds only names/timestamps). */
async function runSecretsAudit(opts: SecretsCommandOptions, io: SecretsIo): Promise<SecretsCommandResult> {
  const home = opts.home ?? homedir();
  let events: AuditEvent[];
  try {
    events = await readAuditLog(
      {
        ...(opts.secretFilter !== undefined ? { secret: opts.secretFilter } : {}),
        ...(opts.serverFilter !== undefined ? { server: opts.serverFilter } : {}),
      },
      home,
    );
  } catch (err) {
    return failResult(io, opts.json, "audit", err instanceof Error ? err.message : String(err));
  }

  if (opts.json) {
    // One compact line, like list's and every other --json envelope.
    io.out(`${JSON.stringify({ ok: true, count: events.length, events })}\n`);
    return { exitCode: 0 };
  }

  if (events.length === 0) {
    io.out("No secret-resolution audit events recorded yet.\n");
    return { exitCode: 0 };
  }
  for (const e of events) {
    if (e.event === "injected" || e.event === "missing") {
      io.out(`${e.ts}  ${e.event === "injected" ? "injected" : "missing "}  ${e.server}  ${e.secret}\n`);
    } else {
      // A vault-level event (recovery-issued, vault-rekeyed, ...): no server,
      // no secret -- just what happened to the vault, and when.
      io.out(`${e.ts}  ${e.event}  (vault)\n`);
    }
  }
  return { exitCode: 0 };
}
