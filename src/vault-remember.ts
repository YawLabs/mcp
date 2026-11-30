// The "remembered unlock": lets a vault unlocked once stay unlocked for later
// yaw-mcp processes (every new MCP client session starts a new one), so the
// passphrase is not asked for again in each.
//
// WHAT is remembered: the vault's KEY (the DEK on v3, the scrypt-derived key
// on v1/v2) -- never the passphrase. The key opens exactly the vault file it
// was taken from: every re-key (rotate, recover, reset, `recovery new`,
// `recovery remove`) writes a fresh DEK and vault_id, so the remembered one
// goes stale by itself (vaultKeyId no longer matches) and is deleted on the
// next look. The passphrase would open old backups too, and is what the user
// may reuse elsewhere, so it stays in memory only.
//
// WHERE: ~/.yaw-mcp/vault-unlock.json, beside the vault, holding a blob
// SEALED by the OS store scoped to the logged-in user -- never the raw key:
//   win32  -- DPAPI (CryptProtectData, CurrentUser scope), through Windows
//             PowerShell's ProtectedData. The blob is DPAPI ciphertext.
//   darwin -- a random 32-byte wrapping key in the login Keychain
//             (/usr/bin/security); the blob is AES-256-GCM under it.
//   linux  -- the same, with the wrapping key in the Secret Service
//             (libsecret's `secret-tool`, found at a fixed system path and
//             never through PATH), only when a D-Bus session exists.
// No store available (a headless Linux box, no secret-tool) means nothing is
// remembered and the vault asks as before. There is NO plaintext fallback.
//
// WHAT THAT PROTECTS: the file alone -- a leaked backup of ~/.yaw-mcp, a copy
// taken by another account -- is as useless as the vault itself.
//
// WHAT IT DOES NOT: while an unlock is remembered, ANY process running as the
// user -- including any MCP server yaw-mcp starts -- can obtain the vault key:
// read this file, make the same OS-store call, and open every entry until the
// record expires. Nothing binds the sealed blob to yaw-mcp. Without a
// remembered unlock a started server is handed only the secrets its own env
// references, so this is a real widening, not a restatement of what a
// same-user process could do anyway. A stolen machine is likewise as strong
// as its OS login rather than as the vault passphrase. That is the trade for
// not typing the passphrase per session; YAW_MCP_VAULT_REMEMBER_DAYS=0 turns
// it off, and `yaw-mcp secrets lock` forgets a remembered unlock.
//
// WHEN it ends: after REMEMBER days (default 7, fixed at the time of the
// unlock, not sliding), on `yaw-mcp secrets lock`, or on any re-key.
//
// Every failure here is soft: a missing, corrupt, expired, foreign or
// unreadable record answers "nothing remembered" and the caller asks for the
// passphrase. Nothing in this module throws.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "./atomic-write.js";
import { stripInternalSecretsFromEnv } from "./internal-secret-env.js";
import { log } from "./logger.js";
import { copyKey, decryptEntry, type EncryptedEntry, encryptEntry, KEY_LEN } from "./secrets-crypto.js";
import { unlockWithKey, type VaultFile, vaultKeyId } from "./secrets-vault.js";

export const VAULT_UNLOCK_FILENAME = "vault-unlock.json";
const RECORD_VERSION = 1;
export const DEFAULT_REMEMBER_DAYS = 7;
/** Upper bound on YAW_MCP_VAULT_REMEMBER_DAYS: a year. */
export const MAX_REMEMBER_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Clock-skew allowance for {@link withinWindow}. A clock set back further than
 *  this costs one passphrase prompt, never an unlock that outlives the window. */
const WINDOW_SKEW_MS = 5 * 60 * 1000;

