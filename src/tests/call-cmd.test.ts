import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCallArgs, runCall } from "../call-cmd.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { TransientConnectError } from "../transient-upstream.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";
import { ActivationError, VaultPassphraseRequiredError } from "../upstream.js";

const homes: string[] = [];

afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

/** Throwaway home with a ~/.yaw-mcp/bundles.json, and optionally a config.json
 *  carrying the allow/deny lists the spawn gate reads. */
function makeHome(servers: unknown[], config?: Record<string, unknown>): string {
  const home = mkdtempSync(join(tmpdir(), "yaw-call-"));
  homes.push(home);
  mkdirSync(join(home, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(join(home, CONFIG_DIRNAME, "bundles.json"), JSON.stringify({ version: 1, servers }, null, 2));
  if (config) writeFileSync(join(home, CONFIG_DIRNAME, "config.json"), JSON.stringify(config, null, 2));
  return home;
}

/** Write ~/.yaw-mcp/grades.json -- the cache `yaw-mcp audit` fills in and the
 *  ONLY supplier of a LOCALLY MEASURED compliance grade. Deliberately not
 *  folded into makeHome: a grade in the bundles entry and a grade in this
 *  cache are two different suppliers with a precedence rule between them, and
 *  a test that cannot set them independently cannot pin that rule. */
function writeGrades(home: string, grades: Record<string, unknown>): void {
  writeFileSync(join(home, CONFIG_DIRNAME, "grades.json"), JSON.stringify(grades, null, 2));
}

/** One cache entry, carrying every field grades-cache.ts requires to validate
 *  it. A missing `score` or `gradedAt` drops the whole entry, which would make
 *  a gate test pass for the wrong reason. */
function cachedGrade(grade: string): Record<string, unknown> {
  return { grade, score: 50, gradedAt: "2026-06-11T00:00:00.000Z" };
}

const ESC = String.fromCharCode(0x1b);
const CR = String.fromCharCode(0x0d);

/** An ANSI + CR payload, built from code points so this file never carries the
 *  raw bytes itself. Erase-line then carriage return rewrites whatever the
 *  terminal has already drawn on that line, so a third-party server can
 *  overwrite yaw-mcp's own diagnostic with text of its choosing. */
const INJECTION = `safe${ESC}[31m${ESC}[2K${CR}INJECTED`;

/** Every code point DISPLAY_CONTROL_SOURCE (tty-reader.ts) neuters, minus tab
 *  and newline, which a stderr line legitimately carries. A code point scan
 *  rather than a character class so a failure names what got through. */
function rawControls(text: string): string[] {
  return [...text].filter((c) => {
    if (c === "\n" || c === "\t") return false;
    const n = c.codePointAt(0) ?? 0;
    return (
      n <= 0x1f ||
      (n >= 0x7f && n <= 0x9f) ||
      (n >= 0x200b && n <= 0x200f) ||
      n === 0x2028 ||
      n === 0x2029 ||
      (n >= 0x202a && n <= 0x202e) ||
      (n >= 0x2066 && n <= 0x2069)
    );
  });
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

/** A fake upstream that answers one tools/call. `result` is returned verbatim
 *  so a test can assert on the exact MCP envelope, isError included. */
function fakeConnect(opts: { tools?: string[]; result?: unknown; throwOnCall?: Error; connectError?: unknown }): {
  connect: NonNullable<Parameters<typeof runCall>[0]["connect"]>;
  calls: Array<{ name: string; arguments: unknown }>;
  /** The `timeout` option each tools/call was made with, in call order. */
  timeouts: Array<number | undefined>;
  connected: UpstreamServerConfig[];
  tornDown: number;
} {
  const calls: Array<{ name: string; arguments: unknown }> = [];
  const timeouts: Array<number | undefined> = [];
  const connected: UpstreamServerConfig[] = [];
  const state = { tornDown: 0 };
  const connect = async <T>(
    config: UpstreamServerConfig,
    use: (connection: UpstreamConnection) => Promise<T>,
  ): Promise<T> => {
    if (opts.connectError !== undefined) throw new TransientConnectError(config.namespace, opts.connectError);
    connected.push(config);
    const connection = {
      config,
      client: {
        callTool: async (
          req: { name: string; arguments: unknown },
          _schema?: unknown,
          options?: { timeout?: number },
        ) => {
          calls.push(req);
          timeouts.push(options?.timeout);
          if (opts.throwOnCall) throw opts.throwOnCall;
          return opts.result ?? { content: [{ type: "text", text: "ok" }] };
        },
      },
      tools: (opts.tools ?? ["search"]).map((name) => ({
        name,
        namespacedName: `${config.namespace}_${name}`,
        inputSchema: { type: "object" },
      })),
      resources: [],
      prompts: [],
      status: "connected",
    } as unknown as UpstreamConnection;
    try {
      return await use(connection);
    } finally {
      // The helper's own teardown is what the real path uses; this stands in
      // for it so a test can assert the call site never skips it.
      state.tornDown++;
    }
  };
  return {
    connect,
    calls,
    timeouts,
    connected,
    get tornDown() {
      return state.tornDown;
    },
  };
}

const GH = { namespace: "gh", name: "GitHub", command: "npx", args: ["-y", "gh-mcp"] };

describe("parseCallArgs", () => {
  it("requires a namespace and a tool", () => {
    expect(parseCallArgs([]).ok).toBe(false);
    const r = parseCallArgs(["gh"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("<tool>");
  });

  it("parses the namespace, tool and positional JSON arguments", () => {
    const r = parseCallArgs(["gh", "search", '{"q":"mcp"}']);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.namespace).toBe("gh");
      expect(r.options.tool).toBe("search");
      expect(r.options.argsJson).toBe('{"q":"mcp"}');
    }
  });

  it("accepts --args as the flag form of the positional", () => {
    const r = parseCallArgs(["gh", "search", "--args", '{"q":"mcp"}']);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.argsJson).toBe('{"q":"mcp"}');
  });

  it("refuses --args together with the positional rather than picking one", () => {
    // Two spellings of the same argument, and no reading of "which wins" is
    // obviously right -- so neither is chosen. Silently preferring one is how
    // a script sends arguments the author cannot see in the command line.
    const r = parseCallArgs(["gh", "search", '{"a":1}', "--args", '{"b":2}']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--args");
  });

  it("rejects an unknown flag instead of treating it as an argument", () => {
    const r = parseCallArgs(["gh", "search", "--wat"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--wat");
  });

  it("routes --help to stdout with exit 0", () => {
    const r = parseCallArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.help).toBe(true);
  });
});

describe("runCall -- the policy gates", () => {
  it("refuses a DISABLED server without spawning it", async () => {
    // The gate has to run BEFORE the connect, not after: connecting is
    // spawning, and a server the user switched off must not run because a
    // shell asked it to.
    const home = makeHome([{ ...GH, isActive: false }]);
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("disabled");
    expect(cap.errText()).toContain("yaw-mcp enable gh");
    expect(fake.connected).toEqual([]);
  });

  it("refuses a server the project profile blocks, without spawning it", async () => {
    const home = makeHome([GH], { blocked: ["gh"] });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, cwd: home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("not allowed");
    expect(fake.connected).toEqual([]);
  });

  it("refuses a server below the compliance floor, without spawning it", async () => {
    const home = makeHome([{ ...GH, complianceGrade: "D" }]);
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      home,
      env: { YAW_MCP_MIN_COMPLIANCE: "B" },
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("YAW_MCP_MIN_COMPLIANCE");
    expect(fake.connected).toEqual([]);
  });

  it("refuses a tool on the blockedTools deny list, without spawning it", async () => {
    // The whole reason this command shares the gate module with the broker: a
    // deny that the model cannot route around is worthless if a `yaw-mcp call`
    // in a git hook can. The wire name is `<namespace>_<tool>`, which is known
    // from the two arguments, so the refusal lands before the spawn.
    const home = makeHome([GH], { blockedTools: ["gh_search"] });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, cwd: home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("blocked");
    expect(fake.connected).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("applies a blockedTools wildcard the same way the proxy does", async () => {
    const home = makeHome([GH], { blockedTools: ["gh_*"] });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, cwd: home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(2);
    expect(fake.connected).toEqual([]);
  });

  it("denies a tool whose OWN name embeds the namespace before the spawn (#232)", async () => {
    // puppeteer's own tool is `puppeteer_navigate`, served as
    // `puppeteer_puppeteer_navigate`. With no tool list yet, the stripped
    // reading of the argument is `puppeteer_navigate`, which this deny does
    // not match; the unstripped reading does, and a denied tool must not cost
    // a spawn.
    const PUP = { ...GH, name: "Puppeteer", namespace: "puppeteer" };
    const home = makeHome([PUP], { blockedTools: ["puppeteer_puppeteer_navigate"] });
    const fake = fakeConnect({ tools: ["puppeteer_navigate"] });
    const cap = capture();
    const r = await runCall({
      namespace: "puppeteer",
      tool: "puppeteer_navigate",
      home,
      cwd: home,
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain(
      `"puppeteer_navigate" was also read as puppeteer's own tool name "puppeteer_navigate", served as "puppeteer_puppeteer_navigate", which is blocked`,
    );
    expect(cap.errText()).toContain("Nothing was started.");
    expect(fake.connected).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("names which reading matched when only the own-name reading is denied, and how to retype it", async () => {
    // The user means gh's `status` (served gh_status) and typed the served
    // name. The own-name reading gh_gh_status is denied; that reading cannot be
    // ruled out before the spawn, so the call stays refused -- but the message
    // must not claim a tool "gh_gh_status" the user never named, and must say
    // the bare name gets through.
    const home = makeHome([GH], { blockedTools: ["gh_gh_status"] });
    const fake = fakeConnect({ tools: ["status"] });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "gh_status", home, cwd: home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).not.toContain('tool "gh_gh_status" is blocked');
    expect(cap.errText()).toContain(
      `"gh_status" was also read as gh's own tool name "gh_status", served as "gh_gh_status", which is blocked`,
    );
    expect(cap.errText()).toContain(
      `If you meant the tool "status" (served as "gh_status"), pass the bare name: yaw-mcp call gh status`,
    );
    expect(fake.connected).toEqual([]);

    // The suggested retype runs.
    const retry = capture();
    const ok = await runCall({ namespace: "gh", tool: "status", home, cwd: home, connect: fake.connect, ...retry });
    expect(ok.exitCode).toBe(0);
  });

  it("denies the NAMESPACED spelling of a denied tool too", async () => {
    // `gh_search` and `search` name the same tool on `gh`, so accepting one
    // spelling and refusing the other is a deny anyone can step around by
    // retyping the argument.
    const home = makeHome([GH], { blockedTools: ["gh_search"] });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "gh_search", home, cwd: home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(2);
    expect(fake.connected).toEqual([]);
  });
});

describe("runCall -- calling", () => {
  it("calls the tool and prints its text content", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ result: { content: [{ type: "text", text: "hello\nworld" }] } });
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      argsJson: '{"q":"mcp"}',
      home,
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(fake.calls).toEqual([{ name: "search", arguments: { q: "mcp" } }]);
    // Verbatim, and with no decoration: the point of this command is that a
    // shell script can consume the answer. A banner on stdout would land in
    // the middle of whatever the caller pipes it into.
    expect(cap.text()).toBe("hello\nworld\n");
  });

  it("tears the upstream down even when the call throws", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ throwOnCall: new Error("upstream exploded") });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain("upstream exploded");
    expect(fake.tornDown).toBe(1);
  });

  it("strips the namespace prefix so both spellings of the tool work", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ tools: ["search"] });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "gh_search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(0);
    expect(fake.calls[0].name).toBe("search");
  });

  it("prefers an EXACT tool-name match over stripping the prefix", async () => {
    // A server really can expose a tool whose own name starts with the
    // namespace (`gh` + `gh_status`). Stripping blindly would call a
    // `status` that does not exist and report it missing.
    const home = makeHome([GH]);
    const fake = fakeConnect({ tools: ["gh_status"] });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "gh_status", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(0);
    expect(fake.calls[0].name).toBe("gh_status");
  });

  it("reports an unknown tool with the names the server does expose", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ tools: ["search", "create_issue"] });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "nope", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain("create_issue");
    expect(fake.calls).toEqual([]);
    expect(fake.tornDown).toBe(1);
  });

  it("exits 1 on an isError result and still prints the body", async () => {
    // An upstream error is a real answer -- the caller needs to see the text
    // that came back -- but a script must be able to tell it from success
    // without parsing, so the body goes to stdout and the code is non-zero.
    const home = makeHome([GH]);
    const fake = fakeConnect({ result: { content: [{ type: "text", text: "rate limited" }], isError: true } });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.text()).toContain("rate limited");
  });

  it("emits the raw MCP envelope under --json", async () => {
    const home = makeHome([GH]);
    const result = { content: [{ type: "text", text: "hi" }], structuredContent: { n: 1 } };
    const fake = fakeConnect({ result });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, json: true, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(cap.text())).toEqual(result);
  });

  it("says so on stderr when the answer is structuredContent only (text mode)", async () => {
    // A server with an output schema and no text mirror answers with an empty
    // `content` and a populated `structuredContent`. Printing nothing and
    // exiting 0 read as "the tool returned nothing"; the hint goes to STDERR so
    // stdout stays exactly what the tool said in text, which is nothing.
    const home = makeHome([GH]);
    const fake = fakeConnect({ result: { content: [], structuredContent: { n: 1 } } });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toBe("");
    expect(cap.errText()).toContain("[structured result only -- re-run with --json");
  });

  it("stays quiet when there is text alongside structuredContent, and when there is neither", async () => {
    const home = makeHome([GH]);
    for (const result of [
      { content: [{ type: "text", text: "hi" }], structuredContent: { n: 1 } },
      { content: [] },
      {},
    ]) {
      const fake = fakeConnect({ result });
      const cap = capture();
      await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
      expect(cap.errText()).not.toContain("structured result only");
    }
  });

  it("bounds the call with MCP_CALL_TIMEOUT from the INJECTED env, resolved per call", async () => {
    // CallCommandOptions.env promises the injected env decides; a module-load
    // read of process.env broke that promise for exactly this knob. Two calls
    // in one process with two envs must get two ceilings.
    const home = makeHome([GH]);
    const fake = fakeConnect({});
    await runCall({
      namespace: "gh",
      tool: "search",
      home,
      connect: fake.connect,
      env: { MCP_CALL_TIMEOUT: "1234" },
      ...capture(),
    });
    await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, env: {}, ...capture() });
    expect(fake.timeouts).toEqual([1234, 60_000]);
  });

  it("names a non-text content block instead of dropping it", async () => {
    // An image or an embedded resource carries no `text`, and printing nothing
    // for it would make an answer that DID arrive look like an empty one.
    const home = makeHome([GH]);
    const fake = fakeConnect({ result: { content: [{ type: "image", data: "...", mimeType: "image/png" }] } });
    const cap = capture();
    await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(cap.text()).toContain("image");
    expect(cap.text()).toContain("--json");
  });
});

