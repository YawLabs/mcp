import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FLAG_ALIASES, KNOWN_SUBCOMMANDS, suggestFlag, suggestSubcommand } from "../subcommands.js";
import { BROKER_BUNDLE_HOOK_TIMEOUT_MS, useBrokerBundle } from "./broker-bundle.js";

// The dispatcher in index.ts runs at import time (top-level side effects),
// so it cannot be imported directly. The did-you-mean logic it uses lives
// in the side-effect-free ./subcommands.js helpers, which we test here.

describe("suggestSubcommand", () => {
  it("suggests a close subcommand for a bare typo", () => {
    expect(suggestSubcommand("instal")).toContain("install");
  });

  it("keeps `help` in the pool (halp -> help)", () => {
    // Regression: index.ts used to filter `help` out of the suggestion
    // pool, so `yaw-mcp halp` could never suggest `help`.
    expect(suggestSubcommand("halp")).toContain("help");
  });

  it("never suggests a leading-dash flag alias", () => {
    // Bare typos should only suggest real subcommands, not --help/-V etc.
    for (const input of ["versio", "hepl", "instal"]) {
      for (const s of suggestSubcommand(input)) {
        expect(s.startsWith("-")).toBe(false);
      }
    }
  });

  it("returns [] for a wild non-match", () => {
    expect(suggestSubcommand("zzzzzzzzzz")).toEqual([]);
  });

  it("respects the limit", () => {
    // The input has to produce MORE hits than the limit or the assertion is
    // vacuous. This was written as suggestSubcommand("set", 1) against the
    // Yaw Team surface; "set-active" was deleted five weeks later, "set" now
    // matches nothing, and `[].length <= 1` cannot fail however the clamp
    // behaves. "tru" is a prefix of `trust` (tier 1) and one edit from `try`
    // (tier 3), so the unclamped pool holds two.
    expect(suggestSubcommand("tru", 3).length).toBeGreaterThan(1);
    expect(suggestSubcommand("tru", 1)).toHaveLength(1);
  });
});

describe("suggestFlag", () => {
  it("suggests --version for a long typo like --versionn", () => {
    expect(suggestFlag("--versionn")).toContain("--version");
  });

  it("suggests --help for --hepl", () => {
    expect(suggestFlag("--hepl")).toContain("--help");
  });

  it("returns only known flag aliases", () => {
    const aliases = [...FLAG_ALIASES];
    for (const s of suggestFlag("--versionn")) {
      expect(aliases).toContain(s);
    }
  });

  it("suggests the alias for a case-variant of a long flag (--HELP -> --help)", () => {
    // Ship blocker regression: the "never suggest yourself" skip used to be
    // case-INSENSITIVE, so `--HELP` dropped `--help` from the candidate pool.
    // Every remaining alias is >2 edits away, so suggestFlag returned [] and
    // index.ts fell through to runServer -- booting a stdio MCP server that
    // hangs on a dead prompt with no output. The skip must be an exact RAW
    // match; index.ts already dispatches the raw spellings by === earlier.
    expect(suggestFlag("--HELP")).toEqual(["--help"]);
    expect(suggestFlag("--VERSION")).toEqual(["--version"]);
  });

  it("suggests the alias for a mixed-case variant (--Help / --Version)", () => {
    expect(suggestFlag("--Help")).toContain("--help");
    expect(suggestFlag("--VerSion")).toContain("--version");
  });

  it("never suggests itself for a raw-identical alias", () => {
    // Unreachable from index.ts (raw === dispatch happens first) but the
    // helper must not emit `unknown flag "--help". Did you mean: --help?`.
    for (const alias of FLAG_ALIASES) {
      expect(suggestFlag(alias)).not.toContain(alias);
    }
  });

  it("returns [] for short single-letter flags (no case-only hijack of -v as -V)", () => {
    // Length-gating keeps a lowercase `-v` from being suggested as `-V` by
    // a case-only match. [] no longer means "boot the server": index.ts
    // rejects EVERY unknown leading-dash arg with exit 2 -- an empty
    // suggestion list just yields the generic --help hint instead of a
    // did-you-mean.
    expect(suggestFlag("-v")).toEqual([]);
    expect(suggestFlag("-x")).toEqual([]);
  });

  it("returns [] for long flags with no close alias match", () => {
    expect(suggestFlag("--verbose")).toEqual([]);
    expect(suggestFlag("--config")).toEqual([]);
  });
});

