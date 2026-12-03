// server.ts fixes from the vault-key full pass:
//   * a passphrase the vault gives nothing to check against is neither stored
//     nor latched (and the user is told why);
//   * mcp_connect_secrets reports the vault's own state instead of reading an
//     unreadable vault as an empty one;
//   * shutdown() locks secrets-vault's cached derived key;
//   * a verified passphrase that later stops working reads as a re-keyed
//     vault, without the activation-failure penalty;
//   * refusals name the map the refs live in (headers for a remote server).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../sidecar-refresh.js", () => ({
  maybeRefreshSidecars: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../upstream.js", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    connectToUpstream: vi.fn(),
    disconnectFromUpstream: vi.fn(async (c: UpstreamConnection) => {
      c.status = "disconnected";
    }),
    // The real one reads the developer's ~/.yaw-mcp/secrets.json.
    verifyVaultPassphrase: vi.fn(),
  };
});

vi.mock("../secrets-vault.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secrets-vault.js")>();
  return { ...actual, loadVault: vi.fn(actual.loadVault), lock: vi.fn(actual.lock) };
});

vi.mock("../secret-entry-page.js", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    openSecretEntryPage: vi.fn(async () => {
      throw new Error("fake the page (priv.openSecretPage)");
    }),
    openInSystemBrowser: vi.fn(async () => {
      throw new Error("fake the browser (priv.openBrowser)");
    }),
  };
});

import type { SecretEntryPageOptions } from "../secret-entry-page.js";
import { loadVault, lock } from "../secrets-vault.js";
import { ConnectServer, MAX_VAULT_PASSPHRASE_PROMPTS } from "../server.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";
import {
  clearSessionVaultPassphrase,
  connectToUpstream,
  VaultPassphraseRequiredError,
  vaultPassphrase,
  verifyVaultPassphrase,
} from "../upstream.js";

function makeServerConfig(overrides: Partial<UpstreamServerConfig> = {}): UpstreamServerConfig {
  return {
    id: "1",
    name: "Test Server",
    namespace: "test",
    type: "local",
    command: "echo",
    isActive: true,
    ...overrides,
  };
}

function makeConnection(namespace: string, tools: string[] = []): UpstreamConnection {
  return {
    config: makeServerConfig({ namespace, name: namespace }),
    client: { callTool: vi.fn(), close: vi.fn() } as any,
    transport: {} as any,
    tools: tools.map((name) => ({ name, namespacedName: `${namespace}_${name}`, inputSchema: { type: "object" } })),
    resources: [],
    prompts: [],
    health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, resultBytesUpstream: 0, resultBytesDownstream: 0 },
    status: "connected",
  } as UpstreamConnection;
}

function vaultError(
  namespace: string,
  reason: "missing" | "invalid" = "missing",
  subject = "server env",
  keys = ["GITHUB_TOKEN"],
): VaultPassphraseRequiredError {
  return new VaultPassphraseRequiredError(`vault locked (${reason})`, namespace, keys, reason, subject);
}

/** Fake masked-entry pages: the i-th page opened submits entries[i]. */
function passphrasePages(priv: any, ...entries: string[]): void {
  let n = 0;
  priv.openSecretPage = vi.fn(async (_opts: SecretEntryPageOptions) => {
    const entry = entries[n++];
    return {
      url: `http://127.0.0.1:5555/${String(n).repeat(64)}`,
      elicitationId: `elicit-${n}`,
      result: Promise.resolve(
        entry === undefined
          ? { kind: "expired" as const }
          : { kind: "submitted" as const, values: { passphrase: entry } },
      ),
      close: vi.fn(),
    };
  });
  priv.openBrowser = vi.fn().mockResolvedValue(true);
}

let server: ConnectServer;
let priv: any;

beforeEach(() => {
  vi.mocked(connectToUpstream).mockReset();
  vi.mocked(verifyVaultPassphrase).mockReset().mockResolvedValue("verified");
  vi.mocked(lock).mockClear();
  vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", undefined);
  server = new ConnectServer();
  priv = server as any;
  priv.config = { servers: [makeServerConfig({ namespace: "gh", name: "GitHub" })], configVersion: "v1" };
  priv.server.getClientCapabilities = () => ({ elicitation: {} });
  priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "accept" });
});

