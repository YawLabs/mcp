// Host an MCP sidecar on the oam runtime (https://oamjs.org) instead of
// node/npx. This is the spawn-rewrite half of "run Yaw's MCP sidecars on oam":
// connectToUpstream() applies it after resolveUvSpawn (upstream.ts) for every
// server that has not opted out -- oam is the default when it is installed and
// meets MIN_OAM_VERSION (see default-runtime.ts for the resolution order).
//
// It is deliberately conservative -- a pure optimization, never a correctness
// dependency. It rewrites only Node-based launches and falls back to the
// original node/npx command whenever oam can't host the server:
//   * oam isn't installed (no `oam` on PATH / OAM_BIN)        -> Node
//   * the command isn't Node-based (uv/uvx/docker/python/...) -> unchanged
//   * a node flag ahead of the entry is off the allowlist     -> Node
//     or spaced (--report-on-process-timeout, --inspect,
//     `--max-old-space-size 4096`: see scanNodeLaunchFlags);
//     allowlisted flags (--max-old-space-size=4096, ...) ride
//     onto `oam run` instead, ahead of the entry
//   * a flag other than -y/--yes comes before the npx spec    -> npx (Node)
//     (--package, -p, --node-options, ...: yaw-mcp does not parse them)
//   * an npx package can't be resolved on disk                -> npx (Node)
//     (oam run needs a real entry; it can't reproduce npx's fetch-on-demand)
//   * the npx spec is a git/path spec, not a registry package -> npx (Node)
//   * the npx spec pins an exact version no on-disk copy      -> npx (Node)
//     declares (npx honours the pin; `oam run <entry>` cannot)
//   * the npx spec is a version range (`^1.2.3`, `1.x`, ...)  -> npx (Node)
//     whatever copy is on disk (yaw-mcp carries no range evaluator)
//
// Compat note: oam is the DEFAULT for every node/npx sidecar (see
// default-runtime.ts), not an opt-in tier -- that changed in #99, and this note
// described the opt-in model for two releases after it.
//
// MEASURED: the SDK-hosting mechanism check -- a stdio
// @modelcontextprotocol/server server, hosted on `oam run`, completes both
// protocol eras, each on a fresh process: 2025-11-25 (initialize + tools/list +
// tools/call) and 2026-07-28 (server/discover + tools/list + tools/call) --
// is now `npm run verify:oam-floor` (scripts/verify-oam-floor.mjs): release.sh
// runs it in step 1 against this machine's oam, and `--raise` is the only
// thing that moves MIN_OAM_VERSION, so every floor from here on has that
// check behind it by construction (0.16.3 itself: 2026-09-21, on the
// verifier's first run). Before that the check was re-run by hand against
// 0.13.0 on 2026-09-02 and carried forward, not re-measured, across the
// 0.13.1 -> 0.16.3 moves release.sh made on its own. The full per-server
// matrix below was last run against 0.11.0 on 2026-08-22 (first 0.9.0 on
// 2026-08-08), and nothing in THIS repo re-runs it. oam's own release gate
// does, per oam release: its scripts/mcp-sidecar-matrix.mjs reproduces this
// rewrite (`npx [-y] <pkg> [...rest]` -> `oam run <resolved bin> [-- ...rest]`,
// the bin read from the package's own package.json) and, for each sidecar in
// it, runs initialize, tools/list and a real tool call on oam and again on a
// node control; oam's scripts/release-local.sh runs that against the freshly
// built native (Windows arm64) release asset before `gh release create`, a
// failure on oam that the node control does not reproduce stops that release,
// and a run that cannot answer for a sidecar (an install failure, a broken
// upstream, a missing fixture) only warns. What the 0.11.0 run here measured:
// the pure-JS/SDK tier (memory, tailscale, lemonsqueezy, redis, postgres,
// ctxlint) completes an MCP initialize handshake hosted on oam, AND so do both
// bundled-browser servers -- @modelcontextprotocol/server-puppeteer and
// @playwright/mcp each launched a real Chromium and served a real
// tools/call navigate on oam, matching the node control. An earlier note here
// called bundled browsers "not oam-hostable yet"; that was true and is no
// longer. oam 0.9.0 is what changed it: before that release `child_process`
// ignored `stdio` entirely ('inherit'/'ignore' both behaved as 'pipe'), which
// is precisely the npm bin-shim shape every sidecar launches through -- they
// booted and then sat mute forever while the launcher reported success.
// MIN_OAM_VERSION gates that fix in, so a machine below the floor gets node.
//
// @playwright/mcp with --isolated is hostable from oam 0.18.0. In that mode
// every browser tool dials playwright-core's BrowserServer over a local pipe
// (a Windows named pipe, a Unix-domain socket elsewhere), and until 0.18.0 oam
// had no client for one: up to 0.16.2 it dialled host:port instead, a844903
// (first in 0.16.3) replaced that silent misconnect with
// ERR_FEATURE_UNAVAILABLE_ON_PLATFORM, and either way the server booted,
// listed its tools and failed every browser call (measured here on Windows).
// oam #219 (first in 0.18.0) added net.connect({path}) and the
// http.request({socketPath}) that rides on it, and MIN_OAM_VERSION gates that
// in, so a machine below the floor gets node. The 0.11.0 run here never
// covered this mode and this repo has not re-measured it; the coverage is
// oam's gate's, whose matrix has a `pw-isolated` row from v0.18.0 that runs
// browser_navigate with --isolated on oam and on a node control. oam still
// refuses a TLS client over a pipe (tls.connect({path}), an https socketPath).
// Its tls/http/https/http2 servers can listen(path) on one from 0.19.0 (#313).
// The --isolated dial uses neither.
//
// Native addons: oam refuses to dlopen a .node addon by default, throwing a
// CATCHABLE error with code OAM-NATIVE0001 (OAM_ENABLE_NATIVE_ADDONS=1 opts
// into oam's alpha N-API support). The refusal is designed to be catchable so
// the universal `try { require(native) } catch { pure-JS fallback }` pattern
// keeps working, and oam deliberately omits `process.versions.modules`/`napi`
// so addon loaders do not try in the first place.
//
// This does NOT break ssh2. MEASURED against oam 0.11.0 on 2026-08-22: with a
// compiled sshcrypto.node present on disk, ssh2 loads and its Client and kex
// layers work identically to the node control -- its binding require is
// try/catch-wrapped, so it degrades to the pure-JS cipher path. Client and kex
// were last exercised there; the newer measurement is a boot only: on
// 2026-09-21 @yawlabs/ssh-mcp 0.17.0, which imports ssh2 at startup with
// sshcrypto.node on disk, completed initialize + tools/list (21 tools) on oam
// 0.16.3 and on a 0.16.4 debug build. The addon is refused; the sidecar is
// not. Note OAM_ENABLE_NATIVE_ADDONS=1 would not even help there: that addon
// is NAN/node-gyp, and the alpha loader rejects it with
// "napi_register_module_v1 missing".
//
// The residual risk is narrower than "native addons are broken": a package that
// requires a .node with NO fallback, LAZILY at first tool call, would fail past
// the boot-scoped downgrade below. That case is untested.
//
// Boot failures ARE recovered: connectToUpstream respawns once on the original
// node/npx command when an oam-hosted child fails the connect handshake or dies
// during the initial capability fetch (see upstream.ts). There is still no
// auto-fallback after a healthy boot.

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { killAndDetach } from "./bounded-child.js";
// npxCliCandidates only -- the npm npx-cli.js layout, shared with the
// compliance suite's own npx fallback so the two resolve the same file.
import { npxCliCandidates } from "./compliance-cmd.js";
import { CURRENT_OS, type InstallOS } from "./install-targets.js";
import { stripInternalSecretsFromEnv } from "./internal-secret-env.js";
import { log } from "./logger.js";
import { oamBinaryIdentity, readOamVerdict, writeOamVerdict } from "./oam-verdict-cache.js";
import { sidecarsNodeModules } from "./paths.js";
import { isEphemeralMountPath, type StableSpellingDeps, stableSpellingOf } from "./stable-entry.js";

/**
 * Strip an npm version/tag suffix from a package spec:
 *   "@yawlabs/x-mcp@latest" -> "@yawlabs/x-mcp"
 *   "server-memory@1.2.3"   -> "server-memory"
 *   "@scope/name"           -> "@scope/name"
 */
export function packageName(spec: string): string {
  // For a scoped package the leading "@" is part of the name; the version
  // separator is the SECOND "@".
  const start = spec.startsWith("@") ? 1 : 0;
  const at = spec.indexOf("@", start);
  return at === -1 ? spec : spec.slice(0, at);
}

/** The `@suffix` of a package spec ("pkg@1.2.3" -> "1.2.3"), or null when the
 *  spec carries none. The mirror of packageName, cutting at the same "@". */
function specSuffix(spec: string): string | null {
  const start = spec.startsWith("@") ? 1 : 0;
  const at = spec.indexOf("@", start);
  return at === -1 ? null : spec.slice(at + 1);
}

/** The version grammar, written ONCE: x.y.z, an optional `-prerelease` and an
 *  optional `+build`, each a dot-separated list of non-empty identifiers.
 *  Groups 1-3 are the release triple and group 4 the prerelease. Three
 *  patterns are derived from it and differ only in anchoring -- they used to
 *  be three hand-written copies, and the capturing one had drifted to a looser
 *  prerelease class that took `rc..1` as a prerelease. */
const SEMVER_IDENTIFIERS = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
const SEMVER_SOURCE = `(\\d+)\\.(\\d+)\\.(\\d+)(?:-(${SEMVER_IDENTIFIERS}))?(?:\\+${SEMVER_IDENTIFIERS})?`;

/** A single exact version, anchored -- `1.2.3`, `1.2.3-rc.1`, `1.2.3+build`.
 *  Deliberately NOT tolerant of a leading "v": npm accepts `pkg@v1.2.3`, but
 *  the version a package.json DECLARES never carries one, so treating it as
 *  exact would mean normalising before comparing. It falls into "range" below,
 *  which stays on npx -- the safe answer for a spec we can't verify. */
const EXACT_VERSION = new RegExp(`^${SEMVER_SOURCE}$`);
/** The first version anywhere in free text (parseOamVersion). */
const VERSION_IN_TEXT = new RegExp(SEMVER_SOURCE);
/** A version the string OPENS with, whatever follows it (parseSemver). */
const LEADING_VERSION = new RegExp(`^${SEMVER_SOURCE}`);

/**
 * What an npx spec's version suffix asks for. Three answers, because the
 * rewrite can honour only one of them:
 *
 *   "any"   -- no suffix, or a dist-tag (`@latest`, `@next`, `@beta`). npx
 *              would re-resolve the tag against the registry; the newest copy
 *              on disk is the closest available answer, and notePinnedSidecar
 *              reports which one won. This is the everyday case.
 *   "exact" -- one version. The resolved copy must DECLARE it, or the rewrite
 *              stays on npx: `oam run <entry>` runs whatever is at that path,
 *              so a version-agnostic lookup would silently host a different
 *              build than the config asked for. buildLaunchEntry refuses the
 *              oam path for the broker's own pinned spec for the same reason
 *              (install-targets.ts) -- silently ignoring a pin is worse than
 *              not taking the oam path.
 *   "range" -- a range or partial (`^1.2.3`, `~1.2`, `1.x`, `>=2 <3`, `*`).
 *              Satisfiable by more than one version, so honouring it means a
 *              semver range parser this module has no dependency on. Treated
 *              like an unsatisfiable pin (stay on npx) rather than like a tag,
 *              because `^1.2.3` resolving to an on-disk 0.9.0 is the exact
 *              major-version jump the exact case exists to prevent.
 */
type SpecConstraint = { kind: "any" } | { kind: "exact"; version: string } | { kind: "range"; raw: string };

export function specConstraint(spec: string): SpecConstraint {
  const suffix = specSuffix(spec);
  if (suffix === null || suffix === "") return { kind: "any" };
  if (EXACT_VERSION.test(suffix)) return { kind: "exact", version: suffix };
  // A dist-tag is a name, not a version: npm forbids a tag that parses as
  // semver, so anything opening with a digit or a range operator is a version
  // expression and anything else ("latest", "next", "canary") is a tag.
  const versionish = /^[v=<>^~*\d]/.test(suffix) || suffix.includes("||");
  return versionish ? { kind: "range", raw: suffix } : { kind: "any" };
}

/**
 * Whether a launch spec names a plain REGISTRY package -- the only kind whose
 * name can be used as an on-disk lookup key.
 *
 * npx also accepts git and path specs (`npx -y github:owner/repo`, `npx -y
 * ./local-server`, `file:../x`), and packageName passes those through whole
 * because there is no `@version` separator to cut at. Handing one to
 * resolveNpmEntry is worse than useless: it splits on "/" and path.joins the
 * parts, so `./local-server` is looked up as a TOP-LEVEL package named
 * `local-server` (join collapses the "."), and on a machine whose managed tree
 * happens to hold a published package by that name the server is rewritten to
 * run a different program than the directory the user pointed at.
 *
 * A git or path spec is legitimate configuration, so callers skip rather than
 * error: those servers keep resolving through npx exactly as before.
 *
 * sidecars-cmd.ts consumes this export too (a git/path spec cannot be a
 * dependency KEY in a generated manifest).
 *
 * Character-level, the rule is validate-npm-package-name's: each part of the
 * name must survive encodeURIComponent unchanged. The looser "anything but a
 * separator" shape this used to accept let through names npm itself refuses,
 * and each of them broke a different consumer: a backslash in `foo\bar` is a
 * path separator to the Windows lookup below (the very traversal the leading-
 * character guard exists to stop), and `#`, `%` and `?` land raw in the
 * registry URL sidecar-refresh builds from the name.
 */
export function isRegistrySpec(spec: string): boolean {
  // A protocol (github:, file:, git+ssh:, http:) or a filesystem path.
  if (spec.includes(":") || /^[./~\\]/.test(spec)) return false;
  // @scope/name, or a bare name. npm forbids a leading "." or "_".
  const m = /^(?:@([^/]+)\/)?([^./_][^/]*)$/.exec(packageName(spec));
  if (!m) return false;
  const [, scope, name] = m;
  return (scope === undefined || encodeURIComponent(scope) === scope) && encodeURIComponent(name) === name;
}

/**
 * Index of the argv element an `npx` launch treats as the package spec: the
 * FIRST argument npx does not consume itself. -1 when there is none.
 *
 * Only `-y`/`--yes` are recognized as npx's own, and only ahead of the spec --
 * everything after it belongs to the SERVER. That distinction is why this is a
 * head-scan and not a whole-list filter: filtering the whole list also ate a
 * server's own trailing `--yes`, so the oam launch and the npx fallback handed
 * the child different arguments (the 0.74.2 bug). The two shapes agree on WHICH
 * element is the spec -- the first survivor of a filter is the first non-flag
 * element -- so the copies drifted apart silently rather than loudly.
 *
 * Its one production caller is classifyNpxLaunch, the gate sequence every
 * reader of an npx launch goes through -- rewriteForOam,
 * rewriteNpmToManagedNode, default-runtime.ts's runtime report and the
 * sidecars-cmd.ts collectors. Those collectors PARTITION the same server set
 * into "installed" and "skipped", so a reader that re-derived the spec on its
 * own could drop a server from both reports with nothing to say why. Exported
 * for the tests that pin the head-scan rule directly.
 */
export function npxSpecIndex(args: readonly string[]): number {
  return args.findIndex((a) => a !== "-y" && a !== "--yes");
}

/**
 * Minimum oam version yaw-mcp will host sidecars on.
 *
 * POLICY: this is the last oam release the hosting mechanism was VERIFIED on
 * -- `npm run verify:oam-floor` (scripts/verify-oam-floor.mjs) hosted a stdio
 * @modelcontextprotocol/server server on that oam through `oam run` and
 * completed both protocol eras (2025-11-25: initialize + tools/list +
 * tools/call; 2026-07-28: server/discover + tools/list + tools/call). It
 * moves only by `npm run
 * verify:oam-floor -- --raise`, which runs that check against the oam on the
 * machine and then rewrites this constant, the ratchet literal in
 * oam-spawn.test.ts and a CHANGELOG block together; the operator commits the
 * result like any other change. release.sh runs the check (never the raise)
 * in step 1, so a release cannot ship a floor the check has not passed on
 * the release machine.
 *
 * It used to track the LATEST oam release, moved by release.sh from GitHub's
 * /releases/latest without running anything. That is not free: a machine
 * whose oam is below the floor hosts its node/npx sidecars on node with a
 * warning (resolveOamSpawn), and install/heal write npx entries for the
 * broker instead of oam ones (install-targets.ts) -- the slow spawn shape
 * this whole module exists to avoid -- and typed users hit the same fallback
 * because typed's preload launches the same broker binary. 0.16.1 -> 0.16.2
 * -> 0.16.3 in five days paid that on every machine that had not run `oam
 * self-update`, for releases that changed nothing the mechanism depends on.
 * A verified floor still moves forward -- oamjs.org only ever installs the
 * current release, and there is no support commitment for older builds -- but
 * each move is a measurement, not a mirror of the release feed.
 *
 * Below-min is treated the same as oam-absent: the spawn falls back to
 * node/npx with one warn log naming both versions. That is a safe outcome --
 * the user gets node, which is what they had before oam existed -- so a
 * floor that is too high costs a fallback, while one that is too low hosts
 * production sidecars on a build the check never ran on.
 */
export const MIN_OAM_VERSION = "0.29.0";

/** The oam installer one-liners, as oamjs.org publishes them. Both install the
 *  current release, which always satisfies MIN_OAM_VERSION. */
export const OAM_INSTALL_SH = "curl -fsSL https://oamjs.org/install.sh | sh";
export const OAM_INSTALL_PS1 = "irm https://oamjs.org/install.ps1 | iex";

/**
 * The install command to print for the platform a report is ABOUT.
 *
 * One source for the same reason oamFailureLabel is one source for the failure
 * wording: doctor's OAM RUNTIME section, `install`'s Runtime line, and the
 * opted-in-but-absent warn below all print it, and a second copy is how one
 * surface goes on naming a URL the installer has moved off of.
 *
 * `os` is a parameter, never process.platform: doctor and install both take an
 * --os override, and a report asked about windows must not hand back the curl
 * line. macos and linux share the shell installer, so only windows branches.
 */
export function oamInstallCommand(os: InstallOS): string {
  return os === "windows" ? OAM_INSTALL_PS1 : OAM_INSTALL_SH;
}

/**
 * Whether oamjs.org publishes an oam binary for the machine this process is
 * running on.
 *
 * oam ships five assets: windows x64/arm64, macos x64/arm64, and linux x64.
 * There is NO aarch64-unknown-linux-gnu build, and install.sh refuses rather
 * than degrading -- "no published oam binary for Linux aarch64 yet ... use an
 * x86_64 host or build from source". Handing a Linux/arm64 user the curl
 * one-liner is handing them a command that cannot succeed, which is worse than
 * saying nothing: node is already a full fallback, so there is no repair to
 * make, only a fact to report.
 *
 * Answers only for the CURRENT machine, deliberately. doctor and install both
 * take an --os override, and a report asked about a DIFFERENT os carries no
 * arch with it -- assuming the running machine's arch for it would turn "I do
 * not know" into a confident claim about a platform we cannot see. Callers
 * gate on `os === CURRENT_OS` before consulting this.
 */
export function oamPublishesBinaryFor(platform: string, arch: string): boolean {
  if (platform === "win32" || platform === "darwin") return arch === "x64" || arch === "arm64";
  if (platform === "linux") return arch === "x64";
  // Everything else (freebsd, aix, android...) has no asset at all. Refusing
  // by default rather than assuming keeps a new platform from being handed an
  // installer nobody has built for it.
  return false;
}

/** {@link oamPublishesBinaryFor} for the running machine. Split so the asset
 *  table can be table-tested without stubbing `process`. */
export function oamPublishesBinaryForThisMachine(): boolean {
  return oamPublishesBinaryFor(process.platform, process.arch);
}

/**
 * Why there is no oam to install on this machine. Only meaningful when
 * oamPublishesBinaryForThisMachine() is false.
 *
 * One source for the wording, for the same reason oamFailureLabel is one
 * source: doctor's OAM RUNTIME section and `install`'s absent note both reach
 * it, and a second copy is how one surface goes on naming a platform the other
 * has stopped naming.
 *
 * ASCII only: doctor prints this verbatim to a terminal, and a legacy Windows
 * console renders a UTF-8 em-dash as mojibake -- which is then copy-pasted
 * into the support thread the doctor output exists for.
 */
export function oamNoBinaryReason(): string {
  return `no published oam binary for ${process.platform}-${process.arch} yet -- build from source at https://oamjs.org`;
}

/**
 * The `install:` line for a report about `os`: the installer one-liner, or the
 * reason there is nothing to install.
 *
 * doctor prints this verbatim. `install` phrases the two cases itself, because
 * its note is a sentence rather than a labelled field -- it consults the
 * predicate and this reason directly.
 */
export function oamInstallAdvice(os: InstallOS): string {
  if (os === CURRENT_OS && !oamPublishesBinaryForThisMachine()) return oamNoBinaryReason();
  return oamInstallCommand(os);
}

/** The installer's default install dir for `os`: install.ps1 uses
 *  %LOCALAPPDATA%\oam\bin, install.sh uses ~/.oam/bin (OAM_INSTALL_DIR
 *  overrides both). */
function oamReleaseDir(os: InstallOS): string {
  return os === "windows" ? "%LOCALAPPDATA%\\oam\\bin" : "~/.oam/bin";
}

/**
 * The fix for a build-tree oam. One source for the wording, which the probe's
 * warn, doctor's OAM RUNTIME section and `install`'s Runtime line all print.
 *
 * `viaOamBin` (OamProbe.viaOamBin) picks the branch. An OAM_BIN naming the
 * build tree wins over PATH, so reordering PATH cannot help there; the fix is
 * OAM_BIN itself. A bare name landing on a build tree means a build dir sits
 * earlier on PATH than the release.
 *
 * For the PATH case, pointing at "the installed oam" is not enough on its own,
 * because there may be none. Since oam 0.19.0 (#315) the installer refuses
 * while another oam resolves ahead of its install dir on PATH, and a dev build
 * is the case it names. So the user has to reorder PATH before they install.
 * Only install.ps1 has the OAM_SKIP_PATH_SHADOW=1 escape; install.sh refuses
 * outright.
 *
 * The dir named is the installer's DEFAULT, said as such: OAM_INSTALL_DIR moves
 * it, and an existing install can live elsewhere (install.sh run from Git Bash
 * on Windows puts it in ~/.oam/bin).
 */
