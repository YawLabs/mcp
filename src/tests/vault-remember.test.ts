// The remembered unlock (vault-remember.ts): one unlock carried into later
// yaw-mcp processes through a record sealed by the OS user store.
//
// The suite runs with YAW_MCP_VAULT_REMEMBER_DAYS=0 (vitest.config.ts), so
// every case here passes its own env, and -- except the one real-DPAPI case
// at the bottom -- its own sealer: an AES key held by the test, standing in
// for "the OS store of one logged-in user".

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSecrets } from "../secrets-cmd.js";
import { decryptEntry, encryptEntry, type KdfParams, setDefaultKdfForTesting } from "../secrets-crypto.js";
import {
  createVaultV3,
  getSecret,
  loadVault,
  lock,
  rekeyVault,
  saveVault,
  setSecret,
  unlock,
  unlockWithKey,
  VAULT_KEY_MISMATCH_ERROR,
  type VaultFile,
  vaultKeyId,
  vaultPath,
} from "../secrets-vault.js";
import {
  clearRememberedUnlockCache,
  DEFAULT_REMEMBER_DAYS,
  dpapiSealer,
  forgetVaultUnlock,
  type KeySealer,
  keychainSealer,
  libsecretSealer,
  platformSealer,
  type RememberOptions,
  recallVaultUnlock,
  rememberDays,
  rememberedUnlockDays,
  rememberedUnlockLooksUsable,
  rememberVaultUnlock,
  type StoreRunner,
  vaultUnlockPath,
} from "../vault-remember.js";

const FAST_KDF: KdfParams = { N: 1024, r: 8, p: 1 };
const PASS = "correct horse battery";
const DAY_MS = 24 * 60 * 60 * 1000;

/** "One OS user's store": seals under a key only this object holds. */
function fakeSealer(backend = "fake"): KeySealer & { unseals: number } {
  const k = randomBytes(32);
  const sealer = {
    backend,
    unseals: 0,
    seal: async (plaintext: string, ref: string) => JSON.stringify(encryptEntry(plaintext, k, ref)),
    unseal: async (blob: string, ref: string) => {
      sealer.unseals += 1;
      return decryptEntry(JSON.parse(blob), k, ref);
    },
  };
  return sealer;
}

let home: string;
let vaultFile: string;
let sealer: ReturnType<typeof fakeSealer>;
let opts: RememberOptions;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-mcp-remember-"));
  vaultFile = vaultPath(home);
  mkdirSync(dirname(vaultFile), { recursive: true });
  lock();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(FAST_KDF);
  sealer = fakeSealer();
  opts = { sealer, env: {} };
  vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", undefined);
});