/**
 * Is a remembered unlock that ends at `expires` still allowed at `now`? Two
 * checks: it has not expired, AND it does not promise more time than the
 * CURRENT window (`days`) would grant from now. The second makes a shorter
 * window take effect at once -- lowering YAW_MCP_VAULT_REMEMBER_DAYS, or the
 * default moving from 30 to 7 days, retires a longer record on its
 * next use (one prompt) instead of leaving it valid until its old expiry.
 */
function withinWindow(expires: number, now: number, days: number): boolean {
  return expires > now && expires - now <= days * DAY_MS + WINDOW_SKEW_MS;
}
/** Domain separator bound into every sealed blob (DPAPI's optional entropy,
 *  the GCM AAD elsewhere), with the record's `ref` appended. */
const SEAL_CONTEXT = "yaw-mcp:vault-unlock:v1:";
const KEYCHAIN_SERVICE = "yaw-mcp-vault-unlock";
const STORE_TIMEOUT_MS = 15_000;

/** Where the remembered unlock for the vault at `vaultFilePath` lives. */
export function vaultUnlockPath(vaultFilePath: string): string {
  return join(dirname(vaultFilePath), VAULT_UNLOCK_FILENAME);
}

let warnedBadRememberDays = false;

/** How many days an unlock is remembered for; 0 means the feature is off
 *  (nothing is written and nothing already written is read).
 *  YAW_MCP_VAULT_REMEMBER_DAYS: a whole number 0..365; unset or blank is the
 *  default, and a larger whole number is capped at 365 however many digits it
 *  has. Anything else (`off`, `false`, `-1`, `1.5`) means OFF, with one
 *  warning per process: this is the switch that stops a vault key being kept
 *  on disk, so a value that cannot be read must not leave it on. */
export function rememberDays(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.YAW_MCP_VAULT_REMEMBER_DAYS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_REMEMBER_DAYS;
  if (!/^\d+$/.test(raw)) {
    if (!warnedBadRememberDays) {
      warnedBadRememberDays = true;
      // The value itself is not echoed: it is whatever was typed there.
      log(
        "warn",
        `YAW_MCP_VAULT_REMEMBER_DAYS is not a whole number of days (0..${MAX_REMEMBER_DAYS}); treating it as 0 -- vault unlocks are not remembered`,
      );
    }
    return 0;
  }
  // A digit string too long for a double is Infinity, which the cap absorbs.
  return Math.min(Number(raw), MAX_REMEMBER_DAYS);
}

/** Seals a short string so only the logged-in OS user can open it again.
 *  `ref` is the record's random id: bound into the seal, and the name of
 *  whatever the sealer parks in the OS store. */
export interface KeySealer {
  /** Recorded in the file; a record is only opened by the backend that
   *  sealed it. */
  readonly backend: string;
  seal(plaintext: string, ref: string): Promise<string>;
  unseal(blob: string, ref: string): Promise<string>;
  /** Remove what seal() parked in the OS store under `ref`, if anything. */
  discard?(ref: string): Promise<void>;
}

/** Run `cmd` with `stdin` piped in; resolves its stdout on exit 0, rejects
 *  otherwise. Secrets travel on stdin/stdout only -- never argv. */
export type StoreRunner = (cmd: string, args: readonly string[], stdin: string) => Promise<string>;

const runStore: StoreRunner = (cmd, args, stdin) =>
  new Promise<string>((resolve, reject) => {
    // The store helper gets no yaw-mcp secret in its env (the vault
    // passphrase above all), like every other child this package starts.
    const child = spawn(cmd, [...args], {
      env: stripInternalSecretsFromEnv(process.env),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      shell: false,
    });
    let out = "";
    let settled = false;
    const finish = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(out);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`${cmd} timed out`));
    }, STORE_TIMEOUT_MS);
    timer.unref();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
    });
    child.on("error", (err) => finish(err));
    child.on("close", (code) => finish(code === 0 ? null : new Error(`${cmd} exited ${code}`)));
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });

