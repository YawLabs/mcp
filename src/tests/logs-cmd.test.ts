// `yaw-mcp logs` and `yaw-mcp stats` (logs-cmd.ts): argv parsing, filters,
// rendering, the empty / disabled / unreadable answers, and --follow.

import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CallLedgerEvent, callLedgerPath } from "../call-ledger.js";
import {
  formatLedgerEvent,
  LOGS_DEFAULT_LIMIT,
  LOGS_USAGE,
  matchesLogsFilter,
  parseLogsArgs,
  parseStatsArgs,
  runLogs,
  runStats,
  STATS_USAGE,
} from "../logs-cmd.js";

const NOW = Date.parse("2026-06-10T12:00:00.000Z");
const minutesAgo = (m: number): string => new Date(NOW - m * 60_000).toISOString();

function event(over: Partial<CallLedgerEvent> = {}): CallLedgerEvent {
  return {
    v: 1,
    ts: minutesAgo(1),
    kind: "call",
    session: "s-1",
    client: "claude-code",
    ns: "gh",
    tool: "create_issue",
    via: "direct",
    outcome: "ok",
    ms: 12,
    bytes: 340,
    ...over,
  };
}

describe("parseLogsArgs", () => {
  it("defaults", () => {
    const parsed = parseLogsArgs([]);
    expect(parsed).toEqual({
      ok: true,
      options: { errors: false, limit: LOGS_DEFAULT_LIMIT, json: false, follow: false },
    });
  });

  it("reads every flag", () => {
    const parsed = parseLogsArgs([
      "--server",
      "gh",
      "--tool",
      "create_issue",
      "--errors",
      "--since",
      "2h",
      "--limit",
      "5",
      "--json",
      "--follow",
    ]);
    expect(parsed).toEqual({
      ok: true,
      options: {
        server: "gh",
        tool: "create_issue",
        errors: true,
        sinceMs: 2 * 3_600_000,
        limit: 5,
        json: true,
        follow: true,
      },
    });
  });

  it("answers --help with the usage on the help path", () => {
    expect(parseLogsArgs(["--help"])).toEqual({ ok: false, error: LOGS_USAGE, help: true });
    expect(parseLogsArgs(["--json", "-h"])).toEqual({ ok: false, error: LOGS_USAGE, help: true });
  });

  it.each([
    [["--bogus"], 'unknown argument "--bogus"'],
    [["extra"], 'unexpected argument "extra"'],
    [["--server"], "--server needs a value"],
    [["--server", "--json"], "--server needs a value"],
    [["--tool"], "--tool needs a value"],
    [["--since", "soon"], 'cannot parse --since "soon"'],
    [["--since", "0h"], 'cannot parse --since "0h"'],
    [["--limit", "0"], "--limit needs a positive integer"],
    [["--limit", "1e3"], "--limit needs a positive integer"],
    [["--limit", "2.5"], "--limit needs a positive integer"],
    [["--limit"], "--limit needs a value"],
  ])("rejects %j", (argv, message) => {
    const parsed = parseLogsArgs(argv);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.help).toBeUndefined();
      expect(parsed.error).toContain(`yaw-mcp logs: ${message}`);
      expect(parsed.error).toContain(LOGS_USAGE);
    }
  });

  it("says in its usage that argument values and results are never recorded", () => {
    expect(LOGS_USAGE).toContain("Argument values and results are never");
  });
});

describe("parseStatsArgs", () => {
  it("defaults to the last 7 days", () => {
    expect(parseStatsArgs([])).toEqual({ ok: true, options: { sinceMs: 7 * 86_400_000, json: false } });
  });

  it("reads --since and --json", () => {
    expect(parseStatsArgs(["--since", "30m", "--json"])).toEqual({
      ok: true,
      options: { sinceMs: 30 * 60_000, json: true },
    });
  });

  it("answers --help with the usage on the help path", () => {
    expect(parseStatsArgs(["-h"])).toEqual({ ok: false, error: STATS_USAGE, help: true });
  });

  it.each([
    [["--follow"], 'unknown argument "--follow"'],
    [["gh"], 'unexpected argument "gh"'],
    [["--since"], "--since needs a value"],
    [["--since", "--json"], "--since needs a value"],
    [["--since", "7"], 'cannot parse --since "7"'],
  ])("rejects %j", (argv, message) => {
    const parsed = parseStatsArgs(argv);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(`yaw-mcp stats: ${message}`);
  });
});