export function oamBuildTreeFix(os: InstallOS, viaOamBin = false): string {
  const dir = oamReleaseDir(os);
  const where = `${dir} (the installer default; OAM_INSTALL_DIR changes it)`;
  if (viaOamBin) {
    return (
      `point OAM_BIN at an installed release oam, or unset it to use the oam on PATH; ` +
      `with no release installed, install one first (${oamInstallCommand(os)}, into ${where})`
    );
  }
  const override = os === "windows" ? " (OAM_SKIP_PATH_SHADOW=1 overrides it)" : "";
  return (
    `put the release oam's dir, ${where}, ahead of the build tree on PATH, or point OAM_BIN at an ` +
    `installed release oam; with no release installed, reorder PATH first, since the installer ` +
    `(${oamInstallCommand(os)}) refuses while another oam resolves ahead of its dir${override}`
  );
}

/**
 * Recognize oam's heap-cap death in a child's stderr, and say what fixes it.
 *
 * oam caps the V8 heap -- at OAM_MAX_HEAP_MB when that is a positive number;
 * otherwise at 8 GiB (node defaults to 4 GiB; the default moved 4 GiB ->
 * 8 GiB in oam 0.24.0, now below the MIN_OAM_VERSION floor), or at
 * 75% of a Linux cgroup memory limit when that figure lands between 128 MiB
 * and 8 GiB -- and turns what node renders as an
 * ungraceful "Ineffective mark-compacts near heap limit" abort into a
 * deterministic exit 134 with `error[OAM-RT-OOM]` on stderr, stdout left clean
 * so the protocol channel is not corrupted on the way out. That is a BETTER
 * death than node's: it is bounded, it names its own cause, and it cannot be
 * mistaken for a crash. But only if something reads it -- unrecognized it
 * lands inside a 500-char stderr tail under a generic "failed to start", and
 * the one lever that fixes it is never mentioned to the person who needs it.
 *
 * There is always a cap. OAM_MAX_HEAP_MB=0, a negative number, or any
 * non-numeric value does NOT remove it: from oam 0.18.0 (#223, inside the
 * MIN_OAM_VERSION floor) such a value is ignored with one stderr warning per
 * process (`oam: warning: OAM_MAX_HEAP_MB="0" is not a positive whole number
 * of megabytes; ignoring it and keeping the 8192 MB heap cap`, re-measured on
 * 0.24.0, again on 0.25.0, again on 0.26.0, again on 0.27.0, again on
 * 0.28.0 and again on
 * 0.29.0 -- the number tracks the default, so 0.23.1 and earlier said 4096),
 * and a cap hit still exits 134 with `error[OAM-RT-OOM]`, so this hint fires
 * for it too. An empty or whitespace-only value reads as unset, with no
 * warning.
 * (Below 0.18.0 such a value removed the cap and the child died of a raw V8
 * abort with no banner; the floor gates that oam out.)
 *
 * Matches the stable error CODE, not the prose: the banner carries the
 * resolved cap and a source label (the env, the cgroup, or the default), so
 * matching the sentence would break on the next release that rewords it.
 *
 * The hint names no default cap, because the cgroup rule makes any single
 * number wrong somewhere. It does not need one: the banner is the last thing
 * oam writes before exiting, so the stderr tail that both callers in
 * upstream.ts append to the same message carries the real cap. From oam
 * 0.20.0 (below the floor) its source label names the setting that set the
 * cap -- "set by --max-old-space-size" (a `run` flag), "set by NODE_OPTIONS
 * --max-old-space-size" or "set by OAM_MAX_HEAP_MB" (measured on 0.20.0 and
 * 0.20.1; before 0.20.0 it said OAM_MAX_HEAP_MB for all three). From oam
 * 0.20.1 (below the floor) a cap below 16 MB adds "to N MB, raised to oam's 16 MB
 * minimum" to the label (measured on 0.20.1). The tail follows the hint in
 * that message, so the label comes after the advice.
 *
 * node's own knob works too, on every oam yaw-mcp hosts on (since 0.19.5): oam reads
 * `--max-old-space-size=<mb>` from NODE_OPTIONS and from a node flag that
 * rides onto `oam run` (scanNodeLaunchFlags), and maps it to the same cap.
 * Below 0.19.5 oam ignored it in NODE_OPTIONS (an unknown NODE_OPTIONS token
 * is skipped, not fatal), so one setting did not reach both runtimes. The
 * hint leads with NODE_OPTIONS for that reason: it is the one setting that
 * holds whether the server ends up on oam or on node. The precedence matters
 * to the advice, measured on 0.19.5 and again on 0.20.0: a `run` flag beats NODE_OPTIONS, and
 * either beats OAM_MAX_HEAP_MB -- so raising OAM_MAX_HEAP_MB alone does
 * nothing for a server whose NODE_OPTIONS already names a size, and raising
 * NODE_OPTIONS does nothing for a `node --max-old-space-size=N entry` launch,
 * which the rewrite carries onto `oam run` as a flag. The hint names the
 * launch flag first for that reason. The banner names the setting that won,
 * but the hint still lists all three in order: a reader who raises a
 * different one than the winner changes nothing, and the precedence is what
 * tells them which.
 *
 * Returns null for every other stderr, including a node-hosted OOM -- node's
 * abort has no equivalent code, and inventing a hint for it here would put
 * OAM_MAX_HEAP_MB in front of someone not running oam.
 */
export function oamHeapOomHint(stderr: string): string | null {
  if (!stderr.includes("OAM-RT-OOM")) return null;
  return (
    "The oam-hosted child hit its V8 heap cap. Raise it where it is set: the " +
    "--max-old-space-size=<mb> flag in this server's node args if it has one (that wins), else " +
    "NODE_OPTIONS=--max-old-space-size=<mb> in its env (honored by oam and node alike, and it " +
    "takes precedence over OAM_MAX_HEAP_MB), or OAM_MAX_HEAP_MB=<mb> when nothing sets " +
    '--max-old-space-size; or set "runtime": "node" for this server in bundles.json.'
  );
}

/** One "your oam opt-in landed on node" warning per REASON per process, not
 *  one per opted-in server: a broker hosting a dozen opted-in servers must not
 *  print the line a dozen times on every boot. The reason is the probe's
 *  failure kind, or "absent" for an oam that is not installed.
 *
 *  Keyed by reason rather than a single flag because the reason can change
 *  within a process: every verdict stands for the process lifetime EXCEPT a
 *  timeout, which lapses after OAM_PROBE_TIMEOUT_RECHECK_MS and is probed
 *  again. A single flag spent on the timeout warn then swallowed the line for
 *  whatever the re-probe found (absent, non-executable, a build-tree binary),
 *  which is a different fix. Repeated timeouts still warn once.
 *  Cleared by resetOamBinCache so tests do not leak it across cases. */
const warnedOamUnavailable = new Set<OamProbeFailure | "absent">();

/** Why the probe produced no usable binary even though oam was present on
 *  disk. `null` is BOTH "oam is usable" and "oam is absent" -- absence is the
 *  routine case and is already conveyed by `bin === null` with no failure.
 *    "timeout"    -- `oam --version` outlived OAM_PROBE_TIMEOUT_MS on both
 *                    attempts (a timeout is retried once; see probeOamUncached)
 *    "exit"       -- it ran and exited non-zero (or died on a signal)
 *    "spawn"      -- it could not be executed at all (EACCES, a non-executable
 *                    file, or an injected `run` that rejected without a code)
 *    "build-tree" -- it lives in a compiler output directory (see
 *                    isBuildTreePath) and is refused BEFORE anything spawns, so
 *                    `run` never sees it. Present-but-unusable, not absent:
 *                    the user has a binary; it is just not one anyone should
 *                    run -- same distinction timeout/exit/spawn exist for. */
export type OamProbeFailure = "timeout" | "exit" | "spawn" | "build-tree";

/**
 * Plain-English form of an OamProbeFailure -- the one line a support ticket
 * actually pastes. The machine-readable code is what `doctor --json` carries.
 *
 * ONE wording, shared by every surface that reports a broken oam, because they
 * must not word it differently: doctor's OAM RUNTIME section prints it for the
 * binary, default-runtime's describeServerRuntime folds it into a per-server
 * `reason` (which is also how `sidecars install` reaches it), and
 * resolveOamSpawn below uses it for the opted-in-but-unusable warn. A second
 * copy is how "installed but UNUSABLE" in one line and "not installed" in the
 * next line of the same report happens.
 *
 * It lives HERE, next to the type it describes, rather than in default-runtime
 * where it started: resolveOamSpawn needs it and default-runtime already
 * imports from this module, so the other direction would be an import cycle on
 * the connect path. default-runtime re-exports it, so its existing importers
 * are unaffected.
 */
export function oamFailureLabel(failure: OamProbeFailure): string {
  if (failure === "timeout") return "`oam --version` did not answer in time";
  if (failure === "exit") return "`oam --version` exited non-zero";
  if (failure === "build-tree") return "the binary is a local build-tree oam, not a release";
  return "the binary could not be executed";
}

/** Result of probing the oam binary (`oam --version`). */
export interface OamProbe {
  /** The spawnable oam binary -- null when oam is not installed OR its
   *  version is below MIN_OAM_VERSION (both mean "fall back to node"). */
  bin: string | null;
  /**
   * The same binary as an ABSOLUTE path, or null when it could not be located.
   *
   * `bin` is what to SPAWN -- a bare name, left for the OS to look up at
   * spawn time. What stands behind it is weaker than "this process ran it":
   * on a verdict-cache hit (readOamVerdict) `--version` is not run in this
   * process at all, and the answer rests on resolveBinAbsolute's PATH x
   * PATHEXT walk plus a stat of the file it found. That walk is not the OS
   * loader's search (for a bare name Windows also looks in the application
   * directory and the cwd), so the file a spawn of the bare name starts can
   * differ from the one the build-tree gate and the cached version describe.
   * Even the uncached case holds only for a child spawned with this process's
   * PATH, which is
   * every server but one kind: upstream.ts spawns with the server's own `env`
   * merged OVER the broker's, so an entry that sets PATH has the bare name
   * looked up again on ITS path -- not found there (the launch fails and the
   * oam downgrade respawns it on the original command), or found as a
   * different oam that this probe never ran and MIN_OAM_VERSION never gated.
   * Nothing here detects that case. `binPath` is what to PERSIST into someone else's config, which is a
   * different question for the same reason resolveNpmEntry and
   * resolveStableNpmEntry are two functions: a GUI-launched MCP client does
   * not inherit the shell PATH that made the bare name work here, so a bare
   * `oam` written into its config is an ENOENT with no fallback. Null means
   * "do not persist an oam launch" -- see install-targets.ts.
   */
  binPath: string | null;
  /** Version reported by `oam --version` (e.g. "0.6.0"), or null when oam
   *  is not installed or the output was unparseable. */
  version: string | null;
  /** True when oam IS installed but below MIN_OAM_VERSION (bin is null). */
  belowMin: boolean;
  /** Set when oam could not be used AND "not installed" is the wrong thing to
   *  say, so callers can tell a BROKEN oam from an ABSENT one -- both carry
   *  bin=null, and reporting the former as "not installed" sends the user
   *  looking for an install they already have. Usually that means oam was
   *  present and did not answer `--version`; an OAM_BIN naming a path that does
   *  not exist lands here too, because the installer cannot fix that either. */
  failure: OamProbeFailure | null;
  /** The underlying error message behind `failure`, for diagnostics. Null
   *  whenever `failure` is null. */
  failureDetail: string | null;
  /** Set with `failure: "build-tree"` only: true when OAM_BIN named the binary,
   *  false when a bare name found it on PATH. The fix differs (see
   *  oamBuildTreeFix), and doctor and `install` cannot tell from their own env,
   *  because the probe reads process.env. */
  viaOamBin?: boolean;
}

let oamProbeCache: OamProbe | undefined;
/** When set, oamProbeCache is only good until this Date.now() value. Set for a
 *  TIMEOUT verdict alone -- see OAM_PROBE_TIMEOUT_RECHECK_MS. */
let oamProbeCacheExpiresAt: number | undefined;

/**
 * Extract the first version from `oam --version` output ("oam 0.6.0").
 *
 * The PRERELEASE suffix is part of the match, and that is the whole point: an
 * `x.y.z`-only capture read "oam 0.8.3-rc.1" as "0.8.3", which went wrong
 * twice at once. The rc compared EQUAL to a 0.8.3 floor and was hosted, and
 * every place that prints probe.version -- doctor's runtime line, upstream's
 * `oamVersion` log field -- named a release the machine does not have, so a bug
 * found on the rc would be reported against the release. Build metadata is
 * captured for the same reporting reason; comparison ignores it, per semver.
 */
export function parseOamVersion(out: string): string | null {
  const m = VERSION_IN_TEXT.exec(out);
  return m ? m[0] : null;
}

/** A parsed version: the release triple plus prerelease identifiers. Build
 *  metadata is dropped on purpose -- semver says it carries no precedence. */
interface Semver {
  release: [number, number, number];
  /** Empty for a release; ["rc", 1] for "-rc.1". Numeric identifiers are kept
   *  as numbers because they compare numerically ("9" < "10", not "10" < "9"). */
  pre: Array<string | number>;
}

/** Parse a LEADING x.y.z[-pre][+build], or null when the string does not open
 *  with one. Anchored at the start: this reads a version it was handed, it does
 *  not search for one in free text -- that is parseOamVersion's job.
 *
 *  Text after the version is ignored unless `whole` is set, in which case the
 *  string must be a version and nothing else. compareVersions keeps the
 *  lenient form (its callers in other modules hand it tag- and CLI-shaped
 *  strings); satisfiesExactPin asks for the whole string, because "this copy
 *  IS the pinned build" cannot be concluded from a matching prefix. */
function parseSemver(s: string, whole = false): Semver | null {
  const m = (whole ? EXACT_VERSION : LEADING_VERSION).exec(s);
  if (!m) return null;
  const pre = m[4] === undefined ? [] : m[4].split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id));
  return { release: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
}

/** Prerelease precedence, semver rules 11.3-11.4. Split out because it is the
 *  half that is easy to get wrong: a release outranks every prerelease of the
 *  same triple, numeric identifiers rank BELOW alphanumeric ones, and a
 *  shorter identifier list loses when every shared identifier is equal. */
function comparePre(a: Array<string | number>, b: Array<string | number>): number {
  if (a.length === 0 || b.length === 0) {
    if (a.length === b.length) return 0;
    return a.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i++) {
    if (a.release[i] !== b.release[i]) return a.release[i] < b.release[i] ? -1 : 1;
  }
  return comparePre(a.pre, b.pre);
}

/** Semver compare on two version STRINGS: negative when a < b, positive when
 *  a > b, 0 when equal or when either side does not parse.
 *
 *  Canonical for the whole package, and it lives HERE rather than in
 *  doctor-cmd (which used to keep a triple-only copy of the same idea) because
 *  the dependency direction only works one way: upstream -> oam-spawn is on the
 *  connect path, and importing doctor-cmd from here would drag the whole
 *  diagnostic command into it. doctor-cmd already imports this module, so it
 *  takes this one -- and the divergence that made the duplicate worth removing
 *  was real: the triple-only parse read "0.8.3-rc.1" as EQUAL to a 0.8.3 floor,
 *  so doctor would have said a prerelease met a floor this file ranks it below.
 *
 *  Anchored, per parseSemver: a leading "v" does not parse. Callers whose input
 *  can carry one (a git-tag-shaped version) normalise before calling. */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  return compareSemver(pa, pb);
}

/** Whether an on-disk copy's DECLARED version satisfies an exact pin.
 *
 *  Compared as semver when both parse, so a spec pinning `1.2.3` accepts a copy
 *  declaring `1.2.3+build` (build metadata carries no precedence). Falls back to
 *  string equality so a package whose version field is not semver at all can
 *  still match a spec that names it verbatim. A copy that declares NO version
 *  never satisfies a pin: it cannot be shown to be the requested build, and the
 *  point of the check is that "probably right" is what it replaces. */
function satisfiesExactPin(declared: string | null, want: string): boolean {
  if (declared === null) return false;
  const d = parseSemver(declared, true);
  const w = parseSemver(want, true);
  if (d && w) return compareSemver(d, w) === 0;
  return declared === want;
}

/**
 * Convert forward slashes to backslashes on Windows, because a forward-slash
 * command path mis-parses in cmd.exe ("C:/Users/.../oam.exe" makes cmd read
 * "/Users" as a switch). A backslash path (or a bare "oam.exe" on PATH) is
 * safe everywhere. No-op off Windows. `platform` is injectable so the
 * behaviour is testable cross-OS.
 *
 * The consumer that needs this is the PERSIST path, not the broker's own spawn.
 * `install` writes the resolved binary into a third-party MCP client's config
 * (install-cmd.ts -> buildLaunchEntry), and that client launches it however it
 * likes -- through cmd.exe in the shapes that already require the `cmd /c` wrap
 * for npx's `.cmd` shim. A backslash path survives all of them.
 *
 * It is NOT because of the MCP SDK: @modelcontextprotocol/sdk spawns stdio
 * servers with `shell: false` (dist/esm/client/stdio.js), so the broker's own
 * children go straight to CreateProcess and a forward-slash path spawns fine.
 * An earlier version of this comment claimed `shell: true`, which sent anyone
 * debugging a Windows spawn to cmd.exe quoting rules that were never involved.
 */
export function winNormalize(p: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? p.replace(/\//g, "\\") : p;
}

/**
 * Whether a candidate is something the OS loader would actually execute: a
 * regular file (following symlinks -- a shim on PATH is normally one), with the
 * execute bit off Windows.
 *
 * `existsSync` alone -- which this replaced -- accepted a DIRECTORY named `oam`
 * and a non-executable file, both of which the loader skips in favour of the
 * real binary further down PATH. Returning one of those means the install path
 * persists a launch that cannot start, which is strictly worse than the node
 * fallback it displaced.
 *
 * X_OK is checked only off Windows because it is a no-op there (Node treats it
 * as F_OK): on Windows executability IS the extension, which PATHEXT has
 * already decided by the time a candidate gets here. Gated on the INJECTED
 * platform, not process.platform, so the search stays testable cross-OS.
 */
function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== "win32") accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    // ENOENT, ENOTDIR, EACCES, a loop of symlinks -- every one of them means
    // "not the binary", and the caller's next candidate is the answer.
    return false;
  }
}

/**
 * Compiler output directories a local oam build lives in. A binary there is a
 * developer's build, not a release anyone else has: same `oam 0.9.0` version
 * string, uncommitted code behind it -- typed refuses the same shapes in
 * scripts/gen-runtime-manifest.mjs (BUILD_TREE_SEGMENTS/BUILD_TREE_PREFIXES)
 * and scripts/build-installer.sh (_is_build_tree), and Yaw's hook runtime
 * rejects /target/release/ and /target/debug/ candidates. This list is broader
 * than the hook rule on purpose: it matches typed's gate so the two projects
 * certify the SAME binaries. `target` also covers cargo's cross-target layout
 * (/target/<triple>/release/) because the segment match is anywhere in the
 * path, and every cargo target dir nests under target/.
 */
const BUILD_TREE_SEGMENTS = new Set(["target", "debug", "out"]);
const BUILD_TREE_PREFIXES = ["cmake-build-"];

/**
 * True when a resolved binary path sits in a compiler output tree. Pure path
 * test, any separator, any case: resolved through the caller (resolveBinAbsolute,
 * or explicitBinOnDisk for an OAM_BIN spelling that one declines) before this
 * runs, and deliberately NOT through
 * realpath -- Yaw's hook runtime applies the same rule to PATH candidates by
 * path text, so the two projects reject the same builds, and a realpath round
 * trip adds an fs call to the connect path for a case the path test already
 * covers.
 *
 * The segments are anywhere in the path, so `target` also covers cargo's
 * cross-target layout (/target/<triple>/release/) -- every cargo target dir
 * nests under target/. The match is UNCONDITIONAL, and that accepts false
 * positives on purpose: a user's own directory that merely carries one of
 * these names (a checkout under .../debug/, a project inside .../out/) is
 * refused too, though no build produced the binary sitting there. That is
 * the conservative side of this gate -- refusing a working binary makes the
 * warn and the fix visible (OAM_BIN can point wherever the user actually
 * means), while accepting a dev build is the failure mode the version
 * string cannot catch.
 */
export function isBuildTreePath(p: string): boolean {
  const parts = p.toLowerCase().split(/[\\/]+/);
  return parts.some((seg) => BUILD_TREE_SEGMENTS.has(seg) || BUILD_TREE_PREFIXES.some((pre) => seg.startsWith(pre)));
}

/**
 * The file an explicit OAM_BIN would SPAWN, for the two spellings
 * resolveBinAbsolute answers null to although the OS runs them: a relative
 * path with a separator (`./target/release/oam`, spawned against the cwd) and,
 * on Windows, an absolute path written without its extension (spawn appends
 * `.exe`). Null for a bare name (a PATH lookup, which resolveBinAbsolute owns)
 * and when no such file exists.
 *
 * It exists for the build-tree gate alone. resolveBinAbsolute's null for these
 * is right for what IT promises -- a path fit to persist into another
 * program's config -- but the gate asks a different question, "which file is
 * about to run", and a null there let a dev build be spawned, trusted and
 * published as usable simply because OAM_BIN was spelled relatively.
 *
 * Existence is required, as it is on the resolveBinAbsolute side: the refusal
 * is for a binary that is there. A named-and-missing path stays the probe's
 * "OAM_BIN points at a path that does not exist".
 */
function explicitBinOnDisk(bin: string, platform: NodeJS.Platform = process.platform): string | null {
  const pathLike = isAbsolute(bin) || bin.includes("/") || (platform === "win32" && bin.includes("\\"));
  if (!pathLike) return null;
  const abs = resolve(bin);
  const candidates = platform === "win32" ? [abs, `${abs}.exe`, `${abs}.com`] : [abs];
  return candidates.find((c) => isExecutableFile(c, platform)) ?? null;
}

/** The process seams hostOamBinary reads; every one defaults to the real
 *  thing. `hostVersion` is `process.versions.oam`. */
export interface HostOamDeps {
  platform?: NodeJS.Platform;
  execPath?: string;
  hostVersion?: unknown;
}

