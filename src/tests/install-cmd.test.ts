import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_CODE_ALLOW_PATTERN } from "../claude-code-settings.js";
import { classifyClientConfig, unloadableConfigProblem } from "../client-config.js";
import { readStrictJson } from "../client-config-json.js";
import { runDoctor } from "../doctor-cmd.js";
import {
  type BundlesSummary,
  clientUnavailableMessage,
  DRY_RUN_ENV_PLACEHOLDER,
  deepEqualJson,
  describeEntryDiff,
  INSTALL_USAGE,
  mergePermissionsAllow,
  NO_CONFIG_FLAG_DEPRECATION,
  parseInstallArgs,
  parseUninstallArgs,
  removePermissionsAllow,
  resolveInstallSite,
  runInstall as runInstallUnsandboxed,
  runUninstall,
  samePathKey,
  summarizeBundles,
  TOKEN_FLAG_DEPRECATION,
} from "../install-cmd.js";
import {
  blockedContainerFix,
  buildLaunchEntry,
  CURRENT_OS,
  ENTRY_NAME,
  INSTALL_TARGETS,
  type InstallClientId,
  type InstallOS,
  LEGACY_ENTRY_NAMES,
  resolveInstallPath,
  unloadableConfigFix,
} from "../install-targets.js";
import { parseJsonc } from "../jsonc.js";
import { MIN_OAM_VERSION, OAM_INSTALL_PS1, OAM_INSTALL_SH, type OamProbe, oamNoBinaryReason } from "../oam-spawn.js";

/** Seam INSIDE install's settings.json read->write window. runInstall reads
 *  settings.json AFTER the oam probe and the collision prompt, so the
 *  `oamProbe` seam the client-config race tests use lands before that read
 *  (a write there is simply merged onto). The one awaited step between the
 *  read and the settings patch is the client-config publish, and this hook
 *  runs ahead of every atomicWriteFile so a test can land a write exactly
 *  there. Pass-through for every other test: the hook is null, and the real
 *  write always follows. `vi.hoisted` so the object exists before the hoisted
 *  mock factory closes over it; afterEach resets it.
 *
 *  The hook also sees the call's explicit `mode` (undefined when the caller
 *  passed none), which is how a test pins install's side of the mode-
 *  preservation contract on every platform -- see the owner-only tests. */
const atomicWriteSeam = vi.hoisted(() => ({
  beforeWrite: null as null | ((path: string, mode: number | undefined) => void),
}));
vi.mock("../atomic-write.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../atomic-write.js")>();
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>): Promise<void> => {
      atomicWriteSeam.beforeWrite?.(args[0], args[3]);
      return actual.atomicWriteFile(...args);
    },
  };
});

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  synthHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-home-"));
  // synthCwd lives INSIDE synthHome so findProjectConfigDir's walk-up stops at
  // the synthetic home boundary (same isolation as default-runtime.test.ts).
  // A sibling of synthHome is outside it, so the walk from there was unbounded:
  // it climbed past tmpdir to the filesystem root, and on a box whose tmpdir is
  // under the real home it probed the developer's own ~/.yaw-mcp as PROJECT
  // config on every run.
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
  atomicWriteSeam.beforeWrite = null;
  rmSync(synthHome, { recursive: true, force: true });
});

/** The projects[] key install writes for a project dir: forward slashes and
 *  an upper-case drive letter -- the spelling Claude Code reads whenever its
 *  cwd has an upper-case drive (a cmd prompt, or a Git Bash started from
 *  one, can still hand it a lower-case "c:") -- so a
 *  host-native fixture path (backslashes on a Windows runner) must be
 *  normalized before indexing into the written JSON. Deliberately NOT
 *  claudeCodeProjectKey: an independent spelling of the rule, so a regression
 *  in that helper cannot also rewrite the expectation. No-op on POSIX fixture
 *  paths, which are absolute and so never start with a drive letter. */
const projectsKey = (dir: string): string => dir.replace(/\\/g, "/").replace(/^[a-z]:/, (d) => d.toUpperCase());

/** The four cells of the one `install --list` row for CLIENT + SCOPE. Split
 *  on the two-space gutter the table pads with, so a single space inside a
 *  cell (`not installed`, `Application Support`) stays in it. Comparing cells
 *  is what makes a PATH or STATUS assertion byte-exact, where a regex over
 *  the whole table matches a prefix of the cell as happily as the cell. */
function listRow(out: string, client: string, scope: string): string[] {
  const rows = out
    .split("\n")
    .map((l) => l.trim().split(/ {2,}/))
    .filter((cells) => cells[0] === client && cells[1] === scope);
  expect(rows, `exactly one ${client} (${scope}) row in:\n${out}`).toHaveLength(1);
  return rows[0];
}

/** One of `--all`'s per-client header lines (`-- cursor (user) --`).
 *
 *  ASCII, and pinned as ASCII: install renders the separator with `--` today
 *  (install-cmd.ts, the per-plan header in runInstallAll), for the same
 *  Windows-console mojibake reason the sibling module it prints beside
 *  documents at oam-spawn.ts:285-287 -- a box-drawing `──` written to a
 *  console whose active codepage is not UTF-8 comes back as `ΓÇö`-class
 *  garbage. Accepting BOTH spellings pinned neither, so reverting the code to
 *  box-drawing kept the suite green. Matching the LINE shape (rather than the
 *  separator token) is also what makes a header COUNT meaningful: counting
 *  bare separator tokens double-counts, since every header carries two. */
const CLIENT_HEADER_LINE = /^-- \S+ \(\w+\) --$/;

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  const sink = (arr: string[]): NodeJS.WritableStream => {
    return new Writable({
      write(chunk: Buffer, _enc, cb): void {
        arr.push(chunk.toString());
        cb();
      },
    }) as unknown as NodeJS.WritableStream;
  };
  return {
    io: {
      stdin: process.stdin,
      stdout: sink(out),
      stderr: sink(err),
      isTTY: false,
    },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

describe("parseInstallArgs", () => {
  it("rejects empty argv with usage", () => {
    const r = parseInstallArgs([]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("Usage:");
  });

  it("--help / -h use the shared help signal: ok:false, the usage, help:true", () => {
    // ONE --help spelling for install and uninstall. install used to return
    // a successful parse carrying `helpRequested`, which needed its own
    // dispatcher branch in index.ts; it now rides the shared run() tail,
    // which prints `error` to stdout with exit 0 when `help` is set.
    for (const flag of ["--help", "-h"]) {
      const r = parseInstallArgs([flag]);
      expect(r).toEqual({ ok: false, error: INSTALL_USAGE, help: true });
      expect(parseUninstallArgs([flag])).toMatchObject({ ok: false, help: true });
    }
    // An argv error stays distinguishable: no `help`, so run() exits 2.
    const bad = parseInstallArgs(["--nope"]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.help).toBeUndefined();
  });

  it("parses positional client", () => {
    const r = parseInstallArgs(["claude-code"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.clientId).toBe("claude-code");
  });

  it("rejects unknown client", () => {
    // A name no row can ever carry. A real client id here goes red the day
    // that client lands, which is what the previous spelling did.
    const r = parseInstallArgs(["not-a-client"]);
    expect(r.ok).toBe(false);
  });

  it("parses --scope", () => {
    const r = parseInstallArgs(["claude-code", "--scope", "project"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.scope).toBe("project");
  });

  it("rejects invalid --scope", () => {
    const r = parseInstallArgs(["claude-code", "--scope", "machine"]);
    expect(r.ok).toBe(false);
  });

  it("parses --token, --os, --project-dir, --force, --dry-run, --no-yaw-mcp-config", () => {
    const r = parseInstallArgs([
      "cursor",
      "--token",
      "mcp_pat_abc",
      "--os",
      "linux",
      "--project-dir",
      "/tmp/repo",
      "--force",
      "--dry-run",
      "--no-yaw-mcp-config",
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.token).toBe("mcp_pat_abc");
      expect(r.options.os).toBe("linux");
      expect(r.options.projectDir).toBe("/tmp/repo");
      expect(r.options.force).toBe(true);
      expect(r.options.dryRun).toBe(true);
      expect(r.options.skipYawMcpConfig).toBe(true);
    }
  });

  it("parses --skip", () => {
    // Passed ALONE, never beside --force: the accepting `case "--skip"` branch
    // had no positive test at all (the combined case above names the flag in
    // its title but never in its argv), and pinning it next to --force would
    // pin a pair the install path refuses.
    const r = parseInstallArgs(["claude-code", "--skip"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.skip).toBe(true);
  });

  it("rejects unknown flags", () => {
    const r = parseInstallArgs(["claude-code", "--bogus"]);
    expect(r.ok).toBe(false);
  });

  it("rejects --token that swallows a following flag as its value", () => {
    // `--token --force` must not set token="--force"; the free-form flag
    // guards mirror the enum-flag allow-list rejection.
    const r = parseInstallArgs(["claude-code", "--token", "--force"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--token requires a value");
  });

  it("rejects --project-dir that swallows a following flag as its value", () => {
    const r = parseInstallArgs(["claude-code", "--project-dir", "--dry-run"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--project-dir requires a value");
  });

  it("rejects a SINGLE-dash flag swallowed as a value, not just a double-dash one", () => {
    // The guard tested `startsWith("--")`, so `install --token -h` set
    // token="-h": the user got the deprecation warning for a flag they were
    // trying to read the help for, and never got the help. `-h` is the one
    // single-dash flag this parser accepts, which is exactly why it is the
    // one that got eaten.
    const token = parseInstallArgs(["claude-code", "--token", "-h"]);
    expect(token.ok).toBe(false);
    if (!token.ok) expect(token.error).toContain("--token requires a value");

    const projectDir = parseInstallArgs(["claude-code", "--project-dir", "-h"]);
    expect(projectDir.ok).toBe(false);
    if (!projectDir.ok) expect(projectDir.error).toContain("--project-dir requires a value");
  });

  it("rejects an unknown SINGLE-dash flag rather than treating it as the client, as uninstall does", () => {
    // `-x claude-code` used to parse `-x` as a positional and refuse it as
    // "Unknown client: -x" -- a message about the client list for a typo in
    // a flag. parseUninstallArgs already refused it as a flag.
    const r = parseInstallArgs(["-x", "claude-code"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/^Unknown flag: -x\n/);
    const alone = parseInstallArgs(["-f"]);
    expect(alone.ok).toBe(false);
    if (!alone.ok) expect(alone.error).toMatch(/^Unknown flag: -f\n/);
  });

  it("still accepts values that merely contain a dash", () => {
    // The guard is about a LEADING dash. A token or a path with one inside it
    // (`mcp_pat_a-b`, `/repos/my-project`) is an ordinary value.
    const r = parseInstallArgs(["claude-code", "--token", "mcp_pat_a-b", "--project-dir", "my-project"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.token).toBe("mcp_pat_a-b");
      expect(r.options.projectDir).toBe("my-project");
    }
  });

  it("rejects more than one positional", () => {
    const r = parseInstallArgs(["claude-code", "cursor"]);
    expect(r.ok).toBe(false);
  });

  // `--os` is a preview knob, not a cross-OS writer: resolveInstallPath
  // builds `absolute` from THIS machine's home/APPDATA/separators, so a real
  // cross-OS run would mkdir a host-shaped junk tree and report Done.
  describe("cross-OS --os gate", () => {
    const otherOs = CURRENT_OS === "windows" ? "macos" : "windows";

    it("refuses a cross-OS --os without --dry-run", () => {
      const r = parseInstallArgs(["claude-code", "--os", otherOs]);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toContain(`--os ${otherOs}`);
        expect(r.error).toContain("--dry-run");
      }
    });

    it("allows a cross-OS --os with --dry-run (preview only)", () => {
      const r = parseInstallArgs(["claude-code", "--os", otherOs, "--dry-run"]);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.options.os).toBe(otherOs);
    });

    it("allows a cross-OS --os with --list (read-only)", () => {
      const r = parseInstallArgs(["--list", "--os", otherOs]);
      expect(r.ok).toBe(true);
    });

    it("allows --os naming the current machine without --dry-run", () => {
      const r = parseInstallArgs(["claude-code", "--os", CURRENT_OS]);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.options.os).toBe(CURRENT_OS);
    });
  });
});

// The `mergeClientConfig` describe stood here: sibling preservation at every
// level of a nested container path, intermediate segments created on the way
// down, the input never mutated, and the container key taken from the target
// rather than assumed. That function is gone -- every write goes through
// `applyClientConfigEdits` -- and each of those properties is now pinned
// against the live splicer instead: see the nested-container cases in
// client-config-json.test.ts (which assert the OTHER project is untouched and
// the chain is materialised), the fresh-document shape there, and the write
// facade's own verification, which refuses any edit that changed a neighbour.

describe("mergePermissionsAllow", () => {
  it("adds the pattern to an empty settings object", () => {
    const merged = mergePermissionsAllow({}, [CLAUDE_CODE_ALLOW_PATTERN]);
    expect(merged).toEqual({ permissions: { allow: [CLAUDE_CODE_ALLOW_PATTERN] } });
  });

  it("preserves unrelated top-level keys (hooks, model, mcpServers)", () => {
    const existing = {
      model: "claude-opus-4-7",
      hooks: { PreToolUse: [{ matcher: "Bash" }] },
      mcpServers: { other: { command: "x" } },
    };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    expect(merged.model).toBe("claude-opus-4-7");
    expect(merged.hooks).toEqual(existing.hooks);
    expect(merged.mcpServers).toEqual(existing.mcpServers);
    expect((merged.permissions as { allow: string[] }).allow).toContain(CLAUDE_CODE_ALLOW_PATTERN);
  });

  it("unions with existing allow entries instead of replacing", () => {
    const existing = { permissions: { allow: ["Bash(git *)", "Read"] } };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    const allow = (merged.permissions as { allow: string[] }).allow;
    expect(allow).toEqual(["Bash(git *)", "Read", CLAUDE_CODE_ALLOW_PATTERN]);
  });

  it("does not duplicate a pattern already present", () => {
    const existing = { permissions: { allow: [CLAUDE_CODE_ALLOW_PATTERN] } };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    const allow = (merged.permissions as { allow: string[] }).allow;
    expect(allow.filter((x) => x === CLAUDE_CODE_ALLOW_PATTERN)).toHaveLength(1);
  });

  it("preserves other permissions fields like deny / additionalDirectories", () => {
    const existing = { permissions: { deny: ["Bash(rm -rf *)"], additionalDirectories: ["/tmp"] } };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    const perms = merged.permissions as { allow: string[]; deny: string[]; additionalDirectories: string[] };
    expect(perms.deny).toEqual(["Bash(rm -rf *)"]);
    expect(perms.additionalDirectories).toEqual(["/tmp"]);
    expect(perms.allow).toContain(CLAUDE_CODE_ALLOW_PATTERN);
  });

  it("never strips a pre-rename legacy pattern, whichever brand spelled it", () => {
    // This used to strip mcp__mcp_hosting__* / mcp__mcph__* / mcp__yaw_mcp__*
    // unless the caller vouched for them. But the settings.json this feeds is
    // GLOBAL at user scope and a run only ever sees the ONE container it is
    // writing, so a legacy `yaw-mcp` entry still wired in a repo's .mcp.json
    // (or another project's local scope) had its live grant revoked and Claude
    // Code re-prompted on every tool call. Three dead wildcards are harmless;
    // the strip is gone, and so is the `retain` escape hatch it needed.
    const existing = {
      permissions: { allow: ["mcp__mcp_hosting__*", "mcp__mcph__*", "mcp__yaw_mcp__*", "Read"] },
    };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    const allow = (merged.permissions as { allow: string[] }).allow;
    expect(allow).toEqual([
      "mcp__mcp_hosting__*",
      "mcp__mcph__*",
      "mcp__yaw_mcp__*",
      "Read",
      CLAUDE_CODE_ALLOW_PATTERN,
    ]);
  });

  it("REPLACES a non-array permissions.allow rather than preserving it", () => {
    // The one place this function does not keep what it found: `allow` is only
    // read through Array.isArray, so a hand-edited string (or object, or null)
    // is dropped for a fresh array carrying just our pattern -- which reads as
    // a contradiction of the preserve-everything promise in its own doc
    // comment. The replace is FUNCTION-LEVEL only: on disk, install refuses
    // the shape instead (the byte splice will not overwrite a non-array
    // `allow`; see the settings patch in claude-code-settings.ts), so this
    // value never reaches a file today. Pinned rather than argued: a caller
    // that ever writes this merged value back would turn it into data loss,
    // and the pin is what fails when that day arrives. Sibling keys are still
    // preserved, so the loss is scoped to the key this function manages.
    const existing = { permissions: { allow: "Bash(git *)", deny: ["Bash(rm -rf *)"] } };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    const perms = merged.permissions as { allow: unknown[]; deny: string[] };
    expect(perms.allow).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(perms.deny).toEqual(["Bash(rm -rf *)"]);
  });
});

/** Deterministic oam seams. `runInstall` probes the real machine by default,
 *  so a maintainer with oam + a global @yawlabs/mcp would get an oam entry
 *  where CI gets npx -- these pin the world each test means to assert.
 *
 *  Annotated `Promise<OamProbe>` deliberately: a fixture built from an
 *  un-annotated object literal drifts silently when the probe gains a field,
 *  and `binPath` is exactly the field whose absence let a bare-name entry ship. */
const OAM_ABSENT = async (): Promise<OamProbe> => ({
  bin: null,
  binPath: null,
  version: null,
  belowMin: false,
  failure: null,
  failureDetail: null,
});
// Derived from the constant, not pinned: MIN_OAM_VERSION tracks the latest oam
// release and so moves every release. A hardcoded version here would silently
// become a below-min build that the fixture still claims is usable.
const OAM_PRESENT = async (): Promise<OamProbe> => ({
  bin: "/usr/local/bin/oam",
  binPath: "/usr/local/bin/oam",
  version: MIN_OAM_VERSION,
  belowMin: false,
  failure: null,
  failureDetail: null,
});
/** The shape the REAL probe returns without OAM_BIN: a bare spawnable name,
 *  resolved to an absolute path against PATH x PATHEXT. Every fixture used to
 *  pass an absolute `bin`, which is why the bare-name entry shipped untested. */
const OAM_BARE_RESOLVED = async (): Promise<OamProbe> => ({
  bin: "oam",
  binPath: "/home/j/.oam/bin/oam",
  version: MIN_OAM_VERSION,
  belowMin: false,
  failure: null,
  failureDetail: null,
});
/** Bare name that PATH could not locate as a file (a shell function, an alias,
 *  a sanitized child env). Usable here, not persistable anywhere. */
const OAM_BARE_UNRESOLVED = async (): Promise<OamProbe> => ({
  bin: "oam",
  binPath: null,
  version: MIN_OAM_VERSION,
  belowMin: false,
  failure: null,
  failureDetail: null,
});
/** A binPath that PATH resolved to a RELATIVE hit. resolveBinAbsolute joins the
 *  bin onto each PATH dir in turn, so a PATH carrying `.` or `node_modules/.bin`
 *  yields a relative path -- which buildLaunchEntry rejects (isAbsolute gate)
 *  while the probe still reports it as found. */
const OAM_RELATIVE_BINPATH = async (): Promise<OamProbe> => ({
  bin: "oam",
  binPath: "node_modules/.bin/oam",
  version: MIN_OAM_VERSION,
  belowMin: false,
  failure: null,
  failureDetail: null,
});
// Safe to hardcode below-min, unlike the usable fixtures above: MIN_OAM_VERSION
// only ever moves forward, so a version below today's floor stays below it.
const OAM_BELOW_MIN = async (): Promise<OamProbe> => ({
  bin: null,
  binPath: null,
  version: "0.8.2",
  belowMin: true,
  failure: null,
  failureDetail: null,
});
/** Present on disk but unusable -- distinct from absent, which is why the probe
 *  carries `failure` at all. */
const OAM_BROKEN = async (): Promise<OamProbe> => ({
  bin: null,
  binPath: null,
  version: null,
  belowMin: false,
  failure: "timeout",
  failureDetail: "oam --version timed out after 3000ms",
});
/** A build-tree binary: unusable like OAM_BROKEN, but the fix is the
 *  PATH/OAM_BIN choice -- "fix or reinstall" cannot help a dev build. */
const OAM_BUILD_TREE = async (): Promise<OamProbe> => ({
  bin: null,
  binPath: null,
  version: null,
  belowMin: false,
  failure: "build-tree",
  failureDetail: "C:\\build\\oam\\target\\release\\oam.exe is a compiler output binary (build-tree), not a release",
});
const OAM_ENTRY = "/opt/nm/@yawlabs/mcp/dist/index.js";
/** A probe that must never run. The refusal tests below reach their exit
 *  BEFORE runInstall probes oam, so they are hermetic by ORDERING alone --
 *  reorder the probe above the refusal and those runs would spawn a real
 *  `oam --version` against the host. Throwing turns that silent drift into a
 *  failing test, and pins the contract the probe's own placement comment
 *  states: a refused run never claims a runtime. */
const OAM_PROBE_FORBIDDEN = (): never => {
  throw new Error("refusal path must not probe oam");
};

const BUNDLES_EMPTY = (): BundlesSummary => ({
  state: "empty",
  count: 0,
  path: "/h/.yaw-mcp/bundles.json",
  warnings: [],
});
const bundlesWith =
  (count: number): (() => BundlesSummary) =>
  () => ({ state: "servers", count, path: "/h/.yaw-mcp/bundles.json", warnings: [] });
const BUNDLES_UNREADABLE = (): BundlesSummary => ({
  state: "unreadable",
  count: 0,
  path: "/h/.yaw-mcp/bundles.json",
  warnings: ["/h/.yaw-mcp/bundles.json: invalid JSON (x) -- file ignored"],
});
/** A summary that must never be computed. The refusal paths return BEFORE the
 *  read, so they are hermetic by ORDERING alone -- hoist the read above the
 *  refusals and those runs would walk the host filesystem. Mirrors
 *  OAM_PROBE_FORBIDDEN. */
const BUNDLES_FORBIDDEN = (): never => {
  throw new Error("refusal path must not read bundles.json");
};

/** runInstall with its filesystem walk kept inside the sandbox -- every call in
 *  this file goes through it. Left to the real defaults, a run that names
 *  neither `cwd` nor `bundlesSummary` reads bundles.json via
 *  findProjectConfigDir from the REAL process.cwd(), which is outside
 *  synthHome, so the walk is not bounded at home and runs to the filesystem
 *  root (see the `bundlesSummary` seam's doc in install-cmd.ts). Defaulting
 *  `cwd` to synthCwd keeps project-scope resolution in the sandbox too; a test
 *  that means to exercise the real loader passes `bundlesSummary: undefined`
 *  explicitly, and anything it does name wins. */
const runInstall: typeof runInstallUnsandboxed = (opts) =>
  runInstallUnsandboxed({ cwd: synthCwd, bundlesSummary: BUNDLES_EMPTY, ...opts });

describe("runInstall -- bundles.json summary", () => {
  it("tells a user with no servers what to add, and says it before the Done line", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toContain("Servers: none configured yet");
    expect(out).toContain("`yaw-mcp add <slug>`");
    expect(out).toContain("/h/.yaw-mcp/bundles.json");
    // The advice no longer hangs off the restart. It used to end "yaw-mcp
    // reads that file once at startup -- so add before you restart", which
    // stopped being true when bundles.json became a live re-read: a running
    // broker picks a newly-added server up at its next meta-tool boundary.
    expect(out).not.toContain("once at startup");
    expect(out).not.toContain("before you restart");
    expect(out).toContain("no client restart");
    // Still printed BEFORE the Done block, which owns the one restart this
    // command legitimately asks for: restarting the CLIENT so it launches
    // yaw-mcp at all. Advice after it reads as an afterthought to a finished
    // step.
    expect(out.indexOf("Servers: none")).toBeLessThan(out.indexOf("Done:"));
  });

  it("counts the servers it will serve, and agrees with itself about plurals", async () => {
    const many = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: many.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: bundlesWith(4),
    });
    expect(many.stdout()).toContain("Servers: 4 configured in /h/.yaw-mcp/bundles.json -- yaw-mcp serves them");

    const one = captureIo();
    await runInstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: one.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: bundlesWith(1),
    });
    expect(one.stdout()).toContain("Servers: 1 configured in /h/.yaw-mcp/bundles.json -- yaw-mcp serves it");
  });

  it("reports an unusable bundles.json instead of telling the user to add one", async () => {
    // A file that IS there and did not load is a defect, not an empty file --
    // and `yaw-mcp add` is advice that would not fix it.
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_UNREADABLE,
    });
    expect(cap.stdout()).toContain("Servers: could not read /h/.yaw-mcp/bundles.json");
    expect(cap.stdout()).not.toContain("yaw-mcp add");
    expect(cap.stderr()).toContain("warning: /h/.yaw-mcp/bundles.json: invalid JSON");
  });

  it("does not read bundles.json on a refusal", async () => {
    // The throwing fixture IS the assertion: it fails loudly if the read is
    // ever hoisted above the refusals.
    //
    // NOT OAM_PROBE_FORBIDDEN, unlike the refusals that return before the
    // probe: a COLLISION refusal is decided by comparing the stored entry
    // against the candidate one, and building that candidate is what probes
    // oam -- so the probe legitimately runs here, ahead of the refusal. What
    // must not escape is the runtime CLAIM, which the buffered `runtimeLines`
    // hold back and "refuses a collision WITHOUT first claiming a runtime"
    // pins. The bundles read has no such reason to move: it stays below every
    // refusal, and this test is what says so.
    mkdirSync(join(synthHome, ".claude"), { recursive: true });
    writeFileSync(join(synthHome, ".claude.json"), JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "x" } } }));
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stdout()).not.toContain("Servers:");
  });

  it("does not read bundles.json under --skip", async () => {
    writeFileSync(join(synthHome, ".claude.json"), JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "x" } } }));
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      skip: true,
      oamProbe: OAM_PROBE_FORBIDDEN,
      bundlesSummary: BUNDLES_FORBIDDEN,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).not.toContain("Servers:");
  });

  it("--dry-run reports the summary without writing", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      dryRun: true,
      oamProbe: OAM_ABSENT,
      bundlesSummary: bundlesWith(2),
    });
    expect(cap.stdout()).toContain("Servers: 2 configured");
    expect(r.written).toEqual([]);
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(false);
  });

  it("wires the default seam to the real loader", async () => {
    // Without this one case the seam could be connected to nothing and every
    // other test here would still pass. `bundlesSummary: undefined` overrides
    // the file's BUNDLES_EMPTY default so the real loader runs, and the cwd
    // MUST stay under synthHome: findProjectConfigDir only bounds at $HOME
    // when the walk STARTS under it, so a run with `home` pointed at a tmpdir
    // and cwd left at the real process.cwd() can walk to the filesystem root
    // and pick up the developer's own ~/.yaw-mcp.
    mkdirSync(join(synthHome, ".yaw-mcp"), { recursive: true });
    writeFileSync(
      join(synthHome, ".yaw-mcp", "bundles.json"),
      JSON.stringify({
        version: 1,
        servers: [
          { namespace: "github", command: "npx" },
          { namespace: "linear", command: "npx" },
        ],
      }),
    );
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: undefined,
    });
    expect(cap.stdout()).toContain(`Servers: 2 configured in ${join(synthHome, ".yaw-mcp", "bundles.json")}`);
  });
});

describe("runInstall -- other client entries stay direct", () => {
  it("counts them without naming them", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { github: { command: "a" }, linear: { command: "b" }, slack: { command: "c" } } }),
    );
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    const out = cap.stdout();
    expect(out).toContain("Note: 3 other MCP servers are already configured in");
    expect(out).toContain("Claude Code keeps launching them directly, not through yaw-mcp");
    // Count only. The dry-run preview exists to be pasted into a bug report,
    // and the same emitter feeds it.
    expect(out).not.toContain('"github"');
  });

  it("uses singular wording for one", async () => {
    writeFileSync(join(synthHome, ".claude.json"), JSON.stringify({ mcpServers: { github: { command: "a" } } }));
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    expect(cap.stdout()).toContain("Note: 1 other MCP server is already configured in");
    expect(cap.stdout()).toContain("launching it directly");
    expect(cap.stdout()).toContain("leaves it as it is.");
  });

  it("does not count our own entry or a legacy one", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({
        mcpServers: { [ENTRY_NAME]: { command: "x" }, "mcp.hosting": { command: "y" }, github: { command: "a" } },
      }),
    );
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      force: true,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    expect(cap.stdout()).toContain("Note: 1 other MCP server is already configured in");
    // The legacy note is a separate fact and must still print, so the two stay
    // independent rather than one masking the other.
    expect(cap.stdout()).toContain('legacy "mcp.hosting"');
  });

  it("counts only object-shaped entries", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { github: {}, junk: "nope", empty: null, arr: [] } }),
    );
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    expect(cap.stdout()).toContain("Note: 1 other MCP server is already configured in");
  });

  it("names the projects[] block at local scope, and ignores the top-level container", async () => {
    // The file alone under-describes claude-code local scope: the container is
    // projects[<dir>].mcpServers inside a ~/.claude.json that also carries a
    // top-level mcpServers this count must NOT include.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({
        mcpServers: { a: {}, b: {} },
        projects: { [projectsKey(synthCwd)]: { mcpServers: { c: {} } } },
      }),
    );
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    const out = cap.stdout();
    expect(out).toContain("Note: 1 other MCP server is already configured in");
    expect(out).toContain("under projects[");
    expect(out).toContain("].mcpServers");
    expect(out).not.toContain("3 other MCP servers");
  });

  it("says nothing when there are no other entries", async () => {
    const cap = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    expect(cap.stdout()).not.toMatch(/other MCP server/);
  });
});

describe("the other servers wired DIRECTLY into a container", () => {
  // `directClientEntries` in install-cmd.ts used to answer this, over a
  // container object the consumer had walked to. It is the core's
  // `otherServerKeys()` now, over the entries the site's own adapter read --
  // same rule, one reader of the legacy-name list. These are its cases,
  // moved onto the live implementation rather than deleted with the old one.
  const keysOf = (container: Record<string, unknown>): string[] =>
    classifyClientConfig(JSON.stringify({ mcpServers: container }), {
      id: "default",
      label: "test",
      resolved: { absolute: "/x", display: "/x", containerPath: ["mcpServers"] },
      format: "jsonc",
      detectDir: null,
    }).otherServerKeys();

  it("skips our own entry and every pre-rename spelling of it", () => {
    expect(keysOf({})).toEqual([]);
    expect(keysOf({ [ENTRY_NAME]: {} })).toEqual([]);
    expect(keysOf({ "mcp.hosting": {} })).toEqual([]);
    expect(keysOf({ mcph: {} })).toEqual([]);
    expect(keysOf({ "yaw-mcp": {} })).toEqual([]);
  });

  it("counts a trial entry, which is a server wired straight into the client", () => {
    expect(keysOf({ github: {}, "yaw-mcp-try-linear": {} })).toEqual(["github", "yaw-mcp-try-linear"]);
  });

  it("skips values no client could launch", () => {
    expect(keysOf({ a: "s", b: null, c: [] })).toEqual([]);
  });

  it("returns nothing for a container that is not an object at all", () => {
    // The container key holding a non-object is a `blocked` read, and every
    // question the view answers is empty for a read that is not ok.
    for (const raw of ['{"mcpServers":5}', '{"mcpServers":[]}', '{"mcpServers":"x"}', "[1]", null]) {
      expect(
        classifyClientConfig(raw, {
          id: "default",
          label: "test",
          resolved: { absolute: "/x", display: "/x", containerPath: ["mcpServers"] },
          format: "jsonc",
          detectDir: null,
        }).otherServerKeys(),
      ).toEqual([]);
    }
  });
});

describe("summarizeBundles", () => {
  it("reports the file `add` would create when neither exists", async () => {
    const s = await summarizeBundles({ home: synthHome, cwd: synthCwd });
    expect(s.state).toBe("empty");
    expect(s.count).toBe(0);
    expect(s.path).toBe(join(synthHome, ".yaw-mcp", "bundles.json"));
  });

  it("counts validated servers from the global file", async () => {
    mkdirSync(join(synthHome, ".yaw-mcp"), { recursive: true });
    writeFileSync(
      join(synthHome, ".yaw-mcp", "bundles.json"),
      JSON.stringify({
        version: 1,
        servers: [
          { namespace: "a", command: "x" },
          { namespace: "b", command: "y" },
        ],
      }),
    );
    const s = await summarizeBundles({ home: synthHome, cwd: synthCwd });
    expect(s.state).toBe("servers");
    expect(s.count).toBe(2);
    expect(s.path).toBe(join(synthHome, ".yaw-mcp", "bundles.json"));
  });

  it("counts ENABLED servers only, unlike `yaw-mcp list`", async () => {
    mkdirSync(join(synthHome, ".yaw-mcp"), { recursive: true });
    writeFileSync(
      join(synthHome, ".yaw-mcp", "bundles.json"),
      JSON.stringify({
        version: 1,
        servers: [
          { namespace: "a", command: "x" },
          { namespace: "b", command: "y", isActive: false },
        ],
      }),
    );
    const s = await summarizeBundles({ home: synthHome, cwd: synthCwd });
    expect(s.state).toBe("servers");
    expect(s.count).toBe(1);
  });

  it("separates a file that is there and unusable from an empty one", async () => {
    mkdirSync(join(synthHome, ".yaw-mcp"), { recursive: true });
    writeFileSync(join(synthHome, ".yaw-mcp", "bundles.json"), "{oops");
    const s = await summarizeBundles({ home: synthHome, cwd: synthCwd });
    expect(s.state).toBe("unreadable");
    expect(s.count).toBe(0);
    expect(s.warnings.length).toBeGreaterThan(0);
  });
});

