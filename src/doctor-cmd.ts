// `yaw-mcp doctor` — prints a one-screen diagnostic of the user's yaw-mcp setup.
// Goal: when a support ticket comes in ("nothing is working"), the user
// pastes the doctor output and we can usually pinpoint the issue from
// it alone (which config files loaded / which clients have yaw-mcp wired
// up vs. don't / what the local bundles + learning state look like).
//
// The output is plain text so it survives Discord / Slack pasting.
//
// Side effects: doctor is NOT purely read-only. It runs the expired-trial
// GC pass (gcExpiredTrials, both the text and --json paths), which is a
// read-modify-write + unlink on client config files: it peels expired
// `yaw-mcp-try-*` entries out of each client config and deletes the trial
// marker. The sweep sends nothing off the machine -- the expiry-gc telemetry
// event it used to fire went with the rest of the postEvent seam (see
// try-cmd.ts's header) -- but it is still reported to the user on both
// surfaces, and an un-finishable sweep raises the exit code. There is
// no lock around that write, so it carries the same TOCTOU class as any
// other config mutation. The sweep is best-effort: any failure is swallowed
// and never aborts the diagnostic. The config load also runs the pre-0.12
// legacy-path migration (a mkdir + rename; see migrate.ts). And each registry
// answer doctor fetches is stored in ~/.yaw-mcp/registry-cache.json (see
// Network below), unless YAW_MCP_DISABLE_PERSISTENCE is set, which bypasses
// the cache (no read, no write).
//
// YAW_MCP_READONLY_DIAGNOSTICS=1 turns ALL THREE writes off, for a caller that
// runs doctor in the background (Yaw Terminal's MCP panel, on every refresh):
// the trials are still scanned, and each expired one is reported as not swept
// -- a warning, with the command that sweeps it -- a legacy config file the
// migration would have moved is reported the same way instead of moved, and
// the registry cache is read but never written. See isReadOnlyDiagnostics
// (config-loader.ts). Unset, nothing here changes.
//
// Network: doctor is NOT offline. A run, text or --json, read-only or not,
// may make unauthenticated GETs to the public npm registry
// (registry.npmjs.org): one for @yawlabs/mcp's latest version, and one per
// sidecar package that bundles.json names AND that is installed in the
// managed tree (fetchSidecarLatest) -- so those package NAMES, a privately
// scoped one included, are sent there, and a registry configured in .npmrc is
// not consulted. Each answer is cached for 24 hours in
// ~/.yaw-mcp/registry-cache.json (registry-cache.ts), one entry per package:
// a fresh entry answers with no request at all, so a repeated run inside that
// window sends nothing, and a newly published version can go unreported for
// up to a day. A missing, corrupt or expired entry falls through to the GET.
// "Unknown" is never cached. A read-only run uses the cache but does not
// write it, so it only saves requests for entries an ordinary run stored --
// on a machine where only the panel runs doctor, every panel refresh still
// makes these GETs. Under YAW_MCP_DISABLE_PERSISTENCE the cache is not used
// at all (no read, no write), so every run makes every GET. Each GET is bounded by DOCTOR_REGISTRY_TIMEOUT_MS and a
// failure reads as "unknown". The only gate is registrySkipCheck, which no
// CLI flag or environment variable sets outside a test run.
//
// Exit codes:
//   0  healthy — every config file parsed cleanly and raised no warnings
//   2  warnings (e.g., schema-version mismatch, a retired `token` /
//      `apiBase` key still sitting in a config file, a client config that
//      is malformed / unreadable or whose entry cannot launch yaw-mcp --
//      which includes an entry in a file whose client refuses to load it
//      over a top-level setting, Codex's `mcp_optional_startup_grace_ms` at
//      -1 or 0.0 -- see clientLaunchWarnings). A top-level setting that is
//      merely MISSING (that same key, in a config.toml written before install
//      added it) stays at exit 0: DIAGNOSIS names the install run that adds
//      it -- see rootDefaultSteps. One unreadable state stays at exit 0: a
//      TRANSIENT read failure on a client config (win32 EBUSY while an AV
//      scanner or the search indexer holds the handle, EAGAIN). Its CLIENTS
//      line still prints, but it is a moment's contention, not a fault --
//      see clientCannotLaunch.
//   1  doctor ITSELF failed and produced no report. Nothing doctor inspects
//      is fatal — a bad config file degrades to a warning — so no code path
//      here returns 1; it is what index.ts's dispatch() sets when runDoctor
//      REJECTS, printing `yaw-mcp doctor: <message>` to stderr and, under
//      --json, nothing on stdout. Two throws propagate on purpose because
//      they are build defects, not user-file faults (see
//      classifyProbeViaAdapter); any other is an unexpected error in a
//      collector that has no catch of its own.
//
// The exit-2 gate is UNCONDITIONALLY "any warning". It used to be gated on
// `config.token !== null`, which meant a warning-producing config exited 0
// whenever no token was configured -- i.e. always, once account mode went
// away. Do not re-introduce a precondition here.

import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { type BundledPinInspection, defaultInspectBundledPin } from "./bundled-pin.js";
import { cliToNamespaces } from "./cli-shadows.js";
import {
  addressOf,
  type ClientConfigView,
  type ConfigFormat,
  type ConfigRead,
  type ConfigRootDefault,
  type ConfigSite,
  classifyClientConfig,
  containerNounFor,
  decodeClientConfigBytes,
  type EntryTransform,
  effectiveConfigFormat,
  findLegacyKey,
  isRootScalar,
  normalizeEntry,
  planRootDefaults,
  type RootDefaultValue,
  readClientEnv,
  rootLinePlacement,
  type SyntaxName,
  selectSites,
  spellRootValue,
  syntaxNameFor,
  unloadableConfigProblem,
} from "./client-config.js";
import { readStrictJson } from "./client-config-json.js";
import {
  CURRENT_SCHEMA_VERSION,
  isReadOnlyDiagnostics,
  type LoadedConfigFile,
  loadYawMcpConfig,
  READONLY_DIAGNOSTICS_ENV,
  type ResolvedConfig,
} from "./config-loader.js";
import { isCredentialEnvName } from "./credentials.js";
import {
  type DefaultRuntimeInfo,
  describeDefaultRuntime,
  describeServerRuntime,
  oamFailureLabel,
  type ServerRuntimeInfo,
} from "./default-runtime.js";
import {
  buildMatchesHost,
  type GitRefKind,
  hasRepoConsent,
  normalizeRepoUrl,
  printable,
  readBuildMarker,
  readGitState,
} from "./git-source.js";
import { type GuideFile, loadProjectGuide, projectGuideNotice } from "./guide.js";
import { scrubForWarning } from "./health-score.js";
import {
  blockedContainerFix,
  type ClientEnvValues,
  CURRENT_OS,
  claudeCodeContainerPaths,
  ENTRY_NAME,
  INSTALL_TARGETS,
  type InstallClientId,
  type InstallOS,
  type InstallScope,
  resolveAppDataDir,
  resolveInstallSites,
  unloadableConfigFix,
  unparseableConfigFix,
} from "./install-targets.js";
import { parseJsonc } from "./jsonc.js";
import {
  isRemoteEntry,
  isUserGlobalBundlesPath,
  loadLocalBundles,
  type ProjectTrustProbe,
  probeProjectTrust,
  projectFileIsHonoured,
  untrustedProjectWarning,
} from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import {
  compareVersions,
  isOamLaunch,
  launcherBasename,
  MIN_OAM_VERSION,
  nodeLaunchKind,
  OAM_SPACED_VALUE_OPTIONS,
  type OamProbe,
  type OamProbeFailure,
  oamBuildTreeFix,
  oamInstallAdvice,
  probeOam,
  unwrapOamLaunch,
} from "./oam-spawn.js";
import { isTestSandbox } from "./opt-out-env.js";
import { gitBuildDir, gitFailedPath, normalizeForCompare, userConfigDir } from "./paths.js";
import {
  type ClassifiedState,
  isPersistenceDisabled,
  loadStateClassified,
  type PersistedState,
  STATE_FILENAME,
  STATE_SCHEMA_VERSION,
} from "./persistence.js";
import { cachedRegistryLatest, type RegistryCacheOptions } from "./registry-cache.js";
import { fetchLatestVersion as fetchRegistryLatest } from "./registry-latest.js";
import { VAULT_UPGRADE_COMMANDS_TEXT, vaultSchemaBehind } from "./secrets-cmd.js";
import {
  checkVaultPassphrase,
  collectMalformedSecretRefs,
  collectSecretRefNames,
  isUnlocked,
  listKeys,
  loadVault,
  lock,
  type RecoveryState,
  recoveryStatus,
  SECRET_NAME_RE,
  type VaultFile,
  vaultCheckCorruptHint,
  vaultPath,
  vaultVerifiesPassphrases,
} from "./secrets-vault.js";
import { buildRefreshPlan, isSidecarRefreshDisabled } from "./sidecar-refresh.js";
import {
  collectSidecarSpecs,
  hasManagedSidecars,
  installedPlatform,
  installedVersion,
  type SidecarsPlatform,
  sidecarsRoot,
} from "./sidecars-cmd.js";
import { isToolPinningEnabled, pendingToolDrift, readToolPins, toolPinConfigKey, toolPinsPath } from "./tool-pins.js";
import { TRUST_BYPASS_ENV } from "./trust.js";
import {
  formatTtl,
  gcExpiredTrials,
  scanTrials,
  type TrialGcFailure,
  type TrialScanEntry,
  type TrialScanResult,
  trialGcFailureWarning,
} from "./try-cmd.js";
import type { UpstreamServerConfig } from "./types.js";
import {
  BINARY_RETIRED_HINT,
  buildUpgradePlan,
  detectInstallMethod,
  detectSea,
  fetchLatestVersion,
  GLOBAL_UPGRADE_METHODS,
  type InstallMethod,
  isExactVersion,
  refineInstallMethod,
  runningPackageDir,
} from "./upgrade-cmd.js";
import { gitBuildMissing, readGitFailedRecord } from "./upstream.js";
import { selectFlakyNamespaces } from "./usage-hints.js";
import { rememberedUnlockLooksUsable } from "./vault-remember.js";

/**
 * Warning text for a project bundles.json that is NOT being loaded because
 * it has not been approved (or that IS being loaded only because the escape
 * hatch is set). Returns null when there is nothing to say.
 *
 * This belongs in doctor because the gate is deliberately silent-ish at
 * runtime: the server logs a warning to a stream most users never read, so
 * from their side "my project's servers stopped appearing" has no visible
 * cause. Any warning takes doctor to exit 2, which is the right signal --
 * the setup genuinely needs a decision from the user.
 */
function projectTrustWarning(probe: ProjectTrustProbe | null): string | null {
  if (!probe || probe.path === null) return null;
  // "none" = no project file at all; "trusted" is the healthy case.
  if (probe.status === "none" || probe.status === "trusted") return null;
  if (probe.status === "unreadable") {
    // Not a consent problem -- the bytes cannot be read at all, so neither
    // branch below applies. The loader raises its own one-line version of
    // this (`<path>: could not read file (...) -- skipping`); the detailed
    // form below replaces it, and foldBundleWarnings drops the short one so
    // the same fact is not printed twice.
    if (probe.pathTrusted === true || probe.bypassed) {
      // Approved-path (or bypassed) unreadable file: the loader stays
      // committed to it, which means ZERO servers from anywhere.
      return `${probe.path}: project bundles.json could not be read (${probe.error}). It was approved before, so yaw-mcp stays committed to that location and loads NO servers from it. Fix the file, or \`yaw-mcp trust --revoke\` it to fall back to your user-global bundles.json.`;
    }
    return untrustedProjectWarning(probe, { detail: true });
  }
  if (probe.bypassed) {
    // The escape hatch is only worth flagging when it is actually loading
    // something unreviewed -- staying quiet otherwise keeps doctor from
    // nagging a CI box where the var is set but every file is approved.
    return `${probe.path}: loaded WITHOUT approval because ${TRUST_BYPASS_ENV} is set -- every command in that file spawns as you, unreviewed. Unset it and run \`yaw-mcp trust\` to review and approve the file instead.`;
  }
  // Detailed form: the runtime warning is deliberately one short line (it
  // repeats on every command), and doctor is where the user gets sent to
  // find out what it actually means.
  return untrustedProjectWarning(probe, { detail: true });
}

/**
 * The bundles.json loader warnings doctor should fold into `config.warnings`.
 *
 * ALL of them, minus the ones projectTrustWarning above already renders in a
 * better (detailed) form. Folding is what makes a broken bundles.json visible
 * at all: `loadYawMcpConfig` never reads bundles.json, so a file that fails to
 * parse used to leave doctor printing "All good. yaw-mcp should start cleanly."
 * and exiting 0 with zero servers -- the exact ticket doctor exists to answer,
 * answered wrong. Once folded they reach the WARNINGS block, the always-on
 * stderr stream, and the unconditional exit-2 gate.
 *
 * The dedupe is keyed on the probe rather than on the warning text: the loader
 * PARSES the project file only when it is honoured AND readable, so in every
 * other state the only warnings it can raise about that path are the
 * trust/readability ones doctor already says itself. When it does parse (an
 * approved file, or one loaded under the env bypass) its schema diagnostics are
 * genuinely new information and all of them are kept -- including alongside the
 * bypass warning, which is a different fact about the same file.
 */
function foldBundleWarnings(warnings: readonly string[], probe: ProjectTrustProbe | null): string[] {
  if (!probe || probe.path === null) return [...warnings];
  if (projectFileIsHonoured(probe) && probe.status !== "unreadable") return [...warnings];
  const prefix = `${probe.path}:`;
  return warnings.filter((w) => !w.startsWith(prefix));
}

export interface DoctorOptions {
  cwd?: string;
  home?: string;
  os?: InstallOS;
  env?: NodeJS.ProcessEnv;
  /** Override for tests; defaults to createStreamWriter(process.stdout) --
   *  the EPIPE-safe wrapper from logger.ts, not the bare stream method. */
  out?: (s: string) => void;
  /** Override for tests; defaults to createStreamWriter(process.stderr) (the
   *  same wrapper as `out`). Used for the always-on warning stream so
   *  pipelines that capture stdout still see config warnings. */
  err?: (s: string) => void;
  /** Test hook: disable the npm registry freshness check. Reachable from
   *  tests only -- no CLI flag or environment variable sets it (see Network in
   *  the file header), so a user cannot turn the registry GETs off with it. */
  skipRegistryCheck?: boolean;
  /** Test hook: return the latest-version string for @yawlabs/mcp. Stands in
   *  for the request only: the 24 h registry cache under `home` is still
   *  consulted first and written after (registry-cache.ts), as for the real
   *  probe, so a fresh cache entry means the hook is never called -- unless
   *  `env` sets YAW_MCP_DISABLE_PERSISTENCE, which bypasses the cache and
   *  calls the hook every run. */
  registryFetch?: () => Promise<string | null>;
  /** Test hook: return the latest-version string for a managed sidecar
   *  package. Same contract as registryFetch (null = unknown), but keyed by
   *  package -- the managed tree holds several. Like registryFetch, an
   *  explicit hook bypasses the VITEST auto-skip so the stale branches are
   *  reachable under tests, and like it, it sits behind the registry cache. */
  sidecarRegistryFetch?: (pkg: string) => Promise<string | null>;
  /** Emit a single JSON blob instead of the human-readable text report. */
  json?: boolean;
  /** Test hook: override Date.now() for the trial scan and GC pass, the
   *  registry cache's freshness window, and every age the text report prints
   *  -- STATE's "last saved ... ago", RELIABILITY's "last used ... ago" and
   *  the git sources' "as of ... ago" -- so one report reads one clock. */
  now?: () => number;
  /** Test hook: override the current version used for the staleness comparison
   *  and UPGRADE AVAILABLE hint. Defaults to VERSION (the build-time constant).
   *  Used ONLY in the upgrade-hint comparison and hint rendering; all other
   *  version references in doctor output continue to use the constant. */
  currentVersion?: string;
  /** Test hook: override process.argv[1] used for install-method detection in
   *  the UPGRADE AVAILABLE hint. Defaults to process.argv[1]. */
  argvPath?: string;
  /** Test hook: replace the real `oam --version` probe so the OAM RUNTIME
   *  section is deterministic regardless of what's installed on the host. */
  oamProbe?: () => OamProbe | Promise<OamProbe>;
  /** Test hook: the path semantics the CLIENTS launch checks judge an entry
   *  by. Defaults to process.platform. See ProbeOptions.platform. */
  platform?: NodeJS.Platform;
  /** Test hook: replaces the client-config read in the CLIENTS probe, so a
   *  transient EBUSY / EAGAIN can be injected. See
   *  ProbeOptions.readClientConfig. */
  readClientConfig?: (path: string) => string;
  /** Test hook: replace the read of Yaw Terminal's bundled-copy pin behind the
   *  COPIES section (defaultInspectBundledPin, which reports `absent` under a
   *  test harness so a real Yaw install never reaches a unit test). */
  bundledPin?: () => BundledPinInspection;
  /** Test hook: replace the read of a copy's `<packageDir>/package.json`
   *  version in the COPIES section. Null means "could not read it". */
  copyVersion?: (packageDir: string) => string | null;
}

// Machine-readable shape emitted by `yaw-mcp doctor --json`. Mirrors the
// text sections so support / dashboard consumers can pick fields with jq.
//
// Sections deliberately NOT mirrored (text-only, by design):
//   - SHADOWED CLI USAGE is carried as `shellShadows` (same data, renamed).
//   - UPGRADE AVAILABLE's method-aware terminal hint is text-only; the JSON
//     `upgrade` block carries the version facts but no install-method copy.
// Everything else (CONFIG FILES, PROJECT GUIDE, ENVIRONMENT, OAM RUNTIME,
// SECRET VAULT, STATE, RELIABILITY, TRIALS, INSTALLED CLIENTS, COPIES,
// WARNINGS, DIAGNOSIS) has a structured field below.
export interface DoctorJsonSnapshot {
  timestamp: string;
  version: string;
  platform: InstallOS;
  /** `true` when YAW_MCP_READONLY_DIAGNOSTICS was set for this run: no
   *  expired trial was swept (see `trials.unswept`) and no legacy config file
   *  was migrated (each one it would have moved is in `warnings`). ABSENT --
   *  not `false` -- on an ordinary run, like the two `trials` fields that go
   *  with it, so a run without the flag emits byte-for-byte what it did before
   *  the flag existed. It also tells a consumer that set the flag whether it
   *  actually reached the process. Additive JSON field. */
  readOnly?: true;
  // DEPRECATED — every member is always `null`. yaw-mcp is local-only; there
  // is no token and no API base to report. The NESTED SHAPE is retained
  // rather than flattened to a bare `null` for the same reason as
  // `backgroundPosters` below: a consumer reading `.token.source` or
  // `.apiBase.value` keeps parsing instead of throwing on a null deref.
  // Dropped in a later release.
  token: { fingerprint: null; source: null };
  apiBase: { value: null; source: null };
  loadedFiles: Array<{ scope: string; path: string; schemaVersion?: number; schemaAhead: boolean }>;
  // Project-scoped YAW-MCP.md, or null when there isn't one. `unapproved` is
  // true when it is served from a directory whose bundles.json is not
  // approved -- repo-authored text reaching the model. Deliberately NOT a
  // warning (see renderProjectGuideSection): it does not move the exit code.
  projectGuide: { path: string; unapproved: boolean } | null;
  warnings: string[];
  // Behavior-modifier env vars, null when unset. `YAW_MCP_POLL_INTERVAL` is
  // DEPRECATED and always null -- the remote config poll loop it tuned was
  // removed with the hosted backend. The key is retained (same reasoning as
  // backgroundPosters below) so consumers reading it keep working through
  // the deprecation window.
  env: Record<string, string | null>;
  /** Local secret vault: entry NAMES, which servers reference them, and
   *  whether a passphrase is available. `passphraseSet` is a boolean and
   *  `entries` holds names only -- no secret value, and no passphrase, ever
   *  appears in this snapshot. Mirrors the text path's SECRET VAULT section
   *  (which is omitted when there is no vault, no refs, no malformed ref and
   *  no plaintext credential; the JSON block is
   *  always present so consumers can read it unconditionally).
   *
   *  Declared as the collector's own type, not re-spelled here: the emitted
   *  object is a VaultStatus assigned wholesale (see runDoctorJson), which
   *  bypasses excess-property checking, so a re-spelled copy could only ever
   *  lag it -- which is exactly how `schemaVersion` reached the blob without
   *  reaching this contract. Field docs live on VaultStatus. */
  vault: VaultStatus;
  state: {
    disabled: boolean;
    /** Result of pre-parsing state.json, mirroring the text path's STATE
     *  section. "disabled" means persistence is off; the other values come
     *  straight from statePeekOf. WITHOUT this, loadState's swallow-and-
     *  return-empty behaviour made a corrupt file look healthy-and-fresh. */
    status: "disabled" | "ok" | "missing" | "malformed" | "stale-version" | "unreadable";
    /** Parse / read error message for the malformed + unreadable cases,
     *  or the on-disk schema version for stale-version. Null otherwise. */
    detail: string | null;
    path: string | null;
    savedAt: string | null;
    learningEntries: number | null;
    packHistoryEntries: number | null;
    /** The file's other two sections, counted the same way (null for a
     *  disabled or unusable state, 0 for missing/fresh): learned tool lists
     *  per namespace, and namespaces whose startup pre-warm failed within
     *  the backoff window. Without them a file holding only tool caches or
     *  only pre-warm failures read as empty-but-healthy here. */
    toolCacheEntries: number | null;
    prewarmFailures: number | null;
  };
  reliability: Array<{
    namespace: string;
    dispatched: number;
    succeeded: number;
    successRate: number;
    /** Null when the persisted stamp is outside the range a Date can hold. */
    lastUsedAt: string | null;
  }>;
  /** The probe rows, minus the renderer-only `checkFailedFileLevel`: that
   *  field only picks the CLIENTS wording (see ClientProbeResult), so it is
   *  not part of the JSON contract and is stripped at the boundary. */
  clients: Array<Omit<ClientProbeResult, "checkFailedFileLevel">>;
  shellShadows: ShadowHit[];
  // Trial state. `cleared` is the count of expired trials swept this run
  // (the GC write side effect — runs on the --json path too, matching the
  // text path; 0 on a read-only run, which sweeps nothing). `live` lists
  // still-active trials with their TTL; `malformed` lists marker files that
  // failed to parse.
  trials: {
    cleared: number;
    /** Expired trials the sweep could NOT finish. `failed` is the count;
     *  `failures` says which slug / file / step, so a consumer (the MCP
     *  panel) can act on it. Each one is also folded into `warnings`. */
    failed: number;
    failures: TrialGcFailure[];
    live: Array<{ slug: string; clientName: string; clientPath: string; msUntilExpiry: number }>;
    malformed: string[];
    /** Expired trials a read-only run (YAW_MCP_READONLY_DIAGNOSTICS) scanned
     *  and deliberately did NOT sweep: the marker is still on disk and the
     *  entry may still be wired into `clientPath`. Never listed in `live`, and
     *  each one is also folded into `warnings` (so the run exits 2), because
     *  an expired trial left in a client config must not read as live or as
     *  gone. `msSinceExpiry` is how long ago it expired.
     *
     *  Present ONLY on a read-only run (and then possibly empty); absent
     *  otherwise, where every expired trial is either `cleared` or in
     *  `failures`. Additive JSON field. */
    unswept?: Array<{
      slug: string;
      clientName: string;
      clientPath: string;
      markerPath: string;
      msSinceExpiry: number;
    }>;
    /** How to sweep what `unswept` lists, as one sentence for display; null
     *  when `unswept` is empty. Present only alongside `unswept`. Additive
     *  JSON field. */
    sweepHint?: string | null;
  };
  // DEPRECATED — both members are always `null`. The background HTTP
  // posters (analytics, tool-report) that populated this were removed with
  // the hosted backend. The NESTED SHAPE is retained deliberately, not
  // flattened to a bare `null`: the latches that fed it were in-process
  // server state and `doctor` runs as a fresh process, so this block
  // already emitted `{"analytics": null, "toolReport": null}` in practice.
  // Keeping the object means `doctor --json` output is byte-identical for
  // external consumers, including anyone reading `.backgroundPosters.analytics`
  // — flattening to `null` would throw for them. Dropped in a later release.
  backgroundPosters: { analytics: null; toolReport: null };
  // oam runtime visibility: whether the oam binary is usable (installed AND
  // >= minVersion), the config-level default, and the per-server effective
  // runtime for locally-defined servers (bundles.json). Mirrors the text
  // path's OAM RUNTIME section so the oam->node silent fallback is
  // machine-readable too.
  oamRuntime: {
    binary: string | null;
    version: string | null;
    belowMin: boolean;
    minVersion: string;
    /** Why a PRESENT oam produced no usable binary ("timeout" / "exit" /
     *  "spawn"), or null. Null covers BOTH a healthy oam and an absent one --
     *  absence is `binary: null` with `failure: null`. Without this pair a
     *  wedged binary was indistinguishable from one that was never installed,
     *  so support read `binary: null` and told the user to install oam. */
    failure: OamProbeFailure | null;
    /** The underlying error message behind `failure`, or null. */
    failureDetail: string | null;
    defaultRuntime: "oam" | "node" | null;
    defaultRuntimeSource: "env" | "bundles" | null;
    defaultRuntimePath: string | null;
    /** `source` is present only when the project bundles.json says
     *  `"extends": "user"`: which of the two merged files the server came
     *  from. Additive. */
    servers: Array<{
      namespace: string;
      runtime: "oam" | "node" | null;
      reason: string;
      source?: "project" | "user";
    }>;
    /** Set only for a layered load (`"extends": "user"`): the project file
     *  that won and the user-global file merged under it. Additive. */
    bundlesExtends?: { path: string; userPath: string };
    /** Why the bundles loader THREW (scrubbed), or null. Set, `servers` is
     *  `[]` because the list is UNKNOWN, not because none is configured --
     *  the text path's "servers: unknown -- could not read bundles.json"
     *  line. Without it an empty array read as a fresh install. Additive. */
    bundlesUnreadable: string | null;
    /** The managed install (`yaw-mcp sidecars install`): where it lives, and
     *  the version of each configured package in it. A null version means the
     *  package is not in the managed tree, so that server resolves from the
     *  npx cache instead. This is the version an oam-hosted sidecar will
     *  ACTUALLY run -- bundles.json only says "@latest" and oam cannot
     *  re-resolve it, so nothing else reports this. `packages` is empty when
     *  no npx-launched server is configured.
     *
     *  `latest`/`stale` carry the registry freshness of each INSTALLED
     *  package: oam cannot re-resolve "@latest", so a pin only moves when
     *  `sidecars install` is re-run -- without this check a year-old pin reads
     *  identically to a current one. `latest` is null when the package is not
     *  installed, the registry did not answer, or the check is skipped
     *  (skipRegistryCheck / VITEST); `stale` is only ever true on a fetched
     *  answer.
     *
     *  `installedFor`/`platformMismatch`: which platform/arch last filled the
     *  tree (null when the marker is absent -- a pre-marker tree, or none at
     *  all), and whether it disagrees with THIS process. The tree is keyed on
     *  HOME alone, so a home shared across architectures holds bindings for
     *  the installing machine only -- a mismatch means packages can fail at
     *  spawn here while every version above reads as present and fine. */
    managed: {
      root: string;
      packages: Array<{ pkg: string; version: string | null; latest: string | null; stale: boolean }>;
      installedFor: SidecarsPlatform | null;
      platformMismatch: boolean;
    };
    /** Servers added with `add --git`, one row per entry, read from each
     *  build's marker and `.failed` record and from git/state.json only. */
    git: GitSourceDoctorEntry[];
  };
  upgrade: { current: string; latest: string | null; stale: boolean };
  /** The COPIES section: every yaw-mcp copy this machine runs, against the
   *  one Yaw Terminal bundles. See CopiesStatus. Additive JSON field. */
  copies: CopiesStatus;
  /** The TOOL SURFACE section: configured servers whose tools differ from the
   *  surface pinned at first sight. See ToolPinStatus. Additive JSON field;
   *  never feeds `warnings` or the exit code. */
  toolPins: ToolPinStatus;
  /** `summary` is the text path's DIAGNOSIS in one string: the verdict; on
   *  the healthy verdict with no servers, the no-servers step in one
   *  sentence; and on either verdict, one sentence per file that holds our
   *  entry but lacks a row's top-level setting (Codex's
   *  `mcp_optional_startup_grace_ms`), word for word the text path's line
   *  (rootDefaultSteps). The structured form of the last is
   *  `clients[].rootDefaults`. */
  diagnosis: { exitCode: number; summary: string };
}

/** One of a row's top-level defaults (`config.rootDefaults` -- Codex CLI's
 *  `mcp_optional_startup_grace_ms = 0`) that a probed file does NOT hold at
 *  the row's own value. See ClientProbeResult.rootDefaults.
 *
 *  `state` says what the file does with the key, as the plan install itself
 *  makes (planRootDefaults) reads it:
 *   - "missing": the file does not set the key. `yaw-mcp install` adds it.
 *   - "other": the file sets another value the client takes (`1000`). It is
 *     the user's, and install leaves it alone.
 *   - "refused": the file sets a value a release of the client that reads the
 *     key will not load the file with (`-1`, `"0"`, `0.0`: Codex 0.151 and
 *     later exit 1 at startup, measured on 0.156.1). Whether the file loads
 *     depends on the release; install warns and leaves the value alone.
 *   - "refused-every-release": the file sets a value NO release of the client
 *     loads the file with (an integer outside what a TOML integer holds), so
 *     install refuses to write into the file at all.
 *
 *  Every field is on every item (a JSON consumer reads them without a
 *  presence check), and null in the states that do not have it -- the union
 *  below spells which. */
export type RootDefaultProbe = RootDefaultProbeBase &
  (
    | { state: "missing"; value: null; kind: null; needs: null; everyRelease: null; fix: null }
    | { state: "other"; value: string; kind: null; needs: null; everyRelease: null; fix: null }
    | (RootValueRefusedFields & { state: "refused"; everyRelease: null })
    | (RootValueRefusedFields & {
        state: "refused-every-release";
        /** Why no release loads the file ("larger than a TOML integer
         *  holds"). */
        everyRelease: string;
      })
  );

/** The fields every RootDefaultProbe carries. */
interface RootDefaultProbeBase {
  /** The top-level key, unquoted (`mcp_optional_startup_grace_ms`). */
  key: string;
  /** The value install adds when the key is missing, and recommends over any
   *  other (`0`). */
  recommended: RootDefaultValue;
  /** Why that value matters, as the row states it: the clause install prints
   *  after `Added <key> = <value> to <file>: `. ASCII, no trailing period. */
  why: string;
}

/** The fields a RootDefaultProbe carries in both refused states. `value` is
 *  on "other" too, spelled the same way. */
interface RootValueRefusedFields {
  /** The file's value, spelled the way install's note, warning and refusal
   *  spell it: a scalar as itself (`-1`, `"0"`, a float as the file writes
   *  it, `0.0`), an array or a table by its shape (`an array of 1`, `a TOML
   *  table`) -- never echoed, as it can be any size. */
  value: string;
  /** What the value is, with its article ("a negative integer", "a float"),
   *  or null where `value` already says it: an array, a table, an integer
   *  past the ceiling (RootValueRefusal.kind). */
  kind: string | null;
  /** What the client needs instead ("a non-negative integer"). */
  needs: string;
  /** The by-hand step, one lowercase clause ending on the recommended value.
   *  "refused-every-release" gets install's own refusal step, "change that
   *  value by hand to <needs> (0 is recommended)". "refused" gets "edit that
   *  value by hand (0 is recommended)", or, for an array or a table -- which
   *  can be a `[key]` header and the keys under it -- "delete it by hand and
   *  set the key on one line above the first table in the file (0 is
   *  recommended)": the steps install's warning ends with. */
  fix: string;
}

