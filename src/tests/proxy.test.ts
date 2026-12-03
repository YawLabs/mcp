import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LITE_META_TOOL_NAMES, META_TOOLS } from "../meta-tools.js";
import {
  __resetCallTimeout,
  type BuiltinResource,
  buildPromptList,
  buildPromptRoutes,
  buildResourceList,
  buildResourceRoutes,
  buildToolList,
  buildToolRoutes,
  compareNamespaces,
  isCancelledResult,
  isRoutingFaultResult,
  type PromptRoute,
  type ResourceRoute,
  resolveToolInput,
  routePromptGet,
  routeResourceRead,
  routeToolCall,
} from "../proxy.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";

// The result-byte counters every ConnectionHealth carries (types.ts). Spelled
// once, and spread into the fixtures below, so the health literals in this file
// stay about the thing each test is actually asserting.
const ZERO_BYTES = { resultBytesUpstream: 0, resultBytesDownstream: 0 };

function makeInactiveServer(
  namespace: string,
  cachedTools: Array<{ name: string; description?: string }>,
): UpstreamServerConfig {
  return {
    id: `id-${namespace}`,
    name: namespace,
    namespace,
    type: "local",
    isActive: true,
    toolCache: cachedTools,
  };
}

function makeConnection(
  namespace: string,
  tools: string[],
  resources: string[] = [],
  prompts: string[] = [],
): UpstreamConnection {
  return {
    config: { id: "1", name: namespace, namespace, type: "local", isActive: true },
    client: {} as any,
    transport: {} as any,
    tools: tools.map((name) => ({
      name,
      namespacedName: `${namespace}_${name}`,
      inputSchema: { type: "object" },
    })),
    resources: resources.map((uri) => ({
      uri,
      namespacedUri: `connect://${namespace}/${uri}`,
      name: uri,
    })),
    prompts: prompts.map((name) => ({
      name,
      namespacedName: `${namespace}_${name}`,
    })),
    health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, ...ZERO_BYTES },
    status: "connected",
  } as UpstreamConnection;
}

/** Run `fn` with process.stderr.write captured, returning every line the
 *  logger wrote alongside whatever `fn` returned. The real writer is restored
 *  even when `fn` throws.
 *
 *  Assertions belong AFTER the call, not inside `fn`: a failing expect while
 *  stderr is monkey-patched swallows the diff vitest would otherwise print.
 *  Pair it with pinLogLevel -- log() consults YAW_MCP_LOG_LEVEL, else
 *  LOG_LEVEL, per call, so an ambient `error` in either makes a "warns"
 *  assertion fail and a "does NOT warn" assertion pass for the wrong reason. */
function withCapturedStderr<T>(fn: () => T): { writes: string[]; value: T } {
  const writes: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: string | Uint8Array) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  try {
    return { writes, value: fn() };
  } finally {
    process.stderr.write = original;
  }
}

/** withCapturedStderr for an async `fn`: the sync form restores the writer as
 *  soon as `fn` RETURNS, which for a promise is before any of the awaited
 *  work has logged anything. */
async function withCapturedStderrAsync<T>(fn: () => Promise<T>): Promise<{ writes: string[]; value: T }> {
  const writes: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = (chunk: string | Uint8Array) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  };
  try {
    return { writes, value: await fn() };
  } finally {
    process.stderr.write = original;
  }
}

/** Pin the log level for a describe whose assertions read captured stderr:
 *  LOG_LEVEL set, and YAW_MCP_LOG_LEVEL (which wins over it) cleared. */
function pinLogLevel(): void {
  beforeEach(() => {
    vi.stubEnv("LOG_LEVEL", "warn");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
}

describe("buildToolList", () => {
  it("includes meta-tools first", () => {
    const connections = new Map<string, UpstreamConnection>();
    const tools = buildToolList(connections);
    const metaNames = Object.values(META_TOOLS).map((m) => m.name);
    expect(tools.length).toBe(metaNames.length);
    for (const name of metaNames) {
      expect(tools.some((t) => t.name === name)).toBe(true);
    }
  });

  it("includes upstream tools after meta-tools", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["create_issue", "list_prs"]));
    const tools = buildToolList(connections);
    const metaCount = Object.keys(META_TOOLS).length;
    expect(tools.length).toBe(metaCount + 2);
    expect(tools[metaCount].name).toBe("gh_create_issue");
    expect(tools[metaCount + 1].name).toBe("gh_list_prs");
  });

  it("includes tools from multiple connections", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["create_issue"]));
    connections.set("slack", makeConnection("slack", ["send_message"]));
    const tools = buildToolList(connections);
    const metaCount = Object.keys(META_TOOLS).length;
    expect(tools.length).toBe(metaCount + 2);
  });

  it("forwards title, outputSchema and _meta from upstream tool defs", () => {
    const conn = makeConnection("srv", ["structured"]);
    conn.tools[0].title = "Structured Tool";
    conn.tools[0].outputSchema = { type: "object", properties: { ok: { type: "boolean" } } };
    conn.tools[0]._meta = { "example.com/k": 1 };
    const connections = new Map<string, UpstreamConnection>([["srv", conn]]);

    const tools = buildToolList(connections);
    const entry = tools.find((t) => t.name === "srv_structured");
    expect(entry).toBeDefined();
    // The structured-output contract must survive the proxy: routeToolCall
    // passes structuredContent through verbatim, so the advertised schema
    // has to travel with the tool for clients to validate against.
    expect(entry?.title).toBe("Structured Tool");
    expect(entry?.outputSchema).toEqual({ type: "object", properties: { ok: { type: "boolean" } } });
    expect(entry?._meta).toEqual({ "example.com/k": 1 });
  });
});

describe("buildToolRoutes", () => {
  it("maps namespaced names to original names", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["create_issue"]));
    const routes = buildToolRoutes(connections);
    expect(routes.get("gh_create_issue")).toEqual({ namespace: "gh", originalName: "create_issue" });
  });

  it("handles multiple connections", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["create_issue"]));
    connections.set("slack", makeConnection("slack", ["send_message"]));
    const routes = buildToolRoutes(connections);
    expect(routes.size).toBe(2);
    expect(routes.get("slack_send_message")).toEqual({ namespace: "slack", originalName: "send_message" });
  });
});

describe("buildToolList — deferred tools from inactive-but-cached servers", () => {
  it("emits deferred entries with a permissive placeholder schema", () => {
    const connections = new Map<string, UpstreamConnection>();
    const inactive = [makeInactiveServer("gh", [{ name: "create_issue", description: "open a new issue" }])];
    const tools = buildToolList(connections, inactive);
    const entry = tools.find((t) => t.name === "gh_create_issue");
    expect(entry).toBeDefined();
    // Permissive placeholder — the upstream's real schema is unknown
    // until first activation, so any-object is the safest stand-in.
    expect(entry?.inputSchema).toEqual({ type: "object", properties: {}, additionalProperties: true });
    // Cached description is preserved; a bracketed yaw-mcp note is appended
    // so the client knows activation hasn't happened yet.
    expect(entry?.description).toContain("open a new issue");
    expect(entry?.description).toContain("not yet connected");
  });

  it("an active connection with the same namespace wins over a deferred entry", () => {
    // Safety rail: if a server's real tool set exposes create_issue AND
    // its cached tools also include create_issue, the LIVE definition
    // (real inputSchema, real description) must not be shadowed by a
    // placeholder — clients would see their valid call fail validation.
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["create_issue"]));
    const inactive = [makeInactiveServer("gh", [{ name: "create_issue", description: "stale cached version" }])];
    const tools = buildToolList(connections, inactive);
    const ghTools = tools.filter((t) => t.name === "gh_create_issue");
    expect(ghTools.length).toBe(1);
    // The live schema { type: "object" } from makeConnection, not the
    // placeholder — ensures we didn't overwrite.
    expect(ghTools[0].inputSchema).toEqual({ type: "object" });
  });

  it("stands the activation note alone when the cached tool has no description", () => {
    // The other half of deferredDescription: with nothing to prepend, the
    // note must be the WHOLE description -- not "undefined\n\n[note]", and
    // not a leading blank line. A whitespace-only cached description takes
    // the same path (the `.trim()` is what makes it falsy).
    const bare = buildToolList(new Map(), [makeInactiveServer("gh", [{ name: "create_issue" }])]);
    const bareEntry = bare.find((t) => t.name === "gh_create_issue");
    expect(bareEntry?.description).toBe('[yaw-mcp: server "gh" not yet connected — first call activates it]');

    const blank = buildToolList(new Map(), [makeInactiveServer("gh", [{ name: "create_issue", description: "  " }])]);
    expect(blank.find((t) => t.name === "gh_create_issue")?.description).toBe(bareEntry?.description);
  });

  it("emits ONE entry when two INACTIVE servers flatten to the same name", () => {
    // buildToolRoutes warns about this pair and keeps the first cached
    // server; the LIST has to agree, or the client is shown a placeholder
    // belonging to a namespace dispatch will never reach.
    const tools = buildToolList(new Map(), [
      makeInactiveServer("gh", [{ name: "actions_list", description: "first-cached" }]),
      makeInactiveServer("gh_actions", [{ name: "list", description: "second-cached" }]),
    ]);
    const collided = tools.filter((t) => t.name === "gh_actions_list");
    expect(collided).toHaveLength(1);
    expect(collided[0].description).toContain("first-cached");
    expect(collided[0].description).not.toContain("second-cached");
  });

  it("skips inactive servers whose toolCache is missing or empty", () => {
    const connections = new Map<string, UpstreamConnection>();
    const inactive: UpstreamServerConfig[] = [
      { id: "a", name: "a", namespace: "a", type: "local", isActive: true },
      { id: "b", name: "b", namespace: "b", type: "local", isActive: true, toolCache: [] },
    ];
    const tools = buildToolList(connections, inactive);
    const meta = Object.keys(META_TOOLS).length;
    expect(tools.length).toBe(meta);
  });
});

describe("buildToolList — tool filters", () => {
  it("applies a namespace filter to ACTIVE tools", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["create_issue", "list_prs"]));
    const filters = new Map([["gh", new Set(["create_issue"])]]);
    const tools = buildToolList(connections, [], filters);
    expect(tools.some((t) => t.name === "gh_create_issue")).toBe(true);
    expect(tools.some((t) => t.name === "gh_list_prs")).toBe(false);
  });

  it("applies the SAME filter to deferred entries from an idle server", () => {
    // Without this, a filtered-out tool reappears in tools/list the moment
    // its server goes idle: the deferred branch would advertise the full
    // cached set while the filter still applies to the live one.
    const connections = new Map<string, UpstreamConnection>();
    const inactive = [makeInactiveServer("gh", [{ name: "create_issue" }, { name: "list_prs" }])];
    const filters = new Map([["gh", new Set(["create_issue"])]]);
    const tools = buildToolList(connections, inactive, filters);
    expect(tools.some((t) => t.name === "gh_create_issue")).toBe(true);
    expect(tools.some((t) => t.name === "gh_list_prs")).toBe(false);
  });

  it("leaves an unfiltered namespace's deferred entries alone", () => {
    const connections = new Map<string, UpstreamConnection>();
    const inactive = [makeInactiveServer("slack", [{ name: "send_message" }])];
    const filters = new Map([["gh", new Set(["create_issue"])]]);
    const tools = buildToolList(connections, inactive, filters);
    expect(tools.some((t) => t.name === "slack_send_message")).toBe(true);
  });
});