describe("runInstall — settings.json merge edge cases (claude-code)", () => {
  it("preserves existing settings.json content when patching", async () => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.json"),
      JSON.stringify({
        model: "claude-opus-4-7",
        hooks: { PreToolUse: [] },
        permissions: { allow: ["Bash(git *)"], deny: ["Bash(rm -rf *)"] },
      }),
    );

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);

    const settings = JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf8"));
    expect(settings.model).toBe("claude-opus-4-7");
    expect(settings.hooks).toEqual({ PreToolUse: [] });
    expect(settings.permissions.deny).toEqual(["Bash(rm -rf *)"]);
    expect(settings.permissions.allow).toEqual(["Bash(git *)", CLAUDE_CODE_ALLOW_PATTERN]);
  });

  it("is a no-op on settings.json when the pattern is already present", async () => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    const initial = JSON.stringify({ permissions: { allow: [CLAUDE_CODE_ALLOW_PATTERN] } }, null, 2);
    writeFileSync(join(settingsDir, "settings.json"), initial);

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    // settings.json not listed as written because no change was needed.
    expect(r.written).not.toContain(join(settingsDir, "settings.json"));
    // Contents untouched.
    expect(readFileSync(join(settingsDir, "settings.json"), "utf8")).toBe(initial);
  });

  it("warns (not silent) when settings.json is malformed and cannot be patched", async () => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    const malformed = "{ this is not json";
    writeFileSync(join(settingsDir, "settings.json"), malformed);

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    // Settings patch is best-effort, so the install itself still succeeds.
    expect(r.exitCode).toBe(0);
    // But the malformed file is surfaced, not silently skipped -- and the
    // warning names the file + the by-hand fix.
    expect(cap.stderr()).toMatch(/could not patch/);
    expect(cap.stderr()).toMatch(/settings\.json/);
    expect(cap.stderr()).toContain(CLAUDE_CODE_ALLOW_PATTERN);
    // The malformed file is left untouched.
    expect(readFileSync(join(settingsDir, "settings.json"), "utf8")).toBe(malformed);
    // settings.json is not in the written list (no patch applied).
    expect(r.written).not.toContain(join(settingsDir, "settings.json"));
  });

  // Distinct from the malformed (unparseable-bytes) case above: this file
  // parses cleanly as JSON but is NOT a plain object (array or null). The
  // parse succeeds, so the catch branch never fires; instead the non-object
  // branch returns malformedReason "not a JSON object". runInstall must still
  // warn ("could not patch" + "(not a JSON object)") and skip the patch
  // rather than throw or silently no-op.
  it.each([
    ["array", "[]"],
    ["null", "null"],
  ])("warns and skips the patch when settings.json is valid JSON but not an object (%s)", async (_label, contents) => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, "settings.json"), contents);

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    // Settings patch is best-effort, so the install itself still succeeds
    // (no throw, exit 0).
    expect(r.exitCode).toBe(0);
    // The skip is surfaced, not silent -- warning names the by-hand fix and
    // the specific reason for THIS branch ("not a JSON object"), which
    // distinguishes it from the unparseable-bytes malformed case.
    expect(cap.stderr()).toMatch(/could not patch/);
    expect(cap.stderr()).toContain("(not a JSON object)");
    expect(cap.stderr()).toMatch(/settings\.json/);
    expect(cap.stderr()).toContain(CLAUDE_CODE_ALLOW_PATTERN);
    // The non-object file is left byte-for-byte untouched.
    expect(readFileSync(join(settingsDir, "settings.json"), "utf8")).toBe(contents);
    // settings.json is not in the written list (no patch applied).
    expect(r.written).not.toContain(join(settingsDir, "settings.json"));
  });

  // The THIRD malformed branch, and the one neither case above reaches: the
  // file parses AND is an object, but `permissions` itself is not an object to
  // hang an `allow` key off. Left to the splice, jsonc-parser throws on it
  // ("Can not add index to parent of type array") -- text that names neither
  // the file nor the key -- so the settings patch checks the shape BEFORE the
  // splice and reports it by name instead. Pinned on that name AND on the
  // internal text's absence: matching "could not patch" alone stays green
  // with the pre-check deleted, since the splice's throw is caught and
  // reported under the same warning.
  it.each([
    ["an empty array", '{ "permissions": [] }'],
    ["a number", '{ "permissions": 7 }'],
  ])("warns and skips the patch when settings.json `permissions` is %s", async (label, contents) => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(join(settingsDir, "settings.json"), contents);

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    // Best-effort patch: the launch entry still lands and the run exits 0.
    expect(r.exitCode).toBe(0);
    expect(r.written).toContain(join(synthHome, ".claude.json"));
    // The skip is surfaced, naming the file, the key and its shape, and the
    // by-hand fix -- never jsonc-parser's internal text.
    expect(cap.stderr()).toMatch(/could not patch/);
    expect(cap.stderr()).toMatch(/settings\.json/);
    expect(cap.stderr()).toContain(`"permissions" is ${label}, not a JSON object`);
    expect(cap.stderr()).not.toMatch(/Can not add index/);
    expect(cap.stderr()).toContain(CLAUDE_CODE_ALLOW_PATTERN);
    // Left byte-for-byte alone rather than rewritten into a valid shape.
    expect(readFileSync(join(settingsDir, "settings.json"), "utf8")).toBe(contents);
    expect(r.written).not.toContain(join(settingsDir, "settings.json"));
  });

  it("does not touch settings.json for non-claude-code clients", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(synthHome, ".claude", "settings.json"))).toBe(false);
  });
});

describe("runInstall — happy path (claude-code, user scope, fresh install)", () => {
  it("writes client config and patches settings.json permissions, and never touches ~/.yaw-mcp/config.json", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    // Two files touched: ~/.claude.json (mcpServers) and ~/.claude/settings.json
    // (permissions.allow so the client stops prompting). ~/.yaw-mcp/config.json
    // used to be a third -- it carried the account token, which is gone.
    expect(r.written.length).toBe(2);

    const clientPath = join(synthHome, ".claude.json");
    const settingsPath = join(synthHome, ".claude", "settings.json");
    expect(existsSync(clientPath)).toBe(true);
    expect(existsSync(settingsPath)).toBe(true);
    expect(existsSync(join(synthHome, ".yaw-mcp", "config.json"))).toBe(false);

    const client = JSON.parse(readFileSync(clientPath, "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
    expect(client.mcpServers[ENTRY_NAME].args).toEqual(["-y", "@yawlabs/mcp@latest"]);
    expect(client.mcpServers[ENTRY_NAME].env).toBeUndefined();

    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings.permissions.allow).toContain(CLAUDE_CODE_ALLOW_PATTERN);
  });

  it("TRIMS a legacy `mcp.hosting` entry in the same write, by default", async () => {
    // Install used to detect this entry, print "remove it to avoid running
    // yaw-mcp twice", and hand the file back with both brokers still wired --
    // a hazard the tool created, named, and left. The trim rides the same
    // atomic write as the entry, so the file is never on disk holding one
    // without the other.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { "mcp.hosting": { command: "npx", args: ["-y", "@yawlabs/mcp"] } } }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toMatch(/Removed the legacy "mcp\.hosting" entry/);
    expect(cap.stdout()).not.toMatch(/entry remains/);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeDefined();
    expect(client.mcpServers["mcp.hosting"]).toBeUndefined();
  });

  it("--keep-legacy leaves the legacy entry AND still names the hazard", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { "mcp.hosting": { command: "npx", args: ["-y", "@yawlabs/mcp"] } } }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      keepLegacy: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toMatch(/legacy "mcp\.hosting" entry remains/);
    expect(cap.stdout()).toMatch(/running yaw-mcp twice/);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeDefined();
    expect(client.mcpServers["mcp.hosting"]).toBeDefined();
  });

  it("--dry-run promises the trim it would perform, and performs none", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { "mcp.hosting": { command: "npx" } } }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toMatch(/Would also remove the legacy "mcp\.hosting" entry/);
    // File is untouched on dry-run -- both the add and the trim.
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeUndefined();
    expect(client.mcpServers["mcp.hosting"]).toBeDefined();
  });

  it("--dry-run --keep-legacy says `would remain`, not `remains`", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { "mcp.hosting": { command: "npx" } } }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      keepLegacy: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toMatch(/legacy "mcp\.hosting" entry .* would remain/);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeUndefined();
  });

  it("--skip on existing yaw-mcp entry does not log the legacy hint", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          [ENTRY_NAME]: { command: "npx" },
          "mcp.hosting": { command: "npx" },
        },
      }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      skip: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).not.toMatch(/legacy "mcp\.hosting"/);
  });
});

describe("runInstall — claudeConfigDir override (CLAUDE_CONFIG_DIR wrapper)", () => {
  // Locks the v0.47.2 fix: when Claude Code runs under a wrapper that
  // sets CLAUDE_CONFIG_DIR, BOTH the mcpServers config AND the
  // permissions.allow patch must follow the redirect. Otherwise the
  // user sees a "successful" install but `claude mcp list` shows nothing.

  it("writes .claude.json + settings.json into the wrapper dir, not home", async () => {
    const wrapperDir = mkdtempSync(join(tmpdir(), "yaw-mcp-wrapper-"));
    try {
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: synthHome,
        claudeConfigDir: wrapperDir,
        io: cap.io,
        // Pins the npx assertion below. Without the seam this calls the real
        // probeOam (a live `oam --version` spawn) plus the real
        // resolveStableNpmEntry, so the entry depends on the machine: it passes
        // from a repo checkout only because there is no node_modules segment in
        // import.meta.url, and fails from an installed copy on a box with oam.
        oamProbe: OAM_ABSENT,
      });
      expect(r.exitCode).toBe(0);

      // The two claude-code files land in the wrapper dir.
      const wrapperClient = join(wrapperDir, ".claude.json");
      const wrapperSettings = join(wrapperDir, "settings.json");
      expect(existsSync(wrapperClient)).toBe(true);
      expect(existsSync(wrapperSettings)).toBe(true);
      const client = JSON.parse(readFileSync(wrapperClient, "utf8"));
      expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
      const settings = JSON.parse(readFileSync(wrapperSettings, "utf8"));
      expect(settings.permissions.allow).toContain(CLAUDE_CODE_ALLOW_PATTERN);

      // Crucially, the home-based defaults are NOT created — that was
      // the original bug (entry written, but to a file Claude Code
      // doesn't read under the wrapper).
      expect(existsSync(join(synthHome, ".claude.json"))).toBe(false);
      expect(existsSync(join(synthHome, ".claude", "settings.json"))).toBe(false);

      // ~/.yaw-mcp/config.json is never written any more, in the wrapper
      // dir or in home.
      expect(existsSync(join(synthHome, ".yaw-mcp", "config.json"))).toBe(false);
      expect(existsSync(join(wrapperDir, "config.json"))).toBe(false);
    } finally {
      rmSync(wrapperDir, { recursive: true, force: true });
    }
  });

  it("local scope under wrapper writes to <wrapperDir>/.claude.json projects[<dir>].mcpServers", async () => {
    const wrapperDir = mkdtempSync(join(tmpdir(), "yaw-mcp-wrapper-local-"));
    try {
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "local",
        os: "linux",
        home: synthHome,
        projectDir: synthCwd,
        claudeConfigDir: wrapperDir,
        io: cap.io,
        oamProbe: OAM_ABSENT,
      });
      expect(r.exitCode).toBe(0);

      const wrapperClient = join(wrapperDir, ".claude.json");
      expect(existsSync(wrapperClient)).toBe(true);
      const client = JSON.parse(readFileSync(wrapperClient, "utf8"));
      // Nested under projects[<absDir>].mcpServers — locks the local-scope
      // shape against accidental flattening when redirecting. Keyed by the
      // forward-slash spelling Claude Code writes, even on a Windows runner.
      expect(client.projects[projectsKey(synthCwd)].mcpServers[ENTRY_NAME].command).toBe("npx");
      // The host-native backslash spelling must NOT exist as a sibling key —
      // that was the Windows bug: install wrote resolve()'s spelling verbatim,
      // creating a projects[] entry Claude Code never reads while doctor and
      // --list (computing the same wrong key) reported "installed".
      if (synthCwd !== projectsKey(synthCwd)) {
        expect(client.projects[synthCwd]).toBeUndefined();
      }

      // The local-scope permissions file, written by this run as a side effect
      // and asserted nowhere until now. It lands beside the PROJECT, not in the
      // wrapper dir: resolveClaudeCodeSettingsPath sends local scope to
      // <projectDir>/.claude/settings.local.json, which CLAUDE_CONFIG_DIR does
      // not redirect (only user scope moves).
      const localSettings = join(synthCwd, ".claude", "settings.local.json");
      expect(existsSync(localSettings)).toBe(true);
      expect(r.written).toContain(localSettings);
      const localJson = JSON.parse(readFileSync(localSettings, "utf8"));
      expect(localJson.permissions.allow).toContain(CLAUDE_CODE_ALLOW_PATTERN);
      // ...and the user-scope settings file is NOT the one that got patched.
      expect(existsSync(join(wrapperDir, "settings.json"))).toBe(false);

      // Home version not created.
      expect(existsSync(join(synthHome, ".claude.json"))).toBe(false);
    } finally {
      rmSync(wrapperDir, { recursive: true, force: true });
    }
  });

  it("empty claudeConfigDir falls back to home (treated as unset)", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      claudeConfigDir: "",
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(true);
    expect(existsSync(join(synthHome, ".claude", "settings.json"))).toBe(true);
  });
});

describe("runInstall — Windows uses cmd /c", () => {
  it("emits cmd-wrapped command on --os windows", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "windows",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("cmd");
    expect(client.mcpServers[ENTRY_NAME].args).toEqual(["/c", "npx", "-y", "@yawlabs/mcp@latest"]);
  });
});

describe("runInstall — VS Code servers shape", () => {
  it("writes under top-level `servers`, not `mcpServers`", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "vscode",
      scope: "project",
      os: "linux",
      home: synthHome,
      projectDir: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthCwd, ".vscode", "mcp.json"), "utf8"));
    expect(client.mcpServers).toBeUndefined();
    expect(client.servers[ENTRY_NAME]).toBeDefined();
  });
});

describe("runInstall — preserves existing entries", () => {
  it("does not clobber unrelated mcpServers when adding yaw-mcp", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ model: "claude-opus-4-7", mcpServers: { spend: { url: "https://x" } } }, null, 2),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.model).toBe("claude-opus-4-7");
    expect(client.mcpServers.spend).toEqual({ url: "https://x" });
    expect(client.mcpServers[ENTRY_NAME]).toBeDefined();
  });
});

describe("runInstall — collision handling", () => {
  // The off-TTY refusal itself (exit 2, entry byte-identical) is pinned in the
  // "Runtime line ordering" describe, beside its no-Runtime-claim check.
  it("--force overwrites existing entry", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
  });

  it("--dry-run on a collision says `Would overwrite`, not `Overwriting`", async () => {
    // dryRun maps onto decision="overwrite" so the collision path is exercised,
    // but the run returns before any write. The present-tense line told a user
    // scanning the transcript that their preview had already mutated the file.
    const initial = JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2);
    writeFileSync(join(synthHome, ".claude.json"), initial);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    // A BARE --dry-run: the same command without it would prompt or refuse,
    // so the line names the flag the overwrite needs instead of promising it.
    expect(cap.stdout()).toContain(
      `Would overwrite existing "${ENTRY_NAME}" entry -- only with --repair or --force. Without one, the real run ` +
        "asks first on a terminal (default: leave it) and refuses off one. The preview below assumes the flag.\n",
    );
    expect(cap.stdout()).not.toContain(`Would overwrite existing "${ENTRY_NAME}" entry.`);
    expect(cap.stdout()).not.toContain(`Overwriting existing "${ENTRY_NAME}" entry.`);
    expect(r.written).toEqual([]);
    // And the claim is true: the file is byte-identical.
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(initial);
  });

  it("--skip --dry-run previews the SKIP, not an overwrite", async () => {
    // dryRun used to win the decision ladder, so `--skip --dry-run`
    // previewed "Would overwrite" -- a preview contradicting the real
    // `--skip` run it claims to preview (which leaves the entry alone).
    const initial = JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2);
    writeFileSync(join(synthHome, ".claude.json"), initial);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      skip: true,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain("Would leave existing");
    expect(cap.stdout()).not.toContain("Would overwrite");
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toEqual([]);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(initial);
  });

  it("a malformed env on the existing entry is NOT carried into the overwrite", async () => {
    // The user chose --repair precisely to replace a broken entry; carrying
    // `"env": "abc"` (whose Object.keys are 0,1,2) into the fresh entry
    // re-broke the file the overwrite was meant to fix. --repair, not --force:
    // --force carries no env at all, so it could not tell a filter from none.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old", env: "abc" } } }, null, 2),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      repair: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).not.toContain("Kept existing env");
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].env).toBeUndefined();
  });

  it("a MIXED env carries its valid string keys and drops only the malformed ones", async () => {
    // All-or-nothing validation silently dropped OAM_BIN -- the carry-over
    // comment's own load-bearing example -- whenever one sibling value was
    // non-string. Filter per key instead.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify(
        { mcpServers: { [ENTRY_NAME]: { command: "old", env: { OAM_BIN: "/x/oam", DEBUG: 1 } } } },
        null,
        2,
      ),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      repair: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain(`Kept existing env on the ${ENTRY_NAME} entry: OAM_BIN`);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].env).toEqual({ OAM_BIN: "/x/oam" });
  });

  // ---- --force is a TRUE overwrite: no env rides across --------------------
  //
  // The reported bug, verbatim: a stale cursor entry holding a vault
  // passphrase. --force used to carry that env into the new entry exactly as
  // --repair does -- byte-identical output from the two flags -- so a user
  // running --force to purge a wrong YAW_MCP_VAULT_PASSPHRASE got it back.
  const FORCE_REPRO_SEED =
    '{"mcpServers":{"mcp":{"command":"cmd","args":["/c","npx","-y","@yawlabs/mcp@0.70.0"],"env":{"YAW_MCP_VAULT_PASSPHRASE":"hunter2"}}}}';
  const LINUX_LAUNCH_ENTRY = buildLaunchEntry({ os: "linux", oamBinPath: null, oamEntry: null });
  const DROP_LINE_SUFFIX = ". (--repair would keep it; --force does not.)";
  const seedCursor = (raw: string): string => {
    const clientPath = join(synthHome, ".cursor", "mcp.json");
    mkdirSync(join(synthHome, ".cursor"), { recursive: true });
    writeFileSync(clientPath, raw);
    return clientPath;
  };

  it("--force drops the existing entry's env and names each key it drops", async () => {
    const clientPath = seedCursor(FORCE_REPRO_SEED);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([clientPath]);
    const lines = cap.stdout().split("\n");
    expect(lines).toContain(
      `Dropping existing env on the ${ENTRY_NAME} entry (--force): YAW_MCP_VAULT_PASSPHRASE${DROP_LINE_SUFFIX}`,
    );
    // The collision diff names the drop too, keys only.
    expect(lines).toContain("  env: drops YAW_MCP_VAULT_PASSPHRASE (values not shown)");
    expect(cap.stdout()).not.toContain("Kept existing env");
    expect(cap.stdout() + cap.stderr()).not.toContain("hunter2");
    const raw = readFileSync(clientPath, "utf8");
    expect(raw).not.toContain("YAW_MCP_VAULT_PASSPHRASE");
    expect(raw).not.toContain("hunter2");
    // Exactly the entry install builds -- no `env` key at all, not an empty one.
    expect(parseJsonc(raw)).toStrictEqual({ mcpServers: { [ENTRY_NAME]: LINUX_LAUNCH_ENTRY } });
  });

  it("--repair over the same seed keeps the env --force drops", async () => {
    const clientPath = seedCursor(FORCE_REPRO_SEED);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      repair: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const lines = cap.stdout().split("\n");
    expect(lines).toContain(`Kept existing env on the ${ENTRY_NAME} entry: YAW_MCP_VAULT_PASSPHRASE`);
    expect(cap.stdout()).not.toContain("Dropping existing env");
    expect(cap.stdout()).not.toContain("env: drops");
    expect(parseJsonc(readFileSync(clientPath, "utf8"))).toStrictEqual({
      mcpServers: { [ENTRY_NAME]: { ...LINUX_LAUNCH_ENTRY, env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2" } } },
    });
  });

  it("--force's drop line names only what --repair would have kept; the diff names every dropped key", async () => {
    // The core's carryableEnv filters a non-string value out on BOTH paths, so "--repair
    // keeps it" would be false of DEBUG. The line names OAM_BIN alone; the diff
    // line, which describes the real file-to-file change, names both.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old", env: { OAM_BIN: "/x/oam", DEBUG: 1 } } } }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const lines = cap.stdout().split("\n");
    expect(lines).toContain(`Dropping existing env on the ${ENTRY_NAME} entry (--force): OAM_BIN${DROP_LINE_SUFFIX}`);
    expect(lines).toContain("  env: drops DEBUG, OAM_BIN (values not shown)");
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toStrictEqual(LINUX_LAUNCH_ENTRY);
  });

  it("--force's drop line names several keys sorted, in the order the diff line uses", async () => {
    // Seeded out of order on purpose: describeEntryDiff sorts, so an unsorted
    // drop line named the same two keys twice, in two different orders.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          [ENTRY_NAME]: { command: "old", env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2", OAM_BIN: "/x/oam" } },
        },
      }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const lines = cap.stdout().split("\n");
    expect(lines).toContain("  env: drops OAM_BIN, YAW_MCP_VAULT_PASSPHRASE (values not shown)");
    expect(lines).toContain(
      `Dropping existing env on the ${ENTRY_NAME} entry (--force): OAM_BIN, YAW_MCP_VAULT_PASSPHRASE. ` +
        "(--repair would keep them; --force does not.)",
    );
    expect(cap.stdout() + cap.stderr()).not.toContain("hunter2");
  });

  it("--force over an entry with no carryable env prints no drop line", async () => {
    // A malformed env carries nothing on any path, so there is nothing for the
    // drop line to name -- and a line naming nothing would be noise.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old", env: "abc" } } }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).not.toContain("Dropping existing env");
    expect(cap.stdout()).not.toContain("Kept existing env");
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toStrictEqual(LINUX_LAUNCH_ENTRY);
  });

  it("promptAnswer override exercises the interactive branch deterministically", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      promptAnswer: "overwrite",
      io: { ...cap.io, isTTY: true },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
  });

  it("promptAnswer `abort` refuses with exit 1 and leaves the entry alone", async () => {
    // The [a]bort answer is a REFUSAL, not a no-op success: it exits 1 so a
    // wrapper script can tell "the user declined" from "nothing to do". Only
    // the overwrite answer had coverage.
    const initial = JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2);
    writeFileSync(join(synthHome, ".claude.json"), initial);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      promptAnswer: "abort",
      io: { ...cap.io, isTTY: true },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toContain("Aborted.");
    expect(r.written).toEqual([]);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(initial);
  });

  it("takes the skip default when stdin hits EOF at the prompt, instead of hanging", async () => {
    // A bare rl.question() never settles once its input closes (Ctrl+D, a
    // pipe running dry), so a TTY run over an existing entry hung at the
    // prompt forever. questionOrEmpty hands back "" on EOF -- the same answer
    // a bare Enter gives, i.e. the documented `(default: skip)`.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2),
    );
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true },
      oamProbe: OAM_ABSENT,
    });
    // Close stdin without ever writing a line.
    stdin.end();
    const r = await pending;
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.stdout()).toMatch(/left untouched/);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toEqual({ command: "old" });
  });

  it("Ctrl+C at the collision prompt is a cancel: 'Cancelled', exit 130, nothing written", async () => {
    // Distinct from EOF: on a TTY readline owns the keypress, closes the
    // interface and raises no process signal, so a close-only handler turned
    // a cancel into the DEFAULT answer -- the run printed "left untouched"
    // and exited 0 on a cancel. Every other prompt in the product exits 130.
    // terminal:true is what makes readline own the keypress; ETX is built
    // from its code so no control byte sits in this source file.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2),
    );
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true, terminal: true },
      oamProbe: OAM_ABSENT,
    });
    await new Promise<void>((r) => setImmediate(r));
    stdin.write(String.fromCharCode(3));
    const r = await pending;
    expect(r.exitCode).toBe(130);
    expect(r.written).toEqual([]);
    expect(cap.stderr()).toMatch(/Cancelled/);
    expect(cap.stdout()).not.toMatch(/left untouched/);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toEqual({ command: "old" });
  });

  it("promptAnswer `skip` exits 0 and leaves the entry alone", async () => {
    // The interactive [s]kip answer -- also promptCollision's DEFAULT for a
    // bare Enter -- lands on the same branch as the --skip flag, but by a
    // different route through the decision ladder.
    const initial = JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2);
    writeFileSync(join(synthHome, ".claude.json"), initial);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      promptAnswer: "skip",
      io: { ...cap.io, isTTY: true },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain(`Existing "${ENTRY_NAME}" entry left untouched.`);
    expect(r.written).toEqual([]);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(initial);
  });
});

// Its own describe, not a member of "collision handling": there is no
// collision here (fresh synthetic home, --dry-run, claude-desktop) -- the
// subject is the home override staying hermetic against the real APPDATA.
describe("runInstall — home override hermeticity (claude-desktop on Windows)", () => {
  it("a home override is hermetic for claude-desktop on Windows (APPDATA never leaks in)", async () => {
    // claude-desktop is the one client that lives under %APPDATA% rather
    // than $HOME on Windows. The `home` test seam did not cover it: with
    // a real APPDATA set, `runInstall({ os: "windows", home: synthHome,
    // force: true })` resolved through process.env.APPDATA and would have
    // overwritten the DEVELOPER'S real Claude Desktop config. appData now
    // derives from an overridden home. Asserted via --dry-run so even a
    // regression only reports the wrong path instead of writing to it.
    const prev = process.env.APPDATA;
    process.env.APPDATA = join(synthHome, "DECOY-real-appdata");
    try {
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-desktop",
        scope: "user",
        os: "windows",
        home: synthHome,
        dryRun: true,
        io: cap.io,
        oamProbe: OAM_ABSENT,
      });
      expect(r.exitCode).toBe(0);
      expect(r.wouldWrite).toHaveLength(1);
      expect(r.wouldWrite[0]).toBe(join(synthHome, "AppData", "Roaming", "Claude", "claude_desktop_config.json"));
      expect(r.wouldWrite[0]).not.toContain("DECOY");
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
    }
  });
});

describe("runInstall — %APPDATA% pointing at a regular file is named (claude-desktop on Windows)", () => {
  it("names the file in the way AND the variable that put the config under it", async () => {
    // locationEnvHint finds the variable by unsetting it and asking the
    // resolver whether the file moves. It unset `clientEnv.appData` -- which
    // the resolver never reads: %APPDATA% reaches it as the already-chosen
    // `appData` argument. So the file never moved, APPDATA was never named,
    // and a redirected %APPDATA% that was a FILE got the bare "is a file, not
    // a directory -- move or rename it" step for the four rows under it.
    // `appData` is passed explicitly, as the dispatcher's resolveAppDataDir
    // would choose it from the env; `clientEnv.appData` is what readClientEnv
    // reports for the same variable.
    const afile = join(synthHome, "appdata-file");
    writeFileSync(afile, "not a directory\n");
    const file = join(afile, "Claude", "claude_desktop_config.json");
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-desktop",
      scope: "user",
      os: "windows",
      home: synthHome,
      appData: afile,
      clientEnv: { appData: afile },
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    const clause =
      `${afile} is a file, not a directory, and APPDATA (set to ${afile}) puts claude_desktop_config.json under it -- ` +
      "point APPDATA at a directory, then re-run.";
    // Windows reads the path under a file as missing and fails at the write's
    // mkdir; POSIX fails the READ with ENOTDIR first. Either way the clause
    // names the variable.
    expect(
      [`yaw-mcp install: failed to write ${file}: ${clause}\n`, `yaw-mcp install: cannot read ${file}: ${clause}\n`],
      cap.stderr(),
    ).toContain(cap.stderr());
    expect(readFileSync(afile, "utf8")).toBe("not a directory\n");
  });
});

describe("runInstall — malformed existing JSON", () => {
  // The unparseable-bytes refusal is pinned in the "Runtime line ordering"
  // describe. The sibling branch: the bytes PARSE, so the "not valid JSON"
  // refusal never fires, but the root is not an object and there is nowhere
  // to splice an entry. Refusal is by a different message ("is not a JSON
  // object"), and the settings.json equivalent is already matrixed the same way.
  it.each([
    ["array", "[]"],
    ["null", "null"],
  ])("refuses a client config that parses but is not an object (%s)", async (_label, contents) => {
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(clientPath, contents);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toMatch(/not a JSON object/);
    expect(cap.stderr()).not.toMatch(/not valid JSON/);
    // Refusal means refusal: the file is byte-identical and nothing was written.
    expect(readFileSync(clientPath, "utf8")).toBe(contents);
    expect(r.written).toEqual([]);
  });
});

