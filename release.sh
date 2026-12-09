#!/bin/bash
# =============================================================================
# Release Script -- Bump, tag, publish to npm + MCP registry.
#
# Single-machine flow: lint + typecheck + tests + the oam floor check (npm run
# verify:oam-floor, which hosts a stdio SDK server on this machine's oam and
# never moves the floor), build, the client matrix (npm run verify:clients,
# which installs that build into every supported client and launches it), bump
# package.json + server.json in lockstep and retitle CHANGELOG.md's
# `## Unreleased` heading to the version, commit + tag + push, publish to npm
# via ~/.npmrc, publish server.json to the MCP registry via mcp-publisher.
# No GitHub release creation, no per-platform build orchestration, no
# SEA binaries. Install story is `npm install -g @yawlabs/mcp` (or
# `npx -y @yawlabs/mcp`) -- see docs/v0.70.3-binary-track-decision.md
# for the rationale on dropping the SEA binary track.
# =============================================================================
# Replaces the earlier .github/workflows/release.yml-driven flow + the
# per-platform SEA build orchestration that briefly lived in
# scripts/build-platforms-all.sh (removed in v0.70.3). The script is
# the single source of truth: it runs the pre-flight gates (lint,
# typecheck, tests, oam floor, build, client matrix), bumps package.json + server.json in
# lockstep, heads CHANGELOG.md's Unreleased notes with the version (in the
# same bump commit), commits and tags, publishes to npm via the ~/.npmrc
# automation token, publishes server.json to the MCP registry via
# mcp-publisher, and exits.
#
# Usage:
#   ./release.sh <version>           -- full release (the only mode)
#   ./release.sh -y <version>        -- skip the y/N confirm prompt
#
# Environment:
#   SKIP_CONFIRM=1                   skip the y/N confirm prompt
#   NO_COLOR=1                       disable ANSI colors
#   SKIP_LINT=1                      DISABLES THE LINT GATE -- an explicit last
#                                    resort, never a routine skip. There is no
#                                    CI (no .github/workflows; GitHub Actions is
#                                    disabled on the repo), so nothing
#                                    downstream re-checks formatting: a release
#                                    run with this set is published UNLINTED.
#                                    Origin: biome 2.5.4's native win32-arm64
#                                    binary dies (exit 139) on CHECK-shaped
#                                    runs -- the binary itself, not npm's
#                                    run-script; it answers `--version` with
#                                    exit 0, so "it starts" is not evidence the
#                                    gate works. That is a PER-VERSION defect,
#                                    not a standing arm64 one -- 2.4.16 and
#                                    2.5.13 both run correctly on this host
#                                    (measured 2026-09-11). v0.72.0
#                                    pinned 2.4.16 (66c48f3). `npm run lint` now
#                                    goes through scripts/lint.mjs, which runs
#                                    the x64 build of the INSTALLED version
#                                    under emulation on Windows ARM64, so this
#                                    should be unnecessary. Use it only
#                                    if scripts/lint.mjs cannot produce a
#                                    verdict at all, and treat that as a bug. A
#                                    failing lint is a real finding, or a broken
#                                    install (check node_modules is populated),
#                                    until proven otherwise. A lint CRASH fails
#                                    the release; it is never tolerated.
#                                    Typecheck + tests still gate the release.
#   ALLOW_STALE_REMOTE=1             Downgrade a failed pre-flight `git fetch`
#                                    from a hard stop to a warning. The
#                                    origin/main sync guard then runs against a
#                                    STALE remote-tracking ref. Deliberate
#                                    degraded runs only.
#   ALLOW_UNVERIFIED_VERSION=1       Proceed when npm's packument (the read
#                                    behind the `latest` dist-tag) cannot be
#                                    fetched, skipping the backward-version
#                                    ordering guard for that run. Implied on a
#                                    resume, where the version was already
#                                    chosen by the earlier run.
#   NPM_PROPAGATION_TIMEOUT=<secs>   How long step 5 waits for npm to serve
#                                    the version step 4 published before it
#                                    refuses to publish server.json (default
#                                    600), and how long step 4 asks npm
#                                    whether a publish that segfaulted on
#                                    ARM64 landed. The read is npm's uncached
#                                    per-version document -- see
#                                    npm_version_manifest -- so this is npm's
#                                    own write-to-read lag: 142 s on the 1.0.17
#                                    release. The @yawlabs/fetch-mcp 0.8.2
#                                    release the same day spent 295 s of its
#                                    own 300 s gate on it, counted in sleeps.
#   MCP_PUBLISH_TIMEOUT_S=<secs>     How long one mcp-publisher call to the MCP
#                                    registry in step 5 -- the login or a
#                                    publish attempt -- may take before it is
#                                    stopped (default 90; 0 turns the limit
#                                    off). A publish attempt that runs out is
#                                    retried. Above 120 less the KILL grace
#                                    below (110 at its default), an attempt can
#                                    outlast the 120 s the token check before
#                                    each retry leaves. Needs coreutils
#                                    timeout(1); without it the call runs
#                                    unbounded, with a warning.
#   MCP_PUBLISH_KILL_AFTER_S=<secs>  How long a call that limit stopped gets to
#                                    exit after TERM before it is killed
#                                    (default 10; at least 1, since timeout(1)
#                                    reads 0 as never).
#   SKIP_OAM_FLOOR_VERIFY=1          DISABLES THE OAM FLOOR GATE -- step 1's
#                                    `npm run verify:oam-floor`, which hosts a
#                                    stdio @modelcontextprotocol/server server
#                                    on both protocol eras on this machine's
#                                    oam through `oam run` and
#                                    fails when oam is absent, cannot host it,
#                                    or is below MIN_OAM_VERSION. A last resort
#                                    for a release that has to go out from a
#                                    machine without a working oam: the floor
#                                    then ships re-verified by nobody. The gate
#                                    never moves the floor either way -- only
#                                    `npm run verify:oam-floor -- --raise`, run
#                                    by hand and committed like any change,
#                                    does that (see scripts/verify-oam-floor.mjs
#                                    for why release.sh stopped moving it).
#   SKIP_CLIENT_MATRIX=1             DISABLES THE CLIENT MATRIX GATE -- step
#                                    2's `npm run verify:clients`, which
#                                    installs the dist/ just built into every
#                                    supported client inside a throwaway home,
#                                    launches each written entry through a
#                                    local registry serving this build as
#                                    @yawlabs/mcp@latest, runs the claude /
#                                    gemini / codex CLIs found on PATH against
#                                    it, and uninstalls. About 100 s. A last
#                                    resort for a machine that cannot run it
#                                    (no network for the dependency install):
#                                    the release then ships with no proof an
#                                    installed entry starts.
#   GITHUB_TOKEN=<pat>               GitHub token for the step-5 MCP-registry
#                                    login: a classic PAT (ghp_) with read:org
#                                    from a YawLabs org Owner. Pre-flight
#                                    refuses anything else (gho_, github_pat_,
#                                    empty) unless the registry already lists
#                                    the version. Step 5 reads it when the
#                                    persisted registry JWT is missing/expired
#                                    -- in practice every run, since that JWT
#                                    lasts 300 seconds.
#   MCP_REGISTRY_TOKEN=<pat>         second-choice spelling of the same token;
#                                    read only when GITHUB_TOKEN is unset. If
#                                    neither is set, `gh auth token` is tried
#                                    -- which only helps when gh holds a PAT
#                                    (GH_TOKEN/GITHUB_TOKEN set to one, or one
#                                    stored with `gh auth login --with-token`):
#                                    after a browser `gh auth login` it returns
#                                    a gho_ OAuth token the registry refuses.
#
# Required tools on PATH: node, npm, git, curl, tar, sha256sum (or shasum),
# and oam (or OAM_BIN naming it) for step 1's oam floor gate -- the gate
# installs nothing and fails by name when it is missing; SKIP_OAM_FLOOR_VERIFY=1
# above is the way past it.
# Optional: gh -- the step-5 registry-auth fallback, used whenever GITHUB_TOKEN
# and MCP_REGISTRY_TOKEN are unset. It only works when gh holds a classic PAT
# (GH_TOKEN/GITHUB_TOKEN set to one, or one stored with
# `gh auth login --with-token`); a browser `gh auth login` leaves a gho_ OAuth
# token the registry has refused since 2026-12-06, and pre-flight fails on it.
# Step 5 also needs `mcp-publisher`: it is downloaded to a temp dir on every
# run that reaches the registry publish, sha256-verified against the registry's
# per-release `registry_<ver>_checksums.txt`, and deleted on exit. Step 5 runs
# `mcp-publisher login github` with the GitHub token above each time; the JWT
# that writes to ~/.config/mcp-publisher/token.json lasts 300 seconds, so
# nothing carries over to the next release.
#
# If interrupted, re-run with the same version -- each step is idempotent.
#
# Branch protection: the script's `git push origin main --follow-tags`
# (step 3) bypasses the YawLabs/mcp "Protect default branch" ruleset
# (PR review, signed commits, status check "check") and the "Protect
# release tags" ruleset (block ref creation) under the ruleset's
# OrganizationAdmin bypass policy -- the SSH key registered to a YawLabs
# org admin (the `gh_woods` key on this workstation) is a configured
# bypass actor. If a different operator runs the script, the push will
# fail with rule-violation output and the operator must open a PR
# instead. Verified: rulesets #14941666 (default branch) and #14943288
# (refs/tags/v*), bypass_actors: [{actor_type: OrganizationAdmin,
# bypass_mode: always}].
# =============================================================================

# -E (errtrace) so the ERR trap below is inherited by functions and command
# substitutions -- without it a failure inside run_npm_check() or a $(...)
# never records its line number.
set -Eeuo pipefail
# Single EXIT trap: if we're exiting because of an error, print the failure
# banner; either way, clean up the mcp-publisher temp dir. (Two `trap` calls
# would override each other; bash only runs the most recent one.)
#
# FAIL_LINE is captured by a separate ERR trap rather than read from $LINENO
# inside cleanup(): $LINENO expands to the line where it is EVALUATED, so the
# banner used to report its own line ("line 60") for every failure in the
# script, which is worse than useless when a 500-line release dies mid-run.
# `fail()` sets it explicitly because an outright `exit 1` does not fire ERR.
#
# ABORTED marks an exit 1 that is a pre-flight REFUSAL with its own "Aborted:"
# message (the non-tty confirm brake and the two behaviour-change-gate
# aborts): nothing failed and nothing was released, so the failure banner
# would only add a misleading "failed at line unknown" under the real reason.
#
# NPM_CHECK_LOG is the temp file run_npm_check tees a gate's output into. It
# is set only while a gate runs, so an interrupt in the middle of one (the
# test suite takes minutes) does not leave the gate's output in the temp dir.
WORKDIR=""
FAIL_LINE=""
ABORTED=""
NPM_CHECK_LOG=""
trap 'FAIL_LINE=$LINENO' ERR
cleanup() {
  rc=$?
  if [ $rc -ne 0 ] && [ -z "$ABORTED" ]; then
    echo -e "\n  [x] Release failed at line ${FAIL_LINE:-unknown} (exit code $rc)\n" >&2
  fi
  if [ -n "$WORKDIR" ] && [ -d "$WORKDIR" ]; then
    rm -rf "$WORKDIR"
  fi
  if [ -n "$NPM_CHECK_LOG" ]; then
    rm -f "$NPM_CHECK_LOG"
  fi
}
trap cleanup EXIT

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'
if [ "${NO_COLOR:-0}" = "1" ] || [ ! -t 1 ]; then
  # CYAN belongs in this list: step() and every banner below use it, so
  # omitting it emitted raw ANSI into pipes and captured logs even under NO_COLOR=1.
  RED=''; GREEN=''; YELLOW=''; CYAN=''; NC=''
fi

step() { echo -e "\n${CYAN}=== [$1/$TOTAL_STEPS] $2 ===${NC}"; }
info() { echo -e "${GREEN}  [ok] $1${NC}"; }
warn() { echo -e "${YELLOW}  ! $1${NC}"; }
# BASH_LINENO[0] is the line of the CALL to fail() -- an explicit `exit 1`
# never fires the ERR trap, so record the caller's line here instead.
fail() { FAIL_LINE="${BASH_LINENO[0]}"; echo -e "${RED}  [x] $1${NC}"; exit 1; }

# MCP publisher version -- pinned like any other tool we shell out to. The
# sha256 is fetched at release time from the registry's per-release
# `registry_<ver>_checksums.txt` (NOT a hard-coded constant), so the script
# works for any host platform and any future version bump (just update
# MCP_PUBLISHER_VERSION; the checksums file is the source of truth for both
# tarball selection and verification).
#
# `login github-oidc` is GitHub-Actions-only (requires `id-token: write`), so
# the script's workstation path uses the regular `login github` OAuth device
# flow, which step 5 runs itself with a GitHub token on EVERY release (see
# mcp_registry_gh_token): the JWT a login writes to
# ~/.config/mcp-publisher/token.json lasts 300 seconds, so there is no
# one-time setup that carries over to a later run.
MCP_PUBLISHER_VERSION="v1.7.9"

# MINGW64 on Windows ARM64 intermittently segfaults in npm's exit cleanup AFTER
# a tool has finished and printed its report. Attributed to npm's WRAPPER rather
# than to any one tool because it fires after the tool's output is complete, and
# on subcommands that never invoke a linter (`npm version` in step 3, `npm
# publish` in step 4). That is an inference from the shape, not a measured root
# cause -- it has never been isolated the way the biome crash below was, so do
# not harden it into more than it is.
# DISTINCT from the biome 2.5.4 win32-arm64 binary crash that v0.72.0 pinned
# around (the @biomejs/biome pin in package.json): that one is a PER-VERSION
# fault in the tool's OWN executable and fires BEFORE any output -- 2.4.16 and
# 2.5.13 both run clean on this host. See the header and run_npm_check below for
# the measurements. Do not merge the two.
# Being intermittent, a clean run does not retire it. What the tool actually DID
# is authoritative, never npm's exit code -- and each tolerance site proves that
# its own way: run_npm_check on the tool's success marker in the captured output
# (or a direct re-run that bypasses the wrapper), step 2's build on a
# dist/index.js mtime newer than the step, step 3's bump on package.json reading
# the target version, step 4's publish on the registry answering with it. A
# 139/134 is tolerated only against one of those four, never on the exit code
# alone -- and never for lint at all, whose crash run_npm_check hard-fails before
# this tolerance can see it. Other platforms treat any non-zero as a hard failure.
IS_MINGW_ARM64=false
case "$(uname -s 2>/dev/null)" in
  MINGW*ARM64* | MSYS*ARM64* | CYGWIN*ARM64*) IS_MINGW_ARM64=true ;;
esac

# Run an npm-run-script tool that may segfault on this box. $1 label, $2 script,
# $3 ERE for real failures, $4 (opt) ERE proving the tool ran, $5 (opt) direct
# verify command for tools that print no completion marker. It must not go
# through the npm CLI at all -- `npx` is `npm exec`, the same CLI whose exit
# cleanup segfaults -- so it names node and the tool's own entry file.
run_npm_check() {
  local label="$1" script="$2" fail_re="$3" done_re="${4:-}" verify_cmd="${5:-}" out plain log rc=0
  # SKIP_LINT=1 escape hatch -- an explicit LAST RESORT, not a routine skip. It
  # takes lint out of the release entirely and nothing else re-checks
  # formatting: this repo has no CI (no .github/workflows, and GitHub Actions is
  # disabled on YawLabs/mcp), so a SKIP_LINT=1 release is published unlinted.
  #
  # HISTORY: the crash it was added for is in biome's native win32-arm64
  # EXECUTABLE, not in npm's run-script wrapper -- invoking the node_modules
  # binary directly, with no npm in the picture, died the same way. It is
  # VERSION-SPECIFIC, not a standing arm64 defect: 2.5.4 dies (139) on every
  # CHECK-shaped run on this host while answering `--version` with exit 0
  # (bc2076e, 2026-07-21 17:01), whereas 2.4.16 and 2.5.13 both run correctly
  # (measured 2026-09-11, direct and via npm).
  # 66c48f3 pinned biome to 2.4.16 exactly (an exact version, not a caret
  # range) about 78 minutes later; CHANGELOG 0.72.0
  # records it. And `npm run lint` now goes through scripts/lint.mjs, which runs
  # the x64 build of the INSTALLED version under emulation on Windows ARM64, so
  # an arm64 regression in a future biome cannot take the gate down. Types and
  # tests still gate the release when it is set.
  if [ "${SKIP_LINT:-}" = "1" ] && [[ "$script" == lint* ]]; then
    warn "SKIP_LINT=1 -- skipping '$label' (lint gate disabled by request; formatting goes unverified)"
    return 0
  fi
  # Through tee into a file, as step 4's publish is: the operator sees each
  # line as the tool prints it, and the verdict greps below read the file's
  # copy. Capturing with out=$(npm run ...) and printing afterwards kept every
  # gate silent until it exited -- minutes for the test suite, about 100 s for
  # the client matrix -- so a wedged gate and a slow one looked the same.
  # `|| rc=$?` is load-bearing: under `set -e` a bare failing pipeline aborts
  # the function THERE, before the analysis below runs; under `set -o
  # pipefail` the pipeline carries npm's code, not tee's.
  # NPM_CHECK_LOG hands the path to cleanup() for the time the gate runs, so
  # an exit in the middle of it removes the file too.
  log=$(mktemp)
  NPM_CHECK_LOG="$log"
  npm run "$script" 2>&1 | tee "$log" || rc=$?
  out=$(cat "$log")
  rm -f "$log"
  NPM_CHECK_LOG=""
  # Every verdict grep below reads $plain -- $out with its CSI escape
  # sequences (ESC [ ... final byte: colours, cursor moves, erases) removed --
  # never $out itself. vitest colours its summary even into a pipe: its colour
  # library, tinyrainbow 3.1.0, never consults isatty -- it colours whenever
  # NO_COLOR is unset and TERM is not "dumb", on every platform -- and vitest
  # itself turns colour off only when std-env's isAgent sees an AI-agent
  # environment (AI_AGENT, CLAUDECODE, CLAUDE_CODE, CURSOR_AGENT and the other
  # agent CLIs it knows). So the same `npm test` prints
  # ` Test Files  133 passed (133)` from
  # inside a Claude Code session and `ESC[2m Test Files ESC[22m
  # ESC[1mESC[32m133 passedESC[39mESC[22mESC[90m (133)ESC[39m` from a plain
  # terminal (vitest 4.1.10, measured 2026-10-03). The terminal renders both
  # identically; `Test Files +[0-9]+ passed` matches only the first, and that
  # failed a green 133-file run on 2026-10-03 with "printed no verdict". The
  # strip takes ECMA-48 CSI as a whole -- parameter bytes 0x30-0x3F,
  # intermediates 0x20-0x2F, one final byte 0x40-0x7E -- not only the SGR
  # `m` form vitest emits today. It runs in the C locale so those ranges mean
  # bytes and the suite's non-ASCII console output cannot make sed stumble.
  # Non-CSI escapes (OSC hyperlinks, 8-bit C1) are not stripped; nothing in
  # this toolchain emits them. The human still sees the coloured output, which
  # tee passed through untouched.
  plain=$(LC_ALL=C sed -E $'s/\033\\[[0-?]*[ -/]*[@-~]//g' <<<"$out")
  # Every grep over $plain below reads it from a here-string, never from a
  # pipe: under `set -o pipefail`, `producer | grep -q` reports a MISS when
  # grep quits on its first match and the producer dies of SIGPIPE (141) on a
  # large $plain -- the test suite's output is exactly that large.
  if grep -qE "$fail_re" <<<"$plain"; then
    fail "$label failed"
  fi
  if [ "$rc" -eq 0 ]; then
    # A clean exit is not a verdict. Every gate that has a completion marker
    # passes it as done_re, and an rc of 0 with that marker absent is a tool
    # that ran nothing it was meant to run: biome handed an empty file list,
    # a vitest that found no test files, a verifier that printed neither of
    # its lines. Passing a release on that silence is the one shape of pass
    # no later step can catch, since there is no CI behind this script.
    if [ -n "$done_re" ] && ! grep -qE "$done_re" <<<"$plain"; then
      fail "$label exited 0 but printed no verdict -- refusing to pass a gate on silence (expected output matching '${done_re}')"
    fi
    return 0
  fi
  # A lint CRASH is never tolerated, on any host. The ARM64 tolerance below
  # accepts a 139/134 when the tool's success marker was printed; for lint that
  # would pass a release on a verdict no process ever returned, and a crashing
  # biome is exactly the arm64-binary failure this hatch history is about. So
  # the done_re passed at the Lint call site no longer tolerates anything.
  # scripts/lint.mjs turns a biome crash into exit 1 with its own "[lint] biome
  # crashed with / killed by" line, so that shape is matched here as well.
  if [[ "$script" == lint* ]] && { [ "$rc" -eq 139 ] || [ "$rc" -eq 134 ] || grep -qE '^\[lint\] biome (killed by|crashed with)' <<<"$plain"; }; then
    fail "$label crashed (exit $rc) -- no lint verdict was produced, so the release stops here. Fix the crash (scripts/lint.mjs honours YAWLABS_BIOME_BIN / YAWLABS_BIOME_NATIVE), or as an explicit last resort re-run with SKIP_LINT=1 ./release.sh ${VERSION} -- that publishes unlinted, and there is no CI to catch it."
  fi
  if [ "$IS_MINGW_ARM64" = true ] && { [ "$rc" -eq 139 ] || [ "$rc" -eq 134 ]; }; then
    if [ -n "$done_re" ] && grep -qE "$done_re" <<<"$plain"; then
      warn "$label: npm exited $rc (ARM64 npm-run cleanup segfault) but the tool completed with no findings -- tolerating"
      return 0
    fi
    if [ -n "$verify_cmd" ] && $verify_cmd >/dev/null 2>&1; then
      warn "$label: npm exited $rc (ARM64 npm-run cleanup segfault); a direct re-run is clean -- tolerating"
      return 0
    fi
  fi
  # Refine the message when the failure is a toolchain that cannot resolve its
  # own executable: an empty node_modules (npm's cmd.exe wrapper prints
  # "'biome' is not recognized..."), or a missing OPTIONAL platform package
  # that leaves node_modules/.bin/<tool> in place while the binary it execs is
  # absent (@biomejs/cli-win32-arm64 backs lint, @rollup/rollup-win32-arm64-msvc
  # backs test). No fail_re or done_re matches those shapes, so they surfaced
  # as a bare "Lint failed (exit 1)" -- which is what sent the v0.80.0 release
  # down the segfault rabbit hole. Placed AFTER the ARM64 tolerance block so it
  # can only make an already-failing run legible, never turn a tolerated
  # segfault into a hard failure. Pattern notes: "Cannot find (module|package)"
  # covers CJS and ESM and both scoped and unscoped names; ": not found$" is
  # what /bin/sh prints on the linux release drivers (dash: "sh: 1: biome: not
  # found", busybox ash: "sh: biome: not found") since npm runs scripts through
  # sh, not bash. Both "not found" alternatives stay anchored -- to a leading
  # colon and to end-of-line -- because src/ carries 54 bare "not found"
  # strings that captured test output can echo verbatim; the same trap the test
  # fail_re comment documents. A false match here can only reword an
  # already-failing gate, never fail a passing one. The step-2 build gate is a
  # separate code path and is NOT covered here.
  if grep -qE ': not found$|: command not found|is not recognized as an internal|Cannot find (module|package)|installed .* for another platform' <<<"$plain"; then
    fail "$label failed (exit $rc) -- the toolchain could not resolve its own executable (see the error above). node_modules is missing or only partially installed. Run \`npm ci\`, then re-run ./release.sh ${VERSION}."
  fi
  fail "$label failed (exit $rc)"
}

