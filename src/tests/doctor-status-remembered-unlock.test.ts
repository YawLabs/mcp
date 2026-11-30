// `yaw-mcp status` and `yaw-mcp doctor` against a REMEMBERED unlock
// (vault-remember.ts): the broker opens such a vault with no passphrase in its
// env (upstream.ts unlockForResolve), so neither command may call it locked
// or predict refused spawns -- and neither may touch the record while looking.
//
// The suite runs with YAW_MCP_VAULT_REMEMBER_DAYS=0, so every env here turns
// the feature on explicitly. The record is written through a test-held sealer
// that carries the host backend's NAME: both commands only compare that name
// (they never ask the OS store), so no real store is involved.

import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../doctor-cmd.js";
import { BUNDLES_FILENAME } from "../local-bundles.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { decryptEntry, encryptEntry, type KdfParams, setDefaultKdfForTesting } from "../secrets-crypto.js";
import { createVaultV3, lock, rekeyVault, saveVault, setSecret, unlock, vaultPath } from "../secrets-vault.js";
import { collectStatus, runStatus } from "../status-cmd.js";
import {
  clearRememberedUnlockCache,
  type KeySealer,
  platformSealer,
  rememberVaultUnlock,
  vaultUnlockPath,
} from "../vault-remember.js";

const FAST_KDF: KdfParams = { N: 1024, r: 8, p: 1 };
const PASS = "correct horse battery";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Feature on; the bus address is what makes Linux count as having a store. */
const ON: NodeJS.ProcessEnv = {
  YAW_MCP_VAULT_REMEMBER_DAYS: "30",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/yaw-mcp-test",
};
const OFF: NodeJS.ProcessEnv = { ...ON, YAW_MCP_VAULT_REMEMBER_DAYS: "0" };
const HOST_BACKEND = platformSealer(process.platform, ON)?.backend ?? null;

const oamNotInstalled = () => ({
  bin: null,
  binPath: null,
  version: null,
  belowMin: false,
  failure: null,
  failureDetail: null,
});

