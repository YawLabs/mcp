// On-disk vault for Yaw MCP secrets. Stores per-entry encrypted blobs
// at ~/.yaw-mcp/secrets.json -- user-global only. Unlike bundles.json there
// is NO project-local override: vaultPath() below is the single location,
// and nothing walks up from cwd looking for one.
//
// File format (schema v3, what this build writes):
//   {
//     "version": 3,
//     "vault_id": "<base64 16>",     // random; regenerated on every re-key
//     "salt": "<base64 16>",         // INERT placeholder, never read by v3
//                                    // code: shipped builds >= 0.73.1 check
//                                    // salt/entries before the version, so
//                                    // without it they would call the file
//                                    // corrupt instead of "newer yaw-mcp"
//     "keyslots": {
//       "passphrase": { salt, kdf: {N,r,p}, wrapped: {iv,ciphertext,authTag}, digest },
//       "recovery":   { salt, kdf: "hkdf-sha256", created, wrapped, digest? } // optional
//     },
//     "check": { iv, ciphertext, authTag },   // VAULT_CHECK_PLAINTEXT under the DEK
//     "entries": { "<secret-name>": { iv, ciphertext, authTag } }
//   }
//
// Key hierarchy (v3): a random 32-byte data-encryption key (DEK) encrypts
// every entry and the check marker. Each key SLOT wraps the DEK (AES-256-GCM)
// under a key-encryption key: scrypt(NFC(passphrase)) for the passphrase
// slot, HKDF-SHA256(recovery code secret) for the optional recovery slot.
// Every AAD carries vault_id, so an entry, marker or slot copied in from
// another vault fails authentication:
//   entry AAD: "yaw-mcp:v3:entry:" + vault_id + ":" + name
//   check AAD: "yaw-mcp:v3:check:" + vault_id
//   slot AAD:  canonical JSON of {role, vault_id, version: 3, kdf, salt,
//              created (recovery only)}
// The passphrase slot's `digest` (SHA-256 over the slot AAD -- so vault_id,
// kdf and salt -- followed by iv||ciphertext||authTag; see slotDigest) covers
// every field the unwrap depends on, so it tells a damaged slot apart from a
// wrong passphrase.
//
// A keyslots ROLE other than the two above is carried through verbatim by
// the writes that keep the DEK (`set`, `remove`: see unknownKeyslots), and
// dropped by a re-key, which leaves any slot wrapping the old DEK opening
// nothing. That is all an older build can do for a role it cannot read, so a
// new role -- or a new top-level field -- that older builds must HONOUR, not
// merely carry, has to bump SECRETS_SCHEMA_VERSION, so they refuse the file
// ("written by a newer yaw-mcp") instead of writing it without that care.
//
// Every operation that changes who can open the vault -- rotate, recover,
// `recovery new`, `recovery remove`, and the v1/v2 -> v3 migration -- goes
// through rekeyVault: a FRESH DEK and vault_id, every entry re-encrypted. No
// path re-wraps an existing DEK, so an old passphrase, an old recovery code or
// an old backup only ever opens the old copy.
//
// SCHEMA HISTORY
//   v1 -- {version?, salt, entries, check?}: no `kdf` (the scrypt parameters
//         were a compile-time constant), the key is scrypt(passphrase, salt)
//         directly, and entry ciphertexts carried no additional authenticated
//         data, so a blob could be moved between entry names and still
//         decrypt.
//   v2 -- `kdf` recorded in the file, and every ciphertext is bound to the
//         name it is stored under (AAD). A v1 vault is still read: its
//         entries are decrypted without the binding (see decryptBound). A v2
//         vault does NOT accept unbound blobs -- that is the point of the bump
//         (FIRST_BOUND_SCHEMA_VERSION).
//   v3 -- the DEK + key-slot layout above. v1 and v2 files keep loading and
//         unlocking exactly as before and stay on their schema until
//         rekeyVault (rotate, `recovery new`) rewrites them as v3.
//
// Process lifetime: the unlocked key (the DEK on v3, the derived key on
// v1/v2) is cached in module-scoped memory so subsequent operations within
// the same yaw-mcp process don't re-prompt. lock() clears the cache of THE
// CALLING PROCESS ONLY -- so a `yaw-mcp secrets lock` CLI run, being its own
// short-lived process, cannot reach the cache of a yaw-mcp server that is
// already running (that one keeps its key until it exits; see the `lock`
// entry in secrets-cmd.ts's help). Otherwise the cache dies with the process.
// THIS module persists nothing across processes; the opt-out "remembered
// unlock" that does (the key, sealed by the OS user-scoped store, so a new
// session need not ask again) lives in vault-remember.ts and reaches this
// module only through vaultKeyId and unlockWithKey.
//
// The vault is local-only: it is never uploaded anywhere. Every
// operation reads and writes the on-disk file above.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "./atomic-write.js";
import { setJsonKey } from "./json-key.js";
import { log } from "./logger.js";
import { CONFIG_DIRNAME } from "./paths.js";
import {
  formatRecoveryCode,
  generateRecoverySecret,
  parseRecoveryCode,
  RECOVERY_CODE_WRONG_VAULT_ERROR,
  RECOVERY_SECRET_LEN,
} from "./recovery-code.js";
import {
  canonicalJson,
  copyKey,
  DEK_LEN,
  decryptEntry,
  defaultKdf,
  deriveKey,
  deriveRecoveryKek,
  type EncryptedEntry,
  encryptEntry,
  generateDek,
  generateSalt,
  generateVaultId,
  invalidKdfParamsReason,
  isValidKdfParams,
  type KdfParams,
  kdfExceedsDefault,
  LEGACY_KDF,
  normalizePassphrase,
  SALT_LEN,
  SLOT_DIGEST_LEN,
  slotDigest,
  unwrapKey,
  VAULT_ID_LEN,
  wrapKey,
} from "./secrets-crypto.js";

/** The message of a thrown value, for comparing against the exported
 *  verdict constants. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const SECRETS_FILENAME = "secrets.json";
/** The schema this build WRITES (rekeyVault, createVaultV3) and the newest it
 *  reads. v1 and v2 files are still read; see SCHEMA HISTORY above. */
export const SECRETS_SCHEMA_VERSION = 3;

/** The first schema whose ciphertexts are all bound to their names. A vault
 *  below it (v1) may hold unbound blobs and gets the unbound decrypt fallback;
 *  one at or above it never does. Pinned separately from
 *  SECRETS_SCHEMA_VERSION on purpose: comparing against the CURRENT version
 *  would hand v2 the fallback back the day v3 shipped. */
export const FIRST_BOUND_SCHEMA_VERSION = 2;

/** The key-slot layout's schema. */
const KEYSLOT_SCHEMA_VERSION = 3;

/** The last schema keyed directly by scrypt(passphrase, salt) -- what
 *  newVault() still builds (see there). */
const LAST_SCRYPT_SCHEMA_VERSION = 2;

/** What a vault that declares NO version is assumed to be. Absent means
 *  "written before the field existed", i.e. the OLDEST schema -- never the
 *  current one, or a v1 vault's unbound ciphertexts would be read under v2
 *  rules and every entry would look corrupt. */
const LEGACY_SCHEMA_VERSION = 1;

/** The recovery slot's `kdf` field: a literal, since HKDF has no cost
 *  parameters to record. */
export const RECOVERY_SLOT_KDF = "hkdf-sha256";

/** AAD for the vault-level `check` marker. setSecret refuses a colon in a
 *  name (SECRET_NAME_RE), so no vault this build writes can carry an entry
 *  under this AAD, and the marker and an entry named "check" stay distinct
 *  ciphertexts. (loadVault does not apply SECRET_NAME_RE to stored names, so a
 *  hand-edited file could.) Exported alongside
 *  VAULT_CHECK_PLAINTEXT so a test or a recovery tool can decrypt the marker
 *  the way this module does instead of re-deriving the constant. */
export const VAULT_CHECK_AAD = "yaw-mcp:vault-check";

/** A v3 passphrase slot: the DEK wrapped under scrypt(NFC(passphrase)). */
export interface PassphraseSlot {
  /** base64, SALT_LEN bytes; fresh on every write of the slot. */
  salt: string;
  /** scrypt parameters the slot's key-encryption key is derived under. */
  kdf: KdfParams;
  wrapped: EncryptedEntry;
  /** base64 SHA-256 over the slot's canonical AAD (vault_id, kdf, salt) and
   *  the decoded iv || ciphertext || authTag of `wrapped`
   *  (passphraseSlotDigest). */
  digest: string;
}

/** A v3 recovery slot: the DEK wrapped under HKDF-SHA256(code secret). */
export interface RecoverySlot {
  salt: string;
  kdf: typeof RECOVERY_SLOT_KDF;
  /** ISO-8601 UTC date-time the slot (and its code) was created. */
  created: string;
  wrapped: EncryptedEntry;
  /** base64 SHA-256 over the slot's canonical AAD (which binds `created` as
   *  well as salt and vault_id) and its wrapped key (recoverySlotDigest) --
   *  the same integrity stamp the passphrase slot carries, so a bit-flipped
   *  `created` or vault_id reads as a DAMAGED slot rather than as "wrong
   *  code". Absent on slots written before this stamp existed: those still
   *  open, they just cannot be told apart from a damaged slot short of the
   *  unwrap (see recoverySlotDigestMatches). */
  digest?: string;
}

export interface VaultKeyslots {
  passphrase: PassphraseSlot;
  recovery?: RecoverySlot;
}

export interface VaultFile {
  version: number;
  /** base64. On v1/v2 the scrypt salt the vault key is derived under; on v3
   *  an inert random placeholder (see the file-format note at the top). */
  salt: string;
  /** scrypt parameters the vault's key is derived under. Absent on v1
   *  vaults, which were all written with LEGACY_KDF -- the pinned historical
   *  value, NOT whatever DEFAULT_KDF happens to be at read time. Never
   *  present on v3 (each passphrase slot records its own). */
  kdf?: KdfParams;
  /** v3 only: base64, VAULT_ID_LEN bytes, bound into every AAD. */
  vault_id?: string;
  /** v3 only: the slots that wrap the DEK. */
  keyslots?: VaultKeyslots;
  /** IN MEMORY ONLY, never written (saveVault strips it): loadVault found a
   *  recovery slot it could not use -- see VaultLoadWarning's
   *  "recovery-malformed". It stays set while `recoveryMalformedRaw` holds
   *  the slot, so the verdict survives a save/reload even though the raw
   *  bytes ride along in `keyslots.recovery`. */
  recoveryMalformed?: boolean;
  /** IN MEMORY ONLY, never written on its own (saveVault strips it): the
   *  PARSED-JSON recovery slot loadVault failed to validate, kept so an
   *  ordinary `set`/`remove` round-trips it instead of deleting it from disk.
   *  It is written back out as `keyslots.recovery` (see saveVault), and only
   *  the documented overwriters -- `recovery new`, `recovery remove` and any
   *  re-key -- replace it. Untyped `unknown` on purpose: validation failed,
   *  so no field of it can be trusted, and it is never read for anything but
   *  serialization. */
  recoveryMalformedRaw?: unknown;
  /** IN MEMORY ONLY, never written on its own (saveVault strips it): the
   *  keyslots roles loadVault found besides `passphrase` and `recovery`, as
   *  parsed JSON -- a slot a newer build (or a hand edit) added under the
   *  same schema version. Carried for the same reason as
   *  recoveryMalformedRaw: an ordinary `set`/`remove` writes them back into
   *  `keyslots`, rather than deleting a slot this build cannot read. A re-key
   *  builds a vault without them (a fresh DEK: any of them would open nothing
   *  in it). Never read for anything but serialization. */
  unknownKeyslots?: Record<string, unknown>;
  entries: Record<string, EncryptedEntry>;
  /** Vault-level verification token: a fixed known constant encrypted
   *  under the derived key (the DEK on v3). Lets unlock() detect a wrong
   *  passphrase BEFORE caching the key (instead of silently writing entries
   *  under a bad key). Optional for back-compat with vaults written before
   *  this field existed -- absent => legacy vault, see unlock(). On v3 the
   *  writer always stamps it; absent there means the documented hand-fix
   *  for a corrupt marker was applied (vaultCheckCorruptHint), and the next
   *  setSecret re-stamps it. */
  check?: EncryptedEntry;
}

/** A vault in the v3 key-slot layout. */
export type V3VaultFile = VaultFile & { vault_id: string; keyslots: VaultKeyslots };

/** True iff `vault` is in the v3 key-slot layout. */
export function isV3Vault(vault: VaultFile): vault is V3VaultFile {
  return vault.version >= KEYSLOT_SCHEMA_VERSION && typeof vault.vault_id === "string" && vault.keyslots !== undefined;
}

/** Throw on an in-memory vault that claims the key-slot schema without the
 *  slots. loadVault refuses such a file; this catches one built in memory,
 *  which would otherwise be keyed by its inert placeholder salt. */
function assertCoherentVault(vault: VaultFile): void {
  if (vault.version >= KEYSLOT_SCHEMA_VERSION && !isV3Vault(vault)) {
    throw new Error(`vault declares schema v${vault.version} but carries no vault_id/keyslots`);
  }
}

/** The AAD an entry named `name` is encrypted under: the v3 form binds the
 *  vault_id as well as the name; v1/v2 bind the name alone. Exported so a test
 *  or a recovery tool can decrypt an entry the way this module does. */
export function vaultEntryAad(vault: VaultFile, name: string): string {
  return isV3Vault(vault) ? `yaw-mcp:v3:entry:${vault.vault_id}:${name}` : name;
}