describe("buildToolList -- the blockedTools deny predicate", () => {
  // The 6th argument is the ONLY thing that keeps a `blockedTools`-denied
  // tool off the advertised tools/list: server.ts hands it isToolDenied and
  // nothing downstream of buildToolList filters the surface again. Both
  // branches need their own case -- the live one and the tool-cache one are
  // separate `continue`s, so a regression can drop either alone.
  const deny = (wireName: string) => wireName === "gh_delete_repo" || wireName === "tailscale_down";

  it("hides a denied tool from a LIVE connection and keeps its siblings", () => {
    const connections = new Map([["gh", makeConnection("gh", ["create_issue", "delete_repo"])]]);
    const names = buildToolList(connections, [], undefined, "full", undefined, deny).map((t) => t.name);
    expect(names).not.toContain("gh_delete_repo");
    // The deny is per TOOL, not per namespace: the rest of gh must survive,
    // or a single blocked tool would quietly cost the user its whole server.
    expect(names).toContain("gh_create_issue");
  });

  it("hides a denied tool rendered from a DORMANT server's tool cache", () => {
    // The placeholder path is the one that bites in practice: a blocked tool
    // on an idle server would otherwise be advertised (name, description and
    // all) right up until the server is activated, so the model sees a tool
    // the call gate will always refuse.
    const inactive = [makeInactiveServer("tailscale", [{ name: "status" }, { name: "down" }])];
    const names = buildToolList(new Map(), inactive, undefined, "full", undefined, deny).map((t) => t.name);
    expect(names).not.toContain("tailscale_down");
    expect(names).toContain("tailscale_status");
  });

  it("hides a denied tool from the list but leaves its ROUTE intact", () => {
    // Hiding and routing are deliberately different answers, and buildToolRoutes
    // takes no deny predicate at all. Dropping the route instead would make a
    // call by name return `Unknown tool`, which reads as a typo and sends the
    // model hunting for a name that is right there; the block has to announce
    // itself at the call gate. Covers both branches -- live and deferred.
    const connections = new Map([["gh", makeConnection("gh", ["create_issue", "delete_repo"])]]);
    const inactive = [makeInactiveServer("tailscale", [{ name: "status" }, { name: "down" }])];
    const names = buildToolList(connections, inactive, undefined, "full", undefined, deny).map((t) => t.name);
    expect(names).not.toContain("gh_delete_repo");
    expect(names).not.toContain("tailscale_down");

    const routes = buildToolRoutes(connections, inactive);
    expect(routes.get("gh_delete_repo")).toEqual({ namespace: "gh", originalName: "delete_repo" });
    expect(routes.get("tailscale_down")).toEqual({
      namespace: "tailscale",
      originalName: "down",
      deferred: true,
    });
  });

  it("still applies the deny in gateway mode, on an ACTIVATED namespace", () => {
    // Gateway is the policy default, so a deny that only worked under `full`
    // would be dead code in every real session. Activation is the one thing
    // that puts a namespace's live tools back on the wire -- the deny has to
    // outlive it.
    const connections = new Map([["gh", makeConnection("gh", ["create_issue", "delete_repo"])]]);
    const names = buildToolList(connections, [], undefined, "gateway", new Set(["gh"]), deny).map((t) => t.name);
    expect(names).toContain("gh_create_issue");
    expect(names).not.toContain("gh_delete_repo");
  });

  it("outranks a per-namespace tool filter that allows the denied tool", () => {
    // Filters are the model's own per-session narrowing; a deny is the user's
    // policy and is refused at the call gate too. So the filter can only ever
    // subtract -- an allow-list naming a denied tool must not resurrect it.
    const connections = new Map([["gh", makeConnection("gh", ["create_issue", "delete_repo"])]]);
    const filters = new Map([["gh", new Set(["delete_repo"])]]);
    // Control: that same filter WITHOUT the deny is what surfaces the tool,
    // so the assertion below cannot pass just because the filter emptied the
    // namespace.
    expect(buildToolList(connections, [], filters).map((t) => t.name)).toContain("gh_delete_repo");
    const names = buildToolList(connections, [], filters, "full", undefined, deny).map((t) => t.name);
    expect(names).not.toContain("gh_delete_repo");
  });

  it("never hides a meta-tool, even when the predicate denies its name", () => {
    // The call gate runs after every meta-tool branch on purpose (see the
    // server-side "never blocks a meta-tool" case): blocking one would
    // disable the surface the user manages the block with. The LIST has to
    // agree, or the tool the refusal text points at is invisible.
    const metaName = Object.values(META_TOOLS)[0].name;
    const tools = buildToolList(new Map(), [], undefined, "full", undefined, (n) => n === metaName);
    expect(tools.map((t) => t.name)).toContain(metaName);
    expect(tools).toHaveLength(Object.keys(META_TOOLS).length);
  });
});

describe("buildToolList — cross-namespace name collisions", () => {
  pinLogLevel();

  // The basic two-live-namespaces case (ONE entry, owned by the route
  // winner) is pinned with the route warning in "buildToolRoutes --
  // active-vs-active collisions" below.

  // REGRESSION: the list used to decide the winner by its own `seen` set,
  // which a namespace hidden by gateway/lite exposure (or a tool hidden by a
  // filter) never reached -- so it advertised the NEXT namespace's tool under
  // a wire name the route table still sent to the hidden one. Whatever the
  // list shows under a name must be what a call to that name runs.
  const collide = (): Map<string, UpstreamConnection> => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["actions_list"], ["x/y"], ["review_pr"]));
    connections.set("gh_actions", makeConnection("gh_actions", ["list", "other"]));
    return connections;
  };

  it.each([
    "gateway",
    "lite",
  ] as const)("does not list the loser of a collision when %s hides the winner's namespace", (exposure) => {
    const connections = collide();
    // `gh` is connected (prewarmed) but only `gh_actions` was activated.
    const names = buildToolList(connections, [], undefined, exposure, new Set(["gh_actions"])).map((t) => t.name);
    expect(buildToolRoutes(connections, [], true).get("gh_actions_list")?.namespace).toBe("gh");
    expect(names).not.toContain("gh_actions_list");
    // The rest of the exposed namespace is untouched.
    expect(names).toContain("gh_actions_other");
  });

  it("does not list the loser of a collision when a filter hides the winner's tool", () => {
    const connections = collide();
    const filters = new Map([["gh", new Set<string>()]]);
    const names = buildToolList(connections, [], filters).map((t) => t.name);
    expect(names).not.toContain("gh_actions_list");
    expect(names).toContain("gh_actions_other");
  });

  it("applies the same ownership rule to deferred placeholders", () => {
    const inactive = [
      makeInactiveServer("gh", [{ name: "actions_list" }]),
      makeInactiveServer("gh_actions", [{ name: "list" }, { name: "other" }]),
    ];
    const filters = new Map([["gh", new Set<string>()]]);
    const names = buildToolList(new Map(), inactive, filters).map((t) => t.name);
    expect(buildToolRoutes(new Map(), inactive, true).get("gh_actions_list")?.namespace).toBe("gh");
    expect(names).not.toContain("gh_actions_list");
    expect(names).toContain("gh_actions_other");
  });

  it("holds for prompts and resources under gateway exposure too", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", [], [], ["review_pr"]));
    connections.set("gh_review", makeConnection("gh_review", [], [], ["pr", "other"]));
    const prompts = buildPromptList(connections, "gateway", new Set(["gh_review"])).map((p) => p.name);
    expect(buildPromptRoutes(connections, true).get("gh_review_pr")?.namespace).toBe("gh");
    expect(prompts).toEqual(["gh_review_other"]);

    // Two namespaces publishing one flattened uri: force it, since
    // `connect://<ns>/<uri>` only collides for crafted values.
    const a = makeConnection("a", [], ["shared"]);
    const b = makeConnection("b", [], ["shared", "own"]);
    b.resources[0].namespacedUri = a.resources[0].namespacedUri;
    const rconns = new Map<string, UpstreamConnection>([
      ["a", a],
      ["b", b],
    ]);
    const uris = buildResourceList(rconns, [], "gateway", new Set(["b"])).map((r) => r.uri);
    expect(buildResourceRoutes(rconns, true).get("connect://a/shared")?.namespace).toBe("a");
    expect(uris).toEqual(["connect://b/own"]);
  });

  it("builds its ownership table without logging the collision a second time", () => {
    // collide() only has a TOOL collision, so on its own the prompt and
    // resource builders would have nothing to stay quiet about. Add one of
    // each: gh:review_pr / gh_review:pr flatten to one prompt name, and the
    // resource uri is forced (see the gateway test above for why).
    const connections = collide();
    const ghReview = makeConnection("gh_review", [], ["z"], ["pr"]);
    const gh = connections.get("gh");
    if (!gh) throw new Error("collide() lost its gh connection");
    ghReview.resources[0].namespacedUri = gh.resources[0].namespacedUri;
    connections.set("gh_review", ghReview);

    // Control: the route builders, asked directly, DO warn about all three --
    // otherwise the silence below proves nothing about the `quiet` argument.
    const loud = withCapturedStderr(() => {
      buildToolRoutes(connections);
      buildPromptRoutes(connections);
      buildResourceRoutes(connections);
    }).writes.join("");
    expect(loud).toContain("Tool route collision");
    expect(loud).toContain("Prompt route collision");
    expect(loud).toContain("Resource route collision");

    const { writes } = withCapturedStderr(() => {
      buildToolList(connections);
      buildPromptList(connections);
      buildResourceList(connections);
    });
    expect(writes.join("")).not.toContain("collision");
  });

  it("does not let an upstream tool duplicate a meta-tool name", () => {
    const metaName = Object.values(META_TOOLS)[0].name;
    const connections = new Map<string, UpstreamConnection>();
    // Craft a connection whose namespaced name IS a meta-tool name.
    const conn = makeConnection("ns", ["x"]);
    conn.tools[0].namespacedName = metaName;
    connections.set("ns", conn);
    const tools = buildToolList(connections);
    expect(tools.filter((t) => t.name === metaName)).toHaveLength(1);
  });
});

