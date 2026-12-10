// `yaw-mcp install --detected` -- `--all`'s run, over only the clients
// `install --list` finds a config file for. `--all` pre-provisions every
// client yaw-mcp supports on the OS, which creates configs for clients the
// user does not have; this is the flag for "the ones I actually use".

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BundlesSummary,
  detectClients,
  INSTALL_USAGE,
  type InstallCommandOptions,
  parseInstallArgs,
  runInstall,
} from "../install-cmd.js";
import { CURRENT_OS, type InstallOS } from "../install-targets.js";
import type { OamProbe } from "../oam-spawn.js";

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  synthHome = mkdtempSync(join(tmpdir(), "yaw-install-detected-"));
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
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

async function install(extra: Partial<InstallCommandOptions>) {
  const cap = captureIo();
  const result = await runInstall({
    os: "linux",
    home: synthHome,
    cwd: synthCwd,
    io: cap.io,
    oamProbe: OAM_ABSENT,
    bundlesSummary: BUNDLES_EMPTY,
    ...extra,
  });
  return { result, out: cap.stdout(), err: cap.stderr() };
}

const claudePath = (): string => join(synthHome, ".claude.json");
const cursorPath = (): string => join(synthHome, ".cursor", "mcp.json");

function writeCursor(content: unknown): void {
  mkdirSync(join(synthHome, ".cursor"), { recursive: true });
  writeFileSync(cursorPath(), JSON.stringify(content, null, 2));
}

describe("parseInstallArgs -- --detected", () => {
  it("parses without a client", () => {
    const r = parseInstallArgs(["--detected", "--dry-run"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.detected).toBe(true);
      expect(r.options.clientId).toBeUndefined();
    }
  });

  it("refuses the combinations it would silently drop, naming --detected", () => {
    const other: InstallOS = CURRENT_OS === "linux" ? "macos" : "linux";
    const cases: Array<[string[], string]> = [
      [["--detected", "cursor"], "--detected does not take a client argument"],
      [["--detected", "--all"], "--detected and --all are mutually exclusive"],
      [["--detected", "--list"], "--detected and --list are mutually exclusive"],
      [["--detected", "--scope", "user"], "--detected chooses each client's scope itself"],
      [["--detected", "--project-dir", "/tmp/p"], "--project-dir would be dropped"],
      // (Without --dry-run the cross-OS write refusal every install shares
      // fires first; the preview spelling is the one that reaches detection.)
      [["--detected", "--os", other, "--dry-run"], `cannot honor --os ${other}`],
    ];
    for (const [argv, msg] of cases) {
      const r = parseInstallArgs(argv);
      expect(r.ok, argv.join(" ")).toBe(false);
      if (!r.ok) expect(r.error, argv.join(" ")).toContain(msg);
    }
  });

  it("is in the usage, next to --all", () => {
    expect(INSTALL_USAGE).toContain("yaw-mcp install --detected");
  });
});

describe("detectClients -- the detection behind install --list", () => {
  it("returns the clients that have a config file, each once, in table order", async () => {
    writeCursor({ mcpServers: {} });
    writeFileSync(claudePath(), "{}");
    const found = await detectClients({ os: "linux", home: synthHome, cwd: synthCwd });
    expect(found.clientIds).toEqual(["claude-code", "cursor"]);
    expect(found.probes.length).toBeGreaterThan(2);
  });

  it("counts a project-scope file in the current directory as detecting its client", async () => {
    mkdirSync(join(synthCwd, ".cursor"), { recursive: true });
    writeFileSync(join(synthCwd, ".cursor", "mcp.json"), "{}");
    const found = await detectClients({ os: "linux", home: synthHome, cwd: synthCwd });
    expect(found.clientIds).toEqual(["cursor"]);
  });

  it("finds nothing on a machine with no client config", async () => {
    expect((await detectClients({ os: "linux", home: synthHome, cwd: synthCwd })).clientIds).toEqual([]);
  });
});

describe("runInstall -- --detected", () => {
  it("wires in the detected clients only, and creates no config for the rest", async () => {
    writeCursor({ mcpServers: { fs: { command: "npx", args: ["-y", "fs-mcp"] } } });
    const { result, out } = await install({ detected: true });
    expect(result.exitCode).toBe(0);
    expect(out).toContain("Installing into 1 client...");
    expect(out).toContain("-- cursor (user) --");
    expect(out).toContain("Done: 1/1 client installed successfully.");
    const cursor = JSON.parse(readFileSync(cursorPath(), "utf8")) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(cursor.mcpServers).sort()).toEqual(["fs", "mcp"]);
    // --all would have created this one.
    expect(existsSync(claudePath())).toBe(false);
    expect(result.clients).toEqual([{ clientId: "cursor", scope: "user", exitCode: 0 }]);
  });

  it("installs at the USER scope of a client detected through a project file", async () => {
    mkdirSync(join(synthCwd, ".cursor"), { recursive: true });
    const projectFile = join(synthCwd, ".cursor", "mcp.json");
    writeFileSync(projectFile, "{}");
    const { result } = await install({ detected: true });
    expect(result.exitCode).toBe(0);
    expect(existsSync(cursorPath())).toBe(true);
    expect(readFileSync(projectFile, "utf8")).toBe("{}");
  });

  it("exits 1 with nothing written when no client is detected, and points at --all", async () => {
    const { result, err } = await install({ detected: true });
    expect(result.exitCode).toBe(1);
    expect(result.written).toEqual([]);
    expect(err).toContain("yaw-mcp install --detected: no clients detected on this machine");
    expect(err).toContain("`yaw-mcp install --all` pre-provisions every supported client");
    expect(existsSync(claudePath())).toBe(false);
  });

  it("writes nothing under --dry-run", async () => {
    writeCursor({ mcpServers: {} });
    const before = readFileSync(cursorPath(), "utf8");
    const { result, out } = await install({ detected: true, dryRun: true });
    expect(result.exitCode).toBe(0);
    expect(out).toContain("Dry run: previewing install into 1 client...");
    expect(readFileSync(cursorPath(), "utf8")).toBe(before);
  });

  it("names --detected, not --all, in the off-terminal collision refusal", async () => {
    writeCursor({ mcpServers: { mcp: { command: "node", args: ["something-else.js"] } } });
    const { result, err } = await install({ detected: true });
    expect(result.exitCode).toBe(2);
    expect(err).toContain("yaw-mcp install --detected: 1 client already has a differing");
    expect(err).toContain("`yaw-mcp install --detected --repair`");
    expect(err).not.toContain("install --all");
  });

  it("refuses --detected beside --all or --list for a direct caller too", async () => {
    const both = await install({ detected: true, all: true });
    expect(both.result.exitCode).toBe(2);
    expect(both.err).toContain("--detected and --all are mutually exclusive");
    const list = await install({ detected: true, listOnly: true });
    expect(list.result.exitCode).toBe(2);
    expect(list.err).toContain("--detected and --list are mutually exclusive");
  });

  it("leaves --all planning from the OS table, detection or not", async () => {
    const { result, out } = await install({ all: true, dryRun: true });
    expect(result.exitCode).toBe(0);
    expect(out).not.toContain("previewing install into 0 clients");
    expect(out).toContain("-- claude-code (user) --");
  });
});
