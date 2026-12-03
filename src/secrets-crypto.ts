// Passphrase-derived encryption for the Yaw MCP secret vault.
//
// Threat model: protect the on-disk vault file at ~/.yaw-mcp/secrets.json
// against offline brute-force when the file is exfiltrated (e.g. backup
// leak, stolen laptop). Per-process passphrase cache in memory means a
// running yaw-mcp can decrypt without re-prompting, but cold-start
// requires the passphrase.
//
// Algorithms:
//   - Key derivation:    scrypt (N=2^15, r=8, p=1) -- Node built-in,
//                        memory-hard, sufficient for a passphrase of
//                        reasonable entropy. The parameters are RECORDED
//                        IN THE VAULT FILE (see KdfParams below), so a
//                        future cost bump can raise the default while
//                        every existing vault keeps opening under the
//                        parameters it was written with.
//   - Authenticated enc: AES-256-GCM with a per-entry random 12-byte IV.
//                        AuthTag prevents tampering; tampered ciphertexts
//                        fail decrypt before any plaintext is exposed.
//                        The entry NAME is bound in as additional
//                        authenticated data (AAD) -- see encryptEntry.
//
// Per-entry encryption (not one envelope around the whole vault) means:
//   1. Adding/rotating a single secret changes only that entry's ciphertext;
//      every other entry is byte-identical between saves (the file itself is
//      always rewritten whole, atomically, by saveVault).
//   2. A corrupt or tampered entry fails to decrypt on its own; the other
//      entries stay readable instead of the whole vault going opaque.
//
// The salt is stored AT THE VAULT LEVEL, not per-entry. All entries
// share the same scrypt-derived key, so the key is derived once per
// passphrase prompt, not once per entry.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt as scryptCb } from "node:crypto";

/** Length in bytes of the derived key. AES-256-GCM needs 32. */
export const KEY_LEN = 32;

/** AES-GCM standard IV size; do NOT change without revisiting NIST guidance. */
export const IV_LEN = 12;

/** Salt size in bytes. 16 is the conventional minimum. */
export const SALT_LEN = 16;

/** scrypt cost parameters. Higher N = slower derivation = better brute-force
 *  resistance, but every CLI command that touches the vault waits for
 *  derivation. 2^15 is a reasonable middle ground (~100ms on commodity
 *  hardware in 2026).
 *
 *  These are PERSISTED next to the salt (secrets-vault.ts VaultFile.kdf)
 *  rather than being a compile-time constant the reader assumes. Without
 *  that, raising the cost factor later needs a schema bump plus a forced
 *  rotate of every vault in the wild, because an existing vault would
 *  silently derive a different key and report "wrong passphrase". */
export interface KdfParams {
  /** scrypt cost factor. Power of two. */
  N: number;
  /** Block size. */
  r: number;
  /** Parallelization. */
  p: number;
}

/** What a vault created by THIS build is written with. Free to move upward as
 *  hardware gets faster (by editing this literal): every vault created or
 *  rotated from now on records the parameters it was written under, and a
 *  vault that records NONE is read under LEGACY_KDF below -- never under this.
 *
 *  Frozen, like LEGACY_KDF, so no importer can move the cost factor at run
 *  time. Code that WRITES a vault reads the default through defaultKdf(), not
 *  this constant, so a test can stand in for a future bump with
 *  setDefaultKdfForTesting instead of mutating a shared export. */
export const DEFAULT_KDF: Readonly<KdfParams> = Object.freeze({ N: 1 << 15, r: 8, p: 1 });

/** Test-only override of the build default; null in production. */
let defaultKdfOverride: Readonly<KdfParams> | null = null;

/** The parameters a vault created or rotated NOW is written with:
 *  DEFAULT_KDF, unless a test has overridden it. */
export function defaultKdf(): Readonly<KdfParams> {
  return defaultKdfOverride ?? DEFAULT_KDF;
}

/** TEST HOOK. Stand in for a future cost bump without mutating DEFAULT_KDF;
 *  pass null to restore it. Production code never calls this. */
export function setDefaultKdfForTesting(params: KdfParams | null): void {
  defaultKdfOverride = params === null ? null : Object.freeze({ ...params });
}