/**
 * The oam binary HOSTING this process, when a spawn of the bare name `bin`
 * from here would start that very file -- or null.
 *
 * It exists for one shape resolveBinAbsolute cannot see: an oam that is not on
 * PATH and is running us anyway. Yaw Terminal's scoop package is the live
 * case -- its `yaw-mcp` shim runs `<app>\current\runtime\oam.exe run --no-check
 * <bundled dist/index.js>`, and that runtime directory is on nobody's PATH. On
 * Windows the bare-name probe SUCCEEDS there (MEASURED 2026-11-30, oam 0.22.0
 * with no oam on PATH: spawning a bare `oam.exe` from an oam-hosted script ran
 * the host's own binary, and the same script on node got ENOENT -- oam looks
 * in the running executable's directory, node does not), so the probe reported
 * a usable oam with binPath null and `install` wrote the npx entry while
 * telling the user to set OAM_BIN.
 *
 * Every condition is one the answer depends on:
 *   * win32 only. Off Windows a bare name is a PATH lookup and nothing else,
 *     so an oam missing from PATH ENOENTs and the probe already reports
 *     absence; there is no successful-but-unlocated probe to explain.
 *   * `process.versions.oam` is a non-empty string. That is the marker that
 *     the host IS oam (MEASURED on oam 0.22.0, 2026-11-30: `oam run` reports
 *     versions.oam "0.22.0" and execPath as the absolute oam.exe, spelled as
 *     it was launched -- through scoop's `current` junction when launched that
 *     way; process.release.name says "node" and is no marker at all). The
 *     caller compares it with what `--version` printed before adopting the
 *     path, so the file is only ever described by its own answer.
 *   * execPath's basename IS `bin`, case-insensitively as Windows compares
 *     names: the application-directory lookup lands on execPath only when the
 *     name being looked up is the host's own.
 *   * it is an executable file, the same test a PATH candidate passes, and not
 *     inside a per-launch mount (isEphemeralMountPath): this path is persisted
 *     into a client config, and one that dies with the process must not be.
 *
 * Returned AS GIVEN, never realpathed: for the scoop install the spelling
 * through `current` is the one the updater maintains, and the realpath names
 * the version directory it deletes (see stable-entry.ts).
 */
export function hostOamBinary(bin: string, deps: HostOamDeps = {}): { path: string; version: string } | null {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return null;
  const hostVersion = "hostVersion" in deps ? deps.hostVersion : (process.versions as Record<string, unknown>).oam;
  if (typeof hostVersion !== "string" || hostVersion.length === 0) return null;
  const execPath = deps.execPath ?? process.execPath;
  if (!isAbsolute(execPath)) return null;
  const base = execPath.split(/[\\/]/).pop() ?? "";
  if (base.toLowerCase() !== bin.toLowerCase()) return null;
  if (!isExecutableFile(execPath, platform) || isEphemeralMountPath(execPath)) return null;
  return { path: execPath, version: hostVersion };
}

/**
 * Locate a binary as an ABSOLUTE path, the way the OS loader would: an already
 * absolute path is accepted if it is an executable file, and a bare name is
 * searched across PATH (times PATHEXT on Windows, where a bare `oam` is
 * spawnable but the file on disk is `oam.exe`).
 *
 * Deliberately NOT a `which`/`where` subprocess: this runs on the install path
 * and, via probeOam, on the connect path, where the async-probe rewrite above
 * exists precisely to keep child processes off it. Reading directory entries is
 * cheap and cannot hang the way a spawn can.
 *
 * ABSOLUTE is a promise, not a description of the usual case: every caller
 * either persists the result into someone else's config or prints it as the
 * resolved binary, and install-targets' buildLaunchEntry silently drops a
 * non-absolute path back to npx. So a candidate that does not come out absolute
 * is skipped rather than returned -- otherwise `install` printed "will run on
 * oam" from a truthy binPath while writing the npx entry into the config file,
 * and the command output disagreed with what it had just written.
 *
 * `env` and `platform` are injectable so the search is testable cross-OS.
 */
export function resolveBinAbsolute(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (isAbsolute(bin)) return isExecutableFile(bin, platform) ? winNormalize(bin, platform) : null;
  // A RELATIVE name that carries a separator (`./tools/oam`, `tools\oam`) is
  // NOT a PATH lookup: the OS loader spawns it against the CWD and never
  // consults PATH at all. Joining it onto every PATH entry can therefore only
  // produce a coincidence -- some unrelated `<pathdir>/tools/oam` -- which
  // would be persisted into a client config as "the oam we found". Refuse
  // instead. `\` counts only on Windows, where it is a separator; off Windows
  // it is an ordinary (if exotic) filename character.
  if (bin.includes("/") || (platform === "win32" && bin.includes("\\"))) return null;
  // Windows env vars are case-insensitive but process.env is not, and a
  // sanitized child env can carry either spelling.
  const pathVar = env.PATH ?? env.Path ?? env.path ?? "";
  if (!pathVar) return null;
  // An empty PATH entry means "cwd" to the shell; skip it rather than resolve
  // a config-bound absolute path against whatever directory we happen to be in.
  const dirs = pathVar.split(platform === "win32" ? ";" : ":").filter(Boolean);
  const pathext = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  // On Windows the empty extension is offered ONLY when the name already ends
  // in a PATHEXT extension. CreateProcess appends an extension to a name that
  // has none, so an extensionless regular file named `oam` sitting beside
  // `oam.exe` is a file Windows would never run -- a POSIX shim checked into a
  // bin dir is the everyday shape. Trying "" first regardless returned that
  // shim as binPath (isExecutableFile cannot tell them apart: X_OK is a no-op
  // on Windows), and install then persisted a launch that cannot start.
  // Keeping "" for an already-extensioned name is what stops `oam.exe` being
  // searched as `oam.exe.exe`.
  const carriesExt = pathext.some((e) => bin.toLowerCase().endsWith(e.toLowerCase()));
  const exts = platform === "win32" ? (carriesExt ? ["", ...pathext] : pathext) : [""];
  for (const dir of dirs) {
    // Windows PATH entries are commonly quoted; the quotes are shell syntax,
    // not part of the directory name.
    const clean = dir.replace(/^"|"$/g, "");
    for (const ext of exts) {
      const candidate = join(clean, bin + ext);
      // A RELATIVE PATH entry resolves the candidate against whatever directory
      // the broker happens to be in, and `join` hides it: both "." and a
      // quoted-empty `""` (which survives the filter(Boolean) empty-entry guard
      // above, because the quotes make the string non-empty) collapse to the
      // bare name. Skip rather than return -- see the ABSOLUTE promise above.
      if (!isAbsolute(candidate)) continue;
      if (isExecutableFile(candidate, platform)) return winNormalize(candidate, platform);
    }
  }
  return null;
}

/** Is this spawn rejection "a Windows batch shim (.cmd/.bat) spawned without
 *  a shell"? Node refuses that with EINVAL before the file is read (the
 *  CVE-2024-27980 fix), so the check is on the NAME and the code, and only on
 *  win32 -- off Windows a .cmd is just a file, and an EINVAL on one is an
 *  ordinary spawn failure. `platform` is injectable so the classification is
 *  testable on every host. */
export function isShellShimSpawnRefusal(
  code: unknown,
  bin: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return code === "EINVAL" && platform === "win32" && /\.(cmd|bat)$/i.test(bin);
}

/** Classify a probe rejection so callers can distinguish a BROKEN oam from an
 *  absent one. An injected `run` that rejects without a recognizable code is
 *  reported as "spawn" -- the conservative answer, since the one thing it
 *  definitely was not is a clean run. */
function classifyProbeFailure(err: unknown): OamProbeFailure {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ETIMEDOUT") return "timeout";
  if (code === "EOAMEXIT") return "exit";
  return "spawn";
}

/** How long ONE `oam --version` attempt gets. A timeout is retried once and
 *  falls back to node only if the retry fails as well, so a wedged binary
 *  costs two of these windows.
 *
 *  10s, up from the 3s uv-bootstrap's probePath() uses. The probe now runs
 *  once per oam BINARY rather than once per process -- a clean answer is
 *  remembered across processes (oam-verdict-cache.ts) -- so the window is paid
 *  on the first launch after an install or update, not on every pane. And the
 *  3s window was measured too tight: on 2026-10-09 (perf study m3), 8 brokers
 *  starting together on a saturated box saw `oam --version` outlive 3s twice
 *  in 37 of 260 processes, each of which then hosted every sidecar on node. */
export const OAM_PROBE_TIMEOUT_MS = 10_000;

/** How long a TIMEOUT verdict stands before the next connect probes again.
 *  Every other verdict is an answer about the binary and stands for the
 *  process lifetime; a timeout is an answer about the moment (a saturated
 *  machine), so it must not pin a long-lived broker to node until restart.
 *  It is never written to the cross-process cache either, so the next launch
 *  asks afresh. A minute keeps a genuinely wedged binary from charging two
 *  probe windows to every connect in a burst. */
export const OAM_PROBE_TIMEOUT_RECHECK_MS = 60_000;

/**
 * SIGKILL, not the SIGTERM default. The kill is best-effort either way (see
 * below), but SIGTERM is strictly weaker: a child that traps or ignores it
 * simply keeps running, and Node does not escalate on its own.
 *
 * Measured on Linux (node v18) against the old synchronous probe, timeout 1500:
 *   child traps SIGTERM,  default killSignal -> never returned (killed at 12s)
 *   child traps SIGTERM,  killSignal SIGKILL -> threw at 1508ms, ETIMEDOUT
 *   child traps nothing,  default killSignal -> threw at 1504ms  (control)
 * Windows was unaffected either way: TerminateProcess cannot be trapped.
 */
export const OAM_PROBE_KILL_SIGNAL = "SIGKILL";

/** Hard cap on retained `oam --version` stdout. Replaces the 1MB maxBuffer
 *  that execFileSync applied for free before the async rewrite. */
export const OAM_PROBE_MAX_OUTPUT = 8 * 1024;

/** Characters of the previous chunk kept so a version split across a chunk
 *  boundary ("0.6" | ".0") still matches. A dotted triple is ~20 chars, but
 *  the carry has to cover the LONGEST token the parser can match, prerelease
 *  and build suffix included: push() holds a match that runs flush to the end
 *  of what it has seen rather than latching it (see there), and that hold
 *  only helps if the next chunk is scanned together with the WHOLE held
 *  token. A suffix longer than the carry leaves only its tail in the re-scan,
 *  and a tail like `.1.2.3` parses as a version of its own -- a truncated,
 *  wrong one, latched because it no longer ends flush. 128 covers any
 *  prerelease/build string a release tool actually emits; the cost is one
 *  128-char slice per chunk, on a stream that is normally one chunk long. */
const VERSION_CARRY = 128;

/**
 * Accumulator for probe stdout.
 *
 * A naive prefix cap (`if (out.length < MAX) out += chunk`) is wrong twice
 * over, and both were shipped before this existed:
 *
 *   1. It is SOFT. The length check runs before the append, so one oversized
 *      chunk lands whole -- an 80KB chunk was retained in full under the old
 *      code. The bound was "MAX plus one chunk", not MAX.
 *   2. It DISCARDS THE VERSION when a binary prints more than MAX of banner
 *      first. parseOamVersion then returns null, and because the below-min
 *      branch is guarded on `version !== null`, the MIN_OAM_VERSION gate is
 *      skipped entirely -- yaw-mcp hosts on an oam it never version-checked.
 *      That gate exists because old builds produce hangs that look like
 *      server bugs, so truncation reintroduces exactly what it guards.
 *
 * So: scan every chunk for a version regardless of position, retain only a
 * hard-capped head for the no-version case, and never grow past the cap.
 * Exported for direct unit testing -- asserting the constant's value proves
 * nothing about whether anything is actually capped.
 */
export function createProbeCollector(max: number = OAM_PROBE_MAX_OUTPUT) {
  let head = "";
  let carry = "";
  let found: string | null = null;
  // A match that ended FLUSH with everything seen so far: the next chunk may
  // still extend it, so it is held rather than latched. See push().
  let pending: string | null = null;

  return {
    push(chunk: string): void {
      // Once a TERMINATED version is in hand there is nothing left for a
      // further chunk to do: `found` is monotonic, `carry` is read only on the
      // not-yet-found branch, and `head` is unreachable through result().
      // Returning early matters for the exact case the cap exists for -- a
      // binary that keeps spewing after printing its version otherwise costs a
      // full-chunk concat plus a slice on every data event, with nothing
      // retained to show for it.
      if (found !== null) return;
      // Scan across the boundary so a version straddling two chunks is seen.
      const scan = carry + chunk;
      const hit = parseOamVersion(scan);
      if (hit !== null) {
        // A hit that runs to the very end of what has been seen is only a
        // PREFIX of the token being printed: stdout split between "oam 0.12.1"
        // and "-rc.1" would otherwise latch "0.12.1", and a floor-equal
        // prerelease then compares EQUAL to MIN_OAM_VERSION and is hosted --
        // exactly the below-min build the gate exists to refuse. Hold it until
        // a later chunk either extends it or terminates it; result() finalizes
        // whatever is held when the stream closes without another chunk.
        if (scan.endsWith(hit)) pending = hit;
        else found = hit;
      }
      carry = scan.slice(-VERSION_CARRY);
      if (head.length >= max) return;
      head += chunk.slice(0, max - head.length); // slice, so the cap is HARD
    },
    /** The version if one appeared anywhere, else the capped head (which
     *  parses to null either way, so the caller's contract is unchanged).
     *  Called after the stream closes, so a still-pending match is final: no
     *  further chunk can extend it. */
    result(): string {
      return found ?? pending ?? head;
    },
    /** Test hook: bytes actually retained. */
    retainedLength(): number {
      return head.length;
    },
  };
}

/**
 * Run `oam --version` WITHOUT blocking the event loop.
 *
 * This was execFileSync until issue #91. A synchronous probe on the upstream
 * connect path of a single-threaded broker means any oam binary that fails to
 * exit freezes the whole hub -- the client stdio transport and every in-flight
 * upstream call stop being serviced. `timeout` did not fix that: spawnSync's
 * timer only *sends* killSignal and then keeps waiting for the child to exit,
 * so an unkillable child hangs the call regardless. A process in
 * uninterruptible sleep (D state) on a wedged NFS/FUSE mount takes no signal
 * at all, SIGKILL included, until the kernel completes the I/O -- which was
 * precisely the reported failure mode.
 *
 * Async is the only actual fix: the timer settles the promise and the event
 * loop keeps turning whether or not the orphan ever dies. We still try to kill
 * it, and `unref()` the timer so a pending probe cannot hold the process open
 * at shutdown.
 *
 * Resolves to the version found in stdout (or the capped head when none was
 * found -- see createProbeCollector), or rejects with `code: "ETIMEDOUT"` on
 * expiry -- the same shape probeOam's catch already distinguishes.
 */
function spawnVersionProbe(bin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, ["--version"], {
        stdio: ["ignore", "pipe", "ignore"],
        // No shell, unlike uv-bootstrap's PATH probe: oam ships as a real
        // executable, and shell:true would wrap an .exe in cmd.exe for
        // nothing. The cost is that a .cmd/.bat OAM_BIN EINVALs here (Node
        // refuses batch shims without a shell since the CVE-2024-27980 fix);
        // probeOamUncached classifies and logs that rather than hiding it.
        windowsHide: process.platform === "win32",
        // oam is a binary yaw-mcp did not write; README promises the vault
        // passphrase is stripped from every child yaw-mcp starts, and this
        // probe was one of two spawns that still inherited process.env whole.
        env: stripInternalSecretsFromEnv(process.env),
      });
    } catch (err) {
      reject(err);
      return;
    }

    // Bounded, position-independent collection -- see createProbeCollector for
    // why a plain prefix cap loses the version and does not actually cap.
    const collector = createProbeCollector();
    child.stdout?.setEncoding("utf8");
    // A pipe 'error' with no listener is an uncaught exception, which would
    // take the broker down -- precisely what the header promises this file
    // never does. And the riskiest moment is one we create on purpose: the
    // timeout path below destroys this pipe while a wedged child may still be
    // writing to it. Swallow it; there is nothing to recover, and the probe
    // still settles via 'close' or the deadline.
    child.stdout?.on("error", () => {});
    child.stdout?.on("data", (chunk: string) => collector.push(chunk));
    // 'error' fires for ENOENT (oam not installed) -- the routine case.
    child.on("error", (err) => settle(() => reject(err)));
    // `code` is null when the child died on a signal, so reporting it alone
    // yields "oam exited null" -- the one diagnostic the message carries,
    // dropped in the case most worth diagnosing.
    child.on("close", (code, signal) =>
      settle(() => {
        if (code === 0) {
          resolve(collector.result());
          return;
        }
        // Tagged so probeOam can classify this as "ran and failed" rather than
        // "could not be run" -- the two send the user to different fixes.
        const err = new Error(`oam exited ${code ?? signal}`) as Error & { code?: string };
        err.code = "EOAMEXIT";
        reject(err);
      }),
    );

    timer = setTimeout(() => {
      settle(() => {
        // Kill, best-effort -- a D-state child ignores it, which is exactly
        // why the promise is settled independently rather than waiting on the
        // kill -- and then DETACH, do not merely kill. A live child with a
        // piped stdout keeps the PARENT's event loop alive -- verified: a
        // parent with an unkilled child and nothing else pending was still
        // running after 6s. So when the kill does not take effect (the
        // D-state case this whole probe exists for, or a grandchild
        // inheriting the pipe), settling the promise unblocks the connect
        // path but the broker can then never exit. Trading a connect-path
        // hang for a shutdown hang is not a fix. unref drops the child from
        // the loop's handle count; destroying stdout releases the pipe the
        // grandchild case would otherwise hold open. The steps are
        // bounded-child.ts's killAndDetach, shared with uv-bootstrap.ts.
        killAndDetach(child, OAM_PROBE_KILL_SIGNAL);
        const err = new Error(`oam --version exceeded ${OAM_PROBE_TIMEOUT_MS}ms`) as Error & { code?: string };
        err.code = "ETIMEDOUT";
        reject(err);
      });
    }, OAM_PROBE_TIMEOUT_MS);
    timer.unref?.();
  });
}

/** In-flight probe, so N concurrent connects share ONE spawn rather than
 *  racing to start their own before any of them has populated the cache. */
let oamProbeInFlight: Promise<OamProbe> | undefined;

/** Bumped by resetOamBinCache. A probe that was already in flight when the
 *  reset landed must NOT write its result afterwards -- otherwise the reset is
 *  silently undone by a probe the caller believes it discarded, and one test's
 *  probe can populate the cache for the next. */
let oamProbeGeneration = 0;

/**
 * Probe the oam binary (`oam --version`) once per process and cache the
 * result; a timed-out attempt is retried once before that result is decided
 * (see probeOamUncached), and a timeout verdict lapses after
 * OAM_PROBE_TIMEOUT_RECHECK_MS instead of standing for the process lifetime.
 * OAM_BIN overrides the binary path; it's normalized with winNormalize, not
 * for this spawn (spawnVersionProbe uses no shell, so a forward-slash path
 * spawns fine) but because the probed binPath is what install persists, where
 * a cmd-safe path matters. The version output is parsed and gated
 * against MIN_OAM_VERSION: a below-min install is reported with bin=null
 * (same fallback as oam-absent) plus ONE warn log naming both versions. An
 * unparseable version is treated as usable -- a working `--version` proves
 * oam exists, and refusing on a future format change would silently disable
 * every oam-hosted (node/npx) server.
 *
 * `run` is injectable so the parse + gate logic is testable without a real
 * binary on PATH.
 */
export async function probeOam(run: (bin: string) => Promise<string> = spawnVersionProbe): Promise<OamProbe> {
  if (oamProbeCache !== undefined && oamProbeCacheExpiresAt !== undefined && Date.now() >= oamProbeCacheExpiresAt) {
    oamProbeCache = undefined;
    oamProbeCacheExpiresAt = undefined;
  }
  if (oamProbeCache !== undefined) return oamProbeCache;
  if (oamProbeInFlight !== undefined) return oamProbeInFlight;
  const generation = oamProbeGeneration;
  oamProbeInFlight = probeOamUncached(run, generation).finally(() => {
    if (generation === oamProbeGeneration) oamProbeInFlight = undefined;
  });
  return oamProbeInFlight;
}

/**
 * Deliberately does NOT re-check oamProbeCache. Its only caller is probeOam,
 * which reads the cache and then calls this with no await in between -- so on a
 * single-threaded loop the cache cannot have been populated since. A guard here
 * used to suggest a race that cannot happen, and an unreachable branch is worse
 * than none: it reads as tested when nothing can reach it. The real concurrency
 * is handled elsewhere -- oamProbeInFlight collapses racing callers onto one
 * spawn, and `generation` is what stops a stale result publishing.
 */
