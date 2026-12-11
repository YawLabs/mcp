// release.sh -- the pre-flight guards.
//
// Until now this file had ZERO coverage: across the whole suite the only
// occurrence of the string "release.sh" was a comment. Every guard in it
// protects an IRREVERSIBLE step (npm forbids re-publishing a version, and the
// step-3 push lands on protected main), so a guard that silently inverts is
// expensive in exactly the way tests are cheap.
//
// Three harness shapes, all hermetic -- no network, no remote but a local bare
// repo, and never the real npm:
//
//   FIXTURE RUN -- copy release.sh into a temp dir beside a synthetic
//   package.json / server.json / node_modules/.bin and run it for real. This
//   exercises the guards through the actual script, wiring included. It works
//   because the first network call is `git fetch`, and everything before it is
//   local; a fixture with no .git dies at `git rev-parse --abbrev-ref HEAD`
//   shortly after, which is well past the two guards this shape covers.
//   release.sh cds to its OWN directory on startup, so the copy is mandatory:
//   running the repo's release.sh with cwd set elsewhere would make it operate
//   on the real repo.
//
//   EXTRACTED BLOCK -- lift one guard's text out of release.sh, source it under
//   stub shell functions, and drive it directly. Used for the guards that sit
//   after the first network call. This tests the block's logic rather than its
//   wiring, so every extraction ASSERTS its anchors are present: if the script
//   is reshaped, these fail loudly instead of quietly testing nothing.
//
//   STUBBED FULL RUN -- one describe (the oam floor gate) copies release.sh
//   into a temp git repo whose origin is a local bare repo, and runs ALL of it
//   with -y. npm, curl, gh and sleep are stub scripts first on PATH, and the
//   harness refuses to start release.sh unless `command -v` resolves each of
//   the four to its stub. npm is also pointed at an empty user config and at a
//   registry URL on 127.0.0.1 port 9 (nothing answered there when measured),
//   so even a stub that failed to shadow it would have no token and no
//   registry. mcp-publisher reaches the run the way the real one does: the
//   curl stub serves a tarball holding a stub publisher and a checksums file
//   for it, so step 5's download, sha256 check, extraction, login and publish
//   all run for real against stubs, with HOME pointed at a temp dir so the
//   login never reads or writes the operator's registry token. It is the only
//   shape here that reaches the gates, the push and both publishes, and all
//   of them land on stubs and the bare repo.
//
// Step 4's publish-segfault probe is covered by forcing IS_MINGW_ARM64=true in
// its extracted block, and so is run_npm_check's direct re-run path. Still not
// covered: the other IS_MINGW_ARM64 139/134 tolerance paths -- run_npm_check's
// done_re one, the build and the bump. The fixture and full-run shapes reach
// them only when uname reports ARM64, though an extracted-block case could
// force the variable the same way.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";

// Every case here spawnSyncs a real bash running a real script, so the file
// takes minutes of wall clock and a single case takes seconds. None ASSERTS a
// duration -- they assert on the script's stdout and the files its stubs
// leave -- so the only clock that matters is the harness's patience, and the
// global 30 s testTimeout was it.
//
// That was enough until the suite grew: the default run packs the parallel
// files onto every core at once, and under that contention a single case was
// observed taking 30.3 s and failing the whole run. Twice, non-deterministically,
// on a green tree. The same file, then 55 cases, passed standalone in 142 s.
//
// So this is NOT a TIMING_SENSITIVE file (vitest.config.ts) -- that project is
// for assertions whose SUBJECT is a budget, where isolating the file is what
// makes the number meaningful, and moving a multi-minute file into that
// sequential group would put all of it on the critical path. Here the deadline
// is incidental, so the fix is to stop measuring patience in units set for
// in-process unit tests. testTimeout applies to each case, not to the file, so
// the figure it is set against is the slowest single case. That is the
// stubbed full run's "finishes on the re-run a failed step 5 prescribes":
// two complete release.sh runs, each through step 5's download, sha256 check,
// extraction, login and publish. Measured 2026-09-29 with the CPU held at
// 95-100%: 285 s for that case, 170-177 s for the single full runs, 162 s for
// the SKIP_OAM_FLOOR_VERIFY pair. The 5 minutes this used to be left that
// case 5% headroom, so it is 10 minutes: twice the worst measured case, which
// only a run that is genuinely wedged -- the failure this still catches --
// can reach.
//
// release.sh runs this suite as a release gate, so a flake here blocks a
// release for a reason that has nothing to do with the release.
vi.setConfig({ testTimeout: 600_000, hookTimeout: 600_000 });

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const releaseShPath = join(repoRoot, "release.sh");
const releaseSh = readFileSync(releaseShPath, "utf8");
// release.sh's lockfile-drift guard runs this from its own directory, so every
// copy of release.sh needs it beside it -- with is-main-module.mjs, the one
// sibling it imports.
const DEPS_CHECK_FILES = ["check-installed-deps.mjs", "is-main-module.mjs"];
function copyDepsCheck(dir: string): void {
  mkdirSync(join(dir, "scripts"), { recursive: true });
  for (const name of DEPS_CHECK_FILES) copyFileSync(join(repoRoot, "scripts", name), join(dir, "scripts", name));
}

// The cases that let a real timeout(1) stop a publisher need the coreutils one,
// found the way release.sh finds it. release.sh itself runs unbounded without
// one, so a host without it (stock macOS, Alpine) skips those cases rather
// than failing the release's own test gate.
const hasCoreutilsTimeout = /coreutils/.test(
  spawnSync(
    "bash",
    ["-c", "for t in timeout gtimeout; do command -v $t >/dev/null 2>&1 && $t --version 2>/dev/null; done; true"],
    { encoding: "utf8" },
  ).stdout ?? "",
);

const tmpRoots: string[] = [];
afterAll(() => {
  for (const d of tmpRoots) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // A leaked temp dir is not worth failing a suite over.
    }
  }
});

function newTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpRoots.push(d);
  return d;
}

/**
 * The environment every child here starts from: this process's, minus the
 * caller's GIT_* variables. git exports GIT_DIR and GIT_INDEX_FILE to every
 * hook, so a suite run from a pre-commit hook would otherwise send the
 * fixtures' `git init` / `add` / `commit` -- and release.sh's own git calls --
 * into the operator's repository and index, with every case green. Read at
 * call time, not once at load, so a case can prove it by setting them.
 *
 * NPM_PROPAGATION_TIMEOUT goes too. release.sh runs this suite in step 1, and
 * its step-5 timeout tells the operator to re-run with that variable set; the
 * "defaults to 600 s" case would then read the operator's value and fail the
 * gate of the very re-run it prescribed. Cases that set it pass it explicitly
 * through runBash's env, which still overrides.
 *
 * GITHUB_TOKEN and MCP_REGISTRY_TOKEN go for the same reason, and they bite
 * harder. release.sh's step-5 registry credential is resolved from exactly
 * these two variables (mcp_registry_gh_token), so a release host -- where the
 * release itself needs one of them exported -- is the NORMAL place to have one
 * set, and that run is the one that gates the release. Two ways it goes wrong:
 * the "resolves to nothing when gh errors or is absent" case passes `{}` and
 * expects an empty environment, which an inherited token makes impossible, so
 * the case fails and step 1 aborts the release; and the "prefers ... then gh"
 * case would read the operator's real credential where it means to assert the
 * gh stub's output. Measured 2026-12-11: with MCP_REGISTRY_TOKEN exported,
 * both cases in that describe failed with the operator's own ghp_ token as the
 * received value. Cases that want a token still set one explicitly through
 * runBash's env, which overrides.
 */
function baseEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !k.toUpperCase().startsWith("GIT_") &&
        k !== "GITHUB_TOKEN" &&
        k !== "MCP_REGISTRY_TOKEN" &&
        k !== "NPM_PROPAGATION_TIMEOUT" &&
        k !== "MCP_PUBLISH_TIMEOUT_S" &&
        k !== "MCP_PUBLISH_KILL_AFTER_S",
    ),
  );
}

/**
 * Lift a contiguous block out of release.sh, from the line equal to `start`
 * through the first subsequent line equal to `end` (both inclusive).
 *
 * Throws when either anchor is missing. That is the point: these tests assert
 * behavior of code they cannot see being wired in, so a reshaped script must
 * break them loudly rather than leave them asserting against an empty string.
 */
function extractBlock(start: string, end: string): string {
  const lines = releaseSh.split("\n");
  const from = lines.indexOf(start);
  if (from === -1) {
    throw new Error(`release.sh anchor not found: ${JSON.stringify(start)}`);
  }
  // A start anchor that occurs twice would silently pick the first, and a
  // reshaped script could then hand a test the WRONG block with every
  // assertion still green. The tag-at-HEAD guard's `if git tag -l ...` line
  // did exactly that (it recurs in the final verification), which is why that
  // guard now carries marker comments like the step-4 and step-5 blocks.
  if (lines.indexOf(start, from + 1) !== -1) {
    throw new Error(`release.sh anchor is not unique: ${JSON.stringify(start)}`);
  }
  const to = lines.indexOf(end, from + 1);
  if (to === -1) {
    throw new Error(`release.sh end anchor ${JSON.stringify(end)} not found after ${JSON.stringify(start)}`);
  }
  return `${lines.slice(from, to + 1).join("\n")}\n`;
}

/** The single-line `if grep -qE '...' <<<"$out"` inside run_npm_check. */
function extractToolchainPattern(): string {
  const line = releaseSh.split("\n").find((l) => l.includes("grep -qE") && l.includes("Cannot find (module|package)"));
  if (!line) {
    throw new Error("release.sh: toolchain-missing grep pattern not found");
  }
  const m = line.match(/grep -qE '([^']+)'/);
  if (!m) {
    throw new Error(`release.sh: could not parse the pattern out of: ${line}`);
  }
  return m[1];
}

type RunResult = { status: number | null; out: string };

/** Run a bash script body in `cwd`, merging stdout and stderr. */
function runBash(body: string, cwd: string, env: Record<string, string> = {}): RunResult {
  const file = join(cwd, `harness-${Math.abs(hash(body))}.sh`);
  writeFileSync(file, body);
  const r = spawnSync("bash", [file], {
    cwd,
    encoding: "utf8",
    env: { ...baseEnv(), NO_COLOR: "1", ...env },
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

// Stable name for the harness file; Math.random is avoided so a rerun reuses
// the same path rather than littering the temp dir.
function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return h;
}

/** Stub implementations of release.sh's own output helpers, for extracted blocks. */
const STUB_HELPERS = [
  'info() { echo "INFO $1"; }',
  'warn() { echo "WARN $1"; }',
  'fail() { echo "FAIL $1"; exit 1; }',
].join("\n");

/**
 * release.sh's own shell options (its `set` line). An extracted block that runs
 * without them proves less than it looks: a command that would abort the real
 * script under `set -e` / `pipefail`, or an unset variable under `set -u`,
 * just falls through to the next line and the case stays green. Lead a
 * top-level-block harness with this, and define every variable the block reads.
 */
const STRICT_MODE = "set -Eeuo pipefail";

/**
 * Git for Windows' gawk reads files in text mode and drops the CR of a CRLF
 * line before a rule sees it (measured: `printf 'ab\r\n'` reads as length 2),
 * so a CRLF test passes there whether or not the script strips the CR. Every
 * other awk keeps it. BINMODE=3 makes gawk on Windows keep it too, as the awk
 * on a Linux or macOS release host does; elsewhere it is just an unused
 * variable. Prepend this to a harness that tests CRLF handling.
 */
const CR_KEEPING_AWK = 'awk() { command awk -v BINMODE=3 "$@"; }';

// ---------------------------------------------------------------------------
// FIXTURE RUN
// ---------------------------------------------------------------------------

type Fixture = {
  bins?: string[];
  lockfile?: boolean;
  description?: string;
  name?: string;
  serverJson?: string | null;
  version?: string;
  /** Make the fixture inside this directory instead of the temp root. */
  inside?: string;
};

const ALL_BINS = ["biome", "tsc", "vitest", "tsup"];

function makeFixture(opts: Fixture = {}): string {
  const dir = opts.inside ? mkdtempSync(join(opts.inside, "release-sh-")) : newTmp("release-sh-");
  copyFileSync(releaseShPath, join(dir, "release.sh"));
  copyDepsCheck(dir);

  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  for (const b of opts.bins ?? ALL_BINS) {
    writeFileSync(join(dir, "node_modules", ".bin", b), "");
  }
  if (opts.lockfile !== false) {
    writeFileSync(join(dir, "package-lock.json"), "{}\n");
  }

  const version = opts.version ?? "0.0.1";
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "@yawlabs/mcp",
        version,
        mcpName: "io.github.YawLabs/mcp",
        description: "fixture",
      },
      null,
      2,
    ),
  );

  if (opts.serverJson === null) {
    // caller wants server.json absent
  } else if (typeof opts.serverJson === "string") {
    writeFileSync(join(dir, "server.json"), opts.serverJson);
  } else {
    writeFileSync(
      join(dir, "server.json"),
      JSON.stringify(
        {
          name: opts.name ?? "io.github.YawLabs/mcp",
          description: opts.description ?? "a valid short description",
          version,
        },
        null,
        2,
      ),
    );
  }
  return dir;
}

/**
 * Run the copied release.sh for a target version. Never pass -y or
 * SKIP_CONFIRM: a fixture has no .git, so the run dies at the branch probe
 * shortly after the guards under test -- which is the brake keeping this from
 * ever reaching a gate, a push or a publish.
 *
 * "No .git" has to hold for every directory above the fixture too: with a
 * temp dir inside a checkout (TMPDIR pointed into a repo), git would find that
 * repo, and the run would read its branch and status instead of dying.
 * GIT_CEILING_DIRECTORIES stops git's upward search at the fixture; baseEnv
 * has already dropped the caller's GIT_* variables, so this is the only one.
 */
