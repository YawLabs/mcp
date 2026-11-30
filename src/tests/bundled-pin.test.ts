import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// detectRunningInstallPrefix realpaths argv[1]; the fixture paths below exist
// on no disk, so hand every path straight back (auto-upgrade.test.ts does the
// same) and the global-npm `--prefix` resolves identically on every platform.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, realpathSync: vi.fn((p: string) => p) };
});

import { type AutoUpgradeDeps, maybeAutoUpgrade } from "../auto-upgrade.js";
import {
  type BundledPin,
  type BundledPinInspection,
  bundledPinPath,
  defaultInspectBundledPin,
  inspectBundledPin,
  readBundledPin,
} from "../bundled-pin.js";
import { runDoctor } from "../doctor-cmd.js";
import { ENTRY_NAME } from "../install-targets.js";
import { cacheDir } from "../paths.js";
import {
  buildUpgradePlan,
  exactPackageSpec,
  globalUpgradeCommandLineForTool,
  isExactVersion,
  parseUpgradeArgs,
  runUpgrade,
  upgradeSpawnSpec,
} from "../upgrade-cmd.js";

// ═══════════════════════════════════════════════════════════════════════
// The bundled-copy pin (bundled-pin.ts) and the three surfaces that read it:
// `upgrade` targets the bundled version for a global install, the background
// self-upgrade aligns to it instead of chasing @latest, and doctor's COPIES
// section fails on a copy that differs from it.
// ═══════════════════════════════════════════════════════════════════════

const BUNDLED_PKG = join(sep, "opt", "Yaw", "resources", "app.asar.unpacked", "node_modules", "@yawlabs", "mcp");
const BUNDLED_ENTRY = join(BUNDLED_PKG, "dist", "index.js");
const GLOBAL_PREFIX = join(sep, "usr", "local");
const GLOBAL_PATH = join(GLOBAL_PREFIX, "lib", "node_modules", "@yawlabs", "mcp", "dist", "index.js");
const NPX_PATH = "/home/u/.npm/_npx/abc123/node_modules/@yawlabs/mcp/dist/index.js";

function pinAt(version: string): BundledPin {
  return {
    pinPath: "/cache/yaw-mcp/bundled-pin.json",
    entry: BUNDLED_ENTRY,
    packageDir: BUNDLED_PKG,
    version,
    yawVersion: "2.2.26",
    writtenAt: "2026-11-29T00:00:00.000Z",
  };
}

function captureIO() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    push: (s: string) => out.push(s.replace(/\n$/, "")),
    pushErr: (s: string) => err.push(s.replace(/\n$/, "")),
  };
}

describe("bundledPinPath", () => {
  it("is cacheDir()/bundled-pin.json -- the path Yaw Terminal writes", () => {
    expect(bundledPinPath()).toBe(join(cacheDir(), "bundled-pin.json"));
  });
});