async function probeOamUncached(run: (bin: string) => Promise<string>, generation: number): Promise<OamProbe> {
  /** Whether the path probed was CHOSEN by the user rather than guessed by us.
   *  It changes what an ENOENT MEANS: a bare `oam` missing from PATH is "oam is
   *  not installed", the routine node-only case. An OAM_BIN that does not exist
   *  is a broken CONFIGURATION -- reporting it as absence hands the user the
   *  installer, which cannot fix it, because OAM_BIN still wins after they run
   *  it. That is exactly the "reinstall software you already have" loop the
   *  failure/absence split at OamProbe.failure exists to prevent. */
  const explicit = Boolean(process.env.OAM_BIN);
  const bin = winNormalize(process.env.OAM_BIN || (process.platform === "win32" ? "oam.exe" : "oam"));
  /** The absolute path `bin` names, resolved once for everything below: the
   *  build-tree check, the verdict-cache identity, and the success path's
   *  binPath. A bare name comes back from resolveBinAbsolute as found on PATH
   *  (or null when it is not there at all -- absence is handled by the probe
   *  itself, exactly as before this field existed). */
  const absResolved = resolveBinAbsolute(bin);
  /** The oam hosting this process, when PATH does not carry the bare name we
   *  guessed but a spawn of it would start the host's own file (Windows only;
   *  see hostOamBinary). A CANDIDATE until the version check on the success
   *  path: it goes through the same build-tree gate and verdict-cache keying a
   *  PATH hit gets, and becomes binPath only if `--version` answered with the
   *  host's own version. Never consulted for an explicit OAM_BIN, which names
   *  its own file. */
  const host = absResolved === null && !explicit ? hostOamBinary(bin) : null;
  /** Publish only if no reset landed while we were awaiting the spawn. The
   *  result is still RETURNED to this call's own caller either way -- it is
   *  correct for the state it observed; it just must not become the cache a
   *  post-reset caller reads. */
  const publish = (probe: OamProbe, ttlMs?: number): OamProbe => {
    if (generation === oamProbeGeneration) {
      oamProbeCache = probe;
      oamProbeCacheExpiresAt = ttlMs === undefined ? undefined : Date.now() + ttlMs;
    }
    return probe;
  };
  // The refusal applies to the REAL spawn path only. `absResolved` comes from
  // THIS process's PATH, so an injected `run` (tests, and any embedder passing
  // a stand-in) says nothing about which file would spawn -- the same rule the
  // identity gate below already applies -- and gating it keeps the suite
  // host-independent on a machine whose agent shell has a build-tree oam first
  // on PATH (the exact condition this rule exists to refuse).
  //
  // The path tested is the file that would SPAWN, which is not always
  // `absResolved`: an OAM_BIN spelled relatively, or without its .exe, has no
  // persistable absolute form yet runs all the same (see explicitBinOnDisk).
  const spawnTarget = absResolved ?? (explicit ? explicitBinOnDisk(bin) : (host?.path ?? null));
  if (run === spawnVersionProbe && spawnTarget !== null && isBuildTreePath(spawnTarget)) {
    // A build-tree binary is refused by PATH TEXT, before any spawn: `run` is
    // never called, so a dev build cannot even answer --version here. Same
    // rule typed applies to its own runtime manifest (gen-runtime-manifest.mjs)
    // and Yaw applies to hook runtime candidates: version strings do not carry
    // build identity -- the target/release copy on this machine reported the
    // same `oam 0.9.0` as the installed ones while carrying code the installs
    // did not. Returning here also keeps it out of the verdict cache below: no
    // dev build can be blessed under a version its uncommitted code does not
    // earn. The fix differs by who chose the path: an explicit OAM_BIN is fixed
    // by editing OAM_BIN (resolveOamSpawn's failure branch says so with its own
    // wording); a bare name landing here means a build dir sits EARLIER on PATH
    // than the install, fixed by PATH order.
    log("warn", "oam resolves to a local build-tree binary; falling back to node for this process", {
      bin: spawnTarget,
      fix: oamBuildTreeFix(CURRENT_OS, explicit),
      thenRestart: "restart yaw-mcp; this probe is cached for the process lifetime",
    });
    return publish({
      bin: null,
      binPath: null,
      version: null,
      belowMin: false,
      failure: "build-tree",
      failureDetail: `${spawnTarget} is a compiler output binary (build-tree), not a release`,
      viaOamBin: explicit,
    });
  }
  /** The cross-process verdict cache applies only to the REAL probe: an
   *  injected runner is a stand-in binary whose answer says nothing about the
   *  file on disk. Keyed on the absolute path the bare name resolves to, so a
   *  PATH change that swaps binaries is a different key -- or, with nothing on
   *  PATH, on the host binary (`host`), whose verdict is written below only
   *  when the answer is provably its own. Null -- nothing read
   *  or written -- when the binary cannot be located or stat'ed. A build-tree
   *  binary never reaches this: the refusal above returns first. */
  const identity = (() => {
    if (run !== spawnVersionProbe) return null;
    const keyPath = absResolved ?? host?.path ?? null;
    return keyPath ? oamBinaryIdentity(keyPath) : null;
  })();
  /** Run the probe, retrying ONLY a timeout, and only once -- the same rule
   *  uv-bootstrap's resolveUv applies to its PATH probe. Every other rejection
   *  (ENOENT, a non-zero exit, EACCES) is a real answer and reaches the catch
   *  below on the first attempt, so the routine oam-absent path pays nothing
   *  for this. A timeout is not an answer: a saturated machine can push a
   *  working binary past OAM_PROBE_TIMEOUT_MS, and every sidecar spawned
   *  while that verdict stands lands on node. (A timeout verdict now lapses
   *  after OAM_PROBE_TIMEOUT_RECHECK_MS instead of standing for the process
   *  lifetime, but the connects inside that window still pay for it.)
   *
   *  The retry runs inside the collapsed probe (oamProbeInFlight), so racing
   *  connects share it rather than each starting their own. A wedged oam -- the
   *  D-state case spawnVersionProbe exists for -- costs one more
   *  OAM_PROBE_TIMEOUT_MS window and one more detached child per process, and
   *  that window passes before upstream.ts arms its connect timer, so it is
   *  not charged against MCP_CONNECT_TIMEOUT. */
  const runRetryingTimeout = async (): Promise<string> => {
    try {
      return await run(bin);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== "ETIMEDOUT") throw err;
      // Debug, not warn: nothing has been decided yet. The warn below fires
      // only if the second attempt times out as well.
      log("debug", "oam --version timed out; retrying once before falling back to node", {
        timeoutMs: OAM_PROBE_TIMEOUT_MS,
        bin,
      });
      return await run(bin);
    }
  };
  try {
    // A remembered answer BELOW the floor is not trusted: it is re-asked. The
    // remedy the below-min warn names is `oam self-update` plus a restart, and
    // a PATH shim or wrapper keeps its identity across that update -- so
    // serving the old answer would keep this machine on node after the very
    // fix the user was told to run. Below-min lands on node either way, so the
    // probe it costs is only ever paid on a machine already off oam.
    const cached = identity ? readOamVerdict(identity) : undefined;
    const remembered = typeof cached === "string" && compareVersions(cached, MIN_OAM_VERSION) < 0 ? undefined : cached;
    let version: string | null;
    if (remembered !== undefined) {
      version = remembered;
      log("debug", "oam --version answered from the per-binary cache", { bin, oamVersion: version });
    } else {
      version = parseOamVersion(await runRetryingTimeout());
      // Only a CLEAN exit reaches this line -- every failure threw -- so this
      // is an answer about the binary and safe to share with later launches.
      // For the host candidate there is one more condition: the answer is
      // recorded against that file only when it is the host's own version. A
      // different one came from some other oam the OS found for the bare name,
      // and writing it here would describe a binary by another's answer.
      if (identity && (absResolved !== null || version === host?.version)) void writeOamVerdict(identity, version);
    }
    if (version !== null && compareVersions(version, MIN_OAM_VERSION) < 0) {
      log("warn", "oam is installed but below the minimum supported version; falling back to node", {
        // The full token, prerelease suffix included: a build reporting
        // "0.8.3-rc.1" against a 0.8.3 floor lands here deliberately (semver
        // ranks a prerelease below its release), and naming it as "0.8.3" would
        // make this line look like a comparator bug.
        oamVersion: version,
        minVersion: MIN_OAM_VERSION,
        // The floor is a released oam (the last one verify:oam-floor passed
        // on), so below-min always means out of date, and oam updates itself
        // in place. oam is not published to npm, so no installer puts a copy
        // anywhere a package manager would own -- and 0.24.0 removed even the
        // old node_modules-tree refusal -- so the one remedy below needs no
        // special-casing (nor do its copies in doctor, install, upgrade and
        // verify-oam-floor).
        updateWith: "oam self-update",
        // ...but updating alone changes nothing here. A non-timeout verdict
        // like this one is cached for the process lifetime and only cleared by
        // a test hook (only a timeout verdict lapses, after
        // OAM_PROBE_TIMEOUT_RECHECK_MS), so every oam-hosted (node/npx) server keeps landing
        // on node until the broker restarts -- and an MCP broker under a
        // desktop client lives for days. Without this the user runs the update,
        // sees no further log line, and reads a working fix as a fix that did
        // not work. The generic failure warns say "for this process" for the
        // same reason; the timeout warn says it is probed again instead.
        thenRestart: "restart yaw-mcp; this probe is cached for the process lifetime",
      });
      return publish({ bin: null, binPath: null, version, belowMin: true, failure: null, failureDetail: null });
    }
    if (version === null) {
      // A clean exit with nothing version-shaped in stdout is treated as
      // usable -- a working --version proves oam exists, and refusing on a
      // future change to its output format would silently disable every
      // oam-hosted (node/npx) server (see probeOam's doc). No released oam has printed this
      // way: clap writes --version to stdout, the one stream the probe pipes.
      // But it means the MIN_OAM_VERSION gate above never ran
      // for this binary, so the "old builds hang in ways that read as server
      // bugs" class it guards is back on the table with nothing said about it.
      // Debug rather than warn: the binary works, and this is diagnostic
      // context for a hang, not something the user must act on.
      log("debug", "oam --version printed no parsable version; the minimum-version gate did not run for this binary", {
        bin,
        minVersion: MIN_OAM_VERSION,
      });
    }
    return publish({
      bin,
      // Resolved once (absResolved, above), alongside the probe, so the install
      // path never has to re-derive it (or spawn `where`/`which`). The probe
      // ran the bare name only on a verdict-cache miss; on a hit nothing was
      // spawned here and this path is the whole evidence (see OamProbe.bin).
      //
      // With nothing on PATH, the host binary stands in -- only when the
      // version that came back is the host's own (hostOamBinary). An
      // unparseable version (null) never equals it, so that case stays
      // unlocated, as it was.
      binPath: absResolved ?? (host !== null && version === host.version ? winNormalize(host.path) : null),
      version,
      belowMin: false,
      failure: null,
      failureDetail: null,
    });
  } catch (err) {
    // "oam is not installed" is the expected, silent case -- an ENOENT on the
    // bare name we guessed is routine, and logging it would be noise on every
    // node-only setup. An ENOENT on an OAM_BIN the user SET is not that case at
    // all (see `explicit` above); it gets the same treatment as a broken oam.
    //
    // EVERY other failure is not routine: oam IS on disk and did not produce a
    // usable --version. Since the probe result is cached for the process
    // lifetime, that one outcome silently downgrades every oam-hosted (node/npx) server to
    // node until restart, with nothing to explain why. So warn once, matching
    // the belowMin path, and let the timeout keep its own message -- it is the
    // only failure with an actionable budget attached to it. A timeout reaches
    // here only after runRetryingTimeout's second attempt timed out too.
    const code = (err as { code?: unknown } | null)?.code;
    /** ENOENT is absence ONLY when the name was ours to guess. */
    const absent = code === "ENOENT" && !explicit;
    /** A .cmd/.bat OAM_BIN on Windows. spawnVersionProbe runs shell:false
     *  (deliberately -- see the spawn options there), and Node refuses to
     *  spawn a batch shim without a shell: EINVAL, before the file is ever
     *  read. That is not a broken oam, it is a shim that needs a shell -- say
     *  so, or the generic warn below reports a working install as
     *  "--version failed". Only the shim case is classified; an .exe that
     *  EINVALs is still a real failure and takes the generic branch. */
    const shellShim = isShellShimSpawnRefusal(code, bin);
    if (code === "ETIMEDOUT") {
      log(
        "warn",
        "oam did not respond to --version twice; falling back to node for now (probed again on a later connect)",
        {
          timeoutMs: OAM_PROBE_TIMEOUT_MS,
          recheckAfterMs: OAM_PROBE_TIMEOUT_RECHECK_MS,
          bin,
        },
      );
    } else if (shellShim) {
      log(
        "warn",
        "OAM_BIN names a .cmd/.bat shim, which needs a shell the version probe does not use; falling back to node for this process",
        { bin, hint: "point OAM_BIN at the oam .exe the shim wraps" },
      );
    } else if (code !== "ENOENT") {
      // A non-zero exit, a signal death, an EACCES on a non-executable file,
      // or a spawn that threw outright. All of them mean a present-but-broken
      // oam, which is worth strictly more noise than an absent one.
      log("warn", "oam --version failed; falling back to node for this process", {
        bin,
        error: err instanceof Error ? err.message : String(err),
      });
    } else if (explicit) {
      // The stale-OAM_BIN case. Named separately from the line above because
      // the fix is different: nothing is broken, the variable points somewhere
      // that no longer exists, and the path it names is the whole message.
      log("warn", "OAM_BIN points at a path that does not exist; falling back to node for this process", {
        bin,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // A guessed-name ENOENT is absence, not a failure -- see OamProbeFailure.
    // Everything else, an explicit OAM_BIN that resolves to nothing included, is
    // an oam the user believes they have, which doctor must not report as "not
    // installed".
    // A timeout is the one verdict about the MOMENT rather than the binary:
    // it stands for OAM_PROBE_TIMEOUT_RECHECK_MS, not the process lifetime.
    return publish(
      {
        bin: null,
        binPath: null,
        version: null,
        belowMin: false,
        failure: absent ? null : classifyProbeFailure(err),
        failureDetail: absent
          ? null
          : shellShim
            ? `${bin} is a .cmd/.bat shim and the version probe spawns without a shell; point OAM_BIN at the .exe it wraps`
            : err instanceof Error
              ? err.message
              : String(err),
      },
      code === "ETIMEDOUT" ? OAM_PROBE_TIMEOUT_RECHECK_MS : undefined,
    );
  }
}

// There used to be an `oamBin()` convenience here -- `(await probeOam()).bin`.
// It had no callers, and it was the one API shape in this module that ERASED
// the below-min distinction the rest of it carefully preserves: probeOam
// returns `belowMin`, and both consumers branch on it (doctor-cmd's runtime
// line, default-runtime's "oam-below-min" verdict) to say "oam is out of date"
// rather than "oam is not installed". A future caller reaching for the
// convenient one-liner would have silently lost that, so it is gone rather
// than kept as an attractive nuisance -- `(await probeOam()).bin` is the same
// length and does not throw the distinction away invisibly.

/** Reset the cached oam-binary probe (test hook). Bumps the generation so a
 *  probe still in flight cannot publish its result afterwards. */
export function resetOamBinCache(): void {
  warnedOamUnavailable.clear();
  oamProbeCache = undefined;
  oamProbeCacheExpiresAt = undefined;
  oamProbeInFlight = undefined;
  oamProbeGeneration++;
  // Cleared here too so the once-per-package pinned notice does not leak
  // across cases in tests that already reset the probe.
  pinnedReported.clear();
}

export interface OamRewriteDeps {
  /** The oam binary, or null when oam is unavailable (-> Node fallback). */
  oamBin: string | null;
  /** Resolve a package name to an on-disk entry, or null if unresolvable.
   *  `wantVersion` is the exact version the spec pinned, or null when it named
   *  a tag or nothing -- the resolver must return null rather than a copy that
   *  declares something else, because `oam run <entry>` has no way to honour a
   *  pin the path does not already satisfy. */
  resolveEntry: (pkg: string, wantVersion: string | null) => string | null;
}

/** Trailing Windows executable extension. A config's `command` may carry one
 *  (`node.exe`, `npx.cmd` -- npm ships both shims), and it says nothing about
 *  what the program IS.
 *
 *  Case-INSENSITIVE, because Windows is: a hand-written or installer-generated
 *  config carries `NODE.EXE` as readily as `node.exe`, and the whole point of
 *  the basename match below is that every real shape of the same launcher is
 *  recognised. Matching only lowercase left `C:\Program Files\nodejs\NODE.EXE`
 *  classified as not-Node, so an oam-hosted server silently ran on node forever
 *  and doctor -- which calls the same helper -- agreed with the spawn, leaving
 *  nothing anywhere to explain why the opt-in did nothing. */
const WIN_EXE_EXT = /\.(?:exe|cmd|bat)$/i;

/** A command's launcher name: the basename (either separator), minus a
 *  trailing Windows executable extension (WIN_EXE_EXT: exe, cmd, bat --
 *  not ps1), lowercased. `C:\Program Files\nodejs\NODE.EXE` -> `node`. */
export function launcherBasename(command: string): string {
  return (command.split(/[\\/]/).pop() ?? command).replace(WIN_EXE_EXT, "").toLowerCase();
}

/**
 * Which Node launcher a command names, or null for anything else.
 *
 * Matched on the BASENAME, with any Windows executable extension removed, so
 * every real shape of the same launcher is recognised: `node`, `node.exe`,
 * `/usr/local/bin/node`, `C:\Program Files\nodejs\node.exe`, an nvm/volta shim,
 * `npx.cmd`. Exact string equality against "node"/"npx" -- which is what this
 * replaced -- silently opted those launches out of the oam runtime, and an
 * absolute interpreter path is an ordinary MCP config shape, not an edge case.
 * README's "only non-Node launches are left alone" is only true with this.
 *
 * Exported because doctor answers the same question independently
 * (default-runtime.ts, the `not-node-command` verdict) and the two MUST agree:
 * a spawn that hosts on oam while doctor reports node is a worse failure than
 * either behaviour on its own.
 */
export function nodeLaunchKind(command: string): "node" | "npx" | null {
  const base = launcherBasename(command);
  if (base === "node") return "node";
  if (base === "npx") return "npx";
  return null;
}

/** Entry extensions oam type-checks; it never checks any other entry. oam
 *  through 0.19.0 defaulted `oam run` to `--check warn`, which spawned tsgo
 *  alongside a TypeScript server; from 0.19.1 (#412, below the floor) the
 *  default is `off` -- a type-erroring entry runs and exits 0 -- and
 *  `--no-check` is still accepted. */
const TS_ENTRY_RE = /\.[mc]?ts$/i;

/** A positive whole number: the conservative shape yaw-mcp passes to oam for
 *  `--max-http-header-size`. Both runtimes accept looser values for that
 *  flag (`abc`, `0`, `05` all run on oam 0.20.0 and node 22, measured), so
 *  this guards no divergence; a value outside it simply stays on node. Also
 *  the shape of `--max-old-space-size` (see {@link HEAP_MB}). */
const POSITIVE_INT = /^[1-9]\d*$/;

/** A heap cap in MB that yaw-mcp carries onto `oam run`: any positive whole
 *  number.
 *
 *  No minimum: from oam 0.20.1 (below the floor) oam raises a cap under 16 MB to 16 MB
 *  and runs (YawLabs/oam#479), from every source -- the launch flag,
 *  NODE_OPTIONS and OAM_MAX_HEAP_MB -- and an OOM banner then reads "set by
 *  --max-old-space-size to 5 MB, raised to oam's 16 MB minimum" (measured on
 *  0.20.1, win-arm64, 2026-11-12: =1 through =15 all run with a 22 MB V8
 *  heap_size_limit, the same as =16). 0.20.0 failed at 1-6 MB before the
 *  entry ran (exit 3, "GC during deserialization") and ran out of heap at 7,
 *  so 1.1.11 kept anything below 16 on node. node itself dies at 1-3 (its own
 *  heap OOM) and starts from 4, so at 1-3 oam now runs a launch node cannot;
 *  that difference only turns a server that would die into one that starts.
 *  The effective cap still differs at every size, as it always has: oam's
 *  heap_size_limit sits about 6 MB above the number and node's about 48
 *  (measured: =16 gives oam 22 MB, node 64).
 *
 *  The shape: from 0.20.0 oam refuses a non-whole-number value (abc, 512m,
 *  1.5, 0x10) exactly as node does -- exit 9 with node's "illegal value ...
 *  of type size_t" lines (measured again on 0.20.1) -- so such a launch dies
 *  on either runtime, and keeping it on node keeps the familiar error. `=0`
 *  still diverges: node reads it as "use the default", while oam ignores it
 *  and keeps OAM_MAX_HEAP_MB or its own cap. A leading zero, `+` or space
 *  (`05`, `+5`, `" 5"`) crashed oam 0.20.0 and runs on 0.20.1 and node alike
 *  (measured), but stays on node anyway: nobody writes a cap that way, and
 *  the conservative shape is the one {@link POSITIVE_INT} already pins. */
const HEAP_MB = POSITIVE_INT;

/**
 * Node runtime flags yaw-mcp carries from a `node` launch onto `oam run`, each
 * VERIFIED against a real oam by running `oam run <flag> probe.js` beside
 * `node <flag> probe.js` and comparing what the flag changed. First against
 * oam 0.19.5 (then the floor) on 2026-11-09; re-measured against 0.22.0 (then
 * the floor, its Node-26-target work having reworked both execArgv and the
 * flag tables) on 2026-11-28, with the local node at v26.13.1 -- the parity
 * target oam 0.22.0 pins -- re-run on 0.23.0 and again on 0.23.1, where every
 * flag behaved the same, and re-measured on 0.27.0 (then the floor) on
 * 2026-12-20 with the local node at v26.15.1. The flag tables DID move in
 * 0.27.0: `NODE_STYLE_FLAGS` in `crates/oam_cli/src/main.rs` gained
 * `--enable-source-maps` / `--no-enable-source-maps` and `SPACED_VALUE_FLAGS`
 * gained `--process-timeout` (the slice holding them was one unchanged blob
 * from v0.22.0 through v0.26.0), and `process.execArgv` now lists the node
 * flags in argv order and as spelled rather than in a fixed bucket order.
 * Re-measured on 0.28.0 (then the floor) on 2026-12-21 with the local node
 * at v26.15.1: the flag tables did not move -- `NODE_STYLE_FLAGS` and
 * `SPACED_VALUE_FLAGS` are byte-identical between tags v0.27.0 and v0.28.0,
 * and every hostable flag and exclusion behaves the same -- so 0.28.0's
 * changes are under the runtime (execArgv eval tokens, Hash#update on
 * detached views, a single read of windowsVerbatimArguments, the newest
 * code-cache blob kept, `process.kill(self)` skipping the child scan) and
 * the package manager. Re-measured on 0.29.0 (then the floor) on 2026-12-23:
 * the whole `crates/oam_cli/src/main.rs` is byte-identical between tags
 * v0.28.0 and v0.29.0, so the flag tables cannot have moved either -- 0.29.0
 * touches only the conformance harness.
 * On every oam at or above the floor the
 * oam-runtime-contract test confirms each one is accepted and kept in
 * execArgv. oam accepts more (its NODE_STYLE_FLAGS,
 * crates/oam_cli/src/main.rs); this list is the subset whose behavior matched
 * node for a sidecar, and it is deliberately conservative -- a flag missing
 * here costs a node launch, a wrong one hosts a server that behaves
 * differently from the launch it replaced.
 *
 * Boolean flags (bare only: `--no-warnings=true` is accepted by node and
 * refused by oam's parser, measured):
 *   --no-warnings, --no-deprecation        the warning is suppressed on both
 *   --trace-warnings, --trace-deprecation  both print the warning with a stack
 *                                          (oam's omits node's internal frames)
 *   --throw-deprecation                    both throw on a deprecation, exit 1
 *   --trace-uncaught                       both print "Thrown at:" on an
 *                                          uncaught throw
 *   --expose-gc                            globalThis.gc is callable on both
 *   --pending-deprecation                  both emit node's once-per-process
 *                                          [DEP0111] for process.binding()
 *                                          (0.27.0, measured; earlier oam
 *                                          emitted nothing). The internalBinding
 *                                          ('util') typechecker wrappers warn
 *                                          DEP0103 under --expose-internals on
 *                                          both, and DEP0005 (new Buffer) is at
 *                                          parity; one residual diff: DEP0104
 *                                          (process.env non-primitive) fires
 *                                          per assignment on oam where node
 *                                          warns once -- stderr repeat count
 *                                          only, and the `=` form oam refuses
 *                                          is already kept on node
 *
 * Value flags (the `--flag=value` form only, value checked):
 *   --max-old-space-size=N    the heap cap, N >= 1 (see HEAP_MB). oam sets it
 *                             for this process only (from 0.20.0 it is not
 *                             exported as OAM_MAX_HEAP_MB, so the server's
 *                             own children do not inherit it, as on node);
 *                             an N-MB cap ends in exit 134 + error[OAM-RT-OOM]
 *                             "set by --max-old-space-size" (N < 16 runs on
 *                             16, and the banner says it was raised)
 *   --max-http-header-size=N  http.maxHeaderSize reads N on both
 *   --dns-result-order=V      dns.getDefaultResultOrder() reads V on both;
 *                             verbatim, ipv4first and ipv6first
 *   --disable-warning=CODE    the named warning is suppressed on both
 *   --title=NAME              process.title reads NAME on both, and both keep
 *                             the flag in execArgv (node as given, oam as
 *                             --title=NAME even when node was given the
 *                             spaced form -- but the rewrite only emits `=`)
 *   --env-file=PATH           the file's pairs land in env on both; a missing
 *                             file exits 9 with node's message on both
 *                             (oam prints its notice on stderr)
 *   --env-file-if-exists=PATH same, and a missing file is a stderr notice and
 *                             exit 0 on both
 *   --process-timeout=DUR     DUR is a positive whole number + ms|s|m|h (the
 *                             regex is conservative: it rejects values above
 *                             node's ceiling of 9223372036854 ms, which oam
 *                             accepts as a silent no-timeout). From 0.27.0
 *                             both enforce the deadline from process start,
 *                             exit 124 without running beforeExit/exit, keep
 *                             it in execArgv as spelled (argv order, `=30s`
 *                             one token and `30s` two), inherit it into a
 *                             fork() child, and refuse it in NODE_OPTIONS
 *                             with the same exit 9. At the deadline oam's
 *                             stderr says `after 1000ms` where node echoes
 *                             `1s` and adds its event-loop report lines --
 *                             wording only, the same tolerance as
 *                             --trace-deprecation's missing internal frames.
 *                             `--report-on-process-timeout` stays off (oam
 *                             refuses it, see the exclusions)
 *
 * Left off, and why (each measured on 0.22.0 unless noted) -- the
 * individually-reasoned ones are OAM_NODE_FLAG_EXCLUSIONS below, which the
 * real-oam contract test re-measures on every run:
 *   --enable-source-maps       accepted and reflected on oam 0.27.0, but it
 *                              switches nothing: the transpiled-TS remap is
 *                              always on and a plain JS file's declared source
 *                              map is never applied, where node with the flag
 *                              remaps stack frames and getCallSites({sourceMap})
 *                              and reports process.sourceMapsEnabled (measured
 *                              2026-12-20)
 *   --report-on-process-timeout  oam exits 9 "not supported: oam does not
 *                              write diagnostic reports" where node runs
 *                              (0.27.0, measured)
 *   --inspect*                 a debugger port is not a sidecar launch; also
 *                              an oam run option, not a node-style flag
 *   --permission, --allow-*, --expose-internals, --allow-natives-syntax,
 *   --experimental-vm-modules, --insecure-http-parser, and everything else
 *                              not verified here (not run)
 *
 * The spaced form (`--max-old-space-size 4096`) is refused even though oam
 * 0.19.5 lifts it too: whether the next token is a value or the entry is a
 * question about node's own flag table, and `=` makes it unambiguous.
 */
export const OAM_HOSTABLE_NODE_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--no-warnings",
  "--no-deprecation",
  "--trace-warnings",
  "--trace-deprecation",
  "--throw-deprecation",
  "--trace-uncaught",
  "--expose-gc",
  "--pending-deprecation",
]);

