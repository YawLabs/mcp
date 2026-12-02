// Coverage gaps on the upstream spawn path: what rewriteNpmToManagedNode logs
// when an npx flag keeps a server off the managed tree, and which wording
// defaultRuntime warns with while bundles.json is unparseable. (How
// connectToUpstream hands a Windows "Path" to the stdio transport is in
// upstream.test.ts's "child env case folding" describe.)
//
// LOG_LEVEL is raised BEFORE the dynamic imports below, for the reason
// oam-spawn-probe-log.test.ts gives: a static import would build the logger
// during hoisting, before any statement in the file runs.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const priorLogLevel = process.env.LOG_LEVEL;
process.env.LOG_LEVEL = "debug";

const { rewriteNpmToManagedNode } = await import("../oam-spawn.js");
const { defaultRuntime, resetDefaultRuntimeCache } = await import("../default-runtime.js");
const { localBundlesPath } = await import("../local-bundles.js");
const { CONFIG_DIRNAME } = await import("../paths.js");

// vitest gives each FILE a fresh module registry, not a fresh process.env.
afterAll(() => {
  if (priorLogLevel === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = priorLogLevel;
});

/** Every log line written to stderr while `fn` runs, parsed. */
async function captureLines(fn: () => unknown): Promise<Array<Record<string, unknown>>> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown): boolean => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    await fn();
  } finally {
    spy.mockRestore();
  }
  return chunks
    .join("")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("rewriteNpmToManagedNode flag diagnostic", () => {
  it("names the flag and the argv length, never the argv, when an npx flag keeps a server off the managed tree", async () => {
    // The managed-tree sibling of rewriteForOam's redaction rule: everything
    // after the flag belongs to the server, and a server's args are where a
    // token rides. Debug logs are what support asks users to send in.
    const args = ["-y", "--package=some-mcp", "some-mcp", "--token", "hunter2-not-for-logs"];
    let result: { command: string; args: string[] } | undefined;
    const lines = await captureLines(() => {
      result = rewriteNpmToManagedNode("npx", args, {
        nodeBin: "/usr/bin/node",
        resolveEntry: () => "/pkgs/some-mcp/index.js",
      });
    });

    expect(result).toEqual({ command: "npx", args });

    const notes = lines.filter((l) =>
      String(l.msg ?? "").includes("carries flags yaw-mcp does not parse; staying on npx instead of the managed tree"),
    );
    expect(notes, "exactly one stay-on-npx line for the managed tree").toHaveLength(1);
    const note = notes[0];
    expect(note.level).toBe("debug");
    expect(note.flag).toBe("--package=some-mcp");
    expect(note.argc).toBe(5);
    expect(JSON.stringify(note)).not.toContain("hunter2-not-for-logs");
    // Nothing else logged in that call may carry the token either.
    expect(JSON.stringify(lines)).not.toContain("hunter2-not-for-logs");
  });
});

describe("defaultRuntime degraded-read warn wording", () => {
  let synthHome: string;
  let synthCwd: string;

  beforeEach(() => {
    // synthCwd inside synthHome so the project walk stops at the synthetic
    // home (default-runtime.test.ts's isolation).
    synthHome = mkdtempSync(join(tmpdir(), "yaw-mcp-defrt-gap-"));
    synthCwd = mkdtempSync(join(synthHome, "cwd-"));
    resetDefaultRuntimeCache();
    delete process.env.YAW_MCP_DEFAULT_RUNTIME;
  });

  afterEach(() => {
    rmSync(synthHome, { recursive: true, force: true });
    resetDefaultRuntimeCache();
    delete process.env.YAW_MCP_DEFAULT_RUNTIME;
  });

  function bundlesFile(): string {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    return localBundlesPath(join(synthHome, CONFIG_DIRNAME));
  }

  function degradedWarns(lines: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    return lines.filter((l) => String(l.msg ?? "").includes("could not be read for the default runtime"));
  }

  it("names the kept value when a usable read came first", async () => {
    const file = bundlesFile();
    writeFileSync(file, JSON.stringify({ version: 1, servers: [], defaultRuntime: "node" }));
    const opts = { cwd: synthCwd, home: synthHome, now: () => 1_000 };
    expect(await defaultRuntime(opts)).toBe("node");

    writeFileSync(file, '{ "version": 1, "servers": [], "defaultRuntime": "node"');
    let answer: unknown;
    const lines = await captureLines(async () => {
      answer = await defaultRuntime(opts);
    });

    expect(answer).toBe("node");
    const warns = degradedWarns(lines);
    expect(warns).toHaveLength(1);
    expect(warns[0].level).toBe("warn");
    expect(String(warns[0].msg)).toContain('keeping the last value read ("node")');
    expect(String(warns[0].msg)).not.toContain("using the fallback");
  });

  it("says the fallback is in use when no usable read ever happened", async () => {
    const file = bundlesFile();
    writeFileSync(file, '{ "version": 1, "servers": [], "defaultRuntime": "node"');
    let answer: unknown;
    const lines = await captureLines(async () => {
      answer = await defaultRuntime({ cwd: synthCwd, home: synthHome, now: () => 1_000 });
    });

    expect(answer).toBeNull();
    const warns = degradedWarns(lines);
    expect(warns).toHaveLength(1);
    expect(warns[0].level).toBe("warn");
    expect(String(warns[0].msg)).toContain("using the fallback until the file changes");
    expect(String(warns[0].msg)).not.toContain("keeping the last value read");
  });
});
