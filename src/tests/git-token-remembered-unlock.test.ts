// A git token secret read through a remembered unlock (vault-remember.ts):
// `add --git --git-token-secret`, `update` and `sidecars install` open the
// vault the way the broker does, so a device signed in with `yaw-mcp secrets
// unlock` (or by a passphrase typed at an earlier command's prompt) is not
// asked again, and a stale YAW_MCP_VAULT_PASSPHRASE does not outrank it.
//
// Real vault, real git-source.ts, real vault-remember.ts. Mocked: the three
// vault-remember entry points git-source calls, only to hand them a test
// sealer and env -- git-source passes none, and the suite itself runs with
// the feature off (vitest.config.ts).

import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeySealer, RememberOptions } from "../vault-remember.js";

let rememberOpts: RememberOptions = {};

vi.mock("../vault-remember.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vault-remember.js")>();
  return {
    ...actual,
    recallVaultUnlock: (path: string, vault: Parameters<typeof actual.recallVaultUnlock>[1]) =>
      actual.recallVaultUnlock(path, vault, rememberOpts),
    rememberVaultUnlock: (path: string, vault: Parameters<typeof actual.rememberVaultUnlock>[1], key: Buffer) =>
      actual.rememberVaultUnlock(path, vault, key, rememberOpts),
    rememberedUnlockDays: () => actual.rememberedUnlockDays(rememberOpts),
  };
});

import { lockedVaultRemedy, parseGitSpec, prepareGit } from "../git-source.js";
import { decryptEntry, encryptEntry, type KdfParams, setDefaultKdfForTesting } from "../secrets-crypto.js";
import { createVaultV3, lock, saveVault, setSecret, unlock, type VaultFile, vaultPath } from "../secrets-vault.js";
import { clearSessionVaultPassphrase } from "../upstream.js";
import { clearRememberedUnlockCache, rememberVaultUnlock, vaultUnlockPath } from "../vault-remember.js";

const FAST_KDF: KdfParams = { N: 1024, r: 8, p: 1 };
const PASS = "correct horse battery";
const HTTPS = "https://git.example/acme/x.git";

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-git-remember-")));
  const k = randomBytes(32);
  const sealer: KeySealer = {
    backend: "fake",
    seal: async (plaintext, ref) => JSON.stringify(encryptEntry(plaintext, k, ref)),
    unseal: async (blob, ref) => decryptEntry(JSON.parse(blob), k, ref),
  };
  rememberOpts = { sealer, env: {} };
  lock();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(FAST_KDF);
  vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", undefined);
});

afterEach(() => {
  lock();
  clearSessionVaultPassphrase();
  clearRememberedUnlockCache();
  setDefaultKdfForTesting(null);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function seed(): Promise<VaultFile> {
  const built = await createVaultV3(PASS, { recovery: false });
  const dek = await unlock(built.vault, PASS);
  const vault = setSecret(built.vault, dek, "GH_READ", "ghp_vaultvalue");
  dek.fill(0);
  lock();
  await saveVault(vaultPath(home), vault);
  return vault;
}

/** Remember an unlock as `yaw-mcp secrets unlock` would. */
async function signIn(vault: VaultFile): Promise<void> {
  const key = await unlock(vault, PASS);
  expect(await rememberVaultUnlock(vaultPath(home), vault, key)).toBe(true);
  key.fill(0);
  lock();
  clearRememberedUnlockCache();
}

async function prepare(interactive = false, ask?: () => Promise<string | null | "cancelled">) {
  const p = parseGitSpec(HTTPS);
  if (!p.ok) throw new Error(p.error);
  return prepareGit(p.spec, "GH_READ", {
    home,
    env: {},
    interactive,
    warn: () => {},
    ...(ask ? { askPassphrase: ask } : {}),
  });
}

describe("git token secret and the remembered unlock", () => {
  it("reads the token from a remembered unlock with no passphrase anywhere", async () => {
    await signIn(await seed());
    const r = await prepare();
    if (!r.ok) throw new Error(r.message);
    expect(r.run.token?.value).toBe("ghp_vaultvalue");
  });

  it("does not ask on an interactive run when an unlock is remembered", async () => {
    await signIn(await seed());
    const ask = vi.fn(async () => PASS);
    const r = await prepare(true, ask);
    expect(r.ok).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it("a stale YAW_MCP_VAULT_PASSPHRASE does not outrank the remembered unlock", async () => {
    await signIn(await seed());
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", "stale-wrong-passphrase");
    const r = await prepare();
    if (!r.ok) throw new Error(r.message);
    expect(r.run.token?.value).toBe("ghp_vaultvalue");
  });

  it("a wrong YAW_MCP_VAULT_PASSPHRASE with nothing remembered still fails", async () => {
    await seed();
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", "stale-wrong-passphrase");
    const r = await prepare();
    expect(r).toMatchObject({ ok: false, exitCode: 1 });
  });

  it("a passphrase typed at the prompt is remembered, so the next command does not ask", async () => {
    await seed();
    const first = await prepare(true, async () => PASS);
    expect(first.ok).toBe(true);
    expect(existsSync(vaultUnlockPath(vaultPath(home)))).toBe(true);
    // A new process: nothing in memory, no prompt available.
    lock();
    clearSessionVaultPassphrase();
    clearRememberedUnlockCache();
    const second = await prepare(false);
    if (!second.ok) throw new Error(second.message);
    expect(second.run.token?.value).toBe("ghp_vaultvalue");
  });

  it("a locked vault names `secrets unlock` only where this host can remember an unlock", async () => {
    await seed();
    const r = await prepare();
    if (r.ok) throw new Error("expected a locked vault");
    expect(r.message).toContain(
      "Run `yaw-mcp secrets unlock` once so this device remembers the unlock, or set YAW_MCP_VAULT_PASSPHRASE for this command.",
    );
    // No OS store, or remembering off: `secrets unlock` would refuse.
    for (const opts of [
      { sealer: null, env: {} },
      { sealer: rememberOpts.sealer, env: { YAW_MCP_VAULT_REMEMBER_DAYS: "0" } },
    ]) {
      rememberOpts = opts;
      expect(lockedVaultRemedy("where yaw-mcp runs")).toBe("Set YAW_MCP_VAULT_PASSPHRASE where yaw-mcp runs");
    }
  });

  it("an env passphrase is never remembered", async () => {
    await seed();
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", PASS);
    const r = await prepare(true, async () => PASS);
    expect(r.ok).toBe(true);
    expect(existsSync(vaultUnlockPath(vaultPath(home)))).toBe(false);
  });
});
