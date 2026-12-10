// Tool policy tiers as the broker enforces them (server.ts): the allow-list,
// read-only and confirm tiers on every path the deny-list already covers --
// tools/list, tools/call, a dormant server's first call, read_tool, find_tool,
// health, and exec -- and the confirm tier's question in both protocol eras.
//
// The 2025-protocol half calls the handlers directly with a stubbed
// elicitInput, the way server.test.ts does. The 2026-07-28 half drives a real
// v2 client (and raw JSON-RPC) over a linked in-memory transport, the harness
// secret-entry-modern.test.ts uses, so a passing test is the whole
// input_required round trip as a client sees it. Only the upstream is faked.

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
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
  };
});

import type { Profile } from "../config-loader.js";
import { isRoutingFaultResult } from "../proxy.js";
import { ConnectServer } from "../server.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";
import { connectToUpstream, disconnectFromUpstream } from "../upstream.js";

const CONFIG_PATH = "/h/.yaw-mcp/config.json";
const SECRET_KEY = "yaw-mcp.secret";

type Annotated = { name: string; annotations?: Record<string, unknown> };

/** The fake server every test uses: one read tool, one destructive tool, one
 *  write tool with no annotations at all. */
const FS_TOOLS: Annotated[] = [
  { name: "read", annotations: { readOnlyHint: true } },
  { name: "rm", annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "write" },
];

function serverConfig(namespace: string, extra: Partial<UpstreamServerConfig> = {}): UpstreamServerConfig {
  return { id: namespace, name: namespace, namespace, type: "local", command: "echo", isActive: true, ...extra };
}

function connection(namespace: string, tools: Annotated[] = FS_TOOLS): UpstreamConnection {
  return {
    config: serverConfig(namespace),
    client: {
      callTool: vi.fn(async (req: { name: string }) => ({ content: [{ type: "text", text: `ran ${req.name}` }] })),
      close: vi.fn(),
    } as any,
    transport: {} as any,
    tools: tools.map((t) => ({
      name: t.name,
      namespacedName: `${namespace}_${t.name}`,
      inputSchema: { type: "object" },
      ...(t.annotations ? { annotations: t.annotations } : {}),
    })),
    resources: [],
    prompts: [],
    health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, resultBytesUpstream: 0, resultBytesDownstream: 0 },
    status: "connected",
  } as unknown as UpstreamConnection;
}

const profile = (extra: Partial<Profile>): Profile => ({ path: CONFIG_PATH, ...extra });

