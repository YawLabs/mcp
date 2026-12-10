// `yaw-mcp call` under a server's toolPolicy: the same verdict the broker
// reaches (tool-policy.ts), from a shell. The allow-list is decided before the
// spawn when it can be; read-only and the confirm tier need the tool's live
// annotations and are decided after the connect, before the tool is called.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCall } from "../call-cmd.js";
import { CONFIG_DIRNAME } from "../paths.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

const FS = { namespace: "fs", name: "Files", command: "npx", args: ["-y", "fs-mcp"] };

function makeHome(config: Record<string, unknown>): string {
  const home = mkdtempSync(join(tmpdir(), "yaw-call-policy-"));
  homes.push(home);
  mkdirSync(join(home, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(join(home, CONFIG_DIRNAME, "bundles.json"), JSON.stringify({ version: 1, servers: [FS] }));
  writeFileSync(join(home, CONFIG_DIRNAME, "config.json"), JSON.stringify(config));
  return home;
}

type Annotated = { name: string; annotations?: Record<string, unknown> };
const TOOLS: Annotated[] = [
  { name: "read", annotations: { readOnlyHint: true } },
  { name: "rm", annotations: { destructiveHint: true } },
  { name: "write" },
];

function fakeConnect(tools: Annotated[] = TOOLS) {
  const calls: string[] = [];
  const state = { connected: 0 };
  const connect = async <T>(
    config: UpstreamServerConfig,
    use: (connection: UpstreamConnection) => Promise<T>,
  ): Promise<T> => {
    state.connected++;
    return use({
      config,
      client: {
        callTool: async (req: { name: string }) => {
          calls.push(req.name);
          return { content: [{ type: "text", text: `ran ${req.name}` }] };
        },
      },
      tools: tools.map((t) => ({
        name: t.name,
        namespacedName: `${config.namespace}_${t.name}`,
        inputSchema: { type: "object" },
        ...(t.annotations ? { annotations: t.annotations } : {}),
      })),
      resources: [],
      prompts: [],
      status: "connected",
    } as unknown as UpstreamConnection);
  };
  return {
    connect,
    calls,
    get connected() {
      return state.connected;
    },
  };
}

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

async function call(home: string, tool: string, extra: Partial<Parameters<typeof runCall>[0]> = {}) {
  const fake = fakeConnect();
  const cap = capture();
  const r = await runCall({ namespace: "fs", tool, home, cwd: home, env: {}, connect: fake.connect, ...cap, ...extra });
  return { r, fake, cap };
}

describe("yaw-mcp call: allow-list", () => {
  it("refuses a tool that is not on it before anything is spawned", async () => {
    const home = makeHome({ toolPolicy: { fs: { allowTools: ["read"] } } });
    const { r, fake, cap } = await call(home, "rm");
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("allow-list");
    expect(cap.errText()).toContain("yaw-mcp policy set fs allow rm");
    expect(cap.errText()).toContain("Nothing was started.");
    expect(fake.connected).toBe(0);
  });

  it("runs a tool that is on it, by bare or namespaced name", async () => {
    const home = makeHome({ toolPolicy: { fs: { allowTools: ["read"] } } });
    for (const tool of ["read", "fs_read"]) {
      const { r, fake } = await call(home, tool);
      expect(r.exitCode).toBe(0);
      expect(fake.calls).toEqual(["read"]);
    }
  });

  it("prints one {ok:false} document for the refusal under --json", async () => {
    const home = makeHome({ toolPolicy: { fs: { allowTools: [] } } });
    const { r, cap } = await call(home, "read", { json: true });
    expect(r.exitCode).toBe(2);
    expect(JSON.parse(cap.text())).toMatchObject({ ok: false, exitCode: 2 });
  });
});

describe("yaw-mcp call: read-only", () => {
  it("refuses a write tool after the connect and before the call", async () => {
    const home = makeHome({ toolPolicy: { fs: { readOnly: true } } });
    const { r, fake, cap } = await call(home, "write");
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain('server "fs" is read-only');
    expect(cap.errText()).toContain("carries no annotations");
    expect(fake.connected).toBe(1);
    expect(fake.calls).toEqual([]);
  });

  it("runs a tool annotated readOnlyHint=true", async () => {
    const home = makeHome({ toolPolicy: { fs: { readOnly: true } } });
    const { r, fake, cap } = await call(home, "read");
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toContain("ran read");
    expect(fake.calls).toEqual(["read"]);
  });
});

describe("yaw-mcp call: confirm tier", () => {
  const config = { toolPolicy: { fs: { confirmDestructive: true } } };

  it("refuses with no terminal to ask on, naming the setting that turns the question off", async () => {
    const home = makeHome(config);
    const { r, fake, cap } = await call(home, "rm", { isTTY: false });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("requires confirmation");
    expect(cap.errText()).toContain("no terminal to ask on");
    expect(cap.errText()).toContain("yaw-mcp policy set fs confirm off");
    expect(fake.calls).toEqual([]);
  });

  it("runs the tool on a typed yes", async () => {
    const home = makeHome(config);
    for (const promptAnswer of ["y", "YES"]) {
      const { r, fake } = await call(home, "rm", { promptAnswer });
      expect(r.exitCode).toBe(0);
      expect(fake.calls).toEqual(["rm"]);
    }
  });

  it("does not run it on no, or on a bare Enter: the default is No", async () => {
    const home = makeHome(config);
    for (const promptAnswer of ["n", "", "maybe"]) {
      const { r, fake, cap } = await call(home, "rm", { promptAnswer });
      expect(r.exitCode).toBe(2);
      expect(cap.errText()).toContain("was not confirmed");
      expect(fake.calls).toEqual([]);
    }
  });

  it("cannot ask while stdin is carrying the arguments", async () => {
    const home = makeHome(config);
    const { PassThrough } = await import("node:stream");
    const stdin = new PassThrough();
    stdin.end("{}");
    const { r, fake, cap } = await call(home, "rm", { argsStdin: true, stdin, isTTY: true, promptAnswer: "y" });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("stdin is carrying the arguments");
    expect(fake.calls).toEqual([]);
  });

  it("asks nothing for a tool outside the tier", async () => {
    const home = makeHome(config);
    const { r, fake } = await call(home, "read", { isTTY: false });
    expect(r.exitCode).toBe(0);
    expect(fake.calls).toEqual(["read"]);
  });

  it("the global confirmTools list asks for an unannotated tool", async () => {
    const home = makeHome({ confirmTools: ["fs_write"] });
    const refused = await call(home, "write", { isTTY: false });
    expect(refused.r.exitCode).toBe(2);
    expect(refused.cap.errText()).toContain('"confirmTools"');
    const ran = await call(home, "write", { promptAnswer: "y" });
    expect(ran.r.exitCode).toBe(0);
  });
});