describe("runCall -- arguments", () => {
  it("defaults to an empty argument object", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({});
    await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...capture() });
    expect(fake.calls[0].arguments).toEqual({});
  });

  it("refuses malformed JSON before spawning anything", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      argsJson: "{oops",
      home,
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("JSON");
    expect(fake.connected).toEqual([]);
  });

  it("refuses JSON that is not an OBJECT", async () => {
    // MCP `arguments` is an object. A bare array or string would be handed
    // straight to the upstream, which rejects it with a schema error that
    // names neither the file nor the flag the user typed.
    const home = makeHome([GH]);
    const fake = fakeConnect({});
    for (const bad of ["[1,2]", '"text"', "42", "null"]) {
      const cap = capture();
      const r = await runCall({ namespace: "gh", tool: "search", argsJson: bad, home, connect: fake.connect, ...cap });
      expect(r.exitCode, bad).toBe(2);
      expect(cap.errText(), bad).toContain("object");
    }
    expect(fake.connected).toEqual([]);
  });

  it("reads the argument object from stdin under --args-stdin", async () => {
    // Shell quoting of a JSON object is the reason this exists: `--args
    // '{"body":"it'"'"'s fine"}'` is not something to ask anyone to type.
    const home = makeHome([GH]);
    const fake = fakeConnect({});
    const stdin = new PassThrough();
    stdin.end('{"q":"from stdin"}');
    await runCall({
      namespace: "gh",
      tool: "search",
      argsStdin: true,
      home,
      connect: fake.connect,
      stdin,
      ...capture(),
    });
    expect(fake.calls[0].arguments).toEqual({ q: "from stdin" });
  });
});