# Arg parsing -- manual loop. Flags: -y/--yes. Version is positional and
# required. (The --build-only + --upload-asset subcommands were removed in
# v0.70.3 when the SEA binary track was dropped -- npm install is the install
# story now; see docs/v0.70.3-binary-track-decision.md.)
# Env may pre-set SKIP_CONFIRM=1 to skip the y/N prompt (e.g. a scripted or
# agent-driven release). Default off. The -y/--yes arg below overrides the env to true.
# Normalized here because the gate below compares against the literal
# "true" -- without this, the documented SKIP_CONFIRM=1 spelling still
# prompted (commit 3cbe778 changed only the default line, not the gate).
case "${SKIP_CONFIRM:-}" in
  1|true|yes|TRUE|YES) SKIP_CONFIRM=true ;;
  *) SKIP_CONFIRM=false ;;
esac
REMAINING=()
i=0
while [ $i -lt $# ]; do
  arg="${@:$((i+1)):1}"
  case "$arg" in
    -y|--yes) SKIP_CONFIRM=true ;;
    --*) fail "Unrecognized flag: '$arg' (--build-only and --upload-asset were removed in v0.70.3; npm install is the install story now)" ;;
    *) REMAINING+=("$arg") ;;
  esac
  i=$((i+1))
done

VERSION=""
if [ "${#REMAINING[@]}" -gt 0 ]; then
  for arg in "${REMAINING[@]}"; do
    case "$arg" in
      [0-9]*.[0-9]*.[0-9]*)
        [ -n "$VERSION" ] && fail "Multiple versions passed: '$VERSION' and '$arg'"
        VERSION="$arg"
        ;;
      *) fail "Unrecognized argument: '$arg' (expected version X.Y.Z)" ;;
    esac
  done
fi

[ -n "$VERSION" ] || fail "Usage: ./release.sh [-y] <version>"

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail "Invalid version format: $VERSION (expected X.Y.Z)"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

command -v node >/dev/null || fail "node not installed"
command -v npm  >/dev/null || fail "npm not installed"
command -v git  >/dev/null || fail "git not installed"
# Step-5 tools (MCP registry publish), preflighted HERE: their first use is
# AFTER the tag push and the irreversible npm publish, so discovering one
# missing there strands the release at the registry step. curl carries more
# than step 5 now -- since npm_version_manifest it is every "is this version
# on npm?" read, from the pre-flight probe below on -- and those reads are
# probe-only, so with curl absent every one of them would quietly answer
# "not on npm" rather than fail. This check is what keeps that from
# happening. sha256 accepts either binary -- macOS ships shasum, not
# sha256sum.
command -v curl >/dev/null || fail "curl not installed (needed for every 'is this version on npm?' read, from the pre-flight already-published probe on, and for step 5's mcp-publisher download)"
command -v tar  >/dev/null || fail "tar not installed (needed for step 5, the MCP registry publish)"
{ command -v sha256sum >/dev/null || command -v shasum >/dev/null; } \
  || fail "sha256sum/shasum not installed (needed for step 5, the MCP registry publish)"

# >>> npm wait budget
# The npm wait budget -- step 5's wait, and step 4's probe after an ARM64
# npm segfault -- checked here for the same reason as the tools above: its
# first use is after the irreversible publish, and a duration spelt "3m"
# or "180s" would otherwise strand the release at the registry step -- the
# outcome the budget exists to prevent. Digits only, normalised through base
# 10 so "0180" reads as 180, and at most six of them: past 2^63 that
# normalisation wraps silently (2^63 itself to a negative budget and an
# instant timeout, twenty nines to 7.7e18 and a wait that never expires), and
# unnormalised, bash's [ -ge ] would refuse the digits and the loop would
# never time out either.
NPM_WAIT_BUDGET="${NPM_PROPAGATION_TIMEOUT:-600}"
case "$NPM_WAIT_BUDGET" in
  *[!0-9]*) fail "NPM_PROPAGATION_TIMEOUT must be a whole number of seconds, got '${NPM_WAIT_BUDGET}'" ;;
esac
[ "${#NPM_WAIT_BUDGET}" -le 6 ] || fail "NPM_PROPAGATION_TIMEOUT must be at most 6 digits of seconds, got '${NPM_WAIT_BUDGET}'"
NPM_WAIT_BUDGET=$((10#$NPM_WAIT_BUDGET))
# <<< npm wait budget

# --- Guard: the repo-local toolchain must actually be installed. The
# `command -v` checks above cover the PATH tools; these four live in
# node_modules/.bin. Three are exactly what package.json's scripts exec; biome's
# shim stands in for @biomejs/biome, which "lint" needs installed (scripts/lint.mjs
# runs the platform binary or biome's JS entry, never the shim):
#   biome  -> "lint"      (step 1)   vitest -> "test"  (step 1)
#   tsc    -> "typecheck" (step 1)   tsup   -> "build" (step 2, and again via
#                                              prepublishOnly inside step 4)
# A present-but-EMPTY node_modules (npm ci never ran, or was interrupted)
# passes every other pre-flight check, survives the confirm prompt, and then
# dies in step 1 with npm's opaque "'biome' is not recognized as an internal
# or external command" plus a bare "Lint failed (exit 1)" -- after a git fetch
# and two npm-registry round-trips have already been paid for. Observed on the
# v0.80.0 release. These are O(1) stat calls, so they run ahead of all of it.
#
# The EXTENSIONLESS shim is the portable thing to test: npm's cmd-shim writes
# <bin>, <bin>.cmd and <bin>.ps1 as a set on Windows but only <bin> on POSIX,
# so testing <bin>.cmd would make this a silent no-op on the linux/darwin
# hosts step 5 supports. -e rather than -x: the question is "did the install
# happen", not "are the exec bits right" -- exec-bit reporting through MSYS on
# a Windows filesystem is not something to gate a release on.
MISSING_BINS=""
for REQUIRED_BIN in biome tsc vitest tsup; do
  # SKIP_LINT=1 takes biome out of the run entirely (see run_npm_check), so
  # do not block a release on a tool this run will never invoke.
  if [ "$REQUIRED_BIN" = "biome" ] && [ "${SKIP_LINT:-}" = "1" ]; then
    continue
  fi
  [ -e "node_modules/.bin/${REQUIRED_BIN}" ] || MISSING_BINS="${MISSING_BINS} ${REQUIRED_BIN}"
done
if [ -n "$MISSING_BINS" ]; then
  INSTALL_CMD="npm install"
  if [ -f package-lock.json ]; then INSTALL_CMD="npm ci"; fi
  fail "Dependencies are not installed -- missing node_modules/.bin/{${MISSING_BINS# }}. Step 1 would die with an opaque 'not recognized as an internal or external command'. Run \`${INSTALL_CMD}\`, then re-run ./release.sh ${VERSION}."
fi

# --- Guard: the installed tree must match package-lock.json. The bin check
# above proves an install happened, not that it is current: a checkout that
# pulled a dependency bump without re-running `npm ci` keeps every bin, and
# the stale tree then fails step 1's suite minutes in, on an assertion that
# names the behaviour rather than the install. Observed after #220 moved
# @modelcontextprotocol/server to 2.4.0 while 2.3.1 stayed installed.
# scripts/check-installed-deps.mjs compares every locked package's installed
# version (packages the lockfile marks optional may be absent). Exit 1 is
# drift; any other non-zero exit means the check could not run (an
# unreadable lockfile is exit 2), which fails closed but is not
# something `npm ci` fixes. Without a lockfile there is nothing to compare
# against.
if [ -f package-lock.json ]; then
  # node exits 1 on a missing script too -- or a missing module the script
  # imports -- which would read as drift. is-main-module.mjs is its one import.
  for DEPS_FILE in scripts/check-installed-deps.mjs scripts/is-main-module.mjs; do
    [ -f "$DEPS_FILE" ] \
      || fail "The lockfile drift check could not run (${DEPS_FILE} is missing)."
  done
  DEPS_RC=0
  DEPS_DRIFT=$(node scripts/check-installed-deps.mjs 2>&1) || DEPS_RC=$?
  if [ "$DEPS_RC" -eq 1 ]; then
    echo "$DEPS_DRIFT"
    fail "node_modules does not match package-lock.json (drifted packages above). Run \`npm ci\`, then re-run ./release.sh ${VERSION}."
  elif [ "$DEPS_RC" -ne 0 ]; then
    echo "$DEPS_DRIFT"
    fail "The lockfile drift check could not run (scripts/check-installed-deps.mjs exit ${DEPS_RC}, details above)."
  fi
  info "node_modules matches package-lock.json"
fi

# --- Guard: server.json must satisfy the MCP registry's own field limits
# BEFORE anything is built, committed, or published. The registry caps
# ServerDetail.description at 100 characters, caps name at 3-200, and requires
# name to match ^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$; a violation comes back as a
# 422 from `mcp-publisher publish` in STEP 5, which runs after the irreversible
# npm publish in step 4.
#
# That does NOT burn the version: a rejected publish registers nothing, so
# fixing server.json and re-running completes it -- which is exactly how
# v0.80.0 recovered. What it does cost is a version sitting live on npm with no
# registry entry until someone notices. Same class as the mcpName/version drift
# guards before the push in step 3.
#
# Checked HERE, ahead of every network probe and the whole gate block, because
# it is pure local computation over fields the script never rewrites. (It does
# rewrite server.json's version, via write_server_version on both the bump and
# the resume self-heal -- but never its description or name.)
#
# Observed on v0.80.0, which died at step 5 with
#   {"message":"expected length <= 100","location":"body.description"}
# against a 121-character description, after npm had already accepted 0.80.0.
# The schema is the source of truth for these numbers:
# https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json
# Lengths are counted in CODE POINTS, which is what JSON Schema maxLength
# counts; String.length would double-count astral characters and reject a
# description the registry accepts.
REGISTRY_FIELD_ERRS=$(node -e '
const j = require("./server.json");
const errs = [];
const d = j.description;
const dLen = typeof d === "string" ? [...d].length : -1;
if (dLen < 1) {
  errs.push("description is missing or empty (registry requires 1-100 characters)");
} else if (dLen > 100) {
  errs.push("description is " + dLen + " characters, registry cap is 100 -- trim " + (dLen - 100));
}
const n = j.name;
const nLen = typeof n === "string" ? [...n].length : -1;
if (nLen < 3 || nLen > 200) {
  errs.push("name must be 3-200 characters, got " + (nLen < 0 ? typeof n : nLen));
} else if (!/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(n)) {
  errs.push("name " + JSON.stringify(n) + " does not match the registry pattern ^[a-zA-Z0-9.-]+/[a-zA-Z0-9._-]+$");
}
console.log(errs.join("; "));
') || fail "Could not read server.json to check the MCP-registry field limits -- is it valid JSON?"
if [ -n "$REGISTRY_FIELD_ERRS" ]; then
  fail "server.json violates the MCP registry schema: ${REGISTRY_FIELD_ERRS}. Fix server.json before releasing (package.json's description is meant to match it, so change both). Step 5 would otherwise 422 AFTER step 4's npm publish has gone out, leaving the version live on npm with no registry entry until a re-run."
fi
info "server.json passes the MCP-registry field limits"

# Re-read state from disk at every step boundary (per project rule: release
# scripts must not cache at script-start). Functions call these helpers to
# always reflect the current on-disk state.
current_pkg_version() { node -p "require('./package.json').version"; }
current_server_version() { node -p "require('./server.json').version"; }
# The registry-side identity pair: package.json's `mcpName` is what the MCP
# registry reads out of the published npm tarball to prove the publisher owns
# the server name in server.json. Drift between them is only discovered in
# step 5 -- after the irreversible npm publish.
current_pkg_mcp_name() { node -p "require('./package.json').mcpName || ''"; }
current_server_name() { node -p "require('./server.json').name || ''"; }
# The npm name, for the step-3 guard that this script's literal
# @yawlabs/mcp URLs still name the package being released.
current_pkg_name() { node -p "require('./package.json').name || ''"; }
current_head_sha() { git rev-parse HEAD; }
current_branch() { git rev-parse --abbrev-ref HEAD; }

# The credential step 5's `mcp-publisher login github` actually runs on. The
# persisted registry JWT at ~/.config/mcp-publisher/token.json has a 300-second
# TTL (measured 2026-09-06: iat 14:35:51Z, exp 14:40:51Z), and no release gets
# through steps 1-4 inside five minutes, so the "reuse the persisted token"
# branch in step 5 is dead in practice and THIS is the load-bearing credential
# on every run. Kept as a helper so the pre-flight probe and the step-5 call
# site resolve it identically and cannot drift.
#
# stdout must carry ONLY the token: every caller captures it in a command
# substitution, so any info()/warn() belongs at the call site, never in here.
mcp_registry_gh_token() {
  local t="${GITHUB_TOKEN:-${MCP_REGISTRY_TOKEN:-}}"
  if [ -z "$t" ] && command -v gh >/dev/null 2>&1; then
    t=$(gh auth token 2>/dev/null || echo "")
  fi
  printf %s "$t"
}

# Is $1 listed on the MCP registry for this server? Returns 0 when it is, 1
# otherwise. ONE spelling, shared by step 5's idempotence probe and the final
# verification, so the read that decides whether to publish and the read that
# reports what was published cannot drift.
#
# The EXACT lookup, GET /v0/servers/<name>/versions/<version> (the name's
# slash as %2F), not the search listing (/v0/servers?search=...&version=...).
# On 2026-09-29, while the 1.0.17 release ran, search requests took 25 s or
# never answered, and the lookup answered in 0.5-6 s; search also returns
# superseded version records alongside the one asked for (registry issue
# #1676). The lookup answers 404 "Server not found" for a version it does not
# hold, and -- like the listing -- for one marked deleted, unless asked with
# include_deleted=true (v1.8.1 internal/api/handlers/v0/servers.go), so "held
# but not listed" below keeps its meaning. A hit needs the body to name this
# server and this version, and a status other than deleted.
#
# CACHE-BUSTED, and that is load-bearing rather than defensive. The registry
# answers with an X-Registry-Cache header (measured: MISS, then STALE on the
# same URL seconds later), so an un-busted read can serve a body from BEFORE
# this run's publish, and both call sites are harmed by that in different
# ways. Step 5: a resume reads a pre-publish body, believes the version is
# absent, and falls through to `mcp-publisher publish`, which the registry
# rejects as a duplicate (name, version) -- aborting the release at its final
# step under `set -Eeuo pipefail`, which is precisely the failure the probe
# exists to prevent. Final verification: the same stale body reports a channel
# nobody can actually see yet. A unique `_` parameter is what moves the cache
# key; the no-cache headers ride along because not every edge honours them on
# their own, and the API ignores an unknown query parameter (verified: 200
# with the correct body, on the lookup as on the listing). $RANDOM rather than a nanosecond clock because BSD
# `date` has no %N and would emit a literal "N" on a macOS release host.
#
# Probe-only by design: any failure -- offline, API change, unparseable body,
# a busted read the edge refuses -- returns 1, which is exactly the behavior
# both call sites had before the probe existed.
registry_has_version() {
  local want="$1"
  local body
  body=$(curl -fsSL --max-time 20 -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
    "https://registry.modelcontextprotocol.io/v0/servers/io.github.YawLabs%2Fmcp/versions/${want}?_=$(date +%s)${RANDOM}" 2>/dev/null || echo "")
  [ -n "$body" ] || return 1
  printf %s "$body" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        const official = ((j && j._meta) || {})["io.modelcontextprotocol.registry/official"] || {};
        const hit =
          j && j.server && j.server.name === "io.github.YawLabs/mcp" && j.server.version === process.argv[1] && official.status !== "deleted";
        process.exit(hit ? 0 : 1);
      } catch { process.exit(1); }
    });
  ' "$want"
}