afterEach(async () => {
  await server.shutdown();
  clearSessionVaultPassphrase();
  vi.unstubAllEnvs();
});

describe("a passphrase with nothing to verify it against", () => {
  it("is not stored, does not latch, books no failure -- and the next activate asks again", async () => {
    passphrasePages(priv, "typed-before-the-vault-existed", "the-real-one");
    vi.mocked(verifyVaultPassphrase).mockResolvedValueOnce("unverifiable").mockResolvedValueOnce("verified");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(vaultError("gh"))
      .mockRejectedValueOnce(vaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    expect(first.message).toContain("nothing to check the passphrase entered against");
    expect(first.message).toContain("was not kept");
    // Only a vault that changed mid-prompt gets here: resolveServerEnv refuses
    // a missing, unreadable or empty vault before asking. Say that, not
    // "does not exist / holds no secrets yet".
    expect(first.message).toContain("while the prompt was open");
    expect(first.message).not.toContain("does not exist");
    expect(vaultPassphrase()).toBeUndefined();
    expect(priv.vaultPassphraseElicited).toBe(false);
    expect(priv.activationFailures.has("gh")).toBe(false);

    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(true);
    expect(vaultPassphrase()).toBe("the-real-one");
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
  });
});

describe("an unverifiable entry on the LAST attempt (#233)", () => {
  it("refunds the attempt, so the 'activate again' it promises is honoured", async () => {
    passphrasePages(priv, "typo", "typed-as-the-vault-vanished", "the-real-one");
    vi.mocked(verifyVaultPassphrase)
      .mockResolvedValueOnce("wrong")
      .mockResolvedValueOnce("unverifiable")
      .mockResolvedValueOnce("verified");
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) => {
      if (vaultPassphrase() !== "the-real-one") throw vaultError(cfg.namespace);
      return makeConnection(cfg.namespace, ["t"]);
    });

    expect((await priv.activateOne("gh")).message).toContain('Activate "gh" again to try another passphrase');
    const second = await priv.activateOne("gh");
    expect(second.message).toContain("was not kept");
    expect(second.message).toContain('activate "gh" again');

    const third = await priv.activateOne("gh");
    expect(third.ok).toBe(true);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(3);
  });
});