describe("KNOWN_SUBCOMMANDS table", () => {
  it("includes foundry (dispatched in index.ts)", () => {
    expect(KNOWN_SUBCOMMANDS).toContain("foundry");
  });

  it("ends with the flag aliases", () => {
    // Containment is guaranteed by construction (the table spreads
    // ...FLAG_ALIASES), so a per-alias toContain loop asserted nothing the
    // declaration did not already make true. ORDER is the real claim in the
    // title, and it is load-bearing: suggestSubcommand filters the pool by
    // `startsWith("-")`, so an alias moved into the middle would sit among
    // the visible names and read as a subcommand to anyone scanning the
    // table.
    expect(KNOWN_SUBCOMMANDS.slice(-FLAG_ALIASES.length)).toEqual([...FLAG_ALIASES]);
  });

  it("lists exactly the subcommands index.ts dispatches", async () => {
    // Closes the loop the KNOWN_SUBCOMMANDS header describes but nothing
    // enforced: the table is hand-maintained against the dispatch chain, and
    // when commit 45a3462 removed the Yaw Team surface, login/logout/sync/
    // stats/token/set-active lingered here -- did-you-mean and shell
    // completion kept offering dead commands while every guard stayed green
    // (the completion drift guard compares SUBCOMMAND_SPEC against THIS
    // table, so a stale entry is consistent with itself).
    //
    // Source-text technique, same as the handler-order check below: index.ts
    // dispatches at import time and cannot be imported to be inspected.
    //
    // Anchored to the dispatch chain's own lines -- `if (` / `} else if (` at
    // column 0 -- rather than scraped from the whole file. A bare
    // `subcommand === "..."` regex over raw source also matched comments
    // (a note that QUOTES a retired branch would have kept it "dispatched")
    // and non-dispatch code (`parseToggleArgs(..., subcommand === "enable")`),
    // so the equality this test claims was against a set wider than the
    // chain. A compound line (`"enable" || "disable"`, the help aliases)
    // contributes every literal on it.
    const src = await readFile(INDEX_SRC, "utf8");
    const dispatchLines = src.split("\n").filter((line) => /^(?:if|\} else if) \(/.test(line));
    expect(dispatchLines.length).toBeGreaterThan(0);
    const dispatched = dispatchLines.flatMap((line) =>
      [...line.matchAll(/subcommand === "([^"]+)"/g)].map((m) => m[1]),
    );
    expect(dispatched.length).toBeGreaterThan(0);
    expect(new Set<string>(dispatched)).toEqual(new Set<string>(KNOWN_SUBCOMMANDS));
  });

  it("does not list removed or unknown subcommands in --help text", async () => {
    // Guards against help-text drift (issue #132): `servers` left the dispatch
    // chain and KNOWN_SUBCOMMANDS but stayed in --help. The test above keeps
    // KNOWN_SUBCOMMANDS equal to the dispatch chain; this one requires every
    // command --help names to be in it. One direction only -- a dispatched
    // command missing from --help is not checked.
    //
    // Commands are named in two shapes, from Quickstart down to Environment
    // variables, on lines indented exactly 4 spaces:
    //   - a numbered Quickstart step, where the command follows `yaw-mcp `
    //     after the step's label (`2. Verify setup   yaw-mcp doctor`);
    //   - a section entry, whose command column opens the line and ends at the
    //     first run of two or more spaces; aliases in it are comma-separated
    //     (`help, --help, -h`).
    // The column is cut at two spaces, not three, because
    // `call <ns> <tool> [json]` leaves only two before its description. Argument
    // groups (`<...>`, `[...]`) are dropped before the split on commas, so
    // `remove <slug>, rm <slug>` yields both names and the comma in
    // `bundles [list, match]` yields no alias. A step whose command column does
    // not match fails the test instead of dropping out. Commands mentioned
    // inside a description's prose are not checked.
    const src = await readFile(INDEX_SRC, "utf8");
    const helpStart = src.indexOf("Quickstart:");
    const helpEnd = src.indexOf("Environment variables:", helpStart);
    expect(helpStart).toBeGreaterThan(-1);
    expect(helpEnd).toBeGreaterThan(helpStart);
    const lines = src
      .slice(helpStart, helpEnd)
      .split("\n")
      .filter((line) => /^ {4}\S/.test(line));

    const fromQuickstart: string[] = [];
    const fromSections: string[] = [];
    const unparsedSteps: string[] = [];
    for (const line of lines) {
      if (/^ {4}\d+\. /.test(line)) {
        const name = line.match(/^ {4}\d+\. .+?\s{2,}yaw-mcp ([a-z][\w-]*)/)?.[1];
        if (name) fromQuickstart.push(name);
        else unparsedSteps.push(line);
      } else {
        const spec = line.slice(4).split(/ {2,}/)[0] ?? "";
        for (const alias of spec.replace(/<[^>]*>|\[[^\]]*\]/g, " ").split(",")) {
          const name = alias.trim().split(/\s+/)[0];
          if (name) fromSections.push(name);
        }
      }
    }

    expect(unparsedSteps, "Quickstart steps with no `yaw-mcp <command>` column").toEqual([]);
    expect(fromQuickstart.length).toBeGreaterThan(0);
    expect(fromSections.length).toBeGreaterThan(0);
    const known = new Set<string>(KNOWN_SUBCOMMANDS);
    const unknown = [...fromQuickstart, ...fromSections].filter((name) => !known.has(name));
    expect(unknown, "names --help lists that KNOWN_SUBCOMMANDS does not").toEqual([]);
  });
});

