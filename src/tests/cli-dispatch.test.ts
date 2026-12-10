// The CLI dispatcher (src/index.ts) -- the one module nothing else in this
// suite reaches.
//
// index.ts reads process.argv and dispatches at MODULE SCOPE, so it cannot be
// imported and called; the only way to exercise it is to run it the way a user
// does. That gap mattered when the 13 open-coded parse tails were factored
// into run(): the entire point of that change was that a usage body must
// survive a slow pipe, and nothing in the suite could have caught a regression
// that sent help to stderr, or let an argv error exit 0, or stranded the
// process on a pending handle once process.exit() stopped being called.
//
// Runs against dist/, matching `test:ci` (build && test). Builds once when
// dist is absent so a bare `npm test` on a fresh clone still works.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clientChoices } from "../client-aliases.js";
import { WARM_UP_GUARD_MS } from "./broker-bundle.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const cli = join(repoRoot, "dist", "index.js");

/** Newest mtime among the BUNDLED sources (tests are not bundled). Building
 *  only when dist/ is absent would let an edited index.ts run against a stale
 *  build -- a green that proves nothing, which is worse here than no test,
 *  since this file is the only coverage the dispatcher has. */
function newestSourceMtime(): number {
  const srcDir = join(repoRoot, "src");
  let newest = 0;
  for (const entry of readdirSync(srcDir, { recursive: true })) {
    const rel = String(entry);
    if (!rel.endsWith(".ts") || rel.includes("tests")) continue;
    const stat = statSync(join(srcDir, rel));
    if (stat.isFile() && stat.mtimeMs > newest) newest = stat.mtimeMs;
  }
  return newest;
}

/** Throwaway HOME for every child spawned by runCli. See the beforeAll. */
let workDir: string;

/** Per-spawn ceiling, kept BELOW vitest's 30s testTimeout (vitest.config.ts):
 *  at an equal value the two raced, and a hung CLI could surface as vitest's
 *  bare "Test timed out" instead of runCli's named "did not exit normally". */
const CLI_TIMEOUT_MS = 25_000;

beforeAll(() => {
  // The child must not read the developer's own MCP stack. HOME, USERPROFILE
  // and CLAUDE_CONFIG_DIR all point here, and it is also the child's cwd, so
  // the walk-up in config-loader.ts cannot reach this repo's project-local
  // `.yaw-mcp/` either. The sibling index-dispatch.test.ts learned this the
  // expensive way: with an un-isolated HOME its child loaded the real
  // bundles.json, PRE-WARMED the servers in it, and blew the timeout about
  // one run in four for a reason nothing in that file mentioned.
  workDir = mkdtempSync(join(tmpdir(), "yaw-mcp-cli-"));
  if (!existsSync(cli) || statSync(cli).mtimeMs < newestSourceMtime()) buildCli();
  warmUpCli();
}, 180_000 + WARM_UP_GUARD_MS);

function buildCli(): void {
  // npm on Windows is a .cmd shim, and Node refuses to exec one without a
  // shell since the CVE-2024-27980 fix -- same concession sidecars-cmd makes
  // for the same reason. Every argument here is a fixed literal.
  const isWindows = process.platform === "win32";
  try {
    execFileSync(isWindows ? "npm.cmd" : "npm", ["run", "build"], {
      cwd: repoRoot,
      // NOT "ignore": a tsup failure used to leave beforeAll throwing a bare
      // "Command failed", which took all of the tests below down with no
      // cause to act on. tsup names the offending file:line, so keep it.
      stdio: "pipe",
      encoding: "utf8",
      shell: isWindows,
    });
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `npm run build failed -- the CLI under test was not rebuilt (${e.message ?? "no message"}).\n--- build stdout ---\n${e.stdout ?? "(empty)"}\n--- build stderr ---\n${e.stderr ?? "(empty)"}`,
    );
  }
}

/** Run `--version` once, under a generous guard, before any test does. The
 *  first execution of a freshly esbuild-written bundle -- which is what
 *  tsup leaves in dist/ -- has been timed at 21.6-43.9s on the Windows ARM64
 *  box (broker-bundle.ts's header; its warmUp exists for the same reason).
 *  Paid by the first test, that cost lands inside its CLI_TIMEOUT_MS and
 *  fails it as a hang it is not. `--version` prints and exits in the
 *  dispatcher before any config is read. Run on every beforeAll, not only
 *  after a rebuild here: dist/ may have been rebuilt by anything since. */
