// runHeal (src/heal-cmd.ts): what `yaw-mcp heal` prints and exits with.
//
// The audited defect: over a read-only config.toml holding a stale entry, the
// dry run said "Would re-point 1 stale entry", and the real run then said "No
// stale yaw-mcp entries found." and exited 0 -- with --json reporting healed
// [] and unhealable [] -- because the sweep logged the failed write and
// dropped it. The only trace was a raw EPERM log line naming a temp file.
//
// Most cases hand runHeal a SWEEP STUB (its second parameter), so the output
// for each outcome is pinned without touching a disk. The last describe runs
// the real sweep over a fake home: once through the sweep's `writeConfig`
// seam, which fails the write on every runner, and once over a real read-only
// file, which fails it only where the disk does (Windows).

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHealArgs, runHeal } from "../heal-cmd.js";
import {
  type FailedHeal,
  type HealedEntry,
  type HealResult,
  healStaleBrokerEntries,
  type HealOptions as SweepOptions,
  type UnhealableConfig,
} from "../heal-entries.js";
import { setLogSurface } from "../logger.js";
import { MIN_OAM_VERSION, type OamProbe } from "../oam-spawn.js";
import { describeWriteFailure } from "../write-failure.js";

/** Everything runHeal writes to the two process streams during one call. */
function captureStreams(): { stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return { stdout: () => out.join(""), stderr: () => err.join("") };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const CONFIG = process.platform === "win32" ? "C:\\Users\\u\\.codex\\config.toml" : "/home/u/.codex/config.toml";
const CLAUDE = process.platform === "win32" ? "C:\\Users\\u\\.claude.json" : "/home/u/.claude.json";
const GONE =
  process.platform === "win32"
    ? "C:\\gone\\node_modules\\@yawlabs\\mcp\\dist\\index.js"
    : "/gone/node_modules/@yawlabs/mcp/dist/index.js";
/** Stands in for any clause: runHeal prints `error` as the sweep words it. */
const READ_ONLY = `failed to write ${CONFIG}: it is read-only -- clear its read-only attribute (\`attrib -R "${CONFIG}"\`), then re-run`;

const FAILED: FailedHeal = {
  clientId: "codex-cli",
  scope: "user",
  path: CONFIG,
  from: GONE,
  to: "npx",
  error: READ_ONLY,
};
const HEALED: HealedEntry = { clientId: "claude-code", scope: "user", path: CLAUDE, from: GONE, to: "npx" };

/** A sweep that answers `result`, with every list it leaves out empty. */
function sweepOf(result: Partial<HealResult>): (opts: SweepOptions) => Promise<HealResult> {
  return async () => ({ healed: [], unhealable: [], failed: [], ...result });
}

/** The stderr block for FAILED alone, as a real run prints it. */
function failedBlock(verb: "could not" | "cannot"): string {
  return (
    `yaw-mcp heal: ${verb} re-point 1 stale entry:\n` +
    `  codex-cli (user): ${CONFIG}\n` +
    `    still -> ${GONE}\n` +
    `    ${READ_ONLY}\n` +
    "It still names a launch file that no longer exists, so its client cannot start yaw-mcp -- fix what the line above says, then re-run `yaw-mcp heal`.\n"
  );
}

describe("runHeal -- a stale entry the sweep could not re-point", () => {
  it("says so on stderr -- the file, why, and the step -- never 'No stale yaw-mcp entries found.', and exits 1", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({}, sweepOf({ failed: [FAILED] }));
    expect(exitCode).toBe(1);
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe(failedBlock("could not"));
  });

  it("--json lists it under a new `failed` field, keeps the four fields it had, and exits 1", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({ json: true }, sweepOf({ failed: [FAILED] }));
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(io.stdout()) as Record<string, unknown>;
    expect(parsed).toEqual({ healed: [], unhealable: [], failed: [FAILED], count: 0, dryRun: false, readOnly: false });
    // The error still reaches a person reading stderr; stdout stays pure JSON.
    expect(io.stderr()).toBe(failedBlock("could not"));
  });

  it("--quiet drops the transcript but not the error or the exit code", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({ quiet: true }, sweepOf({ failed: [FAILED] }));
    expect(exitCode).toBe(1);
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe(failedBlock("could not"));
  });

  it("--dry-run words a refusal it can already see in the present tense, and exits 1", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({ dryRun: true }, sweepOf({ failed: [FAILED] }));
    expect(exitCode).toBe(1);
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe(failedBlock("cannot"));
  });

  it("prints a repair that landed as before, then the failure after a blank line, and exits 1", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({}, sweepOf({ healed: [HEALED], failed: [FAILED] }));
    expect(exitCode).toBe(1);
    expect(io.stdout()).toBe(
      `Re-pointed 1 stale entry:\n  claude-code (user): ${CLAUDE}\n    was -> ${GONE}\n    now -> npx\n\n` +
        "Restart the affected client(s) to pick this up.\n",
    );
    expect(io.stderr()).toBe(`\n${failedBlock("could not")}`);
  });

  it("counts several in the plural", async () => {
    const io = captureStreams();
    const second: FailedHeal = { ...FAILED, clientId: "cursor", path: CLAUDE, error: `failed to write ${CLAUDE}: EIO` };
    const { exitCode } = await runHeal({}, sweepOf({ failed: [FAILED, second] }));
    expect(exitCode).toBe(1);
    expect(io.stderr()).toBe(
      "yaw-mcp heal: could not re-point 2 stale entries:\n" +
        `  codex-cli (user): ${CONFIG}\n    still -> ${GONE}\n    ${READ_ONLY}\n` +
        `  cursor (user): ${CLAUDE}\n    still -> ${GONE}\n    failed to write ${CLAUDE}: EIO\n` +
        "Each still names a launch file that no longer exists, so its client cannot start yaw-mcp -- fix what each entry's last line says, then re-run `yaw-mcp heal`.\n",
    );
  });
});