describe("runCall -- lookup failures", () => {
  it("reports an unknown namespace and points at list", async () => {
    const home = makeHome([GH]);
    const cap = capture();
    const fake = fakeConnect({});
    const r = await runCall({ namespace: "nope", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain("yaw-mcp list");
    expect(fake.connected).toEqual([]);
  });

  it("reports a connect failure as a connect failure", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ connectError: new Error("ENOENT npx") });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain("Could not connect");
    expect(cap.errText()).toContain("ENOENT npx");
  });

  it("names an unloadable bundles.json instead of calling the namespace unknown", async () => {
    // The loader answers `config: null` with the file's `path` when it settled
    // on a bundles.json it could not use. Collapsed to an empty server list,
    // that printed `no server named "gh"` -- a typo, to anyone reading it --
    // while "gh" may well be configured. `audit` already split the two.
    const home = makeHome([]);
    const file = join(home, CONFIG_DIRNAME, "bundles.json");
    writeFileSync(file, "{ not json");
    const cap = capture();
    const fake = fakeConnect({});
    const r = await runCall({ namespace: "gh", tool: "search", home, cwd: home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain(`could not load ${file}, so "gh" cannot be looked up`);
    expect(cap.errText()).not.toContain("no server named");
    expect(fake.connected).toEqual([]);
  });

  it("appends the shell's fix to a vault failure: there is no in-session prompt here", async () => {
    // The broker answers a locked vault with a prompt; a fresh shell process
    // cannot, so the message has to say how to unlock from a shell.
    const home = makeHome([GH]);
    const fake = fakeConnect({
      connectError: new VaultPassphraseRequiredError(
        "vault locked: server env references ${secret:...} but YAW_MCP_VAULT_PASSPHRASE is not set",
        "gh",
        ["GITHUB_TOKEN"],
      ),
    });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain(
      "is not set. Run `yaw-mcp secrets unlock` to unlock the vault on this device, or set YAW_MCP_VAULT_PASSPHRASE.",
    );
  });

  it("surfaces bundles.json loader warnings on stderr", async () => {
    // Same posture as `audit` and `list`: a malformed entry that the loader
    // skipped must not be reported as a missing namespace with nothing
    // explaining why.
    const home = makeHome([GH, { namespace: "BAD UPPER", command: "x" }]);
    const cap = capture();
    const fake = fakeConnect({});
    await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(cap.errText()).toContain("warning:");
  });
});

describe("runCall -- the default connect really is the transient helper", () => {
  it("uses withTransientUpstream when no seam is injected", async () => {
    // The seam above is a test hook; this pins that the SHIPPED path goes
    // through the shared connect-and-teardown helper rather than its own copy
    // of connect/call/disconnect. Without it the tests could all pass against
    // a helper nothing in production uses.
    const helper = await import("../transient-upstream.js");
    const spy = vi.spyOn(helper, "withTransientUpstream").mockRejectedValue(new TransientConnectError("gh", "stub"));
    try {
      const home = makeHome([GH]);
      const cap = capture();
      const r = await runCall({ namespace: "gh", tool: "search", home, ...cap });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(r.exitCode).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

// The compliance floor reads ONE field -- server.complianceGrade -- and
// bundles.json is not the only thing that fills it. `yaw-mcp audit` writes the
// letter it MEASURED to ~/.yaw-mcp/grades.json, and every other reader of a
// server list overlays that cache before showing or acting on a grade
// (local-add-cmd runList, server.ts hydrateComplianceGrades, status-cmd). A
// gate handed the un-overlaid list never sees an audited letter at all, so
// `list` printed GRADE F for a server `call` then spawned -- the exact hole
// this command's header says it closes. Reproduced against a built binary
// before the fix: exit 1 on a handshake timeout instead of exit 2.
describe("runCall -- the compliance floor reads the AUDIT cache", () => {
  it("refuses a server whose AUDITED grade is below the floor, with no grade in bundles.json", async () => {
    const home = makeHome([GH]);
    writeGrades(home, { gh: cachedGrade("F") });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      home,
      env: { YAW_MCP_MIN_COMPLIANCE: "B" },
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("YAW_MCP_MIN_COMPLIANCE");
    expect(cap.errText()).toContain("grade F");
    expect(fake.connected).toEqual([]);
  });

  it("lets the AUDITED grade supersede the catalog claim in bundles.json", async () => {
    // The documented precedence, stated in local-add-cmd.ts runList and
    // server.ts hydrateComplianceGrades alike: the cached letter was measured
    // against the bytes on THIS machine, the bundles one is what the catalog
    // claimed at add time. Inverted here, a server could publish an "A" and
    // buy itself a spawn the audit had already refused.
    const home = makeHome([{ ...GH, complianceGrade: "A" }]);
    writeGrades(home, { gh: cachedGrade("F") });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      home,
      env: { YAW_MCP_MIN_COMPLIANCE: "B" },
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(fake.connected).toEqual([]);
  });

  it("lets a passing AUDITED grade lift a failing catalog claim", async () => {
    // The same precedence in the other direction, which is what makes it a
    // REPLACE rather than a worst-of-both: a server the catalog called F and
    // the local audit scored A runs.
    const home = makeHome([{ ...GH, complianceGrade: "F" }]);
    writeGrades(home, { gh: cachedGrade("A") });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      home,
      env: { YAW_MCP_MIN_COMPLIANCE: "B" },
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(fake.connected).toHaveLength(1);
  });

  it("degrades to the bundles.json grade when the cache is garbage", async () => {
    // readGradesCache answers {} for a file it cannot parse, so a hand-broken
    // cache must leave the config letter standing rather than blanking it --
    // blanking would make an ungraded server, and ungraded passes every floor.
    const home = makeHome([{ ...GH, complianceGrade: "F" }]);
    writeFileSync(join(home, CONFIG_DIRNAME, "grades.json"), "{ not json");
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      home,
      env: { YAW_MCP_MIN_COMPLIANCE: "B" },
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(fake.connected).toEqual([]);
  });

  it("does not read an Object.prototype key as a cache hit", async () => {
    // NAMESPACE_RE is lowercase `[a-z][a-z0-9_]{0,29}`, which admits
    // `constructor` (and `tostring`, and `valueof`). A bare `grades[ns]`
    // answers Object.prototype's member for those -- truthy, so the overlay
    // fires and writes `complianceGrade: undefined` OVER the config's F.
    // Ungraded passes every floor, so the un-own-checked read turns a refusal
    // into a spawn.
    const home = makeHome([{ ...GH, namespace: "constructor", complianceGrade: "F" }]);
    writeGrades(home, { gh: cachedGrade("A") });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({
      namespace: "constructor",
      tool: "search",
      home,
      env: { YAW_MCP_MIN_COMPLIANCE: "B" },
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("grade F");
    expect(fake.connected).toEqual([]);
  });
});

// The file header's contract: stdout is the tool's bytes verbatim, and
// everything yaw-mcp writes ITSELF goes to stderr with its control bytes
// neutered. Tool names, tool-call failures and a spawn's stderr tail are all
// third-party text, so an upstream that names a tool with an erase-line
// escape could rewrite the line yaw-mcp had just drawn. Reproduced against a
// built binary before the fix, on both the not-found diagnostic and the
// tool-call failure.
describe("runCall -- upstream text cannot inject control bytes into stderr", () => {
  it("escapes an upstream tool name in the not-found diagnostic", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ tools: ["boom", INJECTION] });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "nosuch", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    // Still legible -- the payload's printable text survives, only the bytes
    // the terminal would ACT on are quoted.
    expect(cap.errText()).toContain("INJECTED");
    expect(rawControls(cap.errText())).toEqual([]);
  });

  it("escapes the upstream's failure message on a tool call", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ throwOnCall: new Error(`MCP error -32000: ${INJECTION}`) });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain("INJECTED");
    expect(rawControls(cap.errText())).toEqual([]);
  });

  it("escapes the spawn failure message, which carries the child's stderr tail", async () => {
    // The widest of the three: connectToUpstream puts the child's own stderr
    // into the ActivationError message, so ANY server that fails to boot gets
    // to write bytes onto this line.
    const home = makeHome([GH]);
    const fake = fakeConnect({ connectError: new Error(`failed to start. stderr: ${INJECTION}`) });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain("INJECTED");
    expect(rawControls(cap.errText())).toEqual([]);
  });

  it("words a connect failure's config pointer for a shell, not for an MCP session", async () => {
    // ActivationError.message ends in the broker's remediation ("activate it
    // again ... on the next mcp_connect_* call"); a one-shot CLI has neither,
    // so the line is rebuilt from the pointer's two halves.
    const home = makeHome([GH]);
    const pointer = { summary: 'Failed to start "gh": spawn nope ENOENT', fix: 'Fix "gh" in the bundles.json' };
    const brokerMessage = `${pointer.summary} -> ${pointer.fix}, then activate it again -- picked up on the next mcp_connect_* call.`;
    const fake = fakeConnect({
      connectError: new ActivationError(brokerMessage, "spawn_failure", undefined, undefined, pointer),
    });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain(
      `yaw-mcp call: Could not connect to "gh": ${pointer.summary} -> ${pointer.fix}, then run the command again.`,
    );
    expect(cap.errText()).not.toContain("activate it again");
    expect(cap.errText()).not.toContain("mcp_connect_");
  });

  it("prints a pointer-less connect failure's own message unchanged", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ connectError: new Error("vault locked: set YAW_MCP_VAULT_PASSPHRASE") });
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toContain(
      'yaw-mcp call: Could not connect to "gh": vault locked: set YAW_MCP_VAULT_PASSPHRASE',
    );
  });

  it("escapes the unstripped tool name in the pre-spawn deny", async () => {
    // A tool whose OWN name embeds the namespace, the same shape the
    // puppeteer test above uses: the deny matches the unstripped reading of
    // the argument. The deny is a WILDCARD because TOOL_ENTRY_RE
    // (config-loader.ts) drops a blockedTools entry carrying control bytes,
    // so a literal one could never match; a prefix deny still matches, and
    // the name it prints carries the argument's bytes.
    const home = makeHome([GH], { blockedTools: ["gh_gh_*"] });
    const fake = fakeConnect({ tools: [`gh_${INJECTION}`] });
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: `gh_${INJECTION}`,
      home,
      cwd: home,
      connect: fake.connect,
      ...cap,
    });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toContain("blocked");
    expect(rawControls(cap.errText())).toEqual([]);
  });

  it("escapes the tool argument in the pre-spawn deny", async () => {
    // Not upstream text, but not the user's own typing either: the header
    // sells this command to "an agent loop that is not MCP-shaped", so the
    // tool argument can be model- or attacker-derived.
    const home = makeHome([GH], { blockedTools: ["gh_*"] });
    const fake = fakeConnect({});
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: INJECTION, home, cwd: home, connect: fake.connect, ...cap });
    expect(r.exitCode).toBe(2);
    expect(fake.connected).toEqual([]);
    expect(rawControls(cap.errText())).toEqual([]);
  });
});

