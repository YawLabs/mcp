// What the vault passphrase prompt (server.ts promptForVaultPassphrase) says
// about remembering the unlock.
//
// The suite runs with YAW_MCP_VAULT_REMEMBER_DAYS=0 (vitest.config.ts), so
// every other server test sees the "not remembered" wording only. Here the
// variable is set per case and server.ts's own no-options call to
// rememberedUnlockDays runs for real, reading process.env; the one thing
// injected is the sealer -- whether this "host" has a store -- because the
// real answer depends on the machine running the suite. The sealer is never
// used: the prompt only asks whether one exists.
//
// The page, the browser launcher and the upstream connection are fakes, as in
// server.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeySealer } from "../vault-remember.js";

let hostSealer: KeySealer | null = null;

vi.mock("../sidecar-refresh.js", () => ({
  maybeRefreshSidecars: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../upstream.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../upstream.js")>();
  return {
    ...actual,
    connectToUpstream: vi.fn(),
    disconnectFromUpstream: vi.fn(async (c: UpstreamConnection) => {
      c.status = "disconnected";
    }),
    // The real one reads the developer's own vault.
    verifyVaultPassphrase: vi.fn().mockResolvedValue("verified"),
  };
});

vi.mock("../secret-entry-page.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secret-entry-page.js")>();
  return {
    ...actual,
    openSecretEntryPage: vi.fn(async () => {
      throw new Error("fake the page (priv.openSecretPage) -- the real one is never opened here");
    }),
    openInSystemBrowser: vi.fn(async () => {
      throw new Error("fake the browser (priv.openBrowser) -- the real one is never launched here");
    }),
  };
});

vi.mock("../vault-remember.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../vault-remember.js")>();
  return {
    ...actual,
    rememberedUnlockDays: () => actual.rememberedUnlockDays({ sealer: hostSealer }),
  };
});

import type { SecretEntryPage, SecretEntryPageOptions } from "../secret-entry-page.js";
import { ConnectServer } from "../server.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";
import {
  clearSessionVaultPassphrase,
  connectToUpstream,
  VaultPassphraseRequiredError,
  verifyVaultPassphrase,
} from "../upstream.js";

/** A store that exists. Nothing here may seal: the prompt is worded before
 *  any passphrase is typed. */
const unusedSealer: KeySealer = {
  backend: "fake",
  seal: async () => {
    throw new Error("the prompt must not seal anything");
  },
  unseal: async () => {
    throw new Error("the prompt must not unseal anything");
  },
};

const REMEMBERED = /will try to remember/;
const ENV_HINT = "Set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env to skip this prompt in future sessions.";

function serverConfig(): UpstreamServerConfig {
  return { id: "1", name: "GitHub", namespace: "gh", type: "local", command: "echo", isActive: true };
}

function connection(): UpstreamConnection {
  return {
    config: serverConfig(),
    client: { callTool: vi.fn(), close: vi.fn() },
    transport: {},
    tools: [{ name: "t", namespacedName: "gh_t", inputSchema: { type: "object" } }],
    resources: [],
    prompts: [],
    health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, resultBytesUpstream: 0, resultBytesDownstream: 0 },
    status: "connected",
  } as unknown as UpstreamConnection;
}

describe("vault passphrase prompt: what it says about remembering", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.mocked(connectToUpstream).mockReset();
    vi.mocked(verifyVaultPassphrase).mockReset().mockResolvedValue("verified");
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", undefined);
    hostSealer = unusedSealer;
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
    clearSessionVaultPassphrase();
    vi.unstubAllEnvs();
  });

  /** Drive one activation through the locked-vault prompt and return its two
   *  texts: `why`, the client dialog's message, and `intro`, the paragraph on
   *  the masked page. */
  async function promptOnce(reason: "missing" | "invalid" = "missing"): Promise<{ why: string; intro: string }> {
    // ConnectServer's private fields, reached the way server.test.ts does.
    const priv = server as any;
    priv.config = { servers: [serverConfig()], configVersion: "v1" };
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "accept" });
    const opened: SecretEntryPageOptions[] = [];
    priv.openSecretPage = vi.fn(async (opts: SecretEntryPageOptions): Promise<SecretEntryPage> => {
      opened.push(opts);
      return {
        url: `http://127.0.0.1:5555/${"0".repeat(64)}`,
        elicitationId: "elicit-0",
        result: Promise.resolve({ kind: "submitted" as const, values: { passphrase: "typed-on-the-page" } }),
        close: vi.fn(),
      };
    });
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(
        new VaultPassphraseRequiredError(
          "vault locked: server env references ${secret:...} but YAW_MCP_VAULT_PASSPHRASE is not set",
          "gh",
          ["GITHUB_PERSONAL_ACCESS_TOKEN"],
          reason,
        ),
      )
      .mockImplementationOnce(async () => connection());

    const result = await priv.activateOne("gh");
    expect(result.ok).toBe(true);
    expect(opened).toHaveLength(1);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    return { why: priv.server.elicitInput.mock.calls[0][0].message as string, intro: opened[0].intro };
  }

  it("default (variable unset) on a host with a store: says it will TRY to remember, for 30 days", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", undefined);
    const page = await promptOnce();
    expect(page.why).toContain(
      "Once unlocked, this device will try to remember it for 30 days, so later sessions need not ask again.",
    );
    expect(page.why).not.toContain(ENV_HINT);
    expect(page.intro).toContain("this device will try to remember the unlock for 30 days");
    expect(page.intro).toContain("`yaw-mcp secrets lock` forgets it.");
    // An attempt, never a promise: the store is not asked until afterwards.
    expect(`${page.why} ${page.intro}`).not.toMatch(/device remembers/);
  });

  it("names the number of days the variable sets", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", "7");
    const page = await promptOnce();
    expect(page.why).toContain("will try to remember it for 7 days");
    expect(page.intro).toContain("will try to remember the unlock for 7 days");
  });

  it("a host with NO store is promised nothing, even with the feature on", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", "30");
    hostSealer = null;
    const page = await promptOnce();
    expect(page.why).not.toMatch(REMEMBERED);
    expect(page.why).toContain(ENV_HINT);
    expect(page.intro).not.toMatch(REMEMBERED);
    expect(page.intro).toContain("yaw-mcp keeps it in memory for this session only");
  });

  it.each(["0", "off"])("YAW_MCP_VAULT_REMEMBER_DAYS=%s on a host with a store: promised nothing", async (value) => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", value);
    const page = await promptOnce();
    expect(page.why).not.toMatch(REMEMBERED);
    expect(page.why).toContain(ENV_HINT);
    expect(page.intro).not.toMatch(REMEMBERED);
  });

  it("the wrong-passphrase prompt carries the same remembering sentence on its page", async () => {
    vi.stubEnv("YAW_MCP_VAULT_REMEMBER_DAYS", undefined);
    const page = await promptOnce("invalid");
    expect(page.intro).toContain("this device will try to remember the unlock for 30 days");
  });
});