export interface ClientProbeResult {
  clientId: InstallClientId;
  scope: InstallScope;
  path: string;
  /** Which copy of the slot's config this row is ("shared settings",
   *  "VS Code"), from the site's own label. Present ONLY when the probe was
   *  asked for every copy (ProbeOptions.allSites) and this (client, scope)
   *  has more than one on this machine -- Cline with an editor copy. Absent
   *  on every other row, so their JSON is unchanged. Additive JSON field. */
  site?: string;
  /** Where inside the file this slot's entry lives (`mcpServers`;
   *  `servers` for VS Code; `projects[<dir>].mcpServers` for Claude Code's
   *  local scope; `mcp_servers` for Codex CLI).
   *
   *  Carried because `path` alone does not identify an ENTRY. Two scopes can
   *  read the same file and mean DIFFERENT entries (Claude Code user vs
   *  local), and two scopes can read the same file and mean the SAME entry
   *  (Codex user vs project, once the process cwd is the home directory).
   *  Only the pair tells those apart, which is what the warning fold needs.
   *  Empty for an unavailable slot, which has no file to address. Additive
   *  JSON field. */
  containerPath: readonly string[];
  exists: boolean;
  hasMcpEntry: boolean;
  /** The language of the file this slot reads, as its row and scope resolve
   *  it (`syntaxNameFor(effectiveConfigFormat(...))`): "JSON" for every
   *  JSON-family row, strict or not, and "TOML" for Codex CLI. Present on
   *  every slot, unavailable ones included. It words the malformed and blocked
   *  lines, so a config.toml is never told to "fix the JSON". Additive JSON
   *  field. */
  syntax: SyntaxName;
  /** Set when yaw-mcp's "mcp" entry is present but spelled in a way install
   *  will not rewrite -- whatever spelling the file's adapter refuses: for TOML
   *  an inline table, dotted keys, an array of tables, or an entry inside an
   *  inline `mcp_servers = { ... }`. `reason` is the adapter's clause verbatim
   *  ("an inline table under [mcp_servers] (mcp = { ... })") and `fix` its
   *  by-hand step for that shape (the status line appends "then run
   *  install"). Null otherwise, and on every JSON-family row. `hasMcpEntry` is
   *  true on such a row, but its launch command goes unchecked and
   *  `containerEntries` is 0: the read carries no entries. Additive JSON
   *  field. */
  entryUnspliceable: { reason: string; fix: string } | null;
  /** Set when the file reads fine and holds no "mcp" entry, but the container
   *  cannot take one: a TOML root-level inline `mcp_servers = { ... }`, which
   *  the `[mcp_servers.mcp]` header install writes would redefine, so install
   *  refuses the write. Same shape as `entryUnspliceable`; the two are
   *  mutually exclusive (an entry inside such a container is reported as the
   *  entry's problem). Without it the row read "present, no entry -- run
   *  install", and that run exits 1. Not a warning: the client loads the file
   *  as it is. Null otherwise, and on every JSON-family row. Additive JSON
   *  field. */
  containerUnspliceable: { reason: string; fix: string } | null;
  /** How many keys the container at the slot's container path holds
   *  (`mcpServers`; `servers` for VS Code; `projects[<dir>].mcpServers` for
   *  Claude Code's local scope; `mcp_servers` for Codex CLI), yaw-mcp's own entry and any legacy one
   *  included. That object only, never the whole file: Claude Code's user and
   *  local slots read the same .claude.json and each counts its own list. 0
   *  when there is nothing to count: no file, a file that could not be read or
   *  parsed, or one that parses with no such object or an empty one (what
   *  `uninstall` leaves behind once it removes the last entry) -- and 0 on an
   *  `entryUnspliceable` row, whose adapter read carries no entries, siblings
   *  or not. `install --list` tells `other-entries` from `no-entries` by it.
   *  Additive JSON field. */
  containerEntries: number;
  /** Pre-rename `"mcp.hosting"` key still in the container. Surfaced because
   *  the client launches it too, so the user is running yaw-mcp twice --
   *  nothing in the runtime writes this key anymore (LEGACY_ENTRY_NAMES in
   *  install-targets.ts). Removing it is not the user's chore: `install`
   *  removes the key itself unless `--keep-legacy`, in the same write as the
   *  working entry -- or as the run's only edit when that entry is already
   *  correct -- so the status lines whose remedy is an install run say
   *  install removes it. The two that name no run (an entry that already
   *  works, and one whose launch path is for another OS) say only that the
   *  key has to go. */
  hasLegacyEntry: boolean;
  /** The specific legacy entry key found (e.g. "mcp.hosting" / "yaw-mcp"), or
   *  null. Lets the status line name the stale key in its legacy clause.
   *  Same division of labour as the field above: the clause names an install
   *  run where one is the remedy, and install is what removes the key. */
  legacyEntryName: string | null;
  /** Set when that legacy entry is spelled in a way install will not REMOVE
   *  -- for TOML an inline table or dotted keys (`yaw-mcp = { ... }` under
   *  [mcp_servers]) -- with the adapter's clause and by-hand step, as on
   *  `entryUnspliceable`. Install trims a legacy entry in the same write as
   *  ours, so a plain install refuses that file (install --keep-legacy, which
   *  leaves the entry alone, still runs); the status line names the step
   *  instead of promising a migration. Null otherwise, and on every
   *  JSON-family row. Additive JSON field. */
  legacyUnspliceable: { reason: string; fix: string } | null;
  /** The file exists but its content did not parse in its own syntax (see
   *  `syntax`): invalid JSON or a non-object JSON root, TOML that does not
   *  parse, or a TOML file whose bytes are not UTF-8 (see `malformedDetail`).
   *  Never set for a read failure -- that is `unreadable`. */
  malformed: boolean;
  /** Why `malformed` is set, as the read words it, or null. Set today for one
   *  case: a file its syntax requires to be UTF-8 (TOML) whose bytes are not
   *  -- "invalid UTF-8 at byte offset 11, and a TOML file must be UTF-8 --
   *  re-save the file as UTF-8", the detail install prints when it refuses
   *  the same file. The status line puts it in parentheses after "is
   *  malformed". No parser ran on such a file, so there is no parser message
   *  to give, and the byte offset is what points at the bad bytes. A file
   *  that fails to parse leaves it null, and its line reads as it always has,
   *  without the parser's message. Additive JSON field. */
  malformedDetail: string | null;
  /** The file parses for yaw-mcp but NOT for the client that owns it: a
   *  STRICT-JSON site (claude-code's project `.mcp.json` -- see `strictJson`
   *  in install-targets.ts) carrying a comment or a trailing comma, which
   *  that client reads with `JSON.parse`, so it loads NO server from the
   *  file -- ours included. Worded as one clause a message puts the file in
   *  front of (`unloadableConfigProblem`, the same helper the write refusal
   *  in client-config.ts composes its message from), or null. Additive JSON
   *  field.
   *
   *  Mutually exclusive with `malformed`, and for the reason classifyJson
   *  already decides: a file that fails BOTH parsers is malformed -- doctor
   *  cannot read it either, so there is nothing to say about what the client
   *  would have loaded. `containerBlocked` can co-exist with it and is
   *  reported FIRST, because that is the refusal install actually raises on
   *  such a file (applyClientConfigEdits checks the blocked read before the
   *  unloadable gate).
   *
   *  Entries still count and still read: yaw-mcp's own lenient parse sees
   *  them, which is what lets this row say the yaw-mcp entry sitting in the
   *  file is not loading rather than reporting the file as OK. */
  unloadable: string | null;
  /** The file exists but its BYTES could not be read (EISDIR for a directory
   *  at the path, EACCES, a win32 EBUSY while an AV scanner holds the handle)
   *  -- the error message, or null. Kept apart from `malformed`: a read
   *  failure used to be reported as "JSON is malformed -- fix or rerun
   *  `yaw-mcp install`", sending the user to fix a syntax error that does not
   *  exist. Doctor cannot tell what such a file says, so it counts as a
   *  cannot-launch state for the warning fold (see clientLaunchWarnings) --
   *  unless the code below says the failure is transient. */
  unreadable: string | null;
  /** The errno code behind `unreadable` ("EISDIR", "EACCES", "EBUSY"), or
   *  null -- also null when the error carried no code. Additive JSON field.
   *  Carried so the exit-code gate can tell a transient read (EBUSY / EAGAIN,
   *  see clientCannotLaunch) from a real one WITHOUT parsing the message,
   *  whose wording node reshapes across versions. */
  unreadableCode: string | null;
  /** The file WAS read and parsed, but doctor's own checks on it threw --
   *  the launch checks on the entry ("launch check failed: ..."), or the walk
   *  to this row's container ("could not classify the parsed file: ..."): the
   *  message, or null. A doctor-internal fault, not a fact about the file, so
   *  it is kept apart from `unreadable`, whose line sends the user to the
   *  file's permissions. Like `unreadable` it counts as a cannot-launch state
   *  for the warning fold -- doctor cannot vouch for the entry -- but it is
   *  keyed on the row's container there, not folded file-wide (see
   *  clientLaunchWarnings). Additive JSON field.
   *
   *  `checkFailedFileLevel` distinguishes the two: true only for the outer
   *  catch in classifyProbeContent, whose throw is in the walk BEFORE any
   *  entry, so the message describes the whole file ("could not classify the
   *  parsed file") and the row must not say "this entry". False for a throw
   *  from the entry's own launch checks. The row has no containerPath to key
   *  on in the file-level case, so the fold keys it on the state instead --
   *  exactly as it does for `unreadable`. Not serialised. */
  checkFailed: string | null;
  checkFailedFileLevel: boolean;
  /** The container key install cannot splice its entry into, worded for a
   *  message (`"mcpServers" is an array of 2`), or null -- the shape install
   *  REFUSES with exit 1. On a JSON-family row it is set only for a key
   *  the JSON adapter's read reports as blocked and NOT reparable; a reparable one
   *  (null, a scalar, an empty array) stays null, because install replaces it
   *  with `{}` and the ordinary "run install" line is true there. On a
   *  non-JSON row it is whatever the file's adapter reports as blocked: a TOML
   *  container is never repaired in place, so any non-table `mcp_servers` --
   *  a scalar and an empty array included -- sets it. Additive JSON field. */
  containerBlocked: string | null;
  unavailable: boolean;
  /** On an `unavailable` row whose client DOES ship on this OS but that
   *  yaw-mcp cannot configure there (Claude Desktop on Linux), the reason from
   *  INSTALL_TARGETS' `notConfigurableOn`; absent on every other row.
   *  Additive JSON field. */
  unavailableReason?: string;
  /** An absolute launch `command` in the entry that no longer exists on disk,
   *  or null. For an oam launch behind a wrapper (`cmd /d /s /c <oam> ...`,
   *  `sh -c "<oam> ..."`) the unwrapped absolute oam binary is checked too,
   *  since there `command` is only the wrapper. Only absolute paths are
   *  checked -- a bare "npx"/"cmd" is
   *  PATH-resolved and cannot be verified cheaply. This catches the failure
   *  mode an absolute entry introduces: `install` can write a path (an oam
   *  binary, a global node_modules entry), and if that later moves or is
   *  uninstalled the client cannot start the broker AT ALL, where the npx
   *  entry would simply have kept working. */
  launchCommandMissing: string | null;
  /** What the WRITTEN entry will launch the broker on: "oam" when its command
   *  is an oam binary, "node" for the npx/node/cmd shapes, null when there is
   *  no entry. Derived from the config, not from this process -- `yaw-mcp
   *  doctor` in a shell runs on node even when the configured entry uses oam,
   *  so the running process cannot answer "did my install put the broker on
   *  oam?". The config can. */
  launchRuntime: "oam" | "node" | null;
  /** A BARE oam launch command in the entry (`"command": "oam"`), or null.
   *  Distinct from launchCommandMissing, which only inspects ABSOLUTE paths and
   *  therefore cannot see this one. `install` used to write it; a bare name
   *  resolves against the client's PATH, which a GUI-launched client does not
   *  inherit from the shell, so the broker fails to start with no fallback.
   *  Existing configs still carry it, so doctor reports it. */
  launchOamNotAbsolute: string | null;
  /** The absolute `oam run` entry path in the entry that is not a file `oam
   *  run` can start -- gone, or a directory (isLaunchableEntryFile, the test
   *  the heal sweep rewrites on) -- or null. oam has no fetch-on-demand, so
   *  unlike the npx shape a stale entry here cannot be recovered at launch. */
  launchOamEntryMissing: string | null;
  /** The absolute `oam run` entry path the entry launches -- present on disk
   *  or not -- or null when the entry is not an oam launch with an absolute
   *  entry. It names the yaw-mcp tree that client actually runs, which the
   *  COPIES section reads the version of. Additive JSON field. */
  launchOamEntry: string | null;
  /** A launch command (or the oam it wraps) that is an absolute path for
   *  ANOTHER operating system -- a `C:\` drive-letter path seen by a doctor
   *  running on POSIX (WSL reading a Windows profile) -- or null. Neither the
   *  exists check nor the bare-oam check can be applied to it from here, so
   *  the entry is reported as unverifiable rather than as missing or bare
   *  (see isForeignAbsoluteLaunch). Not a cannot-launch state: the OS the
   *  entry was written for may well run it fine. */
  launchForeignPath: string | null;
  /** True when the "mcp" entry is present and readable but gives its client
   *  nothing to start: it is not an object, or it is one with no string
   *  `command` and no string endpoint key (`url`, `httpUrl`, `serverUrl`) --
   *  a hand-edited `"mcp": {}` or `"mcp": null`. An object `command` with a
   *  string `path` (Zed's older spelling) counts as a command. Judged on the entry as the
   *  row's normalize hook presents it, so Cline's nested `transport` form
   *  counts as having a command. A cannot-launch state (clientCannotLaunch):
   *  the row used to read `OK -- has "mcp" entry`. False with no entry, and
   *  on an `entryUnspliceable` row, whose entry is never read. Additive JSON
   *  field. */
  launchNoCommand: boolean;
  /** The `projects[...]` key the reported entry was actually found under, when
   *  that key is NOT the canonical spelling for this directory -- otherwise
   *  null, which is every non-Windows checkout, every other client, and every
   *  config this version wrote.
   *
   *  Claude Code's lookup is byte-exact, so a key differing only in
   *  drive-letter case is a separate entry, read by a different set of shells
   *  (see claudeCodeProjectKey). Probing only the canonical key reported "not
   *  installed" for a project that WAS installed -- by an older version, or by
   *  an install run from a cmd prompt with a lower-case drive. The probe now
   *  looks under every variant (claudeCodeContainerPaths) and names the one it
   *  read, so the status line can say which spelling is live instead of
   *  implying there is only ever one. Additive JSON field. */
  entryProjectKey: string | null;
  /** The row's top-level defaults (`config.rootDefaults`: Codex CLI's
   *  `mcp_optional_startup_grace_ms = 0`) that this file does NOT hold at the
   *  row's own value, one item each, in the row's order. Read through the
   *  plan install itself makes (planRootDefaults), off the same view as the
   *  entry, so doctor and install cannot disagree about which key a file
   *  lacks or which value its client refuses; data, never a client-id
   *  branch. See RootDefaultProbe for the states.
   *
   *  Empty on every row that declares none (every JSON-family row: their
   *  adapters cannot read a top-level key), on a slot with no file on disk,
   *  and on a file the plan does not read -- malformed, unreadable, a blocked
   *  container, an unspliceable entry: install refuses the write there
   *  anyway, and the status line already says why. A key at the row's own
   *  value is not listed: there is nothing to say about it. The list is
   *  about the FILE, so a file with no "mcp" entry lists a missing key too
   *  (install adds it with the entry).
   *
   *  What the report does with each state is renderClientStatus's,
   *  clientCannotLaunch's and rootDefaultSteps' business: "missing" beside
   *  our entry is a CLIENTS note and a DIAGNOSIS step, never a warning;
   *  "refused" beside our entry is a warning; "refused-every-release" takes
   *  the whole CLIENTS line, and is a warning beside our entry; "other" is
   *  carried here and printed nowhere, as install's own note is the only
   *  place that value is discussed. Additive JSON field. */
  rootDefaults: readonly RootDefaultProbe[];
}

export interface DoctorResult {
  exitCode: number;
  /** Lines printed to stdout, in order — exposed for tests. */
  lines: string[];
  /** Structured snapshot of what doctor inspected. */
  snapshot: {
    version: string;
    config: ResolvedConfig;
    clients: ClientProbeResult[];
  };
}

// __VERSION__ is substituted at build time by tsup; guard for unbundled
// source (tests) where the declare keeps it undefined.
declare const __VERSION__: string;
const VERSION = typeof __VERSION__ !== "undefined" ? __VERSION__ : "dev";

// The YAW_MCP_DISABLE_PERSISTENCE predicate is imported from persistence.ts,
// which owns the state file the flag disables. Doctor used to keep its own
// copy (as did server.ts and reset-learning-cmd.ts); doctor passes its INJECTED
// `env` rather than process.env, which is why the shared one takes an env.
// Its one doctor call site is collectStateStatus, which the STATE/RELIABILITY
// pair on each of the text and json paths reads from, so no section can read
// state.json while another treats persistence as off.

export const DOCTOR_USAGE = `Usage: yaw-mcp doctor [--json]

  Print a diagnostic of your yaw-mcp setup.

  --json  Emit machine-readable JSON instead of text.`;

/** The subset of DoctorOptions that argv can set. Everything else on
 *  DoctorOptions is a test seam the CLI never supplies. */
export interface ParsedDoctorArgs {
  json: boolean;
}

/** Parse `yaw-mcp doctor` argv into the same `{ok}` shape every sibling
 *  subcommand parser returns, so index.ts routes doctor through the shared
 *  parse-then-dispatch tail instead of open-coding the branch.
 *
 *  Doctor's parsing used to live inline in the dispatcher -- the ONE branch
 *  the completion / help tests could not import, because importing index.ts
 *  runs the dispatcher's top-level side effects. Here it is testable.
 *
 *  Precedence, preserved from the inline version: an explicit --help wins,
 *  but only when no unknown argument PRECEDES it, matching the parse-first
 *  siblings (which reject unknown flags before honoring help). Every stray
 *  arg is collected, not just the first, so `doctor --bad --worse` names
 *  both in one run. */
export function parseDoctorArgs(
  argv: string[],
): { ok: true; options: ParsedDoctorArgs } | { ok: false; error: string; help?: boolean } {
  const isHelpArg = (a: string): boolean => a === "--help" || a === "-h";
  const isUnknown = (a: string): boolean => a !== "--json" && !isHelpArg(a);
  const firstHelpIdx = argv.findIndex(isHelpArg);
  const firstUnknownIdx = argv.findIndex(isUnknown);
  if (firstHelpIdx !== -1 && (firstUnknownIdx === -1 || firstHelpIdx < firstUnknownIdx)) {
    return { ok: false, error: DOCTOR_USAGE, help: true };
  }
  const unknowns = argv.filter(isUnknown);
  if (unknowns.length > 0) {
    const quoted = unknowns.map((a) => `"${a}"`).join(", ");
    return { ok: false, error: `yaw-mcp doctor: unknown argument${unknowns.length > 1 ? "s" : ""} ${quoted}` };
  }
  return { ok: true, options: { json: argv.includes("--json") } };
}

/** Everything both doctor paths collect BEFORE they diverge into printing or
 *  JSON assembly: the option defaults, the config load, the project-trust
 *  fold, and the CLAUDE_CONFIG_DIR override.
 *
 *  Shared rather than copied. The text and --json paths ran these same lines
 *  verbatim, so a fix to one was easy to miss in the other -- which is exactly
 *  how the two surfaces drifted before (the --json path skipped the trial GC
 *  entirely). Anything that must be identical on both paths belongs here. */
async function collectDoctorBase(opts: DoctorOptions): Promise<{
  cwd: string;
  home: string;
  appData: string | undefined;
  os: InstallOS;
  env: NodeJS.ProcessEnv;
  /** YAW_MCP_READONLY_DIAGNOSTICS, read from the INJECTED env once, here, so
   *  the config load below and each path's trial step answer from one read. */
  readOnly: boolean;
  timestamp: string;
  config: ResolvedConfig;
  trustProbe: ProjectTrustProbe | null;
  claudeConfigDir: string | undefined;
  clientEnv: ClientEnvValues;
}> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  // Keep the %APPDATA%-based claude-desktop path inside a synthetic home
  // whenever home is overridden (test seam hermeticity; see ProbeOptions), and
  // otherwise read the ambient %APPDATA% -- the shared helper, so doctor names
  // the same claude_desktop_config.json that install writes on a box where
  // %APPDATA% is redirected away from <home>\AppData\Roaming.
  const appData = resolveAppDataDir({ home: opts.home, env: opts.env });
  const os = opts.os ?? CURRENT_OS;
  const env = opts.env ?? process.env;
  const readOnly = isReadOnlyDiagnostics(env);
  const timestamp = new Date().toISOString();

  // readOnly: plan the legacy-path migration instead of running it, and warn
  // for each file it would have moved (see LoadConfigOptions.readOnly).
  const config = await loadYawMcpConfig({ cwd, home, env, readOnly });
  // Project-trust gate (see trust.ts). Folded into config.warnings so it
  // renders in WARNINGS (text) / `.warnings` (json), hits the always-on stderr
  // stream, and drives the exit-2 gate like every other warning.
  const trustProbe = await probeProjectTrust({ cwd, home, env }).catch(() => null);
  const trustWarning = projectTrustWarning(trustProbe);
  if (trustWarning) config.warnings = [...config.warnings, trustWarning];

  // Every client env var through the ONE reader, so doctor sees exactly the
  // files install writes: CLAUDE_CONFIG_DIR for Claude Code inside a wrapper
  // (Yaw Mode, a dev container with the env set), and the rest for the clients
  // that have one -- a redirected Zed, Cline or Continue would otherwise be
  // probed at its DEFAULT path while install writes the redirected one, which
  // is the same read-write split CLAUDE_CONFIG_DIR was added for. Empty counts
  // as unset there, one rule in one place.
  const clientEnv = readClientEnv(env);

  return {
    cwd,
    home,
    appData,
    os,
    env,
    readOnly,
    timestamp,
    config,
    trustProbe,
    claudeConfigDir: clientEnv.claudeConfigDir,
    clientEnv,
  };
}

/** state.json, read and classified ONCE, for the STATE and RELIABILITY
 *  sections of BOTH paths.
 *
 *  Shared for the same reason collectDoctorBase is: the text and --json paths
 *  carried separate copies of this prologue, and the copies had already
 *  drifted (one loaded a "missing" file, the other did not). One helper
 *  means one answer to "what is state.json right now".
 *
 *  ONE read and ONE parse, both persistence.ts's (loadStateClassified), and
 *  none at all when persistence is disabled. Doctor used to peek the file
 *  with a parser of its own first, because loadState swallows a parse /
 *  version / read problem into an empty state that reads as brand-new; the
 *  classified load names that problem instead (`failure`), so the peek is
 *  derived from it (statePeekOf) and the two can no longer disagree about a
 *  file. Only an "ok" file's state is handed on: everything else is reported
 *  from the peek alone, and a MISSING file is `persisted: null` too -- both
 *  renderers treat null the same as a never-saved state.
 *
 *  The load is asked to be `quiet`: for a file it cannot read or parse the
 *  loader otherwise logs a warning worded for the server ("starting fresh"),
 *  and log() writes a warning to process.stderr, past doctor's `err` sink.
 *  Doctor starts nothing and saves nothing, and the STATE section already
 *  reports the fault in its own words, so that section stays the one report. */
async function collectStateStatus(opts: { env: NodeJS.ProcessEnv; home: string }): Promise<{
  disabled: boolean;
  filePath: string;
  peek: StatePeek | null;
  persisted: PersistedState | null;
}> {
  const disabled = isPersistenceDisabled(opts.env);
  const filePath = join(userConfigDir(opts.home), STATE_FILENAME);
  if (disabled) return { disabled, filePath, peek: null, persisted: null };
  const classified = await loadStateClassified(filePath, { quiet: true });
  const peek = statePeekOf(classified);
  return { disabled, filePath, peek, persisted: peek.kind === "ok" ? classified.state : null };
}

/** The CLIENTS-section wording for one probe: the bare client label, the
 *  same label with its scope, and its status line. One function for the text
 *  section and the warning fold below, so the same state cannot be worded two
 *  ways. */
function describeClient(c: ClientProbeResult): { client: string; label: string; status: string } {
  const installCmd = installCommandFor(c);
  const { client, label } = clientLabel(c);
  return { client, label, status: renderClientStatus(c, installCmd, client) };
}

/** A probe row's client name and its `Client (scope)` label -- the CLIENTS
 *  line's, reused by COPIES so one row reads the same in both sections. */
function clientLabel(c: ClientProbeResult): { client: string; label: string } {
  const client = INSTALL_TARGETS.find((t) => t.clientId === c.clientId)?.label ?? c.clientId;
  // A slot with several copies on this machine names the copy beside the
  // scope, or its rows would read as the same line printed twice.
  const where = c.site === undefined ? c.scope : `${c.scope}, ${c.site}`;
  return { client, label: `${client} (${where})` };
}

/** The install run that (re)writes one probe's slot: its client, and its
 *  scope when that is not the default. One spelling for the CLIENTS line and
 *  the DIAGNOSIS steps. */
function installCommandFor(c: ClientProbeResult): string {
  return `yaw-mcp install ${c.clientId}${c.scope === "user" ? "" : ` --scope ${c.scope}`}`;
}

/** errno codes for a read failure that is a moment's contention, not a state
 *  of the file. EBUSY is the one live member: win32's answer while an AV
 *  scanner or the search indexer holds the handle (libuv maps
 *  ERROR_SHARING_VIOLATION to it). EAGAIN is defensive only -- a blocking
 *  read of a regular file never returns it on any supported platform -- and
 *  is kept so nobody re-adds it on the same reasoning. The file is fine and
 *  the next read succeeds. */
const TRANSIENT_READ_CODES: ReadonlySet<string> = new Set(["EBUSY", "EAGAIN"]);

/** True when the probe's read failure is one of TRANSIENT_READ_CODES. Decided
 *  on the errno, never on the message text -- see ClientProbeResult.unreadableCode. */
function isTransientRead(c: ClientProbeResult): boolean {
  return c.unreadable !== null && c.unreadableCode !== null && TRANSIENT_READ_CODES.has(c.unreadableCode);
}

/** True when the probe found a config file whose CONTENTS are known: it is on
 *  disk, on a client yaw-mcp can configure on this OS, and doctor could both read and
 *  parse it. This is the gate `yaw-mcp try`'s auto-detect picks "the client
 *  the user is actively using" by. Both failure kinds are excluded on
 *  purpose: `malformed` always was, but `unreadable` (split out of it later)
 *  was not, so a directory or an EACCES file at ~/.claude.json was
 *  auto-selected as the trial target and `try` then aborted on the very read
 *  the probe had just failed -- while a readable ~/.cursor/mcp.json sat one
 *  slot further along. */
export function probeUsable(c: ClientProbeResult): boolean {
  // `unloadable` excluded for the same reason as the two above, one step
  // further on: this gate picks a client to WRITE a trial entry into, and the
  // write facade refuses a strict file its client cannot load. Auto-detect
  // would otherwise pick a commented `.mcp.json` and `try` would abort on the
  // refusal, with a readable config sitting one slot along. A REMOVAL into
  // such a file stays allowed (see try-cmd's markerSite) -- this is the
  // choose-a-target gate, not the peel.
  // `entryUnspliceable` excluded too: try's peel and write refuse an entry
  // install will not edit, so auto-detect must not pick that file either.
  // `containerUnspliceable` the same: the write of a trial entry into an
  // inline container is the very write upsert refuses.
  // `containerBlocked` the same again: it is set only for a container shape
  // install REFUSES to overwrite (a non-reparable `"mcpServers": [1, 2]`, any
  // non-table TOML container), and try's write goes through the same refusal.
  // Without this clause try-cmd's auto-detect picked such a file as the
  // trial target and the write aborted on the refusal doctor had just
  // reported, with a usable config one slot along.
  // `checkFailed` too, as it was while it rode in `unreadable`: doctor could
  // not finish reading the row, so it does not know the contents either.
  return (
    !c.unavailable &&
    c.exists &&
    !c.malformed &&
    c.unreadable === null &&
    c.checkFailed === null &&
    c.unloadable === null &&
    c.entryUnspliceable === null &&
    c.containerUnspliceable === null &&
    c.containerBlocked === null
  );
}

/** True for every probe state renderClientStatus describes as "the client
 *  cannot start yaw-mcp", plus a config doctor could not read at all -- which
 *  it cannot vouch for either way, and the header's exit-0 promise ("every
 *  config file parsed cleanly") does not hold for.
 *
 *  EXCEPT a transient read (isTransientRead). Yaw Terminal polls `doctor
 *  --json`, and one AV / indexer handle race must not flip a healthy machine's
 *  diagnosis to "Warnings need attention" for the length of a poll. The
 *  CLIENTS line still says what happened (renderClientStatus); it just does
 *  not move the exit code. */
function clientCannotLaunch(c: ClientProbeResult): boolean {
  return (
    (c.unreadable !== null && !isTransientRead(c)) ||
    // A check that threw: doctor cannot vouch for the entry either way.
    c.checkFailed !== null ||
    c.malformed ||
    // Only WITH our entry in it. The file's client loads no server from it
    // either way, but a strict file yaw-mcp was never installed to is the
    // blocked-container case ("install refuses this file" is advice, and a
    // commented `.mcp.json` in a checkout must not drag a working machine to
    // exit 2); a strict file that HOLDS the "mcp" entry is the state this
    // fold exists for -- the CLIENTS row says the entry is not loading while
    // DIAGNOSIS said "All good", on --json too.
    (c.unloadable !== null && c.hasMcpEntry) ||
    // The same fold one level up the file: our entry sits in a file whose
    // client refuses to load it over a TOP-LEVEL setting -- Codex's
    // `mcp_optional_startup_grace_ms` at -1, "0" or 0.0, which a Codex that
    // reads the key (0.151 on, whose source types it as a u64) stops on at
    // startup, measured on 0.156.1: "failed to load bootstrap configuration",
    // exit 1 -- or at an integer no release loads. The client starts nothing
    // from that file, ours included, which is this fold's definition, and the
    // CLIENTS line no longer reads OK. Only WITH our entry, for the reason the
    // strict-file line above gives: a file yaw-mcp was never installed to is
    // advice (the CLIENTS line carries it), not a fault of this setup.
    //
    // A MISSING top-level setting is not here, on the precedent of a legacy
    // entry beside a working one: the file loads and yaw-mcp starts, and what
    // the missing key costs depends on the client (Codex 0.151 and later give
    // optional servers one shared second to start and leave a slower yaw-mcp
    // out of that whole session; an older Codex does not read the key) -- a
    // degraded setup with an install run that fixes it, which the CLIENTS line
    // and DIAGNOSIS (rootDefaultSteps) name, not one that cannot launch. Folding
    // it would take every Codex setup installed before the key existed to exit
    // 2, and the Yaw Terminal panel that polls `doctor --json` to "Warnings
    // need attention", over a step the report already gives.
    (c.hasMcpEntry && c.rootDefaults.some((d) => d.state === "refused" || d.state === "refused-every-release")) ||
    c.launchCommandMissing !== null ||
    c.launchOamEntryMissing !== null ||
    c.launchOamNotAbsolute !== null ||
    // An entry with neither a command to spawn nor an endpoint to connect to
    // (`"mcp": {}`): the client has nothing to start from it.
    c.launchNoCommand
  );
}

/**
 * The client probe states doctor folds into `config.warnings`, one per
 * (client, scope), in the house `<path>: <message>` shape every other warning
 * uses.
 *
 * WHY: the exit code and DIAGNOSIS derive from config.warnings ALONE, and the
 * CLIENTS section never fed it. So a ~/.claude.json that was malformed, or
 * whose entry named a launch command that no longer exists, printed "the
 * client cannot start yaw-mcp" under CLIENTS and then "All good. yaw-mcp
 * should start cleanly." under DIAGNOSIS, exit 0 -- on --json too, where Yaw
 * Terminal reads `.diagnosis` and `.warnings` and showed All good. Folding is
 * the same fix foldBundleWarnings and the trial-GC failures got: the WARNINGS
 * block, the always-on stderr stream and the exit-2 gate all see it, on both
 * surfaces, in the same order (trust -> bundle -> trials -> clients).
 *
 * Only the cannot-launch states qualify. "not configured", "present, no
 * entry" and a lone legacy entry are ordinary (a client the user never
 * installed to); a PATH-resolved `npx` entry is the healthy default; a
 * launch path written for another OS is unverifiable, not broken; a
 * top-level setting the row adds that the file does not have yet (Codex's
 * startup grace) is a next step for DIAGNOSIS, not a fault. None of them
 * may drag a working machine to exit 2.
 *
 * NOT one warning per probe. The fold key is (file, client) plus one of two
 * things. A FILE-level state -- malformed, unreadable -- is keyed on the
 * state's NAME: Claude Code's user and local scopes read the SAME
 * ~/.claude.json (different containers inside it), so such a state is true
 * of both scopes at once, and a per-probe fold said the same thing about the
 * same file twice with only the scope label changed. Every other state is
 * ENTRY-level and keyed on the row's container path: two scopes with their
 * own containers come out one line each, while two scopes that resolve to
 * the very same container (Codex CLI user and project, with cwd at home) fold
 * to one. Folded scopes are listed on the one line ("Claude Code (user,
 * local)") under the first grouped row's wording. Insertion order is kept,
 * so the list reads in probe order like the CLIENTS section above it.
 */
function clientLaunchWarnings(clients: readonly ClientProbeResult[]): string[] {
  const grouped = new Map<string, { path: string; client: string; scopes: string[]; status: string }>();
  for (const c of clients) {
    if (!clientCannotLaunch(c)) continue;
    const { client, status } = describeClient(c);
    // Malformed is file-level, but its line names the row's OWN install
    // command (a project-scope file needs `--scope project`), so the status
    // text now differs per scope and cannot be the key. Keyed on the state
    // instead; the folded line keeps the first grouped row's wording -- for
    // Claude Code's (user, local) pair on ~/.claude.json, the user scope's.
    // FILE-level states are keyed on the state NAME, so they fold across every
    // scope reading that file -- what keeps Claude Code (user, local) on one
    // line. Both are listed explicitly rather than inferred from the rendered
    // status, because they got there for opposite reasons: `malformed` names
    // the row's own install command and so reads differently per scope (which
    // is why it needed a literal key even before containers were involved),
    // while `unreadable` carries no install command and so read IDENTICALLY
    // per scope -- the old status key folded it by accident. Keying that one on
    // the container split a single unreadable ~/.claude.json into a (user) and
    // a (local) line, byte-identical apart from the scope label. `unloadable`
    // is deliberately NOT here: it names the install command too, so it has
    // always come out one line per scope. Nor is `checkFailed`: it is a throw
    // from one row's own entry or container walk, not a fact about the file,
    // and folding it file-wide put one scope's failure under every scope
    // reading that file. The ONE exception is the outer catch in
    // classifyProbeContent (checkFailedFileLevel): that throw is in the walk
    // before any entry, so it describes the whole file and has no container to
    // key on -- it is keyed on the state, like `unreadable`.
    //
    // ENTRY-level states key on the CONTAINER rather than on the rendered
    // status. Status embeds the scope's own install command, so two probes
    // that are literally the same entry -- Codex CLI's user and project
    // scopes, which resolve to the same file AND the same `mcp_servers`
    // table whenever the process cwd is the home directory, as it is under
    // Yaw Terminal -- differed by the string "--scope project" alone and
    // printed one identical fault twice, each line naming a remedy that was
    // wrong for the other. Container identity is what actually decides
    // whether two probes describe one entry or two.
    const fileLevel = c.malformed
      ? "malformed"
      : c.unreadable !== null
        ? "unreadable"
        : c.checkFailedFileLevel
          ? "checkFailed"
          : null;
    const key =
      fileLevel !== null ? `${c.path}\0${client}\0${fileLevel}` : `${c.path}\0${client}\0${c.containerPath.join(".")}`;
    const seen = grouped.get(key);
    if (seen) seen.scopes.push(c.scope);
    else grouped.set(key, { path: c.path, client, scopes: [c.scope], status });
  }
  return [...grouped.values()].map((g) => `${g.path}: ${g.client} (${g.scopes.join(", ")}) ${g.status}`);
}

/**
 * The DIAGNOSIS next steps for a row's top-level defaults that a file holding
 * our entry does not set -- `mcp_optional_startup_grace_ms = 0` in a Codex
 * config.toml written before install added it: the setup in which Codex 0.151
 * and later leave yaw-mcp's tools out of the whole session whenever it takes
 * more than a second to start (measured on 0.156.1, where its npx start took
 * from 3 to more than 35 s). One sentence per (file, key), in probe order,
 * worded after install's own `Added <key> = <value> to <file>: <why>.` line,
 * naming the run that adds it.
 *
 * WHY a step and not a warning: see the missing-setting note in
 * clientCannotLaunch -- the precedent is the legacy entry beside a working
 * one, which is a CLIENTS note and no warning. The step comes on top of that
 * note because the key fixes a failure the user can SEE (Codex leaving
 * yaw-mcp's tools out), and DIAGNOSIS is the part of the report everyone
 * reads; a clause at the end of one CLIENTS row among a dozen is not.
 * Printed on BOTH DIAGNOSIS branches (after "All good" and after "Warnings
 * above need attention"), unlike the no-servers lines: nothing a warning
 * says makes this step moot, and holding it back until the warnings are
 * fixed would take a second doctor run to learn it. The --json summary ends
 * with the same sentences, so the two surfaces cannot word it apart.
 *
 * Keyed on the FILE, not the scope: Codex's user and project scopes read one
 * config.toml whenever the cwd is the home directory (Yaw Terminal's
 * sidecar), and one key in one file is one step. The first scope's command is
 * named, as the warning fold keeps the first grouped row's wording; either
 * scope's run writes that file.
 *
 * Only rows with our entry where an install run is the remedy. An entry whose
 * launch path is for another OS is skipped (an install run here would rewrite
 * that entry for THIS OS -- its CLIENTS line gives the by-hand step instead).
 * The entry-less rows are left out because their own "run install" line
 * already adds the key.
 */
function rootDefaultSteps(clients: readonly ClientProbeResult[]): string[] {
  const steps = new Map<string, string>();
  for (const c of clients) {
    if (!c.hasMcpEntry || c.launchForeignPath !== null) continue;
    for (const d of c.rootDefaults) {
      if (d.state !== "missing") continue;
      const key = `${c.path}\0${d.key}`;
      if (steps.has(key)) continue;
      steps.set(
        key,
        `Run \`${installCommandFor(c)}\` to add ${d.key} = ${JSON.stringify(d.recommended)} to ${c.path}: ${d.why}.`,
      );
    }
  }
  return [...steps.values()];
}

