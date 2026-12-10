// `yaw-mcp import --all` -- the single-client import over every detected
// client, as one merged plan. What these tests pin is the MERGE: a server two
// clients define identically is imported once, one they define differently is
// a named conflict with the first client's copy kept, and nothing is ever
// assembled from two clients' halves.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IMPORT_USAGE, type ImportCommandOptions, parseImportArgs, runImport, runImportAll } from "../import-cmd.js";
import { CONFIG_DIRNAME } from "../paths.js";

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  synthHome = mkdtempSync(join(tmpdir(), "yaw-import-all-"));
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
  rmSync(synthHome, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    text: () => out.join(""),
    errText: () => err.join(""),
  };
}

/** Claude Code's user-scope file (`~/.claude.json`). */
function writeClaudeCode(content: unknown): string {
  const path = join(synthHome, ".claude.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return path;
}

/** Cursor's user-scope file (`~/.cursor/mcp.json`). */
function writeCursor(content: unknown): string {
  mkdirSync(join(synthHome, ".cursor"), { recursive: true });
  const path = join(synthHome, ".cursor", "mcp.json");
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return path;
}

const bundlesPath = (): string => join(synthHome, CONFIG_DIRNAME, "bundles.json");

function bundles(): Array<Record<string, unknown>> {
  return (JSON.parse(readFileSync(bundlesPath(), "utf8")) as { servers: Array<Record<string, unknown>> }).servers;
}

/** Linux paths under the synthetic home, so the fixture is the same on every
 *  host; off a terminal, with the vault offer declined up front unless a test
 *  is about it. */
function run(extra: Partial<ImportCommandOptions> = {}) {
  const cap = capture();
  return runImportAll({
    all: true,
    os: "linux",
    home: synthHome,
    cwd: synthCwd,
    isTTY: false,
    vault: "no",
    keepOriginals: true,
    out: cap.out,
    err: cap.err,
    ...extra,
  }).then((result) => ({ result, out: cap.text(), err: cap.errText() }));
}

const GITHUB = { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] };
const FS = { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "/data"] };

describe("parseImportArgs -- --all, --yes, --no-vault", () => {
  it("accepts --all with no client", () => {
    const r = parseImportArgs(["--all", "--dry-run"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.all).toBe(true);
      expect(r.options.clientId).toBeUndefined();
    }
  });

  it("refuses --all beside a client, --scope or --project-dir", () => {
    const cases: Array<[string[], string]> = [
      [["--all", "cursor"], "--all does not take a client argument"],
      [["--all", "--scope", "project"], "cannot honor --scope"],
      [["--all", "--project-dir", "/tmp/p"], "--project-dir would be dropped"],
    ];
    for (const [argv, msg] of cases) {
      const r = parseImportArgs(argv);
      expect(r.ok, argv.join(" ")).toBe(false);
      if (!r.ok) expect(r.error, argv.join(" ")).toContain(msg);
    }
  });

  it("maps --yes / --no-vault onto the vault answer and refuses the pair", () => {
    const yes = parseImportArgs(["cursor", "--yes"]);
    expect(yes.ok && yes.options.vault).toBe("yes");
    const no = parseImportArgs(["--all", "--no-vault"]);
    expect(no.ok && no.options.vault).toBe("no");
    const neither = parseImportArgs(["cursor"]);
    expect(neither.ok && neither.options.vault).toBeUndefined();
    const both = parseImportArgs(["cursor", "--yes", "--no-vault"]);
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.error).toContain("--yes and --no-vault are opposites");
  });

  it("documents --all and both vault flags", () => {
    expect(IMPORT_USAGE).toContain("yaw-mcp import --all [flags]");
    expect(IMPORT_USAGE).toContain("--no-vault");
    expect(IMPORT_USAGE).toContain("CONFLICT");
  });
});

