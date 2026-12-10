// `yaw-mcp set <slug-or-namespace> <key=value> ...`, plus the `enable` /
// `disable` sugar over `isActive`.
//
// WHY THIS EXISTS. Until now nothing could change a per-server field from the
// CLI: `add` writes an entry, `remove` deletes one, and everything between was
// a hand edit of ~/.yaw-mcp/bundles.json -- a file `add`/`remove` then rewrite
// wholesale, dropping the comments the user put there. Two `add` output
// branches said so outright ("Set it to true there to enable it"), because
// there was no verb to point at.
//
// WHY IT DOES NOT USE THE EXISTING WRITE PATH. upsertUserBundle and
// removeUserBundle serialize the whole file with JSON.stringify, which is a
// LOSSY REWRITE: comments and unknown top-level keys go. That is an accepted
// trade for add/remove, which change what the file CONTAINS. `set` changes one
// field of one entry, so the same trade would mean losing a user's annotations
// to flip a boolean. It splices instead, through editJsoncPath.
//
// WHAT IS SETTABLE, AND WHY THE LIST IS SHORT. isActive, pinned, runtime,
// connectTimeoutMs, description and individual env keys. Not namespace,
// command, args, url, transport or type: those decide WHICH PROGRAM yaw-mcp
// spawns as the user, and they belong to `add`/`remove` or to a deliberate
// edit, not to a one-line set whose argument lands in shell history.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { atomicWriteFile } from "./atomic-write.js";
import { ENV_KEY_RE } from "./catalog.js";
import { editJsoncPath, parseJsonc } from "./jsonc.js";
import {
  deriveNamespace,
  findShadowingProjectBundles,
  HTTP_HEADER_NAME_RE,
  isRemoteEntry,
  isUserGlobalBundlesPath,
  jsonErrorLocation,
  localBundlesPath,
  namespacesForStoredIdentity,
  ProjectRegrantError,
  projectShadowFor,
  RESERVED_HEADER_NAMES,
  rawIsTrusted,
  regrantWritten,
  resolveProjectBundlesTarget,
  STORED_TARGET_RE,
  serializeBundleWrite,
  withBundlesLock,
} from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import { userConfigDir } from "./paths.js";
import { askYesNo, isInteractivePrompt, QUESTION_CANCELLED } from "./readline-question.js";
import { runSecrets } from "./secrets-cmd.js";
import { type RecoveryState, SECRET_NAME_RE, SECRET_REF_RE } from "./secrets-vault.js";
import { MAX_TIMEOUT_MS } from "./timeouts.js";
// The shadow note prints a path straight off the filesystem walk, like the
// one `add` prints -- same neutering, imported from the same place.
import { displaySafe } from "./trust-cmd.js";
import type { UpstreamServerConfig } from "./types.js";

export const SET_USAGE = `Usage: yaw-mcp set <slug-or-namespace> <key=value> [<key=value> ...] [flags]
       yaw-mcp set <slug-or-namespace> env.KEY --secret [--secret-name NAME] [--stdin] [--no-recovery] [flags]
       yaw-mcp set <slug-or-namespace> headers.NAME --secret [--scheme WORD] [--secret-name NAME] [--stdin] [flags]

  Change per-server fields in your local ~/.yaw-mcp/bundles.json without
  hand-editing it. Only the entry you name is rewritten -- comments,
  formatting and every other entry keep their bytes.

  <slug-or-namespace> is the catalog slug the server was added with (e.g.
  "brave-search"), its namespace as shown by \`yaw-mcp list\` (e.g.
  "bravesearch"), or its NAME from that same listing (e.g. "Brave Search") --
  the same target \`yaw-mcp remove\` takes. The name is the handle an imported
  server has, since it carries no catalog slug.

Settable keys:
  isActive=true|false   Load this server, or keep it out of the set.
                        \`yaw-mcp enable\` / \`disable\` is the same edit.
  pinned=true|false     Exempt this server from the idle reaper, which
                        otherwise unloads an upstream that has sat through
                        ~10 tool calls aimed elsewhere. Worth setting on a
                        server that is expensive to START (a browser, a
                        language server, anything that indexes on boot),
                        where the re-spawn costs more than the memory.
                        Pinning keeps a LOADED server loaded; it does not
                        pre-load one. Default false.
  runtime=oam|node      Host this server on the oam runtime, or keep it on
                        node/npx. \`runtime=\` clears it, restoring the machine
                        default (see YAW_MCP_DEFAULT_RUNTIME).
  connectTimeoutMs=<n>  Whole milliseconds to wait for this server's MCP
                        handshake, overriding MCP_CONNECT_TIMEOUT.
                        \`connectTimeoutMs=\` clears it.
  description=<text>    Free text the ranker reads when routing. Stored
                        verbatim, so \`description=true\` stores the word.
                        \`description=\` clears it.
  env.KEY=<value>       Set ONE environment variable, leaving the rest of this
                        server's env alone. \`env.KEY=\` REMOVES that variable.
                        A stored value does not come back either way, so
                        REPLACING one is confirmed on a TTY just as clearing it
                        is. For a real credential, use \`env.KEY --secret\`
                        below instead: the vault resolves it at launch and
                        only the reference is written.
                        Local (stdio) servers only -- a remote server spawns no
                        process, so its credentials live in "headers" and this
                        key is refused on one: use headers.NAME there.
  headers.NAME=<value>  Set ONE HTTP header on a REMOTE server, leaving its
                        other headers alone. \`headers.NAME=\` REMOVES that
                        header. Replacing or clearing a stored value is
                        confirmed exactly as for env.KEY. The name is matched
                        without regard to case against the headers already
                        stored, so \`headers.authorization=\` edits a stored
                        "Authorization" rather than adding a second one. The
                        name and value take the rules \`add --header\` applies
                        (a header-name token, not one the MCP transport sets,
                        no newline or NUL in the value). Remote servers only --
                        a local server sends no headers, and this key is
                        refused on one. For a real credential, use
                        \`headers.NAME --secret\` below.
  env.KEY --secret      Store a credential in the encrypted vault and point
                        env.KEY at it, in one step. The value is read the way
                        \`yaw-mcp secrets set\` reads it: a no-echo prompt at
                        a terminal, or a piped stdin read whole -- never from
                        argv, so \`env.KEY=<value> --secret\` is refused. The
                        vault entry is named, in order:
                          1. --secret-name NAME, when given;
                          2. the NAME env.KEY already references, when its
                             value is exactly '\${secret:NAME}' (so re-running
                             rotates the same entry);
                          3. otherwise <namespace>_<KEY>, lowercased -- e.g.
                             \`set gh env.GITHUB_TOKEN --secret\` stores
                             "gh_github_token". Two keys can derive one name
                             (GITHUB_TOKEN and github_token; namespace "a_b"
                             with KEY C and "a" with B_C), so a derived name
                             another env value or header in bundles.json
                             already references is refused: pass
                             --secret-name.
                        Then env.KEY='\${secret:NAME}' is written to the entry.
                        A vault name that already exists is REPLACED
                        (confirmed on a TTY; scripted runs proceed and say
                        "Replaced"). Takes exactly this one argument.
  headers.NAME --secret The same one step for a remote server's header: the
                        value goes to the vault (never argv) and the header
                        is written as the reference. Only the credential is
                        stored, never the scheme in front of it: with
                        --scheme Bearer the header becomes
                        'Bearer \${secret:NAME}'; without --scheme a stored
                        value that already starts "Bearer ", "Basic " or
                        "Token " keeps that scheme, and anything else gets
                        the bare '\${secret:NAME}' (right for X-Api-Key and
                        its kind). So type the token alone at the prompt.
                        The vault entry is named by the same three rules,
                        e.g. \`set linear headers.Authorization --secret\`
                        stores "linear_authorization".

  Every other key is refused, including namespace, command, args, url,
  transport and type: those decide which program yaw-mcp spawns as you, and
  they belong to \`yaw-mcp add\` / \`remove\` or a deliberate edit of
  bundles.json, not to a one-line set. A value lands in your shell history
  and process argv like any argument.

Flags:
  --force, -y, --yes  Skip the confirmation for an edit that destroys a stored
                      env or header value -- a clear, or an overwrite. Required when
                      stdin or stdout is not a TTY. With --secret it also
                      skips the vault's replace confirmation, never the
                      vault passphrase.
  --secret            See env.KEY --secret and headers.NAME --secret above.
  --secret-name NAME  The vault entry name for --secret (letters, digits,
                      "_", "." or "-").
  --scheme WORD       With headers.NAME --secret: the auth scheme written in
                      front of the reference (Bearer, Basic, Token, ...).
  --stdin             With --secret: read the value from stdin whole even at
                      a terminal, instead of the no-echo prompt.
  --no-recovery       With --secret, when the store creates the vault:
                      create it WITHOUT a recovery code (yaw-mcp secrets set
                      --no-recovery). Ignored when the vault exists.
  --json              Emit the result as JSON. env and header values are never
                      printed.
                      A refused or declined confirmation emits an
                      {"ok":false,...} envelope on stderr, so a script never
                      has to read prose to tell why nothing was written.
  --project           Edit the project's .yaw-mcp/bundles.json (the nearest
                      one at or above the current directory) instead of
                      yours. A file that was trusted before the edit stays
                      trusted; one that was not still needs \`yaw-mcp trust\`.
                      That file is usually committed: use --secret, not a
                      literal value, for a credential.
`;

export const ENABLE_USAGE = `Usage: yaw-mcp enable <slug-or-namespace> [--json] [--project]

  Mark a server in ~/.yaw-mcp/bundles.json loadable ("isActive": true).
  Exactly \`yaw-mcp set <slug-or-namespace> isActive=true\`, and it takes the
  same target \`yaw-mcp remove\` does. Comments in the file survive.
  --project edits the project's .yaw-mcp/bundles.json instead of yours.
`;

export const DISABLE_USAGE = `Usage: yaw-mcp disable <slug-or-namespace> [--json] [--project]

  Keep a server in ~/.yaw-mcp/bundles.json out of the loaded set
  ("isActive": false) without removing it -- the entry, and any env value
  stored on it, stay put. Exactly \`yaw-mcp set <slug-or-namespace>
  isActive=false\`. Re-enable with \`yaw-mcp enable\`. Comments survive.
  --project edits the project's .yaw-mcp/bundles.json instead of yours. It
  disables an entry that file has; it does not turn off one of your own
  servers for the project (that is a {"namespace": ..., "disabled": true}
  entry in a project file that says "extends": "user").
`;