# Does npm serve @yawlabs/mcp@$1? Prints that version's manifest -- the JSON
# body of GET https://registry.npmjs.org/@yawlabs%2Fmcp/<version> -- and
# returns 0 when it does; prints nothing and returns 1 otherwise. ONE spelling
# for every "is this version on npm?" read in the script: the pre-flight
# ALREADY_PUBLISHED probe, the tag-drift guard, step 4's skip and its ARM64
# tolerance, step 5's wait and the final verification all ask the same
# question, so they all ask it here and cannot drift.
#
# Why not `npm view "@yawlabs/mcp@${VERSION}" version`, which every one of
# those sites used through 1.0.16. `npm view` fetches the package's WHOLE
# packument (GET /@yawlabs%2Fmcp), and registry.npmjs.org serves that document
# from Cloudflare's edge under `Cache-Control: public, max-age=300` --
# measured 2026-09-28: CF-Cache-Status: HIT with Age: 105, and still HIT with
# `Cache-Control: no-cache` + `Pragma: no-cache` on the request, so request
# headers cannot opt out (a fresh `?_=` query can -- measured MISS -- but
# `npm view` sends none, and the packument would still be the wrong document,
# see below). For up to five minutes after `npm publish` returns, `npm view`
# can keep answering from a packument that predates the publish. Step 5
# polled it ten times and gave up, so recent releases, 1.0.16 included, died
# at their last step and needed a second run, which passed -- presumably
# because the edge TTL had expired by then. A single `npm view` also measured
# about 20 s on this workstation, so ten of them was several minutes, not the
# "60s" the old message claimed, spent on the wrong document.
#
# The PER-VERSION document is what the MCP registry's own validator reads
# (internal/validators/registries/npm.go: RegistryBaseURL + "/" +
# PathEscape(identifier) + "/" + PathEscape(version), then the body's
# `mcpName` -- the same line in v1.7.9, the mcp-publisher this script pins,
# and in v1.8.1, the version registry.modelcontextprotocol.io/v0/version
# reported on 2026-09-29). Cloudflare answers it CF-Cache-Status: DYNAMIC
# (measured 2026-09-28) -- never from the edge cache -- so this read sees a publish as
# soon as npm's own read path does. And because it is the SAME URL the
# registry fetches before accepting server.json, a hit here is the strongest
# local evidence that `mcp-publisher publish` will not 400.
#
# Cache-busted anyway, the belt-and-braces registry_has_version wears: DYNAMIC
# is Cloudflare's answer today, not npm's contract, and npm ignores the unknown
# `_` parameter (verified: 200 with the correct body). `-f` turns npm's 404
# body ("version not found: X") into a non-zero exit, so a missing version
# never reaches the parser as a body. $RANDOM rather than %N for the same
# BSD-date reason as registry_has_version.
#
# Probe-only, like registry_has_version: offline, a 5xx, an unparseable body
# all read as "not on npm", which is how every caller treated an empty `npm
# view`. A body whose `version` is not $1 reads as a miss too -- that would be
# an API change, and a hit on it would be a guess.
npm_version_manifest() {
  local want="$1"
  local body
  body=$(curl -fsSL --max-time 20 -H 'Accept: application/json' -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
    "https://registry.npmjs.org/@yawlabs%2Fmcp/${want}?_=$(date +%s)${RANDOM}" 2>/dev/null || echo "")
  [ -n "$body" ] || return 1
  printf %s "$body" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        if (j && j.version === process.argv[1]) { process.stdout.write(s); process.exit(0); }
      } catch { /* not JSON: a miss, below */ }
      process.exit(1);
    });
  ' "$want"
}

# The yes/no form, for the sites that only need the answer.
npm_has_version() {
  npm_version_manifest "$1" >/dev/null
}

# The version npm's `latest` dist-tag names for @yawlabs/mcp, for the
# backward-version guard. Prints it and returns 0 when it is a semver version
# -- a prerelease included: `npm publish` of a 1.1.0-rc.1 without --tag moves
# `latest` onto it, and that is a registry state to order against, not a read
# failure. Prints nothing and returns 1 when the registry cannot be read or
# the body carries no such tag. Returns 3 when the tag IS there but names
# something that is not a version, printing what npm returned so the guard
# can say exactly that instead of calling the registry unreadable: as JSON (so
# a null or a number reads as one), cut at 200 chars, with every backslash and
# non-printable-ASCII char turned into `?` -- warn and fail print through
# `echo -e`, which would turn a JSON `\u001b` back into a raw ESC.
#
# This is the packument read -- GET /@yawlabs%2Fmcp, the document
# npm_version_manifest explains `npm view` fetches from Cloudflare's edge
# under a 300 s max-age -- and the guard needs it CURRENT: a `latest` from
# before the previous release passes a version at or below the true latest
# through here, and npm then rejects it in step 4, after the bump commit, the
# tag and the push. So it goes through curl with the same cache-busting `_`
# query the other reads carry (measured 2026-10-03: CF-Cache-Status: MISS on
# a fresh query, where `npm view` had measured HIT with Age: 105), and asks
# for the abbreviated packument (Accept: application/vnd.npm.install-v1+json
# -- name, dist-tags, versions, modified; 64 KB against the full document's
# several hundred). Probe-only like its siblings: any failure is an empty
# answer, which the guard below treats as "could not read", never as "no
# versions".
npm_latest_version() {
  local body
  body=$(curl -fsSL --max-time 20 -H 'Accept: application/vnd.npm.install-v1+json' -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
    "https://registry.npmjs.org/@yawlabs%2Fmcp?_=$(date +%s)${RANDOM}" 2>/dev/null || echo "")
  [ -n "$body" ] || return 1
  printf %s "$body" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      let v;
      try { v = JSON.parse(s)["dist-tags"].latest; } catch { v = undefined; }
      if (v === undefined) process.exit(1);
      if (typeof v !== "string" || !/^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(v)) {
        process.stdout.write(String(JSON.stringify(v)).replace(/[^ -~]|\\/g, "?").slice(0, 200));
        process.exit(3);
      }
      process.stdout.write(v);
    });
  '
}

# The coreutils timeout(1) on PATH -- `timeout` or `gtimeout` -- by name, or
# nothing when neither is the coreutils one (BusyBox and Windows' own
# timeout.exe are different programs, hence the banner check; GNU's and
# uutils' both say coreutils). Step 5's mcp_timeout_setup keeps a copy of this
# lookup rather than calling it: that block is lifted out and run on its own
# by the release-sh tests, so it cannot depend on a helper defined up here.
coreutils_timeout_bin() {
  local t
  for t in timeout gtimeout; do
    command -v "$t" >/dev/null 2>&1 || continue
    case "$("$t" --version 2>/dev/null || true)" in
      *coreutils*) printf %s "$t"; return 0 ;;
    esac
  done
  return 0
}

# One dotted field out of a manifest npm_version_manifest printed, e.g.
# `npm_manifest_field "$body" dist.integrity`. Prints the string value, or
# nothing for a missing path, a non-string or an unparseable body -- the final
# verification's tarball check reads an empty integrity as "could not
# compare", never as a match.
npm_manifest_field() {
  printf %s "$1" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      let v;
      try {
        v = process.argv[1].split(".").reduce((o, k) => (o == null ? undefined : o[k]), JSON.parse(s));
      } catch { v = undefined; }
      process.stdout.write(typeof v === "string" ? v : "");
    });
  ' "$2"
}

# Rewrite server.json's version + packages[0].version to $1. Used by both the
# fresh-bump path and the resume self-heal, so the two can never drift.
# mcp-publisher's `publish` validates that server.json's version matches what
# npm reports for the referenced package -- the registry 400s on drift.
write_server_version() {
  node -e "const fs=require('fs'); const j=JSON.parse(fs.readFileSync('server.json','utf-8')); j.version=process.argv[1]; if(j.packages&&j.packages[0]) j.packages[0].version=process.argv[1]; fs.writeFileSync('server.json', JSON.stringify(j, null, 2) + '\n');" "$1"
}

# >>> changelog helpers
# Step 3 heads CHANGELOG.md's release notes with the version, in the bump
# commit: `## Unreleased -- <summary>` becomes `## <version> -- <summary>`
# (a bare `## Unreleased` becomes a bare `## <version>`), and a fresh, empty
# `## Unreleased` goes in above it, since scripts/verify-oam-floor.mjs --raise
# requires that heading to be the first section.
#
# Exit 0 when CHANGELOG.md has a heading for $1 -- `## $1` alone or with a
# ` -- <summary>` suffix -- which is what a retitle (or a hand edit) leaves.
# Every awk helper here drops a line's trailing carriage return first: on a
# CRLF CHANGELOG.md, awk on Linux and macOS sees a bare `## $1` line as
# `## $1\r` (Git for Windows' gawk drops the CR in text mode), and the exact
# compare missed it there (changelog_retitle below keeps CRLF files working
# too).
#
# CHANGELOG_AWK_PRELUDE is the first rule of every awk helper here. Per line it
# drops that carriage return and sets `heading`: 1 when the line starts with
# `## ` OUTSIDE a code fence. Fences open and close by the rule
# changelog_retitle's node code uses below (up to three spaces, then three or
# more backticks or tildes; closed by a line that is only the same character,
# at least as many of them), so the helpers that READ a section and the one
# that DEFINES it agree on where it ends. Before this the notes body ended at
# the first `## ` line of any kind, and a fenced example holding one cut the
# section short: the behaviour-change gate then reported an off switch named
# below that fence as absent. Written without interval expressions (`{0,3}`),
# which not every awk has.
CHANGELOG_AWK_PRELUDE='
function fence_marker(l,    c, n) {
  sub(/^ ? ? ?/, "", l)
  c = substr(l, 1, 1)
  if (c != "`" && c != "~") return ""
  n = 1
  while (substr(l, n + 1, 1) == c) n++
  return n >= 3 ? substr(l, 1, n) : ""
}
{
  sub(/\r$/, "")
  fenced = 0
  mark = fence_marker($0)
  if (fence != "") {
    fenced = 1
    trimmed = $0
    gsub(/^[ \t]+|[ \t]+$/, "", trimmed)
    if (mark != "" && substr(mark, 1, 1) == substr(fence, 1, 1) && length(mark) >= length(fence) && trimmed == mark) fence = ""
  } else if (mark != "") {
    fence = mark
    fenced = 1
  }
  heading = !fenced && index($0, "## ") == 1
}
'
changelog_version_heading() {
  awk -v h="## $1" "$CHANGELOG_AWK_PRELUDE"'heading && ($0 == h || index($0, h " -- ") == 1) { found = 1; exit } END { exit !found }' CHANGELOG.md 2>/dev/null
}

# The body of the section that holds v$1's notes: the `## $1` section once it
# exists, the `## Unreleased` section until then. The behaviour-change gate
# reads this, so it reads the right notes both before the retitle (a fresh
# run) and after it (a resume whose bump commit is made but not tagged).
changelog_notes_body() {
  if changelog_version_heading "$1"; then
    awk -v h="## $1" "$CHANGELOG_AWK_PRELUDE"'inside && heading { exit } heading && ($0 == h || index($0, h " -- ") == 1) { inside = 1; next } inside { print }' CHANGELOG.md 2>/dev/null || true
  else
    awk "$CHANGELOG_AWK_PRELUDE"'heading && /^## [Uu]nreleased( -- .*)?$/ { inside = 1; next } inside && heading { exit } inside { print }' CHANGELOG.md 2>/dev/null || true
  fi
}

# Exit 0 when this script's own `v$1` bump commit is already made: HEAD's
# package.json reads $1, the working copy does not differ from it (the same
# "bump is committed" test the resume dirt check makes, `git diff --quiet HEAD
# -- package.json`), and the last commit to touch package.json carries the
# subject step 3 writes, `v$1`. A retitle then would ride in a second `v$1`
# commit -- after a bump commit made by a release.sh that predates the retitle,
# step 3 used to make exactly that -- so it is skipped. A bump committed under
# any other subject (a merged `chore: release $1` PR, a hand commit) is not
# matched: step 3's retitle there is the release's only `v$1` commit.
changelog_bump_committed() {
  git diff --quiet HEAD -- package.json 2>/dev/null || return 1
  [ "$(git log -1 --format=%s HEAD -- package.json 2>/dev/null)" = "v$1" ] || return 1
  git show HEAD:package.json 2>/dev/null | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try { process.exit(JSON.parse(s).version === process.argv[1] ? 0 : 1); } catch { process.exit(1); }
    });
  ' "$1"
}

# `changelog_retitle check <version>` validates, `changelog_retitle write
# <version>` retitles. Exit 3: the first `## ` heading outside a code fence
# is not `## Unreleased` or `## Unreleased -- <summary>` (or there is no
# CHANGELOG.md), so there is nothing to retitle. Any other suffix is refused
# rather than carried over: `## Unreleased (wip)` became `## 1.2.0 (wip)`,
# which changelog_version_heading does not read as 1.2.0's heading, so a
# resume before the tag found only the fresh, empty Unreleased section and
# died. changelog_notes_body and verify-oam-floor.mjs take the same two
# spellings. Exit 4: the Unreleased section is empty -- blank lines only --
# which is a release with no notes, refused rather than shipped under an
# empty version heading. Exit 5: a code fence never closes, so every heading
# after it would read as fenced (verify-oam-floor.mjs refuses the same file).
# Fences are skipped the way verify-oam-floor.mjs skips them, and CRLF line
# endings are kept.
changelog_retitle() {
  node -e '
    const fs = require("fs");
    const [mode, v] = process.argv.slice(1);
    let text;
    try { text = fs.readFileSync("CHANGELOG.md", "utf8"); } catch { process.exit(3); }
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    const heads = [];
    let fence = null;
    lines.forEach((l, i) => {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(l);
      if (fence !== null) {
        if (m && m[1][0] === fence[0] && m[1].length >= fence.length && l.trim() === m[1]) fence = null;
        return;
      }
      if (m) { fence = m[1]; return; }
      if (l.startsWith("## ")) heads.push(i);
    });
    if (fence !== null) process.exit(5);
    const first = heads.length > 0 ? heads[0] : -1;
    const head = first === -1 ? null : /^## [Uu]nreleased((?: -- .*)?)$/.exec(lines[first]);
    // Exit 3 prints the offending first heading (JSON, so a trailing space or a
    // stray suffix is visible) for the caller to quote: the operator then sees
    // WHY it was refused, where the old message named exactly that heading and
    // no cause. No apostrophes in this body: it is inside a shell single quote.
    if (!head) {
      process.stdout.write(first === -1 ? "" : `${JSON.stringify(lines[first])}\n`);
      process.exit(3);
    }
    const end = heads.length > 1 ? heads[1] : lines.length;
    if (lines.slice(first + 1, end).every((l) => l.trim() === "")) process.exit(4);
    if (mode !== "write") process.exit(0);
    lines.splice(first, 1, "## Unreleased", "", `## ${v}${head[1]}`);
    fs.writeFileSync("CHANGELOG.md", lines.join(eol));
  ' "$1" "$2"
}
# <<< changelog helpers

# ---------- Main path: full release -------------------------------------------
# 5 steps. The build is just `npm run build` (tsup -> dist/index.js); npm
# publish ships the tarball directly. Install method is
# `npm install -g @yawlabs/mcp` or `npx -y @yawlabs/mcp`. See
# docs/v0.70.3-binary-track-decision.md for the rationale and the
# install-store union follow-up.
TOTAL_STEPS=5

echo -e "${CYAN}Pre-flight checks...${NC}"
CURRENT_VERSION=$(current_pkg_version)
RESUMING=false

if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  RESUMING=true
  # A resume is not a licence to publish a dirty tree. The legitimate resume
  # case -- died between the bump and the commit -- dirties exactly
  # package.json, package-lock.json, server.json and CHANGELOG.md, so gate on
  # everything ELSE. Without this, a re-run packed and published whatever happened to be
  # in the working tree while the tag pointed at a commit that did not contain
  # it, and step 5 then attested that version to the MCP registry. npm forbids
  # overwriting a published version, so the irreproducible tarball is permanent.
  #
  # Pathspec exclusion, not a grep over the status codes: porcelain is
  # "XY <path>", so the staged form ("M  package.json" -- an interrupt in the
  # window between `git add` and `commit`) and the mixed "MM " form must be
  # tolerated too, and a code-shaped regex misses both. -uno keeps a stray
  # untracked scratch file from hard-failing the resume; it is warned about
  # below instead, because pressuring the operator toward `git stash -u`
  # mid-release is its own way to lose work.
  #
  # CHANGELOG.md is tolerated too, but only while package.json still differs
  # from HEAD -- the bump commit is not made yet, so a dirty CHANGELOG.md is
  # step 3's retitle (or a fix to the notes) and goes into that commit with
  # the bump. Once the bump is committed, a dirty CHANGELOG.md is a change the
  # tag would not contain and the tarball would, like any other file.
  RESUME_DIRT_EXCLUDE=(':(exclude)package.json' ':(exclude)package-lock.json' ':(exclude)server.json')
  if ! git diff --quiet HEAD -- package.json 2>/dev/null; then
    RESUME_DIRT_EXCLUDE+=(':(exclude)CHANGELOG.md')
  fi
  RESUME_DIRT=$(git status --porcelain -uno -- . "${RESUME_DIRT_EXCLUDE[@]}")
  if [ -n "$RESUME_DIRT" ]; then
    printf '%s\n' "$RESUME_DIRT" >&2
    fail "Working directory has changes outside the version bump (listed above) -- commit or stash them before resuming. The tag would not contain them; the published tarball would."
  fi
  RESUME_UNTRACKED=$(git ls-files --others --exclude-standard)
  if [ -n "$RESUME_UNTRACKED" ]; then
    warn "Untracked files present -- not in the tag, but anything under package.json's \"files\" allow-list (dist, schemas, README.md, CHANGELOG.md) still gets packed: $(printf '%s' "$RESUME_UNTRACKED" | tr '\n' ' ')"
  fi
  info "Already at v${VERSION} -- resuming"
else
  if [ -n "$(git status --porcelain)" ]; then
    fail "Working directory not clean. Commit or stash changes first."
  fi
  info "Current: v${CURRENT_VERSION} -> v${VERSION}"
fi

# --- Guard: refuse to START from anywhere but main. Step 3 re-checks the
# branch right before the push (it can change between steps), but that check
# used to be the ONLY one, and it runs AFTER the bump commit and the annotated
# tag have landed on whatever branch is checked out. A feature branch sitting
# exactly at origin/main passes the HEAD comparison above, collects the
# v${VERSION} commit + tag, and only then dies -- and the re-run on main is not
# a resume (main's package.json is still the old version) so it trips the
# tag-collision guard below, leaving the operator to delete the stray tag and
# commit by hand. Failing here, before anything is written, is the cheap fix.
PREFLIGHT_BRANCH=$(current_branch)
if [ "$PREFLIGHT_BRANCH" != "main" ]; then
  if [ "$PREFLIGHT_BRANCH" = "HEAD" ]; then
    fail "Detached HEAD -- refusing to release. Check out main (git checkout main) and re-run ./release.sh ${VERSION}."
  fi
  fail "On branch '${PREFLIGHT_BRANCH}', not main -- refusing to release. The bump commit and tag would land on this branch and the push in step 3 would then refuse. Check out main and re-run ./release.sh ${VERSION}."
fi