/** The AAD the `check` marker is encrypted under (VAULT_CHECK_AAD on v1/v2). */
export function vaultCheckAad(vault: VaultFile): string {
  return isV3Vault(vault) ? `yaw-mcp:v3:check:${vault.vault_id}` : VAULT_CHECK_AAD;
}

/** A key slot's AAD: canonical JSON of the slot's identity, so a slot moved
 *  to another vault (vault_id), another role, or edited in any field the KEK
 *  depends on fails to unwrap. */
function slotAad(role: "passphrase", vaultId: string, slot: Pick<PassphraseSlot, "salt" | "kdf">): string;
function slotAad(role: "recovery", vaultId: string, slot: Pick<RecoverySlot, "salt" | "kdf" | "created">): string;
function slotAad(
  role: "passphrase" | "recovery",
  vaultId: string,
  slot: { salt: string; kdf: KdfParams | string; created?: string },
): string {
  return canonicalJson({
    role,
    vault_id: vaultId,
    version: KEYSLOT_SCHEMA_VERSION,
    kdf: slot.kdf,
    salt: slot.salt,
    ...(role === "recovery" ? { created: slot.created } : {}),
  });
}

/** The `digest` a v3 passphrase slot records: slotDigest over its AAD (which
 *  binds vault_id, kdf and salt) and its wrapped key. Exported so tests and
 *  repair tools stamp a slot the way the writer does. */
export function passphraseSlotDigest(vaultId: string, slot: Pick<PassphraseSlot, "salt" | "kdf" | "wrapped">): string {
  return slotDigest(slotAad("passphrase", vaultId, slot), slot.wrapped);
}

/** The `digest` a v3 RECOVERY slot records -- the same algorithm as the
 *  passphrase slot's (slotDigest over the slot's canonical AAD, which for
 *  this role also binds `created`, then the wrapped key). Exported for the
 *  same reason: a test or a repair tool stamps it the way writeRecoverySlot
 *  does. */
export function recoverySlotDigest(
  vaultId: string,
  slot: Pick<RecoverySlot, "salt" | "kdf" | "created" | "wrapped">,
): string {
  return slotDigest(slotAad("recovery", vaultId, slot), slot.wrapped);
}

/** Fixed plaintext encrypted into vault.check. A successful decrypt of
 *  the stored check proves the derived key matches the one the vault was
 *  created with -- i.e. the passphrase is correct. */
export const VAULT_CHECK_PLAINTEXT = "yaw-mcp-vault-v1";

/** Thrown by unlock() when the `check` marker does not verify -- it fails to
 *  decrypt, or decrypts to something other than VAULT_CHECK_PLAINTEXT -- but
 *  a real entry succeeds under the same key: the passphrase is RIGHT and the
 *  verification token itself is damaged. Exported so the CLI can attach a
 *  path-specific fix hint by comparing against this constant instead of
 *  sniffing the message text. */
export const VAULT_CHECK_CORRUPT_ERROR =
  'vault verification token ("check") is corrupt -- the passphrase is correct, but the check marker does not verify';

/** Thrown by unlock() when NOTHING in the vault decrypts under the supplied
 *  passphrase. Exported for the same reason as VAULT_CHECK_CORRUPT_ERROR: the
 *  CLI attaches the "forgot it? `secrets reset`" pointer by comparing against
 *  this constant, never by sniffing the message text. */
export const VAULT_WRONG_PASSPHRASE_ERROR = "wrong passphrase for this vault (decryption failed)";

/** Thrown by unlock() on a v3 vault when the passphrase slot cannot be
 *  trusted to answer: its digest does not match the slot (its vault_id, kdf,
 *  salt or wrapped key was damaged, so the unwrap is never attempted), or
 *  it unwraps a key that opens neither the
 *  check marker nor any entry (the slot and the contents disagree). Either
 *  way the passphrase cannot be judged right or wrong. */
export const VAULT_SLOT_DAMAGED_ERROR =
  "the vault's passphrase slot is damaged -- the passphrase cannot be checked; `yaw-mcp secrets recover` restores access if a recovery code was saved";

/** Thrown by unlockWithRecoveryCode on a vault with no usable recovery slot:
 *  a v1/v2 vault, a v3 vault created without one, or one whose slot loadVault
 *  could not validate (kept as recoveryMalformedRaw, but not usable). */
export const VAULT_NO_RECOVERY_ERROR = "this vault has no recovery code -- `yaw-mcp secrets reset` starts over";

/** Thrown by unlockWithRecoveryCode when the recovery slot cannot be trusted
 *  to answer: its recorded digest does not match the slot (its vault_id,
 *  salt, `created` or wrapped key was edited or bit-flipped, so the unwrap is
 *  never attempted), or it unwraps a key that opens neither the check marker
 *  nor any entry (the slot and the contents disagree). Either way the code
 *  cannot be judged right or wrong -- which is the point: a damaged slot must
 *  not be reported to the holder of a correct code as a wrong code. */
export const VAULT_RECOVERY_SLOT_DAMAGED_ERROR =
  "the vault's recovery slot does not match its contents -- the recovery code cannot restore this vault";

export function vaultPath(home: string = homedir()): string {
  return join(home, CONFIG_DIRNAME, SECRETS_FILENAME);
}

/** Thrown by loadVault when one entry's shape is wrong. Carries the entry
 *  NAME as a field so the CLI can render its "delete this key by hand" hint
 *  without regex-matching the message text -- a name holding a newline (a
 *  legacy vault could store one) defeated the sniff and silently dropped the
 *  only actionable part of the error. */
export class VaultEntryCorruptError extends Error {
  readonly entryName: string;
  constructor(entryName: string) {
    super(`vault corrupt at entry ${entryName}`);
    this.name = "VaultEntryCorruptError";
    this.entryName = entryName;
  }
}

/** Thrown by rekeyVault when the key is PROVEN (the check marker verifies)
 *  and one entry still does not decrypt: the entry is the damaged thing.
 *  Carries the name so a caller can add what only it knows (the file's path)
 *  without parsing the message. */
export class VaultEntryUndecryptableError extends Error {
  readonly entryName: string;
  constructor(entryName: string, message: string) {
    super(message);
    this.name = "VaultEntryUndecryptableError";
    this.entryName = entryName;
  }
}

/** A non-fatal condition loadVault met on a vault it still returned. Handed to
 *  LoadVaultOptions.onWarning instead of being logged, so a caller with its
 *  own output contract (the CLI's `--json`, where stderr is one JSON object
 *  per line) can render it itself. `message` is the prose loadVault would
 *  otherwise have logged. */
export type VaultLoadWarning =
  | { kind: "check-malformed"; path: string; message: string }
  /** v3: the recovery slot is present but unusable (bad shape, bad
   *  `created`, a `kdf` other than RECOVERY_SLOT_KDF, a non-string `digest`).The vault still loads
   *  and records `recoveryMalformed: true`, and the slot's raw JSON is KEPT
   *  (`recoveryMalformedRaw`, written back as `keyslots.recovery`) so an
   *  ordinary `set`/`remove` cannot delete it; `recovery new` or `recovery
   *  remove` replaces it. */
  | { kind: "recovery-malformed"; path: string; message: string };

export interface LoadVaultOptions {
  /** When set, loadVault reports through this and logs nothing itself: the
   *  malformed-check warning comes here instead of log("warn"), and the two
   *  failures it otherwise logs before throwing (a non-ENOENT read error, a
   *  file that is not JSON) are thrown without that line. The not-JSON
   *  error's message carries what its line did, the path and the parse
   *  error. The read error does not: it is rethrown as readFile raised it,
   *  and for a read-phase errno (EISDIR, EIO) Node's message names no path,
   *  so a caller that passes this has to name the file itself when it
   *  renders the error -- the CLI's safeLoadVault does, with the error's
   *  `code`. When absent, all three are logged as warn lines -- the server
   *  surface relies on them. */
  onWarning?: (warning: VaultLoadWarning) => void;
}