// The target shape is STORED_TARGET_RE (local-bundles.ts), the same constant
// `remove` gates on, and applied at the same point in the flow: only AFTER
// the identity lookup has failed, so an entry whose stored display NAME is
// the target still resolves (see runSet).

/** Scalar fields a `set` may touch. Deliberately not a superset of
 *  validateEntry's whitelist -- see the module header on why the launch
 *  fields are excluded. */
const SETTABLE_SCALARS = new Set(["isActive", "pinned", "runtime", "connectTimeoutMs", "description"]);

export interface SetCommandOptions {
  target?: string;
  /** Raw `key=value` arguments, in the order the user gave them. */
  assignments?: string[];
  json?: boolean;
  force?: boolean;
  /** `env.KEY --secret`: the one assignment is a bare `env.KEY`, its value
   *  goes to the vault and the entry gets the `${secret:NAME}` reference. */
  secret?: boolean;
  /** `--secret-name NAME`; derived when absent (see secretNameFor). */
  secretName?: string;
  /** `--scheme WORD`, only with `headers.NAME --secret`: the auth scheme
   *  written in front of the `${secret:NAME}` reference. */
  scheme?: string;
  /** `--stdin`: runSecrets's `fromStdin` -- read the value from stdin whole
   *  even at a terminal. Only with --secret. */
  fromStdin?: boolean;
  /** `--no-recovery`: runSecrets's `noRecovery` -- a vault this store
   *  creates gets no recovery code. Only with --secret. */
  noRecovery?: boolean;
  /** The vault passphrase, handed to runSecrets as its embedder/test hook.
   *  The CLI parser never sets it: the env var or the TTY prompt does. */
  passphrase?: string;
  /** `--project`: edit the project's .yaw-mcp/bundles.json instead of the
   *  user-global file, re-granting its trust as `add --project` does. */
  project?: boolean;
  home?: string;
  /** Where the project file is looked for: under --project the file to edit,
   *  otherwise the one a user-global edit may be shadowed by (a project
   *  bundles.json replaces the user file on load -- wholly, or per namespace
   *  under "extends": "user"). */
  cwd?: string;
  /** Passed explicitly to the shadow check rather than defaulted inside it:
   *  the verdict is trust-aware and YAW_MCP_TRUST_PROJECT is the documented
   *  bypass, so reading process.env there would answer for a different
   *  environment than the one this command was told to run under. */
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Test seams, mirroring RemoveCommandOptions. */
  isTTY?: boolean;
  promptAnswer?: string;
  /** `stderr` is where the vault prompts of `--secret --json` are shown
   *  (runSecrets writes them there so stdout stays the document); forwarded
   *  to runSecrets with stdin / stdout. Unset, runSecrets uses process.stderr. */
  io?: {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    stderr?: NodeJS.WritableStream;
    terminal?: boolean;
  };
  /** The verb the USER typed, for the message prefix. `enable` and `disable`
   *  are sugar that delegates to runSet, and every diagnostic here used to say
   *  `yaw-mcp set:` -- so `yaw-mcp enable nosuch` reported a failure of a
   *  command the user never ran. Defaults to "set", which is what a direct
   *  `yaw-mcp set` invocation (and any caller that omits it) gets. */
  verb?: "set" | "enable" | "disable";
}

export interface SetCommandResult {
  exitCode: number;
  written: string[];
}

/** The two per-server fields that are a map of name -> string: a local
 *  server's `env`, a remote server's `headers`. One assignment edits ONE key
 *  of one of them, and every step below (the shape guards, the projection,
 *  the destroy confirmation, the splice) is the same code for both. */
type MapField = "env" | "headers";

function isMapField(field: string): field is MapField {
  return field === "env" || field === "headers";
}

/** `env.KEY` -> ["env", "KEY"], `headers.NAME` -> ["headers", "NAME"], else
 *  null. The text after the prefix is returned as written, unvalidated. */
function splitMapKey(raw: string): [MapField, string] | null {
  if (raw.startsWith("env.")) return ["env", raw.slice(4)];
  if (raw.startsWith("headers.")) return ["headers", raw.slice(8)];
  return null;
}

/** Why a header name (and value, when one is given) cannot be stored, or
 *  null. The loader's own name rule and reserved set (local-bundles.ts) and
 *  the value rule `add --header` applies (parseHeaderFlag in
 *  local-add-cmd.ts): a name the loader drops on every load, or a value
 *  Node's Headers throws on, is refused while the user is still looking at
 *  the command. */
function headerProblem(name: string, value: string | undefined): string | null {
  if (!HTTP_HEADER_NAME_RE.test(name)) return `${JSON.stringify(name)} is not a valid HTTP header name.`;
  if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) {
    return `${name} is set by the MCP transport and cannot be overridden.`;
  }
  if (value !== undefined && /[\r\n\0]/.test(value)) return `the ${name} value contains a newline or NUL.`;
  return null;
}

/** One requested edit, parsed but not yet applied. */
interface Assignment {
  /** "isActive" | "pinned" | "runtime" | "connectTimeoutMs" | "description" | "env" | "headers" */
  field: string;
  /** Present only for env / headers: the variable or header name. For a
   *  header it is re-spelled to the STORED name's case by locateEntry. */
  key?: string;
  /** The value to write, or undefined to CLEAR the field. */
  value?: string | number | boolean;
  /** The literal the user typed, for error text. */
  raw: string;
}

export function parseSetArgs(
  argv: string[],
): { ok: true; options: SetCommandOptions } | { ok: false; error: string; help?: boolean } {
  const opts: SetCommandOptions = { assignments: [] };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--force" || a === "-y" || a === "--yes") opts.force = true;
    else if (a === "--secret") opts.secret = true;
    else if (a === "--stdin") opts.fromStdin = true;
    else if (a === "--no-recovery") opts.noRecovery = true;
    else if (a === "--project") opts.project = true;
    else if (a === "--scheme") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("-")) {
        return { ok: false, error: `yaw-mcp set: --scheme requires a word (Bearer, Basic, Token, ...).\n${SET_USAGE}` };
      }
      opts.scheme = v;
    } else if (a === "--secret-name") {
      const v = argv[++i];
      // A following flag is a MISSING name, not a vault entry called "--json"
      // -- the rule `secrets --value` applies to the same mistake.
      if (v === undefined || v.startsWith("-")) {
        return { ok: false, error: `yaw-mcp set: --secret-name requires a name.\n${SET_USAGE}` };
      }
      opts.secretName = v;
    }
    // help:true so the dispatcher routes usage to STDOUT and exits 0. Without
    // it, `yaw-mcp set --help` printed to stderr and exited 2 -- a help request
    // answered as an error.
    else if (a === "--help" || a === "-h") return { ok: false, error: SET_USAGE, help: true };
    else if (a.startsWith("-")) return { ok: false, error: `Unknown flag: ${a}\n${SET_USAGE}` };
    else positional.push(a);
  }
  if (positional.length === 0) return { ok: false, error: SET_USAGE };
  opts.target = positional[0];
  opts.assignments = positional.slice(1);
  if (opts.assignments.length === 0) {
    return {
      ok: false,
      error: `yaw-mcp set: nothing to set -- pass at least one key=value${opts.secret ? " (or env.KEY / headers.NAME with --secret)" : ""}.\n${SET_USAGE}`,
    };
  }
  // Checked HERE, before any prompt, as well as in runSet (the backstop for
  // a programmatic caller): a refusal after the passphrase and the value
  // prompt would cost the user both to hear the argument was never valid.
  const secretError = checkSecretArgs(opts);
  if (secretError) return { ok: false, error: secretError };
  return { ok: true, options: opts };
}

/** Why a `--secret` / `--secret-name` invocation is malformed, or null when it
 *  is fine (or not one). The value of a --secret write never comes from argv
 *  -- it would land in shell history and `ps`, the leak the vault exists to
 *  close -- so an inline `=value` is refused rather than stored. */
function checkSecretArgs(opts: SetCommandOptions): string | null {
  if (opts.secretName !== undefined && !opts.secret) {
    return "yaw-mcp set: --secret-name only applies with --secret.";
  }
  if (opts.fromStdin && !opts.secret) {
    return "yaw-mcp set: --stdin only applies with --secret -- a plain value is given as key=value.";
  }
  if (opts.noRecovery && !opts.secret) {
    return "yaw-mcp set: --no-recovery only applies with --secret (it is about the vault the secret is stored in).";
  }
  if (opts.scheme !== undefined && !opts.secret) {
    return "yaw-mcp set: --scheme only applies with headers.NAME --secret -- a plain header takes its scheme in the value (headers.NAME='Bearer <value>').";
  }
  if (!opts.secret) return null;
  const assignments = opts.assignments ?? [];
  if (assignments.length !== 1) {
    return `yaw-mcp set: --secret takes exactly one env.KEY or headers.NAME (got ${assignments.length} ${assignments.length === 1 ? "argument" : "arguments"}) -- set other fields in a separate run.`;
  }
  const raw = assignments[0];
  const split = splitMapKey(raw);
  if (split === null) {
    return `yaw-mcp set: --secret applies to an env.KEY or a headers.NAME only (got "${raw}").`;
  }
  if (raw.includes("=")) {
    return `yaw-mcp set: --secret reads the value from a prompt or stdin, never from the command line -- pass "${raw.slice(0, raw.indexOf("="))}" without "=<value>".`;
  }
  const [field, key] = split;
  if (field === "env" && !ENV_KEY_RE.test(key)) {
    return `yaw-mcp set: "${key}" is not a valid environment variable name (letters, digits and underscores, not starting with a digit).`;
  }
  if (field === "headers") {
    const problem = headerProblem(key, undefined);
    if (problem !== null) return `yaw-mcp set: ${problem}`;
  }
  if (opts.scheme !== undefined) {
    if (field !== "headers") {
      return "yaw-mcp set: --scheme only applies with headers.NAME --secret -- an env value has no auth scheme.";
    }
    // One token, as RFC 7235 spells an auth scheme: anything else (a space, a
    // newline) would be written into the header in front of the reference.
    if (!/^[A-Za-z][A-Za-z0-9._~+-]*$/.test(opts.scheme)) {
      return `yaw-mcp set: invalid --scheme "${opts.scheme}" -- one word, such as Bearer, Basic or Token.`;
    }
  }
  if (opts.secretName !== undefined && !SECRET_NAME_RE.test(opts.secretName)) {
    return `yaw-mcp set: invalid secret name "${opts.secretName}" -- use letters, digits, "_", "." or "-" only.`;
  }
  return null;
}

