import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { cpus, homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  type ClientCapabilities,
  type CreateMessageRequest,
  CreateMessageRequestSchema,
  type CreateMessageResult,
  type CreateMessageResultWithTools,
  type ElicitRequest,
  ElicitRequestSchema,
  type ElicitResult,
  type ListRootsRequest,
  ListRootsRequestSchema,
  type ListRootsResult,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { bundlesFileHint } from "./bundles-hint.js";
import { isCredentialEnvName } from "./credentials.js";
import { defaultRuntime } from "./default-runtime.js";
import { escapeRegex } from "./escape-regex.js";
import { gitEntryBuilt } from "./git-build-state.js";
import { stripInternalSecretsFromEnv } from "./internal-secret-env.js";
import { log } from "./logger.js";
import { npxUnderNode, oamHeapOomHint, probeOam, resolveManagedSpawn, resolveOamSpawn } from "./oam-spawn.js";
import { gitFailedPath } from "./paths.js";
import { appendAuditEvent } from "./secrets-audit.js";
import {
  checkVaultPassphrase,
  collectSecretRefNames,
  hasSecretRefs,
  loadVault,
  type MalformedSecretRef,
  resolveSecretRefs,
  SECRET_REF_RE,
  unlock,
  VAULT_CHECK_CORRUPT_ERROR,
  VAULT_SLOT_DAMAGED_ERROR,
  vaultCheckCorruptHint,
  vaultKeyId,
  vaultPath,
  vaultVerifiesPassphrases,
} from "./secrets-vault.js";
import { MAX_TIMEOUT_MS } from "./timeouts.js";
import { computeToolSurface } from "./tool-pins.js";
import {
  launchIdentity,
  type UpstreamConnection,
  type UpstreamPromptDef,
  type UpstreamResourceDef,
  type UpstreamServerConfig,
  type UpstreamToolDef,
} from "./types.js";
import { sanitizeUpstreamInstructions } from "./upstream-instructions.js";
import { resolveUvSpawn } from "./uv-bootstrap.js";
import { recallVaultUnlock, rememberVaultUnlock } from "./vault-remember.js";

/**
 * Thrown when a server's env carries `${secret:...}` refs and NO passphrase
 * is available to unlock the vault with.
 *
 * Typed rather than a bare Error so the activation path can tell the two
 * "missing credential" cases apart. They must never be conflated: this one
 * means YAW-MCP ITSELF needs its vault passphrase, and is the only case that
 * may be answered by prompting for `YAW_MCP_VAULT_PASSPHRASE`. The other --
 * a CHILD server writing "SOME_TOKEN is required" to stderr -- is the child's
 * own missing credential, and a child must never be able to talk the user
 * into typing the vault passphrase into a prompt attributed to it.
 *
 * Deliberately NOT an ActivationError: that type carries a stderr tail from a
 * process that actually ran, and drives the spawn-failure categorisation. The
 * vault refusal happens BEFORE any child is spawned.
 *
 * The "missing" message is byte-identical to the plain Error this replaced --
 * callers, logs, and tests match on its text.
 */
export class VaultPassphraseRequiredError extends Error {
  constructor(
    message: string,
    public readonly namespace: string,
    public readonly refKeys: readonly string[],
    /** Which way the passphrase failed:
     *    "missing" -- none was available at all.
     *    "invalid" -- one WAS available and did not open the vault.
     *
     *  Both are answerable by asking the user, which is the whole reason
     *  "invalid" throws this type rather than falling through as a bare
     *  unlock error. Without it a WRONG `YAW_MCP_VAULT_PASSPHRASE` was a
     *  dead end: the unlock error went to the generic missing-credential
     *  path, where the INTERNAL_SECRET_ENV_KEYS filter (correctly) refuses
     *  to elicit yaw-mcp's own secrets, so nothing offered a correction and
     *  every vault-backed server failed for the life of the process. It is
     *  also what makes vaultPassphrase()'s session-over-env precedence
     *  reachable: only an "invalid" throw can produce a prompt while an env
     *  var is set, and the answer to it has to win over the value that just
     *  failed. */
    public readonly reason: "missing" | "invalid" = "missing",
    /** What the refs live in, in the operator's words -- resolveServerEnv's
     *  `subject`: "server env" for a local server, "remote server headers"
     *  for a remote one. Carried so the server layer names the right map
     *  ("its headers (Authorization)", not "its env (Authorization)"). */
    public readonly subject: string = "server env",
  ) {
    super(message);
    this.name = "VaultPassphraseRequiredError";
  }
}

/** A resolved value the caller's own shape check rejected -- today, a header
 *  value that cannot be a legal HTTP header value.
 *
 *  Carries only the KEY. The message deliberately does not quote the value:
 *  it is a decrypted secret, and the runtime's own `Headers` TypeError quotes
 *  it, which is why that error is caught and discarded rather than wrapped. */
class InvalidResolvedValueError extends Error {
  constructor(public readonly key: string) {
    super(`invalid resolved value for "${key}"`);
    this.name = "InvalidResolvedValueError";
  }
}

/** Vault passphrase captured from an in-session MCP elicitation.
 *
 *  Held in a module variable and NOT written back to `process.env`, which is
 *  load-bearing rather than stylistic: every local spawn builds its child env
 *  from `stripInternalSecretsFromEnv(process.env)`, so a passphrase parked in
 *  `process.env` would be one strip-list bug away from every upstream child.
 *  Keeping it here means the child env physically cannot carry it, whatever
 *  the strip list says. Session-scoped by construction -- the process exits,
 *  it is gone; nothing writes the PASSPHRASE to disk. What carries a sign-in
 *  into the next session is the vault KEY, sealed by the OS user store
 *  (vault-remember.ts; see unlockForResolve). */
let sessionVaultPassphrase: string | null = null;

/** Record a passphrase supplied by the user this session. Empty clears, so a
 *  declined or blank elicitation cannot install "" as the vault passphrase
 *  (deriving a key from "" is exactly what secrets-cmd refuses too). */
export function setSessionVaultPassphrase(passphrase: string): void {
  sessionVaultPassphrase = passphrase.length > 0 ? passphrase : null;
}

/** Drop the session passphrase. Exported for tests, which must not leak one
 *  case's passphrase into the next, and called from ConnectServer.shutdown so
 *  a second server in the same process does not inherit the first's. */
export function clearSessionVaultPassphrase(): void {
  sessionVaultPassphrase = null;
}

/** Does `passphrase` actually open the vault?
 *
 *  Exists so a passphrase typed at an elicitation prompt can be checked BEFORE
 *  setSessionVaultPassphrase commits it to module-global state that shadows
 *  the env var for the rest of the process. Verifying afterwards is not
 *  equivalent: by then a typo has already displaced a possibly-correct
 *  YAW_MCP_VAULT_PASSPHRASE.
 *
 *  Three answers, because "nothing to check against" is not "verified":
 *    "verified"     -- the passphrase opens the vault (or its check marker is
 *                      corrupt, which means the passphrase is RIGHT: see below).
 *    "wrong"        -- it does not, or the check itself failed.
 *    "unverifiable" -- there is no vault, it cannot be read, or it holds
 *                      neither a check marker nor an entry (unlock() accepts
 *                      ANY passphrase there). The caller must neither store
 *                      the value as the session passphrase nor stop asking:
 *                      a vault created later under a DIFFERENT passphrase
 *                      would otherwise fail every vault-backed server until
 *                      restart, with no prompt left to correct it.
 *                      resolveServerEnv refuses a missing, unreadable or
 *                      entry-less vault before any prompt, so in the prompt
 *                      flow this answer means the vault CHANGED while the
 *                      prompt was open (deleted, made unreadable, or emptied
 *                      of its last entry with no check marker to keep).
 *  Never throws.
 *
 *  The verdict itself is secrets-vault's checkVaultPassphrase, the one
 *  spelling of "unlock, but read a corrupt check marker as a RIGHT
 *  passphrase": "opens" and "marker-corrupt" both accept what the user typed
 *  (a damaged marker would fail a retype identically). "slot-damaged" (a v3
 *  vault whose passphrase slot is damaged) is also "verified", for the same
 *  reason: a retype cannot change it. Either the slot's digest does not
 *  match -- then EVERY passphrase gets that verdict, with no unwrap tried --
 *  or the slot unwrapped under what the user typed (GCM-authenticated, so
 *  that IS the passphrase the slot was written under) and only the contents
 *  disagree with the key it holds. A passphrase that fails the unwrap gets
 *  "wrong" instead, as on any vault. So "did not unlock" would send the
 *  user round the prompt budget retyping a passphrase that may be right.
 *  Kept, the retry reaches unlockForResolve, which fails the activation with
 *  the damaged-slot error and its `yaw-mcp secrets recover` pointer instead
 *  of prompting. A check that throws
 *  -- a key-derivation failure, which says nothing about the passphrase --
 *  answers "wrong", so the elicitation path reports it as a passphrase that
 *  did not unlock the vault. */
export type VaultPassphraseCheck = "verified" | "wrong" | "unverifiable";

export async function verifyVaultPassphrase(passphrase: string): Promise<VaultPassphraseCheck> {
  if (passphrase.length === 0) return "wrong";
  let vault: Awaited<ReturnType<typeof loadVault>>;
  try {
    vault = await loadVault(vaultPath());
  } catch {
    return "unverifiable";
  }
  if (!vault || !vaultVerifiesPassphrases(vault)) return "unverifiable";
  try {
    return (await checkVaultPassphrase(vault, passphrase)) !== "wrong" ? "verified" : "wrong";
  } catch {
    return "wrong";
  }
}

/** The passphrase to unlock the vault with, or undefined when there is none.
 *
 *  The session value wins over the env var, and the ordering matters in
 *  exactly one case: the env var is set but WRONG. The operator answers the
 *  "invalid" prompt with the right passphrase, and preferring the stale env
 *  value would make that correction unreachable for the rest of the session.
 *  That case is only REACHABLE because an unlock failure throws
 *  VaultPassphraseRequiredError with reason "invalid" -- see the throw in
 *  resolveServerEnv. While the only prompt fired on a wholly absent
 *  passphrase, a session value could never coexist with an env one and this
 *  ordering decided nothing.
 *
 *  An empty/absent session value falls through, so the plain env path is
 *  untouched. Case-insensitive on Windows via process.env's own lookup
 *  semantics -- the same property stripInternalSecretsFromEnv relies on. */
export function vaultPassphrase(): string | undefined {
  if (sessionVaultPassphrase !== null) return sessionVaultPassphrase;
  return process.env.YAW_MCP_VAULT_PASSPHRASE;
}

/**
 * Resolve `${secret:NAME}` references in an upstream server's env
 * against the local secret vault. Fail-closed:
 *   - No refs in env: pass through unchanged (free path, no vault load).
 *   - Refs present but no vault file / locked / unlock fails / missing
 *     values: THROW. Passing literal `${secret:NAME}` to the child would
 *     leak the placeholder into logs or be interpreted as a real token
 *     by some servers, which is worse than refusing to spawn.
 *
 * The spawn happens in a non-interactive MCP-server context, so there is
 * no stdin to prompt on -- writing one would corrupt the parent's JSON-RPC
 * transport. The passphrase therefore comes from the env, or from an
 * in-session MCP elicitation the server layer answers on our behalf when
 * the client supports one (see VaultPassphraseRequiredError and
 * setSessionVaultPassphrase below).
 */
export async function resolveServerEnv(
  env: Record<string, string>,
  namespace: string,
  // What this map IS, in the operator's words -- the only thing that differs
  // between a local server's env and a remote server's headers, both of which
  // resolve through this exact function. It is ONE parameter rather than two
  // (a noun and a capitalized noun) so the two spellings cannot drift apart.
  // The default reproduces the previous message bytes EXACTLY: callers, logs
  // and tests match on that text (see the VaultPassphraseRequiredError doc
  // above, and src/tests/server.test.ts's verbatim assertion).
  subject: string = "server env",
  /** Shape check on the RESOLVED values, run before anything is audited.
   *  Returns the offending KEY name, or undefined when every value is usable.
   *  Exists so a caller that will reject a value can do so before the audit
   *  claims the secret was injected. */
  validate?: (resolved: Record<string, string>) => string | undefined,
  /** Receives every DECRYPTED value keyed by secret name, so the caller can
   *  redact the bare token as well as the string it was composed into. Not
   *  called when the map carries no refs -- there is nothing to decrypt. */
  onSecretValues?: (values: Record<string, string>) => void,
): Promise<Record<string, string>> {
  // A ref-free map skips the vault entirely, so there is nothing to audit and
  // nothing decrypted -- but the caller's shape check still has to run, or an
  // unusable LITERAL value would sail past it.
  if (!hasSecretRefs(env)) {
    const bad = validate?.(env);
    if (bad) throw new InvalidResolvedValueError(bad);
    return env;
  }
  const refKeys = Object.entries(env)
    .filter(([, v]) => typeof v === "string" && v.includes("${secret:"))
    .map(([k]) => k);
  const lead = subject.charAt(0).toUpperCase() + subject.slice(1);
  // The vault is loaded BEFORE the passphrase is looked at. "No vault exists
  // yet" and "vault unreadable" are answers no passphrase can change, so
  // checking the passphrase first asked the user to type one (the
  // VaultPassphraseRequiredError below drives the in-session prompt) for a
  // vault that is not there -- and the typed value then had nothing to be
  // verified against.
  //
  // A vault that EXISTS but cannot be READ is a different failure from having
  // no vault at all, and collapsing the two told the operator to create a vault
  // they already have while the real reason (bad JSON, a truncated write,
  // EACCES) survived only in the warn line below. Keep "no vault exists yet"
  // for the null result and surface the read error on its own throw.
  let vault: Awaited<ReturnType<typeof loadVault>>;
  try {
    vault = await loadVault(vaultPath());
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log("warn", "Failed to load vault for env resolution", { error: msg });
    throw new Error(`vault unreadable: ${msg}`);
  }
  if (!vault) {
    throw new Error(`vault locked: ${subject} references \${secret:...} but no vault exists yet`);
  }
  // A vault that holds NO entries cannot satisfy any well-formed ref, whatever
  // the passphrase: every name is missing. So neither ask for a passphrase nor
  // unlock. Asking was a dead loop for a legacy vault emptied by `remove` (no
  // check marker, no entries): verifyVaultPassphrase answers "unverifiable"
  // there, the typed value is discarded, and the next activation asks again
  // until the prompt budget ran out. Unlocking was ~100 ms of scrypt per
  // activation for nothing, and on a marker-less vault it re-keys under a
  // fresh salt and evicts the module's cached key (see unlock/establishKey).
  // resolveSecretRefs never touches the key when no entry exists, so an empty
  // buffer stands in; the audit and the missing-ref refusal below run as usual.
  const noEntries = Object.keys(vault.entries).length === 0;
  const key = noEntries ? Buffer.alloc(0) : await unlockForResolve(vault, namespace, refKeys, subject, lead);
  // unlock() hands back the caller's OWN copy of the derived key (the module
  // cache keeps its own), so nothing else zeroes this one: fill it the moment
  // the decrypt is done, whether or not it threw.
  let decrypted: ReturnType<typeof resolveSecretRefs>;
  try {
    decrypted = resolveSecretRefs(env, vault, key);
  } finally {
    key.fill(0);
  }
  const { resolved, missing, malformed, values } = decrypted;
  // Hand the caller every decrypted value, keyed by secret NAME, so it can arm
  // the redactor with those as well as the composed strings. `resolved` holds
  // `Bearer <token>` for the documented `"Bearer ${secret:linear}"` shape, so
  // an upstream echoing only the bare token matched nothing -- the redactor
  // replaces exact substrings. A callback rather than a return field or a
  // module variable: the return type is consumed in several places, and a
  // module variable would be shared across concurrent connects.
  onSecretValues?.(values);

  // Caller-supplied shape check on the RESOLVED values, run before the audit
  // below. The remote branch uses it to reject a value that cannot be an HTTP
  // header: without it, that refusal happened after resolveServerEnv returned,
  // so the audit had already written "injected" for a secret that reached no
  // request and no transport. Nothing is recorded on this path -- the value was
  // decrypted and then discarded, which is neither "injected" nor "missing".
  const invalid = missing.length === 0 && malformed.length === 0 ? validate?.(resolved) : undefined;

  // Audit which secrets were consumed for this spawn -- NAME + namespace
  // only, never a value. Wrapped in try/catch (and each append is itself
  // fail-open) so a broken audit log can never block the spawn.
  //
  // Recorded BEFORE the refusal below: a FAILED spawn is exactly the case
  // an operator goes looking for in `yaw-mcp secrets audit`, and the
  // "missing" event kind is already advertised by that renderer. Audit
  // first, then refuse. recordResolveAudit itself suppresses "injected" on
  // the refusal path -- nothing reaches a child env when the spawn is
  // refused, so "injected" would be a lie (see its doc comment).
  if (!invalid) {
    try {
      await recordResolveAudit(namespace, env, missing, malformed);
    } catch (auditErr) {
      log("warn", "Failed to record secret-resolve audit (non-fatal)", {
        namespace,
        error: auditErr instanceof Error ? auditErr.message : String(auditErr),
      });
    }
  }
  // Thrown after the audit decision above so the two orderings stay in one
  // place; the caller turns the key name into its own error, where the config
  // pointer lives.
  if (invalid) throw new InvalidResolvedValueError(invalid);
  // A malformed ref refuses exactly like an absent name -- the literal must
  // never reach a child -- but it is reported in its own clause and in its
  // bounded `display` form: `missing` holds NAMES, while a malformed span is a
  // slice of an env VALUE (an unterminated `${secret:` runs to the end of the
  // value), so it goes through secrets-vault's sanitizer, never raw.
  if (missing.length > 0 || malformed.length > 0) {
    const problems: string[] = [];
    if (missing.length > 0) {
      // On an empty vault the names are simply absent, and the fix is to store
      // them -- say so, since no passphrase prompt preceded this refusal.
      const fix = noEntries ? ` (the vault holds no secrets yet; store each with \`yaw-mcp secrets set <name>\`)` : "";
      problems.push(`missing or undecryptable secret refs: ${missing.join(", ")}${fix}`);
    }
    if (malformed.length > 0) problems.push(`malformed secret refs: ${malformed.map((m) => m.display).join(", ")}`);
    throw new Error(`vault: ${problems.join("; ")}`);
  }
  return resolved;
}

const MASKED_PASSPHRASE_HMAC_KEY = randomBytes(32);

/** The passphrase this process last watched FAIL against a vault that a
 *  remembered unlock then opened, as an HMAC over the vault's key id and the
 *  passphrase under a key that exists only in this process -- never the
 *  passphrase. unlock() caches successes only, so without this every resolve
 *  in that state re-runs the whole KDF just to fail again; it is also what
 *  keeps the warning about it to one per process (per vault key and
 *  passphrase, so a different mistake is still reported). */
let maskedWrongPassphrase: string | null = null;

/** Null when the vault has no key id to bind to (nothing is memoised then). */
function wrongPassphraseDigest(vault: Parameters<typeof vaultKeyId>[0], passphrase: string): string | null {
  try {
    const keyId = vaultKeyId(vault);
    if (keyId === null) return null;
    return createHmac("sha256", MASKED_PASSPHRASE_HMAC_KEY)
      .update(keyId, "utf8")
      .update("\0")
      .update(passphrase, "utf8")
      .digest("base64");
  } catch {
    return null;
  }
}

/** resolveServerEnv's passphrase + unlock step, for a vault that holds at
 *  least one entry. Throws the prompt-driving VaultPassphraseRequiredError
 *  ("missing" / "invalid") or the corrupt-marker hand-fix; returns the
 *  caller's own key copy otherwise. */
async function unlockForResolve(
  vault: NonNullable<Awaited<ReturnType<typeof loadVault>>>,
  namespace: string,
  refKeys: string[],
  subject: string,
  lead: string,
): Promise<Buffer> {
  const passphrase = vaultPassphrase();
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    // No passphrase in this process -- but an earlier session may have
    // unlocked this vault and left a remembered unlock (vault-remember.ts):
    // the vault key, sealed by the OS user store. It is verified against the
    // vault before it is returned, and anything stale or unreadable answers
    // null, which falls through to the prompt exactly as before.
    const remembered = await recallVaultUnlock(vaultPath(), vault);
    if (remembered) return remembered;
    // `namespace` rides along with the keys. Without it this line says a
    // server is waiting on the vault without saying WHICH, and on a config
    // with several credentialed servers that is the only fact the reader
    // needs -- the thrown error carries it, but the log is what a user
    // grepping their client's stderr actually sees.
    log("warn", `${lead} carries \${secret:...} refs but YAW_MCP_VAULT_PASSPHRASE is not set`, {
      namespace,
      keys: refKeys,
    });
    throw new VaultPassphraseRequiredError(
      `vault locked: ${subject} references \${secret:...} but YAW_MCP_VAULT_PASSPHRASE is not set`,
      namespace,
      refKeys,
      "missing",
      subject,
    );
  }
  // A passphrase that does not open the vault is a question for the user, not
  // a dead end -- so it throws the SAME typed error as no passphrase at all,
  // tagged "invalid". Without this a wrong YAW_MCP_VAULT_PASSPHRASE was
  // unrecoverable in-session: the raw unlock error fell through to the generic
  // missing-credential path, which (correctly) refuses to elicit yaw-mcp's own
  // secrets, so nothing could offer the correction.
  //
  // VAULT_CHECK_CORRUPT_ERROR is NOT turned into a prompt: that error means
  // the passphrase IS correct and the check marker is damaged, so a prompt
  // would ask the user to re-type a passphrase that was never wrong and then
  // fail identically. It is re-thrown with the same hand-fix the CLI attaches
  // (vaultCheckCorruptHint), so a failed activation says how to repair it.
  // Anything else here is a decrypt failure, which is what a wrong passphrase
  // looks like.
  //
  // A passphrase already seen to fail for this vault key, with a remembered
  // unlock standing in for it (see the catch below), goes to the remembered
  // unlock first instead of through the KDF again. If that no longer answers
  // (expired, `secrets lock`), the passphrase is tried as usual.
  if (maskedWrongPassphrase !== null && wrongPassphraseDigest(vault, passphrase) === maskedWrongPassphrase) {
    const remembered = await recallVaultUnlock(vaultPath(), vault);
    if (remembered) return remembered;
  }
  let key: Buffer;
  try {
    key = await unlock(vault, passphrase);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === VAULT_CHECK_CORRUPT_ERROR) throw new Error(`${msg}. ${vaultCheckCorruptHint(vaultPath())}`);
    // A damaged v3 passphrase slot is not a prompt either. unlock answers it
    // for EVERY passphrase when the slot's digest does not match (checked
    // before any unwrap), and otherwise only for the passphrase that unwraps
    // the slot (the slot holds a key the contents do not know) -- a different
    // passphrase fails the unwrap and lands below as a wrong one. Either way
    // re-prompting for this passphrase could only loop. Its message already
    // names the CLI repair (`yaw-mcp secrets recover`); the recovery code
    // itself is never taken over MCP.
    if (msg === VAULT_SLOT_DAMAGED_ERROR) throw new Error(msg);
    // A wrong passphrase (a stale YAW_MCP_VAULT_PASSPHRASE, say) does not
    // outrank an unlock this device still remembers for the vault as it is
    // now: the remembered key is bound to the current key slot and verified.
    const remembered = await recallVaultUnlock(vaultPath(), vault);
    if (remembered) {
      // Said once: otherwise the misconfiguration is invisible until the
      // remembered unlock expires or is forgotten, and then surfaces as an
      // "invalid" prompt with nothing in the log leading up to it.
      const digest = wrongPassphraseDigest(vault, passphrase);
      if (digest === null || digest !== maskedWrongPassphrase) {
        maskedWrongPassphrase = digest;
        log(
          "warn",
          sessionVaultPassphrase === null
            ? "YAW_MCP_VAULT_PASSPHRASE is stale or wrong: it does not unlock the vault. The unlock this device remembers was used instead -- fix or unset the variable"
            : "The vault passphrase given this session does not unlock the vault. The unlock this device remembers was used instead",
          { namespace },
        );
      }
      return remembered;
    }
    log("warn", "Vault passphrase did not unlock the vault", { namespace, keys: refKeys });
    throw new VaultPassphraseRequiredError(
      `vault locked: the passphrase available to yaw-mcp does not unlock the vault (${msg})`,
      namespace,
      refKeys,
      "invalid",
      subject,
    );
  }
  // A passphrase the user TYPED this session (it verified, or it would not be
  // the session passphrase) is the sign-in to carry into later sessions:
  // remember the unlock so the next yaw-mcp process does not ask again. Not
  // for the env var -- that already persists wherever the operator put it.
  // One attempt per vault key per process, whatever its outcome.
  //
  // NOT awaited: sealing is an OS-store round trip that can take the store's
  // whole deadline (a locked keyring waiting on its own prompt), and the
  // server being started needs the key, not the record. rememberVaultUnlock
  // never rejects (the catch is belt and braces) and copies `key` before its
  // first await, so the caller is free to zero this one.
  if (sessionVaultPassphrase !== null && passphrase === sessionVaultPassphrase) {
    void rememberVaultUnlock(vaultPath(), vault, key).catch(() => undefined);
  }
  return key;
}