function runRelease(dir: string, version = "9.9.9", env: Record<string, string> = {}): RunResult {
  const r = spawnSync("bash", ["./release.sh", version], {
    cwd: dir,
    encoding: "utf8",
    env: { ...baseEnv(), NO_COLOR: "1", GIT_CEILING_DIRECTORIES: dirname(dir), ...env },
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

describe("release.sh fixture run brake", () => {
  it("dies with no git repository even when the temp dir sits inside a checkout on main", () => {
    // Without the ceiling, git finds the enclosing repo: the run reads ITS
    // branch and status, and the brake every fixture case relies on is gone.
    const outer = newTmp("release-sh-outer-");
    git(outer, ["init", "-q", "-b", "main"]);
    git(outer, ["commit", "-q", "--allow-empty", "-m", "base"]);
    const r = runRelease(makeFixture({ inside: outer }));
    expect(r.out).toContain("not a git repository");
    expect(r.status).not.toBe(0);
  });
});

describe("release.sh dependency guard (fixture run)", () => {
  it("names every missing bin when node_modules/.bin is empty", () => {
    const r = runRelease(makeFixture({ bins: [] }));
    expect(r.out).toContain("Dependencies are not installed");
    for (const b of ALL_BINS) {
      expect(r.out).toContain(b);
    }
    expect(r.status).not.toBe(0);
  });

  it("names only the missing bin on a partially installed tree", () => {
    const r = runRelease(makeFixture({ bins: ["tsc", "vitest", "tsup"] }));
    expect(r.out).toContain("missing node_modules/.bin/{biome}");
    // The ${MISSING_BINS# } trim: no leading space inside the braces.
    expect(r.out).not.toContain("{ biome}");
  });

  it("skips biome entirely under SKIP_LINT=1", () => {
    const r = runRelease(makeFixture({ bins: ["tsc", "vitest", "tsup"] }), "9.9.9", {
      SKIP_LINT: "1",
    });
    expect(r.out).not.toContain("Dependencies are not installed");
    // Proceeded far enough to reach the next local guard.
    expect(r.out).toContain("server.json passes the MCP-registry field limits");
  });

  it("prescribes npm ci with a lockfile and npm install without one", () => {
    const withLock = runRelease(makeFixture({ bins: [], lockfile: true }));
    expect(withLock.out).toContain("Run `npm ci`");

    const noLock = runRelease(makeFixture({ bins: [], lockfile: false }));
    expect(noLock.out).toContain("Run `npm install`");
  });
});

describe("release.sh lockfile drift guard (fixture run)", () => {
  function withLockedPackage(installed: string | null): string {
    const dir = makeFixture();
    const lock = { packages: { "": {}, "node_modules/dep": { version: "2.4.0" } } };
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock));
    if (installed !== null) {
      mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
      writeFileSync(join(dir, "node_modules", "dep", "package.json"), JSON.stringify({ version: installed }));
    }
    return dir;
  }

  it("stops a stale tree before the suite and names the drifted package", () => {
    const r = runRelease(withLockedPackage("2.3.1"));
    expect(r.out).toContain("node_modules/dep: locked 2.4.0, installed 2.3.1");
    expect(r.out).toContain("node_modules does not match package-lock.json");
    expect(r.out).toContain("Run `npm ci`");
    expect(r.out).not.toContain("server.json passes the MCP-registry field limits");
    expect(r.status).not.toBe(0);
  });

  it("passes a tree that matches the lockfile", () => {
    const r = runRelease(withLockedPackage("2.4.0"));
    expect(r.out).toContain("node_modules matches package-lock.json");
    expect(r.out).toContain("server.json passes the MCP-registry field limits");
  });

  it("fails rather than skips when the checker is missing", () => {
    const dir = withLockedPackage("2.4.0");
    rmSync(join(dir, "scripts"), { recursive: true });
    const r = runRelease(dir);
    expect(r.out).toContain("The lockfile drift check could not run");
    expect(r.out).not.toContain("Run `npm ci`");
    expect(r.out).not.toContain("server.json passes the MCP-registry field limits");
    expect(r.status).not.toBe(0);
  });

  it("names the module the checker imports when only that is missing, instead of reading node's exit 1 as drift", () => {
    const dir = withLockedPackage("2.4.0");
    rmSync(join(dir, "scripts", "is-main-module.mjs"));
    const r = runRelease(dir);
    expect(r.out).toContain("The lockfile drift check could not run (scripts/is-main-module.mjs is missing).");
    expect(r.out).not.toContain("Run `npm ci`");
    expect(r.status).not.toBe(0);
  });

  it("does not prescribe npm ci for an unreadable lockfile", () => {
    const dir = withLockedPackage("2.4.0");
    writeFileSync(join(dir, "package-lock.json"), "{ not json");
    const r = runRelease(dir);
    expect(r.out).toContain("cannot read package-lock.json");
    expect(r.out).toContain("drift check could not run (scripts/check-installed-deps.mjs exit 2");
    expect(r.out).not.toContain("Run `npm ci`");
    expect(r.status).not.toBe(0);
  });
});

describe("release.sh registry field guard (fixture run)", () => {
  it("rejects an over-cap description with the trim arithmetic", () => {
    const r = runRelease(makeFixture({ description: "L".repeat(121) }));
    expect(r.out).toContain("violates the MCP registry schema");
    expect(r.out).toContain("description is 121 characters");
    expect(r.out).toContain("trim 21");
    expect(r.status).not.toBe(0);
  });

  it("accepts a description of exactly 100 characters", () => {
    const r = runRelease(makeFixture({ description: "x".repeat(100) }));
    expect(r.out).toContain("server.json passes the MCP-registry field limits");
  });

  it("counts CODE POINTS, so 100 astral characters pass", () => {
    // String.length would report 200 here and reject a description the
    // registry accepts. This is the whole reason the guard spreads the string.
    const r = runRelease(makeFixture({ description: "\u{1F600}".repeat(100) }));
    expect(r.out).toContain("server.json passes the MCP-registry field limits");
  });

  it("rejects 101 astral characters", () => {
    const r = runRelease(makeFixture({ description: "\u{1F600}".repeat(101) }));
    expect(r.out).toContain("description is 101 characters");
  });

  it("rejects a name that does not match the registry pattern", () => {
    const r = runRelease(makeFixture({ name: "iogithubYawLabsmcp" }));
    expect(r.out).toContain("does not match the registry pattern");
    expect(r.status).not.toBe(0);
  });

  it("rejects a name shorter than three characters", () => {
    const r = runRelease(makeFixture({ name: "ab" }));
    expect(r.out).toContain("name must be 3-200 characters");
  });

  it("reports an unreadable server.json distinctly from a schema violation", () => {
    const malformed = runRelease(makeFixture({ serverJson: '{"name": "io.github.x/y",' }));
    expect(malformed.out).toContain("Could not read server.json");
    expect(malformed.status).not.toBe(0);

    const absent = runRelease(makeFixture({ serverJson: null }));
    expect(absent.out).toContain("Could not read server.json");
  });
});

// ---------------------------------------------------------------------------
// EXTRACTED BLOCKS
// ---------------------------------------------------------------------------

describe("release.sh toolchain-missing pattern", () => {
  const pattern = extractToolchainPattern();
  const dir = newTmp("release-re-");

  function matches(sample: string): boolean {
    const r = spawnSync("bash", ["-c", 'printf "%s" "$1" | grep -qE "$2"', "_", sample, pattern], {
      cwd: dir,
      encoding: "utf8",
    });
    return r.status === 0;
  }

  it.each([
    ["dash", "sh: 1: biome: not found"],
    ["busybox ash", "sh: biome: not found"],
    ["bash", "bash: biome: command not found"],
    ["absolute sh", "/bin/sh: 1: vitest: not found"],
    ["windows cmd", "'biome' is not recognized as an internal or external command,"],
    ["CJS scoped", "Error: Cannot find module '@biomejs/cli-win32-arm64/biome.exe'"],
    ["CJS unquoted", "Cannot find module @rollup/rollup-win32-arm64-msvc"],
    ["ESM package", "Error: Cannot find package '@rollup/rollup-linux-x64-gnu' imported from x"],
    ["esbuild platform", "You have an incorrect version of esbuild installed win32-x64 for another platform"],
  ])("matches the %s missing-executable shape", (_label, sample) => {
    expect(matches(sample)).toBe(true);
  });

  it.each([
    ["clean lint", "Checked 162 files in 255ms. No fixes applied."],
    ["vitest pass", "Test Files  88 passed (88)"],
    ["real lint findings", "Found 3 errors in 2 files."],
    ["src comment", '// the exit-1 "namespace not found" case below.'],
    ["src comment 2", "plus 18 `command not found: add:...` errors on"],
    ["jsonrpc", 'JSON-RPC -32601: "Method not found", "Unknown tool"'],
  ])("does not match %s", (_label, sample) => {
    expect(matches(sample)).toBe(false);
  });
});

describe("release.sh mcp_registry_gh_token", () => {
  const fn = extractBlock("mcp_registry_gh_token() {", "}");
  const dir = newTmp("release-tok-");

  function resolve(env: Record<string, string>, ghMode: "ok" | "empty" | "absent"): string {
    const gh =
      ghMode === "absent"
        ? "command() { return 1; }"
        : ghMode === "ok"
          ? 'gh() { echo "gh-token"; }'
          : "gh() { return 1; }";
    const body = [gh, fn, "mcp_registry_gh_token"].join("\n");
    return runBash(body, dir, env).out;
  }

  it("prefers GITHUB_TOKEN, then MCP_REGISTRY_TOKEN, then gh, emitting only the token", () => {
    // Step 5 captures this in a command substitution and uses it AS the
    // credential, so any stray info()/warn() inside the helper would be
    // concatenated into the token. Exact toBe proves nothing else is printed.
    expect(resolve({ GITHUB_TOKEN: "G", MCP_REGISTRY_TOKEN: "M" }, "ok")).toBe("G");
    expect(resolve({ MCP_REGISTRY_TOKEN: "M" }, "ok")).toBe("M");
    expect(resolve({}, "ok")).toBe("gh-token");
  });

  it("resolves to nothing when gh errors or is absent", () => {
    expect(resolve({}, "empty")).toBe("");
    expect(resolve({}, "absent")).toBe("");
  });
});

describe("release.sh registry token-kind pre-flight", () => {
  // Anchored on the guard's heading and the NEXT guard's heading, so the
  // harness lifts the same region before and after the token-kind check
  // existed, and each case fails on its assertions rather than on an anchor.
  const block = extractBlock(
    "# --- Guard: the same shape for the OTHER credential, the one step 5 needs.",
    "# --- Guard: on a FRESH bump, a tag v${VERSION} that already exists is a",
  );
  const dir = newTmp("release-pat-");

  function run(token: string, listed = false): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      'VERSION="0.81.0"',
      'mcp_registry_gh_token() { printf %s "$FAKE_TOKEN"; }',
      `registry_has_version() { echo "PROBED $1"; return ${listed ? 0 : 1}; }`,
      // Through the SAME capture the guard uses, so a bash that dropped a CR
      // inside $( ... ) would show here instead of passing a CR case vacuously.
      `case "$(mcp_registry_gh_token)" in *$'\\r') echo "CAPTURED_CR" ;; esac`,
      block,
      'echo "CONTINUED leaked=${REGISTRY_PREFLIGHT_TOKEN:-none}"',
    ].join("\n");
    return runBash(body, dir, { FAKE_TOKEN: token });
  }

  it("fails a gho_ OAuth token before step 1, naming both env vars, without echoing the token", () => {
    // What `gh auth token` returns after a browser `gh auth login`; the
    // registry has answered it with a 401 since 2026-12-06.
    const r = run("gho_SeCrEtBody0123456789");
    expect(r.status).toBe(1);
    expect(r.out).toContain("FAIL The GitHub token for the step-5 MCP-registry login is a gho_ token");
    expect(r.out).toContain("GITHUB_TOKEN");
    expect(r.out).toContain("MCP_REGISTRY_TOKEN");
    expect(r.out).toContain("accepts only personal access tokens that start with ghp_ or github_pat_");
    expect(r.out).toContain("refuses the gho_ OAuth token");
    expect(r.out).toContain("a classic PAT (ghp_) with read:org from a YawLabs org Owner");
    expect(r.out).toContain("Nothing was changed.");
    expect(r.out).not.toContain("SeCrEtBody");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("fails when no token resolves at all", () => {
    const r = run("");
    expect(r.status).toBe(1);
    expect(r.out).toContain("FAIL The GitHub token for the step-5 MCP-registry login is missing");
    // The usual cause on a workstation: the export lives in ~/.bash_profile and
    // the run came from a non-login shell.
    expect(r.out).toContain("~/.bash_profile, that file is read by login shells only");
    expect(r.out).toContain("Nothing was changed.");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("fails a fine-grained github_pat_ token: only a classic ghp_ PAT is accepted", () => {
    const r = run("github_pat_SeCrEtBody_0123456789");
    expect(r.status).toBe(1);
    expect(r.out).toContain("is a fine-grained PAT (github_pat_)");
    expect(r.out).not.toContain("SeCrEtBody");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("fails a token of unrecognized kind, or a ghp_ one with a stray space, printing none of it", () => {
    const odd = run("abc");
    expect(odd.status).toBe(1);
    expect(odd.out).toContain("(unrecognized kind)");
    expect(odd.out).not.toMatch(/\babc\b/);
    const nl = run("ghp_SeCrEtBody0123 ");
    expect(nl.status).toBe(1);
    expect(nl.out).toContain("holds characters outside [A-Za-z0-9_]");
    expect(nl.out).not.toContain("SeCrEtBody");
  });

  it('fails a bare "ghp_" that a ghp_* glob would pass', () => {
    const r = run("ghp_");
    expect(r.status).toBe(1);
    expect(r.out).toContain("is a bare ghp_ prefix with no token after it");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("fails a ghp_ token ending in the CR of a CRLF profile line", () => {
    // Command substitution strips a trailing LF but keeps a CR, so this is
    // exactly what mcp_registry_gh_token hands back from such an export.
    // Passed through env, never built inside a $( ... ): Git for Windows bash
    // can drop a CR written there. CAPTURED_CR proves the CR reached the guard.
    const token = "ghp_abc\r";
    expect(token.endsWith("\r")).toBe(true);
    const r = run(token);
    expect(r.out).toContain("CAPTURED_CR");
    expect(r.status).toBe(1);
    expect(r.out).toContain("the CR of a CRLF line");
    expect(r.out).not.toContain("ghp_abc");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("passes a classic ghp_ PAT without probing the registry", () => {
    const r = run("ghp_SeCrEtBody0123456789");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("CONTINUED leaked=none");
    expect(r.out).not.toContain("PROBED");
    expect(r.out).not.toContain("WARN");
    expect(r.out).not.toContain("SeCrEtBody");
  });

  it("warns and continues on a bad or missing token when the registry already lists this version", () => {
    // A legitimate resume: step 5's own probe skips the whole auth block.
    for (const token of ["gho_SeCrEtBody0123456789", ""]) {
      const r = run(token, true);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("PROBED 0.81.0");
      expect(r.out).toContain("already lists io.github.YawLabs/mcp 0.81.0");
      expect(r.out).toContain("CONTINUED leaked=none");
      expect(r.out).not.toContain("SeCrEtBody");
    }
  });
});

describe("release.sh npm auth guard", () => {
  const block = extractBlock("WHOAMI_RC=0", "fi");
  const dir = newTmp("release-who-");

  function run(opts: { stdout: string; stderr: string; rc: number; alreadyPublished: string }): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      'VERSION="0.81.0"',
      `ALREADY_PUBLISHED="${opts.alreadyPublished}"`,
      `npm() { printf '%s' "$FAKE_OUT"; printf '%s' "$FAKE_ERR" >&2; return ${opts.rc}; }`,
      block,
      'echo "CONTINUED"',
    ].join("\n");
    return runBash(body, dir, { FAKE_OUT: opts.stdout, FAKE_ERR: opts.stderr });
  }

  it("reports the identity without npm's stderr notices", () => {
    const r = run({
      stdout: "jeffyaw",
      stderr: "npm notice\nnpm notice New major version of npm available!\nnpm notice",
      rc: 0,
      alreadyPublished: "",
    });
    expect(r.out).toContain("INFO npm auth: jeffyaw");
    expect(r.out).not.toContain("npm notice");
    expect(r.out).toContain("CONTINUED");
  });

  it("hard-fails a definitive auth error when the version is not yet published", () => {
    const r = run({
      stdout: "",
      stderr: "npm error code ENEEDAUTH\nnpm error need auth",
      rc: 1,
      alreadyPublished: "",
    });
    expect(r.out).toContain("FAIL npm is not authenticated");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("warns and continues when the version is already published", () => {
    // The carve-out that keeps a lapsed token from blocking a resume whose
    // step 4 will skip the publish outright.
    const r = run({
      stdout: "",
      stderr: "npm error code E401\nnpm error Incorrect or missing password",
      rc: 1,
      alreadyPublished: "0.81.0",
    });
    expect(r.out).toContain("WARN npm is not authenticated");
    expect(r.out).toContain("already published");
    expect(r.out).toContain("CONTINUED");
  });

  it("fails open, echoing the diagnostic, on a non-auth failure", () => {
    const r = run({
      stdout: "",
      stderr: "npm error network request failed",
      rc: 1,
      alreadyPublished: "",
    });
    expect(r.out).toContain("WARN npm whoami inconclusive (exit 1)");
    expect(r.out).toContain("network request failed");
    expect(r.out).toContain("CONTINUED");
  });

  it("fails open on an exit-139 segfault that still printed a username", () => {
    const r = run({ stdout: "jeffyaw", stderr: "", rc: 139, alreadyPublished: "" });
    expect(r.out).toContain("inconclusive (exit 139)");
    expect(r.out).toContain("CONTINUED");
  });
});

describe("release.sh git fetch gate", () => {
  const block = extractBlock('REMOTE_MAIN_SHA=""', "fi");
  const dir = newTmp("release-fetch-");

  function run(opts: { fetchRc: number; lsRemote: string; tracking: string; allowStale?: boolean }): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      // git stub: fetch exits as directed, ls-remote and rev-parse answer from
      // the scenario. Anything else is not reached by this block.
      // A failing `git ls-remote` prints NOTHING -- not an empty first field.
      // Emitting a bare "\trefs/heads/main" would let awk '{print $1}' parse
      // the ref name as the sha, so the empty case must produce no output.
      `git() {
  case "$1 $2" in
    "fetch --tags") echo "fetch output line"; return ${opts.fetchRc} ;;
    "ls-remote origin")
      if [ -n "${opts.lsRemote}" ]; then
        printf '%s\\trefs/heads/main\\n' "${opts.lsRemote}"
      else
        return 128
      fi ;;
    "rev-parse origin/main")
      if [ -n "${opts.tracking}" ]; then printf '%s\\n' "${opts.tracking}"; else return 128; fi ;;
    *) return 0 ;;
  esac
}`,
      block,
      'echo "REMOTE_MAIN_SHA=[$REMOTE_MAIN_SHA]"',
      'echo "CONTINUED"',
    ].join("\n");
    return runBash(body, dir, opts.allowStale ? { ALLOW_STALE_REMOTE: "1" } : {});
  }

  it("continues when the fetch fails but origin/main is confirmed current", () => {
    // The divergent-local-tag case: `--tags` makes the whole fetch exit
    // non-zero on a rejected tag while origin/main updates cleanly.
    const r = run({ fetchRc: 1, lsRemote: "abc123def", tracking: "abc123def" });
    expect(r.out).toContain("origin/main is confirmed current");
    expect(r.out).toContain("fetch output line");
    expect(r.out).toContain("CONTINUED");
  });

  it("hard-fails when origin/main cannot be confirmed", () => {
    const r = run({ fetchRc: 128, lsRemote: "", tracking: "abc123def" });
    expect(r.out).toContain("FAIL git fetch origin failed");
    expect(r.out).toContain("fetch output line");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("names the true remote sha under ALLOW_STALE_REMOTE when ls-remote answered", () => {
    const r = run({
      fetchRc: 1,
      lsRemote: "newsha999",
      tracking: "oldsha111",
      allowStale: true,
    });
    expect(r.out).toContain("ls-remote DID answer");
    expect(r.out).toContain("newsha999");
    expect(r.out).toContain("CONTINUED");
  });

  it("admits it is guessing under ALLOW_STALE_REMOTE when ls-remote could not answer", () => {
    const r = run({ fetchRc: 128, lsRemote: "", tracking: "oldsha111", allowStale: true });
    expect(r.out).toContain("could not answer either");
    expect(r.out).toContain("possibly STALE");
    expect(r.out).toContain("CONTINUED");
  });

  it("leaves REMOTE_MAIN_SHA empty on a clean fetch so the fresh tracking ref is used", () => {
    const r = run({ fetchRc: 0, lsRemote: "unused", tracking: "abc123def" });
    expect(r.out).toContain("REMOTE_MAIN_SHA=[]");
  });
});

describe("release.sh version-ordering guard", () => {
  const block = extractBlock('if [ -z "$LATEST_NPM" ]; then', "fi");
  const dir = newTmp("release-ver-");

  function run(env: Record<string, string>): RunResult {
    const body = [STRICT_MODE, STUB_HELPERS, block, 'echo "CONTINUED"'].join("\n");
    return runBash(body, dir, env);
  }

  it("hard-fails a fresh bump when the registry is unreadable", () => {
    const r = run({ LATEST_NPM: "", RESUMING: "false" });
    expect(r.out).toContain("FAIL npm's packument returned no 'latest'");
    expect(r.out).toContain("cannot verify version ordering");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("warns and continues on a resume", () => {
    const r = run({ LATEST_NPM: "", RESUMING: "true" });
    expect(r.out).toContain("WARN npm's packument returned no 'latest'");
    expect(r.out).toContain("CONTINUED");
  });

  it("warns and continues under ALLOW_UNVERIFIED_VERSION=1", () => {
    const r = run({ LATEST_NPM: "", RESUMING: "false", ALLOW_UNVERIFIED_VERSION: "1" });
    expect(r.out).toContain("WARN npm's packument returned no 'latest'");
    expect(r.out).toContain("CONTINUED");
  });

  it("says nothing when the registry reads normally", () => {
    const r = run({ LATEST_NPM: "0.80.0", RESUMING: "false" });
    expect(r.out.trim()).toBe("CONTINUED");
  });

  // npm_latest_version exits 3, printing what npm returned, when `latest` is
  // there but is not a version. The registry answered, so "unreadable, retry"
  // is the wrong message: say what it is.
  const capture = extractBlock("LATEST_NPM_RC=0", "fi");

  function runFrom(fnBody: string, env: Record<string, string> = {}): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      `npm_latest_version() { ${fnBody}; }`,
      capture,
      block,
      'echo "CONTINUED"',
    ].join("\n");
    return runBash(body, dir, { RESUMING: "false", ALLOW_UNVERIFIED_VERSION: "", ...env });
  }

  it("names a 'latest' that is not a version instead of calling the registry unreadable", () => {
    const r = runFrom(`printf '%s' '"banana"'; return 3`);
    expect(r.out).toContain(`FAIL npm's 'latest' dist-tag for @yawlabs/mcp is "banana", which is not a semver version`);
    expect(r.out).toContain("a retry will not change this");
    expect(r.out).toContain("ALLOW_UNVERIFIED_VERSION=1");
    expect(r.out).not.toContain("unreadable");
    expect(r.out).not.toContain("registry read failure");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("warns on that shape and continues on a resume or under ALLOW_UNVERIFIED_VERSION=1", () => {
    const envs: Record<string, string>[] = [{ RESUMING: "true" }, { ALLOW_UNVERIFIED_VERSION: "1" }];
    for (const env of envs) {
      const r = runFrom(`printf '%s' 'null'; return 3`, env);
      expect(r.out).toContain("WARN npm's 'latest' dist-tag for @yawlabs/mcp is null, which is not a semver version");
      expect(r.out).not.toContain("unreadable");
      expect(r.out).toContain("CONTINUED");
    }
  });

  it("still calls an empty answer a read failure, and lets a readable latest through untouched", () => {
    const failed = runFrom("return 1");
    expect(failed.out).toContain("FAIL npm's packument returned no 'latest'");
    expect(failed.out).not.toContain("CONTINUED");
    const ok = runFrom(`printf '%s' '1.1.0-rc.1'`);
    expect(ok.out.trim()).toBe("CONTINUED");
  });

  // The published-version probe and the ordering guard it gates, together:
  // the probe is a one-line `if`, so the first bare `fi` ends the guard.
  const ordering = extractBlock('ALREADY_PUBLISHED=""', "fi");

  function runOrdering(latest: string, hasVersion: boolean): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      'VERSION="1.2.0"',
      `LATEST_NPM="${latest}"`,
      `npm_has_version() { ${hasVersion ? "true" : "false"}; }`,
      ordering,
      'echo "ALREADY_PUBLISHED=$ALREADY_PUBLISHED"',
    ].join("\n");
    return runBash(body, dir);
  }

  it("counts a latest equal to the version as published, so a resume survives one missed per-version read", () => {
    // Step 4 published, step 5 died: npm's latest IS this version. A miss on
    // the per-version read used to leave the guard comparing the version with
    // itself and failing the recovery re-run as a fat-finger.
    const r = runOrdering("1.2.0", false);
    expect(r.out).not.toContain("FAIL");
    expect(r.out).toContain("ALREADY_PUBLISHED=1.2.0");
  });

  it("still stops an unpublished version at or below latest, and passes one above it", () => {
    for (const latest of ["1.2.1", "1.3.0"]) {
      const r = runOrdering(latest, false);
      expect(r.out, latest).toContain(`FAIL Version 1.2.0 is not greater than the published latest ${latest}`);
      expect(r.out, latest).not.toContain("ALREADY_PUBLISHED=");
    }
    const above = runOrdering("1.1.9", false);
    expect(above.out).toContain("INFO Version 1.2.0 > published latest 1.1.9");
    expect(above.out).toContain("ALREADY_PUBLISHED=\n");
    // A version npm holds below a newer latest is a resume, not a fat-finger.
    expect(runOrdering("1.3.0", true).out).toContain("ALREADY_PUBLISHED=1.2.0");
  });
});

describe("release.sh npm_latest_version", () => {
  const fn = extractBlock("npm_latest_version() {", "}");
  const dir = newTmp("release-latest-");

  /** Run npm_latest_version with curl stubbed to return `body`, or to fail
   *  like `curl -f` when body is null. */
  function run(body: string | null): { rc: string; out: string } {
    const curlStub = body === null ? "curl() { return 22; }" : `curl() { printf '%s' "$FAKE_BODY"; }`;
    const script = [curlStub, fn, 'v=$(npm_latest_version); rc=$?; printf "RC=%s V=[%s]" "$rc" "$v"'].join("\n");
    const out = runBash(script, dir, { FAKE_BODY: body ?? "" }).out;
    const m = /RC=(\d+) V=\[([\s\S]*)\]/.exec(out);
    return { rc: m?.[1] ?? "?", out: m?.[2] ?? out };
  }

  const packument = (latest: unknown) => JSON.stringify({ name: "@yawlabs/mcp", "dist-tags": { latest } });

  it("prints a release and a prerelease alike: both are versions to order against", () => {
    expect(run(packument("1.0.18"))).toEqual({ rc: "0", out: "1.0.18" });
    expect(run(packument("1.1.0-rc.1"))).toEqual({ rc: "0", out: "1.1.0-rc.1" });
    expect(run(packument("1.1.0-beta.2+build.5"))).toEqual({ rc: "0", out: "1.1.0-beta.2+build.5" });
  });

  it("returns 1 with nothing printed when the read fails or carries no latest", () => {
    for (const body of [null, "", "<html>502 Bad Gateway</html>", JSON.stringify({ "dist-tags": {} })]) {
      expect(run(body)).toEqual({ rc: "1", out: "" });
    }
  });

  it("returns 3 and prints what npm returned when latest is there but is not a version", () => {
    expect(run(packument("banana"))).toEqual({ rc: "3", out: '"banana"' });
    expect(run(packument(null))).toEqual({ rc: "3", out: "null" });
    expect(run(packument("1.0"))).toEqual({ rc: "3", out: '"1.0"' });
  });

  it("never hands echo -e a backslash or a control byte to interpret", () => {
    // JSON spells the ESC as the six chars \u001b and the backslash as \\;
    // every backslash then becomes `?`.
    const r = run(packument("x\u001b[31my\\n"));
    expect(r.rc).toBe("3");
    expect(r.out).toBe('"x?u001b[31my??n"');
  });
});

describe("release.sh version comparator", () => {
  const dir = newTmp("release-cmp-");
  // The inline node comparator that decides whether VERSION > LATEST_NPM.
  const line = releaseSh.split("\n").find((l) => l.includes("if node -e") && l.includes("process.exit"));

  function greaterThan(version: string, latest: string): boolean {
    if (!line) {
      throw new Error("release.sh: version comparator not found");
    }
    const body = [
      `VERSION="${version}"`,
      `LATEST_NPM="${latest}"`,
      line.replace(/^\s*if /, "if "),
      // Distinct markers, not "GREATER"/"NOT_GREATER": the latter contains the
      // former, so a substring check would report every case as greater.
      '  echo "CMP:yes"',
      "else",
      '  echo "CMP:no"',
      "fi",
    ].join("\n");
    return runBash(body, dir).out.includes("CMP:yes");
  }

  it.each([
    ["0.81.0", "0.80.0", true],
    ["1.0.0", "0.99.99", true],
    ["0.80.1", "0.80.0", true],
    ["0.80.0", "0.80.0", false],
    ["0.79.3", "0.80.0", false],
    ["0.8.0", "0.80.0", false],
    // A prerelease `latest` (published without --tag): the cores decide, and a
    // release outranks a prerelease of the same core.
    ["1.0.19", "1.1.0-rc.1", false],
    ["1.1.0", "1.1.0-rc.1", true],
    ["1.1.1", "1.1.0-rc.1", true],
    ["1.0.20", "1.0.20-beta.2+build.5", true],
    ["1.0.19", "1.0.20-beta", false],
    ["1.0.19", "1.0.19+build.1", false],
    ["1.0.19", "banana", false],
  ])("%s > %s === %s", (version, latest, expected) => {
    expect(greaterThan(version as string, latest as string)).toBe(expected);
  });
});

describe("release.sh tag-at-HEAD guard", () => {
  const block = extractBlock("# >>> tag-at-HEAD guard", "# <<< tag-at-HEAD guard");
  const dir = newTmp("release-tag-");

  function run(opts: { tagSha: string | null; headSha: string; published: string }): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      'VERSION="0.81.0"',
      `current_head_sha() { echo "${opts.headSha}"; }`,
      `git() {
  case "$1 $2" in
    "tag -l") ${opts.tagSha ? 'echo "v0.81.0"' : "true"} ;;
    "rev-parse -q") ${opts.tagSha ? "return 0" : "return 1"} ;;
    "rev-list -n1") echo "${opts.tagSha ?? ""}" ;;
    "tag -a") echo "TAG_CREATED" ;;
    *) return 0 ;;
  esac
}`,
      `npm_has_version() { [ -n "${opts.published}" ]; }`,
      block,
      'echo "CONTINUED"',
    ].join("\n");
    return runBash(body, dir);
  }

  it("accepts a pre-existing tag that points at HEAD", () => {
    const r = run({ tagSha: "aaa111", headSha: "aaa111", published: "" });
    expect(r.out).toContain("already exists at HEAD");
    expect(r.out).toContain("CONTINUED");
  });

  it("refuses to publish a tree the tag does not describe", () => {
    // Tag left behind by an interrupted run, a fix committed on main after it,
    // and the version NOT yet on npm -- step 4 would pack a tree the tag does
    // not contain, permanently, since npm forbids re-publishing. An unreadable
    // registry leaves the probe empty too, so this is also the fail-closed
    // path: an empty probe must never be treated as "already published".
    const r = run({ tagSha: "aaa111", headSha: "bbb222", published: "" });
    expect(r.out).toContain("FAIL Tag v0.81.0 exists at aaa111");
    expect(r.out).toContain("HEAD is bbb222");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("continues on tag/HEAD drift when the version is already published", () => {
    // The v0.80.0 recovery shape: the tag describes what npm already has, so
    // step 4 packs nothing and the drift is harmless. Failing here would block
    // a resume that works.
    const r = run({ tagSha: "aaa111", headSha: "bbb222", published: "0.81.0" });
    expect(r.out).toContain("WARN Tag v0.81.0 points at aaa111");
    expect(r.out).toContain("already on npm");
    expect(r.out).toContain("CONTINUED");
  });

  it("creates an annotated tag when none exists", () => {
    const r = run({ tagSha: null, headSha: "bbb222", published: "" });
    expect(r.out).toContain("TAG_CREATED");
    expect(r.out).toContain("INFO Tag v0.81.0 created");
  });
});

describe("release.sh non-interactive confirm brake", () => {
  const block = extractBlock('if [ "$SKIP_CONFIRM" != "true" ] && [ "$RESUME_PROVEN" != "true" ]; then', "fi");
  const dir = newTmp("release-tty-");

  // What decides RESUME_PROVEN. RESUMING alone only says package.json already
  // reads the version, which a merged bump commit leaves too; the prompts are
  // skipped only when a local tag for the version, or the version on npm, is
  // there. The tag counts whatever made it: these cases build it with
  // `git tag -a`, and a hand-run `npm version` (which tags by default) would
  // skip the prompts the same way.
  const evidence = extractBlock("# >>> resume evidence", "# <<< resume evidence");

  function resume(opts: { resuming: boolean; tag: boolean; published: boolean }): RunResult {
    const repo = newTmp("release-resume-");
    git(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "a.txt"), "a\n");
    git(repo, ["add", "a.txt"]);
    git(repo, ["commit", "-q", "-m", "base"]);
    if (opts.tag) {
      git(repo, ["tag", "-a", "v9.9.9", "-m", "v9.9.9"]);
    }
    const body = [
      STUB_HELPERS,
      'VERSION="9.9.9"',
      'SKIP_CONFIRM="false"',
      `RESUMING=${opts.resuming}`,
      `ALREADY_PUBLISHED="${opts.published ? "9.9.9" : ""}"`,
      "CYAN=''; YELLOW=''; NC=''",
      evidence,
      block,
      'echo "REACHED_STEP_1"',
    ].join("\n");
    return runOutside(repo, body);
  }

  it("still confirms a 'resume' that no earlier run left a tag or a publish for", () => {
    const r = resume({ resuming: true, tag: false, published: false });
    expect(r.out).toContain("no sign of an earlier run");
    // stdin is not a terminal here, so reaching the prompt block is the abort.
    expect(r.out).toContain("Aborted: stdin is not a terminal");
    expect(r.out).not.toContain("REACHED_STEP_1");
    expect(r.status).toBe(1);
  });

  it("skips the prompts on a resume the tag or the npm version proves", () => {
    for (const proof of [
      { tag: true, published: false },
      { tag: false, published: true },
    ]) {
      const r = resume({ resuming: true, ...proof });
      expect(r.out).not.toContain("no sign of an earlier run");
      expect(r.out).not.toContain("About to release");
      expect(r.out).toContain("REACHED_STEP_1");
      expect(r.status).toBe(0);
    }
  });

  it("does not read a pre-existing tag as proof on a fresh bump", () => {
    // RESUMING=false with the tag present is the tag-collision guard's case,
    // not a resume; the evidence block must leave the prompts on.
    const r = resume({ resuming: false, tag: true, published: false });
    expect(r.out).toContain("Aborted: stdin is not a terminal");
    expect(r.out).not.toContain("REACHED_STEP_1");
  });

  it("aborts with exit 1 before any mutation when stdin is not a terminal", () => {
    // Every fixture test in this file relies on this brake: if it ever reads
    // anyway, those runs would proceed into the gates, the push and the
    // publish. Exit 1, not 0: the caller here is a wrapper by definition, and
    // it reads the exit code -- a 0 told it the release happened. Only the
    // interactive decline keeps its 0.
    const body = [
      STUB_HELPERS,
      'VERSION="9.9.9"',
      'SKIP_CONFIRM="false"',
      'RESUME_PROVEN="false"',
      "CYAN=''; YELLOW=''; NC=''",
      block,
      'echo "REACHED_STEP_1"',
    ].join("\n");
    const r = runBash(body, dir);
    expect(r.out).toContain("Aborted: stdin is not a terminal");
    expect(r.out).not.toContain("REACHED_STEP_1");
    expect(r.status).toBe(1);
  });

  // The abort is a refusal with its own message, not a failure: under the real
  // EXIT trap it used to be followed by "[x] Release failed at line unknown
  // (exit code 1)", since a bare `exit 1` never sets FAIL_LINE.
  const trapBlock = extractBlock('WORKDIR=""', "trap cleanup EXIT");

  it("prints no failure banner after the abort, while a real failure still gets one", () => {
    const body = [
      "set -Eeuo pipefail",
      trapBlock,
      STUB_HELPERS,
      'VERSION="9.9.9"',
      'SKIP_CONFIRM="false"',
      'RESUME_PROVEN="false"',
      "CYAN=''; YELLOW=''; NC=''",
      'if [ "${FORCE_FAIL:-}" = "1" ]; then exit 1; fi',
      block,
    ].join("\n");
    const aborted = runBash(body, dir);
    expect(aborted.out).toContain("Aborted: stdin is not a terminal");
    expect(aborted.out).not.toContain("Release failed");
    expect(aborted.status).toBe(1);
    // The same harness with a plain exit 1 proves the trap is live, so the
    // assertion above is not passing on a banner that could never print.
    const failed = runBash(body, dir, { FORCE_FAIL: "1" });
    expect(failed.out).toContain("Release failed at line unknown (exit code 1)");
    expect(failed.status).toBe(1);
  });
});

describe("release.sh registry_has_version", () => {
  const fn = extractBlock("registry_has_version() {", "}");
  const dir = newTmp("release-reg-");

  /** Run the helper with `curl` stubbed to return `body`, or to fail like a
   *  `curl -f` against an unreachable/erroring registry when body is null.
   *  The stub APPENDS the argv it saw to curl-args.log in `cwd`. */
  function run(body: string | null, want = "0.81.0", calls = 1): { out: string; args: string[] } {
    const log = `curl-args-${Math.abs(hash(`${body}${want}${calls}`))}.log`;
    const curlStub =
      body === null
        ? `curl() { printf '%s\\n' "$*" >> "${log}"; return 22; }`
        : `curl() { printf '%s\\n' "$*" >> "${log}"; printf '%s' "$FAKE_BODY"; }`;
    const script = [
      curlStub,
      fn,
      `for _ in $(seq 1 ${calls}); do if registry_has_version "${want}"; then echo "HIT"; else echo "MISS"; fi; done`,
    ].join("\n");
    const r = runBash(script, dir, { FAKE_BODY: body ?? "" });
    let args: string[] = [];
    try {
      args = readFileSync(join(dir, log), "utf8").split("\n").filter(Boolean);
    } catch {
      // No log means curl was never called, which the caller asserts on.
    }
    return { out: r.out, args };
  }

  // The exact lookup's body, as the live registry (v1.8.1) returns it.
  const listing = (version: string, name = "io.github.YawLabs/mcp", status = "active") =>
    JSON.stringify({
      server: { name, version },
      _meta: { "io.modelcontextprotocol.registry/official": { status, isLatest: true } },
    });

  it("hits when the registry lists that exact version", () => {
    expect(run(listing("0.81.0")).out).toContain("HIT");
  });

  it("misses when the registry lists a different version", () => {
    expect(run(listing("0.80.0")).out).toContain("MISS");
  });

  it("misses on another server's body, or a version marked deleted", () => {
    // The lookup hides deleted versions unless asked with include_deleted,
    // but a body saying deleted must not read as listed either way.
    expect(run(listing("0.81.0", "io.github.YawLabs/other")).out).toContain("MISS");
    expect(run(listing("0.81.0", "io.github.YawLabs/mcp", "deleted")).out).toContain("MISS");
    expect(run(listing("0.81.0", "io.github.YawLabs/mcp", "deprecated")).out).toContain("HIT");
  });

  it("fails OPEN on an unreachable registry or an unparseable body", () => {
    // Both call sites treat a miss as "not published yet": step 5 falls
    // through to publish, the final verification retries. Neither may be
    // wedged by a registry outage.
    expect(run(null).out).toContain("MISS");
    expect(run("<html>502 Bad Gateway</html>").out).toContain("MISS");
    expect(run("").out).toContain("MISS");
  });

  it("busts the CDN cache on every read", () => {
    // The registry serves this endpoint through a cache (X-Registry-Cache:
    // MISS then STALE on the same URL seconds apart). An un-busted read can
    // answer with a pre-publish body, which turns step 5's idempotence probe
    // into the duplicate-publish abort it exists to prevent.
    const { args } = run(listing("0.81.0"), "0.81.0", 3);
    expect(args).toHaveLength(3);
    for (const a of args) {
      expect(a).toContain("Cache-Control: no-cache");
      expect(a).toMatch(/[?&]_=\d+/);
      // Without a total timeout, a stalled registry connection hangs step 5's
      // probe or the final read-back instead of reading as a miss.
      expect(a).toMatch(/--max-time \d+/);
    }
    // Per-call uniqueness is what actually moves the cache key: two reads in
    // the same second must not resolve to the same URL.
    const busters = args.map((a) => /[?&]_=(\d+)/.exec(a)?.[1]);
    expect(new Set(busters).size).toBeGreaterThan(1);
  });

  it("asks the exact lookup for the version it was given, not the search listing", () => {
    // On 2026-09-29 search requests took 25 s or never answered while this
    // lookup answered in under 6 s.
    const { args } = run(listing("1.2.3"), "1.2.3");
    expect(args[0]).toMatch(
      /https:\/\/registry\.modelcontextprotocol\.io\/v0\/servers\/io\.github\.YawLabs%2Fmcp\/versions\/1\.2\.3\?_=\d+/,
    );
    expect(args[0]).not.toContain("search=");
    // -f: the lookup's 404 for an unknown version must reach the parser as
    // no body at all, not as a JSON error document.
    expect(args[0]).toMatch(/(^| )-fsSL( |$)/);
  });
});

describe("release.sh registry identity guard", () => {
  const block = extractBlock("# >>> registry identity guard", "# <<< registry identity guard");
  const dir = newTmp("release-identity-");

  function run(mcpName: string, serverName: string, pkgName: string): RunResult {
    return runBash(
      [
        STUB_HELPERS,
        `current_pkg_mcp_name() { printf %s "${mcpName}"; }`,
        `current_server_name() { printf %s "${serverName}"; }`,
        `current_pkg_name() { printf %s "${pkgName}"; }`,
        block,
        'echo "PASSED"',
      ].join("\n"),
      dir,
    );
  }

  it("passes the names the script's own registry and npm reads spell out", () => {
    const r = run("io.github.YawLabs/mcp", "io.github.YawLabs/mcp", "@yawlabs/mcp");
    expect(r.out).toContain("PASSED");
    expect(r.out).not.toContain("FAIL");
    // The guard's literals are the ones the probes ask about.
    expect(extractBlock("registry_has_version() {", "}")).toContain("/v0/servers/io.github.YawLabs%2Fmcp/versions/");
    expect(extractBlock("npm_version_manifest() {", "}")).toContain("registry.npmjs.org/@yawlabs%2Fmcp/");
    expect(extractBlock("npm_latest_version() {", "}")).toContain("registry.npmjs.org/@yawlabs%2Fmcp?");
  });

  it("refuses a mcpName that differs from server.json's name", () => {
    const r = run("io.github.YawLabs/other", "io.github.YawLabs/mcp", "@yawlabs/mcp");
    expect(r.out).toContain("FAIL package.json mcpName (io.github.YawLabs/other) != server.json name");
    expect(r.out).not.toContain("PASSED");
  });

  it("refuses a rename both files agree on, since every probe would still ask about the old name", () => {
    const server = run("io.github.YawLabs/broker", "io.github.YawLabs/broker", "@yawlabs/mcp");
    expect(server.out).toContain("FAIL release.sh is written for io.github.YawLabs/mcp");
    expect(server.out).toContain("server.json name is io.github.YawLabs/broker");
    expect(server.out).not.toContain("PASSED");

    const pkg = run("io.github.YawLabs/mcp", "io.github.YawLabs/mcp", "@yawlabs/broker");
    expect(pkg.out).toContain("package.json name is @yawlabs/broker");
    expect(pkg.out).not.toContain("PASSED");
  });
});

describe("release.sh failure messages", () => {
  it("never point the operator at a path under the temp dir the EXIT trap deletes", () => {
    // fail() exits, and cleanup() then runs rm -rf "$WORKDIR": a message that
    // says "run ${WORKDIR}/mcp-publisher ..." names a file that is gone by the
    // time it is read.
    expect(extractBlock("cleanup() {", "}")).toContain('rm -rf "$WORKDIR"');
    const messages = [...releaseSh.matchAll(/\bfail "((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    expect(messages.length).toBeGreaterThan(20);
    expect(messages.filter((m) => m.includes("WORKDIR"))).toEqual([]);
  });
});

describe("release.sh published-tarball content check", () => {
  const block = extractBlock('PUBLISHED_INTEGRITY=$(npm_manifest_field "$NPM_FINAL_MANIFEST" dist.integrity)', "fi");
  const field = extractBlock("npm_manifest_field() {", "}");
  const dir = newTmp("release-tar-");

  function run(opts: { published: string; pack: string; publishedThisRun: boolean }): RunResult {
    // The published side is the manifest the final verification already read
    // -- or nothing, when npm answered nothing usable -- so npm here is only
    // ever the `pack --dry-run --json` call.
    const manifest = opts.published ? JSON.stringify({ version: "0.81.0", dist: { integrity: opts.published } }) : "";
    const body = [
      STUB_HELPERS,
      field,
      'VERSION="0.81.0"',
      `NPM_PUBLISHED_THIS_RUN=${opts.publishedThisRun}`,
      'NPM_FINAL_MANIFEST="$FAKE_MANIFEST"',
      `npm() { printf '%s' "$FAKE_PACK"; }`,
      block,
    ].join("\n");
    return runBash(body, dir, { FAKE_MANIFEST: manifest, FAKE_PACK: opts.pack });
  }

  const packJson = (integrity: string) => JSON.stringify([{ name: "@yawlabs/mcp", integrity }]);
  const SHA = "sha512-6XXgP7XuMcMERl3hLlBERq7nKu8LvKis2i0FhyBi7m+DDFuBcASncrTJDNSjHU4fxb/a+liqWpRsFY6MPMOOww==";
  const OTHER = "sha512-hgrrVtBEDbnOQI0kBjaYz0uSMc8P9n8EKGJhnmi+n9wobTkbv3X7+S+8Dn5OTLXL8biqzBe8uQgqqGyacWeQkA==";

  it("confirms when the published tarball is the tarball this run packed", () => {
    const r = run({ published: SHA, pack: packJson(SHA), publishedThisRun: true });
    expect(r.out).toContain("INFO npm tarball: content matches this build");
  });

  it("flags a mismatch on a version this run published", () => {
    // The version string would still say 0.81.0 here. Only the content check
    // can see that npm is serving bytes this build did not produce.
    const r = run({ published: OTHER, pack: packJson(SHA), publishedThisRun: true });
    expect(r.out).toContain("WARN npm is serving a DIFFERENT tarball");
    expect(r.out).toContain(OTHER);
    expect(r.out).toContain(SHA);
  });

  it("reads a mismatch on a SKIPPED publish as post-tag drift, not an anomaly", () => {
    // The documented recovery shape: the version was already live and a fix
    // was committed after the tag, so HEAD legitimately differs from what
    // shipped. Same fact, different conclusion -- and it must not read as a
    // corrupted publish.
    const r = run({ published: OTHER, pack: packJson(SHA), publishedThisRun: false });
    expect(r.out).toContain("already on npm and its tarball differs");
    expect(r.out).not.toContain("DIFFERENT tarball");
  });

  it("says the comparison could not run rather than passing it", () => {
    // Fail-open, but never SILENTLY: an unreadable side must not look like a
    // match. Both directions -- registry unreachable, and a pack that emitted
    // no parseable JSON.
    expect(run({ published: "", pack: packJson(SHA), publishedThisRun: true }).out).toContain(
      "WARN Could not compare the published tarball",
    );
    expect(run({ published: SHA, pack: "npm ERR! segfault", publishedThisRun: true }).out).toContain(
      "WARN Could not compare the published tarball",
    );
  });

  it("never fails the release -- the publish has already gone out", () => {
    const r = run({ published: OTHER, pack: packJson(SHA), publishedThisRun: true });
    expect(r.status).toBe(0);
  });
});

describe("release.sh MCP-registry read-back", () => {
  const block = extractBlock("REGISTRY_FINAL=false", "fi");
  const dir = newTmp("release-rb-");

  function run(hitOnTry: number | null, alreadyListed = false, gatewayRetried = false): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      'VERSION="0.81.0"',
      `MCP_ALREADY_LISTED=${alreadyListed}`,
      `MCP_GATEWAY_RETRIED=${gatewayRetried}`,
      "TRIES=0",
      "sleep() { :; }",
      `registry_has_version() { TRIES=$((TRIES + 1)); if [ -n "${hitOnTry ?? ""}" ] && [ "$TRIES" -ge "${hitOnTry ?? 0}" ]; then return 0; fi; return 1; }`,
      block,
      'echo "TRIES=$TRIES"',
    ].join("\n");
    return runBash(body, dir);
  }

  it("confirms the registry channel instead of inferring it from an exit code", () => {
    // The block this replaces did not exist: mcp-publisher's exit code was
    // the only evidence, while the banner claimed the registry listing.
    const r = run(1);
    expect(r.out).toContain("INFO MCP registry: io.github.YawLabs/mcp@0.81.0");
    expect(r.out).toContain("TRIES=1");
  });

  it("polls past the registry's read-path lag", () => {
    const r = run(2);
    expect(r.out).toContain("INFO MCP registry:");
    expect(r.out).toContain("TRIES=2");
  });

  it("warns, with the recovery, when three reads do not list it", () => {
    const r = run(null);
    expect(r.out).toContain("WARN The MCP registry does not list");
    expect(r.out).toContain("TRIES=3");
    expect(r.out).toContain("Re-run ./release.sh 0.81.0");
    // A missing listing is not a release failure -- npm already has the
    // version and cannot take it back.
    expect(r.status).toBe(0);
  });

  it("does not prescribe a re-run when the registry refused a duplicate it does not list", () => {
    // Held but unlisted is a version marked deleted: its duplicate check
    // counts every status, its listing hides deleted ones. A re-run would meet
    // the same refusal and print this again.
    const r = run(null, true);
    expect(r.out).toContain("WARN The MCP registry refused io.github.YawLabs/mcp@0.81.0 as a duplicate");
    expect(r.out).toContain("mcp-publisher status");
    expect(r.out).not.toContain("Re-run ./release.sh");
    expect(r.status).toBe(0);
  });

  it("reads an unlisted duplicate after the registry's own timeout as a slow listing, not a deleted version", () => {
    // The duplicate proves the version landed on this run; the listing reads
    // failing afterwards is the same slowness that timed the publish out.
    const r = run(null, true, true);
    expect(r.out).toContain("WARN The MCP registry refused a retry of io.github.YawLabs/mcp@0.81.0 as a duplicate");
    expect(r.out).toContain("it was not answering reliably on this run");
    expect(r.out).not.toContain("marked deleted");
    expect(r.out).not.toContain("Re-run ./release.sh");
    expect(r.status).toBe(0);
  });
});

describe("release.sh npm_version_manifest", () => {
  // The read that replaced `npm view "@yawlabs/mcp@<v>"` at every site: npm's
  // per-version document, which the MCP registry's validator fetches and
  // Cloudflare serves uncached, instead of the packument it caches for 300 s.
  const fn = [extractBlock("npm_version_manifest() {", "}"), extractBlock("npm_has_version() {", "}")].join("\n");
  const dir = newTmp("release-npmv-");

  /** Run both helpers `calls` times with curl stubbed to return `body`, or to
   *  fail like `curl -f` on npm's 404 when body is null. The stub APPENDS the
   *  argv it saw to a log in `dir`. */
  function run(body: string | null, want = "1.0.17", calls = 1): { out: string; args: string[] } {
    const log = `curl-args-${Math.abs(hash(`${body}${want}${calls}`))}.log`;
    const curlStub =
      body === null
        ? `curl() { printf '%s\\n' "$*" >> "${log}"; return 22; }`
        : `curl() { printf '%s\\n' "$*" >> "${log}"; printf '%s' "$FAKE_BODY"; }`;
    const script = [
      curlStub,
      fn,
      `for _ in $(seq 1 ${calls}); do if m=$(npm_version_manifest "${want}"); then echo "HIT:$m"; else echo "MISS:$m"; fi; if npm_has_version "${want}"; then echo "YES"; else echo "NO"; fi; done`,
    ].join("\n");
    const r = runBash(script, dir, { FAKE_BODY: body ?? "" });
    let args: string[] = [];
    try {
      args = readFileSync(join(dir, log), "utf8").split("\n").filter(Boolean);
    } catch {
      // No log means curl was never called, which the caller asserts on.
    }
    return { out: r.out, args };
  }

  const manifest = (version: string) =>
    JSON.stringify({ version, mcpName: "io.github.YawLabs/mcp", dist: { integrity: "sha512-x" } });

  it("prints the manifest and answers yes when npm serves that exact version", () => {
    const r = run(manifest("1.0.17"));
    expect(r.out).toContain(`HIT:${manifest("1.0.17")}`);
    expect(r.out).toContain("YES");
  });

  it("misses on npm's 404, on a body for another version, and on a body that is not JSON", () => {
    // `curl -f` exits 22 on the registry's 404 ("version not found: X"), so a
    // missing version never reaches the parser. A body for the wrong version
    // would be an API change, and a hit on it would be a guess.
    for (const body of [null, manifest("1.0.16"), "<html>502 Bad Gateway</html>", ""]) {
      const r = run(body);
      expect(r.out).toContain("MISS:");
      expect(r.out).toContain("NO");
      expect(r.out).not.toContain("HIT");
    }
  });

  it("reads the per-version document the MCP registry's validator reads, not the packument", () => {
    // registry v1.7.9, internal/validators/registries/npm.go: base + "/" +
    // PathEscape(identifier) + "/" + PathEscape(version), Accept: application/json.
    // `-f` is what turns the 404 body into a miss.
    const { args } = run(manifest("1.2.3"), "1.2.3");
    expect(args[0]).toMatch(/https:\/\/registry\.npmjs\.org\/@yawlabs%2Fmcp\/1\.2\.3\?/);
    expect(args[0]).toContain("Accept: application/json");
    expect(args[0]).toMatch(/(^| )-fsSL( |$)/);
  });

  it("busts the edge cache on every read, with a total timeout", () => {
    // Cloudflare answers this document DYNAMIC today; the buster is there for
    // the day it does not, and the API ignores the unknown parameter.
    const { args } = run(manifest("1.0.17"), "1.0.17", 2);
    expect(args).toHaveLength(4);
    for (const a of args) {
      expect(a).toContain("Cache-Control: no-cache");
      expect(a).toMatch(/[?&]_=\d+/);
      expect(a).toMatch(/--max-time \d+/);
    }
    const busters = args.map((a) => /[?&]_=(\d+)/.exec(a)?.[1]);
    expect(new Set(busters).size).toBeGreaterThan(1);
  });

  it("pulls a dotted field out of the manifest, and nothing out of anything else", () => {
    const field = extractBlock("npm_manifest_field() {", "}");
    const script = [
      field,
      'echo "A:$(npm_manifest_field "$M" dist.integrity)"',
      'echo "B:$(npm_manifest_field "$M" version)"',
      'echo "C:$(npm_manifest_field "$M" dist.nope)"',
      'echo "D:$(npm_manifest_field "$M" dist)"',
      'echo "E:$(npm_manifest_field "not json" dist.integrity)"',
      'echo "F:$(npm_manifest_field "" dist.integrity)"',
    ].join("\n");
    const r = runBash(script, dir, { M: manifest("1.0.17") });
    expect(r.out).toContain("A:sha512-x\n");
    expect(r.out).toContain("B:1.0.17\n");
    expect(r.out).toContain("C:\n");
    expect(r.out).toContain("D:\n");
    expect(r.out).toContain("E:\n");
    expect(r.out).toContain("F:\n");
  });
});

describe("release.sh npm wait budget pre-flight", () => {
  // NPM_PROPAGATION_TIMEOUT is read and checked in the pre-flight, with the
  // step-5 tools, because its first USE is after the irreversible publish: a
  // duration spelt "3m" that failed there would strand the release at the
  // registry step, the very outcome the budget exists to prevent.
  const block = extractBlock("# >>> npm wait budget", "# <<< npm wait budget");
  const dir = newTmp("release-budget-");

  function run(env: Record<string, string>): RunResult {
    const body = [STRICT_MODE, STUB_HELPERS, block, 'echo "BUDGET=$NPM_WAIT_BUDGET"'].join("\n");
    return runBash(body, dir, env);
  }

  it("defaults to 600 s when the variable is unset or empty", () => {
    // 600: npm took 142 s to serve 1.0.17, which moved this from 180 to 300,
    // and the @yawlabs/fetch-mcp 0.8.2 release the same day spent 295 s of its
    // own 300 s gate waiting for npm.
    expect(run({}).out).toContain("BUDGET=600\n");
    expect(run({ NPM_PROPAGATION_TIMEOUT: "" }).out).toContain("BUDGET=600\n");
  });

  it("takes whole seconds, reading leading zeros in base 10", () => {
    expect(run({ NPM_PROPAGATION_TIMEOUT: "40" }).out).toContain("BUDGET=40\n");
    expect(run({ NPM_PROPAGATION_TIMEOUT: "0" }).out).toContain("BUDGET=0\n");
    // Not octal: bash's $((0180)) would be an error and $((010)) would be 8.
    expect(run({ NPM_PROPAGATION_TIMEOUT: "0180" }).out).toContain("BUDGET=180\n");
    expect(run({ NPM_PROPAGATION_TIMEOUT: "007" }).out).toContain("BUDGET=7\n");
    expect(run({ NPM_PROPAGATION_TIMEOUT: "999999" }).out).toContain("BUDGET=999999\n");
  });

  it("rejects anything that is not a whole number of seconds", () => {
    for (const bad of ["3m", "180s", "-1", "1.5", " 40", "1e3"]) {
      const r = run({ NPM_PROPAGATION_TIMEOUT: bad });
      expect(r.out).toContain(`FAIL NPM_PROPAGATION_TIMEOUT must be a whole number of seconds, got '${bad}'`);
      expect(r.out).not.toContain("BUDGET=");
    }
  });

  it("rejects a value past what the base-10 normalisation and [ -ge ] can hold", () => {
    // Past 2^63 the $((10#...)) normalisation wraps silently -- 2^63 itself to
    // a negative budget (an instant timeout), twenty nines to 7.7e18 (a wait
    // that never expires) -- and unnormalised, `[ -ge ]` would refuse the
    // digits and the loop would never time out either. Six digits (11.5 days)
    // is more than anyone waits for npm.
    const r = run({ NPM_PROPAGATION_TIMEOUT: "99999999999999999999" });
    expect(r.out).toContain(
      "FAIL NPM_PROPAGATION_TIMEOUT must be at most 6 digits of seconds, got '99999999999999999999'",
    );
    expect(run({ NPM_PROPAGATION_TIMEOUT: "1000000" }).out).toContain("at most 6 digits");
  });

  it("fails the real script in the pre-flight, before the confirm prompt and any step", () => {
    // Fixture run: no .git, so the script dies at the branch probe soon after
    // the pre-flight guards -- and this guard sits with the tool checks,
    // ahead of the dependency and registry-field guards the fixture shape
    // already covers.
    const dirFx = makeFixture();
    const bad = runRelease(dirFx, "9.9.9", { NPM_PROPAGATION_TIMEOUT: "3m" });
    expect(bad.out).toContain("NPM_PROPAGATION_TIMEOUT must be a whole number of seconds, got '3m'");
    expect(bad.status).toBe(1);
    expect(bad.out).not.toContain("Pre-flight checks");
    const good = runRelease(dirFx, "9.9.9", { NPM_PROPAGATION_TIMEOUT: "40" });
    expect(good.out).not.toContain("NPM_PROPAGATION_TIMEOUT must");
  });
});

describe("release.sh step-5 npm wait", () => {
  // The wait that replaced ten `npm view` reads against a five-minute edge
  // cache: a clock (NPM_WAIT_BUDGET, the pre-flight's reading of
  // NPM_PROPAGATION_TIMEOUT, default 600 s) over the uncached per-version
  // read. Driven on a fake clock -- sleep advances it, date reads it -- with
  // npm_has_version answering from a read counter.
  const block = extractBlock("  # >>> step-5 npm wait", "  # <<< step-5 npm wait");
  const dir = newTmp("release-wait-");

  function run(hitOnRead: number | null, budget = "180"): RunResult {
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      // The fail path exposes the counters too: without this, "reads once at a
      // budget of 0" could not tell one read from none.
      'fail() { echo "FAIL $1"; echo "FAILED reads=$READS now=$FAKE_NOW"; exit 1; }',
      'VERSION="1.0.17"',
      `NPM_WAIT_BUDGET=${budget}`,
      "FAKE_NOW=1000",
      "READS=0",
      "sleep() { FAKE_NOW=$((FAKE_NOW + $1)); }",
      'date() { echo "$FAKE_NOW"; }',
      `npm_has_version() { READS=$((READS + 1)); [ -n "${hitOnRead ?? ""}" ] && [ "$READS" -ge "${hitOnRead ?? 0}" ]; }`,
      block,
      'echo "CONTINUED reads=$READS now=$FAKE_NOW"',
    ].join("\n");
    return runBash(body, dir);
  }

  it("continues at once when npm already serves the version", () => {
    const r = run(1);
    expect(r.out).toContain("INFO npm serves @yawlabs/mcp@1.0.17\n");
    expect(r.out).not.toContain("after");
    expect(r.out).toContain("CONTINUED reads=1 now=1000");
  });

  it("polls through npm's write-to-read lag and says how long it took", () => {
    // Three misses, three 5 s sleeps, a hit on the fourth read.
    const r = run(4);
    expect(r.out).toContain("INFO npm serves @yawlabs/mcp@1.0.17 (after 15s and 4 reads)");
    expect(r.out).toContain("CONTINUED reads=4 now=1015");
  });

  it("prints a progress line every 30 s so a slow npm reads as waiting, not as hung", () => {
    // A hit on the 15th read is 14 sleeps, 70 s: the 30 s and 60 s ticks
    // print and the 90 s one does not.
    const r = run(15);
    expect(r.out).toContain("... npm does not serve @yawlabs/mcp@1.0.17 yet (30s of 180s)");
    expect(r.out).toContain("yet (60s of 180s)");
    expect(r.out).not.toContain("yet (90s");
    expect(r.out).toContain("(after 70s and 15 reads)");
  });

  it("fails, naming the document and the re-run, when the budget expires", () => {
    const r = run(null);
    expect(r.out).toContain(
      "FAIL npm does not serve @yawlabs/mcp@1.0.17 after 180s of reading https://registry.npmjs.org/@yawlabs%2Fmcp/1.0.17 every 5s",
    );
    // 37 reads: one at 0 s and one every 5 s through 180 s.
    expect(r.out).toContain("FAILED reads=37 now=1180");
    expect(r.out).toContain("would answer 400");
    // The re-run advice is conditional on the read answering, and does not
    // call steps 1-2 no-ops: they repeat their gates and build.
    expect(r.out).toContain("Once that URL answers from here (curl it), re-run ./release.sh 1.0.17");
    expect(r.out).toContain("steps 1-2 repeat their gates and build, steps 3-4 skip what is done");
    expect(r.out).not.toContain("no-op");
    expect(r.out).toContain("NPM_PROPAGATION_TIMEOUT=1200");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("waits the budget the pre-flight set, and reads once at a budget of 0", () => {
    const short = run(null, "40");
    expect(short.out).toContain("after 40s of reading");
    expect(short.out).toContain("FAILED reads=9 now=1040");
    expect(short.out).not.toContain("CONTINUED");
    const zero = run(null, "0");
    expect(zero.out).toContain("after 0s of reading");
    // One read, not none: the verdict comes after the first miss.
    expect(zero.out).toContain("FAILED reads=1 now=1000");
    expect(zero.out).not.toContain("CONTINUED");
  });
});

describe("release.sh step-4 npm publish", () => {
  // The publish loop gained one branch: npm's E403 "You cannot publish over
  // the previously published versions" means the version IS on npm although
  // the skip probe just missed it -- npm's read path lagging its write path,
  // which is the state a re-run after step 5's timeout starts from. It is
  // treated as the skip it should have been; every other outcome is as
  // before. npm is a function, so the pipeline into tee needs pipefail here
  // as it has in the script.
  const block = extractBlock("  # >>> step-4 npm publish", "  # <<< step-4 npm publish");
  const dir = newTmp("release-pub4-");

  // arm64 turns on the probe after a segfaulting publish; npm_has_version
  // answers from a read counter (a hit from read `hitOnRead` on, never when
  // null) on a fake clock -- sleep advances it, date reads it -- with the
  // budget the pre-flight would have set.
  function run(opts: {
    out: string;
    rc: number;
    arm64?: boolean;
    hitOnRead?: number | null;
    budget?: string;
  }): RunResult & { calls: number } {
    const work = newTmp("release-pub4-calls-");
    const hit = opts.hitOnRead ?? null;
    const body = [
      "set -o pipefail",
      STUB_HELPERS,
      // The fail path exposes the probe's counters too.
      'fail() { echo "FAIL $1"; echo "FAILED reads=$READS now=$FAKE_NOW"; exit 1; }',
      'VERSION="1.0.17"',
      `IS_MINGW_ARM64=${opts.arm64 ? "true" : "false"}`,
      `NPM_WAIT_BUDGET=${opts.budget ?? "600"}`,
      "NPM_PUBLISHED_THIS_RUN=false",
      "FAKE_NOW=1000",
      "READS=0",
      "sleep() { FAKE_NOW=$((FAKE_NOW + $1)); }",
      'date() { echo "$FAKE_NOW"; }',
      `npm_has_version() { READS=$((READS + 1)); [ -n "${hit ?? ""}" ] && [ "$READS" -ge "${hit ?? 0}" ]; }`,
      `npm() { echo "call" >> "${shPath(work)}/calls"; printf '%s\\n' "$FAKE_NPM_OUT"; return ${opts.rc}; }`,
      block,
      'echo "CONTINUED published=$NPM_PUBLISHED_THIS_RUN reads=$READS now=$FAKE_NOW"',
    ].join("\n");
    const r = runBash(body, dir, { FAKE_NPM_OUT: opts.out });
    let calls = 0;
    try {
      calls = readFileSync(join(work, "calls"), "utf8").split("\n").filter(Boolean).length;
    } catch {
      // never called
    }
    return { ...r, calls };
  }

  it("publishes and marks the run as the publisher", () => {
    const r = run({ out: "+ @yawlabs/mcp@1.0.17", rc: 0 });
    expect(r.calls).toBe(1);
    expect(r.out).toContain("INFO Published @yawlabs/mcp@1.0.17 to npm");
    expect(r.out).toContain("CONTINUED published=true");
  });

  it("reads npm's E403 'cannot publish over' as the skip the probe should have taken", () => {
    const r = run({
      out: "npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/@yawlabs%2fmcp - You cannot publish over the previously published versions: 1.0.17.",
      rc: 1,
    });
    expect(r.calls).toBe(1);
    expect(r.out).toContain("WARN npm already holds @yawlabs/mcp@1.0.17 (its E403 said so)");
    expect(r.out).not.toContain("FAIL");
    // Not this run's publish: the final tarball check must read a differing
    // tarball as post-tag drift, not as a corrupted publish.
    expect(r.out).toContain("CONTINUED published=false");
  });

  it("still fails fast on any other non-OTP error, with the npmrc hint", () => {
    const r = run({ out: "npm error code E401\nnpm error Incorrect or missing password", rc: 1 });
    expect(r.calls).toBe(1);
    expect(r.out).toContain("FAIL npm publish failed (non-OTP error");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("fails an OTP-class failure on the first attempt, with the token-restore instruction", () => {
    const r = run({ out: "npm error code EOTP\nnpm error This operation requires a one-time password", rc: 1 });
    // One publish and no sleep: waiting never fixes a missing automation
    // token, so the old three attempts 30 s apart only delayed the failure.
    expect(r.calls).toBe(1);
    expect(r.out).toContain("FAILED reads=0 now=1000");
    expect(r.out).not.toContain("EOTPed");
    expect(r.out).not.toContain("retrying");
    expect(r.out).toContain("FAIL npm publish failed on an OTP-class refusal (not retried)");
    expect(r.out).not.toContain("CONTINUED");
    // Step 4 requires the automation token, which an OTP challenge means is
    // missing: the message names the token to restore and warns off the web
    // login that would overwrite it.
    expect(r.out).toContain("Restore the automation token line (//registry.npmjs.org/:_authToken=<token>)");
    expect(r.out).toContain("an OTP challenge means the token in ~/.npmrc is missing or wrong");
    expect(r.out).toContain("do NOT run 'npm login --auth-type=web'");
    expect(r.out).not.toContain("WebAuthn");
    // EAUTH on npm's code line is OTP-class too, in either of npm's spellings.
    const eauth = run({ out: "npm ERR! code EAUTH\nnpm ERR! Unable to authenticate", rc: 1 });
    expect(eauth.calls).toBe(1);
    expect(eauth.out).toContain("FAIL npm publish failed on an OTP-class refusal (not retried)");
  });

  it("reads OTP-class only off npm's own code line, not off letters elsewhere in the log", () => {
    // The old pattern was a bare `EOTP|EAUTH|one-time password|OTP`: "OTP"
    // inside the tarball's integrity string turned a packaging error into an
    // OTP challenge npm never sent (three attempts and a minute of sleeping,
    // while step 4 still retried those).
    const r = run({
      out: "npm notice integrity: sha512-aaOTPbbEOTPcc==\nnpm error code E409\nnpm error 409 Conflict - PUT https://registry.npmjs.org/@yawlabs%2fmcp",
      rc: 1,
    });
    expect(r.calls).toBe(1);
    expect(r.out).toContain("FAIL npm publish failed (non-OTP error");
    expect(r.out).not.toContain("EOTPed");
  });

  const SEGV = "npm notice Publishing to https://registry.npmjs.org/\nSegmentation fault";

  it("on ARM64, reads a segfaulted publish npm then serves as this run's publish", () => {
    // Three misses, three 5 s sleeps, a hit on the fourth read.
    const r = run({ out: SEGV, rc: 139, arm64: true, hitOnRead: 4 });
    expect(r.calls).toBe(1);
    expect(r.out).toContain(
      "WARN npm publish exited 139 (ARM64 npm exit-cleanup segfault) but @yawlabs/mcp@1.0.17 is live on npm",
    );
    expect(r.out).toContain("CONTINUED published=true reads=4 now=1015");
  });

  it("on ARM64, waits out a 295 s read lag instead of giving up after three reads", () => {
    // npm's measured lag for @yawlabs/fetch-mcp 0.8.2: a hit on read 60 is 59
    // sleeps, 295 s. The three reads 6 s apart this replaced ended at 12 s.
    const r = run({ out: SEGV, rc: 134, arm64: true, hitOnRead: 60 });
    expect(r.calls).toBe(1);
    expect(r.out).toContain("... npm does not serve @yawlabs/mcp@1.0.17 yet (30s of 600s)");
    expect(r.out).toContain("yet (270s of 600s)");
    expect(r.out).not.toContain("yet (300s");
    expect(r.out).toContain("is live on npm -- tolerating");
    expect(r.out).toContain("CONTINUED published=true reads=60 now=1295");
  });

  it("on ARM64, gives up at the budget and reads it as a failed publish", () => {
    // 121 reads: one at 0 s and one every 5 s through 600 s.
    const r = run({ out: SEGV, rc: 139, arm64: true });
    expect(r.calls).toBe(1);
    expect(r.out).toContain(
      "WARN npm publish exited 139 and npm still does not serve @yawlabs/mcp@1.0.17 after 600s -- reading it as a failed publish",
    );
    expect(r.out).toContain("FAIL npm publish failed (non-OTP error");
    expect(r.out).toContain("FAILED reads=121 now=1600");
    expect(r.out).not.toContain("CONTINUED");
    // The pre-flight's budget, not a constant.
    const short = run({ out: SEGV, rc: 139, arm64: true, budget: "40" });
    expect(short.out).toContain("after 40s -- reading it as a failed publish");
    expect(short.out).toContain("FAILED reads=9 now=1040");
  });

  it("on ARM64, reads npm's E403 after a segfault as the skip, without probing", () => {
    // The version npm refused to overwrite is served, so a probe would read it
    // as this run's publish; the E403 comes first.
    const r = run({
      out: "npm error code E403\nnpm error 403 403 Forbidden - PUT https://registry.npmjs.org/@yawlabs%2fmcp - You cannot publish over the previously published versions: 1.0.17.\nSegmentation fault",
      rc: 139,
      arm64: true,
      hitOnRead: 1,
    });
    expect(r.calls).toBe(1);
    expect(r.out).toContain("WARN npm already holds @yawlabs/mcp@1.0.17 (its E403 said so)");
    expect(r.out).toContain("CONTINUED published=false reads=0 now=1000");
  });

  it("on ARM64, does not wait out the budget when npm's log already refused the publish", () => {
    // An OTP challenge: straight to the OTP-class failure, on the one attempt.
    const otp = run({
      out: "npm error code EOTP\nnpm error This operation requires a one-time password\nSegmentation fault",
      rc: 139,
      arm64: true,
    });
    expect(otp.calls).toBe(1);
    expect(otp.out).toContain("FAIL npm publish failed on an OTP-class refusal (not retried)");
    expect(otp.out).toContain("FAILED reads=0 now=1000");
    // A stale token: straight to the non-OTP failure and its hint.
    const auth = run({
      out: "npm error code E401\nnpm error Incorrect or missing password\nSegmentation fault",
      rc: 134,
      arm64: true,
    });
    expect(auth.calls).toBe(1);
    expect(auth.out).toContain("FAIL npm publish failed (non-OTP error");
    expect(auth.out).toContain("FAILED reads=0 now=1000");
    // Not logged in at all, and any other 4xx: npm's refusal, not a lag.
    for (const out of [
      "npm error code ENEEDAUTH\nnpm error need auth This command requires you to be logged in to https://registry.npmjs.org/\nSegmentation fault",
      "npm ERR! code E422\nnpm ERR! 422 Unprocessable Entity - PUT https://registry.npmjs.org/@yawlabs%2fmcp\nSegmentation fault",
    ]) {
      const r = run({ out, rc: 139, arm64: true, hitOnRead: 1 });
      expect(r.calls).toBe(1);
      expect(r.out).toContain("FAILED reads=0 now=1000");
    }
  });

  it("on ARM64, probes a segfault whose log only mentions E4 inside npm's integrity string", () => {
    // npm prints the tarball's base64 integrity on every publish; an "E4" and
    // two digits inside it is not a refusal.
    const r = run({
      out: "npm notice integrity: sha512-Qx9E401kLm2E422zz==\n+ @yawlabs/mcp@1.0.17\nSegmentation fault",
      rc: 139,
      arm64: true,
      hitOnRead: 1,
    });
    expect(r.out).toContain("is live on npm -- tolerating");
    expect(r.out).toContain("CONTINUED published=true reads=1 now=1000");
  });

  it("on ARM64, still probes after a transport error, since the PUT may have landed", () => {
    const r = run({
      out: "npm error code ECONNRESET\nnpm error network aborted\nSegmentation fault",
      rc: 139,
      arm64: true,
      hitOnRead: 2,
    });
    expect(r.calls).toBe(1);
    expect(r.out).toContain("is live on npm -- tolerating");
    expect(r.out).toContain("CONTINUED published=true reads=2 now=1005");
  });

  it("probes only on ARM64 and only after a segfault's exit code", () => {
    for (const r of [
      run({ out: SEGV, rc: 139, arm64: false, hitOnRead: 1 }),
      run({ out: "npm error code E500", rc: 1, arm64: true, hitOnRead: 1 }),
    ]) {
      expect(r.out).toContain("FAIL npm publish failed (non-OTP error");
      expect(r.out).toContain("FAILED reads=0 now=1000");
    }
  });
});

describe("release.sh mcp-publisher publish retry", () => {
  // The registry validates server.json's npm side by fetching npm's
  // per-version document from ITS network, which can still 404 minutes after
  // the publish (ctxlint's v0.27.0 was accepted about 150 s after it). The
  // failures waiting cures are retried, four attempts 30/60/90 s apart; a
  // duplicate version is done;
  // every other failure is the tool's own verdict and fails at once, with
  // its text. The texts below are the LIVE registry's (v1.8.1, worded by
  // registry PR #1411), each inside mcp-publisher's "status 400" wrapper.
  const block = extractBlock("  # >>> mcp-publisher publish", "  # <<< mcp-publisher publish");
  const timeLimit = extractBlock("  # >>> mcp-publisher time limit", "  # <<< mcp-publisher time limit");
  const dir = newTmp("release-pub-");

  const wrap = (message: string) =>
    `publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"Failed to publish server","errors":[{"message":"registry validation failed for package 0 (@yawlabs/mcp): ${message.replace(/"/g, '\\"')}"}]}`;
  const NPM_404 = wrap(
    "NPM package '@yawlabs/mcp' exists, but version '1.0.17' was not found (status: 404). A newly published release can take a moment to appear on the registry. Wait and retry, or publish version '1.0.17' before registering it",
  );
  const TRANSIENT = [
    wrap("NPM package '@yawlabs/mcp' version '1.0.17' not found (status: 404)"),
    wrap(
      "NPM could not confirm package '@yawlabs/mcp' version '1.0.17' (version status: 404, package check inconclusive). Likely transient, retry later",
    ),
    wrap(
      "NPM rate-limited the metadata request for package '@yawlabs/mcp' (status: 429). Likely transient, retry later",
    ),
    wrap(
      "NPM upstream error fetching metadata for package '@yawlabs/mcp' (status: 503). Likely transient, retry later",
    ),
    wrap("failed to fetch package metadata from NPM: context deadline exceeded"),
  ];

  function run(
    failures: number,
    failureText: string,
    thenText = "",
    extra: { env?: Record<string, string>; preamble?: string } = {},
  ): RunResult & { tries: number; work: string } {
    const work = newTmp("release-pub-bin-");
    // The publisher stub fails `failures` times with `failureText`, then
    // publishes -- or, when `thenText` is set, fails with that instead. Each
    // call is a process, so each one records itself as a NEW file, call-<n>,
    // rather than rewriting one counter file: under heavy load on Windows the
    // 429/502/503/504 case once read 1 try where 2 were expected, and passed on
    // every re-run. A counter rewritten by each process is the one step here
    // that another process can still be holding; a fresh file is not.
    const stub = [
      "#!/bin/bash",
      'n=$(( $(ls "$FAKE_STATE" | grep -c "^call-") + 1 )); : > "$FAKE_STATE/call-$n"',
      // FAKE_HANG: the first call never answers, like a registry that holds the
      // connection open; exec, so no bash parent sits between timeout and the
      // hang. FAKE_HANG=deaf also ignores TERM, which only the KILL ends: this
      // bash stays in place, so a call the KILL did not end leaves a
      // deaf-outlived marker once its sleep is over. The sleep gets no stdio,
      // so the orphan the KILL leaves behind cannot hold the pipe into tee open.
      'if [ "$n" -eq 1 ] && [ "${FAKE_HANG:-}" = deaf ]; then',
      '  trap "" TERM; sleep 60 </dev/null >/dev/null 2>&1; : > "$FAKE_STATE/deaf-outlived"; exit 1',
      "fi",
      'if [ "$n" -eq 1 ] && [ -n "${FAKE_HANG:-}" ]; then exec sleep 60; fi',
      `if [ "$n" -le ${failures} ]; then echo "$FAKE_FAILURE" >&2; exit 1; fi`,
      'if [ -n "$FAKE_THEN" ]; then echo "$FAKE_THEN" >&2; exit 1; fi',
      'echo "Successfully published io.github.YawLabs/mcp@1.0.17"',
      "",
    ].join("\n");
    writeFileSync(join(work, "mcp-publisher"), stub);
    chmodSync(join(work, "mcp-publisher"), 0o755);
    const body = [
      // The block relies on the script's `set -o pipefail`: without it the
      // pipeline into tee would report tee's exit code, never the publisher's.
      "set -o pipefail",
      STUB_HELPERS,
      'VERSION="1.0.17"',
      `WORKDIR="${shPath(work)}"`,
      'BIN_NAME="mcp-publisher"',
      // Records each wait instead of taking it.
      'sleep() { echo "SLEPT $1"; }',
      // The token check the retry repeats; records its arguments.
      'mcp_registry_ensure_token() { echo "ENSURE $*"; }',
      extra.preamble ?? "",
      timeLimit,
      block,
      'echo "CONTINUED"',
    ].join("\n");
    const r = runBash(body, dir, {
      FAKE_STATE: shPath(work),
      FAKE_FAILURE: failureText,
      FAKE_THEN: thenText,
      ...extra.env,
    });
    const tries = readdirSync(work).filter((f) => f.startsWith("call-")).length;
    return { ...r, tries, work };
  }

  it("publishes on the first attempt when the registry sees npm's document", () => {
    const r = run(0, "");
    expect(r.tries, r.out).toBe(1);
    expect(r.out).toContain("Successfully published");
    expect(r.out).toContain("INFO Published server.json to MCP registry");
    expect(r.out).toContain("CONTINUED");
  });

  it("retries the registry's npm-404 400 30 s, then 60 s later, and publishes once the far side catches up", () => {
    const r = run(2, NPM_404);
    expect(r.tries, r.out).toBe(3);
    expect(r.out).toContain(
      "WARN The MCP registry cannot fetch @yawlabs/mcp@1.0.17 from npm yet (attempt 1/4) -- retrying in 30s",
    );
    expect(r.out).toContain("(attempt 2/4) -- retrying in 60s");
    expect(r.out).toContain("SLEPT 30\n");
    expect(r.out).toContain("SLEPT 60\n");
    expect(r.out).not.toContain("SLEPT 90");
    expect(r.out).toContain("INFO Published server.json to MCP registry");
    expect(r.out).toContain("CONTINUED");
  });

  it("retries every other wording the live registry gives npm's transient failures", () => {
    // A 404 carrying this version, the validator's "Likely transient, retry
    // later" (429, 5xx, an inconclusive 404), and a request that got no
    // status at all. Before this, the 429, 5xx and inconclusive-404 shapes
    // failed the release at once.
    for (const text of TRANSIENT) {
      const r = run(1, text);
      expect(r.tries, `${text}: ${r.out}`).toBe(2);
      expect(r.out, text).toContain("(attempt 1/4) -- retrying in 30s");
      expect(r.out, text).toContain("INFO Published server.json to MCP registry");
    }
  });

  it("gives up after four attempts, 180 s of waiting, with the re-run -- not a fifth", () => {
    const r = run(99, NPM_404);
    expect(r.tries, r.out).toBe(4);
    expect(r.out).toContain("SLEPT 30\n");
    expect(r.out).toContain("SLEPT 60\n");
    expect(r.out).toContain("SLEPT 90\n");
    expect(r.out).not.toContain("SLEPT 120");
    expect(r.out).toContain(
      "FAIL The MCP registry still cannot fetch @yawlabs/mcp@1.0.17 from npm after 4 attempts over 180s",
    );
    expect(r.out).toContain("Re-run ./release.sh 1.0.17");
    expect(r.out).toContain("steps 1-2 repeat their gates and build, steps 3-4 skip what is done");
    expect(r.out).not.toContain("no-op");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("retries the registry's own 429, 502, 503 and 504 on the publish call", () => {
    // The 1.0.17 release met the 504 below, word for word, from the
    // registry's nginx gateway while its listing reads were timing out too.
    const gateway = (status: string, title: string) =>
      `Publishing to https://registry.modelcontextprotocol.io...\nError: publish failed: server returned status ${status}: <html>\n<head><title>${status} ${title}</title></head>\n<body>\n<center><h1>${status} ${title}</h1></center>\n<hr><center>nginx</center>\n</body>\n</html>`;
    const cases: [string, string][] = [
      ["504", "Gateway Time-out"],
      ["502", "Bad Gateway"],
      ["503", "Service Temporarily Unavailable"],
      ["429", "Too Many Requests"],
    ];
    for (const [status, title] of cases) {
      const r = run(1, gateway(status, title));
      expect(r.tries, `${status}: ${r.out}`).toBe(2);
      expect(r.out, status).toContain(
        `WARN The MCP registry answered HTTP ${status} itself -- busy or timing out, not a verdict (attempt 1/4) -- retrying in 30s`,
      );
      expect(r.out, status).toContain("SLEPT 30\n");
      // The token is re-checked before the retry, after the wait.
      expect(r.out, status).toMatch(/SLEPT 30\nENSURE 120 quiet\n/);
      expect(r.out, status).toContain("INFO Published server.json to MCP registry");
      expect(r.out, status).toContain("CONTINUED");
    }
  });

  it("reads a duplicate right after the registry's own timeout as this run's attempt having landed", () => {
    // The timed-out attempt was saved; the retry meets it as a duplicate.
    const r = run(
      1,
      "Error: publish failed: server returned status 504: <html><title>504 Gateway Time-out</title></html>",
      'Error: publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"Failed to publish server","errors":[{"message":"invalid version: cannot publish duplicate version"}]}',
    );
    expect(r.tries, r.out).toBe(2);
    expect(r.out).toContain(
      "INFO Published server.json to MCP registry: an attempt of this run that got no clear answer landed, and the registry refused the retry of io.github.YawLabs/mcp@1.0.17 as a duplicate",
    );
    expect(r.out).not.toContain("already holds");
    expect(r.out).not.toContain("FAIL");
    expect(r.out).toContain("CONTINUED");
  });

  it("retries an attempt whose connection dropped, in each of the client's wordings", () => {
    // mcp-publisher v1.7.9's own text, captured against a local registry that
    // closed the socket before answering, and one that cut the answer short.
    // The last two are Go quoting a malformed header line the server sent,
    // with and without a colon after the phrase: neither must pass for a
    // proxy's refusal.
    for (const text of [
      'Error: publish failed: error sending request: Post "http://127.0.0.1:58812/v0/publish": EOF',
      "Error: publish failed: error reading response: unexpected EOF",
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": net/http: HTTP/1.x transport connection broken: malformed MIME header line: X": Bad thing',
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": net/http: HTTP/1.x transport connection broken: malformed MIME header line: X": Bad: thing',
    ]) {
      const r = run(1, text);
      expect(r.tries, `${text}: ${r.out}`).toBe(2);
      expect(r.out, text).toContain(
        "WARN The MCP registry dropped the connection without an answer (attempt 1/4) -- retrying in 30s",
      );
      expect(r.out, text).toMatch(/SLEPT 30\nENSURE 120 quiet\n/);
      expect(r.out, text).toContain("INFO Published server.json to MCP registry");
    }
  });

  it("retries a registry it could not reach, and does not read a later duplicate as this run's", () => {
    // A connection mcp-publisher v1.7.9 reports as never opened cannot have
    // landed: a failed DNS lookup, a TLS handshake Go's default transport gave
    // up on after 10 s, and a proxy that refused the CONNECT tunnel (Go reports
    // only the proxy's reason phrase, or "unknown status code" when it gives
    // none, and nothing when it ends its status line at the code's space).
    // The TLS and proxy texts are the real binary's, captured against a local
    // listener that never answers the handshake and a local proxy that refused
    // CONNECT with "502 Bad Gateway", "502 Proxy Error", a bare "502", "502 "
    // and "505 HTTP Version Not Supported".
    for (const text of [
      'Error: publish failed: error sending request: Post "https://registry.modelcontextprotocol.io/v0/publish": dial tcp: lookup registry.modelcontextprotocol.io: no such host',
      'Error: publish failed: error sending request: Post "https://127.0.0.1:57912/v0/publish": net/http: TLS handshake timeout',
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": Bad Gateway',
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": Proxy Error',
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": unknown status code',
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": ',
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": HTTP Version Not Supported',
      'Error: publish failed: error sending request: Post "https://registry.example.com/v0/publish": Blocked by policy: category gambling',
    ]) {
      const r = run(
        1,
        text,
        'Error: publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"invalid version: cannot publish duplicate version"}',
      );
      expect(r.tries, `${text}: ${r.out}`).toBe(2);
      expect(r.out, text).toContain("WARN The MCP registry could not be reached (attempt 1/4) -- retrying in 30s");
      expect(r.out, text).toContain("INFO The MCP registry already holds io.github.YawLabs/mcp@1.0.17");
      expect(r.out, text).not.toContain("got no clear answer landed");
    }
  });

  it("does not read a duplicate after a 429 as this run's attempt having landed", () => {
    const r = run(
      1,
      'Error: publish failed: server returned status 429: {"title":"Too Many Requests","status":429}',
      'Error: publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"invalid version: cannot publish duplicate version"}',
    );
    expect(r.tries, r.out).toBe(2);
    expect(r.out).toContain("INFO The MCP registry already holds io.github.YawLabs/mcp@1.0.17");
    expect(r.out).not.toContain("got no clear answer landed");
  });

  it.skipIf(!hasCoreutilsTimeout)("stops an attempt that never answers, and retries it", () => {
    // 5 s, not 1: the attempt after the stopped one has to finish inside it
    // too, and a loaded machine can take longer than 1 s just to start it.
    const r = run(0, "", "", { env: { FAKE_HANG: "1", MCP_PUBLISH_TIMEOUT_S: "5" } });
    expect(r.tries, r.out).toBe(2);
    expect(r.out).toContain("mcp-publisher did not answer within 5s -- stopped it");
    expect(r.out).toContain("WARN The MCP registry did not answer within 5s (attempt 1/4) -- retrying in 30s");
    expect(r.out).toContain("INFO Published server.json to MCP registry");
    expect(r.out).not.toContain("coreutils one");
  });

  it.skipIf(!hasCoreutilsTimeout)("kills an attempt that ignores the stop signal, and retries it", () => {
    // Only the KILL after MCP_PUBLISH_KILL_AFTER_S ends this one: timeout(1)'s -k.
    // Without it, timeout(1) still returns 124 -- but only once the deaf
    // publisher's 60 s sleep ends, and that publisher then leaves its
    // deaf-outlived marker. No marker is what shows the KILL landed, with no
    // clock for a loaded machine to stretch.
    const r = run(0, "", "", {
      env: { FAKE_HANG: "deaf", MCP_PUBLISH_TIMEOUT_S: "5", MCP_PUBLISH_KILL_AFTER_S: "1" },
    });
    expect(existsSync(join(r.work, "deaf-outlived")), r.out).toBe(false);
    expect(r.tries, r.out).toBe(2);
    expect(r.out).toContain("WARN The MCP registry did not answer within 5s (attempt 1/4) -- retrying in 30s");
    expect(r.out).toContain("INFO Published server.json to MCP registry");
  });

  it("retries an attempt that only the KILL ended (137, as newer coreutils report it)", () => {
    // Git Bash's GNU timeout 8.32 exits 124 even after the KILL, so the deaf
    // publisher above never reaches this path there. This stand-in reports
    // coreutils 9.4 and returns 137 for the first attempt, as 9.4 does when
    // the KILL was needed, and runs the publisher after that.
    const r = run(0, "", "", {
      preamble: [
        "timeout() {",
        '  if [ "$1" = --version ]; then echo "timeout (GNU coreutils) 9.4"; return 0; fi',
        '  while case "$1" in -*) true ;; *) false ;; esac; do [ "$1" = -k ] && shift; shift; done',
        "  shift",
        '  if [ ! -e "$FAKE_STATE/killed-once" ]; then : > "$FAKE_STATE/killed-once"; return 137; fi',
        '  "$@"',
        "}",
      ].join("\n"),
    });
    expect(r.tries, r.out).toBe(1);
    expect(r.out).toContain("mcp-publisher did not answer within 90s -- stopped it");
    expect(r.out).toContain("WARN The MCP registry did not answer within 90s (attempt 1/4) -- retrying in 30s");
    expect(r.out).toContain("INFO Published server.json to MCP registry");
  });

  it("falls back to a 10 s KILL grace when MCP_PUBLISH_KILL_AFTER_S is not whole seconds above 0", () => {
    // 0 too: timeout(1) reads a KILL grace of 0 as never sending the KILL.
    for (const value of ["abc", "0"]) {
      const r = run(0, "", "", { env: { MCP_PUBLISH_KILL_AFTER_S: value } });
      expect(r.out, value).toContain(
        `WARN MCP_PUBLISH_KILL_AFTER_S='${value}' is not whole seconds above 0 -- using 10`,
      );
      expect(r.out, value).toContain("INFO Published server.json to MCP registry");
    }
  });

  it.skipIf(!hasCoreutilsTimeout)(
    "reads a duplicate after an attempt that never answered as that attempt having landed",
    () => {
      const r = run(
        0,
        "",
        'Error: publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"invalid version: cannot publish duplicate version"}',
        { env: { FAKE_HANG: "1", MCP_PUBLISH_TIMEOUT_S: "5" } },
      );
      expect(r.tries, r.out).toBe(2);
      expect(r.out).toContain("an attempt of this run that got no clear answer landed");
      expect(r.out).not.toContain("FAIL");
    },
  );

  it("runs unbounded, and says so, when no coreutils timeout is on PATH", () => {
    // Windows' own timeout.exe, asked for --version, prints this and exits 1.
    const r = run(0, "", "", {
      preamble: [
        'timeout() { echo "ERROR: Invalid value for timeout (/T) specified. Valid range is -1 to 99999."; return 1; }',
        "gtimeout() { return 127; }",
      ].join("\n"),
    });
    expect(r.tries, r.out).toBe(1);
    expect(r.out).toContain("WARN Neither timeout nor gtimeout on PATH is the coreutils one");
    expect(r.out).toContain("INFO Published server.json to MCP registry");
  });

  it("falls back to 90 s when MCP_PUBLISH_TIMEOUT_S is not whole seconds", () => {
    const r = run(0, "", "", { env: { MCP_PUBLISH_TIMEOUT_S: "90s" } });
    expect(r.out).toContain("WARN MCP_PUBLISH_TIMEOUT_S='90s' is not whole seconds -- using 90");
    expect(r.out).toContain("INFO Published server.json to MCP registry");
  });

  it("gives up on a registry that keeps timing out after four attempts, naming the status", () => {
    const r = run(
      99,
      "Error: publish failed: server returned status 504: <html><title>504 Gateway Time-out</title></html>",
    );
    expect(r.tries, r.out).toBe(4);
    expect(r.out).toContain("FAIL The MCP registry still answers HTTP 504 after 4 attempts over 180s");
    expect(r.out).toContain("Re-run ./release.sh 1.0.17");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("counts a duplicate version as done: the registry already holds it", () => {
    // The live registry's (v1.8.1) own bodies, not wrapped: its duplicate
    // check returns database.ErrInvalidVersion as-is, and an insert race
    // returns ErrAlreadyExists. Reachable when an earlier run registered the
    // version, or the listing probe above read a stale page. Each alternative
    // of the pattern is exercised on its own.
    const bodies = [
      'publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"Failed to publish server","errors":[{"message":"invalid version: cannot publish duplicate version"}]}',
      'publish failed: server returned status 400: {"title":"Bad Request","status":400,"detail":"Failed to publish server","errors":[{"message":"record already exists"}]}',
    ];
    for (const dup of bodies) {
      const r = run(99, dup);
      expect(r.tries, `${dup}: ${r.out}`).toBe(1);
      expect(r.out, dup).toContain(
        "INFO The MCP registry already holds io.github.YawLabs/mcp@1.0.17 (it refused a duplicate) -- nothing to publish",
      );
      expect(r.out, dup).not.toContain("Published server.json");
      expect(r.out, dup).not.toContain("FAIL");
      expect(r.out, dup).toContain("CONTINUED");
    }
  });

  it("fails at once, with the tool's own text, on anything else", () => {
    // None of these gets better by waiting: an expired login, the 422 schema
    // report, a mcpName mismatch, and a package the registry says does not
    // exist -- the last two ALSO 400s, which is why the retry needs the
    // transient wording and, for a 404, this version in it.
    const others = [
      'publish failed: server returned status 401: {"title":"Unauthorized","detail":"token expired"}',
      "Validation failed. Checking detailed validation errors...\nvalidation failed",
      wrap("NPM package ownership validation failed. Expected mcpName 'io.github.YawLabs/mcp', got 'other'"),
      wrap("NPM package '@yawlabs/mcp' not found (status: 404)"),
      // A 500 is a server error, not an overload signal, and a status that
      // merely starts with a retryable one is not that one.
      'Error: publish failed: server returned status 500: {"title":"Internal Server Error"}',
      'Error: publish failed: server returned status 5040: {"title":"not a real status"}',
      // The same missing-package 404 behind the preamble mcp-publisher prints
      // after v1.8.1, which names the version: a bare version match would
      // retry it, the validator's own "version '<v>'" does not.
      `Publishing io.github.YawLabs/mcp@1.0.17 to https://registry.modelcontextprotocol.io...\n${wrap("NPM package '@yawlabs/mcp' not found (status: 404)")}`,
    ];
    for (const text of others) {
      const r = run(99, text);
      expect(r.tries, `${text}: ${r.out}`).toBe(1);
      expect(r.out, text).toContain("FAIL mcp-publisher publish failed (exit 1)");
      expect(r.out, text).toContain(text.split("\n")[0]);
      expect(r.out, text).not.toContain("retrying");
      expect(r.out, text).not.toContain("SLEPT");
      expect(r.out, text).not.toContain("CONTINUED");
      expect(r.out, text).not.toContain("A 403 on publish");
    }
  });

  it("says what the namespace takes when the registry refuses the publish with a 403", () => {
    // The v1.8.1 registry's refusal, its advice trimmed.
    const r = run(
      99,
      'Error: publish failed: server returned status 403: {"title":"Forbidden","status":403,"detail":"You do not have permission to publish this server. You have permission to publish: io.github.jeffyaw/*. Attempting to publish: io.github.YawLabs/mcp."}',
    );
    expect(r.tries, r.out).toBe(1);
    expect(r.out).toContain("WARN A 403 on publish is the registry refusing the io.github.YawLabs namespace.");
    expect(r.out).toContain("a YawLabs org Owner whose token can read org roles");
    expect(r.out).toContain("FAIL mcp-publisher publish failed (exit 1)");
  });
});

describe("release.sh mcp-publisher calls", () => {
  // mcp-publisher waits for the registry's answer with no limit of its own, so
  // step 5 runs each call to it -- the login and every publish attempt --
  // through mcp_bounded. A call added or edited without it would hang the
  // release on a registry that never answers; the publish-retry harness stubs
  // the login out, so only this reads the call sites themselves.
  it("runs every mcp-publisher login and publish through mcp_bounded", () => {
    const calls = releaseSh
      .split("\n")
      .filter(
        (line) => !line.trimStart().startsWith("#") && /"\$\{WORKDIR\}\/\$\{BIN_NAME\}" (login|publish)\b/.test(line),
      );
    expect(calls.map((line) => /(login|publish)\b/.exec(line)?.[1])).toEqual(["login", "publish"]);
    for (const line of calls) {
      expect(line, "release.sh runs mcp-publisher without its time limit").toContain(
        'mcp_bounded "${WORKDIR}/${BIN_NAME}"',
      );
    }
  });
});

describe("release.sh mcp-publisher download and sha256 check", () => {
  // The check that refuses to run an unverified binary. The full run only
  // ever serves a matching digest, and its "ready (sha256 verified)" line
  // prints whenever nothing above it failed, so the refusal is pinned here.
  const block = extractBlock(
    '  TARBALL="mcp-publisher_${GOOS}_${GOARCH}.tar.gz"',
    '  info "mcp-publisher ${MCP_PUBLISHER_VERSION} ready (sha256 verified)"',
  );
  const goos = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const goarch = process.arch === "arm64" ? "arm64" : "amd64";
  const tarball = `mcp-publisher_${goos}_${goarch}.tar.gz`;
  const STUB = ["#!/bin/bash", 'echo "ran $*" >> "$FAKE_STATE/publisher.log"', ""].join("\n");
  // curl serves the two assets to its -o path, and nothing else. It logs its
  // arguments, and a `stall-tarball` / `stall-checksums` state file makes that
  // download answer 28, curl's exit code for a --max-time that ran out.
  const CURL = [
    "curl() {",
    '  local out="" prev="" a',
    '  echo "curl $*" >> "$FAKE_STATE/curl.log"',
    '  for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done',
    '  case "$*" in',
    "    *registry_*_checksums.txt*)",
    '      if [ -e "$FAKE_STATE/stall-checksums" ]; then return 28; fi',
    '      cp "$FAKE_FIXTURES/checksums.txt" "$out" ;;',
    "    *mcp-publisher_*.tar.gz*)",
    '      if [ -e "$FAKE_STATE/stall-tarball" ]; then return 28; fi',
    '      cp "$FAKE_FIXTURES/mcp-publisher.tar.gz" "$out" ;;',
    "    *) return 22 ;;",
    "  esac",
    "}",
  ].join("\n");

  function run(
    opts: { digest?: string; names?: string[]; stall?: "tarball" | "checksums" } = {},
  ): RunResult & { ran: string[]; curls: string[] } {
    const root = newTmp("release-dl-");
    const fixtures = join(root, "fixtures");
    const state = join(root, "state");
    mkdirSync(fixtures);
    mkdirSync(state);
    makePublisherFixture(fixtures, STUB, opts);
    if (opts.stall) writeFileSync(join(state, `stall-${opts.stall}`), "");
    const body = [
      "set -o pipefail",
      STUB_HELPERS,
      // A POSIX temp dir, as release.sh's own `mktemp -d` gives it: GNU tar
      // would read a "C:/..." WORKDIR as a remote host.
      "WORKDIR=$(mktemp -d)",
      `trap 'rm -rf "$WORKDIR"' EXIT`,
      `GOOS=${goos}`,
      `GOARCH=${goarch}`,
      'MCP_PUBLISHER_VERSION="v9.9.9"',
      'VERSION="1.0.2"',
      CURL,
      block,
      'echo "CONTINUED"',
    ].join("\n");
    const r = runBash(body, root, { FAKE_FIXTURES: shPath(fixtures), FAKE_STATE: shPath(state) });
    const logLines = (name: string) => {
      try {
        return readFileSync(join(state, name), "utf8").split("\n").filter(Boolean);
      } catch {
        // Never ran, which the refusal cases assert on.
        return [];
      }
    };
    return { ...r, ran: logLines("publisher.log"), curls: logLines("curl.log") };
  }

  it("extracts and runs the binary when its digest matches", () => {
    const r = run();
    expect(r.out).toContain("INFO mcp-publisher v9.9.9 ready (sha256 verified)");
    expect(r.ran).toEqual(["ran --help"]);
    expect(r.out).toContain("CONTINUED");
  });

  it("bounds both downloads, which run after the npm publish", () => {
    // Bare `curl -fsSL -o` waits for ever on a download that stalls, and by
    // this point the version is live on npm and not yet registered.
    const r = run();
    expect(r.curls).toHaveLength(2);
    for (const line of r.curls) {
      expect(line).toMatch(/--connect-timeout \d+/);
      expect(line).toMatch(/--max-time \d+/);
    }
  });

  it.each([
    ["tarball", `Could not download mcp-publisher v9.9.9 (${tarball}) from its GitHub release (curl exit 28`],
    ["checksums", "Could not download mcp-publisher v9.9.9's checksums file from its GitHub release (curl exit 28"],
  ] as const)("fails a %s download that runs out of time by naming the re-run, and runs nothing", (stall, message) => {
    const r = run({ stall });
    expect(r.out).toContain(`FAIL ${message}`);
    expect(r.out).toContain("npm already serves @yawlabs/mcp@1.0.2");
    expect(r.out).toContain("Re-run ./release.sh 1.0.2 once github.com answers");
    expect(r.ran).toEqual([]);
    expect(r.out).not.toContain("ready (sha256 verified)");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("refuses to run a tarball whose digest does not match", () => {
    const r = run({ digest: "0".repeat(64) });
    expect(r.out).toContain(`FAIL sha256 verification failed for ${tarball}`);
    expect(r.out).toContain("refusing to run an unverified binary");
    expect(r.ran).toEqual([]);
    expect(r.out).not.toContain("ready (sha256 verified)");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("refuses when the checksums file does not list this host's tarball", () => {
    // --ignore-missing skips listed files that are absent; a checksums file
    // that verifies nothing at all must still fail.
    const r = run({ names: ["mcp-publisher_plan9_mips.tar.gz"] });
    expect(r.out).toContain(`FAIL sha256 verification failed for ${tarball}`);
    expect(r.ran).toEqual([]);
    expect(r.out).not.toContain("CONTINUED");
  });
});

describe("release.sh final banner", () => {
  // The banner names a channel only when the final verification read it back.
  // It used to branch on the MCP registry alone, so both arms said "released
  // to npm" under a warning that npm does not serve the version -- reachable
  // on a resume where step 5 skips (the registry lists the version) and the
  // last read of npm's per-version document fails.
  const block = extractBlock('if [ -n "$NPM_FINAL_MANIFEST" ] && [ "$REGISTRY_FINAL" = true ]; then', "fi");
  const dir = newTmp("release-banner-");
  const banner = (manifest: string, registry: boolean) =>
    runBash(
      [
        'GREEN=""; YELLOW=""; NC=""',
        'VERSION="1.0.2"',
        `NPM_FINAL_MANIFEST='${manifest}'`,
        `REGISTRY_FINAL=${registry}`,
        block,
      ].join("\n"),
      dir,
    ).out.trim();
  const MANIFEST = '{"version":"1.0.2"}';

  it("says released to npm + MCP registry only when both were read back", () => {
    expect(banner(MANIFEST, true)).toBe("v1.0.2 released to npm + MCP registry.");
  });

  it("names npm alone when the registry did not confirm", () => {
    expect(banner(MANIFEST, false)).toBe(
      "v1.0.2 released to npm; the MCP registry did not confirm the listing (see above).",
    );
  });

  it("does not claim npm when the final npm read came back empty", () => {
    expect(banner("", true)).toBe(
      "v1.0.2 is listed on the MCP registry; npm did not confirm @yawlabs/mcp@1.0.2 on the final read (see above).",
    );
    expect(banner("", false)).toBe(
      "v1.0.2: neither npm nor the MCP registry confirmed the release on the final read (see above).",
    );
  });
});

// Step 3 heads CHANGELOG.md's Unreleased notes with the version in the bump
// commit. Until it did, that was a hand edit made before the release (so the
// behaviour-change gate read an empty section) or never made at all (so it
// read every earlier release's notes too).
describe("release.sh changelog retitle", () => {
  const helpers = extractBlock("# >>> changelog helpers", "# <<< changelog helpers");
  const retitle = extractBlock("# >>> changelog retitle", "# <<< changelog retitle");

  function retitleFile(text: string, mode = "write", version = "1.2.0"): RunResult & { after: string } {
    const dir = newTmp("release-retitle-");
    writeFileSync(join(dir, "CHANGELOG.md"), text);
    const r = runBash([helpers, `changelog_retitle ${mode} ${version}; echo "RC=$?"`].join("\n"), dir);
    return { ...r, after: readFileSync(join(dir, "CHANGELOG.md"), "utf8") };
  }

  it("retitles Unreleased to the version, keeps its suffix, and adds a fresh Unreleased above", () => {
    const r = retitleFile(
      "# Changelog\n\nIntro.\n\n## Unreleased -- the summary\n\nThe notes.\n\n## 1.1.10 -- older\n\nOld notes.\n",
    );
    expect(r.out).toContain("RC=0");
    expect(r.after).toBe(
      "# Changelog\n\nIntro.\n\n## Unreleased\n\n## 1.2.0 -- the summary\n\nThe notes.\n\n## 1.1.10 -- older\n\nOld notes.\n",
    );
  });

  it("retitles a bare Unreleased heading to a bare version heading", () => {
    const r = retitleFile("# Changelog\n\n## Unreleased\n\nThe notes.\n");
    expect(r.out).toContain("RC=0");
    expect(r.after).toBe("# Changelog\n\n## Unreleased\n\n## 1.2.0\n\nThe notes.\n");
  });

  it("keeps CRLF line endings", () => {
    const r = retitleFile("# Changelog\r\n\r\n## Unreleased -- s\r\n\r\nThe notes.\r\n");
    expect(r.after).toBe("# Changelog\r\n\r\n## Unreleased\r\n\r\n## 1.2.0 -- s\r\n\r\nThe notes.\r\n");
  });

  it("refuses an empty Unreleased section (exit 4) and leaves the file alone", () => {
    const text = "# Changelog\n\n## Unreleased -- s\n\n   \n\n## 1.1.10 -- older\n\nOld notes.\n";
    const r = retitleFile(text);
    expect(r.out).toContain("RC=4");
    expect(r.after).toBe(text);
    // The check mode answers the same, without writing.
    expect(retitleFile(text, "check").out).toContain("RC=4");
  });

  it("refuses a changelog whose first section is not Unreleased (exit 3)", () => {
    const text = "# Changelog\n\n## 1.1.10 -- older\n\nOld notes.\n\n## Unreleased\n\nx\n";
    const r = retitleFile(text);
    expect(r.out).toContain("RC=3");
    expect(r.after).toBe(text);
    // The offending first heading is printed, JSON-quoted, so the operator sees
    // the cause instead of a message that names a heading the file appears to have.
    expect(r.out).toContain('"## 1.1.10 -- older"');
  });

  it("prints the offending heading for a suffix the operator cannot see, so the exit-3 cause is visible", () => {
    // A trailing space is the case the message alone gets wrong: the file shows
    // `## Unreleased` and the old fail text named exactly that, with no cause.
    const r = retitleFile("# Changelog\n\n## Unreleased \n\nThe notes.\n");
    expect(r.out).toContain("RC=3");
    expect(r.out).toContain('"## Unreleased "');
  });

  it("refuses an Unreleased heading with any suffix but ` -- <summary>` (exit 3), the only ones a version heading is read back from", () => {
    // `## Unreleased (wip)` used to become `## 1.2.0 (wip)`, which
    // changelog_version_heading does not read as 1.2.0's heading: a resume
    // before the tag then read the fresh, empty Unreleased section and died.
    for (const heading of ["## Unreleased (wip)", "## Unreleased: s", "## Unreleased ", "## Unreleasedx"]) {
      const text = `# Changelog\n\n${heading}\n\nThe notes.\n`;
      const r = retitleFile(text);
      expect(r.out, heading).toContain("RC=3");
      expect(r.after, heading).toBe(text);
      expect(retitleFile(text, "check").out, heading).toContain("RC=3");
    }
    // The notes reader takes the same two spellings and no other.
    const notesOf = (heading: string) => {
      const dir = newTmp("release-notes-heading-");
      writeFileSync(join(dir, "CHANGELOG.md"), `# Changelog\n\n${heading}\n\nThe notes.\n`);
      return runBash([helpers, "echo \"BODY=[$(changelog_notes_body 1.2.0 | tr '\\n' '|')]\""].join("\n"), dir).out;
    };
    expect(notesOf("## Unreleased")).toContain("BODY=[|The notes.|]");
    expect(notesOf("## unreleased -- s")).toContain("BODY=[|The notes.|]");
    expect(notesOf("## Unreleased (wip)")).toContain("BODY=[]");
  });

  it("skips a ## line inside a code fence when finding the first section", () => {
    const text = "# Changelog\n\n```\n## 1.0.0 example\n```\n\n## Unreleased\n\nThe notes.\n";
    const r = retitleFile(text);
    expect(r.out).toContain("RC=0");
    expect(r.after).toBe("# Changelog\n\n```\n## 1.0.0 example\n```\n\n## Unreleased\n\n## 1.2.0\n\nThe notes.\n");
  });

  // A fence closes only on a bare line of the opener's character that is at
  // least as long. Each case puts one inner marker inside a ```` fence, right
  // before `## not a heading`, and that marker breaks exactly one clause of the
  // rule. Without that clause the marker closes the fence, the fenced heading
  // ends the section, and the off switch below the fence drops out of the body.
  for (const { clause, inner } of [
    { clause: "length: a shorter ``` does not close it", inner: "```" },
    { clause: "character: a ~~~~ does not close it", inner: "~~~~" },
    { clause: "bare line: a ````text does not close it", inner: "````text" },
  ]) {
    it(`keeps a four-backtick fence open in the notes body (${clause})`, () => {
      const changelog = (heading: string) =>
        [
          "# Changelog",
          "",
          heading,
          "",
          "````",
          inner,
          "## not a heading",
          "````",
          "",
          "Set YAW_MCP_NEW_THING=0 to disable it.",
          "",
          "## 1.1.0",
          "",
          "Old.",
          "",
        ].join("\n");
      const want = `BODY=[|\`\`\`\`|${inner}|## not a heading|\`\`\`\`||Set YAW_MCP_NEW_THING=0 to disable it.||]`;
      for (const heading of ["## Unreleased", "## 1.2.0 -- summary"]) {
        const dir = newTmp("release-fence-close-");
        writeFileSync(join(dir, "CHANGELOG.md"), changelog(heading));
        const r = runBash([helpers, "echo \"BODY=[$(changelog_notes_body 1.2.0 | tr '\\n' '|')]\""].join("\n"), dir);
        expect(r.out, heading).toContain(want);
      }
    });
  }

  it("refuses a code fence that never closes (exit 5) rather than reporting a missing Unreleased", () => {
    // Without its own code the unclosed fence read every later heading as
    // fenced and exited 3, which told the operator Unreleased was missing.
    const text = "# Changelog\n\n```\n## 1.0.0 example\n\n## Unreleased\n\nThe notes.\n";
    const r = retitleFile(text);
    expect(r.out).toContain("RC=5");
    expect(r.after).toBe(text);
    expect(retitleFile(text, "check").out).toContain("RC=5");
  });

  it("check mode passes a changelog with notes and writes nothing", () => {
    const text = "# Changelog\n\n## Unreleased\n\nThe notes.\n";
    const r = retitleFile(text, "check");
    expect(r.out).toContain("RC=0");
    expect(r.after).toBe(text);
  });

  it("finds a bare version heading in a CRLF changelog, and reads that section's notes", () => {
    // The awk helpers compared `$0 == "## 1.2.0"` exactly, and on a CRLF file
    // awk sees `## 1.2.0\r`: the heading read as absent, so the notes body
    // fell back to the (empty) Unreleased section.
    const dir = newTmp("release-crlf-helpers-");
    writeFileSync(
      join(dir, "CHANGELOG.md"),
      "# Changelog\r\n\r\n## Unreleased\r\n\r\n## 1.2.0\r\n\r\nThe notes.\r\n\r\n## 1.1.0\r\n\r\nOld.\r\n",
    );
    const r = runBash(
      [
        CR_KEEPING_AWK,
        helpers,
        'changelog_version_heading 1.2.0; echo "HEADING=$?"',
        "echo \"BODY=[$(changelog_notes_body 1.2.0 | tr '\\n' '|')]\"",
      ].join("\n"),
      dir,
    );
    expect(r.out).toContain("HEADING=0");
    expect(r.out).toContain("BODY=[|The notes.||]");
  });

  it("reads a CRLF Unreleased section without its carriage returns", () => {
    const dir = newTmp("release-crlf-unreleased-");
    writeFileSync(
      join(dir, "CHANGELOG.md"),
      "# Changelog\r\n\r\n## Unreleased\r\n\r\nThe notes.\r\n\r\n## 1.1.0\r\n\r\nOld.\r\n",
    );
    const r = runBash(
      [CR_KEEPING_AWK, helpers, "echo \"BODY=[$(changelog_notes_body 1.2.0 | tr '\\n' '|')]\""].join("\n"),
      dir,
    );
    expect(r.out).toContain("BODY=[|The notes.||]");
  });

  it("reads past a fenced `## ` line to the end of the section, where the retitle ends it", () => {
    // The behaviour-change gate greps this body for the off switch. Ending the
    // section at a `## ` line inside a code fence hid everything below the
    // fence, and the gate reported a documented switch as absent.
    const notes = (heading: string, fence: string) =>
      [
        "# Changelog",
        "",
        heading,
        "",
        fence,
        "## not a heading",
        fence,
        "",
        "Set `YAW_MCP_NEW_THING=0` to disable it.",
        "",
        "## 1.1.0",
        "",
        "Old.",
        "",
      ].join("\n");
    const body = (text: string) => {
      const dir = newTmp("release-fenced-notes-");
      writeFileSync(join(dir, "CHANGELOG.md"), text);
      return runBash(
        [
          helpers,
          'changelog_version_heading 1.2.0; echo "HEADING=$?"',
          "echo \"BODY=[$(changelog_notes_body 1.2.0 | tr '\\n' '|')]\"",
        ].join("\n"),
        dir,
      ).out;
    };
    for (const fence of ["```", "~~~~", "   ```"]) {
      const want = `BODY=[|${fence}|## not a heading|${fence}||Set \`YAW_MCP_NEW_THING=0\` to disable it.||]`;
      expect(body(notes("## Unreleased", fence)), fence).toContain(want);
      expect(body(notes("## 1.2.0 -- summary", fence)), fence).toContain(want);
    }
    // A version heading that is only an example inside a fence is not one.
    const fencedOnly = "# Changelog\n\n## Unreleased\n\n```\n## 1.2.0\n```\n\nThe notes.\n\n## 1.1.0\n\nOld.\n";
    const out = body(fencedOnly);
    expect(out).toContain("HEADING=1");
    expect(out).toContain("BODY=[|```|## 1.2.0|```||The notes.||]");
  });

  // Step 3's block, in a repo, so the tag check is real. `pkg` commits a
  // package.json at that version in the base commit, titled `subject` (default
  // "base"; "v1.2.0" is this script's own bump commit); `onTop` adds an
  // unrelated commit after it; `pkgDirty` then rewrites package.json
  // uncommitted (the bump is not).
  function step3(opts: {
    changelog: string;
    tag: boolean;
    pkg?: string;
    subject?: string;
    onTop?: boolean;
    pkgDirty?: string;
  }): RunResult & { after: string } {
    const repo = newTmp("release-retitle-step3-");
    git(repo, ["init", "-q", "-b", "main"]);
    writeFileSync(join(repo, "CHANGELOG.md"), opts.changelog);
    git(repo, ["add", "CHANGELOG.md"]);
    if (opts.pkg !== undefined) {
      writeFileSync(join(repo, "package.json"), `${JSON.stringify({ version: opts.pkg })}\n`);
      git(repo, ["add", "package.json"]);
    }
    git(repo, ["commit", "-q", "-m", opts.subject ?? "base"]);
    if (opts.onTop) {
      writeFileSync(join(repo, "other.txt"), "x\n");
      git(repo, ["add", "other.txt"]);
      git(repo, ["commit", "-q", "-m", "docs: unrelated"]);
    }
    if (opts.pkgDirty !== undefined) {
      writeFileSync(join(repo, "package.json"), `${JSON.stringify({ version: opts.pkgDirty })}\n`);
    }
    if (opts.tag) {
      git(repo, ["tag", "-a", "v1.2.0", "-m", "v1.2.0"]);
    }
    const r = runOutside(repo, [STUB_HELPERS, helpers, 'VERSION="1.2.0"', retitle, 'echo "CONTINUED"'].join("\n"));
    return { ...r, after: readFileSync(join(repo, "CHANGELOG.md"), "utf8") };
  }

  it("step 3 does not retitle when the bump commit is already made with no tag, since that would be a second commit", () => {
    // A `v1.2.0` bump commit from a release.sh that predates the retitle:
    // HEAD's package.json reads the version, CHANGELOG.md still says
    // Unreleased. Also with a commit on top of it.
    const text = "# Changelog\n\n## Unreleased -- s\n\nThe notes.\n";
    const warning =
      "WARN CHANGELOG.md has no ## 1.2.0 heading, but the v1.2.0 bump commit is already made (HEAD's package.json reads 1.2.0) -- not retitling";
    for (const onTop of [false, true]) {
      const r = step3({ changelog: text, tag: false, pkg: "1.2.0", subject: "v1.2.0", onTop });
      expect(r.out).toContain(warning);
      expect(r.out).toContain("CONTINUED");
      expect(r.after).toBe(text);
    }
  });

  it("step 3 still retitles when package.json is bumped but not committed, or committed at another version", () => {
    const text = "# Changelog\n\n## Unreleased -- s\n\nThe notes.\n";
    const retitled = "# Changelog\n\n## Unreleased\n\n## 1.2.0 -- s\n\nThe notes.\n";
    const uncommitted = step3({ changelog: text, tag: false, pkg: "1.1.0", pkgDirty: "1.2.0" });
    expect(uncommitted.out).toContain("INFO CHANGELOG.md: ## Unreleased retitled ## 1.2.0");
    expect(uncommitted.after).toBe(retitled);
    const other = step3({ changelog: text, tag: false, pkg: "1.1.0", subject: "v1.1.0" });
    expect(other.out).toContain("INFO CHANGELOG.md: ## Unreleased retitled ## 1.2.0");
    expect(other.after).toBe(retitled);
    // A `v1.2.0` subject over a package.json at 1.1.0: only HEAD's version
    // compare tells this apart from the bump commit.
    const subjectOnly = step3({ changelog: text, tag: false, pkg: "1.1.0", subject: "v1.2.0" });
    expect(subjectOnly.out).toContain("INFO CHANGELOG.md: ## Unreleased retitled ## 1.2.0");
    expect(subjectOnly.after).toBe(retitled);
  });

  it("step 3 still retitles a bump committed under another subject, such as a merged release PR", () => {
    // No `v1.2.0` commit exists yet, so the retitle's commit is the release's
    // only one: skipping it would tag a CHANGELOG.md still headed Unreleased.
    const text = "# Changelog\n\n## Unreleased -- s\n\nThe notes.\n";
    const r = step3({ changelog: text, tag: false, pkg: "1.2.0", subject: "chore: release 1.2.0" });
    expect(r.out).toContain("INFO CHANGELOG.md: ## Unreleased retitled ## 1.2.0");
    expect(r.out).not.toContain("not retitling");
    expect(r.after).toBe("# Changelog\n\n## Unreleased\n\n## 1.2.0 -- s\n\nThe notes.\n");
  });

  it("step 3 retitles when there is no version heading and no tag", () => {
    const r = step3({ changelog: "# Changelog\n\n## Unreleased -- s\n\nThe notes.\n", tag: false });
    expect(r.out).toContain("INFO CHANGELOG.md: ## Unreleased retitled ## 1.2.0, fresh ## Unreleased added above it");
    expect(r.out).toContain("CONTINUED");
    expect(r.after).toBe("# Changelog\n\n## Unreleased\n\n## 1.2.0 -- s\n\nThe notes.\n");
  });

  it("step 3 leaves an existing version heading alone, so a resume does not retitle twice", () => {
    const text = "# Changelog\n\n## Unreleased\n\n## 1.2.0 -- s\n\nThe notes.\n";
    const r = step3({ changelog: text, tag: false });
    expect(r.out).toContain("INFO CHANGELOG.md already has a ## 1.2.0 heading");
    expect(r.after).toBe(text);
  });

  it("step 3 does not retitle once the tag exists, since that would put a commit on top of it", () => {
    const text = "# Changelog\n\n## Unreleased -- s\n\nThe notes.\n";
    const r = step3({ changelog: text, tag: true });
    expect(r.out).toContain("WARN CHANGELOG.md has no ## 1.2.0 heading, but tag v1.2.0 already exists");
    expect(r.out).toContain("CONTINUED");
    expect(r.after).toBe(text);
  });

  it("step 3 fails, before the commit, on an Unreleased section emptied since the pre-flight", () => {
    const r = step3({ changelog: "# Changelog\n\n## Unreleased\n\n## 1.1.10\n\nOld.\n", tag: false });
    expect(r.out).toContain("FAIL CHANGELOG.md's Unreleased section is empty now");
    expect(r.out).not.toContain("CONTINUED");
    expect(r.status).toBe(1);
  });
});

// The behaviour-change gate: a default that changes without an opt-in is the
// one release hazard nothing in the diff can reveal, so the only check is a
// human answering out loud. Both defects below were found by an adversarial
// review AFTER the gate shipped, and both made it answer itself.
describe("release.sh behaviour-change gate (fixture run)", () => {
  const block = extractBlock(
    '  read -p "Behaviour change with no opt-in? (y/N) " -r BEHAVIOUR_REPLY || BEHAVIOUR_REPLY=""',
    "  fi",
  );
  // The gate reads its section through these.
  const helpers = extractBlock("# >>> changelog helpers", "# <<< changelog helpers");
  const dir = newTmp("release-behaviour-");

  // A CHANGELOG shaped like the real one: an Unreleased section naming this
  // release's switch, and an older section naming a different one.
  const CHANGELOG = [
    "# Changelog",
    "",
    "## Unreleased -- something",
    "",
    "Set `YAW_MCP_NEW_THING=0` to disable it.",
    "",
    "## 0.79.0 -- older",
    "",
    "Set `YAW_MCP_OLD_THING=0` to disable it.",
    "",
  ].join("\n");

  function run(answers: string[], changelog = CHANGELOG, prelude = ""): RunResult {
    writeFileSync(join(dir, "CHANGELOG.md"), changelog);
    const body = [
      prelude,
      STUB_HELPERS,
      helpers,
      'VERSION="0.81.0"',
      "CYAN=''",
      "NC=''",
      block,
      'echo "CONTINUED"',
    ].join("\n");
    const file = join(dir, "behaviour-harness.sh");
    writeFileSync(file, body);
    const r = spawnSync("bash", [file], {
      cwd: dir,
      encoding: "utf8",
      input: `${answers.join("\n")}\n`,
      env: { ...baseEnv(), NO_COLOR: "1" },
    });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  it("passes straight through when nothing changes for an existing user", () => {
    expect(run(["n"]).out).toContain("CONTINUED");
  });

  it("accepts a documented switch and continues", () => {
    const r = run(["y", "YAW_MCP_NEW_THING"]);
    expect(r.out).toContain("found in the Unreleased section");
    expect(r.out).toContain("CONTINUED");
    expect(r.status).toBe(0);
  });

  it("does not answer itself when the operator types 'yes' rather than 'y'", () => {
    // The original read used -n 1, so "yes" left "es" in the buffer for the
    // NEXT read to swallow as the off-switch name -- and "es" matches almost
    // any CHANGELOG as a substring, so the gate passed itself. A normal answer
    // defeated the check.
    const r = run(["yes", "YAW_MCP_NEW_THING"]);
    expect(r.out).toContain("found in the Unreleased section");
    expect(r.out).not.toContain("'es'");
    expect(r.out).toContain("CONTINUED");
  });

  it("treats a FLAG-shaped switch as a pattern, not as a grep option", () => {
    // Without -e, `grep -qF "--no-cap"` exits 2 with "unknown option" and the
    // 2>/dev/null hid it, so the operator was told the name was absent from a
    // file that contained it. Here it is genuinely absent, so the abort is
    // correct -- what matters is that grep did not error.
    const r = run(["y", "--no-such-flag"]);
    expect(r.out).toContain("does not appear");
    expect(r.out).not.toContain("unknown option");
    expect(r.out).not.toContain("Usage: grep");
    expect(r.out).not.toContain("CONTINUED");
    // The gate refusing is not the operator declining: a wrapper reading the
    // exit code must not take this abort for a release.
    expect(r.status).toBe(1);
  });

  it("accepts a flag-shaped switch that IS documented", () => {
    writeFileSync(join(dir, "CHANGELOG.md"), CHANGELOG.replace("YAW_MCP_NEW_THING=0", "--no-new-thing"));
    const body = [STUB_HELPERS, helpers, 'VERSION="0.81.0"', "CYAN=''", "NC=''", block, 'echo "CONTINUED"'].join("\n");
    const file = join(dir, "behaviour-harness-flag.sh");
    writeFileSync(file, body);
    const r = spawnSync("bash", [file], {
      cwd: dir,
      encoding: "utf8",
      input: "y\n--no-new-thing\n",
      env: { ...baseEnv(), NO_COLOR: "1" },
    });
    expect(`${r.stdout ?? ""}${r.stderr ?? ""}`).toContain("CONTINUED");
  });

  it("refuses a switch documented only in an OLDER release", () => {
    // The gate exists to assert THIS release documents the way back. An
    // unscoped grep was satisfied by a name mentioned three releases ago.
    const r = run(["y", "YAW_MCP_OLD_THING"]);
    expect(r.out).toContain("does not appear");
    expect(r.out).not.toContain("CONTINUED");
    expect(r.status).toBe(1);
  });

  // What step 3's retitle leaves, and what a resume that has the bump commit
  // but no tag yet (so it is asked again) reads: the notes under the version,
  // and an empty Unreleased above them.
  const RETITLED = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "## 0.81.0 -- something",
    "",
    "Set `YAW_MCP_NEW_THING=0` to disable it.",
    "",
    "## 0.79.0 -- older",
    "",
    "Set `YAW_MCP_OLD_THING=0` to disable it.",
    "",
  ].join("\n");

  it("on a resume after the retitle, reads the version's section, not the empty Unreleased one", () => {
    const r = run(["y", "YAW_MCP_NEW_THING"], RETITLED);
    expect(r.out).toContain("found in the ## 0.81.0 section");
    expect(r.out).toContain("CONTINUED");
    expect(r.status).toBe(0);
    // Still scoped: an older release's switch does not pass it.
    const old = run(["y", "YAW_MCP_OLD_THING"], RETITLED);
    expect(old.out).toContain("does not appear in CHANGELOG.md's ## 0.81.0 section");
    expect(old.out).not.toContain("CONTINUED");
    expect(old.status).toBe(1);
    // Only this version's heading switches the section: 0.81.0 is not 0.81.01.
    const other = run(["y", "YAW_MCP_NEW_THING"], RETITLED.replace("## 0.81.0 --", "## 0.81.01 --"));
    expect(other.out).toContain("does not appear in CHANGELOG.md's Unreleased section");
    expect(other.status).toBe(1);
  });

  it("reads a bare version heading's section in a CRLF changelog", () => {
    // A bare `## 0.81.0` (no ` -- summary`) on CRLF was `## 0.81.0\r` to the
    // awk helpers, so the gate read the empty Unreleased section instead.
    const crlf = RETITLED.replace("## 0.81.0 -- something", "## 0.81.0").split("\n").join("\r\n");
    const r = run(["y", "YAW_MCP_NEW_THING"], crlf, CR_KEEPING_AWK);
    expect(r.out).toContain("found in the ## 0.81.0 section");
    expect(r.out).toContain("CONTINUED");
    expect(r.status).toBe(0);
  });

  it("refuses a blank switch", () => {
    const r = run(["y", "   "]);
    expect(r.out).toContain("documented way back");
    expect(r.out).not.toContain("CONTINUED");
    expect(r.status).toBe(1);
  });

  it("trims surrounding whitespace off the switch", () => {
    const r = run(["y", "  YAW_MCP_NEW_THING  "]);
    expect(r.out).toContain("found in the Unreleased section");
    expect(r.out).toContain("CONTINUED");
  });

  it("the gate's two aborts print no failure banner either, while a real failure still does", () => {
    // The ABORTED marker was added to every refusal site at once, but the
    // non-interactive describe pins only the stdin brake. A gate abort is a
    // refusal a wrapper reads the exit code of: it gets the gate's own
    // "Aborted:" line and exit 1, never "[x] Release failed".
    writeFileSync(join(dir, "CHANGELOG.md"), CHANGELOG);
    const trapBlock = extractBlock('WORKDIR=""', "trap cleanup EXIT");
    const body = (extra: string[]): string =>
      [
        "set -Eeuo pipefail",
        trapBlock,
        STUB_HELPERS,
        helpers,
        'VERSION="0.81.0"',
        "CYAN=''; YELLOW=''; NC=''",
        ...extra,
        block,
        'echo "CONTINUED"',
      ].join("\n");
    const runHarness = (name: string, script: string, input: string, env: Record<string, string> = {}): RunResult => {
      const file = join(dir, name);
      writeFileSync(file, script);
      const r = spawnSync("bash", [file], {
        cwd: dir,
        encoding: "utf8",
        input,
        env: { ...baseEnv(), NO_COLOR: "1", ...env },
      });
      return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
    };

    const blank = runHarness("gate-blank-abort.sh", body([]), "y\n   \n");
    expect(blank.out).toContain("Aborted: a default-on behaviour change ships with a documented way back");
    expect(blank.out).not.toContain("Release failed");
    expect(blank.status).toBe(1);

    const undocumented = runHarness("gate-undocumented-abort.sh", body([]), "y\n--no-such-switch\n");
    expect(undocumented.out).toContain("does not appear in CHANGELOG.md's Unreleased section");
    expect(undocumented.out).not.toContain("Release failed");
    expect(undocumented.status).toBe(1);

    // Positive control: a plain exit 1 under the same harness still gets the
    // banner, so the assertions above are not passing on a banner that could
    // never print.
    const failed = runHarness("gate-force-fail.sh", body(['if [ "${FORCE_FAIL:-}" = "1" ]; then exit 1; fi']), "y\n", {
      FORCE_FAIL: "1",
    });
    expect(failed.out).toContain("Release failed at line unknown (exit code 1)");
    expect(failed.status).toBe(1);
  });
});

// Git for every case below that runs real git: an empty global config, no
// system config, and XDG_CONFIG_HOME pointed at the same empty home, because
// GIT_CONFIG_GLOBAL does not replace the default git/ignore and git/attributes
// under it (measured: a user git/ignore matching *.txt made a fixture's
// `git add unrelated.txt` fail). With baseEnv() dropping the caller's GIT_*
// variables as well, the operator's commit signing, hooks, autocrlf,
// excludes, repository and index cannot reach these repos.
const gitHome = newTmp("release-gitcfg-");
writeFileSync(join(gitHome, "config"), "");
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: join(gitHome, "config"),
  GIT_CONFIG_NOSYSTEM: "1",
  XDG_CONFIG_HOME: gitHome,
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(dir: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...baseEnv(), ...GIT_ENV } });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  }
  return r.stdout;
}

/** Run a bash body with cwd `dir` from a harness file OUTSIDE it, so the harness can never show up as a change there. */
function runOutside(dir: string, body: string, env: Record<string, string> = {}): RunResult {
  const file = join(newTmp("release-harness-"), "harness.sh");
  writeFileSync(file, body);
  const r = spawnSync("bash", [file], {
    cwd: dir,
    encoding: "utf8",
    env: { ...baseEnv(), NO_COLOR: "1", ...GIT_ENV, ...env },
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Forward slashes, so a Windows temp path can sit inside a bash string. */
function shPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * mcp-publisher's release assets, as step 5 downloads them, written into
 * `dir`: mcp-publisher.tar.gz holding `stub` under the member name release.sh
 * extracts on this platform, and checksums.txt listing a digest -- the
 * tarball's real sha256 unless `digest` says otherwise -- for each of
 * `names` (default: every platform's tarball name). MSYS treats `x` and
 * `x.exe` as one file, so one tarball cannot usefully carry both. tar runs
 * under bash with relative paths, as release.sh's does: GNU tar reads
 * "C:/..." as a remote host.
 */
function makePublisherFixture(dir: string, stub: string, opts: { digest?: string; names?: string[] } = {}): void {
  const stage = join(dir, "stage");
  mkdirSync(stage, { recursive: true });
  const member = process.platform === "win32" ? "mcp-publisher.exe" : "mcp-publisher";
  writeFileSync(join(stage, member), stub);
  chmodSync(join(stage, member), 0o755);
  const tar = spawnSync("bash", ["-c", `tar -czf mcp-publisher.tar.gz -C stage ${member}`], {
    cwd: dir,
    encoding: "utf8",
  });
  if (tar.status !== 0) {
    throw new Error(`building the mcp-publisher fixture failed: ${tar.stderr}`);
  }
  const real = createHash("sha256")
    .update(readFileSync(join(dir, "mcp-publisher.tar.gz")))
    .digest("hex");
  const names =
    opts.names ??
    ["linux", "darwin", "windows"].flatMap((os) =>
      ["amd64", "arm64"].map((arch) => `mcp-publisher_${os}_${arch}.tar.gz`),
    );
  writeFileSync(join(dir, "checksums.txt"), names.map((n) => `${opts.digest ?? real}  ${n}\n`).join(""));
}

// ---------------------------------------------------------------------------
// THE OAM FLOOR GATE
// ---------------------------------------------------------------------------
//
// Until 1.0.11 this file's second half drove release.sh's own floor MOVE: a
// pre-flight that read GitHub's latest oam release, a rewrite of the constant,
// its ratchet and a changelog block, a commit ahead of step 1, and a sync
// guard that carried a re-run over that commit. All of it is gone from the
// script -- the floor is now the last release `npm run verify:oam-floor`
// passed on, and only that script's --raise moves it (its own tests are in
// verify-oam-floor.test.ts). What release.sh keeps is a GATE: step 1 runs
// the verifier and fails the release on its FAIL line. These cases pin that
// the gate is wired where the comments say, that the move really is gone,
// and -- through the stubbed full run -- that the gate's verdict decides the
// release. Every case is hermetic: npm, curl and gh are stub scripts, and the
// full run's origin is a local bare repo.

describe("release.sh oam floor gate placement", () => {
  const lines = releaseSh.split("\n");
  const at = (l: string) => {
    const i = lines.indexOf(l);
    if (i === -1) {
      throw new Error(`release.sh anchor not found: ${JSON.stringify(l)}`);
    }
    return i;
  };

  it("runs inside step 1, after the prompts, between the type check and the tests", () => {
    // The order is load-bearing: the gate has to sit after the confirm prompt
    // (so a declined release spawns nothing) and before the test suite (the
    // slowest gate, so a missing oam is reported in seconds, not minutes) --
    // and inside step 1, so it runs before the bump, the tag and the push.
    const order = [
      at('if [ "$SKIP_CONFIRM" != "true" ] && [ "$RESUME_PROVEN" != "true" ]; then'),
      at('step 1 "Lint + typecheck + tests + oam floor"'),
      at(`run_npm_check "Type check" typecheck 'error TS[0-9]' '' 'node node_modules/typescript/bin/tsc --noEmit'`),
      at("# >>> oam floor gate"),
      at(`  run_npm_check "oam floor" verify:oam-floor '^\\[verify:oam-floor\\] FAIL' '^\\[verify:oam-floor\\] OK'`),
      at("# <<< oam floor gate"),
      at(
        `run_npm_check "Tests" test 'Test Files +[0-9]+ failed|Tests +[0-9]+ failed|Errors +[0-9]+ error' 'Test Files +[0-9]+ passed'`,
      ),
      at('step 2 "Build"'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("anchors on the exact OK / FAIL lines the verifier prints", () => {
    // The verifier's TAG is the contract between the two files: a reworded
    // line on either side would leave run_npm_check matching nothing, and a
    // matched nothing is a passed gate (fail_re misses) or a tolerated ARM64
    // segfault (done_re misses -> not tolerated, which is the safe direction,
    // but still not what the comment promises).
    const verifier = readFileSync(join(repoRoot, "scripts", "verify-oam-floor.mjs"), "utf8");
    expect(verifier).toContain('export const TAG = "[verify:oam-floor]";');
    expect(verifier).toContain("`${TAG} OK -- ");
    expect(verifier).toContain("`${TAG} FAIL -- ");
    expect(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).scripts["verify:oam-floor"]).toBe(
      "node scripts/verify-oam-floor.mjs",
    );
  });

  it("no longer reads GitHub's release feed, moves the floor, or commits ahead of step 1", () => {
    // The whole reason for the change: every one of these was how release.sh
    // moved MIN_OAM_VERSION to a release nothing had verified.
    expect(releaseSh).not.toContain("api.github.com/repos/YawLabs/oam");
    expect(releaseSh).not.toContain("fix(oam): move the floor to");
    expect(releaseSh).not.toContain("MIN_OAM_VERSION = ");
    expect(releaseSh).not.toContain("oam_floor_rewrite");
    expect(releaseSh).not.toContain("oam_floor_commits_only");
    expect(releaseSh).not.toContain("ALLOW_STALE_OAM_FLOOR");
    // ...and nothing between the confirm prompt and step 1 commits anything:
    // the only `git commit` left is step 3's bump.
    // The subcommand, not the word: the stale-tag guard's `merge-base
    // --is-ancestor "refs/tags/<t>^{commit}"` is a read, not a commit.
    const commits = releaseSh.split("\n").filter((l) => /^\s*(MSYS_NO_PATHCONV=1 )?git (-c \S+ )*commit\b/.test(l));
    expect(commits).toHaveLength(1);
    expect(commits[0]).toContain('"v${VERSION}"');
  });

  it("documents the skip as a last resort that ships an unverified floor", () => {
    expect(releaseSh).toContain("#   SKIP_OAM_FLOOR_VERIFY=1          DISABLES THE OAM FLOOR GATE");
    expect(releaseSh).toContain("ships re-verified by nobody");
  });
});

describe("release.sh client matrix gate placement", () => {
  const lines = releaseSh.split("\n");
  const at = (l: string) => {
    const i = lines.indexOf(l);
    if (i === -1) {
      throw new Error(`release.sh anchor not found: ${JSON.stringify(l)}`);
    }
    return i;
  };

  it("runs inside step 2, after the build and before step 3's bump", () => {
    // After the build because it runs dist/; before step 3 because that step
    // commits, tags and pushes, and a broken install must stop the release
    // while nothing has left the machine.
    const order = [
      at('step 2 "Build"'),
      at('info "Build complete"'),
      at("# >>> client matrix gate"),
      at(`  run_npm_check "Client matrix" verify:clients '^\\[verify:clients\\] FAIL' '^\\[verify:clients\\] OK'`),
      at("# <<< client matrix gate"),
      at('step 3 "Bump version to $VERSION, commit, tag, and push"'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("anchors on the exact OK / FAIL lines the verifier prints", () => {
    const verifier = readFileSync(join(repoRoot, "scripts", "verify-clients.mjs"), "utf8");
    expect(verifier).toContain('export const TAG = "[verify:clients]";');
    expect(verifier).toContain("`${TAG} OK -- ");
    expect(verifier).toContain("`${TAG} FAIL -- ");
    expect(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).scripts["verify:clients"]).toBe(
      "node scripts/verify-clients.mjs",
    );
  });

  it("documents the skip in the header", () => {
    expect(releaseSh).toContain("#   SKIP_CLIENT_MATRIX=1             DISABLES THE CLIENT MATRIX GATE");
  });
});

describe("release.sh origin/main sync guard", () => {
  // With no floor commit for a re-run to carry over, the guard is two stops
  // again: ahead means push, anything else means pull. A resume still passes.
  const block = extractBlock('if [ -n "$REMOTE_HEAD" ] && [ "$LOCAL_HEAD" != "$REMOTE_HEAD" ]; then', "fi");

  function run(shape: "ahead" | "behind" | "diverged", resuming = false): RunResult {
    const dir = newTmp("release-sync-");
    git(dir, ["init", "-q", "-b", "main"]);
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-q", "-m", "base"]);
    const base = git(dir, ["rev-parse", "HEAD"]).trim();
    let remote = base;
    let local = base;
    if (shape === "ahead") {
      writeFileSync(join(dir, "b.txt"), "b\n");
      git(dir, ["add", "b.txt"]);
      git(dir, ["commit", "-q", "-m", "mine"]);
      local = git(dir, ["rev-parse", "HEAD"]).trim();
    } else {
      // The "remote" moved on: a commit HEAD does not descend from.
      git(dir, ["checkout", "-q", "-b", "theirs"]);
      writeFileSync(join(dir, "c.txt"), "c\n");
      git(dir, ["add", "c.txt"]);
      git(dir, ["commit", "-q", "-m", "theirs"]);
      remote = git(dir, ["rev-parse", "HEAD"]).trim();
      git(dir, ["checkout", "-q", "main"]);
      if (shape === "diverged") {
        writeFileSync(join(dir, "b.txt"), "b\n");
        git(dir, ["add", "b.txt"]);
        git(dir, ["commit", "-q", "-m", "mine"]);
        local = git(dir, ["rev-parse", "HEAD"]).trim();
      }
    }
    const body = [
      STRICT_MODE,
      STUB_HELPERS,
      'VERSION="9.9.9"',
      `RESUMING=${resuming}`,
      `LOCAL_HEAD=${local}`,
      `REMOTE_HEAD=${remote}`,
      block,
      'echo "CONTINUED"',
    ].join("\n");
    return runOutside(dir, body);
  }

  it("refuses an ahead main with a push, and a behind or diverged main with a pull", () => {
    const ahead = run("ahead");
    expect(ahead.out).toContain("Local main is AHEAD of origin/main (unpushed commits). Push them first");
    expect(ahead.out).not.toContain("CONTINUED");
    for (const shape of ["behind", "diverged"] as const) {
      const r = run(shape);
      expect(r.out).toContain("Pull first: git pull --ff-only origin main");
      expect(r.out).not.toContain("CONTINUED");
    }
  });

  it("proceeds on a resume that is ahead, where the prior run died before its push", () => {
    const r = run("ahead", true);
    expect(r.out).toContain("resuming a prior run");
    expect(r.out).toContain("CONTINUED");
  });

  it("refuses a resume that is behind or diverged, before the gates rather than at step 3's push", () => {
    for (const shape of ["behind", "diverged"] as const) {
      const r = run(shape, true);
      expect(r.out).toContain("Pull first: git pull --ff-only origin main");
      expect(r.out).not.toContain("resuming a prior run");
      expect(r.out).not.toContain("CONTINUED");
      expect(r.status).toBe(1);
    }
  });
});

describe("release.sh run_npm_check", () => {
  const fn = extractBlock("run_npm_check() {", "}");

  /**
   * Run the gate wrapper over an `npm` shell function. The wrapper's output
   * goes to a file the stub can read back while it runs; `out` is that file
   * followed by whatever the harness printed after it.
   */
  function run(npmBody: string, args: string, env: Record<string, string> = {}): RunResult & { seen: string } {
    const dir = newTmp("release-check-");
    const body = [
      "set -Eeuo pipefail",
      STUB_HELPERS,
      'VERSION="9.9.9"',
      'IS_MINGW_ARM64="${FORCE_ARM64:-false}"',
      `npm() {\n${npmBody}\n}`,
      fn,
      `run_npm_check ${args} > gate-stdout.log 2>&1`,
      'echo "PASSED"',
    ].join("\n");
    const r = runBash(body, dir, env);
    let seen = "";
    try {
      seen = readFileSync(join(dir, "gate-stdout.log"), "utf8");
    } catch {
      // The harness died before the redirect opened the file.
    }
    return { status: r.status, out: `${seen}${r.out}`, seen };
  }

  it("shows a gate's output while it runs, not after it exits", () => {
    // The stub prints a line, then looks for that line in the gate's own
    // stdout before it exits. Captured-then-printed output is not there yet.
    const r = run(
      [
        '  echo "EARLY LINE"',
        "  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do",
        '    if grep -q "EARLY LINE" gate-stdout.log 2>/dev/null; then echo "STREAMED"; break; fi',
        "    sleep 0.25",
        "  done",
        '  echo "ALL DONE"',
      ].join("\n"),
      `"Slow gate" slow '^NEVER' '^ALL DONE'`,
    );
    expect(r.seen).toContain("STREAMED");
    expect(r.out).toContain("PASSED");
    expect(r.status).toBe(0);
  });

  it("leaves no gate log in the temp dir when the run is interrupted mid-gate", () => {
    // The log is removed after the pipeline returns, which an interrupt never
    // reaches; the EXIT trap has to take it. mktemp is pointed at a directory
    // of its own so the leftover, if any, is the only thing in it.
    const dir = newTmp("release-check-int-");
    mkdirSync(join(dir, "tmp"));
    const body = (npmBody: string): string =>
      [
        "set -Eeuo pipefail",
        extractBlock('WORKDIR=""', "trap cleanup EXIT"),
        STUB_HELPERS,
        'IS_MINGW_ARM64="false"',
        `npm() {\n${npmBody}\n}`,
        fn,
        `run_npm_check "Slow gate" slow '^NEVER' '^ALL DONE'`,
        'echo "PASSED"',
      ].join("\n");
    // The stub signals the script itself ($$ is the script's pid inside the
    // pipeline's subshell too), as Ctrl+C would.
    const interrupted = runBash(body('  echo "EARLY LINE"\n  kill -s INT $$\n  sleep 2'), dir, {
      TMPDIR: join(dir, "tmp"),
    });
    expect(interrupted.out).toContain("EARLY LINE");
    expect(interrupted.out).not.toContain("PASSED");
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
    // The same harness run to completion: the gate passes and removes its own
    // log, so the empty directory above is not an mktemp that went elsewhere.
    const finished = runBash(body('  ls "$TMPDIR" | wc -l | tr -d " "\n  echo "ALL DONE"'), dir, {
      TMPDIR: join(dir, "tmp"),
    });
    expect(finished.out).toMatch(/^1$/m);
    expect(finished.out).toContain("PASSED");
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });

  it("still reads the verdict from the streamed output, and carries npm's exit code past tee", () => {
    const failed = run('  echo "Found 3 errors"', `"Lint" lint 'Found [0-9]+ error' 'Checked [1-9][0-9]* files'`);
    expect(failed.out).toContain("FAIL Lint failed");
    expect(failed.out).not.toContain("PASSED");
    const silent = run("  true", `"Lint" lint 'Found [0-9]+ error' 'Checked [1-9][0-9]* files'`);
    expect(silent.out).toContain("exited 0 but printed no verdict");
    const nonZero = run('  echo "something else"; return 7', `"Type check" typecheck 'error TS[0-9]'`);
    expect(nonZero.out).toContain("FAIL Type check failed (exit 7)");
  });

  it("re-runs the type check without the npm CLI when npm segfaults on ARM64", () => {
    // The direct command is word-split and run as is, so `npx tsc` there was
    // npm again -- the CLI whose exit cleanup is the segfault being tolerated.
    const call = releaseSh.split("\n").find((l) => l.startsWith('run_npm_check "Type check" '));
    expect(call).toBeDefined();
    const verify = /'([^']*)'$/.exec(call ?? "")?.[1] ?? "";
    expect(verify).toBe("node node_modules/typescript/bin/tsc --noEmit");
    expect(verify).not.toMatch(/\bnp[mx]\b/);
    const tolerated = run("  return 139", `"Type check" typecheck 'error TS[0-9]' '' 'true'`, { FORCE_ARM64: "true" });
    expect(tolerated.out).toContain("a direct re-run is clean -- tolerating");
    expect(tolerated.out).toContain("PASSED");
    const red = run("  return 139", `"Type check" typecheck 'error TS[0-9]' '' 'false'`, { FORCE_ARM64: "true" });
    expect(red.out).toContain("FAIL Type check failed (exit 139)");
  });
});

describe("release.sh stale-tag guard", () => {
  // `git push --follow-tags` carries every annotated tag origin lacks that the
  // pushed main reaches -- not only this run's -- and the pre-flight fetch
  // (--prune, never --prune-tags) removes no local tag, so the tag a
  // dead-release recovery deleted on origin would come back on the next
  // release's push. The guard reads origin's tags for real: a local bare repo.
  const block = extractBlock("# >>> stale-tag guard", "# <<< stale-tag guard");
  const helper = extractBlock("coreutils_timeout_bin() {", "}");

  function repo(): { work: string; bare: string } {
    const root = newTmp("release-stale-");
    const bare = join(root, "origin.git");
    git(root, ["init", "-q", "--bare", "-b", "main", bare]);
    const work = join(root, "work");
    mkdirSync(work);
    git(work, ["init", "-q", "-b", "main"]);
    writeFileSync(join(work, "a.txt"), "a\n");
    git(work, ["add", "a.txt"]);
    git(work, ["commit", "-q", "-m", "base"]);
    git(work, ["remote", "add", "origin", shPath(bare)]);
    git(work, ["push", "-q", "origin", "main"]);
    // The bump commit and this run's own tag, as step 3 leaves them.
    writeFileSync(join(work, "b.txt"), "b\n");
    git(work, ["add", "b.txt"]);
    git(work, ["commit", "-q", "-m", "v9.9.9"]);
    git(work, ["tag", "-a", "v9.9.9", "-m", "v9.9.9"]);
    return { work, bare };
  }

  function run(work: string): RunResult {
    const body = [STUB_HELPERS, 'VERSION="9.9.9"', helper, block, 'echo "CONTINUED"'].join("\n");
    return runOutside(work, body);
  }

  it("lets this run's own tag through", () => {
    const { work } = repo();
    const r = run(work);
    expect(r.out).toContain("INFO No stale local tag for --follow-tags to carry");
    expect(r.out).toContain("CONTINUED");
  });

  it("stops the push on an annotated tag origin lacks that main reaches, naming it", () => {
    const { work } = repo();
    git(work, ["tag", "-a", "v0.1.0", "-m", "v0.1.0", "HEAD~1"]);
    const r = run(work);
    expect(r.out).toContain("FAIL Local annotated tag(s) v0.1.0 are absent from origin");
    expect(r.out).toContain("git tag -d <tag>");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("ignores what --follow-tags would not push: a lightweight tag, a tag on origin, a tag off main", () => {
    const { work } = repo();
    git(work, ["tag", "scratch", "HEAD~1"]);
    git(work, ["tag", "-a", "v0.0.1", "-m", "v0.0.1", "HEAD~1"]);
    git(work, ["push", "-q", "origin", "v0.0.1"]);
    git(work, ["checkout", "-q", "-b", "side", "HEAD~1"]);
    writeFileSync(join(work, "c.txt"), "c\n");
    git(work, ["add", "c.txt"]);
    git(work, ["commit", "-q", "-m", "side"]);
    git(work, ["tag", "-a", "v0.0.2", "-m", "v0.0.2"]);
    git(work, ["checkout", "-q", "main"]);
    const r = run(work);
    expect(r.out).toContain("INFO No stale local tag for --follow-tags to carry");
    expect(r.out).toContain("CONTINUED");
  });

  it("matches tag names whole, so v1.0.1 on origin does not vouch for a local v1.0.10", () => {
    const { work } = repo();
    git(work, ["tag", "-a", "v1.0.1", "-m", "v1.0.1", "HEAD~1"]);
    git(work, ["push", "-q", "origin", "v1.0.1"]);
    git(work, ["tag", "-a", "v1.0.10", "-m", "v1.0.10", "HEAD~1"]);
    const r = run(work);
    expect(r.out).toContain("FAIL Local annotated tag(s) v1.0.10 are absent from origin");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("stops the push on a stale tag that shares its name with a local branch", () => {
    // %(refname:short) renders such a tag as `tags/v0.1.0`, which matched no
    // ref and no commit, so the guard used to skip it silently.
    const { work } = repo();
    git(work, ["tag", "-a", "v0.1.0", "-m", "v0.1.0", "HEAD~1"]);
    git(work, ["branch", "v0.1.0", "HEAD~1"]);
    const r = run(work);
    expect(r.out).toContain("FAIL Local annotated tag(s) v0.1.0 are absent from origin");
    expect(r.out).not.toContain("tags/v0.1.0");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("fails closed when origin's tags cannot be read", () => {
    const { work } = repo();
    git(work, ["remote", "set-url", "origin", shPath(join(work, "no-such-origin.git"))]);
    const r = run(work);
    expect(r.out).toContain("FAIL Could not list origin's tags (git ls-remote exited");
    expect(r.out).not.toContain("CONTINUED");
  });

  it("sits after the branch re-check and immediately ahead of the push", () => {
    const lines = releaseSh.split("\n");
    const at = (l: string) => {
      const i = lines.indexOf(l);
      if (i === -1) {
        throw new Error(`release.sh anchor not found: ${JSON.stringify(l)}`);
      }
      return i;
    };
    const order = [
      at("CURRENT_BRANCH=$(current_branch)"),
      at("# >>> stale-tag guard"),
      at("# <<< stale-tag guard"),
      at("git push origin main --follow-tags"),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(at("git push origin main --follow-tags") - at("# <<< stale-tag guard")).toBe(2);
  });
});

describe("release.sh oam floor gate (stubbed full run)", () => {
  // The whole, unmodified script over a stubbed toolchain: see the file header
  // for what is stubbed and what keeps the real npm out of reach. The npm stub
  // answers `run verify:oam-floor` from a state file, so the three shapes the
  // gate can meet -- the verifier passes, the verifier fails, the operator
  // skips it -- each drive one run to its end. It is the only shape here that
  // reaches the gates, the push and both publishes, and all of them land on
  // stubs and the bare repo.
  //
  // Step 5 runs its whole publish path here. The registry read-back reports
  // a version only once the STUB PUBLISHER has published it -- not when the
  // npm stub has -- so step 5's listing probe misses and the run goes on to
  // the npm wait, the mcp-publisher download and sha256 check, the login and
  // the publish. Two state files put lag in the way: `npm-lag` holds a count
  // of 404s npm's per-version document answers after the npm publish, and
  // `registry-lag` a count of the registry's "version was not found" 400s the
  // publisher relays. The sleep stub makes every wait instant and logs it.
  const NPM_STUB = [
    "#!/bin/bash",
    'echo "npm $*" >> "$FAKE_STATE/npm.log"',
    'case "$1" in',
    // Any `npm view` is the edge-cached packument read (npm_version_manifest
    // in release.sh has the measurements): the pinned-version form step 5
    // died on, and the bare form the backward-version guard read `latest`
    // from, which could pass a stale latest. Nothing in the script may make
    // either any more -- the guard reads the packument through curl with the
    // cache-buster, served below -- so rather than answer, the stub makes one
    // impossible to miss.
    '  view) echo "npm view $2 is the cached packument read release.sh must not make" >&2; exit 1 ;;',
    "  whoami) echo fixture ;;",
    "  run)",
    '    case "$2" in',
    // lint-silent: biome exiting 0 without its "Checked N files" summary --
    // the shape of a check that ran over nothing.
    '      lint) [ -f "$FAKE_STATE/lint-silent" ] || echo "Checked 3 files" ;;',
    "      typecheck) ;;",
    "      verify:oam-floor)",
    '        if [ -f "$FAKE_STATE/oam-missing" ]; then',
    '          echo "[verify:oam-floor] FAIL -- oam is not installed on this machine (nothing named oam on PATH, and OAM_BIN is unset), so the oam floor 0.16.3 cannot be verified. This script installs nothing itself."',
    "          exit 1",
    "        fi",
    '        echo "[verify:oam-floor] oam 0.16.3 at oam; the floor is 0.16.3"',
    '        echo "[verify:oam-floor] OK -- oam 0.16.3 hosts a stdio @modelcontextprotocol/sdk server (initialize + tools/list + tools/call); the floor 0.16.3 stands" ;;',
    "      test)",
    // What the suite was told about oam: the oam floor gate exports
    // YAW_MCP_TEST_REQUIRE_OAM=1 once it passes, so the oam rows fail rather
    // than skip.
    '        echo "${YAW_MCP_TEST_REQUIRE_OAM:-unset}" >> "$FAKE_STATE/test-require-oam"',
    // tests-colored / tests-colored-failed: the summary as vitest 4.1.10
    // prints it outside an AI-agent environment (tinyrainbow colours into a
    // pipe on every platform unless NO_COLOR is set or TERM is dumb; vitest
    // disables it only when std-env's isAgent fires) -- the passing bytes
    // measured on 2026-10-03, the failed variant built from vitest's
    // getStateString shape (bold red `N failed`, dim ` | `, bold green
    // `N passed`, gray count), not measured. The terminal renders both as
    // plain text; run_npm_check must see through the escapes or a green run
    // fails on "printed no verdict".
    '        if [ -f "$FAKE_STATE/tests-colored" ]; then',
    '          printf "\\033[2m Test Files \\033[22m \\033[1m\\033[32m3 passed\\033[39m\\033[22m\\033[90m (3)\\033[39m\\n"',
    '        elif [ -f "$FAKE_STATE/tests-colored-failed" ]; then',
    '          printf "\\033[2m Test Files \\033[22m \\033[1m\\033[31m1 failed\\033[39m\\033[22m\\033[2m | \\033[22m\\033[1m\\033[32m2 passed\\033[39m\\033[22m\\033[90m (3)\\033[39m\\n"',
    "          exit 1",
    "        else",
    '          echo " Test Files  3 passed (3)"',
    "        fi ;;",
    '      build) mkdir -p dist; echo "built" > dist/index.js ;;',
    // client-matrix-fail: the verifier's per-check FAIL line (indented, so the
    // gate's anchored pattern must not match it) and then its summary.
    "      verify:clients)",
    '        if [ -f "$FAKE_STATE/client-matrix-fail" ]; then',
    '          echo "  FAIL  launch cmd /c npx -y @yawlabs/mcp@latest [cursor/user]: exited (1) before answering initialize"',
    '          echo "[verify:clients] FAIL -- 1 check(s) failed; 20 client scopes over 12 client ids"',
    "          exit 1",
    "        fi",
    '        echo "  FAIL  is how a failed check line starts, and this one is only a fixture"',
    '        echo "[verify:clients] OK -- 20 client scopes over 12 client ids, 2 launch shape(s), 0 warned, 8 skipped, 99.0s" ;;',
    "    esac ;;",
    "  version)",
    `    node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync("package.json","utf8"));j.version=process.argv[1];fs.writeFileSync("package.json",JSON.stringify(j,null,2)+String.fromCharCode(10))' "$2" ;;`,
    "  publish)",
    `    v=$(node -p 'require("./package.json").version'); touch "$FAKE_STATE/published-$v"; echo "+ @yawlabs/mcp@$v" ;;`,
    `  pack) echo '[{"integrity":"sha512-fixture"}]' ;;`,
    "esac",
    "exit 0",
    "",
  ].join("\n");

  // curl serves the MCP registry's read-back, npm's per-version document, and
  // mcp-publisher's release download (the tarball and its checksums file),
  // and nothing else: a request for anything else -- the GitHub API above
  // all, where the old oam release-feed read lived -- fails loudly.
  const CURL_SCRIPT = [
    "#!/bin/bash",
    'echo "curl $*" >> "$FAKE_STATE/curl.log"',
    'out=""; prev=""',
    'for a in "$@"; do if [ "$prev" = "-o" ]; then out="$a"; fi; prev="$a"; done',
    'case "$*" in',
    // The registry's exact version lookup reports a version once the STUB
    // PUBLISHER has published it; before that it is a 404, which `curl -f`
    // reports as exit 22, as the real one does.
    "  *registry.modelcontextprotocol.io/v0/servers/io.github.YawLabs%2Fmcp/versions/*)",
    '    u="$*"; v="${u##*/versions/}"; v="${v%%\\?*}"',
    `    if [ -f "$FAKE_STATE/mcp-published-$v" ]; then printf '{"server":{"name":"io.github.YawLabs/mcp","version":"%s"},"_meta":{"io.modelcontextprotocol.registry/official":{"status":"active"}}}' "$v"; else echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi ;;`,
    // npm's packument -- the abbreviated form, which carries dist-tags -- the
    // read behind the backward-version guard's `latest` (npm_latest_version).
    // Its URL has no path segment after the package name, which is what keeps
    // it apart from the per-version document below -- so the `?` is escaped:
    // a bare one is a glob wildcard that matches the `/` of every per-version
    // URL too, and this arm would answer them all with the packument.
    "  *registry.npmjs.org/@yawlabs%2Fmcp\\?*)",
    `    printf '{"name":"@yawlabs/mcp","dist-tags":{"latest":"1.0.1"},"versions":{},"modified":"2026-10-03T00:00:00.000Z"}' ;;`,
    // npm's per-version document, the read behind every "is it on npm?"
    // question (npm_version_manifest). An unpublished version is a 404, which
    // `curl -f` reports as exit 22, as the real one does; so is a published
    // one while `npm-lag` still counts down.
    "  *registry.npmjs.org/@yawlabs%2Fmcp/*)",
    '    u="$*"; v="${u##*@yawlabs%2Fmcp/}"; v="${v%%\\?*}"',
    '    lag=$(cat "$FAKE_STATE/npm-lag" 2>/dev/null || echo 0)',
    '    if [ -f "$FAKE_STATE/published-$v" ] && [ "$lag" -gt 0 ]; then echo $((lag - 1)) > "$FAKE_STATE/npm-lag"; echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi',
    `    if [ -f "$FAKE_STATE/published-$v" ]; then printf '{"version":"%s","mcpName":"io.github.YawLabs/mcp","dist":{"integrity":"sha512-fixture"}}' "$v"; else echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi ;;`,
    // mcp-publisher's release assets, which step 5 downloads with -o.
    "  *github.com/modelcontextprotocol/registry/releases/download/*/registry_*_checksums.txt*)",
    '    cp "$FAKE_FIXTURES/checksums.txt" "$out" ;;',
    "  *github.com/modelcontextprotocol/registry/releases/download/*/mcp-publisher_*.tar.gz*)",
    '    cp "$FAKE_FIXTURES/mcp-publisher.tar.gz" "$out" ;;',
    '  *) echo "curl: (22) the stub does not serve $*" >&2; exit 22 ;;',
    "esac",
    "",
  ].join("\n");

  // The publisher inside that tarball. It publishes the version server.json
  // names, relaying the live registry's (v1.8.1) "version was not found" 400
  // while `registry-lag` counts down, and logs every call with the token its
  // login was handed.
  const PUBLISHER_STUB = [
    "#!/bin/bash",
    'echo "mcp-publisher $* token=${MCP_GITHUB_TOKEN:-}" >> "$FAKE_STATE/publisher.log"',
    'case "$1" in',
    '  --help) echo "MCP Registry Publisher Tool" ;;',
    "  login)",
    // login-hangs: a registry that never answers the login.
    '    if [ -e "$FAKE_STATE/login-hangs" ]; then exec "$FAKE_REAL_SLEEP" 60; fi',
    // login-refused: the registry's answer to a token it will not take.
    '    if [ -e "$FAKE_STATE/login-refused" ]; then echo "Error: failed to get token: failed to exchange token: token exchange failed with status 401: {\\"title\\":\\"Unauthorized\\",\\"status\\":401}" >&2; exit 1; fi',
    '    [ -n "${MCP_GITHUB_TOKEN:-}" ] || { echo "Error: no GitHub token" >&2; exit 1; }; echo "Successfully logged in" ;;',
    "  publish)",
    `    v=$(node -p 'require("./server.json").version')`,
    '    echo "Publishing to https://registry.modelcontextprotocol.io..."',
    '    lag=$(cat "$FAKE_STATE/registry-lag" 2>/dev/null || echo 0)',
    '    if [ "$lag" -gt 0 ]; then',
    '      echo $((lag - 1)) > "$FAKE_STATE/registry-lag"',
    `      echo "Error: publish failed: server returned status 400: {\\"detail\\":\\"Failed to publish server\\",\\"errors\\":[{\\"message\\":\\"registry validation failed for package 0 (@yawlabs/mcp): NPM package '@yawlabs/mcp' exists, but version '$v' was not found (status: 404). A newly published release can take a moment to appear on the registry.\\"}]}" >&2`,
    "      exit 1",
    "    fi",
    '    touch "$FAKE_STATE/mcp-published-$v"',
    '    echo "Successfully published"; echo "Server io.github.YawLabs/mcp version $v" ;;',
    '  *) echo "Unknown command: $1" >&2; exit 1 ;;',
    "esac",
    "",
  ].join("\n");

  // The version step 5 downloads, read from the script so the fixture follows
  // a pin bump.
  const PUBLISHER_VERSION = (() => {
    const m = /^MCP_PUBLISHER_VERSION="(v[0-9.]+)"$/m.exec(releaseSh);
    if (!m) {
      throw new Error("release.sh: MCP_PUBLISHER_VERSION pin not found");
    }
    return m[1];
  })();

  type FullRun = { root: string; work: string; bare: string; state: string; fixtures: string; home: string };

  function setup(): FullRun {
    const root = newTmp("release-oam-full-");
    const bin = join(root, "bin");
    mkdirSync(bin);
    const stubs: [string, string][] = [
      ["npm", NPM_STUB],
      ["curl", CURL_SCRIPT],
      ["gh", "#!/bin/bash\nexit 1\n"],
      ["sleep", '#!/bin/bash\necho "sleep $*" >> "$FAKE_STATE/sleep.log"\n'],
    ];
    for (const [name, text] of stubs) {
      writeFileSync(join(bin, name), text);
      chmodSync(join(bin, name), 0o755);
    }
    const state = join(root, "state");
    mkdirSync(state);
    writeFileSync(join(root, "npmrc"), "");
    const home = join(root, "home");
    mkdirSync(home);

    // mcp-publisher's release assets, served by the curl stub.
    const fixtures = join(root, "fixtures");
    makePublisherFixture(fixtures, PUBLISHER_STUB);

    const bare = join(root, "origin.git");
    git(root, ["init", "-q", "--bare", "-b", "main", bare]);
    const work = join(root, "work");
    mkdirSync(work);
    copyFileSync(releaseShPath, join(work, "release.sh"));
    copyDepsCheck(work);
    mkdirSync(join(work, "node_modules", ".bin"), { recursive: true });
    for (const b of ALL_BINS) {
      writeFileSync(join(work, "node_modules", ".bin", b), "");
    }
    writeFileSync(join(work, ".gitignore"), "node_modules\ndist\n");
    writeFileSync(join(work, "CHANGELOG.md"), "# Changelog\n\n## Unreleased -- things\n\nA paragraph.\n");
    const pkg = { name: "@yawlabs/mcp", version: "1.0.1", mcpName: "io.github.YawLabs/mcp", description: "fixture" };
    writeFileSync(join(work, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    writeFileSync(join(work, "package-lock.json"), "{}\n");
    const server = {
      name: "io.github.YawLabs/mcp",
      description: "a valid short description",
      version: "1.0.1",
      packages: [{ version: "1.0.1" }],
    };
    writeFileSync(join(work, "server.json"), `${JSON.stringify(server, null, 2)}\n`);
    git(work, ["init", "-q", "-b", "main"]);
    git(work, ["add", "-A"]);
    git(work, ["commit", "-q", "-m", "fixture"]);
    git(work, ["remote", "add", "origin", shPath(bare)]);
    git(work, ["push", "-q", "origin", "main"]);
    git(work, ["fetch", "-q", "origin"]);
    return { root, work, bare, state, fixtures, home };
  }

  function release(f: FullRun, env: Record<string, string> = {}): RunResult {
    const harness = [
      `STUBS="$(cd "${shPath(join(f.root, "bin"))}" && pwd)" || exit 97`,
      // The one real sleep, for a publisher login that never answers: the
      // stub below shadows it on PATH.
      'export FAKE_REAL_SLEEP="$(command -v sleep)"',
      'export PATH="$STUBS:$PATH"',
      "for t in npm curl gh sleep; do",
      '  if [ "$(command -v "$t")" != "$STUBS/$t" ]; then',
      '    echo "REFUSING TO RUN: $t resolves to $(command -v "$t"), not the stub"',
      "    exit 98",
      "  fi",
      "done",
      "bash ./release.sh -y 1.0.2",
    ].join("\n");
    const file = join(f.root, "run.sh");
    writeFileSync(file, harness);
    // npm's own config variables go too: with the stub shadowing npm they are
    // unused, and without it they must not point anywhere real.
    const base = Object.fromEntries(
      Object.entries(baseEnv()).filter(([k]) => !k.toLowerCase().startsWith("npm_config_")),
    );
    const r = spawnSync("bash", [file], {
      cwd: f.work,
      encoding: "utf8",
      env: {
        ...base,
        ...GIT_ENV,
        NO_COLOR: "1",
        FAKE_STATE: shPath(f.state),
        FAKE_FIXTURES: shPath(f.fixtures),
        // step 5 reads and refreshes the registry token under
        // $HOME/.config/mcp-publisher: a temp dir, never the operator's.
        HOME: shPath(f.home),
        NPM_CONFIG_USERCONFIG: join(f.root, "npmrc"),
        NPM_CONFIG_REGISTRY: "http://127.0.0.1:9/",
        GITHUB_TOKEN: "ghp_fixturetoken",
        MCP_REGISTRY_TOKEN: "",
        // Set only as a prefix on the login call; an inherited one would
        // show up on every publisher.log line.
        MCP_GITHUB_TOKEN: "",
        SKIP_CONFIRM: "",
        SKIP_LINT: "",
        ALLOW_STALE_REMOTE: "",
        ALLOW_UNVERIFIED_VERSION: "",
        SKIP_OAM_FLOOR_VERIFY: "",
        SKIP_CLIENT_MATRIX: "",
        YAW_MCP_TEST_REQUIRE_OAM: "",
        ...env,
      },
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    expect(out).not.toContain("REFUSING TO RUN");
    return { status: r.status, out };
  }

  const subjects = (dir: string, range: string) =>
    git(dir, ["log", "--format=%s", range]).trim().split("\n").filter(Boolean);
  const npmLog = (f: FullRun) => readFileSync(join(f.state, "npm.log"), "utf8");
  const stateLines = (f: FullRun, name: string) => {
    try {
      return readFileSync(join(f.state, name), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };

  it("serves a per-version read the per-version document, and only the bare read the packument", () => {
    // The curl stub's packument arm once ended in a bare `?` -- a glob
    // wildcard that matched the `/` of every per-version URL -- so every
    // npm_version_manifest read in these runs got the packument, which has no
    // `version` and reads as "not on npm". Drive the stub with the URLs
    // release.sh builds and check which document answers each.
    const root = newTmp("release-curl-stub-");
    const state = join(root, "state");
    mkdirSync(state);
    writeFileSync(join(root, "curl"), CURL_SCRIPT);
    writeFileSync(join(state, "published-1.0.2"), "");
    const read = (url: string) => {
      const r = spawnSync("bash", [join(root, "curl"), "-fsSL", "-H", "Accept: application/json", url], {
        encoding: "utf8",
        env: { ...baseEnv(), FAKE_STATE: shPath(state) },
      });
      return { status: r.status, out: r.stdout ?? "" };
    };
    const perVersion = read("https://registry.npmjs.org/@yawlabs%2Fmcp/1.0.2?_=1234");
    expect(perVersion.status).toBe(0);
    expect(JSON.parse(perVersion.out).version).toBe("1.0.2");
    expect(JSON.parse(perVersion.out)["dist-tags"]).toBeUndefined();
    expect(read("https://registry.npmjs.org/@yawlabs%2Fmcp/1.0.3?_=1234").status).toBe(22);
    const packument = read("https://registry.npmjs.org/@yawlabs%2Fmcp?_=1234");
    expect(packument.status).toBe(0);
    expect(JSON.parse(packument.out)["dist-tags"].latest).toBe("1.0.1");
  });

  it.skipIf(!hasCoreutilsTimeout)("stops a login the MCP registry never answers, and fails the step saying so", () => {
    const f = setup();
    writeFileSync(join(f.state, "login-hangs"), "");
    const r = release(f, { MCP_PUBLISH_TIMEOUT_S: "1", MCP_PUBLISH_KILL_AFTER_S: "1" });
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("mcp-publisher did not answer within 1s -- stopped it");
    expect(r.out).toContain(
      "The MCP registry did not answer mcp-publisher login within 1s. Re-run ./release.sh 1.0.2 once it answers",
    );
    expect(r.out).not.toContain("A 401 there is");
    expect(stateLines(f, "publisher.log")).toEqual([
      "mcp-publisher --help token=",
      "mcp-publisher login github token=ghp_fixturetoken",
    ]);
  });

  it("fails a login the MCP registry refuses by saying how to read its output, not that it did not answer", () => {
    const f = setup();
    writeFileSync(join(f.state, "login-refused"), "");
    const r = release(f);
    expect(r.status, r.out).not.toBe(0);
    expect(r.out).toContain("token exchange failed with status 401");
    expect(r.out).toContain(
      "mcp-publisher login github failed -- its output is above. A 401 there is the registry refusing the token exchange -- most often the GitHub token (GITHUB_TOKEN, MCP_REGISTRY_TOKEN or `gh auth token`) is invalid, expired or not a PAT",
    );
    expect(r.out).toContain("the gh fallback works only when gh holds a PAT");
    expect(r.out).toContain(
      "though the registry answers 401 when GitHub's own API fails too; a 429, a 5xx or a connection error is the registry or the network. Re-run ./release.sh 1.0.2 once that is fixed",
    );
    expect(r.out).not.toContain("did not answer");
    expect(stateLines(f, "publisher.log")).toEqual([
      "mcp-publisher --help token=",
      "mcp-publisher login github token=ghp_fixturetoken",
    ]);
  });

  it("runs the verifier in step 1 and releases on its OK line, touching the GitHub API for nothing", () => {
    const f = setup();
    const r = release(f);
    expect(r.out).toContain("[verify:oam-floor] OK");
    expect(r.out).toContain("Lint + typecheck + tests + oam floor passed");
    expect(r.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(r.status).toBe(0);
    // npm's per-version document, and only it, answered every "is it on npm?"
    // question, from the pre-flight probe to the final tarball check; the
    // cached packument read step 5 used to die on is gone from the whole run,
    // and so is the bare `npm view` the backward-version guard read `latest`
    // from -- that is a cache-busted curl of the packument now.
    expect(npmLog(f)).not.toMatch(/^npm view/m);
    expect(r.out).toContain("Version 1.0.2 > published latest 1.0.1");
    const curlLogEarly = readFileSync(join(f.state, "curl.log"), "utf8");
    expect(curlLogEarly).toMatch(/registry\.npmjs\.org\/@yawlabs%2Fmcp\?_=\d+/);
    expect(curlLogEarly).toMatch(/registry\.npmjs\.org\/@yawlabs%2Fmcp\/1\.0\.2\?_=\d+/);
    // The stale-tag guard ran against the bare origin before the push.
    expect(r.out).toContain("No stale local tag for --follow-tags to carry");
    expect(r.out).toContain("npm: @yawlabs/mcp@1.0.2");
    expect(r.out).toContain("npm tarball: content matches this build");
    // The verifier ran once, between the type check and the tests, and the
    // client matrix once, right after the build.
    const runs = npmLog(f)
      .split("\n")
      .filter((l) => l.startsWith("npm run "));
    expect(runs).toEqual([
      "npm run lint",
      "npm run typecheck",
      "npm run verify:oam-floor",
      "npm run test",
      "npm run build",
      "npm run verify:clients",
    ]);
    // Step 5's whole publish path ran: npm answered on the first read, the
    // pinned mcp-publisher came down and passed its sha256 check, logged in
    // with the GitHub token, published once, and the read-back confirmed it.
    // "npm serves" on the FIRST read is the per-version document answering a
    // per-version read in this run -- the packument has no `version`, so a
    // stub arm that served it there would read as "not on npm" every time.
    expect(r.out).toContain("npm serves @yawlabs/mcp@1.0.2\n");
    expect(r.out).toContain(`mcp-publisher ${PUBLISHER_VERSION} ready (sha256 verified)`);
    expect(r.out).toContain("Published server.json to MCP registry");
    expect(r.out).toContain("MCP registry: io.github.YawLabs/mcp@1.0.2");
    expect(stateLines(f, "publisher.log")).toEqual([
      "mcp-publisher --help token=",
      "mcp-publisher login github token=ghp_fixturetoken",
      "mcp-publisher publish token=",
    ]);
    // github.com saw exactly the two pinned release assets -- the tarball and
    // its checksums -- and nothing else: not the API, where the removed oam
    // release-feed read lived, and not a `latest` read made fail-open.
    const curlLog = readFileSync(join(f.state, "curl.log"), "utf8");
    const githubReads = curlLog.split("\n").filter((l) => l.includes("github.com"));
    expect(githubReads).toHaveLength(2);
    const pinned = new RegExp(
      `https://github\\.com/modelcontextprotocol/registry/releases/download/${PUBLISHER_VERSION.replace(/\./g, "\\.")}/(mcp-publisher_[a-z]+_[a-z0-9]+\\.tar\\.gz|registry_[0-9.]+_checksums\\.txt)$`,
    );
    for (const line of githubReads) {
      expect(line).toMatch(pinned);
    }
    expect(curlLog).not.toContain("api.github.com");
    // No commit but the bump.
    expect(subjects(f.bare, "main")).toEqual(["v1.0.2", "fixture"]);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("v1.0.2");
    // ...and the bump commit carries the CHANGELOG retitle: the Unreleased
    // heading now names the version, its suffix kept, under a fresh, empty
    // Unreleased -- in the tag, on origin, and in the working tree.
    expect(r.out).toContain("CHANGELOG.md: ## Unreleased retitled ## 1.0.2, fresh ## Unreleased added above it");
    const retitled = "# Changelog\n\n## Unreleased\n\n## 1.0.2 -- things\n\nA paragraph.\n";
    expect(git(f.bare, ["show", "v1.0.2:CHANGELOG.md"])).toBe(retitled);
    expect(
      git(f.bare, ["diff-tree", "--no-commit-id", "--name-only", "-r", "v1.0.2^{commit}"]).trim().split("\n").sort(),
    ).toEqual(["CHANGELOG.md", "package.json", "server.json"]);
    expect(readFileSync(join(f.work, "CHANGELOG.md"), "utf8")).toBe(retitled);
    expect(git(f.work, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("refuses an empty Unreleased section in the pre-flight, before any gate, bump or tag", () => {
    const f = setup();
    writeFileSync(join(f.work, "CHANGELOG.md"), "# Changelog\n\n## Unreleased -- things\n\n## 1.0.1\n\nOld.\n");
    git(f.work, ["commit", "-q", "-am", "empty notes"]);
    git(f.work, ["push", "-q", "origin", "main"]);
    const r = release(f);
    expect(r.out).toContain("CHANGELOG.md's Unreleased section is empty");
    expect(r.status).toBe(1);
    expect(npmLog(f)).not.toContain("npm run lint");
    expect(subjects(f.bare, "main")).toEqual(["empty notes", "fixture"]);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("");
  });

  it("refuses an empty Unreleased section in the pre-flight when the bump was merged under another subject", () => {
    // A merged release PR: package.json already reads 1.0.2 at HEAD, but the
    // commit is not this script's `v1.0.2`, so step 3 would retitle it and
    // the pre-flight still has to check the notes.
    const f = setup();
    const pkg = JSON.parse(readFileSync(join(f.work, "package.json"), "utf8"));
    writeFileSync(join(f.work, "package.json"), `${JSON.stringify({ ...pkg, version: "1.0.2" }, null, 2)}\n`);
    writeFileSync(join(f.work, "CHANGELOG.md"), "# Changelog\n\n## Unreleased -- things\n\n## 1.0.1\n\nOld.\n");
    git(f.work, ["commit", "-q", "-am", "chore: release 1.0.2"]);
    git(f.work, ["push", "-q", "origin", "main"]);
    const r = release(f);
    expect(r.out).toContain("CHANGELOG.md's Unreleased section is empty");
    expect(r.status).toBe(1);
    expect(npmLog(f)).not.toContain("npm run lint");
    expect(subjects(f.bare, "main")).toEqual(["chore: release 1.0.2", "fixture"]);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("");
  });

  it("resumes a run that died after the retitle and before the commit, in one bump commit", () => {
    // The tree a run killed between step 3's retitle and its commit leaves:
    // package.json, server.json and CHANGELOG.md all rewritten, none committed.
    // The resume's dirt check tolerates CHANGELOG.md here (the bump is not
    // committed), step 3 does not retitle a second time, and the one commit
    // carries all three.
    const f = setup();
    const pkg = JSON.parse(readFileSync(join(f.work, "package.json"), "utf8"));
    writeFileSync(join(f.work, "package.json"), `${JSON.stringify({ ...pkg, version: "1.0.2" }, null, 2)}\n`);
    const server = JSON.parse(readFileSync(join(f.work, "server.json"), "utf8"));
    writeFileSync(
      join(f.work, "server.json"),
      `${JSON.stringify({ ...server, version: "1.0.2", packages: [{ version: "1.0.2" }] }, null, 2)}\n`,
    );
    const retitled = "# Changelog\n\n## Unreleased\n\n## 1.0.2 -- things\n\nA paragraph.\n";
    writeFileSync(join(f.work, "CHANGELOG.md"), retitled);
    const r = release(f);
    expect(r.out).not.toContain("Working directory has changes outside the version bump");
    expect(r.out).toContain("CHANGELOG.md already has a ## 1.0.2 heading");
    expect(r.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(r.status).toBe(0);
    expect(subjects(f.bare, "main")).toEqual(["v1.0.2", "fixture"]);
    expect(git(f.bare, ["show", "v1.0.2:CHANGELOG.md"])).toBe(retitled);
  });

  it("still refuses a dirty CHANGELOG.md on a resume whose bump is committed", () => {
    // Committed bump, no tag: a CHANGELOG.md change now is one the bump commit
    // does not hold, so it is dirt like any other file.
    const f = setup();
    const pkg = JSON.parse(readFileSync(join(f.work, "package.json"), "utf8"));
    writeFileSync(join(f.work, "package.json"), `${JSON.stringify({ ...pkg, version: "1.0.2" }, null, 2)}\n`);
    git(f.work, ["commit", "-q", "-am", "v1.0.2"]);
    writeFileSync(join(f.work, "CHANGELOG.md"), "# Changelog\n\n## Unreleased -- things\n\nEdited.\n");
    const r = release(f);
    expect(r.out).toContain("Working directory has changes outside the version bump");
    expect(r.out).toContain("CHANGELOG.md");
    expect(r.status).toBe(1);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("");
  });

  it("resumes a bump commit made by a release.sh that did not retitle without making a second v<version> commit", () => {
    // An older release.sh committed `v1.0.2` (package.json + server.json only)
    // and died before tagging; CHANGELOG.md still heads the notes Unreleased.
    // Step 3 used to retitle here and commit a SECOND `v1.0.2` on top of the
    // first, then tag that. It warns instead, and tags the one bump commit.
    const f = setup();
    const pkg = JSON.parse(readFileSync(join(f.work, "package.json"), "utf8"));
    writeFileSync(join(f.work, "package.json"), `${JSON.stringify({ ...pkg, version: "1.0.2" }, null, 2)}\n`);
    const server = JSON.parse(readFileSync(join(f.work, "server.json"), "utf8"));
    writeFileSync(
      join(f.work, "server.json"),
      `${JSON.stringify({ ...server, version: "1.0.2", packages: [{ version: "1.0.2" }] }, null, 2)}\n`,
    );
    git(f.work, ["commit", "-q", "-am", "v1.0.2"]);
    const r = release(f);
    expect(r.out).toContain(
      "CHANGELOG.md has no ## 1.0.2 heading, but the v1.0.2 bump commit is already made (HEAD's package.json reads 1.0.2) -- not retitling",
    );
    expect(r.out).not.toContain("the Unreleased section will be headed ## 1.0.2 in the bump commit");
    expect(r.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(r.status).toBe(0);
    expect(subjects(f.bare, "main")).toEqual(["v1.0.2", "fixture"]);
    expect(git(f.bare, ["show", "v1.0.2:CHANGELOG.md"])).toBe(
      "# Changelog\n\n## Unreleased -- things\n\nA paragraph.\n",
    );
    expect(git(f.work, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("waits out npm's lag and the registry's, then publishes in the same run", () => {
    // Two 404s from npm's per-version document after the publish, then one
    // "version was not found" 400 from the registry: the shapes that used to
    // end a release at step 5 and send the operator to run it again.
    const f = setup();
    writeFileSync(join(f.state, "npm-lag"), "2");
    writeFileSync(join(f.state, "registry-lag"), "1");
    const r = release(f);
    expect(r.out).toMatch(/npm serves @yawlabs\/mcp@1\.0\.2 \(after \d+s and 3 reads\)/);
    expect(r.out).toContain("cannot fetch @yawlabs/mcp@1.0.2 from npm yet (attempt 1/4) -- retrying in 30s");
    expect(r.out).toContain("Published server.json to MCP registry");
    expect(r.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(r.status).toBe(0);
    expect(stateLines(f, "publisher.log").filter((l) => l.startsWith("mcp-publisher publish"))).toHaveLength(2);
    const sleeps = stateLines(f, "sleep.log");
    expect(sleeps.filter((l) => l === "sleep 5")).toHaveLength(2);
    expect(sleeps).toContain("sleep 30");
    expect(
      npmLog(f)
        .split("\n")
        .filter((l) => l.startsWith("npm publish")),
    ).toHaveLength(1);
  });

  it("finishes on the re-run a failed step 5 prescribes, without publishing to npm twice", () => {
    // The registry never sees the version inside the run's 180 s of retries:
    // npm has it, the tag is pushed, the MCP registry does not list it, and
    // the release fails naming the re-run. That re-run must finish the job --
    // steps 3-4 skip, step 5 publishes -- where it used to take a third run.
    const f = setup();
    writeFileSync(join(f.state, "registry-lag"), "99");
    const first = release(f);
    expect(first.out).toContain("still cannot fetch @yawlabs/mcp@1.0.2 from npm after 4 attempts over 180s");
    expect(first.out).toContain("Re-run ./release.sh 1.0.2");
    expect(first.status).toBe(1);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("v1.0.2");
    expect(stateLines(f, "publisher.log").filter((l) => l.startsWith("mcp-publisher publish"))).toHaveLength(4);

    writeFileSync(join(f.state, "registry-lag"), "0");
    const again = release(f);
    expect(again.out).toContain("@yawlabs/mcp@1.0.2 already on npm -- skipping");
    expect(again.out).toContain("Published server.json to MCP registry");
    expect(again.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(again.status).toBe(0);
    expect(
      npmLog(f)
        .split("\n")
        .filter((l) => l.startsWith("npm publish")),
    ).toHaveLength(1);
    expect(subjects(f.bare, "main")).toEqual(["v1.0.2", "fixture"]);
  });

  it("fails the lint gate on an exit 0 that printed no verdict, before the bump, the tag and the push", () => {
    // run_npm_check used to return 0 on npm's exit code alone; a biome that
    // checked nothing (an ignored path, an empty file list) exits 0 without
    // its "Checked N files" line, and that passed the gate.
    const f = setup();
    writeFileSync(join(f.state, "lint-silent"), "");
    const r = release(f);
    expect(r.out).toContain("Lint exited 0 but printed no verdict -- refusing to pass a gate on silence");
    expect(r.status).toBe(1);
    expect(npmLog(f)).toContain("npm run lint");
    expect(npmLog(f)).not.toContain("npm run typecheck");
    expect(subjects(f.bare, "main")).toEqual(["fixture"]);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("");
    expect(JSON.parse(readFileSync(join(f.work, "package.json"), "utf8")).version).toBe("1.0.1");
  });

  it("passes the Tests gate when vitest colours its summary, as it does from a plain terminal", () => {
    // The 2026-10-03 release run failed here on a green suite: run_npm_check grepped
    // the raw capture, and `Test Files +[0-9]+ passed` cannot match
    // `ESC[2m Test Files ESC[22m ESC[1mESC[32m133 passed`. The verdict greps
    // now read an escape-stripped copy.
    const f = setup();
    writeFileSync(join(f.state, "tests-colored"), "");
    const r = release(f);
    expect(r.out).not.toContain("printed no verdict");
    expect(r.out).toContain("Lint + typecheck + tests + oam floor passed");
    expect(r.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(r.status).toBe(0);
    // The coloured line itself is still what the human sees -- the strip
    // feeds the greps, not the terminal.
    expect(r.out).toContain("\x1b[32m3 passed\x1b[39m");
  });

  it("fails the Tests gate on a coloured failure summary by its summary line, not just its exit code", () => {
    // The same escapes blind fail_re: a coloured `1 failed` would otherwise
    // fall through to the generic "failed (exit 1)" -- still a failure, but
    // one that no longer names the summary line it is about. (On the ARM64
    // segfault path the colour blinds done_re too, so that run also fails,
    // generically, as "failed (exit 139)" -- colour never let a red suite
    // through; what it cost was the verdict.)
    const f = setup();
    writeFileSync(join(f.state, "tests-colored-failed"), "");
    const r = release(f);
    expect(r.out).toContain("[x] Tests failed");
    expect(r.out).not.toContain("Tests failed (exit");
    expect(r.status).toBe(1);
    expect(npmLog(f)).not.toContain("npm publish");
    expect(subjects(f.bare, "main")).toEqual(["fixture"]);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("");
    expect(JSON.parse(readFileSync(join(f.work, "package.json"), "utf8")).version).toBe("1.0.1");
  });

  it("fails the release at step 1 on the verifier's FAIL line, before the bump, the tag and the push", () => {
    const f = setup();
    writeFileSync(join(f.state, "oam-missing"), "");
    const r = release(f);
    expect(r.out).toContain("[verify:oam-floor] FAIL -- oam is not installed on this machine");
    expect(r.out).toContain("oam floor failed");
    expect(r.status).toBe(1);
    expect(npmLog(f)).not.toContain("npm run test");
    expect(npmLog(f)).not.toContain("npm publish");
    expect(subjects(f.bare, "main")).toEqual(["fixture"]);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("");
    expect(JSON.parse(readFileSync(join(f.work, "package.json"), "utf8")).version).toBe("1.0.1");
  });

  it("skips the verifier under SKIP_OAM_FLOOR_VERIFY=1, saying what that ships, and never on 0", () => {
    const f = setup();
    writeFileSync(join(f.state, "oam-missing"), "");
    const zero = release(f, { SKIP_OAM_FLOOR_VERIFY: "0" });
    expect(zero.out).toContain("oam floor failed");
    expect(zero.status).toBe(1);

    const skipped = release(f, { SKIP_OAM_FLOOR_VERIFY: "1" });
    // The real warn(), not the STUB_HELPERS one: this is the unmodified script.
    expect(skipped.out).toContain("! SKIP_OAM_FLOOR_VERIFY=1 -- skipping 'oam floor'");
    expect(skipped.out).toContain("ships re-verified by nobody");
    expect(skipped.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(skipped.status).toBe(0);
    expect(npmLog(f)).toContain("npm run verify:oam-floor\n"); // the run that failed under 0
    expect(npmLog(f).split("npm run verify:oam-floor").length - 1).toBe(1); // ...and only that one
    // Nothing proved oam present, so the suite's oam rows may still skip.
    expect(stateLines(f, "test-require-oam")).toEqual(["unset"]);
  });

  it("runs the client matrix after the build, and passes over an indented FAIL check line", () => {
    const f = setup();
    const r = release(f);
    expect(r.status).toBe(0);
    expect(r.out).toContain("[verify:clients] OK");
    // The oam floor gate passed, so the suite was told oam is required: its
    // oam rows fail rather than skip when their own probe finds none.
    expect(stateLines(f, "test-require-oam")).toEqual(["1"]);
    const log = npmLog(f);
    expect(log.indexOf("npm run build")).toBeGreaterThan(-1);
    expect(log.indexOf("npm run verify:clients")).toBeGreaterThan(log.indexOf("npm run build"));
    expect(log.indexOf("npm version")).toBeGreaterThan(log.indexOf("npm run verify:clients"));
  });

  it("fails the release at step 2 on the client matrix FAIL line, before the bump, the tag and the push", () => {
    const f = setup();
    writeFileSync(join(f.state, "client-matrix-fail"), "");
    const r = release(f);
    expect(r.out).toContain("[verify:clients] FAIL -- 1 check(s) failed");
    expect(r.out).toContain("Client matrix failed");
    expect(r.status).toBe(1);
    expect(npmLog(f)).not.toContain("npm version");
    expect(npmLog(f)).not.toContain("npm publish");
    expect(subjects(f.bare, "main")).toEqual(["fixture"]);
    expect(git(f.bare, ["tag", "-l"]).trim()).toBe("");
    expect(JSON.parse(readFileSync(join(f.work, "package.json"), "utf8")).version).toBe("1.0.1");
  });

  it("skips the client matrix under SKIP_CLIENT_MATRIX=1, saying so, and never on 0", () => {
    const f = setup();
    writeFileSync(join(f.state, "client-matrix-fail"), "");
    const zero = release(f, { SKIP_CLIENT_MATRIX: "0" });
    expect(zero.out).toContain("Client matrix failed");
    expect(zero.status).toBe(1);

    const skipped = release(f, { SKIP_CLIENT_MATRIX: "1" });
    expect(skipped.out).toContain("! SKIP_CLIENT_MATRIX=1 -- skipping 'Client matrix'");
    expect(skipped.out).toContain("v1.0.2 released to npm + MCP registry.");
    expect(skipped.status).toBe(0);
    expect(npmLog(f).split("npm run verify:clients").length - 1).toBe(1); // only the run under 0
  });
});