/** `${secret:NAME}` and nothing else, anchored. Built from SECRET_REF_RE's
 *  own source rather than re-spelling the name class. */
const WHOLE_SECRET_REF_RE = new RegExp(`^${SECRET_REF_RE.source}$`);

/** The vault entry name for `env.KEY --secret`, by the rule SET_USAGE
 *  documents: an explicit --secret-name; else the name env.KEY already
 *  references, so a second run ROTATES that entry instead of minting a new
 *  one and orphaning the old; else `<namespace>_<key>` lowercased. That last
 *  one is qualified by the key even when the server has a single credential:
 *  a rule that keyed on how many credentials the entry carries would name the
 *  same key differently after a sibling was added. Null when the derived
 *  name is not a valid vault name (a hand-written namespace can carry
 *  anything) -- the caller asks for --secret-name. */
export function secretNameFor(
  explicit: string | undefined,
  stored: unknown,
  namespace: string,
  key: string,
): string | null {
  if (explicit !== undefined) return explicit;
  if (typeof stored === "string") {
    const m = WHOLE_SECRET_REF_RE.exec(stored);
    if (m) return m[1];
  }
  const derived = `${namespace}_${key}`.toLowerCase();
  return SECRET_NAME_RE.test(derived) ? derived : null;
}

/** Every OTHER place in bundles.json that already references `ref`, as
 *  "<namespace> env.KEY" / "<namespace> header NAME". A derived name is not
 *  one-to-one -- GITHUB_TOKEN and github_token on one server, or namespace
 *  "a_b" + KEY C and "a" + KEY B_C, lowercase to the same name -- and a
 *  scripted replace proceeds without asking, so storing under a derived name
 *  something else points at would silently swap that credential too. */
function otherReferences(
  rawText: string,
  ref: string,
  namespace: string,
  key: string,
  ownField: MapField = "env",
): string[] {
  let servers: unknown;
  try {
    servers = (parseJsonc(rawText) as { servers?: unknown } | null)?.servers;
  } catch {
    return [];
  }
  if (!Array.isArray(servers)) return [];
  const found: string[] = [];
  for (const s of servers) {
    if (!s || typeof s !== "object") continue;
    const ns = String((s as { namespace?: unknown }).namespace);
    for (const [field, label] of [
      ["env", "env."],
      ["headers", "header "],
    ] as const) {
      const map = (s as Record<string, unknown>)[field];
      if (!map || typeof map !== "object" || Array.isArray(map)) continue;
      for (const [k, v] of Object.entries(map)) {
        // The key being written is not "another" reference -- and it is THIS
        // field's key: env.TOKEN and a header named TOKEN are two places.
        if (field === ownField && ns === namespace && k === key) continue;
        if (typeof v === "string" && v.includes(ref)) found.push(`${ns} ${label}${k}`);
      }
    }
  }
  return found;
}

/** `enable` / `disable` take a TARGET and no assignment -- the verb IS the
 *  assignment. They cannot share parseSetArgs, which requires at least one
 *  `key=value` and so rejected every legitimate invocation of both verbs.
 *  They keep their own usage text for the same reason: SET_USAGE documents an
 *  argument these do not take. */
export function parseToggleArgs(
  argv: string[],
  enabled: boolean,
): { ok: true; options: SetCommandOptions & { enabled: boolean } } | { ok: false; error: string; help?: boolean } {
  const usage = enabled ? ENABLE_USAGE : DISABLE_USAGE;
  const verb = enabled ? "enable" : "disable";
  const opts: SetCommandOptions & { enabled: boolean } = { enabled, assignments: [] };
  const positional: string[] = [];
  for (const a of argv) {
    if (a === "--json") opts.json = true;
    else if (a === "--project") opts.project = true;
    else if (a === "--help" || a === "-h") return { ok: false, error: usage, help: true };
    else if (a.startsWith("-")) return { ok: false, error: `Unknown flag: ${a}\n${usage}` };
    else positional.push(a);
  }
  if (positional.length === 0) return { ok: false, error: usage };
  if (positional.length > 1) {
    return {
      ok: false,
      error: `yaw-mcp ${verb}: expected exactly one server, got ${positional.length}.\n${usage}`,
    };
  }
  opts.target = positional[0];
  return { ok: true, options: opts };
}

/** Parse one `key=value`, deciding the TYPE from the FIELD rather than from
 *  the shape of the text. `description=true` stores the word "true"; a bare
 *  `isActive=true` is a boolean. Guessing from the text would make the two
 *  disagree. */
function parseAssignment(raw: string): { ok: true; value: Assignment } | { ok: false; error: string } {
  const eq = raw.indexOf("=");
  if (eq <= 0) {
    return { ok: false, error: `yaw-mcp set: "${raw}" is not a key=value pair.` };
  }
  const key = raw.slice(0, eq);
  const text = raw.slice(eq + 1);

  if (key.startsWith("env.")) {
    const name = key.slice(4);
    if (name === "") return { ok: false, error: `yaw-mcp set: "${raw}" names no environment variable.` };
    // The same shell-identifier rule `add --env` applies (ENV_KEY_RE): this
    // accepted any non-empty name, so `set gh env.9X=1` and `env.A-B=1` wrote
    // keys no shell can export, which then rode along to the spawn env.
    if (!ENV_KEY_RE.test(name)) {
      return {
        ok: false,
        error: `yaw-mcp set: "${name}" is not a valid environment variable name (letters, digits and underscores, not starting with a digit).`,
      };
    }
    // Trimmed, and a blank means CLEAR rather than "store an empty string":
    // the loader drops blank env values anyway, so storing one would write a
    // key that can never take effect.
    const trimmed = text.trim();
    return { ok: true, value: { field: "env", key: name, value: trimmed === "" ? undefined : trimmed, raw } };
  }

  if (key.startsWith("headers.")) {
    const name = key.slice(8);
    if (name === "") return { ok: false, error: `yaw-mcp set: "${raw}" names no header.` };
    // Trimmed, and a blank CLEARS, as for env: `add --header` refuses a blank
    // value because it has no other meaning there; here it is the one way to
    // take a header back out.
    const trimmed = text.trim();
    const problem = headerProblem(name, trimmed === "" ? undefined : trimmed);
    if (problem !== null) return { ok: false, error: `yaw-mcp set: ${problem}` };
    return { ok: true, value: { field: "headers", key: name, value: trimmed === "" ? undefined : trimmed, raw } };
  }

  if (!SETTABLE_SCALARS.has(key)) {
    return {
      ok: false,
      error: `yaw-mcp set: "${key}" is not settable. Settable: isActive, pinned, runtime, connectTimeoutMs, description, env.KEY, headers.NAME.`,
    };
  }

  // isActive and pinned are the two booleans, and they take the same argument
  // shape for the same reason: absent already MEANS one of the two values
  // (isActive absent = true, pinned absent = false), so there is no third state
  // for a `key=` clear to express. The default each one falls back to is the
  // caller's business -- see the `current` computation in runSet.
  if (key === "isActive" || key === "pinned") {
    if (text === "true") return { ok: true, value: { field: key, value: true, raw } };
    if (text === "false") return { ok: true, value: { field: key, value: false, raw } };
    return { ok: false, error: `yaw-mcp set: ${key} must be exactly "true" or "false" (got "${text}").` };
  }

  if (key === "runtime") {
    if (text === "") return { ok: true, value: { field: key, value: undefined, raw } };
    if (text === "oam" || text === "node") return { ok: true, value: { field: key, value: text, raw } };
    return { ok: false, error: `yaw-mcp set: runtime must be "oam" or "node" (got "${text}").` };
  }

  if (key === "connectTimeoutMs") {
    if (text === "") return { ok: true, value: { field: key, value: undefined, raw } };
    if (!/^[0-9]+$/.test(text)) {
      return {
        ok: false,
        error: `yaw-mcp set: connectTimeoutMs must be a whole number of milliseconds (got "${text}").`,
      };
    }
    const n = Number(text);
    // Refused rather than accepted-and-clamped: the connect path silently caps
    // at MAX_TIMEOUT_MS, so writing a larger value would store a number the
    // spawn then quietly replaces.
    if (n < 1 || n > MAX_TIMEOUT_MS) {
      return { ok: false, error: `yaw-mcp set: connectTimeoutMs must be in 1..${MAX_TIMEOUT_MS} (got ${n}).` };
    }
    return { ok: true, value: { field: key, value: n, raw } };
  }

  // description: verbatim, untrimmed. A blank clears it.
  return { ok: true, value: { field: "description", value: text === "" ? undefined : text, raw } };
}

function render(value: unknown): string {
  return value === undefined ? "unset" : JSON.stringify(value);
}

/** English for the SHAPE of a value read out of the user's file, for an error
 *  about a field whose type is wrong. `typeof` alone calls null and an array
 *  "object", and those two are exactly the shapes a hand edit produces -- the
 *  reader needs to know WHICH one to go fix.
 *
 *  Never called with undefined: both callers have already ruled an absent
 *  field out. Not client-config-values.ts's describeValueShape (the
 *  install/doctor wording), which says more about a value than an error here
 *  needs: it counts an array's elements ("an array of 3", "an empty array")
 *  and its `a ${t}` fallback calls an object "a object". */
function describeFieldShape(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  const t = typeof value;
  return t === "object" ? "an object" : `a ${t}`;
}

