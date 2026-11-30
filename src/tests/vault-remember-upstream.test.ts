// The remembered unlock through the server-side reader (upstream.ts): a
// passphrase typed in ONE session lets a LATER session resolve
// `${secret:...}` refs with no passphrase at all.
//
// Real vault, real upstream.ts, real vault-remember.ts. Mocked: vaultPath
// (a temp file), the audit writer, and the two vault-remember entry points
// upstream calls -- only to hand them a test sealer and env, since upstream
// passes none (the suite itself runs with the feature off; vitest.config.ts).
// The last describe hands them the sealer ONLY, so upstream's own no-options
// read of process.env is what decides.
//
// upstream does not wait for the record to be written, so a case that looks
// at the record waits for `lastRemember` itself.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeySealer, RememberOptions } from "../vault-remember.js";

let vaultFile = "";
let rememberOpts: RememberOptions = {};
let lastRemember: Promise<boolean> | null = null;

vi.mock("../secrets-vault.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secrets-vault.js")>();
  // unlock passes straight through; wrapped so a case can count the KDF runs
  // upstream asks for.
  return { ...actual, vaultPath: vi.fn(() => vaultFile), unlock: vi.fn(actual.unlock) };
});

vi.mock("../secrets-audit.js", () => ({
  appendAuditEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../vault-remember.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vault-remember.js")>();
  return {
    ...actual,
    recallVaultUnlock: (path: string, vault: Parameters<typeof actual.recallVaultUnlock>[1]) =>
      actual.recallVaultUnlock(path, vault, rememberOpts),
    rememberVaultUnlock: (path: string, vault: Parameters<typeof actual.rememberVaultUnlock>[1], key: Buffer) => {
      lastRemember = actual.rememberVaultUnlock(path, vault, key, rememberOpts);
      return lastRemember;
    },
  };
});

import { decryptEntry, encryptEntry, type KdfParams, setDefaultKdfForTesting } from "../secrets-crypto.js";
import { createVaultV3, lock, rekeyVault, saveVault, setSecret, unlock, type VaultFile } from "../secrets-vault.js";
import {
  clearSessionVaultPassphrase,
  resolveServerEnv,
  setSessionVaultPassphrase,
  VaultPassphraseRequiredError,
} from "../upstream.js";
import { clearRememberedUnlockCache, forgetVaultUnlock, vaultUnlockPath } from "../vault-remember.js";

const FAST_KDF: KdfParams = { N: 1024, r: 8, p: 1 };
const PASS = "correct horse battery";
const REF_ENV = { TOKEN: "${secret:gh}" };

let home: string;
let sealer: KeySealer;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-mcp-remember-upstream-"));
  vaultFile = join(home, ".yaw-mcp", "secrets.json");
  mkdirSync(dirname(vaultFile), { recursive: true });
  const k = randomBytes(32);
  sealer = {
    backend: "fake",
    seal: async (plaintext, ref) => JSON.stringify(encryptEntry(plaintext, k, ref)),
    unseal: async (blob, ref) => decryptEntry(JSON.parse(blob), k, ref),
  };
  rememberOpts = { sealer, env: {} };
  lastRemember = null;
  lock();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(FAST_KDF);
  vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", undefined);
});