function warmUpCli(): void {
  const res = spawnSync(process.execPath, [cli, "--version"], {
    encoding: "utf8",
    timeout: WARM_UP_GUARD_MS,
    cwd: workDir,
    env: childEnv(),
  });
  if (res.error || res.status !== 0) {
    const why = res.error ? res.error.message : `exit ${res.status ?? `signal ${res.signal}`}`;
    throw new Error(`yaw-mcp --version warm-up failed (${why}).\n--- stderr ---\n${res.stderr ?? "(empty)"}`);
  }
}

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** The env every child runs under. Scrub inherited YAW_MCP_* so a
 *  developer's own knobs cannot change which branch the child takes, then
 *  point every home-shaped lookup at workDir. YAW_MCP_AUTO_UPGRADE=0 is
 *  applied AFTER the scrub (which would delete it) to drop the startup
 *  registry check. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("YAW_MCP_")) delete env[k];
  }
  return { ...env, HOME: workDir, USERPROFILE: workDir, CLAUDE_CONFIG_DIR: workDir, YAW_MCP_AUTO_UPGRADE: "0" };
}

/** Run the built CLI. spawnSync gives the child PIPES rather than a tty,
 *  which is the condition the exitCode-instead-of-exit change exists for.
 *  The child is hermetic -- see the beforeAll note on workDir. */
