import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultRuntime,
  describeDefaultRuntime,
  describeServerRuntime,
  oamFailureLabel,
  resetDefaultRuntimeCache,
} from "../default-runtime.js";
import { localBundlesPath } from "../local-bundles.js";
import { MIN_OAM_VERSION, type OamProbe, rewriteForOam } from "../oam-spawn.js";
import { CONFIG_DIRNAME } from "../paths.js";

// A counting PASSTHROUGH over the loader -- the real implementation still
// runs, so every other test in this file behaves exactly as it did. It exists
// for the concurrency test below, which has to count READS rather than
// answers: the memo it pins is invisible in the return value (three callers
// get "oam" either way) and only shows up as how many times the file was
// actually loaded.
const { loadCalls } = vi.hoisted(() => ({ loadCalls: { n: 0 } }));
vi.mock("../local-bundles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../local-bundles.js")>();
  return {
    ...actual,
    loadLocalBundles: (...args: Parameters<typeof actual.loadLocalBundles>) => {
      loadCalls.n += 1;
      return actual.loadLocalBundles(...args);
    },
  };
});

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  // synthCwd lives INSIDE synthHome so findProjectConfigDir's walk-up stops
  // at the synthetic home boundary (same isolation as local-bundles.test.ts).
  synthHome = mkdtempSync(join(tmpdir(), "yaw-mcp-defrt-"));
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
  resetDefaultRuntimeCache();
  // Also cleared here, not just in afterEach: YAW_MCP_DEFAULT_RUNTIME is a
  // DOCUMENTED opt-out, so a developer or CI job can have it exported before
  // the suite starts. The defaultRuntime() tests below read the real process
  // env (that is the production path), and the env short-circuits ahead of the
  // cache logic they exist to pin -- so an inherited value does not just fail
  // them, it makes "caches a degraded read that still resolved a value" pass
  // for the wrong reason. afterEach alone only covers the second test onward.
  delete process.env.YAW_MCP_DEFAULT_RUNTIME;
});

afterEach(() => {
  rmSync(synthHome, { recursive: true, force: true });
  resetDefaultRuntimeCache();
  delete process.env.YAW_MCP_DEFAULT_RUNTIME;
});

