import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Same isolation server.test.ts sets up: no sidecar refresh against the
// developer's own ~/.yaw-mcp, and no real upstream spawn.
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
    verifyVaultPassphrase: vi.fn().mockResolvedValue("verified"),
  };
});

import { MAX_EXEC_CALLS, MAX_EXEC_CONCURRENCY, MAX_EXEC_FANOUT } from "../exec-engine.js";
import { ConnectServer } from "../server.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";
import { connectToUpstream } from "../upstream.js";

// exec v2 against a real ConnectServer: structured refs, pick, dryRun, and the
// two fan-out shapes. The pure pieces are covered in exec-engine-v2.test.ts.

function makeServerConfig(namespace: string): UpstreamServerConfig {
  // Distinct args per namespace: a profile block applies to every server with
  // the same launch identity, and these fixtures must not be one identity.
  return {
    id: namespace,
    name: namespace,
    namespace,
    type: "local",
    command: "echo",
    args: [namespace],
    isActive: true,
  };
}

type Reply = { content: Array<{ type: string; text: string }>; isError?: boolean; structuredContent?: unknown };
type Handler = (args: Record<string, unknown>, name: string) => Reply | Promise<Reply>;

const text = (value: unknown): Reply => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A connected upstream whose tools answer from `handlers`, recording every
 *  call and the most calls it ever had in flight at once. */
function connect(
  priv: any,
  namespace: string,
  handlers: Record<string, Handler>,
  outputSchemas: Record<string, Record<string, unknown>> = {},
) {
  const stats = { calls: [] as Array<{ name: string; args: Record<string, unknown> }>, inFlight: 0, peak: 0 };
  const callTool = vi.fn(async (req: { name: string; arguments?: Record<string, unknown> }) => {
    const args = req.arguments ?? {};
    stats.calls.push({ name: req.name, args });
    stats.inFlight++;
    stats.peak = Math.max(stats.peak, stats.inFlight);
    try {
      return await handlers[req.name](args, req.name);
    } finally {
      stats.inFlight--;
    }
  });
  const conn = {
    config: makeServerConfig(namespace),
    client: { callTool, close: vi.fn() } as any,
    transport: {} as any,
    tools: Object.keys(handlers).map((name) => ({
      name,
      namespacedName: `${namespace}_${name}`,
      inputSchema: { type: "object" },
      ...(outputSchemas[name] ? { outputSchema: outputSchemas[name] } : {}),
    })),
    resources: [],
    prompts: [],
    health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, resultBytesUpstream: 0, resultBytesDownstream: 0 },
    status: "connected",
  } as unknown as UpstreamConnection;
  priv.connections.set(namespace, conn);
  priv.config = {
    servers: [...(priv.config?.servers ?? []), makeServerConfig(namespace)],
    configVersion: "v1",
  };
  priv.rebuildRoutes();
  return { stats, callTool };
}