// Reads two base64 lines from stdin (entropy, data) and writes the result as
// base64. No double quotes in either script, so the argv quoting cannot change
// them; the data never appears in argv (or in script-block logging).
const dpapiScript = (method: "Protect" | "Unprotect"): string =>
  [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$l=[Console]::In.ReadToEnd().Split([char]10)",
    "$e=[Convert]::FromBase64String($l[0].Trim())",
    "$d=[Convert]::FromBase64String($l[1].Trim())",
    `$r=[Security.Cryptography.ProtectedData]::${method}($d,$e,[Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($r))",
  ].join(";");

/** Windows: DPAPI, CurrentUser scope. powershell.exe is addressed by its
 *  absolute system path, never through PATH. */
export function dpapiSealer(run: StoreRunner = runStore, env: NodeJS.ProcessEnv = process.env): KeySealer {
  const exe = join(
    env.SystemRoot ?? env.windir ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const call = async (method: "Protect" | "Unprotect", dataB64: string, ref: string): Promise<string> => {
    const entropy = Buffer.from(SEAL_CONTEXT + ref, "utf8").toString("base64");
    const out = await run(
      exe,
      ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", dpapiScript(method)],
      `${entropy}\n${dataB64}\n`,
    );
    const trimmed = out.trim();
    if (trimmed.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) throw new Error("DPAPI returned no data");
    return trimmed;
  };
  return {
    backend: "dpapi",
    seal: (plaintext, ref) => call("Protect", Buffer.from(plaintext, "utf8").toString("base64"), ref),
    unseal: async (blob, ref) => Buffer.from(await call("Unprotect", blob, ref), "base64").toString("utf8"),
  };
}

/** The OS-store half of a wrapping-key sealer: park, fetch and drop one hex
 *  string under `ref`. */
interface WrapKeyStore {
  put(ref: string, hex: string): Promise<void>;
  get(ref: string): Promise<string>;
  drop(ref: string): Promise<void>;
}

/** A sealer whose OS store holds a random wrapping key; the blob is the
 *  payload under AES-256-GCM with that key. */
function wrapKeySealer(backend: string, store: WrapKeyStore): KeySealer {
  const parse = (hex: string): Buffer => {
    const trimmed = hex.trim();
    if (!/^[0-9a-f]+$/i.test(trimmed) || trimmed.length !== KEY_LEN * 2) throw new Error("wrapping key is malformed");
    return Buffer.from(trimmed, "hex");
  };
  return {
    backend,
    async seal(plaintext, ref) {
      const kek = randomBytes(KEY_LEN);
      try {
        await store.put(ref, kek.toString("hex"));
        return JSON.stringify(encryptEntry(plaintext, kek, SEAL_CONTEXT + ref));
      } finally {
        kek.fill(0);
      }
    },
    async unseal(blob, ref) {
      const kek = parse(await store.get(ref));
      try {
        return decryptEntry(JSON.parse(blob) as EncryptedEntry, kek, SEAL_CONTEXT + ref);
      } finally {
        kek.fill(0);
      }
    },
    discard: (ref) => store.drop(ref),
  };
}

/** macOS: the wrapping key is a generic password in the login Keychain. The
 *  add goes through `security -i` (commands on stdin) so the key is never in
 *  argv. */
export function keychainSealer(run: StoreRunner = runStore): KeySealer {
  const exe = "/usr/bin/security";
  return wrapKeySealer("keychain", {
    put: async (ref, hex) => {
      await run(exe, ["-i"], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${ref} -w ${hex}\n`);
    },
    get: (ref) => run(exe, ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", ref, "-w"], ""),
    drop: async (ref) => {
      await run(exe, ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", ref], "");
    },
  });
}

/** The only places `secret-tool` is looked for, in order. Never PATH: the
 *  binary is handed the wrapping key on stdin, and the PATH yaw-mcp inherits
 *  (an npx launch prepends node_modules/.bin directories) is not a list of
 *  system directories. */