/** A `--process-timeout` value: a positive whole number and a unit, no
 *  leading zero. Conservative against node's own ceiling (count * scale <=
 *  9223372036854 ms, i.e. uint64 nanoseconds): every match here is accepted
 *  by both runtimes and times out under both, while anything above it (which
 *  oam accepts as a silent no-timeout) stays on node. */
const PROCESS_TIMEOUT = /^(?:[1-9]\d{0,11}ms|[1-9]\d{0,8}s|[1-9]\d{0,7}m|[1-9]\d{0,5}h)$/;

export const OAM_HOSTABLE_NODE_VALUE_FLAGS: ReadonlyMap<string, RegExp> = new Map([
  ["--max-old-space-size", HEAP_MB],
  ["--max-http-header-size", POSITIVE_INT],
  ["--dns-result-order", /^(?:verbatim|ipv4first|ipv6first)$/],
  ["--disable-warning", /^[A-Za-z0-9_]+$/],
  ["--process-timeout", PROCESS_TIMEOUT],
  // Excluded since the 0.19.5-era measurement, which found oam dropping
  // these from execArgv; re-measured 2026-11-28 against oam 0.22.0 beside
  // node 26.13.1, all three take effect and stay in execArgv in the = form
  // (--title=abc -> ["--title=abc"] on both; --env-file's missing file exits
  // 9 on both, -if-exists' exits 0 with a stderr notice on both). The =
  // forms already behaved this way on 0.21.1 (measured the same day) -- what
  // 0.22.0 itself adds is --title's spaced-value form, which 0.21.1 refused
  // with a clap error. The path is arbitrary (node validates it at parse
  // time), so the check is only "non-empty"; the = spelling alone is not
  // the flag.
  ["--title", /^.+$/],
  ["--env-file", /^.+$/],
  ["--env-file-if-exists", /^.+$/],
]);

/**
 * Node flags that stay OFF the allowlist with a reason that is a CLAIM ABOUT
 * THE RUNTIMES -- one the oam-runtime-contract test re-measures against the
 * real oam (and, for the node side, the local node) on every run, so a floor
 * raise that changes the behavior under a reason FAILS THE SUITE instead of
 * leaving the exclusion silently stale -- which is how --title's was: it
 * dated from the 0.19.5-era measurement and survived three floor raises
 * unexamined, until a hand re-measure found oam had stopped dropping these
 * flags from execArgv.
 *
 * One entry per flag, with the observation the reason rests on:
 *
 *   refused-by-oam          oam exits non-zero WITHOUT running the entry
 *                           (e.g. a clap "unexpected argument" error). Stale
 *                           when oam starts accepting it -- the flag then
 *                           belongs on the allowlist IF its behavior also
 *                           matches node, which this check does not measure;
 *                           the suite output says to re-measure by hand.
 *   execArgv-dropped        oam runs the entry but leaves the flag out of
 *                           process.execArgv where node reflects it (node's
 *                           own contract: what it parsed goes back there).
 *                           Stale when oam starts retaining it.
 *   effect-diverges         both runtimes accept and retain the flag, but
 *                           its effect differs (--enable-source-maps: oam
 *                           0.27.0 accepts it and reflects it in execArgv,
 *                           but switches nothing -- a plain JS file's source
 *                           map is never applied, where node remaps stack
 *                           frames and getCallSites({sourceMap:true})).
 *                           Stale when the effects converge.
 *
 * What is deliberately NOT here: --inspect* (a debugger port is not a
 * sidecar launch -- policy, not measurement) and the catch-all ("not
 * verified", the conservative default). Policy cannot go stale; the
 * catch-all already fails safe in both directions: a flag missing from the
 * allowlist stays on node (the safe side), and moving oam's flag tables
 * around it does not change what yaw-mcp passes.
 */
export const OAM_NODE_FLAG_EXCLUSIONS: ReadonlyMap<
  string,
  { reason: "refused-by-oam" | "execArgv-dropped" | "effect-diverges" }
> = new Map([
  ["--enable-source-maps", { reason: "effect-diverges" }],
  ["--report-on-process-timeout", { reason: "refused-by-oam" }],
]);

/** Why {@link scanNodeLaunchFlags} kept a node launch on node:
 *    "unlisted"     -- a flag not on the allowlist (or a short flag)
 *    "spaced-value" -- an allowlisted value flag given without `=value`
 *    "bad-value"    -- an allowlisted value flag whose value fails its check,
 *                      or a boolean flag given `=value` */
export type NodeFlagRefusal = "unlisted" | "spaced-value" | "bad-value";

/**
 * Split a `node` launch's argv into the node runtime flags ahead of the entry,
 * the entry, and the script's own args -- or say why oam cannot take it.
 *
 *   entry     every leading flag is on the allowlist above; `flags` carries
 *             them verbatim, in order
 *   no-entry  nothing to run: the argv is empty, holds only allowlisted flags,
 *             or the entry slot is an empty string
 *   refused   the first leading flag oam cannot take; `flag` is its NAME only
 *             (the text before any `=`), because the value can be a path or
 *             anything else the config carries, and this reaches logs
 *
 * ONE helper, because two callers must answer it identically: rewriteForOam
 * (which emits the launch) and default-runtime's describeLaunchShape (which is
 * what doctor and `sidecars install` print). Two copies of the allowlist are
 * how doctor ends up reporting node for a server the spawn hosts on oam.
 */
export function scanNodeLaunchFlags(
  args: readonly string[],
):
  | { kind: "entry"; flags: string[]; entry: string; rest: string[] }
  | { kind: "no-entry" }
  | { kind: "refused"; flag: string; why: NodeFlagRefusal } {
  const flags: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("-")) {
      if (a === "") return { kind: "no-entry" };
      return { kind: "entry", flags, entry: a, rest: args.slice(i + 1) };
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    if (OAM_HOSTABLE_NODE_BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) return { kind: "refused", flag: name, why: "bad-value" };
    } else {
      const valueRe = OAM_HOSTABLE_NODE_VALUE_FLAGS.get(name);
      if (valueRe === undefined) return { kind: "refused", flag: name, why: "unlisted" };
      if (eq === -1) return { kind: "refused", flag: name, why: "spaced-value" };
      if (!valueRe.test(a.slice(eq + 1))) return { kind: "refused", flag: name, why: "bad-value" };
    }
    flags.push(a);
  }
  return { kind: "no-entry" };
}

/** The plain-English reason a node flag kept a launch on node. One wording,
 *  shared by rewriteForOam's debug line and doctor's per-server reason. */
export function describeNodeFlagRefusal(flag: string, why: NodeFlagRefusal): string {
  if (why === "spaced-value") {
    return `the node launch gives ${flag} its value as a separate argument; yaw-mcp hosts it on oam only as ${flag}=<value>`;
  }
  if (why === "bad-value") return `the node launch gives ${flag} a value yaw-mcp does not pass to oam`;
  return `the node launch carries the node flag ${flag}, which yaw-mcp does not host on oam`;
}

/**
 * `oam run` options that take their value as the NEXT argv token when given
 * without `=`: oam's own clap options (--check, --record, --replay) and the
 * node-style flags oam lifts with a spaced value
 * (lift_node_flags_after_subcommand and SPACED_VALUE_FLAGS in
 * crates/oam_cli/src/main.rs, one unchanged blob from tag v0.22.0 through
 * v0.26.0, measured 2026-12-18; --title joined
 * the spaced set in 0.22.0 and --process-timeout in 0.27.0, measured
 * 2026-12-20). A parser looking for the entry in an `oam [flags] run [flags]
 * <entry>` argv has to skip the value too, or `run --check warn x.ts` reads
 * `warn` as the entry. One asymmetry, measured on 0.22.0 (2026-11-28):
 * oam's spaced_value_may_start_with_dash names three flags, but only
 * --max-old-space-size actually consumes a dash-led next token (a -5 cap is
 * node's own shape); --env-file and --env-file-if-exists refuse one with a
 * clap "unexpected argument" error (exit 2) before the lift. The mirrors
 * keep the "only a non-dash-led token is a value" rule for every flag here,
 * which agrees with oam on every entry that says which file to run and
 * diverges only on an argv oam itself refuses to run.
 */
export const OAM_SPACED_VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--check",
  "--record",
  "--replay",
  "--env-file",
  "--env-file-if-exists",
  "--input-type",
  "--max-http-header-size",
  "--max-old-space-size",
  "--v8-pool-size",
  "--trace-require-module",
  "--dns-result-order",
  "--disable-warning",
  "--redirect-warnings",
  "--allow-fs-read",
  "--allow-fs-write",
  "--title",
  "--process-timeout",
]);

/**
 * Pure rewrite of a Node-based launch to `oam run`. Returns {command,args}
 * UNCHANGED for the Node-fallback cases described in the module header.
 *   node <entry> [..rest]      -> oam run <entry> [-- ..rest]
 *   node <entry>.ts [..rest]   -> oam run --no-check <entry>.ts [-- ..rest]
 *   node <flags> <entry> [..]  -> oam run <flags> [--no-check] <entry> [-- ..]
 *   npx [-y] <pkg> [..rest]    -> oam run <resolved> [-- ..rest]
 *
 * <flags> are node runtime flags, every one on scanNodeLaunchFlags'
 * allowlist. They go right after `run` and BEFORE `--no-check`: oam 0.19.5
 * lifts node-style flags only from the block directly after the subcommand,
 * so `oam run --no-check --max-old-space-size=64 x.ts` is refused as an
 * unexpected argument while `oam run --max-old-space-size=64 --no-check x.ts`
 * runs (both measured).
 */
export function rewriteForOam(
  command: string,
  args: string[],
  deps: OamRewriteDeps,
): { command: string; args: string[] } {
  const bin = deps.oamBin;
  if (!bin) return { command, args };

  const toOam = (entry: string, rest: string[], nodeFlags: readonly string[] = []) => {
    // oam through 0.19.0 type-checked a TypeScript entry concurrently by
    // default (--check warn), spawning tsgo beside the sidecar and writing its
    // diagnostics into the 500-char boot-failure tail in place of the real
    // error. The rewrite is billed as a pure optimization of a launch node was
    // already going to run unchecked, so adding a check is not our call. From
    // 0.19.1 (#412; the floor is past it) `oam run` runs unchecked by default
    // and still accepts the flag, so `--no-check` is explicit intent rather
    // than a behavior change -- and it keeps the emitted argv in the shape
    // install writes into client configs (install-targets.ts), `run
    // --no-check <entry>`, which doctor and the heal pass parse
    // (oamRunEntryFromTokens skips the flags and takes the entry after them).
    // Node flags come first: oam lifts them only from directly after `run`.
    const flags = [...nodeFlags, ...(TS_ENTRY_RE.test(entry) ? ["--no-check"] : [])];
    return {
      command: bin,
      args: rest.length > 0 ? ["run", ...flags, entry, "--", ...rest] : ["run", ...flags, entry],
    };
  };

  const kind = nodeLaunchKind(command);

  if (kind === "node") {
    // Leading node runtime flags ride along when every one of them is on the
    // verified allowlist (scanNodeLaunchFlags); any other flag -- one oam
    // refuses (--report-on-process-timeout), one whose effect differs there
    // (--enable-source-maps), or a value flag given spaced -- keeps the launch
    // on node, because the rest
    // of the argv cannot be split into flags and entry with confidence.
    const scan = scanNodeLaunchFlags(args);
    if (scan.kind === "no-entry") return { command, args };
    if (scan.kind === "refused") {
      // The flag NAME and the argv length, never the argv: the server's own
      // args follow the entry and can carry a token (see the npx line below).
      log("debug", "node launch carries a node flag yaw-mcp does not host on oam; staying on node", {
        flag: scan.flag,
        why: scan.why,
        argc: args.length,
      });
      return { command, args };
    }
    return toOam(scan.entry, scan.rest, scan.flags);
  }

  if (kind === "npx") {
    // Only -y/--yes are recognized, so any OTHER npx flag (--package, -p,
    // --node-options, ...) lands in `spec` and would be treated as the
    // package name. Staying on npx is the safe answer -- reimplementing
    // npx's arg parser here is not worth it -- but say WHY at debug level:
    // from the outside, an oam-hosted server quietly running on node is
    // indistinguishable from oam being absent.
    //
    // -y/--yes are skipped only where npx ITSELF consumes them: before the
    // spec. Everything after the spec belongs to the SERVER, so `rest` is
    // sliced from the original argv rather than from a filtered copy.
    // Filtering the whole list also ate a server's own trailing `--yes`, so
    // the oam launch and the npx fallback handed the child different
    // arguments -- the one thing this rewrite promises never to do. The scan
    // itself lives in npxSpecIndex, and the gate sequence built on it lives in
    // classifyNpxLaunch, so neither the managed rewrite below, doctor's report
    // nor sidecars-cmd's three collectors can drift from this one.
    const launch = classifyNpxLaunch(args);
    if (launch.kind === "no-spec") return { command, args };
    if (launch.kind === "flag-spec") {
      // The flag and the argv LENGTH, never the argv itself: everything after
      // the flag belongs to the server, and a server's args are where a token
      // rides (`--token <secret>`). The logger does no redaction, and
      // LOG_LEVEL=debug is exactly what support asks a user to turn on before
      // sending the client's log files over -- this was the one line in the
      // broker that copied a server's whole command line into them.
      log("debug", "npx launch carries flags yaw-mcp does not parse; staying on npx instead of oam", {
        flag: launch.flag,
        argc: args.length,
      });
      return { command, args };
    }
    if (launch.kind === "non-registry-spec") {
      log("debug", "npx spec is a git/path target, not a registry package; staying on npx instead of oam", {
        spec: launch.spec,
      });
      return { command, args };
    }
    // What the spec asks for version-wise. `oam run <entry>` runs whatever sits
    // at that path, so anything the resolver cannot prove has to keep npx --
    // npx re-resolves the spec against the registry and therefore honours it.
    if (launch.kind === "version-range") {
      log("debug", "npx spec constrains the version with a range yaw-mcp cannot evaluate; staying on npx", {
        package: launch.pkg,
        range: launch.range,
      });
      return { command, args };
    }
    const { pkg, wantVersion } = launch;
    const entry = deps.resolveEntry(pkg, wantVersion);
    if (!entry) {
      // oam run needs a real on-disk entry; it can't reproduce npx's
      // fetch-on-demand. Keep npx.
      //
      // Two different reasons land here and they send the reader to different
      // places, so they get different lines: nothing on disk at all (install it,
      // or leave it -- npx will fetch it) versus nothing on disk AT THE PINNED
      // VERSION, where npx is not a fallback but the only thing that can honour
      // the pin at all.
      if (wantVersion !== null) {
        log("debug", "no on-disk copy declares the pinned version; staying on npx so the pin is honoured", {
          package: pkg,
          version: wantVersion,
        });
      } else {
        log("debug", "npx package has no on-disk entry; staying on npx instead of oam", { package: pkg });
      }
      return { command, args };
    }
    return toOam(entry, launch.rest);
  }

  return { command, args };
}

/** What an npx launch's argv asks for, as far as the argv alone can say. */
export type NpxLaunch =
  /** No package named at all. */
  | { kind: "no-spec" }
  /** The first non -y/--yes token is a flag (--package, -p, --node-options...). */
  | { kind: "flag-spec"; flag: string }
  /** A git or path target (`github:owner/repo`, `./local-server`). */
  | { kind: "non-registry-spec"; spec: string }
  /** A registry package pinned to a version RANGE nothing here can evaluate.
   *  `spec` is the argv element as configured, for a report to quote. */
  | { kind: "version-range"; spec: string; pkg: string; range: string }
  /** A registry package, unpinned or pinned exactly: the one shape a rewrite
   *  may replace with an on-disk entry. `spec` is the argv element as
   *  configured; `rest` is the server's own argv tail, sliced after the spec and
   *  never filtered. */
  | { kind: "hostable"; spec: string; pkg: string; wantVersion: string | null; rest: string[] };

/**
 * The launch-shape gates of an npx argv, in ONE place: npxSpecIndex -> flag
 * spec -> isRegistrySpec -> specConstraint. Its callers -- rewriteForOam and
 * rewriteNpmToManagedNode here, describeLaunchShape in default-runtime.ts
 * (doctor's and `sidecars install`'s report), and sidecars-cmd.ts's three
 * collectors (what to install, and the two skip reports) -- have to agree gate
 * for gate, or a server is reported on one runtime and spawned on another, or
 * installed into a tree its spawn never reads. They used to each write the
 * sequence out, sharing only the predicates. Each caller still owns what it
 * does with a refusal (its log line, its report code, its skip list), and the
 * disk lookup that follows "hostable".
 *
 * Only -y/--yes are recognized as npx's own flags, and only ahead of the spec
 * (npxSpecIndex), so any other npx flag lands in the spec slot and is reported
 * as "flag-spec" rather than parsed.
 */
export function classifyNpxLaunch(args: readonly string[]): NpxLaunch {
  const specIdx = npxSpecIndex(args);
  const spec = specIdx === -1 ? undefined : args[specIdx];
  if (!spec) return { kind: "no-spec" };
  if (spec.startsWith("-")) return { kind: "flag-spec", flag: spec };
  // A git or path spec is not a package NAME, and resolveNpmEntry would look
  // it up as one -- path.join collapses the "." so `./local-server` becomes a
  // top-level `local-server`, a different program than the directory the
  // config points at. See isRegistrySpec.
  if (!isRegistrySpec(spec)) return { kind: "non-registry-spec", spec };
  const pkg = packageName(spec);
  const constraint = specConstraint(spec);
  if (constraint.kind === "range") return { kind: "version-range", spec, pkg, range: constraint.raw };
  return {
    kind: "hostable",
    spec,
    pkg,
    wantVersion: constraint.kind === "exact" ? constraint.version : null,
    rest: args.slice(specIdx + 1),
  };
}

/**
 * The node binary `rewriteNpmToManagedNode` spawns resolved entries with, or
 * null when none can be identified (-> stay on npx).
 *
 * `process.execPath` when it IS node -- the broker's own runtime, which is the
 * node guaranteed to exist for this process. When the broker itself runs on
 * another runtime (oam-hosted, `oam run dist/index.js`, where execPath names
 * the oam binary), fall back to resolving `node` off PATH: an npx launch on
 * PATH implies its sibling node is there too, and resolveBinAbsolute already
 * does that search the way the OS loader would (its result is guaranteed
 * absolute). Null there keeps npx -- spawning a node we cannot locate would
 * fail where npx still works.
 */