describe("a dismissed or pre-warm vault prompt does not lock the vault for the session (#233)", () => {
  /** gh and linear reference the vault; both start once it holds "right". */
  function vaultBacked(): void {
    priv.config.servers.push(makeServerConfig({ namespace: "linear", name: "Linear" }));
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) => {
      if (vaultPassphrase() !== "right") throw vaultError(cfg.namespace);
      return makeConnection(cfg.namespace, ["t"]);
    });
  }

  it("a cancel (Esc) spends its attempt but does not latch: the next activate asks again", async () => {
    vaultBacked();
    passphrasePages(priv, "never-typed", "right");
    priv.server.elicitInput = vi
      .fn()
      .mockResolvedValueOnce({ action: "cancel" })
      .mockResolvedValue({ action: "accept" });

    expect((await priv.activateOne("gh")).ok).toBe(false);
    expect(priv.vaultPassphraseElicited).toBe(false);
    expect(priv.vaultPassphrasePrompts).toBe(1);

    expect((await priv.activateOne("gh")).ok).toBe(true);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
  });

  it("once the budget is spent, a locked vault says so instead of reporting a spawn failure", async () => {
    vaultBacked();
    // The pages submit nothing, so neither cancel spends the budget early --
    // they ARE what spends it, one attempt each, without latching.
    passphrasePages(priv);
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "cancel" });

    await priv.activateOne("gh");
    await priv.activateOne("gh");
    expect(priv.vaultPassphrasePrompts).toBe(MAX_VAULT_PASSPHRASE_PROMPTS);
    expect(priv.vaultPassphraseElicited).toBe(false);

    // Each dismissed attempt still runs the activation, which fails and books
    // its own entry; clear it so the one checked below can only have come from
    // the gated call.
    priv.activationFailures.delete("gh");

    // Third activate: the gate refuses before any prompt.
    const third = await priv.activateOne("gh");
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(MAX_VAULT_PASSPHRASE_PROMPTS);
    expect(third.ok).toBe(false);
    expect(third.message).toContain("will not ask for the passphrase again this session");
    expect(third.message).toContain("YAW_MCP_VAULT_PASSPHRASE");
    expect(third.message).not.toContain("Failed to load");
    // Nothing is wrong with the server, so no dispatch penalty either.
    expect(priv.activationFailures.has("gh")).toBe(false);
  });

  it("a decline of an EXPLICIT activate's prompt still ends the asking", async () => {
    vaultBacked();
    passphrasePages(priv, "never-typed", "right");
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "decline" });

    await priv.activateOne("gh");
    await priv.activateOne("gh");
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
  });

  for (const action of ["decline", "cancel"] as const) {
    it(`a ${action} of a PRE-WARM prompt stops pre-warm asking, but an explicit activate still asks`, async () => {
      vaultBacked();
      passphrasePages(priv, "never-typed", "right");
      priv.server.elicitInput = vi.fn().mockResolvedValueOnce({ action }).mockResolvedValue({ action: "accept" });

      expect((await priv.activateOne("gh", undefined, /* fromPrewarm */ true)).ok).toBe(false);
      expect(priv.vaultPassphraseElicited).toBe(false);
      // A later pre-warm batch reaching the locked vault does not ask again.
      expect((await priv.activateOne("linear", undefined, /* fromPrewarm */ true)).ok).toBe(false);
      expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);

      const explicit = await priv.activateOne("gh");
      expect(explicit.ok).toBe(true);
      expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
    });
  }

  it("an explicit activate that joins a later pre-warm attempt is still asked", async () => {
    vaultBacked();
    passphrasePages(priv, "never-typed", "right");
    priv.server.elicitInput = vi
      .fn()
      .mockResolvedValueOnce({ action: "cancel" })
      .mockResolvedValue({ action: "accept" });
    await priv.activateOne("gh", undefined, /* fromPrewarm */ true);
    expect(priv.vaultPrewarmDismissed).toBe(true);

    // Pre-warm's next attempt is held at its spawn until the user's own
    // activate has joined (and so claimed) it.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(connectToUpstream).mockImplementationOnce(async (cfg: UpstreamServerConfig) => {
      await gate;
      throw vaultError(cfg.namespace);
    });
    const prewarm = priv.activateOne("linear", undefined, /* fromPrewarm */ true);
    const explicit = priv.activateOne("linear");
    expect(priv.prewarmNamespaces.has("linear")).toBe(false);
    release();

    expect((await explicit).ok).toBe(true);
    expect((await prewarm).ok).toBe(true);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
  });

  it("a decline answered after an explicit activate claimed the namespace ends the asking", async () => {
    vaultBacked();
    passphrasePages(priv, "never-typed");
    let answer: (r: { action: "decline" }) => void = () => {};
    priv.server.elicitInput = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );

    const prewarm = priv.activateOne("gh", undefined, /* fromPrewarm */ true);
    await vi.waitFor(() => expect(priv.server.elicitInput).toHaveBeenCalledTimes(1));
    // The user activates gh while pre-warm's prompt is still up: the answer
    // is now theirs.
    const explicit = priv.activateOne("gh");
    answer({ action: "decline" });

    expect((await explicit).ok).toBe(false);
    await prewarm;
    expect(priv.vaultPassphraseElicited).toBe(true);
    expect(priv.vaultPrewarmDismissed).toBe(false);
  });
});

describe("a verified passphrase the vault later rejects (re-keyed)", () => {
  it("says the vault was re-keyed, books no activation-failure penalty, and does not re-prompt", async () => {
    priv.config.servers.push(makeServerConfig({ namespace: "linear", name: "Linear" }));
    passphrasePages(priv, "verified-at-the-time");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(vaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]))
      // Another process rotated the vault: the session passphrase no longer opens it.
      .mockRejectedValueOnce(vaultError("linear", "invalid"));

    expect((await priv.activateOne("gh")).ok).toBe(true);
    const later = await priv.activateOne("linear");

    expect(later.ok).toBe(false);
    expect(later.message).toContain("re-keyed");
    expect(later.message).toContain("Restart this MCP client");
    expect(later.message).toContain("its env (GITHUB_TOKEN)");
    expect(priv.activationFailures.has("linear")).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
  });

  it("a latch set by a DECLINE still takes the plain give-up path", async () => {
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "decline" });
    passphrasePages(priv);
    vi.mocked(connectToUpstream).mockRejectedValue(vaultError("gh", "invalid"));

    await priv.activateOne("gh");
    // The first activate already gave up and booked a failure; clear it, so
    // the one checked below can only have come from the SECOND call.
    priv.activationFailures.delete("gh");
    const again = await priv.activateOne("gh");
    expect(again.message).toBe('Failed to load "gh": vault locked (invalid)');
    expect(priv.activationFailures.has("gh")).toBe(true);
  });
});

