import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireUpgradeLock,
  attemptedRecentlyAt,
  defaultConfirmGlobalPrefix,
  detectRunningInstallPrefix,
  maybeAutoUpgrade,
  prefixRefusedRemedies,
  quoteArgForDisplay,
  quoteShellArgIfNeeded,
  readCheckMemo,
  recordAttemptAt,
  runsUnderNpmConfigPrefix,
  writeCheckMemo,
} from "../auto-upgrade.js";
import { BINARY_RETIRED_HINT, NPX_LATEST_CAVEAT } from "../upgrade-cmd.js";

// ═══════════════════════════════════════════════════════════════════════
// maybeAutoUpgrade — fire-and-forget startup self-upgrade check.
//
// The registry fetch and the npm spawn are both injected, so these tests
// are pure: they assert WHEN a background `npm install -g` is spawned and
// when it is correctly skipped (dev build, offline, already-current, or
// an install method we won't touch).
// ═══════════════════════════════════════════════════════════════════════

// argv[1] paths that detectInstallMethod (upgrade-cmd.ts) classifies.
// Built with join(), NOT a POSIX literal. detectRunningInstallPrefix matches
// on `${sep}node_modules${sep}`, and the file-level realpathSync mock hands
// this string straight back -- so a literal "/usr/.../node_modules/..." finds
// a prefix on POSIX and finds NOTHING on win32. That skew made the spawn args
// platform-dependent (bare 3-element form here, 5-element --prefix form on
// Linux) and silently green only on Windows. join() makes both platforms
// resolve the prefix, so the expected argv is the same everywhere.
const GLOBAL_NPM_PREFIX = join(sep, "usr", "local");
const GLOBAL_NPM_PATH = join(GLOBAL_NPM_PREFIX, "lib", "node_modules", "@yawlabs", "mcp", "dist", "index.js");
/** What maybeAutoUpgrade spawns for a global-npm install whose prefix resolves. */
const GLOBAL_NPM_ARGS = ["install", "-g", "--prefix", GLOBAL_NPM_PREFIX, "@yawlabs/mcp@latest"];
/** maybeAutoUpgrade now hands the spawn a third argument -- the callback that
 *  releases the prefix lockfile once the install settles. Every spawn
 *  assertion has to account for it; the identity of the function is an
 *  implementation detail, its PRESENCE is the contract. */
const RELEASE_LOCK = expect.any(Function);
const NPX_PATH = "/home/u/.npm/_npx/abc123/node_modules/@yawlabs/mcp/dist/index.js";
const LOCAL_NODE_MODULES_PATH = "/home/u/myproject/node_modules/@yawlabs/mcp/dist/index.js";
const UNKNOWN_PATH = "/tmp/some/random/launch/path.js";

// maybeAutoUpgrade reads its opt-out from process.env, and nothing in the
// vitest config or the global setup scrubs it. A developer shell exporting
// YAW_MCP_AUTO_UPGRADE=0 -- the documented opt-out -- would turn every
// "spawns" test in this file red and let every "does NOT spawn" test pass
// without reaching its branch. File-level, so it covers every describe; the
// opt-out tests set their own value on top and restore to the cleared state.
let ambientAutoUpgrade: string | undefined;
beforeEach(() => {
  ambientAutoUpgrade = process.env.YAW_MCP_AUTO_UPGRADE;
  delete process.env.YAW_MCP_AUTO_UPGRADE;
});
afterEach(() => {
  if (ambientAutoUpgrade === undefined) delete process.env.YAW_MCP_AUTO_UPGRADE;
  else process.env.YAW_MCP_AUTO_UPGRADE = ambientAutoUpgrade;
});