const SECRET_TOOL_PATHS = ["/usr/bin/secret-tool", "/bin/secret-tool", "/usr/local/bin/secret-tool"] as const;

/** Linux: the wrapping key is a Secret Service item, through libsecret's
 *  `secret-tool` (which reads the secret on stdin). `exe` is its absolute
 *  path -- platformSealer passes the one it found. */
export function libsecretSealer(run: StoreRunner = runStore, exe: string = SECRET_TOOL_PATHS[0]): KeySealer {
  const attrs = (ref: string): string[] => ["service", KEYCHAIN_SERVICE, "account", ref];
  return wrapKeySealer("libsecret", {
    put: async (ref, hex) => {
      await run(exe, ["store", "--label=yaw-mcp vault unlock", ...attrs(ref)], hex);
    },
    get: (ref) => run(exe, ["lookup", ...attrs(ref)], ""),
    drop: async (ref) => {
      await run(exe, ["clear", ...attrs(ref)], "");
    },
  });
}

/** The sealer for this host, or null when it has no user-scoped store this
 *  module knows how to reach. `exists` is the file test used to find
 *  secret-tool on Linux. */
export function platformSealer(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): KeySealer | null {
  if (platform === "win32") return dpapiSealer(undefined, env);
  if (platform === "darwin") return keychainSealer();
  // secret-tool with no session bus has nothing to talk to (and may block on
  // one); a headless box simply does not remember. Neither does a box where
  // secret-tool is not installed: no sealer, rather than one whose every
  // seal fails after the user was told the unlock would be remembered.
  if (platform === "linux" && env.DBUS_SESSION_BUS_ADDRESS) {
    const exe = SECRET_TOOL_PATHS.find((path) => exists(path));
    return exe ? libsecretSealer(undefined, exe) : null;
  }
  return null;
}

export interface RememberOptions {
  /** The sealer to use; null means "this host has none". Default: the
   *  platform's. */
  sealer?: KeySealer | null;
  /** Read for YAW_MCP_VAULT_REMEMBER_DAYS. Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** Clock, in ms. Default: Date.now. */
  now?: () => number;
}

interface UnlockRecord {
  version: number;
  backend: string;
  ref: string;
  key_id: string;
  created: string;
  expires: string;
  blob: string;
}

function resolveSealer(opts: RememberOptions | undefined): KeySealer | null {
  return opts?.sealer !== undefined ? opts.sealer : platformSealer(undefined, opts?.env);
}

/** The days an unlock made now would be remembered for on this host: 0 when
 *  the feature is off or the host has no store. For the words shown beside a
 *  passphrase prompt. A non-zero answer means a store was FOUND, not that it
 *  will seal -- the store is not asked here -- so those words should promise
 *  an attempt, not a result. */
export function rememberedUnlockDays(opts?: RememberOptions): number {
  const days = rememberDays(opts?.env);
  if (days === 0) return 0;
  return resolveSealer(opts) ? days : 0;
}

/** vaultKeyId, hashed: the record need not repeat the vault's own fields. */
function keyIdDigest(keyId: string): string {
  return createHash("sha256").update(keyId, "utf8").digest("base64");
}

function parseRecord(raw: string): UnlockRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const r = parsed as Record<string, unknown>;
  if (r.version !== RECORD_VERSION) return null;
  for (const field of ["backend", "ref", "key_id", "created", "expires", "blob"] as const) {
    if (typeof r[field] !== "string" || (r[field] as string).length === 0) return null;
  }
  // `ref` reaches argv (as a keychain account name): hex only.
  if (!/^[0-9a-f]{8,64}$/.test(r.ref as string)) return null;
  if (Number.isNaN(Date.parse(r.expires as string))) return null;
  return r as unknown as UnlockRecord;
}