// --- index.ts run as a real process ------------------------------------
//
// The dispatcher's top-level side effects mean index.ts cannot be imported,
// so this suite bundles it the way the shipped binary is built (esbuild,
// esm, node target) into a throwaway dir and runs it as a real process.
//
// What runs here: the argv branches that must NOT reach runServer (an
// unknown or mis-cased flag), and a boot with an inert legacy env var that
// must still start. This block was called "runServer startup failure" and
// its header claimed to guard a regression -- `runServer()` was
// fire-and-forget, so a fatal startup rejection landed on the last-resort
// unhandledRejection handler: logged as a JSON line, no server started,
// process exiting 0 -- while not one test in it caused a startup failure.
// That regression is guarded now, but by SOURCE SHAPE rather than behavior:
// every startup path is fail-open by construction, so no input makes
// runServer() reject. See "keeps runServer()'s rejection on a real catch".
const INDEX_SRC = fileURLToPath(new URL("../index.ts", import.meta.url));

let workDir: string;
let bundlePath: string;
let releaseBundle: () => Promise<void> = async () => {};

async function runEntry(
  env: Record<string, string>,
  args: string[] = [],
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  // Scrub inherited YAW_MCP_* so a developer's own token / URL cannot
  // change which branch the child takes.
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(childEnv)) {
    if (k.startsWith("YAW_MCP_")) delete childEnv[k];
  }
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [bundlePath, ...args], {
      cwd: workDir,
      // HOME/USERPROFILE point at the throwaway workDir, and that is the
      // difference between a hermetic test and one that runs the developer's
      // MCP stack. Scrubbing YAW_MCP_* was never enough: config, state and
      // bundles.json are found through os.homedir() (USERPROFILE on Windows,
      // HOME elsewhere), not through an env var this loop can see. Without
      // the redirect the child loaded a real ~/.yaw-mcp/bundles.json and
      // PRE-WARMED the servers in it -- on a machine whose bundle contains
      // the docker-hosted `github` server with docker not running, the npipe
      // connect sat for ~9-11s, and together with the startup version check
      // it crossed the 15s guard below perhaps one run in four: SIGKILL,
      // code null, and a truncated stderr that failed the assertions here
      // for a reason nothing in this file mentioned. It reproduced outside
      // vitest, so it was never a runner problem. Isolated, the child does
      // no network-blocked work and exits in about a second.
      //
      // YAW_MCP_AUTO_UPGRADE=0 removes the last network call (the startup
      // "is there a newer version" check against the registry). It sits in
      // this object rather than in childEnv because the scrub above would
      // delete it; spreading `env` last still lets a case override it.
      //
      // LOG_LEVEL is pinned because the scrub above only reaches YAW_MCP_*
      // names and logger.ts also honours the unprefixed one: an inherited
      // LOG_LEVEL=warn or =error drops the info-level "yaw-mcp startup" line
      // the boot case asserts on.
      env: {
        ...childEnv,
        HOME: workDir,
        USERPROFILE: workDir,
        YAW_MCP_AUTO_UPGRADE: "0",
        LOG_LEVEL: "info",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    // If the fix regresses into a hang (server started despite a fatal
    // config), do not wedge the suite -- kill and let the assertion fail.
    //
    // The ceiling is for CONTENTION, not for the work -- the same reasoning
    // the beforeAll build timeout carries. It was sized for the first
    // execution of a freshly written bundle (esbuild wrote it then), which
    // cost 3.6-10.6x as much as running it again. Measured from inside
    // vitest on a Windows box with
    // on-access AV, three iterations of "build the bundle, run it cold, run
    // it warm":
    //
    //     build 26.6s | COLD 40.4s | warm 3.8s
    //     build  1.4s | COLD 15.7s | warm 4.4s
    //     build 23.9s | COLD 13.0s | warm 2.3s
    //
    // The old 15s guard fired on roughly one run in four; 25s was still
    // inside the observed range, so it went to 90s -- and a full-suite
    // release run on 2026-09-13 outlived even that, SIGKILLing the first
    // boot below with code null. buildBrokerBundle now has node write the
    // bundle (fast in that morning's probes, though the difference later
    // faded on its own) and runs it once before returning, so no runEntry
    // call is the bundle's first execution any more -- numbers in
    // broker-bundle.ts.
    //
    // 90s stays anyway. A real hang -- the thing this guard exists for -- is
    // unbounded, so a generous ceiling still catches it, and a tighter one
    // would only add a way to flake on a contended box.
    //
    // Every test that calls runEntry carries an explicit per-test timeout
    // ABOVE this value times the number of runEntry calls it makes -- 120s
    // for one call, 200s for the test that makes two. That ordering is
    // load-bearing: the guard firing is a
    // legible failure (SIGKILL, code null, an assertion naming what was
    // missing), while a vitest timeout reports only that the test was slow.
    // Raise one without the other and you trade the first shape for the
    // second.
    const guard = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("error", (err) => {
      clearTimeout(guard);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      clearTimeout(guard);
      resolvePromise({ code, stderr, stdout });
    });
  });
}