export async function loadVault(path: string, opts?: LoadVaultOptions): Promise<VaultFile | null> {
  const onWarning = opts?.onWarning;
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ENOENT is the only "vault absent" signal; everything else (EACCES,
    // EIO, EISDIR, EPERM, ...) means the file likely exists but we can't
    // read it -- bubble that out so callers don't treat it as "no vault"
    // and overwrite real data.
    if (code === "ENOENT") return null;
    if (!onWarning) {
      log("warn", "Failed to read vault", { path, error: errorMessage(err), code });
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (!onWarning) {
      log("warn", "Vault file is not valid JSON", { path, error: errorMessage(err) });
    }
    throw new Error(`vault at ${path} is not valid JSON: ${errorMessage(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`vault at ${path} is corrupt: root must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  // An ARRAY `entries` is refused like a missing one, as the lenient reader
  // in secrets-cmd.ts already does: `[]` otherwise loaded as an empty vault,
  // and `["x"]` failed as "vault corrupt at entry 0", naming a key that is
  // not there.
  if (typeof obj.salt !== "string" || !obj.entries || typeof obj.entries !== "object" || Array.isArray(obj.entries)) {
    throw new Error(`vault at ${path} is corrupt: missing or invalid salt/entries`);
  }
  // The salt is a string (checked above), but a truncated / non-base64 salt
  // would derive the WRONG key and fail every decrypt with an opaque auth-tag
  // error far from here. Decode it and assert the byte length up front (mirrors
  // the per-entry validation below) so a corrupt salt surfaces a clear, named
  // error at load time.
  if (Buffer.from(obj.salt, "base64").length !== SALT_LEN) {
    throw new Error(`vault at ${path} is corrupt: salt (expected ${SALT_LEN} bytes)`);
  }
  // Reject a vault stamped with a schema NEWER than this build understands:
  // reading it under the old reader could silently drop or misinterpret a
  // field a future version added. Equal-or-older loads fine (forward reads
  // stay compatible); only a strictly-greater version is refused.
  // A PRESENT but non-numeric version is corrupt, never "assume current":
  // defaulting it let a hand edit of `"version": 2` to `"version": "2"` walk
  // straight past the newer-schema guard below and be read under this build's
  // rules -- the one thing that guard exists to prevent.
  if (obj.version !== undefined && typeof obj.version !== "number") {
    throw new Error(`vault at ${path} is corrupt: "version" must be a number`);
  }
  // Two-sided, like the trust store's check (trust.ts readTrustStore): 0, a
  // negative or a fraction names a schema that has never existed, so the file
  // is corrupt rather than old. Letting those through read `"version": 0`
  // under the legacy rules (an unbound decrypt allowed) on the strength of a
  // field that says it is not v1, and setSecret then wrote the bogus number
  // back.
  if (typeof obj.version === "number" && (!Number.isInteger(obj.version) || obj.version < 1)) {
    throw new Error(`vault at ${path} is corrupt: invalid "version" (${obj.version})`);
  }
  if (typeof obj.version === "number" && obj.version > SECRETS_SCHEMA_VERSION) {
    throw new Error(
      `vault at ${path} was written by a newer yaw-mcp (schema version ${obj.version} > ${SECRETS_SCHEMA_VERSION}); upgrade yaw-mcp to read it`,
    );
  }
  // The recorded KDF parameters decide how much memory scrypt allocates and
  // which key comes out, so a present-but-nonsense `kdf` is a corrupt vault,
  // not something to silently fall back from: falling back to the default
  // would derive the wrong key and report a wrong passphrase.
  const kdfProblem = obj.kdf === undefined ? null : invalidKdfParamsReason(obj.kdf);
  if (kdfProblem !== null) {
    throw new Error(`vault at ${path} is corrupt: invalid kdf parameters (${kdfProblem})`);
  }
  // Validate each entry's shape up front rather than deferring to decrypt
  // time -- a malformed entry (missing/non-string iv/ciphertext/authTag) is
  // a corrupt vault, and surfacing it here gives a clear, named error.
  const entries = obj.entries as Record<string, unknown>;
  for (const [name, entry] of Object.entries(entries)) {
    if (!isEncryptedEntry(entry)) {
      throw new VaultEntryCorruptError(name);
    }
  }
  if (typeof obj.version === "number" && obj.version >= KEYSLOT_SCHEMA_VERSION) {
    return loadV3Fields(obj, path, onWarning);
  }
  // A malformed `check` is deliberately NOT fatal the way a malformed entry
  // is: the marker is a verification convenience the next setSecret re-stamps
  // (ensureCheck; removeSecret carries the vault's marker as it found it, so
  // a `remove` in between just leaves it absent a little longer), never user
  // data, so throwing here would lock a user out of intact secrets over a
  // damaged token. But dropping it in total silence is the other extreme --
  // the vault quietly falls back to the legacy any-entry-decrypts path with
  // nothing anywhere saying why. Report it (to onWarning, or as a warn line),
  // then discard it.
  if (obj.check !== undefined && !isEncryptedEntry(obj.check)) {
    const message = "Vault verification token is malformed; ignoring it (the next `yaw-mcp secrets set` re-stamps it)";
    if (onWarning) onWarning({ kind: "check-malformed", path, message });
    else log("warn", message, { path });
  }
  const check = isEncryptedEntry(obj.check) ? obj.check : undefined;
  return {
    version: typeof obj.version === "number" ? obj.version : LEGACY_SCHEMA_VERSION,
    salt: obj.salt,
    ...(isValidKdfParams(obj.kdf) ? { kdf: obj.kdf } : {}),
    entries: obj.entries as Record<string, EncryptedEntry>,
    ...(check ? { check } : {}),
  };
}

/** The v3 half of loadVault, run after the shared checks (root shape, salt
 *  placeholder, version bounds, entry shapes). Validates vault_id, the
 *  passphrase slot (fully: a malformed one leaves nothing that can open the
 *  file, so the vault is corrupt) and the check marker's shape; a malformed
 *  RECOVERY slot is reported instead (VaultLoadWarning "recovery-malformed"),
 *  because the passphrase still opens everything -- and it is KEPT, in the
 *  raw parsed JSON, so a later ordinary write cannot destroy it. A keyslots
 *  role this build does not know is kept the same way (unknownKeyslots).
 *
 *  A well-formed top-level `kdf` on a v3 file is dropped rather than fatal: no
 *  writer puts one there and nothing reads it, so refusing the whole vault
 *  over it would lock a user out for nothing. (A malformed one has already
 *  been refused by loadVault's shared kdf check.)
 *
 *  A MISSING `check` loads (the hand-fix vaultCheckCorruptHint prints deletes
 *  it, and the next setSecret re-stamps it); a present-but-malformed one is
 *  corrupt. */
function loadV3Fields(
  obj: Record<string, unknown>,
  path: string,
  onWarning: ((warning: VaultLoadWarning) => void) | undefined,
): VaultFile {
  const corrupt = (what: string): Error => new Error(`vault at ${path} is corrupt: ${what}`);
  if (typeof obj.vault_id !== "string" || !isBase64OfLength(obj.vault_id, VAULT_ID_LEN)) {
    throw corrupt(`missing or invalid vault_id (expected ${VAULT_ID_LEN} bytes)`);
  }
  const keyslots = obj.keyslots;
  if (!keyslots || typeof keyslots !== "object" || Array.isArray(keyslots)) {
    throw corrupt("missing or invalid keyslots");
  }
  const slots = keyslots as Record<string, unknown>;
  const passphrase = parsePassphraseSlot(slots.passphrase, corrupt);
  if (obj.check !== undefined && !isEncryptedEntry(obj.check)) {
    throw corrupt(
      'the "check" marker is malformed -- delete the "check" key by hand and re-run; the next `yaw-mcp secrets set` re-stamps it',
    );
  }
  let recovery: RecoverySlot | undefined;
  let recoveryMalformed = false;
  let recoveryRaw: unknown;
  if (slots.recovery !== undefined) {
    recovery = parseRecoverySlot(slots.recovery) ?? undefined;
    if (!recovery) {
      // KEEP the unvalidated slot, do not drop it. The warning below tells
      // the user only `recovery new`, `recovery remove` or a rotate replaces
      // it -- and that is a promise this has to keep: an ordinary
      // `set`/`remove` spreads this object through saveVault, so leaving the
      // slot out of it would delete the user's last copy of a slot a future `recovery new` is meant to
      // supersede (and any key that might still repair it). Parsed-but-
      // unvalidated JSON, held in its own field so no reader ever mistakes
      // it for a RecoverySlot.
      recoveryMalformed = true;
      recoveryRaw = slots.recovery;
      const message =
        "Vault recovery slot is malformed; the recovery code cannot be used, but the slot is kept as-is until `yaw-mcp secrets recovery new` or `recovery remove` replaces it (`secrets rotate` drops it)";
      if (onWarning) onWarning({ kind: "recovery-malformed", path, message });
      else log("warn", message, { path });
    }
  }
  // Every other role, verbatim: unvalidated, never used to open anything,
  // only written back (see unknownKeyslots and the file-format note).
  let unknownKeyslots: Record<string, unknown> | undefined;
  for (const [role, slot] of Object.entries(slots)) {
    if (role === "passphrase" || role === "recovery") continue;
    unknownKeyslots ??= {};
    setJsonKey(unknownKeyslots, role, slot);
  }
  return {
    version: obj.version as number,
    vault_id: obj.vault_id,
    salt: obj.salt as string,
    keyslots: { passphrase, ...(recovery ? { recovery } : {}) },
    ...(recoveryMalformed ? { recoveryMalformed: true, recoveryMalformedRaw: recoveryRaw } : {}),
    ...(unknownKeyslots ? { unknownKeyslots } : {}),
    ...(isEncryptedEntry(obj.check) ? { check: obj.check } : {}),
    entries: obj.entries as Record<string, EncryptedEntry>,
  };
}

/** True iff `v` is a base64 string decoding to exactly `len` bytes. */
function isBase64OfLength(v: unknown, len: number): boolean {
  return typeof v === "string" && Buffer.from(v, "base64").length === len;
}

/** Validate a passphrase slot off disk, or throw `corrupt(...)` naming the
 *  field. Rebuilt from the known fields only. */
function parsePassphraseSlot(v: unknown, corrupt: (what: string) => Error): PassphraseSlot {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw corrupt("missing or invalid passphrase key slot");
  const s = v as Record<string, unknown>;
  if (!isBase64OfLength(s.salt, SALT_LEN)) throw corrupt(`passphrase key slot salt (expected ${SALT_LEN} bytes)`);
  const kdfProblem = invalidKdfParamsReason(s.kdf);
  if (kdfProblem !== null) throw corrupt(`passphrase key slot has invalid kdf parameters (${kdfProblem})`);
  if (!isEncryptedEntry(s.wrapped)) throw corrupt("passphrase key slot has a malformed wrapped key");
  if (!isBase64OfLength(s.digest, SLOT_DIGEST_LEN)) {
    throw corrupt(`passphrase key slot digest (expected ${SLOT_DIGEST_LEN} bytes)`);
  }
  const kdf = s.kdf as KdfParams;
  const w = s.wrapped;
  return {
    salt: s.salt as string,
    kdf: { N: kdf.N, r: kdf.r, p: kdf.p },
    wrapped: { iv: w.iv, ciphertext: w.ciphertext, authTag: w.authTag },
    digest: s.digest as string,
  };
}

/** ISO-8601 UTC date-time as Date.prototype.toISOString writes it (seconds
 *  required, fraction optional, `Z` only). */
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

/** Validate a recovery slot off disk; null when it is malformed. A NON-STRING
 *  `digest` makes the whole slot recovery-malformed: parseRecoverySlot returns
 *  null, so loadVault warns "recovery-malformed" and KEEPS the raw slot
 *  (recoveryMalformedRaw) instead of feeding it to the matcher -- the matcher
 *  never sees a digest it cannot handle. `digest` is copied through only when
 *  it is a string; `undefined` is allowed because a slot written before that
 *  stamp existed is well formed without one (see recoverySlotDigestMatches). */
function parseRecoverySlot(v: unknown): RecoverySlot | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const s = v as Record<string, unknown>;
  if (!isBase64OfLength(s.salt, SALT_LEN)) return null;
  if (s.kdf !== RECOVERY_SLOT_KDF) return null;
  if (typeof s.created !== "string" || !ISO_UTC_RE.test(s.created) || Number.isNaN(Date.parse(s.created))) return null;
  if (!isEncryptedEntry(s.wrapped)) return null;
  if (s.digest !== undefined && typeof s.digest !== "string") return null;
  const w = s.wrapped;
  return {
    salt: s.salt as string,
    kdf: RECOVERY_SLOT_KDF,
    created: s.created,
    wrapped: { iv: w.iv, ciphertext: w.ciphertext, authTag: w.authTag },
    ...(typeof s.digest === "string" ? { digest: s.digest } : {}),
  };
}

/** Structural guard for an EncryptedEntry on the wire (all three fields
 *  must be strings). Does NOT verify base64 validity or decryptability --
 *  that is decrypt's job. */
function isEncryptedEntry(v: unknown): v is EncryptedEntry {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return typeof e.iv === "string" && typeof e.ciphertext === "string" && typeof e.authTag === "string";
}

export async function saveVault(path: string, vault: VaultFile): Promise<void> {
  // atomicWriteFile mkdirs the target dir recursively before writing the temp
  // file, so the caller does NOT need to create the directory first -- and
  // MUST NOT. dirMode only applies to directories atomicWriteFile itself
  // creates (atomic-write.ts mkdirpWithMode), so an explicit mkdir here
  // would hand it a directory that already exists, make the 0o700 below a
  // no-op, and leave ~/.yaw-mcp born at the umask default (typically 0o755)
  // for the window before the chmod. Letting atomicWriteFile create it means
  // the dir is BORN 0o700 -- which is what secrets-audit.ts's "matching
  // saveVault" note describes.
  //
  // The file is likewise born 0o600, so the encrypted vault is never
  // group/other-readable in the window between rename and the chmod below
  // (ciphertext only, but consistent with the token/cookie files).
  // recoveryMalformed is loadVault's in-memory note, never part of the file.
  // recoveryMalformedRaw is the SLOT it describes: it is written, as
  // keyslots.recovery, because dropping it here is exactly how an ordinary
  // `set`/`remove` used to delete a malformed recovery slot from disk (see
  // loadV3Fields). Both notes come off, so a well-formed vault never grows
  // the fields and `saveVault never writes the in-memory note` holds either
  // way.
  const { recoveryMalformed: _inMemoryOnly, recoveryMalformedRaw: rawRecovery, unknownKeyslots, ...rest } = vault;
  // A raw slot with no keyslots to carry it means the ONLY surviving copy of
  // that slot is the one this call would drop: loadV3Fields sets the raw only
  // where keyslots.recovery failed validation, and loadVault refuses a v3
  // vault with no keyslots at all, so nothing on disk reaches here -- only a
  // hand-built vault can. Writing `rest` as-is would round-trip as a vault
  // with no recovery slot, i.e. silently reintroduce the deletion bug the
  // raw exists to prevent, so refuse loudly instead of losing the slot.
  if (rawRecovery !== undefined && rest.keyslots === undefined) {
    throw new Error(
      "vault carries recoveryMalformedRaw but no keyslots; refusing to save (it would drop the recovery slot)",
    );
  }
  // The same refusal for the unknown roles, for the same reason.
  if (unknownKeyslots !== undefined && rest.keyslots === undefined) {
    throw new Error("vault carries unknownKeyslots but no keyslots; refusing to save (it would drop those slots)");
  }
  // The raw rides out as keyslots.recovery ONLY where no valid slot already
  // sits. loadV3Fields sets the two exclusively, so a valid slot alongside
  // the raw means something repaired or replaced the slot in memory without
  // clearing the note -- the valid one is newer, and letting the stale raw
  // win here would silently undo that repair.
  const withRecovery =
    rawRecovery !== undefined && rest.keyslots && !rest.keyslots.recovery
      ? { ...rest, keyslots: { ...rest.keyslots, recovery: rawRecovery as RecoverySlot } }
      : rest;
  // The unknown roles go back after the known ones, and never over one: a
  // role this build writes is always its own.
  let onDisk: object = withRecovery;
  if (unknownKeyslots !== undefined && withRecovery.keyslots) {
    const keyslots: Record<string, unknown> = { ...withRecovery.keyslots };
    for (const [role, slot] of Object.entries(unknownKeyslots)) {
      if (!Object.hasOwn(keyslots, role)) setJsonKey(keyslots, role, slot);
    }
    onDisk = { ...withRecovery, keyslots };
  }
  await atomicWriteFile(path, `${JSON.stringify(onDisk, null, 2)}\n`, "utf8", 0o600, 0o700);
  if (process.platform !== "win32") {
    // Both chmods are best-effort belt-and-suspenders over the birth modes
    // above. The DIRECTORY one is not redundant: atomicWriteFile leaves a
    // PRE-EXISTING ~/.yaw-mcp alone (it will not tighten a directory the user
    // already had), so this is the only thing that narrows one created by an
    // earlier release or by a non-secret yaw-mcp file.
    try {
      await chmod(dirname(path), 0o700);
    } catch {
      // not critical
    }
    try {
      await chmod(path, 0o600);
    } catch {
      // not critical
    }
  }
}

// ---------------------------------------------------------------------
// Module-scoped passphrase cache.
//
// The derived key is held in memory for the lifetime of the yaw-mcp
// process so subsequent operations (set N+1, list, etc.) don't re-
// prompt. Cleared on `lock()`.
// ---------------------------------------------------------------------

let cachedKey: Buffer | null = null;
let cachedSalt: string | null = null;
/** Fingerprint of the passphrase that produced `cachedKey` (see
 *  passphraseFingerprint). Lets a cache hit prove the SUPPLIED passphrase
 *  is the one the cached key came from, without paying scrypt again. */
let cachedFingerprint: Buffer | null = null;
/** Bumped by every lock(). An unlock() records it before its scrypt and only
 *  fills the cache if it is unchanged afterwards, so a lock() issued while a
 *  derivation was in flight is not silently undone when that derivation
 *  resolves. */
let cacheGeneration = 0;

/** Random per-process HMAC key for the passphrase fingerprint. Never
 *  written to disk and regenerated on every process start, so a
 *  fingerprint means nothing to anyone who has only the vault FILE.
 *
 *  It is NOT harmless against someone who can read this process's memory:
 *  with the fingerprint AND this key, every passphrase guess costs one HMAC
 *  instead of one scrypt, and a recovered passphrase opens more than the
 *  cached key does -- a pre-rotate backup of the vault, say, which the
 *  current derived key cannot. That is a deliberate tradeoff: the fingerprint
 *  is what lets a cache hit verify the supplied passphrase without paying
 *  scrypt on every unlock. lock() zeroes the cached fingerprint with the key
 *  to keep the exposure to the time a key is cached anyway. */
const FINGERPRINT_HMAC_KEY = randomBytes(32);

/** Cheap, constant-time-comparable stand-in for "which passphrase
 *  produced the cached key". Salt-bound so the same passphrase against a
 *  different vault does not collide. */
function passphraseFingerprint(passphrase: string, salt: string): Buffer {
  return createHmac("sha256", FINGERPRINT_HMAC_KEY).update(salt).update(":").update(passphrase, "utf8").digest();
}

export function lock(): void {
  // Best-effort zeroize of the MODULE's copies only. Callers hold their own
  // copies (see unlock), so this cannot reach -- or corrupt -- a key a
  // caller is still using.
  cacheGeneration += 1;
  if (cachedKey) cachedKey.fill(0);
  if (cachedFingerprint) cachedFingerprint.fill(0);
  cachedKey = null;
  cachedSalt = null;
  cachedFingerprint = null;
}

/** Install a verified key in the module cache, zeroing whatever it replaces.
 *  The cache takes ownership of `key` and `fingerprint`. */
function setCache(key: Buffer, salt: string, fingerprint: Buffer): void {
  if (cachedKey && cachedKey !== key) cachedKey.fill(0);
  if (cachedFingerprint && cachedFingerprint !== fingerprint) cachedFingerprint.fill(0);
  cachedKey = key;
  cachedSalt = salt;
  cachedFingerprint = fingerprint;
}

/** One scrypt run shared by every concurrent caller asking for the same
 *  derivation. `waiters` counts the callers still to copy the result out;
 *  the last one removes the entry and zeroes the shared buffer. */
interface Derivation {
  promise: Promise<Buffer>;
  waiters: number;
}

/** In-flight derivations, keyed by salt, kdf parameters, the normalize flag
 *  and an HMAC of the passphrase form (never the passphrase itself). */
const inflightDerivations = new Map<string, Derivation>();

/** deriveKey, but concurrent calls for the same (passphrase form, salt, kdf
 *  params) share ONE scrypt run: N servers resolving `${secret:...}` at once
 *  on a cold cache used to pay N derivations. Each caller still gets its OWN
 *  copy of the key (see unlock), so one caller zeroing its key cannot touch
 *  another's. A rejected derivation is removed with its last waiter, so the
 *  next call retries instead of replaying the failure. */
async function sharedDeriveKey(
  passphrase: string,
  salt: string,
  params: Readonly<KdfParams>,
  normalize: boolean,
): Promise<Buffer> {
  const id = [
    salt,
    `${params.N}:${params.r}:${params.p}`,
    normalize ? "nfc" : "raw",
    createHmac("sha256", FINGERPRINT_HMAC_KEY).update(passphrase, "utf8").digest("base64"),
  ].join("|");
  let flight = inflightDerivations.get(id);
  if (!flight) {
    flight = { promise: deriveKey(passphrase, Buffer.from(salt, "base64"), params, normalize), waiters: 0 };
    inflightDerivations.set(id, flight);
  }
  const mine = flight;
  mine.waiters += 1;
  try {
    return copyKey(await mine.promise);
  } finally {
    mine.waiters -= 1;
    if (mine.waiters === 0) {
      if (inflightDerivations.get(id) === mine) inflightDerivations.delete(id);
      // Every waiter has taken its copy; wipe the shared one.
      mine.promise.then(
        (shared) => shared.fill(0),
        () => undefined,
      );
    }
  }
}

/** Keys unlock() derived to ESTABLISH a vault that verifies no passphrase
 *  (no check marker, no entries), mapped to the fresh salt and parameters
 *  they were derived under. setSecret reads this to write those, not the
 *  on-disk salt and kdf, into the vault it returns. Keyed on the key Buffer
 *  the caller holds, so it follows the key rather than one vault object.
 *
 *  EMBEDDER/TEST API, not a CLI write path: `secrets set` never hands
 *  setSecret such a vault -- it replaces it with createVaultV3 first -- so no
 *  shipped command reads this map. It stays because unlock() and setSecret are
 *  exported building blocks, and an embedder composing them on an empty v1/v2
 *  vault must get the fresh salt and kdf rather than the planted ones. */
const establishedKeys = new WeakMap<Buffer, { salt: string; kdf: KdfParams }>();

/** unlock() for a vault with nothing to verify a passphrase against.
 *
 *  Such a vault's salt and kdf are not worth trusting: nothing in the file
 *  was produced by the user's passphrase, so they are whatever wrote the
 *  file -- including someone who planted an empty vault recording N=2, which
 *  every later entry would then be encrypted under forever. So the key is
 *  derived under a FRESH salt and defaultKdf(), and setSecret writes those
 *  into the vault it returns (see establishedKeys). */
async function establishKey(passphrase: string): Promise<Buffer> {
  const generation = cacheGeneration;
  const kdf: KdfParams = { ...defaultKdf() };
  const saltBytes = generateSalt();
  const salt = saltBytes.toString("base64");
  const key = await deriveKey(passphrase, saltBytes, kdf);
  const out = copyKey(key);
  if (generation === cacheGeneration) setCache(key, salt, passphraseFingerprint(passphrase, salt));
  else key.fill(0);
  establishedKeys.set(out, { salt, kdf });
  return out;
}

/** Unlock `vault` with `passphrase`. A v3 vault goes to unlockV3 (the slot
 *  unwrap; returns a copy of the DEK; the cache is keyed on the slot's salt
 *  AND digest). What follows describes the v1/v2 path, whose rules unlockV3
 *  mirrors where they apply.
 *
 *  Derive the key for the given vault if not cached, else return the
 *  cached one. The cache is keyed on the salt, so a vault with a different
 *  salt (a rotated one) is a cache miss: its key is derived fresh and, once
 *  verified, replaces the cached one. No lock() is needed first: the
 *  replaced key is zero-filled as it is dropped. A lock() issued while the
 *  derivation is in flight wins -- the key is still returned to this caller,
 *  but not cached. Concurrent cold unlocks of the same vault and passphrase
 *  share one scrypt run (sharedDeriveKey).
 *
 *  Returns the caller's OWN copy of the key, never the cached Buffer
 *  itself. lock() zero-fills the cached one in place, and a caller that
 *  held that same object across a lock() went on encrypting under 32 zero
 *  bytes -- which encryptEntry accepts, since it only checks the length --
 *  and saved entries no passphrase could ever decrypt, with a green exit
 *  code. No shipped caller sequenced things that way, but the aliasing made
 *  it a one-line refactor away (a lock() added to a shutdown path, rotate's
 *  lock() hoisted above its save). The copy costs 32 bytes per unlock, and
 *  a caller may fill(0) it when done without disturbing the cache.
 *
 *  Verifies the passphrase BEFORE caching the key, so a wrong passphrase
 *  is rejected loudly instead of silently writing entries under a bad key:
 *    - vault.check present  -> decrypt it; authTag failure => wrong passphrase.
 *    - vault.check absent, but entries exist (legacy vault) -> any entry
 *      that decrypts proves the key; only when NONE does is it a wrong
 *      passphrase (see verifyKey).
 *    - neither (fresh/empty vault) -> nothing to verify against; accept,
 *      deriving under a fresh salt and defaultKdf() rather than the file's
 *      (establishKey). The next setSecret writes those and stamps vault.check
 *      (via ensureCheck), so the saved vault carries a token future unlocks
 *      verify against.
 *
 *  The cache short-circuit ALSO checks the passphrase: it is taken only
 *  when the supplied passphrase fingerprints to the one that produced the
 *  cached key. Otherwise we fall through to the full derive + verify path.
 *  Without that, a long-lived process (the hub resolving ${secret:...} at
 *  spawn time) would accept ANY passphrase once the first unlock had
 *  succeeded. */
export async function unlock(vault: VaultFile, passphrase: string): Promise<Buffer> {
  assertCoherentVault(vault);
  if (isV3Vault(vault)) return unlockV3(vault, passphrase);
  if (!vaultVerifiesPassphrases(vault)) return establishKey(passphrase);
  const fingerprint = passphraseFingerprint(passphrase, vault.salt);
  if (
    cachedKey &&
    cachedSalt === vault.salt &&
    cachedFingerprint &&
    cachedFingerprint.length === fingerprint.length &&
    timingSafeEqual(cachedFingerprint, fingerprint)
  ) {
    fingerprint.fill(0);
    return copyKey(cachedKey);
  }
  const generation = cacheGeneration;
  // The vault's OWN parameters, not this build's default: a vault written
  // under a different cost factor must keep opening. A vault that records
  // NONE falls back to LEGACY_KDF -- the pinned v1 constant -- rather than
  // the build default, because the default is free to move: reading a
  // kdf-less vault under a raised default derives a different key and
  // reports "wrong passphrase" for a correct one, which is precisely the
  // lockout recording the parameters was meant to prevent.
  const params = vault.kdf ?? LEGACY_KDF;
  logSlowKdf(params);
  let key: Buffer;
  try {
    key = await unlockDerivation(vault, passphrase, params);
  } catch (err) {
    fingerprint.fill(0);
    throw err;
  }
  if (generation !== cacheGeneration) {
    // lock() ran while scrypt was in flight: honour it. The caller asked for
    // a key and gets one, but nothing is left behind in the cache.
    fingerprint.fill(0);
    return key;
  }
  setCache(key, vault.salt, fingerprint);
  return copyKey(key);
}

/** Costlier-than-default parameters are legal (a future build may write
 *  them; isValidKdfParams bounds them) but they are also the one reason a
 *  correct passphrase takes seconds instead of ~100ms, and p in particular is
 *  pure CPU the memory bound never sees. Say so at debug, so a slow unlock has
 *  a diagnostic instead of looking like a hang. */
function logSlowKdf(params: Readonly<KdfParams>): void {
  if (!kdfExceedsDefault(params)) return;
  const d = defaultKdf();
  log("debug", "Vault KDF parameters exceed this build's default; key derivation will be slower", {
    N: params.N,
    r: params.r,
    p: params.p,
    defaultN: d.N,
    defaultR: d.r,
    defaultP: d.p,
  });
}

/** The cache identity of a v3 vault's passphrase slot: the vault_id, the
 *  slot's salt AND its recorded digest, so a slot rewritten in this process
 *  (a re-key, which always takes a fresh salt and vault_id; or an edit that
 *  kept the salt) is a cache miss even under the same passphrase, and so is
 *  a slot copied byte for byte into a file with another vault_id (a hit
 *  returns the DEK before the digest, the AAD-bound unwrap and the contents
 *  are checked). The "v3|" prefix keeps it disjoint from a v1/v2 cache entry,
 *  which is keyed on the bare base64 salt. */
function v3CacheId(vault: V3VaultFile): string {
  const slot = vault.keyslots.passphrase;
  return `v3|${vault.vault_id}|${slot.salt}|${slot.digest}`;
}

/** True iff the slot's recorded digest matches its identity and wrapped key. */
function slotDigestMatches(vaultId: string, slot: PassphraseSlot): boolean {
  const recorded = Buffer.from(slot.digest, "base64");
  const actual = Buffer.from(passphraseSlotDigest(vaultId, slot), "base64");
  return recorded.length === actual.length && timingSafeEqual(recorded, actual);
}

/** recovery's slotDigestMatches, with the backwards-compat rule the passphrase
 *  slot does NOT need: a slot written before this stamp existed carries no
 *  `digest`, and an absent stamp is not damage -- it is age. Such a slot is
 *  accepted (the unwrap is the only witness it has, exactly as it was before),
 *  so a MISSING digest on an existing vault can never read as a wrong code.
 *  A present-but-wrong one means a field the unwrap depends on -- `created`,
 *  salt, vault_id or the wrapped key -- was edited or bit-flipped, which the
 *  unwrap can only report as a failed GCM, i.e. as "wrong code". */
function recoverySlotDigestMatches(vaultId: string, slot: RecoverySlot): boolean {
  if (slot.digest === undefined) return true;
  const recorded = Buffer.from(slot.digest, "base64");
  const actual = Buffer.from(recoverySlotDigest(vaultId, slot), "base64");
  return recorded.length === actual.length && timingSafeEqual(recorded, actual);
}

/** unlock() for a v3 vault: verify the slot digest, derive the slot's KEK
 *  from the NFC passphrase (no legacy forms -- every v3 slot was written
 *  under NFC), unwrap the DEK, and check it against the contents. Caches and
 *  returns a copy of the DEK, with the same in-flight sharing, lock()
 *  generation and zeroing discipline as the v1/v2 path.
 *
 *  Verdicts:
 *    digest mismatch                          -> VAULT_SLOT_DAMAGED_ERROR
 *                                                (no unwrap attempted)
 *    GCM unwrap fails                         -> VAULT_WRONG_PASSPHRASE_ERROR
 *    unwrap ok, marker fails, an entry opens  -> VAULT_CHECK_CORRUPT_ERROR
 *    unwrap ok, marker fails, nothing opens   -> VAULT_SLOT_DAMAGED_ERROR */
async function unlockV3(vault: V3VaultFile, passphrase: string): Promise<Buffer> {
  const slot = vault.keyslots.passphrase;
  const cacheId = v3CacheId(vault);
  const fingerprint = passphraseFingerprint(passphrase, slot.salt);
  if (
    cachedKey &&
    cachedSalt === cacheId &&
    cachedFingerprint &&
    cachedFingerprint.length === fingerprint.length &&
    timingSafeEqual(cachedFingerprint, fingerprint)
  ) {
    fingerprint.fill(0);
    return copyKey(cachedKey);
  }
  if (!slotDigestMatches(vault.vault_id, slot)) {
    fingerprint.fill(0);
    throw new Error(VAULT_SLOT_DAMAGED_ERROR);
  }
  const generation = cacheGeneration;
  logSlowKdf(slot.kdf);
  let dek: Buffer;
  try {
    const kek = await sharedDeriveKey(passphrase, slot.salt, slot.kdf, true);
    try {
      dek = unwrapKey(slot.wrapped, kek, slotAad("passphrase", vault.vault_id, slot));
    } catch {
      throw new Error(VAULT_WRONG_PASSPHRASE_ERROR);
    } finally {
      kek.fill(0);
    }
    const verdict = verifyV3Contents(vault, dek);
    if (verdict !== "ok") {
      dek.fill(0);
      throw new Error(verdict === "marker-corrupt" ? VAULT_CHECK_CORRUPT_ERROR : VAULT_SLOT_DAMAGED_ERROR);
    }
  } catch (err) {
    fingerprint.fill(0);
    throw err;
  }
  if (generation !== cacheGeneration) {
    fingerprint.fill(0);
    return dek;
  }
  setCache(dek, cacheId, fingerprint);
  return copyKey(dek);
}

/** Does `dek` agree with `vault`'s contents?
 *    "ok"             -- the check marker verifies; or there is no marker (the
 *                        hand-fix state) and an entry decrypts or there are no
 *                        entries (the GCM unwrap already authenticated the key).
 *    "marker-corrupt" -- the marker fails but an entry decrypts, OR there is
 *                        nothing else to decrypt: with zero entries the marker
 *                        is the only witness, and the unwrap that got us here
 *                        already proved the key, so a failing marker says
 *                        the marker is damaged -- never that the key is wrong.
 *    "mismatch"       -- nothing decrypts: the slot holds some other key. */
function verifyV3Contents(vault: V3VaultFile, dek: Buffer): "ok" | "marker-corrupt" | "mismatch" {
  const entries = Object.entries(vault.entries);
  const someEntryDecrypts = (): boolean => anyEntryDecrypts(vault, dek);
  if (vault.check) {
    if (checkMarkerMatches(vault, dek)) return "ok";
    // On an EMPTY vault there is no entry to corroborate either way, so
    // "mismatch" would be an accusation the evidence cannot support: the
    // caller reached here through a successful authenticated unwrap of the
    // slot, which already proves the key. Report the marker itself as what
    // is broken, or a correct passphrase/recovery code is told the slot is
    // damaged and the marker is never named in the fix hint.
    if (entries.length === 0) return "marker-corrupt";
    return someEntryDecrypts() ? "marker-corrupt" : "mismatch";
  }
  if (entries.length === 0 || someEntryDecrypts()) return "ok";
  return "mismatch";
}

/** Derive and verify `vault`'s key from `passphrase`: the NFC form first,
 *  then -- only when that is reported as a WRONG passphrase -- the legacy
 *  forms a vault created before normalization may have been keyed on. Every
 *  derivation that is not returned is zero-filled before this returns or
 *  throws. */
async function unlockDerivation(vault: VaultFile, passphrase: string, params: Readonly<KdfParams>): Promise<Buffer> {
  const key = await sharedDeriveKey(passphrase, vault.salt, params, true);
  let primary: unknown;
  try {
    verifyKey(vault, key);
    return key;
  } catch (err) {
    key.fill(0);
    primary = err;
  }
  // A corrupt-marker verdict means an entry decrypted under the NFC key: the
  // passphrase is right, so no other form is worth a scrypt run. Only a
  // wrong-passphrase verdict is retried.
  if (errorMessage(primary) !== VAULT_WRONG_PASSPHRASE_ERROR) throw primary;
  // Legacy retry: a vault created before passphrases were NFC-normalized was
  // keyed on the exact bytes the user typed. If those differ from the
  // normalized form (a decomposed accent from a macOS keyboard), give the
  // un-normalized derivation a chance before condemning the passphrase --
  // otherwise normalization would lock those users out of their own vault.
  // The NFD form is tried too, for a vault created from a decomposing input
  // method that is now being opened with composed text (the raw bytes alone
  // only covers the opposite direction). NFC stays first.
  const nfc = normalizePassphrase(passphrase);
  const nfd = passphrase.normalize("NFD");
  const legacyForms: string[] = [];
  if (passphrase !== nfc) legacyForms.push(passphrase);
  if (nfd !== passphrase && nfd !== nfc) legacyForms.push(nfd);
  for (const form of legacyForms) {
    const retry = await sharedDeriveKey(form, vault.salt, params, false);
    try {
      verifyKey(vault, retry);
      return retry;
    } catch (err) {
      retry.fill(0);
      // This form decrypted an entry: the passphrase is right and the marker
      // is what is broken. Say THAT, not the primary "wrong passphrase".
      if (errorMessage(err) === VAULT_CHECK_CORRUPT_ERROR) throw err;
    }
  }
  throw primary;
}

/** May this vault still hold ciphertexts written WITHOUT the entry-name
 *  binding? True only for a pre-v2 file (FIRST_BOUND_SCHEMA_VERSION, never
 *  SECRETS_SCHEMA_VERSION -- that comparison handed v2 the fallback back the
 *  moment v3 shipped). A v2/v3 vault refusing the unbound form is what makes
 *  the binding a real control: otherwise an attacker could strip the AAD by
 *  swapping in blobs that were never bound. */
function allowsUnboundDecrypt(vault: VaultFile): boolean {
  return vault.version < FIRST_BOUND_SCHEMA_VERSION;
}

/** Decrypt `entry` with `aad` bound in, falling back to an UNBOUND decrypt on
 *  a v1 vault (whose ciphertexts predate the binding). Throws the bound
 *  failure when no fallback is allowed. */
function decryptBound(vault: VaultFile, entry: EncryptedEntry, key: Buffer, aad: string): string {
  try {
    return decryptEntry(entry, key, aad);
  } catch (err) {
    if (!allowsUnboundDecrypt(vault)) throw err;
    return decryptEntry(entry, key);
  }
}

/** True iff `entry` decrypts cleanly under `key` (bound to `aad`). Swallows
 *  the auth-tag failure -- callers here only need the boolean. */
function canDecrypt(vault: VaultFile, entry: EncryptedEntry, key: Buffer, aad: string): boolean {
  try {
    decryptBound(vault, entry, key, aad);
    return true;
  } catch {
    return false;
  }
}

/** True iff at least one of `vault`'s entries decrypts under `key`. */
function anyEntryDecrypts(vault: VaultFile, key: Buffer): boolean {
  return Object.entries(vault.entries).some(([name, e]) => canDecrypt(vault, e, key, vaultEntryAad(vault, name)));
}

/** Throw a clear error if `key` does not match the vault.
 *
 *  A single failed canary is NOT enough to conclude "wrong passphrase":
 *  the canary itself can be the damaged thing, and a structurally-valid
 *  but undecryptable blob survives loadVault (which only type-checks the
 *  three string fields). Condemning the passphrase on that one failure
 *  made every secrets command report "wrong passphrase for this vault"
 *  forever on a vault whose entries were all intact -- with nothing
 *  anywhere pointing at the real culprit.
 *
 *  So: a failure is only reported as a wrong passphrase when NOTHING in
 *  the vault decrypts under the key.
 *    - check present, check decrypts        -> ok.
 *    - check present, check fails, an entry decrypts
 *                                           -> the key is right and the
 *                                              MARKER is corrupt; say so
 *                                              (VAULT_CHECK_CORRUPT_ERROR).
 *    - check absent (legacy vault)          -> any entry that decrypts
 *                                              proves the key; only an
 *                                              all-fail is a wrong
 *                                              passphrase. (The FIRST
 *                                              entry alone is not
 *                                              authoritative -- it can be
 *                                              the corrupt one.)
 *    - nothing to check against (fresh/empty vault) -> accept.
 *
 *  The check marker is DECRYPTED AND COMPARED to VAULT_CHECK_PLAINTEXT, the
 *  same predicate rekeyVault and verifyV3Contents use. Accepting "it decrypted" alone is
 *  equivalent under GCM (the auth tag already proves the plaintext), but the
 *  two verifiers must not disagree: if the cipher were ever changed to a
 *  non-AEAD mode, the looser one would silently accept any key. */
function verifyKey(vault: VaultFile, key: Buffer): void {
  if (vault.check) {
    if (checkMarkerMatches(vault, key)) return;
    if (anyEntryDecrypts(vault, key)) throw new Error(VAULT_CHECK_CORRUPT_ERROR);
    throw new Error(VAULT_WRONG_PASSPHRASE_ERROR);
  }
  if (Object.keys(vault.entries).length === 0) return; // fresh/empty vault -- nothing to verify yet
  if (anyEntryDecrypts(vault, key)) return;
  throw new Error(VAULT_WRONG_PASSPHRASE_ERROR);
}

/** True iff the vault's check marker decrypts under `key` AND holds the
 *  expected constant. Shared by verifyKey, verifyV3Contents and rekeyVault. */
function checkMarkerMatches(vault: VaultFile, key: Buffer): boolean {
  if (!vault.check) return false;
  try {
    return decryptBound(vault, vault.check, key, vaultCheckAad(vault)) === VAULT_CHECK_PLAINTEXT;
  } catch {
    return false;
  }
}

/** Return a vault guaranteed to carry a verification token under `key`.
 *  Encrypts VAULT_CHECK_PLAINTEXT when vault.check is absent; otherwise
 *  returns the vault unchanged. Module-private: setSecret is its only
 *  caller. buildV3 stamps a fresh marker of its own (a new key needs one),
 *  and removeSecret stamps nothing
 *  -- it leaves the marker as it found it, so a check-less vault stays
 *  check-less across a `remove` until the next `set`. */
function ensureCheck(vault: VaultFile, key: Buffer): VaultFile {
  if (vault.check) return vault;
  return { ...vault, check: encryptEntry(VAULT_CHECK_PLAINTEXT, key, vaultCheckAad(vault)) };
}

/** True iff a key is currently cached in this process: false after lock(),
 *  after an unlock whose derivation raced a lock(), and after
 *  unlockWithRecoveryCode (which never caches). */
export function isUnlocked(): boolean {
  return cachedKey !== null;
}

/** The identity of the key that opens `vault`, or null when the vault has no
 *  settled key (nothing in it verifies a passphrase, so the next `set`
 *  establishes one). It is what a remembered unlock (vault-remember.ts) is
 *  bound to: the v3 form is unlock's own cache identity (vault_id, slot salt
 *  and slot digest), so every re-key -- rotate, recover, `recovery new`,
 *  `recovery remove`, reset -- changes it and a key remembered for the old
 *  vault is recognisably stale. v1/v2 are keyed by scrypt(passphrase, salt),
 *  so the salt names the key. Not secret: every part is plaintext in the
 *  vault file. */
export function vaultKeyId(vault: VaultFile): string | null {
  assertCoherentVault(vault);
  if (isV3Vault(vault)) return v3CacheId(vault);
  if (!vaultVerifiesPassphrases(vault)) return null;
  return `v2|${vault.salt}`;
}

/** Thrown by unlockWithKey when the supplied key does not open the vault. */
export const VAULT_KEY_MISMATCH_ERROR = "the supplied key does not open this vault";

/** Unlock `vault` with a raw KEY rather than a passphrase: the DEK on v3, the
 *  scrypt-derived key on v1/v2 -- what unlock() returned for this vault
 *  earlier and a remembered unlock handed back. The key is VERIFIED against
 *  the vault's contents exactly as unlock() verifies the key it derives; any
 *  verdict other than a clean match (a wrong key, a corrupt check marker, a
 *  vault with nothing to verify against) throws VAULT_KEY_MISMATCH_ERROR, so
 *  the caller falls back to asking for the passphrase, whose path words those
 *  cases properly. Returns the caller's OWN copy; never touches the module
 *  cache (there is no passphrase to fingerprint). */
export function unlockWithKey(vault: VaultFile, key: Buffer): Buffer {
  assertCoherentVault(vault);
  if (key.length !== DEK_LEN) throw new Error(VAULT_KEY_MISMATCH_ERROR);
  if (isV3Vault(vault)) {
    if (verifyV3Contents(vault, key) !== "ok") throw new Error(VAULT_KEY_MISMATCH_ERROR);
    return copyKey(key);
  }
  if (!vaultVerifiesPassphrases(vault)) throw new Error(VAULT_KEY_MISMATCH_ERROR);
  try {
    verifyKey(vault, key);
  } catch {
    throw new Error(VAULT_KEY_MISMATCH_ERROR);
  }
  return copyKey(key);
}

/** Does `vault` hold anything a passphrase can be checked AGAINST? A vault
 *  with no check marker and no entries has nothing for unlock() to verify, so
 *  it accepts every passphrase -- and "it unlocked" means nothing there. The
 *  callers that turn checkVaultPassphrase into a claim ("this passphrase is
 *  the vault's": doctor's line, `secrets reset`'s refusal) must skip the
 *  check on such a vault rather than report a match that was never tested. */
export function vaultVerifiesPassphrases(vault: VaultFile): boolean {
  // A v3 vault always does: its passphrase slot's GCM unwrap is the check.
  if (isV3Vault(vault)) return true;
  return vault.check !== undefined || Object.keys(vault.entries).length > 0;
}

/** The answers to "is `passphrase` this vault's passphrase?":
 *    "opens"          -- unlock() succeeds.
 *    "marker-corrupt" -- unlock() fails ONLY because the check marker is
 *                        damaged (VAULT_CHECK_CORRUPT_ERROR: an entry decrypts
 *                        under the key, the marker does not verify -- see
 *                        verifyKey). The passphrase is RIGHT, and nothing
 *                        opens until the marker is repaired
 *                        (vaultCheckCorruptHint); `rotate` refuses that vault
 *                        too -- its unlock() throws the same error before
 *                        rekeyVault runs.
 *    "slot-damaged"   -- v3 only: unlock() fails with VAULT_SLOT_DAMAGED_ERROR.
 *                        The passphrase slot cannot answer the question at
 *                        all, so this is NEITHER right nor wrong: a caller
 *                        must not treat it as "wrong" without saying so, and
 *                        should point at `secrets recover`.
 *    "wrong"          -- unlock() fails with VAULT_WRONG_PASSPHRASE_ERROR
 *                        (nothing decrypts), or the passphrase is empty.
 *  More than a boolean because the callers say different things in the
 *  middle cases: doctor must not print a green "unlocks" for a vault the
 *  broker refuses, and `secrets reset` must not send that user to `rotate`.
 *  There is no value for a failure that says nothing about the passphrase (a
 *  key-derivation error): checkVaultPassphrase throws that instead -- see
 *  there. */
export type VaultPassphraseVerdict = "opens" | "marker-corrupt" | "slot-damaged" | "wrong";

/** Which verdict `passphrase` gets for `vault`.
 *
 *  One spelling for the CLI: doctor's "does the configured passphrase open it"
 *  line and `secrets reset`'s refusal to move a vault this passphrase already
 *  opens ask the same question, and two hand copies of "unlock, but read the
 *  corrupt-marker error as a right passphrase" drift -- one would read it as
 *  wrong. upstream.ts's verifyVaultPassphrase (the in-session prompt's
 *  pre-flight) routes through here too, and folds a thrown check into false
 *  because it promises never to throw.
 *
 *  THROWS -- rather than answering "wrong" -- when unlock() fails for any
 *  reason other than its verdict errors: in practice a scrypt failure in
 *  deriveKey (the host cannot allocate the working set). That failure says
 *  nothing about the passphrase, and "wrong" would have doctor print "does
 *  NOT unlock" and `secrets reset` treat the vault as one to move aside.
 *  Thrown, it is "could not check": doctor reports the passphrase line as
 *  unverifiable, and `secrets reset` stops before touching the vault.
 *
 *  A successful unlock() leaves the derived key in the module cache, as any
 *  unlock does; a caller with no further use for it should lock(). Only
 *  meaningful on a vault vaultVerifiesPassphrases() is true for. */
export async function checkVaultPassphrase(vault: VaultFile, passphrase: string): Promise<VaultPassphraseVerdict> {
  if (passphrase.length === 0) return "wrong";
  try {
    (await unlock(vault, passphrase)).fill(0);
    return "opens";
  } catch (err) {
    const msg = errorMessage(err);
    if (msg === VAULT_CHECK_CORRUPT_ERROR) return "marker-corrupt";
    if (msg === VAULT_SLOT_DAMAGED_ERROR) return "slot-damaged";
    if (msg === VAULT_WRONG_PASSPHRASE_ERROR) return "wrong";
    throw err;
  }
}

/** The hand-fix for a corrupt check marker, worded once: the CLI's unlock
 *  error, doctor's passphrase line and `secrets reset`'s refusal all print
 *  it, and they must agree on what to delete. This module cannot name the
 *  file (unlock() never sees the path), so the caller passes it. Valid on v3
 *  too: loadVault accepts a v3 file without a marker, and vault_id binding
 *  keeps a foreign key from passing the any-entry-decrypts test. */
export function vaultCheckCorruptHint(path: string): string {
  return `Your entries are intact: delete the "check" key from ${path} by hand and re-run -- the next \`yaw-mcp secrets set\` re-stamps it.`;
}

// ---------------------------------------------------------------------
// v3 construction and re-keying.
// ---------------------------------------------------------------------

/** What createVaultV3 and rekeyVault return. `recoveryCode` is the display
 *  form ("YAWR-...") of the recovery code the new recovery slot was written
 *  for, present iff one was asked for. It is the ONLY copy: the caller shows
 *  it on the prompt stream and drops it -- never to stdout, a log, an audit
 *  record or a --json envelope. */
export interface V3BuildResult {
  vault: VaultFile;
  recoveryCode?: string;
}

export interface CreateVaultV3Options {
  /** Write a recovery slot and return its code. */
  recovery: boolean;
}

export interface RekeyOptions {
  /** Write a recovery slot (with a NEW code) on the re-keyed vault. False
   *  drops any slot the old vault had. */
  recovery: boolean;
  /** The command name the abort messages use ("rotate aborted: ...", "re-run
   *  rotate"). Defaults to "rotate". */
  operation?: string;
}

/** Build a v3 vault around `plaintext` (name -> value): a fresh DEK, a fresh
 *  vault_id, a passphrase slot under `passphrase` (NFC) and defaultKdf(), an
 *  optional recovery slot, a check marker and every entry. `previousSlotSalt`
 *  is the slot salt this build replaces, asserted different (it is random, so
 *  the assert only catches a broken generator -- but the cache identity and
 *  "an old passphrase never opens the new file" both lean on a fresh salt).
 *  Touches neither disk nor the module key cache; every key it derives or
 *  generates is zeroed before it returns. */
async function buildV3(
  plaintext: ReadonlyMap<string, string>,
  passphrase: string,
  recovery: boolean,
  previousSlotSalt: string | undefined,
): Promise<V3BuildResult> {
  const vaultId = generateVaultId();
  const slotSaltBytes = generateSalt();
  const slotSalt = slotSaltBytes.toString("base64");
  if (previousSlotSalt !== undefined && slotSalt === previousSlotSalt) {
    throw new Error("internal error: a re-key must use a fresh passphrase slot salt");
  }
  const kdf: KdfParams = { ...defaultKdf() };
  const dek = generateDek();
  let kek: Buffer | undefined;
  try {
    kek = await deriveKey(passphrase, slotSaltBytes, kdf);
    const wrapped = wrapKey(dek, kek, slotAad("passphrase", vaultId, { salt: slotSalt, kdf }));
    const keyslots: VaultKeyslots = {
      passphrase: {
        salt: slotSalt,
        kdf,
        wrapped,
        digest: passphraseSlotDigest(vaultId, { salt: slotSalt, kdf, wrapped }),
      },
    };
    let recoveryCode: string | undefined;
    if (recovery) {
      const issued = writeRecoverySlot(vaultId, dek);
      keyslots.recovery = issued.slot;
      recoveryCode = issued.code;
    }
    const v3: V3VaultFile = {
      version: KEYSLOT_SCHEMA_VERSION,
      vault_id: vaultId,
      // The inert placeholder (see the file-format note): random, so it says
      // nothing, and present, so builds >= 0.73.1 reach their version gate.
      salt: generateSalt().toString("base64"),
      keyslots,
      entries: {},
    };
    v3.check = encryptEntry(VAULT_CHECK_PLAINTEXT, dek, vaultCheckAad(v3));
    for (const [name, value] of plaintext) {
      // setJsonKey, never `entries[name] = ...`: a legally-named "__proto__"
      // secret (SECRET_NAME_RE allows it, and set/get/list/save/load all
      // preserve it) would assign through Object.prototype's inherited
      // setter, create NO own key, and silently vanish from the re-keyed
      // vault -- destroying it, since the caller then overwrites the file.
      setJsonKey(v3.entries, name, encryptEntry(value, dek, vaultEntryAad(v3, name)));
    }
    return recoveryCode === undefined ? { vault: v3 } : { vault: v3, recoveryCode };
  } finally {
    dek.fill(0);
    kek?.fill(0);
  }
}

/** A recovery slot wrapping `dek` under a freshly generated code. */
function writeRecoverySlot(vaultId: string, dek: Buffer): { slot: RecoverySlot; code: string } {
  const secret = generateRecoverySecret();
  const saltBytes = generateSalt();
  let kek: Buffer | undefined;
  try {
    kek = deriveRecoveryKek(secret, saltBytes);
    const salt = saltBytes.toString("base64");
    const created = new Date().toISOString();
    const wrapped = wrapKey(dek, kek, slotAad("recovery", vaultId, { salt, kdf: RECOVERY_SLOT_KDF, created }));
    const digest = recoverySlotDigest(vaultId, { salt, kdf: RECOVERY_SLOT_KDF, created, wrapped });
    return { slot: { salt, kdf: RECOVERY_SLOT_KDF, created, wrapped, digest }, code: formatRecoveryCode(secret) };
  } finally {
    secret.fill(0);
    kek?.fill(0);
  }
}

/** A fresh, EMPTY v3 vault under `passphrase`, with a recovery slot when
 *  `opts.recovery` -- what a first `secrets set` and `secrets reset` write.
 *  The passphrase is THE passphrase from birth: the slot verifies it, so the
 *  next command cannot silently establish a different one. Touches neither
 *  disk nor the module key cache. */
export async function createVaultV3(passphrase: string, opts: CreateVaultV3Options): Promise<V3BuildResult> {
  return buildV3(new Map(), passphrase, opts.recovery, undefined);
}

/**
 * The ONE re-key primitive: rotate, recover, `recovery new`, `recovery
 * remove` and the v1/v2 -> v3 migration all go through here. Decrypts every
 * entry under `currentKey` (the DEK on v3, the scrypt-derived key on v1/v2,
 * each with that schema's AAD rules), then builds a v3 vault with a FRESH DEK
 * and vault_id, a new passphrase slot under `newPassphrase` (NFC, defaultKdf(),
 * fresh salt) and, when `opts.recovery`, a new recovery slot and code. Nothing
 * re-wraps the old DEK, so the old passphrase, the old recovery code and any
 * backup of the old file open only the old file. Returns the new vault; it
 * does NOT touch disk or the module key cache.
 *
 * Crypto discipline -- decrypt-all-BEFORE-write:
 *   1. Verify `currentKey` against the `check` marker (if present). A failure
 *      means the key is wrong -- throw before any re-encryption so the
 *      caller never overwrites a good vault with a mis-keyed one.
 *   2. Decrypt EVERY entry into memory. If ANY entry fails to decrypt
 *      (corruption, key mismatch), throw immediately -- nothing is
 *      re-encrypted, so the on-disk vault the caller still holds is
 *      untouched and recoverable. On a vault with a marker the error names
 *      the entry as corrupt, since step 1 proved the key.
 *   3. Only after all plaintext is in hand: build the new vault.
 *
 * Re-keying replaces the ENCRYPTION, not the underlying token VALUES -- a
 * leaked token is still leaked; rotate the token at its source for that.
 *
 * The local `plaintext` map is best-effort cleared before return.
 */
export async function rekeyVault(
  vault: VaultFile,
  currentKey: Buffer,
  newPassphrase: string,
  opts: RekeyOptions,
): Promise<V3BuildResult> {
  assertCoherentVault(vault);
  const op = opts.operation ?? "rotate";
  // Step 1: verify the key against the check marker first, so a wrong key
  // aborts loudly before any entry decrypt.
  //
  // Defensive, not a CLI-reachable path: the CLI obtains `currentKey` from
  // unlock() or unlockWithRecoveryCode(), which have already verified it
  // against this same marker -- so from the CLI this throw cannot fire. It
  // stays because this is an exported building block: an embedder handing it
  // a key from anywhere else must get the loud abort, not a vault re-encrypted
  // from garbage plaintext (step 2 would fail on the first entry anyway, but
  // on a vault with NO entries it would not, and the marker would be
  // re-stamped under a key nobody holds).
  if (vault.check && !checkMarkerMatches(vault, currentKey)) {
    throw new Error(`${op} aborted: current passphrase is wrong (vault check failed to decrypt)`);
  }

  // Step 2: decrypt every entry into memory. Any failure aborts the whole
  // re-key -- the on-disk vault stays untouched.
  //
  // What the failure means depends on step 1. With a marker, step 1 has just
  // PROVED the key, so an entry that fails here is damaged (or was written
  // under another key), and blaming the passphrase would send a user who
  // typed it right to `secrets reset` -- which refuses, because it opens the
  // vault. Only a check-less vault leaves the key unproven here.
  const plaintext = new Map<string, string>();
  try {
    for (const [name, entry] of Object.entries(vault.entries)) {
      try {
        plaintext.set(name, decryptBound(vault, entry, currentKey, vaultEntryAad(vault, name)));
      } catch {
        if (vault.check) {
          // Worded per operation. `recover` holds the recovery code, not the
          // passphrase: "the passphrase is right" is not what was proven, and
          // `secrets remove` -- which asks for the passphrase the user is here
          // because they lost -- is advice they cannot follow. The by-hand
          // delete is the same fix VaultEntryCorruptError's hint gives.
          throw new VaultEntryUndecryptableError(
            name,
            op === "recover"
              ? `${op} aborted: entry "${name}" failed to decrypt, but the recovery code is right (the vault's check marker verifies under the key it unwraps) -- the entry is corrupt, or was written under a different key than the rest of the vault. \`yaw-mcp secrets remove\` needs the passphrase, so delete the "${name}" key from "entries" in the vault file by hand (keep a copy of the file first), re-run ${op}, and set it again afterwards.`
              : `${op} aborted: entry "${name}" failed to decrypt, but the passphrase is right (the vault's check marker verifies under it) -- the entry is corrupt, or was written under a different passphrase than the rest of the vault. Remove it (\`yaw-mcp secrets remove ${name}\`), set it again, and re-run ${op}.`,
          );
        }
        throw new Error(`${op} aborted: entry "${name}" failed to decrypt under the current passphrase`);
      }
    }
    // Step 3: all plaintext in hand. The derivation runs INSIDE the try: a
    // scrypt failure (the host cannot allocate the working set) must still
    // reach the finally that clears the plaintext map.
    return await buildV3(plaintext, newPassphrase, opts.recovery, vault.keyslots?.passphrase.salt);
  } finally {
    // Best-effort: drop references to plaintext. Strings can't be wiped in
    // V8, but clearing the map removes our held references promptly.
    plaintext.clear();
  }
}

/** Unwrap a v3 vault's DEK with a recovery code, for `secrets recover`.
 *
 *  `code` is the code as the user typed it (parsed here, so the format and
 *  typo errors of recovery-code.ts come through unchanged) or the 16-byte
 *  secret itself (the caller keeps ownership; it is copied, not zeroed).
 *  Returns the DEK in the caller's own allocation -- zero it when done. The
 *  DEK is NOT cached: recovery is a one-shot that the caller follows with
 *  rekeyVault, after which this DEK opens nothing current.
 *
 *  Throws:
 *    VAULT_NO_RECOVERY_ERROR            -- v1/v2, or no usable recovery slot.
 *    RECOVERY_CODE_FORMAT_ERROR / _TYPO_ERROR (recovery-code.ts)
 *    VAULT_RECOVERY_SLOT_DAMAGED_ERROR  -- the slot's recorded digest does not
 *                                          match its identity (a field the
 *                                          unwrap binds was edited or
 *                                          bit-flipped), so the code cannot be
 *                                          judged right or wrong; or the code
 *                                          unwrapped a key that opens nothing.
 *    RECOVERY_CODE_WRONG_VAULT_ERROR    -- the code does not unwrap the slot.
 *    VAULT_CHECK_CORRUPT_ERROR          -- unwrapped, marker fails, an entry
 *                                          opens (the usual hand-fix applies). */
export function unlockWithRecoveryCode(vault: VaultFile, code: string | Buffer): Buffer {
  if (!isV3Vault(vault) || !vault.keyslots.recovery) throw new Error(VAULT_NO_RECOVERY_ERROR);
  const slot = vault.keyslots.recovery;
  let secret: Buffer;
  if (typeof code === "string") {
    secret = parseRecoveryCode(code);
  } else {
    if (code.length !== RECOVERY_SECRET_LEN) throw new Error(`recovery secret must be ${RECOVERY_SECRET_LEN} bytes`);
    secret = copyKey(code);
  }
  // Before any KDF or unwrap: the digest covers every field the unwrap
  // binds (vault_id, salt, created, the wrapped blob), so a mismatch means
  // the SLOT is damaged and a bit-flipped `created` cannot be reported to
  // the holder of a CORRECT code as "this recovery code does not open this
  // vault" -- the unwrap would fail all the same and GCM alone cannot tell
  // the two apart. A slot with no digest (written before this stamp) is
  // accepted: absence is age, not damage (recoverySlotDigestMatches).
  if (!recoverySlotDigestMatches(vault.vault_id, slot)) {
    secret.fill(0);
    throw new Error(VAULT_RECOVERY_SLOT_DAMAGED_ERROR);
  }
  let kek: Buffer;
  try {
    kek = deriveRecoveryKek(secret, Buffer.from(slot.salt, "base64"));
  } finally {
    secret.fill(0);
  }
  let dek: Buffer;
  try {
    dek = unwrapKey(slot.wrapped, kek, slotAad("recovery", vault.vault_id, slot));
  } catch {
    throw new Error(RECOVERY_CODE_WRONG_VAULT_ERROR);
  } finally {
    kek.fill(0);
  }
  const verdict = verifyV3Contents(vault, dek);
  if (verdict !== "ok") {
    dek.fill(0);
    throw new Error(verdict === "marker-corrupt" ? VAULT_CHECK_CORRUPT_ERROR : VAULT_RECOVERY_SLOT_DAMAGED_ERROR);
  }
  return dek;
}

/** A vault's recovery-code state, for doctor and the CLI:
 *    "set"         -- a usable recovery slot; `created` is its ISO date-time.
 *    "none"        -- a v3 vault without one.
 *    "malformed"   -- v3, but loadVault could not validate the slot (kept
 *                     as recoveryMalformedRaw).
 *    "unsupported" -- a v1/v2 vault (rotate or `recovery new` upgrades it).
 *  `created` is null for every state but "set". */
export type RecoveryState = "set" | "none" | "malformed" | "unsupported";

export interface RecoveryStatus {
  state: RecoveryState;
  created: string | null;
}

export function recoveryStatus(vault: VaultFile): RecoveryStatus {
  if (!isV3Vault(vault)) return { state: "unsupported", created: null };
  const slot = vault.keyslots.recovery;
  if (slot) return { state: "set", created: slot.created };
  if (vault.recoveryMalformed) return { state: "malformed", created: null };
  return { state: "none", created: null };
}

// ---------------------------------------------------------------------
// Public ops -- pure functions over VaultFile + cached key. Callers
// orchestrate load -> unlock -> mutate -> save.
// ---------------------------------------------------------------------

export function listKeys(vault: VaultFile): string[] {
  return Object.keys(vault.entries).sort();
}

/** The ONE spelling of the character class a secret name is drawn from.
 *  SECRET_NAME_RE (anchored, for setSecret and the CLI parser) and
 *  SECRET_REF_RE (the capture group inside `${secret:...}`) are both built
 *  from it below. They used to be two regex literals kept in sync by hand --
 *  the same drift secrets-cmd.ts's name check was pulled back from re-spelling
 *  -- and a class that widened in one and not the other would let a name be
 *  STORED that no reference could ever address, or vice versa. */
const SECRET_NAME_CLASS = "[a-zA-Z0-9_.-]+";

/** Names a `${secret:NAME}` reference can actually address -- the same
 *  character class SECRET_REF_RE captures, anchored. A name outside this
 *  set (spaces, colons, braces) can be stored, but no bundles.json env
 *  value could ever reference it, so setSecret rejects it up front rather
 *  than leaving a permanently-unreachable entry in the vault. */
export const SECRET_NAME_RE = new RegExp(`^${SECRET_NAME_CLASS}$`);

export function setSecret(vault: VaultFile, key: Buffer, name: string, value: string): VaultFile {
  if (!name) throw new Error("secret name is required");
  if (!SECRET_NAME_RE.test(name)) {
    throw new Error(
      `invalid secret name "${name}" -- use letters, digits, "_", "." or "-" only; other characters can never be referenced as \${secret:NAME}`,
    );
  }
  assertCoherentVault(vault);
  // v3: `key` is the DEK. Nothing about the key slots changes -- they are
  // carried over byte for byte -- and there is no salt or kdf to stamp. The
  // ciphertext is bound to vault_id and `name`; ensureCheck re-stamps a
  // marker the hand-fix removed.
  if (isV3Vault(vault)) {
    return ensureCheck(
      { ...vault, entries: { ...vault.entries, [name]: encryptEntry(value, key, vaultEntryAad(vault, name)) } },
      key,
    );
  }
  // ensureCheck stamps vault.check on first save so future unlocks can
  // verify the passphrase before caching the derived key. The ciphertext is
  // bound to `name` (AAD) so it cannot be moved to another entry later.
  //
  // `kdf` is stamped on the same path, so a vault that recorded none stops
  // being kdf-less the first time it is written to. The value is LEGACY_KDF,
  // not the build default: the key this entry is being encrypted under came
  // from unlock(), which derived a kdf-less vault under LEGACY_KDF, so that
  // is what the file must record. (`entries` is a computed key in an object
  // literal, which defines an own property -- a "__proto__" secret survives
  // this path; see buildV3 for the one that needed setJsonKey.)
  //
  // The exception is a vault that verifies no passphrase (no marker, no
  // entries): unlock() did not trust its salt or kdf and derived `key` under
  // a fresh salt and defaultKdf() instead (establishKey), so THOSE are what
  // this write records. Otherwise a planted empty vault with a trivial cost
  // factor would fix that factor for every entry ever stored in it. A key
  // that did not come from establishKey (an embedder deriving its own)
  // keeps the vault's salt and kdf as before. Embedders and tests only: the
  // CLI builds a v3 vault in place of such a file before it calls this (see
  // establishedKeys), so from `secrets set` `established` is always undefined.
  const established = vaultVerifiesPassphrases(vault) ? undefined : establishedKeys.get(key);
  const keyed: Pick<VaultFile, "salt" | "kdf"> = established
    ? { salt: established.salt, kdf: { ...established.kdf } }
    : { salt: vault.salt, kdf: vault.kdf ?? { ...LEGACY_KDF } };
  return ensureCheck(
    {
      ...vault,
      ...keyed,
      entries: {
        ...vault.entries,
        [name]: encryptEntry(value, key, name),
      },
    },
    key,
  );
}

export function removeSecret(vault: VaultFile, name: string): VaultFile {
  // Object.hasOwn, not `in`: entries comes from JSON.parse and carries
  // Object.prototype, so `"toString" in entries` is true for every vault.
  if (!Object.hasOwn(vault.entries, name)) return vault;
  const { [name]: _removed, ...rest } = vault.entries;
  return { ...vault, entries: rest };
}

export function getSecret(vault: VaultFile, key: Buffer, name: string): string | null {
  // Own-property check first so an inherited member (`toString`,
  // `constructor`, ...) is reported as absent instead of being handed to
  // decryptEntry as a bogus entry.
  // loadVault refuses a vault whose entries are not all EncryptedEntry
  // objects, so an own property here is always one.
  if (!Object.hasOwn(vault.entries, name)) return null;
  return decryptBound(vault, vault.entries[name], key, vaultEntryAad(vault, name));
}

/** A fresh, EMPTY **v2** vault (scrypt-keyed, no key slots) with NO
 *  verification marker. Until setSecret stamps the marker (ensureCheck),
 *  unlock() has nothing to verify against and accepts ANY passphrase.
 *
 *  LEGACY: this build creates vaults with createVaultV3. newVault stays as
 *  the builder of the v2 layout every pre-v3 vault in the wild has -- the
 *  tests that pin v1/v2 behaviour, and the migration paths, start from it --
 *  and `secrets set` (secrets-cmd.ts) uses it as a typed stand-in when no
 *  vault exists yet (`loaded.vault ?? newVault()`), which createVaultV3
 *  replaces before it is read; whether that run creates a vault is decided
 *  from the load result, not from this. It is pinned to v2 explicitly rather
 *  than SECRETS_SCHEMA_VERSION, since a "v3" without key slots is a file
 *  loadVault refuses.
 *
 *  @deprecated for new vaults; use createVaultV3. */
export function newVault(): VaultFile {
  return {
    version: LAST_SCRYPT_SCHEMA_VERSION,
    salt: generateSalt().toString("base64"),
    // Recorded, never assumed: see KdfParams. A vault that carries its own
    // cost factor keeps opening after the default is raised.
    kdf: { ...defaultKdf() },
    entries: {},
  };
}

/** Matches a `${secret:NAME}` reference. Consumed by resolveSecretRefs,
 *  collectSecretRefNames and malformedSecretRefSpans below; exported for the
 *  tests that pin its shape. Production code that only needs the NAMES
 *  referenced in an env map (meta-tools.ts, upstream.ts, doctor-cmd.ts) goes
 *  through collectSecretRefNames rather than importing this. A caller that
 *  needs the anchored whole-value form builds it from `.source`
 *  (local-set-cmd.ts's WHOLE_SECRET_REF_RE). Nothing should re-declare a
 *  local copy: copies of one regex drift.
 *  Global flag => this object carries mutable lastIndex state that every
 *  importer shares. String.matchAll does NOT rescue that: its internal clone
 *  is SEEDED FROM this regex's lastIndex (matchAll only spares the original
 *  from being advanced), so an offset left behind by any `.exec`/`.test`
 *  elsewhere makes the next scan silently skip the head of the string.
 *  Scan with a fresh instance instead --
 *  `new RegExp(SECRET_REF_RE.source, SECRET_REF_RE.flags)` -- which is what
 *  collectSecretRefNames below does; name-only callers should go through that
 *  helper rather than re-deriving the rule. `String.replace` is the one safe
 *  sharer: on a global regex it zeroes lastIndex before matching and again
 *  after, which is why resolveSecretRefs below can pass this object directly.
 *  Built from SECRET_NAME_CLASS (see SECRET_NAME_RE) rather than spelled as
 *  a literal, so the two can no longer drift apart. */
export const SECRET_REF_RE = new RegExp(`\\$\\{secret:(${SECRET_NAME_CLASS})\\}`, "g");

/**
 * Scan an env map for `${secret:NAME}` references and substitute the
 * decrypted vault value for each match. Returns the resolved env.
 *
 * Behavior on misses:
 *   - The referenced secret doesn't exist in the vault: leave the
 *     literal `${secret:NAME}` in place and report the name in `missing`.
 *     NOTE: the leave-literal only matters to NON-SPAWN callers. The prod
 *     spawn caller (upstream.ts resolveServerEnv) fail-CLOSES on ANY miss --
 *     it throws on a non-empty `missing` and the child never spawns, so a
 *     literal never reaches a child env. The older "leave it so the child
 *     surfaces its own error" rationale is therefore stale for the spawn
 *     path; resolution there is all-or-nothing. The literal (vs an empty
 *     string) only stays observable to callers that consult `missing`
 *     WITHOUT refusing -- e.g. a values-free scan -- where a literal is the
 *     safer, non-lossy default.
 *   - The entry exists but does not decrypt (decryptBound throws: a
 *     ciphertext that fails authentication under this key, or one bound to
 *     a different name): treated exactly like an absent name -- the literal
 *     stays and the name goes in `missing`. `missing` therefore means
 *     "could not be resolved", not strictly "not in the vault"; the spawn
 *     caller's error says "missing or undecryptable", and its audit event
 *     for either case is "missing".
 *   - The vault entry decrypts cleanly: replace the entire env value
 *     with the secret. Inline composition (e.g. `Bearer ${secret:GH}`)
 *     also works -- the regex replaces just the reference span.
 *   - The value carries a `${secret:` that SECRET_REF_RE cannot parse (a
 *     space in the name, a missing `}`, an empty name): the literal stays
 *     in place and the MALFORMED SPAN is reported in `malformed`, so the
 *     spawn caller refuses exactly as it would for an absent name.
 *     hasSecretRefs gates on the `${secret:` substring, so such a value
 *     passes the gate, demands a passphrase, unlocks the vault -- and used
 *     to come out of `replace` untouched with `missing` EMPTY, because the
 *     strict regex simply never matched it. The child was then spawned
 *     with the literal `${secret:gh token}` as its token, and no "missing"
 *     audit event was written either (collectSecretRefNames found no
 *     name). A one-character typo silently broke the fail-closed promise;
 *     a value that passes the gate must now either resolve or be reported.
 *     `malformed` is its OWN list, never folded into `missing`: `missing`
 *     holds secret NAMES and every consumer treats it that way (the audit
 *     trail records each entry as a names-only `secret` field, the refusal
 *     joins it into an error), whereas a malformed span is an arbitrary
 *     slice of an env VALUE -- an unterminated `${secret:DB_PASS@db.host/`
 *     runs to the end of the value and can carry a URL, a password, a
 *     newline. So the span is never returned raw: see MalformedSecretRef
 *     for the two bounded forms it is reduced to.
 */
export function resolveSecretRefs(
  env: Record<string, string>,
  vault: VaultFile,
  key: Buffer,
): {
  resolved: Record<string, string>;
  missing: string[];
  malformed: MalformedSecretRef[];
  /** The decrypted values themselves, keyed by SECRET NAME.
   *
   *  Returned so a caller can redact the bare token as well as the string it
   *  was composed into. `resolved` holds `Bearer <token>` for the documented
   *  `"Authorization": "Bearer ${secret:linear}"` shape, so an upstream that
   *  echoes only the token back -- an `{"error":"invalid_api_key","key":"..."}`
   *  body -- matched nothing, the redactor being exact-substring. Same values,
   *  indexed the other way. */
  values: Record<string, string>;
} {
  const missing: string[] = [];
  const malformed: MalformedSecretRef[] = [];
  const decrypted = new Map<string, string>();
  const resolved: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    // setJsonKey, not `resolved[k] = ...`: `k` comes out of a parsed
    // bundles.json, and an env key literally named "__proto__" would go
    // through Object.prototype's setter and vanish from the child's env.
    if (typeof v !== "string" || !v.includes(SECRET_REF_OPENER)) {
      setJsonKey(resolved, k, v);
      continue;
    }
    const replaced = v.replace(SECRET_REF_RE, (full, name: string) => {
      if (decrypted.has(name)) return decrypted.get(name) as string;
      // Own-property lookup: SECRET_REF_RE happily captures `toString`,
      // which `entries[name]` would otherwise resolve off Object.prototype.
      const entry = Object.hasOwn(vault.entries, name) ? vault.entries[name] : undefined;
      if (!entry) {
        if (!missing.includes(name)) missing.push(name);
        return full; // leave literal; reported via `missing` (see doc above)
      }
      try {
        const value = decryptBound(vault, entry, key, vaultEntryAad(vault, name));
        decrypted.set(name, value);
        return value;
      } catch {
        if (!missing.includes(name)) missing.push(name);
        return full;
      }
    });
    setJsonKey(resolved, k, replaced);
    // Scanned on the ORIGINAL value, not the resolved one: a decrypted
    // secret could itself contain "${secret:" and must not be mistaken for
    // an unparsed reference. Deduped on the bounded `display` form, which is
    // what every consumer reports.
    for (const span of malformedSecretRefSpans(v)) {
      const ref = describeMalformedSecretRef(span);
      if (!malformed.some((m) => m.display === ref.display)) malformed.push(ref);
    }
  }
  return { resolved, missing, malformed, values: Object.fromEntries(decrypted) };
}

/** The substring hasSecretRefs gates on, and every malformed reference
 *  still starts with. */
const SECRET_REF_OPENER = "${secret:";

/** Prefix on every reported malformed reference, so a reader (or a grep over
 *  the audit log) can tell "this ref failed to PARSE" from "this NAME is not
 *  in the vault" without inspecting the rest of the string. */
export const MALFORMED_REF_MARKER = "<malformed ref>";

/** A `${secret:...}` span SECRET_REF_RE could not parse, reduced to the two
 *  bounded forms the callers need. The raw span is deliberately NOT a field:
 *  it is a slice of an env VALUE, not a name, and can carry whatever followed
 *  the opener -- a URL, a password, a newline. */
export interface MalformedSecretRef {
  /** For an error message or a diagnostic: MALFORMED_REF_MARKER, then the
   *  opener, the name-shaped prefix of the span (at most
   *  MALFORMED_REF_NAME_CHARS code points) and the ONE character after it --
   *  the typo itself -- with control characters stripped and a `...`
   *  appended whenever anything followed that character. Quotes the typo so
   *  the user can find it in their config, and never more: past that point
   *  is env-value text that may be a credential. Never more than
   *  MALFORMED_REF_MAX_CHARS of span text (the `...` not counted). */
  display: string;
  /** For the audit trail, whose `secret` field is a names-only contract:
   *  MALFORMED_REF_MARKER plus the longest prefix of the span's body that IS
   *  legal name text (SECRET_NAME_CLASS), and nothing past it. For
   *  `${secret:gh token}` that is `<malformed ref> gh`; for
   *  `${secret:DB_PASS@db.internal/prod` it is `<malformed ref> DB_PASS`
   *  -- the host never reaches the log. Just the marker when no prefix
   *  parses (`${secret:}`). */
  auditName: string;
}

/** Leading run of legal name characters, for MalformedSecretRef.auditName.
 *  Anchored and non-global, so it carries no lastIndex state. */
const SECRET_NAME_PREFIX_RE = new RegExp(`^${SECRET_NAME_CLASS}`);

/** How much of the name-shaped prefix of a malformed span the audit name and
 *  the display keep. The realistic typo this feature exists for is a VALUE
 *  pasted where a name belongs (`${secret:ghp_...` with the brace dropped):
 *  every character of a classic token is in the name class, so an unbounded
 *  prefix put the whole token into the names-only audit log. Sixteen chars
 *  is enough to recognise which reference is meant and too few to be the
 *  credential. */
const MALFORMED_REF_NAME_CHARS = 16;

/** Upper bound, in UTF-16 units (what `.length` counts), on how much of a
 *  malformed span `display` can quote. An unterminated reference runs to the
 *  end of the env value, which is unbounded; describeMalformedSecretRef cuts
 *  it to the opener, at most MALFORMED_REF_NAME_CHARS of name (ASCII, one
 *  unit each) and ONE further code point (up to two units). DERIVED from
 *  those, so it is the figure the cut really produces rather than a looser
 *  number beside it; nothing slices to it. Production code does not read it:
 *  it is exported for the tests that pin the bound (secrets-vault.test.ts,
 *  meta-tools.test.ts). */
export const MALFORMED_REF_MAX_CHARS = SECRET_REF_OPENER.length + MALFORMED_REF_NAME_CHARS + 2;

function describeMalformedSecretRef(span: string): MalformedSecretRef {
  // Control characters dropped rather than escaped: this string is headed
  // for a terminal, a log line and an MCP error payload, and a raw ESC or
  // newline in any of them can forge a line or a cursor move. C0, DEL and C1
  // by code range, plus Unicode format controls (bidi overrides and isolates,
  // zero-width joiners, BOM) by property -- a right-to-left override in the
  // quoted typo would otherwise redraw the rest of the doctor line.
  let printable = "";
  for (const ch of span) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || /\p{Cf}/u.test(ch)) continue;
    printable += ch;
  }
  const body = span.startsWith(SECRET_REF_OPENER) ? span.slice(SECRET_REF_OPENER.length) : "";
  const namePrefix = (SECRET_NAME_PREFIX_RE.exec(body)?.[0] ?? "").slice(0, MALFORMED_REF_NAME_CHARS);
  // Display shows the opener, the bounded name prefix and the first
  // character AFTER it -- the typo itself (`${secret:gh token`, `${secret:DB`
  // with no brace) -- and nothing further: past that point is env-value text
  // that may be a credential. The cut is on code points so it can never end
  // on half of a surrogate pair.
  const printableBody = printable.startsWith(SECRET_REF_OPENER) ? printable.slice(SECRET_REF_OPENER.length) : "";
  const shown = Array.from(printableBody)
    .slice(0, namePrefix.length + 1)
    .join("");
  const truncated = Array.from(printableBody).length > namePrefix.length + 1;
  const clipped = `${SECRET_REF_OPENER}${shown}${truncated ? "..." : ""}`;
  return {
    display: `${MALFORMED_REF_MARKER} ${clipped}`,
    auditName: namePrefix.length > 0 ? `${MALFORMED_REF_MARKER} ${namePrefix}` : MALFORMED_REF_MARKER,
  };
}