# Pull the latest remote tags + commits so we can detect a stale local view of
# HEAD (e.g. a previous interrupted run that already pushed the bump).
# A failed fetch was previously downgraded to a warning, which was worse than
# useless: the guard below reads refs/remotes/origin/main, a LOCAL ref the
# failed fetch never touched, so it compared HEAD against a stale snapshot and
# passed cleanly. The "offline?" rationale did not hold either -- this script
# cannot finish offline; it pushes in step 3, publishes to npm in step 4, and
# downloads mcp-publisher from github.com in step 5.
#
# But the EXIT CODE alone does not answer the question this guard asks.
# `--tags` makes the WHOLE fetch exit non-zero when ANY ref is rejected -- most
# often a divergent local tag ("would clobber existing tag"), precisely what
# the bump-past-a-dead-release recovery leaves behind -- while
# refs/remotes/origin/main updates cleanly in the same run. So re-probe the
# branch ref directly and decide on THAT, and always surface the fetch output:
# discarding it with >/dev/null 2>&1 hid the one line naming the cause, for
# genuine auth and connectivity failures as much as for the tag case.
# Set before the fetch so the sync guard below can prefer it over the local
# tracking ref, and so `set -u` is satisfied on the success path where the
# fetch never populates it.
REMOTE_MAIN_SHA=""
FETCH_RC=0
FETCH_OUT=$(git fetch --tags --prune origin 2>&1) || FETCH_RC=$?
if [ "$FETCH_RC" -ne 0 ]; then
  # `|| echo ""` is load-bearing: under `set -e` with `pipefail` an unreachable
  # remote makes ls-remote exit 128, which would abort the script HERE -- before
  # either branch below runs -- and the operator would get the bare failure
  # banner with none of the fetch output this block exists to surface.
  REMOTE_MAIN_SHA=$(git ls-remote origin refs/heads/main 2>/dev/null | awk '{print $1}' || echo "")
  LOCAL_TRACKING_SHA=$(git rev-parse origin/main 2>/dev/null || echo "")
  if [ -n "$REMOTE_MAIN_SHA" ] && [ "$REMOTE_MAIN_SHA" = "$LOCAL_TRACKING_SHA" ]; then
    warn "git fetch exited ${FETCH_RC}, but origin/main is confirmed current at ${REMOTE_MAIN_SHA:0:9} -- continuing. Fetch output:"
    printf '%s\n' "$FETCH_OUT" >&2
  elif [ "${ALLOW_STALE_REMOTE:-}" = "1" ]; then
    if [ -n "$REMOTE_MAIN_SHA" ]; then
      warn "git fetch failed and ALLOW_STALE_REMOTE=1 -- but ls-remote DID answer: origin/main is at ${REMOTE_MAIN_SHA:0:9} while the local tracking ref reads ${LOCAL_TRACKING_SHA:0:9}. The sync guard below will use the ls-remote value, not the stale ref. Fetch output:"
    else
      warn "git fetch failed and ALLOW_STALE_REMOTE=1, and ls-remote could not answer either -- the sync guard below is running against a possibly STALE remote-tracking ref. Fetch output:"
    fi
    printf '%s\n' "$FETCH_OUT" >&2
  else
    printf '%s\n' "$FETCH_OUT" >&2
    fail "git fetch origin failed AND origin/main could not be confirmed current (fetch output above) -- refusing to release on a stale view of origin/main. The sync guard below reads the local remote-tracking ref, so it would pass on stale data and step 3's push would then be rejected non-fast-forward AFTER the bump commit and the annotated tag already exist. Fix connectivity or auth and re-run. Override with ALLOW_STALE_REMOTE=1."
  fi
fi
LOCAL_HEAD=$(current_head_sha)
# Prefer the sha ls-remote actually returned over the local tracking ref. When
# the fetch failed we may be holding proof of where origin/main really is, and
# the tracking ref is precisely the stale value this guard exists to distrust.
# On the success path REMOTE_MAIN_SHA is empty and the tracking ref is fresh.
if [ -n "$REMOTE_MAIN_SHA" ]; then
  REMOTE_HEAD="$REMOTE_MAIN_SHA"
else
  REMOTE_HEAD=$(git rev-parse origin/main 2>/dev/null || echo "")
fi
if [ -n "$REMOTE_HEAD" ] && [ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]; then
  # Nothing this script commits ahead of step 3 any more: until 1.0.11 the oam
  # floor move committed before step 1, and a failed gate left that commit on
  # local main for the re-run to carry over, which needed a whole branch of
  # exceptions here. The floor now moves only by hand (npm run
  # verify:oam-floor -- --raise), landed like any other change, so every
  # commit local main has and origin/main lacks is the operator's own.
  if [ "$RESUMING" = true ] && git merge-base --is-ancestor "$REMOTE_HEAD" "$LOCAL_HEAD" 2>/dev/null; then
    # A resume may be AHEAD, and only ahead: the prior run died between the
    # bump commit and the push, so HEAD is that commit on top of origin/main.
    # (A prior run that did push leaves the two equal -- the push itself moves
    # the tracking ref -- and never reaches this block, unless the fetch above
    # failed under ALLOW_STALE_REMOTE=1 and REMOTE_HEAD is an older ref, which
    # is still an ancestor.) A resume that is behind or diverged falls through
    # to the pull instruction below: step 3's push would be rejected
    # non-fast-forward, after every step 1-2 gate had been paid for.
    info "Local HEAD is ahead of origin/main (resuming a prior run) -- proceeding"
  elif git merge-base --is-ancestor "$REMOTE_HEAD" "$LOCAL_HEAD" 2>/dev/null; then
    # Strictly AHEAD: origin/main is an ancestor of HEAD, so there is nothing
    # to pull. Telling the operator to `git pull --ff-only` here is the wrong
    # instruction (it is a no-op) and hides the real state -- unpushed commits
    # that steps 3-5 would publish from a tree the remote has never seen.
    fail "Local main is AHEAD of origin/main (unpushed commits). Push them first: git push origin main"
  else
    fail "Local main is not at origin/main (behind or diverged). Pull first: git pull --ff-only origin main"
  fi
fi

# --- Guard: refuse a backward or duplicate version, BEFORE the expensive
# lint/test/build. npm only rejects a below-latest version at publish time
# (step 4), with a cryptic "Cannot implicitly apply the latest tag" error, after
# a full build + tag + push has already happened. Catch it here with a clear
# message. A version that is ALREADY published is a legitimate resume (later
# steps skip it), so only a not-yet-published version at or below the current
# npm latest is blocked.
LATEST_NPM_RC=0
LATEST_NPM=$(npm_latest_version) || LATEST_NPM_RC=$?
# Exit 3 is a `latest` that IS there but is not a version: keep what npm
# returned for the message below, and leave LATEST_NPM empty so nothing tries
# to order against it.
LATEST_NPM_BAD=""
if [ "$LATEST_NPM_RC" -eq 3 ]; then
  LATEST_NPM_BAD="$LATEST_NPM"
  LATEST_NPM=""
elif [ "$LATEST_NPM_RC" -ne 0 ]; then
  LATEST_NPM=""
fi
# npm_latest_version cannot distinguish "the registry read failed" from "the
# package is unpublished" -- both yield an empty string -- and the ordering
# guard below is gated on LATEST_NPM being non-empty, so a transient 5xx, proxy
# hiccup or DNS blip silently turned the whole backward-version check into a
# no-op, with zero output saying so. @yawlabs/mcp has been published
# continuously since 2026-05, so an empty result here is ALWAYS a read failure,
# never a first publish.
#
# The gap this closes is narrow but real. A fat-finger onto a PREVIOUSLY
# RELEASED number is already caught by the tag-collision guard below, since the
# tag is local after the fetch above. What slips through is a version that is
# untagged AND unpublished AND <= latest -- precisely what the "bump past a
# dead release, then delete the stale tag" recovery leaves behind (0.79.3,
# 0.77.0 and 0.75.3 all sit in that state in this repo today). npm still
# rejects the backward publish in step 4, so nothing bad ships; the cost is a
# junk bump commit and tag on protected main plus a wasted gate cycle.
#
# warn rather than fail on a RESUME: the version was already chosen, and
# possibly already published, by the earlier run, so refusing to continue over
# an unrelated probe would block the recovery re-run -- the same carve-out the
# npm-auth guard below makes on ALREADY_PUBLISHED.
if [ -z "$LATEST_NPM" ]; then
  if [ -n "${LATEST_NPM_BAD:-}" ]; then
    # The registry answered; its `latest` is just not something to order
    # against. Say what it is -- "unreadable, retry" would send the operator
    # round a loop no retry ends.
    if [ "$RESUMING" = true ] || [ "${ALLOW_UNVERIFIED_VERSION:-}" = "1" ]; then
      warn "npm's 'latest' dist-tag for @yawlabs/mcp is ${LATEST_NPM_BAD}, which is not a semver version, so the backward-version ordering guard is SKIPPED for this run"
    else
      fail "npm's 'latest' dist-tag for @yawlabs/mcp is ${LATEST_NPM_BAD}, which is not a semver version -- cannot verify version ordering. The registry answered, so a retry will not change this: check 'npm dist-tag ls @yawlabs/mcp' and point latest at a release (npm dist-tag add @yawlabs/mcp@<x.y.z> latest), or set ALLOW_UNVERIFIED_VERSION=1 to proceed deliberately."
    fi
  elif [ "$RESUMING" = true ] || [ "${ALLOW_UNVERIFIED_VERSION:-}" = "1" ]; then
    warn "npm's packument returned no 'latest' for @yawlabs/mcp -- the registry is unreadable, so the backward-version ordering guard is SKIPPED for this run"
  else
    fail "npm's packument returned no 'latest' for @yawlabs/mcp -- cannot verify version ordering. The package IS published, so this is a registry read failure, not a first publish; continuing would silently disable the backward-version guard. Retry, or set ALLOW_UNVERIFIED_VERSION=1 to proceed deliberately."
  fi
fi
ALREADY_PUBLISHED=""
# npm's `latest` names only a version it holds, so a latest equal to VERSION
# is proof by itself. It is also the resume after step 4 published and step 5
# died, and the per-version read below can miss once (a 20 s curl timeout, a
# 5xx): that miss left the ordering guard comparing VERSION with itself and
# failing the recovery re-run as a fat-finger.
if [ "$LATEST_NPM" = "$VERSION" ] || npm_has_version "$VERSION"; then ALREADY_PUBLISHED="$VERSION"; fi
if [ -n "$LATEST_NPM" ] && [ "$ALREADY_PUBLISHED" != "$VERSION" ]; then
  # Semver precedence over x.y.z, with LATEST_NPM possibly a prerelease (and
  # build metadata, which semver ignores). The cores decide first, so a latest
  # of 1.1.0-rc.1 keeps 1.0.19 out; on equal cores a release outranks a
  # prerelease, so 1.1.0 passes over 1.1.0-rc.1 -- npm moves latest onto it.
  # VERSION is strict x.y.z (the usage check above), so two prereleases never
  # meet here; anything unparsed is "not greater", the side that stops.
  if node -e 'const p=(s)=>{const m=/^([0-9]+)\.([0-9]+)\.([0-9]+)(-[^+]+)?(\+.*)?$/.exec(s);return m?{c:[Number(m[1]),Number(m[2]),Number(m[3])],pre:m[4]!==undefined}:null;};const a=p(process.argv[1]),b=p(process.argv[2]);if(!a||!b||a.pre)process.exit(1);for(let i=0;i<3;i++){if(a.c[i]>b.c[i])process.exit(0);if(a.c[i]<b.c[i])process.exit(1);}process.exit(b.pre?0:1);' "$VERSION" "$LATEST_NPM"; then
    info "Version ${VERSION} > published latest ${LATEST_NPM}"
  else
    fail "Version ${VERSION} is not greater than the published latest ${LATEST_NPM} -- npm will not move the 'latest' tag backward. This is almost always a fat-finger; pick a version > ${LATEST_NPM}."
  fi
fi

# --- Guard: the ~/.npmrc credential is not exercised until step 4's publish,
# which runs AFTER step 3 has committed, tagged and pushed v${VERSION} to
# protected main. The npm reads above are public and prove nothing
# about auth. Probe it here -- but fail OPEN unless the output actually carries
# a definitive auth error. An unreachable registry and npm's ARM64 exit-cleanup
# segfault both match none of the auth patterns, so both land in the warn: the
# segfault in particular fires AFTER the tool has printed its report, which is
# this script's model of it everywhere else, so NPM_WHO is typically populated
# rather than empty.
#
# stderr goes to a FILE rather than through 2>&1: npm writes its update-notifier
# block to stderr on a SUCCESSFUL run, and merging the streams would print five
# "npm notice" lines as the operator's npm identity.
#
# The hard fail is conditioned on ALREADY_PUBLISHED (computed just above).
# When this version is already on npm, step 4 skips the publish outright, so a
# lapsed token blocks nothing and must not abort a resume that only needs
# step 5 -- the same carve-out the GitHub-token guard below is built around.
#
# Honest scope: this proves credential PRESENCE, not publish rights on
# @yawlabs/mcp. A read-only or wrong-scope granular token passes `npm whoami`
# and still E403s in step 4.
WHOAMI_RC=0
WHOAMI_ERR=$(mktemp)
NPM_WHO=$(npm whoami 2>"$WHOAMI_ERR") || WHOAMI_RC=$?
WHOAMI_DIAG=$(cat "$WHOAMI_ERR" 2>/dev/null || true)
rm -f "$WHOAMI_ERR"
# Both streams in one variable, read through a here-string rather than piped
# into grep: under pipefail a `printf | grep -q` can report a miss on SIGPIPE.
WHOAMI_TEXT=$(printf '%s\n%s' "$NPM_WHO" "$WHOAMI_DIAG")
if [ "$WHOAMI_RC" -eq 0 ] && [ -n "$NPM_WHO" ]; then
  info "npm auth: ${NPM_WHO}"
elif grep -qE 'ENEEDAUTH|E401|need auth|log in' <<<"$WHOAMI_TEXT"; then
  if [ "$ALREADY_PUBLISHED" = "$VERSION" ]; then
    warn "npm is not authenticated, but @yawlabs/mcp@${VERSION} is already published so step 4 will skip the publish -- continuing. Restore the ~/.npmrc automation token before the next release."
  else
    fail "npm is not authenticated -- step 4 would fail AFTER v${VERSION} is committed, tagged and pushed to main. Restore the automation token line in ~/.npmrc (//registry.npmjs.org/:_authToken=<token>) and confirm with 'npm whoami'; do NOT run 'npm login --auth-type=web' -- it overwrites the automation token."
  fi
else
  warn "npm whoami inconclusive (exit ${WHOAMI_RC}): ${WHOAMI_DIAG:-${NPM_WHO:-no output}} -- proceeding; step 4 will surface a real auth failure"
fi

# --- Guard: the same shape for the OTHER credential, the one step 5 needs.
# Resolving it is pure local computation (two env reads plus one `gh` call)
# that depends on nothing steps 1-4 produce, yet it first runs at the
# `mcp-publisher login github` call -- after the irreversible npm publish.
#
# It must be present AND of a kind the registry accepts. Since upstream
# 37538c7 "Tighten GitHub token validation" (GHSA-gffq-g4jm-4rph, live on
# 2026-12-06) the registry's token exchange (internal/api/handlers/v0/auth/
# github_at.go) takes only tokens matching ^(ghp|github_pat)_[a-zA-Z0-9_]+$
# and answers anything else with 401 "This type of token is not accepted" --
# including the gho_ OAuth token `gh auth token` returns after a browser
# `gh auth login`, which is what mcp_registry_gh_token resolves to on a
# workstation with neither env var set. Measured 2026-12-09: a ghp_ classic PAT
# with read:org published io.github.YawLabs/aws-mcp; gho_ got the 401. That is
# how postgres-mcp 0.15.0 and aws-mcp 2.7.6 were stranded half-released: npm
# published in step 4, the registry refused the login in step 5.
#
# This guard is stricter than the registry and accepts ONLY a classic ghp_
# PAT, matching every other YawLabs release script (tailscale-mcp's
# registry_token_accepted() and the rest): a fine-grained github_pat_ passes
# the token exchange but cannot be relied on to read the org roles the
# io.github.YawLabs/* publish is granted from, so it fails here too.
#
# The one exception is a legitimate resume: when the registry already lists
# this version, step 5's own probe skips the entire auth block, so a bad token
# blocks nothing. The registry is probed ONLY when the token is bad, so a
# healthy run pays nothing extra; registry_has_version fails open (returns 1
# when the registry is unreadable), which here means fail closed -- the safe
# side before anything has changed.
#
# The token itself never reaches the output: at most its 4-character kind
# prefix (gho_, ghu_, ghs_, ...), which identifies the kind and nothing else.
REGISTRY_PREFLIGHT_TOKEN=$(mcp_registry_gh_token)
# An anchored regex, not a ghp_* glob: the glob would pass a bare "ghp_" and a
# token carrying the CR of a CRLF line in a shell profile, and both would then
# fail at the step-5 login after npm has shipped.
REGISTRY_PAT_RE='^ghp_[A-Za-z0-9_]+$'
if ! [[ "$REGISTRY_PREFLIGHT_TOKEN" =~ $REGISTRY_PAT_RE ]]; then
  if [ -z "$REGISTRY_PREFLIGHT_TOKEN" ]; then
    # Usually not a missing token but a shell that never read it: an export in
    # ~/.bash_profile reaches LOGIN shells only, so a run from a non-login or
    # agent shell sees both variables unset.
    REGISTRY_TOKEN_WHAT="is missing (GITHUB_TOKEN and MCP_REGISTRY_TOKEN unset, \`gh auth token\` empty; if the token is exported in ~/.bash_profile, that file is read by login shells only -- run from a fresh login shell, or \`source ~/.bash_profile\` first)"
  elif [[ "$REGISTRY_PREFLIGHT_TOKEN" =~ ^github_pat_ ]]; then
    REGISTRY_TOKEN_WHAT="is a fine-grained PAT (github_pat_), which logs in but cannot be relied on to read the org roles the io.github.YawLabs/* publish needs"
  elif [ "$REGISTRY_PREFLIGHT_TOKEN" = "ghp_" ]; then
    REGISTRY_TOKEN_WHAT="is a bare ghp_ prefix with no token after it"
  elif [[ "$REGISTRY_PREFLIGHT_TOKEN" =~ ^ghp_ ]]; then
    REGISTRY_TOKEN_WHAT="starts like a classic PAT but holds characters outside [A-Za-z0-9_] (a stray space, or the CR of a CRLF line in a shell profile?)"
  elif [[ "$REGISTRY_PREFLIGHT_TOKEN" =~ ^gh[a-z]_ ]]; then
    REGISTRY_TOKEN_WHAT="is a ${REGISTRY_PREFLIGHT_TOKEN:0:4} token, not a personal access token"
  else
    REGISTRY_TOKEN_WHAT="is not a GitHub personal access token (unrecognized kind)"
  fi
  unset REGISTRY_PREFLIGHT_TOKEN
  if registry_has_version "$VERSION"; then
    warn "The GitHub token for the step-5 MCP-registry login ${REGISTRY_TOKEN_WHAT}, but the registry already lists io.github.YawLabs/mcp ${VERSION}, so step 5 skips the login -- continuing. Set GITHUB_TOKEN or MCP_REGISTRY_TOKEN to a classic PAT (ghp_) with read:org from a YawLabs org Owner before the next release."
  else
    fail "The GitHub token for the step-5 MCP-registry login ${REGISTRY_TOKEN_WHAT}. The MCP registry accepts only personal access tokens that start with ghp_ or github_pat_ and refuses the gho_ OAuth token \`gh auth token\` returns after a browser \`gh auth login\`, and this release requires a classic PAT (ghp_) -- step 5 runs after the npm publish, so a refused login would strand v${VERSION} half-released. Export GITHUB_TOKEN (or MCP_REGISTRY_TOKEN) as a classic PAT (ghp_) with read:org from a YawLabs org Owner -- the known-good kind -- and re-run ./release.sh ${VERSION}. Nothing was changed."
  fi
fi
unset REGISTRY_PREFLIGHT_TOKEN

# --- Guard: on a FRESH bump, a tag v${VERSION} that already exists is a
# collision (e.g. a fat-finger reusing an old release number, as 0.8.0 did with
# the 2026-04 tag). Step 3's "tag already exists" branch would silently keep
# the OLD tag and ship the wrong commit. On a resume the tag legitimately
# already points at the bump commit, so this only fires on a fresh bump.
if [ "$RESUMING" != true ] && git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null 2>&1; then
  EXISTING_TAG_COMMIT=$(git rev-list -n1 "v${VERSION}")
  fail "Tag v${VERSION} already exists (at ${EXISTING_TAG_COMMIT:0:9}) -- refusing to reuse an existing release number on a new commit. Pick an unused version, or delete the stale tag if it is wrong."
fi