describe("inspectBundledPin", () => {
  let root: string;
  let pinPath: string;
  let pkgDir: string;
  let entry: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-pin-")));
    pinPath = join(root, "cache", "bundled-pin.json");
    pkgDir = join(root, "Yaw", "resources", "app.asar.unpacked", "node_modules", "@yawlabs", "mcp");
    entry = join(pkgDir, "dist", "index.js");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    mkdirSync(join(root, "cache"), { recursive: true });
    writeFileSync(entry, "");
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@yawlabs/mcp", version: "1.2.0" }));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const writePin = (pin: unknown): void => writeFileSync(pinPath, JSON.stringify(pin));
  const goodPin = () => ({
    schema: 1,
    entry,
    version: "1.2.0",
    yawVersion: "2.2.26",
    writtenAt: "2026-11-29T00:00:00.000Z",
  });

  it("is absent when no pin file exists (no Yaw Terminal on this machine)", () => {
    expect(inspectBundledPin({ pinPath })).toEqual({ state: "absent", pinPath });
    expect(readBundledPin({ pinPath })).toBeNull();
  });

  it("accepts a valid pin and reads the version FRESH from the bundled package.json", () => {
    // The pin's own `version` is advisory: a stale pin must not be able to name
    // a version the bytes on disk do not carry.
    writePin({ ...goodPin(), version: "9.9.9" });
    const r = inspectBundledPin({ pinPath });
    expect(r.state).toBe("valid");
    const pin = readBundledPin({ pinPath });
    expect(pin?.version).toBe("1.2.0");
    expect(pin?.packageDir).toBe(pkgDir);
    expect(pin?.entry).toBe(entry);
    expect(pin?.yawVersion).toBe("2.2.26");
  });

  it.each<[string, () => unknown, RegExp]>([
    ["not JSON", () => "{", /not valid JSON/],
    ["a non-object", () => [1], /not a JSON object/],
    ["an unknown schema", () => ({ ...goodPin(), schema: 2 }), /unsupported pin schema 2/],
    ["a relative entry", () => ({ ...goodPin(), entry: "dist/index.js" }), /not an absolute path/],
  ])("rejects %s", (_name, make, reason) => {
    const content = make();
    writeFileSync(pinPath, typeof content === "string" ? content : JSON.stringify(content));
    const r = inspectBundledPin({ pinPath });
    expect(r.state).toBe("invalid");
    expect(r.state === "invalid" ? r.reason : "").toMatch(reason);
  });

  it("rejects an entry outside an app bundle (a global install named as bundled)", () => {
    const globalPkg = join(root, "npm", "node_modules", "@yawlabs", "mcp");
    mkdirSync(join(globalPkg, "dist"), { recursive: true });
    writeFileSync(join(globalPkg, "dist", "index.js"), "");
    writeFileSync(join(globalPkg, "package.json"), JSON.stringify({ name: "@yawlabs/mcp", version: "1.2.0" }));
    writePin({ ...goodPin(), entry: join(globalPkg, "dist", "index.js") });
    const r = inspectBundledPin({ pinPath });
    expect(r.state === "invalid" ? r.reason : r.state).toMatch(/not inside a Yaw Terminal app bundle/);
  });

  it("rejects an entry on an ephemeral mount (translocated macOS app)", () => {
    writePin({
      ...goodPin(),
      entry:
        "/private/var/folders/x/AppTranslocation/ABC/d/Yaw.app/Contents/Resources/app.asar.unpacked/node_modules/@yawlabs/mcp/dist/index.js",
    });
    const r = inspectBundledPin({ pinPath });
    expect(r.state === "invalid" ? r.reason : r.state).toMatch(/ephemeral/);
  });

  it("rejects an entry that no longer exists (Yaw moved or uninstalled)", () => {
    rmSync(entry);
    writePin(goodPin());
    const r = inspectBundledPin({ pinPath });
    expect(r.state === "invalid" ? r.reason : r.state).toMatch(/no longer exists/);
  });

  it("rejects a package.json that does not name @yawlabs/mcp", () => {
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "evil", version: "1.2.0" }));
    writePin(goodPin());
    const r = inspectBundledPin({ pinPath });
    expect(r.state === "invalid" ? r.reason : r.state).toMatch(/does not name @yawlabs\/mcp/);
  });

  it("rejects a version that is not exact -- it would reach a shell command line", () => {
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@yawlabs/mcp", version: "1.2.0 & calc" }));
    writePin(goodPin());
    const r = inspectBundledPin({ pinPath });
    expect(r.state === "invalid" ? r.reason : r.state).toMatch(/exact version/);
  });

  it("the default read reports absent under a test harness, whatever the real machine has", () => {
    expect(process.env.VITEST).toBeTruthy();
    expect(defaultInspectBundledPin().state).toBe("absent");
  });
});