export function managedNodeBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): string | null {
  if (nodeLaunchKind(execPath) === "node") return execPath;
  return resolveBinAbsolute("node", env, platform);
}

/** Dependencies of {@link rewriteNpmToManagedNode}: the node binary to spawn
 *  with (null -> stay on npx) and the on-disk entry resolver. Same
 *  `resolveEntry(pkg, wantVersion)` contract as {@link OamRewriteDeps} --
 *  an exact pin must return null rather than a copy declaring something else.
 *  `nodeBin` may be a thunk: it is then called only once the launch has
 *  classified as hostable, so a launch the rewrite refuses anyway (flag spec,
 *  range, git/path spec) never pays the PATH walk managedNodeBin can cost. */
export interface ManagedRewriteDeps {
  nodeBin: string | null | (() => string | null);
  resolveEntry: (pkg: string, wantVersion: string | null) => string | null;
}

/**
 * Pure rewrite of an npx launch to the MANAGED sidecar tree (or any on-disk
 * copy resolveNpmEntry finds): the default spawn source on the paths where
 * oam does not take the launch -- `runtime: "node"`, oam absent or unusable,
 * a namespace an oam downgrade pinned, and every launch on a machine below
 * MIN_OAM_VERSION. Each of those used to spawn raw `npx pkg@latest`, which
 * re-resolves the spec against the registry on EVERY spawn -- every pane pays
 * that again. upstream.ts applies this AFTER the oam gate, so oam keeps the
 * host whenever it took the launch (an oam command is not nodeLaunchKind
 * "npx" and falls straight through).
 *
 *   npx [-y] <pkg> [...rest]  -> <nodeBin> <resolved entry> [...rest]
 *
 * Refuses exactly what rewriteForOam refuses, through the SAME gate sequence
 * (classifyNpxLaunch: npxSpecIndex -> flag spec -> isRegistrySpec ->
 * specConstraint; then resolveEntry null), because sidecars-cmd's collectors
 * partition the server set on those answers and a rule that lives in two
 * places can drop a server out of both reports (see collectNonRegistrySpecs).
 * In particular a version RANGE stays on npx: nothing here can evaluate
 * `^1.2.3` against an on-disk copy, and `^1.2.3` resolving to a 0.9.0 on
 * disk is the exact major-version jump specConstraint's doc exists to
 * prevent. The managed tree never holds a range-spec package either --
 * collectSidecarSpecs refuses to install one.
 *
 * Rest args ride through verbatim, sliced after the spec (npxSpecIndex) --
 * never filtered -- so the node child receives the same argv tail npx would
 * hand the server, and a server's own `--yes` is not eaten (the 0.74.2 bug).
 * No `--` separator: node passes everything after the entry script to the
 * script itself.
 *
 * Returns {command, args} UNCHANGED for every refusal -- a pure
 * optimization, never a correctness dependency (see the module header).
 */
export function rewriteNpmToManagedNode(
  command: string,
  args: string[],
  deps: ManagedRewriteDeps,
): { command: string; args: string[] } {
  // Launch kind FIRST: a docker/uvx/oam command was never npx, so a missing
  // node must not log "staying on npx" for it.
  if (nodeLaunchKind(command) !== "npx") return { command, args };
  const launch = classifyNpxLaunch(args);
  if (launch.kind === "no-spec") return { command, args };
  if (launch.kind === "flag-spec") {
    // The flag and the argv LENGTH, never the argv: everything after the flag
    // belongs to the server, and a server's args are where a token rides
    // (rewriteForOam's redaction rule, mirrored -- the logger does no
    // redaction and debug logs reach support tickets).
    log("debug", "npx launch carries flags yaw-mcp does not parse; staying on npx instead of the managed tree", {
      flag: launch.flag,
      argc: args.length,
    });
    return { command, args };
  }
  if (launch.kind === "non-registry-spec") {
    log("debug", "npx spec is a git/path target, not a registry package; staying on npx instead of the managed tree", {
      spec: launch.spec,
    });
    return { command, args };
  }
  // A range needs an evaluator this module deliberately does not carry --
  // see the doc comment. npx re-resolves it and honours it; `node <entry>`
  // runs whatever sits at the path.
  if (launch.kind === "version-range") {
    log("debug", "npx spec constrains the version with a range yaw-mcp cannot evaluate; staying on npx", {
      package: launch.pkg,
      range: launch.range,
    });
    return { command, args };
  }
  // The node binary is resolved only now, for a launch the rewrite would
  // actually take -- and before the entry lookup, which is a directory walk
  // of its own and pointless without a node to run the entry with.
  const nodeBin = typeof deps.nodeBin === "function" ? deps.nodeBin() : deps.nodeBin;
  if (!nodeBin) {
    log("debug", "no node binary located for the managed sidecar spawn; staying on npx", { command });
    return { command, args };
  }
  const { pkg, wantVersion } = launch;
  const entry = deps.resolveEntry(pkg, wantVersion);
  if (!entry) {
    // Two reasons, two lines -- same split as rewriteForOam: nothing on disk
    // at all (install it: `yaw-mcp sidecars install`) versus nothing AT THE
    // PINNED VERSION (npx is not a fallback there, it is the only thing that
    // can honour the pin).
    if (wantVersion !== null) {
      log("debug", "no on-disk copy declares the pinned version; staying on npx so the pin is honoured", {
        package: pkg,
        version: wantVersion,
      });
    } else {
      log("debug", "npx package has no on-disk entry; staying on npx instead of the managed tree", {
        package: pkg,
      });
    }
    return { command, args };
  }
  return { command: nodeBin, args: [entry, ...launch.rest] };
}

/** The path fragment that marks an npm `_npx` cache directory. Derived once:
 *  npxCacheNodeModules locates the cache with it and both resolvers CLASSIFY
 *  on it (cache copies are fine to spawn but wrong to persist, and they take
 *  different refresh advice), so three local copies of the same magic
 *  fragment is exactly how those three decisions drift apart. */
const NPX_CACHE_MARKER = `${sep}_npx${sep}`;

/** Every `_npx/<hash>/node_modules` under one `_npx` root, or `[]` when the
 *  root cannot be read -- `npm cache clean` during a long-lived broker's life,
 *  a pruned or unreadable directory. The catch is what keeps that a quiet node
 *  fallback instead of an unhandled throw on the connect path. ONE body for the
 *  two locators below, which differ only in how they find the root: a
 *  byte-identical copy in each is how the two came to be maintained apart. */
function npxHashNodeModules(npxRoot: string): string[] {
  try {
    return readdirSync(npxRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(npxRoot, e.name, "node_modules"));
  } catch {
    return [];
  }
}

/**
 * The `node_modules` directories of every npx install cache, derived from a
 * module path that lives under `_npx/<hash>/...`. When the broker is itself
 * launched via `npx -y @yawlabs/mcp`, its own location is inside one such
 * cache, so the SIBLING caches -- where other `npx -y <pkg>` servers were
 * fetched -- are reachable from here. Returns `[]` when the path is not under
 * an npx cache (e.g. a global or `node <abs>` launch).
 *
 * `fromUrl` is injectable for testing; it defaults to this module's own URL.
 */
export function npxCacheNodeModules(fromUrl: string = import.meta.url): string[] {
  let here: string;
  try {
    here = fileURLToPath(fromUrl);
  } catch {
    return [];
  }
  const idx = here.indexOf(NPX_CACHE_MARKER);
  if (idx === -1) return [];
  const npxRoot = here.slice(0, idx + NPX_CACHE_MARKER.length - sep.length); // ".../_npx"
  return npxHashNodeModules(npxRoot);
}

/**
 * An npmrc value, decoded the way npm's own ini parser decodes one.
 *
 * Worth doing properly because the two shapes a hand-written npmrc actually
 * contains are the two a naive `(.+?)\s*$` capture gets wrong, and both produce
 * a cache directory that does not exist -- after which readdirSync throws, the
 * npx-cache search finds nothing, and every npx sidecar quietly stays on npx,
 * indistinguishable from "no sidecars installed":
 *
 *   * An INLINE comment. `cache=/tmp/x ; scratch dir` is `/tmp/x` to npm; the
 *     naive capture takes the comment with it. (A comment on its own LINE was
 *     already handled -- by the `^\s*cache` anchor, which cannot match one --
 *     so the explicit `^\s*[;#]` guard that used to sit here was unreachable
 *     code guarding against the one case that could not occur.)
 *   * Quoting. A quoted value is unquoted, and a `\;` inside an unquoted one is
 *     a literal semicolon rather than the start of a comment.
 *
 * The backslash handling is the subtle part and it is why this mirrors ini
 * rather than simplifying: an escape that does NOT precede `\`, `;` or `#` is
 * kept WITH its backslash, which is the only reason a Windows
 * `cache=C:\Users\me\npm-cache` survives at all. A generic unescape would eat
 * every separator and hand back `C:Usersmenpm-cache`.
 */
function npmrcValue(raw: string): string {
  const v = raw.trim();
  const quoted = v.length > 1 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")));
  if (quoted) {
    if (v.startsWith('"')) {
      try {
        return JSON.parse(v) as string;
      } catch {
        // Not valid JSON -- a Windows path is the everyday case ("C:\Users\me"
        // has invalid JSON escapes). Take it literally, quotes removed.
        return v.slice(1, -1);
      }
    }
    return v.slice(1, -1);
  }
  let out = "";
  let esc = false;
  for (const c of v) {
    if (esc) {
      out += ";#\\".includes(c) ? c : `\\${c}`;
      esc = false;
      continue;
    }
    if (c === ";" || c === "#") break; // start of an inline comment
    if (c === "\\") {
      esc = true;
      continue;
    }
    out += c;
  }
  if (esc) out += "\\"; // a trailing lone backslash is itself
  return out.trim();
}

/** The `cache=` setting in an npmrc, or null when the file is absent or does
 *  not set one. npmrc is `key=value` per line with `;`/`#` comments.
 *
 *  The LAST `cache=` wins, because that is what npm's ini parser does: a
 *  duplicate key overwrites the earlier one as the file is parsed. Taking the
 *  first match instead resolved to a directory npm has stopped filling, the
 *  `_npx` readdir under it found nothing, and every npx sidecar quietly stayed
 *  on npx -- indistinguishable from "no sidecars installed".
 *
 *  `${VAR}` references are expanded from the environment, because npm's config
 *  layer does that to every value it loads from a file (@npmcli/config's
 *  envReplace) and `cache=${XDG_CACHE_HOME}/npm` is how a dotfiles repo writes
 *  a relocated cache. Left literal, the result was a directory that exists on
 *  no machine, readdirSync threw, and every npx sidecar quietly stayed on npx.
 *  Mirrored exactly, escapes included: `\${VAR}` is a literal `${VAR}` (an odd
 *  run of backslashes escapes), and a name the environment does not carry is
 *  left as written rather than replaced with "" -- which is what npm does too,
 *  unless the reference is written `${VAR?}`: npm's `?` modifier blanks an
 *  unset NAME to "", and the `?` is a modifier, not part of the name (see
 *  expandNpmrcEnv).
 *  Expanded BEFORE the `~/` step below, in npm's order.
 *
 *  `~/` is expanded, because npm expands it for path-typed config fields
 *  (@npmcli/config's parse-field) and `cache=~/.npm-cache` is a natural thing
 *  to write. Only the `~/` form, which is the only one npm itself expands -- a
 *  bare `~` or a Windows `~\` is left alone rather than resolved to something
 *  npm would not have resolved. */
function npmrcCache(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // Scan every line and keep the last hit -- see the last-key-wins note above.
  let last: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    // The anchor is what excludes a whole-line comment: `;cache=/x` does not
    // match `^\s*cache`.
    const m = /^\s*cache\s*=(.*)$/.exec(line);
    if (!m) continue;
    const value = expandNpmrcEnv(npmrcValue(m[1]));
    // An empty value is skipped rather than latched as "the last one": it
    // cannot name a directory, and treating it as the winner would let a
    // stray `cache=` line erase a real setting above it.
    if (!value) continue;
    last = value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  }
  return last;
}

/** npm's envReplace, verbatim in behaviour: npm 11's
 *  `@npmcli/config/lib/env-replace.js`, whose regex is
 *  `(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}`. `${NAME}` becomes the environment's
 *  value for NAME; `${NAME?}` becomes that value too, but an unset NAME
 *  blanks to the empty string instead of staying literal; without the `?` an
 *  unset NAME is left as the literal `${NAME}`; an odd number of backslashes
 *  ahead of it escapes (half of them survive, the reference stays literal);
 *  an even number is halved and the reference expands.
 *
 *  The `?` modifier and the `([^${}?]+)` name class are what a probe against
 *  the installed npm 11.21.3 showed the earlier regex got wrong: it put `?`
 *  in the name class, so `${XDG_CACHE_HOME?}` stayed literal where npm
 *  expands it or blanks it. oam 0.25.0 records its own expand() as an exact
 *  port of the same npm 11 file, verified against the real npm module by
 *  fuzz (YawLabs/oam#537). */
function expandNpmrcEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/g, (orig, esc: string, name: string, modifier?: string) => {
    if (esc.length % 2 === 1) return orig.slice((esc.length + 1) / 2);
    const fallback = modifier === "?" ? "" : `\${${name}}`;
    const val = env[name] !== undefined ? env[name] : fallback;
    return esc.slice(esc.length / 2) + val;
  });
}

// Memoized PER fromUrl: the answer cannot change within a process, and this
// sits behind the connect path. Keyed rather than a single slot because the
// result genuinely depends on the argument -- a single slot would make the
// first caller's fromUrl decide the answer for every later one, which is a
// parameter that silently stops mattering.
const npmCacheDirCache = new Map<string, string | null>();

/**
 * npm's cache directory -- the parent of `_npx`, where `npx -y <pkg>` puts the
 * package it fetched.
 *
 * Resolved WITHOUT shelling out to `npm config get cache`: that is ~half a
 * second of process spawn on a path that runs while an MCP client waits for
 * its tools. Instead this walks npm's own precedence order over the npmrc
 * files, which are plain text and cheap to read.
 *
 * The builtin npmrc is the one that matters in practice and the easy one to
 * forget: version managers (scoop, nvm, volta, asdf) relocate the cache there,
 * NOT in the user's `~/.npmrc`, so a resolver that checks only the user file
 * and the platform default misses the cache entirely on a managed install. It
 * lives beside npm itself in the global `node_modules`, which is exactly what
 * ownNodeModules() already computes -- `process.execPath` is no good for this,
 * because a shimmed install (scoop's `current` junction) points somewhere the
 * global tree is not.
 *
 * Returns null when nothing resolves, which just means "no npx cache to
 * search" -- callers fall back to node/npx as always.
 */
export function npmCacheDir(fromUrl: string = import.meta.url): string | null {
  const cached = npmCacheDirCache.get(fromUrl);
  if (cached !== undefined) return cached;
  const resolved = resolveNpmCacheDir(fromUrl);
  npmCacheDirCache.set(fromUrl, resolved);
  return resolved;
}

/** Reset the memoized npm cache dirs (test hook). */
export function resetNpmCacheDir(): void {
  npmCacheDirCache.clear();
}

function resolveNpmCacheDir(fromUrl: string): string | null {
  // npm's precedence, highest first.
  //
  // The env key is matched CASE-INSENSITIVELY because npm matches it that way:
  // it lowercases the `npm_config_` prefix when folding the environment into
  // config, so `NPM_CONFIG_CACHE` -- the spelling CI images and Dockerfiles
  // reach for, since the rest of their env is uppercase -- is applied by npm.
  // Reading only the lowercase spelling meant npm filled one cache while this
  // resolver scanned the `_npx` under a different one, and every npx sidecar
  // silently stayed on npx. A POSIX-only bug: process.env is already
  // case-insensitive on Windows, which is why it survived. If BOTH spellings
  // are set (a user error either way) the first one enumerated wins.
  const envKey = Object.keys(process.env).find((k) => /^npm_config_cache$/i.test(k));
  const fromEnv = envKey === undefined ? undefined : process.env[envKey];
  if (fromEnv) return fromEnv;

  const candidates = [join(homedir(), ".npmrc")];
  for (const nodeModules of ownNodeModules(fromUrl)) {
    // The GLOBAL npmrc is `<prefix>/etc/npmrc`, and how far the prefix sits
    // above the global root DIFFERS BY PLATFORM: Windows installs globals into
    // `<prefix>\node_modules` (prefix is one level up, so dirname IS the
    // prefix), POSIX into `<prefix>/lib/node_modules` (prefix is two levels
    // up). Only the one-level form used to be pushed, so on mac/Linux this
    // candidate was `$PREFIX/lib/etc/npmrc` -- a path npm never writes. A
    // `cache=` set in the real global npmrc was therefore never read, the
    // resolver fell through to the compiled-in default, and npmCacheNpxNodeModules
    // then scanned an `_npx` npm no longer writes to: every `npx -y <pkg>`
    // sidecar silently stayed on npx. Push BOTH shapes -- the one that does not
    // match the running layout simply does not exist, so the extra candidate
    // costs one failed read.
    //
    // NOT covered: npm's PROJECT config, which outranks the user file. npm
    // reads `.npmrc` at the localPrefix (the nearest ancestor with a
    // package.json / node_modules), not at the cwd, and approximating that walk
    // with `<cwd>/.npmrc` would read a file npm itself would ignore whenever the
    // broker is launched from a subdirectory. A missed project `cache=` costs a
    // fallback to npx; a wrongly-read one hosts sidecars out of a cache npm is
    // not filling, so the omission is the safe side of that trade.
    candidates.push(
      join(dirname(nodeModules), "etc", "npmrc"), // <prefix>/node_modules      (Windows)
      join(dirname(dirname(nodeModules)), "etc", "npmrc"), // <prefix>/lib/node_modules  (POSIX)
      join(nodeModules, "npm", "npmrc"), // builtin, beside npm itself
    );
  }
  // npm as it sits beside the running node itself. This is what covers a
  // broker that is NOT globally installed -- a repo checkout or a project
  // `node_modules` has no npm inside it, so the loop above finds nothing.
  const nodeDir = dirname(process.execPath);
  candidates.push(
    join(nodeDir, "node_modules", "npm", "npmrc"), // Windows layout
    join(nodeDir, "..", "lib", "node_modules", "npm", "npmrc"), // POSIX layout
  );
  for (const file of candidates) {
    const cache = npmrcCache(file);
    if (cache) return cache;
  }

  // npm's compiled-in default, used when no npmrc overrides it.
  const fallback =
    process.platform === "win32"
      ? process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "npm-cache")
      : join(homedir(), ".npm");
  return fallback && existsSync(fallback) ? fallback : null;
}

/**
 * Every `_npx/<hash>/node_modules` under npm's cache directory.
 *
 * The sibling npxCacheNodeModules() finds these too, but ONLY when the broker
 * itself was launched through npx, because it derives the cache root from the
 * broker's own module path. A globally installed broker has no `_npx` segment
 * in its path, so it saw nothing -- and `npm i -g @yawlabs/mcp` is precisely
 * what `install` recommends in order to host on oam. The result was that the
 * oam runtime silently did nothing for every `npx -y <pkg>` sidecar on the
 * most common install shape, while doctor still reported them as "oam".
 *
 * Locating the cache independently of the broker's own path is what closes
 * that gap.
 */
export function npmCacheNpxNodeModules(cacheDir: string | null): string[] {
  if (!cacheDir) return [];
  return npxHashNodeModules(join(cacheDir, "_npx"));
}

/**
 * The `node_modules` that contains the broker itself, derived from the LAST
 * `node_modules` segment of a module path. Lets the broker's own dependencies
 * be searched even when it is launched as a global / `node <abs>` install (not
 * via npx). Returns `[]` when the path has no `node_modules` segment.
 *
 * `fromUrl` is injectable for testing; it defaults to this module's own URL.
 */
export function ownNodeModules(fromUrl: string = import.meta.url): string[] {
  let here: string;
  try {
    here = fileURLToPath(fromUrl);
  } catch {
    return [];
  }
  const seg = `${sep}node_modules${sep}`;
  const idx = here.lastIndexOf(seg);
  if (idx === -1) return [];
  return [here.slice(0, idx + seg.length - sep.length)];
}

/**
 * Read a package's RUNNABLE entry from its package.json: the `bin` (the CLI
 * `npx` would execute), falling back to `main`. Deliberately NOT
 * `require.resolve`, which returns the `exports["."]` LIBRARY entry -- often a
 * different file than the bin (e.g. fetch-mcp: bin=dist/index.js vs
 * exports.=dist/server.js) AND throws ERR_PACKAGE_PATH_NOT_EXPORTED on an
 * ESM-only `exports` with no `require`/`default` condition. Reading
 * package.json directly sidesteps the package's own `exports` gating entirely.
 *
 * Returns the declared `version` alongside the entry. Choosing between cached
 * copies needs it, and this function has already parsed the file the version
 * lives in -- reading it a second time would mean two reads and two JSON
 * parses per candidate, across every npx cache directory (well over a hundred
 * on a machine that has used npx for a while) on the connect path.
 */
export interface PackageHit {
  entry: string;
  /** null when the package declares no usable `version` string. */
  version: string | null;
}

/**
 * The directory `pkg` would occupy inside `nodeModules`, or null when the name
 * could not be a package there. A package name is `<name>` or `@scope/<name>`,
 * so anything that would leave the root -- a `..` or `.` segment, an empty
 * one, a backslash (a separator on Windows), a drive or absolute path -- is not
 * a name, and the result must still sit strictly under the root. Callers guard
 * the spec first (isRegistrySpec via classifyNpxLaunch); this keeps the lookup
 * itself contained, so a caller that skips that guard inherits a miss rather
 * than a path traversal. Reported privately as GHSA-6q77-89wh-mjfr.
 */
export function packageDirUnder(nodeModules: string, pkg: string): string | null {
  const parts = pkg.split("/");
  if (parts.length > 2) return null;
  for (const p of parts) {
    if (p === "" || p === "." || p === ".." || p.includes("\\") || p.includes(":") || isAbsolute(p)) return null;
  }
  const dir = join(nodeModules, ...parts);
  const rel = relative(resolve(nodeModules), resolve(dir));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return dir;
}