/**
 * Append one audit event per secret reference this spawn touched:
 *   - "missing" for each name the vault lacked, and for each reference that
 *     could not be PARSED -- recorded under its `auditName`, which is the
 *     marker plus whatever prefix of the span was legal name text
 *     (`<malformed ref> gh` for `${secret:gh token}`), never the span
 *     itself. The audit log's `secret` field is a names-only contract
 *     (secrets-audit.ts), and a malformed span is env-VALUE text that can
 *     carry a URL or a password past the typo. The schema has no
 *     "malformed" event kind, so the marker is what tells the two apart.
 *   - "injected" for each distinct secret NAME that was referenced AND
 *     actually reaches the child env.
 * Names only -- the value is never read here, let alone written.
 *
 * The two kinds are mutually exclusive per call, and that is the whole
 * point: resolution is all-or-nothing. When ANY ref is missing or malformed,
 * the caller refuses the spawn, so NOTHING is injected -- not even the refs
 * that resolved fine. Recording those as "injected" anyway told an operator
 * asking "did this server ever receive my prod token?" a false yes.
 * So: refused -> record ONLY the "missing" events (a refused spawn must
 * still leave a trail); otherwise -> record "injected", which keeps meaning
 * "went into a spawn env".
 */
async function recordResolveAudit(
  namespace: string,
  env: Record<string, string>,
  missing: string[],
  malformed: MalformedSecretRef[],
): Promise<void> {
  if (missing.length > 0 || malformed.length > 0) {
    for (const name of new Set([...missing, ...malformed.map((m) => m.auditName)])) {
      await appendAuditEvent({ server: namespace, secret: name, event: "missing" });
    }
    return;
  }
  // Single source of truth for the ref shape AND for the scan itself is
  // secrets-vault's collectSecretRefNames -- this file used to keep its own
  // byte-equivalent copy of that loop (as did meta-tools.ts and doctor-cmd.ts),
  // each re-deriving the fresh-RegExp rule the shared /g object demands.
  for (const name of collectSecretRefNames(env)) {
    await appendAuditEvent({ server: namespace, secret: name, event: "injected" });
  }
}

declare const __VERSION__: string;

// MAX_TIMEOUT_MS lives in timeouts.ts -- a leaf with no imports -- so CLI
// paths such as local-set-cmd.ts can validate `connectTimeoutMs` without
// pulling the SDK client graph in through this module. Import it from there;
// this module does not re-export it.

/** Shared parser for the three timeout env knobs -- MCP_CONNECT_TIMEOUT here,
 *  MCP_LIST_TIMEOUT below, MCP_CALL_TIMEOUT in proxy.ts. Every one of them
 *  ends up as a setTimeout delay (ours for the handshake, the SDK's for the
 *  inventory and tools/call legs), so both halves of this matter.
 *
 *  STRICT DIGIT-RUN PARSE -- the shape resolveServerCap (server-cap.ts) and
 *  the idle-threshold resolver (server.ts) already use. Number.parseInt PREFIX
 *  parses, so "3e9" is 3, "30s" is 30 and "1_000" is 1: a 3ms ceiling from a
 *  value that reads like a generous one. Every call on that leg then fails
 *  instantly, and a timeout is NOT branded a routing fault, so server.ts books
 *  each one against the upstream's health and error rate.
 *
 *  REJECT OUT-OF-RANGE RATHER THAN CLAMP. Clamping to MAX_TIMEOUT_MS turns an
 *  absurd knob into an effectively infinite one (~24.8 days): the call never
 *  settles, so the namespace's inflightCalls marker is never cleared and the
 *  namespace stops being deactivatable or idle-reapable. Falling back to the
 *  documented default is what the junk branch already does, and it is the
 *  right answer for both.
 *
 *  Trimmed first for the cmd.exe `set VAR= && ...` idiom other resolvers in
 *  this repo already document; a value that is empty once trimmed reads as
 *  unset and takes the default silently. Anything else we refuse gets one warn
 *  naming the rejected value, the ceiling, and the number actually in effect
 *  -- otherwise the operator's knob is ignored with no diagnostic at all.
 *
 *  `env` defaults to process.env; call-cmd.ts passes the env it was handed so
 *  a caller with an injected environment is not read through the real
 *  process. */
export function resolveTimeoutEnv(name: string, defaultMs: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[name];
  if (raw === undefined) return defaultMs;
  const trimmed = raw.trim();
  if (trimmed === "") return defaultMs;
  if (/^\d+$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    if (n > 0 && n <= MAX_TIMEOUT_MS) return n;
  }
  log("warn", `${name} ignored: expected a whole number of milliseconds in 1..${MAX_TIMEOUT_MS}`, {
    value: raw,
    maxMs: MAX_TIMEOUT_MS,
    usingMs: defaultMs,
  });
  return defaultMs;
}

/** Default connect timeout. Per-server `config.connectTimeoutMs` wins
 *  when present; this is the fallback used otherwise. Env override
 *  (MCP_CONNECT_TIMEOUT) tunes the FALLBACK only -- per-server config
 *  always takes precedence so a slow server can be tuned independently
 *  of the global default.
 *
 *  Resolved LAZILY on first use and memoized, like listTimeout() below and
 *  proxy.ts's callTimeout(). A module-level read fired the "ignored" warn at
 *  IMPORT, so a CLI subcommand that never connects to anything (`yaw-mcp
 *  list`, `doctor`) warned about a knob it never consumes. The memo keeps it
 *  to one warn per process, at the first connect that actually runs under the
 *  value -- the same per-call shape spawn-gate.ts's resolveMinCompliance has,
 *  minus the repeat reads, since this one sits on every connect.
 *
 *  NAMING: MCP_CONNECT_TIMEOUT, MCP_LIST_TIMEOUT and MCP_CALL_TIMEOUT predate
 *  the YAW_MCP_ prefix every other knob carries. Deliberately NOT renamed
 *  here: all three are documented, and a rename needs the honour-the-old-name
 *  fallback idle-ttl.ts already does for YAW_MCP_IDLE_THRESHOLD /
 *  MCP_CONNECT_IDLE_THRESHOLD, plus the README and the --help text. */
let defaultConnectTimeoutMs: number | undefined;
function defaultConnectTimeout(): number {
  defaultConnectTimeoutMs ??= resolveTimeoutEnv("MCP_CONNECT_TIMEOUT", 15_000);
  return defaultConnectTimeoutMs;
}

/** System-wide CPU busy fraction at or above which a local handshake that is
 *  still pending at its deadline earns ONE extension -- see
 *  connectToUpstreamOnce.
 *
 *  0.5, chosen from measurement rather than from the LoadPercentage figures
 *  the 2026-10-09 study quoted (42-100%). Those are instantaneous samples; the
 *  number read here is the AVERAGE over the wait, from os.cpus(), and on the
 *  same box under the same 8-aggregator cold start it read 0.56-0.79 per run
 *  while LoadPercentage read 90-100 -- and the runs where every oam-hosted
 *  sidecar missed the 15s deadline averaged 0.56-0.62. A process start on
 *  Windows is held up by disk and scanning as much as by CPU, so the CPU share
 *  under real contention sits lower than "saturated" suggests. An idle box
 *  reads well under it, and there a child that has not answered in 15s is a
 *  hang and still fails on time exactly as before. */
export const SATURATED_CPU_BUSY = 0.5;

/** Cumulative CPU time over every logical CPU, in the units os.cpus()
 *  reports (milliseconds). Only DIFFERENCES between two samples mean
 *  anything. */
export interface CpuTimes {
  idle: number;
  total: number;
}

function readCpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

let cpuTimesReader: () => CpuTimes = readCpuTimes;

/** Test hook: substitute the CPU-times source the connect deadline reads.
 *  Called with no argument it restores the real one. */
export function setCpuTimesReaderForTests(reader?: () => CpuTimes): void {
  cpuTimesReader = reader ?? readCpuTimes;
}

/** Busy fraction (0..1) between two samples, or null when the window carries
 *  no CPU time at all (a platform whose os.cpus() is empty, a runtime whose
 *  os.cpus() times are all 0 -- oam before 0.19.2 -- or two reads that landed
 *  inside one accounting tick). Null is unknown load, not idle: with a live
 *  child it still earns the one deadline extension (see onDeadline). */
export function cpuBusyFraction(start: CpuTimes, end: CpuTimes): number | null {
  const total = end.total - start.total;
  if (!(total > 0)) return null;
  const busy = 1 - (end.idle - start.idle) / total;
  return Math.min(1, Math.max(0, busy));
}

// Bound on per-request listTools/listResources/listPrompts after the
// initial handshake. Without this, a server that completes connect but
// then hangs on an inventory call would lock up activation forever (the
// connect-deadline timer in connectToUpstreamOnce is already cleared by the
// time we reach the listX calls). 15s matches the default connect ceiling
// (defaultConnectTimeout()) -- if a server
// can't list its own tools in 15s, surface it as a real failure.
//
// Lazy + memoized for the reason defaultConnectTimeout() gives; same naming
// caveat (MCP_LIST_TIMEOUT lacks the YAW_MCP_ prefix, not renamed).
let listTimeoutMs: number | undefined;
function listTimeout(): number {
  listTimeoutMs ??= resolveTimeoutEnv("MCP_LIST_TIMEOUT", 15_000);
  return listTimeoutMs;
}

// Cap captured stderr so a chatty server can't balloon yaw-mcp's memory.
// The cap is in UTF-16 CODE UNITS (String.prototype.slice), not bytes: 8K
// units is 8KB of ASCII and up to ~16-24KB of multi-byte text. A tail that
// size is plenty to see the last error message -- servers that emit
// multi-megabyte output to stderr before crashing are doing something
// pathological anyway.
const STDERR_RING_CAP = 8 * 1024;

// Per-category cap on how many entries we'll accept from a single
// upstream server. Without this a buggy or malicious server could
// return millions of tools and balloon yaw-mcp's memory. 1000 is well
// above what any real MCP server exposes today, and we log+truncate
// rather than reject so a slightly-over-cap server still works.
export const MAX_TOOLS_PER_SERVER = 1000;
export const MAX_RESOURCES_PER_SERVER = 1000;
export const MAX_PROMPTS_PER_SERVER = 1000;

// Bound on how many cursor'd pages a single list fetch will follow. Each
// page gets a fresh listTimeout(), so bounding pages only by the item caps
// would let a misbehaving upstream dribble one slow item per page and hold
// a single activation for up to 1000 sequential requests -- and
// connectToUpstreamOnce runs three such fetches back to back. 50 pages is
// plenty for any legitimate inventory under the item caps (real servers
// paginate in the tens-to-hundreds of items per page), and it bounds the
// worst case to pages x listTimeout() per category instead of hours.
export const MAX_LIST_PAGES = 50;

// Error categories surfaced to the caller. The dispatch/activate handlers
// use these to compose actionable messages rather than leaking raw SDK
// error strings.
export type ActivationFailureCategory =
  | "spawn_failure" // command missing (ENOENT), not executable (EACCES), or refused by the OS (EFTYPE / spawn UNKNOWN)
  | "install_failure" // process spawned but exited non-zero before handshake
  | "init_timeout" // process running but didn't complete init within the connect deadline
  // Two different failures share this one. For any server: the handshake
  // completed and something after it failed (the initial tools/list errored,
  // the server disconnected during initialization). For a REMOTE server it is
  // also EVERY non-timeout connect failure, including the ones BEFORE a
  // handshake -- ECONNREFUSED, ENOTFOUND, a 401, a bad certificate
  // (connectToUpstreamOnce's `config.type !== "local"` arm). So for a remote
  // entry this does not mean the host was ever reached.
  | "protocol_error"
  // Not classified; also the permanent config errors caught before any
  // connect (no command / no url, an invalid url, an invalid header value).
  | "unknown";

/** The `-> Fix ...` suffix of an activation error, kept as DATA beside the
 *  rendered message. `message` always ends in the BROKER's remediation
 *  ("activate it again ... on the next mcp_connect_* call"), which is the
 *  right sentence for the model reading an activate result and the wrong one
 *  for a person reading a shell command's stderr. A shell caller rebuilds its
 *  own line from these two halves -- see shellActivationMessage. */
export interface ActivationConfigPointer {
  /** The failure itself, with no pointer suffix. */
  summary: string;
  /** Which entry in which file to edit: `Fix "<ns>" in <file hint>`. No
   *  remediation verb and no trailing punctuation. Null when no edit fixes
   *  the failure and the summary already names the command that does (a git
   *  entry that is not built) -- see withoutConfigEdit. */
  fix: string | null;
}

export class ActivationError extends Error {
  constructor(
    message: string,
    public readonly category: ActivationFailureCategory,
    public readonly stderrTail?: string,
    public readonly cause?: unknown,
    /** Set when `message` carries the config pointer; undefined for the
     *  failures that never had one (a post-handshake tools/list error). */
    public readonly configPointer?: ActivationConfigPointer,
  ) {
    super(message);
    this.name = "ActivationError";
  }
}

/**
 * An activation failure worded for a SHELL reader: the same failure and the
 * same file/namespace pointer as `err.message`, with the remediation a shell
 * can act on. `message` tells its reader to "activate it again" on "the next
 * mcp_connect_* call", and a one-shot CLI process has neither.
 *
 * Returns the message unchanged for anything that carries no pointer, so a
 * caller can pass whatever it caught.
 */
export function shellActivationMessage(err: unknown): string {
  if (!(err instanceof ActivationError) || !err.configPointer) {
    return err instanceof Error ? err.message : String(err);
  }
  const { summary, fix } = err.configPointer;
  return fix === null
    ? `${summary} -> then run the command again.`
    : `${summary} -> ${fix}, then run the command again.`;
}

/**
 * The fix for a resolveServerEnv failure, worded for a SHELL reader (`audit`,
 * `call`), or null when no command fixes it or the failure's own message
 * already names the fix: an unreadable or damaged vault (its message names the
 * vault file to inspect) has no command to suggest.
 *
 * A one-shot CLI process cannot answer the in-session prompt the broker gets,
 * and holds no session passphrase: its sources are YAW_MCP_VAULT_PASSPHRASE
 * and an unlock this device remembers (unlockForResolve), which `yaw-mcp
 * secrets unlock` leaves behind. So a missing passphrase names both, a wrong
 * one can only be the env var, and a missing secret or vault is fixed by
 * storing the secret -- telling that reader to set the env var sends them to
 * a passphrase that was never the problem.
 */
export function vaultShellRemedy(err: unknown): string | null {
  if (err instanceof VaultPassphraseRequiredError) {
    return err.reason === "invalid"
      ? "YAW_MCP_VAULT_PASSPHRASE does not unlock the vault: correct it, or unset it and run `yaw-mcp secrets unlock`"
      : "Run `yaw-mcp secrets unlock` to unlock the vault on this device, or set YAW_MCP_VAULT_PASSPHRASE";
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.endsWith("but no vault exists yet")) {
    return "Store each secret with `yaw-mcp secrets set <name>`, which creates the vault";
  }
  // One refusal can carry both clauses (resolveServerEnv joins them with "; "),
  // and each has its own fix. The empty-vault form of the missing clause
  // already carries its fix, so it gets no second copy.
  const fixes: string[] = [];
  if (msg.startsWith("vault: missing or undecryptable secret refs") && !msg.includes("yaw-mcp secrets set")) {
    fixes.push("Store each missing secret with `yaw-mcp secrets set <name>`");
  }
  if (msg.startsWith("vault: ") && msg.includes("malformed secret refs: ")) {
    // No passphrase or stored secret cures a ref that does not parse: the
    // server's env in bundles.json has to be edited.
    fixes.push("Fix each malformed reference in the server's env in bundles.json to the form ${secret:NAME}");
  }
  if (fixes.length === 0) return null;
  return fixes.length === 1 ? fixes[0] : `${fixes[0]}, and ${fixes[1][0].toLowerCase()}${fixes[1].slice(1)}`;
}

