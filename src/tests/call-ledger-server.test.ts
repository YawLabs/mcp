// What the broker writes to the local call ledger, and what it must never
// write. Every test injects a recording ledger: the default one is a no-op
// under a test harness (call-ledger.ts defaultCallLedger).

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
    // Mirrors production: the status flips synchronously, then the close.
    disconnectFromUpstream: vi.fn(async (c: UpstreamConnection) => {
      c.status = "disconnected";
    }),
  };
});

import type { CallLedgerInput } from "../call-ledger.js";
import { ERROR_CATEGORIES } from "../error-category.js";
import { ConnectServer, resolveIdleThreshold } from "../server.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";
import { connectToUpstream } from "../upstream.js";

function local(namespace: string, over: Partial<UpstreamServerConfig> = {}): UpstreamServerConfig {
  return { id: namespace, name: namespace, namespace, type: "local", command: "echo", isActive: true, ...over };
}

function connection(config: UpstreamServerConfig, tools: string[], client: Record<string, unknown> = {}) {
  return {
    config,
    client: {
      callTool: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] }),
      close: vi.fn(),
      ...client,
    },
    transport: {},
    tools: tools.map((name) => ({
      name,
      namespacedName: `${config.namespace}_${name}`,
      inputSchema: { type: "object" },
    })),
    resources: [{ uri: "db://t", namespacedUri: `connect://${config.namespace}/db://t`, name: "t" }],
    prompts: [{ name: "p", namespacedName: `${config.namespace}_p` }],
    health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, resultBytesUpstream: 0, resultBytesDownstream: 0 },
    status: "connected",
  } as unknown as UpstreamConnection;
}

const GH = local("gh");
const SLACK = local("slack");

