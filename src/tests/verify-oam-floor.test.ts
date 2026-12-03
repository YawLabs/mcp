// scripts/verify-oam-floor.mjs -- the only thing allowed to raise
// MIN_OAM_VERSION, and the gate release.sh runs in step 1.
//
// Three harness shapes, none of which needs oam on the machine:
//
//   PURE -- the version helpers, the floor reader and the three-file raise are
//   pure functions over strings, driven directly. The comparator is pinned to
//   the package's own compareVersions so the script's copy (node cannot import
//   the .ts) cannot drift from what the broker enforces at spawn time.
//
//   STUBBED SPAWN -- `oam --version` goes through an injected spawn that plays
//   back a scripted child, and the hosting probe through an injected function,
//   so every branch of the run (absent oam, wrong OAM_BIN, a probe that fails,
//   an oam below / at / above the floor, --raise on each) is driven without a
//   process. The one real spawn is the probe itself, run against node hosting
//   the same server oam would host, which is how the probe and the server get
//   verified on a machine with no oam.
//
//   SUBPROCESS -- the script as `npm run verify:oam-floor` runs it, with
//   OAM_BIN pointed at nothing, to pin the CLI wiring: the FAIL line, the exit
//   code, and that it installs nothing.

import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, describe, expect, it, vi } from "vitest";
import { isMainModule as depsIsMainModule } from "../../scripts/check-installed-deps.mjs";
import {
  BLOCK_HEAD,
  compareVersions,
  ERAS,
  FLOOR_CHANGELOG,
  FLOOR_SRC,
  FLOOR_TEST,
  HOSTED,
  installCommand,
  isMainModule,
  isPrerelease,
  oamVersion,
  PROBE_SERVER,
  parseArgs,
  parseVersion,
  probeHosting,
  REPO_ROOT,
  raiseFloorText,
  readFloor,
  renderFloorBlock,
  resolveOamBin,
  TAG,
  today,
  type VerifyDeps,
  verifyOamFloor,
} from "../../scripts/verify-oam-floor.mjs";
import { compareVersions as brokerCompare, MIN_OAM_VERSION, parseOamVersion } from "../oam-spawn.js";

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

// ---------------------------------------------------------------------------
// PURE
// ---------------------------------------------------------------------------