describe("mcp_connect_exec v2", () => {
  let server: ConnectServer;
  let priv: any;
  const exec = (request: Record<string, unknown>, signal?: AbortSignal) =>
    priv.handleToolCall("mcp_connect_exec", request, signal ? { mcpReq: { signal } } : undefined);
  const body = (result: { content: Array<{ text: string }> }) => JSON.parse(result.content[0].text);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("YAW_MCP_PRUNE_RESPONSES", "");
    vi.stubEnv("YAW_MCP_EXEC_CONCURRENCY", "");
    vi.stubEnv("YAW_MCP_MAX_RESULT_BYTES", "");
    server = new ConnectServer();
    priv = server as any;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  describe("a pipeline that uses no v2 key replies exactly as before", () => {
    it("success, with and without an explicit return", async () => {
      connect(priv, "gh", { list: () => text([{ number: 7 }]), get: () => text({ title: "t" }) });
      const steps = [
        { id: "a", tool: "gh_list", args: {} },
        { tool: "gh_get", args: { n: { $ref: "a[0].number" } } },
      ];
      const plain = await exec({ steps });
      expect(plain.isError).toBeUndefined();
      expect(plain.content[0].text).toBe(
        JSON.stringify(
          { ok: true, result: { title: "t" }, steps: { a: [{ number: 7 }], "1": { title: "t" } } },
          null,
          2,
        ),
      );
      const named = await exec({ steps, return: "a" });
      expect(named.content[0].text).toBe(
        JSON.stringify(
          { ok: true, result: [{ number: 7 }], stepKeys: ["a", "1"], steps: { "1": { title: "t" } } },
          null,
          2,
        ),
      );
    });

    it("a mid-pipeline failure keeps the four-key envelope and nothing else", async () => {
      connect(priv, "gh", {
        list: () => text("ok"),
        get: () => ({ content: [{ type: "text", text: "boom" }], isError: true }),
        never: () => text("unreached"),
      });
      const result = await exec({
        steps: [
          { id: "a", tool: "gh_list" },
          { id: "b", tool: "gh_get" },
          { id: "c", tool: "gh_never" },
        ],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        JSON.stringify({ ok: false, failedStep: "b", error: "boom", partial: { a: "ok" } }, null, 2),
      );
    });

    it("a ref that fails at run time keeps its message", async () => {
      connect(priv, "gh", { list: () => text({ n: 1 }), get: () => text("x") });
      const result = await exec({
        steps: [
          { id: "a", tool: "gh_list" },
          { id: "b", tool: "gh_get", args: { n: { $ref: "a.missing" } } },
        ],
      });
      expect(result.content[0].text).toBe(
        JSON.stringify(
          {
            ok: false,
            failedStep: "b",
            error: 'step "b": Bad $ref "a.missing": no property "missing" on step output',
            partial: { a: { n: 1 } },
          },
          null,
          2,
        ),
      );
    });
  });

  describe("[structured] refs", () => {
    it("reads structuredContent, while a plain ref to the same step still reads the text", async () => {
      const { stats } = connect(priv, "gh", {
        make: () => ({ ...text({ id: "from-text" }), structuredContent: { id: "from-structured", tags: ["x", "y"] } }),
        use: () => text("done"),
      });
      const result = await exec({
        steps: [
          { id: "a", tool: "gh_make" },
          {
            id: "b",
            tool: "gh_use",
            args: { s: { $ref: "a[structured].id" }, t: { $ref: "a.id" }, tag: { $ref: "a[structured].tags[1]" } },
          },
        ],
      });
      expect(result.isError).toBeUndefined();
      expect(stats.calls[1].args).toEqual({ s: "from-structured", t: "from-text", tag: "y" });
      // The structured half is a ref target only: the reply still echoes text.
      expect(body(result).steps.a).toEqual({ id: "from-text" });
    });

    it("fails the consuming step, with the producer in partial, when the tool sent none", async () => {
      const { stats } = connect(priv, "gh", { make: () => text({ id: 1 }), use: () => text("done") });
      const result = await exec({
        steps: [
          { id: "a", tool: "gh_make" },
          { id: "b", tool: "gh_use", args: { s: { $ref: "a[structured].id" } } },
        ],
      });
      expect(body(result)).toEqual({
        ok: false,
        failedStep: "b",
        error: 'step "b": Bad $ref "a[structured].id": step "a" returned no structuredContent',
        partial: { a: { id: 1 } },
      });
      expect(stats.calls.map((c) => c.name)).toEqual(["make"]);
    });

    it("refuses before step 0 a path the producer's outputSchema proves absent", async () => {
      const { stats } = connect(
        priv,
        "gh",
        { make: () => ({ ...text("x"), structuredContent: { id: 1 } }), use: () => text("done") },
        { make: { type: "object", additionalProperties: false, properties: { id: { type: "number" } } } },
      );
      const steps = [
        { id: "a", tool: "gh_make" },
        { id: "b", tool: "gh_use", args: { s: { $ref: "a[structured].nope" } } },
      ];
      const result = await exec({ steps });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        'exec: step "b": $ref "a[structured].nope": "nope" is not in "gh_make"\'s output schema; no step ran.',
      );
      expect(stats.calls).toEqual([]);
      // A path the schema lists goes through.
      steps[1].args = { s: { $ref: "a[structured].id" } };
      expect((await exec({ steps })).isError).toBeUndefined();
    });
  });

  describe("pick", () => {
    it("trims the reply while a later $ref still reads a field that was not picked", async () => {
      const { stats } = connect(priv, "gh", {
        get: () => text({ number: 7, user: { login: "o", bio: "b".repeat(500) }, body: "x".repeat(2000) }),
        use: () => text("done"),
      });
      const result = await exec({
        steps: [
          { id: "a", tool: "gh_get", pick: ["number", "user.login", "absent"] },
          { id: "b", tool: "gh_use", args: { body: { $ref: "a.body" } } },
        ],
      });
      const parsed = body(result);
      expect(parsed.steps.a).toEqual({ number: 7, "user.login": "o" });
      expect(stats.calls[1].args.body).toBe("x".repeat(2000));
      expect(result.content[0].text.length).toBeLessThan(300);
    });

    it("applies to `result` and to `partial` too, and maps an array output per element", async () => {
      connect(priv, "gh", {
        list: () =>
          text([
            { id: 1, blob: "z".repeat(100) },
            { id: 2, blob: "z".repeat(100) },
          ]),
        bad: () => ({ content: [{ type: "text", text: "boom" }], isError: true }),
      });
      const ok = await exec({ steps: [{ id: "a", tool: "gh_list", pick: ["id"] }] });
      expect(body(ok).result).toEqual([{ id: 1 }, { id: 2 }]);
      const failed = await exec({
        steps: [
          { id: "a", tool: "gh_list", pick: ["id"] },
          { id: "b", tool: "gh_bad" },
        ],
      });
      expect(body(failed).partial).toEqual({ a: [{ id: 1 }, { id: 2 }] });
    });

    it("can keep a field of structuredContent", async () => {
      connect(priv, "gh", { make: () => ({ ...text("a long text body"), structuredContent: { id: 9, rest: "r" } }) });
      const result = await exec({ steps: [{ id: "a", tool: "gh_make", pick: ["[structured].id"] }] });
      expect(body(result).result).toEqual({ "[structured].id": 9 });
    });

    it("cannot be used to get past the result cap", async () => {
      // The echoed copy is capped at 300 bytes; the pick reads the FULL output,
      // so picking the big field would hand back what the cap just cut.
      vi.stubEnv("YAW_MCP_MAX_RESULT_BYTES", "300");
      connect(priv, "gh", { get: () => text({ id: 1, body: "x".repeat(5000) }) });
      const big = await exec({ steps: [{ id: "a", tool: "gh_get", pick: ["body"] }] });
      expect(big.content[0].text).not.toContain("x".repeat(400));
      // A pick that fits is honoured under the same cap.
      const small = await exec({ steps: [{ id: "a", tool: "gh_get", pick: ["id"] }] });
      expect(body(small).result).toEqual({ id: 1 });
    });
  });

  describe("dryRun", () => {
    it("returns the plan and calls, loads, pins and books nothing", async () => {
      const { stats } = connect(
        priv,
        "gh",
        { list: () => text([]), get: () => text("x"), a: () => text("x"), b: () => text("x") },
        { list: { type: "object", additionalProperties: false, properties: { items: { type: "array" } } } },
      );
      const track = vi.spyOn(priv, "trackUsageForNamespaces");
      const result = await exec({
        dryRun: true,
        steps: [
          { id: "l", tool: "gh_list", pick: ["items"] },
          {
            parallel: [
              { id: "x", tool: "gh_a" },
              { id: "y", tool: "gh_b", args: { v: { $ref: "l.items" } } },
            ],
          },
          { id: "each", tool: "gh_get", forEach: { $ref: "l[structured].items" }, args: { n: { $ref: "$item" } } },
          { tool: "nowhere_tool" },
        ],
      });
      expect(result.isError).toBeUndefined();
      expect(body(result)).toEqual({
        ok: true,
        dryRun: true,
        plan: [
          { step: "l", tool: "gh_list", server: "gh", state: "loaded", pick: ["items"], refs: [] },
          { step: "x", tool: "gh_a", server: "gh", state: "loaded", group: 1, refs: [] },
          {
            step: "y",
            tool: "gh_b",
            server: "gh",
            state: "loaded",
            group: 1,
            refs: [{ ref: "l.items", check: "unverified" }],
          },
          {
            step: "each",
            tool: "gh_get",
            server: "gh",
            state: "loaded",
            forEach: "l[structured].items",
            refs: [
              { ref: "l[structured].items", check: "ok" },
              { ref: "$item", check: "unverified" },
            ],
          },
          { step: "3", tool: "nowhere_tool", state: "unrouted", refs: [] },
        ],
        calls: { static: 4, forEach: 1, max: MAX_EXEC_CALLS },
      });
      expect(stats.calls).toEqual([]);
      expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
      expect(track).not.toHaveBeenCalled();
      expect(priv.inflightCalls.size).toBe(0);
      expect(priv.learning.get("gh")).toBeUndefined();
    });

    it("gives the refusal a real run gives, word for word, on every preflight arm", async () => {
      const { stats } = connect(
        priv,
        "gh",
        { list: () => text("x"), strict: () => text("x") },
        { list: { type: "object", additionalProperties: false, properties: {} } },
      );
      priv.connections.get("gh").tools[1].inputSchema = {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
        additionalProperties: false,
      };
      connect(priv, "ssh", { run: () => text("x") });
      priv.profile = { path: "/p/.yaw-mcp/config.json", blockedTools: ["gh_secret"], blocked: ["ssh"] };
      const first = { id: "a", tool: "gh_list" };
      const arms: Array<[string, Record<string, unknown>]> = [
        ["exec: step 1: must be an object", { steps: [first, null] }],
        ["cannot be called from exec", { steps: [first, { tool: "mcp_connect_discover" }] }],
        ['tool "gh_secret" is blocked', { steps: [first, { tool: "gh_secret" }] }],
        ['Server "ssh" is not allowed by the project profile', { steps: [first, { id: "s", tool: "ssh_run" }] }],
        ['names step "zz" which has not run', { steps: [first, { tool: "gh_list", args: { x: { $ref: "zz" } } }] }],
        ['do not fit "gh_strict"', { steps: [first, { tool: "gh_strict", args: { nme: "x" } }] }],
        [
          'is not in "gh_list"\'s output schema',
          { steps: [first, { tool: "gh_list", args: { x: { $ref: "a[structured].q" } } }] },
        ],
      ];
      for (const [needle, request] of arms) {
        const dry = await exec({ ...request, dryRun: true });
        const real = await exec(request);
        expect(dry.isError, needle).toBe(true);
        expect(dry.content[0].text, needle).toContain(needle);
        expect(dry.content[0].text.startsWith("exec: "), needle).toBe(true);
        expect(real.content[0].text, needle).toBe(dry.content[0].text);
      }
      // None of those refusals let step 0 run, dry or real.
      expect(stats.calls).toEqual([]);
    });

    it("refuses a policy-blocked connected server before step 0, where it used to fail at its step", async () => {
      const gh = connect(priv, "gh", { create: () => text({ number: 1 }) });
      const ssh = connect(priv, "ssh", { run: () => text("x") });
      // The block arrives after the server is connected: its route is still
      // there, which is the case the connected-path policy check exists for.
      priv.profile = { path: "/p/.yaw-mcp/config.json", blocked: ["ssh"] };
      const result = await exec({
        steps: [
          { id: "a", tool: "gh_create" },
          { id: "b", tool: "ssh_run" },
        ],
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(
        /^exec: step "b": Server "ssh" is not allowed by the project profile at \/p\/\.yaw-mcp\/config\.json.* No step ran\.$/,
      );
      expect(gh.stats.calls).toEqual([]);
      expect(ssh.stats.calls).toEqual([]);
    });
  });

  describe("parallel groups", () => {
    it("binds and reports children in declared order whatever order they finish in", async () => {
      const { stats } = connect(priv, "gh", {
        slow: async () => {
          await sleep(30);
          return text("slow");
        },
        fast: () => text("fast"),
        join: () => text("joined"),
      });
      const result = await exec({
        steps: [
          {
            parallel: [
              { id: "s", tool: "gh_slow" },
              { id: "f", tool: "gh_fast" },
            ],
          },
          { id: "j", tool: "gh_join", args: { a: { $ref: "s" }, b: { $ref: "f" } } },
        ],
        return: "j",
      });
      const parsed = body(result);
      expect(parsed.stepKeys).toEqual(["s", "f", "j"]);
      expect(Object.keys(parsed.steps)).toEqual(["s", "f"]);
      expect(stats.calls[2].args).toEqual({ a: "slow", b: "fast" });
      expect(stats.peak).toBe(2);
    });

    it("never has more than the cap in flight, and YAW_MCP_EXEC_CONCURRENCY=1 makes it serial", async () => {
      const handlers: Record<string, Handler> = {};
      for (let i = 0; i < 8; i++) {
        handlers[`t${i}`] = async () => {
          await sleep(5);
          return text(i);
        };
      }
      const { stats } = connect(priv, "gh", handlers);
      const steps = [{ parallel: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, tool: `gh_t${i}` })) }];
      expect(body(await exec({ steps })).ok).toBe(true);
      expect(stats.peak).toBe(MAX_EXEC_CONCURRENCY);
      stats.peak = 0;
      vi.stubEnv("YAW_MCP_EXEC_CONCURRENCY", "1");
      expect(body(await exec({ steps })).ok).toBe(true);
      expect(stats.peak).toBe(1);
      // The env can lower the cap, never raise it.
      stats.peak = 0;
      vi.stubEnv("YAW_MCP_EXEC_CONCURRENCY", "64");
      await exec({ steps });
      expect(stats.peak).toBe(MAX_EXEC_CONCURRENCY);
    });

    it("on failure keeps completed siblings in partial and names every failed child", async () => {
      const fail = (msg: string): Reply => ({ content: [{ type: "text", text: msg }], isError: true });
      connect(priv, "gh", {
        ok1: () => text("one"),
        bad1: () => fail("first failure"),
        ok2: () => text("two"),
        bad2: () => fail("second failure"),
        before: () => text("earlier"),
        after: () => text("unreached"),
      });
      const result = await exec({
        steps: [
          { id: "pre", tool: "gh_before" },
          {
            parallel: [
              { id: "a", tool: "gh_ok1" },
              { id: "b", tool: "gh_bad1" },
              { id: "c", tool: "gh_ok2" },
              { id: "d", tool: "gh_bad2" },
            ],
          },
          { id: "z", tool: "gh_after" },
        ],
      });
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({
        ok: false,
        failedStep: "b",
        error: "first failure",
        partial: { pre: "earlier", a: "one", c: "two" },
        alsoFailed: [{ step: "d", error: "second failure" }],
      });
    });

    it("names the children it never launched after a failure", async () => {
      vi.stubEnv("YAW_MCP_EXEC_CONCURRENCY", "1");
      const { stats } = connect(priv, "gh", {
        bad: () => ({ content: [{ type: "text", text: "boom" }], isError: true }),
        ok: () => text("x"),
      });
      const result = await exec({
        steps: [
          {
            parallel: [
              { id: "a", tool: "gh_bad" },
              { id: "b", tool: "gh_ok" },
              { id: "c", tool: "gh_ok" },
            ],
          },
        ],
      });
      expect(body(result)).toEqual({ ok: false, failedStep: "a", error: "boom", partial: {}, notRun: ["b", "c"] });
      expect(stats.calls).toHaveLength(1);
    });

    it("calls no child when one child's ref cannot resolve", async () => {
      const { stats } = connect(priv, "gh", { src: () => text({ n: 1 }), use: () => text("x") });
      const result = await exec({
        steps: [
          { id: "s", tool: "gh_src" },
          {
            parallel: [
              { id: "a", tool: "gh_use", args: { v: { $ref: "s.n" } } },
              { id: "b", tool: "gh_use", args: { v: { $ref: "s.absent" } } },
            ],
          },
        ],
      });
      expect(body(result).failedStep).toBe("b");
      expect(stats.calls.map((c) => c.name)).toEqual(["src"]);
    });
  });

  describe("forEach", () => {
    it("calls once per element with $item and $index, and outputs an array in input order", async () => {
      const { stats } = connect(priv, "gh", {
        list: () => text({ items: [{ id: "a" }, { id: "b" }, { id: "c" }] }),
        // Later items finish first.
        get: async (args) => {
          await sleep(30 - 10 * (args.i as number));
          return text({ got: args.id, big: "y".repeat(50) });
        },
        sum: () => text("summed"),
      });
      const result = await exec({
        steps: [
          { id: "l", tool: "gh_list" },
          {
            id: "each",
            tool: "gh_get",
            forEach: { $ref: "l.items" },
            args: { id: { $ref: "$item.id" }, i: { $ref: "$index" }, all: { $ref: "l.items[0].id" } },
            pick: ["got"],
          },
          { id: "s", tool: "gh_sum", args: { second: { $ref: "each[1].got" }, big: { $ref: "each[2].big" } } },
        ],
      });
      const parsed = body(result);
      expect(parsed.steps.each).toEqual([{ got: "a" }, { got: "b" }, { got: "c" }]);
      expect(stats.calls.filter((c) => c.name === "get").map((c) => c.args)).toEqual([
        { id: "a", i: 0, all: "a" },
        { id: "b", i: 1, all: "a" },
        { id: "c", i: 2, all: "a" },
      ]);
      expect(stats.calls.at(-1)?.args).toEqual({ second: "b", big: "y".repeat(50) });
    });

    it("an empty array makes zero calls and binds []", async () => {
      const { stats } = connect(priv, "gh", { list: () => text({ items: [] }), get: () => text("x") });
      const result = await exec({
        steps: [
          { id: "l", tool: "gh_list" },
          { id: "each", tool: "gh_get", forEach: { $ref: "l.items" } },
        ],
      });
      expect(body(result)).toEqual({ ok: true, result: [], steps: { l: { items: [] }, each: [] } });
      expect(stats.calls.map((c) => c.name)).toEqual(["list"]);
    });

    it("fails the step with none of its calls made when the ref is not an array or is too long", async () => {
      const { stats } = connect(priv, "gh", {
        obj: () => text({ items: { not: "an array" } }),
        many: () => text(Array.from({ length: MAX_EXEC_FANOUT + 1 }, (_, i) => i)),
        get: () => text("x"),
      });
      const notArray = await exec({
        steps: [
          { id: "l", tool: "gh_obj" },
          { id: "each", tool: "gh_get", forEach: { $ref: "l.items" } },
        ],
      });
      expect(body(notArray)).toEqual({
        ok: false,
        failedStep: "each",
        error: 'step "each": forEach $ref "l.items" is not an array (object)',
        partial: { l: { items: { not: "an array" } } },
      });
      const tooMany = body(
        await exec({
          steps: [
            { id: "l", tool: "gh_many", pick: ["x"] },
            { id: "each", tool: "gh_get", forEach: { $ref: "l" } },
          ],
        }),
      );
      expect(tooMany.failedStep).toBe("each");
      expect(tooMany.error).toBe(
        `step "each": forEach over ${MAX_EXEC_FANOUT + 1} items; max is ${MAX_EXEC_FANOUT}. No call of this step ran.`,
      );
      expect(stats.calls.filter((c) => c.name === "get")).toEqual([]);
    });

    it("stops at the total-call cap with the offending step's calls unmade", async () => {
      const full = Array.from({ length: MAX_EXEC_FANOUT }, (_, i) => i);
      const { stats } = connect(priv, "gh", { list: () => text(full), get: () => text("x") });
      const result = body(
        await exec({
          steps: [
            { id: "l", tool: "gh_list", pick: ["x"] },
            { id: "one", tool: "gh_get", forEach: { $ref: "l" }, pick: ["x"] },
            { id: "two", tool: "gh_get", forEach: { $ref: "l" } },
          ],
        }),
      );
      // 1 + 32 made; 32 more would be 65.
      expect(result.failedStep).toBe("two");
      expect(result.error).toContain(`would pass the ${MAX_EXEC_CALLS}-call limit`);
      expect(Object.keys(result.partial)).toEqual(["l", "one"]);
      expect(stats.calls).toHaveLength(1 + MAX_EXEC_FANOUT);
      expect(stats.peak).toBe(MAX_EXEC_CONCURRENCY);
    });

    it("on failure reports what completed under fanout, and leaves the step out of partial", async () => {
      vi.stubEnv("YAW_MCP_EXEC_CONCURRENCY", "1");
      const { stats } = connect(priv, "gh", {
        list: () => text([10, 11, 12, 13]),
        get: (args) =>
          args.n === 12 ? { content: [{ type: "text", text: "no 12" }], isError: true } : text({ made: args.n }),
      });
      const result = await exec({
        steps: [
          { id: "l", tool: "gh_list" },
          { id: "each", tool: "gh_get", forEach: { $ref: "l" }, args: { n: { $ref: "$item" } } },
        ],
      });
      expect(result.isError).toBe(true);
      expect(body(result)).toEqual({
        ok: false,
        failedStep: "each",
        error: "no 12",
        partial: { l: [10, 11, 12, 13] },
        fanout: { step: "each", total: 4, done: { "0": { made: 10 }, "1": { made: 11 } }, failed: [2], notRun: [3] },
      });
      expect(stats.calls).toHaveLength(4);
    });

    it("resolves every item's args before the first call", async () => {
      const { stats } = connect(priv, "gh", { list: () => text([{ id: 1 }, {}]), get: () => text("x") });
      const result = body(
        await exec({
          steps: [
            { id: "l", tool: "gh_list" },
            { id: "each", tool: "gh_get", forEach: { $ref: "l" }, args: { id: { $ref: "$item.id" } } },
          ],
        }),
      );
      expect(result.error).toBe(
        'step "each": Bad $ref "$item.id": no property "id" on step output (item 1). No call of this step ran.',
      );
      expect(stats.calls.map((c) => c.name)).toEqual(["list"]);
    });

    it("binds per-item structuredContent for a later [structured] ref", async () => {
      const { stats } = connect(priv, "gh", {
        list: () => text([1, 2]),
        get: (args) => ({ ...text("t"), structuredContent: { sq: (args.n as number) ** 2 } }),
        use: () => text("x"),
      });
      await exec({
        steps: [
          { id: "l", tool: "gh_list" },
          { id: "each", tool: "gh_get", forEach: { $ref: "l" }, args: { n: { $ref: "$item" } } },
          { id: "u", tool: "gh_use", args: { v: { $ref: "each[structured][1].sq" } } },
        ],
      });
      expect(stats.calls.at(-1)?.args).toEqual({ v: 4 });
    });

    it("launches nothing more once cancelled, and releases its pins", async () => {
      vi.stubEnv("YAW_MCP_EXEC_CONCURRENCY", "1");
      const controller = new AbortController();
      const { stats } = connect(priv, "gh", {
        list: () => text([0, 1, 2]),
        get: () => {
          controller.abort();
          return text("made");
        },
      });
      const result = await exec(
        {
          steps: [
            { id: "l", tool: "gh_list" },
            { id: "each", tool: "gh_get", forEach: { $ref: "l" } },
          ],
        },
        controller.signal,
      );
      const parsed = body(result);
      expect(parsed.ok).toBe(false);
      expect(parsed.failedStep).toBe("each");
      expect(parsed.fanout.notRun).toEqual([1, 2]);
      expect(stats.calls.filter((c) => c.name === "get")).toHaveLength(1);
      expect(priv.inflightCalls.size).toBe(0);
    });

    it("ticks the idle reaper once for the whole exec, and books every call", async () => {
      connect(priv, "gh", { list: () => text([1, 2, 3]), get: () => text("fine") });
      const track = vi.spyOn(priv, "trackUsageForNamespaces");
      await exec({
        steps: [
          { id: "l", tool: "gh_list" },
          { id: "each", tool: "gh_get", forEach: { $ref: "l" } },
        ],
      });
      expect(track).toHaveBeenCalledTimes(1);
      expect(track).toHaveBeenCalledWith(["gh"]);
      expect(priv.learning.get("gh")?.dispatched).toBe(4);
      expect(priv.inflightCalls.size).toBe(0);
    });

    it("splits the blame with the forEach source when an item fails on its input", async () => {
      connect(priv, "prod", { make: () => text(["bad-input"]) });
      connect(priv, "cons", {
        use: () => ({ content: [{ type: "text", text: "MCP error -32602: Input validation error" }], isError: true }),
      });
      await exec({
        steps: [
          { id: "p", tool: "prod_make" },
          { id: "c", tool: "cons_use", forEach: { $ref: "p" }, args: { x: { $ref: "$item" } } },
        ],
      });
      expect(priv.learning.get("prod")?.dispatched).toBe(1);
      expect(priv.learning.get("prod")?.succeeded).toBeCloseTo(0.5, 5);
      expect(priv.learning.get("cons")?.succeeded).toBeCloseTo(0.5, 5);
    });
  });
});
