// `yaw-mcp set <server> headers.NAME=<value>` and `headers.NAME --secret` --
// the remote-server mirror of env.KEY. Until this existed a remote server's
// credential could only be moved into the vault by storing it with `secrets
// set` and then hand-editing "headers" in bundles.json. These tests pin that
// one header is edited (the rest keep their bytes), that the validation is
// `add --header`'s, that a local entry is refused, and that the --secret form
// stores only the token and keeps the auth scheme in the entry.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseSetArgs, runSet, SET_USAGE, type SetCommandOptions } from "../local-set-cmd.js";
import { runSecrets } from "../secrets-cmd.js";
import { lock } from "../secrets-vault.js";

// See local-set-secret.test.ts: a vault created at a fake terminal must not
// wait on a recovery-code confirmation nobody scripted.
let savedAiAgent: string | undefined;
beforeAll(() => {
  savedAiAgent = process.env.AI_AGENT;
  process.env.AI_AGENT = "local-set-headers.test";
});
afterAll(() => {
  if (savedAiAgent === undefined) delete process.env.AI_AGENT;
  else process.env.AI_AGENT = savedAiAgent;
});

const PASS = "correct-horse-battery";
const TOKEN = "lin_api_new_value_123";

let synthHome: string;

beforeEach(() => {
  lock();
  synthHome = mkdtempSync(join(tmpdir(), "yaw-mcp-set-headers-"));
  mkdirSync(join(synthHome, ".yaw-mcp"), { recursive: true });
  writeFileSync(bundlesPath(), SAMPLE);
});

afterEach(() => {
  lock();
  rmSync(synthHome, { recursive: true, force: true });
});

const bundlesPath = (): string => join(synthHome, ".yaw-mcp", "bundles.json");

const SAMPLE = `{
  // my servers -- keep this comment
  "version": 1,
  "servers": [
    { "namespace": "gh", "name": "GitHub", "command": "npx", "args": ["-y", "gh-mcp"], "env": { "OTHER": "o" } },
    { "namespace": "linear", "name": "Linear", "type": "remote", "url": "https://example.test/mcp", "headers": { "Authorization": "Bearer plain-token", "X-Team": "eng" } },
    { "namespace": "bare", "name": "Bare", "type": "remote", "url": "https://bare.test/mcp" },
    { "namespace": "odd", "name": "Odd", "type": "remote", "url": "https://odd.test/mcp", "headers": "oops" }
  ]
}
`;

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

function headersOf(ns: string): Record<string, unknown> | undefined {
  const parsed = JSON.parse(readFileSync(bundlesPath(), "utf8").replace(/^\s*\/\/.*$/gm, "")) as {
    servers: Array<Record<string, unknown>>;
  };
  return parsed.servers.find((s) => s.namespace === ns)?.headers as Record<string, unknown> | undefined;
}

async function set(
  target: string,
  assignments: string[],
  extra: Partial<SetCommandOptions> = {},
): Promise<{ exitCode: number; out: string; err: string }> {
  const c = capture();
  const r = await runSet({
    target,
    assignments,
    home: synthHome,
    cwd: synthHome,
    env: { AI_AGENT: "local-set-headers.test" },
    isTTY: false,
    out: c.out,
    err: c.err,
    ...extra,
  });
  return { exitCode: r.exitCode, out: c.text(), err: c.errText() };
}

function pipedIo(value: string): SetCommandOptions["io"] {
  const stdin = new PassThrough();
  stdin.end(value);
  return { stdin, stdout: new PassThrough() };
}

async function secretSet(
  target: string,
  assignment: string,
  extra: Partial<SetCommandOptions> = {},
): Promise<{ exitCode: number; out: string; err: string }> {
  return set(target, [assignment], { secret: true, passphrase: PASS, io: pipedIo(`${TOKEN}\n`), ...extra });
}

async function readBack(name: string): Promise<string | undefined> {
  lock();
  const out: string[] = [];
  const r = await runSecrets(
    { action: "get", name, passphrase: PASS, home: synthHome, json: true },
    { out: (s) => out.push(s), err: () => {} },
  );
  lock();
  if (r.exitCode !== 0) return undefined;
  return JSON.parse(out.join("").trim()).value as string;
}