describe("index.ts entry, run as a real process", () => {
  beforeAll(async () => {
    // The bundle is the run's shared one, built and executed once by the
    // global setup before any test file started. The child's HOME and cwd are
    // this file's OWN temp dir -- see runEntry -- because e2e-round-trip runs
    // in parallel with this file and a shared home would mix their configs.
    ({ path: bundlePath, release: releaseBundle } = await useBrokerBundle("yaw-mcp-entry-"));
    workDir = await mkdtemp(join(tmpdir(), "yaw-mcp-entry-home-"));
    // The ceiling only matters on useBrokerBundle's fallback, which bundles
    // the whole dependency graph here (about 3.9 MB out, 2.5-4.4s standalone
    // when last measured) and runs it once while the rest of the unit
    // project's files run too -- on a loaded box that build alone has been
    // seen to exceed 60s. See BROKER_BUNDLE_HOOK_TIMEOUT_MS.
  }, BROKER_BUNDLE_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true });
    await releaseBundle();
  });

  // YAW_MCP_URL used to be hard-validated at load and a non-https,
  // non-loopback value aborted startup. yaw-mcp is local-only now: nothing
  // dials that URL, so the var is inert and MUST NOT brick the server. This
  // is the deprecation's regression guard -- a user with a stale
  // YAW_MCP_URL exported in their shell profile still gets a working server.
  it("boots normally with a would-be-unsafe YAW_MCP_URL instead of dying", async () => {
    const { code, stderr } = await runEntry({ YAW_MCP_URL: "http://evil.example.com" });
    // Exactly 0. runEntry spawns with stdin on "ignore", so the stdio
    // transport sees EOF and shuts down cleanly, and with HOME isolated
    // there is no bundles.json to pre-warm and no registry check to wait
    // on -- the child is consistently done in about a second.
    //
    // This used to accept `null` (SIGKILLed at the 15s guard) as a second
    // "healthy" shape, on the theory that a slow box could still be booting.
    // That was the un-isolated HOME leaking the developer's real servers in;
    // see runEntry. Accepting null also swallowed the exact regression the
    // guard exists to catch, since a genuine hang reports null too. 1 is the
    // old fatal-config abort this test guards against, 2 is an argv error.
    expect(code).toBe(0);
    // The old fatal line is gone, and nothing fell through to the
    // last-resort handler either.
    expect(stderr).not.toContain("yaw-mcp: apiBase");
    expect(stderr).not.toContain('"unhandledRejection"');
    // It got past config load and actually started.
    expect(stderr).toContain('"yaw-mcp startup"');
    // Above runEntry's 90s SIGKILL guard, deliberately -- see the note there.
    // This is the first runEntry in the file, so it is the one that used to
    // pay the cold-bundle cost (13-40s measured in vitest, and past the 90s
    // guard in a contended full-suite run on 2026-09-13). The run's global
    // setup now executes the bundle once before any test file starts, so this
    // run is never its first.
  }, 120_000);

  it("exits 2 on a mis-cased flag instead of booting a stdio server", async () => {
    // End-to-end proof for the suggestFlag case-variant fix: `yaw-mcp --HELP`
    // used to reach runServer and sit there as a stdio MCP server -- a dead
    // prompt with no output (this harness closes stdin, so it merely exited 0
    // instead of hanging like a real terminal would).
    const { code, stderr } = await runEntry({}, ["--HELP"]);
    expect(code).toBe(2);
    expect(stderr).toContain('unknown flag "--HELP"');
    expect(stderr).toContain("--help");
    // Warm whatever the test order (the bundle's warm-up ran before any test
    // file did), but kept above the guard for the reason runEntry's note gives:
    // the guard firing is the legible failure, a vitest timeout is not.
  }, 120_000);

  it("exits 2 on ANY unknown flag instead of booting a stdio server", async () => {
    // The pass-through defended "genuine server flags", but runServer reads
    // no argv and the installers write none -- so `yaw-mcp --verbose` (and
    // any `-x`) silently booted a stdio MCP server on a dead prompt: the
    // same ship-blocker shape as --HELP, minus the did-you-mean.
    const verbose = await runEntry({}, ["--verbose"]);
    expect(verbose.code).toBe(2);
    expect(verbose.stderr).toContain('unknown flag "--verbose"');
    expect(verbose.stderr).toContain("--help");
    const shortFlag = await runEntry({}, ["-x"]);
    expect(shortFlag.code).toBe(2);
    expect(shortFlag.stderr).toContain('unknown flag "-x"');
    // Two runEntry calls, so the timeout clears TWO 90s guards: at 120s a
    // slow first call followed by a hung second one would hit vitest's
    // timeout before the guard, the illegible shape runEntry's note warns of.
  }, 200_000);

  it("a secrets argv error under --json is ONE compact stdout line with the plain message", async () => {
    // run() used to put parseSecretsArgs' whole stderr envelope -- a JSON
    // string -- into the pretty document's `error`, so a script got the
    // message double-encoded across several lines. Now stdout is exactly one
    // line, and stderr keeps its envelope unchanged.
    const r = await runEntry({}, ["secrets", "get", "--json"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe(`${JSON.stringify({ ok: false, error: "<name> is required", exitCode: 2 })}\n`);
    expect(r.stderr).toContain(`${JSON.stringify({ ok: false, error: "<name> is required" })}\n`);
  }, 120_000);

  it("every other command's argv error under --json keeps run()'s pretty document", async () => {
    // The shared default stays pretty -- the layout add/call/update use for
    // their runtime {ok:false} documents. One document, plain message.
    const r = await runEntry({}, ["call", "--bogus", "--json"]);
    expect(r.code).toBe(2);
    const doc = JSON.parse(r.stdout) as { ok: boolean; error: string; exitCode: number };
    expect(r.stdout).toBe(`${JSON.stringify(doc, null, 2)}\n`);
    expect(doc.ok).toBe(false);
    expect(doc.exitCode).toBe(2);
    expect(doc.error).toContain('unknown flag "--bogus"');
  }, 120_000);

  it("keeps runServer()'s rejection on a real catch, not the last-resort handler", async () => {
    // The regression this block used to be NAMED for and never tested. A
    // behavioral version would need runServer() to actually reject, and
    // nothing makes it: loadYawMcpConfig turns every read/parse error into a
    // warning (readConfigAt), the migration and the project-dir walk-up each
    // carry their own .catch(), and server.start() is fire-and-forget with
    // its OWN .catch() that exits 1 without ever rejecting this promise. So
    // pin the shape that produced the bug instead -- `runServer()` must not
    // go back to being fire-and-forget, and its handler must print and set
    // exitCode 1 rather than process.exit(), which would truncate the stderr
    // write on a slow pipe the way every other branch in the file avoids.
    const src = await readFile(INDEX_SRC, "utf8");
    const callIdx = src.indexOf("runServer().catch(");
    expect(callIdx, "runServer() is fire-and-forget again -- a startup rejection would exit 0").toBeGreaterThan(-1);
    const handler = src.slice(callIdx, src.indexOf("});", callIdx));
    expect(handler).toContain("process.stderr.write(");
    expect(handler).toContain("process.exitCode = 1");
    expect(handler, "a synchronous exit here can truncate the stderr write").not.toContain("process.exit(");
  });

  it("still registers the last-resort handlers before the first await", async () => {
    // The exit-1 path must not be bought by deleting the net that covers
    // genuine post-startup rejections (e.g. a late-rejecting upstream
    // connect), which must keep logging without killing the server.
    //
    // The invariant is "before the FIRST await", so that is what gets
    // measured. Pinning the offset of one NAMED call (`await
    // loadYawMcpConfig(`) instead only proves the handlers precede that
    // particular line -- insert any other await above it and the assertion
    // still passes while the rejection window it guards is wide open again.
    //
    // Scoped to runServer's own body (it is the last function in the file,
    // so its closing brace is the first `}` in column 0 after the
    // declaration), and comments are stripped first: the prose above the
    // handlers says "before the first await below", and an unstripped search
    // would match that word and put the "first await" ahead of the very
    // registrations under test.
    const src = await readFile(INDEX_SRC, "utf8");
    const fnStart = src.indexOf("async function runServer(");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = src.indexOf("\n}", fnStart);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = src.slice(fnStart, fnEnd).replace(/\/\/.*$/gm, "");
    const rejectionIdx = body.indexOf('process.on("unhandledRejection"');
    const exceptionIdx = body.indexOf('process.on("uncaughtException"');
    const firstAwaitIdx = body.search(/\bawait\b/);
    expect(rejectionIdx).toBeGreaterThan(-1);
    expect(exceptionIdx).toBeGreaterThan(-1);
    expect(firstAwaitIdx).toBeGreaterThan(-1);
    expect(rejectionIdx).toBeLessThan(firstAwaitIdx);
    expect(exceptionIdx).toBeLessThan(firstAwaitIdx);
  });
});