/** True for a value that is itself an unresolved `${secret:NAME}` reference
 *  rather than a resolved credential. Shared by the variant builder and the
 *  replace loop so the two cannot drift: the loop SKIPS such a value (the
 *  catch-all rewrite at the end of redactSecretsInOutput is what handles it,
 *  and it hides the vault entry's NAME instead of naming the env key), and the
 *  builder must not spend variants on it either -- a percent-encoded
 *  `${secret:...}` is not a shape any credential takes. */
function isUnresolvedSecretRef(value: string): boolean {
  return value.startsWith("${secret:") && value.endsWith("}");
}

/** The length a value has to clear before it is matched against output at all.
 *  It gates BOTH ends on purpose -- the replace loop skips anything shorter,
 *  and secretMatchVariants refuses to DERIVE an encoded form from a shorter
 *  base -- so it is one constant rather than two literals: a threshold that
 *  moved in one place and not the other is exactly how a value the design skips
 *  as too short creeps back in through a longer encoding of itself. */
const SECRET_MATCH_MIN_LENGTH = 8;

/** The value as an HTML-escaping serializer would print it. A LIST rather than
 *  one string because the encoders agree on four characters and disagree on the
 *  fifth: `&` -> `&amp;`, `<` -> `&lt;`, `>` -> `&gt;` and `"` -> `&quot;` are
 *  universal, while the apostrophe comes out as `&#39;` (escape-html, lodash),
 *  `&#x27;` (Handlebars, Python's html.escape) or `&apos;` (XML-shaped
 *  serializers). Exact matching cannot pick a winner, so a value carrying an
 *  apostrophe emits all three and a value without one collapses to a single
 *  entry in the caller's dedupe. `&` is replaced FIRST so the ampersands the
 *  later replacements introduce are not escaped a second time (`<` would
 *  otherwise become `&lt;` and then `&amp;lt;`). */