describe("maybeAutoUpgrade", () => {
  it("does nothing when YAW_MCP_AUTO_UPGRADE=0 (opt-out short-circuits before fetch/spawn)", async () => {
    const prev = process.env.YAW_MCP_AUTO_UPGRADE;
    process.env.YAW_MCP_AUTO_UPGRADE = "0";
    try {
      const fetchLatestImpl = vi.fn();
      const spawnImpl = vi.fn();
      await maybeAutoUpgrade({
        currentVersion: "0.47.0",
        argvPath: GLOBAL_NPM_PATH,
        fetchLatestImpl,
        spawnImpl,
      });
      expect(fetchLatestImpl).not.toHaveBeenCalled();
      expect(spawnImpl).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.YAW_MCP_AUTO_UPGRADE;
      else process.env.YAW_MCP_AUTO_UPGRADE = prev;
    }
  });

  it("YAW_MCP_AUTO_UPGRADE=false also opts out (matches the =0 escape hatch)", async () => {
    const prev = process.env.YAW_MCP_AUTO_UPGRADE;
    process.env.YAW_MCP_AUTO_UPGRADE = "false";
    try {
      const spawnImpl = vi.fn();
      await maybeAutoUpgrade({
        currentVersion: "0.47.0",
        argvPath: GLOBAL_NPM_PATH,
        fetchLatestImpl: async () => "0.47.8",
        spawnImpl,
      });
      expect(spawnImpl).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.YAW_MCP_AUTO_UPGRADE;
      else process.env.YAW_MCP_AUTO_UPGRADE = prev;
    }
  });

  it("YAW_MCP_AUTO_UPGRADE=FALSE (uppercase) opts out -- contract is case-insensitive", async () => {
    const prev = process.env.YAW_MCP_AUTO_UPGRADE;
    process.env.YAW_MCP_AUTO_UPGRADE = "FALSE";
    try {
      const fetchLatestImpl = vi.fn();
      const spawnImpl = vi.fn();
      await maybeAutoUpgrade({
        currentVersion: "0.47.0",
        argvPath: GLOBAL_NPM_PATH,
        fetchLatestImpl,
        spawnImpl,
      });
      expect(fetchLatestImpl).not.toHaveBeenCalled();
      expect(spawnImpl).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.YAW_MCP_AUTO_UPGRADE;
      else process.env.YAW_MCP_AUTO_UPGRADE = prev;
    }
  });

  it("YAW_MCP_AUTO_UPGRADE='0 ' (cmd.exe's trailing space) opts out -- the parse is the shared, trimmed one", async () => {
    // `set YAW_MCP_AUTO_UPGRADE=0 && yaw-mcp serve` in cmd.exe keeps the
    // space before `&&`. This reader used to compare untrimmed, so the
    // documented opt-out silently ran the upgrade on Windows.
    const prev = process.env.YAW_MCP_AUTO_UPGRADE;
    process.env.YAW_MCP_AUTO_UPGRADE = "0 ";
    try {
      const fetchLatestImpl = vi.fn();
      const spawnImpl = vi.fn();
      await maybeAutoUpgrade({
        currentVersion: "0.47.0",
        argvPath: GLOBAL_NPM_PATH,
        fetchLatestImpl,
        spawnImpl,
      });
      expect(fetchLatestImpl).not.toHaveBeenCalled();
      expect(spawnImpl).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.YAW_MCP_AUTO_UPGRADE;
      else process.env.YAW_MCP_AUTO_UPGRADE = prev;
    }
  });

  it("YAW_MCP_AUTO_UPGRADE=1 / =true does NOT opt out -- only `0`/`false` disable", async () => {
    // Defends the opt-OUT contract against a user who reads the env var
    // as opt-in and sets `1`/`true` expecting it to enable -- the
    // feature is already on by default, and these values must NOT
    // accidentally suppress it.
    for (const value of ["1", "true", "yes", "on"]) {
      const prev = process.env.YAW_MCP_AUTO_UPGRADE;
      process.env.YAW_MCP_AUTO_UPGRADE = value;
      try {
        const spawnImpl = vi.fn();
        await maybeAutoUpgrade({
          currentVersion: "0.47.0",
          argvPath: GLOBAL_NPM_PATH,
          fetchLatestImpl: async () => "0.47.8",
          spawnImpl,
        });
        expect(spawnImpl, `value=${value} should NOT opt out`).toHaveBeenCalledWith(
          "npm",
          GLOBAL_NPM_ARGS,
          RELEASE_LOCK,
        );
      } finally {
        if (prev === undefined) delete process.env.YAW_MCP_AUTO_UPGRADE;
        else process.env.YAW_MCP_AUTO_UPGRADE = prev;
      }
    }
  });

  it("does nothing for an unbuilt dev checkout (never fetches or spawns)", async () => {
    const fetchLatestImpl = vi.fn();
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({ currentVersion: "dev", argvPath: GLOBAL_NPM_PATH, fetchLatestImpl, spawnImpl });
    expect(fetchLatestImpl).not.toHaveBeenCalled();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("does nothing when the registry is unreachable (fetch returns null)", async () => {
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => null,
      spawnImpl,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("does nothing when already on the latest version", async () => {
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.8",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("background-upgrades a stale global-npm install with exactly `npm install -g @yawlabs/mcp@latest` -- never arbitrary commands", async () => {
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(spawnImpl).toHaveBeenCalledWith("npm", GLOBAL_NPM_ARGS, RELEASE_LOCK);
  });

  it("background-upgrades stale pnpm/bun globals with their owning tool", async () => {
    const pnpmSpawn = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: "/home/u/.local/share/pnpm/global/5/node_modules/@yawlabs/mcp/dist/index.js",
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: pnpmSpawn,
    });
    expect(pnpmSpawn).toHaveBeenCalledWith("pnpm", ["add", "-g", "@yawlabs/mcp@latest"], RELEASE_LOCK);

    const bunSpawn = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: "/home/u/.bun/install/global/node_modules/@yawlabs/mcp/dist/index.js",
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: bunSpawn,
    });
    expect(bunSpawn).toHaveBeenCalledWith("bun", ["add", "-g", "@yawlabs/mcp@latest"], RELEASE_LOCK);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// detectRunningInstallPrefix
//
// The function calls realpathSync(argvPath) then takes the LAST
// `<sep>node_modules<sep>` segment of its dirname (a bare node_modules
// segment -- no `.bin` directory is involved). We mock
// realpathSync so the tests control exactly what "resolved" path is
// seen, and build all fixture paths with path.join / sep so the
// assertions hold on both Windows (\) and POSIX (/) runners.
// ═══════════════════════════════════════════════════════════════════════

// Only realpathSync is stubbed. renameSync, openSync, writeSync and closeSync
// are WRAPPED (real behaviour by default; a per-test mockImplementationOnce
// lets the steal suite interleave a second stealer between acquireUpgradeLock's
// stat and its rename, and lets a test fail one create or one pid write;
// closeSync is wrapped only to be observed -- the memo reader must close the
// descriptor it opened on every exit) -- the rest of node:fs stays real, which
// is what lets the lockfile suite below run against a genuine temp directory.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    realpathSync: vi.fn((p: string) => p),
    renameSync: vi.fn(actual.renameSync),
    openSync: vi.fn(actual.openSync),
    writeSync: vi.fn(actual.writeSync),
    closeSync: vi.fn(actual.closeSync),
  };
});

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";

const mockRealpathSync = vi.mocked(realpathSync);
const mockRenameSync = vi.mocked(renameSync);
const mockOpenSync = vi.mocked(openSync);
const mockWriteSync = vi.mocked(writeSync);
const mockCloseSync = vi.mocked(closeSync);

describe("detectRunningInstallPrefix", () => {
  it("returns the install prefix when argv[1] is inside a node_modules tree", () => {
    // e.g. /usr/local/lib/node_modules/@yawlabs/mcp/dist/index.js
    // -> walks up past @yawlabs/mcp/dist, finds node_modules segment
    // -> candidate = /usr/local/lib  (then strips /lib -> /usr/local)
    const argv1 = join(sep, "usr", "local", "lib", "node_modules", "@yawlabs", "mcp", "dist", "index.js");
    mockRealpathSync.mockReturnValueOnce(argv1);
    const result = detectRunningInstallPrefix(argv1);
    // The /lib suffix must be stripped on a Linux-style global path.
    expect(result).toBe(join(sep, "usr", "local"));
  });

  it("returns null when no node_modules segment exists in argv[1]", () => {
    const argv1 = join(sep, "home", "user", "bin", "yaw-mcp");
    mockRealpathSync.mockReturnValueOnce(argv1);
    expect(detectRunningInstallPrefix(argv1)).toBeNull();
  });

  it("does NOT strip lib when the path has node_modules but no trailing /lib parent", () => {
    // /home/user/.nvm/versions/node/v20.0.0/node_modules/@yawlabs/mcp/dist/index.js
    // candidate = /home/user/.nvm/versions/node/v20.0.0  -- no /lib suffix, kept as-is
    const argv1 = join(
      sep,
      "home",
      "user",
      ".nvm",
      "versions",
      "node",
      "v20.0.0",
      "node_modules",
      "@yawlabs",
      "mcp",
      "dist",
      "index.js",
    );
    mockRealpathSync.mockReturnValueOnce(argv1);
    expect(detectRunningInstallPrefix(argv1)).toBe(join(sep, "home", "user", ".nvm", "versions", "node", "v20.0.0"));
  });

  it("returns null when argv[1] is undefined", () => {
    expect(detectRunningInstallPrefix(undefined)).toBeNull();
  });

  it("resolves the prefix of an install nested far deeper than the old 24-segment cap", () => {
    // The counterpart the old cap test could never express: a REAL deep
    // install still resolves, because the match is on the segment, not depth.
    const deep = Array.from({ length: 30 }, (_, i) => `d${i}`);
    const prefix = join(sep, ...deep);
    const argv1 = join(prefix, "node_modules", "@yawlabs", "mcp", "dist", "index.js");
    mockRealpathSync.mockReturnValueOnce(argv1);
    expect(detectRunningInstallPrefix(argv1)).toBe(prefix);
  });

  it("returns null when realpathSync throws (e.g. path does not exist)", () => {
    mockRealpathSync.mockImplementationOnce(() => {
      throw new Error("ENOENT");
    });
    expect(detectRunningInstallPrefix("/nonexistent/path/index.js")).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// runAutoUpgrade (via maybeAutoUpgrade) -- --prefix injection
//
// When detectRunningInstallPrefix returns a prefix that differs from
// what `npm prefix -g` would return, the spawn args must include
// --prefix <dir> so the upgrade lands in the same tree the client
// originally spawned us from.
// ═══════════════════════════════════════════════════════════════════════

describe("runAutoUpgrade: --prefix injection into spawn args", () => {
  // Restoring the file-level identity realpath mock belongs in afterEach, not
  // at the end of a test body: a failing assertion skips the rest of the body,
  // so an in-body restore leaks a blanket realpath stub into every suite below
  // and turns one red test into a cascade of unrelated ones.
  afterEach(() => {
    mockRealpathSync.mockReset();
    mockRealpathSync.mockImplementation((p: Parameters<typeof mockRealpathSync>[0]) => String(p));
  });

  it("adds --prefix to npm spawn args when detected prefix differs from the default", async () => {
    // Use a path whose dirname walk hits node_modules so
    // detectRunningInstallPrefix returns a non-null prefix. The mock
    // realpathSync set above returns the path verbatim.
    const customPrefix = join(sep, "opt", "node");
    const argv1 = join(customPrefix, "lib", "node_modules", "@yawlabs", "mcp", "dist", "index.js");
    mockRealpathSync.mockReturnValue(argv1);

    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: argv1,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [cmd, args] = spawnImpl.mock.calls[0] as [string, string[]];
    expect(cmd).toBe("npm");
    expect(args).toContain("--prefix");
    expect(args).toContain(customPrefix);
    expect(args).toContain("@yawlabs/mcp@latest");
    // Ensure the exact whitelisted shape: install -g --prefix <dir> @yawlabs/mcp@latest
    expect(args).toEqual(["install", "-g", "--prefix", customPrefix, "@yawlabs/mcp@latest"]);
  });

  it("classifies a bin shim by its REALPATH, so a global install behind a shim still upgrades", async () => {
    // `/usr/local/bin/yaw-mcp` is npm's own bin symlink -- the canonical POSIX
    // global invocation. The literal path matches no install marker; only the
    // resolved path says global-npm. Classified from the unresolved argv[1] it
    // reads as "unknown", and the most ordinary global install there is never
    // background-upgrades. The prefix walk resolves the same shim, so the
    // upgrade lands in the tree the shim points into.
    const shim = join(sep, "usr", "local", "bin", "yaw-mcp");
    mockRealpathSync.mockImplementation((p) => (p === shim ? GLOBAL_NPM_PATH : String(p)));

    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: shim,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(spawnImpl).toHaveBeenCalledWith("npm", GLOBAL_NPM_ARGS, RELEASE_LOCK);
  });

  it("re-classifies a project-local node_modules that is a symlink into a global prefix (npm link)", async () => {
    // `local-node-modules` is a LITERAL answer, so the CLI's classifier never
    // second-guesses it (resolving a pnpm global first lands in the store and
    // reads as local). The background upgrader passes detectInstallMethod a
    // resolveWhen that includes local-node-modules: the bytes running under an
    // `npm link`ed or staged shim belong to the global install, and that
    // install is what a restart keeps spawning. It used to keep a private copy
    // of this realpath pass for the one difference; now it is the
    // classifier's own option, so the resolution rule cannot drift in two
    // places.
    mockRealpathSync.mockImplementation((p) => (p === LOCAL_NODE_MODULES_PATH ? GLOBAL_NPM_PATH : String(p)));

    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: LOCAL_NODE_MODULES_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });

    expect(spawnImpl).toHaveBeenCalledWith("npm", GLOBAL_NPM_ARGS, RELEASE_LOCK);
  });

  it("does not spawn a prefix-less `npm install -g` when a global-npm path resolves outside node_modules (npm link)", async () => {
    // An `npm link`ed checkout reached through the global shim: argv[1] is the
    // global node_modules path -- a literal global-npm answer, never
    // re-classified -- and it resolves into the checkout, where no
    // node_modules segment exists and so no prefix can be read. The spawn that
    // used to follow was a bare `npm install -g`, which replaces the link with
    // the registry package whenever the checkout's build is behind latest.
    const checkout = join(sep, "home", "u", "src", "mcp", "dist", "index.js");
    mockRealpathSync.mockImplementation((p) => (p === GLOBAL_NPM_PATH ? checkout : String(p)));

    const spawnImpl = vi.fn();
    const acquireLockImpl = vi.fn(() => () => {});
    mockLog.mockClear();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
      acquireLockImpl,
    });

    expect(spawnImpl).not.toHaveBeenCalled();
    expect(acquireLockImpl).not.toHaveBeenCalled();
    const said = mockLog.mock.calls.filter((c) => c[0] === "info" && String(c[1]).includes("linked checkout"));
    expect(said).toHaveLength(1);
  });
});

describe("name-only global-npm markers need a bin shim before the background install", () => {
  // `<dir>/npm/node_modules` and `<dir>/bin/node_modules` classify as
  // global-npm on the directory NAME. A project directory called `bin` or
  // `npm` matches too, and the prefix derived from it is that project -- so
  // the unprompted `npm install -g --prefix <dir>` asks for a second signal.
  const PROJECT_BIN = join(sep, "home", "u", "proj", "bin");
  const PROJECT_NPM = join(sep, "home", "u", "proj", "npm");
  const entryUnder = (prefix: string): string => join(prefix, "node_modules", "@yawlabs", "mcp", "dist", "index.js");
  const WIN_DEFAULT = "C:\\Users\\j\\AppData\\Roaming\\npm";
  const WIN_DEFAULT_ENTRY = `${WIN_DEFAULT}\\node_modules\\@yawlabs\\mcp\\dist\\index.js`;

  it.each([
    ["bin", PROJECT_BIN],
    ["npm", PROJECT_NPM],
  ])("does not spawn into a directory named %s that has no shim beside it", async (_name, prefix) => {
    // Nothing is injected for the check: the fixture path is on no filesystem,
    // so the real existsSync answers "no shim".
    const spawnImpl = vi.fn();
    const recordAttemptImpl = vi.fn();
    mockLog.mockClear();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: entryUnder(prefix),
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
      recordAttemptImpl,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
    // Stopped before the lock and the attempt memo, not after them.
    expect(recordAttemptImpl).not.toHaveBeenCalled();
    // The log is the only thing the user gets, and `yaw-mcp upgrade` falls
    // back to a plain `npm install -g` that does not update this copy -- so the
    // line must say the copy was not updated and carry both manual remedies
    // itself, never send the user to `yaw-mcp upgrade` for them.
    const refused = mockLog.mock.calls.filter((c) => c[0] === "info" && String(c[1]).includes("out of date"));
    expect(refused).toHaveLength(1);
    const line = String(refused[0][1]);
    expect(line).toContain(`The copy at ${prefix} was not updated.`);
    expect(line).toContain(
      `If that directory really is a global npm prefix, run \`npm install -g --prefix ${quoteArgForDisplay(prefix) ?? prefix} @yawlabs/mcp@latest\` instead; `,
    );
    expect(line).toContain(
      `if it is a project, run \`npm install @yawlabs/mcp@latest\` in its project root (${prefix}).`,
    );
    expect(line).not.toContain("yaw-mcp upgrade");
  });

  it("prefixRefusedRemedies quotes the --prefix argument for display but names the raw directory", () => {
    const dir = "/home/u/My Tools/bin";
    expect(prefixRefusedRemedies(dir, "linux")).toBe(
      "If that directory really is a global npm prefix, run `npm install -g --prefix '/home/u/My Tools/bin' @yawlabs/mcp@latest` instead; " +
        "if it is a project, run `npm install @yawlabs/mcp@latest` in its project root (/home/u/My Tools/bin).",
    );
  });

  it("spawns with --prefix once the shim confirms the prefix", async () => {
    const spawnImpl = vi.fn();
    const confirmGlobalPrefixImpl = vi.fn(() => true);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: entryUnder(PROJECT_BIN),
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
      confirmGlobalPrefixImpl,
    });
    expect(confirmGlobalPrefixImpl).toHaveBeenCalledWith(entryUnder(PROJECT_BIN), PROJECT_BIN);
    expect(spawnImpl).toHaveBeenCalledWith(
      "npm",
      ["install", "-g", "--prefix", PROJECT_BIN, "@yawlabs/mcp@latest"],
      RELEASE_LOCK,
    );
  });

  it("defaultConfirmGlobalPrefix: a name-only marker is confirmed by either shim in the prefix root", () => {
    const entry = entryUnder(PROJECT_BIN);
    expect(defaultConfirmGlobalPrefix(entry, PROJECT_BIN, () => false)).toBe(false);
    expect(defaultConfirmGlobalPrefix(entry, PROJECT_BIN, (p) => p === join(PROJECT_BIN, "yaw-mcp.cmd"))).toBe(true);
    expect(defaultConfirmGlobalPrefix(entry, PROJECT_BIN, (p) => p === join(PROJECT_BIN, "yaw-mcp"))).toBe(true);
    // A shim somewhere else (a project's node_modules/.bin) is not the signal.
    expect(
      defaultConfirmGlobalPrefix(entry, PROJECT_BIN, (p) => p === join(PROJECT_BIN, "node_modules", ".bin", "yaw-mcp")),
    ).toBe(false);
  });

  it("defaultConfirmGlobalPrefix: anchored prefixes are never asked for a shim", () => {
    const never = vi.fn(() => false);
    expect(defaultConfirmGlobalPrefix(GLOBAL_NPM_PATH, GLOBAL_NPM_PREFIX, never)).toBe(true);
    expect(defaultConfirmGlobalPrefix(WIN_DEFAULT_ENTRY, WIN_DEFAULT, never)).toBe(true);
    expect(defaultConfirmGlobalPrefix(undefined, GLOBAL_NPM_PREFIX, never)).toBe(true);
    expect(never).not.toHaveBeenCalled();
  });

  it("judges the RESOLVED entrypoint, the path the prefix was derived from", () => {
    // A shim under an anchored directory that resolves INTO a project `bin`
    // tree installs into the project, so the resolved path is what counts.
    const shim = join(sep, "usr", "local", "bin", "yaw-mcp");
    mockRealpathSync.mockImplementation((p) => (p === shim ? entryUnder(PROJECT_BIN) : String(p)));
    try {
      expect(defaultConfirmGlobalPrefix(shim, PROJECT_BIN, () => false)).toBe(false);
    } finally {
      mockRealpathSync.mockReset();
      mockRealpathSync.mockImplementation((p: Parameters<typeof mockRealpathSync>[0]) => String(p));
    }
  });
});

describe("quoteArgForDisplay -- paste-safe quoting for PRINTED command lines", () => {
  // Both platforms are pinned explicitly: the helper's job is that a printed
  // suggestion pastes as ONE token in the user's shell, which the spawn-side
  // quoteShellArgIfNeeded deliberately does NOT guarantee on POSIX (there the
  // spawn argv must stay raw -- no shell is involved).
  it("POSIX: passes shell-inert values through raw", () => {
    expect(quoteArgForDisplay("/usr/local", "linux")).toBe("/usr/local");
    expect(quoteArgForDisplay("/opt/node-22.1_x64/lib", "darwin")).toBe("/opt/node-22.1_x64/lib");
  });

  it("POSIX: single-quotes whitespace so the paste can't split into two tokens", () => {
    expect(quoteArgForDisplay("/Users/j/My Tools", "darwin")).toBe("'/Users/j/My Tools'");
    expect(quoteArgForDisplay("/home/j/a\tb", "linux")).toBe("'/home/j/a\tb'");
  });

  it("POSIX: single-quotes shell metacharacters, escaping embedded single quotes", () => {
    expect(quoteArgForDisplay("/home/j/$HOME-ish", "linux")).toBe("'/home/j/$HOME-ish'");
    // The standard '\'' dance: close, escaped literal quote, reopen.
    expect(quoteArgForDisplay("/Users/j/it's here", "darwin")).toBe("'/Users/j/it'\\''s here'");
  });

  it("win32: is byte-identical to quoteShellArgIfNeeded (the printed line must match the shell:true argv join)", () => {
    for (const arg of ["C:\\npm", "C:\\Users\\Jeff Smith\\AppData\\Roaming\\npm", 'C:\\bad"quote', "C:\\pct%path"]) {
      expect(quoteArgForDisplay(arg, "win32")).toBe(quoteShellArgIfNeeded(arg, "win32"));
    }
    expect(quoteArgForDisplay("C:\\Users\\Jeff Smith\\npm", "win32")).toBe('"C:\\Users\\Jeff Smith\\npm"');
    expect(quoteArgForDisplay('C:\\bad"quote', "win32")).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// defaultSpawn + compareWithNpmPrefix + fetchLatestVersion
//
// Everything above injects `spawnImpl` / `fetchLatestImpl`, so the arms
// that only run when a real caller does NOT inject a hook were never
// executed: the actual `spawn()` of `npm install -g` (its options, its
// close/error handling) and the actual registry fetch. Those are the two
// pieces that touch the user's machine at every server start, so they are
// exercised here against a mocked `node:child_process` / `fetch`.
//
// The `npm prefix -g` comparison probe does NOT appear in cp.calls: it now
// routes through upgrade-cmd's shared npmGlobalPrefix, which short-circuits
// to null under `process.env.VITEST` so no unit test ever spawns a real npm.
// Tests that need the probe to answer inject `npmPrefixImpl` instead (see the
// compareWithNpmPrefix block below).
// ═══════════════════════════════════════════════════════════════════════

import type { EventEmitter } from "node:events";

/** Recorder for the mocked spawn. `vi.hoisted` so the object exists before
 *  the hoisted `vi.mock` factory below closes over it. */
const cp = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }>,
  children: [] as Array<EventEmitter & { stdout: EventEmitter }>,
  /** Set to make the mocked spawn throw SYNCHRONOUSLY (EACCES on the tool
   *  binary, a bad cwd) instead of returning a child. Node really does throw
   *  from spawn for those, and that path never reaches a close/error handler --
   *  so it is the only way to exercise maybeAutoUpgrade's catch. */
  throwOnSpawn: null as Error | null,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: EE } = await import("node:events");
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts: Record<string, unknown>) => {
      cp.calls.push({ cmd, args: [...args], opts: { ...opts } });
      if (cp.throwOnSpawn) throw cp.throwOnSpawn;
      const child = new EE() as EventEmitter & { stdout: EventEmitter };
      child.stdout = new EE();
      cp.children.push(child);
      return child;
    },
  };
});