export async function runDoctor(opts: DoctorOptions = {}): Promise<DoctorResult> {
  if (opts.json) return runDoctorJson(opts);

  const lines: string[] = [];
  const write = opts.out ?? createStreamWriter(process.stdout);
  const print = (s = ""): void => {
    lines.push(s);
    write(`${s}\n`);
  };

  const { cwd, home, appData, os, env, readOnly, timestamp, config, trustProbe, claudeConfigDir, clientEnv } =
    await collectDoctorBase(opts);

  print(`yaw-mcp doctor -- ${timestamp}`);
  print(`yaw-mcp version: ${VERSION}`);
  print(`platform: ${os}`);
  // Only on a read-only run, so an ordinary report is unchanged -- the text
  // counterpart of the --json `readOnly` field.
  if (readOnly) {
    print(
      `mode: read-only (${READONLY_DIAGNOSTICS_ENV} is set) -- no trial sweep, no config migration, no registry-cache write`,
    );
  }
  print("");
  const registryCache = registryCacheFor(opts, home, readOnly);

  print("CONFIG FILES");
  if (config.loadedFiles.length === 0) {
    print("  (none -- using defaults + env)");
  } else {
    for (const f of config.loadedFiles) {
      print(`  ${f.scope.padEnd(7)} ${f.path}${schemaSuffix(f)}`);
    }
  }
  print("");

  // Project YAW-MCP.md that reaches the model from an unapproved project dir
  // (see guide.ts). Informational, NOT folded into config.warnings: the setup
  // is legitimate, so it must not drive exit 2 the way the bundles gate does.
  const projectGuide = await loadProjectGuide(cwd, home, env).catch(() => null);
  renderProjectGuideSection({ guide: projectGuide, print });

  // Behavior-modifier env vars that yaw-mcp actually reads at runtime.
  // Surfaced here so support diagnostics can see at a glance whether an
  // override is active (e.g., "my auto-load isn't working" — doctor
  // says AUTO_LOAD is not set). DISABLE_PERSISTENCE has its own dedicated
  // section and is intentionally omitted.
  renderEnvSection({ env, print });

  // oam runtime visibility — which runtime each server would ACTUALLY get
  // (oam vs node) and why. The oam spawn-rewrite falls back to node
  // silently by design (oam absent / below min / non-node command), so
  // this section is where that fallback becomes visible.
  const oamStatus = await collectOamRuntimeStatus({
    env,
    cwd,
    home,
    probeFn: opts.oamProbe ?? probeOam,
    sidecarLatest: sidecarLatestFetcher(opts, registryCache),
    platform: opts.platform,
  });
  // bundles.json diagnostics (unparseable file, bad schema version, invalid
  // defaultRuntime, skipped server entries) come back from the loader the
  // collector already ran. They were DISCARDED here, which is how a hand-edited
  // bundles.json that no longer parses -- every server gone -- still printed
  // "All good" and exited 0. See foldBundleWarnings.
  config.warnings = [
    ...config.warnings,
    ...foldBundleWarnings(oamStatus.bundleWarnings, trustProbe),
    ...oamStatus.git.warnings,
  ];
  renderOamRuntimeSection({
    status: oamStatus,
    print,
    os,
    now: opts.now ?? Date.now,
    platform: opts.platform ?? process.platform,
  });

  // Secret vault: what is stored, which servers reference it, and whether a
  // passphrase is available to unlock it. This is the only surface that
  // connects a `${secret:NAME}` in bundles.json to the env var that makes it
  // work -- without it, "my server won't start" has no visible cause short of
  // reading the spawn error. Informational; see renderVaultSection for why it
  // never becomes a warning.
  renderVaultSection({
    status: await collectVaultStatus({
      home,
      env,
      servers: oamStatus.servers,
      bundlesPath: oamStatus.bundlesPath,
      bundlesExtends: oamStatus.bundlesExtends,
    }),
    print,
    os,
    home,
  });

  // Servers whose tool surface differs from its pin (tool-pins.ts). Printed
  // only when there is one; informational -- see renderToolPinSection for why
  // it never becomes a warning.
  renderToolPinSection({ status: await collectToolPinStatus({ home, env, servers: oamStatus.servers }), print });

  // state.json, peeked and loaded ONCE for both the STATE and RELIABILITY
  // sections -- by the same helper the --json path uses, so the two surfaces
  // read the file identically. See collectStateStatus.
  const {
    disabled: persistenceDisabled,
    filePath: stateFilePath,
    peek: statePeek,
    persisted: persistedState,
  } = await collectStateStatus({ env, home });

  // Persisted cross-session state — ~/.yaw-mcp/state.json. Shows whether
  // persistence is disabled by env, and otherwise reports the file path
  // + how fresh the snapshot is + how much signal it carries.
  renderStateSection({
    filePath: stateFilePath,
    disabled: persistenceDisabled,
    persisted: persistedState,
    peek: statePeek,
    print,
    now: opts.now,
  });

  // Reliability roll-up — pulls flaky namespaces from the same
  // state.json the STATE section introspected. Same definition as the
  // cross-session block in mcp_connect_health, so "flaky" means the
  // same thing whether you check via the LLM or via the CLI.
  renderReliabilitySection({ disabled: persistenceDisabled, persisted: persistedState, print, now: opts.now });

  // Trial GC + live-trial readout. Runs the expired-trial sweep first
  // so the readout shows the post-GC state (no stale "expired" rows
  // hanging around). Best-effort: any sweep failure is logged via
  // try-cmd's debug logger; doctor itself never errors out on it.
  // Un-finishable expired trials come back as warnings and are folded into
  // config.warnings, so the text path gates exit 2 exactly like --json does
  // for the same state (they used to diverge: text printed the line and
  // exited 0 "All good", json exited 2).
  // A read-only run sweeps nothing; its expired trials come back as warnings
  // too (see collectTrialStatus), folded at this same position.
  const trialWarnings = await renderTrialsSection({ home, print, now: opts.now, readOnly });
  if (trialWarnings.length > 0) config.warnings = [...config.warnings, ...trialWarnings];

  // Probe every supported client/scope combo on the current OS, against the
  // CLAUDE_CONFIG_DIR-aware paths collectDoctorBase resolved.
  const clients = probeClients({
    home,
    os,
    cwd,
    claudeConfigDir,
    clientEnv,
    appData,
    platform: opts.platform,
    readClientConfig: opts.readClientConfig,
    allSites: true,
  });
  print("INSTALLED CLIENTS (probed config files)");
  for (const c of clients) {
    const { label, status } = describeClient(c);
    print(`  ${label}: ${status}`);
    print(`    ${c.path}`);
  }
  print("");
  // A client that cannot start yaw-mcp is a WARNING, not just a CLIENTS
  // line -- see clientLaunchWarnings. Folded last (trust -> bundle -> trials
  // -> clients); the --json path folds the same helper at the same position.
  config.warnings = [...config.warnings, ...clientLaunchWarnings(clients)];

  // Every yaw-mcp copy the machine runs against the one Yaw Terminal bundles
  // (see CopiesStatus). Folded right after the clients, on both paths.
  const copies = collectCopiesStatus({ doctor: opts, clients });
  renderCopiesSection(copies.status, print);
  config.warnings = [...config.warnings, ...copies.warnings];

  if (config.warnings.length > 0) {
    print("WARNINGS");
    for (const w of config.warnings) print(`  ! ${w}`);
    print("");
  }

  // Shell-history CLI-shadow scan. Reads recent bash/zsh/PowerShell
  // history lines and flags any that invoked a CLI an MCP server
  // shadows (per the static registry in cli-shadows.ts). Non-fatal —
  // purely informational. History files may not exist, may be
  // unreadable, or may use a format we can't parse; any failure is
  // silently skipped and this section is omitted.
  const shadowHits = scanShellHistoryForShadows({ home, env });
  if (shadowHits.length > 0) {
    print("SHADOWED CLI USAGE (recent shell history)");
    print("  Commands below have MCP servers that can replace them;");
    print("  activate the server and prefer its tools over the CLI.");
    for (const hit of shadowHits) {
      const pluralHit = hit.count === 1 ? "time" : "times";
      print(`  ${hit.cli.padEnd(12)} ${hit.count} ${pluralHit} -> server(s): ${hit.namespaces.join(", ")}`);
    }
    print("");
  }

  // Freshness check: is this binary behind the npm registry? Skip in
  // source ("dev") mode and absorb any network error silently — a
  // stale-version warning that depends on an external service must not
  // block the diagnostic. Times out after DOCTOR_REGISTRY_TIMEOUT_MS to keep
  // doctor snappy -- see that constant for why doctor's budget is shorter than
  // upgrade's. The skip rule itself lives in registrySkipCheck (below), and a
  // fresh answer from the 24 h registry cache skips the request (selfLatest).
  const latest = await selfLatest(opts, registryCache);
  const effectiveVersion = opts.currentVersion ?? VERSION;
  const staleHint = latest && effectiveVersion !== "dev" && compareSemver(effectiveVersion, latest) < 0 ? latest : null;
  if (staleHint) {
    // Method-aware so the hint is always the user's TERMINAL action --
    // never a command that turns around and prints another command.
    // Refinement consults `npm prefix -g` for the ambiguous methods
    // (auto-skipped under vitest; see refineInstallMethod).
    const effectiveArgvPath = opts.argvPath ?? process.argv[1];
    const method = (await detectSea())
      ? "binary"
      : await refineInstallMethod(detectInstallMethod(effectiveArgvPath), effectiveArgvPath);
    print("UPGRADE AVAILABLE");
    if (method === "bundled-app") {
      print(`  Running ${effectiveVersion}; npm latest is ${staleHint}. This copy ships inside`);
      print("  Yaw Terminal and updates with the app -- update Yaw Terminal to get it.");
    } else if (method === "npx") {
      // True only for an entry that runs @yawlabs/mcp@latest: npx re-resolves
      // that tag on each spawn, and an entry without it keeps its cached copy
      // (upgrade-cmd's NPX_LATEST_CAVEAT says the same thing about the same
      // install method).
      print(`  Running ${effectiveVersion}; npm latest is ${staleHint}. npx fetches the latest`);
      print("  on each spawn -- restart your MCP client to pick it up if its entry runs");
      print("  @yawlabs/mcp@latest; otherwise re-run `yaw-mcp install <client>`.");
    } else if (method === "binary") {
      print(`  Running ${effectiveVersion}; npm latest is ${staleHint}. This is a standalone`);
      print(`  binary; ${BINARY_RETIRED_HINT}`);
    } else if (GLOBAL_UPGRADE_METHODS.includes(method) && copies.status.bundled.version !== null) {
      // A global copy on a Yaw Terminal machine is held at the bundled version
      // (`upgrade --run` aligns to it, and Yaw re-aligns at launch), so
      // `upgrade --run` is not the way to npm's latest here. COPIES above
      // reports whether it is on the bundled version.
      print(`  Running ${effectiveVersion}; npm latest is ${staleHint}. Yaw Terminal keeps this global`);
      print(`  copy at the version it bundles (${copies.status.bundled.version}) -- update Yaw Terminal to move`);
      print("  both, or run `yaw-mcp upgrade --run --latest` (Yaw Terminal realigns it at its next launch).");
    } else if (
      method === "global-npm" ||
      method === "pnpm-global" ||
      method === "bun-global" ||
      method === "local-node-modules"
    ) {
      print(`  Running ${effectiveVersion}; npm latest is ${staleHint}. To upgrade in place:`);
      print("");
      print("    yaw-mcp upgrade --run");
    } else {
      const plan = buildUpgradePlan({ current: effectiveVersion, latest: staleHint, method });
      print(`  Running ${effectiveVersion}; npm latest is ${staleHint}. To upgrade:`);
      print("");
      print(`    ${plan.command ?? "npm install -g @yawlabs/mcp@latest"}`);
    }
    print("");
  }

  let exitCode = 0;
  // Warnings are emitted to stderr UNCONDITIONALLY so a pipeline that
  // captures only stdout still sees them. The text WARNINGS section above
  // is part of the human report (stdout); the stderr stream below is the
  // always-on signal.
  const writeErr = opts.err ?? createStreamWriter(process.stderr);
  if (config.warnings.length > 0) {
    for (const w of config.warnings) writeErr(`warning: ${w}\n`);
  }
  // Any warning is exit 2. See the exit-code note at the top of this file:
  // this gate must stay unconditional. The old form ran the warning branch
  // only when a token was resolved, so once account mode went away a
  // malformed config would have exited 0 with the warnings buried.
  print("DIAGNOSIS");
  if (config.warnings.length > 0) {
    exitCode = 2;
    print("  Warnings above need attention.");
  } else {
    print(
      staleHint ? "  Healthy, but an upgrade is available (see above)." : "  All good. yaw-mcp should start cleanly.",
    );
    // "All good" is true and incomplete on a machine with nothing configured:
    // yaw-mcp starts, serves its meta-tools, and has no servers to load.
    // Appended rather than replacing the verdict -- the setup really is
    // healthy, and this is the next step, not a fault.
    if (oamStatus.servers.length === 0) {
      print("  No MCP servers are configured yet, so it will start with none loaded.");
      print("  Add one with `yaw-mcp add <slug>`; `yaw-mcp search <text>` finds slugs.");
    }
  }
  // A top-level setting a client row adds that a file holding our entry does
  // not have yet (Codex's startup grace): a next step on either branch, never
  // a warning -- see rootDefaultSteps.
  for (const step of rootDefaultSteps(clients)) print(`  ${step}`);

  return { exitCode, lines, snapshot: { version: VERSION, config, clients } };
}

/** ISO string for a persisted epoch-ms stamp, or null when it is outside the
 *  range a Date can hold (toISOString throws RangeError there). state.json is
 *  hand-editable and its loader bounds neither stamp from above, so one
 *  nanosecond-scale value would otherwise reject the whole --json run. */