describe("verify-oam-floor version helpers", () => {
  it("compares versions exactly as the broker's compareVersions does", () => {
    // The script cannot import src/oam-spawn.ts, so it carries a copy. Every
    // pair here is one the broker's own tests care about: numeric parts,
    // prerelease precedence, build metadata, and unparseable input.
    const pairs: [string, string][] = [
      ["0.16.3", "0.16.3"],
      ["0.16.2", "0.16.3"],
      ["0.9.9", "0.10.0"],
      ["1.0.0", "0.99.99"],
      ["0.17.0-rc.1", "0.17.0"],
      ["0.17.0-rc.1", "0.17.0-rc.2"],
      ["0.17.0-rc.10", "0.17.0-rc.9"],
      ["0.17.0-alpha", "0.17.0-alpha.1"],
      ["0.17.0-1", "0.17.0-a"],
      ["0.16.3+build.5", "0.16.3"],
      ["v0.16.3", "0.16.3"],
      ["garbage", "0.16.3"],
    ];
    for (const [a, b] of pairs) {
      expect(Math.sign(compareVersions(a, b)), `${a} vs ${b}`).toBe(Math.sign(brokerCompare(a, b)));
      expect(Math.sign(compareVersions(b, a)), `${b} vs ${a}`).toBe(Math.sign(brokerCompare(b, a)));
    }
  });

  it("parses `oam --version` output the way parseOamVersion does", () => {
    for (const out of ["oam 0.16.3", "oam 0.16.3\n", "0.17.0-rc.1+sha.abc", "oam version: 1.2.3 (x64)", "no version"]) {
      expect(parseVersion(out), out).toBe(parseOamVersion(out));
    }
  });

  it("knows a prerelease from a release", () => {
    expect(isPrerelease("0.17.0-rc.1")).toBe(true);
    expect(isPrerelease("0.17.0")).toBe(false);
    expect(isPrerelease("0.17.0+build")).toBe(false);
    expect(isPrerelease("nope")).toBe(false);
  });

  it("parses --raise and --help, and refuses anything else", () => {
    expect(parseArgs([])).toEqual({ ok: true, raise: false, help: false });
    expect(parseArgs(["--raise"])).toEqual({ ok: true, raise: true, help: false });
    expect(parseArgs(["--help"])).toMatchObject({ ok: true, help: true });
    const bad = parseArgs(["--raise", "--bogus"]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("unknown option --bogus");
  });

  it("lets --help win when --raise rides along, so asking for usage never raises the floor", () => {
    // The CLI prints usage and exits before verifyOamFloor is reached, so the
    // help answer must report help. Both orders, since a raise typo
    // (`--raise --hlep`, then a --help) is when a user wants the usage text.
    // Exact, not toMatchObject: `raise` must come back false, so nothing
    // downstream can act on a raise the user never asked for.
    expect(parseArgs(["--raise", "--help"])).toEqual({ ok: true, raise: false, help: true });
    expect(parseArgs(["--help", "--raise"])).toEqual({ ok: true, raise: false, help: true });
  });

  it("dates the changelog block in LOCAL time, so a run near midnight is not filed a day off", () => {
    // The day stamp is the operator's day, and node's dynamic TZ support makes
    // that checkable rather than a coincidence of the hour the suite runs at.
    // The instant below is 2026-03-02 in UTC but 2026-03-01 21:30 in
    // America/Los_Angeles (UTC-8), so the two answers differ by a day and a
    // UTC-based stamp cannot pass. A test that only compared today() to a
    // local-time literal computed at the same instant would agree with a UTC
    // implementation for all but the few hours around local midnight.
    vi.useFakeTimers();
    const savedTz = process.env.TZ;
    try {
      process.env.TZ = "America/Los_Angeles";
      vi.setSystemTime(new Date("2026-03-02T05:30:00Z"));
      expect(new Date().toISOString().slice(0, 10), "the fixture's UTC day").toBe("2026-03-02");
      expect(today()).toBe("2026-03-01");
    } finally {
      vi.useRealTimers();
      if (savedTz === undefined) delete process.env.TZ;
      else process.env.TZ = savedTz;
    }
  });

  it("resolves the binary the way the broker's probe does", () => {
    expect(resolveOamBin({}, "linux")).toEqual({ bin: "oam", explicit: false });
    expect(resolveOamBin({}, "win32")).toEqual({ bin: "oam.exe", explicit: false });
    expect(resolveOamBin({ OAM_BIN: "/opt/oam/bin/oam" }, "win32")).toEqual({
      bin: "/opt/oam/bin/oam",
      explicit: true,
    });
    expect(installCommand("win32")).toContain("install.ps1");
    expect(installCommand("darwin")).toContain("install.sh");
  });
});

describe("verify-oam-floor readFloor", () => {
  it("reads the real MIN_OAM_VERSION out of src/oam-spawn.ts", () => {
    // The regex and the constant's spelling are a contract: a reformatted
    // line would make the verifier -- and so release.sh's gate -- stop dead.
    expect(readFloor(readFileSync(join(REPO_ROOT, FLOOR_SRC), "utf8"))).toBe(MIN_OAM_VERSION);
  });

  it("refuses a source with no MIN_OAM_VERSION line, and one with two", () => {
    expect(() => readFloor("export const OTHER = 1;\n")).toThrow("expected exactly one MIN_OAM_VERSION line, found 0");
    const two = 'export const MIN_OAM_VERSION = "0.1.0";\nexport const MIN_OAM_VERSION = "0.2.0";\n';
    expect(() => readFloor(two)).toThrow("found 2");
  });
});

/** The three files a raise touches, shaped like the real ones. */
function fixture(floor = "0.16.3", ratchet = floor) {
  return {
    src: ["// fixture", "/** doc */", `export const MIN_OAM_VERSION = "${floor}";`, "export const OTHER = 1;", ""].join(
      "\n",
    ),
    test: ['describe("MIN_OAM_VERSION freshness floor", () => {', `  const FLOOR = "${ratchet}";`, "});", ""].join(
      "\n",
    ),
    changelog: [
      "# Changelog",
      "",
      "## Unreleased -- things",
      "",
      "**Fixed -- something**",
      "",
      "A paragraph.",
      "",
      "## 1.0.10 -- older",
      "",
      "Old text.",
      "",
    ].join("\n"),
  };
}

describe("verify-oam-floor raiseFloorText", () => {
  it("moves the constant, the ratchet literal and a changelog block together, naming the floor that was there", () => {
    const r = raiseFloorText({ ...fixture(), next: "0.17.0", day: "2026-09-21" });
    expect(r.prev).toBe("0.16.3");
    expect(r.src).toBe(fixture("0.17.0").src);
    expect(r.test).toBe(fixture("0.17.0").test);
    const block = renderFloorBlock({ next: "0.17.0", prev: "0.16.3", day: "2026-09-21" });
    expect(block[0]).toBe(`${BLOCK_HEAD}0.17.0**`);
    expect(block[2]).toContain(
      "`npm run verify:oam-floor` hosted a stdio `@modelcontextprotocol/server` server on oam v0.17.0",
    );
    expect(block[2]).toContain("on 2026-09-21");
    expect(block[2]).toContain("the floor was 0.16.3");
    expect(block[2]).toContain("`oam self-update`");
    // At the END of the Unreleased section, above the release before it, with
    // one blank line each side.
    expect(r.changelog).toBe(
      [
        "# Changelog",
        "",
        "## Unreleased -- things",
        "",
        "**Fixed -- something**",
        "",
        "A paragraph.",
        "",
        ...block,
        "",
        "## 1.0.10 -- older",
        "",
        "Old text.",
        "",
      ].join("\n"),
    );
  });

  it("moves the real MIN_OAM_VERSION line and the real ratchet literal, and nothing else in either file", () => {
    // The fixture above is shaped like the real files; this is the real files,
    // so an indent, quote or comment change in either one that the regexes no
    // longer match fails here, not at the next --raise.
    const src = readFileSync(join(REPO_ROOT, FLOOR_SRC), "utf8");
    const test = readFileSync(join(REPO_ROOT, FLOOR_TEST), "utf8");
    const [major, minor] = MIN_OAM_VERSION.split(".").map(Number);
    const next = `${major}.${minor + 1}.0`;
    const r = raiseFloorText({ src, test, changelog: fixture().changelog, next, day: "2026-09-21" });
    expect(r.prev).toBe(MIN_OAM_VERSION);
    expect(r.src).toBe(
      src.replace(`export const MIN_OAM_VERSION = "${MIN_OAM_VERSION}";`, `export const MIN_OAM_VERSION = "${next}";`),
    );
    expect(r.test).toBe(test.replace(`const FLOOR = "${MIN_OAM_VERSION}";`, `const FLOOR = "${next}";`));
    expect(r.src).not.toBe(src);
    expect(r.test).not.toBe(test);
  });

  it("appends at the end of the file when Unreleased is the only section, keeping one trailing newline", () => {
    const f = fixture();
    f.changelog = "# Changelog\n\n## Unreleased -- things\n\nA paragraph.\n";
    const r = raiseFloorText({ ...f, next: "0.17.0", day: "2026-09-21" });
    const block = renderFloorBlock({ next: "0.17.0", prev: "0.16.3", day: "2026-09-21" }).join("\n");
    expect(r.changelog.endsWith(`A paragraph.\n\n${block}\n`)).toBe(true);
    expect(r.changelog.endsWith("\n\n")).toBe(false);
  });

  it("keeps a CRLF changelog CRLF", () => {
    const f = fixture();
    f.changelog = f.changelog.replace(/\n/g, "\r\n");
    const r = raiseFloorText({ ...f, next: "0.17.0", day: "2026-09-21" });
    expect(/(^|[^\r])\n/.test(r.changelog)).toBe(false);
    expect(r.changelog).toContain(`${BLOCK_HEAD}0.17.0**\r\n`);
  });

  it("skips ## lines inside code fences when it looks for the end of the section", () => {
    const f = fixture();
    f.changelog = [
      "# Changelog",
      "",
      "## Unreleased -- things",
      "",
      "```",
      "## not a heading",
      "```",
      "",
      "After the fence.",
      "",
      "## 1.0.10 -- older",
      "",
    ].join("\n");
    const r = raiseFloorText({ ...f, next: "0.17.0", day: "2026-09-21" });
    expect(r.changelog.indexOf(BLOCK_HEAD)).toBeGreaterThan(r.changelog.indexOf("After the fence."));
    expect(r.changelog.indexOf(BLOCK_HEAD)).toBeLessThan(r.changelog.indexOf("## 1.0.10"));
  });

  it("refuses, touching nothing, a fence that never closes, a first section that is not Unreleased, and a block already there", () => {
    const f = fixture();
    const unclosed = { ...f, changelog: "# Changelog\n\n## Unreleased -- x\n\n```\n## 1.0.10 -- older\n" };
    expect(() => raiseFloorText({ ...unclosed, next: "0.17.0", day: "d" })).toThrow("never closes");
    const shipped = { ...f, changelog: "# Changelog\n\n## 1.0.11 -- x\n\nText.\n" };
    expect(() => raiseFloorText({ ...shipped, next: "0.17.0", day: "d" })).toThrow(
      '"## 1.0.11 -- x", not ## Unreleased',
    );
    // Only the two spellings release.sh's retitle accepts: `## Unreleased`
    // alone or with ` -- <summary>`.
    const suffixed = { ...f, changelog: "# Changelog\n\n## Unreleased (wip)\n\nText.\n" };
    expect(() => raiseFloorText({ ...suffixed, next: "0.17.0", day: "d" })).toThrow(
      '"## Unreleased (wip)", not ## Unreleased',
    );
    const bare = { ...f, changelog: "# Changelog\n\n## Unreleased\n\nText.\n" };
    expect(raiseFloorText({ ...bare, next: "0.17.0", day: "d" }).changelog).toContain(`${BLOCK_HEAD}0.17.0**`);
    const doubled = {
      ...f,
      changelog: f.changelog.replace("A paragraph.", `A paragraph.\n\n${BLOCK_HEAD}0.17.0**\n\nEarlier.`),
    };
    expect(() => raiseFloorText({ ...doubled, next: "0.17.0", day: "d" })).toThrow(
      "already holds a block for a floor of 0.17.0",
    );
    // A changelog whose heading scan finds nothing at all: the `(none)` arm of
    // the same refusal. A file with no `## ` line is a broken changelog, and the
    // raise has to name it as such rather than append a block to a file that
    // has no Unreleased section. Reachable from real input -- an operator who
    // deleted every heading, or pointed FLOOR_CHANGELOG at the wrong file.
    const headingless = { ...f, changelog: "# Changelog\n\nNo sections here.\n" };
    expect(() => raiseFloorText({ ...headingless, next: "0.17.0", day: "d" })).toThrow(
      'its first ## section is "(none)", not ## Unreleased',
    );
  });

  it("refuses to lower the floor, to leave it where it is, or to raise it to a prerelease", () => {
    expect(() => raiseFloorText({ ...fixture(), next: "0.16.2", day: "d" })).toThrow(
      "refusing to LOWER the floor from 0.16.3 to 0.16.2",
    );
    expect(() => raiseFloorText({ ...fixture(), next: "0.16.3", day: "d" })).toThrow("the floor is already 0.16.3");
    expect(() => raiseFloorText({ ...fixture(), next: "0.17.0-rc.1", day: "d" })).toThrow(
      "a prerelease is never a floor",
    );
  });

  it("drops build metadata from the version it writes, so the floor it leaves can be read back", () => {
    // `0.17.0+abc123` parses as a release (isPrerelease is false for it), but
    // the floor and ratchet lines match a bare x.y.z only: written verbatim,
    // the next readFloor found no MIN_OAM_VERSION line at all.
    const r = raiseFloorText({ ...fixture(), next: "0.17.0+abc123", day: "2026-09-21" });
    expect(r.next).toBe("0.17.0");
    expect(r.src).toBe(fixture("0.17.0").src);
    expect(r.test).toBe(fixture("0.17.0").test);
    expect(readFloor(r.src)).toBe("0.17.0");
    expect(r.changelog).toContain(`${BLOCK_HEAD}0.17.0**`);
    expect(r.changelog).not.toContain("abc123");
    // Build metadata has no precedence: the floor's own version plus a build
    // tag is still "already there".
    expect(() => raiseFloorText({ ...fixture(), next: "0.16.3+abc123", day: "d" })).toThrow(
      "the floor is already 0.16.3",
    );
  });

  it("refuses when the ratchet literal is missing, so the constant cannot move without it", () => {
    const f = fixture();
    f.test = "describe('no ratchet here', () => {});\n";
    expect(() => raiseFloorText({ ...f, next: "0.17.0", day: "d" })).toThrow(
      `${FLOOR_TEST}: expected exactly one const FLOOR line, found 0`,
    );
  });
});

// ---------------------------------------------------------------------------
// STUBBED SPAWN
// ---------------------------------------------------------------------------

type Scripted = { stdout?: string; exit?: number | null; error?: NodeJS.ErrnoException; hang?: boolean };

/** A child that plays back one script: an `error` event, or some stdout then
 *  a `close` with the exit code. Shaped like enough of ChildProcess for
 *  oamVersion, which is the only consumer. */
function scriptedSpawn(script: Scripted, calls: string[][] = []) {
  return ((cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; kill: () => void; killed: boolean };
    child.stdout = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit("close", null));
    };
    setImmediate(() => {
      if (script.error) {
        child.emit("error", script.error);
        return;
      }
      if (script.hang) return;
      child.stdout.end(script.stdout ?? "");
      setImmediate(() => child.emit("close", script.exit ?? 0));
    });
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
}