/** Every `${secret:` in `value` that is NOT the start of a well-formed
 *  SECRET_REF_RE match, returned as the literal span the user wrote -- from
 *  the opener through the next `}`, or to the end of the value when there is
 *  none. Module-private on purpose: the raw span is unbounded env-value text
 *  (see MalformedSecretRef), so every exported surface goes through
 *  describeMalformedSecretRef first. Fresh RegExp for the same reason
 *  collectSecretRefNames uses one. */
function malformedSecretRefSpans(value: string): string[] {
  const wellFormedAt = new Set<number>();
  const re = new RegExp(SECRET_REF_RE.source, SECRET_REF_RE.flags);
  for (;;) {
    const m = re.exec(value);
    if (!m) break;
    wellFormedAt.add(m.index);
  }
  const spans: string[] = [];
  let at = value.indexOf(SECRET_REF_OPENER);
  while (at !== -1) {
    if (!wellFormedAt.has(at)) {
      const close = value.indexOf("}", at);
      spans.push(close === -1 ? value.slice(at) : value.slice(at, close + 1));
    }
    at = value.indexOf(SECRET_REF_OPENER, at + SECRET_REF_OPENER.length);
  }
  return spans;
}

/** Distinct malformed `${secret:...}` references across an env map, in their
 *  bounded `display` form (see MalformedSecretRef) -- the values-free
 *  companion to collectSecretRefNames, for the diagnostics that report on
 *  refs without a passphrase: meta-tools.ts's `mcp_connect_secrets` report
 *  (its `malformed` column) and doctor's vault section. Those scan with the
 *  strict regex, so a reference a typo has put outside it is invisible to
 *  them while resolveSecretRefs refuses the spawn over it; this is how they
 *  can name it. */