describe("runImportAll -- detection", () => {
  it("says so and exits 0 when no client is detected", async () => {
    const { result, out } = await run();
    expect(result.exitCode).toBe(0);
    expect(result.detected).toEqual([]);
    expect(out).toContain("No MCP clients detected");
    expect(existsSync(bundlesPath())).toBe(false);
  });

  it("is what `runImport({ all: true })` runs", async () => {
    writeCursor({ mcpServers: { github: GITHUB } });
    const cap = capture();
    const r = await runImport({
      all: true,
      os: "linux",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      vault: "no",
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(bundles().map((s) => s.namespace)).toEqual(["github"]);
  });

  it("reads only detected clients, in the target table's order", async () => {
    // Written Cursor-first; Claude Code is earlier in the table, so it is read
    // first whatever order the files appeared in.
    writeCursor({ mcpServers: { fs: FS } });
    writeClaudeCode({ mcpServers: { github: GITHUB } });
    const { result, out } = await run();
    expect(result.exitCode).toBe(0);
    expect(result.detected).toEqual(["claude-code", "cursor"]);
    expect(out).toContain("Detected 2 clients");
    expect(out.indexOf("  Claude Code: ")).toBeLessThan(out.indexOf("  Cursor: "));
    expect(result.clients.map((c) => [c.clientId, c.status, c.imported])).toEqual([
      ["claude-code", "imported", ["github"]],
      ["cursor", "imported", ["fs"]],
    ]);
    expect(bundles().map((s) => s.namespace)).toEqual(["github", "fs"]);
  });
});

describe("runImportAll -- the merge", () => {
  it("imports a server two clients define identically ONCE, and says where else it is", async () => {
    writeClaudeCode({ mcpServers: { github: GITHUB } });
    // Another key for the same launch is still the same server.
    writeCursor({ mcpServers: { GitHub: GITHUB, fs: FS } });
    const { result, out, err } = await run();
    expect(result.exitCode).toBe(0);
    expect(result.conflicts).toEqual([]);
    expect(out).toContain("Servers to import (2):");
    expect(out).toContain("  github -> github   (from Claude Code; also in: Cursor)");
    expect(out).toContain("  fs -> fs   (from Cursor)");
    expect(err).not.toContain("Conflicts");
    expect(bundles().map((s) => s.namespace)).toEqual(["github", "fs"]);
    // The folded copy still counts as Cursor's: its original is Cursor's to
    // remove, and the client is reported as having had it imported.
    expect(result.clients.find((c) => c.clientId === "cursor")?.imported).toEqual(["github", "fs"]);
  });

  it("reports the same server with different settings as a conflict, keeps the first, never merges", async () => {
    writeClaudeCode({ mcpServers: { github: { ...GITHUB, env: { GITHUB_TOKEN: "ghp_from_claude" } } } });
    writeCursor({ mcpServers: { gh: { ...GITHUB, env: { GITHUB_TOKEN: "ghp_from_cursor", GH_HOST: "ghe.test" } } } });
    const { result, out, err } = await run();
    expect(result.exitCode).toBe(0);
    expect(result.conflicts).toEqual([
      {
        kind: "same-server",
        namespace: "github",
        kept: { clientId: "claude-code", key: "github" },
        dropped: { clientId: "cursor", key: "gh" },
        differs: ["env.GH_HOST", "env.GITHUB_TOKEN"],
      },
    ]);
    expect(err).toContain("Conflicts (1)");
    expect(err).toContain("kept Claude Code's github; Cursor's gh is NOT imported");
    expect(err).toContain("the same server with different settings (env.GH_HOST, env.GITHUB_TOKEN)");
    // Field NAMES only: neither client's value is in the transcript.
    expect(out + err).not.toContain("ghp_from_claude");
    expect(out + err).not.toContain("ghp_from_cursor");
    // Kept whole, from the first client -- Cursor's extra key did not ride in.
    const stored = bundles();
    expect(stored.map((s) => s.namespace)).toEqual(["github"]);
    expect(stored[0].env).toEqual({ GITHUB_TOKEN: "ghp_from_claude" });
    expect(result.clients.find((c) => c.clientId === "cursor")?.imported).toEqual([]);
  });

  it("reports one namespace on two different servers as a conflict, and keeps the first", async () => {
    writeClaudeCode({ mcpServers: { search: { command: "npx", args: ["-y", "brave-search-mcp"] } } });
    writeCursor({ mcpServers: { search: { command: "npx", args: ["-y", "tavily-mcp"] } } });
    const { result, err } = await run();
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].kind).toBe("same-namespace");
    expect(result.conflicts[0].kept.clientId).toBe("claude-code");
    expect(err).toContain("a different server under the same namespace (args)");
    const stored = bundles();
    expect(stored).toHaveLength(1);
    expect(stored[0].args).toEqual(["-y", "brave-search-mcp"]);
  });

  it("does not treat two keys in ONE client as a cross-client conflict", async () => {
    writeClaudeCode({ mcpServers: { a: GITHUB, b: GITHUB } });
    const { result } = await run();
    expect(result.conflicts).toEqual([]);
    expect(bundles().map((s) => s.namespace)).toEqual(["a", "b"]);
  });
});