function textOf(result: { content?: unknown }): string {
  return ((result.content ?? []) as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
}

let savedPrewarm: string | undefined;
let savedExposure: string | undefined;
const live: Array<{ close: () => Promise<void> }> = [];

beforeEach(() => {
  savedPrewarm = process.env.YAW_MCP_PREWARM;
  savedExposure = process.env.YAW_MCP_TOOL_EXPOSURE;
  process.env.YAW_MCP_PREWARM = "0";
  process.env.YAW_MCP_TOOL_EXPOSURE = "full";
  vi.mocked(connectToUpstream).mockReset();
  vi.mocked(disconnectFromUpstream).mockClear();
});

afterEach(async () => {
  for (const h of live.splice(0)) await h.close();
  if (savedPrewarm === undefined) delete process.env.YAW_MCP_PREWARM;
  else process.env.YAW_MCP_PREWARM = savedPrewarm;
  if (savedExposure === undefined) delete process.env.YAW_MCP_TOOL_EXPOSURE;
  else process.env.YAW_MCP_TOOL_EXPOSURE = savedExposure;
});

/** A broker with `fs` connected and its routes built, on the 2025 protocol
 *  (nothing served: the handlers are called directly). */
function loaded(p: Profile, tools: Annotated[] = FS_TOOLS) {
  const server = new ConnectServer();
  live.push({ close: () => server.shutdown() });
  const priv = server as any;
  priv.config = { servers: [serverConfig("fs")], configVersion: "v1" };
  priv.profile = p;
  const conn = connection("fs", tools);
  priv.connections.set("fs", conn);
  priv.sessionActivated.add("fs");
  priv.rebuildRoutes();
  return { priv, conn, callTool: conn.client.callTool as ReturnType<typeof vi.fn> };
}

/** A broker with `fs` configured but NOT connected: only its cached tool
 *  names are known, which is all the persisted cache keeps. */
function dormant(p: Profile, tools: Annotated[] = FS_TOOLS) {
  const server = new ConnectServer();
  live.push({ close: () => server.shutdown() });
  const priv = server as any;
  priv.config = { servers: [serverConfig("fs")], configVersion: "v1" };
  priv.profile = p;
  priv.activationRetryDelayMs = 0;
  priv.toolCache.set(
    "fs",
    tools.map((t) => ({ name: t.name })),
  );
  priv.rebuildRoutes();
  const conn = connection("fs", tools);
  vi.mocked(connectToUpstream).mockResolvedValue(conn);
  return { priv, conn, callTool: conn.client.callTool as ReturnType<typeof vi.fn> };
}

async function listedTools(priv: any): Promise<string[]> {
  const handler = priv.server._requestHandlers.get("tools/list");
  const res = await handler({ method: "tools/list", params: {} }, {} as never);
  return (res.tools as Array<{ name: string }>).map((t) => t.name).filter((n) => !n.startsWith("mcp_connect_"));
}

/** Let the 2025-protocol confirm path ask: a client that declares form
 *  elicitation, and an elicitInput that answers `action`. */
function answering(priv: any, action: "accept" | "decline" | "cancel") {
  priv.server.getClientCapabilities = () => ({ elicitation: {} });
  priv.server.elicitInput = vi.fn().mockResolvedValue({ action });
  return priv.server.elicitInput as ReturnType<typeof vi.fn>;
}

describe("allow-list", () => {
  const policy = profile({
    toolPolicy: { fs: { allowLists: [["read"]] } },
    toolPolicySources: { "fs.allowTools": [CONFIG_PATH] },
  });

  it("lists only the allowed tools", async () => {
    const { priv } = loaded(policy);
    expect(await listedTools(priv)).toEqual(["fs_read"]);
  });

  it("refuses a tool that is not on it, names the key and the command, and never reaches the upstream", async () => {
    const { priv, callTool } = loaded(policy);
    const result = await priv.handleToolCall("fs_rm", {});
    expect(result.isError).toBe(true);
    const text = textOf(result);
    expect(text).toContain('Tool "fs_rm" is refused');
    expect(text).toContain(`"toolPolicy.fs.allowTools" in ${CONFIG_PATH}`);
    expect(text).toContain("yaw-mcp policy set fs allow rm");
    expect(text).toContain("instead of routing around it");
    expect(isRoutingFaultResult(result)).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("runs a tool that is on it", async () => {
    const { priv, callTool } = loaded(policy);
    const result = await priv.handleToolCall("fs_read", { path: "/x" });
    expect(result.isError).toBeFalsy();
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("refuses on a dormant server before anything is spawned", async () => {
    const { priv } = dormant(policy);
    const result = await priv.handleToolCall("fs_rm", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("allow-list");
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
    // ...and its placeholder is not advertised either.
    expect(await listedTools(priv)).toEqual(["fs_read"]);
  });
});

describe("read-only", () => {
  const policy = profile({
    toolPolicy: { fs: { readOnly: true } },
    toolPolicySources: { "fs.readOnly": [CONFIG_PATH] },
  });

  it("lists only tools annotated readOnlyHint=true", async () => {
    const { priv } = loaded(policy);
    expect(await listedTools(priv)).toEqual(["fs_read"]);
  });

  it("refuses an annotated write tool and an unannotated one with different words", async () => {
    const { priv, callTool } = loaded(policy);
    const annotated = textOf(await priv.handleToolCall("fs_rm", {}));
    expect(annotated).toContain('server "fs" is read-only');
    expect(annotated).toContain("is not annotated readOnlyHint=true");
    expect(annotated).toContain("yaw-mcp policy set fs allow rm");
    const bare = await priv.handleToolCall("fs_write", {});
    expect(bare.isError).toBe(true);
    expect(textOf(bare)).toContain("carries no annotations");
    expect(isRoutingFaultResult(bare)).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
    expect((await priv.handleToolCall("fs_read", {})).isError).toBeFalsy();
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("hides a dormant server's tools from the list: their annotations are not known yet", async () => {
    const { priv } = dormant(policy);
    expect(await listedTools(priv)).toEqual([]);
  });

  it("loads a dormant server, then refuses the write tool on its live annotations", async () => {
    const { priv, callTool } = dormant(policy);
    const result = await priv.handleToolCall("fs_rm", {});
    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("is not annotated readOnlyHint=true");
    expect(isRoutingFaultResult(result)).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("loads a dormant server and runs its read tool", async () => {
    const { priv, callTool } = dormant(policy);
    const result = await priv.handleToolCall("fs_read", {});
    expect(result.isError).toBeFalsy();
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("judges each call on the annotations the upstream has NOW", async () => {
    const { priv, conn, callTool } = loaded(policy);
    expect((await priv.handleToolCall("fs_read", {})).isError).toBeFalsy();
    // The upstream re-lists and the tool is no longer read-only.
    (conn.tools[0] as any).annotations = { readOnlyHint: false };
    expect((await priv.handleToolCall("fs_read", {})).isError).toBe(true);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("read_tool withholds a refused tool's schema, loaded or not", async () => {
    const { priv } = loaded(policy);
    const refused = await priv.handleReadTool("fs", "rm");
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("read-only");
    expect(textOf(refused)).toContain("Its schema is withheld because a call would be refused");
    expect(textOf(refused)).not.toContain("Input schema");
    expect((await priv.handleReadTool("fs", "read")).isError).toBeUndefined();

    const cold = dormant(policy);
    const transient = await cold.priv.handleReadTool("fs", "write");
    expect(transient.isError).toBe(true);
    expect(textOf(transient)).toContain("carries no annotations");
    expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalled();
    expect(cold.priv.connections.has("fs")).toBe(false);
  });

  it("labels refused tools [blocked] in health and shows the rule", () => {
    const { priv } = loaded(policy);
    const text = textOf(priv.handleHealth());
    expect(text).toContain("read-only: fs");
    expect(text).toContain("rm [blocked]");
    expect(text).toContain("write [blocked]");
    expect(text).not.toContain("read [blocked]");
  });

  it("find_tool lists a refused tool as blocked, with no schema", async () => {
    const { priv } = loaded(policy);
    const text = textOf(await priv.handleFindTool("rm"));
    expect(text).toContain("fs_rm [blocked]");
    expect(text).toContain("blocked by the profile's tool policy");
  });

  it("exec refuses the whole pipeline before step 0 when a step names a refused tool", async () => {
    const { priv, callTool } = loaded(policy);
    const result = await priv.handleExec({
      steps: [
        { id: "a", tool: "fs_read", args: {} },
        { id: "b", tool: "fs_rm", args: {} },
      ],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^exec: step "b": Tool "fs_rm" is refused/);
    expect(textOf(result)).toContain("No step ran.");
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe("confirm tier on the 2025 protocol (pushed elicitation)", () => {
  const policy = profile({
    toolPolicy: { fs: { confirmDestructive: true } },
    toolPolicySources: { "fs.confirmDestructive": [CONFIG_PATH] },
  });

  it("keeps a confirm-tier tool listed, and labels it [confirm]", async () => {
    const { priv } = loaded(policy);
    expect(await listedTools(priv)).toEqual(["fs_read", "fs_rm", "fs_write"]);
    expect(textOf(priv.handleHealth())).toContain("rm [confirm]");
    expect(textOf(await priv.handleFindTool("rm"))).toContain("fs_rm [loaded] [confirm]");
  });

  it("read_tool returns the schema with a note that a call asks first", async () => {
    const { priv } = loaded(policy);
    const read = await priv.handleReadTool("fs", "rm");
    expect(read.isError).toBeUndefined();
    expect(textOf(read)).toContain("requires user confirmation first");
  });

  it("asks with a field-less form naming the tool and its arguments, and runs on accept", async () => {
    const { priv, callTool } = loaded(policy);
    const elicit = answering(priv, "accept");
    const result = await priv.handleToolCall("fs_rm", { path: "/tmp/x" });
    expect(result.isError).toBeFalsy();
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(elicit).toHaveBeenCalledTimes(1);
    const [params] = elicit.mock.calls[0];
    expect(params.requestedSchema).toEqual({ type: "object", properties: {} });
    expect(params.message).toContain("fs_rm");
    expect(params.message).toContain('{"path":"/tmp/x"}');
    expect(params.message).toContain("destructiveHint=true");
  });

  it("does not ask for a tool that is not destructive", async () => {
    const { priv, callTool } = loaded(policy);
    const elicit = answering(priv, "decline");
    expect((await priv.handleToolCall("fs_read", {})).isError).toBeFalsy();
    expect((await priv.handleToolCall("fs_write", {})).isError).toBeFalsy();
    expect(elicit).not.toHaveBeenCalled();
    expect(callTool).toHaveBeenCalledTimes(2);
  });

  it.each(["decline", "cancel"] as const)("refuses on %s without running anything", async (action) => {
    const { priv, callTool } = loaded(policy);
    answering(priv, action);
    const result = await priv.handleToolCall("fs_rm", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("nothing was run");
    expect(textOf(result)).toContain("Do not retry it or route around it");
    expect(isRoutingFaultResult(result)).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("fails closed when the elicitation throws or times out", async () => {
    const { priv, callTool } = loaded(policy);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn().mockRejectedValue(new Error("Request timed out"));
    const result = await priv.handleToolCall("fs_rm", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("could not be shown or was not answered in time");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("refuses a client that cannot elicit, naming how to turn the question off", async () => {
    const { priv, callTool } = loaded(policy);
    priv.server.getClientCapabilities = () => ({});
    priv.server.elicitInput = vi.fn();
    const result = await priv.handleToolCall("fs_rm", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("cannot be asked");
    expect(textOf(result)).toContain("yaw-mcp policy set fs confirm off");
    expect(priv.server.elicitInput).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("a url-only client cannot be asked either: the question is a form", async () => {
    const { priv, callTool } = loaded(policy);
    priv.server.getClientCapabilities = () => ({ elicitation: { url: {} } });
    priv.server.elicitInput = vi.fn();
    expect(textOf(await priv.handleToolCall("fs_rm", {}))).toContain("cannot be asked");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("loads a dormant server first, then asks on the live annotation", async () => {
    const { priv, callTool } = dormant(policy);
    const elicit = answering(priv, "accept");
    const result = await priv.handleToolCall("fs_rm", {});
    expect(result.isError).toBeFalsy();
    expect(elicit).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("confirmTools asks for an unannotated tool, and the refusal names the list", async () => {
    const { priv, callTool } = loaded(
      profile({
        toolPolicy: { fs: { confirmTools: ["write"] } },
        toolPolicySources: { "fs.confirmTools": [CONFIG_PATH] },
      }),
    );
    priv.server.getClientCapabilities = () => ({});
    const refused = textOf(await priv.handleToolCall("fs_write", {}));
    expect(refused).toContain('remove "write" from "toolPolicy.fs.confirmTools"');
    const elicit = answering(priv, "accept");
    expect((await priv.handleToolCall("fs_write", {})).isError).toBeFalsy();
    expect(elicit.mock.calls[0][0].message).toContain('"confirmTools" list');
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("strips control characters out of the prompt", async () => {
    const { priv } = loaded(policy);
    const elicit = answering(priv, "accept");
    await priv.handleToolCall("fs_rm", { path: `a${String.fromCharCode(0x1b)}[2K${String.fromCharCode(0x202e)}b` });
    const message = elicit.mock.calls[0][0].message as string;
    expect([...message].some((c) => (c.codePointAt(0) ?? 0) < 0x20 || c.codePointAt(0) === 0x202e)).toBe(false);
  });

  it("caps the argument preview", async () => {
    const { priv } = loaded(policy);
    const elicit = answering(priv, "accept");
    await priv.handleToolCall("fs_rm", { path: "x".repeat(5000) });
    const message = elicit.mock.calls[0][0].message as string;
    expect(message).toContain("(truncated)");
    expect(message.length).toBeLessThan(1000);
  });

  describe("exec", () => {
    const steps = [
      { id: "a", tool: "fs_rm", args: { path: "/1" } },
      { id: "b", tool: "fs_read", args: {} },
      { id: "c", tool: "fs_rm", args: { path: "/2" } },
    ];

    it("asks once, before step 0, for every step that needs it", async () => {
      const { priv, callTool } = loaded(policy);
      const elicit = answering(priv, "accept");
      const result = await priv.handleExec({ steps });
      expect(result.isError).toBeFalsy();
      expect(elicit).toHaveBeenCalledTimes(1);
      expect(elicit.mock.calls[0][0].message).toContain("mcp_connect_exec pipeline");
      expect(elicit.mock.calls[0][0].message).toContain("fs_rm");
      expect(callTool).toHaveBeenCalledTimes(3);
    });

    it("runs nothing when the user declines", async () => {
      const { priv, callTool } = loaded(policy);
      answering(priv, "decline");
      const result = await priv.handleExec({ steps });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(/^exec: /);
      expect(textOf(result)).toContain("No step ran.");
      expect(callTool).not.toHaveBeenCalled();
    });

    it("refuses a step whose need only shows once its server loads, rather than asking mid-pipeline", async () => {
      const { priv, callTool } = dormant(policy);
      const elicit = answering(priv, "accept");
      const result = await priv.handleExec({ steps: [{ id: "a", tool: "fs_rm", args: {} }] });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('Call \\"fs_rm\\" directly');
      expect(elicit).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
    });

    it("dryRun asks nothing and calls nothing, even for a confirm-tier step", async () => {
      // dryRun returns before the pipeline's confirm prompt: a "show me the
      // plan" call must not raise a question, and must not run a step. Guards
      // the ordering of the dry-run return against the confirm gate.
      const { priv, callTool } = loaded(policy);
      const elicit = answering(priv, "accept");
      const result = await priv.handleExec({ steps, dryRun: true });
      expect(elicit).not.toHaveBeenCalled();
      expect(callTool).not.toHaveBeenCalled();
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(textOf(result)).dryRun).toBe(true);
    });
  });
});

// --- 2026-07-28 -----------------------------------------------------------------

interface Harness {
  priv: any;
  client: Client;
  conn: UpstreamConnection;
  wire: Array<Record<string, unknown>>;
  asked: Array<Record<string, unknown>>;
}

async function connectClient(opts: {
  profile: Profile;
  capabilities?: Record<string, unknown>;
  onElicit: (params: Record<string, unknown>) => Promise<{ action: "accept" | "decline" | "cancel" }>;
}): Promise<Harness> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const wire: Array<Record<string, unknown>> = [];
  const send = serverSide.send.bind(serverSide);
  serverSide.send = async (message, options) => {
    wire.push(message as unknown as Record<string, unknown>);
    return send(message, options);
  };
  const server = new ConnectServer();
  const priv = server as any;
  priv.config = { servers: [serverConfig("fs")], configVersion: "v1" };
  priv.profile = opts.profile;
  const conn = connection("fs");
  priv.connections.set("fs", conn);
  priv.sessionActivated.add("fs");
  priv.rebuildRoutes();
  priv.stdioHandle = await priv.serve(serverSide);
  const client = new Client(
    { name: "tool-policy-modern-test", version: "0.0.0" },
    {
      capabilities: (opts.capabilities ?? { elicitation: { form: {} } }) as never,
      versionNegotiation: { mode: "auto" },
    },
  );
  const h: Harness = { priv, client, conn, wire, asked: [] };
  // The SDK refuses to register the handler for a capability the client does
  // not declare, which is the case one test below is about.
  if (!opts.capabilities || "elicitation" in opts.capabilities) {
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as unknown as Record<string, unknown>;
      h.asked.push(params);
      return opts.onElicit(params);
    });
  }
  await client.connect(clientSide);
  live.push({
    close: async () => {
      await client.close().catch(() => {});
      await server.shutdown();
    },
  });
  return h;
}

const inputRequired = (h: Harness) =>
  h.wire.map((m) => m.result as Record<string, any> | undefined).filter((r) => r?.resultType === "input_required");

describe("confirm tier on 2026-07-28 (input_required)", () => {
  const policy = profile({
    toolPolicy: { fs: { confirmDestructive: true } },
    toolPolicySources: { "fs.confirmDestructive": [CONFIG_PATH] },
  });

  it("answers input_required with a field-less form, and runs the tool once the retry accepts", async () => {
    const h = await connectClient({ profile: policy, onElicit: async () => ({ action: "accept" }) });
    expect(h.client.getProtocolEra()).toBe("modern");

    const result = await h.client.callTool({ name: "fs_rm", arguments: { path: "/tmp/x" } });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("ran rm");
    expect(h.conn.client.callTool).toHaveBeenCalledTimes(1);
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].message).toContain("fs_rm");
    expect(h.asked[0].requestedSchema).toEqual({ type: "object", properties: {} });
    const replies = inputRequired(h);
    expect(replies).toHaveLength(1);
    expect(Object.keys(replies[0]?.inputRequests)).toEqual([SECRET_KEY]);
    // Nothing was pushed: this revision has no server-to-client request.
    expect(h.wire.filter((m) => m.method !== undefined && m.id !== undefined)).toEqual([]);
    expect(h.priv.secretAsks.size).toBe(0);
  });

  it("refuses when the retry declines, and the upstream is never called", async () => {
    const h = await connectClient({ profile: policy, onElicit: async () => ({ action: "decline" }) });
    const result = await h.client.callTool({ name: "fs_rm", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("The user declined");
    expect(h.conn.client.callTool).not.toHaveBeenCalled();
  });

  it("asks nothing for a tool outside the tier", async () => {
    const h = await connectClient({ profile: policy, onElicit: async () => ({ action: "decline" }) });
    const result = await h.client.callTool({ name: "fs_read", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(h.asked).toEqual([]);
    expect(inputRequired(h)).toEqual([]);
  });

  it("refuses a client whose envelope declares no elicitation, with the setting to change", async () => {
    const h = await connectClient({
      profile: policy,
      capabilities: {},
      onElicit: async () => ({ action: "accept" }),
    });
    const result = await h.client.callTool({ name: "fs_rm", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("cannot be asked");
    expect(textOf(result)).toContain("yaw-mcp policy set fs confirm off");
    expect(inputRequired(h)).toEqual([]);
    expect(h.conn.client.callTool).not.toHaveBeenCalled();
  });

  it("asks once for a whole exec pipeline and then runs every step", async () => {
    const h = await connectClient({ profile: policy, onElicit: async () => ({ action: "accept" }) });
    const result = await h.client.callTool({
      name: "mcp_connect_exec",
      arguments: {
        steps: [
          { id: "a", tool: "fs_rm", args: { path: "/1" } },
          { id: "b", tool: "fs_rm", args: { path: "/2" } },
        ],
      },
    });
    expect(result.isError).toBeFalsy();
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].message).toContain("mcp_connect_exec pipeline");
    expect(h.conn.client.callTool).toHaveBeenCalledTimes(2);
  });

  it("runs no exec step when the pipeline's prompt is declined", async () => {
    const h = await connectClient({ profile: policy, onElicit: async () => ({ action: "decline" }) });
    const result = await h.client.callTool({
      name: "mcp_connect_exec",
      arguments: { steps: [{ id: "a", tool: "fs_rm", args: {} }] },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("No step ran.");
    expect(h.conn.client.callTool).not.toHaveBeenCalled();
  });
});

// --- raw JSON-RPC: what the SDK client would never send ---------------------------

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "raw-policy-test", version: "0.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};

async function connectRaw(p: Profile) {
  const [peer, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new ConnectServer();
  const priv = server as any;
  priv.config = { servers: [serverConfig("fs")], configVersion: "v1" };
  priv.profile = p;
  const conn = connection("fs");
  priv.connections.set("fs", conn);
  priv.rebuildRoutes();
  priv.stdioHandle = await priv.serve(serverSide);
  const waiters = new Map<number, (m: Record<string, any>) => void>();
  peer.onmessage = (m) => {
    const msg = m as unknown as Record<string, any>;
    const waiter = typeof msg.id === "number" ? waiters.get(msg.id) : undefined;
    if (waiter) {
      waiters.delete(msg.id);
      waiter(msg);
    }
  };
  await peer.start();
  live.push({ close: () => server.shutdown() });
  let id = 0;
  const request = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const myId = ++id;
    return new Promise((resolve) => {
      waiters.set(myId, resolve);
      void peer.send({ jsonrpc: "2.0", id: myId, method, params: { ...params, _meta: ENVELOPE } } as never);
    });
  };
  await request("server/discover");
  return { priv, conn, request };
}

describe("the confirm prompt's requestState, on the wire", () => {
  const policy = profile({ toolPolicy: { fs: { confirmDestructive: true } } });
  const CALL = { name: "fs_rm", arguments: { path: "/tmp/x" } };

  it("does not let an approval for one set of arguments run another", async () => {
    const raw = await connectRaw(policy);
    const first = await raw.request("tools/call", CALL);
    expect(first.result.resultType).toBe("input_required");

    const other = await raw.request("tools/call", {
      name: "fs_rm",
      arguments: { path: "/etc" },
      inputResponses: { [SECRET_KEY]: { action: "accept" } },
      requestState: first.result.requestState,
    });

    expect(other.error?.code).toBe(-32602);
    expect(raw.conn.client.callTool).not.toHaveBeenCalled();
  });

  it("asks again when the retry brings no answer, and runs nothing meanwhile", async () => {
    const raw = await connectRaw(policy);
    const first = await raw.request("tools/call", CALL);
    const retry = await raw.request("tools/call", {
      ...CALL,
      inputResponses: {},
      requestState: first.result.requestState,
    });
    expect(retry.result.resultType).toBe("input_required");
    expect(raw.conn.client.callTool).not.toHaveBeenCalled();
  });

  it("runs once on accept, and a replay of the same state does not run it again", async () => {
    const raw = await connectRaw(policy);
    const first = await raw.request("tools/call", CALL);
    const accepted = {
      ...CALL,
      inputResponses: { [SECRET_KEY]: { action: "accept" } },
      requestState: first.result.requestState,
    };

    const answered = await raw.request("tools/call", accepted);
    expect(answered.result.isError).toBeFalsy();
    expect(raw.conn.client.callTool).toHaveBeenCalledTimes(1);

    const replay = await raw.request("tools/call", accepted);
    expect(replay.result.isError).toBe(true);
    expect(textOf(replay.result)).toContain("no longer open");
    expect(raw.conn.client.callTool).toHaveBeenCalledTimes(1);
  });

  it("a bare call with no state is always asked: a 'yes' is never assumed", async () => {
    const raw = await connectRaw(policy);
    await raw.request("tools/call", CALL);
    const again = await raw.request("tools/call", CALL);
    expect(again.result.resultType).toBe("input_required");
    expect(raw.conn.client.callTool).not.toHaveBeenCalled();
  });
});