function writeBundles(dir: string, content: unknown) {
  mkdirSync(join(dir, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(localBundlesPath(join(dir, CONFIG_DIRNAME)), JSON.stringify(content));
}

describe("describeDefaultRuntime", () => {
  it("returns the env value with source 'env' when YAW_MCP_DEFAULT_RUNTIME is set", async () => {
    const r = await describeDefaultRuntime({
      env: { YAW_MCP_DEFAULT_RUNTIME: "oam" },
      cwd: synthCwd,
      home: synthHome,
    });
    expect(r).toEqual({ runtime: "oam", source: "env", path: null });
  });

  it("env wins over bundles.json defaultRuntime", async () => {
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    const r = await describeDefaultRuntime({
      env: { YAW_MCP_DEFAULT_RUNTIME: "node" },
      cwd: synthCwd,
      home: synthHome,
    });
    expect(r).toEqual({ runtime: "node", source: "env", path: null });
  });

  it("falls through to bundles.json defaultRuntime with source 'bundles' + the file path", async () => {
    // Seam omitted: describeDefaultRuntime loads bundles.json itself.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    const r = await describeDefaultRuntime({ env: {}, cwd: synthCwd, home: synthHome });
    expect(r).toEqual({
      runtime: "oam",
      source: "bundles",
      path: localBundlesPath(join(synthHome, CONFIG_DIRNAME)),
    });
  });

  it("trims the env value, so cmd.exe's `set VAR=node && ...` still opts out", async () => {
    // cmd.exe keeps the space before `&&` in the value. Untrimmed, "node "
    // was invalid and fell through to bundles.json's oam default.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    const r = await describeDefaultRuntime({
      env: { YAW_MCP_DEFAULT_RUNTIME: "node " },
      cwd: synthCwd,
      home: synthHome,
    });
    expect(r).toEqual({ runtime: "node", source: "env", path: null });
  });

  it("ignores an invalid env value and falls through", async () => {
    const r = await describeDefaultRuntime({
      env: { YAW_MCP_DEFAULT_RUNTIME: "wasm" },
      cwd: synthCwd,
      home: synthHome,
    });
    expect(r).toEqual({ runtime: null, source: null, path: null });
  });

  it("returns null/null when nothing is configured", async () => {
    const r = await describeDefaultRuntime({ env: {}, cwd: synthCwd, home: synthHome });
    expect(r).toEqual({ runtime: null, source: null, path: null });
  });

  it("threads env into the load, so the caller's env decides which project file is honoured", async () => {
    // `env` is not just the YAW_MCP_DEFAULT_RUNTIME source: it is handed to
    // loadLocalBundles so the loader's project-trust gate sees the SAME
    // environment the caller's own probe did. Without it the loader falls back
    // to process.env, and this resolver could honour a project bundles.json
    // that doctor -- running with an injected env -- reports as ignored, so
    // doctor's OAM RUNTIME section would name a default no other surface
    // agrees with. Nothing else in this file fails if the argument is deleted.
    //
    // The trust bypass is the observable end of that thread: same two files,
    // two different injected envs, two different answers.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "node" });
    writeBundles(synthCwd, { version: 1, servers: [], defaultRuntime: "oam" });

    // No bypass in the injected env -> the project file is unapproved and
    // ignored -> the user-global value is the one reported.
    expect(await describeDefaultRuntime({ env: {}, cwd: synthCwd, home: synthHome })).toEqual({
      runtime: "node",
      source: "bundles",
      path: localBundlesPath(join(synthHome, CONFIG_DIRNAME)),
    });

    // Bypass set on the INJECTED env only (never process.env) -> the loader
    // honours the project file, and its value wins.
    expect(
      await describeDefaultRuntime({ env: { YAW_MCP_TRUST_PROJECT: "1" }, cwd: synthCwd, home: synthHome }),
    ).toEqual({
      runtime: "oam",
      source: "bundles",
      path: localBundlesPath(join(synthCwd, CONFIG_DIRNAME)),
    });
  });

  // The `bundles` seam exists so a caller that ALREADY read bundles.json (doctor
  // reads it for its server list) does not read it a second time -- the second
  // read re-emits every read-time warning, so a malformed file logged
  // "bundles.json is not valid JSON" twice per doctor run. These pin that the
  // passed-in load is the one that decides, and that no fallback read happens.
  describe("the pre-loaded `bundles` seam", () => {
    it("answers from the handed-in load instead of reading the file", async () => {
      // The on-disk file says "node" and the handed-in load says "oam". If the
      // seam were ignored (or used only as a hint) this would come back "node".
      writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "node" });
      const r = await describeDefaultRuntime({
        env: {},
        cwd: synthCwd,
        home: synthHome,
        bundles: { defaultRuntime: "oam", defaultRuntimePath: "/somewhere/bundles.json" },
      });
      expect(r).toEqual({ runtime: "oam", source: "bundles", path: "/somewhere/bundles.json" });
    });

    it("treats an explicit null (the caller's load FAILED) as 'nothing configured', with no retry read", async () => {
      // Same answer its own `.catch(() => null)` would have reached, which is
      // what makes handing the failure over safe. Crucially it must not fall
      // back to loading the file itself -- that is the double-warning bug.
      writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
      const r = await describeDefaultRuntime({ env: {}, cwd: synthCwd, home: synthHome, bundles: null });
      expect(r).toEqual({ runtime: null, source: null, path: null });
    });

    it("the env var still outranks a handed-in bundles load", async () => {
      const r = await describeDefaultRuntime({
        env: { YAW_MCP_DEFAULT_RUNTIME: "node" },
        cwd: synthCwd,
        home: synthHome,
        bundles: { defaultRuntime: "oam", defaultRuntimePath: "/somewhere/bundles.json" },
      });
      expect(r).toEqual({ runtime: "node", source: "env", path: null });
    });
  });
});

