// `yaw-mcp upgrade` -- installs (or tells the user how to install) the
// newest version of `@yawlabs/mcp`. Detects the invocation mode from
// process.argv[1] so the action matches how yaw-mcp is actually
// reaching this process:
//   - global npm (`npm install -g @yawlabs/mcp`)  -> `npm install -g @yawlabs/mcp@latest`
//   - pnpm / bun global store                      -> `pnpm add -g` / `bun add -g @yawlabs/mcp@latest`
//   - local node_modules                           -> `npm install @yawlabs/mcp@latest` in that tree's root
//   - npx cache                                    -> restart the MCP client; `npx -y @yawlabs/mcp@latest` re-resolves
//                                                     on each spawn (an entry WITHOUT `@latest` keeps its cached copy --
//                                                     see NPX_LATEST_CAVEAT)
//   - bundled inside Yaw Terminal (asar.unpacked)  -> nothing to run; it updates with the app
//   - standalone SEA binary (track retired 0.70.3) -> `npm install -g @yawlabs/mcp@latest`; delete the old executable
//   - unknown / dev checkout                       -> print the command and let the user decide
//
// YAW TERMINAL MACHINES: when Yaw Terminal has recorded its bundled copy
// (bundled-pin.ts), the three GLOBAL methods target that exact version instead
// of `@latest` -- `npm install -g @yawlabs/mcp@<bundled>` and its pnpm/bun
// siblings -- and "stale" means "differs from it", so a copy that was moved
// past the bundled one is planned back DOWN. Yaw keeps the two copies on one
// version and would revert an `@latest` install at its next launch anyway.
// `--latest` restores the npm-latest target (and says Yaw will realign it).
// Every other method ignores the pin.
//
// The --run flag spawns the owning tool for the global-npm, pnpm-global,
// bun-global, and local-node-modules cases; for "npx" there is nothing
// to do and --run just prints the "restart your client" hint. Never
// spawns destructive commands -- only `npm install [-g]` / `pnpm add -g` /
// `bun add -g` of exactly our package is allowed, and stdout/stderr
// stream through to the caller unchanged.
//
// Exit codes:
//   0  already on the latest version (a global install on a Yaw Terminal
//      machine: on the bundled version), there is nothing to run (npx /
//      bundled-app), the registry was unreachable (see OFFLINE below), the
//      copy is an unbuilt checkout whose "dev" version cannot be compared
//      (--json: `current: "dev"`, `stale: false` -- unknown, not current), OR
//      --run installed successfully (even when the post-run WARNING below
//      fires)
//   1  upgrade available but nothing was installed -- either --run was not
//      passed (human-interactive mode), or --json was, which is a report-only
//      snapshot that never spawns. `--json --run` on a stale install is
//      therefore still 1: the flag combination reports, it does not upgrade.
//   2  usage error (unknown flag), OR --run on an install method that
//      can't be auto-upgraded (binary / dev-checkout / unknown)
//   3  --run attempted the upgrade and the child process failed, OR --run
//      found another yaw-mcp process already upgrading this global-npm
//      prefix (the background self-upgrade, or a second `upgrade --run`) and
//      did not spawn beside it. Same code on purpose: in both cases the
//      install the user asked for did not happen in THIS invocation and a
//      retry is the right next move.
//
// After a `--run` whose child exited 0, the RUNNING copy is checked too: the
// package.json of the `@yawlabs/mcp` directory argv[1] was loaded from is
// re-read (runningPackageDir), and when it still reports the old version --
// the install landed in a different tree: a global prefix `--prefix` could
// not pin, or a copy nested under another package's node_modules
// (`/proj/node_modules/foo/node_modules/@yawlabs/mcp`, where localInstallRoot's
// FIRST-segment rule installs a new top-level dependency into /proj and the
// nested copy stays put) -- a WARNING naming that directory goes to stderr.
// Advisory only: the exit code stays 0, because the child did succeed and
// the 0..3 contract above is what scripts branch on. The first-segment rule
// itself is kept on purpose: it is what makes pnpm's
// `<root>/node_modules/.pnpm/<pkg>/node_modules/@yawlabs/mcp` layout resolve
// to the correct root, so a nested copy is reported, not refused.
//
// OFFLINE -- a scripting hazard of the same class as the 1->2 trap below.
// When the registry can't be reached, staleness is UNKNOWN, and EVERY
// method -- including a stale global-npm -- exits 0 after printing
// "couldn't reach the npm registry (offline? firewall?)". So exit 0 means
// "nothing to do OR never checked", not "up to date": a CI step shaped
// like `yaw-mcp upgrade || yaw-mcp upgrade --run` behind a firewall
// records "up to date" forever while the install never moves. A script
// that must tell the two apart has to read the --json snapshot, where
// `latest: null` is the offline marker (`stale` is false there because
// staleness cannot be computed, not because the install is current).
// Pinned by the offline tests in src/tests/upgrade-cmd.test.ts.
//
// SCRIPTING TRAP -- the 1->2 transition for NON-RUNNABLE methods (binary,
// dev-checkout, unknown): for these, plain `upgrade` on a stale install
// returns 1 ("upgrade available, --run not passed"), but they can NEVER
// be auto-run, so the advertised `--run` deterministically returns 2,
// not 0. A script that treats 1 as "retry with --run" will always then
// hit exit 2. This is intentional: these methods require a MANUAL
// upgrade (the retired-binary npm reinstall / `git pull` / inspect the
// tree), so the
// human-facing message says "manual upgrade required" rather than
// promising --run will fix it. Branch on the `method` field of the
// --json snapshot (or on exit 2) instead of blindly chaining --run.
//
// `yaw-mcp doctor` shows the same staleness status -- upgrade is purely
// the "what do I type to fix it" surface. Kept separate so scripts
// that already run doctor can chain into `yaw-mcp upgrade --run` and
// have the shell do the right thing deterministically.

import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
// Type-only: bundled-pin.ts imports this module, so its VALUES are reached
// through a dynamic import (defaultBundledPinInspection) -- the same one-way
// rule as auto-upgrade.ts below.
import type { BundledPin, BundledPinInspection } from "./bundled-pin.js";
import { stripInternalSecretsFromEnv } from "./internal-secret-env.js";
import { createStreamWriter } from "./logger.js";
import { compareVersions, MIN_OAM_VERSION, type OamProbe, probeOam } from "./oam-spawn.js";
import { isTestSandbox } from "./opt-out-env.js";
import { fetchLatestVersion as fetchRegistryLatest } from "./registry-latest.js";

declare const __VERSION__: string;

// The SEA binary track was RETIRED in 0.70.3 (docs/v0.70.3-binary-track-
// decision.md); the last binaries live on the frozen v0.70.2 release --
// OLDER than npm, so pointing users at "releases/latest" was a dead end.
// A binary install still gets detected (real v0.70.2 downloads exist),
// and its upgrade path is: install from npm, delete the old executable.
// The one message for that is BINARY_RETIRED_HINT, built below
// UPGRADE_COMMANDS (it needs the table), after upgradeCommandLine. Declared
// there rather than here so the command it quotes is the table's global-npm
// line, never a second spelling of the spec.

export interface UpgradeCommandOptions {
  /** When true, actually spawn the upgrade command. Runnable methods only --
   *  global-npm, pnpm-global, bun-global and local-node-modules each spawn
   *  their OWNING tool; every other method (npx / bundled-app are no-ops,
   *  binary / dev-checkout / unknown are manual) refuses without spawning. */
  run?: boolean;
  /** Emit a machine-readable JSON snapshot instead of prose. */
  json?: boolean;
  /** Target npm's `@latest` even when Yaw Terminal's bundled copy pins a
   *  global install to its version (bundled-pin.ts). Yaw realigns the copy on
   *  its next launch unless its global-sync setting is off. */
  latest?: boolean;
  /** Test hook: replace the bundled-pin read with an already-decided answer.
   *  Null means "no pin in use" and says nothing about why, so no "pin
   *  ignored" note follows. Wins over bundledPinInspection. */
  bundledPin?: () => BundledPin | null | Promise<BundledPin | null>;
  /** Test hook: replace the bundled-pin inspection (defaultInspectBundledPin,
   *  which answers `absent` under a test harness). An `invalid` answer is the
   *  one that prints the "found but ignored" note and fills the --json
   *  snapshot's `bundledPinIgnored`. */
  bundledPinInspection?: () => BundledPinInspection | Promise<BundledPinInspection>;
  /** Test hook: replace the npm registry fetch. */
  fetchLatest?: () => Promise<string | null>;
  /** Test hook: override the argv path detection. */
  argvPath?: string;
  /** Test hook: replace the realpath behind detectInstallMethod,
   *  localInstallRoot and runningPackageDir, so a bin shim can be resolved
   *  without a real symlink on disk. It does NOT reach refineInstallMethod's
   *  comparablePath or the running-prefix walk (detectRunningInstallPrefix);
   *  both still call realpathSync directly. */
  realpath?: (p: string) => string;
  /** Test hook: override the current version. */
  currentVersion?: string;
  /** Test hook: override stdout. */
  out?: (s: string) => void;
  /** Test hook: override stderr. */
  err?: (s: string) => void;
  /** Test hook: override the spawn invocation (returns exit code). */
  spawnImpl?: (cmd: string, args: string[], cwd?: string) => Promise<number>;
  /** Test hook: replace the `npm prefix -g` probe used to refine
   *  ambiguous install-method detections. */
  npmPrefix?: () => Promise<string | null>;
  /** Test hook: replace the running-install prefix walk behind the
   *  `--prefix` a global-npm upgrade passes (see defaultRunningPrefix). */
  runningPrefix?: (argvPath: string | undefined) => string | null | Promise<string | null>;
  /** Test hook: replace the check that a global-npm prefix matched on a
   *  directory NAME alone (`npm` / `bin`) really is a global prefix and not a
   *  project tree (see defaultConfirmGlobalPrefix in auto-upgrade.ts). False
   *  drops `--prefix` from the printed command and from the --run spawn. */
  confirmGlobalPrefix?: (argvPath: string | undefined, prefix: string) => boolean | Promise<boolean>;
  /** Test hook: override the platform the `--prefix` quoting decides against.
   *  Both quoters take it, so a POSIX runner can exercise the win32-only
   *  unquotable-prefix fallback (the branch that drops `--prefix` from the
   *  spawn argv AND from every printed suggestion). */
  platform?: NodeJS.Platform;
  /** Test hook: force single-executable (SEA binary) detection. */
  isSea?: () => boolean;
  /** Test hook: replace the `oam --version` probe behind the oam-floor note. */
  oamProbe?: () => OamProbe | Promise<OamProbe>;
  /** Test hook: replace the post-`--run` read of the running copy's
   *  package.json version (see defaultInstalledVersion). Null means "could not
   *  read it", which skips the check rather than warning on a guess. */
  installedVersion?: (pkgDir: string) => string | null | Promise<string | null>;
  /** Test hook: replace the prefix lock a global-npm `--run` takes before it
   *  spawns (see defaultAcquireLock). Called with the running install's
   *  prefix; null means "another process holds it". */
  acquireLock?: (prefixDir: string) => (() => void) | null;
}