function enoent(): NodeJS.ErrnoException {
  const e = new Error("spawn oam ENOENT") as NodeJS.ErrnoException;
  e.code = "ENOENT";
  return e;
}

describe("verify-oam-floor oamVersion", () => {
  it("resolves the version `oam --version` printed", async () => {
    const calls: string[][] = [];
    await expect(oamVersion("oam", { spawn: scriptedSpawn({ stdout: "oam 0.16.3\n" }, calls) })).resolves.toBe(
      "0.16.3",
    );
    expect(calls).toEqual([["oam", "--version"]]);
  });

  it("rejects with the spawn error itself, so ENOENT keeps its code", async () => {
    await expect(oamVersion("oam", { spawn: scriptedSpawn({ error: enoent() }) })).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects a non-zero exit, output with no version in it, and a binary that never answers", async () => {
    await expect(oamVersion("oam", { spawn: scriptedSpawn({ exit: 2 }) })).rejects.toThrow("`oam --version` exited 2");
    await expect(oamVersion("oam", { spawn: scriptedSpawn({ stdout: "hello" }) })).rejects.toThrow(
      "printed no version",
    );
    await expect(oamVersion("oam", { spawn: scriptedSpawn({ hang: true }), timeoutMs: 50 })).rejects.toThrow(
      "did not answer within 50 ms",
    );
  });
});