/** Env names shipped code reads that are deliberately NOT in --help: OS,
 *  platform and runner plumbing yaw-mcp only CONSUMES. None of them is a knob
 *  a user would set to change yaw-mcp's behavior, which is what the help block
 *  documents. Anything read by src/ and not listed here must appear in the
 *  block -- add the doc line, not an entry here, unless the name genuinely
 *  belongs to this category. VITEST is NOT here on purpose: it changes what
 *  a spawned yaw-mcp does (every background feature off), so it is a
 *  documented switch even though no user sets it by hand. */
const UNDOCUMENTED_INTERNAL_ENV = new Set([
  "APPDATA",
  "ELECTRON_RUN_AS_NODE",
  "HOME",
  "LOCALAPPDATA",
  "MSYSTEM",
  "PATH",
  "USERPROFILE",
  "XDG_CACHE_HOME",
]);

describe("--help config-resolution block", () => {
  it("scopes the restart instruction to config.json and exempts bundles.json", async () => {
    // The block heads a list of config.json paths and then says "yaw-mcp reads
    // config at startup. Restart the MCP client ... after editing any config."
    // That is TRUE of config.json -- the profile really is read once per
    // session -- and FALSE of bundles.json, which is now re-read at every
    // meta-tool boundary. "any config" is the word that makes one sentence
    // cover both, so the block has to name which file it means.
    const src = await readFile(INDEX_SRC, "utf8");
    const start = src.indexOf("Config resolution");
    expect(start).toBeGreaterThan(-1);
    const block = src.slice(start, start + 900);

    expect(block).toContain("config.json");
    expect(block).not.toContain("after editing any config");
    // And it says the other half out loud rather than leaving the reader to
    // infer it from a section heading.
    expect(block).toContain("bundles.json");
  });
});