afterEach(() => {
  lock();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(null);
  vi.unstubAllEnvs();
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

/** A v3 vault holding gh=ghp_value, saved to vaultFile, plus its DEK. */
async function seed(): Promise<{ vault: VaultFile; key: Buffer }> {
  const built = await createVaultV3(PASS, { recovery: false });
  const key = await unlock(built.vault, PASS);
  const vault = setSecret(built.vault, key, "gh", "ghp_value");
  lock();
  await saveVault(vaultFile, vault);
  return { vault, key };
}

/** A module instance with none of this one's in-memory state: what a new
 *  yaw-mcp process has. */
async function freshProcess(): Promise<typeof import("../vault-remember.js")> {
  vi.resetModules();
  return import("../vault-remember.js");
}

describe("rememberDays", () => {
  it("defaults to 7 and reads a whole number of days, capped at a year", () => {
    expect(rememberDays({})).toBe(DEFAULT_REMEMBER_DAYS);
    expect(DEFAULT_REMEMBER_DAYS).toBe(7);
    expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: "14" })).toBe(14);
    expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: "0" })).toBe(0);
    expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: " 0 " })).toBe(0);
    expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: "00000" })).toBe(0);
    expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: "365" })).toBe(365);
    // Capped whatever the digit count -- five digits used to mean 30.
    for (const raw of ["366", "9999", "10000", "99999", "9".repeat(400)]) {
      expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: raw })).toBe(365);
    }
  });

  it("unset or blank is the default", () => {
    for (const raw of ["", "  "]) {
      expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: raw })).toBe(DEFAULT_REMEMBER_DAYS);
    }
  });

  it("anything else means OFF, not the default: an unreadable off-switch must not leave it on", () => {
    for (const raw of ["off", "false", "no", "forever", "-1", "+0", "0.0", "1.5", "1e9", "30 days"]) {
      expect(rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: raw })).toBe(0);
    }
  });

  it("warns once per process about an unreadable value, naming the variable and not the value", async () => {
    vi.stubEnv("YAW_MCP_LOG_LEVEL", "warn");
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const b = await freshProcess();
      expect(b.rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: "14" })).toBe(14);
      expect(b.rememberDays({})).toBe(7);
      expect(written).toHaveLength(0);
      expect(b.rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: "sekrit-typo" })).toBe(0);
      expect(b.rememberDays({ YAW_MCP_VAULT_REMEMBER_DAYS: "off" })).toBe(0);
      expect(b.rememberedUnlockDays({ sealer, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "off" } })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("YAW_MCP_VAULT_REMEMBER_DAYS");
    expect(written[0]).toContain('"level":"warn"');
    expect(written[0]).not.toContain("sekrit-typo");
  });

  it("rememberedUnlockDays is 0 when the host has no store or the feature is off", () => {
    expect(rememberedUnlockDays({ sealer, env: {} })).toBe(7);
    expect(rememberedUnlockDays({ sealer: null, env: {} })).toBe(0);
    expect(rememberedUnlockDays({ sealer, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "0" } })).toBe(0);
  });
});

describe("vaultKeyId / unlockWithKey", () => {
  it("the key unlock() returned opens the vault; any other key does not", async () => {
    const { vault, key } = await seed();
    const again = unlockWithKey(vault, key);
    expect(getSecret(vault, again, "gh")).toBe("ghp_value");
    expect(again).not.toBe(key);
    expect(() => unlockWithKey(vault, randomBytes(32))).toThrow(VAULT_KEY_MISMATCH_ERROR);
    expect(() => unlockWithKey(vault, randomBytes(16))).toThrow(VAULT_KEY_MISMATCH_ERROR);
  });

  it("the id survives set/remove and changes on a re-key", async () => {
    const { vault, key } = await seed();
    const id = vaultKeyId(vault);
    expect(id).not.toBeNull();
    expect(vaultKeyId(setSecret(vault, key, "other", "v"))).toBe(id);
    const rekeyed = await rekeyVault(vault, key, "a new passphrase", { recovery: false });
    expect(vaultKeyId(rekeyed.vault)).not.toBe(id);
  });
});