// `yaw-mcp call ... | head -1` is the NORMAL case for a command built for
// scripts and hooks, and an unguarded process.stdout turns it into an
// unhandled EPIPE 'error' event: raw Node stack, exit 1 (the code documented
// for "the tool answered with an error"), and the process dying mid-await so
// transient-upstream's `finally` never runs and the child is orphaned.
// Reproduced against a built binary: piped, "Disconnected from upstream" was
// logged zero times; unpiped, once.
describe("runCall -- an early-exiting stdout consumer", () => {
  it("guards the real process.stdout it writes to, and still tears the upstream down", async () => {
    const home = makeHome([GH]);
    const fake = fakeConnect({ result: { content: [{ type: "text", text: "one" }] } });
    const written: string[] = [];
    const stub = new EventEmitter() as unknown as NodeJS.WriteStream;
    (stub as unknown as { write: (s: string) => boolean }).write = (s: string): boolean => {
      written.push(s);
      // The real pipe shape: the write returns, the error lands a tick later.
      if (written.length === 1) {
        setImmediate(() =>
          stub.emit("error", Object.assign(new Error("EPIPE: broken pipe, write"), { code: "EPIPE" })),
        );
      }
      return true;
    };
    const realStdout = Object.getOwnPropertyDescriptor(process, "stdout") as PropertyDescriptor;
    Object.defineProperty(process, "stdout", { value: stub, configurable: true });
    try {
      // No `out` seam: the point is the writer runCall builds for ITSELF.
      const r = await runCall({ namespace: "gh", tool: "search", home, connect: fake.connect, err: () => {} });
      // Armed before the first write, or the deferred emit below is an
      // unhandled 'error' -- which is the process going down.
      expect(stub.listenerCount("error")).toBe(1);
      expect(r.exitCode).toBe(0);
      expect(fake.tornDown).toBe(1);
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      Object.defineProperty(process, "stdout", realStdout);
    }
  });
});