export async function runSet(opts: SetCommandOptions): Promise<SetCommandResult> {
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => err(`${s}\n`);

  const verb = opts.verb ?? "set";

  const target = opts.target ?? "";
  // Shape-gated below, AFTER the file has been read, for the reason `remove`
  // gives at the same spot: a display name can carry spaces, capitals and dots
  // and is the only identity an imported server has, so refusing on shape
  // first would make every one of them unsettable. An empty target is refused
  // here, before any read -- nothing on disk answers to "".
  //
  // `verb`, not a hardcoded "set": this runner also serves `enable` and
  // `disable`, and naming a command the user did not type sends them reading
  // the wrong --help.
  if (target === "") {
    printErr(`yaw-mcp ${verb}: "${target}" is not a valid server name.`);
    return { exitCode: 2, written: [] };
  }

  // A --secret run's one argument is a bare `env.KEY`, which parseAssignment
  // would refuse as "not a key=value pair" -- so it is checked by its own rule
  // and turned into an assignment once the vault name is known.
  const secretError = checkSecretArgs(opts);
  if (secretError) {
    printErr(secretError);
    return { exitCode: 2, written: [] };
  }

  const assignments: Assignment[] = [];
  for (const raw of opts.secret ? [] : (opts.assignments ?? [])) {
    const parsed = parseAssignment(raw);
    if (!parsed.ok) {
      printErr(parsed.error);
      return { exitCode: 2, written: [] };
    }
    assignments.push(parsed.value);
  }

  const home = opts.home ?? homedir();
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  // The file this run edits: the user's, or under --project the project's.
  // Never created here -- `set` changes entries, `add` makes them.
  const file = await resolveProjectBundlesTarget(opts.project === true, home, cwd, env);
  if ("error" in file) {
    printErr(`yaw-mcp ${verb}: ${displaySafe(file.error)}`);
    return { exitCode: 1, written: [] };
  }
  const path = file.path;
  if (!existsSync(path)) {
    printErr(
      file.configDir !== undefined
        ? `yaw-mcp ${verb}: ${path} does not exist. Add a server to it with \`yaw-mcp add <slug> --project\`.`
        : `yaw-mcp ${verb}: no servers configured yet (${path} does not exist). Add one with \`yaw-mcp add <slug>\`.`,
    );
    return { exitCode: 1, written: [] };
  }

  const ctx: SetContext = { verb, target, path, home, cwd, env, configDir: file.configDir, print, printErr, err };
  if (opts.secret) return runSetSecret(opts, ctx);

  // The refusals and the [y/N] confirmation run OUTSIDE the lock, the order
  // runSetSecret documents: other writers give up on the lock after
  // BUNDLES_LOCK_WAIT_MS, and a human answering a prompt takes longer. Holding
  // it across the question made every concurrent `add`/`remove` (and the Yaw
  // app's writer) fail with advice to delete the lock file.
  const pre = await locateEntry(ctx, assignments);
  if (!pre.ok) return pre.result;
  const preProjected = projectEnv(ctx, pre, assignments);
  if (!preProjected.ok) return preProjected.result;
  const refused = await confirmDestructive(opts, ctx, pre, preProjected.maps, assignments);
  if (refused) return refused;

  // Both serializers the write-path header in local-bundles.ts names: the
  // in-process chain (serializeBundleWrite) and the cross-process lock. The
  // lock alone left `set` able to interleave with an in-process upsert --
  // real for an embedded caller or a test that runs the verbs back to back.
  return serializeBundleWrite(() =>
    withBundlesLock(
      home,
      async () => {
        // Re-read under the lock: the write splices into THIS text, never the
        // pre-prompt one, so another writer's update cannot be lost.
        const loc = await locateEntry(ctx, assignments);
        if (!loc.ok) return loc.result;
        // Compare against the pre-lock read, which the [y/N] prompt (when one
        // ran -- not under --force, nor when nothing is destroyed) was based on.
        // If another writer changed a targeted map value since, refuse rather
        // than overwrite a value this run never looked at -- compared by JSON text, as
        // runSetSecret does, since a non-string value is a fresh object per parse.
        const changedKeys = [
          ...new Set(assignments.filter((a) => isMapField(a.field)).map((a) => `${a.field}.${a.key as string}`)),
        ].filter((label) => {
          const [field, key] = splitMapKey(label) as [MapField, string];
          return JSON.stringify(storedMap(loc, field)[key]) !== JSON.stringify(storedMap(pre, field)[key]);
        });
        if (changedKeys.length > 0) {
          const what = changedKeys.join(", ");
          const error = `${what} on "${pre.namespace}" changed in ${path} since it was read -- nothing was written; re-run to apply.`;
          if (opts.json) printErr(JSON.stringify({ ok: false, error, path, namespace: pre.namespace }));
          else printErr(`yaw-mcp ${verb}: ${error}`);
          return { exitCode: 1, written: [] };
        }
        const projected = projectEnv(ctx, loc, assignments);
        if (!projected.ok) return projected.result;
        return applyAssignments(opts, ctx, loc, assignments);
      },
      // The lock beside the file being edited: the project's under --project,
      // never nested with the user-global one.
      ctx.configDir,
    ),
  );
}

/** What every phase of a `set` run shares: who is asking, about what, where
 *  the file is, and the two sinks. */
interface SetContext {
  verb: "set" | "enable" | "disable";
  target: string;
  path: string;
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Set under --project: the project's `.yaw-mcp/`, whose bundles.json is
   *  `path`. It is the lock directory and what makes the write re-grant. */
  configDir?: string;
  print: (s?: string) => void;
  printErr: (s: string) => void;
  /** The raw stderr sink, for runSecrets, whose lines carry their own newline. */
  err: (s: string) => void;
}

/** The entry a run resolved to, read straight off the file. */
interface LocatedEntry {
  ok: true;
  /** The exact bytes read. The trust verdict of a --project edit is taken on
   *  these, never on `rawText` re-encoded: a utf8 round trip is lossy for
   *  invalid sequences, and the pin is over bytes. */
  rawBytes: Buffer;
  rawText: string;
  idx: number;
  entry: Record<string, unknown>;
  namespace: string;
  /** PROTOTYPE-LESS copy of the entry's env -- see the note where it is built. */
  originalEnv: Record<string, unknown>;
  /** The same for the entry's headers, prototype-less for the same reason. */
  originalHeaders: Record<string, unknown>;
  /** Whether the edited file is a project file that says `"extends": "user"`.
   *  `disabled` is a tombstone ONLY then (see warnDisabledIgnored); anywhere
   *  else it is an ordinary key the loader ignores with a warning. */
  extendsUser: boolean;
}

/** The stored map an env / headers assignment edits. */
function storedMap(loc: LocatedEntry, field: MapField): Record<string, unknown> {
  return field === "env" ? loc.originalEnv : loc.originalHeaders;
}

type Refused = { ok: false; result: SetCommandResult };

/** Read and parse bundles.json, resolve the target, and refuse an entry the
 *  assignments cannot apply to (a remote server for env, a non-map env).
 *  Read-only: a --secret run calls it OUTSIDE the lock to refuse before any
 *  prompt, then again inside it. */
