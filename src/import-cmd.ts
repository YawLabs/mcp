// `yaw-mcp import <client>` -- adopt the MCP servers an AI client already has
// into ~/.yaw-mcp/bundles.json.
//
// THE CLIFF THIS EXISTS FOR. Somebody with six servers already configured in
// Claude Code installs yaw-mcp, opens it, and is told they have none. Every
// one of those servers is sitting in a JSON file yaw-mcp can read, in a shape
// yaw-mcp already understands -- and the only way across was to retype them
// one `yaw-mcp add` at a time, from a catalog that may not even list them.
//
// WHAT WAS RECOVERED, AND FROM WHERE. A cloud-backed `mcp_connect_import`
// meta-tool shipped and was deleted in 5b70f50 ("a local-backed install tool
// may return later"), and the expensive part of it was the client-config
// PARSING, which is recovered here: the `mcpServers`-must-be-a-plain-object
// check, the skip-ourselves rule, the per-key namespace derivation, and the
// namespace-collision report. Three things deliberately did NOT come back:
//   * Its BASENAME ALLOWLIST, which existed because the old tool took an
//     arbitrary `filepath` from the model and had to stop it reading
//     /etc/passwd. This command takes a CLIENT, and the path comes from
//     INSTALL_TARGETS, so there is no caller-supplied path to constrain.
//   * Its `sanitizeNamespace`, which mapped punctuation to underscores and
//     could return "" or a digit-leading string -- both of which NAMESPACE_RE
//     rejects, so the entry would have been dropped at load. deriveNamespace
//     (the one `add` uses) is used instead: it strips punctuation, prefixes a
//     letter, and always produces something the loader accepts.
//   * Its refusal to carry `env` across. That rule was about not TRANSMITTING
//     credentials to a hosted backend; nothing is transmitted here, and an
//     import that dropped the env would produce servers that cannot start.
//     The keys are named in the transcript (never the values) with a pointer
//     at the vault.
//
// THE SECOND TRAP: THE ORIGINAL KEEPS LOADING. Importing a server does not
// unwire it from the client, so afterwards the client launches it BOTH
// directly and through yaw-mcp -- two copies of every server, and for a stdio
// server two child processes. So the flow offers to remove the originals, and
// the offer has exactly three answers: a prompt on a TTY (defaulting to NO),
// `--remove-originals`, or `--keep-originals`. Off a TTY with no flag the
// originals STAY -- silently unwiring somebody's working client config is a
// worse outcome than running a server twice. And the removal is REFUSED
// outright when the client has no yaw-mcp entry of its own, because then the
// imported servers would be reachable from nowhere at all. `--dry-run` beside
// `--remove-originals` previews that removal -- the file, and every key a real
// run would take out of it or the reason it would take out none -- through the
// same search and the same splice the real run uses.
//
// THE THIRD TRAP: THE CLIENT CONFIG IS THE OTHER COPY. Every line below that
// removes something, or overwrites something, exists because the two files
// disagree about what is stored and the user only ever sees one of them:
//   * A candidate counts as IMPORTED only when its entry actually OWNS a
//     namespace in bundles.json at the end of the run. Two client keys can
//     derive one namespace and only the last writer survives -- and removing
//     BOTH from the client config deleted the loser from both sides at once.
//   * A write that lands on an entry bundles.json ALREADY holds is reported
//     with the launch it replaces, before anything is written. An imported
//     entry carries no catalog slug, so upsertUserBundle's cross-slug refusal
//     cannot fire for it and every match MERGES, with the client entry
//     winning. A silent launch-command swap is how an import turns into
//     arbitrary command execution on the next activate. So a merge that would
//     CHANGE the stored entry is not written without an answer, as install's
//     own entry is not: a prompt on a TTY ([o]verwrite / [s]kip / [a]bort,
//     default skip), `--force`, or -- off a TTY with neither -- exit 2 with
//     nothing written at all. A match the merge would leave as it is is not a
//     collision and is not asked about.
//   * The plan prints the namespace the file will actually hold, which is not
//     always the derived one: a stored entry matched by NAME keeps its own.
//   * For a client whose row declares `hooks.importVariables` (VS Code,
//     Cline, Claude Code, Cursor), a `${...}` the client expands itself is
//     expanded here, or the server is refused BY NAME. yaw-mcp does not
//     expand them at spawn, so importing one verbatim produces an entry that
//     cannot work while looking imported. No other client's entries are
//     interpreted: a
//     `${...}` in one is carried across as the text it is, and a warning
//     names the span (never the string around it), because this command does
//     not know whether that client would have filled it in.
//   * Nothing is dropped in silence: an `env` / `headers` shape the loader
//     would refuse is named (key names only), so is an `args` element that is
//     not a string, a `url` a command overrides, and one un-removable key never
//     aborts the removal of the others.

import { homedir } from "node:os";
import { basename, sep as pathSep, resolve as resolvePath } from "node:path";
import { createInterface } from "node:readline/promises";
import { atomicWriteFile } from "./atomic-write.js";
import { clientChoices, resolveClientArg } from "./client-aliases.js";
import {
  applyClientConfigEdits,
  type ClientConfigEdit,
  type ClientConfigView,
  type ConfigSite,
  classifyClientConfig,
  containerKeysAt,
  containerNounFor,
  type EntryTransform,
  importViewOf,
  launchesBroker,
  readClientConfigFile,
  siteAt,
  terminateWithNewline,
  unloadableConfigProblem,
} from "./client-config.js";
import { scrubStoredGitUrl } from "./git-source.js";
import { scrubForWarning } from "./health-score.js";
import {
  moveCredentialsToVault,
  type VaultMoveItem,
  type VaultMoveOptions,
  type VaultMoveResult,
} from "./import-vault.js";
import { deepEqualJson, describeEntryDiff, detectClients, resolveInstallSite, samePathKey } from "./install-cmd.js";
import {
  blockedContainerFix,
  type ClientEnvValues,
  claudeCodeContainerPathVariants,
  ENTRY_NAME,
  type InstallClientId,
  type InstallOS,
  type InstallScope,
  LEGACY_ENTRY_NAMES,
  resolveAppDataDir,
  resolveInstallSites,
  type TargetHooks,
  unloadableConfigFix,
  unparseableConfigFix,
} from "./install-targets.js";
import { parseJsonc } from "./jsonc.js";
import {
  deriveNamespace,
  type LaunchShape,
  localBundlesPath,
  previewUpsertUserBundle,
  upsertUserBundle,
} from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import { userConfigDir } from "./paths.js";
import { askYesNo, isInteractivePrompt, QUESTION_CANCELLED, questionOrEmpty } from "./readline-question.js";
import { serverIdentity, sharedIdentity } from "./server-identity.js";
import { displayArg, displaySafe } from "./trust-cmd.js";
import { TRIAL_ENTRY_PREFIX } from "./try-cmd.js";
import type { UpstreamServerConfig } from "./types.js";

export const IMPORT_USAGE = `Usage: yaw-mcp import <client> [flags]
       yaw-mcp import --all [flags]

  Read the MCP servers a client already has configured and add them to your
  local ~/.yaw-mcp/bundles.json, so yaw-mcp serves the servers you already had
  instead of starting empty.

  <client> is one of: ${clientChoices("import").join(", ")}.

  --all imports from every client DETECTED on this machine (the ones
  \`yaw-mcp install --list\` finds a config file for), each at its user scope,
  as ONE plan. A server two clients define identically is imported once and
  listed "also in: <client>". When two clients define the same server with
  different settings, or different servers under one namespace, that is a
  CONFLICT: the first client's copy is kept, the other is NOT imported, and
  both are named on stderr -- nothing is merged. Other scopes that hold
  servers are listed with the command that imports each. One client whose
  file cannot be read does not stop the others; the run then exits 1.

  yaw-mcp's own entry is never imported, under any of its names. Each server's
  command, args, url, headers and env come across as they are -- an import that
  dropped the env would produce servers that cannot start -- so a credential
  sitting in your client config would land in bundles.json as plain text
  (file mode 0600 on macOS/Linux; on Windows only as private as your user
  profile's ACL). So before anything is written, the import OFFERS TO MOVE inline
  credentials into the encrypted vault instead: an env value or header whose
  name reads as a credential (TOKEN, API_KEY, Authorization, ...) or whose
  value has the shape of an API key. Each one moved is stored as
  <namespace>_<key> (lowercased) and the entry gets the \${secret:NAME}
  reference -- a header keeps its scheme, "Bearer \${secret:NAME}". On a
  terminal it asks (a bare Enter is NO); --yes moves them without asking,
  --no-vault never does, and off a terminal with neither they stay plain and
  the run says so. The vault passphrase comes from YAW_MCP_VAULT_PASSPHRASE or
  a no-echo prompt, asked once. A name the vault already holds is never
  replaced, and a value whose vault write fails stays plain. A reference
  bundles.json already holds is kept: a second import does not write the
  client's plain value back over it. Move one later with
  \`yaw-mcp set <server> env.KEY --secret\` (or \`headers.NAME --secret\` for a
  remote server), which asks for the value again (a no-echo prompt, or piped
  stdin), stores it, and replaces the plain value with the reference in one
  step.

  A server already in bundles.json is MERGED, with the client's copy winning,
  so the plan names every entry that would be replaced and shows the launch
  command it would replace. When the merge would change the stored entry, a
  terminal run asks first -- [o]verwrite, [s]kip or [a]bort, and a bare Enter
  skips that server -- and a run off one writes nothing and exits 2 unless you
  pass --force. A stored entry the merge would leave as it is is not asked
  about. A server written with a variable its client expands itself and
  yaw-mcp cannot is skipped by name: VS Code's \${input:...}, \${env:...} and
  every other variable except \${workspaceFolder} and
  \${workspaceFolderBasename} in a workspace file; Cline's \${env:...};
  Cursor's \${env:...}, plus \${workspaceFolder} and
  \${workspaceFolderBasename} in the user-scope file; Claude Code's \${VAR}
  and \${VAR:-default}. yaw-mcp does not expand those, so importing one would
  produce a server that cannot start. Cursor's \${userHome}, \${pathSeparator}
  and \${/} are filled in from this machine, and those workspace variables
  from the project directory.

  A client config file that does not exist, or is empty, is not an error:
  the run says there is nothing to import and exits 0. A file that cannot
  be read or does not parse exits 1.

  AFTER AN IMPORT THE CLIENT STILL LAUNCHES THOSE SERVERS ITSELF, so you would
  be running each of them twice -- once directly, once through yaw-mcp. This
  command offers to remove the originals from the client config. On a terminal
  it asks (a bare Enter is NO); off one it leaves them alone and tells you the
  flag. It refuses to remove them at all if the client has no yaw-mcp entry in
  any of the config files it reads, since that is the only way it would still
  reach them.

Flags:
  --all                Import from every detected client instead of one. Takes
                       no <client>, --scope or --project-dir.
  --yes                Move inline credentials into the vault without asking.
                       Answers that question only.
  --no-vault           Never move a credential into the vault; import them as
                       plain values without asking.
  --scope <s>          user | project | local, for clients that have more than
                       one config file. Defaults to the client's user scope.
  --project-dir <dir>  Project root for a project/workspace scope
                       (default: the current directory).
  --dry-run            Show what would be imported -- and, with
                       --remove-originals, which client entries would be
                       removed. Writes nothing.
  --remove-originals   Remove the imported entries from the client config
                       without asking.
  --keep-originals     Leave the client config alone without asking.
  --force              Overwrite a bundles.json entry the import would change
                       without asking.`;

export interface ImportCommandOptions {
  clientId?: InstallClientId;
  scope?: InstallScope;
  projectDir?: string;
  os?: InstallOS;
  dryRun?: boolean;
  removeOriginals?: boolean;
  keepOriginals?: boolean;
  /** Overwrite every bundles.json entry the import would change, without
   *  asking -- the only way past that question off a TTY. */
  force?: boolean;
  /** `--all`: import from every DETECTED client (install-cmd.ts's
   *  detectClients) at its user scope, as one merged plan. No `clientId`. */
  all?: boolean;
  /** The vault offer's answer given up front: "yes" (`--yes`) moves every
   *  inline credential into the vault without asking, "no" (`--no-vault`)
   *  never moves one. Unset, a terminal run asks and a run off one moves
   *  nothing and says so. See import-vault.ts. */
  vault?: "yes" | "no";
  /** The vault passphrase, handed to `secrets set` as its embedder/test
   *  hook. The CLI parser never sets it: YAW_MCP_VAULT_PASSPHRASE or a
   *  no-echo prompt does. */
  passphrase?: string;
  /** The environment the vault's AI-agent check reads (see
   *  SecretsCommandOptions.env); process.env when absent. */
  env?: NodeJS.ProcessEnv;
  /** Set by `yaw-mcp init --json`: stdout is one JSON document, so no
   *  question is asked (the vault offer is treated as off a terminal). */
  quietPrompts?: boolean;
  /** Set by `yaw-mcp init`, for `--all` only: leave the originals step out of
   *  this run and hand it back as `pendingOriginals`, so init can run it
   *  AFTER install has wired the clients (the removal is refused while a
   *  client has no yaw-mcp entry). */
  deferOriginals?: boolean;
  home?: string;
  cwd?: string;
  appData?: string;
  claudeConfigDir?: string;
  /** Every client env var, as `readClientEnv` reported it, threaded from the
   *  dispatcher. A MODULAR row reads its own variables from it (Zed's
   *  $XDG_CONFIG_HOME, Cline's three knobs, Continue's global dir); of the six
   *  inline rows, VS Code's Linux user path reads $XDG_CONFIG_HOME from it and
   *  the rest take their one variable from `claudeConfigDir` above. Read by
   *  the dispatcher and never here, so a test that calls this runner directly
   *  stays hermetic. */
  clientEnv?: ClientEnvValues;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Test hook: override the TTY verdict instead of reading process.std*. */
  isTTY?: boolean;
  /** Test hook: answer BOTH prompts without a real TTY read -- the
   *  originals-removal question (y / n) and the bundles.json overwrite
   *  question (o / s / a, applied to every entry asked about). One answer
   *  serves both because a test that sets it has opted out of stdin
   *  entirely; a test that needs per-entry answers, or the real readline
   *  path, drives `io` instead and leaves this unset. `isInteractivePrompt`
   *  (readline-question.ts) reads a set value as "there is a terminal", so
   *  neither question falls through to the off-TTY refusal. */
  promptAnswer?: string;
  /** The streams both questions are asked on when `promptAnswer` is unset;
   *  process.stdin / process.stdout when absent. */
  io?: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; terminal?: boolean };
}

export interface ImportCommandResult {
  exitCode: number;
  /** Files actually written -- bundles.json, and the client config when the
   *  originals were removed. Empty under --dry-run. */
  written: string[];
}

/** Entry keys that are yaw-mcp itself and must never be imported. Importing
 *  the broker into its own server list makes yaw-mcp spawn yaw-mcp, which
 *  spawns yaw-mcp. The current key is ENTRY_NAME; the legacy ones are still on
 *  disk in upgraded installs; the old cloud-era import also skipped
 *  "mcp-connect", which no installer of ours ever wrote but which a very old
 *  hand-written config can carry -- it is kept for that reason alone. Trial
 *  entries (`yaw-mcp-try-<slug>`) are excluded separately, by PREFIX: they are
 *  deliberately temporary and doctor garbage-collects them. */
const SELF_ENTRY_NAMES: ReadonlySet<string> = new Set([ENTRY_NAME, ...LEGACY_ENTRY_NAMES, "mcp-connect"]);

function isSelfEntry(key: string): boolean {
  return SELF_ENTRY_NAMES.has(key) || key.startsWith(TRIAL_ENTRY_PREFIX);
}

// `launchesBroker` -- does this entry LAUNCH yaw-mcp, whatever key it sits
// under -- lives in client-config.ts now. isSelfEntry goes by key alone, so a
// broker wired by hand under another name (`claude mcp add yaw -- npx -y
// @yawlabs/mcp@latest`) was imported as a server of itself, the recursion
// SELF_ENTRY_NAMES exists to prevent; runImport skips such an entry with it,
// and the wiring question (isWiredIn) reads the same rule through the view's
// `otherBrokerKeys`.

