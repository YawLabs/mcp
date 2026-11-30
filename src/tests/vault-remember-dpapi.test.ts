// The remembered unlock against the REAL Windows store: DPAPI through
// powershell.exe, no fake sealer. Windows only (skipped elsewhere).
//
// In the "timing" project (vitest.config.ts): every seal and unseal starts a
// powershell.exe and waits on it against vault-remember.ts's store deadline,
// and under the parallel run's CPU oversubscription that start alone was
// measured past the deadline.

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type KdfParams, setDefaultKdfForTesting } from "../secrets-crypto.js";
import { createVaultV3, getSecret, lock, saveVault, setSecret, unlock, vaultPath } from "../secrets-vault.js";
import {
  clearRememberedUnlockCache,
  dpapiSealer,
  type RememberOptions,
  rememberVaultUnlock,
  vaultUnlockPath,
} from "../vault-remember.js";

const FAST_KDF: KdfParams = { N: 1024, r: 8, p: 1 };
const PASS = "correct horse battery";

let home: string;
let vaultFile: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-mcp-remember-dpapi-"));
  vaultFile = vaultPath(home);
  mkdirSync(dirname(vaultFile), { recursive: true });
  lock();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(FAST_KDF);
});

afterEach(() => {
  lock();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(null);
  vi.resetModules();
  rmSync(home, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("remembered unlock on real DPAPI", () => {
  // Each seal and unseal is its own powershell.exe process, so a round trip
  // IS "sealed by one process, opened by another".
  it("a blob sealed by one process is opened by another, and only under its own ref", async () => {
    const s = dpapiSealer();
    const payload = JSON.stringify({ key: randomBytes(32).toString("base64") });
    const blob = await s.seal(payload, "abcdef0123456789");
    expect(blob).not.toContain(Buffer.from(payload).toString("base64").slice(0, 24));
    expect(await s.unseal(blob, "abcdef0123456789")).toBe(payload);
    await expect(s.unseal(blob, "0000000000000000")).rejects.toThrow();
  }, 90_000);

  it("remember in one process, recall in a fresh one, forget", async () => {
    const built = await createVaultV3(PASS, { recovery: false });
    const key = await unlock(built.vault, PASS);
    const vault = setSecret(built.vault, key, "gh", "ghp_value");
    lock();
    await saveVault(vaultFile, vault);

    // No sealer injected: the platform's own.
    const real: RememberOptions = { env: {} };
    expect(await rememberVaultUnlock(vaultFile, vault, key, real)).toBe(true);
    const record = readFileSync(vaultUnlockPath(vaultFile), "utf8");
    expect(JSON.parse(record).backend).toBe("dpapi");
    expect(record).not.toContain(key.toString("base64"));

    vi.resetModules();
    const b = await import("../vault-remember.js");
    const recalled = await b.recallVaultUnlock(vaultFile, vault, real);
    expect(recalled).not.toBeNull();
    expect(getSecret(vault, recalled as Buffer, "gh")).toBe("ghp_value");

    expect(await b.forgetVaultUnlock(vaultFile, real)).toBe("cleared");
    vi.resetModules();
    const c = await import("../vault-remember.js");
    expect(await c.recallVaultUnlock(vaultFile, vault, real)).toBeNull();
  }, 90_000);
});
