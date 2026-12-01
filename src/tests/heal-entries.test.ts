import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { atomicWriteFile } from "../atomic-write.js";
import {
  type HealedEntry,
  type HealResult,
  healStaleBrokerEntries,
  maybeHealStaleBrokerEntries,
} from "../heal-entries.js";
import { claudeCodeProjectKey } from "../install-targets.js";
import { MIN_OAM_VERSION, type OamProbe } from "../oam-spawn.js";
import { describeWriteFailure } from "../write-failure.js";

/** An oam that is installed and healthy, at a path we never have to create:
 *  buildLaunchEntry only requires the string be absolute. The version is
 *  derived from MIN_OAM_VERSION, as the other usable fixtures are, so it stays
 *  a state probeOam can produce; heal reads only binPath, so it is inert here. */
const OAM_BIN = process.platform === "win32" ? "C:\\tools\\oam.exe" : "/usr/local/bin/oam";
const probe = (): OamProbe => ({
  bin: "oam",
  binPath: OAM_BIN,
  version: MIN_OAM_VERSION,
  belowMin: false,
  failure: null,
  failureDetail: null,
});

let home: string;
/** A real file, so the "already works" gate can see it exist. */
let liveEntry: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-heal-"));
  const pkgDir = join(home, "live", "node_modules", "@yawlabs", "mcp", "dist");
  mkdirSync(pkgDir, { recursive: true });
  liveEntry = join(pkgDir, "index.js");
  writeFileSync(liveEntry, "// broker\n");
});

afterEach(() => {
  // Left in the OS temp dir on purpose: these are tiny, and deleting a tree
  // on Windows races AV/indexer handles often enough to flake a suite.
});

/** The dead path an app upgrade leaves behind -- version dir that is gone. */
const DEAD =
  process.platform === "win32"
    ? "C:\\Users\\x\\scoop\\apps\\yaw\\2.1.2\\resources\\app.asar.unpacked\\node_modules\\@yawlabs\\mcp\\dist\\index.js"
    : "/opt/yaw/2.1.2/resources/node_modules/@yawlabs/mcp/dist/index.js";

function writeCodexConfig(body: string): string {
  const dir = join(home, ".codex");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "config.toml");
  writeFileSync(p, body);
  return p;
}

function tomlEntry(entryPath: string, extra = ""): string {
  return (
    "[projects.'/some/repo']\ntrust_level = \"trusted\"\n\n" +
    "[mcp_servers.mcp]\n" +
    `command = ${JSON.stringify(OAM_BIN)}\n` +
    `args = ["run", "--no-check", ${JSON.stringify(entryPath)}]\n` +
    "startup_timeout_sec = 60.0\n" +
    extra
  );
}

/** Heal against the fake home, with oam forced present and the resolver
 *  answering with a path that really exists. */
async function heal(over: Record<string, unknown> = {}): Promise<HealedEntry[]> {
  return (await healResult(over)).healed;
}

/** The whole sweep result, for the cases that assert on what it DECLINED to
 *  read as well as on what it repaired.
 *
 *  `env: {}` by default: left unset, the sweep falls back to process.env and
 *  follows an ambient CLAUDE_CONFIG_DIR / CODEX_HOME / CLINE_* /
 *  CONTINUE_GLOBAL_DIR to the developer's REAL client configs whatever `home`
 *  says -- and re-points a stale entry it finds there at this file's temp-dir
 *  stub. A case that wants a redirect passes its own `env`. */
function healResult(over: Record<string, unknown> = {}) {
  return healStaleBrokerEntries({
    home,
    cwd: home,
    env: {},
    oamProbe: probe,
    resolveOamEntry: () => liveEntry,
    ...over,
  });
}