describe("--help environment variable coverage", () => {
  it("documents every live env knob", async () => {
    // The old shape checked four hardcoded names (YAW_MCP_REWARD_GRADER,
    // YAW_MCP_TOOL_EXPOSURE, YAW_MCP_ROUTE_EFFORT, MCP_LIST_TIMEOUT -- the
    // batch that had gone missing) and called itself "documents every live
    // env knob". It enumerated nothing, so the NEXT knob added without a doc
    // line was just as invisible, and the help footer points at
    // `yaw-mcp <subcommand> --help` for everything else, so no other surface
    // would name it either. Derive the set instead; the four are subsumed.
    const src = await readFile(INDEX_SRC, "utf8");
    const start = src.indexOf("Environment variables:");
    const end = src.indexOf("Config resolution");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    // Covers both YAW_MCP_-prefixed and unprefixed sections: the "without the
    // YAW_MCP_ prefix" heading sits between them and "Config resolution".
    const envBlock = src.slice(start, end);

    const srcDir = fileURLToPath(new URL("../", import.meta.url));
    const read: string[] = [];
    const helperReads: string[] = [];
    const envParamReads: string[] = [];
    for (const entry of readdirSync(srcDir, { recursive: true })) {
      const rel = String(entry);
      if (!rel.endsWith(".ts") || rel.includes("tests")) continue;
      const text = readFileSync(join(srcDir, rel), "utf8");
      // Comments are stripped first: prose that NAMES a variable is not a read
      // of it. This is a text scan, so try-cmd.ts's note that a Windows shell
      // var stored as `Github_Token` "answers to process.env.GITHUB_TOKEN"
      // counted as a live knob -- and GITHUB_TOKEN is an example of an UPSTREAM
      // server's credential, not something yaw-mcp reads or could honestly
      // document in its own --help. The `[^:]` guard keeps a `https://` inside
      // a string literal from swallowing the rest of its line.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      for (const m of code.matchAll(/process\.env\.([A-Z_]+)/g)) read.push(m[1]);
      for (const m of code.matchAll(/env\["([A-Z_]+)"\]/g)) read.push(m[1]);
      // An injected `env` param read by name (`env.YAW_MCP_PROTOCOL`), the
      // shape a knob takes once its reader accepts an env for tests -- four
      // documented knobs are read ONLY this way. Prefix-restricted: a bare
      // `env.X` would pull in plumbing (env.PATHEXT, env.WINDIR, env.DISPLAY,
      // env.XDG_DATA_HOME) that no --help should list. The lookbehind leaves
      // `process.env.X` to the first pattern, so this shape keeps its own floor.
      for (const m of code.matchAll(/(?<!process\.)\benv\.((?:YAW_MCP|MCP)_[A-Z0-9_]+)/g)) {
        read.push(m[1]);
        envParamReads.push(m[1]);
      }
      // The shared parsers in opt-out-env.ts take the variable NAME as their
      // first argument, so a knob read through them never spells
      // `process.env.X`. Match the call, with the name either as a literal
      // (`isFeatureEnabled("YAW_MCP_FOUNDRY")`) or as a module const
      // (`isFeatureEnabled(STDIO_OVERRIDE_ENV, env)`), resolved against this
      // file's `const NAME = "LITERAL"` declarations.
      const consts = new Map<string, string>();
      for (const m of code.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*"([A-Z][A-Z0-9_]*)"/g)) consts.set(m[1], m[2]);
      for (const m of code.matchAll(
        /\b(?:isFeatureEnabled|isFeatureDisabled|resolveNonNegativeIntEnv)\(\s*(?:"([A-Z][A-Z0-9_]*)"|([A-Z][A-Z0-9_]*)\b)/g,
      )) {
        const name = m[1] ?? consts.get(m[2]);
        // An identifier that is not a same-file string const is a scan miss,
        // not a knob: fail loudly rather than silently dropping the read.
        expect(name, `${rel}: helper call names ${m[2]}, which is not a same-file string const`).toBeDefined();
        if (name === undefined) continue;
        // server.ts's resolveIdleThreshold hands the helper a synthetic
        // one-key env ({ IDLE_THRESHOLD: raw }) after choosing between the
        // two real names, which process.env reads above already record.
        if (name === "IDLE_THRESHOLD") continue;
        read.push(name);
        helperReads.push(name);
      }
    }
    // Literal-name reads, `env.YAW_MCP_*` param reads and the opt-out-env.ts
    // helper calls; a knob reached through a destructured `env` param, or
    // under an unprefixed name through `env.X`, is still invisible, so this is
    // a floor on coverage, not a full census. The floors are the thing that
    // was missing, and each shape has its own so one regex rotting cannot hide
    // behind another's count.
    expect(
      new Set(helperReads).size,
      "the helper-call scan found almost nothing -- isFeatureEnabled/isFeatureDisabled/resolveNonNegativeIntEnv calls stopped matching",
    ).toBeGreaterThan(10);
    expect(
      new Set(envParamReads).size,
      "the env-param scan found almost nothing -- `env.YAW_MCP_*` reads stopped matching",
    ).toBeGreaterThanOrEqual(4);
    const knobs = [...new Set(read)].filter((n) => !UNDOCUMENTED_INTERNAL_ENV.has(n)).sort();
    expect(knobs.length, "the scan found almost nothing -- the regexes stopped matching").toBeGreaterThan(20);
    const missing = knobs.filter((n) => !envBlock.includes(n));
    expect(missing, "read by shipped code, absent from the --help Environment variables block").toEqual([]);
  });
});

