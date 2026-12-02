// probeOam's DEFAULT runner -- the one that actually reaches child_process.
//
// The sibling oam-spawn.test.ts always injects a fake `run`, which is the right
// shape for testing the parse + version-gate logic but structurally cannot
// observe the spawn. That left the spawn options and the timeout untested:
// delete either and every test over there still passes, while the hang they
// prevent comes back.
//
// So this file mocks node:child_process and calls probeOam() with NO argument,
// which is what production does. Split into its own file (rather than added to
// oam-spawn.test.ts) because the mock is module-scoped -- the same reason
// uv-bootstrap's child_process mocks live in -extract / -fixes / -network.
//
// Rewritten for issue #91: the probe was execFileSync + timeout, which does not
// bound the call (spawnSync only SENDS the signal, then waits for an exit an
// unkillable child never produces). It is now spawn + a timer, so the central
// assertion here is no longer "the option is set" but "the event loop keeps
// turning while a probe hangs".

import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface SpawnCall {
  bin: string;
  args: string[];
  opts: Record<string, unknown>;
}

const spawnCalls: SpawnCall[] = [];
const killed: string[] = [];
const unrefed: number[] = [];
const stdoutDestroyed: number[] = [];
/** When true the fake child never exits -- the wedged-binary case. */
let hangForever = false;
/** When true the fake stdout emits an 'error' before its data -- the pipe
 *  fault that is an uncaught exception if nothing is listening. */
let errorOnStdout = false;
/** When set, spawn() throws it synchronously -- the reject path that runs
 *  before any listener or the deadline timer exists. */
let spawnThrows: Error | null = null;
/** When set, the child emits 'error' instead of exiting -- the ENOENT shape
 *  every machine without oam produces. */
let childError: (Error & { code?: string }) | null = null;
/** stdout the fake child writes before closing. Empty models a build that
 *  prints --version to the stderr this probe discards. */
let stdoutChunks: string[] = ["oam 9.9.9\n"];
/** close() args. `code` is null exactly when the child died on a signal. */
let exitCode: number | null = 0;
let exitSignal: string | null = null;

vi.mock("node:child_process", () => ({
  spawn: (bin: string, args: string[], opts: Record<string, unknown>) => {
    spawnCalls.push({ bin, args: [...(args ?? [])], opts: { ...opts } });
    if (spawnThrows) throw spawnThrows;
    const stdout = new EventEmitter() as EventEmitter & { setEncoding: (e: string) => void; destroy: () => void };
    stdout.setEncoding = () => {};
    const child = new EventEmitter() as EventEmitter & {
      stdout: typeof stdout;
      kill: (sig?: string) => void;
      unref: () => void;
    };
    child.stdout = stdout;
    child.kill = (sig?: string) => {
      killed.push(sig ?? "default");
    };
    child.unref = () => {
      unrefed.push(1);
    };
    stdout.destroy = () => {
      stdoutDestroyed.push(1);
    };
    if (!hangForever) {
      // Emit on a later turn so the probe's listeners are attached first.
      setTimeout(() => {
        // Unhandled 'error' throws out of this callback, so 'close' never
        // fires and the probe falls through to its deadline -- the assertion
        // fails either way when the listener is missing.
        if (errorOnStdout) stdout.emit("error", new Error("EPIPE"));
        // An erroring child never reaches 'close' -- that is the whole shape.
        if (childError) {
          child.emit("error", childError);
          return;
        }
        for (const chunk of stdoutChunks) stdout.emit("data", chunk);
        child.emit("close", exitCode, exitSignal);
      }, 0);
    }
    return child;
  },
}));

const { OAM_PROBE_KILL_SIGNAL, OAM_PROBE_TIMEOUT_MS, probeOam, resetOamBinCache, winNormalize } = await import(
  "../oam-spawn.js"
);