function isoOrNull(ms: number): string | null {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// JSON counterpart to runDoctor. Same collectors as the text path (so the
// two surfaces cannot drift on a fact), but NOT the same order of
// collection: the text path interleaves its reads with printing, and this
// one gathers each block where its JSON field is built. The one ordering
// constraint both paths share is that the trial GC pass runs BEFORE the
// client probe (see the collectTrialStatus note below). No print calls --
// emits a single JSON blob so pipelines and dashboards can consume the
// diagnostic without parsing the text layout.
async function runDoctorJson(opts: DoctorOptions): Promise<DoctorResult> {
  const lines: string[] = [];
  const write = opts.out ?? createStreamWriter(process.stdout);

  // Same collection prologue as the text path -- option defaults, config load,
  // project-trust fold, CLAUDE_CONFIG_DIR -- so `doctor --json` reports the
  // gate in `.warnings` and exits 2 identically. See collectDoctorBase.
  const { cwd, home, appData, os, env, readOnly, timestamp, config, trustProbe, claudeConfigDir, clientEnv } =
    await collectDoctorBase(opts);
  const registryCache = registryCacheFor(opts, home, readOnly);

  // Trial GC + readout, through the same collector as the text path's TRIALS
  // section (collectTrialStatus). On an ordinary run the --json path MUST run
  // gcExpiredTrials too, so `doctor` and `doctor --json` have the SAME
  // persistent side effects (peel expired entries out of client configs,
  // delete markers). Previously the JSON path returned early and skipped GC
  // entirely, leaving expired trials wired up while the snapshot said nothing
  // about them. That is the rule's point: an expired trial must never sit in
  // a client config unreported to the consumer reading this blob.
  //
  // A read-only run (YAW_MCP_READONLY_DIAGNOSTICS) keeps that promise without
  // the write: it sweeps nothing, and every expired trial comes back in
  // `trials.unswept` AND as a warning (so the run exits 2), with the command
  // that sweeps it -- never dropped, never listed as live. Both surfaces take
  // the same branch because both ask the one collector.
  //
  // Runs BEFORE probeClients, matching the text path (renderTrialsSection GCs
  // at its own section, then the CLIENTS section probes). gcExpiredTrials
  // REWRITES client config files to peel expired `yaw-mcp-try-*` entries out,
  // so probing first would snapshot pre-GC configs and report entries this
  // same run just deleted. This is the one ordering constraint the header
  // above says both paths share.
  const trialStatus = await collectTrialStatus({ home, now: opts.now, readOnly });
  const { scan: trialScan, gc: trialGc } = trialStatus;

  const clients = probeClients({
    home,
    os,
    cwd,
    claudeConfigDir,
    clientEnv,
    appData,
    platform: opts.platform,
    readClientConfig: opts.readClientConfig,
    allSites: true,
  });

  // Same project-guide probe as the text path's PROJECT GUIDE section.
  const guide = await loadProjectGuide(cwd, home, env).catch(() => null);
  const projectGuide: DoctorJsonSnapshot["projectGuide"] = guide
    ? { path: guide.path, unapproved: guide.unapproved === true }
    : null;

  const envVarNames = DOCTOR_ENV_VARS.map((v) => v.name);
  // DEPRECATED key, seeded first so it keeps its position in the emitted
  // object. YAW_MCP_POLL_INTERVAL configured the remote config poll loop,
  // which went with the hosted backend; nothing reads the var any more, so
  // it reports null even when it IS set. The key survives the deprecation
  // window so `.env.YAW_MCP_POLL_INTERVAL` consumers don't break on a
  // missing property. Dropped in a later release.
  const envOverrides: Record<string, string | null> = { YAW_MCP_POLL_INTERVAL: null };
  for (const name of envVarNames) {
    const raw = env[name];
    envOverrides[name] = raw === undefined || raw === "" ? null : raw;
  }

  // STATE + RELIABILITY section data, from the SAME helper the text path uses
  // (collectStateStatus), so the two surfaces cannot disagree about what
  // state.json is. They used to carry separate copies of this prologue, and
  // the copies differed on whether a missing file was loaded. The peek it
  // returns is what keeps a corrupt / stale-schema / unreadable state.json
  // from being reported here as healthy-and-fresh (loadState swallows those
  // into an empty state) while `doctor` (text) calls it out.
  const {
    disabled: persistDisabled,
    filePath: stateFilePath,
    peek: statePeek,
    persisted,
  } = await collectStateStatus({ env, home });
  const state: DoctorJsonSnapshot["state"] = ((): DoctorJsonSnapshot["state"] => {
    if (persistDisabled || statePeek === null) {
      return {
        disabled: true,
        status: "disabled",
        detail: null,
        path: null,
        savedAt: null,
        learningEntries: null,
        packHistoryEntries: null,
        toolCacheEntries: null,
        prewarmFailures: null,
      };
    }
    if (statePeek.kind === "missing") {
      // Nothing on disk, so nothing to load: the counts are zero by
      // construction. Zero -- not the null the unusable cases below report --
      // is what keeps "never written" distinguishable from "could not be
      // read" for a consumer, and it is the shape this block has always
      // emitted for a missing file.
      return {
        disabled: false,
        status: "missing",
        detail: null,
        path: stateFilePath,
        savedAt: null,
        learningEntries: 0,
        packHistoryEntries: 0,
        toolCacheEntries: 0,
        prewarmFailures: 0,
      };
    }
    if (!persisted) {
      return {
        disabled: false,
        status: statePeek.kind,
        detail: statePeekDetail(statePeek),
        path: stateFilePath,
        savedAt: null,
        learningEntries: null,
        packHistoryEntries: null,
        toolCacheEntries: null,
        prewarmFailures: null,
      };
    }
    // On the rows, not savedAt alone: see stateNeverSaved. savedAt itself is
    // null whenever it is 0, rows or not, as `yaw-mcp status` reports it.
    const fresh = stateNeverSaved(persisted);
    return {
      disabled: false,
      status: statePeek.kind,
      detail: null,
      path: stateFilePath,
      savedAt: persisted.savedAt === 0 ? null : isoOrNull(persisted.savedAt),
      learningEntries: fresh ? 0 : Object.keys(persisted.learning).length,
      packHistoryEntries: fresh ? 0 : persisted.packHistory.length,
      toolCacheEntries: fresh ? 0 : Object.keys(persisted.toolCache).length,
      prewarmFailures: fresh ? 0 : Object.keys(persisted.prewarmFailures ?? {}).length,
    };
  })();

  // Reliability rollup — same selectFlakyNamespaces path as renderReliabilitySection
  // and mcp_connect_health, so all three surfaces agree on "flaky."
  const reliability: DoctorJsonSnapshot["reliability"] = [];
  // No savedAt gate: a file whose timestamp did not parse still loads its
  // learning rows (see stateNeverSaved), and an empty map selects nothing.
  if (!persistDisabled && persisted) {
    const entries = Object.entries(persisted.learning).map(([namespace, usage]) => ({ namespace, usage }));
    for (const { namespace, usage } of selectFlakyNamespaces(entries, 5)) {
      reliability.push({
        namespace,
        dispatched: usage.dispatched,
        // `succeeded` is a graded-reward SUM (learning.ts), so adding [0,1]
        // rewards can leave IEEE-754 noise (e.g. 48.00000000000001). Round for
        // a clean diagnostic; successRate stays computed from the raw value.
        succeeded: Math.round(usage.succeeded * 1000) / 1000,
        successRate: usage.succeeded / usage.dispatched,
        lastUsedAt: isoOrNull(usage.lastUsedAt),
      });
    }
  }

  const shellShadows = scanShellHistoryForShadows({ home, env });

  const trials: DoctorJsonSnapshot["trials"] = {
    cleared: trialGc.cleared,
    failed: trialGc.failed,
    failures: trialGc.failures,
    live: trialScan.live.map(({ marker, msUntilExpiry }) => ({
      slug: marker.slug,
      clientName: marker.clientName,
      clientPath: marker.clientPath,
      msUntilExpiry,
    })),
    malformed: trialScan.malformed,
    // Read-only runs only, so an ordinary run's `trials` block is unchanged
    // (see DoctorJsonSnapshot.trials.unswept).
    ...(readOnly
      ? {
          unswept: trialStatus.unswept.map(({ marker, path, msUntilExpiry }) => ({
            slug: marker.slug,
            clientName: marker.clientName,
            clientPath: marker.clientPath,
            markerPath: path,
            msSinceExpiry: Math.max(0, -msUntilExpiry),
          })),
          sweepHint: trialStatus.unswept.length > 0 ? TRIAL_SWEEP_HINT : null,
        }
      : {}),
  };

  // oam runtime block — same collector as the text path's OAM RUNTIME
  // section, so the two surfaces can't drift.
  const oamStatus = await collectOamRuntimeStatus({
    env,
    cwd,
    home,
    probeFn: opts.oamProbe ?? probeOam,
    sidecarLatest: sidecarLatestFetcher(opts, registryCache),
    platform: opts.platform,
  });
  // Identical fold to the text path -- a malformed bundles.json must reach
  // `.warnings` and exit 2 on both surfaces.
  config.warnings = [
    ...config.warnings,
    ...foldBundleWarnings(oamStatus.bundleWarnings, trustProbe),
    ...oamStatus.git.warnings,
  ];
  // Same collector as the text path's SECRET VAULT section. Emitted
  // unconditionally here (the text section hides itself when there is no
  // vault, no refs and no plaintext credential) so a consumer can read `.vault` without a presence
  // check. Names and booleans only -- never a value, never the passphrase.
  const vault = await collectVaultStatus({
    home,
    env,
    servers: oamStatus.servers,
    bundlesPath: oamStatus.bundlesPath,
    bundlesExtends: oamStatus.bundlesExtends,
  });
  // Same collector as the text path's TOOL SURFACE section; informational on
  // both, so it is a block of its own and never a `.warnings` entry.
  const toolPins = await collectToolPinStatus({ home, env, servers: oamStatus.servers });
  // Trial-GC failures (or, on a read-only run, the unswept expired trials)
  // fold AFTER the bundle warnings, matching the text path's order (trust ->
  // bundle -> trials) so the two surfaces emit the same warning list in the
  // same order. The strings come from collectTrialStatus, the collector the
  // text path uses, so they cannot drift on content either.
  if (trialStatus.warnings.length > 0) {
    config.warnings = [...config.warnings, ...trialStatus.warnings];
  }
  // Client cannot-launch states fold LAST, through the same helper and at the
  // same position as the text path (trust -> bundle -> trials -> clients), so
  // `.warnings` and `.diagnosis` say what the text report says.
  config.warnings = [...config.warnings, ...clientLaunchWarnings(clients)];
  // COPIES, through the text path's collector and at its position.
  const copies = collectCopiesStatus({ doctor: opts, clients });
  config.warnings = [...config.warnings, ...copies.warnings];
  const oamRuntime: DoctorJsonSnapshot["oamRuntime"] = {
    binary: oamStatus.probe.bin,
    version: oamStatus.probe.version,
    belowMin: oamStatus.probe.belowMin,
    minVersion: MIN_OAM_VERSION,
    failure: oamStatus.probe.failure,
    failureDetail: oamStatus.probe.failureDetail,
    defaultRuntime: oamStatus.dflt.runtime,
    defaultRuntimeSource: oamStatus.dflt.source,
    defaultRuntimePath: oamStatus.dflt.path,
    servers: oamStatus.servers.map((s) => ({
      namespace: s.namespace,
      runtime: s.info.runtime,
      reason: s.info.reason,
      ...(s.source !== undefined ? { source: s.source } : {}),
    })),
    ...(oamStatus.bundlesExtends ? { bundlesExtends: oamStatus.bundlesExtends } : {}),
    // The marker that `servers: []` above is unknown, not empty -- the text
    // path's "unknown -- could not read bundles.json" line, scrubbed the same.
    bundlesUnreadable: oamStatus.bundlesUnreadable,
    // Mirrored, not dropped. collectOamRuntimeStatus already pays for these
    // reads on both paths, and the text renderer has always printed them --
    // emitting only on the text path made the shared-collector claim above
    // false and hid the one machine-level fact from every --json consumer.
    managed: oamStatus.managed,
    git: oamStatus.git.entries,
  };

  // DEPRECATED key, emitted with its original nested shape (both members
  // null) so `doctor --json` output is unchanged for consumers during the
  // deprecation window. See DoctorJsonSnapshot.backgroundPosters.
  const backgroundPosters: DoctorJsonSnapshot["backgroundPosters"] = { analytics: null, toolReport: null };

  // Mirrors the text path's hook handling (see runDoctor and
  // registrySkipCheck): an explicit registryFetch bypasses the VITEST guard,
  // and currentVersion overrides the build-time VERSION. opts.argvPath is
  // intentionally unused here -- the JSON snapshot's upgrade block carries no
  // install method. Same registry cache as the text path (selfLatest).
  const latest = await selfLatest(opts, registryCache);
  const effectiveVersion = opts.currentVersion ?? VERSION;
  const stale = latest !== null && effectiveVersion !== "dev" && compareSemver(effectiveVersion, latest) < 0;

  let exitCode = 0;
  let summary: string;
  // Always-on warning stream: mirrors the text path so JSON-mode pipelines
  // that capture stdout (the JSON blob) still surface config warnings on
  // stderr even when the exit code is 0.
  const writeErrJson = opts.err ?? createStreamWriter(process.stderr);
  if (config.warnings.length > 0) {
    for (const w of config.warnings) writeErrJson(`warning: ${w}\n`);
  }
  // Unconditional warning gate, identical to the text path.
  if (config.warnings.length > 0) {
    exitCode = 2;
    summary = "Warnings need attention.";
  } else {
    summary = stale ? "Healthy, but an upgrade is available." : "All good. yaw-mcp should start cleanly.";
    // Same sentence the text path appends, for the same reason: a consumer
    // reading `.diagnosis.summary` alone (Yaw Terminal does) would otherwise
    // render an unqualified "All good" for a setup that loads no servers.
    // The oamRuntime.servers array beside it has always carried the count;
    // the summary is what gets shown.
    if (oamStatus.servers.length === 0) {
      summary += " No MCP servers are configured yet -- add one with `yaw-mcp add <slug>`.";
    }
  }
  // The text path's DIAGNOSIS steps, word for word and on both branches as
  // there (rootDefaultSteps), so `.diagnosis.summary` -- what the Yaw Terminal
  // panel shows -- tells a Codex setup without the startup grace the same
  // thing the text report does.
  for (const step of rootDefaultSteps(clients)) summary += ` ${step}`;

  const snapshotJson: DoctorJsonSnapshot = {
    timestamp,
    version: VERSION,
    platform: os,
    // Present only on a read-only run -- see DoctorJsonSnapshot.readOnly.
    ...(readOnly ? { readOnly: true as const } : {}),
    // DEPRECATED keys, emitted with their original nested shape and null
    // members so `doctor --json` stays parseable for consumers reading
    // `.token.source` / `.apiBase.value`. See DoctorJsonSnapshot.
    token: { fingerprint: null, source: null },
    apiBase: { value: null, source: null },
    loadedFiles: config.loadedFiles.map((f) => ({
      scope: f.scope,
      path: f.path,
      ...(f.version !== undefined ? { schemaVersion: f.version } : {}),
      schemaAhead: f.version !== undefined && f.version > CURRENT_SCHEMA_VERSION,
    })),
    projectGuide,
    warnings: config.warnings,
    env: envOverrides,
    vault,
    state,
    reliability,
    clients: clients.map(({ checkFailedFileLevel: _rendererOnly, ...row }) => row),
    shellShadows,
    trials,
    backgroundPosters,
    oamRuntime,
    upgrade: { current: effectiveVersion, latest, stale },
    copies: copies.status,
    toolPins,
    diagnosis: { exitCode, summary },
  };

  const blob = JSON.stringify(snapshotJson, null, 2);
  lines.push(blob);
  write(`${blob}\n`);

  return { exitCode, lines, snapshot: { version: VERSION, config, clients } };
}

// THE single list of behavior-modifier env vars yaw-mcp reads at runtime,
// shared by the text ENVIRONMENT section and the --json `env` block so a
// support ticket can paste doctor output and we can tell at a glance
// which knobs are turned on. Keep it in lockstep with the env table in
// `yaw-mcp --help` (index.ts) -- the two drifted apart by SEVEN variables
// once, which is exactly where the drift hurts: doctor is the
// paste-into-a-ticket surface. Deliberate exclusions when diffing against
// --help: DISABLE_PERSISTENCE stays in the STATE section (richer context
// there); YAW_MCP_TRUST_PROJECT and YAW_MCP_ALLOW_UNOWNED_PROJECT_DIRS in the
// trust gate; YAW_MCP_CATALOG_URL is an endpoint override, not a behavior
// toggle, and stays out. YAW_MCP_VAULT_PASSPHRASE and
// YAW_MCP_VAULT_PASSPHRASE_NEW are excluded for a stronger reason than any of
// those: this list prints RAW VALUES, and those two are themselves
// credentials -- putting either here would paste the user's vault passphrase
// into every support ticket. Vault state is reported as a boolean by the
// SECRET VAULT section instead (see VaultStatus.passphraseSet), so the drift
// check should read them as covered, not missing. YAW_MCP_READONLY_DIAGNOSTICS
// is excluded because a run with it set already says so where it matters (the
// `mode: read-only` header line and the --json `readOnly` field), and a row
// here would change every ordinary report: its name is the longest in the
// table, so it would re-pad every line of the section, and add a key to the
// --json `env` block, for a run that never set it. YAW_MCP_LOG_LEVEL is a log
// verbosity/rendering knob, like the unprefixed LOG_LEVEL that this list has
// never carried, so it stays out too.
//
// The lockstep is PINNED, not just asked for: the "env table lockstep with
// `yaw-mcp --help`" suite in doctor-cmd.test.ts reads the help table straight
// out of index.ts and fails on a var added to either side without the other
// (the exclusions above are that suite's allow-list, so widening one means
// widening the other deliberately). Exported for it.
//
// The "default when unset" hint next to each unset value is the most
// useful bit — without it users don't know what the omission means.
export const DOCTOR_ENV_VARS: ReadonlyArray<{ name: string; defaultHint: string }> = [
  { name: "YAW_MCP_SERVER_CAP", defaultHint: "default 6" },
  { name: "YAW_MCP_TOOL_TOKEN_CAP", defaultHint: "token ceiling off" },
  { name: "YAW_MCP_MIN_COMPLIANCE", defaultHint: "filter inactive" },
  { name: "YAW_MCP_AUTO_LOAD", defaultHint: "auto-load inactive" },
  { name: "YAW_MCP_AUTO_ACTIVATE", defaultHint: "default on" },
  { name: "YAW_MCP_PRUNE_RESPONSES", defaultHint: "pruning active" },
  { name: "YAW_MCP_CALL_LEDGER", defaultHint: "default on" },
  { name: "YAW_MCP_EXEC_CONCURRENCY", defaultHint: "default 4" },
  { name: "YAW_MCP_TOOL_PINS", defaultHint: "default on" },
  { name: "YAW_MCP_MAX_RESULT_BYTES", defaultHint: "default 100000" },
  { name: "YAW_MCP_DEFAULT_RUNTIME", defaultHint: "oam when installed" },
  { name: "YAW_MCP_TOOL_EXPOSURE", defaultHint: "gateway; lite for typed-cli" },
  { name: "YAW_MCP_AUTO_UPGRADE", defaultHint: "default on" },
  { name: "YAW_MCP_AUTO_HEAL", defaultHint: "default on" },
  { name: "YAW_MCP_SIDECAR_REFRESH", defaultHint: "default on" },
  { name: "YAW_MCP_CONFIG_RELOAD", defaultHint: "default on" },
  { name: "YAW_MCP_PREWARM", defaultHint: "default on" },
  { name: "YAW_MCP_PROTOCOL", defaultHint: "auto: 2026-07-28 and 2025 eras" },
  { name: "YAW_MCP_IDLE_THRESHOLD", defaultHint: "adaptive, base 10" },
  { name: "YAW_MCP_ROUTE_EFFORT", defaultHint: "auto" },
  { name: "YAW_MCP_REWARD_GRADER", defaultHint: "off" },
  { name: "YAW_MCP_FOUNDRY", defaultHint: "harvest off" },
  { name: "YAW_MCP_INSTALL_NUDGE", defaultHint: "nudge off" },
  { name: "YAW_MCP_VAULT_REMEMBER_DAYS", defaultHint: "default 7; 0 = off" },
  // Listed even though it changes nothing for a client-spawned server: it is
  // read at runtime by the dispatcher, and a stale `YAW_MCP_STDIO=1` in a
  // shell profile is exactly the invisible state this section exists to make
  // visible -- it turns a bare `yaw-mcp` in a terminal back into a process
  // that sits there waiting for JSON-RPC instead of explaining itself.
  { name: "YAW_MCP_STDIO", defaultHint: "explain instead of serving on a TTY" },
];
function renderEnvSection(opts: { env: NodeJS.ProcessEnv; print: (s?: string) => void }): void {
  const { env, print } = opts;
  const vars = DOCTOR_ENV_VARS;
  const widest = vars.reduce((m, v) => Math.max(m, v.name.length), 0);
  print("ENVIRONMENT (behavior overrides)");
  for (const v of vars) {
    const raw = env[v.name];
    const value = raw === undefined || raw === "" ? `(not set -- ${v.defaultHint})` : raw;
    print(`  ${v.name.padEnd(widest)}  ${value}`);
  }
  print("");
}

/** Everything the SECRET VAULT section (text) / `vault` block (json) needs.
 *
 *  Secret VALUES are never reported, and never decrypted for their own sake
 *  -- entry NAMES only, which is exactly what `yaw-mcp secrets list` already
 *  prints without a passphrase (the vault stores them as plaintext object
 *  keys; only the values are ciphertext). The one exception is the
 *  passphraseUnlocks check: on a vault with no check marker (legacy) or one
 *  whose marker does not match, unlock's verifyKey tries entries in order
 *  until one decrypts, as a canary for the key -- so one value can exist in
 *  memory, inside secrets-vault's canDecrypt, for the length of that call.
 *  It is discarded there (a JS string, released, not zeroized), never
 *  surfaces in this status or its rendering, and a derived key doctor itself
 *  produced is zeroed by lock() before the status is returned (a key some
 *  caller unlocked BEFORE doctor ran is left in place -- see the HAZARD note
 *  in collectVaultStatus). `passphraseSet` is a boolean for the same reason
 *  YAW_MCP_VAULT_PASSPHRASE is deliberately absent from DOCTOR_ENV_VARS,
 *  which prints raw values: doctor output is the paste-into-a-ticket surface,
 *  and the one env var here that is itself a credential must never be in it.
 *
 *  Exported because it IS the `vault` block of DoctorJsonSnapshot -- the
 *  --json consumer contract -- rather than a private shape the block copies. */
export interface VaultStatus {
  path: string;
  exists: boolean;
  /** Entry names, or null when the file exists but could not be read/parsed. */
  entries: string[] | null;
  /** Why the vault could not be read. Non-null only when `entries` is null. */
  unreadable: string | null;
  /** On-disk schema version, or null when there is no readable vault. A vault
   *  stays at the version it was created with until `secrets rotate` rewrites
   *  it (setSecret preserves it), so this is the ONLY place a user learns that
   *  a v1 vault never gained the v2 name binding. Additive JSON field. */
  schemaVersion: number | null;
  /** Whether a passphrase is present in this process's env. NEVER the value.
   *  The env var ONLY: a remembered unlock does not set it -- see
   *  `unlockSource`, which is what the locked-vault note keys on. */
  passphraseSet: boolean;
  /** What a broker started with THIS env would open the vault with: "env"
   *  (YAW_MCP_VAULT_PASSPHRASE is set; the broker uses it and never consults
   *  a remembered unlock), "remembered" (no passphrase, but a remembered
   *  unlock -- vault-remember.ts, written by `yaw-mcp secrets unlock` or an
   *  earlier session's prompt -- LOOKS usable for this vault: record present,
   *  unexpired, bound to the vault's current key), or "none". "remembered"
   *  is not verified: doctor never asks the OS store, so a record the store
   *  will not open still reads as remembered (rememberedUnlockLooksUsable).
   *  Whether an env passphrase opens the vault is `passphraseUnlocks`.
   *  Additive JSON field. */
  unlockSource: "env" | "remembered" | "none";
  /** Whether that passphrase OPENS the vault: true, false, or null when there
   *  was nothing to check -- no passphrase in the env, no readable vault, or a
   *  vault with no check marker and no entries (unlock accepts any passphrase
   *  there, so "it unlocked" would claim what was never tested) -- or the
   *  check itself failed for a reason that says nothing about the passphrase
   *  (a key-derivation error; see checkVaultPassphrase). Costs one
   *  scrypt derivation (~100 ms) when it runs; the derived key is dropped
   *  before the status is returned. This is the line that separates "the
   *  value is wrong or stale" from "it is forgotten" -- the second is what
   *  `secrets reset` is for. Additive JSON field. */
  passphraseUnlocks: boolean | null;
  /** True when the passphrase is RIGHT but the vault's check marker is
   *  corrupt: an entry decrypts under the key, the marker does not, so
   *  `passphraseUnlocks` is false (unlock() really does fail, and the broker
   *  refuses the spawn) while the fix is the marker, not the passphrase --
   *  see vaultCheckCorruptHint. Only ever true beside `passphraseUnlocks:
   *  false`. Additive JSON field. */
  checkMarkerCorrupt: boolean;
  /** True when a v1/v2 vault's check marker is malformed and loadVault
   *  dropped it on load (its "check-malformed" warning): the vault still
   *  opens, through the legacy any-entry-decrypts check, and the next
   *  `yaw-mcp secrets set` re-stamps the marker. No passphrase needed to see
   *  it. A v3 vault refuses such a marker outright, so there it is
   *  `unreadable` instead. Additive JSON field. */
  checkMarkerIgnored: boolean;
  /** True when the passphrase could not be checked at all because the v3
   *  vault's passphrase slot is damaged (its digest does not match, or it
   *  unwraps a key the vault's contents disagree with) -- checkVaultPassphrase's
   *  "slot-damaged" verdict. NEITHER right nor wrong: `passphraseUnlocks` is
   *  false beside it (unlock() fails, so the broker refuses the spawn), and the
   *  way out is `secrets recover` when a recovery code was saved, not a retyped
   *  passphrase. Only ever true beside `passphraseUnlocks: false`. Additive
   *  JSON field. */
  passphraseSlotDamaged: boolean;
  /** The vault's recovery-code state (secrets-vault's recoveryStatus): "set"
   *  (a usable recovery slot), "none" (a v3 vault without one), "malformed"
   *  (v3, but the slot on disk is unusable and loadVault dropped it), or
   *  "unsupported" (a v1/v2 vault, which has no slot to hold one). Null when
   *  there is no readable vault. Read from the file alone -- no passphrase,
   *  no code. Additive JSON field. */
  recovery: RecoveryState | null;
  /** When the recovery code was created (ISO-8601 UTC, as stored in the
   *  slot). Non-null only when `recovery` is "set". Additive JSON field. */
  recoveryCreated: string | null;
  /** Servers whose configured env carries `${secret:NAME}` refs. */
  refs: Array<{
    namespace: string;
    secretNames: string[];
    /** Set when one of `secretNames` comes from the entry's `git.tokenSecret`
     *  ALONE (no env or header ref spells the same name): a bare vault name
     *  read to clone or update the source, never to start an already-built
     *  server. Absent on every other row. Additive JSON field. */
    gitTokenSecret?: string;
  }>;
  /** Servers whose credential map (env for a local server, headers for a
   *  remote one) carries a ${secret:...} span that does not parse (a space in
   *  the name, a missing `}`), each as secrets-vault's
   *  bounded display form of the span -- never the raw env value.
   *  resolveServerEnv refuses these spawns exactly as it does a missing name,
   *  and without this line the section said "no server env references
   *  ${secret:NAME}" about the very ref the spawn was refused over. Additive
   *  JSON field. */
  malformed: Array<{ namespace: string; refs: string[] }>;
  /** Referenced names that are NOT in the vault. Empty when the vault is
   *  unreadable -- we cannot tell, and guessing would invent a false alarm. */
  missing: string[];
  /** Credentials still sitting IN THE CLEAR in bundles.json: per server, the
   *  credential-shaped KEY NAMES on the channel it uses (env for a local
   *  server, headers for a remote one -- the same choice `refs` makes) whose
   *  value is non-empty and carries no `${secret:` span. Names only; the
   *  values are never read past that test, never copied here.
   *
   *  `vaultEntries` is the half-migration signal: vault entry names that look
   *  like THIS server's (equal, ignoring case, to its namespace, to
   *  `<namespace>_<key>`, or to a bare plaintext key name no other server
   *  references or also carries -- see plaintextVaultEntries). Non-empty means `secrets set` was run but the
   *  bundles.json side of the move never happened -- the server still sends
   *  the plaintext and does not read the stored entry. Empty when the
   *  vault is unreadable, for the same reason `missing` is.
   *
   *  Without this, a half-done migration read as complete: refs listed, vault
   *  populated, and the credential the server actually used still a literal.
   *  Additive JSON field. */
  /** `source` is set only for a layered load (`"extends": "user"`): the
   *  file the entry is in, which decides whether its fix lines carry
   *  `--project`. Additive. */
  plaintext: Array<{
    namespace: string;
    channel: "env" | "headers";
    keys: string[];
    vaultEntries: string[];
    source?: "project" | "user";
  }>;
  /** The bundles.json the scanned servers (and so `refs`, `malformed` and
   *  `plaintext`) came from -- the file the loader settled on, which can be an
   *  approved PROJECT `.yaw-mcp/bundles.json` rather than the user-global one.
   *  Null when no file was loaded. Additive JSON field. */
  bundlesPath: string | null;
  /** True when `bundlesPath` is the user-global `~/.yaw-mcp/bundles.json` --
   *  the file `yaw-mcp set` edits by default (local-set-cmd.ts). False for a
   *  project file, where a bare `set` would write the wrong file and leave the
   *  plaintext the server actually loads untouched, so the fix lines carry
   *  `--project`. True when `bundlesPath` is null. Additive JSON field. */
  bundlesUserGlobal: boolean;
  /** Set only for a layered load: the user-global file merged under the
   *  project one, which is where a `source: "user"` row lives. Additive. */
  bundlesUserPath?: string;
}

/** Header names that carry a credential whatever the name heuristic says.
 *  isCredentialEnvName refuses AUTH as a segment on purpose (SSH_AUTH_SOCK),
 *  which makes AUTHORIZATION -- the most common credential header there is --
 *  read as ordinary. Lowercase; header names are case-insensitive. */
const CREDENTIAL_HEADER_NAMES = new Set(["authorization", "proxy-authorization"]);

/** Is this env key (local) or header name (remote) a credential BY NAME?
 *  An env key goes through credentials.ts's isCredentialEnvName alone, the
 *  classifier the elicitation path and the stderr redactor use, so on that
 *  channel doctor flags exactly the keys they treat as credentials. A header
 *  name goes through the same classifier after folding `-` -> `_` (so
 *  X-Api-Key splits into the segments X_API_KEY does), PLUS
 *  CREDENTIAL_HEADER_NAMES: Authorization and Proxy-Authorization are flagged
 *  even though that classifier refuses AUTH as a segment (see the set above),
 *  because a header by that name carries a credential by definition. So on
 *  the headers channel doctor flags a superset of what the classifier alone
 *  would. No value sniffing: a credential parked in a key that does not read
 *  as one is a limit here, as it is in the redactor. */
export function isPlaintextCredentialName(name: string, channel: "env" | "headers"): boolean {
  if (channel === "env") return isCredentialEnvName(name);
  return CREDENTIAL_HEADER_NAMES.has(name.toLowerCase()) || isCredentialEnvName(name.replace(/-/g, "_"));
}

/** The entry `yaw-mcp set --secret` derives for a key when no --secret-name
 *  is given (local-set-cmd.ts's secretNameFor), so a key moved that way is
 *  recognised here and a name suggested here is the one set would pick.
 *  Lowercase, like that derivation. */
function derivedSecretName(namespace: string, key: string): string {
  return `${namespace}_${key}`.toLowerCase();
}

/** Vault entries that look like THIS plaintext server's, for the
 *  half-migration line. A namespace-qualified name (the namespace itself, or
 *  `<namespace>_<key>`) always counts: it names this server and no other.
 *
 *  A BARE key name counts only when nothing else could own it. Key names are
 *  generic across servers -- Authorization, X-Api-Key, API_KEY, TOKEN -- so
 *  an `Authorization` entry that another server already references is that
 *  server's credential, and telling this one to reference it would send
 *  another service's token. The same goes when another server ALSO carries
 *  that key in plaintext: the entry could be either one's, and doctor cannot
 *  tell which without reading values. */
function plaintextVaultEntries(
  p: VaultStatus["plaintext"][number],
  entries: string[],
  refs: VaultStatus["refs"],
  plaintext: VaultStatus["plaintext"],
): string[] {
  const qualified = new Set(
    [p.namespace, ...p.keys.map((k) => derivedSecretName(p.namespace, k))].map((n) => n.toLowerCase()),
  );
  const claimedElsewhere = new Set(
    [
      ...refs.filter((r) => r.namespace !== p.namespace).flatMap((r) => r.secretNames),
      ...plaintext.filter((o) => o.namespace !== p.namespace).flatMap((o) => o.keys),
    ].map((n) => n.toLowerCase()),
  );
  const bareKeys = new Set(p.keys.map((k) => k.toLowerCase()).filter((k) => !claimedElsewhere.has(k)));
  return entries.filter((e) => qualified.has(e.toLowerCase()) || bareKeys.has(e.toLowerCase()));
}

async function collectVaultStatus(opts: {
  home: string;
  env: NodeJS.ProcessEnv;
  servers: OamRuntimeStatus["servers"];
  /** OamRuntimeStatus.bundlesPath: the file `servers` were loaded from. */
  bundlesPath: string | null;
  /** OamRuntimeStatus.bundlesExtends, for a layered load. */
  bundlesExtends?: { path: string; userPath: string };
}): Promise<VaultStatus> {
  const path = vaultPath(opts.home);
  const exists = existsSync(path);
  let entries: string[] | null = exists ? null : [];
  let unreadable: string | null = null;
  let schemaVersion: number | null = null;
  let recovery: RecoveryState | null = null;
  let recoveryCreated: string | null = null;
  let vault: VaultFile | null = null;
  let checkMarkerIgnored = false;
  if (exists) {
    try {
      // onWarning, as the CLI's safeLoadVault passes it: without it loadVault
      // writes its own server-worded `yaw-mcp: warning:` lines straight to
      // process.stderr, past doctor's `err` sink, for faults this section
      // reports itself -- twice per `doctor --json` poll. A read or parse
      // failure still throws and lands in `unreadable` below (the `file:` line
      // names the path its errno message may not); a malformed recovery slot
      // is the `recovery:` line's "malformed"; a v1/v2 check marker loadVault
      // drops is the one fact nothing else carries, so it gets a field.
      vault = await loadVault(path, {
        onWarning: (w) => {
          if (w.kind === "check-malformed") checkMarkerIgnored = true;
        },
      });
      // loadVault returns null only for ENOENT, which existsSync just ruled
      // out -- but a race between the two is possible, and "no entries" is
      // the honest reading of a vault file that vanished mid-run.
      entries = vault ? listKeys(vault) : [];
      schemaVersion = vault ? vault.version : null;
      if (vault) {
        const rs = recoveryStatus(vault);
        recovery = rs.state;
        recoveryCreated = rs.created;
      }
    } catch (err) {
      unreadable = err instanceof Error ? err.message : String(err);
    }
  }

  // Does the passphrase in THIS env open the vault? Only asked when there is
  // one, the vault was read, and the vault can actually verify a passphrase
  // (an empty check-less vault accepts every one -- see
  // vaultVerifiesPassphrases). The value itself is never rendered anywhere:
  // see passphraseSet. checkVaultPassphrase THROWS when the check itself
  // fails (a key-derivation error) rather than calling the passphrase wrong;
  // that says nothing either way, so the verdict stays null and the line
  // reads as unverifiable.
  //
  // COST: the check is one scrypt derivation, ~100 ms of CPU, and it runs on
  // EVERY doctor run that has YAW_MCP_VAULT_PASSPHRASE in its env -- the
  // --json path included, so a panel that polls `doctor --json` (Yaw
  // Terminal's MCP panel, on every refresh) pays it per poll whenever its own
  // env carries the passphrase. secrets-vault's unlock cache does not help
  // across runs: each poll is a fresh process. Accepted for now because the
  // line it buys ("set, but does NOT unlock") is the only surface that tells
  // a stale passphrase from a forgotten one.
  //
  // HAZARD: lock() zeroes secrets-vault's MODULE-GLOBAL cached key, not a
  // doctor-local one. A caller that unlocked the vault before running doctor
  // in the same process (an embedding host, a future `secrets` subcommand
  // that calls runDoctor) would find its key gone. So doctor locks only when
  // the cache was EMPTY on entry -- then any key in it afterwards is the one
  // this check derived. A cache populated on entry is left alone, and that
  // is right in two of its three cases: the check hits it (same passphrase
  // and salt, no scrypt), or the check fails and unlock() leaves it as it
  // was. The third is NOT covered: when this passphrase opens the vault but
  // the cached key came from a different passphrase or salt (another
  // vault), unlock() REPLACES the cached key with doctor's, so the owner's
  // key is gone anyway and doctor's own is left behind unlocked. Telling a
  // hit from a replacement needs to see which (salt, passphrase) the cache
  // holds -- the fingerprint secrets-vault.ts keeps private -- and that
  // module offers no accessor for it, so this guard cannot. Today
  // runDoctor's sole caller is index.ts's dispatch, which never unlocks
  // first, so all of this is for the next caller rather than a live bug.
  const passphrase = opts.env.YAW_MCP_VAULT_PASSPHRASE ?? "";
  let passphraseUnlocks: boolean | null = null;
  let checkMarkerCorrupt = false;
  let passphraseSlotDamaged = false;
  if (passphrase !== "" && vault !== null && vaultVerifiesPassphrases(vault)) {
    const unlockedBeforeDoctor = isUnlocked();
    try {
      const verdict = await checkVaultPassphrase(vault, passphrase);
      passphraseUnlocks = verdict === "opens";
      checkMarkerCorrupt = verdict === "marker-corrupt";
      passphraseSlotDamaged = verdict === "slot-damaged";
    } catch {
      // Could not check: leave passphraseUnlocks null.
    } finally {
      if (!unlockedBeforeDoctor) lock();
    }
  }

  // With no passphrase, would the broker still open it? It tries a remembered
  // unlock before refusing (upstream.ts unlockForResolve). Asked READ-ONLY:
  // the record file is compared with the vault's key slot, the OS store is
  // not called, and a dead record is left for the broker to clear -- doctor
  // must not delete what it only looked at.
  const unlockSource: VaultStatus["unlockSource"] =
    passphrase !== ""
      ? "env"
      : vault !== null && (await rememberedUnlockLooksUsable(path, vault, { env: opts.env }))
        ? "remembered"
        : "none";

  const refs: VaultStatus["refs"] = [];
  const malformed: VaultStatus["malformed"] = [];
  const plaintext: VaultStatus["plaintext"] = [];
  for (const s of opts.servers) {
    // Which map carries the refs depends on the server's shape, and getting
    // this wrong in either direction invents a cause or hides a real one.
    //
    // A LOCAL server's credentials ride in `env`, substituted into the child
    // at spawn. A REMOTE server spawns nothing, so its `env` is ignored
    // outright (upstream.ts warns and connects without it) -- listing that
    // here would send the user to unlock a vault that was never in the path.
    // Its `headers` ARE sent, though, resolved through the same fail-closed
    // path, so a locked vault or a missing name refuses the CONNECT. That is
    // exactly what this section exists to explain.
    //
    // Reading `env` for a remote (or `headers` for a local, which upstream
    // never sends) is what the old blanket `if (s.type === "remote") continue`
    // was avoiding -- correctly, until `headers` existed. Now the fix is to
    // pick the right map rather than to skip the server.
    const refSource = isRemoteEntry(s) ? s.headers : s.env;
    // secrets-vault's shared scanner, not a local matchAll over SECRET_REF_RE:
    // that object carries /g and is module-shared, so scanning against it
    // directly leaves a lastIndex other callers trip over. This loop used to be
    // a hand copy of collectSecretRefNames re-deriving that rule, as did
    // meta-tools.ts's and upstream.ts's.
    const names = collectSecretRefNames(refSource);
    // A git entry also names a vault secret OUTSIDE those maps: the bare NAME
    // in `git.tokenSecret` (types.ts), read from the vault at clone time. It
    // is a reference like any other -- `secrets set` counts it (secrets-cmd.ts
    // secretConsumers) -- and leaving it out reported a token the vault does
    // not hold as nothing missing.
    //
    // It is TAGGED on the row, though, because it differs from a placeholder
    // in the two ways the text below would otherwise get wrong: the entry
    // holds a bare name, not `${secret:NAME}`, and the vault is read for it
    // only on the build path (git-source.ts prepareGit, from the first-use
    // build and from `yaw-mcp update`) -- an already-built entry starts with
    // the vault locked. A name an env or header ref ALSO spells is a
    // start-time reference like any other, so it is left untagged.
    const gitTokenOnly = s.gitTokenSecret && !names.has(s.gitTokenSecret) ? s.gitTokenSecret : undefined;
    if (s.gitTokenSecret) names.add(s.gitTokenSecret);
    if (names.size > 0) {
      refs.push({
        namespace: s.namespace,
        secretNames: [...names].sort(),
        ...(gitTokenOnly ? { gitTokenSecret: gitTokenOnly } : {}),
      });
    }
    const malformedRefs = collectMalformedSecretRefs(refSource);
    if (malformedRefs.length > 0) malformed.push({ namespace: s.namespace, refs: malformedRefs });
    // Plaintext credentials on the SAME channel, for the same reason the refs
    // scan picks one: a literal in a map the server never sends is not a
    // credential in use. Any `${secret:` span exempts the value -- a
    // well-formed ref is the migrated state, and a malformed one is already
    // reported above with its own remedy. A blank value is not a credential
    // either: it means the server reads the variable from the ambient env.
    const channel = isRemoteEntry(s) ? "headers" : "env";
    const keys = Object.entries(refSource ?? {})
      .filter(
        ([k, v]) =>
          typeof v === "string" && v.trim() !== "" && !v.includes("${secret:") && isPlaintextCredentialName(k, channel),
      )
      .map(([k]) => k)
      .sort();
    if (keys.length > 0) {
      plaintext.push({
        namespace: s.namespace,
        channel,
        keys,
        vaultEntries: [],
        ...(s.source !== undefined ? { source: s.source } : {}),
      });
    }
  }
  // The half-migration match runs after the loop: it needs EVERY server's refs
  // and plaintext keys, and a server later in the list is not scanned yet
  // inside it. See plaintextVaultEntries for why those matter.
  for (const p of plaintext) p.vaultEntries = plaintextVaultEntries(p, entries ?? [], refs, plaintext);

  const known = entries;
  const referenced = new Set(refs.flatMap((r) => r.secretNames));
  const missing = known === null ? [] : [...referenced].filter((n) => !known.includes(n)).sort();

  return {
    path,
    exists,
    entries,
    unreadable,
    schemaVersion,
    passphraseSet: passphrase !== "",
    unlockSource,
    passphraseUnlocks,
    checkMarkerCorrupt,
    checkMarkerIgnored,
    passphraseSlotDamaged,
    recovery,
    recoveryCreated,
    refs,
    malformed,
    missing,
    plaintext,
    bundlesPath: opts.bundlesPath,
    // The path `yaw-mcp set` builds (local-set-cmd.ts), asked through the one
    // predicate `status` also uses for its config scope.
    bundlesUserGlobal: opts.bundlesPath === null || isUserGlobalBundlesPath(opts.bundlesPath, opts.home),
    ...(opts.bundlesExtends ? { bundlesUserPath: opts.bundlesExtends.userPath } : {}),
  };
}

/** The SECRET VAULT section's `schema:` line(s) for an on-disk version. An
 *  older schema names what it lacks and the commands that upgrade it, in the
 *  words `secrets`' own schema-behind notice uses -- vaultSchemaBehind is the
 *  one spelling of that text, so the two cannot drift -- wrapped under the
 *  label. The current schema, and one newer than this build (loadVault
 *  refuses those, so in practice never reached), get the bare version. */
function vaultSchemaLines(version: number): string[] {
  const head = `  schema:     v${version}`;
  const behind = vaultSchemaBehind(version);
  if (behind === null) return [head];
  return wrapUnder(`${head} --`, behind.why, "              ", 80);
}

/** `head` (kept exactly as given) followed by `text` word-wrapped at `width`
 *  columns, continuation lines indented by `pad`. A `backticked command` is
 *  one unbreakable word. */
function wrapUnder(head: string, text: string, pad: string, width: number): string[] {
  const lines: string[] = [];
  let line = head;
  for (const w of text.match(/`[^`]*`\S*|\S+/g) ?? []) {
    if (line.length + 1 + w.length > width) {
      lines.push(line);
      line = pad + w;
    } else {
      line = `${line} ${w}`;
    }
  }
  lines.push(line);
  return lines;
}

/** The SECRET VAULT section's `recovery:` text for a recoveryStatus state.
 *  `created` is shown as its date only: the slot stores a full ISO date-time,
 *  and the day is what a user matches against where they saved the code. */
function vaultRecoveryText(state: RecoveryState, created: string | null): string {
  switch (state) {
    case "set": {
      const day = created !== null && /^\d{4}-\d{2}-\d{2}/.test(created) ? created.slice(0, 10) : created;
      return day !== null ? `recovery code set (created ${day})` : "recovery code set";
    }
    case "none":
      return "none -- `yaw-mcp secrets recovery new` adds one (needs a terminal)";
    case "malformed":
      // Names the SLOT, not just "slot": passphraseSlotDamaged has its own
      // line ("the passphrase slot is damaged"), and a bare "slot damaged"
      // here read as a second report of that one -- this is the RECOVERY
      // slot, and the point of the sentence is that the passphrase is fine.
      // Same promise the load warning makes (secrets-vault.ts: the slot is
      // KEPT until one of the two commands replaces it): naming only `new`
      // implied remove would not, and the two must not disagree in output
      // the same user may see back to back.
      return "recovery slot damaged -- the passphrase still works; `yaw-mcp secrets recovery new` or `recovery remove` replaces it";
    case "unsupported":
      return `not available on schema v1/v2 -- ${VAULT_UPGRADE_COMMANDS_TEXT} upgrades`;
  }
}

/** SECRET VAULT section.
 *
 *  Informational, and deliberately NOT folded into config.warnings (same call
 *  as renderProjectGuideSection). An unset passphrase is the NORMAL state for
 *  a terminal run: it belongs in the env your MCP client spawns yaw-mcp with,
 *  which doctor -- running as its own process from a shell -- cannot see. A
 *  warning would take a perfectly healthy machine to exit 2.
 *
 *  KNOWN GAP, not covered by that reason: three states printed here refuse a
 *  server's spawn or connect in ANY environment -- a malformed ${secret:...}
 *  ref, a referenced name the vault does not hold (names are readable without
 *  the passphrase), and an unreadable vault that servers reference. They are
 *  informational too, so a report can say "refs the spawn or connect is
 *  REFUSED over" here and "All good. yaw-mcp should start cleanly." under
 *  DIAGNOSIS, exit 0, on --json as well. yaw-mcp itself does start; the named
 *  server does not. Folding them would move the exit code and the panel's
 *  `doctor --json` summary for every machine in the paste-the-ref-before-
 *  `secrets set` state, which the tests pin at exit 0, so it is left as a
 *  product decision rather than changed in passing.
 *
 *  Omitted entirely when there is no vault, nothing references one, no server
 *  carries a malformed ${secret:...} ref, and no server carries a plaintext
 *  credential that could move into one. */
function renderVaultSection(opts: {
  status: VaultStatus;
  print: (s?: string) => void;
  /** DoctorOptions.os (defaults to the host; there is no `doctor --os` flag,
   *  only tests set it). Picks the Windows permissions line below. */
  os: InstallOS;
  /** The home directory the vault files live under; named in that line. */
  home: string;
}): void {
  const { status, print } = opts;
  // Plaintext credentials alone are enough to show the section: a machine
  // with no vault at all is exactly where "these could live in one" applies.
  if (!status.exists && status.refs.length === 0 && status.malformed.length === 0 && status.plaintext.length === 0) {
    return;
  }
  print("SECRET VAULT");
  print(`  file:       ${status.path}${status.exists ? "" : " (does not exist yet)"}`);
  // On Windows every writer of the vault's files (saveVault, the secrets
  // audit log, the project trust store, the `secrets reset` backup) skips
  // its chmod -- there is no POSIX mode to set -- so the only thing keeping
  // another local account out of them is the ACL they inherit from the home
  // directory. Said once, names only, so a user whose profile is shared or
  // whose home ACL was loosened knows which files that reaches.
  if (opts.os === "windows") {
    print(`  perms:      no POSIX mode on Windows -- secrets.json, secrets-audit.log and trusted.json`);
    print(`              rely on the DACL inherited from ${opts.home}`);
  }
  if (status.unreadable !== null) {
    print(`  entries:    unreadable -- ${status.unreadable}`);
  } else {
    const entries = status.entries ?? [];
    print(`  entries:    ${entries.length === 0 ? "(none)" : `${entries.length} -- ${entries.join(", ")}`}`);
  }
  // Schema line only when a vault was read. A vault stays at the version it
  // was created with until `secrets rotate` or `secrets recovery new`
  // re-keys it -- setSecret preserves the version -- so a v1 vault's
  // entries are never bound to their names (a blob swap between two names
  // still decrypts) and neither v1 nor v2 can hold a recovery code. Until
  // this line nothing told the user, who had no reason to upgrade a vault
  // that works. Per-version text: the two old schemas lack different things.
  if (status.schemaVersion !== null) {
    for (const line of vaultSchemaLines(status.schemaVersion)) print(line);
  }
  // Recovery line beside the schema line, from the same read: whether a
  // forgotten passphrase is survivable. Never the code -- doctor never sees it.
  if (status.recovery !== null) print(`  recovery:   ${vaultRecoveryText(status.recovery, status.recoveryCreated)}`);
  if (status.checkMarkerIgnored) {
    print("  check:      verification marker malformed and ignored -- the vault still opens; the");
    print("              next `yaw-mcp secrets set` re-stamps it");
  }
  // Five set-states, not two: set-and-opens, set-but-marker-corrupt and
  // set-but-slot-damaged (both checked before the generic does-NOT branch),
  // set-but-does-not, and set-but-unverifiable (no readable vault, nothing in
  // it to check against, or a check that could not run). The "does NOT" line
  // is the only surface that tells a stale or forgotten passphrase apart from
  // an absent one -- the spawn error says "does not unlock" but nothing there
  // pointed at the way out.
  const hasRecoveryCode = status.recovery === "set";
  if (!status.passphraseSet && status.unlockSource === "remembered") {
    // Not "locked": the broker opens this vault from the remembered unlock.
    // Worded as what was checked -- the record, never the OS store behind it.
    print("  passphrase: not set in this environment -- an unlock is remembered on this device");
    print("              (`yaw-mcp secrets unlock`), so yaw-mcp opens the vault without one. Not");
    print("              verified here: doctor reads the record but never asks the OS store that");
    print("              sealed it. `yaw-mcp secrets lock` forgets it.");
  } else if (!status.passphraseSet) {
    print("  passphrase: not set in this environment");
  } else if (status.passphraseUnlocks === true) {
    print("  passphrase: set in this environment, and it unlocks the vault");
  } else if (status.checkMarkerCorrupt) {
    // Before the generic "does NOT" branch: the passphrase is right here, and
    // pointing this user at `secrets reset` would move a vault aside that
    // needs one key deleted from it.
    print("  passphrase: set in this environment, and it is the vault's -- but the vault's check");
    print("              marker is corrupt, so nothing opens until it is repaired.");
    print(`              ${vaultCheckCorruptHint(status.path)}`);
  } else if (status.passphraseSlotDamaged) {
    // Also before the generic "does NOT" branch: the slot cannot answer the
    // question, so calling this passphrase wrong would send a user who typed
    // the right one to retype it, or to a `reset` that abandons every entry
    // a recovery code would have kept.
    print("  passphrase: set in this environment, but the vault's passphrase slot is damaged --");
    print("              the passphrase cannot be checked, and nothing opens with it.");
    if (hasRecoveryCode) {
      print("              `yaw-mcp secrets recover` restores access with the recovery code and keeps");
      print("              every entry.");
    } else {
      print("              No recovery code was saved, so the entries cannot be recovered; `yaw-mcp");
      print("              secrets reset` moves the vault aside and starts a new one.");
    }
  } else if (status.passphraseUnlocks === false) {
    print("  passphrase: set in this environment, but it does NOT unlock the vault");
    print("              a server whose env references the vault fails to start or connect with it.");
    print("              Check the value in the `env` block of your client config (doctor sees THIS");
    if (hasRecoveryCode) {
      // Recover first: it keeps every entry, where reset abandons them.
      print("              shell's, which can differ). If the passphrase is forgotten,");
      print("              `yaw-mcp secrets recover` restores access with the recovery code and keeps");
      print("              every entry. Only if the code is lost too, `yaw-mcp secrets reset` moves the");
      print("              vault aside and starts a new one under a passphrase you choose.");
    } else {
      print("              shell's, which can differ). If the passphrase is forgotten,");
      print("              `yaw-mcp secrets reset` moves the vault aside, lists its entry names, and");
      print("              starts a new one under a passphrase you choose.");
    }
  } else {
    print("  passphrase: set in this environment");
  }
  if (status.refs.length === 0) {
    // Says what was actually scanned. "no server env or headers reference"
    // claimed BOTH maps were read on every server, which the shape-selective
    // scan above does not do -- a ref sitting in the map its shape skips made
    // that sentence flatly false.
    print(
      "  refs:       no server references ${secret:NAME} on the channel it uses (env local, headers remote), or names one in git.tokenSecret",
    );
  } else {
    print("  refs:");
    for (const r of status.refs) {
      // The clone token is a bare name in `git.tokenSecret`, not a
      // placeholder: spelled as the key it sits under, and last.
      const parts = r.secretNames.filter((n) => n !== r.gitTokenSecret).map((n) => `\${secret:${n}}`);
      if (r.gitTokenSecret) parts.push(`git.tokenSecret: ${r.gitTokenSecret} (needed to clone or update)`);
      print(`    ${r.namespace}: ${parts.join(", ")}`);
    }
  }
  // A ref the strict regex could not parse is refused at spawn exactly like a
  // missing name, so it gets the same prominence -- and its own remedy: the
  // fix is the typo in bundles.json, not the vault.
  if (status.malformed.length > 0) {
    print("  malformed:  refs the spawn or connect is REFUSED over (fix the typo in bundles.json):");
    for (const m of status.malformed) {
      print(`    ${m.namespace}: ${m.refs.join(", ")}`);
    }
  }
  // Only rows with a ref the START needs. A row whose one reference is its
  // clone token is not refused at spawn by a locked vault (see the tagging in
  // collectVaultStatus), so it neither triggers this note nor is covered by it.
  const startRefs = status.refs.filter((r) => r.secretNames.some((n) => n !== r.gitTokenSecret));
  // "none", not !passphraseSet: with a remembered unlock the broker opens the
  // vault, and predicting a refusal here would send the user to fix nothing.
  if (startRefs.length > 0 && status.unlockSource === "none") {
    // "start or connect", because the section now covers both shapes: a local
    // server is refused at SPAWN and a remote one at CONNECT, and naming only
    // the spawn would read as not applying to the remote entries listed above.
    const which =
      startRefs.length === status.refs.length ? "the servers above" : startRefs.map((r) => r.namespace).join(", ");
    const verb = startRefs.length === 1 && which !== "the servers above" ? "FAILS" : "FAIL";
    print(`  note:       ${which} ${verb} TO START OR CONNECT while the vault is locked -- yaw-mcp`);
    print("              refuses it rather than passing the literal placeholder through.");
    print("              Run `yaw-mcp secrets unlock` once to have this device remember the unlock");
    print("              (where the OS has a user store for it), or set");
    print("              YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's OWN env (the `env` block of");
    print("              the yaw-mcp entry in your MCP client config), NOT in the upstream");
    print("              server's -- it is stripped from every child env. A client that");
    print("              supports MCP elicitation prompts for it instead, for that session.");
    print("              Unset HERE is expected: doctor cannot see your client's env.");
  }
  if (status.missing.length > 0) {
    print(`  missing:    referenced but not stored -- ${status.missing.join(", ")}`);
    print("              store each with `yaw-mcp secrets set <name>`");
  }
  if (status.plaintext.length > 0) renderPlaintextCredentials(status, print, opts.os);
  print("");
}

/** The vault entry name the fix lines suggest for one plaintext key. An entry
 *  the vault ALREADY holds wins -- that is the half-migration, and the fix is
 *  to reference it, not to store a second copy under a new name: one named
 *  like the key (bare, or `<namespace>_<key>`), else one named like the
 *  namespace when this is the server's only plaintext key (with two, a
 *  namespace-named entry cannot be both). vaultEntries already dropped a bare
 *  key name another server owns, so a match here is this server's.
 *
 *  A fresh name is the namespace for a lone key -- the `${secret:gh}` shape
 *  the help text and the catalog already use -- else `<namespace>_<key>`, the
 *  name `set --secret` derives. Never the bare key: two servers that each
 *  send Authorization would both be told `secrets set Authorization`, and the
 *  second run would overwrite the first one's credential. */
function suggestSecretName(p: VaultStatus["plaintext"][number], key: string): { name: string; stored: boolean } {
  const keyNames = new Set([key.toLowerCase(), derivedSecretName(p.namespace, key)]);
  const byKey = p.vaultEntries.find((e) => keyNames.has(e.toLowerCase()));
  if (byKey !== undefined) return { name: byKey, stored: true };
  if (p.keys.length === 1) {
    const byNs = p.vaultEntries.find((e) => e.toLowerCase() === p.namespace.toLowerCase());
    if (byNs !== undefined) return { name: byNs, stored: true };
    return { name: p.namespace, stored: false };
  }
  const derived = derivedSecretName(p.namespace, key);
  return { name: SECRET_NAME_RE.test(derived) ? derived : `${p.namespace}-${p.keys.indexOf(key) + 1}`, stored: false };
}

/** The `plaintext:` block of SECRET VAULT. Names only -- the namespace, the
 *  channel and the key -- plus the commands that move each one into the
 *  vault. Informational like the rest of the section (see renderVaultSection):
 *  a literal credential in bundles.json WORKS, so it is a hygiene finding, not
 *  a failure, and moving the exit code over it would turn every machine that
 *  predates the vault to exit 2.
 *
 *  The header names the file the servers were loaded from, because it is not
 *  always the one a bare `yaw-mcp set` / `yaw-mcp add` edits: those write the
 *  user-global ~/.yaw-mcp/bundles.json, while an approved PROJECT bundles.json
 *  wins the load. A bare `set` there either failed ("no server named ...") or
 *  edited a same-namespace entry in the global file, and in both cases the
 *  plaintext the project file sends stayed put. So every command printed for
 *  an entry of a project file carries `--project`. Under `"extends": "user"`
 *  the rows come from two files, and each row is worded for its own. */