// The module logs its outcome rather than returning it, so the log is the
// only observable for the close/error arms of defaultSpawn.
vi.mock("../logger.js", () => ({ log: vi.fn() }));

import { log } from "../logger.js";

const mockLog = vi.mocked(log);

/** A realpath that yields a prefix on every platform: built with join/sep
 *  because detectRunningInstallPrefix keys off `path.sep`. Every global-npm
 *  spawn in the suites below resolves through it -- a global-npm copy whose
 *  realpath has NO node_modules segment (a linked checkout) is no longer
 *  upgraded in the background at all, so it cannot stand in for "a global
 *  install" the way it used to. The `npm prefix -g` comparison a detected
 *  prefix arms never reaches child_process here: npmGlobalPrefix answers
 *  null under a test harness. */
const DETECTED_PREFIX = join(sep, "opt", "node");
/** The argv a global-npm upgrade is spawned with under that prefix. */
const PREFIXED_NPM_ARGS = ["install", "-g", "--prefix", DETECTED_PREFIX, "@yawlabs/mcp@latest"];
const PREFIXED_REALPATH = join(DETECTED_PREFIX, "lib", "node_modules", "@yawlabs", "mcp", "dist", "index.js");

const PNPM_PATH = "/home/u/.local/share/pnpm/global/5/node_modules/@yawlabs/mcp/dist/index.js";
const BUN_PATH = "/home/u/.bun/install/global/node_modules/@yawlabs/mcp/dist/index.js";

/** All `warn`-level log calls, in order. */
function warnCalls(): Array<[string, string, Record<string, unknown> | undefined]> {
  return mockLog.mock.calls.filter((c) => c[0] === "warn") as Array<
    [string, string, Record<string, unknown> | undefined]
  >;
}

function resetSpawnRecorder(): void {
  cp.calls.length = 0;
  cp.children.length = 0;
  cp.throwOnSpawn = null;
  mockLog.mockClear();
  mockRealpathSync.mockReset();
  mockRealpathSync.mockImplementation((p: Parameters<typeof mockRealpathSync>[0]) => String(p));
}