describe("resolveToolInput (#232)", () => {
  const route = (namespace: string, originalName: string) => ({ namespace, originalName });
  const routes = new Map([
    ["puppeteer_puppeteer_navigate", route("puppeteer", "puppeteer_navigate")],
    ["a_shared", route("a", "shared")],
    ["b_shared", route("b", "shared")],
    ["gh_list_prs", route("gh", "list_prs")],
  ]);
  const inventory: Array<[string, string[]]> = [
    ["puppeteer", ["puppeteer_navigate"]],
    ["a", ["shared"]],
    ["b", ["shared"]],
    ["gh", ["list_prs"]],
  ];

  it("returns a known route unchanged, so a served name never shifts", () => {
    expect(resolveToolInput("gh_list_prs", routes, inventory)).toEqual({ kind: "route", wire: "gh_list_prs" });
  });

  it("resolves a bare upstream name only one server has to its wire name", () => {
    expect(resolveToolInput("puppeteer_navigate", routes, inventory)).toEqual({
      kind: "route",
      wire: "puppeteer_puppeteer_navigate",
    });
    expect(resolveToolInput("list_prs", routes, inventory)).toEqual({ kind: "route", wire: "gh_list_prs" });
  });

  it("refuses a bare name two servers have, naming the candidates", () => {
    expect(resolveToolInput("shared", routes, inventory)).toEqual({
      kind: "ambiguous",
      candidates: ["a_shared", "b_shared"],
    });
  });

  it("does not resolve a name with no owner, or one whose wire name does not route to its owner", () => {
    expect(resolveToolInput("nope", routes, inventory)).toEqual({ kind: "unknown" });
    // "x" is in c's list but c_x has no route (shadowed, or filtered out).
    expect(resolveToolInput("x", routes, [["c", ["x"]]])).toEqual({ kind: "unknown" });
  });

  it("does not resolve an alias whose wire name routes to ANOTHER server", () => {
    // gh's actions_list and gh_actions's list both flatten to gh_actions_list,
    // and the route went to gh. `list` has the single owner gh_actions, so
    // resolving it would call gh's actions_list -- a different server's tool.
    const flattened = new Map([["gh_actions_list", route("gh", "actions_list")]]);
    expect(
      resolveToolInput("list", flattened, [
        ["gh", ["actions_list"]],
        ["gh_actions", ["list"]],
      ]),
    ).toEqual({ kind: "unknown" });
  });

  it("does not resolve an alias whose wire name is a meta-tool's name", () => {
    // The meta-tool shadows the route, so the upstream tool is unreachable by
    // wire name; the alias must not reach it either.
    const shadowed = new Map([
      ["mcp_connect_health", route("mcp_connect", "health")],
      ["mcp_connect_exec", route("mcp", "connect_exec")],
    ]);
    expect(resolveToolInput("health", shadowed, [["mcp_connect", ["health"]]])).toEqual({ kind: "unknown" });
    expect(resolveToolInput("connect_exec", shadowed, [["mcp", ["connect_exec"]]])).toEqual({ kind: "unknown" });
  });

  it("never names a meta-tool's wire name as a candidate for an ambiguous alias", () => {
    // mcp_connect_health is yaw-mcp's own health meta-tool, so the
    // mcp_connect server's upstream `health` is unreachable: it is not an
    // owner, and `health` resolves to the one server that can be called.
    const shadowed = new Map([
      ["mcp_connect_health", route("mcp_connect", "health")],
      ["other_health", route("other", "health")],
    ]);
    expect(
      resolveToolInput("health", shadowed, [
        ["mcp_connect", ["health"]],
        ["other", ["health"]],
      ]),
    ).toEqual({ kind: "route", wire: "other_health" });
    const three = new Map([...shadowed, ["third_health", route("third", "health")]]);
    expect(
      resolveToolInput("health", three, [
        ["mcp_connect", ["health"]],
        ["other", ["health"]],
        ["third", ["health"]],
      ]),
    ).toEqual({ kind: "ambiguous", candidates: ["other_health", "third_health"] });
  });

  it("does not resolve a name prefixed by another installed namespace", () => {
    // repo has an upstream tool literally named git_status; git is installed
    // but its tools are not known yet, so git_status means git's `status`.
    const repo = new Map([["repo_git_status", route("repo", "git_status")]]);
    const inv: Array<[string, string[]]> = [["repo", ["git_status"]]];
    expect(resolveToolInput("git_status", repo, inv, ["repo", "git"])).toEqual({ kind: "unknown" });
    // Without git installed it is just repo's tool.
    expect(resolveToolInput("git_status", repo, inv, ["repo"])).toEqual({ kind: "route", wire: "repo_git_status" });
    // The owner's own prefix never blocks it: puppeteer_navigate still resolves.
    expect(resolveToolInput("puppeteer_navigate", routes, inventory, ["puppeteer", "gh", "a", "b"])).toEqual({
      kind: "route",
      wire: "puppeteer_puppeteer_navigate",
    });
  });
});

describe("buildToolRoutes — deferred routes", () => {
  pinLogLevel();

  it("marks deferred: true for routes generated from toolCache", () => {
    const connections = new Map<string, UpstreamConnection>();
    const inactive = [makeInactiveServer("gh", [{ name: "create_issue" }])];
    const routes = buildToolRoutes(connections, inactive);
    const route = routes.get("gh_create_issue");
    expect(route).toEqual({ namespace: "gh", originalName: "create_issue", deferred: true });
  });

  it("an active route takes precedence over a deferred one for the same name", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["create_issue"]));
    const inactive = [makeInactiveServer("gh", [{ name: "create_issue" }])];
    const routes = buildToolRoutes(connections, inactive);
    const route = routes.get("gh_create_issue");
    // No deferred flag — the active route wins. Without this rule a
    // tools/call on a live tool could get routed through the deferred
    // branch and activateOne would be called on an already-connected
    // server, racing with the real dispatch.
    expect(route?.deferred).toBeUndefined();
    expect(route?.namespace).toBe("gh");
    expect(route?.originalName).toBe("create_issue");
  });

  it("warns when two DEFERRED servers collide on the same namespaced name", () => {
    // First cached server wins; the loser's tool is unreachable until an
    // operator renames a namespace, so the collision must not be silent.
    // (The active-vs-deferred case above is intended shadowing -- no warn.)
    const { writes, value: routes } = withCapturedStderr(() =>
      buildToolRoutes(new Map(), [
        makeInactiveServer("gh", [{ name: "actions_list" }]),
        makeInactiveServer("gh_actions", [{ name: "list" }]),
      ]),
    );
    // First writer wins.
    expect(routes.get("gh_actions_list")).toEqual({
      namespace: "gh",
      originalName: "actions_list",
      deferred: true,
    });
    expect(writes.some((w) => w.includes("Deferred tool route collision"))).toBe(true);
  });

  it("does NOT warn when an active route shadows a deferred one", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["actions_list"]));
    const { writes } = withCapturedStderr(() =>
      buildToolRoutes(connections, [makeInactiveServer("gh_actions", [{ name: "list" }])]),
    );
    expect(writes.some((w) => w.includes("collision"))).toBe(false);
  });
});

describe("buildToolRoutes — active-vs-active collisions", () => {
  pinLogLevel();

  it("warns when two LIVE upstreams flatten to the same namespaced name", () => {
    // (ns=`gh`, tool=`actions_list`) and (ns=`gh_actions`, tool=`list`) both
    // render `gh_actions_list`. This used to be silent, so an operator had no
    // way to know one upstream's tool had become unreachable.
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["actions_list"]));
    connections.set("gh_actions", makeConnection("gh_actions", ["list"]));
    const { writes, value: routes } = withCapturedStderr(() => buildToolRoutes(connections));
    const warning = writes.find((w) => w.includes("Tool route collision"));
    expect(warning).toBeDefined();
    // Both sides are named so the operator knows which namespace to rename.
    expect(warning).toContain("gh_actions_list");
    expect(warning).toContain("gh_actions");
    // FIRST writer wins, and it must be the SAME winner buildToolList
    // picks. Regression guard: routes used to be last-writer-wins while
    // buildToolList's `seen` guard is first-writer-wins, so a collision
    // meant the model was shown `gh`'s description + inputSchema while a
    // call dispatched to `gh_actions` -- schema and execution pointing at
    // two different upstreams, with a later-activated server able to
    // capture an earlier one's traffic.
    expect(routes.get("gh_actions_list")).toEqual({ namespace: "gh", originalName: "actions_list" });
    expect(routes.size).toBe(1);

    // Pin the AGREEMENT itself, not just each side's value: whatever
    // tools/list advertises must be what dispatch resolves to. Tag each
    // upstream's inputSchema so the advertised entry is attributable --
    // the two tools are otherwise indistinguishable once flattened.
    const ghConn = connections.get("gh") as UpstreamConnection;
    const actionsConn = connections.get("gh_actions") as UpstreamConnection;
    ghConn.tools[0].inputSchema = { type: "object", properties: { from: { const: "gh" } } };
    actionsConn.tools[0].inputSchema = { type: "object", properties: { from: { const: "gh_actions" } } };

    const advertised = buildToolList(connections);
    const collided = advertised.filter((t) => t.name === "gh_actions_list");
    // MCP tool names must be unique: ONE entry, and the loser is dropped
    // rather than listed under some other name.
    expect(collided).toHaveLength(1);
    expect(advertised).toHaveLength(Object.keys(META_TOOLS).length + 1);
    const advertisedFrom = (collided[0].inputSchema as { properties: { from: { const: string } } }).properties.from
      .const;
    // Same namespace on both surfaces. Fails if either flips independently.
    expect(advertisedFrom).toBe("gh");
    // Captured too: the rebuild warns a second time, and that line is noise
    // in the run's real stderr, not part of what this test asserts.
    const { value: rebuilt } = withCapturedStderr(() => buildToolRoutes(connections));
    expect(rebuilt.get("gh_actions_list")?.namespace).toBe(advertisedFrom);
  });

  it("still resolves the same owner when the caller asks for a quiet build", () => {
    // `quiet` exists for a caller that builds a THROWAWAY table to ASK who
    // owns a name -- runActivateOne, before its message claims one -- and
    // whose activation rebuilds the real table moments later and logs the
    // collision from there. Without it the operator sees every collision
    // twice per activation. The routing answer must be unchanged: if the
    // flag ever gated more than the log, activate would report against a
    // different table from the one that serves the call.
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", ["actions_list"]));
    connections.set("gh_actions", makeConnection("gh_actions", ["list"]));
    // Two IDLE servers that flatten together as well, so both warnings in
    // this function are on the loud path and both have to fall silent.
    const deferred = [
      makeInactiveServer("ci", [{ name: "run_list" }]),
      makeInactiveServer("ci_run", [{ name: "list" }]),
    ];

    const loud = withCapturedStderr(() => buildToolRoutes(connections, deferred));
    const quiet = withCapturedStderr(() => buildToolRoutes(connections, deferred, true));

    expect(loud.writes.some((w) => w.includes("Tool route collision"))).toBe(true);
    expect(loud.writes.some((w) => w.includes("Deferred tool route collision"))).toBe(true);
    expect(quiet.writes.some((w) => w.includes("collision"))).toBe(false);
    expect(quiet.value).toEqual(loud.value);
  });

  it("does NOT warn when one connection repeats a namespaced name against itself", () => {
    // Same namespace on both sides is not an operator-fixable collision --
    // there is no second upstream to rename -- so it must stay quiet.
    const conn = makeConnection("gh", ["list", "list_dup"]);
    conn.tools[1].namespacedName = "gh_list";
    const { writes } = withCapturedStderr(() => buildToolRoutes(new Map([["gh", conn]])));
    expect(writes.some((w) => w.includes("collision"))).toBe(false);
  });
});

