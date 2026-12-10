// `yaw-mcp init` -- detect -> import --all (vault offer inside) -> install
// --detected -> (only with --remove-originals) the originals, in that order.
// The phases have their own test files; what is pinned here is the
// COMPOSITION: the order, that nothing is removed by default, that the
// removal happens after the wiring it depends on, that a dry run writes
// nothing, and that --json is one document.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { INIT_USAGE, type InitCommandOptions, type InitSummary, parseInitArgs, runInit } from "../init-cmd.js";
import type { BundlesSummary } from "../install-cmd.js";
import type { OamProbe } from "../oam-spawn.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { STATE_SCHEMA_VERSION } from "../persistence.js";
import { lock } from "../secrets-vault.js";

let savedAiAgent: string | undefined;
let savedPassphrase: string | undefined;
beforeAll(() => {
  savedAiAgent = process.env.AI_AGENT;
  savedPassphrase = process.env.YAW_MCP_VAULT_PASSPHRASE;
  process.env.AI_AGENT = "init-cmd.test";
  delete process.env.YAW_MCP_VAULT_PASSPHRASE;
});
afterAll(() => {
  if (savedAiAgent === undefined) delete process.env.AI_AGENT;
  else process.env.AI_AGENT = savedAiAgent;
  if (savedPassphrase !== undefined) process.env.YAW_MCP_VAULT_PASSPHRASE = savedPassphrase;
});

const PASS = "correct-horse-battery";
const GH_TOKEN = "ghp_0123456789abcdefghijABCDEFGHIJ012345";

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  lock();
  synthHome = mkdtempSync(join(tmpdir(), "yaw-init-"));
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
  lock();
  rmSync(synthHome, { recursive: true, force: true });
});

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
  path: "/h/.yaw-mcp/bundles.json",
  warnings: [],
});

const claudePath = (): string => join(synthHome, ".claude.json");
const cursorPath = (): string => join(synthHome, ".cursor", "mcp.json");
const bundlesPath = (): string => join(synthHome, CONFIG_DIRNAME, "bundles.json");
const vaultFile = (): string => join(synthHome, CONFIG_DIRNAME, "secrets.json");

function writeClaude(content: unknown): void {
  writeFileSync(claudePath(), JSON.stringify(content, null, 2));
}
function writeCursor(content: unknown): void {
  mkdirSync(join(synthHome, ".cursor"), { recursive: true });
  writeFileSync(cursorPath(), JSON.stringify(content, null, 2));
}
function keys(path: string): string[] {
  return Object.keys((JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers);
}
function namespaces(): string[] {
  return (JSON.parse(readFileSync(bundlesPath(), "utf8")) as { servers: Array<{ namespace: string }> }).servers.map(
    (s) => s.namespace,
  );
}

const GITHUB = {
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-github"],
  env: { GITHUB_TOKEN: GH_TOKEN },
};
const FS = { command: "npx", args: ["-y", "fs-mcp", "/data"] };

async function init(extra: Partial<InitCommandOptions> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const result = await runInit({
    os: "linux",
    home: synthHome,
    cwd: synthCwd,
    isTTY: false,
    env: { AI_AGENT: "init-cmd.test" },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    install: { oamProbe: OAM_ABSENT, bundlesSummary: BUNDLES_EMPTY },
    ...extra,
  });
  return { result, out: out.join(""), err: err.join("") };
}

describe("parseInitArgs", () => {
  it("takes no arguments at all", () => {
    const r = parseInitArgs([]);
    expect(r.ok).toBe(true);
  });

  it("parses every flag", () => {
    const r = parseInitArgs(["--dry-run", "--json", "--yes", "--remove-originals", "--force", "--repair"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options).toEqual({
        dryRun: true,
        json: true,
        vault: "yes",
        removeOriginals: true,
        force: true,
        repair: true,
      });
    }
    const noVault = parseInitArgs(["--no-vault", "--skip"]);
    expect(noVault.ok && noVault.options).toEqual({ vault: "no", skip: true });
  });

  it("refuses a client, an unknown flag and the two contradictory pairs", () => {
    const cases: Array<[string[], string]> = [
      [["cursor"], "init takes no client"],
      [["--nope"], 'unknown flag "--nope"'],
      [["--yes", "--no-vault"], "--yes and --no-vault are opposites"],
      [["--repair", "--skip"], "--repair and --skip are opposites"],
    ];
    for (const [argv, msg] of cases) {
      const r = parseInitArgs(argv);
      expect(r.ok, argv.join(" ")).toBe(false);
      if (!r.ok) expect(r.error, argv.join(" ")).toContain(msg);
    }
  });

  it("answers --help with the usage", () => {
    const r = parseInitArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.help).toBe(true);
      expect(r.error).toBe(INIT_USAGE);
    }
  });
});