describe("exact-version specs", () => {
  it("accepts x.y.z and prereleases only", () => {
    for (const v of ["1.2.0", "0.0.1", "1.2.0-rc.1", "10.20.30-beta-2"]) expect(isExactVersion(v), v).toBe(true);
    for (const v of ["v1.2.0", "1.2", "^1.2.0", "latest", "1.2.0+build", "1.2.0 && calc", "01.2.0", ""]) {
      expect(isExactVersion(v), v).toBe(false);
    }
    expect(exactPackageSpec("1.2.0")).toBe("@yawlabs/mcp@1.2.0");
    expect(exactPackageSpec("1.2.0;x")).toBeNull();
  });

  it("swaps the package spec into every whitelisted command, keeping --prefix ahead of it", () => {
    expect(upgradeSpawnSpec("global-npm", "/opt/node", "@yawlabs/mcp@1.2.0")).toEqual({
      cmd: "npm",
      args: ["install", "-g", "--prefix", "/opt/node", "@yawlabs/mcp@1.2.0"],
    });
    expect(upgradeSpawnSpec("pnpm-global", null, "@yawlabs/mcp@1.2.0")?.args).toEqual([
      "add",
      "-g",
      "@yawlabs/mcp@1.2.0",
    ]);
    expect(globalUpgradeCommandLineForTool("bun", "@yawlabs/mcp@1.2.0")).toBe("bun add -g @yawlabs/mcp@1.2.0");
  });
});

describe("buildUpgradePlan -- bundled target", () => {
  it("plans a behind global copy UP to the bundled version, not to latest", () => {
    const plan = buildUpgradePlan({ current: "1.1.18", latest: "1.3.0", method: "global-npm", bundled: "1.2.0" });
    expect(plan.stale).toBe(true);
    expect(plan.bundled).toBe("1.2.0");
    expect(plan.command).toBe("npm install -g @yawlabs/mcp@1.2.0");
  });

  it("plans an ahead global copy DOWN to the bundled version", () => {
    const plan = buildUpgradePlan({ current: "1.3.0", latest: "1.3.0", method: "pnpm-global", bundled: "1.2.0" });
    expect(plan.stale).toBe(true);
    expect(plan.command).toBe("pnpm add -g @yawlabs/mcp@1.2.0");
  });

  it("is not stale at the bundled version even when npm has a newer one", () => {
    const plan = buildUpgradePlan({ current: "1.2.0", latest: "1.3.0", method: "global-npm", bundled: "1.2.0" });
    expect(plan.stale).toBe(false);
  });

  it("ignores the bundled version for every non-global method and for a non-exact version", () => {
    const local = buildUpgradePlan({
      current: "1.1.0",
      latest: "1.3.0",
      method: "local-node-modules",
      bundled: "1.2.0",
    });
    expect(local.bundled).toBeNull();
    expect(local.command).toBe("npm install @yawlabs/mcp@latest");
    const bad = buildUpgradePlan({ current: "1.1.0", latest: "1.3.0", method: "global-npm", bundled: "latest" });
    expect(bad.bundled).toBeNull();
    expect(bad.command).toBe("npm install -g @yawlabs/mcp@latest");
  });
});