describe("parseSetArgs -- headers.NAME", () => {
  it("accepts headers.NAME=value, and a bare headers.NAME with --secret and --scheme", () => {
    const plain = parseSetArgs(["linear", "headers.X-Team=platform"]);
    expect(plain.ok).toBe(true);
    const secret = parseSetArgs(["linear", "headers.Authorization", "--secret", "--scheme", "Bearer"]);
    expect(secret.ok).toBe(true);
    if (secret.ok) {
      expect(secret.options.secret).toBe(true);
      expect(secret.options.scheme).toBe("Bearer");
    }
  });

  it("refuses the malformed --secret / --scheme shapes before any prompt", () => {
    const cases: Array<[string[], string]> = [
      [["linear", "headers.Authorization=tok", "--secret"], "never from the command line"],
      [["linear", "headers.Bad Name", "--secret"], "not a valid HTTP header name"],
      [["linear", "headers.Mcp-Session-Id", "--secret"], "set by the MCP transport"],
      [["linear", "headers.Authorization", "--scheme", "Bearer"], "--scheme only applies with headers.NAME --secret"],
      [["gh", "env.TOKEN", "--secret", "--scheme", "Bearer"], "an env value has no auth scheme"],
      [["linear", "headers.Authorization", "--secret", "--scheme", "two words"], "invalid --scheme"],
      [["linear", "headers.Authorization", "--secret", "--scheme"], "--scheme requires a word"],
    ];
    for (const [argv, msg] of cases) {
      const r = parseSetArgs(argv);
      expect(r.ok, argv.join(" ")).toBe(false);
      if (!r.ok) expect(r.error, argv.join(" ")).toContain(msg);
    }
  });

  it("documents the header keys and the flag", () => {
    expect(SET_USAGE).toContain("headers.NAME=<value>");
    expect(SET_USAGE).toContain("headers.NAME --secret");
    expect(SET_USAGE).toContain("--scheme WORD");
  });
});