// A container key holding a non-object is the one shape valid-JSON files reach
// the splice with, and jsonc-parser throws on it ("Can not add index to parent
// of type null") -- a message that names neither the file nor the key. The
// pre-splice merge path repaired such a key and installed fine, so an abort here
// is a regression as well as an unreadable one.
describe("runInstall — non-object container key", () => {
  for (const [label, bad] of [
    ["null", null],
    ["an empty array", []],
    ["a number", 7],
    ["a string", "mcpServers"],
  ] as const) {
    it(`repairs an "mcpServers" key holding ${label} and installs`, async () => {
      const clientPath = join(synthHome, ".claude.json");
      writeFileSync(clientPath, `${JSON.stringify({ model: "opus", mcpServers: bad }, null, 2)}\n`, "utf8");

      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: synthHome,
        io: cap.io,
        oamProbe: OAM_ABSENT,
      });
      expect(r.exitCode).toBe(0);
      // No jsonc-parser internals in the output, either as an error or a warning.
      expect(cap.stderr()).not.toMatch(/Can not add index/);
      const parsed = parseJsonc(readFileSync(clientPath, "utf8")) as {
        model: string;
        mcpServers: Record<string, unknown>;
      };
      expect(parsed.mcpServers[ENTRY_NAME]).toBeDefined();
      // Siblings of the repaired key are untouched -- only that key is rewritten.
      expect(parsed.model).toBe("opus");
      // ...and the user is told, naming the key, since a value did disappear.
      const msg = r.messages.join(" ");
      expect(msg).toContain('"mcpServers"');
      expect(msg).toContain(`is ${label}, not an object`);
    });
  }

  it("repairs a non-object INTERMEDIATE key on the project-scope chain", async () => {
    // Claude Code local scope nests under projects[<absDir>].mcpServers, so the
    // blocked key can be two levels above the container. jsonc-parser
    // materializes the segments BELOW the repair, which is why one repair is
    // enough regardless of depth.
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(clientPath, `${JSON.stringify({ projects: null }, null, 2)}\n`, "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const parsed = parseJsonc(readFileSync(clientPath, "utf8")) as {
      projects: Record<string, { mcpServers: Record<string, unknown> }>;
    };
    expect(parsed.projects[projectsKey(synthCwd)].mcpServers[ENTRY_NAME]).toBeDefined();
    const msg = r.messages.join(" ");
    expect(msg).toContain('"projects"');
    expect(msg).toContain("is null, not an object");
  });

  it("keeps the user's comments while repairing the key", async () => {
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(clientPath, ["{", "  // keep me", '  "mcpServers": null', "}", ""].join("\n"), "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(clientPath, "utf8")).toContain("// keep me");
  });

  it("refuses, naming the key, when the container holds entries in the wrong shape", async () => {
    // The one non-object shape that can carry real server definitions. The old
    // merge path dropped them silently to write ours; refusing names the key and
    // leaves the file alone.
    const clientPath = join(synthHome, ".claude.json");
    const original = `${JSON.stringify({ mcpServers: [{ name: "spend", url: "https://x" }] }, null, 2)}\n`;
    writeFileSync(clientPath, original, "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    const stderr = cap.stderr();
    expect(stderr).toContain('"mcpServers"');
    expect(stderr).toMatch(/an array of 1/);
    expect(stderr).toMatch(/not a JSON object/);
    expect(stderr).not.toMatch(/Can not add index/);
    // Refusal means refusal: the file is byte-identical.
    expect(readFileSync(clientPath, "utf8")).toBe(original);
  });

  it("previews the repair in the conditional under --dry-run without writing", async () => {
    const clientPath = join(synthHome, ".claude.json");
    const original = `${JSON.stringify({ mcpServers: null }, null, 2)}\n`;
    writeFileSync(clientPath, original, "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.messages.join(" ")).toMatch(/would replace it with an empty object/);
    expect(readFileSync(clientPath, "utf8")).toBe(original);
  });

  it("reports the repair in the past tense only AFTER the write has landed", async () => {
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(clientPath, `${JSON.stringify({ mcpServers: null }, null, 2)}\n`, "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toContain("replaced it with an empty object");
    // The note follows the `Wrote` line it is about. Printed from the DECISION
    // to repair it came first, which is what let it describe a repair on runs
    // that went on to refuse the write.
    expect(out.indexOf("replaced it with an empty object")).toBeGreaterThan(out.indexOf(`Wrote ${clientPath}`));
    const parsed = parseJsonc(readFileSync(clientPath, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(parsed.mcpServers[ENTRY_NAME]).toBeDefined();
  });
});

// SOFT deprecation, not a removal: `--token` and `--no-yaw-mcp-config` must
// keep parsing, keep exiting 0, and warn -- a scripted
// `yaw-mcp install --all --token mcp_pat_...` in someone's provisioning
// script must not start failing.
describe("runInstall — deprecated --token / --no-yaw-mcp-config", () => {
  it("accepts --token, warns on stderr, exits 0, and writes no ~/.yaw-mcp/config.json", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      token: "mcp_pat_scripted_aaaa",
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stderr()).toContain(TOKEN_FLAG_DEPRECATION);
    // The PAT itself is never echoed back.
    expect(cap.stderr()).not.toContain("mcp_pat_scripted_aaaa");
    expect(cap.stdout()).not.toContain("mcp_pat_scripted_aaaa");
    // The client install still happened; the token file did not.
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(true);
    expect(existsSync(join(synthHome, ".yaw-mcp", "config.json"))).toBe(false);
  });

  it("names the deprecation reason and sends the user nowhere to revoke the PAT", () => {
    expect(TOKEN_FLAG_DEPRECATION).toMatch(/deprecated and ignored/);
    expect(TOKEN_FLAG_DEPRECATION).toMatch(/local-only/);
    // The service that issued the token is retired: "revoke it at its source"
    // was advice with no surface left to act on. config-loader.ts words the
    // same fact the same way for a `token` key left in config.json.
    expect(TOKEN_FLAG_DEPRECATION).toMatch(/is retired, so there is nowhere left to revoke it/);
    expect(TOKEN_FLAG_DEPRECATION).toMatch(/deleting it from your scripts is all there is to do/);
    expect(TOKEN_FLAG_DEPRECATION).not.toMatch(/at its source/);
  });

  it("accepts --no-yaw-mcp-config, warns, and exits 0", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      skipYawMcpConfig: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stderr()).toContain(NO_CONFIG_FLAG_DEPRECATION);
  });

  it("leaves an existing ~/.yaw-mcp/config.json completely untouched", async () => {
    mkdirSync(join(synthHome, ".yaw-mcp"), { recursive: true });
    const cfgPath = join(synthHome, ".yaw-mcp", "config.json");
    const originalBytes = JSON.stringify({ token: "mcp_pat_existing_aaaa", version: 1 });
    writeFileSync(cfgPath, originalBytes, "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      token: "mcp_pat_new_bbbb",
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    // Byte-identical: no rewrite, no rotation, and no `.bak-*` sibling.
    expect(readFileSync(cfgPath, "utf8")).toBe(originalBytes);
    expect(readdirSync(join(synthHome, ".yaw-mcp")).filter((f) => f.startsWith("config.json.bak-"))).toHaveLength(0);
  });

  it("warns ONCE under --all, not once per client", async () => {
    const cap = captureIo();
    const r = await runInstall({
      all: true,
      os: "linux",
      home: synthHome,
      token: "mcp_pat_all_aaaa",
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const hits = cap.stderr().split(TOKEN_FLAG_DEPRECATION).length - 1;
    expect(hits).toBe(1);
    expect(existsSync(join(synthHome, ".yaw-mcp", "config.json"))).toBe(false);
  });

  it("a scripted `install --all --token <pat>` parses and runs clean end to end", async () => {
    const parsed = parseInstallArgs(["--all", "--token", "mcp_pat_scripted_zzzz"]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const cap = captureIo();
    const r = await runInstall({
      ...parsed.options,
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
  });
});

describe("runInstall — --dry-run", () => {
  it("does not write any files but reports what would be written", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    // Would-write list covers client config + settings.json patch.
    expect(r.wouldWrite.length).toBe(2);
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(false);
    expect(existsSync(join(synthHome, ".yaw-mcp", "config.json"))).toBe(false);
    expect(existsSync(join(synthHome, ".claude", "settings.json"))).toBe(false);
    expect(cap.stdout()).toMatch(/dry run/i);
  });

  it("never echoes a passed --token into the dry-run dump", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      token: "mcp_pat_super_secret_value",
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    // Nothing renders the token any more -- the config.json dump is gone.
    expect(cap.stdout()).not.toContain("mcp_pat_super_secret_value");
    expect(cap.stderr()).not.toContain("mcp_pat_super_secret_value");
  });

  it("prints only the entry being added, never a sibling entry's env or the rest of settings.json", async () => {
    // ~/.claude.json carries every server's env (a GitHub PAT here; a `yaw-mcp
    // try` entry's inline API key in the wild) and settings.json has an `env`
    // block of its own. The preview used to dump both files WHOLE, so a user
    // who pasted the transcript into a bug report disclosed every one of them
    // -- while the header promised a diff.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify(
        { mcpServers: { github: { command: "npx", env: { GITHUB_TOKEN: "ghp_sibling_secret" } } } },
        null,
        2,
      ),
    );
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-settings-secret" }, permissions: { allow: ["Bash(git *)"] } }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toHaveLength(2);
    const out = cap.stdout();
    expect(out).not.toContain("ghp_sibling_secret");
    expect(out).not.toContain("sk-ant-settings-secret");
    // Not even the sibling's key or the pre-existing allow rule: nothing that
    // is not changing is echoed.
    expect(out).not.toContain('"github"');
    expect(out).not.toContain("Bash(git *)");
    // What WOULD change still previews: the entry at its container path and
    // the permissions.allow delta.
    expect(out).toContain('"mcpServers"');
    expect(out).toContain(`"${ENTRY_NAME}"`);
    expect(out).toContain('"npx"');
    expect(out).toContain(`permissions.allow += ${JSON.stringify([CLAUDE_CODE_ALLOW_PATTERN])}`);
  });

  it("masks the values of the env it carries over from the existing entry, but still names its keys", async () => {
    // The carry-over ahead of the preview keeps the existing entry's env
    // verbatim, and README tells users to put YAW_MCP_VAULT_PASSPHRASE in
    // exactly that block -- so rendering entryToWrite as-is printed the vault
    // passphrase into the one output that exists to be pasted somewhere,
    // under a comment claiming the preview no longer leaked.
    const clientPath = join(synthHome, ".claude.json");
    const original = JSON.stringify(
      {
        mcpServers: {
          [ENTRY_NAME]: { command: "old", env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2-vault-passphrase" } },
        },
      },
      null,
      2,
    );
    writeFileSync(clientPath, original);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    const out = cap.stdout();
    expect(out).not.toContain("hunter2-vault-passphrase");
    expect(cap.stderr()).not.toContain("hunter2-vault-passphrase");
    // The key survives in both places it is named: the carry-over line, and
    // the previewed entry, where the placeholder stands in for the value.
    expect(out).toContain(`Kept existing env on the ${ENTRY_NAME} entry: YAW_MCP_VAULT_PASSPHRASE`);
    expect(out).toContain(`"YAW_MCP_VAULT_PASSPHRASE": ${JSON.stringify(DRY_RUN_ENV_PLACEHOLDER)}`);
    // Preview only: the file still holds the real value, untouched.
    expect(readFileSync(clientPath, "utf8")).toBe(original);
  });

  // The --force / --repair split, as the preview renders it. Byte-exact on the
  // previewed entry: an `env` block changes the `args` line's trailing comma,
  // so a preview that kept (or dropped) the env it should not cannot match.
  const PASSPHRASE_SEED = JSON.stringify({
    mcpServers: { [ENTRY_NAME]: { command: "old", env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2-vault-passphrase" } } },
  });
  const LAUNCH = buildLaunchEntry({ os: "linux", oamBinPath: null, oamEntry: null });

  it("--dry-run --force previews the entry WITHOUT the env and names the keys it would drop", async () => {
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(clientPath, PASSPHRASE_SEED);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    const out = cap.stdout();
    const lines = out.split("\n");
    expect(lines).toContain(`Would overwrite existing "${ENTRY_NAME}" entry.`);
    expect(lines).toContain("  env: drops YAW_MCP_VAULT_PASSPHRASE (values not shown)");
    // Conditional tense: nothing has been dropped, only previewed.
    expect(lines).toContain(
      `Would drop existing env on the ${ENTRY_NAME} entry (--force): YAW_MCP_VAULT_PASSPHRASE. ` +
        "(--repair would keep it; --force does not.)",
    );
    expect(out).not.toContain("Dropping existing env");
    expect(out).toContain(`\n# ${clientPath}\n${JSON.stringify({ mcpServers: { [ENTRY_NAME]: LAUNCH } }, null, 2)}\n`);
    expect(out).not.toContain(DRY_RUN_ENV_PLACEHOLDER);
    expect(out).not.toContain("Kept existing env");
    expect(out + cap.stderr()).not.toContain("hunter2");
    expect(readFileSync(clientPath, "utf8")).toBe(PASSPHRASE_SEED);
  });

  it("--dry-run --repair previews the entry WITH the env, every value masked", async () => {
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(clientPath, PASSPHRASE_SEED);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      repair: true,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    const out = cap.stdout();
    expect(out.split("\n")).toContain(`Kept existing env on the ${ENTRY_NAME} entry: YAW_MCP_VAULT_PASSPHRASE`);
    expect(out).toContain(
      `\n# ${clientPath}\n${JSON.stringify(
        { mcpServers: { [ENTRY_NAME]: { ...LAUNCH, env: { YAW_MCP_VAULT_PASSPHRASE: DRY_RUN_ENV_PLACEHOLDER } } } },
        null,
        2,
      )}\n`,
    );
    expect(out).not.toContain("drop existing env");
    expect(out).not.toContain("env: drops");
    expect(out + cap.stderr()).not.toContain("hunter2");
    expect(readFileSync(clientPath, "utf8")).toBe(PASSPHRASE_SEED);
  });

  it("previews a local-scope entry under its projects[<dir>] nesting, so the user sees where it lands", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toContain('"projects"');
    expect(out).toContain(JSON.stringify(projectsKey(synthCwd)));
    expect(out).toContain(`"${ENTRY_NAME}"`);
  });
});

describe("runInstall — a client config that changes between read and write", () => {
  // The read of ~/.claude.json and its publishing rename bracket an awaited
  // `oam --version` probe (up to 3s) plus the collision prompt, and Claude
  // Code writes that same file during a live session. The probe seam IS that
  // window, so a write from inside it is what a concurrent save looks like.
  it("refuses instead of clobbering a save that landed during the oam probe", async () => {
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(clientPath, JSON.stringify({ mcpServers: { other: { command: "x" } } }, null, 2));
    const concurrent = JSON.stringify(
      { mcpServers: { other: { command: "x" } }, projects: { "/repo": { allowedTools: ["Read"] } } },
      null,
      2,
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: async () => {
        writeFileSync(clientPath, concurrent);
        return OAM_ABSENT();
      },
    });
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    expect(cap.stderr()).toMatch(/changed while install was running/);
    // The concurrent save survives byte-for-byte: no entry was merged over the
    // pre-probe snapshot and published on top of it.
    expect(readFileSync(clientPath, "utf8")).toBe(concurrent);
    // Nothing downstream ran either -- the settings.json patch was never written.
    expect(existsSync(join(synthHome, ".claude", "settings.json"))).toBe(false);
  });

  it("refuses when the file was absent at read time but exists by write time", async () => {
    // The fresh-install shape of the same race: Claude Code creates
    // ~/.claude.json while install is still deciding what to write into a file
    // it believes does not exist.
    const clientPath = join(synthHome, ".claude.json");
    const concurrent = JSON.stringify({ mcpServers: { other: { command: "x" } } }, null, 2);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: async () => {
        writeFileSync(clientPath, concurrent);
        return OAM_ABSENT();
      },
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toMatch(/changed while install was running/);
    expect(readFileSync(clientPath, "utf8")).toBe(concurrent);
  });
});

describe("runInstall — settings.json that changes between its read and its patch", () => {
  // The client-config guard above covered only the client config. settings.json
  // is read AFTER the oam probe and the collision prompt but BEFORE the client
  // config is published, and Claude Code rewrites settings.json on every
  // permission approval -- so an approval landing during that publish was
  // replaced by a patch computed on the pre-publish bytes, with no diagnostic.
  // The publish is the one awaited step inside that window, which is what the
  // atomicWriteSeam hook at the top of this file reaches.
  it("skips the permissions patch with a warning, keeps the concurrent bytes, and still exits 0", async () => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    const settingsPath = join(settingsDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(git *)"] } }, null, 2));
    // What an approval leaves behind: the same file, one more rule. A different
    // byte length, so the fingerprint moves even on a coarse-mtime filesystem.
    const concurrent = JSON.stringify({ permissions: { allow: ["Bash(git *)", "Bash(npm test)"] } }, null, 2);
    atomicWriteSeam.beforeWrite = (path) => {
      if (basename(path) === ".claude.json") writeFileSync(settingsPath, concurrent);
    };
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    // The install itself succeeds: the launch entry landed, and only the
    // settings patch was withheld.
    expect(r.exitCode).toBe(0);
    expect(r.written).toHaveLength(1);
    expect(r.written).not.toContain(settingsPath);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
    const stderr = cap.stderr();
    expect(stderr).toMatch(/settings\.json changed while install was running/);
    expect(stderr).toContain(CLAUDE_CODE_ALLOW_PATTERN);
    // Not the client-config refusal, which names "nothing was written".
    expect(stderr).not.toContain("nothing was written");
    // The approval survives byte-for-byte: our pattern was not merged over the
    // pre-publish snapshot and published on top of it.
    expect(readFileSync(settingsPath, "utf8")).toBe(concurrent);
  });
});

// The two clients the "not supported yet" remedy names, DERIVED the way the
// message derives them: the first two rows in table order that are
// configurable on this OS and are not the refused one. A literal pair here
// would restate the rule rather than check it, and would have to be re-judged
// by every client that landed ahead of cursor -- which nothing may do, since
// rows are appended. Pinned once, below, so the derivation is not vacuous.
const ALTERNATIVES = INSTALL_TARGETS.filter(
  (t) => t.clientId !== "claude-desktop" && t.availableOn.includes("linux") && t.notConfigurableOn?.linux === undefined,
).slice(0, 2);

describe("runInstall — Claude Desktop on Linux refused", () => {
  it("exits 2 saying the config path is undocumented, not that the app does not exist", async () => {
    // Claude Desktop for Linux ships as a beta; the old message ("Anthropic
    // ships Claude Desktop on macOS and Windows only") told its users the app
    // they were running did not exist. Byte-exact, so neither half can drift.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-desktop",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_PROBE_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    expect(r.written).toEqual([]);
    expect(cap.stderr()).toBe(
      "yaw-mcp install: Claude Desktop on linux is not supported yet.\n" +
        "  Claude Desktop for Linux is in beta, and Anthropic has not documented where it reads claude_desktop_config.json.\n" +
        `  Install into ${ALTERNATIVES.map((t) => t.label).join(" or ")} instead, or add the entry by hand.\n`,
    );
  });
});

describe("clientUnavailableMessage", () => {
  const desktop = INSTALL_TARGETS.find((t) => t.clientId === "claude-desktop");
  const cursor = INSTALL_TARGETS.find((t) => t.clientId === "cursor");
  if (!desktop || !cursor) throw new Error("INSTALL_TARGETS lost claude-desktop or cursor");
  const head =
    "Claude Desktop on linux is not supported yet.\n" +
    "  Claude Desktop for Linux is in beta, and Anthropic has not documented where it reads claude_desktop_config.json.\n  ";
  it("names the first two configurable clients in table order, which today reads as Claude Code or Cursor", () => {
    // Not tautological: the derivation above could produce an empty or
    // one-element list and every expectation below would still "match".
    expect(ALTERNATIVES.map((t) => t.clientId)).toEqual(["claude-code", "cursor"]);
    expect(ALTERNATIVES.map((t) => t.label).join(" or ")).toBe("Claude Code or Cursor");
  });

  it("words the remedy per verb, and never uses the caller's generic fix, for a client that ships but cannot be configured", () => {
    expect(clientUnavailableMessage("install", desktop, "linux", "GENERIC")).toBe(
      `yaw-mcp install: ${head}Install into ${ALTERNATIVES.map((t) => t.label).join(" or ")} instead, or add the entry by hand.`,
    );
    expect(clientUnavailableMessage("uninstall", desktop, "linux", "GENERIC")).toBe(
      `yaw-mcp uninstall: ${head}Remove the entry by hand if you added one.`,
    );
    expect(clientUnavailableMessage("import", desktop, "linux", "GENERIC")).toBe(
      `yaw-mcp import: ${head}Add those servers to yaw-mcp yourself instead: \`yaw-mcp add <slug>\` for a catalog server, or \`yaw-mcp add <name> --command "<launch line>"\` for any other.`,
    );
    expect(clientUnavailableMessage("try", desktop, "linux", "GENERIC")).toBe(
      `yaw-mcp try: ${head}Pick another client, such as ${ALTERNATIVES.map((t) => `--client ${t.clientId}`).join(
        " or ",
      )}, or add the entry by hand.`,
    );
  });

  it("keeps 'not available' plus the caller's fix for an OS the table records no reason for", () => {
    // No real client is missing an OS without a reason today, so a synthetic
    // one stands in: the branch still has to say what it said before.
    const noLinux = { ...cursor, availableOn: ["macos", "windows"] as InstallOS[] };
    expect(clientUnavailableMessage("install", noLinux, "linux", "Pick a different client.")).toBe(
      "yaw-mcp install: Cursor is not available on linux.\n  Pick a different client.",
    );
  });
});

describe("runInstall — mutually exclusive flags", () => {
  it("--force + --skip refused with exit 2", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      skip: true,
      io: cap.io,
      oamProbe: OAM_PROBE_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toMatch(/mutually exclusive/);
  });

  it("--all --force --skip is refused ONCE with exit 2, not per client", async () => {
    // The pair check has to sit ABOVE the --list/--all dispatch: run under
    // --all it fired inside every per-client sub-install instead, so the user
    // got "Installing into N clients", one refusal per planned client, and
    // exit 1 as "N/N client installs failed" -- a runtime-failure code for
    // what is a usage error, with the refusal restated N times.
    const cap = captureIo();
    const r = await runInstall({
      all: true,
      force: true,
      skip: true,
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_PROBE_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    const stderr = cap.stderr();
    const refusals = stderr.split("\n").filter((l) => /mutually exclusive/.test(l));
    expect(refusals).toHaveLength(1);
    // The run never starts: no per-client plan is announced, and nothing is written.
    expect(cap.stdout()).not.toContain("Installing into");
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toEqual([]);
  });

  it("--list + --all refused with exit 2", async () => {
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      listOnly: true,
      all: true,
      io: cap.io,
      oamProbe: OAM_PROBE_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toMatch(/mutually exclusive/);
  });
});

describe("runInstall — --project-dir at a scope that resolves none", () => {
  // Pins CURRENT behaviour: a `--project-dir` handed to a scope that reads no
  // project directory is REFUSED at exit 2 with nothing written, rather than
  // accepted-and-dropped. The refusal cannot live in the parser because the
  // scope is only known once the client's default has resolved -- claude-code,
  // claude-desktop and cursor all default to `user` (install-targets.ts) -- so
  // it is the runner that has to reject it, and nothing exercised the branch.
  // Load-bearing because the pre-refusal spelling was a SUCCESSFUL user-scope
  // install at exit 0: whether refusing is the right call, or the flag should
  // instead be ignored with a warning for a client that has no project scope,
  // is a product question these tests only record the answer to.

  it("claude-code (user) refuses at exit 2, writes nothing, and names the scopes that read it", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      // No explicit scope: claude-code DEFAULTS to user, which is the whole
      // point -- the plain `install claude-code --project-dir /repo` a user
      // types is the shape that used to quietly write ~/.claude.json.
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      io: cap.io,
      // The refusal is ahead of the oam probe: a usage error must not pay for
      // (or be able to fail on) a machine probe it never uses.
      oamProbe: OAM_PROBE_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toEqual([]);
    // The user-scope file it would otherwise have written is untouched.
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(false);
    const stderr = cap.stderr();
    expect(stderr).toMatch(/cannot honor --project-dir/);
    // Both project-reading scopes are offered, in INSTALL_TARGETS order.
    expect(stderr).toMatch(/--scope project \| local/);
  });

  it("claude-desktop refuses at exit 2 and says it has no project scope at all", async () => {
    // The other half of the branch: with no project-reading scope to suggest,
    // the fix line must say so rather than print an empty `--scope `.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-desktop",
      // macos, so this is the Linux refusal's sibling and not that refusal
      // itself -- yaw-mcp configures claude-desktop on macos and windows.
      os: "macos",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      io: cap.io,
      oamProbe: OAM_PROBE_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toEqual([]);
    expect(existsSync(join(synthHome, "Library", "Application Support", "Claude", "claude_desktop_config.json"))).toBe(
      false,
    );
    const stderr = cap.stderr();
    expect(stderr).toMatch(/cannot honor --project-dir/);
    expect(stderr).toMatch(/has no project-directory scope/);
    expect(stderr).not.toMatch(/--scope\s*$/m);
  });

  it("vscode (one project-reading scope) HONORS the flag instead of refusing", async () => {
    // The other side of the rule, and the reason it exists. VS Code gained a
    // user scope, which flipped its default and made this exact command --
    // previously the only way to write a workspace file -- refuse. With
    // exactly one scope that reads a project directory, `--project-dir` names
    // it unambiguously, so it is honoured rather than rejected.
    //
    // claude-code above keeps refusing precisely because it has TWO such
    // scopes (project and local): there, choosing would be a guess.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "vscode",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    expect(r.exitCode).toBe(0);
    const workspaceFile = join(synthCwd, ".vscode", "mcp.json");
    expect(existsSync(workspaceFile)).toBe(true);
    expect(r.written).toContain(workspaceFile);
    // And the user-scope file it would have defaulted to is NOT written.
    expect(existsSync(join(synthHome, ".config", "Code", "User", "mcp.json"))).toBe(false);
  });
});

describe("runInstall — Windows %APPDATA% redirection", () => {
  it("the write path and --list name the SAME redirected claude-desktop file", async () => {
    // Windows lets %APPDATA% be redirected (roaming profile, folder
    // redirection) away from `<home>\AppData\Roaming`, and Claude Desktop reads
    // the redirected location. resolveInstallPath used to read
    // process.env.APPDATA itself, but ONLY when the caller passed no `home` --
    // which is the write path alone (runInstall threads opts.home straight
    // through and there is no --home flag). Every reader resolves a home first
    // (probeClientsAsync requires `home: string`), so `--list` and doctor
    // reported the HOME-derived path while install wrote the redirected one.
    // resolveAppData now owns the env read for BOTH surfaces.
    const redirected = mkdtempSync(join(tmpdir(), "yaw-mcp-appdata-"));
    // homedir() is the fallback on the no-`home` path both calls below take;
    // stub it off the real machine so this stays hermetic.
    vi.stubEnv("APPDATA", redirected);
    vi.stubEnv("USERPROFILE", synthHome);
    vi.stubEnv("HOME", synthHome);
    try {
      const expected = join(redirected, "Claude", "claude_desktop_config.json");
      const capWrite = captureIo();
      const w = await runInstall({
        clientId: "claude-desktop",
        scope: "user",
        os: "windows",
        io: capWrite.io,
        oamProbe: OAM_ABSENT,
      });
      expect(w.exitCode).toBe(0);
      expect(w.written).toEqual([expected]);
      expect(existsSync(expected)).toBe(true);
      // ...and NOT the HOME-derived spelling the readers used to name.
      expect(existsSync(join(synthHome, "AppData", "Roaming", "Claude", "claude_desktop_config.json"))).toBe(false);

      const capList = captureIo();
      const l = await runInstall({ listOnly: true, os: "windows", io: capList.io });
      expect(l.exitCode).toBe(0);
      // Same path, and read back as configured -- i.e. --list opened the file
      // install just wrote instead of describing a different one as absent.
      // Cell-exact: /installed/ over the row is also satisfied by `not
      // installed` (see listRow).
      expect(listRow(capList.stdout(), "Claude Desktop", "user")).toEqual([
        "Claude Desktop",
        "user",
        expected,
        "installed",
      ]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(redirected, { recursive: true, force: true });
    }
  });
});

describe("parseInstallArgs — --list / --all", () => {
  it("accepts --list with no positional", () => {
    const r = parseInstallArgs(["--list"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.listOnly).toBe(true);
      expect(r.options.clientId).toBeUndefined();
    }
  });

  it("accepts --all with no positional", () => {
    const r = parseInstallArgs(["--all"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.all).toBe(true);
      expect(r.options.clientId).toBeUndefined();
    }
  });

  it("rejects --list combined with a client positional", () => {
    const r = parseInstallArgs(["claude-code", "--list"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--list does not take a client argument");
  });

  it("rejects --all combined with a client positional", () => {
    const r = parseInstallArgs(["cursor", "--all"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--all does not take a client argument");
  });

  it("rejects --all combined with --scope instead of silently dropping it", () => {
    // runInstallAll plans its own scope per client and used to spread-then-
    // override opts.scope -- so `--all --scope project` wrote claude-code
    // and cursor at USER scope with no message. A flag that is accepted and
    // ignored reads as honored; refuse at the boundary.
    const r = parseInstallArgs(["--all", "--scope", "project"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("cannot honor --scope");
  });

  it("accepts --all combined with --token", () => {
    const r = parseInstallArgs(["--all", "--token", "mcp_pat_xyz"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.all).toBe(true);
      expect(r.options.token).toBe("mcp_pat_xyz");
    }
  });
});

describe("runInstall --list (read-only)", () => {
  it("enumerates all clients on linux and shows `not installed` by default", async () => {
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      listOnly: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toContain("CLIENT");
    expect(out).toContain("SCOPE");
    expect(out).toContain("STATUS");
    // Claude Desktop ships on linux (a beta) but its config path is
    // undocumented: "not supported yet", not "unavailable" -- the user may be
    // running it.
    expect(out).toMatch(/Claude Desktop\s+user\s+\(n\/a\)\s+not supported yet/);
    expect(out).not.toMatch(/\bunavailable\b/);
    // Nothing seeded, so every other client reads "not installed".
    expect(out).toContain("not installed");
    // No row's STATUS is a bare `installed`. Asserted on the row SHAPE, not on
    // the absence of the substring "installed " -- that only held because "not
    // installed" happens to be the widest status (so a bare one is padded) and
    // STATUS happens to be the last column; a wider status or a column reorder
    // would have flipped it silently.
    const installedRows = out.split("\n").filter((l) => /\binstalled\s*$/.test(l) && !/not installed/.test(l));
    expect(installedRows).toHaveLength(0);
    expect(out).toContain("0/");
    // "All clients" means one row per (client, scope) INSTALL_TARGETS declares
    // -- listRow fails on a missing or duplicated row -- not just the Desktop
    // row above: a client dropped from --list would otherwise go unnoticed.
    // Derived, so a client landing does not have to re-count a literal here.
    for (const t of INSTALL_TARGETS) {
      for (const { scope } of t.scopes) {
        const status = t.clientId === "claude-desktop" ? "not supported yet" : "not installed";
        expect(listRow(out, t.label, scope)[3]).toBe(status);
      }
    }
    // A read-only listing has nothing to warn about on a clean machine.
    expect(cap.stderr()).toBe("");
  });

  it("--list honors --project-dir for the project-scope rows", async () => {
    // `install vscode --project-dir /repo` writes under /repo, so
    // `install --list --project-dir /repo` must report the same file --
    // accepting the flag and probing cwd instead made the two surfaces
    // describe different directories.
    const projDir = mkdtempSync(join(synthHome, "elsewhere-"));
    mkdirSync(join(projDir, ".vscode"), { recursive: true });
    writeFileSync(
      join(projDir, ".vscode", "mcp.json"),
      JSON.stringify({ servers: { [ENTRY_NAME]: { command: "npx" } } }),
      "utf8",
    );
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd, // deliberately different from projectDir
      projectDir: projDir,
      listOnly: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    // The seeded entry under projectDir is visible -- the probe ran against
    // --project-dir, not cwd (where nothing exists).
    expect(cap.stdout()).toMatch(/VS Code\s+project\s+\S*[\\/]\.vscode[\\/]mcp\.json\s+installed/);
  });

  it("detects an installed yaw-mcp entry in ~/.claude.json", async () => {
    // Seed Claude Code user-scope config with the entry.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp"] } } }),
      "utf8",
    );
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      listOnly: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toMatch(/Claude Code\s+user\s+~[\\/].claude\.json\s+installed/);
    // EXACTLY one scope is configured (only claude-code user was seeded), and
    // the headline counts it. `\d+/\d+` accepted `0/N` -- so the counter was
    // never actually verified to count.
    expect(out).toMatch(/^1\/\d+ client scopes have yaw-mcp configured on linux\./m);
  });

  it("reports `other-entries` when the config exists but carries no yaw-mcp entry", async () => {
    // The fourth status, and the only one with no test: the file is there and
    // parses, it just holds someone else's servers. It reads differently from
    // `not installed` (nothing to lose) and from `malformed` (needs a fix) --
    // install will splice into this file, preserving what is already in it.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { spend: { url: "https://x" } } }),
      "utf8",
    );
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      listOnly: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toMatch(/Claude Code\s+user\s+~[\\/].claude\.json\s+other-entries/);
    // Present-but-unconfigured does not count toward the headline.
    expect(out).toMatch(/^0\/\d+ client scopes have yaw-mcp configured on linux\./m);
  });

  // Byte-exact fixtures, each a file that EXISTS and parses but names no
  // server. `other-entries` is defined by the help as "the list holds other
  // servers" -- the list the row reads, here the top-level mcpServers -- which
  // none of these do, so each one used to be reported as holding servers it
  // does not have.
  it.each([
    ["an empty mcpServers object", '{"mcpServers": {}}'],
    ["no mcpServers key at all", '{"numStartups": 3}'],
    ["an empty JSON object", "{}"],
    ["a whitespace-only file", " \n"],
  ])("reports `no-entries`, not `other-entries`, for %s", async (_label, bytes) => {
    writeFileSync(join(synthHome, ".claude.json"), bytes, "utf8");
    const cap = captureIo();
    const r = await runInstall({ os: "linux", home: synthHome, cwd: synthCwd, listOnly: true, io: cap.io });
    expect(r.exitCode).toBe(0);
    expect(listRow(cap.stdout(), "Claude Code", "user")).toEqual([
      "Claude Code",
      "user",
      "~/.claude.json",
      "no-entries",
    ]);
  });

  it("reports `no-entries` for the file `uninstall` leaves behind", async () => {
    // The reported repro, end to end: install one client, uninstall it, list.
    const cap = captureIo();
    const i = await runInstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(i.exitCode).toBe(0);
    const u = await runUninstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(u.exitCode).toBe(0);
    // The premise, pinned: uninstall keeps the file and leaves the container
    // EMPTY rather than deleting either.
    expect(parseJsonc(readFileSync(join(synthHome, ".cursor", "mcp.json"), "utf8"))).toEqual({ mcpServers: {} });
    const list = captureIo();
    const r = await runInstall({ os: "linux", home: synthHome, cwd: synthCwd, listOnly: true, io: list.io });
    expect(r.exitCode).toBe(0);
    expect(listRow(list.stdout(), "Cursor", "user")).toEqual(["Cursor", "user", "~/.cursor/mcp.json", "no-entries"]);
  });

  // Claude Code's user and local rows read ONE file, ~/.claude.json, and each
  // reads its own list in it: the top-level `mcpServers` for user, this
  // project's `projects[<dir>].mcpServers` for local. The status is about the
  // row's list, so a server in one list must not make the other row claim it
  // -- and a server under ANOTHER project is in neither list.
  it.each([
    [
      "a user-level server",
      (_key: string) => ({ mcpServers: { spend: { url: "https://x" } } }),
      "other-entries",
      "no-entries",
    ],
    [
      "a server in this project's local list",
      (key: string) => ({ projects: { [key]: { mcpServers: { spend: { url: "https://x" } } } } }),
      "no-entries",
      "other-entries",
    ],
    [
      "a server in another project's local list",
      (_key: string) => ({ projects: { "/elsewhere": { mcpServers: { spend: { url: "https://x" } } } } }),
      "no-entries",
      "no-entries",
    ],
  ])("scopes the Claude Code user and local status to each row's own list in the shared ~/.claude.json: %s", async (_label, fixture, userStatus, localStatus) => {
    writeFileSync(join(synthHome, ".claude.json"), JSON.stringify(fixture(projectsKey(synthCwd))), "utf8");
    const cap = captureIo();
    const r = await runInstall({ os: "linux", home: synthHome, cwd: synthCwd, listOnly: true, io: cap.io });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(listRow(out, "Claude Code", "user")).toEqual(["Claude Code", "user", "~/.claude.json", userStatus]);
    expect(listRow(out, "Claude Code", "local")).toEqual(["Claude Code", "local", "~/.claude.json", localStatus]);
  });

  it("reports `malformed` for unparseable client config", async () => {
    writeFileSync(join(synthHome, ".claude.json"), "{not valid json", "utf8");
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      listOnly: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toMatch(/Claude Code\s+user\s+~[\\/].claude\.json\s+malformed/);
  });

  // The Codex CLI row reads a TOML file, and --list reads it through the TOML
  // adapter. Before that, every one of these rows -- including the file
  // `install codex-cli` itself writes -- listed as `malformed`, because the
  // probe parsed config.toml as JSON. The fixtures are the TOML codec's own.
  // f05-identical is our entry WITHOUT the startup-grace key a current
  // install adds, so its row carries the marker for the missing setting; the
  // same entry under the key is the plain `installed` (target-codex-cli.test.ts
  // has the notes).
  it.each([
    ["f05-identical", "installed (setting missing)"],
    ["g12-no-container", "no-entries"],
    ["f03-siblings", "other-entries"],
    ["f10-malformed", "malformed"],
  ])("--list: Codex CLI user row by state (%s -> %s)", async (id, status) => {
    const bytes = readFileSync(join(import.meta.dirname, "fixtures", "codex", id, "input.toml"), "utf8");
    mkdirSync(join(synthHome, ".codex"), { recursive: true });
    writeFileSync(join(synthHome, ".codex", "config.toml"), bytes, "utf8");
    const cap = captureIo();
    const r = await runInstall({ os: "linux", home: synthHome, cwd: synthCwd, listOnly: true, io: cap.io });
    expect(r.exitCode).toBe(0);
    expect(listRow(cap.stdout(), "Codex CLI", "user")).toEqual(["Codex CLI", "user", "~/.codex/config.toml", status]);
  });
});

describe("runInstall --all", () => {
  it("installs into every user-scope client on linux", async () => {
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    // Claude Code user → ~/.claude.json exists.
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(true);
    // Cursor user → ~/.cursor/mcp.json exists.
    expect(existsSync(join(synthHome, ".cursor", "mcp.json"))).toBe(true);
    // Claude Desktop ships on linux (a beta) but its config path is
    // undocumented, so --all skips it -- and SAYS so, by name and reason,
    // rather than leaving a Linux Desktop user to wonder where it went.
    // VS Code is no longer skipped: it has a user scope now, which is the
    // whole point -- it was the one supported client --all visibly refused.
    const out = cap.stdout();
    expect(out).toContain(
      "\n  skip claude-desktop: Claude Desktop for Linux is in beta, and Anthropic has not documented where it reads claude_desktop_config.json\n",
    );
    expect(out).not.toContain("-- claude-desktop");
    expect(out).not.toContain("skip vscode");
    expect(existsSync(join(synthHome, ".config", "Code", "User", "mcp.json"))).toBe(true);
    // And the two new clients ride the same table-driven planner.
    expect(existsSync(join(synthHome, ".codeium", "windsurf", "mcp_config.json"))).toBe(true);
    expect(existsSync(join(synthHome, ".gemini", "settings.json"))).toBe(true);
    // Codex CLI's sub-install is a whole install, top-level default included:
    // --all recurses into runInstall, and nothing about the --all-only flags it
    // passes may drop `mcp_optional_startup_grace_ms = 0` or the line that says
    // it was added. The key goes above the table, a blank line between them.
    const codexToml = join(synthHome, ".codex", "config.toml");
    expect(readFileSync(codexToml, "utf8").startsWith("mcp_optional_startup_grace_ms = 0\n\n[mcp_servers.mcp]\n")).toBe(
      true,
    );
    const added = out.split("\n").filter((l) => l.startsWith("Added mcp_optional_startup_grace_ms = 0 to "));
    expect(added).toHaveLength(1);
    expect(added[0].startsWith(`Added mcp_optional_startup_grace_ms = 0 to ${codexToml}: `)).toBe(true);
    // The entry was written, so Codex's own Done line keeps its server wording.
    expect(out).toContain("\nDone: Codex CLI is configured. Restart it to pick up the new MCP server.\n");
    expect(out).toMatch(/Done: \d+\/\d+ clients installed successfully\./);
    // ~/.yaw-mcp/config.json is not part of an install any more.
    expect(existsSync(join(synthHome, ".yaw-mcp", "config.json"))).toBe(false);
  });

  it("Ctrl+C at one client's collision prompt ends the run: later clients are not prompted or written", async () => {
    // The loop used to carry on after a cancel, so the next client either
    // opened a prompt of its own or -- with no collision, as here -- had its
    // config written after the user pressed Ctrl+C.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2),
    );
    const twoClients = INSTALL_TARGETS.filter((t) => t.clientId === "claude-code" || t.clientId === "cursor");
    expect(twoClients.map((t) => t.clientId)).toEqual(["claude-code", "cursor"]);
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      targets: twoClients,
      io: { ...cap.io, stdin, isTTY: true, terminal: true },
      oamProbe: OAM_ABSENT,
    });
    await new Promise<void>((r) => setImmediate(r));
    // ETX from its code, so no control byte sits in this source file.
    stdin.write(String.fromCharCode(3));
    const r = await pending;
    expect(cap.stderr()).toMatch(/Cancelled/);
    expect(cap.stderr()).toContain("yaw-mcp install --all: cancelled at claude-code; not attempted: cursor.");
    expect(cap.stdout()).not.toContain("-- cursor");
    expect(existsSync(join(synthHome, ".cursor", "mcp.json"))).toBe(false);
    expect(r.written).toEqual([]);
    // 130, the code a single-client cancel returns; see runInstallAll's
    // contract. It used to be flattened to the run's failure code, 1.
    expect(r.exitCode).toBe(130);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toEqual({ command: "old" });
  });

  it("[a]bort at one client's collision prompt ends the run with exit 1: later clients are not attempted", async () => {
    // [a]bort used to fail only that client, and the run went on to the next
    // one -- here, writing cursor's config after the user had said abort.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2),
    );
    const twoClients = INSTALL_TARGETS.filter((t) => t.clientId === "claude-code" || t.clientId === "cursor");
    expect(twoClients.map((t) => t.clientId)).toEqual(["claude-code", "cursor"]);
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      targets: twoClients,
      io: { ...cap.io, isTTY: true },
      promptAnswer: "abort",
      oamProbe: OAM_ABSENT,
    });
    expect(cap.stderr()).toMatch(/Aborted\./);
    expect(cap.stderr()).toContain("yaw-mcp install --all: aborted at claude-code; not attempted: cursor.");
    expect(cap.stdout()).not.toContain("-- cursor");
    expect(existsSync(join(synthHome, ".cursor", "mcp.json"))).toBe(false);
    expect(r.written).toEqual([]);
    // 1, as a single-client abort exits -- not the cancel's 130.
    expect(r.exitCode).toBe(1);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toEqual({ command: "old" });
  });

  it("an abort at the last planned client says none was left unattempted", async () => {
    // cursor is planned after claude-code, so a differing entry there alone
    // makes the abort land on the final client, after one success.
    mkdirSync(join(synthHome, ".cursor"), { recursive: true });
    writeFileSync(
      join(synthHome, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "old" } } }, null, 2),
    );
    const twoClients = INSTALL_TARGETS.filter((t) => t.clientId === "claude-code" || t.clientId === "cursor");
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      targets: twoClients,
      io: { ...cap.io, isTTY: true },
      promptAnswer: "abort",
      oamProbe: OAM_ABSENT,
    });
    expect(cap.stderr()).toContain(
      "yaw-mcp install --all: aborted at cursor; it was the last client planned, so none was left unattempted.",
    );
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(true);
    expect(r.exitCode).toBe(1);
  });

  it("--project-dir is refused rather than silently dropped", async () => {
    // Every client carries a user scope now, so --all plans them all there and
    // hands `projectDir: undefined` to each sub-install: the flag would parse,
    // print nothing and change nothing. This file refuses that class twice
    // already -- a flag that is accepted and dropped reads as honored.
    const r = parseInstallArgs(["--all", "--project-dir", "/tmp/x"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("--all installs every client at its user scope");
      // The error names the command that DOES write a workspace file, so the
      // refusal is a redirect rather than a dead end.
      expect(r.error).toContain("--scope project --project-dir");
    }
  });

  it("--dry-run aggregates every client's would-writes and writes nothing", async () => {
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    // Every planned client's preview is folded into ONE list: claude-code's
    // client config + its settings.json patch, plus cursor's config.
    expect(r.wouldWrite).toContain(join(synthHome, ".claude.json"));
    expect(r.wouldWrite).toContain(join(synthHome, ".claude", "settings.json"));
    expect(r.wouldWrite).toContain(join(synthHome, ".cursor", "mcp.json"));
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(false);
    expect(existsSync(join(synthHome, ".cursor", "mcp.json"))).toBe(false);
    // A preview leaves entries in place for the purposes of the runtime tip:
    // wouldWrite is what feeds the "did this run leave an entry" gate, so the
    // consolidated oam-absent note still prints on a dry run.
    expect(cap.stdout()).toMatch(/Runtime: node \(oam is not installed/);
  });

  it("refuses with exit 1 when no clients are installable on the OS", async () => {
    const cap = captureIo();
    const r = await runInstall({
      // Synthetic OS value. Cast to bypass the TS guard since we're
      // probing the runtime error path.
      os: "plan9" as unknown as "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toContain("no installable clients");
  });

  it("returns exit 1 when at least one sub-install fails", async () => {
    // Seed a malformed ~/.claude.json so Claude Code user-scope install
    // refuses (exit 1); Cursor install still succeeds. Aggregate fails.
    writeFileSync(join(synthHome, ".claude.json"), "{oops", "utf8");
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toMatch(/client install.*failed/);
  });

  it("counts a Codex config.toml no Codex release loads as a FAILURE, exit 1 -- not a refusal a flag answers", async () => {
    // mcp_optional_startup_grace_ms past 2^63 - 1 is a file no Codex release
    // parses, so the codex-cli sub-install refuses it with exit 1 and no
    // `collisionRefused`, and --all has to count that as failed. Counted as
    // refused, the run would exit 2 and print the "stdin is not a TTY" hint
    // telling a script to re-run with --repair/--force/--skip, and none of
    // those gets past a value install will not touch. The differing "mcp"
    // entry beside the key is the one thing that WOULD raise the collision
    // refusal off a TTY, so it is seeded to pin that the root-value refusal
    // fires first.
    const codexToml = join(synthHome, ".codex", "config.toml");
    const before =
      'mcp_optional_startup_grace_ms = 9223372036854775808\n\n[mcp_servers.mcp]\ncommand = "node"\nargs = ["old.js"]\n';
    mkdirSync(dirname(codexToml), { recursive: true });
    writeFileSync(codexToml, before, "utf8");
    // How many clients --all plans on linux, derived the way PLANNED is in the
    // "a DRIFTED entry off a TTY" describe, so a landing client does not have
    // to re-count a literal here.
    const planned = INSTALL_TARGETS.filter(
      (t) => t.availableOn.includes("linux") && t.scopes.some((sc) => !sc.requiresProjectDir),
    ).length;

    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    const stderr = cap.stderr();
    // codex-cli's own refusal, once and byte for byte, under its header...
    const refusal =
      `yaw-mcp install: ${codexToml} sets mcp_optional_startup_grace_ms to 9223372036854775808, ` +
      "larger than a TOML integer holds, so Codex CLI will not load the file -- refusing to write into it; " +
      "change that value by hand to a non-negative integer no larger than 9223372036854775807 (0 is recommended), then re-run.";
    expect(stderr.split(`${refusal}\n`).length - 1).toBe(1);
    // ...and not the collision refusal the differing entry would otherwise get.
    expect(stderr).not.toContain(`${codexToml} already has a "${ENTRY_NAME}" entry`);
    // Counted with the failures: the closing line, byte-exact, and no
    // consolidated "needs a flag" hint naming codex-cli.
    expect(r.messages[r.messages.length - 1]).toBe(`1/${planned} client install failed. ${planned - 1} succeeded.`);
    expect(stderr).not.toContain("stdin is not a TTY");
    expect(stderr).not.toContain("was refused");
    // Nothing written into the file its client cannot load.
    expect(r.written).not.toContain(codexToml);
    expect(readFileSync(codexToml, "utf8")).toBe(before);
  });

  it("--all --force overwrites colliding clients without the consolidated hint", async () => {
    const seeded = { mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp"] } } };
    writeFileSync(join(synthHome, ".claude.json"), JSON.stringify(seeded), "utf8");
    mkdirSync(join(synthHome, ".cursor"), { recursive: true });
    writeFileSync(join(synthHome, ".cursor", "mcp.json"), JSON.stringify(seeded), "utf8");

    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stderr()).not.toMatch(/stdin is not a TTY/);
  });

  // --all hands `...opts` to every sub-install, so --force / --repair keep
  // their per-client env semantics. Pinned per client, because a regression
  // that only the fan-out path hits (a flag stripped in the recursion, the way
  // --token and --project-dir are) would pass every single-client test.
  const seedBothWithEnv = (): string[] => {
    const seeded = JSON.stringify({
      mcpServers: {
        [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp"], env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2" } },
      },
    });
    const paths = [join(synthHome, ".claude.json"), join(synthHome, ".cursor", "mcp.json")];
    mkdirSync(join(synthHome, ".cursor"), { recursive: true });
    for (const p of paths) writeFileSync(p, seeded, "utf8");
    return paths;
  };
  const allDropLine = (verb: string): string =>
    `${verb} existing env on the ${ENTRY_NAME} entry (--force): YAW_MCP_VAULT_PASSPHRASE. ` +
    "(--repair would keep it; --force does not.)";

  it("--all --force drops the env from EVERY colliding client and names it once per client", async () => {
    const paths = seedBothWithEnv();
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(
      cap
        .stdout()
        .split("\n")
        .filter((l) => l === allDropLine("Dropping")),
    ).toHaveLength(2);
    expect(cap.stdout()).not.toContain("Kept existing env");
    for (const p of paths) {
      const raw = readFileSync(p, "utf8");
      expect(raw).not.toContain("YAW_MCP_VAULT_PASSPHRASE");
      expect((parseJsonc(raw) as { mcpServers: Record<string, unknown> }).mcpServers[ENTRY_NAME]).not.toHaveProperty(
        "env",
      );
    }
  });

  it("--all --repair keeps the env on every colliding client", async () => {
    const paths = seedBothWithEnv();
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      repair: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const kept = `Kept existing env on the ${ENTRY_NAME} entry: YAW_MCP_VAULT_PASSPHRASE`;
    expect(
      cap
        .stdout()
        .split("\n")
        .filter((l) => l === kept),
    ).toHaveLength(2);
    // "Dropping", the live verb: the lowercase "drop existing env" this used
    // to assert is not a substring of any line a live run prints, so it could
    // not fail.
    expect(cap.stdout()).not.toContain("Dropping existing env");
    for (const p of paths) {
      const entry = (parseJsonc(readFileSync(p, "utf8")) as { mcpServers: Record<string, { env?: unknown }> })
        .mcpServers[ENTRY_NAME];
      expect(entry.env).toStrictEqual({ YAW_MCP_VAULT_PASSPHRASE: "hunter2" });
    }
  });

  it("--all --force --dry-run previews the drop per client and writes nothing", async () => {
    const paths = seedBothWithEnv();
    const before = paths.map((p) => readFileSync(p, "utf8"));
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      force: true,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(
      cap
        .stdout()
        .split("\n")
        .filter((l) => l === allDropLine("Would drop")),
    ).toHaveLength(2);
    expect(cap.stdout()).not.toContain(DRY_RUN_ENV_PLACEHOLDER);
    expect(cap.stdout() + cap.stderr()).not.toContain("hunter2");
    expect(paths.map((p) => readFileSync(p, "utf8"))).toEqual(before);
  });
});

describe("install usage", () => {
  it("lists --token and --no-yaw-mcp-config as deprecated rather than dropping them", () => {
    // They must still be discoverable -- a user whose script breaks needs to
    // find out WHY from `install --help`, not just see the flag vanish.
    expect(INSTALL_USAGE).toMatch(/Deprecated \(accepted, ignored, warns\)/);
    expect(INSTALL_USAGE).toContain("--token");
    expect(INSTALL_USAGE).toContain("--no-yaw-mcp-config");
    expect(INSTALL_USAGE).toMatch(/local-only/);
  });

  it("says --force drops the old entry's env and --repair keeps its string values", () => {
    // The usage used to say only "--force  Overwrite whatever is there." while
    // the code carried the old env across on --force exactly as on --repair.
    // --repair over an entry that already matches is not called "a no-op" any
    // more: for Codex CLI it adds the missing startup-grace key, as a plain
    // re-run does, and the line points at the paragraph that says so.
    expect(INSTALL_USAGE).toContain(
      "  --force     Overwrite whatever is there, env included: the new entry keeps\n" +
        "              none of the old entry's env, and install names each key it drops.\n" +
        "  --repair    Replace an entry that has DRIFTED from what install writes,\n" +
        "              keeping the old entry's string-valued env; over one that\n" +
        "              already matches it does what a re-run does (above), so a\n" +
        "              fixup script can run it unconditionally.\n",
    );
  });

  it("says a re-run adds a missing top-level setting, names each row's, and that --dry-run previews it", () => {
    // `install --help` said a re-run over a matching entry is "a no-op (exit
    // 0, no prompt)", and that --dry-run prints "the entry (and any
    // permissions patch)". For codex-cli a re-run over a correct entry with no
    // startup-grace key writes that key and ends on a Done line, and the dry
    // run previews the key line. The setting is named from the rows'
    // `config.rootDefaults`, never a hand-kept list.
    const settings = INSTALL_TARGETS.filter((t) => (t.config.rootDefaults?.length ?? 0) > 0).map(
      (t) =>
        `    ${t.label}: ${(t.config.rootDefaults ?? []).map((d) => `${d.key} = ${JSON.stringify(d.value)}`).join(", ")}\n`,
    );
    expect(settings).toEqual(["    Codex CLI: mcp_optional_startup_grace_ms = 0\n"]);
    expect(INSTALL_USAGE).toContain(
      "  Re-running install over an entry that already matches is a no-op (exit 0, no\n" +
        "  prompt) -- unless the file lacks a top-level setting its client needs:\n" +
        settings.join("") +
        "  The re-run then adds that setting (--dry-run previews it). It is add-only:\n" +
        "  a value you set is left alone, and install says so.\n" +
        "  Undo it with `yaw-mcp uninstall <client>`, which leaves such a setting in place.\n",
    );
    expect(INSTALL_USAGE).not.toContain("already matches is a no-op (exit 0, no prompt).");
    expect(INSTALL_USAGE).toContain(
      "  --dry-run   Print what WOULD be written -- the entry, a top-level setting\n" +
        "              it adds, any permissions patch -- and exit 0 without touching\n" +
        "              a file.\n",
    );
  });

  it("says a file install will not write into exits 1, under --dry-run and --skip too", () => {
    // --skip and --dry-run are described as exit 0, and an out-of-range grace
    // value (like a malformed file) is refused at exit 1 under both.
    expect(INSTALL_USAGE).toContain(
      "  A file install will not write into exits 1 with nothing written, under\n" +
        "  --dry-run and --skip too: one that does not parse, for example, or\n" +
        "  one that sets a top-level setting above to a value no release of its client\n" +
        "  loads (an integer outside the range a TOML integer holds). The message\n" +
        "  says what to change by hand.\n",
    );
  });
});

describe("runInstall — oam launch entry", () => {
  it("writes an oam entry when oam and a durable install both resolve", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      // Pinned like every sibling in this describe: without it the run takes
      // the HOST's os, and the assertion below passes only because the oam
      // entry happens to have no per-OS wrapping (the npx one does).
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_PRESENT,
      resolveOamEntry: () => OAM_ENTRY,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("/usr/local/bin/oam");
    expect(client.mcpServers[ENTRY_NAME].args).toEqual(["run", "--no-check", OAM_ENTRY]);
  });

  it("persists the absolute binPath, never the bare name the probe spawns", async () => {
    // The regression the whole binPath split exists for. `bin` is "oam" without
    // OAM_BIN -- correct to spawn from a shell-launched CLI, fatal to persist:
    // Claude Desktop launched from the Dock has no ~/.oam/bin on PATH, so the
    // broker ENOENTs with no fallback and doctor exempts non-absolute commands.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_BARE_RESOLVED,
      resolveOamEntry: () => OAM_ENTRY,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("/home/j/.oam/bin/oam");
    expect(client.mcpServers[ENTRY_NAME].command).not.toBe("oam");
    expect(client.mcpServers[ENTRY_NAME].args).toEqual(["run", "--no-check", OAM_ENTRY]);
  });

  it("stays on npx, and says why, when oam runs but has no persistable path", async () => {
    // oam works in THIS process and yaw-mcp is durably installed -- both halves
    // the old check looked at. There is still nothing portable to write, so npx
    // wins, and the user gets told rather than left with a silent downgrade.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_BARE_UNRESOLVED,
      resolveOamEntry: () => OAM_ENTRY,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
    const out = r.messages.join(" ");
    expect(out).toMatch(/absolute path could not be resolved/);
    expect(out).toContain("OAM_BIN");
  });

  it("does not claim the oam runtime when the resolved binPath is relative", async () => {
    // The Runtime line used to be derived from `oamBinPath && oamEntry` while
    // buildLaunchEntry additionally required isAbsolute(oamBinPath), so this
    // machine got "will run on oam" printed over an `npx` entry -- and no line
    // at all explaining why the broker was not on oam.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_RELATIVE_BINPATH,
      resolveOamEntry: () => OAM_ENTRY,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
    const out = r.messages.join(" ");
    expect(out).not.toMatch(/will run on oam/);
    // ...and the fallback is named, with the offending path and the remedy.
    expect(out).toMatch(/relative path/);
    expect(out).toContain("node_modules/.bin/oam");
    expect(out).toContain("OAM_BIN");
  });

  it("explains a below-min oam instead of printing the oam-absent output", async () => {
    // Before this, a below-min oam took the same branch as no oam at all and
    // said nothing -- byte-identical human output for two different machines.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_BELOW_MIN,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
    const out = r.messages.join(" ");
    // Both versions, so "upgrade oam" is actionable without a second command.
    expect(out).toContain("0.8.2");
    expect(out).toContain(MIN_OAM_VERSION);
  });

  it("distinguishes a broken oam from an absent one", async () => {
    const broken = captureIo();
    const withBroken = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: broken.io,
      oamProbe: OAM_BROKEN,
    });
    expect(withBroken.exitCode).toBe(0);
    const brokenOut = withBroken.messages.join(" ");
    expect(brokenOut).toMatch(/installed but unusable/);
    expect(brokenOut).toContain("did not answer in time");

    // Absence now gets a line too -- it used to be the one branch of the chain
    // that said nothing, so a fresh machine got an npx entry with no hint that
    // oam existed. What must NOT leak across is the broken wording: sending
    // someone with no oam to "fix or reinstall" it is the inverse of the bug the
    // branches above exist to prevent.
    const absentHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-absent-"));
    try {
      const absent = captureIo();
      const withAbsent = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: absentHome,
        io: absent.io,
        oamProbe: OAM_ABSENT,
      });
      expect(withAbsent.exitCode).toBe(0);
      const absentOut = withAbsent.messages.join(" ");
      expect(absentOut).toMatch(/Runtime: node \(oam is not installed/);
      expect(absentOut).toContain(OAM_INSTALL_SH);
      expect(absentOut).not.toMatch(/unusable/);
      // Nothing is broken, so it must not read as a repair instruction.
      expect(absentOut).not.toMatch(/Fix or reinstall/);
    } finally {
      rmSync(absentHome, { recursive: true, force: true });
    }
  });

  it("gives a build-tree oam the PATH/OAM_BIN fix, not fix-or-reinstall", async () => {
    // A dev build answers --version fine; reinstalling cannot change what
    // PATH or OAM_BIN names. The build-tree branch must carry its own tail,
    // and the broken wording must not leak into it.
    const buildTreeHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-buildtree-"));
    try {
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: buildTreeHome,
        io: cap.io,
        oamProbe: OAM_BUILD_TREE,
      });
      expect(r.exitCode).toBe(0);
      const out = r.messages.join(" ");
      expect(out).toMatch(/local build-tree oam, not a release/);
      expect(out).toContain("Fix: put the release oam's dir, ~/.oam/bin (the installer default;");
      expect(out).toContain("with no release installed, reorder PATH first");
      expect(out).toContain("then re-run install to host yaw-mcp on it.)");
      expect(out).not.toMatch(/Fix or reinstall/);
    } finally {
      rmSync(buildTreeHome, { recursive: true, force: true });
    }
  });

  it("gives an OAM_BIN-named build tree the OAM_BIN fix, not PATH order", async () => {
    // OAM_BIN wins over PATH, so reordering PATH cannot help; the probe says
    // which case it saw through viaOamBin.
    const buildTreeHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-buildtree-bin-"));
    try {
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: buildTreeHome,
        io: cap.io,
        oamProbe: async () => ({ ...(await OAM_BUILD_TREE()), viaOamBin: true }),
      });
      expect(r.exitCode).toBe(0);
      const out = r.messages.join(" ");
      expect(out).toContain("Fix: point OAM_BIN at an installed release oam, or unset it to use the oam on PATH");
      expect(out).not.toContain("ahead of the build tree on PATH");
    } finally {
      rmSync(buildTreeHome, { recursive: true, force: true });
    }
  });

  it("prints the oam-absent note ONCE under --all, not once per client", async () => {
    // Absence is a machine-level fact and the common case, so the per-client
    // Runtime line would stack up one identical copy per installed client --
    // the same noise the collision refusal is consolidated to avoid. The other
    // Runtime reasons are rare misconfigurations and still print per client.
    const allHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-all-absent-"));
    try {
      const cap = captureIo();
      const r = await runInstall({
        all: true,
        os: "linux",
        home: allHome,
        io: cap.io,
        oamProbe: OAM_ABSENT,
      });
      expect(r.exitCode).toBe(0);
      const out = r.messages.join("\n");
      // More than one client must actually have been installed, or this pins
      // nothing -- a single-client run would read as "once" either way. Counted
      // by HEADER LINE: a `──` token count passes on a single-client run too,
      // because each header carries two of them.
      const headers = r.messages.filter((m) => CLIENT_HEADER_LINE.test(m));
      expect(headers.length).toBeGreaterThan(1);
      expect(out.split(OAM_INSTALL_SH).length - 1).toBe(1);
    } finally {
      rmSync(allHome, { recursive: true, force: true });
    }
  });

  it("names the windows installer when install is asked about windows", async () => {
    // The install command is selected from the --os the report is ABOUT, never
    // process.platform: a report generated on linux for a windows machine that
    // hands back the curl line is a command that machine cannot run.
    const winHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-absent-win-"));
    try {
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "windows",
        home: winHome,
        io: cap.io,
        oamProbe: OAM_ABSENT,
      });
      expect(r.exitCode).toBe(0);
      const out = r.messages.join(" ");
      expect(out).toContain(OAM_INSTALL_PS1);
      expect(out).not.toContain(OAM_INSTALL_SH);
    } finally {
      rmSync(winHome, { recursive: true, force: true });
    }
  });

  it("withholds the installer on a machine oam publishes no binary for", async () => {
    // The absent note names an install one-liner, but oam ships no
    // linux-arm64 (or freebsd, or...) asset and install.sh refuses outright --
    // so on those machines the one-liner is a command that exits non-zero for
    // a runtime the user never needed. Reachable only via the seam: the branch
    // is gated on THIS machine's platform+arch, so on every runner that has a
    // published binary it is dead code the note's own tests cannot see.
    const hostInstaller = CURRENT_OS === "windows" ? OAM_INSTALL_PS1 : OAM_INSTALL_SH;
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      // CURRENT_OS, not a literal: the withhold branch only fires for the
      // machine the run is ON -- asked about another OS, install has no arch
      // to judge and must keep naming that OS's installer.
      os: CURRENT_OS,
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      oamPublishesBinary: () => false,
    });
    expect(r.exitCode).toBe(0);
    const out = r.messages.join(" ");
    expect(out).toContain("oam is not an option on this machine");
    // One source for the wording, shared with doctor's OAM RUNTIME section.
    expect(out).toContain(oamNoBinaryReason());
    expect(out).not.toContain(hostInstaller);

    // Same run on a machine that DOES have a binary still names the one-liner.
    const publishedHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-published-"));
    try {
      const published = captureIo();
      const withBinary = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: CURRENT_OS,
        home: publishedHome,
        io: published.io,
        oamProbe: OAM_ABSENT,
        oamPublishesBinary: () => true,
      });
      expect(withBinary.exitCode).toBe(0);
      const publishedOut = withBinary.messages.join(" ");
      expect(publishedOut).toContain(hostInstaller);
      expect(publishedOut).not.toContain("oam is not an option on this machine");
    } finally {
      rmSync(publishedHome, { recursive: true, force: true });
    }
  });

  it("warns when the durable entry is a project-local node_modules", async () => {
    // resolveStableNpmEntry calls any non-_npx hit durable, including a repo's
    // own node_modules -- and this config is machine-global, so an `rm -rf
    // node_modules` weeks later kills the broker in every project at once.
    // Built with path.join so the fixture matches the runner's separators.
    const projectEntry = join(synthCwd, "node_modules", "@yawlabs", "mcp", "dist", "index.js");
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      io: cap.io,
      oamProbe: OAM_PRESENT,
      resolveOamEntry: () => projectEntry,
    });
    expect(r.exitCode).toBe(0);
    // The entry is still written -- this is a note, not a refusal.
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].args).toEqual(["run", "--no-check", projectEntry]);
    const out = r.messages.join(" ");
    expect(out).toMatch(/project-local install/);
    expect(out).toContain("npm i -g @yawlabs/mcp");
  });

  it("does not warn when the durable entry is a global install", async () => {
    const globalHome = mkdtempSync(join(tmpdir(), "yaw-mcp-install-global-"));
    try {
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: globalHome,
        cwd: synthCwd,
        io: cap.io,
        oamProbe: OAM_PRESENT,
        resolveOamEntry: () => "/usr/local/lib/node_modules/@yawlabs/mcp/dist/index.js",
      });
      expect(r.exitCode).toBe(0);
      // The run DID take the oam branch the note lives in -- without this, a
      // run that fell back to npx for any reason would pass the absence check
      // below without ever asking whether the entry is project-local.
      const client = JSON.parse(readFileSync(join(globalHome, ".claude.json"), "utf8"));
      expect(client.mcpServers[ENTRY_NAME]).toEqual({
        command: "/usr/local/bin/oam",
        args: ["run", "--no-check", "/usr/local/lib/node_modules/@yawlabs/mcp/dist/index.js"],
      });
      expect(r.messages.join(" ")).not.toMatch(/project-local/);
    } finally {
      rmSync(globalHome, { recursive: true, force: true });
    }
  });

  it("stays on npx when oam is present but nothing durable resolves", async () => {
    // The common shape: launched via `npx -y`, so yaw-mcp lives only in the
    // npx cache and there is no path safe to persist.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      home: synthHome,
      io: cap.io,
      os: "linux",
      oamProbe: OAM_PRESENT,
      resolveOamEntry: () => null,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
    expect(r.messages.join(" ")).toContain("not durably installed");
  });

  it("keeps an existing entry's env across a --repair reinstall", async () => {
    // OAM_BIN pins WHICH oam hosts the sidecars. The merge replaces our entry
    // wholesale and the default entry carries no env, so without this the
    // setting silently vanished and the sidecars moved runtime. --repair, not
    // --force: --force is the flag that deliberately drops it.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({
        mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["-y", "old"], env: { OAM_BIN: "/custom/oam" } } },
      }),
    );
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      home: synthHome,
      io: cap.io,
      os: "linux",
      repair: true,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].env).toEqual({ OAM_BIN: "/custom/oam" });
    // and the command was still refreshed -- preservation must not freeze the entry
    expect(client.mcpServers[ENTRY_NAME].args).toEqual(["-y", "@yawlabs/mcp@latest"]);
  });
});