export interface UpgradeCommandResult {
  exitCode: number;
  lines: string[];
}

export type InstallMethod =
  | "global-npm"
  | "pnpm-global"
  | "bun-global"
  | "npx"
  | "local-node-modules"
  | "bundled-app"
  | "dev-checkout"
  | "binary"
  | "unknown";

/** POSIX-style global prefixes keep globals at `<prefix>/lib/node_modules`.
 *  These alternatives each anchor on a prefix shape that really is a Node
 *  install root: a bare `/lib/node_modules/@yawlabs/mcp/` marker also matched a
 *  workspace package directory literally named `lib`
 *  (`<repo>/packages/lib/node_modules/@yawlabs/mcp/...`), which then drove
 *  auto-upgrade's `npm install -g --prefix <repo>/packages` -- writing a global
 *  tree plus bin shims into the user's repo and overwriting the
 *  workspace-pinned version.
 *
 *  Anchoring deliberately trades a false POSITIVE (unrecoverable: a `-g`
 *  install into a project tree) for a false NEGATIVE (recoverable: the install
 *  is classified `local-node-modules`, refineInstallMethod's `npm prefix -g`
 *  probe reclassifies it for the CLI, and maybeAutoUpgrade merely logs the
 *  manual path instead of spawning). An exotic prefix that isn't listed here
 *  therefore degrades safely -- do NOT widen this back to a bare
 *  `/lib/node_modules/`.
 *    /usr/lib, /usr/local/lib   distro packages and `make install` defaults
 *    /opt/<tool>/lib            homebrew (/opt/homebrew), /opt/node, /opt/nodejs
 *  The optional drive prefix keeps a normalized `C:/usr/local/lib/...`
 *  (MSYS/Cygwin) matching the same shape. */
const POSIX_GLOBAL_LIB_PREFIX = /^(?:[A-Za-z]:)?(?:\/usr(?:\/local)?|\/opt\/[^/]+)\/lib\/node_modules\/@yawlabs\/mcp\//;

/** Version-manager and rootless-user Node roots, which also keep globals at
 *  `<root>/lib/node_modules`. Same anchoring rationale as
 *  POSIX_GLOBAL_LIB_PREFIX -- and the anchor has to be each manager's REAL
 *  layout. The marker used to allow any number of free segments between the
 *  manager directory and `lib`, which re-opened the exact false positive the
 *  anchoring exists to close: any repo under an ancestor named `.local`, `n`,
 *  `fnm`, ... satisfied it (`~/.local/share/myrepo/packages/lib/node_modules/
 *  @yawlabs/mcp/...`) and landed back on the unrecoverable
 *  `npm install -g --prefix <repo>/packages`. Each alternative below is one
 *  manager's fixed shape, version segment included:
 *    ~/.nvm/versions/node/v22.11.0/lib/node_modules
 *    ~/.volta/tools/image/node/22.11.0/lib/node_modules
 *    ~/.asdf/installs/nodejs/22.11.0/lib/node_modules
 *    ~/.fnm/node-versions/v22.11.0/installation/lib/node_modules
 *    ~/.local/share/fnm/node-versions/v22.11.0/installation/lib/node_modules
 *    ~/.nodenv/versions/22.11.0/lib/node_modules
 *    ~/.nvs/node/22.11.0/x64/lib/node_modules
 *    <N_PREFIX>/n/versions/node/22.11.0/lib/node_modules
 *    ~/.local/lib/node_modules            (rootless `npm -g --prefix ~/.local`)
 *  Anything else degrades safely to local-node-modules, exactly as documented
 *  on POSIX_GLOBAL_LIB_PREFIX. */
const MANAGED_NODE_LIB_PREFIX =
  /\/(?:\.nvm\/versions\/node\/[^/]+|\.volta\/tools\/image\/node\/[^/]+|\.asdf\/installs\/nodejs\/[^/]+|(?:\.local\/share\/)?\.?fnm\/node-versions\/[^/]+\/installation|\.nodenv\/versions\/[^/]+|\.nvs\/[^/]+\/[^/]+\/[^/]+|n\/versions\/node\/[^/]+|\.local)\/lib\/node_modules\/@yawlabs\/mcp\//;

/** The two global-npm markers that anchor on nothing but a directory NAME:
 *  `<anything>/npm/node_modules` (the Windows default prefix is
 *  `%APPDATA%\npm`) and `<anything>/bin/node_modules` (scoop's nodejs persist
 *  dir, custom prefixes). Named so classifyEntrypoint and
 *  globalNpmMarkerIsUnanchored read the same two patterns. */
const NPM_DIR_GLOBAL_MARKER = /\/npm\/node_modules\/@yawlabs\/mcp\//;
const BIN_DIR_GLOBAL_MARKER = /\/bin\/node_modules\/@yawlabs\/mcp\//;

/** npm's DEFAULT Windows global prefix, `%APPDATA%\npm`. The one `npm`-named
 *  directory that is anchored on a real install root rather than on its name. */
const WIN32_DEFAULT_NPM_PREFIX = /\/AppData\/Roaming\/npm\/node_modules\/@yawlabs\/mcp\//i;

/** Did this path earn `global-npm` from a directory NAME alone -- the `npm` or
 *  `bin` marker, outside npm's default Windows prefix?
 *
 *  Those two markers have the false positive POSIX_GLOBAL_LIB_PREFIX was
 *  anchored to remove: a project directory literally named `npm` or `bin`
 *  holding node_modules/@yawlabs/mcp classifies as a global install, and the
 *  prefix derived from it is that project directory. The classification
 *  itself is left alone -- real scoop and custom-prefix installs depend on it
 *  -- so this predicate gates the `--prefix` instead: both the background
 *  upgrade (auto-upgrade's `npm install -g --prefix <dir>`) and `yaw-mcp
 *  upgrade` (its printed command and its --run spawn) require a yaw-mcp bin
 *  shim in the prefix root before they pass `--prefix` for such a path (via
 *  auto-upgrade's defaultConfirmGlobalPrefix). Pass the RESOLVED entrypoint
 *  (the path the prefix is derived from). */
export function globalNpmMarkerIsUnanchored(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (WIN32_DEFAULT_NPM_PREFIX.test(normalized)) return false;
  return NPM_DIR_GLOBAL_MARKER.test(normalized) || BIN_DIR_GLOBAL_MARKER.test(normalized);
}

export interface UpgradePlan {
  current: string;
  latest: string | null;
  /** The version of Yaw Terminal's bundled copy this plan aligns a GLOBAL
   *  install to, or null when the plan targets `latest` (no valid bundled pin,
   *  `--latest` was passed, or the install is not a global one). When set,
   *  `stale` means "differs from the bundled version" and `command` installs
   *  exactly it -- a downgrade when this copy is ahead. */
  bundled: string | null;
  stale: boolean;
  method: InstallMethod;
  /** Command to run to move to the latest version. Null when method=npx (nothing to do). */
  command: string | null;
  /** Directory `command` must run IN, or null when it can run anywhere.
   *  Only local-node-modules installs need one -- the package-tree root, i.e.
   *  everything above the first `node_modules` segment. `npm install
   *  @yawlabs/mcp@latest` run from any other directory does not upgrade that
   *  tree: it creates a stray package.json + node_modules wherever it landed
   *  and leaves the stale copy in place.
   *
   *  Present on the --json snapshot only. buildUpgradePlan has no argv[1] to
   *  walk, so it leaves the field absent; runUpgrade fills it in. */
  cwd?: string | null;
}

export const UPGRADE_USAGE = `Usage: yaw-mcp upgrade [--run] [--latest] [--json]

  Show (or execute) the command to upgrade @yawlabs/mcp to the latest version.

  On a Yaw Terminal machine a GLOBAL install (npm, pnpm, bun) is aligned to
  the exact version Yaw Terminal bundles instead -- upgraded or downgraded --
  because Yaw keeps the two copies on one version.

  --run     Run the upgrade in place (global npm, pnpm, bun, and local npm
            installs). No-op for npx installs: a client entry that runs
            @yawlabs/mcp@latest fetches the latest on every start. One
            without @latest keeps its cached copy -- re-run
            \`yaw-mcp install <client>\` to rewrite it.
  --latest  Target npm's latest even when Yaw Terminal bundles another
            version. Yaw Terminal realigns the copy on its next launch
            unless its global-sync setting is off.
  --json    Emit a machine-readable snapshot ({ current, latest, bundled,
            stale, method, command, cwd, bundledPinIgnored }) instead of
            prose. "bundled" is the Yaw Terminal version a global install is
            aligned to, or null. "bundledPinIgnored" is why a bundled pin that
            was found is not in use, or null. "cwd" is the directory "command"
            must run IN -- the package-tree root for a local-node-modules
            install, null for every other method (the command can run
            anywhere). Running a local install's command from the wrong
            directory creates a stray package.json + node_modules there
            instead of upgrading the tree.
            NOTE: --json is a report-only snapshot; it never spawns an upgrade
            even when combined with --run, and exits 1 whenever "stale" is
            true. Use --run without --json to actually perform the upgrade.`;

export function parseUpgradeArgs(
  argv: string[],
): { ok: true; options: UpgradeCommandOptions } | { ok: false; error: string; help?: boolean } {
  const opts: UpgradeCommandOptions = {};
  for (const a of argv) {
    if (a === "--run") opts.run = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--latest") opts.latest = true;
    else if (a === "--help" || a === "-h") return { ok: false, error: UPGRADE_USAGE, help: true };
    else return { ok: false, error: `yaw-mcp upgrade: unknown argument "${a}"\n\n${UPGRADE_USAGE}` };
  }
  return { ok: true, options: opts };
}