/** The parameters every KDF-LESS vault was derived under -- schema v1, written
 *  before `kdf` was recorded in the file, when the cost factor was a
 *  compile-time constant with exactly these values.
 *
 *  This is a HISTORICAL FACT, not a policy knob: THESE VALUES MUST NEVER
 *  CHANGE. unlock() reads a vault with no `kdf` under them, so editing them
 *  re-keys every such vault still in the wild and reports "wrong passphrase
 *  for this vault" for a passphrase that is perfectly correct -- the exact
 *  lockout the recorded-KDF design exists to prevent. Raise DEFAULT_KDF
 *  instead; that only affects vaults written from now on. Frozen so a stray
 *  mutation cannot do it either. */
export const LEGACY_KDF: Readonly<KdfParams> = Object.freeze({ N: 1 << 15, r: 8, p: 1 });

/** Per-field bounds accepted for vault-supplied KDF parameters. These alone
 *  do NOT imply the memory ceiling: scrypt allocates roughly 128 * N * r
 *  bytes, and MAX_KDF_N * MAX_KDF_R multiplies out to 1 GiB -- four times the
 *  documented cap. MAX_KDF_MEMORY_BYTES below is what actually enforces it;
 *  these keep any single field from being absurd.
 *
 *  MAX_KDF_P is the CPU bound the memory product never sees: p runs that
 *  many independent mixes of the same N*r working set, so a vault recording
 *  p=16 unlocks ~16x slower than the default at the same memory. 16 is the
 *  ceiling (a hostile file cannot ask for p=1000 and pin a core for minutes
 *  per unlock); kdfExceedsDefault below is what gets a slow-but-legal vault a
 *  diagnostic. */
const MAX_KDF_N = 1 << 18;
const MAX_KDF_R = 32;
const MAX_KDF_P = 16;

/** The real memory bound, checked against the PRODUCT. An unbounded working
 *  set read out of a file is a memory bomb, and bounding N and r separately
 *  is not the same thing as bounding what they cost together. 256MB is
 *  exactly the worst case the per-field caps were written for (N=2^18 at the
 *  default r=8), so this pins the number the comment always claimed while
 *  still leaving 8x headroom above DEFAULT_KDF for a future cost bump. */
const MAX_KDF_MEMORY_BYTES = 256 * 1024 * 1024;

/** scrypt's approximate working set for a given N and r. */
function kdfMemoryBytes(N: number, r: number): number {
  return 128 * N * r;
}

/** Why `v` is not an acceptable KdfParams -- naming the field and the bound
 *  it broke -- or null when it is. Rejects non-integers, zero/negative
 *  values, a non-power-of-two N, anything past a per-field bound, any N/r
 *  PAIR whose combined working set exceeds MAX_KDF_MEMORY_BYTES, and any N/r
 *  pair node's scrypt refuses outright (see below). isValidKdfParams is this
 *  with the reason dropped; loadVault quotes the reason in its "invalid kdf
 *  parameters" error so a hand-edited or hostile vault says WHICH field is
 *  off (p=17 and N=3 are both "corrupt", but the fix differs). */
export function invalidKdfParamsReason(v: unknown): string | null {
  if (!v || typeof v !== "object") return "not an object";
  const o = v as Record<string, unknown>;
  const { N, r, p } = o;
  if (typeof N !== "number" || typeof r !== "number" || typeof p !== "number") return "N, r and p must be numbers";
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return "N, r and p must be integers";
  if (N < 2 || N > MAX_KDF_N || (N & (N - 1)) !== 0) {
    return `N=${N} must be a power of two between 2 and ${MAX_KDF_N}`;
  }
  if (r < 1 || r > MAX_KDF_R) return `r=${r} must be between 1 and ${MAX_KDF_R}`;
  if (p < 1 || p > MAX_KDF_P) return `p=${p} must be between 1 and ${MAX_KDF_P}`;
  if (kdfMemoryBytes(N, r) > MAX_KDF_MEMORY_BYTES) {
    return `N=${N} r=${r} needs ${kdfMemoryBytes(N, r)} bytes, over the ${MAX_KDF_MEMORY_BYTES} bound`;
  }
  // OpenSSL's scrypt requires N < 2^(16 * r) and rejects anything else with
  // ERR_CRYPTO_INVALID_SCRYPT_PARAMS, whatever maxmem says. Under MAX_KDF_N
  // (2^18) that only bites r=1 with N >= 2^16, but a vault carrying such a
  // pair used to pass this check and then fail unlock() with node's raw
  // RangeError -- which the broker reported as a wrong passphrase -- instead
  // of the "invalid kdf parameters" error loadVault gives every other bad
  // pair. For r >= 4 the bound is 2^64 or more and OpenSSL skips the check.
  if (r < 4 && N >= 2 ** (16 * r)) return `N=${N} must be below 2^(16*r) for r=${r}`;
  return null;
}