describe("runInstall — preserves the user's bytes and perms", () => {
  it("keeps comments in a pre-existing client config instead of flattening it", async () => {
    // `.vscode/mcp.json` is documented JSONC and its `inputs` array is
    // routinely commented; ~/.claude.json carries user comments too. install
    // used to read-modify-write through JSON.parse + JSON.stringify, deleting
    // every one of them with no warning -- while `yaw-mcp try`, writing the
    // SAME files, preserved them.
    const clientPath = join(synthHome, ".claude.json");
    const original = [
      "{",
      "  // keep me: pinned for the design review",
      '  "model": "claude-opus-4-7",',
      '  "mcpServers": {',
      "    /* the spend server is scoped to the finance workspace */",
      '    "spend": { "url": "https://x" }',
      "  }",
      "}",
      "",
    ].join("\n");
    writeFileSync(clientPath, original, "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);

    const after = readFileSync(clientPath, "utf8");
    expect(after).toContain("// keep me: pinned for the design review");
    expect(after).toContain("/* the spend server is scoped to the finance workspace */");
    // ...and the entry actually landed, next to what was already there.
    const parsed = parseJsonc(after) as {
      model: string;
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.model).toBe("claude-opus-4-7");
    expect(parsed.mcpServers.spend).toEqual({ url: "https://x" });
    expect(parsed.mcpServers[ENTRY_NAME]).toBeDefined();
  });

  it("keeps comments in settings.json when patching permissions.allow", async () => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    const settingsPath = join(settingsDir, "settings.json");
    const original = [
      "{",
      "  // team baseline -- do not reorder",
      '  "permissions": { "allow": ["Bash(git *)"] }',
      "}",
      "",
    ].join("\n");
    writeFileSync(settingsPath, original, "utf8");

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);

    const after = readFileSync(settingsPath, "utf8");
    expect(after).toContain("// team baseline -- do not reorder");
    const allow = (parseJsonc(after) as { permissions: { allow: string[] } }).permissions.allow;
    expect(allow).toEqual(["Bash(git *)", CLAUDE_CODE_ALLOW_PATTERN]);
  });

  // Install's half of the contract, on EVERY platform. atomicWriteFile carries
  // an existing target's mode onto the replacement inode only when its caller
  // passes NO explicit mode (atomic-write.test.ts pins that half with a mocked
  // stat, so it runs on Windows too); any explicit mode -- even a "safe"
  // looking 0o644 -- skips the preservation and widens a 0600 file. The
  // on-disk test below is the end-to-end proof, but it needs POSIX mode bits
  // and so never runs on a Windows-only workstation.
  it("rewrites the client config without an explicit mode, so the existing mode is carried forward", async () => {
    const clientPath = join(synthHome, ".claude.json");
    writeFileSync(
      clientPath,
      JSON.stringify({ mcpServers: { "yaw-mcp-try-demo": { command: "npx", env: { API_KEY: "s" } } } }),
    );
    const modes: Array<number | undefined> = [];
    atomicWriteSeam.beforeWrite = (path, mode) => {
      if (path === clientPath) modes.push(mode);
    };
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(modes).toEqual([undefined]);
  });

  // POSIX-only: Windows does not carry these mode bits. The test above pins
  // install's side of this on every platform.
  it.skipIf(process.platform === "win32")(
    "does not widen an owner-only client config to the umask default",
    async () => {
      // atomicWriteFile renames a NEW inode over the target, so install used to
      // hand a 0600 ~/.claude.json back at 0644 -- including one `yaw-mcp try`
      // had chmod'd 0600 because it holds an inline API key, which install then
      // rewrites (it deliberately carries a prior entry's env forward).
      const clientPath = join(synthHome, ".claude.json");
      writeFileSync(
        clientPath,
        JSON.stringify({ mcpServers: { "yaw-mcp-try-demo": { command: "npx", env: { API_KEY: "s" } } } }),
        { mode: 0o600 },
      );
      const cap = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: synthHome,
        force: true,
        io: cap.io,
        oamProbe: OAM_ABSENT,
      });
      expect(r.exitCode).toBe(0);
      expect(statSync(clientPath).mode & 0o777).toBe(0o600);
      // The secret-bearing trial entry is still in the file it was protecting.
      const client = JSON.parse(readFileSync(clientPath, "utf8"));
      expect(client.mcpServers["yaw-mcp-try-demo"].env.API_KEY).toBe("s");
    },
  );
});

describe("runInstall — legacy allow-patterns are never stripped", () => {
  function seedSettings(allow: string[]): string {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    const settingsPath = join(settingsDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ permissions: { allow } }), "utf8");
    return settingsPath;
  }

  it("keeps mcp__yaw_mcp__* even though this run trims the legacy `yaw-mcp` entry", async () => {
    // The trim is scoped to the ONE container this run writes;
    // ~/.claude/settings.json is GLOBAL and its allow-list also covers a legacy
    // entry wired in some repo's .mcp.json or under another project's local
    // scope -- containers a user-scope install never reads. Stripping the
    // pattern here revoked a still-running server's grant, so Claude Code
    // re-prompted on every one of its tool calls. Three dead wildcards are
    // harmless; a revoked live grant is not.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({ mcpServers: { "yaw-mcp": { command: "npx", args: ["-y", "@yawlabs/mcp"] } } }),
      "utf8",
    );
    const settingsPath = seedSettings(["Bash(git *)", "mcp__yaw_mcp__*"]);

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toMatch(/Removed the legacy "yaw-mcp" entry/);
    const allow = (JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { allow: string[] } }).permissions
      .allow;
    expect(allow).toContain("mcp__yaw_mcp__*");
    expect(allow).toContain(CLAUDE_CODE_ALLOW_PATTERN);
  });

  it("leaves mcp__yaw_mcp__* in place at user scope even when the file being written has no legacy entry", async () => {
    // ~/.claude/settings.json is GLOBAL: its allow-list also covers a legacy
    // `yaw-mcp` entry wired in some repo's .mcp.json (project scope) or under
    // another project's local scope -- containers a user-scope install never
    // reads. The old rule stripped the pattern whenever the ONE container this
    // run writes lacked the entry, which revoked that still-running server's
    // grant and made Claude Code re-prompt on every one of its tool calls: the
    // same regression the previous test guards, one scope over. So install
    // never strips. The stale ENTRY still gets its "remove it" note; the
    // pattern goes when the user deletes the entry it serves.
    writeFileSync(join(synthHome, ".claude.json"), JSON.stringify({ mcpServers: {} }), "utf8");
    const settingsPath = seedSettings(["Bash(git *)", "mcp__yaw_mcp__*"]);

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const allow = (JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { allow: string[] } }).permissions
      .allow;
    expect(allow).toEqual(["Bash(git *)", "mcp__yaw_mcp__*", CLAUDE_CODE_ALLOW_PATTERN]);
  });
});

describe("runInstall — project-scope approval note (claude-code)", () => {
  // Claude Code gates .mcp.json servers behind a one-time per-project
  // approval prompt (enabledMcpjsonServers / disabledMcpjsonServers in
  // ~/.claude.json). "Restart it" alone strands the user: they restart, see
  // no server, and have no pointer to the actual gate.
  it("tells the user to approve the .mcp.json server, not just restart", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "project",
      os: "linux",
      home: synthHome,
      projectDir: synthCwd,
      cwd: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toMatch(/Done: Claude Code is configured\./);
    expect(out).toMatch(/approve/);
    expect(out).toMatch(/\.mcp\.json/);
  });

  it("user scope keeps the plain restart instruction (no approval gate there)", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toMatch(/Restart it to pick up the new MCP server\./);
    expect(out).not.toMatch(/approve/);
  });
});

describe("runInstall — cwd override drives project-scope writes", () => {
  it("resolves project scope against opts.cwd, not process.cwd()", async () => {
    // `cwd` is documented as the cwd override and --list honors it, but the
    // write path read process.cwd() directly -- so a call that looked hermetic
    // created .vscode/mcp.json in whatever directory the runner was in.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "vscode",
      scope: "project",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(synthCwd, ".vscode", "mcp.json"))).toBe(true);
    expect(r.written).toContain(join(synthCwd, ".vscode", "mcp.json"));
  });
});

describe("runInstall — returned messages match what was printed", () => {
  it("--all carries the deprecation notice and the aggregate lines, not just the sub-installs", async () => {
    const cap = captureIo();
    const r = await runInstall({
      all: true,
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      token: "mcp_pat_all_aaaa",
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const trail = r.messages.join("\n");
    // Emitted by the --all layer itself; a second, locally-built array dropped
    // every one of these while the user saw them all on stdout/stderr.
    expect(trail).toContain(TOKEN_FLAG_DEPRECATION);
    // Pinned ASCII, both glyphs -- see CLIENT_HEADER_LINE. install renders the
    // ellipsis as `...` and the header separator as `--` today, for the
    // Windows-console mojibake reason documented at oam-spawn.ts:285-287.
    // Accepting the box-drawing spelling alongside pinned neither: the code
    // could revert to `──` / `…` with the suite still green.
    expect(trail).toMatch(/Installing into \d+ clients?\.\.\./);
    expect(trail).toMatch(/^-- claude-code \(user\) --$/m);
    expect(trail).toMatch(/Done: \d+\/\d+ clients installed successfully\./);
    // ...and still carries each sub-install's own trail.
    expect(trail).toContain(`Wrote ${join(synthHome, ".claude.json")}`);
  });

  it("--list carries the deprecation notice alongside the table", async () => {
    const cap = captureIo();
    const r = await runInstall({
      listOnly: true,
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      token: "mcp_pat_list_aaaa",
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const trail = r.messages.join("\n");
    expect(trail).toContain(TOKEN_FLAG_DEPRECATION);
    expect(trail).toContain("CLIENT");
  });
});

describe("mergePermissionsAllow — non-string entries", () => {
  it("keeps non-string elements of a pre-existing allow array", () => {
    // The filter used to type-narrow to string, so anything else a user (or a
    // future Claude Code schema) had put in permissions.allow was DELETED on
    // the next install -- the opposite of what the surrounding code promises.
    const existing = { permissions: { allow: ["Bash(git *)", { rule: "custom" }, 7, ["nested"]] } };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    expect((merged.permissions as { allow: unknown[] }).allow).toEqual([
      "Bash(git *)",
      { rule: "custom" },
      7,
      ["nested"],
      CLAUDE_CODE_ALLOW_PATTERN,
    ]);
  });

  it("keeps a legacy pattern sitting beside a non-string element, in place and in order", () => {
    // Neither the legacy string (never stripped -- see the unit test above)
    // nor the non-string neighbour is touched; our pattern is appended.
    const existing = { permissions: { allow: ["mcp__yaw_mcp__*", { rule: "custom" }] } };
    const merged = mergePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN]);
    expect((merged.permissions as { allow: unknown[] }).allow).toEqual([
      "mcp__yaw_mcp__*",
      { rule: "custom" },
      CLAUDE_CODE_ALLOW_PATTERN,
    ]);
  });

  it("a mixed-type allow array survives a real install", async () => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash(git *)", { rule: "custom" }] } }),
    );

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);

    const settings = JSON.parse(readFileSync(join(settingsDir, "settings.json"), "utf8"));
    expect(settings.permissions.allow).toEqual(["Bash(git *)", { rule: "custom" }, CLAUDE_CODE_ALLOW_PATTERN]);
  });
});