# --- Guard: step 3 retitles CHANGELOG.md's `## Unreleased` heading to
# v${VERSION} in the bump commit, so check here, before any gate runs, that
# it can: the first section must be `## Unreleased` and must hold notes. A
# release with an empty Unreleased section is REFUSED, not shipped under an
# empty version heading -- write the notes (or one line saying there are no
# user-facing changes) and re-run. Skipped when there is nothing to retitle:
# a `## ${VERSION}` heading already exists (step 3 retitled it on an earlier
# run, or it was headed by hand), the v${VERSION} tag does, or a `v${VERSION}`
# bump commit is made without either (an older release.sh's bump commit, which
# did not retitle) -- step 3 will not commit again, and warns instead. A bump
# committed under another subject (a merged release PR) is still checked: step
# 3 retitles it into the release's one `v${VERSION}` commit.
if ! changelog_version_heading "$VERSION" && ! git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null 2>&1 && ! changelog_bump_committed "$VERSION"; then
  CHANGELOG_RC=0
  CHANGELOG_FIRST=$(changelog_retitle check "$VERSION") || CHANGELOG_RC=$?
  case "$CHANGELOG_RC" in
    0) info "CHANGELOG.md: the Unreleased section will be headed ## ${VERSION} in the bump commit" ;;
    3) fail "CHANGELOG.md's first section is ${CHANGELOG_FIRST:-missing} -- release.sh retitles a bare '## Unreleased' (or one with a ' -- <summary>' suffix) to ${VERSION} in the bump commit, so the file has to open with one. Put this release's notes under a '## Unreleased' heading at the top and re-run ./release.sh ${VERSION}." ;;
    4) fail "CHANGELOG.md's Unreleased section is empty -- step 3 would head an empty section ## ${VERSION}. Write this release's notes under '## Unreleased' (a line saying there are no user-facing changes will do) and re-run ./release.sh ${VERSION}." ;;
    5) fail "CHANGELOG.md has a code fence (\`\`\` or ~~~) that never closes, so every heading after it reads as code. Close the fence and re-run ./release.sh ${VERSION}." ;;
    *) fail "Could not read CHANGELOG.md to check its Unreleased section (exit ${CHANGELOG_RC})." ;;
  esac
fi

# >>> resume evidence
# RESUMING only says package.json already reads v${VERSION}. That is what an
# interrupted run leaves, and equally what a merged bump commit or a hand-run
# `npm version --no-git-tag-version` leaves -- a tree no earlier run of this
# script ever confirmed. The confirm and the behaviour-change gate below are
# skipped only when there is more to see than that: a local v${VERSION} tag,
# which step 3 makes, or the version on npm, which step 4 publishes. A run
# that died between the bump and the tag has neither and is asked again, which
# costs one keypress.
#
# NOT PROOF OF AN EARLIER RUN: the tag check is local and takes a tag from any
# source. A plain hand-run `npm version X` commits AND tags vX (npm's
# git-tag-version defaults to true, which is why step 3 passes
# --no-git-tag-version), so that tree skips both prompts here, as it did
# before this check existed. Only the tag-less trees above are asked again.
RESUME_PROVEN=false
if [ "$RESUMING" = true ]; then
  if git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null 2>&1 || [ "$ALREADY_PUBLISHED" = "$VERSION" ]; then
    RESUME_PROVEN=true
  else
    warn "package.json already reads v${VERSION}, but there is no v${VERSION} tag and npm does not serve it -- no sign of an earlier run, so this one is confirmed like a fresh release"
  fi
fi
# <<< resume evidence

if [ "$SKIP_CONFIRM" != "true" ] && [ "$RESUME_PROVEN" != "true" ]; then
  echo ""
  echo -e "${YELLOW}About to release v${VERSION}. This will:${NC}"
  echo "  1. Run lint + typecheck + tests, and verify the oam floor on this machine's oam"
  echo "  2. Build the bundled CLI (npm run build), then install it into every supported client and launch it (npm run verify:clients, about 100 s)"
  echo "  3. Bump version in package.json + server.json, head CHANGELOG.md's Unreleased notes ## ${VERSION}, commit, tag, push"
  echo "  4. Publish to npm (using ~/.npmrc automation token)"
  echo "  5. Publish server.json to the MCP registry (mcp-publisher)"
  echo ""
  echo -e "  Install method is ${CYAN}npm install -g @yawlabs/mcp${NC} (or ${CYAN}npx -y @yawlabs/mcp${NC})."
  echo ""
  # The TTY check comes FIRST, ahead of both prompts. Without a terminal every
  # `read` below returns EOF instantly, so the behaviour-change gate would
  # "pass" on an empty answer and only then hit this abort -- a gate answering
  # itself, even though the release stopped anyway. Checking here means neither
  # prompt is ever reached without someone able to answer it.
  #
  # Exit 1, not 0: nothing was released, and the caller here is by definition
  # a wrapper (a pipe, nohup, an agent harness), which reads the exit code and
  # nothing else. A 0 told it the release happened. The interactive decline at
  # the bottom of this block keeps its 0 -- a human who answered N is looking
  # at the output, and a failure banner there would be wrong.
  if [ ! -t 0 ]; then
    echo "Aborted: stdin is not a terminal, so the confirm prompt cannot be answered."
    echo "Re-run with -y (or SKIP_CONFIRM=1 ./release.sh ${VERSION}) to release non-interactively."
    ABORTED=1
    exit 1
  fi
  # Behaviour-change prompt, deliberately BEFORE the release confirm rather
  # than folded into it. This package has real installs, and the failure it
  # guards is not a bug -- it is a default that changes without an opt-in, so
  # an already-working setup does something different on its next upgrade with
  # nothing in the user's own config having moved. Nothing else in this script
  # can detect that: it is a judgement about intent, not a property of the
  # diff, so the only place to catch it is a human answering out loud before
  # the irreversible steps.
  #
  # Answering "y" does not gate anything further; naming the off switch is the
  # whole point, because a default-on change with no documented way back is
  # the shape that costs users. It rides inside the same SKIP_CONFIRM branch,
  # so -y / SKIP_CONFIRM=1 skips it exactly like the confirm below.
  echo -e "${YELLOW}Does v${VERSION} change behaviour for an EXISTING user who opts into nothing?${NC}"
  echo "  A new default, a new ceiling, a changed threshold, a newly-enforced rule."
  # A floor move (MIN_OAM_VERSION raised by `npm run verify:oam-floor --
  # --raise` since the last release) IS a changed threshold, so a truthful
  # answer is yes when one is in this release. Its way back is `oam
  # self-update`, which the CHANGELOG block the raise writes already names, so
  # answering with that passes the check below.
  # A WHOLE LINE, not `read -n 1`. The sibling confirm below reads one
  # character safely because nothing reads after it; this one is followed by a
  # second prompt, and `-n 1` on an answer of "yes" leaves "es" in the buffer
  # for that second read to swallow as the off-switch name. "es" then matches
  # CHANGELOG.md as a substring of any word containing it, so the gate passed
  # itself -- the operator typing a NORMAL answer defeated the check.
  read -p "Behaviour change with no opt-in? (y/N) " -r BEHAVIOUR_REPLY || BEHAVIOUR_REPLY=""
  if [[ $BEHAVIOUR_REPLY =~ ^[Yy]([Ee][Ss])?$ ]]; then
    echo "  Then it needs an off switch, and CHANGELOG.md must name it."
    read -p "  Off switch (env var / flag), or blank to abort: " -r OFF_SWITCH || OFF_SWITCH=""
    OFF_SWITCH="${OFF_SWITCH#"${OFF_SWITCH%%[![:space:]]*}"}"
    OFF_SWITCH="${OFF_SWITCH%"${OFF_SWITCH##*[![:space:]]}"}"
    # The two aborts in this gate exit 1: they are the gate REFUSING, not the
    # operator declining, and nothing was released. Only the Continue? (y/N)
    # decline below exits 0.
    if [ -z "$OFF_SWITCH" ]; then
      echo "Aborted: a default-on behaviour change ships with a documented way back, or it does not ship."
      ABORTED=1
      exit 1
    fi
    # Scoped to THIS release's section, not the whole file. The point of the
    # gate is that THIS release documents the switch; an unscoped grep is
    # satisfied by a name mentioned three releases ago, which is exactly the
    # case where the operator most needs to be stopped.
    #
    # Which section that is depends on when this prompt runs. On a fresh run
    # the notes are under `## Unreleased`: step 3 heads them with the version
    # (in the bump commit) only after this gate. On a resume with no
    # v${VERSION} tag yet -- the resumes that are asked again, see the resume
    # evidence above -- step 3 may already have run its retitle (the bump
    # commit is made, or the run died just before it), so the notes are under
    # `## ${VERSION}` and the Unreleased section above them is the fresh,
    # empty one. changelog_notes_body
    # reads the `## ${VERSION}` section when it exists, Unreleased otherwise.
    if changelog_version_heading "$VERSION"; then
      NOTES_SECTION="## ${VERSION}"
    else
      NOTES_SECTION="Unreleased"
    fi
    NOTES_BODY=$(changelog_notes_body "$VERSION")
    # `-e` so a flag-shaped switch is a PATTERN, not an option. Without it
    # `grep -qF "--no-cap"` exits 2 with "unknown option", and the message
    # below then told the operator the name was absent from a file that
    # contains it -- an abort on the answer the prompt above asks for.
    if ! grep -qF -e "$OFF_SWITCH" <<<"$NOTES_BODY"; then
      echo "Aborted: '${OFF_SWITCH}' does not appear in CHANGELOG.md's ${NOTES_SECTION} section -- document it there first."
      ABORTED=1
      exit 1
    fi
    echo -e "  ${CYAN}${OFF_SWITCH}${NC} found in the ${NOTES_SECTION} section."
  fi
  echo ""
  # Non-interactive stdin (piped, nohup, an agent harness) gets EOF from
  # `read`, which returns non-zero -- under `set -e` that used to kill the run
  # with the generic "Release failed at line NNN" banner, as if a gate had
  # failed. Nothing has been mutated at this point, so say what happened and
  # exit the same clean way a declined prompt does. The `-t 0` guard that used
  # to sit here now runs at the top of this block, ahead of BOTH prompts --
  # see the comment there. `|| REPLY=""` still covers the EOF-on-a-tty case
  # (Ctrl-D), which no `-t 0` check can see.
  read -p "Continue? (y/N) " -n 1 -r || REPLY=""
  echo
  if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "Aborted."
    exit 0
  fi
fi

step 1 "Lint + typecheck + tests + oam floor"
run_npm_check "Lint" lint 'Found [0-9]+ error' 'Checked [1-9][0-9]* files'  # done_re is live on the exit-0 path: biome's "Checked N files" summary must appear, with N >= 1, or the gate fails on silence -- "Checked 0 files" is biome handed only ignored paths, the very shape the guard exists for. On the 139/134 path it is inert -- the lint-crash guard hard-fails before the ARM64 tolerance block that would read it.
run_npm_check "Type check" typecheck 'error TS[0-9]' '' 'node node_modules/typescript/bin/tsc --noEmit'
# >>> oam floor gate
# scripts/verify-oam-floor.mjs hosts a stdio @modelcontextprotocol/server
# server on THIS machine's oam through `oam run`, completes both protocol eras
# (2025-11-25 initialize, 2026-07-28 server/discover; each + tools/list +
# tools/call), and fails when oam is absent, cannot host it, or is below
# MIN_OAM_VERSION. It reads nothing from GitHub and moves nothing: the floor is
# the last release that check passed on, and only `npm run verify:oam-floor --
# --raise`, run by hand and committed like any other change, raises it. Until
# 1.0.11 this script moved the floor to GitHub's latest oam release in a commit
# of its own without running the check -- three moves in five days, each
# costing every machine that had not run `oam self-update` its oam hosting
# for nothing.
#
# The script prints exactly one `[verify:oam-floor] OK` or `FAIL` line, so
# fail_re and done_re anchor on those the way the test gate anchors on
# vitest's summary. A node_modules without the SDK lands in run_npm_check's
# toolchain message. SKIP_OAM_FLOOR_VERIFY=1 is the documented last resort
# (see the header) and it is checked here rather than inside run_npm_check,
# whose SKIP_LINT branch keys on the script name.
if [ "${SKIP_OAM_FLOOR_VERIFY:-}" = "1" ]; then
  warn "SKIP_OAM_FLOOR_VERIFY=1 -- skipping 'oam floor' (MIN_OAM_VERSION in src/oam-spawn.ts ships re-verified by nobody; the last resort for a machine without a working oam)"
else
  run_npm_check "oam floor" verify:oam-floor '^\[verify:oam-floor\] FAIL' '^\[verify:oam-floor\] OK'
  # oam is now proven present and at the floor, so the Tests gate below must
  # measure the suites that need a real oam instead of letting them skip (a
  # skipped run reads like a green one). Under these they fail rather than
  # skip when their own probe finds no usable oam:
  #   YAW_MCP_REQUIRE_OAM       -- the real-oam contract suite
  #                                (src/tests/oam-runtime-contract.test.ts)
  #   YAW_MCP_TEST_REQUIRE_OAM  -- the oam secret-entry rows
  #                                (src/tests/secret-entry-modern-process.test.ts)
  # A SKIP_OAM_FLOOR_VERIFY run leaves both unset, so a machine without oam
  # still skips them.
  export YAW_MCP_REQUIRE_OAM=1
  export YAW_MCP_TEST_REQUIRE_OAM=1
fi
# <<< oam floor gate
# Tests go through the same wrapper as lint/typecheck: `npm test` is an
# npm-run script on the same host that segfaults (139/134) in npm's exit
# cleanup AFTER the tool has printed its report, so a bare `npm test || fail`
# turned a green suite into a failed release. vitest's own summary line is the
# authority. The failure pattern is anchored to that summary rather than the
# looser 'FAIL|[0-9]+ failed': a test NAME containing "FAILS" already exists
# (foundry-routing.test.ts) and captured console output is echoed verbatim, so
# a loose pattern can hard-fail a passing run.
# `Errors +N error` is vitest's UNHANDLED-error summary line (an unhandled
# rejection or an error thrown outside any test). vitest prints it beside a
# fully-green `Test Files N passed` and exits 1, so without it in fail_re the
# ARM64 tolerance path above -- done_re matches, rc is the segfault -- would
# wave a red run through. Same one-or-more-space shape as the sibling summary
# rows; what keeps a test that echoes captured output from false-matching it
# is the trailing `[0-9]+ error` shape, not the spacing.
run_npm_check "Tests" test 'Test Files +[0-9]+ failed|Tests +[0-9]+ failed|Errors +[0-9]+ error' 'Test Files +[0-9]+ passed'
info "Lint + typecheck + tests + oam floor passed"

step 2 "Build"
# This build is deliberately belt-and-braces: package.json's `prepublishOnly`
# rebuilds again inside step 4's `npm publish`. Keeping it here fails a broken
# build BEFORE the irreversible commit+tag+push of step 3, which is worth one
# extra tsup run (a couple of seconds).
#
# What that means for the gates: the dist/ built here, and launched by the
# client matrix below, is NOT the dist/ that ships. On a fresh release this
# step runs before step 3's bump, and tsup.config.ts bakes package.json's
# version into the bundle as __VERSION__, so the gated build carries the
# PREVIOUS version string; the published one is prepublishOnly's rebuild, after
# the bump, which nothing launches. The two dist/ builds differ by that one
# `define` as long as the tree does not change between them -- step 3 touches
# only package.json, package-lock.json, server.json and CHANGELOG.md, and none
# of the other three feeds the bundle. The TARBALL differs by one file more:
# CHANGELOG.md ships (package.json `files`), so the tarball the client matrix
# packs below carries the notes under `## Unreleased` and the published one
# carries them under the version heading step 3 writes. (On a resume the bump
# is already in package.json, so both builds carry the new version.)
#
# Same ARM64 tolerance as run_npm_check, applied to the ARTIFACT rather than to
# a log marker: MINGW64 on Windows ARM64 can segfault (139/134) in npm's exit
# cleanup AFTER tsup has already written dist/index.js. tsup prints no stable
# completion marker, so the freshly-rewritten artifact is the evidence -- if
# dist/index.js is not newer than the moment this step started, the build
# really did fail.
BUILD_STARTED_AT=$(date +%s)
BUILD_RC=0
npm run build || BUILD_RC=$?
if [ "$BUILD_RC" -ne 0 ]; then
  BUILD_TOLERATED=false
  if [ "$IS_MINGW_ARM64" = true ] && { [ "$BUILD_RC" -eq 139 ] || [ "$BUILD_RC" -eq 134 ]; }; then
    DIST_MTIME=$(node -e 'try { process.stdout.write(String(Math.floor(require("fs").statSync("dist/index.js").mtimeMs / 1000))); } catch { process.stdout.write("0"); }')
    if [ "$DIST_MTIME" -ge "$BUILD_STARTED_AT" ]; then
      warn "Build: npm exited $BUILD_RC (ARM64 npm-run cleanup segfault) but dist/index.js was rewritten during this step -- tolerating"
      BUILD_TOLERATED=true
    fi
  fi
  [ "$BUILD_TOLERATED" = true ] || fail "Build failed (exit $BUILD_RC)"
fi
info "Build complete"
# >>> client matrix gate
# scripts/verify-clients.mjs runs the dist/ above, so it sits after the build
# and before step 3's irreversible bump, tag and push. It installs into every
# client id `install --help` names, at every scope each accepts, inside a temp
# HOME; launches each written entry exactly as its client spawns it, through a
# 127.0.0.1 registry serving `npm pack` of this checkout as @yawlabs/mcp@latest
# (so the entries stay what users get and still run this build); runs `claude
# mcp get mcp`, `gemini mcp list` and `codex mcp get mcp --json` where those
# CLIs are on PATH; and uninstalls. A client CLI that is absent is a skip line, not a
# failure. Like the oam floor gate, it prints exactly one
# `[verify:clients] OK` or `FAIL` line, and its per-check lines are indented,
# so the anchored patterns cannot match one of them.
if [ "${SKIP_CLIENT_MATRIX:-}" = "1" ]; then
  warn "SKIP_CLIENT_MATRIX=1 -- skipping 'Client matrix' (no installed entry was launched against this build)"
else
  run_npm_check "Client matrix" verify:clients '^\[verify:clients\] FAIL' '^\[verify:clients\] OK'
fi
# <<< client matrix gate

step 3 "Bump version to $VERSION, commit, tag, and push"
# Re-read current version (the resume path can skip a bump that's already done).
CURRENT_VERSION=$(current_pkg_version)
if [ "$CURRENT_VERSION" = "$VERSION" ]; then
  info "package.json already at v${VERSION} -- skipping bump"
  # ...but do NOT assume server.json came along. A tree where package.json was
  # bumped and server.json was not (an interrupted prior run, a hand-run
  # `npm version`, a bad merge) hits this branch, skips the bump entirely, and
  # then dies at the lockstep guard below with no way forward except editing
  # the file by hand. Re-read it here and self-heal.
  SERVER_VERSION=$(current_server_version)
  if [ "$SERVER_VERSION" = "$VERSION" ]; then
    info "server.json already at v${VERSION} -- skipping bump"
  else
    warn "server.json is at v${SERVER_VERSION} but package.json is v${VERSION} -- rewriting server.json to match"
    write_server_version "$VERSION"
    info "server.json bumped"
  fi
else
  # The one MUTATING npm call in the script, and the only one with no ARM64
  # segfault tolerance until now: `set -e` turned a 139 from npm's exit
  # cleanup into an abort AFTER package.json had already been rewritten. The
  # resume path recovers (package.json is excluded from the dirt check, and
  # server.json self-heals above), but the first run on the ARM box died here
  # every time. Same rule as run_npm_check: the tool's OUTPUT -- here the
  # version the file now carries -- is authoritative, not npm's exit code.
  bump_rc=0
  npm version "$VERSION" --no-git-tag-version || bump_rc=$?
  if [ "$bump_rc" -ne 0 ]; then
    BUMPED_VERSION=$(current_pkg_version 2>/dev/null || echo "")
    if [ "$IS_MINGW_ARM64" = true ] && { [ "$bump_rc" -eq 139 ] || [ "$bump_rc" -eq 134 ]; } && [ "$BUMPED_VERSION" = "$VERSION" ]; then
      warn "npm version exited $bump_rc (ARM64 npm exit-cleanup segfault) but package.json now reads v${VERSION} -- tolerating"
    else
      fail "npm version failed (exit $bump_rc); package.json reads '${BUMPED_VERSION:-unreadable}'"
    fi
  fi
  info "package.json bumped"
  # Keep server.json in lockstep. The script is the single source of truth
  # now; CI no longer rewrites server.json.
  write_server_version "$VERSION"
  info "server.json bumped"
fi

# >>> changelog retitle
# Head CHANGELOG.md's release notes with the version, in the bump commit
# below (see the changelog helpers). Re-read here rather than trusting the
# pre-flight check: the file can change while steps 1-2 run. Not when a
# `## ${VERSION}` heading already exists -- an earlier run's retitle, kept
# uncommitted or in its bump commit, or a hand edit -- and not when the
# v${VERSION} tag does: the bump commit is then made, and a retitle would put
# a second commit on top of the tag. Nor when a `v${VERSION}` bump commit is
# made with no tag yet (a resume after a release.sh old enough not to retitle
# made it): the retitle would ride in a second `v${VERSION}` commit. One commit
# per release, so the operator heads the notes by hand afterwards, as in the
# tag case. A bump committed under another subject (a merged release PR) is
# retitled as usual: that commit becomes the release's only `v${VERSION}` one.
if changelog_version_heading "$VERSION"; then
  info "CHANGELOG.md already has a ## ${VERSION} heading -- leaving its headings as they are"
elif git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null 2>&1; then
  warn "CHANGELOG.md has no ## ${VERSION} heading, but tag v${VERSION} already exists, so its commit is made -- not retitling. Head the notes by hand after the release."
elif changelog_bump_committed "$VERSION"; then
  warn "CHANGELOG.md has no ## ${VERSION} heading, but the v${VERSION} bump commit is already made (HEAD's package.json reads ${VERSION}) -- not retitling, which would make a second commit for this release. Head the notes ## ${VERSION} by hand after the release."
else
  RETITLE_RC=0
  RETITLE_FIRST=$(changelog_retitle write "$VERSION") || RETITLE_RC=$?
  case "$RETITLE_RC" in
    0) info "CHANGELOG.md: ## Unreleased retitled ## ${VERSION}, fresh ## Unreleased added above it" ;;
    3) fail "CHANGELOG.md's first section is ${RETITLE_FIRST:-missing}, not a bare '## Unreleased' or one with a ' -- <summary>' suffix -- nothing to retitle to ${VERSION}. Put the notes back under '## Unreleased' and re-run ./release.sh ${VERSION}: the version bump is not committed yet, and the re-run resumes from it." ;;
    4) fail "CHANGELOG.md's Unreleased section is empty now -- refusing to head an empty section ## ${VERSION}. Write the notes and re-run ./release.sh ${VERSION}: the version bump is not committed yet, and the re-run resumes from it." ;;
    5) fail "CHANGELOG.md now has a code fence (\`\`\` or ~~~) that never closes, so every heading after it reads as code. Close the fence and re-run ./release.sh ${VERSION}: the version bump is not committed yet, and the re-run resumes from it." ;;
    *) fail "Could not retitle CHANGELOG.md's Unreleased heading (exit ${RETITLE_RC}). The version bump is not committed yet; fix the file and re-run ./release.sh ${VERSION}." ;;
  esac