/** One server read out of a client config, before it becomes a bundles entry. */
interface ImportCandidate {
  /** The key as it appears in the client config -- the name the user knows. */
  key: string;
  /** The namespace DERIVED from the key. What the file will actually hold is
   *  `plannedNamespace` below, which is not always the same thing. */
  namespace: string;
  entry: Partial<UpstreamServerConfig>;
  /** env / header key NAMES for the transcript. Never their values. */
  credentialKeys: string[];
  /** Loader-worded notes about what a malformed `env` / `headers` lost, key
   *  NAMES only, plus one per key the target's `forImport` hook reported in
   *  `discardedKeys` (discardedKeyNotes), plus one naming the `${...}` spans
   *  carried across uninterpreted (verbatimSpanNote) -- that last one drops
   *  nothing, and rides here because this is the list printed as warnings
   *  against the client file. Empty for the overwhelmingly common well-formed
   *  case. */
  discarded: string[];
  /** The client stores this server switched off (`ImportView.disabled`), so
   *  its entry is written `"isActive": false` and the transcript says how to
   *  turn it on. */
  inactive: boolean;
  /** The namespace upsertUserBundle would actually write, from
   *  previewUpsertUserBundle: a stored entry matched by NAME keeps its own
   *  namespace, so this is not always `namespace`. Falls back to the derived
   *  one when the preview could not be taken. */
  plannedNamespace: string;
  /** The launch shape of the entry already in bundles.json that this write
   *  would fold onto, when there is one. */
  replacing?: LaunchShape;
  /** What this write would CHANGE in that stored entry, one line per
   *  difference (storedEntryChanges). Absent when there is no stored entry,
   *  when the merge would leave it as it is, or when the write could not be
   *  previewed -- and only a present one is asked about. */
  changes?: string[];
  /** `env.KEY` / `headers.NAME` fields where bundles.json already holds a
   *  `${secret:...}` reference and the client a plain value: the stored
   *  reference was kept in `entry` (see previewCandidates). */
  keptRefs?: string[];
}

/** A raw `env` / `headers` block from a client config, reduced to the
 *  string-valued entries the loader would honour PLUS what had to be thrown
 *  away. The survivors alone are not enough: a hand-edited `"env": "FOO=bar"`
 *  and a `"PORT": 8080` both vanished with no plan line, no carries line and
 *  no warning, while the LOADER warns for both shapes (local-bundles.ts
 *  validateEntry) and `yaw-mcp set` refuses them outright. Key NAMES only --
 *  a client config is where the credentials are. */
interface RawMapField {
  /** The string-valued entries, or undefined when none survived. */
  map?: Record<string, string>;
  /** The field was PRESENT but was not a plain object, so all of it is gone. */
  shapeless: boolean;
  /** Keys dropped because their value was not a string. */
  droppedKeys: string[];
}

function readStringMap(raw: unknown): RawMapField {
  if (raw === undefined) return { shapeless: false, droppedKeys: [] };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { shapeless: true, droppedKeys: [] };
  const out: Record<string, string> = {};
  const droppedKeys: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else droppedKeys.push(k);
  }
  return { map: Object.keys(out).length > 0 ? out : undefined, shapeless: false, droppedKeys };
}

/** What a malformed `env` / `headers` cost this entry, worded like the
 *  loader's own warnings so the two surfaces read as one voice. A `null` is a
 *  shapeless value, not an absent one -- validateEntry warns for it too. */
function discardNotes(field: "env" | "headers", key: string, f: RawMapField): string[] {
  const on = `on "${displaySafe(key)}"`;
  const notes: string[] = [];
  if (f.shapeless) {
    notes.push(
      field === "env"
        ? `ignoring 'env' ${on} (expected an object of string values) -- the server will start with none of its variables set`
        : `ignoring 'headers' ${on} (expected an object of string values)`,
    );
  }
  for (const k of f.droppedKeys) {
    notes.push(
      field === "env"
        ? `ignoring env "${displaySafe(k)}" ${on} (expected a string value)`
        : `ignoring header "${displaySafe(k)}" ${on} (expected a string value)`,
    );
  }
  return notes;
}

/** One note per key a target's `forImport` hook reported it could not carry
 *  into the entry (`ImportView.discardedKeys` -- Codex CLI's `cwd`,
 *  `startup_timeout_sec`, `enabled_tools` and the rest), in the voice of
 *  discardNotes so the run prints them beside the env/headers notes. Key
 *  NAMES only. */
function discardedKeyNotes(key: string, keys: string[] | undefined, label: string): string[] {
  return (keys ?? []).map(
    (k) =>
      `ignoring '${displaySafe(k)}' on "${displaySafe(key)}" (a ${label} setting bundles.json has no field for) -- it was not carried over`,
  );
}

/** One `${...}` span. Global, and used only through String.prototype.replace
 *  and .match, neither of which carries `lastIndex` between calls. */
const CLIENT_VAR_SPAN = /\$\{[^{}]*\}/g;

/** The warning for a server whose `${...}` spans were carried across as text,
 *  from a client whose entries are not interpreted (toEntry's `vars: null`).
 *  yaw-mcp resolves only `${secret:NAME}` at spawn, so if the client fills
 *  such a span in itself, the imported copy launches with the literal text
 *  while the original still works -- and removing the original is then the
 *  step that breaks the server. Hedged, because this command does not know
 *  whether the client expands anything: a client that does not passes the
 *  same text to the server either way. The SPANS only, never the strings
 *  they sat in. */
function verbatimSpanNote(key: string, spans: string[], label: string): string {
  const one = spans.length === 1;
  return `carrying ${spans.map(displaySafe).join(", ")} on "${displaySafe(key)}" across as literal text -- yaw-mcp fills in only \${secret:NAME} at launch, so if ${label} expands ${one ? "that" : "those"} itself the imported server gets the text, not the value. Check that it starts through yaw-mcp before removing the original`;
}

/** The values a `${...}` span can be resolved against at import time. */
interface ClientVars {
  /** The workspace folder, or undefined at a scope that resolves none (VS
   *  Code's user-profile mcp.json belongs to no workspace at all). */
  workspaceFolder?: string;
  /** The user's home directory, for Cursor's `${userHome}`. Set only under
   *  "cursor". */
  userHome?: string;
  /** Which `${...}` spans are the client's OWN variables. "all" is VS Code,
   *  where every span is one (workspace, input, env, ...). "env" is Cline:
   *  `${env:NAME}` is the one spelling its row records it expanding
   *  (target-cline.ts), so only that is treated as a variable and any other
   *  span is carried across as the text it is. "posix-env" is Claude Code:
   *  `${VAR}` and `${VAR:-default}`, an environment variable by its bare
   *  name. "cursor" is Cursor's config interpolation: `${env:NAME}` plus the
   *  fixed names in CURSOR_VARIABLES. Under every mode but "all", a span that
   *  is not one of the client's variables is literal text to the client too,
   *  so it is carried across unchanged and unreported. */
  spans: "all" | "env" | "posix-env" | "cursor";
}

/** A bare environment-variable name, optionally with the `:-default` Claude
 *  Code accepts. The span regex excludes braces, so a default cannot nest. */
const POSIX_ENV_SPAN_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?::-.*)?$/s;

/** The fixed names Cursor's mcp.json interpolation resolves besides
 *  `${env:NAME}` (cursor.com/docs/mcp, "Config interpolation", read
 *  2026-11-15). */
const CURSOR_VARIABLES: ReadonlySet<string> = new Set([
  "userHome",
  "workspaceFolder",
  "workspaceFolderBasename",
  "pathSeparator",
  "/",
]);

/** Is this span (its text between `${` and `}`) one of the client's own
 *  variables under the given mode? */
function isClientVariable(name: string, spans: ClientVars["spans"]): boolean {
  switch (spans) {
    case "all":
      return true;
    case "env":
      return name.startsWith("env:");
    case "posix-env":
      return POSIX_ENV_SPAN_NAME.test(name);
    case "cursor":
      return name.startsWith("env:") || CURSOR_VARIABLES.has(name);
    default: {
      const _exhaustive: never = spans;
      return _exhaustive;
    }
  }
}

/** The expansion rules for a row's `hooks.importVariables`, or null for a row
 *  that declares none (its entries are carried across uninterpreted).
 *  `workspaceFolder` is handed only to the two modes in which
 *  `${workspaceFolder}` IS the workspace folder -- under "posix-env" that
 *  span is an environment variable that happens to have the name. `home` is
 *  the home directory the run already reads the client config under. */
function clientVarsFor(
  hook: TargetHooks["importVariables"],
  projectDir: string | undefined,
  home: string,
): ClientVars | null {
  switch (hook) {
    case undefined:
      return null;
    case "vscode-inputs":
      return { workspaceFolder: projectDir, spans: "all" };
    case "cline-env":
      return { spans: "env" };
    case "posix-env":
      return { spans: "posix-env" };
    case "cursor-env":
      return { workspaceFolder: projectDir, userHome: home, spans: "cursor" };
    default: {
      const _exhaustive: never = hook;
      return _exhaustive;
    }
  }
}

/**
 * Expand the `${...}` spans that are knowable FROM HERE, and record the ones
 * that are not.
 *
 * VS Code expands these itself before it launches anything; yaw-mcp does not,
 * so a span copied across verbatim reaches the child process as the literal
 * text and the server cannot work -- which is worse than not importing it,
 * because it looks imported.
 *
 * Expanded: `${workspaceFolder}` and `${workspaceFolderBasename}`, and only at
 * a scope that actually resolved a project directory.
 *
 * NOT expanded, deliberately:
 *   * `${input:<id>}` -- the file's `inputs` block DECLARES it, but the value
 *     lives in VS Code's prompt / secret storage and is never in the file.
 *   * `${env:VAR}` -- the value is deliberately not in the file either, and
 *     resolving it here would copy a credential out of the environment into
 *     bundles.json, which is the opposite of what writing it that way asked
 *     for. yaw-mcp's channel for that is the vault (`${secret:NAME}`).
 *   * anything else, which is a variable this importer does not know.
 * Any of those makes the whole server UNRESOLVED: it is refused by name rather
 * than imported broken.
 *
 * Under `spans: "env"` (Cline) only `${env:VAR}` is a variable at all: it is
 * unresolved for the reason above, and every other span is returned untouched
 * and is not recorded. "posix-env" (Claude Code's `${VAR}` /
 * `${VAR:-default}`) and "cursor" work the same way over their own variable
 * sets (isClientVariable); Cursor's `${workspaceFolder}` expands like VS
 * Code's when the scope resolved a project directory, and its `${userHome}`,
 * `${pathSeparator}` and `${/}` always expand -- to the home directory and to
 * this host's path separator, the values Cursor on this machine would use.
 *
 * `${secret:NAME}` is left alone and is NOT unresolved -- that is yaw-mcp's own
 * reference, resolved against the vault at spawn (secrets-vault.ts), so a
 * hand-written one in a client config still means here what it says.
 */
function expandClientVars(s: string, vars: ClientVars, unresolved: Set<string>): string {
  return s.replace(CLIENT_VAR_SPAN, (span) => {
    const name = span.slice(2, -1);
    if (name.startsWith("secret:")) return span;
    if (!isClientVariable(name, vars.spans)) return span;
    if (vars.workspaceFolder !== undefined) {
      if (name === "workspaceFolder") return vars.workspaceFolder;
      if (name === "workspaceFolderBasename") return basename(vars.workspaceFolder);
    }
    if (vars.spans === "cursor") {
      if (name === "userHome" && vars.userHome !== undefined) return vars.userHome;
      if (name === "pathSeparator" || name === "/") return pathSep;
    }
    unresolved.add(span);
    return span;
  });
}

/** Where an unresolvable `${...}` sits, which decides how the server can be
 *  added by hand instead (unresolvedHint). */
type UnresolvedSite = "local" | "url" | "headers";

/** One server the import built, or refused to build. */
interface BuiltEntry {
  entry: Partial<UpstreamServerConfig>;
  credentialKeys: string[];
  discarded: string[];
  /** `${...}` spans this importer cannot resolve. Non-empty means the server is
   *  skipped rather than imported. */
  unresolved: string[];
  /** Where those spans sit, for the hand-add hint: anywhere in a local entry,
   *  or a remote entry's url and/or its headers. Empty when `unresolved` is. */
  unresolvedIn: UnresolvedSite[];
  /** `${...}` spans carried across as the text they are, because the client's
   *  entries are not interpreted (`vars` null). `${secret:NAME}` is not one.
   *  Always empty when `vars` is set. */
  verbatim: string[];
}

/**
 * Turn one client-config entry into the bundles.json entry it corresponds to.
 * Returns null for a value that is not an object at all (a hand-edit artifact)
 * or that describes neither a command nor a url -- there is nothing to launch.
 *
 * The local/remote split is the same predicate the loader applies: a `url`
 * with no `command` is remote, everything else is local. VS Code additionally
 * writes a `type` of "stdio" | "http" | "sse" on its entries; where it names a
 * remote transport it is carried into `transport`, because that is the one
 * thing a url alone does not say (SSE and streamable-HTTP are different wire
 * protocols and yaw-mcp defaults to the latter).
 *
 * `vars` is null for a client whose expansion rules this command does not
 * know, and then nothing is interpreted at all. Guessing one would refuse
 * strings that work today, so only a row that declares
 * `hooks.importVariables` gets the treatment (clientVarsFor maps the hook to
 * the rules) -- see the caller. Uninterpreted is not unreported: the spans
 * such an entry carries come back in `verbatim`, for the caller to warn about.
 */
function toEntry(key: string, value: unknown, vars: ClientVars | null): BuiltEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const unresolved = new Set<string>();
  const verbatim = new Set<string>();
  const expand = (s: string): string => {
    if (vars !== null) return expandClientVars(s, vars, unresolved);
    for (const span of s.match(CLIENT_VAR_SPAN) ?? []) if (!span.startsWith("${secret:")) verbatim.add(span);
    return s;
  };
  const expandMap = (m: Record<string, string> | undefined): Record<string, string> | undefined =>
    m === undefined ? undefined : Object.fromEntries(Object.entries(m).map(([k, val]) => [k, expand(val)]));

  const command = typeof v.command === "string" && v.command.trim() !== "" ? expand(v.command) : undefined;
  // The url is NOT expanded here: whether it is carried over at all depends on
  // the command, and a url that is left behind must not have its `${...}`
  // spans judged -- recorded as unresolved they refused a local server over a
  // string it never carries, and recorded as verbatim they were warned about
  // as "carried across" when they were not. The remote branch expands it.
  const rawUrl = typeof v.url === "string" && v.url.trim() !== "" ? v.url : undefined;
  if (!command && !rawUrl) return null;
  // Both at once is the loader's "genuinely ambiguous" shape (validateEntry
  // defaults it to local and lets command win). The import makes the same
  // call -- but SAYS so, naming the url it leaves behind, because the header
  // promises nothing is dropped in silence and the url can be the half the
  // user actually meant. Through `discarded`, so it prints beside the
  // env/headers notes as a warning naming the client file. The url is named
  // as the client file spells it, through scrubForWarning first: a
  // `user:key@` or `?key=` in it is a credential, and this line is printed.
  const dropped: string[] = [];
  if (command && rawUrl) {
    dropped.push(
      `ignoring 'url' on "${displaySafe(key)}" (the entry also has a command, so it is imported as a local stdio server) -- ${displaySafe(scrubForWarning(rawUrl))} was not carried over`,
    );
  }

  const namespace = deriveNamespace(key);
  // Active by default; the caller turns this off for a server its client
  // stores switched off (ImportView.disabled).
  const base: Partial<UpstreamServerConfig> = {
    id: `local-${namespace}`,
    name: key,
    namespace,
    isActive: true,
    ...(typeof v.description === "string" ? { description: v.description } : {}),
  };

  if (!command && rawUrl) {
    // The url is the first thing expanded (there is no command), so every
    // span recorded by now sits in it.
    const url = expand(rawUrl);
    const inUrl = unresolved.size > 0;
    const rawHeaders = readStringMap(v.headers);
    const headers = expandMap(rawHeaders.map);
    // Asked of each header on its own: a span the url already recorded would
    // not grow the shared set a second time.
    const inHeaders =
      vars !== null &&
      Object.values(rawHeaders.map ?? {}).some((h) => {
        const probe = new Set<string>();
        expandClientVars(h, vars, probe);
        return probe.size > 0;
      });
    const unresolvedIn: UnresolvedSite[] = [];
    if (inUrl) unresolvedIn.push("url");
    if (inHeaders) unresolvedIn.push("headers");
    // VS Code's `"type": "sse"`. Anything else (including "http") takes
    // yaw-mcp's own streamable-http default, which validateEntry applies when
    // the field is absent -- so it is left absent rather than being stamped,
    // keeping the entry the shortest true description of itself.
    const transport = v.type === "sse" ? ("sse" as const) : undefined;
    return {
      entry: { ...base, type: "remote", url, ...(transport ? { transport } : {}), ...(headers ? { headers } : {}) },
      credentialKeys: Object.keys(headers ?? {}),
      discarded: discardNotes("headers", key, rawHeaders),
      unresolved: [...unresolved],
      unresolvedIn,
      verbatim: [...verbatim],
    };
  }

  const args = Array.isArray(v.args)
    ? v.args.filter((a): a is string => typeof a === "string").map((a) => expand(a))
    : undefined;
  // What `args` lost is named like a malformed env/headers: a non-string
  // element (`"args": ["--port", 8080]`) silently left the server launching
  // with a different argv than the client gave it, and a non-array `args`
  // silently took every argument with it.
  if (v.args !== undefined && !Array.isArray(v.args)) {
    dropped.push(
      `ignoring 'args' on "${displaySafe(key)}" (expected an array of strings) -- the server will start with none of its arguments`,
    );
  }
  if (Array.isArray(v.args)) {
    v.args.forEach((a, i) => {
      if (typeof a !== "string") dropped.push(`ignoring args[${i}] on "${displaySafe(key)}" (expected a string value)`);
    });
  }
  const rawEnv = readStringMap(v.env);
  const env = expandMap(rawEnv.map);
  return {
    entry: {
      ...base,
      type: "local",
      transport: "stdio",
      command,
      ...(args && args.length > 0 ? { args } : {}),
      ...(env ? { env } : {}),
    },
    credentialKeys: Object.keys(env ?? {}),
    discarded: [...dropped, ...discardNotes("env", key, rawEnv)],
    unresolved: [...unresolved],
    unresolvedIn: unresolved.size > 0 ? ["local"] : [],
    verbatim: [...verbatim],
  };
}