function renderPlaintextCredentials(
  status: Pick<VaultStatus, "plaintext" | "bundlesPath" | "bundlesUserGlobal" | "bundlesUserPath">,
  print: (s?: string) => void,
  os: InstallOS,
): void {
  const userGlobal = status.bundlesUserGlobal;
  // Whether a pasteable line single-quoted a value. The quotes are what stop
  // bash, zsh and PowerShell expanding `${secret:NAME}` to nothing, but
  // cmd.exe keeps them as part of the value (`set` stores it verbatim), so on
  // Windows the block ends with the same caveat `add --env`'s help gives.
  // Tracked per shape: an `env.KEY='${secret:NAME}'` value has no space, so
  // cmd.exe users can drop the quotes; the `--header 'KEY: ...'` re-add has a
  // space after the colon, so dropping them would split it into two argv
  // tokens -- cmd.exe needs double quotes there instead.
  let envQuoted = false;
  let headerQuoted = false;
  // Per-line label: the full path once in the header, then "bundles.json" for
  // the user-global file and the full path again for a project file, so a
  // hand-edit line can never be read as pointing at the global file.
  const fileLabel = userGlobal ? "bundles.json" : (status.bundlesPath ?? "bundles.json");
  print(
    `  plaintext:  credentials stored IN THE CLEAR in ${status.bundlesPath ?? "bundles.json"} (names only, never values):`,
  );
  if (!userGlobal) {
    print("              a PROJECT bundles.json: `yaw-mcp set` and `yaw-mcp add` edit your");
    print("              user-global ~/.yaw-mcp/bundles.json unless given --project, so the");
    print("              commands below carry it.");
  }
  for (const p of status.plaintext) {
    // The file THIS row is in. Under "extends": "user" an inherited server is
    // in the user-global file even though a project file won the load.
    const rowUserGlobal = p.source !== undefined ? p.source === "user" : userGlobal;
    const projectFlag = rowUserGlobal ? "" : " --project";
    const rowLabel = rowUserGlobal
      ? userGlobal
        ? "bundles.json"
        : (status.bundlesUserPath ?? "bundles.json")
      : fileLabel;
    const from =
      p.source === "user" ? `  (inherited from ${status.bundlesUserPath ?? "your user-global bundles.json"})` : "";
    print(`    ${p.namespace}: ${p.keys.map((k) => `${p.channel}.${k}`).join(", ")}${from}`);
    if (p.vaultEntries.length > 0) {
      // The exact case this block exists for: `secrets set` ran, the
      // bundles.json edit did not, and nothing said so.
      const held = p.vaultEntries.map((e) => `"${e}"`).join(", ");
      print(`      the vault already holds ${held}, but this server still sends the plaintext --`);
      print("      the move into the vault is half done.");
      // An entry named for the NAMESPACE is matched above but, with two or
      // more keys, suggestSecretName cannot hand it to any one of them --
      // doctor reads names, not values, so it cannot tell which key it holds.
      // Without this the block said "half done with <ns>" and then suggested
      // only fresh entries, leaving <ns> referenced by nothing.
      const nsEntry =
        p.keys.length > 1 ? p.vaultEntries.find((e) => e.toLowerCase() === p.namespace.toLowerCase()) : undefined;
      if (nsEntry !== undefined) {
        print(`      "${nsEntry}" is named for the server, not a key, so it can serve only ONE of these:`);
        print(`      point the key it holds at \${secret:${nsEntry}} in place of that key's lines below.`);
      }
    }
    for (const key of p.keys) {
      const { name, stored } = suggestSecretName(p, key);
      const ref = `\${secret:${name}}`;
      if (p.channel === "env") {
        envQuoted = true;
        if (stored) {
          print(`      yaw-mcp set ${p.namespace} env.${key}='${ref}'${projectFlag}`);
          print(`        (first \`yaw-mcp secrets set ${name}\` if the stored value is not this one)`);
        } else {
          print(`      yaw-mcp secrets set ${name}`);
          print(`      yaw-mcp set ${p.namespace} env.${key}='${ref}'${projectFlag}`);
          // The one-step form, offered only here: on the stored branch above
          // `--secret` would REPLACE an entry that only needs referencing.
          // --secret-name pinned so it stores under the name this block named,
          // not set's own <namespace>_<key> default.
          print(
            `        (or in one step: yaw-mcp set ${p.namespace} env.${key} --secret --secret-name ${name}${projectFlag})`,
          );
        }
      } else {
        // A remote, or a project file (`set` edits the user-global one unless
        // given --project). The step printed is a hand edit of the file the
        // server loads from, which is right for both. For a user-global remote
        // entry `yaw-mcp set <server> headers.NAME --secret` now does it in one
        // step; this block does not offer it yet.
        if (!stored) print(`      yaw-mcp secrets set ${name}`);
        print(`      ${stored ? "make" : "then make"} "${p.channel}"."${key}" in ${rowLabel} reference ${ref}`);
        if (p.channel === "headers") {
          // The Bearer scheme only on the headers that take one: X-Api-Key and
          // its kind want the bare key, and "Bearer <key>" there is rejected.
          const example = CREDENTIAL_HEADER_NAMES.has(key.toLowerCase()) ? `Bearer ${ref}` : ref;
          // The re-add writes the row's own file: --project for a project one.
          headerQuoted = true;
          print(
            `        (e.g. "${example}"), or re-add with \`yaw-mcp add ${p.namespace} --url <url> --header '${key}: ...'${projectFlag}\``,
          );
        }
        // Same caveat as the env branch: a matched entry is a name match, not
        // a value match.
        if (stored) print(`        (first \`yaw-mcp secrets set ${name}\` if the stored value is not this one)`);
      }
    }
  }
  if (os === "windows" && (envQuoted || headerQuoted)) {
    print("              PowerShell: keep the single quotes above.");
    // Each reason only for the shape it describes: a header-only block never
    // reaches the server with a quoted token -- cmd.exe does not group on
    // single quotes, so the spaced value splits and `add` refuses it.
    if (envQuoted) {
      print("              cmd.exe keeps single quotes as part of an env value, so the server");
      print("              would receive a quoted token:");
      print("              cmd.exe: drop the quotes around each env.KEY='...' value.");
    }
    if (headerQuoted) {
      print("              cmd.exe does not group on single quotes, so a single-quoted --header");
      print("              value splits at the space and `yaw-mcp add` refuses it:");
      print('              cmd.exe: double-quote each --header value instead (--header "KEY: ...").');
    }
  }
}

// Everything the OAM RUNTIME section (text) / oamRuntime block (json) needs,
// collected once so the two paths can't drift: the binary probe, the
// config-level default (+ provenance), and a per-server verdict for every
// configured server. The list covers bundles.json because bundles.json is now
// the ONLY server source -- account mode is gone (`yaw-mcp servers`, which
// listed an account's servers, was deleted in 1.0.0), so there is no second
// source of server definitions for this section to be missing.
interface OamRuntimeStatus {
  probe: OamProbe;
  dflt: DefaultRuntimeInfo;
  /** `command` rides along so the renderer can qualify an `oam` verdict for an
   *  `npx` server: describeServerRuntime deliberately does not probe package
   *  resolution (it would make doctor flap), but rewriteForOam DOES, and keeps
   *  npx when the package is on disk nowhere. */
  /** `env` and `type` ride along for the SECRET VAULT section, which needs to
   *  know which servers carry `${secret:...}` refs AND which of them the vault
   *  can actually serve. Threaded through here rather than loaded again:
   *  loadLocalBundles warns on a file it cannot parse, and a second read would
   *  print every bundles.json diagnostic twice per run (the same trap
   *  described on the `bundles` load below). */
  servers: Array<{
    namespace: string;
    command: string | undefined;
    env: Record<string, string> | undefined;
    /** Remote-only, and the reason the vault section reads it: a remote entry
     *  spawns nothing, so its credentials ride here rather than in `env`. */
    headers: Record<string, string> | undefined;
    /** Carried for isRemoteEntry's benefit, not to be printed. validateEntry
     *  defaults a `type`-less entry to "local", so the url is the only thing
     *  left that distinguishes a hand-written url+headers entry from a real
     *  local one -- without it the shape test reads that entry as local and
     *  silently ignores the only credential it has. */
    url: string | undefined;
    type: "local" | "remote";
    /** The clone token's vault NAME on a git entry (`git.tokenSecret`), for
     *  the vault section's reference scan. Undefined on every other entry. */
    gitTokenSecret: string | undefined;
    /** tool-pins.ts toolPinConfigKey of the entry, computed while the full
     *  entry is still in hand: the TOOL SURFACE section looks the server's pin
     *  up by it, and this row does not carry the args it is derived from. */
    toolPinKey: string;
    info: ServerRuntimeInfo;
    /** Which file the server came from. Set only for a layered load (see
     *  `bundlesExtends`). */
    source?: "project" | "user";
  }>;
  /** Set when the project bundles.json that won says `"extends": "user"`:
   *  that file, and the user-global one merged under it. */
  bundlesExtends?: { path: string; userPath: string };
  /** The managed install (`yaw-mcp sidecars install`): where it is, the
   *  version + registry freshness of each package in it, and which
   *  platform/arch filled it. Empty when it has never been run. Field
   *  semantics are documented on DoctorJsonSnapshot.oamRuntime.managed, which
   *  mirrors this object verbatim. */
  managed: {
    root: string;
    packages: Array<{ pkg: string; version: string | null; latest: string | null; stale: boolean }>;
    installedFor: SidecarsPlatform | null;
    platformMismatch: boolean;
  };
  /** Git-sourced servers and the warnings their builds earn (missing, failed,
   *  made for another machine). `entries` is mirrored verbatim into --json. */
  git: { entries: GitSourceDoctorEntry[]; warnings: string[] };
  /** Why the background sidecar refresh (sidecar-refresh.ts) will pass a
   *  package OVER, keyed by package name -- buildRefreshPlan's `skipped`
   *  reasons, verbatim. Rendered only beside a package doctor has
   *  independently found stale, so the ordinary "nothing to do" skips (not
   *  installed, already current) never reach the report.
   *
   *  Deliberately a sibling of `managed` rather than a field on its
   *  packages: `managed` is mirrored verbatim into --json (see
   *  DoctorJsonSnapshot.oamRuntime.managed), and this is a text-report hint
   *  whose wording belongs to another module. Keeping it out holds the --json
   *  package shape byte-identical -- consumers deep-compare that array. */
  refreshSkips: Map<string, string>;
  /** True when YAW_MCP_SIDECAR_REFRESH turns the background refresher off, so
   *  the stale-package hint names the manual remedy instead of promising an
   *  automatic one that will never run. */
  refreshDisabled: boolean;
  /** Diagnostics from the bundles.json read (unparseable file, schema ahead,
   *  invalid defaultRuntime, skipped entries). The caller folds these into
   *  config.warnings -- see foldBundleWarnings. */
  bundleWarnings: string[];
  /** The bundles.json the loader settled on, or null when there is none
   *  anywhere. Carried ONLY so the zero-server line can tell the two apart: a
   *  machine with no file yet is a fresh install with a next step, while a
   *  file that exists and defines nothing is either an empty edit or a broken
   *  one -- different sentences, and the section printed neither. */
  bundlesPath: string | null;
  /** The loader THREW (as opposed to reading a file and reporting on it):
   *  the scrubbed error message, or null. When set, `bundlesPath` is null and
   *  `servers` is empty, but neither means "fresh install" -- doctor never saw
   *  the config at all. The same text is already in `bundleWarnings`, so
   *  WARNINGS and the exit code carry it; this field is what lets the OAM
   *  RUNTIME servers line say "could not read" instead of "none yet". */
  bundlesUnreadable: string | null;
}

// Latest-version probe for a managed sidecar package: the shared leaf probe
// (registry-latest.ts -- null on any failure, hard abort at the budget) at
// doctor's own budget. upgrade-cmd's fetchLatestVersion, which answers for
// @yawlabs/mcp itself, and sidecar-refresh's serve-time check call the same
// function.
function fetchSidecarLatest(pkg: string): Promise<string | null> {
  return fetchRegistryLatest(pkg, DOCTOR_REGISTRY_TIMEOUT_MS);
}

/** THE registry-probe gate, in one place. doctor makes three network probes
 *  (the @yawlabs/mcp freshness check on the text path, the same check on the
 *  --json path, and the per-sidecar check below) and all three must agree
 *  about whether the check ran -- this expression used to be copy-pasted at
 *  each one, so a fourth probe was a coin-flip on whether it inherited the
 *  VITEST guard.
 *
 *  `skipRegistryCheck` or a VITEST env both suppress the real fetch. But an
 *  explicitly-supplied `override` hook wins over both, so a test can reach
 *  the stale-version branches that the auto-skip would otherwise hide.
 *
 *  NOTE: the VITEST read here -- isTestSandbox(), opt-out-env.ts's ONE
 *  reader of that variable -- is THE deliberate process.env read in doctor
 *  (everything else routes through opts.env). It is a TEST-HARNESS GUARD,
 *  not a production switch: VITEST is the marker vitest itself sets in
 *  every worker it runs, so this read means "a test is running me, do not
 *  hit the real registry", and nothing in production sets or reads it.
 *  Tests pass a stripped `env: {}`, so VITEST is never visible via opts.env;
 *  reading the process environment (isTestSandbox's default) is exactly
 *  what lets the auto-skip fire under vitest. Kept intentional -- do not
 *  "fix" it to isTestSandbox(opts.env). */
export function registrySkipCheck(opts: DoctorOptions, override: unknown): boolean {
  return (opts.skipRegistryCheck === true || isTestSandbox()) && !override;
}

// The gate for the per-sidecar freshness probe, shared by the text and --json
// paths so the two cannot disagree about whether the check ran. Behind the
// gate every package goes through the 24 h registry cache (registry-cache.ts),
// the test hook included, so a fresh entry answers without a GET -- except
// under YAW_MCP_DISABLE_PERSISTENCE in opts.env, which bypasses the cache.
function sidecarLatestFetcher(
  opts: DoctorOptions,
  cache: RegistryCacheOptions,
): ((pkg: string) => Promise<string | null>) | null {
  if (registrySkipCheck(opts, opts.sidecarRegistryFetch)) return null;
  const fetchOne = opts.sidecarRegistryFetch ?? fetchSidecarLatest;
  return (pkg) => cachedRegistryLatest(pkg, () => fetchOne(pkg), cache);
}

/** The npm package doctor checks its own freshness against; the cache key for
 *  that answer. fetchLatestVersion (upgrade-cmd.ts) hard-codes the same name. */
const SELF_PACKAGE = "@yawlabs/mcp";

/** The @yawlabs/mcp freshness probe, shared by the text and --json paths: null
 *  when registrySkipCheck says skip, else the cached answer or, on a miss,
 *  fetchLatestVersion at doctor's budget. */
async function selfLatest(opts: DoctorOptions, cache: RegistryCacheOptions): Promise<string | null> {
  if (registrySkipCheck(opts, opts.registryFetch)) return null;
  return cachedRegistryLatest(
    SELF_PACKAGE,
    () => fetchLatestVersion({ timeoutMs: DOCTOR_REGISTRY_TIMEOUT_MS, override: opts.registryFetch }),
    cache,
  );
}

/** Where and whether the registry cache is used on this run: under the run's
 *  home, on the run's clock, and written only when the run is not read-only
 *  (YAW_MCP_READONLY_DIAGNOSTICS promises the diagnostics write nothing), and
 *  not used at all (no read, no write) when YAW_MCP_DISABLE_PERSISTENCE is
 *  set in opts.env. */
function registryCacheFor(opts: DoctorOptions, home: string, readOnly: boolean): RegistryCacheOptions {
  return { home, now: opts.now ?? Date.now, write: !readOnly, env: opts.env };
}

/** One git-sourced server as doctor reports it. */
export interface GitSourceDoctorEntry {
  namespace: string;
  ref: string | null;
  commit: string | null;
  /** `mismatch`: built, but for another platform, arch or node major. */
  build: "ok" | "missing" | "failed" | "mismatch" | "no-commit";
  /** The step the last failed build stopped at, when `build` is "failed". */
  failedStep: string | null;
  /** From the build marker; null when there is no finished build. */
  builtFor: { node: string; platform: string; arch: string; pm: string; builtAt: string } | null;
  /** The last `update --check` (or update) verdict for this pin, from
   *  git/state.json. Null when none was recorded for this commit and url. */
  remote: {
    checkedAt: string;
    kind: GitRefKind | null;
    /** What the tracked ref pointed at; null when the remote lacked it. */
    commit: string | null;
    behind: boolean;
    newerTags: string[];
  } | null;
  /** Why this row is not healthy, and the command that fixes it -- the same
   *  text the text report's warnings carry, so a --json consumer does not
   *  have to turn `build: missing|mismatch` back into a remedy. Set only
   *  when there is one. */
  warning?: string;
}

/** normalizeRepoUrl can throw on a hand-edited file:// url with a bad %-escape;
 *  doctor reads that as "not the same repo" rather than failing the report. */
function sameRepo(a: string, b: string): boolean {
  try {
    return normalizeRepoUrl(a) === normalizeRepoUrl(b);
  } catch {
    return false;
  }
}

function gitRemoteVerdict(
  namespace: string,
  git: NonNullable<UpstreamServerConfig["git"]>,
  state: ReturnType<typeof readGitState>,
): GitSourceDoctorEntry["remote"] {
  const s = Object.hasOwn(state, namespace) ? state[namespace] : undefined;
  if (!s || typeof s !== "object" || git.commit === undefined || s.pinned !== git.commit) return null;
  if (typeof s.checkedAt !== "string" || Number.isNaN(Date.parse(s.checkedAt))) return null;
  if (typeof s.url !== "string" || !sameRepo(s.url, git.url)) return null;
  const commit = typeof s.remote === "string" ? s.remote : null;
  const tracking = s.kind === "branch" || s.kind === "head";
  return {
    checkedAt: s.checkedAt,
    kind: s.kind ?? null,
    commit,
    behind: tracking && commit !== null && commit !== git.commit,
    newerTags: Array.isArray(s.newerTags) ? s.newerTags.filter((t): t is string => typeof t === "string") : [],
  };
}

/**
 * The git sources block. Reads build markers, `.failed` records and
 * git/state.json, and spawns nothing: asking the remote (ls-remote) can prompt
 * for credentials or hang on a private SSH host, so "behind" is whatever the
 * last `update --check` recorded.
 */
async function collectGitSources(opts: {
  servers: UpstreamServerConfig[];
  home: string;
  platform: NodeJS.Platform;
  /** Whether this server came from a project bundles.json, so its rebuild
   *  hint needs `--project`. Per server: under `"extends": "user"` the list
   *  mixes both files. */
  project: (namespace: string) => boolean;
}): Promise<OamRuntimeStatus["git"]> {
  const entries: GitSourceDoctorEntry[] = [];
  const warnings: string[] = [];
  const withGit = opts.servers.filter((s) => s.git !== undefined);
  if (withGit.length === 0) return { entries, warnings };
  const state = readGitState(opts.home);
  const hostMajor = /^v?(\d+)/.exec(process.version)?.[1] ?? "";
  for (const server of withGit) {
    const git = server.git as NonNullable<UpstreamServerConfig["git"]>;
    const ns = server.namespace;
    const row: GitSourceDoctorEntry = {
      namespace: ns,
      ref: git.ref ?? null,
      commit: git.commit ?? null,
      build: "no-commit",
      failedStep: null,
      builtFor: null,
      remote: gitRemoteVerdict(ns, git, state),
    };
    entries.push(row);
    // The loader already warns about an entry with no commit.
    if (git.commit === undefined) continue;
    const dir = gitBuildDir(ns, git.commit, opts.home);
    const missing = await gitBuildMissing(server, opts.home, hasRepoConsent(git.url, opts.home));
    if (missing !== null) {
      const failed = await readGitFailedRecord(gitFailedPath(ns, git.commit, opts.home));
      row.build = failed ? "failed" : "missing";
      row.failedStep = failed?.step ?? null;
      const text = missing.replace(/\s*\n\s*/g, " | ");
      row.warning = text;
      warnings.push(text);
      continue;
    }
    const marker = readBuildMarker(dir, git.commit);
    row.build = "ok";
    if (marker === null) continue;
    row.builtFor = {
      node: printable(String(marker.node)),
      platform: printable(String(marker.platform)),
      arch: printable(String(marker.arch)),
      pm: printable(String(marker.pm)),
      builtAt: printable(String(marker.builtAt)),
    };
    if (buildMatchesHost(marker, opts.platform)) continue;
    row.build = "mismatch";
    const major = /^v?(\d+)/.exec(row.builtFor.node)?.[1] ?? row.builtFor.node;
    const mismatch = `${ns} was built on ${row.builtFor.platform}-${row.builtFor.arch} node ${major}; this is ${opts.platform}-${process.arch} node ${hostMajor}. Rebuild: yaw-mcp update ${ns} --to ${git.commit.slice(0, 7)}${opts.project(ns) ? " --project" : ""}`;
    row.warning = mismatch;
    warnings.push(mismatch);
  }
  return { entries, warnings };
}

async function collectOamRuntimeStatus(opts: {
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  // Accepts sync OR async so doctor's own test fixtures can keep passing a
  // plain object while production passes the async probeOam (issue #91).
  probeFn: () => OamProbe | Promise<OamProbe>;
  /** Latest-version probe for a managed sidecar package, or null when the
   *  registry check is skipped. See sidecarLatestFetcher. */
  sidecarLatest: ((pkg: string) => Promise<string | null>) | null;
  /** The platform the managed tree's install marker is judged against
   *  (platformMismatch). Doctor's own `platform` override, so a report
   *  generated for another machine judges the tree by THAT machine; defaults
   *  to process.platform. The arch half has no override and stays
   *  process.arch. */
  platform?: NodeJS.Platform;
}): Promise<OamRuntimeStatus> {
  const probe = await opts.probeFn();
  // `env` is threaded through so the loader's trust gate sees the SAME
  // environment doctor's own probeProjectTrust does. Without it the loader read
  // process.env while doctor read opts.env, and the two could disagree about
  // whether the project file is honoured -- which would print a bypass warning
  // and an "IGNORED" warning about the same file in the same report.
  //
  // A loader THROW (not a malformed file -- the loader reports that in its
  // own `warnings` -- but a failure inside the loader itself: the trust
  // probe, an unexpected errno) used to be swallowed
  // into `null`, which the rest of this collector cannot tell from "no
  // bundles.json on this machine yet". The report then read "All good" with a
  // fresh-install hint, exit 0, on a machine whose real server list it never
  // saw. The error is carried as a warning instead: it reaches WARNINGS and
  // exit 2 through the same fold as a malformed file, and the OAM RUNTIME
  // servers line names it (see bundlesUnreadable). Scrubbed, because an
  // errno message can carry the path it failed on and the loader's own text
  // can quote a value from the file.
  let bundles: Awaited<ReturnType<typeof loadLocalBundles>> | null = null;
  let bundlesUnreadable: string | null = null;
  try {
    bundles = await loadLocalBundles({ cwd: opts.cwd, home: opts.home, env: opts.env });
  } catch (err) {
    bundlesUnreadable = scrubForWarning(err instanceof Error ? err.message : String(err));
  }
  // Hand describeDefaultRuntime the load we just did instead of letting it do
  // its own -- it reads the SAME file. Two reads was not merely wasteful: the
  // loader warns on a bundles.json it cannot parse, so a malformed file logged
  // "bundles.json is not valid JSON" TWICE per doctor run. Passing null when the
  // load failed is the same answer it would have reached itself (its own catch
  // collapses a failed load to null), so the resolution is unchanged.
  const dflt = await describeDefaultRuntime({ env: opts.env, cwd: opts.cwd, home: opts.home, bundles });
  const servers = (bundles?.config?.servers ?? []).map((s) => ({
    namespace: s.namespace,
    command: s.command,
    env: s.env,
    headers: s.headers,
    url: s.url,
    type: s.type,
    gitTokenSecret: s.git?.tokenSecret,
    toolPinKey: toolPinConfigKey(s),
    info: describeServerRuntime(s, dflt.runtime, probe),
    ...(bundles?.sources?.[s.namespace] !== undefined ? { source: bundles.sources[s.namespace] } : {}),
  }));
  // Report the version actually installed for each package the config asks
  // for -- that is the number an oam-hosted server will run, and the one thing
  // the config file itself cannot tell you.
  const specs = collectSidecarSpecs(bundles?.config?.servers ?? []);
  // Skip the per-package reads entirely when the tree was never created --
  // `sidecars install` is opt-in, so "never run" is the common case, and each
  // package would otherwise cost a stat + read + JSON.parse that can only come
  // back null.
  const anyManaged = hasManagedSidecars(opts.home);
  const packages = await Promise.all(
    specs.map(async (s) => {
      const version = anyManaged ? installedVersion(s.pkg, opts.home) : null;
      // Freshness only for a package that is actually INSTALLED (a missing one
      // already reads as "not in the managed tree" -- its problem is not
      // staleness) and only when the registry check is on at all. In parallel,
      // so N packages cost one timeout window, not N -- doctor must not hang.
      //
      // A REJECTING probe is absorbed here, not trusted to the hook: the
      // documented contract (null = unknown) is the same one registryFetch
      // has, and that one is absorbed inside fetchLatestVersion. Left bare,
      // a rejection propagated through this Promise.all and rejected
      // runDoctor -- the one freshness probe that could take the whole
      // diagnostic down, on a report that exists to be readable when things
      // are broken.
      const latest =
        version !== null && opts.sidecarLatest !== null ? await opts.sidecarLatest(s.pkg).catch(() => null) : null;
      // Strictly behind, on a fetched answer only -- compareSemver treats
      // unparseable as equal, so a weird version cannot invent a false stale.
      const stale = version !== null && latest !== null && compareSemver(version, latest) < 0;
      return { pkg: s.pkg, version, latest, stale };
    }),
  );
  // Why a stale package will NOT be picked up by the background refresh.
  // Asked of buildRefreshPlan rather than re-derived here, because the rule is
  // subtle enough that a second copy would drift: the refresher moves only
  // specs configured "@latest" or unpinned, since an explicit `pkg@0.13.3` is
  // the user's stated version and auto-moving it would defeat the reason
  // sidecars exist (sidecars-cmd.ts: "The version pins itself"). A doctor that
  // decided that separately could advise a refresh the refresher will never
  // perform. Pure and local -- specs, installed versions and latest versions
  // are all already in hand, so this adds no I/O and no network to the report.
  //
  // Guarded because doctor is the command people run WHEN things are broken: a
  // diagnostic that throws while composing a HINT is strictly worse than one
  // that omits the hint. buildRefreshPlan is pure, so this should never fire;
  // if it does, every stale line falls back to the generic suffix.
  const refreshSkips = new Map<string, string>();
  try {
    const plan = buildRefreshPlan({
      specs,
      // Explicit tuple returns: without them TS widens the callback's result
      // to (string | null)[] and the Map constructor rejects it, and relying
      // on contextual typing from another module's parameter type is a
      // needless coupling for two characters of annotation.
      installed: new Map(packages.map((p): [string, string | null] => [p.pkg, p.version])),
      latest: new Map(packages.map((p): [string, string | null] => [p.pkg, p.latest])),
    });
    for (const skip of plan.skipped) refreshSkips.set(skip.pkg, skip.reason);
  } catch {
    // Intentionally empty -- see above.
  }
  // maybeRefreshSidecars' own opt-out predicate, called rather than re-spelled:
  // without it every eligible stale package is described as one the background
  // refresher will carry forward, which is simply false on a machine where the
  // user turned the refresher off -- exactly the reader who most needs to be
  // told to run `sidecars install` by hand. Doctor takes the environment as
  // input, which is why the helper accepts one instead of reading process.env.
  const refreshDisabled = isSidecarRefreshDisabled(opts.env);
  // Who filled the tree vs who is asking. npm resolves native bindings for the
  // node that RUNS the install, so a marker from another platform/arch means
  // the versions above can be present, current, and still fail at spawn here.
  const installedFor = anyManaged ? installedPlatform(opts.home) : null;
  // opts.platform, not process.platform: the same override the CLIENTS
  // launch checks judge paths by (a DoctorOptions test hook, not a CLI flag),
  // so one report run with it set cannot say "foreign path" about an entry
  // and "matches this host" about the tree.
  const hostPlatform = opts.platform ?? process.platform;
  const managed = {
    root: sidecarsRoot(opts.home),
    packages,
    installedFor,
    platformMismatch:
      installedFor !== null && (installedFor.platform !== hostPlatform || installedFor.arch !== process.arch),
  };
  const git = await collectGitSources({
    servers: bundles?.config?.servers ?? [],
    home: opts.home,
    platform: hostPlatform,
    project: (namespace) =>
      bundles?.sources !== undefined
        ? bundles.sources[namespace] === "project"
        : bundles?.path != null && !isUserGlobalBundlesPath(bundles.path, opts.home),
  });
  return {
    probe,
    dflt,
    servers,
    managed,
    git,
    refreshSkips,
    refreshDisabled,
    // The loader-throw warning rides in the same list a malformed file's
    // diagnostics do, so foldBundleWarnings carries it to config.warnings
    // (and so to exit 2) without a second fold. Its text does not start with
    // the project file's path, so the untrusted-project filter leaves it in.
    bundleWarnings:
      bundlesUnreadable !== null ? [`could not read bundles.json: ${bundlesUnreadable}`] : (bundles?.warnings ?? []),
    bundlesPath: bundles?.path ?? null,
    ...(bundles?.extends && bundles.path && bundles.userPath
      ? { bundlesExtends: { path: bundles.path, userPath: bundles.userPath } }
      : {}),
    bundlesUnreadable,
  };
}

function renderOamRuntimeSection(opts: {
  status: OamRuntimeStatus;
  print: (s?: string) => void;
  /** Which platform's install command the not-installed branch names.
   *  DoctorOptions.os (the host unless a test sets it; doctor has no `--os`
   *  flag), so a report built for another OS names that OS's installer. */
  os: InstallOS;
  /** Clock for the git sources "as of ... ago" age. */
  now: () => number;
  /** The platform the managed tree's mismatch was judged against
   *  (collectOamRuntimeStatus's hostPlatform: DoctorOptions.platform, else
   *  process.platform), so the mismatch line names the platform it compared. */
  platform: NodeJS.Platform;
}): void {
  const { status, print } = opts;
  const { probe, dflt, servers } = status;
  print("OAM RUNTIME");
  if (probe.belowMin) {
    print(`  binary:  installed (v${probe.version}) -- below min ${MIN_OAM_VERSION}; IGNORED, servers run on node`);
    // The floor is a released oam (the last one verify:oam-floor passed on),
    // so "below min" is always "out of date" rather than "wrong build" -- and
    // oam updates itself in place (oam is not on npm, and 0.24.0 removed the
    // old node_modules-tree self-update refusal; see the updateWith note in
    // oam-spawn.ts). Naming the one command that fixes it beats
    // re-running an installer that has to be looked up.
    //
    // The restart line is here because this report is the one surface a
    // user reads: the broker's own warn names the restart too, but MCP
    // clients hide stderr. probeOam caches its answer for the life of the
    // process, so a broker that saw the old oam keeps hosting sidecars on
    // node after self-update -- and a fresh `doctor`, which probes anew,
    // reports green while it does.
    print("           fix: oam self-update");
    print("           then: restart yaw-mcp -- a running broker keeps its oam probe for its lifetime");
  } else if (probe.failure !== null) {
    // PRESENT but unusable. This used to print "not installed", which sent a
    // user who has oam installed (and often OAM_BIN set at it) off to install
    // it again, while the real cause -- a binary that wedges or errors on
    // --version -- appeared only as a raw JSON log line on stderr.
    print(`  binary:  installed but UNUSABLE (${oamFailureLabel(probe.failure)}); servers run on node`);
    if (probe.failureDetail !== null) print(`           detail: ${probe.failureDetail}`);
    if (probe.failure === "build-tree") {
      // The generic fix below ("run `oam --version` by hand") is wrong here:
      // that binary answers --version fine, which is exactly why it cannot be
      // told apart from a release by running it. The fix is the PATH/OAM_BIN
      // choice, and oamBuildTreeFix covers the case with no release installed.
      // viaOamBin comes from the probe: it read process.env, not opts.env.
      print(`           fix: ${oamBuildTreeFix(opts.os, probe.viaOamBin === true)}`);
      print("           then: restart yaw-mcp");
    } else {
      print("           fix: run `oam --version` by hand; OAM_BIN overrides which binary is probed");
    }
  } else if (probe.bin === null) {
    print("  binary:  not installed -- node/npx spawns are used directly");
    // The one branch a reader can act on and the one that used to end without
    // saying how. Nothing is broken here -- node is a full fallback -- so this
    // is `install:`, not the `fix:` the below-min and unusable branches print.
    // A user who opens doctor to find out why a server says "oam is not
    // installed" was, until now, sent to the README for the URL.
    print(`           install: ${oamInstallAdvice(opts.os)}`);
  } else if (probe.version === null) {
    // A working --version proves oam exists, so the probe treats an
    // unparseable version as usable and hosts on it (oam-spawn.ts) -- but the
    // MIN_OAM_VERSION floor is gated on a parsed version, so it never ran.
    // Rendering this as "(vunknown, min <floor>)" read exactly like a version
    // that PASSED the floor, which is the one thing this line must not do.
    print(`  binary:  ${probe.bin} (version unparseable -- min ${MIN_OAM_VERSION} NOT verified, hosting anyway)`);
  } else {
    print(`  binary:  ${probe.bin} (v${probe.version}, min ${MIN_OAM_VERSION})`);
  }
  // What THIS process runs on -- the shell's node in practice, since
  // runDoctor is only ever reached from the CLI dispatcher (index.ts); it
  // reads "oam" only if someone runs `oam run dist/index.js doctor` by hand.
  // Explicitly labelled so it is not mistaken for what a client's configured
  // entry will launch: `yaw-mcp doctor` typed into a shell runs on node no
  // matter what the entry says. The per-client "(runs on oam)" marker in
  // CLIENTS answers that one.
  // Guarded, not just cast: process.versions is another runtime's surface, and
  // an unexpected shape would otherwise render "[object Object]" into the one
  // line whose whole job is to be trustworthy.
  const rawOamVersion = (process.versions as Record<string, unknown>).oam;
  const runningOam = typeof rawOamVersion === "string" && rawOamVersion.length > 0 ? rawOamVersion : null;
  print(`  this process: ${runningOam ? `oam ${runningOam}` : `node ${process.version}`}`);
  // Name the exact source: the connect path resolves project-local bundles
  // from the BROKER's cwd, doctor from the shell's cwd — printing the file
  // path makes a divergence between the two spottable.
  const dfltLabel =
    dflt.runtime !== null
      ? `${dflt.runtime} (${dflt.source === "env" ? "env YAW_MCP_DEFAULT_RUNTIME" : `bundles.json defaultRuntime @ ${dflt.path}`})`
      : `(not set -- oam when installed, currently ${probe.bin !== null ? "oam" : "node"})`;
  print(`  default runtime: ${dfltLabel}`);
  if (servers.length === 0) {
    // The zero-server state was rendered as NOTHING AT ALL: the block below is
    // guarded on a non-empty list, so the one question a fresh install has --
    // "is yaw-mcp going to load anything?" -- had no answer anywhere in the
    // report, and a doctor that says "All good" while loading no servers reads
    // as a working setup.
    //
    // Not a warning, and deliberately so: a fresh install with no servers is
    // legitimate, and the WARNINGS fold drives exit 2 (see the exit-code note
    // at the top of this file). This is the informational line the section was
    // missing, in the same place the server table would have been.
    if (status.bundlesUnreadable !== null) {
      // Checked FIRST: bundlesPath is null here too, and the fresh-install
      // branch below would read as "All good, add a server" on a machine
      // whose server list doctor never saw. WARNINGS carries the same text
      // and moves the exit code (see collectOamRuntimeStatus).
      print(`  servers (local bundles.json): unknown -- could not read bundles.json: ${status.bundlesUnreadable}`);
    } else if (status.bundlesPath === null) {
      print("  servers (local bundles.json): none -- no bundles.json on this machine yet.");
      print("           add one: `yaw-mcp add <slug>` (find a slug with `yaw-mcp search <text>`)");
    } else if (status.bundleWarnings.length > 0) {
      // The file was read and produced nothing usable. WARNINGS below carries
      // the reason (foldBundleWarnings puts it there), so point at it rather
      // than restating a diagnostic this line does not own.
      print(`  servers (local bundles.json): none loaded from ${status.bundlesPath} -- see WARNINGS below.`);
    } else {
      print(`  servers (local bundles.json): none -- ${status.bundlesPath} defines no servers.`);
      print("           add one: `yaw-mcp add <slug>` (find a slug with `yaw-mcp search <text>`)");
    }
  }
  if (servers.length > 0) {
    print("  servers (local bundles.json):");
    const layered = status.bundlesExtends;
    if (layered) {
      // Two files, merged: name both, and tag every row with the one it is
      // from. Without the tag a server the project file never mentions reads
      // as one the repo shipped.
      print(`    [project] ${layered.path}  ("extends": "user")`);
      print(`    [user]    ${layered.userPath}`);
    }
    const widest = servers.reduce((m, s) => Math.max(m, s.namespace.length), 0);
    for (const s of servers) {
      const tag = layered ? `${`[${s.source ?? "?"}]`.padEnd(9)}  ` : "";
      print(`    ${tag}${s.namespace.padEnd(widest)}  ${(s.info.runtime ?? "-").padEnd(4)}  ${s.info.reason}`);
    }
    // An `oam` verdict for an npx server is conditional in a way the verdict
    // itself cannot express: the spawn rewrite needs a real on-disk entry
    // (oam has no fetch-on-demand), so a package present in no node_modules
    // and no npx cache stays on npx/node. describeServerRuntime deliberately
    // does not probe that -- it depends on the caches at spawn time and would
    // make this section flap -- so say it once here instead of claiming oam
    // unconditionally.
    // nodeLaunchKind, not `=== "npx"`: an absolute `/usr/local/bin/npx` or a
    // `npx.cmd` shim is the same launch and needs the same caveat.
    const anyNpxOnOam = servers.some(
      (s) => s.info.runtime === "oam" && s.command !== undefined && nodeLaunchKind(s.command) === "npx",
    );
    if (anyNpxOnOam) {
      print("    note: an npx server reaches oam only once its package is on disk (managed");
      print("          tree or npx cache); until then the spawn stays on npx/node.");
    }
  }
  // Which VERSION each sidecar will run. An oam-hosted server runs a copy from
  // disk and cannot re-resolve "@latest" the way npx did, so the version is a
  // fact about this machine that nothing else reports.
  const { managed } = status;
  if (managed.packages.length > 0) {
    const anyInstalled = managed.packages.some((p) => p.version !== null);
    print(`  managed install: ${anyInstalled ? managed.root : "none -- run `yaw-mcp sidecars install`"}`);
    if (anyInstalled) {
      const widest = managed.packages.reduce((m, p) => Math.max(m, p.pkg.length), 0);
      for (const p of managed.packages) {
        // Says what was actually CHECKED. The old wording ("resolves from the
        // npx cache") asserted a lookup doctor never performs -- nothing here
        // reads any npx cache -- and was wrong whenever the package sits in no
        // cache either, which is the case that keeps the server on npx/node.
        //
        // The stale suffix is the registry check: oam cannot re-resolve
        // "@latest", so a pin only moves when `sidecars install` is re-run --
        // without this, "0.3.6" reads identically whether that is current or a
        // year old. Advisory like the UPGRADE AVAILABLE hint, never a warning.
        //
        // WHICH remedy the suffix names is conditional, because only one of
        // them can work, and there are three cases -- not two.
        //
        //   1. Skipped by the plan (an explicit pin or range). "re-run
        //      `yaw-mcp sidecars install`" is advice that cannot succeed: the
        //      generated manifest carries the same pin, npm reinstalls the
        //      same version, and the line reads identical next run. Name the
        //      plan's own reason instead.
        //   2. Eligible, refresher ON. The background check will move it
        //      unattended, so telling the user to run anything is busywork --
        //      and the previous wording did exactly that, because an eligible
        //      package is absent from refreshSkips and fell through to the
        //      generic manual remedy.
        //   3. Eligible, refresher OFF. Nothing automatic is coming, so the
        //      manual remedy is the true one.
        //
        // The skip reason comes from buildRefreshPlan so this report and the
        // refresher cannot disagree about what is going to happen.
        //
        // Case 2 is worded with its two exceptions because doctor checks
        // neither: the refresh stands down for a tree whose manifest the
        // user-global config would not reinstall as it is (sidecar-refresh.ts,
        // step 7b), and passes over a package npm could not move to this
        // version for the length of its back-off.
        const refreshSkip = status.refreshSkips.get(p.pkg);
        const remedy =
          refreshSkip ??
          (status.refreshDisabled
            ? "re-run `yaw-mcp sidecars install` (background refresh is off)"
            : "the daily background refresh will update it, unless the tree was installed from another config or npm could not deliver that version");
        const staleNote = p.stale && p.latest !== null ? `  (latest ${p.latest} -- ${remedy})` : "";
        print(`    ${p.pkg.padEnd(widest)}  ${p.version ?? "not in the managed tree"}${staleNote}`);
      }
      // The versions above can all be present and current and the tree still
      // unusable HERE: npm resolved native bindings for the machine that ran
      // the install, and the tree is keyed on HOME alone (see
      // installedPlatform in sidecars-cmd.ts).
      if (managed.platformMismatch && managed.installedFor !== null) {
        print(
          `    ! installed on ${managed.installedFor.platform}/${managed.installedFor.arch}; this process is ${opts.platform}/${process.arch}.`,
        );
        print("      Native bindings resolve for the installing machine, so these packages can fail");
        print("      at spawn here -- re-run `yaw-mcp sidecars install` on this machine.");
      }
    }
  }
  renderGitSources(status.git.entries, print, opts.now());
  print("");
}