/**
 * Whether `pid` has exited. A child this process has not reaped yet -- its
 * event loop is blocked -- is a zombie on POSIX: still answering kill 0, but
 * with its pipes closed, which is all the EPIPE case needs. Windows answers
 * kill 0 with ESRCH once the process is gone, reaped or not.
 */
function exited(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  if (process.platform === "win32") return false;
  // `ps` failing to run is not evidence the child is gone: spawnSync reports it
  // as an `error` with empty stdout, and an empty stdout is also what a
  // nonexistent pid gives. Only the latter means exited.
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  if (ps.error) throw ps.error;
  const stat = ps.stdout.trim();
  return stat === "" || stat.startsWith("Z");
}

describe("verify-oam-floor probeHosting", () => {
  // The real probe against node hosting the real server: initialize,
  // tools/list and tools/call over stdio, exactly what `oam run` would carry.
  // This is the case that proves the server is a working SDK server before
  // anyone blames oam for it.
  it.each([
    "2025-11-25",
    "2026-07-28",
  ])("completes %s + tools/list + tools/call against the probe server on node", async (era) => {
    const r = await probeHosting({
      command: process.execPath,
      args: [join(REPO_ROOT, PROBE_SERVER)],
      cwd: REPO_ROOT,
      era,
    });
    expect(r.tools).toEqual(["ping"]);
    expect(r.reply).toMatch(/^pong:\d+-\d+$/);
    expect(r.ms).toBeGreaterThan(0);
  });

  it("runs the 2025 era on the version the SDK client sends, the one ERAS names", () => {
    // The SDK client picks the initialize version (LATEST_PROTOCOL_VERSION),
    // and package.json allows newer 1.x releases: one that moves it makes the
    // probe below fail on every server, so the era list has to move with it.
    expect(LATEST_PROTOCOL_VERSION).toBe(ERAS[0]);
    expect(ERAS).toEqual(["2025-11-25", "2026-07-28"]);
  });

  it("rejects a server whose initialize settles on an older protocol version than the era under test", async () => {
    // 2025-06-18 is a version the SDK client accepts, so without the probe's
    // own check this server passed as a 2025-11-25 one.
    const src = `
let buf = "";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
process.stdin.on("data", (c) => {
  buf += c.toString();
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") reply(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "old", version: "1" } });
    else if (msg.method === "tools/list") reply(msg.id, { tools: [{ name: "ping", inputSchema: { type: "object" } }] });
    else if (msg.method === "tools/call") reply(msg.id, { content: [{ type: "text", text: "pong:" + msg.params.arguments.nonce }] });
  }
});
process.stdin.resume();
`;
    await expect(probeHosting({ command: process.execPath, args: ["-e", src], timeoutMs: 10_000 })).rejects.toThrow(
      'initialize negotiated protocol version "2025-06-18", not "2025-11-25"',
    );
  });

  it("rejects a 2025-only server on 2026-07-28, naming its -32601 answer to server/discover", async () => {
    // What the probe server was before it moved to serveStdio, and what the
    // floor must now refuse to vouch for: a server a modern client cannot open.
    const src = `
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (c) => {
  buf += c.toString();
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
process.stdin.resume();
`;
    await expect(
      probeHosting({ command: process.execPath, args: ["-e", src], timeoutMs: 10_000, era: "2026-07-28" }),
    ).rejects.toThrow("server/discover answered error -32601: Method not found");
  });

  it("rejects on 2026-07-28 with the server's stderr tail when the child dies before answering", async () => {
    await expect(
      probeHosting({
        command: process.execPath,
        args: ["-e", 'console.error("boom: no such module"); process.exit(3)'],
        timeoutMs: 10_000,
        era: "2026-07-28",
      }),
    ).rejects.toThrow(/before the probe finished\n {2}server stderr \(tail\): boom: no such module/);
  });

  it("rejects on 2026-07-28, without an uncaught EPIPE, when the server exits right after its first answer", async () => {
    // The child answers server/discover and exits. This thread is held
    // blocked while it does, so by the time the answer is read the child is
    // gone and the probe's next write (tools/list) lands on a broken pipe.
    // With no 'error' listener on the child's stdin that EPIPE is an uncaught
    // exception -- a stack trace where the script promises one FAIL line.
    // Measured before the fix: the blocked parent got EPIPE every time; the
    // same child without the block never did (the write beat the exit). The
    // block lasts until the child is seen gone -- it leaves its pid in a
    // marker as it exits -- rather than for a fixed time a slow start could
    // outlast, which let the write win again and the case pass without
    // exercising the listener.
    const dir = mkdtempSync(join(tmpdir(), "verify-oam-floor-epipe-"));
    tmpRoots.push(dir);
    const marker = join(dir, "pid");
    const src = `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c.toString();
  const i = buf.indexOf("\\n");
  if (i < 0) return;
  const msg = JSON.parse(buf.slice(0, i));
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { supportedVersions: ["2026-07-28"] } }) + "\\n", () => {
    require("fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    process.exit(0);
  });
});
`;
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);
    try {
      const probing = probeHosting({
        command: process.execPath,
        args: ["-e", src],
        // Above the block's 30 s cap, so the probe's own timer is not already
        // due when this thread resumes and does not answer in its place.
        timeoutMs: 60_000,
        era: "2026-07-28",
      });
      probing.catch(() => {});
      const slice = new Int32Array(new SharedArrayBuffer(4));
      // Well under vitest's 30 s testTimeout (vitest.config.ts): if the marker
      // never appears, the assertion below -- with its message -- is what fails,
      // not a generic harness timeout that hides the cause.
      const deadline = Date.now() + 10_000;
      let pid = 0;
      while (!(pid > 0 && exited(pid)) && Date.now() < deadline) {
        try {
          pid = Number(readFileSync(marker, "utf8"));
        } catch {
          // Not written yet.
        }
        Atomics.wait(slice, 0, 0, 25);
      }
      expect(pid > 0 && exited(pid), "the server did not exit while this thread was blocked").toBe(true);
      await expect(probing).rejects.toThrow("before the probe finished");
      // An EPIPE surfaces a tick or two after the write that caused it.
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught).toEqual([]);
  });

  it("rejects with the server's stderr tail when the child dies before initialize", async () => {
    await expect(
      probeHosting({
        command: process.execPath,
        args: ["-e", 'console.error("boom: no such module"); process.exit(3)'],
        timeoutMs: 10_000,
      }),
    ).rejects.toThrow(/server stderr \(tail\): boom: no such module/);
  });

  it("rejects a server that answers tools/list without the probe's tool", async () => {
    // A stdio server that speaks MCP but is not ours: the probe must not pass
    // on a well-formed reply that proves nothing about the entry it named.
    const src = `
let buf = "";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
process.stdin.on("data", (c) => {
  buf += c.toString();
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") reply(msg.id, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "other", version: "1" } });
    else if (msg.method === "tools/list") reply(msg.id, { tools: [{ name: "other", inputSchema: { type: "object" } }] });
    else if (msg.id !== undefined) reply(msg.id, {});
  }
});
process.stdin.resume();
`;
    await expect(probeHosting({ command: process.execPath, args: ["-e", src], timeoutMs: 10_000 })).rejects.toThrow(
      'tools/list answered ["other"], not the probe\'s ["ping"]',
    );
  });

  it.each([
    "2025-11-25",
    "2026-07-28",
  ])("hands the %s child this process's whole environment, so both eras fail or pass on the same one", async (era) => {
    // The 2025 path spawns through the SDK transport, which without an `env`
    // passes only a short default list: a variable outside it (an oam heap
    // cap, NODE_OPTIONS) reached the 2026 child and not the 2025 one. The
    // child reports what it saw on stderr and exits, and the probe's
    // rejection carries that tail.
    const name = "VERIFY_OAM_FLOOR_TEST_MARK";
    const src = `process.stderr.write("SEEN=" + (process.env.${name} ?? "unset") + "\\n"); process.exit(3);`;
    vi.stubEnv(name, "inherited");
    try {
      await expect(
        probeHosting({ command: process.execPath, args: ["-e", src], timeoutMs: 10_000, era }),
      ).rejects.toThrow("SEEN=inherited");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/** Drive verifyOamFloor over an in-memory repo. Returns the lines it printed,
 *  the files as they stand afterwards, and every probe call it made. */
function drive(opts: {
  raise?: boolean;
  installed?: string | NodeJS.ErrnoException | Error;
  probe?: "ok" | Error;
  /** Fail only the probe of this era, with `probe` as the error. */
  failEra?: string;
  floor?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  src?: string;
  /** Throw from the write of this path, as a locked or read-only file would. */
  failWrite?: string;
}) {
  const files: Record<string, string> = { ...fixture(opts.floor ?? "0.16.3") };
  const byPath: Record<string, string> = {
    [FLOOR_SRC]: files.src,
    [FLOOR_TEST]: files.test,
    [FLOOR_CHANGELOG]: files.changelog,
  };
  if (opts.src !== undefined) byPath[FLOOR_SRC] = opts.src;
  const lines: string[] = [];
  const probes: { command: string; args: string[]; cwd: string; timeoutMs: number; era: string }[] = [];
  // The options each `oam --version` read was handed: the script must pass
  // the same timeout it gives each hosting probe, or the header's promise that
  // VERIFY_OAM_FLOOR_TIMEOUT_MS bounds every spawn skips the version read.
  const versionReads: { timeoutMs?: number }[] = [];
  const writes: string[] = [];
  const deps: VerifyDeps = {
    env: opts.env ?? {},
    platform: opts.platform ?? "linux",
    cwd: "/repo",
    out: (l) => lines.push(l),
    oamVersion: async (_bin: string, o: { timeoutMs: number }) => {
      versionReads.push(o);
      const v = opts.installed ?? "0.16.3";
      if (typeof v === "string") return v;
      throw v;
    },
    probeHosting: async (o) => {
      probes.push(o);
      if (opts.probe instanceof Error && (opts.failEra === undefined || opts.failEra === o.era)) throw opts.probe;
      return { tools: ["ping"], reply: "pong:1-1", ms: 42 };
    },
    readFile: (p) => {
      if (!(p in byPath)) throw new Error(`fixture has no ${p}`);
      return byPath[p];
    },
    writeFile: (p, t) => {
      if (p === opts.failWrite) throw new Error(`EACCES: permission denied, open '${p}'`);
      writes.push(p);
      byPath[p] = t;
    },
    day: "2026-09-21",
  };
  const run = () => verifyOamFloor({ raise: opts.raise }, deps);
  return { run, lines, probes, versionReads, writes, files: byPath };
}

describe("verify-oam-floor verifyOamFloor", () => {
  it("passes on an oam at the floor that hosts the probe on both eras, spawning `oam run <probe server>` once per era", async () => {
    const d = drive({});
    expect(await d.run()).toBe(0);
    const spawned = { command: "oam", args: ["run", PROBE_SERVER], cwd: "/repo", timeoutMs: 30_000 };
    expect(d.probes).toEqual([
      { ...spawned, era: "2025-11-25" },
      { ...spawned, era: "2026-07-28" },
    ]);
    expect(d.versionReads).toEqual([{ timeoutMs: 30_000 }]);
    expect(d.lines).toContain(
      `${TAG} oam 0.16.3 hosted ${PROBE_SERVER} on 2026-07-28: server/discover + tools/list ["ping"] + tools/call -> "pong:1-1" in 42 ms`,
    );
    expect(d.lines.at(-1)).toBe(`${TAG} OK -- oam 0.16.3 hosts ${HOSTED}; the floor 0.16.3 stands`);
    expect(HOSTED).toContain("2025-11-25: initialize + tools/list + tools/call");
    expect(HOSTED).toContain("2026-07-28: server/discover + tools/list + tools/call");
    expect(d.lines.join("\n")).not.toContain("--raise");
    expect(d.writes).toEqual([]);
  });

  it("passes on an oam above the floor, leaves the floor alone, and says --raise would move it", async () => {
    const d = drive({ installed: "0.17.0" });
    expect(await d.run()).toBe(0);
    expect(d.lines.join("\n")).toContain(
      "oam 0.17.0 is above the floor 0.16.3; `npm run verify:oam-floor -- --raise` would move the floor to it",
    );
    expect(d.lines.at(-1)).toContain("the floor 0.16.3 stands");
    expect(d.writes).toEqual([]);
  });

  it("fails, and writes nothing even with --raise, on an oam below the floor, naming oam self-update", async () => {
    for (const raise of [false, true]) {
      const d = drive({ installed: "0.16.2", raise });
      expect(await d.run()).toBe(1);
      expect(d.lines.at(-1)).toBe(
        `${TAG} FAIL -- oam 0.16.2 on this machine is BELOW the floor 0.16.3, so it cannot vouch for it: run \`oam self-update\` (then restart any yaw-mcp that is serving) and re-run. The floor stays where it is.`,
      );
      // The mechanism check still ran -- an oam that is both old and broken
      // is two findings, and this one is the more important.
      expect(d.probes).toHaveLength(2);
      expect(d.writes).toEqual([]);
    }
  });

  it("fails, naming the installer and that it installs nothing, when oam is not on PATH", async () => {
    const d = drive({ installed: enoent(), platform: "win32" });
    expect(await d.run()).toBe(1);
    expect(d.lines.at(-1)).toBe(
      `${TAG} FAIL -- oam is not installed on this machine (nothing named oam.exe on PATH, and OAM_BIN is unset), so the oam floor 0.16.3 cannot be verified. Install it -- irm https://oamjs.org/install.ps1 | iex -- then re-run. This script installs nothing itself.`,
    );
    expect(d.probes).toEqual([]);
  });

  it("fails, blaming the variable rather than an install, when OAM_BIN names a path that does not exist", async () => {
    const d = drive({ installed: enoent(), env: { OAM_BIN: "/opt/oam/oam" } });
    expect(await d.run()).toBe(1);
    expect(d.lines.at(-1)).toBe(
      `${TAG} FAIL -- OAM_BIN=/opt/oam/oam does not exist, so the oam floor 0.16.3 cannot be verified on this machine. Fix or unset OAM_BIN. This script installs nothing.`,
    );
    expect(d.lines.join("\n")).not.toContain("oamjs.org");
  });

  it("reads an empty OAM_BIN as unset, so a blank variable fails as 'not installed', not as a wrong path", async () => {
    // `OAM_BIN=""` is a set-but-blank env var: `env.OAM_BIN || "oam"` resolves
    // the name to oam while Boolean("") makes `explicit` false, so an ENOENT
    // here takes the PATH branch, not the "Fix or unset OAM_BIN" one. Pinned
    // because the two branches print different fixes, and a blank OAM_BIN is
    // what a shell wrapper forwarding an unset variable produces.
    const d = drive({ installed: enoent(), env: { OAM_BIN: "" } });
    expect(await d.run()).toBe(1);
    expect(d.lines.at(-1)).toContain("oam is not installed on this machine (nothing named oam on PATH");
    expect(d.lines.at(-1)).not.toContain("OAM_BIN=");
  });

  it("fails on a version probe that errors for any other reason", async () => {
    const d = drive({ installed: new Error("`oam --version` exited 2") });
    expect(await d.run()).toBe(1);
    expect(d.lines.at(-1)).toBe(
      `${TAG} FAIL -- could not read the installed oam's version: \`oam --version\` exited 2`,
    );
  });

  it("fails on an oam that cannot host the probe, carrying the probe's reason", async () => {
    const d = drive({
      installed: "0.17.0",
      probe: new Error("Connection closed\n  server stderr (tail): OAM-NATIVE0001"),
      raise: true,
    });
    expect(await d.run()).toBe(1);
    expect(d.lines.at(-1)).toBe(
      `${TAG} FAIL -- oam 0.17.0 could not host a stdio @modelcontextprotocol/server server on protocol 2025-11-25 through \`oam run ${PROBE_SERVER}\`: Connection closed\n  server stderr (tail): OAM-NATIVE0001`,
    );
    expect(d.writes).toEqual([]);
  });

  it("fails when only the 2026-07-28 opening fails, naming that era, after the 2025 one passed", async () => {
    const d = drive({
      installed: "0.17.0",
      probe: new Error("server/discover answered error -32601: Method not found"),
      failEra: "2026-07-28",
      raise: true,
    });
    expect(await d.run()).toBe(1);
    expect(d.probes.map((p) => p.era)).toEqual(["2025-11-25", "2026-07-28"]);
    expect(d.lines.at(-1)).toBe(
      `${TAG} FAIL -- oam 0.17.0 could not host a stdio @modelcontextprotocol/server server on protocol 2026-07-28 through \`oam run ${PROBE_SERVER}\`: server/discover answered error -32601: Method not found`,
    );
    expect(d.writes).toEqual([]);
  });

  it("stops before spawning anything when the source has no floor line", async () => {
    const d = drive({ src: "export const OTHER = 1;\n" });
    expect(await d.run()).toBe(1);
    expect(d.lines).toEqual([`${TAG} FAIL -- ${FLOOR_SRC}: expected exactly one MIN_OAM_VERSION line, found 0`]);
    expect(d.probes).toEqual([]);
  });

  it("--raise moves all three files to a verified oam above the floor", async () => {
    const d = drive({ installed: "0.17.0", raise: true });
    expect(await d.run()).toBe(0);
    expect(d.writes).toEqual([FLOOR_SRC, FLOOR_TEST, FLOOR_CHANGELOG]);
    expect(d.files[FLOOR_SRC]).toContain('export const MIN_OAM_VERSION = "0.17.0";');
    expect(d.files[FLOOR_TEST]).toContain('const FLOOR = "0.17.0";');
    expect(d.files[FLOOR_CHANGELOG]).toContain(`${BLOCK_HEAD}0.17.0**`);
    expect(d.files[FLOOR_CHANGELOG]).toContain("on 2026-09-21");
    expect(d.lines.join("\n")).toContain(
      `raised the oam floor 0.16.3 -> 0.17.0 in ${FLOOR_SRC}, ${FLOOR_TEST} and ${FLOOR_CHANGELOG}; review the diff and commit it`,
    );
    expect(d.lines.at(-1)).toContain("the floor is now 0.17.0");
  });

  it("--raise on an oam whose version carries build metadata writes and reports the bare version", async () => {
    const d = drive({ installed: "0.17.0+abc123", raise: true });
    expect(await d.run()).toBe(0);
    expect(d.files[FLOOR_SRC]).toContain('export const MIN_OAM_VERSION = "0.17.0";');
    expect(d.files[FLOOR_TEST]).toContain('const FLOOR = "0.17.0";');
    expect(readFloor(d.files[FLOOR_SRC])).toBe("0.17.0");
    expect(d.lines.join("\n")).toContain("raised the oam floor 0.16.3 -> 0.17.0 in ");
    expect(d.lines.at(-1)).toBe(`${TAG} OK -- oam 0.17.0+abc123 hosts ${HOSTED}; the floor is now 0.17.0`);
  });

  it("--raise reports a write that fails as one FAIL line naming what was and was not written", async () => {
    // First target: nothing on disk has moved.
    const first = drive({ installed: "0.17.0", raise: true, failWrite: FLOOR_SRC });
    expect(await first.run()).toBe(1);
    expect(first.writes).toEqual([]);
    expect(first.lines.at(-1)).toBe(
      `${TAG} FAIL -- oam 0.17.0 is verified, but raising the floor 0.16.3 -> 0.17.0 stopped at ${FLOOR_SRC}: EACCES: permission denied, open '${FLOOR_SRC}'. nothing was written; not attempted: ${FLOOR_TEST}, ${FLOOR_CHANGELOG}.`,
    );
    // Midway: the constant moved and the ratchet did not, which a re-run
    // would read as "already raised" -- so the line says to revert first.
    const mid = drive({ installed: "0.17.0", raise: true, failWrite: FLOOR_TEST });
    expect(await mid.run()).toBe(1);
    expect(mid.writes).toEqual([FLOOR_SRC]);
    expect(mid.lines.at(-1)).toBe(
      `${TAG} FAIL -- oam 0.17.0 is verified, but raising the floor 0.16.3 -> 0.17.0 stopped at ${FLOOR_TEST}: EACCES: permission denied, open '${FLOOR_TEST}'. already written: ${FLOOR_SRC} -- revert it (\`git checkout -- ${FLOOR_SRC}\`) before re-running, or the re-run finds the floor already at 0.17.0 and writes nothing; not attempted: ${FLOOR_CHANGELOG}.`,
    );
    expect(mid.lines.join("\n")).not.toContain(`${TAG} OK`);
    // Last target: two to revert, none left to attempt.
    const last = drive({ installed: "0.17.0", raise: true, failWrite: FLOOR_CHANGELOG });
    expect(await last.run()).toBe(1);
    expect(last.lines.at(-1)).toContain(
      `already written: ${FLOOR_SRC}, ${FLOOR_TEST} -- revert them (\`git checkout -- ${FLOOR_SRC} ${FLOOR_TEST}\`) before re-running, or the re-run finds the floor already at 0.17.0 and writes nothing.`,
    );
  });

  it("--raise writes nothing when the floor is already the installed version", async () => {
    const d = drive({ raise: true });
    expect(await d.run()).toBe(0);
    expect(d.writes).toEqual([]);
    expect(d.lines.at(-1)).toContain("the floor is already 0.16.3, nothing to raise");
  });

  it("--raise refuses a prerelease oam, which still passes the plain check", async () => {
    const check = drive({ installed: "0.17.0-rc.1" });
    expect(await check.run()).toBe(0);
    const raise = drive({ installed: "0.17.0-rc.1", raise: true });
    expect(await raise.run()).toBe(1);
    expect(raise.lines.at(-1)).toContain(
      "oam 0.17.0-rc.1 is verified, but the floor cannot be raised to it: refusing to raise the floor to 0.17.0-rc.1: a prerelease is never a floor",
    );
    expect(raise.writes).toEqual([]);
  });

  it("--raise writes none of the three when one of them does not validate", async () => {
    const d = drive({ installed: "0.17.0", raise: true });
    d.files[FLOOR_CHANGELOG] = "# Changelog\n\n## 1.0.11 -- already named\n\nText.\n";
    expect(await d.run()).toBe(1);
    expect(d.lines.at(-1)).toContain("the floor cannot be raised to it: CHANGELOG.md: its first ## section is");
    expect(d.writes).toEqual([]);
    expect(d.files[FLOOR_SRC]).toContain('"0.16.3"');
  });

  it("honours VERIFY_OAM_FLOOR_TIMEOUT_MS on both spawns, and falls back to 30 s on anything that is not a positive integer", async () => {
    // Both spawns: the `oam --version` read used to be bound to the default
    // regardless, so a hung oam outlived a timeout set lower than 30 s.
    const set = drive({ env: { VERIFY_OAM_FLOOR_TIMEOUT_MS: "5000" } });
    await set.run();
    expect(set.probes[0].timeoutMs).toBe(5000);
    expect(set.versionReads).toEqual([{ timeoutMs: 5000 }]);
    for (const bad of ["0", "-1", "abc", "1.5", ""]) {
      const d = drive({ env: { VERIFY_OAM_FLOOR_TIMEOUT_MS: bad } });
      await d.run();
      expect(d.probes[0].timeoutMs, JSON.stringify(bad)).toBe(30_000);
      expect(d.versionReads[0]?.timeoutMs, JSON.stringify(bad)).toBe(30_000);
    }
  });
});

// ---------------------------------------------------------------------------
// SUBPROCESS
// ---------------------------------------------------------------------------

describe("verify-oam-floor as a script", () => {
  const script = join(REPO_ROOT, "scripts", "verify-oam-floor.mjs");
  function runScript(args: string[], env: Record<string, string> = {}) {
    const r = spawnSync(process.execPath, [script, ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, ...env },
      timeout: 60_000,
    });
    return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  }

  it("prints the FAIL line and exits 1 when OAM_BIN names nothing, installing nothing", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "verify-oam-floor-")), "no-such-oam");
    tmpRoots.push(join(missing, ".."));
    const before = readFileSync(join(REPO_ROOT, FLOOR_SRC), "utf8");
    const r = runScript([], { OAM_BIN: missing });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`${TAG} FAIL -- OAM_BIN=${missing} does not exist`);
    expect(r.out).toContain("This script installs nothing.");
    expect(r.out).not.toContain(`${TAG} OK`);
    expect(readFileSync(join(REPO_ROOT, FLOOR_SRC), "utf8")).toBe(before);
  });

  it("prints usage on --help and refuses an unknown flag with exit 2", () => {
    const help = runScript(["--help"]);
    expect(help.status).toBe(0);
    expect(help.out).toContain("Usage: node scripts/verify-oam-floor.mjs [--raise]");
    const bad = runScript(["--nope"]);
    expect(bad.status).toBe(2);
    expect(bad.out).toContain("unknown option --nope");
  });

  it("runs from a junctioned or symlinked checkout instead of exiting 0 in silence", () => {
    // Node realpaths the main module's URL but not argv[1], so the old raw
    // compare skipped the whole run block through a link: no output, exit 0,
    // which a hand-run `-- --raise` reads as a pass.
    const root = mkdtempSync(join(tmpdir(), "verify-oam-floor-link-"));
    tmpRoots.push(root);
    const linked = join(root, "scripts");
    symlinkSync(join(REPO_ROOT, "scripts"), linked, "junction");
    try {
      const viaLink = join(linked, "verify-oam-floor.mjs");
      expect(isMainModule(viaLink, pathToFileURL(script).href)).toBe(true);
      expect(isMainModule(undefined, pathToFileURL(script).href)).toBe(false);
      expect(isMainModule(join(REPO_ROOT, "package.json"), pathToFileURL(script).href)).toBe(false);
      // ONE implementation: check-installed-deps.mjs runs the same function,
      // so a fix to the link handling cannot reach one script and miss another.
      expect(depsIsMainModule).toBe(isMainModule);
      const r = spawnSync(process.execPath, [viaLink, "--nope"], {
        cwd: root,
        encoding: "utf8",
        env: process.env,
        timeout: 60_000,
      });
      expect(r.status).toBe(2);
      expect(`${r.stdout ?? ""}${r.stderr ?? ""}`).toContain("unknown option --nope");
    } finally {
      // Remove the link itself, non-recursively, before afterAll's recursive
      // rm of the temp root can ever walk into the real scripts/ through it.
      try {
        unlinkSync(linked);
      } catch {
        rmdirSync(linked);
      }
    }
  });

  it("is what `npm run verify:oam-floor` runs", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["verify:oam-floor"]).toBe("node scripts/verify-oam-floor.mjs");
  });
});