/** `${input:<id>}` declarations from a VS Code mcp.json, id -> description.
 *  VS Code PROMPTS for these (or reads them back out of its own secret storage
 *  when `"password": true`), so the value is never in the file and an import
 *  can only name what it would need. Reading the block is what lets the
 *  refusal say WHICH value VS Code would ask for, and tells a declared input
 *  apart from a typo that is broken in VS Code too.
 *
 *  THE ONE parse of a client config left in this file, and the reason it is
 *  not routed through the client-config core: `inputs` is not a server
 *  container. It is a document-level ARRAY of variable declarations that only
 *  VS Code writes, and the core models entry MAPS -- asking it for the keys at
 *  `["inputs"]` would report an array as a blocked container, which is neither
 *  true nor useful here. runImport calls this for a row that declares
 *  `hooks.importVariables: "vscode-inputs"` (the vscode row); the parse
 *  stays here, reaching for nothing but `inputs`, and is allow-listed by
 *  name in the boundary scan. Unparseable bytes yield no
 *  declarations rather than throwing: the caller has already classified the
 *  file through the core and would not be here if it did not parse. */
function readVsCodeInputs(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  let parsed: unknown;
  try {
    parsed = parseJsonc(raw);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
  const inputs = (parsed as Record<string, unknown>).inputs;
  if (!Array.isArray(inputs)) return out;
  for (const item of inputs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || r.id === "") continue;
    out.set(r.id, typeof r.description === "string" ? r.description : "");
  }
  return out;
}

/** The unresolvable spans of one server, for the skip line. The SPAN only --
 *  never the string it sat in, which is where a credential would be. */
function describeUnresolved(spans: string[], inputs: Map<string, string>): string {
  return spans
    .map((span) => {
      const name = span.slice(2, -1);
      const description = name.startsWith("input:") ? inputs.get(name.slice("input:".length)) : undefined;
      return description ? `${displaySafe(span)} (${displaySafe(description)})` : displaySafe(span);
    })
    .join(", ");
}

/** How to add a skipped server by hand: one sentence when the skipped
 *  servers share one shape, else one line per shape among them. yaw-mcp
 *  fills in `${secret:NAME}` in a local server's env and in a remote server's
 *  headers (upstream.ts resolves both through the vault) but not in a url, so
 *  a variable in a url has no vault form and the hint says so. */
function unresolvedHint(sites: ReadonlySet<UnresolvedSite>): string {
  const hints: Array<[label: string, body: string]> = [];
  if (sites.has("local")) {
    hints.push(["a local server", `\`yaw-mcp add <name> --command ... --env KEY='\${secret:NAME}'\``]);
  }
  if (sites.has("headers")) {
    hints.push([
      "a variable in a header",
      `\`yaw-mcp add <name> --url <url> --header 'Authorization: Bearer \${secret:NAME}'\``,
    ]);
  }
  if (sites.has("url")) {
    hints.push([
      "a variable in a url",
      "yaw-mcp does not fill in `${secret:NAME}` in a url, so write the value into it (`yaw-mcp add <name> --url <url>`), or send it as a `--header` if the server accepts one",
    ]);
  }
  const lead = "Add each by hand once you know the value:";
  if (hints.length === 1) return `${lead} ${hints[0][1]}.`;
  return `${lead}\n${hints.map(([label, body]) => `  ${label}: ${body}`).join("\n")}`;
}

/** One launch shape as a terminal line -- the same two forms the candidate
 *  list prints, so the "was" line of a replacement reads like the entry above
 *  it.
 *
 *  A git url comes from bundles.json, which is hand-editable, so it can hold
 *  `https://user:token@host/...`: a credential in its userinfo is replaced
 *  by `***` and a bare username such as `ssh://git@...` is kept
 *  (scrubStoredGitUrl, the same rule `add` uses for the same field). */
function renderLaunch(shape: LaunchShape): string {
  if (shape.git !== undefined) {
    return `git ${displaySafe(scrubStoredGitUrl(shape.git.url))}${shape.git.subdir ? ` (subdir ${displayArg(shape.git.subdir)})` : ""}`;
  }
  if (shape.command !== undefined && shape.command !== "") {
    return `$ ${[shape.command, ...(shape.args ?? [])].map(displayArg).join(" ")}`;
  }
  return shape.url ? `HTTP ${displaySafe(shape.url)}` : "(no launch command)";
}

/** previewUpsertUserBundle's answer for one candidate. */
type UpsertPreview = Awaited<ReturnType<typeof previewUpsertUserBundle>>;

/**
 * What an import's write would change in the entry bundles.json already holds,
 * one line per difference -- or null when the merge would leave that entry as
 * it is, which is not a collision and is not asked about. Called only for a
 * preview that found a stored entry.
 *
 * `preview.entry` is the MERGED entry the write would land. The entry it folds
 * onto is read back through the same call: an upsert carrying nothing but the
 * stored entry's own namespace matches that entry and sets no other field, so
 * what it would land is the stored entry. That keeps bundles.json's reader and
 * the upsert's two-pass lookup in local-bundles.ts rather than restating either
 * here. A read-back that lands on an entry with a different launch from the
 * one `preview` reported replacing is treated as unreadable.
 *
 * The read-back is the stored entry AS A MERGE NORMALIZES IT: a blank or
 * non-string env value and an empty optionalEnvKeys come out dropped. This
 * write drops them too unless the client's entry names that env key, so a
 * write whose only effect is that normalization is not asked about, and an env
 * key the client names over a blank stored value is described as added rather
 * than changed -- even when the client's value is blank too and the write
 * would change nothing, which asks one question more than it needs to.
 *
 * "Differs" is install's own test and wording -- deepEqualJson and
 * describeEntryDiff -- so key order is not a difference, and only command and
 * args are shown with their values: env is named by key, anything else by
 * field name. Each line goes through displaySafe, since bundles.json is a
 * hand-editable file.
 *
 * Never throws. A read-back that throws, finds no entry, or lands on another
 * launch answers with a line saying so, which still counts as a change: the
 * cost is a question that did not need asking, never an overwrite made
 * without one.
 */
async function storedEntryChanges(
  preview: UpsertPreview,
  home: string,
  warnOnce: (w: string) => void,
): Promise<string[] | null> {
  const unreadable = ["the stored entry could not be read back to compare, so it is treated as changed"];
  if (preview.namespace === undefined) return unreadable;
  try {
    const stored = await previewUpsertUserBundle({ namespace: preview.namespace }, { home });
    for (const w of stored.warnings) warnOnce(w);
    if (!stored.replaced || JSON.stringify(stored.replacing) !== JSON.stringify(preview.replacing)) return unreadable;
    if (deepEqualJson(stored.entry, preview.entry)) return null;
    return describeEntryDiff(stored.entry, preview.entry).map(displaySafe);
  } catch {
    return unreadable;
  }
}

/** Diff lines under a common indent, built outside the template literals that
 *  print them. */
function indentLines(lines: readonly string[], indent: string): string {
  return lines.map((l) => `${indent}${l}`).join("\n");
}

/** Every answer to the bundles.json overwrite question, or the answer that
 *  stopped the asking. */
type CollisionAnswers = Map<ImportCandidate, "overwrite" | "skip"> | "abort" | "cancelled";

/**
 * Ask about each entry this import would change, in plan order, before
 * anything is written. install's promptCollision, once per entry: the same
 * three answers and the same `(default: skip)`, with EOF read as that default
 * and Ctrl+C as a cancel, both through questionOrEmpty. [a]bort or Ctrl+C stops
 * the asking there.
 *
 * Each answer is the line that arrives while its question is waiting. A line
 * that arrives while none is -- typed ahead of the second question, say -- is
 * not kept for the next one: readline emits it with no question to take it,
 * and that question then waits for a fresh line, or takes the default at EOF.
 */
async function askBundleCollisions(
  changing: readonly ImportCandidate[],
  bundlesFile: string,
  io: ImportCommandOptions["io"],
  promptAnswer: string | undefined,
): Promise<CollisionAnswers> {
  // The test seam, read the way a typed line would be: same trim, same
  // first-letter dispatch, same answer for every entry. No readline is opened,
  // so a test that sets it can never block on a stdin nothing writes to.
  if (promptAnswer !== undefined) {
    const answer = promptAnswer.trim().toLowerCase();
    if (answer.startsWith("a")) return "abort";
    const answers = new Map<ImportCandidate, "overwrite" | "skip">();
    for (const c of changing) answers.set(c, answer.startsWith("o") ? "overwrite" : "skip");
    return answers;
  }
  const rl = createInterface({
    input: io?.stdin ?? process.stdin,
    output: io?.stdout ?? process.stdout,
    terminal: io?.terminal,
  });
  const answers = new Map<ImportCandidate, "overwrite" | "skip">();
  try {
    for (const c of changing) {
      const diff = indentLines(c.changes ?? [], "    ");
      const raw = await questionOrEmpty(
        rl,
        `${bundlesFile} already has an entry "${displaySafe(c.plannedNamespace)}" that differs from the one importing ${displayArg(c.key)} would write:\n` +
          `${diff}\n` +
          "  [o]verwrite, [s]kip, or [a]bort? (default: skip) ",
      );
      if (raw === QUESTION_CANCELLED) return "cancelled";
      const answer = raw.trim().toLowerCase();
      if (answer.startsWith("a")) return "abort";
      answers.set(c, answer.startsWith("o") ? "overwrite" : "skip");
    }
    return answers;
  } finally {
    rl.close();
  }
}

/** A config file plus the path inside it that holds the server entries -- as a
 *  `ConfigSite`, so its SYNTAX is the one the target row and the scope
 *  resolved and is never restated here. A client with more than one scope has
 *  more than one of these. */
type ContainerRef = ConfigSite;

function describeContainer(ref: ContainerRef): string {
  return `${displaySafe(ref.resolved.absolute)} (${ref.resolved.containerPath.join(".")})`;
}

/** Is yaw-mcp itself wired into this container -- under its own entry key, a
 *  pre-rename one, or any other key whose entry launches it (a broker added
 *  by hand as `yaw`)? Asked of the VIEW rather than of a parsed object, so
 *  the answer comes from the site's own adapter and the legacy list has one
 *  reader.
 *
 *  The by-launch half is the rule runImport skips self entries with
 *  (launchesBroker), so an entry that is skipped as "yaw-mcp's own" is meant
 *  to count as the wiring that makes --remove-originals safe. Nothing
 *  enforces that the two agree: runImport applies launchesBroker to the
 *  row's forImport entry, while otherBrokerKeys normalises each entry with
 *  the view's own transform, and readContainer and the drive-case fold build
 *  their views with none. Every shipped row's raw entry already carries the
 *  command and args, so the answers match today; a row where they did not
 *  would read as not wired here, which refuses the removal -- the safe
 *  direction. A `try` trial key never counts -- a false "wired" is the destructive
 *  direction, and a trial entry is removed again when the trial ends. */
function isWiredIn(view: ClientConfigView): boolean {
  if (view.entry() !== undefined || view.legacyKey() !== null) return true;
  return view.otherBrokerKeys().some((key) => !key.startsWith(TRIAL_ENTRY_PREFIX));
}

/** What one searched container turned out to be. Only `container` can hold a
 *  yaw-mcp entry; the other two differ in what `yaw-mcp install` would do
 *  with the file, which is what the refusal's advice depends on.
 *
 *  - `none`: nothing install objects to -- the file is absent or empty, the
 *    container key is absent, or it holds a shape install replaces with `{}`
 *    itself (null, a scalar, an empty array -- the core reports that as a
 *    `blocked` read with `reparable` true). "Run install first" is true for
 *    these.
 *  - `refused`: a file install will NOT write -- unreadable, not JSON, a root
 *    that is not an object, or a container key holding a non-empty array. A
 *    bare `yaw-mcp install <client>` exits 1 on it, so the advice has to name
 *    the by-hand step first. `clause` says what is wrong; `installSays` and
 *    `fix` say what install does and what gets past it, in install's words.
 *
 *  `wired` answers the ONE question the caller asks of a `container`: is
 *  yaw-mcp itself in it. The container object is deliberately not carried out
 *  of here any more -- nothing outside the core needs to hold one. */
type ContainerRead =
  | { state: "container"; wired: boolean }
  | { state: "none" }
  | { state: "refused"; clause: string; installSays: string; fix: (then: string) => string };

/** Read the server container at one path, telling apart the states install
 *  treats differently (see ContainerRead). The checks follow install's own
 *  read in runInstall, in its order, so the two do not disagree about which
 *  file install refuses: that disagreement was the bug -- an unparseable file
 *  answered "no yaw-mcp entry ... run `yaw-mcp install` first", and install
 *  then exited 1 on it.
 *
 *  Anything but `container` counts as NOT holding a yaw-mcp entry, and the two
 *  errors are not symmetric: a false "wired" removes originals the client can
 *  no longer reach, while a false "not wired" only refuses a removal that
 *  would have been safe. */
async function readContainer(ref: ContainerRef): Promise<ContainerRead> {
  const where = displaySafe(ref.resolved.absolute);
  // Read the CANONICAL address first: every state install treats differently
  // is a fact about the file or about the canonical container, in install's
  // own order, and only the "is yaw-mcp wired in" question folds across the
  // drive-case siblings (below).
  const view = await readClientConfigFile(ref);
  const read = view.read;
  // Absent (no file, or an empty one): install creates or fills it, so "run
  // install" works. The core reads an empty or whitespace-only file as absent
  // for exactly the reason install writes one as if it were absent.
  if (read.kind === "absent") return { state: "none" };
  if (read.kind === "unreadable") {
    // install's describeUnreadableConfig wording, so the two name one fault
    // the same way.
    if (read.code === "EISDIR") {
      return {
        state: "refused",
        clause: `${where} is a directory, not a file`,
        installSays: `cannot read ${where}`,
        fix: (then) => `move or remove it, then ${then}`,
      };
    }
    return {
      state: "refused",
      clause: `${where} could not be read (${displaySafe(read.message)})`,
      installSays: `cannot read ${where}`,
      fix: (then) => `check the file and its permissions, then ${then}`,
    };
  }
  // `read.syntax` and `view.adapter.syntax` are the adapter's own name for the
  // file's language. A JSON-family client says "JSON", byte-identical to the
  // literals these clauses replaced; Codex CLI's config.toml (its row declares
  // `forImport`, so import reads it) says "TOML", and so does the remedy.
  if (read.kind === "malformed") {
    return {
      state: "refused",
      clause:
        read.reason === "root" ? `${where} is not a ${read.syntax} object` : `${where} is not valid ${read.syntax}`,
      installSays: `refuses to overwrite ${where}`,
      fix: (then: string) => unparseableConfigFix(then, read.syntax),
    };
  }
  if (read.kind === "blocked") {
    if (!read.reparable) {
      const keyPath = `"${read.path.join(".")}" in ${where}`;
      const syntax = view.adapter.syntax;
      return {
        state: "refused",
        clause: `${keyPath} is ${read.shape}, not ${containerNounFor(syntax)}`,
        installSays: `refuses to overwrite ${keyPath}`,
        fix: (then: string) => blockedContainerFix(then, syntax),
      };
    }
    return { state: "none" };
  }
  if (read.kind === "unspliceable") {
    const keyPath = `the "${read.key}" entry in ${where}`;
    return {
      state: "refused",
      clause: `${keyPath} is ${read.reason}`,
      installSays: `refuses to edit ${keyPath}`,
      fix: (then) => `rewrite that entry by hand, then ${then}`,
    };
  }
  // Parses for US, not for its client: a strict-JSON site carrying a comment
  // or a trailing comma, which that client reads with JSON.parse and so loads
  // NO server from -- including any yaw-mcp entry sitting in it.
  //
  // REFUSED rather than `container`, and this is the asymmetry the doc above
  // is about. A yaw-mcp entry in such a file is NOT wiring: the client cannot
  // see it. Answering "wired" here let `--remove-originals` delete servers out
  // of a config that WAS loading them (~/.claude.json) on the strength of a
  // broker the client never loads, leaving it able to reach neither -- the
  // false-"wired" half, which is the destructive one. Placed after `blocked`
  // to match install's own order: applyClientConfigEdits raises the blocked
  // refusal before the unloadable gate, so on a file that is both, the blocked
  // clause is the one the user actually hits.
  const unloadable = view.unloadable();
  if (unloadable !== null) {
    return {
      state: "refused",
      clause: `${where} ${unloadableConfigProblem(unloadable)}`,
      installSays: `refuses to write into ${where}`,
      fix: unloadableConfigFix,
    };
  }
  // The only question this function is asked is "is yaw-mcp already wired in
  // for this project", and an entry an older version wrote under the other
  // drive-letter case answers it yes -- so the wiring question, and only it,
  // folds across the siblings. The view picks the first candidate carrying our
  // wiring and otherwise the first that exists, so a bare canonical container
  // still reads as "present, nothing wired".
  const folded = classifyClientConfig(view.raw, ref, { containerPaths: driveCaseVariants(ref, view.raw) });
  const at = folded.read;
  // A container that is not present at all is "none": there is nothing there
  // for install to object to, and nothing for a yaw-mcp entry to be in.
  if (at.kind !== "ok" || !at.containerPresent) return { state: "none" };
  return { state: "container", wired: isWiredIn(folded) };
}