function htmlEscapeVariants(base: string): string[] {
  const escaped = base.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  if (!escaped.includes("'")) return [escaped];
  return ["&#39;", "&#x27;", "&apos;"].map((apostrophe) => escaped.replace(/'/g, apostrophe));
}

/** Every FORM one resolved value can plausibly take by the time an upstream
 *  ECHOES it back, so exact-substring matching still finds it. The caller keys
 *  every variant of a value to the SAME env or secret name, so a hit still
 *  names the credential to rotate.
 *
 *  Two bases, then a transform per base:
 *
 *  - RAW and TRIMMED. undici strips leading and trailing HTTP whitespace from
 *    every header value, so a vault entry carrying edge whitespace is SENT as
 *    `Bearer tok` while the map holds `Bearer tok ` -- and the exact-substring
 *    match then finds nothing in the echo. Reachable shapes, checked rather
 *    than assumed: a LEADING space (nothing strips it), a trailing SPACE, and
 *    a doubled trailing newline. Note what is NOT one -- `secrets set --stdin`
 *    strips a single trailing newline itself (secrets-cmd.ts, the piped-stdin
 *    branch: `.replace(/\r?\n$/, "")`), so the tidiest-looking example is the
 *    one that path cannot produce; it strips ONE, so a doubled newline still
 *    arrives here. A child that reads an injected var usually trims it before
 *    echoing it back too.
 *
 *  - JSON-ESCAPED, the one that matters most. MCP servers speak JSON-RPC and
 *    the common Node loggers (pino, winston) default to JSON lines, so a value
 *    an upstream echoes is escaped the moment it lands in a document: a newline
 *    becomes a literal \n, a quote a \", a backslash a \\. A multi-line PEM, or
 *    a token carrying a quote or backslash (`Headers` accepts both, so both
 *    reach the wire), therefore comes back sharing no substring with the stored
 *    value -- and one JSON.parse on the logged line recovers the credential
 *    byte-for-byte. `JSON.stringify(v).slice(1, -1)` is exactly what the value
 *    looks like embedded IN a JSON string, minus the quotes the document adds.
 *
 *  - PERCENT-ENCODED. encodeURIComponent rewrites 24 printable-ASCII
 *    characters; the three that fall INSIDE the base64 alphabet are `+`, `/`
 *    and `=`, which is what makes a base64-shaped credential the shape worth
 *    covering here. So a gateway that bounces the failed request
 *    through a login redirect, or quotes back the query string it received,
 *    echoes %2B / %2F / %3D and matches nothing.
 *
 *  - HTML-ESCAPED. A remote answering with an HTML error page is ordinary -- an
 *    auth proxy, a WAF, a load balancer in front of the endpoint -- and the
 *    streamable-http transport puts `response.text()` straight into the error
 *    it throws, so that page reaches the redactor whole. NOT covered by the
 *    JSON variant: on the one character the two encoders share, JSON emits `\"`
 *    and HTML emits `&quot;`, which are different byte strings, so a token
 *    carrying a quote rides out of an HTML echo intact and with no ***NAME***
 *    marker to say a credential was involved at all. The other four characters
 *    (`&`, `<`, `>`, `'`) are rare in token alphabets but ordinary in a
 *    password, which is a credential this map holds just as often. See
 *    htmlEscapeVariants for why the apostrophe costs three entries.
 *
 *  - CASE-FOLDED, but ONLY for an all-hex value. An upstream that normalizes a
 *    token before printing it (a case-insensitive compare path logging its
 *    normalized form) echoes a case this map does not hold. Deliberately NOT
 *    applied to every value: this function is handed the whole resolved env,
 *    most of which is ordinary configuration, and a case-insensitive pass would
 *    replace a Windows path or a URL merely MENTIONED in the output in another
 *    case -- costing the reader the path the error was actually about while
 *    hiding no credential. Hex is the carve-out because folding it is LOSSLESS,
 *    so the folded echo IS still the credential; for a mixed-alphabet token it
 *    is not, and there is nothing to recover. The gate is /^[0-9a-f]+$/i, which
 *    also admits digit-only runs -- a date, a timestamp -- and those DO collide
 *    with prose. Harmless rather than fixed: for a digit-only value both folds
 *    are the identity, so they add no variant the raw match did not already
 *    carry. It is the losslessness that earns the carve-out, not any claim that
 *    hex cannot appear in ordinary text.
 *
 *  NOT EXHAUSTIVE. The gap is other ENCODERS of shapes already in the list, not
 *  shapes nobody thought of, so the four above are "the common encoders" rather
 *  than "every encoder". Each of these was reproduced; none is covered:
 *
 *  - Other runtimes' JSON differs from Node's. Python's `json.dumps` defaults
 *    to `ensure_ascii=True` and escapes every non-ASCII character as `\uXXXX`;
 *    Go's `encoding/json` escapes `&`, `<` and `>` as `\u0026`, `\u003c`
 *    and `\u003e`. A non-ASCII password -- an ordinary shape for a credential --
 *    echoed by a Python upstream therefore still leaks whole.
 *  - `URLSearchParams` / form-urlencoded, which is the standard OAuth redirect
 *    encoder, differs from encodeURIComponent: a space becomes `+` rather than
 *    `%20`, and `~`, `!`, `'`, `(` and `)` are percent-encoded where
 *    encodeURIComponent leaves them alone.
 *  - Double percent-encoding across a redirect chain (`%2F` -> `%252F`), which
 *    a second hop that re-encodes what it received produces.
 *
 *  Each is one more replace chain, so the reason to stop is not cost: every
 *  entry widens the map matched against arbitrary output, and these are
 *  progressively rarer than the four above.
 *
 *  REJECTED:
 *
 *  - BASE64 re-encoding of the value. Not a false-match risk -- a base64 blob
 *    of a high-entropy value collides with nothing -- but it cannot be done
 *    honestly. base64 of a SUBSTRING appears in the output only when that
 *    substring starts on a 3-byte boundary, so the realistic shape,
 *    `base64("user:" + token)`, does not contain `base64(token)`. It would
 *    cover the whole-value re-encode alone while reading like coverage of
 *    re-encoding. It is also the wrong CLASS: JSON escaping and percent
 *    encoding are applied by the echo to whatever string it holds, whereas
 *    base64 is applied to a credential before USE -- which would mean the map
 *    should be holding the encoded form in the first place.
 *
 *  - Unicode normalization, shell quoting, regex escaping: no reproduced shape,
 *    so they would be guesses paid for on every call.
 *
 *  The floor (SECRET_MATCH_MIN_LENGTH) is enforced HERE as well as in the
 *  caller's replace loop, and the two are not redundant. No transform above
 *  SHORTENS its base (several are the identity on a value with nothing to
 *  escape, and the hex fold is equal-length by construction), so a floor
 *  checked only at match time is a floor on the
 *  ENCODED string rather than on the credential: a 7-char config snippet the
 *  design deliberately skips clears the bar as a 9-char JSON escape, and a
 *  6-char path clears it percent-encoded -- and the redactor then mangles
 *  exactly the ordinary output the floor exists to keep readable. So a base
 *  under the floor emits no derived form at all: a value too short to match raw
 *  cannot match encoded either. The base itself is still emitted, and still
 *  floored by the loop, which is what keeps the TRIMMED base -- the one
 *  transform that can SHORTEN a value -- honest.
 *
 *  For an ordinary non-hex token (letters, digits, `_`, `-`) every transform IS
 *  the identity, so the caller's dedupe collapses the list back to the single
 *  entry this function used to produce -- the list only grows for a value that
 *  actually needs escaping, or for hex. */
function secretMatchVariants(value: string): string[] {
  const bases = [value];
  const trimmed = value.trim();
  if (trimmed !== value) bases.push(trimmed);
  if (isUnresolvedSecretRef(trimmed)) return bases;

  const variants: string[] = [];
  for (const base of bases) {
    variants.push(base);
    // Gate the DERIVED forms on the BASE, not on what they produce. Everything
    // below lengthens its input, so a base under the floor would otherwise
    // re-enter matching as a longer encoding of itself -- see the floor
    // paragraph above. The raw base pushed on the line above is still emitted
    // and still floored by the caller.
    if (base.length < SECRET_MATCH_MIN_LENGTH) continue;
    variants.push(JSON.stringify(base).slice(1, -1));
    try {
      variants.push(encodeURIComponent(base));
    } catch {
      // encodeURIComponent throws URIError on a lone surrogate, which a value
      // decoded from a truncated buffer can carry. Skip that one variant
      // rather than letting a redactor that runs ONLY on the failure path
      // throw and replace the ActivationError with a URIError.
    }
    variants.push(...htmlEscapeVariants(base));
    if (/^[0-9a-f]+$/i.test(base)) {
      variants.push(base.toLowerCase(), base.toUpperCase());
    }
  }
  return variants;
}

/** The LOCAL branch's redaction map: what redactSecretsInOutput may replace
 *  in a child's stderr. Vault-sourced values go in whole -- every env entry
 *  that was written as a `${secret:NAME}` ref (resolved form, keyed by the env
 *  name) plus the bare decrypted values keyed by secret name -- and a LITERAL
 *  entry goes in only when its NAME reads as a credential under the same
 *  classifier credentialShapedParentEnv applies to the inherited env, or when
 *  its VALUE is a URL carrying a userinfo password (hasUrlPassword: a literal
 *  DSN under DATABASE_URL). Any other literal under a non-credential name
 *  (DATA_DIR, BASE_URL, PROJECT_PATH) is configuration the reader needs to
 *  see, and redacting it hid the path an error was about while protecting
 *  nothing.
 *
 *  The ref test is a plain substring check on the CONFIG value, the same one
 *  resolveServerEnv's refKeys uses, so a ref that resolution left alone still
 *  counts as vault-sourced. The bare secret values are merged by
 *  mergeSecretValues, which keeps a same-named env entry holding a DIFFERENT
 *  value instead of dropping it. */
function localRedactionMap(
  configEnv: Record<string, string>,
  serverEnv: Record<string, string>,
  secretValues: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(serverEnv)) {
    if (typeof v !== "string") continue;
    const raw = configEnv[k];
    if ((typeof raw === "string" && raw.includes("${secret:")) || isCredentialEnvName(k) || hasUrlPassword(v)) {
      out[k] = v;
    }
  }
  return mergeSecretValues(out, secretValues);
}

/** Merge the bare decrypted values (keyed by VAULT SECRET NAME) into a
 *  redaction map keyed by ENV / HEADER NAME. The two namespaces can collide:
 *  `{ GITHUB_TOKEN: "ghp_literal", GH_TOKEN: "${secret:GITHUB_TOKEN}" }`
 *  puts a literal under `GITHUB_TOKEN` and a different vault value under the
 *  secret name `GITHUB_TOKEN`, and a plain spread silently dropped the
 *  literal from the map -- so it was no longer redacted. On a collision with
 *  a different value the secret goes in under `secret:<name>` instead (the
 *  marker then reads `***secret:GITHUB_TOKEN***`, still naming the vault entry
 *  to rotate); an equal value needs no second entry. Exported for tests. */
export function mergeSecretValues(
  base: Record<string, string>,
  secretValues: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = { ...base };
  for (const [name, value] of Object.entries(secretValues)) {
    if (typeof value !== "string") continue;
    if (!Object.hasOwn(out, name)) out[name] = value;
    else if (out[name] !== value) out[`secret:${name}`] = value;
  }
  return out;
}

/** True when `value` is a URL whose userinfo carries a password --
 *  `postgres://user:pass@host`, or Redis's empty-user `redis://:pass@host`.
 *  The name classifier cannot see this case: DATABASE_URL / REDIS_URL /
 *  MONGODB_URI are not credential-shaped NAMES, yet a literal DSN under one
 *  holds the password inline, and a driver that echoes its DSN on a failed
 *  connect would put it in the stderr tail. A URL with no userinfo, or a user
 *  without a password, stays readable like any other configuration.
 *
 *  The userinfo is read up to the LAST `@` (splitUserinfo, shared with
 *  displayRemoteUrl), because an UNENCODED password can hold `/`, `?`, `#` or
 *  a space (a base64 key does), and a matcher that stopped at the first `/`
 *  or space let `postgres://user:abc/def==@host/db` through as config. The
 *  user half still stops at the first `:` and holds no `/` or space, so a
 *  path or query `@` with no colon ahead of it (`https://host/@org/mcp`,
 *  `https://host/mcp?user=a@b.example`) stays readable. What over-matches is
 *  any `:` that comes before the first `/` or space, with an `@` somewhere
 *  after it -- the user half stops only at `/`, whitespace or `:`, not at `?`
 *  or `#`. In practice that is a port (`https://host:8443/mcp?user=a@b.example`
 *  reads as user `host`, password `8443/mcp?user=a`) or a colon in the query
 *  of a path-less URL (`https://host?t=12:00&u=a@b.example` reads as user
 *  `host?t=12`), and the whole value is redacted. Redacting a config value
 *  the reader could have seen costs less than printing a key. */
function hasUrlPassword(value: string): boolean {
  const { scheme, userinfo } = splitUserinfo(value.trim());
  return scheme !== "" && userinfo !== null && /^[^/\s:]*:[\s\S]/.test(userinfo);
}

/** Splits a url string at the userinfo boundary: the scheme (`https://`, or
 *  "" when there is none), everything before the LAST `@` after it (null when
 *  there is no `@`), and what follows that `@`. The last `@`, not the first,
 *  because an unencoded credential can itself hold `/`, `?`, `#`, a space or
 *  an `@`; see displayRemoteUrl and hasUrlPassword for the over-trim this
 *  accepts when a path or query holds an `@`. */
function splitUserinfo(raw: string): { scheme: string; userinfo: string | null; rest: string } {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(raw)?.[0] ?? "";
  const tail = raw.slice(scheme.length);
  const at = tail.lastIndexOf("@");
  if (at === -1) return { scheme, userinfo: null, rest: tail };
  return { scheme, userinfo: tail.slice(0, at), rest: tail.slice(at + 1) };
}

/** A remote entry's url as an error message may quote it: scheme, host and
 *  path, with the userinfo and the query string left out. Both are places a
 *  hosted MCP's key is commonly written (`https://user:key@host/mcp`,
 *  `https://host/mcp?api_key=...`), and the connect-failure messages that
 *  quote the url are logged and returned to the model. The remote redaction
 *  map cannot catch them: it holds the resolved headers only.
 *
 *  A dropped query (or fragment) is shown as `?...` so the reader can tell
 *  the url was shortened rather than misread. The PATH is kept: it is what
 *  tells one endpoint from another, so a key written as a path segment is
 *  still shown.
 *
 *  Takes the raw config string, not a URL, because one caller is reporting
 *  that the string does not parse; that case is scrubbed textually.
 *
 *  An UNENCODED credential can hold `/`, `?`, `#` or a space (a base64 key
 *  does), and then the userinfo does not end where a parser says it does:
 *  `https://abc/def==@host/mcp` parses cleanly with the host `abc` and the
 *  rest of the key in the path. So the parsed parts are trusted only when no
 *  `@` is left in the path, query or fragment. Otherwise everything up to the
 *  LAST `@` of the string is dropped, and shown as `...@` unless it was a
 *  plain userinfo. That over-trims a url whose path or query legitimately
 *  holds an `@` (`https://host/mcp?user=a@b.example` shows as
 *  `https://...@b.example`); the two cannot be told apart, and a shortened
 *  url in an error message costs less than a quoted key. Exported for
 *  tests. */
export function displayRemoteUrl(raw: string): string {
  try {
    const u = new URL(raw);
    // A host-less parse is a scheme-less typo the parser read as an opaque
    // url ("localhost:3000/mcp" has the scheme "localhost:"); rebuilding it
    // from parts would print a url the operator never wrote.
    if (u.host !== "" && !`${u.pathname}${u.search}${u.hash}`.includes("@")) {
      return `${u.protocol}//${u.host}${u.pathname}${u.search || u.hash ? "?..." : ""}`;
    }
  } catch {
    // Not parseable: scrubbed textually below.
  }
  const withoutQuery = (s: string) => s.replace(/[?#][\s\S]*$/, "?...");
  // The userinfo is cut BEFORE the query: cutting the query first would stop
  // at a `?` or `#` inside the credential and leave what precedes it.
  const { scheme, userinfo: dropped, rest } = splitUserinfo(raw);
  if (dropped === null) return `${scheme}${withoutQuery(rest)}`;
  return `${scheme}${/[/?#\s]/.test(dropped) ? "...@" : ""}${withoutQuery(rest)}`;
}

/** The credential-shaped slice of the PARENT env -- the half of the child's
 *  environment no caller hands in. See the SCOPE section of
 *  redactSecretsInOutput below for why it belongs in the redaction map and why
 *  the selector is credentials.ts's classifier rather than a name regex.
 *
 *  Read FRESH on every call rather than memoized at module load:
 *  scrubInternalSecretsFromProcessEnv mutates process.env at runtime, and a
 *  cached snapshot would keep matching a value that is no longer there (or
 *  miss one set after boot). This runs only on a failure path, where an
 *  Object.entries walk over the env is not measurable next to the spawn that
 *  just died.
 *
 *  The >=8-char floor is applied here as well as in the caller's replace loop,
 *  for the same reason secretMatchVariants applies it: a short value must not
 *  re-enter matching as a longer encoding of itself. */
function credentialShapedParentEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string" || v.length < SECRET_MATCH_MIN_LENGTH) continue;
    if (!isCredentialEnvName(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Redact secret values out of captured stderr before embedding it in error
 * messages. A server that crashes during init often echoes the bad value
 * back ("invalid token: ghp_abc123..."), and that string flows up into the
 * ActivationError -- which is logged, surfaced to the LLM, and often
 * pasted into bug reports. We never want the resolved cleartext to land
 * there.
 *
 * Strategy: for each value in the redaction map, replace exact occurrences
 * with `***ENVKEY***`, where ENVKEY is the env var (or vault entry) the
 * value was bound to (e.g. a leaked GITHUB_TOKEN value becomes
 * `***GITHUB_TOKEN***`). Naming the key keeps the message actionable --
 * the reader learns WHICH credential the server rejected without ever
 * seeing it. We also drop ${secret:NAME} literals themselves to
 * `${secret:***}` in case any leaked unresolved.
 *
 * WHAT THE MAP HOLDS (localRedactionMap builds it for the local branch): the
 * values that came from the vault -- every env entry written as a
 * `${secret:NAME}` ref, in resolved form, plus the bare decrypted values
 * keyed by secret name -- and any LITERAL entry whose NAME reads as a
 * credential under credentials.ts's isCredentialEnvName. It used to be the
 * entire resolved env, which turned a long literal path or URL (DATA_DIR,
 * BASE_URL) into `***DATA_DIR***` wherever the child mentioned it: the one
 * string the error was about, hidden, with no credential protected. On a
 * remote entry the map is the whole resolved HEADERS block -- headers exist
 * on that branch to carry credentials, and a header name says nothing a
 * name heuristic could use.
 *
 * The redactor is conservative: short values (under SECRET_MATCH_MIN_LENGTH,
 * 8 chars) are skipped to avoid mangling unrelated substrings; the goal is to
 * catch the high-entropy tokens that look like secrets, not redact the entire
 * output. That floor is on the STORED value, so a value below it does not
 * re-enter matching through a longer encoding of itself either.
 *
 * Matching is against a VARIANT LIST per value (secretMatchVariants, defined
 * directly above), not the single stored string, because the transform that
 * defeats an exact match is applied by the ECHO -- a JSON logger, a redirect
 * builder -- not by anything on this side. That list is not exhaustive either;
 * its own doc block names the encoders it does not cover.
 *
 * STILL NOT COVERED, and not fixable by adding more variants. These are limits
 * of substring matching itself, so the list below is not a coverage claim:
 *
 *   - A value BROKEN across lines. Reads exotic if you picture a fixed-width
 *     logger, but the dominant trigger is Node's OWN default object formatting:
 *     util.inspect, which is what a plain `console.error({ key })` in a child
 *     goes through, renders a long MULTI-LINE string as one quoted chunk per
 *     line joined with ` +`. So a PEM -- the exact credential shape the
 *     JSON-escaped variant exists for -- comes back as
 *     `'-----BEGIN PRIVATE KEY-----\n' +` / `'MIIB...'`, and NEITHER the raw
 *     value nor its JSON escape is a contiguous run of that output (measured on
 *     Node 22, which splits only once the rendering also exceeds the 80-column
 *     breakLength; a short two-line value stays on one line and still matches).
 *     A single-line token is not split by inspect at any length -- that one
 *     does need a fixed-width formatter, and is the rarer case of the two.
 *   - A token straddling the stderr-ring cut. The ring is the `stderrRing`
 *     accumulator on the local-spawn path, whose `.slice(-STDERR_RING_CAP)`
 *     keeps only the newest STDERR_RING_CAP code units of decoded stderr, so
 *     a token written across that boundary survives into the tail as a
 *     SUFFIX, and a suffix matches nothing.
 *   - An upstream that echoes only a PREFIX ("key lin_api_9f... was
 *     rejected"). Same shape, other end.
 *
 * Each of those leaks a PARTIAL credential -- worth less than the whole one,
 * but worth something, and none of them emits a ***NAME*** marker, so nothing
 * in the message even says a credential was involved. Closing them means
 * leaving exact substrings for a fuzzy or entropy-based matcher, which trades
 * away this function's most important property: it cannot mangle output that
 * does not contain the secret. That trade has not been made here.
 *
 * SCOPE -- two sources, and the second is why this does not take the caller's
 * word for it. Call sites hand in the RESOLVED SERVER ENV (the values yaw-mcp
 * itself injected from bundles.json and the vault, or the resolved request
 * headers on a remote). But the child ALSO receives the whole inherited parent
 * env (`stripInternalSecretsFromEnv(process.env)`, spread under serverEnv at
 * the spawn), so a credential the user exported in their own shell or put in
 * the CLIENT's env block -- GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY, NPM_TOKEN --
 * is equally available for a crashing child to echo on stderr, and that tail
 * reaches the ActivationError, the log, and the model's context. So the
 * credential-shaped part of process.env is merged in HERE rather than at the
 * call sites: this is the choke point every caller already goes through, and a
 * future call site cannot forget to pass it.
 *
 * WHICH parent entries, and why not the obvious regex. Selection is by KEY
 * NAME through credentials.ts's isCredentialEnvName -- the same classifier
 * that decides what the user may be asked to type into a secret prompt. A
 * plain /(TOKEN|SECRET|PASS|API_?KEY|CREDENTIAL)/i is the tempting spelling
 * and it is wrong in the expensive direction: it matches BYPASS_CACHE,
 * COMPASS_HOME and MONKEY_CAGE, and this function REPLACES the values it is
 * given, so a false positive on a low-entropy value mangles ordinary
 * diagnostic output. The segment-and-suffix rules in credentials.ts were
 * written against exactly those names. The >=8-char floor below is the second
 * gate, which is what keeps PATH / HOME / a short version string intact even
 * if a name slips through.
 *
 * STILL NOT COVERED: a credential parked in a key that does not READ as one
 * (`MY_THING=ghp_...`). Catching that needs value-shape or entropy matching,
 * which is the trade the section above refuses -- so it is a limit, not a
 * TODO. Values are matched by exact substring either way; nothing here
 * inspects the child's stderr for credential SHAPES.
 */
export function redactSecretsInOutput(text: string, env: Record<string, string>): string {
  let out = text;
  // Expand each value into its variant list (secretMatchVariants) and treat
  // every variant as a plain extra entry under the SAME key, so a hit still
  // names the credential to rotate rather than reporting an anonymous match.
  // Fixed here rather than at the header call site because this is the choke
  // point every caller goes through, and the local/stdio path meets the same
  // encoded-echo shapes the remote one does.
  //
  // Deduped by the variant STRING. Most transforms are the identity for an
  // ordinary token, so without this the same regex would run three or four
  // times per value; and when two DIFFERENT env keys hold the same value, one
  // entry is what already happened in practice (the first replace consumed
  // every occurrence and the second found nothing) -- the set just makes that
  // explicit and keeps a key naming it.
  //
  // TWO passes, RAW values first, because the marker names the credential to
  // ROTATE and pointing at the wrong entry is worse than an anonymous match.
  // One value's derived variant can equal a DIFFERENT value's raw string (a
  // path's JSON escape is a plausible token; a path's percent-encoding is a
  // plausible value of the _URL twin sitting next to it in the same env). With
  // a single pass the winner is whichever env key Object.entries happened to
  // yield first, so a real credential in the output gets reported under the
  // path's key. Claiming every raw string before any derived one makes the rule
  // "the value that IS this string owns it" instead of "whoever got there
  // first", and a raw string too short to matter still only blocks the identical
  // string, which the floor below would have skipped anyway.
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  const claim = (k: string, variant: string): void => {
    if (seen.has(variant)) return;
    seen.add(variant);
    entries.push([k, variant]);
  };
  //
  // TWO SOURCES, resolved env FIRST in both passes. When the same value sits
  // under a server-env key and a parent-env key (the common shape: the user
  // exports GITHUB_TOKEN and the bundle passes it straight through), the
  // dedupe keeps whichever claimed it, and the SERVER key is the more
  // specific of the two -- it names the bundles.json entry to edit.
  const sources: Array<Record<string, string>> = [env, credentialShapedParentEnv()];
  for (const source of sources) {
    for (const [k, v] of Object.entries(source)) {
      if (typeof v !== "string") continue;
      claim(k, v);
    }
  }
  for (const source of sources) {
    for (const [k, v] of Object.entries(source)) {
      if (typeof v !== "string") continue;
      for (const variant of secretMatchVariants(v)) claim(k, variant);
    }
  }
  // Replace longest values first. When one secret value is a substring of
  // another (e.g. a token and that same token with a suffix), a short-first
  // pass can redact the inner value and leave a real-secret suffix exposed.
  // Descending-by-length order guarantees the containing value is redacted
  // whole before any of its substrings is considered.
  //
  // ONE flat sort over every (key, variant) pair, not a sort per secret --
  // that is what makes CONTAINMENT hold ACROSS secrets, which is where the
  // variants make it harder. A variant can now be LONGER than another secret's
  // raw value (a token containing a quote is shorter than its own JSON-escaped
  // form, which in turn can contain a second secret's raw value whole), so
  // grouping by secret, or sorting the env entries before expanding them, would
  // let a short raw value redact the inside of a longer escaped one and leave
  // the tail of a real credential in the clear.
  //
  // What longest-first buys is exactly CONTAINMENT: whenever one entry contains
  // another, the container is replaced first, so no later pass can strand a real
  // tail. It does NOT make two DISTINCT secrets that OVERLAP in the echoed text
  // both come out whole -- where A's escaped form ends INSIDE B's raw span,
  // replacing the longer A first eats the shared bytes and B stops matching,
  // leaving B's remainder in the clear (A=`aaaa"bbbb`, B=`bbbbCCCC`, echoed
  // JSON-escaped, strands `CCCC`).
  //
  // Measured rather than assumed, 4000 pairs each way: two INDEPENDENT random
  // values echoed back to back never strand a byte (0/4000 -- adjacency is not
  // overlap, since B is still whole after A is replaced), while values built to
  // share bytes at the boundary strand every time (4000/4000). So this is not a
  // dice roll the ordering could win: it needs two secrets whose values actually
  // overlap in the output, and no ordering of a substring replacer survives that
  // -- whereas every ordering other than longest-first loses containment, which
  // is the case that shows up in practice.
  entries.sort(([, a], [, b]) => b.length - a.length);
  for (const [k, v] of entries) {
    // The other end of the floor secretMatchVariants gates emission on. This
    // one catches what still reaches the loop under it: a TRIMMED base (the one
    // transform that shortens) and a raw value that was always too short. That
    // floor is what keeps the regex off unrelated substrings.
    if (v.length < SECRET_MATCH_MIN_LENGTH) continue;
    // Skip values that are themselves an unresolved ${secret:...} literal.
    if (isUnresolvedSecretRef(v)) continue;
    // A replacer FUNCTION, not a replacement string: String.replace expands
    // $&, $` and $' inside a string replacement, and k is an env key or an
    // HTTP header name from config (`$` and `&` are both legal in a header
    // name), so a key like `X-$&` would paste the matched secret straight
    // back into the marker.
    out = out.replace(new RegExp(escapeRegex(v), "g"), () => `***${k}***`);
  }
  // Catch unresolved literals too (defense in depth). The shared SECRET_REF_RE,
  // not a local copy, so a widened name class is masked here as well; passing
  // the /g object straight to String.replace is the one sharing secrets-vault
  // documents as safe (replace zeroes lastIndex before and after).
  out = out.replace(SECRET_REF_RE, "${secret:***}");
  return out;
}

/**
 * Point the reader at the config they can actually edit. Shared by the
 * resolver-failure path and the connect-failure path so both carry the same
 * suffix -- a failure that skips it reads as an unclassified transport error
 * with nowhere to go. This used to append a dashboard deep-link
 * (#server-<id>); that dashboard is gone and the URL 404s, so naming the local
 * file and namespace is both accurate and more actionable -- the LLM can tell
 * the user exactly what to open.
 *
 * The file is named through bundlesFileHint("defines-it"), the same two-location
 * spelling server.ts's own messages use, not a bare ~/.yaw-mcp/bundles.json: a
 * trusted project-local .yaw-mcp/bundles.json replaces the user-global file
 * outright while it is in effect (local-bundles.ts -- no merge), so a pointer
 * at the global file sends a project-local server's fix to a file this session
 * never reads.
 *
 * Returns the ActivationError itself rather than a decorated string, so the
 * suffix cannot be attached without also being recorded as data (below).
 *
 * It does NOT order a restart. This suffix rides every activation and connect
 * failure into the text the LLM reads and relays, so it is the most-read
 * sentence yaw-mcp prints -- and "then restart this MCP client" stopped being
 * true when bundles.json became a live re-read at meta-tool boundaries. The
 * fixed entry is loaded by the next activate, which is both cheaper and the
 * thing the reader was about to do anyway.
 *
 * "Activate it again ... on the next mcp_connect_* call" is the BROKER's
 * remediation, and this function has callers with no broker: `yaw-mcp call`
 * and the start check behind `yaw-mcp add` run it from a shell. So the two
 * halves also ride the error as data (ActivationError.configPointer), for
 * shellActivationMessage to re-render with a remediation a shell can act on.
 */
function withConfigPointer(
  summary: string,
  config: UpstreamServerConfig,
  category: ActivationFailureCategory,
  stderrTail?: string,
  cause?: unknown,
): ActivationError {
  const fix = `Fix "${config.namespace}" in ${bundlesFileHint("defines-it")}`;
  // ASCII arrow on purpose: this suffix rides every activation error into the
  // stderr log, and a `->` survives a Windows console codepage where the
  // Unicode arrow renders as mojibake and then gets pasted into bug reports.
  return new ActivationError(
    `${summary} -> ${fix}, then activate it again -- the edit is picked up on the next mcp_connect_* call, with no client restart.`,
    category,
    stderrTail,
    cause,
    { summary, fix },
  );
}

/**
 * withConfigPointer for a failure NO edit to bundles.json fixes: the summary
 * already names the command that does (`yaw-mcp sidecars install` for a git
 * entry that is not built, `yaw-mcp update <ns>` for one with no pinned
 * commit). Appending `Fix "<ns>" in <file>` there told the reader to go and
 * edit an entry with nothing wrong in it, in the sentence they are most likely
 * to act on. The remediation half stays, minus the edit: run the command, then
 * activate again.
 *
 * Still carries a configPointer (with `fix: null`) so a shell caller gets its
 * own ending from shellActivationMessage instead of "activate it again".
 *
 * Used ONLY for the git preflight. The other two callers the same objection
 * was raised against keep the file pointer on purpose: a resolver failure (uv
 * download, checksum, a wedged oam) is caught as one undifferentiated error
 * and an edit can route around it (`runtime: "node"`, a different command),
 * and a remote 401 is usually fixed by editing that entry's `headers`.
 */
function withoutConfigEdit(
  summary: string,
  category: ActivationFailureCategory,
  stderrTail?: string,
  cause?: unknown,
): ActivationError {
  return new ActivationError(
    `${summary} -> then activate it again -- no client restart is needed.`,
    category,
    stderrTail,
    cause,
    { summary, fix: null },
  );
}

/** The longest failed-build tail an activation error quotes. The full record
 *  stays in the `.failed` file; this is the part a reader acts on. */
const GIT_FAILED_TAIL_CAP = 600;

/** A quoted failed-build tail inside the cap: BOTH ends. Capping only the end
 *  cut off the headline -- an npm ERESOLVE header or the first "error:"
 *  line arrives before pages of dependency noise, and the trailing lines
 *  carry the final fatal. Keeping half of each means the reason a build
 *  failed is named whatever end a given tool reports it at. */
function quotedFailedTail(tail: string): string {
  const t = tail.trim();
  if (t.length <= GIT_FAILED_TAIL_CAP) return t;
  const half = Math.floor((GIT_FAILED_TAIL_CAP - 5) / 2); // room for "\n...\n"
  return `${t.slice(0, half)}\n...\n${t.slice(-half)}`;
}

/** A `.failed` record's step and tail, or null when there is none or it is not
 *  the shape a failed build writes. Printable ASCII and newlines only: the tail
 *  is a build tool's output, and it lands in text a terminal and an LLM read.
 *  Line endings and tabs are normalized BEFORE that filter (CR/CRLF to LF, a
 *  tab to two spaces): a build on Windows writes CRLF, and filtering first put
 *  a `?` at the end of every quoted line and a `?` run in every indent. */
export async function readGitFailedRecord(file: string): Promise<{ step: string; tail: string } | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { step, tail } = parsed as { step?: unknown; tail?: unknown };
  if (typeof step !== "string" || typeof tail !== "string") return null;
  const ascii = (s: string): string =>
    s
      .replace(/\r\n?/g, "\n")
      .replace(/\t/g, "  ")
      .replace(/[^\n\x20-\x7e]/g, "?");
  return { step: ascii(step), tail: quotedFailedTail(ascii(tail)) };
}

/**
 * Why a git entry has nothing to launch on this machine, or null when its build
 * is ready (or the entry is not a git entry). A build is ready only once its
 * `<sha12>.built` marker is valid (git-build-state.ts readBuildMarker) -- the
 * build writes it last, outside the checkout.
 *
 * Reads at most two files and spawns nothing: cloning or building runs repo
 * code, which only ever happens behind an explicit consent, never on an
 * activate or a prewarm.
 */
export async function gitBuildMissing(
  config: UpstreamServerConfig,
  home?: string,
  /** False when the repo has no script consent on this machine: the hint then
   *  says a non-interactive run needs --yes. Left out where it is not known. */
  consented?: boolean,
): Promise<string | null> {
  const git = config.git;
  if (!git) return null;
  const ns = config.namespace;
  if (!git.commit) {
    return `"${ns}" is a git server with no pinned commit, so there is no build to start. Pin one with: yaw-mcp update ${ns}`;
  }
  if (gitEntryBuilt(ns, git, home)) return null;
  let message = `"${ns}" is not built on this machine (git ${git.commit.slice(0, 7)}). Run: yaw-mcp sidecars install`;
  if (consented === false) {
    message +=
      " (off a TTY: yaw-mcp sidecars install --yes, which allows the repo's install and build scripts to run, asked once per repo)";
  }
  const failed = await readGitFailedRecord(gitFailedPath(ns, git.commit, home));
  if (failed) message += `. Its last build failed at ${failed.step}: ${failed.tail}`;
  return message;
}

/** Whether a git entry's repo may run its scripts here, for the not-built hint;
 *  undefined for any other entry. Imported on demand: git-source.ts imports
 *  this module, so a static import back would be a cycle. Only reached for a
 *  git entry, and gitBuildMissing reads it only when the build is missing. */
async function gitRepoConsented(config: UpstreamServerConfig): Promise<boolean | undefined> {
  if (!config.git?.commit || gitEntryBuilt(config.namespace, config.git)) return undefined;
  const { hasRepoConsent } = await import("./git-source.js");
  return hasRepoConsent(config.git.url, homedir());
}

/** Record that the file this activation loaded from uses the build: the only
 *  record a project honoured through YAW_MCP_TRUST_PROJECT outside the cwd
 *  would otherwise get. A hint for GC (which derives what is live from the
 *  files themselves), never a reason to fail the activation; it never waits
 *  for the git lock. Imported on demand, as above. */
async function recordActivatedGitPin(namespace: string, commit: string): Promise<void> {
  try {
    const { recordLoadedGitPin } = await import("./git-source.js");
    await recordLoadedGitPin(namespace, commit, { home: homedir(), cwd: process.cwd() });
  } catch (e) {
    log("debug", "Could not record the git build an activation uses", { namespace, error: (e as Error).message });
  }
}

/** The libuv code of a spawn the OS refused because of the FILE, not because
 *  the file is missing: EFTYPE (an empty, truncated or non-program file), or
 *  UNKNOWN on a spawn (libuv's catch-all for a Win32 error its table does not
 *  name -- a binary for another CPU architecture, measured on Windows ARM64
 *  with an ARM32 exe). Both arrive as a bare "spawn EFTYPE" / "spawn UNKNOWN"
 *  that names neither the file nor the cause, so they get their own message.
 *  Read off `code`/`syscall`, not the message. */
function unstartableFileCode(err: unknown): "EFTYPE" | "UNKNOWN" | null {
  if (typeof err !== "object" || err === null) return null;
  const { code, syscall } = err as { code?: unknown; syscall?: unknown };
  if (code === "EFTYPE") return "EFTYPE";
  if (code === "UNKNOWN" && typeof syscall === "string" && syscall.startsWith("spawn")) return "UNKNOWN";
  return null;
}

/** The raw Win32 code oam (from 0.19.2, #450) puts on an UNKNOWN system error
 *  as a non-enumerable `winError`. Absent on node and older oam. */
function winErrorOf(err: unknown): number | undefined {
  const value = typeof err === "object" && err !== null ? (err as { winError?: unknown }).winError : undefined;
  return typeof value === "number" ? value : undefined;
}

/** ERROR_EXE_MACHINE_TYPE_MISMATCH. Also what a non-program file named .exe
 *  gives (measured on oam 0.19.2), so it does not prove a wrong architecture. */
const WIN32_EXE_MACHINE_TYPE_MISMATCH = 216;

function unstartableFileMessage(code: "EFTYPE" | "UNKNOWN", err: unknown, command: string | undefined): string {
  if (code === "EFTYPE") {
    return `Command '${command}' could not be started: the OS does not recognise it as a program (spawn EFTYPE -- an empty, truncated or non-executable file). Reinstall or re-download it.`;
  }
  const winError = winErrorOf(err);
  if (winError === WIN32_EXE_MACHINE_TYPE_MISMATCH) {
    return `Command '${command}' could not be started: it is built for a CPU architecture this machine cannot run, or is not a valid program file (spawn UNKNOWN, Win32 error 216 ERROR_EXE_MACHINE_TYPE_MISMATCH). Install the build for this machine.`;
  }
  return `Command '${command}' could not be started: the OS refused to run it (spawn UNKNOWN${
    winError === undefined ? "" : `, Win32 error ${winError}`
  }). Common causes: a binary built for another CPU architecture, a corrupt or partial download, or an application-control or antivirus block.`;
}

/** errno codes that mean the OS never started the command: missing (ENOENT)
 *  or not runnable by this user (EACCES, EPERM). */
const SPAWN_ERRNO = /\b(?:ENOENT|EACCES|EPERM)\b/;

function categorizeSpawnError(err: unknown): ActivationFailureCategory {
  if (unstartableFileCode(err)) return "spawn_failure";
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  // A NUMERIC code is a JSON-RPC error (the SDK's McpError carries it from
  // the wire), i.e. an answer from a child that DID start. Its text is
  // whatever the server wrote -- "Method not found", "tool not found" -- and
  // must not be read as a missing binary by the wording match below.
  if (typeof code === "number") return "unknown";
  // Node's child_process surfaces ENOENT as the most common spawn failure —
  // binary isn't on PATH. EACCES and EPERM are rare enough to bucket under
  // spawn_failure too. Read off `code` first; the message match is the
  // fallback for an error that arrives without one (a resolver's own Error,
  // or a wrapper that kept only the text).
  if (typeof code === "string" && SPAWN_ERRNO.test(code)) return "spawn_failure";
  const msg = err instanceof Error ? err.message : String(err);
  if (SPAWN_ERRNO.test(msg)) return "spawn_failure";
  if (/not found|cannot find|command failed to start|permission denied/i.test(msg)) return "spawn_failure";
  return "unknown";
}

/** One-line reason for a failed REMOTE connect, appended after the verbatim
 *  "refused the connection." sentence.
 *
 *  Without it every non-timeout remote failure read as "the server is down":
 *  an unauthenticated 401 against a hosted MCP, a typo'd host (ENOTFOUND), a
 *  wrong path (404) and a self-signed certificate all produced that one
 *  sentence while the SDK error carrying the actual reason was discarded --
 *  steering the reader away from the real fix (auth, URL, TLS).
 *
 *  Assembled rather than lifted from `err.message` because the fetch-based
 *  transports report EVERY network failure as the useless "fetch failed" (the
 *  real reason hangs off `err.cause`) and expose the HTTP status only as a
 *  numeric `.code`. Codes outside the HTTP range are skipped: a JSON-RPC
 *  error code (-32000 and friends) is not a status and must not be printed as
 *  one. Truncated because a streamable-http failure can carry a whole HTML
 *  error page from `response.text()`. */
function remoteFailureDetail(err: unknown, resolved: Record<string, string>): string {
  const parts: string[] = [];
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number" && code >= 100 && code <= 599) parts.push(`HTTP ${code}`);
  const cause = err instanceof Error ? err.cause : undefined;
  const message = cause instanceof Error ? cause.message : err instanceof Error ? err.message : String(err);
  if (message) parts.push(message);
  // Redact BEFORE the whitespace collapse and BEFORE the 200-char cut, and
  // both orderings are load-bearing. redactSecretsInOutput matches exact
  // substrings, so a resolved value containing a newline stops matching once
  // /\s+/g has flattened it; and a secret sitting past the cut has to be
  // REMOVED rather than merely hidden -- the same scrub-then-truncate
  // reasoning health-score.ts already spells out for its own truncation.
  //
  // This is the remote leak path, and it is the whole reason the resolved
  // headers are assigned into resolvedServerEnv: the stderr ring is empty for
  // a remote, so nothing else on this branch ever reaches the redactor. A
  // gateway that echoes the request headers in its 401 body would otherwise
  // put the bearer token into an ActivationError that is logged, recorded in
  // activationFailures, AND rendered into discover() output for the model.
  return redactSecretsInOutput(parts.join(": "), resolved).replace(/\s+/g, " ").trim().slice(0, 200);
}

/** Redact resolved secret values out of an ActivationError's own MESSAGE.
 *
 *  withStderrTail below redacts only the tail it APPENDS, and returns the
 *  error untouched when there is no tail -- which is always, for a remote,
 *  since nothing writes the stderr ring on that branch. That left the whole
 *  post-handshake path unredacted: a `tools/list` failure carries the SDK's
 *  `Error POSTing to endpoint: <response body>` verbatim, so a gateway that
 *  echoes the request headers in a 401 body put the bearer token into an
 *  error that is logged to stderr AND returned to the model in the activate
 *  result. The pre-handshake branch was already covered; this is the same
 *  leak one phase later.
 *
 *  Applied unconditionally rather than only for remotes: on a local server
 *  the same map holds the child's resolved env, so an upstream that echoes an
 *  injected value in a JSON-RPC error leaks it identically.
 *
 *  Category, tail and cause are carried over verbatim so the oam boot-probe
 *  downgrade gate and server.ts's instanceof branches are unaffected. */
function redactActivationMessage(err: unknown, env: Record<string, string>): unknown {
  if (!(err instanceof ActivationError)) return err;
  const safe = redactSecretsInOutput(err.message, env);
  if (safe === err.message) return err;
  // The pointer's summary is a second rendering of the same text, so it is
  // redacted with it: a shell caller prints the summary, not the message.
  const pointer = err.configPointer && {
    summary: redactSecretsInOutput(err.configPointer.summary, env),
    fix: err.configPointer.fix,
  };
  return new ActivationError(safe, err.category, err.stderrTail, err.cause, pointer);
}

/** Attach the child's stderr tail to an ActivationError raised AFTER the
 *  handshake -- the inventory-fetch window, where a child that dies mid-fetch
 *  surfaces either as "disconnected during initialization" or as a tools/list
 *  error, and where nothing used to carry the reason it printed on the way
 *  out. The pre-handshake catch already does this; without it here the
 *  elicitation haystack (server.ts scans `stderrTail` for "SOME_TOKEN is
 *  required") and the oam heap-cap hint both lost their input exactly where
 *  the comment on the boot-probe downgrade says such deaths surface.
 *
 *  Deliberately narrow: only an ActivationError that has NO tail yet and only
 *  when something was actually captured. message, category and cause are
 *  carried over verbatim so the downgrade gate (which compares categories) and
 *  server.ts's instanceof branches behave exactly as before -- the tail and the
 *  appended reason are additive. Remote connections never populate the ring,
 *  so this is a no-op for them. */
function withStderrTail(err: unknown, stderrRing: string, env: Record<string, string>): unknown {
  if (!(err instanceof ActivationError) || err.stderrTail) return err;
  const trimmed = stderrRing.trim();
  if (trimmed.length === 0) return err;
  const safe = redactSecretsInOutput(trimmed, env);
  // The hint goes in the MESSAGE, ahead of the tail: buried in 500 characters
  // of banner it is invisible, and the message is the only part the user reads.
  const oomHint = oamHeapOomHint(trimmed);
  const appended = `${oomHint ? ` ${oomHint}` : ""} stderr tail: ${safe.slice(-500)}`;
  const pointer = err.configPointer && {
    summary: `${err.configPointer.summary}${appended}`,
    fix: err.configPointer.fix,
  };
  return new ActivationError(`${err.message}${appended}`, err.category, safe, err.cause, pointer);
}

/** Spawn facts for one connectToUpstream CALL (not one attempt), threaded out
 *  of connectToUpstreamOnce so the wrapper can decide whether a failure
 *  qualifies for the oam->node downgrade (and log the oam version it
 *  downgraded from).
 *
 *  The SAME object is handed to the downgrade respawn on purpose and is NOT
 *  reset between the two attempts -- see oamRewriteApplied. */
interface SpawnAttempt {
  /** True when resolveOamSpawn actually CHANGED the launch (oam installed,
   *  command was node/npx, package resolved) -- i.e. "the oam rewrite was
   *  applied on this call", NOT "this connection is hosted on oam". A
   *  hand-written `command: "oam"` entry is returned unchanged by
   *  rewriteForOam, so it spawns on oam with this flag false and is reported
   *  as a plain node spawn. False for plain node spawns and for oam opt-ins
   *  that already fell back inside resolveOamSpawn.
   *
   *  SURVIVES THE DOWNGRADE ATTEMPT ON PURPOSE: it stays true while the second
   *  launch is plain node, and the runtime log at the end of
   *  connectToUpstreamOnce keys `downgradedFromOam` on exactly that pair
   *  (flag true + suppressRewrites true). Resetting it at the top of
   *  connectToUpstreamOnce -- which reads like a correct cleanup -- would
   *  silently turn the post-downgrade success line into an ordinary node line
   *  and erase the only trace that a server left oam. */
  oamRewriteApplied: boolean;
  oamVersion: string | null;
  /** True when rewriteNpmToManagedNode actually CHANGED the launch (node bin
   *  found, npx spec resolvable on disk) -- the managed-tree default spawn
   *  source. Independent of oamRewriteApplied and mutually exclusive with it
   *  in practice: the managed rewrite runs only AFTER the oam gate, so it
   *  fires on the paths where oam did not take the launch (runtime:"node",
   *  oam absent/below-min, an oam-pinned namespace).
   *
   *  SURVIVES BOTH RESPAWN ATTEMPTS for the same reason oamRewriteApplied
   *  does: the wrapper's catch keys its branch and the runtime report keys
   *  `downgradedFromManaged` on (flag true + rewrites suppressed), so a reset
   *  at the top of connectToUpstreamOnce would erase the only trace. */
  managedRewriteApplied: boolean;
  /** The local branch's resolved env from the FIRST attempt, so the downgrade
   *  respawn reuses it instead of unlocking the vault (and writing a second
   *  "injected" audit event per secret) for a child that gets the identical
   *  values. Set only on the local path, and only once resolution succeeded. */
  resolvedEnv?: { serverEnv: Record<string, string>; secretValues: Record<string, string> };
}

/** Namespaces whose oam-hosted boot failed this session AND whose node
 *  respawn produced a different outcome (booted fine, or failed a different
 *  way) -- i.e. the ones where oam is actually implicated -- each mapped to
 *  the launchIdentity (types.ts) of the config that earned the pin. The
 *  rewrite gate skips a namespace whose CURRENT identity matches, so a
 *  CONFIRMED downgrade STICKS: without the memo, callers with their own retry
 *  loops (runActivateOne's two attempts, the auto-reconnect path, the
 *  transient read_tool connect) would re-pay the oam boot failure on every
 *  outer attempt and on every later reconnect.
 *
 *  Keyed on namespace + launch identity rather than namespace alone because
 *  bundles.json is a live re-read: a user who fixes the entry mid-session (a
 *  different package, new args, an explicit `runtime`) has changed what would
 *  be spawned, and the old evidence says nothing about the new launch. Under
 *  a namespace-only key the fixed entry stayed on node until restart, and the
 *  "Connected to upstream" line kept reporting `oamPinned` for a config that
 *  by then said `runtime: "node"` outright. Nothing else removes an entry
 *  short of a process restart, which is why the add is gated on evidence --
 *  see connectToUpstream. */
const oamDowngradedNamespaces = new Map<string, string>();

/** Is this exact launch the one an earlier downgrade pinned to node? */
function isPinnedToNode(config: UpstreamServerConfig): boolean {
  return oamDowngradedNamespaces.get(config.namespace) === launchIdentity(config);
}

/** Reset the session-scoped oam downgrade memo (test hook). */
export function resetOamDowngrades(): void {
  oamDowngradedNamespaces.clear();
}

/** Namespaces whose MANAGED-spawned boot failed this session AND whose npx
 *  respawn produced a different outcome -- the mirror of oamDowngradedNamespaces
 *  for the managed-tree rewrite. Keyed the same way (namespace + launch
 *  identity) for the same reason: bundles.json is a live re-read, and evidence
 *  about the old launch says nothing about a fixed one. A CONFIRMED managed
 *  downgrade sticks so callers' retry loops do not re-pay the failed managed
 *  boot on every attempt; it pins the namespace to RAW NPX (the original
 *  pre-rewrite command), not to node -- npx is the only thing that can still
 *  fetch a package the managed tree failed to serve. */
const managedDowngradedNamespaces = new Map<string, string>();

/** Is this exact launch the one an earlier managed downgrade pinned to npx? */
function isPinnedToNpx(config: UpstreamServerConfig): boolean {
  return managedDowngradedNamespaces.get(config.namespace) === launchIdentity(config);
}

/** Reset the session-scoped managed downgrade memo (test hook). */
export function resetManagedDowngrades(): void {
  managedDowngradedNamespaces.clear();
}

/** Forwarding surface for the DOWNSTREAM MCP client (the LLM host connected
 *  to yaw-mcp), supplied by server.ts which owns the downstream SDK Server.
 *  connectToUpstream uses it to mirror the downstream client's declared
 *  capabilities onto each upstream Client and to proxy the server->client
 *  requests those capabilities allow (elicitation/create,
 *  sampling/createMessage, roots/list) back to the real client. Without it
 *  every upstream sees `capabilities: {}` and the SDK's capability assert
 *  refuses those requests up front even when the real client supports them.
 *  Omitted by callers with no downstream to forward to. */
export interface DownstreamClientBridge {
  /** The capabilities the downstream client declared at initialize. Read
   *  lazily at connect time -- upstream connects always happen after the
   *  downstream initialize, so the declaration is known by then. */
  getClientCapabilities(): ClientCapabilities | undefined;
  elicitInput(params: ElicitRequest["params"], options?: { signal?: AbortSignal }): Promise<ElicitResult>;
  createMessage(
    params: CreateMessageRequest["params"],
    options?: { signal?: AbortSignal },
  ): Promise<CreateMessageResult | CreateMessageResultWithTools>;
  listRoots(params?: ListRootsRequest["params"], options?: { signal?: AbortSignal }): Promise<ListRootsResult>;
}

/** Where a connect reports what it is DOING, as opposed to what it returned.
 *
 *  Deliberately message-only rather than the full ProgressReporter: nothing in
 *  here knows how far along a spawn is (there are no milestones inside a
 *  handshake), and a percentage nobody can compute is worse than a sentence
 *  that says what is being waited on. server.ts passes its reporter straight
 *  in -- a message-only call is exactly what createProgressReporter renders as
 *  an indeterminate step. */
export type ConnectProgress = (message: string) => void;

/** How long a phase may stay silent before it says it is still running, and
 *  how often it repeats after that.
 *
 *  5s is chosen against the two deadlines it sits under: the 15s connect
 *  timeout and the 15s-per-call inventory timeout. A healthy local spawn
 *  finishes well inside it, so the common case emits NOTHING extra -- the
 *  point is to make a SLOW spawn legible, not to narrate a fast one. */
export const PROGRESS_HEARTBEAT_MS = 5_000;

/** Run `work`, and while it is still running emit `tick` every
 *  PROGRESS_HEARTBEAT_MS.
 *
 *  This is the whole of what a client saw during a hanging activation before:
 *  nothing. `Spawning "gh" upstream...` went out, then the connect sat for its
 *  full 15s timeout, then the single retry sat for another (measured end to
 *  end at ~34.5s of silence, one line at each end) -- and to a model waiting
 *  on the call, silence and a hang are the same observation.
 *
 *  The timer is unref'd: a heartbeat exists to describe work that is already
 *  holding the process open, and must never be the reason a process stays
 *  alive. It is cleared in a finally, so a fast phase leaves nothing behind.
 *
 *  Exported for the one other wait of the same shape: server.ts holds a
 *  tools/call open while the user types on the masked secret-entry page,
 *  which can take the page's whole TTL. */
export async function withHeartbeat<T>(
  progress: ConnectProgress | undefined,
  tick: (elapsedSeconds: number) => string,
  work: () => Promise<T>,
): Promise<T> {
  if (!progress) return work();
  const started = Date.now();
  const timer = setInterval(() => {
    progress(tick(Math.round((Date.now() - started) / 1000)));
  }, PROGRESS_HEARTBEAT_MS);
  // Node's Timeout has unref; a host substituting a browser-shaped setInterval
  // returns a number, which does not. Guarded rather than cast, because the
  // cast would be a claim about someone else's runtime.
  (timer as { unref?: () => void }).unref?.();
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

export async function connectToUpstream(
  config: UpstreamServerConfig,
  onDisconnect?: (namespace: string) => void,
  onListChanged?: (namespace: string) => void,
  bridge?: DownstreamClientBridge,
  progress?: ConnectProgress,
): Promise<UpstreamConnection> {
  const attempt: SpawnAttempt = { oamRewriteApplied: false, oamVersion: null, managedRewriteApplied: false };
  try {
    return await connectToUpstreamOnce(config, onDisconnect, onListChanged, bridge, attempt, false, progress);
  } catch (err) {
    // Boot-probe fallback: when a REWRITE was applied (oam, or the managed
    // sidecar tree) and the boot failed (spawn error, connect/initialize
    // handshake failure, or the child dying during the initial capability
    // fetch -- all surfaced as ActivationError), respawn ONCE with the
    // original pre-rewrite command. Exactly one downgrade per rewrite per
    // call, no retry ladder: a second failure propagates; the namespace memos
    // above make a CONFIRMED downgrade stick for the rest of the session.
    // Spawns no rewrite touched, and non-activation errors (e.g. vault
    // refusals, which would fail identically on the original command),
    // rethrow untouched. A child that dies AFTER a healthy boot still gets no
    // auto-fallback (see oam-spawn.ts).
    //
    // Accepted tradeoff: ANY ActivationError qualifies, including a
    // protocol_error from the initial tools/list. That's deliberate -- a
    // child that dies right after the handshake surfaces there too, and
    // cheaply distinguishing "dead child" from "healthy server returning a
    // JSON-RPC error" isn't possible at this layer. Worst case is one extra
    // boot on the original command before the same error propagates (bounded
    // by the memos).
    if (!(err instanceof ActivationError)) throw err;
    if (attempt.oamRewriteApplied) {
      log("warn", "oam-hosted server failed to boot; retrying once on node", {
        namespace: config.namespace,
        oamVersion: attempt.oamVersion,
        category: err.category,
        error: err.message,
      });
      // The memo is deliberately NOT written before this respawn. Nothing clears
      // it for the life of the process (a changed launch identity stops MATCHING
      // it, but this config's identity is the one being pinned), so adding it up
      // front pins the namespace to node even when the node attempt fails
      // IDENTICALLY -- and an identical
      // failure is evidence oam was never the cause (a server missing
      // GITHUB_TOKEN fails install_failure on both runtimes). server.ts's
      // maybeElicitAndRetry then supplies the credential and re-connects
      // IN-PROCESS: that retry, and every later reconnect, would run on node
      // while doctor still reports "oam". The respawn itself does not need the
      // memo -- it passes suppressRewrites = true, which bypasses both gates
      // directly (so the respawn is the ORIGINAL npx launch, managed rewrite
      // included -- a second rewrite layered on a failed one would hide which
      // rewrite broke).
      //
      // The respawn re-runs connectToUpstreamOnce but NOT the vault: the first
      // attempt parked its resolved env on `attempt` (SpawnAttempt.resolvedEnv)
      // and the second launch reuses it, so `yaw-mcp secrets audit` records ONE
      // "injected" event per secret name for this logical activation -- one
      // event per thing the operator did, not per child the broker tried on
      // their behalf. The node child receives the identical values the oam
      // child did, so nothing the audit could say about the second spawn is not
      // already said by the first.
      try {
        // The downgrade respawn is a SECOND full boot -- another spawn, another
        // handshake, another inventory -- and it was invisible from outside: the
        // caller saw one "Spawning" line and then up to two timeouts' worth of
        // silence. Say which runtime is being tried now, or the retry looks like
        // the first attempt hanging.
        progress?.(`"${config.namespace}" did not boot on oam -- retrying on node`);
        const connection = await connectToUpstreamOnce(
          config,
          onDisconnect,
          onListChanged,
          bridge,
          attempt,
          true,
          progress,
        );
        // node booted where oam did not: oam IS implicated, so make it stick
        // for THIS launch (see the memo's doc for why the identity is the key).
        oamDowngradedNamespaces.set(config.namespace, launchIdentity(config));
        return connection;
      } catch (nodeErr) {
        // A DIFFERENT ActivationError category still points at something
        // oam-specific, so keep the cost saving for those. The SAME category --
        // or anything not classifiable as an ActivationError at all -- leaves the
        // memo untouched so a later connect may try oam again: one wasted oam
        // boot is far cheaper than silently disabling oam hosting for the rest of
        // the process on evidence that never implicated it.
        if (nodeErr instanceof ActivationError && nodeErr.category !== err.category) {
          oamDowngradedNamespaces.set(config.namespace, launchIdentity(config));
        } else {
          log("warn", "node respawn also failed; not pinning this server to node (oam was likely not the cause)", {
            namespace: config.namespace,
            // Two attempts, two fields: the category of the oam-hosted boot
            // that started this, and of the node respawn whose message is
            // logged beside it (null when that one was not an ActivationError).
            oamCategory: err.category,
            nodeCategory: nodeErr instanceof ActivationError ? nodeErr.category : null,
            error: nodeErr instanceof Error ? nodeErr.message : String(nodeErr),
          });
        }
        throw nodeErr;
      }
    }
    if (attempt.managedRewriteApplied) {
      // The managed->npx mirror of the oam->node block above: the spawn came
      // from the managed sidecar tree (or any on-disk copy resolveNpmEntry
      // found) and the boot failed; respawn ONCE on the original npx launch,
      // where npx's fetch-on-demand is the one thing that can still serve a
      // package the on-disk copy could not. Same evidence rule for the memo:
      // only a respawn with a DIFFERENT outcome (booted fine, or failed a
      // different way) pins the namespace -- an identical failure means the
      // rewrite was never the cause (a server missing GITHUB_TOKEN fails the
      // same way on either command), and pinning on that would leave the
      // server on raw npx -- the exact cost this rewrite exists to remove --
      // for the rest of the session on evidence that implicated nothing.
      log("warn", "managed-sidecar server failed to boot; retrying once on npx", {
        namespace: config.namespace,
        category: err.category,
        error: err.message,
      });
      try {
        progress?.(`"${config.namespace}" did not boot from the managed sidecar -- retrying on npx`);
        const connection = await connectToUpstreamOnce(
          config,
          onDisconnect,
          onListChanged,
          bridge,
          attempt,
          true,
          progress,
        );
        managedDowngradedNamespaces.set(config.namespace, launchIdentity(config));
        return connection;
      } catch (npxErr) {
        if (npxErr instanceof ActivationError && npxErr.category !== err.category) {
          managedDowngradedNamespaces.set(config.namespace, launchIdentity(config));
        } else {
          log(
            "warn",
            "npx respawn also failed; not pinning this server to npx (the managed sidecar was likely not the cause)",
            {
              namespace: config.namespace,
              // Same split as the oam->node line above.
              managedCategory: err.category,
              npxCategory: npxErr instanceof ActivationError ? npxErr.category : null,
              error: npxErr instanceof Error ? npxErr.message : String(npxErr),
            },
          );
        }
        throw npxErr;
      }
    }
    throw err;
  }
}

/**
 * The env a local child is spawned with: the broker's (already stripped of
 * yaw-mcp's own secrets) with the server's `env` laid over it.
 *
 * Everywhere but Windows that is a plain spread. On WINDOWS env names are
 * case-insensitive but a JS object's keys are not, so a spread can carry two
 * spellings of one variable -- the broker's `Path` and a server's `PATH`, or
 * the reverse -- and Node hands the child only ONE of them, chosen by key
 * sort order, not by which object was spread last. The SDK makes it worse: its
 * stdio transport spreads getDefaultEnvironment() UNDER the env it is given,
 * and that adds UPPERCASE `PATH`, `APPDATA`, `TEMP`... read from process.env.
 * Measured on Node 22 / win32: `{PATH:"broker", Path:"mine"}` reaches the
 * child as "broker" in either insertion order, so a server env written
 * `"Path"` (the Windows-native spelling) lost to the broker's value.
 *
 * So on win32 a server key that matches a broker key ignoring case REPLACES
 * it: every broker spelling is dropped and the server's value is emitted under
 * the UPPERCASE name. Uppercase because that is the one spelling that also
 * overwrites the SDK's own default key by plain object spread (the SDK only
 * adds a default for a variable the broker has, so a server key with no
 * broker match cannot collide with one and keeps the spelling it was given).
 * The child cannot tell the difference: its own lookups are case-insensitive.
 *
 * `platform` is a parameter for tests; production passes nothing.
 */
export function mergeChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  serverEnv: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform !== "win32") return { ...parentEnv, ...serverEnv } as Record<string, string>;
  const out: Record<string, string | undefined> = { ...parentEnv };
  const spellings = new Map<string, string[]>();
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase();
    const list = spellings.get(upper);
    if (list) list.push(key);
    else spellings.set(upper, [key]);
  }
  for (const [key, value] of Object.entries(serverEnv)) {
    const upper = key.toUpperCase();
    const existing = spellings.get(upper);
    if (existing === undefined) {
      out[key] = value;
      spellings.set(upper, [key]);
      continue;
    }
    for (const spelling of existing) delete out[spelling];
    out[upper] = value;
    spellings.set(upper, [upper]);
  }
  return out as Record<string, string>;
}

async function connectToUpstreamOnce(
  config: UpstreamServerConfig,
  onDisconnect: ((namespace: string) => void) | undefined,
  onListChanged: ((namespace: string) => void) | undefined,
  bridge: DownstreamClientBridge | undefined,
  attempt: SpawnAttempt,
  suppressRewrites: boolean,
  progress?: ConnectProgress,
): Promise<UpstreamConnection> {
  // Mirror the DOWNSTREAM client's declared capabilities onto this upstream
  // client, and register a forwarding handler below for each one mirrored.
  // The two must move together: declaring a capability WITHOUT a handler
  // turns the SDK's clean "client does not support X" refusal into a
  // MethodNotFound at call time, so a capability is declared IFF its handler
  // is registered. Capabilities the downstream client did not declare stay
  // undeclared -- no invented defaults for a client that can't answer.
  // elicitation/sampling sub-capabilities (form/url, tools) are mirrored
  // verbatim: the forwarded request lands on the client that declared them.
  // roots is mirrored WITHOUT listChanged because yaw-mcp does not forward
  // notifications/roots/list_changed -- advertising it would promise change
  // notifications the upstream would never receive.
  const downstreamCaps = bridge?.getClientCapabilities();
  const capabilities: ClientCapabilities = {};
  if (downstreamCaps?.elicitation) capabilities.elicitation = downstreamCaps.elicitation;
  if (downstreamCaps?.sampling) capabilities.sampling = downstreamCaps.sampling;
  if (downstreamCaps?.roots) capabilities.roots = {};

  const client = new Client(
    { name: "yaw-mcp", version: typeof __VERSION__ !== "undefined" ? __VERSION__ : "dev" },
    { capabilities },
  );

  // Forwarding handlers for exactly the capabilities declared above. Results
  // and rejections pass through verbatim (a downstream McpError re-surfaces
  // to the upstream as the same JSON-RPC error); the abort signal is
  // forwarded so an upstream cancel tears down the downstream request too.
  if (bridge && capabilities.elicitation) {
    client.setRequestHandler(ElicitRequestSchema, (request, extra) =>
      bridge.elicitInput(request.params, { signal: extra.signal }),
    );
  }
  if (bridge && capabilities.sampling) {
    client.setRequestHandler(CreateMessageRequestSchema, (request, extra) =>
      bridge.createMessage(request.params, { signal: extra.signal }),
    );
  }
  if (bridge && capabilities.roots) {
    client.setRequestHandler(ListRootsRequestSchema, (request, extra) =>
      bridge.listRoots(request.params, { signal: extra.signal }),
    );
  }

  let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
  // Rolling 8KB tail of the child's stderr — captured so activation
  // errors can surface the actual failure reason ("GITHUB_TOKEN is
  // required", "npm ERR! 404") instead of a generic "handshake timed
  // out". Only populated for local/stdio transports.
  let stderrRing = "";
  // Resolved env (post-vault substitution) -- kept so the stderr-tail
  // redactor can strip CLEARTEXT secret values out of error messages
  // before they're embedded in ActivationError / logs. The original
  // config.env still carries `${secret:NAME}` literals; the child sees
  // the cleartext and may echo it on failure.
  //
  // On a REMOTE entry this same map holds the resolved request HEADERS,
  // keyed by header name (so a leaked bearer token redacts to
  // `***Authorization***`). A remote has no child and therefore no stderr
  // ring: its leak path is the HTTP response body that remoteFailureDetail
  // lifts out of the SDK error, which is why that function takes this map.
  let resolvedServerEnv: Record<string, string> = {};
  // The command that is ACTUALLY handed to the transport, post uv/oam rewrite.
  // config.command is what the operator typed (`npx`, `uvx`); the process that
  // fails to spawn may be yaw-mcp's managed uv binary or the oam runtime, and
  // the spawn_failure message names both so "not on PATH" points at the file
  // the OS could not find as well as the entry to edit.
  let spawnedCommand = config.command;

  if (config.type === "local") {
    // Ahead of the command check: a git entry with no pinned commit has no
    // derived command, and "command is required" would name the wrong fix.
    const notBuilt = await gitBuildMissing(config, undefined, await gitRepoConsented(config));
    if (notBuilt !== null) throw withoutConfigEdit(notBuilt, "install_failure");
    if (config.git?.commit) await recordActivatedGitPin(config.namespace, config.git.commit);
    if (!config.command) {
      // Reachable: the bundles.json loader deliberately does not enforce
      // `command` and leaves the refusal to this function. An ActivationError
      // with the config pointer, like every other permanent config error on
      // this path (the invalid url below), so the reader is told which entry
      // to edit rather than handed a bare, uncategorized Error.
      throw withConfigPointer(
        `Server "${config.namespace}" has no "command": command is required for local servers`,
        config,
        "unknown",
      );
    }

    // Strip yaw-mcp-internal secrets from the child env — see
    // stripInternalSecretsFromEnv for the key list and why the match is
    // case-insensitive. Everything else from process.env (PATH, HOME, proxy
    // vars, etc.) is intentionally forwarded so the child spawns/runs in the
    // user's normal environment; server-specific secrets come via serverEnv,
    // which resolveServerEnv resolves from the vault NEXT.
    const parentEnv = stripInternalSecretsFromEnv(process.env);

    // Mirror image of the remote branch's env warning below. A local server
    // has no HTTP request to put a header on, so `headers` here is the same
    // silent drop this field exists to fix, pointing the other way. Keys
    // only in the structured field -- never values.
    if (config.headers && Object.keys(config.headers).length > 0) {
      log("warn", "Ignoring headers on a local server: headers apply only to remote (HTTP/SSE) upstreams", {
        namespace: config.namespace,
        keys: Object.keys(config.headers),
      });
    }

    // Resolve ${secret:NAME} references in the server's env against the
    // local secret vault. Fail-CLOSED: when the env carries refs and
    // YAW_MCP_VAULT_PASSPHRASE is unset (or no vault exists, or a name is
    // missing/undecryptable), resolveServerEnv THROWS and the server never
    // spawns -- the literal `${secret:NAME}` is NOT passed through to the
    // child. A ref-free env skips the vault entirely and passes through
    // unchanged. The throw is a plain Error (or the typed
    // VaultPassphraseRequiredError), so the oam boot-probe downgrade in
    // connectToUpstream deliberately does not retry it.
    //
    // BEFORE the uv and oam resolvers, on purpose. This is the one refusal on
    // the local path that costs nothing to decide, and it used to come after
    // a uv bootstrap (a ~20MB download on a cold cache) and an oam probe that
    // a locked vault then threw away. It also sits OUTSIDE the resolvers'
    // try/catch below, which wraps whatever it catches in an ActivationError:
    // the typed vault error has to reach server.ts unwrapped or the passphrase
    // prompt never fires. The secrets audit's "injected" event is therefore
    // recorded before the launch command is known; it already meant "resolved
    // into the env a spawn was about to receive" rather than "a child ran"
    // (an ENOENT at spawn never un-recorded it), so its meaning has not moved.
    //
    // The bare decrypted values ride alongside the composed ones in the
    // redaction map. A child that echoes only the token -- not the whole
    // `Bearer <token>` string it was spliced into -- would otherwise match
    // nothing, the redactor being exact-substring.
    //
    // Reused across the oam->node downgrade respawn via `attempt`: the second
    // launch gets the identical env the first one did, without a second vault
    // unlock or a second "injected" audit event per secret.
    let serverEnv: Record<string, string>;
    let secretValues: Record<string, string> = {};
    if (attempt.resolvedEnv) {
      ({ serverEnv, secretValues } = attempt.resolvedEnv);
    } else {
      serverEnv = await resolveServerEnv(config.env ?? {}, config.namespace, undefined, undefined, (v) => {
        secretValues = v;
      });
      attempt.resolvedEnv = { serverEnv, secretValues };
    }
    resolvedServerEnv = localRedactionMap(config.env ?? {}, serverEnv, secretValues);
    // Resolve the launch command: `uv`/`uvx` to our managed binary, then
    // node/npx onto the oam runtime. BOTH resolvers can throw (unsupported
    // platform, download/checksum failure, a wedged oam binary), and the
    // try/catch further down wraps client.connect() ONLY -- so classify and
    // wrap here. Without this the failure escapes connectToUpstreamOnce as a
    // bare Error: no category, no stderr tail, and none of the
    // `-> Fix "<namespace>" in the bundles.json that defines it` pointer
    // (withConfigPointer) every other local spawn failure carries (server.ts's
    // activation handler adds nothing on the raw-Error branch).
    let resolved: { command: string; args: string[] };
    try {
      // Both resolvers run BEFORE the connect deadline is armed (see the note
      // at the timer below), so nothing bounds them by MCP_CONNECT_TIMEOUT: a
      // first `uvx` activation on a cold cache downloads uv (bounded only by
      // uv-bootstrap's own fetch and extract limits, minutes on a slow link)
      // and the oam probe can take two of its own timeouts. Each is wrapped
      // in the same heartbeat the handshake uses, so a long one says what it
      // is waiting on instead of holding the call silent. A fast resolve --
      // the usual case, everything cached -- emits nothing.
      const args = config.args ?? [];
      resolved = await withHeartbeat(
        progress,
        (elapsed) =>
          `"${config.namespace}" is still resolving its launch command -- ${elapsed}s so far (a first uv/uvx run downloads uv)`,
        () => resolveUvSpawn(config.command as string, args),
      );
      // Host on the oam runtime when this server opted in (config.runtime ===
      // "oam") or the config-level default says so (YAW_MCP_DEFAULT_RUNTIME /
      // bundles.json `defaultRuntime`) -- per-server "node" stays an escape
      // hatch. Applied AFTER resolveUvSpawn so uv/uvx stay on their managed
      // binary; resolveOamSpawn only rewrites node/npx and otherwise (incl. when
      // oam is absent or below min version) returns the command unchanged -- a
      // pure optimization. suppressRewrites is the boot-probe downgrade path:
      // the wrapper re-runs this function once with BOTH rewrites suppressed so
      // the ORIGINAL node/npx command spawns.
      // `optedIn` is the difference between "the user asked for oam" and "oam is
      // simply the default now". Both spawn on oam when it is available, but only
      // the former warrants a warning when it isn't -- see default-runtime.ts.
      //
      // DEFAULT-ON, and that is load-bearing: `configured ?? "oam"` means an
      // UNSET runtime hosts on oam, so on any machine with a recent-enough oam
      // installed EVERY node/npx sidecar runs on oam. There is no
      // package-compat gate or allowlist anywhere in this codebase, and the
      // only recovery is BOOT-scoped -- the downgrade in connectToUpstream
      // fires on an ActivationError during connect or the initial capability
      // fetch. A sidecar that boots clean on oam and breaks only later (a
      // bundled browser that fails when a tool call launches it, a native addon
      // loaded lazily) gets no automatic fallback: every reconnect re-hosts it
      // on oam until someone sets `runtime: "node"` for that server in the
      // bundles.json that defines it (~/.yaw-mcp/bundles.json, or a trusted
      // project-local .yaw-mcp/bundles.json) or flips the config-level default.
      const configured = config.runtime ?? (await defaultRuntime());
      const optedIn = configured !== null;
      const effectiveRuntime = configured ?? "oam";
      if (effectiveRuntime === "oam" && !suppressRewrites && !isPinnedToNode(config)) {
        // Awaited since issue #91: the oam probe is async so a wedged oam binary
        // cannot block the event loop here. The probe result is cached, so only
        // the first connect of the process actually waits on it.
        const beforeOam = resolved;
        const rewritten = await withHeartbeat(
          progress,
          (elapsed) => `"${config.namespace}" is still waiting on the oam runtime probe -- ${elapsed}s so far`,
          () => resolveOamSpawn(beforeOam.command, beforeOam.args, optedIn),
        );
        if (rewritten.command !== resolved.command) {
          attempt.oamRewriteApplied = true;
          attempt.oamVersion = (await probeOam()).version;
          resolved = rewritten;
        }
      }
      // Managed sidecar tree as the DEFAULT spawn source on every path the oam
      // gate above did not take: runtime:"node", oam absent/below-min/unusable,
      // a namespace pinned to node by an earlier oam downgrade. Each of those
      // used to spawn raw `npx pkg@latest`, which re-resolves the spec against
      // the registry on EVERY spawn -- every pane pays that again. Applied AFTER
      // the oam gate: when oam took the launch the command is now `oam ...` and
      // the pure rewrite no-ops on it (not an npx launch), so oam keeps the host.
      // Gated on suppressRewrites so BOTH downgrade respawns (oam->node and
      // managed->npx) yield the ORIGINAL npx command -- a second rewrite layered
      // on a failed one would hide which rewrite broke. Skipped when the oam
      // rewrite just applied: the command is now `oam ...` and the pure rewrite
      // would no-op on it anyway, but keeping it out makes "oam took the launch,
      // managed was not consulted" observable to the wiring test. No probe here:
      // this path never involves the oam binary.
      if (!suppressRewrites && !attempt.oamRewriteApplied && !isPinnedToNpx(config)) {
        const managed = resolveManagedSpawn(resolved.command, resolved.args);
        if (managed.command !== resolved.command) {
          attempt.managedRewriteApplied = true;
          resolved = managed;
        }
      }
      // WINDOWS + BROKER ON AN OLD oam + a launch still named `npx`: run it
      // as `node npx-cli.js ...` instead. The rewrite runs on EVERY resolve of
      // an npx launch under a non-node broker, not only the respawn; the
      // oam->node downgrade respawn -- suppressRewrites restores the ORIGINAL
      // bare npx command while the broker process itself is still oam -- is
      // the case that motivated it, and the one measured broken there: the
      // MCP SDK's cross-spawn wraps the bare npx in `cmd /d /s /c "npx ^"-y^"
      // ..."` with windowsVerbatimArguments, oam's child_process runtime
      // IGNORED that flag through 0.26.0 (measured 3/3 garbage under oam,
      // clean under node), and the double-escaped whole line becomes the
      // program name ("is not recognized as an internal or external command"
      // with carets). node.exe is a real .exe, which cross-spawn spawns
      // directly with no cmd.exe detour, so the ignore-verbatim bug never
      // engages.
      //
      // oam 0.27.0 honors windowsVerbatimArguments on non-shell Windows
      // spawns, so npxUnderNode now no-ops when the HOST oam's version
      // (process.versions.oam) is 0.27.0 or later -- the floor gates sidecars,
      // not the oam the broker itself runs on, so a broker hosted on an older
      // pinned oam keeps the rewrite. It is also a no-op off Windows, under a
      // node-hosted broker, and for every non-npx launch (uv/uvx/docker/
      // python, oam, managed node), so no other server's spawn changes. The
      // CHILD's merged env is passed (#230): the node the rewrite resolves
      // must be the one npx itself would have found on the env the spawn
      // actually receives, and a server env that overrides PATH selects its
      // own node here the same way. npxUnderNode returns the launch unchanged
      // whenever it cannot complete the rewrite (no node.exe on that PATH, no
      // npx-cli.js beside it), so the failure mode is exactly the pre-rewrite
      // one.
      resolved = npxUnderNode(resolved.command, resolved.args, { env: mergeChildEnv(parentEnv, serverEnv) });
    } catch (err) {
      if (err instanceof ActivationError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw withConfigPointer(
        `Server "${config.namespace}" could not resolve its launch command. ${message}`,
        config,
        categorizeSpawnError(err),
        undefined,
        err,
      );
    }
    spawnedCommand = resolved.command;

    // serverEnv wins over parentEnv, PATH included -- on Windows whatever case
    // either side spelled the name in (mergeChildEnv) -- and a bare command is
    // looked up on the CHILD's PATH. For the user's own command that is the
    // point of setting PATH on a server. For a bare `uv` / `oam` a rewrite
    // above produced it is a gap: both were probed against the broker's PATH
    // (uv-bootstrap.ts probePath, oam-spawn.ts spawnVersionProbe), so an entry
    // that overrides PATH can spawn a different binary than the one probed,
    // or fail to find one. Not detected here; see OamProbe.bin and ensureUv.
    const stdioTransport = new StdioClientTransport({
      command: resolved.command,
      args: resolved.args,
      env: mergeChildEnv(parentEnv, serverEnv),
      stderr: "pipe",
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
    });
    // Attach the stderr listener *before* the transport is started so we
    // never lose the earliest output (install errors, missing-env errors,
    // etc. that get written before the server crashes on init).
    //
    // LOAD-BEARING, not just a diagnostic: the transport is built with
    // stderr: "pipe", and this listener is that pipe's ONLY consumer. Remove
    // it and nothing drains the child's stderr; a server that logs more than
    // the OS pipe buffer (64KB on Linux, as little as 4KB on some Windows
    // configurations) then blocks on its next stderr write and never answers
    // initialize -- an init_timeout with an empty tail, for a child that was
    // merely verbose.
    //
    // Decoded through a StringDecoder rather than per-chunk toString(): a
    // multi-byte sequence split across two 'data' events decodes to U+FFFD at
    // both ends, which turns a non-ASCII path or message in the tail into
    // mojibake and defeats the exact-substring redactor for any credential
    // that happens to straddle a chunk boundary.
    const stderrDecoder = new StringDecoder("utf8");
    stdioTransport.stderr?.on("data", (chunk: Buffer) => {
      stderrRing = (stderrRing + stderrDecoder.write(chunk)).slice(-STDERR_RING_CAP);
    });
    transport = stdioTransport;
  } else {
    if (!config.url) {
      // Same reasoning as the missing `command` on the local branch.
      throw withConfigPointer(
        `Server "${config.namespace}" has no "url": url is required for remote servers`,
        config,
        "unknown",
      );
    }

    // Remote entries never spawn a child, so there is no process env to fill
    // and `env` still goes nowhere -- but the credential now has a home:
    // `headers`, resolved through the same vault a few lines below. An entry
    // that still carries its token in `env` would connect unauthenticated and
    // get a 401, so the warning stays and now names the fix.
    //
    // The PREFIX of this message is load-bearing: callers and tests filter on
    // "Ignoring env on a remote server". Append to it, never reword it.
    // It stays a WARN rather than becoming an error deliberately -- an
    // existing entry with a stale `env` block still connects to whatever
    // works today, and an upgrade must not turn that into a hard failure.
    if (config.env && Object.keys(config.env).length > 0) {
      log(
        "warn",
        'Ignoring env on a remote server: env (and ${secret:...} refs in it) is never sent to remote upstreams -- put the credential in "headers" instead',
        { namespace: config.namespace, keys: Object.keys(config.env) },
      );
    }

    // bundles.json validation accepts "stdio" as a transport on ANY entry, so
    // a remote entry can declare a transport this branch cannot honour -- it
    // falls through to streamable-http below. Without a warning the operator
    // sees only a confusing HTTP-shaped connect failure against a URL they
    // thought was speaking stdio.
    if (config.transport === "stdio") {
      log(
        "warn",
        'Remote server declares transport "stdio", which only applies to local servers; using streamable-http',
        { namespace: config.namespace },
      );
    }

    // A scheme-less or otherwise malformed url ("localhost:3000", a stray
    // space) makes the URL constructor throw a bare TypeError("Invalid URL"):
    // no category, no namespace, no url, and none of the `-> Fix ...` pointer
    // every other connect failure carries -- and server.ts spends its retry on
    // what is a permanent config error. Classify it here instead.
    let url: URL;
    try {
      url = new URL(config.url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw withConfigPointer(
        `Server "${config.namespace}" has an invalid url "${displayRemoteUrl(config.url)}": ${message}`,
        config,
        "unknown",
        undefined,
        err,
      );
    }
    // Resolve the headers AFTER the url parse, not before. A malformed url is
    // a permanent config error; resolving first would fire a vault-passphrase
    // elicitation round-trip (up to a 60s modal in the client) before
    // reporting a failure no passphrase could ever fix.
    //
    // Fail-CLOSED exactly like the local env path: a locked vault, a missing
    // name or a malformed ref THROWS here and no transport is ever
    // constructed, so the literal `${secret:NAME}` can never reach a request.
    const rawHeaders = config.headers ?? {};
    let requestHeaders: Record<string, string> | undefined;
    if (Object.keys(rawHeaders).length > 0) {
      // Validate with the runtime's own parser rather than a hand-rolled
      // regex, one key at a time so the refusal can name WHICH header. The
      // TypeError that `Headers` throws QUOTES the offending value, which here
      // is the secret, so it is caught and discarded rather than wrapped. A
      // merely trailing newline is fine (Headers strips leading and trailing
      // HTTP whitespace), which matters because `yaw-mcp secrets set --stdin`
      // is documented as raw and multi-line.
      //
      // Passed INTO resolveServerEnv rather than run after it: the resolve
      // audits what it decrypted, so a check that ran afterwards left the log
      // claiming the secret was injected into a server that never received it
      // and for which no transport was ever built.
      const validateHeaders = (resolved: Record<string, string>): string | undefined => {
        const probe = new Headers();
        for (const [name, value] of Object.entries(resolved)) {
          try {
            probe.append(name, value);
          } catch {
            return name;
          }
        }
        return undefined;
      };

      let resolvedHeaders: Record<string, string>;
      let headerSecretValues: Record<string, string> = {};
      try {
        resolvedHeaders = await resolveServerEnv(
          rawHeaders,
          config.namespace,
          "remote server headers",
          validateHeaders,
          (v) => {
            headerSecretValues = v;
          },
        );
      } catch (err) {
        if (err instanceof InvalidResolvedValueError) {
          throw withConfigPointer(
            `Server "${config.namespace}" has an invalid value for header "${err.key}" -- an HTTP header value cannot contain a line break or a control character (the value is not shown).`,
            config,
            "unknown",
          );
        }
        throw err;
      }
      // Assigning into the redaction map is what arms redactSecretsInOutput
      // for this branch -- see remoteFailureDetail. The bare decrypted values
      // go in beside the composed headers: the documented shape is
      // `"Authorization": "Bearer ${secret:linear}"`, and a gateway that
      // answers with `{"error":"invalid_api_key","key":"<token>"}` echoes only
      // the token, which the composed string does not match.
      resolvedServerEnv = mergeSecretValues(resolvedHeaders, headerSecretValues);
      requestHeaders = resolvedHeaders;
    }

    // Pass the PLAIN OBJECT the operator wrote, not the probe Headers
    // instance, and pass `undefined` when there is nothing to send so the
    // zero-header path stays byte-identical to before this field existed.
    //
    // requestInit is correct for BOTH transports and is all that is needed:
    // the SSE transport's _commonHeaders merges requestInit.headers into the
    // initial GET stream as well as every POST, despite a stale doc comment
    // saying it only customizes POSTs. Deliberately NOT eventSourceInit --
    // supplying that hands the SDK a fetch that wins over the header-injecting
    // one -- and deliberately not authProvider, which is the interactive
    // OAuth flow and would try to open a browser from inside a stdio server.
    const transportOpts = requestHeaders ? { requestInit: { headers: requestHeaders } } : undefined;
    if (config.transport === "sse") {
      transport = new SSEClientTransport(url, transportOpts);
    } else {
      transport = new StreamableHTTPClientTransport(url, transportOpts);
    }
  }

  // Connect with timeout — clear timer on success, close client on timeout.
  // Per-server config.connectTimeoutMs wins over the module default so a
  // slow upstream can be tuned without globally raising the ceiling.
  // Errors are categorized (spawn/install/timeout/protocol) so the caller
  // can produce an actionable message for the LLM. stderr tail is included
  // when available — it's the part that usually explains the real failure.
  // Clamped to MAX_TIMEOUT_MS: an out-of-range delay makes setTimeout fire
  // after 1ms, so an absurd config value would fail the connect instantly
  // while every message below quoted the absurd ceiling back at the reader.
  const explicitConnectTimeout = typeof config.connectTimeoutMs === "number" && config.connectTimeoutMs > 0;
  const connectTimeoutMs = Math.min(
    explicitConnectTimeout ? (config.connectTimeoutMs as number) : defaultConnectTimeout(),
    MAX_TIMEOUT_MS,
  );
  // ONE load extension, never more. Measured 2026-10-09 (perf study m3): with
  // 8 aggregators cold-starting together at 100% CPU, 3 of 8 lost `fetch` --
  // its handshake needed 15-20s, the deadline was 15s, and the single retry
  // in server.ts spawned a FRESH child that paid the same cold boot under the
  // same load and timed out again. The child that was killed would have
  // answered a few seconds later.
  //
  // So when the deadline lands and ALL of these hold, the same child gets one
  // more connectTimeoutMs instead of being killed:
  //   - it is a local child that was actually spawned (a pid) and has not
  //     exited -- an exit rejects connect() and settles the race before the
  //     timer can fire, so a pending race with a pid IS a live child;
  //   - the machine was saturated over the wait (SATURATED_CPU_BUSY), the
  //     one condition under which "slow" is the likelier reading than "hung"
  //     -- or the runtime reports no CPU load at all (see onDeadline);
  //   - the server has no connectTimeoutMs of its own. A per-server
  //     connectTimeoutMs is honoured exactly. "Default" here means the
  //     process-wide fallback, which INCLUDES an operator-set
  //     MCP_CONNECT_TIMEOUT: that value is extended once like the built-in
  //     15s, so MCP_CONNECT_TIMEOUT=60000 can wait 120s. README documents it
  //     that way ("at most twice the value in all"); an operator who needs an
  //     exact ceiling sets connectTimeoutMs on the server.
  // The hard ceiling is therefore 2x the deadline, and on an idle box that
  // reports its load a hung child still fails at exactly connectTimeoutMs. The deadline is
  // armed here, just before connect() spawns the child -- after the vault,
  // the uv bootstrap and the oam probe -- so none of that is charged to it.
  const loadAtStart = cpuTimesReader();
  let deadlineMs = connectTimeoutMs;
  let extended = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    const onDeadline = () => {
      if (!extended && !explicitConnectTimeout && config.type === "local") {
        const pid = (transport as { pid?: number | null }).pid;
        const childRunning = typeof pid === "number";
        const busy = childRunning ? cpuBusyFraction(loadAtStart, cpuTimesReader()) : null;
        // A runtime that keeps no CPU accounting gives no load reading at
        // all: oam before 0.19.2 reports every os.cpus() time as 0 on every
        // platform (measured on Windows with 0.18.0 and 0.19.1; 0.19.2 reads
        // the real counters, oam #441). The reading is taken in THIS process,
        // and a client entry can run yaw-mcp on any oam, whatever the sidecar
        // floor says. Unknown load is NOT read as idle:
        // that would leave the extension dead on the very runtime the m3
        // failures were measured on. The live child still earns its one
        // extension; the 2x ceiling bounds what a real hang costs.
        const loadUnknown = childRunning && busy === null;
        if (childRunning && (loadUnknown || (busy as number) >= SATURATED_CPU_BUSY)) {
          extended = true;
          deadlineMs = Math.min(connectTimeoutMs * 2, MAX_TIMEOUT_MS);
          log(
            "info",
            loadUnknown
              ? "Handshake deadline extended once: the child is still running and this runtime reports no CPU load"
              : "Handshake deadline extended once: the machine is saturated and the child is still running",
            {
              namespace: config.namespace,
              waitedMs: connectTimeoutMs,
              deadlineMs,
              cpuBusy: busy === null ? null : Math.round(busy * 100) / 100,
            },
          );
          progress?.(
            `"${config.namespace}" is slow to start${loadUnknown ? "" : " on a busy machine"} -- waiting up to ${Math.round(deadlineMs / 1000)}s`,
          );
          timer = setTimeout(onDeadline, deadlineMs - connectTimeoutMs);
          return;
        }
        // The other half of the decision, for whoever tunes the threshold:
        // what the box looked like when a deadline was NOT extended.
        log("debug", "Handshake deadline reached without an extension", {
          namespace: config.namespace,
          waitedMs: connectTimeoutMs,
          childRunning,
          cpuBusy: busy === null ? null : Math.round(busy * 100) / 100,
        });
      }
      timedOut = true;
      reject(new Error(`Connection timeout after ${deadlineMs}ms`));
    };
    timer = setTimeout(onDeadline, connectTimeoutMs);
  });
  try {
    // Capture the connect promise so that, on timeout, the orphaned
    // connect() promise (which Promise.race abandons) has a no-op catch
    // attached — otherwise a later rejection surfaces as an unhandled
    // rejection and can kill the process.
    const connectP = client.connect(transport);
    connectP.catch(() => {});
    // The longest silent window in an activation: a cold `npx` fetching a
    // package, a container image being pulled, or a child that started and
    // will never answer initialize. The tick names the deadline as well as the
    // elapsed time, so the reader knows whether waiting longer can still work.
    // deadlineMs is the TOTAL budget, so it is phrased as a limit the elapsed
    // time counts toward, never as time remaining.
    await withHeartbeat(
      progress,
      (elapsed) =>
        `"${config.namespace}" is still starting -- ${elapsed}s so far of a ${Math.round(deadlineMs / 1000)}s limit`,
      () => Promise.race([connectP, timeoutPromise]),
    );
    clearTimeout(timer);
  } catch (err) {
    clearTimeout(timer);
    try {
      await client.close();
    } catch {}

    // Classify the failure. If the child wrote anything to stderr, we
    // almost certainly have the real reason — install failures from
    // npx/uvx, missing env vars, typo'd package names all surface there.
    const trimmedStderr = stderrRing.trim();
    let category: ActivationFailureCategory;
    let message: string;

    if (config.type !== "local") {
      category = timedOut ? "init_timeout" : "protocol_error";
      // The refusal sentence stays verbatim and the underlying reason is
      // APPENDED: on its own it reads as "server down" for failures that are
      // nothing of the kind (401, 404, ENOTFOUND, a self-signed certificate),
      // and the SDK error carrying the truth was discarded entirely.
      const detail = timedOut ? "" : remoteFailureDetail(err, resolvedServerEnv);
      const shownUrl = displayRemoteUrl(config.url ?? "");
      message = timedOut
        ? `Remote server at ${shownUrl} did not respond within ${deadlineMs / 1000}s. Verify the URL is reachable.`
        : `Remote server at ${shownUrl} refused the connection.${detail ? ` ${detail}` : ""}`;
    } else if (timedOut) {
      category = "init_timeout";
      message = `Server "${config.namespace}" started but didn't complete the MCP handshake within ${deadlineMs / 1000}s${
        extended ? " (including one extension for a slow start)" : ""
      }.${trimmedStderr ? ` stderr tail: ${redactSecretsInOutput(trimmedStderr, resolvedServerEnv).slice(-500)}` : ""}`;
    } else if (trimmedStderr.length > 0) {
      // Non-timeout error with stderr → the child likely exited before
      // the handshake (install failure, missing env var, bad args).
      category = "install_failure";
      const safe = redactSecretsInOutput(trimmedStderr, resolvedServerEnv);
      // An oam heap-cap death IS "exited non-zero before handshake", so the
      // category is already right and the downgrade logic above needs no new
      // branch -- what it lacks is a message naming the one env var that fixes
      // it, instead of leaving the banner buried in the tail.
      const oomHint = oamHeapOomHint(trimmedStderr);
      message = oomHint
        ? `Server "${config.namespace}" ran out of memory. ${oomHint} stderr: ${safe.slice(-500)}`
        : `Server "${config.namespace}" failed to start. stderr: ${safe.slice(-500)}`;
    } else {
      category = categorizeSpawnError(err);
      const unstartable = unstartableFileCode(err);
      // Name the CONFIG command first (it is the line the operator has to
      // edit) but do not stop there: after a uv/oam rewrite the binary that
      // actually failed is one the user never typed, and advising them to
      // install a runtime that is not the missing thing sends them the wrong
      // way. When the two differ, say which file the OS could not start.
      const spawnedNote =
        spawnedCommand && spawnedCommand !== config.command
          ? ` The binary that actually failed to spawn was '${spawnedCommand}'.`
          : "";
      if (unstartable) {
        // The file exists but the OS would not run it, so "not on PATH" and
        // "install Node.js" would both point the wrong way.
        message = `${unstartableFileMessage(unstartable, err, config.command)}${spawnedNote}`;
      } else if (category === "spawn_failure") {
        // A message that already names the errno ("spawn npx ENOENT", or a
        // longer one with ENOENT / EACCES / EPERM anywhere in it) is left
        // off: the sentence below says the same thing, and the text is still
        // on `cause`.
        // Anything else was bucketed here on its WORDING, which is a guess, so
        // the original text is kept in the message rather than only on `cause`:
        // if the guess is wrong the reader still sees what actually happened.
        const raw = err instanceof Error ? err.message : String(err);
        const underlying = SPAWN_ERRNO.test(raw)
          ? ""
          : ` Underlying error: ${redactSecretsInOutput(raw, resolvedServerEnv).slice(0, 300)}`;
        message = `Command '${config.command}' is not on PATH or is not executable. Verify the runtime is installed (e.g. Node.js for npx, Python for uvx).${spawnedNote}${underlying}`;
      } else {
        // Redacted like every sibling branch: "unknown" is what a child that
        // REJECTS initialize with a JSON-RPC error lands on (a numeric code),
        // and an upstream that echoes an injected value there ("invalid token:
        // <value>") while writing nothing to stderr would otherwise put it in
        // the log and the model-visible activate result.
        message = redactSecretsInOutput(err instanceof Error ? err.message : String(err), resolvedServerEnv);
      }
    }

    const redactedTail = trimmedStderr ? redactSecretsInOutput(trimmedStderr, resolvedServerEnv) : undefined;
    throw withConfigPointer(message, config, category, redactedTail, err);
  }

  // Name the runtime that actually won: "oam" (with the probed oam version)
  // when the oam rewrite applied, node + `managedSpawn` when the managed sidecar
  // tree did, explicit downgrade markers when the boot-probe fallbacks respawned
  // on the original command, those markers plus `oamPinned` / `managedPinned`
  // when the session memo skipped a rewrite for a namespace an EARLIER downgrade
  // pinned, and nothing extra for plain spawns no rewrite touched.
  //
  // `runtime` stays within {node, oam} deliberately: npx IS a node launcher (the
  // oam downgrade's raw-npx respawn has always reported "node"), so the spawn
  // SOURCE rides in the markers -- managedSpawn / downgradedFromManaged /
  // managedPinned -- exactly as downgradedFromOam / oamPinned already carry it
  // for the oam side.
  //
  // The pinned case is why this is not a two-way branch: a memo-served connect
  // never sets the rewrite flag, so it used to log as an ordinary spawn and
  // the only trace that the server had left oam was the warn line from the
  // connect that pinned it -- invisible to anyone reading a later reconnect,
  // and the exact question doctor output raises ("why is this on node?").
  let runtimeFields: Record<string, unknown> = {};
  if (attempt.oamRewriteApplied) {
    runtimeFields = suppressRewrites
      ? { runtime: "node", downgradedFromOam: true }
      : { runtime: "oam", oamVersion: attempt.oamVersion };
  } else if (attempt.managedRewriteApplied) {
    // The oam pin rides along here too. A namespace an earlier oam downgrade
    // pinned skips the oam gate and normally boots from the managed tree, so
    // this arm -- not the pinned one below -- is where a pinned npx server
    // usually lands; without the markers its line read as a server that had
    // never been on oam.
    const oamPinFields = isPinnedToNode(config) ? { downgradedFromOam: true, oamPinned: true } : {};
    runtimeFields = suppressRewrites
      ? { runtime: "node", ...oamPinFields, downgradedFromManaged: true }
      : { runtime: "node", managedSpawn: true, ...oamPinFields };
  } else if (config.type === "local" && (isPinnedToNode(config) || isPinnedToNpx(config))) {
    // ADDITIVE, not an else-if chain: both memos can pin the same launch
    // (oam boot failed and the npx respawn won; later the managed boot failed
    // and the npx respawn won again). An exclusive chain reported only
    // oamPinned and hid why the server ALSO left the managed tree.
    const oamPin = isPinnedToNode(config);
    const managedPin = isPinnedToNpx(config);
    runtimeFields = {
      runtime: "node",
      ...(oamPin && { downgradedFromOam: true, oamPinned: true }),
      ...(managedPin && { downgradedFromManaged: true, managedPinned: true }),
    };
  }
  log("info", "Connected to upstream", {
    name: config.name,
    namespace: config.namespace,
    type: config.type,
    ...runtimeFields,
  });

  // Fetch tools, resources, prompts — clean up client on failure
  try {
    const connection: UpstreamConnection = { status: "disconnected" } as UpstreamConnection;

    // Detect unexpected disconnects. Before the connection is marked ready
    // below, status is still "disconnected", so a close in the initial fetch
    // window can only mean the child died mid-init. fetchResources/Prompts
    // swallow errors (they return []), so without a flag a child dying in
    // that window would slip through and be returned as a live "connected"
    // connection over a dead client. Record it and reject after the fetches.
    let closedBeforeReady = false;
    client.onclose = () => {
      if (connection.status === "connected") {
        connection.status = "error";
        log("warn", "Upstream disconnected unexpectedly", { namespace: config.namespace });
        if (onDisconnect) onDisconnect(config.namespace);
      } else {
        closedBeforeReady = true;
      }
    };

    // Subscribe to upstream list changes so we pick up dynamic tools/resources/prompts.
    //
    // Registered BEFORE the initial inventory fetch, on purpose. When the
    // three setNotificationHandler calls came after the fetches there was a
    // window -- from connect() to the last fetch -- in which a
    // notifications/*/list_changed had no handler, and the SDK DROPS an
    // unhandled notification. An upstream that publishes a dynamic tool right
    // after initialize therefore left the inventory frozen at whatever the
    // initial fetch happened to see, until some later list_changed that may
    // never arrive. Registering first turns that drop into a queued refresh.
    //
    // Each handler serializes onto a per-category chain so two rapid
    // notifications from the same upstream can't race fetchXFromUpstream
    // in parallel. Without this, back-to-back ToolListChanged events
    // would launch two concurrent listTools() calls; whichever resolves
    // last wins connection.tools, and onListChanged fires twice (each
    // rebuilding routes). The chain preserves ordering and bounds
    // in-flight fetches to one per category.
    //
    // Every chain STARTS from chainsGate, which is resolved only once the
    // initial fetches have landed and the connection object is populated.
    // That gate is load-bearing twice over: a queued refresh must not race
    // the initial fetch it would otherwise clobber, and each handler body
    // writes connection.<category>, which does not exist until the
    // Object.assign below. On a FAILED connect the gate is never resolved,
    // so a queued refresh never fires against the client the catch closes.
    let releaseChains: () => void = () => {};
    const chainsGate = new Promise<void>((resolve) => {
      releaseChains = resolve;
    });

    // Every list-error line below is upstream-written text -- a JSON-RPC error
    // message or an HTTP error body -- and an upstream can echo the env value
    // or request header it was just handed. Read lazily, so it sees the map as
    // it stands when the error arrives; the handlers outlive this function and
    // keep the closure alive with them.
    const redactListError = (text: string): string => redactSecretsInOutput(text, resolvedServerEnv);

    if (onListChanged) {
      // A chain carries at most TWO steps: the one at its head (in flight, or
      // about to be) plus ONE queued behind it. Serializing alone did not
      // coalesce, so an upstream that fires a burst of list_changed -- a
      // gateway republishing its catalogue tool-by-tool -- queued one full
      // inventory fetch AND one downstream route rebuild per notification, all
      // of them fetching the same final state. Beyond the queued step the
      // notification is folded into it: the queued fetch has not started yet,
      // so it will observe the newest inventory anyway and nothing is lost.
      type RefreshState = { chain: Promise<void>; outstanding: number };
      const queueRefresh = (state: RefreshState, run: () => Promise<void>): Promise<void> => {
        if (state.outstanding >= 2) return state.chain;
        state.outstanding += 1;
        state.chain = state.chain.then(async () => {
          try {
            await run();
          } finally {
            state.outstanding -= 1;
          }
        });
        return state.chain;
      };

      const toolsRefresh: RefreshState = { chain: chainsGate, outstanding: 0 };
      const resourcesRefresh: RefreshState = { chain: chainsGate, outstanding: 0 };
      const promptsRefresh: RefreshState = { chain: chainsGate, outstanding: 0 };

      client.setNotificationHandler(ToolListChangedNotificationSchema, () =>
        queueRefresh(toolsRefresh, async () => {
          try {
            connection.tools = await fetchToolsFromUpstream(client, config.namespace);
            // Re-hashed with the list it describes, BEFORE the callback: the
            // session server compares this against the pin, and a mid-session
            // change is the one a pin exists to catch.
            connection.toolSurface = computeToolSurface(connection.tools);
            onListChanged(config.namespace);
          } catch (err) {
            log("warn", "Failed to refresh tools from upstream", {
              namespace: config.namespace,
              error: redactListError(err instanceof Error ? err.message : String(err)),
            });
          }
        }),
      );
      // throwOnError on all three refreshes: a failed fetch must leave the
      // PREVIOUS inventory standing. Without it the resources/prompts fetchers
      // return [] on any transport error or listTimeout(), so one blip mid-
      // session assigned [] here, rebuilt routes off it, and made every
      // resource/prompt of a healthy server vanish from the client until some
      // future list_changed that may never arrive. The assignment is inside
      // the try precisely so the throw skips both it and onListChanged --
      // matching what the tools branch already gets for free from
      // fetchToolsFromUpstream's rethrow.
      client.setNotificationHandler(ResourceListChangedNotificationSchema, () =>
        queueRefresh(resourcesRefresh, async () => {
          try {
            connection.resources = await fetchResourcesFromUpstream(client, config.namespace, { throwOnError: true });
            onListChanged(config.namespace);
          } catch (err) {
            log("warn", "Failed to refresh resources from upstream", {
              namespace: config.namespace,
              error: redactListError(err instanceof Error ? err.message : String(err)),
            });
          }
        }),
      );
      client.setNotificationHandler(PromptListChangedNotificationSchema, () =>
        queueRefresh(promptsRefresh, async () => {
          try {
            connection.prompts = await fetchPromptsFromUpstream(client, config.namespace, { throwOnError: true });
            onListChanged(config.namespace);
          } catch (err) {
            log("warn", "Failed to refresh prompts from upstream", {
              namespace: config.namespace,
              error: redactListError(err instanceof Error ? err.message : String(err)),
            });
          }
        }),
      );
    }

    // A REAL phase boundary, not a tick: the handshake is done and the child
    // is answering, and what follows is three list calls with their own
    // listTimeout() each (plus pagination). A server that handshakes fast and
    // then takes ten seconds to enumerate a large tool set was previously
    // indistinguishable from one still trying to start.
    progress?.(`"${config.namespace}" is up -- reading its tools, resources and prompts`);
    const [tools, resources, prompts] = await withHeartbeat(
      progress,
      (elapsed) => `"${config.namespace}" is still listing its capabilities -- ${elapsed}s so far`,
      async () => {
        // allowMissingToolsCapability on the INITIAL fetch only: a
        // resources-only or prompts-only upstream answers tools/list with
        // -32601, which is a zero-tool server rather than a boot failure. The
        // refresh path keeps the throw -- see fetchToolsFromUpstream.
        //
        // Still SEQUENTIAL, deliberately: these run against one child over one
        // stdio pipe, and the order is what the pre-existing tests (and the
        // closedBeforeReady path) observe. The wrapper adds a heartbeat, not
        // concurrency.
        const t = await fetchToolsFromUpstream(client, config.namespace, { allowMissingToolsCapability: true });
        const r = await fetchResourcesFromUpstream(client, config.namespace, { redact: redactListError });
        const pr = await fetchPromptsFromUpstream(client, config.namespace, { redact: redactListError });
        return [t, r, pr] as const;
      },
    );

    // Client closed while we were still fetching capabilities -- treat it as
    // a boot failure rather than returning a dead "connected" connection.
    if (closedBeforeReady) {
      throw new ActivationError(`Server "${config.namespace}" disconnected during initialization`, "protocol_error");
    }

    // Populate the connection object (referenced by onclose handler above)
    Object.assign(connection, {
      config,
      client,
      transport,
      tools,
      // Hash of the inventory just read -- the post-filter list, i.e. what is
      // republished. Computed here and only compared elsewhere: this function
      // also serves one-shot transient connects, which must not write pins.
      toolSurface: computeToolSurface(tools),
      resources,
      prompts,
      health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, resultBytesUpstream: 0, resultBytesDownstream: 0 },
      // What the server said about itself at initialize. The SDK stashes the
      // field during the handshake and getInstructions() reads it back, so it
      // is available from here on and nothing extra goes over the wire.
      //
      // Sanitized before it is stored, not before it is shown: the value on
      // the connection is the one every future reader will reach for, and the
      // moment a RAW copy lives there, a reader that forgets the fence puts
      // third-party text straight into a model's context. See
      // upstream-instructions.ts.
      instructions: sanitizeUpstreamInstructions(client.getInstructions()),
      status: "connected" as const,
    });

    // Inventory in place and connection.<category> now exists -- release any
    // refresh that queued during the connect/fetch window.
    releaseChains();

    return connection;
  } catch (err) {
    try {
      await client.close();
    } catch {}
    // Everything raised inside this try happens AFTER a successful handshake --
    // the closedBeforeReady guard above and the tools/list rethrow both land
    // here -- and a child that died mid-fetch has usually said why on stderr.
    // withStderrTail attaches (and redacts) that tail, so the credential
    // elicitation and the oam heap-cap hint get the same input they would have
    // had if the child had died a moment earlier, before the handshake.
    //
    // The message itself is redacted FIRST, and separately: withStderrTail
    // scrubs only the tail it appends and returns the error untouched when
    // there is no tail -- which is always, on a remote. Without this the
    // response body of a post-handshake failure reached the log and the model
    // verbatim, carrying whatever header the far end echoed back.
    throw withStderrTail(redactActivationMessage(err, resolvedServerEnv), stderrRing, resolvedServerEnv);
  }
}

export async function disconnectFromUpstream(connection: UpstreamConnection): Promise<void> {
  connection.status = "disconnected";
  try {
    await connection.client.close();
  } catch (err) {
    log("warn", "Error disconnecting from upstream", {
      namespace: connection.config.namespace,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  log("info", "Disconnected from upstream", { namespace: connection.config.namespace });
}

/** How a resources/prompts list failure is reported.
 *
 *  Default (initial connect): SWALLOW and return [] -- a server that simply
 *  doesn't implement the capability answers with an error, and that is not a
 *  boot failure. Every error is swallowed, not only that one; anything other
 *  than -32601 is logged at warn first (warnSwallowedListError).
 *
 *  `throwOnError` (the list_changed refresh path): THROW instead, so the
 *  caller can leave the previous inventory in place. Swallowing on refresh
 *  meant one transient transport error or listTimeout() replaced a live
 *  inventory with [] and silently un-published every resource/prompt the
 *  client had. The tools fetcher is already immune because it rethrows; this
 *  flag is how the other two opt into the same protection without changing
 *  what "unsupported capability" means at connect time. */
export interface FetchListOptions {
  throwOnError?: boolean;
  /** Applied to the upstream's error text before the swallow path logs it
   *  (warnSwallowedListError). connectToUpstream passes its secret redactor.
   *  Not applied to the `throwOnError` throw: that caller logs the message
   *  itself and redacts it there. */
  redact?: (text: string) => string;
}

/** Follow MCP list-endpoint pagination (`nextCursor`) and return the
 *  concatenated inventory. The spec defines cursors for resources/list,
 *  prompts/list and tools/list alike; a server that paginates would
 *  otherwise have everything past page 1 silently dropped.
 *
 *  Four bounds keep a misbehaving server from holding activation hostage.
 *  Each page gets its own listTimeout() via the caller's request options, so
 *  the page count is the only thing standing between one fetch and
 *  pages x listTimeout() of wall time:
 *  - the fetch stops as soon as more than the item cap has arrived, so it
 *    reads one page past the cap only when a total lands exactly on it (the caller
 *    truncates there anyway, and the overshoot is what lets its truncation
 *    warning fire);
 *  - a page that returns zero items but still hands back a cursor ends the
 *    loop -- that shape is an empty-page dribble, not pagination;
 *  - a server that echoes back the cursor it was just sent (or hands back an
 *    empty one) ends the loop too: the next request would re-fetch the page
 *    just read, so every further round trip is a duplicate;
 *  - the page count is capped at MAX_LIST_PAGES, far below the item cap.
 *  The last three log a warning so the operator can see the early stop. */
async function fetchAllPages<T>(
  fetchPage: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor?: string }>,
  cap: number,
  context: { namespace: string; endpoint: string },
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const { items, nextCursor } = await fetchPage(cursor);
    // Appended one at a time rather than `all.push(...items)`: spreading a
    // single page of ~100k+ entries blows the argument limit and throws
    // RangeError, turning the documented log-and-truncate path for an absurd
    // inventory into a hard activation failure.
    for (const item of items) all.push(item);
    if (nextCursor === undefined || all.length > cap) return all;
    if (nextCursor.length === 0 || nextCursor === cursor) {
      // The server handed back the cursor it was just sent (or an empty one),
      // so the next request would return the SAME page: every further round
      // trip is a duplicate, and up to MAX_LIST_PAGES of them would be
      // concatenated into the inventory. Stop with what we have.
      log("warn", "Upstream repeated its pagination cursor; stopping pagination", {
        namespace: context.namespace,
        endpoint: context.endpoint,
        pagesFetched: page + 1,
        items: all.length,
      });
      return all;
    }
    if (items.length === 0) {
      // A cursor on a zero-item page is a dribble, not pagination -- a
      // legitimate inventory always makes progress. Stop rather than burn
      // another listTimeout()-bounded round trip on it.
      log("warn", "Upstream returned an empty page with a cursor; stopping pagination", {
        namespace: context.namespace,
        endpoint: context.endpoint,
        pagesFetched: page + 1,
        items: all.length,
      });
      return all;
    }
    cursor = nextCursor;
  }
  // Loop ran out with a live cursor still in hand: the page cap truncated.
  log("warn", "Upstream pagination exceeded page cap; truncating", {
    namespace: context.namespace,
    endpoint: context.endpoint,
    pageCap: MAX_LIST_PAGES,
    items: all.length,
  });
  return all;
}

export async function fetchResourcesFromUpstream(
  client: Client,
  namespace: string,
  opts: FetchListOptions = {},
): Promise<UpstreamResourceDef[]> {
  try {
    const raw = await fetchAllPages(
      async (cursor) => {
        const result = await client.listResources(cursor === undefined ? {} : { cursor }, { timeout: listTimeout() });
        return { items: result.resources ?? [], nextCursor: result.nextCursor };
      },
      MAX_RESOURCES_PER_SERVER,
      { namespace, endpoint: "resources/list" },
    );
    if (raw.length > MAX_RESOURCES_PER_SERVER) {
      log("warn", "Upstream returned more resources than cap; truncating", {
        namespace,
        reported: raw.length,
        cap: MAX_RESOURCES_PER_SERVER,
      });
    }
    return raw.slice(0, MAX_RESOURCES_PER_SERVER).map((r) => ({
      uri: r.uri,
      namespacedUri: `connect://${namespace}/${r.uri}`,
      name: r.name,
      // title / _meta forwarded for the same reason the tools fetcher below
      // forwards them (MCP 2025-06-18): the proxied resource must reach the
      // client with the display name and metadata the upstream published.
      title: r.title,
      description: r.description,
      mimeType: r.mimeType,
      _meta: r._meta as Record<string, unknown> | undefined,
    }));
  } catch (err) {
    // Server may not support resources — that's fine at connect time.
    if (!opts.throwOnError) {
      warnSwallowedListError(err, namespace, "resources/list", opts.redact);
      return [];
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`"${namespace}" returned an error on resources/list: ${message}`);
  }
}

export async function fetchPromptsFromUpstream(
  client: Client,
  namespace: string,
  opts: FetchListOptions = {},
): Promise<UpstreamPromptDef[]> {
  try {
    const raw = await fetchAllPages(
      async (cursor) => {
        const result = await client.listPrompts(cursor === undefined ? {} : { cursor }, { timeout: listTimeout() });
        return { items: result.prompts ?? [], nextCursor: result.nextCursor };
      },
      MAX_PROMPTS_PER_SERVER,
      { namespace, endpoint: "prompts/list" },
    );
    if (raw.length > MAX_PROMPTS_PER_SERVER) {
      log("warn", "Upstream returned more prompts than cap; truncating", {
        namespace,
        reported: raw.length,
        cap: MAX_PROMPTS_PER_SERVER,
      });
    }
    return raw.slice(0, MAX_PROMPTS_PER_SERVER).map((p) => ({
      name: p.name,
      namespacedName: `${namespace}_${p.name}`,
      // Same MCP 2025-06-18 passthrough as the resources fetcher above.
      title: p.title,
      description: p.description,
      arguments: p.arguments as UpstreamPromptDef["arguments"],
      _meta: p._meta as Record<string, unknown> | undefined,
    }));
  } catch (err) {
    // Server may not support prompts — that's fine at connect time.
    if (!opts.throwOnError) {
      warnSwallowedListError(err, namespace, "prompts/list", opts.redact);
      return [];
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`"${namespace}" returned an error on prompts/list: ${message}`);
  }
}

/** JSON-RPC "Method not found" (-32601), matched on the numeric code rather
 *  than the message text: the SDK's McpError carries the code verbatim from
 *  the wire while the human-readable half is whatever the server chose to
 *  write, so text matching would both miss servers and catch tool errors that
 *  merely mention the phrase. */
function isMethodNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === -32601;
}

/** The log line for a resources/prompts list error the initial connect
 *  swallowed. -32601 is the expected answer from a server without the
 *  capability and stays silent. Anything else (a listTimeout() expiry, a transport
 *  error, a server that has the capability and failed) still yields an empty
 *  inventory, but says so: otherwise a server whose resources or prompts went
 *  missing leaves no trace of why. The message is truncated because it is
 *  upstream-written text of no fixed length -- AFTER `redact` has run, since
 *  the redactor matches whole values and a secret cut at the 300th character
 *  would no longer match. */
function warnSwallowedListError(
  err: unknown,
  namespace: string,
  endpoint: string,
  redact?: (text: string) => string,
): void {
  if (isMethodNotFound(err)) return;
  const message = err instanceof Error ? err.message : String(err);
  log("warn", "Upstream list failed at connect; continuing with an empty inventory", {
    namespace,
    endpoint,
    error: (redact ? redact(message) : message).slice(0, 300),
  });
}

/** How a tools/list failure is reported. */
export interface FetchToolsOptions {
  /** INITIAL connect only: treat a -32601 from tools/list as a zero-tool
   *  server rather than a failed activation. A resources-only or prompts-only
   *  upstream (an McpServer with no tool registered) answers the method it
   *  never implemented that way, and failing activation on it made such a
   *  server impossible to load at all -- one wasted retry, one wasted oam->node
   *  respawn, then a down-ranked namespace whose resources and prompts were
   *  never proxied. NOT set on the list_changed refresh: returning [] there
   *  would clear a live inventory the caller's catch currently preserves, and
   *  a server that answered tools/list once does not stop implementing it. A
   *  server that DECLARES tools and then errors still fails, whatever the
   *  flag: only -32601 is forgiven. */
  allowMissingToolsCapability?: boolean;
}

export async function fetchToolsFromUpstream(
  client: Client,
  namespace: string,
  opts: FetchToolsOptions = {},
): Promise<UpstreamToolDef[]> {
  let all: Awaited<ReturnType<typeof client.listTools>>["tools"];
  try {
    all = await fetchAllPages(
      async (cursor) => {
        const result = await client.listTools(cursor === undefined ? {} : { cursor }, { timeout: listTimeout() });
        return { items: result.tools ?? [], nextCursor: result.nextCursor };
      },
      MAX_TOOLS_PER_SERVER,
      { namespace, endpoint: "tools/list" },
    );
  } catch (err) {
    if (opts.allowMissingToolsCapability && isMethodNotFound(err)) {
      log("info", "Upstream does not implement tools/list; loading it as a zero-tool server", { namespace });
      return [];
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new ActivationError(
      `"${namespace}" returned an error on tools/list: ${message}`,
      "protocol_error",
      undefined,
      err,
    );
  }

  // Tools that DEMAND task-based execution can never succeed through this
  // proxy: the SDK client refuses a plain tools/call for them before
  // sending anything (Client.callTool throws "requires task-based
  // execution"), and yaw-mcp has no task path of its own. Republishing one
  // downstream would advertise a tool whose every call errors — withhold it
  // and log which ones instead.
  const raw = all.filter((tool) => tool.execution?.taskSupport !== "required");
  if (raw.length < all.length) {
    log("warn", "Withholding tools that require task-based execution (unsupported through the proxy)", {
      namespace,
      tools: all.filter((tool) => tool.execution?.taskSupport === "required").map((tool) => tool.name),
    });
  }

  // Measured on `all`, not on the filtered `raw`: fetchAllPages stops following
  // cursors as soon as MORE than the cap has arrived, so `all` over the cap is
  // the only evidence the inventory was cut short. Withheld task-required tools
  // can bring `raw` back to or under the cap, and the truncation then went
  // unreported although pages were left unfetched.
  if (all.length > MAX_TOOLS_PER_SERVER) {
    log("warn", "Upstream returned more tools than cap; truncating", {
      namespace,
      reported: all.length,
      cap: MAX_TOOLS_PER_SERVER,
    });
  }

  return raw.slice(0, MAX_TOOLS_PER_SERVER).map((tool) => ({
    name: tool.name,
    namespacedName: `${namespace}_${tool.name}`,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema as Record<string, unknown>,
    outputSchema: tool.outputSchema as Record<string, unknown> | undefined,
    annotations: tool.annotations as Record<string, unknown> | undefined,
    // `execution` is deliberately NOT carried: the proxy always calls
    // upstream in plain (non-task) mode, so advertising task support
    // downstream would be a false claim.
    _meta: tool._meta as Record<string, unknown> | undefined,
  }));
}