function gitRemoteText(remote: GitSourceDoctorEntry["remote"], now: number): string {
  if (remote === null) return "not checked";
  const age = `${formatRelativeAge(now - Date.parse(remote.checkedAt))} ago`;
  if (remote.kind === "tag") {
    const tags = remote.newerTags.slice(0, 3).map(printable).join(", ");
    const more = remote.newerTags.length > 3 ? ", ..." : "";
    return tags !== "" ? `newer tags ${tags}${more} as of ${age}` : `no newer tag as of ${age}`;
  }
  if (remote.kind === "sha") return `pinned, checked ${age}`;
  if (remote.commit === null) return `not on the remote as of ${age}`;
  return remote.behind ? `behind ${remote.commit.slice(0, 7)} as of ${age}` : `up to date as of ${age}`;
}

const GIT_BUILD_TEXT: Record<GitSourceDoctorEntry["build"], string> = {
  ok: "built ok",
  missing: "not built",
  failed: "build failed",
  mismatch: "built for another machine",
  "no-commit": "no commit pinned",
};

/** `acme_tools  9f3c2a1 (main; behind 4b77e0d as of 2h ago)  built ok  node 22.11 win32-arm64` */
function renderGitSources(entries: GitSourceDoctorEntry[], print: (s?: string) => void, now: number): void {
  if (entries.length === 0) return;
  print("  git sources:");
  const widest = entries.reduce((m, e) => Math.max(m, e.namespace.length), 0);
  for (const e of entries) {
    const ref = printable(e.ref ?? "HEAD");
    const pin = e.commit !== null ? `${e.commit.slice(0, 7)} (${ref}; ${gitRemoteText(e.remote, now)})` : `(${ref})`;
    const build = e.build === "failed" && e.failedStep ? `build failed at ${e.failedStep}` : GIT_BUILD_TEXT[e.build];
    const node = e.builtFor?.node.replace(/^v/, "").split(".").slice(0, 2).join(".");
    const host = e.builtFor ? `  node ${node} ${e.builtFor.platform}-${e.builtFor.arch}` : "";
    print(`    ${e.namespace.padEnd(widest)}  ${pin}  ${build}${host}`);
  }
}

// PROJECT GUIDE section — printed ONLY when a project-scoped YAW-MCP.md is
// being served from a directory whose bundles.json is not approved. An
// approved (or absent) project guide is silent, matching the
// silence-on-empty convention of the reliability / trials sections.
/** One yaw-mcp copy the COPIES section lists. */
export interface CopyRow {
  /** `running` is this doctor process's own copy; `client` is the tree a
   *  client entry's `oam run` launches. */
  role: "running" | "client";
  /** `running (<install method>)`, or the CLIENTS line's `Client (scope)`. */
  label: string;
  /** The `@yawlabs/mcp` package directory, or the raw path when it sits in
   *  none (a dev checkout). Null when there is no path at all. */
  path: string | null;
  /** That copy's version, or null when it could not be read. */
  version: string | null;
  /** Whether the version equals the bundled one; null when it was not
   *  compared (`note` says why). */
  matchesBundled: boolean | null;
  /** Why `matchesBundled` is null, or null when it is not. */
  note: string | null;
}

/** The COPIES section's data, text and --json alike.
 *
 *  Yaw Terminal ships its own copy of yaw-mcp and keeps the global `yaw-mcp`
 *  CLI on that exact version (it records its copy in the bundled-pin file,
 *  bundled-pin.ts). This lists every copy the machine actually runs -- this
 *  process, and each client entry's `oam run` tree -- against it, and any
 *  compared copy on another version is a WARNING (exit 2): a client launching
 *  a different version from the one Yaw Terminal ships is the drift the pin
 *  exists to end. Without a valid pin (no Yaw Terminal, or one that predates
 *  the pin) the copies are listed and nothing is compared. */
export interface CopiesStatus {
  bundled: {
    state: "absent" | "invalid" | "valid";
    /** The pin file read (absent or not). */
    pinPath: string;
    /** The bundled version, from its package.json; null unless valid. */
    version: string | null;
    packageDir: string | null;
    /** The Yaw Terminal version that wrote the pin, when it says. */
    yawVersion: string | null;
    /** Why an `invalid` pin was ignored; null otherwise. */
    reason: string | null;
  };
  copies: CopyRow[];
  /** How many compared copies differ from the bundled version. */
  mismatches: number;
}

function defaultCopyVersion(packageDir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/** Why the running copy is not compared, for an install method Yaw Terminal
 *  does not align. A clause per method, because the note is read as prose (and
 *  is the --json `note`): the raw method id made "a npx copy" / "a unknown
 *  copy". The aligned methods never reach the note; they fall to the default. */
function unalignedCopyReason(method: InstallMethod): string {
  switch (method) {
    case "npx":
      return "it runs from the npx cache";
    case "local-node-modules":
      return "it is installed in a project's node_modules";
    case "dev-checkout":
      return "it runs from a source checkout";
    case "binary":
      return "it is a standalone binary";
    case "unknown":
      return "its install method could not be determined";
    default:
      return "it is not the global install";
  }
}

/** Collect the COPIES section: the status block plus the warnings each
 *  mismatched copy folds into the report. One collector for both surfaces. */
function collectCopiesStatus(opts: { doctor: DoctorOptions; clients: readonly ClientProbeResult[] }): {
  status: CopiesStatus;
  warnings: string[];
} {
  const inspection = (opts.doctor.bundledPin ?? defaultInspectBundledPin)();
  const readVersion = opts.doctor.copyVersion ?? defaultCopyVersion;
  const pin = inspection.state === "valid" ? inspection.pin : null;
  const bundled: CopiesStatus["bundled"] =
    inspection.state === "valid"
      ? {
          state: "valid",
          pinPath: inspection.pin.pinPath,
          version: inspection.pin.version,
          packageDir: inspection.pin.packageDir,
          yawVersion: inspection.pin.yawVersion,
          reason: null,
        }
      : {
          state: inspection.state,
          pinPath: inspection.pinPath,
          version: null,
          packageDir: null,
          yawVersion: null,
          reason: inspection.state === "invalid" ? inspection.reason : null,
        };
  const same = (v: string, b: string): boolean => compareSemver(v, b) === 0;
  // compareSemver answers 0 for a side that does not parse, which here would
  // read as "matches bundled". So a verdict needs an exact version on BOTH
  // sides, after the leading "v" compareSemver also tolerates.
  const exact = (v: string): boolean => isExactVersion(v.startsWith("v") ? v.slice(1) : v);
  const copies: CopyRow[] = [];
  const warnings: string[] = [];
  const noPin = "no bundled copy recorded to compare against";
  const inexactPin = "the bundled version is not a release version";
  const inexactCopy = "its version is not a release version";
  const inexactNote = (v: string, b: string): string | null =>
    !exact(b) ? inexactPin : !exact(v) ? inexactCopy : null;

  // This process. Only a copy Yaw Terminal keeps aligned is compared: the
  // global CLI (npm / pnpm / bun) and an app-bundled copy. An npx cache or a
  // project's node_modules is not Yaw's to align, so a version difference
  // there is not drift.
  const argvPath = opts.doctor.argvPath ?? process.argv[1];
  const method: InstallMethod = detectInstallMethod(argvPath);
  const runningVersion = opts.doctor.currentVersion ?? VERSION;
  const runningPath = runningPackageDir(argvPath) ?? argvPath ?? null;
  const aligned = GLOBAL_UPGRADE_METHODS.includes(method) || method === "bundled-app";
  let runningNote: string | null = null;
  if (runningVersion === "dev") runningNote = "an unbuilt checkout has no version";
  else if (!aligned) runningNote = `${unalignedCopyReason(method)} -- Yaw Terminal aligns only the global install`;
  else if (pin === null) runningNote = noPin;
  else runningNote = inexactNote(runningVersion, pin.version);
  const runningMatches = runningNote === null && pin !== null ? same(runningVersion, pin.version) : null;
  copies.push({
    role: "running",
    label: `running (${method})`,
    path: runningPath,
    version: runningVersion,
    matchesBundled: runningMatches,
    note: runningNote,
  });
  if (runningMatches === false && pin !== null) {
    warnings.push(
      method === "bundled-app"
        ? `COPIES: this yaw-mcp (${runningVersion}, ${runningPath}) is not the copy Yaw Terminal recorded as bundled (${pin.version}, ${pin.packageDir}) -- restart Yaw Terminal so it records the copy it ships.`
        : `COPIES: the global yaw-mcp (${runningVersion}, ${runningPath}) is not on the version Yaw Terminal bundles (${pin.version}) -- run \`yaw-mcp upgrade --run\` to align it, or restart Yaw Terminal, which aligns it at launch.`,
    );
  }

  // Each client entry's `oam run` tree: the copy that client actually starts.
  for (const c of opts.clients) {
    const entry = c.launchOamEntry;
    if (entry === null) continue;
    const { label } = clientLabel(c);
    const packageDir = runningPackageDir(entry);
    const version = c.launchOamEntryMissing !== null || packageDir === null ? null : readVersion(packageDir);
    let note: string | null = null;
    if (c.launchOamEntryMissing !== null) note = "its entry file is missing (see INSTALLED CLIENTS)";
    else if (packageDir === null) note = "the entry is not inside an @yawlabs/mcp package";
    else if (version === null) note = "its package.json version could not be read";
    else if (pin === null) note = noPin;
    else note = inexactNote(version, pin.version);
    const matchesBundled = note === null && pin !== null && version !== null ? same(version, pin.version) : null;
    copies.push({ role: "client", label, path: packageDir ?? entry, version, matchesBundled, note });
    if (matchesBundled === false && pin !== null) {
      warnings.push(
        `COPIES: ${label} launches yaw-mcp ${version} from ${packageDir}, not the version Yaw Terminal bundles (${pin.version}) -- align that copy (\`yaw-mcp upgrade --run\` for the global install; Yaw Terminal also aligns it at launch), or re-run \`${installCommandFor(c)}\` to point the entry at an aligned copy.`,
      );
    }
  }

  return { status: { bundled, copies, mismatches: warnings.length }, warnings };
}

function renderCopiesSection(status: CopiesStatus, print: (s?: string) => void): void {
  print("COPIES (yaw-mcp copies this machine runs, against Yaw Terminal's bundled copy)");
  const b = status.bundled;
  if (b.state === "valid") {
    const yaw = b.yawVersion === null ? "Yaw Terminal" : `Yaw Terminal ${b.yawVersion}`;
    print(`  bundled (${yaw}): ${b.version}  ${b.packageDir}`);
  } else if (b.state === "invalid") {
    print(`  bundled: pin ignored -- ${b.reason}`);
    print(`    ${b.pinPath}`);
  } else {
    print("  bundled: none recorded -- no Yaw Terminal on this machine, or one older than the bundled-copy pin");
  }
  for (const row of status.copies) {
    const verdict =
      row.matchesBundled === true
        ? " -- matches bundled"
        : row.matchesBundled === false
          ? ` -- MISMATCH (bundled is ${b.version})`
          : row.note === null
            ? ""
            : ` -- not compared: ${row.note}`;
    print(`  ${row.label}: ${row.version ?? "unknown"}${verdict}`);
    if (row.path !== null) print(`    ${row.path}`);
  }
  print("");
}

/** What the TOOL SURFACE section (text) / `toolPins` block (json) reports:
 *  whether pinning is on, where the pins live, and each CONFIGURED server
 *  whose tool surface differs from its pin (tool-pins.ts). Counts only -- the
 *  names are `yaw-mcp trust tools <ns>`'s to print. */
export interface ToolPinStatus {
  enabled: boolean;
  path: string;
  changed: Array<{ namespace: string; added: number; removed: number; changed: number }>;
  /** Set when tool-pins.json was IGNORED (unreadable / corrupt / newer schema),
   *  so a blank section does not read as "nothing changed". */
  ignored?: string;
}

/** Read-only by construction (one quiet read of tool-pins.json, no lock), so
 *  it needs no READONLY_DIAGNOSTICS branch. Looked up under each server's
 *  CURRENT launch config, the same key a session would use, so a pin left
 *  behind by an edited entry is not reported against the new one. */
async function collectToolPinStatus(opts: {
  home: string;
  env: NodeJS.ProcessEnv;
  servers: OamRuntimeStatus["servers"];
}): Promise<ToolPinStatus> {
  const store = await readToolPins(opts.home, { quiet: true });
  const changed: ToolPinStatus["changed"] = [];
  for (const s of opts.servers) {
    const diff = pendingToolDrift(store, s.namespace, s.toolPinKey);
    if (diff) {
      changed.push({
        namespace: s.namespace,
        added: diff.added.length,
        removed: diff.removed.length,
        changed: diff.changed.length,
      });
    }
  }
  return {
    enabled: isToolPinningEnabled(opts.env),
    path: toolPinsPath(opts.home),
    changed,
    ...(store.ignored !== undefined ? { ignored: store.ignored } : {}),
  };
}

/** TOOL SURFACE section. Omitted when no configured server has a pending
 *  change, so an ordinary report is unchanged.
 *
 *  Informational, and deliberately NOT folded into config.warnings (same call
 *  as renderProjectGuideSection): tool-surface pinning is WARN MODE, and a
 *  folded warning takes doctor to exit 2 -- which would fail a CI job over a
 *  server that published a new tool. */
function renderToolPinSection(opts: { status: ToolPinStatus; print: (s?: string) => void }): void {
  const { status, print } = opts;
  // An ignored store is reported even with no changes, so a blank result does
  // not read as "all clear" when the file could not be used at all.
  if (status.changed.length === 0 && status.ignored === undefined) return;
  // The header names what is actually wrong: claiming "changed since pinned"
  // when the store was merely unreadable would be a false statement.
  print(status.changed.length > 0 ? "TOOL SURFACE (changed since pinned)" : "TOOL SURFACE");
  if (status.ignored !== undefined) {
    print(
      `  ! ${status.path} was ignored (${status.ignored}); its recorded surfaces are not being read until it is fixed.`,
    );
  }
  for (const c of status.changed) {
    print(
      `  ! ${c.namespace}: tool surface changed since it was pinned (+${c.added} added, -${c.removed} removed, ~${c.changed} changed) -- review with \`yaw-mcp trust tools ${c.namespace}\``,
    );
  }
  print("  Not blocked: this is a warning, and it does not change the exit code.");
  if (!status.enabled) {
    print("  YAW_MCP_TOOL_PINS is off, so sessions no longer record or report changes.");
  }
  print("");
}

function renderProjectGuideSection(opts: { guide: GuideFile | null; print: (s?: string) => void }): void {
  const notice = projectGuideNotice(opts.guide);
  if (!notice) return;
  opts.print("PROJECT GUIDE");
  // Same `  ! ` shape as the WARNINGS section so it reads as a flag, even
  // though it deliberately does not feed the exit code.
  opts.print(`  ! ${notice}`);
  opts.print("");
}

// Prints the STATE section. Broken out so the control flow in
// runDoctor stays linear — this is already the third file-reading
// section (config, client probes, history scan).
function renderStateSection(opts: {
  filePath: string;
  disabled: boolean;
  /** State loaded once by collectStateStatus, or null. Null does NOT mean
   *  "persistence is disabled": it is also null when the peek says the file
   *  is missing, malformed, an unreadable version, or unreadable at all --
   *  only an "ok" peek's state is handed on. Read `disabled` / `peek` for
   *  which of those it is. */
  persisted: PersistedState | null;
  /** Peek result from collectStateStatus, so state.json is not re-read. Null
   *  EXACTLY when `disabled` (collectStateStatus skips the peek then), which
   *  is why the disabled branch below is the only null branch. */
  peek: StatePeek | null;
  print: (s?: string) => void;
  /** Clock for the "last saved ... ago" age; doctor's `now` hook, so a test
   *  can pin the age. Defaults to Date.now. */
  now?: () => number;
}): void {
  const { filePath, disabled, persisted, peek, print } = opts;
  print("STATE");
  if (disabled || peek === null) {
    print("  status: disabled via YAW_MCP_DISABLE_PERSISTENCE");
    print("");
    return;
  }
  print(`  path:   ${filePath}`);
  if (peek.kind === "malformed") {
    print("  status: corrupt -- file exists but JSON is unparseable");
    print(`  fix:    \`yaw-mcp reset-learning\` to clear, or open ${filePath} and fix by hand`);
    print(`  detail: ${peek.message}`);
    print("");
    return;
  }
  if (peek.kind === "stale-version") {
    print(`  status: schema mismatch (${statePeekDetail(peek)})`);
    // A version ABOVE this build's is not an old file to drop: persistence.ts
    // flags it loadFailed so this process never saves over it, and the remedy
    // is upgrading this install. Advising reset-learning there would delete
    // the newer yaw-mcp's live learning.
    if (typeof peek.version === "number" && peek.version > peek.expected) {
      print("  fix:    written by a newer yaw-mcp -- upgrade this install; this process will not save over it");
    } else {
      print("  fix:    `yaw-mcp reset-learning` to drop the old file -- learning will rebuild on use");
    }
    print("");
    return;
  }
  if (peek.kind === "unreadable") {
    print(`  status: unreadable (${peek.message})`);
    print("");
    return;
  }
  // persisted can still be null here even though the malformed / stale-version
  // / unreadable peeks returned above: collectStateStatus only hands state on
  // for an "ok" peek, so a MISSING file arrives as null. That is the same thing to
  // a reader as a file that exists but has never been saved, and both take
  // the "no persisted state yet" line below.
  if (!persisted || stateNeverSaved(persisted)) {
    print("  (no persisted state yet -- will be created on the first tool call)");
  } else {
    // savedAt 0 with rows is a hand-edited or damaged timestamp (see
    // stateNeverSaved): the rows still load, so they are counted below.
    const age =
      persisted.savedAt === 0 ? "unknown" : `${formatRelativeAge((opts.now ?? Date.now)() - persisted.savedAt)} ago`;
    print(`  last saved:           ${age}`);
    print(`  learning entries:     ${Object.keys(persisted.learning).length}`);
    print(`  pack history entries: ${persisted.packHistory.length}`);
    print(`  tool caches:          ${Object.keys(persisted.toolCache).length}`);
    print(`  pre-warm failures:    ${Object.keys(persisted.prewarmFailures ?? {}).length}`);
  }
  print("");
}

/** True when a loaded state.json holds nothing the server would use: no save
 *  timestamp AND no row in any map. Not savedAt === 0 alone, which is what
 *  both renderers and the --json block used to gate on: persistence.ts maps
 *  any non-numeric savedAt (a hand-written ISO string, the key deleted) to 0
 *  while still loading learning, pack history, the tool cache and pre-warm
 *  failures -- so doctor reported "no persisted state yet", zero counts and no
 *  RELIABILITY over rows `yaw-mcp status` and the broker were using. */
function stateNeverSaved(persisted: PersistedState): boolean {
  return (
    persisted.savedAt === 0 &&
    Object.keys(persisted.learning).length === 0 &&
    persisted.packHistory.length === 0 &&
    Object.keys(persisted.toolCache).length === 0 &&
    Object.keys(persisted.prewarmFailures ?? {}).length === 0
  );
}

type StatePeek =
  | { kind: "missing" }
  | { kind: "ok" }
  | { kind: "malformed"; message: string }
  | { kind: "stale-version"; version: unknown; expected: number }
  | { kind: "unreadable"; message: string };

/** What loadStateClassified found, in doctor's own five words. No parsing
 *  here: every kind is the classification persistence.ts made at its single
 *  read+parse (a BOM stripped, a top-level array called malformed, a v1 file
 *  read as ok because it migrates), so doctor reports the file exactly as the
 *  server will load it.
 *
 *  That includes ENOTDIR -- a path component that is a regular file -- which
 *  the load classifies as no file at all; doctor's own peek used to call it
 *  unreadable. */
function statePeekOf(classified: ClassifiedState): StatePeek {
  if (classified.missing) return { kind: "missing" };
  const failure = classified.failure;
  if (failure === null) return { kind: "ok" };
  if (failure.kind === "stale-version") {
    return { kind: "stale-version", version: failure.version, expected: STATE_SCHEMA_VERSION };
  }
  return { kind: failure.kind, message: failure.message };
}

/** One-line explanation for a non-ok peek, for the --json state.detail
 *  field. The text path prints the same facts as `detail:` / `status:`
 *  lines; this keeps the two surfaces carrying the same information. */
function statePeekDetail(peek: StatePeek): string | null {
  if (peek.kind === "malformed" || peek.kind === "unreadable") return peek.message;
  if (peek.kind === "stale-version") {
    return `file is ${stateFileVersion(peek.version)}, this yaw-mcp reads v${peek.expected}`;
  }
  return null;
}

/** A stale-version file's own `version`, as the status line names it. A
 *  number prints bare; anything else prints quoted with its type. Printed raw,
 *  the string "2" against a v2 build read "file is v2, this yaw-mcp reads v2"
 *  -- a mismatch line naming two equal versions. */
function stateFileVersion(version: unknown): string {
  if (typeof version === "number") return `v${version}`;
  if (version === undefined || version === null) return "v?";
  const type = Array.isArray(version) ? "an array" : typeof version === "object" ? "an object" : `a ${typeof version}`;
  const shown = JSON.stringify(version);
  return `v${shown.length > 40 ? `${shown.slice(0, 37)}...` : shown} (${type})`;
}

// Roll up the flaky-dormant list from persisted state.json. Mirrors the
// cross-session reliability block in mcp_connect_health so the CLI
// diagnostic and the LLM-facing health tool agree on what counts as
// flaky. Silently omitted when persistence is disabled or nothing
// qualifies — no point printing an empty header.
function renderReliabilitySection(opts: {
  disabled: boolean;
  /** State loaded once by the caller, or null. Null covers persistence being
   *  disabled AND every unusable-file case (missing, malformed, unreadable
   *  version, unreadable), which is why the guard below tests `persisted`
   *  rather than trusting `disabled` alone. */
  persisted: PersistedState | null;
  print: (s?: string) => void;
  /** Clock for the "last used ... ago" ages (DoctorOptions.now), the one the
   *  STATE section above it reads. */
  now?: () => number;
}): void {
  const { disabled, persisted, print } = opts;
  if (disabled || !persisted) return;

  const entries = Object.entries(persisted.learning).map(([namespace, usage]) => ({ namespace, usage }));
  const flaky = selectFlakyNamespaces(entries, 5);
  if (flaky.length === 0) return;

  // "(top 5)" because selectFlakyNamespaces is capped here and in the --json
  // block, while `yaw-mcp status` lists every flaky namespace under the same
  // definition -- a reader comparing the two must be able to see the cap.
  print("RELIABILITY (top 5 dormant, <80% success)");
  const now = (opts.now ?? Date.now)();
  for (const { namespace, usage } of flaky) {
    const rate = Math.round((usage.succeeded / usage.dispatched) * 100);
    const age = formatRelativeAge(now - usage.lastUsedAt);
    print(`  ${namespace} -- ${usage.dispatched} calls, ${rate}% success, last used ${age} ago`);
  }
  print("");
}

/** The display sentence for how to sweep what a read-only run left in place.
 *  The --json `trials.sweepHint`; the per-trial warnings carry the same two
 *  commands. */
const TRIAL_SWEEP_HINT = `Expired trials are not swept while ${READONLY_DIAGNOSTICS_ENV} is set. Run \`yaw-mcp doctor\` with it unset to sweep them all, or \`yaw-mcp try-cleanup <slug>\` to remove one.`;

/** The doctor-facing wording for an expired trial a read-only run scanned and
 *  did not sweep. Shaped like trialGcFailureWarning's "peel" line, because
 *  what the user has to do about it is the same: the entry may still be wired
 *  in. "May", not "is": the scan reads the marker, not the client config, and
 *  reading the config to find out is exactly the peel this run skipped. */
function trialUnsweptWarning(entry: TrialScanEntry): string {
  const { slug, clientPath } = entry.marker;
  return `trial "${slug}": expired but not swept -- ${READONLY_DIAGNOSTICS_ENV} is set, so this run edits no client config, and its entry may still be wired into ${clientPath}; run \`yaw-mcp doctor\` with ${READONLY_DIAGNOSTICS_ENV} unset to sweep it, or \`yaw-mcp try-cleanup ${slug}\``;
}

/** The trial scan and what the sweep step did with it, for BOTH doctor paths
 *  -- the text TRIALS section and the --json `trials` block -- so the two
 *  cannot disagree about whether this run swept, or word its warnings apart. */
interface TrialStatus {
  scan: TrialScanResult;
  gc: { cleared: number; failed: number; failures: TrialGcFailure[] };
  /** Expired trials a read-only run left in place. Always empty when the
   *  sweep ran: every expired trial is then cleared or in `gc.failures` --
   *  including when the sweep itself rejected, which puts every expired
   *  trial in `gc.failures` (see collectTrialStatus). */
  unswept: TrialScanEntry[];
  /** The warnings to fold, in order: the sweep's failures, or the unswept
   *  trials (only one of the two can be non-empty). */
  warnings: string[];
}

async function collectTrialStatus(opts: {
  home: string;
  now?: () => number;
  /** YAW_MCP_READONLY_DIAGNOSTICS: scan and report, never sweep. */
  readOnly: boolean;
}): Promise<TrialStatus> {
  const { home, now, readOnly } = opts;
  // Scan once, then hand the scan to the GC pass so the trials dir isn't read
  // twice (GC only unlinks expired markers, so live/malformed in this
  // pre-sweep scan match the post-sweep readout state).
  const scan = await scanTrials({ home, now });
  if (readOnly) {
    // No gcExpiredTrials at all: it is a read-modify-write of client configs
    // and an unlink of markers, taken with no lock against the client that
    // owns the file. Everything it would have acted on is reported instead.
    return {
      scan,
      gc: { cleared: 0, failed: 0, failures: [] },
      unswept: scan.expired,
      warnings: scan.expired.map(trialUnsweptWarning),
    };
  }
  // Best-effort: a sweep that rejects does not abort the diagnostic. It is
  // not swallowed either. gcExpiredTrials catches per marker, so no rejection
  // is expected -- but the catch here used to answer one with an EMPTY result,
  // and every expired trial in the scan then appeared nowhere: not cleared,
  // not failed, not unswept, no warning, and doctor could say "All good" over
  // entries still wired in. Each one is reported as a failure instead, so the
  // state reaches the TRIALS section, WARNINGS and exit 2. Stage "peel" is
  // the conservative reading (the entry may still be in the client config);
  // the warning says "may", because how far the sweep got is not known.
  let gc: TrialStatus["gc"];
  let warnings: string[];
  try {
    gc = await gcExpiredTrials({ home, now, scan });
    warnings = gc.failures.map(trialGcFailureWarning);
  } catch (err) {
    const error = `the sweep stopped before finishing: ${err instanceof Error ? err.message : String(err)}`;
    const failures: TrialGcFailure[] = scan.expired.map(({ marker, path }) => ({
      slug: marker.slug,
      clientPath: marker.clientPath,
      markerPath: path,
      stage: "peel",
      error,
    }));
    gc = { cleared: 0, failed: failures.length, failures };
    warnings = failures.map(
      (f) =>
        `trial "${f.slug}": expired, and ${f.error} -- its entry may still be wired into ${f.clientPath}; rerun \`yaw-mcp doctor\`, or run \`yaw-mcp try-cleanup ${f.slug}\``,
    );
  }
  return { scan, gc, unswept: [], warnings };
}

// Trials section — runs the expired-trial GC pass first (peels each
// expired entry out of its client config + deletes the marker), then
// renders the still-live trials
// with their countdown. Section is OMITTED when there are no trials
// at all so healthy installs stay quiet. Mirrors the silence-on-empty
// convention of the reliability section.
// A read-only run skips the GC pass and says how many expired trials it left.
async function renderTrialsSection(opts: {
  home: string;
  print: (s?: string) => void;
  now?: () => number;
  readOnly: boolean;
}): Promise<string[]> {
  const { home, print, now, readOnly } = opts;
  const { scan, gc, unswept, warnings } = await collectTrialStatus({ home, now, readOnly });
  // The failures are part of the visibility predicate AND are returned as
  // warnings: an expired trial the sweep could not finish used to vanish
  // from this section entirely (the sweep logged it at debug and doctor
  // said "All good"). Returning them lets the text path fold them into
  // config.warnings exactly like the --json path, so both surfaces exit 2
  // for the same state. A read-only run's unswept trials follow the same rule.
  if (
    scan.live.length === 0 &&
    gc.cleared === 0 &&
    gc.failed === 0 &&
    unswept.length === 0 &&
    scan.malformed.length === 0
  ) {
    return warnings;
  }
  print("TRIALS (yaw-mcp try)");
  if (gc.cleared > 0) {
    print(`  swept ${gc.cleared} expired trial${gc.cleared === 1 ? "" : "s"} this run`);
  }
  if (gc.failed > 0) {
    // The per-failure detail is a WARNING -- the caller folds `warnings` into
    // config.warnings, and the WARNINGS block prints each one -- so it is
    // printed THERE, once, like the trust and bundle warnings. This section
    // used to print the same line as well, so every un-finishable trial
    // appeared twice in the report. Say how many here and point at the block
    // that carries the detail.
    print(`  ${gc.failed} expired trial${gc.failed === 1 ? "" : "s"} could not be swept -- see WARNINGS`);
  }
  if (unswept.length > 0) {
    // Count here, detail under WARNINGS -- the same once-only split as the
    // failed line above.
    print(
      `  ${unswept.length} expired trial${unswept.length === 1 ? "" : "s"} not swept (${READONLY_DIAGNOSTICS_ENV} is set) -- see WARNINGS`,
    );
  }
  for (const { marker, msUntilExpiry } of scan.live) {
    print(`  ${marker.slug} -> ${marker.clientName} (${marker.clientPath}) -- expires in ${formatTtl(msUntilExpiry)}`);
  }
  for (const path of scan.malformed) {
    print(`  ! malformed marker at ${path} (delete by hand)`);
  }
  print("");
  return warnings;
}

// Compact relative age for STATE output. We'd rather show "3m" than a
// raw millisecond count; finer granularity isn't useful when the file
// is only written after a 1s debounce.
export function formatRelativeAge(ms: number): string {
  const clamped = Math.max(0, ms);
  const s = Math.floor(clamped / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return `${d}d`;
}

function schemaSuffix(f: LoadedConfigFile): string {
  if (f.version === undefined) return "";
  if (f.version > CURRENT_SCHEMA_VERSION)
    return ` (schema v${f.version}, this yaw-mcp supports v${CURRENT_SCHEMA_VERSION})`;
  return ` (schema v${f.version})`;
}

/** One-line status string for the CLIENTS section of doctor output.
 *  Centralises the per-state wording so the renderer in `runDoctor`
 *  doesn't carry a nested ternary tree as more states get added. `client`
 *  is the row's label ("Codex CLI"), for the clauses that say what that
 *  client does with the file. */
function renderClientStatus(c: ClientProbeResult, installCmd: string, client: string): string {
  if (c.unavailable) {
    return c.unavailableReason !== undefined
      ? `not supported on this OS yet -- ${c.unavailableReason}`
      : "unavailable on this OS";
  }
  // A READ failure, named as one. It used to fall into the malformed line
  // below and send the user hunting for a syntax error in a file that is a
  // directory, or that the process simply cannot open. No install hint: on
  // the shapes that produce this (EISDIR, EACCES) `install` cannot write the
  // file either, and on the transient one (win32 EBUSY) nothing needs fixing.
  if (c.unreadable !== null) {
    // The transient shape gets no "check its permissions": there is nothing
    // to check, the file is fine and the next read succeeds. It also raises
    // no warning -- see clientCannotLaunch -- so this line is the only place
    // the contention is reported at all.
    if (isTransientRead(c)) {
      return `exists but could not be read just now (${c.unreadable}) -- another process holds it; rerun doctor`;
    }
    return `exists but could not be read (${c.unreadable}) -- check the file and its permissions, then rerun doctor`;
  }
  // The file was read and parsed; doctor's own check on it threw. Nothing the
  // user can fix in the file, so the line says whose fault it is. Two shapes,
  // named apart: a throw from the walk BEFORE any entry (checkFailedFileLevel)
  // describes the whole file, and saying "this entry" over it would name a row
  // the check never reached.
  if (c.checkFailed !== null) {
    return c.checkFailedFileLevel
      ? `read, but doctor could not check this file (${c.checkFailed}) -- please report this as a yaw-mcp bug`
      : `read, but doctor could not check this entry (${c.checkFailed}) -- please report this as a yaw-mcp bug`;
  }
  // install REFUSES this file (exit 1, --force included -- see
  // unparseableConfigFix), so the old "fix or rerun `yaw-mcp install`" offered
  // a rerun that could only hit that refusal. The remedy is install's own,
  // from the one helper both surfaces call, and names this row's command.
  // The syntax word is the row's own (`c.syntax`), so a config.toml that does
  // not parse says TOML and names the TOML fix.
  // A TOML file that is not UTF-8 carries the read's detail, with its byte
  // offset (see malformedDetail); a file that does not parse prints no
  // detail, as it always has.
  if (c.malformed) {
    const detail = c.malformedDetail !== null ? ` (${c.malformedDetail})` : "";
    return `exists but ${c.syntax} is malformed${detail} -- install refuses to overwrite it; ${unparseableConfigFix(`run \`${installCmd}\``, c.syntax)}`;
  }
  // The same trap one level down: the file parses, but a key on the way to the
  // entry holds a shape install refuses rather than drop -- a non-empty array
  // on a JSON-family row (blockedSegment in client-config-json.ts), any non-table
  // `mcp_servers` on a TOML row, whose adapter repairs nothing in place. It
  // used to fall through to "present, no entry -- run install", and running
  // it exits 1.
  if (c.containerBlocked !== null) {
    return `present, but ${c.containerBlocked}, not ${containerNounFor(c.syntax)} -- install refuses to overwrite it; ${blockedContainerFix(`run \`${installCmd}\``, c.syntax)}`;
  }
  // The file parses for US and not for its client -- strict JSON (Claude
  // Code's project `.mcp.json`) carrying a comment or a trailing comma. Every
  // branch below reads the ENTRIES, and every one of them would be describing
  // a file the client loads nothing from: an entry that is present and not
  // loading reported "OK", an absent one "present, no entry -- run install",
  // and that run exits 1 on this very file. The problem clause and the fix are
  // the write refusal's own helpers, so the two surfaces cannot drift.
  //
  // BELOW containerBlocked deliberately: install checks the blocked read
  // first (applyClientConfigEdits), so on a file that is both, the blocked
  // refusal is the one the user would actually hit. A REPARABLE container
  // leaves containerBlocked null and lands here, which is right -- install
  // repairs that key and is then refused by the unloadable gate.
  if (c.unloadable !== null) {
    return `exists but ${c.unloadable} -- install refuses to write into it; ${unloadableConfigFix(`run \`${installCmd}\``)}`;
  }
  // The same class of file, found through a top-level setting instead of the
  // syntax: a row's top-level default at a value NO release of its client
  // loads the file with (Codex's `mcp_optional_startup_grace_ms` at an integer
  // no TOML integer holds -- RootValueRefusal.everyRelease). Install refuses
  // to write into that file (exit 1, --dry-run and --skip included), so every
  // line below -- "present, no entry -- run install" above all, which is what
  // this file read as before -- would name a run that is refused, and every
  // entry line would describe an entry the client never reads. It says what
  // install's refusal says, in its words: the value, why no release loads it,
  // and what to change it to. Warned about only beside our entry (see
  // clientCannotLaunch). Ranked with the unloadable line above: install asks
  // the unloadable question first, and this one before it looks at the
  // container (an inline `mcp_servers = { ... }` below) or the entry.
  const noReleaseLoads = c.rootDefaults.find(
    (d): d is Extract<RootDefaultProbe, { state: "refused-every-release" }> => d.state === "refused-every-release",
  );
  if (noReleaseLoads !== undefined) {
    return `exists but sets ${noReleaseLoads.key} to ${noReleaseLoads.value}, ${noReleaseLoads.everyRelease}, so ${client} will not load the file -- install refuses to write into it; ${noReleaseLoads.fix}, then run \`${installCmd}\``;
  }
  // Our entry is there, but in a spelling install will not rewrite (for TOML:
  // an inline table, dotted keys, an array of tables, or an entry inside an
  // inline `mcp_servers = { ... }`). Present, so not "no entry"; not a
  // warning, since the client may well load it; but its launch command went
  // unchecked -- the adapter's read carries no entries -- so the line says so
  // rather than reporting OK. The by-hand step is the ADAPTER's, per shape:
  // "rewrite it as its own table (or delete it)" is what three of those
  // shapes need and exactly wrong for the fourth, where a new header would
  // redefine the inline container and a deletion leaves it just as
  // unextendable.
  if (c.entryUnspliceable !== null) {
    return `has "${ENTRY_NAME}" entry, but it is ${c.entryUnspliceable.reason} -- install will not edit it and doctor cannot check its launch command; ${c.entryUnspliceable.fix}, then run \`${installCmd}\``;
  }
  // No entry, and the container cannot take one: a TOML inline
  // `mcp_servers = { ... }`, which the header install writes would redefine.
  // The file loads as it is, so not a warning -- but the "present, no entry
  // -- run install" line below would name a run that exits 1, the same
  // fall-through the containerBlocked branch exists to prevent.
  if (c.containerUnspliceable !== null) {
    return `present, no "${ENTRY_NAME}" entry, but the container is ${c.containerUnspliceable.reason} -- install refuses to write into it; ${c.containerUnspliceable.fix}, then run \`${installCmd}\``;
  }
  // Checked BEFORE the combined legacy branch: a launch command that no longer
  // exists is the one state that means the client cannot start yaw-mcp AT ALL,
  // and the combined branch used to swallow it -- a config carrying both a
  // legacy entry and a rotted absolute command reported "OK" and told the user
  // to remove the OTHER entry, leaving only the broken one. When both are true
  // the legacy entry is named rather than dropped, so neither problem goes
  // unnamed.
  //
  // Hoisted above all THREE cannot-launch branches, not just the first: a
  // bare `oam` command (or a rotted oam entry file) plus a legacy entry used
  // to report only the launch problem, so fixing it took two doctor runs --
  // the legacy hint only appeared once the first fault was gone. All three
  // states mean "cannot start", so all three carry the same trailer.
  //
  // "install removes it", not "remove it once the working entry is back": each
  // line's remedy is an install run, and install trims the legacy entry in the
  // same write as the working one (unless --keep-legacy) -- off a TTY too, where
  // the collision refusal names --repair and that run trims. The old wording
  // sent the user to remove by hand an entry that run had already removed, the
  // claim the lone-legacy line below dropped for the same reason.
  //
  // The bare-oam line carries the SAME trailer, with no by-hand clause of its
  // own. It used to read as if OAM_BIN were a second remedy that leaves the
  // legacy entry behind, but setting OAM_BIN cannot bring the working entry
  // back, so that state does not exist. OAM_BIN is read only inside yaw-mcp's
  // OWN process (probeOamUncached, oam-spawn.ts): it changes which binary
  // INSTALL resolves and writes, never what the client spawns -- the client
  // runs the stored bare `oam` against its own PATH. This line is computed from
  // that stored token alone (launchOamNotAbsolute, below; renderClientStatus is
  // not even handed an env), so doctor's output does not move when the var is
  // set. Install's own lines pair it with a re-run for the same reason
  // (install-cmd.ts, the two "Set OAM_BIN to oam's full path and re-run install"
  // runtime lines), so this one names it as a precondition of the rerun rather
  // than as an alternative to it.
  // A legacy entry install cannot remove (legacyUnspliceable) gets its
  // by-hand step instead of the promise: that rerun refuses the file.
  const legacy = !c.hasLegacyEntry
    ? ""
    : c.legacyUnspliceable !== null
      ? `; legacy "${c.legacyEntryName}" entry also present, but it is ${c.legacyUnspliceable.reason} -- install will not remove it, so ${c.legacyUnspliceable.fix} first`
      : `; legacy "${c.legacyEntryName}" entry also present -- install removes it as it writes the working entry`;
  // The entry is real but lives under the OTHER drive-letter spelling of this
  // directory's projects[] key. Appended to every branch that reports an
  // entry, because each of them otherwise reads as a statement about the key
  // doctor was asked about -- and a session whose cwd is spelled the canonical
  // way sees nothing at all. Empty for every other client, every POSIX
  // checkout, and every config this version wrote.
  const keyNote = c.entryProjectKey
    ? `; found under projects[${JSON.stringify(c.entryProjectKey)}], the same directory spelled with the other ` +
      `drive-letter case -- only a Claude Code whose cwd is spelled that way reads it, and \`${installCmd}\` ` +
      "writes the canonical key"
    : "";
  // The row's top-level defaults that this file does not hold at the row's
  // value (ClientProbeResult.rootDefaults -- Codex's
  // `mcp_optional_startup_grace_ms`), one trailer per key, appended to every
  // branch below that reports OUR entry -- the way the legacy clause is, and
  // for the reason it was hoisted: every problem is named on the first doctor
  // run, not once the other one is fixed. Entry-less rows get none: their
  // "run install" adds a missing key with the entry, and install warns about a
  // refused value itself when it gets there.
  //
  // A MISSING key is a note, on the legacy entry's precedent: the file loads
  // and yaw-mcp starts, so the OK stays, and the step is in the clause and in
  // DIAGNOSIS (rootDefaultSteps) -- not a warning (see clientCannotLaunch).
  // Its remedy follows the branch's own: on the three lines that already say
  // to rerun install, that run adds the key (as the legacy clause says it
  // removes the legacy entry); on the OK lines it is the install run to make;
  // on the other-OS line it is a line added by hand, since an install run from
  // here would rewrite that entry for THIS OS.
  //
  // A REFUSED value takes the OK away and is a warning (clientCannotLaunch):
  // a release that reads the key starts nothing from this file. The clause
  // says what install's warning says about the value, and that install leaves
  // a value the user set alone -- on the rerun lines that run will not change
  // it. See rootDefaultClause.
  const rootClause = (remedy: RootClauseRemedy): string =>
    c.rootDefaults.map((d) => rootDefaultClause(d, { client, installCmd, remedy, syntax: c.syntax })).join("");
  if (c.launchCommandMissing) {
    return `has "${ENTRY_NAME}" entry, but its launch command does not exist: ${c.launchCommandMissing} -- the client cannot start yaw-mcp; rerun \`${installCmd}\`${legacy}${rootClause("rerun")}${keyNote}`;
  }
  // The entry is there and holds nothing to start (`"mcp": {}`, `"mcp":
  // null`): ranked with the missing command above, since both mean the client
  // starts nothing. It used to fall through to `OK -- has "mcp" entry`.
  if (c.launchNoCommand) {
    return `has "${ENTRY_NAME}" entry, but it has no launch command -- the client cannot start yaw-mcp; rerun \`${installCmd}\`${legacy}${rootClause("rerun")}${keyNote}`;
  }
  // Both oam-specific states below are "the entry looks fine and will not
  // start", so they rank with launchCommandMissing rather than with the OK
  // branches -- reporting "OK (runs on oam)" for either is the wrong answer.
  if (c.launchOamEntryMissing) {
    return `has "${ENTRY_NAME}" entry running on oam, but its entry file does not exist (or is not a file): ${c.launchOamEntryMissing} -- oam cannot fetch it on demand the way npx would; rerun \`${installCmd}\`${legacy}${rootClause("rerun")}${keyNote}`;
  }
  if (c.launchOamNotAbsolute) {
    return `has "${ENTRY_NAME}" entry with a bare "${c.launchOamNotAbsolute}" command -- it resolves against the client's PATH, which a GUI-launched client does not inherit from your shell; rerun \`${installCmd}\` to write an absolute path (set OAM_BIN to oam's full path first if install cannot find it)${legacy}${rootClause("rerun")}${keyNote}`;
  }
  // Below the cannot-launch branches and above the OK ones: doctor knows
  // neither. The path is absolute on the OS the entry was written for, and
  // that OS is not this one, so the exists / bare-oam checks were not run
  // (see isForeignAbsoluteLaunch). Reporting OK would claim a check that did
  // not happen; reporting broken would flag a Windows profile as seen from
  // WSL for being a Windows profile.
  if (c.launchForeignPath) {
    return `has "${ENTRY_NAME}" entry${c.launchRuntime === "oam" ? " (runs on oam)" : ""} whose launch path is for another OS: ${c.launchForeignPath} -- not verified from here${c.hasLegacyEntry ? `; legacy "${c.legacyEntryName}" entry also present -- remove it to avoid running yaw-mcp twice` : ""}${rootClause("by-hand")}${keyNote}`;
  }
  // "OK" only when no top-level value in the file is one the client refuses
  // (see rootClause above): the entry itself is fine either way, and the
  // clause says what is not.
  const ok = c.rootDefaults.some((d) => d.state === "refused") ? "" : "OK -- ";
  if (c.hasMcpEntry && c.hasLegacyEntry) {
    return `${ok}has "${ENTRY_NAME}" entry${c.launchRuntime === "oam" ? " (runs on oam)" : ""}; legacy "${c.legacyEntryName}" entry also present -- remove it to avoid running yaw-mcp twice${rootClause("run")}${keyNote}`;
  }
  if (c.hasMcpEntry) {
    return `${ok}has "${ENTRY_NAME}" entry${c.launchRuntime === "oam" ? " (runs on oam)" : ""}${rootClause("run")}${keyNote}`;
  }
  if (c.hasLegacyEntry && c.legacyUnspliceable !== null) {
    // The migration install would make refuses this file: its trim of the
    // legacy entry is an edit the splice will not make. Said here, before the
    // run, with the adapter's own step.
    return `legacy "${c.legacyEntryName}" entry present, but it is ${c.legacyUnspliceable.reason} -- install will not remove it, so the migration is refused; ${c.legacyUnspliceable.fix}, then run \`${installCmd}\`${keyNote}`;
  }
  if (c.hasLegacyEntry) {
    // No "then remove it by hand": install trims the legacy entry in the same
    // write that adds the new one (unless --keep-legacy), so after following
    // this line there is nothing left to remove.
    return `legacy "${c.legacyEntryName}" entry present -- run \`${installCmd}\` to migrate; install removes the legacy entry as it writes the new one${keyNote}`;
  }
  if (c.exists) return `present, no "${ENTRY_NAME}" entry -- run \`${installCmd}\``;
  return `not configured -- run \`${installCmd}\``;
}