/** The container addresses one site's drive-letter-case siblings occupy, in
 *  priority order (canonical first).
 *
 *  The RULE lives in install-targets.ts, which owns the `projects[...]`
 *  question; the candidate keys come from the file's own container through the
 *  core, so nothing here parses a client config to find them. `raw` is the
 *  bytes when the caller already holds them, and null when it does not -- a
 *  null yields the canonical path alone, which is the same degradation
 *  `claudeCodeContainerPathVariants` documents for a key lister that answers
 *  nothing -- so a caller with no bytes reads where writes go. */
function driveCaseVariants(site: ConfigSite, raw: string | null): string[][] {
  return claudeCodeContainerPathVariants(site.resolved.containerPath, (prefix) => containerKeysAt(raw, site, prefix));
}

export function parseImportArgs(
  argv: string[],
): { ok: true; options: ImportCommandOptions } | { ok: false; error: string; help?: boolean } {
  if (argv.length === 0) return { ok: false, error: IMPORT_USAGE };
  const opts: ImportCommandOptions = {};
  const positional: string[] = [];
  let yes = false;
  let noVault = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string | undefined => argv[++i];
    switch (a) {
      case "--scope": {
        const v = next();
        if (!v || !["user", "project", "local"].includes(v)) {
          return { ok: false, error: `yaw-mcp import: --scope requires user|project|local\n${IMPORT_USAGE}` };
        }
        opts.scope = v as InstallScope;
        break;
      }
      case "--project-dir": {
        const v = next();
        if (!v || v.startsWith("-")) {
          return { ok: false, error: `yaw-mcp import: --project-dir requires a value\n${IMPORT_USAGE}` };
        }
        opts.projectDir = v;
        break;
      }
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--remove-originals":
        opts.removeOriginals = true;
        break;
      case "--keep-originals":
        opts.keepOriginals = true;
        break;
      // install's word for the same answer: replace a differing entry without
      // asking. Unrelated to the two flags above, which answer the question
      // about the CLIENT config.
      case "--force":
        opts.force = true;
        break;
      case "--all":
        opts.all = true;
        break;
      // The vault offer's two up-front answers. --yes answers THAT question
      // only: the overwrite question keeps --force and the originals question
      // keeps its own pair, so one flag never consents to three things.
      case "--yes":
        yes = true;
        break;
      case "--no-vault":
        noVault = true;
        break;
      case "-h":
      case "--help":
        return { ok: false, error: IMPORT_USAGE, help: true };
      default:
        if (a.startsWith("-")) return { ok: false, error: `yaw-mcp import: unknown flag "${a}"\n${IMPORT_USAGE}` };
        positional.push(a);
    }
  }
  // Opposite answers to one question. Picking a winner silently is exactly the
  // class of thing this command must not do to a file the user did not ask it
  // to touch.
  if (opts.removeOriginals && opts.keepOriginals) {
    return {
      ok: false,
      error: `yaw-mcp import: --remove-originals and --keep-originals are opposites -- pass one.\n${IMPORT_USAGE}`,
    };
  }
  if (yes && noVault) {
    return {
      ok: false,
      error: `yaw-mcp import: --yes and --no-vault are opposites -- pass one.\n${IMPORT_USAGE}`,
    };
  }
  if (yes) opts.vault = "yes";
  if (noVault) opts.vault = "no";
  if (opts.all) {
    // --all names its own clients and reads each at its user scope, so each of
    // these would be accepted and dropped -- the class install refuses for
    // `--all --scope`.
    if (positional.length > 0) {
      return { ok: false, error: `yaw-mcp import: --all does not take a client argument.\n${IMPORT_USAGE}` };
    }
    if (opts.scope !== undefined) {
      return {
        ok: false,
        error: `yaw-mcp import: --all reads every detected client at its user scope and cannot honor --scope. Import the client you want at a specific scope individually.\n${IMPORT_USAGE}`,
      };
    }
    if (opts.projectDir !== undefined) {
      return {
        ok: false,
        error: `yaw-mcp import: --all reads every detected client at its user scope, so --project-dir would be dropped. Import a workspace file directly: \`yaw-mcp import <client> --scope project --project-dir <path>\`.\n${IMPORT_USAGE}`,
      };
    }
    return { ok: true, options: opts };
  }
  if (positional.length !== 1) {
    return { ok: false, error: `yaw-mcp import: expected exactly one client.\n${IMPORT_USAGE}` };
  }
  // Resolved HERE rather than left to resolveInstallSite: that helper answers
  // an unknown client by printing install's own multi-KB usage, which is not
  // the text an `import` typo should produce. Same resolver as install's, so
  // import takes exactly the names install does, aliases included.
  const resolved = resolveClientArg("import", positional[0]);
  if (!resolved) {
    return {
      ok: false,
      error: `yaw-mcp import: unknown client "${positional[0]}". Choose: ${clientChoices("import").join(", ")}`,
    };
  }
  opts.clientId = resolved.clientId;
  // An alias's scope is a DEFAULT: an explicit --scope beside it still wins.
  if (resolved.scope !== undefined && opts.scope === undefined) opts.scope = resolved.scope;
  return { ok: true, options: opts };
}

/** One candidate that actually reached bundles.json. */
interface ImportedEntry {
  candidate: ImportCandidate;
  /** The namespace the entry LANDED under -- taken from the entry as written,
   *  never from the derived one: a name-fallback merge keeps the stored
   *  namespace, and this is the identity the removal decision hangs on. */
  landed: string;
}

/** What runImport resolved its client and scope to -- resolveInstallSite's
 *  answer, once it has one. */
type ImportSite = NonNullable<ReturnType<typeof resolveInstallSite>>;

/** Where the search for yaw-mcp's own entry looked, and what it found. The
 *  real run decides from it whether the originals may go -- and searches again
 *  from the file re-read just before the removal, which is the answer that
 *  lets them -- and a dry run with --remove-originals previews that same
 *  decision from it. */
interface BrokerSearch {
  /** Every container searched, the imported one FIRST. */
  searched: ContainerRef[];
  /** The first searched container holding a yaw-mcp entry, or null when none
   *  does -- and then the originals are never removed. */
  wiredIn: ContainerRef | null;
  /** The searched containers `yaw-mcp install` refuses, each with its words. */
  refused: Map<ContainerRef, Extract<ContainerRead, { state: "refused" }>>;
  /** The container a bare `yaw-mcp install <client>` writes -- the step the
   *  refusal names -- or null when no user-scope path resolved. */
  installRef: ContainerRef | null;
}

/**
 * Find the yaw-mcp entry the imported servers would be reached through once
 * their originals are gone. Reads files; never writes one.
 *
 * A client with more than one scope reads more than one container -- Claude
 * Code's user-scope `mcpServers` and its local-scope `projects[<dir>].mcpServers`
 * are both inside ~/.claude.json -- so searching only the container the
 * servers came from reported "no yaw-mcp entry" at a non-user scope while one
 * sat in the same file, and the remedy it printed (`yaw-mcp install <client>`,
 * which writes the USER scope) fixed nothing the message was about.
 *
 * `sourceRef` is the imported container and `source` the view of it the caller
 * already holds. It is searched FIRST, from that view, so the single-scope
 * clients read no extra files at all.
 */
async function searchForBroker(
  site: ImportSite,
  sourceRef: ContainerRef,
  source: ClientConfigView,
  opts: ImportCommandOptions,
  home: string,
  appData: string,
): Promise<BrokerSearch> {
  const { target } = site;
  const searched: ContainerRef[] = [sourceRef];
  // The container a bare `yaw-mcp install <client>` writes -- the step the
  // refusal names. Every client has a user scope and resolveInstallSite
  // defaults to it, so it is the user-scope ref.
  let installRef: ContainerRef | null = site.scope === "user" ? searched[0] : null;
  for (const spec of target.scopes) {
    if (spec.scope === site.scope) continue;
    try {
      // SITES, so each searched container carries the syntax its own row and
      // scope resolved -- the read below never restates a format. A row that
      // fans one scope out to several files contributes all of them, which is
      // where the entry could be.
      const others = resolveInstallSites({
        clientId: target.clientId,
        scope: spec.scope,
        os: site.os,
        home,
        // The %APPDATA% runImport chose once, for the target scope too.
        appData,
        // Same env the target scope resolved with, so an env-redirected client
        // is searched at its REAL other-scope path rather than the default one.
        clientEnv: opts.clientEnv,
        // The project the user is standing in -- the same resolution
        // resolveInstallSite would have made had that scope been the target.
        projectDir: spec.requiresProjectDir
          ? (site.projectDir ?? resolvePath(opts.cwd ?? process.cwd(), "."))
          : undefined,
        claudeConfigDir: opts.claudeConfigDir,
      });
      for (const other of others) {
        const already = searched.find(
          (r) =>
            r.resolved.absolute === other.resolved.absolute &&
            r.resolved.containerPath.join(".") === other.resolved.containerPath.join("."),
        );
        const ref = already ?? other;
        if (!already) searched.push(ref);
        if (spec.scope === "user" && installRef === null) installRef = ref;
      }
    } catch {
      // A scope this machine cannot resolve a path for is one the client is
      // not reading either, so it is simply not searched.
    }
  }
  let wiredIn: ContainerRef | null = null;
  const refused = new Map<ContainerRef, Extract<ContainerRead, { state: "refused" }>>();
  for (let i = 0; i < searched.length; i++) {
    // The imported container is FIRST and is the VIEW already in hand, so the
    // single-scope clients read no extra files at all.
    const read: ContainerRead =
      i === 0 ? { state: "container", wired: isSourceWired(source, searched[0]) } : await readContainer(searched[i]);
    if (read.state === "container" && read.wired) {
      wiredIn = searched[i];
      break;
    }
    if (read.state === "refused") refused.set(searched[i], read);
  }
  return { searched, wiredIn, refused, installRef };
}

/** Does the imported container -- `view`, read at `ref` -- hold a yaw-mcp
 *  entry? The question folds across the drive-letter-case siblings exactly as
 *  readContainer's does for every other container: `view` is the ONE sibling
 *  the servers were read from, and a broker entry an older version wrote under
 *  the other case of that same project wires the client just as much. Asked
 *  of the plan's view by searchForBroker, and again of the file as it is NOW
 *  just before the originals come out of it. */
function isSourceWired(view: ClientConfigView, ref: ContainerRef): boolean {
  return (
    isWiredIn(view) ||
    isWiredIn(classifyClientConfig(view.raw, ref, { containerPaths: driveCaseVariants(ref, view.raw) }))
  );
}

/**
 * Why the originals stay when no searched container holds a yaw-mcp entry,
 * and what to run -- everything after the lead, so the real run ("Not
 * removing the originals: ...") and the dry run ("Would not remove the
 * originals: ...") give one reason in one wording.
 *
 * The one case where removing is never right: with no yaw-mcp entry in the
 * client config, dropping the originals leaves the client unable to reach ANY
 * of them, and the import would read as a success while taking every server
 * offline. The containers are NAMED rather than the claim being made about the
 * client as a whole: "it has no entry" was a statement about one container,
 * made as though it covered every file the client reads.
 *
 * A container install refuses is named for what it is, not as "no entry". When
 * it is the one `yaw-mcp install <client>` writes, "run install first" sent the
 * user to a command that exits 1 on it, so the advice leads with install's own
 * by-hand step instead. One clause per distinct fault: Claude Code's user and
 * local scopes share ~/.claude.json, and an unparseable one would otherwise be
 * reported twice.
 */
function removalRefusal(search: BrokerSearch, target: ImportSite["target"]): string {
  const { searched, refused, installRef } = search;
  const noEntry = searched.filter((r) => !refused.has(r));
  const clauses = [`no yaw-mcp entry in ${noEntry.map(describeContainer).join(" or ")}`];
  for (const r of refused.values()) if (!clauses.includes(r.clause)) clauses.push(r.clause);
  const installCmd = `yaw-mcp install ${target.clientId}`;
  const blocking = installRef ? refused.get(installRef) : undefined;
  const next = blocking
    ? `\`${installCmd}\` ${blocking.installSays}; ${blocking.fix(`run \`${installCmd}\` and re-run this with --remove-originals`)}.`
    : `Run \`${installCmd}\` first, then re-run this with --remove-originals.`;
  return `${clauses.join(", and ")}, so ${target.label} would be left with no way to reach them. ${next}`;
}

/** What peeling the imported keys out of a client config's text produced. */
interface OriginalsSplice {
  /** The text a write would persist. */
  next: string;
  /** The keys that actually came out, in the order they were asked for. */
  removed: string[];
  /** The keys the splicer refused, each rendered as `key (why)`. */
  unremovable: string[];
}

/**
 * Peel `keys` out of the client config's bytes through the core's write
 * facade, one key at a time, exactly as `uninstall` and `try-cleanup` do. A
 * parse-and-reserialize would take the user's comments -- and, in
 * ~/.claude.json, the rest of their Claude Code state -- with it, and going
 * through the facade is what VERIFIES each removal (nothing but that key
 * moved, no neighbour changed, the file still reads back) before there are
 * bytes to persist.
 *
 * ONE CALL PER KEY, each classified against the text the last one produced,
 * rather than one call carrying every removal: a key the splicer refuses (an
 * empty-string key is the shape that reaches it) must not abort the removal
 * for every other imported server, which is what a single edit list would do.
 * That was the bug -- one loop-wide catch, under a message that named no key
 * at all.
 *
 * Pure: it writes nothing and returns the text for the caller to persist. That
 * is what lets a dry run name exactly the keys the real run would take out,
 * rather than the keys it asked for.
 */