describe("defaultSpawn -- the real background upgrade child", () => {
  beforeEach(resetSpawnRecorder);
  afterEach(resetSpawnRecorder);

  it("spawns the whitelisted npm command with stdio ignored, NOT detached, shell only on win32", async () => {
    // stdio:"ignore" keeps the child off the MCP stdio transport (a single
    // stray byte on stdout corrupts the JSON-RPC stream); detached:false
    // keeps the child in yaw-mcp's process group, so a client that tears down
    // the whole tree takes it along. That is all it buys: on POSIX a plain
    // parent exit does NOT kill it (the source's KNOWN GAPS say so), so the
    // option is pinned for the group membership, not for "dies with us".
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
    });

    expect(cp.calls).toHaveLength(1);
    expect(cp.calls[0].cmd).toBe("npm");
    expect(cp.calls[0].args).toEqual(PREFIXED_NPM_ARGS);
    expect(cp.calls[0].opts).toMatchObject({
      stdio: "ignore",
      detached: false,
      shell: process.platform === "win32",
    });
  });

  it("logs completion (not a warning) when the child exits 0", async () => {
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
    });
    cp.children[0].emit("close", 0);

    expect(mockLog).toHaveBeenCalledWith("info", expect.stringContaining("self-upgrade complete"));
    expect(warnCalls()).toHaveLength(0);
  });

  it("warns with the npm corrective command, the EACCES hint and the opt-out when the child exits non-zero", async () => {
    // stdio is "ignore", so the tool's own error text is unrecoverable --
    // the warning IS the entire diagnostic the user gets. It has to carry
    // the command to run by hand and the way to silence the check.
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
    });
    cp.children[0].emit("close", 243);

    const warns = warnCalls();
    expect(warns).toHaveLength(1);
    expect(warns[0][1]).toContain("npm install -g @yawlabs/mcp@latest");
    expect(warns[0][1]).toContain("EACCES");
    expect(warns[0][1]).toContain("YAW_MCP_AUTO_UPGRADE=0");
    // The exit code has to survive into the structured field -- it is the
    // only machine-readable part of an otherwise opaque failure.
    expect(warns[0][2]).toEqual({ code: 243 });
  });

  it("warns once on a spawn error, and the close that follows it stays SILENT", async () => {
    // ENOENT fires BOTH "error" and "close". The error handler owns the
    // message (it is the only one that knows what actually happened), so a
    // regression that drops the errorFired guard shows up here as a second,
    // misleading "exited non-zero" warning for the same failure.
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
    });
    const child = cp.children[0];
    child.emit("error", new Error("spawn npm ENOENT"));
    child.emit("close", 1);

    const warns = warnCalls();
    expect(warns).toHaveLength(1);
    expect(warns[0][1]).toContain("spawn failed");
    expect(warns[0][2]).toEqual({ error: "spawn npm ENOENT" });
  });

  it("names pnpm (not npm) in the corrective command, and drops the sudo/EACCES hint", async () => {
    // The EACCES hint is npm-specific -- pnpm manages its own global store,
    // so telling a pnpm user to fix permissions on an npm prefix is wrong.
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: PNPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
    });

    // Exactly one spawn: the `npm prefix -g` comparison probe is global-npm
    // only, so a pnpm upgrade must not shell out to npm at all. The exact argv
    // also pins that no --prefix rides along: detectRunningInstallPrefix WOULD
    // return one for this realpath, but the guard is on `method ===
    // "global-npm"`, and `pnpm add -g --prefix ...` is not a real pnpm flag.
    expect(cp.calls).toHaveLength(1);
    expect(cp.calls[0].cmd).toBe("pnpm");
    expect(cp.calls[0].args).toEqual(["add", "-g", "@yawlabs/mcp@latest"]);

    cp.children[0].emit("close", 1);
    const warns = warnCalls();
    expect(warns).toHaveLength(1);
    expect(warns[0][1]).toContain("pnpm add -g @yawlabs/mcp@latest");
    expect(warns[0][1]).not.toContain("EACCES");
  });

  it("names bun in the corrective command, and drops the sudo/EACCES hint", async () => {
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: BUN_PATH,
      fetchLatestImpl: async () => "0.47.8",
    });

    // Same exact-argv pin as pnpm: no --prefix for bun either.
    expect(cp.calls).toHaveLength(1);
    expect(cp.calls[0].cmd).toBe("bun");
    expect(cp.calls[0].args).toEqual(["add", "-g", "@yawlabs/mcp@latest"]);

    cp.children[0].emit("close", 1);
    const warns = warnCalls();
    expect(warns).toHaveLength(1);
    expect(warns[0][1]).toContain("bun add -g @yawlabs/mcp@latest");
    expect(warns[0][1]).not.toContain("EACCES");
  });

  it("quotes a --prefix containing a space for the win32 shell, passes it through on POSIX", async () => {
    // Regression guard. defaultSpawn passes `shell: true` on win32 (npm is
    // npm.cmd and Node will not spawn a .cmd without a shell), and Node builds
    // the cmd.exe command line by joining argv on spaces WITHOUT quoting. An
    // unquoted prefix under a username with a space therefore reached npm as
    // TWO tokens -- `--prefix C:\Users\Jeff` plus a stray positional -- so the
    // install landed in the wrong tree and the running copy stayed stale: the
    // exact silent no-op `--prefix` exists to prevent. And
    // C:\Users\<First Last>\AppData\Roaming\npm is npm's DEFAULT Windows
    // global prefix, so this was not an edge case.
    const spaced = join(sep, "Users", "Jeff Smith", "AppData", "Roaming", "npm");
    mockRealpathSync.mockReturnValue(join(spaced, "node_modules", "@yawlabs", "mcp", "dist", "index.js"));

    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
    });

    // The comparison probe never reaches child_process under vitest, so the
    // install is the only recorded spawn.
    expect(cp.calls).toHaveLength(1);
    const install = cp.calls[cp.calls.length - 1];
    const onWin32 = process.platform === "win32";
    // Quoted only where a shell actually parses it. On POSIX the arg goes
    // through execve untouched and quoting would put literal quotes in the path.
    const expected = onWin32 ? `"${spaced}"` : spaced;
    expect(install.args).toEqual(["install", "-g", "--prefix", expected, "@yawlabs/mcp@latest"]);
    expect(install.opts.shell).toBe(onWin32);
    // The structured log field carries the RAW path, never the quoted argv
    // form: a log field is read by a human and stray quotes read as part of
    // the path. Only the spawn argv is quoted.
    expect(mockLog).toHaveBeenCalledWith(
      "info",
      expect.stringContaining("upgrading the global install"),
      expect.objectContaining({ prefix: spaced }),
    );
  });

  it("releases the upgrade lock EXACTLY once when the child fires both error and close", async () => {
    // defaultSpawn's finish() guard, which nothing else covers: every other
    // test injects spawnImpl (so the real handlers never run) and
    // defaultAcquireLock short-circuits to a no-op release under vitest. An
    // ENOENT spawn fires BOTH handlers, and a second release unlinks whatever
    // lock has been taken since -- including another process's.
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    const releaseSpy = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      acquireLockImpl: () => releaseSpy,
    });

    expect(cp.calls).toHaveLength(1);
    // Still installing: the lock is held until the child settles.
    expect(releaseSpy).not.toHaveBeenCalled();
    const child = cp.children[0];
    child.emit("error", new Error("spawn npm ENOENT"));
    child.emit("close", 1);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  });

  it("releases the lock (and warns) when the spawn throws synchronously", async () => {
    // The other untested half of the lock lifecycle. A synchronous throw never
    // reaches a close/error handler, so without the catch's release the lock
    // would sit held for the full ten-minute stale window -- suppressing the
    // next N startups' upgrade over a failure that already finished.
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    cp.throwOnSpawn = new Error("EACCES: permission denied, spawn npm");
    const releaseSpy = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      acquireLockImpl: () => releaseSpy,
    });

    expect(releaseSpy).toHaveBeenCalledTimes(1);
    const warns = warnCalls();
    expect(warns).toHaveLength(1);
    expect(warns[0][1]).toContain("could not start npm");
    expect(warns[0][2]).toEqual({ error: "EACCES: permission denied, spawn npm" });
  });

  it("spawns nothing when the prefix cannot be safely quoted on win32", async () => {
    // A `"` or `%` cannot be quoted for cmd.exe -- a quote ends the quoted run
    // and %VAR% expands even inside quotes. Emitting a mangled command line is
    // out, and dropping the flag would leave a bare `npm install -g` into
    // whatever prefix npm is configured with -- the unprompted wrong-tree
    // install the no-prefix case already refuses. So nothing is spawned, no
    // lock is taken and no attempt is recorded; the log names the manual
    // command. POSIX has no such restriction.
    const nasty = join(sep, "Users", 'we"ird%USERNAME%', "AppData", "Roaming", "npm");
    mockRealpathSync.mockReturnValue(join(nasty, "node_modules", "@yawlabs", "mcp", "dist", "index.js"));
    const acquire = vi.fn(() => () => {});
    const record = vi.fn();

    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      acquireLockImpl: acquire,
      recordAttemptImpl: record,
    });

    if (process.platform === "win32") {
      expect(cp.calls).toHaveLength(0);
      expect(acquire).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      const infos = mockLog.mock.calls.filter((c) => c[0] === "info");
      expect(infos).toHaveLength(1);
      expect(infos[0][1]).toContain("not upgrading in the background");
      expect(infos[0][1]).toContain(`install prefix ${nasty} cannot be passed safely`);
      expect(infos[0][1]).toContain("npm install -g --prefix <prefix> @yawlabs/mcp@latest");
      expect(infos[0][2]).toMatchObject({ method: "global-npm", prefix: nasty });
    } else {
      const install = cp.calls[cp.calls.length - 1];
      expect(install.args).toEqual(["install", "-g", "--prefix", nasty, "@yawlabs/mcp@latest"]);
    }
  });

  it.each([
    ["npm", GLOBAL_NPM_PATH],
    ["pnpm", PNPM_PATH],
    ["bun", BUN_PATH],
  ])("spawns %s with yaw-mcp's own secrets STRIPPED from the child env (PATH survives)", async (tool, argvPath) => {
    // README tells the user to park YAW_MCP_VAULT_PASSPHRASE in yaw-mcp's own
    // env block because "yaw-mcp strips its own secrets from every child env".
    // The upstream spawn kept that promise; this spawn inherited process.env
    // whole, and npm runs every dependency's pre/postinstall with it -- so a
    // compromised transitive dependency's install script plus
    // ~/.yaw-mcp/secrets.json was the entire vault, with stdio ignored and
    // nothing logged.
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE", "hunter2");
    vi.stubEnv("YAW_MCP_VAULT_PASSPHRASE_NEW", "hunter3");
    vi.stubEnv("YAW_MCP_TOKEN", "mcp_pat_stale");
    try {
      mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
      await maybeAutoUpgrade({ currentVersion: "0.47.0", argvPath, fetchLatestImpl: async () => "0.47.8" });

      expect(cp.calls).toHaveLength(1);
      expect(cp.calls[0].cmd).toBe(tool);
      const env = cp.calls[0].opts.env as NodeJS.ProcessEnv | undefined;
      // An absent `env` option means "inherit process.env" -- the leaking shape.
      expect(env).toBeDefined();
      expect(env).not.toHaveProperty("YAW_MCP_VAULT_PASSPHRASE");
      expect(env).not.toHaveProperty("YAW_MCP_VAULT_PASSPHRASE_NEW");
      expect(env).not.toHaveProperty("YAW_MCP_TOKEN");
      // ...and it is a strip, not a blank env: the tool still has to be found.
      // The copy keeps process.env's own spelling of the key (`Path` on
      // Windows), so look it up the way the OS does.
      const pathKey = Object.keys(env ?? {}).find((k) => k.toUpperCase() === "PATH");
      expect(pathKey).toBeDefined();
      expect(env?.[pathKey as string]).toBe(process.env.PATH);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("compareWithNpmPrefix -- the multi-prefix warning", () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetSpawnRecorder();
    // Spied only to prove the warning does NOT bypass the logger: everything
    // serve emits is one JSON line per event, and the four-line plain-text
    // blob this used to write straight to process.stderr was what a client or
    // operator parsing yaw-mcp's stderr tripped over.
    stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
    resetSpawnRecorder();
    // Put the realpath mock back to the file-level factory default (identity)
    // so a per-test mapping installed by runWithProbe cannot leak into the
    // suites below.
    mockRealpathSync.mockImplementation((p) => String(p));
  });

  const rawStderrText = (): string => (stderrSpy.mock.calls as unknown[][]).map((c) => String(c[0])).join("");

  /** The structured fields of every prefix-mismatch warn -- the only surface
   *  the warning has now that it goes through log(). */
  const prefixWarns = (): Array<Record<string, unknown> | undefined> =>
    warnCalls()
      .filter((c) => c[1].includes("running prefix differs"))
      .map((c) => c[2]);

  /** The comparison is fire-and-forget (`compareWithNpmPrefix(...).catch`),
   *  so maybeAutoUpgrade resolves before the probe's continuation logs. Drain
   *  the microtask + immediate queues before asserting. */
  const settle = (): Promise<void> => new Promise<void>((r) => setImmediate(r));

  /** Every case here needs the same three things: a resolvable prefix, an
   *  injected upgrade spawn (so no real npm install is recorded), and an
   *  injected `npm prefix -g` answer -- the shared probe short-circuits to null
   *  under vitest, so the real one can never answer here. */
  async function runWithProbe(npmPrefixImpl: () => Promise<string | null>, realpath = PREFIXED_REALPATH) {
    // Map ONLY argv[1] to its resolved install path; every other path resolves
    // to itself. compareWithNpmPrefix now realpaths BOTH sides through
    // upgrade-cmd's comparablePath, so a blanket mockReturnValue would collapse
    // the two prefixes onto one string and no comparison could ever differ.
    mockRealpathSync.mockImplementation((p) => (p === GLOBAL_NPM_PATH ? realpath : String(p)));
    const probe = vi.fn(npmPrefixImpl);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: vi.fn(),
      npmPrefixImpl: probe,
    });
    await settle();
    return probe;
  }

  it("logs ONE structured warn -- never a raw stderr write -- when `npm prefix -g` disagrees with the running prefix", async () => {
    const other = join(sep, "usr", "local");
    const probe = await runWithProbe(async () => other);

    expect(probe).toHaveBeenCalledTimes(1);
    // No `npm prefix -g` child: the probe is upgrade-cmd's shared helper, which
    // never spawns under vitest. The only spawn arm here is injected too.
    expect(cp.calls).toHaveLength(0);
    // The two paths ride as fields, not as lines of prose inside the message.
    expect(prefixWarns()).toEqual([{ running: DETECTED_PREFIX, npmPrefix: other }]);
    // The logger is mocked in this file, so anything about the prefix on the
    // REAL stderr is the unstructured blob coming back.
    expect(rawStderrText()).not.toContain("running prefix");
  });

  it("stays quiet when the two prefixes agree", async () => {
    await runWithProbe(async () => DETECTED_PREFIX);
    expect(prefixWarns()).toHaveLength(0);
  });

  it("stays quiet when the probe cannot answer (spawn failure / non-zero exit / 3s timeout)", async () => {
    // All three failure shapes collapse to null in npmGlobalPrefix, and null
    // must skip the warning rather than compare against an empty string.
    await runWithProbe(async () => null);
    expect(prefixWarns()).toHaveLength(0);
    // Blank output is the same non-answer.
    await runWithProbe(async () => "   ");
    expect(prefixWarns()).toHaveLength(0);
  });

  it("swallows a REJECTING probe instead of surfacing it as an unhandled rejection inside serve", async () => {
    // The default probe never rejects, but the hook is caller-supplied and the
    // comparison is fire-and-forget: without a rejection sink on that promise
    // a throwing probe became an unhandled rejection, which Node terminates
    // the process on -- the serve process, mid-startup.
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      const probe = await runWithProbe(async () => {
        throw new Error("npm prefix -g exploded");
      });
      expect(probe).toHaveBeenCalledTimes(1);
      // A second drain: Node reports an unhandled rejection a macrotask after
      // the microtask that left it unhandled.
      await settle();
      expect(rejections).toEqual([]);
      expect(prefixWarns()).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("compares the RAW prefix, not the shell-quoted argv form", async () => {
    // Regression guard for the spaced-username case. The prefix handed to the
    // spawn is quoted for cmd.exe (`"C:\Users\Jeff Smith\..."`); comparing THAT
    // against npm's unquoted answer can never match, so every startup on npm's
    // DEFAULT Windows global prefix warned about a multi-prefix setup the user
    // does not have. Real assertion on win32; on POSIX quoting is a no-op, so
    // the case is trivially true there and the test just documents intent.
    const spaced = join(sep, "Users", "Jeff Smith", "AppData", "Roaming", "npm");
    const realpath = join(spaced, "node_modules", "@yawlabs", "mcp", "dist", "index.js");
    await runWithProbe(async () => spaced, realpath);
    expect(prefixWarns()).toHaveLength(0);

    // And when they genuinely differ, the field carries the raw path -- a
    // diagnostic with stray quotes in it reads as part of the filename.
    const other = join(sep, "opt", "node");
    await runWithProbe(async () => other, realpath);
    expect(prefixWarns()).toEqual([{ running: spaced, npmPrefix: other }]);
  });

  it("treats a case-differing prefix as the SAME prefix on win32 (and as different on POSIX)", async () => {
    // Windows paths are case-insensitive, so npm reporting a lowercased prefix
    // is not a multi-prefix setup. POSIX paths are case-sensitive, so there the
    // difference is real and must still warn.
    await runWithProbe(async () => DETECTED_PREFIX.toUpperCase());
    expect(prefixWarns()).toHaveLength(process.platform === "win32" ? 0 : 1);
  });

  it("treats a junction/symlink prefix and its target as the SAME prefix", async () => {
    // The regression this exists for: the comparator used to trim+lowercase
    // only, while the detected prefix comes from a REALPATH-resolved argv[1].
    // On a scoop-style layout (`.../current` is a junction into `.../1.2.3`)
    // npm reports the junction name and the walk reports the target, so the
    // two names for ONE directory read as two prefixes and every stale startup
    // warned about a multi-prefix setup the user does not have. Both sides now
    // go through upgrade-cmd's comparablePath, which realpaths first.
    const junction = join(sep, "scoop", "apps", "nodejs", "current");
    const target = join(sep, "scoop", "apps", "nodejs", "22.1.0");
    const realpath = join(target, "node_modules", "@yawlabs", "mcp", "dist", "index.js");
    mockRealpathSync.mockImplementation((p) => {
      if (p === GLOBAL_NPM_PATH) return realpath;
      if (p === junction) return target; // the junction resolves to its target
      return String(p);
    });
    const probe = vi.fn(async () => junction);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: vi.fn(),
      npmPrefixImpl: probe,
    });
    await settle();

    expect(probe).toHaveBeenCalledTimes(1);
    expect(prefixWarns()).toHaveLength(0);
  });

  it("still warns when two prefixes resolve to genuinely different directories", async () => {
    // The other half of the realpath change: resolving must not swallow a
    // REAL multi-prefix setup, which is the whole point of the warning.
    // Not DETECTED_PREFIX, and not a junction into it -- a second real tree.
    const other = join(sep, "usr", "local");
    mockRealpathSync.mockImplementation((p) => (p === GLOBAL_NPM_PATH ? PREFIXED_REALPATH : String(p)));
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: vi.fn(),
      npmPrefixImpl: async () => other,
    });
    await settle();

    expect(prefixWarns()).toEqual([{ running: DETECTED_PREFIX, npmPrefix: other }]);
  });

  it("never probes when the prefix could not be quoted (nothing was spawned)", async () => {
    // An unquotable prefix ends the run before any spawn, so there is no
    // install for the multi-prefix warning to describe.
    const nasty = join(sep, "Users", 'we"ird%USERNAME%', "AppData", "Roaming", "npm");
    const probe = await runWithProbe(
      async () => join(sep, "opt", "node"),
      join(nasty, "node_modules", "@yawlabs", "mcp", "dist", "index.js"),
    );
    if (process.platform === "win32") {
      expect(probe).not.toHaveBeenCalled();
      expect(prefixWarns()).toHaveLength(0);
    } else {
      // POSIX has no unquotable path, so the prefix survives and the probe runs.
      expect(probe).toHaveBeenCalledTimes(1);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
// Stale-install advice for the methods nothing can be spawned for. The log
// IS the whole user-facing surface here, so the text is the contract: it has
// to name a command that actually works for that method.
// ═══════════════════════════════════════════════════════════════════════

describe("maybeAutoUpgrade -- advice for the non-spawnable methods", () => {
  beforeEach(resetSpawnRecorder);
  afterEach(resetSpawnRecorder);

  /** The single "out of date" info log, asserted to be the only one. */
  function adviceLog(): [string, string, Record<string, unknown> | undefined] {
    const infos = mockLog.mock.calls.filter((c) => c[0] === "info" && String(c[1]).includes("out of date"));
    expect(infos).toHaveLength(1);
    return infos[0] as [string, string, Record<string, unknown> | undefined];
  }

  async function adviseFor(argvPath: string): Promise<[string, string, Record<string, unknown> | undefined]> {
    mockRealpathSync.mockReturnValue(argvPath);
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({ currentVersion: "0.47.0", argvPath, fetchLatestImpl: async () => "0.47.8", spawnImpl });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(cp.calls).toHaveLength(0);
    return adviceLog();
  }

  it("qualifies the npx restart advice with the @latest condition `upgrade` prints", async () => {
    // npx installs are upgraded by the `@yawlabs/mcp@latest` entry that
    // `yaw-mcp install` writes -- there is nothing safe to spawn from here.
    // A restart refetches only for an entry that runs @yawlabs/mcp@latest; a
    // bare @yawlabs/mcp entry keeps its cached copy. The log used to promise
    // the restart alone was enough.
    const [, message, fields] = await adviseFor(NPX_PATH);
    expect(message).toContain("restart your MCP client");
    expect(message).toContain(NPX_LATEST_CAVEAT);
    expect(fields).toMatchObject({ method: "npx" });
  });

  it("points a local-node-modules install at `upgrade --run`, which really can upgrade it", async () => {
    // If a project has @yawlabs/mcp as a local dep, this process must never
    // run `npm install -g` against the user's environment -- the project's
    // lockfile owns that version (adviseFor pins the no-spawn half).
    // upgrade-cmd builds a runSpec for local-node-modules (npm install in the
    // tree root), so --run is honest advice here.
    const [, message, fields] = await adviseFor(LOCAL_NODE_MODULES_PATH);
    expect(message).toContain("yaw-mcp upgrade --run");
    // The old wording called a project's node_modules tree a "global".
    expect(message).not.toContain("global");
    expect(fields).toMatchObject({ method: "local-node-modules" });
  });

  it("points an unknown install at plain `upgrade` -- `--run` always exits 2 there", async () => {
    // detectInstallMethod returns "unknown" when argv[1] matches no known
    // pattern; it must log a hint and never reach a spawn, even when stale.
    // runUpgrade leaves runSpec null for unknown, so --run hits the "can't be
    // upgraded automatically" arm and exits 2. Advertising it was a dead end
    // (a bunx launch, say: its path has no node_modules segment at all).
    const [, message, fields] = await adviseFor(UNKNOWN_PATH);
    expect(message).toContain("yaw-mcp upgrade");
    // The dead-end instruction is what must be gone: `--run` may only appear as
    // the thing that CANNOT work, never as the command to type.
    expect(message).not.toContain("yaw-mcp upgrade --run");
    expect(message).toContain("can't automate");
    expect(fields).toMatchObject({ method: "unknown" });
  });

  it("points a dev-checkout install at plain `upgrade` too (same exit-2 arm)", async () => {
    const [, message, fields] = await adviseFor("/home/u/yaw-mcp/dist/index.js");
    expect(message).not.toContain("yaw-mcp upgrade --run");
    expect(fields).toMatchObject({ method: "dev-checkout" });
  });

  it("names the unrecognised-prefix case in the local-node-modules advice, without dropping `upgrade --run`", async () => {
    // A global install under a prefix the markers do not know lands on this
    // same verdict, and for that user "the version pinned in your project's
    // node_modules" is false. `upgrade --run` is still the right command (its
    // `npm prefix -g` probe reclassifies the copy), so it has to stay; the
    // sentence just has to say why THIS process did nothing.
    const [, message] = await adviseFor(LOCAL_NODE_MODULES_PATH);
    expect(message).toContain("yaw-mcp upgrade --run");
    expect(message).toContain("custom npm prefix");
    expect(message).toContain("did not recognise");
    // The old wording called a project tree a "global"; the new clause must
    // not bring the word back.
    expect(message).not.toContain("global");
  });

  it("gives a standalone binary the ONE retired-binary hint upgrade-cmd owns", async () => {
    // A SEA binary has no package manager; the user replaces the executable.
    // isSeaImpl forces the binary classification regardless of the argv path.
    // upgrade / doctor / this log used to agree only by hand; the string is
    // imported now, so a reworded hint cannot leave the serve log on the old
    // text (which hand-spelled the npm command a second time).
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      isSeaImpl: () => true,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
    // Not adviceLog(): the binary line says "behind npm", not "out of date".
    const infos = mockLog.mock.calls.filter((c) => c[0] === "info" && String(c[1]).includes("standalone binary"));
    expect(infos).toHaveLength(1);
    expect(String(infos[0][1])).toContain(BINARY_RETIRED_HINT);
  });

  it("routes a stale bundled-app (asar.unpacked) copy to the app-update line, never to `upgrade --run`", async () => {
    // classifyEntrypoint must test the asar marker BEFORE the generic
    // node_modules one: this path also contains node_modules/@yawlabs/mcp, and
    // read as local-node-modules it would log `yaw-mcp upgrade --run` -- advice
    // that rewrites files inside the app bundle. So the bundled-app branch is
    // pinned by its own log line, not just by the absence of a spawn.
    const argvPath =
      "/Applications/Yaw.app/Contents/Resources/app.asar.unpacked/node_modules/@yawlabs/mcp/dist/index.js";
    mockRealpathSync.mockReturnValue(argvPath);
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({ currentVersion: "0.47.0", argvPath, fetchLatestImpl: async () => "0.47.8", spawnImpl });
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(cp.calls).toHaveLength(0);
    const infos = mockLog.mock.calls.filter((c) => c[0] === "info");
    expect(infos.filter((c) => String(c[1]).includes("bundled with Yaw Terminal"))).toHaveLength(1);
    expect(infos.filter((c) => String(c[1]).includes("upgrade --run"))).toHaveLength(0);
  });

  it("never spawns `npm install -g --prefix <repo>/packages` for a workspace package named `lib`", async () => {
    // The bare `/lib/node_modules/` marker classified this as global-npm, and
    // detectRunningInstallPrefix strips the trailing `/lib` -- so the background
    // child became `npm install -g --prefix <repo>/packages`, writing a global
    // tree plus bin shims into the user's repo over the workspace-pinned copy.
    const [, , fields] = await adviseFor("/home/u/repo/packages/lib/node_modules/@yawlabs/mcp/dist/index.js");
    expect(fields).toMatchObject({ method: "local-node-modules" });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// fetchLatestVersion -- the built-in registry probe used when the caller
// injects no fetchLatestImpl. Every failure shape must degrade to "no
// upgrade this session", never to a spawn against a bogus version.
// ═══════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════
// The harness guard. Under VITEST every default is a no-op -- INCLUDING the
// registry probe, which is the gate that makes the feature a consistent
// no-op for a yaw-mcp spawned by some downstream package's test suite.
// Before it, the memos and the lock were off while the fetch was live, so a
// stale global copy ran a real, unserialized `npm install -g` on every start
// of that suite.
// ═══════════════════════════════════════════════════════════════════════

describe("maybeAutoUpgrade -- the test-harness guard", () => {
  beforeEach(resetSpawnRecorder);
  afterEach(() => {
    vi.unstubAllGlobals();
    resetSpawnRecorder();
  });

  it("under VITEST, with no injected fetch, makes NO registry call and spawns NOTHING", async () => {
    expect(process.env.VITEST, "this suite runs under vitest").toBeTruthy();
    const fetchMock = vi.fn(
      async () => ({ ok: true, json: async () => ({ version: "9.9.9" }) }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fetchMock);
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);

    await maybeAutoUpgrade({ currentVersion: "0.47.0", argvPath: GLOBAL_NPM_PATH });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(cp.calls).toHaveLength(0);
  });

  it("an injected fetch is NOT gated -- that is how the unit tests reach the real path", async () => {
    const spawnImpl = vi.fn();
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });
    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// runsUnderNpmConfigPrefix -- the cheap half of `npm prefix -g` for the
// background path: a copy under the prefix npm exported into our env.
// ═══════════════════════════════════════════════════════════════════════

describe("runsUnderNpmConfigPrefix", () => {
  const PREFIX = join(sep, "home", "u", "tools");
  const POSIX_LAYOUT = join(PREFIX, "lib", "node_modules", "@yawlabs", "mcp", "dist", "index.js");
  const WIN_LAYOUT = join(PREFIX, "node_modules", "@yawlabs", "mcp", "dist", "index.js");

  beforeEach(resetSpawnRecorder);
  afterEach(resetSpawnRecorder);

  it("recognises both global layouts under the exported prefix", () => {
    expect(runsUnderNpmConfigPrefix(POSIX_LAYOUT, { npm_config_prefix: PREFIX })).toBe(true);
    expect(runsUnderNpmConfigPrefix(WIN_LAYOUT, { npm_config_prefix: PREFIX })).toBe(true);
    // A trailing separator on the prefix is how a shell often leaves it.
    expect(runsUnderNpmConfigPrefix(POSIX_LAYOUT, { npm_config_prefix: `${PREFIX}${sep}` })).toBe(true);
  });

  it("answers false when the variable is unset, empty, or names some other tree", () => {
    expect(runsUnderNpmConfigPrefix(POSIX_LAYOUT, {})).toBe(false);
    expect(runsUnderNpmConfigPrefix(POSIX_LAYOUT, { npm_config_prefix: "" })).toBe(false);
    expect(runsUnderNpmConfigPrefix(POSIX_LAYOUT, { npm_config_prefix: join(sep, "opt", "other") })).toBe(false);
    // A project that merely lives UNDER the prefix is not a global install.
    expect(
      runsUnderNpmConfigPrefix(join(PREFIX, "proj", "node_modules", "@yawlabs", "mcp", "dist", "index.js"), {
        npm_config_prefix: PREFIX,
      }),
    ).toBe(false);
    expect(runsUnderNpmConfigPrefix(undefined, { npm_config_prefix: PREFIX })).toBe(false);
  });

  it("maybeAutoUpgrade reclassifies such a copy as global-npm and upgrades it with --prefix", async () => {
    // The literal path matches no marker (not a default prefix, not a version
    // manager, not ~/.npm-global), so the markers say local-node-modules --
    // the verdict that never background-upgrades. With npm's own prefix in
    // the env the copy is a global install after all. The realpath mock stays
    // the identity here: comparablePath realpaths the PREFIX too, and a fixed
    // return value would hand it the entry path.
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: POSIX_LAYOUT,
      env: { npm_config_prefix: PREFIX },
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });
    expect(spawnImpl).toHaveBeenCalledWith(
      "npm",
      ["install", "-g", "--prefix", PREFIX, "@yawlabs/mcp@latest"],
      RELEASE_LOCK,
    );
  });

  it("leaves the local-node-modules verdict alone when the env names no prefix", async () => {
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: POSIX_LAYOUT,
      env: {},
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
    });
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});

/** Every default EXCEPT the fetch and the spawn, injected as no-ops. The
 *  describe below turns the harness guard off to reach the real registry
 *  probe, so these are what keep the memo and lock defaults off the machine.
 *  `npmPrefixImpl` belongs here for the same reason: with the guard off the
 *  shared npmGlobalPrefix no longer answers null, so a stale global-npm run
 *  would spawn `npm prefix -g` through the mocked child_process and arm its
 *  3 s kill timer against a fake child that never closes. `bundledPinImpl`
 *  is here for the same class of reason: it is read BEFORE the registry
 *  probe for a global method, and on a machine where Yaw Terminal wrote a
 *  real bundled-pin.json it answers a version, so the pin branch returns
 *  before the fetch these tests exist to exercise -- leaving the registry
 *  untouched and every fetch assertion red. Injecting null makes the suite
 *  independent of whether this machine runs Yaw Terminal. */
const REAL_FETCH_DEPS = {
  checkedRecentlyImpl: () => null,
  recordCheckImpl: () => {},
  attemptedRecentlyImpl: () => false,
  recordAttemptImpl: () => {},
  acquireLockImpl: () => () => {},
  npmPrefixImpl: async () => null,
  bundledPinImpl: () => null,
};

/** Minimal duck-typed stand-in for the two members fetchLatestVersion uses. */
function fakeResponse(ok: boolean, json: () => Promise<unknown>): Response {
  return { ok, json } as unknown as Response;
}

describe("fetchLatestVersion -- the built-in registry probe", () => {
  beforeEach(() => {
    resetSpawnRecorder();
    // The default registry probe is gated OFF under a test harness
    // (defaultFetchLatest reads isTestSandbox): that gate is what keeps a
    // yaw-mcp spawned by some downstream suite from running a real
    // `npm install -g`. These tests are about the real probe, so the gate
    // is lifted for their duration -- and lifting it lifts the SAME gate on
    // every other default (the memos, the lock, the `npm prefix -g` probe),
    // which is why each call below injects REAL_FETCH_DEPS: with the harness
    // guard off, an un-injected default would write a memo into the real
    // tmpdir or spawn the probe.
    vi.stubEnv("VITEST", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetSpawnRecorder();
  });

  it("requests @yawlabs/mcp/latest with an abort signal, and upgrades on a newer version", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: { headers?: Record<string, string>; signal?: AbortSignal }) =>
      fakeResponse(true, async () => ({ version: "0.47.8" })),
    );
    vi.stubGlobal("fetch", fetchMock);
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);

    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({ ...REAL_FETCH_DEPS, currentVersion: "0.47.0", argvPath: GLOBAL_NPM_PATH, spawnImpl });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://registry.npmjs.org/@yawlabs/mcp/latest");
    expect(init.headers).toEqual({ accept: "application/json" });
    // The 3s AbortController is what keeps a hung registry off the serve
    // hot path; without a signal the check could stall startup indefinitely.
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(spawnImpl).toHaveBeenCalledWith("npm", PREFIXED_NPM_ARGS, RELEASE_LOCK);
    // The upgrade spawn is injected, so NOTHING may reach the mocked
    // child_process. This is the run that gets as far as the `npm prefix -g`
    // comparison with the harness guard off: a recorded call here is a default
    // REAL_FETCH_DEPS failed to inject (the probe arms a real 3 s kill timer
    // on a fake child that has no kill()).
    expect(cp.calls).toHaveLength(0);
  });

  it.each([
    ["a non-2xx response", () => fakeResponse(false, async () => ({ version: "0.47.8" }))],
    ["a body with no version field", () => fakeResponse(true, async () => ({}))],
    ["a body whose version is not a string", () => fakeResponse(true, async () => ({ version: 47 }))],
    [
      "a body that is not JSON",
      () =>
        fakeResponse(true, async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        }),
    ],
  ])("does not spawn on %s", async (_label, make) => {
    const fetchMock = vi.fn(async () => make());
    vi.stubGlobal("fetch", fetchMock);
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);

    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({ ...REAL_FETCH_DEPS, currentVersion: "0.47.0", argvPath: GLOBAL_NPM_PATH, spawnImpl });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(cp.calls).toHaveLength(0);
  });

  it("does not spawn (and does not reject) when fetch itself throws -- offline / aborted", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("getaddrinfo ENOTFOUND registry.npmjs.org");
    });
    vi.stubGlobal("fetch", fetchMock);
    mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);

    const spawnImpl = vi.fn();
    await expect(
      maybeAutoUpgrade({ ...REAL_FETCH_DEPS, currentVersion: "0.47.0", argvPath: GLOBAL_NPM_PATH, spawnImpl }),
    ).resolves.toBeUndefined();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("YAW_MCP_AUTO_UPGRADE=0 makes NO network call and spawns NO child -- the opt-out is total", async () => {
    // The three existing opt-out tests all inject both hooks, so they can
    // only prove the injected fns went uncalled. This one leaves the real
    // fetch + real spawn in place, which is what a pinned-version or
    // sudo-installed user is actually opting out of.
    const prev = process.env.YAW_MCP_AUTO_UPGRADE;
    process.env.YAW_MCP_AUTO_UPGRADE = "0";
    try {
      const fetchMock = vi.fn(async () => fakeResponse(true, async () => ({ version: "9.9.9" })));
      vi.stubGlobal("fetch", fetchMock);
      mockRealpathSync.mockReturnValue(PREFIXED_REALPATH);

      await maybeAutoUpgrade({ ...REAL_FETCH_DEPS, currentVersion: "0.47.0", argvPath: GLOBAL_NPM_PATH });

      expect(fetchMock).not.toHaveBeenCalled();
      expect(cp.calls).toHaveLength(0);
    } finally {
      if (prev === undefined) delete process.env.YAW_MCP_AUTO_UPGRADE;
      else process.env.YAW_MCP_AUTO_UPGRADE = prev;
    }
  });

  it("an unbuilt dev checkout short-circuits before the registry probe", async () => {
    // Same class as the opt-out above: the existing dev-checkout test
    // injects fetchLatestImpl, so it cannot show that the REAL fetch is
    // skipped for a version of "dev".
    const fetchMock = vi.fn(async () => fakeResponse(true, async () => ({ version: "9.9.9" })));
    vi.stubGlobal("fetch", fetchMock);
    await maybeAutoUpgrade({ ...REAL_FETCH_DEPS, currentVersion: "dev", argvPath: GLOBAL_NPM_PATH });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cp.calls).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// acquireUpgradeLock -- the prefix lockfile that serializes concurrent
// background installs.
//
// The realistic trigger is N Claude Code panes starting at once: each serve
// process independently detects the same staleness and, before the lock,
// each fired its own `npm install -g` into the same prefix. npm's cache lock
// made that slow rather than corrupting, but nothing made it SAFE.
//
// These run against a real temp directory (node:fs is only stubbed for
// realpathSync), because the whole primitive is openSync(path, "wx") and a
// mocked fs would test the mock.
// ═══════════════════════════════════════════════════════════════════════

describe("acquireUpgradeLock", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yaw-mcp-lock-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const lockFile = (): string => join(dir, ".yaw-mcp-upgrade.lock");

  it("hands the first caller a release and refuses the second", () => {
    const first = acquireUpgradeLock(dir);
    expect(first).toBeTypeOf("function");
    expect(existsSync(lockFile())).toBe(true);

    // The second serve process starting against the same prefix.
    expect(acquireUpgradeLock(dir)).toBeNull();
  });

  it("frees the lock on release so the next process can take it", () => {
    const release = acquireUpgradeLock(dir);
    release?.();
    expect(existsSync(lockFile())).toBe(false);
    expect(acquireUpgradeLock(dir)).toBeTypeOf("function");
  });

  it("releases idempotently, so a double release cannot unlink someone else's lock", () => {
    const release = acquireUpgradeLock(dir);
    release?.();
    const second = acquireUpgradeLock(dir);
    // The first holder's release fires again (both spawn handlers can call it).
    release?.();
    // The SECOND holder still owns a live lock file.
    expect(second).toBeTypeOf("function");
    expect(existsSync(lockFile())).toBe(true);
  });

  it("never unlinks a lock another process has since taken (no steal cascade)", () => {
    // The idempotence flag only sees THIS process's releases. If our lock goes
    // stale and another process steals it, an unconditional unlink on release
    // deletes the NEW holder's lock -- cascading the steal down the line, the
    // exact outcome the idempotence guard is supposed to prevent. The release
    // reads back the pid it wrote and leaves anything else alone.
    const release = acquireUpgradeLock(dir);
    const newHolder = `${process.pid + 1}\n`;
    writeFileSync(lockFile(), newHolder); // stolen as stale, then retaken
    release?.();

    expect(existsSync(lockFile())).toBe(true);
    expect(readFileSync(lockFile(), "utf8")).toBe(newHolder);
    // ...and the new holder's lock is still honoured by the next caller.
    expect(acquireUpgradeLock(dir)).toBeNull();
  });

  it("steals a fresh lock whose holder process no longer exists -- when the caller opts in", () => {
    // A killed Yaw Terminal leaves the bundles.json lock with a live mtime
    // and a dead pid. The mtime rule alone honoured it for the full stale
    // window, refusing every add/remove for ten minutes. The pid in the file
    // is the tell -- for a caller whose critical section dies WITH the holder.
    acquireUpgradeLock(dir);
    // A pid that cannot be running: far above any real pid space on every
    // supported OS, and never this process.
    writeFileSync(lockFile(), `${2 ** 31 - 2}\n`);
    const stolen = acquireUpgradeLock(dir, undefined, { probeHolder: true });
    expect(stolen).toBeTypeOf("function");
    // The new holder's own pid is now on file, so its release is recognised.
    expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid));
  });

  it("does NOT probe the holder by default: a dead pid with a fresh mtime is still honoured", () => {
    // The self-upgrade and sidecars locks guard an npm CHILD that survives a
    // plain parent exit on POSIX, so the holder's death does not end the
    // critical section -- stealing on it would put a second npm reify on the
    // tree the orphan is still writing. Those callers pass no opts.
    acquireUpgradeLock(dir);
    writeFileSync(lockFile(), `${2 ** 31 - 2}\n`);
    expect(acquireUpgradeLock(dir)).toBeNull();
  });

  it("keeps honouring a fresh lock whose holder is alive even with the probe on", () => {
    // Positive control: a live pid with a fresh mtime is still contention, so
    // the probe cannot have turned every held lock into a stealable one.
    acquireUpgradeLock(dir);
    expect(acquireUpgradeLock(dir, undefined, { probeHolder: true })).toBeNull();
  });

  it("honours a fresh lock whose holder cannot be parsed, letting the mtime rule bound the wait", () => {
    acquireUpgradeLock(dir);
    writeFileSync(lockFile(), "not-a-pid\n");
    expect(acquireUpgradeLock(dir, undefined, { probeHolder: true })).toBeNull();
  });

  it("records the attempt in a tmpdir fallback when the prefix is unwritable, so a cached check cannot re-spawn every start", () => {
    // The sudo-installed-global class: the check memo (tmpdir) caches the
    // registry answer, the attempt memo could not land in the root-owned
    // prefix, and the lock hands back a no-op release -- so before the
    // fallback, EVERY serve start within the check window spawned a doomed
    // `npm install -g`. A prefix that does not exist stands in for EACCES:
    // writeFileSync fails the same way, and no test may chmod a real dir.
    // The fallback dir is injected: the production default is the machine's
    // tmpdir, which no unit test may write into.
    const fallback = join(dir, "fallback-tmp");
    mkdirSync(fallback);
    const unwritable = join(dir, "no-such-prefix");
    recordAttemptAt(unwritable, ".yaw-mcp-upgrade.lock", "0.47.8", fallback);
    expect(existsSync(join(unwritable, ".yaw-mcp-upgrade.lock.attempt"))).toBe(false);
    expect(readdirSync(fallback).filter((f) => f.startsWith(".yaw-mcp-upgrade-attempt-"))).toHaveLength(1);
    expect(attemptedRecentlyAt(unwritable, ".yaw-mcp-upgrade.lock", "0.47.8", fallback)).toBe(true);
    // Keyed on the version: a memo for one target says nothing about another.
    expect(attemptedRecentlyAt(unwritable, ".yaw-mcp-upgrade.lock", "0.47.9", fallback)).toBe(false);
    // And scoped to the prefix: a different unwritable prefix has no memo.
    expect(attemptedRecentlyAt(join(dir, "other-prefix"), ".yaw-mcp-upgrade.lock", "0.47.8", fallback)).toBe(false);
  });

  it("prefers the in-prefix attempt memo when the prefix is writable, touching no fallback", () => {
    const fallback = join(dir, "fallback-tmp");
    mkdirSync(fallback);
    recordAttemptAt(dir, ".yaw-mcp-upgrade.lock", "0.47.8", fallback);
    expect(existsSync(join(dir, ".yaw-mcp-upgrade.lock.attempt"))).toBe(true);
    expect(readdirSync(fallback)).toEqual([]);
    expect(attemptedRecentlyAt(dir, ".yaw-mcp-upgrade.lock", "0.47.8", fallback)).toBe(true);
  });

  it("stays silent when the fallback cannot take the attempt memo either -- no throw, no tmp sibling", () => {
    // recordAttemptAt runs on the serve start path with the prefix lock
    // already held, so the SECOND failure has to be swallowed just like the
    // first: a throw there leaves startup's upgrade check dead and the lock
    // stranded for the stale window. Every other test hands it a fallback dir
    // it just created. Missing directories stand in for EACCES, as above.
    const prefix = join(dir, "no-such-prefix");
    const fallback = join(dir, "no-such-fallback");
    expect(() => recordAttemptAt(prefix, ".yaw-mcp-upgrade.lock", "0.47.8", fallback)).not.toThrow();
    expect(readdirSync(dir)).toEqual([]);
    expect(attemptedRecentlyAt(prefix, ".yaw-mcp-upgrade.lock", "0.47.8", fallback)).toBe(false);

    // Same outcome when both directories exist and take the O_EXCL sibling but
    // refuse the rename that publishes it: each sibling is removed again, so
    // the double failure leaves nothing behind in either place. EROFS because
    // it is not one of the transient win32 errnos the rename retries on.
    mkdirSync(prefix);
    mkdirSync(fallback);
    mockRenameSync.mockClear();
    mockRenameSync.mockImplementation(() => {
      throw Object.assign(new Error("EROFS: read-only file system, rename"), { code: "EROFS" });
    });
    try {
      expect(() => recordAttemptAt(prefix, ".yaw-mcp-upgrade.lock", "0.47.8", fallback)).not.toThrow();
      // Both publishes were really tried: the prefix first, then the fallback.
      expect(mockRenameSync).toHaveBeenCalledTimes(2);
    } finally {
      // Back to the wrapped real renameSync.
      mockRenameSync.mockReset();
    }
    expect(readdirSync(prefix)).toEqual([]);
    expect(readdirSync(fallback)).toEqual([]);
    expect(attemptedRecentlyAt(prefix, ".yaw-mcp-upgrade.lock", "0.47.8", fallback)).toBe(false);
  });

  it("steals a lock left behind by a killed process once it goes stale", () => {
    acquireUpgradeLock(dir);
    // Backdate the FILE rather than steering the clock: acquireUpgradeLock
    // reads Date.now() itself and takes no `now` argument. mtimeMs also carries
    // sub-millisecond precision while Date.now() is truncated, so a fixture
    // built as `Date.now() + STALE + 1` sits a fraction of a millisecond
    // INSIDE the threshold often enough to flake.
    const stale = new Date(Date.now() - 11 * 60 * 1000);
    utimesSync(lockFile(), stale, stale);
    expect(acquireUpgradeLock(dir)).toBeTypeOf("function");

    // ...and still refuses while the lock is merely OLD, not stale.
    const recent = new Date(Date.now() - 60 * 1000);
    utimesSync(lockFile(), recent, recent);
    expect(acquireUpgradeLock(dir)).toBeNull();
  });

  it("steals a lock stamped in the FUTURE (clock stepped backwards)", () => {
    acquireUpgradeLock(dir);
    // A future mtime cannot belong to a live process on this clock; honouring
    // it would suppress every upgrade until wall-clock caught up.
    const future = new Date(Date.now() + 60 * 60 * 1000);
    utimesSync(lockFile(), future, future);
    expect(acquireUpgradeLock(dir)).toBeTypeOf("function");
  });

  describe("the steal is by rename, so two stealers cannot both win", () => {
    // Two processes that both read the lock as stale used to both unlinkSync
    // it. A successful unlink cannot tell "I removed the stale file" from "I
    // removed the file the OTHER stealer just took": A unlinks and retakes, B's
    // unlink then removes A's fresh lock and B's take succeeds too -- two
    // concurrent installs into one prefix, the outcome the lock exists to
    // prevent. A rename of the stale inode can succeed exactly once, and the
    // loser sees ENOENT. Each case below interleaves "the other stealer" (A)
    // into THIS process's (B's) steal through the wrapped renameSync: the real
    // rename runs, with A's move slotted in just before it.
    const STALE = new Date(Date.now() - 11 * 60 * 1000);
    const staleLock = (): void => {
      acquireUpgradeLock(dir);
      utimesSync(lockFile(), STALE, STALE);
    };
    const otherPid = `${process.pid + 1}\n`;
    const staleLeftovers = (): string[] => readdirSync(dir).filter((f) => f.includes(".stale-"));
    const enoent = (): NodeJS.ErrnoException => {
      const err = new Error("ENOENT: no such file") as NodeJS.ErrnoException;
      err.code = "ENOENT";
      return err;
    };

    afterEach(() => {
      // mockReset restores the implementation vi.fn was created with (the real
      // renameSync) and drops any *Once a failed assertion left unconsumed.
      mockRenameSync.mockReset();
    });

    it("leaves no `.stale-<pid>` file behind after an uncontended steal", () => {
      staleLock();
      const release = acquireUpgradeLock(dir);
      expect(release).toBeTypeOf("function");
      expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid));
      expect(staleLeftovers()).toEqual([]);
      release?.();
      expect(existsSync(lockFile())).toBe(false);
    });

    it("gives the lock back and yields when the file it moved is another stealer's FRESH retake", () => {
      // B's view of the race: stale at the stat, but by the time B renames, A
      // has already stolen the stale file and retaken the path. B's rename
      // therefore moves A's LIVE lock -- the one thing an unlink-based steal
      // could never notice. B must put it back under A's own pid (so A's
      // ownership-checked release still recognises it) and yield.
      staleLock();
      mockRenameSync.mockImplementationOnce((from, to) => {
        unlinkSync(String(from));
        writeFileSync(String(from), otherPid); // A's retake: fresh mtime, A's pid
        renameSync(from, to); // ...and B's real rename now moves A's lock
      });

      expect(acquireUpgradeLock(dir)).toBeNull();
      expect(readFileSync(lockFile(), "utf8")).toBe(otherPid);
      expect(staleLeftovers()).toEqual([]);
      // ...and A's restored lock keeps its force: the next caller yields too.
      expect(acquireUpgradeLock(dir)).toBeNull();
    });

    it("retakes the freed path once when the other stealer's rename won (ENOENT) and it has not retaken yet", () => {
      staleLock();
      mockRenameSync.mockImplementationOnce((from) => {
        unlinkSync(String(from)); // A's rename already moved it away
        throw enoent();
      });

      const release = acquireUpgradeLock(dir);
      expect(release).toBeTypeOf("function");
      expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid));
      expect(staleLeftovers()).toEqual([]);
      release?.();
    });

    it("yields when the other stealer's rename won (ENOENT) and it already holds a fresh lock", () => {
      staleLock();
      mockRenameSync.mockImplementationOnce((from) => {
        unlinkSync(String(from));
        writeFileSync(String(from), otherPid); // A won the steal AND retook the path
        throw enoent();
      });

      expect(acquireUpgradeLock(dir)).toBeNull();
      expect(readFileSync(lockFile(), "utf8")).toBe(otherPid);
    });

    it("yields on any other rename failure -- whoever holds the path now owns it", () => {
      staleLock();
      mockRenameSync.mockImplementationOnce(() => {
        const err = new Error("EPERM: operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      });
      expect(acquireUpgradeLock(dir)).toBeNull();
      // Nothing was moved, so the stale file is still there for the next steal.
      expect(existsSync(lockFile())).toBe(true);
    });
  });

  it("does NOT block the upgrade when the lock cannot be created at all", () => {
    // Read-only prefix, EACCES, a prefix that does not exist: locking is
    // best-effort, so an un-lockable directory yields a no-op release and the
    // caller proceeds exactly as it did before the lock existed. Only a live
    // EEXIST means "someone else has this".
    const release = acquireUpgradeLock(join(dir, "does", "not", "exist"));
    expect(release).toBeTypeOf("function");
    expect(() => release?.()).not.toThrow();
  });

  it("leaves no orphan lock file when the pid write fails after the create", () => {
    // ENOSPC on the write: the O_EXCL create already made the file. The caller
    // gets the best-effort no-op release and proceeds unlocked, so nobody
    // would ever remove an empty lock -- and an empty lock reads as a live
    // holder, blocking every other process for the whole stale window.
    mockWriteSync.mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    });
    try {
      const release = acquireUpgradeLock(dir);
      expect(release).toBeTypeOf("function");
      expect(existsSync(lockFile())).toBe(false);
      // The next process is not turned away by a lock nobody holds.
      const next = acquireUpgradeLock(dir);
      expect(next).toBeTypeOf("function");
      expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid));
    } finally {
      mockWriteSync.mockReset();
    }
  });

  describe("a transient win32 errno on the O_EXCL create", () => {
    // On Windows a create that lands inside another process's unlink of the
    // lock -- that process's release -- fails EPERM instead of EEXIST
    // (measured; see isWin32TransientFsError). The take used to read it as
    // "cannot create a lock here" and hand back the no-op release, so this
    // process ran its critical section unlocked beside whoever took the lock
    // next. The errno is injected because nothing a test can arrange holds
    // that window open; the platform is pinned because the retry is win32-only
    // and reads process.platform at call time.
    const eperm = (): NodeJS.ErrnoException =>
      Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM" });
    const onPlatform = <T>(platform: NodeJS.Platform, fn: () => T): T => {
      const original = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      try {
        return fn();
      } finally {
        if (original) Object.defineProperty(process, "platform", original);
      }
    };
    /** openSync calls against the lock path, ignoring any other file. */
    const lockOpens = (): number => mockOpenSync.mock.calls.filter(([p]) => p === lockFile()).length;
    /** The real openSync the mock was built around, for an implementation
     *  that fails only some calls and passes the rest through. */
    const realOpenSync = mockOpenSync.getMockImplementation() as typeof openSync;

    afterEach(() => {
      mockOpenSync.mockReset();
      mockRenameSync.mockReset();
    });

    it("retries it on win32 and takes a REAL lock, not the no-op release", () => {
      mockOpenSync.mockImplementationOnce(() => {
        throw eperm();
      });
      const release = onPlatform("win32", () => acquireUpgradeLock(dir));
      expect(release).toBeTypeOf("function");
      // The no-op release leaves no file; a real take writes our pid.
      expect(readFileSync(lockFile(), "utf8").trim()).toBe(String(process.pid));
      expect(lockOpens()).toBe(2);
      release?.();
      expect(existsSync(lockFile())).toBe(false);
    });

    it("gives up after a bounded number of attempts and keeps the best-effort no-op release", () => {
      mockOpenSync.mockImplementation(() => {
        throw eperm();
      });
      const release = onPlatform("win32", () => acquireUpgradeLock(dir));
      expect(release).toBeTypeOf("function");
      expect(existsSync(lockFile())).toBe(false);
      // One attempt per backoff step plus the final one.
      expect(lockOpens()).toBe(4);
    });

    it("retries it on the steal's restore too, so a live holder's lock is put back", () => {
      // The steal's rename caught another stealer's FRESH retake (see "gives
      // the lock back and yields" above), so the lock goes back O_EXCL under
      // that holder's pid. The restore's create is a second place a release in
      // flight can answer EPERM, and without the retry there the restore
      // failed quietly: the live holder's lock was simply gone, and the next
      // caller took the path beside it.
      acquireUpgradeLock(dir);
      const stale = new Date(Date.now() - 11 * 60 * 1000);
      utimesSync(lockFile(), stale, stale);
      const otherPid = `${process.pid + 1}\n`;
      mockRenameSync.mockImplementationOnce((from, to) => {
        unlinkSync(String(from));
        writeFileSync(String(from), otherPid); // the other stealer's retake
        renameSync(from, to); // ...which our real rename now moves
      });
      mockOpenSync.mockClear();
      // Lock-path creates, in order: our take (EEXIST, real), the restore
      // (EPERM, injected), the restore's retry (real).
      let lockCreates = 0;
      mockOpenSync.mockImplementation(((...args: Parameters<typeof openSync>) => {
        if (args[0] === lockFile() && ++lockCreates === 2) throw eperm();
        return realOpenSync(...args);
      }) as typeof openSync);

      expect(onPlatform("win32", () => acquireUpgradeLock(dir))).toBeNull();
      expect(readFileSync(lockFile(), "utf8")).toBe(otherPid);
      expect(lockOpens()).toBe(3);
    });

    it("does not retry on POSIX, where EPERM is a real permission failure", () => {
      mockOpenSync.mockImplementationOnce(() => {
        throw eperm();
      });
      const release = onPlatform("linux", () => acquireUpgradeLock(dir));
      expect(release).toBeTypeOf("function");
      expect(existsSync(lockFile())).toBe(false);
      expect(lockOpens()).toBe(1);
    });
  });
});