function runCli(args: string[]): CliRun {
  const res = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: CLI_TIMEOUT_MS,
    cwd: workDir,
    env: childEnv(),
  });
  // Never collapse a spawn failure or a kill into a status number. The two
  // failure modes this file exists to catch -- a CLI that hangs now that
  // process.exit() is gone, and one that cannot start at all -- both used to
  // reach the assertion as `-1` and report "expected -1 to be 0", which names
  // neither of them.
  const status = res.status;
  if (res.error || status === null) {
    const why = res.error ? res.error.message : `killed by ${res.signal ?? "an unknown signal"}`;
    throw new Error(
      `yaw-mcp ${args.join(" ")}: did not exit normally -- ${why}. A ${CLI_TIMEOUT_MS / 1000}s timeout here means the CLI hung instead of exiting.\n--- stdout ---\n${res.stdout ?? "(empty)"}\n--- stderr ---\n${res.stderr ?? "(empty)"}`,
    );
  }
  return { code: status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("CLI dispatch -- help goes to stdout and exits 0", () => {
  it("prints a subcommand usage on the shared parse tail", () => {
    const r = runCli(["sidecars", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: yaw-mcp sidecars install [--yes] [--json]");
    expect(r.stderr, "usage went to stderr").toBe("");
  });

  it("prints install's multi-KB usage on the shared parse tail too", () => {
    // install signals --help as `{ ok: false, error: USAGE, help: true }` like
    // every sibling (it used to ride a successful parse and a branch of its own).
    const r = runCli(["install", "--help"]);
    expect(r.code).toBe(0);
    // DERIVED: a literal synopsis here would have to be edited by every
    // landing client and every landing alias, which is the collision the
    // derived lists exist to remove. The shape checks in
    // completion-cmd.test.ts are what stop the derivation being vacuous.
    expect(r.stdout).toContain(`Usage: yaw-mcp install <${clientChoices("install").join("|")}>`);
    expect(r.stderr).toBe("");
  });

  it("prints foundry's usage on the shared tail, driven by the parser's help flag", () => {
    // parseFoundryArgs returns `{ ok: false, error: FOUNDRY_USAGE, help: true }`
    // and index.ts hands that straight to run(), like every sibling. It used
    // to re-derive help by string identity (`error === FOUNDRY_USAGE`) and
    // spread that verdict OVER the flag, so a prefix or a trailing newline on
    // the usage body moved help to stderr with exit 2: `yaw-mcp foundry
    // --help | less` showed a blank pager. Nothing else in the repo runs this
    // branch, so this is the only thing that would go red if the identity
    // check came back.
    const r = runCli(["foundry", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: yaw-mcp foundry export");
    expect(r.stderr).toBe("");
  });

  it("dispatches the two call-ledger readers: usage on --help, and an empty ledger is exit 0", () => {
    const logsHelp = runCli(["logs", "--help"]);
    expect(logsHelp.code).toBe(0);
    expect(logsHelp.stdout).toContain("Usage: yaw-mcp logs [--server <ns>]");
    expect(logsHelp.stderr).toBe("");
    const statsHelp = runCli(["stats", "--help"]);
    expect(statsHelp.code).toBe(0);
    expect(statsHelp.stdout).toContain("Usage: yaw-mcp stats [--since <dur>] [--json]");
    expect(statsHelp.stderr).toBe("");
    // The hermetic home has no ledger: both answer rather than fail.
    const logs = runCli(["logs"]);
    expect(logs.code).toBe(0);
    expect(logs.stdout).toContain("No calls recorded yet");
    const stats = runCli(["stats", "--json"]);
    expect(stats.code).toBe(0);
    expect(JSON.parse(stats.stdout)).toMatchObject({ schemaVersion: 1, servers: [] });
    // An argv error is exit 2, on stderr.
    const bad = runCli(["logs", "--limit", "0"]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain("--limit needs a positive integer");
  });

  it("prints doctor's usage, which is hand-rolled rather than parser-driven", () => {
    const r = runCli(["doctor", "--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage: yaw-mcp doctor [--json]");
    expect(r.stderr).toBe("");
  });

  it("delivers the whole multi-KB top-level help through a pipe", () => {
    // THE regression the exitCode change exists to prevent: a synchronous
    // process.exit() force-flushes the event loop and can truncate a buffered
    // body when stdout is a pipe. Asserting the LAST line is what proves the
    // body arrived whole rather than merely started.
    const r = runCli(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("one install, every MCP server");
    expect(r.stdout, "help body was truncated before its final section").toContain(
      "Source: https://github.com/YawLabs/mcp",
    );
    expect(r.stdout.length).toBeGreaterThan(6000);
  });

  it("prints the version and exits 0", () => {
    const r = runCli(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^yaw-mcp \S+/);
    expect(r.stderr).toBe("");
  });
});

describe("CLI dispatch -- argv errors go to stderr and exit 2", () => {
  it("rejects an unknown subcommand flag", () => {
    const r = runCli(["sidecars", "--wat"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--wat");
    expect(r.stdout, "an argv error leaked onto stdout").toBe("");
  });

  it("rejects an unknown doctor argument", () => {
    const r = runCli(["doctor", "--bad"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown argument");
    expect(r.stdout).toBe("");
  });

  it("an argv error under --json leaves a parseable document on stdout, usage on stderr", () => {
    // A script piping stdout to a JSON parser must not receive zero bytes on
    // a usage failure; the human-readable usage stays on stderr as before.
    const r = runCli(["sidecars", "--wat", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--wat");
    const doc = JSON.parse(r.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.exitCode).toBe(2);
    expect(String(doc.error)).toContain("--wat");
  });

  it("threads --force through the hand-rolled reset-learning branch", () => {
    // Drives the REAL dispatcher on purpose. reset-learning does not ride the
    // generic run(...) tail that threads parsed options into a runner -- its
    // branch is hand-rolled, and it called runResetLearning() with no
    // arguments, so a --force the parser had just accepted was dropped before
    // it arrived. The confirmation gate then had no bypass and the command was
    // unusable off a TTY, which is every script and CI job.
    //
    // A unit test on the runner cannot catch this: runResetLearning({force:
    // true}) always honoured the flag. Only the dispatch is broken, so only a
    // spawn proves it. runCli's stdin is not a TTY, so an unbypassed
    // confirmation shows up as the off-TTY refusal.
    //
    // The state file MUST exist first. The confirmation is gated on it being
    // there -- a missing one falls straight through to the exit-0 no-op, so on
    // a bare HOME this passes whether or not --force survives the dispatcher.
    // The first version of this test did exactly that and its mutation
    // survived, which is the only reason the seeding is here.
    const stateFile = join(workDir, ".yaw-mcp", "state.json");
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ version: 2, learning: { gh: { dispatched: 3, succeeded: 2 } } }), "utf8");

    const r = runCli(["reset-learning", "--force"]);
    expect(r.stderr).not.toContain("Re-run with --force");
    expect(r.code).toBe(0);
    // The bypass has to have actually deleted it, not merely not-refused.
    expect(existsSync(stateFile)).toBe(false);
  });

  it("suggests the closest subcommand for a typo", () => {
    const r = runCli(["doctro"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown subcommand "doctro"');
    expect(r.stderr).toContain("doctor");
  });

  it("points a RETIRED subcommand at what replaced it", () => {
    // `servers` shipped for months and was then a deprecation stub for months
    // more, precisely so someone who typed it landed somewhere useful -- its own
    // header called itself a signpost. Deleting the stub removed the signpost
    // with it, and edit distance cannot recover this one: `servers` is 4 edits
    // from `secrets` and 5 from `status`, so the typo path offers nothing and
    // the user is told to go read --help. This is the replacement signpost.
    const r = runCli(["servers"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown subcommand "servers"');
    expect(r.stderr).toContain("yaw-mcp list");
    // Named as removed, not as a typo -- the user typed a real former command.
    expect(r.stderr).not.toContain("Did you mean");
  });

  it("suggests the closest flag for a long-flag typo", () => {
    // Without this branch the argv would fall through to runServer() and hang
    // as a stdio MCP server with no diagnostic -- so exiting at all is the
    // behaviour under test, not just the exit code.
    const r = runCli(["--versionn"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown flag "--versionn"');
    expect(r.stderr).toContain("--version");
  });
});