describe("matchesLogsFilter", () => {
  it("matches a tool by its upstream name or its namespaced name", () => {
    expect(matchesLogsFilter(event(), { tool: "create_issue" })).toBe(true);
    expect(matchesLogsFilter(event(), { tool: "gh_create_issue" })).toBe(true);
    expect(matchesLogsFilter(event(), { tool: "list_prs" })).toBe(false);
    expect(matchesLogsFilter(event({ tool: null }), { tool: "create_issue" })).toBe(false);
  });

  it("matches the server exactly", () => {
    expect(matchesLogsFilter(event(), { server: "gh" })).toBe(true);
    expect(matchesLogsFilter(event(), { server: "g" })).toBe(false);
    expect(matchesLogsFilter(event({ ns: null }), { server: "gh" })).toBe(false);
  });

  it("--errors keeps errors, faults and refusals only", () => {
    const keep = (outcome: CallLedgerEvent["outcome"]) => matchesLogsFilter(event({ outcome }), { errors: true });
    expect(keep("error")).toBe(true);
    expect(keep("fault")).toBe(true);
    expect(keep("refused")).toBe(true);
    expect(keep("ok")).toBe(false);
    expect(keep("cancelled")).toBe(false);
  });
});

describe("formatLedgerEvent", () => {
  it("renders a call on one ASCII line", () => {
    const line = formatLedgerEvent(event({ ts: "2026-06-10T11:59:00.000Z", bytes: 2048 }));
    expect(line).toBe(
      "2026-06-10T11:59:00.000Z  call          gh/create_issue  ok  12ms  2.0KB  via=direct  client=claude-code",
    );
    expect(/^[\x20-\x7e]*$/.test(line)).toBe(true);
  });

  it("shows the error category or the refusal reason beside the outcome", () => {
    expect(formatLedgerEvent(event({ outcome: "error", category: "unauthorized" }))).toContain("error (unauthorized)");
    expect(
      formatLedgerEvent(event({ kind: "refusal", outcome: "refused", reason: "blocked-tool", ms: undefined })),
    ).toContain("refused (blocked-tool)");
  });

  it("renders an event with no tool and no client", () => {
    const line = formatLedgerEvent(
      event({
        kind: "deactivation",
        tool: null,
        client: null,
        via: undefined,
        ms: undefined,
        bytes: undefined,
        reason: "idle",
      }),
    );
    expect(line).toContain("deactivation  gh  ok (idle)");
    expect(line).not.toContain("client=");
    expect(line).not.toContain("via=");
  });

  it("neutralizes terminal control sequences from the file", () => {
    const line = formatLedgerEvent(event({ ns: "gh\u001b[2J", tool: "x\u001b]0;pwn\u0007", client: "c\r\nfake" }));
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u0007");
    expect(line).not.toContain("\n");
  });
});