/** Classify how yaw-mcp is being invoked. The argv[1] path is the most
 *  reliable signal -- npm/npx land it in distinct directories. Falls
 *  through to `unknown` rather than guessing, which lets --json
 *  consumers branch without false positives.
 *
 *  Two passes, and the ORDER is load-bearing. Pass 1 classifies the literal
 *  argv path. Only when that yields `unknown` does pass 2 realpath the path and
 *  re-classify, which is what rescues the canonical POSIX invocation: `yaw-mcp
 *  upgrade` arrives through npm's bin SYMLINK (`<prefix>/bin/yaw-mcp`,
 *  `node_modules/.bin/yaw-mcp`, `_npx/<hex>/node_modules/.bin/yaw-mcp`), which
 *  matches none of the markers below and used to classify `unknown` -- so an
 *  ordinary global install paid a real `npm prefix -g` subprocess, then printed
 *  "Install: unknown" and refused `--run`.
 *
 *  Resolving FIRST would regress pnpm-global: `<pnpm-home>/global/<n>/
 *  node_modules/@yawlabs/mcp` is itself a symlink into
 *  `.pnpm/@yawlabs+mcp@<ver>/node_modules/@yawlabs/mcp`, whose resolved path
 *  misses the pnpm marker and falls through to `local-node-modules` -- i.e.
 *  `--run` would `npm install` inside the pnpm store, the precise hazard the
 *  pnpm/bun markers were written to prevent. A literal that already classifies
 *  is therefore never second-guessed.
 *
 *  `realpath` is injectable because unit tests work in fake paths that cannot
 *  be resolved on any real filesystem. In production a nonexistent or
 *  unreadable path throws and the literal answer stands, exactly as
 *  comparablePath degrades.
 *
 *  `resolveWhen` names the literal answers that get the second pass. The CLI
 *  default is `unknown` only, for the pnpm reason above. auto-upgrade's
 *  background upgrader shares this classifier and passes
 *  `["unknown", "local-node-modules"]`: a `node_modules/@yawlabs/mcp` that is
 *  a symlink into a global prefix (`npm link`, a bin shim staged into a
 *  project tree) is a literal `local-node-modules` and would otherwise never
 *  background-upgrade even though the bytes running belong to the global
 *  install. (It used to keep its own copy of the realpath pass for that one
 *  difference, one resolution-rule change away from drifting.) Widening is
 *  safe in the direction that matters: a resolved path is re-classified by
 *  the same markers, so a genuine project tree -- whose realpath is itself --
 *  stays `local-node-modules` and cannot become the `-g`-into-a-repo false
 *  positive the marker comments above warn about, and a marker match NOT in
 *  `resolveWhen` (pnpm-global above all) is never second-guessed. The paths
 *  the second pass newly reaches are genuine globals invoked through their
 *  bin shim -- for which detectRunningInstallPrefix already realpathed and
 *  already had the right `--prefix`; only the classification was missing. */
export function detectInstallMethod(
  argvPath: string | undefined,
  realpath: (p: string) => string = realpathSync,
  resolveWhen: readonly InstallMethod[] = ["unknown"],
): InstallMethod {
  if (!argvPath) return "unknown";
  const literal = classifyEntrypoint(argvPath);
  if (!resolveWhen.includes(literal)) return literal;
  let resolved: string;
  try {
    resolved = realpath(argvPath);
  } catch {
    return literal;
  }
  return resolved === argvPath ? literal : classifyEntrypoint(resolved);
}

/** The path-marker pass behind detectInstallMethod, run once on the literal
 *  argv path and -- only when that answer is one the caller listed in
 *  `resolveWhen` (`unknown` for the CLI; `unknown` and `local-node-modules`
 *  for the background upgrader) -- once on its realpath.
 *
 *  Exported for bundled-pin.ts, which asks it one question about a path Yaw
 *  Terminal wrote: is this the app-bundled copy (`bundled-app`)? */