describe("defaultRuntime (cached hot-path variant)", () => {
  // Unlike describeDefaultRuntime, this reads process.env directly (it runs on
  // the upstream connect path, which has no opts to inject), so the env tests
  // here mutate the real var -- see the beforeEach/afterEach deletes. The
  // bundles path is driven through the `cwd`/`home` test hook so assertions do
  // not depend on the machine the suite runs on.
  it("honors YAW_MCP_DEFAULT_RUNTIME from process.env", async () => {
    process.env.YAW_MCP_DEFAULT_RUNTIME = "oam";
    expect(await defaultRuntime()).toBe("oam");
    process.env.YAW_MCP_DEFAULT_RUNTIME = "node";
    expect(await defaultRuntime()).toBe("node");
  });

  it("ignores an invalid env value and falls through to the bundles path", async () => {
    // The hot-path twin of the describeDefaultRuntime invalid-value test. Both
    // resolvers share readEnvChoice, and this pins that this branch really
    // routes through it: if someone loosens what counts as valid for doctor
    // only, doctor would report a default the connect path does not honor.
    process.env.YAW_MCP_DEFAULT_RUNTIME = "wasm";
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBe("oam");
  });

  it("does not cache a bundles.json that exists but will not parse", async () => {
    // The cache holds for the process lifetime, and `null` now means
    // oam-when-installed -- so caching a failed read as "nothing configured"
    // would silently INVERT an explicit `defaultRuntime: "node"` until the
    // broker restarts. A degraded read has to stay retryable.
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    const file = localBundlesPath(join(synthHome, CONFIG_DIRNAME));
    writeFileSync(file, "{ not json at all");

    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBeNull();

    // Same process, file now readable: the next call must SEE it rather than
    // serve the null it just returned.
    writeFileSync(file, JSON.stringify({ version: 1, servers: [], defaultRuntime: "node" }));
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBe("node");
  });

  it("does not re-read a bundles.json that is still the same broken file", async () => {
    // The degraded read is deliberately not cached as an ANSWER (above), which
    // used to mean the whole load -- read, project-trust hash, parse -- ran
    // again on EVERY connect for as long as the file stayed broken. It is
    // negative-cached on the file's stat signature instead: one stat per
    // connect, and a CHANGED file still gets re-read (pinned by the test
    // above).
    //
    // Holding the signature fixed across a content change is the only way to
    // observe the skipped read from outside the module: the replacement is
    // written at the same byte length and stamped with the same mtime, so a
    // call that re-read the file would answer "node" here.
    //
    // The clock is pinned for BOTH calls rather than left on wall time: the
    // skip only holds inside DEGRADED_RECHECK_MS, so on a loaded machine (a
    // slow trust hash, a GC pause, a suspended CI runner) the second call
    // could cross the 5s boundary, re-read, and answer "node" -- a failure
    // about scheduling, not about the negative cache this test pins.
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    const file = localBundlesPath(join(synthHome, CONFIG_DIRNAME));
    const valid = JSON.stringify({ version: 1, servers: [], defaultRuntime: "node" });
    const broken = "{ not json at all".padEnd(valid.length, " ");
    expect(broken.length).toBe(valid.length);
    const stamp = new Date(2020, 0, 1);
    const t0 = Date.now();
    const nowFixed = () => t0;

    writeFileSync(file, broken);
    utimesSync(file, stamp, stamp);
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome, now: nowFixed })).toBeNull();

    writeFileSync(file, valid);
    utimesSync(file, stamp, stamp);
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome, now: nowFixed })).toBeNull();
  });

  it("caches a degraded read that still resolved a value", async () => {
    // The other half of the exemption, and the shape the whole fix is about:
    // an approved-but-unparseable PROJECT file leaves config null while the
    // user-global file still supplies the machine-level knob. That IS an
    // answer, so it must cache rather than re-read on every connect -- the
    // exemption is for degraded-AND-empty, not for degraded.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "node" });
    mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
    const projectFile = localBundlesPath(join(synthCwd, CONFIG_DIRNAME));
    writeFileSync(projectFile, "{ not json at all");
    const { grantTrust } = await import("../trust.js");
    await grantTrust(projectFile, readFileSync(projectFile), { home: synthHome });

    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBe("node");

    // Cached: with nothing changed on disk, the next call does not read again.
    loadCalls.n = 0;
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBe("node");
    expect(loadCalls.n).toBe(0);
  });

  it("picks up an edited defaultRuntime on the next call, without a restart", async () => {
    // The answer used to be cached for the process lifetime, so a user who
    // set `defaultRuntime: "node"` to get a misbehaving sidecar off oam saw
    // no change until the broker restarted -- while every activation error
    // told them a bundles.json edit is picked up on the next call. The cache
    // is keyed on the stat signature of the files the read consulted, so the
    // edit invalidates it and an untouched file still costs no read.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    const opts = { cwd: synthCwd, home: synthHome };
    expect(await defaultRuntime(opts)).toBe("oam");

    loadCalls.n = 0;
    expect(await defaultRuntime(opts)).toBe("oam");
    expect(loadCalls.n, "an unchanged file must not be re-read per connect").toBe(0);

    // "node" and "oam" differ in length, so the size half of the signature
    // moves even when both writes land in one mtime tick.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "node" });
    expect(await defaultRuntime(opts)).toBe("node");
    expect(loadCalls.n).toBe(1);

    // ...and removing the knob is an edit too.
    writeBundles(synthHome, { version: 1, servers: [] });
    expect(await defaultRuntime(opts)).toBeNull();
  });

  it("keeps the last good defaultRuntime while an edit leaves bundles.json unparseable", async () => {
    // A half-finished edit saved with a JSON syntax error changes the stat
    // signature, so the cached "node" is re-read -- and the re-read is
    // degraded and empty. Answering null there hands the connect path its
    // oam-when-installed fallback: an explicit `defaultRuntime: "node"`
    // inverted for as long as the file stays broken, which is the failure the
    // degraded exemption exists to prevent. The last good value is served
    // instead, and the file is still re-read once it is fixed.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "node" });
    const file = localBundlesPath(join(synthHome, CONFIG_DIRNAME));
    const t0 = Date.now();
    const opts = { cwd: synthCwd, home: synthHome, now: () => t0 };
    expect(await defaultRuntime(opts)).toBe("node");

    writeFileSync(file, '{ "version": 1, "servers": [], "defaultRuntime": "node"');
    expect(await defaultRuntime(opts)).toBe("node");

    // The still-broken file answers from the stat gate, with the same value
    // and without another load.
    loadCalls.n = 0;
    expect(await defaultRuntime(opts)).toBe("node");
    expect(loadCalls.n).toBe(0);

    // Fixed with a different value: the kept answer must not outlive the
    // broken file. "oam" differs in length, so the signature moves.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    expect(await defaultRuntime(opts)).toBe("oam");
  });

  it("drops the last good defaultRuntime when bundles.json is deleted", async () => {
    // Deleting the file is not a degraded read -- the loader reports no path
    // -- so it is an answer ("nothing configured") and replaces the old one.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "node" });
    const opts = { cwd: synthCwd, home: synthHome };
    expect(await defaultRuntime(opts)).toBe("node");

    rmSync(localBundlesPath(join(synthHome, CONFIG_DIRNAME)));
    expect(await defaultRuntime(opts)).toBeNull();
  });

  it("picks up a user-global defaultRuntime written after a broken PROJECT file armed the cache", async () => {
    // The degraded verdict is a function of TWO files: a broken-but-honoured
    // project bundles.json still falls back to the user-global file for the
    // machine-level knob. Keying the negative cache on the project file alone
    // meant this sequence answered null forever -- the connect path then
    // resolves oam, silently inverting the explicit "node" the user just
    // wrote. That is the precise inversion the degraded exemption exists to
    // prevent, so it must not survive in the two-file subcase.
    mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
    const projectFile = localBundlesPath(join(synthCwd, CONFIG_DIRNAME));
    writeFileSync(projectFile, "{ not json at all");
    const { grantTrust } = await import("../trust.js");
    await grantTrust(projectFile, readFileSync(projectFile), { home: synthHome });

    // Global has nothing yet -> degraded AND empty -> negative cache armed.
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBeNull();

    // User sets the knob in the user-global file. The project file is
    // untouched, so a project-only stat gate sees no change and skips the
    // re-read.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "node" });
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBe("node");
  });

  it("picks up a PROJECT bundles.json created after a broken GLOBAL file armed the cache, once the recheck window lapses", async () => {
    // The mirror of the case above, and the hole the first version of this
    // fix still had: when the BROKEN file is the user-global one, a watch set
    // derived from it alone never sees the project candidate, so a project
    // bundles.json created afterwards was invisible for the process lifetime.
    // The stat gate cannot see it either -- with no project `.yaw-mcp/` when
    // the probe was armed, the loader's consultedPaths lists only the global
    // file -- so the staleness is BOUNDED instead: the new project file is
    // picked up once DEGRADED_RECHECK_MS lapses (see default-runtime.ts).
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(localBundlesPath(join(synthHome, CONFIG_DIRNAME)), "{ not json at all");

    // Pinned clock for the two calls that must land INSIDE the recheck
    // window. On wall time the grantTrust round trip between them could
    // outlast DEGRADED_RECHECK_MS on a slow machine, and the stale-null
    // assertion below would then fail for a scheduling reason rather than
    // the caching one it is about.
    const t0 = Date.now();
    const nowFixed = () => t0;

    // Broken global, no project file -> degraded AND empty -> cache armed.
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome, now: nowFixed })).toBeNull();

    // User drops a project bundles.json in and approves it. The global file
    // is untouched, so a global-only stat gate skips the re-read.
    mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
    const projectFile = localBundlesPath(join(synthCwd, CONFIG_DIRNAME));
    writeFileSync(projectFile, JSON.stringify({ version: 1, servers: [], defaultRuntime: "node" }));
    const { grantTrust } = await import("../trust.js");
    await grantTrust(projectFile, readFileSync(projectFile), { home: synthHome });

    // Still inside the recheck window: the global file is byte-identical and
    // no stat can see a directory that did not exist when the probe was
    // armed, so the stale null is served. This is the documented bound, not
    // an accident -- pinning it keeps the window from being quietly widened.
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome, now: nowFixed })).toBeNull();

    // Past the window, the verdict is re-derived and the new project file
    // wins. Injected clock rather than a real wait: the guarantee is "bounded
    // staleness", and a test that sleeps would pin the duration instead.
    const past = () => Date.now() + 10_000;
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome, now: past })).toBe("node");
  });

  it("still caches the healthy no-bundles.json case", async () => {
    // Only degraded-AND-empty is exempt. "Nothing configured anywhere" is the
    // common shape and sits on the connect path, so it must not re-read per
    // spawn -- pin that the exemption did not swallow the cache whole.
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBeNull();

    loadCalls.n = 0;
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBeNull();
    expect(loadCalls.n).toBe(0);

    // The absence of the user-global file is part of that answer, so
    // CREATING it is a change the cache has to see.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    expect(await defaultRuntime({ cwd: synthCwd, home: synthHome })).toBe("oam");
  });

  it("collapses a CONCURRENT burst of calls into one bundles.json read", async () => {
    // The result cache is written after the await, so on its own it does
    // nothing for the burst that actually happens on this path: prewarm
    // connects every active server at the same moment, every one of those
    // calls finds the cache still undefined, and each starts its own full
    // load -- read, project-trust walk, hash, parse -- plus its own copy of
    // the loader's read-time warnings. Memoizing the in-flight PROMISE is
    // what makes the module's documented "read once" true for that case.
    writeBundles(synthHome, { version: 1, servers: [], defaultRuntime: "oam" });
    const opts = { cwd: synthCwd, home: synthHome };
    loadCalls.n = 0;

    const answers = await Promise.all([defaultRuntime(opts), defaultRuntime(opts), defaultRuntime(opts)]);

    expect(answers).toEqual(["oam", "oam", "oam"]);
    expect(loadCalls.n).toBe(1);
  });
});