/** Every file under `root` as `relative path -> "size:mtimeMs"`. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const st = statSync(full);
      out[relative(root, full)] = `${st.size}:${st.mtimeMs}`;
    }
  };
  walk(root);
  return out;
}

// A host this module knows no store for remembers nothing; there is no
// "remembered" state to report there.
describe.skipIf(HOST_BACKEND === null)("status and doctor with a remembered unlock", () => {
  let home: string;
  let vaultFile: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-remembered-")));
    vaultFile = vaultPath(home);
    mkdirSync(dirname(vaultFile), { recursive: true });
    lock();
    clearRememberedUnlockCache();
    setDefaultKdfForTesting(FAST_KDF);
    writeFileSync(
      join(home, CONFIG_DIRNAME, BUNDLES_FILENAME),
      JSON.stringify({
        version: 1,
        servers: [
          { id: "gh-id", name: "GitHub", namespace: "gh", type: "local", command: "npx", env: { T: "${secret:gh}" } },
        ],
      }),
    );
  });

  afterEach(() => {
    lock();
    clearRememberedUnlockCache();
    setDefaultKdfForTesting(null);
    rmSync(home, { recursive: true, force: true });
  });

  /** A v3 vault holding `gh`, saved; with `remember`, an unlock record for it
   *  dated `at`. With `rekeyAfter`, the vault is re-keyed once the record is
   *  written, which is what makes a record stale. */
  async function seed(o: { remember: boolean; at?: number; rekeyAfter?: boolean }): Promise<void> {
    const built = await createVaultV3(PASS, { recovery: false });
    const key = await unlock(built.vault, PASS);
    const vault = setSecret(built.vault, key, "gh", "ghp_value");
    await saveVault(vaultFile, vault);
    if (o.remember) {
      const k = randomBytes(32);
      const sealer: KeySealer = {
        backend: HOST_BACKEND as string,
        seal: async (plaintext, ref) => JSON.stringify(encryptEntry(plaintext, k, ref)),
        unseal: async (blob, ref) => decryptEntry(JSON.parse(blob), k, ref),
      };
      const at = o.at;
      const stored = await rememberVaultUnlock(vaultFile, vault, key, {
        sealer,
        env: ON,
        ...(at === undefined ? {} : { now: () => at }),
      });
      expect(stored).toBe(true);
    }
    if (o.rekeyAfter)
      await saveVault(vaultFile, (await rekeyVault(vault, key, "another one", { recovery: false })).vault);
    lock();
    clearRememberedUnlockCache();
  }

  const status = (env: NodeJS.ProcessEnv) => collectStatus({ home, cwd: home, env });

  async function statusText(env: NodeJS.ProcessEnv): Promise<string> {
    const out: string[] = [];
    await runStatus({ home, cwd: home, env, out: (s) => out.push(s), err: () => undefined });
    return out.join("");
  }

  async function doctor(env: NodeJS.ProcessEnv, json: boolean): Promise<string> {
    const out: string[] = [];
    const r = await runDoctor({
      cwd: home,
      home,
      env,
      os: "linux",
      out: (s) => out.push(s),
      json,
      skipRegistryCheck: true,
      oamProbe: oamNotInstalled,
    });
    return json ? r.lines[0] : out.join("");
  }

  const doctorVault = async (env: NodeJS.ProcessEnv) => JSON.parse(await doctor(env, true)).vault;

  // --- status -------------------------------------------------------------

  it("status: a vault with a remembered unlock is not locked, and names the source", async () => {
    await seed({ remember: true });
    expect((await status(ON)).vault).toEqual({
      path: vaultFile,
      exists: true,
      locked: false,
      passphraseInEnv: false,
      unlockSource: "remembered",
    });
    const text = await statusText(ON);
    expect(text).toMatch(/^vault: +present, no passphrase in this env; an unlock is remembered/m);
    expect(text).not.toMatch(/\(locked\)/);
  });

  it("status: no record, the feature off, an expired record or a re-keyed vault all stay locked", async () => {
    await seed({ remember: false });
    expect((await status(ON)).vault).toMatchObject({ locked: true, unlockSource: "none" });
    expect(await statusText(ON)).toMatch(/^vault: +present, no passphrase in this env \(locked\)$/m);

    await seed({ remember: true });
    expect((await status(OFF)).vault).toMatchObject({ locked: true, unlockSource: "none" });

    await seed({ remember: true, at: Date.now() - 31 * DAY_MS });
    expect((await status(ON)).vault).toMatchObject({ locked: true, unlockSource: "none" });

    await seed({ remember: true, rekeyAfter: true });
    expect((await status(ON)).vault).toMatchObject({ locked: true, unlockSource: "none" });
  });

  it("status: a passphrase in the env is the source even beside a record, and no vault has none", async () => {
    await seed({ remember: true });
    expect((await status({ ...ON, YAW_MCP_VAULT_PASSPHRASE: PASS })).vault).toMatchObject({
      locked: false,
      passphraseInEnv: true,
      unlockSource: "env",
    });
    rmSync(vaultFile);
    // A record with no vault beside it is nothing to open.
    expect((await status(ON)).vault).toMatchObject({ exists: false, locked: false, unlockSource: "none" });
  });

  // --- doctor -------------------------------------------------------------

  it("doctor: a remembered unlock is reported, and no spawn refusal is predicted", async () => {
    await seed({ remember: true });
    // passphraseSet keeps its meaning (the env var), so it stays false.
    expect(await doctorVault(ON)).toMatchObject({ passphraseSet: false, unlockSource: "remembered" });
    const text = await doctor(ON, false);
    expect(text).toMatch(/passphrase: not set in this environment -- an unlock is remembered on this device/);
    expect(text).toContain("gh: ${secret:gh}");
    expect(text).not.toMatch(/TO START OR CONNECT/);
  });

  it("doctor: with nothing remembered the note stands, and its remedy names `secrets unlock` too", async () => {
    await seed({ remember: false });
    expect(await doctorVault(ON)).toMatchObject({ passphraseSet: false, unlockSource: "none" });
    const text = await doctor(ON, false);
    expect(text).toMatch(/^ {2}passphrase: not set in this environment$/m);
    expect(text).toMatch(/TO START OR CONNECT while the vault is locked/);
    expect(text).toContain("`yaw-mcp secrets unlock`");
    expect(text).toContain("YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's OWN env");
  });

  it("doctor: a record the broker would not use (feature off, expired, re-keyed) is not counted", async () => {
    await seed({ remember: true });
    expect(await doctorVault(OFF)).toMatchObject({ unlockSource: "none" });
    expect(await doctor(OFF, false)).toMatch(/TO START OR CONNECT/);

    await seed({ remember: true, at: Date.now() - 31 * DAY_MS });
    expect(await doctorVault(ON)).toMatchObject({ unlockSource: "none" });

    await seed({ remember: true, rekeyAfter: true });
    expect(await doctorVault(ON)).toMatchObject({ unlockSource: "none" });
    expect(await doctor(ON, false)).toMatch(/TO START OR CONNECT/);
  });

  it("doctor: a passphrase in the env is the source even beside a record", async () => {
    await seed({ remember: true });
    expect(await doctorVault({ ...ON, YAW_MCP_VAULT_PASSPHRASE: PASS })).toMatchObject({
      passphraseSet: true,
      passphraseUnlocks: true,
      unlockSource: "env",
    });
  });

  // --- read-only ----------------------------------------------------------

  it("neither command creates, refreshes or deletes the record -- a live, expired or stale one", async () => {
    const cases = [
      { remember: true },
      { remember: true, at: Date.now() - 31 * DAY_MS },
      { remember: true, rekeyAfter: true },
    ];
    for (const c of cases) {
      await seed(c);
      const before = snapshot(home);
      expect(Object.keys(before)).toContain(relative(home, vaultUnlockPath(vaultFile)));
      await status(ON);
      await statusText(ON);
      await doctor({ ...ON, YAW_MCP_READONLY_DIAGNOSTICS: "1" }, true);
      await doctor({ ...ON, YAW_MCP_READONLY_DIAGNOSTICS: "1" }, false);
      expect(snapshot(home)).toEqual(before);
    }
    // And with no record at all, none appears.
    rmSync(vaultUnlockPath(vaultFile));
    const bare = snapshot(home);
    await status(ON);
    await doctor({ ...ON, YAW_MCP_READONLY_DIAGNOSTICS: "1" }, true);
    expect(snapshot(home)).toEqual(bare);
  });
});