async function locateEntry(ctx: SetContext, assignments: Assignment[]): Promise<LocatedEntry | Refused> {
  const { verb, target, path, printErr } = ctx;
  const refuse = (exitCode: number): Refused => ({ ok: false, result: { exitCode, written: [] } });
  let rawBytes: Buffer;
  try {
    rawBytes = await readFile(path);
  } catch (e) {
    // A DIRECTORY at the bundles.json path is not a permissions problem, and
    // the raw errno ("EISDIR: illegal operation on a directory, read") reads
    // as one. `add` and `remove` already name the shape -- readRawUserBundles
    // in local-bundles.ts turns the same EISDIR into "is a directory, not a
    // file" -- so `set` says that sentence too rather than being a third
    // spelling of one fault. Every other read failure keeps the errno, which
    // is what a permissions problem actually needs.
    if ((e as NodeJS.ErrnoException).code === "EISDIR") {
      printErr(`yaw-mcp ${verb}: ${path} is a directory, not a file -- move or remove it, then re-run.`);
      return refuse(1);
    }
    printErr(`yaw-mcp ${verb}: ${path} could not be read (${(e as Error).message}).`);
    return refuse(1);
  }
  const rawText = rawBytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = parseJsonc(rawText);
  } catch (e) {
    // A position, never the parser's message: V8 quotes a slice of the source
    // around the bad token, and the usual bad token is a credential pasted in
    // unquoted. See jsonErrorLocation.
    printErr(
      `yaw-mcp ${verb}: ${path} could not be parsed -- fix the JSON before setting fields (invalid JSON ${jsonErrorLocation(rawText, e)}).`,
    );
    return refuse(1);
  }
  const servers = (parsed as { servers?: unknown } | null)?.servers;
  if (!Array.isArray(servers)) {
    printErr(`yaw-mcp ${verb}: ${path} has no "servers" array.`);
    // Its sibling above (no file at all) ends on what to do; this one stopped
    // at the diagnosis. The fix is NOT "run `yaw-mcp add`": add refuses this
    // same file ("'servers' must be an array -- file ignored"), so pointing
    // there would hand the user a second failure. Repairing the array by hand
    // is what works, and deleting the file makes `add` recreate it from
    // scratch.
    printErr(
      `  Add a top-level "servers": [] to that file (or delete the file, and \`yaw-mcp add <slug>\` will recreate it).`,
    );
    return refuse(1);
  }
  // `disabled` is a tombstone only in a project file that extends the user one
  // -- anywhere else the loader ignores the key (warnDisabledIgnored), so the
  // tombstone gate below uses the same rule, not "is this a project file".
  const extendsUser = (parsed as { extends?: unknown } | null)?.extends === "user";

  // Same resolution order as `remove`, through the SAME identity helper: the
  // literal target, then any entry whose stored slug or display name matches,
  // then the namespace `add` would have derived (see the note below on when).
  // Two hand-written copies of that scan is how the two verbs stopped taking
  // the same target.
  const byIdentity = namespacesForStoredIdentity(target, servers);
  // The DERIVED candidate is tried only for a target that has the shape of a
  // slug or namespace. deriveNamespace maps any string onto some namespace
  // ("???" -> "server", "GitHub" -> "github"), so trying it for every target
  // let `disable "???"` edit whatever entry held the namespace "server", and
  // let `enable GitHub` work on an entry `remove GitHub` refuses. `remove`
  // (runRemove in local-add-cmd.ts) shuts the same door by refusing an
  // odd-shaped target no stored slug or name answers to before it tries any
  // candidate. This is one step looser on purpose: the LITERAL target is
  // still matched whatever its shape, because `set` services hand-edited
  // files and an entry whose namespace is "my server" has no other handle.
  const shaped = STORED_TARGET_RE.test(target);
  const candidates = [...new Set([target, ...byIdentity, ...(shaped ? [deriveNamespace(target)] : [])])];
  let idx = -1;
  for (const cand of candidates) {
    idx = servers.findIndex((s) => (s as { namespace?: unknown } | null)?.namespace === cand);
    if (idx >= 0) break;
  }
  // Shape gate, below the lookup: an odd-shaped target that neither a stored
  // namespace nor a stored slug or display name answers to is a usage error
  // (exit 2), while one that IS a stored display name resolves. Ordering it
  // before the read refused every imported server by its own name.
  if (idx < 0 && !shaped) {
    // ${verb}, like the two sibling refusals in this runner. This one was
    // missed when those were fixed, so `enable`/`disable` still named `set`
    // here -- a command the user did not type, sending them to the wrong
    // --help. Three copies of one message is why it drifted; they are only
    // consistent because a test now asserts all three.
    printErr(`yaw-mcp ${verb}: "${target}" is not a valid server name.`);
    return refuse(2);
  }
  if (idx < 0) {
    printErr(
      `yaw-mcp ${verb}: no server named "${target}" in ${path}. Run \`yaw-mcp list\` to see what is configured.`,
    );
    // The other file may be the one that has it: name the flag that reaches
    // it rather than leaving the user to guess which file `list` showed.
    const hint = await otherFileHint(ctx, candidates).catch(() => null);
    if (hint) printErr(hint);
    return refuse(1);
  }

  const entry = servers[idx] as Record<string, unknown>;
  const namespace = String(entry.namespace);

  // A tombstone (`"disabled": true` in a project file that extends the user
  // one) is not a server: it has no fields to set, and "enabling" it would
  // write isActive onto an entry that still removes the user's own. Refused,
  // with the verb that undoes it. Gated on the file actually EXTENDING: a
  // `disabled: true` entry in a project file without `extends` is an ordinary
  // server the loader only warns about, and refusing to edit it would be a
  // lie about what it is.
  if (ctx.configDir !== undefined && entry.disabled === true && extendsUser) {
    printErr(
      `yaw-mcp ${verb}: "${namespace}" in ${path} is a tombstone ("disabled": true), not a server; remove it with \`yaw-mcp remove ${namespace} --project\`.`,
    );
    return refuse(1);
  }

  // A hand-edited or foreign-written entry can carry an "env" that is not a
  // map -- `null`, an array, a bare string. The LOADER tolerates it (a
  // non-object env is ignored, so the entry still loads), which is exactly
  // why one survives long enough to reach this command. Every env path below
  // assumes an object: the set branch hands ["servers", i, "env", KEY] to
  // jsonc-parser, whose setProperty throws `Can not add index to parent of
  // type null`, and the clear branch is no safer -- its guard only checks the
  // LIVE map's value, and the spread that builds that map turns a string env
  // into index keys, so `env.0=` on "oops" throws the same way. Reject it
  // ONCE here, naming the file and the field, the way the missing "servers"
  // array above is rejected: `set` exists to service hand-edited
  // bundles.json, so a bad shape in that file is the thing it should NAME
  // rather than surface a parser internal over. Scoped to runs that actually
  // target env -- a scalar edit on such an entry is well-defined, and
  // refusing it would make this guard a bigger change than the bug.
  const envAssignments = assignments.filter((a) => a.field === "env");

  // A REMOTE entry has no env to set. It spawns no process, so upstream.ts
  // ignores `env` on it outright -- and since the credential for such a
  // server travels in `headers`, `set <remote> env.KEY=` could never reach
  // the thing a user clearing a credential is aiming at. The old behaviour
  // wrote the key anyway and reported "env.KEY: set", which is the CLI
  // claiming an edit that changes nothing the server will ever see.
  //
  // REFUSED rather than redirected onto headers: a header is the remote
  // server's credential channel, and `add --header` (which validates the
  // field name, refuses a blank value, and rejects a CR/LF/NUL that Node's
  // Headers would throw on) is the vetted way in. A `set` that silently
  // rewrote `env.X` as a header would bypass all three checks.
  //
  // isRemoteEntry, not a local `url !== undefined` test: that predicate is
  // types.ts's, the one upstream.ts and doctor route on, so this refusal
  // cannot disagree with the reader about which entries have no env.
  if (envAssignments.length > 0 && isRemoteEntry(entry as Partial<UpstreamServerConfig>)) {
    const targeted = envAssignments.map((a) => `env.${a.key}`).join(", ");
    printErr(`yaw-mcp ${verb}: "${namespace}" is a remote server, so ${targeted} would never be read.`);
    printErr(
      `  A remote server spawns no process: its credentials travel in "headers". Set one with \`yaw-mcp set ${namespace} headers.NAME=<value>\`, or keep it in the vault with \`yaw-mcp set ${namespace} headers.NAME --secret\`.${ctx.configDir !== undefined ? ` (Each of those reaches this project's file with --project.)` : ""}`,
    );
    return refuse(1);
  }

  // The mirror image: a LOCAL (stdio) entry sends no headers -- upstream.ts
  // reads `headers` only when it opens a remote transport -- so a header
  // written onto one would be reported as set and reach nothing.
  const headerAssignments = assignments.filter((a) => a.field === "headers");
  if (headerAssignments.length > 0 && !isRemoteEntry(entry as Partial<UpstreamServerConfig>)) {
    const targeted = headerAssignments.map((a) => `headers.${a.key}`).join(", ");
    printErr(`yaw-mcp ${verb}: "${namespace}" is a local (stdio) server, so ${targeted} would never be sent.`);
    printErr(
      `  A local server takes its credentials from its environment: use \`yaw-mcp set ${namespace} env.KEY=<value>\`, or \`yaw-mcp set ${namespace} env.KEY --secret\` to keep one in the vault.`,
    );
    return refuse(1);
  }
  const headersIsMap =
    entry.headers === undefined ||
    (typeof entry.headers === "object" && entry.headers !== null && !Array.isArray(entry.headers));
  if (!headersIsMap && headerAssignments.length > 0) {
    const targeted = headerAssignments.map((a) => `headers.${a.key}`).join(", ");
    printErr(
      `yaw-mcp ${verb}: "${namespace}" in ${path} has a "headers" that is ${describeFieldShape(entry.headers)}, not an object of "Name": "value" pairs.`,
    );
    printErr(`  Fix that field by hand (or delete it), then re-run to set ${targeted}.`);
    return refuse(1);
  }

  const envIsMap =
    entry.env === undefined || (typeof entry.env === "object" && entry.env !== null && !Array.isArray(entry.env));
  if (!envIsMap && envAssignments.length > 0) {
    const targeted = envAssignments.map((a) => `env.${a.key}`).join(", ");
    printErr(
      `yaw-mcp ${verb}: "${namespace}" in ${path} has an "env" that is ${describeFieldShape(entry.env)}, not an object of "NAME": "value" pairs.`,
    );
    printErr(`  Fix that field by hand (or delete it), then re-run to set ${targeted}.`);
    return refuse(1);
  }

  // The entry env, and every map derived from it below, is PROTOTYPE-LESS.
  // parseAssignment's name rule (ENV_KEY_RE) admits every Object.prototype
  // member name -- constructor, toString, valueOf, hasOwnProperty are all
  // valid shell identifiers -- so a bare lookup on a map that inherits that
  // prototype answers an ABSENT key named after one of them with a FUNCTION
  // rather than undefined. That made `set gh env.constructor=`
  // report a broken field in the user file ("is a function ... remove it by
  // hand") over a key that was never there: the same false-report class the
  // refusal below exists to prevent, produced by the refusal itself.
  // describeFieldShape answering "a function" is the tell -- no JSON parse
  // can produce one.
  //
  // Object.assign(Object.create(null), ...) at EACH map rather than a spread
  // of this one: `{ ...protoLess }` builds a fresh object, which gets
  // Object.prototype back. So the guarantee is re-established per map, and
  // the two that need it are the ones read by bare key -- projectedEnv and
  // liveEnv. (This one is copied FROM, and its only read tests === "string",
  // which no inherited member satisfies.)
  const originalEnv: Record<string, unknown> = Object.assign(
    Object.create(null),
    (entry.env as Record<string, unknown> | undefined) ?? {},
  );
  const originalHeaders: Record<string, unknown> = Object.assign(
    Object.create(null),
    headersIsMap ? ((entry.headers as Record<string, unknown> | undefined) ?? {}) : {},
  );
  // A header name is case-insensitive on the wire, and the stored map is not:
  // `headers.authorization=x` beside a stored "Authorization" would write a
  // SECOND key, and which of the two the transport sends is its business. So
  // an assignment is re-spelled to the stored name when one matches without
  // regard to case. Idempotent, which matters: every run locates twice.
  for (const a of headerAssignments) {
    const want = (a.key as string).toLowerCase();
    const stored = Object.keys(originalHeaders).find((k) => k.toLowerCase() === want);
    if (stored !== undefined) a.key = stored;
  }
  // `disabled` is a tombstone only in a project file that extends the user one
  // -- anywhere else the loader ignores the key (warnDisabledIgnored), so the
  // tombstone gate above uses the same rule, not "is this a project file".
  return { ok: true, rawBytes, rawText, idx, entry, namespace, originalEnv, originalHeaders, extendsUser };
}
/** The entry's env as it will stand once `assignments` are applied in order,
 *  or a refusal for a clear the run could not make. Pure: no I/O. */
function projectEnv(
  ctx: SetContext,
  loc: LocatedEntry,
  assignments: Assignment[],
): { ok: true; maps: Record<MapField, Record<string, unknown>> } | Refused {
  const { verb, path, printErr } = ctx;
  const { namespace } = loc;
  // A clear whose stored value is NOT a string is refused rather than
  // applied: the key is in the file and this run leaves it there, so
  // reporting success over it would be the CLI claiming an edit it had not
  // made. (The shape guard above rules out a non-map env; this is a
  // non-string VALUE inside a real map.)
  //
  // Decided HERE, above the confirmation gate, rather than in the apply loop:
  // down there a mixed run -- `env.A= env.B=`, A a string and B a number --
  // prompted for A irreversible clear, took the yes, and only THEN bailed on
  // B, leaving the user believing a drop they had just confirmed had
  // happened. Nothing is written before the loop single atomic write either
  // way, so only the order the user sees differs.
  //
  // Walked in assignment ORDER against a projected map rather than read off
  // the original, so an earlier edit in the SAME run counts: `env.B=x env.B=`
  // clears a value this run wrote, and is fine.
  // One projected map per field (env, headers), each prototype-less.
  const maps: Record<MapField, Record<string, unknown>> = {
    env: Object.assign(Object.create(null), loc.originalEnv),
    headers: Object.assign(Object.create(null), loc.originalHeaders),
  };
  for (const a of assignments) {
    if (!isMapField(a.field)) continue;
    const projected = maps[a.field];
    const key = a.key as string;
    if (a.value !== undefined) {
      projected[key] = a.value;
      continue;
    }
    const current = projected[key];
    if (current !== undefined && typeof current !== "string") {
      printErr(
        `yaw-mcp ${verb}: ${a.field}.${key} on "${namespace}" is ${describeFieldShape(current)} in ${path}, not a string -- remove it by hand.`,
      );
      printErr("  Nothing was written; re-run once that field is a string or gone.");
      return { ok: false, result: { exitCode: 1, written: [] } };
    }
    delete projected[key];
  }
  return { ok: true, maps };
}