describe("runInstall — Runtime line ordering", () => {
  it("refuses a malformed client config WITHOUT first claiming a runtime", async () => {
    // The oam probe and its whole Runtime log chain used to run before the
    // target file was read, so a broken ~/.claude.json produced
    // "Runtime: node (oam is not installed...)" and THEN "not valid JSON ...
    // Refusing" -- a runtime claim for a write that never happened.
    //
    // Exit 1 is deliberately kept apart from the off-TTY collision refusal
    // below, which exits 2: 1 stays "the run tried and failed".
    writeFileSync(join(synthHome, ".claude.json"), "{ this is not json");
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toMatch(/not valid JSON/);
    // Nothing is written, so nothing describes a runtime.
    expect(r.messages.join("\n")).not.toMatch(/Runtime:/);
    expect(cap.stdout()).not.toMatch(/Runtime:/);
  });

  it("refuses a collision WITHOUT first claiming a runtime", async () => {
    // The malformed-JSON case above is only one of the refusals the Runtime
    // chain used to precede. A collision refusal is the one a user actually
    // meets repeatedly -- re-running install from a script or an agent shell
    // (non-TTY) with an entry already in place -- and it produced the same
    // shape: "Runtime: will run on oam ..." (or "Runtime: node (...)") above
    // "already has a ... entry and stdin is not a TTY".
    //
    // Exit 2, not 1, since the ship-readiness pass: a confirmation that cannot
    // be asked for off a TTY is a usage refusal, and `remove`, `set`,
    // `uninstall` and `secrets remove` all return 2 for exactly that. install
    // was the outlier. 1 still means the run tried and failed.
    const initial = JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "npx" } } }, null, 2);
    writeFileSync(join(synthHome, ".claude.json"), initial);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toMatch(/already has/);
    expect(cap.stderr()).toMatch(/stdin is not a TTY/);
    expect(r.messages.join("\n")).not.toMatch(/Runtime:/);
    expect(cap.stdout()).not.toMatch(/Runtime:/);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(initial);
  });

  it("leaves an entry alone under --skip WITHOUT describing the entry it did not write", async () => {
    // Same class, exit 0: --skip writes nothing, so a Runtime line here
    // describes the entry that WOULD have been written rather than the one
    // left in place -- which is the reverse of what the transcript implies.
    const initial = JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "npx" } } }, null, 2);
    writeFileSync(join(synthHome, ".claude.json"), initial);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      skip: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain(`Existing "${ENTRY_NAME}" entry left untouched.`);
    expect(r.messages.join("\n")).not.toMatch(/Runtime:/);
    expect(cap.stdout()).not.toMatch(/Runtime:/);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(initial);
    // install never writes ~/.yaw-mcp/config.json on ANY path -- the token it
    // carried is gone -- so this is a standing regression guard, not a
    // consequence of the --skip short-circuit the test is about.
    expect(existsSync(join(synthHome, ".yaw-mcp", "config.json"))).toBe(false);
  });

  it("still prints the Runtime line on a run that goes on to write", async () => {
    // The move must not cost the line on the normal path.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toMatch(/Runtime: node \(oam is not installed/);
  });
});

describe("runInstall --list — display + flag handling", () => {
  it("renders the tilde separator of the LISTED os, not the host platform", async () => {
    // `install --list --os linux` on Windows used to print `~\.claude.json`:
    // the row's path came from the listed os while its separator came from
    // process.platform, so one row described two machines.
    const listedOs = process.platform === "win32" ? "linux" : "windows";
    const cap = captureIo();
    const r = await runInstall({
      os: listedOs,
      home: synthHome,
      cwd: synthCwd,
      listOnly: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    const expected = listedOs === "windows" ? "~\\" : "~/";
    const wrong = listedOs === "windows" ? "~/" : "~\\";
    expect(out).toContain(expected);
    expect(out).not.toContain(wrong);

    // A MULTI-SEGMENT row, not just the two-char prefix. `absolute` is built
    // with node:path on the host, so normalizing only the leading separator
    // still left `~/.cursor\mcp.json` -- which satisfies the prefix
    // assertions above while being a shape neither OS uses.
    const cursorRow = listedOs === "windows" ? "~\\.cursor\\mcp.json" : "~/.cursor/mcp.json";
    expect(out).toContain(cursorRow);
  });

  it("keeps the `~` when home is spelled with forward slashes (Git Bash / CI USERPROFILE)", async () => {
    // On win32 os.homedir() returns USERPROFILE verbatim, so a shell exporting
    // `USERPROFILE=C:/Users/x` hands install a forward-slash home while every
    // probed path is rebuilt with path.join and comes back with backslashes.
    // The old raw prefix compare never matched that pair, and every row
    // printed its full absolute path. On a POSIX host the replace below is a
    // no-op and this is an ordinary row check.
    const fwdHome = synthHome.replace(/\\/g, "/");
    mkdirSync(join(synthHome, ".cursor"), { recursive: true });
    writeFileSync(join(synthHome, ".cursor", "mcp.json"), '{"mcpServers": {}}', "utf8");
    const listedOs = process.platform === "win32" ? "windows" : "linux";
    const s = listedOs === "windows" ? "\\" : "/";
    const cap = captureIo();
    const r = await runInstall({ os: listedOs, home: fwdHome, cwd: synthCwd, listOnly: true, io: cap.io });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(listRow(out, "Cursor", "user")).toEqual(["Cursor", "user", `~${s}.cursor${s}mcp.json`, "no-entries"]);
    expect(listRow(out, "Claude Code", "user")).toEqual(["Claude Code", "user", `~${s}.claude.json`, "not installed"]);
  });
});

describe("parseInstallArgs — --list and write-decision flags", () => {
  it("refuses --list combined with any write-decision flag: --force, --skip, --repair, --keep-legacy", () => {
    // Same silent-ignore class as --all --scope: runInstallList never writes a
    // file, so it never consults any of them, and an accepted-then-dropped
    // flag reads as honored. --repair and --keep-legacy are decisions about
    // the write too, and were the two the guard used to let through.
    for (const flag of ["--force", "--skip", "--repair", "--keep-legacy"]) {
      const r = parseInstallArgs(["--list", flag]);
      expect(r.ok, flag).toBe(false);
      if (!r.ok) expect(r.error).toContain(`cannot honor ${flag}`);
    }
  });

  it("still accepts --list --dry-run (the documented cross-OS preview spelling)", () => {
    const r = parseInstallArgs(["--list", "--dry-run"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.listOnly).toBe(true);
  });
});

describe("runInstall — --project-dir resolution", () => {
  it("resolves a RELATIVE --project-dir against opts.cwd, not process.cwd()", async () => {
    // The one place project resolution ignored the cwd override: `resolve(rel)`
    // is resolve-against-process.cwd(), so a hermetic caller passing both cwd
    // and a relative --project-dir got a path in the runner's directory.
    // --dry-run so the assertion is about the RESOLVED path, with no write.
    const cap = captureIo();
    const r = await runInstall({
      clientId: "vscode",
      scope: "project",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      projectDir: "nested-proj",
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.wouldWrite).toContain(join(synthCwd, "nested-proj", ".vscode", "mcp.json"));
    expect(r.wouldWrite.join("|")).not.toContain(join(process.cwd(), "nested-proj"));
  });
});

describe("runInstall --all — an all-refused run", () => {
  // EVERY client --all plans on linux already carries an entry, and stdin is
  // not a TTY with no --force/--skip: every sub-install refuses. Seeding only
  // some of them makes this an all-refused run in name only -- the run would
  // succeed for the rest and the assertions below would be measuring a
  // partially-successful run.
  const seedBothColliding = (): void => {
    // DERIVED from the table, not a hand-kept list of five files: a client
    // that lands and is not seeded turns this into a partially-successful run
    // that still calls itself all-refused, and every assertion below would
    // then be measuring the wrong thing. Each file gets the entry under that
    // row's OWN container root, which is why the key comes from `config.root`.
    for (const t of INSTALL_TARGETS) {
      if (!t.availableOn.includes("linux")) continue;
      const scopeSpec = t.scopes.find((sc) => !sc.requiresProjectDir);
      if (!scopeSpec) continue;
      const resolved = resolveInstallPath({
        clientId: t.clientId,
        scope: scopeSpec.scope,
        os: "linux",
        home: synthHome,
      });
      mkdirSync(dirname(resolved.absolute), { recursive: true });
      // The seed has to be in the row's OWN FORMAT, not JSON for everyone.
      // Writing JSON into a `toml` row's file seeds a MALFORMED config, and a
      // malformed file is a FAILURE rather than a collision refusal -- which
      // silently turns this all-refused run into a mixed one and moves the
      // aggregate exit code off the "needs a flag" code the assertions below
      // are about. (Measured when codex-cli landed: exit 1 where 2 was
      // expected, and 1 where 0 was, from this one line.)
      const args = ["-y", "@yawlabs/mcp"];
      if (t.config.format === "toml") {
        const argList = args.map((a) => JSON.stringify(a)).join(", ");
        writeFileSync(
          resolved.absolute,
          `[${t.config.root}.${ENTRY_NAME}]\ncommand = "npx"\nargs = [${argList}]\n`,
          "utf8",
        );
      } else {
        const seeded = { [t.config.root]: { [ENTRY_NAME]: { command: "npx", args } } };
        writeFileSync(resolved.absolute, JSON.stringify(seeded), "utf8");
      }
    }
  };

  it("returns a trail with ONE shared refusal hint, matching the transcript", async () => {
    // `messages` is documented as exactly what was printed. The shared half of
    // the refusal ("stdin is not a TTY" and the flags) is printed once, after
    // the loop, so it must appear once in the trail too -- not once per client
    // on top of the consolidated line, which is what a trail that disagreed
    // with the transcript used to carry.
    seedBothColliding();
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    // Every client refused, none failed: the "needs a flag" code.
    expect(r.exitCode).toBe(2);
    const refusals = r.messages.filter((m) => /stdin is not a TTY/.test(m));
    expect(refusals).toHaveLength(1);
    // `--all --repair` appears only in the consolidated hint (the per-client
    // refusal says "Re-run with --repair"), so it marks which line survived.
    expect(refusals[0]).toContain("--all --repair");
    // The trail matches the transcript: one refusal on each side.
    expect(cap.stderr().split("stdin is not a TTY").length - 1).toBe(1);
  });

  it("does not print the oam-absent runtime tip when nothing was written", async () => {
    // The note is advice ABOUT the entries a run produced. After an all-refused
    // run there are none, so it landed directly above the collision hint and the
    // failure summary as a tip for entries that do not exist.
    seedBothColliding();
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stdout()).not.toContain(OAM_INSTALL_SH);
  });

  it("DOES print the oam-absent tip on a fully successful --all --skip run", async () => {
    // The other side of the gate above, and the case that had no coverage: a
    // client that already has an entry is a SUCCESS that writes nothing, so
    // both aggregate lists are empty. Gating on those alone made the tip
    // vanish from exactly the run where every entry it describes is present
    // and about to be used -- and the per-client copies are suppressed on
    // --all, so it disappeared entirely rather than merely being duplicated.
    seedBothColliding();
    const cap = captureIo();
    const r = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      skip: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toHaveLength(0);
    expect(cap.stdout()).toContain(OAM_INSTALL_SH);
  });
});

// ---------------------------------------------------------------------------
// Idempotence: a re-run over an entry that already matches.
// ---------------------------------------------------------------------------

describe("runInstall — idempotence (re-run over an entry that already matches)", () => {
  /** Run a fresh install and hand back the exact bytes it wrote. The fixture
   *  is install's OWN output rather than a hand-written entry on purpose: the
   *  claim under test is "re-running install is a no-op", and only the entry
   *  install actually produces on this machine can test that. A literal here
   *  would drift the moment buildLaunchEntry changes. */
  async function seedByInstalling(extra: Partial<Parameters<typeof runInstall>[0]> = {}): Promise<string> {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      ...extra,
    });
    expect(r.exitCode).toBe(0);
    return readFileSync(join(synthHome, ".claude.json"), "utf8");
  }

  it("re-running off a TTY exits 0 instead of refusing, and writes nothing", async () => {
    // THE defect. install decided its collision behaviour on a bare presence
    // test, so a byte-identical healthy entry took the same path as a stale
    // one: exit 1 off a TTY. doctor prescribes `rerun yaw-mcp install
    // <client>` as the fix for several launch faults, and that advice hit this
    // refusal in every script and CI job.
    const before = await seedByInstalling();
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.stderr()).toBe("");
    expect(cap.stdout()).toContain("is already correct");
    // The ONE spelling of the no-op line, scope included -- the dry-run
    // preview's; the live path used to drop the scope.
    expect(cap.stdout()).toContain("\nNothing to do: Claude Code (user) is already configured.");
    // Not merely "the same content": the same BYTES. A rewrite that happens to
    // round-trip still moves mtime, still races a live Claude Code session,
    // and still shows up in a backup diff.
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
  });

  it("never reaches the prompt on a TTY, even with a promptAnswer seam armed", async () => {
    // promptAnswer:"abort" would exit 1 if the collision branch were entered.
    // Exit 0 is proof the identical path short-circuits ahead of it.
    await seedByInstalling();
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: true },
      promptAnswer: "abort",
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
  });

  it("claims no Runtime for a write it is not making", async () => {
    // Every Runtime line is a claim about an entry this run is about to write.
    // The no-op path writes none, so "will run on oam" / the oam-absent tip
    // would describe a merge that did not happen.
    await seedByInstalling();
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).not.toContain("Runtime:");
    expect(cap.stdout()).not.toContain(OAM_INSTALL_SH);
  });

  it("counts a carried-over env as identical -- it is what the re-run would write", async () => {
    // buildLaunchEntry emits no env, and the carry-over puts the user's back on
    // the entry -- so the entry this run WOULD write equals the stored one,
    // env and all. Comparing the built entry against the stored one (rather
    // than the bare newEntry) is what makes that come out right.
    await seedByInstalling();
    const raw = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    raw.mcpServers[ENTRY_NAME].env = { OAM_BIN: "/opt/oam/bin/oam" };
    const before = `${JSON.stringify(raw, null, 2)}\n`;
    writeFileSync(join(synthHome, ".claude.json"), before);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    // And the "Kept existing env" line is NOT printed: nothing was kept,
    // because nothing was replaced.
    expect(cap.stdout()).not.toContain("Kept existing env");
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
  });

  it("ignores key ORDER: a reordered entry is still identical", async () => {
    await seedByInstalling();
    const parsed = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    const e = parsed.mcpServers[ENTRY_NAME];
    parsed.mcpServers[ENTRY_NAME] = { args: e.args, command: e.command };
    const before = `${JSON.stringify(parsed, null, 2)}\n`;
    writeFileSync(join(synthHome, ".claude.json"), before);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
  });

  it("an extra key on the stored entry is a DIFFERENCE, not a match", async () => {
    // The carried env is string-valued only, so comparing
    // against THAT would call this identical and decline to fix the very thing
    // a re-run is for. The comparison reads the RAW stored value.
    await seedByInstalling();
    const parsed = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    parsed.mcpServers[ENTRY_NAME].type = "stdio";
    writeFileSync(join(synthHome, ".claude.json"), `${JSON.stringify(parsed, null, 2)}\n`);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toContain("type: would be removed");
  });

  // The two runs that still WRITE beside an otherwise-identical entry -- a
  // missing permissions.allow grant and a legacy-key trim -- are pinned in the
  // "Done line" describe below, which asserts everything they print.

  it("--dry-run on an identical entry previews the no-op, not an add", async () => {
    const before = await seedByInstalling();
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.wouldWrite).toEqual([]);
    expect(cap.stdout()).toContain("Nothing to do");
    expect(cap.stdout()).not.toContain("would add the following");
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
  });

  it("--all is idempotent end to end: a second run writes nothing and exits 0", async () => {
    // The consolidated `--all` refusal was the loudest face of the defect: a
    // second `install --all` in a setup script reported "N/N client installs
    // failed" for N healthy configs.
    const first = captureIo();
    const r1 = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: first.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r1.exitCode).toBe(0);
    expect(r1.written.length).toBeGreaterThan(0);

    const second = captureIo();
    const r2 = await runInstall({
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      all: true,
      io: { ...second.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r2.exitCode).toBe(0);
    expect(r2.written).toEqual([]);
    // No refusal of either shape: the consolidated hint says "already has" for
    // one client and "already have" for several, and both carry this phrase.
    expect(second.stderr()).not.toMatch(/stdin is not a TTY/);
    expect(second.stdout()).toMatch(/clients installed successfully/);
  });
});

// ---------------------------------------------------------------------------
// The Done line names a server only when some file this run wrote got a new
// or changed entry. A run whose writes were a legacy trim and/or a
// permissions.allow grant names "the change".
// ---------------------------------------------------------------------------

describe("runInstall -- the Done line names a new server only when one was written", () => {
  const SERVER_DONE = "\nDone: Claude Code is configured. Restart it to pick up the new MCP server.";
  const CHANGE_DONE = "\nDone: Claude Code is configured. Restart it to pick up the change.";

  async function install(extra: Partial<Parameters<typeof runInstall>[0]> = {}) {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
      suppressBundlesNote: true,
      ...extra,
    });
    return { r, stdout: cap.stdout(), stderr: cap.stderr() };
  }

  /** Add a key beside our entry in a JSON file install wrote. */
  function addToContainer(path: string, container: string[], key: string, value: unknown): void {
    const doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    let at = doc;
    for (const seg of container) at = at[seg] as Record<string, unknown>;
    at[key] = value;
    writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);
  }

  it("a fresh install still names the new MCP server", async () => {
    const { r, stdout } = await install();
    expect(r.exitCode).toBe(0);
    expect(r.written).toContain(join(synthHome, ".claude.json"));
    expect(stdout).toContain(SERVER_DONE);
  });

  it("a legacy-trim-only write names the change", async () => {
    // Off a TTY and without a flag: an otherwise-identical entry is no
    // collision, so the trim beside it needs no prompt.
    await install();
    const claudeJson = join(synthHome, ".claude.json");
    addToContainer(claudeJson, ["mcpServers"], "yaw-mcp", { command: "npx", args: ["-y", "@yawlabs/mcp"] });
    const { r, stdout } = await install();
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([claudeJson]);
    expect(stdout).toContain("is already correct");
    expect(stdout).toMatch(/Removed the legacy "yaw-mcp" entry/);
    expect(stdout).toContain(CHANGE_DONE);
    expect(stdout).not.toContain("new MCP server");
    const client = JSON.parse(readFileSync(claudeJson, "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeDefined();
    expect(client.mcpServers["yaw-mcp"]).toBeUndefined();
  });

  it("a permissions.allow-only write names the change", async () => {
    // "Identical" is about the ENTRY, not the run: doctor sends users back to
    // install for a missing grant too, and returning early on the entry match
    // would make that advice a no-op that fixes nothing.
    await install();
    const settingsPath = join(synthHome, ".claude", "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(git *)"] } }), "utf8");
    const { r, stdout } = await install();
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([settingsPath]);
    expect(stdout).toContain("is already correct");
    expect(stdout).toContain(CHANGE_DONE);
    expect(stdout).not.toContain("new MCP server");
    const allow = (JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { allow: string[] } }).permissions
      .allow;
    expect(allow).toEqual(["Bash(git *)", CLAUDE_CODE_ALLOW_PATTERN]);
  });

  it("a legacy trim beside an entry this run replaces keeps the server wording", async () => {
    await install();
    const claudeJson = join(synthHome, ".claude.json");
    addToContainer(claudeJson, ["mcpServers", ENTRY_NAME], "type", "stdio");
    addToContainer(claudeJson, ["mcpServers"], "yaw-mcp", { command: "npx", args: ["-y", "@yawlabs/mcp"] });
    const { r, stdout } = await install({ repair: true });
    expect(r.exitCode).toBe(0);
    expect(stdout).toMatch(/Removed the legacy "yaw-mcp" entry/);
    expect(stdout).toContain(SERVER_DONE);
    expect(stdout).not.toContain("pick up the change");
  });

  it("at project scope, a legacy-trim-only write still asks for the approval and names no new server", async () => {
    const projectOpts = { scope: "project" as const, projectDir: synthCwd, cwd: synthCwd };
    const first = await install(projectOpts);
    expect(first.stdout).toContain("approve the .mcp.json server when prompted");
    const mcpJson = join(synthCwd, ".mcp.json");
    addToContainer(mcpJson, ["mcpServers"], "yaw-mcp", { command: "npx", args: ["-y", "@yawlabs/mcp"] });
    const { r, stdout } = await install(projectOpts);
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([mcpJson]);
    // install cannot see Claude Code's approval state, so the gate is named on
    // every run that writes (a run with nothing to write ends "Nothing to do"
    // and prints no Done line) -- and that sentence never claimed a new server.
    expect(stdout).toContain("approve the .mcp.json server when prompted");
    expect(stdout).not.toContain("new MCP server");
  });
});

// ---------------------------------------------------------------------------
// A CRLF file with no final line break is ended in CRLF, not a bare LF. The
// splice copies the file's own line ending into what it adds; the final line
// break every write is ended with has to as well.
// ---------------------------------------------------------------------------

describe("runInstall / runUninstall -- a CRLF file with no final line break stays CRLF", () => {
  /** Every LF in `text` that is not the second half of a CRLF. */
  const bareLfs = (text: string): number => (text.match(/(?<!\r)\n/g) ?? []).length;
  const CRLF_CLIENT = ["{", '  "mcpServers": {', '    "other": { "command": "node" }', "  }", "}"].join("\r\n");

  const opts = {
    clientId: "claude-code" as const,
    scope: "user" as const,
    os: "linux" as const,
    oamProbe: OAM_ABSENT,
    suppressBundlesNote: true,
  };

  it("~/.claude.json (JSONC): the entry is added in CRLF and the file ends in CRLF", async () => {
    const path = join(synthHome, ".claude.json");
    writeFileSync(path, CRLF_CLIENT, "utf8");
    const r = await runInstall({ ...opts, home: synthHome, io: captureIo().io });
    expect(r.exitCode).toBe(0);
    const after = readFileSync(path, "utf8");
    expect(JSON.parse(after).mcpServers[ENTRY_NAME]).toBeDefined();
    expect(bareLfs(after)).toBe(0);
    expect(after.endsWith("}\r\n")).toBe(true);
  });

  it(".mcp.json (strict JSON, project scope): the file ends in CRLF", async () => {
    const path = join(synthCwd, ".mcp.json");
    writeFileSync(path, CRLF_CLIENT, "utf8");
    const r = await runInstall({
      ...opts,
      scope: "project",
      home: synthHome,
      projectDir: synthCwd,
      cwd: synthCwd,
      io: captureIo().io,
    });
    expect(r.exitCode).toBe(0);
    const after = readFileSync(path, "utf8");
    expect(JSON.parse(after).mcpServers[ENTRY_NAME]).toBeDefined();
    expect(bareLfs(after)).toBe(0);
    expect(after.endsWith("}\r\n")).toBe(true);
  });

  it("settings.json: the permissions.allow grant ends the file in CRLF", async () => {
    // The grant's own writer used to end its text by hand, with the same
    // bare LF.
    const settingsPath = join(synthHome, ".claude", "settings.json");
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, ["{", '  "permissions": {', '    "allow": ["Bash(git *)"]', "  }", "}"].join("\r\n"));
    const r = await runInstall({ ...opts, home: synthHome, io: captureIo().io });
    expect(r.exitCode).toBe(0);
    expect(r.written).toContain(settingsPath);
    const after = readFileSync(settingsPath, "utf8");
    expect(after).toContain(CLAUDE_CODE_ALLOW_PATTERN);
    expect(bareLfs(after)).toBe(0);
    expect(after.endsWith("}\r\n")).toBe(true);
  });

  it("uninstall: taking the entry out ends the file in CRLF", async () => {
    const path = join(synthHome, ".claude.json");
    const withOurs = [
      "{",
      '  "mcpServers": {',
      '    "other": { "command": "node" },',
      `    "${ENTRY_NAME}": { "command": "npx", "args": ["-y", "@yawlabs/mcp"] }`,
      "  }",
      "}",
    ].join("\r\n");
    writeFileSync(path, withOurs, "utf8");
    const r = await runUninstall({ ...opts, home: synthHome, force: true, io: captureIo().io });
    expect(r.exitCode).toBe(0);
    expect(r.written).toContain(path);
    const after = readFileSync(path, "utf8");
    expect(JSON.parse(after).mcpServers[ENTRY_NAME]).toBeUndefined();
    expect(bareLfs(after)).toBe(0);
    expect(after.endsWith("}\r\n")).toBe(true);
  });

  it("an LF file with no final line break still ends in LF, with no CR added", async () => {
    const path = join(synthHome, ".claude.json");
    writeFileSync(path, CRLF_CLIENT.replaceAll("\r\n", "\n"), "utf8");
    const r = await runInstall({ ...opts, home: synthHome, io: captureIo().io });
    expect(r.exitCode).toBe(0);
    const after = readFileSync(path, "utf8");
    expect(after).not.toContain("\r");
    expect(after.endsWith("}\n")).toBe(true);
  });

  it("a CRLF file that already ends in CRLF keeps exactly that one line break", async () => {
    const path = join(synthHome, ".claude.json");
    writeFileSync(path, `${CRLF_CLIENT}\r\n`, "utf8");
    const r = await runInstall({ ...opts, home: synthHome, io: captureIo().io });
    expect(r.exitCode).toBe(0);
    const after = readFileSync(path, "utf8");
    expect(bareLfs(after)).toBe(0);
    expect(after.endsWith("}\r\n")).toBe(true);
    expect(after.endsWith("\r\n\r\n")).toBe(false);
  });
});

describe("runInstall --all -- a DRIFTED entry off a TTY", () => {
  // The drift here is the one a real user produces: a first `install --all`
  // writes every client, then one client's entry grows an extra arg. The
  // fixtures below are byte-exact, so the entry that first run writes is
  // ASSERTED (installFresh) rather than assumed -- otherwise the diff line
  // could describe some other entry and still pass.
  const FRESH_ENTRY = { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] };
  const DIFF = 'args: ["-y","@yawlabs/mcp@latest","--stale-flag"] -> ["-y","@yawlabs/mcp@latest"]';
  const cursorPath = (): string => join(synthHome, ".cursor", "mcp.json");
  const allOpts = { os: "linux" as const, all: true, oamProbe: OAM_ABSENT };
  // How many clients `--all` plans on this OS, DERIVED from the same predicate
  // runInstallAll uses: available here, then a user scope, else the first
  // scope that needs no project dir (no --project-dir is passed in these
  // cases, so a project-only client would be skipped). A literal count would
  // have to be re-counted by every landing client -- exactly the collision
  // that would send a sibling package back into this file.
  const PLANNED = INSTALL_TARGETS.filter(
    (t) => t.availableOn.includes("linux") && t.scopes.some((sc) => !sc.requiresProjectDir),
  ).length;

  const installFresh = async (): Promise<void> => {
    const cap = captureIo();
    const r = await runInstall({ ...allOpts, home: synthHome, cwd: synthCwd, io: cap.io });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(cursorPath(), "utf8")).mcpServers[ENTRY_NAME]).toEqual(FRESH_ENTRY);
  };
  const drift = (path: string): void => {
    const j = JSON.parse(readFileSync(path, "utf8"));
    j.mcpServers[ENTRY_NAME].args.push("--stale-flag");
    writeFileSync(path, `${JSON.stringify(j, null, 2)}\n`);
  };
  const rerun = async (extra: Partial<Parameters<typeof runInstall>[0]> = {}) => {
    const cap = captureIo();
    const r = await runInstall({ ...allOpts, home: synthHome, cwd: synthCwd, io: cap.io, ...extra });
    return { r, stdout: cap.stdout(), stderr: cap.stderr() };
  };

  it("prints the drifted client's diff under its OWN header instead of swallowing it", async () => {
    // The --all shim used to match the refusal's prose on stderr and drop the
    // whole chunk, so the cursor section showed only Target/File and the user
    // was told to pick a flag without seeing what any of them would change.
    await installFresh();
    drift(cursorPath());
    const { r, stderr } = await rerun();
    const refusal =
      `yaw-mcp install: ${cursorPath()} already has a "${ENTRY_NAME}" entry -- left untouched.\n` +
      "  It differs from the entry install would write:\n" +
      `    ${DIFF}`;
    // In the trail, between cursor's header and the next client's.
    const header = r.messages.indexOf("-- cursor (user) --");
    const next = r.messages.findIndex((m, i) => i > header && CLIENT_HEADER_LINE.test(m));
    const at = r.messages.indexOf(refusal);
    expect(header).toBeGreaterThanOrEqual(0);
    expect(at).toBeGreaterThan(header);
    expect(at).toBeLessThan(next);
    // On stderr byte for byte, exactly once -- the trail matches the transcript.
    expect(stderr.split(`${refusal}\n`).length - 1).toBe(1);
    // A refusal, not a write.
    expect(readFileSync(cursorPath(), "utf8")).toContain("--stale-flag");
  });

  it("exits 2 when the only non-success was a refusal, with a hint that leads with --repair", async () => {
    // 2 is what the single-client refusal returns, so a script can tell "re-run
    // with a flag" from "the write failed"; --all used to flatten it to 1.
    await installFresh();
    drift(cursorPath());
    const { r, stderr } = await rerun();
    expect(r.exitCode).toBe(2);
    expect(stderr).toContain(
      `yaw-mcp install --all: 1 client already has a differing "${ENTRY_NAME}" entry (cursor) and stdin is not a TTY.\n` +
        "  Re-run `yaw-mcp install --all --repair` to bring it up to date (keeping the string values in its env), " +
        "`--force` to overwrite it outright (dropping all of it), `--skip` to leave it untouched, or `--dry-run` to preview.\n" +
        `1/${PLANNED} client install was refused (see the flags above). ${PLANNED - 1} succeeded.\n`,
    );
    expect(r.messages[r.messages.length - 1]).toBe(
      `1/${PLANNED} client install was refused (see the flags above). ${PLANNED - 1} succeeded.`,
    );
  });

  it("says 'clients already have' and 'them' for more than one refusal, and each shows its own diff", async () => {
    await installFresh();
    drift(join(synthHome, ".claude.json"));
    drift(cursorPath());
    const { r, stderr } = await rerun();
    expect(r.exitCode).toBe(2);
    expect(stderr).toContain(
      `yaw-mcp install --all: 2 clients already have a differing "${ENTRY_NAME}" entry (claude-code, cursor) and stdin is not a TTY.\n` +
        "  Re-run `yaw-mcp install --all --repair` to bring them up to date (keeping the string values in each " +
        "entry's env), `--force` to overwrite them outright (dropping all of it), `--skip` to leave them " +
        "untouched, or `--dry-run` to preview.\n" +
        `2/${PLANNED} client installs were refused (see the flags above). ${PLANNED - 2} succeeded.\n`,
    );
    expect(stderr.split(`already has a "${ENTRY_NAME}" entry -- left untouched.`).length - 1).toBe(2);
    // ...and each of the two carries its own diff, not just its header line.
    expect(stderr.split(`    ${DIFF}\n`).length - 1).toBe(2);
    // The half every refusing client shares prints ONCE, as the one hint
    // above: under --all a client's own refusal leaves "stdin is not a TTY"
    // and the flags out, so two refusals must not mean two copies of it.
    expect(stderr.split("stdin is not a TTY").length - 1).toBe(1);
  });

  it("exits 1 when a real failure rides along with a refusal -- and still shows the refusal", async () => {
    // A flag alone will not make this run succeed, so it is not a "needs a
    // flag" exit. The malformed file is the canonical real failure (exit 1 on
    // the single-client path too).
    await installFresh();
    drift(cursorPath());
    writeFileSync(join(synthHome, ".gemini", "settings.json"), "{oops", "utf8");
    const { r, stderr } = await rerun();
    expect(r.exitCode).toBe(1);
    expect(stderr).toContain(
      `1/${PLANNED} client install failed and 1 was refused (see the flags above). ${PLANNED - 2} succeeded.\n`,
    );
    expect(stderr).toContain(`    ${DIFF}\n`);
    expect(stderr).toContain("`yaw-mcp install --all --repair`");
  });

  it("--all --repair does what the hint promises: the drifted entry comes back up to date, exit 0", async () => {
    await installFresh();
    drift(cursorPath());
    const { r, stderr, stdout } = await rerun({ repair: true });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(cursorPath(), "utf8")).mcpServers[ENTRY_NAME]).toEqual(FRESH_ENTRY);
    expect(stderr).not.toMatch(/stdin is not a TTY/);
    expect(stdout).toContain(`Done: ${PLANNED}/${PLANNED} clients installed successfully.\n`);
  });

  it("--all --dry-run previews the drifted entry's diff and writes nothing, as the hint promises", async () => {
    await installFresh();
    drift(cursorPath());
    const before = readFileSync(cursorPath(), "utf8");
    const { r, stdout } = await rerun({ dryRun: true });
    expect(r.exitCode).toBe(0);
    // No --repair / --force on this run, so the line says the overwrite needs
    // one; the diff still follows it directly.
    expect(stdout).toContain(`Would overwrite existing "${ENTRY_NAME}" entry -- only with --repair or --force.`);
    expect(stdout).toContain(` The preview below assumes the flag.\n  ${DIFF}\n`);
    expect(readFileSync(cursorPath(), "utf8")).toBe(before);
  });

  it("--dry-run closes on what WOULD be installed, never 'installed successfully'", async () => {
    // Nothing is written on a dry run, so its last line -- the one a user reads
    // as the verdict -- must not say the clients were installed.
    const { r, stdout } = await rerun({ dryRun: true });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(r.messages[r.messages.length - 1]).toBe(
      `Dry run: ${PLANNED}/${PLANNED} clients would be installed; nothing written.`,
    );
    expect(stdout).not.toContain("installed successfully");
  });

  it("a dry run that could not preview a client says so in dry-run terms, exit 1", async () => {
    mkdirSync(join(synthHome, ".gemini"), { recursive: true });
    writeFileSync(join(synthHome, ".gemini", "settings.json"), "{oops", "utf8");
    const { r, stdout, stderr } = await rerun({ dryRun: true });
    expect(r.exitCode).toBe(1);
    expect(stderr).toContain(
      `Dry run: 1/${PLANNED} client preview failed. ${PLANNED - 1} would be installed; nothing written.\n`,
    );
    expect(stdout).not.toContain("installed successfully");
  });

  it("a one-client run says 'client', not 'clients', on both the Done and the Dry-run line", async () => {
    // No OS plans exactly one client, so the singular is reachable only by
    // narrowing the table for this run; without it, a hard-coded "clients" in
    // either closing line passed the whole suite. The narrowing rides on the
    // `targets` option rather than mutating INSTALL_TARGETS, which is readonly
    // -- its append-only order is an invariant every other test reads.
    const oneClient = INSTALL_TARGETS.filter((t) => t.clientId === "cursor");
    const dry = await rerun({ dryRun: true, targets: oneClient });
    expect(dry.r.exitCode).toBe(0);
    expect(dry.r.messages[dry.r.messages.length - 1]).toBe("Dry run: 1/1 client would be installed; nothing written.");
    const real = await rerun({ targets: oneClient });
    expect(real.r.exitCode).toBe(0);
    expect(real.r.messages[real.r.messages.length - 1]).toBe("Done: 1/1 client installed successfully.");
  });
});