async function readRecord(path: string): Promise<{ record: UnlockRecord | null; exists: boolean }> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    return { record: null, exists: (err as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  return { record: parseRecord(raw), exists: true };
}

/** Whether the file is gone afterwards: true when it was removed or was
 *  already absent, false when it is still there. */
async function removeFile(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// One unsealed key per process, so only the first resolve of a session pays
// the OS-store round trip. Keyed on the record's blob (random per write);
// `expires` is the SEALED expiry in ms, which a cache hit still has to honor.
let unsealed: { blob: string; key: Buffer; expires: number } | null = null;
/** A blob the store refused to open, so each later resolve does not respawn
 *  the store just to be refused again. */
let refusedBlob: string | null = null;
let inflight: { blob: string; promise: Promise<Buffer | null> } | null = null;
/** The one attempt this process makes to write a record, per `path|keyId`:
 *  the in-flight promise while it runs (concurrent first calls share one
 *  seal) and its settled result afterwards -- kept when it FAILED too, so a
 *  store that refuses or hangs is tried once, not on every resolve. */
const rememberAttempts = new Map<string, Promise<boolean>>();

function dropMemory(): void {
  if (unsealed) unsealed.key.fill(0);
  unsealed = null;
  refusedBlob = null;
  inflight = null;
  rememberAttempts.clear();
}

/** Forget what this PROCESS holds of a remembered unlock (not the file).
 *  For tests, and for a caller standing in for "a fresh process". */
export function clearRememberedUnlockCache(): void {
  dropMemory();
}

async function unsealRecord(
  record: UnlockRecord,
  sealer: KeySealer,
  now: number,
  days: number,
): Promise<{ key: Buffer; expires: number } | "invalid" | null> {
  let plaintext: string;
  try {
    plaintext = await sealer.unseal(record.blob, record.ref);
  } catch (err) {
    // The store said no, or could not be reached: not proof the record is
    // bad (a timeout, a locked keyring), so it is left in place.
    log("debug", "Remembered vault unlock could not be opened", {
      backend: record.backend,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(plaintext);
  } catch {
    return "invalid";
  }
  if (!payload || typeof payload !== "object") return "invalid";
  const p = payload as Record<string, unknown>;
  // The sealed copies of key_id and expires are the authoritative ones: the
  // outer fields are an unauthenticated convenience for refusing early.
  if (p.v !== RECORD_VERSION || p.key_id !== record.key_id || typeof p.key !== "string") return "invalid";
  if (typeof p.expires !== "string") return "invalid";
  const expires = Date.parse(p.expires);
  if (!withinWindow(expires, now, days)) return "invalid";
  const key = Buffer.from(p.key, "base64");
  if (key.length !== KEY_LEN) return "invalid";
  return { key, expires };
}

/**
 * The key a remembered unlock holds for `vault`, verified against the vault's
 * contents, or null when nothing usable is remembered. Returns the caller's
 * own copy. A record that is provably dead (malformed, expired, bound to
 * another key, holding a key the vault rejects) is deleted on the way out.
 */
export async function recallVaultUnlock(
  vaultFilePath: string,
  vault: VaultFile,
  opts?: RememberOptions,
): Promise<Buffer | null> {
  try {
    const days = rememberDays(opts?.env);
    if (days === 0) return null;
    const path = vaultUnlockPath(vaultFilePath);
    const { record, exists } = await readRecord(path);
    if (!record) {
      if (exists) await forgetVaultUnlock(vaultFilePath, opts);
      return null;
    }
    const sealer = resolveSealer(opts);
    if (!sealer || sealer.backend !== record.backend) return null;
    const now = (opts?.now ?? Date.now)();
    const keyId = vaultKeyId(vault);
    if (
      keyId === null ||
      keyIdDigest(keyId) !== record.key_id ||
      !withinWindow(Date.parse(record.expires), now, days)
    ) {
      await forgetVaultUnlock(vaultFilePath, opts);
      return null;
    }
    if (refusedBlob === record.blob) return null;
    let key: Buffer | null;
    if (unsealed && unsealed.blob === record.blob) {
      // The record's own `expires` (checked above) is editable; the sealed
      // one is what ends a remembered unlock, for a cached key as well.
      if (!withinWindow(unsealed.expires, now, days)) {
        await forgetVaultUnlock(vaultFilePath, opts);
        return null;
      }
      key = unsealed.key;
    } else {
      if (!inflight || inflight.blob !== record.blob) {
        const promise = unsealRecord(record, sealer, now, days).then((result) => {
          if (inflight?.promise === promise) inflight = null;
          if (result === "invalid") return null;
          if (result === null) {
            refusedBlob = record.blob;
            return null;
          }
          if (unsealed) unsealed.key.fill(0);
          unsealed = { blob: record.blob, key: result.key, expires: result.expires };
          return result.key;
        });
        inflight = { blob: record.blob, promise };
      }
      key = await inflight.promise;
      if (!key) {
        if (refusedBlob !== record.blob) await forgetVaultUnlock(vaultFilePath, opts);
        return null;
      }
    }
    try {
      return unlockWithKey(vault, key);
    } catch {
      await forgetVaultUnlock(vaultFilePath, opts);
      return null;
    }
  } catch (err) {
    log("debug", "Remembered vault unlock lookup failed", { error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/**
 * Does a remembered unlock for `vault` LOOK usable? The read-only question
 * `yaw-mcp status` and `yaw-mcp doctor` ask before calling a vault with no
 * passphrase in the env "locked".
 *
 * True when every check recallVaultUnlock makes BEFORE it asks the OS store
 * passes: the feature is on, the record file reads and parses, it was sealed
 * by the backend this host would use, it is bound to this vault's current key
 * (vaultKeyId) and its expiry has not passed.
 *
 * "Looks", not "is": the OS store is never asked and no process is spawned,
 * so this cannot know that the store still opens the blob (another OS user's
 * record, a locked keyring, a deleted keychain item) or that the sealed
 * expiry agrees with the unauthenticated one read here (a hand-edited file).
 * Only an actual unseal -- recallVaultUnlock, in the broker -- proves it. A
 * false answer is firm; a true one is "nothing visible says it will fail".
 *
 * Reads one file. Unlike recallVaultUnlock it NEVER deletes a dead record,
 * writes nothing, and leaves this module's in-memory state alone. Never
 * throws.
 */
export async function rememberedUnlockLooksUsable(
  vaultFilePath: string,
  vault: VaultFile,
  opts?: RememberOptions,
): Promise<boolean> {
  try {
    const days = rememberDays(opts?.env);
    if (days === 0) return false;
    const { record } = await readRecord(vaultUnlockPath(vaultFilePath));
    if (!record) return false;
    // resolveSealer builds closures only; nothing runs until seal/unseal.
    const sealer = resolveSealer(opts);
    if (!sealer || sealer.backend !== record.backend) return false;
    const keyId = vaultKeyId(vault);
    if (keyId === null || keyIdDigest(keyId) !== record.key_id) return false;
    return withinWindow(Date.parse(record.expires), (opts?.now ?? Date.now)(), days);
  } catch {
    return false;
  }
}

/**
 * Remember `key` as the unlock for `vault`: seal it with the OS store and
 * write the record beside the vault. `key` must be the one unlock() just
 * returned for this vault (it is re-verified). Returns whether a record now
 * exists for it; false -- never a throw or a rejection -- when the feature is
 * off, the host has no store, or the store refused.
 *
 * ONE attempt per vault key per process, whatever its outcome: a later call
 * (or a concurrent one) for the same vault key gets the first call's result.
 * So the expiry is set by the first unlock, not pushed out by every resolve,
 * and a store that refuses or hangs is not asked again.
 *
 * `key` is copied before the first await, so a caller that does not await
 * this may zero its own copy as soon as the call returns.
 */
export async function rememberVaultUnlock(
  vaultFilePath: string,
  vault: VaultFile,
  key: Buffer,
  opts?: RememberOptions,
): Promise<boolean> {
  try {
    const days = rememberDays(opts?.env);
    if (days === 0) return false;
    const sealer = resolveSealer(opts);
    if (!sealer) return false;
    const keyId = vaultKeyId(vault);
    if (keyId === null) return false;
    const path = vaultUnlockPath(vaultFilePath);
    const memo = `${path}|${keyId}`;
    let attempt = rememberAttempts.get(memo);
    if (!attempt) {
      // A key the vault rejects throws here, before anything is memoised.
      const mine = unlockWithKey(vault, key);
      const now = (opts?.now ?? Date.now)();
      attempt = sealAndWrite(path, keyId, mine, sealer, now, now + days * DAY_MS).finally(() => mine.fill(0));
      rememberAttempts.set(memo, attempt);
    }
    return await attempt;
  } catch (err) {
    log("debug", "Vault unlock was not remembered", { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

/** rememberVaultUnlock's store round trip and record write. Never rejects:
 *  its promise is what rememberAttempts keeps. */
async function sealAndWrite(
  path: string,
  keyId: string,
  key: Buffer,
  sealer: KeySealer,
  now: number,
  expiresAt: number,
): Promise<boolean> {
  try {
    const previous = (await readRecord(path)).record;
    const ref = randomBytes(12).toString("hex");
    const digest = keyIdDigest(keyId);
    const expires = new Date(expiresAt).toISOString();
    const blob = await sealer.seal(
      JSON.stringify({ v: RECORD_VERSION, key_id: digest, key: key.toString("base64"), expires }),
      ref,
    );
    const record: UnlockRecord = {
      version: RECORD_VERSION,
      backend: sealer.backend,
      ref,
      key_id: digest,
      created: new Date(now).toISOString(),
      expires,
      blob,
    };
    try {
      await atomicWriteFile(path, `${JSON.stringify(record, null, 2)}\n`, "utf8", 0o600, 0o700);
    } catch (err) {
      // The seal may have parked a wrapping key that no record now names.
      await discardStoreItem(record, sealer);
      throw err;
    }
    if (previous) await discardStoreItem(previous, sealer);
    if (unsealed) unsealed.key.fill(0);
    unsealed = { blob, key: copyKey(key), expires: expiresAt };
    refusedBlob = null;
    return true;
  } catch (err) {
    log("debug", "Vault unlock was not remembered", { error: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

async function discardStoreItem(record: UnlockRecord, sealer: KeySealer | null): Promise<void> {
  if (!sealer?.discard || sealer.backend !== record.backend) return;
  try {
    await sealer.discard(record.ref);
  } catch {
    // best effort: without the record file the parked key opens nothing
  }
}

/** What forgetVaultUnlock found and did:
 *  "cleared" -- a record existed and is gone;
 *  "none"    -- there was nothing to forget;
 *  "failed"  -- a record is still on disk after the attempt. */
export type ForgetOutcome = "cleared" | "none" | "failed";

/**
 * Forget the remembered unlock for the vault at `vaultFilePath`: drop what
 * the OS store holds for it, delete the record, and clear this process's
 * copy. Runs whatever YAW_MCP_VAULT_REMEMBER_DAYS says -- turning the feature
 * off must not strand a record that can no longer be cleared.
 *
 * "failed" is not a formality: on DPAPI the store holds nothing to discard,
 * so a record file that could not be deleted is still a working unlock.
 */
export async function forgetVaultUnlock(vaultFilePath: string, opts?: RememberOptions): Promise<ForgetOutcome> {
  dropMemory();
  try {
    const path = vaultUnlockPath(vaultFilePath);
    const { record, exists } = await readRecord(path);
    if (!exists) return "none";
    if (record) await discardStoreItem(record, resolveSealer(opts));
    return (await removeFile(path)) ? "cleared" : "failed";
  } catch {
    return "failed";
  }
}