describe("maybeAutoUpgrade -- lock contention", () => {
  beforeEach(resetSpawnRecorder);
  afterEach(resetSpawnRecorder);

  it("skips the background install entirely when another process holds the lock", async () => {
    const spawnImpl = vi.fn();
    const acquireLockImpl = vi.fn(() => null);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
      acquireLockImpl,
    });

    expect(acquireLockImpl).toHaveBeenCalledTimes(1);
    expect(spawnImpl).not.toHaveBeenCalled();
    // The skip is logged, and deliberately does NOT claim an upgrade is running.
    const skips = mockLog.mock.calls.filter((c) => String(c[1]).includes("already upgrading this install"));
    expect(skips).toHaveLength(1);
    expect(mockLog.mock.calls.some((c) => String(c[1]).includes("upgrading the global install"))).toBe(false);
  });

  it("locks the DETECTED running prefix, not npm's configured one", async () => {
    // The lock has to live where the install actually lands, or two processes
    // installing into the same tree through different prefix names miss it.
    // With a prefix of its own to lock, the file keeps the plain default name
    // (sidecar-refresh.ts hardcodes that name for its mtime heartbeat).
    const acquireLockImpl = vi.fn((_dir: string, _lockName: string) => () => {});
    mockRealpathSync.mockReturnValueOnce(GLOBAL_NPM_PATH);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: vi.fn(),
      acquireLockImpl,
    });
    expect(acquireLockImpl).toHaveBeenCalledWith(GLOBAL_NPM_PREFIX, ".yaw-mcp-upgrade.lock");
  });

  it("scopes the tmpdir fallback lock by tool and user -- not one lock for the whole machine", async () => {
    // pnpm/bun never get a detected prefix (that walk is global-npm only), so
    // they fall back to tmpdir. With a fixed filename, pnpm, bun and a
    // prefix-less global npm all contended on ONE
    // `${tmpdir()}/.yaw-mcp-upgrade.lock` -- and on a shared POSIX box another
    // user's lock could be neither taken (EEXIST, not ours) nor stolen (EPERM).
    const acquireLockImpl = vi.fn((_dir: string, _lockName: string) => () => {});
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: PNPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: vi.fn(),
      acquireLockImpl,
    });
    const scopedName = `.yaw-mcp-upgrade-pnpm-${process.getuid?.() ?? "win"}.lock`;
    expect(acquireLockImpl).toHaveBeenCalledWith(tmpdir(), scopedName);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// The two throttle memos. Both defaults short-circuit under vitest (same
