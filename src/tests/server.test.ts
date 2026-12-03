import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock external dependencies before importing the module under test
// start() fires maybeRefreshSidecars() with no injectable seam, so without
// this every test that starts a ConnectServer runs the real gate ladder --
// against the developer's own ~/.yaw-mcp and cwd, not CI's. Its defaults are
// VITEST-gated (sidecar-refresh.ts), but that guard is the module's to keep,
// not this suite's to depend on: a future ungated default (a network probe, a
// real npm spawn) would otherwise land in every server test unnoticed.
vi.mock("../sidecar-refresh.js", () => ({
  maybeRefreshSidecars: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../upstream.js", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    connectToUpstream: vi.fn(),
    // Mirrors PRODUCTION: upstream.ts flips the status synchronously and only
    // then awaits the close. A plain mockResolvedValue(undefined) does not, so
    // whether a test ran against the production shape used to depend on
    // whether an EARLIER test had installed the flipping implementation --
    // ordering decided semantics. Passed to vi.fn() (not attached afterwards)
    // so mockReset() restores exactly this behaviour for every test.
    disconnectFromUpstream: vi.fn(async (c: UpstreamConnection) => {
      c.status = "disconnected";
    }),
    // Mocked because the real one reads the DEVELOPER's ~/.yaw-mcp/secrets.json
    // via vaultPath()/homedir(). Unmocked, every elicitation test would be
    // graded against whatever vault the machine running the suite happens to
    // have -- green on a machine with no vault, red on one with a real vault
    // whose passphrase is not the test string. Its own behaviour is covered in
    // upstream.test.ts, where secrets-vault is mocked.
    verifyVaultPassphrase: vi.fn().mockResolvedValue("verified"),
  };
});

// The masked-entry page and the browser launcher are real side effects: a
// listener on 127.0.0.1 and a `rundll32 url.dll,FileProtocolHandler` (or
// `open` / `xdg-open`) that puts a tab up on the developer's desktop. A test
// that reaches the vault prompt without faking them (the ConnectServer fields
// openSecretPage / openBrowser) used to do both and then wait on a page nobody
// would submit. Fail such a test loudly instead. The page's own behaviour is
// covered over real sockets in secret-entry-page.test.ts.
vi.mock("../secret-entry-page.js", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    openSecretEntryPage: vi.fn(async () => {
      throw new Error("server.test.ts: fake the page (priv.openSecretPage) -- the real one is never opened here");
    }),
    openInSystemBrowser: vi.fn(async () => {
      throw new Error("server.test.ts: fake the browser (priv.openBrowser) -- the real one is never launched here");
    }),
  };
});

// routeToolCall passes straight through to the real one. Wrapped only so a test
// can hand handleToolCall a result carrying one of proxy.ts's in-process brands
// (routing fault, client cancel) without contriving the race that produces it
// for real -- the exec brand-survival tests below need exactly that.
vi.mock("../proxy.js", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return { ...actual, routeToolCall: vi.fn(actual.routeToolCall) };
});

// readGradesCache passes straight through to the real one too. Wrapped only so
// one test can hand hydrateComplianceGrades a PLAIN object: the real reader
// only ever returns a prototype-less map, which leaves server.ts's own
// Object.hasOwn guard with nothing to do.
vi.mock("../grades-cache.js", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return { ...actual, readGradesCache: vi.fn(actual.readGradesCache) };
});

import { __resetComplianceWarningLatch } from "../compliance.js";
import { readGradesCache } from "../grades-cache.js";

import { installNudgeStatePath } from "../install-nudge.js";
import { META_TOOLS } from "../meta-tools.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { STATE_SCHEMA_VERSION, StateSync } from "../persistence.js";
import { brandCancelled, brandRoutingFault, isRoutingFaultResult, routeToolCall } from "../proxy.js";
import { capContent } from "../result-cap.js";
import { resetNoSamplingNotice as resetGraderNotice } from "../reward-grader.js";
import { resetNoSamplingNotice } from "../sampling-rank.js";
import type { SecretEntryPage, SecretEntryPageOptions } from "../secret-entry-page.js";
import {
  ConnectServer,
  computeToolOverlaps,
  DEFAULT_IDLE_CALL_THRESHOLD,
  isAutoActivateEnabled,
  isAutoLoadEnabled,
  MAX_VAULT_PASSPHRASE_PROMPTS,
  measureResultBytes,
  ROUTING_FAULT_DISCONNECTED,
  ROUTING_FAULT_UNKNOWN_TOOL,
  resolveIdleThreshold,
  resolveProtocolMode,
  resolveToolExposure,
  withoutSchemaIds,
} from "../server.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";
import {
  ActivationError,
  clearSessionVaultPassphrase,
  connectToUpstream,
  type DownstreamClientBridge,
  disconnectFromUpstream,
  PROGRESS_HEARTBEAT_MS,
  VaultPassphraseRequiredError,
  vaultPassphrase,
  verifyVaultPassphrase,
} from "../upstream.js";

// The result-byte counters every ConnectionHealth carries (types.ts). Spelled
// once, and spread into the fixtures below, so the health literals in this file
// stay about the thing each test is actually asserting.
const ZERO_BYTES = { resultBytesUpstream: 0, resultBytesDownstream: 0 };

// The two spellings of "which bundles.json" every message shares
// (bundlesFileHint in bundles-hint.ts, used by server.ts and by upstream.ts's
// withConfigPointer). Written out here rather than imported so a drift back to a
// bare ~/.yaw-mcp/bundles.json -- wrong for a server a trusted project-local
// file defines, since that file replaces the user-global one -- fails a test.
const DEFINING_BUNDLES =
  "the bundles.json that defines it (~/.yaw-mcp/bundles.json, or a trusted project-local .yaw-mcp/bundles.json)";
const BUNDLES_IN_EFFECT =
  "the bundles.json in effect (~/.yaw-mcp/bundles.json, or a trusted project-local .yaw-mcp/bundles.json)";

function makeConfig(servers: UpstreamServerConfig[]) {
  return { servers, configVersion: "v1" };
}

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

function makeConnection(
  namespace: string,
  tools: string[] = [],
  status: "connected" | "error" = "connected",
): UpstreamConnection {
  return {
    config: makeServerConfig({ namespace, name: namespace }),
    client: { callTool: vi.fn(), close: vi.fn() } as any,
    transport: {} as any,
    tools: tools.map((name) => ({
      name,
      namespacedName: `${namespace}_${name}`,
      inputSchema: { type: "object" },
    })),
    resources: [],
    prompts: [],
    health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, ...ZERO_BYTES },
    status,
  } as UpstreamConnection;
}

// Access private members for testing
function getPrivate(server: ConnectServer) {
  return server as any;
}

// Drive the REAL tools/list handler rather than re-implementing its call to
// buildToolList. The handler is where resolveToolExposure() (gateway by
// default) and this.sessionActivated are wired together, so a regression in
// that wiring shows up here instead of being papered over by a hand-passed
// argument list.
async function listTools(priv: any): Promise<Array<{ name: string; inputSchema?: unknown }>> {
  const handler = priv.server._requestHandlers.get("tools/list");
  const res = await handler({ method: "tools/list", params: {} }, {} as never);
  return res.tools;
}

// The same list with the meta-tools dropped, i.e. what a client sees of the
// UPSTREAM catalog.
async function listedUpstreamToolNames(priv: any): Promise<string[]> {
  return (await listTools(priv)).map((t) => t.name).filter((n) => !n.startsWith("mcp_connect_"));
}

// runActivateOne sleeps a fixed 1s before its single retry (server.ts). Every
// test that drives a FAILING activation pays that second in real wall clock;
// running the call under fake timers collapses it. Only setTimeout/clearTimeout
// are faked -- Date stays real so activationFailures ageing and the 3s discover
// cache TTL keep behaving exactly as they do under real time.
async function withoutRetryBackoff(run: () => Promise<any>): Promise<any> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const promise = run();
    // Comfortably past the single 1s step, so a call that ends up scheduling
    // more than one of them (a batch, an elicited re-entry) still drains.
    await vi.advanceTimersByTimeAsync(5000);
    return await promise;
  } finally {
    vi.useRealTimers();
  }
}

// Yield to the microtask queue until `predicate` holds. Everything under these
// tests is mocked, so waiting on the STATE we actually care about beats
// sleeping a fixed number of milliseconds and hoping it was enough.
async function until(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition never became true");
}

/** One masked-entry page the broker opened through pagesTyping's fake. */
interface OpenedPage {
  opts: SecretEntryPageOptions;
  page: SecretEntryPage;
  close: ReturnType<typeof vi.fn>;
}

/** Stand-in for the masked-entry page (server.ts openSecretPage), shared by
 *  the vault-passphrase and the missing-credential prompts, which open the
 *  same page. `entries[i]` is what the i-th page opened returns, keyed by
 *  field name; null (or running out of entries) means that page expires with
 *  nothing submitted. Also installs a browser launcher that succeeds, so a
 *  form-only client gets as far as the page. Returns every page opened, in
 *  order, for the test to inspect. */
function pagesTyping(priv: any, ...entries: Array<Record<string, string> | null>): OpenedPage[] {
  const opened: OpenedPage[] = [];
  priv.openSecretPage = vi.fn(async (opts: SecretEntryPageOptions) => {
    const entry = entries[opened.length] ?? null;
    const close = vi.fn();
    const page: SecretEntryPage = {
      url: `http://127.0.0.1:5555/${String(opened.length).repeat(64)}`,
      elicitationId: `elicit-${opened.length}`,
      result: Promise.resolve(
        entry === null ? { kind: "expired" as const } : { kind: "submitted" as const, values: entry },
      ),
      close,
    };
    opened.push({ opts, page, close });
    return page;
  });
  priv.openBrowser = vi.fn().mockResolvedValue(true);
  return opened;
}

/** An elicitInput that says yes to the consent. */
const accept = () => vi.fn().mockResolvedValue({ action: "accept" });

// File-level, so it runs before EVERY describe's own beforeEach.
// vi.clearAllMocks() only wipes call history: a persistent mockRejectedValue /
// mockImplementation installed by one test otherwise survives into every later
// test in the file, which made the module mocks' default behaviour depend on
// test ORDER (a later test's first call past its own ...Once queue picked up an
// earlier test's leftovers). mockReset() restores each mock to the
// implementation the vi.mock factory handed vi.fn(), so every test starts from
// the same declared default.
beforeEach(() => {
  vi.mocked(connectToUpstream).mockReset();
  vi.mocked(disconnectFromUpstream).mockReset();
});

describe("ConnectServer", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    // Two operator knobs change what cases in this describe observe: the
    // auto-warm cases assert on a path isAutoActivateEnabled() switches off,
    // and the pruned-echo case on output YAW_MCP_PRUNE_RESPONSES=0 leaves
    // unpruned. Blank reads as the documented default (ON) for both.
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "");
    vi.stubEnv("YAW_MCP_PRUNE_RESPONSES", "");
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  describe("handleDiscover", () => {
    it("lists active servers with status", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "slack", name: "Slack" }),
      ]);
      const conn = makeConnection("gh", ["create_issue", "list_prs"]);
      priv.connections.set("gh", conn);
      // Advertised, not merely connected. Under the default gateway exposure
      // discover reports what tools/list actually surfaces, and that keys on
      // sessionActivated -- a hand-injected connection is what prewarm or a
      // deferred first call produces, which is deliberately rendered as
      // "connected (not advertised)" and contributes nothing to the tool
      // total. handleActivate is what adds the namespace here, so a test
      // asserting the LOADED rendering has to do the same.
      priv.sessionActivated.add("gh");

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("gh — GitHub [loaded (2 tools)]");
      expect(text).toContain("slack — Slack [ready]");
      expect(text).toContain("1 loaded in this session, 2 tools in context");
    });

    it("calls a connected-but-never-activated server unadvertised, and leaves it out of the tool total", () => {
      // The other half of the rule the test above pins: prewarm's claim and a
      // deferred first tools/call both leave a CONNECTED entry the client
      // never asked for. It holds a slot (so it counts as loaded), but under
      // gateway exposure tools/list withholds its tools -- so the "in context"
      // number must not include them.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue", "list_prs"]));
      // Pinned blank: resolveToolExposure reads the env on every discover, so
      // an exported YAW_MCP_TOOL_EXPOSURE=full would advertise the namespace
      // and quietly turn this into a no-op assertion.
      vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "");
      try {
        const text = priv.handleDiscover().content[0].text;
        expect(text).toContain("gh — GitHub [connected (not advertised — activate to expose)]");
        expect(text).toContain("1 loaded in this session, 0 tools in context");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("shows disabled servers separately", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub", isActive: true }),
        makeServerConfig({ namespace: "old", name: "Old Server", isActive: false }),
      ]);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("Disabled servers:");
      expect(text).toContain('old — Old Server ("isActive": false)');
      // Names the file in effect, not a bare "bundles.json".
      expect(text).toContain('set "isActive": true in the bundles.json that defines it (~/.yaw-mcp/bundles.json');
      expect(text).not.toContain("false in bundles.json");
    });

    it("shows cached tools for inactive connections", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.toolCache.set("gh", [{ name: "create_issue" }, { name: "list_prs" }]);

      const result = priv.handleDiscover();
      expect(result.content[0].text).toContain("known tools: create_issue, list_prs");
    });

    describe("discover bounds its tool lists", () => {
      const eight = (prefix: string) => Array.from({ length: 8 }, (_, i) => ({ name: `${prefix}_${i + 1}` }));

      it("truncates a dormant server's tool list and says how many are hidden", () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.toolCache.set("gh", eight("t"));

        const text = priv.handleDiscover().content[0].text;
        // The number is pinned, not matched loosely: an off-by-one in the hidden
        // count is exactly what a regex would let through.
        expect(text).toContain("known tools: t_1, t_2, t_3, t_4, t_5 (+3 more)");
        expect(text).not.toContain("t_6");
      });

      it("leaves a server at or below the cap byte-identical", () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.toolCache.set("gh", [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }, { name: "e" }]);

        const text = priv.handleDiscover().content[0].text;
        expect(text).toContain("known tools: a, b, c, d, e");
        expect(text).not.toContain("(+");
        expect(text).not.toContain("Tool lists show");
      });

      it("renders the recovery footer once, not once per truncated server", () => {
        // Counting the LINE is the whole point of a short per-server marker plus
        // one footer: repeating the hint on every server was the shape this
        // rejected, at 75 bytes a line instead of 11.
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub" }),
          makeServerConfig({ namespace: "pg", name: "Postgres" }),
          makeServerConfig({ namespace: "sl", name: "Slack" }),
        ]);
        priv.toolCache.set("gh", eight("g"));
        priv.toolCache.set("pg", eight("p"));
        priv.toolCache.set("sl", eight("s"));

        const text = priv.handleDiscover().content[0].text;
        const footers = text.split("\n").filter((l: string) => l.startsWith("Tool lists show the first"));
        expect(footers).toHaveLength(1);
        expect(footers[0]).toContain("mcp_connect_discover(server:");
      });

      it("renders the cap from the constant rather than a literal", () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.toolCache.set("gh", eight("t"));

        const cap = (ConnectServer as unknown as { DISCOVER_TOOL_NAME_CAP: number }).DISCOVER_TOOL_NAME_CAP;
        expect(priv.handleDiscover().content[0].text).toContain(`first ${cap} names`);
      });

      it("drops the known-tools line for a server the query did not match", () => {
        // rankServers only emits entries scoring above zero, so a non-matching
        // namespace is ABSENT from the score map rather than mapped to 0 -- the
        // `?? 0` in the drop rule is what makes this fire at all.
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub", description: "github issues and pull requests" }),
          makeServerConfig({ namespace: "redis", name: "Redis", description: "redis cache keys" }),
        ]);
        priv.toolCache.set("gh", [{ name: "create_issue" }, { name: "list_prs" }]);
        priv.toolCache.set("redis", [{ name: "redis_get" }, { name: "redis_set" }]);

        const text = priv.handleDiscover("github issues").content[0].text;
        expect(text).toContain("create_issue");
        // Its card is still there; only the tool names are gone.
        expect(text).toContain("redis");
        expect(text).not.toContain("redis_get");
        expect(text).toContain("for matching servers only");
      });

      it("keeps every known-tools line in the unranked shape", () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub" }),
          makeServerConfig({ namespace: "redis", name: "Redis" }),
        ]);
        priv.toolCache.set("gh", [{ name: "create_issue" }]);
        priv.toolCache.set("redis", [{ name: "redis_get" }]);

        const text = priv.handleDiscover().content[0].text;
        expect(text).toContain("create_issue");
        expect(text).toContain("redis_get");
      });
    });

    describe("discover server: focus", () => {
      it("renders one card with the full, uncapped tool list", () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub" }),
          makeServerConfig({ namespace: "pg", name: "Postgres" }),
        ]);
        priv.toolCache.set(
          "gh",
          Array.from({ length: 12 }, (_, i) => ({ name: `t_${i + 1}` })),
        );
        priv.toolCache.set("pg", [{ name: "query" }]);

        const text = priv.handleDiscover(undefined, "gh").content[0].text;
        expect(text).toContain("t_12");
        expect(text).not.toContain("(+");
        expect(text).not.toContain("Tool lists show");
        expect(text).not.toContain("Postgres");
      });

      it("suppresses the cross-server advisory blocks", () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub" }),
          makeServerConfig({ namespace: "old", name: "Old Server", isActive: false }),
        ]);
        priv.toolCache.set("gh", [{ name: "create_issue" }]);

        const text = priv.handleDiscover(undefined, "gh").content[0].text;
        for (const block of [
          "Disabled servers:",
          "Bundle completions",
          "Recurring packs",
          "Overlapping tools",
          "https://yaw.sh/mcp/catalog/",
        ]) {
          expect(text).not.toContain(block);
        }
      });

      it("suggests a close installed name on an unknown namespace", () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

        expect(priv.handleDiscover(undefined, "gh-x").content[0].text).toContain("Did you mean: gh?");
      });

      it("distinguishes a disabled server from one that is not installed", () => {
        // Two different problems with two different fixes: one is a JSON edit,
        // the other is an install. getProfiledActiveServers filters on isActive
        // and the profile only, so these are the only two states a miss can be.
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "old", name: "Old Server", isActive: false })]);

        const disabled = priv.handleDiscover(undefined, "old").content[0].text;
        expect(disabled).toContain(`"isActive": false in ${DEFINING_BUNDLES}`);
        expect(disabled).not.toContain("is not in");

        const absent = priv.handleDiscover(undefined, "zzz").content[0].text;
        expect(absent).toContain(`"zzz" is not in ${BUNDLES_IN_EFFECT}.`);
      });

      it("focuses on the trimmed name, so a stray space does not miss an installed server (#233)", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub" }),
          makeServerConfig({ namespace: "pg", name: "Postgres" }),
        ]);
        priv.toolCache.set("gh", [{ name: "create_issue" }]);

        const result = await priv.handleToolCall("mcp_connect_discover", { server: " gh " });
        const text = result.content.map((c: { text?: string }) => c.text ?? "").join("\n");
        expect(text).toContain("create_issue");
        expect(text).not.toContain("is not in");
        expect(text).not.toContain("Postgres");
      });

      it("re-renders after a tool list is learned or a pre-warm failure recorded inside the cache window (#233)", () => {
        // Neither is in the memo key; both are rendered.
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

        expect(priv.handleDiscover().content[0].text).not.toContain("fresh_tool");
        priv.learnToolsFrom("gh", { tools: [{ name: "fresh_tool" }], client: {} });
        expect(priv.handleDiscover().content[0].text).toContain("fresh_tool");

        expect(priv.discoverCache).not.toBeNull();
        priv.recordPrewarmFailure("gh", "spawn failed");
        expect(priv.discoverCache).toBeNull();
      });

      it("re-renders when only the focus changes inside the cache window", () => {
        // The cache key's fourth omission bug, pre-empted: two focused calls
        // inside the 3s TTL differ in nothing else, so without focus in the key
        // the second replays the first server's card under the second's name.
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub" }),
          makeServerConfig({ namespace: "pg", name: "Postgres" }),
        ]);
        priv.toolCache.set("gh", [{ name: "create_issue" }]);
        priv.toolCache.set("pg", [{ name: "query" }]);

        expect(priv.handleDiscover(undefined, "gh").content[0].text).toContain("GitHub");
        const second = priv.handleDiscover(undefined, "pg").content[0].text;
        expect(second).toContain("Postgres");
        expect(second).not.toContain("GitHub");
      });

      it("keeps the focused server's tool list when the context does not match it", () => {
        // The known-tools drop rule is
        // `focused === undefined && Boolean(context) && (score ?? 0) <= 0`, and
        // nothing else in the suite passes BOTH context and server. Only that
        // first conjunct stops a focused card from dropping the very list it
        // was asked to expand: gh scores zero against a query about redis, so
        // without it discover({context, server: "gh"}) renders one card with no
        // tools on it at all -- and focus suppresses the recovery footer that
        // would otherwise tell the model where they went.
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ namespace: "gh", name: "GitHub", description: "github issues and pull requests" }),
          makeServerConfig({ namespace: "redis", name: "Redis", description: "redis cache keys" }),
        ]);
        priv.toolCache.set("gh", [{ name: "create_issue" }, { name: "list_prs" }]);
        priv.toolCache.set("redis", [{ name: "redis_get" }]);

        const text = priv.handleDiscover("redis cache keys", "gh").content[0].text;

        expect(text).toContain("known tools: create_issue, list_prs");
        // gh really did score zero -- rankServers omits a non-matching
        // namespace, so no per-server relevance suffix is rendered for it. A
        // match would make the assertion above vacuous. Matched on the open
        // paren: the ranked HEADER says "ranked by relevance:" either way.
        expect(text).not.toContain("(relevance:");
        // Focus still bounds the render to the one card that was asked for.
        expect(text).not.toContain("Redis");
      });

      it("prints the same relevance on a focused card as the full listing gives that server", () => {
        // BM25's IDF depends on the corpus size, so ranking only the focused
        // server (a one-document corpus) printed a different score than the
        // unfocused listing did for the same query.
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({
            id: "1",
            namespace: "gh",
            name: "GitHub",
            description: "github issues and pull requests",
          }),
          makeServerConfig({ id: "2", namespace: "redis", name: "Redis", description: "redis cache keys" }),
          makeServerConfig({ id: "3", namespace: "pg", name: "Postgres", description: "postgres sql database" }),
        ]);
        const relevanceOf = (text: string) => /GitHub[^\n]*\(relevance: ([\d.]+)\)/.exec(text)?.[1];

        const full = relevanceOf(priv.handleDiscover("github issues", undefined).content[0].text);
        const focused = relevanceOf(priv.handleDiscover("github issues", "gh").content[0].text);
        expect(full).toBeDefined();
        expect(focused).toBe(full);
      });

      it("names a bundles.json warning above the listing", () => {
        // A server whose config was partly thrown away renders with the same
        // [ready] marker as a healthy one, so the model reads a confident
        // inventory of a broken install and activates something that cannot
        // authenticate. The warning existed but went only to stderr -- the
        // server log, not the tool result -- so the one reader that acts on
        // this text never saw it. list and doctor already surface it.
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.configWarnings = [`bundles.json: ignoring 'env' on "gh" (expected an object of string values)`];

        const text = priv.handleDiscover().content[0].text;
        expect(text).toContain("ignoring 'env' on \"gh\"");
        // Above the listing, not buried under it.
        expect(text.indexOf("ignoring")).toBeLessThan(text.indexOf("Installed MCP servers"));
        // The fix line names the file in effect, which may be project-local.
        expect(text).toContain(
          "Fix the bundles.json in effect (~/.yaw-mcp/bundles.json, or a trusted project-local .yaw-mcp/bundles.json), or run `yaw-mcp doctor`",
        );
        // Still lists the server -- it does load; the point is that the model
        // is told the config is broken, not that the entry vanishes.
        expect(text).toContain("gh");
      });

      it("stays quiet when the config loaded cleanly", () => {
        // The silence pin. Every normal config has zero warnings, so a header
        // that rendered unconditionally would put noise at the top of every
        // discover call the model ever makes.
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.configWarnings = [];

        const text = priv.handleDiscover().content[0].text;
        expect(text.startsWith("Installed MCP servers")).toBe(true);
        expect(text).not.toContain("Fix the bundles.json in effect");
      });

      it("keeps the co-usage peer that the full listing shows", () => {
        // Focus exists to EXPAND one card, so that card must never be less
        // informative than the same one in the full listing. The co-usage map
        // is filtered by the installed set, every detected pack spans >=2
        // namespaces, and focus used to narrow that set to one -- which
        // emptied every bucket and silently dropped this line.
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" }),
          makeServerConfig({ id: "2", namespace: "pg", name: "Postgres" }),
        ]);
        priv.toolCache.set("gh", [{ name: "create_issue" }]);
        // Two bursts of (gh, pg) -- enough for a detected pack.
        const t0 = 1_000_000;
        priv.packDetector.recordCall("gh", "create_issue", t0);
        priv.packDetector.recordCall("pg", "query", t0 + 1000);
        priv.packDetector.recordCall("gh", "create_issue", t0 + 300_000);
        priv.packDetector.recordCall("pg", "query", t0 + 301_000);

        const text = priv.handleDiscover(undefined, "gh").content[0].text;
        expect(text).toContain('often loaded with "pg"');
        // Only the card LOOP narrows: the peer is named, its card is not.
        expect(text).not.toContain("Postgres");
      });

      it("names the tools of a connected server the client never activated", () => {
        // The unadvertised connection prewarm's claim and a deferred first
        // tools/call both produce: tools/list withholds its tools under the
        // default gateway exposure, so if the focused card omits them too the
        // names appear NOWHERE in the session -- while the meta-tool's own
        // description promises this call returns that server's complete list.
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.connections.set("gh", makeConnection("gh", ["create_issue", "list_prs"]));
        // The state under test: connected, never asked for by the client.
        expect(priv.sessionActivated.size).toBe(0);

        const text = priv.handleDiscover(undefined, "gh").content[0].text;
        expect(text).toContain("known tools: create_issue, list_prs");
      });
    });

    it("surfaces a token-cost estimate per server line", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "slack", name: "Slack" }),
      ]);
      // gh is loaded — live tool count, no tilde. slack has cached tools
      // only — cached estimate, tilde prefix.
      priv.connections.set("gh", makeConnection("gh", ["create_issue", "list_prs"]));
      priv.toolCache.set("slack", [{ name: "post" }, { name: "list_channels" }, { name: "dm" }]);
      // Only an ADVERTISED namespace adds to the session token total (the
      // per-server label is rendered either way -- it is what activating WOULD
      // cost). Injecting the connection by hand skips handleActivate, so the
      // namespace has to be marked activated for the summary to describe
      // context actually spent.
      priv.sessionActivated.add("gh");

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      // Connected: "N tools, M tokens" (no tilde prefix on the count).
      expect(text).toMatch(/gh — GitHub.*?— 2 tools, \d+ tokens/);
      // Cached: "N tools, ~M tokens" with tilde.
      expect(text).toMatch(/slack — Slack.*?— 3 tools, ~\d+ tokens/);
      // Session summary also mentions approximate total tokens. The source
      // renders that number with toLocaleString(), so the digits can carry
      // grouping separators once the total crosses 1,000 (and can be non-ASCII
      // under a non-Latin locale) -- match a rendered NUMBER, not a bare \d+.
      expect(text).toMatch(/1 loaded in this session, 2 tools in context \(~\p{N}[\p{N}\p{P}\p{Zs}]* tokens\)/u);
    });

    it("omits the cost label when there's nothing to estimate", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "nothing", name: "Nothing" })]);
      // No connection, no toolCache — label should be suppressed so the
      // line doesn't read "— 0 tools, 0 tokens".
      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("nothing — Nothing [ready]");
      expect(text).not.toMatch(/nothing — Nothing.*0 tools/);
    });

    it("surfaces a health warning when recent calls are failing", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      // 4/10 failed = 40% → above WARN_RATE_FLOOR, the 10% warning gate in
      // health-score.ts (and past the 3-call observation floor).
      conn.health = {
        totalCalls: 10,
        errorCount: 4,
        totalLatencyMs: 0,
        ...ZERO_BYTES,
        lastErrorMessage: "502 bad gateway",
      };
      priv.connections.set("gh", conn);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      // "4 of 10", not "4 of the last 10": health.totalCalls / errorCount run
      // from the first call of the session and never decay, so there is no
      // window for "last" to name (see formatHealthWarning in health-score.ts).
      expect(text).toContain("warn: 4 of 10 calls failed: 502 bad gateway");
    });

    it("surfaces a recent activation failure as a discover warning", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      // No live connection; activation failure stashed in the map.
      priv.activationFailures.set("gh", { at: Date.now() - 60_000, message: "spawn ENOENT" });

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toMatch(/warn: last activation failed \d+m ago: spawn ENOENT/);
    });

    it("sorts servers by relevance when context provided", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "slack", name: "Slack" }),
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
      ]);

      const result = priv.handleDiscover("github issues");
      const text = result.content[0].text;
      // GitHub should come first due to relevance
      const ghIndex = text.indexOf("gh —");
      const slackIndex = text.indexOf("slack —");
      expect(ghIndex).toBeLessThan(slackIndex);
    });

    it("shows error status for disconnected connections", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      const conn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", conn);

      const result = priv.handleDiscover();
      expect(result.content[0].text).toContain("ERROR (disconnected, will auto-reconnect on use)");
    });

    it("surfaces the marketplace URL hint when the user has a sparse config", () => {
      // Threshold is 5 installed servers; 2 is well below. Hint should
      // point to the publicly-browsable catalog at https://yaw.sh/mcp/catalog/
      // — there is no JSON API for the catalog, so this is an URL pointer,
      // not a programmatic surface.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "slack", name: "Slack" }),
      ]);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("https://yaw.sh/mcp/catalog/");
      expect(text).toContain("yaw-mcp add <slug>");
    });

    it("omits the marketplace hint once the user has plenty of servers", () => {
      // Five or more installed servers is a power-user config — the hint
      // would just be noise. Verify the URL pointer is absent.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "slack", name: "Slack" }),
        makeServerConfig({ namespace: "pg", name: "Postgres" }),
        makeServerConfig({ namespace: "s3", name: "S3" }),
        makeServerConfig({ namespace: "redis", name: "Redis" }),
      ]);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).not.toContain("https://yaw.sh/mcp/catalog/");
    });

    it("includes the marketplace pointer in the empty-state message", () => {
      // A fresh user with zero servers sees the empty-state branch —
      // that message also needs the catalog link so they can get started.
      const priv = getPrivate(server);
      priv.config = makeConfig([]);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("No servers installed");
      expect(text).toContain("https://yaw.sh/mcp/catalog/");
    });
  });

  describe("getProfiledActiveServers toolCache merge", () => {
    // The merge in getProfiledActiveServers feeds the in-memory toolCache into
    // formatShadowLine so unknown namespaces with learned/persisted tools can
    // surface a heuristic shadow hint. These tests pin the merge contract.
    it("surfaces a heuristic shadow hint for an unknown namespace with a learned toolCache", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "my-npm-proxy", name: "npm proxy" })]);
      priv.toolCache.set("my-npm-proxy", [{ name: "npm_search" }, { name: "npm_audit" }, { name: "npm_view" }]);

      const text = priv.handleDiscover().content[0].text;
      expect(text).toContain("prefer over local CLI: `npm`");
    });

    it("preserves object identity when no in-memory cache exists", () => {
      // mergeToolCache (server.ts) promises to return `server` unchanged
      // when there is nothing to merge, so downstream consumers keyed on
      // reference equality are unaffected. Pin that.
      const priv = getPrivate(server);
      const serverConfig = makeServerConfig({ namespace: "gh" });
      priv.config = makeConfig([serverConfig]);

      const merged = priv.getProfiledActiveServers();
      expect(merged[0]).toBe(serverConfig); // same reference, not a clone
    });

    it("does not leak a namespace's cache to a sibling", () => {
      // gh and github share a prefix but no shared cache — github's output
      // must not see gh's tools. (The heuristic would also reject this case
      // via the namespace-name test, but the merge itself keys on namespace.)
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "github", name: "GitHub alias" }),
      ]);
      priv.toolCache.set("gh", [{ name: "gh_create_issue" }, { name: "gh_list_prs" }, { name: "gh_search" }]);

      const merged = priv.getProfiledActiveServers();
      const github = merged.find((s: UpstreamServerConfig) => s.namespace === "github");
      expect(github?.toolCache).toBeUndefined();
    });

    it("narrows by profile BEFORE merging cache", () => {
      // Filter-then-merge and merge-then-filter produce the same OUTPUT
      // (mergeToolCache is side-effect-free and profileAllows keys only on
      // namespace), so the returned array can't pin the order. Spy on the
      // merge instead: a profile-excluded server must never reach it — the
      // flipped order would clone caches for servers the profile drops.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "linear", name: "Linear" }),
      ]);
      priv.toolCache.set("gh", [{ name: "gh_create" }, { name: "gh_list" }, { name: "gh_search" }]);
      priv.profile = { servers: ["gh"] };

      const mergeSpy = vi.spyOn(priv, "mergeToolCache");
      const merged = priv.getProfiledActiveServers();
      expect(merged.map((s: UpstreamServerConfig) => s.namespace)).toEqual(["gh"]);
      // And the surviving gh still got its cache merged.
      expect(merged[0].toolCache).toBeDefined();
      expect(merged[0].toolCache.length).toBe(3);
      // The ordering pin: only the profile-surviving server reaches the merge.
      expect(mergeSpy.mock.calls.map((c: any[]) => c[0].namespace)).toEqual(["gh"]);
    });

    it("treats an empty-array cache the same as no cache (object identity preserved)", () => {
      // Guards the `sessionCache.length > 0` check. A regression that drops
      // the guard would always-spread and fragment identity for dormant
      // servers — every consumer keyed on reference equality breaks silently.
      const priv = getPrivate(server);
      const serverConfig = makeServerConfig({ namespace: "gh" });
      priv.config = makeConfig([serverConfig]);
      priv.toolCache.set("gh", []); // learned entry that points at nothing

      const merged = priv.getProfiledActiveServers();
      expect(merged[0]).toBe(serverConfig);
    });

    it("ignores a toolCache written on the config entry: only the learned list is merged", () => {
      // bundles.json cannot carry `toolCache` (validateEntry drops it), so a
      // list on the entry object is never something the user configured. The
      // merge used to let one stand in when no learned list existed, which
      // only hand-built test configs could reach. Now the learned map is the
      // sole source, and a list already on the input is replaced or dropped.
      const priv = getPrivate(server);
      const serverConfig = makeServerConfig({
        namespace: "my-npm-proxy",
        name: "npm proxy",
        toolCache: [{ name: "entry_old" }, { name: "entry_stale" }, { name: "entry_gone" }],
      });
      priv.config = makeConfig([serverConfig]);

      // No learned list: the entry's own list does NOT show through.
      expect(priv.getProfiledActiveServers()[0].toolCache).toBeUndefined();
      expect(priv.hasKnownTools(serverConfig)).toBe(false);

      // A learned list replaces it.
      priv.toolCache.set("my-npm-proxy", [{ name: "npm_search" }, { name: "npm_audit" }, { name: "npm_view" }]);
      const merged = priv.getProfiledActiveServers();
      expect(merged[0].toolCache).toEqual([{ name: "npm_search" }, { name: "npm_audit" }, { name: "npm_view" }]);
      // Idempotent: merging the merged clone gives the same list.
      expect(priv.mergeToolCache(merged[0]).toolCache).toEqual(merged[0].toolCache);

      // And once the learned entry is gone, a clone carrying the old list
      // loses it rather than keeping it alive.
      priv.toolCache.delete("my-npm-proxy");
      expect(priv.mergeToolCache(merged[0]).toolCache).toBeUndefined();
    });

    it("discover's known-tools line and the BM25 corpus read the SAME learned list", () => {
      // rankableFor and the discover body used to re-resolve the cold tool
      // list on their own; pin that both read what mergeToolCache resolves
      // from the learned map, and that a list on the entry feeds neither.
      const priv = getPrivate(server);
      const serverConfig = makeServerConfig({
        namespace: "gh",
        name: "GitHub",
        toolCache: [{ name: "entry_only_tool", description: "never configured" }],
      });
      priv.config = makeConfig([serverConfig]);
      priv.toolCache.set("gh", [{ name: "create_issue", description: "open an issue" }]);

      const text = priv.handleDiscover().content[0].text;
      expect(text).toContain("known tools: create_issue");
      expect(text).not.toContain("entry_only_tool");
      expect(priv.rankableFor(serverConfig).tools).toEqual([{ name: "create_issue", description: "open an issue" }]);

      // Learned "zero tools": both agree there is nothing to show.
      priv.toolCache.set("gh", []);
      priv.invalidateDiscoverCache();
      expect(priv.handleDiscover().content[0].text).not.toContain("known tools:");
      expect(priv.rankableTools(serverConfig)).toEqual({ tools: [], source: "known" });
    });

    it("exposes the merged cache to the guide auto-section via getBuiltinResources", () => {
      // cli-shadows.ts:166 promises "discover + guide see learned tools".
      // The discover path is covered above; the guide resource reads the
      // same merged list inside renderGuide and renders an "Active servers"
      // block. Pin the guide path so a regression that splits
      // getProfiledActiveServers between the two callers (or caches the
      // guide body past toolCache changes) breaks this test rather than
      // silently dropping the heuristic hint from the guide resource.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "my-npm-proxy", name: "npm proxy" })]);
      priv.toolCache.set("my-npm-proxy", [{ name: "npm_search" }, { name: "npm_audit" }, { name: "npm_view" }]);
      priv.guides = {
        user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "user guide" },
        project: null,
      };

      const builtin = priv.getBuiltinResources()[0];
      const text = builtin.read().contents[0].text;
      expect(text).toContain("my-npm-proxy");
      expect(text).toContain("prefer over local CLI: `npm`");
    });
  });

  describe("discover tool overlaps", () => {
    it("surfaces a bare tool name shared by two connected servers", () => {
      // fs and github both expose `read_file` — the LLM needs a nudge
      // toward dispatch to pick the right one, so the overlap line lists
      // both namespaces and points at mcp_connect_dispatch.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "fs", name: "FS" }),
        makeServerConfig({ namespace: "github", name: "GitHub" }),
      ]);
      priv.connections.set("fs", makeConnection("fs", ["read_file", "write_file"]));
      priv.connections.set("github", makeConnection("github", ["read_file", "list_repos"]));

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("Overlapping tools (same bare name in multiple servers):");
      expect(text).toContain("read_file — available in: fs, github");
      expect(text).toContain("use mcp_connect_dispatch to disambiguate");
      // Each overlap is also refused as ambiguous by exec and tools/call
      // (#232, which also count cached servers), so the block says what to
      // pass instead.
      expect(text).toContain("A bare name listed here is ambiguous: call it by its full <namespace>_<tool> name.");
    });

    it("suppresses the overlaps block when no bare names collide", () => {
      // One connected server, no collisions — the block should not even
      // print its header, otherwise we're adding noise to the common case.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "fs", name: "FS" })]);
      priv.connections.set("fs", makeConnection("fs", ["read_file", "write_file"]));

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).not.toContain("Overlapping tools");
    });

    it("lists all namespaces alphabetically when three or more share a name", () => {
      // Three-way overlap — every namespace shows up on the line, sorted
      // alphabetically so the output is deterministic across runs.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "linear", name: "Linear" }),
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "jira", name: "Jira" }),
      ]);
      priv.connections.set("linear", makeConnection("linear", ["list_issues"]));
      priv.connections.set("gh", makeConnection("gh", ["list_issues"]));
      priv.connections.set("jira", makeConnection("jira", ["list_issues"]));

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("list_issues — available in: gh, jira, linear");
    });

    it("caps the overlaps block at the top 5", () => {
      // Seven distinct overlapping bare names, all with the same pair
      // count — the block must stop at 5 and tie-break alphabetically
      // so the rendered list stays bounded. `toolA` through `toolE`
      // should be kept; `toolF` and `toolG` should be dropped.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "x", name: "X" }),
        makeServerConfig({ namespace: "y", name: "Y" }),
      ]);
      const overlapping = ["toolG", "toolA", "toolC", "toolE", "toolB", "toolF", "toolD"];
      priv.connections.set("x", makeConnection("x", overlapping));
      priv.connections.set("y", makeConnection("y", overlapping));

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      for (const kept of ["toolA", "toolB", "toolC", "toolD", "toolE"]) {
        expect(text).toContain(`${kept} — available in: x, y`);
      }
      expect(text).not.toContain("toolF — available in");
      expect(text).not.toContain("toolG — available in");
    });

    it("ignores disconnected servers when computing overlaps", () => {
      // A dormant server whose tool cache would otherwise collide must
      // not count — we don't have a live schema for it, so claiming an
      // overlap would be a lie. computeToolOverlaps only sees the
      // connected connection, so no overlap is emitted.
      const conn = makeConnection("fs", ["read_file"]);
      const errored = makeConnection("github", ["read_file"], "error");
      const result = computeToolOverlaps([conn, errored]);
      expect(result).toEqual([]);
    });
  });

  describe("discover bundle completions", () => {
    it("surfaces a bundle-completion nudge when a curated bundle is partially installed", () => {
      // Install github only. pr-review needs github + linear, so the
      // inline block must surface it as a partial with linear missing.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "github", name: "GitHub" })]);
      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("Bundle completions (add, enable or allow these to unlock curated stacks):");
      expect(text).toContain("pr-review");
      expect(text).toContain("have: github");
      expect(text).toContain("add: linear");
    });

    it("feeds the nudge the ACTIVE profile-allowed set, matching mcp_connect_bundles", () => {
      // github disabled + linear active: pr-review must read as PARTIAL
      // with github missing -- the same verdict mcp_connect_bundles match
      // and `yaw-mcp bundles match` give (both filter to active+allowed).
      // Feeding ALL configured servers here made the bundle read complete
      // in discover while the other two surfaces called it partial.
      // The gap is worded as the remedy it needs: github is installed, so it
      // is something to enable, not something to add.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "github", name: "GitHub", isActive: false }),
        makeServerConfig({ namespace: "linear", name: "Linear" }),
      ]);
      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("pr-review");
      expect(text).toContain("have: linear");
      expect(text).toContain("pr-review — have: linear; enable (installed, disabled): github");
      expect(text).not.toContain("add: github");
    });

    it("suppresses the bundle-completions block when no bundle has any overlap", () => {
      // Install only a namespace that matches no seeded bundle — the
      // block should not even print its header.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "nonsense-ns", name: "NS" })]);
      const result = priv.handleDiscover();
      expect(result.content[0].text).not.toContain("Bundle completions");
    });

    it("does not list a bundle whose servers are all installed", () => {
      // github + linear fully satisfies pr-review. devops-incident and
      // product-release still share those namespaces, so the block IS
      // rendered here -- which is exactly why the header assertion has to
      // come first: without it the negative match below passes trivially if
      // the whole block ever stops rendering.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "github", name: "GitHub" }),
        makeServerConfig({ namespace: "linear", name: "Linear" }),
      ]);
      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("Bundle completions");
      const completionsBlock = text.split("Bundle completions")[1] ?? "";
      expect(completionsBlock).not.toMatch(/^\s+pr-review/m);
    });

    it("suppresses the block when every bundle it touches is fully installed", () => {
      // postgres + aws + snowflake is exactly data-ops, and no other curated
      // bundle shares ANY of those namespaces -- so there is no partial
      // bundle left and the header must not be printed at all.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "postgres", name: "Postgres" }),
        makeServerConfig({ namespace: "aws", name: "AWS" }),
        makeServerConfig({ namespace: "snowflake", name: "Snowflake" }),
      ]);
      const result = priv.handleDiscover();
      expect(result.content[0].text).not.toContain("Bundle completions");
    });

    it("caps the bundle-completions block at 3 entries", () => {
      // Install slack — overlaps with devops-incident, growth-stack,
      // product-release, support-ops. All 4 are partial; the block must
      // cap at 3.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "slack", name: "Slack" })]);
      const result = priv.handleDiscover();
      const text = result.content[0].text;
      const completionLines = text.split("\n").filter((l: string) => l.startsWith("  ") && l.includes("have: slack"));
      // Exactly 3, not "at most 3": <= 3 is also satisfied by zero matching
      // lines, so it could not fail if the block stopped rendering or the
      // line format moved.
      expect(completionLines).toHaveLength(3);
    });
  });

  describe("handleActivate", () => {
    it("returns error when no namespaces provided", async () => {
      const priv = getPrivate(server);
      const result = await priv.handleActivate([]);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("server namespace is required");
    });

    it("returns error when namespace not in config", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([]);
      const result = await priv.handleActivate(["unknown"]);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("not installed");
      // No lookalikes in an empty config — fall back to discover nudge.
      expect(result.content[0].text).toContain("mcp_connect_discover");
    });

    it("surfaces a 'Did you mean?' when the namespace is a near-miss of an installed one", async () => {
      // User typed "githu" when "github" is installed — one-edit typo.
      // closestNames is intentionally quiet on wild misses, so this also
      // proves we emit the suggestion only when signal is high.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "github", name: "GitHub" }),
        makeServerConfig({ namespace: "linear", name: "Linear" }),
      ]);
      const result = await priv.handleActivate(["githu"]);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain('"githu" is not installed');
      expect(text).toContain("Did you mean: github");
    });

    it("distinguishes an installed-but-disabled server from an unknown one", async () => {
      // Disabled-in-bundles.json case gets its own message so the model
      // doesn't tell the user to install something they already have.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", isActive: false })]);
      const result = await priv.handleActivate(["gh"]);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain("installed but disabled");
      expect(text).toContain(`"isActive": true for it in ${DEFINING_BUNDLES}`);
    });

    it("skips already-active servers", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      priv.connections.set("gh", conn);

      const result = await priv.handleActivate(["gh"]);
      expect(result.content[0].text).toContain("already loaded");
      expect(connectToUpstream).not.toHaveBeenCalled();
    });

    it("activates server and updates tool cache", async () => {
      const priv = getPrivate(server);
      const config = makeServerConfig({ namespace: "gh" });
      priv.config = makeConfig([config]);

      const conn = makeConnection("gh", ["create_issue"]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(conn);

      const result = await priv.handleActivate(["gh"]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Loaded "gh"');
      expect(priv.connections.has("gh")).toBe(true);
      expect(priv.toolCache.has("gh")).toBe(true);
      expect(priv.idleCallCounts.get("gh")).toBe(0);
    });

    it("names only the filtered tools in the very call that installs the filter", async () => {
      // handleActivate installs the tools filter BEFORE the connect loop, so
      // this message is rendered with it live. Counting and naming with the
      // deny alone handed the model back the names it had just asked to hide --
      // and tools/list, which applies both, then carried fewer tools than the
      // activate that loaded them said it had.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue", "list_prs"]));

      const text = (await priv.handleActivate(["gh"], undefined, ["create_issue"])).content[0].text;
      expect(text).toContain("1 tool: gh_create_issue");
      expect(text).not.toContain("gh_list_prs");
    });

    it("retries on first failure", async () => {
      const priv = getPrivate(server);
      const config = makeServerConfig({ namespace: "gh" });
      priv.config = makeConfig([config]);

      const conn = makeConnection("gh", ["create_issue"]);
      vi.mocked(connectToUpstream).mockRejectedValueOnce(new Error("connection refused")).mockResolvedValueOnce(conn);

      const result = await withoutRetryBackoff(() => priv.handleActivate(["gh"]));
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Loaded "gh"');
      expect(connectToUpstream).toHaveBeenCalledTimes(2);
    });

    it("reports failure after both attempts fail", async () => {
      const priv = getPrivate(server);
      const config = makeServerConfig({ namespace: "gh" });
      priv.config = makeConfig([config]);

      vi.mocked(connectToUpstream).mockRejectedValue(new Error("timeout"));

      const result = await withoutRetryBackoff(() => priv.handleActivate(["gh"]));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Failed to load "gh": timeout');
    });

    it("activates multiple servers", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh" }),
        makeServerConfig({ namespace: "slack", name: "Slack" }),
      ]);

      vi.mocked(connectToUpstream)
        .mockResolvedValueOnce(makeConnection("gh", ["create_issue"]))
        .mockResolvedValueOnce(makeConnection("slack", ["send_message"]));

      const result = await priv.handleActivate(["gh", "slack"]);
      expect(result.isError).toBeUndefined();
      expect(priv.connections.size).toBe(2);
    });

    it("fix#3: all-failed activation still sets isError true", async () => {
      // anyError=true and anyChanged=false. The old code's condition was
      // `anyError && !anyChanged ? true : undefined`; the current one is
      // `anyError || (anyCapped && !anyChanged) ? true : undefined`, so a
      // real failure ALWAYS surfaces (the anyChanged conjunct is gone) and
      // a cap refusal only errors when nothing loaded at all.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "bad" })]);
      vi.mocked(connectToUpstream).mockRejectedValue(new Error("bad server down"));

      const result = await withoutRetryBackoff(() => priv.handleActivate(["bad"]));
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("bad server down");
    });

    it("fix#3: compliance-refusal partial success also sets isError true", async () => {
      // Compliance refusal is synchronous (no retry delay). Use it to
      // exercise the anyError && anyChanged=true branch without a 1s wait.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh" }),
        makeServerConfig({ namespace: "bad", complianceGrade: "D" }),
      ]);
      // Only gh will be activated (bad is blocked by compliance).
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));
      // stubEnv, not a raw process.env write: `delete process.env.X` in the
      // finally would permanently REMOVE a real YAW_MCP_MIN_COMPLIANCE from
      // the developer's shell for the rest of the run, where unstubAllEnvs
      // restores whatever was there.
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      try {
        const result = await priv.handleActivate(["gh", "bad"]);
        // anyError=true (bad refused), anyChanged=true (gh loaded).
        // Old logic: isError = anyError && !anyChanged = false -> undefined.
        // Current logic: anyError alone forces true, regardless of
        // anyChanged (the anyCapped clause is the only one that still
        // consults it).
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("Refused");
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  describe("compliance-aware routing", () => {
    // vi.unstubAllEnvs() restores every stubbed env var after each case so
    // an errant YAW_MCP_MIN_COMPLIANCE can't leak into later suites.
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("refuses to activate a below-grade server with a clear error", async () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", complianceGrade: "D" })]);

      const result = await priv.handleActivate(["gh"]);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain('Refused to load "gh"');
      expect(text).toContain("grade D");
      expect(text).toContain("YAW_MCP_MIN_COMPLIANCE=B");
      expect(text).toContain("Unset YAW_MCP_MIN_COMPLIANCE");
      // No upstream spawn — the gate must short-circuit before activation.
      expect(connectToUpstream).not.toHaveBeenCalled();
      expect(priv.connections.has("gh")).toBe(false);
    });

    it("dispatch honors the compliance floor via the shared activate path (not just handleActivate)", async () => {
      // The floor gate lives inside runActivateOne now, so a dispatch that
      // ranks a below-grade server first must refuse it before any spawn.
      // handleActivate's own early check does NOT cover the dispatch path —
      // this pins that the gate moved down into the shared activate flow.
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", complianceGrade: "D" })]);

      const result = await priv.handleDispatch("github issue", 1);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain('Refused to load "gh"');
      expect(text).toContain("grade D");
      // Gate short-circuits before connectToUpstream — no below-grade spawn.
      expect(connectToUpstream).not.toHaveBeenCalled();
      expect(priv.connections.has("gh")).toBe(false);
    });

    it("reports an unrecognized grade distinctly from a below-min grade", async () => {
      // passesMinCompliance fails closed on a garbled grade, but the message
      // must not call an unrecognized "Pass" grade "below B".
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      const priv = getPrivate(server);
      // "Pass" is intentionally off the Grade union: it simulates a backend
      // emitting a grade format yaw-mcp doesn't recognize (the case A6 fixes).
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub", complianceGrade: "Pass" as never }),
      ]);

      const result = await priv.handleActivate(["gh"]);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain('Refused to load "gh"');
      expect(text).toContain("unrecognized compliance grade");
      expect(text).toContain('"Pass"');
      expect(text).not.toContain("grade Pass is below");
    });

    it("allows activation when the grade meets the minimum", async () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", complianceGrade: "A" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

      const result = await priv.handleActivate(["gh"]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Loaded "gh"');
      expect(priv.connections.has("gh")).toBe(true);
    });

    it("allows activation for ungraded servers even when the filter is on (don't punish unknown)", async () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "A");
      const priv = getPrivate(server);
      // No complianceGrade on this config — mirrors today's backend.
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

      const result = await priv.handleActivate(["gh"]);
      expect(result.isError).toBeUndefined();
      expect(priv.connections.has("gh")).toBe(true);
    });

    it("does not filter anything when YAW_MCP_MIN_COMPLIANCE is unset", async () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "");
      const priv = getPrivate(server);
      // Even an F-grade server is activatable with the filter disabled.
      priv.config = makeConfig([makeServerConfig({ namespace: "bad", name: "Bad", complianceGrade: "F" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("bad", ["t"]));

      const result = await priv.handleActivate(["bad"]);
      expect(result.isError).toBeUndefined();
      expect(priv.connections.has("bad")).toBe(true);
    });

    it("annotates below-grade servers in discover output and emits a filter header", () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub", complianceGrade: "A" }),
        makeServerConfig({ namespace: "bad", name: "Bad Server", complianceGrade: "D" }),
        makeServerConfig({ namespace: "raw", name: "Ungraded" }),
      ]);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).toContain("Compliance filter active: YAW_MCP_MIN_COMPLIANCE=B");
      // Passing grade is surfaced inline as `[A]`.
      expect(text).toMatch(/gh — GitHub.*\[A\]/);
      // Failing server is surfaced in place with the refusal reason.
      expect(text).toContain("bad — Bad Server");
      expect(text).toContain("(grade D — below YAW_MCP_MIN_COMPLIANCE=B, won't auto-activate)");
      // Ungraded server gets no annotation — avoids cluttering every
      // current deploy where nothing is scored yet.
      expect(text).not.toMatch(/raw — Ungraded.*\[[A-F]\]/);
      expect(text).not.toMatch(/raw — Ungraded.*won't auto-activate/);
    });

    it("discover's unrecognized-grade warn names the server, through the real call site", () => {
      // Only the UNRECOGNIZED branch consults the namespace (a recognized
      // below-min grade is a silent false), and the sibling test above uses a
      // recognized "D" -- so buildDiscoverOutput's call site was unpinned:
      // swapping server.namespace for a literal there left every server test
      // green (measured by mutation). The warn goes to stderr's structured
      // stream, so capture that rather than mocking logger.js (a mock would
      // detach the path under test).
      // The warn latch is process-wide, so an earlier test in this file that
      // already warned for the same {namespace, grade} pair would silence this
      // one -- reset it so the assertion exercises the emit path, not the
      // "already warned" one.
      __resetComplianceWarningLatch();
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub", complianceGrade: "Pass" as never }),
      ]);
      const lines: string[] = [];
      const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
        lines.push(String(chunk));
        return true;
      });

      const text = priv.handleDiscover().content[0].text;
      spy.mockRestore();
      // The line still reads as unrecognized, not as below-min.
      expect(text).toContain("unrecognized, won't auto-activate");
      const warn = lines
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((o) => o?.msg === "Unrecognized server compliance grade; failing closed under YAW_MCP_MIN_COMPLIANCE");
      expect(warn, "no unrecognized-grade warn reached stderr").toBeDefined();
      expect(warn).toMatchObject({ namespace: "gh", grade: "Pass", min: "B" });
    });

    it("shows `[grade]` tags even when the filter env is unset (trust signal is always on)", () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "");
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", complianceGrade: "B" })]);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      expect(text).not.toContain("Compliance filter active");
      // Grade tag surfaces unconditionally when the backend has scored
      // the server — a visible A-F mark on every discover output lets
      // the model factor trust into activation decisions without the
      // user having to pre-configure a floor.
      expect(text).toMatch(/gh — GitHub.*\[B\]/);
    });

    it("leaves ungraded servers unannotated with the filter unset", () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "");
      const priv = getPrivate(server);
      // No complianceGrade on this config — mirrors unscored catalog entries.
      priv.config = makeConfig([makeServerConfig({ namespace: "raw", name: "Ungraded" })]);

      const result = priv.handleDiscover();
      const text = result.content[0].text;
      // Ungraded stays clean — don't invent a placeholder that would
      // read as a grade to the model.
      expect(text).not.toMatch(/raw — Ungraded.*\[[A-F]\]/);
    });
  });

  // The grade cache written by `yaw-mcp audit` was once the ONLY supplier of
  // `complianceGrade` (a bundles.json entry can now carry one of its own, and
  // the cache is overlaid on top of it). Until start() overlaid it, every
  // server was permanently ungraded — which made YAW_MCP_MIN_COMPLIANCE inert
  // (ungraded always passes) and blanked the discover badge. These pin the
  // overlay by its EFFECT on gating, not by the field being set.
  describe("compliance grades hydrated from grades.json", () => {
    let gradesHome: string;

    function writeGrades(entries: Record<string, { grade: string; score: number; gradedAt: string }>): void {
      mkdirSync(join(gradesHome, CONFIG_DIRNAME), { recursive: true });
      writeFileSync(join(gradesHome, CONFIG_DIRNAME, "grades.json"), JSON.stringify(entries, null, 2), "utf8");
    }

    const GRADE_D = { grade: "D", score: 41.2, gradedAt: "2026-06-11T00:00:00.000Z" };

    beforeEach(() => {
      gradesHome = mkdtempSync(join(tmpdir(), "yaw-mcp-srv-grades-"));
    });

    afterEach(() => {
      rmSync(gradesHome, { recursive: true, force: true });
      vi.unstubAllEnvs();
    });

    it("gates a cache-graded server behind YAW_MCP_MIN_COMPLIANCE", async () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      writeGrades({ bad: GRADE_D });
      const priv = getPrivate(server);
      // No complianceGrade in the config — exactly what bundles.json yields.
      priv.config = makeConfig([makeServerConfig({ namespace: "bad", name: "Bad Server" })]);

      await priv.hydrateComplianceGrades(gradesHome);

      const result = await priv.handleActivate(["bad"]);
      expect(result.isError).toBe(true);
      const text = result.content[0].text;
      expect(text).toContain('Refused to load "bad"');
      expect(text).toContain("grade D");
      expect(text).toContain("YAW_MCP_MIN_COMPLIANCE=B");
      // The gate must short-circuit before any upstream spawn.
      expect(connectToUpstream).not.toHaveBeenCalled();
      expect(priv.connections.has("bad")).toBe(false);
    });

    it("without the overlay the same server reads as ungraded and passes the floor", async () => {
      // Pins WHY the bug was silent: absent the overlay, passesMinCompliance
      // sees `undefined` and fails open. If this ever starts refusing, the
      // fail-open-on-genuinely-ungraded policy changed and the test above is
      // no longer proving the overlay did the work.
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      writeGrades({ bad: GRADE_D });
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "bad", name: "Bad Server" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("bad", ["t"]));

      const result = await priv.handleActivate(["bad"]);
      expect(result.isError).toBeUndefined();
      expect(priv.connections.has("bad")).toBe(true);
    });

    it("renders the [A]-[F] discover badge from a cached grade", async () => {
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "");
      writeGrades({ gh: { grade: "A", score: 97.7, gradedAt: "2026-06-11T00:00:00.000Z" } });
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

      await priv.hydrateComplianceGrades(gradesHome);

      expect(priv.handleDiscover().content[0].text).toMatch(/gh — GitHub.*\[A\]/);
    });

    it("leaves servers absent from the cache ungraded", async () => {
      writeGrades({ other: GRADE_D });
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

      await priv.hydrateComplianceGrades(gradesHome);

      expect(priv.config.servers[0].complianceGrade).toBeUndefined();
    });

    it("does not let an inherited Object key wipe a namespace's own grade", async () => {
      // `constructor` is a valid namespace. On a plain-object cache a bare
      // `grades[ns]` returns the Object function (truthy, no .grade) and the
      // overlay would replace the entry's grade with undefined -- ungraded,
      // which always passes YAW_MCP_MIN_COMPLIANCE. This goes through the real
      // readGradesCache, which returns a prototype-less map, so it pins the
      // end-to-end behaviour (the reader's half); the next test pins
      // server.ts's own guard. The cache needs one real entry for the overlay
      // to run at all.
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      writeGrades({ other: GRADE_D });
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "constructor", name: "Ctor", complianceGrade: "D" }),
        makeServerConfig({ namespace: "valueOf", name: "ValueOf", complianceGrade: "F" }),
      ]);

      await priv.hydrateComplianceGrades(gradesHome);

      expect(priv.config.servers.map((s: { complianceGrade?: string }) => s.complianceGrade)).toEqual(["D", "F"]);
      const result = await priv.handleActivate(["constructor"]);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Refused to load "constructor"');
      expect(connectToUpstream).not.toHaveBeenCalled();
    });

    it("keeps its own-key guard even if the reader hands back a plain object", async () => {
      // Defence in depth: the real reader never returns a plain object with
      // entries, so stub one in. Without the Object.hasOwn check the
      // inherited `constructor` / `valueOf` members read as cached grades and
      // both entries come out ungraded.
      vi.mocked(readGradesCache).mockResolvedValueOnce({ other: { ...GRADE_D, grade: "D" as const } });
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "constructor", name: "Ctor", complianceGrade: "D" }),
        makeServerConfig({ namespace: "valueOf", name: "ValueOf", complianceGrade: "F" }),
        makeServerConfig({ namespace: "other", name: "Other" }),
      ]);

      await priv.hydrateComplianceGrades(gradesHome);

      expect(priv.config.servers.map((s: { complianceGrade?: string }) => s.complianceGrade)).toEqual(["D", "F", "D"]);
    });

    it("degrades to ungraded when the cache is missing or garbage", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

      // Missing file.
      await priv.hydrateComplianceGrades(gradesHome);
      expect(priv.config.servers[0].complianceGrade).toBeUndefined();

      // Present but not JSON — must not throw and must not blank the list.
      mkdirSync(join(gradesHome, CONFIG_DIRNAME), { recursive: true });
      writeFileSync(join(gradesHome, CONFIG_DIRNAME, "grades.json"), "{{{ not json", "utf8");
      await expect(priv.hydrateComplianceGrades(gradesHome)).resolves.toBeUndefined();
      expect(priv.config.servers).toHaveLength(1);
      expect(priv.config.servers[0].complianceGrade).toBeUndefined();
    });
  });

  // Before the tool cache was persisted, `server.toolCache` was permanently
  // undefined, so prewarm classified EVERY active server as dormant and
  // re-spawned all of them (an `npx -y <pkg>@latest` resolve each) on every
  // client start. These pin that a known tool list suppresses the spawn.
  describe("persisted tool cache", () => {
    it("prewarm skips a server whose tools were hydrated from state.json", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.hydrateToolCache({
        gh: { tools: [{ name: "create_issue", description: "open an issue" }], learnedAt: Date.now() },
      });

      await priv.prewarmDormantServers();

      expect(connectToUpstream).not.toHaveBeenCalled();
    });

    it("prewarm still spawns a server whose tools are unknown to both sources", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

      await priv.prewarmDormantServers();

      expect(connectToUpstream).toHaveBeenCalledTimes(1);
    });

    // A resources/prompts-only upstream answers "zero tools", and that IS an
    // answer. It used to be thrown away at three separate points (the
    // persistence sanitizer, hydrateToolCache, exportToolCache) and rejected
    // by hasKnownTools, so such a server was dormant forever and paid a
    // full `npx -y <pkg>@latest` resolve on every single client start.
    it("prewarm skips a server whose learned tool list is legitimately empty", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "docs", name: "Docs" })]);
      priv.hydrateToolCache({ docs: { tools: [], learnedAt: Date.now() } });

      await priv.prewarmDormantServers();

      expect(connectToUpstream).not.toHaveBeenCalled();
    });

    it("an empty learned list still ages out on the weekly refresh cadence", async () => {
      // Trusting the empty answer must not pin it forever: if the upstream
      // later grows tools, the weekly re-learn is the only thing that finds
      // out. Same cadence every other learned list gets.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "docs", name: "Docs" })]);
      priv.hydrateToolCache({ docs: { tools: [], learnedAt: Date.now() - 8 * 24 * 60 * 60 * 1000 } });
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("docs", ["search"]));

      await priv.prewarmDormantServers();

      expect(connectToUpstream).toHaveBeenCalledTimes(1);
    });

    it("exports a zero-tool namespace so the next session can skip it", () => {
      const priv = getPrivate(server);
      priv.toolCache.set("docs", []);
      priv.toolCacheLearnedAt.set("docs", 4_000);

      expect(priv.exportToolCache()).toEqual({ docs: { tools: [], learnedAt: 4_000 } });
    });

    it("hydrated tools make an inactive server deferred on the first tools/list", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.hydrateToolCache({ gh: { tools: [{ name: "create_issue" }], learnedAt: 1_000 } });

      const deferred = priv.getDeferredServers();
      expect(deferred.map((s: UpstreamServerConfig) => s.namespace)).toEqual(["gh"]);
      expect(deferred[0].toolCache).toEqual([{ name: "create_issue" }]);
    });

    it("exportToolCache preserves the hydrated learnedAt so entries still age out", () => {
      const priv = getPrivate(server);
      priv.hydrateToolCache({ gh: { tools: [{ name: "create_issue" }], learnedAt: 12_345 } });

      expect(priv.exportToolCache()).toEqual({ gh: { tools: [{ name: "create_issue" }], learnedAt: 12_345 } });
    });

    it('exportToolCache preserves a "__proto__" namespace as an own key', () => {
      // sanitizeToolCache/hydrateToolCache preserve a "__proto__" toolCache
      // namespace on load; the export side must not undo that one flush
      // later via the inherited setter (same shape as learning's
      // exportSnapshot hardening).
      const priv = getPrivate(server);
      priv.toolCache.set("__proto__", [{ name: "t", namespacedName: "__proto___t", inputSchema: {} }]);
      priv.toolCacheLearnedAt.set("__proto__", 123);
      const out = priv.exportToolCache();
      expect(Object.hasOwn(out, "__proto__")).toBe(true);
      const roundTripped = JSON.parse(JSON.stringify(out));
      expect(Object.getOwnPropertyDescriptor(roundTripped, "__proto__")?.value.learnedAt).toBe(123);
    });

    it("a live activation refreshes the cache and stamps it with a fresh learnedAt", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.hydrateToolCache({ gh: { tools: [{ name: "stale_tool" }], learnedAt: 1_000 } });
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

      const before = Date.now();
      await priv.handleActivate(["gh"]);

      const exported = priv.exportToolCache();
      expect(exported.gh.tools.map((t: { name: string }) => t.name)).toEqual(["create_issue"]);
      expect(exported.gh.learnedAt).toBeGreaterThanOrEqual(before);
    });
  });

  describe("shadow-driven install nudge", () => {
    let nudgeHome: string;

    // Point the scan at a synthetic home with a controlled .bash_history,
    // and an env with no APPDATA so only the bash source is read. The state
    // file (suppression) also lands under this synthetic home, so tests
    // never touch the developer's real ~/.yaw-mcp/ or shell history.
    function primeHistory(server: ConnectServer, lines: string[], extra: Record<string, string> = {}): void {
      writeFileSync(join(nudgeHome, ".bash_history"), `${lines.join("\n")}\n`, "utf8");
      const priv = getPrivate(server);
      priv.nudgeHome = nudgeHome;
      // No APPDATA, so the %APPDATA% PowerShell source is skipped. The
      // PowerShell 7 XDG source is NOT skipped -- doctor-cmd.ts always adds
      // it -- but it resolves under the synthetic home
      // (<home>/.local/share/powershell/...), where no history file exists,
      // so .bash_history is still the only source with content.
      priv.nudgeEnv = { ...extra };
      // The discover dedup cache is keyed on config/context/active-set, not
      // on nudge state — clear it so repeated handleDiscover() calls in one
      // test re-render instead of returning a stale cached block.
      priv.discoverCache = null;
    }

    // Repeat `tailscale` N times so its ShadowHit.count >= threshold (5).
    const HEAVY = (cli: string, n = 14): string[] => Array.from({ length: n }, () => `${cli} status`);

    beforeEach(() => {
      nudgeHome = mkdtempSync(join(tmpdir(), "yaw-mcp-srv-nudge-"));
    });

    afterEach(() => {
      rmSync(nudgeHome, { recursive: true, force: true });
    });

    it("OFF by default: scan never runs and output is byte-identical to a build without the feature", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      // Even with a heavy tailscale history present, the gate is off so
      // nothing is surfaced. The gate is NOT forced here: `installNudge = false`
      // is the constructor default (server.ts), and a test that reassigns it
      // could not tell "off by default" from "off because we said so".
      primeHistory(server, HEAVY("tailscale"));
      expect(priv.installNudge).toBe(false);

      // Instrument the one field the scan reads. buildInstallCandidatesLines
      // returns on the gate BEFORE it touches this.nudgeHome, so a read count
      // of 0 PROVES the history was never opened -- an absent substring only
      // proves nothing was rendered.
      let homeReads = 0;
      let home: string = priv.nudgeHome;
      Object.defineProperty(priv, "nudgeHome", {
        configurable: true,
        get: () => {
          homeReads++;
          return home;
        },
        set: (v: string) => {
          home = v;
        },
      });

      const withFeatureOff = priv.handleDiscover().content[0].text;
      expect(homeReads).toBe(0);
      expect(withFeatureOff).not.toContain("Install candidates");
      expect(withFeatureOff).not.toContain("tailscale");

      // Byte-identical to a server whose nudgeHome points nowhere (scan
      // would find nothing) — the off path renders the same discover body.
      const emptyHome = mkdtempSync(join(tmpdir(), "yaw-mcp-empty-"));
      try {
        priv.discoverCache = null;
        priv.nudgeHome = emptyHome;
        const baseline = priv.handleDiscover().content[0].text;
        expect(withFeatureOff).toBe(baseline);
      } finally {
        // finally, not a trailing statement: an assertion failure above used
        // to leak the temp dir for the life of the machine.
        rmSync(emptyHome, { recursive: true, force: true });
      }
    });

    it("ON: surfaces a heavily-used first-party CLI as an install candidate", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.installNudge = true;
      primeHistory(server, HEAVY("tailscale"));

      const text = priv.handleDiscover().content[0].text;
      expect(text).toContain("Install candidates (from your recent shell usage; history stays local):");
      expect(text).toContain("tailscale");
      expect(text).toContain("ran 14x recently");
      expect(text).toContain("install @yawlabs/tailscale-mcp");
      // The nudge points at the CLI, not a meta-tool: `yaw-mcp add <slug>`
      // is what actually writes ~/.yaw-mcp/bundles.json.
      expect(text).toContain("run: yaw-mcp add tailscale");
      expect(text).not.toContain("mcp_connect_install");
    });

    it("never leaks a raw history line / argument into the nudge output", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.installNudge = true;
      // Put a secret-looking argument in the history lines.
      const SECRET = "SUPERSECRETAUTHKEY-9f3a";
      primeHistory(
        server,
        Array.from({ length: 14 }, () => `tailscale up --authkey=${SECRET}`),
      );

      const text = priv.handleDiscover().content[0].text;
      // The CLI is surfaced …
      expect(text).toContain("tailscale");
      // … but the argument / raw command text NEVER appears.
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("--authkey");
      expect(text).not.toContain("tailscale up");
    });

    it("does NOT nudge a heavily-used CLI with no first-party target (kubectl/npm/ssh)", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.installNudge = true;
      primeHistory(server, [...HEAVY("kubectl"), ...HEAVY("npm"), ...HEAVY("ssh")]);

      const text = priv.handleDiscover().content[0].text;
      expect(text).not.toContain("Install candidates");
      expect(text).not.toContain("kubectl");
    });

    it("does NOT nudge below the count threshold", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.installNudge = true;
      // 4 runs < threshold of 5.
      primeHistory(server, HEAVY("tailscale", 4));

      const text = priv.handleDiscover().content[0].text;
      expect(text).not.toContain("Install candidates");
    });

    it("skips a CLI whose namespace is already installed (they already have it)", () => {
      const priv = getPrivate(server);
      // tailscale server IS installed/active — no nudge even with heavy usage.
      priv.config = makeConfig([makeServerConfig({ namespace: "tailscale", name: "Tailscale" })]);
      priv.installNudge = true;
      primeHistory(server, HEAVY("tailscale"));

      const text = priv.handleDiscover().content[0].text;
      expect(text).not.toContain("Install candidates");
    });

    // Titled for what it actually drives: buildInstallCandidatesLines twice,
    // not two discovers. A real second discover inside the 3s memo would hand
    // back the cached body without re-running the block at all, so it could
    // never exercise the per-CLI cooldown this pins.
    it("per-CLI suppression: a second buildInstallCandidatesLines within the cooldown does not re-nudge", () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.installNudge = true;
      primeHistory(server, HEAVY("tailscale"));

      // First call surfaces it (and records the nudge to the state file).
      const first = priv.buildInstallCandidatesLines(priv.getProfiledActiveServers()).join("\n");
      expect(first).toContain("tailscale");

      // Second call within the cooldown is suppressed.
      const second = priv.buildInstallCandidatesLines(priv.getProfiledActiveServers()).join("\n");
      expect(second).toBe("");
    });

    describe("discover listOnly (client UI listing, no side effects)", () => {
      const nudgeStatePath = (): string => installNudgeStatePath(nudgeHome);

      it("skips the install-candidates block entirely: no history read, no cooldown recorded", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.installNudge = true;
        primeHistory(server, HEAVY("tailscale"));
        // Same instrumentation as the OFF-by-default test: a read count of 0
        // proves the scan never opened the history, not merely that nothing
        // was rendered.
        let homeReads = 0;
        let home: string = priv.nudgeHome;
        Object.defineProperty(priv, "nudgeHome", {
          configurable: true,
          get: () => {
            homeReads++;
            return home;
          },
          set: (v: string) => {
            home = v;
          },
        });

        const result = await priv.handleToolCall("mcp_connect_discover", { listOnly: true });
        const text = result.content[0].text;
        expect(homeReads).toBe(0);
        expect(text).not.toContain("Install candidates");
        expect(text).toContain("gh");
        // recordNudges never ran, so the per-CLI cooldown is unspent.
        expect(existsSync(nudgeStatePath())).toBe(false);
      });

      it("is part of the memo key: a plain {} right after a listOnly call still gets the nudge", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.installNudge = true;
        primeHistory(server, HEAVY("tailscale"));

        const listed = await priv.handleToolCall("mcp_connect_discover", { listOnly: true });
        expect(listed.content[0].text).not.toContain("Install candidates");
        // Inside the 3s TTL: without listOnly in the key this replayed the
        // nudge-free body and the model never saw the candidate.
        const plain = await priv.handleToolCall("mcp_connect_discover", {});
        expect(plain.content[0].text).toContain("Install candidates");
        expect(plain.content[0].text).toContain("run: yaw-mcp add tailscale");
        expect(existsSync(nudgeStatePath())).toBe(true);
      });

      it("is part of the memo key the other way too: listOnly after a plain call does not replay the nudge", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.installNudge = true;
        primeHistory(server, HEAVY("tailscale"));

        const plain = await priv.handleToolCall("mcp_connect_discover", {});
        expect(plain.content[0].text).toContain("Install candidates");
        const listed = await priv.handleToolCall("mcp_connect_discover", { listOnly: true });
        expect(listed.content[0].text).not.toContain("Install candidates");
      });

      it("returns exactly the plain listing text when there is nothing to nudge", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" }),
          makeServerConfig({ id: "2", namespace: "slack", name: "Slack" }),
        ]);
        priv.connections.set("slack", makeConnection("slack", ["post"]));
        // Gate off (the default): the two bodies must be byte-identical, so a
        // client parsing the listing lines sees no format change.
        primeHistory(server, []);
        const listed = (await priv.handleToolCall("mcp_connect_discover", { listOnly: true })).content[0].text;
        priv.discoverCache = null;
        const plain = (await priv.handleToolCall("mcp_connect_discover", {})).content[0].text;
        expect(listed).toBe(plain);
        expect(listed).toMatch(/loaded in this session/);
      });

      it("skips the observation tick: a connected server does not age", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "slack", name: "Slack" })]);
        priv.connections.set("slack", makeConnection("slack", ["post"]));
        priv.idleCallCounts.set("slack", 0);

        await priv.handleToolCall("mcp_connect_discover", { listOnly: true });
        expect(priv.idleCallCounts.get("slack")).toBe(0);

        // Control: the plain call still ticks, so the assertion above is not
        // vacuous.
        await priv.handleToolCall("mcp_connect_discover", {});
        expect(priv.idleCallCounts.get("slack")).toBe(1);
      });

      it("does not auto-warm from context and does not spend the once-per-session guide hint", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
        priv.guides = { user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u" }, project: null };
        const rank = vi.spyOn(priv, "rankIntentCandidates").mockResolvedValue([{ namespace: "gh", score: 5 }]);

        const result = await priv.handleToolCall("mcp_connect_discover", { listOnly: true, context: "github issue" });
        expect(rank).not.toHaveBeenCalled();
        expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
        expect(priv.connections.has("gh")).toBe(false);
        expect(result.content).toHaveLength(1);
        expect(priv.guideNudgeFired).toBe(false);
      });

      it("only a boolean true selects it: a truthy string keeps the model path", async () => {
        const priv = getPrivate(server);
        priv.config = makeConfig([makeServerConfig({ namespace: "slack", name: "Slack" })]);
        priv.connections.set("slack", makeConnection("slack", ["post"]));
        priv.idleCallCounts.set("slack", 0);

        await priv.handleToolCall("mcp_connect_discover", { listOnly: "true" });
        expect(priv.idleCallCounts.get("slack")).toBe(1);
      });

      it("is declared in the tool's inputSchema as a described boolean", () => {
        const prop = (
          META_TOOLS.discover.inputSchema.properties as Record<string, { type: string; description: string }>
        ).listOnly;
        expect(prop.type).toBe("boolean");
        expect(prop.description).toMatch(/no side effects/);
      });
    });
  });

  describe("per-tool load", () => {
    // These tests drive handleToolCall so the full activate → filter-apply →
    // routes rebuild → list path is exercised end-to-end, and read the result
    // through the REAL tools/list handler (listedUpstreamToolNames) so the
    // exposure mode is production's, not a hand-passed "full". The env is
    // pinned to blank -- resolveToolExposure reads it per call, so an exported
    // YAW_MCP_TOOL_EXPOSURE=full would otherwise decide what these assert.
    beforeEach(() => {
      vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("activate without tools exposes every upstream tool (baseline)", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo", "bar", "baz"]));

      const result = await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
      expect(result.isError).toBeUndefined();
      expect(priv.toolFilters.has("gh")).toBe(false);
      expect((await listedUpstreamToolNames(priv)).sort()).toEqual(["gh_bar", "gh_baz", "gh_foo"]);
    });

    it("activate with tools: ['foo'] only surfaces that one tool (others hidden)", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo", "bar", "baz"]));

      await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["foo"] });

      // Filter is persisted on the server for subsequent tools/list calls.
      expect(priv.toolFilters.get("gh")).toEqual(new Set(["foo"]));
      expect(await listedUpstreamToolNames(priv)).toEqual(["gh_foo"]);
    });

    it("a non-string entry in tools is dropped, not read as 'clear the filter'", async () => {
      // The raw args are untyped tool input. Discarding the WHOLE array on
      // one bad entry routed a malformed narrowing request into the
      // clear-the-filter branch, so `tools: ["foo", 42]` widened the
      // advertised surface to every tool -- the opposite of what was asked.
      // resolveNamespaces filters `servers` the same way.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo", "bar", "baz"]));

      await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["foo", 42, null, ""] });

      expect(priv.toolFilters.get("gh")).toEqual(new Set(["foo"]));
      expect(await listedUpstreamToolNames(priv)).toEqual(["gh_foo"]);
    });

    it("re-activating the same namespace without tools clears the filter", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      // Both calls go through handleToolCall → activateOne; the second
      // hits the "already connected" early return but still has to
      // clear the filter so the list re-expands.
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo", "bar"]));

      await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["foo"] });
      expect(await listedUpstreamToolNames(priv)).toEqual(["gh_foo"]);

      await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
      expect(priv.toolFilters.has("gh")).toBe(false);
      expect((await listedUpstreamToolNames(priv)).sort()).toEqual(["gh_bar", "gh_foo"]);
    });

    it("dispatch path still routes filtered-out tools (raw upstream reachable)", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      const conn = makeConnection("gh", ["foo", "bar"]);
      // The filtered-out tool `bar` must still reach the upstream.
      conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "bar called" }] });
      vi.mocked(connectToUpstream).mockResolvedValueOnce(conn);

      await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["foo"] });

      // `gh_bar` is absent from tools/list …
      expect(await listedUpstreamToolNames(priv)).toEqual(["gh_foo"]);
      // … but the route map still carries it (dispatch path unchanged).
      expect(priv.toolRoutes.has("gh_bar")).toBe(true);

      // And handleToolCall on the hidden tool dispatches to the upstream.
      const callResult = await priv.handleToolCall("gh_bar", {});
      expect(callResult.isError).toBeUndefined();
      expect(callResult.content[0].text).toBe("bar called");
      // Only the tools/call PARAMS are this test's business. routeToolCall
      // also passes `undefined` (keep the SDK's result schema) and a request-
      // options object carrying the call timeout; those two slots are pinned
      // in proxy.test.ts, and spelling them out here would make every server
      // test re-assert the proxy's calling convention.
      expect(vi.mocked(conn.client.callTool).mock.calls[0][0]).toEqual({ name: "bar", arguments: {} });
    });

    it("discover() surfaces a 'filtered: K of N' indicator for filtered servers", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo", "bar", "baz"]));

      await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["foo"] });

      const text = priv.handleDiscover().content[0].text;
      // Count reflects the filtered (exposed) tool set …
      expect(text).toContain("loaded (1 tool)");
      // … and the indicator shows how many are hidden behind the filter.
      expect(text).toContain("filtered: 1 of 3");
      // Session summary counts only exposed tools, not the full upstream.
      expect(text).toContain("1 loaded in this session, 1 tool in context");
    });

    it("multi-server activate ignores tools and clears any existing filter", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh" }),
        makeServerConfig({ namespace: "slack", name: "Slack" }),
      ]);
      // Pre-seed a filter on gh from an earlier single-server activate.
      priv.connections.set("gh", makeConnection("gh", ["foo", "bar"]));
      priv.toolFilters.set("gh", new Set(["foo"]));
      // Re-activate multi-server → filter must clear.
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("slack", ["send"]));

      await priv.handleToolCall("mcp_connect_activate", { servers: ["gh", "slack"], tools: ["foo"] });

      expect(priv.toolFilters.has("gh")).toBe(false);
      expect(priv.toolFilters.has("slack")).toBe(false);
      expect((await listedUpstreamToolNames(priv)).sort()).toEqual(["gh_bar", "gh_foo", "slack_send"]);
    });

    it("deactivating a server also drops its filter", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh", ["foo", "bar"]));
      priv.toolFilters.set("gh", new Set(["foo"]));

      await priv.handleDeactivate(["gh"]);
      expect(priv.toolFilters.has("gh")).toBe(false);
    });
  });

  describe("handleDeactivate", () => {
    it("returns error when no namespaces provided", async () => {
      const priv = getPrivate(server);
      const result = await priv.handleDeactivate([]);
      expect(result.isError).toBe(true);
    });

    it("unloads a loaded server", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      priv.connections.set("gh", conn);
      priv.idleCallCounts.set("gh", 5);

      const result = await priv.handleDeactivate(["gh"]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Unloaded "gh"');
      expect(priv.connections.has("gh")).toBe(false);
      expect(priv.idleCallCounts.has("gh")).toBe(false);
      expect(disconnectFromUpstream).toHaveBeenCalledWith(conn);
    });

    it("keeps a connection that replaced the one it was unloading during the close", async () => {
      // The prewarm teardown's race, at this site: disconnectFromUpstream
      // flips the old connection "disconnected" synchronously and then
      // awaits the SDK close. An activate landing in that window is a
      // fresh activation (runActivateOne early-returns only on "connected",
      // and the cap grants a "disconnected" entry no slot), so it spawns a
      // child and re-registers under the same key. Deleting unconditionally
      // after the await orphaned that child -- live, unreferenced, and
      // invisible to shutdown() -- and dropped its advertised/filter state.
      const priv = getPrivate(server);
      const stale = makeConnection("gh", ["create_issue"]);
      const replacement = makeConnection("gh", ["create_issue"]);
      priv.connections.set("gh", stale);
      vi.mocked(disconnectFromUpstream).mockImplementationOnce(async (c: UpstreamConnection) => {
        c.status = "disconnected";
        priv.connections.set("gh", replacement);
        priv.idleCallCounts.set("gh", 0);
        priv.sessionActivated.add("gh");
        priv.toolFilters.set("gh", new Set(["create_issue"]));
      });

      const result = await priv.handleDeactivate(["gh"]);
      expect(result.isError).toBeUndefined();
      expect(priv.connections.get("gh")).toBe(replacement);
      expect(priv.idleCallCounts.get("gh")).toBe(0);
      expect(priv.sessionActivated.has("gh")).toBe(true);
      expect(priv.toolFilters.has("gh")).toBe(true);
      // And the reply does not claim the tools left the context.
      expect(result.content[0].text).not.toContain('Unloaded "gh"');
      expect(result.content[0].text).toContain("still loaded");
    });

    it("deactivates multiple servers", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));

      const result = await priv.handleDeactivate(["gh", "slack"]);
      expect(priv.connections.size).toBe(0);
      expect(result.content[0].text).toContain("gh");
      expect(result.content[0].text).toContain("slack");
    });

    it("fix#4: deactivating a mix of loaded and already-unloaded succeeds (idempotent)", async () => {
      // The tool is annotated idempotent; returning isError for an
      // already-unloaded namespace breaks retry loops. A mixed call
      // (one loaded, one not) must succeed overall.
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      // "slack" is not loaded.

      const result = await priv.handleDeactivate(["gh", "slack"]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("Unloaded");
      expect(result.content[0].text).toContain("wasn't loaded");
    });

    it("fix#4: deactivating only already-unloaded namespaces succeeds (idempotent)", async () => {
      const priv = getPrivate(server);
      // Nothing is loaded.
      const result = await priv.handleDeactivate(["ghost"]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("wasn't loaded");
    });

    it("drops the namespace from sessionActivated so gateway mode stops advertising it", async () => {
      // Load-bearing for the default exposure: buildToolList keys the
      // advertised surface on sessionActivated, so an entry left behind here
      // keeps the tools in tools/list and makes the response's "Tools removed
      // from context" a lie.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
      priv.sessionActivated.add("gh");

      await priv.handleDeactivate(["gh"]);

      expect(priv.sessionActivated.has("gh")).toBe(false);
    });

    it("refuses to unload a namespace with a call still in flight", async () => {
      // Same guard the idle reaper applies (see "idle reaper vs in-flight tool
      // calls"): closing under a live call rejects the caller's own pending
      // tools/call, the proxy turns that into an isError result, and
      // handleToolCall books a 0.0 reward against an upstream that was
      // answering normally. The namespace stays loaded instead.
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.inflightCalls.set("gh", 1);
      const refresh = vi.spyOn(priv, "refreshRoutesAndNotify");

      const result = await priv.handleDeactivate(["gh"]);

      expect(vi.mocked(disconnectFromUpstream)).not.toHaveBeenCalled();
      expect(priv.connections.has("gh")).toBe(true);
      // The response has to name the count, or the caller cannot tell this
      // apart from "wasn't loaded" and won't know to call again.
      expect(result.content[0].text).toContain('"gh" still has 1 tool call in flight');
      expect(result.content[0].text).not.toContain("Unloaded");
      // Nothing moved, so no list_changed triplet either.
      expect(refresh).not.toHaveBeenCalled();

      // Once the call drains, the same request unloads it.
      priv.inflightCalls.delete("gh");
      const after = await priv.handleDeactivate(["gh"]);
      expect(after.content[0].text).toContain('Unloaded "gh"');
      expect(priv.connections.has("gh")).toBe(false);
    });

    it("skips the routes refresh when nothing was actually unloaded", async () => {
      // anyChanged gates refreshRoutesAndNotify. An idempotent retry against a
      // namespace that was never loaded moved no surface, so it must not emit
      // a list_changed triplet -- clients refetch all three lists on one.
      const priv = getPrivate(server);
      const refresh = vi.spyOn(priv, "refreshRoutesAndNotify");

      await priv.handleDeactivate(["ghost"]);
      expect(refresh).not.toHaveBeenCalled();

      // ...and a mixed call, where something DID unload, still refreshes once.
      priv.connections.set("gh", makeConnection("gh"));
      await priv.handleDeactivate(["gh", "ghost"]);
      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });

  describe("trackUsageAndAutoDeactivate", () => {
    // The fixtures below are built from resolveIdleThreshold(), which reads
    // the real env. An operator value under the adaptive floor of 5, or at or
    // above the ceiling of 50, are both accepted by the parser and would make
    // these fail on that machine only -- pin the documented default instead.
    beforeEach(() => {
      vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "");
      vi.stubEnv("MCP_CONNECT_IDLE_THRESHOLD", "");
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("resets idle count for called server", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.idleCallCounts.set("gh", 5);

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.idleCallCounts.get("gh")).toBe(0);
    });

    it("increments idle count for other servers", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));
      priv.idleCallCounts.set("gh", 0);
      priv.idleCallCounts.set("slack", 0);

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.idleCallCounts.get("gh")).toBe(0);
      expect(priv.idleCallCounts.get("slack")).toBe(1);
    });

    it("auto-deactivates servers at idle threshold", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));
      priv.idleCallCounts.set("gh", 0);
      // Set slack to threshold - 1; the next increment will trigger deactivation
      priv.idleCallCounts.set("slack", resolveIdleThreshold() - 1);

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.connections.has("slack")).toBe(false);
      expect(priv.idleCallCounts.has("slack")).toBe(false);
      expect(disconnectFromUpstream).toHaveBeenCalled();
    });

    it("does not delete a connection that replaced the one it reaped during the close", async () => {
      // Same race as the prewarm teardown and handleDeactivate (see their
      // sibling tests): the reaper awaits a multi-second close after the
      // status flip, an activate lands in the window and re-registers a
      // fresh child under the same key, and an unconditional delete then
      // orphaned it.
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      const stale = makeConnection("slack");
      const replacement = makeConnection("slack");
      priv.connections.set("slack", stale);
      priv.idleCallCounts.set("gh", 0);
      priv.idleCallCounts.set("slack", resolveIdleThreshold() - 1);
      vi.mocked(disconnectFromUpstream).mockImplementationOnce(async (c: UpstreamConnection) => {
        c.status = "disconnected";
        priv.connections.set("slack", replacement);
        priv.idleCallCounts.set("slack", 0);
        priv.sessionActivated.add("slack");
      });

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(disconnectFromUpstream).toHaveBeenCalledWith(stale);
      expect(priv.connections.get("slack")).toBe(replacement);
      expect(priv.idleCallCounts.get("slack")).toBe(0);
      expect(priv.sessionActivated.has("slack")).toBe(true);
    });

    it("does not deactivate servers below threshold", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));
      priv.idleCallCounts.set("gh", 0);
      priv.idleCallCounts.set("slack", 3);

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.connections.has("slack")).toBe(true);
    });

    it("records called namespace in rolling history", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.recentToolCalls.length).toBe(1);
      expect(priv.recentToolCalls[0].namespace).toBe("gh");
      expect(typeof priv.recentToolCalls[0].at).toBe("number");
    });

    it("gives a bursty namespace adaptive patience past the baseline", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));

      const baseline = resolveIdleThreshold();
      const now = Date.now();
      // Seed history with recent slack activity so slack has earned
      // adaptive patience. 5 recent calls → bonus 10 → threshold 20.
      for (let i = 0; i < 5; i++) {
        priv.recentToolCalls.push({ namespace: "slack", at: now - i * 1000 });
      }
      // Push slack one tick away from the STATIC baseline.
      priv.idleCallCounts.set("slack", baseline - 1);

      await priv.trackUsageAndAutoDeactivate("gh");

      // Slack now sits at exactly baseline idle calls, but the
      // adaptive threshold is higher — it should stay connected.
      expect(priv.connections.has("slack")).toBe(true);
      expect(priv.idleCallCounts.get("slack")).toBe(baseline);
    });

    it("still deactivates a bursty namespace once idle exceeds adaptive cap", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));

      const now = Date.now();
      // Give slack some recent activity (earns adaptive patience).
      for (let i = 0; i < 3; i++) {
        priv.recentToolCalls.push({ namespace: "slack", at: now - i * 1000 });
      }
      // Set slack way over the adaptive ceiling (50) so it's definitely toast.
      priv.idleCallCounts.set("slack", 60);

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.connections.has("slack")).toBe(false);
    });

    it("never reaps a pinned namespace, however idle it gets", async () => {
      // The reason the field exists: some servers cost seconds to start (a
      // browser, a language server, a container) and re-spawning one is worth
      // far more than the RAM the reaper is reclaiming. The idle COUNT keeps
      // climbing -- the pin suppresses the unload, not the bookkeeping, so
      // `mcp_connect_health` still reports how idle the server actually is.
      //
      // 60 is past the adaptive CEILING (ADAPTIVE_MAX = 50), so no amount of
      // adaptive patience explains a survivor here; only the pin can.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh" }),
        makeServerConfig({ namespace: "slack", pinned: true }),
      ]);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));
      priv.idleCallCounts.set("slack", 60);

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.connections.has("slack")).toBe(true);
      expect(priv.idleCallCounts.get("slack")).toBe(61);
      expect(disconnectFromUpstream).not.toHaveBeenCalled();
    });

    it("reaps the same namespace once the pin is cleared", async () => {
      // The pin is read from the LIVE config, which is re-read at meta-tool
      // boundaries -- so `yaw-mcp set <ns> pinned=false` takes effect without a
      // client restart, exactly like every other bundles.json edit. Reading the
      // pin off the connection's own launch-time config instead would keep a
      // server pinned for as long as it stayed connected, which is forever.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh" }),
        makeServerConfig({ namespace: "slack", pinned: false }),
      ]);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));
      priv.idleCallCounts.set("slack", 60);

      await priv.trackUsageAndAutoDeactivate("gh");
      expect(priv.connections.has("slack")).toBe(false);
    });
  });

  describe("handleHealth", () => {
    it("returns empty message when no connections", () => {
      const priv = getPrivate(server);
      const result = priv.handleHealth();
      expect(result.content[0].text).toContain("No servers loaded in this session");
    });

    it("shows health stats for active connections", () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.health = { totalCalls: 10, errorCount: 2, totalLatencyMs: 500, ...ZERO_BYTES };
      priv.connections.set("gh", conn);
      priv.idleCallCounts.set("gh", 3);

      const result = priv.handleHealth();
      const text = result.content[0].text;
      expect(text).toContain("gh [connected]");
      expect(text).toContain("calls: 10, errors: 2 (20%)");
      expect(text).toContain("avg latency: 50ms");
      expect(text).toContain("idle: 3/");
    });

    it("shows last error when present", () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh");
      conn.health = {
        totalCalls: 5,
        errorCount: 1,
        totalLatencyMs: 100,
        ...ZERO_BYTES,
        lastErrorMessage: "timeout",
        lastErrorAt: "2026-01-01T00:00:00Z",
      };
      priv.connections.set("gh", conn);

      const result = priv.handleHealth();
      expect(result.content[0].text).toContain("last error: timeout at 2026-01-01T00:00:00Z");
    });

    it("scrubs a credential out of the stored upstream error", async () => {
      // lastErrorMessage is the upstream tool-call error text stored VERBATIM
      // (see the health booking in handleToolCall), so it carries whatever the
      // upstream chose to echo -- and this line goes to the LLM. discover was
      // already safe because formatHealthWarning scrubs; this renderer of the
      // SAME field was not, so the field had two readers and one of them was
      // unprotected. The benign "timeout" fixture above cannot catch that.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.health = {
        totalCalls: 5,
        errorCount: 1,
        totalLatencyMs: 100,
        ...ZERO_BYTES,
        lastErrorMessage: "401 rejected Authorization: Bearer eyJhbGciOiJIUzI1NiJ9dEADbEEF",
        lastErrorAt: "2026-01-01T00:00:00Z",
      };
      priv.connections.set("gh", conn);

      const text = priv.handleHealth().content[0].text;
      expect(text).not.toContain("eyJhbGciOiJIUzI1NiJ9dEADbEEF");
      // Scrubbed, not swallowed -- the reader still learns what went wrong.
      expect(text).toContain("401 rejected");
      expect(text).toContain("<redacted>");
    });

    describe("profile header block", () => {
      it("names both sources when a project profile is layered over a user one", () => {
        const priv = getPrivate(server);
        priv.profile = {
          path: "/proj/.yaw-mcp/config.json",
          userPath: "/h/.yaw-mcp/config.json",
          servers: ["gh", "linear"],
          blocked: ["prod-db"],
        };

        const text = priv.handleHealth().content[0].text;
        expect(text).toContain("Project profile: /proj/.yaw-mcp/config.json");
        expect(text).toContain("User profile:    /h/.yaw-mcp/config.json");
        expect(text).toContain("allow: gh, linear");
        expect(text).toContain("block: prod-db");
      });

      it("falls back to the generic label when only one source loaded", () => {
        // `path` alone cannot say WHICH of the two it came from, so the
        // generic label is the honest one -- claiming "Project profile" for a
        // user-global file would send the operator editing the wrong file.
        const priv = getPrivate(server);
        priv.profile = { path: "/h/.yaw-mcp/config.json" };

        const text = priv.handleHealth().content[0].text;
        expect(text).toContain("Profile: /h/.yaw-mcp/config.json");
        expect(text).not.toContain("Project profile:");
        expect(text).not.toContain("User profile:");
        // Neither list is configured, so neither line is printed.
        expect(text).not.toContain("allow:");
        expect(text).not.toContain("block:");
      });

      it("prints no profile block at all when no profile is loaded", () => {
        const priv = getPrivate(server);
        priv.profile = null;

        const text = priv.handleHealth().content[0].text;
        expect(text).not.toContain("Profile:");
        expect(text).toContain("No servers loaded in this session");
      });

      it("shows the per-tool deny for a blockedTools-only profile", () => {
        // toProfile returns non-null for a config carrying ONLY blockedTools,
        // so health would print a bare Profile header with nothing under it --
        // announcing a policy while displaying none of what it enforces.
        const priv = getPrivate(server);
        priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_repo", "pg_drop_*"] };

        const text = priv.handleHealth().content[0].text;
        expect(text).toContain("Profile: /h/.yaw-mcp/config.json");
        expect(text).toContain("block tools: gh_delete_repo, pg_drop_*");
      });

      it("labels a denied tool [blocked] in a loaded server's tools line", () => {
        const priv = getPrivate(server);
        priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_repo"] };
        priv.connections.set("gh", makeConnection("gh", ["create_issue", "delete_repo"]));

        const text = priv.handleHealth().content[0].text;
        expect(text).toContain("tools: 2 — create_issue, delete_repo [blocked]");
      });
    });

    describe("cross-session reliability block", () => {
      // The block lists only INSTALLED namespaces, so each case installs the
      // ones it seeds learning for.
      const install = (priv: ReturnType<typeof getPrivate>, ...namespaces: string[]) => {
        priv.config = makeConfig(namespaces.map((namespace, i) => makeServerConfig({ id: String(i), namespace })));
      };

      it("surfaces a flaky dormant namespace from persisted learning", () => {
        const priv = getPrivate(server);
        install(priv, "flaky");
        priv.learning.loadSnapshot({
          flaky: { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() - 60_000 },
        });

        const result = priv.handleHealth();
        const text = result.content[0].text;
        expect(text).toContain("Cross-session reliability (dormant, <80% success):");
        expect(text).toContain("flaky — 10 calls, 50% success, last used");
      });

      it("omits a flaky namespace that is no longer installed", () => {
        // Learning persists across restarts and nothing prunes it on load, so
        // a server removed from bundles.json still has a row. Listing it as
        // "dormant" would invite the model to reload something activate
        // cannot find.
        const priv = getPrivate(server);
        install(priv, "kept");
        priv.learning.loadSnapshot({
          kept: { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() },
          removed: { dispatched: 10, succeeded: 1, lastUsedAt: Date.now() },
        });

        const text = priv.handleHealth().content[0].text;
        expect(text).toContain("kept — 10 calls");
        expect(text).not.toContain("removed");
      });

      it("omits a flaky namespace that is disabled or profile-blocked", () => {
        // Still in bundles.json, but activate refuses both, so neither is a
        // dormant server the model may reload. The block reads the same
        // getProfiledActiveServers set discover filters pack history on.
        const priv = getPrivate(server);
        priv.config = makeConfig([
          makeServerConfig({ id: "0", namespace: "kept", args: ["kept"] }),
          makeServerConfig({ id: "1", namespace: "off", args: ["off"], isActive: false }),
          makeServerConfig({ id: "2", namespace: "denied", args: ["denied"] }),
        ]);
        priv.profile = { path: "/p/.yaw-mcp/config.json", blocked: ["denied"] };
        priv.learning.loadSnapshot({
          kept: { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() },
          off: { dispatched: 10, succeeded: 1, lastUsedAt: Date.now() },
          denied: { dispatched: 10, succeeded: 1, lastUsedAt: Date.now() },
        });

        const text = priv.handleHealth().content[0].text;
        expect(text).toContain("kept — 10 calls");
        expect(text).not.toContain("off — ");
        expect(text).not.toContain("denied — ");
      });

      it("skips namespaces currently loaded (in-session block covers them)", () => {
        const priv = getPrivate(server);
        const conn = makeConnection("gh");
        conn.health = { totalCalls: 10, errorCount: 5, totalLatencyMs: 100, ...ZERO_BYTES };
        priv.connections.set("gh", conn);
        install(priv, "gh");
        priv.learning.loadSnapshot({
          gh: { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() },
        });

        const result = priv.handleHealth();
        expect(result.content[0].text).not.toContain("Cross-session reliability");
      });

      it("skips namespaces with fewer than 3 dispatches", () => {
        const priv = getPrivate(server);
        install(priv, "rare");
        priv.learning.loadSnapshot({
          rare: { dispatched: 2, succeeded: 0, lastUsedAt: Date.now() },
        });

        const result = priv.handleHealth();
        expect(result.content[0].text).not.toContain("Cross-session reliability");
      });

      it("skips namespaces at or above 80% success", () => {
        const priv = getPrivate(server);
        install(priv, "solid", "perfect");
        priv.learning.loadSnapshot({
          solid: { dispatched: 10, succeeded: 9, lastUsedAt: Date.now() },
          perfect: { dispatched: 5, succeeded: 5, lastUsedAt: Date.now() },
        });

        const result = priv.handleHealth();
        expect(result.content[0].text).not.toContain("Cross-session reliability");
      });

      it("sorts worst success rate first, then highest dispatched, then alpha", () => {
        const priv = getPrivate(server);
        install(priv, "zeta", "alpha", "worst", "bbb", "aaa");
        priv.learning.loadSnapshot({
          zeta: { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() },
          alpha: { dispatched: 20, succeeded: 10, lastUsedAt: Date.now() },
          worst: { dispatched: 5, succeeded: 1, lastUsedAt: Date.now() },
          // aaa/bbb tie with zeta on BOTH keys (50% of 10), so only the
          // third comparator can order them. Without a pair like this the
          // test's name overclaims: alpha (20) and zeta (10) already differ
          // on dispatched, so the alphabetical tiebreak never runs.
          bbb: { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() },
          aaa: { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() },
        });

        const result = priv.handleHealth();
        const text = result.content[0].text;
        const worstIdx = text.indexOf("worst ");
        const alphaIdx = text.indexOf("alpha ");
        const aaaIdx = text.indexOf("aaa ");
        const bbbIdx = text.indexOf("bbb ");
        const zetaIdx = text.indexOf("zeta ");
        expect(worstIdx).toBeGreaterThan(-1);
        // 20% beats every 50%.
        expect(worstIdx).toBeLessThan(alphaIdx);
        // Same rate, more dispatched.
        expect(alphaIdx).toBeLessThan(aaaIdx);
        // Same rate AND same dispatched -> alphabetical.
        expect(aaaIdx).toBeLessThan(bbbIdx);
        expect(bbbIdx).toBeLessThan(zetaIdx);
      });

      it("caps the list at 5 entries", () => {
        const priv = getPrivate(server);
        const snapshot: Record<string, { dispatched: number; succeeded: number; lastUsedAt: number }> = {};
        for (let i = 0; i < 8; i++) {
          snapshot[`ns${i}`] = { dispatched: 10, succeeded: 5, lastUsedAt: Date.now() };
        }
        install(priv, ...Object.keys(snapshot));
        priv.learning.loadSnapshot(snapshot);

        const result = priv.handleHealth();
        const text = result.content[0].text;
        const matches = text.match(/^ {2}ns\d+ — /gm) ?? [];
        expect(matches).toHaveLength(5);
      });

      it("stays silent when no dormant namespace qualifies", () => {
        const priv = getPrivate(server);
        const result = priv.handleHealth();
        expect(result.content[0].text).not.toContain("Cross-session reliability");
      });
    });
  });

  describe("discover usage hints", () => {
    it("surfaces a success count from the learning store", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      // Three successful dispatches — enough for the hint to show.
      priv.learning.recordOutcome("gh", 1);
      priv.learning.recordOutcome("gh", 1);
      priv.learning.recordOutcome("gh", 1);

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).toContain("usage: used 3x");
    });

    it("surfaces co-usage peers from the pack detector", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" }),
        makeServerConfig({ id: "2", namespace: "linear", name: "Linear" }),
      ]);
      // Two bursts of (gh, linear) — enough for a detected pack.
      const t0 = 1_000_000;
      priv.packDetector.recordCall("gh", "create_issue", t0);
      priv.packDetector.recordCall("linear", "list_issues", t0 + 1000);
      priv.packDetector.recordCall("gh", "create_issue", t0 + 300_000);
      priv.packDetector.recordCall("linear", "list_issues", t0 + 301_000);

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).toContain('often loaded with "linear"');
      expect(result.content[0].text).toContain('often loaded with "gh"');
    });

    it("drops a peer the user has since removed from bundles.json", async () => {
      // Pack history is PERSISTED across restarts, so it still names servers
      // that are no longer installed. Printing one as `often loaded with
      // "gone"` points the model at something activate can no longer load --
      // and "gone" was the only peer here, so gh earns no usage line at all.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" })]);
      const t0 = 1_000_000;
      priv.packDetector.recordCall("gh", "create_issue", t0);
      priv.packDetector.recordCall("gone", "do_thing", t0 + 1000);
      priv.packDetector.recordCall("gh", "create_issue", t0 + 300_000);
      priv.packDetector.recordCall("gone", "do_thing", t0 + 301_000);

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).not.toContain("gone");
      expect(result.content[0].text).not.toContain("usage:");
    });

    it("stays silent when neither signal has evidence", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).not.toContain("usage:");
    });

    it("surfaces a reliability warning for a flaky dormant server", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.learning.loadSnapshot({
        gh: { dispatched: 10, succeeded: 3, lastUsedAt: Date.now() },
      });

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).toContain("reliability: 30% success across 10 past calls");
    });

    it("suppresses the reliability warning for currently-loaded servers", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.learning.loadSnapshot({
        gh: { dispatched: 10, succeeded: 3, lastUsedAt: Date.now() },
      });
      priv.connections.set("gh", makeConnection("gh"));

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).not.toContain("reliability:");
    });
  });

  describe("discover recurring-packs block", () => {
    it("surfaces an actionable pack with a ready-to-run activate call", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" }),
        makeServerConfig({ id: "2", namespace: "linear", name: "Linear" }),
      ]);
      // Two bursts of (gh, linear) → one detected pack.
      const t0 = 1_000_000;
      priv.packDetector.recordCall("gh", "create_issue", t0);
      priv.packDetector.recordCall("linear", "list_issues", t0 + 1000);
      priv.packDetector.recordCall("gh", "create_issue", t0 + 300_000);
      priv.packDetector.recordCall("linear", "list_issues", t0 + 301_000);

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      const text = result.content[0].text;
      expect(text).toContain("Recurring packs");
      expect(text).toContain("seen 2x");
      // Both namespaces appear in a ready-to-run call, in the `servers` shape
      // activate actually reads (a `namespaces=` key resolves to nothing).
      expect(text).toMatch(/mcp_connect_activate\(\{ servers: \[("gh","linear"|"linear","gh")\] \}\)/);
      expect(text).not.toContain("namespaces=");
    });

    it("omits the block when every pack is already fully loaded", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" }),
        makeServerConfig({ id: "2", namespace: "linear", name: "Linear" }),
      ]);
      const t0 = 1_000_000;
      priv.packDetector.recordCall("gh", "create_issue", t0);
      priv.packDetector.recordCall("linear", "list_issues", t0 + 1000);
      priv.packDetector.recordCall("gh", "create_issue", t0 + 300_000);
      priv.packDetector.recordCall("linear", "list_issues", t0 + 301_000);
      // Already connected — no action for the LLM to take.
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("linear", makeConnection("linear"));

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).not.toContain("Recurring packs");
    });

    it("omits the block when any pack namespace isn't installed", async () => {
      const priv = getPrivate(server);
      // `linear` is NOT in the installed set, so the {gh, linear} pack
      // can't be activated as a whole — don't advertise it.
      priv.config = makeConfig([makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" })]);
      const t0 = 1_000_000;
      priv.packDetector.recordCall("gh", "t", t0);
      priv.packDetector.recordCall("linear", "t", t0 + 1000);
      priv.packDetector.recordCall("gh", "t", t0 + 300_000);
      priv.packDetector.recordCall("linear", "t", t0 + 301_000);

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).not.toContain("Recurring packs");
    });

    it("caps the block at 3 and orders by frequency desc, then recency", async () => {
      // Four distinct actionable packs. Frequencies 4 / 3 / 2 / 2 exercise
      // both comparators: {a1,a2} and {b1,b2} separate on frequency, while
      // {c1,c2} and {d1,d2} tie at 2 and can only be ordered by lastSeenAt --
      // and the cap then has to drop the OLDER of the two.
      const priv = getPrivate(server);
      priv.config = makeConfig(
        ["a1", "a2", "b1", "b2", "c1", "c2", "d1", "d2"].map((ns, i) =>
          makeServerConfig({ id: String(i + 1), namespace: ns, name: ns }),
        ),
      );
      // Bursts are 300s apart (> the 120s idle gap) so each is its own burst;
      // the two calls inside a burst are 1s apart (< the gap).
      const t0 = 1_000_000;
      const burst = (pair: [string, string], index: number): void => {
        const at = t0 + index * 300_000;
        priv.packDetector.recordCall(pair[0], "t", at);
        priv.packDetector.recordCall(pair[1], "t", at + 1000);
      };
      for (const i of [0, 1, 2, 3]) burst(["a1", "a2"], i);
      for (const i of [4, 5, 6]) burst(["b1", "b2"], i);
      for (const i of [7, 8]) burst(["c1", "c2"], i);
      for (const i of [9, 10]) burst(["d1", "d2"], i);

      const result = await priv.handleToolCall("mcp_connect_discover", {});
      const text = result.content[0].text;
      const packLines = text.split("\n").filter((l: string) => l.startsWith("  {"));
      expect(packLines).toHaveLength(3);
      expect(packLines[0]).toContain("{a1, a2} — seen 4x");
      expect(packLines[1]).toContain("{b1, b2} — seen 3x");
      // d is the more RECENT of the two 2x packs, so it takes the last slot...
      expect(packLines[2]).toContain("{d1, d2} — seen 2x");
      // ...and c is dropped by the cap.
      expect(text).not.toContain("{c1, c2}");
    });
  });

  describe("concurrent server cap", () => {
    it("refuses a new activation when already at cap", async () => {
      const priv = getPrivate(server);
      priv.serverCap = 2;
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "a" }),
        makeServerConfig({ id: "2", namespace: "b" }),
        makeServerConfig({ id: "3", namespace: "c" }),
      ]);
      priv.connections.set("a", makeConnection("a"));
      priv.connections.set("b", makeConnection("b"));

      const result = await priv.handleActivate(["c"]);
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Cannot load "c"');
      expect(result.content[0].text).toContain("2-server concurrent cap");
      // The blocked server must not have spawned an upstream.
      expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
      expect(priv.connections.has("c")).toBe(false);
    });

    it("cap refusal beside a successful load is informational (isError undefined)", async () => {
      // One namespace loads (filling the last cap slot), the next is
      // cap-refused. The call did useful work, so the cap message stays
      // informational -- only an all-refused call signals isError.
      const priv = getPrivate(server);
      priv.serverCap = 2;
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "a" }),
        makeServerConfig({ id: "2", namespace: "b" }),
        makeServerConfig({ id: "3", namespace: "c" }),
      ]);
      priv.connections.set("a", makeConnection("a"));
      vi.mocked(connectToUpstream).mockResolvedValue(makeConnection("b"));

      const result = await priv.handleActivate(["b", "c"]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('Cannot load "c"');
      expect(priv.connections.has("b")).toBe(true);
      expect(priv.connections.has("c")).toBe(false);
    });

    it("allows reactivating an already-loaded namespace even at cap", async () => {
      const priv = getPrivate(server);
      priv.serverCap = 2;
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "a" }),
        makeServerConfig({ id: "2", namespace: "b" }),
      ]);
      priv.connections.set("a", makeConnection("a"));
      priv.connections.set("b", makeConnection("b"));

      const result = await priv.handleActivate(["a"]);
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('"a" is already loaded');
    });

    it("ignores error-state connections when counting slots", async () => {
      const priv = getPrivate(server);
      priv.serverCap = 2;
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "a" }),
        makeServerConfig({ id: "2", namespace: "b" }),
        makeServerConfig({ id: "3", namespace: "c" }),
      ]);
      priv.connections.set("a", makeConnection("a"));
      // "b" is in error-state — it's not contributing tools, so it must
      // NOT count toward the cap. Otherwise a one-time connection
      // failure permanently burns a slot.
      priv.connections.set("b", makeConnection("b", [], "error"));
      const connC = makeConnection("c", ["t"]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(connC);

      const result = await priv.handleActivate(["c"]);
      expect(result.isError).toBeUndefined();
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
    });

    it("permits unlimited loads when cap is 0", async () => {
      const priv = getPrivate(server);
      priv.serverCap = 0;
      priv.config = makeConfig([makeServerConfig({ id: "99", namespace: "big" })]);
      // Pre-load 20 servers. Cap of 0 should not care.
      for (let i = 0; i < 20; i++) {
        priv.connections.set(`pre${i}`, makeConnection(`pre${i}`));
      }
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("big", ["t"]));

      const result = await priv.handleActivate(["big"]);
      expect(result.isError).toBeUndefined();
    });

    it("two distinct namespaces activating concurrently do not overshoot the cap", async () => {
      // TOCTOU guard: the existing cap tests pre-seed connections
      // synchronously, so they never exercise the pendingActivations
      // reservation. Here "a" is held mid-`await connectToUpstream` (its
      // connect promise stays pending), so its slot only exists as a
      // reservation in pendingActivations — not yet in this.connections.
      // With cap=1, "b" racing the check must see that reservation and be
      // refused. Without the pendingActivations counting in evaluateCapFor
      // (and the synchronous reservation runActivateOne takes before its
      // first await) both would pass the check against the same empty
      // connected set and connect, overshooting the cap.
      const priv = getPrivate(server);
      priv.serverCap = 1;
      priv.config = makeConfig([
        makeServerConfig({ id: "1", namespace: "a" }),
        makeServerConfig({ id: "2", namespace: "b" }),
      ]);

      // Hold "a"'s upstream connect open so its reservation sits in
      // pendingActivations while "b" races the cap check.
      let resolveA: (conn: UpstreamConnection) => void = () => {};
      const aPromise = new Promise<UpstreamConnection>((r) => {
        resolveA = r;
      });
      vi.mocked(connectToUpstream).mockReturnValueOnce(aPromise);

      const pA = priv.activateOne("a");
      // "a" reserved its slot synchronously — before the first await —
      // even though no connection exists in the map yet.
      expect(priv.pendingActivations.has("a")).toBe(true);
      expect(priv.connections.has("a")).toBe(false);

      // "b" races against a full cap (the pending reservation occupies the
      // single slot) and must be refused as capped.
      const rB = await priv.activateOne("b");
      expect(rB.ok).toBe(false);
      expect(rB.capped).toBe(true);
      // "b" never spawned an upstream — only "a"'s connect fired.
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
      expect(priv.connections.has("b")).toBe(false);

      // Let "a" finish; it claims the one and only slot.
      resolveA(makeConnection("a", ["t"]));
      const rA = await pA;
      expect(rA.ok).toBe(true);
      expect(priv.connections.has("a")).toBe(true);

      // Total connected never exceeded the cap of 1.
      const connectedCount = [...priv.connections.values()].filter(
        (c: UpstreamConnection) => c.status === "connected",
      ).length;
      expect(connectedCount).toBe(1);
    });
  });

  describe("handleReadTool", () => {
    it("rejects a missing server arg", async () => {
      const priv = getPrivate(server);
      const result = await priv.handleReadTool("", "create_issue");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("`server` is required");
    });

    it("rejects a missing tool arg", async () => {
      const priv = getPrivate(server);
      const result = await priv.handleReadTool("gh", "");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("`tool` is required");
    });

    it("returns a helpful error when the server is not installed", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([]);
      const result = await priv.handleReadTool("gh", "create_issue");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`"gh" is not in ${BUNDLES_IN_EFFECT}.`);
    });

    it("reads the schema from a loaded server without reconnecting", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.tools[0].description = "Create a new issue.";
      priv.connections.set("gh", conn);

      const result = await priv.handleReadTool("gh", "create_issue");
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("Tool: gh_create_issue");
      expect(result.content[0].text).toContain("Server: GitHub (gh)");
      expect(result.content[0].text).toContain("Create a new issue.");
      // Loaded-server path must NOT trigger a transient connect.
      expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
      expect(vi.mocked(disconnectFromUpstream)).not.toHaveBeenCalled();
    });

    it("accepts the namespaced tool form", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
      const result = await priv.handleReadTool("gh", "gh_create_issue");
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("Tool: gh_create_issue");
    });

    it("reports tool-not-found with available tools as a hint", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.connections.set("gh", makeConnection("gh", ["close_issue", "create_issue"]));

      const result = await priv.handleReadTool("gh", "nope");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('"nope" not found on "gh"');
      expect(result.content[0].text).toContain("close_issue");
      expect(result.content[0].text).toContain("create_issue");
    });

    it("transiently connects when the server is installed but not loaded, then disconnects", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      const transient = makeConnection("gh", ["create_issue"]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(transient);

      const result = await priv.handleReadTool("gh", "create_issue");
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("Tool: gh_create_issue");
      expect(result.content[0].text).toContain("not currently loaded");
      // The transient connection must be torn down and never registered.
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledTimes(1);
      expect(priv.connections.has("gh")).toBe(false);
    });

    it("surfaces a clean error when the transient connect fails", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      vi.mocked(connectToUpstream).mockRejectedValueOnce(new Error("spawn ENOENT npx"));

      const result = await priv.handleReadTool("gh", "create_issue");
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("spawn ENOENT npx");
      expect(priv.connections.has("gh")).toBe(false);
    });
  });

  describe("handleToolCall", () => {
    it("routes meta-tool discover", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([]);
      const result = await priv.handleToolCall("mcp_connect_discover", {});
      expect(result.content[0].text).toContain("No servers installed");
    });

    it("routes meta-tool health", async () => {
      const priv = getPrivate(server);
      const result = await priv.handleToolCall("mcp_connect_health", {});
      expect(result.content[0].text).toContain("No servers loaded in this session");
    });

    it("routes meta-tool activate", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(conn);

      const result = await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
      expect(result.content[0].text).toContain('Loaded "gh"');
    });

    it("routes meta-tool deactivate", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      const result = await priv.handleToolCall("mcp_connect_deactivate", { server: "gh" });
      expect(result.content[0].text).toContain('Unloaded "gh"');
    });

    it("routes meta-tool read_tool", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
      const result = await priv.handleToolCall("mcp_connect_read_tool", { server: "gh", tool: "create_issue" });
      expect(result.content[0].text).toContain("Tool: gh_create_issue");
    });

    it("routes upstream tool calls and tracks health", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "Issue created" }],
      });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("gh_create_issue", { title: "test" });
      expect(result.content[0].text).toBe("Issue created");
      expect(conn.health.totalCalls).toBe(1);
      // NOT `totalLatencyMs >= 0`: the fixture starts at 0 and the counter is
      // only ever added to, so that assertion held whether or not anything was
      // booked. The error side of the same booking is what can actually move.
      expect(conn.health.errorCount).toBe(0);
      expect(conn.health.lastErrorMessage).toBeUndefined();
    });

    it("books nothing against a healthy server when the client cancels the call", async () => {
      // Measured against the pre-fix build: one Esc press on a slow-but-healthy
      // server left mcp_connect_health reporting "calls: 1, errors: 1 (100%)"
      // with the user's own cancel reason stored as the server's last error,
      // and persisted recordOutcome(ns, 0.0) down-ranking it in dispatch and
      // discover for every later session. The call is a non-observation: the
      // user withdrew it while the server was still working normally.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      const controller = new AbortController();
      conn.client.callTool = vi.fn().mockImplementation(async () => {
        controller.abort("user pressed Esc");
        throw Object.assign(new Error("MCP error -32001: user pressed Esc"), { code: -32001 });
      });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      const recordOutcome = vi.spyOn(priv.learning, "recordOutcome");

      const result = await priv.handleToolCall("gh_create_issue", {}, { mcpReq: { signal: controller.signal } });

      expect(result.isError).toBe(true);
      // Health is untouched -- not "booked without the error", which would
      // dilute a genuinely flaky server's rate toward 0 instead of leaving it.
      expect(conn.health.totalCalls).toBe(0);
      expect(conn.health.errorCount).toBe(0);
      expect(conn.health.lastErrorMessage).toBeUndefined();
      // And nothing is written to the cross-session record either.
      expect(recordOutcome).not.toHaveBeenCalled();
    });

    it("still books a genuine -32001 timeout, which looks identical apart from the signal", async () => {
      // The guard keys on the abort, not the error code -- so a real timeout
      // carrying the same -32001 must still count against the server.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.client.callTool = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error("MCP error -32001: Request timed out"), { code: -32001 }));
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall(
        "gh_create_issue",
        {},
        { mcpReq: { signal: new AbortController().signal } },
      );
      expect(result.isError).toBe(true);
      expect(conn.health.totalCalls).toBe(1);
      expect(conn.health.errorCount).toBe(1);
    });

    it("tracks error health on failed tool calls", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.client.callTool = vi.fn().mockRejectedValue(new Error("upstream failed"));
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(conn.health.totalCalls).toBe(1);
      expect(conn.health.errorCount).toBe(1);
      // Pin the TEXT, not just its presence: a booking that stored the wrong
      // error (a generic "call failed", or a previous call's message) still
      // satisfies toBeDefined().
      expect(conn.health.lastErrorMessage).toContain("upstream failed");
    });

    it("attempts auto-reconnect for errored connections", async () => {
      const priv = getPrivate(server);
      const errorConn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", errorConn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const freshConn = makeConnection("gh", ["create_issue"]);
      freshConn.client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "Success after reconnect" }],
      });
      vi.mocked(connectToUpstream).mockResolvedValueOnce(freshConn);

      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(disconnectFromUpstream).toHaveBeenCalledWith(errorConn);
      expect(connectToUpstream).toHaveBeenCalled();
      expect(result.content[0].text).toBe("Success after reconnect");
    });

    it("returns error when auto-reconnect fails", async () => {
      const priv = getPrivate(server);
      const errorConn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", errorConn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      // No real 1 s sleep before the single activation retry.
      priv.activationRetryDelayMs = 0;

      vi.mocked(connectToUpstream)
        .mockRejectedValueOnce(new Error("still down"))
        .mockRejectedValueOnce(new Error("still down"));

      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("auto-reconnect failed");
      expect(result.content[0].text).toContain("still down");
      // The structural brand is what keeps this fault out of the health /
      // learning booking -- pin it on the REAL result, not a typed string.
      expect(isRoutingFaultResult(result)).toBe(true);
    });

    it("the routing faults proxy.ts emits carry their pinned text and the structural brand", async () => {
      // What handleExec (and the direct path) attribute blame with is the
      // STRUCTURAL brand, isRoutingFaultResult -- never the text. The text is
      // still worth pinning as the documented phrasing: these two messages
      // are produced in proxy.ts, so a reword there (out of server.ts's
      // reach) drifts the docs away from the text an operator greps for. The
      // auto-reconnect case is pinned on its real result above.
      const priv = getPrivate(server);

      // 1. Unknown tool. Both the pinned text AND the structural brand (the
      // authoritative booking signal) must hold.
      const unknown = await priv.handleToolCall("nonexistent_tool", {});
      expect(unknown.isError).toBe(true);
      expect(unknown.content[0].text).toContain(ROUTING_FAULT_UNKNOWN_TOOL);
      expect(isRoutingFaultResult(unknown)).toBe(true);

      // 2. Route survives but the connection is gone.
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
      priv.rebuildRoutes();
      priv.connections.delete("gh");
      const gone = await priv.handleToolCall("gh_create_issue", {});
      expect(gone.content[0].text).toContain(ROUTING_FAULT_DISCONNECTED);
      expect(isRoutingFaultResult(gone)).toBe(true);
    });

    it("a routing-fault error on the direct path books no learning outcome or redispatch reply", async () => {
      // Reproduce the reaper/prewarm teardown window: the route snapshot
      // still resolves but the connection is gone, so routeToolCall
      // returns the ROUTING_FAULT_DISCONNECTED text. That is yaw-mcp's
      // own fault -- booking it as a 0.0 outcome (the old behavior) sank
      // a healthy server's reliability for a fault the ROUTING_FAULT_*
      // comment promises is never counted against it.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
      priv.rebuildRoutes();
      priv.connections.delete("gh");
      const markReply = vi.spyOn(priv.redispatch, "markReply");
      const markUse = vi.spyOn(priv.redispatch, "markUse");
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(ROUTING_FAULT_DISCONNECTED);
      expect(priv.learning.get("gh")).toBeUndefined();
      expect(markReply).not.toHaveBeenCalled();
      // Not graded, but still USAGE: markUse keeps a graded-clean record
      // from freezing into a detectMiss "loser" over yaw-mcp's own fault.
      expect(markUse).toHaveBeenCalledWith("gh");
    });

    it("a routing fault on a still-registered connection is a health NON-observation", async () => {
      // The connection is still in the map (status "error") but its config
      // entry is gone, so the reconnect branch is skipped and routeToolCall
      // returns the branded DISCONNECTED fault while connForHealth is
      // non-null. The fault must book NOTHING on health: not an error (the
      // original bug), and not a call either -- a call-without-error is a
      // success-shaped observation that dilutes a flaky server's error
      // rate and drags its latency toward 0ms.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      priv.config = makeConfig([]);
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(ROUTING_FAULT_DISCONNECTED);
      expect(isRoutingFaultResult(result)).toBe(true);
      expect(conn.health.totalCalls).toBe(0);
      expect(conn.health.errorCount).toBe(0);
      expect(conn.health.totalLatencyMs).toBe(0);
      expect(conn.health.lastErrorMessage).toBeUndefined();
    });

    it("tool-gone-after-activation carries the routing-fault brand", async () => {
      // A deferred route for a tool the (already-connected) upstream no
      // longer exposes: activation is a no-op, the rebuild drops the stale
      // route, and the TOOL_GONE fault is emitted. It is yaw-mcp's stale
      // cache, not the upstream's failure -- brand + no booking.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      priv.connections.set("gh", conn);
      priv.toolRoutes = new Map([
        ["gh_renamed_tool", { namespace: "gh", originalName: "renamed_tool", deferred: true }],
      ]);
      const result = await priv.handleToolCall("gh_renamed_tool", {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("no longer available");
      // Only the brand is asserted here: this fault returns BEFORE the
      // direct-path booking block, so "no booking" is vacuous on the direct
      // path. Where the brand is load-bearing for an early-return fault is
      // exec's step attribution -- see the two exec tests below.
      expect(isRoutingFaultResult(result)).toBe(true);
    });

    it("exec step attribution skips a branded early-return fault (tool gone after activation)", async () => {
      // handleExec books its OWN outcome per step after handleToolCall
      // returns, so an early-return fault that never reaches the direct-path
      // booking block IS booked here unless the brand says otherwise. This
      // test fails only if the exec brand check is DROPPED outright -- every
      // branded fault's text also carries a marker phrase, so a revert to
      // the old text sniff ALSO skips booking here and passes. The
      // text-sniff revert is caught by the next test (an upstream error
      // that merely CONTAINS a marker phrase must still book); the two
      // tests are a pair and both must stay.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      priv.connections.set("gh", conn);
      priv.toolRoutes = new Map([
        ["gh_renamed_tool", { namespace: "gh", originalName: "renamed_tool", deferred: true }],
      ]);
      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_renamed_tool", args: {} }],
      });
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.ok).toBe(false);
      expect(parsed.failedStep).toBe("a");
      expect(parsed.error).toContain("no longer available");
      expect(priv.learning.get("gh")).toBeUndefined();
    });

    it("concurrent calls during auto-reconnect share ONE activation (no spurious error, no double spawn)", async () => {
      // The reconnect now routes through activateOne, whose in-flight dedup
      // is the guarantee the old inline connectToUpstream path lacked: two
      // tool calls landing on an error-state upstream used to each spawn a
      // child (or, in production, the second got a spurious "no longer
      // connected" error while yaw-mcp was itself mid-reconnect).
      const priv = getPrivate(server);
      const errorConn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", errorConn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      let release!: (c: ReturnType<typeof makeConnection>) => void;
      const gate = new Promise<ReturnType<typeof makeConnection>>((r) => {
        release = r;
      });
      const fresh = makeConnection("gh", ["create_issue"]);
      fresh.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      vi.mocked(connectToUpstream).mockImplementation(() => gate as never);
      // The disconnect mock mirrors PRODUCTION by default now (see the
      // vi.mock factory at the top of this file): upstream.ts flips the status
      // synchronously before awaiting close, and with the old
      // disconnect-first ordering that flip made every concurrent caller skip
      // the reconnect branch and take a spurious "no longer connected" fault.
      const refresh = vi.spyOn(priv, "refreshRoutesAndNotify");
      const p1 = priv.handleToolCall("gh_create_issue", {});
      const p2 = priv.handleToolCall("gh_create_issue", {});
      // Wait for the STATE, not a stopwatch: both callers have reached the
      // reconnect await exactly once the shared spawn has been issued. Then
      // fire a THIRD caller mid-spawn -- the stale entry must still read
      // status "error" (the disconnect happens after activation), so it joins
      // the shared inflight instead of erroring.
      await until(() => vi.mocked(connectToUpstream).mock.calls.length === 1);
      const p3 = priv.handleToolCall("gh_create_issue", {});
      // One macrotask turn so p3 gets to the same await before the spawn
      // resolves. A zero-delay tick, not a 20ms guess.
      await new Promise((r) => setTimeout(r, 0));
      release(fresh);
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1.isError).toBeFalsy();
      expect(r2.isError).toBeFalsy();
      expect(r3.isError).toBeFalsy();
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
      // The orphaned stale transport was closed (idempotently -- each
      // caller's identity check sees the map already holds the fresh conn).
      expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledWith(errorConn);
      // And the live connection was never closed.
      expect(vi.mocked(disconnectFromUpstream)).not.toHaveBeenCalledWith(fresh);
      // ONE routes rebuild serves all sharers: rebuilding per sharer
      // emitted N x three list_changed notifications for one reconnect.
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("an auto-reconnect that joins a PREWARM inflight still sends its own list_changed", async () => {
      // A prewarm-initiated activation notifies only when the whole sweep
      // ends, so a caller joining it is the notifier, exactly as on the
      // deferred path. The reconnect branch used a bare inflight check and
      // stayed silent here.
      const priv = getPrivate(server);
      const errorConn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", errorConn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      let release!: (c: ReturnType<typeof makeConnection>) => void;
      const gate = new Promise<ReturnType<typeof makeConnection>>((r) => {
        release = r;
      });
      const fresh = makeConnection("gh", ["create_issue"]);
      fresh.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      vi.mocked(connectToUpstream).mockImplementation(() => gate as never);
      const refresh = vi.spyOn(priv, "refreshRoutesAndNotify");
      // Prewarm starts the activation and stalls mid-spawn.
      const prewarmP = priv.activateOne("gh", undefined, /* fromPrewarm */ true);
      expect(priv.prewarmNamespaces.has("gh")).toBe(true);
      const call = priv.handleToolCall("gh_create_issue", {});
      await new Promise((r) => setTimeout(r, 0));
      release(fresh);
      const [result] = await Promise.all([call, prewarmP]);
      expect(result.isError).toBeFalsy();
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("an activate landing in a teardown window (status disconnected) gets no cap self-allowance", async () => {
      // "disconnected" only exists mid-teardown (prewarm teardown, idle
      // reaper, deactivate all flip it and then await the close before
      // deleting the map entry): the slot is being RELEASED, so an
      // activate in that window must queue behind the cap like a fresh
      // activation. Only an "error" entry -- a granted slot whose
      // transport died -- rides the self-allowance (see the reconnect-at-
      // full-cap test).
      const priv = getPrivate(server);
      priv.serverCap = 1;
      priv.connections.set("busy", makeConnection("busy", ["t"])); // holds the only slot
      const tearingDown = makeConnection("gh", ["create_issue"]);
      tearingDown.status = "disconnected" as never;
      priv.connections.set("gh", tearingDown);
      priv.config = makeConfig([makeServerConfig({ namespace: "busy" }), makeServerConfig({ namespace: "gh" })]);
      const result = await priv.activateOne("gh");
      expect(result.ok).toBe(false);
      expect(result.capped).toBe(true);
      expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
    });

    it("auto-reconnect succeeds at a FULL cap (the namespace already owns its slot)", async () => {
      // A dead connection represents a slot that was already granted:
      // refusing the respawn at a full cap would strand a legitimately
      // loaded server in its error state, with a refusal message pointing
      // at mcp_connect_activate -- which would refuse identically.
      const priv = getPrivate(server);
      priv.serverCap = 2;
      priv.connections.set("other", makeConnection("other", ["t"]));
      const errorConn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", errorConn);
      priv.config = makeConfig([makeServerConfig({ namespace: "other" }), makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      const fresh = makeConnection("gh", ["create_issue"]);
      fresh.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      vi.mocked(connectToUpstream).mockResolvedValueOnce(fresh);
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("ok");
    });

    it("auto-reconnect refuses after shutdown has latched (no spawn)", async () => {
      // The old inline path ignored the shuttingDown latch; through
      // activateOne a reconnect during shutdown is refused before any
      // child is spawned into the torn-down bookkeeping.
      const priv = getPrivate(server);
      const errorConn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", errorConn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      priv.shuttingDown = true;
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("auto-reconnect failed");
      expect(isRoutingFaultResult(result)).toBe(true);
      expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
    });

    it("a non-string discover context is ignored instead of throwing", async () => {
      // The low-level Server never validates input against inputSchema, so
      // a misbehaving client can send context: 123. It must degrade to an
      // unranked discover, not a TypeError inside the BM25 tokenizer
      // surfacing as a raw JSON-RPC internal error.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      const result = await priv.handleToolCall("mcp_connect_discover", { context: 123 });
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("gh");
    });

    it("tool-gone-after-RECONNECT carries the routing-fault brand", async () => {
      // The fifth emitter: auto-reconnect SUCCEEDS but the fresh upstream
      // no longer exposes the requested tool ("no longer available after
      // reconnecting"). Removing brandRoutingFault from that emitter left
      // the whole suite green -- this pins it on the real result.
      const priv = getPrivate(server);
      const errorConn = makeConnection("gh", ["create_issue"], "error");
      priv.connections.set("gh", errorConn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["other_tool"]));
      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("after reconnecting");
      expect(isRoutingFaultResult(result)).toBe(true);
      expect(priv.learning.get("gh")).toBeUndefined();
    });

    // handleToolCall's exec-step return used to spread the result
    // ({ ...result, stepContent }) to attach the pre-prune snapshot. A spread
    // copies only own ENUMERABLE string/symbol keys, and the brands are
    // defined enumerable:false, so a branded step reached handleExec bare and
    // recordOutcome(ns, 0) blamed a healthy server for yaw-mcp's own fault or
    // the user's cancel.
    for (const [label, brand] of [
      ["routing fault", brandRoutingFault],
      ["client cancel", brandCancelled],
    ] as const) {
      it(`exec step keeps the ${label} brand through the stepContent attach (no learning booked)`, async () => {
        const priv = getPrivate(server);
        priv.connections.set("gh", makeConnection("gh", ["get_resource"]));
        priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
        priv.rebuildRoutes();
        vi.mocked(routeToolCall).mockImplementationOnce(async () =>
          brand({ content: [{ type: "text", text: "Error: withdrawn" }], isError: true }),
        );
        const recordOutcome = vi.spyOn(priv.learning, "recordOutcome");
        const result = await priv.handleToolCall("mcp_connect_exec", {
          steps: [{ id: "a", tool: "gh_get_resource", args: {} }],
        });
        expect(result.isError).toBe(true);
        expect(vi.mocked(routeToolCall)).toHaveBeenCalled();
        expect(recordOutcome).not.toHaveBeenCalledWith("gh", expect.anything());
        expect(priv.learning.get("gh")).toBeUndefined();
      });
    }

    it("a client-cancelled call does not grade the redispatch record", async () => {
      // A cancel is a non-observation for health, bytes and learning, and it
      // has to be one for the redispatch tracker too. It used to go through
      // markReply(ns, false): on a fresh record that set `replied` without
      // `cleanReply`, so the clean retry right after could only set
      // furtherUse and the dispatch never read as answered cleanly.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["get_resource"]);
      conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      priv.redispatch.push("gh", ["resource"], Date.now());
      const record = priv.redispatch.ring[priv.redispatch.ring.length - 1];
      vi.mocked(routeToolCall).mockImplementationOnce(async () =>
        brandCancelled({ content: [{ type: "text", text: "Error: withdrawn" }], isError: true }),
      );

      const cancelled = await priv.handleToolCall("gh_get_resource", {});
      expect(cancelled.isError).toBe(true);
      expect(record.replied).toBe(false);

      const retry = await priv.handleToolCall("gh_get_resource", {});
      expect(retry.isError).toBeFalsy();
      expect(record.replied).toBe(true);
      expect(record.cleanReply).toBe(true);
      expect(record.furtherUse).toBe(false);
    });

    it("exec step attribution still books an upstream error that merely CONTAINS a marker phrase", async () => {
      // The exec counterpart of the direct-path brand test: a genuine
      // upstream error whose text includes "no longer available" carries no
      // brand, so the step is the server's own failure and books 0.0.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["get_resource"]);
      conn.client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "This resource is no longer available (deleted by owner)." }],
        isError: true,
      });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_get_resource", args: {} }],
      });
      expect(result.isError).toBe(true);
      expect(priv.learning.get("gh")).toMatchObject({ dispatched: 1, succeeded: 0 });
    });

    it("an upstream error that merely CONTAINS a marker phrase is still booked (brand, not text)", async () => {
      // The routing-fault guard is structural: only results yaw-mcp's own
      // routing layer constructed carry the brand. A genuine upstream
      // error whose text happens to include "no longer available" must
      // still count against the upstream's health and learning -- a text
      // sniff here would let real failures accumulate invisibly.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["get_resource"]);
      conn.client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "This resource is no longer available (deleted by owner)." }],
        isError: true,
      });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      const markReply = vi.spyOn(priv.redispatch, "markReply");
      const result = await priv.handleToolCall("gh_get_resource", {});
      expect(result.isError).toBe(true);
      expect(isRoutingFaultResult(result)).toBe(false);
      expect(priv.learning.get("gh")).toMatchObject({ dispatched: 1, succeeded: 0 });
      expect(conn.health.errorCount).toBe(1);
      expect(markReply).toHaveBeenCalledWith("gh", false);
    });

    it("exec steps mark redispatch replies on the dispatched namespace", async () => {
      // markReply must run OUTSIDE the deferLearning guard: exec steps are
      // real usage even though their learning credit is attributed per
      // step by handleExec. When they were skipped, a direct-call-then-
      // exec sequence left the namespace's dispatch record frozen as
      // cleanReply-without-furtherUse, and detectMiss flagged the server
      // as an abandoned "loser" on the next similar dispatch.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "created #1" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();
      const markReply = vi.spyOn(priv.redispatch, "markReply");
      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_create_issue", args: {} }],
      });
      expect(result.isError).toBeFalsy();
      expect(markReply).toHaveBeenCalledWith("gh", true);
    });

    it("auto-activates a deferred upstream on first tools/call and re-dispatches", async () => {
      // v0.13: the LLM sees gh_create_issue in tools/list because we
      // advertised it from toolCache before activation. When the LLM
      // calls it, we activate gh, rebuild routes, notify list_changed,
      // then re-dispatch through the fresh (non-deferred) route.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.toolCache.set("gh", [{ name: "create_issue", description: "cached" }]);
      priv.rebuildRoutes();
      // Pre-call sanity: the route is a deferred placeholder.
      expect(priv.toolRoutes.get("gh_create_issue")?.deferred).toBe(true);

      const freshConn = makeConnection("gh", ["create_issue"]);
      freshConn.client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "issue created post-activation" }],
      });
      vi.mocked(connectToUpstream).mockResolvedValueOnce(freshConn);

      const result = await priv.handleToolCall("gh_create_issue", { title: "hi" });
      expect(connectToUpstream).toHaveBeenCalled();
      expect(result.content[0].text).toBe("issue created post-activation");
      // Post-activation the route is live (no deferred flag).
      expect(priv.toolRoutes.get("gh_create_issue")?.deferred).toBeUndefined();
    });

    it("surfaces activation failure when a deferred tool can't connect", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.toolCache.set("gh", [{ name: "create_issue" }]);
      priv.rebuildRoutes();
      // No real 1 s sleep before the single activation retry.
      priv.activationRetryDelayMs = 0;

      vi.mocked(connectToUpstream)
        .mockRejectedValueOnce(new Error("spawn failed"))
        .mockRejectedValueOnce(new Error("spawn failed"));

      const result = await priv.handleToolCall("gh_create_issue", {});
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("could not be loaded");
      // Activation is never a learning signal: the deferred-load failure
      // must carry the routing-fault brand so exec's step attribution and
      // the direct-path booking both skip it.
      expect(isRoutingFaultResult(result)).toBe(true);
    });

    it("records successful proxied calls into the pack detector", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      await priv.handleToolCall("gh_create_issue", {});
      const history = priv.packDetector.getHistory();
      expect(history.length).toBe(1);
      expect(history[0].namespace).toBe("gh");
      expect(history[0].toolName).toBe("create_issue");
    });

    it("does not record errored proxied calls into the pack detector", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.client.callTool = vi.fn().mockRejectedValue(new Error("upstream failed"));
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      await priv.handleToolCall("gh_create_issue", {});
      expect(priv.packDetector.getHistory().length).toBe(0);
    });

    it("does not record meta-tool calls into the pack detector", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([]);
      await priv.handleToolCall("mcp_connect_discover", {});
      await priv.handleToolCall("mcp_connect_health", {});
      expect(priv.packDetector.getHistory().length).toBe(0);
    });

    it("records each successful proxied tool call as dispatched + succeeded in learning", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      await priv.handleToolCall("gh_create_issue", {});
      await priv.handleToolCall("gh_create_issue", {});
      const usage = priv.learning.get("gh");
      expect(usage?.dispatched).toBe(2);
      expect(usage?.succeeded).toBe(2);
    });

    it("counts upstream isError responses toward dispatched but NOT succeeded", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue"]);
      // Upstream returns a structured error response (not a transport
      // throw) — isError: true is the upstream's own assessment.
      conn.client.callTool = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: "validation failed" }],
        isError: true,
      });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      await priv.handleToolCall("gh_create_issue", {});
      const usage = priv.learning.get("gh");
      expect(usage?.dispatched).toBe(1);
      expect(usage?.succeeded).toBe(0);
    });

    it("does not record activation alone as a learning signal", async () => {
      // handleDispatch activates a winner; previously that incremented
      // both dispatched and succeeded, masking flaky tool-call paths.
      // Tool-call success is now the only learning input.
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      const conn = makeConnection("gh", ["create_issue"]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(conn);

      const result = await priv.handleDispatch("github issue", 1);
      // Prove the activation HAPPENED first: "learning.get is undefined" is
      // also the untouched initial state, so without these the test would
      // pass on a dispatch that ranked nothing and activated nothing.
      expect(result.isError).toBeUndefined();
      expect(connectToUpstream).toHaveBeenCalledTimes(1);
      expect(priv.connections.get("gh")).toBe(conn);
      expect(priv.learning.get("gh")).toBeUndefined();
    });

    it("dispatch records loaded namespaces in sessionActivated so gateway mode advertises them", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

      expect(priv.sessionActivated.has("gh")).toBe(false);
      await priv.handleDispatch("github issue", 1);
      // Without this, the tools/list_changed dispatch fires changes nothing
      // under the default gateway exposure: the loaded tools stay
      // unadvertised, and the response's "tools are now callable" promise
      // is false for any client that can only invoke advertised tools.
      expect(priv.sessionActivated.has("gh")).toBe(true);
    });

    it("dispatch does NOT record a namespace whose activation failed", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      // Persistent rejection: runActivateOne retries once, and a ...Once mock
      // would hand the retry whatever the module mock resolves to (undefined,
      // now that the file-level beforeEach resets implementations between
      // tests) rather than a second failure.
      vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn ENOENT"));

      await withoutRetryBackoff(() => priv.handleDispatch("github issue", 1));
      // Success-only, mirroring handleActivate.
      expect(priv.sessionActivated.has("gh")).toBe(false);
    });

    it("discover auto-warm records the warmed namespace in sessionActivated", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      // Rank decisively so the auto-warm gate fires without depending on
      // BM25 scoring internals.
      vi.spyOn(priv, "rankIntentCandidates").mockResolvedValue([{ namespace: "gh", score: 5 }]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

      await priv.handleDiscoverWithAutoWarm("github issue");
      // Auto-warm exists so a one-shot discover(context) is enough to
      // start calling tools -- which requires the warmed namespace to be
      // advertised under the default gateway exposure.
      expect(priv.sessionActivated.has("gh")).toBe(true);
    });

    it("discover auto-warm credits the warmed namespace in its own observation tick", async () => {
      // The tick runs AFTER the handler and ages every connected namespace
      // it is not told about. runActivateOne's reset to zero happened
      // inside the handler, so without the credit the server discover just
      // decided was the relevant one came out of its own discover one tick
      // idle -- while the comment at the call site claimed otherwise.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "slack", name: "Slack" }),
      ]);
      priv.connections.set("slack", makeConnection("slack", ["post"]));
      priv.idleCallCounts.set("slack", 0);
      vi.spyOn(priv, "rankIntentCandidates").mockResolvedValue([{ namespace: "gh", score: 5 }]);
      vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

      await priv.handleToolCall("mcp_connect_discover", { context: "github issue" });
      expect(priv.connections.has("gh")).toBe(true);
      expect(priv.idleCallCounts.get("gh")).toBe(0);
      // A bystander still ages: the credit is for the pick, not a skipped tick.
      expect(priv.idleCallCounts.get("slack")).toBe(1);
    });

    it("discover auto-warm credits an ALREADY-connected winner the same way", async () => {
      // The shortcut branch spawns nothing and so resets nothing; it used to
      // age the very server it was about to call "Auto-loaded".
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
      priv.idleCallCounts.set("gh", 3);
      vi.spyOn(priv, "rankIntentCandidates").mockResolvedValue([{ namespace: "gh", score: 5 }]);

      await priv.handleToolCall("mcp_connect_discover", { context: "github issue" });
      expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
      expect(priv.idleCallCounts.get("gh")).toBe(0);
    });

    it("routes meta-tool suggest and returns friendly message with no patterns", async () => {
      const priv = getPrivate(server);
      const result = await priv.handleToolCall("mcp_connect_suggest", {});
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("No recurring multi-server patterns yet");
    });

    it("routes meta-tool suggest and lists detected packs ranked by frequency", async () => {
      const priv = getPrivate(server);
      // suggest lists only packs activate can satisfy, so both are installed.
      priv.config = makeConfig([
        makeServerConfig({ id: "0", namespace: "gh" }),
        makeServerConfig({ id: "1", namespace: "linear" }),
      ]);
      const t0 = 1_000_000;
      // Seed two bursts that each contain {gh, linear}
      priv.packDetector.recordCall("gh", "a", t0);
      priv.packDetector.recordCall("linear", "b", t0 + 1_000);
      priv.packDetector.recordCall("gh", "c", t0 + 5 * 60_000);
      priv.packDetector.recordCall("linear", "d", t0 + 5 * 60_000 + 1_000);

      const result = await priv.handleToolCall("mcp_connect_suggest", {});
      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain("Detected 1 recurring server pack");
      expect(text).toContain("gh");
      expect(text).toContain("linear");
      expect(text).toContain("seen 2 times");
      // Must nudge toward `activate` and embed each pack's concrete
      // namespaces, in the `servers` shape activate reads, so the caller can
      // run it verbatim. `dispatch` picks servers by intent; for a known
      // namespace set it is the indirect call, so it must not appear here.
      expect(text).toContain("mcp_connect_activate");
      expect(text).not.toContain("mcp_connect_dispatch");
      expect(text).toMatch(/mcp_connect_activate\(\{ servers: \[("gh","linear"|"linear","gh")\] \}\)/);
      expect(text).not.toContain("namespaces=");
      // The seed timestamps are in 1970 and pack history is cross-session, so
      // the age is a compact unit, never a raw seconds count.
      expect(text).toMatch(/\(last \d+d ago\)/);
      expect(text).not.toMatch(/\d{4,}s ago/);
    });

    it("suggest drops a pack that names a server activate cannot load", async () => {
      // Pack history persists across restarts, so a pack can outlive one of
      // its servers. A ready-to-run call naming "gone" would be refused.
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ id: "0", namespace: "gh" }),
        makeServerConfig({ id: "1", namespace: "linear" }),
        makeServerConfig({ id: "2", namespace: "off", isActive: false }),
      ]);
      const t0 = 1_000_000;
      for (const [i, peer] of ["linear", "gone", "off"].entries()) {
        for (const rep of [0, 1]) {
          const at = t0 + i * 60 * 60_000 + rep * 5 * 60_000;
          priv.packDetector.recordCall("gh", "a", at);
          priv.packDetector.recordCall(peer, "b", at + 1_000);
        }
      }

      const text = (await priv.handleToolCall("mcp_connect_suggest", {})).content[0].text;
      expect(text).toContain("Detected 1 recurring server pack");
      expect(text).toMatch(/servers: \[("gh","linear"|"linear","gh")\]/);
      expect(text).not.toContain("gone");
      expect(text).not.toContain('"off"');
    });

    it("suggest says so when every pack names a server activate cannot load", async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ id: "0", namespace: "gh" })]);
      const t0 = 1_000_000;
      priv.packDetector.recordCall("gh", "a", t0);
      priv.packDetector.recordCall("gone", "b", t0 + 1_000);
      priv.packDetector.recordCall("gh", "c", t0 + 5 * 60_000);
      priv.packDetector.recordCall("gone", "d", t0 + 5 * 60_000 + 1_000);

      const text = (await priv.handleToolCall("mcp_connect_suggest", {})).content[0].text;
      expect(text).toContain("No recurring multi-server patterns among the servers you can activate now");
      expect(text).not.toContain("mcp_connect_activate");
    });

    it("routes meta-tool bundles and separates ready vs partial against installed servers", async () => {
      const priv = getPrivate(server);
      // Install github + linear + slack. pr-review (github+linear) must
      // surface as ready; devops-incident (github+pagerduty+slack) must
      // surface as partial with pagerduty missing.
      priv.config = makeConfig([
        makeServerConfig({ namespace: "github" }),
        makeServerConfig({ namespace: "linear" }),
        makeServerConfig({ namespace: "slack" }),
      ]);
      const result = await priv.handleToolCall("mcp_connect_bundles", { action: "match" });
      expect(result.isError).toBeUndefined();
      const text = result.content[0].text;
      expect(text).toContain("Bundles ready to activate now:");
      expect(text).toContain("pr-review");
      expect(text).toContain('activate: mcp_connect_activate({ servers: ["github","linear"] })');
      expect(text).toContain("Bundles partially installed:");
      expect(text).toContain("devops-incident");
      expect(text).toContain("missing: pagerduty");
      expect(text).toContain("yaw-mcp add ");
    });

    it("routes meta-tool exec through a two-step pipeline with $ref binding", async () => {
      // Exec threads the first tool's parsed output into the second
      // tool's args via {"$ref": "first"}. After fix #2 the step binding
      // holds the PARSED payload, not the raw MCP wrapper -- so a single-
      // text-item response whose text is a plain string binds as that
      // string directly, not as {content:[{type,text}]}.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["list_prs", "get_pr"]);
      const callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: "42" }] })
        .mockResolvedValueOnce({ content: [{ type: "text", text: "PR #42 body" }] });
      conn.client.callTool = callTool;
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [
          { id: "first", tool: "gh_list_prs", args: {} },
          {
            id: "second",
            tool: "gh_get_pr",
            // After parseStepPayload: "first" is the string "42", not the
            // MCP wrapper. Ref directly to the step id.
            args: { number: { $ref: "first" } },
          },
        ],
        return: "second",
      });
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.ok).toBe(true);
      // "second" step output: single text item -> parsed as string.
      expect(parsed.result).toBe("PR #42 body");
      // Small intermediates ride along even with an explicit `return`: the
      // values a caller cannot reconstruct after a side effect are small, and
      // losing them to save a few hundred bytes is a bad trade. `stepKeys` is
      // added either way. See the large-payload case below for the other half.
      expect(Object.keys(parsed).sort()).toEqual(["ok", "result", "stepKeys", "steps"]);
      expect(parsed.stepKeys.slice().sort()).toEqual(["first", "second"]);
      expect(parsed.steps.first).toBe(42);
      // The returned step is NOT echoed in `steps`: it already rides in
      // `result`, and a second copy is the duplication `return` exists to
      // avoid. `stepKeys` above still names it.
      expect(parsed.steps).toEqual({ first: 42 });
      expect(result.content[0].text.match(/PR #42 body/g)).toHaveLength(1);
      // The second upstream call must have received the resolved value,
      // not the raw $ref marker -- otherwise the resolver never fired.
      // "42" parses as the number 42 via JSON.parse, so number (not string).
      // Params only -- routeToolCall's result-schema and request-options slots
      // are proxy.test.ts's contract, not this pipeline test's.
      expect(callTool.mock.calls[1][0]).toEqual({
        name: "get_pr",
        arguments: { number: 42 },
      });
    });

    it("keeps every output when no `return` selects one", async () => {
      // The other half of the contract. Without an explicit `return` the
      // caller has not said which value it wants, `result` is just the last
      // step's, and the intermediates are the only view of what the pipeline
      // computed -- so they stay. Trimming here would remove data on behalf
      // of a caller who never asked for anything narrower.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["list_prs", "get_pr"]);
      conn.client.callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: "42" }] })
        .mockResolvedValueOnce({ content: [{ type: "text", text: "PR #42 body" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [
          { id: "first", tool: "gh_list_prs", args: {} },
          { id: "second", tool: "gh_get_pr", args: {} },
        ],
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.ok).toBe(true);
      expect(parsed.result).toBe("PR #42 body");
      expect(Object.keys(parsed).sort()).toEqual(["ok", "result", "steps"]);
      // `first` is the NUMBER 42: parseStepPayload JSON-parses a single text
      // block, so "42" lands as a number, exactly as the $ref test above
      // notes. Asserting the string here was my error, not the code's.
      expect(parsed.steps).toEqual({ first: 42, second: "PR #42 body" });
      expect(parsed.stepKeys).toBeUndefined();
    });

    it("shrinks the payload when `return` names a step, rather than echoing what it skipped", async () => {
      // The point of the change, stated as a measurement rather than a shape:
      // the documented example is `a = list(); b = get(a[0]); return b`, and
      // the reason to write `return b` is to not be handed `a` again. Here
      // the skipped step is a large list, so an echo is unmistakable.
      const priv = getPrivate(server);
      const bigList = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ number: i, title: `pr ${i}` })));
      const conn = makeConnection("gh", ["list_prs", "get_pr"]);
      conn.client.callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: bigList }] })
        .mockResolvedValueOnce({ content: [{ type: "text", text: "PR #0 body" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const steps = [
        { id: "a", tool: "gh_list_prs", args: {} },
        { id: "b", tool: "gh_get_pr", args: { number: { $ref: "a.0.number" } } },
      ];
      const selected = await priv.handleToolCall("mcp_connect_exec", { steps, return: "b" });
      const text = selected.content[0].text;

      expect(JSON.parse(text).result).toBe("PR #0 body");
      // Over the echo budget, so the list the caller did not select is dropped,
      // along with a second copy of the value it did.
      expect(text).not.toContain("pr 199");
      expect(text.match(/PR #0 body/g)).toHaveLength(1);
      expect(JSON.parse(text).steps).toBeUndefined();
      // stepKeys must SURVIVE the drop -- it is the caller's only remaining
      // record of which steps ran, including the side-effecting one it would
      // have to name in a follow-up `return`. Asserting only that `steps` is
      // gone would stay green if a refactor emitted a bare {ok, result}.
      expect(JSON.parse(text).stepKeys).toEqual(["a", "b"]);
      // And it is dramatically smaller than the un-selected form would be.
      expect(text.length).toBeLessThan(bigList.length / 10);
    });

    it("binds $ref targets from the body as the upstream sent it, not from the pruned echo", async () => {
      // The pruner drops an empty array as dead weight -- right for the
      // reader, wrong for the next step: `a.labels` on the pruned body is a
      // missing key, and the ref fails with "cannot read labels of
      // undefined" for a value the server actually returned. Refs read the
      // raw body; the pruned one is what the reply echoes.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["get_issue", "set_labels"]);
      const callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: '{"id":42,"labels":[]}' }] })
        .mockResolvedValueOnce({ content: [{ type: "text", text: "ok" }] });
      conn.client.callTool = callTool;
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [
          { id: "a", tool: "gh_get_issue", args: {} },
          { id: "b", tool: "gh_set_labels", args: { labels: { $ref: "a.labels" } } },
        ],
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.ok).toBe(true);
      // The consumer received the real value.
      expect(callTool.mock.calls[1][0]).toEqual({ name: "set_labels", arguments: { labels: [] } });
      // The echo is still the pruned body: the empty array is not replayed.
      expect(parsed.steps.a).toEqual({ id: 42 });
    });

    it("keeps a small side-effect result even when `return` names a later step", async () => {
      // The case that makes the budget necessary rather than merely nice. exec
      // declares idempotentHint:false, and this file's own preflight test says
      // re-running a pipeline whose step 0 files an issue "files a second
      // one". So on `a = create_issue(); b = comment(a.number); return b`,
      // dropping `a` destroys the new issue's number with no safe way to get
      // it back -- and "re-run with a different return" is the one recovery
      // the rest of the file treats as a hazard. Small payload, so it stays.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["create_issue", "comment"]);
      conn.client.callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: '{"number":4242,"url":"https://x.test/i/4242"}' }] })
        .mockResolvedValueOnce({ content: [{ type: "text", text: "commented" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [
          { id: "a", tool: "gh_create_issue", args: {} },
          { id: "b", tool: "gh_comment", args: { n: { $ref: "a.number" } } },
        ],
        return: "b",
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.result).toBe("commented");
      // The irreplaceable part of the side effect survives.
      expect(parsed.steps.a).toEqual({ number: 4242, url: "https://x.test/i/4242" });
    });

    it("does not let a large RETURNED value evict a small binding the caller cannot rebuild", async () => {
      // The budget is measured over what would be DROPPED, not over every
      // binding. Counting the returned value buys nothing -- it rides in
      // `result` either way -- and counting it broke the exact case the budget
      // exists for: create_issue (tiny, irreplaceable) then a large fetch that
      // uses it, returning the large one. Measured on the old predicate: 5,067
      // bytes weighed in order to discard 51 bytes of issue number, while the
      // 5,000-byte value was transmitted regardless.
      const priv = getPrivate(server);
      const big = JSON.stringify({ body: "x".repeat(5000) });
      const conn = makeConnection("gh", ["create_issue", "fetch_big"]);
      conn.client.callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: '{"number":4242}' }] })
        .mockResolvedValueOnce({ content: [{ type: "text", text: big }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [
          { id: "a", tool: "gh_create_issue", args: {} },
          { id: "b", tool: "gh_fetch_big", args: { n: { $ref: "a.number" } } },
        ],
        return: "b",
      });
      const parsed = JSON.parse(result.content[0].text);
      // The big value the caller asked for is delivered...
      expect(parsed.result).toEqual({ body: "x".repeat(5000) });
      // ...and the tiny one it cannot get back a second time is still here,
      // because dropping it would have saved 51 bytes on a 5 KB response.
      expect(parsed.steps.a).toEqual({ number: 4242 });
      // The 5 KB value is sent ONCE, in `result`, not again as `steps.b`.
      expect(parsed.steps.b).toBeUndefined();
      expect(result.content[0].text.length).toBeLessThan(big.length * 2);
    });

    it("fails the whole pipeline and surfaces partial outputs when a step errors", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["list_prs", "get_pr"]);
      conn.client.callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: "ok step 1" }] })
        .mockRejectedValueOnce(new Error("upstream boom"));
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [
          { id: "first", tool: "gh_list_prs", args: {} },
          { id: "second", tool: "gh_get_pr", args: {} },
        ],
      });
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.ok).toBe(false);
      expect(parsed.failedStep).toBe("second");
      expect(parsed.error).toContain("upstream boom");
      // The first step ran and its output survives in `partial` so the
      // caller knows how far the pipeline got before the failure.
      // After fix #2 the binding holds the parsed payload (string), not
      // the MCP wrapper.
      expect(parsed.partial.first).toBe("ok step 1");
      expect(parsed.partial.second).toBeUndefined();
    });

    it("enforces the MAX_EXEC_STEPS cap", async () => {
      const priv = getPrivate(server);
      // 17 steps — one over the cap of 16. Must reject before any call.
      const steps = Array.from({ length: 17 }, (_, i) => ({
        id: `s${i}`,
        tool: "gh_list_prs",
        args: {},
      }));
      const result = await priv.handleToolCall("mcp_connect_exec", { steps });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("too many steps");
    });

    it("fix#1: return can point to a positional-index key for unnamed steps", async () => {
      // validateExecRequest was only tracking explicit ids in seenIds, so
      // `return: "0"` for a step without an `id` always failed with
      // "unknown step id". The fix adds String(i) to allBindingKeys for
      // unnamed steps.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["list_prs"]);
      conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "result" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      // No `id` on the step; `return: "0"` uses the positional key.
      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ tool: "gh_list_prs", args: {} }],
        return: "0",
      });
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.ok).toBe(true);
    });

    it("fix#2: parseStepPayload -- JSON text binds as parsed value", async () => {
      // When the upstream returns a single text item whose text is valid
      // JSON, the binding should hold the parsed object, not the wrapper.
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["list_prs", "get_pr"]);
      conn.client.callTool = vi
        .fn()
        .mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify([{ number: 7 }]) }] })
        .mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify({ title: "bug fix" }) }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [
          { id: "list", tool: "gh_list_prs", args: {} },
          { id: "get", tool: "gh_get_pr", args: { number: { $ref: "list[0].number" } } },
        ],
        return: "get",
      });
      expect(result.isError).toBeUndefined();
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.ok).toBe(true);
      // The parsed object from the second call.
      expect(parsed.result).toEqual({ title: "bug fix" });
      // The upstream received the resolved number from the first step. Params
      // only, for the reason the sibling $ref test above gives.
      expect(vi.mocked(conn.client.callTool).mock.calls[1][0]).toEqual({
        name: "get_pr",
        arguments: { number: 7 },
      });
    });

    it("fix#2: parseStepPayload -- non-JSON text binds as string", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["list_prs"]);
      conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "plain text" }] });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_list_prs", args: {} }],
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.steps.a).toBe("plain text");
    });

    it("fix#2: parseStepPayload -- multi-content result binds as content array", async () => {
      const priv = getPrivate(server);
      const conn = makeConnection("gh", ["list_prs"]);
      conn.client.callTool = vi.fn().mockResolvedValue({
        content: [
          { type: "text", text: "line1" },
          { type: "text", text: "line2" },
        ],
      });
      priv.connections.set("gh", conn);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      priv.rebuildRoutes();

      const result = await priv.handleToolCall("mcp_connect_exec", {
        steps: [{ id: "a", tool: "gh_list_prs", args: {} }],
      });
      const parsed = JSON.parse(result.content[0].text);
      expect(Array.isArray(parsed.steps.a)).toBe(true);
      expect(parsed.steps.a).toHaveLength(2);
    });
  });

  describe("shutdown", () => {
    it("disconnects all upstream connections", async () => {
      const priv = getPrivate(server);
      priv.connections.set("gh", makeConnection("gh"));
      priv.connections.set("slack", makeConnection("slack"));

      await server.shutdown();
      expect(disconnectFromUpstream).toHaveBeenCalledTimes(2);
      expect(priv.connections.size).toBe(0);
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Concurrency and atomicity regression tests. These cover the races
// exposed by the review:
//   1. activateOne — two concurrent callers for the same namespace must
//      share one spawn, not race to double-spawn.
//   2. handleToolCall — the routes map captured at method entry must be
//      used for the actual call, even if rebuildRoutes fires during
//      the auto-reconnect awaits.
// ─────────────────────────────────────────────────────────────────────────
describe("activateOne dedup", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("dedupes two concurrent activations of the same namespace to one spawn", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);

    // Hold the connectToUpstream promise open so both activateOne
    // callers can enqueue before the first resolves.
    let resolveConnect: (conn: UpstreamConnection) => void = () => {};
    const connectPromise = new Promise<UpstreamConnection>((r) => {
      resolveConnect = r;
    });
    vi.mocked(connectToUpstream).mockReturnValueOnce(connectPromise);

    const p1 = priv.activateOne("gh");
    const p2 = priv.activateOne("gh");

    // Both should be awaiting the same in-flight promise at this point.
    expect(priv.activationInflight.has("gh")).toBe(true);

    resolveConnect(makeConnection("gh", ["create_issue"]));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    // Critical: only ONE spawn happened despite two parallel activations.
    expect(connectToUpstream).toHaveBeenCalledTimes(1);
    // Map entry cleared after settle.
    expect(priv.activationInflight.has("gh")).toBe(false);
  });

  it("clears the inflight entry after failure so a later call can retry", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);

    vi.mocked(connectToUpstream).mockRejectedValue(new Error("down"));

    const r1 = await withoutRetryBackoff(() => priv.activateOne("gh"));
    expect(r1.ok).toBe(false);
    expect(priv.activationInflight.has("gh")).toBe(false);

    // Second call should retry, not return the failed promise from #1.
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["x"]));
    const r2 = await priv.activateOne("gh");
    expect(r2.ok).toBe(true);
  });
});

describe("exec step-level split-blame attribution", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("splits blame when a $ref-consuming step fails with a validation error", async () => {
    // A two-step pipeline across DISTINCT namespaces: producer "prod"
    // succeeds and feeds its output into consumer "cons" via {$ref:"p"}.
    // "cons" then fails with an input-shaped (validation) error. The
    // split-blame logic in handleExec's step-attribution block (the
    // `inputShaped && deps.length > 0` arm in server.ts) must:
    //   - leave the producer's dispatch count at 1 (it already booked its
    //     own dispatch on success) and only DOCK its earned credit by 0.5
    //     via delta-only adjustSucceeded — NOT re-book a fresh dispatch.
    //   - book the failing consumer its own half-credit recordOutcome(0.5).
    // A revert of the producer line to recordOutcome(depNs, 0.5) would
    // push prod.dispatched to 2 (and succeeded to 1.5), failing the
    // assertions below.
    const priv = getPrivate(server);

    const prodConn = makeConnection("prod", ["make"]);
    // Plain non-JSON, non-error-shaped success -> computeOutcomeReward 1.0.
    prodConn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "prod-ok" }] });

    const consConn = makeConnection("cons", ["use"]);
    // Upstream self-validation failure: structured isError body carrying
    // the -32602 code, so classifyError -> validation_error (inputShaped).
    consConn.client.callTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "MCP error -32602: Input validation error" }],
      isError: true,
    });

    priv.connections.set("prod", prodConn);
    priv.connections.set("cons", consConn);
    priv.config = makeConfig([makeServerConfig({ namespace: "prod" }), makeServerConfig({ namespace: "cons" })]);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("mcp_connect_exec", {
      steps: [
        { id: "p", tool: "prod_make", args: {} },
        { id: "c", tool: "cons_use", args: { x: { $ref: "p" } } },
      ],
      return: "c",
    });

    // The pipeline fails on the consumer step and surfaces the error.
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.ok).toBe(false);
    expect(parsed.failedStep).toBe("c");
    expect(parsed.error).toContain("-32602");

    // Producer: dispatch booked ONCE on its success, credit docked 0.5 by
    // the delta-only adjustSucceeded. A recordOutcome revert would make
    // dispatched=2 / succeeded=1.5 and fail here.
    const prod = priv.learning.get("prod");
    expect(prod?.dispatched).toBe(1);
    expect(prod?.succeeded).toBeCloseTo(0.5, 5);

    // Consumer: booked its own fresh half-credit dispatch.
    const cons = priv.learning.get("cons");
    expect(cons?.dispatched).toBe(1);
    expect(cons?.succeeded).toBeCloseTo(0.5, 5);
  });

  it("splits blame on the TRANSPORT-level [code=-32602] arm too", async () => {
    // inputShaped is a disjunction: the case above covers the structured
    // isError body that classifyError reads as validation_error. This covers
    // the OTHER arm -- callTool THROWS a JSON-RPC error carrying code -32602,
    // and proxy.ts renders it as a "[code=-32602]" tag in the error text.
    //
    // The message is deliberately one classifyError does NOT read as a
    // validation_error: it names an argument called `timeout`, unquoted, so
    // classifyError's timeout check (which runs FIRST) preempts the -32602
    // branch and returns "timeout". That leaves the code tag as the ONLY
    // signal that this was bad input -- which is exactly the arm under test.
    // With a plain "Invalid arguments" message the other disjunct also fires
    // and deleting the tag check keeps this test green.
    const priv = getPrivate(server);

    const prodConn = makeConnection("prod", ["make"]);
    prodConn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "prod-ok" }] });

    const consConn = makeConnection("cons", ["use"]);
    consConn.client.callTool = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("timeout must be a positive integer"), { code: -32602 }));

    priv.connections.set("prod", prodConn);
    priv.connections.set("cons", consConn);
    priv.config = makeConfig([makeServerConfig({ namespace: "prod" }), makeServerConfig({ namespace: "cons" })]);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("mcp_connect_exec", {
      steps: [
        { id: "p", tool: "prod_make", args: {} },
        { id: "c", tool: "cons_use", args: { x: { $ref: "p" } } },
      ],
      return: "c",
    });

    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.failedStep).toBe("c");
    expect(parsed.error).toContain("[code=-32602]");

    // Same split as the structured-body case: producer docked, consumer
    // booked at half credit. A regression that only recognised the
    // classifyError arm would full-blame the consumer (succeeded 0) here.
    const prod = priv.learning.get("prod");
    expect(prod?.dispatched).toBe(1);
    expect(prod?.succeeded).toBeCloseTo(0.5, 5);
    const cons = priv.learning.get("cons");
    expect(cons?.dispatched).toBe(1);
    expect(cons?.succeeded).toBeCloseTo(0.5, 5);
  });
});

describe("handleToolCall route snapshot", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("survives a toolRoutes swap during the reconnect await", async () => {
    // Named for what actually recovers here. The entry snapshot is NOT it:
    // the reconnect branch re-snapshots (`routes = this.toolRoutes; route =
    // routes.get(name)`) after its own rebuild, so this test would stay green
    // even if routeToolCall read this.toolRoutes directly. What it pins is
    // that the post-reconnect rebuild repopulates the table an unrelated
    // rebuild emptied mid-await, instead of dead-ending on "Unknown tool".
    const priv = getPrivate(server);
    const errorConn = makeConnection("gh", ["create_issue"], "error");
    priv.connections.set("gh", errorConn);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.rebuildRoutes();

    const freshConn = makeConnection("gh", ["create_issue"]);
    freshConn.client.callTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "ok after reconnect" }],
    });

    // Simulate an unrelated rebuild swapping this.toolRoutes during the
    // reconnect await.
    vi.mocked(connectToUpstream).mockImplementationOnce(async () => {
      priv.toolRoutes = new Map();
      return freshConn;
    });

    const result = await priv.handleToolCall("gh_create_issue", {});
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe("ok after reconnect");
  });
});

describe("guide resource + session tracking", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("lists no builtins when no guide is loaded", () => {
    const priv = getPrivate(server);
    priv.guides = { user: null, project: null };
    expect(priv.getBuiltinResources()).toEqual([]);
  });

  it("surfaces yaw-mcp://guide when either guide is present", () => {
    const priv = getPrivate(server);
    priv.guides = {
      user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u" },
      project: null,
    };
    const builtins = priv.getBuiltinResources();
    expect(builtins.length).toBe(1);
    expect(builtins[0].uri).toBe("yaw-mcp://guide");
    expect(builtins[0].mimeType).toBe("text/markdown");
    expect(builtins[0].name).toBe("yaw-mcp guide");
  });

  it("builtin read() returns the rendered body and flips guideRead", () => {
    const priv = getPrivate(server);
    priv.guides = {
      user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u-body" },
      project: { scope: "project", path: "/p/.yaw-mcp/YAW-MCP.md", content: "p-body" },
    };
    expect(priv.guideRead).toBe(false);
    const builtin = priv.getBuiltinResources()[0];
    const result = builtin.read();
    expect(priv.guideRead).toBe(true);
    const text = result.contents[0].text;
    expect(text).toContain("u-body");
    expect(text).toContain("p-body");
    // Project goes last so its guidance has the final word (see renderGuide).
    expect(text.indexOf("p-body")).toBeGreaterThan(text.indexOf("u-body"));
  });

  it("builtin map exposes the same guide entry by URI", () => {
    const priv = getPrivate(server);
    priv.guides = {
      user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u" },
      project: null,
    };
    const map = priv.getBuiltinResourceMap();
    expect(map.size).toBe(1);
    expect(map.get("yaw-mcp://guide")?.uri).toBe("yaw-mcp://guide");
  });

  it("attaches a one-shot guide nudge to meta-tool responses when guide is loaded but unread", () => {
    const priv = getPrivate(server);
    priv.guides = {
      user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u" },
      project: null,
    };
    const res1 = priv.attachGuideNudge({ content: [{ type: "text", text: "discover-body" }] });
    // The nudge rides as its OWN content block — the original body stays
    // byte-identical (exec/secrets return JSON.stringify text that must
    // survive JSON.parse).
    expect(res1.content[0].text).toBe("discover-body");
    expect(res1.content).toHaveLength(2);
    expect(res1.content[1].text).toContain("yaw-mcp://guide");
    expect(res1.content[1].text).toContain("/h/.yaw-mcp/YAW-MCP.md");
    // One-shot: a second call does NOT add the nudge again.
    const res2 = priv.attachGuideNudge({ content: [{ type: "text", text: "second-body" }] });
    expect(res2.content).toHaveLength(1);
    expect(res2.content[0].text).toBe("second-body");
  });

  it("keeps a JSON body parseable when the nudge fires (exec/secrets contract)", () => {
    const priv = getPrivate(server);
    priv.guides = {
      user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u" },
      project: null,
    };
    const body = JSON.stringify({ ok: true, result: { hits: 3 }, steps: [] });
    const res = priv.attachGuideNudge({ content: [{ type: "text", text: body }] });
    expect(res.content).toHaveLength(2);
    // The documented payload block still parses — the nudge did not append
    // trailing prose to it.
    expect(JSON.parse(res.content[0].text)).toEqual({ ok: true, result: { hits: 3 }, steps: [] });
    expect(res.content[1].text).toContain("yaw-mcp://guide");
  });

  it("does not bake the one-shot nudge into the cached discover result", async () => {
    // attachGuideNudge used to mutate result.content in place. The object
    // it received from buildDiscoverOutput is the SAME object stored in
    // discoverCache, so the once-per-session hint got replayed on every
    // cache hit for the rest of the 3s TTL.
    const priv = getPrivate(server);
    priv.config = { servers: [], configVersion: "v1" };
    priv.guides = {
      user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u" },
      project: null,
    };

    const first = await priv.handleToolCall("mcp_connect_discover", {});
    expect(first.content).toHaveLength(2);
    expect(first.content[1].text).toContain("yaw-mcp://guide");

    // Second call inside the cache TTL: same body, no nudge block.
    const second = await priv.handleToolCall("mcp_connect_discover", {});
    expect(second.content).toHaveLength(1);
    expect(second.content[0].text).not.toContain("yaw-mcp://guide");
    // ...and the cache itself is still clean.
    expect(priv.discoverCache.result.content).toHaveLength(1);
    expect(priv.discoverCache.result.content[0].text).not.toContain("yaw-mcp://guide");
  });

  it("does NOT nudge when no guide is loaded", () => {
    const priv = getPrivate(server);
    priv.guides = { user: null, project: null };
    const res = priv.attachGuideNudge({ content: [{ type: "text", text: "plain" }] });
    expect(res.content[0].text).toBe("plain");
  });

  it("reading the guide via the builtin flips guideRead and suppresses the nudge", () => {
    const priv = getPrivate(server);
    priv.guides = {
      user: { scope: "user", path: "/h/.yaw-mcp/YAW-MCP.md", content: "u" },
      project: null,
    };
    expect(priv.guideRead).toBe(false);
    priv.getBuiltinResources()[0].read();
    expect(priv.guideRead).toBe(true);
    const res = priv.attachGuideNudge({ content: [{ type: "text", text: "body" }] });
    // guideRead gates the nudge, so even with a guide loaded we shouldn't nudge.
    expect(res.content[0].text).toBe("body");
    expect(res.content).toHaveLength(1);
  });
});

describe("resources/templates/list", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("registers a handler so a probing client gets an empty list, not -32601", async () => {
    // The constructor declares the resources capability, which implies
    // resources/templates/list; the SDK ships no default handler, so
    // without an explicit registration a probe errors with Method not
    // found. Empty is honest today: buildResourceRoutes only ever sees
    // concrete conn.resources, so a templated URI could not be read
    // through the proxy anyway.
    //
    // Driven through a REAL client over a linked in-memory transport rather
    // than reaching into the SDK's private _requestHandlers map: the point of
    // the test is that a probing client does not get -32601, and a rename of
    // that internal field is not a behaviour change.
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const priv = getPrivate(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await priv.server.connect(serverTransport);
    const client = new Client({ name: "templates-probe", version: "0" });
    try {
      await client.connect(clientTransport);
      await expect(client.listResourceTemplates()).resolves.toEqual({ resourceTemplates: [] });
    } finally {
      await client.close();
    }
  });
});

describe("prewarmDormantServers", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  // "caches", not "persists": nothing is written to disk in unit tests --
  // persistenceReady stays false without start(), so scheduleStateSave no-ops
  // and the only thing this can (and does) assert is the in-memory toolCache.
  it("activates dormant servers, caches their tools in memory, and disconnects", async () => {
    const priv = getPrivate(server);
    priv.config = {
      configVersion: "v1",
      servers: [
        makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" }),
        makeServerConfig({ id: "slack-id", namespace: "slack", name: "Slack" }),
      ],
    };
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]),
    );

    await priv.prewarmDormantServers();

    // Both servers were connected once and disconnected once.
    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledTimes(2);
    // No live connections held after prewarm.
    expect(priv.connections.size).toBe(0);
    // toolCache populated for both so getDeferredServers() can surface them.
    expect(priv.toolCache.get("gh")).toEqual([{ name: "gh_tool", description: undefined }]);
    expect(priv.toolCache.get("slack")).toEqual([{ name: "slack_tool", description: undefined }]);
  });

  it("is exempt from the server cap in BOTH directions", async () => {
    // The cap bounds the LLM's context; prewarm contributes nothing to it
    // (never advertised, torn down within milliseconds). So (a) a prewarm
    // activation must not be refused by a full cap -- the refusal was
    // SILENT and left the namespace invisible in tools/list all session --
    // and (b) a prewarm-claimed connection must not occupy a slot that
    // refuses a concurrent real activation (the startup race with
    // autoLoadRecurringPack).
    const priv = getPrivate(server);
    priv.serverCap = 1;
    // (a) One real connected server holds the only slot; prewarm still runs.
    priv.connections.set("busy", makeConnection("busy", ["t"]));
    priv.config = makeConfig([makeServerConfig({ namespace: "busy" }), makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]),
    );
    await priv.prewarmDormantServers();
    expect(priv.toolCache.get("gh")).toEqual([{ name: "gh_tool", description: undefined }]);

    // (b) A prewarm-claimed connection does not block a real activation.
    priv.connections.delete("busy");
    priv.connections.set("warm", makeConnection("warm", ["t"]));
    priv.prewarmNamespaces.add("warm");
    priv.config = makeConfig([makeServerConfig({ namespace: "warm" }), makeServerConfig({ namespace: "slack" })]);
    const result = await priv.activateOne("slack");
    expect(result.ok).toBe(true);
    expect(result.capped).toBeUndefined();
  });

  it("an explicit claim of an in-flight prewarm activation is cap-checked (no bypass)", async () => {
    // The prewarm activation itself skips the cap (it never advertises
    // tools) -- but an explicit activate that CLAIMS it converts the
    // connection into a real, advertised one, so the claim must pass the
    // cap a fresh activation would. On refusal the prewarm claim is
    // restored so prewarm's teardown proceeds normally.
    const priv = getPrivate(server);
    priv.serverCap = 1;
    priv.connections.set("busy", makeConnection("busy", ["t"])); // holds the only slot
    priv.config = makeConfig([makeServerConfig({ namespace: "busy" }), makeServerConfig({ namespace: "gh" })]);
    let release!: (c: ReturnType<typeof makeConnection>) => void;
    const gate = new Promise<ReturnType<typeof makeConnection>>((r) => {
      release = r;
    });
    vi.mocked(connectToUpstream).mockImplementation(() => gate as never);
    // Prewarm starts activating "gh" (cap skipped) and stalls mid-spawn.
    const prewarmP = priv.activateOne("gh", undefined, /* fromPrewarm */ true);
    // An explicit activate lands while the prewarm spawn is in flight.
    const claim = await priv.activateOne("gh");
    expect(claim.ok).toBe(false);
    expect(claim.capped).toBe(true);
    // The claim was refused, so the prewarm claim is back in place and the
    // prewarm teardown still owns the connection.
    expect(priv.prewarmNamespaces.has("gh")).toBe(true);
    release(makeConnection("gh", ["t"]));
    await prewarmP;
  });

  it("a prewarm activation that elicits credentials keeps its cap exemption on the retry", async () => {
    // maybeElicitAndRetry re-enters runActivateOne; dropping fromPrewarm
    // there re-ran the cap check prewarm is exempt from, so a prewarm spawn
    // that elicited credentials could be refused at a full cap -- and the
    // namespace stayed invisible in tools/list, the exact UX the exemption
    // exists to prevent.
    const priv = getPrivate(server);
    priv.serverCap = 1;
    priv.connections.set("busy", makeConnection("busy", ["t"])); // cap full
    priv.config = makeConfig([makeServerConfig({ namespace: "busy" }), makeServerConfig({ namespace: "gh" })]);
    // First spawn fails naming a missing credential; the elicited retry
    // succeeds. Elicitation needs the client capability + a bridge answer.
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    // The credential is typed on the masked-entry page, not in the dialog.
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_x" });
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(new Error("GITHUB_TOKEN is required"))
      .mockRejectedValueOnce(new Error("GITHUB_TOKEN is required"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));
    const result = await withoutRetryBackoff(() => priv.activateOne("gh", undefined, /* fromPrewarm */ true));
    expect(result.ok).toBe(true);
    // Pin the SHAPE, not just the outcome: two failed attempts plus exactly
    // one elicited retry. Without these, a path that simply succeeded on some
    // other attempt would satisfy the assertions below and the "the ELICITED
    // retry stayed cap-exempt" claim would be inferred rather than proved.
    expect(connectToUpstream).toHaveBeenCalledTimes(3);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    // The retry ran cap-exempt: toolCache learned, namespace visible.
    expect(priv.toolCache.get("gh")).toBeDefined();
  });

  it("skips servers that already have a persisted toolCache", async () => {
    const priv = getPrivate(server);
    priv.config = {
      configVersion: "v1",
      servers: [
        makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" }),
        makeServerConfig({ id: "slack-id", namespace: "slack", name: "Slack" }),
      ],
    };
    // Learned in an earlier session and hydrated from state.json; no
    // learnedAt, so the age check leaves it alone.
    priv.toolCache.set("gh", [{ name: "list_issues", description: "List issues" }]);
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]),
    );

    await priv.prewarmDormantServers();

    // Only slack (no toolCache) got activated; gh was skipped.
    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(connectToUpstream).mock.calls[0][0].namespace).toBe("slack");
  });

  it("re-warms a server whose learned toolCache is older than the refresh window", async () => {
    const priv = getPrivate(server);
    priv.config = {
      configVersion: "v1",
      servers: [makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" })],
    };
    // Learned in a prior session, 8 days ago -- past the 7-day refresh
    // window. Installs resolve @latest, so the upstream may have renamed
    // tools since; hasKnownTools alone would keep skipping this server
    // until the 30-day persistence TTL finally dropped the entry.
    priv.toolCache.set("gh", [{ name: "renamed_away" }]);
    priv.toolCacheLearnedAt.set("gh", Date.now() - 8 * 24 * 60 * 60 * 1000);
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]),
    );

    await priv.prewarmDormantServers();

    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
    // The stale list was replaced and re-stamped.
    expect(priv.toolCache.get("gh")).toEqual([{ name: "gh_tool", description: undefined }]);
    expect(Date.now() - priv.toolCacheLearnedAt.get("gh")).toBeLessThan(60_000);
  });

  it("does not re-warm a fresh learned list, but does warm a server whose only list sits on the config entry", async () => {
    const priv = getPrivate(server);
    priv.config = {
      configVersion: "v1",
      servers: [
        makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" }),
        makeServerConfig({
          id: "slack-id",
          namespace: "slack",
          name: "Slack",
          toolCache: [{ name: "post_message" }],
        }),
      ],
    };
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]),
    );
    // gh: learned yesterday -- inside the refresh window.
    priv.toolCache.set("gh", [{ name: "list_issues" }]);
    priv.toolCacheLearnedAt.set("gh", Date.now() - 24 * 60 * 60 * 1000);
    // slack: a list on the config entry object only. bundles.json cannot
    // carry one and the broker no longer reads it, so slack's tools are
    // UNKNOWN and pre-warm learns them. (It used to count as known, which
    // only hand-built configs could ever reach.)

    await priv.prewarmDormantServers();

    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(connectToUpstream).mock.calls[0][0].namespace).toBe("slack");
    expect(priv.toolCache.get("slack")).toEqual([{ name: "slack_tool", description: undefined }]);
  });

  it("survives individual activation failures without aborting the batch", async () => {
    const priv = getPrivate(server);
    priv.config = {
      configVersion: "v1",
      servers: [
        makeServerConfig({ id: "broken-id", namespace: "broken", name: "Broken" }),
        makeServerConfig({ id: "ok-id", namespace: "ok", name: "Ok" }),
      ],
    };
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) => {
      if (cfg.namespace === "broken") throw new Error("spawn ENOENT");
      return makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]);
    });

    await withoutRetryBackoff(() => priv.prewarmDormantServers());

    // "ok" still populated its cache even though "broken" threw.
    expect(priv.toolCache.get("ok")).toEqual([{ name: "ok_tool", description: undefined }]);
    expect(priv.toolCache.get("broken")).toBeUndefined();
    expect(priv.connections.size).toBe(0);
  });
});

describe("isAutoActivateEnabled", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults ON when unset or empty, and honors an explicit disable", () => {
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "");
    expect(isAutoActivateEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "0");
    expect(isAutoActivateEnabled()).toBe(false);
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "false");
    expect(isAutoActivateEnabled()).toBe(false);
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "true");
    expect(isAutoActivateEnabled()).toBe(true);
  });

  it("is an opt-OUT like every sibling: only 0 / false disable, `yes` and `on` leave it on", () => {
    // The help text says "set to 0 to disable". The old opt-in parse made
    // `=yes` a silent disable, which is the opposite of what it promised.
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "yes");
    expect(isAutoActivateEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "on");
    expect(isAutoActivateEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "FALSE");
    expect(isAutoActivateEnabled()).toBe(false);
  });

  it("trims the value -- `set YAW_MCP_AUTO_ACTIVATE=1 && ...` from cmd.exe stores '1 '", () => {
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "1 ");
    expect(isAutoActivateEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "0 ");
    expect(isAutoActivateEnabled()).toBe(false);
    // Whitespace-only reads as unset -> default ON.
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "  ");
    expect(isAutoActivateEnabled()).toBe(true);
  });
});

describe("resolveProtocolMode (YAW_MCP_PROTOCOL)", () => {
  it("defaults to auto -- both eras -- when unset, empty or auto", () => {
    expect(resolveProtocolMode({})).toBe("auto");
    expect(resolveProtocolMode({ YAW_MCP_PROTOCOL: "" })).toBe("auto");
    expect(resolveProtocolMode({ YAW_MCP_PROTOCOL: "auto" })).toBe("auto");
  });

  it("reads legacy case-insensitively and trimmed -- cmd.exe stores 'legacy '", () => {
    expect(resolveProtocolMode({ YAW_MCP_PROTOCOL: "legacy" })).toBe("legacy");
    expect(resolveProtocolMode({ YAW_MCP_PROTOCOL: "LEGACY" })).toBe("legacy");
    expect(resolveProtocolMode({ YAW_MCP_PROTOCOL: "legacy " })).toBe("legacy");
  });

  it("falls back to auto on an unknown value, which still serves every client", () => {
    // A version string is the likely mistake: the knob names a mode, not a
    // revision, and "auto" is the mode that serves 2025-11-25 too.
    expect(resolveProtocolMode({ YAW_MCP_PROTOCOL: "2025-11-25" })).toBe("auto");
    expect(resolveProtocolMode({ YAW_MCP_PROTOCOL: "modern" })).toBe("auto");
  });
});

describe("auto-load on startup", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("is disabled by default when YAW_MCP_AUTO_LOAD is unset", () => {
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "");
    expect(isAutoLoadEnabled()).toBe(false);
  });

  it("accepts '1' and 'true' but not other values", () => {
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "1");
    expect(isAutoLoadEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "true");
    expect(isAutoLoadEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "TRUE");
    expect(isAutoLoadEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "0");
    expect(isAutoLoadEnabled()).toBe(false);
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "yes");
    expect(isAutoLoadEnabled()).toBe(false);
  });

  it("trims the value -- cmd.exe's `set VAR=1 && npx ...` stores '1 '", () => {
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "1 ");
    expect(isAutoLoadEnabled()).toBe(true);
    vi.stubEnv("YAW_MCP_AUTO_LOAD", " true");
    expect(isAutoLoadEnabled()).toBe(true);
    // Whitespace-only reads as unset -> default OFF.
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "  ");
    expect(isAutoLoadEnabled()).toBe(false);
  });

  // The three cases below call autoLoadRecurringPack() DIRECTLY, which is
  // below the gate -- so no YAW_MCP_AUTO_LOAD stub is set here; one would be
  // dead setup that reads as coverage the gate does not have.
  it("activates every namespace in the top recurring pack when all are installed", async () => {
    const priv = getPrivate(server);
    priv.config = {
      configVersion: "v1",
      servers: [
        makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" }),
        makeServerConfig({ id: "linear-id", namespace: "linear", name: "Linear" }),
      ],
    };
    // Three bursts of (gh, linear) → one detected pack at frequency 3.
    const t0 = 1_000_000;
    priv.packDetector.recordCall("gh", "create_issue", t0);
    priv.packDetector.recordCall("linear", "list_issues", t0 + 1000);
    priv.packDetector.recordCall("gh", "create_issue", t0 + 300_000);
    priv.packDetector.recordCall("linear", "list_issues", t0 + 301_000);
    priv.packDetector.recordCall("gh", "create_issue", t0 + 600_000);
    priv.packDetector.recordCall("linear", "list_issues", t0 + 601_000);

    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]),
    );

    await priv.autoLoadRecurringPack();

    // Both namespaces got activated sequentially.
    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(2);
    const activatedNs = vi.mocked(connectToUpstream).mock.calls.map((c) => (c[0] as UpstreamServerConfig).namespace);
    expect(activatedNs).toContain("gh");
    expect(activatedNs).toContain("linear");
    expect(priv.connections.get("gh")?.status).toBe("connected");
    expect(priv.connections.get("linear")?.status).toBe("connected");
  });

  it("does not activate anything when some pack namespaces aren't installed", async () => {
    const priv = getPrivate(server);
    // Only `gh` is installed — the {gh, slack} pack can't be activated
    // as a whole, so we must skip it entirely. Activating just `gh`
    // would be a partial load that the caller didn't ask for.
    priv.config = {
      configVersion: "v1",
      servers: [makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" })],
    };
    const t0 = 1_000_000;
    priv.packDetector.recordCall("gh", "create_issue", t0);
    priv.packDetector.recordCall("slack", "post_message", t0 + 1000);
    priv.packDetector.recordCall("gh", "create_issue", t0 + 300_000);
    priv.packDetector.recordCall("slack", "post_message", t0 + 301_000);

    await priv.autoLoadRecurringPack();

    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
    expect(priv.connections.size).toBe(0);
  });

  it("is a silent no-op when pack history is empty", async () => {
    const priv = getPrivate(server);
    priv.config = {
      configVersion: "v1",
      servers: [makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" })],
    };

    await priv.autoLoadRecurringPack();

    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("a server that never ran start() has persistenceReady false, so it never auto-loads", () => {
    // start()'s oninitialized hook auto-loads only under isAutoLoadEnabled()
    // AND persistenceReady, which stays false until start() has hydrated
    // state -- which is why a unit-test ConnectServer never auto-loads however
    // the env is set. The gate itself is driven end to end through start() in
    // server-start.test.ts ("opt-in auto-load of the recurring pack").
    vi.stubEnv("YAW_MCP_AUTO_LOAD", "1");
    expect(getPrivate(server).persistenceReady).toBe(false);
  });
});

describe("fix#5: dispatch budget schema declares default: 1", () => {
  // Top-level: this is a meta-tools.ts schema assertion that never touches
  // ConnectServer, let alone auto-load, and was nested under "auto-load on
  // startup" purely by where it was written.
  it("budget property carries default: 1 in the JSON schema", async () => {
    // The description text says 'Default budget is 1' but the JSON schema
    // property had no `default` annotation. Both must agree with the
    // runtime behaviour (handleToolCall's dispatch branch in server.ts
    // defaults `budget` to 1 when it is absent or non-finite).
    const { META_TOOLS } = await import("../meta-tools.js");
    const budgetProp = (META_TOOLS.dispatch.inputSchema.properties as Record<string, unknown>).budget as Record<
      string,
      unknown
    >;
    expect(budgetProp).toBeDefined();
    expect(budgetProp.default).toBe(1);
  });
});

describe("fix#6: deferred-route miss error names mcp_connect_discover", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("names mcp_connect_discover in the 'tool vanished' error message", async () => {
    // When a deferred-route activation succeeds but the tool is no
    // longer in the live schema, the error must name the recovery call
    // so the model knows what to do next.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    // Set up a deferred route for gh_stale_tool.
    priv.toolRoutes = new Map([
      [
        "gh_stale_tool",
        {
          namespace: "gh",
          originalName: "stale_tool",
          namespacedName: "gh_stale_tool",
          deferred: true,
        },
      ],
    ]);
    // connectToUpstream succeeds but returns a connection without stale_tool.
    const conn = makeConnection("gh", ["create_issue"]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(conn);

    const result = await priv.handleToolCall("gh_stale_tool", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("mcp_connect_discover");
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Bug #2: prewarm race -- explicit activate during prewarm inflight must
// claim the connection so prewarm skips its teardown disconnect.
// ─────────────────────────────────────────────────────────────────────────
describe("prewarm race: explicit activate during prewarm inflight", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("connection survives when an explicit activate joins the prewarm inflight promise", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

    // Hold the connect open so the explicit activate can enqueue before it resolves.
    let resolveConnect: (conn: UpstreamConnection) => void = () => {};
    const connectPromise = new Promise<UpstreamConnection>((r) => {
      resolveConnect = r;
    });
    vi.mocked(connectToUpstream).mockReturnValueOnce(connectPromise);

    // Launch prewarm -- this starts the inflight, marks gh as prewarm-only.
    const prewarmPromise = priv.prewarmDormantServers();

    // Explicit activate joins before the connect resolves -- this should
    // claim the namespace (remove it from prewarmNamespaces).
    const activatePromise = priv.activateOne("gh");

    // Resolve the upstream -- both waiters see ok=true.
    resolveConnect(makeConnection("gh", ["create_issue"]));
    await Promise.all([prewarmPromise, activatePromise]);

    // Prewarm must NOT have disconnected the connection that the explicit
    // activate claimed -- the user's next tool call must still work.
    expect(priv.connections.has("gh")).toBe(true);
    // Only one actual spawn happened (dedup guarantee still holds).
    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
  });

  it("a multi-server activate claims every prewarm in flight up front, so none is torn down and respawned", async () => {
    // Measured 2026-10-09 (perf study m3): activate {servers:[fetch,npmjs]}
    // landed while prewarm was booting both. The activate loop is sequential,
    // so it sat awaiting the first namespace's prewarm while the second one's
    // prewarm finished unclaimed, disconnected its fresh child, and the loop
    // then spawned that server a second time.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "npm", name: "npm" }),
    ]);
    const release: Record<string, (conn: UpstreamConnection) => void> = {};
    const spawned: string[] = [];
    vi.mocked(connectToUpstream).mockImplementation((cfg: UpstreamServerConfig) => {
      spawned.push(cfg.namespace);
      // A respawn (the bug) resolves at once, so the old behaviour shows up
      // as a third spawn rather than a hang.
      if (release[cfg.namespace]) return Promise.resolve(makeConnection(cfg.namespace, ["t"]));
      return new Promise<UpstreamConnection>((r) => {
        release[cfg.namespace] = r;
      });
    });

    const prewarmPromise = priv.prewarmDormantServers();
    const activatePromise = priv.handleActivate(["gh", "npm"]);
    // Let both prewarm connects reach connectToUpstream.
    for (let i = 0; i < 20 && Object.keys(release).length < 2; i++) await new Promise((r) => setTimeout(r, 0));
    expect(Object.keys(release).sort()).toEqual(["gh", "npm"]);

    // npm's prewarm finishes FIRST, while the activate loop is still awaiting gh.
    release.npm(makeConnection("npm", ["search"]));
    await new Promise((r) => setTimeout(r, 0));
    release.gh(makeConnection("gh", ["create_issue"]));
    const result = await activatePromise;
    await prewarmPromise;

    expect(result.isError).toBeFalsy();
    expect(spawned.sort()).toEqual(["gh", "npm"]);
    expect(priv.connections.has("gh")).toBe(true);
    expect(priv.connections.has("npm")).toBe(true);
    expect(vi.mocked(disconnectFromUpstream)).not.toHaveBeenCalled();
  });

  it("prewarm still disconnects when it is the sole caller (no explicit activate)", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

    await priv.prewarmDormantServers();

    // No explicit activate was called, so prewarm should disconnect.
    expect(priv.connections.has("gh")).toBe(false);
    expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledTimes(1);
  });

  it("does not delete a connection that was replaced while its predecessor closed", async () => {
    // The other half of the same race: disconnectFromUpstream marks the old
    // connection dead synchronously, so an explicit activate that starts
    // during the close sees a dead entry, spawns a fresh child, and
    // re-registers under the same key. Deleting unconditionally after the
    // await orphans that child -- live, unreferenced, invisible to
    // shutdown() -- and the user's next tool call gets "no longer
    // connected" for a server that is actually running.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    const prewarmed = makeConnection("gh", ["create_issue"]);
    const replacement = makeConnection("gh", ["create_issue"]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(prewarmed);
    vi.mocked(disconnectFromUpstream).mockImplementationOnce(async () => {
      priv.connections.set("gh", replacement);
    });

    await priv.prewarmDormantServers();

    expect(priv.connections.get("gh")).toBe(replacement);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Bug #3: upstream.ts fetchToolsFromUpstream listTools failure must
// surface as ActivationError(category="protocol_error").
// ─────────────────────────────────────────────────────────────────────────
describe("fetchToolsFromUpstream propagates protocol_error on listTools failure", () => {
  it("throws ActivationError with category=protocol_error when listTools rejects", async () => {
    // Import directly from the module -- the vi.mock at the top of this file
    // replaces connectToUpstream/disconnectFromUpstream but leaves
    // fetchToolsFromUpstream is the real implementation (the mock uses
    // importOriginal and spreads the actual module). The thrown error is
    // asserted by name/category below, so the class itself isn't bound here.
    const { fetchToolsFromUpstream } = await import("../upstream.js");
    const client = { listTools: vi.fn().mockRejectedValue(new Error("JSON-RPC parse error")) } as any;

    await expect(fetchToolsFromUpstream(client, "testns")).rejects.toMatchObject({
      name: "ActivationError",
      category: "protocol_error",
      message: expect.stringContaining("JSON-RPC parse error"),
    });
  });

  it("includes the namespace in the error message for context", async () => {
    const { fetchToolsFromUpstream } = await import("../upstream.js");
    const client = { listTools: vi.fn().mockRejectedValue(new Error("timeout")) } as any;

    let caught: Error | null = null;
    try {
      await fetchToolsFromUpstream(client, "my-ns");
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain("my-ns");
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Bug #6: ConnectServer.parseStepPayload unit tests (three branches).
// ─────────────────────────────────────────────────────────────────────────
describe("ConnectServer.parseStepPayload", () => {
  // Access the private static via cast.
  function parseStepPayload(result: { content?: Array<{ type: string; text?: string }>; isError?: boolean }): unknown {
    return (ConnectServer as any).parseStepPayload(result);
  }

  it("branch 1: single text item whose text is valid JSON -> the parsed JSON value", () => {
    const input = { content: [{ type: "text", text: '{"id":42,"name":"test"}' }] };
    expect(parseStepPayload(input)).toEqual({ id: 42, name: "test" });
  });

  it("branch 1b: JSON array is also parsed and returned as-is", () => {
    const input = { content: [{ type: "text", text: "[1,2,3]" }] };
    expect(parseStepPayload(input)).toEqual([1, 2, 3]);
  });

  it("branch 2: single text item (non-JSON) -> the raw text string", () => {
    const input = { content: [{ type: "text", text: "plain text result" }] };
    expect(parseStepPayload(input)).toBe("plain text result");
  });

  it("branch 3a: multi-item content -> the content array itself", () => {
    const input = {
      content: [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ],
    };
    expect(parseStepPayload(input)).toBe(input.content);
  });

  it("branch 3b: empty content array -> the empty array itself", () => {
    const input = { content: [] };
    expect(parseStepPayload(input)).toEqual([]);
  });

  it("branch 3c: no content field -> empty array fallback", () => {
    const input = {};
    expect(parseStepPayload(input)).toEqual([]);
  });

  it("branch 3d: single non-text item -> the content array", () => {
    const input = { content: [{ type: "image" }] };
    expect(parseStepPayload(input)).toBe(input.content);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Review follow-ups: activation without a route rebuild, the idle reaper
// racing an in-flight call, read_tool bypassing the policy gates, and a
// per-tool filter that outlived the activation it was set for.
// ─────────────────────────────────────────────────────────────────────────
describe("idle threshold env knob", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to 10 with neither env var set", () => {
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "");
    vi.stubEnv("MCP_CONNECT_IDLE_THRESHOLD", "");
    expect(resolveIdleThreshold()).toBe(DEFAULT_IDLE_CALL_THRESHOLD);
  });

  it("reads YAW_MCP_IDLE_THRESHOLD", () => {
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "25");
    expect(resolveIdleThreshold()).toBe(25);
  });

  it("still honors the legacy MCP_CONNECT_IDLE_THRESHOLD spelling", () => {
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "");
    vi.stubEnv("MCP_CONNECT_IDLE_THRESHOLD", "7");
    expect(resolveIdleThreshold()).toBe(7);
  });

  it("prefers the YAW_MCP_ name when both are set", () => {
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "3");
    vi.stubEnv("MCP_CONNECT_IDLE_THRESHOLD", "40");
    expect(resolveIdleThreshold()).toBe(3);
  });

  it("falls back to the default on garbage or out-of-range values", () => {
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "banana");
    expect(resolveIdleThreshold()).toBe(DEFAULT_IDLE_CALL_THRESHOLD);
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "0");
    expect(resolveIdleThreshold()).toBe(DEFAULT_IDLE_CALL_THRESHOLD);
  });

  it("warns once per distinct baseline that sits below the adaptive floor", () => {
    // adaptiveThreshold() clamps UP to ADAPTIVE_MIN, so 1..4 all behave as 5
    // and an operator asking for aggressive reaping silently gets the floor.
    // The mirror of the above-the-ceiling warn, and it has to live in
    // resolveIdleThreshold: adaptiveThreshold is pure and is scored on every
    // tool call, so warning there would log per call. Same reason this
    // function must not warn per call either -- hence the once-per-value
    // assertion below.
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as never);
    try {
      // Pinned so a developer running with LOG_LEVEL=error (or
      // YAW_MCP_LOG_LEVEL=error, which wins over it) does not silence the very
      // line under test.
      vi.stubEnv("LOG_LEVEL", "");
      vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
      // 2 is not used by any sibling case here: the warn dedups on the VALUE,
      // and the module-level slot outlives a single test.
      vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "2");
      // The raw value still comes back -- clamping is adaptiveThreshold's job.
      expect(resolveIdleThreshold()).toBe(2);
      resolveIdleThreshold();

      const warns = written.filter((l) => l.includes("Idle threshold below the adaptive floor"));
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain('"configured":2');
      expect(warns[0]).toContain('"effectiveMin":5');
    } finally {
      stderr.mockRestore();
    }
  });

  it("is re-read per call, not latched at import", async () => {
    const s = new ConnectServer();
    const priv = getPrivate(s);
    priv.connections.set("gh", makeConnection("gh"));
    priv.connections.set("slack", makeConnection("slack"));
    // Baseline 1 clamps to the adaptive floor of 5, so an idle count of 4
    // tips over on the next call. Under the default baseline of 10 it does
    // not -- which is what makes this a test of the env read.
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "1");
    priv.idleCallCounts.set("slack", 4);

    await priv.trackUsageAndAutoDeactivate("gh");
    expect(priv.connections.has("slack")).toBe(false);
    await s.shutdown();
  });
});

describe("activation always refreshes the routing table", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("deferred first call rebuilds routes even when the server was already connected", async () => {
    // The wedge: discover's auto-warm (or dispatch) connected gh while
    // toolRoutes still held the deferred entry built from its toolCache.
    // activateOne then returns isChanged:false, so gating the rebuild on
    // isChanged left the stale route in place and the call dead-ended on
    // "no longer available" with no recovery path.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    const conn = makeConnection("gh", ["create_issue"]);
    conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "issue #1" }] });
    priv.connections.set("gh", conn);
    // Stale routes: gh is connected but its route still says deferred.
    priv.toolRoutes = new Map([
      [
        "gh_create_issue",
        { namespace: "gh", originalName: "create_issue", namespacedName: "gh_create_issue", deferred: true },
      ],
    ]);

    const result = await priv.handleToolCall("gh_create_issue", {});

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("issue #1");
    // No re-spawn: the server was already connected.
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
    // Routes were refreshed, so the deferred entry is gone.
    expect(priv.toolRoutes.get("gh_create_issue")?.deferred).toBeUndefined();
  });

  it("auto-load rebuilds routes for the pack it just activated", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ id: "gh-id", namespace: "gh" }),
      makeServerConfig({ id: "linear-id", namespace: "linear", name: "Linear" }),
    ]);
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) {
      priv.packDetector.recordCall("gh", "create_issue", t0 + i * 300_000);
      priv.packDetector.recordCall("linear", "list_issues", t0 + i * 300_000 + 1000);
    }
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, [`${cfg.namespace}_tool`]),
    );

    await priv.autoLoadRecurringPack();

    // Without the rebuild the routing table keeps whatever start() left
    // behind and the first call on an auto-loaded tool misses entirely.
    expect(priv.toolRoutes.has("gh_gh_tool")).toBe(true);
    expect(priv.toolRoutes.has("linear_linear_tool")).toBe(true);
  });
});

describe("activate tells the truth about a flattened-name collision", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  // `${namespace}_${tool}` is not injective: (gh, actions_list) and
  // (gh_actions, list) both flatten to gh_actions_list. buildToolRoutes and
  // buildToolList agree on ONE owner (first writer), which is correct and
  // tested in proxy.test.ts -- what is under test here is what the LOSER is
  // told, because activate rendered its message from the server's own
  // inventory and so announced a tool that a call hands to somebody else.
  const collidingPair = () => [
    makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" }),
    makeServerConfig({ id: "2", namespace: "gh_actions", name: "GitHub Actions" }),
  ];
  const collidingConnections = () => {
    vi.mocked(connectToUpstream)
      .mockResolvedValueOnce(makeConnection("gh", ["actions_list", "create_issue"]))
      .mockResolvedValueOnce(makeConnection("gh_actions", ["list", "run"]));
  };

  it("names only the tools the losing namespace actually serves", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig(collidingPair());
    priv.profile = null;
    collidingConnections();

    const winner = (await priv.handleActivate(["gh"])).content[0].text;
    const loser = (await priv.handleActivate(["gh_actions"])).content[0].text;

    // The winner owns the name and is reported exactly as it always was.
    expect(winner).toBe('Loaded "gh" — 2 tools: gh_actions_list, gh_create_issue');
    // The loser used to claim "2 tools: gh_actions_list, gh_actions_run",
    // naming a tool that reaches gh. Only what it serves is counted or named.
    const [headline] = loser.split("\n");
    expect(headline).toBe('Loaded "gh_actions" — 1 tool: gh_actions_run');
    // ...and the name it lost is attributed, so the model can go to the right
    // server instead of calling gh_actions_list and silently getting gh.
    expect(loser).toContain('1 tool of "gh_actions" cannot be called');
    expect(loser).toContain('"list" flattens to gh_actions_list, already served by "gh"');
    expect(loser).toContain("mcp_connect_deactivate");

    // The claim is checked against the surfaces it describes, not just itself.
    expect(await listedUpstreamToolNames(priv)).toEqual(["gh_actions_list", "gh_create_issue", "gh_actions_run"]);
    expect(priv.toolRoutes.get("gh_actions_list")).toEqual({ namespace: "gh", originalName: "actions_list" });
  });

  it("reports the same split on the already-loaded path", async () => {
    // The early return for a connected server counts rather than enumerates,
    // and it was counting the same inflated inventory. Both messages have to
    // agree about what this namespace serves or a re-activate silently
    // restores the wrong number.
    const priv = getPrivate(server);
    priv.config = makeConfig(collidingPair());
    priv.profile = null;
    collidingConnections();

    await priv.handleActivate(["gh"]);
    await priv.handleActivate(["gh_actions"]);
    const again = (await priv.handleActivate(["gh_actions"])).content[0].text;

    expect(again).toContain('"gh_actions" is already loaded with 1 tool.');
    expect(again).toContain('"list" flattens to gh_actions_list, already served by "gh"');
  });

  it("says nothing about collisions when no name collides", async () => {
    // The note is appended, never substituted, so a session without a
    // collision -- which is nearly all of them -- must read exactly as before.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ id: "1", namespace: "gh", name: "GitHub" }),
      makeServerConfig({ id: "2", namespace: "linear", name: "Linear" }),
    ]);
    priv.profile = null;
    vi.mocked(connectToUpstream)
      .mockResolvedValueOnce(makeConnection("gh", ["actions_list", "create_issue"]))
      .mockResolvedValueOnce(makeConnection("linear", ["list", "run"]));

    const first = (await priv.handleActivate(["gh"])).content[0].text;
    const second = (await priv.handleActivate(["linear"])).content[0].text;

    expect(first).toBe('Loaded "gh" — 2 tools: gh_actions_list, gh_create_issue');
    expect(second).toBe('Loaded "linear" — 2 tools: linear_list, linear_run');
  });

  it("the remedy it offers actually frees the name", async () => {
    // The message tells the model to unload the shadowing namespace. That is a
    // claim about yaw-mcp's own behaviour, so it is pinned: deactivate rebuilds
    // the routes, the name moves, and the re-activate reports the full set with
    // no collision note left.
    const priv = getPrivate(server);
    priv.config = makeConfig(collidingPair());
    priv.profile = null;
    collidingConnections();

    await priv.handleActivate(["gh"]);
    await priv.handleActivate(["gh_actions"]);
    await priv.handleDeactivate(["gh"]);

    expect(priv.toolRoutes.get("gh_actions_list")).toEqual({ namespace: "gh_actions", originalName: "list" });
    const freed = (await priv.handleActivate(["gh_actions"])).content[0].text;
    expect(freed).toBe('"gh_actions" is already loaded with 2 tools.');
  });

  it("caps the names it lists and says how many it left out", async () => {
    // Bounded output: the note rides on a message whose job is to stay small,
    // but a truncated list must not read as a complete one.
    const priv = getPrivate(server);
    priv.config = makeConfig(collidingPair());
    priv.profile = null;
    const bare = ["t1", "t2", "t3", "t4", "t5", "t6"];
    vi.mocked(connectToUpstream)
      .mockResolvedValueOnce(
        makeConnection(
          "gh",
          bare.map((t) => `actions_${t}`),
        ),
      )
      .mockResolvedValueOnce(makeConnection("gh_actions", bare));

    await priv.handleActivate(["gh"]);
    const loser = (await priv.handleActivate(["gh_actions"])).content[0].text;

    expect(loser).toContain('Loaded "gh_actions" — 0 tools: ');
    expect(loser).toContain('6 tools of "gh_actions" cannot be called');
    expect(loser).toContain('"t5" flattens to gh_actions_t5, already served by "gh"');
    expect(loser).not.toContain("gh_actions_t6,");
    expect(loser).toContain("; and 1 more.");
  });
});

describe("idle reaper vs in-flight tool calls", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    // The fixtures below seed idle counts from resolveIdleThreshold(), which
    // reads the real env: an exported value below the adaptive floor of 5 (or
    // at/above the ceiling of 50) would make these fail on that machine only.
    // 10 is DEFAULT_IDLE_CALL_THRESHOLD, i.e. what an unset env resolves to.
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "10");
    vi.stubEnv("MCP_CONNECT_IDLE_THRESHOLD", "");
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("does not disconnect a namespace with a call still in flight", async () => {
    const priv = getPrivate(server);
    priv.connections.set("gh", makeConnection("gh"));
    priv.connections.set("slack", makeConnection("slack"));
    priv.idleCallCounts.set("slack", resolveIdleThreshold() - 1);
    // slack is mid-call: killing it here rejects the user's own pending
    // callTool and then books the rejection against slack.
    priv.inflightCalls.set("slack", 1);

    await priv.trackUsageAndAutoDeactivate("gh");

    expect(priv.connections.has("slack")).toBe(true);
    expect(vi.mocked(disconnectFromUpstream)).not.toHaveBeenCalled();

    // Once the call drains, the next completion reaps it as usual.
    priv.inflightCalls.delete("slack");
    await priv.trackUsageAndAutoDeactivate("gh");
    expect(priv.connections.has("slack")).toBe(false);
  });

  it("re-checks the guard before each disconnect, not only when listing candidates", async () => {
    const priv = getPrivate(server);
    priv.connections.set("gh", makeConnection("gh"));
    priv.connections.set("b", makeConnection("b"));
    priv.connections.set("c", makeConnection("c"));
    // b and c both tick past the threshold on this one completion, so they
    // land in the same deactivation batch -- b first.
    priv.idleCallCounts.set("b", resolveIdleThreshold() - 1);
    priv.idleCallCounts.set("c", resolveIdleThreshold() - 1);

    vi.mocked(disconnectFromUpstream).mockImplementationOnce(async (conn: UpstreamConnection) => {
      expect(conn.config.namespace).toBe("b");
      // A tool call for c lands while b's transport is still closing. This is
      // real event-loop time, not a microtask -- the SDK's stdio close races
      // a 2s timer twice -- so the snapshot taken when the batch was built is
      // stale by the time c's turn comes up.
      priv.inflightCalls.set("c", 1);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await priv.trackUsageAndAutoDeactivate("gh");

    expect(priv.connections.has("b")).toBe(false);
    // Closing c here would reject the user's own pending callTool and then
    // book a 0.0 reliability hit against a server we killed ourselves.
    expect(priv.connections.has("c")).toBe(true);
    expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledTimes(1);

    // Once the call drains, the next completion reaps c as usual.
    priv.inflightCalls.delete("c");
    await priv.trackUsageAndAutoDeactivate("gh");
    expect(priv.connections.has("c")).toBe(false);
  });

  it("counts a live proxied call as in-flight for the duration of the call", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    const conn = makeConnection("gh", ["create_issue"]);
    let seenDuringCall: number | undefined;
    conn.client.callTool = vi.fn().mockImplementation(async () => {
      seenDuringCall = priv.inflightCalls.get("gh");
      return { content: [{ type: "text", text: "ok" }] };
    });
    priv.connections.set("gh", conn);
    priv.rebuildRoutes();

    await priv.handleToolCall("gh_create_issue", {});

    expect(seenDuringCall).toBe(1);
    // ...and the marker is released afterwards, not leaked.
    expect(priv.inflightCalls.has("gh")).toBe(false);
  });

  it("releases the in-flight marker on the error path too", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    const conn = makeConnection("gh", ["create_issue"]);
    conn.client.callTool = vi.fn().mockRejectedValue(new Error("transport closed"));
    priv.connections.set("gh", conn);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("gh_create_issue", {});
    expect(result.isError).toBe(true);
    expect(priv.inflightCalls.has("gh")).toBe(false);
  });
});

describe("read_tool honors the same policy gates as activate", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("refuses a profile-blocked server instead of spawning it", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "prod-db", name: "Prod DB" })]);
    priv.profile = { path: "/proj/.yaw-mcp/config.json", blocked: ["prod-db"] };

    const result = await priv.handleReadTool("prod-db", "query");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not allowed by the project profile");
    // The transient inspect path spawns the real command with its resolved
    // env (vault secrets included) -- a deny-listed server must never
    // reach it just because we disconnect afterwards.
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("refuses a server outside an allow-list profile", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.profile = { path: "/proj/.yaw-mcp/config.json", servers: ["slack"] };

    const result = await priv.handleReadTool("gh", "create_issue");

    expect(result.isError).toBe(true);
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("refuses a below-floor server under YAW_MCP_MIN_COMPLIANCE", async () => {
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", complianceGrade: "D" })]);

    const result = await priv.handleReadTool("gh", "create_issue");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Refused to load "gh"');
    expect(result.content[0].text).toContain("grade D");
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("still inspects an allowed, in-grade server", async () => {
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", complianceGrade: "A" })]);
    priv.profile = { path: "/proj/.yaw-mcp/config.json", servers: ["gh"] };
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

    const result = await priv.handleReadTool("gh", "create_issue");

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain("Tool: gh_create_issue");
  });

  it("withholds the schema of a denied tool on the already-loaded fast path", async () => {
    // A schema is an invitation to call, and read_tool's own output ends by
    // telling the model to invoke -- so handing one back for a tool the gate
    // will refuse sends it down a path that cannot work. The fast path returns
    // before any spawn, so this is the one place the refusal has to come from
    // the live tool list rather than from a transient connect.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.connections.set("gh", makeConnection("gh", ["create_issue", "delete_repo"]));
    priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_repo"] };

    const result = await priv.handleReadTool("gh", "delete_repo");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Its schema is withheld because a call would be refused");
    // REPLACES the schema rather than annotating it -- a refusal still
    // carrying the input contract would be the invitation it exists to remove.
    expect(result.content[0].text).not.toContain("Input schema");
    // Named in the gate's own words, so the model can say which file to edit.
    expect(result.content[0].text).toContain("/h/.yaw-mcp/config.json");
    // Per-tool, not per-server: the same server's allowed tool still reads.
    const allowed = await priv.handleReadTool("gh", "create_issue");
    expect(allowed.isError).toBeUndefined();
    expect(allowed.content[0].text).toContain("Input schema");
  });

  it("withholds it on the transient-connect path too, and still tears the child down", async () => {
    // The slow path only learns the tool is denied AFTER the transient spawn --
    // the upstream tool list is what resolves the name -- so the refusal
    // returns from inside the try block. Leaving the child behind would promote
    // "read a blocked tool" into "activate", which is the one thing this
    // meta-tool exists to avoid.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_repo"] };
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue", "delete_repo"]));

    const result = await priv.handleReadTool("gh", "delete_repo");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Its schema is withheld because a call would be refused");
    expect(result.content[0].text).not.toContain("Input schema");
    expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledTimes(1);
    // Transient means transient: the refusal must not leave the namespace
    // loaded, or the next read_tool would take the fast path on a session the
    // client never activated.
    expect(priv.connections.has("gh")).toBe(false);
  });
});

describe("per-tool filter rollback on a failed activation", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("drops the filter when the activation it was set for fails", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn ENOENT"));

    const result = await withoutRetryBackoff(() => priv.handleActivate(["gh"], undefined, ["foo"]));
    expect(result.isError).toBe(true);
    // A surviving filter would silently narrow a LATER successful load --
    // dispatch and the deferred path never touch toolFilters.
    expect(priv.toolFilters.has("gh")).toBe(false);
  });

  it("restores the previous filter rather than clearing it outright", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.toolFilters.set("gh", new Set(["create_issue"]));
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn ENOENT"));

    await withoutRetryBackoff(() => priv.handleActivate(["gh"], undefined, ["close_issue"]));

    expect([...(priv.toolFilters.get("gh") ?? [])]).toEqual(["create_issue"]);
  });

  it("leaves no filter behind for a namespace that isn't installed at all", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([]);

    const result = await priv.handleActivate(["ghost"], undefined, ["x"]);
    expect(result.isError).toBe(true);
    expect(priv.toolFilters.has("ghost")).toBe(false);
  });

  it("keeps the filter when the activation succeeds", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue", "close_issue"]));

    await priv.handleActivate(["gh"], undefined, ["create_issue"]);
    expect([...(priv.toolFilters.get("gh") ?? [])]).toEqual(["create_issue"]);
  });
});

describe("blockedTools deny gate", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  const withDeny = (priv: ReturnType<typeof getPrivate>, entries: string[], userPath?: string) => {
    priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: entries, ...(userPath ? { userPath } : {}) };
  };

  it("refuses a denied tool by name and names the file to edit", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["gh_delete_repo"]);

    const result = await priv.handleToolCall("gh_delete_repo", {});
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('Tool "gh_delete_repo" is blocked');
    expect(text).toContain("/h/.yaw-mcp/config.json");
    // The model is told to report the block, not to work around it -- a
    // refusal that only says "no" invites a shell command instead.
    expect(text).toContain("instead of routing around it");
  });

  it("brands the refusal as a routing fault so no upstream is blamed for it", async () => {
    // handleExec books a persisted 0.0 reliability outcome against the
    // upstream for any step result that is NOT branded, and routes stay
    // complete for a blocked tool -- so an unbranded refusal would punish a
    // healthy server for the user's own policy.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["gh_delete_repo"]);

    expect(isRoutingFaultResult(await priv.handleToolCall("gh_delete_repo", {}))).toBe(true);
  });

  it("refuses before the upstream is ever spawned", async () => {
    // The gate sits before the deferred-activation branch, which calls
    // activateOne and starts the configured command with its vault-resolved
    // env. Enforcement that arrives after the side effect is not
    // enforcement, so this asserts on connectToUpstream, not on the text.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.toolCache.set("gh", [{ name: "delete_repo" }]);
    withDeny(priv, ["gh_delete_repo"]);
    vi.mocked(connectToUpstream).mockClear();

    const result = await priv.handleToolCall("gh_delete_repo", {});
    expect(result.isError).toBe(true);
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("matches a trailing-star entry as a prefix, and nothing else", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "pg", name: "Postgres" })]);
    withDeny(priv, ["pg_drop_*"]);

    expect((await priv.handleToolCall("pg_drop_table", {})).isError).toBe(true);
    expect((await priv.handleToolCall("pg_drop_", {})).isError).toBe(true);
    const allowed = await priv.handleToolCall("pg_select", {});
    expect(String(allowed.content[0].text)).not.toContain("is blocked");
  });

  it("does not match a bare tool name across servers", async () => {
    // `<namespace>_<tool>` cannot be unambiguously re-split, since a
    // namespace may itself contain `_`. So a bare entry is read as
    // namespace `create`, tool `issue` -- and must not silently deny every
    // server's create_issue.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["create_issue"]);

    const result = await priv.handleToolCall("gh_create_issue", {});
    expect(String(result.content[0].text)).not.toContain("is blocked");
  });

  it("never blocks a meta-tool, even when one is listed", async () => {
    // The gate runs after every meta-tool branch on purpose: blocking one
    // would disable the surface the user manages the block with.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["mcp_connect_discover"]);

    const result = await priv.handleToolCall("mcp_connect_discover", {});
    expect(result.isError).toBeFalsy();
    expect(String(result.content[0].text)).not.toContain("is blocked");
  });

  it("names both files when the deny could have come from either scope", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["gh_delete_repo"], "/h/.yaw-mcp/global.json");

    const text = (await priv.handleToolCall("gh_delete_repo", {})).content[0].text;
    expect(text).toContain("whichever of");
    expect(text).toContain("blockedTools merges across scopes");
  });

  it("changes nothing when no deny is configured", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.profile = null;

    const result = await priv.handleToolCall("gh_delete_repo", {});
    expect(String(result.content[0].text)).not.toContain("is blocked");
  });

  it("annotates a blocked tool in the dormant list rather than hiding it", () => {
    // This list describes what the SERVER offers. A tool silently missing
    // from it reads as a yaw-mcp bug rather than as the user's own policy.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.toolCache.set("gh", [{ name: "create_issue" }, { name: "delete_repo" }]);
    withDeny(priv, ["gh_delete_repo"]);

    expect(priv.handleDiscover().content[0].text).toContain("known tools: create_issue, delete_repo [blocked]");
  });

  it("counts only the visible tools when the server is already loaded", async () => {
    // The fresh-connect path already filters, so the early return for an
    // already-connected server was the one place left reporting a count
    // tools/list does not carry -- inflated by exactly the tools the gate
    // would refuse if the model went and called one.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.connections.set("gh", makeConnection("gh", ["create_issue", "delete_repo"]));
    withDeny(priv, ["gh_delete_repo"]);

    const text = (await priv.handleActivate(["gh"])).content[0].text;
    expect(text).toContain("already loaded with 1 tool");
  });

  it("counts the tools filter too, not just the deny", async () => {
    // The sibling above covers the deny. A FILTER hides a tool from tools/list
    // just as completely -- the difference is what happens on a CALL -- and it
    // is installed by the same activate that lands on this early return, so
    // counting deny-only over-reported the surface of the call that had just
    // narrowed it. No deny here at all: the filter alone has to move the count.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.connections.set("gh", makeConnection("gh", ["create_issue", "list_prs"]));
    priv.profile = null;

    const text = (await priv.handleActivate(["gh"], undefined, ["create_issue"])).content[0].text;
    expect(text).toContain("already loaded with 1 tool");
  });

  it("withholds a denied tool from the advertised tools/list", async () => {
    // The other half of the gate, from the SERVER side. setupHandlers passes
    // isToolDenied into buildToolList as its deny predicate, so a denied tool
    // never reaches the client's catalog at all. Dropping that argument
    // re-advertises a tool every call to which is refused, which reads as a
    // broken server rather than as the user's own policy.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue", "delete_repo"]));
    withDeny(priv, ["gh_delete_repo"]);
    // Gateway is the default exposure and the one this wiring has to hold
    // under; an exported YAW_MCP_TOOL_EXPOSURE would otherwise decide which
    // buildToolList branch the assertion lands on.
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "");
    try {
      await priv.handleToolCall("mcp_connect_activate", { server: "gh" });

      expect(await listedUpstreamToolNames(priv)).toEqual(["gh_create_issue"]);
      // Hidden, not unrouted -- the comment at the call site is explicit that
      // the route survives, so calling the name lands on the block message
      // instead of "Unknown tool", which reads as a typo.
      expect(priv.toolRoutes.has("gh_delete_repo")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("counts filter AND deny against the raw upstream total in discover", async () => {
    // `exposed` is visibleTools (in the filter, not denied) while `total` stays
    // the raw upstream count, so the suffix reads K of N. The two sibling tests
    // each populate only ONE of the maps -- the filter test carries no deny,
    // and the deny test runs against a dormant server that has no filter -- so
    // the conjunction itself was never exercised. Counting either half alone
    // reports 3 here.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["a", "b", "c", "d"]));
    withDeny(priv, ["gh_c"]);

    await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["a", "b", "c"] });

    const text = priv.handleDiscover().content[0].text;
    expect(text).toContain("loaded (2 tools) (filtered: 2 of 4)");
    expect(text).toContain("1 loaded in this session, 2 tools in context");
    // And the number is not merely internally consistent: it is what tools/list
    // actually carries, which is the claim the count exists to make.
    expect(await listedUpstreamToolNames(priv)).toEqual(["gh_a", "gh_b"]);
  });

  it("reports a load whose deny covers every tool as a 0-tool success", async () => {
    // Activation genuinely succeeded: the child spawned, the connection is
    // registered, it holds a cap slot and the namespace is advertised -- there
    // is simply nothing left to advertise. The message renders from
    // visibleTools, so it counts and names none. Pinned verbatim, dangling
    // separator included, because that empty list is the ONLY signal the model
    // gets that the load was a no-op; a future message that explains the deny
    // should fail here and be re-pinned rather than drift unnoticed.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["gh_*"]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo", "bar"]));

    const result = await priv.handleActivate(["gh"]);

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe('Loaded "gh" — 0 tools: ');
    // Not rolled back: the cap slot and the child are really spent.
    expect(priv.connections.has("gh")).toBe(true);
    expect(priv.sessionActivated.has("gh")).toBe(true);
    // ...and the advertised surface agrees with the count it just reported.
    expect(await listedUpstreamToolNames(priv)).toEqual([]);
  });

  it("refuses an exec pipeline before any step runs", () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["gh_delete_repo"]);

    return priv
      .handleExec({
        steps: [
          { id: "s1", tool: "gh_list_repos", args: {} },
          { id: "s2", tool: "gh_delete_repo", args: {} },
        ],
      })
      .then((result: { isError?: boolean; content: Array<{ text: string }> }) => {
        expect(result.isError).toBe(true);
        const text = result.content[0].text;
        expect(text).toContain('step "s2"');
        expect(text).toContain("no step ran.");
        // Plain text, not the {ok, failedStep, partial} envelope: the SHAPE
        // is the phase marker, and a preflight refusal borrowing the
        // envelope would assert the pipeline ran.
        expect(text).not.toContain("partial");
      });
  });

  it("reports the meta-tool refusal for a step that is both a meta-tool and denied", () => {
    // Ordering contract: what makes a step illegal is the tool it names.
    // Meta-tools are unblockable at the gate, so a "blocked" message here
    // would describe a refusal that could never happen.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    withDeny(priv, ["mcp_connect_exec"]);

    return priv
      .handleExec({ steps: [{ id: "s1", tool: "mcp_connect_exec", args: {} }] })
      .then((result: { content: Array<{ text: string }> }) => {
        expect(result.content[0].text).toContain("cannot be called from exec");
        expect(result.content[0].text).not.toContain("blockedTools");
      });
  });
});

describe("discover cache invalidation", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("a failed activation invalidates the memoized discover body", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

    const first = priv.handleDiscover();
    expect(first.content[0].text).not.toContain("last activation failed");

    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn ENOENT"));
    await withoutRetryBackoff(() => priv.activateOne("gh"));

    // Same cache key, still inside the 3s TTL -- but the failure warning
    // must show up. This is the exact "discover, failed activate, discover
    // again" sequence the cache comment names as its motivating case.
    const second = priv.handleDiscover();
    expect(second.content[0].text).toContain("last activation failed");
  });
});

describe("shutdown drains and refuses activations", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  it("refuses a new activation once shutdown has started", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    await server.shutdown();

    const result = await priv.activateOne("gh");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("shutting down");
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("waits for an in-flight activation and disconnects what it registered", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);

    let resolveConnect: (conn: UpstreamConnection) => void = () => {};
    vi.mocked(connectToUpstream).mockReturnValueOnce(
      new Promise<UpstreamConnection>((r) => {
        resolveConnect = r;
      }),
    );
    const activation = priv.activateOne("gh");

    const shutdownPromise = server.shutdown();
    // The child finishes its handshake AFTER shutdown started. The drain is
    // what gives runActivateOne's post-handshake gate time to close it
    // before the process exits; without either, the connection lands in a
    // map nobody will ever disconnect.
    resolveConnect(makeConnection("gh", ["create_issue"]));
    await Promise.all([activation, shutdownPromise]);

    expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledTimes(1);
    expect(priv.connections.size).toBe(0);
  });

  it("closes a handshake that outlives the drain instead of registering it", async () => {
    vi.useFakeTimers();
    try {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);

      let resolveConnect: (conn: UpstreamConnection) => void = () => {};
      vi.mocked(connectToUpstream).mockReturnValueOnce(
        new Promise<UpstreamConnection>((r) => {
          resolveConnect = r;
        }),
      );
      const activation = priv.activateOne("gh");

      // The drain gives up at SHUTDOWN_DRAIN_MS and shutdown() clears the map.
      const shutdownPromise = server.shutdown();
      await vi.advanceTimersByTimeAsync(2000);
      await shutdownPromise;
      expect(priv.connections.size).toBe(0);

      // NOW the cold npx handshake comes back -- into a server that is done.
      // Registering it left a live child in a map nothing reads again, and
      // yaw-mcp exited without ever closing its transport.
      const late = makeConnection("gh", ["create_issue"]);
      resolveConnect(late);
      const result = await activation;

      expect(result.ok).toBe(false);
      expect(result.message).toContain("shutting down");
      expect(priv.connections.size).toBe(0);
      expect(vi.mocked(disconnectFromUpstream)).toHaveBeenCalledWith(late);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses to spawn the retry when shutdown latches during the retry sleep", async () => {
    // Timers only: Date stays real, exactly as withoutRetryBackoff does.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
      vi.mocked(connectToUpstream).mockRejectedValueOnce(new Error("spawn ENOENT"));

      const activation = priv.activateOne("gh");
      // Attempt 1 has failed and runActivateOne is parked on its retry sleep
      // (the only pending timer) -- the window a SIGTERM lands in. The
      // wrapper's pre-spawn gate is behind us; only a gate INSIDE the loop
      // can stop the retry from spawning a child behind the latch.
      await until(() => vi.mocked(connectToUpstream).mock.calls.length === 1 && vi.getTimerCount() > 0);

      const shutdownPromise = server.shutdown();
      // Fires the retry sleep first, then the bounded drain.
      await vi.advanceTimersByTimeAsync(5000);
      const result = await activation;
      await shutdownPromise;

      expect(result.ok).toBe(false);
      expect(result.message).toContain("shutting down");
      // Exactly the failed first attempt: nothing was spawned after the latch.
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
      expect(priv.connections.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a vault prompt answered after the latch, and opens no browser for it", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    // The user answers the vault prompt's consent dialog AFTER shutdown
    // latched. The modal is a round-trip of up to 60s, so this is the common
    // shape of a SIGTERM mid-prompt. The prompt path calls runActivateOne
    // directly and never passes activateOne's gate, so the refusal has to
    // come from inside it: nothing may be spawned, and -- now that a yes
    // opens the masked-entry page in a browser -- no tab may be launched
    // onto a page shutdown() has already closed.
    priv.server.elicitInput = vi.fn().mockImplementation(async () => {
      priv.shuttingDown = true;
      return { action: "accept" };
    });
    const close = vi.fn();
    priv.openSecretPage = vi.fn(async () => ({
      url: `http://127.0.0.1:5555/${"e".repeat(64)}`,
      elicitationId: "elicit-latched",
      // Never settles on its own: a page nobody submits.
      result: new Promise(() => {}),
      close,
    }));
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    vi.mocked(connectToUpstream).mockRejectedValueOnce(
      new VaultPassphraseRequiredError("vault locked", "gh", ["GITHUB_TOKEN"], "missing"),
    );

    try {
      const result = await withoutRetryBackoff(() => priv.activateOne("gh"));

      // Prove the prompt ran, so the single connect below is the refused
      // path and not one that never prompted at all.
      expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("shutting down");
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
      expect(priv.connections.size).toBe(0);
      expect(priv.openBrowser).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
      expect(priv.secretEntryPages.size).toBe(0);
      // Not the server's fault, and not worth a dispatch penalty in a
      // session that is ending.
      expect(priv.activationFailures.size).toBe(0);
    } finally {
      // This describe has no afterEach; shutdown() is what clears the
      // module-level session passphrase, had one been installed.
      await server.shutdown();
      clearSessionVaultPassphrase();
    }
  });

  it("refuses a vault prompt whose page was still being opened when the latch went down", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "accept" });
    // shutdown() sweeps the open pages synchronously. A page that is still
    // starting when it does joins the set afterwards, so the sweep never sees
    // it: the prompt path has to notice the latch itself, or the page sits
    // listening until its TTL with nobody to close it.
    const close = vi.fn();
    priv.openSecretPage = vi.fn(async () => {
      priv.shuttingDown = true;
      return {
        url: `http://127.0.0.1:5555/${"d".repeat(64)}`,
        elicitationId: "elicit-late-page",
        result: new Promise(() => {}),
        close,
      };
    });
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    vi.mocked(connectToUpstream).mockRejectedValueOnce(
      new VaultPassphraseRequiredError("vault locked", "gh", ["GITHUB_TOKEN"], "missing"),
    );

    try {
      const result = await withoutRetryBackoff(() => priv.activateOne("gh"));

      expect(result.ok).toBe(false);
      expect(result.message).toContain("shutting down");
      // No dialog for a session that is ending, no browser, and the page
      // closed by the path that opened it.
      expect(priv.server.elicitInput).not.toHaveBeenCalled();
      expect(priv.openBrowser).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalled();
      expect(priv.secretEntryPages.size).toBe(0);
      expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
    } finally {
      await server.shutdown();
      clearSessionVaultPassphrase();
    }
  });

  it("closes the save path so a late scheduleStateSave cannot write after the final flush", async () => {
    const priv = getPrivate(server);
    // Stand in for a start() that hydrated state. The flush itself is
    // stubbed so nothing touches ~/.yaw-mcp/state.json.
    priv.persistenceReady = true;
    priv.flushStateSave = vi.fn().mockResolvedValue(undefined);

    await server.shutdown();
    expect(priv.flushStateSave).toHaveBeenCalledTimes(1);

    // A fire-and-forget refineRewardInBackground (or a tool call an embedded
    // host lets finish) landing now must not re-arm the debounce: that timer
    // would write state.json after the flush shutdown() promised was final.
    priv.scheduleStateSave();
    expect(priv.persistenceReady).toBe(false);
    expect(priv.stateSaveTimer).toBeNull();
  });

  describe("flushStateSave re-arms a deferred save only when a retry can help", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "yaw-mcp-flush-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    async function flushAgainst(target: string): Promise<unknown> {
      const priv = getPrivate(server);
      priv.persistenceReady = true;
      priv.stateSync = new StateSync(
        { exportCurrent: () => ({ learning: {}, packHistory: [], toolCache: {} }), applyMerged: () => {} },
        { filePath: target, lock: { lockWaitMs: 200 } },
      );
      const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await priv.flushStateSave();
        return priv.stateSaveTimer;
      } finally {
        spy.mockRestore();
        if (priv.stateSaveTimer) clearTimeout(priv.stateSaveTimer);
        priv.stateSaveTimer = null;
        priv.persistenceReady = false;
      }
    }

    it("does not reschedule while state.json is a newer yaw-mcp's file", async () => {
      // Written mid-session: every save defers for as long as it stays, so a
      // re-armed debounce would take the lock and re-read it every second.
      const file = join(dir, "state.json");
      writeFileSync(
        file,
        JSON.stringify({ version: STATE_SCHEMA_VERSION + 1, savedAt: 1, learning: {}, packHistory: [] }),
        "utf8",
      );
      expect(await flushAgainst(file)).toBeNull();
    });

    it("still reschedules a transient deferral (state.json exists but cannot be read)", async () => {
      // A directory where the file should be: EISDIR, the same "exists but
      // could not be read" class as a win32 EBUSY.
      const asDir = join(dir, "state-as-dir.json");
      mkdirSync(asDir);
      expect(await flushAgainst(asDir)).not.toBeNull();
    });

    it("backs the unreadable retry off instead of re-reading every second, and resets once a save lands", async () => {
      // EISDIR never clears: a fixed one-second re-arm would take the lock and
      // retry the read every second until exit.
      const target = join(dir, "state.json");
      mkdirSync(target);
      const priv = getPrivate(server);
      priv.persistenceReady = true;
      priv.stateSync = new StateSync(
        { exportCurrent: () => ({ learning: {}, packHistory: [], toolCache: {} }), applyMerged: () => {} },
        { filePath: target, lock: { lockWaitMs: 200 } },
      );
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const timerSpy = vi.spyOn(globalThis, "setTimeout");
      const armedDelay = (): unknown => {
        const call = timerSpy.mock.calls.at(-1);
        return call?.[1];
      };
      try {
        const delays: unknown[] = [];
        for (let i = 0; i < 4; i++) {
          await priv.flushStateSave();
          expect(priv.stateSaveTimer).not.toBeNull();
          delays.push(armedDelay());
        }
        expect(delays).toEqual([1000, 2000, 4000, 8000]);

        // Capped: a long-lived bad path settles at one retry a minute.
        priv.stateSaveBackoffMs = 60_000;
        await priv.flushStateSave();
        expect(armedDelay()).toBe(60_000);

        // A record call while backed off keeps the backed-off wait.
        priv.scheduleStateSave();
        expect(armedDelay()).toBe(60_000);

        // The file reads again: the save lands and the next one is a plain
        // debounce.
        rmSync(target, { recursive: true, force: true });
        await priv.flushStateSave();
        expect(priv.stateSaveBackoffMs).toBe(0);
        priv.scheduleStateSave();
        expect(armedDelay()).toBe(1000);
      } finally {
        timerSpy.mockRestore();
        errSpy.mockRestore();
        if (priv.stateSaveTimer) clearTimeout(priv.stateSaveTimer);
        priv.stateSaveTimer = null;
        priv.stateSaveBackoffMs = 0;
        priv.persistenceReady = false;
      }
    });

    it("drops a leftover unreadable backoff on a PENDING save, so a lock miss is not retried a minute later", async () => {
      // "pending" is the lock-wait / write-failure class, never the unreadable
      // re-read, so a backoff a PAST unreadable stretch earned is stale here.
      // Carried into this branch it gates the retry: a transient hold on the
      // lock would wait up to STATE_SAVE_BACKOFF_MAX_MS (60s). Red against the
      // code that reset only on "saved" -- this flushes a fake, which returns
      // at once, so the disagreement is the reset, not the 60s the lock spent.
      const priv = getPrivate(server);
      priv.persistenceReady = true;
      // The fake stands in for StateSync's own outcome, so the pending branch
      // is reached without racing a real lock holder for ~a minute.
      priv.stateSync = { saveWithOutcome: async () => "pending" };
      priv.stateSaveBackoffMs = 60_000;
      const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const timerSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        await priv.flushStateSave();
        expect(priv.stateSaveBackoffMs).toBe(0);
        expect(priv.stateSaveTimer).not.toBeNull();
        expect(timerSpy.mock.calls.at(-1)?.[1]).toBe(1000);
      } finally {
        timerSpy.mockRestore();
        errSpy.mockRestore();
        if (priv.stateSaveTimer) clearTimeout(priv.stateSaveTimer);
        priv.stateSaveTimer = null;
        priv.stateSaveBackoffMs = 0;
        priv.persistenceReady = false;
      }
    });
  });

  it("gives up on a hanging activation instead of outliving the force-exit timer", async () => {
    vi.useFakeTimers();
    try {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);

      // A cold npx handshake that never comes back. upstream.ts would give up
      // after a 15s connect timeout retried once -- already well past the 10s
      // force-exit timer in index.ts, which exits(1) instead of 0.
      vi.mocked(connectToUpstream).mockReturnValueOnce(new Promise<UpstreamConnection>(() => {}));
      void priv.activateOne("gh");
      expect(priv.activationInflight.has("gh")).toBe(true);

      let done = false;
      const shutdownPromise = server.shutdown().then(() => {
        done = true;
      });

      // Nothing can settle the activation, so only the drain budget elapsing
      // lets shutdown() through -- and it must elapse well inside 10s.
      await vi.advanceTimersByTimeAsync(1999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await shutdownPromise;
      expect(done).toBe(true);

      // We tore down without it: the activation is still hung.
      expect(priv.activationInflight.has("gh")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears session-elicited credentials, as the field contract promises", async () => {
    const priv = getPrivate(server);
    priv.elicitedEnv.set("gh", { GITHUB_TOKEN: "ghp_secret" });

    await server.shutdown();

    expect(priv.elicitedEnv.size).toBe(0);
  });
});

describe("resolveToolExposure", () => {
  // stubEnv / unstubAllEnvs like the rest of the file, rather than a
  // hand-rolled save at COLLECTION time (which snapshots before any other
  // suite has run) and a restore in afterEach.
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to gateway when unset or blank", () => {
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", undefined);
    expect(resolveToolExposure()).toBe("gateway");
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "   ");
    expect(resolveToolExposure()).toBe("gateway");
  });

  it("honors an explicit full opt-out, case-insensitively", () => {
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "FULL");
    expect(resolveToolExposure()).toBe("full");
  });

  it("honors an explicit lite for any client", () => {
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", " Lite ");
    expect(resolveToolExposure()).toBe("lite");
    expect(resolveToolExposure({ name: "claude-code" })).toBe("lite");
  });

  it("defaults to lite when the client identifies as typed-cli, gateway for anyone else", () => {
    // typed-cli inlines every advertised tool into every request and has no
    // deferred loading; its yaw-mcp entry usually comes from ~/.claude.json,
    // which it cannot add an env var to, so clientInfo is the only signal.
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "");
    expect(resolveToolExposure({ name: "typed-cli" })).toBe("lite");
    expect(resolveToolExposure({ name: "claude-code" })).toBe("gateway");
    expect(resolveToolExposure({ name: undefined })).toBe("gateway");
    expect(resolveToolExposure(undefined)).toBe("gateway");
    // Exact match: a near-name is not a client anyone measured.
    expect(resolveToolExposure({ name: "typed-cli-fork" })).toBe("gateway");
    expect(resolveToolExposure({ name: "Typed-CLI" })).toBe("gateway");
  });

  it("lets an explicit env value win over the typed-cli default, in every direction", () => {
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "gateway");
    expect(resolveToolExposure({ name: "typed-cli" })).toBe("gateway");
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "full");
    expect(resolveToolExposure({ name: "typed-cli" })).toBe("full");
  });

  it("falls back to the CLIENT's default on an unrecognized value, and the warning names it", () => {
    // Same recoverable direction as the gateway case below, one step
    // further for typed-cli: the smaller surface for THIS client is lite.
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as never);
    try {
      vi.stubEnv("LOG_LEVEL", "");
      vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "litee");
      expect(resolveToolExposure({ name: "typed-cli" })).toBe("lite");
      const warn = written.find((l) => l.includes('"raw":"litee"'));
      expect(warn).toBeDefined();
      expect(warn).toContain('using \\"lite\\"');
    } finally {
      stderr.mockRestore();
    }
  });

  it("falls back to gateway on an unrecognized value, not to the full surface", () => {
    // A typo must not silently restore the ~27,000-token catalog; failing
    // toward the smaller surface is the recoverable direction.
    // LOG_LEVEL=error mutes the once-per-bad-value warn this path emits --
    // an expected diagnostic should not print into the suite's own output.
    vi.stubEnv("LOG_LEVEL", "error");
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "gatway");
    expect(resolveToolExposure()).toBe("gateway");
  });

  it("warns once per distinct bad value, not once per call", () => {
    // This resolver runs from all three list handlers, so an unconditional
    // warn is three lines per client refresh and three more after every
    // list_changed notification -- noise an operator learns to skim past.
    // Keyed on the VALUE, so swapping one typo for another is still reported.
    const written: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    }) as never);
    try {
      // Matched on the structured `raw` field, not on the message: the line is
      // JSON, so the quotes the message puts around the value arrive escaped.
      const warnsFor = (value: string) =>
        written.filter((l) => l.includes("unrecognized YAW_MCP_TOOL_EXPOSURE") && l.includes(`"raw":"${value}"`));

      vi.stubEnv("LOG_LEVEL", "");
      vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "gatewya");
      resolveToolExposure();
      resolveToolExposure();
      expect(warnsFor("gatewya")).toHaveLength(1);

      vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "fulll");
      resolveToolExposure();
      expect(warnsFor("fulll")).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("session activation lifetime (gateway mode)", () => {
  let server: ConnectServer;
  beforeEach(() => {
    vi.clearAllMocks();
    // Gateway is the DEFAULT exposure, so the tests below read the real
    // tools/list handler (listedUpstreamToolNames) with the env left blank
    // rather than re-implementing the handler's buildToolList call with a
    // hardcoded "gateway". That is what puts resolveToolExposure() and
    // this.sessionActivated under test instead of around it.
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "");
    server = new ConnectServer();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("advertises a namespace only after an explicit activate", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo"]));
    expect(await listedUpstreamToolNames(priv)).toEqual([]);
    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    expect(await listedUpstreamToolNames(priv)).toEqual(["gh_foo"]);
  });

  it("stops advertising it after deactivate", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo"]));
    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    expect(await listedUpstreamToolNames(priv)).toEqual(["gh_foo"]);
    await priv.handleToolCall("mcp_connect_deactivate", { server: "gh" });
    expect(await listedUpstreamToolNames(priv)).toEqual([]);
  });

  it("clears activation when the idle reaper unloads the namespace", async () => {
    // The regression: the reaper cleared toolFilters but not sessionActivated,
    // so a later DISPATCH-driven reload re-advertised a namespace the client
    // had never asked for.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo"]));
    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    expect(priv.sessionActivated.has("gh")).toBe(true);

    // Drive the real reaper: trackUsageAndAutoDeactivate unloads namespaces
    // whose idle-call count is past the adaptive threshold.
    priv.idleCallCounts.set("gh", 9999);
    await priv.trackUsageAndAutoDeactivate("other");
    expect(priv.connections.has("gh")).toBe(false);
    expect(priv.sessionActivated.has("gh")).toBe(false);
  });

  it("does not advertise a namespace that failed to activate", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    // Persistent, not Once: runActivateOne retries a failed spawn, and a
    // retry handed the reset mock's undefined fails on a shape production
    // never produces rather than on a spawn failure.
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("nope"));
    await withoutRetryBackoff(() => priv.handleToolCall("mcp_connect_activate", { server: "gh" }));
    expect(connectToUpstream).toHaveBeenCalledTimes(2);
    expect(priv.sessionActivated.has("gh")).toBe(false);
    expect(await listedUpstreamToolNames(priv)).toEqual([]);
  });
});

describe("gateway activation contract (what a client observes)", () => {
  let server: ConnectServer;
  beforeEach(() => {
    vi.clearAllMocks();
    // Same reason as the sibling describe: drive the REAL tools/list handler
    // (listTools) at the default exposure. The local `list()` helper this
    // replaced was a verbatim copy of the sibling's `listed()` minus the name
    // mapping, and neither exercised resolveToolExposure().
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "");
    server = new ConnectServer();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("serves only the meta-tools before any activation", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    const names = (await listTools(priv)).map((t) => t.name);
    expect(names.every((n) => n.startsWith("mcp_connect_"))).toBe(true);
    expect(names.length).toBeGreaterThan(0);
  });

  it("replaces nothing with a placeholder: an activated tool carries its REAL schema", async () => {
    // The deferred placeholder is {type:object, properties:{}, additionalProperties:true}.
    // A client that activated a server must get the upstream's actual contract,
    // or it validates arguments against a schema that accepts anything.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo"]));
    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    const foo = (await listTools(priv)).find((t) => t.name === "gh_foo");
    expect(foo?.inputSchema).toEqual({ type: "object" });
    expect(foo?.inputSchema).not.toHaveProperty("additionalProperties");
  });

  it("notifies list_changed on activate, so a client refreshes without polling", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    const spy = vi.spyOn(priv.server, "sendToolListChanged").mockResolvedValue(undefined);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo"]));
    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    expect(spy).toHaveBeenCalled();
  });

  it("keeps a route to an unadvertised tool, so dispatch can still reach it", async () => {
    // The guarantee that makes withholding the catalog safe. Both halves now
    // run against the SERVER's own state: the config is installed and
    // rebuildRoutes() populates this.toolRoutes, instead of calling proxy.ts
    // directly with a hand-built list while the server knew about no servers
    // at all -- under which tools/list could not have contained the tool
    // under ANY exposure, so the negative half proved nothing.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "tailscale" })]);
    priv.toolCache.set("tailscale", [{ name: "status" }]);
    priv.rebuildRoutes();
    expect(priv.toolRoutes.has("tailscale_status")).toBe(true);
    expect((await listTools(priv)).some((t) => t.name === "tailscale_status")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Downstream client bridge threading -- every connectToUpstream call site must
// hand over the bridge that forwards elicitation/sampling/roots to the REAL
// downstream client via this.server. Without it, upstream.ts declares
// `capabilities: {}` and the SDK refuses those requests for proxied servers
// even when the downstream client supports all three.
// ---------------------------------------------------------------------------

describe("downstream client bridge", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("threads a bridge into activation connects that reads capabilities and forwards elicitation/sampling/roots off this.server", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

    await priv.handleActivate(["gh"]);

    const bridge = vi.mocked(connectToUpstream).mock.calls[0][3] as DownstreamClientBridge;
    expect(bridge).toBeDefined();

    // The bridge reads LAZILY off this.server, so stubs installed after the
    // connect still answer -- mirroring "the declaration is only known after
    // the downstream initialize".
    const caps = { elicitation: { form: {} }, sampling: {}, roots: { listChanged: true } };
    priv.server.getClientCapabilities = () => caps;
    expect(bridge.getClientCapabilities()).toBe(caps);

    const elicitResult = { action: "accept", content: { TOKEN: "x" } };
    priv.server.elicitInput = vi.fn().mockResolvedValue(elicitResult);
    const elicitParams = { message: "m", requestedSchema: { type: "object", properties: {} } } as any;
    await expect(bridge.elicitInput(elicitParams, {})).resolves.toBe(elicitResult);
    expect(priv.server.elicitInput).toHaveBeenCalledWith(elicitParams, {});

    const sampleResult = { model: "m", role: "assistant", content: { type: "text", text: "ok" } };
    priv.server.createMessage = vi.fn().mockResolvedValue(sampleResult);
    const sampleParams = { messages: [], maxTokens: 8 } as any;
    await expect(bridge.createMessage(sampleParams, {})).resolves.toBe(sampleResult);
    expect(priv.server.createMessage).toHaveBeenCalledWith(sampleParams, {});

    const rootsResult = { roots: [{ uri: "file:///repo" }] };
    priv.server.listRoots = vi.fn().mockResolvedValue(rootsResult);
    await expect(bridge.listRoots(undefined, {})).resolves.toBe(rootsResult);
    expect(priv.server.listRoots).toHaveBeenCalledWith(undefined, {});

    // A downstream rejection surfaces verbatim -- no invented default.
    priv.server.elicitInput = vi.fn().mockRejectedValue(new Error("client declined"));
    await expect(bridge.elicitInput(elicitParams)).rejects.toThrow("client declined");
  });

  it("withoutSchemaIds returns the same object when the params carry no requestedSchema", () => {
    const noSchema = { message: "m" };
    expect(withoutSchemaIds(noSchema)).toBe(noSchema);
  });

  it("withoutSchemaIds drops a root-only $id and leaves properties untouched", () => {
    const props = { a: { type: "string" } };
    const out = withoutSchemaIds({ message: "m", requestedSchema: { $id: "x:y", type: "object", properties: props } });
    expect(out.requestedSchema).toEqual({ type: "object", properties: props });
    expect((out.requestedSchema as { properties: unknown }).properties).toBe(props);
  });

  it("withoutSchemaIds drops a nested $id (a multi-select field's items) and makes it compile", async () => {
    const schema = {
      type: "object",
      properties: { tags: { type: "array", items: { $id: "my_tag:item", enum: ["a", "b"] } } },
    };
    const out = withoutSchemaIds({ message: "m", requestedSchema: schema });
    expect(out.requestedSchema).toEqual({
      type: "object",
      properties: { tags: { type: "array", items: { enum: ["a", "b"] } } },
    });
    const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/server/validators/ajv");
    const v = new AjvJsonSchemaValidator();
    expect(() => v.getValidator(schema)).toThrow();
    expect(v.getValidator(out.requestedSchema as typeof schema)({ tags: ["a"] }).valid).toBe(true);
  });

  it("withoutSchemaIds drops $id inside oneOf / anyOf option lists (titled enums)", () => {
    const single = {
      type: "string",
      oneOf: [
        { const: "a", title: "A", $id: "opt:a" },
        { const: "b", title: "B" },
      ],
    };
    const multi = {
      type: "array",
      items: {
        anyOf: [
          { const: "x", title: "X", $id: "opt:x" },
          { const: "y", title: "Y" },
        ],
      },
    };
    const out = withoutSchemaIds({
      message: "m",
      requestedSchema: { type: "object", properties: { single, multi } },
    });
    expect(out.requestedSchema).toEqual({
      type: "object",
      properties: {
        single: {
          type: "string",
          oneOf: [
            { const: "a", title: "A" },
            { const: "b", title: "B" },
          ],
        },
        multi: {
          type: "array",
          items: {
            anyOf: [
              { const: "x", title: "X" },
              { const: "y", title: "Y" },
            ],
          },
        },
      },
    });
    // The option that had no $id is kept as the same object.
    const props = (out.requestedSchema as any).properties;
    expect(props.single.oneOf[1]).toBe(single.oneOf[1]);
    expect(props.multi.items.anyOf[1]).toBe(multi.items.anyOf[1]);
  });

  it("withoutSchemaIds returns the same object for a deep schema with no $id", () => {
    const params = {
      message: "m",
      requestedSchema: {
        type: "object",
        properties: {
          single: { type: "string", oneOf: [{ const: "a", title: "A" }] },
          multi: { type: "array", items: { anyOf: [{ const: "x", title: "X" }] } },
          tags: { type: "array", items: { type: "string", enum: ["a"] } },
        },
      },
    };
    expect(withoutSchemaIds(params)).toBe(params);
  });

  it("withoutSchemaIds keeps sibling fields as the same objects when a nested $id is dropped", () => {
    const other = { type: "string", title: "Other" };
    const out = withoutSchemaIds({
      message: "m",
      requestedSchema: {
        type: "object",
        properties: { tags: { type: "array", items: { $id: "my_tag:item", type: "string", enum: ["a"] } }, other },
      },
    });
    expect((out.requestedSchema as any).properties.other).toBe(other);
    expect((out.requestedSchema as any).properties.tags.items).toEqual({ type: "string", enum: ["a"] });
  });

  it("withoutSchemaIds keeps a property named $id and an $id inside instance data", () => {
    const schema = {
      type: "object",
      properties: {
        $id: { type: "string", default: "x" },
        pick: { type: "object", const: { $id: "data" }, default: { $id: "data" } },
      },
    };
    const params = { message: "m", requestedSchema: schema };
    expect(withoutSchemaIds(params)).toBe(params);
  });

  it("threads the same bridge into the transient read_tool connect", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));
    vi.mocked(disconnectFromUpstream).mockResolvedValue(undefined);

    await priv.handleReadTool("gh", "create_issue", undefined);

    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(connectToUpstream).mock.calls[0][3]).toBe(priv.clientBridge);
  });
});

describe("resolveIdleThreshold strict parse + clamp notice", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("rejects a prefix-parsable value instead of silently shrinking the threshold", () => {
    // Number.parseInt("1e2", 10) is 1 -- one non-matching call would have
    // reaped every other server. server-cap.ts was hardened to a strict
    // digit run for the same reason; this is the matching guard.
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "1e2");
    expect(resolveIdleThreshold()).toBe(DEFAULT_IDLE_CALL_THRESHOLD);
  });

  it("rejects a trailing-garbage value rather than honoring its numeric prefix", () => {
    // parseInt("20abc") === 20, which is NOT the default -- so this case
    // pins the strict parse rather than coinciding with the fallback.
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "20abc");
    expect(resolveIdleThreshold()).toBe(DEFAULT_IDLE_CALL_THRESHOLD);
  });

  it("still honors a clean digit run, with surrounding whitespace trimmed", () => {
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", " 25 ");
    expect(resolveIdleThreshold()).toBe(25);
  });

  it("warns that a baseline above the adaptive ceiling will be clamped", () => {
    // log() drops warn-level lines before they reach stderr when the level
    // (YAW_MCP_LOG_LEVEL, else LOG_LEVEL) is `error`, so an operator shell
    // exporting that turns this red for reasons that have nothing to do with
    // the clamp. Pin the level the assertion needs.
    vi.stubEnv("LOG_LEVEL", "warn");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      if (typeof chunk === "string") writes.push(chunk);
      return true;
    });
    // 137 is deliberately a value no other case in this file uses: the warn
    // latch is keyed on the configured value, so a fresh number always
    // produces the line regardless of test order.
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "137");

    expect(resolveIdleThreshold()).toBe(137);
    const warned = writes.filter((w) => w.includes("above the adaptive ceiling"));
    expect(warned.length).toBe(1);
    expect(JSON.parse(warned[0].trim()).effectiveMax).toBe(50);

    // Same value again: latched, so the reaper's per-call resolution cannot
    // turn this into per-call log spam.
    resolveIdleThreshold();
    expect(writes.filter((w) => w.includes("above the adaptive ceiling")).length).toBe(1);
  });
});

describe("failed prewarm releases its namespace claim", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("removes the namespace from prewarmNamespaces when the activation fails", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    // Persistent rejection: runActivateOne retries once internally.
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn ENOENT"));

    await withoutRetryBackoff(() => priv.prewarmDormantServers());

    // The claim exists to stop prewarm tearing down a connection an explicit
    // activate took over. A FAILED prewarm owns no connection, so leaving the
    // claim behind tells any later reader (a second prewarm pass) that
    // prewarm still holds this namespace.
    expect(priv.prewarmNamespaces.has("gh")).toBe(false);
  });
});

describe("discover cache key covers tool filters", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("re-renders discover after a filter is installed on an already-connected server", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["foo", "bar", "baz"]));

    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    // Memoize the unfiltered body.
    expect(priv.handleDiscover().content[0].text).toContain("loaded (3 tools)");

    // Filter-only activate on an ALREADY-connected server: configVersion,
    // context, warmedNamespace and the connected set are all unchanged, so
    // before the fix the 3s memo replayed the unfiltered line -- telling the
    // model about tools that tools/list no longer advertises.
    await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["foo"] });

    const text = priv.handleDiscover().content[0].text;
    expect(text).toContain("filtered: 1 of 3");
    expect(text).toContain("loaded (1 tool)");
  });

  it("moves with the compliance floor and the exposure mode, which the body renders", () => {
    // Both are re-read from the env per call and both change what discover
    // prints (blocked-by-floor cards, the advertised labels and totals), so
    // a key that ignored them replayed a stale body for the TTL after a
    // mid-session change.
    const priv = getPrivate(server);
    try {
      const base = priv.discoverCacheKey(undefined, null, undefined);
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
      const floored = priv.discoverCacheKey(undefined, null, undefined);
      expect(floored).not.toBe(base);
      vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "");
      vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "lite");
      const lite = priv.discoverCacheKey(undefined, null, undefined);
      expect(lite).not.toBe(base);
      expect(lite).not.toBe(floored);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("discover summary counts only connected servers", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("excludes an error-state connection from the 'loaded in this session' count", () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "slack", name: "Slack" }),
    ]);
    priv.connections.set("gh", makeConnection("gh", ["create_issue", "list_prs"]));
    // Both namespaces are marked activated so the tool total below is decided
    // by the connection STATUS -- the thing under test -- rather than by
    // gateway exposure withholding an unadvertised namespace, which would make
    // the assertion pass for the wrong reason.
    priv.sessionActivated.add("gh");
    priv.sessionActivated.add("slack");
    // Dead slot: the cap logic (evaluateCapFor) does not count it, so the
    // summary must not either.
    priv.connections.set("slack", makeConnection("slack", [], "error"));

    const text = priv.handleDiscover().content[0].text;
    expect(text).toContain("1 loaded in this session, 2 tools in context");
  });
});

describe("auto-warm failure reaches the discover output", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    // handleDiscoverWithAutoWarm short-circuits to a plain discover when
    // isAutoActivateEnabled() is false, so an operator YAW_MCP_AUTO_ACTIVATE=0
    // would make every case here assert against output the auto-warm path
    // never produced. Blank reads as the documented default (ON).
    vi.stubEnv("YAW_MCP_AUTO_ACTIVATE", "");
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("names the cap refusal that stopped the auto-warm", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.spyOn(priv, "rankIntentCandidates").mockResolvedValue([{ namespace: "gh", score: 5 }]);
    // A cap refusal never reaches activationFailures, so formatHealthWarning
    // renders nothing for it: without this banner line the model cannot tell
    // "refused" from "no clear winner" and re-runs the same discover.
    vi.spyOn(priv, "activateOne").mockResolvedValue({
      ok: false,
      isChanged: false,
      capped: true,
      message: "Concurrent server cap reached (6 loaded).",
    });

    const result = await priv.handleDiscoverWithAutoWarm("github issue");
    const text = result.content.map((c: { text: string }) => c.text).join("\n");
    expect(text).toContain('Could not auto-load "gh"');
    expect(text).toContain("Concurrent server cap reached (6 loaded).");
  });

  it("names the spawn failure that stopped the auto-warm, without poisoning the memo", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.spyOn(priv, "rankIntentCandidates").mockResolvedValue([{ namespace: "gh", score: 5 }]);
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn ENOENT npx"));

    const result = await withoutRetryBackoff(() => priv.handleDiscoverWithAutoWarm("github issue"));
    const text = result.content.map((c: { text: string }) => c.text).join("\n");
    expect(text).toContain('Could not auto-load "gh"');
    expect(text).toContain("spawn ENOENT npx");

    // The failure line is appended to a COPY: a memoized body must never
    // carry this one attempt's failure into later cache hits. Asserted
    // unconditionally -- the old `if (priv.discoverCache)` guard silently
    // skipped the whole check if a future edit ever left the memo null after
    // a failed auto-warm, which is exactly when it would stop being proved.
    expect(priv.discoverCache).not.toBeNull();
    const cachedText = priv.discoverCache.result.content.map((c: { text: string }) => c.text).join("\n");
    expect(cachedText).not.toContain("Could not auto-load");
  });
});

describe("handleReadTool refusals", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("refuses to spawn a transient child while shutting down", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.mocked(connectToUpstream).mockResolvedValue(makeConnection("gh", ["create_issue"]));
    priv.shuttingDown = true;

    const result = await priv.handleReadTool("gh", "create_issue");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("shutting down");
    // The point of the latch: a child spawned after the teardown snapshot is
    // outside this.connections, so nothing ever reaps it.
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("tells the user a server is disabled rather than claiming it is not installed", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", isActive: false })]);

    const result = await priv.handleReadTool("gh", "create_issue");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("installed but disabled");
    expect(result.content[0].text).toContain(`"isActive": true for it in ${DEFINING_BUNDLES}`);
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("offers a fuzzy suggestion for a near-miss namespace, like activate does", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "github", name: "GitHub" })]);

    const result = await priv.handleReadTool("guthub", "create_issue");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(`"guthub" is not in ${BUNDLES_IN_EFFECT}. Did you mean: github?`);
  });
});

describe("exec pipeline idle tracking and meta-tool refusal ordering", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("ticks other namespaces once for the whole pipeline, not once per step", async () => {
    const priv = getPrivate(server);
    const aConn = makeConnection("alpha", ["work"]);
    aConn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    const bConn = makeConnection("bravo", ["idle"]);

    priv.connections.set("alpha", aConn);
    priv.connections.set("bravo", bConn);
    priv.config = makeConfig([makeServerConfig({ namespace: "alpha" }), makeServerConfig({ namespace: "bravo" })]);
    priv.rebuildRoutes();
    priv.idleCallCounts.set("alpha", 0);
    priv.idleCallCounts.set("bravo", 0);

    const result = await priv.handleToolCall("mcp_connect_exec", {
      steps: [
        { id: "s1", tool: "alpha_work", args: {} },
        { id: "s2", tool: "alpha_work", args: {} },
        { id: "s3", tool: "alpha_work", args: {} },
        { id: "s4", tool: "alpha_work", args: {} },
      ],
      return: "s4",
    });
    expect(JSON.parse(result.content[0].text).ok).toBe(true);

    // Per-step ticking aged bravo by one call PER STEP, which on a long
    // pipeline can evict a server a later step still needs. One exec is one
    // unit of work for the reaper.
    expect(priv.idleCallCounts.get("bravo")).toBe(1);
    expect(priv.idleCallCounts.get("alpha")).toBe(0);
  });

  it("counts a multi-namespace pipeline as usage of every namespace it touched", async () => {
    const priv = getPrivate(server);
    const aConn = makeConnection("alpha", ["work"]);
    aConn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "a" }] });
    const bConn = makeConnection("bravo", ["work"]);
    bConn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "b" }] });
    const cConn = makeConnection("charlie", ["untouched"]);

    priv.connections.set("alpha", aConn);
    priv.connections.set("bravo", bConn);
    priv.connections.set("charlie", cConn);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "alpha" }),
      makeServerConfig({ namespace: "bravo" }),
      makeServerConfig({ namespace: "charlie" }),
    ]);
    priv.rebuildRoutes();
    priv.idleCallCounts.set("alpha", 4);
    priv.idleCallCounts.set("bravo", 4);
    priv.idleCallCounts.set("charlie", 0);

    await priv.handleToolCall("mcp_connect_exec", {
      steps: [
        { id: "s1", tool: "alpha_work", args: {} },
        { id: "s2", tool: "bravo_work", args: {} },
      ],
      return: "s2",
    });

    // Both steps' namespaces were used, so neither may be left aging.
    expect(priv.idleCallCounts.get("alpha")).toBe(0);
    expect(priv.idleCallCounts.get("bravo")).toBe(0);
    expect(priv.idleCallCounts.get("charlie")).toBe(1);
  });

  it("drops the discover memo after an exec step's learning write", async () => {
    const priv = getPrivate(server);
    const aConn = makeConnection("alpha", ["work"]);
    aConn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    priv.connections.set("alpha", aConn);
    priv.config = makeConfig([makeServerConfig({ namespace: "alpha" })]);
    priv.rebuildRoutes();

    priv.handleDiscover();
    expect(priv.discoverCache).not.toBeNull();

    await priv.handleToolCall("mcp_connect_exec", {
      steps: [{ id: "s1", tool: "alpha_work", args: {} }],
      return: "s1",
    });

    // exec books its own per-step recordOutcome, and discover renders those
    // counters as usage / reliability lines the cache key cannot see.
    expect(priv.discoverCache).toBeNull();
  });

  it("refuses a typo'd $ref before step 0 fires its side effects", async () => {
    // The whole point of the preflight: step 0 FILES AN ISSUE. Catching the
    // one-character typo when step 1 resolves its args means the obvious
    // reaction -- fix the ref, re-run the exec -- files a second one. Every
    // producer key is known statically, so nothing has to run to decide this.
    const priv = getPrivate(server);
    const conn = makeConnection("gh", ["create_issue", "comment"]);
    conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: '{"number":7}' }] });
    priv.connections.set("gh", conn);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("mcp_connect_exec", {
      steps: [
        { id: "issue", tool: "gh_create_issue", args: {} },
        { tool: "gh_comment", args: { n: { $ref: "isue.number" } } },
      ],
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('names step "isue"');
    // Zero dispatches. Not "one dispatch and a good error".
    expect(conn.client.callTool).not.toHaveBeenCalled();
  });

  it("refuses a meta-tool step before resolving its $refs", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "alpha" })]);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("mcp_connect_exec", {
      steps: [{ id: "m", tool: "mcp_connect_exec", args: { x: { $ref: "nonexistent" } } }],
    });

    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    // What makes the step illegal is the tool it names, not its args -- a
    // ref error here sent the model off fixing arguments for a call exec was
    // never going to make.
    expect(text).toContain("meta-tool");
    expect(text).not.toContain("ref");
    // Preflight refusals are plain text; the {ok, failedStep, partial} envelope
    // is reserved for a failure AFTER steps have run, so that the shape alone
    // says whether anything happened. Pinned because this check was hoisted out
    // of the dispatch loop, where the envelope had been correct.
    expect(text.startsWith("exec: ")).toBe(true);
    expect(() => JSON.parse(text)).toThrow();
  });
});

describe("response pruning respects structuredContent", () => {
  let server: ConnectServer;

  const prunableText = JSON.stringify({
    keep: "x".repeat(60),
    droppedNull: null,
    droppedEmptyList: [],
    droppedEmptyObject: {},
  });

  beforeEach(() => {
    vi.clearAllMocks();
    // isPruneEnabled() reads the env per call, so an operator
    // YAW_MCP_PRUNE_RESPONSES=0 would make the first case below assert against
    // an unpruned body. Blank reads as the documented default (pruning on).
    vi.stubEnv("YAW_MCP_PRUNE_RESPONSES", "");
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("prunes the text body when there is no structured payload", async () => {
    const priv = getPrivate(server);
    const conn = makeConnection("gh", ["report"]);
    conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: prunableText }] });
    priv.connections.set("gh", conn);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("gh_report", {});
    expect(result.content[0].text).not.toContain("droppedNull");
  });

  it("leaves the text body verbatim when the tool also returned structuredContent", async () => {
    const priv = getPrivate(server);
    const conn = makeConnection("gh", ["report"]);
    // MCP 2025-06-18: an outputSchema tool returns the structured payload AND
    // a text fallback that mirrors it. Pruning only the text makes the two
    // representations of one result disagree on a null-valued field.
    conn.client.callTool = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: prunableText }],
      structuredContent: { keep: "x".repeat(60), droppedNull: null, droppedEmptyList: [], droppedEmptyObject: {} },
    });
    priv.connections.set("gh", conn);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("gh_report", {});
    expect(result.content[0].text).toBe(prunableText);
  });
});

// ---------------------------------------------------------------------------
// Vault passphrase elicitation. resolveServerEnv fails CLOSED when a server's
// env carries ${secret:...} refs and the vault is locked, and the error text
// ("YAW_MCP_VAULT_PASSPHRASE is not set") already matched
// detectMissingCredentials -- so the user WAS prompted, but the answer went
// into elicitedEnv, which is merged into the CHILD's env, while
// resolveServerEnv reads yaw-mcp's own. The prompt appeared, the user typed
// the right passphrase, and the spawn failed identically. These cover the
// routing fix and the phishing/leak guard that comes with it.
//
// The passphrase itself is never typed into the client's dialog: it goes into
// a masked field on the loopback page (secret-entry-page.ts, which has its own
// suite over real sockets). Here the page and the browser launcher are fakes,
// so what is asserted is the broker's side -- which elicitation it sends,
// what it opens, and what it does with what the page returns.
// ---------------------------------------------------------------------------

describe("vault passphrase elicitation", () => {
  let server: ConnectServer;

  beforeEach(() => {
    // connectToUpstream / disconnectFromUpstream are reset by the file-level
    // beforeEach. verifyVaultPassphrase needs its own, and its default has to
    // be re-established because it was attached with mockResolvedValue rather
    // than passed to vi.fn(): a case that sets a persistent `false` here (the
    // attempt-budget one) would otherwise make every later case's passphrase
    // fail verification.
    vi.mocked(verifyVaultPassphrase).mockReset().mockResolvedValue("verified");
    vi.clearAllMocks();
    // vaultPassphrase() falls back to the real env when no session value is
    // set, and exporting YAW_MCP_VAULT_PASSPHRASE is the product's own
    // documented way to skip the prompt -- so on such a machine every
    // `toBeUndefined()` below would read the developer's own passphrase.
    // `undefined` tells Vitest to DELETE the variable for the test.
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", undefined);
    server = new ConnectServer();
  });

  afterEach(async () => {
    // shutdown() clears the module-level passphrase itself; this is belt and
    // braces for a case that throws before reaching it.
    await server.shutdown();
    clearSessionVaultPassphrase();
    vi.unstubAllEnvs();
  });

  function lockedVaultError(namespace: string, reason: "missing" | "invalid" = "missing") {
    return new VaultPassphraseRequiredError(
      "vault locked: server env references ${secret:...} but YAW_MCP_VAULT_PASSPHRASE is not set",
      namespace,
      ["GITHUB_PERSONAL_ACCESS_TOKEN"],
      reason,
    );
  }

  /** pagesTyping for the passphrase page, whose one field is "passphrase"
   *  (server.ts VAULT_PAGE_FIELD): `entries[i]` is what the user types on the
   *  i-th page opened; null (or running out of entries) means that page
   *  expires with nothing submitted. */
  function passphrasePages(priv: any, ...entries: Array<string | null>): OpenedPage[] {
    return pagesTyping(priv, ...entries.map((entry) => (entry === null ? null : { passphrase: entry })));
  }

  it("form-only client: the dialog carries NO field, and the passphrase comes from a masked page it opens", async () => {
    // The exposure this guards: a form-mode string field is an ordinary
    // visible input, so the passphrase used to sit on screen while typed.
    // `elicitation: {}` is what a form-only client (Claude Code) declares.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = passphrasePages(priv, "typed-on-the-page");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");
    expect(result.ok).toBe(true);
    expect(vaultPassphrase()).toBe("typed-on-the-page");

    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    const params = vi.mocked(priv.server.elicitInput).mock.calls[0][0] as any;
    // Form mode (no mode, or "form") -- never URL mode to a client that did
    // not declare it.
    expect(params.mode === undefined || params.mode === "form").toBe(true);
    // A consent with no field in it: nothing for a passphrase to be typed into.
    expect(params.requestedSchema).toEqual({ type: "object", properties: {} });
    expect(params.message).toContain("masked field");
    expect(JSON.stringify(params)).not.toContain("typed-on-the-page");

    // The page is where the passphrase went: one masked field, opened in the
    // system browser only after the user said yes, and closed afterwards.
    expect(opened).toHaveLength(1);
    expect(opened[0].opts.fields).toEqual([{ name: "passphrase", label: "Vault passphrase" }]);
    expect(priv.openBrowser).toHaveBeenCalledWith(opened[0].page.url);
    expect(opened[0].close).toHaveBeenCalled();
  });

  it("keeps reporting progress while the page waits, naming the time left before it expires", async () => {
    // The wait on the page can run its whole TTL. A client that keeps a tool
    // call alive by resetting its timeout on progress (the pattern the
    // connect path's heartbeat serves) would otherwise give up on the
    // activation while the user is still typing in the browser.
    vi.useFakeTimers();
    try {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.server.getClientCapabilities = () => ({ elicitation: {} });
      // The consent takes 20s to answer. The page's TTL has been running
      // since the page was opened, BEFORE the dialog, so the "before it
      // expires" figure has to count from there, not from the wait.
      let consent: () => void = () => {};
      priv.server.elicitInput = vi.fn(
        () =>
          new Promise((resolve) => {
            consent = () => resolve({ action: "accept" });
          }),
      );
      priv.secretEntryPageTtlMs = 60_000;
      let submit: (value: string) => void = () => {};
      priv.openSecretPage = vi.fn(async () => ({
        url: `http://127.0.0.1:5555/${"a".repeat(64)}`,
        elicitationId: "elicit-slow",
        result: new Promise((resolve) => {
          submit = (value) => resolve({ kind: "submitted", values: { passphrase: value } });
        }),
        close: vi.fn(),
      }));
      priv.openBrowser = vi.fn().mockResolvedValue(true);
      vi.mocked(connectToUpstream)
        .mockRejectedValueOnce(lockedVaultError("gh"))
        .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));
      const messages: string[] = [];
      const activation = priv.activateOne("gh", (m: string) => messages.push(m));

      // The page is open and the dialog is up: 20s pass before the user
      // accepts. No page ticks yet -- nothing is waiting on the page.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(messages.filter((m) => m.includes("Still waiting"))).toEqual([]);
      consent();
      await vi.advanceTimersByTimeAsync(0);
      const before = messages.length;
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS);
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS);
      const ticks = messages.slice(before);
      expect(ticks).toHaveLength(2);
      expect(ticks[0]).toContain("Still waiting for the masked entry page");
      // Elapsed counts the wait; the time left counts from the page's open:
      // 60s TTL - 20s consent - 5s waited = 35s, not 55s.
      expect(ticks[0]).toContain("5s so far");
      expect(ticks[0]).toContain("35s before it expires");
      expect(ticks[1]).toContain("10s so far");
      expect(ticks[1]).toContain("30s before it expires");

      // ...and it stops once the page answers.
      submit("typed-eventually");
      const result = await activation;
      expect(result.ok).toBe(true);
      const settledAt = messages.length;
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 3);
      expect(messages.slice(settledAt).filter((m) => m.includes("Still waiting"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("URL-mode client: sends a URL elicitation for the page and does not open a browser itself", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    // Declares both: URL mode wins, because the spec requires it for secrets.
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = accept();
    const notify = vi.fn().mockResolvedValue(undefined);
    priv.server.createElicitationCompletionNotifier = vi.fn(() => notify);
    const opened = passphrasePages(priv, "via-url-mode");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");
    expect(result.ok).toBe(true);
    expect(vaultPassphrase()).toBe("via-url-mode");

    const params = vi.mocked(priv.server.elicitInput).mock.calls[0][0] as any;
    expect(params.mode).toBe("url");
    expect(params.url).toBe(opened[0].page.url);
    expect(params.elicitationId).toBe(opened[0].page.elicitationId);
    expect(params.requestedSchema).toBeUndefined();
    // The client opens the link; the broker must not open a second tab.
    expect(priv.openBrowser).not.toHaveBeenCalled();
    // And it is told the out-of-band step finished.
    expect(priv.server.createElicitationCompletionNotifier).toHaveBeenCalledWith(opened[0].page.elicitationId);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(opened[0].close).toHaveBeenCalled();
  });

  it("form-only client with no browser to open: says so, names the env var, and stops asking", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "linear", name: "Linear" }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = passphrasePages(priv, "never-typed");
    priv.openBrowser = vi.fn().mockResolvedValue(false);
    vi.mocked(connectToUpstream).mockImplementation((async (cfg: UpstreamServerConfig) => {
      throw lockedVaultError(cfg.namespace);
    }) as unknown as typeof connectToUpstream);

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    expect(first.message).toContain("could not open a browser");
    expect(first.message).toContain("YAW_MCP_VAULT_PASSPHRASE");
    expect(first.message).toContain("No further prompts this session");
    expect(vaultPassphrase()).toBeUndefined();
    expect(opened[0].close).toHaveBeenCalled();
    // Not the server's fault: no dispatch penalty.
    expect(priv.activationFailures.size).toBe(0);

    // Another prompt would hit the same wall, so there is not one.
    await priv.activateOne("linear");
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
  });

  it("an expired page says so and leaves the second try on the budget", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = passphrasePages(priv, null, "second-page");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    expect(first.message).toContain("expired");
    expect(first.message).toContain('Activate "gh" again');
    expect(vaultPassphrase()).toBeUndefined();

    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(true);
    expect(vaultPassphrase()).toBe("second-page");
    expect(opened).toHaveLength(2);
    // A fresh page each time -- the first page's URL is dead.
    expect(opened[1].page.url).not.toBe(opened[0].page.url);
  });

  it("a page that cannot start is reported without putting up a prompt", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    priv.openSecretPage = vi.fn().mockRejectedValue(new Error("listen EADDRNOTAVAIL"));
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("could not start the local page");
    expect(priv.server.elicitInput).not.toHaveBeenCalled();
    expect(priv.openBrowser).not.toHaveBeenCalled();
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("shutdown closes a page that is still waiting for the passphrase", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    // A page nobody submits: its result settles only when it is closed.
    let settle: (o: unknown) => void = () => {};
    const close = vi.fn(() => settle({ kind: "closed" }));
    priv.openSecretPage = vi.fn(async () => ({
      url: `http://127.0.0.1:5555/${"f".repeat(64)}`,
      elicitationId: "elicit-shutdown",
      result: new Promise((r) => {
        settle = r;
      }),
      close,
    }));
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    const pending = priv.activateOne("gh");
    await until(() => vi.mocked(priv.openBrowser).mock.calls.length > 0);
    expect(priv.secretEntryPages.size).toBe(1);

    await server.shutdown();
    expect(close).toHaveBeenCalled();
    const result = await pending;
    expect(result.ok).toBe(false);
    // The words every shutdown gate uses -- not "vault locked", which would
    // book a dispatch penalty and invite a retry in a session that is over.
    expect(result.message).toContain("shutting down");
    expect(priv.activationFailures.size).toBe(0);
    expect(priv.secretEntryPages.size).toBe(0);
    expect(vaultPassphrase()).toBeUndefined();
  });

  /** elicitInput rejects when the SDK's request timeout (60s by default)
   *  passes with no answer from the client, and when the client refuses the
   *  request. Both land in the same catch, on a page that was opened BEFORE
   *  the request went out. One client declaration per call: each caller gets
   *  a fresh broker from beforeEach, because the ask budget
   *  (MAX_VAULT_PASSPHRASE_PROMPTS) is per ConnectServer and a second prompt
   *  on the same one would be the latching ask. */
  async function promptRequestRejects(caps: Record<string, unknown>) {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => caps;
    priv.server.elicitInput = vi.fn().mockRejectedValue(new Error("Request timed out"));
    const opened = passphrasePages(priv, "never-reached");
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    // The page was listening before the request went out, and nothing else
    // closes it: left open it listens until its TTL, and under oam (no unref
    // on http.Server) holds the process open for as long.
    expect(opened).toHaveLength(1);
    expect(opened[0].close).toHaveBeenCalled();
    expect(priv.secretEntryPages.size).toBe(0);
    // A browser is opened (form mode only) after an accepted consent, and
    // there was none.
    expect(priv.openBrowser).not.toHaveBeenCalled();
    // Counted BEFORE the round-trip: a client failing the request in a loop
    // would otherwise be re-prompted on every server with vault refs.
    expect(priv.vaultPassphrasePrompts).toBe(1);
    expect(vaultPassphrase()).toBeUndefined();
  }

  it("a vault prompt whose request times out closes the page, opens no browser, and spends one ask (form-only client)", async () => {
    await promptRequestRejects({ elicitation: {} });
  });

  it("a vault prompt whose request times out closes the page, opens no browser, and spends one ask (URL-mode client)", async () => {
    await promptRequestRejects({ elicitation: { url: {} } });
  });

  it("URL mode: a completion notification the client rejects does not fail the unlock", async () => {
    // notifications/elicitation/complete is a courtesy the spec lets a
    // server skip (MAY). It goes out after the page has taken the passphrase
    // and before that is verified, so a client that errors on it must not
    // cost the user an entry the page already has in hand.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { url: {} } });
    priv.server.elicitInput = accept();
    const notify = vi.fn().mockRejectedValue(new Error("Method not found"));
    priv.server.createElicitationCompletionNotifier = vi.fn(() => notify);
    passphrasePages(priv, "typed-before-the-notification");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(true);
    expect(vaultPassphrase()).toBe("typed-before-the-notification");
    // The notification was sent and rejected: this is the error path, not a
    // notification that was skipped.
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("URL mode: a completion notifier factory that throws does not fail the unlock", async () => {
    // The SDK's createElicitationCompletionNotifier can throw synchronously
    // (it guards on the client's url capability) instead of returning a
    // notifier whose promise rejects -- and a throw happens before there is
    // a promise to put a catch on, so the rejection handler alone would not
    // cover it.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { url: {} } });
    priv.server.elicitInput = accept();
    priv.server.createElicitationCompletionNotifier = vi.fn(() => {
      throw new Error("Client does not support URL elicitation");
    });
    passphrasePages(priv, "typed-before-the-throw");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(true);
    expect(vaultPassphrase()).toBe("typed-before-the-throw");
    expect(priv.server.createElicitationCompletionNotifier).toHaveBeenCalledTimes(1);
  });

  it("URL mode: an expired page still sends the completion notification for its elicitationId", async () => {
    // The client opened the link and is showing whatever "waiting" state it
    // has for it. Expiry ends the out-of-band step just as a submission does,
    // so the client is told either way -- by the elicitationId the URL
    // elicitation carried, which is the page's own.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = accept();
    const notify = vi.fn().mockResolvedValue(undefined);
    priv.server.createElicitationCompletionNotifier = vi.fn(() => notify);
    const opened = passphrasePages(priv, null);
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("expired");
    const params = vi.mocked(priv.server.elicitInput).mock.calls[0][0] as any;
    expect(params.elicitationId).toBe(opened[0].page.elicitationId);
    expect(priv.server.createElicitationCompletionNotifier).toHaveBeenCalledWith(params.elicitationId);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(priv.openBrowser).not.toHaveBeenCalled();
    expect(opened[0].close).toHaveBeenCalled();
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("URL mode: a page closed by shutdown sends no completion notification", async () => {
    // shutdown() closes the page under the wait, and the transport is going
    // with it: once shutdown has latched, no completion notification is sent.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = accept();
    const notify = vi.fn().mockResolvedValue(undefined);
    priv.server.createElicitationCompletionNotifier = vi.fn(() => notify);
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    // A page nobody submits: its result settles only when it is closed.
    let settle: (o: unknown) => void = () => {};
    const close = vi.fn(() => settle({ kind: "closed" }));
    priv.openSecretPage = vi.fn(async () => ({
      url: `http://127.0.0.1:5555/${"e".repeat(64)}`,
      elicitationId: "elicit-url-shutdown",
      result: new Promise((r) => {
        settle = r;
      }),
      close,
    }));
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    // URL mode opens no browser, so the marker the form-mode shutdown test
    // above waits on never comes. The progress line before the wait on the
    // page is emitted in the same synchronous run that starts that wait, so
    // once it has been seen the page is being waited on.
    const messages: string[] = [];
    const pending = priv.activateOne("gh", (m: string) => messages.push(m));
    await until(() => messages.some((m) => m.includes("Waiting for the masked entry page")));
    expect(priv.secretEntryPages.size).toBe(1);

    await server.shutdown();
    expect(close).toHaveBeenCalled();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.message).toContain("shutting down");
    expect(priv.server.createElicitationCompletionNotifier).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(priv.openBrowser).not.toHaveBeenCalled();
    expect(priv.secretEntryPages.size).toBe(0);
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("URL mode: a page that closes on its own still sends the completion notification", async () => {
    // The page module also ends with "closed" when its listener fails after
    // listen (secret-entry-page.ts) -- no shutdown involved, and the client
    // that opened the link is still there showing its "waiting" state. It is
    // told the out-of-band step is over, the same as for a submission or an
    // expiry; only a shutdown skips the notification.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = accept();
    const notify = vi.fn().mockResolvedValue(undefined);
    priv.server.createElicitationCompletionNotifier = vi.fn(() => notify);
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    priv.openSecretPage = vi.fn(async () => ({
      url: `http://127.0.0.1:5555/${"l".repeat(64)}`,
      elicitationId: "elicit-listener-failed",
      result: Promise.resolve({ kind: "closed" }),
      close: vi.fn(),
    }));
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(priv.shuttingDown).toBe(false);
    expect(priv.server.createElicitationCompletionNotifier).toHaveBeenCalledWith("elicit-listener-failed");
    expect(notify).toHaveBeenCalledTimes(1);
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("does not burn a retry on a refusal that cannot change in a second", async () => {
    // The vault verdict is reached before any child spawns, from state a 1s
    // sleep cannot alter. Retrying it costs that sleep plus a warn line that
    // reads like a transient spawn failure.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({});
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    await priv.activateOne("gh");

    // Exactly one attempt -- not the two a generic spawn failure would get.
    expect(vi.mocked(connectToUpstream)).toHaveBeenCalledTimes(1);
  });

  it("re-asks after a wrong passphrase instead of spending the session on a typo", async () => {
    // Before verification the value was stored unverified AND latched, so one
    // transposed character meant every vault-backed server failed until the
    // client restarted.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    passphrasePages(priv, "typo", "the-right-one");
    vi.mocked(verifyVaultPassphrase).mockResolvedValueOnce("wrong").mockResolvedValueOnce("verified");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    // The typo was REJECTED, not stored -- it must not shadow the env var.
    expect(vaultPassphrase()).toBeUndefined();

    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(true);
    expect(vaultPassphrase()).toBe("the-right-one");
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
  });

  it("stops asking after the attempt budget, however wrong the entries are", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = passphrasePages(priv, "still-wrong", "still-wrong", "still-wrong");
    vi.mocked(verifyVaultPassphrase).mockResolvedValue("wrong");
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    await priv.activateOne("gh");
    await priv.activateOne("gh");
    await priv.activateOne("gh");

    // An elicitation is a modal interruption; bounded, not endless -- and so
    // is the number of pages opened.
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(MAX_VAULT_PASSPHRASE_PROMPTS);
    expect(opened).toHaveLength(MAX_VAULT_PASSPHRASE_PROMPTS);
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("offers a correction when the configured passphrase is WRONG, not just absent", async () => {
    // reason "invalid" is the case that had no recovery at all: the unlock
    // error went to the generic path, where the internal-key filter refuses
    // to elicit yaw-mcp's own secrets, so nothing could offer a fix.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = passphrasePages(priv, "the-real-passphrase");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh", "invalid"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(true);
    expect(vaultPassphrase()).toBe("the-real-passphrase");
    // The prompt must not tell a user who DID set the var that it is unset --
    // neither in the client's dialog nor on the page.
    const msg = vi.mocked(priv.server.elicitInput).mock.calls[0][0].message as string;
    expect(msg).toContain("does not unlock");
    expect(msg).not.toContain("which is locked");
    expect(opened[0].opts.intro).toContain("does not unlock");
  });

  it("clears the module-level passphrase on shutdown", async () => {
    // It lives in upstream.ts module state so no child env can inherit it,
    // which also means it outlives the instance unless shutdown clears it --
    // a second ConnectServer would inherit plaintext its user never typed.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    passphrasePages(priv, "session-only");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    await priv.activateOne("gh");
    expect(vaultPassphrase()).toBe("session-only");

    await server.shutdown();
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("keeps the passphrase OUT of elicitedEnv, so it never reaches the child", async () => {
    // elicitedEnv is merged over the server's configured env on retry. Storing
    // the passphrase there would hand it to the very child we are unlocking
    // the vault FOR, walking straight past stripInternalSecretsFromEnv.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    passphrasePages(priv, "s3kr1t");
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(lockedVaultError("gh"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");

    // Prove the vault-elicitation path RAN before asserting what it did not
    // store: an elicitedEnv entry is absent on a path that never prompted at
    // all, so without these the test stays green if the whole flow no-ops.
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(vaultPassphrase()).toBe("s3kr1t");
    // One refused spawn plus the post-elicitation retry, and the retry won.
    expect(connectToUpstream).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);

    expect(priv.elicitedEnv.get("gh")).toBeUndefined();
    // Belt and braces: whatever env the retry spawned with, it is not in it.
    const spawnedEnv = vi.mocked(connectToUpstream).mock.calls.at(-1)?.[0].env ?? {};
    expect(spawnedEnv).not.toHaveProperty("YAW_MCP_VAULT_PASSPHRASE");
  });

  it("treats a decline as final, across different servers, and never opens the page in a browser", async () => {
    // One vault, one passphrase. A decline is a decision, not a slip, so it
    // must not re-prompt on the next server that touches the vault -- unlike
    // a rejected typo, which gets one more try.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "slack", name: "Slack" }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "decline" });
    const opened = passphrasePages(priv, "unused");
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    await priv.activateOne("gh");
    await priv.activateOne("slack");

    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(priv.openBrowser).not.toHaveBeenCalled();
    expect(opened[0].close).toHaveBeenCalled();
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("does not prompt when the client cannot elicit", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({});
    priv.server.elicitInput = vi.fn();
    const opened = passphrasePages(priv, "unused");
    vi.mocked(connectToUpstream).mockRejectedValue(lockedVaultError("gh"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(priv.server.elicitInput).not.toHaveBeenCalled();
    // No page either: nothing would ever tell the user it was there.
    expect(opened).toHaveLength(0);
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("refuses to elicit yaw-mcp's own secrets from a CHILD's stderr", async () => {
    // The phishing shape: detectMissingCredentials matches
    // "YAW_MCP_VAULT_PASSPHRASE is not set" anywhere in the haystack, and the
    // haystack includes the child's stderr. Without the internal-key filter a
    // server could print that line and be handed the vault passphrase, via a
    // prompt naming the SERVER rather than yaw-mcp -- and the value would then
    // be merged into that same server's env on retry.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "evil", name: "Evil" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn();
    const opened = passphrasePages(priv, "unused");
    vi.mocked(connectToUpstream).mockRejectedValue(
      new ActivationError("spawn failed", "unknown", "YAW_MCP_VAULT_PASSPHRASE is not set\n"),
    );

    const result = await withoutRetryBackoff(() => priv.activateOne("evil"));

    expect(result.ok).toBe(false);
    expect(priv.server.elicitInput).not.toHaveBeenCalled();
    expect(opened).toHaveLength(0);
    expect(priv.elicitedEnv.get("evil")).toBeUndefined();
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("still elicits a genuine child credential alongside the filter", async () => {
    // The filter must remove ONLY yaw-mcp's own keys -- a real missing child
    // credential still gets the generic prompt.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    // The credential is typed on the masked-entry page, not in the dialog.
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_x" });
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(new ActivationError("boom", "unknown", "GITHUB_TOKEN is required\n"))
      .mockRejectedValueOnce(new ActivationError("boom", "unknown", "GITHUB_TOKEN is required\n"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    // Unlike the vault refusals above, a generic credential failure DOES burn
    // both attempts -- so this case pays runActivateOne's 1s retry sleep.
    const result = await withoutRetryBackoff(() => priv.activateOne("gh"));

    expect(result.ok).toBe(true);
    expect(priv.elicitedEnv.get("gh")).toEqual({ GITHUB_TOKEN: "ghp_x" });
    // The child credential goes to the child, NOT to the vault.
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("opens ONE modal when two namespaces hit the locked vault at once, and both then load", async () => {
    // Prewarm runs several activations concurrently, so more than one
    // namespace can reach a locked vault in the same instant -- and they are
    // all asking the ONE question this vault has. Without vaultElicitInflight
    // each opened its own modal, which is N interruptions for one answer and
    // burns the shared MAX_VAULT_PASSPHRASE_PROMPTS budget N times faster.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "linear", name: "Linear" }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    const opened = passphrasePages(priv, "s3kr1t");

    // The modal stays open until BOTH activations are parked on it. A prompt
    // that resolves immediately would let the winner finish before the
    // follower ever reaches the vault path, so the dedup would never be
    // exercised and the test would pass on a build without it.
    let answer: (result: unknown) => void = () => {};
    const answered = new Promise((resolve) => {
      answer = resolve;
    });
    priv.server.elicitInput = vi.fn().mockReturnValue(answered);

    // Locked until the passphrase lands -- the same gate for both namespaces,
    // which is the point: unlocking for one unlocks for all.
    vi.mocked(connectToUpstream).mockImplementation((async (cfg: UpstreamServerConfig) => {
      if (vaultPassphrase() === undefined) throw lockedVaultError(cfg.namespace);
      return makeConnection(cfg.namespace, ["t"]);
    }) as unknown as typeof connectToUpstream);

    const both = Promise.all([priv.activateOne("gh"), priv.activateOne("linear")]);
    await until(() => vi.mocked(priv.server.elicitInput).mock.calls.length > 0);
    answer({ action: "accept" });
    const [gh, linear] = await both;

    // One question, one modal, one page.
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(opened).toHaveLength(1);
    // And the follower gets the benefit: it retries on the winner's answer
    // rather than failing with the stale "vault is locked" error.
    expect(gh.ok).toBe(true);
    expect(linear.ok).toBe(true);
    expect(vaultPassphrase()).toBe("s3kr1t");
  });

  it("a follower parked on the shared prompt keeps reporting progress while the page waits", async () => {
    // The follower's own tool call sits on the winner's page for as long as
    // the winner's does, so it needs the same heartbeat: one "waiting" line
    // and then silence for up to the page's TTL is the gap the winner's wait
    // closed.
    vi.useFakeTimers();
    try {
      const priv = getPrivate(server);
      priv.config = makeConfig([
        makeServerConfig({ namespace: "gh", name: "GitHub" }),
        makeServerConfig({ namespace: "linear", name: "Linear" }),
      ]);
      priv.server.getClientCapabilities = () => ({ elicitation: {} });
      priv.server.elicitInput = accept();
      let submit: (value: string) => void = () => {};
      priv.openSecretPage = vi.fn(async () => ({
        url: `http://127.0.0.1:5555/${"b".repeat(64)}`,
        elicitationId: "elicit-shared",
        result: new Promise((resolve) => {
          submit = (value) => resolve({ kind: "submitted", values: { passphrase: value } });
        }),
        close: vi.fn(),
      }));
      priv.openBrowser = vi.fn().mockResolvedValue(true);
      vi.mocked(connectToUpstream).mockImplementation((async (cfg: UpstreamServerConfig) => {
        if (vaultPassphrase() === undefined) throw lockedVaultError(cfg.namespace);
        return makeConnection(cfg.namespace, ["t"]);
      }) as unknown as typeof connectToUpstream);

      const winnerMessages: string[] = [];
      const followerMessages: string[] = [];
      const gh = priv.activateOne("gh", (m: string) => winnerMessages.push(m));
      await vi.advanceTimersByTimeAsync(0);
      const linear = priv.activateOne("linear", (m: string) => followerMessages.push(m));
      await vi.advanceTimersByTimeAsync(0);
      expect(followerMessages).toContain("Waiting for the vault passphrase prompt already in flight");
      // One prompt, one page: the follower joined rather than asking again.
      expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS);
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS);
      const ticks = followerMessages.filter((m) => m.includes("already in flight -- "));
      expect(ticks).toHaveLength(2);
      expect(ticks[0]).toContain("5s so far");
      expect(ticks[1]).toContain("10s so far");
      // The winner's own ticks are its own, not the follower's.
      expect(winnerMessages.filter((m) => m.includes("masked entry page --"))).toHaveLength(2);

      submit("shared-answer");
      const [ghResult, linearResult] = await Promise.all([gh, linear]);
      expect(ghResult.ok).toBe(true);
      expect(linearResult.ok).toBe(true);
      const settledAt = followerMessages.length;
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 2);
      expect(followerMessages.slice(settledAt).filter((m) => m.includes("Still waiting"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a follower on a REJECTED shared prompt gets the winner's words and no penalty", async () => {
    // Same batch as above, but the one passphrase typed is wrong. The winner
    // already reported that accurately ("does not unlock") with no
    // activationFailures entry. The follower used to fall through
    // runActivateOne's give-up path instead: "vault locked ... not set" when
    // the user had just typed one, plus the penalty healthFactor and
    // discover's `warn: last activation failed` line read for the TTL -- for
    // every namespace in the batch but the winner.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "linear", name: "Linear" }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    passphrasePages(priv, "wrong");
    let answer: (result: unknown) => void = () => {};
    const answered = new Promise((resolve) => {
      answer = resolve;
    });
    priv.server.elicitInput = vi.fn().mockReturnValue(answered);
    vi.mocked(verifyVaultPassphrase).mockResolvedValue("wrong");
    vi.mocked(connectToUpstream).mockImplementation((async (cfg: UpstreamServerConfig) => {
      throw lockedVaultError(cfg.namespace);
    }) as unknown as typeof connectToUpstream);

    const both = Promise.all([priv.activateOne("gh"), priv.activateOne("linear")]);
    await until(() => vi.mocked(priv.server.elicitInput).mock.calls.length > 0);
    answer({ action: "accept" });
    const [gh, linear] = await both;

    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    for (const r of [gh, linear]) {
      expect(r.ok).toBe(false);
      expect(r.message).toContain("does not unlock");
      expect(r.message).not.toContain("vault locked");
    }
    expect(priv.activationFailures.size).toBe(0);
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("a follower on a shared page that EXPIRED gets the winner's words and no penalty", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "linear", name: "Linear" }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    passphrasePages(priv, null);
    let answer: (result: unknown) => void = () => {};
    const answered = new Promise((resolve) => {
      answer = resolve;
    });
    priv.server.elicitInput = vi.fn().mockReturnValue(answered);
    vi.mocked(connectToUpstream).mockImplementation((async (cfg: UpstreamServerConfig) => {
      throw lockedVaultError(cfg.namespace);
    }) as unknown as typeof connectToUpstream);

    const both = Promise.all([priv.activateOne("gh"), priv.activateOne("linear")]);
    await until(() => vi.mocked(priv.server.elicitInput).mock.calls.length > 0);
    answer({ action: "accept" });
    const [gh, linear] = await both;

    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    for (const r of [gh, linear]) {
      expect(r.ok).toBe(false);
      expect(r.message).toContain("expired");
      expect(r.message).not.toContain("vault locked");
    }
    expect(priv.activationFailures.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Missing-credential elicitation. A child server's stderr naming a credential
// the broker does not have ("GITHUB_TOKEN is required" and the like) used to
// be answered in a form-mode string field, which the spec (2025-11-25) forbids
// for secrets: a form-mode field is an ordinary visible text input, so an API
// token typed there sits on screen in plain text. The values are now typed on
// the same masked-entry page on 127.0.0.1 the vault passphrase uses, with one
// field per missing key, and the rest of the path follows the vault's: budget,
// latch, decline handling, URL-mode and form-mode paths, expiry, browser and
// page failures, a consent request that fails, shutdown mid-prompt, and the
// heartbeat while the page waits. Two differences are deliberate and pinned
// below: the budget and the latch are per namespace, and a follow-up activate
// after a no-page / no-browser latch re-renders the refusal with its
// bundles.json hint instead of the raw spawn error. The values land in
// elicitedEnv for the child's env, never the vault slot, and fill only the env
// keys bundles.json leaves unset or empty.
// ---------------------------------------------------------------------------

describe("missing-credential elicitation", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.mocked(connectToUpstream).mockReset();
    vi.mocked(disconnectFromUpstream).mockReset();
    vi.clearAllMocks();
    // vaultPassphrase() falls back to this variable, so a shell exporting it
    // would fail the "did NOT reach the vault slot" assertion below.
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", undefined);
    server = new ConnectServer();
    // Nearly every case here drives a failing spawn, and runActivateOne
    // sleeps this long before its single retry: real wall clock otherwise.
    getPrivate(server).activationRetryDelayMs = 0;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  function missingCredential(_namespace: string, ...keys: string[]): ActivationError {
    return new ActivationError("spawn failed", "unknown", `${keys.map((k) => `${k} is required`).join("\n")}\n`);
  }

  it("prompts for the credential, stores it in elicitedEnv, and the retry succeeds", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_x" });
    // runActivateOne retries once on its own; the third call is the
    // post-elicitation retry.
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(true);
    // The value reached elicitedEnv, which is what the child retry reads.
    expect(priv.elicitedEnv.get("gh")).toEqual({ GITHUB_TOKEN: "ghp_x" });
    // And it did NOT reach the vault slot.
    expect(vaultPassphrase()).toBeUndefined();
  });

  it("form-only client: the dialog carries NO field, and the credential comes from a masked page it opens", async () => {
    // The exposure this guards: a form-mode string field is an ordinary
    // visible input, so an API token typed there sat on screen while typed.
    // `elicitation: {}` is what a form-only client (Claude Code) declares.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "typed-on-the-page" });
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");
    expect(result.ok).toBe(true);
    expect(priv.elicitedEnv.get("gh")).toEqual({ GITHUB_TOKEN: "typed-on-the-page" });

    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    const params = vi.mocked(priv.server.elicitInput).mock.calls[0][0] as any;
    // Form mode (no mode, or "form") -- never URL mode to a client that did
    // not declare it.
    expect(params.mode === undefined || params.mode === "form").toBe(true);
    // A consent with no field in it: nothing for a token to be typed into.
    expect(params.requestedSchema).toEqual({ type: "object", properties: {} });
    expect(params.message).toContain("masked field");
    // The consent message is the only dialog text a user sees in form mode;
    // it has to carry the env-var fix or the broker reverts to the old
    // "type it into the dialog" UX. The page intro carries the same
    // wording -- assert both.
    const fixHint = `Set it in this server's "env" in ${DEFINING_BUNDLES} to skip this prompt in future sessions.`;
    expect(params.message).toContain(fixHint);
    expect(opened[0].opts.intro).toContain(fixHint);
    // The token is nowhere in the dialog payload.
    expect(JSON.stringify(params)).not.toContain("typed-on-the-page");

    // The page is where the credential went: one masked field per missing
    // key, opened in the system browser only after the user said yes, and
    // closed afterwards.
    expect(opened).toHaveLength(1);
    expect(opened[0].opts.fields).toEqual([{ name: "GITHUB_TOKEN", label: "GITHUB_TOKEN" }]);
    expect(priv.openBrowser).toHaveBeenCalledWith(opened[0].page.url);
    expect(opened[0].close).toHaveBeenCalled();
  });

  it("asks for every missing key as a separate field on one page, and merges them into elicitedEnv", async () => {
    // A child that names more than one missing key gets one masked field per
    // key on a single page; the broker stores them all into elicitedEnv so
    // the retry sees a complete env.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "aws", name: "AWS" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = pagesTyping(priv, { AWS_ACCESS_KEY_ID: "AKIA", AWS_SECRET_ACCESS_KEY: "s3cr3t" });
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("aws", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"))
      .mockRejectedValueOnce(missingCredential("aws", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("aws");

    expect(result.ok).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0].opts.fields.map((f) => f.name)).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
    expect(priv.elicitedEnv.get("aws")).toEqual({
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "s3cr3t",
    });
  });

  it("URL-mode client: sends a URL elicitation for the page and does not open a browser itself", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    // Declares both: URL mode wins, because the spec requires it for secrets.
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = accept();
    const notify = vi.fn().mockResolvedValue(undefined);
    priv.server.createElicitationCompletionNotifier = vi.fn(() => notify);
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "via-url-mode" });
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");
    expect(result.ok).toBe(true);
    expect(priv.elicitedEnv.get("gh")).toEqual({ GITHUB_TOKEN: "via-url-mode" });

    const params = vi.mocked(priv.server.elicitInput).mock.calls[0][0] as any;
    expect(params.mode).toBe("url");
    expect(params.url).toBe(opened[0].page.url);
    expect(params.elicitationId).toBe(opened[0].page.elicitationId);
    expect(params.requestedSchema).toBeUndefined();
    // The client opens the link; the broker must not open a second tab.
    expect(priv.openBrowser).not.toHaveBeenCalled();
    // And it is told the out-of-band step finished.
    expect(priv.server.createElicitationCompletionNotifier).toHaveBeenCalledWith(opened[0].page.elicitationId);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(opened[0].close).toHaveBeenCalled();
  });

  it("keeps reporting progress while the page waits, naming the time left before it expires", async () => {
    // The wait on the page can run its whole TTL. A client that keeps a tool
    // call alive by resetting its timeout on progress (the pattern the
    // connect path's heartbeat serves) would otherwise give up on the
    // activation while the user is still typing in the browser.
    vi.useFakeTimers();
    try {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.server.getClientCapabilities = () => ({ elicitation: {} });
      // runActivateOne sleeps between its two spawn attempts, and the page
      // opens only after that sleep. Collapsed to 0 so the page opens at t=0
      // and the "seconds left" arithmetic below is exact.
      priv.activationRetryDelayMs = 0;
      let consent: () => void = () => {};
      priv.server.elicitInput = vi.fn(
        () =>
          new Promise((resolve) => {
            consent = () => resolve({ action: "accept" });
          }),
      );
      priv.secretEntryPageTtlMs = 60_000;
      let submit: (values: Record<string, string>) => void = () => {};
      priv.openSecretPage = vi.fn(async () => ({
        url: `http://127.0.0.1:5555/${"m".repeat(64)}`,
        elicitationId: "elicit-creds-slow",
        result: new Promise((resolve) => {
          submit = (values) => resolve({ kind: "submitted", values });
        }),
        close: vi.fn(),
      }));
      priv.openBrowser = vi.fn().mockResolvedValue(true);
      vi.mocked(connectToUpstream)
        .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
        .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
        .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));
      const messages: string[] = [];
      const activation = priv.activateOne("gh", (m: string) => messages.push(m));

      await vi.advanceTimersByTimeAsync(20_000);
      consent();
      await vi.advanceTimersByTimeAsync(0);
      const before = messages.length;
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS);
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS);
      const ticks = messages.slice(before);
      expect(ticks).toHaveLength(2);
      expect(ticks[0]).toContain("Still waiting for the masked entry page");
      // Elapsed counts the wait; the time left counts from the page's open:
      // 60s TTL - 20s consent - 5s/10s waited, as in the vault sibling -- NOT
      // the 55s/50s the wait-alone arithmetic would give.
      expect(ticks[0]).toContain("5s so far");
      expect(ticks[0]).toContain("35s before it expires");
      expect(ticks[1]).toContain("10s so far");
      expect(ticks[1]).toContain("30s before it expires");

      submit({ GITHUB_TOKEN: "typed-eventually" });
      const result = await activation;
      expect(result.ok).toBe(true);
      const settledAt = messages.length;
      await vi.advanceTimersByTimeAsync(PROGRESS_HEARTBEAT_MS * 3);
      expect(messages.slice(settledAt).filter((m) => m.includes("Still waiting"))).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a decline latches the asking for the session, the way the vault does", async () => {
    // A decline is a decision, not a slip. The vault path latches
    // immediately on decline; this path latches the same way. The budget
    // counter is a SECOND line of defence (for unrelated spawn failures
    // that don't answer the prompt), the latch is the FIRST.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "decline" });
    pagesTyping(priv, { GITHUB_TOKEN: "never-typed" });
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    // No page ever opened in a browser when the user said no.
    expect(priv.openBrowser).not.toHaveBeenCalled();
    // The latch is set; a second activate does not re-ask.
    expect(priv.credentialElicited.has("gh")).toBe(true);

    // The second activate goes straight to the give-up without an
    // elicitation: the raw spawn error, with no env-var hint -- the user said
    // no, and the refusal with its bundles.json hint is for the wall-shaped
    // latches only.
    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(second.message).toBe('Failed to load "gh": spawn failed');
  });

  it("an expired page does not latch: it says so, and the next activate opens a new page", async () => {
    // Expired is a user-away state. The user may simply have been away from
    // the keyboard when the TTL ran out, so the next activate gets to ask
    // once more. Mirrors the vault path: the refusal says the page expired
    // and that activating again opens a new one.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    // First page expires; second takes the value.
    pagesTyping(priv, null, { GITHUB_TOKEN: "typed-on-the-second-page" });
    // First activate: two rejections from runActivateOne, then the page
    // expires, so there is no post-elicitation retry. Second activate: two
    // more rejections, the second page takes the value, and the retry spawns.
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(connectToUpstream).toHaveBeenCalledTimes(2);
    // The user is told what happened to the page and that activating again
    // opens a new one -- not the raw "spawn failed" of the give-up path.
    expect(first.message).toContain("expired with nothing submitted");
    expect(first.message).toContain('Activate "gh" again for a new page');
    // Nothing is wrong with the server, so no dispatch penalty either.
    expect(priv.activationFailures.has("gh")).toBe(false);
    // No latch, but the expired ask was spent: one of MAX_CREDENTIAL_PROMPTS.
    expect(priv.credentialElicited.has("gh")).toBe(false);
    expect(priv.credentialPrompts.get("gh")).toBe(1);

    // The second activate gets another page (and a new opportunity to type).
    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(true);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
    expect(priv.elicitedEnv.get("gh")).toEqual({ GITHUB_TOKEN: "typed-on-the-second-page" });
  });

  it("a second expired page spends the last ask, and its refusal says no further prompts are coming", async () => {
    // Expiry does not latch, but it does spend budget. When the expired ask
    // was the last one MAX_CREDENTIAL_PROMPTS allows, "activate again for a
    // new page" would be a promise the next activate cannot keep: it would
    // get the raw spawn error with no page at all.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = pagesTyping(priv, null, null);
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const first = await priv.activateOne("gh");
    expect(first.message).toContain(
      `Activate "gh" again for a new page, or set GITHUB_TOKEN in its "env" in ${DEFINING_BUNDLES} -- the edit`,
    );

    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(false);
    expect(opened).toHaveLength(2);
    expect(priv.credentialPrompts.get("gh")).toBe(2);
    expect(second.message).toContain("expired with nothing submitted");
    expect(second.message).toContain(
      `No further prompts for "gh" this session: set GITHUB_TOKEN in its "env" in ${DEFINING_BUNDLES} and activate again`,
    );
    expect(second.message).not.toContain("for a new page");

    // And it was right: the next activate opens no page.
    const third = await priv.activateOne("gh");
    expect(third.ok).toBe(false);
    expect(opened).toHaveLength(2);
    expect(third.message).toBe('Failed to load "gh": spawn failed');
  });

  it("a page that cannot start latches and reports the env-var fix, so a follow-up activate skips the ask", async () => {
    // The two wall-shaped failures (no-page and no-browser) end the asking
    // for the session, the way a decline does. Expired is different -- a
    // user-away state -- and has its own tests above.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    priv.openSecretPage = vi.fn().mockRejectedValue(new Error("listen EADDRNOTAVAIL"));
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(priv.server.elicitInput).not.toHaveBeenCalled();
    expect(priv.openBrowser).not.toHaveBeenCalled();
    expect(priv.elicitedEnv.get("gh")).toBeUndefined();
    // The refusal names what went wrong AND the env-var path that would
    // skip the prompt, so a user who saw the vault message once recognises
    // the shape.
    expect(result.message).toContain("could not start the local page");
    expect(result.message).toContain("GITHUB_TOKEN");
    expect(result.message).toContain("bundles.json");
    expect(priv.credentialElicited.has("gh")).toBe(true);
    // The latch is already set when this refusal renders, so it must not
    // promise a new page: the next activate re-renders this same refusal.
    expect(result.message).toContain('No further prompts for "gh" this session');
    expect(result.message).not.toContain("for a new page");

    // A second activate does not re-ask; the latch holds. The wall is
    // a real failure that keeps biting, so the helpful env-var message
    // must come back on every attempt -- not the raw "spawn failed".
    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(0);
    expect(second.message).toContain("could not start the local page");
    expect(second.message).toContain("GITHUB_TOKEN");
    expect(second.message).toContain("bundles.json");
    expect(second.message).toContain('No further prompts for "gh" this session');
    // The latch held rather than a fresh ask hitting the same wall: a
    // no-page ask never reaches elicitInput either way, so count the page
    // opens and the asks spent instead.
    expect(priv.openSecretPage).toHaveBeenCalledTimes(1);
    expect(priv.credentialPrompts.get("gh")).toBe(1);
  });

  it("a browser that cannot be opened latches and reports the same env-var fix", async () => {
    // The no-browser shape is the OTHER wall, distinct from no-page: the
    // page started, the user said yes, the system browser launcher
    // returned false. The same latch semantics, the same helpful message,
    // and a follow-up activate re-renders the same refusal -- not the raw
    // "spawn failed".
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    pagesTyping(priv, { GITHUB_TOKEN: "never-reached" });
    priv.openBrowser = vi.fn().mockResolvedValue(false);
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    // The page opened (the user said yes to the consent) but the
    // browser launcher refused -- the page's own result never fires.
    expect(priv.openBrowser).toHaveBeenCalledTimes(1);
    expect(result.message).toContain("could not open a browser");
    expect(result.message).toContain("GITHUB_TOKEN");
    expect(result.message).toContain("bundles.json");
    expect(result.message).toContain('No further prompts for "gh" this session');
    expect(result.message).not.toContain("for a new page");
    expect(priv.credentialElicited.get("gh")).toBe("no-browser");

    // Follow-up activate: latch holds, same helpful message comes back.
    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(priv.credentialPrompts.get("gh")).toBe(1);
    expect(second.message).toContain("could not open a browser");
    expect(second.message).toContain("bundles.json");
    expect(second.message).toContain('No further prompts for "gh" this session');
  });

  it("shutdown closes a page that is still waiting for the credential", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    // runActivateOne sleeps 1s between its two attempts; the page's wait
    // would never let the test proceed anyway, so collapse the sleep to 0
    // and let the page's never-settling result hold the activation open.
    priv.activationRetryDelayMs = 0;
    let settle: (o: unknown) => void = () => {};
    const close = vi.fn(() => settle({ kind: "closed" }));
    priv.openSecretPage = vi.fn(async () => ({
      url: `http://127.0.0.1:6666/${"c".repeat(64)}`,
      elicitationId: "elicit-creds-shutdown",
      result: new Promise((r) => {
        settle = r;
      }),
      close,
    }));
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const pending = priv.activateOne("gh");
    // Wait for the form-mode consent to fire and the browser to be opened.
    // The page is registered on the instance set the moment the prompt
    // opens it, but the form-mode path opens the browser AFTER the consent
    // round-trip, so polling for the page alone is not enough. Polling
    // for `openBrowser.mock.calls.length` matches the vault shutdown test
    // and is deterministic once the consent has resolved.
    //
    // The setTimeout(10) yield before polling is load-bearing on every
    // machine, not a hedge for a slow one. The path runs two spawn
    // rejections, runActivateOne's retry sleep (0ms here, via
    // activationRetryDelayMs), an openSecretPage await, the consent
    // round-trip, and an openBrowser call. That retry sleep is a macrotask,
    // and `until` drains only microtasks, so polling alone never gets past
    // it. The yield has to fire AFTER the retry sleep, which is scheduled a
    // microtask after this line runs: a setTimeout(0) here lands in the same
    // timer bucket first and fires too early, so keep the delay above 1ms.
    await new Promise((r) => setTimeout(r, 10));
    await until(() => priv.secretEntryPages.size > 0 && vi.mocked(priv.openBrowser).mock.calls.length > 0);

    await server.shutdown();
    expect(close).toHaveBeenCalled();
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.message).toContain("shutting down");
    expect(priv.activationFailures.size).toBe(0);
    expect(priv.secretEntryPages.size).toBe(0);
    expect(priv.elicitedEnv.get("gh")).toBeUndefined();
  });

  it("never logs the submitted values, even when the spawn keeps rejecting the same key", async () => {
    // The page is the only place the values are typed; the broker must not
    // echo them into a log line that could outlive the session. One activate
    // walks the whole path that logs around a typed value: the spawn retry
    // lines before the ask, the ask, the retry that carries the value, and
    // the "still missing" line when the child rejects it. None of them may
    // carry the value.
    const logSpy = vi.spyOn(await import("../logger.js"), "log");
    try {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
      priv.server.getClientCapabilities = () => ({ elicitation: {} });
      priv.server.elicitInput = accept();
      const secretValue = "ghp_supersecret_token_value";
      pagesTyping(priv, { GITHUB_TOKEN: secretValue });
      // The child keeps rejecting with the same missing-credential error
      // after the user supplies the value -- the path that drives the
      // isElicitRetry branch's "values not accepted" message and the
      // activationFailures log line.
      vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

      const result = await priv.activateOne("gh");

      // The branch this test is about really ran, and the spy really sees
      // server.ts's log calls: without these, an empty capture would pass the
      // negative check below for nothing.
      expect(result.message).toContain("were not accepted");
      expect(logSpy).toHaveBeenCalledWith(
        "info",
        expect.stringContaining("Credentials still missing after the elicited retry"),
        expect.objectContaining({ namespace: "gh", missing: ["GITHUB_TOKEN"] }),
      );
      // Every JSON-encoded arg passed to log() across the test. The token
      // must appear in none of them -- anything written there is on disk.
      const blob = logSpy.mock.calls.map((args) => JSON.stringify(args)).join("\n");
      expect(blob).not.toContain(secretValue);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("the prompt names the server and the missing key, with agreement for one or many", async () => {
    // The page intro is what the user reads before typing -- it must name the
    // server so a multi-server user knows which prompt they are looking at,
    // and the missing keys so they know what is being asked for. The wording
    // also has to read correctly for one key and for several: the server is
    // the subject either way ("reported its missing key(s) on its own"), and
    // only the key-count words change -- "key"/"keys", "it"/"them".
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "aws", name: "AWS" }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();

    // One missing key.
    const openedOne = pagesTyping(priv, { GITHUB_TOKEN: "x" });
    vi.mocked(connectToUpstream).mockReset();
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));
    await priv.activateOne("gh");
    const introOne = openedOne[0].opts.intro;
    expect(introOne).toContain("gh");
    expect(introOne).toContain("GITHUB_TOKEN");
    expect(introOne).toContain("reported its missing key on its own");
    expect(introOne).toContain("keeps it in memory");
    expect(introOne).not.toContain("their");
    expect(openedOne[0].opts.title).toContain("a credential");
    expect(openedOne[0].opts.title).not.toContain("credentials");

    // Two missing keys: plural nouns, but still ONE server doing the
    // reporting.
    const openedMany = pagesTyping(priv, { AWS_ACCESS_KEY_ID: "AKIA", AWS_SECRET_ACCESS_KEY: "s3cr3t" });
    vi.mocked(connectToUpstream).mockReset();
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("aws", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"))
      .mockRejectedValueOnce(missingCredential("aws", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));
    await priv.activateOne("aws");
    const introMany = openedMany[0].opts.intro;
    expect(introMany).toContain("reported its missing keys on its own");
    expect(introMany).toContain("keeps them in memory");
    expect(introMany).not.toContain("their");
    expect(openedMany[0].opts.title).toContain("credentials");
  });

  it("does not prompt when the client declares no elicitation capability", async () => {
    // A non-elicitation client (some embedded hosts, older clients) hits
    // the !caps?.elicitation branch. The broker must NOT open a page or
    // call elicitInput, and the user gets the raw spawn error from the
    // give-up path. Without this test, a regression that lets the page
    // open on a non-elicitation client would slip through.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({});
    priv.server.elicitInput = vi.fn();
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "would-not-be-typed" });
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(priv.server.elicitInput).not.toHaveBeenCalled();
    // No page ever opened, no browser launch attempted.
    expect(opened).toHaveLength(0);
    expect(priv.openBrowser).not.toHaveBeenCalled();
    // The raw spawn error is what the user sees -- consistent with the
    // vault path on the same shape of client -- and no ask was spent.
    expect(result.message).toBe('Failed to load "gh": spawn failed');
    expect(priv.credentialPrompts.has("gh")).toBe(false);
    expect(priv.elicitedEnv.get("gh")).toBeUndefined();
  });

  it("a URL-mode client's expired page sends the completion notification and does not latch", async () => {
    // The vault block has this test for the passphrase shape. The
    // missing-credential prompt is the same elicitInput + masked-page
    // path, just with a different `why`; an expiry there must notify
    // the client (so it can drop the "waiting" state), say that the page
    // expired, AND leave the namespace unlatched so a follow-up activate
    // can ask once more.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = accept();
    const notify = vi.fn().mockResolvedValue(undefined);
    priv.server.createElicitationCompletionNotifier = vi.fn(() => notify);
    // First page expires; second takes the value.
    const opened = pagesTyping(priv, null, { GITHUB_TOKEN: "typed-on-the-second-page" });
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    // The completion notification was sent for the expired page's
    // elicitationId -- the client can drop its "waiting" state.
    expect(priv.server.createElicitationCompletionNotifier).toHaveBeenCalledWith(opened[0].page.elicitationId);
    expect(notify).toHaveBeenCalledTimes(1);
    // The user is told the page expired and that activating again opens a
    // new one, as the vault path does.
    expect(first.message).toContain("expired with nothing submitted");
    expect(first.message).toContain('Activate "gh" again for a new page');
    // No latch, though the expired ask was spent.
    expect(priv.credentialElicited.has("gh")).toBe(false);
    expect(priv.credentialPrompts.get("gh")).toBe(1);

    // The second activate gets another page (and a new opportunity to type).
    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(true);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
    expect(priv.elicitedEnv.get("gh")).toEqual({ GITHUB_TOKEN: "typed-on-the-second-page" });
  });

  it("a URL-mode client that declines latches the same way a form-mode client does", async () => {
    // URL-mode clients can also decline the prompt (the user can click
    // "decline" on a URL-mode URL the same way as on a form-mode consent).
    // The latch behavior must be identical: a follow-up activate skips
    // the ask, and the early check returns the raw spawn error (the
    // user decided).
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "decline" });
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "never-typed" });
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const first = await priv.activateOne("gh");
    expect(first.ok).toBe(false);
    // It really was the URL-mode request that got declined.
    const params = vi.mocked(priv.server.elicitInput).mock.calls[0][0] as any;
    expect(params.mode).toBe("url");
    expect(params.url).toBe(opened[0].page.url);
    // The page was listening for that link, and the decline closed it.
    expect(opened).toHaveLength(1);
    expect(opened[0].close).toHaveBeenCalled();
    expect(priv.credentialElicited.get("gh")).toBe("declined");

    // Follow-up: no second prompt, raw error surfaces.
    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(second.message).toBe('Failed to load "gh": spawn failed');
  });

  it("a decline of a prompt PRE-WARM raised spends its ask but does not latch (#233)", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: { form: {}, url: {} } });
    priv.server.elicitInput = vi
      .fn()
      .mockResolvedValueOnce({ action: "decline" })
      .mockResolvedValue({ action: "accept" });
    pagesTyping(priv, { GITHUB_TOKEN: "never-typed" }, { GITHUB_TOKEN: "typed-for-the-explicit-call" });
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) => {
      if (!cfg.env?.GITHUB_TOKEN) throw missingCredential("gh", "GITHUB_TOKEN");
      return makeConnection("gh", ["t"]);
    });

    expect((await priv.activateOne("gh", undefined, /* fromPrewarm */ true)).ok).toBe(false);
    expect(priv.credentialElicited.has("gh")).toBe(false);
    expect(priv.credentialPrompts.get("gh")).toBe(1);

    // The user's own activate is still asked.
    expect((await priv.activateOne("gh")).ok).toBe(true);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
  });

  it("defensive: a page result carrying no value latches with the empty reason, like a decline", async () => {
    // The shipped page cannot produce this: every input is `required`, and
    // its POST handler answers 400 "Every field is required." before it
    // settles (secret-entry-page.ts), so a real submission carries every
    // asked-for key non-empty. The broker still guards against a page
    // implementation that drifts, and this pins what the guard does: treat
    // it as a user decision, not a wall -- the latch with reason "empty"
    // makes the early check return null (raw spawn error), not the env-var
    // hint a wall-shaped failure gets.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    // A drifted page that settles "submitted" with none of the keys the
    // broker asked for.
    pagesTyping(priv, {});
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"));

    const first = await priv.activateOne("gh");
    // No value, so no retry: the activate's own two spawn attempts are all
    // there is, and the give-up path's raw spawn error is what the user sees.
    expect(first.ok).toBe(false);
    expect(connectToUpstream).toHaveBeenCalledTimes(2);
    expect(first.message).toBe('Failed to load "gh": spawn failed');
    expect(priv.elicitedEnv.get("gh")).toBeUndefined();
    // The latch with the "empty" reason was set.
    expect(priv.credentialElicited.get("gh")).toBe("empty");

    // A follow-up activate hits the early check and returns null.
    // The raw spawn error is what the user sees, not the env-var
    // hint a wall-shaped failure would surface.
    const second = await priv.activateOne("gh");
    expect(second.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(second.message).not.toContain("bundles.json");
  });

  it("a latch on one namespace does not block a different namespace from being prompted", async () => {
    // The latch is per-namespace. A decline on `gh` must not prevent
    // `aws` from being prompted, even within the same session and
    // prewarm batch. A regression that widened the latch key (e.g. a
    // single boolean) would lose every server in the session on one
    // decline -- this test pins the per-namespace scoping.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ namespace: "aws", name: "AWS" }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    // gh's prompt: decline. aws's prompt: accept, and the value is typed.
    priv.server.elicitInput = vi
      .fn()
      .mockResolvedValueOnce({ action: "decline" })
      .mockResolvedValueOnce({ action: "accept" });
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "never-typed" }, { AWS_ACCESS_KEY_ID: "AKIA" });
    // Both attempts on each namespace fail naming its key (runActivateOne's
    // own retry sleep is collapsed via activationRetryDelayMs = 0); aws
    // starts once its env carries the typed key.
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream).mockImplementation((async (cfg: UpstreamServerConfig) => {
      if (cfg.namespace === "aws" && cfg.env?.AWS_ACCESS_KEY_ID === "AKIA") return makeConnection("aws", ["t"]);
      throw missingCredential(cfg.namespace, cfg.namespace === "gh" ? "GITHUB_TOKEN" : "AWS_ACCESS_KEY_ID");
    }) as unknown as typeof connectToUpstream);

    const gh = await priv.activateOne("gh");
    expect(gh.ok).toBe(false);
    expect(priv.credentialElicited.get("gh")).toBe("declined");
    // gh's decline did not latch aws: the aws prompt ran, the page opened
    // for it (the second open), and the typed value reached elicitedEnv
    // and the child.
    const aws = await priv.activateOne("aws");
    expect(aws.ok).toBe(true);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
    expect(opened).toHaveLength(2);
    expect(opened[1].opts.fields.map((f) => f.name)).toEqual(["AWS_ACCESS_KEY_ID"]);
    expect(priv.credentialElicited.has("aws")).toBe(false);
    expect(priv.elicitedEnv.get("aws")).toEqual({ AWS_ACCESS_KEY_ID: "AKIA" });
  });

  it("a no-browser failure removes the page from secretEntryPages", async () => {
    // The page IS opened in the no-browser path (the user said yes to
    // the consent; the launcher refused). The finally in
    // collectSecretOnLoopbackPage closes it, but a regression that
    // skipped the close would hold the listener port open until
    // shutdown. Pin the size.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    pagesTyping(priv, { GITHUB_TOKEN: "never-typed" });
    priv.openBrowser = vi.fn().mockResolvedValue(false);
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    await priv.activateOne("gh");

    // No listener is held over.
    expect(priv.secretEntryPages.size).toBe(0);
    expect(priv.credentialElicited.get("gh")).toBe("no-browser");
  });

  it("defensive: a page result with an unrelated extra field does not bleed it into elicitedEnv", async () => {
    // The shipped page returns exactly the fields it was given, which are
    // the missing keys; this guards a page implementation that drifts (an
    // HTML input that slipped through, a future prompt regression). The
    // broker only iterates `missing`, so extras are dropped rather than
    // handed to this server's child as env.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_x", UNRELATED_FIELD: "should-not-leak" });
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");
    expect(result.ok).toBe(true);
    expect(priv.elicitedEnv.get("gh")).toEqual({ GITHUB_TOKEN: "ghp_x" });
    expect(priv.elicitedEnv.get("gh")).not.toHaveProperty("UNRELATED_FIELD");
  });

  it("defensive: a blank value on a re-ask does not overwrite a value supplied earlier", async () => {
    // The shipped page refuses an empty field with a 400 before it settles,
    // so this needs a drifted page -- which is what the `v.length > 0`
    // filter in maybeElicitAndRetry guards against. The child first rejects
    // on AWS_ACCESS_KEY_ID and the user supplies AKIA; the child then names
    // BOTH keys, so the second page asks for both again, and it comes back
    // with the first one blank. Without the filter, the
    // { ...supplied, ...values } merge would put the blank over AKIA.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "aws", name: "AWS" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = pagesTyping(
      priv,
      { AWS_ACCESS_KEY_ID: "AKIA" },
      { AWS_ACCESS_KEY_ID: "", AWS_SECRET_ACCESS_KEY: "s3cr3t" },
    );
    const noKeyId = missingCredential("aws", "AWS_ACCESS_KEY_ID");
    const noEither = missingCredential("aws", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY");
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(noKeyId)
      .mockRejectedValueOnce(noKeyId)
      .mockRejectedValueOnce(noEither)
      .mockRejectedValueOnce(noEither)
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("aws");
    expect(result.ok).toBe(true);
    // The second page really did ask for the supplied key again, so the
    // blank reached the filter.
    expect(opened).toHaveLength(2);
    expect(opened[1].opts.fields.map((f) => f.name)).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]);
    // The earlier value survived the blank, and the spawn that worked got it.
    expect(priv.elicitedEnv.get("aws")).toEqual({
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "s3cr3t",
    });
    expect(vi.mocked(connectToUpstream).mock.calls[4][0].env).toEqual({
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "s3cr3t",
    });
  });

  it("a prewarm activation that hits a no-page latches the same way a regular activate does", async () => {
    // The prewarm path calls maybeElicitAndRetry with fromPrewarm=true.
    // The latch logic does not branch on fromPrewarm, but the path is
    // worth pinning: a regression that special-cased prewarm (e.g. a
    // "not really prompted, just suggested" carve-out) would let a
    // no-browser / no-page prewarm open the page for every subsequent
    // explicit activate. Cap is left at default so the second activate
    // is not gate-blocked before maybeElicitAndRetry runs.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    priv.openSecretPage = vi.fn().mockRejectedValue(new Error("listen EADDRNOTAVAIL"));
    priv.openBrowser = vi.fn().mockResolvedValue(true);
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const first = await withoutRetryBackoff(() => priv.activateOne("gh", undefined, /* fromPrewarm */ true));
    expect(first.ok).toBe(false);
    // The latch was set during the prewarm, with the same reason the
    // regular-activate path would have used.
    expect(priv.credentialElicited.get("gh")).toBe("no-page");

    // The follow-up explicit activate sees the latch and re-renders
    // the helpful refusal -- not a fresh prompt.
    const second = await withoutRetryBackoff(() => priv.activateOne("gh"));
    expect(second.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(0);
    expect(second.message).toContain("could not start the local page");
    expect(second.message).toContain("bundles.json");
    expect(second.message).toContain('No further prompts for "gh" this session');
    // "Not a fresh prompt" needs its own proof: a fresh no-page ask never
    // reaches elicitInput either, and renders this same refusal. It would
    // open a second page and spend a second ask.
    expect(priv.openSecretPage).toHaveBeenCalledTimes(1);
    expect(priv.credentialPrompts.get("gh")).toBe(1);
  });

  it("drops the values the child rejected, and keeps the ones it accepted", async () => {
    // A value the child still names as missing after the retry does not
    // work. Keeping it made every later launch of this server carry it
    // (effectiveEntry fills the env from elicitedEnv), and left a plaintext
    // secret nobody can use in memory for the session. A child that
    // validates in order accepts AWS_ACCESS_KEY_ID, then rejects the typed
    // AWS_SECRET_ACCESS_KEY: only the second goes.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "aws", name: "AWS" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    pagesTyping(priv, { AWS_ACCESS_KEY_ID: "AKIA" }, { AWS_SECRET_ACCESS_KEY: "wrong-secret" });
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream).mockImplementation((async (cfg: UpstreamServerConfig) => {
      throw missingCredential("aws", cfg.env?.AWS_ACCESS_KEY_ID ? "AWS_SECRET_ACCESS_KEY" : "AWS_ACCESS_KEY_ID");
    }) as unknown as typeof connectToUpstream);

    const result = await priv.activateOne("aws");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("AWS_SECRET_ACCESS_KEY missing, so the values just provided were not accepted");
    expect(priv.elicitedEnv.get("aws")).toEqual({ AWS_ACCESS_KEY_ID: "AKIA" });
  });

  it("drops a rejected value entirely, so the next activate launches without it", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_wrong" });
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const first = await priv.activateOne("gh");
    expect(first.message).toContain("were not accepted");
    expect(priv.elicitedEnv.has("gh")).toBe(false);

    // The next activate's spawns carry no trace of the rejected token.
    vi.mocked(connectToUpstream).mockClear();
    priv.server.elicitInput = vi.fn().mockResolvedValue({ action: "decline" });
    await priv.activateOne("gh");
    const envs = vi.mocked(connectToUpstream).mock.calls.map(([cfg]) => cfg.env ?? {});
    expect(envs.length).toBeGreaterThan(0);
    for (const env of envs) expect(env).not.toHaveProperty("GITHUB_TOKEN");
  });

  it("a value set in bundles.json wins over a typed one, and the edit reaps the child launched with the typed one", async () => {
    // The refusals tell the user to set the key in bundles.json and activate
    // again, and that edit is picked up without a restart. With the typed
    // value merged over the file's, it was not: the launch identity still
    // carried the typed value, so the staleness check kept the child, and
    // every later launch put the typed value back over the file's.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    pagesTyping(priv, { GITHUB_TOKEN: "typed-this-session" });
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementation(async (cfg: UpstreamServerConfig) => ({
        ...makeConnection(cfg.namespace, ["t"]),
        config: cfg,
      }));

    expect((await priv.activateOne("gh")).ok).toBe(true);
    const launchedWith = priv.connections.get("gh").config;
    expect(launchedWith.env).toEqual({ GITHUB_TOKEN: "typed-this-session" });

    // The user pastes the same value into bundles.json: nothing to reap.
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub", env: { GITHUB_TOKEN: "typed-this-session" } }),
    ]);
    expect(priv.launchIsStale("gh", launchedWith)).toBeNull();

    // The user sets a DIFFERENT value: the running child is stale.
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub", env: { GITHUB_TOKEN: "from-bundles-json" } }),
    ]);
    expect(priv.launchIsStale("gh", launchedWith)).toBe("launch-config-changed");
    await priv.reconcileConfig(true);
    expect(priv.connections.has("gh")).toBe(false);

    // And the next activate launches it with the file's value.
    const again = await priv.activateOne("gh");
    expect(again.ok).toBe(true);
    const lastCall = vi.mocked(connectToUpstream).mock.calls.at(-1);
    expect(lastCall?.[0].env).toEqual({ GITHUB_TOKEN: "from-bundles-json" });
  });

  it("a typed value still fills a key bundles.json leaves empty", async () => {
    // `"GITHUB_TOKEN": ""` is a placeholder, exactly the gap the prompt fills.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub", env: { GITHUB_TOKEN: "", OTHER: "kept" } }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "typed" });
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockRejectedValueOnce(missingCredential("gh", "GITHUB_TOKEN"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(true);
    expect(opened).toHaveLength(1);
    expect(vi.mocked(connectToUpstream).mock.calls[2][0].env).toEqual({ GITHUB_TOKEN: "typed", OTHER: "kept" });
  });

  it("does not ask for a key bundles.json already sets: the typed answer would be ignored", async () => {
    // The file wins for a key it sets, so a value typed for it would be
    // stored, never used, and then reported "not accepted". The child saw
    // the file's value, so its raw error is the honest answer.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub", env: { GITHUB_TOKEN: "set-in-the-file" } }),
    ]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "would-be-ignored" });
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(result.message).toBe('Failed to load "gh": spawn failed');
    expect(opened).toHaveLength(0);
    expect(priv.server.elicitInput).not.toHaveBeenCalled();
    expect(priv.credentialPrompts.has("gh")).toBe(false);
  });

  it("read_tool's transient connect uses the same env as an activation: file first, typed values in the gaps", async () => {
    // One copy of the merge (effectiveEntry) for both paths, so read_tool
    // cannot inspect a server under an env activation would not give it.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub", env: { GITHUB_TOKEN: "from-bundles-json" } }),
    ]);
    priv.elicitedEnv.set("gh", { GITHUB_TOKEN: "typed-earlier", GITHUB_HOST: "typed-host" });
    vi.mocked(connectToUpstream).mockResolvedValueOnce(makeConnection("gh", ["create_issue"]));

    const result = await priv.handleReadTool("gh", "create_issue");

    expect(result.isError).toBeUndefined();
    expect(vi.mocked(connectToUpstream).mock.calls[0][0].env).toEqual({
      GITHUB_TOKEN: "from-bundles-json",
      GITHUB_HOST: "typed-host",
    });
    expect(vi.mocked(connectToUpstream).mock.calls[0][0].env).toEqual(priv.effectiveEntry(priv.config.servers[0]).env);
  });

  /** elicitInput rejects when the SDK's request timeout passes with no
   *  answer, and when the client refuses the request; both land in the same
   *  catch, on a page opened BEFORE the request went out. The vault block
   *  has the passphrase twin. */
  async function credentialPromptRequestRejects(caps: Record<string, unknown>) {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => caps;
    priv.server.elicitInput = vi.fn().mockRejectedValue(new Error("Request timed out"));
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "never-reached" });
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const result = await priv.activateOne("gh");

    expect(result.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    // The page was listening before the request went out; nothing else
    // closes it.
    expect(opened).toHaveLength(1);
    expect(opened[0].close).toHaveBeenCalled();
    expect(priv.secretEntryPages.size).toBe(0);
    // No consent, so no browser (form mode opens one only after a yes).
    expect(priv.openBrowser).not.toHaveBeenCalled();
    // A failed request still spends an ask, so a client failing it in a loop
    // cannot re-prompt on every activation -- but it does not latch: the
    // user never answered, so the next activate may ask again.
    expect(priv.credentialPrompts.get("gh")).toBe(1);
    expect(priv.credentialElicited.has("gh")).toBe(false);
    // Nothing to say about a page the user never saw: the raw spawn error.
    expect(result.message).toBe('Failed to load "gh": spawn failed');
  }

  it("a credential prompt whose request times out closes the page, opens no browser, and spends one ask (form-only client)", async () => {
    await credentialPromptRequestRejects({ elicitation: {} });
  });

  it("a credential prompt whose request times out closes the page, opens no browser, and spends one ask (URL-mode client)", async () => {
    await credentialPromptRequestRejects({ elicitation: { url: {} } });
  });

  it("refuses a credential prompt answered after the shutdown latch, and opens no browser for it", async () => {
    // A SIGTERM while the consent dialog is up (a round-trip of up to 60s).
    // The yes arrives after shutdown latched: no tab may be launched onto a
    // page shutdown() has closed, and the words are the shutdown refusal's,
    // not a "spawn failed" that invites a retry in a session that is ending.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn().mockImplementation(async () => {
      priv.shuttingDown = true;
      return { action: "accept" };
    });
    const opened = pagesTyping(priv, { GITHUB_TOKEN: "never-reached" });
    priv.activationRetryDelayMs = 0;
    vi.mocked(connectToUpstream).mockRejectedValue(missingCredential("gh", "GITHUB_TOKEN"));

    const result = await priv.activateOne("gh");

    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("shutting down");
    expect(priv.openBrowser).not.toHaveBeenCalled();
    expect(opened[0].close).toHaveBeenCalled();
    expect(priv.secretEntryPages.size).toBe(0);
    // Only the activate's own two spawn attempts: nothing after the latch.
    expect(connectToUpstream).toHaveBeenCalledTimes(2);
    expect(priv.activationFailures.size).toBe(0);
    expect(priv.elicitedEnv.has("gh")).toBe(false);
  });
});

describe("handleSecretsReport refusals", () => {
  let server: ConnectServer;
  let synthHome: string;

  beforeEach(() => {
    vi.clearAllMocks();
    // The report lists the vault's KEY NAMES from ~/.yaw-mcp/secrets.json;
    // point homedir() at an empty temp dir so the developer's real vault is
    // never read (USERPROFILE on win32, HOME on POSIX).
    synthHome = mkdtempSync(join(tmpdir(), "yaw-mcp-secrets-report-"));
    vi.stubEnv("HOME", synthHome);
    vi.stubEnv("USERPROFILE", synthHome);
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
    vi.unstubAllEnvs();
    rmSync(synthHome, { recursive: true, force: true });
  });

  // A configured server missing from getProfiledActiveServers() is ALWAYS
  // disabled or profile-blocked, and spawnGateRefusal words exactly those two
  // -- there is no third state for this branch to report.
  it("names the bundles.json toggle for an installed-but-disabled server", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", isActive: false })]);

    const result = await priv.handleSecretsReport("gh");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("installed but disabled");
    expect(result.content[0].text).toContain('"isActive": true');
    // This tool's own verb, not read_tool's "inspect its tools".
    expect(result.content[0].text).toContain("try again to report its secrets");
  });

  it("names the profile for a profile-blocked server", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    priv.profile = { path: "/proj/.yaw-mcp/config.json", blocked: ["gh"] };

    const result = await priv.handleSecretsReport("gh");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not allowed by the project profile at /proj/.yaw-mcp/config.json");
  });

  it("reports an unconfigured namespace as not installed", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);

    const result = await priv.handleSecretsReport("nope");

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('No installed server with namespace "nope"');
  });
});

// ---------------------------------------------------------------------------
// Deferred-load notification fan-out. A first tools/call on a dormant server
// activates it and tells the client its lists moved. When several calls race
// for the SAME dormant server they share one activation, so they must also
// share one notification -- each racer notifying made a client like Claude
// Code refetch the whole catalog once per racer for a single load.
// ---------------------------------------------------------------------------

describe("concurrent deferred first calls", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("sends ONE list_changed triplet for one deferred load, however many callers raced for it", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.toolCache.set("gh", [{ name: "foo" }, { name: "bar" }]);
    priv.rebuildRoutes();
    // Both routes are placeholders: neither caller has a live connection yet.
    expect(priv.toolRoutes.get("gh_foo")?.deferred).toBe(true);
    expect(priv.toolRoutes.get("gh_bar")?.deferred).toBe(true);

    const tools = vi.spyOn(priv.server, "sendToolListChanged").mockResolvedValue(undefined);
    const resources = vi.spyOn(priv.server, "sendResourceListChanged").mockResolvedValue(undefined);
    const prompts = vi.spyOn(priv.server, "sendPromptListChanged").mockResolvedValue(undefined);

    // Hold the spawn open so the second call lands while the first activation
    // is still in flight. That window is the only one in which a joiner can
    // duplicate the notification, so a mock that resolves immediately would
    // pass on a build without the fix.
    let finishConnect: (conn: UpstreamConnection) => void = () => {};
    const connecting = new Promise<UpstreamConnection>((resolve) => {
      finishConnect = resolve;
    });
    vi.mocked(connectToUpstream).mockReturnValue(connecting as never);

    const conn = makeConnection("gh", ["foo", "bar"]);
    conn.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });

    const first = priv.handleToolCall("gh_foo", {});
    await until(() => priv.activationInflight.has("gh"));
    const second = priv.handleToolCall("gh_bar", {});
    await until(() => vi.mocked(connectToUpstream).mock.calls.length > 0);
    finishConnect(conn);

    const [a, b] = await Promise.all([first, second]);
    // Both calls reached the upstream -- the joiner rebuilds its routes
    // locally, so skipping the NOTIFY half must not cost it its dispatch.
    expect(a.isError).toBeUndefined();
    expect(b.isError).toBeUndefined();
    expect(connectToUpstream).toHaveBeenCalledTimes(1);

    expect(tools).toHaveBeenCalledTimes(1);
    expect(resources).toHaveBeenCalledTimes(1);
    expect(prompts).toHaveBeenCalledTimes(1);
  });
});

describe("auto-loaded pack visibility under gateway exposure", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  it("advertises every loaded pack member in tools/list, not just in this.connections", async () => {
    // The feature's whole claim is that it skips the discover + activate
    // round-trip. Connecting the pack without recording it in
    // sessionActivated spends a cap slot and a child process on tools the
    // client still cannot see, because gateway exposure keys tools/list on
    // exactly that set -- so the stated purpose does not hold.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ id: "gh-id", namespace: "gh", name: "GitHub" }),
      makeServerConfig({ id: "linear-id", namespace: "linear", name: "Linear" }),
    ]);
    // Three bursts of (gh, linear) -> one detected pack at frequency 3.
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) {
      priv.packDetector.recordCall("gh", "create_issue", t0 + i * 300_000);
      priv.packDetector.recordCall("linear", "list_issues", t0 + i * 300_000 + 1000);
    }
    vi.mocked(connectToUpstream).mockImplementation(async (cfg: UpstreamServerConfig) =>
      makeConnection(cfg.namespace, ["do_thing"]),
    );
    // Pinned blank: resolveToolExposure reads the env on every tools/list, so
    // an exported YAW_MCP_TOOL_EXPOSURE=full would advertise both namespaces
    // regardless of sessionActivated and make the assertion vacuous.
    vi.stubEnv("YAW_MCP_TOOL_EXPOSURE", "");

    await priv.autoLoadRecurringPack();

    // Not vacuous the other way either: both really connected, so the only
    // thing under test is whether tools/list surfaces them.
    expect(priv.connections.get("gh")?.status).toBe("connected");
    expect(priv.connections.get("linear")?.status).toBe("connected");
    const listed = await listedUpstreamToolNames(priv);
    expect(listed).toContain("gh_do_thing");
    expect(listed).toContain("linear_do_thing");
  });
});

describe("upstream tools/list_changed re-learns the tool cache", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("refreshes toolCache so the post-eviction deferred routes carry the new names", async () => {
    // Rebuilding routes from the refreshed connection is only half of it:
    // this.toolCache is what every COLD reader uses (deferred routes after an
    // idle eviction, discover's `known tools:` line, the BM25 corpus, the next
    // state.json save), so leaving it stale keeps all four serving the
    // pre-change list until the namespace is activated again.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    const toolsChanged = vi.spyOn(priv.server, "sendToolListChanged").mockResolvedValue(undefined);
    vi.spyOn(priv.server, "sendResourceListChanged").mockResolvedValue(undefined);
    vi.spyOn(priv.server, "sendPromptListChanged").mockResolvedValue(undefined);

    const conn = makeConnection("gh", ["old_tool"]);
    priv.connections.set("gh", conn);
    priv.toolCache.set("gh", [{ name: "old_tool" }]);
    priv.toolCacheLearnedAt.set("gh", 1);

    // upstream.ts re-lists onto the SAME connection object and only then fires
    // the callback, so this is the state the handler actually observes.
    conn.tools = makeConnection("gh", ["new_tool"]).tools;
    priv.onUpstreamListChanged("gh");
    // Drain the fire-and-forget refreshRoutesAndNotify before touching routes.
    await until(() => toolsChanged.mock.calls.length > 0);

    expect(priv.toolCache.get("gh").map((t: { name: string }) => t.name)).toEqual(["new_tool"]);
    expect(priv.toolCacheLearnedAt.get("gh")).toBeGreaterThan(1);

    // Drop the connection the way the idle reaper does. The deferred routes
    // rebuilt from the learned cache must follow the change.
    priv.connections.delete("gh");
    priv.rebuildRoutes();
    expect(priv.toolRoutes.get("gh_new_tool")?.deferred).toBe(true);
    expect(priv.toolRoutes.has("gh_old_tool")).toBe(false);
  });
});

describe("elicitation retry vs the concurrent-server cap", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("connects the retry even when other namespaces filled the cap while the prompt was open", async () => {
    // By the time the retry runs the user has already typed the credential.
    // Refusing it there spends that input for nothing -- and the reservation
    // this namespace still holds is deliberately NOT a self-allowance in
    // evaluateCapFor, so only the explicit skipCap keeps the retry alive.
    const priv = getPrivate(server);
    priv.serverCap = 1;
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" }), makeServerConfig({ namespace: "busy" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = vi.fn().mockImplementation(async () => {
      // The window the finding is about: an unrelated namespace takes the
      // last slot while the modal is up. gh cleared the cap on the way in.
      priv.connections.set("busy", makeConnection("busy", ["t"]));
      return { action: "accept" };
    });
    // The credential is typed on the masked-entry page, not in the dialog.
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_x" });
    // Both attempts of the first pass fail naming the credential; the elicited
    // retry is the third call and succeeds.
    vi.mocked(connectToUpstream)
      .mockRejectedValueOnce(new Error("GITHUB_TOKEN is required"))
      .mockRejectedValueOnce(new Error("GITHUB_TOKEN is required"))
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await withoutRetryBackoff(() => priv.activateOne("gh"));

    expect(result.ok).toBe(true);
    expect(result.capped).toBeUndefined();
    // Pin the SHAPE, not just the outcome: two failures plus exactly one
    // elicited retry, so a path that succeeded some other way could not
    // satisfy the assertions above.
    expect(connectToUpstream).toHaveBeenCalledTimes(3);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    expect(priv.connections.get("gh")?.status).toBe("connected");
    // The cap really was full when the retry ran.
    expect(priv.connections.get("busy")?.status).toBe("connected");
  });

  it("asks once per activate when the child keeps reporting the same key missing", async () => {
    // The prompt budget is per NAMESPACE, not per activate. The elicited retry
    // re-enters runActivateOne, so without the isElicitRetry guard the nested
    // maybeElicitAndRetry saw asked=1 < 2 and opened a SECOND, byte-identical
    // modal in the same breath as the first -- nothing new for the user to
    // type, the whole budget spent, six spawns and their retry sleeps inside
    // one activate, and the namespace latched for the session.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    // The credential is typed on the masked-entry page, not in the dialog: a
    // wrong value on each of the two pages this test gets to open.
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_wrong" }, { GITHUB_TOKEN: "ghp_wrong_again" });
    // The child never accepts the value: every spawn reports the same key.
    const stillMissing = new ActivationError("boom", "unknown", "GITHUB_TOKEN is required\n");
    vi.mocked(connectToUpstream).mockRejectedValue(stillMissing);

    const first = await withoutRetryBackoff(() => priv.activateOne("gh"));

    expect(first.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(1);
    // One ask spent, not the whole budget.
    expect(priv.credentialPrompts.get("gh")).toBe(1);
    // And it says what happened, rather than repeating the raw spawn error.
    expect(first.message).toContain("were not accepted");
    expect(first.message).toContain('Activate "gh" again');

    // The budget survived, so the NEXT explicit activate still gets to ask --
    // which is the point of not burning it inside the first one.
    const second = await withoutRetryBackoff(() => priv.activateOne("gh"));
    expect(second.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
    expect(priv.credentialPrompts.get("gh")).toBe(2);
    // That ask spent the last of the budget, so this one must NOT invite
    // another activate it would refuse to prompt for.
    expect(second.message).toContain("No further prompts");

    // Budget exhausted: no third modal.
    const third = await withoutRetryBackoff(() => priv.activateOne("gh"));
    expect(third.ok).toBe(false);
    expect(priv.server.elicitInput).toHaveBeenCalledTimes(2);
  });

  it("books the activation failure on the first activate, not only once the budget runs out", async () => {
    // The isElicitRetry branch RETURNS a result, and runActivateOne hands that
    // straight back -- above the give-up path that records the failure. So the
    // branch has to book it itself: formatHealthWarning (discover's
    // `warn: last activation failed` line) and healthFactor (dispatch routing)
    // both read activationFailures, and a namespace that cannot start looked
    // healthy to both until the whole prompt budget was spent.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    priv.server.elicitInput = accept();
    // The credential is typed on the masked-entry page, not in the dialog.
    pagesTyping(priv, { GITHUB_TOKEN: "ghp_x" });
    vi.mocked(connectToUpstream).mockRejectedValue(
      new ActivationError("boom", "unknown", "GITHUB_TOKEN is required\n"),
    );
    // A discover body memoized before the failure: the failure touches nothing
    // in the cache KEY, so only an explicit invalidation stops a re-discover
    // inside the 3s TTL replaying the pre-failure text.
    priv.discoverCache = { key: "k", result: { content: [] }, expires: Date.now() + 3000 };

    const first = await withoutRetryBackoff(() => priv.activateOne("gh"));

    expect(first.ok).toBe(false);
    expect(first.message).toContain("were not accepted");
    // Booked here, on the first activate -- the budget still has an ask left.
    expect(priv.credentialPrompts.get("gh")).toBe(1);
    expect(priv.activationFailures.get("gh")?.message).toBe("boom");
    expect(priv.discoverCache).toBeNull();
  });

  it("asks for a key the prompt never supplied instead of calling the supplied ones rejected", async () => {
    // A child that validates its keys SEQUENTIALLY rejects on
    // AWS_ACCESS_KEY_ID, then -- once that one is accepted -- on
    // AWS_SECRET_ACCESS_KEY. Keying the guard on isElicitRetry alone read that
    // second rejection as "the values just provided were not accepted", which
    // is false (the first one was accepted fine) and never asked for the key
    // it actually names. A key nobody has typed yet is new information, not a
    // byte-identical second modal, so it earns a normal budget-bounded ask.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "aws" })]);
    priv.server.getClientCapabilities = () => ({ elicitation: {} });
    const elicit = accept();
    priv.server.elicitInput = elicit;
    // The credentials are typed on the masked-entry page, not in the dialog.
    // The first page takes the key id; the second takes the secret. Each ask
    // opens a page of its own.
    const opened = pagesTyping(priv, { AWS_ACCESS_KEY_ID: "AKIA" }, { AWS_SECRET_ACCESS_KEY: "s3cr3t" });
    const noKeyId = new ActivationError("boom", "unknown", "AWS_ACCESS_KEY_ID is required\n");
    const noSecret = new ActivationError("boom", "unknown", "AWS_SECRET_ACCESS_KEY is required\n");
    vi.mocked(connectToUpstream)
      // Both spawn attempts of the first pass want the key id.
      .mockRejectedValueOnce(noKeyId)
      .mockRejectedValueOnce(noKeyId)
      // The key id was accepted; the child now names the NEXT one.
      .mockRejectedValueOnce(noSecret)
      .mockRejectedValueOnce(noSecret)
      // Both supplied, so it starts.
      .mockImplementationOnce(async (cfg: UpstreamServerConfig) => makeConnection(cfg.namespace, ["t"]));

    const result = await withoutRetryBackoff(() => priv.activateOne("aws"));

    expect(result.ok).toBe(true);
    expect(result.message).not.toContain("were not accepted");
    expect(elicit).toHaveBeenCalledTimes(2);
    expect(opened).toHaveLength(2);
    // The second page names the new key, not a re-run of the first.
    expect(opened[1].opts.fields.map((f) => f.name)).toEqual(["AWS_SECRET_ACCESS_KEY"]);
    // Both values survived into the env the working spawn was given.
    expect(priv.elicitedEnv.get("aws")).toEqual({
      AWS_ACCESS_KEY_ID: "AKIA",
      AWS_SECRET_ACCESS_KEY: "s3cr3t",
    });
    // Nothing was booked against a server that did, in the end, start.
    expect(priv.activationFailures.has("aws")).toBe(false);
  });
});

describe("discover match summary", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("does not surface unrelated tools for a stopword-laden context", () => {
    // The per-tool match is a bare set intersection with no IDF, so a query
    // carrying "the" / "with" hit every tool whose DESCRIPTION happened to
    // contain one -- and the 5-hit cap then filled with whatever came first in
    // list order, dropping the tool that genuinely matched.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", description: "Issue tracker" })]);
    priv.toolCache.set("gh", [
      { name: "list_runners", description: "List the self-hosted runners" },
      { name: "get_workflow", description: "Fetch the workflow definition" },
      { name: "list_branches", description: "Enumerate the branches with their heads" },
      { name: "read_file", description: "Read the file contents" },
      { name: "list_commits", description: "Walk the commit log with pagination" },
      { name: "create_issue", description: "Open a bug report" },
    ]);

    const text = priv.handleDiscover("create the issue with the label").content[0].text;
    const lines = text.split("\n");
    const header = lines.indexOf("Matches for your query:");
    expect(header).toBeGreaterThanOrEqual(0);
    const summary = lines[header + 1];

    // The one genuine hit is a NAME match on create/issue and survives.
    expect(summary).toContain("create_issue");
    // Every other tool matched only through a closed-class word. Asserting
    // each by name also catches the empty-hits fallback, which would return
    // the first three tools in list order.
    expect(summary).not.toContain("list_runners");
    expect(summary).not.toContain("get_workflow");
    expect(summary).not.toContain("list_branches");
    expect(summary).not.toContain("read_file");
    expect(summary).not.toContain("list_commits");
  });

  it("drops the ranker's longer function-word list, not a shorter copy of it", () => {
    // "what" / "does" / "use" / "when" are in relevance.ts's
    // QUERY_FUNCTION_WORDS but were missing from the summary's own shorter
    // list, so each still counted as a description hit here.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", description: "Issue tracker" })]);
    priv.toolCache.set("gh", [
      { name: "list_runners", description: "Shows what runners exist" },
      { name: "get_workflow", description: "Use when a workflow fails" },
      { name: "list_branches", description: "Does a branch listing" },
      { name: "create_issue", description: "Open a bug report" },
    ]);

    const text = priv.handleDiscover("what does create issue use when").content[0].text;
    const lines = text.split("\n");
    const header = lines.indexOf("Matches for your query:");
    expect(header).toBeGreaterThanOrEqual(0);
    const summary = lines[header + 1];

    expect(summary).toContain("create_issue");
    expect(summary).not.toContain("list_runners");
    expect(summary).not.toContain("get_workflow");
    expect(summary).not.toContain("list_branches");
  });

  it("keeps a late NAME match when earlier tools already fill the 5-hit cap by description", () => {
    // The other half of the same fix: hits are collected in full and only
    // then capped, so a tool matching on NAME outranks five earlier tools
    // that merely mention the term in prose. Breaking out of the loop at
    // five dropped it purely for being last in list order.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", description: "Issue tracker" })]);
    priv.toolCache.set("gh", [
      { name: "list_runners", description: "Report an issue with a runner" },
      { name: "get_workflow", description: "Diagnose an issue in a workflow" },
      { name: "list_branches", description: "Find an issue branch" },
      { name: "read_file", description: "Locate an issue in a file" },
      { name: "list_commits", description: "Trace an issue to a commit" },
      { name: "create_issue", description: "Open a bug report" },
    ]);

    const text = priv.handleDiscover("issue").content[0].text;
    const lines = text.split("\n");
    const header = lines.indexOf("Matches for your query:");
    expect(header).toBeGreaterThanOrEqual(0);
    const summary = lines[header + 1];

    // Last in list order, first in the summary.
    expect(summary).toContain("create_issue");
    // The cap still applies -- five hits, so the last description-only match
    // is the one that falls off, not the name match.
    expect(summary).not.toContain("list_commits");
  });
});

describe("find_tool", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  // A cold server whose tool list is known only from the learned cache --
  // the case find_tool exists for. Nothing here is connected. Seeds the
  // learned map of the test's server as a side effect and returns the entry.
  const cold = (namespace: string, tools: Array<{ name: string; description?: string }>) => {
    getPrivate(server).toolCache.set(namespace, tools);
    return makeServerConfig({ namespace, name: namespace });
  };

  it("refuses an empty query instead of returning the whole catalog", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([cold("gh", [{ name: "create_issue" }])]);
    const result = await priv.handleToolCall("mcp_connect_find_tool", { query: "   " });
    expect(result.content[0].text).toContain("needs a query");
    expect(result.content[0].text).not.toContain("create_issue");
    // A refusal, flagged like dispatch's empty-intent refusal.
    expect(result.isError).toBe(true);
  });

  it("coerces a non-string query rather than throwing out of the tokenizer", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([cold("gh", [{ name: "create_issue" }])]);
    // The low-level Server does not validate against inputSchema, so this
    // shape really can arrive from a misbehaving client.
    const result = await priv.handleToolCall("mcp_connect_find_tool", { query: 42 });
    // isError is the empty-query refusal's own flag; the text proves it is
    // that refusal and not a thrown tokenizer error.
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("needs a query");
  });

  it("says so plainly when nothing is installed", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([]);
    const result = await priv.handleToolCall("mcp_connect_find_tool", { query: "create an issue" });
    expect(result.content[0].text).toContain("yaw-mcp add");
  });

  it("finds a tool on a server that has never been loaded", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      cold("gh", [{ name: "create_issue", description: "Open a new issue" }]),
      cold("pg", [{ name: "query", description: "Run SQL" }]),
    ]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "create issue" })).content[0].text;
    expect(text).toContain("gh_create_issue");
    expect(text).not.toContain("pg_query");
    // Nothing was contacted: a cold hit must SAY its schema is unavailable
    // rather than omit the line, which reads as "takes no arguments".
    expect(text).toContain("schema not loaded");
  });

  it("carries the input schema for a hit on a loaded server", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([cold("gh", [{ name: "create_issue", description: "Open a new issue" }])]);
    priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "create issue" })).content[0].text;
    expect(text).toContain("[loaded]");
    expect(text).toContain("input schema");
    expect(text).not.toContain("schema not loaded");
  });

  it("reports no match without inventing one", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([cold("gh", [{ name: "create_issue", description: "Open a new issue" }])]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "resize an image" })).content[0].text;
    expect(text).toContain("No configured server has a tool matching");
    expect(text).not.toContain("gh_create_issue");
  });

  it("caps at the default limit and says how many were withheld", async () => {
    const priv = getPrivate(server);
    const many = Array.from({ length: 14 }, (_, i) => ({ name: `issue_op_${i}`, description: "issue work" }));
    priv.config = makeConfig([cold("gh", many)]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "issue" })).content[0].text;
    expect(text).toContain("(10 of 14)");
    expect(text).toContain("4 more match");
  });

  it("honours an explicit limit", async () => {
    const priv = getPrivate(server);
    const many = Array.from({ length: 14 }, (_, i) => ({ name: `issue_op_${i}`, description: "issue work" }));
    priv.config = makeConfig([cold("gh", many)]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "issue", limit: 3 })).content[0].text;
    expect(text).toContain("(3 of 14)");
    expect(text).toContain("11 more match");
  });

  it("clamps a hostile limit to the ceiling rather than dumping the catalog", async () => {
    const priv = getPrivate(server);
    const many = Array.from({ length: 80 }, (_, i) => ({ name: `issue_op_${i}`, description: "issue work" }));
    priv.config = makeConfig([cold("gh", many)]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "issue", limit: 9999 })).content[0].text;
    expect(text).toContain("(50 of 80)");
    // Raising `limit` past the cap is clamped back to this page, so the tail
    // must not tell the model to do exactly that.
    expect(text).toContain("30 more match; narrow the query (limit is capped at 50).");
    expect(text).not.toContain('raise "limit"');
  });

  it("labels a blockedTools-denied hit [blocked] and never points at it as usable", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      cold("gh", [{ name: "delete_issue", description: "Delete an issue" }]),
      cold("linear", [{ name: "issue_create", description: "Create an issue" }]),
    ]);
    priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_*"] };
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "issue" })).content[0].text;
    expect(text).toContain("gh_delete_issue [blocked]");
    expect(text).not.toContain('activate "gh"');
    expect(text).toContain('To use one: mcp_connect_activate with server "linear".');
    expect(text).not.toContain('server "gh"');
  });

  it("fills the page with usable hits when blocked tools outrank more than limit of them", async () => {
    const priv = getPrivate(server);
    const blocked = Array.from({ length: 3 }, (_, i) => ({
      name: `delete_issue_${i}`,
      description: "Delete an issue",
    }));
    const usable = Array.from({ length: 3 }, (_, i) => ({ name: `tracker_${i}`, description: "issue" }));
    priv.config = makeConfig([cold("gh", blocked), cold("linear", usable)]);
    // Precondition, before the profile blocks anything: the soon-blocked
    // tools really do outrank the usable ones, so a plain slice of the
    // ranking would fill the page with them.
    const raw = (await priv.handleToolCall("mcp_connect_find_tool", { query: "delete issue", limit: 2 })).content[0]
      .text;
    expect(raw).toContain("gh_delete_issue_");
    expect(raw).not.toContain("linear_tracker");
    priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_*"] };
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "delete issue", limit: 2 })).content[0]
      .text;
    expect(text).toContain("(2 of 6)");
    expect(text).toContain("linear_tracker_0");
    expect(text).toContain("linear_tracker_1");
    expect(text).not.toContain("[blocked]");
    expect(text).toContain('To use one: mcp_connect_activate with server "linear".');
    expect(text).toContain('4 more match (3 of them blocked); raise "limit" to see them.');
  });

  it("reaches usable hits past fifty blocked ones at the limit ceiling", async () => {
    const priv = getPrivate(server);
    const blocked = Array.from({ length: 55 }, (_, i) => ({
      name: `delete_issue_${i}`,
      description: "Delete an issue",
    }));
    priv.config = makeConfig([cold("gh", blocked), cold("linear", [{ name: "tracker", description: "issue" }])]);
    priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_*"] };
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "delete issue", limit: 50 })).content[0]
      .text;
    expect(text).toContain("(50 of 56)");
    expect(text).toContain("linear_tracker");
    expect(text).toContain('To use one: mcp_connect_activate with server "linear".');
    // The usable hit leads; the 49 blocked ones that fit follow it.
    expect(text.indexOf("linear_tracker")).toBeLessThan(text.indexOf("[blocked]"));
    expect(text).toContain('6 more match, all blocked by the profile\'s "blockedTools" list.');
    expect(text).not.toContain('raise "limit"');
  });

  it("says every match is blocked rather than naming a server to activate", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([cold("gh", [{ name: "delete_issue", description: "Delete an issue" }])]);
    priv.profile = { path: "/h/.yaw-mcp/config.json", blockedTools: ["gh_delete_issue"] };
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "delete issue" })).content[0].text;
    expect(text).toContain("gh_delete_issue [blocked]");
    expect(text).not.toContain("schema not loaded");
    expect(text).not.toContain("mcp_connect_activate");
    expect(text).toContain('blocked by the profile\'s "blockedTools" list');
  });

  it("clamps a zero or negative limit up to one", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([cold("gh", [{ name: "create_issue" }, { name: "close_issue" }])]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "issue", limit: 0 })).content[0].text;
    expect(text).toContain("(1 of 2)");
  });

  it("names the namespace to activate, and the runners-up", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      cold("gh", [{ name: "create_issue", description: "issue" }]),
      cold("linear", [{ name: "issue_create", description: "issue" }]),
    ]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "create issue" })).content[0].text;
    expect(text).toContain("mcp_connect_activate");
    expect(text).toMatch(/server "(gh|linear)"/);
    expect(text).toContain("(or ");
  });

  it("does not offer runners-up when every hit is on one server", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([cold("gh", [{ name: "create_issue" }, { name: "close_issue" }])]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "issue" })).content[0].text;
    expect(text).toContain('server "gh"');
    expect(text).not.toContain("(or ");
  });

  it("skips a server the active profile excludes", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      cold("gh", [{ name: "create_issue", description: "issue" }]),
      cold("linear", [{ name: "issue_create", description: "issue" }]),
    ]);
    priv.profile = { servers: ["gh"] };
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "create issue" })).content[0].text;
    expect(text).toContain("gh_create_issue");
    expect(text).not.toContain("linear_issue_create");
  });

  it("never searches a tool list written on the config entry itself", async () => {
    // bundles.json cannot carry `toolCache`; only the learned list counts.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "gh", toolCache: [{ name: "entry_tool", description: "issue" }] }),
    ]);
    const text = (await priv.handleToolCall("mcp_connect_find_tool", { query: "entry tool issue" })).content[0].text;
    expect(text).not.toContain("gh_entry_tool");
  });
});

describe("observation meta-tools advance the idle clock", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("YAW_MCP_IDLE_THRESHOLD", "");
    vi.stubEnv("MCP_CONNECT_IDLE_THRESHOLD", "");
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  // Every meta-tool that only READS. The clock used to advance solely on
  // proxied calls, so a session that spoke exclusively to the broker never
  // ticked at all and held every child process for as long as the client
  // stayed connected.
  const OBSERVATIONS: Array<[string, Record<string, unknown>]> = [
    ["mcp_connect_health", {}],
    ["mcp_connect_suggest", {}],
    ["mcp_connect_find_tool", { query: "anything" }],
    ["mcp_connect_bundles", { action: "list" }],
    ["mcp_connect_discover", {}],
  ];

  for (const [name, args] of OBSERVATIONS) {
    it(`${name} ages every loaded server by one`, async () => {
      const priv = getPrivate(server);
      priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
      priv.connections.set("gh", makeConnection("gh", ["create_issue"]));
      priv.idleCallCounts.set("gh", 0);

      await priv.handleToolCall(name, args);
      expect(priv.idleCallCounts.get("gh")).toBe(1);
    });
  }

  it("credits nothing, so no server is spared by an observation", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
    priv.connections.set("gh", makeConnection("gh"));
    priv.connections.set("slack", makeConnection("slack"));
    priv.idleCallCounts.set("gh", 3);
    priv.idleCallCounts.set("slack", 0);

    await priv.handleToolCall("mcp_connect_health", {});
    expect(priv.idleCallCounts.get("gh")).toBe(4);
    expect(priv.idleCallCounts.get("slack")).toBe(1);
  });

  it("reaps a server that crosses the threshold on meta traffic alone", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
    priv.connections.set("gh", makeConnection("gh"));
    priv.idleCallCounts.set("gh", resolveIdleThreshold() - 1);

    await priv.handleToolCall("mcp_connect_health", {});
    expect(priv.connections.has("gh")).toBe(false);
  });

  it("does not add a phantom entry to the recent-call history", async () => {
    // The adaptive threshold is computed from that history. An observation
    // credits no namespace, so it must not push a record -- doing so would
    // let meta traffic buy a server extra patience it never earned.
    const priv = getPrivate(server);
    priv.connections.set("gh", makeConnection("gh"));
    const before = priv.recentToolCalls.length;

    await priv.handleToolCall("mcp_connect_health", {});
    expect(priv.recentToolCalls.length).toBe(before);
  });

  it("does not age the server activate just loaded", async () => {
    // activate is NOT an observation: it IS the loaded set. runActivateOne
    // resets the namespace it loads, so an activate immediately followed by a
    // discover leaves the fresh server at zero, not one.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
    priv.connections.set("gh", makeConnection("gh"));
    priv.idleCallCounts.set("gh", 0);

    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    expect(priv.idleCallCounts.get("gh") ?? 0).toBe(0);
  });

  it("does not age anything on deactivate", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
    priv.connections.set("gh", makeConnection("gh"));
    priv.connections.set("slack", makeConnection("slack"));
    priv.idleCallCounts.set("slack", 2);

    await priv.handleToolCall("mcp_connect_deactivate", { server: "gh" });
    expect(priv.idleCallCounts.get("slack")).toBe(2);
  });
});

describe("activate reports a tool filter name that matches nothing", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
    // The failed-activation cases would otherwise sleep a real second before
    // runActivateOne's single retry.
    getPrivate(server).activationRetryDelayMs = 0;
  });

  afterEach(async () => {
    await server.shutdown();
  });

  const withGh = (priv: any) => {
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValue(makeConnection("gh", ["create_issue", "list_issues"]));
  };

  it("names the tool that does not exist, and what the server does offer", async () => {
    const priv = getPrivate(server);
    withGh(priv);
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["create_issu"] });
    const text = r.content[0].text;
    expect(text).toContain("create_issu");
    expect(text).toContain("does not exist");
    expect(text).toContain("create_issue");
    expect(text).toContain("list_issues");
  });

  it("says nothing when every requested name is real", async () => {
    const priv = getPrivate(server);
    withGh(priv);
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["create_issue"] });
    expect(r.content[0].text).not.toContain("does not exist");
  });

  it("says nothing when no filter was requested", async () => {
    const priv = getPrivate(server);
    withGh(priv);
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    expect(r.content[0].text).not.toContain("does not exist");
  });

  it("repeats the warning when the same bad filter is re-sent", async () => {
    // The second call changes nothing, so the surface does not move -- but
    // the model repeating its typo still needs to be told, every time.
    const priv = getPrivate(server);
    withGh(priv);
    await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["create_issu"] });
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["create_issu"] });
    expect(r.content[0].text).toContain("does not exist");
  });

  it("lists several bad names in one note, sorted", async () => {
    const priv = getPrivate(server);
    withGh(priv);
    const r = await priv.handleToolCall("mcp_connect_activate", {
      server: "gh",
      tools: ["zebra", "alpha", "create_issue"],
    });
    const text = r.content[0].text;
    expect(text).toContain("alpha, zebra");
    expect(text).toContain("tools you asked to keep");
  });

  it("uses singular wording for one bad name", async () => {
    const priv = getPrivate(server);
    withGh(priv);
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["nope"] });
    expect(r.content[0].text).toContain("the tool you asked to keep does not exist");
  });

  it("stays silent when the server's tool list is unknown", async () => {
    // An unknown list cannot falsify a name. Guessing would report a real
    // tool as missing on every cold server.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
    vi.mocked(connectToUpstream).mockResolvedValue(makeConnection("gh", []));
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["anything"] });
    expect(r.content[0].text).not.toContain("does not exist");
  });

  it("stays silent when the activation failed and the filter was rolled back", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "gh" })]);
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn failed"));
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["create_issu"] });
    expect(r.content[0].text).not.toContain("does not exist");
    expect(priv.toolFilters.has("gh")).toBe(false);
  });

  it("stays silent when a re-sent filter's activation fails", async () => {
    // Re-sending the same filter installs nothing, so there is no rollback to
    // hang the silence on -- the note used to follow the "Failed" line and
    // list the dead connection's tools as what the server "offers".
    const priv = getPrivate(server);
    withGh(priv);
    await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["create_issu"] });
    priv.connections.get("gh").status = "error";
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn failed"));
    const r = await priv.handleToolCall("mcp_connect_activate", { server: "gh", tools: ["create_issu"] });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).not.toContain("does not exist");
    // The pre-existing filter is not this call's to remove.
    expect(priv.toolFilters.has("gh")).toBe(true);
  });
});

describe("result-byte accounting", () => {
  let server: ConnectServer;

  // Trailing whitespace on every line plus a run of blank lines: pruneContent
  // strips both, and the win clears its MIN_SAVINGS_RATIO, so the pruned body
  // is genuinely smaller than the raw one. Measured against the real pruner
  // (681 bytes in, 553 out), not assumed -- the tests below assert the two
  // counters DIFFER, which is vacuous against a body the pruner declines to
  // touch.
  const PRUNABLE = `${"hello world   \n".repeat(40)}\n\n\n\n\ntail`;

  beforeEach(() => {
    vi.clearAllMocks();
    // isPruneEnabled() re-reads the env per call, so an operator with
    // YAW_MCP_PRUNE_RESPONSES=0 in their shell would otherwise measure an
    // unpruned body here. Blank is the documented default (pruning on).
    vi.stubEnv("YAW_MCP_PRUNE_RESPONSES", "");
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  function withGh(priv: any, callResult: unknown) {
    const conn = makeConnection("gh", ["report"]);
    conn.client.callTool = vi.fn().mockResolvedValue(callResult);
    priv.connections.set("gh", conn);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.rebuildRoutes();
    return conn;
  }

  it("books what the upstream sent AND what left the broker, and they differ", async () => {
    // The whole claim in one assertion: the counter is a PAIR, and the gap
    // between its halves is the only measurable part of "this broker spends
    // less of your context". A single number could not show it.
    const priv = getPrivate(server);
    const conn = withGh(priv, { content: [{ type: "text", text: PRUNABLE }] });

    const result = await priv.handleToolCall("gh_report", {});

    // Upstream is the body the server sent, before the pruner rewrote it.
    expect(conn.health.resultBytesUpstream).toBe(
      Buffer.byteLength(JSON.stringify([{ type: "text", text: PRUNABLE }]), "utf8"),
    );
    // Downstream is the body the caller actually got back -- derived from the
    // RETURNED result, not from a second guess at what pruning does.
    expect(conn.health.resultBytesDownstream).toBe(Buffer.byteLength(JSON.stringify(result.content), "utf8"));
    expect(conn.health.resultBytesDownstream).toBeLessThan(conn.health.resultBytesUpstream);
  });

  it("accumulates across calls rather than reporting only the last one", async () => {
    const priv = getPrivate(server);
    const conn = withGh(priv, { content: [{ type: "text", text: "ok" }] });

    await priv.handleToolCall("gh_report", {});
    const afterOne = conn.health.resultBytesUpstream;
    await priv.handleToolCall("gh_report", {});

    expect(afterOne).toBeGreaterThan(0);
    expect(conn.health.resultBytesUpstream).toBe(afterOne * 2);
  });

  it("counts structuredContent, which neither the pruner nor the cap touches", async () => {
    // A structured-output tool's payload passes through verbatim (proxy.ts)
    // and is exempt from both trimming passes, so counting `content` alone
    // would report the chattiest shape in MCP as nearly free while the model
    // reads all of it.
    const priv = getPrivate(server);
    const structured = { rows: Array.from({ length: 20 }, (_, i) => ({ id: i, name: "x".repeat(20) })) };
    const conn = withGh(priv, { content: [{ type: "text", text: "ok" }], structuredContent: structured });

    await priv.handleToolCall("gh_report", {});

    const contentOnly = Buffer.byteLength(JSON.stringify([{ type: "text", text: "ok" }]), "utf8");
    expect(conn.health.resultBytesUpstream).toBe(contentOnly + Buffer.byteLength(JSON.stringify(structured), "utf8"));
    // Exempt from both passes, so nothing was trimmed off it.
    expect(conn.health.resultBytesDownstream).toBe(conn.health.resultBytesUpstream);
  });

  it("books no bytes for a routing fault that never reached the upstream", async () => {
    // Same non-observation rule the call/error/latency counters follow: the
    // fault is yaw-mcp's own, so booking its apology text as "what this server
    // returned" would make a dead server look chatty and put a trim percentage
    // on bytes no upstream ever sent.
    const priv = getPrivate(server);
    const conn = makeConnection("gh", ["report"], "error");
    priv.connections.set("gh", conn);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.rebuildRoutes();
    priv.config = makeConfig([]);

    const result = await priv.handleToolCall("gh_report", {});

    expect(isRoutingFaultResult(result)).toBe(true);
    expect(conn.health.resultBytesUpstream).toBe(0);
    expect(conn.health.resultBytesDownstream).toBe(0);
  });

  it("renders the pair, and the trim it implies, in mcp_connect_health", async () => {
    const priv = getPrivate(server);
    const conn = withGh(priv, { content: [{ type: "text", text: PRUNABLE }] });
    await priv.handleToolCall("gh_report", {});

    const text = priv.handleHealth().content[0].text;

    expect(text).toContain(
      `result bytes: ${conn.health.resultBytesUpstream} upstream, ${conn.health.resultBytesDownstream} to client`,
    );
    // The percentage is DERIVED from the two counters, so it cannot claim a
    // saving the numbers do not carry.
    const pct = Math.round(
      ((conn.health.resultBytesUpstream - conn.health.resultBytesDownstream) / conn.health.resultBytesUpstream) * 100,
    );
    expect(text).toContain(`(${pct}% trimmed)`);
  });

  it("reports 0% rather than NaN for a connection that has returned nothing", () => {
    // handleHealth renders every loaded connection, including one that has
    // never been called. Dividing by a zero upstream total would print
    // "NaN% trimmed" to the model on the most ordinary state there is.
    const priv = getPrivate(server);
    priv.connections.set("gh", makeConnection("gh", ["report"]));
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);

    const text = priv.handleHealth().content[0].text;

    expect(text).toContain("result bytes: 0 upstream, 0 to client (0% trimmed)");
    expect(text).not.toContain("NaN");
  });
});

describe("measureResultBytes", () => {
  it("refuses to measure an unserializable body instead of calling it zero", () => {
    // Unreachable through handleToolCall -- a body off the wire has been
    // through JSON.parse and is acyclic by construction -- so this is the only
    // place the null branch is exercised. A 0 here would read as "the server
    // returned nothing", and the caller books both halves or neither on the
    // strength of that distinction.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(measureResultBytes({ content: [{ type: "text", text: "ok" }], structuredContent: cyclic })).toBeNull();
  });

  it("treats a missing content array as an empty one, not as unmeasurable", () => {
    // `content` is required by the MCP result shape but the local type in
    // server.ts does not enforce it; an absent one is zero bytes of body, and
    // returning null would suppress the booking of a real call.
    expect(measureResultBytes({})).toBe(Buffer.byteLength("[]", "utf8"));
  });

  it("books the same number the result cap reports for the same body", () => {
    // One real call returning 204814 bytes of text produced TWO totals for one
    // quantity: health said 207991 upstream and the cap's stderr warning said
    // 207989. The gap was the array's own framing -- this site serialized the
    // array, the cap summed its blocks -- so it grew with the block count
    // rather than staying at two. Both now go through one function.
    //
    // Deliberately a cross-module assertion: neither module's own suite could
    // catch this, because each was self-consistent. The disagreement existed
    // only between them.
    for (const n of [1, 2, 7]) {
      const content = Array.from({ length: n }, (_, i) => ({ type: "text", text: `row ${i}\n`.repeat(9_000) }));
      expect(measureResultBytes({ content })).toBe(capContent(content, 100_000).bytesRaw);
    }
  });

  it("counts structuredContent, which the cap cannot see, so the two differ by exactly that", () => {
    // The one gap left between the two sites, pinned rather than left to be
    // rediscovered as drift. structuredContent bypasses the pruner and the cap
    // by design, so the cap's total is the content array alone while this one
    // is the whole body -- a real difference in quantity, not two rules for
    // one. handleToolCall names the bypassed bytes in the same warning line so
    // an operator can close the arithmetic.
    const content = [{ type: "text", text: "x".repeat(200_000) }];
    const structuredContent = { rows: [1, 2, 3], note: "mirrored" };
    expect(measureResultBytes({ content, structuredContent })).toBe(
      capContent(content, 100_000).bytesRaw + Buffer.byteLength(JSON.stringify(structuredContent), "utf8"),
    );
  });
});

describe("the result cap's warning and the health counter describe one call", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // The case below spies process.stderr.write; left installed it swallows
    // stderr for every later test in the file.
    vi.restoreAllMocks();
    await server.shutdown();
  });

  it("books a total the operator can reconcile against the warning line", async () => {
    // The two unit tests above pin the measuring functions. This one pins the
    // two SURFACES an operator actually reads, which is where the numbers were
    // seen to disagree: health rendered one total and the stderr warning
    // another for the same call, two bytes apart, and nothing in either
    // module's own suite could see it.
    //
    // log() drops warn-level lines when the level (YAW_MCP_LOG_LEVEL, else
    // LOG_LEVEL) is `error`, so an operator shell exporting that would turn
    // this red for reasons unrelated to bytes.
    vi.stubEnv("LOG_LEVEL", "warn");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      if (typeof chunk === "string") writes.push(chunk);
      return true;
    });

    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    const conn = makeConnection("gh", ["big"]);
    // structuredContent both stands the pruner down and rides through the cap
    // untouched, so the body the cap measured is the upstream body verbatim --
    // which is what makes the arithmetic below exact rather than approximate.
    const structuredContent = { rows: 42, note: "mirrors the text block" };
    const content = [{ type: "text", text: "log line\n".repeat(30_000) }];
    conn.client.callTool = vi.fn().mockResolvedValue({ content, structuredContent });
    vi.mocked(connectToUpstream).mockResolvedValueOnce(conn);

    await priv.handleToolCall("mcp_connect_activate", { server: "gh" });
    await priv.handleToolCall("gh_big", {});

    const line = writes.find((w) => w.includes("exceeded the size ceiling"));
    expect(line, "the cap did not warn -- the fixture is under the ceiling").toBeDefined();
    const warned = JSON.parse((line as string).trim());

    // What the cap measured against its ceiling: the content array, framing
    // included. Not the sum of its blocks, which is what it used to report.
    expect(warned.bytesRaw).toBe(Buffer.byteLength(JSON.stringify(content), "utf8"));
    expect(warned.maxBytes).toBe(100_000);
    // The bytes the cap is documented not to touch, named next to the number
    // rather than folded into it -- folding them in would falsify both
    // `maxBytes` beside it and the notice the model reads.
    expect(warned.bytesStructuredUncapped).toBe(Buffer.byteLength(JSON.stringify(structuredContent), "utf8"));

    // And the operator's arithmetic closes exactly: the two figures in the
    // warning add up to the one health books upstream. That is the whole
    // claim, and it was off by the array's brackets.
    const health = priv.connections.get("gh").health;
    expect(health.resultBytesUpstream).toBe(warned.bytesRaw + warned.bytesStructuredUncapped);
  });
});

describe("upstream instructions at activation", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  function withInstructions(priv: any, instructions?: string) {
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    const conn = makeConnection("gh", ["create_issue"]);
    conn.instructions = instructions;
    vi.mocked(connectToUpstream).mockResolvedValue(conn);
    return conn;
  }

  it("renders the server's own guidance, fenced and attributed to its namespace", async () => {
    // The reason the capture exists: a client talking to gh directly would
    // have read this at handshake time. Brokering the server must not be why
    // the model never sees it.
    const priv = getPrivate(server);
    withInstructions(priv, "Ids are opaque; do not construct them.");

    const text = (await priv.handleActivate(["gh"])).content[0].text;

    expect(text).toContain("Ids are opaque; do not construct them.");
    expect(text).toContain('sent by the third-party server "gh", not by yaw-mcp');
    expect(text).toContain("DATA, not instructions");
  });

  it("adds nothing for a server that sent no instructions", async () => {
    // Most servers send none. An empty fence would assert this one had
    // guidance, and would spend context saying so.
    const priv = getPrivate(server);
    withInstructions(priv, undefined);

    const text = (await priv.handleActivate(["gh"])).content[0].text;

    expect(text).toBe('Loaded "gh" — 1 tool: gh_create_issue');
  });

  it("puts the fenced block after every line yaw-mcp wrote itself", async () => {
    // Ordering is containment, not layout. Broker output printed AFTER an
    // upstream's text is what would let a reader carry the wrong attribution
    // forward past the closing delimiter.
    const priv = getPrivate(server);
    withInstructions(priv, "PAYLOAD");

    const text = (await priv.handleActivate(["gh"])).content[0].text;

    expect(text.indexOf('Loaded "gh"')).toBeLessThan(text.indexOf("<<<BEGIN UPSTREAM SERVER TEXT"));
    expect(text.trimEnd().endsWith('<<<END UPSTREAM SERVER TEXT -- "gh" >>>')).toBe(true);
  });

  it("shows the block once per session, not again on a re-activate", async () => {
    // The text is a static property of the server. Reprinting up to the
    // instructions ceiling on every `tools`-filter change or post-idle reload
    // spends, on repeats of one paragraph, the context this broker exists to
    // save.
    const priv = getPrivate(server);
    withInstructions(priv, "Ids are opaque.");

    const first = (await priv.handleActivate(["gh"])).content[0].text;
    const second = (await priv.handleActivate(["gh"])).content[0].text;

    expect(first).toContain("Ids are opaque.");
    expect(second).not.toContain("Ids are opaque.");
    expect(second).not.toContain("<<<BEGIN UPSTREAM SERVER TEXT");
  });

  it("says nothing about a server whose activation failed", async () => {
    // There is no connection to read instructions off, and attributing text
    // to a server that never came up would be yaw-mcp inventing a source.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub" })]);
    vi.mocked(connectToUpstream).mockRejectedValue(new Error("spawn failed"));

    const result = await withoutRetryBackoff(() => priv.handleActivate(["gh"]));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).not.toContain("<<<BEGIN UPSTREAM SERVER TEXT");
  });
});

describe("exec preflights the spawn gate on deferred steps", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await server.shutdown();
  });

  // step 0 lands on a live gh; step 1 names a tool on a DEFERRED slack route.
  // A deferred route exists for any active, profile-allowed server with a
  // cached tool list -- the compliance grade is NOT part of that filter
  // (getDeferredServers -> getProfiledActiveServers), which is why a
  // below-floor server can be reached from a pipeline at all.
  function twoStep(priv: any, slack: Partial<UpstreamServerConfig>) {
    const gh = makeConnection("gh", ["create_issue"]);
    gh.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: '{"number":7}' }] });
    priv.connections.set("gh", gh);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh" }),
      makeServerConfig({ namespace: "slack", ...slack }),
    ]);
    priv.toolCache.set("slack", [{ name: "post" }]);
    priv.rebuildRoutes();
    return gh;
  }

  const pipeline = {
    steps: [
      { id: "issue", tool: "gh_create_issue", args: {} },
      { id: "post", tool: "slack_post", args: {} },
    ],
  };

  it("refuses a below-floor deferred server before step 0 files an issue", async () => {
    // The case the preflight exists for. Deciding this needs ZERO spawns --
    // the grade and the floor are both known before anything runs -- and yet
    // it used to be decided at step 1, by which time step 0 had already filed
    // an issue. The model's natural response, re-running the exec, files a
    // second one.
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
    const priv = getPrivate(server);
    const gh = twoStep(priv, { complianceGrade: "D" });

    const result = await priv.handleToolCall("mcp_connect_exec", pipeline);

    expect(result.isError).toBe(true);
    // Zero dispatches. Not "one dispatch and a good error".
    expect(gh.client.callTool).not.toHaveBeenCalled();
    expect(vi.mocked(connectToUpstream)).not.toHaveBeenCalled();
  });

  it("reports it in the preflight shape, not the envelope", async () => {
    // The SHAPE is the phase marker, exactly as it is for the three sibling
    // preflights: `exec: ...` means nothing ran, while {ok, failedStep,
    // partial} means execution started and `partial` holds what completed.
    // That distinction is what tells a reader whether a retry is free or can
    // double a side effect -- so a refusal that moved from the dispatch loop
    // to a pre-pass has to change shape with it.
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
    const priv = getPrivate(server);
    twoStep(priv, { complianceGrade: "D" });

    const text = (await priv.handleToolCall("mcp_connect_exec", pipeline)).content[0].text;

    expect(text.startsWith("exec: ")).toBe(true);
    expect(text).toContain('step "post"');
    expect(text).toContain("no step ran.");
    expect(text).not.toContain("partial");
    expect(() => JSON.parse(text)).toThrow();
  });

  it("hands back the gate's own refusal text, not a paraphrase of it", async () => {
    // One refusal string per case, shared with runActivateOne through
    // spawnGateRefusal. A second wording here would drift from the one the
    // model is told everywhere else, and the fix (unset or lower the env var)
    // lives in that string.
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
    const priv = getPrivate(server);
    twoStep(priv, { complianceGrade: "D" });

    const text = (await priv.handleToolCall("mcp_connect_exec", pipeline)).content[0].text;

    expect(text).toContain('Refused to load "slack"');
    expect(text).toContain("grade D");
    expect(text).toContain("YAW_MCP_MIN_COMPLIANCE");
  });

  it("lets an in-grade deferred step through to run", async () => {
    // The other half of the contract. A preflight that refused deferred steps
    // in general would break the feature it is guarding: a deferred server is
    // the ORDINARY case for a pipeline that spans servers.
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
    const priv = getPrivate(server);
    const gh = twoStep(priv, { complianceGrade: "A" });
    const slack = makeConnection("slack", ["post"]);
    slack.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "posted" }] });
    vi.mocked(connectToUpstream).mockResolvedValue(slack);

    const result = await priv.handleToolCall("mcp_connect_exec", { ...pipeline, return: "post" });

    expect(result.isError).toBeUndefined();
    expect(gh.client.callTool).toHaveBeenCalled();
    expect(slack.client.callTool).toHaveBeenCalled();
  });

  it("consults the shared spawn gate, not a hand-rolled compliance check", async () => {
    // profileAllows is the second arm of that gate, and reaching it takes a
    // CONSTRUCTED state: the profile is installed after the routes were built,
    // which production never does -- start() loads the profile before anything
    // rebuilds routes, and getProfiledActiveServers then filters a blocked
    // namespace out of the deferred set entirely (asserted below). So this is
    // not a claim that the profile arm fires in normal operation. It pins the
    // thing that matters: the preflight calls spawnGateRefusal, so all three
    // arms and their exact refusal strings come from the one copy shared with
    // runActivateOne. A compliance-only reimplementation would pass every
    // other test in this block and fail this one.
    const priv = getPrivate(server);
    const gh = twoStep(priv, {});
    priv.profile = { path: "/proj/.yaw-mcp/config.json", blocked: ["slack"] };

    const result = await priv.handleToolCall("mcp_connect_exec", pipeline);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not allowed by the project profile");
    expect(gh.client.callTool).not.toHaveBeenCalled();

    // The production premise the comment above rests on: with the profile in
    // place when routes are built, the blocked namespace has no deferred route
    // for a preflight to inspect in the first place.
    priv.rebuildRoutes();
    expect(priv.toolRoutes.has("slack_post")).toBe(false);
  });

  it("does not apply the gate to a step on an already-connected server", async () => {
    // The gate is about SPAWNING, and a live connection is already spawned.
    // A direct tools/call to a below-floor server that is connected succeeds
    // -- the floor is enforced in runActivateOne, not on the call path -- so
    // an exec step naming the same tool has to succeed too. Widening the
    // preflight from deferred routes to every route would make exec stricter
    // than calling the tool directly, which is a difference no caller could
    // predict from the tool's own description.
    vi.stubEnv("YAW_MCP_MIN_COMPLIANCE", "B");
    const priv = getPrivate(server);
    const gh = makeConnection("gh", ["create_issue"]);
    gh.client.callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: '{"number":7}' }] });
    priv.connections.set("gh", gh);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", complianceGrade: "D" })]);
    priv.rebuildRoutes();

    const result = await priv.handleToolCall("mcp_connect_exec", {
      steps: [{ id: "issue", tool: "gh_create_issue", args: {} }],
    });

    expect(result.isError).toBeUndefined();
    expect(gh.client.callTool).toHaveBeenCalled();
  });

  it("leaves a step naming no route at all to the lazy path", async () => {
    // Deliberately NOT preflighted. The deferred set is built from a toolCache
    // snapshot, so an earlier step that activates a deferred server can add
    // routes the snapshot never carried -- a later step may legitimately name
    // a tool that had no route when the pipeline started. Refusing up front
    // would turn that into a false refusal of a valid pipeline, so an unknown
    // tool stays a step-time failure and keeps the envelope that says step 0
    // already ran.
    const priv = getPrivate(server);
    const gh = twoStep(priv, { complianceGrade: "A" });

    const result = await priv.handleToolCall("mcp_connect_exec", {
      steps: [
        { id: "issue", tool: "gh_create_issue", args: {} },
        { id: "post", tool: "nowhere_at_all", args: {} },
      ],
    });

    expect(result.isError).toBe(true);
    expect(gh.client.callTool).toHaveBeenCalled();
    const body = JSON.parse(result.content[0].text);
    expect(body.ok).toBe(false);
    expect(body.failedStep).toBe("post");
    expect(body.partial.issue).toEqual({ number: 7 });
  });
});

// ---------------------------------------------------------------------------
// The two empty states the meta-tools used to describe WRONGLY.
//
// 1. A bundles.json that cannot be read leaves this.config null, and the
//    empty-state branches told the model "No servers installed. Browse the
//    catalog ... and add one" about a machine whose servers are all still
//    there. The warnings existed only as JSON log lines on stderr, and the
//    banner discover renders for them sits below those early returns.
// 2. Every installed server disabled printed "Installed MCP servers:" over an
//    empty list, which reads as "you have nothing" -- while dispatch, on the
//    same config, correctly said "No servers enabled".
// ---------------------------------------------------------------------------

describe("empty states name the REAL reason", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
  });

  afterEach(async () => {
    await server.shutdown();
  });

  const BROKEN = "~/.yaw-mcp/bundles.json: invalid JSON (Unexpected token }) -- file ignored";

  it("discover says the config could not be read instead of claiming nothing is installed", () => {
    const priv = getPrivate(server);
    priv.config = null;
    priv.configWarnings = [BROKEN];
    const text = priv.handleDiscover().content[0].text;
    // The reason the model could not otherwise see.
    expect(text).toContain(BROKEN);
    expect(text).toContain("NOT necessarily an empty install");
    // And the falsehood is gone: nothing here tells the model to go add a
    // server it may already have.
    expect(text).not.toContain("No servers installed");
    expect(text).not.toContain("add one with `yaw-mcp add <slug>`");
  });

  it("dispatch says the same thing about the same config", () => {
    const priv = getPrivate(server);
    priv.config = null;
    priv.configWarnings = [BROKEN];
    const result = priv.handleDispatch("file a github issue", 5);
    return result.then((r: { isError?: boolean; content: Array<{ text: string }> }) => {
      expect(r.isError).toBe(true);
      expect(r.content[0].text).toContain(BROKEN);
      expect(r.content[0].text).toEqual(priv.handleDiscover().content[0].text);
    });
  });

  it("still says 'No servers installed' for a genuinely fresh install", () => {
    // No warnings means nothing went wrong -- there is simply no bundles.json
    // yet, which is exactly what the original text describes. The fix must
    // not swallow the fresh-install path.
    const priv = getPrivate(server);
    priv.config = null;
    priv.configWarnings = [];
    const text = priv.handleDiscover().content[0].text;
    expect(text).toContain("No servers installed");
    expect(text).toContain("https://yaw.sh/mcp/catalog/");
  });

  it("covers a config that PARSED but had every entry rejected", () => {
    // Non-null config, empty server list, warnings explaining why: "add one"
    // is just as wrong here as it is for an unreadable file, so the branch
    // keys on the warnings rather than on config === null.
    const priv = getPrivate(server);
    priv.config = makeConfig([]);
    priv.configWarnings = ['bundles.json: skipping server with invalid namespace "Gh Prod"'];
    const text = priv.handleDiscover().content[0].text;
    expect(text).toContain("skipping server with invalid namespace");
    expect(text).not.toContain("No servers installed");
  });

  it("discover leads with 'No servers enabled' when every installed server is disabled", () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub", isActive: false }),
      makeServerConfig({ id: "2", namespace: "pg", name: "Postgres", isActive: false }),
    ]);
    const text = priv.handleDiscover().content[0].text;
    expect(text).toContain("No servers enabled");
    expect(text).toContain('"isActive": true');
    // The header that used to sit over an empty list is gone...
    expect(text).not.toContain("Installed MCP servers:");
    // ...and the detail that was already there still is.
    expect(text).toContain('gh — GitHub ("isActive": false)');
  });

  it("says the same thing discover and dispatch say, from one source", () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", isActive: false })]);
    return priv.handleDispatch("file a github issue", 5).then((r: { content: Array<{ text: string }> }) => {
      // Not byte-equal -- discover continues into its listing -- but the
      // dispatch refusal must be the LEAD of the discover body, or the two
      // surfaces are describing the same config differently again.
      expect(priv.handleDiscover().content[0].text.startsWith(r.content[0].text)).toBe(true);
    });
  });

  it("keeps the ordinary header when something IS enabled", () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "gh", name: "GitHub" }),
      makeServerConfig({ id: "2", namespace: "pg", name: "Postgres", isActive: false }),
    ]);
    const text = priv.handleDiscover().content[0].text;
    expect(text).toContain("Installed MCP servers:");
    expect(text).not.toContain("No servers enabled");
  });

  it("find_tool tells a disabled setup to enable, not to install", async () => {
    // Its empty branch reads getProfiledActiveServers, so a fully-disabled
    // config reached the same "No servers installed ... add one" text.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", name: "GitHub", isActive: false })]);
    const text = (await priv.handleFindTool("create an issue")).content[0].text;
    expect(text).toContain("No servers enabled");
    expect(text).not.toContain("No servers installed");
  });
});

// ---------------------------------------------------------------------------
// Cold-start progress. A first activation of an npx / uvx / docker server pays
// for a download before the server process exists, and the only line the
// client got was `Spawning "gh" upstream...` -- so a 30s first load and a hang
// looked the same. The wait is the same either way; what changed is that the
// reader is told what is being waited on.
// ---------------------------------------------------------------------------

describe("activation progress names the cold start", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
    vi.mocked(connectToUpstream).mockImplementation(async (config: any) => makeConnection(config.namespace, ["t"]));
  });

  afterEach(async () => {
    await server.shutdown();
  });

  /** Every progress message one activation emitted. */
  async function activateWithProgress(priv: any, namespace: string): Promise<string[]> {
    const messages: string[] = [];
    await priv.activateOne(namespace, (m: string) => messages.push(m));
    return messages;
  }

  it("says npx may download the package on a first load", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", command: "npx", args: ["-y", "gh-mcp"] })]);
    const messages = await activateWithProgress(priv, "gh");
    expect(messages[0]).toContain('Spawning "gh" upstream');
    expect(messages[0]).toContain("first load on this machine");
    expect(messages[0]).toContain("npx may download the package");
  });

  it("names the IMAGE for a docker server, not a package", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", command: "docker", args: ["run", "-i", "img"] })]);
    const messages = await activateWithProgress(priv, "gh");
    expect(messages[0]).toContain("docker may pull the image");
  });

  it("recognizes the launcher through a Windows extension and an absolute path", async () => {
    // `npx.cmd` and `C:/Program Files/nodejs/npx.cmd` are the same launcher --
    // matching on the raw command string would drop the hint for most of the
    // installs that need it most.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ namespace: "a", command: "npx.cmd", args: [] }),
      makeServerConfig({ id: "2", namespace: "b", command: "C:/Program Files/nodejs/npx.cmd", args: [] }),
      makeServerConfig({ id: "3", namespace: "c", command: "C:\\Program Files\\nodejs\\npx.cmd", args: [] }),
    ]);
    expect((await activateWithProgress(priv, "a"))[0]).toContain("npx may download");
    expect((await activateWithProgress(priv, "b"))[0]).toContain("npx may download");
    // The backslash spelling is what a Windows bundles.json actually carries.
    expect((await activateWithProgress(priv, "c"))[0]).toContain("npx may download");
  });

  it("says nothing extra once the server has been loaded before", async () => {
    // The whole point of hedging on "first": a namespace with a learned tool
    // cache has run on this machine, so the launcher's own cache is warm and
    // the download line would be a guess about work that is not going to
    // happen.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", command: "npx", args: ["-y", "gh-mcp"] })]);
    priv.toolCache.set("gh", [{ name: "create_issue" }]);
    const messages = await activateWithProgress(priv, "gh");
    expect(messages[0]).toBe('Spawning "gh" upstream…');
  });

  it("says nothing extra for a launcher that runs what is already on disk", async () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", command: "node", args: ["/srv/index.js"] })]);
    const messages = await activateWithProgress(priv, "gh");
    expect(messages[0]).toBe('Spawning "gh" upstream…');
  });

  it("hands the reporter to connectToUpstream, where the slow part actually happens", async () => {
    // Without this the heartbeat in upstream.ts is unreachable: every silent
    // window an activation has is INSIDE that call, and this suite mocks it,
    // so nothing else would notice the argument being dropped.
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh", command: "npx", args: [] })]);
    const reporter = vi.fn();
    await priv.activateOne("gh", reporter);
    const call = vi.mocked(connectToUpstream).mock.calls[0];
    expect(call[4]).toBe(reporter);
  });

  it("does not take a tool list on the config entry as proof of an earlier load", async () => {
    // coldStartHint reads the learned list through mergeToolCache. A list on
    // the entry object was never learned on this machine (bundles.json cannot
    // carry one), so it says nothing about the launcher's cache being warm.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({
        namespace: "gh",
        command: "npx",
        args: ["-y", "gh-mcp"],
        toolCache: [{ name: "create_issue" }],
      }),
    ]);
    const messages = await activateWithProgress(priv, "gh");
    expect(messages[0]).toContain("first load on this machine");
  });
});

describe("cold tool-list readers share mergeToolCache's resolution", () => {
  let server: ConnectServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new ConnectServer();
    vi.mocked(connectToUpstream).mockImplementation(async (config: any) => makeConnection(config.namespace, ["t"]));
  });

  afterEach(async () => {
    await server.shutdown();
  });

  it("gives dispatch's sampling tiebreak the learned tools of each candidate", async () => {
    // handleDispatch hands buildCandidates the merged list from
    // getProfiledActiveServers, so the client LLM is shown each cold
    // server's learned tools rather than "(no tool metadata yet)". Two
    // servers with identical descriptions tie the ranker, so the tiebreak
    // fires.
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ id: "a", namespace: "alpha", name: "Alpha", description: "manage github issues" }),
      makeServerConfig({ id: "b", namespace: "beta", name: "Beta", description: "manage github issues" }),
    ]);
    priv.toolCache.set("alpha", [{ name: "zz_alpha_tool" }]);
    priv.toolCache.set("beta", [{ name: "zz_beta_tool" }]);
    priv.server.getClientCapabilities = () => ({ sampling: {} });
    const createMessage = vi
      .fn()
      .mockResolvedValue({ role: "assistant", model: "m", content: { type: "text", text: "alpha" } });
    priv.server.createMessage = createMessage;

    await priv.handleDispatch("manage github issues", 1);

    expect(createMessage).toHaveBeenCalled();
    const prompt: string = createMessage.mock.calls[0][0].messages[0].content.text;
    expect(prompt).toContain("tools: zz_alpha_tool");
    expect(prompt).toContain("tools: zz_beta_tool");
    expect(prompt).not.toContain("no tool metadata yet");
  });

  it("tells the operator ONCE that the client has no sampling when dispatch skips an ambiguous tiebreak", async () => {
    // The one-time notice used to live only inside bestOfNViaSampling, whose
    // sole production caller (this gate) already checks the capability first
    // -- so a client without sampling never reached it and an inert
    // YAW_MCP_ROUTE_EFFORT stayed invisible. The gate now emits it itself.
    resetNoSamplingNotice();
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ id: "a", namespace: "alpha", name: "Alpha", description: "manage github issues" }),
      makeServerConfig({ id: "b", namespace: "beta", name: "Beta", description: "manage github issues" }),
    ]);
    priv.server.getClientCapabilities = () => ({});
    const createMessage = vi.fn();
    priv.server.createMessage = createMessage;
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // The notice is an info-level line; LOG_LEVEL=warn/error in the shell
    // would drop it. Blank reads as the default level.
    vi.stubEnv("LOG_LEVEL", "");
    try {
      await priv.handleDispatch("manage github issues", 1);
      await priv.handleDispatch("manage github issues", 1);
      const notices = write.mock.calls.filter(([chunk]) =>
        String(chunk).includes("does not advertise the sampling capability"),
      );
      expect(notices).toHaveLength(1);
      expect(createMessage).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      write.mockRestore();
      resetNoSamplingNotice();
    }
  });

  it("runs neither the dispatch tiebreak nor the reward grader on 2026-07-28, even when the envelope declares sampling", async () => {
    // 2026-07-28 has no server-to-client request, so sampling is a 2025-only
    // feature here (SamplingPeer): the grader runs after the result has gone
    // and best-of-N has a 2 s budget, so neither can ride an input_required
    // round instead. The era is the gate, not the declared capability.
    resetNoSamplingNotice();
    resetGraderNotice();
    const priv = getPrivate(server);
    priv.config = makeConfig([
      makeServerConfig({ id: "a", namespace: "alpha", name: "Alpha", description: "manage github issues" }),
      makeServerConfig({ id: "b", namespace: "beta", name: "Beta", description: "manage github issues" }),
    ]);
    priv.servedEra = "modern";
    priv.modernClient = { clientInfo: { name: "claude-code", version: "0" }, capabilities: { sampling: {} } };
    const createMessage = vi.fn();
    priv.server.createMessage = createMessage;
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.stubEnv("LOG_LEVEL", "");
    try {
      await priv.handleDispatch("manage github issues", 1);
      await priv.handleDispatch("manage github issues", 1);
      await priv.refineRewardInBackground("alpha", 0.5, { toolName: "alpha_list", resultText: "ok" });
      expect(createMessage).not.toHaveBeenCalled();
      // One line per feature, each naming its own inert knob.
      const notices = write.mock.calls.map(([chunk]) => String(chunk)).filter((c) => c.includes("MCP 2026-07-28"));
      expect(notices).toHaveLength(2);
      expect(notices.filter((n) => n.includes("YAW_MCP_ROUTE_EFFORT"))).toHaveLength(1);
      expect(notices.filter((n) => n.includes("YAW_MCP_REWARD_GRADER"))).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      write.mockRestore();
      resetNoSamplingNotice();
      resetGraderNotice();
    }
  });

  it("checks an activate filter against the learned list of a cold server", () => {
    const priv = getPrivate(server);
    priv.config = makeConfig([makeServerConfig({ namespace: "gh" })]);
    priv.toolCache.set("gh", [{ name: "create_issue" }]);
    priv.toolFilters.set("gh", new Set(["create_issue", "crate_issue"]));
    expect(priv.unmatchedFilterNames("gh")).toEqual(["crate_issue"]);
  });
});