/** The confirmation gate for an edit that destroys a stored env value. Null
 *  when the run may proceed; otherwise the result to hand back. */
async function confirmDestructive(
  opts: SetCommandOptions,
  ctx: SetContext,
  loc: LocatedEntry,
  projected: Record<MapField, Record<string, unknown>>,
  assignments: Assignment[],
): Promise<SetCommandResult | null> {
  const { verb, path, print, printErr } = ctx;
  const { namespace } = loc;
  // Any edit that DESTROYS a stored env value is confirmed -- a clear and an
  // overwrite alike. The gate used to cover only the clear, reasoning that
  // "the previous value is shown in the transcript either way" for a set.
  // It is not: nothing prints a stored value (this command redacts its own
  // env output, and so does `add --json` and the removal preview), so
  // `set gh env.TOKEN=<new>` replaced a credential nobody could read back,
  // with no prompt, no --force, and exit 0. Same irreversible act on the
  // same bytes as a clear, so it takes the same gate.
  //
  // Classified against projectedEnv -- the map the pre-flight walk above
  // built by applying THIS RUN's assignments in order -- rather than one
  // question per assignment. That is what makes a repeated key ask once, and
  // what makes `env.A=x env.A=t` (ending on the value already stored) ask
  // nothing at all: the file is unchanged, so nothing is lost.
  const destroyed = new Map<string, "cleared" | "overwritten">();
  for (const a of assignments) {
    if (!isMapField(a.field)) continue;
    const key = a.key as string;
    const stored = storedMap(loc, a.field)[key];
    // Only a stored STRING can be destroyed: an absent key has nothing to
    // lose, and a non-string one was refused by the walk above. A BLANK one
    // is no value either: it is the empty seed `add` writes for every
    // declared key (and tells the user to fill with this very command), and
    // the loader drops it, so filling or removing it loses nothing.
    if (typeof stored !== "string" || stored.trim() === "") continue;
    const final = projected[a.field][key];
    if (final === stored) continue;
    // An env key keeps its bare name, as every line below has always printed
    // it; a header is qualified, so the two cannot be read as one another.
    destroyed.set(a.field === "env" ? key : `headers.${key}`, final === undefined ? "cleared" : "overwritten");
  }
  if (destroyed.size > 0 && !opts.force) {
    const clearing = [...destroyed].filter(([, kind]) => kind === "cleared").map(([name]) => name);
    const overwriting = [...destroyed].filter(([, kind]) => kind === "overwritten").map(([name]) => name);
    // "clear A, B" / "overwrite C" / "clear A and overwrite C" -- ONE phrase
    // shared by the refusal and the prompt, so the two can never describe
    // different edits.
    const actions: string[] = [];
    if (clearing.length > 0) actions.push(`clear ${clearing.join(", ")}`);
    if (overwriting.length > 0) actions.push(`overwrite ${overwriting.join(", ")}`);
    const phrase = actions.join(" and ");
    // Under --json the envelope below is the WHOLE output, on stderr -- the
    // shape every `yaw-mcp secrets` failure already takes. A script that
    // asked for machine output used to get an exit code and prose it had to
    // scrape. stdout stays empty on this path either way: it carries exactly
    // one line, the success envelope, and never half of a refusal.
    if (!opts.json) {
      if (clearing.length > 0) printErr(`This clears a stored value on "${namespace}": ${clearing.join(", ")}`);
      if (overwriting.length > 0) {
        printErr(`This overwrites a stored value on "${namespace}": ${overwriting.join(", ")}`);
      }
      printErr("  The old value is gone -- re-adding the server will not bring it back.");
    }
    if (!isInteractivePrompt(opts)) {
      if (opts.json) {
        printErr(
          JSON.stringify({
            ok: false,
            error: `refusing to ${phrase} on "${namespace}" without a confirmation -- stdin/stdout is not a TTY. Re-run with --force (or -y).`,
            path,
            namespace,
            // Key NAMES only, like every other env surface here.
            destructive: [...destroyed.keys()],
          }),
        );
      } else {
        printErr(`yaw-mcp ${verb}: refusing to ${phrase} without a confirmation -- stdin/stdout is not a TTY.`);
        printErr("  Re-run with --force (or -y).");
      }
      return { exitCode: 2, written: [] };
    }
    const answer = await askYesNo(opts, `${phrase[0].toUpperCase()}${phrase.slice(1)} on "${namespace}"? [y/N] `);
    if (answer === QUESTION_CANCELLED) {
      if (opts.json) printErr(JSON.stringify({ ok: false, error: "Cancelled.", cancelled: true, path, namespace }));
      else printErr("Aborted.");
      return { exitCode: 130, written: [] };
    }
    if (answer !== "y" && answer !== "yes") {
      if (opts.json) printErr(JSON.stringify({ ok: false, error: "Aborted.", aborted: true, path, namespace }));
      else print("Aborted.");
      return { exitCode: 1, written: [] };
    }
  }

  return null;
}

/** Every value `recovery` admits: the one vocabulary runSecrets's envelopes
 *  and doctor's `vault.recovery` share. The relay accepts exactly these. */
const RECOVERY_STATES: ReadonlySet<string> = new Set<RecoveryState>(["set", "none", "malformed", "unsupported"]);

/** What a --secret run did in the vault, for the summary line and the --json
 *  envelope. Never the value. */
interface SecretWrite {
  /** Which map the reference went into. */
  field: MapField;
  key: string;
  name: string;
  /** The bare `${secret:NAME}` reference. */
  ref: string;
  /** What was written to the entry: `ref`, or for a header with an auth
   *  scheme, `<scheme> ${secret:NAME}`. */
  written: string;
  replaced: boolean;
  freshVault: boolean;
  /** runSecrets's `recovery` field: the vault-as-saved's recovery-code state,
   *  the full RecoveryState vocabulary (what doctor's `vault.recovery`
   *  reports -- "set" | "none" | "malformed" | "unsupported"). Known only
   *  under --json (the prose success line does not say); null otherwise.
   *  Never the code itself. */
  recovery: RecoveryState | null;
}