describe("refusals name the map the refs live in", () => {
  it("a remote server's rejected passphrase points at its headers, not its env", async () => {
    passphrasePages(priv, "typo");
    vi.mocked(verifyVaultPassphrase).mockResolvedValue("wrong");
    vi.mocked(connectToUpstream).mockRejectedValue(
      vaultError("gh", "missing", "remote server headers", ["Authorization"]),
    );

    const result = await priv.activateOne("gh");
    expect(result.message).toContain("which its headers (Authorization) references");
    expect(result.message).not.toContain("its env");
    // The prompt's own explanation says the same.
    const why = vi.mocked(priv.server.elicitInput).mock.calls[0][0].message as string;
    expect(why).toContain("its headers (Authorization)");
  });

  it("a remote server's unreachable page points at its headers too", async () => {
    passphrasePages(priv); // the page expires with nothing submitted
    vi.mocked(connectToUpstream).mockRejectedValue(
      vaultError("gh", "missing", "remote server headers", ["Authorization"]),
    );

    const result = await priv.activateOne("gh");
    expect(result.message).toContain("which its headers (Authorization) references, is still locked");
  });

  it("a local server keeps saying env", async () => {
    passphrasePages(priv, "typo");
    vi.mocked(verifyVaultPassphrase).mockResolvedValue("wrong");
    vi.mocked(connectToUpstream).mockRejectedValue(vaultError("gh"));

    const result = await priv.activateOne("gh");
    expect(result.message).toContain("which its env (GITHUB_TOKEN) references");
  });
});

describe("shutdown", () => {
  it("locks secrets-vault's cached derived key, not just the passphrase", async () => {
    await server.shutdown();
    expect(lock).toHaveBeenCalled();
  });
});

describe("mcp_connect_secrets -- vault status", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-vault-status-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    priv.config = {
      servers: [makeServerConfig({ namespace: "gh", env: { GITHUB_TOKEN: "${secret:gh}" } })],
      configVersion: "v1",
    };
  });

  afterEach(() => {
    vi.mocked(loadVault).mockClear();
    rmSync(home, { recursive: true, force: true });
  });

  it("an UNREADABLE vault is an error naming the cause, and claims no name is missing", async () => {
    vi.mocked(loadVault).mockRejectedValueOnce(new Error("Unexpected end of JSON input"));
    const result = await priv.handleSecretsReport();
    expect(result.isError).toBe(true);
    // Same layout as the absent case: JSON rows alone in content[0], prose in content[1].
    expect(JSON.parse(result.content[0].text)).toEqual([{ server: "gh", referenced: ["gh"], malformed: [] }]);
    const text = result.content[1].text as string;
    expect(text).toContain("Vault status: unreadable: Unexpected end of JSON input");
    expect(text).not.toContain('"missing"');
  });

  it("an ABSENT vault keeps the rows and adds a status line saying why every name is missing", async () => {
    vi.mocked(loadVault).mockResolvedValueOnce(null);
    const result = await priv.handleSecretsReport();
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual([
      { server: "gh", injectedSecrets: [], missing: ["gh"], malformed: [] },
    ]);
    expect(result.content[1].text).toContain("Vault status: absent");
  });

  it("a PRESENT vault adds no status line", async () => {
    vi.mocked(loadVault).mockResolvedValueOnce({ version: 2, salt: "abc", entries: { gh: {} } } as any);
    const result = await priv.handleSecretsReport();
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content[0].text)[0].injectedSecrets).toEqual(["gh"]);
  });
});