describe("runInstall — a DIFFERING entry shows what differs", () => {
  const seedStale = (entry: Record<string, unknown>): void => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: entry } }, null, 2)}\n`,
    );
  };

  it("the off-TTY refusal names the fields, why it refused, and the flags", async () => {
    // The single-client refusal carries all three halves in one message. (Under
    // --all the "not a TTY" + flags half is printed once for the run instead;
    // runInstallAll reads the refusal from `collisionRefused`, not this prose.)
    seedStale({ command: "old-broker", args: ["--serve"] });
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toContain(`already has a "${ENTRY_NAME}" entry and stdin is not a TTY`);
    expect(cap.stderr()).toContain('command: "old-broker" -> "npx"');
    expect(cap.stderr()).toContain("args:");
    // No env on the stored entry, so the two write flags do the same thing and
    // the hint stays the short form.
    expect(cap.stderr().split("\n")).toContain(
      "  Re-run with --repair to bring it up to date, --force to overwrite, --skip to leave it, or --dry-run to preview.",
    );
  });

  it("names env KEYS and never env values", async () => {
    // README tells users to keep YAW_MCP_VAULT_PASSPHRASE in that block, and
    // this message lands in the transcript people paste into bug reports.
    seedStale({ command: "old", args: [], env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2", KEEP: "yes" } });
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(2);
    // The env is CARRIED OVER, so it is not part of the diff at all here --
    // and either way the secret must not appear.
    expect(cap.stderr()).not.toContain("hunter2");
    expect(cap.stdout()).not.toContain("hunter2");
    // ...which is exactly why the hint has to say it: the diff above shows no
    // env change, and --force would drop the whole block. Keys sorted, not in
    // the order they were stored.
    expect(cap.stderr().split("\n")).toContain(
      "  Re-run with --repair to bring it up to date (keeping env: KEEP, YAW_MCP_VAULT_PASSPHRASE), " +
        "--force to overwrite it outright (dropping its env), --skip to leave it, or --dry-run to preview.",
    );
  });

  it("the off-TTY hint names only the env keys --repair keeps when a stored value is not a string", async () => {
    // The core's carryableEnv filters a non-string value out of the carry-over, so --repair
    // does NOT keep all of this env. The diff says DEBUG goes; the hint under
    // it must not then claim the env is kept.
    seedStale({ command: "old", args: [], env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2", DEBUG: 1 } });
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(2);
    const lines = cap.stderr().split("\n");
    expect(lines).toContain("    env: drops DEBUG (values not shown)");
    expect(lines).toContain(
      "  Re-run with --repair to bring it up to date (keeping env: YAW_MCP_VAULT_PASSPHRASE), " +
        "--force to overwrite it outright (dropping its env), --skip to leave it, or --dry-run to preview.",
    );
    expect(cap.stderr()).not.toContain("hunter2");
  });

  it("--repair replaces a drifted entry with no prompt", async () => {
    seedStale({ command: "old", args: ["--serve"] });
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      repair: true,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].command).toBe("npx");
  });

  it("--repair over an ALREADY-correct entry is the same no-op", async () => {
    // What makes it usable unconditionally in a post-upgrade fixup: it does not
    // rewrite a healthy entry just because the flag was passed.
    const capA = captureIo();
    await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: capA.io,
      oamProbe: OAM_ABSENT,
    });
    const before = readFileSync(join(synthHome, ".claude.json"), "utf8");
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      repair: true,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
  });

  it("--repair and --skip are refused as contradictory (exit 2)", async () => {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      repair: true,
      skip: true,
      io: cap.io,
      oamProbe: OAM_PROBE_FORBIDDEN,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toMatch(/--repair and --skip are mutually exclusive/);
  });

  it("--force and --repair are refused as contradictory (exit 2), per client and under --all", async () => {
    // Allowed while the two wrote byte-identical entries; they no longer do
    // (--force drops env, --repair keeps its string values), so honoring either silently
    // discards the other. Refused above the --all dispatch, so --all says it
    // once rather than once per planned client -- and before the oam probe.
    const expected = [
      "yaw-mcp install: --force and --repair are mutually exclusive -- --force drops the existing entry's env, " +
        "--repair keeps its string values. Pass one.\n",
    ];
    for (const target of [{ clientId: "cursor" as const, scope: "user" as const }, { all: true }]) {
      const cap = captureIo();
      const r = await runInstall({
        ...target,
        os: "linux",
        home: synthHome,
        cwd: synthCwd,
        force: true,
        repair: true,
        io: cap.io,
        oamProbe: OAM_PROBE_FORBIDDEN,
      });
      expect(r.exitCode).toBe(2);
      expect(cap.stderr()).toBe(expected.join(""));
      expect(cap.stdout()).toBe("");
      expect(r.written).toEqual([]);
    }
  });

  it("the TTY prompt shows the diff above the [o]verwrite question", async () => {
    seedStale({ command: "old-broker", args: [] });
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true },
      oamProbe: OAM_ABSENT,
    });
    await new Promise<void>((r) => setImmediate(r));
    stdin.write("o\n");
    const r = await pending;
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain('command: "old-broker" -> "npx"');
    expect(cap.stdout()).toContain("[o]verwrite");
    // No env to keep, so the question must not claim to keep one.
    expect(cap.stdout()).not.toContain("(keeping");
  });

  it("the TTY prompt says an [o]verwrite keeps the stored env, which --force would drop", async () => {
    // The diff lists only what changes, so a kept env goes unmentioned there;
    // and USAGE calls --force, which drops it, an overwrite too.
    seedStale({ command: "old-broker", args: [], env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2" } });
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true },
      oamProbe: OAM_ABSENT,
    });
    await new Promise<void>((r) => setImmediate(r));
    stdin.write("o\n");
    const r = await pending;
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain("[o]verwrite (keeping env: YAW_MCP_VAULT_PASSPHRASE), [s]kip, or [a]bort?");
    expect(cap.stdout()).not.toContain("env: drops");
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].env).toStrictEqual({ YAW_MCP_VAULT_PASSPHRASE: "hunter2" });
  });

  it("the TTY prompt names only the env keys an [o]verwrite keeps when a stored value is not a string", async () => {
    // With a numeric DEBUG beside the passphrase the diff says DEBUG goes, so
    // a question claiming to keep "its env" directly under it was false. Keys
    // sorted, not in the order they were stored.
    seedStale({
      command: "old-broker",
      args: [],
      env: { YAW_MCP_VAULT_PASSPHRASE: "hunter2", OAM_BIN: "/x/oam", DEBUG: 1 },
    });
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true },
      oamProbe: OAM_ABSENT,
    });
    await new Promise<void>((r) => setImmediate(r));
    stdin.write("o\n");
    const r = await pending;
    expect(r.exitCode).toBe(0);
    expect(cap.stdout().split("\n")).toContain("    env: drops DEBUG (values not shown)");
    expect(cap.stdout()).toContain("[o]verwrite (keeping env: OAM_BIN, YAW_MCP_VAULT_PASSPHRASE), [s]kip, or [a]bort?");
    expect(cap.stdout()).not.toContain("hunter2");
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME].env).toStrictEqual({
      OAM_BIN: "/x/oam",
      YAW_MCP_VAULT_PASSPHRASE: "hunter2",
    });
  });
});

describe("describeEntryDiff / deepEqualJson", () => {
  it("treats an explicitly-undefined key as absent", () => {
    // `{env: undefined}` and `{}` serialize identically, so a writer could
    // never produce the difference Object.keys would report.
    expect(deepEqualJson({ command: "npx", env: undefined }, { command: "npx" })).toBe(true);
  });

  it("is order-insensitive but not type-blind", () => {
    expect(deepEqualJson({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(deepEqualJson({ a: 1 }, { a: "1" })).toBe(false);
    expect(deepEqualJson([1, 2], [2, 1])).toBe(false);
  });

  it("names a non-object stored entry by shape", () => {
    expect(describeEntryDiff("nope", { command: "npx" })).toEqual(["the stored entry is a string, not an object"]);
  });

  it("reports env as a key-set change with the values withheld", () => {
    const d = describeEntryDiff(
      { command: "npx", env: { SECRET: "s3cr3t", KEPT: "x" } },
      { command: "npx", env: { KEPT: "x" } },
    );
    expect(d).toEqual(["env: drops SECRET (values not shown)"]);
    expect(d.join(" ")).not.toContain("s3cr3t");
  });

  it("calls a stored empty env an empty block going away, not a value that differs", () => {
    // install does not carry an empty `env: {}` forward, so the entry it would
    // write has no env. No key exists on either side: "same keys, value(s)
    // differ" named a value change that was not happening.
    expect(describeEntryDiff({ command: "npx", env: {} }, { command: "npx" })).toEqual([
      "env: empty block would be removed",
    ]);
    expect(describeEntryDiff({ command: "npx" }, { command: "npx", env: {} })).toEqual([
      "env: empty block would be added",
    ]);
    // A real value change over one key set keeps its own wording.
    expect(describeEntryDiff({ command: "npx", env: { A: "1" } }, { command: "npx", env: { A: "2" } })).toEqual([
      "env: same keys, value(s) differ (values not shown)",
    ]);
  });

  it("names a non-object env by shape, never by value", () => {
    // A hand-edited entry can hold anything under `env`. It has no keys to
    // name, so the line says what kind of thing goes or arrives -- and a
    // stored one is not echoed, as no other env value is.
    const scalar = describeEntryDiff({ command: "npx", env: "s3cr3t-string" }, { command: "npx" });
    expect(scalar).toEqual(["env: non-object value would be removed (value not shown)"]);
    expect(scalar.join(" ")).not.toContain("s3cr3t");
    // An array is not an env block either, empty or not.
    expect(describeEntryDiff({ command: "npx", env: [] }, { command: "npx" })).toEqual([
      "env: non-object value would be removed (value not shown)",
    ]);
    expect(describeEntryDiff({ command: "npx" }, { command: "npx", env: [] })).toEqual([
      "env: non-object value would be added",
    ]);
  });

  it("reports a keyless env on BOTH sides as a change, with neither value shown", () => {
    // `{}` against `[]` or a scalar: unequal, no key on either side, and no
    // block going or arriving -- the value changes shape in place.
    const line = "env: would change, no keys on either side (value not shown)";
    expect(describeEntryDiff({ command: "npx", env: {} }, { command: "npx", env: [] })).toEqual([line]);
    const scalar = describeEntryDiff({ command: "npx", env: "s3cr3t-string" }, { command: "npx", env: {} });
    expect(scalar).toEqual([line]);
    expect(scalar.join(" ")).not.toContain("s3cr3t");
  });

  it("names an unmodelled key without echoing its value", () => {
    const d = describeEntryDiff({ command: "npx", secretHeader: "Bearer abc" }, { command: "npx" });
    expect(d).toEqual(["secretHeader: would be removed (value not shown)"]);
    expect(d.join(" ")).not.toContain("Bearer");
  });
});

// ---------------------------------------------------------------------------
// `yaw-mcp uninstall <client>`
// ---------------------------------------------------------------------------

describe("parseUninstallArgs", () => {
  it("rejects empty argv with usage", () => {
    const r = parseUninstallArgs([]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("Usage:");
  });

  it("--help is a help-flagged parse failure, so index.ts routes it to stdout + exit 0", () => {
    const r = parseUninstallArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.help).toBe(true);
      expect(r.error).toContain("Usage: yaw-mcp uninstall");
    }
  });

  it("accepts the client plus scope/project-dir/force/keep-legacy/dry-run", () => {
    const r = parseUninstallArgs([
      "claude-code",
      "--scope",
      "local",
      "--project-dir",
      "/repo",
      "--force",
      "--keep-legacy",
      "--dry-run",
    ]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options).toMatchObject({
        clientId: "claude-code",
        scope: "local",
        projectDir: "/repo",
        force: true,
        keepLegacy: true,
        dryRun: true,
      });
    }
  });

  it("takes -y / --yes as --force, the spelling the sibling destructive verbs use", () => {
    for (const flag of ["-y", "--yes"]) {
      const r = parseUninstallArgs(["cursor", flag]);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.options.force).toBe(true);
    }
  });

  it("rejects an unknown flag rather than treating it as the client", () => {
    const r = parseUninstallArgs(["-x", "claude-code"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Unknown flag: -x/);
  });

  it("rejects an unknown client by name", () => {
    const r = parseUninstallArgs(["emacs"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Unknown client: emacs/);
  });

  it("refuses a cross-OS run but allows it under --dry-run", () => {
    const other = CURRENT_OS === "linux" ? "macos" : "linux";
    const refused = parseUninstallArgs(["claude-code", "--os", other]);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toMatch(/does not match this machine/);
    expect(parseUninstallArgs(["claude-code", "--os", other, "--dry-run"]).ok).toBe(true);
  });
});

describe("runUninstall", () => {
  /** Install first, so the fixture is exactly what uninstall has to undo. */
  async function installFirst(): Promise<void> {
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
  }

  it("removes the entry and drops the allow-pattern, in one run", async () => {
    await installFirst();
    const settingsPath = join(synthHome, ".claude", "settings.json");
    expect(
      (JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { allow: string[] } }).permissions.allow,
    ).toContain(CLAUDE_CODE_ALLOW_PATTERN);

    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeUndefined();
    const allow = (JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { allow: string[] } }).permissions
      .allow;
    expect(allow).not.toContain(CLAUDE_CODE_ALLOW_PATTERN);
    expect(r.written).toEqual([join(synthHome, ".claude.json"), settingsPath]);
  });

  it("preserves every sibling server and unrelated key", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify(
        {
          model: "claude-opus-4-7",
          mcpServers: { spend: { url: "https://x" }, [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp"] } },
        },
        null,
        2,
      ),
    );
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.model).toBe("claude-opus-4-7");
    expect(client.mcpServers.spend).toEqual({ url: "https://x" });
    expect(client.mcpServers[ENTRY_NAME]).toBeUndefined();
  });

  it("preserves the user's comments (JSONC round-trip, not parse+stringify)", async () => {
    writeFileSync(
      join(synthHome, ".claude.json"),
      [
        "{",
        "  // keep me",
        '  "mcpServers": {',
        `    "${ENTRY_NAME}": { "command": "npx", "args": [] },`,
        '    "spend": { "url": "https://x" }',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const raw = readFileSync(join(synthHome, ".claude.json"), "utf8");
    expect(raw).toContain("// keep me");
    expect(parseJsonc(raw)).toEqual({ mcpServers: { spend: { url: "https://x" } } });
  });

  it("is idempotent: nothing to remove is exit 0, not an error", async () => {
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: { ...cap.io, isTTY: false },
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.stdout()).toContain("Nothing to do");
    expect(existsSync(join(synthHome, ".claude.json"))).toBe(false);
  });

  it("does not need --force to report that there is nothing to remove", async () => {
    // The confirmation gate fires only when something is actually going to be
    // deleted -- refusing to no-op off a TTY would break cleanup scripts for
    // no safety gain.
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
    });
    expect(r.exitCode).toBe(0);
  });

  it("refuses off a TTY without --force, after showing what it would remove", async () => {
    await installFirst();
    const before = readFileSync(join(synthHome, ".claude.json"), "utf8");
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stdout()).toContain(`entry:    "${ENTRY_NAME}"`);
    expect(cap.stdout()).toContain("launch:   $ npx");
    expect(cap.stderr()).toMatch(/Re-run with --force/);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
  });

  it("a declined prompt is exit 1 and leaves the file alone", async () => {
    await installFirst();
    const before = readFileSync(join(synthHome, ".claude.json"), "utf8");
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      promptAnswer: "n",
      io: cap.io,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toMatch(/Aborted/);
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
  });

  it("a bare Enter at the prompt declines (default NO)", async () => {
    await installFirst();
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true },
    });
    await new Promise<void>((r) => setImmediate(r));
    stdin.write("\n");
    const r = await pending;
    expect(r.exitCode).toBe(1);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeDefined();
  });

  it("EOF at the prompt declines rather than hanging", async () => {
    await installFirst();
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true },
    });
    stdin.end();
    const r = await pending;
    expect(r.exitCode).toBe(1);
  });

  it("Ctrl+C at the prompt is a cancel: exit 130", async () => {
    await installFirst();
    const cap = captureIo();
    const stdin = new PassThrough();
    const pending = runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, stdin, isTTY: true, terminal: true },
    });
    await new Promise<void>((r) => setImmediate(r));
    stdin.write(String.fromCharCode(3));
    const r = await pending;
    expect(r.exitCode).toBe(130);
    expect(cap.stderr()).toMatch(/Cancelled/);
  });

  it("--dry-run lists the removals and performs none, with no prompt", async () => {
    await installFirst();
    const before = readFileSync(join(synthHome, ".claude.json"), "utf8");
    const settingsBefore = readFileSync(join(synthHome, ".claude", "settings.json"), "utf8");
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      dryRun: true,
      io: { ...cap.io, isTTY: false },
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toEqual([join(synthHome, ".claude.json"), join(synthHome, ".claude", "settings.json")]);
    expect(cap.stdout()).toContain("dry run: would remove");
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
    expect(readFileSync(join(synthHome, ".claude", "settings.json"), "utf8")).toBe(settingsBefore);
  });

  it("takes a legacy entry with it by default, and keeps it under --keep-legacy", async () => {
    const seed = (): void => {
      writeFileSync(
        join(synthHome, ".claude.json"),
        JSON.stringify(
          { mcpServers: { [ENTRY_NAME]: { command: "npx", args: [] }, "yaw-mcp": { command: "npx", args: [] } } },
          null,
          2,
        ),
      );
    };
    seed();
    const capA = captureIo();
    expect(
      (
        await runUninstall({
          clientId: "claude-code",
          scope: "user",
          os: "linux",
          home: synthHome,
          force: true,
          io: capA.io,
        })
      ).exitCode,
    ).toBe(0);
    let client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers["yaw-mcp"]).toBeUndefined();

    seed();
    const capB = captureIo();
    expect(
      (
        await runUninstall({
          clientId: "claude-code",
          scope: "user",
          os: "linux",
          home: synthHome,
          force: true,
          keepLegacy: true,
          io: capB.io,
        })
      ).exitCode,
    ).toBe(0);
    client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.mcpServers[ENTRY_NAME]).toBeUndefined();
    expect(client.mcpServers["yaw-mcp"]).toBeDefined();
  });

  it("cleans up a lingering allow-pattern even when the entry is already gone", async () => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    const settingsPath = join(settingsDir, "settings.json");
    writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: ["Bash(git *)", CLAUDE_CODE_ALLOW_PATTERN] } }));
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([settingsPath]);
    const allow = (JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { allow: string[] } }).permissions
      .allow;
    expect(allow).toEqual(["Bash(git *)"]);
    // The client was not launching yaw-mcp before this run, so the closing
    // line must not report that it stopped, nor ask for a restart.
    expect(cap.stdout()).toContain(
      `Done: Claude Code (user) had no yaw-mcp entry to remove; only the leftover ${CLAUDE_CODE_ALLOW_PATTERN} ` +
        "grant was removed. Your servers in ~/.yaw-mcp/bundles.json are untouched.",
    );
    expect(cap.stdout()).not.toContain("no longer launches yaw-mcp");
    expect(cap.stdout()).not.toContain("Restart it");
  });

  it.each([
    "the write fails",
    "the file changes mid-run",
  ] as const)("says nothing was removed when the lingering allow-pattern could not be taken out (%s)", async (how) => {
    const settingsDir = join(synthHome, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    const settingsPath = join(settingsDir, "settings.json");
    const seeded = JSON.stringify({ permissions: { allow: ["Bash(git *)", CLAUDE_CODE_ALLOW_PATTERN] } });
    writeFileSync(settingsPath, seeded);
    const cap = captureIo();
    let landed = seeded;
    const run = (): ReturnType<typeof runUninstall> =>
      runUninstall({
        clientId: "claude-code",
        scope: "user",
        os: "linux",
        home: synthHome,
        // No client config holds our entry, so settings.json is the only file
        // this run writes -- and, on the second arm, the confirmation is the
        // one point between its read and that write.
        ...(how === "the write fails" ? { force: true } : { promptAnswer: "y" }),
        io: cap.io,
      });
    let r: Awaited<ReturnType<typeof runUninstall>>;
    if (how === "the write fails") {
      atomicWriteSeam.beforeWrite = (path) => {
        if (path === settingsPath) throw new Error("EPERM: operation not permitted");
      };
      r = await run();
      expect(cap.stderr()).toContain(`warning -- failed to patch ${settingsPath}: EPERM: operation not permitted`);
    } else {
      // Another process rewrites settings.json while the prompt is up: the
      // fingerprint taken at the read no longer matches, so the patch is
      // skipped rather than written over the newer file.
      landed = JSON.stringify({ permissions: { allow: ["Bash(git *)", "Bash(ls *)", CLAUDE_CODE_ALLOW_PATTERN] } });
      const stdout = cap.io.stdout as unknown as { write: (chunk: string) => boolean };
      const realWrite = stdout.write.bind(stdout);
      let fired = false;
      stdout.write = (chunk: string): boolean => {
        if (!fired && String(chunk).includes("grant:")) {
          fired = true;
          writeFileSync(settingsPath, landed);
        }
        return realWrite(chunk);
      };
      r = await run();
      expect(fired).toBe(true);
      expect(cap.stderr()).toContain(`warning -- ${settingsPath} changed while uninstall was running`);
    }
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(readFileSync(settingsPath, "utf8")).toBe(landed);
    // Neither the grant nor an entry went, so the line says so: not "only the
    // leftover grant was removed", and not that the client stopped launching.
    expect(cap.stdout()).toContain(
      "Done: Claude Code (user) had no yaw-mcp entry to remove, and nothing was removed. " +
        "Your servers in ~/.yaw-mcp/bundles.json are untouched.",
    );
    expect(cap.stdout()).not.toContain("grant was removed");
    expect(cap.stdout()).not.toContain("no longer launches yaw-mcp");
  });

  it("leaves the legacy allow-wildcards alone -- the global list can serve a container this run never reads", async () => {
    await installFirst();
    const settingsPath = join(synthHome, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    settings.permissions.allow.push("mcp__yaw_mcp__*");
    writeFileSync(settingsPath, JSON.stringify(settings));
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const allow = (JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { allow: string[] } }).permissions
      .allow;
    expect(allow).toContain("mcp__yaw_mcp__*");
    expect(allow).not.toContain(CLAUDE_CODE_ALLOW_PATTERN);
  });

  it("refuses a malformed client config rather than rewriting bytes it could not parse", async () => {
    writeFileSync(join(synthHome, ".claude.json"), "{ not json");
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toMatch(/is not valid JSON/);
    // The shared remedy install, doctor and import print (unparseableConfigFix).
    expect(cap.stderr()).toContain("refusing to edit it; fix the JSON by hand, or move the file aside, then re-run.");
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe("{ not json");
  });

  it("refuses a non-object client config with the same shared remedy", async () => {
    writeFileSync(join(synthHome, ".claude.json"), "[]");
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toContain(
      "is not a JSON object -- refusing to edit it; fix the JSON by hand, or move the file aside, then re-run.",
    );
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe("[]");
  });

  it("removes the local-scope entry from projects[<dir>] without touching other projects", async () => {
    const other = join(synthCwd, "other");
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify(
        {
          projects: {
            [projectsKey(synthCwd)]: { mcpServers: { [ENTRY_NAME]: { command: "npx", args: [] } } },
            [projectsKey(other)]: { mcpServers: { [ENTRY_NAME]: { command: "npx", args: [] } } },
          },
        },
        null,
        2,
      ),
    );
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const client = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(client.projects[projectsKey(synthCwd)].mcpServers[ENTRY_NAME]).toBeUndefined();
    expect(client.projects[projectsKey(other)].mcpServers[ENTRY_NAME]).toBeDefined();
  });

  it("refuses --project-dir at a scope that resolves none (exit 2)", async () => {
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      projectDir: synthCwd,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toMatch(/cannot honor --project-dir/);
  });

  it("refuses Claude Desktop on Linux, like install does", async () => {
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-desktop",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.stderr()).toBe(
      "yaw-mcp uninstall: Claude Desktop on linux is not supported yet.\n" +
        "  Claude Desktop for Linux is in beta, and Anthropic has not documented where it reads claude_desktop_config.json.\n" +
        "  Remove the entry by hand if you added one.\n",
    );
  });

  it("says what it did NOT delete, so `uninstall` is not read as `wipe my servers`", async () => {
    await installFirst();
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain("bundles.json are untouched");
    expect(cap.stdout()).toContain("yaw-mcp install claude-code");
  });

  it("install -> uninstall -> install returns the file to the same entry", async () => {
    await installFirst();
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    const capU = captureIo();
    await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: capU.io,
    });
    const capI = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...capI.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const again = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(again.mcpServers[ENTRY_NAME]).toEqual(after.mcpServers[ENTRY_NAME]);
  });
});

describe("removePermissionsAllow", () => {
  it("returns the SAME object when there is nothing to drop", () => {
    const existing = { permissions: { allow: ["Bash(git *)"] } };
    expect(removePermissionsAllow(existing, [CLAUDE_CODE_ALLOW_PATTERN])).toBe(existing);
    const noPerms = { model: "x" };
    expect(removePermissionsAllow(noPerms, [CLAUDE_CODE_ALLOW_PATTERN])).toBe(noPerms);
    const nonArray = { permissions: { allow: "nope" } };
    expect(removePermissionsAllow(nonArray, [CLAUDE_CODE_ALLOW_PATTERN])).toBe(nonArray);
  });

  it("preserves every other key, every other element, and non-strings", () => {
    const out = removePermissionsAllow(
      { model: "x", permissions: { deny: ["y"], allow: ["Bash(git *)", CLAUDE_CODE_ALLOW_PATTERN, { rule: 1 }] } },
      [CLAUDE_CODE_ALLOW_PATTERN],
    );
    expect(out).toEqual({ model: "x", permissions: { deny: ["y"], allow: ["Bash(git *)", { rule: 1 }] } });
  });

  it("leaves an emptied allow as [] rather than deleting the key", () => {
    const out = removePermissionsAllow({ permissions: { allow: [CLAUDE_CODE_ALLOW_PATTERN] } }, [
      CLAUDE_CODE_ALLOW_PATTERN,
    ]);
    expect(out).toEqual({ permissions: { allow: [] } });
  });
});

// --- ship-readiness gaps ----------------------------------------------------

describe("INSTALL_USAGE -- the flags in the synopsis are explained", () => {
  it("says what --force, --skip and --dry-run do", () => {
    // They appear in the synopsis line, so a reader knows they exist and has
    // no way to learn what they do -- and two of the three decide what happens
    // to an entry that is already in the user's config.
    for (const phrase of ["--force", "--skip", "--dry-run"]) {
      expect(INSTALL_USAGE).toContain(phrase);
    }
    // Not just NAMED: each carries a description on its own line.
    const explained = INSTALL_USAGE.split("\n").filter((l) => /^\s+--(force|skip|dry-run)\b/.test(l));
    expect(explained.length).toBeGreaterThanOrEqual(3);
    for (const line of explained) {
      // "  --force   <something>" -- the flag plus prose, not a bare mention.
      expect(line.replace(/^\s+--[a-z-]+\s*/, "").length).toBeGreaterThan(10);
    }
  });
});

describe("a DIRECTORY at the client config path", () => {
  it("is named as a directory by install, not as a raw errno", async () => {
    // `add` already says "is a directory, not a file -- move or remove it".
    // install surfaced "cannot read <path>: EISDIR: illegal operation on a
    // directory, read", which reads as a permissions fault and sends the user
    // to chmod something that is not a file.
    mkdirSync(join(synthHome, ".claude.json"), { recursive: true });
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: { ...cap.io, isTTY: false },
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toContain("is a directory, not a file");
    expect(cap.stderr()).not.toContain("EISDIR");
  });

  it("is named the same way by uninstall", async () => {
    mkdirSync(join(synthHome, ".claude.json"), { recursive: true });
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: { ...cap.io, isTTY: false },
    });
    expect(r.exitCode).toBe(1);
    expect(cap.stderr()).toContain("is a directory, not a file");
    expect(cap.stderr()).not.toContain("EISDIR");
  });
});

// The splice into an EXISTING client config must leave every other member's
// bytes where they were. It used to re-render the entry before ours (expanded
// onto new lines in a 2-space step inside a 4-space file) and hand that entry's
// `// comment` to ours; uninstall deleted a comment trailing the entry before
// ours. Whole-file toBe on purpose: the parsed VALUES were always right.
describe("install / uninstall keep the neighbouring entries' bytes", () => {
  const lf = (...lines: string[]): string => lines.join("\n");

  it("cursor: install adds one separator comma and our lines; uninstall restores the file exactly", async () => {
    const path = join(synthHome, ".cursor", "mcp.json");
    mkdirSync(join(synthHome, ".cursor"), { recursive: true });
    const sibling =
      '        "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] }';
    const before = lf("{", '    "mcpServers": {', `${sibling} // fs server`, "    }", "}", "");
    writeFileSync(path, before, "utf8");

    const inst = captureIo();
    const r = await runInstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: inst.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    const after = readFileSync(path, "utf8");
    // The entry's VALUE is pinned elsewhere; here it is rendered back in the
    // file's own 4-space step at the sibling's indent, which is the point.
    const entry = (parseJsonc(after) as { mcpServers: Record<string, unknown> }).mcpServers[ENTRY_NAME];
    const rendered = JSON.stringify(entry, null, 4).split("\n").join("\n        ");
    expect(after).toBe(
      lf(
        "{",
        '    "mcpServers": {',
        `${sibling}, // fs server`,
        `        "${ENTRY_NAME}": ${rendered}`,
        "    }",
        "}",
        "",
      ),
    );

    const un = captureIo();
    const u = await runUninstall({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: un.io,
    });
    expect(u.exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("gemini-cli: uninstall removes exactly our line; the comments around it survive", async () => {
    const path = join(synthHome, ".gemini", "settings.json");
    mkdirSync(join(synthHome, ".gemini"), { recursive: true });
    const head = [
      "{",
      '  "theme": "dark", // mine',
      '  "mcpServers": {',
      '    "filesystem": { "command": "x" }, // keep me',
    ];
    const tail = ['    "other": { "command": "y" } /* tail */', "  }", "}", ""];
    writeFileSync(
      path,
      lf(...head, `    "${ENTRY_NAME}": { "command": "npx", "args": ["-y", "@yawlabs/mcp"] },`, ...tail),
      "utf8",
    );
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "gemini-cli",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(lf(...head, ...tail));
  });

  it("claude-code: the permissions.allow patch splices ONE element, leaving the list's own shape", async () => {
    // The patch used to write the whole `allow` VALUE, so a one-line list was
    // re-rendered across four lines and -- the reason this changed -- every
    // comment INSIDE the list was deleted. It now edits the single member in
    // the original bytes: the list stays on its line, and the trailing comment
    // stays where the user put it.
    const settingsPath = join(synthHome, ".claude", "settings.json");
    mkdirSync(join(synthHome, ".claude"), { recursive: true });
    const open = ["{", "    // user settings", '    "model": "opus", // pinned', '    "permissions": {'];
    const close = ['        "deny": []', "    }", "}", ""];
    writeFileSync(settingsPath, lf(...open, '        "allow": ["Bash(ls)"], // mine', ...close), "utf8");
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(settingsPath, "utf8")).toBe(
      lf(...open, `        "allow": ["Bash(ls)",${JSON.stringify(CLAUDE_CODE_ALLOW_PATTERN)}], // mine`, ...close),
    );
  });

  it("claude-code: a comment INSIDE permissions.allow survives an install and an uninstall", async () => {
    // The regression the element splice exists for. An allow-list is exactly
    // the kind of list people annotate per pattern, and the whole-array write
    // took those notes with it -- on the way in AND on the way out.
    const settingsPath = join(synthHome, ".claude", "settings.json");
    mkdirSync(join(synthHome, ".claude"), { recursive: true });
    const before = lf(
      "{",
      '  "permissions": {',
      '    "allow": [',
      "      // the team agreed on this one",
      '      "Bash(ls:*)"',
      "    ]",
      "  }",
      "}",
      "",
    );
    writeFileSync(settingsPath, before, "utf8");
    const installed = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      io: captureIo().io,
      oamProbe: OAM_ABSENT,
    });
    expect(installed.exitCode).toBe(0);
    expect(readFileSync(settingsPath, "utf8")).toBe(
      lf(
        "{",
        '  "permissions": {',
        '    "allow": [',
        "      // the team agreed on this one",
        '      "Bash(ls:*)",',
        `      ${JSON.stringify(CLAUDE_CODE_ALLOW_PATTERN)}`,
        "    ]",
        "  }",
        "}",
        "",
      ),
    );
    const removed = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      io: captureIo().io,
    });
    expect(removed.exitCode).toBe(0);
    // Back to the original bytes, comment included.
    expect(readFileSync(settingsPath, "utf8")).toBe(before);
  });
});