/** Apply the edits to the text, write the file once, and report. */
async function applyAssignments(
  opts: SetCommandOptions,
  ctx: SetContext,
  loc: LocatedEntry,
  assignments: Assignment[],
  secret?: SecretWrite,
): Promise<SetCommandResult> {
  const { path, home, print, printErr } = ctx;
  const { rawText, idx, entry, namespace } = loc;
  // Apply one edit at a time against the RUNNING text: editJsoncPath returns
  // the whole text it is handed with its one edit applied, so two edits
  // against one source would each drop the other.
  let text = rawText;
  const applied: string[] = [];
  const jsonChanges: Array<Record<string, unknown>> = [];
  const jsonUnchanged: Array<Record<string, unknown>> = [];
  let isActiveTouched = false;
  // A LIVE copy of the entry's env, mutated as each edit is applied. Reading
  // the original for every assignment made a run that clears two keys see
  // the pre-run map both times, so the second clear still believed a sibling
  // survived and left an empty `"env": {}` husk behind.
  // One per map field: `headers` is edited by the same code as `env`.
  const liveMaps: Record<MapField, Record<string, unknown>> = {
    env: Object.assign(Object.create(null), loc.originalEnv),
    headers: Object.assign(Object.create(null), loc.originalHeaders),
  };
  // Same reason, for the scalars: the loop below used to compare against
  // the pre-run entry while the TEXT it edits accumulates, so `set gh
  // runtime=oam runtime=node` decided the second edit was redundant and
  // left oam on disk while reporting node.
  const liveScalars: Record<string, unknown> = { ...entry };

  for (const a of assignments) {
    if (isMapField(a.field)) {
      const field = a.field;
      const liveEnv = liveMaps[field];
      const current = liveEnv[a.key as string];
      if (a.value === undefined) {
        // Present-but-not-a-string was refused by the pre-flight walk above,
        // which projects these same assignments in the same order -- so by
        // here `current` is a string or absent, and the delete below cannot
        // meet a shape jsonc-parser would throw on.
        if (current === undefined) {
          applied.push(`${field}.${a.key}: already unset`);
          jsonUnchanged.push({ field, key: a.key });
          continue;
        }
        // Deleting under a missing container throws rather than no-opping,
        // which the `typeof current !== "string"` guard above rules out. When
        // this was the last key, remove the whole map rather than leaving a
        // `"env": {}` husk the merge path deliberately avoids.
        delete liveEnv[a.key as string];
        const remaining = Object.keys(liveEnv);
        text =
          remaining.length === 0
            ? editJsoncPath(text, ["servers", idx, field], undefined)
            : editJsoncPath(text, ["servers", idx, field, a.key as string], undefined);
        applied.push(`${field}.${a.key}: cleared`);
        jsonChanges.push({ field, key: a.key, action: "cleared" });
        continue;
      }
      if (current === a.value) {
        applied.push(`${field}.${a.key}: already set (value not shown)`);
        jsonUnchanged.push({ field, key: a.key });
        continue;
      }
      text = editJsoncPath(text, ["servers", idx, field, a.key as string], a.value);
      liveEnv[a.key as string] = a.value;
      applied.push(`${field}.${a.key}: set (value not shown)`);
      jsonChanges.push({ field, key: a.key, action: "set" });
      continue;
    }

    // An ABSENT isActive reads as true everywhere else (validateEntry
    // defaults it), so `set gh isActive=true` on an entry that never carried
    // the key is a semantic no-op. Writing it anyway would report a change
    // and dirty the file to say what it already said.
    //
    // `pinned` is the same rule with the opposite default: validateEntry
    // honours only an explicit `true`, so absent reads as NOT pinned and
    // `pinned=false` on an entry without the key is the same no-op. Absent
    // these two lines the file gets dirtied -- and the run reports a change
    // -- to write the value the loader was already using.
    const scalarDefaults: Record<string, unknown> = { isActive: true, pinned: false };
    const current =
      liveScalars[a.field] === undefined && a.field in scalarDefaults ? scalarDefaults[a.field] : liveScalars[a.field];
    if (current === a.value) {
      applied.push(`${a.field}: already ${render(a.value)}`);
      jsonUnchanged.push({ field: a.field });
      continue;
    }
    text = editJsoncPath(text, ["servers", idx, a.field], a.value);
    liveScalars[a.field] = a.value;
    applied.push(`${a.field}: ${render(current)} -> ${render(a.value)}`);
    jsonChanges.push({
      field: a.field,
      action: a.value === undefined ? "cleared" : "set",
      from: current,
      to: a.value,
    });
    if (a.field === "isActive") isActiveTouched = true;
  }

  const changed = jsonChanges.length > 0;
  // The edit is made on `rawText` (loc.rawBytes decoded as utf8), but --project
  // trust is taken on the raw BYTES (loc.rawBytes). A file with an invalid
  // utf8 sequence does not round-trip: decoding then re-encoding turns the bad
  // byte into U+FFFD, so the bytes written would differ from the ones reviewed
  // and re-granting them would approve content the user never saw. Refuse in
  // that case rather than corrupt the file; a valid file round-trips exactly.
  if (changed && !loc.rawBytes.equals(Buffer.from(rawText, "utf8"))) {
    const msg = `${path} contains bytes that are not valid UTF-8, so editing it would rewrite them; fix or re-save the file, then re-run.`;
    if (opts.json) printErr(JSON.stringify({ ok: false, error: msg, path, namespace }));
    else printErr(`yaw-mcp ${ctx.verb}: ${msg}`);
    return { exitCode: 1, written: [] };
  }
  // A --project edit never widens trust, exactly as `add --project`: the
  // written bytes are re-granted only when the bytes they replace -- the ones
  // read under the lock -- held a grant.
  let projectTrust: "regranted" | "untrusted" | undefined;
  if (changed) {
    const trustedBefore = ctx.configDir !== undefined && (await rawIsTrusted(path, loc.rawBytes, home));
    await atomicWriteFile(path, text, "utf8", 0o600, 0o700);
    if (ctx.configDir !== undefined) {
      projectTrust = "untrusted";
      if (trustedBefore) {
        try {
          await regrantWritten(path, text, home);
          projectTrust = "regranted";
        } catch (e) {
          if (!(e instanceof ProjectRegrantError)) throw e;
          // Written, and no longer trusted: the message says both.
          if (opts.json) printErr(JSON.stringify({ ok: false, error: e.message, path, namespace, written: true }));
          else printErr(`yaw-mcp ${ctx.verb}: ${displaySafe(e.message)}`);
          return { exitCode: 1, written: [path] };
        }
      }
    }
  }
  const projectFlag = ctx.configDir !== undefined ? " --project" : "";

  if (opts.json) {
    print(
      JSON.stringify({
        ok: true,
        path,
        namespace,
        changed,
        ...(projectTrust ? { projectTrust } : {}),
        changes: jsonChanges,
        unchanged: jsonUnchanged,
        // The vault side of a --secret run: its name and the reference,
        // which are not secret. The value never appears.
        ...(secret
          ? {
              secret: {
                name: secret.name,
                ref: secret.ref,
                replaced: secret.replaced,
                fresh_vault: secret.freshVault,
                recovery: secret.recovery,
              },
            }
          : {}),
      }),
    );
    trustNotes(printErr, path, projectTrust);
    return { exitCode: 0, written: changed ? [path] : [] };
  }

  if (secret) {
    // ONE line for the whole two-store edit, naming the vault entry and
    // the reference -- the two things a user needs to find either half
    // again. The ref is printed bare, not quoted for a shell: it is what
    // landed in the file, not something to re-type.
    const stored = secret.replaced
      ? "Replaced secret"
      : secret.freshVault
        ? "Created the vault and stored secret"
        : "Stored secret";
    print(
      changed
        ? `${stored} "${secret.name}" and set ${secret.field}.${secret.key} to ${secret.written} on "${namespace}" in ${path}`
        : `${stored} "${secret.name}"; ${secret.field}.${secret.key} on "${namespace}" already references it.`,
    );
  } else {
    print(changed ? `Updated "${namespace}" in ${path}` : `No change to "${namespace}" in ${path}`);
    for (const line of applied) print(`  ${line}`);
  }
  if (changed) {
    // An edit that lands on a DISABLED entry does nothing observable until
    // it is enabled, and saying so here is cheaper than the user restarting
    // their client to find out. Only when this run did not touch isActive
    // itself: a `disable` already says what it did, and an `enable` turned
    // the entry on.
    const stillDisabled = !isActiveTouched && entry.isActive === false;
    if (stillDisabled) {
      print(
        `Note: "${namespace}" is "isActive": false, so it will NOT load. Run \`yaw-mcp enable ${namespace}${projectFlag}\` to turn it on.`,
      );
    }
    trustNotes(printErr, path, projectTrust);
    // A project bundles.json REPLACES the user-global file on load rather
    // than merging with it, so an edit made while one is in effect is real on
    // disk and invisible in the session. `add` and `remove` both say so; a
    // `set` that reported success and changed nothing observable was the
    // worst of the three, because there is no new entry to go looking for.
    //
    // Per namespace (projectShadowFor): a project file that says `"extends":
    // "user"` shadows only what it names. A --project edit IS the project
    // file, so it has nothing to be shadowed by.
    const shadow =
      ctx.configDir !== undefined ? null : await projectShadowFor(namespace, ctx.cwd, home, ctx.env).catch(() => null);
    if (shadow?.kind === "replace") {
      printErr(
        `Note: ${displaySafe(shadow.path)} overrides your user-global bundles.json, so this change won't take effect until you make it there (--project) or remove that file.`,
      );
    } else if (shadow?.kind === "override") {
      printErr(
        `Note: ${displaySafe(shadow.path)} defines its own "${namespace}", which replaces this entry while you work in that project. Change that one with --project.`,
      );
    } else if (shadow?.kind === "tombstone") {
      printErr(
        `Note: ${displaySafe(shadow.path)} turns "${namespace}" off ("disabled": true), so this change won't show in that project.`,
      );
    }
    if (projectTrust !== "untrusted") {
      print("A running yaw-mcp applies it on its next mcp_connect_* call -- no client restart.");
    }
  }
  return { exitCode: 0, written: changed ? [path] : [] };
}

/** The two lines every project write ends on (`add --project` prints the
 *  same pair): which side of the trust gate the new bytes are on. */
function trustNotes(printErr: (s: string) => void, path: string, trust: "regranted" | "untrusted" | undefined): void {
  if (trust === "regranted") {
    printErr(`Note: ${path} was trusted before this edit, so the new contents are trusted too.`);
  } else if (trust === "untrusted") {
    printErr(`Note: ${path} is not trusted on this machine, so it does not load until you run yaw-mcp trust.`);
  }
}

/** For a target the edited file does not have: says so when the OTHER file
 *  (the project's for a plain run, the user's under --project) has an entry
 *  one of `candidates` names. Read raw -- it only words a hint. Null when
 *  there is nothing to say. */
async function otherFileHint(ctx: SetContext, candidates: string[]): Promise<string | null> {
  const project = ctx.configDir !== undefined;
  let other: string;
  if (project) {
    other = localBundlesPath(userConfigDir(ctx.home));
  } else {
    // Trust-aware, like the shadow note: a project file the loader ignores
    // is not what `list` showed.
    const inEffect = await findShadowingProjectBundles(ctx.cwd, ctx.home, ctx.env);
    if (inEffect === null || isUserGlobalBundlesPath(inEffect, ctx.home)) return null;
    other = inEffect;
  }
  let servers: unknown;
  try {
    servers = (parseJsonc(await readFile(other, "utf8")) as { servers?: unknown } | null)?.servers;
  } catch {
    return null;
  }
  if (!Array.isArray(servers)) return null;
  const ns = candidates.find((c) => servers.some((s) => (s as { namespace?: unknown } | null)?.namespace === c));
  if (ns === undefined) return null;
  const name = displaySafe(ns);
  return project
    ? `  "${name}" is in your user-global ${displaySafe(other)}: drop --project to edit it there. To turn it off for this project only, add {"namespace": "${name}", "disabled": true} to ${displaySafe(ctx.path)} (which must say "extends": "user").`
    : `  "${name}" is defined in ${displaySafe(other)}: re-run with --project to edit it there.`;
}

/** runSecrets's stderr as `set --secret` passes it on. runSecrets prefixes
 *  its refusals `yaw-mcp secrets set:`, the verb the user did not type, so
 *  that prefix is swapped for this command's. Its other two `secrets set`
 *  wordings -- the "point an env value at it" hint and the --value remedy --
 *  are turned off at the source (referenceFollows, valueRemedy), not
 *  rewritten here. Every other line passes through as written. */
function vaultErr(s: string, verb: string, err: (s: string) => void): void {
  err(s.startsWith("yaw-mcp secrets set: ") ? `yaw-mcp ${verb}: ${s.slice("yaw-mcp secrets set: ".length)}` : s);
}

/** `set <server> env.KEY --secret`: the vault write and the reference in one
 *  run, so a user can no longer store the secret and forget to point the
 *  entry at it -- which left the vault entry unused and the plaintext in
 *  bundles.json.
 *
 *  ORDER. Everything that can refuse without a prompt runs first, OUTSIDE the
 *  bundles lock: the target, a remote entry, a non-map env, the vault name,
 *  and the overwrite confirmation for a stored env value. Then the vault
 *  write, which prompts for the passphrase and the value -- outside the lock
 *  too, since other writers give up on it after BUNDLES_LOCK_WAIT_MS and a
 *  human typing a passphrase takes longer. Then the reference, under the lock
 *  through the same apply path a plain `set` takes. A refusal before the
 *  vault write leaves both stores alone; a failure after it leaves the secret
 *  stored and says how to finish.
 *
 *  The vault half IS `yaw-mcp secrets set`: runSecrets, called with the same
 *  options its own CLI parser produces, so the no-echo prompt, the piped-stdin
 *  read, the replace confirmation and the "Replaced" wording are its code,
 *  not a copy of it. */
