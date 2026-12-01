// The typed target, end to end.
//
// typed (https://typed.cloud) gets a file of its own, `<home>/.config/typed/
// mcp.json`, on every OS. What these tests pin, and the typed-side facts each
// rests on (the contract with the typed CLI; released typed 1.5.0 does not read
// the file yet, which the row's notes say):
//
//   * the path is os.homedir()-based on EVERY OS, Windows included, and follows
//     none of CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME or APPDATA -- typed resolves
//     every file it keeps under ~/.config/typed that way;
//   * the file is STRICT JSON (typed reads it with JSON.parse), so install
//     refuses to splice into a commented one rather than print Done over a
//     file typed loads nothing from;
//   * the broker entry is a BARE npx on Windows: typed resolves the `.cmd` shim
//     itself;
//   * typed reads `permissions.allow` from `<CLAUDE_CONFIG_DIR>/settings.json`
//     when that variable is non-empty and `~/.claude/settings.json` otherwise
//     -- exactly the file `resolveClaudeCodeSettingsPath("user", ...)` names --
//     so `install typed` adds the same `mcp__mcp__*` grant Claude Code's
//     user-scope install adds, to the same file;
//   * that grant is therefore SHARED, and `uninstall` of either row keeps it
//     while the other row still has its "mcp" entry -- or typed still loads
//     one from the lower-ranked files it also reads (~/.mcp.json,
//     <configDir>/.mcp.json, both .claude.json maps);
//   * the grant follows CLAUDE_CONFIG_DIR where typed's file does not, and an
//     npx entry here shadows a local launch in those lower-ranked files; the
//     run says so in both cases rather than doing anything about it;
//   * the one place install DOES act on the first is a Yaw Mode pane, whose
//     overlay settings.json goes with the pane: an augment pane writes and
//     removes the grant in ~/.claude/settings.json too, and a fresh one says
//     the grant goes when the pane closes.
//
// HERMETIC: a synthetic home per test, the oam probe and the bundles.json read
// seamed, every env value passed in rather than read.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quoteArgForDisplay } from "../auto-upgrade.js";
import { CLAUDE_CODE_ALLOW_PATTERN, resolveClaudeCodeSettingsPath, yawModeOverlay } from "../claude-code-settings.js";
import { clientChoices } from "../client-aliases.js";
import { reloadDoneClause, reloadRemovalClause } from "../client-config.js";
import { runDoctor } from "../doctor-cmd.js";
import {
  type BundlesSummary,
  INSTALL_USAGE,
  parseInstallArgs,
  parseUninstallArgs,
  runInstall,
  runUninstall,
} from "../install-cmd.js";
import {
  type ClientEnvValues,
  ENTRY_NAME,
  INSTALL_TARGETS,
  type InstallOS,
  resolveAlsoReadSites,
  resolveInstallPath,
} from "../install-targets.js";
import type { OamProbe } from "../oam-spawn.js";

/** A single backslash, from its code point -- an escape written through a
 *  shell collapses, and this is also an independent spelling of the separator
 *  the row joins its Windows display path with. */
const BACKSLASH = String.fromCharCode(92);
const LF = String.fromCharCode(10);

/** What `install typed` writes into an absent file, byte for byte, on every
 *  OS: two-space JSON, a bare npx (no `cmd /c`, even on Windows), and a
 *  trailing newline. */
const FRESH = [
  "{",
  '  "mcpServers": {',
  '    "mcp": {',
  '      "command": "npx",',
  '      "args": [',
  '        "-y",',
  '        "@yawlabs/mcp@latest"',
  "      ]",
  "    }",
  "  }",
  "}",
  "",
].join(LF);

const OAM_ABSENT = async (): Promise<OamProbe> => ({
  bin: null,
  binPath: null,
  version: null,
  belowMin: false,
  failure: null,
  failureDetail: null,
});

const BUNDLES_EMPTY = (): BundlesSummary => ({
  state: "empty",
  count: 0,
  path: "/synth/.yaw-mcp/bundles.json",
  warnings: [],
});

function captureIo() {
  const out: string[] = [];
  const err: string[] = [];
  const sink = (arr: string[]): NodeJS.WritableStream =>
    new Writable({
      write(chunk: Buffer, _enc, cb): void {
        arr.push(chunk.toString());
        cb();
      },
    }) as unknown as NodeJS.WritableStream;
  return {
    io: { stdin: process.stdin, stdout: sink(out), stderr: sink(err), isTTY: false },
    stdout: () => out.join(""),
    stderr: () => err.join(""),
  };
}