// Every --json failure of `call` leaves ONE {ok:false,error,exitCode}
// document on stdout, pretty-printed like `add`'s and index.ts's argv-error
// one. Until this changed, runCall's own failures were stderr-only under
// --json, so a script parsing stdout read zero bytes for "it failed".
describe("runCall --json failures print one {ok:false} document [J-json]", () => {
  type Doc = { ok: boolean; error: string; exitCode: number };

  async function callJson(
    opts: Partial<Parameters<typeof runCall>[0]>,
    fake: ReturnType<typeof fakeConnect> = fakeConnect({}),
  ): Promise<{ exitCode: number; doc: Doc; err: string }> {
    const cap = capture();
    const r = await runCall({ namespace: "gh", tool: "search", json: true, connect: fake.connect, ...cap, ...opts });
    const out = cap.text();
    const doc = JSON.parse(out) as Doc;
    expect(out).toBe(`${JSON.stringify(doc, null, 2)}\n`);
    expect(Object.keys(doc)).toEqual(["ok", "error", "exitCode"]);
    expect(doc.ok).toBe(false);
    expect(doc.exitCode).toBe(r.exitCode);
    expect(doc.error.startsWith("yaw-mcp call: ")).toBe(true);
    // stderr keeps the same human line it always printed.
    expect(cap.errText()).toContain(doc.error);
    return { exitCode: r.exitCode, doc, err: cap.errText() };
  }

  it("missing namespace or tool (programmatic caller)", async () => {
    const r = await callJson({ namespace: "", home: makeHome([GH]) });
    expect(r.exitCode).toBe(2);
    expect(r.doc.error).toBe("yaw-mcp call: <namespace> and <tool> are both required.");
    // The usage body stays on stderr only.
    expect(r.err).toContain("Usage: yaw-mcp call");
    expect(r.doc.error).not.toContain("Usage:");
  });

  it("arguments that are not a JSON object", async () => {
    const r = await callJson({ argsJson: "[1]", home: makeHome([GH]) });
    expect(r.exitCode).toBe(2);
    expect(r.doc.error).toContain("must be a JSON object");
  });

  it("an unreadable --args-stdin", async () => {
    const stdin = new PassThrough();
    setImmediate(() => stdin.destroy(new Error("stdin broke")));
    const r = await callJson({ argsStdin: true, stdin, home: makeHome([GH]) });
    expect(r.exitCode).toBe(2);
    expect(r.doc.error).toContain("could not read the arguments from stdin");
  });

  it("an unknown server", async () => {
    const r = await callJson({ namespace: "nope", home: makeHome([GH]) });
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toContain('no server named "nope"');
  });

  it.each([
    ["a disabled server", [{ ...GH, isActive: false }], undefined, {}, "disabled"],
    ["a profile block", [GH], { blocked: ["gh"] }, {}, "not allowed"],
    [
      "the compliance floor",
      [{ ...GH, complianceGrade: "D" }],
      undefined,
      { YAW_MCP_MIN_COMPLIANCE: "B" },
      "YAW_MCP_MIN_COMPLIANCE",
    ],
    ["a pre-spawn blockedTools deny", [GH], { blockedTools: ["gh_search"] }, {}, "Nothing was started."],
  ] as const)("%s", async (_label, servers, config, env, fragment) => {
    const home = makeHome([...servers], config as Record<string, unknown> | undefined);
    const fake = fakeConnect({});
    const r = await callJson({ home, cwd: home, env: { ...env } }, fake);
    expect(r.exitCode).toBe(2);
    expect(r.doc.error).toContain(fragment);
    expect(fake.connected).toEqual([]);
  });

  it("a post-connect blockedTools deny", async () => {
    const home = makeHome([GH], { blockedTools: ["gh_gh_status"] });
    const r = await callJson({ tool: "gh_status", home, cwd: home }, fakeConnect({ tools: ["gh_status"] }));
    expect(r.exitCode).toBe(2);
    expect(r.doc.error).toContain("gh_gh_status");
  });

  it("an unknown tool", async () => {
    const r = await callJson({ tool: "nope", home: makeHome([GH]) });
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toContain("nope");
  });

  it("a transport failure during the call", async () => {
    const r = await callJson({ home: makeHome([GH]) }, fakeConnect({ throwOnCall: new Error("timed out") }));
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toContain("gh_search failed: timed out");
  });

  it("a connect failure", async () => {
    const r = await callJson({ home: makeHome([GH]) }, fakeConnect({ connectError: new Error("spawn ENOENT") }));
    expect(r.exitCode).toBe(1);
    expect(r.doc.error).toContain('Could not connect to "gh"');
  });

  it("an isError answer is the raw envelope only -- no second, {ok:false} document", async () => {
    const result = { content: [{ type: "text", text: "rate limited" }], isError: true };
    const cap = capture();
    const r = await runCall({
      namespace: "gh",
      tool: "search",
      home: makeHome([GH]),
      json: true,
      connect: fakeConnect({ result }).connect,
      ...cap,
    });
    expect(r.exitCode).toBe(1);
    expect(cap.text()).toBe(`${JSON.stringify(result)}\n`);
  });

  it("without --json a failure still leaves stdout empty", async () => {
    const cap = capture();
    const r = await runCall({ namespace: "nope", tool: "search", home: makeHome([GH]), ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.text()).toBe("");
  });

  it("a rejection (a bug, not an upstream failure) leaves one document, then rejects", async () => {
    const cap = capture();
    const connect: NonNullable<Parameters<typeof runCall>[0]["connect"]> = async () => {
      throw new Error("internal bug");
    };
    await expect(
      runCall({ namespace: "gh", tool: "search", home: makeHome([GH]), json: true, connect, ...cap }),
    ).rejects.toThrow("internal bug");
    expect(JSON.parse(cap.text())).toEqual({ ok: false, error: "yaw-mcp call: internal bug", exitCode: 1 });
  });

  it("a rejection after the result is out adds no second document", async () => {
    const result = { content: [{ type: "text", text: "hi" }] };
    const cap = capture();
    const base = fakeConnect({ result });
    const connect: NonNullable<Parameters<typeof runCall>[0]["connect"]> = async (config, use) => {
      await base.connect(config, use);
      throw new Error("teardown bug");
    };
    await expect(
      runCall({ namespace: "gh", tool: "search", home: makeHome([GH]), json: true, connect, ...cap }),
    ).rejects.toThrow("teardown bug");
    expect(cap.text()).toBe(`${JSON.stringify(result)}\n`);
  });
});