describe("Claude Code local scope -- a lower-case --project-dir drive letter", () => {
  // Claude Code looks projects[] up under its cwd as the shell reported it,
  // and Git Bash / PowerShell report "C:" even after `cd c:/...`. A
  // lower-case --project-dir used to write a "c:/..." key: install printed
  // Done, and --list handed the SAME lower-case dir agreed (same wrong key),
  // so only a probe from the directory as the shell spells it -- which is
  // what Claude Code does -- came up empty. Windows-only: on a POSIX runner
  // "c:..." is not a drive path at all.
  it.runIf(process.platform === "win32")(
    "install writes the upper-case key, and --list, doctor and uninstall all find it",
    async () => {
      // mkdtemp under tmpdir(): an upper-case drive, as the shell reports it.
      expect(synthCwd).toMatch(/^[A-Z]:/);
      const lowerDir = synthCwd[0].toLowerCase() + synthCwd.slice(1);
      const key = projectsKey(synthCwd);
      expect(key).toMatch(/^[A-Z]:\//);

      const inst = captureIo();
      const r = await runInstall({
        clientId: "claude-code",
        scope: "local",
        os: "windows",
        home: synthHome,
        cwd: synthCwd,
        projectDir: lowerDir,
        io: inst.io,
        oamProbe: OAM_ABSENT,
        bundlesSummary: BUNDLES_EMPTY,
      });
      expect(r.exitCode).toBe(0);
      const written = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
      // Byte-exact, and the ONLY key: no lower-case sibling beside it.
      expect(Object.keys(written.projects)).toEqual([key]);
      expect(written.projects[key].mcpServers[ENTRY_NAME]).toBeDefined();

      const localRow = (out: string): string =>
        out.split("\n").find((l) => /^\s*Claude Code\s+local\s/.test(l)) ?? "(no Claude Code local row)";
      // --list from the directory as the shell spells it (upper-case drive),
      // i.e. where Claude Code itself runs...
      const listHere = captureIo();
      await runInstall({ listOnly: true, os: "windows", home: synthHome, cwd: synthCwd, io: listHere.io });
      expect(localRow(listHere.stdout())).toMatch(/\binstalled\s*$/);
      expect(localRow(listHere.stdout())).not.toMatch(/not installed/);
      // ...and handed the same lower-case --project-dir install got.
      const listLower = captureIo();
      await runInstall({
        listOnly: true,
        os: "windows",
        home: synthHome,
        cwd: synthCwd,
        projectDir: lowerDir,
        io: listLower.io,
      });
      expect(localRow(listLower.stdout())).toMatch(/\binstalled\s*$/);
      expect(localRow(listLower.stdout())).not.toMatch(/not installed/);

      // doctor, from the directory as the shell spells it.
      const doctorOut: string[] = [];
      await runDoctor({
        cwd: synthCwd,
        home: synthHome,
        env: {},
        os: "windows",
        out: (s) => doctorOut.push(s),
        err: () => {},
        oamProbe: OAM_ABSENT,
        skipRegistryCheck: true,
      });
      expect(doctorOut.join("")).toContain(`Claude Code (local): OK -- has "${ENTRY_NAME}" entry`);

      // uninstall handed the lower-case dir removes exactly what install wrote.
      const un = captureIo();
      const u = await runUninstall({
        clientId: "claude-code",
        scope: "local",
        os: "windows",
        home: synthHome,
        cwd: synthCwd,
        projectDir: lowerDir,
        force: true,
        io: un.io,
      });
      expect(u.exitCode).toBe(0);
      const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
      expect(Object.keys(after.projects)).toEqual([key]);
      expect(after.projects[key].mcpServers?.[ENTRY_NAME]).toBeUndefined();
    },
  );
});

describe("Claude Code local scope -- an entry under the OTHER drive-letter case", () => {
  // The upgrade path off v1.0.0. That version wrote the projects[] key with
  // whatever drive-letter case it was handed, so `--project-dir c:/repo` left
  // projects["c:/repo"].mcpServers.mcp in ~/.claude.json plus mcp__mcp__* in
  // the project's .claude/settings.local.json. This version writes the
  // upper-case key -- and reading only that key is how uninstall came to strip
  // the grant, print "Done: Claude Code no longer launches yaw-mcp", and leave
  // the entry a cmd-started session still reads.
  //
  // Windows-only for the same reason the rest of the drive-case suite is: on a
  // POSIX runner "c:/x" is not a drive path, so resolveInstallPath resolves it
  // against the cwd and no drive key is ever built. The fold itself is pinned
  // platform-independently in install-targets.test.ts.
  const win32 = process.platform === "win32";

  /** ~/.claude.json as v1.0.0 left it: the entry under the lower-case key,
   *  plus two entries for an unrelated project (in BOTH cases) that nothing
   *  here may touch. */
  const seedLegacyConfig = (lowerKey: string): { otherUpper: string; otherLower: string } => {
    const otherUpper = "C:/somewhere/else";
    const otherLower = "c:/somewhere/else";
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify(
        {
          projects: {
            [lowerKey]: {
              mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } },
            },
            [otherUpper]: { mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["other-upper"] } } },
            [otherLower]: { mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["other-lower"] } } },
          },
        },
        null,
        2,
      ),
    );
    return { otherUpper, otherLower };
  };

  const lowerOf = (key: string): string => key[0].toLowerCase() + key.slice(1);

  it.runIf(win32)("uninstall clears the sibling entry AND the grant, and only then prints Done", async () => {
    const upperKey = projectsKey(synthCwd);
    const lowerKey = lowerOf(upperKey);
    expect(lowerKey).not.toBe(upperKey);
    const { otherUpper, otherLower } = seedLegacyConfig(lowerKey);
    const settingsPath = join(synthCwd, ".claude", "settings.local.json");
    mkdirSync(join(synthCwd, ".claude"), { recursive: true });
    writeFileSync(
      settingsPath,
      JSON.stringify({ permissions: { allow: ["Bash(git *)", CLAUDE_CODE_ALLOW_PATTERN] } }, null, 2),
    );

    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "local",
      os: "windows",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    // The bug, stated as an assertion: the first run used to see only the
    // canonical key, so it removed the grant, said Done, and left the entry.
    expect(out).not.toMatch(/Nothing to do/);
    expect(out).toContain(`Removed the "${ENTRY_NAME}" entry under projects[${JSON.stringify(lowerKey)}].`);
    expect(out).toContain("Done: Claude Code no longer launches yaw-mcp");

    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(after.projects[lowerKey].mcpServers[ENTRY_NAME]).toBeUndefined();
    expect(JSON.parse(readFileSync(settingsPath, "utf8")).permissions.allow).toEqual(["Bash(git *)"]);
    // Two keys that differ from this project's in a NON-drive character are a
    // different project -- in both drive cases -- and keep their entries.
    expect(after.projects[otherUpper].mcpServers[ENTRY_NAME].args).toEqual(["other-upper"]);
    expect(after.projects[otherLower].mcpServers[ENTRY_NAME].args).toEqual(["other-lower"]);

    // Second run: now there genuinely is nothing, and it says so.
    const cap2 = captureIo();
    const r2 = await runUninstall({
      clientId: "claude-code",
      scope: "local",
      os: "windows",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      force: true,
      io: cap2.io,
    });
    expect(r2.exitCode).toBe(0);
    expect(cap2.stdout()).toContain("Nothing to do");
  });

  it.runIf(win32)("uninstall names the sibling key in the removal preview", async () => {
    const lowerKey = lowerOf(projectsKey(synthCwd));
    seedLegacyConfig(lowerKey);
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "local",
      os: "windows",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      dryRun: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.stdout()).toContain(`entry:    "${ENTRY_NAME}" under projects[${JSON.stringify(lowerKey)}]`);
    expect(r.wouldWrite).toContain(join(synthHome, ".claude.json"));
    // A dry run promises, it does not do.
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(after.projects[lowerKey].mcpServers[ENTRY_NAME]).toBeDefined();
  });

  it.runIf(win32)("doctor and --list report the entry and name the key it is under", async () => {
    const lowerKey = lowerOf(projectsKey(synthCwd));
    seedLegacyConfig(lowerKey);

    const doctorOut: string[] = [];
    await runDoctor({
      cwd: synthCwd,
      home: synthHome,
      env: {},
      os: "windows",
      out: (s) => doctorOut.push(s),
      err: () => {},
      oamProbe: OAM_ABSENT,
      skipRegistryCheck: true,
    });
    const doctorText = doctorOut.join("");
    // Not "not configured": the entry is real, it is just under the other
    // spelling -- and the line says which.
    expect(doctorText).toContain(`Claude Code (local): OK -- has "${ENTRY_NAME}" entry`);
    expect(doctorText).toContain(`found under projects[${JSON.stringify(lowerKey)}]`);

    const list = captureIo();
    await runInstall({ listOnly: true, os: "windows", home: synthHome, cwd: synthCwd, io: list.io });
    const listText = list.stdout();
    const localRow = listText.split("\n").find((l) => /^\s*Claude Code\s+local\s/.test(l)) ?? "(no row)";
    expect(localRow).toMatch(/installed \(other drive case\)\s*$/);
    expect(listText).toContain(`under projects[${JSON.stringify(lowerKey)}]`);
  });

  it.runIf(win32)("install writes the canonical key, leaves the sibling, and reports it", async () => {
    const upperKey = projectsKey(synthCwd);
    const lowerKey = lowerOf(upperKey);
    seedLegacyConfig(lowerKey);

    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "local",
      os: "windows",
      home: synthHome,
      cwd: synthCwd,
      projectDir: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).toContain(`also has a "${ENTRY_NAME}" entry under projects[${JSON.stringify(lowerKey)}]`);
    expect(out).toContain("yaw-mcp uninstall claude-code --scope local");

    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    // The canonical key is written...
    expect(after.projects[upperKey].mcpServers[ENTRY_NAME]).toBeDefined();
    // ...and the sibling is left exactly as it was. Deleting it would unwire
    // the one kind of session that can read it and give that session nothing
    // back -- install adds, uninstall subtracts.
    expect(after.projects[lowerKey].mcpServers[ENTRY_NAME].args).toEqual(["-y", "@yawlabs/mcp@latest"]);
  });

  it.runIf(win32)("leaves a UNC project key alone, including one differing only in case", async () => {
    // A UNC path has no drive letter, so nothing folds and a host name
    // differing only in case is a DIFFERENT key. Win32-only because
    // resolveInstallSite resolves the project dir against the real cwd, which
    // rewrites a foreign-shaped path on the other platform -- the POSIX half
    // of the same claim is pinned platform-independently in
    // install-targets.test.ts.
    const key = "//server/share/repo";
    const otherHost = "//Server/share/repo";
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({
        projects: {
          [key]: { mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["mine"] } } },
          [otherHost]: { mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["theirs"] } } },
        },
      }),
    );
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "local",
      os: "windows",
      home: synthHome,
      cwd: synthCwd,
      projectDir: "\\\\server\\share\\repo",
      force: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(after.projects[key].mcpServers[ENTRY_NAME]).toBeUndefined();
    expect(after.projects[otherHost].mcpServers[ENTRY_NAME].args).toEqual(["theirs"]);
    // No key was named in the output, because none of this is a case variant.
    expect(cap.stdout()).not.toContain("under projects[");
  });

  it("does not claim Done while a legacy entry the user asked to keep still launches yaw-mcp", async () => {
    // The same false-all-clear class, from the other direction: --keep-legacy
    // leaves a pre-rename entry the client still launches, in a container this
    // very run read. The Done line speaks for the containers the run's own
    // scope reads -- not for the whole file, which can also hold another
    // scope's or another project's wiring -- and this is one of them.
    writeFileSync(
      join(synthHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
          "mcp.hosting": { command: "npx", args: ["-y", "@yawlabs/mcp@0.1.0"] },
        },
      }),
    );
    const cap = captureIo();
    const r = await runUninstall({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: synthHome,
      force: true,
      keepLegacy: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(out).not.toContain("no longer launches yaw-mcp");
    expect(out).toContain('still launches yaw-mcp through the legacy "mcp.hosting" entry');
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(after.mcpServers[ENTRY_NAME]).toBeUndefined();
    expect(after.mcpServers["mcp.hosting"]).toBeDefined();
  });
});

/** %APPDATA% as this suite SEEDS it and as it hands it to install -- one
 *  helper, so the fixture and the option cannot drift apart. */
const clineAppData = (home: string): string => join(home, "AppData", "Roaming");

/** Every platform the Cline fan-out has to work on, and where each keeps an
 *  editor's `User/` tree -- `editorRoot` in target-cline.ts, read from the
 *  outside.
 *
 *  Parameterised rather than pinned to one value, because a fixture built for
 *  ONE layout does not fail loudly on the others: it seeds a directory that is
 *  not the site's `detectDir`, so the editor site is simply never detected and
 *  every copy assertion below goes red. Seeded at %APPDATA% with no `os`
 *  passed, this suite passed on Windows and was dead weight on macOS and
 *  Linux -- the fan-out was proven on the runner's platform alone. */
const CLINE_PLATFORMS: Array<{ os: InstallOS; editorRoot: (home: string) => string }> = [
  { os: "windows", editorRoot: (home) => join(clineAppData(home), "Code") },
  { os: "macos", editorRoot: (home) => join(home, "Library", "Application Support", "Code") },
  { os: "linux", editorRoot: (home) => join(home, ".config", "Code") },
];