describe("runInit -- no clients", () => {
  it("says so, suggests install <client>, writes nothing and exits 0", async () => {
    const { result, out } = await init();
    expect(result.exitCode).toBe(0);
    expect(result.written).toEqual([]);
    expect(out).toContain("No MCP clients detected");
    expect(out).toContain("yaw-mcp install <client>");
    expect(existsSync(join(synthHome, CONFIG_DIRNAME))).toBe(false);
  });
});

describe("runInit -- the composed run", () => {
  it("imports every detected client's servers, then wires each client, and removes nothing", async () => {
    writeClaude({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    const { result, out } = await init({ vault: "no" });
    expect(result.exitCode).toBe(0);
    // Phase order, as printed.
    const order = [
      "== 1/3",
      "Servers to import (2):",
      "Imported 2 servers",
      "== 2/3",
      "-- claude-code (user) --",
      "== 3/3",
    ];
    const at = order.map((s) => out.indexOf(s));
    expect(
      at.every((i) => i >= 0),
      `all of ${order.join(" | ")} in:\n${out}`,
    ).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);

    expect(namespaces()).toEqual(["github", "fs"]);
    // Non-destructive: each client keeps its own server and GAINS yaw-mcp's.
    expect(keys(claudePath()).sort()).toEqual(["github", "mcp"]);
    expect(keys(cursorPath()).sort()).toEqual(["fs", "mcp"]);

    expect(out).toContain("Clients wired (2/2): Claude Code, Cursor");
    expect(out).toContain("Servers adopted (2): github, fs -- 2 added, 0 already in bundles.json");
    expect(out).toContain("Originals still in place: Claude Code (1), Cursor (1).");
    expect(out).toContain("yaw-mcp init --remove-originals");
    expect(result.summary.still_launching.map((o) => [o.client, o.keys])).toEqual([
      ["claude-code", ["github"]],
      ["cursor", ["fs"]],
    ]);
    expect(result.summary.originals_removed).toEqual([]);
  });

  it("removes the originals AFTER install with --remove-originals -- from clients that were not wired before", async () => {
    // Neither client has a yaw-mcp entry at the start, so an import-time
    // removal would have been refused for both. It works only because the
    // removal runs after install.
    writeClaude({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    const { result, out, err } = await init({ vault: "no", removeOriginals: true });
    expect(result.exitCode).toBe(0);
    expect(err).not.toContain("Not removing the originals");
    expect(keys(claudePath())).toEqual(["mcp"]);
    expect(keys(cursorPath())).toEqual(["mcp"]);
    expect(out.indexOf("-- cursor (user) --")).toBeLessThan(
      out.indexOf("-- Claude Code: removing the imported originals --"),
    );
    expect(result.summary.originals_removed.map((o) => [o.client, o.keys])).toEqual([
      ["claude-code", ["github"]],
      ["cursor", ["fs"]],
    ]);
    expect(result.summary.still_launching).toEqual([]);
    expect(out).toContain("Originals removed: Claude Code (1), Cursor (1).");
    // Still served: the servers are in bundles.json.
    expect(namespaces()).toEqual(["github", "fs"]);
  });

  it("moves credentials into the vault with --yes, and the plain value reaches no file it writes", async () => {
    writeClaude({ mcpServers: { github: GITHUB } });
    const { result, out, err } = await init({ vault: "yes", passphrase: PASS });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(bundlesPath(), "utf8")).not.toContain(GH_TOKEN);
    expect(readFileSync(bundlesPath(), "utf8")).toContain("${secret:github_github_token}");
    expect(existsSync(vaultFile())).toBe(true);
    expect(out + err).not.toContain(GH_TOKEN);
    expect(out).toContain("Secrets moved into the vault (1): github env.GITHUB_TOKEN");
    expect(result.summary.secrets_moved).toEqual([
      { namespace: "github", field: "env", key: "GITHUB_TOKEN", name: "github_github_token" },
    ]);
  });

  it("is safe to re-run: the second run changes nothing and asks nothing", async () => {
    writeClaude({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    await init({ vault: "yes", passphrase: PASS });
    const bundlesBefore = JSON.parse(readFileSync(bundlesPath(), "utf8"));
    const claudeBefore = readFileSync(claudePath(), "utf8");
    const again = await init();
    expect(again.result.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(bundlesPath(), "utf8"))).toEqual(bundlesBefore);
    expect(readFileSync(claudePath(), "utf8")).toBe(claudeBefore);
    expect(again.out).toContain("Servers adopted (2): github, fs -- 0 added, 2 already in bundles.json");
    // The stored reference was kept, so nothing is offered or left plain.
    expect(again.result.summary.secrets_moved).toEqual([]);
    expect(again.result.summary.secrets_left_plain).toEqual([]);
  });

  it("reports a conflict in the summary and still wires both clients", async () => {
    writeClaude({ mcpServers: { github: { ...GITHUB, env: { GITHUB_TOKEN: "a" } } } });
    writeCursor({ mcpServers: { github: { ...GITHUB, env: { GITHUB_TOKEN: "b" } } } });
    const { result, out, err } = await init({ vault: "no" });
    expect(result.exitCode).toBe(0);
    expect(err).toContain("Conflicts (1)");
    expect(out).toContain("Conflicts (1): github (kept Claude Code, not Cursor)");
    expect(result.summary.conflicts).toHaveLength(1);
    expect(keys(cursorPath()).sort()).toEqual(["github", "mcp"]);
  });

  it("still wires the clients when the import is refused off a terminal, and exits 2", async () => {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      bundlesPath(),
      `${JSON.stringify({ version: 1, servers: [{ namespace: "fs", name: "fs", command: "node", args: ["old.js"] }] })}\n`,
    );
    writeCursor({ mcpServers: { fs: FS } });
    const { result, err } = await init({ vault: "no" });
    expect(result.exitCode).toBe(2);
    expect(err).toContain("Re-run with --force");
    expect(keys(cursorPath()).sort()).toEqual(["fs", "mcp"]);
    expect(result.summary.clients).toEqual([{ client: "cursor", label: "Cursor", imported: [], install: "wired" }]);
  });
});

describe("runInit -- --dry-run", () => {
  it("writes nothing anywhere, and previews every phase", async () => {
    writeClaude({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    const claudeBefore = readFileSync(claudePath(), "utf8");
    const cursorBefore = readFileSync(cursorPath(), "utf8");
    const { result, out } = await init({ dryRun: true, vault: "yes", passphrase: PASS, removeOriginals: true });
    expect(result.exitCode).toBe(0);
    expect(result.written).toEqual([]);
    expect(readFileSync(claudePath(), "utf8")).toBe(claudeBefore);
    expect(readFileSync(cursorPath(), "utf8")).toBe(cursorBefore);
    expect(existsSync(bundlesPath())).toBe(false);
    expect(existsSync(vaultFile())).toBe(false);
    expect(out).toContain("yaw-mcp init (dry run: nothing will be written)");
    expect(out).toContain("Would offer to move 1 credential value into the encrypted vault");
    expect(out).toContain("Dry run: previewing install into 2 clients...");
    expect(out).toContain("Clients would be wired (2/2): Claude Code, Cursor");
    expect(out).toContain("Servers would be adopted (2): github, fs");
    expect(out).toContain("a real run would remove the imported entries from Claude Code (1), Cursor (1)");
    expect(out.trimEnd().endsWith("--- dry run: nothing was written ---")).toBe(true);
  });
});

describe("runInit -- --json", () => {
  it("prints ONE document on stdout and sends the phases' prose to stderr", async () => {
    writeClaude({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    const { result, out, err } = await init({ json: true, vault: "no" });
    expect(result.exitCode).toBe(0);
    const doc = JSON.parse(out) as InitSummary;
    expect(doc.ok).toBe(true);
    expect(doc.dryRun).toBe(false);
    expect(doc.exitCode).toBe(0);
    expect(doc.clients).toEqual([
      { client: "claude-code", label: "Claude Code", imported: ["github"], install: "wired" },
      { client: "cursor", label: "Cursor", imported: ["fs"], install: "wired" },
    ]);
    expect(doc.servers).toEqual([
      { namespace: "github", from: "claude-code", action: "added" },
      { namespace: "fs", from: "cursor", action: "added" },
    ]);
    expect(doc.secrets_left_plain).toEqual([
      { namespace: "github", field: "env", key: "GITHUB_TOKEN", reason: "--no-vault" },
    ]);
    expect(doc.footprint.total).toBe(2);
    // The prose is all on stderr, and no value is in either stream.
    expect(err).toContain("Servers to import (2):");
    expect(err).toContain("Installing into 2 clients...");
    expect(out + err).not.toContain(GH_TOKEN);
  });

  it("asks nothing under --json even with an answer available, so credentials stay plain and are named", async () => {
    writeClaude({ mcpServers: { github: GITHUB } });
    const { result, out, err } = await init({ json: true, isTTY: true, promptAnswer: "y", passphrase: PASS });
    expect(result.exitCode).toBe(0);
    const doc = JSON.parse(out) as InitSummary;
    expect(doc.secrets_moved).toEqual([]);
    expect(doc.secrets_left_plain.map((s) => s.key)).toEqual(["GITHUB_TOKEN"]);
    expect(err).toContain("Not moving 1 credential value into the vault: there is no terminal to ask on");
    expect(existsSync(vaultFile())).toBe(false);
  });
});

describe("runInit -- the footprint", () => {
  it("claims no number for servers whose tools are not known", async () => {
    writeCursor({ mcpServers: { fs: FS } });
    const { result, out } = await init({ vault: "no" });
    expect(result.summary.footprint).toEqual({ tools: 0, tokens: 0, measured: 0, total: 1 });
    expect(out).toContain("Footprint: not measured yet");
    expect(out).not.toMatch(/Footprint when loaded/);
  });

  it("estimates from the learned tool cache, and says how many servers that covers", async () => {
    writeClaude({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      join(synthHome, CONFIG_DIRNAME, "state.json"),
      JSON.stringify({
        version: STATE_SCHEMA_VERSION,
        savedAt: Date.now(),
        learning: {},
        packHistory: [],
        toolCache: {
          fs: {
            tools: [
              { name: "read_file", description: "Read a file from disk" },
              { name: "write_file", description: "Write a file to disk" },
            ],
            learnedAt: Date.now(),
          },
        },
      }),
    );
    const { result, out } = await init({ vault: "no" });
    expect(result.exitCode).toBe(0);
    expect(result.summary.footprint.measured).toBe(1);
    expect(result.summary.footprint.total).toBe(2);
    expect(result.summary.footprint.tools).toBe(2);
    expect(result.summary.footprint.tokens).toBeGreaterThan(0);
    expect(out).toMatch(
      /Footprint when loaded: 2 tools, ~\d+ tokens across 1 of 2 servers; the other 1 is measured on first activation/,
    );
  });
});
