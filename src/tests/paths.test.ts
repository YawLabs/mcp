import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Confines the candidate probe to the synthetic trees a test created. OUTSIDE
// $HOME the walk is unbounded by design -- it runs to the filesystem root --
// so every test whose candidate is rejected otherwise climbed from tmpdir to
// the drive root against the REAL filesystem, stat-ing (and warning about)
// the developer's own ~/.yaw-mcp on every run: slow, and green or red
// depending on whose machine it ran on. With roots registered, anything
// outside them reports ENOENT, which is exactly what the walk sees on a box
// with nothing planted above the checkout. An empty root list disarms the
// sandbox, so the bounded describes below are untouched.
const sandbox = vi.hoisted(() => ({ roots: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const inSandbox = (p: string): boolean =>
    sandbox.roots.length === 0 || sandbox.roots.some((root) => p === root || p.startsWith(`${root}${sep}`));
  return {
    ...actual,
    stat: (async (target: unknown) => {
      const p = String(target);
      if (!inSandbox(p)) {
        throw Object.assign(new Error(`ENOENT: outside the test sandbox, stat '${p}'`), { code: "ENOENT" });
      }
      return actual.stat(p);
    }) as unknown as typeof actual.stat,
  };
});

import {
  ALLOW_UNOWNED_ENV,
  CONFIG_DIRNAME,
  cacheDir,
  findProjectConfigDir,
  GUIDE_FILENAME,
  guidePath,
  isUnderHome,
  normalizeForCompare,
  tildePath,
  userConfigDir,
} from "../paths.js";

describe("tildePath", () => {
  // POSIX-shaped fixtures resolve the same way on every host (win32 anchors
  // both sides on the current drive), so this group runs everywhere.
  it("renders a path under home as ~ plus the tail, in the separator asked for", () => {
    expect(tildePath("/home/u/.cursor/mcp.json", "/home/u", "/")).toBe("~/.cursor/mcp.json");
    expect(tildePath("/home/u/.cursor/mcp.json", "/home/u", "\\")).toBe("~\\.cursor\\mcp.json");
  });

  it("ignores a trailing separator on home and collapses dot segments", () => {
    expect(tildePath("/home/u/.cursor/mcp.json", "/home/u/", "/")).toBe("~/.cursor/mcp.json");
    expect(tildePath("/home/u/x/../.cursor/mcp.json", "/home/u", "/")).toBe("~/.cursor/mcp.json");
  });

  it("renders home itself as a bare ~", () => {
    expect(tildePath("/home/u", "/home/u", "/")).toBe("~");
  });

  it("leaves a SIBLING that only shares the prefix untouched", () => {
    expect(tildePath("/home/u-old/.cursor/mcp.json", "/home/u", "/")).toBe("/home/u-old/.cursor/mcp.json");
  });

  it("leaves a path outside home untouched", () => {
    expect(tildePath("/etc/x.json", "/home/u", "/")).toBe("/etc/x.json");
  });

  // path.resolve anchors a relative path on the cwd, and resolves an empty
  // home TO the cwd. The two guards that keep both out are only observable
  // where that anchor would match, so these fixtures sit there: a home above
  // the cwd, and a path under it. With a home like /home/u both pass with the
  // guards deleted.
  it("leaves a relative label untouched even when the cwd is under home", () => {
    expect(tildePath("(n/a)", dirname(process.cwd()), "/")).toBe("(n/a)");
  });

  it("leaves a path untouched when home is empty, even one under the cwd", () => {
    const underCwd = join(process.cwd(), "x.json");
    expect(tildePath(underCwd, "", "/")).toBe(underCwd);
  });

  it("treats a root home as already ending at a separator", () => {
    expect(tildePath("/etc/x.json", "/", "/")).toBe("~/etc/x.json");
  });

  describe.runIf(process.platform === "win32")("on win32", () => {
    it("matches a forward-slash home against a backslash path (Git Bash / CI USERPROFILE)", () => {
      expect(tildePath("C:\\Users\\x\\.cursor\\mcp.json", "C:/Users/x", "\\")).toBe("~\\.cursor\\mcp.json");
      expect(tildePath("C:/Users/x/.cursor/mcp.json", "C:\\Users\\x", "\\")).toBe("~\\.cursor\\mcp.json");
    });

    it("matches case-insensitively and keeps the tail's own spelling", () => {
      expect(tildePath("C:\\Users\\X\\.Cursor\\mcp.json", "c:\\users\\x", "\\")).toBe("~\\.Cursor\\mcp.json");
    });

    it("still refuses a sibling when the two spellings differ", () => {
      expect(tildePath("C:\\Users\\x-old\\.cursor\\mcp.json", "C:/Users/x", "\\")).toBe(
        "C:\\Users\\x-old\\.cursor\\mcp.json",
      );
    });
  });
});

describe("cacheDir", () => {
  const ORIG_PLATFORM = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: ORIG_PLATFORM });
    vi.unstubAllEnvs();
  });

  it("uses LOCALAPPDATA on Windows when set", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("LOCALAPPDATA", "C:\\Users\\test\\AppData\\Local");
    expect(cacheDir()).toMatch(/yaw-mcp[\\/]Cache$/);
    expect(cacheDir().startsWith("C:\\Users\\test\\AppData\\Local")).toBe(true);
  });

  it("falls back to homedir on Windows when LOCALAPPDATA missing", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    vi.stubEnv("LOCALAPPDATA", "");
    expect(cacheDir()).toMatch(/AppData[\\/]Local[\\/]yaw-mcp[\\/]Cache$/);
  });

  it("uses ~/Library/Caches on darwin", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(cacheDir()).toMatch(/Library[\\/]Caches[\\/]yaw-mcp$/);
  });

  it("honors XDG_CACHE_HOME on linux", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.stubEnv("XDG_CACHE_HOME", "/custom/cache");
    // path.join uses the host separator — tests run on Windows during
    // dev, Linux in CI — so match flexibly on "custom/cache/yaw-mcp".
    expect(cacheDir()).toMatch(/custom[\\/]cache[\\/]yaw-mcp$/);
  });

  it("falls back to ~/.cache on linux when XDG_CACHE_HOME is UNSET", () => {
    // `undefined` deletes the variable rather than blanking it -- the unset
    // case is a different branch input from the empty-string one below, and
    // stubbing both to "" (the previous shape) tested the same thing twice
    // and the unset case not at all.
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.stubEnv("XDG_CACHE_HOME", undefined);
    expect(process.env.XDG_CACHE_HOME).toBeUndefined();
    expect(cacheDir()).toBe(join(homedir(), ".cache", "yaw-mcp"));
  });

  it("ignores an EMPTY XDG_CACHE_HOME (set but blank)", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.stubEnv("XDG_CACHE_HOME", "");
    expect(cacheDir()).toBe(join(homedir(), ".cache", "yaw-mcp"));
  });
});