describe("healStaleBrokerEntries", () => {
  it("re-points an entry whose launch file no longer exists", async () => {
    const p = writeCodexConfig(tomlEntry(DEAD));
    const healed = await heal();

    const codex = healed.filter((h) => h.clientId === "codex-cli");
    expect(codex.length).toBeGreaterThan(0);
    expect(codex[0].from).toBe(DEAD);
    expect(codex[0].to).toBe(liveEntry);

    const after = readFileSync(p, "utf8");
    expect(after).toContain(liveEntry.split("\\").join("\\\\"));
    expect(after).not.toContain("2.1.2");
    // A heal re-points the entry and changes nothing else: the file comes
    // back as the same fixture naming the live path. In particular it does
    // not gain the root-level mcp_optional_startup_grace_ms = 0 that install
    // sets for Codex -- heal edits config.toml as it always has, and install
    // is the one command that writes that key.
    expect(after).not.toContain("mcp_optional_startup_grace_ms");
    // The byte equality also proves the client's own fields survive (Codex
    // needs startup_timeout_sec to start the server at all, so losing it in a
    // repair would trade one broken entry for another) and that the sibling
    // [projects.'/some/repo'] table above the entry is left untouched.
    expect(after).toBe(tomlEntry(liveEntry));
  });

  it("does NOT touch an entry that still works", async () => {
    const p = writeCodexConfig(tomlEntry(liveEntry));
    const before = readFileSync(p, "utf8");
    const healed = await heal();
    expect(healed.filter((h) => h.clientId === "codex-cli")).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("does NOT touch an oam entry pointing at somebody else's server", async () => {
    const foreign =
      process.platform === "win32" ? "C:\\gone\\other-server\\dist\\index.js" : "/gone/other-server/dist/index.js";
    const p = writeCodexConfig(tomlEntry(foreign));
    const before = readFileSync(p, "utf8");
    const healed = await heal();
    expect(healed.filter((h) => h.clientId === "codex-cli")).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("does NOT touch a hand-written npx entry", async () => {
    const p = writeCodexConfig('[mcp_servers.mcp]\ncommand = "npx"\nargs = ["-y", "@yawlabs/mcp@0.79.0"]\n');
    const before = readFileSync(p, "utf8");
    const healed = await heal();
    expect(healed.filter((h) => h.clientId === "codex-cli")).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("writes nothing when read-only diagnostics is set", async () => {
    const p = writeCodexConfig(tomlEntry(DEAD));
    const before = readFileSync(p, "utf8");
    const r = await healResult({ env: { YAW_MCP_READONLY_DIAGNOSTICS: "1" } });
    expect(r.healed).toEqual([]);
    // Marked, so `yaw-mcp heal` can say "not checked" instead of "clean".
    expect(r.skipped).toBe("read-only");
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("writes nothing on a dry run, but still reports the repair", async () => {
    const p = writeCodexConfig(tomlEntry(DEAD));
    const before = readFileSync(p, "utf8");
    const healed = await heal({ dryRun: true });
    expect(healed.filter((h) => h.clientId === "codex-cli").length).toBeGreaterThan(0);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("reports one repair, not two, when user and project scopes alias one file", async () => {
    // cwd === home is what Yaw Terminal's main process actually does
    // (process.chdir(os.homedir())), which makes Codex's project scope resolve
    // to the very same ~/.codex/config.toml the user scope resolves to. The
    // same physical entry must not be counted -- or rewritten -- twice.
    writeCodexConfig(tomlEntry(DEAD));
    const healed = await heal({ cwd: home });
    expect(healed.filter((h) => h.clientId === "codex-cli")).toHaveLength(1);
  });

  it("falls back to the self-refetching npx entry when no durable path resolves", async () => {
    const p = writeCodexConfig(tomlEntry(DEAD));
    const healed = await heal({ resolveOamEntry: () => null });
    const codex = healed.filter((h) => h.clientId === "codex-cli");
    expect(codex).toHaveLength(1);
    expect(codex[0].to).toBe("npx");
    expect(readFileSync(p, "utf8")).toContain("npx");
  });

  it("does not reject when a config file is unreadable", async () => {
    // A directory where a config file should be: the read fails, and the sweep
    // has to keep going rather than take the whole pass down.
    mkdirSync(join(home, ".codex", "config.toml"), { recursive: true });
    await expect(heal()).resolves.toBeInstanceOf(Array);
  });
});

describe("healStaleBrokerEntries -- gate 2 and unreadable configs", () => {
  it("treats a DIRECTORY at the entry path as broken, not as healthy", async () => {
    // oam run <a directory> cannot start the broker any more than a missing
    // path can, but existsSync is true for both -- so this entry used to be
    // declared healthy and left unstartable forever.
    // The directory is created at the entry path ITSELF (it used to be made
    // only at its "adirectory" ancestor, which left the entry path missing
    // and this case a second copy of the missing-file one).
    const dirEntry = join(home, "adirectory", "node_modules", "@yawlabs", "mcp", "dist");
    mkdirSync(dirEntry, { recursive: true });
    expect(existsSync(dirEntry)).toBe(true);
    const p = writeCodexConfig(tomlEntry(dirEntry));
    const healed = await heal();
    expect(healed.filter((h) => h.clientId === "codex-cli")).toHaveLength(1);
    expect(readFileSync(p, "utf8")).not.toContain("adirectory");
  });

  it("does NOT judge a RELATIVE entry path, which resolves against the client's cwd, not ours", async () => {
    // Gate 1 passes on shape (`/node_modules/@yawlabs/mcp/`), and gate 2's
    // stat then resolved the path against THIS process's working directory,
    // where it does not exist -- so a hand-written entry that starts fine from
    // its client's directory was rewritten.
    const p = writeCodexConfig(tomlEntry("./node_modules/@yawlabs/mcp/dist/index.js"));
    const before = readFileSync(p, "utf8");
    const r = await healResult();
    expect(r.healed.filter((h) => h.clientId === "codex-cli")).toEqual([]);
    expect(r.failed).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("reports a config it could not read into instead of calling it clean", async () => {
    // A root-level TOML inline table parses fine and holds our entry, but the
    // splicer refuses it -- so the sweep can make no claim about the entry
    // inside. Saying "no stale entries found" for this is the misleading half.
    writeCodexConfig(["mcp_servers = { mcp = { command = 'oam' } }", ""].join("\n"));
    const r = await healResult();
    const codex = r.unhealable.filter((u) => u.clientId === "codex-cli");
    expect(codex.length).toBeGreaterThan(0);
    expect(r.healed.filter((h) => h.clientId === "codex-cli")).toEqual([]);
  });

  it("does not report an ABSENT config as unreadable", async () => {
    // No file at all is the ordinary case for a client the user never
    // installed to, and must not be dressed up as a problem.
    const r = await healResult();
    expect(r.unhealable.filter((u) => u.reason === "absent")).toEqual([]);
  });
});

describe("healStaleBrokerEntries -- a config written for another OS", () => {
  /** A Windows-spelled entry, exactly what a Yaw install on Windows writes. */
  const WIN_OAM = "C:\\tools\\oam.exe";
  const WIN_ENTRY = "C:\\Users\\x\\scoop\\apps\\yaw\\2.1.2\\node_modules\\@yawlabs\\mcp\\dist\\index.js";

  function winEntryToml(): string {
    // TOML literal strings (single quotes) take a Windows path verbatim, which
    // is what install itself writes.
    return ["[mcp_servers.mcp]", `command = '${WIN_OAM}'`, `args = ['run', '--no-check', '${WIN_ENTRY}']`, ""].join(
      "\n",
    );
  }

  it("leaves it alone when inspected from POSIX -- the WSL case", async () => {
    // Every recogniser says yes: oam.exe IS an oam command and the path IS
    // inside an @yawlabs/mcp tree. But statSync on C:... from Linux throws, so
    // gate 2 would read BROKEN and the sweep would rewrite a WORKING Windows
    // entry with Linux paths, breaking the client that owns it. Doctor already
    // refuses to judge this shape; the healer writes, so it matters more.
    const p = writeCodexConfig(winEntryToml());
    const before = readFileSync(p, "utf8");
    const healed = await heal({ platform: "linux" });
    expect(healed.filter((x) => x.clientId === "codex-cli")).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("leaves a cmd-WRAPPED Windows oam entry alone when inspected from POSIX", async () => {
    // The raw `command` is just `cmd`, which no foreign-path test flags; the
    // drive-letter paths live inside the wrapper. Testing only `command`
    // let this shape through to gate 2, which then read the working entry as
    // broken and rewrote it with Linux paths.
    const p = writeCodexConfig(
      [
        "[mcp_servers.mcp]",
        `command = 'cmd'`,
        `args = ['/d', '/s', '/c', '${WIN_OAM}', 'run', '--no-check', '${WIN_ENTRY}']`,
        "",
      ].join("\n"),
    );
    const before = readFileSync(p, "utf8");
    const healed = await heal({ platform: "linux", os: "linux" });
    expect(healed.filter((x) => x.clientId === "codex-cli")).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("leaves a POSIX-spelled entry alone when inspected from win32", async () => {
    // The other direction: win32 isAbsolute accepts "/opt/...", so statSync
    // would answer about the current drive rather than about the file meant.
    const p = writeCodexConfig(
      [
        "[mcp_servers.mcp]",
        "command = '/usr/local/bin/oam'",
        "args = ['run', '--no-check', '/opt/yaw/node_modules/@yawlabs/mcp/dist/index.js']",
        "",
      ].join("\n"),
    );
    const before = readFileSync(p, "utf8");
    const healed = await heal({ platform: "win32" });
    expect(healed.filter((x) => x.clientId === "codex-cli")).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });
});

describe("healStaleBrokerEntries -- machines with no oam binary", () => {
  it("repairs to the npx entry when oam publishes nothing for this chip", async () => {
    // oamPublishesBinaryFor: win32/darwin get x64 + arm64, linux gets x64
    // ONLY -- so a linux-arm64 box (a Pi, an arm server, an arm container)
    // has no oam at all. probeOam answers with a null binPath there, and the
    // repair has to land on the self-refetching npx entry rather than write
    // an oam entry naming a binary that does not exist.
    const p2 = writeCodexConfig(tomlEntry(DEAD));
    const noOam = (): OamProbe => ({
      bin: null,
      binPath: null,
      version: null,
      belowMin: false,
      failure: null,
      failureDetail: null,
    });
    const healed = await heal({ oamProbe: noOam });
    const codex = healed.filter((h) => h.clientId === "codex-cli");
    expect(codex).toHaveLength(1);
    expect(codex[0].to).toBe("npx");
    const after = readFileSync(p2, "utf8");
    expect(after).toContain("npx");
    expect(after).not.toContain("oam");
  });
});

describe("healStaleBrokerEntries -- wrapper shapes", () => {
  /** A broken entry reached through a shell wrapper rather than directly. */
  function wrapped(command: string, args: string[]): string {
    return ["[mcp_servers.mcp]", `command = ${JSON.stringify(command)}`, `args = ${JSON.stringify(args)}`, ""].join(
      "\n",
    );
  }

  it("repairs an entry wrapped in pwsh -Command", async () => {
    const p2 = writeCodexConfig(wrapped("pwsh", ["-NoProfile", "-Command", "oam", "run", "--no-check", DEAD]));
    const healed = await heal();
    const codex = healed.filter((h) => h.clientId === "codex-cli");
    expect(codex).toHaveLength(1);
    expect(codex[0].from).toBe(DEAD);
    // The repair writes the shape install writes, so the hand-rolled wrapper
    // does not survive it. That is the deal gate 2 makes: the entry was not
    // starting, and a working entry beats a broken one in the users chosen
    // spelling.
    expect(readFileSync(p2, "utf8")).not.toContain("2.1.2");
  });

  it("repairs an entry wrapped in fish -c", async () => {
    const p2 = writeCodexConfig(wrapped("fish", ["-c", `oam run --no-check ${DEAD}`]));
    const healed = await heal();
    expect(healed.filter((h) => h.clientId === "codex-cli")).toHaveLength(1);
    expect(readFileSync(p2, "utf8")).not.toContain("2.1.2");
  });

  it("leaves a WORKING pwsh-wrapped entry alone", async () => {
    const p2 = writeCodexConfig(wrapped("pwsh", ["-Command", "oam", "run", "--no-check", liveEntry]));
    const before = readFileSync(p2, "utf8");
    const healed = await heal();
    expect(healed.filter((h) => h.clientId === "codex-cli")).toEqual([]);
    expect(readFileSync(p2, "utf8")).toBe(before);
  });
});

describe("maybeHealStaleBrokerEntries -- YAW_MCP_AUTO_HEAL", () => {
  /** The startup wrapper against the same fake home. */
  function maybeHeal(env: NodeJS.ProcessEnv): Promise<HealResult> {
    return maybeHealStaleBrokerEntries({ home, cwd: home, env, oamProbe: probe, resolveOamEntry: () => liveEntry });
  }

  // The gate used to be a bare `=== "0"` under a comment claiming it matched
  // its siblings' parse -- so "false" did nothing, and neither did the "0 "
  // that cmd.exe's `set YAW_MCP_AUTO_HEAL=0 && ...` delivers. All three are
  // opt-outs now, through the one shared parser.
  it.each(["0", "false", "FALSE", "0 "])("writes nothing and reports nothing under %j", async (value) => {
    const p = writeCodexConfig(tomlEntry(DEAD));
    const before = readFileSync(p, "utf8");
    const r = await maybeHeal({ YAW_MCP_AUTO_HEAL: value });
    expect(r).toEqual({ healed: [], unhealable: [], failed: [] });
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it.each(["no", "off", "1", "00"])("still heals under the near-miss %j", async (value) => {
    // Only the two documented spellings turn it off. A near-miss that
    // silently disabled the heal would leave a dead entry in place for a user
    // who meant to keep the feature.
    const p = writeCodexConfig(tomlEntry(DEAD));
    const r = await maybeHeal({ YAW_MCP_AUTO_HEAL: value });
    expect(r.healed.filter((h) => h.clientId === "codex-cli")).toHaveLength(1);
    expect(readFileSync(p, "utf8")).not.toContain("2.1.2");
  });

  it("still honours the read-only gate, which the verb-level opt-out does not replace", async () => {
    const p = writeCodexConfig(tomlEntry(DEAD));
    const before = readFileSync(p, "utf8");
    const r = await maybeHeal({ YAW_MCP_READONLY_DIAGNOSTICS: "1" });
    expect(r.healed).toEqual([]);
    expect(readFileSync(p, "utf8")).toBe(before);
  });
});

describe("healStaleBrokerEntries -- client config redirects come from the environment", () => {
  // The sweep used to build its sites from `opts.claudeConfigDir` /
  // `opts.appData` alone, and neither caller passed them, so a redirected
  // client was inspected at its DEFAULT path: "No stale yaw-mcp entries found"
  // while doctor -- which reads every redirect through readClientEnv -- kept
  // flagging the dead entry in the file the client actually reads.

  it("heals the config.toml CODEX_HOME points at, not ~/.codex/config.toml", async () => {
    const codexHome = join(home, "elsewhere", "codex");
    mkdirSync(codexHome, { recursive: true });
    const redirected = join(codexHome, "config.toml");
    writeFileSync(redirected, tomlEntry(DEAD));

    const healed = await heal({ env: { CODEX_HOME: codexHome } });
    const codex = healed.filter((h) => h.clientId === "codex-cli");
    expect(codex).toHaveLength(1);
    expect(codex[0].path).toBe(redirected);
    expect(readFileSync(redirected, "utf8")).not.toContain("2.1.2");
    // And the default location was neither created nor consulted.
    expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);
  });

  it("heals the .claude.json under CLAUDE_CONFIG_DIR -- what every Yaw Terminal pane sets", async () => {
    const configDir = join(home, "overlay");
    mkdirSync(configDir, { recursive: true });
    const redirected = join(configDir, ".claude.json");
    writeFileSync(
      redirected,
      JSON.stringify({ mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } }, null, 2),
    );

    const healed = await heal({ env: { CLAUDE_CONFIG_DIR: configDir } });
    const claude = healed.filter((h) => h.clientId === "claude-code");
    expect(claude).toHaveLength(1);
    expect(claude[0].path).toBe(redirected);
    expect(claude[0].from).toBe(DEAD);
    expect(readFileSync(redirected, "utf8")).not.toContain("2.1.2");
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });

  it("lets an explicit claudeConfigDir option win over the environment", async () => {
    // Install, doctor and the tests all pin the redirect as an option; the
    // env is the fallback for the two callers that pass nothing.
    const fromOpt = join(home, "from-opt");
    const fromEnv = join(home, "from-env");
    mkdirSync(fromOpt, { recursive: true });
    mkdirSync(fromEnv, { recursive: true });
    const entry = { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } };
    writeFileSync(join(fromOpt, ".claude.json"), JSON.stringify(entry));
    writeFileSync(join(fromEnv, ".claude.json"), JSON.stringify(entry));

    const healed = await heal({ claudeConfigDir: fromOpt, env: { CLAUDE_CONFIG_DIR: fromEnv } });
    const claude = healed.filter((h) => h.clientId === "claude-code");
    expect(claude.map((h) => h.path)).toEqual([join(fromOpt, ".claude.json")]);
    expect(readFileSync(join(fromEnv, ".claude.json"), "utf8")).toContain("2.1.2");
  });

  it("treats an empty CLAUDE_CONFIG_DIR as unset, the rule the one reader already applies", async () => {
    const p = join(home, ".claude.json");
    writeFileSync(p, JSON.stringify({ mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } }));
    const healed = await heal({ env: { CLAUDE_CONFIG_DIR: "" } });
    expect(healed.filter((h) => h.clientId === "claude-code").map((h) => h.path)).toEqual([p]);
  });
});

describe("healStaleBrokerEntries -- a client whose one scope is SEVERAL files", () => {
  // Cline fans one (client, scope) out to a shared file plus one copy per
  // editor its extension has run in, and install writes ALL of them. The
  // sweep used to take `[0]` -- the shared file -- and never looked at the
  // editor copies, so a dead entry in one of them was never repaired.
  //
  // `os` is passed explicitly so the editor root is a known path under the
  // fake home on every runner (target-cline.ts resolves it per OS).
  const CLINE_ENTRY = { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } };

  function seedClineFiles(): { shared: string; vscode: string } {
    const shared = join(home, ".cline", "data", "settings", "cline_mcp_settings.json");
    const storage = join(home, ".config", "Code", "User", "globalStorage", "saoudrizwan.claude-dev");
    const vscode = join(storage, "settings", "cline_mcp_settings.json");
    mkdirSync(dirname(shared), { recursive: true });
    mkdirSync(dirname(vscode), { recursive: true });
    writeFileSync(shared, JSON.stringify(CLINE_ENTRY, null, 2));
    writeFileSync(vscode, JSON.stringify(CLINE_ENTRY, null, 2));
    return { shared, vscode };
  }

  it("heals the shared file AND each editor copy this machine has", async () => {
    const { shared, vscode } = seedClineFiles();
    const healed = await heal({ os: "linux" });
    const cline = healed.filter((h) => h.clientId === "cline");
    expect(cline.map((h) => h.path).sort()).toEqual([shared, vscode].sort());
    expect(readFileSync(shared, "utf8")).not.toContain("2.1.2");
    expect(readFileSync(vscode, "utf8")).not.toContain("2.1.2");
  });

  it("reads an editor copy only where the editor's storage directory exists", async () => {
    // selectSites is install's own filter, and the sweep applies the same
    // one: a copy whose editor has never run Cline is not a slot here. The
    // shared file is unconditional.
    const shared = join(home, ".cline", "data", "settings", "cline_mcp_settings.json");
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(shared, JSON.stringify(CLINE_ENTRY, null, 2));
    const healed = await heal({ os: "linux" });
    expect(healed.filter((h) => h.clientId === "cline").map((h) => h.path)).toEqual([shared]);
  });

  it("carries the env of a NESTED-transport entry into the rewrite", async () => {
    // Cline has written `{ transport: { command, args, env } }`. The launch is
    // read through the row's normalise hook, so the entry is recognised as
    // ours and broken -- and the env has to be read through the same hook, or
    // the rewrite drops `transport.env` while re-pointing the launch.
    const shared = join(home, ".cline", "data", "settings", "cline_mcp_settings.json");
    mkdirSync(dirname(shared), { recursive: true });
    writeFileSync(
      shared,
      JSON.stringify(
        {
          mcpServers: {
            mcp: {
              transport: { command: OAM_BIN, args: ["run", "--no-check", DEAD], env: { YAW_MCP_PROFILE: "work" } },
            },
          },
        },
        null,
        2,
      ),
    );
    const healed = await heal({ os: "linux" });
    expect(healed.filter((h) => h.clientId === "cline").map((h) => h.path)).toEqual([shared]);
    const after = JSON.parse(readFileSync(shared, "utf8")) as { mcpServers: { mcp: Record<string, unknown> } };
    expect(after.mcpServers.mcp.env).toEqual({ YAW_MCP_PROFILE: "work" });
    expect(JSON.stringify(after.mcpServers.mcp)).not.toContain("2.1.2");
  });

  it("reports a malformed editor copy separately, and still heals the shared file", async () => {
    const { shared, vscode } = seedClineFiles();
    // A copy the sweep cannot read INTO is named as such rather than folded
    // into "nothing stale here": the user may be sitting on a dead entry in
    // it. One bad copy must not stop the shared file being repaired.
    writeFileSync(vscode, '{ "mcpServers": { "mcp": \n');
    const r = await healResult({ os: "linux" });
    expect(r.healed.filter((h) => h.clientId === "cline").map((h) => h.path)).toEqual([shared]);
    const bad = r.unhealable.filter((u) => u.clientId === "cline");
    expect(bad.map((u) => u.path)).toEqual([vscode]);
    expect(bad[0].reason).toBe("malformed");
  });
});

describe("healStaleBrokerEntries -- the file's final line break", () => {
  // heal used to write the splice's output exactly as it came back, and a
  // splice leaves the bytes outside its own span alone -- so a client config
  // that did not end in a line break still did not after a heal, while
  // install, try and import all terminate what they write. The line break a
  // heal adds is the file's own (a bare LF on a CRLF file is mixed line
  // endings), and a file that already ends in one keeps exactly one.
  //
  // `env: {}` keeps every case on the fake home: an ambient CLAUDE_CONFIG_DIR
  // or CODEX_HOME would send the sweep to another file.
  const EOLS = [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ] as const;

  /** ~/.claude.json holding a broker entry for `entryPath`, in `eol`. */
  function claudeJson(entryPath: string, eol: string, terminated: boolean): string {
    const body = JSON.stringify(
      { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", entryPath] } } },
      null,
      2,
    );
    return body.split("\n").join(eol) + (terminated ? eol : "");
  }

  /** A Codex config.toml whose entry is NOT the last table. When it is last,
   *  the splice rewrites the file's tail itself and ends it in a line break;
   *  a sibling table after it is what leaves the tail to the file. */
  function codexToml(entryPath: string, eol: string, terminated: boolean): string {
    const lines = [
      "[mcp_servers.mcp]",
      `command = ${JSON.stringify(OAM_BIN)}`,
      `args = ["run", "--no-check", ${JSON.stringify(entryPath)}]`,
      "startup_timeout_sec = 60.0",
      "",
      "[projects.'/some/repo']",
      'trust_level = "trusted"',
    ];
    return lines.join(eol) + (terminated ? eol : "");
  }

  describe.each([
    { file: "~/.claude.json", clientId: "claude-code", at: () => join(home, ".claude.json"), build: claudeJson },
    {
      file: "a config.toml whose entry is not the last table",
      clientId: "codex-cli",
      at: () => join(home, ".codex", "config.toml"),
      build: codexToml,
    },
  ])("$file", ({ clientId, at, build }) => {
    it.each(EOLS)("%s with no final line break gets exactly one, in its own line ending", async (_, eol) => {
      const p = at();
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, build(DEAD, eol, false));
      const healed = await heal({ env: {} });
      expect(healed.filter((h) => h.clientId === clientId).map((h) => h.path)).toEqual([p]);
      expect(readFileSync(p, "utf8")).toBe(build(liveEntry, eol, true));
    });

    it.each(EOLS)("%s already ending in a line break keeps exactly one", async (_, eol) => {
      const p = at();
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, build(DEAD, eol, true));
      const healed = await heal({ env: {} });
      expect(healed.filter((h) => h.clientId === clientId).map((h) => h.path)).toEqual([p]);
      expect(readFileSync(p, "utf8")).toBe(build(liveEntry, eol, true));
    });
  });
});

/** The errno node raises when atomicWriteFile's publish rename is refused --
 *  what a read-only config.toml produces on Windows: the code, the call, the
 *  temp sibling it renamed from and the file it renamed onto, and a message
 *  naming both. Thrown through the `writeConfig` seam, because a read-only
 *  file fails that rename only on Windows; the real read-only run is in
 *  heal-cmd.test.ts. */
function renameRefused(file: string): NodeJS.ErrnoException {
  const tmp = `${file}.tmp-4242-1790344914194-1`;
  // `dest` is on node's rename errors but not on the ErrnoException type.
  const e = new Error(`EPERM: operation not permitted, rename '${tmp}' -> '${file}'`) as NodeJS.ErrnoException & {
    dest?: string;
  };
  e.code = "EPERM";
  e.syscall = "rename";
  e.path = tmp;
  e.dest = file;
  return e;
}

describe("healStaleBrokerEntries -- a rewrite that does not land", () => {
  // The sweep used to catch a failed write, log it, and carry on as if the
  // file had held nothing stale: `yaw-mcp heal` over a read-only config.toml
  // said "No stale yaw-mcp entries found." and exited 0, and --json reported
  // healed [] and unhealable [], straight after the dry run had said "Would
  // re-point 1 stale entry". Every case runs with `env: {}`, so an ambient
  // CLAUDE_CONFIG_DIR or CODEX_HOME cannot send a write to a real file.

  it("reports a write the disk refused under `failed`, in describeWriteFailure's words, never as healed", async () => {
    const p = writeCodexConfig(tomlEntry(DEAD));
    const before = readFileSync(p, "utf8");
    const err = renameRefused(p);
    const r = await healResult({
      env: {},
      writeConfig: async () => {
        throw err;
      },
    });
    expect(r.healed.filter((h) => h.clientId === "codex-cli")).toEqual([]);
    const failed = r.failed.filter((f) => f.clientId === "codex-cli");
    // One row, not two: the user and project scopes alias this file (cwd is
    // home), and the dedupe covers a failed rewrite as it covers a repair.
    expect(failed).toEqual([
      { clientId: "codex-cli", scope: "user", path: p, from: DEAD, to: liveEntry, error: describeWriteFailure(p, err) },
    ]);
    // The file the user knows, never the temp sibling node's message named.
    expect(failed[0].error.startsWith(`failed to write ${p}: `)).toBe(true);
    expect(failed[0].error).not.toContain(".tmp-");
    expect(readFileSync(p, "utf8")).toBe(before);
  });

  it("still re-points the configs after the one whose write fails", async () => {
    // The failing file is the one the sweep reaches FIRST -- Claude Code's row
    // comes before Codex's -- so a sweep that stopped at a failure would leave
    // the Codex entry dead too.
    const codexPath = writeCodexConfig(tomlEntry(DEAD));
    const claudePath = join(home, ".claude.json");
    writeFileSync(
      claudePath,
      JSON.stringify({ mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } }, null, 2),
    );
    const r = await healResult({
      env: {},
      writeConfig: async (path: string, text: string) => {
        if (path === claudePath) throw renameRefused(claudePath);
        await atomicWriteFile(path, text);
      },
    });
    expect(r.failed.map((f) => f.path)).toEqual([claudePath]);
    expect(r.healed.map((h) => h.path)).toEqual([codexPath]);
    expect(readFileSync(claudePath, "utf8")).toContain("2.1.2");
    expect(readFileSync(codexPath, "utf8")).not.toContain("2.1.2");
  });

  it("reports an edit the file refuses under `failed` -- in the dry run too, which used to promise the repair", async () => {
    // Cline's shared file is strict JSON, so a trailing comma makes it a file
    // Cline cannot load, and the write gate refuses to splice into it. The dry
    // run used to skip that gate and list the entry as one it would re-point,
    // and the live run then logged the refusal and reported nothing at all.
    const shared = join(home, ".cline", "data", "settings", "cline_mcp_settings.json");
    mkdirSync(dirname(shared), { recursive: true });
    const text = `{\n  "mcpServers": {\n    "mcp": ${JSON.stringify({ command: OAM_BIN, args: ["run", "--no-check", DEAD] })},\n  }\n}\n`;
    writeFileSync(shared, text);
    for (const dryRun of [true, false]) {
      const r = await healResult({ env: {}, os: "linux", dryRun });
      expect(r.healed.filter((h) => h.clientId === "cline")).toEqual([]);
      const failed = r.failed.filter((f) => f.clientId === "cline");
      expect(failed.map((f) => [f.path, f.from])).toEqual([[shared, DEAD]]);
      expect(failed[0].error).toMatch(
        /^failed to splice the "mcp" entry into .+ \(.+has comments or trailing commas.+refusing to write into it; remove the comments and trailing commas, or move the file aside, then re-run\)$/,
      );
    }
    expect(readFileSync(shared, "utf8")).toBe(text);
  });
});

describe("maybeHealStaleBrokerEntries -- a rewrite that does not land", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("logs the same clause once and resolves -- the serve path never rejects over it", async () => {
    // Both unset, so the default threshold (info) lets the warn through. A
    // recognised YAW_MCP_LOG_LEVEL wins over LOG_LEVEL, so clearing only the
    // latter would leave an ambient YAW_MCP_LOG_LEVEL=error to drop it.
    vi.stubEnv("LOG_LEVEL", undefined);
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      if (typeof chunk === "string") lines.push(chunk);
      return true;
    });
    const p = writeCodexConfig(tomlEntry(DEAD));
    const err = renameRefused(p);
    const r = await maybeHealStaleBrokerEntries({
      home,
      cwd: home,
      env: {},
      oamProbe: probe,
      resolveOamEntry: () => liveEntry,
      writeConfig: async () => {
        throw err;
      },
    });
    expect(r.failed.map((f) => f.path)).toEqual([p]);
    // The module-default log surface is the server's: one JSON record a line.
    const records = lines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((rec) => rec !== null && rec.msg === "Could not re-point a stale yaw-mcp entry");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      level: "warn",
      client: "codex-cli (user)",
      path: p,
      error: describeWriteFailure(p, err),
    });
  });
});

describe("healStaleBrokerEntries -- every project's local-scope container, not only the cwd's", () => {
  /** ~/.claude.json with one local-scope broker entry per project key. */
  function claudeJsonWithProjects(entries: Record<string, string>): string {
    const projects: Record<string, unknown> = {};
    for (const [key, entryPath] of Object.entries(entries)) {
      projects[key] = { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", entryPath] } } };
    }
    return `${JSON.stringify({ projects }, null, 2)}\n`;
  }

  it("re-points a stale entry in a project the process is NOT sitting in", async () => {
    // Local scope resolves to projects[<cwd>], and the sweep used to read only
    // that container. A machine with three checkouts that each ran `install
    // claude-code --scope local` holds three such containers, and an app
    // upgrade kills all three at once; the other two stayed dead until the
    // user happened to run something from inside each of them.
    const p = join(home, ".claude.json");
    const other = process.platform === "win32" ? "C:\\work\\other" : "/work/other";
    const third = process.platform === "win32" ? "C:\\work\\third" : "/work/third";
    writeFileSync(p, claudeJsonWithProjects({ [other]: DEAD, [third]: liveEntry }));
    const healed = await heal({ env: {}, cwd: home });
    const local = healed.filter((h) => h.clientId === "claude-code" && h.scope === "local");
    expect(local.map((h) => [h.path, h.from, h.to])).toEqual([[p, DEAD, liveEntry]]);
    // The project key rides on the entry: one file, many containers.
    expect(local.map((h) => h.project)).toEqual([other]);
    const after = JSON.parse(readFileSync(p, "utf8")) as {
      projects: Record<string, { mcpServers: { mcp: { args: string[] } } }>;
    };
    expect(after.projects[other].mcpServers.mcp.args[2]).toBe(liveEntry);
    // The working one is untouched (gate 2), and no container for the cwd was
    // conjured: the file's keys are exactly the two it had.
    expect(after.projects[third].mcpServers.mcp.args[2]).toBe(liveEntry);
    expect(Object.keys(after.projects)).toEqual([other, third]);
  });

  it("heals the cwd's own container and the others in one sweep, each once", async () => {
    const p = join(home, ".claude.json");
    const other = process.platform === "win32" ? "C:\\work\\other" : "/work/other";
    // The cwd key as Claude Code spells it: resolveInstallSites keys local
    // scope by the absolute project dir, which for `cwd: home` is `home`.
    const mine = claudeCodeProjectKey(home);
    const before = claudeJsonWithProjects({ [mine]: DEAD, [other]: DEAD });
    writeFileSync(p, before);
    const healed = await heal({ env: {}, cwd: home });
    const local = healed.filter((h) => h.clientId === "claude-code" && h.scope === "local");
    expect(local).toHaveLength(2);
    expect(local.map((h) => h.project)).toEqual([mine, other]);
    expect(readFileSync(p, "utf8")).toBe(claudeJsonWithProjects({ [mine]: liveEntry, [other]: liveEntry }));
  });
});

describe("healStaleBrokerEntries -- ~/.claude.json is read once per sweep, however many projects it holds", () => {
  const key = (name: string): string => (process.platform === "win32" ? `C:\\work\\${name}` : `/work/${name}`);

  it("reads a many-project file once, and still heals the one dead entry and reports the blocked one", async () => {
    // The local-scope fan-out used to re-read and re-parse ~/.claude.json once
    // per project inside healSite, on every serve start -- and the user slot
    // read it once more. Each project without our entry is now dropped off the
    // one listing read, and every read of the file shares one set of bytes.
    const p = join(home, ".claude.json");
    const projects: Record<string, unknown> = {
      [key("dead")]: { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } },
      [key("live")]: { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", liveEntry] } } },
      [key("none")]: { mcpServers: { other: { command: "node" } } },
      [key("bare")]: { allowedTools: [] },
      [key("blocked")]: { mcpServers: [] },
    };
    writeFileSync(p, `${JSON.stringify({ projects }, null, 2)}\n`);
    const reads: string[] = [];
    const result = await healResult({
      env: {},
      readFile: async (path: string) => {
        reads.push(path);
        return readFileSync(path);
      },
    });
    expect(reads.filter((r) => r === p)).toHaveLength(1);
    const local = result.healed.filter((h) => h.clientId === "claude-code" && h.scope === "local");
    expect(local.map((h) => [h.project, h.from, h.to])).toEqual([[key("dead"), DEAD, liveEntry]]);
    // A non-object container is still read and still reported, by project.
    expect(
      result.unhealable.filter((u) => u.clientId === "claude-code").map((u) => [u.scope, u.project, u.reason]),
    ).toEqual([["local", key("blocked"), "blocked"]]);
  });

  it("a later container sees an earlier container's repair (the cached bytes follow the write)", async () => {
    const p = join(home, ".claude.json");
    const projects: Record<string, unknown> = {
      [key("one")]: { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } },
      [key("two")]: { mcpServers: { mcp: { command: OAM_BIN, args: ["run", "--no-check", DEAD] } } },
    };
    writeFileSync(p, `${JSON.stringify({ projects }, null, 2)}\n`);
    const healed = await heal({ env: {} });
    expect(healed.filter((h) => h.scope === "local").map((h) => h.project)).toEqual([key("one"), key("two")]);
    const after = JSON.parse(readFileSync(p, "utf8")) as {
      projects: Record<string, { mcpServers: { mcp: { args: string[] } } }>;
    };
    expect(after.projects[key("one")].mcpServers.mcp.args[2]).toBe(liveEntry);
    expect(after.projects[key("two")].mcpServers.mcp.args[2]).toBe(liveEntry);
  });
});

describe("healStaleBrokerEntries -- a repair onto a project-local path says so", () => {
  it("carries install's own project-local caveat on the entry", async () => {
    // The sweep rewrote to `<cwd>/node_modules/...` -- the same path install
    // warns about when it writes it ("Removing this checkout's node_modules
    // ... breaks the entry") -- and said nothing. The note is the one
    // sentence, on the entry, for each caller to print.
    const local = join(home, "node_modules", "@yawlabs", "mcp", "dist", "index.js");
    mkdirSync(dirname(local), { recursive: true });
    writeFileSync(local, "// broker\n");
    const p = writeCodexConfig(tomlEntry(DEAD));
    const healed = await heal({ env: {}, cwd: home, resolveOamEntry: () => local });
    const codex = healed.filter((h) => h.clientId === "codex-cli");
    expect(codex.map((h) => h.to)).toEqual([local]);
    expect(codex[0].note).toBe(
      `that path is a project-local install (${local}). Removing this checkout's node_modules ` +
        `(\`rm -rf node_modules\`, \`npm prune\`, a rename) breaks the entry in ${p}. ` +
        "`npm i -g @yawlabs/mcp` and re-run `yaw-mcp install` for a machine-durable path.",
    );
  });

  it("has no note for a path outside the tree the sweep ran in", async () => {
    // liveEntry sits under <home>/live, and the sweep runs from <home>: not
    // this checkout's node_modules, so nothing to warn about.
    writeCodexConfig(tomlEntry(DEAD));
    const healed = await heal({ env: {}, cwd: home });
    const codex = healed.filter((h) => h.clientId === "codex-cli");
    expect(codex).toHaveLength(1);
    expect(codex[0].note).toBeUndefined();
    expect("note" in codex[0]).toBe(false);
    // Not a Claude Code project container, so no project key either.
    expect("project" in codex[0]).toBe(false);
  });
});