describe("--help and the bundled-version pin", () => {
  // The lines of one help row: from the line that opens with `name` in the
  // row's own column to the next line at that same indent.
  const helpRow = (src: string, indent: number, name: string): string => {
    const lines = src.split("\n");
    const opener = `${" ".repeat(indent)}${name} `;
    const first = lines.findIndex((line) => line.startsWith(opener));
    expect(first, `no --help row opens with "${name}"`).toBeGreaterThan(-1);
    const sibling = new RegExp(`^ {${indent}}\\S`);
    let last = first + 1;
    while (last < lines.length && !sibling.test(lines[last])) last++;
    return lines.slice(first, last).join("\n").replace(/\s+/g, " ");
  };

  it("the upgrade row names the Yaw Terminal target and --latest", async () => {
    // On a Yaw Terminal machine `upgrade` plans the bundled version, which can
    // be a downgrade (upgrade-cmd's UPGRADE_USAGE says so); the one-line
    // summary said only "to the latest version".
    const row = helpRow(await readFile(INDEX_SRC, "utf8"), 4, "upgrade");
    expect(row).toContain("Yaw Terminal");
    expect(row).toContain("bundles");
    expect(row).toContain("--latest");
  });

  it("the YAW_MCP_AUTO_UPGRADE row covers the bundled-version alignment", async () => {
    // maybeAutoUpgrade checks the opt-out before it reads the pin, and with a
    // valid pin a global install never reaches the registry fetch.
    const row = helpRow(await readFile(INDEX_SRC, "utf8"), 4, "YAW_MCP_AUTO_UPGRADE");
    expect(row).toContain("Yaw Terminal");
    expect(row).toContain("no registry");
    expect(row).toContain("turns that off too");
  });
});