describe("runHeal -- the sweep itself throws", () => {
  it("prints the reason on stderr, writes nothing to stdout, and exits 1", async () => {
    // The sweep catches a per-file problem itself, so reaching runHeal's catch
    // means the whole run went wrong. This line is its ONLY surface: the app
    // maps any non-zero exit to a benign "skipped (exit N)" -- the same line an
    // older broker that does not know this verb prints -- so an unreported
    // throw would read as a no-op forever. Both arms of the message are pinned:
    // an Error's own text, and String(e) for anything else thrown.
    let io = captureStreams();
    const { exitCode } = await runHeal({}, async () => {
      throw new Error("boom");
    });
    expect(exitCode).toBe(1);
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe("yaw-mcp heal: boom\n");

    vi.restoreAllMocks();
    io = captureStreams();
    const plain = await runHeal({}, async () => {
      throw "plain";
    });
    expect(plain.exitCode).toBe(1);
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toBe("yaw-mcp heal: plain\n");
  });
});

describe("parseHealArgs -- the flag table the dispatcher reads", () => {
  it("--help and -h ask for help; an unknown option names itself above the usage; the three real flags each parse", () => {
    // `help: true` is what sends a help request to the exit-0 usage path while
    // every other refusal exits 2, so a typo'd flag MUST come back without it --
    // and with the offending flag named above the usage, since USAGE alone
    // would leave the user hunting for what was rejected. USAGE is not
    // exported, so both assertions key on the opening line of each string.
    for (const arg of ["--help", "-h"]) {
      const r = parseHealArgs([arg]);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.help).toBe(true);
        expect(r.error.startsWith("Usage: yaw-mcp heal")).toBe(true);
      }
    }

    const bogus = parseHealArgs(["--bogus"]);
    expect(bogus.ok).toBe(false);
    if (!bogus.ok) {
      expect(bogus.error.startsWith("yaw-mcp heal: unknown option --bogus")).toBe(true);
      expect(bogus.help).toBeUndefined();
    }

    expect(parseHealArgs(["--json"])).toEqual({ ok: true, options: { json: true } });
    expect(parseHealArgs(["--dry-run"])).toEqual({ ok: true, options: { dryRun: true } });
    expect(parseHealArgs(["--quiet"])).toEqual({ ok: true, options: { quiet: true } });
  });
});

