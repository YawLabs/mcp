import { createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { getSupportedElicitationModes } from "@modelcontextprotocol/sdk/client/index.js";
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  type ClientCapabilities,
  createRequestStateCodec,
  type GetPromptResult,
  type HandlerResultTypeMap,
  type Implementation,
  type InputRequest,
  type InputRequiredResult,
  inputRequired,
  inputResponse,
  type ListPromptsResult,
  type ListResourcesResult,
  type ListToolsResult,
  type ProtocolEra,
  ProtocolError,
  ProtocolErrorCode,
  type ReadResourceResult,
  type RequestMethod,
  type RequestTypeMap,
  Server,
  type ServerContext,
  type ServerOptions,
  SUPPORTED_PROTOCOL_VERSIONS,
  type Transport,
} from "@modelcontextprotocol/server";
import { type StdioServerHandle, StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { withoutControls } from "./ascii.js";
import { maybeAutoUpgrade } from "./auto-upgrade.js";
import {
  activateServersCall,
  type BundleMissingSplit,
  bundleActivateHint,
  CURATED_BUNDLES,
  matchBundles,
  splitBundleMissing,
  topPartialBundles,
} from "./bundles.js";
import { bundlesFileHint } from "./bundles-hint.js";
import { type CallLedger, type CallLedgerInput, defaultCallLedger, type LedgerVia } from "./call-ledger.js";
import { formatShadowLine, installTargetForCli } from "./cli-shadows.js";
import { canonicalJson } from "./client-config-values.js";
import { classifyGrade, passesMinCompliance } from "./compliance.js";
import {
  CONFIG_FILENAME,
  loadYawMcpConfig,
  type Profile,
  profileAllows,
  type ResolvedConfig,
  toProfile,
} from "./config-loader.js";
import { estimateFromConnectedTools, estimateFromToolCache, formatCostLabel } from "./cost-estimate.js";
import { detectMissingCredentials } from "./credentials.js";
import { formatRelativeAge, scanShellHistoryForShadows } from "./doctor-cmd.js";
import { classifyError } from "./error-category.js";
import {
  checkRefAgainstSchema,
  collectRefDeps,
  collectRefs,
  type ExecEntry,
  FOREACH_INDEX,
  FOREACH_ITEM,
  flattenExec,
  isRefNode,
  MAX_EXEC_CALLS,
  MAX_EXEC_FANOUT,
  parseRef,
  projectPick,
  RefError,
  resolveArgs,
  resolveExecConcurrency,
  resolveRef,
  runPool,
  stepBindingKey,
  validateExecRefs,
  validateExecRequest,
} from "./exec-engine.js";
import { fallbackToolsFor } from "./fallback-tools.js";
import { appendFoundryTrace, isFoundryEnabled, redactIntent } from "./foundry.js";
import { closestNames } from "./fuzzy.js";
import { type GradesCache, readGradesCache } from "./grades-cache.js";
import { type LoadedGuides, loadGuides, renderGuide } from "./guide.js";
import { maybeHealStaleBrokerEntries } from "./heal-entries.js";
import { type ActivationFailure, formatHealthWarning, healthFactor, scrubForWarning } from "./health-score.js";
import {
  ADAPTIVE_MAX,
  ADAPTIVE_MIN,
  adaptiveThreshold,
  HISTORY_LIMIT,
  pushToolCall,
  type ToolCallRecord,
} from "./idle-ttl.js";
import { INSTALL_NUDGE_MIN_COUNT, installNudgeEnabled, recordNudges, shouldNudge } from "./install-nudge.js";
import { formatInstalledServers, withInstalledServers } from "./installed-summary.js";
import { isInternalSecretEnvKey } from "./internal-secret-env.js";
import { setJsonKey } from "./json-key.js";
import { LearningStore, PENALTY_RATE_THRESHOLD } from "./learning.js";
import { bundlesSignature, loadLocalBundles } from "./local-bundles.js";
import { log } from "./logger.js";
import {
  computeSecretsReport,
  DISPATCH_DEFAULT_BUDGET,
  DISPATCH_MAX_BUDGET,
  EXEC_ECHO_BUDGET_KB,
  FIND_TOOL_DEFAULT_LIMIT,
  FIND_TOOL_MAX_LIMIT,
  META_TOOL_NAMES,
  META_TOOLS,
  SERVER_INSTRUCTIONS,
  STARTUP_PREWARM_WAIT_SECONDS,
} from "./meta-tools.js";
import { isFeatureDisabled, isFeatureEnabled, resolveNonNegativeIntEnv } from "./opt-out-env.js";
import { PackDetector } from "./pack-detect.js";
import { userConfigDir } from "./paths.js";
import {
  isPersistenceDisabled,
  loadStateClassified,
  type PersistedPrewarmFailure,
  type PersistedToolCacheEntry,
  PREWARM_FAILURE_BACKOFF_MS,
  type StateSections,
  StateSync,
} from "./persistence.js";
import {
  createProgressReporter,
  isProgressRequested,
  type ProgressContext,
  type ProgressReporter,
} from "./progress.js";
import {
  type BuiltinResource,
  brandRoutingFault,
  buildPromptList,
  buildPromptRoutes,
  buildResourceList,
  buildResourceRoutes,
  buildToolList,
  buildToolRoutes,
  isCancelledResult,
  isRoutingFaultResult,
  type PromptRoute,
  type ResourceRoute,
  resolveToolInput,
  routePromptGet,
  routeResourceRead,
  routeToolCall,
  type ToolExposure,
  type ToolInputResolution,
  type ToolRoute,
} from "./proxy.js";
import { type Content, pruneContent } from "./prune.js";
import { findTool, formatReadToolOutput, formatToolNotFound, normalizeToolName } from "./read-tool.js";
import { RedispatchTracker } from "./redispatch.js";
import {
  QUERY_FUNCTION_WORDS,
  queryCoverage,
  type RankableServer,
  rankServers,
  rankTools,
  tokenize,
  tokenizeQuery,
} from "./relevance.js";
import { type CapContent, capContent, resolveMaxResultBytes, serializedBytes } from "./result-cap.js";
import { computeOutcomeReward } from "./reward.js";
import {
  firstResultText,
  type GraderContext,
  gradeOutcomeViaSampling,
  isRewardGraderEnabled,
  isUncertainReward,
  type SamplingPeer,
} from "./reward-grader.js";
import {
  bestOfNViaSampling,
  buildCandidates,
  noteNoSamplingCapability,
  parseRouteEffort,
  sampleCountForEffort,
  shouldSample,
} from "./sampling-rank.js";
import {
  openInSystemBrowser,
  openSecretEntryPage,
  SECRET_ENTRY_PAGE_TTL_MS,
  type SecretEntryOutcome,
  type SecretEntryPage,
  type SecretEntryPageOptions,
} from "./secret-entry-page.js";
import { listKeys, loadVault, lock as lockVault, vaultPath } from "./secrets-vault.js";
import {
  type CapDecision,
  evaluateServerCap,
  type LoadedSlot,
  resolveServerCap,
  resolveToolTokenCap,
} from "./server-cap.js";
import { maybeRefreshSidecars } from "./sidecar-refresh.js";
import {
  blockedToolsSource,
  complianceRefusalReason,
  effectiveProfile,
  identityBlockOf,
  identityBlocksOf,
  isToolDenied,
  policyErrorText,
  resolveMinCompliance,
  spawnGateVerdict,
} from "./spawn-gate.js";
import {
  formatDiffCounts,
  formatDiffNameLines,
  isToolPinningEnabled,
  observeToolSurface,
  pendingToolDrift,
  readToolPins,
  type ToolSurface,
  type ToolSurfaceDiff,
  toolPinConfigKey,
  toolPinsPath,
} from "./tool-pins.js";
import {
  confirmOffHint,
  confirmWhy,
  hidesFromLists,
  isRefusal,
  type KnownAnnotations,
  nsToolPolicy,
  type ToolVerdict,
  toolRefusalReason,
  toolVerdict,
} from "./tool-policy.js";
import { TransientConnectError, withTransientUpstream } from "./transient-upstream.js";
import {
  type ConnectConfig,
  launchIdentity,
  type UpstreamConnection,
  type UpstreamServerConfig,
  type UpstreamToolDef,
} from "./types.js";
import {
  ActivationError,
  clearSessionVaultPassphrase,
  connectToUpstream,
  type DownstreamClientBridge,
  disconnectFromUpstream,
  setSessionVaultPassphrase,
  VaultPassphraseRequiredError,
  verifyVaultPassphrase,
  withHeartbeat,
} from "./upstream.js";
import { fenceUpstreamInstructions } from "./upstream-instructions.js";
import { buildCoUsageMap, formatReliabilityWarning, formatUsageHint, selectFlakyNamespaces } from "./usage-hints.js";
import { ensureUv, uvLaunchKind } from "./uv-bootstrap.js";
import { rememberedUnlockDays } from "./vault-remember.js";

declare const __VERSION__: string;

// The YAW_MCP_DISABLE_PERSISTENCE opt-out lives in persistence.ts (the module
// it disables) and is imported above. This file used to define its own copy;
// the shared one reads process.env by default, which is exactly what the call
// site below wants.

// resolveMinCompliance and complianceRefusalReason live in spawn-gate.ts,
// beside the verdict that consumes them: the CLI's `call` has to apply the
// same floor and cannot import this module for it (see the header of
// spawn-gate.ts). Both are imported above for the in-file callers; neither
// is re-exported from here.

// Opt-in auto-load. Set YAW_MCP_AUTO_LOAD=1 (or "true") to pre-activate the
// top recurring pack from persisted history on startup — no LLM round
// trip required. Default off: auto-activation normally rides on an
// explicit discover() call (see YAW_MCP_AUTO_ACTIVATE). This is for users
// who know their workflow starts the same way every session and want
// to skip the discover step entirely.
export function isAutoLoadEnabled(): boolean {
  // Trimmed like every other env resolver (resolveToolExposure,
  // parseMinCompliance): cmd.exe's `set VAR=1 && ...` keeps the space
  // before `&&`, so the raw value arrives as "1 " on Windows.
  return isFeatureEnabled("YAW_MCP_AUTO_LOAD");
}

/** Which protocol eras the downstream face serves. */
type ProtocolMode = "auto" | "legacy";

// The escape hatch for the dual-era serving entry. Unset or "auto" serves
// both eras: a 2026-07-28 client that opens with server/discover gets the
// modern protocol, a 2025 client that opens with initialize gets that. Set
// YAW_MCP_PROTOCOL=legacy to serve exactly what 1.0.x served -- initialize
// only, with server/discover answered -32601, which is the legacy signal a
// probing client falls back on. The server-side twin of Claude Code's own
// MCP_PROTOCOL_NEGOTIATION=legacy. Read once, at start(): the era is fixed
// for the connection, so a mid-session change could not apply anyway.
export function resolveProtocolMode(env: NodeJS.ProcessEnv = process.env): ProtocolMode {
  // Trimmed for the cmd.exe reason isAutoLoadEnabled documents.
  const raw = env.YAW_MCP_PROTOCOL?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "auto") return "auto";
  if (raw === "legacy") return "legacy";
  // Unknown value: "auto" is what an unset value gets, and it is the mode
  // that still serves every client, so a typo costs nothing but this line.
  log("warn", `unrecognized YAW_MCP_PROTOCOL "${raw}"; using "auto"`, { raw });
  return "auto";
}

/** The 2025-era revisions the legacy hatch negotiates over initialize. The
 *  SDK's own list is legacy-only today (modern revisions are kept apart from
 *  it); filtered anyway so the hatch cannot start answering server/discover
 *  if a later SDK merges the lists. */
const LEGACY_PROTOCOL_VERSIONS = SUPPORTED_PROTOCOL_VERSIONS.filter((v) => v < "2026-07-28");

// Startup pre-warm of dormant servers. Default ON; set YAW_MCP_PREWARM=0
// (or "false") to suppress it. The one reason to: pre-warm LEARNS a
// dormant server's tools by spawning it, and it throws that child away
// once the list is in hand, so a session that learns a server starts that
// server twice -- once here, once for the activate that follows. Rare, not
// per-session: a learned list is persisted to state.json and is only
// re-learned once it ages past TOOLCACHE_REFRESH_MS. (With
// YAW_MCP_DISABLE_PERSISTENCE set nothing carries it across, so every
// session re-learns every server: state.json is the only source of a
// LEARNED tool list, since a bundles.json entry cannot carry one -- the
// bundled lists in fallback-tools.ts feed ranking only and never count as
// known.) Rare is not never, though, and an upstream whose
// startup is not idempotent (it takes a lock, binds a port, opens a DB
// session, writes a login audit event) does that side effect twice each
// time, the second being the one the user actually asked for.
//
// Off costs what pre-warm buys: a server whose tools are not already known
// has no deferred route until it is activated (see getDeferredServers), so
// `mcp_connect_exec` cannot call its tools by name, and
// `mcp_connect_find_tool` sees them only where yaw-mcp ships a bundled list
// for that server (rankableTools falls back to fallback-tools.ts, tagged
// "[bundled list]"); any other unlearned server it cannot find. Under
// YAW_MCP_TOOL_EXPOSURE=full it also advertises none of them in tools/list;
// under the default gateway exposure tools/list never lists an un-activated
// server's tools, with or without pre-warm. `mcp_connect_discover` still
// lists the server itself -- it reads getProfiledActiveServers, not the tool
// cache -- and activating it by namespace works exactly as before.
export function isPrewarmEnabled(): boolean {
  // The shared opt-out parse (opt-out-env.ts): `0` and `false`, trimmed, turn
  // it off; anything else, including unset, leaves pre-warm on. Kept as a
  // named wrapper because the tests and the prewarm path read it by this
  // name, and because "enabled" is the question this call site asks.
  return !isFeatureDisabled("YAW_MCP_PREWARM");
}

// Last unrecognized YAW_MCP_TOOL_EXPOSURE value the warning in
// resolveToolExposure fired for. Null means "nothing warned about yet".
let exposureWarnedFor: string | null = null;

/** `clientInfo.name` values for which an UNSET `YAW_MCP_TOOL_EXPOSURE` means
 *  `lite` rather than `gateway` -- see ToolExposure in proxy.ts for why lite
 *  exists. typed-cli sends `clientInfo: { name: 'typed-cli' }` on initialize
 *  (typed apps/cli/src/mcp/client.ts) and inlines every advertised tool into
 *  every request, with no deferred loading to hide the eight meta-tools it
 *  never needs. Detected here, from clientInfo, rather than by an env var
 *  typed could set: in the common Yaw Terminal case the yaw-mcp entry comes
 *  from `~/.claude.json`, which typed reads but cannot add an env var to, so
 *  broker-side detection is the only path that covers it. Exact match on
 *  the name as sent -- a prefix or case-insensitive match would widen this
 *  to clients nobody measured. */
export const LITE_BY_DEFAULT_CLIENTS: ReadonlySet<string> = new Set(["typed-cli"]);

/** `clientInfo.name` values for clients that read tools/list ONCE, at startup,
 *  and never again: they ignore notifications/tools/list_changed, so a tool
 *  that activate or dispatch loads mid-session never reaches the model, and a
 *  direct call to it fails in the client before yaw-mcp sees it. The one path
 *  that works is mcp_connect_exec, which is listed from the start and reaches
 *  a loaded (or cached) server's tools by name -- so for these clients the
 *  load replies say so, with a ready-made exec call.
 *
 *  - `codex-mcp-client`: OpenAI Codex CLI (and its IDE extension and the
 *    ChatGPT desktop app's Codex mode, which share the client). Its
 *    on_tool_list_changed handler only logs "MCP server tool list changed"
 *    (codex-rs/rmcp-client/src/logging_client_handler.rs in rust-v0.144.0 and
 *    rust-v0.156.1), and the model then gets "unsupported call:
 *    mcp__mcp<tool>" for a tool yaw-mcp had just reported loaded. Measured
 *    2026-09-24 against both versions.
 *  - `continue-client`: Continue's IDE extension. Its MCPConnection
 *    (continuedev/continue core/context/mcp/MCPConnection.ts at 5ddd0d3)
 *    constructs `new Client({ name: "continue-client" })`, registers no
 *    notification handler ("// TODO register server notification handlers")
 *    and calls listTools only while connecting. Read from source 2026-09-24,
 *    not measured against a running Continue; the cost of being wrong is one
 *    extra line in a load reply.
 *
 *  Exact match on the name as sent, like LITE_BY_DEFAULT_CLIENTS: a client
 *  that DOES re-list must not be told to route around its own tool list. */
export const NO_RELIST_CLIENTS: ReadonlySet<string> = new Set(["codex-mcp-client", "continue-client"]);

/** False only for a client in NO_RELIST_CLIENTS; an unknown or absent
 *  clientInfo is assumed to re-list, which is what the MCP spec asks of it. */
export function clientRelistsTools(clientInfo?: { name?: string }): boolean {
  return !(clientInfo?.name !== undefined && NO_RELIST_CLIENTS.has(clientInfo.name));
}

/** Who is on the other end of the downstream connection, as every reader of
 *  client identity sees it (see ConnectServer.clientSession).
 *
 *  `canPush` is whether yaw-mcp may send the client a request of its own
 *  (elicitation/create, sampling/createMessage, roots/list). True on the 2025
 *  protocol. False on 2026-07-28, which has no server-to-client request
 *  channel: the SDK throws on those calls there, so every push path checks
 *  this first and takes its "client cannot be asked" branch instead. */
interface ClientSession {
  era: ProtocolEra;
  clientInfo?: Implementation;
  capabilities?: ClientCapabilities;
  canPush: boolean;
}

/** ttlMs 0 / private on every cacheable result: activation, idle reaping,
 *  config reload and tool filters all change the lists mid-session, and a
 *  list-change notification only reaches a 2026-07-28 client that opened
 *  subscriptions/listen, so a positive TTL would serve a stale list right
 *  after an activate reply told the model the new tools are callable. Private
 *  because the content comes from this user's bundles and vault state. These
 *  equal the SDK's defaults today; set explicitly so an SDK default change
 *  cannot loosen them. */
const NO_CACHE = { ttlMs: 0, cacheScope: "private" } as const;
const CACHE_HINTS: ServerOptions["cacheHints"] = {
  "tools/list": NO_CACHE,
  "prompts/list": NO_CACHE,
  "resources/list": NO_CACHE,
  "resources/templates/list": NO_CACHE,
  "resources/read": NO_CACHE,
  "server/discover": NO_CACHE,
};

// How much of the catalog tools/list advertises. Gateway by default -- see
// ToolExposure in proxy.ts for the measurement that made it the default --
// and lite by default for the clients in LITE_BY_DEFAULT_CLIENTS, which is
// why the connected client's `clientInfo` is a parameter: the handlers pass
// the session's clientInfo (ConnectServer.clientSession: the initialize
// request's on the 2025 protocol, each request's envelope on 2026-07-28;
// undefined before either, and in a unit test that never handshakes, which
// lands on gateway). An explicit YAW_MCP_TOOL_EXPOSURE always wins over
// that default: `full` restores the previous behavior for a client that
// genuinely wants the whole catalog inlined, `lite` opts any client into the
// three-tool surface, `gateway` pins a typed-cli session to the full
// meta-tool set. Re-read per call, same discipline as resolveMinCompliance,
// so a mid-session change lands on the next tools/list instead of needing a
// restart.
export function resolveToolExposure(clientInfo?: { name?: string }): ToolExposure {
  const fallback: ToolExposure =
    clientInfo?.name !== undefined && LITE_BY_DEFAULT_CLIENTS.has(clientInfo.name) ? "lite" : "gateway";
  const raw = process.env.YAW_MCP_TOOL_EXPOSURE?.trim().toLowerCase();
  if (raw === "full") return "full";
  if (raw === "lite") return "lite";
  if (raw === "gateway") return "gateway";
  if (raw === undefined || raw === "") return fallback;
  // Unknown value: an operator who mistyped should not silently get the
  // 27,000-token surface back, so it lands on the same default an unset
  // value would -- the smaller surface for THIS client. Said once per
  // distinct bad value, not once per call: this resolver runs from all
  // three list handlers, so an unconditional warn is three lines per client
  // refresh and three more after every list_changed notification. Keyed on
  // the VALUE (same discipline as idleThresholdClampWarnedFor below) so a
  // session that swaps one typo for another is still told.
  if (exposureWarnedFor !== raw) {
    exposureWarnedFor = raw;
    log("warn", `unrecognized YAW_MCP_TOOL_EXPOSURE "${raw}"; using "${fallback}"`, { raw });
  }
  return fallback;
}

// Baseline number of non-matching tool calls a namespace tolerates before
// the idle reaper unloads it. adaptiveThreshold() (idle-ttl.ts) stacks a
// per-namespace bonus on top of this and clamps the result to [5, 50].
export const DEFAULT_IDLE_CALL_THRESHOLD = 10;

/** How many times one session may ask for the vault passphrase, across every
 *  namespace. Two, not one: the value is typed by a human into a masked
 *  field, and each entry is verified before it is stored, so the second ask
 *  exists purely to make a transposed character cost a retry instead of the
 *  session. Not higher -- an elicitation is a modal interruption in the
 *  user's client, and someone who does not know the passphrase is not going
 *  to recall it on the third prompt. Related to but NOT the same as
 *  secrets-cmd's MAX_PASSPHRASE_PROMPTS (3): that one caps re-prompts on an
 *  EMPTY entry so a closed/EOF stdin cannot loop forever on a TTY, which is
 *  a different failure and a different number. The shared idea is only
 *  "bound the asking". */
export const MAX_VAULT_PASSPHRASE_PROMPTS = 2;

/** Form field name of the vault passphrase on the masked-entry page. Only
 *  the page and the code reading its submission see it -- no client dialog
 *  ever carries a field for the passphrase. */
const VAULT_PAGE_FIELD = "passphrase";

/** Can this entry not be launched AS WRITTEN, whatever the machine's state --
 *  a local entry with no command, or a remote one with no url or a url that
 *  does not parse? Those are the refusals connectToUpstream (upstream.ts)
 *  makes from the entry alone, before it spawns or dials anything, so a
 *  second attempt a moment later cannot differ. Local-vs-remote is decided as
 *  it is there: `type === "local"`, everything else remote. Exported for
 *  tests. */
export function hasUnlaunchableShape(entry: UpstreamServerConfig): boolean {
  if (entry.type === "local") return !entry.command;
  if (!entry.url) return true;
  try {
    new URL(entry.url);
    return false;
  } catch {
    return true;
  }
}

/** Fingerprint of everything in a server entry that decides WHICH tool list
 *  it serves: the process (type, transport, command, args, runtime) or the
 *  endpoint (url), plus the NAMES of its env vars and headers. Stamped on each
 *  learned tool list (persistence.ts PersistedToolCacheEntry.configKey) so an
 *  edit that can change the list -- a pinned `pkg@1.2.3` -> `@1.3.0`, a new
 *  docker image tag, a `--toolsets` flag, an added env key -- invalidates the
 *  cached list at once instead of after the weekly refresh.
 *
 *  Env and header VALUES are deliberately left out: state.json must never
 *  carry a credential, not even hashed (a short hash of a weak password is
 *  brute-forceable offline). The cost is that a change to a value alone --
 *  say GITHUB_TOOLSETS=repos -> repos,issues -- is picked up by the weekly
 *  refresh or the next real activation, not instantly. connectTimeoutMs is
 *  left out too: it changes how long a connect may take, not what it lists.
 *  Exported for tests. */
export function toolCacheConfigKey(entry: UpstreamServerConfig): string {
  const keys = (m: Record<string, string> | undefined): string[] => (m === undefined ? [] : Object.keys(m).sort());
  const identity = JSON.stringify([
    entry.type,
    entry.transport ?? null,
    entry.command ?? null,
    entry.args ?? null,
    keys(entry.env),
    entry.url ?? null,
    keys(entry.headers),
    entry.runtime ?? null,
  ]);
  return createHash("sha256").update(identity).digest("hex").slice(0, 16);
}

/** How many times one session may ask for a given namespace's MISSING CHILD
 *  credentials. Two, for the reason the vault budget above is two: the value
 *  is typed by a human, and a transposed character used to latch for the
 *  whole session (the stored-but-wrong value made every later activation
 *  skip the prompt entirely), so one slip cost every activation of that
 *  server until the client restarted. Per NAMESPACE, unlike the vault
 *  budget: these credentials are the child's, not yaw-mcp's, so a wrong
 *  GITHUB_TOKEN says nothing about the next server's.
 *
 *  Startup prewarm asks too. prewarmDormantServers activates dormant servers
 *  three at a time from oninitialized, and maybeElicitAndRetry does not branch
 *  on fromPrewarm, so a fresh session with several servers missing their
 *  tokens can put up one consent dialog per server (and, on a yes, one
 *  masked-entry page in the browser per server) in its first seconds, for
 *  servers the user has not called yet. Unlike the vault prompt
 *  (vaultElicitInflight) there is no cross-namespace dedupe: each is a
 *  different question. Each such ask spends one of that namespace's prompts,
 *  and a decline latches it for the session exactly as an explicit activate's
 *  decline would. A value typed there that the child accepts stays in
 *  elicitedEnv after prewarm tears the child down, so the next launch uses it.
 *  That is the 2025 protocol. On 2026-07-28 a prompt rides on a client
 *  request (InputLeg), and prewarm has none, so it asks nothing and the next
 *  explicit activate of that server does the asking. */
const MAX_CREDENTIAL_PROMPTS = 2;

/** The inputRequests key of a 2026-07-28 masked-entry prompt. One key is
 *  enough: a round carries at most one prompt (see InputLeg). */
const SECRET_ASK_KEY = "yaw-mcp.secret";

/** How much of a call's arguments a confirm-tier prompt shows. */
const CONFIRM_ARGS_PREVIEW_CHARS = 300;

/** How long a posted prompt, and the requestState naming it, can be redeemed
 *  by a retry. The page itself lives SECRET_ENTRY_PAGE_TTL_MS (3 min); the
 *  rest is room for a retry that arrives after the page expired to get the
 *  expiry refusal rather than the codec's bare "invalid or expired" -32602.
 *  Ten minutes is the codec's own default and the SDK's legacy-shim round
 *  timeout. */
const SECRET_ASK_TTL_SECONDS = 600;

/** The activation a prompt was asked for, as the re-run of its call looks it
 *  up: each missing-credential prompt is its namespace's, the vault prompt is
 *  the one vault's. */
const VAULT_ASK_SUBJECT = "vault";

/** Where a user who no longer HAS the passphrase goes, said wherever this
 *  server asks for it or turns one down. Both ways out are CLI commands run
 *  at a terminal: no MCP tool, and not the passphrase page, ever takes a
 *  recovery code or resets a vault. */
const VAULT_FORGOT_HINT =
  "Forgot the passphrase? In a terminal, `yaw-mcp secrets recover` sets a new one with the vault's recovery code and keeps every secret; without a code, `yaw-mcp secrets reset` starts an empty vault (the old file is kept, but its secrets have to be set again).";
function credentialAskSubject(namespace: string): string {
  return `credential:${namespace}`;
}

/** How many bytes of intermediate step output an exec echoes back when the
 *  caller named an explicit `return`.
 *
 *  Under it, every binding but the returned one (already in `result`) rides
 *  along in `steps`: the values a caller cannot reconstruct
 *  after a side-effecting step (an issue number, a created URL) are small, and
 *  losing them to save a few hundred bytes is a bad trade. Over it, only
 *  `stepKeys` -- that is the large skipped payload whose replay this exists to
 *  avoid. Sized well above a handful of ids and well below a list worth
 *  paging through. */
export const EXEC_ECHO_BUDGET_BYTES = EXEC_ECHO_BUDGET_KB * 1024;

// Last baseline the clamp warning in resolveIdleThreshold fired for. Keyed on
// the VALUE, not a boolean, so a session (or a test) that changes the env to a
// different out-of-range value is told again, while a steady out-of-range value
// logs once instead of once per tool call. One slot covers both ends: a given
// baseline is either above the ceiling or below the floor, never both.
let idleThresholdClampWarnedFor: number | null = null;

// Live idle-threshold baseline. YAW_MCP_IDLE_THRESHOLD is the current
// name; MCP_CONNECT_IDLE_THRESHOLD is the pre-rename spelling and stays
// honored as a fallback so existing setups keep working. Re-read on every
// call (same discipline as resolveMinCompliance / isAutoActivateEnabled)
// rather than latched in a static initializer, so a mid-session env change
// — or a test stubbing the env between cases — takes effect immediately.
// A non-numeric or <1 value falls back to the default instead of
// silently disabling the reaper.
export function resolveIdleThreshold(): number {
  // An empty value counts as unset for BOTH names, so `YAW_MCP_IDLE_THRESHOLD=`
  // falls through to the legacy spelling rather than swallowing it. Trimmed
  // before that emptiness test for the cmd.exe reason the other resolvers
  // document (`set VAR= && ...` keeps the space, so the value arrives as
  // " "): an all-whitespace new name would otherwise read as PRESENT and
  // mask a perfectly good MCP_CONNECT_IDLE_THRESHOLD.
  const current = process.env.YAW_MCP_IDLE_THRESHOLD?.trim();
  const raw = current !== undefined && current !== "" ? current : process.env.MCP_CONNECT_IDLE_THRESHOLD;
  if (!raw) return DEFAULT_IDLE_CALL_THRESHOLD;
  // The shared strict digit-run parse (opt-out-env.ts). Number.parseInt's
  // PREFIX parsing turns "1e2" into 1 and "10abc" into 10, so a malformed
  // value silently made the reaper far more aggressive than the operator
  // asked for instead of falling back to the documented default. Floor of 1:
  // a 0 here would reap on every call rather than meaning "off".
  const n = resolveNonNegativeIntEnv("IDLE_THRESHOLD", DEFAULT_IDLE_CALL_THRESHOLD, { IDLE_THRESHOLD: raw }, 1);
  // adaptiveThreshold() clamps its computed result to ADAPTIVE_MAX, so a
  // baseline above that ceiling is silently capped -- YAW_MCP_IDLE_THRESHOLD=100
  // behaves exactly like 50. Say so once per distinct configured value
  // (this function runs on every tool call, so an unconditional log would
  // be per-call spam) rather than letting the operator believe the number
  // they set is in effect.
  if (n > ADAPTIVE_MAX && idleThresholdClampWarnedFor !== n) {
    idleThresholdClampWarnedFor = n;
    log("warn", "Idle threshold above the adaptive ceiling; it will be clamped", {
      configured: n,
      effectiveMax: ADAPTIVE_MAX,
    });
  }
  // The mirror image, and the reason it lives HERE: adaptiveThreshold() clamps
  // UP to ADAPTIVE_MIN too, so YAW_MCP_IDLE_THRESHOLD=1..4 all behave as 5 --
  // an operator asking for aggressive reaping gets the floor instead and is
  // never told. The warn cannot go in adaptiveThreshold: that function is pure
  // and is scored on every tool call, so it would log per call. Same
  // once-per-distinct-value dedup as the ceiling branch above.
  if (n < ADAPTIVE_MIN && idleThresholdClampWarnedFor !== n) {
    idleThresholdClampWarnedFor = n;
    log("warn", "Idle threshold below the adaptive floor; it will be clamped", {
      configured: n,
      effectiveMin: ADAPTIVE_MIN,
    });
  }
  return n;
}

// Auto-warm gate for discover(context): when one candidate clearly wins,
// activate it in the same call instead of making the LLM follow up with an
// explicit activate. Default ON; set YAW_MCP_AUTO_ACTIVATE=0 to disable.
// Re-read on every call (same discipline as resolveMinCompliance /
// isAutoLoadEnabled) so a mid-session env change -- or a test stubbing the
// env between cases -- takes effect without restarting the process.
//
// The shared opt-out parse (opt-out-env.ts), like every other default-on
// feature: `0` and `false` (trimmed) turn it off and EVERYTHING else leaves
// it on. This used to be an opt-IN parse (`1` / `true` on, anything else
// off), so `=yes` or `=on` silently disabled the feature while the help text
// said "set to 0 to disable".
export function isAutoActivateEnabled(): boolean {
  return !isFeatureDisabled("YAW_MCP_AUTO_ACTIVATE");
}

// Auto-warm confidence gate, applied by discover(context) to the routing
// ranking (routingCandidates: BM25 x health x learning, the list dispatch
// uses): the top score must clear this floor AND either stand alone or beat
// the runner-up by this ratio. BM25 scores are unbounded positive numbers;
// the floor and margin were tuned by intuition.
export const AUTO_ACTIVATE_MIN_SCORE_BM25 = 1.0;
export const AUTO_ACTIVATE_MARGIN_BM25 = 1.3;

// ...AND the winner must explain enough of the request: its queryCoverage
// (relevance.ts -- the IDF-weighted share of the query's content words it
// matches) must reach this. The score tests above cannot tell "the request is
// about this server" from "the request names one rare word this server has":
// "How does Redis LRU eviction differ from LFU?" scores redis at 32.9 and
// clears both, though the question needs no tool. Coverage asks the relative
// question (0.30 there: lru, eviction and lfu match nothing).
//
// Chosen on tests/fixtures/routing-real, excluding its held-out (ho-*) items:
// 0.38 is the lowest value at which none of the 20 tuning negatives
// auto-warms (the highest-covered one is 0.365). The cost is correct warms:
// 71 -> 54 of 105 tuning positives, while wrong positive warms fall 12 -> 3.
// On the held-out items it cut negative warms 10 -> 3 of 25 and correct
// warms 27 -> 14 of 42. A miss here costs one extra call (the model
// dispatches or activates); a wrong warm spawns a process and adds its tools
// to context. Coverage only ever withholds an auto-warm: dispatch never
// refuses on it (dispatchConfidenceNote reports it instead). Coverage moves
// with install size, so tests/routing-real.test.ts also holds the negatives
// to ceilings on 6- and 12-server cuts of the fixture, and records the
// unseen-word re-weightings that were measured against this gate and lost.
export const AUTO_ACTIVATE_MIN_COVERAGE = 0.38;

// Coverage is measured only when at least this many servers are ranked.
// Its weights are BM25 IDFs, and on a tiny install IDF stops meaning
// "informative": with one server every word it has gets the minimum weight
// while a word it lacks gets the maximum, so "file a github issue" against a
// lone GitHub server covers 0.29 although it is the obvious pick. Below the
// threshold rankIntentCandidates leaves coverage undefined and the gates
// fall back to the score floor and margin alone (the behavior before
// coverage existed). Same number as MARKETPLACE_HINT_THRESHOLD's "sparse
// install", not tuned: the routing-real corpus has 21 servers.
export const AUTO_ACTIVATE_COVERAGE_MIN_SERVERS = 5;

/** A routing candidate: rankServers' namespace and score, plus the server's
 *  queryCoverage for the same query. The coverage fields are undefined when
 *  it was not measured (fewer than AUTO_ACTIVATE_COVERAGE_MIN_SERVERS ranked). */
export interface RoutingCandidate {
  namespace: string;
  score: number;
  /** queryCoverage(...).coverage for this server, in [0, 1]. */
  coverage?: number;
  /** Distinct content terms of the query this server matches. */
  matched?: number;
  /** Distinct content terms in the query. */
  contentTerms?: number;
}

// The server discover(context) would auto-warm for this ranking, or
// undefined when no candidate dominates. Pure (no env read): the caller
// checks isAutoActivateEnabled() first. Exported so the routing-quality
// gate in tests/routing-real.test.ts measures the same decision.
export function pickAutoWarmWinner<T extends { score: number; coverage?: number }>(
  ranked: readonly T[],
): T | undefined {
  const top = ranked[0];
  const second = ranked[1];
  const topWinsDecisively =
    top !== undefined &&
    top.score >= AUTO_ACTIVATE_MIN_SCORE_BM25 &&
    (top.coverage === undefined || top.coverage >= AUTO_ACTIVATE_MIN_COVERAGE) &&
    (second === undefined || top.score / (second.score || 1e-6) >= AUTO_ACTIVATE_MARGIN_BM25);
  return topWinsDecisively ? top : undefined;
}

// How many lower-ranked candidates dispatch tries, in total, when a winner
// fails to activate. Bounded so a dispatch on a machine where most servers
// cannot start (docker down, say) does not spawn its way down the whole list.
export const DISPATCH_MAX_FALLBACKS = 2;

/** Whether dispatch may load `next` in place of `failed`, a winner that
 *  failed to start. Both must hold:
 *    * `next` is one the ranker could not tell apart from `failed`: a score
 *      within AUTO_ACTIVATE_MARGIN_BM25 of it, so a failed winner is never
 *      swapped for a server that merely shares one word with the request.
 *    * `failed` was not a low-coverage pick (coverageIsLow, the test
 *      dispatchConfidenceNote reports). A weak winner says the request may
 *      fit no installed server at all, and a runner-up scoring just under it
 *      is no better: "list Jira tickets assigned to me in the current sprint"
 *      ranked kubernetes first at 2.06 with coverage 0.04 (Jira not
 *      installed), and when kubernetes failed to start the fallback loaded
 *      lemonsqueezy at 1.79. Inside the margin the lead is under
 *      DISPATCH_LOW_COVERAGE_MARGIN, so this is the coverage floor itself.
 *  No score floor: twin servers (two GitHub entries) share every query word,
 *  so their IDFs and scores are tiny although either one fits, and that is
 *  the pair a fallback is most for. When coverage was not measured (a small
 *  install) the margin alone decides, as before coverage existed. Pure;
 *  exported for tests. */
export function runnerUpCanReplace(failed: RoutingCandidate, next: RoutingCandidate): boolean {
  if (next.score * AUTO_ACTIVATE_MARGIN_BM25 < failed.score) return false;
  return !coverageIsLow(failed, failed.score / (next.score || 1e-6));
}

// How many runners-up dispatchConfidenceNote names.
const CONFIDENCE_NOTE_RUNNERS_UP = 2;

// Low coverage alone does not make a dispatch pick doubtful: argument values
// in the request (a package name, an issue title) are words no server has,
// so "create a github issue titled login button broken on safari" covers
// 0.16 while github leads the next server 2.6x. dispatchConfidenceNote
// reports low coverage only when the pick also rests on a single word or
// leads the best runner-up by less than this ratio.
export const DISPATCH_LOW_COVERAGE_MARGIN = 2;

/** dispatchConfidenceNote's low-coverage test, shared with
 *  runnerUpCanReplace: `pick` matches less of the request than
 *  AUTO_ACTIVATE_MIN_COVERAGE AND either matches at most one content word or
 *  leads the best other candidate by less than DISPATCH_LOW_COVERAGE_MARGIN
 *  (`lead`, a score ratio). False when coverage was not measured. */
function coverageIsLow(pick: RoutingCandidate, lead: number): boolean {
  return (
    pick.coverage !== undefined &&
    pick.coverage < AUTO_ACTIVATE_MIN_COVERAGE &&
    ((pick.matched ?? 0) <= 1 || lead < DISPATCH_LOW_COVERAGE_MARGIN)
  );
}

/** The low-confidence line dispatch appends after loading `loaded`, or
 *  undefined when the pick is confident. Two signals, either of which is
 *  enough:
 *    * close call -- the best candidate NOT loaded scores within
 *      AUTO_ACTIVATE_MARGIN_BM25 of `loaded` (the margin discover's auto-warm
 *      demands). Skipped when an LLM tiebreak picked `loaded` (`sampled`),
 *      because that is exactly the ambiguity the tiebreak resolved.
 *    * low coverage -- `loaded` matches less of the request than
 *      AUTO_ACTIVATE_MIN_COVERAGE AND either matches at most one content word
 *      or leads the best candidate not loaded by less than
 *      DISPATCH_LOW_COVERAGE_MARGIN: the words that picked it may be
 *      incidental, or the request may need no tool at all.
 *  `noSampling` says the close call went unresolved because the client cannot
 *  be asked (no MCP sampling), so the model knows the tie is its to break.
 *  Runners-up are the best-scored candidates not in `loadedSet`, positive
 *  scores only. Pure; exported for tests. */
export function dispatchConfidenceNote(
  ranked: readonly RoutingCandidate[],
  loaded: string,
  loadedSet: ReadonlySet<string>,
  opts: { sampled: boolean; noSampling: boolean },
): string | undefined {
  const pick = ranked.find((r) => r.namespace === loaded);
  if (!pick) return undefined;
  const others = ranked.filter((r) => !loadedSet.has(r.namespace) && r.score > 0);
  const best = others[0];
  const reasons: string[] = [];
  const lead = best === undefined ? Number.POSITIVE_INFINITY : pick.score / (best.score || 1e-6);
  if (!opts.sampled && lead < AUTO_ACTIVATE_MARGIN_BM25) {
    reasons.push(
      `close call (${best.namespace} scored ${best.score.toFixed(2)} vs ${pick.score.toFixed(2)}${opts.noSampling ? "; this client cannot be asked to break the tie" : ""})`,
    );
  }
  if (coverageIsLow(pick, lead)) {
    reasons.push(
      pick.contentTerms !== undefined && pick.contentTerms > 0
        ? `${loaded} matches ${pick.matched} of the request's ${pick.contentTerms} content words`
        : `the request has no content words to match`,
    );
  }
  if (reasons.length === 0) return undefined;
  const runners = others
    .slice(0, CONFIDENCE_NOTE_RUNNERS_UP)
    .map((r) => `${r.namespace} (${r.score.toFixed(2)})`)
    .join(", ");
  return `Low confidence: ${reasons.join("; ")}.${runners ? ` Runners-up: ${runners}.` : ""} If ${loaded} does not fit, mcp_connect_activate a runner-up or dispatch a more specific intent; if the request needs no tool, answer it directly.`;
}

// How many of the loaded tools a dispatch reply names, with signatures.
export const DISPATCH_TOOL_HINTS = 3;

// How many arguments formatToolSignature spells out before "+N more".
const SIGNATURE_MAX_ARGS = 8;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Keywords whose value maps author-chosen NAMES to subschemas: a key there
 *  is a name (a property may be called `$id`), only its value is a schema. */
const SCHEMA_NAME_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
/** Keywords whose value is instance data, never a subschema: an `$id` inside
 *  an enum value or a default is the answer's data and is left alone. */
const SCHEMA_DATA_KEYS = new Set(["const", "enum", "default", "examples"]);

/** `node` (a subschema) with every `$id` keyword removed, or `node` itself
 *  when it holds none. */
function stripSchemaIds(node: unknown): unknown {
  if (Array.isArray(node)) {
    let changed = false;
    const out = node.map((n) => {
      const s = stripSchemaIds(n);
      if (s !== n) changed = true;
      return s;
    });
    return changed ? out : node;
  }
  if (!isPlainObject(node)) return node;
  let changed = "$id" in node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$id") continue;
    let next = value;
    if (SCHEMA_NAME_MAP_KEYS.has(key) && isPlainObject(value)) {
      let mapChanged = false;
      const map: Record<string, unknown> = {};
      for (const [name, sub] of Object.entries(value)) {
        map[name] = stripSchemaIds(sub);
        if (map[name] !== sub) mapChanged = true;
      }
      if (mapChanged) next = map;
    } else if (!SCHEMA_DATA_KEYS.has(key)) {
      next = stripSchemaIds(value);
    }
    if (next !== value) changed = true;
    out[key] = next;
  }
  return changed ? out : node;
}

/** A forwarded upstream elicitation with every `$id` keyword dropped from
 *  its requestedSchema -- the root, each property, and anything nested under
 *  them such as a multi-select field's `items`. Server.elicitInput compiles
 *  that schema with the SDK's bundled Ajv to check an accepted answer, and
 *  since @modelcontextprotocol/server 2.4.0 (fast-uri 3.1.8) an `$id` whose
 *  text before the first colon is not a URI scheme (`my_form:v1`) fails to
 *  compile, which turned the user's accepted answer into an InternalError for
 *  the child. An `$id` names a schema and does not constrain the answer, so
 *  dropping it changes neither what the client renders nor what validation
 *  accepts -- unless a `$ref` resolves against it, and an elicitation schema
 *  (a flat object of primitive fields, plus enum arrays) has none. A
 *  property NAMED `$id` and an `$id` key inside instance data (`enum`,
 *  `const`, `default`, `examples`) are kept. `$ref` is not touched: dropping
 *  one would change what the schema means. The child still validates the
 *  answer against its own copy. Params with no `$id` are returned as the
 *  same object. */
export function withoutSchemaIds<P extends object>(params: P): P {
  const schema = (params as { requestedSchema?: unknown }).requestedSchema;
  if (!isPlainObject(schema)) return params;
  const next = stripSchemaIds(schema);
  return next === schema ? params : { ...params, requestedSchema: next };
}

/** One JSON Schema property as a short type label: `string`, `number|null`
 *  -> `number`, an array of strings -> `string[]`, an enum without a type ->
 *  `enum`, a union -> `a|b`, anything else -> `any`. */
function schemaTypeLabel(prop: unknown): string {
  if (!isPlainObject(prop)) return "any";
  const t = prop.type;
  if (typeof t === "string") {
    if (t === "array" && isPlainObject(prop.items) && typeof prop.items.type === "string")
      return `${prop.items.type}[]`;
    return t;
  }
  if (Array.isArray(t)) {
    const types = t.filter((x): x is string => typeof x === "string" && x !== "null");
    if (types.length > 0) return types.join("|");
  }
  const union = Array.isArray(prop.anyOf) ? prop.anyOf : Array.isArray(prop.oneOf) ? prop.oneOf : undefined;
  if (union) {
    const labels = [...new Set(union.map(schemaTypeLabel).filter((l) => l !== "null"))];
    if (labels.length > 0) return labels.join("|");
  }
  if (Array.isArray(prop.enum)) return "enum";
  return "any";
}

/** `npmjs_npm_downloads(name: string, period?: string)`: a tool's argument
 *  names and types from its inputSchema, required ones first (in the
 *  schema's `required` order), then optional ones marked `?` (in property
 *  order); past `maxArgs`, "+N more". A schema with no properties renders as
 *  `name()`. Pure; exported for tests. */
export function formatToolSignature(name: string, inputSchema: unknown, maxArgs = SIGNATURE_MAX_ARGS): string {
  const schema = isPlainObject(inputSchema) ? inputSchema : {};
  const props = isPlainObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? [...new Set(schema.required.filter((k): k is string => typeof k === "string"))]
    : [];
  const optional = Object.keys(props).filter((k) => !required.includes(k));
  const args = [
    ...required.map((k) => `${k}: ${schemaTypeLabel(props[k])}`),
    ...optional.map((k) => `${k}?: ${schemaTypeLabel(props[k])}`),
  ];
  const shown = args.slice(0, maxArgs);
  if (args.length > shown.length) shown.push(`+${args.length - shown.length} more`);
  return `${name}(${shown.join(", ")})`;
}

/** What checkToolArgs found wrong with a call's arguments. */
interface ToolArgsMismatch {
  /** Required properties the call does not supply. */
  missing: string[];
  /** Keys the schema does not list, each with the property it most likely
   *  meant, when one stands out. */
  unknown: Array<{ key: string; suggestion?: string }>;
}

/** Composition keywords that can add properties a top-level `properties`
 *  does not list; a schema using any of them is not checked for unknown keys. */
const SCHEMA_COMPOSITION_KEYS = [
  "allOf",
  "anyOf",
  "oneOf",
  "$ref",
  "if",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "unevaluatedProperties",
];

/** Checks `args` against a tool's inputSchema before exec forwards the call.
 *  Returns null when the args fit, or when the schema cannot settle it:
 *    * missing required properties are always a mismatch (`required` is an
 *      explicit list);
 *    * an unknown key is a mismatch on its own only when the schema lists
 *      properties, says `additionalProperties: false`, and uses no
 *      composition keyword that could add properties. JSON Schema reads an
 *      ABSENT additionalProperties as "extra keys allowed" (pydantic and Go
 *      generators omit it and their handlers ignore extras), so such a schema
 *      never fails on an extra key alone;
 *    * when the call already fails on a missing required property, unknown
 *      keys are listed under an absent additionalProperties too, as hints
 *      (`package` given where `name` is required).
 *  A schema that is not an object, or lists neither properties nor required
 *  ones, accepts anything here. For each unknown key the suggestion is, in
 *  order: an unsupplied property that differs only in case or punctuation
 *  (repoName -> repo_name), the single missing required property when it is
 *  the only one and this is the only unknown key (package -> name), or a
 *  close spelling (closestNames). Pure; exported for tests. */
export function checkToolArgs(inputSchema: unknown, args: Record<string, unknown>): ToolArgsMismatch | null {
  if (!isPlainObject(inputSchema)) return null;
  const props = isPlainObject(inputSchema.properties) ? inputSchema.properties : undefined;
  const required = Array.isArray(inputSchema.required)
    ? inputSchema.required.filter((k): k is string => typeof k === "string")
    : [];
  const has = (k: string) => Object.hasOwn(args, k);
  const missing = required.filter((k) => !has(k));
  const additional = inputSchema.additionalProperties;
  const listsKeys =
    props !== undefined &&
    Object.keys(props).length > 0 &&
    (additional === undefined || additional === false) &&
    !SCHEMA_COMPOSITION_KEYS.some((k) => k in inputSchema);
  const unknownKeys = listsKeys ? Object.keys(args).filter((k) => !Object.hasOwn(props, k)) : [];
  if (missing.length === 0 && (additional !== false || unknownKeys.length === 0)) return null;
  const unsupplied = Object.keys(props ?? {}).filter((k) => !has(k));
  const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const unknown = unknownKeys.map((key) => {
    const sameWord = unsupplied.find((p) => squash(p) === squash(key));
    const onlyPair = missing.length === 1 && unknownKeys.length === 1 ? missing[0] : undefined;
    const suggestion = sameWord ?? onlyPair ?? closestNames(key, unsupplied, 1)[0];
    return suggestion === undefined ? { key } : { key, suggestion };
  });
  return { missing, unknown };
}

// Marker phrases that identify an INTERNAL routing/cache fault rather than
// a genuine upstream failure. The AUTHORITATIVE signal is the structural
// brand every emitter attaches via brandRoutingFault (proxy.ts) -- the
// health/learning/redispatch booking in handleToolCall and handleExec's
// step attribution check isRoutingFaultResult, never the text, because
// these phrases are generic English an upstream error can legitimately
// contain ("This resource is no longer available"), and such an error must
// still count against the upstream. The text constants remain the pinned
// user-facing message shapes an operator greps for; every live check is
// structural, so there is deliberately no text predicate over them. Do not
// reintroduce a text-based check on the booking paths.
// TOOL_GONE / RECONNECT_FAILED / LOAD_FAILED are emitted by handleToolCall
// below; DISCONNECTED / UNKNOWN_TOOL by routeToolCall in proxy.ts
// (see the guard test in tests/server.test.ts that pins those two).
const ROUTING_FAULT_TOOL_GONE = "no longer available";
export const ROUTING_FAULT_DISCONNECTED = "no longer connected";
const ROUTING_FAULT_RECONNECT_FAILED = "auto-reconnect failed";
export const ROUTING_FAULT_UNKNOWN_TOOL = "Unknown tool:";
// A deferred first-call activation that fails is an ACTIVATION result, and
// activation is deliberately not a learning signal (see handleDispatch) --
// without the routing-fault brand on this result, an exec step landing on
// a deferred route whose load fails (including a server-cap or compliance
// refusal) was booked as a 0.0 tool-call outcome against a server that
// never got to run.
// Still reached from both callers, though by different routes now that
// handleExec preflights the spawn gate: an EXEC step gets here on a cap
// refusal or a genuine spawn failure (its policy refusals are decided before
// step 0), while a direct tools/call on a deferred route still gets here on
// any of them.
const ROUTING_FAULT_LOAD_FAILED = "could not be loaded on first call";

// Launchers that FETCH before they run, keyed by the command basename, with
// what each one fetches. Only these four: `npx` resolves a package into its
// cache on a miss, `uvx` resolves and installs into uv's tool cache, `bunx`
// resolves into bun's global cache, and `docker run` pulls a missing image --
// each of them minutes of work on a cold machine, before the server process
// exists. `node`, `python` and an absolute path to a built entry run what is
// already on disk and are deliberately absent: a hint on those would be noise
// on every fast spawn.
const COLD_START_LAUNCHERS: Record<string, string> = {
  npx: "npx may download the package before the server starts",
  uvx: "uvx may download the package before the server starts",
  bunx: "bunx may download the package before the server starts",
  docker: "docker may pull the image before the server starts",
};

// The empty-catalog message, shared by discover and dispatch. One constant
// because the two used to drift: discover was rewritten for the local-only
// product (`yaw-mcp add <slug>` into ~/.yaw-mcp/bundles.json) while dispatch
// -- the documented FIRST call, so the fresh-install path -- kept sending the
// user to the retired hosted add/enable UI at yaw.sh/mcp, a page that can no
// longer do what the text said.
const NO_SERVERS_INSTALLED_TEXT =
  "No servers installed. Browse the catalog at https://yaw.sh/mcp/catalog/ and add one with `yaw-mcp add <slug>` — it lands in ~/.yaw-mcp/bundles.json and is picked up on your next mcp_connect_* call, with no client restart.";

/** Namespaces from an activate/deactivate meta-tool args bag. `servers`
 *  (array) wins over the single `server` form; empty when neither is
 *  usable. Exported so tests exercise the real resolver, not a copy. */
export function resolveNamespaces(args: Record<string, unknown>): string[] {
  if (Array.isArray(args.servers)) {
    // Filter to non-empty strings before trusting the array — the raw
    // value is untyped tool input, so a `servers: [1, null, ""]` bag must
    // not flow through as namespaces. Mirrors the `tools` filter in
    // handleToolCall. A present-but-all-invalid array falls through to the
    // single `server` form, and an all-invalid bag yields no namespaces.
    const filtered = args.servers.filter((s): s is string => typeof s === "string" && s.length > 0);
    if (filtered.length > 0) return filtered;
  }
  if (typeof args.server === "string" && args.server) {
    return [args.server];
  }
  return [];
}

/**
 * True if `p` settled within `ms`, false if the budget expired first.
 * Never rejects — the caller only wants to know whether to keep waiting.
 * The timer is cleared on the fast path and unref'd on the slow one, so a
 * bounded wait can neither leak a handle nor hold an embedded host's event
 * loop open past the wait itself.
 *
 * Module-private: shutdown() is its one caller. sidecars-cmd.ts has its own
 * guarded wait and only names this one in a comment.
 */
function settledWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    if (typeof timer.unref === "function") timer.unref();
    const done = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    p.then(done, done);
  });
}

/** Serialized size, in UTF-8 bytes, of the part of a tool result that costs
 *  the reader context: the `content` blocks plus `structuredContent` when the
 *  upstream sent one.
 *
 *  Both halves are counted because both reach the client. structuredContent is
 *  passed through verbatim by the proxy and is deliberately exempt from BOTH
 *  the pruner and the cap (see their comments below), so measuring `content`
 *  alone would report a structured-output tool as near-free while the model
 *  reads the whole payload. The envelope's own `isError` flag is left out --
 *  it is a handful of bytes and is not part of the body either pass operates
 *  on.
 *
 *  The content half goes through result-cap.ts's serializedBytes rather than
 *  its own JSON.stringify, because the result cap reports the SAME quantity in
 *  its "exceeded the size ceiling" warning and the two used to be measured two
 *  different ways -- this one serialized the array, the cap summed its blocks,
 *  and the two came out N+1 bytes apart on an N-block result. An operator
 *  reading both lines for one call was reading two numbers for one thing. They
 *  now differ only where the quantity genuinely differs: the cap sees the body
 *  AFTER pruning, and it never sees structuredContent at all.
 *
 *  Returns null, NOT 0, when the body cannot be serialized -- a cyclic object,
 *  a BigInt, a stringify that throws for any other reason. Callers book both
 *  ends of a measurement or neither, so an unmeasurable body records nothing;
 *  a 0 here would read as "the server returned nothing", which is the opposite
 *  of what an unserializable payload means. result-cap.ts makes the same
 *  distinction for the same reason, and resolves it the other way (Infinity)
 *  because its job is to REFUSE what it cannot measure, not to count it -- so
 *  the non-finite it returns is translated here rather than propagated.
 *
 *  Exported for its own unit test: a body that arrives over the wire has been
 *  through JSON.parse and is acyclic by construction, so the null branch is
 *  unreachable through handleToolCall and would otherwise ship untested. */
export function measureResultBytes(result: { content?: unknown; structuredContent?: unknown }): number | null {
  const bytes = serializedBytes(result.content ?? []);
  if (!Number.isFinite(bytes)) return null;
  if (result.structuredContent === undefined) return bytes;
  const structured = serializedBytes(result.structuredContent);
  if (!Number.isFinite(structured)) return null;
  return bytes + structured;
}

// Tokenizer for the discover "matches" summary. Delegates to relevance.ts's
// tokenizeQuery -- the SAME tokenizer the BM25 query path uses (1-char floor
// so "pr" / "ci" survive, minus the sub-floor closed-class words) -- and then
// drops relevance.ts's QUERY_FUNCTION_WORDS, the same set both rankers and
// queryCoverage drop from the query. Those words clear the 3-char prose floor,
// and the summary's per-tool match is a bare set-intersection with no IDF at
// all: one "the" in the query matched nearly every tool description, and the
// 5-hit cap then filled with whatever happened to come first in list order.
//
// Only the surface tokenization and that subtraction are shared. The ranker
// goes on to expand abbreviations and suffix-fold each term (queryTermsFor in
// relevance.ts); the summary compares raw tokens, so a query of "issues" or
// "pr" can rank a server on `create_issue` / `create_pull_request` while
// matchedToolNames finds no hit and falls back to the server's first tool
// names.
function tokenizeForSummary(text: string): Set<string> {
  return new Set(tokenizeQuery(text).filter((t) => !QUERY_FUNCTION_WORDS.has(t)));
}

// Detect tools with the same BARE name across multiple currently-connected
// servers. Dormant or disconnected namespaces don't count — we don't have
// their live tool schemas and can't be certain they'd collide. Returns
// entries sorted by namespace count desc, tie-break by bare-name asc;
// each entry's `namespaces` array is alphabetically sorted for stable output.
// Exported for unit tests.
export function computeToolOverlaps(
  connections: Iterable<UpstreamConnection>,
): Array<{ bareName: string; namespaces: string[] }> {
  const byName = new Map<string, Set<string>>();
  for (const conn of connections) {
    if (conn.status !== "connected") continue;
    const ns = conn.config.namespace;
    for (const tool of conn.tools) {
      let set = byName.get(tool.name);
      if (!set) {
        set = new Set<string>();
        byName.set(tool.name, set);
      }
      set.add(ns);
    }
  }
  const overlaps: Array<{ bareName: string; namespaces: string[] }> = [];
  for (const [bareName, nsSet] of byName) {
    if (nsSet.size < 2) continue;
    overlaps.push({ bareName, namespaces: [...nsSet].sort() });
  }
  overlaps.sort((a, b) => {
    if (b.namespaces.length !== a.namespaces.length) return b.namespaces.length - a.namespaces.length;
    return a.bareName.localeCompare(b.bareName);
  });
  return overlaps;
}

/** What one vault-passphrase elicitation round produced. Not a boolean,
 *  because a REJECTED entry (the user typed something and it did not verify)
 *  needs different words from an UNAVAILABLE one (declined, empty, or the
 *  request itself failed) -- and only the first of those is worth telling the
 *  caller a retry is still on offer. UNREACHABLE is the masked-entry page's
 *  own failure: the page could not start, no browser could be opened for it,
 *  or it expired with nothing submitted. The user may have said yes to the
 *  prompt and then had nowhere to type, so it gets words of its own too.
 *  UNVERIFIABLE means a passphrase was typed but the vault gave it nothing to
 *  be checked against: the value is NOT kept and the asking is NOT latched, so
 *  a vault created later under a different passphrase can still be unlocked.
 *  resolveServerEnv refuses a missing, unreadable or entry-less vault before
 *  any prompt is raised, so this is reachable only when the vault CHANGED
 *  while the prompt was open -- deleted, made unreadable, or (no check marker)
 *  emptied of its last entry by another process. The page can stay open for
 *  its whole TTL, so that window is real, not theoretical. */
type VaultPromptOutcome =
  | { kind: "unlocked" }
  | { kind: "rejected" }
  | { kind: "unverifiable" }
  | { kind: "unavailable" }
  | { kind: "unreachable"; reason: SecretPageFailure };

/** "its env (A, B)" or "its headers (Authorization)": which map of the
 *  server's entry holds the `${secret:...}` refs a vault refusal is about.
 *  resolveServerEnv names the map in `subject` ("server env" / "remote
 *  server headers"); a remote server's refs live in its headers, and calling
 *  them "env" sent the user to the wrong field of bundles.json. */
function vaultRefsClause(err: VaultPassphraseRequiredError): string {
  const noun = /\bheaders\b/i.test(err.subject) ? "headers" : "env";
  return `its ${noun} (${err.refKeys.join(", ")})`;
}

/** Why the masked-entry page could not take a secret. See
 *  collectSecretOnLoopbackPage. */
type SecretPageFailure = "no-page" | "no-browser" | "expired";

/** What collectSecretOnLoopbackPage came back with. "failed" means the
 *  prompt never got an answer from the user: the client declares no
 *  elicitation mode, the request errored or timed out, or the page closed
 *  under it (shutdown, or its listener failing after listen) -- as opposed to
 *  "declined", which IS the user's answer. "cancelled" is the dialog
 *  dismissed with no choice made (Esc, closing it: the elicitation's
 *  "cancel" action), which the spec keeps apart from an explicit "decline"
 *  -- a reflex, not a decision, so it must not end the asking for the
 *  session the way a decline does. */
type LoopbackEntryResult =
  | { kind: "submitted"; values: Record<string, string> }
  | { kind: "declined" }
  | { kind: "cancelled" }
  | { kind: "unreachable"; reason: SecretPageFailure }
  | { kind: "failed" };

/** The requestState a 2026-07-28 masked-entry prompt round-trips through the
 *  client. Signed by the codec, not encrypted -- the client can read it -- so
 *  it names the prompt by an id of its own and binds it to the call by a
 *  digest; the page's address (its token) is never in it. */
interface SecretAskState {
  pageId: string;
  argsDigest: string;
}

/** A prompt's result as the re-run of its call receives it: what
 *  collectSecretOnLoopbackPage produced for a missing-credential prompt, or
 *  what the vault prompt made of it (verified, rejected, ...). `subject` is
 *  the activation it answers (credentialAskSubject / VAULT_ASK_SUBJECT). */
type SecretAnswer =
  | { subject: string; kind: "credential"; entry: LoopbackEntryResult }
  | { subject: string; kind: "vault"; outcome: VaultPromptOutcome }
  /** Not a secret at all: the user's yes/no to a confirm-tier tool call
   *  (confirmGate). It rides the same carrier because the carrier is the one
   *  way a 2026-07-28 call can ask anything. */
  | { subject: string; kind: "confirm"; action: ElicitAction };

/** One tool a confirm-tier prompt asks about. */
interface ConfirmItem {
  wire: string;
  namespace: string;
  toolName: string;
  why: "destructive" | "confirmTools";
}

/** A tools/call result as the policy gates produce it. */
type GateResult = { content: Array<{ type: string; text: string }>; isError: true };

type ElicitAction = "accept" | "decline" | "cancel";

/** One masked-entry prompt handed to a 2026-07-28 client inside an
 *  input_required result. Lives from the leg that posted it until a retry
 *  consumes it, or SECRET_ASK_TTL_SECONDS. */
interface SecretAsk {
  pageId: string;
  subject: string;
  request: InputRequest;
  /** The client's answer to the prompt, delivered by the retry. */
  decision: Promise<ElicitAction>;
  decide: (action: ElicitAction) => void;
  /** The retry's reporter, set before decide(): the wait on the page then
   *  heartbeats on the request that is open, not on the answered first leg. */
  progress?: ProgressReporter;
  /** The prompt's processed result (credential values stored, the vault
   *  passphrase verified), set by the path that asked. Never rejects. */
  settled?: Promise<SecretAnswer>;
  dropTimer?: ReturnType<typeof setTimeout>;
}

/** One 2026-07-28 tools/call round, as the secret-entry paths see it. The
 *  activation code reaches it through the call's progress reporter, which is
 *  already threaded to every activation the call makes (see inputLegs);
 *  background activations (prewarm, auto-load, exec steps) have none, and
 *  so have no request to carry a prompt. */
interface InputLeg {
  progress: ProgressReporter;
  /** This request's envelope capabilities: the ones its prompt must fit. */
  capabilities: ClientCapabilities | undefined;
  /** What the retry that started this round brought back, if it was one. */
  answer: SecretAnswer | null;
  /** The prompt this round posted. At most one: a later prompt in the same
   *  call waits for the next round (awaitingInputResult). */
  ask: SecretAsk | null;
  /** Set, synchronously, by the path that is about to post `ask`. A call
   *  activates several namespaces at once, and opening a page takes a while:
   *  a second path checking `ask` alone in that window would post a second
   *  prompt, or wait on a vault prompt its own call has yet to hand out. */
  askClaimed: boolean;
  /** Settles when `ask` is posted, so the path that asked can stop waiting
   *  on the prompt and let the call return. */
  posted: Promise<void>;
  markPosted: () => void;
}

/** What one namespace's activation came back with -- activateOne,
 *  runActivateOne, the shared in-flight promise, and the two elicit-and-retry
 *  paths that stand in for runActivateOne's result. One declaration so a new
 *  field reaches every one of them (`capped` once reached three of five).
 *  `isChanged`: a new connection was made (false for already-loaded and for
 *  every refusal). `capped`: the refusal was the concurrent-server cap, which
 *  handleActivate and handleDispatch treat as informational beside a new
 *  connection and as an error without one (explicitLoadIsError). */
type ActivationResult = {
  ok: boolean;
  message: string;
  isChanged: boolean;
  serverId?: string;
  capped?: boolean;
  /** Set when the activation was REFUSED by this broker -- shutting down, the
   *  entry changed under the launch, a spawn gate -- rather than attempted
   *  and failed. Pre-warm reads it: a refusal says nothing about whether the
   *  server can start, so it must not be banked as a pre-warm failure that
   *  every other pane then backs off from. */
  refused?: true;
};

/** What a batch of explicit loads added up to -- see recordExplicitLoad. */
interface ExplicitLoadTally {
  /** Some namespace got a new connection, so the routes must be rebuilt. */
  anyChanged: boolean;
  /** Some refusal was NOT the server cap. */
  anyError: boolean;
  /** Some refusal WAS the server cap. */
  anyCapped: boolean;
  /** sessionActivated grew, which moves the gateway tools/list surface even
   *  when no connection changed. */
  advertisedGrew: boolean;
}

function newExplicitLoadTally(): ExplicitLoadTally {
  return { anyChanged: false, anyError: false, anyCapped: false, advertisedGrew: false };
}

/** isError for an activate/dispatch reply: any refusal that was not the cap,
 *  or cap refusals with no NEW connection beside them (a success that was
 *  already loaded does not count as one). */
function explicitLoadIsError(tally: ExplicitLoadTally): true | undefined {
  return tally.anyError || (tally.anyCapped && !tally.anyChanged) ? true : undefined;
}

export class ConnectServer {
  private server: Server;
  /** The serving entry's handle (serveStdio, or the legacy hatch's plain
   *  transport); null until start() serves. shutdown() closes through it. */
  private stdioHandle: StdioServerHandle | null = null;
  /** Settles when start() has loaded the config, the tool cache and the
   *  routes. start() serves before it loads anything, so server/discover is
   *  answered inside a client's probe bound; every handler that reads that
   *  state awaits this first. Resolved from the outset for a host that never
   *  calls start() (tests, embedders), whose state is whatever it set. */
  private ready: Promise<void> = Promise.resolve();
  /** The era of the newest served instance; undefined until a connection is
   *  served (tests and embedders drive the constructor's instance, which
   *  reads like a 2025 session). See clientSession. */
  private servedEra: ProtocolEra | undefined;
  /** The identity the latest 2026-07-28 request carried in its envelope. */
  private modernClient: { clientInfo?: Implementation; capabilities?: ClientCapabilities } = {};
  /** beginSession's once-per-process latch. */
  private sessionBegun = false;
  private clientBridge: DownstreamClientBridge;
  private connections = new Map<string, UpstreamConnection>();
  private config: ConnectConfig | null = null;
  /** bundles.json warnings from the last load, kept so DISCOVER can show them.
   *  They were logged to stderr and dropped, which is invisible to the only
   *  reader that matters here: stderr is the server's log, not the tool result,
   *  so an LLM asking what is installed saw a config-broken server rendered
   *  exactly like a healthy one. The CLI already surfaces these (list prints
   *  them, doctor exits 2 on them) -- this is the third surface. */
  private configWarnings: string[] = [];
  private configVersion: string | null = null;
  // The bundles.json path the running config was loaded FROM (null for a
  // handed-in config, or when no file existed). applyReloadedBundles reads
  // it to tell "there was never a file" from "the file we loaded is gone":
  // the first is an empty config, the second is a degraded re-read that must
  // keep the running one. bundlesVanishedWarned latches the warning so a
  // file that stays gone logs once, not once per meta-tool boundary.
  private bundlesLoadedFrom: string | null = null;
  private bundlesVanishedWarned = false;
  /** Every path the LAST completed load consulted, and the mtime+size
   *  fingerprint it had at that moment. Together they are the gate on the
   *  lazy re-read at meta-tool boundaries (maybeReloadBundles): when the
   *  fingerprint still matches, nothing changed and the boundary costs one
   *  stat per path instead of a read, a trust probe and a parse.
   *
   *  Empty until start() has run a load, and empty forever if that load's
   *  own loader threw -- both mean "no confirmed watch set", and reload
   *  stays off rather than watching paths nothing verified. That also keeps
   *  the unit tests that construct a ConnectServer without start() on
   *  exactly the behaviour they had before reload existed.
   *
   *  KNOWN WINDOW: the fingerprint is taken AFTER the read, so an edit that
   *  lands between the read and the stat is recorded as already-seen and is
   *  picked up on the following edit instead. Taking it before is not an
   *  option -- consultedPaths is only known once the load has finished --
   *  and the cost is bounded: the miss is milliseconds wide, and the next
   *  write to the same file clears it. */
  private bundlesConsultedPaths: string[] = [];
  private bundlesFingerprint: string | null = null;
  /** A reconcile deferred because a namespace it wanted to tear down had a
   *  tool call in flight. Without it the deferral would be permanent: the
   *  fingerprint is adopted when the re-read happens, so the NEXT boundary
   *  would see an unchanged file and skip the reconcile that never finished,
   *  leaving a connection running on config the user has already replaced. */
  private bundlesReconcilePending = false;
  /** The startup pre-warm while it is still running, else null. find_tool
   *  and exec read only LEARNED tool lists, and on a fresh install the
   *  pre-warm is what learns them -- fire-and-forget from `oninitialized`,
   *  so a first call can land before it: find_tool said "No configured
   *  server has a tool matching" a configured server's tool, and exec said
   *  "Unknown tool". Both now wait for this (bounded, STARTUP_PREWARM_WAIT_MS)
   *  when the answer would otherwise be "nothing". */
  private startupPrewarm: Promise<void> | null = null;
  private toolRoutes = new Map<string, ToolRoute>();
  private resourceRoutes = new Map<string, ResourceRoute>();
  private promptRoutes = new Map<string, PromptRoute>();
  private idleCallCounts = new Map<string, number>();
  // Rolling history of recent tool calls (namespace + timestamp) used to
  // compute the adaptive idle threshold per-namespace. Bounded to
  // HISTORY_LIMIT entries so long sessions don't grow memory unbounded.
  private recentToolCalls: ToolCallRecord[] = [];
  // Track which namespaces have already had their adaptive-patience
  // skip logged this session — we only want the "see the mechanism in
  // action" log once per namespace, not every single idle tick.
  private adaptiveSkipLogged = new Set<string>();
  // Tool lists learned from a live upstream handshake, keyed by namespace.
  // Hydrated from ~/.yaw-mcp/state.json at start() and re-written there
  // whenever a server's tools are learned, so a fresh session already knows
  // what an inactive server offers: getDeferredServers() can surface its
  // tools cold, and prewarmDormantServers() skips re-spawning it. Before
  // this was persisted, every session re-spawned every active server.
  private toolCache = new Map<string, Array<{ name: string; description?: string }>>();
  // When each namespace's toolCache entry was learned. Carried through the
  // persistence round-trip so a hydrated entry keeps its original age and
  // still ages out under the TTL rather than being refreshed for free on
  // every save.
  private toolCacheLearnedAt = new Map<string, number>();
  // Launch-config fingerprint (toolCacheConfigKey) and upstream serverInfo
  // version each toolCache entry was learned under. Persisted beside the
  // list; a fingerprint that no longer matches the configured entry makes
  // the list stale (learnedCacheStaleReason). Absent for entries learned
  // before the fingerprint existed, which stay trusted until the weekly
  // refresh re-learns -- and stamps -- them.
  private toolCacheMeta = new Map<string, { configKey?: string; serverVersion?: string }>();
  // Startup pre-warm failures, this session's and the ones hydrated from
  // state.json (other panes' brokers). A namespace with a failure younger
  // than PREWARM_FAILURE_BACKOFF_MS under its CURRENT config is not
  // pre-warmed again -- one failed spawn per machine per hour instead of
  // one per pane start. Explicit activation is never gated by this.
  private prewarmFailures = new Map<string, PersistedPrewarmFailure>();
  // Per-namespace tool filters set by mcp_connect_activate({ tools: [...] }).
  // When a namespace has an entry, only those BARE tool names surface in
  // tools/list; routing tables stay complete so a direct tools/call or an
  // mcp_connect_exec step can still reach unlisted tools. Cleared on
  // activate-without-tools of the
  // same namespace and on deactivate.
  private toolFilters = new Map<string, Set<string>>();
  // Namespaces the CLIENT explicitly activated this session. In gateway mode
  // (the default) this is the entire surface tools/list advertises beyond the
  // meta-tools. Deliberately NOT the same question as "is it connected":
  // prewarmDormantServers spawns dormant servers on its own, so keying on
  // connectedness would re-advertise the whole catalog and defeat the mode.
  // Session-scoped on purpose -- it is not persisted, so a new session starts
  // at the meta-tools again and the client re-asks for what it needs.
  private sessionActivated = new Set<string>();
  /** Namespaces whose upstream `instructions` have already been rendered to
   *  the client this session. See the collection site in handleActivate for
   *  why the block is shown once rather than on every activate. */
  private readonly instructionsShown = new Set<string>();
  // --- tool-surface pins (tool-pins.ts) ---
  // Where tool-pins.json lives, or null while pinning is not armed. Armed by
  // start() (armToolPins) unless YAW_MCP_TOOL_PINS or
  // YAW_MCP_DISABLE_PERSISTENCE turns it off -- so, like persistenceReady, a
  // unit test that skips start() never touches the developer's real
  // ~/.yaw-mcp/.
  private toolPinsHome: string | null = null;
  // Namespaces whose tool surface differs from its pin, with the diff. Keyed
  // by namespace but carrying the launch-config key it was judged under: an
  // entry whose key no longer matches the configured server describes a
  // different launch and is ignored (toolDriftFor). `persisted` false marks a
  // change this session saw but could not write, which a re-seed from the
  // file must not forget.
  private toolDrift = new Map<string, { configKey: string; diff: ToolSurfaceDiff; persisted: boolean }>();
  // Namespaces whose change has already been spelled out in an activate or
  // dispatch reply this session. Once, for the reason instructionsShown gives:
  // the card in discover keeps saying it; the reply need not repeat it.
  private readonly toolDriftNoted = new Set<string>();
  // bundlesSignature of tool-pins.json as of the last seed, so an accept (or
  // another pane's sighting) is picked up at the next meta-tool boundary
  // without a restart.
  private toolPinsFingerprint = "";
  private profile: Profile | null = null;
  private policyMemo: {
    profile: Profile | null;
    servers: UpstreamServerConfig[];
    count: number;
    value: Profile | null;
  } | null = null;
  // Shadow-driven install-nudge gate. Resolved once at start() from the
  // env override (YAW_MCP_INSTALL_NUDGE=1) OR config (installNudge: true);
  // off by default. When false, discover NEVER runs the shell-history scan
  // and its output is byte-identical to today (the load-bearing privacy
  // property). See install-nudge.ts. Stays false in unit tests that skip
  // start(), so the nudge block is opt-in there too.
  private installNudge = false;
  // home / env used by the install-nudge shell-history scan. Default to the
  // real process values; overridable so tests can point the scan at a
  // synthetic home + stubbed env without touching the developer's real
  // shell history or ~/.yaw-mcp/ state file.
  private nudgeHome: string = homedir();
  private nudgeEnv: NodeJS.ProcessEnv = process.env;
  // The local call ledger (call-ledger.ts): one metadata line per proxied
  // call, policy refusal, load and unload, read back by `yaw-mcp logs` and
  // `yaw-mcp stats`. A no-op under a test harness unless a test injects one.
  // Everything written goes through ledgerEvent below.
  private ledger: CallLedger = defaultCallLedger();
  // One id per broker process, so a reader can tell one client connection's
  // calls from another pane's in the shared file.
  private readonly ledgerSession = randomUUID();
  // Loaded YAW-MCP.md guides (user-global + project-local). Null until
  // start() has run the loader; fail-open if either file is missing,
  // unreadable, or empty.
  private guides: LoadedGuides = { user: null, project: null };
  // Tracks whether the client has actually READ `yaw-mcp://guide` this
  // session. attachGuideNudge (below) uses this to fire a one-shot nudge in the
  // next tool response reminding the client to read the guide — but
  // only if (a) at least one guide is present and (b) the client
  // hasn't read it yet. Cleared on startup; no persistence.
  private guideRead = false;
  // One-shot latch for the guide nudge. Flips true the first time a
  // meta-tool response includes the nudge, so we don't spam the same
  // hint on every subsequent call — the client had its chance.
  private guideNudgeFired = false;
  // Short-term memory of activation failures; used by dispatch to
  // down-rank recently-flaky servers. Cleared on successful activation.
  private activationFailures = new Map<string, ActivationFailure>();
  // Session-scoped credential values the user typed on the masked-entry page
  // when a server's stderr named a missing env var (maybeElicitAndRetry).
  // They fill in keys the server's bundles.json env leaves unset or empty; a
  // non-empty value in the file wins (see effectiveEntry), and a value the
  // child still rejects after the retry is dropped rather than kept to shadow
  // a later fix. Cleared on shutdown — persistence belongs in the Yaw MCP
  // bundles.json, these are a "get me running now" shortcut.
  private elicitedEnv = new Map<string, Record<string, string>>();
  // Stop-asking latch for the VAULT PASSPHRASE elicitation. Not keyed by
  // namespace like elicitedEnv, because the passphrase is not per-server --
  // one vault, one passphrase, and every server with `${secret:...}` refs
  // needs the same one. Set by a VERIFIED passphrase, an explicit decline of
  // a prompt an explicit activation raised, or a page that could not be
  // started or shown. A rejected typo deliberately does NOT set it: the value
  // is verified before it is stored, so a slip costs one retry instead of
  // every vault-backed server for the session. Nor does a dismissed dialog
  // (cancel), or any answer to a prompt pre-warm raised and still owns (see
  // vaultPrewarmDismissed). Spending MAX_VAULT_PASSPHRASE_PROMPTS ends the
  // asking too, but through the count, not this flag -- see vaultAskingEnded
  // -- so an attempt can be refunded once its outcome is known.
  private vaultPassphraseElicited = false;
  // Pre-warm's own stop-asking latch for the vault prompt. Set when a prompt
  // pre-warm raised (on the 2025 protocol, seconds after startup, for a
  // server the user has not asked for) is declined or dismissed while
  // pre-warm still owns the namespace (prewarmOwns): later pre-warm batches
  // stop asking, while an explicit activate still can -- including one that
  // joins a pre-warm attempt, which claims it.
  // Latching the session on that answer locked every vault-backed server
  // until restart over one reflexive Esc.
  private vaultPrewarmDismissed = false;
  // Set alongside the latch when the latch was set by a VERIFIED passphrase
  // (as opposed to a decline or an unreachable page). Lets
  // a later "invalid" refusal be read for what it is -- the vault was
  // re-keyed (rotated or reset by another process) after this session
  // unlocked it -- instead of as a generic activation failure.
  private vaultPassphraseVerified = false;
  // How many times we have ASKED this session, across every namespace.
  // Separate from the latch so a wrong entry stays re-askable while still
  // being bounded -- the pestering maybeElicitAndRetry exists to avoid.
  private vaultPassphrasePrompts = 0;
  // The vault-passphrase elicitation currently in flight, if any. One vault,
  // one passphrase: prewarm activates three namespaces at a time, so without
  // this each locked-vault namespace in a batch opened its own modal for the
  // same question and the batch spent the whole
  // MAX_VAULT_PASSPHRASE_PROMPTS budget in a single round. Followers await
  // this instead of prompting. Cleared when the prompt settles.
  private vaultElicitInflight: Promise<VaultPromptOutcome> | null = null;
  // Masked-entry pages currently listening (see collectSecretOnLoopbackPage).
  // Tracked so shutdown() can close them: a listener keeps the process alive
  // under oam, whose http.Server has no unref().
  private secretEntryPages = new Set<SecretEntryPage>();
  // 2026-07-28 prompts posted in an input_required result and not yet
  // redeemed by a retry, by SecretAsk.pageId.
  private secretAsks = new Map<string, SecretAsk>();
  // The round each 2026-07-28 tools/call's progress reporter belongs to.
  // Keyed by the reporter because it is the one per-call value every
  // activation path is already handed (activateOne, runActivateOne and the
  // elicitation paths all take it); threading a second parameter through
  // each of them and their callers would say the same thing at a dozen call
  // sites. A reporter is made per call and never shared, so the key is exact.
  private inputLegs = new WeakMap<ProgressReporter, InputLeg>();
  // Signs the requestState of a 2026-07-28 prompt. A random key per process
  // is enough: one stdio process serves every round of a flow, and a retry
  // that outlives it has no page to come back to anyway. Bound to the method
  // so a state minted for tools/call is refused anywhere else.
  private readonly requestStateCodec = createRequestStateCodec<SecretAskState>({
    key: randomBytes(32),
    ttlSeconds: SECRET_ASK_TTL_SECONDS,
    bind: (ctx) => ctx.mcpReq.method,
  });
  // The page opener, the browser launcher and the page TTL. Instance fields
  // (not direct calls) purely so tests can substitute a fake page and a fake
  // browser, the same reason activationRetryDelayMs is one; production never
  // changes them.
  private openSecretPage: (opts: SecretEntryPageOptions) => Promise<SecretEntryPage> = openSecretEntryPage;
  private openBrowser: (url: string) => Promise<boolean> = openInSystemBrowser;
  private secretEntryPageTtlMs = SECRET_ENTRY_PAGE_TTL_MS;
  // How many times we have asked for a given NAMESPACE's missing child
  // credentials. Per-namespace (unlike the vault counter) because these are
  // the child's own secrets. Bounds the re-ask that replaced the old
  // "already elicited, never ask again" latch -- see MAX_CREDENTIAL_PROMPTS.
  // An expired page spends its ask like any other; what sets an expiry apart
  // is that it does not latch (below), so the next activate asks again while
  // this count allows.
  private credentialPrompts = new Map<string, number>();
  // Latch: namespaces whose prompt has ended the asking for the session,
  // keyed by the REASON so a follow-up activate can surface the right
  // refusal. The vault uses a single boolean (`vaultPassphraseElicited`)
  // and the same shaped message regardless of why; here, "declined" is a
  // user decision (return the raw spawn error, the user knows what they
  // did), "empty" is the defensive twin of it (a page result with no
  // non-empty value, which the shipped page cannot produce -- see the
  // submitted branch of maybeElicitAndRetry), and "no-page" / "no-browser"
  // are wall-shaped failures a follow-up activate would hit identically,
  // so the user gets the bundles.json hint on every attempt. An expired page
  // never latches: the user may simply have been away. Nor does a dismissed
  // page (cancel), or a decline of a prompt pre-warm raised and still owns
  // (see credentialEntryRefusal).
  //
  // There is no reset for either prompt's latch short of a new ConnectServer.
  // This one is cleared only by shutdown(); the vault's
  // (`vaultPassphraseElicited`) is never cleared at all, and
  // `clearSessionVaultPassphrase` -- called only from shutdown() and tests --
  // clears the vault PASSPHRASE, not a latch. `yaw-mcp secrets reset` runs in
  // its own process and cannot reach this one's state; it tells the user to
  // restart a running server instead. Not worth building a reset until a verb
  // that needs one (e.g. a per-server "forget I asked") actually lands.
  private credentialElicited = new Map<string, "declined" | "empty" | Exclude<SecretPageFailure, "expired">>();
  // In-flight activation promises, keyed by namespace. Dedupes
  // concurrent activation attempts for the same namespace so that two
  // tool calls landing on a disconnected upstream don't each spawn
  // their own child process. Second and subsequent callers await the
  // same promise as the first; the entry is cleared when the promise
  // settles (success or failure).
  private activationInflight = new Map<string, Promise<ActivationResult>>();
  // Namespaces whose latest activation stopped at a vault or credential
  // prompt it had no client request to carry (2026-07-28, no InputLeg:
  // noRequestToAskOn). Read by an explicit activate that joined that
  // activation in flight -- see activateOne -- and cleared whenever a new
  // activation of the namespace starts.
  private askDeferred = new Set<string>();
  // The activation promises prewarmDormantServers started. Every explicit
  // caller that joins one is checked for a deferred ask once it settles (see
  // activateOne), not only the first: claiming the namespace from
  // prewarmNamespaces happens once, but each joiner after it would otherwise
  // get the same prompt-less failure. Weak, so a settled promise needs no
  // cleanup.
  private prewarmActivations = new WeakSet<Promise<ActivationResult>>();
  // Tracks namespaces whose current activationInflight was initiated by
  // prewarmDormantServers. An explicit mcp_connect_activate clears the
  // namespace from this set, which prevents prewarm from disconnecting a
  // connection the user just claimed. Without this, the prewarm race is:
  //   1. prewarm activateOne("foo") -> inflight P1
  //   2. user activateOne("foo") -> joins P1 (same promise)
  //   3. P1 resolves ok=true for both callers
  //   4. prewarm disconnects "foo" — user's next tool call fails
  // With this set: prewarm only disconnects when the namespace was NOT
  // claimed by an explicit activate while P1 was in flight.
  private prewarmNamespaces = new Set<string>();
  // Slot reservations for the concurrent-server cap. A namespace is added
  // here synchronously (before the first `await connectToUpstream`) once it
  // clears the cap check, and removed when its activation settles. Counting
  // these pending reservations alongside connected servers closes a TOCTOU
  // gap: two DISTINCT namespaces activating concurrently would otherwise
  // both pass the cap check against the same connected set and overshoot
  // YAW_MCP_SERVER_CAP. Distinct from activationInflight (which dedupes
  // repeat activations of the SAME namespace) — this bounds the TOTAL count.
  private pendingActivations = new Set<string>();
  // Per-namespace count of tool calls currently awaiting an upstream
  // response. Incremented immediately before routeToolCall and decremented
  // in a finally, so it is accurate across concurrent calls. Read by
  // trackUsageForNamespaces: the idle reaper runs on OTHER calls'
  // completions, so without this a long call to B can be killed mid-flight
  // by a burst of short calls to A (and then booked as B's failure).
  private inflightCalls = new Map<string, number>();
  // Latched by shutdown() before it drains anything. Three gates read it so a
  // connection can't be registered into this.connections after the teardown
  // snapshot and leak a live child process: activateOne refuses BEFORE a
  // spawn; runActivateOne refuses at the top of EVERY attempt (its retry
  // sleep and the elicitation re-entries, which call it directly, are both
  // reachable after the latch without passing activateOne again); and
  // runActivateOne re-checks AFTER `await connectToUpstream` -- shutdown()'s
  // drain is bounded, so a handshake that outlives it resolves into a map
  // shutdown has already cleared, and that gate is the only thing that
  // closes the transport in that case.
  private shuttingDown = false;
  // Usage learning — nudges dispatch toward namespaces that have been
  // genuinely useful. Counts persist across yaw-mcp restarts via state.json
  // (see persistence.ts). YAW_MCP_DISABLE_PERSISTENCE=1 makes it session
  // -scoped only. See learning.ts.
  private readonly learning = new LearningStore();
  // Session-scoped chain detection — watches proxied tool calls across
  // namespaces and surfaces recurring multi-server patterns as suggested
  // "packs". Observation-only; never activates anything. Meta-tool calls
  // are deliberately excluded because they aren't user workflow.
  private readonly packDetector = new PackDetector();
  // Session-scoped re-dispatch tracking — watches for the model abandoning
  // one server and re-routing a similar intent to another, which is
  // evidence the first route was wrong. Feeds a negative learning signal
  // (LearningStore.recordMiss). Not persisted: a re-dispatch window that
  // spans a restart is meaningless. See redispatch.ts.
  private readonly redispatch = new RedispatchTracker();
  // Last dispatch intent per namespace (session-scoped, not persisted). Lets
  // the optional reward grader (reward-grader.ts) judge a tool call against the
  // goal the server was routed for. Bounded by the number of namespaces.
  private readonly lastIntentByNamespace = new Map<string, string>();

  // Short-TTL dedup cache for discover output. Agents often call
  // discover twice in quick succession (e.g. once to list, again after
  // a failed activate) — the second call returns the same text if
  // nothing has changed. See discoverCacheKey for the key's components; the
  // connected set is one, so activate/deactivate naturally invalidates.
  private discoverCache: {
    key: string;
    result: { content: Array<{ type: string; text: string }> };
    expires: number;
  } | null = null;
  private static readonly DISCOVER_CACHE_TTL_MS = 3000;

  // Baseline idle-call threshold lives in resolveIdleThreshold() (module
  // scope, re-read per call) rather than in a static initializer here: a
  // static latches the env at import, which is exactly the pattern
  // resolveIdleThreshold's own comment above calls out as the one to avoid.

  // Concurrent-load ceiling. See server-cap.ts — checked in
  // runActivateOne before a new upstream is spawned so we refuse at
  // the door instead of over-inflating the LLM's context. Instance
  // field (not static) so tests can override per-instance without
  // poisoning other instances or re-importing the module.
  private serverCap = resolveServerCap();
  // Off by default (0). When ops arm it, it gates activation on the ESTIMATED
  // token cost of the loaded tool surface rather than the server count -- the
  // dimension the count cap has always claimed to bound. Read once at
  // construction, like serverCap, so a mid-session env change can't move the
  // ceiling under a decision already in flight.
  private toolTokenCap = resolveToolTokenCap();

  // Delay before runActivateOne's single retry. One fixed step, not
  // exponential backoff. An instance field (not a literal at the call site)
  // purely so a test exercising the second attempt can set it to 0 rather
  // than spending a real second of wall time per case; production never
  // changes it.
  private activationRetryDelayMs = 1000;

  // Cross-session persistence state (learning + pack history).
  // `persistenceReady` gates the save path so unit tests — which
  // never call start() — don't write to ~/.yaw-mcp/state.json. The
  // debounced timer collapses bursts of record*/recordCall into a
  // single write; flushed synchronously on shutdown.
  private persistenceReady = false;
  private stateSaveTimer: ReturnType<typeof setTimeout> | null = null;
  // Retry delay while state.json keeps failing its re-read (see
  // flushStateSave); 0 when the last save did not hit that, so the plain
  // debounce applies.
  private stateSaveBackoffMs = 0;
  // Merging saver: every flush takes the cross-process state.json lock,
  // re-reads the file and lands only this process's delta, so concurrent
  // yaw-mcp panes stop overwriting each other (see persistence.ts StateSync).
  // Its baseline is set in start() once the stores are hydrated.
  private readonly stateSync = new StateSync({
    exportCurrent: () => ({
      learning: this.learning.exportSnapshot(),
      packHistory: this.packDetector.exportSnapshot(),
      toolCache: this.exportToolCache(),
      prewarmFailures: this.exportPrewarmFailures(),
    }),
    applyMerged: (merged) => this.applyMergedState(merged),
  });
  private static readonly STATE_SAVE_DEBOUNCE_MS = 1000;
  private static readonly STATE_SAVE_BACKOFF_MAX_MS = 60_000;

  // How long shutdown() will wait for in-flight activations before it
  // stops caring and tears down anyway. Sized against runShutdown's 10s
  // SHUTDOWN_FORCE_EXIT_MS timer (shutdown-triggers.ts) — see the drain
  // comment in shutdown() for the arithmetic.
  private static readonly SHUTDOWN_DRAIN_MS = 2000;

  // How long shutdown() waits for the call ledger's queued lines.
  private static readonly LEDGER_FLUSH_MS = 500;

  constructor() {
    // The instance a test or embedded host reaches before start() serves a
    // connection; serving replaces it with the instance it pins.
    this.server = this.buildServer();
    // yaw-mcp itself does not handle elicitation or sampling requests; it
    // originates them. The capability declaration for originated features
    // is implicit -- the client advertises whether IT supports receiving
    // them, which we check via pushCapabilities() before prompting.
    //
    // Upstream-originated requests are a different story: this bridge is
    // handed to every connectToUpstream call so proxied servers keep
    // elicitation, sampling, and roots when the downstream client declared
    // them. upstream.ts mirrors the declared set onto each upstream Client
    // and forwards those requests through these methods; capabilities are
    // read lazily because upstream connects happen after the downstream
    // initialize. On 2026-07-28 the mirrored set is empty (pushCapabilities):
    // nothing could forward those requests, so upstreams are told the client
    // cannot answer them and degrade on their own.
    this.clientBridge = {
      getClientCapabilities: () => this.pushCapabilities(),
      elicitInput: (params, options) => this.server.elicitInput(withoutSchemaIds(params), options),
      // The bridge is typed with the v1 client's shapes (upstream.ts stays on
      // the v1 SDK); v2 narrows `metadata` from `object` to a JSON object.
      // Sidecar params are JSON off the wire, so the narrowing holds.
      createMessage: (params, options) =>
        this.server.createMessage(params as Parameters<Server["createMessage"]>[0], options),
      listRoots: (params, options) => this.server.listRoots(params, options),
    };
  }

  /** One protocol face over this ConnectServer's state. serveStdio calls it
   *  up to twice per connection -- a server/discover probe instance, then a
   *  legacy one when the client falls back to initialize -- so it does no I/O
   *  and keeps no state of its own: everything a session accumulates lives on
   *  ConnectServer, and the handlers reach it through `this`. The newest
   *  instance is the live one (serveStdio discards the probe before it builds
   *  the legacy instance), which is what clientBridge and the push paths read.
   *
   *  `era` is undefined for the constructor's unserved instance. A legacy
   *  instance starts the session's background work once the client's
   *  initialize handshake completes; see beginSession for why it waits. */
  private buildServer(era?: ProtocolEra, supportedProtocolVersions?: string[]): Server {
    const s = new Server(
      { name: "yaw-mcp", version: typeof __VERSION__ !== "undefined" ? __VERSION__ : "dev" },
      {
        capabilities: {
          tools: { listChanged: true },
          resources: { listChanged: true },
          prompts: { listChanged: true },
        },
        // Sent in the server/discover result (2026-07-28) or the initialize
        // result (2025-era), and injected by Claude Code into the system
        // prompt as a "# MCP Server Instructions" block. This is where the
        // routing prose the meta-tool descriptions used to repeat now lives
        // -- a description is paid on every tools/list, this is paid once per
        // connection. See SERVER_INSTRUCTIONS.
        instructions: SERVER_INSTRUCTIONS,
        cacheHints: CACHE_HINTS,
        // Verifies an echoed requestState before the handler runs; a forged,
        // expired or foreign one is answered -32602 by the SDK. Only the
        // 2026-07-28 tools/call path mints one (callToolCarryingInput).
        requestState: { verify: (state, ctx) => this.requestStateCodec.verify(state, ctx) },
        ...(supportedProtocolVersions ? { supportedProtocolVersions } : {}),
      },
    );
    this.installHandlers(s, era);
    if (era === "legacy") s.oninitialized = () => this.beginSession();
    this.server = s;
    if (era !== undefined) this.servedEra = era;
    return s;
  }

  /** Record one event in the local call ledger, stamped with this session's
   *  id and the client's name. Names, an outcome, a duration and a size only:
   *  no caller passes an argument value, a result body or an error message,
   *  and the event shape has no field for one. Wrapped whole, on top of the
   *  ledger's own never-throws contract, because this sits on the tool-call
   *  path and an injected ledger is not bound by that contract. */
  private ledgerEvent(event: Omit<CallLedgerInput, "session" | "client">): void {
    try {
      this.ledger.record({
        ...event,
        session: this.ledgerSession,
        client: this.clientSession().clientInfo?.name ?? null,
      });
    } catch {
      // The ledger must never fail or slow a call.
    }
  }

  /** Ledger a refusal by the spawn gate, naming WHICH gate (disabled /
   *  profile / compliance / policy-invalid). Called only on the refusal path,
   *  so re-deriving the verdict costs nothing on a call that goes through. */
  private ledgerSpawnRefusal(server: UpstreamServerConfig, via: LedgerVia, tool: string | null = null): void {
    try {
      const verdict = spawnGateVerdict(server, this.profile, resolveMinCompliance(), this.config?.servers ?? [server]);
      this.ledgerEvent({
        kind: "refusal",
        ns: server.namespace,
        tool,
        via,
        outcome: "refused",
        reason: verdict?.kind ?? "server-policy",
      });
    } catch {
      // As ledgerEvent.
    }
  }

  /** Ledger a refused call on a blocked tool, by its wire name. */
  private ledgerBlockedTool(wireName: string, via: LedgerVia): void {
    const route = this.toolRoutes.get(wireName);
    this.ledgerEvent({
      kind: "refusal",
      ns: route?.namespace ?? null,
      tool: route?.originalName ?? wireName,
      via,
      outcome: "refused",
      reason: "blocked-tool",
    });
  }

  /** The ledger's short reason for a tool-policy refusal, by the tier that
   *  issued it: the deny-list keeps its established `blocked-tool`, and the
   *  allow-list / read-only tiers name themselves. A "pending" verdict (a
   *  dormant read-only server whose annotations are unknown) is refused at the
   *  call path's second gate, so it names itself too. */
  private ledgerRefusalReason(verdict: ToolVerdict): string {
    switch (verdict.kind) {
      case "blocked":
        return "blocked-tool";
      case "not-allowed":
        return "not-allowed";
      case "read-only":
        return "read-only";
      default:
        return "pending";
    }
  }

  /** Ledger a tool the tool policy refused outright, by its wire name, naming
   *  the tier. One record per refusal: the call path's two gates never both
   *  fire for one call (the first returns for any verdict it can decide). */
  private ledgerToolRefusal(wireName: string, via: LedgerVia, verdict: ToolVerdict): void {
    const route = this.toolRoutes.get(wireName);
    this.ledgerEvent({
      kind: "refusal",
      ns: route?.namespace ?? null,
      tool: route?.originalName ?? wireName,
      via,
      outcome: "refused",
      reason: this.ledgerRefusalReason(verdict),
    });
  }

  /** The downstream client as every identity reader sees it: exposure, the
   *  no-relist hint, the push gates, sampling, upstream capability mirroring.
   *
   *  2025 protocol: the SDK's copy of the initialize request, which is fixed
   *  for the connection once the handshake is done (read through the
   *  accessors rather than copied in oninitialized, so the values are the
   *  SDK's own normalization of the declared capabilities).
   *
   *  2026-07-28: the latest request's envelope. Never the accessors there --
   *  on stdio the SDK does not backfill them in this era (measured null with
   *  2.3.1: only its HTTP entry seeds them from the envelope), so a reader
   *  that used them would treat Claude Code as an anonymous client. */
  private clientSession(): ClientSession {
    if (this.servedEra === "modern") {
      return { era: "modern", ...this.modernClient, canPush: false };
    }
    return {
      era: "legacy",
      clientInfo: this.server.getClientVersion(),
      capabilities: this.server.getClientCapabilities(),
      canPush: true,
    };
  }

  /** What the sampling helpers (sampling-rank.ts, reward-grader.ts) need of
   *  the client: the era (sampling runs on the 2025 protocol only), its
   *  push-usable capabilities, and the live instance to ask. */
  private samplingPeer(): SamplingPeer {
    return {
      era: this.clientSession().era,
      getClientCapabilities: () => this.pushCapabilities(),
      createMessage: (params, options) => this.server.createMessage(params, options),
    };
  }

  /** The client's capabilities as far as a push may rely on them: undefined
   *  when the session cannot carry a server-to-client request at all, so a
   *  `caps?.elicitation` / `caps?.sampling` gate takes its "not supported"
   *  branch on 2026-07-28. */
  private pushCapabilities(): ClientCapabilities | undefined {
    const session = this.clientSession();
    return session.canPush ? session.capabilities : undefined;
  }

  /** The 2026-07-28 round an activation is running for, found through the
   *  reporter its call was handed (see inputLegs). Undefined on the 2025
   *  protocol, which asks by push, and for a background activation. */
  private inputLegFor(progress: ProgressReporter | undefined): InputLeg | undefined {
    return progress ? this.inputLegs.get(progress) : undefined;
  }

  /** The elicitation modes a masked-entry prompt may use: the initialize
   *  declaration on the 2025 protocol, the carrying request's envelope on
   *  2026-07-28 (the SDK checks an input request against that envelope and
   *  refuses one it does not cover). */
  private elicitationCapability(leg: InputLeg | undefined): ClientCapabilities["elicitation"] {
    return leg ? leg.capabilities?.elicitation : this.pushCapabilities()?.elicitation;
  }

  /** True when pre-warm started this activation and still owns it: no
   *  explicit activate has claimed the namespace since (activateOne drops a
   *  claimed one from prewarmNamespaces). `fromPrewarm` alone says how the
   *  attempt started, not who is waiting on it now. */
  private prewarmOwns(namespace: string, fromPrewarm: boolean): boolean {
    return fromPrewarm && this.prewarmNamespaces.has(namespace);
  }

  /** True when this activation cannot ask because the session is on
   *  2026-07-28 and nothing carries a prompt for it -- prewarm, auto-load, an
   *  exec step. Logged as a credential the next explicit activate will ask
   *  for, rather than as a client that cannot be asked at all. */
  private noRequestToAskOn(leg: InputLeg | undefined): boolean {
    return leg === undefined && this.clientSession().era === "modern";
  }

  /** Post a masked-entry prompt on `leg`: the call returns it as an
   *  input_required result once its activations have unwound. */
  private postSecretAsk(leg: InputLeg, subject: string, request: InputRequest): SecretAsk {
    let decide: (action: ElicitAction) => void = () => {};
    const decision = new Promise<ElicitAction>((resolve) => {
      decide = resolve;
    });
    const ask: SecretAsk = { pageId: randomUUID(), subject, request, decision, decide };
    // Dropped one TTL after it was POSTED, and not re-armed afterwards. A
    // retry carrying the first state past that point is refused by the codec
    // before it reaches the handler. But a retry that brought no answer was
    // handed a re-minted state with a fresh expiry (callToolCarryingInput),
    // so a later retry on that state can still arrive after this drop; it
    // finds no record and is told the prompt is no longer open. unref: a
    // pending drop must not keep the process up.
    ask.dropTimer = setTimeout(() => this.dropSecretAsk(ask), SECRET_ASK_TTL_SECONDS * 1000);
    ask.dropTimer.unref?.();
    this.secretAsks.set(ask.pageId, ask);
    leg.ask = ask;
    leg.markPosted();
    return ask;
  }

  private dropSecretAsk(ask: SecretAsk): void {
    if (ask.dropTimer) clearTimeout(ask.dropTimer);
    this.secretAsks.delete(ask.pageId);
  }

  /** The stand-in result of an activation whose prompt waits for the next
   *  round: this call already posted one (a round carries one), or the vault
   *  prompt it would join is this call's own. The call answers input_required,
   *  so its own client never reads this; a call that joined the activation
   *  from another request does. */
  private awaitingInputResult(namespace: string): ActivationResult {
    return {
      ok: false,
      isChanged: false,
      message: `"${namespace}" is waiting on a secret-entry prompt that is still open. Activate it again once that prompt is answered.`,
    };
  }

  /** tools/call on a 2026-07-28 connection. There is no server-to-client
   *  request there, so a masked-entry prompt is returned as an input_required
   *  result instead of pushed, in the SDK's re-run model (nothing is parked
   *  between rounds):
   *
   *  First round: the call runs as usual. A secret-entry path that would have
   *  pushed opens its page, posts the prompt on this round and returns early;
   *  the call then answers with the prompt and a signed requestState naming it
   *  (SecretAskState). Spawn attempts made before the prompt run again on the
   *  retry. What the handlers book about the call itself -- the guide nudge
   *  and observation tick (handleToolCall), dispatch's foundry trace,
   *  re-dispatch record and runner-up fallback (handleDispatch) -- is skipped
   *  on a round that posted a prompt and booked by the round that completes.
   *
   *  Retry: the codec has verified the state before this runs; the digest
   *  binds it to this call's name and arguments. The client's answer goes to
   *  the prompt, which waits out the page with its heartbeat on THIS request,
   *  and the call re-runs with the result -- the credential is in place by
   *  then, so the activation simply succeeds, and the refusals (declined,
   *  expired, rejected) come from the same code that words them on the 2025
   *  protocol. A retry that brings no answer for the prompt is asked again;
   *  the spec says re-request rather than error. */
  private async callToolCarryingInput(
    s: Server,
    name: string,
    args: Record<string, unknown>,
    ctx: ServerContext,
  ): Promise<CallToolResult | InputRequiredResult> {
    const argsDigest = createHash("sha256").update(canonicalJson({ name, args })).digest("base64url");
    const progress = createProgressReporter(ctx);
    let answer: SecretAnswer | null = null;
    const state = ctx.mcpReq.requestState<SecretAskState>();
    if (state !== undefined) {
      if (state.argsDigest !== argsDigest) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "requestState was issued for a different tool call");
      }
      const ask = this.secretAsks.get(state.pageId);
      if (!ask) {
        return {
          content: [
            {
              type: "text",
              // Two ways to get here, and the caller cannot tell them apart:
              // an earlier retry consumed the ask (below), or its drop timer
              // fired. The second is reachable with a state the codec still
              // accepts -- see postSecretAsk.
              // "prompt", not "secret-entry prompt": a confirm-tier question
              // (confirmGate) rides the same carrier.
              text: "That prompt is no longer open: a retry already answered it, or it expired. Call the tool again.",
            },
          ],
          isError: true,
        };
      }
      const response = inputResponse(ctx.mcpReq.inputResponses, SECRET_ASK_KEY);
      if (response.kind !== "elicit") {
        return inputRequired({
          inputRequests: { [SECRET_ASK_KEY]: ask.request },
          requestState: await this.requestStateCodec.mint(state, ctx),
        });
      }
      // Consumed here, so a replay of the same state cannot answer twice.
      this.dropSecretAsk(ask);
      ask.progress = progress;
      ask.decide(response.action);
      answer = (await ask.settled) ?? null;
    }

    let markPosted: () => void = () => {};
    const posted = new Promise<void>((resolve) => {
      markPosted = resolve;
    });
    const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
    const leg: InputLeg = {
      progress,
      capabilities: envelope[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined,
      answer,
      ask: null,
      askClaimed: false,
      posted,
      markPosted,
    };
    this.inputLegs.set(progress, leg);
    const result = await this.handleToolCall(name, args, ctx, { inputLeg: leg });
    if (leg.ask) {
      return inputRequired({
        inputRequests: { [SECRET_ASK_KEY]: leg.ask.request },
        requestState: await this.requestStateCodec.mint({ pageId: leg.ask.pageId, argsDigest }, ctx),
      });
    }
    return s.projectCallToolResult(result as CallToolResult, this.advertisedOutputSchema(name));
  }

  /** Runs ahead of every handler a 2026-07-28 instance serves. Each request
   *  there is self-describing, so the identity is refreshed from its envelope
   *  every time. Any request that reaches a handler also starts the session:
   *  server/discover is answered inside the SDK and never gets here, so a
   *  probe the client then abandons for initialize starts nothing. */
  private observeRequest(era: ProtocolEra | undefined, ctx: ServerContext): void {
    if (era !== "modern") return;
    const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
    this.modernClient = {
      clientInfo: envelope[CLIENT_INFO_META_KEY] as Implementation | undefined,
      capabilities: envelope[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined,
    };
    this.beginSession();
  }

  // Builtin resources served directly by yaw-mcp (not proxied from an
  // upstream). Today: just `yaw-mcp://guide`. Rebuilt each request so the
  // list reflects the latest loaded guides — start() populates
  // `this.guides` once, but tests and future hot-reload code paths may
  // mutate it, and the cost of rebuilding is negligible.
  private getBuiltinResources(): BuiltinResource[] {
    const body = renderGuide(this.guides, this.getProfiledActiveServers());
    if (!body) return [];
    return [
      {
        uri: "yaw-mcp://guide",
        name: "yaw-mcp guide",
        description:
          "Project + user guidance from YAW-MCP.md. Read this to learn how THIS user/project routes MCP work (which servers to prefer, where credentials live, gotchas).",
        mimeType: "text/markdown",
        read: () => {
          // Flip the session flag — attachGuideNudge's one-shot nudge keys
          // off this so we only remind the client to read the guide if
          // they haven't yet. Re-render at read time so the auto
          // "Active servers" section reflects the current connection
          // set, not the one at list time.
          this.guideRead = true;
          const text = renderGuide(this.guides, this.getProfiledActiveServers()) ?? "";
          return { contents: [{ uri: "yaw-mcp://guide", text, mimeType: "text/markdown" }] };
        },
      },
    ];
  }

  private getBuiltinResourceMap(): Map<string, BuiltinResource> {
    const map = new Map<string, BuiltinResource>();
    for (const b of this.getBuiltinResources()) map.set(b.uri, b);
    return map;
  }

  /** The exposure THIS session's lists are served at: the env when set,
   *  else the default for the connected client (lite for typed-cli, gateway
   *  otherwise -- see resolveToolExposure). The one place the client's
   *  identity is read, so the three list handlers and discover's "in
   *  context" summary cannot disagree about which surface they describe.
   *  The clientInfo comes from clientSession and is undefined before the
   *  client has identified itself. */
  private currentExposure(): ToolExposure {
    return resolveToolExposure(this.clientSession().clientInfo);
  }

  /** The routes every instance serves. Each handler first waits for start()
   *  to finish loading config: server/discover and initialize are answered by
   *  the SDK from static data the moment the connection opens, but everything
   *  below reads the config, the tool cache and the routes. Results are typed
   *  loosely where they carry proxied upstream data (the v1 client's types);
   *  the casts mark that boundary. Every route goes through `handle`, so a
   *  2026-07-28 request's identity is read before its handler runs. */
  private installHandlers(s: Server, era: ProtocolEra | undefined): void {
    const handle = <M extends RequestMethod>(
      method: M,
      fn: (request: RequestTypeMap[M], ctx: ServerContext) => Promise<HandlerResultTypeMap[M]>,
    ): void => {
      s.setRequestHandler(method, (request, ctx) => {
        this.observeRequest(era, ctx);
        return fn(request, ctx);
      });
    };

    handle("tools/list", async () => {
      await this.ready;
      const exposure = this.currentExposure();
      const tools = buildToolList(
        this.connections,
        this.getDeferredServers(),
        this.toolFilters,
        exposure,
        this.sessionActivated,
        // Hidden here, refused at the gate, but still ROUTED: dropping the
        // route instead would make a call by name return `Unknown tool`,
        // which reads as a typo and sends the model hunting for a name that
        // is right there.
        // A confirm-tier tool stays listed: it is callable, after a question.
        (wireName) => this.toolHidden(wireName) || this.toolRouteRefusal(wireName) !== null,
      );
      // The installed servers ride on dispatch's description (find_tool's
      // under lite), not in SERVER_INSTRUCTIONS: initialize is answered
      // before config loads, this handler runs after. See installed-summary.ts.
      const installed = formatInstalledServers(this.getProfiledActiveServers());
      return { tools: withInstalledServers(tools, installed, exposure) as ListToolsResult["tools"] };
    });

    handle("tools/call", async (request, ctx) => {
      await this.ready;
      const { name, arguments: args } = request.params;
      if (era === "modern") return this.callToolCarryingInput(s, name, args ?? {}, ctx);
      const result = await this.handleToolCall(name, args ?? {}, ctx);
      // A low-level handler owns the projection McpServer would apply: the
      // SEP-2106 TextContent append, and on the 2025 era the `{result: ...}`
      // wrap of a non-object structuredContent. Only proxied results can carry
      // structuredContent; for the rest it is the identity.
      return s.projectCallToolResult(result as CallToolResult, this.advertisedOutputSchema(name));
    });

    handle("resources/list", async () => {
      await this.ready;
      return {
        resources: buildResourceList(
          this.allowedConnections(),
          this.getBuiltinResources(),
          this.currentExposure(),
          this.sessionActivated,
        ) as ListResourcesResult["resources"],
      };
    });

    // Registered so a client probing resources/templates/list gets a valid
    // empty result instead of -32601 — the constructor declares the
    // resources capability, which implies this method, and the SDK ships no
    // default handler for it. yaw-mcp does not proxy upstream resource
    // TEMPLATES yet: buildResourceRoutes only ever sees concrete
    // conn.resources, so routeResourceRead could not resolve a templated
    // URI anyway. If template proxying lands, this handler is where the
    // aggregated upstream templates get returned.
    handle("resources/templates/list", async () => ({
      resourceTemplates: [],
    }));

    // resources/read and prompts/get forward the client's abort signal
    // (`ctx.mcpReq.signal`, the one tools/call forwards) as proxy.ts's
    // RouteReadOptions, so a client cancel reaches the upstream instead of
    // leaving the proxied request to run out its timeout.
    handle("resources/read", async (request, ctx) => {
      await this.ready;
      // A builtin is yaw-mcp's own and shadows any upstream uri, so only a read
      // that would reach an upstream is subject to the server policy.
      const resourceNamespace = this.getBuiltinResourceMap().has(request.params.uri)
        ? undefined
        : this.resourceRoutes.get(request.params.uri)?.namespace;
      const resourceRefusal = resourceNamespace ? this.serverPolicyRefusal(resourceNamespace) : null;
      // The refusal is an ERROR, not a resource whose body happens to read like
      // one (#230): a success-shaped result would land in the client as
      // indistinguishable-from-real upstream content. tools/call marks the same
      // refusal isError; these throw the MCP error the JSON-RPC error response
      // carries (the SDK sends a thrown handler error's `code`/`message`
      // verbatim). InvalidRequest, not InvalidParams: the params are valid --
      // the broker refuses to route the request at all.
      if (resourceRefusal) {
        this.ledgerEvent({
          kind: "refusal",
          ns: resourceNamespace ?? null,
          tool: null,
          via: "resource",
          outcome: "refused",
          reason: "server-policy",
        });
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, resourceRefusal);
      }
      return (await routeResourceRead(
        request.params.uri,
        this.resourceRoutes,
        this.connections,
        this.getBuiltinResourceMap(),
        { signal: ctx?.mcpReq?.signal },
      )) as ReadResourceResult;
    });

    handle("prompts/list", async () => {
      await this.ready;
      return {
        prompts: buildPromptList(
          this.allowedConnections(),
          this.currentExposure(),
          this.sessionActivated,
        ) as ListPromptsResult["prompts"],
      };
    });

    handle("prompts/get", async (request, ctx) => {
      await this.ready;
      const promptNamespace = this.promptRoutes.get(request.params.name)?.namespace;
      const promptRefusal = promptNamespace ? this.serverPolicyRefusal(promptNamespace) : null;
      // Error, not a user-role message the client would read as conversation
      // content (#230) -- same reasoning as resources/read above.
      if (promptRefusal) {
        this.ledgerEvent({
          kind: "refusal",
          ns: promptNamespace ?? null,
          tool: null,
          via: "prompt",
          outcome: "refused",
          reason: "server-policy",
        });
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, promptRefusal);
      }
      return (await routePromptGet(
        request.params.name,
        request.params.arguments as Record<string, string> | undefined,
        this.promptRoutes,
        this.connections,
        { signal: ctx?.mcpReq?.signal },
      )) as GetPromptResult;
    });
  }

  /** The outputSchema tools/list advertised for `name`, which
   *  projectCallToolResult needs to decide the 2025-era wrap. Read after the
   *  call, so a deferred server the call just activated is found too. */
  private advertisedOutputSchema(name: string): Record<string, unknown> | undefined {
    // The caller's name may be an input alias handleToolCall resolved (#232).
    const resolved = this.resolveToolName(name);
    if (resolved.kind !== "route") return undefined;
    const wireName = resolved.wire;
    const route = this.toolRoutes.get(wireName);
    if (!route) return undefined;
    return this.connections.get(route.namespace)?.tools.find((t) => t.namespacedName === wireName)?.outputSchema;
  }

  private readonly onUpstreamDisconnect = (ns: string) => {
    log("warn", "Upstream disconnected, will auto-reconnect on next use", { namespace: ns });
  };

  private readonly onUpstreamListChanged = (ns: string) => {
    log("info", "Upstream list changed, rebuilding routes", { namespace: ns });
    // Re-learn the tool list from the refreshed connection, through the same
    // learnToolsFrom runActivateOne uses on a fresh activation. upstream.ts has already
    // re-listed the tools onto the connection by the time this fires, and
    // this.toolCache is what every COLD reader uses: the deferred routes
    // rebuilt after an idle eviction, discover's `known tools:` line, the
    // BM25 corpus, and the next state.json save. Without this the routing
    // table follows the change while all four keep serving the pre-change
    // list until the namespace is activated again.
    const conn = this.connections.get(ns);
    if (conn?.status === "connected") {
      this.learnToolsFrom(ns, conn);
      // A list that moved MID-SESSION is compared against the pin too -- it is
      // the same change a restart would have surfaced, minus the restart.
      // Not awaited (this is a notification callback) and it never rejects.
      void this.checkToolPins(ns, conn.toolSurface);
    }
    this.refreshRoutesAndNotify().catch((err: Error) => {
      // Logged rather than silenced — a failure here means the client
      // won't know tools/resources/prompts just changed, which cascades
      // into confusing "unknown tool" errors on the next call. Worth
      // surfacing so the failure isn't invisible.
      log("warn", "Failed to notify client of upstream list change", {
        namespace: ns,
        error: err?.message ?? String(err),
      });
    });
  };

  /** The active servers the startup pre-warm still has to SPAWN to learn:
   *  no trusted tool list yet (prewarmMustLearn). A learned-but-aged list is
   *  deliberately not in here: the cache it came from is served straight away
   *  and revalidated in the background (prewarmDormantServers), so a caller
   *  waiting on the sweep must not wait for that refresh before answering
   *  from a list it already has. Nor is a server the sweep is backing off
   *  from after a recent failure (prewarmBackoffFor): it will not be spawned,
   *  so a waiter must not wait on it. Read NOW rather than at the sweep's
   *  snapshot, so a server the sweep has already finished drops out as soon
   *  as its list lands. */
  private serversPrewarmIsLearning(): UpstreamServerConfig[] {
    return this.getProfiledActiveServers().filter(
      (s) => this.spawnGatePasses(s) && this.prewarmMustLearn(s) && !this.prewarmBackoffFor(s),
    );
  }

  /** Would the spawn gate let this server be launched right now? The verdict
   *  alone, for the pre-warm sweep: a server it refuses (the compliance floor)
   *  is never spawned by pre-warm, so it must not be counted as learning. */
  private spawnGatePasses(server: UpstreamServerConfig): boolean {
    return spawnGateVerdict(server, this.profile, resolveMinCompliance(), this.config?.servers ?? [server]) === null;
  }

  /** Must pre-warm learn this server before its tools can be trusted -- no
   *  list at all, or a list learned under a launch config that no longer
   *  matches (a pinned version, an image tag, a flag or an env key moved, so
   *  the cached list describes a different server)? A list that is merely
   *  past its refresh window is NOT this: it keeps being served while a
   *  background revalidation refreshes it (prewarmDormantServers). */
  private prewarmMustLearn(server: UpstreamServerConfig): boolean {
    return !this.hasKnownTools(server) || this.learnedCacheStaleReason(server) === "config-changed";
  }

  /** The recorded pre-warm failure that still suppresses pre-warm of this
   *  server, or null. Only a failure under the SAME launch config counts: an
   *  edited entry retries at once. */
  private prewarmBackoffFor(server: UpstreamServerConfig): PersistedPrewarmFailure | null {
    const failure = this.prewarmFailures.get(server.namespace);
    if (failure === undefined) return null;
    if (Date.now() - failure.failedAt > PREWARM_FAILURE_BACKOFF_MS) return null;
    if (failure.configKey !== this.configKeyForNamespace(server.namespace)) return null;
    return failure;
  }

  /** toolCacheConfigKey of the CONFIGURED entry for a namespace -- the raw
   *  bundles.json entry, not a connection's launch config, which carries
   *  session-only elicited env (see effectiveEntry). Undefined when the
   *  namespace is not configured. */
  private configKeyForNamespace(namespace: string): string | undefined {
    const entry = (this.config?.servers ?? []).find((s) => s.namespace === namespace);
    return entry === undefined ? undefined : toolCacheConfigKey(entry);
  }

  // --- tool-surface pins ------------------------------------------------------
  //
  // WARN MODE. Everything below only ever REPORTS that a server's tool surface
  // differs from the one pinned the first time it was seen: a marker on its
  // discover card, one note in the reply that loads it. Nothing is blocked,
  // quarantined or withheld, and no pin moves here -- `yaw-mcp trust tools
  // --accept` is the only writer of `pinned`. The delivery is tool-result text
  // only (no notification, no elicitation), so both protocol eras see the same
  // thing.

  /** Arm pinning for this session and seed the pending changes already on
   *  disk (another pane, or an earlier session, saw them). Called once from
   *  start(), after the config is in place. */
  private async armToolPins(): Promise<void> {
    if (!isToolPinningEnabled()) {
      log("info", "Tool-surface pinning disabled via YAW_MCP_TOOL_PINS");
      return;
    }
    // Nothing may be written under DISABLE_PERSISTENCE, and a pin that cannot
    // be recorded has nothing to be compared against next session.
    if (isPersistenceDisabled()) return;
    this.toolPinsHome = homedir();
    await this.seedToolDrift(false);
  }

  /** Rebuild toolDrift from tool-pins.json for the configured servers. Never
   *  throws (readToolPins does not). */
  private async seedToolDrift(quiet: boolean): Promise<void> {
    const home = this.toolPinsHome;
    if (home === null) return;
    const path = toolPinsPath(home);
    // Fingerprint BEFORE the read: a write landing between the two is then
    // seen as a move at the next boundary instead of being adopted unread.
    this.toolPinsFingerprint = bundlesSignature([path]);
    const store = await readToolPins(home, { quiet });
    const next = new Map<string, { configKey: string; diff: ToolSurfaceDiff; persisted: boolean }>();
    for (const server of this.config?.servers ?? []) {
      const configKey = toolPinConfigKey(server);
      const diff = pendingToolDrift(store, server.namespace, configKey);
      if (diff) next.set(server.namespace, { configKey, diff, persisted: true });
    }
    for (const [ns, drift] of this.toolDrift) {
      if (!drift.persisted && !next.has(ns)) next.set(ns, drift);
    }
    // A namespace that stopped being pending (accepted, or the server went
    // back to its pin) may change again later; that later change is new, and
    // is noted again.
    for (const ns of this.toolDrift.keys()) {
      if (!next.has(ns)) this.toolDriftNoted.delete(ns);
    }
    this.toolDrift = next;
    // discover renders the marker and the memo key does not cover it.
    this.invalidateDiscoverCache();
  }

  /** Re-seed when tool-pins.json moved since the last look -- one stat on the
   *  common path. This is what makes `yaw-mcp trust tools --accept`, run in
   *  another terminal, clear the marker in a session that is already up. */
  private async maybeReseedToolDrift(): Promise<void> {
    if (this.toolPinsHome === null) return;
    if (bundlesSignature([toolPinsPath(this.toolPinsHome)]) === this.toolPinsFingerprint) return;
    await this.seedToolDrift(true);
  }

  /** The pending tool-surface change for a namespace under its CURRENT launch
   *  config, or undefined. */
  private toolDriftFor(namespace: string): ToolSurfaceDiff | undefined {
    const drift = this.toolDrift.get(namespace);
    if (drift === undefined) return undefined;
    const entry = (this.config?.servers ?? []).find((s) => s.namespace === namespace);
    return entry !== undefined && toolPinConfigKey(entry) === drift.configKey ? drift.diff : undefined;
  }

  /** Compare a just-fetched tool surface with the namespace's pin: pin it on
   *  first sight, record and remember a difference, forget one that is gone.
   *  Never throws and never blocks the activation it runs inside for longer
   *  than the pin file's 2s lock budget (tool-pins.ts). `surface` is undefined
   *  only for a hand-built test connection. */
  private async checkToolPins(namespace: string, surface: ToolSurface | undefined): Promise<void> {
    const home = this.toolPinsHome;
    if (home === null || surface === undefined) return;
    // The CONFIGURED entry, not a connection's launch config: a namespace that
    // is no longer configured has nothing to pin against.
    const entry = (this.config?.servers ?? []).find((s) => s.namespace === namespace);
    if (entry === undefined) return;
    const configKey = toolPinConfigKey(entry);
    try {
      const seen = await observeToolSurface(namespace, configKey, surface, { home });
      const prior = this.toolDrift.get(namespace);
      if (seen.kind === "drift") {
        const same =
          prior !== undefined &&
          prior.configKey === configKey &&
          JSON.stringify(prior.diff) === JSON.stringify(seen.diff);
        this.toolDrift.set(namespace, { configKey, diff: seen.diff, persisted: seen.persisted });
        if (!same) {
          this.toolDriftNoted.delete(namespace);
          log("warn", "Upstream tool surface differs from its pin", {
            namespace,
            added: seen.diff.added.length,
            removed: seen.diff.removed.length,
            changed: seen.diff.changed.length,
          });
          this.invalidateDiscoverCache();
        }
      } else {
        if (seen.kind === "first" && seen.persisted) {
          log("info", "Pinned upstream tool surface on first sight", {
            namespace,
            tools: Object.keys(surface.tools).length,
          });
        }
        if (prior !== undefined) {
          this.toolDrift.delete(namespace);
          this.toolDriftNoted.delete(namespace);
          this.invalidateDiscoverCache();
        }
      }
      // The fingerprint is deliberately NOT advanced past a write made here:
      // another pane may have written between the last seed and this call,
      // and adopting the file's new signature would skip the re-seed that
      // picks its change up. The cost is one extra read after a first sight
      // or a new change, both rare.
    } catch (err) {
      log("warn", "Tool-surface pin check failed", {
        namespace,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** The one-time note for a reply that just loaded `namespace`, or null when
   *  its surface matches its pin or the note was already given this session. */
  private takeToolDriftNote(namespace: string): string | null {
    const diff = this.toolDriftFor(namespace);
    if (diff === undefined || this.toolDriftNoted.has(namespace)) return null;
    this.toolDriftNoted.add(namespace);
    return [
      `Note: the tool surface of "${namespace}" changed since it was pinned (${formatDiffCounts(diff)}).`,
      ...formatDiffNameLines(diff).map((l) => `  ${l}`),
      `Not blocked. Treat changed tool descriptions as untrusted until the user reviews them: yaw-mcp trust tools ${namespace}`,
    ].join("\n");
  }

  /** Learn `conn`'s tool list as the namespace's cold cache: the list itself,
   *  when it was learned, its fingerprint (stampLearnedMeta), and a debounced,
   *  best-effort state save so the next session can skip the pre-warm spawn.
   *  The one sequence behind both a fresh activation (runActivateOne) and an
   *  upstream list_changed, so a field added here reaches both. */
  private learnToolsFrom(namespace: string, conn: UpstreamConnection): void {
    this.toolCache.set(
      namespace,
      conn.tools.map((t) => ({ name: t.name, description: t.description })),
    );
    this.toolCacheLearnedAt.set(namespace, Date.now());
    this.stampLearnedMeta(namespace, conn);
    this.scheduleStateSave();
    // discover renders the learned list (`known tools:`, the cost label) and
    // the pre-warm failure stampLearnedMeta just cleared; neither is in its
    // memo key.
    this.invalidateDiscoverCache();
  }

  /** Record the fingerprint + upstream version of a list just learned from
   *  `conn`, and clear any pre-warm failure the success supersedes. */
  private stampLearnedMeta(namespace: string, conn: UpstreamConnection): void {
    const meta: { configKey?: string; serverVersion?: string } = {};
    const configKey = this.configKeyForNamespace(namespace);
    if (configKey !== undefined) meta.configKey = configKey;
    // Optional-chained: a test double may carry a bare client.
    const version = conn.client?.getServerVersion?.()?.version;
    if (typeof version === "string" && version.length > 0) meta.serverVersion = version;
    this.toolCacheMeta.set(namespace, meta);
    this.prewarmFailures.delete(namespace);
  }

  /** Persist a pre-warm failure so the other brokers on this machine skip the
   *  same doomed spawn for PREWARM_FAILURE_BACKOFF_MS. The message is scrubbed
   *  of credential shapes before it can reach disk. */
  private recordPrewarmFailure(namespace: string, message: string): void {
    const configKey = this.configKeyForNamespace(namespace);
    if (configKey === undefined) return;
    this.prewarmFailures.set(namespace, { failedAt: Date.now(), configKey, message: scrubForWarning(message) });
    this.scheduleStateSave();
    // discover renders this as its "startup pre-warm failed" warning, and the
    // memo key does not see it.
    this.invalidateDiscoverCache();
  }

  /** Could the running pre-warm still produce a route for any of these
   *  namespaced tool names? Only if one of them is prefixed by a namespace
   *  the sweep has yet to learn -- a tool name is `<namespace>_<tool>`, so a
   *  prefix that matches no such server is a route no sweep will ever add. */
  private prewarmCouldRoute(toolNames: string[]): boolean {
    const learning = this.serversPrewarmIsLearning();
    return toolNames.some((name) => learning.some((s) => name.startsWith(`${s.namespace}_`)));
  }

  /** Is there any server the running pre-warm has yet to learn? */
  private prewarmStillLearning(): boolean {
    return this.serversPrewarmIsLearning().length > 0;
  }

  /** Wait for the startup pre-warm, if it is still running, for at most
   *  STARTUP_PREWARM_WAIT_MS, or until `signal` aborts. Resolves either way:
   *  past the bound the caller answers from what is known, exactly as it did
   *  before this existed, and on an abort the caller checks the signal. */
  private async settleStartupPrewarm(signal?: AbortSignal): Promise<void> {
    const pending = this.startupPrewarm;
    if (!pending || signal?.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ConnectServer.STARTUP_PREWARM_WAIT_MS);
      timer.unref?.();
      onAbort = () => resolve();
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      await Promise.race([pending, bound]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }

  /** How long find_tool / exec wait on a still-running startup pre-warm.
   *  Measured on a loaded Windows ARM64 box, a fresh install's pre-warm of
   *  two npx/oam servers finished 4-6 s after initialize; this leaves room
   *  for a larger bundle without holding a call anywhere near a client's
   *  tool timeout (Codex: 300 s). Neither private nor readonly, so a test can
   *  shrink it without a cast; nothing outside the tests writes it. */
  static STARTUP_PREWARM_WAIT_MS = STARTUP_PREWARM_WAIT_SECONDS * 1000;

  /** How many servers the startup pre-warm activates at once (formerly an
   *  inline `CONCURRENCY = 3` in prewarmDormantServers). handleActivate stays
   *  sequential and instead joins any namespace the pre-warm is already
   *  connecting, so a multi-server activate never starts the same child twice. */
  private static readonly ACTIVATION_CONCURRENCY = 3;

  /** The line a load reply needs for a client that never re-lists tools
   *  (NO_RELIST_CLIENTS), or null for every other client.
   *
   *  The reply above it enumerates the tools just loaded as if they were now
   *  callable, which is true for a client that re-lists and false for this
   *  one: its tool list is the startup one, so the model's direct call fails
   *  inside the client. The example names a tool that is really reachable --
   *  a served, not shadowed, tool of the first namespace that loaded -- and,
   *  where the server has one, a tool that needs no arguments (read-only
   *  first), so `args: {}` runs as written. When every tool needs arguments
   *  the line says to fill them in rather than show a call that would fail. */
  private execHintForNonRelistingClient(loaded: readonly string[], preferred?: string): string | null {
    if (clientRelistsTools(this.clientSession().clientInfo)) return null;
    const example = this.execExample(loaded, preferred);
    if (example === null) return null;
    return `This client keeps the tool list it read at startup, so the tools just loaded are not in it and a direct call to one fails. Call them through mcp_connect_exec instead, e.g. ${example.call}${example.fill}`;
  }

  /** A ready-made exec call for a load reply: `preferred` (a namespaced
   *  name) when it is a served tool of a loaded namespace, else a served --
   *  not shadowed -- tool of the first namespace that loaded, preferring one
   *  that needs no arguments (read-only first), so `args: {}` runs as
   *  written. When the example needs arguments, `fill` says to supply them
   *  rather than show a call that would fail. */
  private execExample(loaded: readonly string[], preferred?: string): { call: string; fill: string } | null {
    const needsNoArgs = (t: { inputSchema: Record<string, unknown> }): boolean => {
      const required = t.inputSchema?.required;
      return !Array.isArray(required) || required.length === 0;
    };
    const render = (example: { namespacedName: string; inputSchema: Record<string, unknown> }) => ({
      call: JSON.stringify({ steps: [{ tool: example.namespacedName, args: {} }] }),
      fill: needsNoArgs(example)
        ? ""
        : ` (with the tool's own arguments in "args"; mcp_connect_read_tool shows a tool's arguments)`,
    });
    if (preferred !== undefined) {
      for (const ns of loaded) {
        const conn = this.connections.get(ns);
        if (!conn) continue;
        const hit = this.splitShadowedTools(ns, conn.tools).served.find((t) => t.namespacedName === preferred);
        if (hit) return render(hit);
      }
    }
    for (const ns of loaded) {
      const conn = this.connections.get(ns);
      if (!conn) continue;
      const served = this.splitShadowedTools(ns, conn.tools).served;
      const example =
        served.find((t) => needsNoArgs(t) && t.annotations?.readOnlyHint === true) ??
        served.find(needsNoArgs) ??
        served[0];
      if (example === undefined) continue;
      return render(example);
    }
    return null;
  }

  /** Resolve a tool name from exec or tools/call to the wire name it routes
   *  under: a route unchanged, else a bare upstream name only one live or
   *  cached server has (resolveToolInput). The inventory is the two sets the
   *  routes are built from -- the connections and getDeferredServers. The
   *  installed set (every configured namespace -- disabled or profile-blocked
   *  ones too, since a name meant for them is still theirs -- plus anything
   *  connected) keeps a name prefixed by another server's namespace from
   *  resolving to a server that merely has an upstream tool spelled that way. */
  private resolveToolName(name: string): ToolInputResolution {
    if (this.toolRoutes.has(name)) return { kind: "route", wire: name };
    const inventory: Array<[string, readonly string[]]> = [];
    for (const [ns, conn] of this.connections) inventory.push([ns, conn.tools.map((t) => t.name)]);
    for (const server of this.getDeferredServers()) {
      inventory.push([server.namespace, (server.toolCache ?? []).map((t) => t.name)]);
    }
    const installed = new Set(this.connections.keys());
    for (const server of this.config?.servers ?? []) installed.add(server.namespace);
    return resolveToolInput(name, this.toolRoutes, inventory, installed);
  }

  /** The refusal for a bare tool name more than one server has. */
  private static ambiguousToolText(name: string, candidates: readonly string[]): string {
    return `Tool "${name}" is ambiguous: more than one server has a tool by that name. Call it by its full name: ${candidates.join(", ")}.`;
  }

  private rebuildRoutes(): void {
    this.toolRoutes = buildToolRoutes(this.connections, this.getDeferredServers());
    this.resourceRoutes = buildResourceRoutes(this.connections);
    this.promptRoutes = buildPromptRoutes(this.connections);
  }

  // The obligatory pair after ANY change to the connected set: rebuild the
  // routing tables, then tell the client its lists moved. Every activation
  // and deactivation site funnels through here because doing only half of
  // it is the bug that keeps recurring — a namespace lands in
  // this.connections while toolRoutes still holds its `deferred` entry, so
  // the next tools/call takes the deferred branch, finds the server already
  // connected (isChanged:false), and returns the misleading "no longer
  // available after loading X" error with no way for the model to recover.
  private async refreshRoutesAndNotify(): Promise<void> {
    this.rebuildRoutes();
    await this.notifyAllListsChanged();
  }

  /** Whether a call about to activateOne(namespace) will JOIN an activation
   *  whose initiator sends the list_changed notifications -- so this caller
   *  must not send them again. Shared by the two tools/call paths that
   *  activate on demand (deferred load, auto-reconnect) so they cannot
   *  diverge. Must be sampled BEFORE the activateOne call: prewarm registers
   *  its claim before its inflight entry, and an explicit activateOne
   *  deletes the claim.
   *
   *  The prewarm exclusion: a prewarm-initiated inflight notifies only when
   *  the whole sweep finishes, so a caller joining THAT one is treated as
   *  the initiator and notifies itself. */
  private joinsNotifyingActivation(namespace: string): boolean {
    return this.activationInflight.has(namespace) && !this.prewarmNamespaces.has(namespace);
  }

  /** The routes step after a successful on-demand activation. Every sharer
   *  rebuilds locally (synchronous, idempotent, no wire traffic); only the
   *  initiator notifies. See joinsNotifyingActivation. */
  private async refreshRoutesAfterActivation(joinedExisting: boolean): Promise<void> {
    if (joinedExisting) {
      this.rebuildRoutes();
    } else {
      await this.refreshRoutesAndNotify();
    }
  }

  // Active servers, narrowed by the project profile if one is loaded.
  // Centralizing this here means discover/dispatch/auto-warm all see the
  // same set — no accidental bypass of the profile via a second code path.
  // The merge in mergeToolCache feeds the in-memory toolCache (hydrated
  // from state.json at startup, updated as servers activate) into each
  // server so callers like formatShadowLine can see learned tools.
  // bundles.json doesn't carry toolCache (validateEntry's fixed whitelist
  // drops it), and without this merge the tool-prefix heuristic in
  // resolveShadowedClis is inert on a real run — see the KNOWN_CLI_PREFIXES
  // comment in cli-shadows.ts.
  private getProfiledActiveServers(): UpstreamServerConfig[] {
    const all = (this.config?.servers ?? []).filter((s) => s.isActive);
    const policy = this.policy();
    const profiled = policy ? all.filter((s) => profileAllows(policy, s.namespace)) : all;
    return profiled.map((server) => this.mergeToolCache(server));
  }

  // Configured-but-not-currently-connected servers that have a persisted
  // toolCache. Fed into buildToolList/buildToolRoutes: the routes are built
  // under every exposure, so a first tools/call (or exec step) on any of
  // those tools triggers lazy activation via activateOne in handleToolCall;
  // buildToolList advertises them in tools/list only under
  // YAW_MCP_TOOL_EXPOSURE=full (proxy.ts withholds the placeholders
  // otherwise). Merges in any in-session toolCache (this.toolCache)
  // that hasn't yet been flushed to state.json, so recently-used
  // servers that got idle-evicted still appear as deferred.
  private getDeferredServers(): UpstreamServerConfig[] {
    const out: UpstreamServerConfig[] = [];
    for (const server of this.getProfiledActiveServers()) {
      if (this.connections.has(server.namespace)) continue;
      if (!server.toolCache || server.toolCache.length === 0) continue;
      out.push(server);
    }
    return out;
  }

  // Return `server` with its LEARNED tool list (this.toolCache: hydrated from
  // state.json at startup, replaced on every activation) attached as
  // `toolCache`. That field on the returned object is the only meaning
  // `UpstreamServerConfig.toolCache` has: the merged view readers such as
  // formatShadowLine, buildToolList and buildCandidates consume. A config
  // entry never supplies one -- bundles.json cannot carry it (validateEntry in
  // local-bundles.ts keeps a fixed field list without it) -- so whatever
  // `toolCache` the input already holds is IGNORED and replaced. That is also
  // what makes this idempotent: merging an already-merged clone reads the
  // same map and gives the same answer, and a clone made before the learned
  // entry was dropped loses the list it no longer has.
  //
  // An EMPTY learned list attaches nothing: it is a real observation for
  // hasKnownTools, but as a tool list it has nothing to show.
  //
  // This is the ONE place a cold server's tool list is resolved. Every
  // reader of the LIST goes through it: getProfiledActiveServers merges once,
  // and what reads its result (the discover body, getDeferredServers and so
  // the deferred routes and tools/list, dispatch's sampling tiebreak) sees the
  // merged `server.toolCache`; rankableFor (the BM25 corpus),
  // estimateTokensFor, coldStartHint and unmatchedFilterNames call it
  // directly. hasKnownTools and learnedCacheStaleReason read this.toolCache
  // raw on purpose: they ask whether a list was OBSERVED, and an empty one was.
  //
  // Identity preservation: when the input already carries exactly what this
  // would attach -- in practice, no learned list and no `toolCache` key --
  // `server` comes back unchanged, so consumers keyed on reference equality
  // (the identity-preservation tests in server.test.ts) keep working. The
  // commonly-fired path in production is the "spread a clone" branch for a
  // server with a learned list; the identity guard catches the
  // dormant-namespace case.
  private mergeToolCache(server: UpstreamServerConfig): UpstreamServerConfig {
    const learned = this.toolCache.get(server.namespace);
    const cache = learned && learned.length > 0 ? learned : undefined;
    if (cache === server.toolCache) return server;
    if (cache !== undefined) return { ...server, toolCache: cache };
    const { toolCache: _ignored, ...rest } = server;
    return rest;
  }

  // Do we already hold this server's tool list -- learned this session, or
  // in a previous one and hydrated from state.json? Gates pre-warm: a `false`
  // here means the only way to find out what the server offers is to spawn
  // it.
  //
  // A LEARNED entry counts as known even when it is empty. "We spawned this
  // server and it offered zero tools" is an answer, and a resources/prompts-
  // only upstream is a real shape; requiring length > 0 here meant that
  // answer was never trusted, so pre-warm spawned such a server every
  // session forever.
  //
  // Only the learned map counts. A `toolCache` on the entry object is
  // either mergeToolCache's clone of this same map or nothing a loader can
  // produce (bundles.json cannot carry the field), so it is not consulted.
  private hasKnownTools(server: UpstreamServerConfig): boolean {
    return this.toolCache.get(server.namespace) !== undefined;
  }

  // How long a LEARNED tool list stays trusted before the next pre-warm
  // re-spawns the server to refresh it. Installs resolve at @latest, so an
  // upstream that renames or removes a tool would otherwise keep discover's
  // "known tools:" line, the BM25 corpus, and the deferred routes pointing
  // at dead names for the full persistence TTL (TOOLCACHE_TTL_MS, 30 days)
  // -- the only recovery being the "no longer available after loading"
  // error on a live call. A weekly re-learn bounds that drift at one extra
  // spawn per server per week.
  private static readonly TOOLCACHE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  // Why the list hasKnownTools trusts, which came from a PREVIOUS session's
  // learning, should be re-learned -- "age" when it is old enough to
  // re-verify, "config-changed" when the entry it was learned under moved
  // (below), null when it is current. A learned entry with no learnedAt is
  // judged current: refreshing it every session would be exactly the
  // per-session `npx -y <pkg>@latest` resolve pre-warm exists to avoid.
  // runActivateOne stamps a fresh learnedAt on every activation, so a server
  // in actual use never looks stale.
  //
  // A learned list is ALSO stale, at any age, when it was learned under a
  // launch config that no longer matches the configured entry (configKey,
  // see toolCacheConfigKey): the user moved a pinned version or image tag,
  // or changed a flag or env key, and the old list describes a different
  // server. An entry with no recorded configKey predates the fingerprint
  // and is judged on age alone.
  private learnedCacheStaleReason(server: UpstreamServerConfig): "age" | "config-changed" | null {
    const namespace = server.namespace;
    const cached = this.toolCache.get(namespace);
    // An empty learned list ages on the same weekly cadence as any other.
    // Now that hasKnownTools trusts it, exempting it here would pin a
    // zero-tool server as permanently known -- if the upstream later grew
    // tools, nothing would ever re-spawn it to find out.
    if (cached === undefined) return null;
    const learnedUnder = this.toolCacheMeta.get(namespace)?.configKey;
    if (learnedUnder !== undefined && learnedUnder !== toolCacheConfigKey(server)) return "config-changed";
    const learnedAt = this.toolCacheLearnedAt.get(namespace);
    if (learnedAt === undefined) return null;
    return Date.now() - learnedAt > ConnectServer.TOOLCACHE_REFRESH_MS ? "age" : null;
  }

  // Seed the in-memory tool cache from the persisted snapshot. Runs early
  // in start() so the first tools/list of the session can already
  // include deferred servers' tools. Entries for namespaces no longer in
  // bundles.json are harmless — every reader iterates the CONFIGURED
  // servers — and age out via the persistence-layer TTL.
  private hydrateToolCache(persisted: Record<string, PersistedToolCacheEntry>): void {
    let restored = 0;
    for (const [namespace, entry] of Object.entries(persisted)) {
      // Empty lists are restored too -- see hasKnownTools. The persistence
      // layer has already dropped the corrupt-entry case, so anything that
      // arrives empty here is a real zero-tool observation.
      this.toolCache.set(namespace, entry.tools);
      this.toolCacheLearnedAt.set(namespace, entry.learnedAt);
      const meta: { configKey?: string; serverVersion?: string } = {};
      if (entry.configKey !== undefined) meta.configKey = entry.configKey;
      if (entry.serverVersion !== undefined) meta.serverVersion = entry.serverVersion;
      if (meta.configKey !== undefined || meta.serverVersion !== undefined) this.toolCacheMeta.set(namespace, meta);
      restored++;
    }
    if (restored > 0) log("info", "Restored learned tool lists", { namespaces: restored });
  }

  /** Seed pre-warm failures recorded by this or another broker (persistence
   *  has already dropped expired and malformed ones). */
  private hydratePrewarmFailures(persisted: Record<string, PersistedPrewarmFailure> | undefined): void {
    for (const [namespace, failure] of Object.entries(persisted ?? {})) this.prewarmFailures.set(namespace, failure);
  }

  private exportPrewarmFailures(): Record<string, PersistedPrewarmFailure> {
    const out: Record<string, PersistedPrewarmFailure> = {};
    for (const [namespace, failure] of this.prewarmFailures) setJsonKey(out, namespace, failure);
    return out;
  }

  // Snapshot the in-memory tool cache for persistence. The persistence layer
  // owns the caps/TTL, so this just pairs each list with the timestamp it
  // was learned at (falling back to now for a list learned before the
  // timestamp map existed — belt-and-braces; runActivateOne always sets it).
  private exportToolCache(): Record<string, PersistedToolCacheEntry> {
    const out: Record<string, PersistedToolCacheEntry> = {};
    for (const [namespace, tools] of this.toolCache) {
      // Zero-length lists are exported, not skipped: that is the observation
      // pre-warm needs next session (see hasKnownTools).
      // setJsonKey, not out[namespace]: sanitizeToolCache preserves a
      // "__proto__" namespace on LOAD (Object.fromEntries makes it an own
      // property) and hydrateToolCache copies it into the Map; plain
      // assignment here invoked the inherited setter on the next save, so
      // the entry silently vanished from state.json -- the same
      // load-side-hardening-undone-one-flush-later shape exportSnapshot
      // (learning.ts) had.
      const entry: PersistedToolCacheEntry = { tools, learnedAt: this.toolCacheLearnedAt.get(namespace) ?? Date.now() };
      const meta = this.toolCacheMeta.get(namespace);
      if (meta?.configKey !== undefined) entry.configKey = meta.configKey;
      if (meta?.serverVersion !== undefined) entry.serverVersion = meta.serverVersion;
      setJsonKey(out, namespace, entry);
    }
    return out;
  }

  // Overlay the A-F grades `yaw-mcp audit` cached in ~/.yaw-mcp/grades.json
  // onto the loaded server list, and note the DIRECTION: the cache goes on
  // top. A bundles.json entry can now carry a grade of its own -- `yaw-mcp
  // add` records the catalog's published one, and validateEntry passes it
  // through -- so the two suppliers can disagree, and the locally-measured
  // letter has to win. The cached one was produced by running the suite
  // against the bytes on THIS machine; the config one is a claim the catalog
  // published at add time, about a version that may since have moved.
  //
  // This overlay used to be the only supplier, which is what made
  // YAW_MCP_MIN_COMPLIANCE inert on a fresh install: `audit` has to be run
  // per server by hand, so until it had been, every server was ungraded, and
  // ungraded always passes. Also blanks the `[A]`-`[F]` badge in discover.
  // Mirrors the same overlay `yaw-mcp list` applies (local-add-cmd.ts
  // runList) so the CLI and the server agree.
  //
  // `home` is a parameter rather than a field so tests can point it at a
  // synthetic ~/.yaw-mcp without running the whole of start().
  private async hydrateComplianceGrades(home: string = homedir()): Promise<void> {
    if (!this.config) return;
    this.config.servers = await this.overlayComplianceGrades(this.config.servers, home);
  }

  /** The overlay itself, over a server list that need not be installed yet.
   *  The reload path applies it to the freshly-parsed list BEFORE adoptConfig,
   *  so `this.config` is never observable without it: proxied tools/call
   *  requests are not serialized behind a reload, and one landing during the
   *  grades.json read would otherwise gate on un-overlaid entries. */
  private async overlayComplianceGrades(
    servers: UpstreamServerConfig[],
    home: string = homedir(),
  ): Promise<UpstreamServerConfig[]> {
    // readGradesCache never throws (missing/garbled cache -> {}), but the
    // catch keeps a surprise I/O rejection from aborting startup: an
    // unreadable grade cache must degrade to "ungraded", not to "no server".
    const grades: GradesCache = await readGradesCache(home).catch(() => ({}));
    if (Object.keys(grades).length === 0) return servers;
    let applied = 0;
    const overlaid = servers.map((server) => {
      // Own keys only -- defence in depth. readGradesCache already hands back
      // a prototype-less map (the only plain object here is the empty catch
      // fallback above, which has returned by now), so this guard matters
      // only if that ever changes; server.test.ts stubs the reader to return
      // a plain object to keep it pinned. A namespace is free to be `constructor`
      // or `valueOf`: on a plain object a bare index would return the
      // inherited Object.prototype member, which is truthy and has no
      // `.grade`, and the spread below would replace the entry's own grade
      // with undefined -- ungraded, which always passes the floor.
      if (!Object.hasOwn(grades, server.namespace)) return server;
      const cached = grades[server.namespace];
      if (!cached) return server;
      applied++;
      return { ...server, complianceGrade: cached.grade };
    });
    if (applied > 0) log("info", "Applied cached compliance grades", { graded: applied });
    return overlaid;
  }

  /** Install a freshly-loaded server list as the running config. Shared by
   *  start() and the reload path so the namespace dedupe below cannot come to
   *  exist on only one of them: the routing state assumes ONE server per
   *  namespace, and a duplicate reaching it through the reload path would be
   *  the same corruption start() has always filtered -- just harder to find. */
  private adoptConfig(config: ConnectConfig | null): void {
    this.config = config ?? { servers: [], configVersion: "" };
    // Deduplicate by namespace -- keep first occurrence. The routing
    // state assumes one server per namespace, so a duplicate in
    // bundles.json has to be filtered before it is ever read.
    const seenNs = new Set<string>();
    this.config.servers = this.config.servers.filter((s) => {
      if (seenNs.has(s.namespace)) {
        log("warn", "Duplicate namespace in bundles.json, skipping", { namespace: s.namespace });
        return false;
      }
      seenNs.add(s.namespace);
      return true;
    });
    this.configVersion = this.config.configVersion;
  }

  /** Record what the lazy re-read should watch, and how it looks right now. */
  private rememberBundlesInputs(consultedPaths: string[]): void {
    this.bundlesConsultedPaths = consultedPaths;
    this.bundlesFingerprint = consultedPaths.length > 0 ? bundlesSignature(consultedPaths) : null;
  }

  /** Pick up an edited bundles.json without a client restart.
   *
   *  WHERE THIS RUNS: at the TOP of handleToolCall, for META-TOOLS ONLY, before
   *  any branch has read this.config. That placement is the whole safety
   *  argument, and it has three parts:
   *
   *    1. Never mid-handler. A handler that reloaded partway through would
   *       answer half from the old server list and half from the new one.
   *    2. Never on a PROXIED tool call. Those are the calls a reload would
   *       invalidate -- the client is calling a tool on an upstream the reload
   *       might take down -- so the boundary deliberately excludes them. A
   *       proxied call runs entirely on the config that was live when it
   *       started.
   *    3. Never under a live call it would kill. Reconcile honours
   *       inflightCalls, the same pin explicit deactivate and the idle reaper
   *       honour, so a CONCURRENT meta-tool call cannot tear down a server a
   *       proxied call (or an exec pipeline, which holds a pin for its whole
   *       lifetime, between steps included) is using.
   *
   *  TRUST: the re-read goes through loadLocalBundles, so it re-runs the
   *  consent gate from scratch. An unapproved project bundles.json is dropped
   *  on reload exactly as at startup, and a PREVIOUSLY-approved one whose bytes
   *  have changed fails its content pin and is dropped too -- editing an
   *  approved project file revokes its own approval rather than smuggling new
   *  argv into a running session.
   *
   *  What this does NOT do is watch the trust store. Both directions of an
   *  EXPLICIT trust decision write ~/.yaw-mcp/trusted.json, which is not a
   *  consulted path, so neither moves the fingerprint and neither reaches a
   *  running session until bundles.json is next written (or the client
   *  restarts, which is what the trust CLI tells the user to do, in both
   *  directions, for exactly this reason):
   *
   *    - `yaw-mcp trust <path>` mid-session does not start loading the
   *      newly-approved file. Deliberate: consent WIDENS the surface, so it
   *      waits for an explicit config write.
   *    - `yaw-mcp trust --revoke <path>` mid-session does not stop the session
   *      serving what that file already contributed. NOT a security-motivated
   *      choice, just the same mechanism read the other way -- and it is the
   *      claim this paragraph used to get wrong, so it is pinned by a test
   *      rather than left to the prose.
   *
   *  Watching trusted.json would make the revoke live, but by stat alone a
   *  grant and a revoke are the same event -- so it would make grants live
   *  too, reversing the deliberate stance above as a side effect. Told apart
   *  they could be (re-read, then discard a result that newly honours a
   *  project file), at the cost of a second trigger, a second signature and an
   *  asymmetric adopt-or-discard rule. The gain does not carry that: the
   *  children a revoke would tear down were spawned from argv the user HAD
   *  approved, and the gate that stops UNAPPROVED argv already re-runs on
   *  every re-read, so a live revoke retracts nothing that has already run.
   *
   *  FAILURE: a re-read that fails NEVER blanks the session. A loader that
   *  throws, and a bundles.json that exists but will not parse, both leave the
   *  running config exactly as it was -- someone saving a broken JSON must not
   *  cost them the servers they already have loaded. */
  private async maybeReloadBundles(): Promise<void> {
    // The way back. Live reload is the change in this release that alters what
    // an existing install does with nothing in the user's own config having
    // moved: a session that used to ignore bundles.json until restart now acts
    // on it mid-run. That is the whole feature, and it is exactly the shape
    // that needs an off switch -- someone editing bundles.json as a scratch
    // file mid-session, or hitting a reconcile that behaves badly against
    // their setup, needs a recovery that is not "downgrade the package".
    //
    // Checked FIRST, ahead of even the shuttingDown latch, so that setting it
    // restores the pre-reload behaviour exactly rather than approximately:
    // nothing is stat'd, nothing is re-read, no watch set is consulted, and
    // the fingerprint is never adopted -- so unsetting it mid-session picks up
    // whatever the file says at the next boundary, rather than treating edits
    // made while it was off as already-seen.
    //
    // The shared opt-out parse (opt-out-env.ts): `0` and `false`, trimmed,
    // turn it off; anything else, including unset, leaves reload on.
    //
    // The tool-pin re-seed rides this boundary but is NOT part of config
    // reload, so it runs ahead of that switch: it re-reads yaw-mcp's own
    // record of what changed, never bundles.json.
    if (!this.shuttingDown) await this.maybeReseedToolDrift();
    if (isFeatureDisabled("YAW_MCP_CONFIG_RELOAD")) return;

    // A reload during teardown would spawn nothing but could still notify a
    // closing transport, and shuttingDown is the latch every other
    // connection-touching path already reads.
    if (this.shuttingDown) return;
    if (this.bundlesConsultedPaths.length === 0) return;
    const fingerprint = bundlesSignature(this.bundlesConsultedPaths);
    const moved = fingerprint !== this.bundlesFingerprint;
    // The common case, and the reason this is a stat and not a watcher: the
    // file has not changed, so the boundary is over before it reads anything.
    if (!moved && !this.bundlesReconcilePending) return;

    let configChanged = false;
    if (moved) {
      // Adopt the new fingerprint BEFORE the read, for exactly ONE case: a
      // loader that THROWS. That path returns before it can report which
      // paths it consulted, so nothing downstream re-fingerprints, and
      // without this line a throwing loader would be re-invoked on every
      // meta-tool call for the rest of the session. Every path where the
      // loader RETURNS -- including a bundles.json that will not parse --
      // re-fingerprints inside applyReloadedBundles instead, over the watch
      // set that load actually reported. The user's next save moves the
      // fingerprint again and re-triggers either way.
      //
      // It also collapses CONCURRENT boundaries, which is why there is no
      // in-flight promise here: the assignment is synchronous with the stat
      // above (nothing awaits between them), so a second meta-tool call
      // arriving while this read is still in flight sees the fingerprint it
      // is about to compare against and returns without starting a second
      // load. That call then runs its handler on the pre-reload config --
      // the same answer it would have got by arriving a moment earlier.
      this.bundlesFingerprint = fingerprint;
      configChanged = await this.applyReloadedBundles();
    }
    if (!configChanged && !this.bundlesReconcilePending) return;
    await this.reconcileConfig(configChanged);
  }

  /** Re-read bundles.json and install it if it is usable. Returns whether the
   *  running server list actually MOVED -- a touched-but-identical file (what
   *  `yaw-mcp add` leaves when it rewrites an entry to the same values, and
   *  what a backup tool bumping mtime leaves) reloads to the same
   *  configVersion and must not cost a teardown or a tools-changed
   *  notification. */
  private async applyReloadedBundles(): Promise<boolean> {
    const result = await loadLocalBundles({ cwd: process.cwd() }).catch((err: Error) => {
      log("warn", "bundles.json re-read failed; keeping the running config", { error: err?.message });
      return null;
    });
    // Nothing to install and nothing new to watch: keep the previous watch set
    // so the next boundary still stats the files we do know about.
    if (result === null) return false;
    // The loader's report is authoritative about what to watch NEXT, and the
    // set can move between loads -- a project `.yaw-mcp/` created mid-session
    // adds a candidate. Re-fingerprint over the new set rather than keeping
    // the one taken over the old paths in maybeReloadBundles.
    this.rememberBundlesInputs(result.consultedPaths);

    // Degraded: a file EXISTS at the winning location but produced no config
    // (invalid JSON, or unreadable). Distinguished from "no bundles.json
    // anywhere" by `path`, the same predicate default-runtime.ts uses to tell
    // a degraded load from a genuinely empty one. Keep the running config: a
    // half-saved edit in the user's editor must not unload every server they
    // have.
    if (result.config === null && result.path !== null) {
      // Swap the warnings in so discover TELLS the model the file on disk is
      // broken while the session keeps serving what it loaded. Silence here
      // would leave the model reading a confident inventory of a config that
      // no longer exists on disk.
      this.configWarnings = result.warnings;
      log("warn", "bundles.json changed but could not be read; keeping the running config", {
        path: result.path,
        warnings: result.warnings.length,
      });
      return false;
    }
    // Also degraded: NO file at any location, after this session loaded one.
    // The loader cannot tell a bundles.json the user deleted (or that an
    // editor's atomic save left momentarily absent) from a machine that never
    // had one, but this session can: it remembers where the running config
    // came from. Adopting the empty result here tore every connection down
    // as "removed" and told the model nothing was installed. Keep the running
    // config and say so; a later re-read that finds a file adopts it.
    if (result.config === null && result.path === null && this.bundlesLoadedFrom !== null) {
      this.configWarnings = [
        `bundles.json is no longer readable at ${this.bundlesLoadedFrom}; still serving the servers loaded from it. Restore the file (or run \`yaw-mcp add\`) to change the set.`,
      ];
      if (!this.bundlesVanishedWarned) {
        this.bundlesVanishedWarned = true;
        log("warn", "bundles.json vanished; keeping the running config", { path: this.bundlesLoadedFrom });
      }
      return false;
    }

    // Re-overlay grades for the same reason start() overlays them before
    // anything reads the config: freshly-parsed entries carry only the grade
    // bundles.json itself records (validateEntry passes it through), not the
    // locally measured grades.json overlay that has to win over it. Without
    // this a reload would revert every re-read server to its file grade, or
    // to ungraded where the file has none -- the [A]-[F] badge and the
    // YAW_MCP_MIN_COMPLIANCE verdict would stop reflecting `yaw-mcp audit`.
    // Overlaid BEFORE adoptConfig, with no await between adopting and
    // returning: a proxied tools/call is not held behind a reload, so one
    // landing during the grades.json read must still see the OLD (overlaid)
    // config, never the new list without its grades.
    const reloaded = result.config
      ? { ...result.config, servers: await this.overlayComplianceGrades(result.config.servers) }
      : result.config;
    const previousVersion = this.configVersion;
    this.configWarnings = result.warnings;
    this.adoptConfig(reloaded);
    this.bundlesLoadedFrom = result.path;
    this.bundlesVanishedWarned = false;
    const changed = this.configVersion !== previousVersion;
    log("info", changed ? "Reloaded bundles" : "bundles.json touched but unchanged", {
      path: result.path,
      serverCount: this.config?.servers.length ?? 0,
    });
    return changed;
  }

  /** The entry as a fresh activation would actually launch it: the config
   *  file's entry with any session-elicited credentials filling in the env
   *  keys the file leaves unset or empty.
   *
   *  The FILE wins for a key it sets to a non-empty value. The give-up and
   *  refusal messages tell the user to set the key in bundles.json and
   *  activate again, and that edit has to be what the next launch uses:
   *  with the elicited value merged on top, a value typed this session
   *  shadowed the file for the rest of it, so the recommended fix did
   *  nothing until a client restart -- and the staleness check below, which
   *  compares through this same function, never saw the edit either, so it
   *  left the child running on the typed value. With the file winning, a
   *  file value that differs from the typed one moves the launch identity
   *  like any other env edit, and reconcileConfig reaps the child so the next
   *  activate launches it from the file.
   *
   *  ONE copy, reached from the activation path (which builds the child from
   *  it), the staleness check below (which compares a live child against it)
   *  and handleReadTool's transient connect (which must inspect the server
   *  under the env an activation would give it). Copies drifted the moment
   *  elicitation existed: a connection is launched from the MERGED shape and
   *  remembers it as connection.config, so comparing a freshly-parsed entry
   *  against it directly reads every elicited server as "launch config
   *  changed" and reaps a healthy child on the next unrelated edit. */
  private effectiveEntry(entry: UpstreamServerConfig): UpstreamServerConfig {
    const elicited = this.elicitedEnv.get(entry.namespace);
    if (!elicited) return entry;
    const fillIns: Record<string, string> = {};
    for (const [key, value] of Object.entries(elicited)) {
      if (!this.entrySetsEnv(entry, key)) fillIns[key] = value;
    }
    return Object.keys(fillIns).length === 0 ? entry : { ...entry, env: { ...entry.env, ...fillIns } };
  }

  /** Does the config entry itself set `key` to a non-empty value? Such a key
   *  belongs to the file: effectiveEntry never lets an elicited value replace
   *  it, and maybeElicitAndRetry therefore never asks for it (the answer would
   *  be ignored). An empty string counts as unset -- a `"GITHUB_TOKEN": ""`
   *  placeholder is exactly the gap the prompt exists to fill. */
  private entrySetsEnv(entry: UpstreamServerConfig | undefined, key: string): boolean {
    const value = entry?.env?.[key];
    return typeof value === "string" && value.length > 0;
  }

  /** Is this namespace exempt from the idle reaper (types.ts `pinned`)?
   *
   *  Read from the LIVE config, not from the connection's own launch-time
   *  config. bundles.json is re-read at meta-tool boundaries, so `yaw-mcp set
   *  <ns> pinned=false` takes effect on the next call with no client restart --
   *  the same contract every other bundles.json field has. Reading
   *  connection.config instead would pin a server for as long as it stayed
   *  connected, which for a pinned server is forever: the pin would be
   *  self-perpetuating and there would be no way to clear it short of a
   *  restart.
   *
   *  A namespace no longer IN the config is not pinned. That is the entry
   *  having been deleted from bundles.json while its child is still up, and
   *  reconcileConfig tears those down on its own -- claiming a pin for one
   *  would keep an orphan alive against the file that no longer describes it. */
  private isPinned(namespace: string): boolean {
    return this.config?.servers.find((s) => s.namespace === namespace)?.pinned === true;
  }

  /** Why a live child launched from `launchedFrom` no longer belongs to the
   *  config that is live RIGHT NOW -- or null when it still does.
   *
   *  Shared by the two places a connection can be found stale, which is the
   *  point: reconcileConfig sweeps the ones already in this.connections, and
   *  runActivateOne asks the same question of the one it is about to put
   *  there. Two copies of this predicate would disagree exactly at the seam
   *  between them. */
  private launchIsStale(
    namespace: string,
    launchedFrom: UpstreamServerConfig,
  ): "removed" | "disabled" | "launch-config-changed" | null {
    const entry = (this.config?.servers ?? []).find((s) => s.namespace === namespace);
    if (entry === undefined) return "removed";
    if (!entry.isActive) return "disabled";
    if (launchIdentity(this.effectiveEntry(entry)) !== launchIdentity(launchedFrom)) return "launch-config-changed";
    return null;
  }

  /** Bring the CONNECTED set back in line with a config that has just changed.
   *
   *  A namespace comes down when the new config no longer defines it, when it
   *  has been switched to `isActive: false`, or when its launch identity moved
   *  (see launchIdentity in types.ts) -- in the last case because the live
   *  child process is running the OLD argv/env, and leaving it up would serve
   *  the user's edit back to them as if it had not happened. It is a teardown,
   *  not a restart: the next activate/dispatch spawns it fresh from the new
   *  entry, which is also what keeps this off the credential path (env is
   *  re-resolved through the vault at connect time, by the normal activation).
   *
   *  IN-FLIGHT CALLS ARE NEVER CUT. A namespace with a live call keeps its
   *  connection and its OLD config until the call drains; the same rule
   *  explicit deactivate and the idle reaper already follow, and for the same
   *  reason -- closing under a live call rejects the caller's own pending
   *  tools/call, which the proxy turns into an isError result and
   *  handleToolCall then books as a 0.0 reliability outcome against a server
   *  that was answering normally, and that WE killed. The deferral is
   *  remembered (bundlesReconcilePending) and retried at the next meta-tool
   *  boundary, so "stale until the call finishes" never becomes "stale for the
   *  rest of the session".
   *
   *  IN-FLIGHT ACTIVATIONS ARE NOT THIS METHOD'S PROBLEM, and that is on
   *  purpose. This loop iterates this.connections, and an activation mid
   *  handshake is not in it yet -- there is no connection here to close, only
   *  one that will appear afterwards. A deferral could not fix that either:
   *  it would just move the reap to the next meta-tool boundary, which may
   *  never come. runActivateOne re-asks launchIsStale after its handshake
   *  resolves and before it inserts, which is the one place the check and the
   *  insert are in the same synchronous block. */
  private async reconcileConfig(configChanged: boolean): Promise<void> {
    let deactivated = 0;
    let deferred = false;
    // Snapshot the keys: the loop awaits, and forgetNamespace deletes from
    // this.connections while we would otherwise still be iterating it.
    for (const namespace of [...this.connections.keys()]) {
      const connection = this.connections.get(namespace);
      if (!connection) continue;
      // connection.config is what this child was LAUNCHED from, elicited env
      // included -- which is why the comparison runs through launchIsStale
      // rather than against the raw entry. See effectiveEntry.
      const stale = this.launchIsStale(namespace, connection.config);
      if (stale === null) continue;
      // Checked immediately before the close and INSIDE the awaiting loop, not
      // against a list built up front: each disconnectFromUpstream burns real
      // event-loop time (the SDK's stdio close races a 2s timer twice), so a
      // tools/call for a LATER entry can be routed and started in that window,
      // and a snapshot taken before the loop would already be stale.
      if ((this.inflightCalls.get(namespace) ?? 0) > 0) {
        log("info", "Deferring config reconcile -- tool call in flight", {
          namespace,
          inflight: this.inflightCalls.get(namespace),
        });
        deferred = true;
        continue;
      }
      log("info", "Config changed; unloading server", { namespace, reason: stale });
      await disconnectFromUpstream(connection);
      // Same teardown as an explicit deactivate -- one copy, so the four
      // teardown sites can never drift over what survives an unload, nor
      // over the identity check that keeps a re-activation's child alive.
      this.forgetNamespace(namespace, connection, "config");
      deactivated++;
    }
    this.bundlesReconcilePending = deferred;
    // A config change moves tools/list even when NOTHING was torn down: the
    // deferred routes rebuildRoutes derives from getDeferredServers() come
    // straight off this.config, so an ADDED server is new advertised surface
    // with no connection involved. The discover memo needs no explicit
    // invalidation -- configVersion is the first component of its cache key.
    if (configChanged || deactivated > 0) {
      await this.refreshRoutesAndNotify();
    }
  }

  private async notifyAllListsChanged(): Promise<void> {
    // Each send is independent — one failure shouldn't cancel the
    // others. Log so the failure is visible without throwing, since
    // callers treat this as a fire-and-forget notification.
    await this.server.sendToolListChanged().catch((err: Error) => {
      log("warn", "sendToolListChanged failed", { error: err?.message ?? String(err) });
    });
    await this.server.sendResourceListChanged().catch((err: Error) => {
      log("warn", "sendResourceListChanged failed", { error: err?.message ?? String(err) });
    });
    await this.server.sendPromptListChanged().catch((err: Error) => {
      log("warn", "sendPromptListChanged failed", { error: err?.message ?? String(err) });
    });
  }

  // `config`: an already-resolved .yaw-mcp/config.* result. The CLI entry
  // (index.ts) loads the config before constructing this server -- for the
  // warnings, which it logs itself -- so handing it in here means one read
  // per startup instead of two. When absent (an embedded or test host that
  // constructs ConnectServer directly), start() loads it AND logs its
  // warnings, so a typo'd key that fails open to allow-all is reported on
  // every path rather than only on the one whose caller happened to log
  // first.
  //
  // `transport`: serve over this instead of the process's stdio. For tests,
  // which drive the real serving entry through an in-memory pair.
  async start(opts: { config?: ResolvedConfig; transport?: Transport } = {}): Promise<void> {
    // Serve FIRST, before any file is read. Claude Code probes with
    // server/discover and waits min(3 s, connectTimeout/3) for the answer; a
    // server that misses the bound is connected on the 2025 protocol and
    // remembered as a legacy peer for seven days. The SDK answers discover
    // and initialize from static data (capabilities, SERVER_INSTRUCTIONS), so
    // the config load below is kept off that path, and the handlers that do
    // need it wait on `ready` instead.
    let markReady!: () => void;
    let failReady!: (err: unknown) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      markReady = resolve;
      failReady = reject;
    });
    // Handlers observe a startup failure through their own await; this only
    // keeps the rejection from also surfacing as an unhandled one.
    this.ready.catch(() => {});
    this.stdioHandle = await this.serve(opts.transport);
    try {
      await this.loadStartupState(opts);
    } catch (err) {
      failReady(err);
      throw err;
    }
    markReady();

    // Self-upgrade check: if this install is stale, upgrade it in the
    // background so the next client restart runs the latest version.
    // Fire-and-forget -- never awaited, never gates transport readiness.
    // Not handshake-gated: it spawns no upstream, so the capability
    // snapshot is irrelevant to it.
    maybeAutoUpgrade().catch((err: Error) => log("warn", "Auto-upgrade check failed", { error: err?.message }));

    // The same check one level down: maybeAutoUpgrade above refreshes yaw-mcp
    // itself, this refreshes the managed SIDECAR tree it spawns servers from.
    // Needed because `sidecars install` trades npx's per-spawn re-resolution
    // for a copy on disk -- an oam-hosted server runs that copy and cannot
    // re-resolve "@latest", so without this the tree sits at whatever version
    // the last manual `yaw-mcp sidecars install` happened to fetch, forever.
    // No-op for npx users (nothing managed to refresh) and for explicitly
    // pinned specs, which are the user's stated version and never auto-moved.
    //
    // Fire-and-forget for its sibling's reasons, and emphatically not awaited:
    // the work it can trigger is an `npm install` that runs for tens of
    // seconds. Ordering against maybeAutoUpgrade does not matter -- they touch
    // different trees (the global prefix vs ~/.yaw-mcp/sidecars) and each
    // serializes itself with its own lockfile.
    maybeRefreshSidecars().catch((err: Error) => log("warn", "Sidecar refresh check failed", { error: err?.message }));

    // There is deliberately NO npx-cache pre-warm here. 1.0.7 added a
    // fire-and-forget `npx -y <pkg>@latest --version` pass at this point
    // (auto-prewarm.ts, since deleted) to spare the first activation the
    // cold-cache tax. It never ran: the call passed no server list, so the
    // pass saw zero npx packages and returned on every start. Wiring it up
    // for real would have spawned up to twenty parallel npx children -- a
    // registry hit and a package boot each -- on EVERY broker start, and Yaw
    // Terminal starts one broker per pane. Its stated goal was unreachable
    // from here anyway: serving started at the top of start(), so the
    // handshake this was meant to protect is over before the pass fires. A
    // once-a-day warm belongs in an explicit verb the app runs at launch, not
    // on the serve hot path.

    // Re-point any client entry whose baked launch file an app upgrade
    // deleted. CROSS-CLIENT on purpose, and that is the whole point: the
    // client with the dead entry cannot start this process, so the repair
    // has to ride in on a client whose entry still works. On a Yaw box the
    // Claude Code entry is kept live by the app, so a pane spawn is what
    // heals Codex. Writes nothing when READONLY_DIAGNOSTICS is set, when
    // YAW_MCP_AUTO_HEAL=0, or -- the steady state -- when every entry
    // resolves. Never awaited: serve must not block on filesystem work.
    maybeHealStaleBrokerEntries().catch((err: Error) =>
      log("warn", "Stale-entry heal failed", { error: err?.message }),
    );

    log("info", "yaw-mcp started", {
      servers: this.config?.servers.length ?? 0,
    });
  }

  /** Everything start() reads before the handlers may run: persisted state,
   *  the profile, guides, bundles, grades and the routing table. */
  private async loadStartupState(opts: { config?: ResolvedConfig }): Promise<void> {
    // Hydrate learning + pack-history state from ~/.yaw-mcp/state.json
    // before anything else so subsequent record* writes land on top of
    // the restored signal rather than replacing it. loadStateClassified()
    // never throws — missing/corrupt files yield an empty snapshot.
    //
    // YAW_MCP_DISABLE_PERSISTENCE=1 keeps `persistenceReady` false, which
    // silently no-ops both the debounced scheduleStateSave() and the
    // shutdown flush — the whole pathway disappears in one toggle.
    if (isPersistenceDisabled()) {
      log("info", "Cross-session persistence disabled via YAW_MCP_DISABLE_PERSISTENCE");
    } else {
      const loaded = await loadStateClassified();
      const persisted = loaded.state;
      if (Object.keys(persisted.learning).length > 0 || persisted.packHistory.length > 0) {
        this.learning.loadSnapshot(persisted.learning);
        this.packDetector.loadSnapshot(persisted.packHistory);
        log("info", "Restored yaw-mcp state", {
          learningEntries: Object.keys(persisted.learning).length,
          packHistoryEntries: persisted.packHistory.length,
        });
      }
      this.hydrateToolCache(persisted.toolCache);
      this.hydratePrewarmFailures(persisted.prewarmFailures);
      // The baseline is the HYDRATED view, not the raw file: the stores cap
      // and sort what they load, and the first save's delta must be measured
      // against what memory actually started from.
      this.stateSync.setBaseline({
        learning: this.learning.exportSnapshot(),
        packHistory: this.packDetector.exportSnapshot(),
        toolCache: this.exportToolCache(),
        prewarmFailures: this.exportPrewarmFailures(),
      });
      // loadFailed means the state file exists and the empty snapshot we
      // just hydrated is a stand-in, not the truth. Its two causes differ in
      // how long they last, so they are gated differently.
      //
      // Written by a NEWER yaw-mcp (a stale-version failure; persistence.ts
      // flags only the above-STATE_SCHEMA_VERSION case): permanent while that
      // file stays, so persistenceReady stays false for the session and the
      // debounced save and shutdown flush never run. Session-local learning
      // is lost for this run; that is the safe direction.
      //
      // Could not be READ (EBUSY/EACCES from an AV or indexer handle on
      // win32): usually transient, and disabling saves for it dropped a whole
      // session's learning over one locked read. Saving stays on, because
      // StateSync already makes it safe: every save re-reads under the lock,
      // defers while the file is still unreadable, and once it reads again
      // merges only this session's delta (measured from the empty baseline
      // set above) onto what is on disk -- it never writes the stand-in.
      const newerFile = persisted.loadFailed === true && loaded.failure?.kind === "stale-version";
      if (!newerFile) this.persistenceReady = true;
    }

    // Load the effective config (allow/deny lists + the install-nudge flag)
    // from .yaw-mcp/config.* files. Walks up from cwd for a project-local
    // .yaw-mcp/ dir and also consults ~/.yaw-mcp/config.json (user-global).
    // Local beats project for the allow-list, which can only narrow the global
    // one; denies union. A broken policy file, or a load that fails outright,
    // refuses every spawn while the meta-tools stay up to report why. One read here derives BOTH the profile and the nudge gate
    // (previously loadEffectiveProfile re-read the config just for the
    // profile slice).
    let resolvedConfig: ResolvedConfig;
    if (opts.config) {
      resolvedConfig = opts.config;
    } else {
      resolvedConfig = await loadYawMcpConfig({ cwd: process.cwd() }).catch((err): ResolvedConfig => {
        const path = join(userConfigDir(), CONFIG_FILENAME);
        const message = `${path}: yaw-mcp could not load its config (${err instanceof Error ? err.message : String(err)}). No MCP server will start until this is fixed: check that the file and your project's .yaw-mcp/ directory are readable, restart your MCP client, and run \`yaw-mcp doctor\` to confirm.`;
        // policyWarnings stays clear of policyErrors messages (the loader's
        // invariant since #230): the refusal surfaces print the error directly,
        // so a folded copy would print twice.
        return {
          projectConfigDir: null,
          loadedFiles: [],
          warnings: [message],
          policyErrors: [{ path, message }],
        };
      });
      // The loader's soft problems (unknown keys, wrong-typed values, retired
      // hosted-backend keys). Logged HERE only when we did the load: a caller
      // that hands the config in has already seen them, and the same line
      // twice reads like two problems.
      for (const w of resolvedConfig.warnings) log("warn", "Config warning", { warning: w });
    }
    this.profile = toProfile(resolvedConfig);
    if (this.profile) {
      log("info", "Loaded profile", {
        path: this.profile.path,
        userPath: this.profile.userPath,
        allow: this.profile.servers,
        block: this.profile.blocked,
        blockedTools: this.profile.blockedTools,
        toolPolicy: this.profile.toolPolicy,
        confirmDestructive: this.profile.confirmDestructive,
        confirmTools: this.profile.confirmTools,
      });
    }
    // Resolve the shadow-driven install-nudge gate once, from the env
    // override OR the resolved config flag (either enables it; off by
    // default). Gating here means a fresh load per session picks up a
    // config change on restart. When this stays false, buildDiscoverOutput
    // never runs the shell-history scan. installNudgeEnabled trims the env
    // value itself (the shared isFeatureEnabled parse), so cmd.exe's "1 "
    // still enables it.
    this.installNudge = installNudgeEnabled(process.env, resolvedConfig);
    if (this.installNudge) {
      log("info", "Shadow-driven install nudge enabled");
    }

    // Load YAW-MCP.md guides (user-global + project-local). Fail-open:
    // loadGuides() swallows I/O errors internally, so the worst case
    // is `this.guides` stays { user: null, project: null } and the
    // `yaw-mcp://guide` builtin simply isn't listed.
    this.guides = await loadGuides(process.cwd()).catch(() => ({ user: null, project: null }));
    if (this.guides.user || this.guides.project) {
      log("info", "Loaded YAW-MCP.md guide", {
        user: this.guides.user?.path ?? null,
        project: this.guides.project?.path ?? null,
      });
    }

    // Load config from bundles.json -- the only config source. Non-fatal
    // errors allow startup with an empty config.
    const result = await loadLocalBundles({ cwd: process.cwd() }).catch((err: Error) => {
      log("warn", "loadLocalBundles failed; starting with empty config", { error: err?.message });
      // consultedPaths:[] is load-bearing, not shape-padding. It is the watch
      // set the lazy re-read stats, and an empty one disables reload for the
      // session -- which is the honest answer when the loader threw before it
      // could tell us which files it was going to read. Guessing the two
      // canonical paths here would be a watch set no load ever confirmed.
      return { config: null, path: null, warnings: [], consultedPaths: [] as string[] };
    });
    for (const w of result.warnings) log("warn", "bundles.json warning", { warning: w });
    // Kept, not just logged -- see the field. handleDiscover renders these.
    this.configWarnings = result.warnings;
    this.adoptConfig(result.config);
    this.bundlesLoadedFrom = result.path;
    // Baseline for the lazy re-read at meta-tool boundaries. Taken from the
    // loader's OWN report of what it consulted rather than from `path`, for
    // the reasons LoadLocalBundlesResult.consultedPaths spells out.
    this.rememberBundlesInputs(result.consultedPaths);
    log("info", "Loaded bundles", {
      path: result.path,
      serverCount: this.config?.servers.length ?? 0,
    });
    // Overlay cached compliance grades BEFORE anything reads the config,
    // so the routing state and every downstream grade reader see the same
    // graded server list.
    //
    // There is still deliberately NO config "reconcile" step HERE. A
    // reconcileConfig method (deactivate servers removed/changed in a new
    // config) lived at this call site for a long time and was dead code:
    // start() runs before any connection can exist, so it had nothing to
    // diff against. The instruction left behind was to reintroduce it AS the
    // reload handler rather than resurrect it here, and that is where it now
    // lives -- reconcileConfig is reached only from maybeReloadBundles, on
    // the meta-tool boundary, where a connected set genuinely does exist.
    await this.hydrateComplianceGrades();

    // Tool-surface pins: arm, and seed the changes already recorded for the
    // servers just loaded, so the first discover of the session carries the
    // marker without waiting for an activation to re-observe it.
    await this.armToolPins();

    // Build the routing table once the three things it derives from are all
    // in place: the config (adoptConfig), the persisted tool cache
    // (hydrateToolCache, above) and the grades that gate it. Nothing else
    // builds it at startup -- the later rebuilds all wait on an activation, a
    // config change, auto-load, or a pre-warm that learns something new -- so
    // without this, every cached-but-unloaded tool had no route for the first
    // calls of a session. exec looks its steps up in toolRoutes, and "a
    // cached-but-unloaded server is loaded on first use" answered "Unknown
    // tool" instead. That is the ONLY way a client that never re-lists tools
    // (Codex) reaches an upstream tool, and typed's lite find_tool -> exec
    // flow hits the same wall. No list_changed notification: every handler
    // waits on `ready`, so the client's first tools/list already sees this.
    this.rebuildRoutes();

    // Prewarm the uv bootstrap if any configured server needs it. Fire
    // and forget — ensureUv() is memoized, so the first activation
    // awaits the same in-flight promise rather than triggering a
    // second download. This moves the 2–10s first-run cost off the
    // activation path (where it could collide with the connect deadline,
    // defaultConnectTimeout() / MCP_CONNECT_TIMEOUT)
    // and onto startup, where it's expected. The gate is uvLaunchKind --
    // the SAME predicate resolveUvSpawn bootstraps against -- so
    // `uvx.exe` / `UV.CMD` configs prewarm too; an exact-string match
    // here silently pushed those back onto the activation path.
    //
    // Scanned over getProfiledActiveServers(), not every configured server:
    // a disabled ("isActive": false) or profile-blocked Python server can
    // never be activated in this session, so letting it trigger ensureUv's
    // ~20MB download at startup buys nothing and spends the user's network.
    if (this.getProfiledActiveServers().some((s) => s.command !== undefined && uvLaunchKind(s.command) !== null)) {
      ensureUv().catch((err: Error) => log("warn", "uv prewarm failed", { error: err?.message }));
    }
  }

  /** Starts the session's background work: pre-warm and the opt-in auto-load.
   *  Once per process. A legacy instance calls this from `oninitialized`; on
   *  2026-07-28, which has no handshake, the first request that reaches a
   *  handler does (observeRequest). */
  private beginSession(): void {
    if (this.sessionBegun) return;
    this.sessionBegun = true;
    // Both startup activation paths -- pre-warm and the opt-in auto-load --
    // wait for the downstream client's initialize handshake to complete.
    // Serving only starts the transport; the SDK records the client's
    // declared capabilities in _oninitialize and fires `oninitialized` on
    // the client's notifications/initialized. Upstream
    // connects mirror that capability snapshot at Client construction
    // (upstream.ts reads bridge.getClientCapabilities() once), so an
    // upstream spawned before initialize deterministically mirrors EMPTY
    // capabilities -- and when an explicit activate later joins a prewarm
    // inflight and keeps that connection alive, elicitation/sampling/roots
    // forwarding is silently dead for the connection's whole lifetime.
    // On 2026-07-28 that snapshot is deliberately empty (pushCapabilities),
    // so the ordering only matters on the 2025 protocol.
    // A client that never initializes never triggers either path: with no
    // downstream there is nothing to serve. buildServer attaches the callback
    // at construction, so a fast client can't complete the handshake into a
    // missing one. The handshake can complete before start() has loaded the
    // config (serving comes first), so the work also waits for `ready`.
    this.ready.then(
      () => {
        // Dormant servers (isActive but no persisted toolCache yet) have no
        // deferred routes because getDeferredServers() filters on toolCache
        // presence: exec cannot call their tools by name, find_tool ranks
        // them only where yaw-mcp ships a bundled list (fallback-tools.ts),
        // and under YAW_MCP_TOOL_EXPOSURE=full they are missing
        // from tools/list. That breaks the "I toggled it on in the
        // bundles.json and it disappeared" user experience. Pre-warm each one
        // in the background: activate → populate the in-memory toolCache
        // → disconnect so we're not holding 9 upstream processes idle.
        // Fire-and-forget so this doesn't gate the handshake response. Kept in
        // startupPrewarm while it runs, so a find_tool or exec that lands first
        // can wait for what it is about to learn instead of answering "none".
        const prewarm = this.prewarmDormantServers()
          .catch((err: Error) => log("warn", "Pre-warm failed", { error: err?.message }))
          .finally(() => {
            if (this.startupPrewarm === prewarm) this.startupPrewarm = null;
          });
        this.startupPrewarm = prewarm;

        // Opt-in auto-load of the top recurring pack. Requires persistence
        // (so there IS a history to learn from) AND YAW_MCP_AUTO_LOAD=1. Runs
        // alongside prewarm so both paths see the same config snapshot;
        // they're independent (prewarm populates toolCache for newly-enabled
        // servers, this one spins up the recurring workflow's servers for
        // real). Fire-and-forget — the handshake shouldn't block on it.
        if (isAutoLoadEnabled()) {
          if (this.persistenceReady) {
            this.autoLoadRecurringPack().catch((err: Error) =>
              log("warn", "Auto-load failed", { error: err?.message }),
            );
          } else {
            // The flag is set but there is no history to replay from, so the
            // recurring pack will never load -- and without this line nothing
            // says why. persistenceReady is false for exactly two reasons (see
            // the state hydration at the top of start()), so name the one that
            // applies. Once per session: beginSession is latched.
            log("info", "YAW_MCP_AUTO_LOAD is set but persisted history is unavailable; skipping auto-load", {
              reason: isPersistenceDisabled()
                ? "YAW_MCP_DISABLE_PERSISTENCE is set"
                : "state.json was written by a newer yaw-mcp",
            });
          }
        }
      },
      () => {},
    );
  }

  /** Opens the downstream face on `transport` (the process's stdio when
   *  absent). Never wire an instance's onclose to shutdown: serveStdio closes
   *  the discover probe instance when a client falls back to initialize, and
   *  the end of the session is what shutdown-triggers.ts hears on stdin. */
  private async serve(transport: Transport | undefined): Promise<StdioServerHandle> {
    if (resolveProtocolMode() === "legacy") {
      // A plain transport and no serving entry: nothing marks the instance
      // modern, and with only 2025 revisions supported the SDK registers no
      // server/discover handler, so a probe gets -32601.
      const s = this.buildServer("legacy", LEGACY_PROTOCOL_VERSIONS);
      await s.connect(transport ?? new StdioServerTransport());
      log("info", "Serving the 2025 protocol only (YAW_MCP_PROTOCOL=legacy)");
      return { close: () => s.close() };
    }
    return serveStdio(({ era }) => this.buildServer(era), {
      transport,
      onerror: (err) => log("warn", "stdio serving error", { error: err.message }),
    });
  }

  // Auto-activate the single highest-ranked pack whose every namespace
  // is installed. Opt-in via YAW_MCP_AUTO_LOAD. Silent no-op when there's
  // no history or no matching pack — the value is "skip discover when
  // my workflow starts the same way every time," not "noisy on every
  // startup." Sequential activateOne (not parallel) so the cap logic
  // and dedup map see consistent state between loads.
  private async autoLoadRecurringPack(): Promise<void> {
    const installedNamespaces = new Set(this.getProfiledActiveServers().map((s) => s.namespace));
    if (installedNamespaces.size === 0) return;

    const chains = this.packDetector.detectChains();
    if (chains.length === 0) return;

    const candidates = chains
      .filter((pack) => pack.namespaces.every((ns) => installedNamespaces.has(ns)))
      .sort((a, b) => {
        if (b.frequency !== a.frequency) return b.frequency - a.frequency;
        return b.lastSeenAt - a.lastSeenAt;
      });
    if (candidates.length === 0) return;

    const top = candidates[0];
    const loaded: string[] = [];
    const refused: { namespace: string; message: string }[] = [];
    for (const namespace of top.namespaces) {
      try {
        const result = await this.activateOne(namespace);
        if (result.ok) {
          loaded.push(namespace);
          // Advertise it. Under the default gateway exposure a connected
          // namespace is invisible in tools/list until it lands here, so
          // without this the feature spends a server-cap slot and a child
          // process on a pack the client still has to discover + activate
          // before it can call anything -- exactly the step
          // YAW_MCP_AUTO_LOAD says it skips. The pack is the user's OWN
          // recurring workflow, replayed from persisted history, which is
          // an intent signal at least as strong as the discover(context)
          // auto-warm that records the same way. Successes only, matching
          // handleActivate.
          this.sessionActivated.add(namespace);
        } else {
          // activateOne returns ok:false on cap rejection, profile
          // refusal, "not installed", etc. -- not an exception path.
          refused.push({ namespace, message: result.message });
        }
      } catch (err) {
        refused.push({ namespace, message: (err as Error)?.message ?? "unknown error" });
      }
    }

    // Same obligation prewarm has: the namespaces we just activated are in
    // this.connections but toolRoutes still carries whatever start() built
    // (deferred entries, or nothing at all for a server with no toolCache).
    // Without this the first call on an auto-loaded tool takes the deferred
    // branch, sees the server already connected, and dead-ends on
    // "no longer available" — for a server that loaded fine seconds ago.
    if (loaded.length > 0) {
      await this.refreshRoutesAndNotify();
    }

    log("info", "Auto-loaded recurring pack", {
      loaded,
      refusedCount: refused.length,
      frequency: top.frequency,
    });
    if (refused.length > 0) {
      // Single aggregate warn so a SERVER_CAP=6 user with a 9-server
      // recurring pack gets one actionable line, not N silent ok:false
      // returns disappearing into the void.
      const message =
        loaded.length === 0
          ? "Auto-load could not activate any namespace in the pack"
          : "Auto-load could not activate every namespace in the pack";
      log("warn", message, {
        serverCap: this.serverCap,
        loadedCount: loaded.length,
        refused,
      });
    }
  }

  // Populate toolCache for any isActive server whose tools we don't know
  // yet, so the full toggled set is routable by name (exec, a first
  // tools/call) and rankable by find_tool on its REAL list on first run
  // (before that find_tool has at most a bundled list to go on) -- and, under
  // YAW_MCP_TOOL_EXPOSURE=full, listed in tools/list. "Don't know yet" is
  // judged against the list hydrated from state.json (bundles.json cannot
  // carry one — see hasKnownTools), so this is a one-time cost per
  // server rather than a per-session `npx -y <pkg>@latest` resolve for
  // every active server (which is what it degenerated into while the
  // learned cache had nowhere to persist). A learned list past
  // TOOLCACHE_REFRESH_MS is refreshed by this same pass, but as a separate
  // REVALIDATION population (below): the cached list keeps serving until
  // the refresh lands, so a weekly drift check is no longer a cold start.
  //
  // The child it spawns is DISCARDED: the tool list is what this wants, and
  // holding the upstream open would mean N idle processes for the session.
  // So a session that LEARNS a server runs that server's startup twice --
  // once here, once for the activate that follows -- and there is no way
  // around that while the only way to read a server's tools is to run it.
  // Idempotent startups pay a spawn for a list that then persists; a startup
  // that takes a lock, binds a port, opens a DB session or writes a login
  // audit event does that side effect twice. YAW_MCP_PREWARM=0 is the escape
  // hatch for the second kind (isPrewarmEnabled says what turning it off
  // costs). A WARM cache costs no spawn at all -- nothing here runs for a
  // server whose list is known and inside its refresh window.
  //
  // Cap-exempt in both directions, deliberately -- the reasoning is at the
  // cap check in runActivateOne. The consequence to know is that the
  // concurrent-server cap does not bound LIVE CHILD PROCESSES: this pass
  // spawns every dormant server, including ones an activate would be refused
  // for, so up to CONCURRENCY more children can be alive than the cap allows
  // loaded servers. Each is closed as soon as its tool list is in hand -- a
  // transient spike, never a retained server. server-cap.ts says the same
  // from its side.
  private async prewarmDormantServers(): Promise<void> {
    // Checked FIRST, ahead of the dormant scan, so an opt-out really does
    // mean "spawn nothing at startup" rather than "scan, then decline".
    // Said out loud once per session, because turning this off has a
    // visible consequence a user will otherwise report as a bug: a server
    // they just enabled cannot be called by tool name through exec until
    // they activate it, and find_tool sees its tools only where yaw-mcp
    // ships a bundled list for it (and, under YAW_MCP_TOOL_EXPOSURE=full,
    // it shows none of its tools in tools/list).
    // Only when the var is actually set -- the default path stays silent.
    if (!isPrewarmEnabled()) {
      log(
        "info",
        "Pre-warm disabled by YAW_MCP_PREWARM; servers with no learned tool list cannot be called by tool name, and find_tool sees them only where yaw-mcp ships a bundled list, until activated",
        {
          value: process.env.YAW_MCP_PREWARM,
        },
      );
      return;
    }

    // An already-connected namespace is never dormant, even when its
    // learned cache is past the refresh window: runActivateOne stamps a
    // fresh learnedAt on every real activation, and the connections here
    // (auto-loaded pack members, early explicit activates) are ones
    // prewarm didn't create and must not tear down. The isChanged gate
    // in the batch below covers the race where a namespace connects
    // between this snapshot and its activation turn.
    //
    // A server the spawn gate would refuse (today only the compliance floor
    // reaches here: getProfiledActiveServers already drops disabled and
    // profile-blocked ones) is not a candidate either. activateOne would
    // refuse it, the refusal records no backoff by design, and it would be
    // announced as pre-warming and warned about on every startup.
    const available = this.getProfiledActiveServers().filter(
      (s) => this.connections.get(s.namespace)?.status !== "connected" && this.spawnGatePasses(s),
    );
    // A server whose pre-warm failed recently -- in THIS broker or in any
    // other pane's (state.json) -- under the same launch config is skipped:
    // re-spawning a server that just failed (Docker daemon down, a declined
    // credential prompt, a missing binary) costs a spawn, a retry delay and
    // possibly a prompt in every new pane, and the answer will be the same.
    // Said once per startup, with when it retries, so the missing tools are
    // never a mystery; discover() carries the same note on a server whose
    // list still has to be learned (prewarmMustLearn). A backed-off
    // REVALIDATION gets no note there: its learned list is still served.
    const backedOff = available.flatMap((s) => {
      const failure = this.prewarmBackoffFor(s);
      return failure === null ? [] : [{ namespace: s.namespace, failure }];
    });
    if (backedOff.length > 0) {
      log("info", "Pre-warm skipping servers that failed recently; an explicit activate retries now", {
        servers: backedOff.map(({ namespace, failure }) => ({
          namespace,
          failedAt: new Date(failure.failedAt).toISOString(),
          retryAfter: new Date(failure.failedAt + PREWARM_FAILURE_BACKOFF_MS).toISOString(),
          error: failure.message,
        })),
      });
    }
    const skipped = new Set(backedOff.map((b) => b.namespace));
    const candidates = available.filter((s) => !skipped.has(s.namespace));
    // Two populations, one sweep. `dormant` has no list pre-warm can trust
    // (prewarmMustLearn): none at all, or one learned under a launch config
    // that has since changed, so spawning it is the only way to learn what it
    // offers -- that is the spawn the header describes. `revalidate` already
    // has one and is merely past TOOLCACHE_REFRESH_MS; its cached list is
    // being served right now (tools/list, discover, the deferred routes), so
    // this pass refreshes it in the BACKGROUND beside that answer rather than
    // as a precondition of anything. Before the split the two went through
    // the same branch and the weekly re-learn was indistinguishable from a
    // cold start -- which is what left readers (prewarmStillLearning /
    // prewarmCouldRoute) treating a warm cache as "still being learned" and
    // holding a call behind a wait whose only purpose is servers nothing is
    // known about yet.
    const dormant = candidates.filter((s) => this.prewarmMustLearn(s));
    const revalidate = candidates.filter((s) => !this.prewarmMustLearn(s) && this.learnedCacheStaleReason(s) === "age");
    if (dormant.length === 0 && revalidate.length === 0) return;

    if (dormant.length > 0) {
      log("info", "Pre-warming dormant servers", {
        count: dormant.length,
        namespaces: dormant.map((s) => s.namespace),
        // Why each one is being spawned, so a re-learn after a config edit
        // reads as intended rather than as a cache that failed to persist.
        reasons: Object.fromEntries(
          dormant.map((s) => [s.namespace, this.hasKnownTools(s) ? this.learnedCacheStaleReason(s) : "unknown"]),
        ),
      });
    }
    if (revalidate.length > 0) {
      log("info", "Revalidating learned tool lists past their refresh window", {
        count: revalidate.length,
        namespaces: revalidate.map((s) => s.namespace),
      });
    }

    // Learning first: a server that offers nothing yet is the one a client
    // cannot see at all, so it takes the earlier batches.
    const sweep = [
      ...dormant.map((server) => ({ server, revalidate: false })),
      ...revalidate.map((server) => ({ server, revalidate: true })),
    ];

    const CONCURRENCY = ConnectServer.ACTIVATION_CONCURRENCY;
    let anyPopulated = false;
    for (let i = 0; i < sweep.length; i += CONCURRENCY) {
      const batch = sweep.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async ({ server, revalidate: isRefresh }) => {
          // What the cache held before this attempt: a list stamped after it
          // means the attempt LEARNED (and only then hit an error), so a
          // failure must not be recorded over a success. See the catch.
          const learnedAtBefore = this.toolCacheLearnedAt.get(server.namespace);
          try {
            const result = await this.activateOne(server.namespace, undefined, /* fromPrewarm */ true);
            if (!result.ok) {
              // Release the claim activateOne(fromPrewarm) took. Prewarm owns
              // nothing here -- the activation failed, so there is no
              // connection to protect from a later explicit activate -- and a
              // claim left behind outlives this pass: a second prewarm sweep
              // (or any future reader of prewarmNamespaces) would read the
              // namespace as "currently claimed by prewarm" for the rest of
              // the session. Cheap now, and it stops the stale entry becoming
              // load-bearing later.
              this.prewarmNamespaces.delete(server.namespace);
              if (isRefresh) {
                // A failed REVALIDATION is not a lost answer: the list the
                // cache already holds stays served, so this is a background
                // nicety that did not run, not a server that is invisible.
                // Debug rather than warn -- the same server being down is a
                // warn on its next real activation, where it actually blocks
                // someone.
                log("debug", "Background revalidation of a learned tool list did not run", {
                  namespace: server.namespace,
                  message: result.message,
                });
                // Banked like a failed cold learn (same refusal exemption):
                // the list stays past its refresh window, so without this the
                // server is a revalidation candidate again in every new pane
                // -- two spawns, the retry sleep and possibly a credential
                // prompt each time, for as long as it stays down. The backoff
                // only suppresses the sweep; the served list, discover (whose
                // failure note is gated on prewarmMustLearn) and an explicit
                // activate are untouched.
                if (!result.refused) this.recordPrewarmFailure(server.namespace, result.message);
                return;
              }
              // A failed prewarm of a server with no list leaves it without
              // deferred routes for the session (unreachable by tool name,
              // ranked by find_tool only on a bundled list if yaw-mcp ships
              // one, absent from a full-exposure
              // tools/list) -- the exact UX prewarm exists to prevent. One re-learning after a config change keeps
              // serving its old list instead (discover says so). Never silent.
              log("warn", "Pre-warm could not learn a dormant server's tools", {
                namespace: server.namespace,
                message: result.message,
              });
              // A REFUSAL (shutting down, the entry changed under the launch,
              // a spawn gate) is not evidence the server cannot start; banked
              // as a failure it would back every other pane off for an hour
              // from a server nothing ever tried.
              if (!result.refused) this.recordPrewarmFailure(server.namespace, result.message);
              return;
            }
            // isChanged:false means runActivateOne's already-connected
            // early return fired -- someone else (an earlier batch's claimed
            // activate, auto-load, a client call) connected this namespace
            // after the dormant snapshot. Prewarm spawned nothing, so it
            // owns nothing to tear down; disconnecting here would kill a
            // LIVE connection. Drop the prewarm claim and leave it alone.
            if (!result.isChanged) {
              this.prewarmNamespaces.delete(server.namespace);
              return;
            }
            // Only disconnect if no explicit activate claimed this namespace
            // while the inflight promise was in flight. If an explicit activate
            // joined our shared promise, prewarmNamespaces will no longer
            // contain this namespace (activateOne with fromPrewarm=false clears
            // it), so we leave the connection alive for the user.
            if (!this.prewarmNamespaces.has(server.namespace)) {
              log("info", "Pre-warm skipping disconnect — namespace claimed by explicit activate", {
                namespace: server.namespace,
              });
              anyPopulated = true;
              return;
            }
            this.prewarmNamespaces.delete(server.namespace);
            // Immediately disconnect — the tool list is already in
            // this.toolCache, so getDeferredServers() surfaces the
            // server without us holding the upstream process alive.
            const conn = this.connections.get(server.namespace);
            if (conn) {
              await disconnectFromUpstream(conn).catch(() => {});
              // The shared teardown, which re-reads the map after the await
              // and only drops the entry when it is still OUR connection
              // (see forgetNamespace for the race). It also clears the
              // adaptive-patience latch, which a prewarm connection that
              // aged through observation ticks could otherwise leave behind
              // for the next load of the same namespace. A prewarm
              // connection has no sessionActivated / toolFilters entry to
              // lose: prewarm never advertises or filters.
              this.forgetNamespace(server.namespace, conn, "prewarm");
            }
            anyPopulated = true;
          } catch (err) {
            // Release the claim activateOne(fromPrewarm) took, as the
            // `!result.ok` branch does: a throw is the same outcome with a
            // different exit. Nothing prewarm owns survives it -- the
            // inflight promise is shared, so a rejection reaches every joiner
            // and nobody is handed a connection; an explicit joiner released
            // the claim itself when it joined, and the sweep's own teardown
            // releases it before its first await -- so this delete never
            // races a live owner. Left behind, the entry is NOT inert: the
            // cap accounting in evaluateCapFor reads prewarmNamespaces with
            // no inflight condition, so a stale claim on a namespace that
            // did connect (a throw after the connection landed) would exempt
            // it from the server cap until the next explicit activate of
            // that namespace cleared it, and this sweep's own
            // `prewarmNamespaces.has` check above reads it the same way. So
            // this delete is load-bearing, like the one in the `!result.ok`
            // branch.
            this.prewarmNamespaces.delete(server.namespace);
            const error = err instanceof Error ? err.message : String(err);
            log("warn", "Pre-warm of server failed", {
              namespace: server.namespace,
              error,
            });
            // Recorded only for an attempt that did not learn -- a cold learn
            // or a background revalidation alike (see the `isRefresh` branch
            // above for why a refresh is banked too): a throw AFTER the list
            // landed (teardown) is not a failed spawn, and a shutdown
            // mid-sweep is not the server's fault.
            const learned = this.toolCacheLearnedAt.get(server.namespace) !== learnedAtBefore;
            if (!learned && !this.shuttingDown) this.recordPrewarmFailure(server.namespace, error);
          }
        }),
      );
    }

    if (anyPopulated) {
      await this.refreshRoutesAndNotify();
    }
  }

  // One-shot nudge: if an YAW-MCP.md guide was loaded at startup but the
  // client hasn't read `yaw-mcp://guide` yet, append a short reminder to
  // the next meta-tool response. We only fire once per session — after
  // that the flag latches and we shut up. This is deliberately gentle
  // (a hint, not an error) because the guide is advisory; clients that
  // ignore it still work fine.
  private attachGuideNudge<T extends { content: Array<{ type: string; text: string }> }>(result: T): T {
    if (this.guideNudgeFired) return result;
    if (this.guideRead) return result;
    if (!this.guides.user && !this.guides.project) return result;
    this.guideNudgeFired = true;
    const sources = [this.guides.user?.path, this.guides.project?.path].filter(Boolean).join(", ");
    const text = `[yaw-mcp] Tip: read the \`yaw-mcp://guide\` resource for project-specific routing & credential guidance (from ${sources}). This hint appears once per session.`;
    // Appended as its OWN text block, never spliced into an existing one:
    // secrets, and exec once a step has run, return a single block whose
    // text is JSON.stringify of a documented payload (exec's pre-step-0
    // refusals are plain `exec: ...` text), and tacking prose onto that breaks
    // JSON.parse on the body the tool description promises. A separate
    // block keeps every documented body byte-identical. Building a fresh
    // content array (rather than pushing in place) also matters: some
    // callers hand us a result that is ALSO held elsewhere --
    // buildDiscoverOutput stores its result in discoverCache -- so
    // mutating content in place would bake this once-per-session hint
    // into the cached body and replay it on every cache hit for the rest
    // of the TTL.
    return { ...result, content: [...result.content, { type: "text", text }] };
  }

  private async handleToolCall(
    name: string,
    args: Record<string, unknown>,
    // `ctx.mcpReq.signal` rides along with the two progress fields because a
    // downstream cancel must abort the upstream call too, not just this
    // handler. The proxy path below forwards it. Typed as the progress
    // module's own narrowing of the handler context (ProgressContext) plus
    // the signal, rather than `any`: the SDK's full ServerContext carries
    // request-scoped fields this handler never reads, and the narrow shape is
    // what both callers (the tools/call handler and handleExec's per-step
    // call) satisfy.
    ctx?: { mcpReq?: NonNullable<NonNullable<ProgressContext>["mcpReq"]> & { signal?: AbortSignal } },
    // When deferLearning is set (exec steps), the proxy path does NOT record
    // the cross-session learning signal — handleExec records step-level,
    // cascading-blame credit instead so a failing consumer doesn't wrongly
    // sink the upstream that fed it.
    //
    // deferIdleTracking is the same idea for the idle reaper: an exec step
    // must not tick every OTHER namespace's idle counter, or a 10-step
    // pipeline on A ages B by 10 calls and can evict B mid-pipeline (the
    // step after next may be routed to it). handleExec ticks ONCE for the
    // whole pipeline instead — see the trackUsageForNamespaces call there.
    //
    // inputLeg is the 2026-07-28 round this call runs as (callToolCarryingInput).
    // Its reporter replaces the one made here: a second reporter on the same
    // progress token would restart the count, and progress must only rise.
    //
    // confirmed is set ONLY for an exec step: the wire names the pipeline's
    // up-front confirmation prompt covered (handleExec). Its presence is also
    // what marks the call as a step, which never asks on its own -- see the
    // confirm tier at the second policy gate below.
    opts?: {
      deferLearning?: boolean;
      deferIdleTracking?: boolean;
      inputLeg?: InputLeg;
      confirmed?: ReadonlySet<string>;
    },
    // `text` optional, matching routeToolCall (proxy.ts): the proxy path
    // returns the UPSTREAM's body, and an image / audio / resource content
    // block carries no text. The meta-tool branches below all produce text and
    // are assignable to this wider shape.
    //
    // `stepContent` is set ONLY for an exec step (opts.deferLearning): the
    // body as the upstream sent it, before the prune and the size cap below
    // rewrote `content`. handleExec binds $ref targets from it, so a later
    // step reads the real value -- an empty array the pruner dropped, a tail
    // the cap cut -- while the pruned/capped `content` is what the exec
    // reply echoes. Never set on the client-facing path, so it never reaches
    // the wire.
  ): Promise<{
    content: Array<{ type: string; text?: string }>;
    isError?: boolean;
    stepContent?: Array<{ type: string; text?: string }>;
  }> {
    const progress = opts?.inputLeg?.progress ?? createProgressReporter(ctx);
    // A 2026-07-28 round that posts a secret-entry prompt is answered
    // input_required, its reply is never read, and the client's retry runs
    // this call again from the top (callToolCarryingInput). The once-per-
    // session guide nudge and the observation tick are therefore left to the
    // round that completes: spent here, the nudge latched on a reply nobody
    // saw and was never delivered, and the tick aged every loaded server
    // twice for one call. Each is decided after its handler has run, which is
    // when the round's prompt (if any) has been posted.
    const awaitingInput = (): boolean => Boolean(opts?.inputLeg?.ask);
    const nudge = <T extends { content: Array<{ type: string; text: string }> }>(result: T): T =>
      awaitingInput() ? result : this.attachGuideNudge(result);
    const observe = <T>(result: T, credited?: string[]): Promise<T> =>
      awaitingInput() ? Promise.resolve(result) : this.observed(result, credited);
    // THE meta-tool boundary. Everything about why it is here and not
    // anywhere else is on maybeReloadBundles; the two load-bearing facts at
    // this call site are that it runs BEFORE any branch below reads
    // this.config, and that the guard excludes proxied tool calls -- which
    // are exactly the calls a reload could invalidate.
    // Cast for the same reason handleExec's preflight casts it: META_TOOL_NAMES
    // is a Set over the literal meta-tool names and `name` is a client-supplied
    // string. Widening `.has()` keeps the runtime check intact.
    if ((META_TOOL_NAMES as Set<string>).has(name)) await this.maybeReloadBundles();
    if (name === META_TOOLS.discover.name) {
      // listOnly: a client UI (a /mcp panel, a status line) listing what is
      // installed, not a model browsing. Every side effect of the model-facing
      // path is skipped: no auto-warm (an activation), no observation tick
      // (which ages idle servers toward eviction), no once-per-session guide
      // nudge (which would be spent on a UI the model never reads), and no
      // install-candidates block (the shell-history scan + recordNudges, which
      // spends the per-CLI cooldown). The server listing itself is the same
      // text a plain call renders. Strict `=== true`, like the other
      // typeof-guarded args: the low-level Server does not validate input
      // against inputSchema, and a stray truthy string must not silently
      // switch a model's discover onto the side-effect-free path.
      // A blank `server` is NO focus, not a focus on the namespace "": a model
      // that fills every optional string arg with "" must get the listing, and
      // handleDiscover tests the focus by `!== undefined` (unlike `context`,
      // which it tests by truthiness), so the coercion has to happen here.
      // Trimmed for the same reason -- no namespace is whitespace -- and the
      // trimmed value is the focus, so "gh " focuses on the installed gh
      // rather than missing it.
      const focusArg = typeof args.server === "string" ? args.server.trim() : "";
      const focus = focusArg.length > 0 ? focusArg : undefined;
      if (args.listOnly === true) {
        return this.handleDiscover(
          typeof args.context === "string" ? args.context : undefined,
          focus,
          /* listOnly */ true,
        );
      }
      // When the LLM supplies task context, automatically warm the top
      // confident candidate so a one-shot discover() is enough to start
      // calling tools. Ambiguous queries fall through to the manual list.
      // typeof guard like every sibling arg (intent, server, tool): the
      // low-level Server does not validate tool input against inputSchema,
      // so a non-string context from a misbehaving client would otherwise
      // survive the `!context` falsiness check and throw a TypeError inside
      // the BM25 tokenizer -- surfacing as a raw JSON-RPC internal error
      // instead of a tool result.
      // Ticked like every other observation meta-tool, CREDITING the server
      // auto-warm picked. runActivateOne resets a freshly-loaded namespace to
      // zero idle, but the tick runs AFTER the handler and ages every
      // connected namespace it is not told about -- so without the credit
      // the server discover just decided was the relevant one came out of
      // its own discover one tick idle, and the already-connected shortcut
      // (no activation, nothing reset) aged it like any bystander.
      const warmed: string[] = [];
      const discovered = nudge(
        await this.handleDiscoverWithAutoWarm(
          typeof args.context === "string" ? args.context : undefined,
          progress,
          // Single-server focus is a RENDER filter (see the param doc on
          // handleDiscoverWithAutoWarm): it bounds which cards and tool
          // names get printed without touching the ranker or the auto-warm
          // decision, so it composes with the observation tick above rather
          // than competing with it -- a focused discover still ages the
          // OTHER namespaces exactly like an unfocused one.
          focus,
          (ns) => warmed.push(ns),
        ),
      );
      // The focused namespace itself is credited when it is loaded: reading
      // one server's full tool list is inspecting THAT server, and without
      // the credit a model studying the server it just activated aged it
      // toward eviction with its own inspection calls. Read after the handler
      // (the loaded set can move under it), and only for a namespace actually
      // in the map -- crediting an unloaded one would start an idle count for
      // a connection that does not exist.
      if (focus !== undefined && this.connections.has(focus) && !warmed.includes(focus)) warmed.push(focus);
      return observe(discovered, warmed);
    }
    if (name === META_TOOLS.dispatch.name) {
      const intent = typeof args.intent === "string" ? args.intent : "";
      const budget =
        typeof args.budget === "number" && Number.isFinite(args.budget) ? args.budget : DISPATCH_DEFAULT_BUDGET;
      // Per-call override of the routing effort dial (off|auto|aggressive);
      // falls back to YAW_MCP_ROUTE_EFFORT when absent. See sampling-rank.ts.
      const routeEffort = typeof args.routeEffort === "string" ? args.routeEffort : undefined;
      return nudge(await this.handleDispatch(intent, budget, progress, routeEffort));
    }
    if (name === META_TOOLS.activate.name) {
      const namespaces = resolveNamespaces(args);
      // `tools` is only meaningful when activating a single server —
      // a flat list of bare names has no unambiguous mapping to a
      // multi-server call. For any other shape the filter is reset
      // (see handleActivate), matching the "activate without tools
      // clears the filter" rule.
      //
      // Non-string entries are DROPPED, not fatal -- the same rule
      // resolveNamespaces applies to `servers`. The raw value is untyped tool
      // input, and discarding the whole array on one bad entry handed a
      // malformed NARROWING request to the clear-the-filter branch, so
      // `tools: ["foo", 42]` widened the advertised surface to every tool.
      // Only when nothing usable survives does the request mean "no filter".
      let toolsFilter: string[] | undefined;
      if (namespaces.length === 1 && Array.isArray(args.tools)) {
        const names = args.tools.filter((t): t is string => typeof t === "string" && t.length > 0);
        toolsFilter = names.length > 0 ? names : undefined;
      }
      const result = await this.handleActivate(namespaces, progress, toolsFilter);
      return nudge(result);
    }
    if (name === META_TOOLS.deactivate.name) {
      const namespaces = resolveNamespaces(args);
      const result = await this.handleDeactivate(namespaces);
      return nudge(result);
    }
    if (name === META_TOOLS.health.name) {
      return observe(nudge(this.handleHealth()));
    }
    if (name === META_TOOLS.readTool.name) {
      const serverArg = typeof args.server === "string" ? args.server : "";
      const toolArg = typeof args.tool === "string" ? args.tool : "";
      const result = await this.handleReadTool(serverArg, toolArg, progress);
      // Credits the server it read when that server is LOADED, for the same
      // reason a focused discover does (above): reading a loaded server's
      // schemas must not age it. A transient read of an unloaded server
      // registers nothing in this.connections, so there is nothing to credit.
      return observe(nudge(result), this.connections.has(serverArg) ? [serverArg] : []);
    }
    if (name === META_TOOLS.suggest.name) {
      return observe(nudge(this.handleSuggest()));
    }
    if (name === META_TOOLS.findTool.name) {
      // typeof guard like every sibling arg: the low-level Server does not
      // validate input against inputSchema, so a non-string query from a
      // misbehaving client would otherwise reach the tokenizer and throw a
      // raw TypeError out as a JSON-RPC internal error.
      const q = typeof args.query === "string" ? args.query : "";
      const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : undefined;
      return observe(nudge(await this.handleFindTool(q, limit)));
    }
    if (name === META_TOOLS.exec.name) {
      const result = await this.handleExec(args, ctx?.mcpReq?.signal, opts?.inputLeg);
      return nudge(result);
    }
    if (name === META_TOOLS.bundles.name) {
      const action = args.action === "match" ? "match" : "list";
      return observe(nudge(this.handleBundles(action)));
    }
    if (name === META_TOOLS.secrets.name) {
      const serverArg = typeof args.server === "string" ? args.server : undefined;
      return observe(nudge(await this.handleSecretsReport(serverArg)));
    }

    // Resolve an input alias (a bare upstream name only one server has, #232)
    // to its wire name BEFORE the deny gate, so every check below -- deny,
    // server refusal, route lookup, dispatch -- runs on the name that will
    // actually be called, and an alias can never step around blockedTools.
    // A known route resolves to itself; an unknown name stays as typed and
    // reaches routeToolCall's "Unknown tool" exactly as before.
    const resolved = this.resolveToolName(name);
    // Call-ledger bookkeeping for the proxied path. `via` is how the call got
    // here: handleExec is the only caller that sets deferLearning. A fault is
    // yaw-mcp failing to route the call, so it carries no duration or size. A
    // 2026-07-28 round that posted a prompt is not recorded: its reply is
    // never read and the client's retry runs this again (see awaitingInput).
    const via: LedgerVia = opts?.deferLearning ? "exec" : "direct";
    const ledgerFault = (ns: string | null, tool: string): void => {
      if (!awaitingInput()) this.ledgerEvent({ kind: "call", ns, tool, via, outcome: "fault" });
    };
    if (resolved.kind === "ambiguous") {
      ledgerFault(null, name);
      return brandRoutingFault({
        content: [{ type: "text", text: ConnectServer.ambiguousToolText(name, resolved.candidates) }],
        isError: true,
      });
    }
    if (resolved.kind === "route") name = resolved.wire;

    // Per-tool deny gate. Runs here, and the position is the property:
    // AFTER every meta-tool branch, so the control surface the user manages
    // the block WITH can never be blocked; and BEFORE the route snapshot,
    // because the deferred branch below calls activateOne, which spawns the
    // upstream's configured command with its vault-resolved env. A gate one
    // block later would start the process and inject the credential before
    // refusing -- enforcement that arrives after the side effect.
    //
    // The refusal is BRANDED as a routing fault. handleExec books a persisted
    // 0.0 reliability outcome against the upstream for any step result that is
    // not branded, and routes stay complete for a blocked tool -- so an
    // unbranded refusal would punish a perfectly healthy server for the user's
    // own policy. The exec preflight normally keeps this path unreachable from
    // exec, but that is a UX layer a refactor could reorder.
    if (this.isToolDenied(name)) {
      this.ledgerBlockedTool(name, via);
      return brandRoutingFault({
        content: [
          {
            type: "text",
            text: `Tool "${name}" is blocked by the "blockedTools" list in ${this.blockedToolsSource()}. Report the block to the user instead of routing around it (a shell command, another server); if it should be callable, the entry must be removed and this MCP client restarted.`,
          },
        ],
        isError: true,
      });
    }
    // The allow-list and read-only tiers, at the same position and for the
    // same reason: both can be decided before anything is spawned. A read-only
    // server that is not connected yet answers "pending" (its annotations are
    // unknown) and falls through; the second gate below, which runs once the
    // tool's live definition is in hand, is the authority for it.
    const earlyVerdict = this.toolVerdictForWire(name);
    if (isRefusal(earlyVerdict)) {
      this.ledgerToolRefusal(name, via, earlyVerdict);
      return brandRoutingFault({
        content: [{ type: "text", text: this.toolRefusalText(name, earlyVerdict) }],
        isError: true,
      });
    }
    // The same position, for a tool whose whole SERVER is refused. A connection
    // can outlive the decision: a bundles.json reload can reveal that a running
    // server shares its launch identity with a blocked one.
    const serverRefusal = this.toolRouteRefusal(name);
    if (serverRefusal) {
      const refused = this.toolRoutes.get(name);
      this.ledgerEvent({
        kind: "refusal",
        ns: refused?.namespace ?? null,
        tool: refused?.originalName ?? name,
        via,
        outcome: "refused",
        reason: "server-policy",
      });
      return brandRoutingFault({ content: [{ type: "text", text: serverRefusal }], isError: true });
    }

    // Snapshot routes at method entry. rebuildRoutes() may fire during
    // the auto-reconnect awaits below (via onUpstreamListChanged from
    // any other connection, or via trackUsageForNamespaces on a
    // concurrent tool call) and replace this.toolRoutes with a fresh
    // Map. Re-reading this.toolRoutes later would dispatch against a
    // map whose contents don't match the route we already captured —
    // so use the snapshot consistently from lookup through call.
    let routes = this.toolRoutes;
    let route = routes.get(name);

    // Deferred route: the server was advertised in tools/list from its
    // cached tool set but isn't connected yet. Activate now, rebuild
    // routes, notify the client that the list changed (so the real
    // inputSchema supersedes the placeholder), then re-dispatch through
    // the fresh routes. activateOne dedupes concurrent activations and
    // handles elicitation + retries.
    if (route?.deferred) {
      // Capture the namespace before the re-snapshot below reassigns
      // `route` (which can go undefined). The messages downstream must
      // name the namespace we activated, matching the reconnect path.
      const deferredNs = route.namespace;
      const deferredTool = route.originalName;
      // Sampled BEFORE activateOne, exactly like the reconnect path below:
      // false means this call STARTS the activation (its initiator), true
      // means it JOINS one already in flight, so only the initiator sends
      // the list_changed triplet. Without it, N parallel first-calls on one
      // dormant server each emitted three notifications and made the client
      // refetch the whole catalog N times for a single load. Joining a
      // PREWARM inflight does not count as joining, and the sample has to
      // precede the call -- both in joinsNotifyingActivation.
      const joinedExisting = this.joinsNotifyingActivation(deferredNs);
      progress?.(`Loading "${deferredNs}" on first tools/call…`);
      const activation = await this.activateOne(deferredNs, progress);
      if (!activation.ok) {
        ledgerFault(deferredNs, deferredTool);
        return brandRoutingFault({
          content: [
            {
              type: "text",
              text: `Server "${deferredNs}" ${ROUTING_FAULT_LOAD_FAILED}: ${activation.message}`,
            },
          ],
          isError: true,
        });
      }
      // Rebuild unconditionally on a successful activation, NOT only when
      // isChanged. We got here holding a `deferred` route, so toolRoutes is
      // stale by construction; isChanged is false whenever the namespace was
      // already connected (auto-warmed by discover, loaded by dispatch, or
      // activated concurrently), and gating on it left the deferred entry in
      // place — which then fails the re-snapshot below with the misleading
      // "no longer available" error that no retry can clear. The NOTIFY half
      // is the initiator's job only (see joinedExisting above); a joiner
      // still rebuilds locally, which is synchronous, idempotent and silent.
      await this.refreshRoutesAfterActivation(joinedExisting);
      // Re-snapshot against fresh routes. If the upstream no longer
      // exposes a tool by this name (cache was stale), fall through to
      // the routes.get(name) miss path below with a clear message.
      routes = this.toolRoutes;
      route = routes.get(name);
      if (!route || route.deferred) {
        ledgerFault(deferredNs, deferredTool);
        return brandRoutingFault({
          content: [
            {
              type: "text",
              text: `Tool "${name}" is ${ROUTING_FAULT_TOOL_GONE} after loading "${deferredNs}" — the upstream's tool set changed. Call mcp_connect_discover to list the current tools for that namespace.`,
            },
          ],
          isError: true,
        });
      }
    }

    if (route) {
      // Capture the namespace once: `route` is reassigned by the re-snapshot
      // below (and is captured in the .find closure), which widens it back to
      // Route | undefined for the rest of this block. The namespace being
      // reconnected is invariant across the re-snapshot, so a stable local
      // keeps the in-block references correctly typed.
      const ns = route.namespace;
      const reconnectTool = route.originalName;
      const conn = this.connections.get(ns);
      if (conn && conn.status === "error") {
        const serverConfig = this.config?.servers.find((s) => s.namespace === ns);
        if (serverConfig) {
          // Route the reconnect through activateOne rather than calling
          // connectToUpstream inline. The inline path was a second,
          // unguarded activation surface: it bypassed the in-flight dedup,
          // the server cap (with a self-allowance for the slot this
          // namespace already owns -- see evaluateCapFor), the
          // compliance/profile gates, the shuttingDown latch, and the
          // toolCache/learnedAt/activationFailures refresh. activateOne
          // provides all of those plus the same retry and elicited-env
          // re-injection semantics (runActivateOne merges this.elicitedEnv
          // and retries once).
          //
          // ORDER MATTERS: the dead transport is closed AFTER the
          // activation settles, never before. The old shape disconnected
          // first, and disconnectFromUpstream flips status to
          // "disconnected" synchronously -- so for the whole respawn await,
          // a concurrent tools/call failed this branch's status === "error"
          // gate, fell through to routeToolCall, and got a spurious "no
          // longer connected" fault while yaw-mcp was itself
          // mid-reconnect. Leaving the error-state entry in the map keeps
          // every concurrent caller entering THIS branch, where
          // activateOne's dedup makes them all await the one shared
          // respawn. On success runActivateOne replaces the map entry and
          // starts a close of the one it displaced without awaiting it; the
          // close below is the AWAITED one (and the only one on the failure
          // path, where nothing is displaced).
          const staleConn = conn;
          // Sampled BEFORE activateOne: false means we are about to START
          // the activation (its initiator); true means we will JOIN one
          // already in flight. Used below to send the list_changed
          // notifications exactly once per reconnect. The same predicate as
          // the deferred path, prewarm exclusion included: this used to be a
          // bare inflight check, so a reconnect that joined a prewarm
          // inflight left its list_changed to the end of the sweep.
          const joinedExisting = this.joinsNotifyingActivation(ns);
          progress?.(`Reconnecting "${ns}"…`);
          const activation = await this.activateOne(ns, progress);
          if (!activation.ok) {
            // Close the dead transport (idempotent, swallows errors), then
            // restore "error" so a later call can still retry -- this
            // branch gates on it.
            await disconnectFromUpstream(staleConn);
            staleConn.status = "error";
            log("error", "Auto-reconnect failed", { namespace: ns, error: activation.message });
            ledgerFault(ns, reconnectTool);
            return brandRoutingFault({
              content: [
                {
                  type: "text",
                  text: `Server "${ns}" disconnected and ${ROUTING_FAULT_RECONNECT_FAILED}: ${activation.message} Use mcp_connect_activate with server "${ns}" to reload it manually.`,
                },
              ],
              isError: true,
            });
          }
          // Success: the map now holds the fresh connection; close the
          // orphaned old transport. The guard's ONE invariant is never
          // closing the connection currently in the map (the live one).
          // Every sharer of a deduped activation passes the check and
          // closes staleConn -- that repeat close is safe only because
          // disconnectFromUpstream is idempotent and swallows close errors
          // (and the "error" status means the transport was already dead).
          // Do not make disconnectFromUpstream non-idempotent.
          if (this.connections.get(ns) !== staleConn) {
            await disconnectFromUpstream(staleConn);
          }
          log("info", "Auto-reconnected to upstream", { namespace: ns });
          // Rebuild is needed by construction (we got here holding a route
          // into a dead connection, and the fresh upstream's tool set may
          // differ) -- so EVERY sharer rebuilds the routing tables locally
          // (synchronous, idempotent, no wire traffic) before its own
          // re-dispatch. The list_changed NOTIFICATIONS, though, go out
          // once per reconnect: only the activation's initiator sends
          // them. Notifying per sharer emitted N x three list_changed
          // triplets (and N list refetches from clients like Claude Code)
          // for one reconnect. If the upstream no longer exposes a tool by
          // this name, surface the same clear "no longer available"
          // message the deferred path emits.
          await this.refreshRoutesAfterActivation(joinedExisting);
          routes = this.toolRoutes;
          route = routes.get(name);
          if (!route || route.deferred) {
            ledgerFault(ns, reconnectTool);
            return brandRoutingFault({
              content: [
                {
                  type: "text",
                  text: `Tool "${name}" is ${ROUTING_FAULT_TOOL_GONE} after reconnecting "${ns}" — the upstream's tool set changed. Call mcp_connect_discover to list the current tools for that namespace.`,
                },
              ],
              isError: true,
            });
          }
        }
      }
    }

    // Second tool-policy gate, immediately before the call is routed. By now a
    // dormant server has been loaded and a dead one reconnected, so the tool's
    // LIVE annotations are in hand: this is the gate that decides read-only
    // for a server the first gate could only call "pending", and the one
    // place the confirm tier asks. Asking here rather than before the load
    // costs a spawn the spawn gate already allowed, and buys a prompt that
    // names the real tool -- destructiveHint cannot be read off a cache that
    // keeps names only. Refusals are branded for the same reason as above.
    if (route) {
      const verdict = this.toolVerdictForWire(name);
      if (isRefusal(verdict) || verdict.kind === "pending") {
        this.ledgerToolRefusal(name, via, verdict);
        return brandRoutingFault({
          content: [{ type: "text", text: this.toolRefusalText(name, verdict) }],
          isError: true,
        });
      }
      if (verdict.kind === "confirm" && !opts?.confirmed?.has(name)) {
        const item: ConfirmItem = {
          wire: name,
          namespace: route.namespace,
          toolName: route.originalName,
          why: verdict.why,
        };
        // An exec step never asks: the pipeline asked once, before step 0,
        // for every step it could see needed it (handleExec). A need that
        // only shows up mid-pipeline is refused rather than raised between
        // side effects, where a "no" would leave the earlier steps done.
        const refusal =
          opts?.confirmed !== undefined
            ? this.confirmRefusal(
                [item],
                `mcp_connect_exec asks before its first step, and this step's tool was not known to need it then (its server was not loaded). Call "${name}" directly so the user can be asked.`,
              )
            : await this.confirmGate([item], args, opts?.inputLeg);
        if (refusal) return refusal;
      }
    }

    // Capture the connection ref BEFORE the await. The map entry for this
    // namespace can be swapped out from under the call while the upstream
    // is working -- an auto-reconnect re-registering under the same key, the
    // idle reaper or prewarm teardown deleting it -- and the health stats
    // below must be booked on the connection that actually served the call,
    // not on whatever holds the key afterwards (or on nothing).
    const connForHealth = route ? this.connections.get(route.namespace) : undefined;

    // Mark the namespace busy for the duration of the upstream call. The
    // idle reaper (trackUsageForNamespaces) runs on OTHER calls'
    // completions, and this namespace's idle counter is only reset AFTER
    // this call returns — so without the marker a burst of short calls to A
    // can tip a slow, still-in-flight B over its threshold, close B's
    // transport, reject the user's pending call, and book the rejection as
    // B's own 0.0 reward.
    const callNamespace = route?.namespace;
    if (callNamespace !== undefined) {
      this.inflightCalls.set(callNamespace, (this.inflightCalls.get(callNamespace) ?? 0) + 1);
    }
    const startMs = Date.now();
    // Route against the snapshot, not this.toolRoutes, so a rebuild
    // between the initial lookup and this call can't misdirect us.
    let result: { content: Array<{ type: string; text?: string }>; isError?: boolean };
    try {
      result = await routeToolCall(name, args, routes, this.connections, {
        // Cancellation crosses the hop: the SDK sends notifications/cancelled
        // upstream and rejects the pending call, instead of leaving it to run
        // to CALL_TIMEOUT after the client that wanted it has gone.
        signal: ctx?.mcpReq?.signal,
        // Relay upstream progress under the DOWNSTREAM token, and only when
        // the client asked -- see isProgressRequested. `progress` is the same
        // reporter the meta-tool branches use, so its monotonic clamp keeps
        // the sequence legal even if activation already emitted under this
        // token earlier in the call.
        onprogress: isProgressRequested(ctx)
          ? (p) => progress(p.message ?? `${route?.namespace ?? "upstream"} working`, p.progress, p.total)
          : undefined,
      });
    } finally {
      if (callNamespace !== undefined) {
        const remaining = (this.inflightCalls.get(callNamespace) ?? 1) - 1;
        if (remaining > 0) this.inflightCalls.set(callNamespace, remaining);
        else this.inflightCalls.delete(callNamespace);
      }
    }
    const latencyMs = Date.now() - startMs;

    // Measured once, here, for both readers: the call ledger just below and
    // the result-byte accounting further down (see "measurement half").
    const upstreamBytes = measureResultBytes(result);
    // One ledger line for every call that reached routeToolCall, the
    // unknown-tool miss included (no route: a fault with no server). Taken
    // BEFORE the prune and the size cap rewrite the body, so `bytes` is what
    // the upstream sent. Only the size and, for an error, its category are
    // kept -- the category is derived from the error text here in memory and
    // the text itself goes nowhere.
    {
      const failed = result.isError === true;
      const outcome =
        failed && isCancelledResult(result)
          ? "cancelled"
          : failed && isRoutingFaultResult(result)
            ? "fault"
            : failed
              ? "error"
              : "ok";
      this.ledgerEvent({
        kind: "call",
        ns: route?.namespace ?? null,
        tool: route?.originalName ?? name,
        via,
        outcome,
        ...(outcome === "error" ? { category: classifyError(firstResultText(result)) } : {}),
        ms: latencyMs,
        bytes: upstreamBytes,
      });
    }

    if (route) {
      // yaw-mcp's own routing faults (stale toolCache, dropped connection,
      // failed auto-reconnect, failed deferred load) say nothing about the
      // upstream's reliability. Keep them out of the health error stats,
      // the learning signal, the reward grader, and the graded redispatch
      // reply below -- the same guard handleExec applies to its step
      // attribution. Without this, any call landing in the window between
      // disconnectFromUpstream and connections.delete (idle reaper, prewarm
      // teardown) booked a 0.0 outcome against a healthy server for
      // yaw-mcp's own fault -- exactly what the ROUTING_FAULT_* comment
      // above promises does not happen. Checked STRUCTURALLY (the brand
      // every fault emitter attaches), not by text: an upstream error that
      // happens to contain a marker phrase must still be booked.
      const routingFault = result.isError === true && isRoutingFaultResult(result);
      // A client-cancelled call is the OTHER kind of non-observation. It is
      // not yaw-mcp's fault (so not a routing fault) and not the upstream's
      // (so not an error to book): the user withdrew the request while a
      // healthy server was still working on it. Same structural brand check
      // as above, for the same reason -- the abort rejects as -32001, which a
      // real MCP_CALL_TIMEOUT also does, so text and code cannot separate them.
      const cancelled = result.isError === true && isCancelledResult(result);
      const nonObservation = routingFault || cancelled;
      // A routing fault is a NON-observation for health, not a success: it
      // must skip totalCalls and totalLatencyMs as well as errorCount.
      // Booking the call without the error would dilute a genuinely flaky
      // server's error rate toward 0 (healthFactor is errorCount /
      // totalCalls), push totalCalls past the observation floor with zero
      // real upstream observations, and drag average latency toward the
      // fault's near-0ms -- the opposite bias, not neutrality.
      if (connForHealth && !nonObservation) {
        connForHealth.health.totalCalls++;
        connForHealth.health.totalLatencyMs += latencyMs;
        if (result.isError) {
          connForHealth.health.errorCount++;
          connForHealth.health.lastErrorMessage = result.content[0]?.text;
          connForHealth.health.lastErrorAt = new Date().toISOString();
        }
      }

      // Result-byte accounting, measurement half. The counter is booked
      // further down, AFTER pruneContent and capContent have run, because the
      // two numbers only mean anything as a pair -- the claim being measured
      // is the DELTA between what the upstream sent and what left this broker,
      // and splitting the booking across two sites is how a pair drifts apart.
      // So the reading (`upstreamBytes`, taken just above this block, where the
      // call ledger shares it) precedes the pruner, which rewrites
      // result.content a few lines down, and both halves are written at the
      // one site below.
      //
      // Deliberately UNCONDITIONAL, so that the whole rule about what may be
      // booked lives in one guard below rather than half here and half there.
      // The only calls this measures and then discards are the ones that guard
      // excludes -- a routing fault, a cancel, a vanished connection -- and all
      // three carry a sentence of error text, so the serialize it costs is a
      // few hundred bytes on a path that is already an error.

      // Snapshot for an exec step BEFORE either rewrite below touches
      // `content` (see the return type). Both passes build a new array and
      // new text blocks rather than editing in place, so holding the old
      // reference is enough. Not taken on the client-facing path: the
      // snapshot would only be garbage there, and must never be echoed.
      const stepContent = opts?.deferLearning && Array.isArray(result.content) ? result.content : undefined;

      // Prune the response before it hits the LLM. Rules are
      // conservative (drop null / undefined / empty collections,
      // collapse runs of blank lines) so we trim obvious dead weight
      // without changing meaning. Disable with YAW_MCP_PRUNE_RESPONSES=0
      // if a caller needs the exact upstream bytes through.
      //
      // Error responses skip pruning entirely — the text IS the error
      // message, and stripping nulls or collapsing whitespace could
      // obscure it.
      //
      // A result carrying `structuredContent` skips pruning too. Per MCP
      // 2025-06-18 a tool with an outputSchema returns BOTH the structured
      // payload and a text fallback that is supposed to mirror it, and the
      // proxy passes structuredContent through verbatim (types.ts). Pruning
      // only the text side makes the two representations of one result
      // disagree -- a required field whose value is null survives in
      // structuredContent and vanishes from the text -- which is worse for a
      // reader than the bytes the prune would have saved. The cast is because
      // handleToolCall's local result type names only content/isError; the
      // field rides along at runtime from the upstream body.
      const hasStructuredContent = (result as { structuredContent?: unknown }).structuredContent !== undefined;
      if (!result.isError && !hasStructuredContent && Array.isArray(result.content)) {
        try {
          const pr = pruneContent(result.content as Content[]);
          // Only swap in the pruned body when it's actually smaller,
          // per the MIN_SAVINGS_RATIO check inside pruneContent.
          if (pr.bytesPruned < pr.bytesRaw) result.content = pr.content;
        } catch (err: any) {
          // Pruner should never throw; if it does, pass the upstream
          // content through untouched rather than failing the call.
          log("warn", "pruneContent failed", { error: err?.message });
        }
      }

      // Hard ceiling, applied AFTER pruning and to EVERY result -- error and
      // structured included, where the prune pass deliberately stands down.
      // Pruning is a savings pass that gives up when the win is marginal, so
      // it bounds nothing: a tool returning a whole log file walks through it
      // untouched. This is the one door in the broker that was never watched,
      // and a single oversized reply undoes every other budget in the process.
      //
      // The cut is LOUD by construction (capContent appends a marker saying
      // what was dropped), because a silently truncated log reads to the model
      // as a complete one. structuredContent is NOT capped -- the proxy passes
      // it through verbatim and cutting one side of a structured/text pair
      // would make the two disagree -- so a structured-output tool can still
      // return an unbounded payload. Named here rather than implied.
      try {
        const maxBytes = resolveMaxResultBytes();
        if (maxBytes > 0 && Array.isArray(result.content)) {
          const cr = capContent(result.content as CapContent[], maxBytes);
          if (cr.capped) {
            result.content = cr.content as typeof result.content;
            // `bytesRaw` is the content array alone, because that is the body
            // that was compared against `maxBytes` and the figure the notice
            // quotes to the model -- folding uncappable bytes into it would
            // make both of those sentences false. But structuredContent rides
            // through untouched, and an operator reconciling this line against
            // the health counter (which books content and structuredContent
            // together) would otherwise be left with an unexplained gap the
            // size of a payload nothing here bounded. So it is named, next to
            // the number rather than inside it. Omitted when there is none,
            // and when it will not serialize -- the cap logs what it measured,
            // never a guess.
            const structuredBytes = hasStructuredContent
              ? serializedBytes((result as { structuredContent?: unknown }).structuredContent)
              : 0;
            log("warn", "Tool result exceeded the size ceiling and was cut", {
              namespace: route.namespace,
              tool: route.originalName,
              bytesRaw: cr.bytesRaw,
              maxBytes,
              ...(Number.isFinite(structuredBytes) && structuredBytes > 0
                ? { bytesStructuredUncapped: structuredBytes }
                : {}),
            });
          }
        }
      } catch (err: any) {
        // Same posture as the pruner above: a ceiling that throws must not
        // fail the user's call.
        log("warn", "capContent failed", { error: err?.message });
      }

      // Result-byte accounting, booking half -- see the measurement above for
      // why it sits here rather than in the health block. This is the last
      // point at which result.content is what handleToolCall will hand back,
      // so `downstream` is the post-prune, post-cap body and the difference
      // from `upstream` is exactly what the two passes above removed.
      //
      // The guard is the health counters' guard, verbatim, and for the same
      // reason. A routing fault never reached the upstream at all; a cancelled
      // call reached it but was withdrawn before the answer came back. Either
      // way what is in hand is an error sentence yaw-mcp or the SDK wrote, not
      // a body the server returned -- booking it would make a dead server look
      // chatty and put a trim percentage on bytes no upstream ever sent.
      //
      // Book BOTH or NEITHER. An unserializable body measures as null on
      // either side, and booking the half that succeeded would invent a
      // saving (or a cost) out of a failed measurement -- the same "a
      // non-observation is not a zero" rule the health counters follow.
      if (connForHealth && !nonObservation && upstreamBytes !== null) {
        const downstreamBytes = measureResultBytes(result);
        if (downstreamBytes !== null) {
          connForHealth.health.resultBytesUpstream += upstreamBytes;
          connForHealth.health.resultBytesDownstream += downstreamBytes;
        }
      }
      // Cross-session learning signal — GRADED, not binary. recordOutcome
      // records both the dispatch (denominator) and a quality-weighted
      // credit in [0,1]: a clean-but-empty or error-shaped 200 no longer
      // banks full credit (see reward.ts/computeOutcomeReward). This is the
      // ground truth that boostFactor + formatReliabilityWarning + the
      // cross-session reliability block in handleHealth all read — activation
      // success is deliberately NOT counted here (see handleDispatch). Exec
      // steps defer it (opts.deferLearning) for step-level attribution.
      if (!opts?.deferLearning && !nonObservation) {
        const reward = computeOutcomeReward(result);
        this.learning.recordOutcome(route.namespace, reward);
        this.scheduleStateSave();
        // The learning counters feed discover's `usage:` / `reliability:`
        // lines, which the cache key doesn't cover — drop the memo so the
        // next discover reflects the call that just happened.
        this.invalidateDiscoverCache();
        // Optional LLM grader (opt-in, YAW_MCP_REWARD_GRADER): on the uncertain
        // heuristic bands only, ask the client LLM whether the call actually
        // accomplished the goal and revise the credit in the BACKGROUND. The
        // tool result is not held up -- the correction lands when the grade does.
        if (isRewardGraderEnabled() && isUncertainReward(reward)) {
          void this.refineRewardInBackground(route.namespace, reward, {
            intent: this.lastIntentByNamespace.get(route.namespace),
            toolName: route.originalName,
            resultText: firstResultText(result),
          });
        }
      }

      // Re-dispatch routing-miss tracking: record whether the server the
      // model most recently dispatched to produced a clean reply. An
      // abandoned clean reply becomes a negative signal when a similar
      // intent later re-routes elsewhere (detectMiss in handleDispatch).
      // OUTSIDE the deferLearning guard, like packDetector below: exec
      // steps are real USAGE of the namespace even though their learning
      // credit is attributed per step by handleExec. Skipping them let
      // detectMiss flag a server as an abandoned "loser" after a
      // direct-call-then-exec sequence in which the model never left it.
      if (!nonObservation) {
        this.redispatch.markReply(route.namespace, !result.isError);
      } else {
        // Neither kind of non-observation may GRADE the record. A cancelled
        // call used to take the branch above as an error reply: on a fresh
        // record that set `replied` without `cleanReply`, and the clean
        // retry that followed could then only set furtherUse, so the
        // dispatch never counted as answered cleanly.
        //
        // A routing fault must not GRADE the record (it says nothing about
        // the server), but it must still count as USAGE: before the guard,
        // this fault called markReply(ns, false), whose second-reply path
        // set furtherUse and protected a clean earlier record from
        // detectMiss. Skipping the tracker entirely would leave that
        // record frozen as cleanReply-without-furtherUse and let yaw-mcp's
        // own teardown fault turn into a recordMiss penalty.
        this.redispatch.markUse(route.namespace);
      }

      // Only count successful calls toward chain detection. An errored
      // call isn't a real usage signal — the user likely abandons or
      // retries on a different server. Meta-tools were short-circuited
      // above so they never reach this point.
      if (!result.isError) {
        this.packDetector.recordCall(route.namespace, route.originalName, Date.now());
      }
      if (!opts?.deferIdleTracking) {
        await this.trackUsageAndAutoDeactivate(route.namespace);
      }
      // Attach to the SAME object, never a spread copy: a spread copies only
      // own enumerable keys, and the routing-fault / cancelled brands
      // (proxy.ts brandRoutingFault / brandCancelled) are defined
      // enumerable:false. A copy reached handleExec unbranded and its
      // recordOutcome(ns, 0) blamed a healthy server for yaw-mcp's own fault
      // or the user's cancel. Non-enumerable itself, so it can never ride a
      // serialize of this result onto the wire.
      if (stepContent) {
        Object.defineProperty(result, "stepContent", {
          value: stepContent,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
    }

    return result;
  }

  // Pick up to five tool names from the server whose own tokens overlap
  // with the query tokens. Falls back to the first three cached tool
  // names when nothing overlaps (the server scored on name/description,
  // not tools — still useful to surface the shape of what's available).
  // Used by the discover "Matches your query" summary only.
  //
  // NAME hits win over DESCRIPTION hits, and the whole list is collected
  // before the cap is applied. This is a bare set-intersection with no IDF
  // to flatten a common term (`queryTokens` already dropped the closed-class
  // words -- see tokenizeForSummary), so a term that survives can still be
  // common in prose: taking the first five in LIST order dropped a tool
  // whose NAME matched in favor of five earlier tools that merely mention
  // the word in their description.
  private matchedToolNames(server: UpstreamServerConfig, queryTokens: Set<string>): string[] {
    const tools = this.rankableFor(server).tools;
    if (tools.length === 0) return [];
    const nameHits: string[] = [];
    const descHits: string[] = [];
    for (const tool of tools) {
      const nameTokens = tool.name.toLowerCase().split(/[^a-z0-9]+/);
      if (nameTokens.some((t) => queryTokens.has(t))) {
        nameHits.push(tool.name);
        continue;
      }
      const descTokens = (tool.description ?? "").toLowerCase().split(/[^a-z0-9]+/);
      if (descTokens.some((t) => queryTokens.has(t))) descHits.push(tool.name);
    }
    const hits = [...nameHits, ...descHits];
    if (hits.length > 0) return hits.slice(0, 5);
    return tools.slice(0, 3).map((t) => t.name);
  }

  // The footer example for discover's naming line (#232): the first of
  // `names` (a server's bare upstream names, as rendered) whose wire name is
  // not denied and routes to THIS server. A bundled fallback name has no
  // route, and a shadowed name routes to another namespace, so neither is
  // offered as something to call.
  private callableExample(namespace: string, names: readonly string[]): string | undefined {
    for (const name of names) {
      const wire = `${namespace}_${name}`;
      if (this.toolHidden(wire)) continue;
      if (this.toolRoutes.get(wire)?.namespace === namespace) return wire;
    }
    return undefined;
  }

  // The BM25 view of one server. A LIVE tool list wins outright; a cold
  // server's list comes from mergeToolCache, the ONE place the learned list
  // (this.toolCache) is resolved, so it matches what discover's `known
  // tools:` line and getDeferredServers show for the same server.
  // mergeToolCache is idempotent, so callers that already pass a merged
  // server (every current one does) pay one small clone and nothing else.
  //
  // Only when there is no real list at all -- no connection and no learned
  // entry (an EMPTY learned list counts: the server was spawned and offered
  // nothing) -- does it fall back to the bundled
  // list fallback-tools.ts keeps for a few well-known servers, matched by
  // the image or binary the entry launches. That fallback is read here and
  // in foundry export's snapshot (foundry-cmd.ts coldToolsFor), nowhere
  // else: in the broker it feeds ranking (dispatch, discover, find_tool) but never
  // hasKnownTools, getDeferredServers or a route, so pre-warm keeps trying to
  // learn the real list and no call is ever built from the bundled one.
  private rankableFor(server: UpstreamServerConfig): RankableServer {
    return {
      namespace: server.namespace,
      name: server.name,
      description: server.description,
      tools: this.rankableTools(server).tools,
    };
  }

  // The tool list rankableFor ranks a server on, and where it came from:
  // "live" (connected), "known" (learned -- possibly an empty list),
  // "bundled" (fallback-tools.ts, never confirmed on this
  // machine) or "none" (nothing at all; the server ranks on its name and
  // description only, and find_tool cannot see it).
  private rankableTools(server: UpstreamServerConfig): {
    tools: Array<{ name: string; description?: string }>;
    source: "live" | "known" | "bundled" | "none";
  } {
    const connection = this.connections.get(server.namespace);
    if (connection) {
      return { tools: connection.tools.map((t) => ({ name: t.name, description: t.description })), source: "live" };
    }
    if (this.toolCache.has(server.namespace)) {
      return { tools: this.mergeToolCache(server).toolCache ?? [], source: "known" };
    }
    const bundled = fallbackToolsFor(server);
    if (bundled) return { tools: [...bundled], source: "bundled" };
    return { tools: [], source: "none" };
  }

  // BM25 shortlist cap — wider than the budget so downstream re-sorts
  // (health penalty, learning boost, sampling tiebreak) have room to
  // promote a server BM25 ranked below the head of the list.
  private static readonly BM25_TOP_K = 25;

  // Local BM25 ranking over the profiled active servers, each entry carrying
  // its queryCoverage for the same query (same RankableServer views, so the
  // same cached index) once there are AUTO_ACTIVATE_COVERAGE_MIN_SERVERS of
  // them. Raw: routingCandidates applies the health and
  // learning multipliers on top.
  private async rankIntentCandidates(context: string, servers: UpstreamServerConfig[]): Promise<RoutingCandidate[]> {
    const bm25Input = servers.map((s) => this.rankableFor(s));
    const bm25 = rankServers(context, bm25Input);
    if (bm25.length === 0) return [];
    const top = bm25.slice(0, ConnectServer.BM25_TOP_K);
    if (bm25Input.length < AUTO_ACTIVATE_COVERAGE_MIN_SERVERS) {
      return top.map((r) => ({ namespace: r.namespace, score: r.score }));
    }
    const coverage = new Map(queryCoverage(context, bm25Input).map((c) => [c.namespace, c]));
    return top.map((r) => {
      const c = coverage.get(r.namespace);
      return {
        namespace: r.namespace,
        score: r.score,
        coverage: c?.coverage ?? 0,
        matched: c?.matched ?? 0,
        contentTerms: c?.contentTerms ?? 0,
      };
    });
  }

  // The ranking both routing DECISIONS use -- dispatch's pick and discover's
  // auto-warm -- so the two choose the same server for the same intent:
  // rankIntentCandidates' BM25 score times the health penalty (recent
  // activation failures and high error rates shrink it, so routing prefers
  // servers that work when several match; healthFactor never exceeds 1) times
  // the learning boost, re-sorted. Coverage is passed through untouched.
  // discover's rendered listing and its `(relevance: X)` numbers stay raw
  // BM25 (buildDiscoverOutput): that body is memoized under a key that does
  // not cover health or learning state.
  private async routingCandidates(context: string, servers: UpstreamServerConfig[]): Promise<RoutingCandidate[]> {
    const raw = await this.rankIntentCandidates(context, servers);
    return raw
      .map((r) => ({
        ...r,
        score:
          r.score *
          healthFactor(this.connections.get(r.namespace)?.health, this.activationFailures.get(r.namespace)) *
          this.learning.boostFactor(r.namespace),
      }))
      .sort((a, b) => b.score - a.score);
  }

  // Auto-warm confidence gate — applied to discover(context) so a single
  // clearly-winning server gets activated without the LLM needing to
  // follow up with a separate activate call. Default ON; flip off with
  // YAW_MCP_AUTO_ACTIVATE=0 if it causes surprise. The env read lives in
  // the module-level isAutoActivateEnabled() (re-read per call) rather
  // than a static initializer, which would latch the value at import.
  // The score floor, coverage floor and runner-up margin live in the
  // module-level pickAutoWarmWinner (AUTO_ACTIVATE_MIN_SCORE_BM25 /
  // _MIN_COVERAGE / _MARGIN_BM25).

  // Below this installed-server count, discover() appends a one-line
  // marketplace pointer so sparse-config users see where to add more.
  // At or above the threshold we stay silent — power users already know
  // the score, and the line would just be chat noise.
  private static readonly MARKETPLACE_HINT_THRESHOLD = 5;

  // How many cached tool names a dormant server's `known tools:` line shows.
  //
  // That line was the single largest thing discover printed: on a 30-server
  // install the tool names alone were 20,536 of the body's 22,712 bytes --
  // 90% of a ~5,700-token reply, from the meta-tool whose entire purpose is
  // keeping tools OUT of context. Capping at 5 removes about three quarters
  // of it while leaving enough names to recognise what a server is for.
  //
  // A compile-time constant, deliberately not an env dial: the cap is a
  // component of the rendered body, so a tunable one would have to be
  // threaded into discoverCacheKey (whose comments already record three bugs
  // from exactly that omission), and no correct value differs from this one.
  // The recovery path is `server:` focus, which is bounded by one server
  // rather than by a number the model has to guess.
  private static readonly DISCOVER_TOOL_NAME_CAP = 5;

  // How many shadowed tools an activate message names before it falls back to
  // a count (shadowedToolNote). A collision needs the two namespaces to
  // prefix-overlap, so in practice one or two names are involved -- but the
  // number is bounded by the smaller server's whole inventory, and this
  // sentence rides on a message whose entire job is to stay small. Same value
  // and same reasoning as the discover cap above; the overflow is reported as
  // "and N more" rather than dropped, so the model is never told the list is
  // complete when it is not.
  private static readonly SHADOWED_TOOL_NAME_CAP = 5;

  /** Is this flattened wire tool name denied by the resolved `blockedTools`?
   *
   *  Thin bind of the shared predicate (spawn-gate.ts) to this session's
   *  profile. The predicate moved out so `yaw-mcp call` applies the identical
   *  deny -- a shell entry point that skipped it would be a hole straight
   *  through the policy -- without importing the broker. */
  private isToolDenied(wireName: string): boolean {
    return isToolDenied(wireName, this.policy()?.blockedTools);
  }

  /** The tool-policy verdict (tool-policy.ts) for one server's tool, by the
   *  server's namespace and the tool's own bare name. `live` is the tool's
   *  definition when the caller already holds it (read_tool's transient
   *  connect); otherwise the annotations come from the live connection, and
   *  are "unknown" for a server that is not connected -- the persisted tool
   *  cache keeps names and descriptions only. Read on every call, so an
   *  upstream that changes its annotations (list_changed) is judged on what
   *  it says now. */
  private toolVerdictOf(namespace: string, toolName: string, live?: UpstreamToolDef): ToolVerdict {
    const policy = this.policy();
    if (!policy) return { kind: "allow" };
    let annotations: KnownAnnotations = "unknown";
    if (live) {
      annotations = live.annotations;
    } else if (
      nsToolPolicy(policy, namespace)?.readOnly ||
      nsToolPolicy(policy, namespace)?.confirmDestructive ||
      policy.confirmDestructive
    ) {
      // Only looked up when a rule reads it: the list surfaces ask once per
      // tool, and this is a scan of the server's tool list.
      const conn = this.connections.get(namespace);
      const def = conn?.status === "connected" ? conn.tools.find((t) => t.name === toolName) : undefined;
      if (def) annotations = def.annotations;
    }
    return toolVerdict(policy, namespace, toolName, annotations);
  }

  /** The same verdict for a flattened wire name, through its ROUTE -- never by
   *  splitting the name, which is ambiguous when a namespace contains `_`. A
   *  name with no route can only be judged by the wire-name deny-list; it
   *  reaches routeToolCall's "Unknown tool" otherwise, exactly as before. */
  private toolVerdictForWire(wireName: string): ToolVerdict {
    const route = this.toolRoutes.get(wireName);
    if (!route) return this.isToolDenied(wireName) ? { kind: "blocked" } : { kind: "allow" };
    return this.toolVerdictOf(route.namespace, route.originalName);
  }

  /** Is this wire name left out of tools/list by the tool policy? */
  private toolHidden(wireName: string): boolean {
    return hidesFromLists(this.toolVerdictForWire(wireName));
  }

  /** The `[blocked]` / `[confirm]` suffix the text surfaces (discover, health,
   *  find_tool) put after a tool name, or "". `[blocked]` covers every tier
   *  that refuses outright; a "pending" tool gets no label, because nothing is
   *  known about it until its server loads. */
  private toolPolicyLabel(namespace: string, toolName: string): "" | " [blocked]" | " [confirm]" {
    const verdict = this.toolVerdictOf(namespace, toolName);
    return isRefusal(verdict) ? " [blocked]" : verdict.kind === "confirm" ? " [confirm]" : "";
  }

  /** The refusal a tools/call (or an exec step) gets from the tool policy.
   *  `blocked` keeps the deny-list's own established wording. */
  private toolRefusalText(wireName: string, verdict: ToolVerdict): string {
    const trailer = " Report the refusal to the user instead of routing around it (a shell command, another server).";
    const route = this.toolRoutes.get(wireName);
    if (verdict.kind === "blocked" || !route) {
      return `Tool "${wireName}" is blocked by the "blockedTools" list in ${this.blockedToolsSource()}. Report the block to the user instead of routing around it (a shell command, another server); if it should be callable, the entry must be removed and this MCP client restarted.`;
    }
    if (verdict.kind === "pending") {
      return `Tool "${wireName}" is refused: the tool policy for server "${route.namespace}" depends on the tool's annotations (${verdict.why === "read-only" ? "readOnly" : "confirmDestructive"}), and they could not be read because the server is not connected right now. Load it with mcp_connect_activate and call the tool again.`;
    }
    if (isRefusal(verdict)) {
      return toolRefusalReason(this.profile, route.namespace, route.originalName, verdict) + trailer;
    }
    return `Tool "${wireName}" is refused by the tool policy.${trailer}`;
  }

  /** The refusal for confirm-tier tools that were not confirmed: `reason`
   *  says why not (declined, cannot be asked, ...). */
  private confirmRefusal(items: readonly ConfirmItem[], reason: string): GateResult {
    const names = items.map((i) => `"${i.wire}"`).join(", ");
    const plural = items.length > 1;
    const why = [...new Set(items.map((i) => confirmWhy(i.why)))].join("; or ");
    return brandRoutingFault({
      content: [
        {
          type: "text",
          text: `${plural ? "Tools" : "Tool"} ${names} ${plural ? "require" : "requires"} the user's confirmation before ${plural ? "they run" : "it runs"} (${plural ? "each is refused because " : ""}${why}). ${reason}`,
        },
      ],
      isError: true,
    });
  }

  /** How to stop asking, for a refusal that could not ask at all. */
  private confirmOffHints(items: readonly ConfirmItem[]): string {
    return [...new Set(items.map((i) => confirmOffHint(this.profile, i.namespace, i.toolName, i.why)))].join(" ");
  }

  /**
   * The confirm tier: ask the user whether these tools may run. Returns null
   * when they said yes, otherwise the result the call must return -- a
   * refusal, or (2026-07-28) the stand-in for a call that now answers
   * input_required.
   *
   * 2025 protocol: a form-mode elicitation pushed to the client, with NO
   * field -- a yes/no consent, the same shape the secret-entry path uses. A
   * client that declares no form elicitation, or whose request fails or times
   * out, is refused: no answer is not a yes.
   *
   * 2026-07-28: nothing can be pushed, so the question is posted on the
   * calling round (InputLeg) and the call answers input_required; the
   * client's retry brings the answer back and the call re-runs to this point.
   * The carrier's args digest binds the answer to this exact tool and
   * arguments, and it consumes the prompt, so a "yes" cannot be replayed onto
   * another call. A call with no round to carry a prompt is refused.
   */
  private async confirmGate(
    items: readonly ConfirmItem[],
    args: unknown,
    leg: InputLeg | undefined,
    // True when the question covers an mcp_connect_exec pipeline (`args` is
    // then its steps), false for one direct tool call.
    pipeline = false,
  ): Promise<GateResult | null> {
    const cannotAsk = (): GateResult =>
      this.confirmRefusal(
        items,
        `This MCP client cannot be asked (it does not support form-mode elicitation here), so the call is refused. ${this.confirmOffHints(items)} Report this to the user instead of routing around it.`,
      );
    const declined = (action: ElicitAction): GateResult => {
      log("info", "User did not confirm a tool call", { tools: items.map((i) => i.wire).join(","), action });
      return this.confirmRefusal(
        items,
        `The user ${action === "cancel" ? "dismissed the prompt without answering" : "declined"}, so nothing was run. Do not retry it or route around it (a shell command, another server); tell the user it was not run.`,
      );
    };
    const message = this.confirmMessage(items, args, pipeline);
    const requestedSchema = { type: "object" as const, properties: {} };

    if (leg) {
      const subject = `confirm:${createHash("sha256")
        .update(canonicalJson(items.map((i) => i.wire)))
        .digest("base64url")}`;
      const answer = this.takeSecretAnswer(leg, subject);
      if (answer?.kind === "confirm") return answer.action === "accept" ? null : declined(answer.action);
      const waiting: GateResult = brandRoutingFault({
        content: [{ type: "text", text: "Waiting for the user to answer a prompt that is still open." }],
        isError: true,
      });
      // A round carries one prompt. Another one (a credential for the server
      // this call just loaded) is already on it: this question waits for the
      // retry, which re-runs the call back to here.
      if (leg.ask || leg.askClaimed) return waiting;
      if (!getSupportedElicitationModes(leg.capabilities?.elicitation).supportsFormMode) return cannotAsk();
      leg.askClaimed = true;
      const ask = this.postSecretAsk(leg, subject, inputRequired.elicit({ message, requestedSchema }));
      ask.settled = ask.decision.then((action): SecretAnswer => ({ subject, kind: "confirm", action }));
      return waiting;
    }
    if (this.noRequestToAskOn(leg)) return cannotAsk();
    if (!getSupportedElicitationModes(this.pushCapabilities()?.elicitation).supportsFormMode) return cannotAsk();
    let result: { action: ElicitAction };
    try {
      result = await this.server.elicitInput({ message, requestedSchema });
    } catch (err) {
      log("warn", "Tool confirmation elicitation failed", {
        tools: items.map((i) => i.wire).join(","),
        error: err instanceof Error ? err.message : String(err),
      });
      return this.confirmRefusal(
        items,
        "The confirmation prompt could not be shown or was not answered in time, so nothing was run. Tell the user, and call the tool again when they are ready to answer.",
      );
    }
    return result.action === "accept" ? null : declined(result.action);
  }

  /** The words of a confirmation prompt. Everything in it that came from
   *  outside this process (tool names off an upstream, arguments off the
   *  model) goes through withoutControls: this text is rendered by the
   *  client's own dialog, and a control or bidi character there could repaint
   *  what the user is agreeing to. The argument preview is capped -- a prompt
   *  is read, not scrolled. */
  private confirmMessage(items: readonly ConfirmItem[], args: unknown, pipeline: boolean): string {
    const client = withoutControls(this.clientSession().clientInfo?.name ?? "this MCP client");
    let preview: string;
    try {
      preview = JSON.stringify(args ?? {}) ?? "{}";
    } catch {
      preview = "(arguments could not be shown)";
    }
    if (preview.length > CONFIRM_ARGS_PREVIEW_CHARS)
      preview = `${preview.slice(0, CONFIRM_ARGS_PREVIEW_CHARS)}... (truncated)`;
    preview = withoutControls(preview);
    if (!pipeline && items.length === 1) {
      const [item] = items;
      return `Allow ${client} to run ${withoutControls(item.wire)} on "${item.namespace}"? yaw-mcp asks first because ${confirmWhy(item.why)}. Arguments: ${preview}. Accept to run it, decline to refuse.`;
    }
    const steps = items.map((i) => `${withoutControls(i.wire)} (${confirmWhy(i.why)})`).join("; ");
    return `Allow ${client} to run an mcp_connect_exec pipeline that includes: ${steps}? yaw-mcp asks first for those tools. Pipeline: ${preview}. Accept to run the whole pipeline, decline to refuse it.`;
  }

  /** The profile as enforced against the servers configured right now (see
   *  effectiveProfile). Memoized on its inputs: tool lists ask once per tool,
   *  and a bundles.json reload installs a new server array. */
  private policy(): Profile | null {
    const servers = this.config?.servers ?? [];
    const memo = this.policyMemo;
    if (memo && memo.profile === this.profile && memo.servers === servers && memo.count === servers.length) {
      return memo.value;
    }
    const value = effectiveProfile(this.profile, servers);
    this.policyMemo = { profile: this.profile, servers, count: servers.length, value };
    return value;
  }

  /** Why the server policy refuses this namespace, or null. The one check behind
   *  every path that reaches a CONNECTED upstream (tools/call, resources/read,
   *  prompts/get); spawn paths go through spawnGateRefusal. */
  private serverPolicyRefusal(namespace: string): string | null {
    const errors = this.profile?.policyErrors;
    if (errors?.length) return policyErrorText(errors);
    if (profileAllows(this.policy(), namespace)) return null;
    // A reload can reveal that a running server shares its launch identity
    // with a blocked one -- the case this connected-path check exists for --
    // so name the entry to remove, as spawnGateRefusalText's "profile" arm
    // does. policy() refusing means a profile is set, so this.profile is too.
    const identity = this.profile ? identityBlockOf(this.profile, this.config?.servers ?? [], namespace) : null;
    const identityHint = identity
      ? ` (it launches ${identity}, the same server as a "blocked" entry, so remove that entry to allow it; listing it in "servers" does not)`
      : "";
    return `Server "${namespace}" is not allowed by the project profile at ${this.profile?.path}${identityHint}. Report the block to the user instead of routing around it; if it should be reachable, the profile must be edited and this MCP client restarted.`;
  }

  private toolRouteRefusal(wireName: string): string | null {
    const namespace = this.toolRoutes.get(wireName)?.namespace;
    return namespace ? this.serverPolicyRefusal(namespace) : null;
  }

  /** The connections the server policy still permits, for the list surfaces. */
  private allowedConnections(): Map<string, UpstreamConnection> {
    return new Map([...this.connections].filter(([namespace]) => this.serverPolicyRefusal(namespace) === null));
  }

  /** Which file the user has to edit. Shared with the CLI's deny refusal for
   *  the same reason the predicate is: one answer to "where is this declared".  */
  private blockedToolsSource(): string {
    return blockedToolsSource(this.profile);
  }

  /** Ledger read_tool withholding a refused tool's schema, naming the tier. */
  private ledgerBlockedToolRead(namespace: string, tool: string, verdict: ToolVerdict): void {
    this.ledgerEvent({
      kind: "refusal",
      ns: namespace,
      tool,
      via: "read_tool",
      outcome: "refused",
      reason: this.ledgerRefusalReason(verdict),
    });
  }

  /** read_tool's answer for a denied tool.
   *
   *  A schema is an invitation to call, and on a dormant server read_tool ends
   *  by telling the model to activate and invoke -- so returning one for a
   *  tool the gate will refuse sends the model down a path that cannot work.
   *  It refuses in the gate's own words instead, which is also the wording
   *  that names the file to edit. */
  private deniedToolRead(
    namespace: string,
    tool: UpstreamToolDef,
    verdict: Extract<ToolVerdict, { kind: "blocked" | "not-allowed" | "read-only" }>,
  ): { content: Array<{ type: string; text: string }>; isError: boolean } {
    const text =
      verdict.kind === "blocked"
        ? `Tool "${tool.namespacedName}" is blocked by the "blockedTools" list in ${this.blockedToolsSource()}. Its schema is withheld because a call would be refused. Report the block to the user instead of routing around it.`
        : `${toolRefusalReason(this.profile, namespace, tool.name, verdict)} Its schema is withheld because a call would be refused. Report the refusal to the user instead of routing around it.`;
    return { content: [{ type: "text", text }], isError: true };
  }

  /** The line read_tool appends for a confirm-tier tool: the schema is still
   *  returned (the tool is callable), with the fact that a call stops for a
   *  question, so the model can tell the user before it calls. */
  private confirmReadNote(verdict: ToolVerdict): string {
    return verdict.kind === "confirm"
      ? `\n\nPolicy: a call to this tool requires user confirmation first (${confirmWhy(verdict.why)}). The user is asked when it is called; if this client cannot ask, the call is refused.`
      : "";
  }

  private handleDiscover(
    context?: string,
    focusNamespace?: string,
    listOnly = false,
  ): { content: Array<{ type: string; text: string }> } {
    return this.buildDiscoverOutput(context, /* warmedNamespace */ null, focusNamespace, listOnly);
  }

  private async handleDiscoverWithAutoWarm(
    context?: string,
    progress?: ProgressReporter,
    // Focus is a RENDER concern only: it never reaches the ranker, the
    // auto-activate thresholds or the prewarm claim below. So
    // `discover(context: "...", server: "pg")` can render only pg's card
    // while the banner reports that gh was auto-loaded -- correct, because
    // the banner announces a session state change the model must know about,
    // and suppressing it would hide an activation.
    focusNamespace?: string,
    // Called with the namespace this discover decided was the relevant one
    // (freshly warmed, or already connected and claimed), so the caller's
    // observation tick can credit it instead of ageing it. A callback rather
    // than a field on the return value, which goes to the client verbatim.
    onWarmed?: (namespace: string) => void,
  ): Promise<{ content: Array<{ type: string; text: string }> }> {
    if (!context || !isAutoActivateEnabled()) return this.handleDiscover(context, focusNamespace);

    const activeServers = this.getProfiledActiveServers();
    if (activeServers.length === 0) return this.handleDiscover(context, focusNamespace);

    // The ranking dispatch uses (health and learning applied), so discover's
    // auto-warm and dispatch pick the same winner for the same intent.
    const ranked = await this.routingCandidates(context, activeServers);
    if (ranked.length === 0) return this.handleDiscover(context, focusNamespace);

    // Only auto-warm if one candidate dominates: top score clears the floor,
    // covers enough of the request, and either stands alone or beats the
    // runner-up by the margin.
    const top = pickAutoWarmWinner(ranked);
    if (!top) return this.handleDiscover(context, focusNamespace);

    // Already connected -- nothing to SPAWN, but under gateway exposure
    // "connected" is not "advertised": a prewarm-claimed winner, or one
    // connected by a deferred first tools/call, is still invisible in
    // tools/list because the client never asked for the server itself.
    // The pick is intent-driven (the client's context chose it), so record
    // it like the freshly-warmed path below, notify if that grew the
    // advertised set, and name it in the banner -- otherwise the one-shot
    // discover(context) promise breaks exactly when the server was already
    // warm, and this branch stays asymmetric with dispatch's handling of
    // an already-connected winner.
    const existing = this.connections.get(top.namespace);
    if (existing && existing.status === "connected") {
      // Claim it, as activateOne(fromPrewarm=false) would: if this connection
      // is prewarm's (its teardown has not run yet), prewarm must see the
      // claim and leave it alive -- otherwise it closes the very server this
      // response is about to call "Auto-loaded". The other two intent-driven
      // sites (handleActivate, handleDispatch) get this from activateOne;
      // this shortcut bypasses it and so has to do it by hand.
      //
      // A claim converts prewarm's uncounted connection into a counted,
      // advertised one, so it needs the cap check activateOne runs on a
      // prewarm join. Checked with the claim still in place (evaluateCapFor
      // then counts the candidate once, as a newcomer); on refusal the claim
      // stays so prewarm's teardown proceeds, and the reply says why, as the
      // failed auto-warm below does.
      if (this.prewarmNamespaces.has(top.namespace)) {
        const capDecision = this.evaluateCapFor(top.namespace);
        if (!capDecision.allow) {
          const output = this.buildDiscoverOutput(context, null, focusNamespace);
          return {
            ...output,
            content: [
              ...output.content,
              {
                type: "text",
                text: `Could not auto-load "${top.namespace}" (top match for your query): ${capDecision.message}`,
              },
            ],
          };
        }
      }
      this.prewarmNamespaces.delete(top.namespace);
      const grew = !this.sessionActivated.has(top.namespace);
      this.sessionActivated.add(top.namespace);
      if (grew) {
        // Routes are current (whoever connected it rebuilt them); only the
        // tools/list surface moved.
        await this.notifyAllListsChanged();
      }
      onWarmed?.(top.namespace);
      return this.buildDiscoverOutput(context, top.namespace, focusNamespace);
    }

    progress?.(`Auto-warming top candidate "${top.namespace}"`);
    const result = await this.activateOne(top.namespace, progress);
    // The activation posted a secret-entry prompt on this 2026-07-28 round:
    // the call answers input_required and its retry renders the listing.
    // Rendering it here as well would spend the install-candidates block's
    // per-CLI cooldown (recordNudges) on a reply nobody reads.
    if (this.inputLegFor(progress)?.ask) return { content: [{ type: "text", text: result.message }] };
    if (result.ok) {
      onWarmed?.(top.namespace);
      // Auto-warm exists so a one-shot discover(context) is enough to
      // start calling tools -- under the default gateway exposure that
      // only holds if the warmed namespace is advertised, so record it
      // like handleActivate/handleDispatch do. This is intent-driven (the
      // client supplied the context that picked the winner), unlike
      // prewarm or the deferred first-call path.
      this.sessionActivated.add(top.namespace);
      // The namespace is connected now, so its `deferred` route (built from
      // the persisted toolCache) is stale. Every other activation site
      // rebuilds + notifies; skipping it here wedged the very next
      // tools/call on this server behind a "no longer available" error.
      await this.refreshRoutesAndNotify();
      log("info", "Auto-warmed top-ranked server on discover", { namespace: top.namespace, score: top.score });
    }

    // Pass the namespace we ACTUALLY warmed, not a bare boolean: the
    // banner below must name the server routingCandidates picked, which is
    // not necessarily the head of the list the output renders.
    const output = this.buildDiscoverOutput(context, result.ok ? top.namespace : null, focusNamespace);
    if (result.ok) return output;

    // Auto-warm failed. Say WHY, in the same response: result.message carries
    // the refusal (cap reached, compliance floor, profile, spawn error) and
    // was previously dropped on the floor. formatHealthWarning only renders
    // failures runActivateOne recorded in activationFailures, which a cap or
    // policy refusal never reaches -- so without this line a refused
    // auto-warm looks identical to a query that simply had no clear winner,
    // and the model retries the same discover.
    //
    // Appended as its OWN content block over a COPY of the output (the same
    // discipline attachGuideNudge documents): buildDiscoverOutput hands back
    // the object it memoized in discoverCache, so mutating it would bake this
    // one attempt's failure into every cache hit for the rest of the TTL.
    return {
      ...output,
      content: [
        ...output.content,
        {
          type: "text",
          text: `Could not auto-load "${top.namespace}" (top match for your query): ${result.message}`,
        },
      ],
    };
  }

  // Drop the memoized discover body. The cache key covers only the components
  // discoverCacheKey (below) lists and explains, so state that discover
  // RENDERS but the key does not see -- activation failures
  // (formatHealthWarning), learning counters (usage:/reliability: lines),
  // learned tool lists (learnToolsFrom) and pre-warm failures
  // (recordPrewarmFailure) -- has to invalidate explicitly. Without this the
  // exact case the cache was built for ("discover, failed activate, discover
  // again") replays the pre-failure text and the model retries the dead
  // server.
  private invalidateDiscoverCache(): void {
    this.discoverCache = null;
  }

  private discoverCacheKey(
    context: string | undefined,
    warmedNamespace: string | null,
    focusNamespace: string | undefined,
    listOnly = false,
  ): string {
    const activeNamespaces = [...this.connections.entries()]
      .filter(([, c]) => c.status === "connected")
      .map(([ns]) => ns)
      .sort()
      .join(",");
    // Tool filters are part of the RENDERED body -- they drive the per-server
    // `loaded (N tools)` count, the `(filtered: K of N)` suffix, and the
    // session tool total. Installing a filter on an ALREADY-connected server
    // (activate with `tools`) changes none of the other key components, so
    // without this signature a discover inside the 3s TTL replayed the
    // unfiltered line and told the model tools were in context that tools/list
    // no longer advertises. Sorted on both axes so an identical filter set
    // always produces an identical key.
    const filterSignature = [...this.toolFilters.entries()]
      .map(([ns, names]) => `${ns}:${[...names].sort().join("+")}`)
      .sort()
      .join(";");
    // The ADVERTISED set, for the same reason as the filter signature: the
    // per-server status label, the token total and the `N tools in context`
    // line all key on it under gateway exposure, and activating a namespace
    // that was ALREADY connected moves only this set -- no other key
    // component changes, so without it a discover inside the 3s TTL would
    // still call the freshly-activated server "not advertised".
    const advertisedSignature = [...this.sessionActivated].sort().join(",");
    // Focus decides WHICH cards the body renders, so it is a key component
    // for the same reason the three above it are. Without it a
    // `discover(server: "gh")` followed inside the 3s TTL by
    // `discover(server: "pg")` replays gh's card labelled as pg's -- and the
    // back-to-back double call is exactly the pattern this memo exists for.
    const focusSignature = focusNamespace ?? "";
    // The config WARNINGS, which are not derivable from configVersion. The
    // degraded-load path is the whole reason: a bundles.json that breaks
    // mid-session swaps new warnings in and deliberately leaves the running
    // config (and so configVersion) exactly where it was, so without this
    // component discover replays the pre-break body for the rest of the TTL
    // -- no warning, and a confident inventory of a file that no longer
    // parses on disk. Keying beats invalidating at the one call site that
    // moves them today: any future writer of configWarnings gets the
    // invalidation for free instead of having to remember it.
    const warningSignature = JSON.stringify(this.configWarnings);
    // Two more inputs the body renders that nothing above derives from: the
    // compliance floor (which servers the cards call blocked, and the floor
    // line itself) and the exposure mode (the per-server "advertised" label
    // and the tools-in-context total). Both are re-read from the env per
    // call, so a mid-session change moved the body without moving the key
    // and a discover inside the TTL replayed the old one.
    const floorSignature = resolveMinCompliance() ?? "";
    const exposureSignature = this.currentExposure();
    // listOnly drops the install-candidates block, so it renders a different
    // body. Keyed in BOTH directions: a UI's listOnly call must not memoize a
    // nudge-free body that a model's plain `{}` inside the TTL then replays
    // (the model would never see the candidates, and the block would not
    // even run), and a plain call's body must not be replayed to listOnly.
    const listOnlySignature = listOnly ? "list" : "";
    return `${this.configVersion ?? ""}|${context ?? ""}|${warmedNamespace ?? ""}|${activeNamespaces}|${filterSignature}|${advertisedSignature}|${focusSignature}|${warningSignature}|${floorSignature}|${exposureSignature}|${listOnlySignature}`;
  }

  /** The "there is nothing to route to" text, for discover / dispatch /
   *  find_tool.
   *
   *  NO_SERVERS_INSTALLED_TEXT alone was a falsehood whenever the config could
   *  not be read: a hand-broken bundles.json leaves this.config null, and the
   *  three empty-state branches then told the model "No servers installed.
   *  Browse the catalog ... and add one" about a machine whose servers are all
   *  still there, in a file that failed to parse. The model has no other way
   *  to see that -- the warnings existed only as JSON log lines on stderr, and
   *  the banner discover renders for them sits BELOW these early returns.
   *
   *  Warnings decide the wording, not `config === null`: a file that parsed
   *  but had every entry rejected (an invalid namespace, a non-object entry)
   *  leaves a non-null config with an EMPTY server list and the reasons in
   *  warnings, and "add one" is just as wrong there. With no warnings at all
   *  this is a genuinely fresh install, which is what the constant describes. */
  private emptyStateText(): string {
    if (this.configWarnings.length === 0) return NO_SERVERS_INSTALLED_TEXT;
    return [
      ...this.configWarnings.map((w) => `! ${w}`),
      "No servers are loaded, and the diagnostics above say why -- so this is NOT necessarily an empty install; servers already in bundles.json can be missing because the file could not be read. Fix it (or run `yaw-mcp doctor` for the full report); the fix is picked up on the next mcp_connect_* call, with no client restart.",
    ].join("\n");
  }

  /** The answer for "getProfiledActiveServers() is empty": nothing configured
   *  (emptyStateText) versus everything configured filtered out
   *  (noServersEnabledText). One split for the handlers that need both. */
  private noUsableServersText(): string {
    return (this.config?.servers.length ?? 0) === 0 ? this.emptyStateText() : this.noServersEnabledText();
  }

  /** Everything installed is either `"isActive": false` or kept out by the
   *  project profile -- there is no third way past getProfiledActiveServers,
   *  so at least one of the two lists below is non-empty.
   *
   *  ONE copy, read by dispatch (which refuses) and by discover (which leads
   *  its listing with it). Discover used to print its ordinary
   *  "Installed MCP servers:" header over an empty list in this state, which
   *  reads as "nothing is installed" -- the opposite of the truth, and the
   *  opposite of what dispatch says about the same config.
   *
   *  Both fixes are local edits, but they are DIFFERENT edits in different
   *  files, so only the ones that apply are named. A profile-blocked server is
   *  already active: telling the model to set "isActive": true for it, or to
   *  look for it in discover's disabled list (which renders profile-blocked
   *  entries nowhere), sends it to the wrong file. */
  private noServersEnabledText(): string {
    if (this.profile?.policyErrors?.length) return policyErrorText(this.profile.policyErrors);
    const profile = this.policy();
    const servers = this.config?.servers ?? [];
    const disabled = servers.filter((s) => !s.isActive);
    const blocked = profile ? servers.filter((s) => s.isActive && !profileAllows(profile, s.namespace)) : [];
    const parts = ["No servers enabled."];
    if (profile && blocked.length > 0) {
      const quote = (list: UpstreamServerConfig[]) => list.map((s) => `"${s.namespace}"`).join(", ");
      // isAllowed: an explicit "blocked" entry wins over the allow list, so
      // a namespace on it needs removing from there. `profile` is the
      // EFFECTIVE policy, whose "blocked" also holds the namespaces reached
      // through a launch identity: those are not in any file, so the edit is
      // to the entry that reaches them, not to the namespace. Every other
      // blocked namespace is missing from a non-empty "servers" allow list.
      const written = this.profile?.blocked ?? [];
      const denied = blocked.filter((s) => written.includes(s.namespace));
      const viaIdentity = blocked.filter(
        (s) => !written.includes(s.namespace) && profile.blocked?.includes(s.namespace),
      );
      const unlisted = blocked.filter((s) => !profile.blocked?.includes(s.namespace));
      const edits: string[] = [];
      if (unlisted.length > 0) edits.push(`add ${quote(unlisted)} to its "servers" allow list`);
      if (viaIdentity.length > 0) {
        edits.push(
          `remove the "blocked" entry that names the same launch as ${quote(viaIdentity)} (another namespace for the same package, script, URL or command, or a package:/command:/url: entry) -- adding ${viaIdentity.length === 1 ? "it" : "them"} to "servers" does not lift a block`,
        );
      }
      // "blocked" is the UNION across every config scope (config-loader's
      // unionBlocked), while profile.path is only the primary file -- so the
      // list to edit may live in the user-global file instead. Name both
      // when both contributed; the allow-list edit above is correctly
      // pointed at the primary file, which is where "servers" is picked from.
      if (denied.length > 0) {
        const where = profile.userPath
          ? `from the "blocked" list in whichever of ${profile.path} / ${profile.userPath} declares it (blocked lists merge across scopes)`
          : `from its "blocked" list`;
        edits.push(`remove ${quote(denied)} ${where}`);
      }
      parts.push(
        `The project profile at ${profile.path} keeps ${quote(blocked)} out: ${edits.join(" and ")}. Restart this MCP client after editing the profile -- unlike bundles.json, profile config is read once per session.`,
      );
    }
    if (disabled.length > 0) {
      parts.push(
        `Set "isActive": true for a server in ${bundlesFileHint("defines-it")}; mcp_connect_discover lists what is installed but disabled. The edit is picked up on the next mcp_connect_* call, with no client restart.`,
      );
    }
    return parts.join(" ");
  }

  private buildDiscoverOutput(
    context: string | undefined,
    warmedNamespace: string | null,
    focusNamespace?: string,
    listOnly = false,
  ): { content: Array<{ type: string; text: string }> } {
    const key = this.discoverCacheKey(context, warmedNamespace, focusNamespace, listOnly);
    const now = Date.now();
    const cached = this.discoverCache;
    if (cached && cached.key === key && cached.expires > now) {
      return cached.result;
    }
    const result = this.buildDiscoverOutputImpl(context, warmedNamespace, focusNamespace, listOnly);
    this.discoverCache = { key, result, expires: now + ConnectServer.DISCOVER_CACHE_TTL_MS };
    return result;
  }

  private buildDiscoverOutputImpl(
    context: string | undefined,
    warmedNamespace: string | null,
    focusNamespace?: string,
    listOnly = false,
  ): { content: Array<{ type: string; text: string }> } {
    if (!this.config || this.config.servers.length === 0) {
      return { content: [{ type: "text", text: this.emptyStateText() }] };
    }

    const allProfiled = this.getProfiledActiveServers();

    // Focus resolution. getProfiledActiveServers filters on isActive and the
    // project profile ONLY, so a namespace missing from it but present in the
    // config is disabled or profile-blocked -- there is no third state, and in
    // particular it is never compliance-blocked: discover deliberately LISTS a
    // below-grade server with an inline annotation rather than hiding it, which
    // is why this must not route through the spawn gate.
    // A focus MISS still has to report an auto-load that already happened.
    // handleDiscoverWithAutoWarm never validates the focus: by the time the
    // body is rendered it may have spawned a server, put it in sessionActivated
    // and fired tools/list_changed. Returning a bare miss would leave the model
    // holding tools it was never told about -- the one thing the banner exists
    // to prevent. Same wording and same dash as the banner below, so the two
    // cannot drift.
    // A client that never re-lists tools cannot see what was just auto-loaded
    // either; the same exec line activate and dispatch give it rides along.
    const warmExecHint = warmedNamespace ? this.execHintForNonRelistingClient([warmedNamespace]) : null;
    const warmBanner = warmedNamespace
      ? `Auto-loaded "${warmedNamespace}" — top match for your query.${warmExecHint ? `\n${warmExecHint}` : ""}`
      : "";
    const warmPrefix = warmBanner ? `${warmBanner}\n\n` : "";
    const focusMiss = (text: string): { content: Array<{ type: string; text: string }> } => ({
      content: [{ type: "text", text: `${warmPrefix}${text}` }],
    });

    let focused: UpstreamServerConfig | undefined;
    if (focusNamespace !== undefined) {
      focused = allProfiled.find((srv) => srv.namespace === focusNamespace);
      if (!focused) {
        const configured = this.config.servers.find((srv) => srv.namespace === focusNamespace);
        if (configured && configured.isActive === false) {
          return focusMiss(
            `"${focusNamespace}" is installed but disabled -- "isActive": false in ${bundlesFileHint("defines-it")}. Call mcp_connect_discover with no arguments to list what is available.`,
          );
        }
        if (configured) {
          // The gate's own sentence: it names the file to edit, the launch
          // identity a block came through, or the broken policy file. The bare
          // "not allowed by the profile" sent a broken policy and an identity
          // block to the "servers" list, which fixes neither.
          const why =
            this.spawnGateRefusal(configured, "activate") ??
            `"${focusNamespace}" is not allowed by the project profile in effect.`;
          return focusMiss(`${why} Call mcp_connect_health to see the policy in effect.`);
        }
        const near = closestNames(
          focusNamespace,
          allProfiled.map((srv) => srv.namespace),
          1,
        )[0];
        return focusMiss(
          near
            ? `"${focusNamespace}" is not in ${bundlesFileHint("in-effect")}. Did you mean: ${near}?`
            : `"${focusNamespace}" is not in ${bundlesFileHint("in-effect")}. Call mcp_connect_discover with no arguments to list what is available.`,
        );
      }
    }

    // Every advisory block below reads the FULL profiled set (ranking, packs,
    // overlaps, the marketplace threshold); only the card loop narrows.
    const activeServers = focused ? [focused] : allProfiled;

    // Score and sort using corpus-wide BM25 when context is provided.
    // Servers that don't match any query term simply fall out of the
    // ranked list; we append them at the end so the LLM still sees what's
    // available without them cluttering the top of the list.
    const scores = new Map<string, number>();
    let sorted: typeof activeServers;
    if (context) {
      // Ranked over allProfiled, not activeServers: BM25's IDF depends on the
      // corpus size, so ranking a focused call's one-element set printed a
      // different `(relevance: X)` on the focused card than the full listing
      // gives the same server for the same query. byNamespace below narrows
      // the result to the card loop's set.
      const ranked = rankServers(
        context,
        allProfiled.map((s) => this.rankableFor(s)),
      );
      for (const r of ranked) scores.set(r.namespace, r.score);
      // Index by namespace once rather than re-scanning activeServers for
      // every ranked entry (that was a linear find inside a map -- O(N^2)).
      const byNamespace = new Map(activeServers.map((s) => [s.namespace, s]));
      const matched = ranked
        .map((r) => byNamespace.get(r.namespace))
        .filter((s): s is UpstreamServerConfig => s !== undefined);
      const rankedSet = new Set(ranked.map((r) => r.namespace));
      const rest = activeServers.filter((s) => !rankedSet.has(s.namespace));
      sorted = [...matched, ...rest];
    } else {
      sorted = activeServers;
    }

    const lines: string[] = [];
    // FIRST, above the listing: a server whose config was partly thrown away is
    // rendered below with the same [ready] marker as a healthy one, so without
    // this the model reads a confident inventory of a broken install and
    // activates something that cannot authenticate. Named on the tool result
    // rather than left on stderr, which no model reads.
    if (this.configWarnings.length > 0) {
      for (const w of this.configWarnings) lines.push(`! ${w}`);
      lines.push(
        // The file IN EFFECT, not a bare name: under a trusted project-local
        // bundles.json the warnings are about that file, and an edit to the
        // user-global one would change nothing this session reads.
        `Fix ${bundlesFileHint("in-effect")}, or run \`yaw-mcp doctor\` for the full report; the fix is picked up on the next mcp_connect_* call, with no client restart.\n`,
      );
    }
    // A header over an EMPTY list reads as "nothing is installed", which is
    // the opposite of the truth when every installed server is disabled or
    // profile-blocked. Lead with the same sentence dispatch refuses with --
    // the Disabled servers block further down then reads as the detail for
    // it rather than as a contradiction of the header above it.
    lines.push(
      allProfiled.length === 0
        ? `${this.noServersEnabledText()}\n`
        : context
          ? "Servers ranked by relevance:\n"
          : "Installed MCP servers:\n",
    );
    if (warmBanner) {
      lines.push(`${warmBanner}\n`);
    }

    // Compliance filter banner. When YAW_MCP_MIN_COMPLIANCE is active, the
    // per-server lines below will annotate any below-grade server with a
    // "won't auto-activate" marker; this header tells the model WHY
    // those markers are there so it doesn't try to activate them and
    // get a refusal surprise.
    const minCompliance = resolveMinCompliance();
    if (minCompliance !== null) {
      lines.push(`Compliance filter active: YAW_MCP_MIN_COMPLIANCE=${minCompliance}\n`);
    }

    // Compact "Matches your query" summary. Prepended when context is
    // given AND at least one server scored above zero, so the model
    // sees the short answer before the long list. Without this block
    // the relevance signal is easy to skim past — the per-server lines
    // carry a numeric score but no summary of WHY each matched.
    //
    // The tool names below (and on each `known tools:` line) are BARE upstream
    // names, which do not route by themselves when the upstream's own names
    // already carry its namespace (#232: puppeteer's puppeteer_navigate is
    // served as puppeteer_puppeteer_navigate). The first one rendered that
    // actually routes (callableExample) becomes the worked example in a
    // single footer that says what to call.
    let namingExample: string | undefined;
    if (context && !focused) {
      const matchedServers = sorted.filter((s) => {
        const score = scores.get(s.namespace);
        return score !== undefined && score > 0;
      });
      if (matchedServers.length > 0) {
        lines.push("Matches for your query:");
        const queryTokens = tokenizeForSummary(context);
        for (const server of matchedServers.slice(0, 5)) {
          const tools = this.matchedToolNames(server, queryTokens);
          const toolStr = tools.length > 0 ? ` → ${tools.join(", ")}` : "";
          namingExample ??= this.callableExample(server.namespace, tools);
          lines.push(`  • ${server.namespace}${toolStr}`);
        }
        lines.push("");
      }
    }

    // Hoisted above the co-usage map because both blocks need it: pack
    // history is PERSISTED across restarts, so without the installed filter a
    // server the user has since removed from bundles.json still shows up in
    // another server's `often loaded with "<ns>"` line -- naming something
    // `activate` can no longer load. The Suggested-packs block below filters
    // exactly the same way.
    //
    // Built from allProfiled, not activeServers, for the reason the block
    // comment above the focus narrowing states: every advisory reads the FULL
    // profiled set. A focused call collapses activeServers to ONE element, and
    // buildCoUsageMap keeps a pack bucket only when a PEER survives the filter
    // -- so a one-element set empties every bucket and the focused card loses
    // the `often loaded with` line the same card carries in the full listing.
    // Unfocused output is unchanged: activeServers === allProfiled there.
    const installedNamespaces = new Set(allProfiled.map((s) => s.namespace));
    // Precompute the co-usage map once per discover call. Derived from
    // the PackDetector's current history — same signal `suggest` surfaces,
    // but delivered inline so the LLM doesn't need a second meta-tool
    // roundtrip to see "often used with X."
    const chains = this.packDetector.detectChains();
    const coUsageMap = buildCoUsageMap(chains, installedNamespaces);

    // Inline "Suggested packs" block. Surfaces recurring co-activation
    // history from chains at the top of the output so the LLM can take
    // action in this call rather than needing a separate mcp_connect_suggest
    // round-trip. Filter: every namespace in the pack must be installed
    // (so `activate` can actually load them) AND at least one must not
    // be connected yet (otherwise the pack is already loaded — no action
    // to take). Ranked by frequency desc, tie-break by recency.
    const connectedNamespaces = new Set(
      [...this.connections.entries()].filter(([, c]) => c.status === "connected").map(([ns]) => ns),
    );
    const actionablePacks = chains
      .filter((pack) => pack.namespaces.every((ns) => installedNamespaces.has(ns)))
      .filter((pack) => pack.namespaces.some((ns) => !connectedNamespaces.has(ns)))
      .sort((a, b) => {
        if (b.frequency !== a.frequency) return b.frequency - a.frequency;
        return b.lastSeenAt - a.lastSeenAt;
      });
    if (actionablePacks.length > 0 && !focused) {
      lines.push("Recurring packs (activate together — seen before):");
      for (const pack of actionablePacks.slice(0, 3)) {
        lines.push(
          `  {${pack.namespaces.join(", ")}} — seen ${pack.frequency}x; activate with ${activateServersCall(pack.namespaces)}`,
        );
      }
      lines.push("");
    }

    // Under the default gateway exposure, CONNECTED is not ADVERTISED:
    // tools/list only surfaces namespaces the client asked for
    // (sessionActivated), so a server connected by prewarm's claim or by a
    // deferred first tools/call holds a process and a cap slot while
    // contributing nothing to the model's context. Every "what is in
    // context" number below -- the per-server status label, the token
    // accumulator, the session tool total -- keys on this predicate so the
    // summary means what it says. Resolved once per discover; the whole
    // body is rendered from one snapshot.
    const exposure = this.currentExposure();
    const isAdvertised = (namespace: string): boolean => exposure === "full" || this.sessionActivated.has(namespace);

    // The SESSION token total, computed over every live connection rather than
    // accumulated inside the card loop below. Two reasons, one new and one
    // pre-existing. New: the loop can now render a single focused server, and a
    // loop-derived total would report that one server's cost as the session's.
    // Pre-existing: the loop's guard was `connection && tools.length > 0` with no
    // status check, while the `totalTools` reduce that feeds the same sentence
    // requires status "connected" -- so an advertised connection that had errored
    // rendered "0 tools in context (~1,234 tokens)". Both counts now agree on
    // what is in context: connected, advertised, post-filter.
    let totalContextTokens = 0;
    for (const conn of this.connections.values()) {
      const ns = conn.config.namespace;
      if (conn.status !== "connected" || !isAdvertised(ns)) continue;
      const visible = this.visibleTools(ns, conn.tools);
      if (visible.length > 0) totalContextTokens += estimateFromConnectedTools(visible).tokens;
    }

    // Set when a known-tools line was capped or dropped, so the footer that
    // explains the recovery path appears only when there is something to
    // recover. Deliberately NOT set for a server with an empty cache: it
    // omitted nothing.
    let omittedToolNames = false;

    for (const server of sorted) {
      const connection = this.connections.get(server.namespace);
      // Apply per-tool filter to the advertised count so discover matches
      // what tools/list actually surfaces. Raw upstream tool count is
      // still shown as the denominator so the model sees what's hidden.
      const filter = this.toolFilters.get(server.namespace);
      const total = connection?.tools.length ?? 0;
      const exposed = connection ? this.visibleTools(server.namespace, connection.tools).length : 0;
      // The suffix still fires on a FILTER only: it reads `filtered: K of N`,
      // which describes the model's own narrowing. A deny is the user's
      // policy and is reported on the tool, not as a filter the model set.
      const filterSuffix = connection && filter ? ` (filtered: ${exposed} of ${total})` : "";
      const status = connection
        ? connection.status === "error"
          ? "ERROR (disconnected, will auto-reconnect on use)"
          : isAdvertised(server.namespace)
            ? `loaded (${exposed} ${exposed === 1 ? "tool" : "tools"})${filterSuffix}`
            : "connected (not advertised — activate to expose)"
        : "ready";
      // Tool-surface pin (warn mode): a marker beside the status, and a line
      // under the card further down. Absent for every server that matches its
      // pin, so an unchanged catalog renders exactly as before.
      const toolDrift = this.toolDriftFor(server.namespace);
      const driftMarker = toolDrift ? " [TOOLS CHANGED]" : "";

      const score = scores.get(server.namespace);
      const relevance = score && score > 0 ? ` (relevance: ${score.toFixed(2)})` : "";

      // Token-cost estimate — live for connected servers, tool-cache-
      // padded for dormant ones. Guides the LLM's activate/skip choice
      // when context budget is tight. Suppressed when we have nothing
      // to measure (no cache, no connection yet). When a filter is
      // active the cost reflects the EXPOSED tools only — hidden tools
      // don't surface in tools/list and therefore don't spend context. The
      // per-server label is rendered either way (it is what activating
      // WOULD cost), but only an advertised namespace adds to the session
      // total, which describes context actually spent.
      let costLabel = "";
      if (connection && connection.tools.length > 0) {
        const visible = this.visibleTools(server.namespace, connection.tools);
        if (visible.length > 0) {
          const sample = estimateFromConnectedTools(visible);
          costLabel = ` — ${formatCostLabel(sample)}`;
        }
      } else {
        // `server` came through getProfiledActiveServers, so this is the
        // merged list (see mergeToolCache) -- do not re-resolve it here.
        const cached = server.toolCache;
        if (cached && cached.length > 0) {
          costLabel = ` — ${formatCostLabel(estimateFromToolCache(cached))}`;
        }
      }

      // Compliance annotation — the grade is a trust signal, so it's
      // shown unconditionally whenever this server carries one (A–F).
      // Both sources are local: the grade recorded on its bundles.json
      // entry, and the `yaw-mcp audit` result cached in grades.json,
      // which is overlaid on top (see hydrateComplianceGrades). Passing
      // graded server → `[A]` tag. When YAW_MCP_MIN_COMPLIANCE is set
      // and the grade is below it, replace the tag with an inline
      // refusal reason so the model knows why the line is surfaced but
      // won't be activated. Ungraded servers stay unannotated — don't
      // punish unknown when many installed servers have never been
      // graded.
      let complianceLabel = "";
      if (server.complianceGrade) {
        if (minCompliance !== null && !passesMinCompliance(server.complianceGrade, minCompliance, server.namespace)) {
          // Distinguish an unrecognized grade string from a recognized
          // grade that ranks below the floor — both fail the filter, but
          // calling an unrecognized "Pass" grade "below B" is misleading.
          const label =
            classifyGrade(server.complianceGrade).kind === "unrecognized"
              ? `unrecognized, won't auto-activate`
              : `below YAW_MCP_MIN_COMPLIANCE=${minCompliance}, won't auto-activate`;
          complianceLabel = ` (grade ${server.complianceGrade} — ${label})`;
        } else {
          complianceLabel = ` [${server.complianceGrade}]`;
        }
      }

      lines.push(
        `  ${server.namespace} — ${server.name} [${status}]${driftMarker} (${server.type})${relevance}${costLabel}${complianceLabel}`,
      );

      const shadow = formatShadowLine(server);
      if (shadow) lines.push(`    ${shadow}`);

      // Surface recent unreliability so the LLM can prefer a healthier
      // alternative. Session-local; activation failures take precedence
      // over per-call error rate (see formatHealthWarning).
      const warning = formatHealthWarning(connection?.health, this.activationFailures.get(server.namespace));
      if (warning) lines.push(`    ${warning}`);
      // A server whose tools are unknown because pre-warm is backing off
      // after a recent failure (possibly in another pane's broker). Without
      // this the server just has no tool names, and nothing says why or
      // that activating it retries. Skipped when the session-local warning
      // above already reports a failure.
      // prewarmMustLearn, not !hasKnownTools: a server re-learning after a
      // config change still serves the list learned under the OLD config
      // while it is backed off, and that list is wrong by construction --
      // the one case the user most needs told about.
      if (!connection && !warning && this.prewarmMustLearn(server)) {
        const failure = this.prewarmBackoffFor(server);
        if (failure) {
          const ageMin = Math.max(1, Math.round((Date.now() - failure.failedAt) / 60_000));
          const msg = failure.message
            ? `: ${failure.message.length > 120 ? `${failure.message.slice(0, 117)}...` : failure.message}`
            : "";
          const what = this.hasKnownTools(server)
            ? "tools listed may be stale (learned under a previous config); re-learn failed"
            : "tools unknown, startup pre-warm failed";
          lines.push(`    warn: ${what} ${ageMin}m ago${msg}; activate it to retry`);
        }
      }

      // Dormant-reliability warning — pulls from persisted learning when
      // this server isn't currently loaded, so the LLM sees flaky history
      // before it tries to activate. Suppressed for loaded servers (the
      // live health warning above already covers them with fresher data).
      if (!connection) {
        const reliability = formatReliabilityWarning(this.learning.get(server.namespace));
        if (reliability) lines.push(`    ${reliability}`);
      }

      // Inline usage hint — cumulative success count + who tends to
      // get loaded alongside this server. Counts come from state.json
      // (persistence.ts) so they carry across yaw-mcp restarts. Silent
      // when neither signal has evidence yet. See usage-hints.ts.
      const usageHint = formatUsageHint(this.learning.get(server.namespace), coUsageMap.get(server.namespace) ?? []);
      if (usageHint) lines.push(`    ${usageHint}`);

      // What the [TOOLS CHANGED] marker means and where to review it. Counts
      // on every card; the NAMES only on a focused one, which was asked for
      // and is bounded by one server. Names are upstream-written text, so
      // they go through displayToolName (formatDiffNameLines) -- and no
      // description is ever rendered here: a changed description is the
      // text this warning is about.
      if (toolDrift) {
        lines.push(
          `    ! tool surface changed since it was pinned: ${formatDiffCounts(toolDrift)}. Not blocked. Review: yaw-mcp trust tools ${server.namespace}`,
        );
        if (focused) for (const l of formatDiffNameLines(toolDrift)) lines.push(`      ${l}`);
      }

      // Tool names. A dormant server renders from the cache (same merged list
      // as the cost label above); a CONNECTED one renders only under focus,
      // where the meta-tool's own description promises that server's complete
      // list. The load-bearing case there is a connection the client never
      // activated -- under gateway exposure tools/list withholds its tools, so
      // without this the names appear NOWHERE in the session.
      //
      // RAW connection.tools, not this.visibleTools(): as the label below says,
      // line describes what the SERVER offers, with policy annotated rather
      // than omitted. Both shapes carry a bare `name`, which is all it reads.
      if (!connection || focused) {
        const names: Array<{ name: string }> | undefined = connection ? connection.tools : server.toolCache;
        if (names && names.length > 0) {
          // In the RANKED shape, a server the query did not match at all
          // contributes nothing but noise here -- its card still names it, its
          // type and its tool count, which is what the model needs to know it
          // exists. rankServers only emits entries scoring above zero, so a
          // non-matching namespace is ABSENT from the map rather than mapped to
          // 0; `?? 0` is what makes the test fire at all. Bare `context`
          // truthiness, matching every other branch in this function, so
          // discover("") stays on the unranked path here too.
          const dropped = focused === undefined && Boolean(context) && (scores.get(server.namespace) ?? 0) <= 0;
          if (dropped) {
            omittedToolNames = true;
          } else {
            // A focused call is bounded by one server and was explicitly asked
            // for, so it renders the full list -- that is the recovery path the
            // cap depends on existing.
            const cap = focused ? names.length : ConnectServer.DISCOVER_TOOL_NAME_CAP;
            const shown = names.slice(0, cap);
            // Annotated, not omitted. This list describes what the SERVER
            // offers, and a tool quietly missing from it reads as a yaw-mcp
            // bug rather than as the policy the user themselves wrote.
            const label = (t: { name: string }): string => `${t.name}${this.toolPolicyLabel(server.namespace, t.name)}`;
            const hidden = names.length - shown.length;
            if (hidden > 0) omittedToolNames = true;
            const more = hidden > 0 ? ` (+${hidden} more)` : "";
            lines.push(`    known tools: ${shown.map(label).join(", ")}${more}`);
            namingExample ??= this.callableExample(
              server.namespace,
              shown.map((t) => t.name),
            );
          }
        }
      }
    }

    // One short footer rather than a per-line pointer: the recovery hint is
    // 75 bytes if repeated on every truncated server (2,250 across 30) versus
    // 11 bytes for the marker plus one 112-byte line. Only when something was
    // actually omitted -- an unconditional footer would move text that existing
    // discover fixtures, all of them under the cap, never expected to move.
    if (omittedToolNames && !focused) {
      lines.push(
        context
          ? `\nTool lists show the first ${ConnectServer.DISCOVER_TOOL_NAME_CAP} names, for matching servers only; call mcp_connect_discover(server: "<namespace>") for one server's full list.`
          : `\nTool lists show the first ${ConnectServer.DISCOVER_TOOL_NAME_CAP} names; call mcp_connect_discover(server: "<namespace>") for one server's full list.`,
      );
    }

    // The naming footer: one line wherever bare tool names rendered above.
    if (namingExample !== undefined) {
      lines.push(
        `\nTool names above are the server's own; call one as <namespace>_<tool> (e.g. ${namingExample}). mcp_connect_exec and tools/call also accept a bare name that only one server has.`,
      );
    }

    // Overlapping tools block — detect bare tool names that appear in
    // ≥2 currently-connected servers. Dormant/installed-but-not-connected
    // servers are excluded; we only have live schemas for connected ones.
    // Capped at the top 5 overlaps (by namespace count desc, bare-name
    // alphabetical tie-break) to keep output bounded. Suppressed entirely
    // when no overlaps exist.
    const overlaps = computeToolOverlaps(this.connections.values());
    if (!focused && overlaps.length > 0) {
      lines.push("\nOverlapping tools (same bare name in multiple servers):");
      const top = overlaps.slice(0, 5);
      for (let i = 0; i < top.length; i++) {
        const o = top[i];
        const suffix = i === 0 ? " (use mcp_connect_dispatch to disambiguate)" : "";
        lines.push(`  ${o.bareName} — available in: ${o.namespaces.join(", ")}${suffix}`);
      }
      // Each of these is also refused as ambiguous by exec and tools/call
      // (which also count cached servers), so say what to pass instead.
      lines.push("  A bare name listed here is ambiguous: call it by its full <namespace>_<tool> name.");
    }

    // Bundle completions — inline install nudge for curated stacks where
    // the user already has ≥1 member installed. Top 3 by fewest-missing-
    // first (cheapest to complete), ties broken by most-momentum then id.
    // Suppressed when every bundle is either fully installed or entirely
    // absent. Same data source AND same server set as mcp_connect_bundles
    // action="match" and `yaw-mcp bundles match` (active + profile-allowed
    // via getProfiledActiveServers) but surfaced here so the model can act
    // without the extra round-trip. Feeding ALL configured servers here --
    // disabled and profile-blocked included -- made the three surfaces
    // disagree: a bundle whose only missing member was a DISABLED server
    // read as complete in discover while match called it partial.
    //
    // Reuses `allProfiled` rather than calling getProfiledActiveServers()
    // a second time: it is the same list, and the re-call paid for another
    // mergeToolCache clone per server on every uncached discover.
    const allInstalled = allProfiled.map((s) => s.namespace);
    const bundleGaps = topPartialBundles(allInstalled, 3);
    if (!focused && bundleGaps.length > 0) {
      lines.push("\nBundle completions (add, enable or allow these to unlock curated stacks):");
      for (const { bundle, have, missing } of bundleGaps) {
        // Worded per remedy (see splitBundleMissing): a member that is
        // installed but disabled or profile-blocked is not something to add.
        const { notInstalled, disabled, blocked } = this.splitBundleMissing(missing);
        const gaps = [
          notInstalled.length > 0 ? `add: ${notInstalled.join(", ")}` : "",
          disabled.length > 0 ? `enable (installed, disabled): ${disabled.join(", ")}` : "",
          blocked.length > 0 ? `blocked by the project profile: ${blocked.join(", ")}` : "",
        ].filter((part) => part.length > 0);
        lines.push(`  ${bundle.id} — have: ${have.join(", ")}; ${gaps.join("; ")}`);
      }
    }

    const inactive = this.config.servers.filter((s) => !s.isActive);
    if (!focused && inactive.length > 0) {
      lines.push("\nDisabled servers:");
      for (const server of inactive) {
        lines.push(`  ${server.namespace} — ${server.name} ("isActive": false)`);
      }
      // The file IN EFFECT, as the rest of discover names it (bundlesFileHint):
      // a bare "bundles.json" can send the edit to a file this session ignores.
      lines.push(`  (set "isActive": true in ${bundlesFileHint("defines-it")} to enable one)`);
    }

    // Shadow-driven install candidates — its OWN section, gated OFF by
    // default. Only runs the offline shell-history scan when the gate is
    // on (env or config); otherwise this is a no-op and the output above
    // is byte-identical to a build without the feature. See
    // buildInstallCandidatesLines + install-nudge.ts.
    // Gated on the CALL rather than on its output: this runs the offline
    // shell-history scan and then records a per-CLI nudge cooldown, so
    // suppressing only the lines would burn a nudge the user never saw.
    // listOnly skips the CALL for the same reason: a client UI listing
    // servers must not scan history or spend a cooldown on a nudge the model
    // never sees.
    if (!focused && !listOnly) lines.push(...this.buildInstallCandidatesLines(allProfiled));

    // Count CONNECTED connections only, the same slot definition the
    // concurrent-load cap uses (evaluateCapFor). An error-state entry is an
    // EMPTY slot to the cap, so counting it here made the summary claim a
    // server was "loaded in this session" that a concurrent activation could
    // take the slot of -- two different answers to one question. This is a
    // count of held SLOTS, deliberately not of advertised namespaces: a
    // connected-but-unadvertised server still occupies one.
    const activeCount = Array.from(this.connections.values()).filter((c) => c.status === "connected").length;
    // Count ADVERTISED, EXPOSED tools (post-filter) so the summary matches
    // what tools/list actually hands the client — hidden tools don't spend
    // context even though the upstream exposes them, and under gateway
    // exposure neither do the tools of a namespace the client never
    // activated (see isAdvertised above). Error-state connections are
    // excluded for the same reason they don't count as slots: their tools
    // are not reachable.
    const totalTools = Array.from(this.connections.values()).reduce((sum, c) => {
      const ns = c.config.namespace;
      if (c.status !== "connected" || !isAdvertised(ns)) return sum;
      return sum + this.visibleTools(ns, c.tools).length;
    }, 0);
    const tokenSummary = totalContextTokens > 0 ? ` (~${totalContextTokens.toLocaleString()} tokens)` : "";
    lines.push(
      `\n${activeCount} loaded in this session, ${totalTools} ${totalTools === 1 ? "tool" : "tools"} in context${tokenSummary}.`,
    );
    lines.push(
      context
        ? "Use mcp_connect_dispatch(intent) to load the best server in one step, or mcp_connect_activate to pick explicitly."
        : "Use mcp_connect_activate to load a server's tools by namespace.",
    );

    // Marketplace hint — steer sparse-config users to the catalog without
    // nagging power users. Threshold counts installed servers (active +
    // inactive) in the user's bundles.json; anyone under the cutoff gets a
    // one-line pointer at the public catalog. No API is hit — the catalog
    // is a static browsable surface, so this is a URL hint, not a full
    // meta-tool.
    if (!focused && this.config.servers.length < ConnectServer.MARKETPLACE_HINT_THRESHOLD) {
      lines.push(
        "Browse the catalog at https://yaw.sh/mcp/catalog/ and add servers with `yaw-mcp add <slug>` — they land in ~/.yaw-mcp/bundles.json and show up on your next mcp_connect_* call, with no client restart.",
      );
    }

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  // Build the opt-in "Install candidates" block from the offline shell-
  // history shadow scan. Returns [] (no lines, byte-identical output) when
  // the gate is off — the load-bearing privacy property: with the gate
  // unset the scan never runs and nothing about shell history is read.
  //
  // When ON, for each heavily-used CLI the scan found:
  //   - skip unless count >= INSTALL_NUDGE_MIN_COUNT (noise floor),
  //   - skip unless a FIRST-PARTY install target exists (installTargetForCli;
  //     a CLI like kubectl/npm/ssh with no target produces no nudge),
  //   - skip if ANY namespace the CLI maps to is already installed (the user
  //     already has a server that covers it — intersect the hit's namespaces
  //     with the installed set),
  //   - skip if the per-CLI cooldown hasn't elapsed (shouldNudge).
  // Surviving CLIs are recorded (recordNudges, one write per discover) so they stay suppressed for
  // the cooldown, and rendered as one line + the `yaw-mcp add <slug>` CLI
  // command that installs the server. The nudge points at the CLI rather
  // than a meta-tool: adding a server writes ~/.yaw-mcp/bundles.json, which
  // is the CLI's job, and the model can surface the command to the user.
  //
  // Privacy: the only data emitted is the aggregate integer count + the
  // first-party package / namespace / name. No raw history line, command
  // text, or argument ever reaches this output, and nothing here is sent to
  // analytics — scanShellHistoryForShadows is local-only and returns just
  // { cli, count, namespaces }.
  private buildInstallCandidatesLines(activeServers: UpstreamServerConfig[]): string[] {
    if (!this.installNudge) return [];

    // Namespaces the user already has installed (active, profile-narrowed).
    // A CLI whose shadow maps onto any of these is already covered — no nudge.
    const installedNamespaces = new Set(activeServers.map((s) => s.namespace));

    const hits = scanShellHistoryForShadows({ home: this.nudgeHome, env: this.nudgeEnv });

    const candidates: Array<{
      cli: string;
      count: number;
      target: { package: string; namespace: string; name: string };
    }> = [];
    for (const hit of hits) {
      if (hit.count < INSTALL_NUDGE_MIN_COUNT) continue;
      // Already covered by an installed server for any namespace this CLI
      // shadows — they have it; don't nudge.
      if (hit.namespaces.some((ns) => installedNamespaces.has(ns))) continue;
      const target = installTargetForCli(hit.cli);
      if (!target) continue;
      // Defense in depth: never nudge toward a target whose own namespace is
      // already installed, even if the shadow registry didn't list it.
      if (installedNamespaces.has(target.namespace)) continue;
      if (!shouldNudge(hit.cli, this.nudgeHome)) continue;
      candidates.push({ cli: hit.cli, count: hit.count, target });
    }

    if (candidates.length === 0) return [];

    const lines: string[] = ["\nInstall candidates (from your recent shell usage; history stays local):"];
    for (const { cli, count, target } of candidates) {
      lines.push(`  ${cli.padEnd(10)} (ran ${count}x recently) -> install ${target.package}`);
      lines.push(`     run: yaw-mcp add ${target.namespace}`);
    }
    // Suppress every surfaced CLI for the cooldown in ONE read-modify-write
    // (see install-nudge.ts recordNudges) -- the per-CLI call in the loop was
    // N writes of the same file for one discover.
    recordNudges(
      candidates.map((c) => c.cli),
      this.nudgeHome,
    );
    return lines;
  }

  // Activate a single server by namespace. Shared by handleActivate,
  // handleDispatch, and handleDiscoverWithAutoWarm so error handling,
  // retries, and caching live in one place.
  //
  // Dedup guarantee: two concurrent callers for the same namespace
  // share one in-flight activation. Without this, a tool call landing
  // on a disconnected upstream while another tool call was already
  // trying to reactivate the same namespace would spawn a duplicate
  // child process; the second set() would win and the first would leak
  // until its transport noticed. See activationInflight.
  //
  // `fromPrewarm` marks the inflight as prewarm-initiated so that
  // prewarmDormantServers can safely disconnect when it is the sole
  // caller, but skip the disconnect when an explicit activate has also
  // joined the inflight promise. An explicit call (fromPrewarm=false)
  // removes the namespace from prewarmNamespaces so prewarm's teardown
  // code sees it as "claimed" and leaves the connection alive.
  //
  // Returns:
  //   { ok: true, message } — already connected or newly connected
  //   { ok: false, message, isChanged: false } — failed or not in config
  private activateOne(namespace: string, progress?: ProgressReporter, fromPrewarm = false): Promise<ActivationResult> {
    // Refuse once shutdown() has latched. Anything spawned from here would
    // land in this.connections after the teardown snapshot and outlive the
    // process's own bookkeeping — a live child nothing will ever close.
    // (runActivateOne carries its own gates: one per attempt, for the retry
    // sleep and the elicitation re-entries that bypass this wrapper, and one
    // after its await, for the spawn that was already in flight when the
    // latch went down.)
    if (this.shuttingDown) {
      return Promise.resolve(this.shuttingDownRefusal(namespace));
    }

    // An explicit (non-prewarm) activation claims the namespace: prewarm
    // must not tear down a connection the user asked for.
    let joinsPrewarm = false;
    if (!fromPrewarm) {
      const wasPrewarmClaim = this.prewarmNamespaces.delete(namespace);
      joinsPrewarm = wasPrewarmClaim && this.activationInflight.has(namespace);

      // Joining a PREWARM-initiated in-flight activation needs its own cap
      // check: the prewarm activation skipped it (prewarm never advertises
      // tools), but a claim converts that connection into a real, advertised
      // one. Without this, an explicit activate landing while prewarm was
      // mid-spawn slipped a live server past a full cap. On refusal, restore
      // the prewarm claim so prewarm's teardown proceeds normally, and
      // refuse exactly like a fresh activation would.
      if (joinsPrewarm) {
        const capDecision = this.evaluateCapFor(namespace);
        if (!capDecision.allow) {
          this.prewarmNamespaces.add(namespace);
          this.ledgerEvent({
            kind: "refusal",
            ns: namespace,
            tool: null,
            via: "activate",
            outcome: "refused",
            reason: "cap",
          });
          return Promise.resolve({
            ok: false,
            isChanged: false,
            capped: true,
            message: capDecision.message,
          });
        }
      }
    }

    const inflight = this.activationInflight.get(namespace);
    if (inflight) {
      progress?.(`"${namespace}" load already in flight — awaiting existing attempt`);
      // On 2026-07-28 pre-warm has no client request to carry a vault or
      // credential prompt, so its attempt gives up where the prompt would
      // go and leaves the asking to "the next explicit activate" -- but an
      // explicit activate that JOINED that attempt is the one that would
      // have asked, and joining handed it the prompt-less failure instead.
      // When this call can carry a prompt and pre-warm's attempt stopped at
      // one, run the activation once more under this call's own request.
      //
      // Every joiner that can carry a prompt is checked, not only the one
      // that claimed the namespace. Their callbacks run back to back when the
      // attempt settles: the first re-run registers its own attempt, so a
      // later joiner joins THAT instead of opening a second prompt.
      const leg = this.inputLegFor(progress);
      if (!fromPrewarm && leg && this.elicitationCapability(leg)) {
        return inflight.then((r) => {
          if (r.ok || r.capped || r.refused) return r;
          // Whether THIS attempt stopped where a prompt would have gone, read
          // after it settled. askDeferred alone is not enough: an explicit
          // activate clears it when it starts its own attempt, so a mark left
          // by an EARLIER activation is still set here and says nothing about
          // the failure just received -- re-running on it would spawn a server
          // the failure did not ask for. A pre-warm attempt carries its own
          // evidence; a background one that gave up where a prompt goes is
          // exactly the attempt that set the mark and left it standing.
          if (!this.askDeferred.has(namespace) && !this.prewarmActivations.has(inflight)) return r;
          // A re-run under another joiner's request is already in flight: the
          // prompt this joiner would ask for has been asked, so join it.
          const rerun = this.activationInflight.get(namespace);
          if (rerun !== undefined && rerun !== inflight) return rerun;
          return this.activateOne(namespace, progress);
        });
      }
      return inflight;
    }

    if (fromPrewarm) {
      this.prewarmNamespaces.add(namespace);
    }
    this.askDeferred.delete(namespace);

    const promise = this.runActivateOne(namespace, progress, fromPrewarm).finally(() => {
      // Clear only if this promise is still the registered one. The
      // elicitation retry deliberately does NOT register a follow-up
      // (maybeElicitAndRetry re-enters runActivateOne directly, inside this
      // very promise, so going through the wrapper would deadlock on our own
      // entry) -- but an identity check is what makes any future path that
      // DOES register one safe, and it costs a Map lookup.
      if (this.activationInflight.get(namespace) === promise) {
        this.activationInflight.delete(namespace);
      }
    });
    if (fromPrewarm) this.prewarmActivations.add(promise);
    this.activationInflight.set(namespace, promise);
    // Ledger the load once, from the call that STARTED it: a joiner returned
    // above and never reaches here. Recorded when a connection was made or an
    // attempt on a configured server failed; an already-loaded no-op, a
    // refusal (ledgered where it is issued) and a name that is not installed
    // are not loads.
    const activationStart = Date.now();
    void promise.then(
      (r) => {
        const attempted = r.ok ? r.isChanged : !r.refused && !r.capped;
        if (!attempted) return;
        if (!r.ok && !this.config?.servers.some((sc) => sc.namespace === namespace)) return;
        this.ledgerEvent({
          kind: "activation",
          ns: namespace,
          tool: null,
          outcome: r.ok ? "ok" : "error",
          ...(r.ok ? {} : { category: classifyError(r.message) }),
          ms: Date.now() - activationStart,
          reason: fromPrewarm ? "prewarm" : "request",
        });
      },
      () => undefined,
    );
    return promise;
  }

  // The one refusal every shutdown gate returns -- the pre-spawn check in
  // activateOne, the per-attempt check at the top of runActivateOne's loop,
  // and its post-handshake check -- so they cannot drift apart in wording.
  private shuttingDownRefusal(namespace: string): { ok: false; message: string; isChanged: false; refused: true } {
    return {
      ok: false,
      isChanged: false,
      refused: true,
      message: `"${namespace}" was not loaded — yaw-mcp is shutting down.`,
    };
  }

  /** The refusal for a connection that came up against config the user had
   *  already changed. Says what moved and that a retry is the whole remedy --
   *  the next activation reads the entry as it now stands, with no restart. */
  private staleLaunchRefusal(
    namespace: string,
    reason: "removed" | "disabled" | "launch-config-changed",
  ): { ok: false; message: string; isChanged: false; refused: true } {
    const what =
      reason === "removed"
        ? "was removed from bundles.json while it was loading"
        : reason === "disabled"
          ? 'was set to "isActive": false in bundles.json while it was loading'
          : "changed while it was loading";
    const next = reason === "launch-config-changed" ? ` Activate "${namespace}" again to load the current entry.` : "";
    return {
      ok: false,
      isChanged: false,
      refused: true,
      message: `"${namespace}" ${what}, so the connection that just came up was already stale and has been closed.${next}`,
    };
  }

  // Evaluate the concurrent-server cap for one candidate namespace against
  // the CURRENT slot occupancy. Shared by runActivateOne and the prewarm
  // claim path in activateOne so the two can never disagree on what counts.
  //
  // What occupies a slot: connected non-prewarm connections, plus pending
  // reservations (a DIFFERENT namespace mid-`await connectToUpstream`
  // occupies a slot even though its connection isn't in this.connections
  // yet -- without that, two concurrent activations of distinct namespaces
  // both pass the check against the same connected set and overshoot the
  // cap, a TOCTOU). Prewarm-claimed namespaces are exempt in both
  // directions -- see the fromPrewarm note at the runActivateOne call site.
  //
  // What gets a self-allowance: the candidate's OWN entry in
  // this.connections, at status "error" ONLY. A dead (error-state)
  // connection represents a slot that was already granted -- auto-reconnect
  // re-spawns through this same path, and refusing it at a full cap would
  // strand a legitimately-loaded server in its error state (with a refusal
  // message pointing at mcp_connect_activate, which would refuse
  // identically). evaluateServerCap treats a namespace present in `loaded`
  // as free. A "disconnected" entry gets NO allowance: that status only
  // exists mid-teardown (disconnectFromUpstream flips it synchronously,
  // then the prewarm teardown / idle reaper / deactivate await the close
  // before deleting the map entry), i.e. the slot is being RELEASED -- an
  // activate landing in that multi-second window must queue behind the cap
  // like any fresh activation, not ride a slot that is going away. The
  // auto-reconnect path never sees this: its stale entry reads "error" for
  // the entire activation (the failure path restores "error" after the
  // close, keeping later retries eligible).
  private evaluateCapFor(namespace: string): CapDecision {
    const loadedSlots: LoadedSlot[] = [];
    const counted = new Set<string>();
    for (const [ns, conn] of this.connections) {
      const ownDeadSlot = ns === namespace && conn.status === "error";
      if ((conn.status === "connected" || ownDeadSlot) && !this.prewarmNamespaces.has(ns)) {
        loadedSlots.push({
          namespace: ns,
          idleCount: this.idleCallCounts.get(ns) ?? 0,
          tokens: this.estimateTokensFor(ns),
        });
        counted.add(ns);
      }
    }
    for (const ns of this.pendingActivations) {
      // Skip self (not reserved yet), anything already counted as a
      // live connection, and prewarm-claimed reservations.
      if (ns !== namespace && !counted.has(ns) && !this.prewarmNamespaces.has(ns)) {
        loadedSlots.push({
          namespace: ns,
          idleCount: this.idleCallCounts.get(ns) ?? 0,
          tokens: this.estimateTokensFor(ns),
        });
        counted.add(ns);
      }
    }
    return evaluateServerCap(namespace, loadedSlots, this.serverCap, {
      tokenCap: this.toolTokenCap,
      candidateTokens: this.estimateTokensFor(namespace),
    });
  }

  /** Estimated tool-surface tokens for one namespace, live if it is
   *  connected and from the cache if it is not.
   *
   *  Returns undefined when neither source has a tool list -- an unknown, not
   *  a zero. evaluateServerCap treats the two differently on purpose: a zero
   *  claims the server is free and would let an unmeasured 60-tool upstream
   *  slip under a token ceiling, while an undefined simply leaves the token
   *  dimension out of the decision for that slot. A candidate with no
   *  estimate cannot be refused by the token cap at all, which is the right
   *  way to fail: the count cap still applies, and a guess is not grounds to
   *  refuse a load. */
  private estimateTokensFor(namespace: string): number | undefined {
    const conn = this.connections.get(namespace);
    if (conn && conn.tools.length > 0) return estimateFromConnectedTools(conn.tools).tokens;
    const cache = this.cachedToolsFor(namespace);
    if (!cache || cache.length === 0) return undefined;
    return estimateFromToolCache(cache).tokens;
  }

  /** The tool list known for a namespace WITHOUT a live connection: the
   *  learned list (this.toolCache), as mergeToolCache resolves it while the
   *  config still defines the server -- an empty list reads as undefined --
   *  else whatever this session learned about it. The one lookup
   *  estimateTokensFor and unmatchedFilterNames both need, kept in one place
   *  so the two cannot drift apart. */
  private cachedToolsFor(namespace: string): Array<{ name: string; description?: string }> | undefined {
    const config = this.config?.servers.find((s) => s.namespace === namespace);
    return config ? this.mergeToolCache(config).toolCache : this.toolCache.get(namespace);
  }

  // The BROKER's rendering of the shared spawn gate. The decision itself lives
  // in spawn-gate.ts (spawnGateVerdict) so `yaw-mcp call` -- which spawns a
  // configured server from a shell, with no broker in the process -- enforces
  // the identical policy without importing this module.
  //
  // Five callers HERE. Two actually execute the server's configured command
  // with its resolved env -- runActivateOne (persistent activation) and
  // handleReadTool (transient inspect) -- so "we disconnect afterwards" buys
  // read_tool no exemption. Those two used to carry line-for-line copies of
  // the checks, which meant a policy change had to land twice to stay
  // consistent. The other three spawn nothing and only want the verdict as
  // text: handleSecretsReport, to say why a named server is missing from its
  // report, handleExec's pre-flight, to refuse a pipeline before step 0
  // when a later step's deferred server would be refused anyway, and
  // buildDiscoverOutputImpl's focus miss, to say why a named server is not
  // loadable (it passes "activate", the action the reader would take). `purpose`
  // supplies the only words that legitimately differ: what the caller was
  // about to do with the server.
  //
  // The WORDS stay here rather than in the shared module because the
  // remediation is world-specific: inside the broker the fix for a disabled
  // server is an edit picked up on the next mcp_connect_* call, and a shell
  // caller has no such call to wait for. Same verdict, different sentence.
  private spawnGateRefusal(
    server: UpstreamServerConfig,
    purpose: "activate" | "inspect its tools" | "report its secrets",
  ): string | null {
    const refusal = spawnGateVerdict(server, this.profile, resolveMinCompliance(), this.config?.servers ?? [server]);
    if (!refusal) return null;
    const text = this.spawnGateRefusalText(refusal, purpose);
    // A misspelled policy key enforces nothing, so a refusal may not be the one
    // the user meant to write: policyWarnings rides the Note on every kind. A
    // broken policy file is named on every kind too -- the disabled/profile/
    // compliance sentences never print the policyErrors themselves -- by
    // reading policyErrors DIRECTLY here (#230): the loader no longer folds
    // those messages into policyWarnings, and the policy-invalid text already
    // prints them via policyErrorText, so only the other kinds add them.
    const notes = [
      ...(refusal.kind === "policy-invalid" ? [] : (this.profile?.policyErrors ?? []).map((e) => e.message)),
      ...(this.profile?.policyWarnings ?? []),
    ];
    return notes.length > 0 ? `${text} Note: ${notes.join(" ")}` : text;
  }

  private spawnGateRefusalText(
    refusal: NonNullable<ReturnType<typeof spawnGateVerdict>>,
    purpose: "activate" | "inspect its tools" | "report its secrets",
  ): string {
    switch (refusal.kind) {
      case "disabled":
        return `"${refusal.namespace}" is installed but disabled. Set "isActive": true for it in ${bundlesFileHint("defines-it")} and try again to ${purpose} -- the edit is picked up on the next mcp_connect_* call, with no client restart.`;
      case "policy-invalid":
        // `purpose` reads as a verb phrase about the server ("inspect its
        // tools"), so name the server first to give "its" an antecedent.
        return `"${refusal.namespace}": cannot ${purpose}. ${policyErrorText(refusal.errors)}`;
      case "profile":
        return `"${refusal.namespace}" is not allowed by the project profile at ${refusal.profilePath}${refusal.identity ? ` (it launches ${refusal.identity}, the same server as a "blocked" entry, so remove that entry to allow it; listing it in "servers" does not)` : ""}.`;
      case "compliance":
        return `Refused to load "${refusal.namespace}": ${complianceRefusalReason(refusal.grade, refusal.min)}. Unset YAW_MCP_MIN_COMPLIANCE (or lower it) to override.`;
    }
  }

  /** One predicate behind every count that claims to describe tools/list.
   *  A tool hidden by a FILTER and a tool hidden by a DENY both leave the
   *  advertised set, so both leave these numbers -- the difference between
   *  them is what happens on a CALL, not on a list.
   *
   *  On the class rather than inside handleDiscover because activate makes the
   *  same claim and got it wrong: both of its messages name a tool count, and
   *  counting with the deny alone over-reported the surface of the very call
   *  that had just narrowed it -- activate({server, tools: [...]}) installs the
   *  filter BEFORE the connect loop runs. One predicate, one place. */
  private visibleTools<T extends { name: string }>(namespace: string, tools: T[]): T[] {
    const f = this.toolFilters.get(namespace);
    return tools.filter((t) => (!f || f.has(t.name)) && !hidesFromLists(this.toolVerdictOf(namespace, t.name)));
  }

  /** Which of a namespace's VISIBLE tools it actually SERVES, and which ones
   *  only look like its own.
   *
   *  `${namespace}_${tool}` is not injective: (ns=`gh`, tool=`actions_list`)
   *  and (ns=`gh_actions`, tool=`list`) both flatten to `gh_actions_list`, so
   *  two loaded servers can claim one wire name. buildToolRoutes resolves that
   *  to exactly one owner (the lexically first namespace, and buildToolList
   *  agrees -- see compareNamespaces), which leaves the loser's tool with no
   *  name any caller can reach: a direct tools/call and an mcp_connect_exec
   *  step both resolve the wire name through that one table, and tools/list
   *  advertises it once.
   *
   *  Both activate messages used to render straight from visibleTools, which
   *  is the server's OWN inventory and knows nothing about the rest of the
   *  session. The losing side was therefore told it had loaded a tool that a
   *  call would hand to somebody else, and the only record of the collision
   *  was a stderr warning the model never sees. The verdict has to come from
   *  the route table, so it is asked for here.
   *
   *  Built into a LOCAL rather than through rebuildRoutes(): that assigns
   *  this.toolRoutes, which handleToolCall snapshots at entry precisely
   *  because a rebuild can land mid-call, and this runs on the prewarm path
   *  too, where the connection may be torn down again. `quiet` because the
   *  activation this sits inside rebuilds the real table moments later and
   *  would otherwise log every collision twice.
   *
   *  Deferred servers are deliberately left out of the build: buildToolRoutes
   *  adds a deferred route only where no active connection has already taken
   *  the name, so they cannot change the owner of a name an active namespace
   *  holds -- and `namespace` is active by the time either caller asks. */
  private splitShadowedTools<T extends { name: string; namespacedName: string }>(
    namespace: string,
    tools: T[],
  ): { served: T[]; shadowed: Array<{ tool: T; owner: string }> } {
    const routes = buildToolRoutes(this.connections, [], true);
    const served: T[] = [];
    const shadowed: Array<{ tool: T; owner: string }> = [];
    for (const tool of this.visibleTools(namespace, tools)) {
      const owner = routes.get(tool.namespacedName)?.namespace;
      // An absent route means nothing else claimed the name either, so there
      // is nobody to attribute it to; count it as served rather than invent a
      // collision.
      if (owner !== undefined && owner !== namespace) shadowed.push({ tool, owner });
      else served.push(tool);
    }
    return { served, shadowed };
  }

  /** The sentence appended to an activate message when the namespace lost a
   *  name to another one, or "" when it did not.
   *
   *  Empty string on the common path so a session with no collisions sees the
   *  message it has always seen. The text names the WIRE name (what the model
   *  would have called), the namespace that actually answers it, and the bare
   *  tool on this server that is now unreachable -- the three facts needed to
   *  either go call the right server on purpose or stop trying.
   *
   *  The unload remedy is a claim about yaw-mcp's own behaviour, so it has a
   *  test: deactivating the owner rebuilds the routes and the name moves to
   *  this server. The rename remedy needs none -- two namespaces that no
   *  longer share a prefix cannot flatten onto one name -- but it is the
   *  operator's move, not the model's, so the note offers both. */
  private shadowedToolNote(
    namespace: string,
    shadowed: Array<{ tool: { name: string; namespacedName: string }; owner: string }>,
  ): string {
    if (shadowed.length === 0) return "";
    const shown = shadowed.slice(0, ConnectServer.SHADOWED_TOOL_NAME_CAP);
    const entries = shown
      .map((s) => `"${s.tool.name}" flattens to ${s.tool.namespacedName}, already served by "${s.owner}"`)
      .join("; ");
    const hidden = shadowed.length - shown.length;
    const more = hidden > 0 ? `; and ${hidden} more` : "";
    const one = shadowed.length === 1;
    const subject = one ? "1 tool" : `${shadowed.length} tools`;
    return (
      `\nName collision: ${subject} of "${namespace}" cannot be called.` +
      ` ${entries}${more}.` +
      ` ${one ? "That name routes" : "Those names route"} to the namespace shown instead of "${namespace}".` +
      ` Unload that namespace with mcp_connect_deactivate, or rename one of the colliding namespaces in bundles.json,` +
      ` to free ${one ? "the name" : "the names"}.`
    );
  }

  /** Why THIS activation may take tens of seconds, or "" when it should not.
   *
   *  A first activation of an `npx` / `uvx` / `docker` server pays for a
   *  download before the server process even starts, and the progress line
   *  said only `Spawning "gh" upstream...` -- so a 30s wait looked identical to
   *  a hang, and the model had nothing to tell the user except that it was
   *  waiting. Naming the cost up front is the difference between "this is
   *  stuck" and "this is fetching a package".
   *
   *  "First" is decided by the tool cache: a namespace yaw-mcp has ever
   *  successfully listed tools for has its names persisted (state.json, via
   *  toolCache), so a cache HIT means this machine has run this server before
   *  and the launcher's own cache is warm. A miss is a first load in every
   *  sense that matters here. The hint is hedged ("may"), because a package
   *  can also already be in the npx/uv cache from outside yaw-mcp -- and the
   *  oam rewrite only ever applies to a package that IS already on disk.
   *
   *  Local servers only: a remote entry spawns nothing and downloads nothing.
   */
  private coldStartHint(server: UpstreamServerConfig): string {
    if (server.type !== "local" || server.command === undefined) return "";
    const cached = this.mergeToolCache(server).toolCache;
    if (cached && cached.length > 0) return "";
    // The launcher basename with its Windows extension stripped, so `npx.cmd`,
    // `C:/.../uvx.exe` and a bare `npx` are one launcher. A local copy of the
    // pattern, not nodeLaunchKind's (oam-spawn.ts WIN_EXE_EXT): this one also
    // strips `.ps1`, which that one leaves on.
    const base = (server.command.split(/[\\/]/).pop() ?? server.command).replace(/\.(exe|cmd|bat|ps1)$/i, "");
    const fetches = COLD_START_LAUNCHERS[base.toLowerCase()];
    return fetches === undefined ? "" : ` first load on this machine: ${fetches}`;
  }

  // `skipCap` is for the post-elicitation retry only: that caller is already
  // inside this namespace's own activation, holding its pendingActivations
  // reservation, and the user has just typed a credential. evaluateCapFor
  // deliberately does NOT grant a self-allowance for a pending reservation
  // (see its "skip self" comment), so a re-check there could refuse the
  // retry because OTHER namespaces filled the cap while the modal was open --
  // credentials typed, slot gone, nothing to show for it.
  //
  // `isElicitRetry` marks the ONE re-entry maybeElicitAndRetry makes after the
  // user typed credentials. It exists to stop that re-entry eliciting again:
  // the prompt budget is per namespace, not per activate, so a child that
  // keeps reporting the same key missing would otherwise open a second,
  // byte-identical modal inside the same activate call -- spending the whole
  // budget (and three spawn attempts plus their retry sleeps) before the user
  // has any chance to go fix the value somewhere else.
  private async runActivateOne(
    namespace: string,
    progress?: ProgressReporter,
    fromPrewarm = false,
    skipCap = false,
    isElicitRetry = false,
  ): Promise<ActivationResult> {
    const existing = this.connections.get(namespace);
    if (existing && existing.status === "connected") {
      progress?.(`"${namespace}" already loaded`);
      // The same predicate the fresh-connect path counts with, and the same one
      // tools/list applies -- filter AND deny, not deny alone. The raw inventory
      // reports a number that includes tools no client can see and the gate
      // would refuse; counting with the deny alone then over-reported the very
      // call that had just narrowed the surface, because
      // activate({server, tools: [...]}) installs the filter before this loop
      // runs. A re-activation narrowing gh to one tool answered "already loaded
      // with 2 tools" while the tools/list it triggered carried one.
      //
      // It is also the same ROUTE split the fresh-connect path reports, and
      // for the same reason: a tool whose flattened name another loaded
      // namespace already owns is not one this server serves, however plainly
      // it sits in its own inventory. Counting it answered "already loaded
      // with 2 tools" for a server exactly one of whose tools a call reaches.
      const { served, shadowed } = this.splitShadowedTools(namespace, existing.tools);
      return {
        ok: true,
        isChanged: false,
        message: `"${namespace}" is already loaded with ${served.length} ${
          served.length === 1 ? "tool" : "tools"
        }.${this.shadowedToolNote(namespace, shadowed)}`,
        serverId: existing.config.id,
      };
    }

    const anyMatch = this.config?.servers.find((s) => s.namespace === namespace);
    if (!anyMatch) {
      // Split "not found" from "disabled" so the caller knows whether to
      // (a) fix a typo / install the server or (b) set "isActive": true
      // for it in the bundles.json that defines it. Fuzzy suggestions only
      // when the input is a clear near-miss — noise-free by construction
      // (closestNames returns [] otherwise).
      const allNamespaces = this.config?.servers.map((s) => s.namespace) ?? [];
      const suggestions = closestNames(namespace, allNamespaces, 3);
      const hint =
        suggestions.length > 0
          ? ` Did you mean: ${suggestions.join(", ")}?`
          : " Use mcp_connect_discover to see installed servers.";
      return { ok: false, isChanged: false, message: `"${namespace}" is not installed.${hint}` };
    }
    const serverConfig = anyMatch;

    // Disabled / profile / compliance, in that precedence, from the one
    // copy shared with handleReadTool. EVERY activation path — activate,
    // dispatch, discover auto-warm, deferred lazy-activation,
    // autoLoadRecurringPack — funnels through here, so the floor is honored
    // before connectToUpstream with one refusal string per case (and
    // not-installed, above, first). Ungraded servers pass the compliance
    // floor (see passesMinCompliance).
    const gateRefusal = this.spawnGateRefusal(serverConfig, "activate");
    if (gateRefusal) {
      // Not for pre-warm: nobody asked for that load, so its refusal is not
      // an event a person looking at `logs` did anything to cause.
      if (!fromPrewarm) this.ledgerSpawnRefusal(serverConfig, "activate");
      return { ok: false, isChanged: false, refused: true, message: gateRefusal };
    }

    // Concurrent-load cap. Connected servers count; error-state
    // connections don't, because they aren't contributing tools to
    // the LLM's context. We compute the slot list fresh here — it's
    // cheap (Map iteration) and guaranteed to reflect state after
    // any auto-unloads that fired between the check and this call.
    // Pending reservations (pendingActivations) count too: a DIFFERENT
    // namespace mid-`await connectToUpstream` occupies a slot even though
    // its connection isn't in this.connections yet. Without this, two
    // concurrent activations of distinct namespaces both pass the check
    // against the same connected set and overshoot the cap (TOCTOU).
    // The cap exists to bound the LLM's context (server-cap.ts), and
    // prewarm contributes nothing to it: prewarm connections are never
    // advertised (gateway exposure keys on sessionActivated) and are torn
    // down within milliseconds of learning the tool list. So prewarm is
    // exempt in BOTH directions -- a prewarm activation skips the check
    // (fromPrewarm), and prewarm-claimed namespaces do not occupy slots
    // that would refuse a concurrent real activation (the startup race
    // with autoLoadRecurringPack: both fire from oninitialized, and a
    // batch of 3 prewarm reservations used to eat half a default cap of
    // 6). A prewarm namespace CLAIMED by an explicit activate leaves
    // prewarmNamespaces (activateOne with fromPrewarm=false deletes it)
    // and starts counting like any other connection. `skipCap` is the other
    // exemption -- the post-elicitation retry, which is re-entering an
    // activation that already cleared this gate (see the flag's comment
    // above runActivateOne).
    if (!fromPrewarm && !skipCap) {
      const capDecision = this.evaluateCapFor(namespace);
      if (!capDecision.allow) {
        this.ledgerEvent({
          kind: "refusal",
          ns: namespace,
          tool: null,
          via: "activate",
          outcome: "refused",
          reason: "cap",
        });
        return {
          ok: false,
          isChanged: false,
          capped: true,
          message: capDecision.message,
        };
      }
    }

    // Reserve our slot synchronously — before the first `await` below — so
    // a concurrent activation of a different namespace sees us in the count
    // above. Released in the finally regardless of outcome; on success the
    // namespace lives in this.connections (counted there), so there is no
    // gap. maybeElicitAndRetry re-enters runActivateOne for the SAME
    // namespace, which the Set makes idempotent -- but NOT cap-safe on its
    // own: evaluateCapFor skips a self-reservation rather than treating it
    // as an occupied slot, so the retry would be re-checked against a cap
    // other namespaces may have filled during the elicitation. That is why
    // the retry passes skipCap rather than relying on the reservation.
    this.pendingActivations.add(namespace);
    try {
      // Fill any env keys the config leaves unset or empty with
      // session-elicited values (the file wins for a key it sets). Elicited
      // values only apply inside this yaw-mcp process lifetime. Through
      // effectiveEntry so the staleness check below compares this child
      // against the same shape it was launched from.
      const effectiveConfig = this.effectiveEntry(serverConfig);

      let lastError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        // Re-check the latch before EVERY spawn, not only in activateOne.
        // The wrapper's gate is the last one on the way in for attempt 0 of
        // a fresh activation, and it is stale by the time we get here in
        // every other case: attempt 1 sits behind the retry sleep below, and
        // the elicitation re-entries (maybeElicitAndRetry,
        // elicitVaultPassphraseAndRetry) call runActivateOne directly, behind
        // a modal round-trip of up to 60s. A SIGTERM landing in either window
        // used to spawn a fresh child AFTER shutdown() had latched. The
        // post-handshake gate below would close that child -- but only once
        // its handshake resolves, and a cold npx handshake outlives the
        // bounded drain and then the process itself, which orphans it.
        // Refuse instead of spawning.
        if (this.shuttingDown) return this.shuttingDownRefusal(namespace);
        try {
          progress?.(
            attempt === 0
              ? `Spawning "${namespace}" upstream…${this.coldStartHint(effectiveConfig)}`
              : `Retrying "${namespace}" (attempt ${attempt + 1})…`,
          );
          // `progress` is threaded INTO the connect, not just wrapped around
          // it: everything slow about an activation happens inside that call
          // (spawn, handshake, inventory), and from out here the only two
          // observable moments are the ones already reported above and below.
          // See withHeartbeat in upstream.ts.
          const connection = await connectToUpstream(
            effectiveConfig,
            this.onUpstreamDisconnect,
            this.onUpstreamListChanged,
            this.clientBridge,
            progress,
          );
          // shutdown() latched while this handshake was in flight. Its drain
          // is bounded (SHUTDOWN_DRAIN_MS), so by now the teardown may already
          // have snapshotted and cleared this.connections -- registering here
          // would put a live child into a map nothing reads again, and
          // yaw-mcp would exit without ever closing its transport (a child
          // that does not exit on stdin EOF is then orphaned). Close it
          // ourselves and report the refusal the pre-spawn gate would have.
          if (this.shuttingDown) {
            await disconnectFromUpstream(connection).catch(() => {});
            return this.shuttingDownRefusal(namespace);
          }
          // The config can also MOVE while a handshake is in flight, and
          // reconcileConfig cannot see us here: it sweeps this.connections,
          // which we are one line from entering. A namespace removed,
          // disabled or relaunched during the handshake would land in the
          // connected set AFTER the reconcile that would have reaped it, and
          // nothing sweeps it again -- the session keeps serving a server the
          // user has already replaced, for the rest of its life.
          //
          // This is the gate rather than making reconcileConfig aware of
          // in-flight activations, and the difference is that this one cannot
          // itself race. The check and the insert below are ONE synchronous
          // block -- nothing awaits between them -- and every config swap
          // lands behind an await inside maybeReloadBundles, so no reload can
          // interleave. Teaching reconcile about pendingActivations instead
          // would only let it DEFER (there is no connection to close yet),
          // and the deferral is retried at the next meta-tool boundary, which
          // may never come: the leak would shrink from permanent to unbounded
          // rather than close.
          // Compared against effectiveConfig, the shape THIS call launched
          // from, rather than against connection.config: they are the same
          // object in production (connectToUpstream stores what it was
          // given), but the local is the one this scope actually owns, and
          // reading it here does not make the gate depend on the connection
          // faithfully echoing its own config back.
          const stale = this.launchIsStale(namespace, effectiveConfig);
          if (stale) {
            log("info", "Config changed during activation; discarding the connection", { namespace, reason: stale });
            await disconnectFromUpstream(connection).catch(() => {});
            return this.staleLaunchRefusal(namespace, stale);
          }
          progress?.(
            `"${namespace}" loaded ${connection.tools.length} ${connection.tools.length === 1 ? "tool" : "tools"}`,
          );
          // Whatever this insert displaces is closed here, so EVERY path into
          // an activation gets the teardown -- not only handleToolCall's
          // auto-reconnect, which used to be the one caller that closed the
          // entry it replaced. An explicit activate, dispatch, auto-warm,
          // auto-load and pre-warm landing on an "error"-state entry all
          // overwrite it too, and that was safe only while "error" always
          // meant the transport had already closed; a child that closed
          // stdout and kept running would have been orphaned, referenced by
          // nothing shutdown() sweeps. A "connected" entry took the early
          // return at the top of this method, so what is displaced here is
          // an "error" or mid-close "disconnected" one; and
          // disconnectFromUpstream is idempotent and swallows close errors,
          // so the close such an entry may already have coming (the
          // auto-reconnect's own, or the teardown that is mid-close) can run
          // as well.
          //
          // NOT awaited, and read before the set: the staleness check above
          // and this insert must stay one synchronous block (see the comment
          // there), and the SDK's close can spend seconds on a child that
          // will not exit -- time the caller of a successful activation has
          // no reason to wait out.
          const displaced = this.connections.get(namespace);
          this.connections.set(namespace, connection);
          if (displaced !== undefined && displaced !== connection) {
            void disconnectFromUpstream(displaced).catch(() => {});
          }
          this.idleCallCounts.set(namespace, 0);
          // Persists the learned list so the NEXT session skips the pre-warm
          // spawn for this namespace (see learnToolsFrom).
          this.learnToolsFrom(namespace, connection);
          // Compare the surface just fetched with its pin (warn mode: this
          // can only add a note, never refuse the load). Every path into an
          // activation funnels through here -- activate, dispatch, auto-warm,
          // auto-load, pre-warm, auto-reconnect. Awaited so the reply that
          // loads the server can carry the note; safe to await because the
          // staleness check and the insert above are already done. Skipped
          // outright when pinning is not armed, so that path gains no await.
          if (this.toolPinsHome !== null) await this.checkToolPins(namespace, connection.toolSurface);

          // The same predicate tools/list uses. Announcing the raw inventory
          // told the model a denied tool had just been loaded, and the next
          // call to it was refused by the gate -- the one advertised-surface
          // claim the deny did not already cover. The FILTER belongs here for
          // the same reason: a first activate carrying tools: [...] installs it
          // before this runs, and this message ENUMERATES the names, so counting
          // deny-only handed the model back the very tools it asked to hide.
          // The ROUTE table goes on top of that predicate, because the
          // predicate only knows this server's own inventory. Two namespaces
          // can flatten onto one wire name, tools/list and dispatch hand it to
          // a single owner, and the loser's tool becomes uncallable -- so
          // enumerating straight from the inventory told the model it had just
          // loaded a tool that belongs to a different server. See
          // splitShadowedTools.
          const { served, shadowed } = this.splitShadowedTools(namespace, connection.tools);
          const toolNames = served.map((t) => t.namespacedName).join(", ");
          // Activation succeeded — clear any stale penalty so a recovered
          // server isn't permanently demoted for a transient past failure.
          this.activationFailures.delete(namespace);
          return {
            ok: true,
            isChanged: true,
            serverId: serverConfig.id,
            message: `Loaded "${namespace}" — ${served.length} ${
              served.length === 1 ? "tool" : "tools"
            }: ${toolNames}${this.shadowedToolNote(namespace, shadowed)}`,
          };
        } catch (err) {
          lastError = err;
          // A locked or wrong-passphrase vault is decided BEFORE any child is
          // spawned, from state that cannot change in a second. Retrying it
          // buys nothing and costs the fixed 1s sleep plus a warn-level
          // "retrying" line that reads like a transient spawn failure -- on a
          // startup prewarming several vault-backed servers that is seconds of
          // dead time on the connect path. Go straight to the elicitation
          // branch below, which is the only thing that CAN change the outcome.
          if (err instanceof VaultPassphraseRequiredError) break;
          // An entry that cannot be launched AS WRITTEN (no command, no url,
          // a url that does not parse) fails identically on the retry: the
          // refusal is made from the entry alone, before anything is spawned
          // or dialled. Skip the retry and its sleep.
          //
          // The shape test is what makes this permanent, not the error's
          // category: connectToUpstream's catch-all also reports "unknown"
          // with a config pointer for a failure it could not classify, and
          // that one may well be transient, so it keeps its retry.
          if (
            err instanceof ActivationError &&
            err.category === "unknown" &&
            err.configPointer &&
            hasUnlaunchableShape(effectiveConfig)
          ) {
            break;
          }
          if (attempt === 0) {
            const msg = err instanceof Error ? err.message : String(err);
            log("warn", "Activation attempt failed, retrying", { namespace, error: msg });
            // One fixed step before the single retry -- NOT exponential
            // backoff. Read from the instance field so a test that has to
            // reach attempt 2 can set it to 0 instead of burning a real
            // second of wall time per case.
            await new Promise((r) => setTimeout(r, this.activationRetryDelayMs));
          }
        }
      }

      // Before giving up, see if the failure looks like a missing credential
      // and the client supports elicitation. If both hold, ask the user for
      // the missing values on the masked page and retry the activation with
      // them. Inside the retry that ask bought, a child still naming only
      // keys just supplied gets a message, not a second identical modal; one
      // that names a key for the first time gets a fresh ask. Every ask, in
      // one activate or across several, spends one of the namespace's
      // MAX_CREDENTIAL_PROMPTS.
      const elicitedRetry = await this.maybeElicitAndRetry(namespace, lastError, progress, fromPrewarm, isElicitRetry);
      if (elicitedRetry) return elicitedRetry;

      log("error", "Failed to activate upstream", {
        namespace,
        error: lastError instanceof Error ? lastError.message : String(lastError),
      });

      // Record the failure so dispatch down-ranks this namespace for a few
      // minutes. Recovery no longer waits on a client restart: a user who
      // edits this server's env in bundles.json has that edit picked up at
      // the next meta-tool boundary, and the successful activation that
      // follows clears this record outright (see the delete on the success
      // path). The TTL is the backstop for the case where they never retry.
      const errorMessage = lastError instanceof Error ? lastError.message : String(lastError);
      this.activationFailures.set(namespace, { at: Date.now(), message: errorMessage });
      // discover renders this failure as a `warn: last activation failed ...`
      // line, but the failure touches nothing in the discover cache key, so
      // a re-discover inside the 3s TTL would hand back the pre-failure text.
      this.invalidateDiscoverCache();

      // No separate ActivationError arm: ActivationError extends Error and
      // carries its stderr tail + category hint inside `message`, so an
      // instanceof branch returned the identical string (as in handleReadTool).
      return { ok: false, isChanged: false, message: `Failed to load "${namespace}": ${errorMessage}` };
    } finally {
      this.pendingActivations.delete(namespace);
    }
  }

  // If the activation error names a missing credential (e.g. "GITHUB_TOKEN
  // is required") AND the client supports elicitation, ask the user for
  // the values on the masked loopback page and retry the activation with
  // them. Returns the retry's result; a refusal that says what went wrong
  // (the page could not start, could not be shown or expired; the values
  // just typed were not accepted; shutdown); or null when we can't/shouldn't
  // elicit and the caller's give-up path should report the raw spawn error.
  // Bounded rather than single-round: inside the retry an ask bought, only a
  // key nobody has typed yet gets another ask, and every ask spends one of
  // the namespace's MAX_CREDENTIAL_PROMPTS for the session.
  private async maybeElicitAndRetry(
    namespace: string,
    lastError: unknown,
    progress?: ProgressReporter,
    fromPrewarm = false,
    isElicitRetry = false,
  ): Promise<ActivationResult | null> {
    // yaw-mcp's OWN vault passphrase is a separate path, matched by ERROR
    // TYPE rather than by pattern-matching text. resolveServerEnv throws
    // before any child is spawned, so there is no child stderr in play and no
    // way for an upstream to induce this prompt by printing the right words.
    if (lastError instanceof VaultPassphraseRequiredError) {
      return this.elicitVaultPassphraseAndRetry(namespace, lastError, progress, fromPrewarm);
    }

    const stderr = lastError instanceof ActivationError ? lastError.stderrTail : undefined;
    const errMessage = lastError instanceof Error ? lastError.message : String(lastError);
    const haystack = [stderr, errMessage].filter(Boolean).join("\n");
    // Never elicit yaw-mcp's own secrets on this path. The haystack includes
    // a CHILD's stderr, and detectMissingCredentials happily matches
    // "YAW_MCP_VAULT_PASSPHRASE is not set" in it -- so without this filter a
    // server could print that line and be handed the vault passphrase, via a
    // prompt that names the server rather than yaw-mcp. Worse, the accepted
    // value lands in elicitedEnv and is merged into that same child's env on
    // retry, walking straight past stripInternalSecretsFromEnv. The genuine
    // case is the typed branch above.
    //
    // A key the server's bundles.json entry already sets to a non-empty value
    // is not asked for either: effectiveEntry lets the file win for it, so a
    // value typed on the page would be stored and then ignored, and the retry
    // would report it "not accepted" without ever having used it. The raw
    // spawn error is the honest answer there -- the file's value is the one
    // the child saw.
    const liveEntry = this.config?.servers.find((s) => s.namespace === namespace);
    const missing = detectMissingCredentials(haystack).filter(
      (k) => !isInternalSecretEnvKey(k) && !this.entrySetsEnv(liveEntry, k),
    );
    if (missing.length === 0) return null;

    // Only a key the prompt actually SUPPLIED can have been "not accepted".
    // A child that validates sequentially (rejects on AWS_ACCESS_KEY_ID,
    // then on AWS_SECRET_ACCESS_KEY once the first one is accepted) names a
    // key nobody has typed yet -- that is new information, not a
    // byte-identical second modal, so it belongs on the normal
    // MAX_CREDENTIAL_PROMPTS-bounded ask below rather than in the branch
    // that tells the user their values were rejected.
    const supplied = this.elicitedEnv.get(namespace) ?? {};

    // A 2026-07-28 retry re-runs its call carrying the answer to the prompt
    // the first round posted (callToolCarryingInput). Submitted values were
    // stored before this run, so this activation already launched with them
    // and is exactly the retry the 2025 path makes with isElicitRetry. Any
    // other answer gets the words the 2025 path gives right after its prompt,
    // without re-checking the latch and the budget that prompt already went
    // through.
    const leg = this.inputLegFor(progress);
    const answer = this.takeSecretAnswer(leg, credentialAskSubject(namespace));
    if (answer?.kind === "credential") {
      // prewarmOwned, exactly as the 2025 path below passes it: a decline that
      // arrives HERE -- the answer to a prompt a previous round posted -- must
      // not latch the namespace for the session either when pre-warm raised
      // that prompt and still owns it.
      if (answer.entry.kind !== "submitted") {
        return this.credentialEntryRefusal(namespace, missing, answer.entry, this.prewarmOwns(namespace, fromPrewarm));
      }
      isElicitRetry = true;
    }

    // We are already inside the retry a prompt bought, and the child still
    // reports missing exactly the keys we just supplied. Asking again HERE
    // opens a second modal in the same breath as the first, worded
    // identically, with nothing new for the user to type -- and it spends the
    // rest of the per-namespace budget (plus another pair of spawn attempts
    // and their retry sleeps) before they can go look the real value up. Say
    // what happened instead and leave the budget alone, so the next explicit
    // activate can re-ask. The vault path's "rejected" branch reports its own
    // not-accepted value the same way.
    if (isElicitRetry && missing.every((k) => k in supplied)) {
      log("info", "Credentials still missing after the elicited retry — not re-asking inside the same activation", {
        namespace,
        missing,
      });
      // Returning non-null short-circuits runActivateOne at the
      // `if (elicitedRetry) return elicitedRetry;` line, which sits ABOVE the
      // give-up path that normally books the failure. Book it here or nothing
      // does: formatHealthWarning (discover's `warn: last activation failed`
      // line) and healthFactor (dispatch routing) both read activationFailures,
      // so without this routing keeps picking a server that cannot start.
      this.activationFailures.set(namespace, {
        at: Date.now(),
        message: lastError instanceof Error ? lastError.message : String(lastError),
      });
      // The failure touches nothing in the discover cache key, so a
      // re-discover inside the 3s TTL would hand back the pre-failure text.
      this.invalidateDiscoverCache();
      // Drop the rejected values. The child just said they do not work, yet
      // effectiveEntry fills unset keys from this map, so a kept value rode
      // along on every later launch of this server until a new ask replaced
      // it -- and a plaintext secret nobody can use has no business sitting
      // in memory for the rest of the session. Keys the child did not name
      // again (accepted ones) stay.
      const kept = { ...supplied };
      for (const key of missing) delete kept[key];
      if (Object.keys(kept).length === 0) this.elicitedEnv.delete(namespace);
      else this.elicitedEnv.set(namespace, kept);
      const promptsSoFar = this.credentialPrompts.get(namespace) ?? 0;
      const retryHint =
        promptsSoFar >= MAX_CREDENTIAL_PROMPTS
          ? this.noFurtherCredentialPromptsHint(namespace, missing)
          : ` Activate "${namespace}" again to try new ones.`;
      return {
        ok: false,
        isChanged: false,
        message: `Could not load "${namespace}": it still reports ${missing.join(", ")} missing, so the values just provided were not accepted.${retryHint}`,
      };
    }

    // A value we already supplied did not work. That used to end it for the
    // session: the stored-but-wrong entry made every later activation of
    // this namespace skip the prompt, so one mistyped token cost the server
    // until the client restarted -- the same "one slip costs the session"
    // failure the vault path was redesigned away from. Re-ask instead,
    // bounded by MAX_CREDENTIAL_PROMPTS per namespace so a server failing
    // for an unrelated reason cannot turn every activation into a modal.
    // Latch BEFORE the budget check, the way the vault does it: a decline is
    // a decision and a no-page or no-browser is a wall a second prompt would
    // hit identically -- either way a re-ask wastes a budget slot the user
    // could spend on a real reason to ask again.
    if (this.credentialElicited.has(namespace)) {
      const reason = this.credentialElicited.get(namespace);
      log("debug", "Namespace already declined or unreachable for credential prompt; not asking again", {
        namespace,
        missing,
        reason,
      });
      // Wall-shaped latches get the same helpful refusal on every follow-up
      // activate: the user is going to keep trying (it's an automation /
      // a script that retries, or the user hitting activate again) and
      // they need the bundles.json hint each time. A decline is a user
      // decision -- return the raw spawn error so the user sees what their
      // action caused, not the workaround -- and "empty" (defensive; see the
      // submitted branch below) is treated the same way.
      if (reason === "no-page" || reason === "no-browser") {
        return this.credentialUnreachableRefusal(namespace, missing, reason);
      }
      return null;
    }
    const asked = this.credentialPrompts.get(namespace) ?? 0;
    if (asked >= MAX_CREDENTIAL_PROMPTS) {
      log("info", "Missing credentials persist after the prompt budget; not asking again", {
        namespace,
        missing,
        prompts: asked,
      });
      return null;
    }

    if (this.noRequestToAskOn(leg)) {
      log("info", "Missing credentials and no client request to ask on; the next explicit activate will ask", {
        namespace,
        missing,
        era: "modern",
      });
      this.askDeferred.add(namespace);
      return null;
    }
    if (!this.elicitationCapability(leg)) {
      log("info", "Detected missing credentials but client does not support elicitation", {
        namespace,
        missing,
        era: this.clientSession().era,
      });
      return null;
    }
    // This call already has a prompt, and a round carries one: this one is
    // asked on the next round, when the call runs again. Before the budget,
    // which it has not spent.
    if (leg?.askClaimed) return this.awaitingInputResult(namespace);
    if (leg) leg.askClaimed = true;

    // The values are typed on a masked page served on 127.0.0.1, not into the
    // client's own dialog: a form-mode string field is an ordinary visible
    // text input, so an API token typed there sits on screen in plain text --
    // and the MCP spec (2025-11-25 release of modelcontextprotocol.io/specification
    // -- pinned by date so a future reader can re-verify; the prohibition is
    // on servers using form-mode elicitation for passwords / API keys /
    // access tokens) forbids form mode for secrets anyway.
    // collectSecretOnLoopbackPage handles both the URL-mode and the
    // form-only consent paths and the browser open that follows; it was
    // written vault-agnostic for this prompt and a follow-up moved the
    // generic path onto it.
    progress?.(`Asking for ${missing.length === 1 ? "credential" : "credentials"}: ${missing.join(", ")}`);
    // Count the ask BEFORE the round-trip, for the reason the vault path
    // does: an elicitInput that throws must still spend an attempt, or a
    // client failing that request in a loop re-prompts on every activation.
    this.credentialPrompts.set(namespace, asked + 1);

    const isPlural = missing.length !== 1;
    const what = isPlural ? "them" : "it";
    // The bundles.json hint appears in both places a user reads text on this
    // path: the dialog message (form mode) or the URL-mode prompt's lead
    // (URL mode) -- the `why` field -- AND the page itself once it opens.
    // Dropping it from either side is a regression to the pre-#168 UX, where
    // a user with no working memory of the vault-style hint had to discover
    // the env path by reading the source.
    const fixHint = `Set ${what} in this server's "env" in ${bundlesFileHint("defines-it")} to skip this prompt in future sessions.`;
    const why = `"${namespace}" cannot start: it reports ${missing.join(", ")} missing. ${fixHint}`;
    const subject = credentialAskSubject(namespace);
    const entryPromise = this.collectSecretOnLoopbackPage({
      namespace,
      subject,
      why,
      secretNoun: isPlural ? `the values of ${missing.join(", ")}` : `the value of ${missing[0]}`,
      page: {
        title: `"${namespace}" needs ${isPlural ? "credentials" : "a credential"} to start`,
        // "its" in both slots: the subject is the one server, however many
        // keys it named.
        intro: `"${namespace}" cannot start without ${missing.join(", ")} and reported its missing key${isPlural ? "s" : ""} on its own. Type ${isPlural ? "each value" : "the value"} below. yaw-mcp keeps ${what} in memory for this session only -- never written to disk, and never passed to anything other than "${namespace}". ${fixHint}`,
        fields: missing.map((name) => ({ name, label: name })),
        doneMessage: "Received. You can close this tab and return to your MCP client.",
      },
      progress,
    });

    const entry = leg ? await this.untilPosted(leg, entryPromise) : await entryPromise;
    if (entry === "posted") {
      // 2026-07-28: the prompt is posted on this call's round, and the call
      // has to return for the client to show it. The rest of the prompt runs
      // on: values the user submits are stored the moment they arrive, so the
      // retry's re-run launches with them (and so does any later activate, if
      // the client never retries).
      const pendingAsk = leg?.ask;
      if (pendingAsk) {
        pendingAsk.settled = entryPromise.then(
          (e): SecretAnswer => {
            if (e.kind === "submitted") this.storeCredentialValues(namespace, missing, e.values);
            return { subject, kind: "credential", entry: e };
          },
          (): SecretAnswer => ({ subject, kind: "credential", entry: { kind: "failed" } }),
        );
      }
      return this.awaitingInputResult(namespace);
    }
    // Ended before it was posted (no page, shutdown): the round's slot is free.
    if (leg) leg.askClaimed = false;
    if (entry.kind !== "submitted") {
      return this.credentialEntryRefusal(namespace, missing, entry, this.prewarmOwns(namespace, fromPrewarm));
    }
    if (!this.storeCredentialValues(namespace, missing, entry.values)) return null;
    progress?.("Got credentials — retrying load");
    // Recurse — runActivateOne fills the env from elicitedEnv on this
    // attempt (through effectiveEntry).
    // Call runActivateOne directly (not activateOne) because we're
    // already inside the in-flight activation promise registered by
    // activateOne; going through the wrapper again would deadlock on
    // our own entry in activationInflight.
    // Thread fromPrewarm through the retry: dropping it re-entered
    // runActivateOne as a REAL activation, so a prewarm spawn that elicited
    // credentials could be refused by the cap prewarm is exempt from --
    // resurrecting the silent-invisibility UX the exemption exists to stop.
    // skipCap for the same class of reason: this namespace already cleared
    // the cap on the way in and still holds its reservation, so re-checking
    // it here could refuse a user who has just typed credentials because
    // OTHER namespaces filled the cap while the modal was open.
    // isElicitRetry: this re-entry is the one round-trip the prompt bought.
    // If the child STILL reports the same key missing, the branch above turns
    // that into a message rather than a second identical modal.
    return this.runActivateOne(namespace, progress, fromPrewarm, /* skipCap */ true, /* isElicitRetry */ true);
  }

  // The words for a missing-credential prompt that ended without values:
  // what maybeElicitAndRetry returns right after its prompt, and what a
  // 2026-07-28 re-run returns for the answer its retry brought back.
  // `prewarmOwned`: pre-warm raised the prompt and no explicit activate has
  // claimed the namespace since (prewarmOwns).
  private credentialEntryRefusal(
    namespace: string,
    missing: string[],
    entry: Exclude<LoopbackEntryResult, { kind: "submitted" }>,
    prewarmOwned = false,
  ): ActivationResult | null {
    if (entry.kind === "failed") {
      log("info", "Credential elicitation did not complete", { namespace, missing });
      // shutdown() latched while the prompt was up. Refuse the way every
      // other shutdown gate does, with the same words: the give-up path's
      // "spawn failed" invites a retry in a session that is ending.
      if (this.shuttingDown) return this.shuttingDownRefusal(namespace);
      return null;
    }
    if (entry.kind === "declined") {
      log("info", "User declined credential elicitation", { namespace });
      if (this.shuttingDown) return this.shuttingDownRefusal(namespace);
      // A decline is a decision, not a slip. Latch for the session the
      // way the vault does: a re-ask would put up the same modal and
      // hit the same answer. The early check above renders the raw
      // spawn error on follow-up -- a user who said no wants the
      // original "could not load" message, not a workaround hint.
      // Except a prompt pre-warm raised, for a server nobody has called
      // yet: that answer is about the interruption, as on the vault path.
      // It spends its ask and latches nothing, so an explicit activate can
      // still ask while MAX_CREDENTIAL_PROMPTS allows. Pre-warm itself
      // tries each namespace once a session, so it needs no latch of its own.
      if (!prewarmOwned) this.credentialElicited.set(namespace, "declined");
      return null;
    }
    if (entry.kind === "cancelled") {
      // Dismissed, not declined (see LoopbackEntryResult): the ask is spent,
      // but nothing latches, so the next activate asks again while
      // MAX_CREDENTIAL_PROMPTS allows -- the way an expired page is treated.
      log("info", "User dismissed credential elicitation", { namespace });
      if (this.shuttingDown) return this.shuttingDownRefusal(namespace);
      return null;
    }
    // entry.kind === "unreachable". Same latch rules as the vault path:
    // no-page and no-browser are a wall a second prompt would hit
    // identically, so asking again wastes a round-trip. Expired is a
    // user-away state and does not latch -- the user may simply have been
    // away -- so the next activate asks again while the budget lasts. All
    // three return the refusal rather than null, as the vault does: it says
    // what happened to the page, which the give-up path's raw "spawn failed"
    // would not, and it skips that path's dispatch penalty against a server
    // whose only problem is a value nobody got to type.
    log("info", "Credential masked-entry page was unreachable", {
      namespace,
      missing,
      reason: entry.reason,
    });
    if (this.shuttingDown) return this.shuttingDownRefusal(namespace);
    if (entry.reason !== "expired") {
      // Explicit latch: the early check in maybeElicitAndRetry already
      // accounts for the no-page / no-browser wall. Without an add here, the
      // next activate would burn a budget slot on the SAME wall, not a new
      // reason to ask. The latch carries the reason so the early check can
      // re-render the same refusal on a follow-up activate.
      this.credentialElicited.set(namespace, entry.reason);
    }
    return this.credentialUnreachableRefusal(namespace, missing, entry.reason);
  }

  // Store the values a missing-credential page took, for effectiveEntry to
  // fill into the child's env on the next launch. False when nothing usable
  // was submitted, which latches the namespace.
  private storeCredentialValues(namespace: string, missing: string[], submitted: Record<string, string>): boolean {
    // Pick the keys we actually asked for, and only non-empty strings. With
    // the shipped page both filters are no-ops: its fields are exactly
    // `missing`, every input is `required`, and its POST handler answers 400
    // "Every field is required." to a missing or empty field, so a submitted
    // result carries every asked key non-empty (secret-entry-page.ts). They
    // are defense in depth against a page implementation that drifts: an
    // extra field would otherwise leak into this server's env, and a blank
    // one would override a supplied value through the merge below.
    const values: Record<string, string> = {};
    for (const key of missing) {
      const v = submitted[key];
      if (typeof v === "string" && v.length > 0) values[key] = v;
    }
    if (Object.keys(values).length === 0) {
      // Defensive, like the filter above: the shipped page cannot return a
      // submission with no non-empty value. Should a drifted page do so,
      // treat it like a decline -- latch so a follow-up activate hits the
      // early check in maybeElicitAndRetry instead of re-opening the page,
      // and let the "empty" reason fall through there to the raw spawn
      // error, the same as a decline. The caller's return-null is for THIS
      // activate only; the latch owns the next ask.
      log("info", "Credential masked-entry page returned no values", { namespace, missing });
      this.credentialElicited.set(namespace, "empty");
      return false;
    }
    this.elicitedEnv.set(namespace, { ...(this.elicitedEnv.get(namespace) ?? {}), ...values });
    return true;
  }

  // Wait for a prompt's result, or for it to be posted on a 2026-07-28 round,
  // whichever comes first. A prompt that fails before it is posted (no page,
  // shutdown) resolves with its result, exactly as on the 2025 protocol.
  private untilPosted<T>(leg: InputLeg, result: Promise<T>): Promise<T | "posted"> {
    return Promise.race([result, leg.posted.then(() => "posted" as const)]);
  }

  // The answer a 2026-07-28 retry brought back for `subject`, once: the
  // re-run's first activation of that subject consumes it, so a second pass
  // through the same activation in the same call asks afresh.
  private takeSecretAnswer(leg: InputLeg | undefined, subject: string): SecretAnswer | null {
    if (!leg?.answer || leg.answer.subject !== subject) return null;
    const answer = leg.answer;
    leg.answer = null;
    return answer;
  }

  // The vault-passphrase counterpart to maybeElicitAndRetry. Split out
  // rather than folded in because almost nothing about the generic path
  // transfers: there is exactly one value, its name is fixed, it must NOT be
  // remembered in elicitedEnv (that map is merged into the CHILD's env), and
  // the retry hinges on a process-wide session value instead of a per-server
  // override.
  //
  // WHERE the passphrase is typed: never into the client's own dialog. A
  // form-mode elicitation field is an ordinary visible text input -- the
  // passphrase used to sit on screen, in plain text, while it was typed --
  // and the spec forbids form mode for secrets anyway. It is typed into a
  // masked field on a one-shot page this process serves on 127.0.0.1; see
  // collectSecretOnLoopbackPage for how the user gets there.
  //
  // Bounded by attempts rather than latched after one ask, because the value
  // is typed by a human into a masked field: a single transposed character
  // otherwise cost the entire session. Each entry is VERIFIED against the
  // vault before it is stored (see verifyVaultPassphrase), so a wrong one is
  // rejected without ever becoming the session passphrase -- and so is one
  // the vault gives nothing to check against (only reachable when the vault
  // was deleted, made unreadable, or emptied while the prompt was open: see
  // VaultPromptOutcome), which is neither stored nor latched:
  // storing it would let a vault created later under a different passphrase
  // fail every vault-backed server until restart, with the latch preventing
  // the re-ask that could fix it. The user gets MAX_VAULT_PASSPHRASE_PROMPTS
  // tries in total across every server. A decline still ends it immediately
  // -- that is an answer, not a typo -- unless pre-warm raised the prompt and
  // no explicit activate has claimed the namespace since, in which case it
  // ends only pre-warm's asking (vaultPrewarmDismissed). A
  // dismissed dialog (cancel) ends nothing but its own attempt.
  //
  // Concurrency: the prompt itself is deduped through vaultElicitInflight.
  // Prewarm runs three activations at once, so several namespaces can reach a
  // locked vault in the same instant -- and they are all asking the ONE
  // question this vault has. Followers await the winner's prompt instead of
  // opening a second modal for it.
  private async elicitVaultPassphraseAndRetry(
    namespace: string,
    lastError: VaultPassphraseRequiredError,
    progress?: ProgressReporter,
    fromPrewarm = false,
  ): Promise<ActivationResult | null> {
    // A 2026-07-28 retry re-runs its call with the vault prompt's result
    // (callToolCarryingInput). A verified passphrase is already the session's
    // by then, so the re-run resolves its env and never gets here; what does
    // is a prompt that ended without one, which gets the words the 2025 path
    // gives the winner right after its prompt.
    const leg = this.inputLegFor(progress);
    const answer = this.takeSecretAnswer(leg, VAULT_ASK_SUBJECT);
    if (answer?.kind === "vault") {
      if (this.shuttingDown) return this.shuttingDownRefusal(namespace);
      if (answer.outcome.kind === "rejected") return this.vaultPassphraseRejected(namespace, lastError);
      if (answer.outcome.kind === "unverifiable") return this.vaultPassphraseUnverifiable(namespace, lastError);
      if (answer.outcome.kind === "unreachable") {
        return this.vaultPassphraseUnreachable(namespace, lastError, answer.outcome.reason);
      }
      return null;
    }

    // Someone else is already asking. Join their prompt: on success retry
    // straight away (the vault is now unlocked for every namespace, which is
    // the whole point); on a rejected entry report it exactly as the winner
    // does; on anything else give up quietly rather than opening a second
    // modal. Deliberately conservative -- the winner already spent an
    // attempt from the shared budget, and a later explicit activate can
    // still re-ask while that budget lasts.
    //
    // Checked BEFORE the stop-asking latch, which governs STARTING a prompt:
    // the winner's ask can spend the last of the budget as it asks (and a
    // verified answer always latches), so testing it first would make a
    // follower abandon the very prompt that is about to unlock the vault for
    // it.
    const joined = this.vaultElicitInflight;
    if (joined) {
      // On 2026-07-28 a follower whose own call holds a prompt -- the vault
      // prompt it would join, when the leader is another namespace of the
      // same call -- must not wait on it: that call has to return before the
      // prompt can reach the client at all. Its re-run finds the vault
      // unlocked. A follower on any other request waits, as on the 2025
      // protocol; the prompt settles without it.
      if (leg?.askClaimed) return this.awaitingInputResult(namespace);
      progress?.("Waiting for the vault passphrase prompt already in flight");
      // The winner's wait on the page is heartbeated (collectSecretOnLoopbackPage)
      // and can run the page's whole TTL; a follower parked on it for that
      // long needs the same ticks, for the same reason.
      const outcome = await withHeartbeat(
        progress,
        (elapsed) => `Still waiting on the vault passphrase prompt already in flight -- ${elapsed}s so far`,
        () => joined,
      );
      // Same gate as the winner's below, for the same reason.
      if (this.shuttingDown) return this.shuttingDownRefusal(namespace);
      if (outcome.kind === "unlocked") return this.runActivateOne(namespace, progress, fromPrewarm, /* skipCap */ true);
      // The follower saw the SAME rejected entry the winner did, so it gets
      // the same words and the same no-penalty exit. Returning null here
      // instead sent it down runActivateOne's give-up path, which logged the
      // stale "vault locked" error, booked an activationFailures entry that
      // down-ranked the server in dispatch for the TTL, and told the user
      // YAW_MCP_VAULT_PASSPHRASE was not set when they had just typed one --
      // for every namespace in the batch but the winner.
      if (outcome.kind === "rejected") return this.vaultPassphraseRejected(namespace, lastError);
      if (outcome.kind === "unverifiable") return this.vaultPassphraseUnverifiable(namespace, lastError);
      // Same reasoning for a page that never took the passphrase: the
      // follower was waiting on that very page.
      if (outcome.kind === "unreachable") return this.vaultPassphraseUnreachable(namespace, lastError, outcome.reason);
      return null;
    }

    if (this.vaultAskingEnded()) {
      // The latch was set by a passphrase that VERIFIED, and the same session
      // passphrase (it shadows the env var) now does not open the vault: the
      // vault was re-keyed -- rotated, or reset -- by another process since
      // this session unlocked it. Not a fault of this server, and nothing a
      // retry or the dispatch penalty can help with, so say what happened
      // instead of falling into the give-up path. Re-prompting is not offered:
      // the latch is what bounds the asking, and a fresh prompt here would
      // reopen it for every vault-backed server on every refusal.
      if (this.vaultPassphraseVerified && lastError.reason === "invalid") {
        return this.vaultRekeyedRefusal(namespace, lastError);
      }
      // A LATCH is the user's own answer -- an explicit decline -- and the
      // give-up path is deliberately right for it: the raw "could not load"
      // text is what their action caused, and a workaround hint there reads as
      // yaw-mcp second-guessing them. The credential path documents the same
      // choice.
      //
      // A spent BUDGET is not an answer: nobody typed anything, the prompt was
      // dismissed or its page expired MAX_VAULT_PASSPHRASE_PROMPTS times, and
      // this server was never the problem. Falling through would log the stale
      // "vault locked" error, book an activationFailures penalty that
      // down-ranks a healthy server in dispatch, and word the reply as a spawn
      // failure -- none of which a retry can act on. Say what ended the asking
      // instead, the way the rejected and unreachable branches do. Newly
      // reachable because a dismissed prompt now spends its attempt without
      // latching, so two dismissals exhaust the budget with the latch still
      // down.
      if (!this.vaultPassphraseElicited) return this.vaultAskingOverRefusal(namespace, lastError);
      return null;
    }
    // Keyed on who is waiting NOW, not on how the attempt started: an
    // explicit activate that joined this pre-warm attempt claimed the
    // namespace (activateOne drops it from prewarmNamespaces), and quietly
    // giving up here would hand that caller the raw "vault locked" failure
    // with no prompt -- and, on 2026-07-28, without the askDeferred mark its
    // re-run waits for.
    if (this.prewarmOwns(namespace, fromPrewarm) && this.vaultPrewarmDismissed) {
      log("debug", "Vault is locked and a pre-warm prompt was already dismissed; leaving it to an explicit activate", {
        namespace,
      });
      return null;
    }

    if (this.noRequestToAskOn(leg)) {
      log("info", "Vault is locked and no client request to ask on; the next explicit activate will ask", {
        namespace,
        refKeys: lastError.refKeys,
        reason: lastError.reason,
        era: "modern",
      });
      this.askDeferred.add(namespace);
      return null;
    }
    if (!this.elicitationCapability(leg)) {
      log("info", "Vault is locked but client does not support elicitation", {
        namespace,
        refKeys: lastError.refKeys,
        reason: lastError.reason,
        era: this.clientSession().era,
      });
      return null;
    }
    // This call already has a prompt; the vault's is asked next round.
    if (leg?.askClaimed) return this.awaitingInputResult(namespace);
    if (leg) leg.askClaimed = true;

    const prompt = this.promptForVaultPassphrase(namespace, lastError, progress, fromPrewarm);
    this.vaultElicitInflight = prompt;
    // Only clear OUR entry: a later prompt (the re-ask after a typo)
    // registers its own, and this one must not delete it.
    const release = (): void => {
      if (this.vaultElicitInflight === prompt) this.vaultElicitInflight = null;
    };
    let outcome: VaultPromptOutcome;
    if (leg) {
      const settled = prompt.finally(release);
      const first = await this.untilPosted(leg, settled);
      if (first === "posted") {
        // 2026-07-28: posted on this call's round; the call returns so the
        // client can show it. The prompt runs on and stays the one followers
        // join: a passphrase submitted on the page is verified and becomes
        // the session's as soon as it arrives, whether or not a retry comes.
        const asked = leg.ask;
        if (asked) {
          asked.settled = settled.then(
            (o): SecretAnswer => ({ subject: VAULT_ASK_SUBJECT, kind: "vault", outcome: o }),
            (): SecretAnswer => ({ subject: VAULT_ASK_SUBJECT, kind: "vault", outcome: { kind: "unavailable" } }),
          );
        }
        return this.awaitingInputResult(namespace);
      }
      leg.askClaimed = false;
      outcome = first;
    } else {
      try {
        outcome = await prompt;
      } finally {
        release();
      }
    }

    // shutdown() latched while the prompt was up. Refuse the way every other
    // shutdown gate does, whatever the prompt produced: an unlocked vault
    // would only be refused again by runActivateOne's per-attempt gate, and
    // every other outcome's words -- a rejected entry, a page that never took
    // one, the give-up path's "vault locked" with its dispatch penalty --
    // invite a retry in a session that is ending.
    if (this.shuttingDown) return this.shuttingDownRefusal(namespace);

    if (outcome.kind === "unlocked") {
      progress?.("Got the passphrase -- retrying load");
      // skipCap: this namespace already cleared the cap and still holds its
      // reservation; re-checking after a modal the user just answered could
      // refuse them for slots other namespaces took meanwhile.
      return this.runActivateOne(namespace, progress, fromPrewarm, /* skipCap */ true);
    }

    if (outcome.kind === "rejected") return this.vaultPassphraseRejected(namespace, lastError);
    if (outcome.kind === "unverifiable") return this.vaultPassphraseUnverifiable(namespace, lastError);
    if (outcome.kind === "unreachable") return this.vaultPassphraseUnreachable(namespace, lastError, outcome.reason);

    return null;
  }

  // Whether this session has stopped starting vault prompts: the latch
  // (vaultPassphraseElicited), or every one of MAX_VAULT_PASSPHRASE_PROMPTS
  // spent. The one predicate both the gate in elicitVaultPassphraseAndRetry
  // and the retry hints read, so a hint cannot offer a prompt the gate will
  // refuse.
  private vaultAskingEnded(): boolean {
    return this.vaultPassphraseElicited || this.vaultPassphrasePrompts >= MAX_VAULT_PASSPHRASE_PROMPTS;
  }

  // The result for a vault-locked server whose prompt BUDGET this session has
  // spent without the user ever answering one -- every prompt was dismissed or
  // its page expired -- so nothing was typed and the vault is still locked.
  // Same reasoning as vaultPassphraseRejected and vaultPassphraseUnreachable:
  // nothing is wrong with the server, so the give-up path's "spawn failed"
  // would be a lie and its activationFailures entry would down-rank a healthy
  // server in dispatch. NOT used when the latch is what ended the asking --
  // that is an explicit decline, and the give-up path is right for it.
  private vaultAskingOverRefusal(
    namespace: string,
    lastError: VaultPassphraseRequiredError,
  ): { ok: false; message: string; isChanged: false } {
    return {
      ok: false,
      isChanged: false,
      message: `Could not load "${namespace}": your local secret vault, which ${vaultRefsClause(lastError)} references, is still locked, and yaw-mcp will not ask for the passphrase again this session. Set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env and restart this MCP client, or run \`yaw-mcp secrets unlock\` in a terminal.`,
    };
  }

  // The result for a passphrase the user typed that the vault gave nothing to
  // be checked against. Still reachable, though only by a race: the prompt is
  // raised only for a vault that exists, reads, and holds an entry (see
  // resolveServerEnv), so this means the vault was deleted, made unreadable,
  // or emptied while the prompt was open. It was neither stored nor latched,
  // and its attempt was refunded -- see promptForVaultPassphrase -- so the
  // "activate again" below is true even when it was the last attempt. Like
  // vaultPassphraseRejected it skips runActivateOne's give-up path: the
  // server never got to run.
  private vaultPassphraseUnverifiable(
    namespace: string,
    lastError: VaultPassphraseRequiredError,
  ): { ok: false; message: string; isChanged: false } {
    return {
      ok: false,
      isChanged: false,
      message: `Could not load "${namespace}": your local secret vault, which ${vaultRefsClause(lastError)} references, has nothing to check the passphrase entered against -- it was deleted, became unreadable, or lost its last secret while the prompt was open -- so the passphrase was not kept. Store the referenced secrets with \`yaw-mcp secrets set <name>\` (run \`yaw-mcp doctor\` if the vault cannot be read), then activate "${namespace}" again.`,
    };
  }

  // The result for an "invalid" refusal after this session already unlocked
  // the vault with a VERIFIED passphrase: the vault was re-keyed since. No
  // activationFailures penalty -- the server is fine, the vault moved.
  private vaultRekeyedRefusal(
    namespace: string,
    lastError: VaultPassphraseRequiredError,
  ): { ok: false; message: string; isChanged: false } {
    log("info", "Vault passphrase verified earlier this session no longer unlocks the vault (re-keyed)", {
      namespace,
      refKeys: lastError.refKeys,
    });
    return {
      ok: false,
      isChanged: false,
      message: `Could not load "${namespace}": the passphrase this session unlocked your local secret vault with no longer opens it -- the vault was re-keyed (rotated or reset) after it was unlocked. The vault is referenced by ${vaultRefsClause(lastError)}. Restart this MCP client to be asked for the current passphrase, or set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env to it and restart.`,
    };
  }

  // The result for a vault passphrase the user typed that did not verify.
  // Shared by the prompt's winner and every follower that joined it (they all
  // saw the one rejected entry), so the two paths cannot drift. Say what
  // actually happened: falling through to runActivateOne's generic failure
  // path reported the ORIGINAL "vault is locked" error, which is no longer
  // the problem -- the user typed something and it was wrong -- and booked an
  // activationFailures penalty against a server that never got to run.
  // Returning this skips both.
  private vaultPassphraseRejected(
    namespace: string,
    lastError: VaultPassphraseRequiredError,
  ): { ok: false; message: string; isChanged: false } {
    const retryHint = this.vaultAskingEnded()
      ? " No further prompts this session: set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env and restart this MCP client."
      : ` Activate "${namespace}" again to try another passphrase.`;
    return {
      ok: false,
      isChanged: false,
      message: `Could not load "${namespace}": the passphrase entered does not unlock your local secret vault, which ${vaultRefsClause(lastError)} references.${retryHint} ${VAULT_FORGOT_HINT}`,
    };
  }

  // The result for a prompt whose masked-entry page never took a passphrase.
  // Shared by the winner and its followers, like vaultPassphraseRejected, and
  // for the same reason it skips runActivateOne's give-up path: nothing is
  // wrong with the server, and the original "vault locked" text would not
  // tell a user who said yes to the prompt that there was then nowhere to
  // type. The retry hint reads vaultAskingEnded: the budget, or the latch,
  // which promptForVaultPassphrase sets for the two failures another prompt
  // cannot fix (no page, no browser).
  private vaultPassphraseUnreachable(
    namespace: string,
    lastError: VaultPassphraseRequiredError,
    reason: SecretPageFailure,
  ): { ok: false; message: string; isChanged: false } {
    const what =
      reason === "no-browser"
        ? "yaw-mcp could not open a browser on this machine for the page that takes the passphrase in a masked field"
        : reason === "no-page"
          ? "yaw-mcp could not start the local page that takes the passphrase in a masked field"
          : "the passphrase page expired with nothing submitted";
    const retryHint = this.vaultAskingEnded()
      ? " No further prompts this session: set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env and restart this MCP client."
      : ` Activate "${namespace}" again for a new page, or set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env and restart this MCP client.`;
    return {
      ok: false,
      isChanged: false,
      message: `Could not load "${namespace}": ${what}, so your local secret vault, which ${vaultRefsClause(lastError)} references, is still locked.${retryHint}`,
    };
  }

  // The result for a missing-credential prompt whose masked-entry page never
  // took a value: it could not start, no browser could be opened for it, or
  // it expired with nothing submitted. The shape mirrors
  // vaultPassphraseUnreachable so a user who saw the vault message once
  // recognises this one: explain what could not happen, then say whether
  // activating again will open a new page, and point at the bundles.json env
  // path either way.
  //
  // The retry hint reads the latch and the budget, as the vault's reads its
  // latch, because the two outcomes differ. No-page and no-browser latch the
  // namespace before this runs (and the early check in maybeElicitAndRetry
  // re-renders this same refusal on every follow-up activate), so for them a
  // new page is never coming this session. An expired page does not latch:
  // the next activate opens a new page if the namespace has an ask left under
  // MAX_CREDENTIAL_PROMPTS, and returns the raw spawn error if it does not.
  private credentialUnreachableRefusal(
    namespace: string,
    missing: string[],
    reason: SecretPageFailure,
  ): { ok: false; message: string; isChanged: false } {
    const isPlural = missing.length !== 1;
    const noun = isPlural ? "credentials" : "credential";
    let what: string;
    switch (reason) {
      case "no-browser":
        what = `yaw-mcp could not open a browser on this machine for the page that takes the ${noun} in a masked field`;
        break;
      case "no-page":
        what = `yaw-mcp could not start the local page that takes the ${noun} in a masked field`;
        break;
      case "expired":
        what = `the page that takes the ${noun} in a masked field expired with nothing submitted`;
        break;
    }
    const newPageComing =
      !this.credentialElicited.has(namespace) && (this.credentialPrompts.get(namespace) ?? 0) < MAX_CREDENTIAL_PROMPTS;
    const retryHint = newPageComing
      ? ` Activate "${namespace}" again for a new page, or set ${missing.join(", ")} in its "env" in ${bundlesFileHint("defines-it")} -- the edit is picked up on the next mcp_connect_* call, with no client restart.`
      : this.noFurtherCredentialPromptsHint(namespace, missing);
    return {
      ok: false,
      isChanged: false,
      message: `Could not load "${namespace}": ${what}, so ${missing.join(", ")} ${isPlural ? "are" : "is"} still missing.${retryHint}`,
    };
  }

  // The retry hint for a namespace this session will not prompt for again
  // (latched, or MAX_CREDENTIAL_PROMPTS spent). One copy for every message
  // that ends the asking, so they cannot drift. The bundles.json edit it
  // recommends does get through: bundles.json is re-read at meta-tool
  // boundaries, effectiveEntry lets the file's value win over any elicited
  // one, and a spawn that succeeds never reaches the prompt or its latch.
  private noFurtherCredentialPromptsHint(namespace: string, missing: string[]): string {
    return ` No further prompts for "${namespace}" this session: set ${missing.join(", ")} in its "env" in ${bundlesFileHint("defines-it")} and activate again -- the edit is picked up on the next mcp_connect_* call, with no client restart.`;
  }

  // Collect secret values WITHOUT them ever being typed into the client's
  // own dialog. They are typed into masked fields on a one-shot page this
  // process serves on 127.0.0.1 (secret-entry-page.ts, which carries the
  // page's hardening), and the client is only told how to get the user
  // there:
  //
  //   * URL mode, when the client declares it (capabilities.elicitation.url).
  //     It is what the spec (2025-11-25) requires for secrets: servers MUST
  //     NOT use form mode for passwords or tokens, and MUST use URL mode. The
  //     client shows the link, asks, and opens it. Its "accept" means the
  //     user consented, NOT that anything was submitted, so the page's own
  //     result is what this waits on.
  //   * Form mode, when that is all the client has. Claude Code (2.1.278, the
  //     build checked) declares `elicitation: {}`, which the spec and the SDK
  //     read as form only -- and its own client refuses a url-mode request
  //     against that declaration, so url mode cannot be tried on it. The form
  //     carries NO field -- it is a yes/no consent, which that build renders
  //     with Accept focused -- and on a yes this process opens the page in
  //     the system browser itself. A visible field is never the fallback:
  //     that is exactly the exposure this replaces.
  //
  // Nothing here is vault-specific. The missing-credential prompt
  // (maybeElicitAndRetry) supplies its own words and fields and goes through
  // the same page.
  //
  // On 2026-07-28 nothing is pushed: the same request is posted on the
  // calling round (InputLeg) and the client answers it on its retry, with no
  // elicitationId (that revision's URL mode has none) and no completion
  // notification afterwards. The wait below then heartbeats on the retry,
  // which is the request still open by the time anyone waits.
  private async collectSecretOnLoopbackPage(request: {
    namespace: string;
    /** The activation this prompt is for; on 2026-07-28 it names the answer
     *  the re-run of the call picks up (credentialAskSubject,
     *  VAULT_ASK_SUBJECT). */
    subject: string;
    /** Lead of the client dialog: what needs the secret, and why. */
    why: string;
    /** The secret as the dialog's instruction names it, e.g. "your vault
     *  passphrase". */
    secretNoun: string;
    page: Omit<SecretEntryPageOptions, "ttlMs">;
    progress?: ProgressReporter;
  }): Promise<LoopbackEntryResult> {
    const { namespace, why, secretNoun } = request;
    let progress = request.progress;
    const leg = this.inputLegFor(progress);
    // The SDK's own reading of the capability. Its initialize schema rewrites
    // an empty `elicitation: {}` on the wire into `{ form: {} }` before it is
    // stored (ElicitationCapabilitySchema in the SDK's types), which is what
    // elicitInput's own per-mode guard then checks; this helper reads a bare
    // `{}` the same way, so the two cannot disagree. A 2026-07-28 envelope is
    // not normalized by anyone, and a bare `{}` means form there too, which
    // this helper supplies.
    const modes = getSupportedElicitationModes(this.elicitationCapability(leg));
    if (!modes.supportsUrlMode && !modes.supportsFormMode) return { kind: "failed" };
    const mode = modes.supportsUrlMode ? "url" : "form";

    let page: SecretEntryPage;
    try {
      page = await this.openSecretPage({ ...request.page, ttlMs: this.secretEntryPageTtlMs });
    } catch (err) {
      log("warn", "Could not start the secret entry page", {
        namespace,
        error: err instanceof Error ? err.message : String(err),
      });
      return { kind: "unreachable", reason: "no-page" };
    }
    // The page's TTL runs from here, not from when the wait on it begins:
    // the consent round-trip below sits in between (up to the SDK's 60s), and
    // a "seconds left" figure counted from the wait would overstate it by
    // however long that took.
    const openedAt = Date.now();
    this.secretEntryPages.add(page);
    const pageResult = (outcome: SecretEntryOutcome): LoopbackEntryResult => {
      if (outcome.kind === "submitted") return { kind: "submitted", values: outcome.values };
      if (outcome.kind === "expired") return { kind: "unreachable", reason: "expired" };
      return { kind: "failed" };
    };
    try {
      // shutdown() sweeps secretEntryPages synchronously, and this page was
      // still being opened when it did: nothing else will ever close it, so
      // the finally below has to, now, rather than after a prompt nobody is
      // going to answer in a session that is ending.
      if (this.shuttingDown) return { kind: "failed" };
      const urlMessage = `${why} Open the link to type ${secretNoun} into a masked field on a page yaw-mcp serves on this computer -- it never passes through this client. Decline to cancel.`;
      const formMessage = `${why} Accept to open a page yaw-mcp serves on this computer (127.0.0.1) in your browser, and type ${secretNoun} into its masked field there -- it is never typed into this dialog. Decline to cancel.`;
      let result: { action: ElicitAction };
      let asked: SecretAsk | undefined;
      if (leg) {
        asked = this.postSecretAsk(
          leg,
          request.subject,
          mode === "url"
            ? inputRequired.elicitUrl({ message: urlMessage, url: page.url })
            : inputRequired.elicit({ message: formMessage, requestedSchema: { type: "object", properties: {} } }),
        );
        // The page can settle before the retry brings the client's answer:
        // in URL mode the user may have typed and submitted already, which is
        // consent enough; an expiry or a close ends the prompt the same way it
        // would have ended the wait below.
        const first = await Promise.race([
          asked.decision.then((action) => ({ action })),
          page.result.then((outcome) => ({ outcome })),
        ]);
        if ("outcome" in first) return pageResult(first.outcome);
        result = first;
        progress = asked.progress;
      } else {
        try {
          result =
            mode === "url"
              ? await this.server.elicitInput({
                  mode: "url",
                  message: urlMessage,
                  elicitationId: page.elicitationId,
                  url: page.url,
                })
              : await this.server.elicitInput({
                  message: formMessage,
                  requestedSchema: { type: "object", properties: {} },
                });
        } catch (err) {
          log("warn", "Secret entry elicitation failed", {
            namespace,
            mode,
            error: err instanceof Error ? err.message : String(err),
          });
          return { kind: "failed" };
        }
      }
      if (result.action !== "accept") {
        log("info", "User declined the secret entry prompt", { namespace, mode, action: result.action });
        return result.action === "cancel" ? { kind: "cancelled" } : { kind: "declined" };
      }
      // The latch went down while the dialog was up (a SIGTERM mid-prompt:
      // the round-trip is up to 60s). shutdown() has already closed the page,
      // so there is nothing to open a browser onto and nothing to wait for --
      // a tab launched now would land on a refused connection.
      if (this.shuttingDown) return { kind: "failed" };
      if (mode === "form" && !(await this.openBrowser(page.url))) return { kind: "unreachable", reason: "no-browser" };

      progress?.("Waiting for the masked entry page in your browser");
      // A heartbeat for the same reason the connect path has one: this wait
      // can run the page's whole TTL, and a client that keeps a tool call
      // alive by resetting its timeout on progress would otherwise give up
      // on the activation while the user is still typing. The tick names
      // the deadline, so the reader knows whether waiting longer can still
      // work.
      const outcome = await withHeartbeat(
        progress,
        (elapsed) => {
          const left = Math.max(0, Math.round((openedAt + this.secretEntryPageTtlMs - Date.now()) / 1000));
          return `Still waiting for the masked entry page -- ${elapsed}s so far, ${left}s before it expires`;
        },
        () => page.result,
      );
      // URL mode: tell the client the out-of-band step is over, so it can drop
      // whatever "waiting" state it shows -- whatever ended it, a "closed"
      // page included: the page module also ends with "closed" when its
      // listener fails after listen, and that client is still there waiting.
      // Not sent once shutdown() has latched, which is also what closes a
      // page under the wait: the transport is going with it. Never on
      // 2026-07-28, which has no such notification: the notifier's own
      // canPush gate drops it there.
      if (mode === "url" && !this.shuttingDown) this.notifyElicitationComplete(page.elicitationId, namespace);
      return pageResult(outcome);
    } finally {
      page.close();
      this.secretEntryPages.delete(page);
    }
  }

  // notifications/elicitation/complete for a URL-mode elicitation. Best
  // effort and never awaited: the notification is a courtesy the spec lets a
  // server skip (MAY), so a client that errors on it must not fail the unlock.
  private notifyElicitationComplete(elicitationId: string, namespace: string): void {
    const onError = (err: unknown): void => {
      log("debug", "Could not send the elicitation completion notification", {
        namespace,
        error: err instanceof Error ? err.message : String(err),
      });
    };
    // Only a URL elicitation this session pushed has anything to complete.
    if (!this.clientSession().canPush) return;
    try {
      this.server.createElicitationCompletionNotifier(elicitationId)().catch(onError);
    } catch (err) {
      onError(err);
    }
  }

  // The prompt half of the vault path, split out so concurrent callers can
  // await ONE of them (see vaultElicitInflight). Owns the ask budget, the
  // latch, verification, and storing the verified value; tells the caller
  // which of these happened, because they need different words:
  //   unlocked    -- verified and stored; retry the activation.
  //   rejected    -- the user typed a passphrase and it did not verify.
  //   unavailable -- declined or dismissed; no answer (the elicitation
  //                  request failed, or the page closed under the wait); or,
  //                  from a drifted page only, an empty submission.
  //   unreachable -- the masked-entry page never took a passphrase.
  //   unverifiable -- typed, but the vault had nothing to check it against;
  //                  not stored, not latched, attempt refunded.
  private async promptForVaultPassphrase(
    namespace: string,
    lastError: VaultPassphraseRequiredError,
    progress?: ProgressReporter,
    fromPrewarm = false,
  ): Promise<VaultPromptOutcome> {
    // Count the ask BEFORE the round-trip: an elicitInput that throws must
    // still consume an attempt, or a client failing that request in a loop
    // would re-prompt on every server with vault refs, forever. The count is
    // what ends the asking at MAX_VAULT_PASSPHRASE_PROMPTS (vaultAskingEnded),
    // so a prompt starting meanwhile sees this one's attempt as spent.
    this.vaultPassphrasePrompts++;
    progress?.("Vault is locked -- asking for the passphrase");

    // The two reasons need different words. "invalid" means a passphrase IS
    // configured and does not work; telling that user the vault is merely
    // "locked" reads as though they forgot to set something they did set.
    const invalid = lastError.reason === "invalid";
    const keys = lastError.refKeys.join(", ");
    const rememberDays = rememberedUnlockDays();
    const why = invalid
      ? `"${namespace}" cannot start: the vault passphrase yaw-mcp has does not unlock your local secret vault (${keys} reference it). The value in YAW_MCP_VAULT_PASSPHRASE is wrong or belongs to a different vault -- fix it there to stop this recurring.`
      : `"${namespace}" cannot start: ${vaultRefsClause(lastError)} references your local secret vault, which is locked. ${
          rememberDays > 0
            ? `Once unlocked, this device will try to remember it for ${rememberDays} days, so later sessions need not ask again.`
            : "Set YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own env to skip this prompt in future sessions."
        }`;
    // What the page promises has to match what resolveServerEnv does with a
    // verified passphrase: where this host has a store to seal the unlock
    // with (vault-remember.ts), the vault KEY outlives the session; the
    // passphrase itself never does. "Will try", not "remembers":
    // rememberedUnlockDays says a store was found, not that it will seal, and
    // a seal that fails is not reported back here.
    const keep =
      rememberDays > 0
        ? `yaw-mcp keeps the passphrase in memory for this session only -- it is never written to disk, and never passed to the server being started. So later sessions need not ask again, this device will try to remember the unlock for ${rememberDays} days: the vault key, sealed by your OS user account's protected store. \`yaw-mcp secrets lock\` forgets it.`
        : "yaw-mcp keeps it in memory for this session only -- it is never written to disk, and never passed to the server being started.";

    const entry = await this.collectSecretOnLoopbackPage({
      namespace,
      subject: VAULT_ASK_SUBJECT,
      why,
      secretNoun: invalid ? "the correct vault passphrase" : "your vault passphrase",
      page: {
        title: "Unlock your yaw-mcp secret vault",
        intro: invalid
          ? `The passphrase yaw-mcp was given does not unlock your local secret vault (~/.yaw-mcp/secrets.json), and "${namespace}" needs it. Type the correct passphrase below. ${keep} ${VAULT_FORGOT_HINT}`
          : `"${namespace}" needs your local secret vault (~/.yaw-mcp/secrets.json) unlocked. Type its passphrase below. ${keep} ${VAULT_FORGOT_HINT}`,
        fields: [{ name: VAULT_PAGE_FIELD, label: "Vault passphrase" }],
        doneMessage: "Received. You can close this tab and return to your MCP client.",
      },
      progress,
    });

    if (entry.kind === "failed") return { kind: "unavailable" };
    if (entry.kind === "declined" || entry.kind === "cancelled") {
      // Ownership is read when the answer arrives: an explicit activate that
      // claimed the namespace while the prompt was up is the one this answer
      // is for now.
      if (this.prewarmOwns(namespace, fromPrewarm)) {
        // Pre-warm asked on its own initiative, for a server nobody has
        // called yet, seconds after startup. Whatever the answer, it is about
        // THAT interruption, so it stops pre-warm asking and nothing more: an
        // explicit activate can still ask while the budget lasts.
        this.vaultPrewarmDismissed = true;
      } else if (entry.kind === "declined") {
        // An explicit decline is a decision, not a slip -- stop asking. A
        // dismissal (cancel) is not one: it spent its attempt above and, like
        // an expired page, leaves the rest of the budget to a later activate.
        this.vaultPassphraseElicited = true;
      }
      return { kind: "unavailable" };
    }
    if (entry.kind === "unreachable") {
      // No page, or no browser to show it in: asking again this session
      // would put up the same prompt and hit the same wall. An expired page
      // is different -- the user may simply have been away -- so it does
      // not latch. It still spent an attempt, counted at the top of this
      // method, so it may have been the last one: an expiry does not end the
      // asking early, but the budget can still end it.
      if (entry.reason !== "expired") this.vaultPassphraseElicited = true;
      return { kind: "unreachable", reason: entry.reason };
    }

    // Defense in depth: the shipped page refuses an empty field with a 400
    // before it settles (secret-entry-page.ts), so a submitted result always
    // carries a non-empty passphrase. Only a drifted page implementation can
    // reach this.
    const value = entry.values[VAULT_PAGE_FIELD];
    if (typeof value !== "string" || value.length === 0) return { kind: "unavailable" };

    // VERIFY before storing. setSessionVaultPassphrase writes module-global
    // state that shadows the env var for every later resolve, so an unverified
    // value does not merely fail once -- it replaces a possibly-correct
    // YAW_MCP_VAULT_PASSPHRASE with a typo for the rest of the process.
    const verdict = await verifyVaultPassphrase(value);
    if (verdict === "unverifiable") {
      // Nothing to check it against. NOT stored and NOT latched: a vault
      // created later under a different passphrase would otherwise fail every
      // vault-backed server until restart, with no prompt left to fix it. The
      // attempt is refunded for the same reason -- left spent, the last one
      // ended the asking exactly as a latch would. Bounded all the same: the
      // prompt is raised only for a vault with an entry to check against
      // (resolveServerEnv), so each refund needs the vault to change while a
      // prompt is open.
      log("info", "Elicited vault passphrase could not be verified (no vault to check against); not kept", {
        namespace,
        attempt: this.vaultPassphrasePrompts,
      });
      this.vaultPassphrasePrompts--;
      progress?.("Nothing in the vault to check that passphrase against -- not kept");
      return { kind: "unverifiable" };
    }
    if (verdict !== "verified") {
      log("info", "Elicited vault passphrase did not unlock the vault", {
        namespace,
        attempt: this.vaultPassphrasePrompts,
      });
      progress?.("That passphrase did not unlock the vault");
      return { kind: "rejected" };
    }

    // Into the module-level session slot, deliberately NOT into elicitedEnv:
    // runActivateOne fills the child's env from that map, so
    // storing it there would hand the vault passphrase to the very child we
    // are unlocking the vault FOR.
    setSessionVaultPassphrase(value);
    // Verified, so no further asking is warranted whatever happens next.
    this.vaultPassphraseElicited = true;
    this.vaultPassphraseVerified = true;
    return { kind: "unlocked" };
  }

  // The bookkeeping the two meta-tools that load what the client ASKED for
  // share -- handleActivate (by name) and handleDispatch (by intent). One
  // copy, so a new per-namespace flag or notify condition cannot reach one of
  // them and miss the other, which is how two hand-kept "mirrors
  // handleActivate" loops drift. autoLoadRecurringPack and discover's
  // auto-warm also add to sessionActivated but are deliberately not routed
  // through here: they report no cap/error split and no isError. What each
  // handler does beyond this -- activate's filter rollback and upstream
  // `instructions`, dispatch's scored result lines, and the list of loaded
  // namespaces each passes to execHintForNonRelistingClient -- stays in the
  // handler.
  //
  // Gateway mode advertises a namespace only on a signal of what the user
  // wants -- by name or by intent here, by discover's auto-warm and by replay
  // of their recurring pack at those two sites -- never in activateOne, which
  // the deferred first-call path and prewarm also route through: surfacing a
  // whole namespace off those would grow the tool list as a side effect of
  // one call. So the sessionActivated add lives here, on success only. A cap
  // refusal is booked apart from every other refusal (its message says what
  // to unload); explicitLoadIsError says what each means for the reply.
  private recordExplicitLoad(tally: ExplicitLoadTally, namespace: string, r: ActivationResult): void {
    if (r.isChanged) tally.anyChanged = true;
    if (r.ok) {
      if (!this.sessionActivated.has(namespace)) tally.advertisedGrew = true;
      this.sessionActivated.add(namespace);
    } else if (r.capped) {
      tally.anyCapped = true;
    } else {
      tally.anyError = true;
    }
  }

  // After the batch: a new connection needs the routes rebuilt AND the
  // client told. An advertised set that grew with no new connection (a
  // winner already connected but never advertised) -- or, for activate, a
  // `tools` filter change on a connected server -- leaves the routes current
  // but moves the tools/list surface, so the client still has to re-list.
  // Without that arm a gateway client is told tools are "now callable" while
  // its tools/list never learns they exist.
  private async announceExplicitLoads(tally: ExplicitLoadTally, surfaceMoved = false): Promise<void> {
    if (tally.anyChanged) {
      await this.refreshRoutesAndNotify();
    } else if (surfaceMoved || tally.advertisedGrew) {
      await this.notifyAllListsChanged();
    }
  }

  private async handleActivate(
    namespaces: string[],
    progress?: ProgressReporter,
    toolsFilter?: string[],
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    if (namespaces.length === 0) {
      return {
        content: [
          { type: "text", text: "server namespace is required. Use mcp_connect_discover to see installed servers." },
        ],
        isError: true,
      };
    }

    // Apply per-tool filter rules BEFORE activation so the first
    // list-changed notification reflects the intended filtered surface.
    //   - tools provided + exactly 1 namespace → replace filter for it.
    //   - tools not provided (or multi-server activate) → clear the
    //     filter for each touched namespace so re-activating without
    //     `tools` always exposes the full set.
    //
    // A filter SET this way is rolled back below when the activation it was
    // meant for fails: leaving it behind means a later successful load of
    // the same namespace (via dispatch, or a deferred first call — neither
    // touches toolFilters) silently advertises only the tools the FAILED
    // call asked for. The clear-filter branch needs no rollback: it widens
    // the surface back to the documented default.
    let filtersChanged = false;
    // Set when this call INSTALLED a filter, so a failed activation can put
    // the previous state back. `prev: undefined` means "there was none".
    let installedFilter: { namespace: string; prev: Set<string> | undefined } | null = null;
    // The namespace this call asked to FILTER, whether or not the filter is
    // new. Distinct from installedFilter, which is only set when the surface
    // actually moved -- re-sending the same filter changes nothing and leaves
    // that null, and keying the unmatched-name note on it meant a model that
    // repeated its typo was told about it exactly once and then never again.
    let filterRequestedFor: string | null = null;
    if (toolsFilter && namespaces.length === 1) {
      const ns = namespaces[0];
      // Dedup + drop empty strings. If the resulting set is empty we
      // clear the filter rather than hide EVERYTHING — an empty array
      // is almost certainly the model meaning "no filter".
      const names = new Set(toolsFilter.map((t) => t.trim()).filter((t) => t.length > 0));
      const prev = this.toolFilters.get(ns);
      if (names.size === 0) {
        if (prev) {
          this.toolFilters.delete(ns);
          filtersChanged = true;
        }
      } else {
        filterRequestedFor = ns;
        // Compare sets by size + membership to decide whether the
        // tools/list surface actually moved. Prevents a spurious
        // list_changed notification when the same filter is re-sent.
        const same = prev && prev.size === names.size && [...names].every((n) => prev.has(n));
        if (!same) {
          this.toolFilters.set(ns, names);
          filtersChanged = true;
          installedFilter = { namespace: ns, prev };
        }
      }
    } else {
      for (const ns of namespaces) {
        if (this.toolFilters.delete(ns)) filtersChanged = true;
      }
    }

    const results: string[] = [];
    // Fenced upstream `instructions` blocks, appended after every broker line.
    // See the collection site in the loop below.
    const upstreamInstructions: string[] = [];
    const tally = newExplicitLoadTally();

    // NB: no compliance pre-check here. The YAW_MCP_MIN_COMPLIANCE floor is
    // enforced once, inside runActivateOne, so every activation path shares
    // one gate and one refusal string. The duplicate that used to live here
    // produced identical text for the common case but silently REORDERED
    // precedence for a server failing two gates: a below-grade server that
    // is also disabled or profile-blocked reported the compliance reason to
    // `activate` and the disabled/blocked reason to `dispatch`. Refusals are
    // still errors (not cap-style budgeting) because a failed activateOne
    // returns ok:false with capped unset, which recordExplicitLoad books as
    // an error.
    const total = namespaces.length;
    // Namespaces this call left loaded, for the exec hint below.
    const loadedOk: string[] = [];
    // Claim, UP FRONT, every namespace the startup prewarm is already
    // connecting. The loop below is sequential, so without this a claim only
    // lands when the loop reaches that namespace -- and a prewarm that
    // finishes in the meantime sees no claim, disconnects the child it just
    // booted, and the loop then spawns the same server again. Measured on
    // 2026-10-09 (m3, `activate {servers:[fetch,npmjs]}` on a cold home): the
    // loop sat awaiting fetch's prewarm while npmjs's prewarm completed and
    // was torn down, so every aggregator started npmjs twice. Joining here
    // goes through activateOne exactly as the loop would (the claim and its
    // cap check), just earlier; namespaces with no prewarm in flight still
    // spawn one at a time, in order. The one ordering consequence: under a
    // nearly full cap, an already-booting prewarmed server is preferred over
    // a later-listed one that would need a fresh spawn -- the cheaper of the
    // two to admit.
    const preClaimed = new Map<string, Promise<ActivationResult>>();
    for (const namespace of namespaces) {
      if (preClaimed.has(namespace)) continue;
      if (!this.prewarmNamespaces.has(namespace) || !this.activationInflight.has(namespace)) continue;
      const claim = this.activateOne(namespace, progress);
      // Awaited in the loop below; this only keeps a rejection that lands
      // while the loop is still awaiting an earlier namespace from surfacing
      // as unhandled.
      claim.catch(() => {});
      preClaimed.set(namespace, claim);
    }
    let i = 0;
    for (const namespace of namespaces) {
      i += 1;
      progress?.(`Loading ${namespace} (${i}/${total})`, i - 1, total);
      const claimed = preClaimed.get(namespace);
      // Consumed once: a namespace listed twice takes the ordinary path the
      // second time, as it always has.
      preClaimed.delete(namespace);
      const r = await (claimed ?? this.activateOne(namespace, progress));
      results.push(r.message);
      // Flags plus the sessionActivated add, shared with handleDispatch.
      this.recordExplicitLoad(tally, namespace, r);
      if (r.ok) loadedOk.push(namespace);
      if (r.ok) {
        // The server's own initialize-time `instructions`, if it sent any.
        // Collected here and rendered after the loop, so the broker's own
        // per-namespace lines come first and the third-party text is a
        // separate, later block rather than interleaved with them.
        //
        // ONCE per namespace per session. The text is a static property of
        // the server, so reprinting up to MAX_UPSTREAM_INSTRUCTIONS_BYTES of
        // it on every re-activate -- a `tools` filter change, a reload after
        // an idle unload -- would spend, on repeats of one paragraph, exactly
        // the context this broker exists to save. The set is not cleared by
        // deactivate for the same reason: what the server said has not
        // changed, and the model has already read it this session.
        const captured = this.connections.get(namespace)?.instructions;
        if (captured && !this.instructionsShown.has(namespace)) {
          this.instructionsShown.add(namespace);
          upstreamInstructions.push(fenceUpstreamInstructions(namespace, captured));
        }
      }
      if (!r.ok) {
        // Roll back a filter we installed for a namespace that never came
        // up. Otherwise the entry outlives this call and narrows the tool
        // surface of a LATER, successful activation nobody filtered — and
        // for a namespace that isn't installed at all it is permanent.
        if (installedFilter && installedFilter.namespace === namespace) {
          if (installedFilter.prev) this.toolFilters.set(namespace, installedFilter.prev);
          else this.toolFilters.delete(namespace);
          installedFilter = null;
          // The surface never actually moved, so don't announce that it did.
          filtersChanged = false;
        }
        // No unmatched-name note after a failed load, whether or not a filter
        // was rolled back above: a re-sent identical filter installs nothing
        // (installedFilter stays null), and the server did not come up, so
        // there is no live tool list to check the names against -- the note
        // would sit under a "Failed to load" line quoting a dead connection.
        if (filterRequestedFor === namespace) filterRequestedFor = null;
      }
    }
    // NB: no trailing "Done" progress notification here. MCP clients
    // delete the progress token synchronously when the response arrives,
    // but notification handlers run as microtasks — so a progress sent
    // right before the response loses a race with _onresponse cleanup
    // and arrives at a token the client has already freed. That looks
    // like a fatal "unknown token" error to Claude Code and drops the
    // whole transport. The response itself IS the completion signal;
    // the tail-end progress would be redundant anyway.

    // A filter change on an already-connected server is the one surface move
    // dispatch cannot make: routes are unchanged (whoever connected it rebuilt
    // them, and a direct tools/call or an exec step still reaches hidden
    // tools), but tools/list moved.
    await this.announceExplicitLoads(tally, filtersChanged);

    // A filter name that matched NOTHING is a silent hole otherwise. The
    // filter narrows the advertised list by name (proxy.ts), so a typo or a
    // guessed-at tool name simply produces a smaller list -- the model asked
    // for `create_issu`, got a server advertising nothing, and was told
    // "Loaded gh". It then reasons about why its tool "is not working" with
    // no way to discover that the name was never real.
    //
    // Reported in the REPLY, not only the log: the model is the one that has
    // to correct the name, and it cannot read stderr.
    if (filterRequestedFor) {
      const ns = filterRequestedFor;
      const unmatched = this.unmatchedFilterNames(ns);
      if (unmatched.length > 0) {
        // The same list unmatchedFilterNames judged the names against
        // (knownToolNames), so it is never empty here: that helper returns []
        // for an unknown list.
        const offered = this.knownToolNames(ns);
        const plural = unmatched.length === 1;
        const lead = `Note: the ${plural ? "tool" : "tools"} you asked to keep ${plural ? "does" : "do"} not exist on "${ns}": ${unmatched.join(", ")}.`;
        const fix = ` That server offers: ${offered.join(", ")}. Re-run mcp_connect_activate with a name from that list, or omit "tools" to advertise all of them.`;
        results.push(lead + fix);
      }
    }

    // Tool-surface pin notes (warn mode), once per namespace per session: a
    // server just loaded whose tools differ from the pinned surface. Broker
    // prose, so it too goes before the third-party blocks.
    for (const ns of loadedOk) {
      const driftNote = this.takeToolDriftNote(ns);
      if (driftNote) results.push(driftNote);
    }

    // Broker prose, so it goes BEFORE the third-party blocks (see the push
    // just below).
    const execHint = this.execHintForNonRelistingClient(loadedOk);
    if (execHint) results.push(execHint);

    // Third-party text goes LAST within this text block, after every line
    // yaw-mcp wrote itself. Not an aesthetic choice: each block carries its own
    // attribution header and closing delimiter, and broker prose sitting AFTER
    // an upstream's text inside one blob is what would let a reader carry the
    // wrong attribution forward. So inside this string, what follows a fenced
    // block is another fenced block or the end of it.
    //
    // The REPLY can still grow one more part: attachGuideNudge appends its tip
    // as a separate content block. That is fine and is why it matters that it
    // is separate -- a distinct block, opening with the `[yaw-mcp]` prefix that
    // sanitizeUpstreamInstructions neutralizes inside any payload, so no fenced
    // text can pass itself off as that tip or be mistaken for part of it.
    results.push(...upstreamInstructions);

    return {
      content: [{ type: "text", text: results.join("\n") }],
      isError: explicitLoadIsError(tally),
    };
  }

  /** Filter names for `namespace` that match no tool the server actually
   *  offers. Empty when there is no filter, or when the tool list is unknown
   *  -- an unknown list cannot falsify a name, and guessing would report a
   *  real tool as missing on every cold server. */
  private unmatchedFilterNames(namespace: string): string[] {
    const filter = this.toolFilters.get(namespace);
    if (!filter || filter.size === 0) return [];
    const known = this.knownToolNames(namespace);
    if (known.length === 0) return [];
    const have = new Set(known);
    return [...filter].filter((n) => !have.has(n)).sort();
  }

  /** The tool names `namespace` is known to offer: the live list when
   *  connected, else the cached one; [] when neither is known. The one list
   *  both unmatchedFilterNames and handleActivate's "That server offers"
   *  line read, so the two cannot disagree. */
  private knownToolNames(namespace: string): string[] {
    const conn = this.connections.get(namespace);
    if (conn && conn.status === "connected") return conn.tools.map((t) => t.name);
    return (this.cachedToolsFor(namespace) ?? []).map((t) => t.name);
  }

  // Background refinement of a just-recorded heuristic reward via the optional
  // LLM grader. Fire-and-forget: the tool result has already returned. If the
  // grader returns a verdict different from the heuristic, revise the credit by
  // the delta (recordOutcome already counted the dispatch). Never throws.
  private async refineRewardInBackground(namespace: string, heuristic: number, ctx: GraderContext): Promise<void> {
    try {
      const graded = await gradeOutcomeViaSampling(this.samplingPeer(), ctx);
      if (graded === null || graded === heuristic) return;
      this.learning.adjustSucceeded(namespace, graded - heuristic);
      this.scheduleStateSave();
      this.invalidateDiscoverCache();
    } catch {
      // Refinement is best-effort; it must never surface to the caller.
    }
  }

  // Is A -> B a designed multi-server flow rather than a routing miss? True
  // when both namespaces co-occur in a curated bundle or a detected usage
  // pack — those A-then-B sequences are intentional, so re-dispatch from A
  // to B must NOT penalize A. Used as detectMiss's exclusion predicate.
  private isLegitChain(a: string, b: string): boolean {
    for (const bundle of CURATED_BUNDLES) {
      if (bundle.namespaces.includes(a) && bundle.namespaces.includes(b)) return true;
    }
    for (const pack of this.packDetector.detectChains()) {
      if (pack.namespaces.includes(a) && pack.namespaces.includes(b)) return true;
    }
    return false;
  }

  // Smart-routing meta-tool. The LLM describes the task in plain English
  // ("create a github issue for this bug"); yaw-mcp ranks configured servers
  // with BM25 and activates the top N, then lets the LLM call the now-
  // exposed tools normally. Default budget is 1 because over-activating
  // pollutes the tool list in the LLM's context with noise.
  //
  // The three empty-state messages below are the fresh-install path (dispatch
  // is the documented first call), so each names the LOCAL fix -- `yaw-mcp
  // add <slug>`, `"isActive": true` in the bundles.json that defines the
  // server -- rather than the retired hosted add/enable UI at yaw.sh/mcp that
  // discover and bundles were already migrated away from.
  private async handleDispatch(
    intent: string,
    budget: number,
    progress?: ProgressReporter,
    routeEffortOverride?: string,
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    // `intent` is a string by type and by every caller (handleToolCall
    // coerces a non-string arg to "" before this), so a plain trim is enough.
    const trimmed = intent.trim();
    if (trimmed.length === 0) {
      return {
        content: [{ type: "text", text: "intent is required. Describe the task you want to accomplish." }],
        isError: true,
      };
    }
    if (!this.config || this.config.servers.length === 0) {
      return {
        content: [{ type: "text", text: this.emptyStateText() }],
        isError: true,
      };
    }

    const activeServers = this.getProfiledActiveServers();
    if (activeServers.length === 0) {
      return {
        content: [{ type: "text", text: this.noServersEnabledText() }],
        isError: true,
      };
    }

    progress?.(`Ranking ${activeServers.length} ${activeServers.length === 1 ? "server" : "servers"}…`);
    // BM25 x health x learning: the same list discover's auto-warm decides
    // on (routingCandidates). Every entry scored above zero on BM25; the
    // multipliers are positive, so it stays above zero here.
    const ranked = await this.routingCandidates(trimmed, activeServers);

    if (ranked.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `No installed server matches "${trimmed}". Use mcp_connect_discover to see what's installed, or browse https://yaw.sh/mcp/catalog/ and add one with \`yaw-mcp add <slug>\`.`,
          },
        ],
        isError: true,
      };
    }

    // Sampling tiebreak: when BM25+health rank the top-2
    // candidates within a close margin, ask the client LLM to choose.
    // Uses the same model the user is already running — no extra
    // provider key, no extra cost from yaw-mcp's side. Skipped when the
    // client cannot be asked (no sampling capability, or the 2026-07-28
    // protocol); the reply's low-confidence note (dispatchConfidenceNote)
    // then hands the close call to the model instead, naming the runners-up.
    // safeBudget === 1 is intentional: the tiebreak only matters when a
    // single primary is returned. A multi-load (safeBudget>1) tolerates a
    // wrong primary because the close runner-up is also in the returned
    // slice — paying the sampling round-trip there buys nothing. Do not
    // "fix" this to fire for safeBudget>1. The gate keys on the CLAMPED
    // budget, not the raw one: 0, 0.5, 1.5 and -1 all resolve to exactly
    // one winner below, and skipping the tiebreak for them was a hole the
    // schema (type integer) narrows but cannot close.
    // The effort dial generalizes the old fixed 10%-tiebreak into an
    // ambiguity-aware gate (off|auto|aggressive). auto preserves today's
    // behavior (one sample on genuine ambiguity); aggressive samples
    // best-of-3 on milder ambiguity.
    const safeBudget = Math.max(1, Math.min(DISPATCH_MAX_BUDGET, Math.floor(budget)));
    const effort = parseRouteEffort(routeEffortOverride ?? process.env.YAW_MCP_ROUTE_EFFORT);
    // The capability check is hoisted out of bestOfNViaSampling (which also
    // makes it, and returns null) so that a client WITHOUT sampling never
    // sees the "asking LLM to pick" progress line: that line promised a
    // round-trip that was never going to happen, and the silent null that
    // followed read as the LLM having picked nothing. The era comes first:
    // sampling runs on the 2025 protocol only (see SamplingPeer).
    const era = this.clientSession().era;
    const clientCanSample = era === "legacy" && this.pushCapabilities()?.sampling !== undefined;
    const wantsTiebreak = safeBudget === 1 && shouldSample(ranked, effort);
    // The one-time "client has no sampling" notice is emitted HERE, at the
    // gate that skips the round-trip: bestOfNViaSampling is never reached on
    // such a client, so its own copy of the notice could not fire in
    // production, and an operator who set YAW_MCP_ROUTE_EFFORT=aggressive had
    // no way to learn the dial was inert. Same per-process flag either way.
    if (wantsTiebreak && !clientCanSample) noteNoSamplingCapability(era);
    // Set when the LLM tiebreak chose the primary: the close call it settled
    // is then not reported as one.
    let sampledPick = false;
    if (wantsTiebreak && clientCanSample) {
      progress?.("Top candidates close — asking LLM to pick…");
      const serversByNamespace = new Map(activeServers.map((s) => [s.namespace, s]));
      // activeServers came through getProfiledActiveServers, so each one's
      // toolCache is already mergeToolCache's answer (the learned list, or
      // undefined for none or an empty one).
      const mergedTools = new Map(activeServers.map((s) => [s.namespace, s.toolCache ?? []]));
      const candidates = buildCandidates(ranked.slice(0, 3), serversByNamespace, mergedTools);
      const samples = sampleCountForEffort(effort);
      const picked = await bestOfNViaSampling(this.samplingPeer(), trimmed, candidates, samples);
      if (picked) {
        const winner = ranked.find((r) => r.namespace === picked);
        if (winner) {
          // Re-sort so the LLM's pick sits at position 0; preserve the
          // rest of the order so budget>1 callers still see a stable list.
          const rest = ranked.filter((r) => r.namespace !== picked);
          ranked.length = 0;
          ranked.push(winner, ...rest);
          sampledPick = true;
          progress?.(`LLM chose ${picked}`);
        }
      }
    }

    const winners = ranked.slice(0, safeBudget);

    // The ranker's top pick. NOT necessarily the server this dispatch ends up
    // loading: the runner-up fallback in the load loop below can replace a
    // winner that fails to start. The re-dispatch bookkeeping therefore waits
    // until after that loop (see "Re-dispatch routing-miss" there); only the
    // two things that describe the RANKING are booked here.
    const primary = winners[0]?.namespace;
    // The dispatch decision's clock, taken before any spawn so a slow load
    // does not move the re-dispatch window.
    const dispatchedAt = Date.now();
    if (primary) {
      // Remember the intent each winner was routed for -- recorded before the
      // loads below, so a winner that then fails to load keeps it too (it is
      // still the intent it was picked for) -- so the optional LLM reward
      // grader can judge later tool calls against the goal.
      for (const w of winners) this.lastIntentByNamespace.set(w.namespace, trimmed);
    }

    const results: string[] = [];
    const tally = newExplicitLoadTally();

    // Winners this call left loaded, for the exec hint below.
    const dispatchedOk: string[] = [];
    // Every namespace this call tried to load, so the confidence note does
    // not offer one of them as a runner-up.
    const attempted = new Set(winners.map((w) => w.namespace));
    // Runner-up fallback: when a winner fails to start (docker down, missing
    // credential, crash on boot), try the next candidates below the budget
    // slice instead of answering with only an error. Only when the failed
    // winner was a confident pick, and only candidates the ranker could not
    // tell apart from it (runnerUpCanReplace); at most DISPATCH_MAX_FALLBACKS
    // across the whole call, in ranking order. Otherwise the failure is
    // reported as it stands. A cap refusal is not a failure to start -- every
    // other candidate would be refused the same way -- so it never falls back.
    const fallbackPool = ranked.slice(safeBudget).filter((r) => r.score > 0);
    let fallbacksLeft = DISPATCH_MAX_FALLBACKS;
    // "<winner> failed to load; loaded runner-up <ns>" per rescue, for the header.
    const rescues: string[] = [];
    // On 2026-07-28 an activation below can post a secret-entry prompt on this
    // call's round (InputLeg). The call then answers input_required, its reply
    // is never read, and the client's retry runs this whole handler again
    // (callToolCarryingInput) -- so what this round books about the routing
    // outcome would be booked twice, the first time for a load that had not
    // finished. Once a prompt is posted: no runner-up stands in for the
    // winner that is waiting on it, and the foundry trace and re-dispatch
    // booking below are left to the round that completes.
    const leg = this.inputLegFor(progress);
    const awaitingInput = (): boolean => Boolean(leg?.ask);
    let i = 0;
    for (const winner of winners) {
      i += 1;
      progress?.(`Loading ${winner.namespace} (${i}/${winners.length})`, i - 1, winners.length);
      const r = await this.activateOne(winner.namespace, progress);
      results.push(`${winner.namespace} (score ${winner.score.toFixed(2)}): ${r.message}`);
      // Activation success is NOT recorded as a learning signal — that
      // would inflate "this server worked" into "every activation
      // counts as a successful tool call," which collapses the
      // dispatched/succeeded ratio that boostFactor and the flaky-
      // namespace warnings rely on. The ground truth is tool-call
      // success, recorded in handleToolCall on the proxy path.
      // The pool is sorted best first, so its head decides whether any
      // candidate can replace this winner.
      const head = fallbackPool[0];
      if (
        r.ok ||
        r.capped ||
        awaitingInput() ||
        fallbacksLeft === 0 ||
        head === undefined ||
        !runnerUpCanReplace(winner, head)
      ) {
        // Shared with handleActivate. Dispatch has to advertise what it
        // loaded: the client asked for a server for THIS intent (bounded by
        // `budget`), and the reply promises the tools are now callable ("no
        // separate discover + load step" -- meta-tools.ts). Without the
        // sessionActivated add, the tools/list_changed sent after the loop
        // changes nothing under the default gateway exposure, and the loaded
        // tools stay invisible to a client that can only invoke advertised
        // tools. Cap refusals are expected when the budget exceeds the
        // concurrent-server cap.
        this.recordExplicitLoad(tally, winner.namespace, r);
        if (r.ok) dispatchedOk.push(winner.namespace);
        continue;
      }
      const failed: Array<{ namespace: string; r: ActivationResult }> = [{ namespace: winner.namespace, r }];
      let rescued = false;
      while (fallbacksLeft > 0 && fallbackPool.length > 0 && runnerUpCanReplace(winner, fallbackPool[0])) {
        const next = fallbackPool.shift() as RoutingCandidate;
        fallbacksLeft -= 1;
        attempted.add(next.namespace);
        progress?.(`${winner.namespace} failed to load; trying runner-up ${next.namespace}`);
        const fr = await this.activateOne(next.namespace, progress);
        results.push(
          `${next.namespace} (score ${next.score.toFixed(2)}, runner-up tried because ${winner.namespace} failed to load): ${fr.message}`,
        );
        if (fr.ok) {
          this.recordExplicitLoad(tally, next.namespace, fr);
          dispatchedOk.push(next.namespace);
          this.lastIntentByNamespace.set(next.namespace, trimmed);
          rescues.push(`${winner.namespace} failed to load; loaded runner-up ${next.namespace} instead.`);
          rescued = true;
          break;
        }
        if (fr.capped) {
          this.recordExplicitLoad(tally, next.namespace, fr);
          break;
        }
        failed.push({ namespace: next.namespace, r: fr });
        if (awaitingInput()) break;
      }
      // When the dispatch delivered a working server, the failures it routed
      // around do not make the reply an error -- their messages are in the
      // reply above. (Nor do they owe the route rebuild: a failed activation
      // never made a connection, and the rescuer's own recordExplicitLoad
      // books its new one.)
      if (!rescued) {
        for (const f of failed) this.recordExplicitLoad(tally, f.namespace, f.r);
      }
    }
    // No trailing "Dispatch complete" progress — see handleActivate for
    // the client-side race this avoids.

    // Privacy-safe, opt-in routing-eval harvest (the "environment foundry").
    // Disabled unless YAW_MCP_FOUNDRY is set; only a REDACTED token bag plus
    // two namespaces is ever written -- never the raw intent string, and not
    // the ranker's shortlist either (it was accepted and dropped on the floor
    // for a release; see FoundryTrace in foundry.ts). `chosen` is the RANKED
    // pick, unchanged by what happened next; `loaded` is the first server
    // this call left loaded (the runner-up when the pick failed to start),
    // null when nothing loaded. Written after the load loop so `loaded` is
    // known, and not on a round that posted a prompt (see awaitingInput).
    if (primary && !awaitingInput() && isFoundryEnabled()) {
      const redacted = redactIntent(trimmed);
      void appendFoundryTrace({
        tokens: redacted.tokens,
        redactedCount: redacted.redactedCount,
        chosen: primary,
        loaded: dispatchedOk[0] ?? null,
      });
    }

    // Re-dispatch routing-miss. Keyed on the server this dispatch actually
    // routed to: the first one it left loaded (a lower-ranked winner or a
    // runner-up when the top pick failed to start), and the top pick itself
    // when it loaded or when nothing did. If a token-similar intent was recently routed to a
    // DIFFERENT, then-abandoned server, that earlier choice was the wrong
    // route — penalize it (recordMiss). Then record this dispatch so a future
    // re-route can be judged against it. Booking these on the ranked winner
    // before the loop left a rescuer with no record at all, so a later
    // re-route away from it could never count as a miss, and judged the
    // earlier route against a server that never started. Skipped on a round
    // that posted a prompt, like the foundry trace above: the retry books it.
    const routed = dispatchedOk[0] ?? primary;
    if (routed && !awaitingInput()) {
      const intentTokens = tokenize(trimmed);
      const miss = this.redispatch.detectMiss(routed, intentTokens, dispatchedAt, (a, b) => this.isLegitChain(a, b));
      if (miss) {
        this.learning.recordMiss(miss.loser);
        this.scheduleStateSave();
        // recordMiss moves the loser's `usage:` / `reliability:` numbers,
        // which discover renders and the cache key does not cover -- drop
        // the memo so the next discover inside the TTL shows the penalty
        // instead of the pre-miss text.
        this.invalidateDiscoverCache();
      }
      this.redispatch.push(routed, intentTokens, dispatchedAt);
    }

    await this.announceExplicitLoads(tally);

    // The same one-time tool-surface pin note handleActivate gives, ahead of
    // the tool hints below: those quote the loaded tools, and the model should
    // read that a surface moved before it reads the tools on it.
    for (const ns of dispatchedOk) {
      const driftNote = this.takeToolDriftNote(ns);
      if (driftNote) results.push(driftNote);
    }

    // Tool-level guidance: which of the loaded tools fit THIS intent, with
    // their argument names, so the model's first call does not guess them (a
    // live run called npm_downloads with "package" where the schema says
    // "name"). Same rankTools as find_tool, over the servers this call left
    // loaded; their live inputSchemas give the signatures.
    const toolHints = this.dispatchToolHints(trimmed, dispatchedOk);
    if (toolHints.lines.length > 0) {
      results.push("Best tools for this request (arguments: required first, optional marked ?):", ...toolHints.lines);
    }

    // The ranker always returns its best guess; say when that guess is weak,
    // and name the alternatives, so the model can redispatch, activate a
    // runner-up or answer without a tool. Judged on the first server this
    // call actually loaded (a fallback, if the winner failed).
    const loadedPrimary = dispatchedOk[0];
    if (loadedPrimary) {
      const note = dispatchConfidenceNote(ranked, loadedPrimary, new Set([...attempted, ...dispatchedOk]), {
        sampled: sampledPick && loadedPrimary === winners[0]?.namespace,
        noSampling: !clientCanSample && effort !== "off",
      });
      if (note) results.push(note);
    }

    const execHint = this.execHintForNonRelistingClient(dispatchedOk, toolHints.top);
    if (execHint) results.push(execHint);

    // `attempted` counts the runners-up too, so the header never undercounts
    // the processes this call spawned.
    const runnersUpTried = attempted.size - winners.length;
    const tried =
      runnersUpTried > 0
        ? `${attempted.size} (the top ${winners.length}, then ${runnersUpTried} ${runnersUpTried === 1 ? "runner-up" : "runners-up"})`
        : `the top ${winners.length}`;
    const header = `Dispatched "${trimmed}" — tried ${tried} of the ${ranked.length} server${ranked.length === 1 ? "" : "s"} ranked for it.${rescues.length > 0 ? ` ${rescues.join(" ")}` : ""}\n`;
    return {
      content: [{ type: "text", text: header + results.join("\n") }],
      isError: explicitLoadIsError(tally),
    };
  }

  /** For a dispatch reply: the DISPATCH_TOOL_HINTS tools of the namespaces
   *  in `loaded` that rankTools ranks highest for `intent`, each as a
   *  formatToolSignature line from its live inputSchema. Only served tools
   *  (not shadowed by another namespace's wire name) that the profile does
   *  not block. `top` is the first one's namespaced name, for the exec
   *  example. Empty when no loaded tool shares a word with the intent --
   *  the server then matched on its name or description, and naming three
   *  arbitrary tools would be a guess. */
  private dispatchToolHints(intent: string, loaded: readonly string[]): { lines: string[]; top?: string } {
    const views: RankableServer[] = [];
    const byKey = new Map<string, UpstreamConnection["tools"][number]>();
    for (const ns of loaded) {
      const conn = this.connections.get(ns);
      if (!conn) continue;
      // `served` is already profile-clean: splitShadowedTools iterates
      // visibleTools, which drops filtered and denied tools.
      const tools = this.splitShadowedTools(ns, conn.tools).served;
      for (const t of tools) byKey.set(`${ns}\u0000${t.name}`, t);
      views.push({
        namespace: ns,
        name: conn.config.name,
        description: conn.config.description,
        tools: tools.map((t) => ({ name: t.name, description: t.description })),
      });
    }
    if (views.length === 0) return { lines: [] };
    const lines: string[] = [];
    let top: string | undefined;
    for (const hit of rankTools(intent, views).slice(0, DISPATCH_TOOL_HINTS)) {
      const tool = byKey.get(`${hit.namespace}\u0000${hit.name}`);
      if (!tool) continue;
      top ??= tool.namespacedName;
      lines.push(`  ${formatToolSignature(tool.namespacedName, tool.inputSchema)}`);
    }
    return { lines, top };
  }

  // Drop every per-namespace bit of session state after its connection has
  // been closed. Called by all four teardown sites -- explicit deactivate,
  // the idle reaper, reconcileConfig's unload of a server a bundles.json
  // reload changed or removed, and the prewarm teardown. The first two used to carry identical copies
  // of this list, so a new piece of per-namespace state had to be remembered
  // in each place to avoid leaking into the next load of the same server.
  //
  // Deliberately NOT cleared here: toolCache / toolCacheLearnedAt (what the
  // server offers survives an unload -- that is what makes it deferred
  // rather than invisible), activationFailures (a health signal with its own
  // TTL), learning counters (cross-session by design), and
  // lastIntentByNamespace (the reward grader's best-effort, per-namespace
  // intent; staleness across an unload is the documented limit in
  // reward-grader.ts, and a re-dispatch overwrites it).
  //
  // Takes the connection being forgotten and forgets ONLY if the map still
  // holds that one. Every caller has just awaited disconnectFromUpstream,
  // which flips the connection's status to "disconnected" synchronously and
  // then spends up to ~4 s in the SDK's close. runActivateOne early-returns
  // only on status "connected", and evaluateCapFor grants a "disconnected"
  // entry no slot, so an activate landing in that window is a fresh
  // activation: it spawns a child and connections.set()s it under the same
  // key. An unconditional delete here then dropped THAT entry -- and its
  // sessionActivated / toolFilters -- leaving a live child nothing
  // referenced and shutdown() never closed. Returns false only for that
  // case -- a DIFFERENT connection holds the key -- so a caller can tell
  // "unloaded" from "superseded" in its reply.
  //
  // An ABSENT entry is the other way to lose the identity check, and it is
  // not a supersede: two teardowns of the same connection overlapped (the
  // idle reaper mid-close when an explicit deactivate arrives, or two
  // concurrent idle ticks), both awaited the close, and the first one here
  // already forgot it. The namespace IS unloaded, so that returns true.
  // Nothing else is cleared on that path: the first teardown cleared it all,
  // and an activation in flight may already have installed its toolFilters
  // entry ahead of its connections.set.
  private forgetNamespace(
    namespace: string,
    connection: UpstreamConnection,
    reason: "explicit" | "idle" | "config" | "prewarm",
  ): boolean {
    const current = this.connections.get(namespace);
    if (current === undefined) return true;
    if (current !== connection) {
      log("info", "Teardown skipped the map delete -- namespace was re-activated during the close", {
        namespace,
      });
      return false;
    }
    this.connections.delete(namespace);
    this.idleCallCounts.delete(namespace);
    this.adaptiveSkipLogged.delete(namespace);
    this.toolFilters.delete(namespace);
    // Without this the namespace stays advertised in gateway mode after
    // being unloaded -- "Tools removed from context" would be a lie, and a
    // LATER dispatch-driven activation would re-advertise the whole
    // namespace without the client ever asking for it.
    this.sessionActivated.delete(namespace);
    // Ledgered here, at the one point the entry actually leaves the map, so
    // two overlapping teardowns of one connection record one unload.
    this.ledgerEvent({ kind: "deactivation", ns: namespace, tool: null, outcome: "ok", reason });
    return true;
  }

  private async handleDeactivate(
    namespaces: string[],
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    if (namespaces.length === 0) {
      return {
        content: [{ type: "text", text: "server namespace is required." }],
        isError: true,
      };
    }

    const results: string[] = [];
    let anyChanged = false;

    for (const namespace of namespaces) {
      const connection = this.connections.get(namespace);
      if (!connection) {
        results.push(`"${namespace}" wasn't loaded.`);
        continue;
      }

      // Never close under a live call, the same guard the idle reaper
      // applies: the close rejects the caller's own pending tools/call, the
      // proxy turns that into an isError result, and handleToolCall books an
      // errorCount plus a 0.0 reward against an upstream that was answering
      // normally. Report it instead of doing that -- the namespace stays
      // loaded and one more deactivate once the call drains unloads it.
      const inflight = this.inflightCalls.get(namespace) ?? 0;
      if (inflight > 0) {
        log("info", "Skipping deactivation — tool call in flight", { namespace, inflight });
        results.push(
          `"${namespace}" still has ${inflight} tool call${inflight === 1 ? "" : "s"} in flight — not unloaded. Call mcp_connect_deactivate again once they finish.`,
        );
        continue;
      }

      await disconnectFromUpstream(connection);
      anyChanged = true;
      // A re-activation that landed during the close keeps its connection
      // (and its advertised / filter state); say so rather than claiming the
      // tools left the context when they are about to be re-listed.
      if (this.forgetNamespace(namespace, connection, "explicit")) {
        results.push(`Unloaded "${namespace}". Tools removed from context.`);
      } else {
        results.push(`"${namespace}" was re-loaded while it was being unloaded -- still loaded.`);
      }
    }

    if (anyChanged) {
      await this.refreshRoutesAndNotify();
    }

    return {
      content: [{ type: "text", text: results.join("\n") }],
    };
  }

  /** Single-namespace entry point to the idle reaper (trackUsageForNamespaces,
   *  which exec and observed() call directly). Kept as a named wrapper because
   *  the reaper tests drive it through this name. */
  private async trackUsageAndAutoDeactivate(calledNamespace: string): Promise<void> {
    await this.trackUsageForNamespaces([calledNamespace]);
  }

  /** Run `result`, then charge the session one idle tick: every connected
   *  namespace not in `credited` ages by one, and those in it are treated as
   *  freshly used. Awaits the handler FIRST -- read_tool can connect a server
   *  for the length of the call, and ticking before it returns would age a
   *  set the handler is still changing. Three callers credit something:
   *  discover's auto-warm (the namespace it just picked), a focused discover
   *  and read_tool (the loaded server they inspected). Every other
   *  observation meta-tool passes nothing and ages everything.
   *
   *  The idle clock used to advance only on PROXIED calls, so a session that
   *  spoke exclusively to the broker -- discover, find_tool, health, secrets --
   *  never ticked at all, and six upstream child processes stayed spawned for
   *  as long as the client stayed connected. Nothing was ever "idle" because
   *  nothing was ever counted.
   *
   *  Only the observation meta-tools go through here. `activate` and
   *  `deactivate` do not: they ARE the loaded set, and activate resets the
   *  namespace it just loaded. `exec` does not: it ticks through its own
   *  path (handleExec's settleIdleTracking), deliberately once for a whole
   *  pipeline. `dispatch` does not either, and it does not tick AT ALL --
   *  neither here nor in handleDispatch -- so a session that only dispatches
   *  never ages the servers it loaded earlier; the idle clock moves for them
   *  on the next proxied call, exec or observation meta-tool.
   *
   *  A server evicted this way is not lost -- it keeps its learned toolCache
   *  and its deferred ROUTE, so the first call to one of its tools
   *  re-activates it lazily. It is not necessarily still LISTED:
   *  forgetNamespace drops it from sessionActivated, and buildToolList
   *  (proxy.ts) withholds an unloaded server's placeholders unless the tool
   *  exposure in effect is "full". Under any other exposure its tools
   *  leave tools/list, and a client that only calls listed tools has to
   *  re-activate (or dispatch) rather than getting the re-spawn for free. */
  private async observed<T>(result: T | Promise<T>, credited: string[] = []): Promise<T> {
    const resolved = await result;
    // The default empty array is the whole point for every caller that
    // inspected no particular loaded server: `called` is empty, so no
    // namespace is credited and every connected one ages by one.
    await this.trackUsageForNamespaces(credited);
    return resolved;
  }

  // Idle bookkeeping for one logical unit of work. A direct tool call names
  // exactly one namespace; an exec pipeline names every namespace its steps
  // touched and ticks the rest ONCE, so a long pipeline can't age (and evict)
  // a server a later step still needs. Every namespace in `calledNamespaces`
  // is treated as freshly used; everything else connected ages by one.
  private async trackUsageForNamespaces(calledNamespaces: string[]): Promise<void> {
    const called = new Set(calledNamespaces);
    // Record the call(s) in the rolling history BEFORE computing per-ns
    // thresholds — so adaptive bonuses reflect the fact we just called
    // these namespaces (protects them from deactivation on a back-to-back
    // burst where another ns happens to tick over the baseline).
    const at = Date.now();
    for (const ns of calledNamespaces) {
      pushToolCall(this.recentToolCalls, { namespace: ns, at }, HISTORY_LIMIT);
      // Reset idle count for the server that was just called, and forget
      // any previous "we already logged the patience message for you"
      // marker — the next time it goes idle we want a fresh log.
      this.idleCallCounts.set(ns, 0);
      this.adaptiveSkipLogged.delete(ns);
    }

    // Increment idle count for all OTHER active servers
    for (const ns of this.connections.keys()) {
      if (!called.has(ns)) {
        this.idleCallCounts.set(ns, (this.idleCallCounts.get(ns) ?? 0) + 1);
      }
    }

    // Auto-deactivate servers that have been idle too long, using an
    // adaptive per-namespace threshold so bursty upstreams get more
    // patience. The baseline comes from resolveIdleThreshold() (env
    // var-overridable, re-read per call); the adaptive function adds a
    // bonus based on that namespace's recent activity.
    const baseline = resolveIdleThreshold();
    const toDeactivate: string[] = [];
    for (const [ns, idleCount] of this.idleCallCounts) {
      if (!this.connections.has(ns)) continue;
      // A pinned server is never reaped. Checked BEFORE the threshold rather
      // than folded into it as an infinite one: adaptiveThreshold is pure and
      // clamps to ADAPTIVE_MAX, so there is no value it can return that means
      // "never" -- and the adaptive-patience log below would then fire on
      // every tick for a server whose survival has nothing to do with
      // burstiness.
      //
      // The idle COUNT is deliberately still incremented above, so
      // mcp_connect_health keeps reporting how idle a pinned server really is
      // instead of freezing it at zero and hiding a server nobody uses.
      if (this.isPinned(ns)) {
        if (idleCount >= baseline && !this.adaptiveSkipLogged.has(ns)) {
          // Same once-per-namespace latch the adaptive-patience line uses, and
          // the same reason: a user watching the log wants to see WHY a server
          // that should have been reaped is still here, once, not per call.
          log("info", "Pinned upstream exempt from the idle reaper", { namespace: ns, idleCalls: idleCount });
          this.adaptiveSkipLogged.add(ns);
        }
        continue;
      }
      const threshold = adaptiveThreshold(ns, this.recentToolCalls, baseline);
      if (idleCount >= threshold) {
        // Never reap a namespace with a tool call still in flight: the
        // close would reject the user's own pending callTool, which the
        // proxy turns into an isError result and handleToolCall then books
        // as a 0.0 reward against a server WE killed. Leaving it connected
        // costs one more idle tick — it is re-evaluated on the next
        // completion, by which point the call has drained.
        if ((this.inflightCalls.get(ns) ?? 0) > 0) {
          log("info", "Skipping idle deactivation — tool call in flight", {
            namespace: ns,
            idleCalls: idleCount,
          });
          continue;
        }
        toDeactivate.push(ns);
      } else if (idleCount >= baseline && !this.adaptiveSkipLogged.has(ns)) {
        // We would have deactivated under the baseline threshold but the
        // adaptive bonus is keeping this ns alive. Log once per ns so
        // users can see the mechanism doing its job, then stay quiet.
        log("info", "Adaptive idle patience keeping bursty upstream alive", {
          namespace: ns,
          idleCalls: idleCount,
          baseline,
          adaptiveThreshold: threshold,
        });
        this.adaptiveSkipLogged.add(ns);
      }
    }

    let deactivated = 0;
    for (const ns of toDeactivate) {
      const connection = this.connections.get(ns);
      if (!connection) continue;
      // Re-check the in-flight guard immediately before the close, not just
      // when the list was built: this loop awaits per namespace, and each
      // disconnectFromUpstream burns real event-loop time (the SDK's stdio
      // close races a 2s timer twice), so a tools/call for a LATER entry can
      // be routed and started in that window. The snapshot taken above is
      // stale by then, and closing under a live call is exactly the 0.0
      // reliability hit against our own kill that the guard exists to stop.
      if ((this.inflightCalls.get(ns) ?? 0) > 0) {
        log("info", "Skipping idle deactivation — tool call landed during teardown", {
          namespace: ns,
          idleCalls: this.idleCallCounts.get(ns),
        });
        continue;
      }
      log("info", "Auto-deactivating idle server", { namespace: ns, idleCalls: this.idleCallCounts.get(ns) });
      await disconnectFromUpstream(connection);
      // Same teardown as an explicit deactivate -- one copy, so the four
      // teardown sites can never drift over what survives an unload, nor
      // over the identity check that keeps a re-activation's child alive.
      this.forgetNamespace(ns, connection, "idle");
      deactivated++;
    }

    // Only notify when a connection actually went away — a run where every
    // candidate was skipped leaves the routing table exactly as it was.
    if (deactivated > 0) {
      await this.refreshRoutesAndNotify();
    }
  }

  // Signature-on-demand: return one tool's full input schema without
  // persistently activating its server. When the server is already
  // loaded we read from the in-memory connection. When it isn't, we
  // spawn a transient upstream, extract the tool, and disconnect. The
  // transient path does NOT register the connection in this.connections
  // or toolRoutes — `mcp_connect_health` and `tools/list` stay unchanged
  // so the caller's context doesn't grow until they commit via activate.
  private async handleReadTool(
    serverArg: string,
    toolArg: string,
    progress?: ProgressReporter,
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    if (!serverArg) {
      return {
        content: [{ type: "text", text: "`server` is required (namespace of an installed MCP server)." }],
        isError: true,
      };
    }
    if (!toolArg) {
      return { content: [{ type: "text", text: "`tool` is required (name of the tool to inspect)." }], isError: true };
    }

    // Refuse once shutdown() has latched, for the same reason activateOne
    // does: the transient connect below SPAWNS a child, and one spawned
    // after the teardown snapshot is outside this.connections -- nothing
    // reaps it, so it survives until runShutdown's watchdog force-exits the
    // process.
    // activateOne was the only caller checking the latch; read_tool spawns
    // through connectToUpstream directly and slipped past it.
    if (this.shuttingDown) {
      return {
        content: [{ type: "text", text: `"${serverArg}" was not inspected — yaw-mcp is shutting down.` }],
        isError: true,
      };
    }

    // Look up WITHOUT the isActive filter, then split "not installed" from
    // "installed but disabled" exactly as runActivateOne does (fuzzy hint
    // included). Filtering on isActive in the find collapsed both cases into
    // "not in <the bundles.json>", which is a lie for a server that IS
    // in the file with "isActive": false -- and it pointed the model at
    // installing something it already has instead of flipping the toggle.
    const serverConfig = this.config?.servers.find((s) => s.namespace === serverArg);
    if (!serverConfig) {
      const allNamespaces = this.config?.servers.map((s) => s.namespace) ?? [];
      const suggestions = closestNames(serverArg, allNamespaces, 3);
      const hint =
        suggestions.length > 0
          ? ` Did you mean: ${suggestions.join(", ")}?`
          : " Call mcp_connect_discover to list available servers.";
      return {
        content: [
          {
            type: "text",
            text: `"${serverArg}" is not in ${bundlesFileHint("in-effect")}.${hint}`,
          },
        ],
        isError: true,
      };
    }
    // Disabled / profile / compliance, from the SAME copy runActivateOne
    // uses (spawnGateRefusal) so the two spawn paths cannot drift apart on
    // policy or wording -- only the trailing verb differs, which is the
    // `purpose` argument. The transient connect below still SPAWNS the
    // server's configured command with its resolved env (vault secrets
    // included) — "we disconnect afterwards" does not make executing a
    // deny-listed or below-floor server acceptable, and every other
    // surface (discover, dispatch, secrets, bundles, prewarm) narrows by
    // the profile before it reaches a server.
    const gateRefusal = this.spawnGateRefusal(serverConfig, "inspect its tools");
    if (gateRefusal) {
      this.ledgerSpawnRefusal(serverConfig, "read_tool");
      return { content: [{ type: "text", text: gateRefusal }], isError: true };
    }

    // Fast path: server already loaded. Schema is already in context,
    // no network cost. Normalize with the live tool list so exact-match
    // takes priority over prefix-stripping.
    const existing = this.connections.get(serverArg);
    if (existing && existing.status === "connected") {
      const toolName = normalizeToolName(serverArg, toolArg, existing.tools);
      const tool = findTool(existing.tools, toolName);
      if (!tool) {
        return {
          content: [{ type: "text", text: formatToolNotFound(serverConfig, toolName, existing.tools) }],
          isError: true,
        };
      }
      const verdict = this.toolVerdictOf(serverArg, tool.name, tool);
      if (isRefusal(verdict)) {
        this.ledgerBlockedToolRead(serverArg, tool.name, verdict);
        return this.deniedToolRead(serverArg, tool, verdict);
      }
      return {
        content: [
          {
            type: "text",
            text: formatReadToolOutput({ tool, server: serverConfig, loaded: true }) + this.confirmReadNote(verdict),
          },
        ],
      };
    }

    // Slow path: transient connect. Same spawn cost as activate, but
    // we tear down immediately after reading the tool list so the
    // server doesn't linger in the session.
    //
    // Accepted race: if an mcp_connect_activate for the same namespace
    // is in-flight via activateOne, this transient connect spawns a
    // SECOND upstream process. Both complete independently; the transient
    // is torn down in the finally block below, while activateOne's
    // connection is registered normally. The double-spawn is harmless
    // (two brief children, one wins the connections map) and fixing it
    // would require routing read_tool through activateOne's inflight
    // dedup map, which would change its semantics (persistent activation
    // vs transient inspection). Accepted as-is.
    progress?.(`Inspecting "${serverArg}" (transient — not loading into session)…`);
    // Include any session-elicited credentials for this namespace so the
    // transient connect uses the same env as a persistent activation
    // would — otherwise schema inspection re-trips the missing-credential
    // error the user already supplied a value for this session. Through
    // effectiveEntry, the one copy of that merge, so the two cannot disagree
    // on which of the file and the elicited value wins.
    const transientConfig = this.effectiveEntry(serverConfig);
    try {
      // The connect / use / TEARDOWN shape lives in transient-upstream.ts:
      // `yaw-mcp call` needs the identical dance from a shell, where there is
      // no ConnectServer at all, and the teardown is the half that must not be
      // re-derived per call site (an unclosed stdio upstream is a child that
      // outlives whatever spawned it).
      return await withTransientUpstream(
        transientConfig,
        async (transient) => {
          // A transient inspection fetched the same inventory an activation
          // would, so it is a sighting too. Not awaited: the read must not
          // wait on bookkeeping, and the marker lands on the next discover.
          void this.checkToolPins(serverConfig.namespace, transient.toolSurface);
          // Normalize with the transient tool list so exact-match takes
          // priority over prefix-stripping.
          const toolName = normalizeToolName(serverArg, toolArg, transient.tools);
          const tool = findTool(transient.tools, toolName);
          if (!tool) {
            return {
              content: [{ type: "text", text: formatToolNotFound(serverConfig, toolName, transient.tools) }],
              isError: true,
            };
          }
          // The transient connect just fetched the live definition, so the
          // verdict here is as final as the call gate's.
          const verdict = this.toolVerdictOf(serverArg, tool.name, tool);
          if (isRefusal(verdict)) {
            this.ledgerBlockedToolRead(serverArg, tool.name, verdict);
            return this.deniedToolRead(serverArg, tool, verdict);
          }
          return {
            content: [
              {
                type: "text",
                text:
                  formatReadToolOutput({ tool, server: serverConfig, loaded: false }) + this.confirmReadNote(verdict),
              },
            ],
          };
        },
        { bridge: this.clientBridge },
      );
    } catch (err) {
      // Only a CONNECT failure is reported this way, which is why the helper
      // wraps that error and nothing else: the body above returns its own
      // error results rather than throwing, so an exception reaching here that
      // is NOT a TransientConnectError is a bug in this method, and calling it
      // "could not connect" would send the user to check a server that started
      // perfectly well. One branch for the connect case, not two: ActivationError
      // extends Error and carries its stderr tail + category hint inside
      // `message`, so a separate instanceof arm returned the identical string.
      if (err instanceof TransientConnectError) {
        return {
          content: [
            {
              type: "text",
              text: `Could not connect to "${serverArg}" to read tool schema: ${err.message}`,
            },
          ],
          isError: true,
        };
      }
      throw err;
    }
  }

  // Values-free preview of which local-vault secrets each installed
  // server's `${secret:NAME}` env refs resolve to. NAMES ONLY -- this
  // reads the vault's KEY LIST (listKeys, no unlock, no passphrase) and
  // the servers' env-reference names, and NEVER calls getSecret /
  // decryptEntry. Servers with no refs are omitted.
  private async handleSecretsReport(
    serverArg?: string,
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    // Vault key list only -- no unlock, no decryption. The vault's own state
    // is reported alongside the rows rather than folded into them: an absent
    // vault genuinely lacks every name (and `secrets set` creates it), but an
    // UNREADABLE one says nothing about which names it holds -- reading it as
    // an empty key set told the model every name was missing and to
    // `secrets set` values the vault may well already have.
    const path = vaultPath();
    let vaultState: { kind: "present" } | { kind: "absent" } | { kind: "unreadable"; cause: string };
    let vaultKeys = new Set<string>();
    try {
      const vault = await loadVault(path);
      if (vault) {
        vaultKeys = new Set(listKeys(vault));
        vaultState = { kind: "present" };
      } else {
        vaultState = { kind: "absent" };
      }
    } catch (err) {
      vaultState = { kind: "unreadable", cause: err instanceof Error ? err.message : String(err) };
    }

    // `type` and `headers` ride along so computeSecretsReport can pick the
    // channel that server actually uses. Dropping them here is what made the
    // report blind to every remote server's credentials.
    //
    // `command` and `url` ride along for the same reason, one level down:
    // isRemoteEntry does not read `type` alone. validateEntry defaults a
    // missing `"type"` to "local", so a hand-written url+headers entry is
    // recognised only by the command-less-with-a-url fallback -- and passing
    // neither field left that fallback permanently false here, which is the
    // same blindness in a narrower case.
    let servers = this.getProfiledActiveServers().map((s) => ({
      namespace: s.namespace,
      type: s.type,
      command: s.command,
      url: s.url,
      env: s.env,
      headers: s.headers,
      // The clone token's vault name (git.tokenSecret), which sits in neither
      // map above -- computeSecretsReport counts it as a reference.
      git: s.git,
    }));
    if (serverArg) servers = servers.filter((s) => s.namespace === serverArg);

    const rows = computeSecretsReport(servers, vaultKeys);

    if (serverArg && servers.length === 0) {
      // "Not installed" is only ONE of the ways the filter above can come up
      // empty: getProfiledActiveServers() drops disabled and profile-blocked
      // namespaces too, and reporting either of those as "No installed
      // server" contradicts handleReadTool, which names the real reason for
      // the very same namespace and points at the fix. Same lookup and same
      // sentence as that path, so the two agree; only the trailing verb (the
      // `purpose` argument) is this tool's own.
      //
      // spawnGateRefusal covers exactly the two ways getProfiledActiveServers()
      // drops a configured server (disabled, profile-blocked), so a
      // configured-but-filtered namespace ALWAYS yields a refusal here, and a
      // null means the namespace was never configured at all -- the
      // not-installed message below. There is no third state; the fallback
      // string that used to stand in for one could not run.
      const configured = this.config?.servers.find((s) => s.namespace === serverArg);
      const refusal = configured ? this.spawnGateRefusal(configured, "report its secrets") : null;
      if (refusal && configured) this.ledgerSpawnRefusal(configured, "secrets");
      if (refusal) return { content: [{ type: "text", text: refusal }], isError: true };
      return {
        content: [
          {
            type: "text",
            text: `No installed server with namespace "${serverArg}". Call mcp_connect_discover to list installed servers.`,
          },
        ],
        isError: true,
      };
    }

    // No server arg and nothing usable: under a broken policy file or with
    // every server disabled/blocked the list above is empty, and "No installed
    // server references any ..." would be false -- the servers may reference
    // plenty. Same split (and isError) as find_tool and dispatch.
    if (!serverArg && servers.length === 0) {
      return { content: [{ type: "text", text: this.noUsableServersText() }], isError: true };
    }

    if (rows.length === 0) {
      // Both scopes must read as a NEGATION. The single-server phrasing
      // needs its own verb ("does not reference") -- reusing the
      // all-servers sentence with a "Server \"gh\"" prefix produced
      // 'Server "gh" references any ${secret:NAME} vault values.', which
      // asserts the opposite of what happened.
      const sentence = serverArg
        ? `Server "${serverArg}" does not reference any \${secret:NAME} vault values.`
        : "No installed server references any ${secret:NAME} vault values.";
      return {
        content: [
          {
            type: "text",
            text: `${sentence} Add a reference in a server's env (e.g. GITHUB_TOKEN=\${secret:gh}) and store the value with \`yaw-mcp secrets set <name>\`.`,
          },
        ],
      };
    }

    // An unreadable vault: the referenced names are known, which of them the
    // vault holds is not. Report the cause and the references, and claim
    // nothing about `missing` -- that column would be a guess. Same layout as
    // the absent case: JSON rows alone in content[0] (so a caller can
    // JSON.parse it in every case), the status prose in content[1].
    if (vaultState.kind === "unreadable") {
      const refs = rows.map((r) => ({
        server: r.server,
        referenced: [...r.injectedSecrets, ...r.missing].sort(),
        malformed: r.malformed,
      }));
      return {
        content: [
          { type: "text", text: JSON.stringify(refs, null, 2) },
          {
            type: "text",
            text: `Vault status: unreadable: ${vaultState.cause}\nThe vault at ${path} exists but could not be read, so which referenced names it holds is unknown -- each row lists its references under \`referenced\`; do not \`yaw-mcp secrets set\` them on this basis. Run \`yaw-mcp doctor\` to diagnose the file.`,
          },
        ],
        isError: true,
      };
    }

    // Names only -- no value ever appears in this payload. The rows stay the
    // first content item (JSON, as before); an absent vault adds a status
    // line saying why every name is missing.
    const content = [{ type: "text", text: JSON.stringify(rows, null, 2) }];
    if (vaultState.kind === "absent") {
      content.push({
        type: "text",
        text: `Vault status: absent -- no vault exists yet at ${path}, so every referenced name is missing. \`yaw-mcp secrets set <name>\` creates the vault and stores the first value.`,
      });
    }
    return { content };
  }

  private handleHealth(): { content: Array<{ type: string; text: string }> } {
    const lines: string[] = [];
    if (this.profile) {
      // Label depends on which sources were loaded. If userPath is set,
      // both a project-local and a user-global profile contributed; show
      // both so it's obvious what's applied. Otherwise it's one or the
      // other — we can't tell which from `path` alone, so the generic
      // "Profile:" label covers both cases.
      if (this.profile.userPath) {
        lines.push(`Project profile: ${this.profile.path}`);
        lines.push(`User profile:    ${this.profile.userPath}`);
      } else {
        lines.push(`Profile: ${this.profile.path}`);
      }
      for (const e of this.profile.policyErrors ?? []) lines.push(`  POLICY ERROR: ${e.message}`);
      // policyWarnings is unknown-keys only (config-loader stopped folding the
      // policyErrors messages in -- #230), so printing both arrays here shows
      // each problem exactly once.
      for (const w of this.profile.policyWarnings ?? []) lines.push(`  POLICY WARNING: ${w}`);
      if (this.profile.servers) lines.push(`  allow: ${this.profile.servers.join(", ") || "(nothing)"}`);
      if (this.profile.blocked?.length) lines.push(`  block: ${this.profile.blocked.join(", ")}`);
      // `block:` is the RAW list, but the gate enforces the identity-EXPANDED
      // one (this.policy() / effectiveProfile): a `package:`/`command:`/`url:`
      // entry, or a namespace sharing a launch identity with a blocked one,
      // excludes servers that never appear in `blocked`. Print only the
      // identity-derived part of that difference -- a namespace a plain
      // allow-list excludes has no blocked entry at all, and the `allow:` line
      // plus the discover/refusal wording already cover it. identityBlockOf is
      // the same helper the gate's refusal uses, so the two can't drift.
      const enforced = this.profile.policyErrors?.length ? null : this.policy();
      const servers = this.config?.servers ?? [];
      const profile = this.profile;
      // With a broken policy file profileAllows refuses everything for the
      // wrong reason, so the identity line stays out; the POLICY ERROR line
      // above already names the file to fix.
      const extraBlocked = enforced
        ? [
            ...identityBlocksOf(
              profile,
              servers,
              servers.filter((s) => s.isActive && !profileAllows(enforced, s.namespace)).map((s) => s.namespace),
            ).keys(),
          ]
            // identityBlocksOf maps only namespaces the RAW profile still allows
            // (its profileAllows guard), which covers a raw `blocked` entry -- no
            // separate rawBlocked check needed.
            .sort()
        : [];
      if (extraBlocked.length > 0) lines.push(`  also blocked via identity: ${extraBlocked.join(", ")}`);
      // The per-tool deny belongs here too. toProfile returns non-null for a
      // blockedTools-ONLY config, so without this line health announces a
      // profile and then displays none of the policy it is enforcing --
      // exactly the surface the Profile.blockedTools doc comment points at.
      if (this.profile.blockedTools?.length) lines.push(`  block tools: ${this.profile.blockedTools.join(", ")}`);
      // The other tool tiers, per server, from the ENFORCED policy so a rule
      // that reached a server through its launch identity is shown where it
      // applies. An allow-list is printed per declaring scope: a tool has to
      // be on every one of them.
      const toolPolicy = (enforced ?? this.profile).toolPolicy ?? {};
      for (const namespace of Object.keys(toolPolicy).sort()) {
        const p = toolPolicy[namespace];
        for (const list of p.allowLists ?? []) {
          lines.push(`  allow tools (${namespace}): ${list.join(", ") || "(nothing)"}`);
        }
        if (p.readOnly) lines.push(`  read-only: ${namespace} (only tools annotated readOnlyHint=true)`);
        if (p.confirmDestructive) lines.push(`  confirm: ${namespace} (tools annotated destructiveHint=true)`);
        if (p.confirmTools?.length) lines.push(`  confirm tools (${namespace}): ${p.confirmTools.join(", ")}`);
      }
      if (this.profile.confirmDestructive) lines.push("  confirm: every server (tools annotated destructiveHint=true)");
      if (this.profile.confirmTools?.length) lines.push(`  confirm tools: ${this.profile.confirmTools.join(", ")}`);
      lines.push("");
    }

    if (this.connections.size === 0) {
      lines.push("No servers loaded in this session yet.");
    } else {
      lines.push("Session health:\n");

      let omittedToolNames = false;
      for (const [namespace, conn] of this.connections) {
        const h = conn.health;
        const avgLatency = h.totalCalls > 0 ? Math.round(h.totalLatencyMs / h.totalCalls) : 0;
        const errorRate = h.totalCalls > 0 ? Math.round((h.errorCount / h.totalCalls) * 100) : 0;
        const idleCount = this.idleCallCounts.get(namespace) ?? 0;
        const idleLimit = adaptiveThreshold(namespace, this.recentToolCalls, resolveIdleThreshold());
        // Same `[blocked]` label discover uses: a denied tool is still in
        // the upstream list, but calling it is refused.
        //
        // Capped like discover's card (DISCOVER_TOOL_NAME_CAP), and for the
        // same reason: the names of a loaded server are already in the
        // client's tools/list, and a few 60-100 tool servers made this line
        // several KB of every health reply. The count stays exact, and a
        // blocked tool hidden by the cap is still counted in the tail so the
        // deny never goes unreported.
        const label = (t: { name: string }): string => `${t.name}${this.toolPolicyLabel(namespace, t.name)}`;
        const shownTools = conn.tools.slice(0, ConnectServer.DISCOVER_TOOL_NAME_CAP);
        const hiddenTools = conn.tools.slice(shownTools.length);
        const hiddenBlocked = hiddenTools.filter(
          (t) => this.toolPolicyLabel(namespace, t.name) === " [blocked]",
        ).length;
        const moreTools =
          hiddenTools.length > 0
            ? ` (+${hiddenTools.length} more${hiddenBlocked > 0 ? `, ${hiddenBlocked} [blocked]` : ""})`
            : "";
        if (hiddenTools.length > 0) omittedToolNames = true;
        const toolNames = `${shownTools.map(label).join(", ")}${moreTools}`;

        lines.push(`  ${namespace} [${conn.status}] (${conn.config.type})`);
        lines.push(`    tools: ${conn.tools.length} — ${toolNames}`);
        lines.push(`    calls: ${h.totalCalls}, errors: ${h.errorCount} (${errorRate}%)`);
        lines.push(`    avg latency: ${avgLatency}ms`);
        // The context-economy claim, as a number. Rendered as the PAIR plus
        // the trim it implies, because "9876 bytes to the client" alone says
        // what the session cost and nothing about what it saved. Bytes, not
        // tokens: nothing in this process tokenizes, and a token figure here
        // would be a guess dressed as a measurement. Booked in handleToolCall
        // -- see ConnectionHealth for what each half counts and for the two
        // cases (exec steps, unserializable bodies) where the pair is a bound
        // rather than an exact figure.
        const trimmedPct =
          h.resultBytesUpstream > 0
            ? Math.round(((h.resultBytesUpstream - h.resultBytesDownstream) / h.resultBytesUpstream) * 100)
            : 0;
        lines.push(
          `    result bytes: ${h.resultBytesUpstream} upstream, ${h.resultBytesDownstream} to client (${trimmedPct}% trimmed)`,
        );
        // The count is reported for a pinned server too, and deliberately: the
        // pin suppresses the unload, not the bookkeeping, so this is the one
        // surface that can tell the user a server they pinned has gone unused.
        // Saying "until auto-unload" there would be a plain lie -- no unload is
        // coming -- so the tail is replaced rather than appended to.
        lines.push(
          this.isPinned(namespace)
            ? `    idle: ${idleCount} (pinned -- exempt from auto-unload)`
            : `    idle: ${idleCount}/${idleLimit} until auto-unload`,
        );
        if (h.lastErrorMessage) {
          // SCRUBBED, like the discover-side warning. lastErrorMessage is the
          // upstream tool-call error text stored verbatim above, so it can carry
          // whatever credential the upstream chose to echo -- and this line is
          // read by the LLM. formatHealthWarning already runs the same scrubber
          // through truncateForWarning, so discover was safe while THIS renderer
          // of the same field was not: one field, two readers, one of them
          // unprotected. Not redactSecretsInOutput -- that one is private to
          // upstream.ts and keyed to a resolved server env this call does not
          // have; scrubForWarning is pattern-based and is exported for exactly
          // this reuse.
          lines.push(`    last error: ${scrubForWarning(h.lastErrorMessage)} at ${h.lastErrorAt}`);
        }
      }
      // One footer, only when a list was actually cut -- the same shape and
      // the same recovery path as discover's.
      if (omittedToolNames) {
        lines.push(
          `\nTool lists show the first ${ConnectServer.DISCOVER_TOOL_NAME_CAP} names; call mcp_connect_discover(server: "<namespace>") for one server's full list.`,
        );
      }
    }

    // Cross-session reliability — flaky dormant servers pulled from
    // persisted learning. The in-session block above already covers
    // loaded namespaces with rich per-call telemetry; this surfaces
    // history for servers we AREN'T currently talking to so the LLM /
    // operator knows which ones have been unreliable before reloading
    // them. Threshold + sort shared with `yaw-mcp doctor` via
    // selectFlakyNamespaces (see usage-hints.ts).
    //
    // Filtered to ACTIVATABLE namespaces: learning persists across restarts
    // and nothing prunes it on load (learning.ts), so without this a server
    // the user removed from bundles.json -- or disabled, or a project
    // profile blocks -- kept appearing as a "dormant" server the model may
    // reload, though activate refuses it. getProfiledActiveServers (isActive
    // + profileAllows) is the same set discover filters pack history on.
    const now = Date.now();
    const installed = new Set(this.getProfiledActiveServers().map((s) => s.namespace));
    const flaky = selectFlakyNamespaces(
      this.learning.entries().filter(({ namespace }) => installed.has(namespace) && !this.connections.has(namespace)),
      5,
    );
    if (flaky.length > 0) {
      // The percentage is DERIVED from the constant selectFlakyNamespaces
      // filters on, never typed as a literal: hardcoding "80%" meant moving
      // PENALTY_RATE_THRESHOLD silently relabelled a list it no longer
      // described.
      const flakyPct = Math.round(PENALTY_RATE_THRESHOLD * 100);
      lines.push(`\nCross-session reliability (dormant, <${flakyPct}% success):`);
      for (const { namespace, usage } of flaky) {
        const rate = Math.round((usage.succeeded / usage.dispatched) * 100);
        const age = formatRelativeAge(now - usage.lastUsedAt);
        lines.push(`  ${namespace} — ${usage.dispatched} calls, ${rate}% success, last used ${age} ago`);
      }
    }

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  /** Cap on what find_tool returns when the caller names no limit.
   *
   *  A number, not "everything that matched": the point of the tool is to
   *  spend less context than activating servers to look, and a bare term
   *  against a 30-server setup can match a hundred tools. Ten is enough to
   *  choose from and small enough that the reply stays cheap. */
  private static readonly FIND_TOOL_DEFAULT_LIMIT = FIND_TOOL_DEFAULT_LIMIT;
  private static readonly FIND_TOOL_MAX_LIMIT = FIND_TOOL_MAX_LIMIT;

  /** Search every configured server's tools by what they do.
   *
   *  Reads only what is already known -- live tool lists for loaded servers,
   *  cached names and descriptions for the rest -- so it contacts nothing and
   *  activates nothing. That is the whole point: the caller who knows the
   *  capability but not its home previously had to activate servers to look,
   *  which is the context cost this broker exists to avoid.
   *
   *  A loaded server's match carries its input schema, because it is already
   *  in memory and free. A cold server's does not, and the reply SAYS so per
   *  match rather than leaving the model to infer it -- a silently absent
   *  schema reads as "this tool takes no arguments", which is a worse answer
   *  than "activate it to see". */
  private async handleFindTool(
    query: string,
    limit?: number,
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    const servers = this.getProfiledActiveServers();
    if (servers.length === 0) {
      // Two different empty states reach this one branch, and they need
      // different answers: nothing CONFIGURED (or nothing readable) is the
      // emptyStateText case, while a full bundles.json whose every entry is
      // disabled or profile-blocked is the noServersEnabledText case -- being
      // told to "add one" when six are already installed is the same
      // falsehood discover used to print. Flagged isError, as handleDispatch
      // flags the same two texts; "no match" below stays a normal answer.
      return { content: [{ type: "text", text: this.noUsableServersText() }], isError: true };
    }
    if (query.trim() === "") {
      return {
        content: [
          {
            type: "text",
            text: 'find_tool needs a query describing what the tool should do, e.g. { "query": "create a github issue" }.',
          },
        ],
        isError: true,
      };
    }

    const cap = Math.max(
      1,
      Math.min(limit ?? ConnectServer.FIND_TOOL_DEFAULT_LIMIT, ConnectServer.FIND_TOOL_MAX_LIMIT),
    );
    let ranked = rankTools(
      query,
      servers.map((s) => this.rankableFor(s)),
    );
    // "No match" is only a real answer once the startup pre-warm has learned
    // the tool lists it is about to learn. Re-read the servers after the
    // wait: the pre-warm fills the cache rankableFor merges. Skipped when
    // every active server's list is already known and fresh -- the sweep
    // then has nothing left to learn that could change the answer, and the
    // query simply matches nothing installed.
    if (ranked.length === 0 && this.startupPrewarm && this.prewarmStillLearning()) {
      await this.settleStartupPrewarm();
      ranked = rankTools(
        query,
        this.getProfiledActiveServers().map((s) => this.rankableFor(s)),
      );
    }
    // Servers this query matches on name or description whose tool list is
    // unknown ("none") or only the bundled copy ("bundled"): rankTools could
    // not see the first kind at all, so a find_tool answer that stays silent
    // about them reads as "nothing installed does this" -- or worse, hands
    // back an unrelated tool from a server whose list IS known. Read after
    // the pre-warm settle above, so a list it just learned is not reported
    // as unknown.
    const unseen = this.unseenToolListMatches(query);
    if (ranked.length === 0) {
      if (unseen.none.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: `No known tool matches "${query}". ${this.unseenToolListLine(query, unseen.none)}`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `No configured server has a tool matching "${query}". Use mcp_connect_discover to see what is available, or \`yaw-mcp add <slug>\` to install a server that does.`,
          },
        ],
      };
    }

    // A tool the profile's blockedTools denies still ranks (the deny is a
    // call-time policy, not a catalog edit), so it is labelled `[blocked]` --
    // discover's wording -- with no schema line and no activate pointer:
    // the call gate refuses it, and listing it as usable contradicted the
    // user's own policy and cost the model a wasted round trip. The page
    // fills from usable hits first and takes blocked ones only into the room
    // left: slicing the raw ranking let high-ranked blocked tools crowd every
    // usable match past the cutoff, dropping the activate pointer -- and at
    // the limit ceiling no `limit` could reach them.
    //
    // "Blocked" here is every tier that refuses outright -- the deny-list,
    // an allow-list the tool is not on, a read-only server's write tool. A
    // confirm-tier tool is usable (labelled `[confirm]`), and so is a tool
    // whose verdict waits on annotations a dormant server has not sent yet.
    const refused = (h: { namespace: string; name: string }): boolean =>
      isRefusal(this.toolVerdictOf(h.namespace, h.name));
    const usableRanked = ranked.filter((h) => !refused(h));
    const blockedRanked = ranked.filter(refused);
    // What the two "all blocked" sentences below name as the reason: the
    // deny-list by its key when that is the whole story, the tool policy in
    // general once an allow-list or read-only is among the reasons.
    const blockedBy = blockedRanked.every((h) => this.toolVerdictOf(h.namespace, h.name).kind === "blocked")
      ? 'the profile\'s "blockedTools" list'
      : "the profile's tool policy";
    const usable = usableRanked.slice(0, cap);
    const blockedShown = blockedRanked.slice(0, cap - usable.length);
    const shownCount = usable.length + blockedShown.length;
    const lines: string[] = [`Tools matching "${query}" (${shownCount} of ${ranked.length}):`, ""];
    for (const hit of usable) {
      const connection = this.connections.get(hit.namespace);
      const live = connection?.status === "connected" ? connection.tools.find((t) => t.name === hit.name) : undefined;
      const bundled = unseen.bundled.includes(hit.namespace);
      const confirm = this.toolPolicyLabel(hit.namespace, hit.name);
      lines.push(`  ${hit.namespace}_${hit.name}${live ? " [loaded]" : bundled ? " [bundled list]" : ""}${confirm}`);
      if (hit.description) lines.push(`    ${hit.description}`);
      if (live) {
        lines.push(`    input schema: ${JSON.stringify(live.inputSchema)}`);
      } else {
        lines.push(`    schema not loaded -- activate "${hit.namespace}", or use mcp_connect_read_tool.`);
      }
    }
    for (const hit of blockedShown) {
      lines.push(`  ${hit.namespace}_${hit.name} [blocked]`);
      if (hit.description) lines.push(`    ${hit.description}`);
    }
    const hidden = ranked.length - shownCount;
    if (hidden > 0) {
      // Usable hits always fill the page first, so a hidden usable match
      // means the page is all usable; the blocked count is broken out so
      // "N more" never reads as N more tools the model could call.
      const hiddenBlocked = blockedRanked.length - blockedShown.length;
      const more =
        hiddenBlocked === hidden
          ? `${hidden} more match, all blocked by ${blockedBy}`
          : hiddenBlocked > 0
            ? `${hidden} more match (${hiddenBlocked} of them blocked)`
            : `${hidden} more match`;
      // At the ceiling a bigger `limit` is clamped back to the same page, so
      // telling the model to raise it would be advice it cannot follow.
      lines.push(
        "",
        hiddenBlocked === hidden
          ? `${more}.`
          : shownCount >= ConnectServer.FIND_TOOL_MAX_LIMIT
            ? `${more}; narrow the query (limit is capped at ${ConnectServer.FIND_TOOL_MAX_LIMIT}).`
            : `${more}; raise "limit" to see them.`,
      );
    }
    // The namespaces behind the shown usable matches, in first-appearance
    // order, so the model can act without re-deriving them from the lines above.
    const namespaces = [...new Set(usable.map((h) => h.namespace))];
    const primary = namespaces[0];
    const alsoTry = namespaces.slice(1);
    lines.push(
      "",
      primary === undefined
        ? `Every match shown is blocked by ${blockedBy}.`
        : alsoTry.length > 0
          ? `To use one: mcp_connect_activate with server "${primary}" (or ${alsoTry.join(", ")}).`
          : `To use one: mcp_connect_activate with server "${primary}".`,
    );
    const bundledShown = [...new Set(usable.map((h) => h.namespace).filter((ns) => unseen.bundled.includes(ns)))];
    if (bundledShown.length > 0) {
      // Pluralized on every slot, like unseenToolListLine below.
      const plural = bundledShown.length > 1;
      lines.push(
        `[bundled list]: ${bundledShown.join(", ")} ${plural ? "have" : "has"} never loaded on this machine, so ${plural ? "their" : "its"} tools above come from yaw-mcp's bundled copy of the upstream ${plural ? "lists" : "list"} and are unconfirmed; loading ${plural ? "one replaces its tools with what it really serves" : "it replaces them with what it really serves"}.`,
      );
    }
    if (unseen.none.length > 0) lines.push(this.unseenToolListLine(query, unseen.none));
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  // How many of the query's best-ranked servers find_tool checks for an
  // unknown tool list. Wider would name servers that share one weak word
  // with the query; the point is the plausible ones.
  private static readonly FIND_TOOL_UNSEEN_TOP = 5;

  /** For find_tool: among the servers rankServers puts in its top
   *  FIND_TOOL_UNSEEN_TOP for `query`, the ones whose tool list is unknown
   *  (`none`, in ranking order); and every server ranked on the bundled list
   *  (`bundled`), so its hits can be labelled. */
  private unseenToolListMatches(query: string): { none: string[]; bundled: string[] } {
    const servers = this.getProfiledActiveServers();
    const sources = new Map(servers.map((s) => [s.namespace, this.rankableTools(s).source]));
    const top = rankServers(
      query,
      servers.map((s) => this.rankableFor(s)),
    ).slice(0, ConnectServer.FIND_TOOL_UNSEEN_TOP);
    return {
      none: top.filter((r) => sources.get(r.namespace) === "none").map((r) => r.namespace),
      bundled: servers.filter((s) => sources.get(s.namespace) === "bundled").map((s) => s.namespace),
    };
  }

  private unseenToolListLine(query: string, namespaces: readonly string[]): string {
    const plural = namespaces.length > 1;
    const call = JSON.stringify({ intent: query });
    return `Not searched: ${namespaces.join(", ")} match${plural ? "" : "es"} this request by name or description, but ${plural ? "their tool lists are" : "its tool list is"} unknown until ${plural ? "they have" : "it has"} loaded once. mcp_connect_dispatch ${call} loads the best match and lists its tools.`;
  }

  // Pack suggestion. Surfaces recurring multi-server tool-call sequences from
  // the pack history, which persists across restarts (see persistence.ts).
  // Observation only — never activates anything. Ranked by frequency
  // primarily, with recency as a tiebreak so the hottest-most-recent pattern
  // sits at the top.
  private handleSuggest(): { content: Array<{ type: string; text: string }> } {
    const detected = this.packDetector.detectChains();
    if (detected.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No recurring multi-server patterns yet. Keep using tools across servers — once the same 2-3 server combination recurs in quick succession, it will show up here as a suggested pack.",
          },
        ],
      };
    }

    // Only packs activate can satisfy: every namespace must be in the
    // profiled active set (installed, enabled, profile-allowed). Pack history
    // persists across restarts and nothing prunes it, so a pack naming a
    // server since removed, disabled or profile-blocked would otherwise get
    // a "ready-to-run" call that activate refuses -- the same filter
    // discover's Recurring packs block applies.
    const installedNamespaces = new Set(this.getProfiledActiveServers().map((s) => s.namespace));
    const actionable = detected.filter((pack) => pack.namespaces.every((ns) => installedNamespaces.has(ns)));
    if (actionable.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No recurring multi-server patterns among the servers you can activate now. Earlier patterns name servers that are no longer installed, enabled, or allowed by this project's profile.",
          },
        ],
      };
    }

    // Rank by frequency (primary) then recency (secondary). Both matter:
    // a pattern that repeated 5 times hours ago still beats one that
    // repeated twice last minute, but at equal frequency fresher wins.
    const ranked = [...actionable].sort((a, b) => {
      if (b.frequency !== a.frequency) return b.frequency - a.frequency;
      return b.lastSeenAt - a.lastSeenAt;
    });

    const lines: string[] = [
      // Pack history carries across yaw-mcp restarts (see persistence.ts),
      // so "recurring" isn't scoped to the live process — don't over
      // -claim with "this session" here.
      `Detected ${ranked.length} recurring server pack${ranked.length === 1 ? "" : "s"}:\n`,
    ];
    for (const pack of ranked) {
      const nsList = pack.namespaces.join(", ");
      // A compact age, not raw seconds: pack history persists across restarts,
      // so "last seen" is routinely days old.
      const age = formatRelativeAge(Date.now() - pack.lastSeenAt);
      // Each pack carries its own ready-to-run call, as the suggest
      // description promises. `mcp_connect_activate` is the call for a
      // known namespace set; `dispatch` picks servers by intent, so pointing
      // at it here would make the model re-describe a set it already has.
      lines.push(
        `  {${nsList}} — seen ${pack.frequency} times (last ${age} ago); activate with ${activateServersCall(pack.namespaces)}`,
      );
    }

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  // Curated multi-server bundles. Static client-side data (see bundles.ts)
  // — no network call. `action=list` prints every bundle with a ready-to-
  // run `mcp_connect_activate` snippet; `action=match` cross-references
  // the installed server list and partitions into fully-ready vs
  // partially-installed so the caller only sees bundles that are actually
  // actionable with the servers in bundles.json.
  private handleBundles(action: "list" | "match"): { content: Array<{ type: string; text: string }> } {
    if (action === "list") {
      const lines: string[] = [`Curated server bundles (${CURATED_BUNDLES.length}):\n`];
      for (const bundle of CURATED_BUNDLES) {
        lines.push(`  ${bundle.id} — ${bundle.description}`);
        lines.push(`    servers: ${JSON.stringify(bundle.namespaces)}`);
        lines.push(`    activate: ${bundleActivateHint(bundle)}`);
      }
      lines.push("");
      lines.push(
        'Call mcp_connect_bundles with action="match" to filter these against the servers already in the user\'s bundles.json.',
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    // action === "match"
    const installedNamespaces = this.getProfiledActiveServers().map((s) => s.namespace);
    const { ready, partial } = matchBundles(installedNamespaces);

    if (ready.length === 0 && partial.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No curated bundles match your currently installed servers. Browse the catalog at https://yaw.sh/mcp/catalog/ and add what a bundle needs with `yaw-mcp add <slug>`, then re-run mcp_connect_bundles -- the new servers are picked up without a client restart.",
          },
        ],
      };
    }

    const lines: string[] = [];

    if (ready.length > 0) {
      lines.push("Bundles ready to activate now:");
      for (const bundle of ready) {
        lines.push(`  ${bundle.id} — ${bundle.description}`);
        lines.push(`    servers: ${JSON.stringify(bundle.namespaces)}`);
        lines.push(`    activate: ${bundleActivateHint(bundle)}`);
      }
    }

    if (partial.length > 0) {
      if (ready.length > 0) lines.push("");
      lines.push("Bundles partially installed:");
      for (const entry of partial) {
        const { bundle, have, missing } = entry;
        lines.push(`  ${bundle.id} — ${bundle.description}`);
        lines.push(`    have: ${have.join(", ")}`);
        // One line per REMEDY. `missing` is measured against the servers that
        // can load right now, so it also holds members that are in
        // bundles.json already -- and telling the user to `yaw-mcp add` one
        // of those is the wrong fix.
        const { notInstalled, disabled, blocked } = this.splitBundleMissing(missing);
        if (notInstalled.length > 0) {
          lines.push(
            `    missing: ${notInstalled.join(", ")} (add with: yaw-mcp add ${notInstalled.join(" && yaw-mcp add ")})`,
          );
        }
        if (disabled.length > 0) {
          lines.push(
            // One command per member, comma-listed: `enable` takes a single
            // namespace, and no joiner is shell-neutral (`&&` is a parse error
            // in Windows PowerShell 5.1, `;` is not a separator in cmd.exe).
            `    disabled: ${disabled.join(", ")} (installed; enable with: ${disabled.map((ns) => `yaw-mcp enable ${ns}`).join(", ")})`,
          );
        }
        if (blocked.length > 0) {
          lines.push(`    blocked: ${blocked.join(", ")} (installed; not allowed by the project profile in effect)`);
        }
      }
    }

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }

  /** Split a partial bundle's `missing` members by what would make each one
   *  available: the shared splitBundleMissing (bundles.ts, also used by
   *  `yaw-mcp bundles match`) over this session's configured servers.
   *  matchBundles / topPartialBundles are fed getProfiledActiveServers here,
   *  which is the "cannot load now" reading that function assumes. */
  private splitBundleMissing(missing: string[]): BundleMissingSplit {
    return splitBundleMissing(missing, this.config?.servers ?? []);
  }

  // Extract the semantic payload from a successful MCP tool result for use
  // as a step binding in exec pipelines. The MCP wire format wraps every
  // result in `{ content: [{type, text}, ...], isError? }`, but the exec
  // tool description promises `$ref` targets that behave like the tool's
  // actual output -- e.g. `a = gh_list_prs(); b = gh_get_pr(a[0].number)`.
  //
  // Rules, in order:
  //   1. Single text item whose text is valid JSON -> the parsed JSON value.
  //   2. Single text item (non-JSON) -> the raw text string.
  //   3. Everything else (multi-item, non-text, empty) -> the content array.
  //
  // Intentionally simple, and NOT loss-free. For a single text item the wire
  // wrapper is discarded, and rule 1 parses ANY valid JSON text, scalars
  // included: the text "42" binds the number 42, "true" a boolean, "null"
  // null, and an integer past 2^53 loses precision. The parsed value is all
  // exec keeps -- the `partial` / `steps` objects in its reply carry these
  // same values, not the wire content array.
  private static parseStepPayload(result: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  }): unknown {
    const content = result.content;
    if (!Array.isArray(content) || content.length !== 1) return content ?? [];
    const item = content[0];
    if (item.type !== "text" || typeof item.text !== "string") return content;
    try {
      return JSON.parse(item.text);
    } catch {
      return item.text;
    }
  }

  // Declarative pipeline executor. Runs N tool calls in order, binding
  // each output under the step's id (or positional index), and lets
  // later steps splice those outputs into their args via
  // `{"$ref": "<id>.path"}` markers. No eval, no expression language —
  // the only dynamic behavior is the ref resolver in exec-engine.ts.
  //
  // Failure model: any step error fails the whole exec. The caller gets
  // the failed step's id/index, the error string, and the outputs of
  // the steps that did complete so they can reason about how far the
  // pipeline got without re-running the good ones.
  //
  // Meta-tool calls are rejected: exec only routes to upstream tools,
  // because recursively dispatching meta-tools (exec inside exec,
  // activate from exec) would hide side-effects that belong at the
  // top level of the model's reasoning.
  private async handleExec(
    args: Record<string, unknown>,
    // The downstream request's abort signal, forwarded to each step so a
    // cancelled pipeline actually stops. Deliberately NOT the whole `ctx`:
    // see the step dispatch below for why exec withholds the progress half.
    signal?: AbortSignal,
    // The 2026-07-28 round this exec runs as, when it has one: the only thing
    // that can carry the pipeline's confirm-tier prompt there (confirmGate).
    inputLeg?: InputLeg,
  ): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }> {
    const validation = validateExecRequest(args);
    if (!validation.ok) {
      return {
        content: [{ type: "text", text: `exec: ${validation.message}` }],
        isError: true,
      };
    }

    // One entry per CALL SITE, in declared order: a `parallel` group is
    // flattened to its children (which carry `group`). `id` is always the
    // binding key here -- the explicit id, else the top-level index -- so every
    // stepBindingKey(step, i) below yields the right key whatever `i` is; with
    // no group the two indices are the same number anyway.
    const entries = args.steps as ExecEntry[];
    const steps = flattenExec(entries).map((c) => ({
      id: c.key,
      tool: c.step.tool,
      args: (c.step.args ?? {}) as Record<string, unknown>,
      pick: c.step.pick,
      forEach: c.step.forEach,
      group: c.group,
    }));
    const explicitReturn = typeof args.return === "string" ? args.return : undefined;

    // Whole-pipeline refusals, decided BEFORE step 0 fires a side effect.
    // The meta-tool and $ref checks used to be per-step inside the dispatch loop below, where
    // "before" only meant before the OFFENDING step: a one-character typo in
    // the second step of `create issue -> comment on it` still cost a filed
    // issue, and the usual reaction (fix the ref, re-run the exec) filed a
    // second one. Every producer key is known statically, so none of these
    // refusals needs anything to have run. Nothing has, so there is no partial output
    // to report and no idle tracking to settle on these paths.
    //
    // Meta-tools first, which is validateExecRefs' documented ORDERING
    // CONTRACT: what makes a meta-tool step illegal is the tool it names, not
    // its arguments, so a meta-tool step carrying a bad $ref must report the
    // meta-tool refusal rather than a ref error that sends the model off
    // fixing arguments for a call exec will never make.
    //
    // Meta-tools are callable by the client directly; routing them through
    // exec would let a step, say, deactivate the server another step is about
    // to use. Keep exec's surface narrowly proxy-only.
    //
    // Cast: META_TOOL_NAMES is a Set typed over the literal meta-tool names,
    // but step.tool is a user-supplied string. The cast widens `.has()` to
    // accept arbitrary strings without losing the runtime check.
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!(META_TOOL_NAMES as Set<string>).has(step.tool)) continue;
      const key = stepBindingKey(step, i);
      // Plain text, like the other preflight refusals, because the SHAPE is
      // the phase marker: `exec: ...` means nothing ran, while the
      // {ok, failedStep, error, partial} envelope means execution started and
      // `partial` holds what completed. That distinction is what tells a reader
      // whether a retry is free or can double a side effect, so a preflight
      // refusal must not borrow the envelope -- reporting `partial: {}` here
      // asserted the pipeline ran and completed nothing. This check used to sit
      // INSIDE the dispatch loop, where the envelope was right; hoisting it to a
      // pre-pass moved it across that boundary, and the shape moves with it.
      return {
        content: [
          {
            type: "text",
            text: `exec: step "${key}": meta-tool "${step.tool}" cannot be called from exec; call it directly`,
          },
        ],
        isError: true,
      };
    }
    // Input aliases next (#232): a step may name a tool by the bare upstream
    // name discover showed (puppeteer_navigate for the served
    // puppeteer_puppeteer_navigate). Rewrite each resolvable step to its wire
    // name BEFORE the deny pass, so every check below -- deny, spawn gate,
    // schema, pins, dispatch -- sees the name that will actually be called.
    // A name that resolves to nothing stays as typed: the pre-warm wait below
    // may still produce its route, and handleToolCall re-resolves every step
    // and is the authority. An ambiguous name is refused now, naming the
    // candidates, in the same plain-text preflight shape as its siblings.
    //
    // Blocked tools in the same closure, for the same reason and in the same
    // shape: a step naming a denied tool can never run, and finding that out
    // at step 4 costs the side effects of steps 1 through 3. Plain text,
    // because the SHAPE is the phase marker -- `exec: ...` means nothing ran,
    // while the {ok, failedStep, error, partial} envelope means execution
    // started. One closure because both passes run again after the pre-warm
    // wait below: a step whose alias only resolves once the sweep has learned
    // its server must meet the same deny preflight as every other step.
    const preflightStepNames = (): { content: Array<{ type: string; text: string }>; isError: true } | null => {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const resolved = this.resolveToolName(step.tool);
        // An alias never resolves to a meta-tool's name: resolveToolInput
        // leaves it unknown, as on every other entry point.
        if (resolved.kind === "route") {
          step.tool = resolved.wire;
        } else if (resolved.kind === "ambiguous") {
          const key = stepBindingKey(step, i);
          return {
            content: [
              {
                type: "text",
                text: `exec: step "${key}": ${ConnectServer.ambiguousToolText(step.tool, resolved.candidates)} No step ran.`,
              },
            ],
            isError: true,
          };
        }
      }
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        // Every tier that refuses outright, not the deny-list alone: an
        // allow-list miss and a read-only server's write tool are just as
        // knowable before step 0. A "pending" verdict (a dormant read-only
        // server) is not a refusal yet; the step's own gate decides it.
        const verdict = this.toolVerdictForWire(step.tool);
        if (!isRefusal(verdict)) continue;
        this.ledgerToolRefusal(step.tool, "exec", verdict);
        const key = stepBindingKey(step, i);
        const route = this.toolRoutes.get(step.tool);
        return {
          content: [
            {
              type: "text",
              text:
                verdict.kind === "blocked" || !route
                  ? `exec: step "${key}": tool "${step.tool}" is blocked by the "blockedTools" list in ${this.blockedToolsSource()}; no step ran.`
                  : `exec: step "${key}": ${toolRefusalReason(this.profile, route.namespace, route.originalName, verdict)} No step ran.`,
            },
          ],
          isError: true,
        };
      }
      // The server-policy half of handleToolCall's gate (toolRouteRefusal),
      // for a CONNECTED route: a server a reload has since blocked refuses
      // every call, and used to do so only when its step was reached. A
      // deferred route is left to the spawn-gate pass below, which says the
      // same thing in the words activation uses.
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const route = this.toolRoutes.get(step.tool);
        if (!route || route.deferred) continue;
        const serverRefusal = this.toolRouteRefusal(step.tool);
        if (!serverRefusal) continue;
        return {
          content: [{ type: "text", text: `exec: step "${stepBindingKey(step, i)}": ${serverRefusal} No step ran.` }],
          isError: true,
        };
      }
      return null;
    };
    const nameRefusal = preflightStepNames();
    if (nameRefusal) return nameRefusal;
    const refCheck = validateExecRefs(entries);
    if (!refCheck.ok) {
      // Same plain-text shape as the validateExecRequest refusal above: this
      // is preflight, so there is no failedStep to attribute and no partial
      // bindings map -- the message already names the offending step index.
      return {
        content: [{ type: "text", text: `exec: ${refCheck.message}` }],
        isError: true,
      };
    }

    // Fourth whole-pipeline refusal: a step on a DEFERRED route whose server
    // the spawn gate is going to refuse. Same reason as the three above -- the
    // answer is known before step 0, and finding it out at step 4 costs the
    // side effects of steps 1 through 3. Measured on a two-step pipeline whose
    // step 0 files an issue and whose step 1 named a below-floor server: the
    // refusal needed ZERO spawns to decide, and still cost a filed issue.
    //
    // WHY IT IS SAFE TO HOIST, which is the whole question. spawnGateRefusal's
    // three conditions -- disabled, project profile, YAW_MCP_MIN_COMPLIANCE --
    // are pure over `this.config`, `this.profile` and process.env. Nothing a
    // STEP can do moves them: meta-tools are refused from exec above, so no
    // step can activate, block, or re-grade anything; a step re-enters
    // handleToolCall under a proxied name, so it never runs the bundles.json
    // reload at the meta-tool boundary; and an upstream tool cannot reach this
    // process's env. The profile is read once, in start().
    //
    // The config is NOT fixed for the session, though. maybeReloadBundles
    // stats bundles.json at every meta-tool boundary and, when its
    // fingerprint has moved, re-reads it and re-overlays grades.json
    // (applyReloadedBundles). grades.json is not itself watched: a
    // `yaw-mcp audit` mid-session changes no verdict here until bundles.json
    // is next written or the client restarts. A CONCURRENT meta-tool call
    // from the client can land that reload between this pass and step N. So
    // this pass is a best-effort early
    // refusal, not the authority. The authority is the same gate re-run at the
    // step: runActivateOne calls spawnGateRefusal on every activation,
    // including the deferred lazy-activation a step triggers. A reload inside
    // the window can therefore cost a refusal here that step N would not have
    // hit, never a step that gets past the gate. Keep both checks: the
    // per-step one is not redundant with this one, and this pass's answer must
    // not be cached per namespace.
    //
    // Two neighbouring refusals are deliberately NOT hoisted:
    //
    //   * A step naming NO route at all stays lazy. The deferred set is built
    //     from a toolCache SNAPSHOT (getDeferredServers), so a step that
    //     activates a deferred server rebuilds routes and can add tools the
    //     snapshot never carried -- a later step may legitimately name one of
    //     them. That is the same staleness the re-snapshot in the dispatch
    //     loop below already handles in the shrink direction. Refusing it up
    //     front would turn a valid pipeline into a false refusal, which is a
    //     worse failure than the one being fixed.
    //   * The server CAP stays lazy too. Unlike the three gates above it is
    //     genuinely dynamic across a pipeline: an earlier step's activation
    //     fills a slot and an idle unload frees one, so a decision taken now
    //     describes a cap state step N will not be in.
    //
    // In today's build only the COMPLIANCE arm can actually fire here, because
    // a deferred route only exists for a server that already passed the other
    // two: getDeferredServers draws from getProfiledActiveServers, which
    // filters isActive and profileAllows. A disabled or blocked namespace has
    // no route to defer, so its step degrades to the lazy unknown-tool path
    // above. The shared gate is still what gets called -- one refusal string
    // per case, the same one runActivateOne emits -- so this stays correct if
    // that filtering ever moves.
    //
    // First, a step naming a tool with no route may name one the startup
    // pre-warm is still learning (a fresh install has no cache to route
    // from). Wait for it HERE -- after the refusals above, which decide from
    // the pipeline's shape alone and must not sit behind a 20 s wait -- and
    // before this pass, the first thing that reads toolRoutes. The pre-warm
    // rebuilds routes only when its whole sweep ends, so if the bound lapses
    // first, rebuild from what it has learned so far: each server it finished
    // is already in the tool cache the deferred routes derive from.
    //
    // Two things keep this from being a flat 20 s wait on every miss. The
    // routes are rebuilt FIRST, so a tool on a server the sweep has already
    // learned routes now instead of waiting on the servers it has not. And
    // the wait is taken only when the sweep could still produce the missing
    // route -- the name is prefixed by a namespace the pre-warm has yet to
    // learn (prewarmCouldRoute). A typo'd namespace, or a tool on a server
    // whose list is already known, has no route coming and used to block
    // for the full bound before failing with the same "Unknown tool".
    // A bare alias (#232) waits only when its upstream name happens to start
    // with a learning namespace (puppeteer_navigate does): an alias with no
    // such prefix cannot be told apart from a typo, and waiting on every
    // typo is the 20 s stall prewarmCouldRoute exists to avoid.
    if (this.startupPrewarm && steps.some((s) => !this.toolRoutes.has(s.tool))) {
      this.rebuildRoutes();
      // The rebuild can route an alias it could not resolve before.
      const rebuiltRefusal = preflightStepNames();
      if (rebuiltRefusal) return rebuiltRefusal;
      const unrouted = steps.filter((s) => !this.toolRoutes.has(s.tool)).map((s) => s.tool);
      if (unrouted.length > 0 && this.prewarmCouldRoute(unrouted)) {
        await this.settleStartupPrewarm(signal);
        if (signal?.aborted) {
          return { content: [{ type: "text", text: "exec: cancelled before step 0 ran." }], isError: true };
        }
        if (steps.some((s) => !this.toolRoutes.has(s.tool))) this.rebuildRoutes();
        const lateRefusal = preflightStepNames();
        if (lateRefusal) return lateRefusal;
      }
    }
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const route = this.toolRoutes.get(step.tool);
      if (!route?.deferred) continue;
      // A deferred route is built FROM a config entry, so a miss means the
      // route table is momentarily behind `this.config`: a reload adopts the
      // new config first and rebuilds the routes only at the end of
      // reconcileConfig, after the awaits in between (the teardown of changed
      // servers), so a concurrent exec can land there. There is nothing to apply a
      // policy to in that case, so fall through to the lazy path, which is
      // where the step would have gone anyway and which re-resolves everything
      // at dispatch time.
      const serverConfig = this.config?.servers.find((sc) => sc.namespace === route.namespace);
      if (!serverConfig) continue;
      const gateRefusal = this.spawnGateRefusal(serverConfig, "activate");
      if (!gateRefusal) continue;
      this.ledgerSpawnRefusal(serverConfig, "exec", route.originalName);
      const key = stepBindingKey(step, i);
      // Plain text, like all three siblings: the SHAPE is the phase marker.
      // The gate's own sentence is appended verbatim rather than reworded,
      // because it is the one that names the fix.
      return {
        content: [
          {
            type: "text",
            text: `exec: step "${key}": tool "${step.tool}" cannot be loaded; no step ran. ${gateRefusal}`,
          },
        ],
        isError: true,
      };
    }

    // Fifth whole-pipeline refusal: a step whose arguments do not fit its
    // tool's input schema -- a required property missing, or a key the schema
    // does not list (a live run sent npm_downloads "package" where the schema
    // says "name"; the upstream answered -32602 only after the earlier steps
    // had run). Checked against the schema of a CONNECTED tool only: a
    // deferred route carries the permissive placeholder schema, and a step
    // with no route yet resolves later, so both forward unchanged, as does a
    // step whose whole args is a $ref (its keys are not known until it runs).
    // A $ref VALUE is fine: the key is present either way. checkToolArgs owns
    // what counts as a mismatch, including when extra keys are allowed.
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const route = this.toolRoutes.get(step.tool);
      if (!route || route.deferred || isRefNode(step.args)) continue;
      const tool = this.connections.get(route.namespace)?.tools.find((t) => t.name === route.originalName);
      if (!tool) continue;
      const mismatch = checkToolArgs(tool.inputSchema, step.args);
      if (!mismatch) continue;
      const key = stepBindingKey(step, i);
      const parts: string[] = [];
      if (mismatch.missing.length > 0) parts.push(`Missing required: ${mismatch.missing.join(", ")}.`);
      if (mismatch.unknown.length > 0) {
        const listed = mismatch.unknown.map((u) =>
          u.suggestion ? `${u.key} (did you mean "${u.suggestion}"?)` : u.key,
        );
        parts.push(`Not in the schema: ${listed.join(", ")}.`);
      }
      // Plain text, like the other preflight refusals: nothing ran.
      return {
        content: [
          {
            type: "text",
            text: `exec: step "${key}": the arguments do not fit "${step.tool}"; no step ran. ${parts.join(" ")} Expected: ${formatToolSignature(step.tool, tool.inputSchema, Number.POSITIVE_INFINITY)}`,
          },
        ],
        isError: true,
      };
    }

    // Sixth, and the only one about a ref's SHAPE: a `<id>[structured]` ref
    // whose path the producer's outputSchema proves absent. Only a CONNECTED
    // producer advertises a schema, and only provable absence refuses
    // (checkRefAgainstSchema); everything else is "unverified" and left to
    // run time. A forEach producer binds an array of outputs the schema does
    // not describe, and `$item` is a value, not a tool result, so both are
    // unverified too. The verdicts double as the dry-run plan's `refs`.
    const producers = new Map(steps.map((s, i) => [stepBindingKey(s, i), s]));
    const refChecks = new Map<string, Array<{ ref: string; check: "ok" | "unverified" }>>();
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const key = stepBindingKey(step, i);
      const checks: Array<{ ref: string; check: "ok" | "unverified" }> = [];
      for (const raw of collectRefs({ forEach: step.forEach, args: step.args })) {
        const parsed = parseRef(raw);
        const producer = parsed && typeof parsed.tokens[0] === "string" ? producers.get(parsed.tokens[0]) : undefined;
        const route = producer && !producer.forEach ? this.toolRoutes.get(producer.tool) : undefined;
        const tool =
          parsed?.view === "structured" && route && !route.deferred
            ? this.connections.get(route.namespace)?.tools.find((t) => t.name === route.originalName)
            : undefined;
        const verdict = tool?.outputSchema
          ? checkRefAgainstSchema(tool.outputSchema, parsed?.tokens.slice(1) ?? [], parsed?.dotText.slice(1))
          : ({ check: "unverified" } as const);
        if (verdict.check === "missing") {
          return {
            content: [
              {
                type: "text",
                text: `exec: step "${key}": $ref "${raw}": "${verdict.segment}" is not in "${producer?.tool}"'s output schema; no step ran.`,
              },
            ],
            isError: true,
          };
        }
        checks.push({ ref: raw, check: verdict.check });
      }
      refChecks.set(key, checks);
    }

    // `dryRun: true` stops here: every refusal above is the one a real run
    // gives, because it IS the real run's preflight, and nothing below this
    // line has happened -- no call, no activation, no pin, no learning.
    // "unrouted" is not a refusal, for the reason the spawn-gate pass gives:
    // an earlier step can load the server that carries the tool.
    if (args.dryRun === true) {
      const plan = steps.map((step, i) => {
        const route = this.toolRoutes.get(step.tool);
        return {
          step: stepBindingKey(step, i),
          tool: step.tool,
          ...(route ? { server: route.namespace } : {}),
          state: !route ? "unrouted" : route.deferred ? "deferred" : "loaded",
          ...(step.group !== undefined ? { group: step.group } : {}),
          ...(step.forEach ? { forEach: step.forEach.$ref } : {}),
          ...(step.pick ? { pick: step.pick } : {}),
          refs: refChecks.get(stepBindingKey(step, i)) ?? [],
        };
      });
      const body = {
        ok: true,
        dryRun: true,
        plan,
        // `static` counts the calls known now; each forEach adds up to
        // MAX_EXEC_FANOUT more, decided when its array resolves.
        calls: {
          static: steps.filter((s) => !s.forEach).length,
          forEach: steps.filter((s) => s.forEach).length,
          max: MAX_EXEC_CALLS,
        },
      };
      return { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] };
    }

    // The confirm tier, asked ONCE for the whole pipeline and before step 0:
    // a question raised between two steps could only be refused after the
    // earlier ones had already run. Every step whose need is knowable now is
    // on the one prompt -- a connected server's destructiveHint tools, and
    // any `confirmTools` match. A step whose need only appears mid-pipeline
    // (its server loads at an earlier step) is refused at that step's own
    // gate instead; `confirmed` is what tells the steps apart.
    const confirmed = new Set<string>();
    const confirmItems: ConfirmItem[] = [];
    for (const step of steps) {
      const route = this.toolRoutes.get(step.tool);
      if (!route || confirmItems.some((c) => c.wire === step.tool)) continue;
      const verdict = this.toolVerdictForWire(step.tool);
      if (verdict.kind !== "confirm") continue;
      confirmItems.push({
        wire: step.tool,
        namespace: route.namespace,
        toolName: route.originalName,
        why: verdict.why,
      });
    }
    if (confirmItems.length > 0) {
      const refusal = await this.confirmGate(confirmItems, { steps: args.steps }, inputLeg, true);
      if (refusal) {
        // Plain text with the `exec:` lead, like every preflight refusal.
        return {
          content: [
            { type: "text", text: `exec: ${refusal.content[0]?.text ?? "confirmation refused."} No step ran.` },
          ],
          isError: true,
        };
      }
      for (const item of confirmItems) confirmed.add(item.wire);
    }

    // Two views of every step's output. `bindings` is what later steps' $refs
    // resolve against: the body as the upstream sent it (stepContent), so a
    // ref to a field the pruner drops (an empty array, a null) or a tail the
    // size cap cuts still reads the real value. `echoed` is the pruned and
    // capped body, and is what the reply carries as `result`, `steps` and
    // `partial` -- the prune and the cap exist to spend fewer of the reader's
    // tokens, and a $ref target is read by the next step, not by the reader.
    const bindings: Record<string, unknown> = {};
    const echoed: Record<string, unknown> = {};
    const stepKeys: string[] = [];
    // stepKey -> namespace, built as steps run, so a failing step can
    // attribute cascading blame to the upstream steps it consumed via $ref.
    const stepNamespaces = new Map<string, string>();
    // Every namespace this pipeline actually dispatched to. The steps run
    // with deferIdleTracking, so the idle reaper is fed ONCE for the whole
    // exec (below) instead of once per step -- otherwise a 10-step pipeline
    // on A ages every other connected server by 10 calls and can evict one
    // a later step in this same pipeline was about to use.
    const touchedNamespaces = new Set<string>();
    // Namespaces PINNED for the pipeline's lifetime. Deferring this exec's
    // own idle tick only stops the pipeline aging its own servers; BETWEEN
    // two steps it has no call in flight at all, so a concurrent tool call
    // completing mid-pipeline ticks the reaper and can disconnect a server
    // the next step is about to use. The reaper (and explicit deactivate)
    // both skip any namespace with a non-zero inflightCalls entry, so
    // holding one per reachable namespace IS the pin. Released in
    // settleIdleTracking, which every exit from this method runs.
    const pinned = new Set<string>();
    const pinNamespace = (ns: string): void => {
      if (pinned.has(ns)) return;
      pinned.add(ns);
      this.inflightCalls.set(ns, (this.inflightCalls.get(ns) ?? 0) + 1);
    };
    const releasePins = (): void => {
      for (const ns of pinned) {
        const remaining = (this.inflightCalls.get(ns) ?? 1) - 1;
        if (remaining > 0) this.inflightCalls.set(ns, remaining);
        else this.inflightCalls.delete(ns);
      }
      pinned.clear();
    };
    const settleIdleTracking = async (): Promise<void> => {
      // Pins go first: the tick below is the pipeline's ONE idle tick, and
      // the namespaces it names are reset to zero idle by it anyway, so
      // holding the pins across it would only mask an unrelated reap.
      releasePins();
      if (touchedNamespaces.size === 0) return;
      const used = [...touchedNamespaces];
      touchedNamespaces.clear();
      await this.trackUsageForNamespaces(used);
    };

    // Pin what the pipeline can already see. A step whose tool has no route
    // yet (a deferred server an EARLIER step activates) is pinned as it
    // resolves, below.
    for (const step of steps) {
      const ns = this.toolRoutes.get(step.tool)?.namespace;
      if (ns) pinNamespace(ns);
    }

    // Third view, read only by `<id>[structured]` refs and `[structured]`
    // pick paths: each step's structuredContent, verbatim. Never echoed whole.
    const structured: Record<string, unknown> = {};
    // Upstream calls dispatched so far, fan-out included (MAX_EXEC_CALLS).
    let callsMade = 0;
    const concurrency = resolveExecConcurrency(process.env.YAW_MCP_EXEC_CONCURRENCY);
    type Step = (typeof steps)[number];
    type CallOutcome =
      | { ok: true; payload: unknown; echo: unknown; structured: unknown }
      | { ok: false; error: string };

    // The one failure reply of a pipeline that has started. `extra` is only
    // ever the fan-out detail (`alsoFailed`, `fanout`), appended after the
    // four keys every failure has always carried.
    const failure = async (key: string, error: string, extra: Record<string, unknown> = {}) => {
      await settleIdleTracking();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: false, failedStep: key, error, partial: echoed, ...extra }, null, 2),
          },
        ],
        isError: true as const,
      };
    };
    // What the reply carries for one output: the pruned/capped copy, or with
    // `pick` the chosen fields of the FULL output. The pick reads the full
    // output so a field the cap cut is still reachable, which is also why a
    // pick that comes out larger than the cap falls back to the capped copy:
    // projection is for sending less, never a way around the ceiling.
    const echoOf = (step: Step, outcome: CallOutcome & { ok: true }): unknown => {
      if (!step.pick) return outcome.echo;
      const picked = projectPick(outcome.payload, step.pick, outcome.structured);
      const cap = resolveMaxResultBytes();
      return cap > 0 && serializedBytes(picked) > cap ? outcome.echo : picked;
    };

    // Resolve one call's args. `scope` is the bindings map, plus `$item` /
    // `$index` for a forEach call.
    const resolveStepArgs = (
      step: Step,
      key: string,
      scope: Record<string, unknown>,
    ): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } => {
      // Resolve $ref markers against the running bindings map BEFORE the
      // tool call goes out, so the upstream sees a concrete args object.
      try {
        const resolved = resolveArgs(step.args, scope, structured);
        // validateExecRequest already ensured step.args is an object,
        // and resolveArgs only produces non-object values when the ENTIRE
        // args is itself a $ref node — which is legal (a step can take
        // its full args from a prior step) but must still be an object.
        if (resolved === null || typeof resolved !== "object" || Array.isArray(resolved)) {
          return { ok: false, error: `step "${key}": resolved args are not an object (${typeof resolved})` };
        }
        return { ok: true, args: resolved as Record<string, unknown> };
      } catch (err) {
        const msg = err instanceof RefError ? err.message : err instanceof Error ? err.message : String(err);
        return { ok: false, error: `step "${key}": ${msg}` };
      }
    };

    // One upstream call, with its learning booked. Every call exec makes goes
    // through here, sequential or fanned out. A throw from handleToolCall
    // propagates; the caller settles idle tracking before rethrowing.
    const dispatchCall = async (
      step: Step,
      key: string,
      resolvedArgs: Record<string, unknown>,
    ): Promise<CallOutcome> => {
      callsMade++;

      // Dispatch through the same handleToolCall path that normal
      // tool-calls use. This reuses the auto-reconnect, deferred-route,
      // and pack-detector logic so exec steps behave identically to
      // direct calls — the caller pays no per-step cost in surprises.
      //
      // The progress half of `ctx` is still withheld so exec steps don't
      // fight for the top-level progress token; the exec itself emits no
      // progress. The SIGNAL is forwarded, though: that reasoning was only
      // ever about the token, and without it a cancelled pipeline kept
      // dispatching its remaining steps. Passing an object carrying nothing
      // but `signal` keeps the old behaviour exactly -- createProgressReporter
      // returns its no-op when there is no token and no notify.
      // Step-level (process) reward: defer the proxy path's learning signal
      // and attribute credit per step here, using the $ref dependency graph
      // so a step that fails on bad INPUT it consumed from an upstream step
      // shares the blame rather than sinking the upstream alone.
      // Snapshot the route map for THIS step before the lookup, and use
      // the snapshot for the call's blame attribution -- the same
      // discipline handleToolCall documents at its entry. Per-step (not
      // per-exec): an earlier step can legitimately rebuild routes by
      // activating a deferred server, so the next step must re-snapshot
      // rather than reuse a map captured before the pipeline started.
      const routes = this.toolRoutes;
      const stepNs = routes.get(step.tool)?.namespace;
      if (stepNs) {
        stepNamespaces.set(key, stepNs);
        touchedNamespaces.add(stepNs);
        // Pin a namespace whose route only appeared during this pipeline
        // (an earlier step activated a deferred server); the up-front pass
        // could not see it. No-op when it is already pinned.
        pinNamespace(stepNs);
      }
      let stepResult: Awaited<ReturnType<ConnectServer["handleToolCall"]>>;
      try {
        stepResult = await this.handleToolCall(
          step.tool,
          resolvedArgs,
          { mcpReq: { signal } },
          {
            deferLearning: true,
            deferIdleTracking: true,
            confirmed,
          },
        );
      } catch (err) {
        // Every ordinary exit from this method settles idle tracking (and
        // with it releases the pins). An unexpected throw must not be the
        // one path that leaves them held for the rest of the session, which
        // would make the reaper skip these namespaces forever.
        await settleIdleTracking();
        throw err;
      }

      if (stepResult.isError) {
        const errText = stepResult.content?.[0]?.text ?? "unknown error";
        // Internal routing/cache faults (stale toolCache, dropped connection,
        // failed auto-reconnect, unknown tool, failed deferred load) are NOT
        // the upstream's failure, so don't penalize the namespace's
        // reliability for them. Checked structurally (the brand the fault
        // emitters attach), not by text -- an upstream error that happens to
        // contain a marker phrase must still count against the upstream.
        const routingFault = isRoutingFaultResult(stepResult);
        // A cancelled step is the same non-observation as in handleToolCall:
        // exec forwards the downstream signal, so aborting a pipeline rejects
        // its in-flight step, and blaming the server for a call the user
        // withdrew would dock a healthy namespace on every cancel.
        const stepCancelled = isCancelledResult(stepResult);
        if (stepNs && !routingFault && !stepCancelled) {
          // Invalid-params is recognized either by the transport-level code
          // tag ("[code=-32602]") OR by classifyError on a structured isError
          // body (the common MCP self-validation pattern, which carries no
          // code tag). When the failing step consumed $ref data from earlier
          // steps, the bad input likely came from a producer — split the blame
          // instead of full-blaming this server. Other errors are this
          // server's own failure (0.0).
          const inputShaped = errText.includes("[code=-32602]") || classifyError(errText) === "validation_error";
          // A forEach call's `$item` came from the step's forEach source, so
          // that producer stands in for it.
          const deps = step.forEach
            ? collectRefDeps([step.args, step.forEach]).filter((d) => d !== FOREACH_ITEM && d !== FOREACH_INDEX)
            : collectRefDeps(step.args);
          if (inputShaped && deps.length > 0) {
            // The consumer failed and was never booked, so record its half
            // credit as a fresh dispatch. Each producer, however, ALREADY
            // booked its own dispatch when its step succeeded (recordOutcome
            // below) — booking it again here would double-count one real
            // dispatch (dispatched=2). Dock its earned credit with a
            // delta-only adjustment instead, leaving the dispatch count intact.
            this.learning.recordOutcome(stepNs, 0.5);
            for (const dep of deps) {
              const depNs = stepNamespaces.get(dep);
              if (depNs) this.learning.adjustSucceeded(depNs, -0.5);
            }
          } else {
            this.learning.recordOutcome(stepNs, 0);
          }
          this.scheduleStateSave();
          // Same reason the proxy path invalidates after its own
          // recordOutcome: discover renders `usage:` / `reliability:` lines
          // straight off these counters, and the discover cache key doesn't
          // see them -- so without this a discover inside the 3s TTL replays
          // the pre-failure numbers for the server that just failed.
          this.invalidateDiscoverCache();
        }
        return { ok: false, error: errText };
      }

      if (stepNs) {
        // Grade the success the same way the proxy path does -- an empty or
        // error-shaped 200 must not bank full 1.0 credit just because it
        // wasn't flagged isError.
        this.learning.recordOutcome(stepNs, computeOutcomeReward(stepResult));
        this.scheduleStateSave();
        // The counters discover renders moved; drop the memo (see the
        // failure branch above and the proxy path's own invalidation).
        this.invalidateDiscoverCache();
      }
      return {
        ok: true,
        payload: ConnectServer.parseStepPayload({ content: stepResult.stepContent ?? stepResult.content }),
        echo: ConnectServer.parseStepPayload(stepResult),
        // Rides the result object at runtime (see the prune pass in
        // handleToolCall); kept verbatim, whatever its shape.
        structured: (stepResult as { structuredContent?: unknown }).structuredContent,
      };
    };

    // A pool result that is not a completed call: the reason, in the words the
    // failure reply uses. `threw` never reaches here (it is rethrown).
    const CANCELLED = "exec: cancelled before this call ran";
    const runCalls = async (tasks: Array<() => Promise<CallOutcome>>) => {
      const results = await runPool(
        tasks,
        concurrency,
        (r) => !r.ok,
        () => signal?.aborted === true,
      );
      const thrown = results.find((r) => r.state === "threw");
      if (thrown?.state === "threw") {
        // Every ordinary exit from this method settles idle tracking (and
        // with it releases the pins). An unexpected throw must not be the
        // one path that leaves them held for the rest of the session, which
        // would make the reaper skip these namespaces forever. The pool has
        // already let the calls in flight beside it settle.
        await settleIdleTracking();
        throw thrown.error;
      }
      return results.map((r) => (r.state === "done" ? r.value : null));
    };

    for (let i = 0; i < steps.length; ) {
      const step = steps[i];
      const key = stepBindingKey(step, i);

      if (step.group !== undefined) {
        // A `parallel` group: every child's args are resolved before any child
        // is called, so a bad ref costs no call; the children then run
        // together and bind in DECLARED order, whatever order they finish in.
        const members: Array<{ step: Step; key: string }> = [];
        for (; i < steps.length && steps[i].group === step.group; i++) {
          members.push({ step: steps[i], key: stepBindingKey(steps[i], i) });
        }
        const resolved = members.map((m) => resolveStepArgs(m.step, m.key, bindings));
        for (let m = 0; m < members.length; m++) {
          const r = resolved[m];
          if (!r.ok) return failure(members[m].key, r.error);
        }
        if (callsMade + members.length > MAX_EXEC_CALLS) {
          return failure(key, `step "${key}": the group would pass the ${MAX_EXEC_CALLS}-call limit of one exec`);
        }
        const outcomes = await runCalls(
          members.map(
            (m, n) => () => dispatchCall(m.step, m.key, (resolved[n] as { args: Record<string, unknown> }).args),
          ),
        );
        const failed: Array<{ step: string; error: string }> = [];
        const notRun: string[] = [];
        for (let m = 0; m < members.length; m++) {
          const outcome = outcomes[m];
          const member = members[m];
          if (outcome?.ok) {
            // Completed siblings of a failed child stay in `partial`: their
            // side effects happened.
            stepKeys.push(member.key);
            bindings[member.key] = outcome.payload;
            if (outcome.structured !== undefined) structured[member.key] = outcome.structured;
            echoed[member.key] = echoOf(member.step, outcome);
          } else if (outcome) {
            failed.push({ step: member.key, error: outcome.error });
          } else {
            notRun.push(member.key);
          }
        }
        if (failed.length > 0 || notRun.length > 0) {
          // `failedStep` is the first failed child as declared. `notRun` names
          // the children never launched -- after that failure, or after a
          // cancel -- so the reply accounts for every child of the group.
          return failure(failed[0]?.step ?? notRun[0], failed[0]?.error ?? CANCELLED, {
            ...(failed.length > 1 ? { alsoFailed: failed.slice(1) } : {}),
            ...(notRun.length > 0 ? { notRun } : {}),
          });
        }
        continue;
      }
      i++;

      if (step.forEach) {
        // One call per element of the array the forEach ref names. Everything
        // that can be decided before the first call is: the array, the caps,
        // and every item's args -- so a ref that fails on item 5 costs none
        // of items 0 to 4.
        const ref = step.forEach.$ref;
        let items: unknown;
        try {
          items = resolveRef(ref, bindings, structured);
        } catch (err) {
          return failure(key, `step "${key}": ${err instanceof Error ? err.message : String(err)}`);
        }
        if (!Array.isArray(items)) {
          return failure(
            key,
            `step "${key}": forEach $ref "${ref}" is not an array (${items === null ? "null" : typeof items})`,
          );
        }
        if (items.length > MAX_EXEC_FANOUT) {
          return failure(
            key,
            `step "${key}": forEach over ${items.length} ${items.length === 1 ? "item" : "items"}; max is ${MAX_EXEC_FANOUT}. No call of this step ran.`,
          );
        }
        if (callsMade + items.length > MAX_EXEC_CALLS) {
          return failure(
            key,
            `step "${key}": forEach over ${items.length} ${items.length === 1 ? "item" : "items"} would pass the ${MAX_EXEC_CALLS}-call limit of one exec. No call of this step ran.`,
          );
        }
        const resolved = items.map((item, n) =>
          resolveStepArgs(step, key, { ...bindings, [FOREACH_ITEM]: item, [FOREACH_INDEX]: n }),
        );
        const bad = resolved.findIndex((r) => !r.ok);
        if (bad !== -1) {
          return failure(key, `${(resolved[bad] as { error: string }).error} (item ${bad}). No call of this step ran.`);
        }
        const outcomes = await runCalls(
          resolved.map((r) => () => dispatchCall(step, key, (r as { args: Record<string, unknown> }).args)),
        );
        if (outcomes.some((o) => !o?.ok)) {
          // The step did not complete, so it is absent from `partial`; the
          // items that DID complete are reported under `fanout`, because their
          // side effects happened and a blind re-run would repeat them.
          const done: Record<string, unknown> = {};
          const failedItems: number[] = [];
          const notRun: number[] = [];
          outcomes.forEach((o, n) => {
            if (o === null) notRun.push(n);
            else if (o.ok) done[String(n)] = echoOf(step, o);
            else failedItems.push(n);
          });
          const first = outcomes.find((o) => o !== null && !o.ok) as { error: string } | undefined;
          return failure(key, first ? first.error : CANCELLED, {
            fanout: { step: key, total: items.length, done, failed: failedItems, notRun },
          });
        }
        const completed = outcomes as Array<CallOutcome & { ok: true }>;
        stepKeys.push(key);
        bindings[key] = completed.map((o) => o.payload);
        // Per-item structuredContent, index-aligned; bound only when some
        // item sent one, so `[structured]` on a text-only step still says so.
        if (completed.some((o) => o.structured !== undefined)) structured[key] = completed.map((o) => o.structured);
        echoed[key] = completed.map((o) => echoOf(step, o));
        continue;
      }

      stepKeys.push(key);
      const resolved = resolveStepArgs(step, key, bindings);
      if (!resolved.ok) return failure(key, resolved.error);
      let outcome: CallOutcome;
      try {
        outcome = await dispatchCall(step, key, resolved.args);
      } catch (err) {
        // Same guarantee as runCalls gives the fan-out paths: a throw must
        // not leave the pins held.
        await settleIdleTracking();
        throw err;
      }
      if (!outcome.ok) return failure(key, outcome.error);
      bindings[key] = outcome.payload;
      if (outcome.structured !== undefined) structured[key] = outcome.structured;
      echoed[key] = echoOf(step, outcome);
    }

    const returnKey = explicitReturn ?? stepKeys[stepKeys.length - 1];
    const finalResult = echoed[returnKey];

    // One idle tick for the whole pipeline, after the last step, and the
    // point at which the namespace pins taken above are released. The
    // deferral alone only guarantees the pipeline never ticks the reaper
    // ITSELF; the pins are what stop a CONCURRENT call's tick unloading a
    // server between two steps of this exec.
    await settleIdleTracking();

    // An EXPLICIT `return` is the caller telling us which output it wants,
    // and echoing `steps` anyway hands back everything it just said it did
    // not -- plus a verbatim second copy of the value it did. The tool exists
    // to spend fewer tokens than the equivalent back-to-back calls; on the
    // documented example (`a = gh_list_prs(); b = gh_get_pr(a[0].number);
    // return b`) it was returning the whole PR list and `b` twice.
    //
    // Dropping them UNCONDITIONALLY was wrong, and the reason is in this same
    // file. exec declares idempotentHint:false, and the preflight hoist exists
    // precisely because step 0 can FILE AN ISSUE -- its test says re-running
    // "files a second one". So on `a = create_issue(); b = comment(a.number);
    // return b`, discarding `a` destroys the new issue's number and URL, and
    // the recovery this comment used to suggest -- re-run naming a different
    // `return` -- is the one action the rest of the file treats as a hazard.
    //
    // Size separates the two cases, and separates them cleanly: the bindings a
    // caller cannot reconstruct are small (an id, a URL, a status), while the
    // ones worth not replaying are large (the 200-element list the caller
    // wanted one element of). So keep every intermediate while the whole set
    // is small, and fall back to names only once echoing it is the cost this
    // change was made to avoid. `stepKeys` is present on both explicit-return
    // shapes, so "which steps ran" never depends on the size.
    //
    // Measured over the bindings that would actually be DROPPED, not over all
    // of them. The returned value rides in `result` either way, so counting it
    // buys nothing and actively breaks the case this budget exists for: on
    // `a = create_issue(); b = fetch_big(a.id); return b`, a large `b` pushed
    // the total over the ceiling and took the tiny, irreplaceable `a` with it
    // -- 5,067 bytes measured to discard 51 bytes of issue number, while `b`
    // was transmitted regardless. The cost being avoided is the EXTRA payload
    // of echoing what the caller skipped, so that is what gets weighed.
    //
    // And `skipped` is what gets echoed, too: under an explicit `return`,
    // `steps` holds every binding EXCEPT the returned one, which is already
    // in `result`. Echoing all of `echoed` here sent that value twice.
    // `stepKeys` still names the returned step.
    const skipped = Object.fromEntries(Object.entries(echoed).filter(([k]) => k !== returnKey));
    const body = !explicitReturn
      ? { ok: true, result: finalResult, steps: echoed }
      : // serializedBytes, not JSON.stringify(...).length: the budget is in
        // BYTES, and a UTF-16 length undercounts CJK or emoji-heavy step
        // output by up to 3x. An unserializable set measures as Infinity and
        // falls back to names only.
        serializedBytes(skipped) > EXEC_ECHO_BUDGET_BYTES
        ? { ok: true, result: finalResult, stepKeys }
        : { ok: true, result: finalResult, stepKeys, steps: skipped };

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(body, null, 2),
        },
      ],
    };
  }

  async shutdown(): Promise<void> {
    log("info", "Shutting down yaw-mcp");

    // Latch FIRST: activateOne refuses from here on, runActivateOne refuses
    // to start another attempt (its retry, an elicitation re-entry), and it
    // closes any handshake that resolves after this instead of registering
    // it, so nothing new can land in this.connections behind the teardown
    // below.
    this.shuttingDown = true;

    // Close any masked-entry page still listening. Its prompt resolves
    // "closed" at once instead of holding an activation open until the page's
    // TTL -- which the bounded drain below would not wait for anyway -- and
    // under oam, whose http.Server has no unref(), a listener left open would
    // keep the process alive.
    for (const page of this.secretEntryPages) page.close();
    // And the 2026-07-28 prompts no retry has redeemed: their pages just
    // closed, and their drop timers are the last thing referring to them.
    for (const ask of [...this.secretAsks.values()]) this.dropSecretAsk(ask);

    // Flush any pending state save before we stop accepting writes.
    // Cancels the debounce timer so no stale snapshot writes after.
    if (this.stateSaveTimer) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = null;
    }
    if (this.persistenceReady) {
      await this.flushStateSave();
    }

    // Drain activations that were already past the gate when we latched.
    // start()'s fire-and-forget prewarm can have several children mid-
    // handshake. One that resolves inside this window is closed by
    // runActivateOne's post-handshake shuttingDown gate (it never reaches
    // this.connections), and the drain is what gives that close time to run
    // before index.ts exits the process; one that resolves AFTER the window
    // takes the same gate, so a late handshake can no longer register into
    // the map cleared below and leak a live child.
    //
    // BOUNDED, deliberately. A single runActivateOne can burn a 15s connect
    // timeout (upstream.ts) retried once, plus a 60s elicitInput round-trip
    // — an unbounded await here outlives runShutdown's 10s force-exit timer
    // (SHUTDOWN_FORCE_EXIT_MS, shutdown-triggers.ts), so a SIGTERM landing on
    // a cold npx handshake would sit for 10s and then
    // exit(1) instead of exiting 0 promptly. 2s is what we can spend and
    // still finish: the downstream close is quick, and the disconnects
    // below race the SDK's stdio close timers (2s, twice), which leaves ~4s
    // of headroom under the 10s cap. Anything an activation needs beyond 2s was
    // never going to fit under that cap anyway, so waiting for it only buys
    // a forced exit(1).
    if (this.activationInflight.size > 0) {
      log("info", "Waiting for in-flight activations before teardown", { count: this.activationInflight.size });
      const drained = await settledWithin(
        Promise.allSettled([...this.activationInflight.values()]),
        ConnectServer.SHUTDOWN_DRAIN_MS,
      );
      if (!drained) {
        log("warn", "In-flight activations did not settle in time — tearing down anyway", {
          budgetMs: ConnectServer.SHUTDOWN_DRAIN_MS,
          count: this.activationInflight.size,
        });
      }
    }

    // An activation that landed during the drain calls scheduleStateSave()
    // for its freshly learned tool list, which re-arms the debounce timer we
    // cleared above — and that timer is unref'd, so it never fires before
    // the process exits. Flush once more when the drain re-armed it, so
    // bounding the drain cannot cost state the pre-drain flush would have
    // banked.
    if (this.stateSaveTimer) {
      clearTimeout(this.stateSaveTimer);
      this.stateSaveTimer = null;
      if (this.persistenceReady) await this.flushStateSave();
    }
    // Close the save path for good. Anything that lands from here on -- a
    // fire-and-forget refineRewardInBackground resolving late, a tool call an
    // embedded host lets finish after shutdown -- would otherwise re-arm the
    // debounce and write state.json AFTER the final flush above. In the CLI
    // process exit masks that; in an embedded or test host nothing does.
    this.persistenceReady = false;

    // Let the call ledger finish what it has queued, briefly: the lines are
    // already on their way, and a stuck disk must not hold up the exit.
    await settledWithin(
      Promise.resolve().then(() => this.ledger.flush()),
      ConnectServer.LEDGER_FLUSH_MS,
    );

    // Close the downstream face BEFORE the upstream teardown below: closing
    // it answers any open 2026-07-28 subscriptions/listen with its graceful
    // close result, and the staged upstream closes can take most of
    // runShutdown's 10s force-exit budget (SHUTDOWN_FORCE_EXIT_MS). A host
    // that never served (tests, an embedder that skipped start()) closes the
    // instance it holds.
    if (this.stdioHandle) await this.stdioHandle.close();
    else await this.server.close();

    // Disconnect all upstreams
    const disconnects = Array.from(this.connections.values()).map((conn) => disconnectFromUpstream(conn));
    await Promise.allSettled(disconnects);
    this.connections.clear();
    // Drop session-elicited credentials, as the field's contract promises:
    // plaintext the user typed must not sit in this process's memory past the
    // session it was typed for.
    //
    // This is hygiene, NOT a reset for reuse -- a ConnectServer is
    // single-use. `shuttingDown` is latched above and nothing ever clears it
    // (activateOne refuses from here on, permanently), and the downstream face
    // was closed above. The other session-lifecycle fields (sessionActivated,
    // toolFilters, idleCallCounts, toolCache, and the ask counters and
    // latches credentialPrompts, vaultPassphrasePrompts and
    // vaultPassphraseElicited -- counts and booleans, no plaintext) are
    // deliberately left as they are: clearing them would advertise a
    // second-session path that the permanent latch and the closed transport
    // cannot actually deliver. An embedded or test host that wants another
    // session constructs another ConnectServer.
    this.elicitedEnv.clear();
    this.credentialElicited.clear();
    // Same contract, one scope wider. The vault passphrase lives in a MODULE
    // variable in upstream.ts (so no child env can ever inherit it), which
    // means it outlives this instance rather than being collected with it --
    // "session-scoped by construction" only holds when the process lifetime
    // equals the server lifetime. Two ConnectServers in one process would
    // otherwise share a passphrase while owning independent ask-latches, so
    // the second inherits plaintext its own user never typed. Clearing here
    // makes the passphrase's lifetime the SERVER's, which is what the prompt
    // that collected it ("for this session") told the user.
    clearSessionVaultPassphrase();
    // ...and the DERIVED key secrets-vault caches after an unlock: dropping the
    // passphrase alone left the key that passphrase produced in module memory
    // for the rest of the process, past the session it was unlocked for.
    lockVault();
    this.inflightCalls.clear();

    log("info", "yaw-mcp shutdown complete");
  }

  // Debounced save trigger. Called after every learning/pack-detector
  // write — the timer collapses bursts into one write so a busy session
  // isn't writing the state file 10×/sec. Silently no-ops until start()
  // has hydrated state, which keeps unit tests that skip start() from
  // touching the user's ~/.yaw-mcp/state.json. While state.json keeps
  // failing its re-read the wait is the backed-off retry delay instead, so
  // a busy session's record calls cannot pull the retry back to every second.
  private scheduleStateSave(): void {
    if (!this.persistenceReady) return;
    if (this.stateSaveTimer) clearTimeout(this.stateSaveTimer);
    this.stateSaveTimer = setTimeout(
      () => {
        this.stateSaveTimer = null;
        this.flushStateSave().catch(() => {});
      },
      Math.max(ConnectServer.STATE_SAVE_DEBOUNCE_MS, this.stateSaveBackoffMs),
    );
    if (this.stateSaveTimer.unref) this.stateSaveTimer.unref();
  }

  // One merging save (see stateSync). A save that could not land -- another
  // pane held the lock past the wait budget, or the write failed -- has
  // already logged its one line and kept the pending delta; re-arm the
  // debounce so it lands on the next attempt instead of waiting for the next
  // recorded call. Never during shutdown: the shutdown path flushes
  // explicitly and then closes the save path, and a timer armed here would
  // fire after it.
  //
  // A state.json that exists but cannot be re-read is retried too, since an
  // AV or indexer handle passes, but with a doubling delay (1s, 2s, 4s ... up
  // to STATE_SAVE_BACKOFF_MAX_MS): EISDIR or a permanent EACCES never clears,
  // and a fixed one-second re-arm would take the lock and retry the read
  // every second until exit. The first save that lands resets it.
  //
  // "pending" resets it too, and must: pending is the lock-wait /
  // write-failure class, never the unreadable re-read, so a backoff an EARLIER
  // unreadable stretch earned is stale knowledge here. Left in place it gates
  // THIS retry, so a transient hold on the lock -- which clears in a second --
  // would sit on the up-to-60s wait for a failure that is already over.
  //
  // Not for a state.json written by a newer yaw-mcp either: that defers every
  // save while the file stays, so a re-armed timer would take the lock and
  // re-read the whole file every second until exit. The pending delta is
  // kept; the next recorded change schedules a save as usual, so saving
  // resumes once the file is gone (reset-learning deletes it).
  //
  // Public, not private, so a unit test can drive the backoff math directly by
  // stubbing stateSync (server.test.ts). Not part of the CLI's surface.
  async flushStateSave(): Promise<void> {
    const outcome = await this.stateSync.saveWithOutcome();
    if (outcome === "saved" || outcome === "pending") this.stateSaveBackoffMs = 0;
    if (outcome === "unreadable") {
      this.stateSaveBackoffMs =
        this.stateSaveBackoffMs === 0
          ? ConnectServer.STATE_SAVE_DEBOUNCE_MS
          : Math.min(this.stateSaveBackoffMs * 2, ConnectServer.STATE_SAVE_BACKOFF_MAX_MS);
    }
    if ((outcome === "pending" || outcome === "unreadable") && !this.shuttingDown) this.scheduleStateSave();
  }

  // Adopt the merged state a save just wrote: this pane now routes on the
  // learning and pack history other panes saved. Both are replaced wholesale
  // -- the merge already folded in everything this process recorded,
  // including calls that landed while the save was in flight.
  //
  // The tool cache is deliberately NOT adopted. Its lists feed tools/list
  // (mergeToolCache) and the deferred routes, and swapping one in mid-session
  // would change the advertised surface with no list_changed notification
  // behind it. On disk the newer list still wins (mergeStateDelta), so the
  // next session starts from it. Pre-warm failures are not adopted either:
  // this broker's startup sweep has already run, so another pane's later
  // failure only matters to the NEXT broker, which hydrates it from disk.
  private applyMergedState(merged: StateSections): void {
    this.learning.loadSnapshot(merged.learning);
    this.packDetector.loadSnapshot(merged.packHistory);
  }
}