fi
# <<< changelog retitle

# CHANGELOG.md rides in the same commit as the bump: one commit per release.
if [ -n "$(git status --porcelain package.json package-lock.json server.json CHANGELOG.md 2>/dev/null)" ]; then
  git add package.json package-lock.json server.json CHANGELOG.md
  # core.hooksPath is pointed at a path with no hooks in it, so the bump commit
  # cannot be rewritten or rejected by a local hook (the gates it would re-run
  # are step 1's, already green). MSYS_NO_PATHCONV=1 is load-bearing on this
  # script's primary host: Git Bash rewrites a Unix-shaped argument into a
  # Windows path before git.exe sees it, so `/dev/null` arrives as
  # C:/Users/<user>/scoop/apps/git/<ver>/dev/null. The effect happens to be the
  # same (both are hook-free), but the config value git records is not the one
  # written here -- pin it so the line means what it reads as on every host.
  MSYS_NO_PATHCONV=1 git -c core.hooksPath=/dev/null commit -m "v${VERSION}"
  info "Committed version bump"
else
  info "Nothing to commit (already at v${VERSION})"
fi

# >>> tag-at-HEAD guard
# rev-parse --verify, as the pre-flight collision guard reads it: `git tag -l
# | grep -q` is a pipe under pipefail, and a substring match besides.
if git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null 2>&1; then
  # A pre-existing tag is the normal resume shape, but "the tag exists" is not
  # the same as "the tag describes what step 4 is about to publish". If the
  # operator committed a fix on main after an interrupted run had already
  # tagged, HEAD has moved and `npm publish` would pack a working tree the
  # tagged commit does not contain -- and npm forbids re-publishing, so the
  # tarball and the tag disagree permanently. The resume dirt guard only covers
  # UNCOMMITTED changes; this covers committed ones.
  #
  # Conditioned on the publish still being PENDING, and deliberately so: when
  # the version is already on npm, step 4 packs nothing, so tag/HEAD drift is
  # harmless -- that is exactly the v0.80.0 recovery (tag at the bump commit, a
  # description fix committed after it, re-run to finish step 5), and failing
  # there would block a recovery that works. The npm read is fresh rather than
  # the pre-flight value, per the re-read-at-every-step-boundary rule; an
  # unreadable registry leaves it empty and therefore fails CLOSED, which is
  # the right default in front of an irreversible publish.
  EXISTING_TAG_SHA=$(git rev-list -n1 "v${VERSION}")
  HEAD_SHA=$(current_head_sha)
  if [ "$EXISTING_TAG_SHA" != "$HEAD_SHA" ]; then
    TAG_DRIFT_PUBLISHED=""
    if npm_has_version "$VERSION"; then TAG_DRIFT_PUBLISHED="$VERSION"; fi
    if [ "$TAG_DRIFT_PUBLISHED" = "$VERSION" ]; then
      warn "Tag v${VERSION} points at ${EXISTING_TAG_SHA:0:9}, not HEAD (${HEAD_SHA:0:9}), but ${VERSION} is already on npm so step 4 will pack nothing -- continuing. The tag describes what was published; commits made since it are NOT in that tarball."
    else
      fail "Tag v${VERSION} exists at ${EXISTING_TAG_SHA:0:9} but HEAD is ${HEAD_SHA:0:9}, and ${VERSION} is not yet on npm -- refusing to publish a tree the tag does not describe. Either cut a new version, or, if the tag has NOT been pushed, move it onto HEAD: git tag -f -a v${VERSION} -m v${VERSION}. If it is already on origin, cut a new version instead; moving a published tag rewrites release history."
    fi
  else
    info "Tag v${VERSION} already exists at HEAD (${HEAD_SHA:0:9})"
  fi
else
  # Annotated (-a) so --follow-tags picks it up; lightweight tags are ignored
  # by --follow-tags and would silently fail to push.
  git tag -a "v${VERSION}" -m "v${VERSION}"
  info "Tag v${VERSION} created"
fi
# <<< tag-at-HEAD guard

# Re-verify package.json matches the tag BEFORE pushing -- catching a stale
# local index that was bumped-after-tag here prevents the "tag pushed without
# the matching version bump" failure mode.
PKG_NOW=$(current_pkg_version)
if [ "$PKG_NOW" != "$VERSION" ]; then
  fail "package.json shows $PKG_NOW but tag is v${VERSION} -- refusing to push"
fi
SERVER_NOW=$(current_server_version)
if [ "$SERVER_NOW" != "$VERSION" ]; then
  fail "server.json shows $SERVER_NOW but tag is v${VERSION} -- refusing to push (registry would 400 on drift)"
fi
# The other half of the registry contract, checked in the same place and for
# the same reason: mcp-publisher proves ownership by reading `mcpName` out of
# the published npm package and comparing it to server.json's `name`. A
# mismatch is only surfaced in step 5, which runs AFTER the irreversible npm
# publish -- stranding the release with a version on npm that can never be
# registered. Version drift already fails here; name drift now does too.
# >>> registry identity guard
MCPNAME_NOW=$(current_pkg_mcp_name)
SERVER_NAME_NOW=$(current_server_name)
if [ "$MCPNAME_NOW" != "$SERVER_NAME_NOW" ]; then
  fail "package.json mcpName (${MCPNAME_NOW:-<unset>}) != server.json name (${SERVER_NAME_NOW:-<unset>}) -- refusing to push. The MCP registry would reject the ownership check in step 5, after npm publish has already gone out."
fi
# Both names agreeing is not enough: this script spells the identity out
# itself. registry_has_version, npm_version_manifest and npm_latest_version ask
# about io.github.YawLabs/mcp and @yawlabs/mcp by literal URL, and every
# message names them. After a rename that updates both files consistently, each
# of those reads would ask about the OLD name: step 4 would publish, and step 5
# would then wait for a package npm will never serve under that name. Stop
# here, before the push and the publish, until the script is renamed with them.
PKG_NAME_NOW=$(current_pkg_name)
if [ "$SERVER_NAME_NOW" != "io.github.YawLabs/mcp" ] || [ "$PKG_NAME_NOW" != "@yawlabs/mcp" ]; then
  fail "release.sh is written for io.github.YawLabs/mcp on the MCP registry and @yawlabs/mcp on npm, but server.json name is ${SERVER_NAME_NOW:-<unset>} and package.json name is ${PKG_NAME_NOW:-<unset>} -- refusing to push. Its registry and npm reads would ask about the old names; update every io.github.YawLabs/mcp, io.github.YawLabs%2Fmcp, @yawlabs/mcp and @yawlabs%2Fmcp in release.sh first."
fi
# <<< registry identity guard

# Re-read the branch here (not at script start -- it can change between steps)
# and refuse to run the push from anywhere but main. `git push origin main`
# pushes the LOCAL main ref, not HEAD: from a feature branch it would push a
# main that does not contain the bump commit, and --follow-tags would skip
# v${VERSION} because the tag is not reachable from the pushed ref. The push
# "succeeds", nothing lands, and steps 4-5 publish a version whose commit and
# tag exist only on this workstation.
CURRENT_BRANCH=$(current_branch)
if [ "$CURRENT_BRANCH" != "main" ]; then
  if [ "$CURRENT_BRANCH" = "HEAD" ]; then
    fail "Detached HEAD -- refusing to push. Check out main (git checkout main) and re-run ./release.sh ${VERSION}."
  fi
  fail "On branch '${CURRENT_BRANCH}', not main -- refusing to run 'git push origin main --follow-tags'. It would push the local main ref (which does NOT contain the v${VERSION} bump commit) and silently skip the tag. Merge or check out main, then re-run ./release.sh ${VERSION}."
fi

# >>> stale-tag guard
# --follow-tags pushes EVERY annotated tag that is missing from origin and
# reachable from the pushed ref -- not only v${VERSION}. The pre-flight fetch
# runs --prune, which drops stale remote-tracking branches but not tags (that
# is --prune-tags, which it does not pass), so a local tag origin no longer
# holds -- what the "bump past a dead release, delete its tag on origin"
# recovery leaves behind -- survives every fetch and rides along on this
# push, re-creating on origin a release tag that was deleted on purpose. The
# one tag this run may add is its own; any other that --follow-tags would
# carry stops the push, by name.
#
# ls-remote, because there is no remote-tracking view of tags to read
# locally. Bounded through coreutils timeout(1) where there is one, as step
# 5's registry calls are -- git has no deadline flag, and an ls-remote that
# never answers would hang the release here, after the bump commit. Fails
# CLOSED when the read does not answer: the push right after needs the same
# remote, so there is nothing to gain from guessing.
STALE_TAG_TIMEOUT_BIN=$(coreutils_timeout_bin)
REMOTE_TAG_RC=0
if [ -n "$STALE_TAG_TIMEOUT_BIN" ]; then
  REMOTE_TAG_LIST=$("$STALE_TAG_TIMEOUT_BIN" --foreground -k 10 60 git ls-remote --tags --refs origin 2>&1) || REMOTE_TAG_RC=$?
else
  warn "Neither timeout nor gtimeout on PATH is the coreutils one -- the read of origin's tags before the push runs unbounded"
  REMOTE_TAG_LIST=$(git ls-remote --tags --refs origin 2>&1) || REMOTE_TAG_RC=$?
fi
if [ "$REMOTE_TAG_RC" -ne 0 ]; then
  printf '%s\n' "$REMOTE_TAG_LIST" >&2
  fail "Could not list origin's tags (git ls-remote exited ${REMOTE_TAG_RC}; output above) -- refusing to push without knowing which local tags --follow-tags would add. Fix connectivity or auth and re-run ./release.sh ${VERSION}: the bump commit and v${VERSION} are local, and the re-run resumes from them."
fi
# One ref per line, matched whole (-x) so v1.0.1 cannot pass as v1.0.10.
# The local names come from %(refname:strip=2), not :short -- :short renders a
# tag as `tags/<name>` when a local branch shares its name, and that spelling
# matched nothing below, so such a stale tag was silently skipped.
REMOTE_TAG_REFS=$(awk '{ print $2 }' <<<"$REMOTE_TAG_LIST")
STALE_TAGS=""
while read -r LOCAL_TAG_TYPE LOCAL_TAG; do
  [ -n "$LOCAL_TAG" ] || continue
  [ "$LOCAL_TAG" = "v${VERSION}" ] && continue
  grep -qxF -e "refs/tags/${LOCAL_TAG}" <<<"$REMOTE_TAG_REFS" && continue
  # Absent from origin. Only what --follow-tags would push counts: an
  # ANNOTATED tag (objecttype tag) whose commit is reachable from the main
  # being pushed. A lightweight tag never rides along, nor does one pointing
  # off the pushed history, so neither blocks a release.
  [ "$LOCAL_TAG_TYPE" = "tag" ] || continue
  git merge-base --is-ancestor "refs/tags/${LOCAL_TAG}^{commit}" HEAD 2>/dev/null || continue
  STALE_TAGS="${STALE_TAGS} ${LOCAL_TAG}"
done <<<"$(git for-each-ref --format='%(objecttype) %(refname:strip=2)' refs/tags)"
if [ -n "$STALE_TAGS" ]; then
  fail "Local annotated tag(s)${STALE_TAGS} are absent from origin, and 'git push --follow-tags' would push them alongside v${VERSION}. A release tag deleted on origin on purpose must not come back: delete each here too (git tag -d <tag>) and re-run ./release.sh ${VERSION} -- the bump commit and v${VERSION} are local, and the re-run resumes from them. If one is meant to exist on origin, push it deliberately first (git push origin <tag>)."
fi
info "No stale local tag for --follow-tags to carry"
# <<< stale-tag guard

git push origin main --follow-tags
info "Pushed to origin"

step 4 "Publish to npm"
# The script is the publisher now. ~/.npmrc must carry the automation token
# (NOT a WebAuthn web session: `npm login --auth-type=web` overwrites the
# automation token and the next publish EOTPs on WebAuthn). The pre-flight
# npm auth guard's message carries the restore steps.
PUBLISHED_VERSION=""
if npm_has_version "$VERSION"; then PUBLISHED_VERSION="$VERSION"; fi
# Which branch ran decides how the final tarball-content check READS a
# mismatch: bytes on npm that differ from what THIS run packed are an anomaly,
# while bytes that differ from a tree whose version was already live are the
# documented post-tag-commit recovery. Same fact, opposite conclusions.
NPM_PUBLISHED_THIS_RUN=false
if [ "$PUBLISHED_VERSION" = "$VERSION" ]; then
  info "@yawlabs/mcp@${VERSION} already on npm -- skipping"
else
  # >>> step-4 npm publish
  # ONE attempt. An OTP-class refusal (EOTP / EAUTH on npm's code line, or a
  # one-time-password prompt) fails on the first try, like every other
  # refusal. This step used to retry it three times, 30 s apart, a leftover
  # from when a fresh `npm login --auth-type=web` session was how it
  # authenticated (such a session could take ~30 s to propagate). With the
  # automation token this step requires, an OTP challenge means ~/.npmrc
  # holds a web session or the wrong token, and waiting does not fix that.
  # The `while true` is a single pass: every path through its body ends in
  # `break` (step 4 goes on) or `fail`.
  NPM_ALREADY_THERE=false
  while true; do
    PUBLISH_LOG=$(mktemp)
    # `|| PUBLISH_RC=$?` rather than `if npm publish ...; then`: the exit code
    # itself is needed below, and under `set -o pipefail` the pipeline carries
    # npm's code, not tee's.
    PUBLISH_RC=0
    npm publish --access public 2>&1 | tee "$PUBLISH_LOG" || PUBLISH_RC=$?
    if [ "$PUBLISH_RC" -eq 0 ]; then
      rm -f "$PUBLISH_LOG"
      break
    fi
    # npm's own word that the version is already there: the E403 "You cannot
    # publish over the previously published versions". Reachable when the
    # skip probe above missed a version npm holds -- its read path lagging its
    # write path, or this host unable to reach it -- which is exactly the
    # state a re-run after step 5's timeout starts from. Treated as the skip
    # it should have been, so that re-run's advice holds: NPM_PUBLISHED_THIS_RUN
    # stays false, and the tarball check at the end reads any difference as
    # post-tag drift, not as a corrupted publish. Checked before the ARM64
    # probe below, which would otherwise read the same version as this run's.
    if grep -q 'cannot publish over the previously published versions' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      NPM_ALREADY_THERE=true
      break
    fi
    # Same ARM64 tolerance the build and the step-1 gates get, applied to the
    # one command where a false failure is most expensive: npm can segfault
    # (139/134) in its exit cleanup AFTER the tarball has been accepted, and
    # npm forbids re-publishing a version, so a re-run of a "failed" publish
    # dies on EPUBLISHCONFLICT with the release half-done. The registry is the
    # authority -- ask it, on step 5's clock: NPM_WAIT_BUDGET seconds (default
    # 600) of reads 5 s apart, since npm's read path can lag its write path by
    # minutes (the @yawlabs/fetch-mcp 0.8.2 release on 2026-09-29 spent 295 s
    # of a 300 s gate on it), and giving up early sends a publish that landed
    # into the failure below. Wall-clock elapsed, with a progress line every
    # 30 s, as in step 5. Not when npm's log already carries the registry's
    # refusal -- an OTP challenge, an auth error, any 4xx -- matched on npm's
    # own "code" line so a stray E4 in the tarball's integrity string cannot
    # match: that is npm's answer, and waiting out the budget would only delay
    # it. A transport error or a 5xx
    # still probes: a PUT the registry accepted may have landed before the
    # connection dropped.
    if [ "$IS_MINGW_ARM64" = true ] && { [ "$PUBLISH_RC" -eq 139 ] || [ "$PUBLISH_RC" -eq 134 ]; } \
      && ! grep -qE 'npm (error|ERR!) code (EOTP|EAUTH|ENEEDAUTH|E4[0-9][0-9])|one-time password' "$PUBLISH_LOG"; then
      PUBLISH_PROBE=""
      PROBE_START=$(date +%s)
      PROBE_TICK=30
      while true; do
        if npm_has_version "$VERSION"; then PUBLISH_PROBE="$VERSION"; break; fi
        PROBE_WAITED=$(( $(date +%s) - PROBE_START ))
        if [ "$PROBE_WAITED" -ge "$NPM_WAIT_BUDGET" ]; then
          warn "npm publish exited $PUBLISH_RC and npm still does not serve @yawlabs/mcp@${VERSION} after ${PROBE_WAITED}s -- reading it as a failed publish"
          break
        fi
        if [ "$PROBE_WAITED" -ge "$PROBE_TICK" ]; then
          echo "  ... npm does not serve @yawlabs/mcp@${VERSION} yet (${PROBE_WAITED}s of ${NPM_WAIT_BUDGET}s)"
          PROBE_TICK=$((PROBE_TICK + 30))
        fi
        sleep 5
      done
      if [ "$PUBLISH_PROBE" = "$VERSION" ]; then
        warn "npm publish exited $PUBLISH_RC (ARM64 npm exit-cleanup segfault) but @yawlabs/mcp@${VERSION} is live on npm -- tolerating"
        rm -f "$PUBLISH_LOG"
        break
      fi
    fi
    # Anchored on npm's own "code" line, the way the ARM64 branch above is: a
    # bare EOTP|OTP matched any of those letters anywhere in the log -- an
    # "OTP" inside the tarball's integrity string, say -- and read a packaging
    # error as an OTP challenge, which got its own message (and, while this
    # step still retried, two more attempts and 60 s of sleep).
    if ! grep -qE 'npm (error|ERR!) code (EOTP|EAUTH)|one-time password' "$PUBLISH_LOG"; then
      rm -f "$PUBLISH_LOG"
      fail "npm publish failed (non-OTP error -- see output above). If E401/E404, your ~/.npmrc session is stale: restore the automation token line (//registry.npmjs.org/:_authToken=<token>), confirm with 'npm whoami', and re-run ./release.sh ${VERSION}."
    fi
    rm -f "$PUBLISH_LOG"
    fail "npm publish failed on an OTP-class refusal (not retried). npm asked for a one-time password or refused the credentials, which the automation token this step expects never causes: an OTP challenge means the token in ~/.npmrc is missing or wrong. Restore the automation token line (//registry.npmjs.org/:_authToken=<token>) and confirm with 'npm whoami'; do NOT run 'npm login --auth-type=web' -- it overwrites the automation token. Then re-run ./release.sh ${VERSION} -- v${VERSION} is already committed, tagged and pushed, so steps 1-2 repeat their gates and build, step 3 skips what is done, and step 4 publishes."
  done
  if [ "$NPM_ALREADY_THERE" = true ]; then
    warn "npm already holds @yawlabs/mcp@${VERSION} (its E403 said so) though the pre-publish read did not show it yet -- treating step 4 as skipped; npm's read path is lagging, or this host cannot read it, and step 5 waits for it unless the MCP registry already lists the version"
  else
    NPM_PUBLISHED_THIS_RUN=true
    info "Published @yawlabs/mcp@${VERSION} to npm"
  fi
  # <<< step-4 npm publish