describe("runHeal -- the outcomes that were already right keep their output and exit 0", () => {
  const UNHEALABLE: UnhealableConfig = { clientId: "codex-cli", scope: "user", path: CONFIG, reason: "malformed" };

  it("a clean sweep", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({}, sweepOf({}));
    expect(exitCode).toBe(0);
    expect(io.stdout()).toBe("No stale yaw-mcp entries found.\n");
    expect(io.stderr()).toBe("");
  });

  it("a clean sweep with a config it could not check", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({}, sweepOf({ unhealable: [UNHEALABLE] }));
    expect(exitCode).toBe(0);
    expect(io.stdout()).toBe(
      "No stale yaw-mcp entries found.\n\n1 config could not be checked:\n" +
        `  codex-cli (user): ${CONFIG} -- malformed\nRun \`yaw-mcp doctor\` for what each one needs.\n`,
    );
    expect(io.stderr()).toBe("");
  });

  it("a repair, as JSON", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({ json: true }, sweepOf({ healed: [HEALED] }));
    expect(exitCode).toBe(0);
    expect(JSON.parse(io.stdout())).toEqual({
      healed: [HEALED],
      unhealable: [],
      failed: [],
      count: 1,
      dryRun: false,
      readOnly: false,
    });
    expect(io.stderr()).toBe("");
  });

  it("under YAW_MCP_READONLY_DIAGNOSTICS says it checked nothing, never 'No stale yaw-mcp entries found.'", async () => {
    // The sweep returns before reading any config, so its empty lists are
    // "not checked", and the old transcript claimed a clean scan.
    const io = captureStreams();
    const { exitCode } = await runHeal({}, sweepOf({ skipped: "read-only" }));
    expect(exitCode).toBe(0);
    expect(io.stdout()).toBe("");
    expect(io.stderr()).toContain("not checked -- YAW_MCP_READONLY_DIAGNOSTICS is set");

    const json = captureStreams();
    await runHeal({ json: true }, sweepOf({ skipped: "read-only" }));
    expect(JSON.parse(json.stdout())).toEqual({
      healed: [],
      unhealable: [],
      failed: [],
      count: 0,
      dryRun: false,
      readOnly: true,
    });
  });

  it("the read-only marker comes from the real sweep, not only the seam", async () => {
    // Pinned to a fake home holding a stale entry, with both oam seams
    // stubbed: the gate under test is the only thing between this case and a
    // writing sweep, so if it ever regresses the sweep rewrites this temp file
    // (and the byte check below goes red) rather than the developer's real
    // client configs.
    const home = mkdtempSync(join(tmpdir(), "yaw-heal-cmd-ro-"));
    try {
      const config = join(home, ".codex", "config.toml");
      mkdirSync(dirname(config), { recursive: true });
      const dead = join(home, "gone", "node_modules", "@yawlabs", "mcp", "dist", "index.js");
      const before = `[mcp_servers.mcp]\ncommand = "oam"\nargs = ["run", "--no-check", ${JSON.stringify(dead)}]\n`;
      writeFileSync(config, before);
      const io = captureStreams();
      const { exitCode } = await runHeal({}, (opts) =>
        healStaleBrokerEntries({
          ...opts,
          home,
          cwd: home,
          env: { YAW_MCP_READONLY_DIAGNOSTICS: "1" },
          // oam absent: the rebuilt entry would be the npx one.
          oamProbe: () => ({
            bin: null,
            binPath: null,
            version: null,
            belowMin: false,
            failure: null,
            failureDetail: null,
          }),
          resolveOamEntry: () => null,
        }),
      );
      expect(exitCode).toBe(0);
      expect(io.stdout()).not.toContain("No stale yaw-mcp entries found.");
      expect(io.stderr()).toContain("YAW_MCP_READONLY_DIAGNOSTICS");
      expect(readFileSync(config, "utf8")).toBe(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("under read-only, --json --dry-run reports dryRun alongside readOnly, and --quiet drops the note", async () => {
    // The consumer that reads heal --json (the Yaw app's poller) reads
    // `dryRun` and `readOnly` together; and --quiet, which drops every other
    // transcript line, must drop this one too -- its stderr channel is not
    // the error channel.
    const io = captureStreams();
    await runHeal({ json: true, dryRun: true, quiet: true }, sweepOf({ skipped: "read-only" }));
    expect(JSON.parse(io.stdout())).toEqual({
      healed: [],
      unhealable: [],
      failed: [],
      count: 0,
      dryRun: true,
      readOnly: true,
    });
    expect(io.stderr()).toBe("");
  });

  it("names the project for each local-scope entry, so one file's entries are not N identical lines", async () => {
    // ~/.claude.json holds one container per project, and the sweep reaches
    // them all; every line used to read `claude-code (local): <file>`.
    const a: HealedEntry = { ...HEALED, scope: "local", project: "/work/a" };
    const b: HealedEntry = { ...HEALED, scope: "local", project: "/work/b" };
    const io = captureStreams();
    const { exitCode } = await runHeal({}, sweepOf({ healed: [a, b] }));
    expect(exitCode).toBe(0);
    expect(io.stdout()).toContain(`  claude-code (local): ${CLAUDE} (project /work/a)\n`);
    expect(io.stdout()).toContain(`  claude-code (local): ${CLAUDE} (project /work/b)\n`);
    const json = captureStreams();
    await runHeal({ json: true }, sweepOf({ healed: [a, b] }));
    expect((JSON.parse(json.stdout()) as { healed: HealedEntry[] }).healed.map((h) => h.project)).toEqual([
      "/work/a",
      "/work/b",
    ]);
  });

  it("--dry-run --json is told apart from a live --json by `dryRun`, with the same `healed` and `count`", async () => {
    // The sweep's `healed` under a dry run is the entries it WOULD re-point,
    // and `count` is its length either way; `dryRun: true` is what says
    // nothing was written. A reader that keys on `count` alone reads a plan
    // as a repair, which is why the field is part of the shape.
    const io = captureStreams();
    const { exitCode } = await runHeal({ json: true, dryRun: true }, sweepOf({ healed: [HEALED] }));
    expect(exitCode).toBe(0);
    expect(JSON.parse(io.stdout())).toEqual({
      healed: [HEALED],
      unhealable: [],
      failed: [],
      count: 1,
      dryRun: true,
      readOnly: false,
    });
  });

  it("prints a healed entry's project-local note under it, in the transcript only", async () => {
    const noted: HealedEntry = {
      ...HEALED,
      to: "/repo/node_modules/@yawlabs/mcp/dist/index.js",
      note: "that path is a project-local install.",
    };
    let io = captureStreams();
    expect((await runHeal({}, sweepOf({ healed: [noted] }))).exitCode).toBe(0);
    expect(io.stdout()).toBe(
      `Re-pointed 1 stale entry:\n  claude-code (user): ${CLAUDE}\n    was -> ${GONE}\n    now -> ${noted.to}\n` +
        "    Note: that path is a project-local install.\n\nRestart the affected client(s) to pick this up.\n",
    );
    vi.restoreAllMocks();
    // Under --json the note is a field of the entry, not a line of its own.
    io = captureStreams();
    await runHeal({ json: true }, sweepOf({ healed: [noted] }));
    expect((JSON.parse(io.stdout()) as HealResult).healed[0].note).toBe("that path is a project-local install.");
  });

  it("a failed repair beside a config it could not check: the list opens stdout with no blank line above it", async () => {
    const io = captureStreams();
    const { exitCode } = await runHeal({}, sweepOf({ unhealable: [UNHEALABLE], failed: [FAILED] }));
    expect(exitCode).toBe(1);
    expect(io.stdout().startsWith("1 config could not be checked:\n")).toBe(true);
    expect(io.stderr()).toBe(`\n${failedBlock("could not")}`);
  });
});

// ---------------------------------------------------------------------------
// The real sweep over a fake home
// ---------------------------------------------------------------------------

/** Whether this machine refuses to REPLACE a file made read-only with chmod --
 *  what the read-only run below needs, since the sweep's write is a rename
 *  onto the file (atomic-write.ts). Windows does: chmod 0o444 sets the
 *  read-only attribute, and a rename onto such a file fails EPERM. POSIX does
 *  not: rename(2) asks the DIRECTORY for write access, never the file it
 *  replaces. Asked of the disk rather than assumed from the platform (the same
 *  probe target-codex-cli.test.ts runs for install). */
const READ_ONLY_BLOCKS_REPLACE: boolean = (() => {
  const dir = mkdtempSync(join(tmpdir(), "yaw-mcp-heal-ro-probe-"));
  const target = join(dir, "target");
  try {
    writeFileSync(target, "a");
    writeFileSync(join(dir, "other"), "b");
    chmodSync(target, 0o444);
    try {
      renameSync(join(dir, "other"), target);
      return false;
    } catch {
      return true;
    }
  } finally {
    try {
      chmodSync(target, 0o666);
    } catch {
      // Already gone or never made; the rmSync below copes either way.
    }
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe("yaw-mcp heal over a config it cannot write -- the audited run", () => {
  const OAM_BIN = process.platform === "win32" ? "C:\\tools\\oam.exe" : "/usr/local/bin/oam";
  const probe = (): OamProbe => ({
    bin: "oam",
    binPath: OAM_BIN,
    version: MIN_OAM_VERSION,
    belowMin: false,
    failure: null,
    failureDetail: null,
  });
  const DEAD =
    process.platform === "win32"
      ? "C:\\Users\\x\\scoop\\apps\\yaw\\2.1.2\\resources\\app.asar.unpacked\\node_modules\\@yawlabs\\mcp\\dist\\index.js"
      : "/opt/yaw/2.1.2/resources/node_modules/@yawlabs/mcp/dist/index.js";

  let home: string;
  let liveEntry: string;
  let config: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-heal-cmd-"));
    const pkgDir = join(home, "live", "node_modules", "@yawlabs", "mcp", "dist");
    mkdirSync(pkgDir, { recursive: true });
    liveEntry = join(pkgDir, "index.js");
    writeFileSync(liveEntry, "// broker\n");
    config = join(home, ".codex", "config.toml");
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(
      config,
      `[mcp_servers.mcp]\ncommand = ${JSON.stringify(OAM_BIN)}\nargs = ["run", "--no-check", ${JSON.stringify(DEAD)}]\n`,
    );
    // What the dispatcher sets for every subcommand: warnings as plain lines,
    // the server's info telemetry dropped.
    // YAW_MCP_LOG_LEVEL is cleared too: a recognised one wins over LOG_LEVEL
    // and also switches the cli surface to the structured stream, which the
    // exact stderr checks below would not match.
    vi.stubEnv("LOG_LEVEL", undefined);
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    setLogSurface("cli");
  });

  afterEach(() => {
    setLogSurface("server");
    try {
      chmodSync(config, 0o666);
    } catch {
      // Not made read-only by this case, or already gone.
    }
    rmSync(home, { recursive: true, force: true });
  });

  /** The real sweep, pinned to the fake home. `env: {}` keeps an ambient
   *  CLAUDE_CONFIG_DIR or CODEX_HOME from sending it to a real file. */
  function sweepIn(extra: Partial<SweepOptions> = {}): (opts: SweepOptions) => Promise<HealResult> {
    return (opts) =>
      healStaleBrokerEntries({
        ...opts,
        home,
        cwd: home,
        env: {},
        oamProbe: probe,
        resolveOamEntry: () => liveEntry,
        ...extra,
      });
  }

  it("the dry run lists the entry as one it would re-point; the live run reports that entry as failed and exits 1 (seam, every runner)", async () => {
    const before = readFileSync(config, "utf8");
    const tmp = `${config}.tmp-4242-1790344914194-1`;
    const err = Object.assign(new Error(`EPERM: operation not permitted, rename '${tmp}' -> '${config}'`), {
      code: "EPERM",
      syscall: "rename",
      path: tmp,
      dest: config,
    });
    const refuse = sweepIn({
      writeConfig: async () => {
        throw err;
      },
    });

    // A dry run writes nothing, so it never meets the refused write: it lists
    // the entry and exits 0, as install's dry run does over the same file.
    // The live run is where the failure has to show.
    let io = captureStreams();
    expect((await runHeal({ dryRun: true }, refuse)).exitCode).toBe(0);
    expect(io.stdout()).toBe(
      `Would re-point 1 stale entry:\n  codex-cli (user): ${config}\n    was -> ${DEAD}\n    now -> ${liveEntry}\n`,
    );
    vi.restoreAllMocks();

    io = captureStreams();
    expect((await runHeal({}, refuse)).exitCode).toBe(1);
    expect(io.stdout()).toBe("");
    // One report, in the command's words: no raw log line beside it.
    expect(io.stderr()).toBe(
      "yaw-mcp heal: could not re-point 1 stale entry:\n" +
        `  codex-cli (user): ${config}\n    still -> ${DEAD}\n    ${describeWriteFailure(config, err)}\n` +
        "It still names a launch file that no longer exists, so its client cannot start yaw-mcp -- fix what the line above says, then re-run `yaw-mcp heal`.\n",
    );
    vi.restoreAllMocks();

    io = captureStreams();
    expect((await runHeal({ json: true }, refuse)).exitCode).toBe(1);
    const parsed = JSON.parse(io.stdout()) as HealResult & { count: number };
    expect(parsed.healed).toEqual([]);
    expect(parsed.count).toBe(0);
    expect(parsed.failed.map((f) => [f.path, f.from, f.error])).toEqual([
      [config, DEAD, describeWriteFailure(config, err)],
    ]);
    expect(readFileSync(config, "utf8")).toBe(before);
  });

  it.skipIf(process.platform !== "win32" || !READ_ONLY_BLOCKS_REPLACE)(
    "a real read-only config.toml: names the file and how to clear the attribute, exits 1, writes nothing",
    async () => {
      // Windows only: see READ_ONLY_BLOCKS_REPLACE. This is the audited run
      // itself -- the raw error named config.toml.tmp-<pid>-... and said
      // nothing to do.
      const before = readFileSync(config, "utf8");
      chmodSync(config, 0o444);
      const io = captureStreams();
      expect((await runHeal({}, sweepIn())).exitCode).toBe(1);
      expect(io.stdout()).toBe("");
      expect(io.stderr()).toBe(
        "yaw-mcp heal: could not re-point 1 stale entry:\n" +
          `  codex-cli (user): ${config}\n    still -> ${DEAD}\n` +
          `    failed to write ${config}: it is read-only -- clear its read-only attribute (\`attrib -R "${config}"\`), then re-run\n` +
          "It still names a launch file that no longer exists, so its client cannot start yaw-mcp -- fix what the line above says, then re-run `yaw-mcp heal`.\n",
      );
      expect(io.stderr()).not.toContain(".tmp-");
      expect(readFileSync(config, "utf8")).toBe(before);
      expect(readdirSync(dirname(config))).toEqual(["config.toml"]);
    },
  );
});