describe("runSet -- headers.NAME=<value>", () => {
  it("adds one header and leaves the others, and the comment, alone", async () => {
    const r = await set("linear", ["headers.X-Trace=on"]);
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain("headers.X-Trace: set (value not shown)");
    expect(headersOf("linear")).toEqual({ Authorization: "Bearer plain-token", "X-Team": "eng", "X-Trace": "on" });
    expect(readFileSync(bundlesPath(), "utf8")).toContain("// my servers -- keep this comment");
  });

  it("creates the headers map on a remote entry that has none", async () => {
    const r = await set("bare", ["headers.X-Api-Key=k1"]);
    expect(r.exitCode).toBe(0);
    expect(headersOf("bare")).toEqual({ "X-Api-Key": "k1" });
  });

  it("never prints a header value, in prose or JSON", async () => {
    const prose = await set("linear", ["headers.X-Trace=very-visible-value"]);
    expect(prose.out + prose.err).not.toContain("very-visible-value");
    const json = await set("linear", ["headers.X-Other=another-visible-value"], { json: true });
    expect(json.out + json.err).not.toContain("another-visible-value");
    const doc = JSON.parse(json.out.trim()) as { ok: boolean; changes: Array<Record<string, unknown>> };
    expect(doc.ok).toBe(true);
    expect(doc.changes).toEqual([{ field: "headers", key: "X-Other", action: "set" }]);
  });

  it("refuses to overwrite or clear a stored header off a TTY without --force", async () => {
    const over = await set("linear", ["headers.X-Team=platform"]);
    expect(over.exitCode).toBe(2);
    expect(over.err).toContain("refusing to overwrite headers.X-Team");
    expect(headersOf("linear")?.["X-Team"]).toBe("eng");

    const clear = await set("linear", ["headers.X-Team="]);
    expect(clear.exitCode).toBe(2);
    expect(clear.err).toContain("refusing to clear headers.X-Team");
  });

  it("overwrites and clears with --force, removing the map with its last key", async () => {
    const over = await set("linear", ["headers.X-Team=platform"], { force: true });
    expect(over.exitCode).toBe(0);
    expect(headersOf("linear")?.["X-Team"]).toBe("platform");

    const clear = await set("linear", ["headers.X-Team=", "headers.Authorization="], { force: true });
    expect(clear.exitCode).toBe(0);
    expect(clear.out).toContain("headers.X-Team: cleared");
    expect(headersOf("linear")).toBeUndefined();
  });

  it("asks on a TTY, and a bare Enter is NO", async () => {
    const no = await set("linear", ["headers.X-Team=platform"], { isTTY: true, promptAnswer: "" });
    expect(no.exitCode).toBe(1);
    expect(headersOf("linear")?.["X-Team"]).toBe("eng");
    const yes = await set("linear", ["headers.X-Team=platform"], { isTTY: true, promptAnswer: "y" });
    expect(yes.exitCode).toBe(0);
    expect(headersOf("linear")?.["X-Team"]).toBe("platform");
  });

  it("matches the stored name without regard to case, so no second key appears", async () => {
    const r = await set("linear", ["headers.x-team=platform"], { force: true });
    expect(r.exitCode).toBe(0);
    expect(headersOf("linear")).toEqual({ Authorization: "Bearer plain-token", "X-Team": "platform" });
  });

  it("refuses a header on a LOCAL server, pointing at env.KEY", async () => {
    const r = await set("gh", ["headers.Authorization=x"]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain('"gh" is a local (stdio) server, so headers.Authorization would never be sent');
    expect(r.err).toContain("yaw-mcp set gh env.KEY=<value>");
    expect(readFileSync(bundlesPath(), "utf8")).toBe(SAMPLE);
  });

  it("points an env.KEY on a REMOTE server at headers.NAME", async () => {
    const r = await set("linear", ["env.TOKEN=x"]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("yaw-mcp set linear headers.NAME=<value>");
    expect(r.err).toContain("headers.NAME --secret");
  });

  it("refuses an invalid or reserved name and a control byte in the value (exit 2, nothing written)", async () => {
    const cases: Array<[string, string]> = [
      ["headers.Bad Name=x", "not a valid HTTP header name"],
      ["headers.=x", "names no header"],
      ["headers.Mcp-Protocol-Version=1", "set by the MCP transport"],
      ["headers.X-A=line1\r\nInjected: yes", "contains a newline or NUL"],
      ["headers.X-A=a\0b", "contains a newline or NUL"],
    ];
    for (const [assignment, msg] of cases) {
      const r = await set("linear", [assignment]);
      expect(r.exitCode, assignment).toBe(2);
      expect(r.err, assignment).toContain(msg);
    }
    expect(readFileSync(bundlesPath(), "utf8")).toBe(SAMPLE);
  });

  it("names a headers field that is not a map instead of throwing", async () => {
    const r = await set("odd", ["headers.X-A=1"]);
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain('has a "headers" that is a string');
  });
});

describe("runSet -- headers.NAME --secret", () => {
  it("stores the token alone and keeps the stored Bearer scheme in the entry", async () => {
    const r = await secretSet("linear", "headers.Authorization", { force: true });
    expect(r.exitCode).toBe(0);
    expect(headersOf("linear")?.Authorization).toBe("Bearer ${secret:linear_authorization}");
    expect(await readBack("linear_authorization")).toBe(TOKEN);
    expect(r.out).toContain('set headers.Authorization to Bearer ${secret:linear_authorization} on "linear"');
    expect(r.out + r.err).not.toContain(TOKEN);
    expect(r.out + r.err).not.toContain("plain-token");
  });

  it("writes the bare reference for a header with no scheme", async () => {
    const r = await secretSet("bare", "headers.X-Api-Key");
    expect(r.exitCode).toBe(0);
    expect(headersOf("bare")).toEqual({ "X-Api-Key": "${secret:bare_x-api-key}" });
    expect(await readBack("bare_x-api-key")).toBe(TOKEN);
  });

  it("honours --scheme and --secret-name", async () => {
    const r = await secretSet("bare", "headers.Authorization", { scheme: "Token", secretName: "bare_tok" });
    expect(r.exitCode).toBe(0);
    expect(headersOf("bare")).toEqual({ Authorization: "Token ${secret:bare_tok}" });
  });

  it("rotates the entry a header already references, scheme and all", async () => {
    await secretSet("linear", "headers.Authorization", { force: true, secretName: "lin_tok" });
    expect(headersOf("linear")?.Authorization).toBe("Bearer ${secret:lin_tok}");
    // No --secret-name: the name is read back from behind the scheme.
    const again = await secretSet("linear", "headers.Authorization", { force: true });
    expect(again.exitCode).toBe(0);
    expect(again.out).toContain('Replaced secret "lin_tok"');
    expect(headersOf("linear")?.Authorization).toBe("Bearer ${secret:lin_tok}");
  });

  it("refuses a local server before any vault write", async () => {
    const r = await secretSet("gh", "headers.Authorization");
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain("is a local (stdio) server");
    expect(await readBack("gh_authorization")).toBeUndefined();
  });

  it("reports the header in the --json envelope, never the value", async () => {
    const r = await secretSet("bare", "headers.X-Api-Key", { json: true });
    expect(r.exitCode).toBe(0);
    const doc = JSON.parse(r.out.trim()) as {
      ok: boolean;
      changes: Array<Record<string, unknown>>;
      secret: { name: string; ref: string };
    };
    expect(doc.changes).toEqual([{ field: "headers", key: "X-Api-Key", action: "set" }]);
    expect(doc.secret.name).toBe("bare_x-api-key");
    expect(doc.secret.ref).toBe("${secret:bare_x-api-key}");
    expect(r.out + r.err).not.toContain(TOKEN);
  });
});