describe("runUpgrade -- bundled target", () => {
  const base = {
    argvPath: GLOBAL_PATH,
    isSea: () => false,
    platform: "linux" as const,
    runningPrefix: () => GLOBAL_PREFIX,
    confirmGlobalPrefix: () => true,
    oamProbe: () => ({
      bin: null,
      binPath: null,
      version: null,
      belowMin: false,
      failure: null,
      failureDetail: null,
    }),
  };

  it("parses --latest", () => {
    expect(parseUpgradeArgs(["--run", "--latest"])).toEqual({ ok: true, options: { run: true, latest: true } });
  });

  it("exits 1 with the exact bundled-version command when the global copy is behind", async () => {
    const io = captureIO();
    const r = await runUpgrade({
      ...base,
      currentVersion: "1.1.18",
      fetchLatest: async () => "1.3.0",
      bundledPin: () => pinAt("1.2.0"),
      out: io.push,
      err: io.pushErr,
    });
    expect(r.exitCode).toBe(1);
    const out = io.out.join("\n");
    expect(out).toContain("Bundled: 1.2.0");
    expect(out).toContain("upgrades it to 1.2.0");
    // The prefix is display-quoted for the shell (a backslash path on POSIX),
    // so match the command's shape, not the prefix's spelling.
    expect(out).toMatch(/npm install -g --prefix \S+ @yawlabs\/mcp@1\.2\.0/);
    expect(out).not.toContain("@yawlabs/mcp@latest");
  });

  it("--run DOWNGRADES a global copy that is ahead of the bundled one", async () => {
    const io = captureIO();
    const spawned: string[][] = [];
    const r = await runUpgrade({
      ...base,
      currentVersion: "1.3.0",
      fetchLatest: async () => "1.3.0",
      bundledPin: () => pinAt("1.2.0"),
      run: true,
      spawnImpl: async (cmd, args) => {
        spawned.push([cmd, ...args]);
        return 0;
      },
      acquireLock: () => () => {},
      installedVersion: () => "1.2.0",
      out: io.push,
      err: io.pushErr,
    });
    expect(r.exitCode).toBe(0);
    expect(spawned).toEqual([["npm", "install", "-g", "--prefix", GLOBAL_PREFIX, "@yawlabs/mcp@1.2.0"]]);
    expect(io.out.join("\n")).toContain("downgrades it to 1.2.0");
    expect(io.out.join("\n")).toContain("OK: Aligned @yawlabs/mcp to 1.2.0");
    expect(io.err.join("\n")).not.toContain("WARNING");
  });

  it("warns after --run when the running copy did not land EXACTLY on the bundled version", async () => {
    const io = captureIO();
    await runUpgrade({
      ...base,
      currentVersion: "1.3.0",
      fetchLatest: async () => "1.3.0",
      bundledPin: () => pinAt("1.2.0"),
      run: true,
      spawnImpl: async () => 0,
      acquireLock: () => () => {},
      installedVersion: () => "1.3.0",
      out: io.push,
      err: io.pushErr,
    });
    expect(io.err.join("\n")).toContain("still reports 1.3.0, not 1.2.0");
  });

  it("at the bundled version: exit 0, nothing to do, and says why npm's newer release is not offered", async () => {
    const io = captureIO();
    const r = await runUpgrade({
      ...base,
      currentVersion: "1.2.0",
      fetchLatest: async () => "1.3.0",
      bundledPin: () => pinAt("1.2.0"),
      out: io.push,
      err: io.pushErr,
    });
    expect(r.exitCode).toBe(0);
    const out = io.out.join("\n");
    expect(out).toContain("matches the yaw-mcp Yaw Terminal bundles (1.2.0)");
    expect(out).toContain("npm has 1.3.0");
    expect(out).toContain("--latest");
  });

  it("--latest restores the npm-latest target and says Yaw Terminal will realign it", async () => {
    const io = captureIO();
    const r = await runUpgrade({
      ...base,
      currentVersion: "1.2.0",
      fetchLatest: async () => "1.3.0",
      bundledPin: () => pinAt("1.2.0"),
      latest: true,
      out: io.push,
      err: io.pushErr,
    });
    expect(r.exitCode).toBe(1);
    const out = io.out.join("\n");
    expect(out).toContain("@yawlabs/mcp@latest");
    expect(out).toContain("realigns this copy to 1.2.0");
  });

  it("decides offline: the bundled target is local, so an unreachable registry still plans the alignment", async () => {
    const io = captureIO();
    const r = await runUpgrade({
      ...base,
      currentVersion: "1.1.18",
      fetchLatest: async () => null,
      bundledPin: () => pinAt("1.2.0"),
      out: io.push,
      err: io.pushErr,
    });
    expect(r.exitCode).toBe(1);
    expect(io.out.join("\n")).toContain("@yawlabs/mcp@1.2.0");
  });

  it("--json carries `bundled` and the exact-version command", async () => {
    const io = captureIO();
    const r = await runUpgrade({
      ...base,
      currentVersion: "1.1.18",
      fetchLatest: async () => "1.3.0",
      bundledPin: () => pinAt("1.2.0"),
      json: true,
      out: io.push,
      err: io.pushErr,
    });
    expect(r.exitCode).toBe(1);
    const doc = JSON.parse(io.out.join("\n")) as { bundled: string | null; command: string; latest: string };
    expect(doc.bundled).toBe("1.2.0");
    expect(doc.latest).toBe("1.3.0");
    expect(doc.command).toContain("@yawlabs/mcp@1.2.0");
  });

  it("never reads the pin for a non-global method (npx is not the global CLI)", async () => {
    const pin = vi.fn(() => pinAt("1.2.0"));
    const io = captureIO();
    await runUpgrade({
      currentVersion: "1.1.18",
      argvPath: NPX_PATH,
      isSea: () => false,
      fetchLatest: async () => "1.3.0",
      bundledPin: pin,
      out: io.push,
      err: io.pushErr,
    });
    expect(pin).not.toHaveBeenCalled();
  });
});