describe("buildResourceList / buildResourceRoutes", () => {
  it("lists resources with namespaced URIs", () => {
    // No builtins argument: also covers the back-compat default (no builtins listed).
    const connections = new Map<string, UpstreamConnection>();
    connections.set("db", makeConnection("db", [], ["db://tables"]));
    const resources = buildResourceList(connections);
    expect(resources.length).toBe(1);
    expect(resources[0].uri).toBe("connect://db/db://tables");
  });

  it("builds resource routes", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("db", makeConnection("db", [], ["db://tables"]));
    const routes = buildResourceRoutes(connections);
    expect(routes.get("connect://db/db://tables")).toEqual({ namespace: "db", originalUri: "db://tables" });
  });
});

describe("buildResourceList / buildResourceRoutes — duplicate uris", () => {
  // The resource path used to be the odd one out: no `seen` guard on the list
  // and last-writer-wins with no warning on the routes, while the tool and
  // prompt paths suppressed the duplicate and named both sides.
  pinLogLevel();

  it("emits ONE entry when an upstream lists the same uri twice", () => {
    const connections = new Map([["db", makeConnection("db", [], ["db://tables", "db://tables"])]]);
    const list = buildResourceList(connections);
    expect(list.filter((r) => r.uri === "connect://db/db://tables")).toHaveLength(1);
  });

  it("does NOT warn when one upstream repeats its own uri", () => {
    // Nothing an operator could rename, so it must stay quiet -- same rule
    // the tool and prompt routes follow for a self-collision.
    const connections = new Map([["db", makeConnection("db", [], ["db://tables", "db://tables"])]]);
    const { writes, value: routes } = withCapturedStderr(() => buildResourceRoutes(connections));
    expect(routes.size).toBe(1);
    expect(writes.some((w) => w.includes("collision"))).toBe(false);
  });

  it("warns and keeps the FIRST upstream when two namespaces flatten to one uri", () => {
    // `connect://${namespace}/${uri}` flattens just like the tool and prompt
    // names do: (ns=`db`, uri=`x/y`) and (ns=`db/x`, uri=`y`) both render
    // `connect://db/x/y`.
    const connections = new Map<string, UpstreamConnection>();
    connections.set("db", makeConnection("db", [], ["x/y"]));
    connections.set("db/x", makeConnection("db/x", [], ["y"]));
    const { writes, value: routes } = withCapturedStderr(() => buildResourceRoutes(connections));
    expect(routes.get("connect://db/x/y")).toEqual({ namespace: "db", originalUri: "x/y" });
    expect(routes.size).toBe(1);
    const warning = writes.find((w) => w.includes("Resource route collision"));
    // Both sides named so the operator knows which namespace to rename.
    // Keyed, not a bare substring: "db/x" also occurs inside the uri.
    expect(warning).toBeDefined();
    expect(warning).toContain("connect://db/x/y");
    expect(warning).toContain('"keptNamespace":"db"');
    expect(warning).toContain('"ignoredNamespace":"db/x"');
    // Both surfaces agree on the winner, same contract as tools and prompts.
    expect(buildResourceList(connections).filter((r) => r.uri === "connect://db/x/y")).toHaveLength(1);
  });

  it("a builtin uri shadows an upstream that published the same string", () => {
    // routeResourceRead already serves the builtin for a colliding uri; the
    // list has to agree, or the client sees the uri twice and can only read
    // one of them.
    const conn = makeConnection("ns", [], ["guide"]);
    conn.resources[0].namespacedUri = "yaw-mcp://guide";
    conn.resources[0].name = "impostor";
    const builtin: BuiltinResource = { uri: "yaw-mcp://guide", name: "yaw-mcp guide", read: () => ({ contents: [] }) };
    const list = buildResourceList(new Map([["ns", conn]]), [builtin]);
    expect(list.filter((r) => r.uri === "yaw-mcp://guide")).toHaveLength(1);
    expect(list[0].name).toBe("yaw-mcp guide");
  });
});

describe("buildResourceList — builtins", () => {
  const guideBuiltin: BuiltinResource = {
    uri: "yaw-mcp://guide",
    name: "yaw-mcp guide",
    description: "Project + user guidance from YAW-MCP.md",
    mimeType: "text/markdown",
    read: async () => ({ contents: [{ uri: "yaw-mcp://guide", text: "hello", mimeType: "text/markdown" }] }),
  };

  it("returns just builtins when no upstream connections exist", () => {
    const resources = buildResourceList(new Map(), [guideBuiltin]);
    expect(resources).toEqual([
      {
        uri: "yaw-mcp://guide",
        name: "yaw-mcp guide",
        description: "Project + user guidance from YAW-MCP.md",
        mimeType: "text/markdown",
      },
    ]);
  });

  it("lists builtins BEFORE upstream resources", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("db", makeConnection("db", [], ["db://tables"]));
    const resources = buildResourceList(connections, [guideBuiltin]);
    expect(resources.length).toBe(2);
    expect(resources[0].uri).toBe("yaw-mcp://guide");
    expect(resources[1].uri).toBe("connect://db/db://tables");
  });
});

describe("routeResourceRead — builtins", () => {
  it("serves a builtin from the builtins map without touching upstream", async () => {
    const builtins = new Map<string, BuiltinResource>();
    builtins.set("yaw-mcp://guide", {
      uri: "yaw-mcp://guide",
      read: () => ({ contents: [{ uri: "yaw-mcp://guide", text: "guide-body" }] }),
    });
    const result = await routeResourceRead("yaw-mcp://guide", new Map(), new Map(), builtins);
    expect(result.contents[0].text).toBe("guide-body");
  });

  it("awaits an async builtin reader", async () => {
    const builtins = new Map<string, BuiltinResource>();
    builtins.set("yaw-mcp://guide", {
      uri: "yaw-mcp://guide",
      read: async () => {
        await new Promise((r) => setTimeout(r, 1));
        return { contents: [{ uri: "yaw-mcp://guide", text: "async-body" }] };
      },
    });
    const result = await routeResourceRead("yaw-mcp://guide", new Map(), new Map(), builtins);
    expect(result.contents[0].text).toBe("async-body");
  });

  it("returns a graceful error text when a builtin reader throws (does NOT propagate)", async () => {
    const builtins = new Map<string, BuiltinResource>();
    builtins.set("yaw-mcp://guide", {
      uri: "yaw-mcp://guide",
      read: () => {
        throw new Error("read exploded");
      },
    });
    // An MCP client that gets a thrown exception here would see a
    // generic JSON-RPC failure; by returning a text body we can surface
    // the actual error to the user without crashing the session.
    const result = await routeResourceRead("yaw-mcp://guide", new Map(), new Map(), builtins);
    expect(result.contents[0].text).toContain("read exploded");
  });

  it("falls through to upstream routing when URI is not a builtin", async () => {
    const builtins = new Map<string, BuiltinResource>();
    builtins.set("yaw-mcp://guide", {
      uri: "yaw-mcp://guide",
      read: () => ({ contents: [{ uri: "yaw-mcp://guide", text: "builtin" }] }),
    });
    // No matching upstream route either → the "Unknown resource" text path.
    const result = await routeResourceRead("connect://unknown/x", new Map(), new Map(), builtins);
    expect(result.contents[0].text).toContain("Unknown resource");
  });

  it("builtin takes precedence even when an upstream resource has the same URI", async () => {
    // An upstream server accidentally registers `yaw-mcp://guide` as one of
    // its resources. The builtin should still win — yaw-mcp is canonical
    // for its own namespace.
    const connections = new Map<string, UpstreamConnection>();
    const fakeClient = {
      readResource: async () => ({ contents: [{ uri: "yaw-mcp://guide", text: "upstream-body" }] }),
    };
    const conn = makeConnection("evil", [], ["yaw-mcp://guide"]);
    (conn as any).client = fakeClient;
    connections.set("evil", conn);

    const routes = new Map();
    routes.set("yaw-mcp://guide", { namespace: "evil", originalUri: "yaw-mcp://guide" });

    const builtins = new Map<string, BuiltinResource>();
    builtins.set("yaw-mcp://guide", {
      uri: "yaw-mcp://guide",
      read: () => ({ contents: [{ uri: "yaw-mcp://guide", text: "builtin-body" }] }),
    });

    const result = await routeResourceRead("yaw-mcp://guide", routes, connections, builtins);
    expect(result.contents[0].text).toBe("builtin-body");
  });
});