describe("runImportAll -- what it skips and what it does not read", () => {
  it("lists entries skipped for a client-side variable under the client's name", async () => {
    writeClaudeCode({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { needsenv: { command: "npx", args: ["-y", "x-mcp"], env: { KEY: "${env:MY_KEY}" } } } });
    const { result, err } = await run();
    expect(result.exitCode).toBe(0);
    expect(err).toContain("Cursor (");
    expect(err).toContain("Skipped (Cursor expands these variables itself");
    expect(err).toContain("needsenv");
    expect(result.clients.find((c) => c.clientId === "cursor")?.skipped).toBe(1);
    expect(bundles().map((s) => s.namespace)).toEqual(["github"]);
  });

  it("never imports yaw-mcp's own entry, from any client", async () => {
    const broker = { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] };
    writeClaudeCode({ mcpServers: { mcp: broker, github: GITHUB } });
    writeCursor({ mcpServers: { mcp: broker } });
    const { out } = await run();
    expect(out).toContain("Skipped yaw-mcp's own entries in Claude Code: mcp");
    expect(bundles().map((s) => s.namespace)).toEqual(["github"]);
  });

  it("names the other scopes that hold servers, with the command that imports each", async () => {
    writeClaudeCode({ mcpServers: { github: GITHUB } });
    mkdirSync(join(synthCwd, ".cursor"), { recursive: true });
    writeFileSync(join(synthCwd, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { fs: FS } }));
    const { result, out } = await run();
    expect(result.exitCode).toBe(0);
    expect(out).toContain("takes each client's user scope only");
    expect(out).toContain("yaw-mcp import cursor --scope project");
    // Listed, not imported.
    expect(bundles().map((s) => s.namespace)).toEqual(["github"]);
  });
});