describe("remembered unlock", () => {
  it("an unlock in process A is honored by a fresh process B, with no passphrase", async () => {
    const { vault, key } = await seed();
    expect(await rememberVaultUnlock(vaultFile, vault, key, opts)).toBe(true);

    const b = await freshProcess();
    const loaded = (await loadVault(vaultFile)) as VaultFile;
    const recalled = await b.recallVaultUnlock(vaultFile, loaded, opts);
    expect(recalled).not.toBeNull();
    expect(getSecret(loaded, recalled as Buffer, "gh")).toBe("ghp_value");
  });

  it("the record holds neither the key nor the passphrase in the clear", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const raw = readFileSync(vaultUnlockPath(vaultFile), "utf8");
    expect(raw).not.toContain(key.toString("base64"));
    expect(raw).not.toContain(key.toString("hex"));
    expect(raw).not.toContain(PASS);
    expect(JSON.parse(raw)).toMatchObject({ version: 1, backend: "fake" });
  });

  it("forget clears it: process B is back to no remembered unlock", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    expect(await forgetVaultUnlock(vaultFile, opts)).toBe("cleared");
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);

    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, vault, opts)).toBeNull();
    // Nothing left to forget, and saying so is not an error.
    expect(await b.forgetVaultUnlock(vaultFile, opts)).toBe("none");
  });

  it("forget does not claim a record is gone when it could not be deleted", async () => {
    await seed();
    // Something at the record's path that unlink cannot remove: a directory.
    // (The realistic causes -- a handle held open on Windows, a read-only
    // directory on POSIX -- end the same way: the path is still there.)
    const path = vaultUnlockPath(vaultFile);
    mkdirSync(path);
    expect(await forgetVaultUnlock(vaultFile, opts)).toBe("failed");
    expect(existsSync(path)).toBe(true);
  });

  it("forget clears a corrupt record too", async () => {
    await seed();
    const path = vaultUnlockPath(vaultFile);
    writeFileSync(path, "not json {");
    expect(await forgetVaultUnlock(vaultFile, opts)).toBe("cleared");
    expect(existsSync(path)).toBe(false);
  });

  it("forget also clears the copy the SAME process had already unsealed", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    expect(await recallVaultUnlock(vaultFile, vault, opts)).not.toBeNull();
    await forgetVaultUnlock(vaultFile, opts);
    expect(await recallVaultUnlock(vaultFile, vault, opts)).toBeNull();
  });

  it("forget works even with the feature switched off", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const off = { sealer, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "0" } };
    expect(await recallVaultUnlock(vaultFile, vault, off)).toBeNull();
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(true);
    expect(await forgetVaultUnlock(vaultFile, off)).toBe("cleared");
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("expires: past the window it answers null and removes the record", async () => {
    const { vault, key } = await seed();
    const t0 = Date.UTC(2026, 0, 1);
    await rememberVaultUnlock(vaultFile, vault, key, { ...opts, now: () => t0 });

    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + 6 * DAY_MS })).not.toBeNull();
    b.clearRememberedUnlockCache();
    expect(await b.recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + 8 * DAY_MS })).toBeNull();
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("an expiry pushed out by editing the file does not extend a key this process already holds", async () => {
    const { vault, key } = await seed();
    const t0 = Date.UTC(2026, 0, 1);
    // Remembering leaves the unsealed key cached in THIS process.
    await rememberVaultUnlock(vaultFile, vault, key, { ...opts, now: () => t0 });
    const path = vaultUnlockPath(vaultFile);
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.expires = new Date(t0 + 12 * DAY_MS).toISOString();
    writeFileSync(path, JSON.stringify(record));

    expect(await recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + 6 * DAY_MS })).not.toBeNull();
    expect(await recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + 8 * DAY_MS })).toBeNull();
    expect(existsSync(path)).toBe(false);
    // Answered from the cache both times: the store was never asked.
    expect(sealer.unseals).toBe(0);
  });

  it("an expiry pushed out by editing the file does not extend the sealed one", async () => {
    const { vault, key } = await seed();
    const t0 = Date.UTC(2026, 0, 1);
    await rememberVaultUnlock(vaultFile, vault, key, { ...opts, now: () => t0 });
    const path = vaultUnlockPath(vaultFile);
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.expires = new Date(t0 + 12 * DAY_MS).toISOString();
    writeFileSync(path, JSON.stringify(record));

    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + 8 * DAY_MS })).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  it("a shorter window retires a record remembered under a longer one, instead of honouring its old expiry", async () => {
    // A 1.2.x record was sealed for 30 days. Once the window is 7 (the new
    // default) it promises more time than the policy grants, so its next use
    // discards it and the passphrase is asked once -- it does not stay valid
    // for the rest of its 30 days.
    const { vault, key } = await seed();
    const t0 = Date.UTC(2026, 0, 1);
    const thirty = { ...opts, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "30" } };
    await rememberVaultUnlock(vaultFile, vault, key, { ...thirty, now: () => t0 });
    const path = vaultUnlockPath(vaultFile);

    // Still honoured while the window it was made under is in force.
    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, vault, { ...thirty, now: () => t0 + DAY_MS })).not.toBeNull();
    expect(await b.rememberedUnlockLooksUsable(vaultFile, vault, { ...opts, now: () => t0 + DAY_MS })).toBe(false);

    // Under the 7-day default, a day later: refused, removed, store not asked again.
    const c = await freshProcess();
    const unsealsBefore = sealer.unseals;
    expect(await c.recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + DAY_MS })).toBeNull();
    expect(existsSync(path)).toBe(false);
    expect(sealer.unseals).toBe(unsealsBefore);
  });

  it("a record inside the current window is still honoured right up to its own expiry", async () => {
    // The window check must not cut a record SHORT: one made under the current
    // window keeps every day it was given.
    const { vault, key } = await seed();
    const t0 = Date.UTC(2026, 0, 1);
    await rememberVaultUnlock(vaultFile, vault, key, { ...opts, now: () => t0 });
    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + 1 })).not.toBeNull();
    b.clearRememberedUnlockCache();
    expect(await b.recallVaultUnlock(vaultFile, vault, { ...opts, now: () => t0 + 7 * DAY_MS - 1 })).not.toBeNull();
  });

  it("a corrupt record falls back to asking (null) instead of throwing, and is removed", async () => {
    const { vault } = await seed();
    const path = vaultUnlockPath(vaultFile);
    for (const junk of ["", "not json {", "[]", '{"version":1}', '{"version":99,"backend":"fake"}']) {
      writeFileSync(path, junk);
      const b = await freshProcess();
      await expect(b.recallVaultUnlock(vaultFile, vault, opts)).resolves.toBeNull();
      expect(existsSync(path)).toBe(false);
    }
  });

  it("a tampered blob falls back to asking instead of throwing", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const path = vaultUnlockPath(vaultFile);
    const record = JSON.parse(readFileSync(path, "utf8"));
    const inner = JSON.parse(record.blob);
    const ct = Buffer.from(inner.ciphertext, "base64");
    ct[0] ^= 0xff;
    inner.ciphertext = ct.toString("base64");
    record.blob = JSON.stringify(inner);
    writeFileSync(path, JSON.stringify(record));

    const b = await freshProcess();
    await expect(b.recallVaultUnlock(vaultFile, vault, opts)).resolves.toBeNull();
  });

  it("a record sealed by another user's store is not opened, and is asked of the store only once", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const other = fakeSealer();
    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, vault, { sealer: other, env: {} })).toBeNull();
    expect(await b.recallVaultUnlock(vaultFile, vault, { sealer: other, env: {} })).toBeNull();
    expect(other.unseals).toBe(1);
    // Not proof the record is bad (the store may just be unavailable): kept.
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(true);
  });

  it("a record from another backend is left alone", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, vault, { sealer: fakeSealer("elsewhere"), env: {} })).toBeNull();
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(true);
  });

  it("a re-keyed vault makes the remembered key stale: null, and the record is removed", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const rekeyed = (await rekeyVault(vault, key, "a new passphrase", { recovery: false })).vault;
    await saveVault(vaultFile, rekeyed);

    const b = await freshProcess();
    expect(await b.recallVaultUnlock(vaultFile, rekeyed, opts)).toBeNull();
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
    // Refused on the record's plaintext binding: the OS store is not even asked.
    expect(sealer.unseals).toBe(0);
  });

  it("a key that is not the vault's is never remembered", async () => {
    const { vault } = await seed();
    expect(await rememberVaultUnlock(vaultFile, vault, randomBytes(32), opts)).toBe(false);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("nothing is written with the feature off, or on a host with no store", async () => {
    const { vault, key } = await seed();
    expect(
      await rememberVaultUnlock(vaultFile, vault, key, { sealer, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "0" } }),
    ).toBe(false);
    expect(await rememberVaultUnlock(vaultFile, vault, key, { sealer: null, env: {} })).toBe(false);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("a store that refuses to seal leaves nothing behind and does not throw", async () => {
    const { vault, key } = await seed();
    const broken: KeySealer = {
      backend: "fake",
      seal: async () => {
        throw new Error("store unavailable");
      },
      unseal: async () => "",
    };
    await expect(rememberVaultUnlock(vaultFile, vault, key, { sealer: broken, env: {} })).resolves.toBe(false);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("a store that refuses to seal is asked once per process, not once per resolve", async () => {
    const { vault, key } = await seed();
    let seals = 0;
    const broken: KeySealer = {
      backend: "fake",
      seal: async () => {
        seals += 1;
        throw new Error("store unavailable");
      },
      unseal: async () => "",
    };
    const refusing = { sealer: broken, env: {} };
    for (let i = 0; i < 4; i++) expect(await rememberVaultUnlock(vaultFile, vault, key, refusing)).toBe(false);
    expect(seals).toBe(1);
    // What ends the memo is what ends the others: a new process (or a forget).
    clearRememberedUnlockCache();
    expect(await rememberVaultUnlock(vaultFile, vault, key, refusing)).toBe(false);
    expect(seals).toBe(2);
  });

  it("concurrent first calls seal once and leave one store item, not one per caller", async () => {
    const { vault, key } = await seed();
    const store = new Map<string, string>();
    let puts = 0;
    const run: StoreRunner = async (_cmd, args, stdin) => {
      const account = args[args.indexOf("account") + 1];
      if (args[0] === "store") {
        puts += 1;
        // Slow enough that every caller has arrived before the first is done.
        await new Promise((resolve) => setTimeout(resolve, 20));
        store.set(account, stdin);
      }
      if (args[0] === "lookup") return store.get(account) ?? "";
      if (args[0] === "clear") store.delete(account);
      return "";
    };
    const shared = { sealer: libsecretSealer(run), env: {} };
    const results = await Promise.all([1, 2, 3].map(() => rememberVaultUnlock(vaultFile, vault, key, shared)));
    expect(results).toEqual([true, true, true]);
    expect(puts).toBe(1);
    expect([...store.keys()]).toEqual([JSON.parse(readFileSync(vaultUnlockPath(vaultFile), "utf8")).ref]);
  });

  it("a second unlock in the same process does not push the expiry out", async () => {
    const { vault, key } = await seed();
    const t0 = Date.UTC(2026, 0, 1);
    await rememberVaultUnlock(vaultFile, vault, key, { ...opts, now: () => t0 });
    const before = readFileSync(vaultUnlockPath(vaultFile), "utf8");
    expect(await rememberVaultUnlock(vaultFile, vault, key, { ...opts, now: () => t0 + 10 * DAY_MS })).toBe(true);
    expect(readFileSync(vaultUnlockPath(vaultFile), "utf8")).toBe(before);
  });

  it("a record that cannot be written does not leave its wrapping key in the store", async () => {
    const { vault, key } = await seed();
    const discarded: string[] = [];
    const sealed: string[] = [];
    const tracking: KeySealer = {
      ...sealer,
      seal: (plaintext, ref) => {
        sealed.push(ref);
        return sealer.seal(plaintext, ref);
      },
      discard: async (ref) => {
        discarded.push(ref);
      },
    };
    // A directory where the record goes: the write cannot land.
    mkdirSync(vaultUnlockPath(vaultFile));
    expect(await rememberVaultUnlock(vaultFile, vault, key, { sealer: tracking, env: {} })).toBe(false);
    expect(sealed).toHaveLength(1);
    expect(discarded).toEqual(sealed);
  });

  it("the store is asked once per process, not once per resolve", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const b = await freshProcess();
    const results = await Promise.all([1, 2, 3].map(() => b.recallVaultUnlock(vaultFile, vault, opts)));
    expect(results.every((r) => r !== null)).toBe(true);
    await b.recallVaultUnlock(vaultFile, vault, opts);
    expect(sealer.unseals).toBe(1);
  });
});

describe("rememberedUnlockLooksUsable (the read-only check status and doctor make)", () => {
  it("is true for a live record bound to this vault, without asking the store", async () => {
    const { vault, key } = await seed();
    expect(await rememberedUnlockLooksUsable(vaultFile, vault, opts)).toBe(false);
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const b = await freshProcess();
    expect(await b.rememberedUnlockLooksUsable(vaultFile, vault, opts)).toBe(true);
    expect(sealer.unseals).toBe(0);
  });

  it("is false with the feature off, on a host with no store, or for another backend's record", async () => {
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    expect(
      await rememberedUnlockLooksUsable(vaultFile, vault, { sealer, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "0" } }),
    ).toBe(false);
    expect(await rememberedUnlockLooksUsable(vaultFile, vault, { sealer: null, env: {} })).toBe(false);
    expect(await rememberedUnlockLooksUsable(vaultFile, vault, { sealer: fakeSealer("elsewhere"), env: {} })).toBe(
      false,
    );
  });

  it("is false once expired or once the vault is re-keyed, and never removes the record", async () => {
    const { vault, key } = await seed();
    const t0 = Date.UTC(2026, 0, 1);
    await rememberVaultUnlock(vaultFile, vault, key, { ...opts, now: () => t0 });
    const path = vaultUnlockPath(vaultFile);
    const before = readFileSync(path, "utf8");
    expect(await rememberedUnlockLooksUsable(vaultFile, vault, { ...opts, now: () => t0 + 6 * DAY_MS })).toBe(true);
    expect(await rememberedUnlockLooksUsable(vaultFile, vault, { ...opts, now: () => t0 + 8 * DAY_MS })).toBe(false);
    const rekeyed = (await rekeyVault(vault, key, "a new passphrase", { recovery: false })).vault;
    expect(await rememberedUnlockLooksUsable(vaultFile, rekeyed, { ...opts, now: () => t0 })).toBe(false);
    // recallVaultUnlock deletes a record in either state; this must not.
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("is false for a corrupt record, which it leaves in place", async () => {
    const { vault } = await seed();
    const path = vaultUnlockPath(vaultFile);
    for (const junk of ["", "not json {", "[]", '{"version":1}']) {
      writeFileSync(path, junk);
      expect(await rememberedUnlockLooksUsable(vaultFile, vault, opts)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe(junk);
    }
  });

  it("says only 'looks': a record the store will not open still looks usable", async () => {
    // The honest limit of a check that never asks the store.
    const { vault, key } = await seed();
    await rememberVaultUnlock(vaultFile, vault, key, opts);
    const other = { sealer: fakeSealer(), env: {} };
    const b = await freshProcess();
    expect(await b.rememberedUnlockLooksUsable(vaultFile, vault, other)).toBe(true);
    expect(await b.recallVaultUnlock(vaultFile, vault, other)).toBeNull();
  });
});

describe("secrets unlock / lock (CLI)", () => {
  const io = { out: vi.fn<(s: string) => void>(), err: vi.fn<(s: string) => void>() };
  const outText = (): string => io.out.mock.calls.map((c) => c[0]).join("");
  const errText = (): string => io.err.mock.calls.map((c) => c[0]).join("");

  beforeEach(async () => {
    io.out.mockReset();
    io.err.mockReset();
    const seeded = await runSecrets(
      { action: "set", name: "gh", value: "ghp_value", passphrase: PASS, home, noRecovery: true },
      io,
    );
    expect(seeded.exitCode).toBe(0);
    lock();
    io.out.mockReset();
    io.err.mockReset();
  });

  it("unlock remembers the unlock for a later process; lock forgets it", async () => {
    const r = await runSecrets({ action: "unlock", passphrase: PASS, home, rememberOptions: opts }, io);
    expect(r.exitCode).toBe(0);
    expect(outText()).toMatch(/Vault unlocked\. This device remembers it for 7 days/);
    expect(outText()).toMatch(/yaw-mcp secrets lock/);

    const b = await freshProcess();
    const vault = (await loadVault(vaultFile)) as VaultFile;
    const key = await b.recallVaultUnlock(vaultFile, vault, opts);
    expect(key).not.toBeNull();
    expect(getSecret(vault, key as Buffer, "gh")).toBe("ghp_value");

    io.out.mockReset();
    const locked = await runSecrets({ action: "lock", home, json: true, rememberOptions: opts }, io);
    expect(locked.exitCode).toBe(0);
    expect(JSON.parse(outText())).toMatchObject({ ok: true, locked: true, remembered_unlock_cleared: true });
    const c = await freshProcess();
    expect(await c.recallVaultUnlock(vaultFile, vault, opts)).toBeNull();
  });

  it("lock in prose says it signed this device out", async () => {
    await runSecrets({ action: "unlock", passphrase: PASS, home, rememberOptions: opts }, io);
    io.out.mockReset();
    await runSecrets({ action: "lock", home, rememberOptions: opts }, io);
    expect(outText()).toMatch(/^Forgot the unlock this device remembered/);
  });

  it("unlock --json reports the window", async () => {
    const r = await runSecrets({ action: "unlock", passphrase: PASS, home, json: true, rememberOptions: opts }, io);
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(outText())).toEqual({ ok: true, unlocked: true, remembered_days: 7 });
  });

  it("a wrong passphrase remembers nothing", async () => {
    const r = await runSecrets({ action: "unlock", passphrase: "not it", home, rememberOptions: opts }, io);
    expect(r.exitCode).toBe(1);
    expect(errText()).toMatch(/wrong passphrase/);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("unlock refuses, before any passphrase, on a host with no store or with the feature off", async () => {
    const none = await runSecrets({ action: "unlock", home, rememberOptions: { sealer: null, env: {} } }, io);
    expect(none.exitCode).toBe(1);
    expect(errText()).toMatch(/no OS credential store/);
    io.err.mockReset();
    const off = await runSecrets(
      { action: "unlock", home, rememberOptions: { sealer, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "0" } } },
      io,
    );
    expect(off.exitCode).toBe(1);
    expect(errText()).toMatch(/turned off \(YAW_MCP_VAULT_REMEMBER_DAYS/);
  });

  it("unlock with no vault says how to create one", async () => {
    rmSync(vaultFile);
    const r = await runSecrets({ action: "unlock", passphrase: PASS, home, rememberOptions: opts }, io);
    expect(r.exitCode).toBe(1);
    expect(errText()).toMatch(/No vault to unlock/);
  });

  it("rotate forgets the remembered unlock", async () => {
    await runSecrets({ action: "unlock", passphrase: PASS, home, rememberOptions: opts }, io);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(true);
    const r = await runSecrets(
      { action: "rotate", passphrase: PASS, newPassphrase: "another passphrase", home, rememberOptions: opts },
      io,
    );
    expect(r.exitCode).toBe(0);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });
});

describe("platform sealers", () => {
  /** A fake `security` / `secret-tool`: remembers what was stored and records
   *  every argv so a test can assert no secret rode in one. */
  function fakeStore(): { run: StoreRunner; argv: string[]; stored: Map<string, string> } {
    const stored = new Map<string, string>();
    const argv: string[] = [];
    const run: StoreRunner = async (_cmd, args, stdin) => {
      argv.push(...args);
      // macOS: `security -i` takes the add on stdin.
      if (args[0] === "-i") {
        const m = /-a (\S+) -w (\S+)/.exec(stdin);
        if (!m) throw new Error("bad add");
        stored.set(m[1], m[2]);
        return "";
      }
      if (args[0] === "find-generic-password") {
        const v = stored.get(args[args.indexOf("-a") + 1]);
        if (v === undefined) throw new Error("exit 44");
        return `${v}\n`;
      }
      if (args[0] === "delete-generic-password") {
        stored.delete(args[args.indexOf("-a") + 1]);
        return "";
      }
      const account = args[args.indexOf("account") + 1];
      if (args[0] === "store") stored.set(account, stdin);
      if (args[0] === "lookup") {
        const v = stored.get(account);
        if (v === undefined) throw new Error("exit 1");
        return v;
      }
      if (args[0] === "clear") stored.delete(account);
      return "";
    };
    return { run, argv, stored };
  }

  for (const [name, make] of [
    ["keychain", keychainSealer],
    ["libsecret", libsecretSealer],
  ] as const) {
    it(`${name}: round-trips, keeps the wrapping key out of argv, and discard drops it`, async () => {
      const store = fakeStore();
      const s = make(store.run);
      expect(s.backend).toBe(name);
      const blob = await s.seal("the payload", "abcdef0123456789");
      const wrappingKey = store.stored.get("abcdef0123456789") as string;
      expect(wrappingKey).toMatch(/^[0-9a-f]{64}$/);
      expect(blob).not.toContain("the payload");
      expect(store.argv.join(" ")).not.toContain(wrappingKey);
      expect(await s.unseal(blob, "abcdef0123456789")).toBe("the payload");
      // Bound to its ref: the same blob under another record's id fails.
      store.stored.set("ffffffffffffffff", wrappingKey);
      await expect(s.unseal(blob, "ffffffffffffffff")).rejects.toThrow();
      await s.discard?.("abcdef0123456789");
      await expect(s.unseal(blob, "abcdef0123456789")).rejects.toThrow();
    });
  }

  it("dpapi: the data rides stdin, never argv, and powershell is addressed by its system path", async () => {
    const calls: { cmd: string; args: readonly string[]; stdin: string }[] = [];
    const run: StoreRunner = async (cmd, args, stdin) => {
      calls.push({ cmd, args, stdin });
      return `${Buffer.from("sealed").toString("base64")}\n`;
    };
    const s = dpapiSealer(run, { SystemRoot: "C:\\Windows" });
    expect(s.backend).toBe("dpapi");
    await s.seal("the payload", "abcdef0123456789");
    expect(calls[0].cmd.replace(/\\/g, "/")).toBe("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
    const payloadB64 = Buffer.from("the payload").toString("base64");
    expect(calls[0].args.join(" ")).not.toContain(payloadB64);
    expect(calls[0].args.join(" ")).not.toContain('"');
    expect(calls[0].stdin).toContain(payloadB64);
    await expect(dpapiSealer(async () => "", {}).seal("x", "abcdef0123456789")).rejects.toThrow();
  });

  it("libsecret: secret-tool is addressed by an absolute path, never a bare name for PATH to resolve", async () => {
    const cmds: string[] = [];
    const store = fakeStore();
    const run: StoreRunner = (cmd, args, stdin) => {
      cmds.push(cmd);
      return store.run(cmd, args, stdin);
    };
    for (const s of [libsecretSealer(run), libsecretSealer(run, "/usr/local/bin/secret-tool")]) {
      const blob = await s.seal("the payload", "abcdef0123456789");
      await s.unseal(blob, "abcdef0123456789");
      await s.discard?.("abcdef0123456789");
    }
    expect(cmds).toEqual([
      "/usr/bin/secret-tool",
      "/usr/bin/secret-tool",
      "/usr/bin/secret-tool",
      "/usr/local/bin/secret-tool",
      "/usr/local/bin/secret-tool",
      "/usr/local/bin/secret-tool",
    ]);
  });

  it("picks a store per platform, and none on a Linux box with no session bus or no secret-tool", () => {
    const bus = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
    const installed = (path: string): boolean => path === "/usr/bin/secret-tool";
    expect(platformSealer("win32", {})?.backend).toBe("dpapi");
    expect(platformSealer("darwin", {})?.backend).toBe("keychain");
    expect(platformSealer("linux", bus, installed)?.backend).toBe("libsecret");
    expect(platformSealer("linux", {}, installed)).toBeNull();
    // A session bus but no secret-tool: no sealer, so nothing downstream
    // promises to remember (rememberedUnlockDays) and nothing is spawned.
    const probed: string[] = [];
    const absent = (path: string): boolean => {
      probed.push(path);
      return false;
    };
    expect(platformSealer("linux", bus, absent)).toBeNull();
    // Only fixed system locations are ever considered.
    expect(probed).toEqual(["/usr/bin/secret-tool", "/bin/secret-tool", "/usr/local/bin/secret-tool"]);
    expect(platformSealer("freebsd", {})).toBeNull();
  });

  it("linux: the search for secret-tool stops at the first one found", () => {
    const bus = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
    const order: string[] = [];
    platformSealer("linux", bus, (path) => {
      order.push(path);
      return path === "/bin/secret-tool";
    });
    // Stops at the first hit: /usr/local/bin is not probed after /bin matched.
    expect(order).toEqual(["/usr/bin/secret-tool", "/bin/secret-tool"]);
  });
  // The real DPAPI round trip lives in vault-remember-dpapi.test.ts, which
  // runs serialized (vitest.config.ts): it spawns powershell.exe against a
  // deadline.
});