/** What a CLIENTS line beside our entry names as the step for a MISSING
 *  top-level default, after its own remedy: "rerun" where the line already
 *  says to rerun install (that run adds the key), "run" where it names no run
 *  (the OK lines), "by-hand" where an install run from here is the wrong step
 *  (an entry written for another OS). */
type RootClauseRemedy = "rerun" | "run" | "by-hand";

/** One CLIENTS-line trailer, `; ...`, for one of the row's top-level defaults
 *  beside our entry -- or "" for a state the line says nothing about: "other"
 *  (a value the client takes is the user's; install's own note is where it is
 *  discussed) and "refused-every-release" (renderClientStatus returns its own
 *  line for that file before any entry line). See renderClientStatus's
 *  `rootClause` for which branch passes which remedy. The key is named in the
 *  clause, never assumed: the clause is data-driven like the plan it
 *  renders. */
function rootDefaultClause(
  d: RootDefaultProbe,
  line: { client: string; installCmd: string; remedy: RootClauseRemedy; syntax: SyntaxName },
): string {
  switch (d.state) {
    case "missing": {
      // Spelled as install spells the line it adds (spellRootDefault in
      // install-cmd.ts): the value JSON-spelled, which for the scalars a
      // default can hold is what TOML writes too.
      const setting = `${d.key} = ${JSON.stringify(d.recommended)}`;
      const step =
        line.remedy === "rerun"
          ? `install adds ${setting} as it writes the working entry`
          : line.remedy === "run"
            ? `run \`${line.installCmd}\` to add ${setting}`
            : `set ${setting} by hand, on one line ${rootLinePlacement(line.syntax)}`;
      return `; the file does not set ${d.key} -- ${step}`;
    }
    case "refused":
      // install's warning, clause for clause: the value, what it is, what the
      // client needs, that a release that reads the key will not load the
      // file with it -- then that install leaves the value alone, and the
      // by-hand step.
      return (
        `; the file sets ${d.key} to ${d.value}, ${d.kind === null ? "" : `${d.kind} `}where ${line.client} ` +
        `needs ${d.needs} -- a ${line.client} release that reads the key will not load the file with that value, ` +
        `and install leaves a value you set alone; ${d.fix}`
      );
    case "other":
    case "refused-every-release":
      return "";
  }
}

interface ProbeOptions {
  home: string;
  os: InstallOS;
  cwd: string;
  /** Windows %APPDATA% override, threaded to resolveInstallSites so the
   *  claude-desktop path stays inside a test's synthetic home. Derived from
   *  home at the call sites whenever home itself is overridden -- without
   *  it, a home override was NOT hermetic for the one client that lives
   *  under %APPDATA% on Windows. */
  appData?: string;
  /** Claude Code's `CLAUDE_CONFIG_DIR`. When set, claude-code probes hit
   *  `<DIR>/.claude.json` instead of `<HOME>/.claude.json` so doctor and
   *  `yaw-mcp install --list` see the same file Claude Code reads. */
  claudeConfigDir?: string;
  /** Every client env var, as `readClientEnv` reported it. A MODULAR row reads
   *  its own variables from it (Zed's $XDG_CONFIG_HOME, Cline's three knobs,
   *  Continue's global dir); of the six inline rows, VS Code's Linux user path
   *  reads $XDG_CONFIG_HOME from it and the rest take their one variable from
   *  `claudeConfigDir` above. Without it, doctor and `--list` resolve a redirected client's path
   *  from the DEFAULT location while install writes the redirected one -- the
   *  same read-write split `claudeConfigDir` was added for. */
  clientEnv?: ClientEnvValues;
  /** Path semantics for the launch checks: which `isAbsolute` an entry's
   *  command is judged by, and whether a drive-letter path is foreign (see
   *  isForeignAbsoluteLaunch). Defaults to process.platform -- what the
   *  machine running the probe actually resolves paths with -- and is a seam
   *  so the WSL-reads-a-Windows-profile branches run from a Windows box and
   *  the native-drive-letter branch from POSIX, instead of each being tested
   *  only where it happens to be native. Distinct from `os`, which picks the
   *  client LAYOUT to inspect, not the path semantics of the inspector. */
  platform?: NodeJS.Platform;
  /** Test seam: replaces the config-file read. Synchronous on purpose, so
   *  the one hook serves probeClients (sync) and probeClientsAsync alike.
   *  It is the only way to produce a transient EBUSY / EAGAIN read
   *  deterministically -- a directory at the path gives EISDIR, a chmod
   *  gives EACCES, but nothing a test can arrange holds a handle at just the
   *  right moment. Production never sets it. It returns TEXT, where the
   *  default read returns bytes, so no UTF-8 check applies to what it returns
   *  (see classifyProbeRead). */
  readClientConfig?: (path: string) => string;
  /** Probe EVERY copy of a (client, scope)'s config that this machine has
   *  (`selectSites` over `resolveInstallSites`), one result per copy, instead
   *  of the first site alone. Only Cline has more than one: a shared file
   *  plus one copy per editor its extension has run in. install and uninstall
   *  act on all of them, so the two REPORTS -- doctor and `install --list` --
   *  set this; a copy holding a stale or missing entry was invisible to both.
   *  Left off by the callers that only ask "which client" (`try`'s
   *  auto-detect, add's wiring nudge), whose answer must not move. */
  allSites?: boolean;
}

/** One (client, scope) probe slot: the result skeleton plus, when a config
 *  file is actually on disk, the read the caller still has to perform.
 *  `read` is null for unavailable clients and for missing files — those
 *  results are already final. */
interface ProbeSlot {
  result: ClientProbeResult;
  /** `site` is the SITE install itself resolves (`resolveInstallSites`), so
   *  its `format` is the declared one, never a guess about the bytes:
   *  `effectiveConfigFormat` narrowed by the scope's `strictJson`, exactly as
   *  the write path narrows it. The format is what picks the classifier (see
   *  classifyProbe) -- doctor's JSON walk for a JSON-family file, the
   *  registered adapter for anything else -- and, for JSON, what lets the walk
   *  ask "would this client load the file" (readStrictJson) instead of only
   *  "can we read it". Threading it from HERE is what keeps the probe and the
   *  write facade agreeing about one file, rather than doctor calling a config
   *  install reads fine malformed. `transform` is the row's entry transform,
   *  which the adapter path hands the core like install does, and
   *  `rootDefaults` the row's top-level defaults (`config.rootDefaults`),
   *  which the adapter path plans as install does (see probeRootDefaults). */
  read: {
    path: string;
    site: ConfigSite;
    transform: EntryTransform | undefined;
    rootDefaults: readonly ConfigRootDefault[] | undefined;
  } | null;
}

/** The content-derived part of a ClientProbeResult -- everything a slot does
 *  not already know before its file is read. The empty skeleton and both
 *  classifiers (classifyProbeContent, classifyProbeViaAdapter) are typed
 *  against it, so a field added to ClientProbeResult that none of them sets
 *  is a compile error rather than an `undefined` in the --json blob.
 *  `syntax` is omitted because the slot knows it before any read. */
type ProbeClassification = Omit<
  ClientProbeResult,
  "clientId" | "scope" | "path" | "containerPath" | "exists" | "unavailable" | "unavailableReason" | "syntax"
>;

// The "nothing found" probe skeleton, in ONE place. classifyProbeContent
// returns this shape from four separate exits (empty file, non-object JSON,
// missing container, parse throw) and enumerateProbeSlots spreads it into
// both of its result literals; spelled out at each one, a newly-added
// ClientProbeResult field only had to be forgotten at a single site to read
// as `undefined` there while every other exit reported it properly.
const EMPTY_PROBE: Readonly<ProbeClassification> = {
  hasMcpEntry: false,
  containerEntries: 0,
  hasLegacyEntry: false,
  legacyEntryName: null,
  legacyUnspliceable: null,
  malformed: false,
  malformedDetail: null,
  unloadable: null,
  unreadable: null,
  unreadableCode: null,
  checkFailed: null,
  checkFailedFileLevel: false,
  containerBlocked: null,
  launchCommandMissing: null,
  launchRuntime: null,
  launchOamNotAbsolute: null,
  launchOamEntryMissing: null,
  launchOamEntry: null,
  launchForeignPath: null,
  launchNoCommand: false,
  entryProjectKey: null,
  entryUnspliceable: null,
  containerUnspliceable: null,
  rootDefaults: [],
};

const MALFORMED: Readonly<ProbeClassification> = { ...EMPTY_PROBE, malformed: true };

/** A core `malformed` read as a probe: MALFORMED, plus the read's detail when
 *  the reason is `"encoding"` (see ClientProbeResult.malformedDetail). One
 *  mapping for both places such a read reaches the probe: the byte decode in
 *  classifyProbeRead and the adapter's own read in classifyAdapterView. */
function malformedProbe(read: Extract<ConfigRead, { kind: "malformed" }>): ProbeClassification {
  return { ...MALFORMED, malformedDetail: read.reason === "encoding" ? read.detail : null };
}

/** What a slot reports when its config file's BYTES could not be read.
 *  Distinct from MALFORMED on purpose: both probes used to wrap the read AND
 *  the classification in one catch that assigned MALFORMED, but
 *  classifyProbeContent has its own catch for parse failures (and the adapter
 *  path answers `malformed` without throwing), so that outer
 *  catch only ever saw READ errors -- and reported a directory at
 *  ~/.claude.json, or a transient win32 EBUSY, as "JSON is malformed". */
function unreadableProbe(err: unknown): ProbeClassification {
  // The errno rides along as its own field: the exit-code gate keys the
  // transient / real split on it (isTransientRead), and node's message
  // wording is not a stable thing to grep.
  const code = (err as { code?: unknown } | null)?.code;
  return {
    ...EMPTY_PROBE,
    unreadable: err instanceof Error ? err.message : String(err),
    unreadableCode: typeof code === "string" ? code : null,
  };
}

/** Enumerate every (client, scope) combo for the current OS and resolve its
 *  config path. Shared by the sync and async probe variants so the client
 *  walk, the path resolution and the result shape live in exactly one place —
 *  the two used to be ~55-line copy-paste twins that could silently drift. */
function* enumerateProbeSlots(opts: ProbeOptions): Generator<ProbeSlot> {
  for (const target of INSTALL_TARGETS) {
    if (!target.availableOn.includes(opts.os)) {
      const why = target.notConfigurableOn?.[opts.os];
      yield {
        result: {
          clientId: target.clientId,
          scope: target.scopes[0].scope,
          path: "(n/a)",
          exists: false,
          unavailable: true,
          containerPath: [],
          ...EMPTY_PROBE,
          syntax: syntaxNameFor(effectiveConfigFormat(target.config, target.scopes[0])),
          ...(why !== undefined ? { unavailableReason: why } : {}),
        },
        read: null,
      };
      continue;
    }
    // Probe each scope the client supports. For user scope we always
    // know the path; for project/local we use cwd (typical: the user
    // ran doctor inside the repo they care about).
    for (const scope of target.scopes) {
      // The sites install resolves for this (client, scope), not a ConfigSite
      // built by hand: a site's format is the one install reads and writes
      // with, so doctor cannot classify a file in a syntax install does not.
      // `sites[0].resolved` is byte-for-byte what resolveInstallPath answers
      // for every row (Cline's resolvePath is clineSites(base)[0].resolved).
      //
      // By default only that FIRST site is probed. With `allSites`, every
      // site this machine has is (selectSites: the unconditional ones plus
      // each conditional one whose detectDir exists) -- the set install and
      // uninstall act on. The first site is unconditional for every row
      // today; the fallback keeps one row per slot even if a row ever
      // declares only conditional sites and none is present.
      let sites: ConfigSite[];
      try {
        const declared = resolveInstallSites({
          clientId: target.clientId,
          scope: scope.scope,
          os: opts.os,
          home: opts.home,
          appData: opts.appData,
          projectDir: scope.requiresProjectDir ? opts.cwd : undefined,
          claudeConfigDir: opts.claudeConfigDir,
          clientEnv: opts.clientEnv,
        });
        const selected = opts.allSites === true ? selectSites(declared) : [];
        sites = selected.length > 0 ? selected : [declared[0]];
      } catch {
        // resolveInstallSites throws when project is required but missing —
        // shouldn't happen here since we always pass cwd, but defensive.
        continue;
      }
      for (const site of sites) {
        // existsSync, not the core's read: the core reads a whitespace-only
        // file as absent, and this row must still say the file exists.
        const exists = existsSync(site.resolved.absolute);
        yield {
          result: {
            clientId: target.clientId,
            scope: scope.scope,
            path: site.resolved.absolute,
            exists,
            unavailable: false,
            ...EMPTY_PROBE,
            // The site's own format, resolved the one way the write path
            // resolves it -- a row added to INSTALL_TARGETS is picked up here
            // without touching this file.
            syntax: syntaxNameFor(site.format),
            containerPath: addressOf(site).containerPath,
            // Named only when the slot has several copies on this machine, so
            // a single-copy slot's result is exactly what it always was.
            ...(sites.length > 1 ? { site: site.label } : {}),
          },
          read: exists
            ? { path: site.resolved.absolute, site, transform: target.entry, rootDefaults: target.config.rootDefaults }
            : null,
        };
      }
    }
  }
}

function probeClients(opts: ProbeOptions): ClientProbeResult[] {
  const out: ClientProbeResult[] = [];
  // The default reads BYTES, which classifyProbeRead decodes (see there).
  const readConfig: (path: string) => string | Uint8Array = opts.readClientConfig ?? ((p) => readFileSync(p));
  const platform = opts.platform ?? process.platform;
  for (const { result, read } of enumerateProbeSlots(opts)) {
    if (read) {
      // The READ is caught on its own, and the classification is not caught
      // here at all -- it catches its own parse failures. See unreadableProbe
      // for why the two must not share a catch.
      let loaded: string | Uint8Array | null = null;
      try {
        loaded = readConfig(read.path);
      } catch (err) {
        Object.assign(result, unreadableProbe(err));
      }
      if (loaded !== null) Object.assign(result, classifyProbeRead(loaded, read, existsSync, platform));
    }
    out.push(result);
  }
  return out;
}

/** Walk a JSON-key path to the mcpServers/servers container.
 *  Returns the object at the path, or null if any segment is missing/non-object. */
function walkContainer(root: Record<string, unknown>, path: string[]): Record<string, unknown> | null {
  let cur: unknown = root;
  for (const key of path) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return null;
  return cur as Record<string, unknown>;
}

// The wrapper unwrap that used to live here (oamArgvTokens) is oam-spawn.ts's
// unwrapOamLaunch now: one tokenizer for isOamLaunch -- which sets
// `launchRuntime === "oam"` -- and for the entry scan below, so a wrapper
// shape one accepts cannot be one the other reads the wrapper's own switches
// from as an oam path. oamLaunchParts asks for the "refuse" quote rule: a
// quote anywhere in a shell payload means whitespace tokenising can cut a
// path in half, half a path fails the exists() check -- doctor would report a
// healthy entry as missing -- and the heal pass REWRITES an entry that reads
// as broken. Refusing to guess is what keeps a working `pwsh -Command` entry
// from being repaired out from under someone.

/** True when a launch command is an absolute path for ANOTHER operating
 *  system -- today, a drive-letter path (`C:\...\oam.exe`) seen by a doctor
 *  running on POSIX, which is what WSL reading a Windows profile looks like.
 *
 *  node:path answers for the RUNNING platform, so posix `isAbsolute` calls
 *  that path relative: the missing-command check skips it (fine) but the
 *  bare-oam check then flags it as "resolves against the client's PATH" --
 *  advice about PATH lookup for a path that is fully absolute on the OS the
 *  entry was written for. Neither check can be applied from here, so the
 *  entry is reported as unverifiable (ClientProbeResult.launchForeignPath)
 *  rather than as broken. On win32 a drive-letter path is native and takes
 *  the ordinary checks; a POSIX path seen from win32 is not detected here
 *  (win32 isAbsolute accepts it and existsSync answers for the local disk).
 *
 *  `platform` is the probe's path-semantics seam (ProbeOptions.platform),
 *  process.platform in production because that is what the machine doing the
 *  inspecting resolves paths with -- never the `os` option, which picks the
 *  client layout to inspect, not the path semantics of the inspector. */
export function isForeignAbsoluteLaunch(command: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== "win32" && /^[A-Za-z]:[\\/]/.test(command);
}

/**
 * The entry file an `oam run` launch entry points at, or null when there is
 * nothing to check.
 *
 * Anchored on the `run` SUBCOMMAND rather than on "first non-flag arg in argv":
 * the raw argv can start with a wrapper's switches (`cmd /d /s /c ...`), and
 * picking args[1] off that shape yields `/s` -- which `isAbsolute` accepts on
 * both platforms and `existsSync` then rejects, reporting a working install as
 * broken. Anything that is not `<oam> [flags] run [flags] <entry>` returns null
 * and is simply not checked.
 *
 * A flag taking a SEPARATE value (`run --check warn entry.ts`, `run
 * --max-old-space-size 4096 entry.js`, both accepted by oam 0.19.5) has its
 * value skipped, per OAM_SPACED_VALUE_OPTIONS; without that the value read
 * as the entry. install writes `run --no-check <entry>`, and the spawn
 * rewrite emits node flags in the `--flag=value` form only, so neither
 * produces a spaced value -- this is for a hand-written entry. An option oam
 * adds later that takes a spaced value would still pick its value, and the
 * fallout is bounded to a spurious report only if that value also looks like
 * an absolute path that does not exist.
 */
export function oamRunEntryPath(command: string, args: readonly string[]): string | null {
  return oamLaunchParts(command, args)?.entry ?? null;
}

/**
 * The two paths an oam launch actually depends on, read through any wrapper:
 * `oam` is the unwrapped oam binary token, `entry` the `run` entry file (null
 * when there is none to check). Null when the launch is not an oam launch.
 *
 * The one place both doctor (launchChecks) and the healer (heal-entries.ts)
 * get these from, because the bug class they share is checking only the raw
 * `command`: under `cmd /d /s /c C:\...\oam.exe run ...` the command word is
 * `cmd`, and every existence or foreign-path test on it alone says nothing
 * about the binary or the entry that will really be launched.
 */
export function oamLaunchParts(command: string, args: readonly string[]): { oam: string; entry: string | null } | null {
  const unwrapped = unwrapOamLaunch(command, args, "refuse");
  return unwrapped === null ? null : { oam: unwrapped.oam, entry: oamRunEntryFromTokens(unwrapped.rest) };
}

/** Can `oam run` actually start this entry path? Only a regular file can be,
 *  so a directory sitting at the path is as broken as a missing one. statSync
 *  follows symlinks: a link to a real file is fine. Throws (ENOENT, EACCES, a
 *  dangling symlink) count as not launchable.
 *
 *  The ONE test for "is this oam entry file broken", shared by doctor's launch
 *  checks (launchChecks) and the heal sweep's gate 2 (heal-entries.ts), so
 *  doctor cannot report OK for an entry heal rewrites. The two still differ
 *  on purpose in what they ask it ABOUT: heal declines to judge a POSIX-style
 *  path on win32 at all (its isForeignEntry, because it writes), while doctor
 *  checks that path against the local disk and reports what it finds (see
 *  isForeignAbsoluteLaunch). */
export function isLaunchableEntryFile(entryPath: string): boolean {
  try {
    return statSync(entryPath).isFile();
  } catch {
    return false;
  }
}

/** The `run` half of oamRunEntryPath, over an already-unwrapped oam argv --
 *  so launchChecks, which needs the unwrap's oam token as well, does
 *  not unwrap the same entry twice. */
function oamRunEntryFromTokens(tokens: readonly string[]): string | null {
  // Leading flags belong to oam itself (or are node-style flags given before
  // the subcommand); the first bare token is the subcommand.
  const sub = firstPositional(tokens, 0);
  if (sub < 0 || tokens[sub] !== "run") return null;
  const entry = firstPositional(tokens, sub + 1);
  return entry < 0 ? null : tokens[entry];
}

/** Index of the first token at or after `from` that is neither a flag nor
 *  the spaced value of one (OAM_SPACED_VALUE_OPTIONS -- consumed only when it
 *  does not itself start with "-", as oam does), or -1. */
function firstPositional(tokens: readonly string[], from: number): number {
  for (let i = from; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("-")) return i;
    if (OAM_SPACED_VALUE_OPTIONS.has(t) && i + 1 < tokens.length && !tokens[i + 1].startsWith("-")) i++;
  }
  return -1;
}

/** Formats doctor's own JSON walk (classifyProbeContent) classifies. An
 *  ALLOW-list: any other format -- today toml, tomorrow whatever registers an
 *  adapter -- goes to its adapter, so a new syntax can never fall into
 *  parseJsonc again and be reported as malformed JSON. */
const JSON_PROBE_FORMATS: ReadonlySet<ConfigFormat> = new Set<ConfigFormat>(["json", "jsonc"]);

/** Classify one slot's file as it was read. Shared by both the sync and async
 *  probe variants.
 *
 *  BYTES -- what both probes read by default -- are decoded the one way
 *  install's read decodes them (decodeClientConfigBytes, which
 *  readClientConfigFile calls), so doctor and install agree about a file that
 *  is not text in the encoding its syntax requires: a config.toml holding
 *  bytes that are not UTF-8 is malformed here, with the read's detail (see
 *  malformedProbe), where install refuses it. It is never classified from the
 *  U+FFFD the decode puts in place of the bad bytes: that text can parse, and
 *  when it did, a file without our entry was sent to an install run that
 *  exits 1 on it. Every other file decodes to exactly the text
 *  `readFileSync(path, "utf8")` returned, a leading BOM kept, so its
 *  classification is unchanged.
 *
 *  A STRING is the read seam's (ProbeOptions.readClientConfig), text that is
 *  already decoded, and is classified as given, as readClientConfigFile's own
 *  seam treats one. */
function classifyProbeRead(
  loaded: string | Uint8Array,
  read: NonNullable<ProbeSlot["read"]>,
  exists: (p: string) => boolean,
  platform: NodeJS.Platform,
): ProbeClassification {
  if (typeof loaded === "string") return classifyProbe(loaded, read, exists, platform);
  const decoded = decodeClientConfigBytes(loaded, read.site.format);
  return decoded.malformed === null
    ? classifyProbe(decoded.text, read, exists, platform)
    : malformedProbe(decoded.malformed);
}

/** Classify one slot's text with the classifier its SITE's format calls for.
 *  Reached only through classifyProbeRead. */
function classifyProbe(
  raw: string,
  read: NonNullable<ProbeSlot["read"]>,
  exists: (p: string) => boolean,
  platform: NodeJS.Platform,
): ProbeClassification {
  return JSON_PROBE_FORMATS.has(read.site.format)
    ? classifyProbeContent(raw, read.site, read.site.format === "json", read.transform, exists, platform)
    : classifyProbeViaAdapter(raw, read.site, read.transform, read.rootDefaults, exists, platform);
}

/** Classify a NON-JSON client config through the same core read install uses
 *  (classifyClientConfig), so doctor and install cannot disagree about one
 *  file's syntax. Reached only through classifyProbe.
 *
 *  The row's top-level defaults are planned here too, off the SAME view as
 *  the entry, exactly as install plans them off the view it writes through
 *  (probeRootDefaults) -- so `--scope project` and CODEX_HOME reach the file
 *  the entry is read from, and a key doctor calls missing is one install
 *  would add. Only this path plans them: a JSON-family row cannot declare
 *  any (see ClientProbeResult.rootDefaults).
 *
 *  No drive-case fold: that belongs to Claude Code's projects[] map, which is
 *  JSON. The adapter never throws on bad bytes -- it answers `malformed` -- and
 *  a MissingConfigAdapterError propagates ON PURPOSE: a build without the
 *  adapter is a defect, and must not be reported as a malformed user file.
 *  So does the error planRootDefaults throws for a row that declares
 *  top-level defaults on an adapter that cannot read a top-level key, for the
 *  same reason (install throws it over the same row). The only catch is
 *  around the launch checks, so an unexpected throw there degrades one row to
 *  `checkFailed` instead of crashing doctor, the panel's `doctor --json` or
 *  `install --list` -- and is never reported as malformed or unreadable. */
function classifyProbeViaAdapter(
  raw: string,
  site: ConfigSite,
  transform: EntryTransform | undefined,
  rootDefaults: readonly ConfigRootDefault[] | undefined,
  exists: (p: string) => boolean,
  platform: NodeJS.Platform,
): ProbeClassification {
  const view = classifyClientConfig(raw, site, { transform });
  return {
    ...classifyAdapterView(view, transform, exists, platform),
    rootDefaults: probeRootDefaults(view, rootDefaults),
  };
}

/** Everything classifyProbeViaAdapter reports but the top-level defaults:
 *  what the adapter's read says about the file, its container and our
 *  entry, and the launch checks on that entry. */