export function collectMalformedSecretRefs(env: Record<string, string> | undefined): string[] {
  const displays: string[] = [];
  if (!env) return displays;
  for (const v of Object.values(env)) {
    if (typeof v !== "string") continue;
    for (const span of malformedSecretRefSpans(v)) {
      const { display } = describeMalformedSecretRef(span);
      if (!displays.includes(display)) displays.push(display);
    }
  }
  return displays;
}

/** Distinct `${secret:NAME}` names referenced across an env map -- the
 *  values-free half of resolveSecretRefs, and the one scanner every name-only
 *  caller shares: upstream.ts's spawn-time audit, meta-tools.ts's
 *  `mcp_connect_secrets` report and doctor's vault section each carried a
 *  byte-equivalent copy of this loop, agreeing only by luck and each having to
 *  re-derive the fresh-instance rule below.
 *
 *  A fresh RegExp per call rather than the shared SECRET_REF_RE: that object
 *  carries /g, so it holds mutable lastIndex state that every importer shares,
 *  and matchAll SEEDS its internal clone from it -- an offset left behind by an
 *  `.exec`/`.test` elsewhere would make the scan silently skip leading matches,
 *  dropping a referenced secret from the caller's report. Non-string values are
 *  skipped rather than coerced; only a string env value can carry a ref. */
export function collectSecretRefNames(env: Record<string, string> | undefined): Set<string> {
  const names = new Set<string>();
  if (!env) return names;
  const re = new RegExp(SECRET_REF_RE.source, SECRET_REF_RE.flags);
  for (const v of Object.values(env)) {
    if (typeof v !== "string") continue;
    for (const m of v.matchAll(re)) if (m[1]) names.add(m[1]);
  }
  return names;
}

/** True iff any env value carries the `${secret:` opener. Deliberately
 *  LOOSER than SECRET_REF_RE: a reference a typo has put outside the strict
 *  shape must still trip the gate, because the gate is what routes the value
 *  to resolveSecretRefs -- which then reports what it cannot parse in
 *  `malformed` (see MalformedSecretRef) so the spawn fails closed. A gate
 *  built on the strict regex would wave the malformed literal straight
 *  through to the child instead. */
export function hasSecretRefs(env: Record<string, string> | undefined): boolean {
  if (!env) return false;
  for (const v of Object.values(env)) {
    if (typeof v === "string" && v.includes(SECRET_REF_OPENER)) return true;
  }
  return false;
}