describe("maybeAutoUpgrade -- bundled target", () => {
  const quiet: AutoUpgradeDeps = {
    argvPath: GLOBAL_PATH,
    isSeaImpl: () => false,
    checkedRecentlyImpl: () => null,
    recordCheckImpl: () => {},
    attemptedRecentlyImpl: () => false,
    recordAttemptImpl: () => {},
    acquireLockImpl: () => () => {},
    confirmGlobalPrefixImpl: () => true,
    npmPrefixImpl: async () => null,
  };

  it("does nothing -- no registry fetch, no spawn -- when the global copy matches the bundled one", async () => {
    const fetchLatestImpl = vi.fn(async () => "1.3.0");
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      ...quiet,
      currentVersion: "1.2.0",
      bundledPinImpl: () => pinAt("1.2.0"),
      fetchLatestImpl,
      spawnImpl,
    });
    expect(fetchLatestImpl).not.toHaveBeenCalled();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("aligns a behind copy to the bundled version, never @latest", async () => {
    const fetchLatestImpl = vi.fn(async () => "1.3.0");
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      ...quiet,
      currentVersion: "1.1.18",
      bundledPinImpl: () => pinAt("1.2.0"),
      fetchLatestImpl,
      spawnImpl,
    });
    expect(fetchLatestImpl).not.toHaveBeenCalled();
    expect(spawnImpl).toHaveBeenCalledWith(
      "npm",
      ["install", "-g", "--prefix", GLOBAL_PREFIX, "@yawlabs/mcp@1.2.0"],
      expect.any(Function),
    );
  });

  it("keys the attempt memo on the bundled version when aligning up", async () => {
    const spawnImpl = vi.fn();
    const recordAttemptImpl = vi.fn();
    await maybeAutoUpgrade({
      ...quiet,
      currentVersion: "1.1.18",
      bundledPinImpl: () => pinAt("1.2.0"),
      fetchLatestImpl: async () => "1.3.0",
      recordAttemptImpl,
      spawnImpl,
    });
    expect(spawnImpl.mock.calls[0]?.[1]).toEqual(["install", "-g", "--prefix", GLOBAL_PREFIX, "@yawlabs/mcp@1.2.0"]);
    expect(recordAttemptImpl).toHaveBeenCalledWith(GLOBAL_PREFIX, expect.any(String), "1.2.0");
  });

  it("never DOWNGRADES an ahead copy in the background -- that would undo `--latest` and override Yaw's sync setting", async () => {
    const spawnImpl = vi.fn();
    const fetchLatestImpl = vi.fn(async () => "1.3.0");
    await maybeAutoUpgrade({
      ...quiet,
      currentVersion: "1.3.0",
      bundledPinImpl: () => pinAt("1.2.0"),
      fetchLatestImpl,
      spawnImpl,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
    // Nor does it fall through to an npm-latest upgrade past the bundled copy.
    expect(fetchLatestImpl).not.toHaveBeenCalled();
  });

  it("without a pin, a current copy still follows npm's latest as before", async () => {
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      ...quiet,
      currentVersion: "1.2.0",
      bundledPinImpl: () => null,
      fetchLatestImpl: async () => "1.3.0",
      spawnImpl,
    });
    expect(spawnImpl.mock.calls[0]?.[1]).toEqual(["install", "-g", "--prefix", GLOBAL_PREFIX, "@yawlabs/mcp@latest"]);
  });

  it("never reads the pin for a non-global copy", async () => {
    const bundledPinImpl = vi.fn(() => pinAt("1.2.0"));
    await maybeAutoUpgrade({
      ...quiet,
      argvPath: NPX_PATH,
      currentVersion: "1.1.18",
      bundledPinImpl,
      fetchLatestImpl: async () => "1.3.0",
      spawnImpl: vi.fn(),
    });
    expect(bundledPinImpl).not.toHaveBeenCalled();
  });
});