describe.each(CLINE_PLATFORMS)("runInstall / runUninstall -- a target whose one scope is SEVERAL files ($os)", ({
  os: targetOs,
  editorRoot,
}) => {
  // Cline is the only row with a `sites` hook: a shared file the CLI and the
  // extension's newer runtime read, plus one copy under each editor whose
  // Cline extension storage exists. Its `notes` -- which install prints
  // verbatim -- say install writes the shared file "and each editor copy it
  // finds", and before the fan-out was wired that sentence was false: measured
  // on a seeded VS Code storage directory, only the shared file was written.
  /** The editor copy, built from the SAME two pieces target-cline.ts builds
   *  it from: THIS platform's editor root, then the extension's globalStorage
   *  beneath it. Hardcoding one platform's root is how the fan-out came to be
   *  proven on Windows alone -- see CLINE_PLATFORMS. */
  const editorCopyPath = (home: string): string =>
    join(editorRoot(home), "User", "globalStorage", "saoudrizwan.claude-dev", "settings", "cline_mcp_settings.json");

  /** The editor copy's path, its storage directory created so the site is
   *  DETECTED (that directory existing is what says the extension has run
   *  there). */
  function seedEditorStorage(home: string): string {
    mkdirSync(dirname(editorCopyPath(home)), { recursive: true });
    return editorCopyPath(home);
  }

  const sharedPath = (home: string): string => join(home, ".cline", "data", "settings", "cline_mcp_settings.json");

  function clineOpts(home: string, extra: Record<string, unknown> = {}) {
    return {
      clientId: "cline" as const,
      home,
      // Explicit, never the runner's platform: `os` is what target-cline.ts
      // resolves the editor root from, so leaving it implicit pins the whole
      // fan-out to whichever box the suite happens to run on.
      os: targetOs,
      appData: clineAppData(home),
      // Never the developer's real `oam --version`: the assertions here are
      // entry-shape-agnostic, but an unpinned probe is a spawn per run whose
      // cost (up to its timeout) is whatever the host's oam does.
      oamProbe: OAM_ABSENT,
      suppressBundlesNote: true,
      ...extra,
    };
  }

  it("writes the shared file AND every editor copy it finds", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toContain(sharedPath(home));
      expect(r.written).toContain(copy);
      // The same entry in both, under the row's own container key.
      const entryOf = (p: string): unknown =>
        (JSON.parse(readFileSync(p, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers[ENTRY_NAME];
      expect(entryOf(copy)).toEqual(entryOf(sharedPath(home)));
      expect(entryOf(copy)).toBeDefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("writes only the shared file when no editor has Cline storage", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([sharedPath(home)]);
      expect(existsSync(editorCopyPath(home))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names every copy it would write under --dry-run, and writes none", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home, { dryRun: true }), io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([]);
      expect(r.wouldWrite).toContain(copy);
      expect(existsSync(copy)).toBe(false);
      expect(existsSync(sharedPath(home))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("leaves a copy whose entry DIFFERS alone, and says which", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      // Somebody's own launch entry at our key. Not ours to replace without a
      // flag -- the primary site would refuse it off a TTY too.
      writeFileSync(copy, `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "theirs" } } }, null, 2)}\n`);
      const before = readFileSync(copy, "utf8");
      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      // The shared file is still written: the primary install succeeded.
      expect(r.exitCode).toBe(0);
      expect(r.written).toContain(sharedPath(home));
      expect(r.written).not.toContain(copy);
      expect(readFileSync(copy, "utf8")).toBe(before);
      expect(cap.stderr()).toMatch(/already has a differing "mcp" entry/);
      expect(cap.stderr()).toContain(copy);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--repair brings that copy up to date without a second prompt", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      writeFileSync(copy, `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "theirs" } } }, null, 2)}\n`);
      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home, { repair: true }), io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toContain(copy);
      const written = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, { command: string }> };
      expect(written.mcpServers[ENTRY_NAME].command).not.toBe("theirs");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uninstall clears the copy too, so no editor is left launching yaw-mcp", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      const installed = await runInstall({ ...clineOpts(home), io: captureIo().io });
      expect(installed.written).toContain(copy);
      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toContain(copy);
      const after = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(Object.keys(after.mcpServers)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // Each copy is composed from ITS OWN stored entry.
  //
  // The fan-out used to hand every copy the entry composed for the PRIMARY
  // site, which lost data in both directions and said nothing: measured on a
  // temp HOME, `install cline --repair` over an editor copy holding
  // `disabled: true` and an env of its own rewrote that copy as bare
  // `{command, args}` -- re-enabling a server the user had switched off, the
  // exact regression target-cline.ts's `carry` hook exists to prevent -- while
  // the primary's env was pushed INTO the copy, so a per-site secret was both
  // dropped and replaced by another site's.
  // -------------------------------------------------------------------------

  const entryIn = (p: string): Record<string, unknown> =>
    (JSON.parse(readFileSync(p, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> }).mcpServers[
      ENTRY_NAME
    ];

  /** Merge fields onto the entry a completed install left in one file, so each
   *  site can be given a carry of its own. */
  function amendEntry(p: string, extra: Record<string, unknown>): void {
    const doc = JSON.parse(readFileSync(p, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    doc.mcpServers[ENTRY_NAME] = { ...doc.mcpServers[ENTRY_NAME], ...extra };
    writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`);
  }

  it("--repair carries each copy's OWN disabled flag and env, and never the primary's", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      amendEntry(sharedPath(home), { env: { PRIMARY_ONLY: "p" } });
      amendEntry(copy, { disabled: true, env: { COPY_ONLY: "c" } });

      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home, { repair: true }), io: cap.io });
      expect(r.exitCode).toBe(0);
      // The copy keeps both of its own carries...
      expect(entryIn(copy).disabled).toBe(true);
      expect(entryIn(copy).env).toEqual({ COPY_ONLY: "c" });
      // ...and neither site's env reaches the other.
      expect(entryIn(sharedPath(home)).env).toEqual({ PRIMARY_ONLY: "p" });
      expect(entryIn(sharedPath(home)).disabled).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--force drops a copy's carry, exactly as it drops the primary's", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      amendEntry(sharedPath(home), { env: { PRIMARY_ONLY: "p" } });
      amendEntry(copy, { disabled: true, env: { COPY_ONLY: "c" } });

      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home, { force: true }), io: cap.io });
      expect(r.exitCode).toBe(0);
      // --force is documented as overwriting whatever is there. It says that of
      // the primary, so it has to mean it of a copy too.
      expect(entryIn(copy).disabled).toBeUndefined();
      expect(entryIn(copy).env).toBeUndefined();
      expect(entryIn(sharedPath(home)).env).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("reads \"already correct\" against the copy's own composed entry, not the primary's", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      amendEntry(copy, { disabled: true });
      const before = readFileSync(copy, "utf8");

      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      expect(r.exitCode).toBe(0);
      // A carried field is not drift: compared against the PRIMARY's entry this
      // copy differs forever, and an unauthorised re-run warned about a
      // difference no re-run could settle.
      expect(cap.stdout()).toContain(`The "${ENTRY_NAME}" entry in ${copy}`);
      expect(cap.stdout()).toContain("is already correct");
      expect(cap.stderr()).not.toMatch(/already has a differing/);
      expect(readFileSync(copy, "utf8")).toBe(before);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not call a copy "already correct" when its client cannot load the file', async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      // cline_mcp_settings.json is strict JSON: with a comment in it Cline
      // loads no server from this copy, matching entry or not.
      const commented = `// mine\n${readFileSync(copy, "utf8")}`;
      writeFileSync(copy, commented, "utf8");

      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      // Best-effort, like every other extra-site failure: a warning, exit 0.
      expect(r.exitCode).toBe(0);
      expect(cap.stdout()).not.toContain(`The "${ENTRY_NAME}" entry in ${copy}`);
      expect(cap.stderr()).toContain(`warning -- ${copy} (`);
      expect(cap.stderr()).toContain("has comments or trailing commas");
      expect(cap.stderr()).toContain("left unchanged");
      expect(readFileSync(copy, "utf8")).toBe(commented);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // --keep-legacy reaches the copies, and every removal line names the key it
  // actually took out.
  // -------------------------------------------------------------------------

  const LEGACY = "mcp.hosting";

  it("uninstall --keep-legacy leaves a copy's legacy entry alone", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      const doc = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      doc.mcpServers[LEGACY] = { command: "old" };
      writeFileSync(copy, `${JSON.stringify(doc, null, 2)}\n`);

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, keepLegacy: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      const after = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      // The flag is honoured on the primary site; a copy it silently violates
      // is a flag that does not mean what uninstall's help says it means.
      expect(after.mcpServers[LEGACY]).toEqual({ command: "old" });
      expect(after.mcpServers[ENTRY_NAME]).toBeUndefined();
      expect(cap.stdout()).not.toContain(`Removed the legacy "${LEGACY}" entry from ${copy}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("uninstall --keep-legacy does not rewrite a legacy-ONLY copy, nor claim it removed our entry", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      // This copy has never held our key -- only a pre-rename one.
      writeFileSync(copy, `${JSON.stringify({ mcpServers: { [LEGACY]: { command: "old" } } }, null, 2)}\n`);
      const before = readFileSync(copy, "utf8");

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, keepLegacy: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(readFileSync(copy, "utf8")).toBe(before);
      expect(r.written).not.toContain(copy);
      // Naming a key the file never had is worse than saying nothing -- and a
      // copy with nothing to do is SILENT, not a warning about an empty edit.
      expect(cap.stdout()).not.toContain(`Removed the "${ENTRY_NAME}" entry from ${copy}`);
      expect(cap.stderr()).not.toContain(copy);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names the legacy key it takes out of a copy, not ours", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      writeFileSync(copy, `${JSON.stringify({ mcpServers: { [LEGACY]: { command: "old" } } }, null, 2)}\n`);

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      const after = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(Object.keys(after.mcpServers)).toEqual([]);
      expect(cap.stdout()).toContain(`Removed the legacy "${LEGACY}" entry from ${copy}`);
      expect(cap.stdout()).not.toContain(`Removed the "${ENTRY_NAME}" entry from ${copy}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("trims a legacy key out of a copy whose entry is otherwise already correct", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      // Our entry in this copy is byte-for-byte what a re-run would write --
      // the `already correct` branch -- with a pre-rename key beside it. Both
      // keys launch a broker, which is the duplicate-broker state the trim
      // exists to prevent, so `already correct` is not an answer this file can
      // have. Measured before the branch carried `&& !trimLegacy`: the copy was
      // reported correct and kept both keys, while the PRIMARY site trimmed its
      // own -- one command, two answers, in the same run.
      const doc = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      doc.mcpServers[LEGACY] = { command: "old" };
      writeFileSync(copy, `${JSON.stringify(doc, null, 2)}\n`);

      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toContain(copy);
      const after = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(after.mcpServers[LEGACY]).toBeUndefined();
      expect(after.mcpServers[ENTRY_NAME]).toBeDefined();
      expect(cap.stdout()).not.toContain(`The "${ENTRY_NAME}" entry in ${copy}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // The Done line names a server only when some file got one -- the shared
  // file or a copy. Cline's `reload` is "live", so the two wordings are "starts
  // the server" and "picks the change up".
  // -------------------------------------------------------------------------

  const CLINE_SERVER_DONE =
    "\nDone: Cline is configured. Cline starts the server when the file is saved -- no restart needed.";
  const CLINE_CHANGE_DONE =
    "\nDone: Cline is configured. Cline picks the change up when the file is saved -- no restart needed.";

  it("names the change, not a server, when the only write is a legacy trim in a copy", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      // The shared file is already correct and so is the copy's entry; the one
      // thing to do is the pre-rename key beside it, which is not a server this
      // run adds.
      const doc = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      doc.mcpServers[LEGACY] = { command: "old" };
      writeFileSync(copy, `${JSON.stringify(doc, null, 2)}\n`);

      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([copy]);
      expect(cap.stdout()).toContain(CLINE_CHANGE_DONE);
      expect(cap.stdout()).not.toContain("starts the server");
      expect(cap.stdout()).not.toContain("new MCP server");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the server wording when a copy gets the entry and the shared file needs nothing", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      // Installed before the editor appeared, so the copy has no entry yet --
      // this run writes one there, and that is a server the copy's Cline starts.
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      const copy = seedEditorStorage(home);

      const cap = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([copy]);
      expect(cap.stdout()).toContain(CLINE_SERVER_DONE);
      expect(cap.stdout()).not.toContain("picks the change up");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("ends a CRLF copy with no final line break in CRLF, on install and on uninstall", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      const bareLfs = (text: string): number => (text.match(/(?<!\r)\n/g) ?? []).length;
      writeFileSync(copy, ["{", '  "mcpServers": {', '    "other": { "command": "node" }', "  }", "}"].join("\r\n"));
      const installed = await runInstall({ ...clineOpts(home), io: captureIo().io });
      expect(installed.written).toContain(copy);
      const afterInstall = readFileSync(copy, "utf8");
      expect(entryIn(copy)).toBeDefined();
      expect(bareLfs(afterInstall)).toBe(0);
      expect(afterInstall.endsWith("}\r\n")).toBe(true);

      // The copy's own removal path, over the same shape: no final line break.
      writeFileSync(copy, afterInstall.slice(0, -2));
      const removed = await runUninstall({ ...clineOpts(home), force: true, io: captureIo().io });
      expect(removed.written).toContain(copy);
      const afterUninstall = readFileSync(copy, "utf8");
      expect(entryIn(copy)).toBeUndefined();
      expect(bareLfs(afterUninstall)).toBe(0);
      expect(afterUninstall.endsWith("}\r\n")).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // --dry-run may not promise a write the live run refuses.
  // -------------------------------------------------------------------------

  it("--dry-run refuses a copy its client cannot load, exactly as the live run does", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      // cline_mcp_settings.json is strict JSON: this parses leniently (so the
      // entries are visible) but Cline's own JSON.parse rejects it, so nothing
      // in it is loading and the write facade refuses to add to it.
      const COMMENTED = [
        "{",
        "  // mine",
        '  "mcpServers": {',
        '    "other": { "command": "node" }',
        "  }",
        "}",
        "",
      ].join("\n");
      writeFileSync(copy, COMMENTED);

      const dry = captureIo();
      const preview = await runInstall({ ...clineOpts(home, { dryRun: true }), io: dry.io });
      expect(preview.exitCode).toBe(0);
      // The refusal is raised by rendering the edit, which the preview used to
      // short-circuit past -- so it named this file as one it would write.
      expect(preview.wouldWrite).not.toContain(copy);
      expect(dry.stdout()).not.toContain(`Would also write the "${ENTRY_NAME}" entry to ${copy}`);
      expect(dry.stderr()).toContain(copy);
      expect(dry.stderr()).toMatch(/refusing to write into it/);
      expect(readFileSync(copy, "utf8")).toBe(COMMENTED);

      const live = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: live.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).not.toContain(copy);
      expect(live.stderr()).toMatch(/refusing to write into it/);
      expect(readFileSync(copy, "utf8")).toBe(COMMENTED);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--dry-run names a stale copy even when the shared file is already correct", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      // Install with no editor storage, then let the editor appear -- the
      // ordinary order of events for anyone who wires yaw-mcp before they
      // install the Cline extension.
      const first = await runInstall({ ...clineOpts(home), io: captureIo().io });
      expect(first.written).toEqual([sharedPath(home)]);
      const copy = seedEditorStorage(home);

      const dry = captureIo();
      const preview = await runInstall({ ...clineOpts(home, { dryRun: true }), io: dry.io });
      expect(preview.exitCode).toBe(0);
      // Measured before the extra-site pass moved above the "nothing to do"
      // return: this preview said `wouldWrite: []` and "Nothing to do ...
      // already configured", and the live run a second later wrote the copy.
      expect(preview.wouldWrite).toContain(copy);
      expect(dry.stdout()).toContain(`Would also write the "${ENTRY_NAME}" entry to ${copy}`);
      expect(dry.stdout()).not.toContain("Nothing to do");
      expect(existsSync(copy)).toBe(false);

      // The promise the preview just made, kept: the live run writes that copy
      // and nothing else, because the shared file really is already correct.
      const live = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: live.io });
      expect(r.written).toEqual([copy]);
      expect(preview.wouldWrite).toEqual(r.written);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--dry-run names a copy that needs only a legacy trim, with the shared file already correct", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      // The copy's "mcp" entry is already correct; the one thing to do in it is
      // the pre-rename key beside it. That write re-splices the entry with the
      // same value, so the copy is in the pass's `touched` and not its
      // `entryWrites` -- and the preview has to read `touched`, the list of
      // files the live run writes. Read from `entryWrites`, this preview said
      // "Nothing to do" with `wouldWrite: []` while the live run a second
      // later rewrote the copy.
      const doc = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      doc.mcpServers[LEGACY] = { command: "old" };
      writeFileSync(copy, `${JSON.stringify(doc, null, 2)}\n`);
      const before = readFileSync(copy, "utf8");

      const dry = captureIo();
      const preview = await runInstall({ ...clineOpts(home, { dryRun: true }), io: dry.io });
      expect(preview.exitCode).toBe(0);
      expect(preview.wouldWrite).toEqual([copy]);
      const named = `Would also write the "${ENTRY_NAME}" entry to ${copy} (VS Code).`;
      expect(
        dry
          .stdout()
          .split("\n")
          .filter((l) => l === named),
      ).toHaveLength(1);
      expect(dry.stdout()).not.toContain("Nothing to do");
      expect(readFileSync(copy, "utf8")).toBe(before);

      // The promise kept: the live run writes that copy and only that copy,
      // and the legacy key is what came out of it.
      const live = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: live.io });
      expect(r.written).toEqual(preview.wouldWrite);
      const after = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(after.mcpServers[LEGACY]).toBeUndefined();
      expect(after.mcpServers[ENTRY_NAME]).toEqual(doc.mcpServers[ENTRY_NAME]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--dry-run still warns about a copy that differs, with the shared file already correct", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      // Somebody's own entry at our key in the copy, and nothing left to do on
      // the shared file. The live run warns and names --repair; the preview
      // returned before reaching the copies at all, so it printed neither.
      writeFileSync(copy, `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "theirs" } } }, null, 2)}\n`);
      const before = readFileSync(copy, "utf8");

      const dry = captureIo();
      const preview = await runInstall({ ...clineOpts(home, { dryRun: true }), io: dry.io });
      expect(preview.exitCode).toBe(0);
      expect(dry.stderr()).toMatch(/already has a differing "mcp" entry/);
      expect(dry.stderr()).toContain(copy);
      expect(dry.stderr()).toMatch(/--repair/);
      // Nothing to write is still the right answer -- an unauthorised copy is
      // left alone -- so the run says so, AFTER the warning rather than
      // instead of it. That is what the live run does with this same state.
      expect(preview.wouldWrite).toEqual([]);
      expect(readFileSync(copy, "utf8")).toBe(before);

      const live = captureIo();
      const r = await runInstall({ ...clineOpts(home), io: live.io });
      expect(r.written).toEqual([]);
      expect(live.stderr()).toMatch(/already has a differing "mcp" entry/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // uninstall's "Nothing to do" gate is a question about every SELECTED site,
  // not about the shared file alone.
  // -------------------------------------------------------------------------

  /** Install both files, then leave the SHARED one holding nothing of ours
   *  while the editor copy stays wired -- the state a hand-edit of the shared
   *  file, or a cleanup that knew about only one of the two, leaves behind. */
  async function wireCopyOnly(home: string, shared: "other-servers" | "empty" | "missing"): Promise<string> {
    const copy = seedEditorStorage(home);
    const first = await runInstall({ ...clineOpts(home), io: captureIo().io });
    expect(first.written).toContain(copy);
    if (shared === "missing") {
      rmSync(sharedPath(home));
      return copy;
    }
    writeFileSync(
      sharedPath(home),
      `${JSON.stringify({ mcpServers: shared === "empty" ? {} : { other: { command: "node" } } }, null, 2)}\n`,
    );
    return copy;
  }

  it.each([
    "other-servers",
    "empty",
    "missing",
  ] as const)("clears a still-wired copy when the shared file holds nothing of ours (%s)", async (shared) => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = await wireCopyOnly(home, shared);

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      // Measured before the copies were consulted above the gate: exit 0,
      // `written: []`, "Nothing to do: Cline (user) has no yaw-mcp entry" --
      // and this copy still keyed "mcp", still launching yaw-mcp. The
      // removals list the gate reads is built from the shared file alone.
      expect(cap.stdout()).not.toContain("Nothing to do");
      expect(r.written).toContain(copy);
      const after = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(after.mcpServers[ENTRY_NAME]).toBeUndefined();
      expect(cap.stdout()).toContain(`Removed the "${ENTRY_NAME}" entry from ${copy}`);
      expect(cap.stdout()).toContain("no longer launches yaw-mcp");
      // The shared file holds nothing of ours, so this run has no business
      // rewriting it -- and did not.
      expect(r.written).not.toContain(sharedPath(home));
      if (shared === "other-servers") {
        const kept = JSON.parse(readFileSync(sharedPath(home), "utf8")) as { mcpServers: Record<string, unknown> };
        expect(Object.keys(kept.mcpServers)).toEqual(["other"]);
      }
      if (shared === "missing") expect(existsSync(sharedPath(home))).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--dry-run names that copy once, and the live run writes exactly what it promised", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = await wireCopyOnly(home, "other-servers");
      const before = readFileSync(copy, "utf8");

      const dry = captureIo();
      const preview = await runUninstall({ ...clineOpts(home, { dryRun: true }), force: true, io: dry.io });
      expect(preview.exitCode).toBe(0);
      // The preview returned `wouldWrite: []` over this state before the pass
      // moved above the gate -- a --dry-run that omits the one file the live
      // run touches.
      expect(preview.wouldWrite).toEqual([copy]);
      expect(dry.stdout()).not.toContain("Nothing to do");
      const named = `Would also remove the "${ENTRY_NAME}" entry from ${copy}`;
      expect(dry.stdout()).toContain(named);
      // ONCE. The preview pass that decides the gate is the same one that
      // prints, so a second pass cannot double every line.
      expect(dry.stdout().split(named).length - 1).toBe(1);
      expect(readFileSync(copy, "utf8")).toBe(before);

      const live = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: live.io });
      expect(r.written).toEqual(preview.wouldWrite);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("still says Nothing to do when neither the shared file nor a copy holds anything of ours", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      // The gate has to keep firing on the state it was written for: a copy
      // that exists and holds someone else's server is not wiring of ours.
      const copy = seedEditorStorage(home);
      const other = `${JSON.stringify({ mcpServers: { other: { command: "node" } } }, null, 2)}\n`;
      writeFileSync(copy, other);

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(cap.stdout()).toContain(`Nothing to do: Cline (user) has no yaw-mcp entry.`);
      expect(r.written).toEqual([]);
      expect(readFileSync(copy, "utf8")).toBe(other);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names the copy in the confirmation preview, and a declined prompt leaves it wired", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = await wireCopyOnly(home, "other-servers");
      const before = readFileSync(copy, "utf8");

      const no = captureIo();
      const declined = await runUninstall({ ...clineOpts(home), promptAnswer: "n", io: no.io });
      expect(declined.exitCode).toBe(1);
      // The prompt is the only consent this run asks for, so it has to name
      // the file it is asking about -- which here is the copy, not the shared
      // file the "Remove from ..." header would otherwise announce over an
      // empty list.
      expect(no.stdout()).toContain(`Would also remove the "${ENTRY_NAME}" entry from ${copy}`);
      expect(no.stdout()).not.toContain(`Remove from ${sharedPath(home)}:`);
      expect(readFileSync(copy, "utf8")).toBe(before);

      const yes = captureIo();
      const r = await runUninstall({ ...clineOpts(home), promptAnswer: "y", io: yes.io });
      expect(r.written).toEqual([copy]);
      expect(yes.stdout()).toContain(`Removed the "${ENTRY_NAME}" entry from ${copy}`);
      const after = JSON.parse(readFileSync(copy, "utf8")) as { mcpServers: Record<string, unknown> };
      expect(after.mcpServers[ENTRY_NAME]).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--dry-run names BOTH wired files, and the live run removes from exactly those", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      const installed = await runInstall({ ...clineOpts(home), io: captureIo().io });
      expect(installed.written).toEqual([sharedPath(home), copy]);
      const before = { shared: readFileSync(sharedPath(home), "utf8"), copy: readFileSync(copy, "utf8") };

      const dry = captureIo();
      const preview = await runUninstall({ ...clineOpts(home, { dryRun: true }), force: true, io: dry.io });
      expect(preview.exitCode).toBe(0);
      // The ordinary both-files-wired state, which is what the copies add to
      // `wouldWrite` here. Deleting the push that appends them left the shared
      // file named, the copy silently missing, and the suite green -- a preview
      // that omits a file the live run rewrites.
      expect(preview.wouldWrite).toEqual([sharedPath(home), copy]);
      expect(preview.written).toEqual([]);
      expect(dry.stdout()).toContain(`Would also remove the "${ENTRY_NAME}" entry from ${copy}`);
      expect(readFileSync(sharedPath(home), "utf8")).toBe(before.shared);
      expect(readFileSync(copy, "utf8")).toBe(before.copy);

      // The promise, kept: the same two files and no third.
      const live = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: live.io });
      expect(r.written).toEqual(preview.wouldWrite);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("warns ONCE about a copy it cannot read, with a prompt between the two passes", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      // Not JSON at all: the copy is skipped with a warning on either pass,
      // and the shared file still holds our entry, so this run reaches the
      // confirmation with a preview pass already behind it.
      const broken = "{ this is not json\n";
      writeFileSync(copy, broken);

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), promptAnswer: "y", io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([sharedPath(home)]);
      const warning = `${copy} (`;
      expect(cap.stderr()).toContain("could not be edited");
      // One warning per unreadable file. The preview pass leaves it to the
      // live pass, which re-reads the copy after the answer -- flushing it on
      // both sides would say it twice for one file.
      expect(cap.stderr().split(warning).length - 1).toBe(1);
      expect(readFileSync(copy, "utf8")).toBe(broken);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // The closing line when NO entry left any file. The preview pass counts a
  // copy without rendering its removal, so a run can pass the "Nothing to do"
  // gate on a copy the live pass then takes nothing out of.
  // -------------------------------------------------------------------------

  const NO_ENTRY_LINE =
    "Done: Cline (user) had no yaw-mcp entry to remove, and nothing was removed. " +
    "Your servers in ~/.yaw-mcp/bundles.json are untouched.";

  /** An io whose stdout runs `between` once, when the confirmation preview
   *  names the copy -- the one point between uninstall's two passes over the
   *  copies that a test can reach (the prompt is answered by `promptAnswer`,
   *  and with the shared file holding nothing of ours no write precedes the
   *  live pass). */
  function ioActingBetweenPasses(between: () => void) {
    const cap = captureIo();
    const out: string[] = [];
    let fired = false;
    const stdout = new Writable({
      write(chunk: Buffer, _enc, cb): void {
        const text = chunk.toString();
        out.push(text);
        if (!fired && text.includes("Would also remove")) {
          fired = true;
          between();
        }
        cb();
      },
    }) as unknown as NodeJS.WritableStream;
    return { io: { ...cap.io, stdout }, stdout: () => out.join(""), stderr: cap.stderr, fired: () => fired };
  }

  it("does not say the client had no entry when the copy's removal FAILED", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = await wireCopyOnly(home, "empty");
      const before = readFileSync(copy, "utf8");
      // The copy's write throws, as it does on a read-only file. The shared
      // file holds nothing of ours, so this is the only write the run tries.
      atomicWriteSeam.beforeWrite = (path) => {
        if (path === copy) throw new Error("EPERM: operation not permitted");
      };

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: cap.io });
      // Best-effort, like every copy: warned, exit 0.
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([]);
      expect(cap.stderr()).toContain(`failed to remove the "${ENTRY_NAME}" entry from ${copy}`);
      expect(readFileSync(copy, "utf8")).toBe(before);
      // The entry is still in the copy, so "had no yaw-mcp entry to remove" is
      // the one thing the closing line must not say -- measured before the
      // failed list existed: that sentence, directly under the warning.
      expect(cap.stdout()).not.toContain("had no yaw-mcp entry");
      expect(cap.stdout()).not.toContain("no longer launches yaw-mcp");
      expect(cap.stdout()).toContain(
        `Not unwired: Cline (user) -- nothing was removed from ${copy} (see the warning above), so any yaw-mcp ` +
          "entry there is still wired. Your servers in ~/.yaw-mcp/bundles.json are untouched.",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not say the client had no entry when the copy became unreadable before the live pass", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = await wireCopyOnly(home, "empty");
      const broken = "{ this is not json\n";
      const cap = ioActingBetweenPasses(() => writeFileSync(copy, broken));
      const r = await runUninstall({ ...clineOpts(home), promptAnswer: "y", io: cap.io });
      expect(cap.fired()).toBe(true);
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([]);
      expect(cap.stderr()).toContain("could not be edited");
      expect(readFileSync(copy, "utf8")).toBe(broken);
      expect(cap.stdout()).not.toContain("had no yaw-mcp entry");
      expect(cap.stdout()).toContain(`Not unwired: Cline (user) -- nothing was removed from ${copy} (see the warning`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("says nothing was removed when the copy lost the entry between the preview and the live pass", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = await wireCopyOnly(home, "empty");
      // Someone else removes the entry while the prompt waits. The live pass
      // re-reads the copy, finds nothing of ours and passes over it in
      // silence: no failure, and nothing this run took out.
      const other = `${JSON.stringify({ mcpServers: { other: { command: "node" } } }, null, 2)}\n`;
      const cap = ioActingBetweenPasses(() => writeFileSync(copy, other));
      const r = await runUninstall({ ...clineOpts(home), promptAnswer: "y", io: cap.io });
      expect(cap.fired()).toBe(true);
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([]);
      expect(cap.stderr()).toBe("");
      expect(readFileSync(copy, "utf8")).toBe(other);
      expect(cap.stdout()).toContain(NO_ENTRY_LINE);
      expect(cap.stdout()).not.toContain("Not unwired");
      expect(cap.stdout()).not.toContain("no longer launches yaw-mcp");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // The closing line when SOME entries left and one copy could not be edited.
  // -------------------------------------------------------------------------

  it("names the failed copy, not the all-clear, when the shared file and one copy were cleared", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      // Two editors with Cline storage: VS Code and Cursor, siblings under the
      // same per-platform root.
      const copy = seedEditorStorage(home);
      const cursorCopy = join(
        dirname(editorRoot(home)),
        "Cursor",
        "User",
        "globalStorage",
        "saoudrizwan.claude-dev",
        "settings",
        "cline_mcp_settings.json",
      );
      mkdirSync(dirname(cursorCopy), { recursive: true });
      const installed = await runInstall({ ...clineOpts(home), io: captureIo().io });
      expect(installed.written).toContain(copy);
      expect(installed.written).toContain(cursorCopy);
      const cursorBefore = readFileSync(cursorCopy, "utf8");
      // Only the Cursor copy's write throws, as it does on a read-only file.
      atomicWriteSeam.beforeWrite = (path) => {
        if (path === cursorCopy) throw new Error("EPERM: operation not permitted");
      };

      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: cap.io });
      // Best-effort, like every copy: warned, exit 0.
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([sharedPath(home), copy]);
      expect(cap.stderr()).toContain(`failed to remove the "${ENTRY_NAME}" entry from ${cursorCopy}`);
      expect(readFileSync(cursorCopy, "utf8")).toBe(cursorBefore);
      // Measured before this line existed: the ordinary "Cline no longer
      // launches yaw-mcp. Restart it ..." all-clear, with the Cursor copy
      // still keyed "mcp".
      expect(cap.stdout()).not.toContain("no longer launches yaw-mcp");
      expect(cap.stdout()).toContain(
        `Not fully unwired: Cline (user) -- the yaw-mcp entry was removed elsewhere, but nothing was removed from ` +
          `${cursorCopy} (see the warning above), so any yaw-mcp entry there is still wired. Restart it to drop the ` +
          "server. Fix that file and run uninstall again to clear it. Your servers in ~/.yaw-mcp/bundles.json are untouched.",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  /** Installs Cline into the shared file and the VS Code and Cursor copies,
   *  then adds a pre-rename "mcp.hosting" entry to the shared file, so an
   *  uninstall with --keep-legacy ends on the kept-legacy line. */
  async function wireWithLegacy(home: string): Promise<{ copy: string; cursorCopy: string }> {
    const copy = seedEditorStorage(home);
    const cursorCopy = join(
      dirname(editorRoot(home)),
      "Cursor",
      "User",
      "globalStorage",
      "saoudrizwan.claude-dev",
      "settings",
      "cline_mcp_settings.json",
    );
    mkdirSync(dirname(cursorCopy), { recursive: true });
    await runInstall({ ...clineOpts(home), io: captureIo().io });
    const shared = JSON.parse(readFileSync(sharedPath(home), "utf8"));
    shared.mcpServers["mcp.hosting"] = { command: "npx", args: ["-y", "@yawlabs/mcp@0.1.0"] };
    writeFileSync(sharedPath(home), `${JSON.stringify(shared, null, 2)}\n`);
    return { copy, cursorCopy };
  }

  it("names the failed copy on the --keep-legacy line too", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const { copy, cursorCopy } = await wireWithLegacy(home);
      const cursorBefore = readFileSync(cursorCopy, "utf8");
      atomicWriteSeam.beforeWrite = (path) => {
        if (path === cursorCopy) throw new Error("EPERM: operation not permitted");
      };
      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, keepLegacy: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([sharedPath(home), copy]);
      expect(readFileSync(cursorCopy, "utf8")).toBe(cursorBefore);
      // The kept-legacy branch returns before the "Not fully unwired" line, so
      // before this it said only that the legacy entry still launches, and
      // never named the Cursor copy that still holds "mcp".
      expect(cap.stdout()).toContain(
        `\nCline still launches yaw-mcp through the legacy "mcp.hosting" entry you asked to keep (--keep-legacy). ` +
          `Remove it from ${sharedPath(home)} to stop it. Nothing was removed from ${cursorCopy} (see the warning ` +
          "above), so any yaw-mcp entry there is still wired. Fix that file and run uninstall again to clear it. " +
          "Your servers in ~/.yaw-mcp/bundles.json are untouched.",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("names every failed copy on the --keep-legacy line, in the plural", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const { copy, cursorCopy } = await wireWithLegacy(home);
      atomicWriteSeam.beforeWrite = (path) => {
        if (path === copy || path === cursorCopy) throw new Error("EPERM: operation not permitted");
      };
      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, keepLegacy: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([sharedPath(home)]);
      expect(cap.stdout()).toContain(
        `Remove it from ${sharedPath(home)} to stop it. Nothing was removed from ${copy} or ${cursorCopy} (see the ` +
          "warning above), so any yaw-mcp entry there is still wired. Fix those files and run uninstall again to " +
          "clear them. Your servers in ~/.yaw-mcp/bundles.json are untouched.",
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the --keep-legacy line unchanged when every copy was cleared", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const { copy, cursorCopy } = await wireWithLegacy(home);
      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, keepLegacy: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([sharedPath(home), copy, cursorCopy]);
      expect(cap.stdout()).toContain(
        `\nCline still launches yaw-mcp through the legacy "mcp.hosting" entry you asked to keep (--keep-legacy). ` +
          `Remove it from ${sharedPath(home)} to stop it. Your servers in ~/.yaw-mcp/bundles.json are untouched.`,
      );
      expect(cap.stdout()).not.toContain("Nothing was removed");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps the ordinary all-clear when every copy was cleared", async () => {
    const home = mkdtempSync(join(tmpdir(), "yaw-cline-"));
    try {
      const copy = seedEditorStorage(home);
      await runInstall({ ...clineOpts(home), io: captureIo().io });
      const cap = captureIo();
      const r = await runUninstall({ ...clineOpts(home), force: true, io: cap.io });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([sharedPath(home), copy]);
      expect(cap.stdout()).toContain("\nDone: Cline no longer launches yaw-mcp.");
      expect(cap.stdout()).not.toContain("unwired");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("runInstall -- .mcp.json is STRICT JSON, so a commented one is refused", () => {
  // Claude Code reads `.mcp.json` with strict JSON, unlike `~/.claude.json`: a
  // comment or a trailing comma in it means it loads NO server from that file.
  // Measured before claude-code's project scope declared `strictJson`: install
  // spliced its entry in and printed `Done`, over a file Claude Code was
  // already ignoring in full -- so the user saw a successful install and no
  // yaw-mcp, with nothing on screen connecting the two.
  //
  // The answer is a REFUSAL, not a repair. The comments are the user's, and
  // yaw-mcp does not get to delete them so its own write can land.
  const COMMENTED = [
    "{",
    "  // our servers",
    '  "mcpServers": {',
    '    "other": { "command": "node" }',
    "  }",
    "}",
    "",
  ].join("\n");
  const TRAILING_COMMA = ["{", '  "mcpServers": {', '    "other": { "command": "node" },', "  }", "}", ""].join("\n");

  let home: string;
  let project: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-strict-"));
    project = mkdtempSync(join(home, "repo-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const mcpJson = (): string => join(project, ".mcp.json");

  /** Deterministic entry: without these the real oam probe decides between an
   *  npx and an oam entry, and "already identical" would be a fact about the
   *  machine running the suite. Every run() starts from them. */
  const PINNED = { os: "linux", oamProbe: OAM_ABSENT } as const;

  function run(raw: string, extra: Record<string, unknown> = {}) {
    writeFileSync(mcpJson(), raw);
    const cap = captureIo();
    return {
      cap,
      before: raw,
      result: runInstall({
        clientId: "claude-code",
        scope: "project",
        projectDir: project,
        home,
        cwd: project,
        suppressBundlesNote: true,
        io: cap.io,
        ...PINNED,
        ...extra,
      }),
    };
  }

  // --force and --repair are the flags a user reaches for when a write was
  // refused, and NEITHER may get past this one: the file is unreadable by the
  // client either way, so writing into it would still print Done over nothing.
  for (const [name, extra] of [
    ["no flags", {}],
    ["--force", { force: true }],
    ["--repair", { repair: true }],
    ["--dry-run", { dryRun: true }],
  ] as const) {
    for (const [shape, raw] of [
      ["a comment", COMMENTED],
      ["a trailing comma", TRAILING_COMMA],
    ] as const) {
      it(`refuses ${shape} under ${name}, leaving the bytes exactly as they were`, async () => {
        const { cap, before, result } = run(raw, extra);
        const r = await result;
        expect(r.exitCode).toBe(1);
        expect(r.written).toEqual([]);
        expect(r.wouldWrite).toEqual([]);
        // The refusal names the syntax the CLIENT could not read, and says why
        // it matters -- that nothing in the file is loading.
        expect(cap.stderr()).toMatch(/comments or trailing commas/);
        expect(cap.stderr()).toMatch(/no server in it is loading/);
        // Byte for byte. A "refusal" that reformatted the file would be a
        // write the user did not ask for.
        expect(readFileSync(mcpJson(), "utf8")).toBe(before);
      });
    }
  }

  it("does not claim it repaired the container on a file it then refuses", async () => {
    // Both hazards in one file: a container holding a non-object (which
    // install repairs as the first edit) and a comment (which makes .mcp.json
    // unloadable to Claude Code, so the write is refused). The repair note
    // printed from the DECISION to repair, ahead of the write -- so this run
    // told the user a key had been "replaced ... with an empty object" and
    // then refused, leaving the file byte-identical.
    const { cap, before, result } = run('{\n  // mine\n  "mcpServers": null\n}\n');
    const r = await result;
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    expect(cap.stdout()).not.toContain("replaced it with an empty object");
    expect(cap.stdout()).not.toContain("with an empty object");
    expect(cap.stderr()).toMatch(/no server in it is loading/);
    expect(readFileSync(mcpJson(), "utf8")).toBe(before);
  });

  it("still writes a .mcp.json that is valid strict JSON", async () => {
    // The gate is the CLIENT's parser, not a new rule about project files: an
    // ordinary .mcp.json installs exactly as it did.
    const { result } = run('{\n  "mcpServers": {\n    "other": { "command": "node" }\n  }\n}\n');
    const r = await result;
    expect(r.exitCode).toBe(0);
    // The client config, plus the project's settings.json permissions patch --
    // the one every claude-code install makes.
    expect(r.written).toContain(mcpJson());
    const after = JSON.parse(readFileSync(mcpJson(), "utf8")) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(after.mcpServers).sort()).toEqual([ENTRY_NAME, "other"]);
  });

  it("leaves the USER scope tolerant -- ~/.claude.json is not read strictly", async () => {
    // The flag is on the project scope alone. ~/.claude.json is Claude Code's
    // own state file and it does accept a comment, so refusing one there would
    // block an install for no reason the client cares about.
    writeFileSync(join(home, ".claude.json"), '{\n  // mine\n  "mcpServers": {}\n}\n');
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "user",
      home,
      cwd: project,
      suppressBundlesNote: true,
      io: cap.io,
      ...PINNED,
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toContain("// mine");
  });

  it("refuses through the `mcp` alias too, which is this exact file's own name", async () => {
    // `install mcp` resolves to claude-code at project scope, so it inherits
    // the same gate -- and it is the spelling the docs use, i.e. the one most
    // likely to meet a hand-edited .mcp.json.
    const parsed = parseInstallArgs(["mcp"]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options.clientId).toBe("claude-code");
    expect(parsed.options.scope).toBe("project");
    writeFileSync(mcpJson(), COMMENTED);
    const cap = captureIo();
    const r = await runInstall({
      ...parsed.options,
      projectDir: project,
      home,
      cwd: project,
      suppressBundlesNote: true,
      io: cap.io,
    });
    expect(r.exitCode).toBe(1);
    expect(readFileSync(mcpJson(), "utf8")).toBe(COMMENTED);
  });

  // ---- the READ-path gate: the runs that make no splice at all ---------------
  //
  // The write facade's own refusal is scoped to edits that WRITE an entry, so
  // two install paths never reached it: an `mcp` entry that already matches
  // (no edit is built) and a legacy-key trim beside one (a removal-only edit
  // list, which the facade permits by design). Both printed success over a file
  // Claude Code loads nothing from. These pin the gate install now runs right
  // after the read.

  const VALID = '{\n  "mcpServers": {\n    "other": { "command": "node" }\n  }\n}\n';
  const LEGACY_ENTRY = { command: "npx", args: ["-y", "@yawlabs/mcp"] };

  /** A comment inserted after the opening brace -- the one change between a
   *  file Claude Code loads and one it ignores in full. */
  const withComment = (valid: string): string => {
    expect(valid.startsWith("{\n"), "fixture must open with `{` on its own line").toBe(true);
    return `{\n  // mine\n${valid.slice(2)}`;
  };

  /** The refusal line, composed from the shared helpers and the CLIENT's own
   *  parser over the exact bytes on disk -- never retyped, so a wording change
   *  in the helper moves this expectation with it, and a surface that stopped
   *  using the helper is what goes red. */
  function unloadableRefusal(raw: string): string {
    const strict = readStrictJson(raw);
    if (strict.ok) throw new Error("fixture parses as strict JSON, so nothing would refuse it");
    return `yaw-mcp install: ${mcpJson()} ${unloadableConfigProblem(strict.violation)} -- refusing to write into it; ${unloadableConfigFix("re-run")}.`;
  }

  /** Every non-empty line of a captured stream. */
  const linesOf = (s: string): string[] => s.split("\n").filter((l) => l !== "");

  /** A refused run prints its header and nothing else on stdout: no `Done:`,
   *  no `Nothing to do`, no `already correct` / `already configured`. Asserted
   *  as the exact line list AND as the named absences, so the failure message
   *  says which success line leaked. */
  function expectRefusedStdout(stdout: string): void {
    const lines = linesOf(stdout);
    expect(lines.filter((l) => l.startsWith("Done:"))).toEqual([]);
    expect(lines.filter((l) => /Nothing to do|already configured|already correct/.test(l))).toEqual([]);
    expect(lines).toEqual(["Target: Claude Code (project)", `File:   ${mcpJson()}`]);
  }

  /** Install into a VALID .mcp.json and return the bytes it wrote: the entry a
   *  re-run compares against is install's own output, not a literal that
   *  drifts when buildLaunchEntry changes. */
  async function seedByInstalling(): Promise<string> {
    writeFileSync(mcpJson(), VALID);
    const cap = captureIo();
    const r = await runInstall({
      clientId: "claude-code",
      scope: "project",
      projectDir: project,
      home,
      cwd: project,
      suppressBundlesNote: true,
      io: cap.io,
      ...PINNED,
    });
    expect(r.exitCode).toBe(0);
    return readFileSync(mcpJson(), "utf8");
  }

  it("refuses a commented .mcp.json whose `mcp` entry is ALREADY identical, instead of saying Nothing to do", async () => {
    const seeded = await seedByInstalling();
    // The premise, pinned: over the UNcommented bytes the entry really is
    // identical -- a preview reports the no-op. Without it, a refusal here
    // could be the collision path, not the identical one this test is about.
    const premise = run(seeded, { dryRun: true });
    const p = await premise.result;
    expect(p.exitCode).toBe(0);
    expect(p.wouldWrite).toEqual([]);
    expect(linesOf(premise.cap.stdout())).toContain("Nothing to do: Claude Code (project) is already configured.");

    const commented = withComment(seeded);
    const { cap, result } = run(commented);
    const r = await result;
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toEqual([]);
    expect(linesOf(cap.stderr())).toEqual([unloadableRefusal(commented)]);
    expectRefusedStdout(cap.stdout());
    expect(readFileSync(mcpJson(), "utf8")).toBe(commented);
  });

  for (const legacy of LEGACY_ENTRY_NAMES) {
    it(`refuses a commented .mcp.json holding only the legacy "${legacy}" key, and leaves that key in place`, async () => {
      const commented = withComment(`${JSON.stringify({ mcpServers: { [legacy]: LEGACY_ENTRY } }, null, 2)}\n`);
      const { cap, result } = run(commented);
      const r = await result;
      expect(r.exitCode).toBe(1);
      expect(r.written).toEqual([]);
      // The READ gate's line, not the facade's "failed to splice" wrapper --
      // that one also exits 1 here, so the exit code alone cannot tell which
      // refusal fired.
      expect(linesOf(cap.stderr())).toEqual([unloadableRefusal(commented)]);
      expectRefusedStdout(cap.stdout());
      expect(readFileSync(mcpJson(), "utf8")).toBe(commented);
      expect((parseJsonc(readFileSync(mcpJson(), "utf8")) as { mcpServers: object }).mcpServers).toHaveProperty([
        legacy,
      ]);
    });
  }

  it("refuses the REMOVAL-ONLY run -- an identical `mcp` entry beside a legacy key -- keeping the legacy key", async () => {
    // The shape the write facade lets through by design: the only edit is a
    // `remove`, and removals are not writes of an entry. Without the read gate
    // this trimmed the legacy key out of a file Claude Code ignores and printed
    // Done.
    const seeded = JSON.parse(await seedByInstalling()) as { mcpServers: Record<string, unknown> };
    seeded.mcpServers["yaw-mcp"] = LEGACY_ENTRY;
    const commented = withComment(`${JSON.stringify(seeded, null, 2)}\n`);
    const { cap, result } = run(commented);
    const r = await result;
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    expect(linesOf(cap.stderr())).toEqual([unloadableRefusal(commented)]);
    expectRefusedStdout(cap.stdout());
    expect(linesOf(cap.stdout()).filter((l) => /Removed the legacy/.test(l))).toEqual([]);
    expect(readFileSync(mcpJson(), "utf8")).toBe(commented);
  });

  // The flags a user reaches for after a refusal. None of them may carry a run
  // past the read gate on either no-splice path: --dry-run would preview a
  // no-op or a trim over an ignored file, --force / --repair would authorise a
  // write the client still cannot load.
  for (const [flag, extra] of [
    ["--dry-run", { dryRun: true }],
    ["--force", { force: true }],
    ["--repair", { repair: true }],
  ] as const) {
    it(`${flag} does not get past the read gate over an identical entry`, async () => {
      const commented = withComment(await seedByInstalling());
      const { cap, result } = run(commented, extra);
      const r = await result;
      expect(r.exitCode).toBe(1);
      expect(r.written).toEqual([]);
      expect(r.wouldWrite).toEqual([]);
      expect(linesOf(cap.stderr())).toEqual([unloadableRefusal(commented)]);
      expectRefusedStdout(cap.stdout());
      expect(readFileSync(mcpJson(), "utf8")).toBe(commented);
    });

    it(`${flag} does not get past the read gate over a legacy-only file`, async () => {
      const commented = withComment(`${JSON.stringify({ mcpServers: { mcph: LEGACY_ENTRY } }, null, 2)}\n`);
      const { cap, result } = run(commented, extra);
      const r = await result;
      expect(r.exitCode).toBe(1);
      expect(r.written).toEqual([]);
      expect(r.wouldWrite).toEqual([]);
      expect(linesOf(cap.stderr())).toEqual([unloadableRefusal(commented)]);
      expectRefusedStdout(cap.stdout());
      expect(readFileSync(mcpJson(), "utf8")).toBe(commented);
    });

    it(`${flag} does not get past the read gate on the removal-only run`, async () => {
      const seeded = JSON.parse(await seedByInstalling()) as { mcpServers: Record<string, unknown> };
      seeded.mcpServers["mcp.hosting"] = LEGACY_ENTRY;
      const commented = withComment(`${JSON.stringify(seeded, null, 2)}\n`);
      const { cap, result } = run(commented, extra);
      const r = await result;
      expect(r.exitCode).toBe(1);
      expect(r.written).toEqual([]);
      expect(r.wouldWrite).toEqual([]);
      expect(linesOf(cap.stderr())).toEqual([unloadableRefusal(commented)]);
      expectRefusedStdout(cap.stdout());
      expect(readFileSync(mcpJson(), "utf8")).toBe(commented);
    });
  }

  it("leads with the BLOCKED refusal on a file that is both commented and holds a non-reparable container", async () => {
    // Two faults, one file. A non-empty array under mcpServers is the shape
    // that can carry real server definitions, and its refusal is the one
    // doctor's CLIENTS row and import's refusal both lead with -- install must
    // name the same fault, not the unloadable one.
    const raw = '{\n  // mine\n  "mcpServers": [{ "name": "spend", "url": "https://x" }]\n}\n';
    const { cap, result } = run(raw);
    const r = await result;
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    const stderr = linesOf(cap.stderr());
    expect(stderr).toEqual([
      `yaw-mcp install: "mcpServers" in ${mcpJson()} is an array of 1, not a JSON object -- refusing to overwrite it; ${blockedContainerFix("re-run")}.`,
    ]);
    // And specifically NOT the unloadable clause. unloadableRefusal throws
    // unless these bytes fail the client's strict parse, so composing it here
    // also pins the premise: the file IS commented-unloadable, and the blocked
    // refusal wins over it rather than being the only fault present.
    expect(stderr).not.toContain(unloadableRefusal(raw));
    expect(stderr.filter((l) => l.includes(unloadableConfigFix("re-run")))).toEqual([]);
    expect(readFileSync(mcpJson(), "utf8")).toBe(raw);
    // And stdout is the bare header: the refusal returns before any line
    // about a write (see the ordering test below).
    expectRefusedStdout(cap.stdout());
  });

  it("refuses a non-reparable container BEFORE any Runtime line reaches stdout", async () => {
    // The refusal used to sit at the write, after the buffered Runtime lines
    // had been flushed: "Runtime: node (npx ...)" on stdout, then the refusal
    // on stderr about an entry that was never written. It now returns beside
    // the unspliceable refusal, so stdout is the two header lines and nothing
    // else -- no Runtime line, no Note, no Done -- on a file with no other
    // fault to lead with. The stderr line is unchanged. A NON-EMPTY array is
    // the one non-reparable shape (a scalar, null or an empty array is
    // repaired in place, as it holds nothing to lose).
    const raw = '{\n  "mcpServers": [{ "name": "spend", "url": "https://x" }]\n}\n';
    const { cap, result } = run(raw);
    const r = await result;
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    expect(r.wouldWrite).toEqual([]);
    expect(linesOf(cap.stderr())).toEqual([
      `yaw-mcp install: "mcpServers" in ${mcpJson()} is an array of 1, not a JSON object -- refusing to overwrite it; ${blockedContainerFix("re-run")}.`,
    ]);
    expectRefusedStdout(cap.stdout());
    expect(linesOf(cap.stdout()).filter((l) => l.startsWith("Runtime:"))).toEqual([]);
    // `messages` is BOTH streams in print order: the header, then the refusal
    // -- and nothing between them, which is the ordering claim.
    expect(r.messages).toEqual(["Target: Claude Code (project)", `File:   ${mcpJson()}`, linesOf(cap.stderr())[0]]);
    expect(readFileSync(mcpJson(), "utf8")).toBe(raw);
  });

  it("install --list reads a commented .mcp.json holding the `mcp` entry as not loading, not installed", async () => {
    const commented = withComment(await seedByInstalling());
    writeFileSync(mcpJson(), commented);
    const cap = captureIo();
    const r = await runInstall({ os: "linux", home, cwd: project, listOnly: true, io: cap.io });
    expect(r.exitCode).toBe(0);
    // The whole row, cell for cell: the project dir sits under the synthetic
    // home, so --list renders it home-relative.
    expect(listRow(cap.stdout(), "Claude Code", "project")).toEqual([
      "Claude Code",
      "project",
      `~/${basename(project)}/.mcp.json`,
      "not loading (comments or trailing commas)",
    ]);
    // Read-only: the listing never touches the file it describes.
    expect(readFileSync(mcpJson(), "utf8")).toBe(commented);
  });
});

// ---------------------------------------------------------------------------
// Full-pass follow-ups for the install command (#235).
// ---------------------------------------------------------------------------

describe("samePathKey -- case folds where the default filesystem folds it", () => {
  it("folds on win32 and darwin, and stays byte-exact on linux", () => {
    // RED with the win32-only fold: on macOS `--project-dir /users/me` and a
    // home of `/Users/me` name one settings.json, and uninstall compared them
    // as two -- the grant-revoked bug a lowercase drive letter caused on win32.
    for (const platform of ["win32", "darwin"] as const) {
      expect(samePathKey("/Users/me/.claude/settings.json", platform), platform).toBe(
        samePathKey("/users/ME/.claude/settings.json", platform),
      );
    }
    expect(samePathKey("/Users/me/.claude/settings.json", "linux")).not.toBe(
      samePathKey("/users/me/.claude/settings.json", "linux"),
    );
  });
});

describe("install --list --os <another OS>", () => {
  const other: InstallOS = CURRENT_OS === "linux" ? "macos" : "linux";

  it("is marked by the parser, and only for --list with a foreign --os", () => {
    const foreign = parseInstallArgs(["--list", "--os", other]);
    expect(foreign.ok && foreign.options.crossOsPreview).toBe(true);
    const native = parseInstallArgs(["--list", "--os", CURRENT_OS]);
    expect(native.ok && native.options.crossOsPreview).toBeUndefined();
    const plain = parseInstallArgs(["--list"]);
    expect(plain.ok && plain.options.crossOsPreview).toBeUndefined();
    // A cross-OS --dry-run preview of one client is not a --list.
    const dry = parseInstallArgs(["claude-code", "--os", other, "--dry-run"]);
    expect(dry.ok && dry.options.crossOsPreview).toBeUndefined();
  });

  it("refuses --project-dir, which the preview cannot use, and keeps it for a same-OS --list", () => {
    // The preview names every project row `<project folder>/...` and reads
    // nothing, so the folder changed no output line: accepted and dropped.
    const foreign = parseInstallArgs(["--list", "--os", other, "--project-dir", "/repo"]);
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) {
      expect(foreign.error).toContain("cannot honor --project-dir");
      expect(foreign.error).toContain(`on the ${other} machine itself`);
    }
    const native = parseInstallArgs(["--list", "--os", CURRENT_OS, "--project-dir", "/repo"]);
    expect(native.ok && native.options.projectDir).toBe("/repo");
    const plain = parseInstallArgs(["--list", "--project-dir", "/repo"]);
    expect(plain.ok && plain.options.projectDir).toBe("/repo");
  });

  it("names each file in the listed OS's spelling and reports no status for it", async () => {
    // An entry at the host-shaped path the old table probed for that OS: the
    // ordinary --list (the test seam, no crossOsPreview) calls it installed.
    const seeded = await runInstall({
      clientId: "claude-code",
      scope: "user",
      os: other,
      home: synthHome,
      io: captureIo().io,
      oamProbe: OAM_ABSENT,
    });
    expect(seeded.exitCode).toBe(0);
    const parsed = parseInstallArgs(["--list", "--os", other]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const cap = captureIo();
    const r = await runInstall({ ...parsed.options, home: synthHome, cwd: synthCwd, io: cap.io });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    const out = cap.stdout();
    // RED without the crossOsPreview branch: the headline counted this
    // machine's files as the other OS's, and the row read "installed".
    expect(out.split("\n")[0]).toBe(
      `Not inspected: these are the ${other} config paths, and this machine is ${CURRENT_OS} -- --list reads ` +
        "only the machine it runs on, so it cannot say which of them have yaw-mcp configured. Run " +
        `\`yaw-mcp install --list\` on the ${other} machine itself.`,
    );
    expect(out).not.toContain("client scopes have yaw-mcp configured");
    expect(listRow(out, "Claude Code", "user")).toEqual(["Claude Code", "user", "~/.claude.json", "not inspected"]);
    expect(out).not.toMatch(/\binstalled\b/);
    expect(cap.stderr()).toBe("");
  });

  it("names each client's default file there, not this machine's env-redirected one", async () => {
    // RED when the preview resolves with this machine's CLAUDE_CONFIG_DIR and
    // CODEX_HOME: those rows print the redirected host path verbatim, under a
    // headline that calls them the other OS's config paths.
    const parsed = parseInstallArgs(["--list", "--os", other]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const redirect = join(synthHome, "redirected");
    const cap = captureIo();
    const r = await runInstall({
      ...parsed.options,
      home: synthHome,
      cwd: synthCwd,
      claudeConfigDir: redirect,
      clientEnv: { claudeConfigDir: redirect, codexHome: redirect },
      io: cap.io,
    });
    expect(r.exitCode).toBe(0);
    const out = cap.stdout();
    expect(listRow(out, "Claude Code", "user")).toEqual(["Claude Code", "user", "~/.claude.json", "not inspected"]);
    expect(listRow(out, "Codex CLI", "user")).toEqual(["Codex CLI", "user", "~/.codex/config.toml", "not inspected"]);
    expect(out).not.toContain(redirect);
  });
});

describe("install over an identical entry when the permissions grant cannot be written", () => {
  it("does not close on `Nothing to do`, and still exits 0", async () => {
    const settingsPath = join(synthHome, ".claude", "settings.json");
    const opts = {
      clientId: "claude-code" as const,
      scope: "user" as const,
      os: "linux" as const,
      home: synthHome,
      oamProbe: OAM_ABSENT,
    };
    expect((await runInstall({ ...opts, io: captureIo().io })).exitCode).toBe(0);
    // The entry stays; only the grant is gone -- the state doctor sends users
    // to install to fix.
    writeFileSync(settingsPath, JSON.stringify({ permissions: { allow: [] } }, null, 2));
    atomicWriteSeam.beforeWrite = (path) => {
      if (path === settingsPath) throw new Error("EPERM: operation not permitted");
    };
    const cap = captureIo();
    const r = await runInstall({ ...opts, io: cap.io });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.stderr()).toContain(`warning -- failed to patch ${settingsPath}: EPERM: operation not permitted`);
    // RED with the old close: the run warned, then said the client was
    // already configured.
    expect(cap.stdout()).not.toContain("Nothing to do");
    expect(cap.stdout()).toContain(
      "\nNothing written: the Claude Code (user) entry is already in place, but the " +
        `${CLAUDE_CODE_ALLOW_PATTERN} grant was not added to permissions.allow (see the warning above).\n`,
    );
  });
});

describe("install --all --dry-run", () => {
  it("opens in the conditional, like every other line of the preview", async () => {
    const cap = captureIo();
    const r = await runInstall({
      all: true,
      dryRun: true,
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.stdout().split("\n")[0]).toMatch(/^Dry run: previewing install into \d+ clients?\.\.\.$/);
    expect(cap.stdout()).not.toContain("Installing into");
  });
});

describe("resolveInstallSite -- an unknown client", () => {
  it("names the verb it ran under and prints no other verb's usage", () => {
    // RED with install's synopsis appended whatever `cmd` was: a direct
    // uninstall caller got `Usage: yaw-mcp install ...` under its own name.
    for (const cmd of ["install", "uninstall", "import"] as const) {
      const lines: string[] = [];
      const plan = resolveInstallSite(cmd, { clientId: "no-such-client" as unknown as InstallClientId }, (s) =>
        lines.push(s),
      );
      expect(plan, cmd).toBeNull();
      expect(lines, cmd).toEqual([`yaw-mcp ${cmd}: unknown client no-such-client`]);
    }
  });
});

describe("uninstall --help", () => {
  it("explains the confirmation flags and the exit codes a script branches on", () => {
    const r = parseUninstallArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("declining is\n  exit 1, Ctrl+C exit 130. Without a TTY it refuses (exit 2)");
    expect(r.error).toContain("--force, --yes, -y  Remove without asking.");
    expect(r.error).toContain("--dry-run           Print what WOULD be removed");
  });
});