afterEach(() => {
  clearSessionVaultPassphrase();
  lock();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(null);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function seed(): Promise<VaultFile> {
  const built = await createVaultV3(PASS, { recovery: false });
  const dek = await unlock(built.vault, PASS);
  const vault = setSecret(built.vault, dek, "gh", "ghp_value");
  dek.fill(0);
  lock();
  await saveVault(vaultFile, vault);
  return vault;
}

/** Everything a yaw-mcp process holds in memory, gone: the next resolve is
 *  what a newly started session would do. */
function newSession(): void {
  clearSessionVaultPassphrase();
  lock();
  clearRememberedUnlockCache();
}

describe("resolveServerEnv with a remembered unlock", () => {
  it("with nothing remembered, a session with no passphrase is asked for one", async () => {
    await seed();
    const err = await resolveServerEnv(REF_ENV, "gh").catch((e) => e);
    expect(err).toBeInstanceOf(VaultPassphraseRequiredError);
    expect((err as VaultPassphraseRequiredError).reason).toBe("missing");
  });

  it("a passphrase typed in one session unlocks the next session without one", async () => {
    await seed();
    setSessionVaultPassphrase(PASS);
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
    expect(await lastRemember).toBe(true);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(true);

    newSession();
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
  });

  it("a WRONG typed passphrase remembers nothing", async () => {
    await seed();
    setSessionVaultPassphrase("not it");
    await expect(resolveServerEnv(REF_ENV, "gh")).rejects.toBeInstanceOf(VaultPassphraseRequiredError);
    expect(lastRemember).toBeNull();
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("YAW_MCP_VAULT_PASSPHRASE alone does not write a record", async () => {
    await seed();
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", PASS);
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
    expect(lastRemember).toBeNull();
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("after a lock (forget), the next session is asked again", async () => {
    await seed();
    setSessionVaultPassphrase(PASS);
    await resolveServerEnv(REF_ENV, "gh");
    await lastRemember;
    newSession();
    expect(await forgetVaultUnlock(vaultFile, rememberOpts)).toBe("cleared");

    const err = await resolveServerEnv(REF_ENV, "gh").catch((e) => e);
    expect(err).toBeInstanceOf(VaultPassphraseRequiredError);
    expect((err as VaultPassphraseRequiredError).reason).toBe("missing");
  });

  it("a corrupt record is a prompt, not a crash", async () => {
    await seed();
    writeFileSync(vaultUnlockPath(vaultFile), "{ this is not json");
    const err = await resolveServerEnv(REF_ENV, "gh").catch((e) => e);
    expect(err).toBeInstanceOf(VaultPassphraseRequiredError);
    expect((err as VaultPassphraseRequiredError).reason).toBe("missing");
  });

  it("a vault re-keyed since is a prompt: the remembered key is stale", async () => {
    const vault = await seed();
    setSessionVaultPassphrase(PASS);
    await resolveServerEnv(REF_ENV, "gh");
    await lastRemember;
    newSession();

    const key = await unlock(vault, PASS);
    const rekeyed = (await rekeyVault(vault, key, "a new passphrase", { recovery: false })).vault;
    await saveVault(vaultFile, rekeyed);
    lock();

    const err = await resolveServerEnv(REF_ENV, "gh").catch((e) => e);
    expect(err).toBeInstanceOf(VaultPassphraseRequiredError);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("a stale YAW_MCP_VAULT_PASSPHRASE does not outrank a remembered unlock", async () => {
    await seed();
    setSessionVaultPassphrase(PASS);
    await resolveServerEnv(REF_ENV, "gh");
    await lastRemember;
    newSession();

    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", "an old passphrase");
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
  });

  it("a stale YAW_MCP_VAULT_PASSPHRASE masked by a remembered unlock is warned about once, and derived once", async () => {
    await seed();
    setSessionVaultPassphrase(PASS);
    await resolveServerEnv(REF_ENV, "gh");
    await lastRemember;
    newSession();

    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", "an old passphrase");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", "warn");
    vi.mocked(unlock).mockClear();
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      for (let i = 0; i < 3; i++) {
        await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
      }
    } finally {
      spy.mockRestore();
    }
    const warnings = written.filter((line) => line.includes("YAW_MCP_VAULT_PASSPHRASE"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/stale or wrong/);
    expect(warnings[0]).toMatch(/remembers was used instead/);
    expect(written.join("")).not.toContain("an old passphrase");
    // The wrong passphrase went through the KDF once, not once per resolve.
    expect(vi.mocked(unlock)).toHaveBeenCalledTimes(1);
  });

  it("once the remembered unlock is gone, the same stale passphrase is a prompt again", async () => {
    await seed();
    setSessionVaultPassphrase(PASS);
    await resolveServerEnv(REF_ENV, "gh");
    await lastRemember;
    newSession();

    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", "an old passphrase");
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
    expect(await forgetVaultUnlock(vaultFile, rememberOpts)).toBe("cleared");
    const err = await resolveServerEnv(REF_ENV, "gh").catch((e) => e);
    expect(err).toBeInstanceOf(VaultPassphraseRequiredError);
    expect((err as VaultPassphraseRequiredError).reason).toBe("invalid");
  });

  it("does not make the resolve wait on the store, and asks a store that hangs only once", async () => {
    await seed();
    let seals = 0;
    rememberOpts = {
      sealer: {
        backend: "fake",
        seal: () => {
          seals += 1;
          return new Promise<string>(() => undefined);
        },
        unseal: async () => "",
      },
      env: {},
    };
    setSessionVaultPassphrase(PASS);
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
    await vi.waitFor(() => expect(seals).toBe(1));
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(seals).toBe(1);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("a store that refuses does not fail the resolve, and is asked only once", async () => {
    await seed();
    let seals = 0;
    rememberOpts = {
      sealer: {
        backend: "fake",
        seal: async () => {
          seals += 1;
          throw new Error("store unavailable");
        },
        unseal: async () => "",
      },
      env: {},
    };
    setSessionVaultPassphrase(PASS);
    for (let i = 0; i < 3; i++) {
      await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
      expect(await lastRemember).toBe(false);
    }
    expect(seals).toBe(1);
  });
});

// The suite pins YAW_MCP_VAULT_REMEMBER_DAYS=0 (vitest.config.ts) and the
// cases above replace the env outright, so neither says what upstream does
// with the variable it actually reads. Here only the sealer is injected.
describe("resolveServerEnv reads YAW_MCP_VAULT_REMEMBER_DAYS from the process env", () => {
  beforeEach(() => {
    rememberOpts = { sealer };
  });

  /** One session types the passphrase; is the next one asked? */
  async function nextSessionIsAsked(): Promise<boolean> {
    await seed();
    setSessionVaultPassphrase(PASS);
    await expect(resolveServerEnv(REF_ENV, "gh")).resolves.toEqual({ TOKEN: "ghp_value" });
    await lastRemember;
    newSession();
    const outcome = await resolveServerEnv(REF_ENV, "gh").catch((e) => e);
    return outcome instanceof VaultPassphraseRequiredError;
  }

  it("unset: on by default -- a typed passphrase carries into the next session", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", undefined);
    expect(await nextSessionIsAsked()).toBe(false);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(true);
  });

  it("a number of days: on", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", "7");
    expect(await nextSessionIsAsked()).toBe(false);
  });

  it("0: nothing is written and the next session is asked", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", "0");
    expect(await nextSessionIsAsked()).toBe(true);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("an unreadable value is OFF, not the default", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", "off");
    expect(await nextSessionIsAsked()).toBe(true);
    expect(existsSync(vaultUnlockPath(vaultFile))).toBe(false);
  });

  it("0 also stops a record an earlier session left from being read", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", undefined);
    expect(await nextSessionIsAsked()).toBe(false);
    newSession();
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", "0");
    await expect(resolveServerEnv(REF_ENV, "gh")).rejects.toBeInstanceOf(VaultPassphraseRequiredError);
  });
});