describe("runLogs / runStats", () => {
  let home: string;
  let file: string;
  let out: string;
  let err: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-logs-"));
    file = callLedgerPath(home);
    out = "";
    err = "";
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const io = (env: NodeJS.ProcessEnv = {}) => ({
    home,
    env,
    now: () => NOW,
    out: (s: string) => {
      out += s;
    },
    err: (s: string) => {
      err += s;
    },
  });
  const write = (events: CallLedgerEvent[], target = file): void => {
    mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
    writeFileSync(target, events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  };
  const logs = (over: Partial<Parameters<typeof runLogs>[0]> = {}, env?: NodeJS.ProcessEnv) =>
    runLogs({ errors: false, limit: LOGS_DEFAULT_LIMIT, json: false, follow: false, ...io(env), ...over });

  describe("logs", () => {
    it("says so when nothing has been recorded, and exits 0", async () => {
      expect(await logs()).toEqual({ exitCode: 0 });
      expect(out).toContain("No calls recorded yet");
      expect(out).toContain("calls.jsonl");
      expect(err).toBe("");
    });

    it("prints nothing at all under --json when nothing has been recorded", async () => {
      expect(await logs({ json: true })).toEqual({ exitCode: 0 });
      expect(out).toBe("");
    });

    it("adds that recording is off when an off switch is set", async () => {
      await logs({}, { YAW_MCP_CALL_LEDGER: "0" });
      expect(out).toContain("Recording is off");
      out = "";
      await logs({}, { YAW_MCP_DISABLE_PERSISTENCE: "1" });
      expect(out).toContain("Recording is off");
      out = "";
      await logs({}, {});
      expect(out).not.toContain("Recording is off");
    });

    it("still shows what was recorded while recording is off", async () => {
      write([event()]);
      await logs({}, { YAW_MCP_CALL_LEDGER: "0" });
      expect(out).toContain("gh/create_issue");
      expect(out).toContain("Recording is off");
    });

    it("exits 1 for a ledger that exists but cannot be read", async () => {
      mkdirSync(file, { recursive: true });
      expect(await logs()).toEqual({ exitCode: 1 });
      expect(err).toContain("yaw-mcp logs: could not read the call ledger");
      expect(out).toBe("");
    });

    it("prints events oldest first, across the rotated generation", async () => {
      write([event({ tool: "older", ts: minutesAgo(30) })], `${file}.1`);
      write([event({ tool: "newer", ts: minutesAgo(1) })]);
      await logs();
      const lines = out.trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain("gh/older");
      expect(lines[1]).toContain("gh/newer");
    });

    it("keeps the newest --limit events and says how many it left out", async () => {
      write(Array.from({ length: 10 }, (_, i) => event({ tool: `t${i}` })));
      await logs({ limit: 3 });
      const lines = out.trimEnd().split("\n");
      expect(lines.slice(0, 3).map((l) => /gh\/(t\d)/.exec(l)?.[1])).toEqual(["t7", "t8", "t9"]);
      expect(lines[3]).toBe("(7 older matching events not shown; raise --limit to see them)");
    });

    it("applies --server, --tool, --errors and --since", async () => {
      write([
        event({ ns: "gh", tool: "a", ts: minutesAgo(300) }),
        event({ ns: "gh", tool: "a", outcome: "error", category: "unauthorized" }),
        event({ ns: "gh", tool: "b" }),
        event({ ns: "pg", tool: "a" }),
        event({ ns: "pg", tool: "q", kind: "refusal", outcome: "refused", reason: "blocked-tool" }),
      ]);
      await logs({ server: "gh", json: true });
      expect(out.trimEnd().split("\n")).toHaveLength(3);
      out = "";
      await logs({ tool: "gh_a", json: true });
      expect(out.trimEnd().split("\n")).toHaveLength(2);
      out = "";
      await logs({ errors: true, json: true });
      expect(
        out
          .trimEnd()
          .split("\n")
          .map((l) => JSON.parse(l).outcome),
      ).toEqual(["error", "refused"]);
      out = "";
      await logs({ sinceMs: 2 * 3_600_000, json: true });
      expect(out.trimEnd().split("\n")).toHaveLength(4);
      out = "";
      await logs({ server: "nope" });
      expect(out).toBe("No recorded events match.\n");
    });

    it("--json prints each event verbatim, one per line", async () => {
      const events = [event({ tool: "a" }), event({ tool: "b", outcome: "error", category: "timeout" })];
      write(events);
      await logs({ json: true });
      expect(
        out
          .trimEnd()
          .split("\n")
          .map((l) => JSON.parse(l)),
      ).toEqual(events);
    });

    describe("--follow", () => {
      const append = (e: CallLedgerEvent): void => appendFileSync(file, `${JSON.stringify(e)}\n`);
      const tools = (): string[] =>
        out
          .split("\n")
          .filter((l) => l.length > 0)
          .map((l) => JSON.parse(l).tool);

      it("prints new events as they land, holds a torn line, and survives a rotation", async () => {
        write([event({ tool: "before" })]);
        const stop = new AbortController();
        const done = logs({ follow: true, json: true, signal: stop.signal, pollMs: 5 });
        await vi.waitFor(() => expect(tools()).toEqual(["before"]));

        append(event({ tool: "live-1" }));
        await vi.waitFor(() => expect(tools()).toEqual(["before", "live-1"]));

        // Half a line: nothing is printed until its newline arrives.
        const torn = JSON.stringify(event({ tool: "torn" }));
        appendFileSync(file, torn.slice(0, 20));
        await new Promise((r) => setTimeout(r, 40));
        expect(tools()).toEqual(["before", "live-1"]);
        appendFileSync(file, `${torn.slice(20)}\n`);
        await vi.waitFor(() => expect(tools()).toEqual(["before", "live-1", "torn"]));

        // Rotation: the file is moved aside and a fresh, shorter one starts.
        renameSync(file, `${file}.1`);
        writeFileSync(file, `${JSON.stringify(event({ tool: "after-rotation" }))}\n`);
        await vi.waitFor(() => expect(tools()).toEqual(["before", "live-1", "torn", "after-rotation"]));

        stop.abort();
        expect(await done).toEqual({ exitCode: 0 });
      });

      it("does not re-emit events when a rotation leaves a gap between the rename and the re-create", async () => {
        // A poll that lands in the gap reads no file (size 0) and must treat
        // the old generation as drained. It used to keep the old inode, so the
        // re-created file looked like a second replacement and the rotated file
        // was drained from byte 0 again -- every earlier event printed twice.
        write([event({ tool: "before" })]);
        const stop = new AbortController();
        const done = logs({ follow: true, json: true, signal: stop.signal, pollMs: 5 });
        await vi.waitFor(() => expect(tools()).toEqual(["before"]));
        append(event({ tool: "live-1" }));
        await vi.waitFor(() => expect(tools()).toEqual(["before", "live-1"]));

        renameSync(file, `${file}.1`);
        // Long enough for several polls to see the file absent.
        await new Promise((r) => setTimeout(r, 60));
        writeFileSync(file, `${JSON.stringify(event({ tool: "after-rotation" }))}\n`);
        await vi.waitFor(() => expect(tools()).toEqual(["before", "live-1", "after-rotation"]));
        // Give a wrong implementation time to print the old generation again
        // before asserting the exact, duplicate-free list.
        await new Promise((r) => setTimeout(r, 60));
        expect(tools()).toEqual(["before", "live-1", "after-rotation"]);
        stop.abort();
        expect(await done).toEqual({ exitCode: 0 });
      });

      it("restarts from the top after a same-inode truncation, without a rotation", async () => {
        // `size < offset` fires with no renamed generation present: the file
        // was rewritten shorter in place (an editor, a manual clear, a Windows
        // replace). The reader must treat it as a fresh generation and print
        // the new content, not hang at the old offset.
        write([event({ tool: "before" })]);
        const stop = new AbortController();
        const done = logs({ follow: true, json: true, signal: stop.signal, pollMs: 5 });
        await vi.waitFor(() => expect(tools()).toEqual(["before"]));
        // In-place truncate (same inode): the new line is strictly shorter
        // than the old one, so only the `size < offset` arm can see it.
        writeFileSync(file, `${JSON.stringify(event({ tool: "x" }))}\n`);
        await vi.waitFor(() => expect(tools()).toEqual(["before", "x"]));
        stop.abort();
        expect(await done).toEqual({ exitCode: 0 });
      });

      it("does not drain a stale .1 whose inode is not the file being followed", async () => {
        // A leftover rotated generation from an earlier rotation sits beside the
        // ledger. Deleting and re-creating the live file must NOT replay the
        // stale .1's tail: its inode differs from the file this follow was
        // reading, so it is some other generation, not the one that just
        // rotated. The .1 is made LARGER than the live file so a missing
        // sameFile guard would visibly drain it.
        const stale = Array.from({ length: 5 }, (_, i) => event({ tool: `old-${i}` }));
        write(stale, `${file}.1`);
        write([event({ tool: "before" })]);
        const stop = new AbortController();
        const done = logs({ follow: true, json: true, signal: stop.signal, pollMs: 5 });
        await vi.waitFor(() => expect(tools()).toEqual([...stale.map((e) => e.tool), "before"]));
        // Delete and re-create the live file (a different inode than "before").
        rmSync(file);
        write([event({ tool: "fresh" })]);
        await vi.waitFor(() => expect(tools()).toEqual([...stale.map((e) => e.tool), "before", "fresh"]));
        // Give a wrong implementation time to replay the stale .1.
        await new Promise((r) => setTimeout(r, 60));
        expect(tools()).toEqual([...stale.map((e) => e.tool), "before", "fresh"]);
        stop.abort();
        expect(await done).toEqual({ exitCode: 0 });
      });

      it("removes its SIGINT listener when the follow ends without an explicit signal", async () => {
        // The default Ctrl-C path: no `signal` is handed in, so runLogs installs
        // `process.once("SIGINT")` and must remove it in the finally, or a
        // later Ctrl-C in the same process is absorbed by a dead listener.
        write([event({ tool: "before" })]);
        const before = process.listeners("SIGINT");
        const done = logs({ follow: true, json: true, pollMs: 60_000 });
        await vi.waitFor(() => expect(tools()).toEqual(["before"]));
        const added = process.listeners("SIGINT").filter((l) => !before.includes(l));
        expect(added).toHaveLength(1);
        // Fire the listener directly rather than process.emit, which would hit
        // every other SIGINT listener in the test process.
        (added[0] as (sig: NodeJS.Signals) => void)("SIGINT");
        expect(await done).toEqual({ exitCode: 0 });
        expect(process.listeners("SIGINT")).toEqual(before);
      });

      it("starts from the live offset when the followed file vanishes and returns shorter", async () => {
        // Follow began on a present file (startOffset > 0), the file then
        // disappeared for a poll, and a re-created file arrives SHORTER than
        // startOffset. The fresh file must be read from the top exactly once,
        // not skipped or doubled. (The inode differs, so this is not the
        // `current === null` inode clear's test -- the gap test above is.)
        write([event({ tool: "before" }), event({ tool: "second" })]);
        const stop = new AbortController();
        const done = logs({ follow: true, json: true, signal: stop.signal, pollMs: 5 });
        await vi.waitFor(() => expect(tools()).toEqual(["before", "second"]));
        rmSync(file);
        await new Promise((r) => setTimeout(r, 60));
        write([event({ tool: "tiny" })]);
        await vi.waitFor(() => expect(tools()).toEqual(["before", "second", "tiny"]));
        await new Promise((r) => setTimeout(r, 60));
        expect(tools()).toEqual(["before", "second", "tiny"]);
        stop.abort();
        expect(await done).toEqual({ exitCode: 0 });
      });

      it("picks up events written to the old file just before it rotated", async () => {
        write([event({ tool: "before" })]);
        const stop = new AbortController();
        // A long poll: both writes below land between two polls.
        const done = logs({ follow: true, json: true, signal: stop.signal, pollMs: 150 });
        await vi.waitFor(() => expect(tools()).toEqual(["before"]));
        await new Promise((r) => setTimeout(r, 30));
        append(event({ tool: "last-of-old" }));
        renameSync(file, `${file}.1`);
        writeFileSync(file, `${JSON.stringify(event({ tool: "first-of-new" }))}\n`);
        await vi.waitFor(() => expect(tools()).toEqual(["before", "last-of-old", "first-of-new"]), { timeout: 3000 });
        stop.abort();
        await done;
      });

      it("applies the filters to followed events and starts from an absent ledger", async () => {
        const stop = new AbortController();
        const done = logs({ follow: true, json: true, errors: true, signal: stop.signal, pollMs: 5 });
        await new Promise((r) => setTimeout(r, 20));
        mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
        append(event({ tool: "fine" }));
        append(event({ tool: "broken", outcome: "error", category: "unauthorized" }));
        await vi.waitFor(() => expect(tools()).toEqual(["broken"]));
        stop.abort();
        expect(await done).toEqual({ exitCode: 0 });
      });

      it("returns at once when already stopped", async () => {
        const stop = new AbortController();
        stop.abort();
        expect(await logs({ follow: true, signal: stop.signal, pollMs: 60_000 })).toEqual({ exitCode: 0 });
      });
    });
  });

  describe("stats", () => {
    const stats = (over: Partial<Parameters<typeof runStats>[0]> = {}, env?: NodeJS.ProcessEnv) =>
      runStats({ sinceMs: 7 * 86_400_000, json: false, ...io(env), ...over });

    const sample = (): CallLedgerEvent[] => [
      event({ ns: "gh", tool: "create_issue", ms: 10 }),
      event({ ns: "gh", tool: "create_issue", ms: 30 }),
      event({ ns: "gh", tool: "list_prs", ms: 20, outcome: "error", category: "unauthorized" }),
      event({ ns: "gh", tool: "list_prs", outcome: "fault", ms: undefined }),
      event({ ns: "pg", tool: "query", ms: 100 }),
      event({ ns: "pg", tool: "query", ms: 100, ts: minutesAgo(60 * 24 * 30) }),
      event({ kind: "refusal", ns: "ssh", tool: "run", outcome: "refused", reason: "blocked-tool" }),
      event({ kind: "activation", ns: "gh", tool: null, outcome: "ok" }),
      event({ kind: "activation", ns: "pg", tool: null, outcome: "error", category: "timeout" }),
      event({ kind: "deactivation", ns: "gh", tool: null, outcome: "ok", reason: "idle" }),
    ];

    it("says so when nothing has been recorded, and exits 0", async () => {
      expect(await stats()).toEqual({ exitCode: 0 });
      expect(out).toContain("No calls recorded since");
    });

    it("exits 1 for a ledger that cannot be read", async () => {
      mkdirSync(file, { recursive: true });
      expect(await stats()).toEqual({ exitCode: 1 });
      expect(err).toContain("yaw-mcp stats: could not read the call ledger");
    });

    it("renders the per-server table in ASCII", async () => {
      write(sample());
      expect(await stats()).toEqual({ exitCode: 0 });
      const lines = out.split("\n");
      expect(lines[0]).toBe(`Calls since ${new Date(NOW - 7 * 86_400_000).toISOString()}`);
      expect(lines[2]).toMatch(/^SERVER\s+CALLS\s+ERR%\s+P50\s+P95\s+TOP TOOLS$/);
      expect(lines[3]).toMatch(/^gh\s+3\s+33\.3%\s+20ms\s+30ms\s+create_issue \(2\), list_prs \(1\)$/);
      expect(lines[4]).toMatch(/^pg\s+1\s+0\.0%\s+100ms\s+100ms\s+query \(1\)$/);
      expect(out).toContain("refusals: 1   loads: 2 (1 failed)   unloads: 1");
      expect(/^[\x20-\x7e\n]*$/.test(out)).toBe(true);
    });

    it("honours --since", async () => {
      write(sample());
      await stats({ sinceMs: 365 * 86_400_000 });
      expect(out).toMatch(/^pg\s+2\s/m);
    });

    it("--json prints the documented document", async () => {
      write(sample());
      await stats({ json: true });
      const doc = JSON.parse(out);
      expect(doc).toEqual({
        schemaVersion: 1,
        since: new Date(NOW - 7 * 86_400_000).toISOString(),
        recording: true,
        servers: [
          {
            server: "gh",
            calls: 3,
            errors: 1,
            errorRate: 1 / 3,
            p50Ms: 20,
            p95Ms: 30,
            topTools: [
              { tool: "create_issue", calls: 2 },
              { tool: "list_prs", calls: 1 },
            ],
          },
          {
            server: "pg",
            calls: 1,
            errors: 0,
            errorRate: 0,
            p50Ms: 100,
            p95Ms: 100,
            topTools: [{ tool: "query", calls: 1 }],
          },
        ],
        refusals: 1,
        activations: { ok: 1, failed: 1 },
        deactivations: 1,
      });
    });

    it("--json on an empty ledger is still a document, and reports recording off", async () => {
      await stats({ json: true }, { YAW_MCP_CALL_LEDGER: "false" });
      expect(JSON.parse(out)).toMatchObject({ schemaVersion: 1, recording: false, servers: [], refusals: 0 });
    });

    it("notes that recording is off in the text form", async () => {
      write(sample());
      await stats({}, { YAW_MCP_CALL_LEDGER: "0" });
      expect(out).toContain("Recording is off");
    });
  });
});