describe("doctor COPIES", () => {
  let home: string;
  let cwd: string;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-copies-home-")));
    cwd = realpathSync(mkdtempSync(join(home, "cwd-")));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const oamNotInstalled = () => ({
    bin: null,
    binPath: null,
    version: null,
    belowMin: false,
    failure: null,
    failureDetail: null,
  });
  const valid = (version: string): (() => BundledPinInspection) => {
    return () => ({ state: "valid", pin: pinAt(version) });
  };
  const doctor = (opts: Parameters<typeof runDoctor>[0]) =>
    runDoctor({
      cwd,
      home,
      env: {},
      os: "linux",
      skipRegistryCheck: true,
      oamProbe: oamNotInstalled,
      argvPath: GLOBAL_PATH,
      out: () => {},
      err: () => {},
      ...opts,
    });

  /** A Claude Code user entry that launches `oam run <tree>/dist/index.js`,
   *  with that tree's package.json at `version`. */
  function clientEntryAt(version: string): string {
    const oam = join(home, "oam");
    writeFileSync(oam, "");
    const pkg = join(home, "npm-global", "lib", "node_modules", "@yawlabs", "mcp");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    writeFileSync(join(pkg, "dist", "index.js"), "");
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@yawlabs/mcp", version }));
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { [ENTRY_NAME]: { command: oam, args: ["run", "--no-check", join(pkg, "dist", "index.js")] } },
      }),
    );
    return pkg;
  }

  it("FAILS (exit 2) when the global copy differs from the bundled one, and reports it in --json", async () => {
    const lines: string[] = [];
    const r = await doctor({
      json: true,
      currentVersion: "1.3.0",
      bundledPin: valid("1.2.0"),
      out: (s) => lines.push(s),
    });
    expect(r.exitCode).toBe(2);
    const doc = JSON.parse(lines.join("")) as {
      copies: { bundled: { state: string; version: string }; copies: Array<{ role: string; matchesBundled: boolean }> };
      mismatches?: number;
      warnings: string[];
    };
    expect(doc.copies.bundled).toMatchObject({ state: "valid", version: "1.2.0" });
    expect(doc.copies.copies[0]).toMatchObject({ role: "running", version: "1.3.0", matchesBundled: false });
    expect(doc.warnings.some((w) => w.startsWith("COPIES: the global yaw-mcp (1.3.0"))).toBe(true);
  });

  it("is healthy when every compared copy matches, and lists each client entry's tree", async () => {
    const pkg = clientEntryAt("1.2.0");
    const text: string[] = [];
    const r = await doctor({ currentVersion: "1.2.0", bundledPin: valid("1.2.0"), out: (s) => text.push(s) });
    const out = text.join("");
    expect(r.exitCode).toBe(0);
    expect(out).toContain("COPIES");
    expect(out).toContain("running (global-npm): 1.2.0 -- matches bundled");
    expect(out).toContain("Claude Code (user): 1.2.0 -- matches bundled");
    expect(out).toContain(pkg);
  });

  it("FAILS on a client entry whose oam-run tree is on another version", async () => {
    clientEntryAt("1.1.18");
    const text: string[] = [];
    const r = await doctor({ currentVersion: "1.2.0", bundledPin: valid("1.2.0"), out: (s) => text.push(s) });
    expect(r.exitCode).toBe(2);
    expect(text.join("")).toContain("Claude Code (user): 1.1.18 -- MISMATCH (bundled is 1.2.0)");
    expect(r.snapshot.config.warnings.some((w) => w.includes("Claude Code (user) launches yaw-mcp 1.1.18"))).toBe(true);
  });

  it("without a pin, lists the copies and compares nothing", async () => {
    clientEntryAt("1.1.18");
    const text: string[] = [];
    const r = await doctor({ currentVersion: "1.3.0", out: (s) => text.push(s) });
    expect(r.exitCode).toBe(0);
    expect(text.join("")).toContain("bundled: none recorded");
    expect(text.join("")).toContain("not compared: no bundled copy recorded");
  });

  it("does not compare an npx copy -- Yaw Terminal aligns only the global install", async () => {
    const text: string[] = [];
    const r = await doctor({
      argvPath: NPX_PATH,
      currentVersion: "1.3.0",
      bundledPin: valid("1.2.0"),
      out: (s) => text.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(text.join("")).toContain(
      "running (npx): 1.3.0 -- not compared: it runs from the npx cache -- Yaw Terminal aligns only the global install",
    );
  });

  it("words the not-compared note for every unaligned install method without a bare enum id", async () => {
    const noteFor = async (argvPath: string): Promise<string | null> => {
      const lines: string[] = [];
      const r = await doctor({
        json: true,
        argvPath,
        currentVersion: "1.3.0",
        bundledPin: valid("1.2.0"),
        out: (s) => lines.push(s),
      });
      expect(r.exitCode).toBe(0);
      const doc = JSON.parse(lines.join("")) as {
        copies: { copies: Array<{ matchesBundled: boolean | null; note: string | null }> };
      };
      expect(doc.copies.copies[0].matchesBundled).toBeNull();
      return doc.copies.copies[0].note;
    };
    const tail = " -- Yaw Terminal aligns only the global install";
    expect(await noteFor("/opt/somewhere/index.js")).toBe(`its install method could not be determined${tail}`);
    expect(await noteFor("/home/u/proj/node_modules/@yawlabs/mcp/dist/index.js")).toBe(
      `it is installed in a project's node_modules${tail}`,
    );
    expect(await noteFor("/home/u/yaw-mcp/dist/index.js")).toBe(`it runs from a source checkout${tail}`);
  });

  it("does not call a client copy with a non-release version a match", async () => {
    clientEntryAt("next");
    const text: string[] = [];
    const r = await doctor({ currentVersion: "1.2.0", bundledPin: valid("1.2.0"), out: (s) => text.push(s) });
    expect(r.exitCode).toBe(0);
    expect(text.join("")).toContain("Claude Code (user): next -- not compared: its version is not a release version");
    expect(r.snapshot.config.warnings.some((w) => w.startsWith("COPIES:"))).toBe(false);

    const lines: string[] = [];
    await doctor({ json: true, currentVersion: "1.2.0", bundledPin: valid("1.2.0"), out: (s) => lines.push(s) });
    const doc = JSON.parse(lines.join("")) as {
      copies: { mismatches: number; copies: Array<{ role: string; matchesBundled: boolean | null; note: string }> };
    };
    expect(doc.copies.mismatches).toBe(0);
    expect(doc.copies.copies.find((c) => c.role === "client")).toMatchObject({
      version: "next",
      matchesBundled: null,
      note: "its version is not a release version",
    });
  });

  it("does not read a version with trailing junk as equal to the bundled one", async () => {
    clientEntryAt("1.2.0.9");
    const text: string[] = [];
    const r = await doctor({ currentVersion: "1.2.0", bundledPin: valid("1.2.0"), out: (s) => text.push(s) });
    expect(r.exitCode).toBe(0);
    expect(text.join("")).toContain("Claude Code (user): 1.2.0.9 -- not compared: its version is not a release");
  });

  it("does not call a running copy with a non-release version a match", async () => {
    const text: string[] = [];
    const r = await doctor({ currentVersion: "next", bundledPin: valid("1.2.0"), out: (s) => text.push(s) });
    expect(r.exitCode).toBe(0);
    expect(text.join("")).toContain("running (global-npm): next -- not compared: its version is not a release version");
  });

  it("compares nothing against a bundled version that is not a release version", async () => {
    clientEntryAt("1.1.18");
    const text: string[] = [];
    const r = await doctor({ currentVersion: "1.2.0", bundledPin: valid("next"), out: (s) => text.push(s) });
    const out = text.join("");
    expect(r.exitCode).toBe(0);
    expect(out).not.toContain("matches bundled");
    expect(out).not.toContain("MISMATCH");
    expect(out).toContain("running (global-npm): 1.2.0 -- not compared: the bundled version is not a release version");
    expect(out).toContain("Claude Code (user): 1.1.18 -- not compared: the bundled version is not a release version");
  });

  it("still compares a git-tag-shaped version with a leading v", async () => {
    clientEntryAt("v1.2.0");
    const text: string[] = [];
    const r = await doctor({ currentVersion: "1.2.0", bundledPin: valid("1.2.0"), out: (s) => text.push(s) });
    expect(r.exitCode).toBe(0);
    expect(text.join("")).toContain("Claude Code (user): v1.2.0 -- matches bundled");
  });
});