describe("runImportAll -- exit codes and dry run", () => {
  it("exits 1 when one client's file does not parse, and still imports the others", async () => {
    writeClaudeCode("{ not json");
    writeCursor({ mcpServers: { fs: FS } });
    const { result, err } = await run();
    expect(result.exitCode).toBe(1);
    expect(err).toMatch(/\.claude\.json is not valid JSON/);
    expect(result.clients.map((c) => [c.clientId, c.status])).toEqual([
      ["claude-code", "failed"],
      ["cursor", "imported"],
    ]);
    expect(bundles().map((s) => s.namespace)).toEqual(["fs"]);
  });

  it("refuses off a terminal (exit 2, nothing written) when it would change a stored entry", async () => {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    const before = `${JSON.stringify({ version: 1, servers: [{ namespace: "github", name: "github", command: "node", args: ["old.js"] }] }, null, 2)}\n`;
    writeFileSync(bundlesPath(), before);
    writeClaudeCode({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    const { result, err } = await run();
    expect(result.exitCode).toBe(2);
    expect(result.stopped).toBe(false);
    expect(err).toContain("there is no terminal to ask on. Nothing was written.");
    expect(readFileSync(bundlesPath(), "utf8")).toBe(before);
    // --force is the answer, as for a single import.
    const forced = await run({ force: true });
    expect(forced.result.exitCode).toBe(0);
    expect(bundles().find((s) => s.namespace === "github")?.command).toBe("npx");
  });

  it("writes nothing in a dry run, and still reports the plan and the conflicts", async () => {
    writeClaudeCode({ mcpServers: { github: { ...GITHUB, env: { A: "1" } } } });
    writeCursor({ mcpServers: { github: { ...GITHUB, env: { A: "2" } }, fs: FS } });
    const { result, out, err } = await run({ dryRun: true });
    expect(result.exitCode).toBe(0);
    expect(result.written).toEqual([]);
    expect(existsSync(bundlesPath())).toBe(false);
    expect(out).toContain("Servers to import (2):");
    expect(out).toContain("--- dry run: nothing was written ---");
    expect(err).toContain("Conflicts (1)");
    expect(result.servers.map((s) => [s.namespace, s.clientId, s.action])).toEqual([
      ["github", "claude-code", "added"],
      ["fs", "cursor", "added"],
    ]);
  });

  it("is idempotent: a second run changes nothing and asks nothing", async () => {
    writeClaudeCode({ mcpServers: { github: GITHUB } });
    writeCursor({ mcpServers: { fs: FS } });
    await run();
    const first = readFileSync(bundlesPath(), "utf8");
    const again = await run();
    expect(again.result.exitCode).toBe(0);
    expect(again.err).not.toContain("no terminal to ask on. Nothing was written");
    expect(JSON.parse(readFileSync(bundlesPath(), "utf8"))).toEqual(JSON.parse(first));
  });
});

describe("runImportAll -- the originals, one client at a time", () => {
  const broker = { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] };

  it("leaves every client config alone off a terminal, and says which flag removes", async () => {
    const claude = writeClaudeCode({ mcpServers: { mcp: broker, github: GITHUB } });
    const before = readFileSync(claude, "utf8");
    const { result, err } = await run({ keepOriginals: false });
    expect(result.exitCode).toBe(0);
    expect(err).toContain("Re-run with --remove-originals");
    expect(readFileSync(claude, "utf8")).toBe(before);
  });

  it("removes each client's imported keys with --remove-originals -- a folded duplicate included", async () => {
    const claude = writeClaudeCode({ mcpServers: { mcp: broker, github: GITHUB } });
    const cursor = writeCursor({ mcpServers: { mcp: broker, github: GITHUB, fs: FS } });
    const { result, out } = await run({ keepOriginals: false, removeOriginals: true });
    expect(result.exitCode).toBe(0);
    expect(out).toContain("-- Claude Code --");
    expect(out).toContain("-- Cursor --");
    expect(Object.keys(JSON.parse(readFileSync(claude, "utf8")).mcpServers)).toEqual(["mcp"]);
    expect(Object.keys(JSON.parse(readFileSync(cursor, "utf8")).mcpServers)).toEqual(["mcp"]);
    expect(result.originalsRemoved.map((o) => [o.clientId, o.keys])).toEqual([
      ["claude-code", ["github"]],
      ["cursor", ["github", "fs"]],
    ]);
  });

  it("refuses to remove from a client with no yaw-mcp entry, and leaves a conflict's loser in place", async () => {
    const claude = writeClaudeCode({ mcpServers: { mcp: broker, github: { ...GITHUB, env: { A: "1" } } } });
    const cursor = writeCursor({ mcpServers: { github: { ...GITHUB, env: { A: "2" } }, fs: FS } });
    const cursorBefore = readFileSync(cursor, "utf8");
    const { result, err } = await run({ keepOriginals: false, removeOriginals: true });
    expect(result.exitCode).toBe(0);
    expect(Object.keys(JSON.parse(readFileSync(claude, "utf8")).mcpServers)).toEqual(["mcp"]);
    // Cursor is not wired in, so nothing comes out of it -- and its `github`
    // was never imported in the first place.
    expect(err).toContain("Not removing the originals: no yaw-mcp entry in");
    expect(readFileSync(cursor, "utf8")).toBe(cursorBefore);
  });
});