/** Validate KDF parameters read off disk: invalidKdfParamsReason as a type
 *  guard, for callers that only need the verdict. */
export function isValidKdfParams(v: unknown): v is KdfParams {
  return invalidKdfParamsReason(v) === null;
}

/** True when `params` cost more than DEFAULT_KDF on ANY axis -- N and r
 *  (memory and time) or p (time alone). Legal, and bounded above by
 *  isValidKdfParams, but the one reason a correct passphrase takes seconds
 *  instead of ~100ms, so unlock() logs the parameters at debug when this is
 *  true: a slow unlock gets a diagnostic instead of looking like a hang. */
export function kdfExceedsDefault(params: KdfParams): boolean {
  const d = defaultKdf();
  return params.N > d.N || params.r > d.r || params.p > d.p;
}

export interface EncryptedEntry {
  /** Base64-encoded IV (12 bytes). */
  iv: string;
  /** Base64-encoded ciphertext. */
  ciphertext: string;
  /** Base64-encoded GCM auth tag (16 bytes). */
  authTag: string;
}

/** Generate a fresh random salt for a new vault. */
export function generateSalt(): Buffer {
  return randomBytes(SALT_LEN);
}

/** A copy of `key` in its OWN zero-filled allocation. Never Buffer.from(buf)
 *  or allocUnsafe for key material: those can hand back a slice of Node's
 *  shared 8 KB pool, which outlives every fill(0) a caller does on its view
 *  and sits next to unrelated allocations. */
export function copyKey(key: Buffer): Buffer {
  const out = Buffer.alloc(key.length);
  key.copy(out);
  return out;
}

/** Unicode-normalize a passphrase before it reaches scrypt.
 *
 *  scrypt keys the raw UTF-8 bytes, so the SAME passphrase typed on macOS
 *  (which hands back decomposed NFD for accented characters) and pasted from
 *  a Linux env var (usually composed NFC) derives two different keys, and the
 *  second one reports "wrong passphrase for this vault" with nothing to point
 *  at. NFC is the interchange default, so that is the form the key is derived
 *  from. Exported so unlock() can retry the UN-normalized bytes for a vault
 *  created before this existed under a decomposed passphrase.
 *
 *  NFC is the ONLY change made here, on every surface: the env var, the
 *  in-session page and the terminal prompt all hand their string to this
 *  function as they got it. What differs is what each surface can CARRY. The
 *  terminal prompt (tty-reader.ts) drops C0 control characters, Tab included,
 *  and takes DEL as Backspace, so a passphrase holding one can be supplied
 *  through the env or the page but never typed -- and stripping them here
 *  instead would re-key every vault already created under one from the env.
 *  So the rule sits at creation: a NEW passphrase containing one is refused
 *  (hasUntypeableChar, checked by secrets-cmd wherever a passphrase is
 *  chosen), and every vault this build creates opens from every surface. Two
 *  older cases stay as they were: a vault created from such an env value
 *  opens from the env and the page only, and one created by PASTING such a
 *  string at the prompt is keyed without those characters, so the env and the
 *  page need it without them too. */
export function normalizePassphrase(passphrase: string): string {
  return passphrase.normalize("NFC");
}

/** True iff `passphrase` holds a character the terminal prompt cannot deliver
 *  (see normalizePassphrase) -- C0 (U+0000-U+001F, Tab included) or DEL --
 *  so a vault keyed under it could never be unlocked by typing it. */