let home: string;
let cwd: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-mcp-typed-home-"));
  cwd = mkdtempSync(join(tmpdir(), "yaw-mcp-typed-cwd-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const row = INSTALL_TARGETS.find((t) => t.clientId === "typed");
if (row === undefined) throw new Error("no typed row in INSTALL_TARGETS");

/** typed's file for this run's synthetic home. Built with `join`, never a
 *  POSIX literal, so it agrees with the row on a Windows runner. */
const typedFile = (): string => join(home, ".config", "typed", "mcp.json");
const userSettings = (): string => join(home, ".claude", "settings.json");
const claudeJson = (): string => join(home, ".claude.json");

function read(path: string): string {
  return readFileSync(path, "utf8");
}

function seed(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function allowOf(path: string): unknown[] {
  const parsed = JSON.parse(read(path)) as { permissions?: { allow?: unknown[] } };
  return parsed.permissions?.allow ?? [];
}

type Client = "typed" | "claude-code";

async function install(
  clientId: Client,
  opts: {
    os?: InstallOS;
    claudeConfigDir?: string;
    dryRun?: boolean;
    projectDir?: string;
    scope?: "user" | "project" | "local";
    clientEnv?: ClientEnvValues;
    oamProbe?: () => Promise<OamProbe>;
    resolveOamEntry?: (pkg: string) => string | null;
  } = {},
) {
  const cap = captureIo();
  const result = await runInstall({
    clientId,
    scope: opts.scope ?? "user",
    os: opts.os ?? "linux",
    home,
    cwd,
    projectDir: opts.projectDir,
    claudeConfigDir: opts.claudeConfigDir,
    clientEnv: opts.clientEnv,
    dryRun: opts.dryRun,
    io: cap.io,
    oamProbe: opts.oamProbe ?? OAM_ABSENT,
    resolveOamEntry: opts.resolveOamEntry,
    bundlesSummary: BUNDLES_EMPTY,
  });
  return { result, stdout: cap.stdout(), stderr: cap.stderr() };
}

async function uninstall(
  clientId: Client,
  opts: {
    claudeConfigDir?: string;
    dryRun?: boolean;
    projectDir?: string;
    scope?: "user" | "project" | "local";
    clientEnv?: ClientEnvValues;
  } = {},
) {
  const cap = captureIo();
  const result = await runUninstall({
    clientId,
    scope: opts.scope ?? "user",
    os: "linux",
    home,
    cwd,
    projectDir: opts.projectDir,
    claudeConfigDir: opts.claudeConfigDir,
    clientEnv: opts.clientEnv,
    dryRun: opts.dryRun,
    force: true,
    io: cap.io,
  });
  return { result, stdout: cap.stdout(), stderr: cap.stderr() };
}

// ---------------------------------------------------------------------------

describe("the typed row, as data", () => {
  it("is APPENDED after every row that landed before it", () => {
    // `try`'s auto-detect returns the first usable probe slot in table order,
    // so an insert would change which client an existing user's `try` picks.
    const ids = INSTALL_TARGETS.map((t) => t.clientId);
    expect(ids.slice(0, 10)).toEqual([
      "claude-code",
      "claude-desktop",
      "cursor",
      "vscode",
      "windsurf",
      "gemini-cli",
      "zed",
      "cline",
      "continue",
      "codex-cli",
    ]);
    expect(ids.indexOf("typed")).toBeGreaterThan(ids.indexOf("codex-cli"));
  });

  it("declares a STRICT json file keyed mcpServers, on every OS, user scope only", () => {
    expect(row.config).toEqual({ format: "json", root: "mcpServers" });
    expect([...row.availableOn].sort()).toEqual(["linux", "macos", "windows"]);
    expect(row.notConfigurableOn).toBeUndefined();
    // ONE scope. <project>/.mcp.json is claude-code's project scope (and the
    // `mcp` alias); a second row on it would double-report it.
    expect(row.scopes.map((s) => s.scope)).toEqual(["user"]);
    expect(row.scopes[0].requiresProjectDir).toBe(false);
    expect(() =>
      resolveInstallPath({ clientId: "typed", scope: "project", os: "linux", home, projectDir: cwd }),
    ).toThrow("Client typed does not support scope project");
  });

  it("picks a change up in its next session, shares Claude Code's grant, and takes a bare npx on Windows", () => {
    // typed reads its MCP config once, at session start -- there is no running
    // app for "Restart it" to mean.
    expect(row.reload).toBe("next-session");
    expect(reloadDoneClause(row.reload, row.label)).toBe("typed picks the entry up in its next session.");
    expect(reloadRemovalClause(row.reload, row.label)).toBe("typed drops the server in its next session.");
    expect(row.hooks?.permissionsPatch).toBe("claude-code");
    expect(typeof row.hooks?.alsoReads).toBe("function");
    expect(row.entry?.windowsLaunch).toEqual({ broker: "bare", upstream: "cmd-wrap" });
  });

  it("names typed's own Yaw MCP preload and its opt-out in the uninstall note, in ASCII", () => {
    const note = row.uninstallNote ?? "";
    expect(note).toContain("preloads Yaw MCP on its own");
    expect(note).toContain("TYPED_CLI_NO_YAW_MCP=1");
    expect([...note].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) < 127)).toBe(true);
    // The only row that declares one: every other client launches only what its
    // config names, so its "no longer launches yaw-mcp" is true as it stands.
    expect(INSTALL_TARGETS.filter((t) => t.uninstallNote !== undefined).map((t) => t.clientId)).toEqual(["typed"]);
  });

  it("says what a user needs in its notes, in ASCII", () => {
    const notes = row.notes ?? "";
    expect(notes).toContain("newer than 1.5.0");
    expect(notes).toContain("`yaw-mcp install mcp`");
    expect(notes).toContain("`yaw-mcp install claude-code`");
    expect(notes).toContain("~/.claude.json");
    // The npx-over-a-local-launch cost, and which settings.json the grant goes in.
    expect(notes).toContain("MCP_TIMEOUT");
    expect(notes).toContain("<CLAUDE_CONFIG_DIR>/settings.json");
    // Not that the grant is scoped to that config dir: the notes print on every
    // live install, a Yaw Mode augment pane's too, where the grant also goes to
    // ~/.claude/settings.json. configDirScopedGrantNote says it where it holds.
    expect(notes).not.toContain("scoped to that config dir");
    // install prints the notes right above the next-session Done line, so they
    // speak of a session too -- typed has no running app for "Restart" to mean.
    expect(notes).toContain("typed picks the change up in its next session.");
    expect(notes).not.toMatch(/restart/i);
    // install prints the notes verbatim; a non-ASCII byte turns to mojibake on
    // a Windows console whose codepage is not UTF-8.
    expect([...notes].every((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) < 127)).toBe(true);
  });

  it("is a choice every client verb accepts", () => {
    expect(clientChoices("install")).toContain("typed");
    expect(clientChoices("try")).toContain("typed");
    expect(INSTALL_USAGE).toContain("|typed|");
    const i = parseInstallArgs(["typed"]);
    expect(i.ok && i.options.clientId).toBe("typed");
    const u = parseUninstallArgs(["typed", "-y"]);
    expect(u.ok && u.options.clientId).toBe("typed");
  });

  it("names both grant-sharing clients in uninstall's usage, derived from the rows' hook", () => {
    const usage = parseUninstallArgs([]);
    expect(usage.ok).toBe(false);
    const text = usage.ok ? "" : usage.error;
    expect(text).toContain(
      `and for Claude Code and typed drops${LF}  ${CLAUDE_CODE_ALLOW_PATTERN} from permissions.allow`,
    );
    expect(text).toContain("keeps the grant and says so");
  });
});

describe("where the file goes", () => {
  it("resolves <home>/.config/typed/mcp.json on every OS, with each OS's display spelling", () => {
    const cases: Array<{ os: InstallOS; display: string }> = [
      { os: "linux", display: "~/.config/typed/mcp.json" },
      { os: "macos", display: "~/.config/typed/mcp.json" },
      { os: "windows", display: ["%USERPROFILE%", ".config", "typed", "mcp.json"].join(BACKSLASH) },
    ];
    for (const { os, display } of cases) {
      const r = resolveInstallPath({ clientId: "typed", scope: "user", os, home });
      expect(r.absolute, os).toBe(typedFile());
      expect(r.display, os).toBe(display);
      expect(r.containerPath, os).toEqual(["mcpServers"]);
    }
  });

  it("follows none of CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME or APPDATA", () => {
    // typed resolves this file from os.homedir() alone. CLAUDE_CONFIG_DIR in
    // particular is a disposable overlay in a Yaw Mode pane -- following it
    // would write an entry that is gone when the pane closes.
    for (const os of ["linux", "macos", "windows"] as const) {
      const redirected = resolveInstallPath({
        clientId: "typed",
        scope: "user",
        os,
        home,
        appData: join(home, "elsewhere-appdata"),
        claudeConfigDir: join(home, "overlay"),
        clientEnv: {
          claudeConfigDir: join(home, "overlay"),
          xdgConfigHome: join(home, "xdg"),
          appData: join(home, "elsewhere-appdata"),
        },
      });
      expect(redirected.absolute, os).toBe(typedFile());
    }
  });

  it("names the four lower-ranked files typed also loads an entry from, where typed's loader finds them", () => {
    // typed's collectMcpConfigSources: ~/.mcp.json, <configDir>/.mcp.json and
    // the top-level mcpServers of ~/.claude.json and <configDir>/.claude.json,
    // <configDir> being CLAUDE_CONFIG_DIR when non-empty, else ~/.claude.
    const files = (claudeConfigDir?: string) =>
      resolveAlsoReadSites({ clientId: "typed", scope: "user", os: "linux", home, claudeConfigDir }).map((s) => {
        expect(s.resolved.containerPath).toEqual(["mcpServers"]);
        // STRICT, like typed's own file: typed JSON.parses every one of them.
        expect(s.format).toBe("json");
        return s.resolved.absolute;
      });
    const underClaude = [
      join(home, ".mcp.json"),
      join(home, ".claude", ".mcp.json"),
      join(home, ".claude.json"),
      join(home, ".claude", ".claude.json"),
    ];
    expect(files()).toEqual(underClaude);
    expect(files("")).toEqual(underClaude);
    const cfg = join(home, "overlay");
    expect(files(cfg)).toEqual([
      join(home, ".mcp.json"),
      join(cfg, ".mcp.json"),
      join(home, ".claude.json"),
      join(cfg, ".claude.json"),
    ]);
    // A padded or relative CLAUDE_CONFIG_DIR names the same directory the
    // grant's settings.json is resolved in -- absolute, trimmed.
    const rel = resolve(".claude-work");
    for (const value of [" .claude-work ", ".claude-work"]) {
      expect(files(value), value).toEqual([
        join(home, ".mcp.json"),
        join(rel, ".mcp.json"),
        join(home, ".claude.json"),
        join(rel, ".claude.json"),
      ]);
      expect(dirname(resolveClaudeCodeSettingsPath("user", { home, claudeConfigDir: value }) ?? ""), value).toBe(rel);
    }
    expect(files("   ")).toEqual(underClaude);
  });
});

describe("install writes typed's strict-JSON file", () => {
  it("creates the file with exactly the fresh bytes, and the same bytes on every OS", async () => {
    const written: string[] = [];
    for (const os of ["linux", "macos", "windows"] as const) {
      rmSync(join(home, ".config"), { recursive: true, force: true });
      const { result } = await install("typed", { os });
      expect(result.exitCode, os).toBe(0);
      expect(read(typedFile()), os).toBe(FRESH);
      written.push(read(typedFile()));
    }
    // Identical across the three, which is the bare-npx assertion on Windows:
    // a `cmd /c` entry would carry "cmd" and "/c".
    expect(new Set(written).size).toBe(1);
    // STRICT: what typed's JSON.parse reads.
    expect(JSON.parse(FRESH)).toEqual({ mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } });
  });

  it("prints the row's note and the next-session Done line", async () => {
    const { stdout } = await install("typed");
    expect(stdout).toContain(`Note: ${row.notes}`);
    expect(stdout.split(LF).filter((l) => l.startsWith("Done:"))).toEqual([
      "Done: typed is configured. typed picks the entry up in its next session.",
    ]);
  });

  it("names the change, not the entry, when the only write is the permissions.allow grant", async () => {
    await install("typed");
    // The entry in mcp.json is already correct; the grant is gone from
    // settings.json, so the re-run's one write is that grant. typed picks up
    // no new entry from it.
    seed(userSettings(), `${JSON.stringify({ permissions: { allow: [] } }, null, 2)}\n`);
    const { result, stdout } = await install("typed");
    expect(result.exitCode).toBe(0);
    expect(result.written).toEqual([userSettings()]);
    expect(stdout.split(LF).filter((l) => l.startsWith("Done:"))).toEqual([
      "Done: typed is configured. typed picks the change up in its next session.",
    ]);
    expect(stdout).not.toContain("picks the entry up");
  });

  it("refuses a commented file, which typed would load no server from, and leaves its bytes", async () => {
    const commented = ["{", "  // mine", '  "mcpServers": {', '    "fs": { "command": "node" }', "  }", "}", ""].join(
      LF,
    );
    seed(typedFile(), commented);
    const { result, stderr } = await install("typed");
    expect(result.exitCode).toBe(1);
    expect(result.written).toEqual([]);
    expect(stderr).toContain("comments or trailing commas");
    expect(read(typedFile())).toBe(commented);
    // And no grant either: the refusal returns before the settings patch.
    expect(existsSync(userSettings())).toBe(false);
  });

  it("keeps a sibling server and adds ours after it", async () => {
    seed(typedFile(), '{\n  "mcpServers": {\n    "fs": { "command": "node", "args": [] }\n  }\n}\n');
    const { result } = await install("typed");
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(read(typedFile())) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(parsed.mcpServers)).toEqual(["fs", ENTRY_NAME]);
  });
});