describe("probeOam default runner", () => {
  const originalOamBin = process.env.OAM_BIN;
  /** The OAM_BIN every case here runs with: an absolute path that CANNOT
   *  exist. `spawn` is mocked, so nothing has to be on disk for the probe to
   *  succeed -- but `binPath` is resolved against the REAL filesystem, and the
   *  fixed "/usr/local/bin/oam" this used to carry is a path a macOS or Linux
   *  developer with oam installed genuinely has, which turned the binPath
   *  assertion below into a machine-dependent failure. Nothing is created, so
   *  there is nothing to clean up. */
  const missingBin = join(tmpdir(), `yaw-mcp-no-such-oam-${process.pid}`, "oam");
  /** The per-binary verdict cache (oam-verdict-cache.ts) is off for every case
   *  here: these run against the developer's REAL home, and a case that clears
   *  OAM_BIN resolves the bare `oam` to whatever is on PATH -- so a verdict a
   *  real broker recorded for that binary would answer the probe before the
   *  mocked spawn ever ran, and a mocked "oam 9.9.9" must never be recorded
   *  against a real binary. The cache has its own describe at the bottom, on a
   *  temp home. */
  const originalDisablePersistence = process.env.YAW_MCP_DISABLE_PERSISTENCE;

  beforeEach(() => {
    process.env.YAW_MCP_DISABLE_PERSISTENCE = "1";
    spawnCalls.length = 0;
    killed.length = 0;
    unrefed.length = 0;
    stdoutDestroyed.length = 0;
    hangForever = false;
    errorOnStdout = false;
    spawnThrows = null;
    childError = null;
    stdoutChunks = ["oam 9.9.9\n"];
    exitCode = 0;
    exitSignal = null;
    resetOamBinCache();
    process.env.OAM_BIN = missingBin;
  });

  afterEach(() => {
    vi.useRealTimers();
    resetOamBinCache();
    if (originalOamBin === undefined) delete process.env.OAM_BIN;
    else process.env.OAM_BIN = originalOamBin;
    if (originalDisablePersistence === undefined) delete process.env.YAW_MCP_DISABLE_PERSISTENCE;
    else process.env.YAW_MCP_DISABLE_PERSISTENCE = originalDisablePersistence;
  });

  it("spawns `<bin> --version` with stdout piped and stderr off the broker's stdio", async () => {
    // The broker speaks MCP over its own stdio; a probe that inherited stderr
    // could interleave oam's output into the transport.
    const probe = await probeOam();

    expect(spawnCalls).toHaveLength(1);
    // Through winNormalize: a forward-slash OAM_BIN is backslash-converted on
    // Windows so cmd does not read a leading "/" as a switch.
    expect(spawnCalls[0].bin).toBe(winNormalize(missingBin));
    expect(spawnCalls[0].args).toEqual(["--version"]);
    expect(spawnCalls[0].opts.stdio).toEqual(["ignore", "pipe", "ignore"]);
    // Pinned too, because deleting it costs a console window flashing on every
    // probe under a GUI-launched broker -- and the stdio assertion above would
    // not notice.
    expect(spawnCalls[0].opts.windowsHide).toBe(process.platform === "win32");
    expect(probe.version).toBe("9.9.9");
  });

  it("hands oam an env with yaw-mcp's own secrets stripped", async () => {
    // README promises the vault passphrase is stripped from every child
    // yaw-mcp starts; this probe inherited process.env whole. The rest of the
    // env must still arrive (oam needs PATH and HOME), so the pin is on the
    // one key, not on an empty env.
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", "hunter2-do-not-leak");
    try {
      await probeOam();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(spawnCalls).toHaveLength(1);
    const env = spawnCalls[0].opts.env as NodeJS.ProcessEnv | undefined;
    expect(env, "spawn must pass an explicit env").toBeDefined();
    expect(env).not.toHaveProperty("YAW_MCP_VAULT_PASSPHRASE");
    expect(Object.keys(env ?? {}).length).toBeGreaterThan(0);
  });

  it("keeps the event loop responsive while a wedged binary is being probed", async () => {
    // THE regression this file exists for. Under the old synchronous probe the
    // call blocked the loop outright, so nothing else could run until it
    // returned -- and with an unkillable child it never returned. Here the
    // probe is in flight and other work must still be scheduled and completed.
    //
    // Honest about what each assertion can catch. `otherWorkRan` alone cannot
    // fail: the mocked spawn returns immediately and never blocks anything. It
    // earns its place only PAIRED with `settled` below -- together they say the
    // other work ran WHILE the probe was still outstanding, which is the actual
    // claim. A regression to a synchronous probe does not fail either of them
    // cleanly; it fails at the module boundary (this file's mock exports only
    // `spawn`, so reaching for execFileSync throws) or by timing this test out.
    hangForever = true;
    vi.useFakeTimers();

    let settled = false;
    const pending = probeOam().then((p) => {
      settled = true;
      return p;
    });
    let otherWorkRan = false;
    setTimeout(() => {
      otherWorkRan = true;
    }, 1);

    await vi.advanceTimersByTimeAsync(2);
    expect(otherWorkRan, "event loop was blocked by the probe").toBe(true);
    expect(settled, "the probe settled before its deadline -- it was not in flight at all").toBe(false);

    // Now let the probe's own deadline expire -- twice, because a timeout is
    // retried once before the probe falls back.
    await vi.advanceTimersByTimeAsync(OAM_PROBE_TIMEOUT_MS);
    expect(settled, "the probe gave up on the first timeout instead of retrying").toBe(false);
    await vi.advanceTimersByTimeAsync(OAM_PROBE_TIMEOUT_MS);
    const probe = await pending;

    // Same degraded shape as "oam is not installed" -- callers fall back to
    // node -- EXCEPT for `failure`, which is the whole point of that field: oam
    // is on disk and wedged, and telling the user it is "not installed" sends
    // them to install an oam they already have.
    expect(probe).toEqual({
      bin: null,
      binPath: null,
      version: null,
      belowMin: false,
      failure: "timeout",
      failureDetail: `oam --version exceeded ${OAM_PROBE_TIMEOUT_MS}ms`,
    });
    // Best-effort kill still attempted, with the stronger signal -- once per
    // attempt, and exactly two attempts: the retry is bounded.
    expect(spawnCalls).toHaveLength(2);
    expect(killed).toEqual([OAM_PROBE_KILL_SIGNAL, OAM_PROBE_KILL_SIGNAL]);
  });

  it("probes once per process, not once per call", async () => {
    await probeOam();
    await probeOam();
    await probeOam();

    expect(spawnCalls).toHaveLength(1);
  });

  it("shares one spawn between callers that race before the first result lands", async () => {
    // N servers connecting at once must not each start their own probe: the
    // cache is only populated once the first one finishes.
    const [a, b, c] = await Promise.all([probeOam(), probeOam(), probeOam()]);

    expect(spawnCalls).toHaveLength(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it("detaches the child on timeout so a survivor cannot hold the process open", async () => {
    // Killing is best-effort; DETACHING is what makes the shutdown safe. A
    // live child with a piped stdout keeps the PARENT's event loop alive --
    // verified out-of-band: a parent with an unkilled child and nothing else
    // pending was still running after 6s. So in the exact case this probe
    // exists for (a kill that does not take effect), settling the promise
    // unblocks the connect path but the broker could then never exit.
    hangForever = true;
    vi.useFakeTimers();

    const pending = probeOam();
    // Two deadlines: the first timeout is retried once.
    await vi.advanceTimersByTimeAsync(OAM_PROBE_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(OAM_PROBE_TIMEOUT_MS);
    await pending;

    // One of each per attempt -- the retry's child is detached as well.
    expect(killed).toEqual([OAM_PROBE_KILL_SIGNAL, OAM_PROBE_KILL_SIGNAL]);
    expect(unrefed, "child was not unref'd -- it can still hold the loop").toHaveLength(2);
    expect(stdoutDestroyed, "stdout pipe was not released").toHaveLength(2);
  });

  it("survives a pipe error on stdout rather than taking the broker down", async () => {
    // An 'error' on a stream with nothing listening is an uncaught exception,
    // and this file's whole premise is that the oam probe is an optimization
    // that must never kill the process. The timeout path destroys this pipe
    // while a wedged child may still be writing to it, so the fault is one the
    // probe creates deliberately -- it is not a hypothetical.
    errorOnStdout = true;

    const probe = await probeOam();

    // Swallowed: 'close' still settles the probe on the normal path.
    expect(probe.version).toBe("9.9.9");
  });

  it("falls back to node the moment the child errors, without waiting out the deadline", async () => {
    // The routine path on every machine without oam. The sibling file's ENOENT
    // tests all inject a fake `run`, so this listener could be deleted and they
    // would all still pass -- while each broker start stalls the full 3s on the
    // deadline before degrading. `killed` being empty is what pins that: only
    // the timeout path attempts a kill.
    //
    // OAM_BIN is cleared for this one case. The beforeEach sets it purely to
    // keep `binPath` off the real filesystem, but probeOam splits ENOENT on
    // whether the name was OURS to guess: a path the USER named and that is not
    // there is a broken configuration, tagged `failure`, while a bare `oam`
    // missing from PATH is the routine node-only machine this test is about.
    // The explicit half lives in oam-spawn-probe-log.test.ts; binPath is null
    // on both paths, so nothing here depends on the variable being set.
    delete process.env.OAM_BIN;
    // The build-tree gate reads the REAL PATH before anything spawns: on a
    // machine whose `oam` resolves into a compiler output tree (this one --
    // a target/release oam is first on PATH), the gate refuses and the probe
    // returns failure:"build-tree" instead of the absence this test pins.
    // A PATH with no oam anywhere IS the machine this test is about.
    const savedPath = process.env.PATH;
    process.env.PATH = "";
    const enoent = new Error("spawn oam ENOENT") as Error & { code?: string };
    enoent.code = "ENOENT";
    childError = enoent;

    try {
      const probe = await probeOam();

      // ENOENT is ABSENCE, not a failure: `bin === null` already says everything
      // there is to say, and tagging it would make doctor report a broken install
      // on every node-only machine.
      expect(probe).toEqual({
        bin: null,
        binPath: null,
        version: null,
        belowMin: false,
        failure: null,
        failureDetail: null,
      });
      expect(killed, "probe waited for the deadline instead of settling on 'error'").toEqual([]);
    } finally {
      // Restore: later tests in this file call probeOam with the default
      // runner too, and a wiped PATH would change their premises as well.
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    }
  });

  it("refuses a build-tree binary by path text BEFORE anything spawns", async () => {
    // The gate's whole point: a target/release oam reports the same version
    // string as a release, so it must never be asked (let alone trusted or
    // verdict-cached). spawnCalls staying empty is the load-bearing assertion
    // -- the refusal happens in resolveBinAbsolute's result, not in the child.
    const dir = join(tmpdir(), `yaw-mcp-buildtree-${process.pid}`, "target", "release");
    const bin = join(dir, "oam.exe");
    mkdirSync(dir, { recursive: true });
    writeFileSync(bin, "", { mode: 0o755 });
    process.env.OAM_BIN = bin;
    try {
      const probe = await probeOam();
      expect(probe).toEqual({
        bin: null,
        binPath: null,
        version: null,
        belowMin: false,
        failure: "build-tree",
        failureDetail: expect.stringContaining("compiler output binary"),
        // OAM_BIN named it, so the fix doctor and install print is OAM_BIN's.
        viaOamBin: true,
      });
      expect(spawnCalls, "build-tree binary reached the spawn").toEqual([]);
    } finally {
      rmSync(join(tmpdir(), `yaw-mcp-buildtree-${process.pid}`), { recursive: true, force: true });
    }
  });

  it("refuses a build-tree OAM_BIN spelled RELATIVELY, which has no persistable absolute form", async (ctx) => {
    // resolveBinAbsolute answers null for a relative path with a separator
    // (it is not a PATH lookup and not fit to persist), and the gate used to
    // require that answer to be non-null -- so `OAM_BIN=./target/release/oam`
    // was spawned and published as usable. The OS runs it against the cwd, so
    // the gate has to look there too.
    const root = join(tmpdir(), `yaw-mcp-buildtree-rel-${process.pid}`);
    const dir = join(root, "target", "release");
    const rel = relative(process.cwd(), join(dir, "oam.exe"));
    // A temp dir on another drive has no relative spelling; nothing to pin.
    // ctx.skip(), not a bare `return`: that reported a zero-assertion PASS
    // (migrate.test.ts's note on the same anti-pattern). Decided before the
    // fixture exists, so a skip leaves nothing behind to clean up.
    if (isAbsolute(rel)) ctx.skip("the temp dir has no relative spelling from the cwd (another drive)");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "oam.exe"), "", { mode: 0o755 });
    process.env.OAM_BIN = rel;
    try {
      const probe = await probeOam();
      expect(probe.failure).toBe("build-tree");
      expect(probe.failureDetail).toContain(join(dir, "oam.exe"));
      expect(probe.viaOamBin).toBe(true);
      expect(spawnCalls, "build-tree binary reached the spawn").toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")(
    "refuses a build-tree OAM_BIN written without its .exe, which Windows still runs",
    async () => {
      const root = join(tmpdir(), `yaw-mcp-buildtree-noext-${process.pid}`);
      const dir = join(root, "target", "release");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "oam.exe"), "");
      process.env.OAM_BIN = join(dir, "oam");
      try {
        const probe = await probeOam();
        expect(probe.failure).toBe("build-tree");
        expect(spawnCalls).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("refuses a bare `oam` whose PATH lookup lands in a build tree, and names the PATH fix", async () => {
    // The shape this machine actually has: a dev checkout's target/release
    // oam sits EARLIER on PATH than ~/.oam/bin. OAM_BIN is cleared so the
    // gate resolves the bare name against the (temp) PATH.
    delete process.env.OAM_BIN;
    const dir = join(tmpdir(), `yaw-mcp-pathbuildtree-${process.pid}`, "target", "debug");
    // Named the way a bare `oam` is FOUND: Windows walks PATHEXT, every other
    // platform looks for exactly `oam` -- and requires the execute bit, hence
    // the mode on every stand-in binary in this file.
    const bin = join(dir, process.platform === "win32" ? "oam.exe" : "oam");
    mkdirSync(dir, { recursive: true });
    writeFileSync(bin, "", { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      const probe = await probeOam();
      expect(probe.failure).toBe("build-tree");
      expect(probe.failureDetail).toContain(bin);
      // A bare name found it on PATH, so the fix is PATH order.
      expect(probe.viaOamBin).toBe(false);
      expect(spawnCalls).toEqual([]);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      rmSync(join(tmpdir(), `yaw-mcp-pathbuildtree-${process.pid}`), { recursive: true, force: true });
    }
  });

  it("still accepts a release binary outside any build tree (false-positive guard)", async () => {
    // The segments match ANYWHERE in the path, so the inverse case needs
    // pinning too: an installed release whose own directory happens to carry
    // none of the segments must probe and answer normally.
    const dir = join(tmpdir(), `yaw-mcp-release-${process.pid}`);
    const bin = join(dir, "oam.exe");
    mkdirSync(dir, { recursive: true });
    writeFileSync(bin, "", { mode: 0o755 });
    process.env.OAM_BIN = bin;
    try {
      const probe = await probeOam();
      expect(probe.failure).toBeNull();
      expect(probe.version).toBe("9.9.9");
      expect(spawnCalls).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an injected runner bypasses the build-tree gate (host-independence contract)", async () => {
    // `run === spawnVersionProbe` is what scopes the refusal to the REAL
    // spawn path: an injected runner is a stand-in whose answer says nothing
    // about which file would spawn. Dropping the condition keeps every other
    // test here green while breaking every embedder and test on a machine
    // whose PATH carries a build-tree oam -- so it is pinned the other way.
    const dir = join(tmpdir(), `yaw-mcp-buildtree-injected-${process.pid}`, "target", "release");
    const bin = join(dir, "oam.exe");
    mkdirSync(dir, { recursive: true });
    writeFileSync(bin, "", { mode: 0o755 });
    process.env.OAM_BIN = bin;
    try {
      const probe = await probeOam(async () => "oam 9.9.9\n");
      expect(probe.version).toBe("9.9.9");
      expect(probe.failure).toBeNull();
    } finally {
      rmSync(join(tmpdir(), `yaw-mcp-buildtree-injected-${process.pid}`), { recursive: true, force: true });
    }
  });

  it("a build-tree refusal is memoized in-process: one warn, second probe silent", async () => {
    // The warn rides the same once-per-process semantics as the exit/spawn
    // fallbacks: publish() caches the refusal, so a broker that reconnects
    // does not re-print it on every connect.
    const dir = join(tmpdir(), `yaw-mcp-buildtree-memo-${process.pid}`, "target", "release");
    const bin = join(dir, "oam.exe");
    mkdirSync(dir, { recursive: true });
    writeFileSync(bin, "", { mode: 0o755 });
    process.env.OAM_BIN = bin;
    // Pinned so the warn is counted at a known level: an ambient LOG_LEVEL or
    // YAW_MCP_LOG_LEVEL (which wins) of error would drop it.
    vi.stubEnv("LOG_LEVEL", "warn");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    try {
      const warnLines: string[] = [];
      vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown): boolean => {
        warnLines.push(String(chunk));
        return true;
      });
      const first = await probeOam();
      expect(first.failure).toBe("build-tree");
      const second = await probeOam();
      expect(second.failure).toBe("build-tree");
      expect(warnLines.filter((l) => l.includes("build-tree binary"))).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(join(tmpdir(), `yaw-mcp-buildtree-memo-${process.pid}`), { recursive: true, force: true });
    }
  });

  it("an explicit-but-ABSENT OAM_BIN never reaches the build-tree gate", async () => {
    // Which branch owns which user error: the build-tree refusal is for a
    // binary that EXISTS. A named-and-missing path makes resolveBinAbsolute
    // (and explicitBinOnDisk) return null, so the gate cannot fire -- the
    // probe answers as an ordinary success whose binPath is null. (The
    // broken-config classification of a FAILING spawn is
    // oam-spawn-probe-log.test.ts's territory; the mocked child here
    // succeeds, which is the deterministic way to pin the gate boundary.)
    process.env.OAM_BIN = join(tmpdir(), `yaw-mcp-buildtree-absent-${process.pid}`, "target", "release", "oam.exe");
    const probe = await probeOam();
    expect(probe.failure).toBeNull();
    expect(probe.version).toBe("9.9.9");
    expect(probe.binPath).toBeNull();
  });

  /** Run the DEFAULT-runner probe as a win32 process hosted by the oam at
   *  `execPath`, with no OAM_BIN and nothing on PATH -- the shape Yaw
   *  Terminal's scoop shim produces (see hostOamBinary). */
  async function probeAsOamHost(execPath: string, hostOam: string) {
    const keys = ["platform", "execPath", "versions"] as const;
    const descs = keys.map((k) => [k, Object.getOwnPropertyDescriptor(process, k)] as const);
    const savedPath = { PATH: process.env.PATH, Path: process.env.Path, path: process.env.path };
    delete process.env.OAM_BIN;
    try {
      for (const k of Object.keys(savedPath)) delete process.env[k];
      process.env.PATH = join(tmpdir(), `yaw-mcp-no-such-path-${process.pid}`);
      Object.defineProperty(process, "platform", { value: "win32", configurable: true, writable: true });
      Object.defineProperty(process, "execPath", { value: execPath, configurable: true, writable: true });
      Object.defineProperty(process, "versions", {
        value: { ...process.versions, oam: hostOam },
        configurable: true,
        writable: true,
      });
      return await probeOam();
    } finally {
      for (const [k, d] of descs) if (d) Object.defineProperty(process, k, d);
      for (const k of Object.keys(savedPath)) delete process.env[k];
      for (const [k, v] of Object.entries(savedPath)) if (v !== undefined) process.env[k] = v;
    }
  }

  it("resolves an oam HOST that is not on PATH to its own path, through the real spawn", async () => {
    const dir = join(tmpdir(), `yaw-mcp-hostoam-${process.pid}`, "current", "runtime");
    const bin = join(dir, "oam.exe");
    mkdirSync(dir, { recursive: true });
    writeFileSync(bin, "", { mode: 0o755 });
    try {
      const probe = await probeAsOamHost(bin, "9.9.9");
      // The bare name is what was spawned; the host path is what it resolved to.
      expect(spawnCalls.map((c) => c.bin)).toEqual(["oam.exe"]);
      expect(probe.failure).toBeNull();
      expect(probe.binPath).toBe(winNormalize(bin, "win32"));
    } finally {
      rmSync(join(tmpdir(), `yaw-mcp-hostoam-${process.pid}`), { recursive: true, force: true });
    }
  });

  it("refuses an oam HOST in a build tree exactly as it refuses one found on PATH", async () => {
    // The host candidate takes the same gate, before any spawn: a dev build
    // hosting the broker must not be persisted into a client config either.
    const dir = join(tmpdir(), `yaw-mcp-hostoam-buildtree-${process.pid}`, "target", "release");
    const bin = join(dir, "oam.exe");
    mkdirSync(dir, { recursive: true });
    writeFileSync(bin, "", { mode: 0o755 });
    try {
      const probe = await probeAsOamHost(bin, "9.9.9");
      expect(probe.failure).toBe("build-tree");
      expect(probe.bin).toBeNull();
      expect(probe.binPath).toBeNull();
      // Found by the host route, not named by OAM_BIN: the PATH-order fix.
      expect(probe.viaOamBin).toBe(false);
      expect(spawnCalls).toHaveLength(0);
    } finally {
      rmSync(join(tmpdir(), `yaw-mcp-hostoam-buildtree-${process.pid}`), { recursive: true, force: true });
    }
  });

  it("falls back to node when the probe exits non-zero", async () => {
    // A broken install that fails `--version`. Same node fallback as absent,
    // but classified as "exit": it RAN, so the fix is to repair the install
    // rather than to perform one. The EOAMEXIT tag spawnVersionProbe puts on a
    // non-zero close is what carries that across, and this is the only test
    // that drives the real tagging (the sibling file injects the code).
    stdoutChunks = [];
    exitCode = 1;

    const probe = await probeOam();

    expect(probe).toEqual({
      bin: null,
      binPath: null,
      version: null,
      belowMin: false,
      failure: "exit",
      failureDetail: "oam exited 1",
    });
    expect(killed).toEqual([]);
  });

  it("falls back to node when the child is killed by a signal", async () => {
    // `close` reports code null + a signal here (OOM killer, external kill),
    // which is the shape the exit-code branch has to survive -- and the signal
    // NAME is the one diagnostic the message carries, so it must reach
    // failureDetail rather than degrading to "oam exited null".
    stdoutChunks = [];
    exitCode = null;
    exitSignal = "SIGKILL";

    const probe = await probeOam();

    expect(probe).toEqual({
      bin: null,
      binPath: null,
      version: null,
      belowMin: false,
      failure: "exit",
      failureDetail: "oam exited SIGKILL",
    });
    expect(killed).toEqual([]);
  });

  it("degrades to node when spawn itself throws before any listener exists", async () => {
    // OAM_BIN is user-supplied and node rejects some values outright (a NUL
    // byte, say). This is the one reject path that never reaches settle() or
    // the deadline, so nothing else covers it. Classified "spawn": nothing ran,
    // so there is no exit code to report.
    spawnThrows = new TypeError("The argument 'file' must be a string without null bytes");

    const probe = await probeOam();

    expect(probe).toEqual({
      bin: null,
      binPath: null,
      version: null,
      belowMin: false,
      failure: "spawn",
      failureDetail: "The argument 'file' must be a string without null bytes",
    });
  });

  it("treats a clean exit with no parseable stdout as a usable oam", async () => {
    // stderr is discarded (stdio ["ignore","pipe","ignore"]), so a build that
    // prints --version there leaves version null -- and probeOamUncached gates
    // on `version !== null`, so MIN_OAM_VERSION is then never applied. That is
    // the same shape the collector's truncation fix exists to prevent, so pin
    // the decision rather than leave it to be rediscovered.
    stdoutChunks = [];

    const probe = await probeOam();

    expect(probe.version).toBeNull();
    expect(probe.belowMin).toBe(false);
    expect(probe.bin).toBe(winNormalize(missingBin));
    expect(probe.failure).toBeNull();
    // SPAWNABLE but not PERSISTABLE: this OAM_BIN does not exist on disk (see
    // missingBin -- it is a path chosen so that holds on every machine), so
    // there is no absolute path to write into someone else's config, and an
    // entry pointing at nothing is worse than one running on node.
    expect(probe.binPath).toBeNull();
  });

  it("unrefs its deadline timer so a pending probe cannot hold the process open", async () => {
    // Promised by the doc comment on spawnVersionProbe and checked by nothing:
    // drop the unref and a broker that starts and immediately shuts down waits
    // out the whole deadline before exiting.
    hangForever = true;
    vi.useFakeTimers();

    const unrefedTimers: NodeJS.Timeout[] = [];
    const schedule = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const handle = schedule(fn, ms) as unknown as NodeJS.Timeout;
      handle.unref = () => {
        unrefedTimers.push(handle);
        return handle;
      };
      return handle;
    }) as unknown as typeof globalThis.setTimeout);

    try {
      // The probe's executor -- spawn and setTimeout -- runs synchronously, so
      // the unref has already happened by the time probeOam() returns.
      const pending = probeOam();
      expect(unrefedTimers, "deadline timer was not unref'd").toHaveLength(1);

      // The first timeout starts the one retry, whose deadline timer must be
      // unref'd too.
      await vi.advanceTimersByTimeAsync(OAM_PROBE_TIMEOUT_MS);
      expect(unrefedTimers, "the retry's deadline timer was not unref'd").toHaveLength(2);
      await vi.advanceTimersByTimeAsync(OAM_PROBE_TIMEOUT_MS);
      await pending;
    } finally {
      spy.mockRestore();
    }
  });
});

describe("probeOam per-binary verdict cache (default runner)", () => {
  const KEYS = ["HOME", "USERPROFILE", "OAM_BIN", "YAW_MCP_DISABLE_PERSISTENCE"];
  const saved: Record<string, string | undefined> = {};
  let home: string;

  beforeEach(async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    for (const k of KEYS) saved[k] = process.env[k];
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-probe-cache-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.YAW_MCP_DISABLE_PERSISTENCE;
    // A REAL file, so the binary has an identity to key on; spawn is mocked,
    // so its contents never run.
    const bin = join(home, process.platform === "win32" ? "oam.exe" : "oam");
    writeFileSync(bin, "stand-in", { mode: 0o755 });
    process.env.OAM_BIN = bin;
    spawnCalls.length = 0;
    hangForever = false;
    errorOnStdout = false;
    spawnThrows = null;
    childError = null;
    stdoutChunks = ["oam 9.9.9\n"];
    exitCode = 0;
    exitSignal = null;
    resetOamBinCache();
  });

  afterEach(async () => {
    const { rmSync } = await import("node:fs");
    resetOamBinCache();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    rmSync(home, { recursive: true, force: true });
  });

  const cacheFile = () => join(home, ".yaw-mcp", "oam-probe.json");
  async function waitForCacheFile(): Promise<void> {
    const { existsSync } = await import("node:fs");
    for (let i = 0; i < 200 && !existsSync(cacheFile()); i++) await new Promise((r) => setTimeout(r, 10));
  }

  it("spawns --version once per binary; a later process is answered from the cache", async () => {
    const first = await probeOam();
    expect(first.version).toBe("9.9.9");
    expect(spawnCalls).toHaveLength(1);
    await waitForCacheFile();

    // A fresh process: nothing in memory, the file on disk.
    resetOamBinCache();
    spawnCalls.length = 0;
    const second = await probeOam();
    expect(spawnCalls).toHaveLength(0);
    expect(second.version).toBe("9.9.9");
    expect(second.bin).toBe(first.bin);
    expect(second.failure).toBeNull();
  });

  it("never records a failed probe, so the next process asks again", async () => {
    exitCode = 1;
    const first = await probeOam();
    expect(first.failure).toBe("exit");
    // Give a (wrong) write every chance to land before checking for it.
    await new Promise((r) => setTimeout(r, 50));
    const { existsSync } = await import("node:fs");
    expect(existsSync(cacheFile())).toBe(false);

    resetOamBinCache();
    spawnCalls.length = 0;
    exitCode = 0;
    const second = await probeOam();
    expect(spawnCalls).toHaveLength(1);
    expect(second.version).toBe("9.9.9");
  });

  it("never records a build-tree REFUSAL either: no dev build is blessed", async () => {
    // The cache keys on the binary's identity; a verdict from a build-tree
    // binary certifies nothing (same version string, uncommitted bytes
    // behind it). The refusal must return before the identity write, so the
    // next PROCESS probes again instead of reading a blessing that proves
    // nothing. Same shape as the failed-probe test above, but through the
    // gate: a REAL build-tree OAM_BIN (exists on disk, path refused), with
    // persistence ON and a temp home.
    const { mkdirSync: mk, writeFileSync: wr } = await import("node:fs");
    const dir = join(home, "buildtree", "target", "release");
    mk(dir, { recursive: true });
    wr(join(dir, process.platform === "win32" ? "oam.exe" : "oam"), "", { mode: 0o755 });
    process.env.OAM_BIN = join(dir, process.platform === "win32" ? "oam.exe" : "oam");
    resetOamBinCache();

    const first = await probeOam();
    expect(first.failure).toBe("build-tree");
    // Give a (wrong) write every chance to land before checking for it.
    await new Promise((r) => setTimeout(r, 50));
    const { existsSync } = await import("node:fs");
    expect(existsSync(cacheFile())).toBe(false);

    // And the next process asks the REAL question again: the refusal stands
    // (path text unchanged), it was not remembered as a version answer.
    resetOamBinCache();
    const second = await probeOam();
    expect(second.failure).toBe("build-tree");
    expect(spawnCalls).toHaveLength(0);
  });

  it("re-asks a remembered BELOW-MIN answer, so `oam self-update` behind an unchanged shim is noticed", async () => {
    // A PATH shim or wrapper keeps its own size and mtime when the runtime it
    // execs is updated, so the cache identity matches across the very update
    // the below-min warn tells the user to run. Trusting the cached old
    // version would keep the machine on node until the entry aged out.
    stdoutChunks = ["oam 0.0.1\n"];
    const first = await probeOam();
    expect(first.belowMin).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    await waitForCacheFile();

    // The user updates; the file PATH resolves to is byte-for-byte the same.
    resetOamBinCache();
    spawnCalls.length = 0;
    stdoutChunks = ["oam 9.9.9\n"];
    const second = await probeOam();
    expect(spawnCalls).toHaveLength(1);
    expect(second.belowMin).toBe(false);
    expect(second.version).toBe("9.9.9");
  });
});