export function packageEntry(pkgDir: string, pkg: string): PackageHit | null {
  const pjPath = join(pkgDir, "package.json");
  if (!existsSync(pjPath)) return null;
  // Parsed as `unknown` and narrowed by hand, because the SHAPE is as
  // untrusted as the syntax: this reads every `_npx/<hash>` cache dir on the
  // machine plus the managed tree, and a manifest that is valid JSON but not a
  // package.json object (`null`, an array) or that declares a non-string bin
  // (`"bin": {"x": 1}`) used to throw a TypeError out of the connect path.
  // That throw is fatal where a null would have been free: upstream.ts wraps
  // it as an ActivationError, and its one-shot node respawn only fires once the
  // rewrite has been APPLIED -- which it never was, so the server fails to
  // activate at all instead of staying on npx. The header's "never a
  // correctness dependency" holds only if every malformed shape here is a null.
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pjPath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const j = parsed as { bin?: unknown; main?: unknown; name?: unknown; version?: unknown };
  let rel: unknown;
  if (typeof j.bin === "string") {
    rel = j.bin;
  } else if (j.bin && typeof j.bin === "object") {
    // Prefer the bin keyed by the unscoped name, then the full name, then the
    // first declared bin (servers often name the bin differently from the pkg).
    // OWN keys only: a package whose unscoped name is "constructor" (or any
    // other Object.prototype key) would otherwise read the prototype's function
    // through a plain index, and that is not a path either.
    const bins = j.bin as Record<string, unknown>;
    const own = (key: unknown): unknown =>
      typeof key === "string" && Object.hasOwn(bins, key) ? bins[key] : undefined;
    const unscoped = pkg.slice(pkg.lastIndexOf("/") + 1);
    rel = own(unscoped) ?? own(j.name) ?? Object.values(bins)[0];
  }
  if (!rel && typeof j.main === "string") rel = j.main;
  // Anything but a non-empty string is not an entry -- and isAbsolute throws
  // ERR_INVALID_ARG_TYPE on a non-string rather than returning false.
  if (typeof rel !== "string" || rel.length === 0) return null;
  const entry = isAbsolute(rel) ? rel : join(pkgDir, rel);
  // A DECLARED entry is not an entry on disk. package.json is the manifest, not
  // the file listing: a `files` field that omits the bin, a partially pruned
  // cache directory, or an interrupted install all leave a package.json whose
  // `bin` points at nothing. Without this check the module header's "an npx
  // package can't be resolved on disk -> npx" and rewriteForOam's "oam run
  // needs a real entry" were both promises this function did not keep, and the
  // cost of breaking them is a guaranteed-failing spawn: `oam run <missing>`
  // exits 1 immediately (error[OAM-RT0002]), the boot fails on transport close,
  // and upstream burns its one-shot node respawn -- where staying on npx was
  // free. One existsSync per candidate, on a path this function has already
  // built, is the cheapest possible way to keep the promise.
  if (!existsSync(entry)) return null;
  return {
    entry,
    version: typeof j.version === "string" ? j.version : null,
  };
}

/**
 * Resolve a package name to an on-disk RUNNABLE entry, or `null`. Searches the
 * broker's own node_modules first, then every npx cache -- an `npx -y <pkg>`
 * server lives in a `_npx/<hash>/node_modules` the broker's own resolver can't
 * see, so without this an npx server silently stays on npx under both the oam
 * and the managed-node rewrite.
 * Among cached copies the HIGHEST version wins. Resolves the package's BIN
 * (read straight from package.json) rather than require.resolve's library "."
 * export. `null` keeps the npx/node command.
 *
 * `wantVersion` is the exact version an `npx -y <pkg>@1.2.3` spec pinned. When
 * set, a copy is a candidate ONLY if it declares that version -- including the
 * durable trees, which are otherwise authoritative: a deliberate `npm i` is
 * still the wrong build if the config asked for a different one, and falling
 * through to a cache copy that DOES declare it honours the pin where taking the
 * managed copy would quietly break it. Returning null then keeps npx, which is
 * the only thing that can actually fetch the pinned version.
 *
 * `fromUrl`, `npmCache`, and `managedRoot` are injectable for testing; they
 * default to this module's own URL, the resolved npm cache, and the managed
 * sidecar tree. Tests should pass `npmCache` and `managedRoot` explicitly (a
 * temp dir, or null) so they never read the host's real cache or home dir.
 */
export function resolveNpmEntry(
  pkg: string,
  fromUrl: string = import.meta.url,
  npmCache: string | null = npmCacheDir(fromUrl),
  managedRoot: string | null = sidecarsNodeModules(),
  wantVersion: string | null = null,
): string | null {
  // A durable install is authoritative: it is a deliberate `npm i`, it is the
  // single copy, and it is what npx itself would prefer. Take it outright.
  //
  // The managed tree (`yaw-mcp sidecars install`) comes first among these: it
  // is the only one the user asked yaw-mcp to maintain, so when it and some
  // ambient node_modules both have the package, the managed answer is the one
  // they can actually move forward by re-running the command.
  // The broker's OWN node_modules sits UNDER _npx whenever yaw-mcp was itself
  // launched via `npx -y @yawlabs/mcp` -- the common install shape, not an edge
  // case. Calling that "durable" would advertise `npm install <pkg>@latest`,
  // which cannot refresh a content-hashed cache directory.
  // resolveStableNpmEntry draws the same distinction for the same reason.
  const own = ownNodeModules(fromUrl);
  const ownCache = own.filter((nodeModules) => nodeModules.includes(NPX_CACHE_MARKER));
  const ownDurable = own.filter((nodeModules) => !nodeModules.includes(NPX_CACHE_MARKER));
  const durable: Array<{ nodeModules: string; source: PinSource }> = [
    ...(managedRoot ? [{ nodeModules: managedRoot, source: "managed" as const }] : []),
    // Only the copies that are genuinely durable take part in the take-outright
    // loop. A sidecar sitting in the broker's OWN _npx hash dir is a cache copy
    // like any other, so it belongs in the highest-version scan below -- taking
    // it outright let an old build in our own hash dir beat a NEWER copy in a
    // sibling cache dir, which is the opposite of the rule that scan exists to
    // enforce. (Only the ranking was wrong: the replaced branch already keyed
    // `source` off NPX_CACHE_MARKER, so an own `_npx` copy was tagged
    // "npx-cache" and did get the `npx -y <pkg>@latest` refresh advice.)
    ...ownDurable.map((nodeModules) => ({ nodeModules, source: "durable" as PinSource })),
  ];
  for (const { nodeModules, source } of durable) {
    const pkgDir = packageDirUnder(nodeModules, pkg);
    const hit = pkgDir === null ? null : packageEntry(pkgDir, pkg);
    if (!hit) continue;
    // A pin outranks "authoritative": this tree is the right PLACE but the
    // wrong BUILD, so keep looking rather than host a version the config
    // explicitly did not ask for.
    if (wantVersion !== null && !satisfiesExactPin(hit.version, wantVersion)) continue;
    // Every source is reported here, but not at the same level: an ambient
    // durable copy pins as hard as a cache copy and is just as invisible
    // otherwise, so both go to info -- while the managed tree is a pin the
    // user deliberately chose, so it goes to debug. See notePinnedSidecar.
    notePinnedSidecar(pkg, hit.version, source, nodeModules);
    return hit.entry;
  }

  // The npx cache is keyed by content hash, not by package, so a machine that
  // has run a server for months holds every version it ever fetched -- 15
  // copies of one sidecar is real, observed. Iteration order is the hash
  // order, i.e. arbitrary, so taking the first hit silently pinned whatever
  // the directory listing happened to surface: a config that says `@latest`
  // ran a months-old build with no warning anywhere. Pick the highest version
  // instead, which is the closest on-disk answer to what `@latest` asked for.
  // ownCache is folded in explicitly rather than left to npxCacheNodeModules:
  // that helper enumerates the _npx root by readdir, which yields our own hash
  // dir too on a good day but nothing at all when the readdir fails. The Set
  // makes the overlap free.
  const roots = new Set([...ownCache, ...npxCacheNodeModules(fromUrl), ...npmCacheNpxNodeModules(npmCache)]);
  let best: PackageHit | null = null;
  let bestRoot: string | null = null;
  // The PARSED version of `best`, or null when it has none / declares one that
  // is not semver. Kept beside `best` rather than re-derived from
  // best.version because comparing through compareVersions cannot express the
  // difference: it returns 0 both for "equal" and for "one of these does not
  // parse", so a non-null-but-unparseable incumbent could never be displaced.
  // That is not the symmetric rule the old comment here claimed -- it made the
  // FIRST such copy win outright and left the highest-version pick, the entire
  // reason this loop exists, decided by directory-hash order instead.
  let bestParsed: Semver | null = null;
  for (const nodeModules of roots) {
    const pkgDir = packageDirUnder(nodeModules, pkg);
    const hit = pkgDir === null ? null : packageEntry(pkgDir, pkg);
    if (!hit) continue;
    if (wantVersion !== null && !satisfiesExactPin(hit.version, wantVersion)) continue;
    const parsed = hit.version === null ? null : parseSemver(hit.version);
    // Take it when nothing has been found yet, or when this candidate has a
    // real version and the incumbent's is missing/unparseable, or when both
    // parse and this one is higher. A GENUINE tie -- the same version in two
    // cache dirs, or "1.2.3" against "1.2.3+build" -- keeps the incumbent, i.e.
    // directory order decides; that is fine, because the copies are the same
    // release. Prerelease precedence is part of the compare, so "0.4.0" beats
    // "0.4.0-rc.1" rather than tying with it.
    const wins = best === null || (parsed !== null && (bestParsed === null || compareSemver(parsed, bestParsed) > 0));
    if (wins) {
      best = hit;
      bestRoot = nodeModules;
      bestParsed = parsed;
    }
  }
  if (best !== null && bestRoot !== null) notePinnedSidecar(pkg, best.version, "npx-cache", bestRoot);
  return best?.entry ?? null;
}

/** Where a resolved entry came from. Governs the command that actually moves
 *  that copy forward -- the three are genuinely different, and naming the
 *  wrong one is worse than naming none. */
type PinSource = "managed" | "durable" | "npx-cache";

/** How to refresh a pinned copy, per source.
 *
 *  None of these can be fully scoped from here: a durable tree may be global
 *  (the command needs `-g`) or project-local (it needs to run in that
 *  project), and this cannot tell which. So the command names WHAT to run and
 *  the notice's `from` field names WHERE -- printing a bare `npm install`
 *  with no directory is advice that silently updates the wrong tree. */
const REFRESH_COMMAND: Record<PinSource, (pkg: string) => string> = {
  managed: () => "yaw-mcp sidecars install",
  durable: (pkg) => `npm install ${pkg}@latest`,
  // No trailing flag. `npx -y <pkg>@latest` re-resolves the tag and refreshes
  // the cache tree BEFORE it execs the binary, which is all the refresh
  // needs -- and stdio MCP servers ignore flags like `--help` and simply
  // start, so tacking one on turns "runs briefly" into "hangs the terminal
  // on a server waiting for stdin" (measured on
  // @modelcontextprotocol/server-memory). `npm cache add` is no substitute:
  // it only fills _cacache, never the _npx install tree this resolver reads.
  // No inline `#` comment either: that is comment syntax only in sh and
  // PowerShell -- cmd.exe hands `#` and everything after it to npx as literal
  // argv for the spawned server, which arg-parsing servers fail on. The
  // Ctrl-C guidance rides in REFRESH_NOTE instead, so the command itself is
  // copy-paste safe in all three shells.
  "npx-cache": (pkg) => `npx -y ${pkg}@latest`,
};

/** Guidance that belongs NEXT TO a refresh command but must not live IN it.
 *
 *  The npx-cache command starts the server it just refreshed, so the user
 *  needs to know that Ctrl-C at that point is success, not failure. Appending
 *  that as a `# ...` comment made the string non-runnable in cmd.exe (see the
 *  REFRESH_COMMAND comment above), so it is a sibling field: every consumer
 *  of refreshWith surfaces refreshNote beside it when one exists. */
const REFRESH_NOTE: Partial<Record<PinSource, string>> = {
  "npx-cache": "then Ctrl-C -- the cache is refreshed before the server starts",
};

/** Packages already reported as pinned -- one line each, not one per connect. */
const pinnedReported = new Set<string>();

/** Reset the pinned-sidecar log dedupe (test hook). */
export function resetPinnedSidecarLog(): void {
  pinnedReported.clear();
}

/**
 * Say, once per package, that a sidecar is running from an on-disk copy rather
 * than through npx.
 *
 * This is the one user-visible consequence of skipping npx that is otherwise
 * invisible, and it applies to BOTH rewrites that consume resolveNpmEntry: the
 * oam one (`oam run <entry>`) and the managed-node one (`node <entry>`, the
 * path every launch oam did not take goes through). The message therefore
 * names neither host. `npx -y <pkg>@latest` re-resolves the tag on every
 * spawn, so those servers used to update themselves; a direct `<host> <entry>`
 * spawn cannot, because neither oam nor node fetches on demand. Worse, once the
 * rewrite applies, npx stops running for these servers at all, so the cache
 * that supplied the entry also stops being refreshed -- the version pins
 * itself indefinitely.
 *
 * Logged at info, not debug: a debug-level line is exactly how the resolver's
 * failure to find these packages at all went unnoticed.
 *
 * EXCEPT for the managed tree, which is the one source the user explicitly
 * chose: they ran `sidecars install`, that command printed the versions on
 * its way out, and doctor reports them on demand. Repeating it per package on
 * every boot restates a decision they already made, so it drops to debug. The
 * other two sources are genuinely invisible otherwise, which is the whole
 * reason this notice exists.
 */
function notePinnedSidecar(pkg: string, version: string | null, source: PinSource, from: string): void {
  if (pinnedReported.has(pkg)) return;
  pinnedReported.add(pkg);
  log(
    source === "managed" ? "debug" : "info",
    "running sidecar from an on-disk copy instead of npx; it will not self-update the way npx does",
    {
      package: pkg,
      version: version ?? "unknown",
      source,
      // The node_modules the entry was actually resolved out of. refreshWith
      // cannot name it -- a durable tree may be global or project-local, and
      // the command differs -- so this is what makes the advice actionable
      // rather than something to run in whatever cwd the user happens to be.
      from,
      refreshWith: REFRESH_COMMAND[source](pkg),
      // Only npx-cache has one today; JSON.stringify drops the field entirely
      // for the sources that do not, rather than printing "undefined".
      refreshNote: REFRESH_NOTE[source],
    },
  );
}

/**
 * Resolve a package entry ONLY from a durable install -- a real global or
 * project `node_modules`, never the npx cache.
 *
 * Writing a launch entry into a client's config is a different problem from
 * spawning a sidecar right now, so it needs a different resolver:
 *
 *   * An npx-cache path is fine to spawn (it exists this instant) but wrong to
 *     PERSIST. `~/.npm/_npx/<hash>` is a cache; `npm cache clean` or an
 *     eviction turns the client's MCP entry into a path that isn't there, and
 *     a broker that fails to launch at all is strictly worse than one running
 *     on node.
 *   * A durable path also keeps updates working. `npm update -g` rewrites the
 *     global install IN PLACE, so a pinned path still picks up new versions.
 *     That matters because the npx entry it replaces carries `@latest`, which
 *     re-resolves on every spawn -- pointing at a cache path keyed by content
 *     hash would silently freeze the broker at one version forever.
 *
 * Returning null means "stay on npx", and it is the common answer: when
 * yaw-mcp is itself launched via `npx -y`, its own module lives in the cache,
 * so there is nothing durable to point at.
 */
export function resolveStableNpmEntry(
  pkg: string,
  fromUrl: string = import.meta.url,
  deps: StableSpellingDeps = {},
): string | null {
  for (const nodeModules of ownNodeModules(fromUrl)) {
    if (nodeModules.includes(NPX_CACHE_MARKER)) continue;
    // A per-launch mount (AppImage, macOS App Translocation) is not durable in
    // ANY spelling: the path carries a fresh random segment every launch, so
    // there is nothing to point at that outlives this process. Rewriting such
    // an entry later cannot converge either -- each pass would name a new dead
    // path -- so it is refused at write time and the npx entry stands.
    if (isEphemeralMountPath(nodeModules)) continue;
    const pkgDir = packageDirUnder(nodeModules, pkg);
    const hit = pkgDir === null ? null : packageEntry(pkgDir, pkg);
    // `hit.entry` comes from `import.meta.url`, which Node has already
    // realpathed past whatever link the launcher used -- for the copy bundled
    // in Yaw Terminal that turns `...\apps\yaw\current\...` into
    // `...\apps\yaw\2.1.5\...`, and the version directory is exactly what
    // the app's updater deletes. stableSpellingOf recovers a spelling the
    // updater MAINTAINS, and is a no-op when there is not one.
    if (hit) return stableSpellingOf(hit.entry, deps);
  }
  return null;
}

/**
 * Resolve a server's launch to run on oam unless it has opted OUT -- oam is
 * the default whenever it is installed and meets MIN_OAM_VERSION. A no-op for
 * non-Node commands and a safe Node fallback when oam isn't installed or the
 * package can't be resolved on disk.
 *
 * `optedIn` says whether oam was actually ASKED for (per-server `runtime` or a
 * config default) as opposed to merely being the default; it only governs
 * whether an absent oam is worth a warning.
 */
export async function resolveOamSpawn(
  command: string,
  args: string[],
  optedIn = true,
): Promise<{ command: string; args: string[] }> {
  const probe = await probeOam();
  // Absence is silent inside the probe on purpose -- warning there would fire
  // on every node-only install, which is noise -- but when the user EXPLICITLY
  // opted in and is getting node anyway, that is indistinguishable from oam
  // working, so say it once. `optedIn` is false when oam is merely the default
  // (nothing configured); an absent oam is then the expected state, not a
  // misconfiguration, and must stay quiet. belowMin already warns in the probe
  // with its own actionable numbers, so it is excluded here.
  // Gated on the launch actually being one oam would host: upstream.ts calls
  // this for EVERY local server whose effective runtime is oam, including
  // docker / uvx / python commands rewriteForOam would never touch. For
  // those, "opted in to oam but oam is not installed; running it on node
  // instead" told the user to install oam (doctor reports the same server
  // as `not-node-command`) and claimed a node fallback that never happens.
  const unavailableReason = probe.failure ?? "absent";
  if (
    optedIn &&
    probe.bin === null &&
    !probe.belowMin &&
    !warnedOamUnavailable.has(unavailableReason) &&
    nodeLaunchKind(command) !== null
  ) {
    warnedOamUnavailable.add(unavailableReason);
    // A BROKEN oam and an ABSENT one both arrive here with bin=null and send
    // the user to OPPOSITE fixes, so they get opposite messages. Telling
    // someone whose oam timed out or is non-executable to "install oam" -- with
    // the install commands attached, one line after the probe already said
    // `oam --version` failed -- sends them to reinstall software they have.
    // doctor and describeServerRuntime already branch on `failure`; this was
    // the last surface reporting every failure as absence.
    if (probe.failure !== null) {
      log("warn", "a server opted in to oam but oam is installed and unusable; running it on node instead", {
        reason: oamFailureLabel(probe.failure),
        // The raw error behind the label. It is the part a support ticket needs
        // and the part the plain-English line deliberately does not carry.
        detail: probe.failureDetail,
        // No install commands: the install is already there. Pointing OAM_BIN
        // at a working copy is the actionable move, and the probe is cached for
        // the process lifetime, so repairing it needs a restart to take effect
        // -- except a timeout, which lapses and is probed again on its own.
        overrideWith: "OAM_BIN",
        thenRestart:
          probe.failure === "timeout"
            ? `nothing to do if oam was only slow: the probe runs again after ${OAM_PROBE_TIMEOUT_RECHECK_MS / 1000}s`
            : "restart yaw-mcp; this probe is cached for the process lifetime",
      });
    } else {
      log("warn", "a server opted in to oam but oam is not installed; running it on node instead", {
        // Both, not oamInstallCommand(CURRENT_OS): this is a structured log
        // line read off a server's stderr, which is routinely a different
        // machine from the one reading it. The rendered REPORTS (doctor,
        // install) are the surfaces that know which platform they are about.
        install: OAM_INSTALL_SH,
        installWindows: OAM_INSTALL_PS1,
        overrideWith: "OAM_BIN",
      });
    }
  }
  return rewriteForOam(command, args, {
    oamBin: probe.bin,
    // The three injectables (fromUrl, npmCache, managedRoot) keep their
    // production defaults -- explicit `undefined` rather than a reorder,
    // because they are positional and every test call site passes them.
    resolveEntry: (pkg, wantVersion) => resolveNpmEntry(pkg, undefined, undefined, undefined, wantVersion),
  });
}

/**
 * Process-lifetime memo of {@link resolveNpmEntry} HITS from the stable trees
 * (managed + durable -- real directories that `sidecars install` and an
 * `npm install` update IN PLACE, so a pinned path keeps picking up new
 * builds). Everything else re-resolves on purpose:
 *   - a MISS is never memoized: a package not installed yet would stay on
 *     npx for the process lifetime, hiding every later `sidecars install`;
 *   - an npx-cache hit is never memoized: `_npx/<hash>` paths are content-
 *     hashed, so a manual `npx -y <pkg>@latest` refresh lands in a NEW
 *     directory and a memoized path would pin the stale copy forever.
 * This caps the per-connect directory walk the managed gate added to the
 * runtime:"node" / oam-absent paths at one walk per package per process.
 * Keyed by package name only: the everyday lookup this exists for is the
 * no-pin one, and a pinned lookup is rare enough to stay unmemoized.
 *
 * A memo hit from an AMBIENT durable copy (outside the managed tree) is
 * dropped as soon as the managed tree holds the package: the managed tree
 * outranks it in resolveNpmEntry, so keeping the memo would hide a
 * `sidecars install` run after the first connect.
 *
 * A memo hit is only trusted while its file still exists: one existsSync per
 * connect, far cheaper than the walk it replaces. A copy UNINSTALLED while
 * the broker runs drops its entry and re-resolves on the spot -- to another
 * stable copy, an npx-cache copy, or a miss that stays on npx -- instead of
 * booting from the dead path. A boot failure there would take the one-shot
 * npx downgrade in upstream.ts, and an npx respawn that boots pins that
 * server to raw npx until restart.
 */
const managedEntryMemo = new Map<string, string>();

/** Reset the managed-entry memo (test hook) -- the memo is process-lifetime
 *  by design, so without this the first test to exercise the real
 *  resolveManagedSpawn makes every later one order-dependent. */