describe("userConfigDir", () => {
  it("returns <home>/.yaw-mcp", () => {
    expect(userConfigDir("/home/alice")).toMatch(/^[/\\]home[/\\]alice[/\\]\.yaw-mcp$/);
  });

  it("uses os.homedir() when no arg passed", () => {
    // The whole path, not just the tail: a suffix check passes for ANY
    // default home, hard-coded or empty, and the oam verdict cache, the
    // sidecar tree and state.json all hang off this default.
    expect(userConfigDir()).toBe(join(homedir(), CONFIG_DIRNAME));
  });
});

describe("guidePath", () => {
  it("returns <dir>/YAW-MCP.md", () => {
    expect(guidePath("/tmp/.yaw-mcp")).toMatch(/[/\\]\.yaw-mcp[/\\]YAW-MCP\.md$/);
  });

  it("uses the GUIDE_FILENAME constant", () => {
    expect(guidePath("/x")).toMatch(new RegExp(`${GUIDE_FILENAME.replace(".", "\\.")}$`));
  });
});

describe("isUnderHome case folding", () => {
  const ORIG_PLATFORM = process.platform;

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: ORIG_PLATFORM });
  });

  it("treats a case-variant spelling of $HOME as the same prefix on darwin", () => {
    // APFS/HFS+ default to case-insensitive, so /users/alice and
    // /Users/Alice are the same directory. Before the darwin fold this
    // returned false, which flipped findProjectConfigDir into the
    // unbounded outside-$HOME walk for a cwd genuinely under $HOME.
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(isUnderHome("/Users/Alice/project", "/users/alice")).toBe(true);
  });

  it("still rejects $HOME itself under darwin folding", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(isUnderHome("/Users/Alice", "/users/alice")).toBe(false);
  });

  it("still rejects a sibling of $HOME under darwin folding", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(isUnderHome("/users/bob/project", "/users/alice")).toBe(false);
  });

  // The three isUnderHome cases above stub the PLATFORM, but path.relative
  // keeps the HOST's flavour, and win32's relative folds case by itself --
  // on the Windows box that runs this suite they pass with the darwin fold
  // deleted. The fold is observable on any host one level down, in
  // normalizeForCompare, which reads the stubbed platform and nothing else.
  it("normalizeForCompare folds case on darwin", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(normalizeForCompare("/Users/Alice/Project")).toBe("/users/alice/project");
  });

  it("normalizeForCompare stays byte-exact on linux", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(normalizeForCompare("/Users/Alice/Project")).toBe("/Users/Alice/Project");
  });
});