// guard as defaultAcquireLock -- no unit test may write a memo into a real
// tmpdir or global prefix, or inherit one an earlier test left), so the
// wiring is what these pin: WHEN each memo is consulted and recorded.
// ═══════════════════════════════════════════════════════════════════════

describe("maybeAutoUpgrade -- check + attempt throttles", () => {
  beforeEach(resetSpawnRecorder);
  afterEach(resetSpawnRecorder);

  it("skips the registry probe when a check ran recently, and STILL evaluates staleness from the cached answer", async () => {
    // The lock is taken long AFTER the fetch, so it never covered it: without
    // this memo every serve start hits registry.npmjs.org. But the memo is
    // keyed by uid alone, and it used to be a bare "checked recently" that
    // returned before any plan: a copy that cannot act on staleness (Yaw
    // Terminal's bundled copy, an npx run) restarting within the hour re-armed
    // it every time, and a stale global-npm copy on the same machine never
    // evaluated itself at all. The memo carries the ANSWER now, and a cached
    // answer goes through the same plan a fresh fetch would.
    const fetchLatestImpl = vi.fn(async () => "9.9.9");
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl,
      spawnImpl,
      checkedRecentlyImpl: () => ({ latest: "0.47.8" }),
    });

    expect(fetchLatestImpl).not.toHaveBeenCalled();
    expect(spawnImpl).toHaveBeenCalledWith("npm", GLOBAL_NPM_ARGS, RELEASE_LOCK);
  });

  it("a cached up-to-date answer skips both the probe and the spawn", async () => {
    const fetchLatestImpl = vi.fn(async () => "9.9.9");
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.8",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl,
      spawnImpl,
      checkedRecentlyImpl: () => ({ latest: "0.47.8" }),
    });
    expect(fetchLatestImpl).not.toHaveBeenCalled();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("honours a cached 'unreachable' answer (latest: null) -- no re-probe of an offline registry every start", async () => {
    const fetchLatestImpl = vi.fn(async () => "0.47.8");
    const spawnImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl,
      spawnImpl,
      checkedRecentlyImpl: () => ({ latest: null }),
    });
    expect(fetchLatestImpl).not.toHaveBeenCalled();
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("records the check WITH its answer, whichever way it went", async () => {
    const recordCheckImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: vi.fn(),
      recordCheckImpl,
    });
    expect(recordCheckImpl).toHaveBeenCalledWith("0.47.8");

    // An unreachable registry is an answer too: re-probing it on each start is
    // the same waste the memo exists to stop.
    recordCheckImpl.mockClear();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => null,
      spawnImpl: vi.fn(),
      recordCheckImpl,
    });
    expect(recordCheckImpl).toHaveBeenCalledWith(null);
  });

  it("does not re-record a check it answered from the cache", async () => {
    const recordCheckImpl = vi.fn();
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl: vi.fn(),
      checkedRecentlyImpl: () => ({ latest: "0.47.8" }),
      recordCheckImpl,
    });
    expect(recordCheckImpl).not.toHaveBeenCalled();
  });

  it("does not re-spawn an upgrade already attempted at the same target version", async () => {
    // A permanently failing install (EACCES on a sudo-installed global) would
    // otherwise re-run a full `npm install -g` on every single serve start.
    const spawnImpl = vi.fn();
    const acquireLockImpl = vi.fn((_dir: string, _lockName: string) => () => {});
    const attemptedRecentlyImpl = vi.fn((_dir: string, _lockName: string, _version: string) => true);
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
      acquireLockImpl,
      attemptedRecentlyImpl,
    });

    expect(attemptedRecentlyImpl).toHaveBeenCalledWith(GLOBAL_NPM_PREFIX, ".yaw-mcp-upgrade.lock", "0.47.8");
    expect(spawnImpl).not.toHaveBeenCalled();
    // And no lock is taken for work we were never going to do -- holding it
    // would make every other pane skip for nothing.
    expect(acquireLockImpl).not.toHaveBeenCalled();
  });

  it("records the attempt (keyed on the target version) BEFORE spawning", async () => {
    // Before, not after: the failures this memo exists for -- a torn-down
    // process tree, a synchronous spawn throw -- never reach a completion
    // handler that could record anything.
    // Recorded as an order log rather than an assertion inside the spawn mock:
    // a throw from there lands in maybeAutoUpgrade's own catch, which would
    // turn a real ordering regression into a silent pass.
    const order: string[] = [];
    const recordAttemptImpl = vi.fn(() => {
      order.push("record");
    });
    const spawnImpl = vi.fn(() => {
      order.push("spawn");
    });
    await maybeAutoUpgrade({
      currentVersion: "0.47.0",
      argvPath: GLOBAL_NPM_PATH,
      fetchLatestImpl: async () => "0.47.8",
      spawnImpl,
      acquireLockImpl: () => () => {},
      recordAttemptImpl,
    });

    expect(order).toEqual(["record", "spawn"]);
    expect(recordAttemptImpl).toHaveBeenCalledWith(GLOBAL_NPM_PREFIX, ".yaw-mcp-upgrade.lock", "0.47.8");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// The check memo's on-disk contract. The default hooks short-circuit under
// vitest, so the exported reader/writer are exercised here against a real
// temp file -- what a later process of ANY install method reads back.
// ═══════════════════════════════════════════════════════════════════════

describe("readCheckMemo / writeCheckMemo -- the on-disk check memo", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yaw-mcp-check-memo-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const memo = (): string => join(dir, "check.json");

  it("round-trips the answer, a cached 'unreachable' (null) included", () => {
    writeCheckMemo(memo(), "0.47.8");
    expect(readCheckMemo(memo())).toEqual({ latest: "0.47.8" });
    writeCheckMemo(memo(), null);
    expect(readCheckMemo(memo())).toEqual({ latest: null });
  });

  it("does NOT honour the timestamp-only memo an older yaw-mcp wrote", () => {
    // `{ at }` with no `latest` is the exact shape that starved global-npm
    // copies: it says "checked recently" without saying what the check found,
    // and honouring it would skip the staleness evaluation for another hour.
    writeFileSync(memo(), `${JSON.stringify({ at: Date.now() })}\n`);
    expect(readCheckMemo(memo())).toBeNull();
  });

  it("expires after the check interval, and ignores a future-dated, malformed or absent memo", () => {
    writeFileSync(memo(), JSON.stringify({ at: Date.now() - 61 * 60 * 1000, latest: "0.47.8" }));
    expect(readCheckMemo(memo())).toBeNull();
    // Stepped clock: an `at` an hour ahead is not evidence of a recent check.
    writeFileSync(memo(), JSON.stringify({ at: Date.now() + 60 * 60 * 1000, latest: "0.47.8" }));
    expect(readCheckMemo(memo())).toBeNull();
    writeFileSync(memo(), "{not json");
    expect(readCheckMemo(memo())).toBeNull();
    writeFileSync(memo(), JSON.stringify({ at: Date.now(), latest: 47 }));
    expect(readCheckMemo(memo())).toBeNull();
    expect(readCheckMemo(join(dir, "absent.json"))).toBeNull();
  });

  it("degrades to 'no memo' on valid JSON that is not a usable memo object, instead of throwing", () => {
    // A truncated or foreign write can leave a JSON scalar behind, and the
    // shape is judged OUTSIDE the read's try: reading `.at` off `null` there
    // would throw a TypeError out of the memo read into server startup, where
    // every other bad memo just means "do the work".
    const fallback = join(dir, "fallback-tmp");
    mkdirSync(fallback);
    const attempt = join(dir, "up.lock.attempt");
    for (const content of ["null", "42", '"0.47.8"', "[]", "true"]) {
      writeFileSync(memo(), content);
      expect(readCheckMemo(memo()), content).toBeNull();
      writeFileSync(attempt, content);
      expect(attemptedRecentlyAt(dir, "up.lock", "0.47.8", fallback), content).toBe(false);
    }
    // An object whose `at` is not a number has no age: it is no memo at all,
    // not one whose NaN age slips past both the expiry and the skew check.
    for (const at of ["now", String(Date.now()), null, true, {}]) {
      writeFileSync(memo(), JSON.stringify({ at, latest: "0.47.8" }));
      expect(readCheckMemo(memo()), `at=${JSON.stringify(at)}`).toBeNull();
    }
    writeFileSync(memo(), JSON.stringify({ latest: "0.47.8" }));
    expect(readCheckMemo(memo())).toBeNull();
  });

  /** How many times the descriptor the memo read opened on `path` was closed.
   *  Clear both mocks before the read under test: descriptor numbers are
   *  reused, so only calls made by that one read may be counted. */
  const closesOfMemoFd = (path: string): number => {
    const opened = mockOpenSync.mock.calls.findIndex(([p]) => p === path);
    expect(opened, "the memo was never opened").toBeGreaterThanOrEqual(0);
    const fd = mockOpenSync.mock.results[opened].value as number;
    return mockCloseSync.mock.calls.filter(([closed]) => closed === fd).length;
  };
  const clearFdMocks = (): void => {
    mockOpenSync.mockClear();
    mockCloseSync.mockClear();
  };

  it("closes the memo's descriptor when the content does not parse, as it does on a good read", () => {
    // A handle left open on the memo is what makes the NEXT publish's rename
    // fail EPERM/EBUSY on Windows -- so a rejected memo must not become one
    // this process can never replace.
    writeFileSync(memo(), "{not json");
    clearFdMocks();
    expect(readCheckMemo(memo())).toBeNull();
    expect(closesOfMemoFd(memo())).toBe(1);

    writeFileSync(memo(), JSON.stringify({ at: Date.now(), latest: "0.47.8" }));
    clearFdMocks();
    expect(readCheckMemo(memo())).toEqual({ latest: "0.47.8" });
    expect(closesOfMemoFd(memo())).toBe(1);
  });

  // The memos sit at computable names in a tmpdir that, on a shared POSIX
  // box, every local user can create files in. Another user's file there is
  // not this user's memo, whatever it says.
  describe("a memo this user did not write", () => {
    const realGetuid = Object.getOwnPropertyDescriptor(process, "getuid");

    afterEach(() => {
      if (realGetuid) Object.defineProperty(process, "getuid", realGetuid);
      else delete (process as { getuid?: unknown }).getuid;
    });

    /** Run as a uid that owns none of the files this test wrote. Stubbed
     *  rather than skipped off POSIX: Windows has no getuid at all and stat
     *  reports uid 0 there, so the stub exercises the same comparison. */
    const asAnotherUser = (owner: number): void => {
      Object.defineProperty(process, "getuid", { configurable: true, value: () => owner + 1 });
    };

    it("ignores a check memo owned by another uid -- a planted 'unreachable' cannot pin a stale version", () => {
      writeFileSync(memo(), JSON.stringify({ at: Date.now(), latest: null }));
      expect(readCheckMemo(memo())).toEqual({ latest: null });
      asAnotherUser(lstatSync(memo()).uid);
      expect(readCheckMemo(memo())).toBeNull();
    });

    it("closes the descriptor of a memo it rejects for its owner", () => {
      // The owner check returns from INSIDE the block that holds the
      // descriptor, before anything is read off it.
      writeFileSync(memo(), JSON.stringify({ at: Date.now(), latest: null }));
      asAnotherUser(lstatSync(memo()).uid);
      clearFdMocks();
      expect(readCheckMemo(memo())).toBeNull();
      expect(closesOfMemoFd(memo())).toBe(1);
    });

    it("ignores an attempt memo owned by another uid, in the prefix and in the fallback alike", () => {
      const fallback = join(dir, "fallback-tmp");
      mkdirSync(fallback);
      recordAttemptAt(dir, "up.lock", "0.47.8", fallback);
      recordAttemptAt(join(dir, "no-such-prefix"), "up.lock", "0.47.8", fallback);
      expect(attemptedRecentlyAt(dir, "up.lock", "0.47.8", fallback)).toBe(true);
      expect(attemptedRecentlyAt(join(dir, "no-such-prefix"), "up.lock", "0.47.8", fallback)).toBe(true);
      asAnotherUser(lstatSync(join(dir, "up.lock.attempt")).uid);
      expect(attemptedRecentlyAt(dir, "up.lock", "0.47.8", fallback)).toBe(false);
      expect(attemptedRecentlyAt(join(dir, "no-such-prefix"), "up.lock", "0.47.8", fallback)).toBe(false);
    });
  });

  describe("a transient win32 errno on the rename that publishes the memo", () => {
    // On Windows, renaming onto an existing memo fails EPERM (also EBUSY /
    // EACCES) while another process has it open -- a second pane reading it.
    // The errno is injected because nothing a test can arrange holds that
    // window open; the platform is pinned because the retry is win32-only and
    // reads process.platform at call time.
    const eperm = (): NodeJS.ErrnoException =>
      Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
    const onPlatform = <T>(platform: NodeJS.Platform, fn: () => T): T => {
      const original = Object.getOwnPropertyDescriptor(process, "platform");
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      try {
        return fn();
      } finally {
        if (original) Object.defineProperty(process, "platform", original);
      }
    };
    /** renameSync calls whose destination is `target`, ignoring any other. */
    const renamesOnto = (target: string): number => mockRenameSync.mock.calls.filter(([, to]) => to === target).length;
    const tmpSiblings = (): string[] => readdirSync(dir).filter((f) => f.includes(".tmp-"));

    beforeEach(() => {
      mockRenameSync.mockClear();
    });

    afterEach(() => {
      // Back to the wrapped real renameSync, dropping any unconsumed *Once.
      mockRenameSync.mockReset();
    });

    it("retries on win32 and lands the memo once the reader lets go", () => {
      writeCheckMemo(memo(), "0.47.7");
      mockRenameSync.mockClear();
      for (let i = 0; i < 2; i++) {
        mockRenameSync.mockImplementationOnce(() => {
          throw eperm();
        });
      }
      onPlatform("win32", () => writeCheckMemo(memo(), "0.47.8"));
      expect(renamesOnto(memo())).toBe(3);
      expect(readCheckMemo(memo())).toEqual({ latest: "0.47.8" });
      expect(tmpSiblings()).toEqual([]);
    });

    it("gives up after a bounded number of tries: sibling removed, error surfaced, target untouched", () => {
      const fallback = join(dir, "fallback-tmp");
      mkdirSync(fallback);
      const primary = join(dir, "up.lock.attempt");
      recordAttemptAt(dir, "up.lock", "0.47.7", fallback);
      const before = readFileSync(primary, "utf8");
      mockRenameSync.mockClear();
      const realRenameSync = mockRenameSync.getMockImplementation() as typeof renameSync;
      mockRenameSync.mockImplementation((from, to) => {
        if (to === primary) throw eperm();
        realRenameSync(from, to);
      });
      onPlatform("win32", () => recordAttemptAt(dir, "up.lock", "0.47.8", fallback));
      expect(renamesOnto(primary)).toBe(4);
      // Never written in place: the old memo is byte-for-byte what it was.
      expect(readFileSync(primary, "utf8")).toBe(before);
      expect(tmpSiblings()).toEqual([]);
      // The throw reached recordAttemptAt, which is what sends it to the fallback.
      expect(readdirSync(fallback)).toHaveLength(1);
      expect(attemptedRecentlyAt(dir, "up.lock", "0.47.8", fallback)).toBe(true);
    });

    it("does not retry off win32", () => {
      writeCheckMemo(memo(), "0.47.7");
      mockRenameSync.mockClear();
      mockRenameSync.mockImplementationOnce(() => {
        throw eperm();
      });
      onPlatform("linux", () => writeCheckMemo(memo(), "0.47.8"));
      expect(renamesOnto(memo())).toBe(1);
      expect(readCheckMemo(memo())).toEqual({ latest: "0.47.7" });
      expect(tmpSiblings()).toEqual([]);
    });
  });

  // Creating a symlink needs a privilege on Windows that CI runners and most
  // developer machines lack, so probe rather than assume.
  const symlinksAvailable = ((): boolean => {
    const probe = mkdtempSync(join(tmpdir(), "yaw-mcp-check-memo-probe-"));
    try {
      symlinkSync(join(probe, "target"), join(probe, "link"), "file");
      return true;
    } catch {
      return false;
    } finally {
      rmSync(probe, { recursive: true, force: true });
    }
  })();

  it.skipIf(!symlinksAvailable)("replaces a symlink planted at the memo path instead of writing through it", () => {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "precious\n");
    symlinkSync(victim, memo(), "file");
    writeCheckMemo(memo(), "0.47.8");
    expect(readFileSync(victim, "utf8")).toBe("precious\n");
    expect(lstatSync(memo()).isSymbolicLink()).toBe(false);
    expect(readCheckMemo(memo())).toEqual({ latest: "0.47.8" });

    // The attempt memo's two writes go the same way.
    const fallback = join(dir, "fallback-tmp");
    mkdirSync(fallback);
    symlinkSync(victim, join(dir, "up.lock.attempt"), "file");
    recordAttemptAt(dir, "up.lock", "0.47.8", fallback);
    expect(readFileSync(victim, "utf8")).toBe("precious\n");
    expect(attemptedRecentlyAt(dir, "up.lock", "0.47.8", fallback)).toBe(true);
    // No tmp sibling is left behind by either write.
    expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it.skipIf(!symlinksAvailable || process.platform === "win32")(
    "does not read a memo through a symlink (POSIX: O_NOFOLLOW)",
    () => {
      const real = join(dir, "real.json");
      writeFileSync(real, JSON.stringify({ at: Date.now(), latest: "0.47.8" }));
      symlinkSync(real, memo(), "file");
      expect(readCheckMemo(memo())).toBeNull();
    },
  );
});