export function resetManagedEntryMemo(): void {
  managedEntryMemo.clear();
}

/**
 * Apply {@link rewriteNpmToManagedNode} with the production defaults wired --
 * the spawn-time wrapper upstream.ts calls AFTER the oam gate, mirroring
 * resolveOamSpawn. Pure apart from the resolved defaults: it probes nothing
 * (no oam involved on this path) and resolves the entry through
 * resolveNpmEntry (managed tree first, then npx caches, pin-aware) and the
 * node binary through {@link managedNodeBin}.
 *
 * The four injectables default to the production lookups so the caller in
 * upstream.ts passes exactly (command, args); tests pass fixture values
 * explicitly -- same pattern as resolveNpmEntry's own tail params, and for
 * the same reason: a default that read the host's real home or npm cache
 * would make the memo tests pass or fail on what the developer happens to
 * have installed.
 *
 * Exists as a named export so the wiring test has ONE chokepoint to mock,
 * exactly like resolveOamSpawn: upstream.test.ts spreads the real module and
 * stubs the two spawn rewrites, keeping every other helper real.
 */
export function resolveManagedSpawn(
  command: string,
  args: string[],
  fromUrl: string = import.meta.url,
  npmCache: string | null = npmCacheDir(fromUrl),
  managedRoot: string | null = sidecarsNodeModules(),
  // Omitted -> managedNodeBin(), resolved lazily below: when the broker is not
  // running on node that is a PATH walk, and upstream.ts calls this for EVERY
  // local server oam did not take, including every non-npx one (docker, uvx,
  // python), which never needs a node binary. Passed to the rewrite as a thunk,
  // so an npx launch the rewrite refuses (flag spec, range, git/path spec)
  // skips the walk too. A launch that classifies hostable but has no on-disk
  // entry still pays it, and npxUnderNode then runs its own (memoized) lookup.
  nodeBin?: string | null,
): { command: string; args: string[] } {
  if (nodeLaunchKind(command) !== "npx") return { command, args };
  return rewriteNpmToManagedNode(command, args, {
    nodeBin: nodeBin === undefined ? () => managedNodeBin() : nodeBin,
    resolveEntry: (pkg, wantVersion) => {
      if (wantVersion !== null) return resolveNpmEntry(pkg, fromUrl, npmCache, managedRoot, wantVersion);
      const memoed = managedEntryMemo.get(pkg);
      if (memoed !== undefined) {
        // A memo that points OUTSIDE the managed tree (an ambient durable
        // copy, e.g. one in the broker's own node_modules) is only the best
        // answer while the managed tree has no copy of its own: the managed
        // tree outranks every other source in resolveNpmEntry, and it is the
        // one `yaw-mcp sidecars install` writes. Without this check a package
        // first found ambient stayed pinned to that copy for the process
        // lifetime, hiding a later `sidecars install` exactly as a memoized
        // miss would have. Supersession uses packageEntry, the same test
        // resolveNpmEntry applies to the managed tree: a managed copy with a
        // package.json but no bin on disk (an interrupted install) is skipped
        // there, so treating it as a takeover only dropped and re-memoized the
        // ambient copy on every connect. Only runs for an ambient memo.
        const managedPkgDir = managedRoot === null ? null : join(managedRoot, ...pkg.split("/"));
        const supersededByManaged =
          managedPkgDir !== null &&
          !memoed.startsWith(managedPkgDir + sep) &&
          packageEntry(managedPkgDir, pkg) !== null;
        if (!supersededByManaged && existsSync(memoed)) return memoed;
        // The memoized copy was removed, or the managed tree now has the
        // package: forget it and rescan below.
        managedEntryMemo.delete(pkg);
      }
      const hit = resolveNpmEntry(pkg, fromUrl, npmCache, managedRoot, null);
      // The marker check is what makes memoizing safe: a hit FROM an npx
      // cache directory carries the fragment in its own path.
      if (hit !== null && !hit.includes(NPX_CACHE_MARKER)) managedEntryMemo.set(pkg, hit);
      return hit;
    },
  });
}

// Per-process memo for the node/npx-cli.js lookup inside npxUnderNode. The
// lookup costs a full PATH walk plus up to three existsSync probes on EVERY
// resolve -- the rewrite sits at the end of upstream.ts's launch resolver, not
// only on the respawn that motivated it. Keyed by the env the lookup ran
// against (its PATH, case-folded spelling included), because that env is the
// only input the resolution reads: upstream.ts passes the CHILD's merged env
// (#230), and two servers can disagree about PATH in one broker process, so a
// keyless memo would serve one server's node to the other. A hit is only
// trusted while its npx-cli.js still exists (one existsSync instead of the
// walk, same policy as managedEntryMemo): a node install removed or moved under
// a long-lived broker drops the entry and re-resolves rather than emitting
// `node <missing npx-cli.js>`. A MISS (no node on PATH, no npx-cli.js beside it)
// is never memoized, on purpose, so a node installed after the first connect is
// picked up without a restart.
const npxUnderNodeMemo = new Map<string, { nodeBin: string; cli: string }>();

/** Reset the npxUnderNode memo (test hook) -- process-lifetime by design, so
 *  without this the memo tests depend on which one runs first. */
export function resetNpxUnderNodeMemo(): void {
  npxUnderNodeMemo.clear();
}

/** The memo key for one lookup env: its PATH with any case-variant spelling
 *  folded to one -- Windows delivers `Path` and `PATH` interchangeably (see
 *  mergeChildEnv), and both spellings must read as the same PATH. */
function npxMemoKey(env: NodeJS.ProcessEnv): string {
  const path = env.PATH ?? env.Path ?? env.path ?? "";
  const pathext = env.PATHEXT ?? env.PathExt ?? env.pathext ?? "";
  return JSON.stringify([path, pathext]);
}

/** The host oam version at which `windowsVerbatimArguments` on Windows
 *  non-shell spawns is honored (the rewrite's premise is gone from it on). */
const WINDOWS_VERBATIM_FIXED_IN_OAM = "0.27.0";

/** True when the host oam is at or above WINDOWS_VERBATIM_FIXED_IN_OAM. An
 *  absent or unparseable version is NOT known to be fixed, so the rewrite
 *  stays (the safe direction: the pre-fix shape). */
function hostHonorsWindowsVerbatim(hostVersion: unknown): boolean {
  if (typeof hostVersion !== "string" || hostVersion.length === 0) return false;
  const parsed = parseSemver(hostVersion);
  if (parsed === null) return false;
  return compareSemver(parsed, parseSemver(WINDOWS_VERBATIM_FIXED_IN_OAM) as Semver) >= 0;
}

/**
 * Rewrite an `npx` launch to `node npx-cli.js ...` when -- and ONLY when
 * -- the broker process itself is not running on node and the host is Windows.
 *
 * THE BUG THIS WORKS AROUND (MEASURED 2026-11-13, win-arm64): the MCP SDK's
 * StdioClientTransport spawns through cross-spawn, and on Windows cross-spawn
 * routes any non-.exe command through `cmd /d /s /c "..."` with
 * windowsVerbatimArguments:true -- a string that carries the MCP SDK's OWN
 * escaping of each argv element (`npx ^\"-y\" ...`). node's spawn honors
 * windowsVerbatimArguments; oam's child_process runtime IGNORES it (3/3 runs
 * garbage under oam, clean under node), so oam re-escapes the already-escaped
 * line a second time and the whole quoted string becomes the program name:
 * `'"npx ^"-y^" ..."' is not recognized as an internal or external command`,
 * with carets under every quote -- a second install_failure on top of the
 * server's own first-attempt failure. The oam->node downgrade respawn in
 * upstream.ts is the case that motivated this -- it was the one observed
 * failing with the garbage above -- but it is not the only path that reaches
 * the rewrite: npxUnderNode runs unconditionally at the end of upstream.ts's
 * launch resolver, so a first-attempt npx launch whose argv shape the
 * oam/managed rewrites decline (e.g. `npx --package x y`) reaches it too.
 *
 * The rewrite reproduces npx.cmd (`node.exe .../npx-cli.js %*`) directly: a
 * node.exe resolved on PATH is an .exe, which cross-spawn passes to
 * CreateProcess WITHOUT the cmd.exe detour, so no quoting happens at all and
 * the ignore-verbatim bug never engages. Off Windows there is no cmd.exe
 * re-escape to ignore (cross-spawn execs .cmd shims directly), so the launch
 * stays byte-identical. Under a node-hosted broker the spawn is already
 * correct -- execPath is node -- so this is a no-op there too.
 *
 * Returns the launch unchanged whenever the rewrite cannot be completed: no
 * node.exe on PATH (resolveBinAbsolute), or no npx-cli.js beside that binary
 * (npxCliCandidates, the same list compliance-cmd probes). A bare npx then
 * spawns exactly as it did before this existed -- broken under oam, but no
 * worse, and a silent half-rewrite (a node binary with no npx-cli.js) would
 * fail with ENOENT instead of the cmd.exe message. The lookup asks for
 * `node.exe` by name, not `node`: an extensionless name would be tried with
 * every PATHEXT extension, and a `node.cmd`/`node.bat` shim earlier on PATH
 * would come back as the command -- the very cmd.exe detour this avoids.
 *
 * Since oam 0.27.0 the spawn bug is fixed: oam honors
 * `windowsVerbatimArguments` on non-shell Windows spawns, and the cross-spawn
 * shape works as on node (measured 2026-12-20: `cmd /d /s /c "echo hi"` with
 * the flag echoes `hi` and exits 0 on 0.27.0, garbage exit 1 on 0.26.0). The
 * floor does NOT cover the oam the BROKER itself runs on -- install pins an
 * absolute oam path and only `oam self-update` moves it (see
 * internal-secret-env.ts, auto-upgrade.ts) -- so the rewrite stays, gated on
 * the host's `process.versions.oam`: a broker hosted on 0.27.0 or later
 * leaves the launch alone; a broker on an older (or unparseable, or absent)
 * host keeps the workaround. WINDOWS_VERBATIM_FIXED_IN_OAM is deliberately its
 * own literal rather than MIN_OAM_VERSION: a later floor bump must not
 * re-open this gate for a host that predates 0.27.0.
 *
 * KNOWN LIMITATIONS. (1) The node comes from the CHILD's PATH when the caller
 * supplies one (upstream.ts passes the merged spawn env) and from the broker's
 * process.env otherwise; the memo is keyed by that PATH, so servers that
 * disagree about PATH resolve independently. A server env that sets PATH
 * WITHOUT node on it gets no rewrite and stays on bare npx -- the same
 * server-PATH caveat OamProbe.bin documents for oam. (2) The npx gate is
 * nodeLaunchKind, a BASENAME match, so the launch must name a bare `npx` (any
 * case, any .cmd/.bat extension): an npx at a PATH-hittable name is BY
 * DEFINITION resolved off the same PATH the node lookup walks, so the found
 * node's npx-cli.js is the one npx.cmd would have run. An absolute or
 * relative-path npx -- `C:\tools\node18\npx.cmd`, `.\npx.cmd` -- carries a
 * separator, so nodeLaunchKind reads it as null and the launch is left
 * untouched: rewriting it to the PATH node's npx-cli.js would silently swap
 * npm versions on a server that deliberately pinned an install. */
export function npxUnderNode(
  command: string,
  args: string[],
  opts: {
    platform?: NodeJS.Platform;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
    exists?: (p: string) => boolean;
    /** The host oam's version (`process.versions.oam`); omitted -> read it. */
    hostVersion?: string;
  } = {},
): { command: string; args: string[] } {
  // The four gates below are the expected no-op for nearly every launch
  // (every launch off Windows, every non-npx launch, every launch under a
  // node broker or an oam 0.27.0+ host), and this runs on every local
  // resolve: they return without logging, so a debug log is not one "nothing
  // happened" line per connect.
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return { command, args };
  // A BARE npx name only (#230): nodeLaunchKind is a basename match, so an
  // absolute or relative-path npx ALSO reads as "npx" here -- but it pinned
  // its own install (its npm lives beside ITS node), and the PATH node's
  // npx-cli.js is a different npm. A separator in the command opts the launch
  // out; only the PATH-resolvable bare name is rewritten.
  if (nodeLaunchKind(command) !== "npx" || /[\\/]/.test(command)) return { command, args };
  const execPath = opts.execPath ?? process.execPath;
  if (nodeLaunchKind(execPath) === "node") return { command, args };
  // oam 0.27.0 fixed the bug this rewrite exists for: a broker hosted on it
  // needs nothing here. An older host (or one with no readable version) keeps
  // the workaround -- the floor gates sidecars, not the host the broker runs on.
  const hostVersion = "hostVersion" in opts ? opts.hostVersion : (process.versions as Record<string, unknown>).oam;
  if (hostHonorsWindowsVerbatim(hostVersion)) return { command, args };
  const env = opts.env ?? process.env;
  const fileExists = opts.exists ?? existsSync;
  // The memo engages when the production caller's shape holds: platform,
  // execPath and hostVersion defaulted and a REAL exists. env is NOT part of
  // that guard -- it is the memo's KEY (#230): upstream.ts always passes the
  // child's merged env, and a test that passes an env still resolves through
  // the same keyed map. An injected platform/execPath/exists/hostVersion --
  // the rest of the test shape -- resolves fresh in both directions and can
  // never read or poison the memo.
  const defaulted =
    opts.platform === undefined && opts.execPath === undefined && opts.exists === undefined && !("hostVersion" in opts);
  const memoKey = npxMemoKey(env);
  // Revalidate a memo hit: its npx-cli.js gone means the node install moved or
  // was removed under the broker -- drop it and resolve fresh. Read (and
  // evicted) only on the defaulted shape, like the set below: an injected
  // `exists` answering false would otherwise delete a production entry.
  let memoed = defaulted ? npxUnderNodeMemo.get(memoKey) : undefined;
  if (memoed !== undefined && !fileExists(memoed.cli)) {
    npxUnderNodeMemo.delete(memoKey);
    memoed = undefined;
  }
  const found =
    memoed ??
    (() => {
      const nodeBin = resolveBinAbsolute("node.exe", env, platform);
      if (nodeBin === null) {
        log("debug", "no node.exe resolved on PATH; staying on npx", { command });
        return null;
      }
      const cli = npxCliCandidates(nodeBin, platform).find((c) => fileExists(c));
      if (cli === undefined) {
        log("debug", "no npx-cli.js beside the resolved node binary; staying on npx", { command, nodeBin });
        return null;
      }
      if (defaulted) npxUnderNodeMemo.set(memoKey, { nodeBin, cli });
      return { nodeBin, cli };
    })();
  if (found === null) return { command, args };
  log("debug", "npx launch rewritten to node + npx-cli.js (skips the cmd.exe verbatim-args detour)", {
    nodeBin: found.nodeBin,
    cli: found.cli,
  });
  return { command: found.nodeBin, args: [found.cli, ...args] };
}

/** True when a launch command names an oam binary -- bare "oam"/"oam.exe" or
 *  any path ending in one. Splits on BOTH separators: Windows is the platform
 *  that writes a backslash path here (`C:\...\oam.exe`), so a "/"-only split
 *  would fail to recognise oam on the very platform the entry came from.
 *  Not a PATH lookup -- this classifies what the config ASKS for, and a bare
 *  name resolves at spawn time. */
export function isOamCommand(command: string): boolean {
  const base = command.split(/[\\/]/).pop() ?? command;
  return /^oam(\.exe)?$/i.test(base);
}

/**
 * Whether a launch entry runs the broker on oam, including through a shell
 * wrapper.
 *
 * `install` never writes the wrapped shape -- the `cmd /c` wrap exists for
 * npx's `.cmd` shim and oam is a real executable -- but a hand-edited config
 * reasonably might, and reporting "node" for an entry that plainly launches
 * oam is worse than not reporting at all.
 */
export function isOamLaunch(command: string, args: readonly string[] = []): boolean {
  return unwrapOamLaunch(command, args, "strip-edge") !== null;
}

/** What unwrapOamLaunch does with a QUOTE in a shell wrapper's payload (the
 *  one string a POSIX `-c` or a PowerShell `-Command` carries). The two
 *  readers want different things, and this parameter is the whole of the
 *  difference between them:
 *
 *    "strip-edge"  one quote is stripped from each end of the FIRST token,
 *                  and that token alone is judged. For a caller that only
 *                  asks "is this oam?" (isOamLaunch): `sh -c '"oam" run x'`
 *                  launches oam.
 *    "refuse"      a quote anywhere in the payload returns null. For a caller
 *                  that goes on to read the tokens AFTER the command
 *                  (doctor's entry-path check, the heal pass): whitespace
 *                  tokenising can cut a quoted path in half, and half a path
 *                  reads as a broken entry.
 *
 *  So for `sh -c '"oam" run /x/index.js'` isOamLaunch says "launches oam"
 *  and the entry reader gets null. That disagreement predates this function
 *  and is kept, not resolved, here; it is now one argument rather than two
 *  tokenizers. */
export type ShellQuoteRule = "strip-edge" | "refuse";

/**
 * The oam a launch entry ultimately runs and the argv it runs it with, with
 * any shell wrapper peeled off -- or null when this is not an oam launch this
 * can read. THE wrapper tokenizer: isOamLaunch above is `!== null` on it, and
 * doctor-cmd.ts's oamLaunchParts reads `rest` off it, so a wrapper shape one
 * accepts cannot be a shape the other reads the wrapper's own switches from.
 *
 * `oam` is the token the client will actually resolve (`"oam"`, `"oam.exe"`,
 * an absolute path), which inside a wrapper is NOT `command`. `rest` is every
 * token after it, as whitespace split them (never unquoted).
 *
 * cmd and POSIX shells package their payload DIFFERENTLY, and treating them
 * alike is why the first version of this recognised neither real shape.
 */
export function unwrapOamLaunch(
  command: string,
  args: readonly string[],
  quotes: ShellQuoteRule,
): { oam: string; rest: readonly string[] } | null {
  if (isOamCommand(command)) return { oam: command, rest: args };
  const base = command.split(/[\\/]/).pop() ?? command;

  if (/^cmd(\.exe)?$/i.test(base)) {
    // cmd takes the command as separate argv entries. Skip its own switches:
    // `/d /s /c` is the everyday shape (npm emits it), not just `/c`. The
    // pattern is deliberately "slash + ONE letter" so a POSIX path argument
    // like /usr/local/bin/oam is never mistaken for a switch.
    const i = args.findIndex((a) => !/^\/[a-z]$/i.test(a));
    if (i < 0 || !isOamCommand(args[i])) return null;
    return { oam: args[i], rest: args.slice(i + 1) };
  }

  if (POSIX_SHELL.test(base)) {
    // A POSIX shell takes the WHOLE command as one string after -c
    // ("oam run /path/index.js"), so the payload has to be tokenised. Reading
    // it as a bare command name is what made this return null for every
    // realistic `sh -c` entry.
    //
    // fish rides in this branch rather than getting one of its own: its `-c`
    // takes a single command string exactly like the Bourne family, and the
    // things that make fish different (its own quoting and expansion rules)
    // only matter to a parser that tries to UNDERSTAND the payload. This
    // splits on whitespace and nothing more.
    const dashC = args.indexOf("-c");
    const payload = dashC >= 0 ? args[dashC + 1] : args[0];
    return payload === undefined ? null : shellPayloadTokens(payload, quotes);
  }

  if (POWERSHELL.test(base)) {
    // PowerShell's `-Command` takes the REST of the line rather than one
    // argument, so powershellPayload rejoins the tail before it is tokenised.
    // A launch with no `-Command` (-File, -EncodedCommand, a bare script) is
    // not the shape install writes and comes back null.
    const payload = powershellPayload(args);
    return payload === null ? null : shellPayloadTokens(payload, quotes);
  }

  return null;
}

/** One shell command string, split on whitespace, as an oam launch -- or null
 *  when its first token is not oam, or when the quote rule refuses it. The
 *  one tokenizer both payload branches of unwrapOamLaunch use.
 *
 *  Tokenising on whitespace cannot recover a quoted path that CONTAINS a
 *  space, and neither a display marker nor a health check justifies a shell
 *  parser. Under "strip-edge" such an entry reports "node"; under "refuse" it
 *  is not read at all. Under-reporting is the safe direction both ways: it
 *  never claims oam, or a missing entry file, for something that is not. */
function shellPayloadTokens(payload: string, quotes: ShellQuoteRule): { oam: string; rest: readonly string[] } | null {
  if (quotes === "refuse" && /["']/.test(payload)) return null;
  const tokens = payload.trim().split(/\s+/);
  const first = firstShellToken(payload);
  return isOamCommand(first) ? { oam: first, rest: tokens.slice(1) } : null;
}

/**
 * The first whitespace token of a shell command string, with one quote
 * stripped from each end -- "" when there is none. The rule a command name is
 * read by under the "strip-edge" quote rule; under "refuse" no payload that
 * reaches it holds a quote, so the strip is a no-op there.
 */
function firstShellToken(payload: string): string {
  return (payload.trim().split(/\s+/)[0] ?? "").replace(/^["']|["']$/g, "");
}

/** The shells whose `-c` carries the whole command as ONE string. */
export const POSIX_SHELL = /^(sh|bash|zsh|dash|fish)$/i;

/** `pwsh` and Windows PowerShell, with or without the `.exe`. */
export const POWERSHELL = /^(pwsh|powershell)(\.exe)?$/i;

/**
 * PowerShell's `-Command` switch accepts any unambiguous prefix, so `-c`,
 * `-com` and `-Command` all name it. Spelled out rather than matched loosely so
 * `-Confirm` and `-ComputerName` cannot be mistaken for it.
 */
const PS_COMMAND_SWITCH = /^-c(o(m(m(a(n(d)?)?)?)?)?)?$/i;

/**
 * The command text a PowerShell launch carries, or null when this is not that
 * shape.
 *
 * Unlike a POSIX shell, `-Command` takes the REST of the line rather than one
 * argument, so the tail is rejoined before tokenising. A launch with no
 * `-Command` at all -- `-File`, `-EncodedCommand`, a bare script -- returns
 * null: those are not the shape install writes, and guessing at them is how a
 * recogniser starts claiming oam for things that are not oam.
 */
export function powershellPayload(args: readonly string[]): string | null {
  const i = args.findIndex((a) => PS_COMMAND_SWITCH.test(a));
  if (i < 0) return null;
  const payload = args.slice(i + 1).join(" ");
  return payload.trim().length > 0 ? payload : null;
}