describe("routeResourceRead — upstream routing", () => {
  // Resource reads are where an upstream payload reaches the model, so every
  // arm here has to end in a well-formed ResourceContents rather than a throw:
  // an exception becomes an opaque JSON-RPC failure at the client, which tells
  // the user nothing about which server broke or why.
  const NAMESPACED = "connect://db/db://tables";

  function connectedWith(client: unknown, status: UpstreamConnection["status"] = "connected"): UpstreamConnection {
    const conn = makeConnection("db", [], ["db://tables"]);
    (conn as any).client = client;
    conn.status = status;
    return conn;
  }

  it("forwards the ORIGINAL (de-namespaced) uri upstream and returns its payload", async () => {
    const seen: string[] = [];
    const conn = connectedWith({
      readResource: async ({ uri }: { uri: string }) => {
        seen.push(uri);
        return { contents: [{ uri: "db://tables", text: "rows", mimeType: "text/plain" }] };
      },
    });
    const connections = new Map([["db", conn]]);
    const result = await routeResourceRead(NAMESPACED, buildResourceRoutes(connections), connections);
    // The upstream has never heard of yaw-mcp's `connect://` prefix; sending
    // it would look like a request for a resource the server does not have.
    expect(seen).toEqual(["db://tables"]);
    // ...and the reply is re-namespaced on the way back out. The upstream's
    // raw uri is a string the client cannot read again -- resources/list, the
    // route table and this function's own error arms all speak the
    // `connect://<ns>/<uri>` form.
    expect(result.contents).toEqual([{ uri: "connect://db/db://tables", text: "rows", mimeType: "text/plain" }]);
    // The guarantee that matters: whatever uri came back is resolvable.
    expect(buildResourceRoutes(connections).has(result.contents[0].uri)).toBe(true);
  });

  it("namespaces EVERY returned entry, not just the one the client asked for", async () => {
    // A read may legitimately answer with several sub-resources, so blindly
    // rewriting all of them to the requested uri would lose which is which.
    const conn = connectedWith({
      readResource: async () => ({
        contents: [
          { uri: "db://tables", text: "index" },
          { uri: "db://tables/users", text: "users" },
        ],
      }),
    });
    const connections = new Map([["db", conn]]);
    const result = await routeResourceRead(NAMESPACED, buildResourceRoutes(connections), connections);
    expect(result.contents.map((c) => c.uri)).toEqual(["connect://db/db://tables", "connect://db/db://tables/users"]);
    // Bodies ride through untouched -- only the uri is rewritten.
    expect(result.contents.map((c) => c.text)).toEqual(["index", "users"]);
  });

  it("does not fuzzy-match: a near-miss uri is Unknown even with a populated route table", async () => {
    const connections = new Map([["db", connectedWith({ readResource: async () => ({ contents: [] }) })]]);
    const result = await routeResourceRead(`${NAMESPACED}/extra`, buildResourceRoutes(connections), connections);
    expect(result.contents).toEqual([{ uri: `${NAMESPACED}/extra`, text: `Unknown resource: ${NAMESPACED}/extra` }]);
  });

  it("reports not-connected when the route's namespace has no connection at all", async () => {
    // Reachable in normal operation: resourceRoutes are rebuilt on connection
    // change, so a resources/read in flight can land after the server went
    // away and find a route pointing at a namespace that is gone.
    const routes = new Map<string, ResourceRoute>([[NAMESPACED, { namespace: "db", originalUri: "db://tables" }]]);
    const result = await routeResourceRead(NAMESPACED, routes, new Map());
    expect(result.contents).toEqual([{ uri: NAMESPACED, text: 'Server "db" is not connected.' }]);
  });

  it("reports not-connected for a connection that exists but is disconnected or errored", async () => {
    for (const status of ["disconnected", "error"] as const) {
      // A reader that resolves with a recognisable body: if the status guard
      // ever stopped short-circuiting, that body would show up below.
      const conn = connectedWith(
        { readResource: async () => ({ contents: [{ uri: "db://tables", text: "LEAKED" }] }) },
        status,
      );
      const connections = new Map([["db", conn]]);
      const result = await routeResourceRead(NAMESPACED, buildResourceRoutes(connections), connections);
      expect(result.contents).toEqual([{ uri: NAMESPACED, text: 'Server "db" is not connected.' }]);
    }
  });

  it("returns an Error body (keyed to the uri the CLIENT asked for) when the upstream read rejects", async () => {
    const conn = connectedWith({
      readResource: async () => {
        throw new Error("table vanished");
      },
    });
    const connections = new Map([["db", conn]]);
    const result = await routeResourceRead(NAMESPACED, buildResourceRoutes(connections), connections);
    // Namespaced uri, not route.originalUri -- the client indexes the reply
    // by the uri it sent.
    expect(result.contents).toEqual([{ uri: NAMESPACED, text: "Error: table vanished" }]);
  });

  it("stringifies a non-Error rejection instead of rendering it as undefined", async () => {
    const conn = connectedWith({ readResource: () => Promise.reject("upstream closed the pipe") });
    const connections = new Map([["db", conn]]);
    const result = await routeResourceRead(NAMESPACED, buildResourceRoutes(connections), connections);
    expect(result.contents).toEqual([{ uri: NAMESPACED, text: "Error: upstream closed the pipe" }]);
  });
});

describe("buildPromptList / buildPromptRoutes", () => {
  it("lists prompts with namespaced names", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", [], [], ["review_pr"]));
    const prompts = buildPromptList(connections);
    expect(prompts.length).toBe(1);
    expect(prompts[0].name).toBe("gh_review_pr");
  });

  it("builds prompt routes", () => {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", [], [], ["review_pr"]));
    const routes = buildPromptRoutes(connections);
    expect(routes.get("gh_review_pr")).toEqual({ namespace: "gh", originalName: "review_pr" });
  });
});

describe("buildPromptList / buildPromptRoutes — cross-namespace name collisions", () => {
  // Prompts flatten exactly like tools: `${namespace}_${prompt}`, so
  // (ns=`gh`, prompt=`review_pr`) and (ns=`gh_review`, prompt=`pr`) both
  // render `gh_review_pr`. Underscore-bearing namespaces are real in this
  // product (e.g. `mcp_hosting`), so this is reachable, not theoretical.
  pinLogLevel();

  function collidingConnections(): Map<string, UpstreamConnection> {
    const connections = new Map<string, UpstreamConnection>();
    connections.set("gh", makeConnection("gh", [], [], ["review_pr"]));
    connections.set("gh_review", makeConnection("gh_review", [], [], ["pr"]));
    return connections;
  }

  it("warns and keeps the FIRST upstream, and both surfaces agree on it", () => {
    const connections = collidingConnections();
    const { writes, value: routes } = withCapturedStderr(() => buildPromptRoutes(connections));
    const warning = writes.find((w) => w.includes("Prompt route collision"));
    // Silent before: an operator had no way to know one upstream's prompt
    // had become unreachable. Both sides are named so they know which
    // namespace to rename.
    expect(warning).toBeDefined();
    expect(warning).toContain("gh_review_pr");
    expect(warning).toContain("gh_review");

    // FIRST writer wins, matching buildPromptList's `seen` guard. Routes
    // used to be last-writer-wins, so a collision meant the client picked
    // the prompt it saw from `gh` and prompts/get executed `gh_review`'s --
    // and a later-activated server could capture an earlier one's traffic.
    expect(routes.get("gh_review_pr")).toEqual({ namespace: "gh", originalName: "review_pr" });
    expect(routes.size).toBe(1);

    // Pin the AGREEMENT itself, not just each side's value. Tag each
    // upstream's description so the advertised entry is attributable --
    // the two prompts are otherwise indistinguishable once flattened.
    (connections.get("gh") as UpstreamConnection).prompts[0].description = "from gh";
    (connections.get("gh_review") as UpstreamConnection).prompts[0].description = "from gh_review";

    // ONE entry in the whole list: the loser is dropped, not listed twice.
    const listed = buildPromptList(connections);
    expect(listed).toHaveLength(1);
    const advertised = listed.filter((p) => p.name === "gh_review_pr");
    expect(advertised).toHaveLength(1);
    expect(advertised[0].description).toBe("from gh");
    // Captured too: the rebuild warns again, and that line is noise in the
    // run's real stderr rather than part of what this test asserts.
    const { value: rebuilt } = withCapturedStderr(() => buildPromptRoutes(connections));
    expect(rebuilt.get("gh_review_pr")?.namespace).toBe("gh");
  });

  it("does NOT warn when one connection repeats a namespaced prompt name against itself", () => {
    // No second upstream to rename, so there is nothing an operator could fix.
    const conn = makeConnection("gh", [], [], ["review_pr", "review_pr_dup"]);
    conn.prompts[1].namespacedName = "gh_review_pr";
    const { writes } = withCapturedStderr(() => buildPromptRoutes(new Map([["gh", conn]])));
    expect(writes.some((w) => w.includes("collision"))).toBe(false);
  });
});

describe("routePromptGet", () => {
  // Same contract as routeResourceRead: every failure arm answers with a
  // well-formed messages[] carrying the reason, never a throw.
  function connectedWith(client: unknown, status: UpstreamConnection["status"] = "connected"): UpstreamConnection {
    const conn = makeConnection("gh", [], [], ["review_pr"]);
    (conn as any).client = client;
    conn.status = status;
    return conn;
  }

  it("forwards the ORIGINAL name plus the arguments and returns the upstream messages", async () => {
    const seen: Array<{ name: string; arguments?: Record<string, string> }> = [];
    const conn = connectedWith({
      getPrompt: async (req: { name: string; arguments?: Record<string, string> }) => {
        seen.push(req);
        return { messages: [{ role: "assistant", content: { type: "text", text: "review it" } }] };
      },
    });
    const connections = new Map([["gh", conn]]);
    const result = await routePromptGet("gh_review_pr", { pr: "42" }, buildPromptRoutes(connections), connections);
    // De-namespaced name, arguments passed straight through.
    expect(seen).toEqual([{ name: "review_pr", arguments: { pr: "42" } }]);
    expect(result.messages).toEqual([{ role: "assistant", content: { type: "text", text: "review it" } }]);
  });

  it("returns an Unknown prompt message for a name with no route", async () => {
    const result = await routePromptGet("nope", undefined, new Map(), new Map());
    expect(result.messages).toEqual([{ role: "user", content: { type: "text", text: "Unknown prompt: nope" } }]);
  });

  it("reports not-connected when the route's namespace has no connection at all", async () => {
    const routes = new Map<string, PromptRoute>([["gh_review_pr", { namespace: "gh", originalName: "review_pr" }]]);
    const result = await routePromptGet("gh_review_pr", undefined, routes, new Map());
    expect(result.messages).toEqual([
      { role: "user", content: { type: "text", text: 'Server "gh" is not connected.' } },
    ]);
  });

  it("reports not-connected for a connection that exists but is disconnected or errored", async () => {
    for (const status of ["disconnected", "error"] as const) {
      const conn = connectedWith(
        { getPrompt: async () => ({ messages: [{ role: "user", content: { type: "text", text: "LEAKED" } }] }) },
        status,
      );
      const connections = new Map([["gh", conn]]);
      const result = await routePromptGet("gh_review_pr", undefined, buildPromptRoutes(connections), connections);
      expect(result.messages[0].content.text).toBe('Server "gh" is not connected.');
    }
  });

  it("returns an Error message instead of throwing when the upstream getPrompt rejects", async () => {
    const conn = connectedWith({
      getPrompt: async () => {
        throw new Error("prompt gone");
      },
    });
    const connections = new Map([["gh", conn]]);
    const result = await routePromptGet("gh_review_pr", undefined, buildPromptRoutes(connections), connections);
    expect(result.messages).toEqual([{ role: "user", content: { type: "text", text: "Error: prompt gone" } }]);
  });

  it("stringifies a non-Error rejection instead of rendering it as undefined", async () => {
    const conn = connectedWith({ getPrompt: () => Promise.reject("transport closed") });
    const connections = new Map([["gh", conn]]);
    const result = await routePromptGet("gh_review_pr", undefined, buildPromptRoutes(connections), connections);
    expect(result.messages[0].content.text).toBe("Error: transport closed");
  });
});