async function runSetSecret(opts: SetCommandOptions, ctx: SetContext): Promise<SetCommandResult> {
  const { verb, path, home, printErr, err } = ctx;
  const raw = (opts.assignments ?? [])[0];
  // checkSecretArgs has already established the shape: env.KEY or headers.NAME.
  const [field, typedKey] = splitMapKey(raw) as [MapField, string];
  // The placeholder value only has to be non-undefined: locateEntry's env
  // refusals look at which keys are assigned, never at the value. It is never
  // written.
  const probe: Assignment = { field, key: typedKey, value: "", raw };
  const pre = await locateEntry(ctx, [probe]);
  if (!pre.ok) return pre.result;
  // locateEntry re-spells a header name to the stored one's case.
  const key = probe.key as string;
  const storedValue = storedMap(pre, field)[key];
  // A header carries its auth scheme in the VALUE ("Bearer <token>"), and
  // only the token is a secret: storing the pair would put "Bearer " inside
  // the vault entry, where the next rotation has to know to type it. So the
  // scheme stays in the entry, in front of the reference -- the one --scheme
  // names, else the one already stored.
  const storedScheme =
    field === "headers" && typeof storedValue === "string" ? /^(Bearer|Basic|Token)\s+/i.exec(storedValue) : null;
  const scheme = field === "headers" ? (opts.scheme ?? storedScheme?.[1]) : undefined;
  /** The stored value less its scheme: what a `${secret:NAME}` test reads. */
  const storedBare = storedScheme ? (storedValue as string).slice(storedScheme[0].length) : storedValue;

  // A refusal before the vault write: prose, or under --json ONE stderr
  // envelope in the shape confirmDestructive's refusal takes, so a script
  // that asked for machine output never has to scrape a prose line.
  const refuseEarly = (error: string, hint: string, fields: Record<string, unknown> = {}): SetCommandResult => {
    if (opts.json) {
      printErr(JSON.stringify({ ok: false, error, hint, path, namespace: pre.namespace, ...fields }));
    } else {
      printErr(`yaw-mcp ${verb}: ${error}`);
      printErr(`  ${hint}`);
    }
    return { exitCode: 2, written: [] };
  };

  const name = secretNameFor(opts.secretName, storedBare, pre.namespace, key);
  if (name === null) {
    return refuseEarly(
      `cannot derive a vault name from "${pre.namespace}" and ${key} (letters, digits, "_", "." or "-" only).`,
      "Name it yourself with --secret-name NAME.",
    );
  }
  const ref = `\${secret:${name}}`;
  // Only a DERIVED name is checked: an explicit --secret-name that another
  // key references is a deliberate share, and a name read off env.KEY's own
  // reference is a rotation.
  const storedRef = typeof storedBare === "string" ? WHOLE_SECRET_REF_RE.exec(storedBare)?.[1] : undefined;
  if (opts.secretName === undefined && name !== storedRef) {
    const messages: string[] = [];
    const others = otherReferences(pre.rawText, ref, pre.namespace, key, field);
    if (others.length > 0) messages.push(`${others.join(", ")} in ${path}`);
    // A project file that EXTENDS "user" keeps loading the user-global servers,
    // so a reference there is just as much a collision -- but `pre.rawText` is
    // only the project file. Scan the parent too, or `--secret` silently
    // replaces a credential the merged set still uses.
    if (pre.extendsUser) {
      const parent = localBundlesPath(userConfigDir(ctx.home));
      let parentText: string | null = null;
      try {
        parentText = await readFile(parent, "utf8");
      } catch {
        parentText = null;
      }
      if (parentText !== null) {
        const parentOthers = otherReferences(parentText, ref, pre.namespace, key, field);
        if (parentOthers.length > 0) messages.push(`${parentOthers.join(", ")} in ${parent}`);
      }
    }
    if (messages.length > 0) {
      return refuseEarly(
        `the derived vault name "${name}" is already referenced by ${messages.join(" and ")} -- storing ${field}.${key} under it would replace that credential too.`,
        "Name this one yourself with --secret-name NAME.",
        { referenced_by: others.length > 0 ? others : undefined },
      );
    }
  }
  /** What lands in the entry: the reference, behind the scheme when there is one. */
  const written = scheme !== undefined ? `${scheme} ${ref}` : ref;
  const assignment: Assignment = { field, key, value: written, raw };

  // Overwriting a stored PLAINTEXT value is the same irreversible act a plain
  // `set env.KEY=<v>` confirms, so it takes the same gate -- asked before the
  // vault prompts, so a "no" costs the user nothing and leaves no vault entry
  // behind.
  const projected = projectEnv(ctx, pre, [assignment]);
  if (!projected.ok) return projected.result;
  const refused = await confirmDestructive(opts, ctx, pre, projected.maps, [assignment]);
  if (refused) return refused;

  // runSecrets's prompts read opts.io; its results and refusals go to the
  // sinks. Its success line is captured rather than passed through: the
  // summary below says what it said, plus the reference, in one line.
  const vaultOut: string[] = [];
  const stdin = opts.io?.stdin;
  const stdout = opts.io?.stdout;
  // stderr too: under --json runSecrets shows its prompts there and judges
  // interactivity on it, so an injected io without it would prompt on (and
  // be judged by) the real process.stderr.
  const stderr = opts.io?.stderr;
  const vault = await runSecrets(
    {
      action: "set",
      name,
      json: opts.json,
      force: opts.force,
      fromStdin: opts.fromStdin,
      // A vault this store creates gets a recovery code unless --no-recovery
      // -- which is also the flag runSecrets's exhausted-confirm abort names,
      // so that hint is one this command accepts.
      noRecovery: opts.noRecovery,
      // The agent-session check (no code shown under any AGENT_SESSION_VARS
      // marker, secrets-cmd.ts) reads the env this command was told to run
      // under, not process.env.
      env: opts.env,
      home,
      cwd: opts.cwd,
      passphrase: opts.passphrase,
      referenceFollows: true,
      valueRemedy: "Pipe the value in with --stdin.",
      io: stdin && stdout ? { stdin, stdout, ...(stderr ? { stderr } : {}) } : undefined,
    },
    { out: (s) => vaultOut.push(s), err: (s) => vaultErr(s, verb, err) },
  );
  if (vault.exitCode !== 0) {
    if (!opts.json) printErr(`  Nothing was written to ${path}.`);
    return { exitCode: vault.exitCode, written: [] };
  }
  // runSecrets says which case it was in its one success line: the --json
  // envelope's `replaced` / `fresh_vault`, or the prose "Replaced secret" /
  // "Created vault and Stored secret" (SECRETS_USAGE promises "Replaced"
  // for an overwrite). Read back here rather than re-derived from a second
  // vault load, which could disagree with what the write actually did.
  const vaultText = vaultOut.join("");
  let replaced = vaultText.startsWith("Replaced secret");
  let freshVault = vaultText.startsWith("Created vault");
  let recovery: SecretWrite["recovery"] = null;
  if (opts.json) {
    try {
      const env = JSON.parse(vaultText.trim()) as { replaced?: unknown; fresh_vault?: unknown; recovery?: unknown };
      replaced = env.replaced === true;
      freshVault = env.fresh_vault === true;
      // Every value the full vocabulary admits, so an un-upgraded vault's
      // "unsupported" and a bad slot's "malformed" survive the relay instead
      // of collapsing to null; anything else is not runSecrets's field.
      recovery =
        typeof env.recovery === "string" && RECOVERY_STATES.has(env.recovery) ? (env.recovery as RecoveryState) : null;
    } catch {
      // Unparseable success output would be a runSecrets bug; the write
      // happened either way, so report it as a plain store.
    }
  }
  const secret: SecretWrite = { field, key, name, ref, written, replaced, freshVault, recovery };

  const finishCmd = `yaw-mcp set ${pre.namespace} ${field}.${key}='${written}'${ctx.configDir !== undefined ? " --project" : ""}`;
  const finishHint = `  The secret "${name}" IS in the vault; finish with \`${finishCmd}\`.`;
  // Every failure past this point leaves the secret stored and the reference
  // unwritten. In prose that is the finish hint; under --json it is ONE stderr
  // envelope carrying `stored: true` and the secret's facts, so a script does
  // not read the non-zero exit as "nothing changed". `lines` are the prose
  // diagnostics, joined into the envelope's `error`.
  const failAfterVault = (exitCode: number, lines: string[]): SetCommandResult => {
    if (opts.json) {
      printErr(
        JSON.stringify({
          ok: false,
          error: lines
            .map((l) => l.trim())
            .filter((l) => l !== "")
            .join(" "),
          hint: `The secret "${name}" IS in the vault; finish with \`${finishCmd}\`.`,
          path,
          namespace: pre.namespace,
          stored: true,
          secret: { name, ref, replaced, fresh_vault: freshVault, recovery },
        }),
      );
    } else {
      for (const l of lines) printErr(l);
      printErr(finishHint);
    }
    return { exitCode, written: [] };
  };
  try {
    return await serializeBundleWrite(() =>
      withBundlesLock(
        home,
        async () => {
          // locateEntry's refusals are captured rather than printed, so --json
          // can carry them in the one envelope instead of a prose line before it.
          const locErr: string[] = [];
          const loc = await locateEntry({ ...ctx, printErr: (s) => locErr.push(s) }, [assignment]);
          if (!loc.ok) return failAfterVault(loc.result.exitCode, locErr);
          // The overwrite was confirmed against the value read before the
          // prompts. If another writer changed it since, that confirmation was
          // for a different value -- refuse rather than destroy one the user
          // never saw a question about.
          // By the value's JSON text, not identity: a non-string value (a
          // hand-written object) is a fresh object on every parse, so `!==`
          // reported a change that never happened.
          if (
            loc.namespace !== pre.namespace ||
            JSON.stringify(storedMap(loc, field)[key]) !== JSON.stringify(storedMap(pre, field)[key])
          ) {
            return failAfterVault(1, [
              `yaw-mcp ${verb}: ${field}.${key} on "${pre.namespace}" changed in ${path} while you were entering the secret.`,
            ]);
          }
          return applyAssignments(opts, ctx, loc, [assignment], secret);
        },
        // The project's lock under --project; see runSet.
        ctx.configDir,
      ),
    );
  } catch (e) {
    // The lock wait timing out (or the write failing) after the vault write
    // must not read as "nothing happened": the secret is stored.
    return failAfterVault(1, [`yaw-mcp ${verb}: ${(e as Error).message}`]);
  }
}

/** `enable` / `disable` are exactly `set <target> isActive=<bool>`. Written as
 *  a delegation rather than a copy so the two can never drift. */
export async function runEnableDisable(opts: SetCommandOptions & { enabled: boolean }): Promise<SetCommandResult> {
  // `verb` is what keeps the delegation invisible in the output: without it
  // every diagnostic named `set`, the one verb the user did not type.
  return runSet({ ...opts, verb: opts.enabled ? "enable" : "disable", assignments: [`isActive=${opts.enabled}`] });
}