describe("the broker's call ledger", () => {
  let priv: any;
  let events: CallLedgerInput[];
  let home: string;

  beforeEach(() => {
    // Some paths below read ~/.yaw-mcp (the vault for a secrets report):
    // keep the developer's real one out of it.
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-ledger-server-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "");
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "");
    vi.stubEnv("MCP_CONNECT_IDLE_THRESHOLD", "");
    vi.mocked(connectToUpstream).mockReset();
    priv = new ConnectServer() as any;
    events = [];
    priv.ledger = { record: (e: CallLedgerInput) => void events.push(e), flush: async () => undefined };
    priv.config = { servers: [GH, SLACK], configVersion: "" };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  const load = (config: UpstreamServerConfig, tools: string[], client: Record<string, unknown> = {}) => {
    const conn = connection(config, tools, client);
    priv.connections.set(config.namespace, conn);
    priv.rebuildRoutes();
    return conn;
  };

  const kinds = (kind: string) => events.filter((e) => e.kind === kind);

  describe("proxied calls", () => {
    it("records a direct call that succeeded, with duration and size but no body", async () => {
      load(GH, ["create_issue"]);
      const result = await priv.handleToolCall("gh_create_issue", { title: "x" });
      expect(result.isError).toBeUndefined();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: "call",
        ns: "gh",
        tool: "create_issue",
        via: "direct",
        outcome: "ok",
        session: priv.ledgerSession,
        client: null,
      });
      expect(typeof events[0].ms).toBe("number");
      expect(events[0].bytes).toBeGreaterThan(0);
      expect(events[0].category).toBeUndefined();
      expect(Object.keys(events[0]).sort()).toEqual(
        ["bytes", "client", "kind", "ms", "ns", "outcome", "session", "tool", "via"].sort(),
      );
    });

    it("records an upstream error with a category and none of its text", async () => {
      load(GH, ["create_issue"], {
        callTool: vi.fn().mockResolvedValue({
          content: [{ type: "text", text: "401 Unauthorized: bad token CANARY-ERROR-TEXT" }],
          isError: true,
        }),
      });
      await priv.handleToolCall("gh_create_issue", {});
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: "call", outcome: "error", ns: "gh", tool: "create_issue" });
      expect(ERROR_CATEGORIES).toContain(events[0].category);
      expect(JSON.stringify(events)).not.toContain("CANARY");
    });

    it("records a client cancel as cancelled, not as an error", async () => {
      const abort = new AbortController();
      load(GH, ["create_issue"], {
        callTool: vi.fn(async () => {
          abort.abort();
          throw new Error("Request timed out");
        }),
      });
      await priv.handleToolCall("gh_create_issue", {}, { mcpReq: { signal: abort.signal } });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: "call", outcome: "cancelled", ns: "gh" });
      expect(events[0].category).toBeUndefined();
    });

    it("records an unknown tool as a fault with no server", async () => {
      await priv.handleToolCall("nope_nothing", {});
      expect(events).toEqual([
        expect.objectContaining({ kind: "call", outcome: "fault", ns: null, tool: "nope_nothing" }),
      ]);
    });

    it("records a call that found its server disconnected as a fault", async () => {
      const conn = load(GH, ["create_issue"]);
      conn.status = "disconnected";
      await priv.handleToolCall("gh_create_issue", {});
      expect(events).toEqual([
        expect.objectContaining({ kind: "call", outcome: "fault", ns: "gh", tool: "create_issue" }),
      ]);
    });

    it("records a failed lazy load as a failed activation and a fault", async () => {
      priv.toolCache.set("gh", [{ name: "create_issue" }]);
      priv.rebuildRoutes();
      expect(priv.toolRoutes.get("gh_create_issue")?.deferred).toBe(true);
      vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn ENOENT CANARY-SPAWN"));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const pending = priv.handleToolCall("gh_create_issue", {});
      await vi.advanceTimersByTimeAsync(5000);
      const result = await pending;
      vi.useRealTimers();
      expect(result.isError).toBe(true);
      expect(kinds("activation")).toEqual([
        expect.objectContaining({ ns: "gh", outcome: "error", reason: "request", tool: null }),
      ]);
      expect(ERROR_CATEGORIES).toContain(kinds("activation")[0].category);
      expect(kinds("call")).toEqual([expect.objectContaining({ ns: "gh", tool: "create_issue", outcome: "fault" })]);
      expect(JSON.stringify(events)).not.toContain("CANARY");
    });

    it("marks an exec step as via exec", async () => {
      load(GH, ["create_issue"]);
      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_create_issue", args: { title: "x" } }],
      });
      expect(result.isError).toBeUndefined();
      expect(kinds("call")).toEqual([
        expect.objectContaining({ ns: "gh", tool: "create_issue", via: "exec", outcome: "ok" }),
      ]);
    });

    it("records nothing for a meta-tool call that proxies nothing", async () => {
      load(GH, ["create_issue"]);
      await priv.handleToolCall("mcp_connect_health", {});
      expect(events).toEqual([]);
    });
  });

  describe("policy refusals", () => {
    it("records a blocked tool, direct and through exec, and calls nothing", async () => {
      const conn = load(GH, ["create_issue"]);
      priv.profile = { path: "/cfg/config.json", blockedTools: ["gh_create_issue"] };
      const direct = await priv.handleToolCall("gh_create_issue", {});
      expect(direct.isError).toBe(true);
      const exec = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_create_issue", args: {} }],
      });
      expect(exec.isError).toBe(true);
      expect((conn.client as any).callTool).not.toHaveBeenCalled();
      expect(events).toEqual([
        expect.objectContaining({
          kind: "refusal",
          ns: "gh",
          tool: "create_issue",
          via: "direct",
          outcome: "refused",
          reason: "blocked-tool",
        }),
        expect.objectContaining({
          kind: "refusal",
          ns: "gh",
          tool: "create_issue",
          via: "exec",
          reason: "blocked-tool",
        }),
      ]);
    });

    it("records read_tool withholding a blocked tool's schema", async () => {
      load(GH, ["create_issue"]);
      priv.profile = { path: "/cfg/config.json", blockedTools: ["gh_create_issue"] };
      const result = await priv.handleToolCall("mcp_connect_read_tool", { server: "gh", tool: "create_issue" });
      expect(result.isError).toBe(true);
      expect(events).toEqual([
        expect.objectContaining({
          kind: "refusal",
          ns: "gh",
          tool: "create_issue",
          via: "read_tool",
          reason: "blocked-tool",
        }),
      ]);
    });

    it("names the tool-policy tier that refused: allow-list and read-only", async () => {
      // The ledger records the tier, not just "blocked": an allow-list miss
      // and a read-only server's write tool are their own reasons, so `logs
      // --errors` says which rule to change. Both are refusals the pre-step-0
      // exec preflight also knows, and both must land there too.
      load(GH, ["create_issue", "list_issues"]);
      priv.profile = { path: "/cfg/config.json", toolPolicy: { gh: { allowLists: [["list_issues"]] } } };
      const direct = await priv.handleToolCall("gh_create_issue", {});
      expect(direct.isError).toBe(true);
      const exec = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_create_issue", args: {} }],
      });
      expect(exec.isError).toBe(true);
      const read = await priv.handleToolCall("mcp_connect_read_tool", { server: "gh", tool: "create_issue" });
      expect(read.isError).toBe(true);
      expect(events.map((e) => [e.kind, e.ns, e.tool, e.via, e.reason])).toEqual([
        ["refusal", "gh", "create_issue", "direct", "not-allowed"],
        ["refusal", "gh", "create_issue", "exec", "not-allowed"],
        ["refusal", "gh", "create_issue", "read_tool", "not-allowed"],
      ]);
    });

    it("records a read-only server's unannotated tool as the read-only tier", async () => {
      load(GH, ["create_issue"]);
      priv.profile = { path: "/cfg/config.json", toolPolicy: { gh: { readOnly: true } } };
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(events.map((e) => [e.kind, e.tool, e.via, e.reason])).toEqual([
        ["refusal", "create_issue", "direct", "read-only"],
      ]);
    });

    describe("a server the profile blocks", () => {
      let handlers: Map<string, (r: unknown, c?: unknown) => Promise<any>>;

      beforeEach(() => {
        load(GH, ["create_issue"]);
        priv.profile = { path: "/cfg/config.json", blocked: ["gh"] };
        handlers = new Map();
        priv.installHandlers(
          {
            setRequestHandler: (method: string, fn: (r: unknown, c?: unknown) => Promise<any>) =>
              handlers.set(method, fn),
          },
          undefined,
        );
      });

      it("records the refused tool call", async () => {
        const result = await priv.handleToolCall("gh_create_issue", {});
        expect(result.isError).toBe(true);
        expect(events).toEqual([
          expect.objectContaining({
            kind: "refusal",
            ns: "gh",
            tool: "create_issue",
            via: "direct",
            outcome: "refused",
            reason: "server-policy",
          }),
        ]);
      });

      it("records the refused resource read and prompt get", async () => {
        await expect(handlers.get("resources/read")?.({ params: { uri: "connect://gh/db://t" } })).rejects.toThrow();
        await expect(handlers.get("prompts/get")?.({ params: { name: "gh_p", arguments: {} } })).rejects.toThrow();
        expect(events).toEqual([
          expect.objectContaining({ kind: "refusal", ns: "gh", tool: null, via: "resource", reason: "server-policy" }),
          expect.objectContaining({ kind: "refusal", ns: "gh", tool: null, via: "prompt", reason: "server-policy" }),
        ]);
      });
    });

    it("names the spawn gate that refused: disabled, profile, compliance", async () => {
      priv.config = {
        // Distinct commands: a server launching the same thing as a blocked
        // entry is refused by the profile too (the identity block).
        servers: [
          local("off", { isActive: false, command: "off-cmd" }),
          local("blocked", { command: "blocked-cmd" }),
          local("low", { complianceGrade: "F", command: "low-cmd" } as any),
        ],
        configVersion: "",
      };
      priv.profile = { path: "/cfg/config.json", blocked: ["blocked"] };
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "A");
      await priv.handleToolCall("mcp_connect_activate", { server: "off" });
      await priv.handleToolCall("mcp_connect_activate", { server: "blocked" });
      await priv.handleToolCall("mcp_connect_activate", { server: "low" });
      expect(connectToUpstream).not.toHaveBeenCalled();
      expect(events.map((e) => [e.kind, e.ns, e.via, e.reason])).toEqual([
        ["refusal", "off", "activate", "disabled"],
        ["refusal", "blocked", "activate", "profile"],
        ["refusal", "low", "activate", "compliance"],
      ]);
    });

    it("records a spawn-gate refusal from read_tool and from the secrets report", async () => {
      priv.config = { servers: [local("off", { isActive: false })], configVersion: "" };
      await priv.handleToolCall("mcp_connect_read_tool", { server: "off", tool: "x" });
      await priv.handleToolCall("mcp_connect_secrets", { server: "off" });
      expect(events.map((e) => [e.kind, e.ns, e.via, e.reason])).toEqual([
        ["refusal", "off", "read_tool", "disabled"],
        ["refusal", "off", "secrets", "disabled"],
      ]);
    });

    it("does not record a pre-warm load the gate refuses", async () => {
      priv.config = { servers: [local("off", { isActive: false })], configVersion: "" };
      const r = await priv.activateOne("off", undefined, /* fromPrewarm */ true);
      expect(r.ok).toBe(false);
      expect(events).toEqual([]);
    });

    it("records a refusal by the server cap", async () => {
      priv.serverCap = 1;
      load(GH, ["create_issue"]);
      const result = await priv.handleToolCall("mcp_connect_activate", { server: "slack" });
      expect(result.isError).toBe(true);
      expect(connectToUpstream).not.toHaveBeenCalled();
      expect(events).toEqual([
        expect.objectContaining({ kind: "refusal", ns: "slack", tool: null, via: "activate", reason: "cap" }),
      ]);
    });
  });

  describe("loads and unloads", () => {
    it("records one activation for concurrent callers of the same load", async () => {
      let release: (c: UpstreamConnection) => void = () => undefined;
      vi.mocked(connectToUpstream).mockImplementation(
        () =>
          new Promise<UpstreamConnection>((resolve) => {
            release = resolve;
          }),
      );
      const a = priv.activateOne("gh");
      const b = priv.activateOne("gh");
      const c = priv.activateOne("gh");
      await vi.waitFor(() => expect(connectToUpstream).toHaveBeenCalledTimes(1));
      release(connection(GH, ["create_issue"]));
      const results = await Promise.all([a, b, c]);
      expect(results.every((r: any) => r.ok)).toBe(true);
      await Promise.resolve();
      expect(kinds("activation")).toEqual([
        expect.objectContaining({ ns: "gh", tool: null, outcome: "ok", reason: "request" }),
      ]);
      expect(typeof kinds("activation")[0].ms).toBe("number");
    });

    it("marks a pre-warm load as such", async () => {
      vi.mocked(connectToUpstream).mockResolvedValue(connection(GH, ["create_issue"]));
      await priv.activateOne("gh", undefined, /* fromPrewarm */ true);
      await Promise.resolve();
      expect(kinds("activation")).toEqual([expect.objectContaining({ ns: "gh", outcome: "ok", reason: "prewarm" })]);
    });

    it("does not record activating a server that is already loaded, or one that is not installed", async () => {
      load(GH, ["create_issue"]);
      await priv.activateOne("gh");
      await priv.activateOne("CANARY-not-installed");
      await Promise.resolve();
      expect(events).toEqual([]);
    });

    it("records an explicit unload", async () => {
      load(GH, ["create_issue"]);
      await priv.handleToolCall("mcp_connect_deactivate", { server: "gh" });
      expect(kinds("deactivation")).toEqual([
        expect.objectContaining({ ns: "gh", tool: null, outcome: "ok", reason: "explicit" }),
      ]);
    });

    it("records an idle unload", async () => {
      load(GH, ["create_issue"]);
      load(SLACK, ["post"]);
      priv.idleCallCounts.set("gh", 0);
      priv.idleCallCounts.set("slack", resolveIdleThreshold() - 1);
      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.connections.has("slack")).toBe(false);
      expect(kinds("deactivation")).toEqual([expect.objectContaining({ ns: "slack", reason: "idle" })]);
    });

    it("records the reason a teardown site passes, once per connection", () => {
      const first = load(GH, ["create_issue"]);
      expect(priv.forgetNamespace("gh", first, "config")).toBe(true);
      // A second teardown of the same connection finds it already gone.
      expect(priv.forgetNamespace("gh", first, "idle")).toBe(true);
      const second = load(SLACK, ["post"]);
      expect(priv.forgetNamespace("slack", second, "prewarm")).toBe(true);
      // A re-activated namespace is not forgotten, so nothing is recorded.
      const stale = connection(GH, ["create_issue"]);
      load(GH, ["create_issue"]);
      expect(priv.forgetNamespace("gh", stale, "explicit")).toBe(false);
      expect(kinds("deactivation").map((e) => [e.ns, e.reason])).toEqual([
        ["gh", "config"],
        ["slack", "prewarm"],
      ]);
    });
  });

  describe("client identity", () => {
    it("records the client's name on the 2025 protocol", async () => {
      load(GH, ["create_issue"]);
      priv.server.getClientVersion = () => ({ name: "claude-code", version: "1.0.0" });
      await priv.handleToolCall("gh_create_issue", {});
      expect(events[0].client).toBe("claude-code");
    });

    it("records the client's name on the 2026-07-28 protocol", async () => {
      load(GH, ["create_issue"]);
      priv.servedEra = "modern";
      priv.modernClient = { clientInfo: { name: "typed-cli", version: "2.0.0" } };
      await priv.handleToolCall("gh_create_issue", {});
      expect(events[0].client).toBe("typed-cli");
    });

    it("uses one session id for every event of a broker, and a different one per broker", async () => {
      load(GH, ["create_issue"]);
      await priv.handleToolCall("gh_create_issue", {});
      await priv.handleToolCall("mcp_connect_deactivate", { server: "gh" });
      expect(new Set(events.map((e) => e.session)).size).toBe(1);
      expect((new ConnectServer() as any).ledgerSession).not.toBe(priv.ledgerSession);
    });
  });

  describe("a broken ledger", () => {
    it("does not change a tool result when the ledger throws", async () => {
      const conn = load(GH, ["create_issue"]);
      priv.ledger = {
        record: () => {
          throw new Error("ledger exploded");
        },
        flush: async () => undefined,
      };
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toBe("ok");
      // The call was still booked where it always was.
      expect(conn.health.totalCalls).toBe(1);
      // And so on the refusal and unload paths.
      priv.profile = { path: "/cfg/config.json", blockedTools: ["gh_create_issue"] };
      expect((await priv.handleToolCall("gh_create_issue", {})).isError).toBe(true);
      await expect(priv.handleToolCall("mcp_connect_deactivate", { server: "gh" })).resolves.toBeDefined();
    });

    it("does not wait on a ledger whose flush never settles", async () => {
      load(GH, ["create_issue"]);
      priv.ledger = { record: () => undefined, flush: () => new Promise<void>(() => undefined) };
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.content[0].text).toBe("ok");
    });

    it("bounds the wait for the ledger at shutdown", async () => {
      priv.ledger = { record: () => undefined, flush: () => new Promise<void>(() => undefined) };
      const started = Date.now();
      await priv.shutdown();
      expect(Date.now() - started).toBeLessThan(5000);
    });
  });

  it("never records an argument value or a result body", async () => {
    const ARG = "CANARY-ARGUMENT-7f3a";
    const RESULT = "CANARY-RESULT-91bc";
    load(GH, ["create_issue", "fail"], {
      callTool: vi.fn(async ({ name }: { name: string }) =>
        name === "fail"
          ? { content: [{ type: "text", text: `boom ${RESULT} ${ARG}` }], isError: true }
          : { content: [{ type: "text", text: RESULT }], structuredContent: { secret: RESULT } },
      ),
    });
    const args = { title: ARG, nested: { token: ARG }, list: [ARG] };
    const ok = await priv.handleToolCall("gh_create_issue", args);
    // The canary really went through the broker ...
    expect(JSON.stringify(ok)).toContain(RESULT);
    await priv.handleToolCall("gh_fail", args);
    await priv.handleToolCall("mcp_connect_exec", { steps: [{ id: "a", tool: "gh_create_issue", args }] });
    priv.profile = { path: "/cfg/config.json", blockedTools: ["gh_create_issue"] };
    await priv.handleToolCall("gh_create_issue", args);
    await priv.handleToolCall("mcp_connect_deactivate", { server: "gh" });
    // ... and none of it reached a single recorded event.
    expect(events.length).toBeGreaterThanOrEqual(5);
    const recorded = JSON.stringify(events);
    expect(recorded).not.toContain("CANARY");
    const allowed = new Set([
      "kind",
      "session",
      "client",
      "ns",
      "tool",
      "via",
      "outcome",
      "category",
      "ms",
      "bytes",
      "reason",
    ]);
    for (const e of events) for (const key of Object.keys(e)) expect(allowed.has(key)).toBe(true);
  });
});