describe("describeServerRuntime", () => {
  const oamOk: OamProbe = {
    bin: "/usr/local/bin/oam",
    binPath: "/usr/local/bin/oam",
    version: MIN_OAM_VERSION,
    belowMin: false,
    failure: null,
    failureDetail: null,
  };
  const oamMissing: OamProbe = {
    bin: null,
    binPath: null,
    version: null,
    belowMin: false,
    failure: null,
    failureDetail: null,
  };
  // Mirrors what probeOam actually publishes for a below-min oam: bin AND
  // binPath both null (oam-spawn.ts), with the version still reported.
  const oamOld: OamProbe = {
    bin: null,
    binPath: null,
    version: "0.5.0",
    belowMin: true,
    failure: null,
    failureDetail: null,
  };
  // A launch the oam rewrite ACCEPTS, so a verdict below is about the gate the
  // case names and not about the argv. Bare `npx` with no args used to stand in
  // here, and that is a launch rewriteForOam refuses outright (no package
  // spec) -- the very confusion the launch-shape codes exist to end.
  const local = (over: { command?: string; args?: string[]; runtime?: "oam" | "node" } = {}) => ({
    type: "local" as const,
    command: "npx",
    args: ["-y", "@yawlabs/npmjs-mcp"],
    ...over,
  });

  it("remote servers get no runtime verdict (nothing to spawn locally)", () => {
    const v = describeServerRuntime({ type: "remote" }, "oam", oamOk);
    expect(v.runtime).toBeNull();
    expect(v.code).toBe("remote");
  });

  it('per-server runtime:"node" is the escape hatch under a default of "oam"', () => {
    const v = describeServerRuntime(local({ runtime: "node" }), "oam", oamOk);
    expect(v).toMatchObject({ runtime: "node", code: "per-server-node" });
  });

  it("no opt-in anywhere -> oam, because an available oam is now the default", () => {
    // The flip: "unset" used to mean node. It now means oam-when-available, so
    // a machine with oam installed gets it without configuring anything.
    const v = describeServerRuntime(local(), null, oamOk);
    expect(v).toMatchObject({ runtime: "oam", code: "default-oam" });
  });

  it("no opt-in anywhere and no oam -> node, silently", () => {
    // The other half of the flip, and the common case: nothing configured and
    // no oam installed must still be plain node.
    const v = describeServerRuntime(local(), null, oamMissing);
    expect(v).toMatchObject({ runtime: "node", code: "oam-not-installed" });
  });

  it('config default "node" opts the whole machine out', () => {
    // With unset meaning oam, an explicit "node" is the only way to turn the
    // default off config-wide -- so it has to actually work.
    const v = describeServerRuntime(local(), "node", oamOk);
    expect(v).toMatchObject({ runtime: "node", code: "default-node" });
  });

  it('per-server runtime:"oam" with a usable oam -> oam', () => {
    const v = describeServerRuntime(local({ runtime: "oam" }), null, oamOk);
    expect(v).toMatchObject({ runtime: "oam", code: "per-server-oam" });
  });

  it('config default "oam" with a usable oam -> oam', () => {
    const v = describeServerRuntime(local(), "oam", oamOk);
    expect(v).toMatchObject({ runtime: "oam", code: "default-oam" });
  });

  it("oam wanted but not installed -> node, reason says so", () => {
    const v = describeServerRuntime(local({ runtime: "oam" }), null, oamMissing);
    expect(v).toMatchObject({ runtime: "node", code: "oam-not-installed" });
    expect(v.reason).toContain("not installed");
  });

  it("oam wanted but below min version -> node, reason names both versions", () => {
    const v = describeServerRuntime(local({ runtime: "oam" }), null, oamOld);
    expect(v).toMatchObject({ runtime: "node", code: "oam-below-min" });
    expect(v.reason).toContain("0.5.0");
    expect(v.reason).toContain(MIN_OAM_VERSION);
  });

  it("oam wanted but the command is not node/npx -> node", () => {
    const v = describeServerRuntime(local({ command: "docker", runtime: "oam" }), null, oamOk);
    expect(v).toMatchObject({ runtime: "node", code: "not-node-command" });
    expect(v.reason).toContain("not node/npx");
  });

  it("an installed-but-broken oam is 'oam-unusable', never 'oam is not installed'", () => {
    // probeOam publishes bin:null for BOTH an absent oam and one that is present
    // but wedged; only `failure` separates them. Reporting the second as "not
    // installed" sends a user who HAS oam -- often with OAM_BIN aimed straight at
    // it -- off to install it again, while the real cause never surfaces.
    for (const failure of ["timeout", "exit", "spawn"] as const) {
      const probe: OamProbe = {
        bin: null,
        binPath: null,
        version: null,
        belowMin: false,
        failure,
        failureDetail: "boom",
      };
      const v = describeServerRuntime(local({ runtime: "oam" }), null, probe);
      expect(v, failure).toMatchObject({ runtime: "node", code: "oam-unusable" });
      expect(v.reason).toContain("installed and unusable");
      expect(v.reason).not.toContain("oam is not installed");
      // One voice across surfaces: doctor's OAM RUNTIME line prints this same
      // helper directly, so the per-server reason must quote it verbatim rather
      // than word the same failure a second way.
      expect(v.reason).toContain(oamFailureLabel(failure));
    }
  });

  it("below-min outranks unusable, because only it carries actionable numbers", () => {
    // probeOam sets failure:null on the below-min path, so this pins the ORDER
    // of the two gates rather than a shape probeOam emits today: a probe with
    // both flags set must still report the version and the floor.
    const probe: OamProbe = {
      bin: null,
      binPath: null,
      version: "0.5.0",
      belowMin: true,
      failure: "exit",
      failureDetail: "exit 1",
    };
    const v = describeServerRuntime(local({ runtime: "oam" }), null, probe);
    expect(v.code).toBe("oam-below-min");
    expect(v.reason).toContain("0.5.0");
    expect(v.reason).toContain(MIN_OAM_VERSION);
  });

  it("oamFailureLabel gives each probe failure its own wording", () => {
    expect(oamFailureLabel("timeout")).toContain("did not answer in time");
    expect(oamFailureLabel("exit")).toContain("exited non-zero");
    expect(oamFailureLabel("spawn")).toContain("could not be executed");
    // Distinct per shape is the whole point: one shared string would send every
    // failure mode to the same (mostly wrong) fix.
    expect(new Set((["timeout", "exit", "spawn"] as const).map(oamFailureLabel)).size).toBe(3);
  });

  // The gates below are the ones doctor used to report as "oam": the launch
  // shape alone decides them, so the server gets node on every machine, oam
  // installed or not. Each case is asserted TWICE -- once against the verdict
  // and once against rewriteForOam itself, with an oam binary present and a
  // resolver that would resolve anything -- so a future gate added to one and
  // not the other fails here rather than in a user's doctor output.
  describe("launch shapes rewriteForOam deterministically refuses", () => {
    const deps = { oamBin: oamOk.bin, resolveEntry: () => "/tmp/entry.js" };

    const refused: Array<{ what: string; command: string; args: string[]; code: string; says: string }> = [
      { what: "node with nothing to run", command: "node", args: [], code: "node-no-entry", says: "no entry file" },
      {
        what: "node whose first arg is a node flag oam refuses",
        command: "node",
        args: ["--report-on-process-timeout", "server.js"],
        code: "node-flag-entry",
        says: "--report-on-process-timeout",
      },
      {
        what: "node whose first arg is a node flag whose effect differs on oam",
        command: "node",
        args: ["--enable-source-maps", "server.js"],
        code: "node-flag-entry",
        says: "--enable-source-maps",
      },
      {
        what: "node with a flag off the allowlist after an allowlisted one",
        command: "node",
        args: ["--no-warnings", "--inspect", "server.js"],
        code: "node-flag-entry",
        says: "--inspect",
      },
      {
        what: "node with a value flag given spaced",
        command: "node",
        args: ["--max-old-space-size", "4096", "server.js"],
        code: "node-flag-entry",
        says: "--max-old-space-size=<value>",
      },
      {
        what: "node with a value flag whose value oam would read differently",
        command: "node",
        args: ["--max-old-space-size=abc", "server.js"],
        code: "node-flag-entry",
        says: "a value yaw-mcp does not pass to oam",
      },
      {
        what: "node with an allowlisted flag and nothing to run",
        command: "node",
        args: ["--max-old-space-size=4096"],
        code: "node-no-entry",
        says: "no entry file",
      },
      { what: "npx with only -y", command: "npx", args: ["-y"], code: "npx-no-spec", says: "no package" },
      {
        what: "npx carrying a flag yaw-mcp does not parse",
        command: "npx",
        args: ["-y", "--package=x", "run"],
        code: "npx-flag-spec",
        says: "--package=x",
      },
      {
        what: "npx pointed at a git target",
        command: "npx",
        args: ["-y", "github:owner/repo"],
        code: "npx-non-registry-spec",
        says: "github:owner/repo",
      },
      {
        what: "npx pointed at a local path",
        command: "npx",
        args: ["-y", "./local-server"],
        code: "npx-non-registry-spec",
        says: "./local-server",
      },
      {
        what: "npx pinning a version range",
        command: "npx",
        args: ["-y", "server-memory@^1.2.3"],
        code: "npx-version-range",
        says: "^1.2.3",
      },
    ];

    for (const c of refused) {
      it(`${c.what} -> node (${c.code}), and the rewrite agrees`, () => {
        const v = describeServerRuntime(
          { type: "local", command: c.command, args: c.args, runtime: "oam" },
          "oam",
          oamOk,
        );
        expect(v).toMatchObject({ runtime: "node", code: c.code });
        expect(v.reason).toContain(c.says);
        expect(rewriteForOam(c.command, [...c.args], deps)).toEqual({ command: c.command, args: c.args });
      });
    }

    const accepted: Array<{ what: string; command: string; args: string[] }> = [
      { what: "node with a real entry", command: "node", args: ["server.js", "--port", "0"] },
      // oam (since 0.19.5) takes node flags after `run`; the allowlisted
      // ones ride along, so doctor must report oam for them.
      { what: "node with a heap-size flag", command: "node", args: ["--max-old-space-size=4096", "server.js"] },
      {
        what: "node with --pending-deprecation and --process-timeout (0.27.0 allowlist)",
        command: "node",
        args: ["--pending-deprecation", "--process-timeout=30s", "server.js"],
      },
      {
        what: "node with several allowlisted flags and a TypeScript entry",
        command: "node",
        args: ["--no-warnings", "--dns-result-order=ipv4first", "server.ts", "--port", "0"],
      },
      { what: "npx with a bare spec", command: "npx", args: ["-y", "@yawlabs/npmjs-mcp"] },
      { what: "npx with a dist-tag", command: "npx", args: ["-y", "@yawlabs/npmjs-mcp@latest"] },
      { what: "npx with an exact pin", command: "npx", args: ["-y", "server-memory@1.2.3"] },
      // The launcher is matched on its BASENAME at spawn time, so doctor must
      // not fall back to node just because the config spells out a path.
      { what: "an absolute npx path", command: "/usr/local/bin/npx", args: ["-y", "server-memory"] },
    ];

    for (const c of accepted) {
      it(`${c.what} still reports oam, and the rewrite takes it`, () => {
        const v = describeServerRuntime(
          { type: "local", command: c.command, args: c.args, runtime: "oam" },
          "oam",
          oamOk,
        );
        expect(v).toMatchObject({ runtime: "oam", code: "per-server-oam" });
        expect(rewriteForOam(c.command, [...c.args], deps).command).toBe(oamOk.bin);
      });
    }

    it("omitted args read as the empty argv, matching connectToUpstream's `config.args ?? []`", () => {
      const v = describeServerRuntime({ type: "local", command: "node", runtime: "oam" }, "oam", oamOk);
      expect(v).toMatchObject({ runtime: "node", code: "node-no-entry" });
    });

    it("a refused shape outranks the oam-not-installed verdict", () => {
      // Both produce node, but only one is actionable: installing oam does
      // nothing for a launch the rewrite refuses on shape.
      const v = describeServerRuntime(
        { type: "local", command: "npx", args: ["-y", "github:owner/repo"], runtime: "oam" },
        null,
        oamMissing,
      );
      expect(v.code).toBe("npx-non-registry-spec");
      expect(v.reason).not.toContain("not installed");
    });

    it("an explicit per-server node opt-out still wins over the shape gates", () => {
      // The shape checks sit AFTER the opt-out branches, so a server the user
      // pinned to node is reported as pinned, not as malformed.
      const v = describeServerRuntime(
        { type: "local", command: "npx", args: ["-y", "github:owner/repo"], runtime: "node" },
        "oam",
        oamOk,
      );
      expect(v.code).toBe("per-server-node");
    });
  });
});