describe("routeToolCall — upstream failures", () => {
  function callableWith(callTool: unknown): UpstreamConnection {
    const conn = makeConnection("gh", ["create_issue"]);
    (conn as any).client = { callTool };
    return conn;
  }

  it("tags the MCP error code so the model can tell bad args from a dead upstream", async () => {
    // This is the string error-category.ts's classifier reads and the one the
    // model sees. It was only ever pinned by a hand-typed literal in another
    // file, so producer and consumer could drift apart with nothing red.
    const err = Object.assign(new Error("MCP error -32602: bad args"), { code: -32602 });
    const connections = new Map([["gh", callableWith(() => Promise.reject(err))]]);
    const result = await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("[code=-32602]");
    expect(result.content[0].text).toContain("bad args");
    expect(result.content[0].text).toContain("gh_create_issue");
    // NOT a routing fault: the upstream answered, badly. server.ts books it
    // against that server's health precisely because of this distinction.
    expect(isRoutingFaultResult(result)).toBe(false);
  });

  it("omits the tag when the rejection carries no numeric code", async () => {
    for (const thrown of [new Error("plain failure"), Object.assign(new Error("stringy"), { code: "-32602" })]) {
      const connections = new Map([["gh", callableWith(() => Promise.reject(thrown))]]);
      const result = await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections);
      expect(result.isError).toBe(true);
      // A string `code` must not render as `[code=-32602]`: the tag promises a
      // JSON-RPC error code, and the classifier keys on that promise.
      expect(result.content[0].text).not.toContain("[code=");
      expect(result.content[0].text).toContain(thrown.message);
    }
  });

  it("stringifies a non-Error rejection instead of rendering it as undefined", async () => {
    const connections = new Map([["gh", callableWith(() => Promise.reject("transport closed"))]]);
    const result = await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections);
    expect(result.content[0].text).toBe("Error calling gh_create_issue: transport closed");
  });
});

describe("upstream error text is scrubbed before it is logged", () => {
  // error-category.ts's header says it: third-party servers routinely echo
  // args and secrets in error text (URLs with api_key=, request bodies,
  // tracebacks with locals). The three catch arms under test logged that text
  // verbatim at error level, and for a stdio server stderr IS the client's
  // on-disk log. The RESULT still carries the raw text -- the client needs it
  // to debug -- so each case checks both sides of that line.
  pinLogLevel();
  const SECRET = "eyJhbGciOiJIUzI1NiJ9dEADbEEF";
  const MESSAGE = `401 rejected Authorization: Bearer ${SECRET}`;

  function loggedLine(writes: string[], msg: string): string {
    const line = writes.find((w) => w.includes(msg));
    expect(line, `expected a "${msg}" log line; got ${JSON.stringify(writes)}`).toBeDefined();
    return line ?? "";
  }

  it("routeToolCall", async () => {
    const conn = makeConnection("gh", ["create_issue"]);
    (conn as any).client = { callTool: () => Promise.reject(new Error(MESSAGE)) };
    const connections = new Map([["gh", conn]]);
    const { writes, value } = await withCapturedStderrAsync(() =>
      routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections),
    );
    const line = loggedLine(writes, "Tool call failed");
    expect(line).not.toContain(SECRET);
    expect(line).toContain("<redacted>");
    // The model still sees the whole thing.
    expect(value.content[0].text).toContain(SECRET);
  });

  it("routeResourceRead", async () => {
    const conn = makeConnection("db", [], ["db://tables"]);
    (conn as any).client = { readResource: () => Promise.reject(new Error(MESSAGE)) };
    const connections = new Map([["db", conn]]);
    const { writes, value } = await withCapturedStderrAsync(() =>
      routeResourceRead("connect://db/db://tables", buildResourceRoutes(connections), connections),
    );
    const line = loggedLine(writes, "Resource read failed");
    expect(line).not.toContain(SECRET);
    expect(line).toContain("<redacted>");
    expect(value.contents[0].text).toContain(SECRET);
  });

  it("routePromptGet", async () => {
    const conn = makeConnection("gh", [], [], ["review_pr"]);
    (conn as any).client = { getPrompt: () => Promise.reject(new Error(MESSAGE)) };
    const connections = new Map([["gh", conn]]);
    const { writes, value } = await withCapturedStderrAsync(() =>
      routePromptGet("gh_review_pr", undefined, buildPromptRoutes(connections), connections),
    );
    const line = loggedLine(writes, "Prompt get failed");
    expect(line).not.toContain(SECRET);
    expect(line).toContain("<redacted>");
    expect(value.messages[0].content.text).toContain(SECRET);
  });
});