fi

step 5 "Publish server.json to MCP registry"
# Idempotence, per the header claim that every step is re-runnable: the
# registry rejects a duplicate (name, version), so a re-run after a COMPLETED
# step 5 died here. Ask the registry whether this exact version is already
# listed and skip the whole step (download, auth, publish) when it is.
# registry_has_version carries the cache-buster and the fail-open contract;
# see its header for why an un-busted read breaks exactly this guarantee.
REGISTRY_HAS_VERSION=false
# Set by the publish block below when the registry refuses a duplicate, and
# when it retried an attempt that may have landed without a clear answer (the
# registry's own 502-504, a timeout, a dropped connection); both are read
# again by the final verification, so they need a value on every path.
MCP_ALREADY_LISTED=false
MCP_GATEWAY_RETRIED=false
if registry_has_version "$VERSION"; then
  REGISTRY_HAS_VERSION=true
fi

if [ "$REGISTRY_HAS_VERSION" = true ]; then
  info "io.github.YawLabs/mcp@${VERSION} already on the MCP registry -- skipping publish"
else
  # >>> step-5 npm wait
  # Before `mcp-publisher publish`: the registry accepts server.json only after
  # ITS fetch of npm's per-version document succeeds (npm_version_manifest has
  # the URL and the validator's source line), so wait until that document
  # answers from here. Cloudflare never serves it from the edge cache, so what
  # this waits on is npm's own write-to-read lag. That is not seconds: the
  # 1.0.17 release (2026-09-29) waited 142 s over 24 reads for it. The budget
  # is NPM_WAIT_BUDGET seconds -- NPM_PROPAGATION_TIMEOUT, default 600, which
  # matches the sibling MCP repos' gates now: the @yawlabs/fetch-mcp 0.8.2
  # release the same day spent 295 s of its 300 s gate on the same wait, and
  # this default was 300 too -- validated in the pre-flight so a typo cannot
  # fail the release here, after the publish -- a clock, not the ten reads
  # that used to expire against the packument's five-minute edge TTL.
  # Wall-clock elapsed rather than a count of sleeps, so the figures in the
  # messages stay true when a read itself is slow; a progress line every 30 s
  # so a slow npm reads as waiting, not as hung.
  NPM_WAIT_START=$(date +%s)
  NPM_WAIT_TICK=30
  NPM_WAITED=0
  NPM_READS=0
  NPM_SERVES_VERSION=false
  while true; do
    NPM_READS=$((NPM_READS + 1))
    if npm_has_version "$VERSION"; then
      NPM_SERVES_VERSION=true
    fi
    NPM_WAITED=$(( $(date +%s) - NPM_WAIT_START ))
    if [ "$NPM_SERVES_VERSION" = true ] || [ "$NPM_WAITED" -ge "$NPM_WAIT_BUDGET" ]; then
      break
    fi
    if [ "$NPM_WAITED" -ge "$NPM_WAIT_TICK" ]; then
      echo "  ... npm does not serve @yawlabs/mcp@${VERSION} yet (${NPM_WAITED}s of ${NPM_WAIT_BUDGET}s)"
      NPM_WAIT_TICK=$((NPM_WAIT_TICK + 30))
    fi
    sleep 5
  done
  if [ "$NPM_SERVES_VERSION" != true ]; then
    fail "npm does not serve @yawlabs/mcp@${VERSION} after ${NPM_WAITED}s of reading https://registry.npmjs.org/@yawlabs%2Fmcp/${VERSION} every 5s -- refusing to publish to the MCP registry, whose validator reads that same document and would answer 400. npm accepted the publish in step 4, so its read path is lagging its write path, or this host cannot reach it. Once that URL answers from here (curl it), re-run ./release.sh ${VERSION}: steps 1-2 repeat their gates and build, steps 3-4 skip what is done, and step 5 waits again; NPM_PROPAGATION_TIMEOUT=1200 gives it longer."
  fi
  if [ "$NPM_READS" -gt 1 ]; then
    info "npm serves @yawlabs/mcp@${VERSION} (after ${NPM_WAITED}s and ${NPM_READS} reads)"
  else
    info "npm serves @yawlabs/mcp@${VERSION}"
  fi
  # <<< step-5 npm wait

  # Download mcp-publisher to a temp dir at the pinned version and check the
  # tarball's sha256 against the checksums file of that same release.
  WORKDIR=$(mktemp -d)
  # mcp-publisher ships a tarball per (platform, arch). Map the current host to
  # the matching tarball name so this works on a Linux, macOS, or Windows
  # release-driver machine.
  #
  # We use node (already a hard dep) rather than `uname` because MINGW64 on
  # Windows ARM64 reports x86_64 via `uname -m` even when the kernel is arm64,
  # which would pick the wrong Windows binary.
  HOST_INFO=$(node -e 'process.stdout.write(process.platform + " " + process.arch)')
  case "$HOST_INFO" in
    "linux x64")    GOOS=linux;   GOARCH=amd64 ;;
    "linux arm64")  GOOS=linux;   GOARCH=arm64 ;;
    "darwin x64")   GOOS=darwin;  GOARCH=amd64 ;;
    "darwin arm64") GOOS=darwin;  GOARCH=arm64 ;;
    "win32 x64")    GOOS=windows; GOARCH=amd64 ;;
    "win32 arm64")  GOOS=windows; GOARCH=arm64 ;;
    *) fail "Unsupported host for mcp-publisher: $HOST_INFO" ;;
  esac
  TARBALL="mcp-publisher_${GOOS}_${GOARCH}.tar.gz"
  info "Downloading mcp-publisher ${MCP_PUBLISHER_VERSION} (${GOOS}/${GOARCH})"
  # Both downloads are bounded, like every other curl in this script: they run
  # AFTER the npm publish, and a stalled GitHub download with no limit would
  # hang the release with the version live on npm and unregistered. A failure
  # names the re-run, as the other step-5 failures do.
  DL_RC=0
  curl -fsSL --connect-timeout 20 --max-time 120 -o "${WORKDIR}/${TARBALL}" \
    "https://github.com/modelcontextprotocol/registry/releases/download/${MCP_PUBLISHER_VERSION}/${TARBALL}" || DL_RC=$?
  [ "$DL_RC" -eq 0 ] || fail "Could not download mcp-publisher ${MCP_PUBLISHER_VERSION} (${TARBALL}) from its GitHub release (curl exit ${DL_RC}; the limit is 120s). npm already serves @yawlabs/mcp@${VERSION}; the MCP registry publish has not been attempted. Re-run ./release.sh ${VERSION} once github.com answers: steps 1-2 repeat their gates and build, steps 3-4 skip what is done, and step 5 downloads again."

  # Check the tarball against the release's own checksums file. This is
  # DOWNLOAD INTEGRITY only: the checksums file comes from the same GitHub
  # release as the tarball, no signature or attestation is verified, and the
  # digest is deliberately not pinned here (see MCP_PUBLISHER_VERSION). It
  # catches a truncated or corrupted download, not a replaced release asset.
  info "Verifying ${TARBALL} against the release's checksums.txt"
  DL_RC=0
  curl -fsSL --connect-timeout 20 --max-time 60 -o "${WORKDIR}/checksums.txt" \
    "https://github.com/modelcontextprotocol/registry/releases/download/${MCP_PUBLISHER_VERSION}/registry_${MCP_PUBLISHER_VERSION#v}_checksums.txt" || DL_RC=$?
  [ "$DL_RC" -eq 0 ] || fail "Could not download mcp-publisher ${MCP_PUBLISHER_VERSION}'s checksums file from its GitHub release (curl exit ${DL_RC}; the limit is 60s). npm already serves @yawlabs/mcp@${VERSION}; the MCP registry publish has not been attempted. Re-run ./release.sh ${VERSION} once github.com answers: steps 1-2 repeat their gates and build, steps 3-4 skip what is done, and step 5 downloads again."
  # sha256sum on Linux/Git-Bash; shasum -a 256 is the macOS stock spelling.
  if command -v sha256sum >/dev/null; then
    (cd "$WORKDIR" && sha256sum -c --ignore-missing < checksums.txt) || fail "sha256 verification failed for ${TARBALL} -- refusing to run an unverified binary"
  else
    (cd "$WORKDIR" && shasum -a 256 -c --ignore-missing < checksums.txt) || fail "sha256 verification failed for ${TARBALL} -- refusing to run an unverified binary"
  fi

  # Windows tarballs extract to mcp-publisher.exe, POSIX ones to mcp-publisher.
  BIN_NAME="mcp-publisher"
  if [ "$GOOS" = "windows" ]; then BIN_NAME="mcp-publisher.exe"; fi
  tar -xzf "${WORKDIR}/${TARBALL}" -C "$WORKDIR" "$BIN_NAME"
  chmod +x "${WORKDIR}/${BIN_NAME}"
  "${WORKDIR}/${BIN_NAME}" --help >/dev/null
  info "mcp-publisher ${MCP_PUBLISHER_VERSION} ready (sha256 verified)"

  # Auth: the registry's `login github` accepts a pre-set GitHub token via
  # `MCP_GITHUB_TOKEN` (or `--token`) and skips the OAuth device flow -- it
  # exchanges the GitHub token for a fresh Registry JWT and writes it to
  # ~/.config/mcp-publisher/token.json.
  TOKEN_FILE="${HOME}/.config/mcp-publisher/token.json"
  # >>> mcp-publisher time limit
  # mcp_bounded <command...>: run one mcp-publisher call -- the login or a
  # publish attempt -- with a time limit, so a registry that never answers
  # cannot hang step 5. mcp-publisher sends with a bare Go http.Client: Go's
  # default transport gives up on a dial after 30 s and on a TLS handshake
  # after 10 s, but waits for the answer with no limit at all. The limit here
  # is MCP_PUBLISH_TIMEOUT_S seconds (default 90; 0 turns it off), then TERM,
  # then KILL MCP_PUBLISH_KILL_AFTER_S seconds later (default 10; at least 1,
  # since timeout(1) reads 0 as never), through coreutils timeout(1).
  # --foreground keeps mcp-publisher in the terminal's process group, so
  # Ctrl-C still reaches it. Git Bash and most glibc distributions ship GNU
  # timeout, Ubuntu 26.04 LTS ships uutils' compatible one (its banner also
  # says coreutils), and macOS gets it as gtimeout from Homebrew coreutils.
  # BusyBox (Alpine) and Windows' own timeout.exe are different programs,
  # which is why the version banner is checked. Without a coreutils timeout
  # the call runs unbounded, and a warning says so. A call the limit stopped
  # exits 124 -- or 137 when the KILL was needed, on newer coreutils such as
  # GNU 9.4 (Git Bash's 8.32 exits 124 even then) -- prints a line on stderr
  # saying so, and sets MCP_BOUNDED_STOPPED.
  mcp_timeout_setup() {
    MCP_TIMEOUT_READY=1
    MCP_PUBLISH_TIMEOUT_S="${MCP_PUBLISH_TIMEOUT_S:-90}"
    case "$MCP_PUBLISH_TIMEOUT_S" in
      '' | *[!0-9]*)
        warn "MCP_PUBLISH_TIMEOUT_S='${MCP_PUBLISH_TIMEOUT_S}' is not whole seconds -- using 90"
        MCP_PUBLISH_TIMEOUT_S=90
        ;;
    esac
    local kill_after="${MCP_PUBLISH_KILL_AFTER_S:-10}"
    case "$kill_after" in
      '' | *[!0-9]*) kill_after=0 ;;
    esac
    if [ "$kill_after" -eq 0 ]; then
      warn "MCP_PUBLISH_KILL_AFTER_S='${MCP_PUBLISH_KILL_AFTER_S}' is not whole seconds above 0 -- using 10"
      kill_after=10
    fi
    MCP_PUBLISH_KILL_AFTER_S="$kill_after"
    MCP_TIMEOUT_BIN=""
    local t
    for t in timeout gtimeout; do
      command -v "$t" >/dev/null 2>&1 || continue
      case "$("$t" --version 2>/dev/null || true)" in
        *coreutils*)
          MCP_TIMEOUT_BIN="$t"
          break
          ;;
      esac
    done
    if [ -z "$MCP_TIMEOUT_BIN" ]; then
      warn "Neither timeout nor gtimeout on PATH is the coreutils one -- a registry that never answers would hang step 5"
    fi
  }
  mcp_bounded() {
    [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
    MCP_BOUNDED_STOPPED=""
    if [ -z "$MCP_TIMEOUT_BIN" ]; then
      "$@"
      return
    fi
    local rc=0
    "$MCP_TIMEOUT_BIN" --foreground -k "$MCP_PUBLISH_KILL_AFTER_S" "$MCP_PUBLISH_TIMEOUT_S" "$@" || rc=$?
    if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
      MCP_BOUNDED_STOPPED=1
      echo "mcp-publisher did not answer within ${MCP_PUBLISH_TIMEOUT_S}s -- stopped it" >&2
    fi
    return "$rc"
  }
  # <<< mcp-publisher time limit
  mcp_timeout_setup
  # mcp_registry_ensure_token <margin-seconds> [quiet]: make sure the persisted
  # registry token has at least <margin> seconds left, refreshing it through
  # `mcp-publisher login github` when it is missing, unparseable, or closer to
  # expiry than that. Reads the JWT's `exp` claim via node so we don't
  # reinvent the JWT parser in bash. The registry issues tokens for 5 minutes
  # (v1.8.1 internal/auth/jwt.go). Called with 240 s before the first
  # publish, and again, quietly, with 120 s before every retry below: an
  # attempt that meets a timing-out gateway spends the gateway's own timeout
  # before its 504 arrives, so four attempts and their 30/60/90 s waits can
  # outlast the token the first login issued, and an expired token turns the
  # lag the retry absorbs into a 401 that fails the release.
  mcp_registry_ensure_token() {
    TOKEN_STATUS=$(mktemp)
    node -e '
      const fs = require("fs");
      const path = process.argv[1];
      if (!fs.existsSync(path)) { process.stdout.write("missing"); process.exit(0); }
      let t;
      try { t = JSON.parse(fs.readFileSync(path, "utf-8")); } catch { process.stdout.write("unparseable"); process.exit(0); }
      const p = (t.token || "").split(".")[1];
      if (!p) { process.stdout.write("unparseable"); process.exit(0); }
      let claims;
      try { claims = JSON.parse(Buffer.from(p, "base64url").toString()); } catch { process.stdout.write("unparseable"); process.exit(0); }
      if (typeof claims.exp === "number" && claims.exp * 1000 > Date.now() + Number(process.argv[2]) * 1000) {
        process.stdout.write("valid");
      } else {
        process.stdout.write("expired");
      }
    ' "$TOKEN_FILE" "$1" > "$TOKEN_STATUS" 2>/dev/null || echo "unparseable" > "$TOKEN_STATUS"
    TOKEN_STATE=$(cat "$TOKEN_STATUS")
    rm -f "$TOKEN_STATUS"
    if [ "$TOKEN_STATE" != "valid" ]; then
      # Token refresh needs a GitHub token the registry accepts: a valid one,
      # or the login fails with a 401. Here the registry also reads the org
      # roles the token can see, and grants `io.github.YawLabs/*` only to a
      # YawLabs org Owner (a classic PAT with repo, user, read:org, write:org or
      # admin:org lets it read them, as does a fine-grained PAT that can read
      # the organization's Members). It enforces that grant only at publish.
      # The pre-flight token-kind guard nonetheless admits only a classic ghp_
      # PAT, as every YawLabs release script does: a fine-grained one cannot
      # be relied on to read those roles.
      # Resolution order:
      #   1. $GITHUB_TOKEN (explicit env, takes priority -- a classic ghp_ PAT
      #      with read:org from a YawLabs org Owner)
      #   2. $MCP_REGISTRY_TOKEN (an explicit override name some setups use)
      #   3. `gh auth token` -- only useful when gh holds a PAT (GH_TOKEN /
      #      GITHUB_TOKEN set to one, or one stored with
      #      `gh auth login --with-token`). After a browser `gh auth login` it
      #      returns a gho_ OAuth token, which the registry's token exchange
      #      has refused with a 401 since upstream 37538c7 (2026-12-06); the
      #      pre-flight token-kind guard stops such a run before step 1.
      # mcp-publisher reads the GitHub token only at login and writes the
      # registry JWT it gets back to ${TOKEN_FILE}. That JWT lasts 300 seconds,
      # so it covers this step's publish and retries and nothing later: every
      # release needs a GitHub token here again (see mcp_registry_gh_token).
      # Same resolution the pre-flight probe ran, through the shared helper so
      # the two cannot drift. The info() stays HERE rather than inside the
      # helper: the helper's stdout is captured, so anything printed in it would
      # be concatenated into the token itself.
      REGISTRY_GH_TOKEN=$(mcp_registry_gh_token)
      if [ -n "$REGISTRY_GH_TOKEN" ] && [ -z "${GITHUB_TOKEN:-}" ] && [ -z "${MCP_REGISTRY_TOKEN:-}" ]; then
        info "MCP-registry auth: using \`gh auth token\` (fallback)"
      fi
      if [ -z "$REGISTRY_GH_TOKEN" ]; then
        # No "log in by hand with the downloaded binary" option here: fail()
        # exits, and the EXIT trap deletes ${WORKDIR} with the binary in it;
        # and a JWT from a manual login would expire (300 s) while the re-run
        # repeats steps 1-2.
        fail "mcp-publisher token ${TOKEN_STATE} and no GitHub token available. Set GITHUB_TOKEN (a classic PAT (ghp_) with read:org from a YawLabs org Owner); the \`gh auth token\` fallback works only when gh holds a PAT (GH_TOKEN/GITHUB_TOKEN set to one, or one stored with \`gh auth login --with-token\`), never after a browser \`gh auth login\`, whose gho_ token the registry refuses. Then re-run ./release.sh ${VERSION}: steps 1-2 repeat their gates and build, steps 3-4 skip what is done."
      fi
      info "MCP-registry token ${TOKEN_STATE} -- refreshing via \`mcp-publisher login github\`"
      # A login the limit stopped is the registry not answering. Any other
      # failure is in mcp-publisher's output above the step's own message.
      if ! MCP_GITHUB_TOKEN="$REGISTRY_GH_TOKEN" mcp_bounded "${WORKDIR}/${BIN_NAME}" login github; then
        if [ -n "${MCP_BOUNDED_STOPPED:-}" ]; then
          fail "The MCP registry did not answer mcp-publisher login within ${MCP_PUBLISH_TIMEOUT_S}s. Re-run ./release.sh ${VERSION} once it answers: steps 1-2 repeat their gates and build, steps 3-4 skip what is done."
        fi
        fail "mcp-publisher login github failed -- its output is above. A 401 there is the registry refusing the token exchange -- most often the GitHub token (GITHUB_TOKEN, MCP_REGISTRY_TOKEN or \`gh auth token\`) is invalid, expired or not a PAT (the registry refuses everything but ghp_ and github_pat_, including the gho_ token \`gh auth token\` returns after a browser \`gh auth login\`; the gh fallback works only when gh holds a PAT -- GH_TOKEN/GITHUB_TOKEN set to one, or one stored with \`gh auth login --with-token\`), though the registry answers 401 when GitHub's own API fails too; a 429, a 5xx or a connection error is the registry or the network. Re-run ./release.sh ${VERSION} once that is fixed: steps 1-2 repeat their gates and build, steps 3-4 skip what is done."
      fi
    else
      [ "${2:-}" = quiet ] || info "Reusing persisted mcp-publisher token at ${TOKEN_FILE}"
    fi
  }
  mcp_registry_ensure_token 240

  # >>> mcp-publisher publish
  # The registry checks the npm side of server.json by fetching, from ITS
  # network, the per-version document step 5 has just seen from here, and
  # that can still come back 404. How long npm takes end to end, measured in
  # this family: ctxlint's v0.27.0 (2026-09-13) ran out its own 60 s wait on
  # the same per-version document and was accepted by the registry only on
  # attempt 3 of 3, about 150 s after npm had accepted the tarball. Hence the
  # family's retry -- four attempts, 30 s, 60 s, then 90 s apart -- rather
  # than a few seconds.
  #
  # Retried ONLY on the shape waiting cures, in the wording of the LIVE
  # registry (v1.8.1 on 2026-09-29; the validator was reworded by registry
  # PR #1411, in v1.8.0 -- the v1.7.9 client this script pins only relays
  # the server's text):
  #   - npm's per-version 404, naming this version: "exists, but version
  #     '<v>' was not found (status: 404)", or, when the validator could not
  #     classify its package-level check, "version '<v>' not found
  #     (status: 404)";
  #   - "Likely transient, retry later": npm's 429 or 5xx, or a 404 whose
  #     package-level check hit a network error, 429 or 5xx, as seen from
  #     the registry;
  #   - "failed to fetch package metadata from NPM": no status at all.
  # The version is matched as the validator's own "version '<v>'", not as a
  # bare string: mcp-publisher after v1.8.1 (registry main) prints
  # "Publishing <name>@<v> to ..." before any error, so after a pin bump a
  # bare match would let a missing-package 404 buy all the waits. That 404
  # -- "NPM package '<p>' not found", no version -- says the package itself
  # is missing, which waiting does not cure. A duplicate version means the
  # registry already HOLDS this one -- an earlier run registered it, or the
  # probe above read a stale listing -- which is the state this step exists
  # to reach, so it counts as done. (Held is not listed: a version marked
  # deleted is still a duplicate, and the final verification says so.)
  #
  # The registry's OWN transient answers are retried on the same clock: HTTP
  # 429, 502, 503 or 504 on the publish call itself. The 1.0.17 release met a
  # 504 from its nginx gateway ("504 Gateway Time-out") while plain listing
  # reads were timing out too -- the registry was slow, not saying no. A
  # retry is safe even when the timed-out attempt did land: the registry then
  # refuses the duplicate, which counts as done above.
  #
  # An attempt that gets no answer at all is retried on the same clock:
  # mcp_bounded (above) stops one the registry never answers -- at the
  # default, at most 100 s, inside the 120 s the token check before each
  # retry leaves -- and the client reports a connection that drops before or
  # while answering as "error sending request" or "error reading response".
  # The request may have landed then, so a duplicate on the retry means it
  # did. A connection the client reports as never opened -- a dial, DNS, proxy
  # or certificate error, a TLS handshake that timed out, a proxy that refused
  # the tunnel -- is retried as well, but cannot have landed, and neither can
  # an attempt the registry refused with a 429. A handshake the far end cut off
  # reads like any other drop (EOF, a reset), and is treated as one.
  #
  # Anything else
  # fails at once with mcp-publisher's own text -- an expired login, the 422
  # schema report, a mcpName that does not match -- because none of those
  # gets better by waiting. `|| RC=$?` for the same reason as step 4: the
  # exit code is needed, and under pipefail the pipeline carries the
  # publisher's, not tee's.
  MCP_PUBLISH_TRY=1
  MCP_PUBLISH_MAX=4
  MCP_ALREADY_LISTED=false
  MCP_GATEWAY_RETRIED=false
  # Set up once above, right after the helpers; repeated here -- a no-op in
  # the script -- so the block also works when extracted alone (the tests do
  # that): the attempt below runs in a pipeline's subshell, which cannot set
  # it for the checks after it.
  [ -n "${MCP_TIMEOUT_READY:-}" ] || mcp_timeout_setup
  while true; do
    MCP_PUBLISH_LOG=$(mktemp)
    MCP_PUBLISH_RC=0
    mcp_bounded "${WORKDIR}/${BIN_NAME}" publish 2>&1 | tee "$MCP_PUBLISH_LOG" || MCP_PUBLISH_RC=$?
    if [ "$MCP_PUBLISH_RC" -eq 0 ]; then
      rm -f "$MCP_PUBLISH_LOG"
      break
    fi
    if grep -qiE 'duplicate version|already exists' "$MCP_PUBLISH_LOG"; then
      rm -f "$MCP_PUBLISH_LOG"
      MCP_ALREADY_LISTED=true
      break
    fi
    MCP_RETRY_WHY=""
    if grep -q 'status 400' "$MCP_PUBLISH_LOG" \
      && { { grep -qE 'not found \(status: *[0-9]+\)' "$MCP_PUBLISH_LOG" && grep -qF "version '${VERSION}'" "$MCP_PUBLISH_LOG"; } \
        || grep -qE 'Likely transient, retry later|failed to fetch package metadata from NPM' "$MCP_PUBLISH_LOG"; }; then
      MCP_RETRY_WHY="cannot fetch @yawlabs/mcp@${VERSION} from npm yet"
      MCP_GIVE_UP="The MCP registry still cannot fetch @yawlabs/mcp@${VERSION} from npm after ${MCP_PUBLISH_MAX} attempts over 180s, although npm serves it from here."
    elif grep -qE 'server returned status (429|502|503|504)([^0-9]|$)' "$MCP_PUBLISH_LOG"; then
      MCP_GATEWAY_STATUS=$(grep -oE 'server returned status (429|502|503|504)' "$MCP_PUBLISH_LOG" | head -n 1 | grep -oE '[0-9]+$' || true)
      MCP_RETRY_WHY="answered HTTP ${MCP_GATEWAY_STATUS} itself -- busy or timing out, not a verdict"
      # A 502-504 can come after the attempt landed; a 429 refused it.
      if [ "$MCP_GATEWAY_STATUS" != 429 ]; then MCP_GATEWAY_RETRIED=true; fi
      MCP_GIVE_UP="The MCP registry still answers HTTP ${MCP_GATEWAY_STATUS} after ${MCP_PUBLISH_MAX} attempts over 180s -- it is having trouble of its own."
    elif [ -n "${MCP_TIMEOUT_BIN:-}" ] && { [ "$MCP_PUBLISH_RC" -eq 124 ] || [ "$MCP_PUBLISH_RC" -eq 137 ]; }; then
      MCP_RETRY_WHY="did not answer within ${MCP_PUBLISH_TIMEOUT_S}s"
      MCP_GATEWAY_RETRIED=true
      MCP_GIVE_UP="The MCP registry still does not answer within ${MCP_PUBLISH_TIMEOUT_S}s after ${MCP_PUBLISH_MAX} attempts."
    # A proxy that refuses the tunnel leaves only the rest of its status line
    # right after the quoted URL: a reason phrase that starts with a capital
    # (Go's own errors there start lower case, or are EOF), nothing at all, or
    # "unknown status code" when the line stops at the code. Matching it right
    # after the URL keeps bytes a server echoes back inside Go's own quoted
    # error text from passing for one. A refusal of any other shape reads as a
    # drop, which changes only how a later duplicate is reported.
    elif grep -q 'error sending request' "$MCP_PUBLISH_LOG" \
      && grep -qE 'dial tcp|proxyconnect|tls:|x509:|TLS handshake timeout|error sending request: [A-Z][a-z]+ "[^"]*": ( *|unknown status code|[A-Z]([a-z]|[A-Z]+[ a-z(-]).*)$' "$MCP_PUBLISH_LOG"; then
      MCP_RETRY_WHY="could not be reached"
      MCP_GIVE_UP="The MCP registry still cannot be reached after ${MCP_PUBLISH_MAX} attempts."
    elif grep -qE 'error sending request|error reading response' "$MCP_PUBLISH_LOG"; then
      MCP_RETRY_WHY="dropped the connection without an answer"
      MCP_GATEWAY_RETRIED=true
      MCP_GIVE_UP="The MCP registry still drops the connection after ${MCP_PUBLISH_MAX} attempts."
    fi
    if [ -n "$MCP_RETRY_WHY" ]; then
      rm -f "$MCP_PUBLISH_LOG"
      if [ "$MCP_PUBLISH_TRY" -ge "$MCP_PUBLISH_MAX" ]; then
        fail "${MCP_GIVE_UP} Re-run ./release.sh ${VERSION} in a few minutes: steps 1-2 repeat their gates and build, steps 3-4 skip what is done, and step 5 tries again."
      fi
      MCP_PUBLISH_WAIT=$((MCP_PUBLISH_TRY * 30))
      warn "The MCP registry ${MCP_RETRY_WHY} (attempt ${MCP_PUBLISH_TRY}/${MCP_PUBLISH_MAX}) -- retrying in ${MCP_PUBLISH_WAIT}s"
      MCP_PUBLISH_TRY=$((MCP_PUBLISH_TRY + 1))
      sleep "$MCP_PUBLISH_WAIT"
      # Re-checked before every retry, quietly: see mcp_registry_ensure_token.
      mcp_registry_ensure_token 120 quiet
      continue
    fi
    # The registry decides the namespace grant at login, from the org roles the
    # token can read, but enforces it only at publish: a token that cannot read
    # YawLabs org roles, or whose owner is not a YawLabs org Owner, logs in fine
    # and is refused here with a 403.
    if grep -q 'server returned status 403' "$MCP_PUBLISH_LOG"; then
      warn "A 403 on publish is the registry refusing the io.github.YawLabs namespace. It grants that namespace only to a YawLabs org Owner whose token can read org roles: a classic PAT with the repo, user, read:org, write:org or admin:org scope, or a fine-grained PAT with read access to the organization's Members. The membership does not have to be public, whatever the registry's own message says."
    fi
    rm -f "$MCP_PUBLISH_LOG"
    fail "mcp-publisher publish failed (exit ${MCP_PUBLISH_RC}) -- its output is above. Fix the cause and re-run ./release.sh ${VERSION}: steps 1-2 repeat their gates and build, steps 3-4 skip what is done."
  done
  if [ "$MCP_ALREADY_LISTED" = true ] && [ "$MCP_GATEWAY_RETRIED" = true ]; then
    # A duplicate right after an attempt that may have landed without a clear
    # answer -- the registry's own 502-504, a timeout, a dropped connection --
    # is that attempt having landed, not an earlier run's.
    info "Published server.json to MCP registry: an attempt of this run that got no clear answer landed, and the registry refused the retry of io.github.YawLabs/mcp@${VERSION} as a duplicate"
  elif [ "$MCP_ALREADY_LISTED" = true ]; then
    info "The MCP registry already holds io.github.YawLabs/mcp@${VERSION} (it refused a duplicate) -- nothing to publish"
  else
    info "Published server.json to MCP registry"
  fi
  # <<< mcp-publisher publish
fi

# Final verification across the channels this script owns: npm (its version
# AND the CONTENT of the tarball it is serving), the MCP registry, the local
# package.json, and the local git tag.
#
# Two things this block used to claim rather than check. (1) It compared
# version STRINGS only, and a version string proves a push happened, not that
# what is being served is what this run built. (2) The comment named the MCP
# registry as one of the channels and the banner below says "released to npm +
# MCP registry", while nothing ever read the registry back -- its success was
# inferred from mcp-publisher's exit code alone, even though a parsed registry
# read already existed in step 5.
echo ""
echo -e "${CYAN}Verifying...${NC}"
# One read of npm's per-version document (npm_version_manifest: the uncached
# one, never `npm view`) serves both npm checks below -- the version, and the
# integrity of the tarball it carries.
NPM_FINAL_MANIFEST=$(npm_version_manifest "$VERSION" || echo "")
if [ -n "$NPM_FINAL_MANIFEST" ]; then
  info "npm: @yawlabs/mcp@${VERSION}"
else
  warn "npm does not serve @yawlabs/mcp@${VERSION} (https://registry.npmjs.org/@yawlabs%2Fmcp/${VERSION} answered nothing usable)"
fi

# CONTENT, not the version string. An npm tarball is content-addressed: `npm
# pack` normalizes the metadata a tar carries per host (mtime, uid/gid, mode),
# so re-packing the same tree reproduces the exact sha512 integrity the
# registry reports for the published tarball. Measured on this package rather
# than assumed -- two `tsup` builds through `clean: true` plus two
# `npm pack --dry-run --json` runs gave byte-identical integrity across fresh
# mtimes. That makes this the one check that can answer "are the bytes on npm
# the bytes this run built?".
#
# --dry-run writes no tarball and runs no prepublishOnly rebuild, so it is
# cheap and side-effect free. The JSON on stdout is authoritative rather than
# npm's exit code -- the ARM64 exit-cleanup segfault lands AFTER the report,
# the same rule every other npm call in this script follows. The published
# side is the `dist.integrity` of the manifest read above: no second
# round-trip, and never through `npm view`. Fail-OPEN throughout: an
# unreadable integrity on either side warns that the comparison could not
# run. Nothing here can fail the release, which has already gone out and
# cannot be taken back.
PUBLISHED_INTEGRITY=$(npm_manifest_field "$NPM_FINAL_MANIFEST" dist.integrity)
LOCAL_INTEGRITY=$(npm pack --dry-run --json 2>/dev/null | node -e '
  let s = "";
  process.stdin.on("data", (d) => { s += d; });
  process.stdin.on("end", () => {
    try {
      const j = JSON.parse(s);
      const first = Array.isArray(j) ? j[0] : j;
      process.stdout.write((first && first.integrity) || "");
    } catch { process.stdout.write(""); }
  });
' | tr -d '[:space:]' || echo "")
if [ -z "$PUBLISHED_INTEGRITY" ] || [ -z "$LOCAL_INTEGRITY" ]; then
  warn "Could not compare the published tarball to this build (npm reported '${PUBLISHED_INTEGRITY:-nothing}', local pack reported '${LOCAL_INTEGRITY:-nothing}') -- the version string above is the only npm evidence this run has."
elif [ "$PUBLISHED_INTEGRITY" = "$LOCAL_INTEGRITY" ]; then
  info "npm tarball: content matches this build"
elif [ "$NPM_PUBLISHED_THIS_RUN" = true ]; then
  warn "npm is serving a DIFFERENT tarball than this run packed for ${VERSION} (published ${PUBLISHED_INTEGRITY}, local ${LOCAL_INTEGRITY}). npm forbids re-publishing a version, so the recovery is a new version cut from the tree you intended to ship."
else
  warn "${VERSION} was already on npm and its tarball differs from the current tree (published ${PUBLISHED_INTEGRITY}, local ${LOCAL_INTEGRITY}) -- expected when commits landed after the tag that published it. The tag describes what shipped, not HEAD."
fi

# The MCP registry, read back rather than inferred from an exit code. Polled:
# mcp-publisher's write path returns before the read path lists the version,
# which is the same lag step 5 polls npm for, so a single miss here would warn
# on a healthy release.
REGISTRY_FINAL=false
for REGISTRY_TRY in 1 2 3; do
  if registry_has_version "$VERSION"; then
    REGISTRY_FINAL=true
    break
  fi
  if [ "$REGISTRY_TRY" -lt 3 ]; then sleep 5; fi
done
if [ "$REGISTRY_FINAL" = true ]; then
  info "MCP registry: io.github.YawLabs/mcp@${VERSION}"
elif [ "$MCP_ALREADY_LISTED" = true ] && [ "$MCP_GATEWAY_RETRIED" = true ]; then
  # The duplicate proves the version landed; a listing that does not show it
  # on a run where the registry already failed to answer clearly is a failed
  # read, not a deleted version (registry_has_version reads any failure as a
  # miss).
  warn "The MCP registry refused a retry of io.github.YawLabs/mcp@${VERSION} as a duplicate, so an attempt of this run that got no clear answer landed, but its lookup does not show it after 3 reads -- it was not answering reliably on this run. Check it later: https://registry.modelcontextprotocol.io/v0/servers/io.github.YawLabs%2Fmcp/versions/${VERSION} -- re-running this script would only meet the same duplicate."
elif [ "$MCP_ALREADY_LISTED" = true ]; then
  # Refused as a duplicate, yet not listed: the registry holds the version but
  # hides it -- the shape of one marked deleted (its duplicate check counts
  # every status; its version lookup and listing leave deleted ones out). A re-run would meet
  # the same refusal, so do not send the operator round that loop.
  warn "The MCP registry refused io.github.YawLabs/mcp@${VERSION} as a duplicate, so it holds that version, but its listing does not show it after 3 reads -- a version marked deleted is held and unlisted. Check it with \`mcp-publisher status\`; re-running this script will not change it."
else
  warn "The MCP registry does not list io.github.YawLabs/mcp@${VERSION} after 3 reads. Re-run ./release.sh ${VERSION} -- steps 1-2 repeat their gates and build, steps 3-4 skip what is published, and step 5 will re-publish if the version really is absent."
fi

PKG_FINAL=$(current_pkg_version)
if [ "$PKG_FINAL" = "$VERSION" ]; then
  info "package.json: ${PKG_FINAL}"
else
  warn "package.json shows ${PKG_FINAL} (expected $VERSION)"
fi

if git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null 2>&1; then
  info "git tag: v${VERSION}"
else
  warn "git tag v${VERSION} not found"
fi

echo ""
# The banner reports what was VERIFIED, not what was attempted. Asserting
# "released to npm + MCP registry" three lines under a warning saying the
# registry does not list it is how a half-finished release gets closed out.
# The same goes for npm: NPM_FINAL_MANIFEST is empty when the final read of
# npm's per-version document failed, so "npm" is named only when it is not.
if [ -n "$NPM_FINAL_MANIFEST" ] && [ "$REGISTRY_FINAL" = true ]; then
  echo -e "${GREEN}  v${VERSION} released to npm + MCP registry.${NC}"
elif [ -n "$NPM_FINAL_MANIFEST" ]; then
  echo -e "${YELLOW}  v${VERSION} released to npm; the MCP registry did not confirm the listing (see above).${NC}"
elif [ "$REGISTRY_FINAL" = true ]; then
  echo -e "${YELLOW}  v${VERSION} is listed on the MCP registry; npm did not confirm @yawlabs/mcp@${VERSION} on the final read (see above).${NC}"
else
  echo -e "${YELLOW}  v${VERSION}: neither npm nor the MCP registry confirmed the release on the final read (see above).${NC}"
fi
echo ""
echo -e "  npm:        https://www.npmjs.com/package/@yawlabs/mcp"
echo -e "  registry:   https://registry.modelcontextprotocol.io"
echo ""
echo -e "  Install:    ${CYAN}npm install -g @yawlabs/mcp${NC}"
echo -e "  Or run:     ${CYAN}npx -y @yawlabs/mcp${NC}"
echo ""