describe("findProjectConfigDir", () => {
  let home: string;
  let root: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-paths-home-"));
    // Root of the synthetic project tree lives INSIDE `home` so the
    // walk-up terminates at the synthetic `home` boundary rather than
    // escaping past tmpdir into the real user dir — where a real
    // ~/.yaw-mcp/ on dev machines would otherwise get claimed as the
    // project config.
    root = mkdtempSync(join(home, "proj-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it("returns null when no .yaw-mcp/ exists anywhere up to home", async () => {
    const sub = join(root, "a", "b", "c");
    mkdirSync(sub, { recursive: true });
    expect(await findProjectConfigDir(sub, home)).toBeNull();
  });

  it("finds a .yaw-mcp/ at the starting directory", async () => {
    const cfgDir = join(root, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    // The walk runs on physical paths now, so compare against the
    // realpath — identical on Windows/Linux, but on macOS tmpdir sits
    // behind the /var -> /private/var symlink.
    expect(await findProjectConfigDir(root, home)).toBe(realpathSync(cfgDir));
  });

  it("walks up when started in a deep subdirectory", async () => {
    const cfgDir = join(root, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    const deep = join(root, "pkg", "src", "nested");
    mkdirSync(deep, { recursive: true });
    expect(await findProjectConfigDir(deep, home)).toBe(realpathSync(cfgDir));
  });

  it("stops BEFORE $HOME — a .yaw-mcp/ in home is NOT returned as a project dir", async () => {
    // .yaw-mcp/ lives at $HOME. That's the user-global scope, handled
    // separately by userConfigDir(). findProjectConfigDir must not
    // claim it, or the config loader would double-load the same file
    // as both project and user-global.
    mkdirSync(join(home, CONFIG_DIRNAME));
    const sub = join(home, "projects", "p1");
    mkdirSync(sub, { recursive: true });
    expect(await findProjectConfigDir(sub, home)).toBeNull();
  });

  it("descends into a directory whose NAME starts with '..'", async () => {
    // Regression: the walk-up bounded itself with `relative(home, dir)`
    // .startsWith(".."), which also matches a real directory named
    // `..config` (relative path "..config/app"). isUnderHome returned false
    // on the very first iteration, so no `.yaw-mcp/` anywhere below such a
    // directory was ever found. Only a literal ".." segment escapes $HOME.
    const project = join(home, "..config", "app");
    mkdirSync(project, { recursive: true });
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    const startFrom = join(project, "src");
    mkdirSync(startFrom);
    expect(await findProjectConfigDir(startFrom, home)).toBe(realpathSync(cfgDir));
  });

  it("skips a regular FILE named .yaw-mcp and keeps walking", async () => {
    // The probe used to be access(), which only proves the entry EXISTS: a
    // stray file named `.yaw-mcp` (a note, a `touch` typo, an editor swap
    // file) was returned as the project config dir, every later read under it
    // failed ENOTDIR, and because the walk stops at the first hit the real
    // `.yaw-mcp/` one level up never got a look.
    const cfgDir = join(root, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    const inner = join(root, "pkg");
    mkdirSync(inner);
    writeFileSync(join(inner, CONFIG_DIRNAME), "not a directory", "utf8");
    expect(await findProjectConfigDir(inner, home)).toBe(realpathSync(cfgDir));
  });

  it("prefers the nearest .yaw-mcp/ when multiple exist on the path", async () => {
    mkdirSync(join(root, CONFIG_DIRNAME));
    const innerProject = join(root, "apps", "web");
    mkdirSync(innerProject, { recursive: true });
    const innerCfg = join(innerProject, CONFIG_DIRNAME);
    mkdirSync(innerCfg);
    const startFrom = join(innerProject, "src");
    mkdirSync(startFrom);
    expect(await findProjectConfigDir(startFrom, home)).toBe(realpathSync(innerCfg));
  });

  it("returns null when the start dir IS $HOME (user-global scope, not a project)", async () => {
    // Relaxing the outside-$HOME bound must not turn $HOME itself into a
    // "project": its .yaw-mcp/ is the user-global scope (userConfigDir) and
    // returning it here would double-load it -- and the walk must not then
    // continue up past $HOME either.
    mkdirSync(join(home, CONFIG_DIRNAME));
    expect(await findProjectConfigDir(home, home)).toBeNull();
  });

  it("skips an under-$HOME project .yaw-mcp/ that is a symlink to the user-global dir", async () => {
    // ~/proj/.yaw-mcp -> ~/.yaw-mcp: the candidate RESOLVES to the
    // user-global scope, so returning it would double-load the same
    // files as both project and global -- the loader's dedupe compares
    // resolve() strings, not realpaths, so the aliasing must be caught
    // here. "junction" makes the link creatable without admin rights on
    // Windows; POSIX ignores the type argument.
    mkdirSync(join(home, CONFIG_DIRNAME));
    symlinkSync(join(home, CONFIG_DIRNAME), join(root, CONFIG_DIRNAME), "junction");
    expect(await findProjectConfigDir(root, home)).toBeNull();
  });
});

describe("findProjectConfigDir with a symlinked $HOME", () => {
  // /home -> /var/home style aliasing (Silverblue, NFS automounts): the
  // logical $HOME spelling differs from the physical cwd prefix, so a
  // lexical-only bound never matches. "junction" makes the link creatable
  // without admin rights on Windows; POSIX ignores the type argument.
  let physHome: string;
  let linkHome: string;

  beforeEach(() => {
    physHome = mkdtempSync(join(tmpdir(), "yaw-mcp-paths-phys-home-"));
    linkHome = `${physHome}-link`;
    symlinkSync(physHome, linkHome, "junction");
  });

  afterEach(() => {
    rmSync(linkHome, { recursive: true, force: true });
    rmSync(physHome, { recursive: true, force: true });
  });

  it("bounds the walk at the physical home when $HOME is spelled via the symlink", async () => {
    // Regression: the lexical bound computed boundedByHome=false (the
    // physical cwd is not textually under the symlinked $HOME), so the
    // outside-$HOME walk climbed into the physical home and returned the
    // user's own ~/.yaw-mcp as PROJECT config -- double-loading it and
    // tripping the project-trust probe on the user's own global file.
    mkdirSync(join(physHome, CONFIG_DIRNAME));
    const proj = join(physHome, "proj");
    mkdirSync(proj);
    expect(await findProjectConfigDir(proj, linkHome)).toBeNull();
  });

  it("still finds a project .yaw-mcp/ under the physical home when $HOME is the symlinked spelling", async () => {
    const proj = join(physHome, "proj");
    const cfgDir = join(proj, CONFIG_DIRNAME);
    mkdirSync(cfgDir, { recursive: true });
    expect(await findProjectConfigDir(proj, linkHome)).toBe(realpathSync(cfgDir));
  });

  it("resolves a symlink-spelled START against the physical home", async () => {
    // The converse skew: cwd arrives in the symlinked spelling while
    // $HOME is physical. The realpath'd start lands under home, so the
    // bounded walk applies and the project config is still found.
    const proj = join(physHome, "proj");
    const cfgDir = join(proj, CONFIG_DIRNAME);
    mkdirSync(cfgDir, { recursive: true });
    expect(await findProjectConfigDir(join(linkHome, "proj"), physHome)).toBe(realpathSync(cfgDir));
  });
});

describe("findProjectConfigDir outside $HOME", () => {
  // The project lives OUTSIDE the synthetic $HOME -- a sibling temp dir
  // stands in for a second drive (D:\proj), a container workspace, or an
  // /srv checkout. The old under-$HOME-only bound returned null before
  // probing a single directory, silently disabling project config, the
  // YAW-MCP.md guide, and project bundles for every such checkout. Every
  // test here creates the `.yaw-mcp/` INSIDE the synthetic project tree so
  // the walk finds it (or skips it) before escaping into the real
  // filesystem -- there is deliberately no "returns null with no config
  // anywhere" case, because that walk would run to the real root.
  let home: string;
  let project: string;
  const ORIG_GETEUID = Object.getOwnPropertyDescriptor(process, "geteuid");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-paths-home-"));
    project = mkdtempSync(join(tmpdir(), "yaw-mcp-paths-outside-"));
    // Arm the stat sandbox (see the mock at the top of this file): the walk
    // from `project` is unbounded, and only these two trees exist as far as
    // it is concerned.
    sandbox.roots = [realpathSync(home), realpathSync(project)];
  });

  afterEach(() => {
    sandbox.roots = [];
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    if (ORIG_GETEUID) Object.defineProperty(process, "geteuid", ORIG_GETEUID);
    else delete (process as { geteuid?: unknown }).geteuid;
    vi.unstubAllEnvs();
  });

  function stubGeteuid(uid: number): void {
    Object.defineProperty(process, "geteuid", { value: () => uid, configurable: true, writable: true });
  }

  // Simulates the win32 runtime shape, where process.geteuid does not
  // exist and ownership of an outside-$HOME candidate is unverifiable.
  function stubNoGeteuid(): void {
    Object.defineProperty(process, "geteuid", { value: undefined, configurable: true, writable: true });
  }

  it("finds a .yaw-mcp/ at the starting directory of a checkout outside $HOME", async () => {
    // geteuid is pinned to the uid stat actually reports for the
    // candidate: on POSIX runners that is this process's own uid; on
    // win32 (no native geteuid, stat reports uid 0) the stub makes the
    // same ownership gate pass deterministically. Also the accepting
    // companion to the uid-mismatch skip case below: proves the gate
    // compares ownership rather than rejecting everything outside $HOME.
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubGeteuid(statSync(cfgDir).uid);
    expect(await findProjectConfigDir(project, home)).toBe(realpathSync(cfgDir));
  });

  it("walks up within an outside-$HOME tree from a deep subdirectory", async () => {
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubGeteuid(statSync(cfgDir).uid);
    const deep = join(project, "pkg", "src", "nested");
    mkdirSync(deep, { recursive: true });
    expect(await findProjectConfigDir(deep, home)).toBe(realpathSync(cfgDir));
  });

  it("skips an outside-$HOME .yaw-mcp/ not owned by the current euid", async () => {
    // The trust boundary for the outside-$HOME walk: a planted `.yaw-mcp/`
    // owned by someone else must not be returned. Stubbing geteuid to a
    // sentinel uid nothing on this machine owns makes the mismatch
    // deterministic on every platform (Windows stat reports uid 0).
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubGeteuid(999_999_999);
    expect(await findProjectConfigDir(project, home)).toBeNull();
  });

  it("rejects an outside-$HOME .yaw-mcp/ when ownership is unverifiable (win32 model)", async () => {
    // With no geteuid there is no ownership check at all, and shared
    // Windows locations (UNC shares, Public-style dirs, non-system
    // volume roots) are often writable by any authenticated user -- a
    // planted `.yaw-mcp/` there must not be trusted by default.
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubNoGeteuid();
    vi.stubEnv(ALLOW_UNOWNED_ENV, "");
    expect(await findProjectConfigDir(project, home)).toBeNull();
  });

  it("honours the explicit env opt-in when ownership is unverifiable (win32 model)", async () => {
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubNoGeteuid();
    vi.stubEnv(ALLOW_UNOWNED_ENV, "1");
    expect(await findProjectConfigDir(project, home)).toBe(realpathSync(cfgDir));
  });

  it("reads the opt-in from the INJECTED env, not from process.env", async () => {
    // doctor and guide thread their own env into the walk so a synthetic run
    // can be probed. The gate used to read process.env regardless, which made
    // that injection a silent no-op -- and the tests above only passed because
    // they stub the real environment as well.
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubNoGeteuid();
    vi.stubEnv(ALLOW_UNOWNED_ENV, "");
    expect(await findProjectConfigDir(project, home, { [ALLOW_UNOWNED_ENV]: "1" })).toBe(realpathSync(cfgDir));
    vi.stubEnv(ALLOW_UNOWNED_ENV, "1");
    expect(await findProjectConfigDir(project, home, {})).toBeNull();
  });

  it("does not let the env opt-in bypass a real POSIX ownership mismatch", async () => {
    // The opt-in exists only for platforms with NO ownership probe; where
    // geteuid exists, a uid mismatch stays fatal regardless of the env.
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubGeteuid(999_999_999);
    vi.stubEnv(ALLOW_UNOWNED_ENV, "1");
    expect(await findProjectConfigDir(project, home)).toBeNull();
  });

  it("warns about the same untrusted candidate only once per process", async () => {
    // The walk runs on every config load, and three independent callers
    // (config-loader, guide.ts, local-bundles) each trigger one -- so a
    // per-walk warn meant a win32 checkout on a second drive logged the same
    // untrusted-dir line on every doctor / list / profile refresh. The SKIP
    // still happens every time (both calls return null); only the log line
    // is deduplicated.
    const cfgDir = join(project, CONFIG_DIRNAME);
    mkdirSync(cfgDir);
    stubGeteuid(999_999_999);
    // The logger resolves the level per call (YAW_MCP_LOG_LEVEL, else
    // LOG_LEVEL), so an operator running the suite with LOG_LEVEL=error
    // exported emitted zero lines here and failed the assertion below on an
    // environment setting that has nothing to do with the dedupe. Pin it, and
    // clear the variable that would win over the pin. (The describe's
    // afterEach unstubs.)
    vi.stubEnv("LOG_LEVEL", "warn");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    const written: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown): boolean => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await findProjectConfigDir(project, home)).toBeNull();
      expect(await findProjectConfigDir(project, home)).toBeNull();
    } finally {
      process.stderr.write = orig;
    }
    // Filter to THIS test's candidate. The dedupe set is module-level and the
    // walk can warn about other untrusted candidates in the same pass (the
    // user-global ~/.yaw-mcp among them), so counting every untrusted-dir line
    // on stderr made the assertion depend on which sibling tests had already
    // run and primed that set -- green in file order, red in isolation.
    // Parse rather than substring-match: the log line is JSON, so a win32
    // path arrives with its backslashes escaped.
    const target = realpathSync(cfgDir);
    const warns = written.filter(
      (line) =>
        line.includes("Skipping an untrusted .yaw-mcp/ dir outside $HOME") && JSON.parse(line).candidate === target,
    );
    expect(warns).toHaveLength(1);
  });

  it("skips an outside-$HOME .yaw-mcp/ that resolves to the user-global dir and keeps walking", async () => {
    // A symlink inside the project tree pointing at ~/.yaw-mcp must not be
    // claimed as PROJECT config (that would double-load the user-global
    // scope); the walk skips it and may still find a real config above.
    const globalCfg = join(home, CONFIG_DIRNAME);
    mkdirSync(globalCfg);
    const outerCfg = join(project, CONFIG_DIRNAME);
    mkdirSync(outerCfg);
    const inner = join(project, "sub");
    mkdirSync(inner);
    symlinkSync(globalCfg, join(inner, CONFIG_DIRNAME), "junction");
    stubGeteuid(statSync(outerCfg).uid);
    expect(await findProjectConfigDir(inner, home)).toBe(realpathSync(outerCfg));
  });
});