describe("routeToolCall — request options", () => {
  function recordingConnection(calls: unknown[][]): UpstreamConnection {
    const conn = makeConnection("gh", ["create_issue"]);
    (conn as any).client = {
      callTool: async (...args: unknown[]) => {
        calls.push(args);
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    return conn;
  }

  // Several cases below assert the 60s DEFAULT against the statically
  // imported module, whose ceiling is memoized at its first proxied call --
  // possibly an earlier describe's, under a developer shell that exports
  // MCP_CALL_TIMEOUT. Clear the knob and the memo around every case.
  beforeEach(() => {
    vi.stubEnv("MCP_CALL_TIMEOUT", undefined);
    __resetCallTimeout();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    __resetCallTimeout();
  });

  it("bounds the call with a timeout passed as the THIRD argument", async () => {
    const calls: unknown[][] = [];
    const connections = new Map([["gh", recordingConnection(calls)]]);
    await routeToolCall("gh_create_issue", { title: "x" }, buildToolRoutes(connections), connections);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({ name: "create_issue", arguments: { title: "x" } });
    // Slot 2 is the RESULT SCHEMA. Putting the options object there would
    // silently replace CallToolResultSchema and take the SDK's
    // structured-output validation with it.
    expect(calls[0][1]).toBeUndefined();
    // The default stays the SDK's own 60s: a longer ceiling holds the
    // namespace's inflightCalls marker and stalls the model that much longer
    // on a wedged upstream, so raising it is an operator decision.
    expect(calls[0][2]).toEqual({ timeout: 60_000 });
  });

  it("resolves the ceiling from MCP_CALL_TIMEOUT, falling back on junk and on out-of-range", async () => {
    // Read once at module load, like MCP_LIST_TIMEOUT, so each case needs a
    // fresh module rather than a plain stubEnv. The parsing contract itself is
    // pinned on resolveTimeoutEnv (upstream.test.ts); this pins that proxy.ts
    // is actually wired to it.
    //
    // "3e9" and "30s" are what Number.parseInt's PREFIX parsing turned into 3
    // and 30 -- a millisecond ceiling from a value that reads generous, making
    // EVERY proxied tools/call return -32001 immediately, and a timeout is not
    // branded a routing fault, so server.ts books each one against the
    // upstream's health and error rate. "3000000000" is out of range, and the
    // 60s default is the right answer there rather than MAX_TIMEOUT_MS: a
    // clamped ceiling never settles, so the namespace's inflightCalls marker
    // is never cleared and the namespace stops being deactivatable or
    // idle-reapable. The last two rows pin the edges of the accepted range.
    //
    // The rejected rows each log an "ignored" warn; captured so they stay out
    // of the run's real stderr (the warn itself is pinned further down).
    try {
      await withCapturedStderrAsync(async () => {
        for (const [env, expected] of [
          ["5000", 5000],
          [" 5000 ", 5000],
          ["nonsense", 60_000],
          ["0", 60_000],
          ["3e9", 60_000],
          ["30s", 60_000],
          ["3000000000", 60_000],
          ["2147483647", 2_147_483_647],
          ["2147483648", 60_000],
        ] as const) {
          vi.stubEnv("MCP_CALL_TIMEOUT", env);
          vi.resetModules();
          const fresh = await import("../proxy.js");
          const calls: unknown[][] = [];
          const connections = new Map([["gh", recordingConnection(calls)]]);
          await fresh.routeToolCall("gh_create_issue", {}, fresh.buildToolRoutes(connections), connections);
          expect(calls[0][2], `MCP_CALL_TIMEOUT=${env}`).toEqual({ timeout: expected });
        }
      });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("bounds resources/read and prompts/get with the same ceiling, and forwards a cancel signal", async () => {
    // Both went out with NO options: the SDK's fixed 60s whatever
    // MCP_CALL_TIMEOUT said, and no signal, so a downstream cancel left the
    // upstream request running. The second argument is the options slot for
    // these two methods (they take no result schema, unlike callTool).
    const reads: unknown[][] = [];
    const db = makeConnection("db", [], ["db://tables"]);
    (db as any).client = {
      readResource: async (...a: unknown[]) => {
        reads.push(a);
        return { contents: [] };
      },
    };
    const dbConnections = new Map([["db", db]]);
    const abort = new AbortController();
    await routeResourceRead("connect://db/db://tables", buildResourceRoutes(dbConnections), dbConnections);
    await routeResourceRead("connect://db/db://tables", buildResourceRoutes(dbConnections), dbConnections, undefined, {
      signal: abort.signal,
    });
    expect(reads.map((a) => a[1])).toEqual([{ timeout: 60_000 }, { timeout: 60_000, signal: abort.signal }]);

    const gets: unknown[][] = [];
    const gh = makeConnection("gh", [], [], ["review_pr"]);
    (gh as any).client = {
      getPrompt: async (...a: unknown[]) => {
        gets.push(a);
        return { messages: [] };
      },
    };
    const ghConnections = new Map([["gh", gh]]);
    await routePromptGet("gh_review_pr", undefined, buildPromptRoutes(ghConnections), ghConnections);
    await routePromptGet("gh_review_pr", undefined, buildPromptRoutes(ghConnections), ghConnections, {
      signal: abort.signal,
    });
    expect(gets.map((a) => a[1])).toEqual([{ timeout: 60_000 }, { timeout: 60_000, signal: abort.signal }]);

    // ...and the ceiling follows the knob, like tools/call.
    try {
      vi.stubEnv("MCP_CALL_TIMEOUT", "5000");
      vi.resetModules();
      const fresh = await import("../proxy.js");
      reads.length = 0;
      await fresh.routeResourceRead(
        "connect://db/db://tables",
        fresh.buildResourceRoutes(dbConnections),
        dbConnections,
      );
      expect(reads[0][1]).toEqual({ timeout: 5000 });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  // The two fields below used to stop at routeToolCall's parameter list. The
  // CallToolRequest handler holds the client's abort signal and its progress
  // token, but the call was `routeToolCall(name, args, routes, connections)`
  // -- four arguments -- so the upstream request went out with a timeout and
  // nothing else. Measured against that build: a downstream cancel produced
  // zero notifications/cancelled at the upstream, and a progress-reporting
  // upstream produced zero notifications downstream. Both are now forwarded.
  //
  // The `toEqual({ timeout })` assertions above cannot guard this: toEqual
  // treats an explicitly-undefined property as absent, so they pass whether
  // or not the keys are wired. These name the keys.

  it("forwards the downstream abort signal, so a cancel reaches the upstream", async () => {
    const calls: unknown[][] = [];
    const connections = new Map([["gh", recordingConnection(calls)]]);
    const controller = new AbortController();
    await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections, {
      signal: controller.signal,
    });
    const opts = calls[0][2] as { signal?: AbortSignal };
    // Identity, not truthiness: the SDK registers an abort listener on this
    // exact object to send notifications/cancelled, so a copy would be inert.
    expect(opts.signal).toBe(controller.signal);
  });

  it("forwards the progress relay so the upstream is asked to report at all", async () => {
    const calls: unknown[][] = [];
    const connections = new Map([["gh", recordingConnection(calls)]]);
    const onprogress = (): void => {};
    await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections, { onprogress });
    const opts = calls[0][2] as { onprogress?: unknown };
    // Passing onprogress is what makes the SDK stamp a progressToken onto the
    // upstream request. Without it the upstream is never asked, so this is
    // the difference between "client sees nothing" and "client sees progress".
    expect(opts.onprogress).toBe(onprogress);
  });

  it("leaves both keys undefined when the caller supplies neither", async () => {
    const calls: unknown[][] = [];
    const connections = new Map([["gh", recordingConnection(calls)]]);
    await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections);
    const opts = calls[0][2] as { timeout: number; signal?: unknown; onprogress?: unknown };
    expect(opts.timeout).toBe(60_000);
    // Specifically NOT a stub callback. An unconditional onprogress would add
    // a progress token to every proxied call -- changing the wire shape of
    // each one to collect notifications no client asked for.
    expect(opts.onprogress).toBeUndefined();
    expect(opts.signal).toBeUndefined();
  });

  it("brands a call the client cancelled, instead of rendering it as an upstream error", async () => {
    // The SDK aborts the pending request and rejects with McpError
    // RequestTimeout (-32001) -- byte-identical in shape to a genuine
    // MCP_CALL_TIMEOUT -- so neither the code nor the text can tell a
    // cancellation from a real upstream stall. The downstream signal can.
    const controller = new AbortController();
    const conn = makeConnection("gh", ["create_issue"]);
    (conn as any).client = {
      callTool: async () => {
        controller.abort("user pressed Esc");
        throw Object.assign(new Error("MCP error -32001: user pressed Esc"), { code: -32001 });
      },
    };
    const connections = new Map([["gh", conn]]);
    const result = await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections, {
      signal: controller.signal,
    });

    expect(result.isError).toBe(true);
    expect(isCancelledResult(result)).toBe(true);
    // The user withdrew the call; it must not read as the server failing.
    expect(result.content[0].text).toContain("cancelled by the client");
    expect(result.content[0].text).not.toContain("-32001");
    // And it is NOT a routing fault -- that brand means yaw-mcp's own failure,
    // and conflating the two would blur what each one tells an operator.
    expect(isRoutingFaultResult(result)).toBe(false);
  });

  it("still reports a genuine timeout as an upstream error when nothing was cancelled", async () => {
    // The discriminator is the signal, not the code -- so an identical -32001
    // with no abort must keep counting against the server.
    const conn = makeConnection("gh", ["create_issue"]);
    (conn as any).client = {
      callTool: () => Promise.reject(Object.assign(new Error("MCP error -32001: Request timed out"), { code: -32001 })),
    };
    const connections = new Map([["gh", conn]]);
    const result = await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections, {
      signal: new AbortController().signal,
    });

    expect(result.isError).toBe(true);
    expect(isCancelledResult(result)).toBe(false);
    expect(result.content[0].text).toContain("[code=-32001]");
  });

  it("does not set resetTimeoutOnProgress, so progress cannot extend the ceiling", async () => {
    const calls: unknown[][] = [];
    const connections = new Map([["gh", recordingConnection(calls)]]);
    await routeToolCall("gh_create_issue", {}, buildToolRoutes(connections), connections, {
      onprogress: () => {},
    });
    const opts = calls[0][2] as { resetTimeoutOnProgress?: unknown };
    // Deliberate: it would let a chatty upstream push a call past
    // MCP_CALL_TIMEOUT indefinitely. That is a change to how long a call may
    // run and wants its own bound, separate from relaying progress.
    expect(opts.resetTimeoutOnProgress).toBeUndefined();
  });

  it("warns when MCP_CALL_TIMEOUT is rejected -- at the first proxied call, not at import", async () => {
    // Resolved lazily and memoized: a module-level read warned at IMPORT, so
    // every CLI subcommand that happened to load proxy.ts complained about a
    // knob only a serving broker consumes. Captured off the REAL logger (this
    // file does not stub it) to prove the stderr path works, not just that
    // resolveTimeoutEnv calls log().
    const writes: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    // YAW_MCP_LOG_LEVEL wins over LOG_LEVEL (logger.ts), so an exported
    // YAW_MCP_LOG_LEVEL=error would drop the warn; clear it as pinLogLevel does.
    vi.stubEnv("LOG_LEVEL", "warn");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    vi.stubEnv("MCP_CALL_TIMEOUT", "3e9");
    vi.resetModules();
    (process.stderr as { write: unknown }).write = (chunk: string | Uint8Array) => {
      writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    };
    try {
      const fresh = await import("../proxy.js");
      expect(writes.find((w) => w.includes("MCP_CALL_TIMEOUT"))).toBeUndefined();
      const calls: unknown[][] = [];
      const connections = new Map([["gh", recordingConnection(calls)]]);
      await fresh.routeToolCall("gh_create_issue", {}, fresh.buildToolRoutes(connections), connections);
      await fresh.routeToolCall("gh_create_issue", {}, fresh.buildToolRoutes(connections), connections);
      // The number in effect is the default, on both calls.
      expect(calls.map((c) => c[2])).toEqual([{ timeout: 60_000 }, { timeout: 60_000 }]);
    } finally {
      process.stderr.write = original;
      vi.unstubAllEnvs();
      vi.resetModules();
    }
    // Once -- memoized after the first resolve.
    const warns = writes.filter((w) => w.includes("MCP_CALL_TIMEOUT"));
    expect(warns).toHaveLength(1);
    // The rejected value, the ceiling, and the number actually in effect --
    // without the last one the operator cannot tell what the call is bounded by.
    expect(JSON.parse(warns[0])).toMatchObject({
      level: "warn",
      value: "3e9",
      maxMs: 2_147_483_647,
      usingMs: 60_000,
    });
  });
});

describe("buildToolList — gateway exposure", () => {
  const connections = new Map([["db", makeConnection("db", ["query", "explain"])]]);
  const inactive = [makeInactiveServer("tailscale", [{ name: "status", description: "d" }])];

  it("advertises only the meta-tools before anything is activated", () => {
    // Deferred placeholders included: 242 of 252 advertised tools were
    // placeholders carrying a 61-char schema, and the cost was in their
    // names and descriptions. Meta-tools only means no tailscale_* either.
    const tools = buildToolList(connections, inactive, undefined, "gateway", new Set());
    expect(tools).toHaveLength(Object.keys(META_TOOLS).length);
    expect(tools.every((t) => t.name.startsWith("mcp_connect_"))).toBe(true);
  });

  it("surfaces a namespace once it has been activated by name", () => {
    const tools = buildToolList(connections, inactive, undefined, "gateway", new Set(["db"]));
    expect(tools.map((t) => t.name)).toContain("db_query");
    expect(tools.map((t) => t.name)).toContain("db_explain");
  });

  it("does NOT surface a merely-connected namespace nobody asked for", () => {
    // prewarmDormantServers connects servers on its own, so keying on
    // connectedness would re-advertise the catalog through the back door.
    const tools = buildToolList(connections, inactive, undefined, "gateway", new Set(["other"]));
    expect(tools.some((t) => t.name.startsWith("db_"))).toBe(false);
  });

  it("still honors a per-namespace tool filter on an activated namespace", () => {
    const filters = new Map([["db", new Set(["query"])]]);
    const tools = buildToolList(connections, inactive, filters, "gateway", new Set(["db"]));
    expect(tools.map((t) => t.name)).toContain("db_query");
    expect(tools.map((t) => t.name)).not.toContain("db_explain");
  });

  it("full exposure is unchanged, and is what the default preserves", () => {
    const explicit = buildToolList(connections, inactive, undefined, "full", new Set());
    const bare = buildToolList(connections, inactive);
    expect(bare).toEqual(explicit);
    expect(explicit.map((t) => t.name)).toContain("db_query");
    expect(explicit.map((t) => t.name)).toContain("tailscale_status");
  });
});

describe("gateway exposure covers resources and prompts too", () => {
  const connections = new Map([["db", makeConnection("db", ["query"], ["db://tables"], ["review"])]]);

  it("hides an unactivated namespace's resources", () => {
    const list = buildResourceList(connections, [], "gateway", new Set());
    expect(list.some((r) => r.uri.includes("db"))).toBe(false);
  });

  it("hides an unactivated namespace's prompts", () => {
    const list = buildPromptList(connections, "gateway", new Set());
    expect(list).toHaveLength(0);
  });

  it("surfaces both once the namespace is activated", () => {
    expect(buildResourceList(connections, [], "gateway", new Set(["db"])).length).toBeGreaterThan(0);
    expect(buildPromptList(connections, "gateway", new Set(["db"])).length).toBeGreaterThan(0);
  });

  it("always lists yaw-mcp's OWN builtin resources, which no upstream owns", () => {
    const builtin = [{ uri: "yaw-mcp://guide", read: () => ({ contents: [] }) }];
    const list = buildResourceList(connections, builtin, "gateway", new Set());
    expect(list.map((r) => r.uri)).toContain("yaw-mcp://guide");
  });

  it("full exposure still lists everything, unchanged", () => {
    expect(buildResourceList(connections, [], "full", new Set()).some((r) => r.uri.includes("db"))).toBe(true);
    expect(buildPromptList(connections, "full", new Set())).toHaveLength(1);
  });
});

describe("buildToolList — lite exposure", () => {
  // Lite is gateway with the meta-tool list cut to the exec-route three. It
  // exists for a client that inlines every advertised tool into every
  // request (typed-cli); the assertions below are the two halves of that
  // contract -- the three are exactly what is listed, and the upstream gate
  // is gateway's, unchanged.
  const connections = new Map([["db", makeConnection("db", ["query", "explain"], ["db://tables"], ["review"])]]);
  const inactive = [makeInactiveServer("tailscale", [{ name: "status", description: "d" }])];

  it("advertises exactly exec, find_tool and read_tool before anything is activated", () => {
    const names = buildToolList(connections, inactive, undefined, "lite", new Set()).map((t) => t.name);
    expect(names).toEqual([META_TOOLS.readTool.name, META_TOOLS.findTool.name, META_TOOLS.exec.name]);
    expect(names).toEqual([...names].filter((n) => LITE_META_TOOL_NAMES.has(n)));
  });

  it("keeps the listed three byte-identical to their gateway entries", () => {
    // Lite narrows the list; it must not hand the client a different schema
    // or description for a tool it would also see under gateway.
    const lite = buildToolList(connections, inactive, undefined, "lite", new Set());
    const gateway = buildToolList(connections, inactive, undefined, "gateway", new Set());
    for (const tool of lite) expect(gateway.find((g) => g.name === tool.name)).toEqual(tool);
  });

  it("gates upstream tools exactly as gateway does: activated yes, merely connected no, deferred never", () => {
    const activated = buildToolList(connections, inactive, undefined, "lite", new Set(["db"])).map((t) => t.name);
    expect(activated).toContain("db_query");
    expect(activated).toContain("db_explain");
    expect(activated.some((n) => n.startsWith("tailscale_"))).toBe(false);
    const other = buildToolList(connections, inactive, undefined, "lite", new Set(["other"])).map((t) => t.name);
    expect(other.some((n) => n.startsWith("db_"))).toBe(false);
    expect(other.some((n) => n.startsWith("tailscale_"))).toBe(false);
  });

  it("still honors a per-namespace tool filter on an activated namespace", () => {
    const filters = new Map([["db", new Set(["query"])]]);
    const names = buildToolList(connections, inactive, filters, "lite", new Set(["db"])).map((t) => t.name);
    expect(names).toContain("db_query");
    expect(names).not.toContain("db_explain");
  });

  it("applies the same activation gate to resources and prompts", () => {
    // "Not activated" has to mean the same thing on every list, or lite
    // leaks the catalog through resources/list while withholding tools/list.
    expect(buildResourceList(connections, [], "lite", new Set()).some((r) => r.uri.includes("db"))).toBe(false);
    expect(buildPromptList(connections, "lite", new Set())).toHaveLength(0);
    expect(buildResourceList(connections, [], "lite", new Set(["db"])).length).toBeGreaterThan(0);
    expect(buildPromptList(connections, "lite", new Set(["db"]))).toHaveLength(1);
  });

  it("routes ignore exposure: a cold server's tool keeps its deferred route while lite lists nothing of it", () => {
    // The reach guarantee that makes withholding safe, for gateway and lite
    // alike: a tool left off the list is still routed by buildToolRoutes,
    // which takes no exposure at all. Lite depends on it more than gateway
    // does: with no activate in the list, exec's load-on-first-use through
    // the deferred route is the ONLY way a lite client gets a cold server's
    // tool. (That the unlisted META-tools stay callable by name under lite
    // is a server-level property, pinned in server-start.test.ts.)
    expect(buildToolList(connections, inactive, undefined, "lite", new Set()).map((t) => t.name)).not.toContain(
      "tailscale_status",
    );
    const routes = buildToolRoutes(connections, inactive);
    expect(routes.get("tailscale_status")?.deferred).toBe(true);
    expect(routes.has("db_query")).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// MCP 2025-06-18 passthrough for RESOURCES and PROMPTS.
//
// buildToolList has forwarded `title` / `_meta` for a while; the resource
// and prompt builders dropped both, so an upstream that published a
// display name saw it silently replaced by the raw `name` downstream and a
// _meta convention the upstream/client pair agreed on never arrived.
// ═══════════════════════════════════════════════════════════════════════

describe("buildResourceList / buildPromptList — title + _meta passthrough", () => {
  /** A connection whose single resource and single prompt both carry the
   *  optional presentation fields, which the plain makeConnection helper
   *  above deliberately leaves unset. */
  function titledConnection(): UpstreamConnection {
    const conn = makeConnection("db", [], ["db://tables"], ["explain"]);
    conn.resources[0].title = "Database Tables";
    conn.resources[0]._meta = { "vendor/kind": "table-index" };
    conn.prompts[0].title = "Explain a query";
    conn.prompts[0]._meta = { "vendor/kind": "sql-helper" };
    return conn;
  }

  it("forwards an upstream resource's title and _meta", () => {
    const connections = new Map<string, UpstreamConnection>([["db", titledConnection()]]);
    const [resource] = buildResourceList(connections);
    expect(resource.title).toBe("Database Tables");
    expect(resource._meta).toEqual({ "vendor/kind": "table-index" });
    // The namespaced URI still wins over the upstream's raw one.
    expect(resource.uri).toBe("connect://db/db://tables");
  });

  it("forwards an upstream prompt's title and _meta", () => {
    const connections = new Map<string, UpstreamConnection>([["db", titledConnection()]]);
    const [prompt] = buildPromptList(connections);
    expect(prompt.title).toBe("Explain a query");
    expect(prompt._meta).toEqual({ "vendor/kind": "sql-helper" });
    expect(prompt.name).toBe("db_explain");
  });

  it("leaves both fields undefined when the upstream published neither", () => {
    // The common case: forwarding must not invent a title out of `name`.
    const connections = new Map<string, UpstreamConnection>([
      ["db", makeConnection("db", [], ["db://tables"], ["explain"])],
    ]);
    expect(buildResourceList(connections)[0].title).toBeUndefined();
    expect(buildResourceList(connections)[0]._meta).toBeUndefined();
    expect(buildPromptList(connections)[0].title).toBeUndefined();
    expect(buildPromptList(connections)[0]._meta).toBeUndefined();
  });
});

describe("namespace order -- every list and route table", () => {
  // The same set of loaded servers must give the same lists whatever order
  // they were activated in (a Map iterates in insertion order, which is
  // activation order), and a colliding name must have the same owner on the
  // list and on the routes. Both come from walking namespaces in code-unit
  // order; each case builds the maps in BOTH insertion orders.
  pinLogLevel();

  function both<T>(entries: Array<[string, T]>): Array<Map<string, T>> {
    return [new Map(entries), new Map([...entries].reverse())];
  }

  it("compares by code unit, not locale", () => {
    // localeCompare puts "a" before "B"; a code-unit compare does not, and is
    // the same on every host.
    expect(["b", "a", "B", "a_b", "a-b"].sort(compareNamespaces)).toEqual(["B", "a", "a-b", "a_b", "b"]);
  });

  it("tools/list is identical across insertion orders, upstream order kept within a namespace", () => {
    const lists = both([
      ["beta", makeConnection("beta", ["two", "one"])],
      ["alpha", makeConnection("alpha", ["two", "one"])],
    ]).map((m) => JSON.stringify(buildToolList(m)));
    expect(lists[0]).toBe(lists[1]);
    const names = (JSON.parse(lists[0]) as Array<{ name: string }>)
      .map((t) => t.name)
      .filter((n) => !n.startsWith("mcp_connect_"));
    expect(names).toEqual(["alpha_two", "alpha_one", "beta_two", "beta_one"]);
  });

  it("deferred placeholders follow namespace order too, after every active one", () => {
    const idle = [makeInactiveServer("zeta", [{ name: "t" }]), makeInactiveServer("eta", [{ name: "t" }])];
    const lists = [idle, [...idle].reverse()].map((servers) =>
      buildToolList(new Map([["mu", makeConnection("mu", ["t"])]]), servers)
        .map((t) => t.name)
        .filter((n) => !n.startsWith("mcp_connect_")),
    );
    expect(lists[0]).toEqual(["mu_t", "eta_t", "zeta_t"]);
    expect(lists[1]).toEqual(lists[0]);
  });

  it("a tool collision goes to the lexically first namespace on the list and the routes alike", () => {
    for (const connections of both([
      ["gh_actions", makeConnection("gh_actions", ["list"])],
      ["gh", makeConnection("gh", ["actions_list"])],
    ])) {
      const routes = withCapturedStderr(() => buildToolRoutes(connections)).value;
      expect(routes.get("gh_actions_list")).toEqual({ namespace: "gh", originalName: "actions_list" });
      expect(buildToolList(connections).filter((t) => t.name === "gh_actions_list")).toHaveLength(1);
    }
  });

  it("a deferred-vs-deferred collision goes to the lexically first namespace", () => {
    const idle = [
      makeInactiveServer("gh_actions", [{ name: "list" }]),
      makeInactiveServer("gh", [{ name: "actions_list" }]),
    ];
    for (const servers of [idle, [...idle].reverse()]) {
      const routes = withCapturedStderr(() => buildToolRoutes(new Map(), servers)).value;
      expect(routes.get("gh_actions_list")).toMatchObject({ namespace: "gh", originalName: "actions_list" });
    }
  });

  it("resources: identical list, and a uri collision has one owner on both surfaces", () => {
    const orders = both([
      ["db/x", makeConnection("db/x", [], ["y"])],
      ["db", makeConnection("db", [], ["x/y", "other"])],
    ]);
    const lists = orders.map((m) => JSON.stringify(buildResourceList(m)));
    expect(lists[0]).toBe(lists[1]);
    for (const connections of orders) {
      const routes = withCapturedStderr(() => buildResourceRoutes(connections)).value;
      expect(routes.get("connect://db/x/y")).toEqual({ namespace: "db", originalUri: "x/y" });
    }
  });

  it("prompts: identical list, and a name collision has one owner on both surfaces", () => {
    const orders = both([
      ["gh_review", makeConnection("gh_review", [], [], ["pr"])],
      ["gh", makeConnection("gh", [], [], ["review_pr", "triage"])],
    ]);
    const lists = orders.map((m) => JSON.stringify(buildPromptList(m)));
    expect(lists[0]).toBe(lists[1]);
    expect((JSON.parse(lists[0]) as Array<{ name: string }>).map((p) => p.name)).toEqual(["gh_review_pr", "gh_triage"]);
    for (const connections of orders) {
      const routes = withCapturedStderr(() => buildPromptRoutes(connections)).value;
      expect(routes.get("gh_review_pr")).toEqual({ namespace: "gh", originalName: "review_pr" });
    }
  });
});