export function classifyEntrypoint(argvPath: string): InstallMethod {
  const normalized = argvPath.replace(/\\/g, "/");
  // `npx -y @yawlabs/mcp` stages packages under ~/.npm/_npx/<hex>/
  // node_modules/@yawlabs/mcp/ (or platform equivalent; on Windows the
  // cache is under npm-cache/_npx/...). Require the full npm-cache
  // context -- `_npx/<hex>/node_modules/@yawlabs/mcp/` -- rather than a
  // bare `_npx` segment: a user project path that merely CONTAINS a
  // `_npx` directory would otherwise be misclassified as an npx run.
  // Consistent with the global markers below, which all anchor on the
  // `@yawlabs/mcp` segment.
  if (/\/_npx\/[0-9a-f]+\/node_modules\/@yawlabs\/mcp\//.test(normalized)) return "npx";
  // The copy Yaw Terminal ships inside its Electron resources
  // (resources/app.asar.unpacked/node_modules/@yawlabs/mcp). It LOOKS
  // like local-node-modules, but running `npm install` against the
  // app's resources dir would corrupt the install -- this copy only
  // updates when the app itself updates. Must be checked BEFORE the
  // generic node_modules marker below.
  if (/\/app\.asar\.unpacked\//.test(normalized)) return "bundled-app";
  // npm i -g writes to the global prefix. Can be detected by
  // "npm/node_modules/@yawlabs/mcp" or "/usr/local/lib/node_modules"
  // style paths, or the npm global prefix (varies). Most dependable
  // signal: the path lives under a `node_modules` that is NOT inside
  // the current project's node_modules. Since we can't reliably tell
  // global vs local from argv alone, use the npm prefix marker on
  // common platforms. The same marker covers the Windows default prefix
  // (`%APPDATA%\npm\node_modules\...`, i.e. `/AppData/Roaming/npm/...` once
  // normalized), so that layout needs no rule of its own.
  //
  // UNANCHORED, unlike the lib markers below: any directory named `npm` that
  // holds node_modules/@yawlabs/mcp matches, a project tree included. The
  // classification is kept (real custom prefixes depend on it), but neither
  // `upgrade` nor the background upgrade acts on the name alone: both require
  // the yaw-mcp bin shim in the prefix root before they pass `--prefix <dir>`
  // (globalNpmMarkerIsUnanchored, defaultConfirmGlobalPrefix). Without it
  // `upgrade` prints and `--run` spawns the plain `npm install -g` instead.
  if (NPM_DIR_GLOBAL_MARKER.test(normalized)) return "global-npm";
  // `<prefix>/lib/node_modules` -- anchored on real Node-root shapes; see the
  // two regex definitions above for why a bare `/lib/` marker was unsafe.
  if (POSIX_GLOBAL_LIB_PREFIX.test(normalized)) return "global-npm";
  if (MANAGED_NODE_LIB_PREFIX.test(normalized)) return "global-npm";
  // `~/.npm-global` is the prefix npm's own docs tell a user to create to
  // escape a sudo-owned default (`npm config set prefix ~/.npm-global`), so it
  // is the ONE custom prefix with a conventional name. Both global layouts:
  // `<prefix>/lib/node_modules` on POSIX, `<prefix>/node_modules` on Windows.
  // Anchored on the directory name AND the package segment like every marker
  // above; a project tree is never called `.npm-global`. Without this, that
  // user's copy read as local-node-modules and never background-upgraded,
  // while the serve log told them `upgrade --run` works (it does, via the
  // `npm prefix -g` probe -- but the background path has no such probe).
  if (/\/\.npm-global\/(?:lib\/)?node_modules\/@yawlabs\/mcp\//.test(normalized)) return "global-npm";
  // Windows npm prefixes that live in a `bin` dir (scoop's nodejs persist
  // dir, custom prefixes): globals land at <prefix>/node_modules with
  // <prefix> itself named `bin`. Misclassifying these as local-node-modules
  // made `upgrade --run` npm-install into the node prefix instead of
  // upgrading the global. Unanchored like the `npm` marker above -- a project
  // directory literally named `bin` matches too -- so both `upgrade` and the
  // background upgrade ask for a second signal before passing it as `--prefix`
  // (globalNpmMarkerIsUnanchored).
  if (BIN_DIR_GLOBAL_MARKER.test(normalized)) return "global-npm";
  // pnpm / bun global stores look like local node_modules trees but are
  // internally managed -- running plain `npm install` inside them writes
  // a foreign package-lock + node_modules into the tool's store. Detect
  // them BEFORE the generic node_modules marker and upgrade with the
  // owning tool instead. pnpm: <pnpm-home>/global/<n>/node_modules/...
  // (~/.local/share/pnpm, ~/AppData/Local/pnpm, ~/Library/pnpm); bun:
  // ~/.bun/install/global/node_modules/...
  if (/\/pnpm\/global\/\d+\/node_modules\/@yawlabs\/mcp\//.test(normalized)) return "pnpm-global";
  if (/\/\.bun\/install\/global\/node_modules\/@yawlabs\/mcp\//.test(normalized)) return "bun-global";
  if (/\/node_modules\/@yawlabs\/mcp\//.test(normalized)) return "local-node-modules";
  // `npm run dev` or direct `node ./dist/index.js` from a checkout --
  // not installed at all. `mcp` is the canonical clone dir (`git clone
  // git@github.com:YawLabs/mcp.git` lands in mcp/); yaw-mcp and mcph are
  // older on-disk names (repo renamed from /mcph 2026-05-25). Safe to
  // match the generic `mcp` here: every node_modules-shaped install was
  // classified above, so a path reaching this test is not inside any
  // package tree -- without it, the repo's own working tree classified as
  // "unknown" and was told to `npm install -g` a second global copy.
  if (/\/(yaw-mcp|mcph|mcp)\/(dist|src)\//.test(normalized)) return "dev-checkout";
  return "unknown";
}

/** For a local-node-modules install, the directory `npm install` must run
 *  in: the package-tree root, i.e. everything before the FIRST
 *  `/node_modules/` segment of the entrypoint path. Same literal-then-realpath
 *  order as runningPackageDir: a shim OUTSIDE the tree
 *  (`~/bin/yaw-mcp -> /proj/node_modules/.bin/yaw-mcp`) carries no
 *  node_modules segment in its literal path, yet detectInstallMethod's
 *  realpath pass classifies it local-node-modules -- without the fallback the
 *  root came back null and the command lost its `cwd`. Null when neither the
 *  literal path nor its realpath contains a node_modules segment (or the
 *  segment sits at index 0, a node_modules at the filesystem root). */
export function localInstallRoot(
  argvPath: string | undefined,
  realpath: (p: string) => string = realpathSync,
): string | null {
  if (!argvPath) return null;
  const literal = treeRootOf(argvPath);
  if (literal !== null) return literal;
  try {
    return treeRootOf(realpath(argvPath));
  } catch {
    return null;
  }
}

function treeRootOf(p: string): string | null {
  // Separator normalization preserves length, so an index found in the
  // normalized string addresses the same spot in the original -- slicing
  // the original keeps Windows drive letters and backslashes intact.
  const idx = p.replace(/\\/g, "/").indexOf("/node_modules/");
  return idx > 0 ? p.slice(0, idx) : null;
}

/** The `@yawlabs/mcp` package directory the RUNNING copy was loaded from --
 *  the LAST `node_modules/@yawlabs/mcp` segment of argv[1] -- or null when no
 *  such segment exists even after resolving a bin shim. The post-`--run`
 *  check reads this directory's package.json to tell whether the copy the
 *  client spawns actually moved.
 *
 *  LAST segment, where localInstallRoot takes the FIRST: that one names the
 *  tree npm must run in, this one names the copy that is running, and for a
 *  nested install (`/proj/node_modules/foo/node_modules/@yawlabs/mcp`) the two
 *  legitimately differ -- which is exactly the mismatch the check reports.
 *
 *  The LITERAL path is tried first and the realpath only as a fallback, on
 *  purpose: pnpm's global entry is a symlink into a versioned store dir, and
 *  `pnpm add -g` repoints the link rather than rewriting the old target, so
 *  the resolved path would keep reporting the pre-upgrade version forever
 *  while the link already serves the new one. npm's bin shim is the other way
 *  round -- the literal path carries no node_modules segment at all -- which
 *  is what the fallback is for. `realpath` is injectable for the same reason
 *  detectInstallMethod's is: unit-test paths exist on no filesystem. */
export function runningPackageDir(
  argvPath: string | undefined,
  realpath: (p: string) => string = realpathSync,
): string | null {
  if (!argvPath) return null;
  const literal = packageDirOf(argvPath);
  if (literal !== null) return literal;
  try {
    return packageDirOf(realpath(argvPath));
  } catch {
    return null;
  }
}

function packageDirOf(p: string): string | null {
  const marker = "/node_modules/@yawlabs/mcp/";
  // Separator normalization preserves length (same trick as treeRootOf),
  // so the index found in the normalized string slices the ORIGINAL and keeps
  // drive letters and backslashes intact.
  const idx = p.replace(/\\/g, "/").lastIndexOf(marker);
  return idx === -1 ? null : p.slice(0, idx + marker.length - 1);
}

/** Version field of `<pkgDir>/package.json`, or null when it cannot be read or
 *  carries no string version. Auto-skips under a test harness (mirrors
 *  npmGlobalPrefix): the fixtures' argv paths are fictional, and a real
 *  install that happened to sit at one of them would make the check's outcome
 *  depend on the machine. Tests inject opts.installedVersion. */
function defaultInstalledVersion(pkgDir: string): string | null {
  if (isTestSandbox()) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/** Minimal shape of the child npmGlobalPrefix's timeout has to tear down. */
interface KillableChild {
  pid?: number;
  kill: () => boolean;
}

/** Spawn shape used only for the taskkill escape hatch below. `env` is part
 *  of it so a test can see the strip every spawn in this package applies. */
type TreeKillSpawn = (
  cmd: string,
  args: string[],
  opts: { stdio: "ignore"; env: NodeJS.ProcessEnv },
) => { on(event: string, listener: (...args: any[]) => void): unknown };

/** Kill a probe child and, on win32, everything it spawned.
 *
 *  The probe spawns with `shell: true` on win32 because npm is npm.cmd and
 *  Node refuses to spawn a .cmd without a shell. A bare `child.kill()` then
 *  signals only the cmd.exe WRAPPER -- the npm -> node grandchild doing the
 *  actual work survives it and can outlive the CLI process that started the
 *  probe. `taskkill /T` walks the tree from the wrapper's pid instead.
 *
 *  Best-effort by design: taskkill is fired and forgotten (an error there is
 *  not actionable from here, and swallowing it is why the `on("error")` sink
 *  exists -- an unhandled 'error' event would take the process down), and
 *  child.kill() still runs afterwards so the probe's close/error handler
 *  resolves either way.
 *
 *  Exported for tests, which call it directly with a fake child, platform and
 *  spawn. npmGlobalPrefix's timeout is the one production caller; a test can
 *  reach that through an injected ProbeSpawn (which bypasses the test-harness
 *  short-circuit there), but only by waiting out the real timer. */
export function killProcessTree(
  child: KillableChild,
  platform: NodeJS.Platform = process.platform,
  spawnImpl: TreeKillSpawn = spawn as unknown as TreeKillSpawn,
): void {
  if (platform === "win32" && child.pid !== undefined) {
    try {
      // /T walks the process tree, /F forces termination of each node. A
      // system binary, but still a child: yaw-mcp's own secrets stay out of
      // its env (see internal-secret-env.ts).
      spawnImpl("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        env: stripInternalSecretsFromEnv(process.env),
      }).on("error", () => {});
    } catch {
      // taskkill missing or unspawnable -- fall through to the plain kill.
    }
  }
  child.kill();
}

/** The subset of child_process.spawn the prefix probe uses. Injectable so a
 *  test can reach the spawn OPTIONS -- the env strip below -- which the VITEST
 *  short-circuit otherwise keeps unreachable. */
export type ProbeSpawn = (
  cmd: string,
  args: string[],
  opts: { shell: boolean; stdio: ["ignore", "pipe", "ignore"]; env: NodeJS.ProcessEnv },
) => KillableChild & {
  stdout?: { on(event: "data", listener: (chunk: unknown) => void): unknown } | null;
  on(event: string, listener: (...args: any[]) => void): unknown;
};

/** Ask npm where its global prefix actually is. Returns null when npm
 *  isn't reachable, exits non-zero, or doesn't answer within 3s -- refinement
 *  is then skipped and the path-marker classification stands.
 *
 *  Exported because auto-upgrade's multi-prefix warning needs the same probe:
 *  it used to keep its own copy with no timer, no kill, no exit-code check and
 *  no VITEST guard, so a hung `npm prefix -g` left an unresolved promise and a
 *  live child handle for the broker's lifetime. One helper, one timeout, one
 *  test short-circuit. */
export async function npmGlobalPrefix(spawnImpl?: ProbeSpawn): Promise<string | null> {
  // Auto-skip under a test harness (mirrors doctor-cmd's registry probe) so
  // unit tests never spawn a real npm; tests exercising refinement inject
  // their own probe via opts.npmPrefix, and a test of THIS function's spawn
  // injects the spawn itself.
  if (isTestSandbox() && !spawnImpl) return null;
  const spawnFn = spawnImpl ?? (spawn as unknown as ProbeSpawn);
  return new Promise((resolve) => {
    const child = spawnFn("npm", ["prefix", "-g"], {
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "ignore"],
      // Even a read-only `npm prefix -g` is an npm invocation: yaw-mcp's own
      // secrets do not ride into it. See internal-secret-env.ts.
      env: stripInternalSecretsFromEnv(process.env),
    });
    let out = "";
    const timer = setTimeout(() => {
      // Tree kill, not child.kill(): see killProcessTree -- the shell:true
      // spawn means the pid we hold is cmd.exe, not npm.
      killProcessTree(child);
      resolve(null);
    }, 3000);
    child.stdout?.on("data", (d) => {
      out += String(d);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 && out.trim() ? out.trim() : null);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/** Resolve symlinks/junctions and normalize a path for comparison.
 *  realpath matters on Windows tool managers (scoop's `current` is a
 *  junction into a versioned dir) where the literal argv path and the
 *  npm prefix point at the same files through different names.
 *
 *  Exported because auto-upgrade's multi-prefix warning compares the SAME two
 *  values (running-install prefix vs `npm prefix -g`) and kept its own
 *  trim+lowercase comparator, which sees a junction and its target as two
 *  different prefixes -- so every stale startup under scoop's `current`
 *  junction printed a "your prefixes differ" warning about a setup the user
 *  does not have. One comparator, one answer. */
export function comparablePath(p: string): string {
  let real = p;
  try {
    real = realpathSync(p);
  } catch {
    // Nonexistent or unreadable -- compare the literal path instead.
  }
  const normalized = real.replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Is `argvPath` this package's own entry in the global tree of npm prefix
 *  `prefix`? Both global layouts count -- `<prefix>/node_modules` on Windows,
 *  `<prefix>/lib/node_modules` on POSIX -- anchored on the `@yawlabs/mcp`
 *  segment like every path marker. Without the anchor a copy nested under
 *  ANOTHER global package (`<prefix>/lib/node_modules/foo/node_modules/
 *  @yawlabs/mcp/...`) matched too, and detectRunningInstallPrefix then took
 *  `<prefix>/lib/node_modules/foo` as the prefix: `upgrade --run` wrote a
 *  stray lib/ + bin/ tree inside foo's package directory. Such a copy is that
 *  package's dependency, and stays local-node-modules.
 *
 *  Shared by refineInstallMethod (prefix from `npm prefix -g`) and
 *  auto-upgrade's runsUnderNpmConfigPrefix (prefix from the environment). */
export function entryUnderGlobalPrefix(argvPath: string, prefix: string): boolean {
  const root = comparablePath(prefix).replace(/\/+$/, "");
  const entry = comparablePath(argvPath);
  return (
    entry.startsWith(`${root}/lib/node_modules/@yawlabs/mcp/`) || entry.startsWith(`${root}/node_modules/@yawlabs/mcp/`)
  );
}

/** Second-chance classification for the methods the path markers can't
 *  distinguish: when an install looks like `local-node-modules` (or
 *  `unknown`), ask npm for its real global prefix and reclassify as
 *  `global-npm` when the entrypoint is this package's own entry in that
 *  prefix (entryUnderGlobalPrefix). Catches exotic prefixes the markers don't
 *  know (custom NPM_CONFIG_PREFIX, new tool managers) without spawning npm on
 *  the unambiguous fast paths. */
export async function refineInstallMethod(
  method: InstallMethod,
  argvPath: string | undefined,
  npmPrefix: () => Promise<string | null> = npmGlobalPrefix,
): Promise<InstallMethod> {
  if (method !== "local-node-modules" && method !== "unknown") return method;
  if (!argvPath) return method;
  const prefix = await npmPrefix();
  if (!prefix) return method;
  return entryUnderGlobalPrefix(argvPath, prefix) ? "global-npm" : method;
}

/** The package spec every whitelisted upgrade installs by default -- `@latest`,
 *  so a stale copy moves to the newest publish. The one exception is a global
 *  install on a Yaw Terminal machine, which is aligned to the EXACT version Yaw
 *  bundles instead (exactPackageSpec, bundled-pin.ts). */
export const UPGRADE_PACKAGE_SPEC = "@yawlabs/mcp@latest";

/** An exact `x.y.z` or `x.y.z-pre.release` version, nothing else: no range, no
 *  tag, no build metadata, no leading `v`. The gate every version passes before
 *  it reaches an install command line. On win32 those commands run through a
 *  shell (npm is npm.cmd), so a version is only ever spliced into one when it
 *  is made of digits, dots, letters and hyphens -- none of which cmd.exe or a
 *  POSIX shell treats specially. */
export function isExactVersion(v: string): boolean {
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(v);
}

/** `@yawlabs/mcp@<version>` for an exact version, or null when `version` is not
 *  one (isExactVersion) -- a caller then has no pinned spec to install and must
 *  not fall back to splicing the raw string. */
export function exactPackageSpec(version: string): string | null {
  return isExactVersion(version) ? `@yawlabs/mcp@${version}` : null;
}

/** The ONE whitelisted upgrade command per install method -- the only
 *  commands `upgrade --run` and the background self-upgrade ever spawn, and
 *  the text every printed suggestion, --json snapshot and log hint derives
 *  from. Null means nothing is spawnable for that method: npx and bundled-app
 *  have nothing to run, and binary / dev-checkout / unknown are manual
 *  (buildUpgradePlan still prints advice for those; runUpgrade refuses --run).
 *
 *  This used to be spelled in four places -- buildUpgradePlan's switch,
 *  runUpgrade's runSpec, auto-upgrade's globalSpec and its corrective-command
 *  hint -- so a change to the package spec or a new tool had to land in all
 *  four or they drifted. Every arg list ends in UPGRADE_PACKAGE_SPEC;
 *  upgradeSpawnSpec relies on that to place `--prefix` and to swap in a pinned
 *  spec. */
export const UPGRADE_COMMANDS: Readonly<
  Record<InstallMethod, Readonly<{ cmd: string; args: readonly string[] }> | null>
> = {
  "global-npm": { cmd: "npm", args: ["install", "-g", UPGRADE_PACKAGE_SPEC] },
  "pnpm-global": { cmd: "pnpm", args: ["add", "-g", UPGRADE_PACKAGE_SPEC] },
  "bun-global": { cmd: "bun", args: ["add", "-g", UPGRADE_PACKAGE_SPEC] },
  "local-node-modules": { cmd: "npm", args: ["install", UPGRADE_PACKAGE_SPEC] },
  npx: null,
  "bundled-app": null,
  "dev-checkout": null,
  binary: null,
  unknown: null,
};

/** How a source checkout is brought up to date: the dev-checkout plan's
 *  command, and what `upgrade` prints for an unbuilt copy whose "dev" version
 *  cannot be compared with any release. */
const DEV_CHECKOUT_COMMAND = "git pull && npm run build";

/** The global-install methods -- the ones the background self-upgrade may act
 *  on with the owning tool; everything else it only logs about. */
export const GLOBAL_UPGRADE_METHODS: readonly InstallMethod[] = ["global-npm", "pnpm-global", "bun-global"];

/** The spawn argv for `method`, or null when nothing is spawnable. For
 *  global-npm a non-null `prefixArg` inserts `--prefix <prefixArg>` ahead of
 *  the package spec; the CALLER decides whether that value is the raw path
 *  (POSIX, no shell) or the shell-quoted form (win32, shell:true) -- see
 *  quoteShellArgIfNeeded in auto-upgrade.ts. Ignored for every other method:
 *  `pnpm add -g --prefix` is not a real flag. `packageSpec` replaces the
 *  table's `@latest` spec -- only ever with exactPackageSpec's output, the
 *  bundled-version alignment. A fresh array every call, so a caller may push
 *  onto it without editing the table. */
export function upgradeSpawnSpec(
  method: InstallMethod,
  prefixArg: string | null = null,
  packageSpec: string = UPGRADE_PACKAGE_SPEC,
): { cmd: string; args: string[] } | null {
  const base = UPGRADE_COMMANDS[method];
  if (base === null) return null;
  const args = [...base.args];
  args[args.length - 1] = packageSpec;
  if (method === "global-npm" && prefixArg !== null) args.splice(args.length - 1, 0, "--prefix", prefixArg);
  return { cmd: base.cmd, args };
}

/** The printed / pasteable form of the whitelisted command for `method` (no
 *  `--prefix` -- that is the caller's display-quoting decision), or null when
 *  there is nothing to spawn. */
export function upgradeCommandLine(method: InstallMethod, packageSpec: string = UPGRADE_PACKAGE_SPEC): string | null {
  const spec = upgradeSpawnSpec(method, null, packageSpec);
  return spec === null ? null : [spec.cmd, ...spec.args].join(" ");
}

/** What `upgrade` / `doctor` say to a user running the retired standalone
 *  binary: its upgrade path is install from npm, delete the old executable.
 *  Single source of truth for that message so upgrade / auto-upgrade / doctor
 *  all say the same thing, and the command it quotes is the table's own
 *  global-npm line rather than a hand-typed copy of the package spec. */
export const BINARY_RETIRED_HINT = `the standalone-binary track was retired in 0.70.3. Install from npm instead -- \`${upgradeCommandLine("global-npm")}\` -- then delete this executable.`;

/** The condition every "npx fetches the new version on restart" line depends
 *  on. `upgrade` identifies an npx install by the cache path it is running
 *  from and does NOT read the client entry that launched it, so it cannot tell
 *  an `@yawlabs/mcp@latest` entry (re-resolved on every spawn) from a bare
 *  `@yawlabs/mcp` one (served from the npx cache until that is cleared). The
 *  advice therefore states the condition and the remedy instead of promising
 *  the restart is enough. */
export const NPX_LATEST_CAVEAT =
  "That holds when the client's entry runs @yawlabs/mcp@latest; one without @latest keeps its cached copy -- re-run `yaw-mcp install <client>` to rewrite it.";

/** The manual command for the GLOBAL install that `tool` (npm / pnpm / bun)
 *  owns, or null for a tool the table does not know. auto-upgrade's failure
 *  hint: its spawn callback is handed the tool, not the method. Global only,
 *  so npm resolves to the `-g` line and never to local-node-modules'.
 *  `packageSpec` is the spec the failed spawn installed, so a pinned alignment
 *  is retried as the same pinned install. */
export function globalUpgradeCommandLineForTool(
  tool: string,
  packageSpec: string = UPGRADE_PACKAGE_SPEC,
): string | null {
  const method = GLOBAL_UPGRADE_METHODS.find((m) => UPGRADE_COMMANDS[m]?.cmd === tool);
  return method === undefined ? null : upgradeCommandLine(method, packageSpec);
}

/** Assemble the upgrade plan from method + version info. Single source
 *  of truth for both the prose and --json paths.
 *
 *  `bundled` is the version of Yaw Terminal's bundled copy (a valid pin, see
 *  bundled-pin.ts) when the caller wants a GLOBAL install aligned to it rather
 *  than moved to `latest`. It takes effect only for GLOBAL_UPGRADE_METHODS and
 *  only for an exact version; then the plan is stale whenever `current` DIFFERS
 *  from it -- either direction, so a copy moved past the bundled one is planned
 *  back down -- and the command installs exactly that version. `latest` stays
 *  the registry's answer, for display. */
export function buildUpgradePlan(input: {
  current: string;
  latest: string | null;
  method: InstallMethod;
  bundled?: string | null;
}): UpgradePlan {
  const { current, latest, method } = input;
  const bundledSpec =
    input.bundled != null && GLOBAL_UPGRADE_METHODS.includes(method) ? exactPackageSpec(input.bundled) : null;
  const bundled = bundledSpec === null ? null : (input.bundled ?? null);
  // oam-spawn's compareVersions is THE semver comparator for the package (it
  // implements real prerelease precedence, so 0.45.0-rc.1 ranks below 0.45.0).
  // It is anchored and does not accept a leading "v", so strip one first --
  // the same normalization doctor-cmd's compareSemver does, and for the same
  // reason: a git-tag-shaped "v0.45.0" would otherwise fail to parse, compare
  // equal, and silently report a stale install as current.
  const stripV = (s: string): string => (s.startsWith("v") ? s.slice(1) : s);
  // compareVersions answers 0 for anything it cannot parse, so a non-semver
  // `current` (a hand-edited package.json, a build stamp) reads as EQUAL to
  // latest and the install as not stale. That is the safe direction: a parse
  // failure must never drive an `npm install -g` the user did not ask for, and
  // "nothing to do" is recoverable (doctor shows the raw strings) where a
  // spurious upgrade is not. sidecar-refresh.ts makes the same call.
  // Against the bundled version the test is DIFFERENT, not older: alignment is
  // two-way. compareVersions' 0-for-unparseable keeps the safe direction there
  // too -- a non-semver `current` never drives a spawn.
  const stale =
    bundled !== null
      ? current !== "dev" && compareVersions(stripV(current), bundled) !== 0
      : latest !== null && current !== "dev" && compareVersions(stripV(current), stripV(latest)) < 0;

  // The spawnable methods print exactly the line --run would execute (from
  // UPGRADE_COMMANDS); the rest are the advice-only cases.
  let command: string | null;
  switch (method) {
    case "npx":
      command = null; // nothing to run: an @latest entry refreshes on restart (NPX_LATEST_CAVEAT).
      break;
    case "bundled-app":
      command = null; // ships inside Yaw Terminal; updates with the app.
      break;
    case "binary":
      command = null; // standalone binary -- replace the executable manually.
      break;
    case "dev-checkout":
      command = DEV_CHECKOUT_COMMAND;
      break;
    case "unknown":
      // Best guess for an unrecognized path: the global install line, as
      // copy-paste advice only (runUpgrade refuses --run for `unknown`).
      command = upgradeCommandLine("global-npm");
      break;
    default:
      command = upgradeCommandLine(method, bundledSpec ?? UPGRADE_PACKAGE_SPEC);
      break;
  }
  return { current, latest, bundled, stale, method, command };
}

/** Abort budget for the registry probe when a caller names none. Three seconds
 *  is `upgrade`'s own number: reaching the registry IS that command's job, so it
 *  has nothing to print until this answers and can afford to wait. */
export const REGISTRY_FETCH_TIMEOUT_MS = 3000;

interface FetchLatestVersionOptions {
  /** Abort budget in ms. Defaults to REGISTRY_FETCH_TIMEOUT_MS.
   *
   *  Per-caller on purpose, and not a tuning detail: `doctor` deliberately runs
   *  a SHORTER budget than `upgrade` (see DOCTOR_REGISTRY_TIMEOUT_MS in
   *  doctor-cmd.ts). A diagnostic that hangs behind a black-holed registry is a
   *  worse failure than one that prints the freshness check as unknown and moves
   *  on to the twenty other things it checks; `upgrade` has no report at all
   *  until this resolves. Forcing both onto one number is what made the second
   *  copy of this function look justified. */
  timeoutMs?: number;
  /** Stand-in for the request itself -- doctor's `registryFetch` hook and the
   *  unit tests behind it. Short-circuits the fetch entirely, and a throw is
   *  absorbed to null so an injected probe can fail its caller no harder than
   *  the real one can. */
  override?: () => Promise<string | null>;
}

/** Ask the registry for the newest published version, or null on any failure
 *  (non-2xx, malformed body, offline, or a stall past `timeoutMs` via the
 *  AbortController).
 *
 *  THE registry probe for the package: `upgrade`, auto-upgrade at serve startup,
 *  and `doctor` all land here. It previously existed three times over and the
 *  copies had already drifted on the two axes that actually differ between
 *  callers -- the timeout budget and whether a stand-in can be injected. Both
 *  are parameters now, so a caller with a real difference in requirement gets it
 *  without forking the URL, the response validation, or the failure semantics
 *  along with it.
 *
 *  The URL is registry.npmjs.org, always: npm's configured `registry` (.npmrc,
 *  npm_config_registry) is NOT read. The install that staleness then triggers
 *  -- `npm install -g @yawlabs/mcp@latest` and its siblings -- does resolve
 *  `@latest` against the configured registry, so behind a mirror that lags or
 *  filters the package the two disagree: the install succeeds without moving
 *  the version and the copy keeps reading as stale. See KNOWN GAPS in
 *  auto-upgrade.ts for what that costs the background path. */
export async function fetchLatestVersion(opts: FetchLatestVersionOptions = {}): Promise<string | null> {
  if (opts.override) {
    try {
      return await opts.override();
    } catch {
      return null;
    }
  }
  // The request and its response validation are registry-latest.ts's, shared
  // with the two per-package probes (doctor's sidecar check, the serve-time
  // sidecar refresh); what is this function's own is the package, the default
  // budget and the override above.
  return fetchRegistryLatest("@yawlabs/mcp", opts.timeoutMs ?? REGISTRY_FETCH_TIMEOUT_MS);
}

/** probeOam's below-floor branch emits a broker-flavoured JSON warn on stderr
 *  ("oam is installed but below the minimum supported version..."). That is the
 *  right and only report under `serve`, where nothing else is printing -- but in
 *  `upgrade` the prose note below already says the same thing in the shape a
 *  human reads, so the warn is a second, uglier copy of one advisory landing on
 *  the same terminal. Raise the logger threshold for the duration of the probe
 *  and no longer: logger.ts resolves YAW_MCP_LOG_LEVEL / LOG_LEVEL per call
 *  rather than latching them at import, so this is a scoped mute, and the
 *  restore runs in a `finally` so a throwing probe cannot leave the process
 *  silent.
 *
 *  BOTH names are pinned. A recognized YAW_MCP_LOG_LEVEL wins over LOG_LEVEL in
 *  logger.ts, so muting LOG_LEVEL alone left a user with YAW_MCP_LOG_LEVEL=debug
 *  (the support path `--help` advertises) seeing the warn -- as a raw JSON line,
 *  since that same variable switches the CLI to the structured stream. */
async function probeOamQuietly(): Promise<OamProbe> {
  const names = ["YAW_MCP_LOG_LEVEL", "LOG_LEVEL"] as const;
  const prev = names.map((name) => process.env[name]);
  for (const name of names) process.env[name] = "error";
  try {
    return await probeOam();
  } finally {
    names.forEach((name, i) => {
      const value = prev[i];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  }
}

/** Advisory lines for the case where the oam runtime is installed but BELOW the
 *  floor yaw-mcp hosts sidecars on. Empty when oam is absent (node is the
 *  baseline, nothing to say), current, or unprobeable.
 *
 *  Why `upgrade` of all commands: MIN_OAM_VERSION moves forward with oam
 *  releases (to the last one `verify:oam-floor` passed on), so the very act of
 *  upgrading yaw-mcp can raise the floor past the user's oam and silently drop
 *  every sidecar from oam to node/npx. That state is otherwise surfaced only as one warn line on the
 *  broker's stderr (which MCP clients hide) and in `yaw-mcp doctor` -- while
 *  `upgrade`, the command a user runs precisely to "get current", printed
 *  "nothing to do".
 *
 *  The try/catch makes the note strictly advisory -- a probe that throws must
 *  never fail `upgrade`. */
async function oamFloorLines(probe?: UpgradeCommandOptions["oamProbe"]): Promise<string[]> {
  // Auto-skip under a test harness when no probe was injected (mirrors
  // npmGlobalPrefix): an un-injected unit test must never spawn a real
  // `oam --version`, whose answer varies per machine.
  if (!probe && isTestSandbox()) return [];
  try {
    const oam = probe ? await probe() : await probeOamQuietly();
    if (!oam.belowMin) return [];
    return [
      "",
      `oam:     v${oam.version ?? "unknown"} is installed but below the v${MIN_OAM_VERSION} floor yaw-mcp`,
      "         requires, so MCP sidecars run on node instead of oam. Update it:",
      "",
      "  oam self-update",
      "",
      // A broker already running keeps the probe's cached answer for its
      // lifetime (probeOam), so without a restart it stays on node after the
      // update; the broker's own warn says so, but MCP clients hide stderr.
      "         then restart yaw-mcp: a running broker keeps its oam probe for its",
      "         lifetime, so it stays on node until it does.",
    ];
  } catch {
    return [];
  }
}

/** Resolve the global prefix the RUNNING install lives under (argv[1] walked
 *  up to its node_modules parent) so a global-npm upgrade can pass `--prefix`.
 *  Delegates to auto-upgrade's detectRunningInstallPrefix via dynamic import:
 *  auto-upgrade.ts statically imports this module, so a static back-import
 *  would create a cycle. (oam-spawn, by contrast, imports nothing from here,
 *  which is why THAT one is a plain static import at the top of the file.)
 *  Auto-skips under a test harness (mirrors npmGlobalPrefix): the
 *  walk realpaths argv[1], so on a machine that really has a global install
 *  an un-injected unit test's spawn args would flip from bare `-g` to
 *  `--prefix` depending on the machine. Tests exercising the prefix path
 *  inject opts.runningPrefix. */
async function defaultRunningPrefix(argvPath: string | undefined): Promise<string | null> {
  if (isTestSandbox()) return null;
  const { detectRunningInstallPrefix } = await import("./auto-upgrade.js");
  return detectRunningInstallPrefix(argvPath);
}

/** May `upgrade` pin `--prefix <prefix>`? auto-upgrade's
 *  defaultConfirmGlobalPrefix, the gate the background upgrade applies before
 *  it spawns: false only when the RESOLVED entrypoint earned global-npm from
 *  the unanchored `npm` / `bin` directory-name markers and no yaw-mcp bin shim
 *  sits in the prefix root. Dynamic import for the same cycle reason as
 *  defaultRunningPrefix. Not skipped under a test harness: it only reads the
 *  filesystem, and fixture paths that do not resolve answer true. */
async function defaultConfirmGlobalPrefix(argvPath: string | undefined, prefix: string): Promise<boolean> {
  const { defaultConfirmGlobalPrefix: confirm } = await import("./auto-upgrade.js");
  return confirm(argvPath, prefix);
}

/** The lock a global-npm `--run` takes in the running install's prefix before
 *  it spawns `npm install -g`. auto-upgrade's acquireUpgradeLock under its
 *  default name, so this command contends with the background self-upgrade
 *  on the SAME file. (Not with sidecar-refresh: it takes its own lock in the
 *  sidecars root, a different directory and so a different file, and nothing
 *  serializes an `upgrade --run` against a sidecar install.) Two npm reify
 *  passes into one prefix retire and extract the
 *  same package dir concurrently, and until this lock existed `upgrade --run`
 *  was the one writer of that tree that never took it. Dynamic import for the
 *  same cycle reason as defaultRunningPrefix. Auto-skips under a test harness
 *  (a no-op release, never contention): the fixtures' prefixes are fictional,
 *  and a real lockfile under one of them is a side effect on the machine.
 *  Tests inject opts.acquireLock. */
async function defaultAcquireLock(prefixDir: string): Promise<(() => void) | null> {
  if (isTestSandbox()) return () => {};
  const { acquireUpgradeLock } = await import("./auto-upgrade.js");
  return acquireUpgradeLock(prefixDir);
}

/** Path of the lock defaultAcquireLock takes, for the "someone else holds it"
 *  message: the one thing an operator can do with a refused run is look at
 *  the file (and its pid). Mirrors sidecars-cmd's locked message. */
async function upgradeLockPath(prefixDir: string): Promise<string> {
  const { UPGRADE_LOCK_NAME } = await import("./auto-upgrade.js");
  return join(prefixDir, UPGRADE_LOCK_NAME);
}

/** The inspection of Yaw Terminal's bundled-copy pin (bundled-pin.ts): valid,
 *  absent, or invalid with the reason. Dynamic import: bundled-pin.ts
 *  statically imports this module. Auto-skips under a test harness inside
 *  defaultInspectBundledPin; tests inject opts.bundledPinInspection (or
 *  opts.bundledPin). */
async function defaultBundledPinInspection(): Promise<BundledPinInspection> {
  const { defaultInspectBundledPin } = await import("./bundled-pin.js");
  return defaultInspectBundledPin();
}

async function defaultSpawn(cmd: string, args: string[], cwd?: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: "inherit",
      shell: process.platform === "win32",
      cwd,
      // yaw-mcp's own secrets stay out of the install: npm runs every
      // dependency's pre/postinstall with this env, and a passphrase parked
      // in yaw-mcp's env block (where README says to put it) must not reach
      // them. See internal-secret-env.ts.
      env: stripInternalSecretsFromEnv(process.env),
    });
    child.on("close", (code) => resolve(typeof code === "number" ? code : 1));
    child.on("error", () => resolve(1));
  });
}

/** True when this process is a Single Executable Application (Node SEA)
 *  blob -- i.e. yaw-mcp was compiled into a standalone binary. Two cheap
 *  gates first so ordinary `node script.js` runs skip the node:sea import
 *  entirely (a micro-optimization, not a correctness guard -- node:sea does
 *  not warn on Node >= 21): a SEA's execPath is the app binary, never `node`,
 *  and Electron-as-node is never a SEA. node:sea exists only on Node >= 20.12
 *  and isSea() is true only inside a SEA, so a missing module or a thrown call
 *  both mean "not a binary". */
export async function detectSea(): Promise<boolean> {
  if (process.env.ELECTRON_RUN_AS_NODE) return false;
  const exe = process.execPath.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (exe === "node" || exe === "node.exe") return false;
  try {
    const sea = (await import("node:sea")) as { isSea?: () => boolean };
    return typeof sea.isSea === "function" && sea.isSea() === true;
  } catch {
    return false;
  }
}

export async function runUpgrade(opts: UpgradeCommandOptions = {}): Promise<UpgradeCommandResult> {
  const write = opts.out ?? createStreamWriter(process.stdout);
  const writeErr = opts.err ?? createStreamWriter(process.stderr);
  const lines: string[] = [];
  const print = (s = ""): void => {
    lines.push(s);
    write(`${s}\n`);
  };
  const printErr = (s: string): void => {
    lines.push(s);
    writeErr(`${s}\n`);
  };

  // The DEFAULT registry probe is off under a test harness (isTestSandbox),
  // like every other default this command runs (`npm prefix -g`, `oam
  // --version`) and as `yaw-mcp --help` says of VITEST: a stale global copy
  // spawned by some other package's test run must not reach the network. An
  // injected `fetchLatest` always runs, which is how the tests reach the
  // real paths. Null reads as "registry unreachable", the offline answer.
  const fetcher = opts.fetchLatest ?? (isTestSandbox() ? async () => null : fetchLatestVersion);
  const current = opts.currentVersion ?? readCurrentVersion();
  const argvPath = opts.argvPath ?? process.argv[1];
  // A standalone SEA binary has no package manager and no script path in
  // argv[1] (it'd be the first user arg), so path-based detection would
  // mislabel it `unknown` and suggest a bogus `npm install -g`. Detect the
  // SEA blob first and short-circuit to the binary method.
  const sea = opts.isSea ? opts.isSea() : await detectSea();
  const realpath = opts.realpath ?? realpathSync;
  const method = sea
    ? "binary"
    : await refineInstallMethod(detectInstallMethod(argvPath, realpath), argvPath, opts.npmPrefix);

  let latest: string | null;
  try {
    latest = await fetcher();
  } catch {
    latest = null;
  }

  // On a Yaw Terminal machine a GLOBAL install is aligned to the version Yaw
  // bundles, not moved to npm's latest: Yaw keeps the two copies on one
  // version, and an `@latest` install here would only be reverted at its next
  // launch. Read for --latest too, so that run can say so. Every other method
  // ignores the pin -- npx and project copies are not the global CLI.
  let pin: BundledPin | null = null;
  // Why a pin file that EXISTS is not in use (bad JSON, a newer schema, a dead
  // entry, ...), or null. The fallback to `@latest` stands -- failing open is
  // the pin's design -- but it is said out loud: where Yaw Terminal is still
  // installed it reverts that `@latest` install at its next launch, and
  // without the note only `doctor` explained why.
  let pinIgnored: string | null = null;
  let pinIgnoredNote: string | null = null;
  if (GLOBAL_UPGRADE_METHODS.includes(method)) {
    if (opts.bundledPin) {
      pin = await opts.bundledPin();
    } else {
      const inspection = await (opts.bundledPinInspection ?? defaultBundledPinInspection)();
      if (inspection.state === "valid") {
        pin = inspection.pin;
      } else if (inspection.state === "invalid") {
        pinIgnored = inspection.reason;
        pinIgnoredNote = `Note: found Yaw Terminal's bundled pin (${inspection.pinPath}) but ignored it -- ${inspection.reason}. Targeting npm's latest instead.`;
      }
    }
  }
  const plan = buildUpgradePlan({ current, latest, method, bundled: opts.latest ? null : (pin?.version ?? null) });
  // The version a run moves this copy to, and the spec that names it.
  const bundled = plan.bundled;
  const target = bundled ?? latest;
  const packageSpec = (bundled === null ? null : exactPackageSpec(bundled)) ?? UPGRADE_PACKAGE_SPEC;
  // What a pin-aware run prints about the two copies, after the version lines.
  const pinLines: string[] = [];
  if (pin !== null && bundled !== null) {
    pinLines.push(`Bundled: ${pin.version} (Yaw Terminal's copy, ${pin.packageDir})`);
  } else if (pin !== null && opts.latest) {
    pinLines.push(
      `Note: --latest targets npm's latest over the version Yaw Terminal bundles (${pin.version}); Yaw Terminal realigns this copy to ${pin.version} on its next launch unless its global-sync setting is off.`,
    );
  } else if (pinIgnoredNote !== null) {
    pinLines.push(pinIgnoredNote);
  }

  // For global-npm, pin the install to the prefix the RUNNING copy lives
  // under -- the same `--prefix` auto-upgrade passes (maybeAutoUpgrade in
  // auto-upgrade.ts). A bare `npm install -g` writes into whatever
  // `npm prefix -g` resolves, which can be a DIFFERENT tree than the one the
  // client spawned us from (multiple Node versions, custom NPM_CONFIG_PREFIX,
  // Yaw Terminal's bundled Node); the child then exits 0, we print
  // "OK: Upgraded", and the running copy stays stale.
  //
  // Computed BEFORE the --json and offline returns on purpose: the walk is
  // filesystem-only (a realpath of argv[1]), so offline can afford it, and
  // both paths hand out a command the user will run later -- a bare `-g`
  // there would re-open the exact wrong-tree hazard `--prefix` closes.
  //
  // Two quotings of one value, and they must drop together:
  //   - globalPrefixArg is the SPAWN argv form. defaultSpawn runs shell:true
  //     on win32, where argv is joined unquoted, so the arg carries its own
  //     quotes there; POSIX spawns without a shell and needs the raw path.
  //     An unquotable prefix drops `--prefix` entirely (npm's own resolution
  //     is the worse-but-safe fallback -- same policy as auto-upgrade).
  //   - suggestedCommand is the PRINTED, paste-safe form: on POSIX a prefix
  //     with a space must be single-quoted for the user's shell even though
  //     the spawn argv stays raw (see quoteArgForDisplay in auto-upgrade.ts).
  let globalPrefixArg: string | null = null;
  let suggestedCommand = plan.command;
  // The RAW prefix outlives this block: the --run path below locks it.
  let rawPrefix: string | null = null;
  // Set when the running prefix was refused as a possible project tree; the
  // prose paths print it so the user knows why the command has no --prefix.
  let prefixRefusedNote: string | null = null;
  if (method === "global-npm") {
    rawPrefix = await (opts.runningPrefix ?? defaultRunningPrefix)(argvPath);
    // The `npm` and `bin` markers classify on a directory NAME alone, so a
    // project directory called `npm` or `bin` holding
    // node_modules/@yawlabs/mcp reads as global-npm and rawPrefix is that
    // project directory. Same gate as the background upgrade
    // (maybeAutoUpgrade): require the bin shim npm writes into a real global
    // prefix root. Without it, drop the prefix -- the printed command and the
    // --run spawn both fall back to the plain `npm install -g`, the same
    // command an unresolvable prefix already gets, which installs into npm's
    // own global prefix and never into the project tree.
    if (rawPrefix !== null && !(await (opts.confirmGlobalPrefix ?? defaultConfirmGlobalPrefix)(argvPath, rawPrefix))) {
      // The command printed below does NOT update this copy, so the note has
      // to carry the two manual remedies: which one applies is something only
      // the user knows (is <dir> a global prefix or a project?). The reason
      // and the remedies are the background upgrader's own wording
      // (auto-upgrade's PREFIX_REFUSED_REASON / prefixRefusedRemedies).
      const { PREFIX_REFUSED_REASON, prefixRefusedRemedies } = await import("./auto-upgrade.js");
      prefixRefusedNote =
        `Note: not pinning --prefix ${rawPrefix}: ${PREFIX_REFUSED_REASON}. ` +
        `The command below installs into npm's own global prefix and does NOT update the copy at ${rawPrefix}. ` +
        prefixRefusedRemedies(rawPrefix, opts.platform);
      rawPrefix = null;
    }
    if (rawPrefix !== null) {
      const { quoteArgForDisplay, quoteShellArgIfNeeded } = await import("./auto-upgrade.js");
      // opts.platform threads through to BOTH quoters: only win32 can refuse a
      // prefix, so a POSIX test runner has no other way to reach the
      // drop-the-prefix branch below.
      const spawnForm = quoteShellArgIfNeeded(rawPrefix, opts.platform);
      const displayForm = quoteArgForDisplay(rawPrefix, opts.platform);
      // The two fail together today (win32 shares one implementation; POSIX
      // display quoting is total) -- requiring both keeps the spawned argv
      // and every printed suggestion from ever disagreeing.
      if (spawnForm !== null && displayForm !== null) {
        globalPrefixArg = spawnForm;
        // Derived from the same table the spawn argv comes from, so the
        // printed suggestion and the --json `command` cannot say a different
        // package spec than `--run` spawns (this was the one hand-spelled
        // copy left after UPGRADE_COMMANDS became the single source).
        const spec = upgradeSpawnSpec("global-npm", displayForm, packageSpec);
        suggestedCommand = spec === null ? null : [spec.cmd, ...spec.args].join(" ");
      }
    }
  }

  // The directory a local-node-modules command has to run IN. Computed here,
  // above the --json and offline returns, for the same reason globalPrefixArg
  // is: the walk is a pure string operation on argv[1], and every one of those
  // paths hands the user a command to run LATER. A cwd-less
  // `npm install @yawlabs/mcp@latest` run from the wrong directory does not
  // upgrade the tree -- it writes a stray package.json + node_modules wherever
  // it landed and leaves the stale copy in place.
  const installRoot = method === "local-node-modules" ? localInstallRoot(argvPath, realpath) : null;

  if (opts.json) {
    // The snapshot's command is the same one `--run` would spawn: the
    // prefixed form when the running copy's prefix was confirmed, so scripts
    // and humans act on what `--run` performs (see the pinning note above).
    // When that prefix was REFUSED it is the plain `npm install -g ...`, which
    // may not update the running copy, and prefixRefusedNote -- printed on the
    // prose paths only -- does not reach this snapshot. `cwd` is the
    // other half of that promise for local installs -- a script that runs
    // `command` from its own working directory needs to be told it must chdir.
    // `bundledPinIgnored` is the prose Note's reason: without it, `bundled:
    // null` on a machine with a damaged pin reads the same as no Yaw Terminal.
    print(
      JSON.stringify({ ...plan, command: suggestedCommand, cwd: installRoot, bundledPinIgnored: pinIgnored }, null, 2),
    );
    // --json is a REPORT-ONLY snapshot: it never spawns, even with --run. The
    // exit code therefore keys on staleness alone. It used to key on
    // `plan.stale && !opts.run`, which made `--json --run` on a stale install
    // exit 0 having installed nothing -- so a script that added --json purely
    // to parse the output lost BOTH the upgrade and the non-zero signal that
    // one was needed. Stale is stale regardless of --run.
    return { exitCode: plan.stale ? 1 : 0, lines };
  }

  // Offline or registry unreachable -- still useful to print the method +
  // suggested command so the user can run it when they're back online. Not
  // when the target is the bundled version: that answer is local, so the
  // verdict below needs no registry (only the install itself does).
  if (latest === null && bundled === null) {
    print("yaw-mcp upgrade: couldn't reach the npm registry (offline? firewall?).");
    // pinLines is not printed on this path, and the command below is the
    // `@latest` one a usable pin would have replaced.
    if (pinIgnoredNote !== null) print(pinIgnoredNote);
    if (suggestedCommand) {
      if (prefixRefusedNote) print(prefixRefusedNote);
      print("When you're back online, run:");
      print("");
      // Same `in <root>:` header the online exit-1 path prints: the command is
      // the one the user will paste later, and for a local install it is only
      // correct from the tree root.
      if (installRoot) {
        print(`in ${installRoot}:`);
      }
      print(`  ${suggestedCommand}`);
    } else if (method === "bundled-app") {
      print("This copy of yaw-mcp ships inside Yaw Terminal and updates with the app -- nothing to run.");
    } else if (method === "binary") {
      print(`yaw-mcp is a standalone binary; ${BINARY_RETIRED_HINT}`);
    } else {
      print("Your install uses `npx -y` -- just restart the MCP client when you're back online.");
      print(NPX_LATEST_CAVEAT);
    }
    // The oam floor probe is LOCAL (`oam --version`); an unreachable npm
    // registry says nothing about it. Skipping the note here used to hide the
    // below-floor state from precisely the user who cannot fix the other half
    // right now -- and their sidecars are already falling back to node.
    for (const line of await oamFloorLines(opts.oamProbe)) print(line);
    return { exitCode: 0, lines };
  }

  print(`Current: ${current}`);
  print(`Latest:  ${latest ?? "unknown (couldn't reach the npm registry)"}`);
  for (const line of pinLines) print(line);
  print(`Install: ${method}`);
  // Printed for both the stale and up-to-date paths: "nothing to do" about
  // yaw-mcp itself is exactly when a below-floor oam would otherwise go unsaid.
  for (const line of await oamFloorLines(opts.oamProbe)) print(line);

  const bare = (s: string): string => (s.startsWith("v") ? s.slice(1) : s);
  if (!plan.stale) {
    print("");
    if (current === "dev") {
      // buildUpgradePlan never calls "dev" stale -- it is no version at all, so
      // nothing can be compared -- but that is UNKNOWN staleness, and saying
      // "latest" here told an unbuilt checkout it was current. Exit 0 stays:
      // there is still nothing this command can run.
      print("This copy is an unbuilt source checkout (version: dev), so it cannot be compared with a release.");
      print("To update a checkout, run:");
      print("");
      print(`  ${DEV_CHECKOUT_COMMAND}`);
    } else if (bundled !== null) {
      print(`OK: This copy matches the yaw-mcp Yaw Terminal bundles (${bundled}) -- nothing to do.`);
      // "global X vs bundled Y" is the whole answer even when npm has moved on:
      // say why this command does not offer the newer release.
      if (latest !== null && compareVersions(bundled, bare(latest)) < 0) {
        print(
          `npm has ${latest}, but Yaw Terminal keeps this copy at its bundled version. Update Yaw Terminal to move both, or run \`yaw-mcp upgrade --run --latest\` (Yaw Terminal realigns it on its next launch unless its global-sync setting is off).`,
        );
      }
    } else {
      print("OK: You're on the latest version -- nothing to do.");
    }
    return { exitCode: 0, lines };
  }

  print("");
  // Aligning to the bundled version moves a copy that is AHEAD of it down; the
  // `--run` offer below names the same direction this sentence does.
  const ahead = bundled !== null && compareVersions(bare(current), bundled) > 0;
  if (bundled !== null) {
    print(
      `This global copy (${current}) differs from the one Yaw Terminal bundles (${bundled}), and Yaw Terminal keeps the two on one version -- so the command below ${ahead ? "downgrades" : "upgrades"} it to ${bundled}. Pass --latest for npm's latest instead.`,
    );
    print("");
  }
  // ASCII punctuation in every printed line: these go straight to the user's
  // terminal, where a Unicode dash renders as mojibake under a Windows console
  // codepage and then travels, mangled, into bug reports.
  if (method === "npx") {
    print("Your install uses `npx -y` -- restart the MCP client and it will fetch the new version.");
    print(NPX_LATEST_CAVEAT);
    return { exitCode: 0, lines };
  }

  if (method === "bundled-app") {
    print("This copy of yaw-mcp ships inside Yaw Terminal and updates with the app --");
    print("there is nothing to run here. Update Yaw Terminal to get the new version.");
    return { exitCode: 0, lines };
  }

  if (method === "binary") {
    // One stream per exit code, matching the dev-checkout / unknown refusal
    // below: a --run that REFUSES (exit 2) reports on stderr, while the
    // informational exit-1 listing stays on stdout. These are the same
    // documented exit-2 class, and a script redirecting one stream to catch the
    // refusal must not have to know which non-runnable method it happened to
    // hit.
    const emit = opts.run ? printErr : print;
    emit("yaw-mcp is running as a standalone binary -- manual upgrade required.");
    emit(`There's no package manager to upgrade it, and \`--run\` can't automate this: ${BINARY_RETIRED_HINT}`);
    // 1->2 scripting trap (see the "SCRIPTING TRAP" note in the file header):
    // plain `upgrade` returns 1, but `--run` returns 2 because a binary can
    // never be auto-run. The message above states "manual upgrade required"
    // so scripts don't blindly retry with --run. The exit-code contract is
    // intentionally unchanged.
    return { exitCode: opts.run ? 2 : 1, lines };
  }

  // Auto-runnable methods spawn the OWNING tool with whitelisted args for
  // exactly our package: npm for global/local npm trees, pnpm/bun for
  // their global stores. dev-checkout stays manual -- the user owns that
  // tree and the right command depends on their setup. unknown stays
  // manual because we don't know which install we'd be mutating.
  // One whitelist for every spawn surface: UPGRADE_COMMANDS. The `--prefix`
  // arg rides in only for global-npm, and only when it survived quoting.
  const spec = upgradeSpawnSpec(method, globalPrefixArg, packageSpec);
  // The `installRoot !== null` guard refuses rather than spawn with no cwd
  // (which would install into the process cwd and leave the stale copy put).
  // localInstallRoot resolves an out-of-tree bin shim through its realpath, so
  // the guard fires only when neither argv[1] nor its realpath yields a root:
  // the realpath failing between the two walks, or a node_modules at the
  // filesystem root (index 0). Either way --run exits 2 like any other
  // non-runnable install, and the listing prints no `in <root>:` line.
  const runSpec: { cmd: string; args: string[]; cwd?: string } | null =
    spec === null
      ? null
      : method === "local-node-modules"
        ? installRoot !== null
          ? { ...spec, cwd: installRoot }
          : null
        : spec;
  // Print the line we actually spawn, in its paste-safe display form: once
  // `--prefix` is in the argv, a bare `npm install -g` would promise a
  // different install than --run performs -- and "run it yourself" must
  // suggest the same command, or the manual path keeps the silent wrong-tree
  // hazard --prefix exists to close. For global-npm that is suggestedCommand
  // (the spawn argv with the prefix display-quoted, so a POSIX path with a
  // space pastes as one token); for every other runSpec the argv join IS
  // plan.command, no arg of which ever needs quoting.
  const commandLine =
    method === "global-npm" ? suggestedCommand : runSpec ? [runSpec.cmd, ...runSpec.args].join(" ") : plan.command;

  if (prefixRefusedNote) {
    print(prefixRefusedNote);
    print("");
  }

  if (!opts.run) {
    if (runSpec) {
      print(`Run \`yaw-mcp upgrade --run\` to ${ahead ? "downgrade" : "upgrade"} in place, or run it yourself:`);
    } else {
      // Non-runnable method (dev-checkout / unknown): manual upgrade required.
      // 1->2 scripting trap -- see the file-header "SCRIPTING TRAP" note: this
      // returns 1 here, but `--run` returns 2 below, never 0. Don't promise
      // --run will fix it.
      print("Manual upgrade required (--run can't safely automate this install method). Run it yourself:");
    }
    print("");
    if (installRoot) {
      print(`in ${installRoot}:`);
    }
    print(`  ${commandLine}`);
    return { exitCode: 1, lines };
  }

  // --run: attempt the upgrade. Only whitelisted commands -- never
  // pass arbitrary user input into a shell.
  if (!runSpec) {
    // Non-runnable method reached via --run: manual upgrade required. This is
    // the exit-2 half of the documented 1->2 scripting trap (file-header note).
    printErr(
      `yaw-mcp upgrade --run: a "${method}" install can't be upgraded automatically (manual upgrade required). Run it yourself:`,
    );
    printErr("");
    printErr(`  ${commandLine}`);
    return { exitCode: 2, lines };
  }

  // Serialize against the OTHER writers of a global-npm prefix -- the
  // background self-upgrade every `serve` may start (maybeAutoUpgrade), and a
  // second `upgrade --run` in another terminal -- before spawning. Both of
  // those take acquireUpgradeLock in the running prefix; this command did
  // not, so it was the one `npm install -g` into that tree that could land
  // beside another. Only when the prefix is known: without one the spawn
  // carries no `--prefix` and npm writes into its own, which no detected lock
  // directory names (auto-upgrade's "where we WOULD install" note). Null is a
  // live holder: say so and stop -- the install the holder is running is the
  // one this command would have run, and a retry once it finishes is cheap.
  // Exit 3, the "attempted and did not install" code (see the header).
  let releaseLock: (() => void) | null = null;
  if (method === "global-npm" && rawPrefix !== null) {
    releaseLock = await (opts.acquireLock ?? defaultAcquireLock)(rawPrefix);
    if (releaseLock === null) {
      printErr(
        `yaw-mcp upgrade --run: another yaw-mcp process is upgrading this install (lock: ${await upgradeLockPath(rawPrefix)}); try again once it finishes.`,
      );
      return { exitCode: 3, lines };
    }
  }

  const runner = opts.spawnImpl ?? defaultSpawn;
  if (runSpec.cwd) {
    print(`Running in ${runSpec.cwd}:`);
  } else {
    print("Running:");
  }
  print(`  ${commandLine}`);
  print("");
  let code: number;
  try {
    code = await runner(runSpec.cmd, runSpec.args, runSpec.cwd);
  } finally {
    // Released on EVERY way out of the spawn -- a non-zero child, a runner
    // that throws -- or the next `serve` reads this prefix as locked for the
    // whole stale window over a failure already reported here. The post-run
    // version check below needs no lock: it only reads.
    releaseLock?.();
  }
  if (code === 0) {
    print("");
    print(
      bundled !== null
        ? `OK: Aligned @yawlabs/mcp to ${bundled}, the version Yaw Terminal bundles`
        : `OK: Upgraded @yawlabs/mcp to ${target}`,
    );
    // The child succeeded, but did the RUNNING copy move? Re-read the version
    // of the package directory argv[1] was loaded from. A copy still on the
    // old version means the install landed in another tree -- a global prefix
    // `--prefix` could not pin, or a copy nested under another package's
    // node_modules, where localInstallRoot's first-segment rule installs a new
    // top-level dependency and leaves the nested copy alone -- and "OK:
    // Upgraded" on its own would have been the silent wrong-tree upgrade the
    // prefix machinery exists to prevent. Advisory: stderr, exit code
    // unchanged (see the header). Unreadable means unverifiable, and
    // unverifiable stays quiet rather than crying wolf.
    const pkgDir = runningPackageDir(argvPath, realpath);
    const running = pkgDir === null ? null : await (opts.installedVersion ?? defaultInstalledVersion)(pkgDir);
    // OLDER than the fetched latest, not merely different: `latest` was
    // fetched before the child ran and `@latest` resolves the dist-tag at
    // install time, so a copy that comes back NEWER than the pre-install fetch
    // landed exactly where it should and is not the wrong-tree case.
    // Against the bundled version the copy must land EXACTLY on it (it may be
    // a downgrade, so "not older" proves nothing); against latest, see above.
    // compareVersions answers 0 for an unparseable `running` (a package.json
    // whose version is not semver), so the warning is silently SKIPPED for
    // that copy. Safe direction for an advisory: an unverifiable on-disk
    // version is not evidence of a wrong-tree install, and crying wolf here
    // would send the user to upgrade a tree that may already be current.
    // buildUpgradePlan documents the same choice for the staleness verdict.
    const missed =
      running !== null &&
      (bundled !== null
        ? compareVersions(bare(running), bundled) !== 0
        : target !== null && compareVersions(bare(running), bare(target)) < 0);
    if (missed) {
      printErr("");
      printErr(`WARNING: the copy this command ran from still reports ${running}, not ${target}:`);
      printErr(`  ${pkgDir}`);
      printErr(
        "The install landed in a different tree, so your MCP client keeps spawning the old version until that tree is upgraded too (for a copy nested under another package's node_modules, upgrade the package that pins it).",
      );
    }
    return { exitCode: 0, lines };
  }
  printErr(`yaw-mcp upgrade: ${runSpec.cmd} exited ${code}. Try running the command yourself:`);
  printErr("");
  // The child ran with cwd=installRoot; a retry the user types by hand has to
  // start from the same directory or it installs into whatever they were in.
  if (installRoot) {
    printErr(`in ${installRoot}:`);
  }
  printErr(`  ${commandLine}`);
  if (bundled !== null) {
    // The retry above is the same exact-version install, and nothing checked
    // that version against the registry: if it is not published there, the
    // retry fails the same way. Name the two ways out.
    printErr("");
    printErr(
      `${bundled} is the version Yaw Terminal bundles; it may not be on npm, or not on the registry mirror this machine uses. If the install keeps failing, run \`yaw-mcp upgrade --run --latest\` for npm's latest instead, or update Yaw Terminal.`,
    );
  }
  return { exitCode: 3, lines };
}

/** Read the version tsup inlines at build time; falls back to "dev"
 *  for unbuilt runs. tsup substitutes the bare `__VERSION__`
 *  identifier; a property access (e.g. `globalThis.__VERSION__`)
 *  isn't replaced, which left the shipped bundle reporting "dev". */
function readCurrentVersion(): string {
  return typeof __VERSION__ !== "undefined" ? __VERSION__ : "dev";
}
