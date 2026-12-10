// Tool-surface pinning on the two CLI report surfaces: `yaw-mcp status` (a
// per-server flag) and `yaw-mcp doctor` (an informational section). Both are
// warn mode -- neither may move its command's exit code or `ok`.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../doctor-cmd.js";
import { BUNDLES_FILENAME, loadLocalBundles } from "../local-bundles.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { collectStatus, runStatus } from "../status-cmd.js";
import { computeToolSurface, observeToolSurface, TOOL_PINS_FILENAME, toolPinConfigKey } from "../tool-pins.js";

/** probeOam's answer when oam is not installed: keeps the real probe (a spawn
 *  of `oam --version`) out of the suite. */
const oamNotInstalled = () => ({
  bin: null,
  binPath: null,
  version: null,
  belowMin: false,
  failure: null,
  failureDetail: null,
});

const surface = (...names: string[]) =>
  computeToolSurface(names.map((name) => ({ name, description: name, inputSchema: { type: "object" } })));

let home: string;
let cwd: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-pins-surfaces-"));
  cwd = mkdtempSync(join(home, "cwd-"));
  mkdirSync(join(home, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(
    join(home, CONFIG_DIRNAME, BUNDLES_FILENAME),
    JSON.stringify({
      version: 1,
      servers: [
        { namespace: "gh", name: "GitHub", command: "npx", args: ["-y", "@x/gh@1.0.0"] },
        { namespace: "db", name: "Database", command: "npx", args: ["-y", "@x/db@1.0.0"] },
      ],
    }),
  );
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** The key a session would pin `namespace` under: from the entry as the
 *  LOADER produces it, which is what status, doctor and the server all hash. */
async function keyOf(namespace: string): Promise<string> {
  const loaded = await loadLocalBundles({ home, cwd, env: {} });
  const entry = loaded.config?.servers.find((s) => s.namespace === namespace);
  if (!entry) throw new Error(`fixture has no ${namespace}`);
  return toolPinConfigKey(entry);
}

/** gh: pinned then changed. db: pinned and unchanged. */
async function recordGhChange(): Promise<void> {
  await observeToolSurface("gh", await keyOf("gh"), surface("a", "b"), { home });
  await observeToolSurface("gh", await keyOf("gh"), surface("a", "c", "d"), { home });
  await observeToolSurface("db", await keyOf("db"), surface("q"), { home });
}

async function doctor(args: { json?: boolean; env?: NodeJS.ProcessEnv } = {}) {
  let out = "";
  let err = "";
  const r = await runDoctor({
    cwd,
    home,
    env: args.env ?? {},
    os: "linux",
    json: args.json,
    out: (s: string) => {
      out += s;
    },
    err: (s: string) => {
      err += s;
    },
    oamProbe: oamNotInstalled,
    skipRegistryCheck: true,
  });
  return { exitCode: r.exitCode, out, err };
}

describe("yaw-mcp status", () => {
  it("reports toolsChanged false everywhere when nothing is pinned or changed", async () => {
    const payload = await collectStatus({ home, cwd, env: {} });
    expect(payload.servers.map((s) => [s.namespace, s.toolsChanged])).toEqual([
      ["gh", false],
      ["db", false],
    ]);
  });

  it("flags the changed server only, without moving `ok`", async () => {
    await recordGhChange();
    const payload = await collectStatus({ home, cwd, env: {} });
    expect(payload.ok).toBe(true);
    expect(payload.servers.find((s) => s.namespace === "gh")?.toolsChanged).toBe(true);
    expect(payload.servers.find((s) => s.namespace === "db")?.toolsChanged).toBe(false);
  });

  it("does not flag a change recorded under a different launch config", async () => {
    await observeToolSurface("gh", "0000000000000000", surface("a"), { home });
    await observeToolSurface("gh", "0000000000000000", surface("b"), { home });
    const payload = await collectStatus({ home, cwd, env: {} });
    expect(payload.servers.find((s) => s.namespace === "gh")?.toolsChanged).toBe(false);
  });

  it("marks the row and prints a legend in text mode, exit 0", async () => {
    await recordGhChange();
    let out = "";
    const r = await runStatus({ home, cwd, env: {}, out: (s) => (out += s), err: () => {} });
    expect(r.exitCode).toBe(0);
    const lines = out.split("\n");
    expect(lines.find((l) => l.startsWith("gh "))).toMatch(/active !tools/);
    expect(lines.find((l) => l.startsWith("db "))).not.toMatch(/!tools/);
    expect(out).toContain("!tools: tool surface changed since it was pinned (not blocked)");
  });

  it("prints no legend when no row carries the mark, and still writes nothing", async () => {
    await observeToolSurface("gh", await keyOf("gh"), surface("a"), { home });
    const before = readdirSync(join(home, CONFIG_DIRNAME)).sort();
    let out = "";
    await runStatus({ home, cwd, env: {}, out: (s) => (out += s), err: () => {} });
    expect(out).not.toContain("!tools");
    expect(readdirSync(join(home, CONFIG_DIRNAME)).sort()).toEqual(before);
    expect(before).toContain(TOOL_PINS_FILENAME);
  });
});

describe("yaw-mcp doctor", () => {
  it("prints no TOOL SURFACE section while every server matches its pin", async () => {
    await observeToolSurface("gh", await keyOf("gh"), surface("a"), { home });
    const baseline = await doctor();
    expect(baseline.out).not.toContain("TOOL SURFACE");
  });

  it("reports a changed server as information: same exit code, not a warning", async () => {
    const baseline = await doctor();
    await recordGhChange();
    const r = await doctor();

    expect(r.out).toContain("TOOL SURFACE (changed since pinned)");
    expect(r.out).toContain(
      "  ! gh: tool surface changed since it was pinned (+2 added, -1 removed, ~0 changed) -- review with `yaw-mcp trust tools gh`",
    );
    expect(r.out).not.toMatch(/! db: tool surface/);
    // Warn mode: the verdict is whatever it was without the change.
    expect(r.exitCode).toBe(baseline.exitCode);
    expect(r.err).toBe(baseline.err);
    expect(r.err).not.toContain("tool surface");
  });

  it("carries the same facts under --json, outside `warnings`", async () => {
    const baseline = JSON.parse((await doctor({ json: true })).out);
    expect(baseline.toolPins).toEqual({
      enabled: true,
      path: join(home, CONFIG_DIRNAME, TOOL_PINS_FILENAME),
      changed: [],
    });

    await recordGhChange();
    const r = await doctor({ json: true });
    const doc = JSON.parse(r.out);
    expect(doc.toolPins.changed).toEqual([{ namespace: "gh", added: 2, removed: 1, changed: 0 }]);
    expect(doc.warnings).toEqual(baseline.warnings);
    expect(doc.diagnosis.exitCode).toBe(baseline.diagnosis.exitCode);
    expect(r.exitCode).toBe(baseline.diagnosis.exitCode);
  });

  it("lists the opt-out in ENVIRONMENT and says when it is off", async () => {
    await recordGhChange();
    const on = await doctor();
    expect(on.out).toMatch(/YAW_MCP_TOOL_PINS\s+\(not set -- default on\)/);
    const off = await doctor({ env: { YAW_MCP_TOOL_PINS: "0" } });
    expect(off.out).toMatch(/YAW_MCP_TOOL_PINS\s+0\n/);
    expect(off.out).toContain("YAW_MCP_TOOL_PINS is off, so sessions no longer record or report changes.");
    expect(JSON.parse((await doctor({ json: true, env: { YAW_MCP_TOOL_PINS: "0" } })).out).toolPins.enabled).toBe(
      false,
    );
  });
});