function classifyAdapterView(
  view: ClientConfigView,
  transform: EntryTransform | undefined,
  exists: (p: string) => boolean,
  platform: NodeJS.Platform,
): ProbeClassification {
  const read = view.read;
  const violation = view.unloadable();
  const unloadable = violation ? unloadableConfigProblem(violation) : null;
  switch (read.kind) {
    case "absent":
      return { ...EMPTY_PROBE };
    case "unreadable":
      // Unreachable with the bytes already in hand; mapped defensively.
      return { ...EMPTY_PROBE, unreadable: read.message, unreadableCode: read.code };
    case "malformed":
      return malformedProbe(read);
    case "blocked":
      // The adapter decides reparability; a TOML container is never reparable.
      return read.reparable
        ? { ...EMPTY_PROBE, unloadable }
        : { ...EMPTY_PROBE, unloadable, containerBlocked: `"${read.path.join(".")}" is ${read.shape}` };
    case "unspliceable":
      // Present, but in a spelling install will not edit. The read carries no
      // entries, so there is nothing to run the launch checks on. The fix is
      // the adapter's own where it gives one; the generic clause is only for
      // an adapter written before `fix` existed.
      return {
        ...EMPTY_PROBE,
        hasMcpEntry: read.key === ENTRY_NAME,
        entryUnspliceable: {
          reason: read.reason,
          fix: read.fix ?? "rewrite it by hand as a table of its own (or delete it)",
        },
      };
    case "ok": {
      if (!read.containerPresent) return { ...EMPTY_PROBE, unloadable };
      const entry = view.entry();
      const legacy = view.legacyKey();
      const stuckLegacy = legacy === null ? undefined : read.unspliceableEntries?.find((e) => e.key === legacy);
      const base: ProbeClassification = {
        ...EMPTY_PROBE,
        hasMcpEntry: entry !== undefined,
        containerEntries: view.count(),
        hasLegacyEntry: legacy !== null,
        legacyEntryName: legacy,
        legacyUnspliceable:
          stuckLegacy === undefined
            ? null
            : {
                reason: stuckLegacy.reason,
                fix: stuckLegacy.fix ?? "rewrite it by hand as a table of its own (or delete it)",
              },
        unloadable,
        // Only meaningful with no entry: the adapter reports an entry INSIDE
        // such a container as unspliceable, so this and hasMcpEntry are never
        // both set.
        containerUnspliceable: read.containerUnspliceable ?? null,
      };
      if (entry === undefined) return base;
      try {
        // The stored value through the row's normalize hook, not
        // EntryView.launch: the launch checks read `command`/`args` (and tell
        // a command-less entry from a remote one) off the normalised entry,
        // exactly as the JSON walk does.
        return { ...base, ...launchChecks(normalizeEntry(entry.value, transform), exists, platform) };
      } catch (e) {
        return { ...base, checkFailed: `launch check failed: ${(e as Error).message}` };
      }
    }
    default: {
      const _exhaustive: never = read;
      return _exhaustive;
    }
  }
}

/** A row's top-level defaults as install finds them in one file: its plan
 *  (planRootDefaults), turned into the probe's items (RootDefaultProbe), in
 *  the row's order. A default the plan neither sets nor keeps is at the row's
 *  own value and gets no item.
 *
 *  That complement holds only where the plan reads the file: an absent (or
 *  whitespace-only) file sets every default, an `ok` read sets or keeps the
 *  ones it has to, and every other read gets an EMPTY plan -- so on a
 *  malformed, unreadable, blocked or unspliceable file this returns nothing,
 *  which is what ClientProbeResult.rootDefaults promises for those, not a
 *  claim that the keys are fine. An empty or missing `defaults` never touches
 *  the adapter (planRootDefaults' own rule), so a row that declares none runs
 *  as before.
 *
 *  The value is spelled here, once, by the function install spells it with
 *  (client-config.ts spellRootValue),
 *  and the by-hand step is decided here from the value's own shape -- the
 *  same scalar test install's loop makes -- because the item carries the
 *  value only as that spelling. */
function probeRootDefaults(
  view: ClientConfigView,
  defaults: readonly ConfigRootDefault[] | undefined,
): RootDefaultProbe[] {
  if (defaults === undefined || defaults.length === 0) return [];
  const plan = planRootDefaults(view, defaults);
  const syntax = view.adapter.syntax;
  const out: RootDefaultProbe[] = [];
  for (const rootDefault of defaults) {
    const base = { key: rootDefault.key, recommended: rootDefault.value, why: rootDefault.why };
    if (plan.set.includes(rootDefault)) {
      out.push({ ...base, state: "missing", value: null, kind: null, needs: null, everyRelease: null, fix: null });
      continue;
    }
    const kept = plan.kept.find((k) => k.rootDefault === rootDefault);
    if (kept === undefined) continue;
    const { value, float, refused } = kept;
    // A float is spelled as the FILE writes it (`0.0`), never as the number
    // it parses to (`0`), which would name the very value the row recommends.
    const spelled = float ?? spellRootValue(value, syntax);
    if (refused === undefined) {
      out.push({ ...base, state: "other", value: spelled, kind: null, needs: null, everyRelease: null, fix: null });
      continue;
    }
    const recommended = `(${JSON.stringify(rootDefault.value)} is recommended)`;
    const kind = refused.kind ?? null;
    if (refused.everyRelease !== undefined) {
      out.push({
        ...base,
        state: "refused-every-release",
        value: spelled,
        kind,
        needs: refused.needs,
        everyRelease: refused.everyRelease,
        fix: `change that value by hand to ${refused.needs} ${recommended}`,
      });
      continue;
    }
    // spellRootValue's own scalar test, so every value it names by its shape
    // gets the shape step (install's keptRootStep makes the same split).
    const scalar = isRootScalar(value);
    out.push({
      ...base,
      state: "refused",
      value: spelled,
      kind,
      needs: refused.needs,
      everyRelease: null,
      fix: scalar
        ? `edit that value by hand ${recommended}`
        : `delete it by hand and set the key on one line ${rootLinePlacement(syntax)} ${recommended}`,
    });
  }
  return out;
}

/** cmd.exe's default PATHEXT, lowercased: the suffixes Windows tries on an
 *  extensionless launch path. A fixed list rather than process.env.PATHEXT --
 *  the client's environment, not doctor's, is what resolves the launch. */
const WIN_PATHEXT = [".com", ".exe", ".bat", ".cmd"];

/** The keys a client config spells a REMOTE server's endpoint with (`url`
 *  everywhere; Gemini CLI also `httpUrl`, Windsurf `serverUrl`). An "mcp"
 *  entry carrying one as a string is something its client connects to rather
 *  than spawns, so the absence of a `command` on it is not a launch fault
 *  (see ClientProbeResult.launchNoCommand). */
const REMOTE_ENTRY_URL_KEYS = ["url", "httpUrl", "serverUrl"];

/** The launch checks for one entry value: what runtime it launches on and
 *  whether its command (or the oam it wraps, and that oam's entry file) can
 *  start at all. Every launch field is null when `entry` is not an object
 *  with a string `command`, and `launchNoCommand` then says whether that
 *  leaves the client nothing to start. Shared by the JSON walk and the
 *  adapter path, so a TOML entry is checked by the same rules as a JSON one.
 *
 *  `entry` is the stored value AFTER the row's normalize transform (both
 *  callers pass `normalizeEntry(stored, transform)`), which is the view the
 *  heal sweep reads its launch from -- so a Cline entry in its nested
 *  `{ transport: { command, args } }` spelling is checked here, not passed
 *  over as command-less.
 *
 *  `platform` picks the path semantics for every check (see
 *  ProbeOptions.platform): node:path's bare `isAbsolute` is bound to the
 *  running platform, and with it the foreign-path branches could only ever
 *  execute on a POSIX runner and the native-drive-letter one only on win32
 *  -- so on a Windows-only maintainer box the WSL wiring here never ran. */
function launchChecks(
  entry: unknown,
  exists: (p: string) => boolean,
  platform: NodeJS.Platform,
): Pick<
  ProbeClassification,
  | "launchCommandMissing"
  | "launchRuntime"
  | "launchOamNotAbsolute"
  | "launchOamEntryMissing"
  | "launchOamEntry"
  | "launchForeignPath"
  | "launchNoCommand"
> {
  const isAbsolute = platform === "win32" ? win32.isAbsolute : posix.isAbsolute;
  // Whether a launch path resolves to a file. On Windows an extensionless
  // path is completed by the launcher -- cmd.exe walks PATHEXT and libuv's
  // spawn tries .com/.exe -- so `C:\tools\oam` starts C:\tools\oam.exe and
  // must not read as missing. Through the injected seam, never the real fs.
  const launchable = (p: string): boolean =>
    exists(p) || (platform === "win32" && win32.extname(p) === "" && WIN_PATHEXT.some((ext) => exists(p + ext)));
  let launchCommandMissing: string | null = null;
  let launchRuntime: "oam" | "node" | null = null;
  let launchOamNotAbsolute: string | null = null;
  let launchOamEntryMissing: string | null = null;
  let launchOamEntry: string | null = null;
  let launchForeignPath: string | null = null;
  // True until a string `command` (something to spawn) or a string endpoint
  // key (something to connect to) is found on the entry. `{}`, `null`, a
  // scalar and `{ "args": [...] }` all leave it set.
  let launchNoCommand = true;
  if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
    const command = (entry as { command?: unknown }).command;
    if (REMOTE_ENTRY_URL_KEYS.some((k) => typeof (entry as Record<string, unknown>)[k] === "string")) {
      launchNoCommand = false;
    }
    // `command: { path, args }` is the spelling Zed's context_servers took
    // before it accepted the flat one, and an older Zed still starts it. No
    // row's normalize hook folds it flat, so none of the launch checks below
    // can read it -- but it is something to start, not an empty entry.
    if (
      typeof command === "object" &&
      command !== null &&
      !Array.isArray(command) &&
      typeof (command as { path?: unknown }).path === "string"
    ) {
      launchNoCommand = false;
    }
    if (typeof command === "string") {
      launchNoCommand = false;
      const entryArgs = (entry as { args?: unknown }).args;
      // FILTERED to strings, not cast to them. A hand-edited config whose
      // args carry a number or a null parses fine, but every consumer below
      // (isOamLaunch, unwrapOamLaunch) calls string methods on each token --
      // so the old `as string[]` threw a TypeError into the JSON classifier's
      // outer catch and reported a perfectly parseable file as "exists but JSON is
      // malformed", sending the user to fix a syntax error that isn't there.
      const args = Array.isArray(entryArgs) ? entryArgs.filter((a): a is string => typeof a === "string") : [];
      launchRuntime = isOamLaunch(command, args) ? "oam" : "node";
      if (isForeignAbsoluteLaunch(command, platform)) {
        // Written for another OS: none of the checks below can be applied
        // from here, and applying them anyway is what produced a "bare oam"
        // PATH warning for a fully absolute Windows path.
        launchForeignPath = command;
      } else {
        if (isAbsolute(command) && !launchable(command)) launchCommandMissing = command;
        if (launchRuntime === "oam") {
          // Every oam-specific check reads the UNWRAPPED launch, not the raw
          // argv: launchRuntime is "oam" for the `cmd /d /s /c oam run ...`
          // and `sh -c "oam run ..."` shapes too, and on those `command` is
          // the wrapper and the raw argv's first non-flag token is the
          // wrapper's own switch. A null unwrap (a quoted `sh -c` payload,
          // which isOamLaunch still classifies) means nothing is checked --
          // under-reporting is the safe direction.
          const oamArgv = oamLaunchParts(command, args);
          if (oamArgv !== null) {
            // A BARE oam is the one shape the absolute-path check above
            // cannot see, and it is the shape older installs actually
            // wrote. It resolves against the CLIENT's PATH, not the shell's.
            // On macOS and Linux, install.sh puts oam in ~/.oam/bin and only
            // prints an `export PATH=...` line, so a GUI-launched client
            // (Claude Desktop from the Dock) never finds it -- the broker
            // fails to start with no fallback. On Windows, install.ps1 does
            // add its install dir (%LOCALAPPDATA%\oam\bin by default) to the
            // user PATH, but a client started before that change still lacks
            // it, and an oam that install.ps1 did not put on disk gets no
            // such entry. `install` no
            // longer writes this, but nothing rewrites the configs that
            // already carry it, so doctor is the only thing that can
            // surface it. Tested on the unwrapped token: a bare `oam`
            // reached through a wrapper resolves the same way and used to
            // read as "OK (runs on oam)".
            if (isForeignAbsoluteLaunch(oamArgv.oam, platform)) launchForeignPath = oamArgv.oam;
            else if (!isAbsolute(oamArgv.oam)) launchOamNotAbsolute = oamArgv.oam;
            // A wrapped absolute oam binary (`cmd /d /s /c C:\gone\oam.exe
            // run ...`) is the one the raw-`command` exists check above never
            // sees -- there `command` is the wrapper. A bare (unwrapped) oam
            // was already checked as `command`, so this only adds the wrapped
            // case.
            else if (oamArgv.oam !== command && !launchable(oamArgv.oam)) launchCommandMissing = oamArgv.oam;
            // `oam run [--no-check] <entry>`: unlike npx, oam cannot fetch a
            // missing entry on demand, so a stale path here is a hard
            // launch failure rather than a slow start.
            //
            // A FILE, not merely something at that path: the seam's
            // existsSync is true for a directory, which `oam run` cannot
            // start either, and the heal sweep (heal-entries.ts, gate 2)
            // rewrites such an entry -- so doctor used to read "OK (runs on
            // oam)" for an entry heal calls dead. isLaunchableEntryFile is
            // the one test both use; it is asked only once the seam has said
            // something is there.
            const entryPath = oamArgv.entry;
            if (entryPath !== null && isAbsolute(entryPath)) launchOamEntry = entryPath;
            if (
              entryPath !== null &&
              isAbsolute(entryPath) &&
              !(exists(entryPath) && isLaunchableEntryFile(entryPath))
            ) {
              launchOamEntryMissing = entryPath;
            }
          }
        }
      }
    }
  }
  return {
    launchCommandMissing,
    launchRuntime,
    launchOamNotAbsolute,
    launchOamEntryMissing,
    launchOamEntry,
    launchForeignPath,
    launchNoCommand,
  };
}

/** The JSON-family classifier: raw JSON or JSONC content for a probe result.
 *  Reached only through classifyProbe, for a site whose format is in
 *  JSON_PROBE_FORMATS; every other syntax is classified by its adapter
 *  (classifyProbeViaAdapter).
 *
 *  `strict` is the SITE's declared strictness (ProbeSlot.read), and it is
 *  REQUIRED rather than defaulted: every caller has to answer for it, so a
 *  third probe cannot quietly inherit "lenient" and report a file its client
 *  loads nothing from as healthy. When set, the bytes are put through
 *  `readStrictJson` -- the CLIENT's own parser, exported from
 *  client-config-json.ts for exactly this -- BEFORE the lenient parse below.
 *  Writing a second `JSON.parse` here instead is what that export exists to
 *  prevent: a copy of it would be free to disagree with the refusal the write
 *  facade raises over the same file.
 *
 *  `site` is the slot's own site: its container path is the one walked here,
 *  and it is what the JSON adapter is asked with when no container is found
 *  (see the blocked-container branch below).
 *
 *  `transform` is the row's entry transform (ProbeSlot.read). Only its
 *  `normalize` hook is used, and only on our own entry before the launch
 *  checks -- the view the heal sweep reads its launch from, so doctor does
 *  not report OK for a nested-form Cline entry that sweep rewrites.
 *
 *  `platform` picks the path semantics for the launch checks (see
 *  launchChecks and ProbeOptions.platform). */
function classifyProbeContent(
  raw: string,
  site: ConfigSite,
  strict: boolean,
  transform: EntryTransform | undefined,
  exists: (p: string) => boolean,
  platform: NodeJS.Platform,
): ProbeClassification {
  const containerPath = site.resolved.containerPath;
  if (raw.trim().length === 0) {
    return { ...EMPTY_PROBE };
  }
  // Asked BEFORE the lenient parse and reported only alongside a successful
  // one, which is classifyJson's precedence rather than a second rule: a file
  // that fails BOTH parsers is `malformed` (every MALFORMED exit below carries
  // EMPTY_PROBE's null), and one that fails only the client's is readable by
  // us and unloadable by them. The whitespace-only file above never reaches
  // here -- `JSON.parse("")` throws, and an empty config is "not configured",
  // not a file whose client is failing to load it.
  const client = strict ? readStrictJson(raw) : null;
  const unloadable = client !== null && !client.ok ? unloadableConfigProblem(client.violation) : null;
  let parsed: unknown;
  try {
    parsed = parseJsonc(raw);
  } catch {
    // Parse failures only: this try holds nothing but the parse, and the READ
    // happens in the caller, under its own catch (see unreadableProbe).
    return { ...MALFORMED };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ...MALFORMED };
  }
  // Everything past the parse. None of it is expected to throw, but it used to
  // share the parse's catch, so a throw from the walk or the launch checks was
  // reported as "JSON is malformed" over a file that parses (launchChecks'
  // args filter records one that did). A throw here now degrades the row to
  // `checkFailed`, worded as what failed -- the adapter path's rule for its
  // launch checks (classifyAdapterView) -- and never to malformed, nor to
  // `unreadable`, whose line blames the file's permissions.
  try {
    // EVERY projects[] read resolves its path through the one helper -- see
    // claudeCodeContainerPaths. The canonical key comes first and wins when it
    // carries wiring; a drive-letter-case sibling is only reported when the
    // canonical key has nothing, which is exactly the upgrade case (an older
    // version wrote the other spelling). `entryProjectKey` then names the key
    // that was actually read, so no surface claims the entry is somewhere it
    // is not.
    const variantPaths = claudeCodeContainerPaths(parsed, containerPath);
    let container: Record<string, unknown> | null = null;
    let entryProjectKey: string | null = null;
    for (let i = 0; i < variantPaths.length; i++) {
      const found = walkContainer(parsed as Record<string, unknown>, variantPaths[i]);
      if (!found) continue;
      const wired = ENTRY_NAME in found || findLegacyKey(Object.keys(found)) !== null;
      // The first container that exists is the fallback (so an empty canonical
      // container still reads as "present, no entry" rather than "not
      // configured"); the first WIRED one wins outright.
      if (container === null || wired) {
        container = found;
        entryProjectKey = i === 0 ? null : variantPaths[i][1];
      }
      if (wired) break;
    }
    if (!container) {
      // walkContainer answers "is there a container", and null covers two
      // shapes install treats differently: an absent or reparable key (install
      // writes one) and a non-empty array (install refuses). Only the second
      // changes what doctor should advise, so ask install's own question of
      // the reader install asks it of: the JSON adapter's read, whose
      // `blocked` kind carries the key path, the shape's name and whether
      // install repairs it (install-cmd.ts refuses on the same read). No
      // `containerPaths` option is passed, so the adapter answers for the
      // site's CANONICAL path only -- a write goes there and nowhere else, and
      // a drive-case sibling's shape cannot block it.
      const blocked = classifyClientConfig(raw, site).read;
      if (blocked.kind === "blocked" && !blocked.reparable) {
        return {
          ...EMPTY_PROBE,
          // Both, when both are true: a strict file can be unloadable AND
          // hold a container install refuses, and dropping the strictness
          // here would leave the row silent about it the moment the user
          // fixed the container. Which one the ROW leads with is
          // renderClientStatus's business.
          unloadable,
          containerBlocked: `"${blocked.path.join(".")}" is ${blocked.shape}`,
        };
      }
      return { ...EMPTY_PROBE, unloadable };
    }
    const legacyEntryName = findLegacyKey(Object.keys(container));
    const base: ProbeClassification = {
      ...EMPTY_PROBE,
      hasMcpEntry: ENTRY_NAME in container,
      containerEntries: Object.keys(container).length,
      hasLegacyEntry: legacyEntryName !== null,
      legacyEntryName,
      legacyUnspliceable: null,
      malformed: false,
      malformedDetail: null,
      unloadable,
      unreadable: null,
      unreadableCode: null,
      containerBlocked: null,
      // Only when something is actually wired there: a bare sibling container
      // is not news, and naming it would send the user after a key that holds
      // nothing.
      entryProjectKey: ENTRY_NAME in container || legacyEntryName !== null ? entryProjectKey : null,
      // A JSON object key is always spliceable, and so is a JSON container.
      entryUnspliceable: null,
      containerUnspliceable: null,
      // No JSON-family row declares a top-level default: their adapters
      // implement neither readRootKey nor insertRootKey, and a row may declare
      // one only on a format whose adapter does (ConfigShape.rootDefaults).
      rootDefaults: [],
    };
    // No entry, nothing to check: launchChecks would call an absent value
    // command-less.
    if (!(ENTRY_NAME in container)) return base;
    // launchChecks filters args to strings, which was the one throw seen
    // here. Any other is reported exactly as the adapter path reports its own.
    //
    // On the NORMALISED value (the row's transform, as the adapter path and
    // the heal sweep read it), inside the try: the row's normalize hook runs
    // on a hand-edited value here too.
    try {
      return { ...base, ...launchChecks(normalizeEntry(container[ENTRY_NAME], transform), exists, platform) };
    } catch (e) {
      return { ...base, checkFailed: `launch check failed: ${(e as Error).message}` };
    }
  } catch (e) {
    return {
      ...EMPTY_PROBE,
      unloadable,
      checkFailed: `could not classify the parsed file: ${e instanceof Error ? e.message : String(e)}`,
      checkFailedFileLevel: true,
    };
  }
}

// Async variant for code paths that prefer non-blocking I/O. Used by
// install-cmd.ts (runInstallList, for `yaw-mcp install --list`) and
// try-cmd.ts (autoDetectClient, picking a client for a trial) — both
// async contexts where the synchronous probeClients would block. Doctor
// itself uses the sync probeClients (it runs once, interactively).
export async function probeClientsAsync(opts: ProbeOptions): Promise<ClientProbeResult[]> {
  const out: ClientProbeResult[] = [];
  const platform = opts.platform ?? process.platform;
  for (const { result, read } of enumerateProbeSlots(opts)) {
    if (read) {
      // Same read-vs-classify split as probeClients; see unreadableProbe.
      // The (sync) read seam is honoured here too -- it exists to inject a
      // read failure, and only the default is the non-blocking read. That
      // default reads BYTES, decoded as probeClients' are (classifyProbeRead).
      let loaded: string | Uint8Array | null = null;
      try {
        loaded = opts.readClientConfig ? opts.readClientConfig(read.path) : await readFile(read.path);
      } catch (err) {
        Object.assign(result, unreadableProbe(err));
      }
      if (loaded !== null) Object.assign(result, classifyProbeRead(loaded, read, existsSync, platform));
    }
    out.push(result);
  }
  return out;
}

// Doctor's abort budget for the freshness probe, deliberately SHORTER than
// upgrade-cmd's 3000ms default.
//
// The asymmetry is the requirement, not an oversight. `upgrade` exists to answer
// "is there a newer version"; it has nothing at all to print until the registry
// replies, so waiting longer is strictly better there. Doctor's freshness line
// is one of ~20 checks, and every other one is local and instant -- a firewalled
// or black-holed registry that stalls the whole report is a worse outcome than
// an UPGRADE AVAILABLE banner that stays silent for one run. Doctor must not
// hang.
//
// The cost of the shorter budget, stated plainly: on a registry slow enough to
// answer between 2s and 3s, doctor reports nothing while `upgrade` would have
// reported an available upgrade. That is the intended trade, and it is why this
// is a parameter of the shared probe rather than a second implementation --
// upgrade-cmd's `fetchLatestVersion` owns the URL, the response validation and
// the failure-to-null semantics for all three callers, and only the number
// differs here.
const DOCTOR_REGISTRY_TIMEOUT_MS = 2000;

export interface ShadowHit {
  cli: string;
  count: number;
  namespaces: string[];
}

// How many lines from the tail of each history file we examine. 500 is
// long enough to catch a day or two of normal terminal usage without
// loading massive archives into memory. History files grow unbounded
// on many setups — reading the whole thing would be wasteful here.
const SHELL_HISTORY_TAIL_LINES = 500;

// Hard cap on the BYTES read from the end of each history file. This is what
// makes the memory claim above true: readTailLines seeks to `size - this` and
// reads forward, so a 400 MB PSReadLine archive costs one 256 KB buffer rather
// than the whole file (plus a full line array) per doctor run. 256 KB holds
// far more than 500 lines of any realistic history, so the line cap above is
// still the binding limit in practice.
const SHELL_HISTORY_TAIL_BYTES = 256 * 1024;

/** Scan recent bash / zsh / PowerShell history for commands that an
 *  MCP server shadows. Returns a sorted (count desc) list of hits.
 *  Any I/O error on a history file is swallowed — this is purely
 *  diagnostic, never fatal. */
export function scanShellHistoryForShadows(opts: { home: string; env: NodeJS.ProcessEnv }): ShadowHit[] {
  const shadowMap = cliToNamespaces();
  const counts = new Map<string, number>();

  for (const source of shellHistorySources(opts)) {
    const lines = readTailLines(source.path, SHELL_HISTORY_TAIL_LINES);
    for (const raw of lines) {
      const cmd = source.extractCommand(raw);
      if (!cmd) continue;
      const binary = extractLeadingBinary(cmd);
      if (!binary) continue;
      if (!shadowMap.has(binary)) continue;
      counts.set(binary, (counts.get(binary) ?? 0) + 1);
    }
  }

  const hits: ShadowHit[] = [];
  for (const [cli, count] of counts) {
    const namespaces = shadowMap.get(cli) ?? [];
    hits.push({ cli, count, namespaces });
  }
  hits.sort((a, b) => b.count - a.count);
  return hits;
}

interface ShellHistorySource {
  path: string;
  /** Given a raw line, return the command or null to skip. */
  extractCommand: (line: string) => string | null;
}

function shellHistorySources(opts: { home: string; env: NodeJS.ProcessEnv }): ShellHistorySource[] {
  const sources: ShellHistorySource[] = [];
  const plain = (l: string): string | null => l.trim() || null;
  // HISTFILE wins for bash: a user who relocated history (a shared dotfiles
  // setup, `HISTFILE=~/.cache/bash_history`) has an EMPTY ~/.bash_history, so
  // hardcoding the default path silently reported zero shadowed commands for
  // exactly the users who customise their shell the most. opts.env is already
  // threaded in for APPDATA below; this just uses it.
  //
  // A leading `~/` is expanded against doctor's `home`: the shell expands it
  // at assignment, so a LITERAL tilde only reaches us from a `.bashrc` that
  // single-quoted the value -- but that is the common dotfiles spelling, and
  // used as-is it names a path that does not exist, which read as "no
  // history" for exactly the relocated case this lookup exists for.
  //
  // Two limits on what this env read can know. (1) It sees HISTFILE only when
  // the variable was EXPORTED: bash keeps it as a plain shell variable unless
  // the user's rc file exports it, so a relocation set without `export` never
  // reaches this process and the lookup falls back to ~/.bash_history. (2) An
  // exported HISTFILE need not be bash's -- zsh uses the same name -- so the
  // reader is chosen per LINE, not by which source named the file: a line in
  // zsh's extended-history shape (`: 1700000000:0;npm audit`) has its prefix
  // stripped, and every other line is the command as written. Read as plain,
  // that shape's leading binary was `:` and the file counted for nothing.
  const histfileLine = (l: string): string | null => {
    const trimmed = l.trim();
    if (!trimmed) return null;
    const extended = /^: *\d+:\d+;/.exec(trimmed);
    return extended === null ? trimmed : trimmed.slice(extended[0].length) || null;
  };
  const histfile = opts.env.HISTFILE;
  const bashHistory =
    histfile === undefined || histfile === ""
      ? join(opts.home, ".bash_history")
      : histfile.startsWith("~/")
        ? join(opts.home, histfile.slice(2))
        : histfile;
  sources.push({ path: bashHistory, extractCommand: histfileLine });
  sources.push({
    path: join(opts.home, ".zsh_history"),
    // Zsh extended-history lines look like `: 1700000000:0;npm audit`.
    // Strip the metadata prefix so we get just the command.
    extractCommand: (l) => {
      const trimmed = l.trim();
      if (!trimmed) return null;
      if (trimmed.startsWith(":")) {
        const semi = trimmed.indexOf(";");
        return semi === -1 ? null : trimmed.slice(semi + 1);
      }
      return trimmed;
    },
  });
  const appData = opts.env.APPDATA;
  if (appData) {
    sources.push({
      path: join(appData, "Microsoft", "Windows", "PowerShell", "PSReadLine", "ConsoleHost_history.txt"),
      extractCommand: plain,
    });
  }
  // PowerShell 7+ on macOS / Linux. PSReadLine writes the same
  // one-command-per-line file, just under the XDG data dir instead of
  // %APPDATA% -- gating the ONLY pwsh source on APPDATA meant a pwsh-primary
  // mac or Linux user got an empty SHADOWED CLI USAGE section.
  const xdgData = opts.env.XDG_DATA_HOME || join(opts.home, ".local", "share");
  sources.push({
    path: join(xdgData, "powershell", "PSReadLine", "ConsoleHost_history.txt"),
    extractCommand: plain,
  });
  // fish. Its history is a YAML-ish record per command:
  //   - cmd: npm audit
  //     when: 1700000000
  // Only the `- cmd:` lines carry a command; `when:`/`paths:` continuation
  // lines are skipped. Escapes inside the value (fish writes `\n` for an
  // embedded newline) are left alone: extractLeadingBinary only ever looks at
  // the FIRST word, which is never the escaped part.
  sources.push({
    path: join(xdgData, "fish", "fish_history"),
    extractCommand: (l) => {
      const trimmed = l.trim();
      if (!trimmed.startsWith("- cmd:")) return null;
      return trimmed.slice("- cmd:".length).trim() || null;
    },
  });
  // Dedupe by resolved path. The sources overlap the moment a user points
  // HISTFILE at a file another entry already names -- `export
  // HISTFILE=$HOME/.zsh_history` is the canonical case -- and
  // scanShellHistoryForShadows then counted every command in that file TWICE,
  // inflating the SHADOWED CLI USAGE counts and pushing a CLI over the
  // reporting threshold on half the real invocations.
  //
  // LAST entry wins, not the first. The duplicate is always HISTFILE (pushed
  // first, with the `histfileLine` reader) colliding with a format-specific
  // entry below it. That reader knows zsh's extended-history lines but not
  // fish's `- cmd:` records, and under it a fish file would count for nothing
  // instead of double. The later entry is the one that knows the format.
  const lastIndex = new Map<string, number>();
  sources.forEach((s, i) => {
    // Keyed on the case-folded spelling (win32 / darwin), not the byte-exact
    // resolve() output: a HISTFILE that names ~/.zsh_history in a different
    // case is the same file on those platforms and used to be counted twice.
    lastIndex.set(normalizeForCompare(resolve(s.path)), i);
  });
  return sources.filter((s, i) => lastIndex.get(normalizeForCompare(resolve(s.path))) === i);
}

/** Read at most the last `n` lines of a file, reading at most
 *  SHELL_HISTORY_TAIL_BYTES from the END of it rather than the whole file.
 *
 *  The whole-file read this replaces made the "without loading massive
 *  archives into memory" claim above false: it allocated the entire file PLUS
 *  a line array for each history source on every scan (a doctor run, and the
 *  broker's own shadow scan in server.ts), and on
 *  a multi-hundred-MB history readFileSync throws ERR_STRING_TOO_LONG -- which
 *  the catch swallowed, so the SHADOWED CLI section silently disappeared with
 *  no diagnostic. Any I/O error still yields [] (purely diagnostic section).
 */
function readTailLines(path: string, n: number): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const start = size > SHELL_HISTORY_TAIL_BYTES ? size - SHELL_HISTORY_TAIL_BYTES : 0;
    const length = size - start;
    const buf = Buffer.allocUnsafe(length);
    const got = readSync(fd, buf, 0, length, start);
    let text = buf.subarray(0, got).toString("utf8");
    if (start > 0) {
      // The window almost certainly opens mid-line, and its first bytes can be
      // the tail of a multi-byte character. Drop through the first newline so
      // only whole, correctly-decoded lines are parsed.
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    const all = text.split(/\r?\n/);
    // A newline-TERMINATED file (the normal shape for every history file we
    // read) makes split() yield a trailing "" that is not a line. Left in, it
    // consumed one of the n slots, so the documented 500-line window was
    // really 499 -- the oldest real line in the window was dropped for a
    // sentinel. Popping it first makes the constant mean what it says.
    if (all.length > 0 && all[all.length - 1] === "") all.pop();
    return all.length <= n ? all : all.slice(all.length - n);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Nothing useful to do with a close failure on a read-only probe.
      }
    }
  }
}

// Pull the leading binary out of a shell command, stripping any
// leading env-var assignments (`FOO=bar CMD=quux cmd arg`), launcher
// wrappers (`sudo` / `env` / `nohup` / `nice` / ...), path-style
// invocations (`/usr/local/bin/npm` → `npm`) and a Windows executable
// suffix (`npm.cmd` → `npm`), and lowercasing the result (`NPM` → `npm`)
// so it matches the lowercase-keyed tables in cli-shadows.ts. Returns null
// for lines we can't confidently parse (pipes, command substitution,
// assignments only).
function extractLeadingBinary(command: string): string | null {
  let rest = command.trimStart();
  if (!rest) return null;
  // Drop leading control chars like `! ` (bang-prefixed history
  // references from bash shouldn't even land here, but defensive).
  if (rest.startsWith("!")) return null;
  // Strip leading env-var assignments AND wrapper prefixes, repeatedly:
  // real history lines stack them (`sudo time npm audit`, `sudo FOO=1 npm
  // ci`), and peeling exactly one wrapper left `time` as the "binary".
  // Both classes are handled in ONE loop so any interleaving works.
  // `env` / `nohup` / `nice` join the list for the same reason `sudo` is on
  // it: they are launchers, so `nohup npm ci` is an npm invocation and
  // reporting `nohup` (which no server shadows) just loses the hit.
  const prefixes = ["sudo", "time", "command", "exec", "env", "nohup", "nice"];
  for (;;) {
    const firstWord = rest.split(/\s+/)[0] ?? "";
    const isAssignment = /^[A-Z_][A-Z0-9_]*=/i.test(rest);
    if (!isAssignment && !prefixes.includes(firstWord)) break;
    // Advance past the first word by WHITESPACE, not a literal " ": a
    // tab-separated wrapper (`sudo<TAB>npm audit`) made indexOf(" ") skip
    // clean past `npm` to the space inside the args and report `audit` as the
    // binary. `\s` matches the tab the same as the space.
    const ws = /\s/.exec(rest);
    if (ws === null) return null;
    const next = rest.slice(ws.index).trimStart();
    // Defensive: a line of pure separators can't shrink further.
    if (next === rest || next.length === 0) return null;
    rest = next;
  }
  const first = rest.split(/\s+/)[0];
  if (!first) return null;
  // Reject pipes, redirects, subshells, empty assignments.
  if (/[|&;<>()`$]/.test(first)) return null;
  // Match on the binary name: launcherBasename (oam-spawn.ts) drops the path
  // prefix, strips a Windows executable suffix, then lowercases. PowerShell / cmd
  // history records what the user typed, and on Windows that is routinely
  // `npm.cmd audit`, `gh.EXE pr list` or plain `NPM audit` -- none of which
  // matches the shadow map, whose keys are bare lowercase binary names and are
  // compared exactly. Both tables in cli-shadows.ts push that normalization
  // onto the caller, and this is the caller. Lowercasing the whole name (not
  // just the suffix) is safe because ShadowHit.cli is only displayed and
  // looked up, never executed.
  return launcherBasename(first);
}

// Version compare, delegated to oam-spawn's `compareVersions` -- the canonical
// implementation for the package.
//
// This used to be a local triple-only copy, and the duplication was not
// harmless: it read "0.8.3-rc.1" as EQUAL to a 0.8.3 floor, so doctor could
// report that a prerelease met a MIN_OAM_VERSION floor that oam-spawn (which
// implements real prerelease precedence) ranks it BELOW. doctor printing one
// verdict while the spawn path acts on another is the failure this whole
// section exists to prevent, so the two must share one comparator.
//
// `compareVersions` is anchored and does NOT accept a leading "v"; the old copy
// did. That tolerance is preserved here rather than dropped, because these
// inputs include a version read from a package.json that a git-tag-shaped build
// can write as "v1.2.3", and silently returning 0 for it would suppress the
// upgrade banner instead of showing a wrong one. Unparseable still compares
// equal, so a weird version string cannot invent a false "upgrade available".
export function compareSemver(a: string, b: string): number {
  const strip = (s: string) => (s.startsWith("v") ? s.slice(1) : s);
  return compareVersions(strip(a), strip(b));
}