export function hasUntypeableChar(passphrase: string): boolean {
  for (let i = 0; i < passphrase.length; i++) {
    const code = passphrase.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Derive a 32-byte key from a passphrase + salt via scrypt.
 *
 *  `params` defaults to LEGACY_KDF, NOT DEFAULT_KDF: the only vault whose
 *  parameters a caller can legitimately omit is one that recorded none, and
 *  every such vault was written under LEGACY_KDF. Defaulting to DEFAULT_KDF
 *  would re-key those vaults the day the default is raised. A caller reading
 *  any other existing vault MUST pass the parameters recorded in it, and a
 *  caller CREATING a vault must pass defaultKdf() explicitly. `normalize` is
 *  only turned off for the legacy un-normalized retries described in
 *  normalizePassphrase.
 *
 *  Rejects any `params` invalidKdfParamsReason refuses, BEFORE scrypt runs,
 *  with the same "invalid kdf parameters (...)" wording loadVault uses: a
 *  caller handing in params that never went through loadVault (a vault built
 *  in memory, an embedder) gets the bound enforced here too, rather than
 *  relying on node's maxmem or OpenSSL to refuse a memory bomb. */
export async function deriveKey(
  passphrase: string,
  salt: Buffer,
  params: Readonly<KdfParams> = LEGACY_KDF,
  normalize = true,
): Promise<Buffer> {
  const problem = invalidKdfParamsReason(params);
  if (problem !== null) throw new Error(`invalid kdf parameters (${problem})`);
  return scryptCallWithMaxmem(normalize ? normalizePassphrase(passphrase) : passphrase, salt, KEY_LEN, params);
}

async function scryptCallWithMaxmem(
  password: string,
  salt: Buffer,
  keylen: number,
  params: Readonly<KdfParams>,
): Promise<Buffer> {
  // node:crypto's scrypt(password, salt, keylen, opts?) accepts opts.
  // promisify doesn't carry opts cleanly, so we re-implement the
  // promise wrapper to pass N/r/p/maxmem.
  //
  // maxmem scales WITH the parameters: scrypt's own default is far below what
  // N=2^15 needs, and a hardcoded 64MB would start throwing the moment a
  // vault records a higher cost factor. 256 * N * r is 2x the working set.
  // This is a ceiling for node, NOT the security bound -- deriveKey, the only
  // caller, has just run invalidKdfParamsReason on these params and thrown on
  // any pair whose working set exceeds MAX_KDF_MEMORY_BYTES, so nothing
  // reaching here can ask for 2 GiB.
  const maxmem = Math.max(64 * 1024 * 1024, 256 * params.N * params.r);
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, { N: params.N, r: params.r, p: params.p, maxmem }, (err, key) => {
      if (err) {
        reject(err);
        return;
      }
      // Re-home the key in a dedicated allocation (see copyKey) and wipe
      // node's buffer, so the only copy left is one a fill(0) really clears.
      const own = copyKey(key as Buffer);
      (key as Buffer).fill(0);
      resolve(own);
    });
  });
}

/** Encrypt a plaintext string into an EncryptedEntry.
 *
 *  `aad` binds the ciphertext to the name it is stored under. Without it the
 *  blobs are position-independent: anyone who can WRITE secrets.json could
 *  swap the blob under PROD_TOKEN with DEV_TOKEN's and every decrypt still
 *  succeeded, so a spawned server received a different secret than the vault
 *  said it would. With the name as additional authenticated data a moved blob
 *  fails its auth tag. (This does not stop deletion or a whole-file rollback
 *  -- those need a vault-level MAC, which the file format does not have.) */
export function encryptEntry(plaintext: string, key: Buffer, aad?: string): EncryptedEntry {
  if (key.length !== KEY_LEN) throw new Error(`key must be ${KEY_LEN} bytes`);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString("base64"),
    ciphertext: ct.toString("base64"),
    authTag: authTag.toString("base64"),
  };
}

/** Decrypt an EncryptedEntry. Throws on tamper / wrong key / corruption --
 *  including an `aad` that does not match the one it was encrypted under. */
export function decryptEntry(entry: EncryptedEntry, key: Buffer, aad?: string): string {
  const pt = decryptRaw(entry, key, aad);
  try {
    return pt.toString("utf8");
  } finally {
    pt.fill(0);
  }
}

/** The shared GCM decrypt: the plaintext bytes in a buffer the caller owns
 *  (and should zero). */
function decryptRaw(entry: EncryptedEntry, key: Buffer, aad?: string): Buffer {
  if (key.length !== KEY_LEN) throw new Error(`key must be ${KEY_LEN} bytes`);
  const iv = Buffer.from(entry.iv, "base64");
  const ct = Buffer.from(entry.ciphertext, "base64");
  const authTag = Buffer.from(entry.authTag, "base64");
  if (iv.length !== IV_LEN) throw new Error("invalid IV length");
  if (authTag.length !== 16) throw new Error("invalid auth tag length");
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(authTag);
  const head = decipher.update(ct);
  let tail: Buffer;
  try {
    tail = decipher.final();
  } catch (err) {
    // GCM's update() hands back the CTR-decrypted bytes BEFORE the tag is
    // checked, so on an authentication failure under the right key `head`
    // holds the plaintext (XOR any tampering). Zero it before rethrowing.
    head.fill(0);
    throw err;
  }
  const out = Buffer.alloc(head.length + tail.length);
  head.copy(out, 0);
  tail.copy(out, head.length);
  head.fill(0);
  tail.fill(0);
  return out;
}