function spliceOutOriginals(
  raw: string,
  site: ConfigSite,
  keys: readonly string[],
  transform: EntryTransform | undefined,
): OriginalsSplice {
  let next = raw;
  const removed: string[] = [];
  const unremovable: string[] = [];
  for (const key of keys) {
    try {
      const at = classifyClientConfig(next, site, { transform });
      const edits: ClientConfigEdit[] = [{ op: "remove", key }];
      const after = applyClientConfigEdits(at, edits, site);
      if (after !== next) removed.push(key);
      next = after;
    } catch (e) {
      unremovable.push(`${displayArg(key)} (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return { next, removed, unremovable };
}

/** The line naming the keys a removal cannot take out. `outcome` is the real
 *  run's "could not be removed" or the dry run's "would not be removed"; the
 *  rest is one sentence, so the two cannot drift apart. */
function unremovableNote(outcome: string, file: string, unremovable: string[], label: string): string {
  const one = unremovable.length === 1;
  return `yaw-mcp import: ${outcome} from ${file}: ${unremovable.join("; ")}. Remove ${one ? "that entry" : "those entries"} by hand; ${label} would otherwise keep launching ${one ? "it" : "them"} alongside yaw-mcp.`;
}

/** One client config, read for import: where it is, the container the
 *  servers came out of, and every server in it sorted into "a candidate" or
 *  one of the skip lists. What `yaw-mcp import <client>` reads once and
 *  `import --all` reads once per detected client. */
interface ImportSource {
  site: ImportSite;
  /** The one site the file was read at (`site.sites[0]`). */
  targetSite: ConfigSite;
  /** The whole FILE as read for the plan. */
  view: ClientConfigView;
  /** The server CONTAINER the candidates came out of. */
  source: ClientConfigView;
  /** The container address actually read -- a drive-case sibling included. */
  sourcePath: string[];
  candidates: ImportCandidate[];
  skippedSelf: string[];
  unusable: string[];
  /** Servers refused over a `${...}` this importer cannot resolve, already
   *  rendered as "  <key>: <spans>" lines. */
  unresolvable: string[];
  /** Where the spans of those servers sit, which picks the hand-add hints. */
  unresolvedSites: Set<UnresolvedSite>;
  /** Servers the target's `forImport` hook says cannot be imported at all
   *  (`ImportView.skipReason`), already rendered as "  <key>: <reason>"
   *  lines. */
  notImportable: string[];
}

/** What reading one client config came to. Nothing is printed here: the two
 *  non-`ok` outcomes carry the line their caller prints -- `failed` on stderr
 *  (exit 1), `nothing` on stdout (exit 0). */
type CollectedSource =
  | { kind: "failed"; message: string }
  | { kind: "nothing"; message: string }
  | { kind: "ok"; source: ImportSource };

/** Read the client config `site` names and sort its servers. Reads one file;
 *  writes nothing and prints nothing. */
async function collectImportSource(site: ImportSite, home: string): Promise<CollectedSource> {
  const { target, resolved } = site;

  // The source file is read THROUGH THE CORE: one reader for every syntax,
  // the strictness the site declared, and the entries handed back by the
  // site's own adapter rather than by a walk here.
  const targetSite = site.sites[0];
  const view = await readClientConfigFile(targetSite, { transform: target.entry });
  const read = view.read;
  if (read.kind === "unreadable") {
    return {
      kind: "failed",
      message: `yaw-mcp import: cannot read ${displaySafe(resolved.absolute)}: ${read.message}`,
    };
  }
  if (read.kind === "absent") {
    // `raw` is null for a file that is not there and the empty string for one
    // that is there and holds nothing -- which the core reads as absent for
    // the same reason install writes an empty file as if it were absent. Both
    // mean "no servers to import", and each says which it is: the previous
    // wording told a user with an empty config that it was invalid JSON.
    //
    // Exit 0, on stdout, like the two "Nothing to import" answers below: a
    // client with no config file is the same expected state as one whose file
    // holds no server container, and exiting 1 for it failed a setup script
    // that imports from every client on the first one the user does not have.
    return {
      kind: "nothing",
      message:
        view.raw === null
          ? `\nNothing to import: ${displaySafe(resolved.absolute)} does not exist -- ${target.label} has no MCP servers configured at this scope.`
          : `\nNothing to import: ${displaySafe(resolved.absolute)} is empty -- ${target.label} has no MCP servers configured at this scope.`,
    };
  }
  // `read.syntax` is the adapter's own name for the file's language: "JSON"
  // for every JSON-family client, where both lines are byte-identical to the
  // literals they replaced, and "TOML" for Codex CLI's config.toml, which
  // import reads through its forImport row (target-codex-cli.ts) -- so a
  // config.toml that does not parse is reported as TOML here, as in
  // readContainer above.
  if (read.kind === "malformed") {
    return {
      kind: "failed",
      message:
        read.reason === "root"
          ? `yaw-mcp import: ${displaySafe(resolved.absolute)} is not a ${read.syntax} object.`
          : `yaw-mcp import: ${displaySafe(resolved.absolute)} is not valid ${read.syntax} (${read.detail}).`,
    };
  }

  // The client's OWN container -- `mcpServers` for most clients, `servers` for
  // VS Code, `context_servers` for Zed, and `projects[<absDir>].mcpServers`
  // for Claude Code at local scope. It comes off the site the resolver
  // produced, which is what keeps this command from assuming a single
  // spelling; pasting a Claude Code shape into a VS Code file fails silently,
  // which is the bug the table records.
  //
  // EVERY projects[] read resolves its path through the one helper -- see
  // driveCaseVariants. The canonical key comes first; a drive-letter-case
  // sibling of the same project is read too, because an older version wrote the
  // servers there and "Nothing to import" over a file full of them is the same
  // blindness `uninstall` had. `sourcePath` carries the key that was actually
  // read all the way down to the removal below: reading a sibling and then
  // deleting from the canonical key would leave every imported server wired.
  //
  // A `blocked` or `unspliceable` read reaches here and finds no container at
  // any candidate, which lands on the "nothing to import" line below -- the
  // same place the walk this replaces left it.
  let source: ClientConfigView | null = null;
  let sourcePath: string[] = [...resolved.containerPath];
  for (const variantPath of driveCaseVariants(targetSite, view.raw)) {
    const at = classifyClientConfig(view.raw, siteAt(targetSite, variantPath), { transform: target.entry });
    if (at.read.kind !== "ok" || !at.read.containerPresent) continue;
    // The first NON-EMPTY container wins; an empty one is only a fallback, so
    // an empty canonical container still produces the "nothing to import"
    // message about the key the user asked about.
    if (source === null || at.count() > 0) {
      source = at;
      sourcePath = variantPath;
    }
    if (at.count() > 0) break;
  }
  if (source === null) {
    return {
      kind: "nothing",
      message: `\nNothing to import: no "${resolved.containerPath.join(".")}" object in ${displaySafe(resolved.absolute)}.`,
    };
  }

  // A row that declares `hooks.importVariables` has its `${...}` spans
  // interpreted here -- see toEntry and clientVarsFor. The row says by NAME
  // which rules apply, never this command by testing a client id:
  // "vscode-inputs" (every span is a VS Code variable, and the file being
  // read declares its `inputs`), "cline-env" (`${env:NAME}`), "posix-env"
  // (Claude Code's `${VAR}` / `${VAR:-default}`) and "cursor-env" (Cursor's
  // config interpolation). In each the client expands the variable itself and
  // there is no value to substitute from here, so a server carrying one is
  // refused by name. Every other client's entries are carried across
  // uninterpreted, and a `${...}` in one is named in a warning
  // (verbatimSpanNote) rather than judged.
  const importVariables = target.hooks?.importVariables;
  const vars = clientVarsFor(importVariables, site.projectDir, home);
  const inputs = importVariables === "vscode-inputs" ? readVsCodeInputs(view.raw ?? "") : new Map<string, string>();

  const candidates: ImportCandidate[] = [];
  const skippedSelf: string[] = [];
  const unusable: string[] = [];
  /** Servers refused over a `${...}` this importer cannot resolve, already
   *  rendered as "  <key>: <spans>" lines. */
  const unresolvable: string[] = [];
  /** Where the spans of those servers sit, which picks the hand-add hints. */
  const unresolvedSites = new Set<UnresolvedSite>();
  /** Servers the target's `forImport` hook says cannot be imported at all
   *  (`ImportView.skipReason`), already rendered as "  <key>: <reason>"
   *  lines. */
  const notImportable: string[] = [];
  for (const { key, value } of source.entries()) {
    if (isSelfEntry(key)) {
      skippedSelf.push(key);
      continue;
    }
    // A value that is not an object is not a server at all (a hand-edit
    // artifact), and `importViewOf` takes a record -- so that shape is refused
    // here rather than inside it, on the same terms `toEntry` already refused
    // it.
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      unusable.push(key);
      continue;
    }
    // THE TARGET's own view of its own entry. With no `forImport` hook this is
    // the entry as the row's `normalize` says every consumer should see it,
    // which is what makes a client that stores our launch under a nested
    // transport key (Cline) import as a launchable server rather than as an
    // opaque object with no command in it.
    //
    // The view's other three fields arrive only from a `forImport` hook (Codex
    // CLI's row declares one, target-codex-cli.ts), and each is acted on here:
    // a `skipReason` skips the server by name with the client's own reason,
    // `disabled` writes it `"isActive": false`, and every `discardedKeys`
    // entry is named beside the env/headers notes.
    const importView = importViewOf(value as Record<string, unknown>, target.entry);
    if (importView.skipReason !== undefined) {
      notImportable.push(`  ${displayArg(key)}: ${displaySafe(importView.skipReason)}`);
      continue;
    }
    // yaw-mcp under a key that is not one of its own: asked of the entry as
    // the row normalises it, so a client that nests the launch still answers.
    if (launchesBroker(importView.entry)) {
      skippedSelf.push(key);
      continue;
    }
    const built = toEntry(key, importView.entry, vars);
    if (!built) {
      unusable.push(key);
      continue;
    }
    if (built.unresolved.length > 0) {
      unresolvable.push(`  ${displayArg(key)}: ${describeUnresolved(built.unresolved, inputs)}`);
      for (const s of built.unresolvedIn) unresolvedSites.add(s);
      continue;
    }
    const inactive = importView.disabled === true;
    if (inactive) built.entry.isActive = false;
    candidates.push({
      key,
      namespace: built.entry.namespace as string,
      entry: built.entry,
      credentialKeys: built.credentialKeys,
      discarded: [
        ...built.discarded,
        ...discardedKeyNotes(key, importView.discardedKeys, target.label),
        ...(built.verbatim.length > 0 ? [verbatimSpanNote(key, built.verbatim, target.label)] : []),
      ],
      inactive,
      plannedNamespace: built.entry.namespace as string,
    });
  }
  return {
    kind: "ok",
    source: {
      site,
      targetSite,
      view,
      source,
      sourcePath,
      candidates,
      skippedSelf,
      unusable,
      unresolvable,
      unresolvedSites,
      notImportable,
    },
  };
}

/** Everything one source skipped, on stderr, in one place -- so a run whose
 *  candidate list came out empty still says why. */
function reportImportSkips(src: ImportSource, printErr: (s: string) => void): void {
  const { unusable, notImportable, unresolvable, unresolvedSites } = src;
  const { target } = src.site;
  if (unusable.length > 0) {
    printErr(`Skipped (no command or url to launch): ${unusable.map(displayArg).join(", ")}`);
  }
  if (notImportable.length > 0) {
    printErr(`Skipped (${target.label} says these cannot be imported):\n${notImportable.join("\n")}`);
  }
  if (unresolvable.length > 0) {
    printErr(
      `Skipped (${target.label} expands these variables itself and yaw-mcp does not, so the entry would launch with the literal text):\n${unresolvable.join("\n")}\n${unresolvedHint(unresolvedSites)}`,
    );
  }
}

/**
 * Preview each candidate's write against bundles.json as it is on disk, and
 * record on the candidate what the plan needs: the namespace the file will
 * hold, the launch it would replace, and what it would change. Returns the
 * candidates whose write could not be previewed.
 *
 * ONE THING IS DECIDED HERE rather than reported: a stored value that is a
 * vault reference is KEPT. Once a credential has been moved into the vault,
 * bundles.json holds `${secret:NAME}` while the client config still holds the
 * plain value (the originals stay unless the user removes them) -- so a second
 * import of the same client would otherwise plan to write the plain value
 * back over the reference, and ask about it. The client's copy winning is the
 * rule for everything else; for this one field it would undo the move. The
 * kept keys are recorded on the candidate (`keptRefs`) and named in the plan.
 */
async function previewCandidates(
  candidates: readonly ImportCandidate[],
  home: string,
  warnOnce: (w: string) => void,
): Promise<Set<ImportCandidate>> {
  const unpreviewed = new Set<ImportCandidate>();
  for (const c of candidates) {
    try {
      let preview = await previewUpsertUserBundle(c.entry, { home });
      if (
        preview.replaced &&
        preview.namespace !== undefined &&
        (await keepStoredSecretRefs(c, preview.namespace, home))
      ) {
        preview = await previewUpsertUserBundle(c.entry, { home });
      }
      for (const w of preview.warnings) warnOnce(w);
      c.plannedNamespace = preview.namespace ?? c.namespace;
      c.replacing = preview.replaced ? preview.replacing : undefined;
      // Never throws, so a failed comparison cannot land this candidate in
      // `unpreviewed` below.
      if (preview.replaced) c.changes = (await storedEntryChanges(preview, home, warnOnce)) ?? undefined;
    } catch (e) {
      // A bundles.json that is present but unparseable. The write below throws
      // the same error and reports it per candidate; the plan just falls back
      // to the derived namespace rather than aborting a run that has not
      // touched anything yet.
      unpreviewed.add(c);
      warnOnce(`could not preview the write against bundles.json: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return unpreviewed;
}

/** Where the stored entry under `namespace` holds a `${secret:...}` reference
 *  and the candidate holds a plain value for the same env key or header, put
 *  the stored reference into the candidate. True when anything was kept. */
async function keepStoredSecretRefs(c: ImportCandidate, namespace: string, home: string): Promise<boolean> {
  const stored = (await previewUpsertUserBundle({ namespace }, { home })).entry as Record<string, unknown>;
  const kept: string[] = [];
  for (const field of ["env", "headers"] as const) {
    const mine = (c.entry as Record<string, unknown>)[field];
    const theirs = stored[field];
    if (!mine || typeof mine !== "object" || !theirs || typeof theirs !== "object") continue;
    for (const [k, v] of Object.entries(mine as Record<string, unknown>)) {
      const storedValue = (theirs as Record<string, unknown>)[k];
      if (typeof storedValue !== "string" || !storedValue.includes("${secret:")) continue;
      if (typeof v !== "string" || v.includes("${")) continue;
      (mine as Record<string, string>)[k] = storedValue;
      kept.push(`${field}.${k}`);
    }
  }
  if (kept.length > 0) c.keptRefs = kept;
  return kept.length > 0;
}

/** One server's lines in the "Servers to import" plan. `suffix` rides the
 *  first line -- `import --all` names the client each server came from. */
function printCandidatePlan(c: ImportCandidate, clientLabel: string, print: (s?: string) => void, suffix = ""): void {
  print(`  ${displayArg(c.key)} -> ${c.plannedNamespace}${suffix}`);
  print(`    ${renderLaunch(c.entry)}`);
  if (c.inactive) {
    print(
      `    inactive: ${clientLabel} has it switched off, so it lands "isActive": false and does not load -- \`yaw-mcp enable ${c.plannedNamespace}\` turns it on`,
    );
  }
  // Key NAMES only. A client config is where the credentials are, and this
  // transcript goes on a terminal and into bug reports.
  if (c.credentialKeys.length > 0) {
    print(`    carries: ${c.credentialKeys.map(displayArg).join(", ")} (values copied, not shown)`);
  }
  if (c.keptRefs !== undefined) {
    print(
      `    keeps: ${c.keptRefs.map(displayArg).join(", ")} (bundles.json already holds the vault reference, so ${clientLabel}'s plain value is not copied over it)`,
    );
  }
  // An imported entry carries no catalog slug, so upsertUserBundle's
  // cross-slug refusal can never fire for it: EVERY match merges, with the
  // client's copy winning. Naming what the write would overwrite -- and,
  // below the plan, asking before a write that would change it -- is what
  // stands between "adopt the servers I already had" and "replace the launch
  // command of one of them", which is arbitrary command execution on the
  // next activate.
  if (c.replacing) {
    print(`    REPLACES the "${c.plannedNamespace}" entry already in bundles.json:`);
    print(`      was: ${renderLaunch(c.replacing)}`);
  }
}

/** bundles.json's own read diagnostics reach an import twice per candidate --
 *  once from the plan's preview, once from the write. Printed once each, so a
 *  malformed `defaultRuntime` does not appear twelve times for a six-server
 *  import. */
function warnOnceThrough(printErr: (s: string) => void): (w: string) => void {
  const reported = new Set<string>();
  return (w: string): void => {
    if (reported.has(w)) return;
    reported.add(w);
    printErr(`warning: ${w}`);
  };
}

export async function runImport(opts: ImportCommandOptions): Promise<ImportCommandResult> {
  if (opts.all) return runImportAll(opts);
  const out = opts.out ?? createStreamWriter(process.stdout);
  const errOut = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => errOut(`${s}\n`);

  const home = opts.home ?? homedir();
  // %APPDATA% is chosen ONCE, from the CALLER's `home` and not the defaulted
  // one above: resolveAppDataDir reads the ambient %APPDATA% only when no home
  // was overridden, so handing it `home` made that branch unreachable and a
  // box with %APPDATA% redirected away from <home>\AppData\Roaming was read at
  // the home-derived path ("does not exist") while install wrote the real one.
  const appData = resolveAppDataDir({ appData: opts.appData, home: opts.home });
  const site = resolveInstallSite("import", { ...opts, home, appData }, printErr);
  if (!site) return { exitCode: 2, written: [] };
  const { target, resolved } = site;
  const warnOnce = warnOnceThrough(printErr);

  print(`Source: ${target.label} (${site.scope})`);
  print(`File:   ${displaySafe(resolved.absolute)}`);

  const collected = await collectImportSource(site, home);
  if (collected.kind === "failed") {
    printErr(collected.message);
    return { exitCode: 1, written: [] };
  }
  if (collected.kind === "nothing") {
    print(collected.message);
    return { exitCode: 0, written: [] };
  }
  const src = collected.source;
  const { targetSite, view, source, sourcePath, candidates, skippedSelf, unusable, notImportable, unresolvable } = src;
  const reportSkips = (): void => reportImportSkips(src, printErr);

  if (candidates.length === 0) {
    // "Beyond yaw-mcp's own entry" is true only when nothing else was skipped:
    // a file whose servers were all refused would read as holding none.
    const skippedAny = unusable.length + notImportable.length + unresolvable.length > 0;
    print(
      skippedAny
        ? `\nNothing imported: every server in ${displaySafe(resolved.absolute)} was skipped (see the reasons below).`
        : `\nNothing to import: no servers in ${displaySafe(resolved.absolute)} beyond yaw-mcp's own entry.`,
    );
    reportSkips();
    return { exitCode: 0, written: [] };
  }

  // What each write would actually do, taken BEFORE anything is written so
  // every candidate is diffed against the same on-disk state the user is
  // looking at. Three things come out of it that the candidate cannot know on
  // its own: the namespace the file will hold (a stored entry matched by NAME
  // keeps its own, so printing the derived one named a namespace that would
  // never exist), the launch command this write would replace, and whether it
  // would change the stored entry at all -- the question asked before writing.
  /** Candidates whose write could not be previewed. The real run's write of
   *  each throws the same error and skips it, so none of them is imported --
   *  which is what a dry run's removal preview needs to know. */
  const unpreviewed = await previewCandidates(candidates, home, warnOnce);

  // Two client keys can derive ONE namespace ("my-tool" and "My Tool" both
  // land on "mytool"), and the second write silently replaces the first. The
  // old cloud-era import reported this and it is worth keeping: the user
  // cannot otherwise tell which of the two survived.
  //
  // Keyed on the PLANNED namespace, not the derived one: two keys can also
  // collide through the name fallback (one matching a stored entry by name and
  // inheriting its namespace, the other deriving that same namespace), and a
  // map built from the derived names alone does not see that pair at all.
  const byNamespace = new Map<string, string[]>();
  for (const c of candidates) {
    byNamespace.set(c.plannedNamespace, [...(byNamespace.get(c.plannedNamespace) ?? []), c.key]);
  }
  const collisions = [...byNamespace.entries()].filter(([, keys]) => keys.length > 1);

  print("");
  print(`Servers to import (${candidates.length}):`);
  for (const c of candidates) printCandidatePlan(c, target.label, print);
  if (skippedSelf.length > 0) print(`\nSkipped yaw-mcp's own entries: ${skippedSelf.map(displayArg).join(", ")}`);
  reportSkips();
  // Named, never dropped in silence: the loader warns for both shapes and
  // `set` refuses them outright, so an import that swallowed them was the one
  // surface where a hand-edit artifact could cost a credential with nothing
  // anywhere saying so.
  for (const c of candidates) {
    for (const note of c.discarded) printErr(`warning: ${displaySafe(resolved.absolute)}: ${note}`);
  }
  for (const [ns, keys] of collisions) {
    printErr(
      `warning: namespace collision -- ${keys.map(displayArg).join(" and ")} both derive "${ns}", so only the last one imported keeps that namespace. Rename one in ${displaySafe(resolved.absolute)} and re-run, or edit the namespace in bundles.json.`,
    );
  }

  /** The candidates whose write would CHANGE an entry bundles.json already
   *  holds -- the ones the question below is about. */
  const changing = candidates.filter((c) => c.changes !== undefined);

  if (opts.dryRun) {
    // ----- the entries the import would change ---------------------------
    //
    // Previewed, never asked about: a dry run answers no question, so it shows
    // the overwrite a real run would make if it went ahead -- install's dry
    // run does the same -- and says what a real run needs to go ahead.
    if (changing.length > 0) print("");
    for (const c of changing) {
      const how = opts.force ? "--force" : "a real run asks first, and off a terminal needs --force";
      print(`Would overwrite the "${displaySafe(c.plannedNamespace)}" entry in bundles.json (${how}):`);
      for (const d of c.changes ?? []) print(`  ${d}`);
    }

    // ----- what --remove-originals would take out ------------------------
    //
    // The removal is the one step of an import that edits a file the user did
    // not name, so a dry run asked for it previews it: the file and every key
    // a real run would take out of it, or the reason it would take out none.
    // Without --remove-originals nothing is printed here: a real run then
    // leaves the file alone or asks first, and a preview cannot answer that
    // question for the user. --keep-originals beside it wins, as it does in
    // the real run below (parseImportArgs refuses that pair, so only a direct
    // caller can pass both).
    //
    // The search, the refusal and the splice are the real run's own, over the
    // same bytes, so the preview cannot name a key the real run would leave or
    // miss one it would take. Only the imported SET is predicted rather than
    // read back: the real run takes it from its writes -- the last writer of
    // each namespace -- and here it is the last candidate PLANNED onto each
    // one, less any whose write could not be previewed. Like the "Would
    // overwrite" preview above, it assumes every entry the import would change
    // is overwritten; a real run whose question is answered [s]kip for one
    // does not import that server, so leaves its key where it is.
    if (opts.removeOriginals && !opts.keepOriginals) {
      const file = displaySafe(resolved.absolute);
      const planned = new Map<string, ImportCandidate>();
      for (const c of candidates) if (!unpreviewed.has(c)) planned.set(c.plannedNamespace, c);
      if (planned.size === 0) {
        printErr(
          `yaw-mcp import: would remove nothing from ${file} -- none of these servers would be imported, because their write to bundles.json could not be previewed (the warning above says why).`,
        );
      } else {
        const broker = await searchForBroker(site, siteAt(targetSite, sourcePath), source, opts, home, appData);
        if (broker.wiredIn === null) {
          printErr(`Would not remove the originals: ${removalRefusal(broker, target)}`);
        } else {
          const keys = [...planned.values()].map((c) => c.key);
          const preview = spliceOutOriginals(view.raw ?? "", siteAt(targetSite, sourcePath), keys, target.entry);
          if (preview.unremovable.length > 0) {
            printErr(unremovableNote("would not be removed", file, preview.unremovable, target.label));
          }
          const count = preview.removed.length;
          if (count === 0) {
            printErr(
              `yaw-mcp import: would remove nothing from ${file}; it would be left unchanged. The servers would be imported either way.`,
            );
          } else {
            print("");
            if (broker.wiredIn !== broker.searched[0]) {
              print(`Reached through the yaw-mcp entry in ${describeContainer(broker.wiredIn)}.`);
            }
            print(`Would remove ${count} ${count === 1 ? "entry" : "entries"} from ${file} (--remove-originals):`);
            for (const key of preview.removed) print(`  ${displayArg(key)}`);
          }
        }
      }
    }
    // The vault offer, previewed by NAME: which values a real run would offer
    // to move, and the reference each would become.
    await moveCredentialsToVault(vaultItems(candidates), vaultOptions(opts, home), print, printErr);
    print("\n--- dry run: nothing was written ---");
    return { exitCode: 0, written: [] };
  }

  const gate = await resolveBundleCollisions(changing, opts, home, print, printErr);
  if ("exitCode" in gate) return { exitCode: gate.exitCode, written: [] };
  const declined = gate.declined;
  const toWrite = candidates.filter((c) => !declined.has(c));
  if (toWrite.length === 0) {
    print(
      `\nNothing imported: every server was skipped, so bundles.json and ${displaySafe(resolved.absolute)} are unchanged.`,
    );
    return { exitCode: 0, written: [] };
  }

  // ----- the vault offer ---------------------------------------------------
  //
  // After every other question is answered and BEFORE the first write, so a
  // moved credential never reaches bundles.json as a plain value at all. See
  // import-vault.ts.
  const vault = await moveCredentialsToVault(vaultItems(toWrite), vaultOptions(opts, home), print, printErr);
  if (vault.exitCode !== 0) {
    printErr("yaw-mcp import: Cancelled. Nothing was written.");
    return { exitCode: vault.exitCode, written: [] };
  }

  const { written, results, updated } = await writeCandidates(toWrite, home, warnOnce, printErr);

  // Only the LAST writer of a namespace is actually in bundles.json; an
  // earlier candidate that landed on the same one was overwritten by it and is
  // NOT imported, however cleanly its own upsert returned. Counting it anyway
  // and then removing it from the client config deleted a working server from
  // both sides at once -- gone from bundles.json (overwritten) and gone from
  // the client (removed).
  const owners = new Map<string, ImportedEntry>();
  for (const r of results) owners.set(r.landed, r);
  const imported = [...owners.values()];
  const overwritten = results.filter((r) => owners.get(r.landed) !== r);

  if (imported.length === 0) {
    printErr("yaw-mcp import: nothing was imported.");
    return { exitCode: 1, written };
  }

  print("");
  print(
    `Imported ${imported.length} server${imported.length === 1 ? "" : "s"} into ${displaySafe(written[0] ?? "bundles.json")}${updated > 0 ? ` (${updated} updated, ${imported.length - updated} added)` : ""}.`,
  );
  const inactive = imported.filter((r) => r.candidate.inactive);
  if (inactive.length > 0) {
    const one = inactive.length === 1;
    print(
      `Imported inactive, because ${target.label} has ${one ? "it" : "them"} switched off: ${inactive.map((r) => r.landed).join(", ")}. ${one ? "It does" : "They do"} not load until turned on with \`yaw-mcp enable <namespace>\`.`,
    );
  }
  if (overwritten.length > 0) {
    const lost = overwritten
      .map((r) => {
        const winner = owners.get(r.landed)?.candidate.key ?? "";
        return `${displayArg(r.candidate.key)} -- "${r.landed}" went to ${displayArg(winner)}`;
      })
      .join(", ");
    printErr(
      `Not imported (another key that derives the same namespace overwrote it): ${lost}. Left in ${displaySafe(resolved.absolute)} so nothing is lost: rename one of them there and re-run, or add it by hand with \`yaw-mcp add\`.`,
    );
  }
  printPlainCredentialHints(imported, print);

  const originals = await handleOriginals(src, imported, opts, home, appData, print, printErr);
  if (originals.wrote !== null) written.push(originals.wrote);
  return { exitCode: originals.exitCode, written };
}

/** The vault step's view of a candidate list: each entry under the namespace
 *  it will be stored as. */
function vaultItems(candidates: readonly ImportCandidate[]): VaultMoveItem[] {
  return candidates.map((c) => ({ namespace: c.plannedNamespace, entry: c.entry }));
}

/** The vault step's options, off an import's own. */
function vaultOptions(opts: ImportCommandOptions, home: string): VaultMoveOptions {
  return {
    vault: opts.vault,
    dryRun: opts.dryRun,
    json: opts.quietPrompts,
    home,
    cwd: opts.cwd,
    env: opts.env,
    passphrase: opts.passphrase,
    isTTY: opts.isTTY,
    promptAnswer: opts.promptAnswer,
    io: opts.io,
  };
}

/** The key NAMES still holding a plain value after the vault step, and the
 *  one command that moves each. A key whose value is now a `${secret:...}`
 *  reference -- moved in this run, or kept from bundles.json -- is not named. */
function printPlainCredentialHints(imported: readonly ImportedEntry[], print: (s?: string) => void): void {
  // A local server's credentials are env keys and a remote server's are
  // headers; `set` moves either into the vault in one step (it reads the value
  // afresh from a prompt or stdin, never from the stored entry).
  const isRemote = (r: ImportedEntry): boolean => r.candidate.entry.type === "remote";
  const plain = (r: ImportedEntry): string[] => {
    const map = (r.candidate.entry as Record<string, unknown>)[isRemote(r) ? "headers" : "env"] as
      | Record<string, unknown>
      | undefined;
    return r.candidate.credentialKeys.filter((k) => {
      const v = map?.[k];
      return !(typeof v === "string" && v.includes("${secret:"));
    });
  };
  const envKeys = [...new Set(imported.filter((r) => !isRemote(r)).flatMap(plain))];
  const headerKeys = [...new Set(imported.filter(isRemote).flatMap(plain))];
  if (envKeys.length > 0) {
    print(
      `Credentials came across as plain values: ${envKeys.map(displayArg).join(", ")}. Move each one into the vault with \`yaw-mcp set <server> env.KEY --secret\`, which asks for the value again (a no-echo prompt, or piped stdin), stores it, and replaces the plain value with the \${secret:NAME} reference in one step.`,
    );
  }
  if (headerKeys.length > 0) {
    print(
      `Header credentials came across as plain values: ${headerKeys.map(displayArg).join(", ")}. Move each one into the vault with \`yaw-mcp set <server> headers.NAME --secret\`, which asks for the credential again (a no-echo prompt, or piped stdin), stores it, and replaces it with the \${secret:NAME} reference, keeping any scheme in front of it (Authorization: "Bearer \${secret:NAME}"; X-Api-Key and its kind take the bare \${secret:NAME}).`,
    );
  }
}

/** What the bundles.json overwrite question came to: the candidates answered
 *  [s]kip, or the exit code of a run that stops here having written nothing. */
type CollisionGate = { declined: Set<ImportCandidate> } | { exitCode: number };

/**
 * Ask about (or, under --force, announce) every entry bundles.json already
 * holds that this import would change. Prints its own refusal, abort and
 * cancel lines.
 */
async function resolveBundleCollisions(
  changing: readonly ImportCandidate[],
  opts: ImportCommandOptions,
  home: string,
  print: (s?: string) => void,
  printErr: (s: string) => void,
): Promise<CollisionGate> {
  // ----- entries bundles.json already holds that this import would change --
  //
  // Decided BEFORE the first write, so [a]bort, Ctrl+C and the off-TTY refusal
  // leave both files exactly as they were, the servers that collide with
  // nothing included: a run that wrote half its plan and then stopped would
  // leave the user to work out which half landed.
  const bundlesFile = displaySafe(localBundlesPath(userConfigDir(home)));
  /** Candidates whose question was answered [s]kip. They are not written, so
   *  they are not imported, so their originals are never removed below. */
  const declined = new Set<ImportCandidate>();
  if (changing.length > 0) {
    /** Null under --force, which answers every question "overwrite". */
    let answers: Map<ImportCandidate, "overwrite" | "skip"> | null = null;
    if (!opts.force) {
      if (!isInteractivePrompt(opts)) {
        // Off a TTY, silence is not consent here either. install refuses to
        // replace its own differing entry with exit 2 -- the code `remove` and
        // `uninstall` also use for a confirmation that could not be asked for,
        // each naming --force -- so a script can tell "needs a flag" from a
        // failed write without reading the prose. The diff comes with the
        // refusal, so a scripted run sees what --force would replace before it
        // is re-run with it.
        const one = changing.length === 1;
        const blocks = changing.map(
          (c) =>
            `  "${displaySafe(c.plannedNamespace)}" differs from the one importing ${displayArg(c.key)} would write:\n` +
            indentLines(c.changes ?? [], "    "),
        );
        printErr(
          `yaw-mcp import: ${bundlesFile} already has ${changing.length === 1 ? "an entry" : `${changing.length} entries`} this import would change, and there is no terminal to ask on. Nothing was written.\n` +
            `${blocks.join("\n")}\n` +
            `  Re-run with --force to overwrite ${one ? "it" : "them"}, or --dry-run to preview.`,
        );
        return { exitCode: 2 };
      }
      const asked = await askBundleCollisions(changing, bundlesFile, opts.io, opts.promptAnswer);
      if (asked === "abort") {
        printErr("yaw-mcp import: Aborted. Nothing was written.");
        return { exitCode: 1 };
      }
      if (asked === "cancelled") {
        // Ctrl+C at the question: exit 130, the convention every other prompt
        // in the product follows.
        printErr("yaw-mcp import: Cancelled. Nothing was written.");
        return { exitCode: 130 };
      }
      answers = asked;
    }
    // Printed only once every question is answered: an "Overwriting" line
    // printed between two questions would stand in the transcript above a
    // later [a]bort that wrote nothing.
    print("");
    for (const c of changing) {
      const ns = displaySafe(c.plannedNamespace);
      if (answers === null) {
        // The plan showed only the launch; --force is the one path on which
        // nothing has shown the rest of the diff yet.
        print(`Overwriting the "${ns}" entry in bundles.json (--force):`);
        for (const d of c.changes ?? []) print(`  ${d}`);
      } else if (answers.get(c) === "overwrite") {
        print(`Overwriting the "${ns}" entry in bundles.json.`);
      } else {
        declined.add(c);
        print(`Left the "${ns}" entry in bundles.json as it is -- ${displayArg(c.key)} is not imported.`);
      }
    }
  }
  return { declined };
}

/** Write each candidate to bundles.json, one upsert at a time. A candidate
 *  whose write throws is reported and skipped, never fatal. */
async function writeCandidates(
  toWrite: readonly ImportCandidate[],
  home: string,
  warnOnce: (w: string) => void,
  printErr: (s: string) => void,
): Promise<{ written: string[]; results: ImportedEntry[]; updated: number }> {
  const written: string[] = [];
  const results: ImportedEntry[] = [];
  /** Namespaces THIS run has already written, so a collision is not counted as
   *  an update of something that was there beforehand. */
  const writtenNamespaces = new Set<string>();
  let updated = 0;
  for (const c of toWrite) {
    try {
      const res = await upsertUserBundle(c.entry, { home });
      for (const w of res.warnings) warnOnce(w);
      const landed = typeof res.entry.namespace === "string" ? res.entry.namespace : c.plannedNamespace;
      if (res.replaced && !writtenNamespaces.has(landed)) updated++;
      writtenNamespaces.add(landed);
      // The same note `add` prints, on the same channel (stderr, so it
      // survives a redirected stdout). A slug-less stored entry merges even
      // when the launch differs, and dropping this note left the swap silent
      // on the one path where upsertUserBundle had already worked out that it
      // was happening.
      if (res.launchChanged) {
        printErr(
          `Note: importing ${displayArg(c.key)} CHANGED the entry's launch command:\n  from: ${renderLaunch(res.launchChanged.from)}\n    to: ${renderLaunch(res.launchChanged.to)}\nIf the previous entry was a different server you meant to keep, restore it from the app or edit bundles.json.`,
        );
      }
      // The other thing that swap can do: a stdio entry replaced by a remote
      // one loses its stored env VALUES (a remote server spawns no process),
      // and the launch note above names only the command and the url. Names
      // only, as `add` reports it (local-add-cmd.ts droppedEnvNote).
      if (res.droppedEnvKeys) {
        const one = res.droppedEnvKeys.length === 1;
        printErr(
          `Note: importing ${displayArg(c.key)} deleted the env value${one ? "" : "s"} stored on the entry (${res.droppedEnvKeys.map(displayArg).join(", ")}): a remote server spawns no process, so nothing would read ${one ? "it" : "them"}.`,
        );
      }
      results.push({ candidate: c, landed });
      if (!written.includes(res.path)) written.push(res.path);
    } catch (e) {
      // NOT the cross-slug collision this catch used to claim: an imported
      // entry never carries a catalog slug, and upsertUserBundle refuses only
      // when BOTH sides have one, so that refusal is unreachable from here.
      // What does reach it is a bundles.json that is present but unparseable,
      // or a failed write. Reported and skipped rather than fatal: the
      // remaining candidates are unrelated and importing them is still the
      // right outcome.
      printErr(`yaw-mcp import: skipped "${displayArg(c.key)}": ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { written, results, updated };
}

/** What the originals step did to one client config. */
interface OriginalsOutcome {
  /** 0, or 130 for a Ctrl+C at the removal question. */
  exitCode: number;
  /** The client config path when it was rewritten, else null. */
  wrote: string | null;
  /** The keys taken out of it. */
  removed: string[];
}

/**
 * The originals step for ONE client config: say that the client still
 * launches what was imported, then -- by flag, by question, or not at all --
 * take the imported keys back out of it. `imported` is the candidates of THIS
 * source that bundles.json now holds.
 */
async function handleOriginals(
  src: ImportSource,
  imported: readonly ImportedEntry[],
  opts: ImportCommandOptions,
  home: string,
  appData: string,
  print: (s?: string) => void,
  printErr: (s: string) => void,
  rereadWiring = false,
): Promise<OriginalsOutcome> {
  const { site, targetSite, source, sourcePath } = src;
  const { target, resolved } = site;
  const written: string[] = [];
  const done = (exitCode: number, removed: string[] = []): OriginalsOutcome => ({
    exitCode,
    wrote: written[0] ?? null,
    removed,
  });

  // ----- the duplicate-run trap -----------------------------------------
  //
  // The client is STILL launching every active one of these directly. Nothing
  // about the import changed that, so without this step the user now runs each
  // of those twice: once from the client, once from yaw-mcp. A server the
  // client has switched off was imported inactive, so it runs in neither place;
  // its original is only config clutter, and the removal offer below still
  // covers it.
  print("");
  const running = imported.filter((r) => !r.candidate.inactive);
  if (running.length > 0) {
    const one = running.length === 1;
    print(
      `${target.label} still launches ${one ? "that server" : "those servers"} itself${running.length < imported.length ? ` (${running.map((r) => r.landed).join(", ")})` : ""}, so ${one ? "it" : "they"} would now run twice -- once directly, once through yaw-mcp.`,
    );
  } else {
    print(
      `${target.label} has ${imported.length === 1 ? "that server" : "those servers"} switched off, so ${imported.length === 1 ? "it does" : "they do"} not run from there either; removing the ${imported.length === 1 ? "original" : "originals"} only tidies its config.`,
    );
  }

  if (opts.keepOriginals) {
    print(`Left ${displaySafe(resolved.absolute)} alone (--keep-originals).`);
    return done(0);
  }

  // Where a yaw-mcp entry could be, across every scope of the client -- see
  // searchForBroker. With none, removing the originals is never right, and
  // the reason and the step to take are removalRefusal's.
  //
  // `source` is the plan's view, which is the file as the import read it. A
  // DEFERRED step (`yaw-mcp init`, which wires the client in between the
  // import and this) must not judge the wiring from it: the yaw-mcp entry
  // install just wrote is not in those bytes, and the removal would be refused
  // for the one reason the deferral exists to remove. So it reads the file
  // again for the search -- the splice below re-reads it once more either way.
  let wiringView = source;
  if (rereadWiring) {
    const now = await readClientConfigFile(siteAt(targetSite, sourcePath), { transform: target.entry });
    if (now.read.kind === "ok") wiringView = now;
  }
  const search = await searchForBroker(site, siteAt(targetSite, sourcePath), wiringView, opts, home, appData);
  const wiredIn = search.wiredIn;
  if (!wiredIn) {
    printErr(`Not removing the originals: ${removalRefusal(search, target)}`);
    return done(0);
  }
  if (wiredIn !== search.searched[0]) {
    print(`Reached through the yaw-mcp entry in ${describeContainer(wiredIn)}.`);
  }

  if (!opts.removeOriginals) {
    if (!isInteractivePrompt(opts)) {
      // Off a TTY, silence is NOT consent. The import stands; the client
      // config is untouched and the user is told exactly what to run.
      printErr(
        `Left ${displaySafe(resolved.absolute)} alone -- there is no terminal to ask on. Re-run with --remove-originals to drop ${imported.length === 1 ? "that entry" : "those entries"}, or --keep-originals to stop being asked.`,
      );
      return done(0);
    }
    const answer = await askYesNo(
      opts,
      `  Remove ${imported.length === 1 ? "it" : `those ${imported.length} entries`} from ${displaySafe(resolved.absolute)}? [y/N] `,
    );
    if (answer === QUESTION_CANCELLED) {
      printErr("yaw-mcp import: Cancelled. The servers were imported; the client config is unchanged.");
      return done(130);
    }
    if (answer !== "y" && answer !== "yes") {
      print(`Left ${displaySafe(resolved.absolute)} alone. Remove those entries by hand when you are ready.`);
      return done(0);
    }
  }

  // RE-READ, then peel. The plan's bytes (`view.raw`) were read before the
  // overwrite question, the removal question and every bundles.json write, and
  // ~/.claude.json is a file a running Claude Code rewrites on its own
  // schedule: splicing those bytes and writing them back reverted whatever the
  // client had written in between. So the removal works on the file as it is
  // NOW, at the container address the servers were actually READ from
  // (`sourcePath`, a drive-case sibling included), and takes out only a key
  // whose entry is still the one that was imported -- one that was edited or
  // removed meanwhile is left alone and named.
  const removalSite = siteAt(targetSite, sourcePath);
  const fresh = await readClientConfigFile(removalSite, { transform: target.entry });
  if (fresh.read.kind !== "ok" || fresh.raw === null) {
    printErr(
      `yaw-mcp import: ${displaySafe(resolved.absolute)} changed while this was running and no longer reads as a config with those entries; nothing was removed from it. The servers are imported either way -- check the file and remove the entries by hand.`,
    );
    return done(0);
  }
  // The wiring was judged from the plan's view too, and the window that let
  // the client rewrite the entries let it drop the yaw-mcp entry as well --
  // after which removing the originals leaves it reaching none of them. So
  // the search runs again, from the file as it is NOW; it reads the other
  // scopes' files afresh as well.
  const recheck = await searchForBroker(site, removalSite, fresh, opts, home, appData);
  if (!recheck.wiredIn) {
    printErr(
      `Not removing the originals: the yaw-mcp entry in ${describeContainer(wiredIn)} is no longer there -- ${removalRefusal(recheck, target)}`,
    );
    return done(0);
  }
  const still: string[] = [];
  const changedSince: string[] = [];
  // Removed by the client meanwhile: nothing is left to peel and there is no
  // current entry to re-import, so it gets its own sentence.
  const goneSince: string[] = [];
  for (const r of imported) {
    const key = r.candidate.key;
    const now = fresh.entry(key);
    const then = source.entry(key);
    if (now === undefined) goneSince.push(displayArg(key));
    else if (then !== undefined && deepEqualJson(now.value, then.value)) still.push(key);
    else changedSince.push(displayArg(key));
  }
  if (goneSince.length > 0) {
    printErr(
      `yaw-mcp import: already gone from ${displaySafe(resolved.absolute)}, removed there after the import read ${goneSince.length === 1 ? "it" : "them"}: ${goneSince.join(", ")}. The imported ${goneSince.length === 1 ? "copy is" : "copies are"} in bundles.json either way.`,
    );
  }
  if (changedSince.length > 0) {
    printErr(
      `yaw-mcp import: left in ${displaySafe(resolved.absolute)} because ${changedSince.length === 1 ? "it" : "they"} changed there after the import read ${changedSince.length === 1 ? "it" : "them"}: ${changedSince.join(", ")}. Re-run the import to pick up the current ${changedSince.length === 1 ? "entry" : "entries"}.`,
    );
  }
  // One key at a time -- see spliceOutOriginals.
  const splice = spliceOutOriginals(fresh.raw, removalSite, still, target.entry);
  if (splice.unremovable.length > 0) {
    printErr(unremovableNote("could not be removed", displaySafe(resolved.absolute), splice.unremovable, target.label));
  }
  const removed = splice.removed.length;
  if (removed === 0) {
    printErr(
      `yaw-mcp import: nothing was removed from ${displaySafe(resolved.absolute)}; it was left unchanged. The servers are imported either way.`,
    );
    return done(0);
  }
  try {
    await atomicWriteFile(resolved.absolute, terminateWithNewline(splice.next));
  } catch (e) {
    printErr(
      `yaw-mcp import: could not write ${displaySafe(resolved.absolute)} (${(e as Error).message}). It was left unchanged; the servers are imported either way.`,
    );
    return done(0);
  }
  written.push(resolved.absolute);
  print(
    `Removed ${removed} entr${removed === 1 ? "y" : "ies"} from ${displaySafe(resolved.absolute)}. Restart ${target.label} so it picks up the change.`,
  );
  return done(0, splice.removed);
}

// ---------------------------------------------------------------------------
// `yaw-mcp import --all`
//
// The single-client import, over every DETECTED client at once -- the same
// reader (collectImportSource), the same preview, the same overwrite
// question, the same write and the same originals step, with ONE thing added
// between the reads and the plan: the merge. Two clients very often hold the
// same server (the GitHub MCP in both Claude Code and Cursor), and importing
// each client in turn would ask about the second copy as a "change" to the
// first. So:
//
//   * a server two clients define IDENTICALLY is one plan line, "also in:
//     <client>", and its original is each client's to remove;
//   * the same server with DIFFERENT settings (another env key, another arg),
//     or the same namespace on a DIFFERENT server, is a CONFLICT: the first
//     client's copy is kept (clients are read in INSTALL_TARGETS order, so
//     "first" is the same on every run), the other is NOT imported, and both
//     are named in a block on stderr. Nothing is merged field by field: a
//     server assembled from two clients' halves is one neither of them runs.
//
// "The same server" is server-identity.ts's answer (serverIdentity /
// sharedIdentity), never a path or package comparison made here.
//
// User scope only, like `install --all`: a project or local scope belongs to
// one directory, and a run that swept this directory's workspace file into
// the user-global bundles.json would make it load everywhere. Other scopes
// that hold servers are LISTED with the command that imports each.
// ---------------------------------------------------------------------------

/** One detected client, as `import --all` read it. */
export interface ImportAllClient {
  clientId: InstallClientId;
  label: string;
  scope: InstallScope;
  /** The config file read (absolute), or "" when no path resolved. */
  file: string;
  /** "imported": at least one of its servers is in bundles.json now (or, in
   *  a dry run, would be). "nothing": no server to import. "shared": it reads
   *  the same file as an earlier client. "failed": unreadable or malformed. */
  status: "imported" | "nothing" | "shared" | "failed";
  /** Namespaces of its servers that bundles.json holds after the run. */
  imported: string[];
  /** How many of its servers were skipped (no launch, a client variable, the
   *  client's own refusal) -- yaw-mcp's own entry not counted. */
  skipped: number;
}

/** Two clients that disagree about one server. The first was kept. */
export interface ImportConflict {
  /** "same-server": one launch identity, different settings.
   *  "same-namespace": one namespace, different servers. */
  kind: "same-server" | "same-namespace";
  namespace: string;
  kept: { clientId: InstallClientId; key: string };
  dropped: { clientId: InstallClientId; key: string };
  /** What differs, by FIELD NAME only (`env.API_KEY`, `args`). */
  differs: string[];
}

/** The originals step of one client, handed back un-run (`deferOriginals`). */
export interface PendingOriginals {
  clientId: InstallClientId;
  label: string;
  file: string;
  /** The client-config keys that were imported from it. */
  keys: string[];
  /** Run the step now, with single-client semantics. */
  remove: (opts: ImportCommandOptions) => Promise<{ exitCode: number; wrote: string | null; removed: string[] }>;
}

export interface ImportAllResult extends ImportCommandResult {
  /** Every detected client id, in the order read. */
  detected: InstallClientId[];
  clients: ImportAllClient[];
  /** The servers bundles.json holds because of this run (in a dry run: would
   *  hold), each with the client its copy came from. */
  servers: Array<{ namespace: string; key: string; clientId: InstallClientId; action: "added" | "updated" }>;
  conflicts: ImportConflict[];
  /** Credentials moved into the vault -- names only. */
  secretsMoved: VaultMoveResult["moved"];
  /** Inline credentials left as plain values -- names only. */
  secretsUnmoved: VaultMoveResult["unmoved"];
  originalsRemoved: Array<{ clientId: InstallClientId; file: string; keys: string[] }>;
  /** Set only under `deferOriginals`. */
  pendingOriginals: PendingOriginals[];
  /** The launch of each server in `servers`, by namespace -- what
   *  fallback-tools.ts identifies a known server from. Kept apart from
   *  `servers` so it never rides into a JSON report: args can hold a
   *  credential. */
  launches: Map<string, { command?: string; args?: string[] }>;
  /** True when the USER ended the run before anything was written: [a]bort
   *  or Ctrl+C at a question. (The off-terminal refusal, exit 2, is not
   *  that -- nobody said stop.) */
  stopped?: boolean;
}

/** An entry less the three fields that say what it is CALLED rather than what
 *  it runs: two clients naming one server differently still hold one server. */
function comparableEntry(entry: Partial<UpstreamServerConfig>): Record<string, unknown> {
  const { id: _id, name: _name, namespace: _namespace, ...rest } = entry as Record<string, unknown>;
  return rest;
}

/** What differs between two entries, by field NAME: `env.KEY` / `headers.NAME`
 *  for a differing map key, the bare field otherwise. Never a value -- the
 *  usual difference between two clients' copies is a credential. */
function entryDiffFields(a: Partial<UpstreamServerConfig>, b: Partial<UpstreamServerConfig>): string[] {
  const left = comparableEntry(a);
  const right = comparableEntry(b);
  const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const out: string[] = [];
  for (const field of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
    const l = left[field];
    const r = right[field];
    if (deepEqualJson(l, r)) continue;
    if ((field === "env" || field === "headers") && isMap(l ?? {}) && isMap(r ?? {})) {
      const lm = (l ?? {}) as Record<string, unknown>;
      const rm = (r ?? {}) as Record<string, unknown>;
      for (const k of [...new Set([...Object.keys(lm), ...Object.keys(rm)])].sort()) {
        if (!deepEqualJson(lm[k], rm[k])) out.push(`${field}.${k}`);
      }
      continue;
    }
    out.push(field);
  }
  return out;
}

export async function runImportAll(opts: ImportCommandOptions): Promise<ImportAllResult> {
  const out = opts.out ?? createStreamWriter(process.stdout);
  const errOut = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => errOut(`${s}\n`);
  const home = opts.home ?? homedir();
  const appData = resolveAppDataDir({ appData: opts.appData, home: opts.home });
  const warnOnce = warnOnceThrough(printErr);

  const result: ImportAllResult = {
    exitCode: 0,
    written: [],
    detected: [],
    clients: [],
    servers: [],
    conflicts: [],
    secretsMoved: [],
    secretsUnmoved: [],
    originalsRemoved: [],
    pendingOriginals: [],
    launches: new Map(),
  };

  // ----- detect -----------------------------------------------------------
  const detected = await detectClients({ ...opts, projectDir: undefined });
  result.detected = detected.clientIds;
  if (detected.clientIds.length === 0) {
    print(
      "No MCP clients detected: none of the supported clients has a config file on this machine (`yaw-mcp install --list` shows where each was looked for).",
    );
    print("Nothing to import.");
    return result;
  }

  // ----- read each client's user scope --------------------------------------
  const sources: ImportSource[] = [];
  /** The client row behind each source, for the per-client report. */
  const rowOf = new Map<ImportSource, ImportAllClient>();
  /** file + container address -> the label of the client that read it first. */
  const readBy = new Map<string, string>();
  let anyFailed = false;
  const n = detected.clientIds.length;
  print(`Detected ${n} client${n === 1 ? "" : "s"}; reading each one's user-scope config:`);
  for (const clientId of detected.clientIds) {
    const siteErrs: string[] = [];
    const site = resolveInstallSite(
      "import",
      { ...opts, clientId, scope: "user", projectDir: undefined, home, appData },
      (s) => siteErrs.push(s),
    );
    if (!site) {
      anyFailed = true;
      printErr(siteErrs.join("\n"));
      result.clients.push({
        clientId,
        label: clientId,
        scope: "user",
        file: "",
        status: "failed",
        imported: [],
        skipped: 0,
      });
      continue;
    }
    const label = site.target.label;
    const file = site.resolved.absolute;
    const row: ImportAllClient = {
      clientId,
      label,
      scope: site.scope,
      file,
      status: "nothing",
      imported: [],
      skipped: 0,
    };
    result.clients.push(row);
    const collected = await collectImportSource(site, home);
    if (collected.kind === "failed") {
      anyFailed = true;
      row.status = "failed";
      print(`  ${label}: ${displaySafe(file)} -- could not be read (see below)`);
      printErr(collected.message);
      continue;
    }
    if (collected.kind === "nothing") {
      print(`  ${label}: ${collected.message.trim().replace(/^Nothing to import: /, "nothing to import -- ")}`);
      continue;
    }
    const src = collected.source;
    const address = `${samePathKey(file)}\u0000${src.sourcePath.join("\u0001")}`;
    const first = readBy.get(address);
    if (first !== undefined) {
      // Two rows that read ONE server list. Reading it twice would import
      // every server once and then report it as a duplicate of itself.
      row.status = "shared";
      print(`  ${label}: reads the same server list as ${first} (${displaySafe(file)}), so it is not read twice`);
      continue;
    }
    readBy.set(address, label);
    row.skipped = src.unusable.length + src.notImportable.length + src.unresolvable.length;
    const count = src.candidates.length;
    print(`  ${label}: ${displaySafe(file)} -- ${count} server${count === 1 ? "" : "s"}`);
    sources.push(src);
    rowOf.set(src, row);
  }

  // ----- the scopes this run does not read ----------------------------------
  const otherScopes: string[] = [];
  for (const p of detected.probes) {
    if (p.scope === "user" || p.unavailable || !p.exists) continue;
    const others = p.containerEntries - (p.hasMcpEntry ? 1 : 0) - (p.hasLegacyEntry ? 1 : 0);
    if (others <= 0) continue;
    const line = `  yaw-mcp import ${p.clientId} --scope ${p.scope}    (${displaySafe(p.path)})`;
    if (!otherScopes.includes(line)) otherScopes.push(line);
  }
  if (otherScopes.length > 0) {
    print("");
    print(
      "Not read: `import --all` takes each client's user scope only, and these other scopes hold servers too. Import one with:",
    );
    for (const line of otherScopes) print(line);
  }

  /** Everything each source skipped, under the client's name. */
  const reportAllSkips = (): void => {
    for (const src of sources) {
      const label = src.site.target.label;
      if (src.skippedSelf.length > 0) {
        print(`\nSkipped yaw-mcp's own entries in ${label}: ${src.skippedSelf.map(displayArg).join(", ")}`);
      }
      if (src.unusable.length + src.notImportable.length + src.unresolvable.length > 0) {
        printErr(`${label} (${displaySafe(src.site.resolved.absolute)}):`);
        reportImportSkips(src, printErr);
      }
      for (const c of src.candidates) {
        for (const note of c.discarded) printErr(`warning: ${displaySafe(src.site.resolved.absolute)}: ${note}`);
      }
    }
  };

  // ----- merge ---------------------------------------------------------------
  interface Kept {
    c: ImportCandidate;
    src: ImportSource;
    alsoIn: ImportSource[];
  }
  const kept: Kept[] = [];
  /** A candidate identical to an earlier client's -> that earlier candidate. */
  const sameAs = new Map<ImportCandidate, ImportCandidate>();
  for (const src of sources) {
    for (const c of src.candidates) {
      // Only against OTHER clients' servers: two keys in one file are that
      // file's own business, and the namespace-collision warning below covers
      // them exactly as a single-client import does.
      const others = kept.filter((k) => k.src !== src);
      const mine = comparableEntry(c.entry);
      const duplicate = others.find((k) => deepEqualJson(comparableEntry(k.c.entry), mine));
      if (duplicate) {
        if (!duplicate.alsoIn.includes(src)) duplicate.alsoIn.push(src);
        sameAs.set(c, duplicate.c);
        continue;
      }
      const identity = serverIdentity(c.entry);
      const sameServer = others.find((k) => sharedIdentity(serverIdentity(k.c.entry), identity) !== null);
      const clash = sameServer ?? others.find((k) => k.c.namespace === c.namespace);
      if (clash) {
        result.conflicts.push({
          kind: sameServer ? "same-server" : "same-namespace",
          namespace: clash.c.namespace,
          kept: { clientId: clash.src.site.target.clientId, key: clash.c.key },
          dropped: { clientId: src.site.target.clientId, key: c.key },
          differs: entryDiffFields(clash.c.entry, c.entry),
        });
        continue;
      }
      kept.push({ c, src, alsoIn: [] });
    }
  }
  const labelOf = (clientId: InstallClientId): string =>
    result.clients.find((r) => r.clientId === clientId)?.label ?? clientId;
  const reportConflicts = (): void => {
    if (result.conflicts.length === 0) return;
    const lines = result.conflicts.map((x) => {
      const why =
        x.kind === "same-server"
          ? `the same server with different settings (${x.differs.map(displayArg).join(", ") || "see both files"})`
          : `a different server under the same namespace (${x.differs.map(displayArg).join(", ") || "see both files"})`;
      return `  "${displaySafe(x.namespace)}": kept ${labelOf(x.kept.clientId)}'s ${displayArg(x.kept.key)}; ${labelOf(x.dropped.clientId)}'s ${displayArg(x.dropped.key)} is NOT imported -- ${why}`;
    });
    printErr(
      `Conflicts (${result.conflicts.length}) -- two clients define one server differently. The first client's copy is kept, the other is NOT imported, and nothing is merged:\n${lines.join("\n")}\n` +
        "  To take the other copy instead, import that client on its own (`yaw-mcp import <client>`): it shows what would change and asks first.",
    );
  };

  const candidates = kept.map((k) => k.c);
  if (candidates.length === 0) {
    const skippedAny = sources.some((s) => s.unusable.length + s.notImportable.length + s.unresolvable.length > 0);
    print(
      skippedAny
        ? "\nNothing imported: every server found was skipped (see the reasons below)."
        : "\nNothing to import: none of those clients has a server beyond yaw-mcp's own entry.",
    );
    reportAllSkips();
    result.exitCode = anyFailed ? 1 : 0;
    return result;
  }

  const unpreviewed = await previewCandidates(candidates, home, warnOnce);
  const byNamespace = new Map<string, Kept[]>();
  for (const k of kept) byNamespace.set(k.c.plannedNamespace, [...(byNamespace.get(k.c.plannedNamespace) ?? []), k]);

  print("");
  print(`Servers to import (${candidates.length}):`);
  for (const k of kept) {
    const from = `from ${k.src.site.target.label}`;
    const also = k.alsoIn.length > 0 ? `; also in: ${k.alsoIn.map((s) => s.site.target.label).join(", ")}` : "";
    printCandidatePlan(k.c, k.src.site.target.label, print, `   (${from}${also})`);
  }
  reportAllSkips();
  for (const [ns, group] of byNamespace) {
    if (group.length < 2) continue;
    printErr(
      `warning: namespace collision -- ${group.map((k) => `${displayArg(k.c.key)} (${k.src.site.target.label})`).join(" and ")} both derive "${ns}", so only the last one imported keeps that namespace. Rename one in its client config and re-run, or edit the namespace in bundles.json.`,
    );
  }
  reportConflicts();

  const changing = candidates.filter((c) => c.changes !== undefined);
  const srcOf = new Map(kept.map((k) => [k.c, k.src] as const));
  const planServers = (list: readonly ImportCandidate[], landed: (c: ImportCandidate) => string): void => {
    result.servers = list.map((c) => ({
      namespace: landed(c),
      key: c.key,
      clientId: (srcOf.get(c) as ImportSource).site.target.clientId,
      action: c.replacing !== undefined ? "updated" : "added",
    }));
    result.launches = new Map(list.map((c) => [landed(c), { command: c.entry.command, args: c.entry.args }] as const));
  };

  if (opts.dryRun) {
    if (changing.length > 0) print("");
    for (const c of changing) {
      const how = opts.force ? "--force" : "a real run asks first, and off a terminal needs --force";
      print(`Would overwrite the "${displaySafe(c.plannedNamespace)}" entry in bundles.json (${how}):`);
      for (const d of c.changes ?? []) print(`  ${d}`);
    }
    const vault = await moveCredentialsToVault(vaultItems(candidates), vaultOptions(opts, home), print, printErr);
    result.secretsMoved = vault.wouldOffer;
    // The last candidate PLANNED onto each namespace, less any whose write
    // could not be previewed -- the single-client dry run's own prediction.
    const planned = new Map<string, ImportCandidate>();
    for (const c of candidates) if (!unpreviewed.has(c)) planned.set(c.plannedNamespace, c);
    planServers([...planned.values()], (c) => c.plannedNamespace);
    for (const src of sources) {
      const row = rowOf.get(src) as ImportAllClient;
      const mine = src.candidates.filter((c) => {
        const rep = sameAs.get(c) ?? c;
        return planned.get(rep.plannedNamespace) === rep;
      });
      row.imported = mine.map((c) => (sameAs.get(c) ?? c).plannedNamespace);
      if (mine.length === 0) continue;
      row.status = "imported";
      if (opts.deferOriginals) {
        // Named for the caller's preview; a dry run removes nothing.
        result.pendingOriginals.push({
          clientId: src.site.target.clientId,
          label: src.site.target.label,
          file: src.site.resolved.absolute,
          keys: mine.map((c) => c.key),
          remove: async () => ({ exitCode: 0, wrote: null, removed: [] }),
        });
      }
    }
    if (opts.removeOriginals && !opts.keepOriginals) {
      print(
        "\n--remove-originals is previewed one client at a time: `yaw-mcp import <client> --dry-run --remove-originals` names every key it would take out.",
      );
    }
    // A caller that runs more phases after this one (`yaw-mcp init`) closes
    // the dry run itself; this line mid-transcript would read as the end.
    if (!opts.deferOriginals) print("\n--- dry run: nothing was written ---");
    result.exitCode = anyFailed ? 1 : 0;
    return result;
  }

  const gate = await resolveBundleCollisions(changing, opts, home, print, printErr);
  if ("exitCode" in gate) {
    result.exitCode = gate.exitCode;
    result.stopped = gate.exitCode !== 2;
    return result;
  }
  const toWrite = candidates.filter((c) => !gate.declined.has(c));
  if (toWrite.length === 0) {
    print("\nNothing imported: every server was skipped, so bundles.json and the client configs are unchanged.");
    result.exitCode = anyFailed ? 1 : 0;
    return result;
  }

  const vault = await moveCredentialsToVault(vaultItems(toWrite), vaultOptions(opts, home), print, printErr);
  if (vault.exitCode !== 0) {
    printErr("yaw-mcp import: Cancelled. Nothing was written.");
    result.exitCode = vault.exitCode;
    result.stopped = true;
    return result;
  }
  result.secretsMoved = vault.moved;
  result.secretsUnmoved = vault.unmoved;

  const { written, results, updated } = await writeCandidates(toWrite, home, warnOnce, printErr);
  result.written = written;
  // The last writer of a namespace owns it -- see runImport.
  const owners = new Map<string, ImportedEntry>();
  for (const r of results) owners.set(r.landed, r);
  const imported = [...owners.values()];
  const overwritten = results.filter((r) => owners.get(r.landed) !== r);
  if (imported.length === 0) {
    printErr("yaw-mcp import: nothing was imported.");
    result.exitCode = 1;
    return result;
  }
  const landedOf = new Map(imported.map((r) => [r.candidate, r.landed] as const));
  planServers(
    imported.map((r) => r.candidate),
    (c) => landedOf.get(c) as string,
  );

  print("");
  print(
    `Imported ${imported.length} server${imported.length === 1 ? "" : "s"} into ${displaySafe(written[0] ?? "bundles.json")}${updated > 0 ? ` (${updated} updated, ${imported.length - updated} added)` : ""}.`,
  );
  const inactive = imported.filter((r) => r.candidate.inactive);
  if (inactive.length > 0) {
    const one = inactive.length === 1;
    print(
      `Imported inactive, because the client has ${one ? "it" : "them"} switched off: ${inactive.map((r) => r.landed).join(", ")}. ${one ? "It does" : "They do"} not load until turned on with \`yaw-mcp enable <namespace>\`.`,
    );
  }
  if (overwritten.length > 0) {
    const lost = overwritten
      .map((r) => {
        const winner = owners.get(r.landed)?.candidate.key ?? "";
        return `${displayArg(r.candidate.key)} -- "${r.landed}" went to ${displayArg(winner)}`;
      })
      .join(", ");
    printErr(
      `Not imported (another key that derives the same namespace overwrote it): ${lost}. Left in its client config so nothing is lost: rename one of them there and re-run, or add it by hand with \`yaw-mcp add\`.`,
    );
  }
  printPlainCredentialHints(imported, print);

  // ----- the originals, one client at a time ---------------------------------
  //
  // Each client's own keys, with single-client semantics: an identical copy
  // that was folded into another client's plan line is still THAT client's
  // original, and it launches it just the same.
  for (const src of sources) {
    const row = rowOf.get(src) as ImportAllClient;
    const mine: ImportedEntry[] = [];
    for (const c of src.candidates) {
      const landed = landedOf.get(sameAs.get(c) ?? c);
      if (landed !== undefined) mine.push({ candidate: c, landed });
    }
    row.imported = mine.map((r) => r.landed);
    if (mine.length === 0) continue;
    row.status = "imported";
    const { target, resolved } = src.site;
    const run = (o: ImportCommandOptions, p: (s?: string) => void, pe: (s: string) => void, deferred = false) =>
      handleOriginals(src, mine, o, home, appData, p, pe, deferred);
    if (opts.deferOriginals) {
      result.pendingOriginals.push({
        clientId: target.clientId,
        label: target.label,
        file: resolved.absolute,
        keys: mine.map((r) => r.candidate.key),
        remove: (o) => {
          const o2 = o.out ?? createStreamWriter(process.stdout);
          const e2 = o.err ?? createStreamWriter(process.stderr);
          return run(
            o,
            (s = "") => o2(`${s}\n`),
            (s) => e2(`${s}\n`),
            true,
          );
        },
      });
      continue;
    }
    print("");
    print(`-- ${target.label} --`);
    const outcome = await run(opts, print, printErr);
    if (outcome.wrote !== null) {
      result.written.push(outcome.wrote);
      result.originalsRemoved.push({ clientId: target.clientId, file: outcome.wrote, keys: outcome.removed });
    }
    if (outcome.exitCode !== 0) {
      // Ctrl+C at a client's removal question ends the run there, as it ends
      // an `install --all`: the clients after it are not asked.
      result.exitCode = outcome.exitCode;
      return result;
    }
  }
  result.exitCode = anyFailed ? 1 : 0;
  return result;
}