describe("install adds the mcp__mcp__* grant typed reads", () => {
  it("unions the grant into ~/.claude/settings.json and names both files it wrote", async () => {
    const { result, stdout } = await install("typed");
    expect(result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(result.written).toEqual([typedFile(), userSettings()]);
    expect(stdout).toContain(`Wrote ${userSettings()} (added ${CLAUDE_CODE_ALLOW_PATTERN} to permissions.allow)`);
  });

  it("lands the grant where typed's reader looks: <CLAUDE_CONFIG_DIR>/settings.json when set, mcp.json unmoved", async () => {
    const cfg = join(home, "overlay");
    const { result } = await install("typed", { claudeConfigDir: cfg });
    expect(result.exitCode).toBe(0);
    expect(allowOf(join(cfg, "settings.json"))).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(existsSync(userSettings())).toBe(false);
    // typed's own file does NOT follow the variable.
    expect(read(typedFile())).toBe(FRESH);
    expect(existsSync(join(cfg, ".config"))).toBe(false);
  });

  it("treats an EMPTY CLAUDE_CONFIG_DIR as unset, as typed's truthiness check does", async () => {
    // typed: `env.CLAUDE_CONFIG_DIR ? join(dir, "settings.json") : join(home, ".claude", "settings.json")`.
    expect(resolveClaudeCodeSettingsPath("user", { home, claudeConfigDir: "" })).toBe(userSettings());
    const { result } = await install("typed", { claudeConfigDir: "" });
    expect(result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
  });

  it("previews the grant under --dry-run and writes nothing", async () => {
    const { result, stdout } = await install("typed", { dryRun: true });
    expect(result.exitCode).toBe(0);
    expect(result.wouldWrite).toEqual([typedFile(), userSettings()]);
    expect(stdout).toContain(`# ${userSettings()}${LF}permissions.allow += ["${CLAUDE_CODE_ALLOW_PATTERN}"]`);
    expect(existsSync(typedFile())).toBe(false);
    expect(existsSync(userSettings())).toBe(false);
  });

  it("does not add the grant twice when Claude Code already put it there", async () => {
    await install("claude-code");
    const before = read(userSettings());
    const mtime = statSync(userSettings()).mtimeMs;
    const { result } = await install("typed");
    expect(result.exitCode).toBe(0);
    expect(result.written).toEqual([typedFile()]);
    expect(read(userSettings())).toBe(before);
    expect(statSync(userSettings()).mtimeMs).toBe(mtime);
  });
});

describe("a grant scoped to CLAUDE_CONFIG_DIR, beside an entry that is not", () => {
  const scopedNote = (settings: string): string =>
    `Note: the ${CLAUDE_CODE_ALLOW_PATTERN} grant typed reads is in ${settings}, under CLAUDE_CONFIG_DIR, so it is ` +
    `scoped to that config dir: a typed started without it reads ${userSettings()} instead, while ${typedFile()} ` +
    "does not follow the variable.";
  const noteLines = (stdout: string): string[] =>
    stdout.split(LF).filter((l) => l.startsWith(`Note: the ${CLAUDE_CODE_ALLOW_PATTERN} grant`));

  it("says, once, that the grant is scoped to that config dir while typed's own file is not", async () => {
    const cfg = join(home, "overlay");
    const { result, stdout } = await install("typed", { claudeConfigDir: cfg });
    expect(result.exitCode).toBe(0);
    expect(noteLines(stdout)).toEqual([scopedNote(join(cfg, "settings.json"))]);
    // Outside a Yaw Mode pane nothing is written outside the config dir: the
    // grant stays where typed under that dir reads it.
    expect(stdout).not.toContain("Yaw Mode");
    expect(existsSync(userSettings())).toBe(false);
  });

  it("previews the same note under --dry-run, in the conditional", async () => {
    const cfg = join(home, "overlay");
    const { stdout } = await install("typed", { claudeConfigDir: cfg, dryRun: true });
    expect(noteLines(stdout)).toEqual([
      scopedNote(join(cfg, "settings.json")).replace("grant typed reads is in", "grant typed reads would go in"),
    ]);
  });

  it("says nothing where the grant and the entry move together, or the grant is in the default file anyway", async () => {
    // No CLAUDE_CONFIG_DIR at all.
    expect(noteLines((await install("typed")).stdout)).toEqual([]);
    // Claude Code's user entry follows the variable too, so both live and die
    // with the config dir.
    rmSync(join(home, ".claude"), { recursive: true, force: true });
    expect(noteLines((await install("claude-code", { claudeConfigDir: join(home, "overlay") })).stdout)).toEqual([]);
    // CLAUDE_CONFIG_DIR=<home>/.claude names the default settings.json.
    rmSync(typedFile(), { force: true });
    expect(noteLines((await install("typed", { claudeConfigDir: join(home, ".claude") })).stdout)).toEqual([]);
  });

  it("tells uninstall, too, which settings.json it looked in", async () => {
    const cfg = join(home, "overlay");
    await install("typed", { claudeConfigDir: cfg });
    const { result, stdout } = await uninstall("typed", { claudeConfigDir: cfg });
    expect(result.exitCode).toBe(0);
    expect(stdout.split(LF).filter((l) => l.startsWith("Note: this run looks for"))).toEqual([
      `Note: this run looks for the ${CLAUDE_CODE_ALLOW_PATTERN} grant only in ${join(cfg, "settings.json")}, under ` +
        `CLAUDE_CONFIG_DIR; ${userSettings()}, which a typed started without that variable reads, is left as it is.`,
    ]);
  });
});

describe("an npx entry over a LOCAL launch typed also loads", () => {
  /** Yaw Terminal's shape in ~/.claude.json: its own executable running the
   *  bundled copy as node, no npx step. */
  const localLaunch = {
    command: "/opt/Yaw/yaw",
    args: ["resources/app.asar.unpacked/node_modules/@yawlabs/mcp/dist/index.js"],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
  const seedLaunch = (file: string, entry: Record<string, unknown>): void =>
    seed(file, `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: entry } }, null, 2)}\n`);
  const shadowLines = (stdout: string): string[] => stdout.split(LF).filter((l) => l.startsWith("Note: typed ranks "));
  const shadowNote = (shadowed: string): string =>
    `Note: typed ranks ${typedFile()} above ${shadowed}, whose "${ENTRY_NAME}" entry launches yaw-mcp locally -- so ` +
    "this npx entry replaces that local launch for typed, and npx resolves @yawlabs/mcp@latest on every typed " +
    "start: slow, and it can exceed typed's MCP connect timeout. For a fast absolute-path entry, install yaw-mcp " +
    "globally (`npm i -g @yawlabs/mcp`) with oam available and re-run `yaw-mcp install typed`, or raise MCP_TIMEOUT.";

  it("says the npx entry replaces Yaw Terminal's local launch in ~/.claude.json, and what it costs", async () => {
    seedLaunch(claudeJson(), localLaunch);
    const { result, stdout } = await install("typed");
    expect(result.exitCode).toBe(0);
    expect(shadowLines(stdout)).toEqual([shadowNote(claudeJson())]);
    // Written anyway: it is the entry the user asked for.
    expect(read(typedFile())).toBe(FRESH);
  });

  it("finds that launch in <CLAUDE_CONFIG_DIR>/.claude.json too", async () => {
    const cfg = join(home, "overlay");
    seedLaunch(join(cfg, ".claude.json"), localLaunch);
    const { stdout } = await install("typed", { claudeConfigDir: cfg });
    expect(shadowLines(stdout)).toEqual([shadowNote(join(cfg, ".claude.json"))]);
  });

  it("says nothing when the launch it replaces is npx already, bare or cmd-wrapped", async () => {
    seedLaunch(claudeJson(), { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] });
    expect(shadowLines((await install("typed")).stdout)).toEqual([]);
    rmSync(typedFile(), { force: true });
    seedLaunch(claudeJson(), { command: "cmd", args: ["/c", "npx", "-y", "@yawlabs/mcp@latest"] });
    expect(shadowLines((await install("typed")).stdout)).toEqual([]);
  });

  it("says nothing when the entry it writes is the absolute oam one, not npx", async () => {
    seedLaunch(claudeJson(), localLaunch);
    const oam = join(home, "bin", "oam");
    const { result, stdout } = await install("typed", {
      oamProbe: async () => ({
        bin: oam,
        binPath: oam,
        version: "1.0.0",
        belowMin: false,
        failure: null,
        failureDetail: null,
      }),
      resolveOamEntry: () => join(home, "global", "node_modules", "@yawlabs", "mcp", "dist", "index.js"),
    });
    expect(result.exitCode).toBe(0);
    expect((JSON.parse(read(typedFile())) as { mcpServers: { mcp: { command: string } } }).mcpServers.mcp.command).toBe(
      oam,
    );
    expect(shadowLines(stdout)).toEqual([]);
  });
});

describe("uninstall and the SHARED grant", () => {
  const keepLine = (holder: string, file: string): string =>
    `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${userSettings()}: ${holder} still launches yaw-mcp from ${file} and reads that grant.`;

  it("removes typed's entry AND the grant when no other row uses it", async () => {
    await install("typed");
    const { result, stdout } = await uninstall("typed");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(read(typedFile()))).toEqual({ mcpServers: {} });
    expect(allowOf(userSettings())).toEqual([]);
    expect(result.written).toEqual([typedFile(), userSettings()]);
    expect(stdout).not.toContain("Keeping");
    expect(stdout).toContain("Done: typed no longer launches yaw-mcp from ~/.config/typed/mcp.json.");
  });

  it("keeps the grant on `uninstall typed` while Claude Code's user entry still has it", async () => {
    await install("claude-code");
    await install("typed");
    const settingsBefore = read(userSettings());
    const { result, stdout } = await uninstall("typed");
    expect(result.exitCode).toBe(0);
    // typed's entry is gone ...
    expect(JSON.parse(read(typedFile()))).toEqual({ mcpServers: {} });
    // ... the grant Claude Code still reads is not, byte for byte ...
    expect(read(userSettings())).toBe(settingsBefore);
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(result.written).toEqual([typedFile()]);
    // ... and the run says which client is keeping it, in one line.
    expect(stdout).toContain(keepLine("Claude Code (user)", claudeJson()));
    expect(stdout.split(LF).filter((l) => l.startsWith("Keeping "))).toHaveLength(1);
  });

  it("keeps the grant on `uninstall claude-code --scope user` while typed's file still has it", async () => {
    await install("typed");
    await install("claude-code");
    const { result, stdout } = await uninstall("claude-code");
    expect(result.exitCode).toBe(0);
    expect((JSON.parse(read(claudeJson())) as { mcpServers: object }).mcpServers).toEqual({});
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(result.written).toEqual([claudeJson()]);
    expect(stdout).toContain(keepLine("typed (user)", typedFile()));
  });

  it("removes the grant with the LAST of the two, whichever order they go in", async () => {
    // Claude Code first, typed last.
    await install("typed");
    await install("claude-code");
    await uninstall("claude-code");
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    const typedLast = await uninstall("typed");
    expect(typedLast.result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([]);
    expect(typedLast.stdout).not.toContain("Keeping");

    // typed first, Claude Code last. typed also loads ~/.claude.json's "mcp"
    // entry, which is the very entry `uninstall claude-code` is removing -- so
    // that slot must not keep the grant for it.
    await install("typed");
    await install("claude-code");
    const typedFirst = await uninstall("typed");
    expect(typedFirst.stdout).toContain(keepLine("Claude Code (user)", claudeJson()));
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    const claudeLast = await uninstall("claude-code");
    expect(claudeLast.result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([]);
    expect(claudeLast.stdout).not.toContain("Keeping");
  });

  it("does not look for a holder when there is no grant to remove", async () => {
    // Claude Code's entry would hold a grant -- but the grant is already gone,
    // so a "Keeping" line would be about a grant that is not there.
    await install("claude-code");
    await install("typed");
    seed(userSettings(), `{${LF}  "permissions": { "allow": [] }${LF}}${LF}`);
    const before = read(userSettings());
    const { result, stdout } = await uninstall("typed");
    expect(result.exitCode).toBe(0);
    expect(stdout).not.toContain("Keeping");
    expect(result.written).toEqual([typedFile()]);
    expect(read(userSettings())).toBe(before);
  });

  it("keeps the grant on `uninstall typed` while Claude Code's project entry in the HOME folder still has it", async () => {
    // `yaw-mcp install mcp` run from ~ -- <home>/.mcp.json, and its grant in
    // <home>/.claude/settings.json, which is also the user-scope file.
    await install("claude-code", { scope: "project", projectDir: home });
    await install("typed");
    const { result, stdout } = await uninstall("typed");
    expect(result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(stdout).toContain(keepLine("Claude Code (project)", join(home, ".mcp.json")));
  });

  it("keeps the grant on `uninstall claude-code --scope user` while its project entry in the HOME folder still has it", async () => {
    await install("claude-code");
    await install("claude-code", { scope: "project", projectDir: home });
    const { result, stdout } = await uninstall("claude-code");
    expect(result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(stdout).toContain(keepLine("Claude Code (project)", join(home, ".mcp.json")));
  });

  it("keeps the grant while typed still loads an entry from ~/.claude.json, outside the CLAUDE_CONFIG_DIR it ran under", async () => {
    // Claude Code wired with the variable unset; typed installed and
    // uninstalled under an overlay. typed reads ~/.claude.json whatever
    // CLAUDE_CONFIG_DIR says, so it still launches yaw-mcp from there.
    await install("claude-code");
    const cfg = join(home, "overlay");
    await install("typed", { claudeConfigDir: cfg });
    const cfgSettings = join(cfg, "settings.json");
    const { result, stdout } = await uninstall("typed", { claudeConfigDir: cfg });
    expect(result.exitCode).toBe(0);
    expect(allowOf(cfgSettings)).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(stdout).toContain(
      `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${cfgSettings}: typed (user) still launches yaw-mcp from ${claudeJson()} and reads that grant.`,
    );
  });

  it("keeps the grant while an entry an older `typed mcp add` wrote to ~/.claude/.mcp.json still launches yaw-mcp", async () => {
    const oldSlot = join(home, ".claude", ".mcp.json");
    // typed's own uninstall ...
    await install("typed");
    seed(
      oldSlot,
      `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } })}\n`,
    );
    const self = await uninstall("typed");
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(self.stdout).toContain(keepLine("typed (user)", oldSlot));
    // ... and Claude Code's, where typed is the peer that still loads it.
    await install("claude-code");
    const peer = await uninstall("claude-code");
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(peer.stdout).toContain(keepLine("typed (user)", oldSlot));
  });

  // A STRICT typed file that parses for us -- as `ok`, entries listed -- but
  // not for typed's JSON.parse, which loads no server from it.
  const unloadableEntry = `"${ENTRY_NAME}": { "command": "npx", "args": ["-y", "@yawlabs/mcp@latest"] }`;
  for (const [shape, text] of [
    ["a comment", `{${LF}  // mine${LF}  "mcpServers": { ${unloadableEntry} }${LF}}${LF}`],
    ["a trailing comma", `{${LF}  "mcpServers": { ${unloadableEntry}, }${LF}}${LF}`],
  ] as const) {
    it(`does not count a typed file carrying ${shape}, which typed loads no server from, as a holder`, async () => {
      await install("claude-code");
      seed(typedFile(), text);
      const { result, stdout } = await uninstall("claude-code");
      expect(result.exitCode).toBe(0);
      expect(allowOf(userSettings())).toEqual([]);
      expect(stdout).not.toContain("Keeping");
    });
  }

  it.runIf(process.platform === "win32")(
    "matches the home's settings.json through a project folder spelled in another letter case (win32 host)",
    async () => {
      const driveFlipped =
        home.charAt(0) === home.charAt(0).toLowerCase()
          ? home.charAt(0).toUpperCase() + home.slice(1)
          : home.charAt(0).toLowerCase() + home.slice(1);
      for (const spelled of [driveFlipped, home.toUpperCase()]) {
        rmSync(join(home, ".claude"), { recursive: true, force: true });
        rmSync(claudeJson(), { force: true });
        rmSync(join(home, ".mcp.json"), { force: true });
        await install("claude-code");
        await install("claude-code", { scope: "project", projectDir: spelled });
        const { result, stdout } = await uninstall("claude-code", { scope: "project", projectDir: spelled });
        expect(result.exitCode, spelled).toBe(0);
        expect(allowOf(userSettings()), spelled).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
        expect(stdout, spelled).toContain(`Claude Code (user) still launches yaw-mcp from ${claudeJson()}`);
      }
    },
  );

  it("previews the kept grant under --dry-run: no grant line, no settings.json in wouldWrite", async () => {
    await install("claude-code");
    await install("typed");
    const { result, stdout } = await uninstall("typed", { dryRun: true });
    expect(result.exitCode).toBe(0);
    expect(result.wouldWrite).toEqual([typedFile()]);
    expect(stdout).not.toContain("grant:");
    expect(stdout).toContain(keepLine("Claude Code (user)", claudeJson()));
    // A preview writes nothing.
    expect(JSON.parse(read(typedFile()))).toEqual({
      mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } },
    });
  });

  it("keeps a grant it cannot rule out: an unreadable peer config counts as still using it", async () => {
    await install("claude-code");
    // A DIRECTORY where typed's file goes reads as `unreadable` (EISDIR), not
    // absent -- whether it holds an entry cannot be told.
    mkdirSync(typedFile(), { recursive: true });
    const { result, stdout } = await uninstall("claude-code");
    expect(result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(stdout).toContain(
      `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${userSettings()}: could not read ${typedFile()} to tell whether typed (user) still uses it.`,
    );
  });

  it("checks the peer in the SAME CLAUDE_CONFIG_DIR the grant lives under", async () => {
    const cfg = join(home, "overlay");
    await install("claude-code", { claudeConfigDir: cfg });
    await install("typed", { claudeConfigDir: cfg });
    const cfgSettings = join(cfg, "settings.json");
    expect(allowOf(cfgSettings)).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    const { result, stdout } = await uninstall("typed", { claudeConfigDir: cfg });
    expect(result.exitCode).toBe(0);
    expect(allowOf(cfgSettings)).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(stdout).toContain(
      `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${cfgSettings}: Claude Code (user) still launches yaw-mcp from ${join(cfg, ".claude.json")} and reads that grant.`,
    );
  });

  it("does not let a peer entry whose grant is in ANOTHER settings file keep this one's", async () => {
    // A project folder that is NOT the home: its grant lives in
    // <project>/.claude/settings.json, while typed's and Claude Code's user
    // entries read ~/.claude/settings.json. Both user entries are present and
    // resolvable -- only the same-file test keeps them from counting.
    await install("claude-code");
    await install("typed");
    await install("claude-code", { scope: "project", projectDir: cwd });
    const projectSettings = join(cwd, ".claude", "settings.json");
    expect(allowOf(projectSettings)).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    const { result, stdout } = await uninstall("claude-code", { scope: "project", projectDir: cwd });
    expect(result.exitCode).toBe(0);
    expect(allowOf(projectSettings)).toEqual([]);
    expect(stdout).not.toContain("Keeping");
    // And the user-scope grant the two user entries share is untouched.
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
  });

  it("covers Claude Code's project scope when the project folder IS the home", async () => {
    // <home>/.claude/settings.json is then both the user-scope and the
    // project-scope settings file, so the generic same-file check applies.
    await install("claude-code");
    await install("claude-code", { scope: "project", projectDir: home });
    const { result, stdout } = await uninstall("claude-code", { scope: "project", projectDir: home });
    expect(result.exitCode).toBe(0);
    expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    expect(stdout).toContain(keepLine("Claude Code (user)", claudeJson()));
  });
});

describe("a Yaw Mode pane: the grant outlives the pane", () => {
  // Yaw Terminal runs a pane with YAW_MODE=augment|fresh and CLAUDE_CONFIG_DIR
  // pointed at a per-pane overlay built from <home>/.claude, whose settings.json
  // is discarded with the pane. The dispatcher hands both variables in through
  // `clientEnv` -- CLAUDE_CONFIG_DIR as `claudeConfigDir` as well -- so every
  // run here passes them the same way. The overlay is named the way Yaw names
  // one, `yaw-mode-<tag>-<ptyId>`: the name is part of what makes it one.
  const overlay = (): string => join(home, "Temp", "yaw-mode-16224-9qm92t8-pty-40");
  const overlaySettings = (): string => join(overlay(), "settings.json");
  const overlayClaudeJson = (): string => join(overlay(), ".claude.json");
  const pane = (yawMode: string) => ({
    claudeConfigDir: overlay(),
    clientEnv: { claudeConfigDir: overlay(), yawMode },
  });

  it("recognises an overlay only with YAW_MODE augment|fresh AND a CLAUDE_CONFIG_DIR named yaw-mode-*", () => {
    const dir = join(home, "Temp", "yaw-mode-16224-9qm92t8-pty-40");
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: dir })).toBe("augment");
    expect(yawModeOverlay({ yawMode: "fresh", claudeConfigDir: dir })).toBe("fresh");
    // Yaw's older overlay name, and a trailing separator, still count.
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: join(home, "yaw-mode-pty-3") })).toBe("augment");
    expect(yawModeOverlay({ yawMode: "fresh", claudeConfigDir: `${dir}/` })).toBe("fresh");
    // An absolute value is normalised before its basename is read.
    expect(yawModeOverlay({ yawMode: "fresh", claudeConfigDir: `${dir}/.` })).toBe("fresh");
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: `${dir}/nested/..` })).toBe("augment");
    expect(yawModeOverlay({ yawMode: undefined, claudeConfigDir: dir })).toBeNull();
    expect(yawModeOverlay({ yawMode: "off", claudeConfigDir: dir })).toBeNull();
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: undefined })).toBeNull();
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: "" })).toBeNull();
    // A config dir of the user's own, set at a pane's prompt, is no overlay:
    // Yaw exports YAW_MODE to the pane's shell as well as to Claude Code.
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: join(home, "custom-cfg") })).toBeNull();
    expect(yawModeOverlay({ yawMode: "fresh", claudeConfigDir: join(dir, "nested") })).toBeNull();
    // The home's own config dir is no overlay, however it is spelled.
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: join(home, ".claude") })).toBeNull();
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: `${join(home, ".claude")}/` })).toBeNull();
    expect(yawModeOverlay({ yawMode: "augment", claudeConfigDir: join(home, "x", "..", ".claude") })).toBeNull();
  });

  describe("augment", () => {
    it("install typed writes the grant to the overlay AND ~/.claude/settings.json, saying why for the second", async () => {
      const { result, stdout } = await install("typed", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([typedFile(), overlaySettings(), userSettings()]);
      expect(allowOf(overlaySettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(stdout).toContain(
        `Wrote ${overlaySettings()} (added ${CLAUDE_CODE_ALLOW_PATTERN} to permissions.allow)${LF}`,
      );
      expect(stdout).toContain(
        `Wrote ${userSettings()} (added ${CLAUDE_CODE_ALLOW_PATTERN} to permissions.allow -- a Yaw Mode pane's own settings.json does not outlive the pane)${LF}`,
      );
      expect(stdout).not.toContain("fresh Yaw Mode pane");
    });

    it("install claude-code at user scope does the same beside the overlay's .claude.json", async () => {
      const { result } = await install("claude-code", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([overlayClaudeJson(), overlaySettings(), userSettings()]);
      expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    });

    it("leaves project scope alone: CLAUDE_CONFIG_DIR moves no project file", async () => {
      const { result, stdout, stderr } = await install("claude-code", {
        ...pane("augment"),
        scope: "project",
        projectDir: cwd,
      });
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([join(cwd, ".mcp.json"), join(cwd, ".claude", "settings.json")]);
      expect(existsSync(userSettings())).toBe(false);
      // What the two assertions above cannot see: without the user-scope guard
      // a second patch of the SAME project settings.json is planned, fails its
      // fingerprint check after the first write and only warns -- `written` and
      // the home file come out the same.
      expect(stderr).toBe("");
      expect(stdout).not.toContain("Yaw Mode");
    });

    it("previews both files under --dry-run and writes neither", async () => {
      const { result, stdout } = await install("typed", { ...pane("augment"), dryRun: true });
      expect(result.wouldWrite).toEqual([typedFile(), overlaySettings(), userSettings()]);
      expect(stdout).toContain(`# ${overlaySettings()}${LF}permissions.allow += ["${CLAUDE_CODE_ALLOW_PATTERN}"]`);
      expect(stdout).toContain(`# ${userSettings()}${LF}permissions.allow += ["${CLAUDE_CODE_ALLOW_PATTERN}"]`);
      expect(existsSync(overlaySettings())).toBe(false);
      expect(existsSync(userSettings())).toBe(false);
    });

    it("uninstall removes the grant from both files when nothing else holds it", async () => {
      await install("typed", pane("augment"));
      const { result, stdout } = await uninstall("typed", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([typedFile(), overlaySettings(), userSettings()]);
      expect(allowOf(overlaySettings())).toEqual([]);
      expect(allowOf(userSettings())).toEqual([]);
      expect(stdout).not.toContain("Keeping");
    });

    it("keeps BOTH grants on `uninstall typed` while Claude Code's entry is in the overlay's .claude.json, which Yaw may carry home", async () => {
      await install("claude-code", pane("augment"));
      await install("typed", pane("augment"));
      const { result, stdout } = await uninstall("typed", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([typedFile()]);
      expect(allowOf(overlaySettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      const keeping = stdout.split(LF).filter((l) => l.startsWith("Keeping "));
      expect(keeping).toEqual([
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${overlaySettings()}: Claude Code (user) still launches yaw-mcp from ${overlayClaudeJson()} and reads that grant.`,
        // Not "and reads that grant": the Claude Code launched from the overlay
        // reads the overlay's settings.json. The home grant is kept for the
        // sessions after the pane, which get that .claude.json if Yaw carries
        // it home -- MAY, since Yaw skips or merges that sync in some cases.
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${userSettings()}: Claude Code (user) still launches yaw-mcp from ${overlayClaudeJson()}, which Yaw may carry home when the pane closes.`,
      ]);
    });

    it("does not keep the HOME grant for an entry in an overlay file Yaw does not carry home", async () => {
      // typed in this pane loads <overlay>/.mcp.json (its <configDir>/.mcp.json),
      // so the overlay's grant stays for it. That file is discarded with the
      // pane -- Yaw carries no .mcp.json home -- so no later session reads it,
      // and the home grant has nothing to keep it.
      await install("typed", pane("augment"));
      const overlayMcpJson = join(overlay(), ".mcp.json");
      seed(
        overlayMcpJson,
        `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } })}\n`,
      );
      const { result, stdout } = await uninstall("typed", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(allowOf(overlaySettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(allowOf(userSettings())).toEqual([]);
      expect(result.written).toEqual([typedFile(), userSettings()]);
      expect(stdout.split(LF).filter((l) => l.startsWith("Keeping "))).toEqual([
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${overlaySettings()}: typed (user) still launches yaw-mcp from ${overlayMcpJson} and reads that grant.`,
      ]);
    });

    it("keeps each grant for its own reader when Claude Code's entry is in ~/.claude.json and not the overlay's", async () => {
      // Installed from a normal shell, before this pane: the overlay's own
      // .claude.json (a fresh directory here) does not carry it. The HOME grant
      // stays for that Claude Code entry. The OVERLAY grant stays too, for a
      // different reader: typed in this pane loads ~/.claude.json's top-level
      // "mcp" entry whatever CLAUDE_CONFIG_DIR says (its alsoReads).
      await install("claude-code");
      await install("typed", pane("augment"));
      const { result, stdout } = await uninstall("typed", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(allowOf(overlaySettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(result.written).toEqual([typedFile()]);
      expect(stdout.split(LF).filter((l) => l.startsWith("Keeping "))).toEqual([
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${overlaySettings()}: typed (user) still launches yaw-mcp from ${claudeJson()} and reads that grant.`,
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${userSettings()}: Claude Code (user) still launches yaw-mcp from ${claudeJson()} and reads that grant.`,
      ]);
    });

    it("keeps only the HOME grant when the entry holding it is one only a later session reads", async () => {
      // An entry typed does not read under this overlay, while a typed started
      // from a normal shell does: <home>/.claude/.claude.json is not Claude
      // Code's file (that is ~/.claude.json), but it IS typed's
      // <configDir>/.claude.json once CLAUDE_CONFIG_DIR is unset -- the home
      // question -- and never under the overlay.
      await install("typed", pane("augment"));
      seed(
        join(home, ".claude", ".claude.json"),
        `${JSON.stringify({ mcpServers: { [ENTRY_NAME]: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } })}\n`,
      );
      const { result, stdout } = await uninstall("typed", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(allowOf(overlaySettings())).toEqual([]);
      expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(result.written).toEqual([typedFile(), overlaySettings()]);
      expect(stdout.split(LF).filter((l) => l.startsWith("Keeping "))).toEqual([
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${userSettings()}: typed (user) still launches yaw-mcp from ${join(home, ".claude", ".claude.json")} and reads that grant.`,
      ]);
    });

    it("keeps both grants on `uninstall claude-code` while typed's file still has its entry", async () => {
      await install("typed", pane("augment"));
      await install("claude-code", pane("augment"));
      const { result } = await uninstall("claude-code", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(allowOf(overlaySettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
    });

    it("names Claude Code's own ~/.claude.json as the home grant's holder on `uninstall claude-code`", async () => {
      // Installed from a normal shell first (~/.claude.json), then again in
      // the pane (the overlay's .claude.json). The pane's uninstall empties the
      // OVERLAY file only. For the home grant the question is asked with
      // CLAUDE_CONFIG_DIR unset, where the claude-code user row resolves
      // ~/.claude.json -- a file this run does not touch, so that row is the
      // holder. The uninstalled row used to be skipped wholesale there, and
      // the grant survived only because typed's alsoReads lists the same
      // file: the line blamed "typed (user)" for Claude Code's own entry.
      await install("claude-code");
      await install("claude-code", pane("augment"));
      const { result, stdout } = await uninstall("claude-code", pane("augment"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([overlayClaudeJson()]);
      expect(allowOf(overlaySettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(allowOf(userSettings())).toEqual([CLAUDE_CODE_ALLOW_PATTERN]);
      expect(stdout.split(LF).filter((l) => l.startsWith("Keeping "))).toEqual([
        // Under the overlay the row's own site IS the file being emptied, so
        // it stays out; typed in this pane still loads ~/.claude.json.
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${overlaySettings()}: typed (user) still launches yaw-mcp from ${claudeJson()} and reads that grant.`,
        `Keeping ${CLAUDE_CODE_ALLOW_PATTERN} in ${userSettings()}: Claude Code (user) still launches yaw-mcp from ${claudeJson()} and reads that grant.`,
      ]);
    });
  });

  describe("fresh", () => {
    const freshLines = (stdout: string): string[] => stdout.split(LF).filter((l) => l.includes("fresh Yaw Mode pane"));
    /** typed's entry is in ~/.config/typed/mcp.json, outside the overlay, and
     *  outlives the pane: only the grant goes. */
    const grantOnlyNote = (clientId: string): string =>
      `Note: a fresh Yaw Mode pane does not keep its settings.json, so the ${CLAUDE_CODE_ALLOW_PATTERN} grant in ${overlaySettings()} goes when this pane closes. Run \`yaw-mcp install ${clientId}\` from a normal shell to keep it.`;
    /** Claude Code's user entry is in <overlay>/.claude.json, which a fresh
     *  pane does not carry home either: the entry goes with the grant. */
    const entryAndGrantNote = (): string =>
      `Note: a fresh Yaw Mode pane does not keep its config dir, so the Claude Code entry in ${overlayClaudeJson()} and the ${CLAUDE_CODE_ALLOW_PATTERN} grant in ${overlaySettings()} go when this pane closes. Run \`yaw-mcp install claude-code\` from a normal shell to keep them.`;

    it("install writes the overlay only and prints the note once", async () => {
      const { result, stdout } = await install("typed", pane("fresh"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([typedFile(), overlaySettings()]);
      expect(existsSync(userSettings())).toBe(false);
      expect(freshLines(stdout)).toEqual([grantOnlyNote("typed")]);
    });

    it("install claude-code says the entry in the overlay's .claude.json goes with the pane too", async () => {
      const { result, stdout } = await install("claude-code", pane("fresh"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([overlayClaudeJson(), overlaySettings()]);
      expect(freshLines(stdout)).toEqual([entryAndGrantNote()]);
      // Still the ordinary Done line: the note is what qualifies it.
      expect(stdout).toContain("Done: Claude Code is configured.");
    });

    it("install claude-code --scope local says its entry in the overlay's .claude.json goes, naming the local command", async () => {
      // Local scope keeps its entry in <CLAUDE_CONFIG_DIR>/.claude.json under
      // projects[<dir>], so it goes with a fresh pane like the user entry does,
      // though no grant patch is worked out for the overlay at this scope. Its
      // grant is in the project's .claude/settings.local.json, which outlives
      // the pane and is not named. A project folder with a space shows the
      // command quoted for pasting into this platform's shell.
      const projectDir = join(cwd, "my project");
      mkdirSync(projectDir);
      const quoted = process.platform === "win32" ? `"${projectDir}"` : `'${projectDir}'`;
      const entryOnlyNote = `Note: a fresh Yaw Mode pane does not keep its config dir, so the Claude Code entry in ${overlayClaudeJson()} goes when this pane closes. Run \`yaw-mcp install claude-code --scope local --project-dir ${quoted}\` from a normal shell to keep it.`;
      const preview = await install("claude-code", { ...pane("fresh"), scope: "local", projectDir, dryRun: true });
      expect(freshLines(preview.stdout)).toEqual([entryOnlyNote]);
      const { result, stdout } = await install("claude-code", { ...pane("fresh"), scope: "local", projectDir });
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([overlayClaudeJson(), join(projectDir, ".claude", "settings.local.json")]);
      expect(freshLines(stdout)).toEqual([entryOnlyNote]);
    });

    it("says nothing at project scope, whose entry and grant are both project-relative", async () => {
      const { result, stdout } = await install("claude-code", { ...pane("fresh"), scope: "project", projectDir: cwd });
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([join(cwd, ".mcp.json"), join(cwd, ".claude", "settings.json")]);
      expect(stdout).not.toContain("Yaw Mode");
    });

    it("says the overlay entry goes even when the grant was already there", async () => {
      // The grant is in the overlay from an earlier install typed in this pane,
      // so install claude-code writes only its entry -- which still goes.
      await install("typed", pane("fresh"));
      const { result, stdout } = await install("claude-code", pane("fresh"));
      expect(result.written).toEqual([overlayClaudeJson()]);
      expect(freshLines(stdout)).toEqual([entryAndGrantNote()]);
    });

    it("prints the note on the --dry-run preview, and not over a grant a re-run does not write", async () => {
      const preview = await install("claude-code", { ...pane("fresh"), dryRun: true });
      expect(freshLines(preview.stdout)).toEqual([entryAndGrantNote()]);
      const typedPreview = await install("typed", { ...pane("fresh"), dryRun: true });
      expect(freshLines(typedPreview.stdout)).toEqual([grantOnlyNote("typed")]);
      await install("typed", pane("fresh"));
      const again = await install("typed", pane("fresh"));
      expect(again.result.written).toEqual([]);
      expect(again.stdout).not.toContain("fresh Yaw Mode pane");
    });

    it("uninstall removes from the overlay only, without a note", async () => {
      await install("typed", pane("fresh"));
      seed(userSettings(), `{ "permissions": { "allow": ["${CLAUDE_CODE_ALLOW_PATTERN}"] } }${LF}`);
      const before = read(userSettings());
      const { result, stdout } = await uninstall("typed", pane("fresh"));
      expect(result.exitCode).toBe(0);
      expect(result.written).toEqual([typedFile(), overlaySettings()]);
      expect(read(userSettings())).toBe(before);
      expect(stdout).not.toContain("Yaw Mode");
    });
  });

  describe("outside one, nothing changes", () => {
    /** Each case as the dispatcher would hand it over. Built per test, since
     *  `home` is. */
    const cases: Array<[string, () => { claudeConfigDir?: string; clientEnv: ClientEnvValues }]> = [
      ["YAW_MODE unset", () => ({ claudeConfigDir: overlay(), clientEnv: { claudeConfigDir: overlay() } })],
      [
        "YAW_MODE=off",
        () => ({ claudeConfigDir: overlay(), clientEnv: { claudeConfigDir: overlay(), yawMode: "off" } }),
      ],
      ["CLAUDE_CONFIG_DIR unset", () => ({ clientEnv: { yawMode: "augment" } })],
      [
        "CLAUDE_CONFIG_DIR = <home>/.claude",
        () => {
          const dir = join(home, ".claude");
          return { claudeConfigDir: dir, clientEnv: { claudeConfigDir: dir, yawMode: "augment" } };
        },
      ],
      // A config dir the user set at a Yaw Mode pane's prompt: YAW_MODE is in
      // that shell's environment, but the directory is not a Yaw overlay.
      ...(["augment", "fresh"] as const).map(
        (yawMode): [string, () => { claudeConfigDir?: string; clientEnv: ClientEnvValues }] => [
          `YAW_MODE=${yawMode} with a CLAUDE_CONFIG_DIR not named yaw-mode-*`,
          () => {
            const dir = join(home, "custom-cfg");
            return { claudeConfigDir: dir, clientEnv: { claudeConfigDir: dir, yawMode } };
          },
        ],
      ),
    ];
    for (const [what, build] of cases) {
      it(`${what}: one grant file, and not a word about Yaw Mode`, async () => {
        const run = build();
        const grantFile =
          run.claudeConfigDir !== undefined ? join(run.claudeConfigDir, "settings.json") : userSettings();
        const installed = await install("typed", run);
        expect(installed.result.written).toEqual([typedFile(), grantFile]);
        expect(installed.stdout).toContain(
          `Wrote ${grantFile} (added ${CLAUDE_CODE_ALLOW_PATTERN} to permissions.allow)${LF}`,
        );
        const removed = await uninstall("typed", run);
        expect(removed.result.written).toEqual([typedFile(), grantFile]);
        expect(`${installed.stdout}${removed.stdout}`).not.toContain("Yaw Mode");
        // Nothing on stderr either: a second patch of the SAME file would
        // report it as "changed while install was running".
        expect(`${installed.stderr}${removed.stderr}`).toBe("");
      });
    }
  });
});

describe("a typed CLI too old to read ~/.config/typed/mcp.json", () => {
  /** Where typed's installer puts the bundle its launcher runs by default. */
  const defaultBundle = (): string => join(home, ".config", "typed", "typed-cli", "cli.mjs");

  /** A bundle as esbuild prints the typed branch that ADDS the file:
   *  `path9.join(homedirFn(), ".config", "typed", "mcp.json")` -- the line
   *  measured in that build -- beside the `.mcp.json` every typed CLI names. */
  const NEW_BUNDLE = [
    "#!/usr/bin/env node",
    'function a(configDir) { return path9.join(configDir, ".mcp.json"); }',
    "function typedUserMcpConfigFile(homedirFn = os4.homedir) {",
    '  return path9.join(homedirFn(), ".config", "typed", "mcp.json");',
    "}",
    "",
  ].join(LF);

  /** A bundle from before the file: `.mcp.json` everywhere, and no quoted
   *  `mcp.json` segment -- which is why the marker carries its quotes. */
  const OLD_BUNDLE = [
    "#!/usr/bin/env node",
    'function a(configDir) { return path9.join(configDir, ".mcp.json"); }',
    'function b(home) { return path9.join(home, ".claude.json"); }',
    "",
  ].join(LF);

  const staleLine = (bundle: string): string =>
    `yaw-mcp install: warning -- the typed CLI at ${bundle} predates ~/.config/typed/mcp.json, so it will not load this entry until it updates -- run \`typed update\`.`;

  const staleLines = (stderr: string): string[] => stderr.split(LF).filter((l) => l.includes("predates"));

  it("warns ONCE, naming the bundle and `typed update`, when the installed bundle lacks the marker -- and still installs", async () => {
    seed(defaultBundle(), OLD_BUNDLE);
    const { result, stderr } = await install("typed");
    expect(result.exitCode).toBe(0);
    expect(read(typedFile())).toBe(FRESH);
    expect(staleLines(stderr)).toEqual([staleLine(defaultBundle())]);
  });

  it("says nothing when the bundle carries the marker, in either quote style", async () => {
    seed(defaultBundle(), NEW_BUNDLE);
    expect(staleLines((await install("typed")).stderr)).toEqual([]);
    rmSync(join(home, ".config"), { recursive: true, force: true });
    seed(defaultBundle(), `${OLD_BUNDLE}const p = join(h, '.config', 'typed', 'mcp.json');${LF}`);
    expect(staleLines((await install("typed")).stderr)).toEqual([]);
  });

  it("says nothing when there is no bundle to probe", async () => {
    const { result, stderr } = await install("typed");
    expect(result.exitCode).toBe(0);
    expect(staleLines(stderr)).toEqual([]);
  });

  it("treats a whitespace-only TYPED_CLI_BUNDLE as unset, probing the default install", async () => {
    // The Cline row's rule for its three variables, applied here too: a path
    // made of spaces is not one the user can have meant. Before, "   " was an
    // override -- probed as a relative file that does not exist (so no
    // warning at all), and the warning's wording would have named the
    // variable had it fired.
    seed(defaultBundle(), OLD_BUNDLE);
    const { stderr } = await install("typed", { clientEnv: { typedCliBundle: "   " } });
    expect(staleLines(stderr)).toEqual([staleLine(defaultBundle())]);
  });

  it("probes TYPED_CLI_BUNDLE when it is set, not the default install", async () => {
    const override = join(home, "dev", "cli.mjs");
    // The default install is old; the bundle the launcher actually runs is not.
    seed(defaultBundle(), OLD_BUNDLE);
    seed(override, NEW_BUNDLE);
    expect(staleLines((await install("typed", { clientEnv: { typedCliBundle: override } })).stderr)).toEqual([]);
    // And the other way round, where `typed update` would not help, so the
    // warning says what would.
    seed(defaultBundle(), NEW_BUNDLE);
    seed(override, OLD_BUNDLE);
    rmSync(typedFile(), { force: true });
    expect(staleLines((await install("typed", { clientEnv: { typedCliBundle: override } })).stderr)).toEqual([
      `yaw-mcp install: warning -- the typed CLI bundle at ${override} (TYPED_CLI_BUNDLE) predates ~/.config/typed/mcp.json, so that typed will not load this entry until the bundle is rebuilt or replaced -- \`typed update\` updates only the default ~/.config/typed/typed-cli/cli.mjs.`,
    ]);
  });

  it("warns on the --dry-run preview and on an already-configured re-run too", async () => {
    seed(defaultBundle(), OLD_BUNDLE);
    expect(staleLines((await install("typed", { dryRun: true })).stderr)).toEqual([staleLine(defaultBundle())]);
    await install("typed");
    const again = await install("typed");
    expect(again.result.written).toEqual([]);
    expect(staleLines(again.stderr)).toEqual([staleLine(defaultBundle())]);
  });

  it("is typed's alone: no other row probes anything, old typed bundle or not", async () => {
    seed(defaultBundle(), OLD_BUNDLE);
    expect(staleLines((await install("claude-code")).stderr)).toEqual([]);
    expect(INSTALL_TARGETS.filter((t) => t.programProbe !== undefined).map((t) => t.clientId)).toEqual(["typed"]);
  });
});

describe("the Done lines speak to typed, and to no other row", () => {
  /** The one `Done:` line of a transcript. */
  function doneLine(stdout: string): string {
    const lines = stdout.split(LF).filter((l) => l.startsWith("Done:"));
    expect(lines, `exactly one Done line in:${LF}${stdout}`).toHaveLength(1);
    return lines[0];
  }

  it("pins typed's install and uninstall Done lines whole", async () => {
    expect(doneLine((await install("typed")).stdout)).toBe(
      "Done: typed is configured. typed picks the entry up in its next session.",
    );
    const { result, stdout } = await uninstall("typed");
    expect(result.exitCode).toBe(0);
    expect(doneLine(stdout)).toBe(
      "Done: typed no longer launches yaw-mcp from ~/.config/typed/mcp.json. typed drops the server in its next " +
        "session. typed's CLI preloads Yaw MCP on its own when no config it reads references it and it finds a " +
        "yaw-mcp on PATH or a ~/.yaw-mcp directory -- set TYPED_CLI_NO_YAW_MCP=1 to keep it out. Your servers in " +
        "~/.yaw-mcp/bundles.json are untouched -- `yaw-mcp install typed` wires it back.",
    );
  });

  it("leaves every other row's install and uninstall Done lines byte-identical, at every scope", async () => {
    // The strings below are what install and uninstall printed before typed's
    // wording existed, spelled out here rather than read off reloadDoneClause
    // or the uninstall builder -- those are what this test is guarding.
    const oldReloadClause: Record<string, (label: string) => string> = {
      restart: () => "Restart it to pick up the new MCP server.",
      live: (label) => `${label} starts the server when the file is saved -- no restart needed.`,
      "reload-window": () => "Reload the IDE window to pick up the new MCP server.",
    };
    let checked = 0;
    for (const t of INSTALL_TARGETS) {
      if (t.clientId === "typed" || !t.availableOn.includes("linux")) continue;
      const clause = oldReloadClause[t.reload ?? "restart"];
      expect(clause, `${t.clientId} uses a reload kind that did not exist before typed`).toBeDefined();
      for (const spec of t.scopes) {
        const projectDir = spec.requiresProjectDir ? cwd : undefined;
        const cap = captureIo();
        const installed = await runInstall({
          clientId: t.clientId,
          scope: spec.scope,
          os: "linux",
          home,
          cwd,
          projectDir,
          io: cap.io,
          oamProbe: OAM_ABSENT,
          bundlesSummary: BUNDLES_EMPTY,
        });
        const what = `${t.clientId} (${spec.scope})`;
        expect(installed.exitCode, `${what}: ${cap.stderr()}`).toBe(0);
        expect(doneLine(cap.stdout()), what).toBe(
          t.clientId === "claude-code" && spec.scope === "project"
            ? "Done: Claude Code is configured. Restart it in this project and approve the .mcp.json server when " +
                "prompted -- Claude Code keeps project-scope (.mcp.json) servers disabled until you approve them."
            : `Done: ${t.label} is configured. ${clause(t.label)}`,
        );
        const capU = captureIo();
        const removed = await runUninstall({
          clientId: t.clientId,
          scope: spec.scope,
          os: "linux",
          home,
          cwd,
          projectDir,
          force: true,
          io: capU.io,
        });
        expect(removed.exitCode, `${what}: ${capU.stderr()}`).toBe(0);
        // The reinstall hint names the scope it just emptied (and the project
        // it resolved): a bare `install <client>` writes the user scope.
        const reinstallFlags =
          spec.scope === "user"
            ? ""
            : ` --scope ${spec.scope}${projectDir === undefined ? "" : ` --project-dir ${quoteArgForDisplay(projectDir) ?? projectDir}`}`;
        expect(doneLine(capU.stdout()), what).toBe(
          `Done: ${t.label} no longer launches yaw-mcp. Restart it to drop the server. Your servers in ` +
            `~/.yaw-mcp/bundles.json are untouched -- \`yaw-mcp install ${t.clientId}${reinstallFlags}\` wires it back.`,
        );
        checked++;
      }
    }
    // Not vacuous: every Linux row but typed, at each of its scopes.
    expect(checked).toBeGreaterThan(10);
  });
});

describe("install --all", () => {
  it("names the shared settings.json once in a --dry-run's wouldWrite, as the live run writes it once", async () => {
    const cap = captureIo();
    const both = INSTALL_TARGETS.filter((t) => t.clientId === "claude-code" || t.clientId === "typed");
    const opts = {
      all: true,
      os: "linux" as const,
      home,
      cwd,
      io: cap.io,
      oamProbe: OAM_ABSENT,
      bundlesSummary: BUNDLES_EMPTY,
      targets: both,
    };
    // Each sub-install's preview plans the grant on its own ...
    const preview = await runInstall({ ...opts, dryRun: true });
    expect(preview.exitCode).toBe(0);
    // ... and the run lists the file once, in first-seen order.
    expect(preview.wouldWrite).toEqual([claudeJson(), userSettings(), typedFile()]);
    const live = await runInstall(opts);
    expect(live.exitCode).toBe(0);
    expect(live.written).toEqual([claudeJson(), userSettings(), typedFile()]);
  });
});

describe("--list and doctor", () => {
  function listRow(out: string): string[] {
    const rows = out
      .split(LF)
      .map((l) => l.trim().split(/ {2,}/))
      .filter((cells) => cells[0] === "typed" && cells[1] === "user");
    expect(rows, `exactly one typed (user) row in:\n${out}`).toHaveLength(1);
    return rows[0];
  }

  async function list(): Promise<string> {
    const cap = captureIo();
    await runInstall({ listOnly: true, os: "linux", home, cwd, io: cap.io });
    return cap.stdout();
  }

  it("shows one typed row whose status walks not installed -> installed", async () => {
    const before = listRow(await list());
    expect(before[3]).toBe("not installed");
    expect(before[2].split(BACKSLASH).join("/")).toBe("~/.config/typed/mcp.json");
    await install("typed");
    expect(listRow(await list())[3]).toBe("installed");
  });

  it("reports the entry in doctor", async () => {
    await install("typed");
    const out: string[] = [];
    await runDoctor({
      home,
      cwd,
      os: "linux",
      env: {},
      out: (s) => out.push(s),
      err: () => {},
      skipRegistryCheck: true,
      oamProbe: OAM_ABSENT,
    });
    expect(out.join("")).toContain('typed (user): OK -- has "mcp" entry');
  });
});