// ---------------------------------------------------------------------
// Schema v3 key hierarchy (see secrets-vault.ts): a random data-encryption
// key (DEK) encrypts every entry, and key SLOTS wrap that DEK under a key
// derived from the passphrase (scrypt) or from a recovery code (HKDF).
// ---------------------------------------------------------------------

/** Length in bytes of a v3 vault's data-encryption key. */
export const DEK_LEN = KEY_LEN;

/** Length in bytes of a v3 vault's `vault_id`. */
export const VAULT_ID_LEN = 16;

/** Length in bytes of a passphrase slot's digest (SHA-256). */
export const SLOT_DIGEST_LEN = 32;

/** HKDF `info` for the recovery slot's key-encryption key. Versioned so a
 *  future derivation change cannot collide with this one. */
export const RECOVERY_KEK_INFO = "yaw-mcp:keyslot:recovery:v1";

/** A fresh random DEK in its own zero-filled allocation (see copyKey). */
export function generateDek(): Buffer {
  const raw = randomBytes(DEK_LEN);
  const out = copyKey(raw);
  raw.fill(0);
  return out;
}

/** A fresh random vault_id, base64. */
export function generateVaultId(): string {
  return randomBytes(VAULT_ID_LEN).toString("base64");
}

/** The recovery slot's key-encryption key: HKDF-SHA256 over the 16-byte code
 *  secret, salted with the slot's salt. No stretching: the code carries 128
 *  bits of entropy, so a fast KDF is not the weak link. */
export function deriveRecoveryKek(secret: Buffer, salt: Buffer): Buffer {
  const ab = hkdfSync("sha256", secret, salt, RECOVERY_KEK_INFO, KEY_LEN);
  const view = Buffer.from(ab);
  const out = copyKey(view);
  view.fill(0);
  return out;
}

/** GCM-wrap raw key bytes (a DEK) under `kek`, bound to `aad`. */
export function wrapKey(keyBytes: Buffer, kek: Buffer, aad: string): EncryptedEntry {
  if (kek.length !== KEY_LEN) throw new Error(`key must be ${KEY_LEN} bytes`);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv("aes-256-gcm", kek, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(keyBytes), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    ciphertext: ct.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
  };
}

/** Unwrap a DEK wrapped by wrapKey. Throws on a wrong `kek`, a different
 *  `aad`, tampering, or a plaintext that is not DEK_LEN bytes. The result is
 *  the caller's own allocation; zero it when done. */
export function unwrapKey(wrapped: EncryptedEntry, kek: Buffer, aad: string): Buffer {
  const out = decryptRaw(wrapped, kek, aad);
  if (out.length !== DEK_LEN) {
    out.fill(0);
    throw new Error("unwrapped key has the wrong length");
  }
  return out;
}

/** base64 SHA-256 over a key slot's whole identity: the UTF-8 bytes of its
 *  canonical AAD (role, vault_id, version, kdf, salt -- see secrets-vault's
 *  slotAad), one 0x00 separator, then the wrapped blob's decoded iv ||
 *  ciphertext || authTag. Canonical JSON never contains a NUL byte (control
 *  characters are escaped), so the separator marks where the AAD ends; iv
 *  and authTag are fixed length. An integrity stamp for accidental damage (a
 *  truncated or bit-flipped slot, salt, kdf or vault_id), NOT a MAC: anyone
 *  who can write the file can recompute it. What it buys is the distinction
 *  between "the slot is damaged" and "the passphrase is wrong", which a GCM
 *  failure alone cannot make -- every field the unwrap depends on is in it. */
export function slotDigest(aad: string, wrapped: EncryptedEntry): string {
  return createHash("sha256")
    .update(Buffer.from(aad, "utf8"))
    .update(Buffer.from([0]))
    .update(Buffer.from(wrapped.iv, "base64"))
    .update(Buffer.from(wrapped.ciphertext, "base64"))
    .update(Buffer.from(wrapped.authTag, "base64"))
    .digest("base64");
}

/** JSON with every object's keys sorted, recursively, and no whitespace: the
 *  one spelling of a slot's AAD, so the writer and every reader agree byte
 *  for byte whatever order the fields were built or parsed in. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}
