// The local call ledger (call-ledger.ts): line shape, the two off switches,
// size-capped rotation, the fail-open write path and the strict read path.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CALL_LEDGER_ENV,
  CALL_LEDGER_FILENAME,
  type CallLedgerEvent,
  type CallLedgerInput,
  callLedgerPath,
  createCallLedger,
  defaultCallLedger,
  formatLedgerLine,
  isCallLedgerEnabled,
  MAX_CALL_LEDGER_BYTES,
  MAX_PENDING_LEDGER_LINES,
  parseLedgerLines,
  percentile,
  readCallLedger,
  summarizeLedger,
} from "../call-ledger.js";

function call(over: Partial<CallLedgerInput> = {}): CallLedgerInput {
  return {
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

function event(over: Partial<CallLedgerEvent> = {}): CallLedgerEvent {
  return { v: 1, ts: "2026-01-01T00:00:00.000Z", ...call(), ...over } as CallLedgerEvent;
}

describe("call ledger", () => {
  let home: string;
  let file: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-ledger-"));
    file = callLedgerPath(home);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const lines = (): CallLedgerEvent[] => parseLedgerLines(readFileSync(file, "utf8"));

  describe("line shape", () => {
    it("writes one versioned JSON object per line", () => {
      const line = formatLedgerLine(call(), Date.parse("2026-03-04T05:06:07.000Z"));
      expect(line.endsWith("\n")).toBe(true);
      expect(JSON.parse(line)).toEqual({
        v: 1,
        ts: "2026-03-04T05:06:07.000Z",
        kind: "call",
        session: "s-1",
        client: "claude-code",
        ns: "gh",
        tool: "create_issue",
        via: "direct",
        outcome: "ok",
        ms: 12,
        bytes: 340,
      });
    });

    it("clamps the name fields so a line stays small", () => {
      const parsed = JSON.parse(
        formatLedgerLine(
          call({ ns: "n".repeat(500), tool: "t".repeat(500), client: "c".repeat(500), reason: "r".repeat(500) }),
          0,
        ),
      );
      expect(parsed.ns).toHaveLength(128);
      expect(parsed.tool).toHaveLength(128);
      expect(parsed.client).toHaveLength(64);
      expect(parsed.reason).toHaveLength(32);
    });

    it("copies only the known fields, so a wider object cannot put extra data on disk", () => {
      const wide = { ...call(), args: { token: "CANARY-ARG" }, result: "CANARY-RESULT" } as CallLedgerInput;
      const line = formatLedgerLine(wide, 0);
      expect(line).not.toContain("CANARY");
      expect(Object.keys(JSON.parse(line))).not.toContain("args");
    });

    it("keeps an unmeasurable size as null and rounds the duration", () => {
      const parsed = JSON.parse(formatLedgerLine(call({ bytes: null, ms: 12.6 }), 0));
      expect(parsed.bytes).toBeNull();
      expect(parsed.ms).toBe(13);
    });
  });

  describe("recording", () => {
    it("creates the directory and the file on the first record", async () => {
      const ledger = createCallLedger({ home, env: {} });
      expect(existsSync(join(home, ".yaw-mcp"))).toBe(false);
      ledger.record(call());
      await ledger.flush();
      expect(lines()).toHaveLength(1);
      expect(lines()[0]).toMatchObject({ ns: "gh", tool: "create_issue", outcome: "ok" });
    });

    it("stamps the injected clock", async () => {
      const ledger = createCallLedger({ home, env: {}, now: () => Date.parse("2026-05-05T05:05:05.000Z") });
      ledger.record(call());
      await ledger.flush();
      expect(lines()[0].ts).toBe("2026-05-05T05:05:05.000Z");
    });

    it("keeps 100 synchronous records in order", async () => {
      const ledger = createCallLedger({ home, env: {} });
      for (let i = 0; i < 100; i++) ledger.record(call({ ms: i }));
      await ledger.flush();
      expect(lines().map((e) => e.ms)).toEqual(Array.from({ length: 100 }, (_, i) => i));
    });

    it("drops what does not fit the pending queue instead of growing without bound", async () => {
      const ledger = createCallLedger({ home, env: {} });
      for (let i = 0; i < MAX_PENDING_LEDGER_LINES + 500; i++) ledger.record(call({ ms: i }));
      await ledger.flush();
      const written = lines();
      // The first record is taken by the drain at once; the queue then fills
      // to its bound behind it and the rest are dropped.
      expect(written.length).toBe(MAX_PENDING_LEDGER_LINES + 1);
      expect(written.map((e) => e.ms)).toEqual(Array.from({ length: MAX_PENDING_LEDGER_LINES + 1 }, (_, i) => i));
      // And it recovers: the queue drained, so a later record is written.
      ledger.record(call({ ms: 999_999 }));
      await ledger.flush();
      expect(lines().at(-1)?.ms).toBe(999_999);
    });

    it("loses no line when two ledgers append to one home concurrently", async () => {
      const a = createCallLedger({ home, env: {} });
      const b = createCallLedger({ home, env: {} });
      for (let i = 0; i < 50; i++) {
        a.record(call({ session: "a", ms: i }));
        b.record(call({ session: "b", ms: i }));
        if (i % 10 === 0) await Promise.all([a.flush(), b.flush()]);
      }
      await Promise.all([a.flush(), b.flush()]);
      const written = lines();
      expect(written.filter((e) => e.session === "a").map((e) => e.ms)).toEqual(
        Array.from({ length: 50 }, (_, i) => i),
      );
      expect(written.filter((e) => e.session === "b")).toHaveLength(50);
    });
  });

  describe("off switches", () => {
    it.each([
      ["0", false],
      ["false", false],
      ["FALSE", false],
      // cmd.exe's `set VAR=0 && yaw-mcp` delivers the trailing space.
      ["0 ", false],
      ["1", true],
      ["", true],
      ["off", true],
    ])("%j for the opt-out leaves enabled=%s", (value, enabled) => {
      expect(isCallLedgerEnabled({ [CALL_LEDGER_ENV]: value })).toBe(enabled);
    });

    it("is on when nothing is set", () => {
      expect(isCallLedgerEnabled({})).toBe(true);
    });

    it("is off while persistence is disabled", () => {
      expect(isCallLedgerEnabled({ YAW_MCP_DISABLE_PERSISTENCE: "1" })).toBe(false);
      expect(isCallLedgerEnabled({ YAW_MCP_DISABLE_PERSISTENCE: "true " })).toBe(false);
    });

    it.each([
      [{ [CALL_LEDGER_ENV]: "0 " }],
      [{ YAW_MCP_DISABLE_PERSISTENCE: "1" }],
    ])("writes nothing under %j", async (env) => {
      const ledger = createCallLedger({ home, env });
      ledger.record(call());
      await ledger.flush();
      expect(existsSync(file)).toBe(false);
      expect(existsSync(join(home, ".yaw-mcp"))).toBe(false);
    });

    it("the default ledger is a no-op under a test harness", async () => {
      // VITEST is set in this process; nothing may reach the real home.
      const ledger = defaultCallLedger();
      expect(() => ledger.record(call())).not.toThrow();
      await expect(ledger.flush()).resolves.toBeUndefined();
    });
  });

  describe("rotation", () => {
    const stage = (bytes: number): void => {
      mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
      const line = `${JSON.stringify(event({ session: "old" }))}\n`;
      writeFileSync(file, line.repeat(Math.ceil(bytes / line.length)));
    };

    it("rotates at the exported cap and starts a fresh file", async () => {
      stage(MAX_CALL_LEDGER_BYTES);
      expect(statSync(file).size).toBeGreaterThanOrEqual(MAX_CALL_LEDGER_BYTES);
      const ledger = createCallLedger({ home, env: {} });
      ledger.record(call({ session: "new" }));
      await ledger.flush();
      expect(statSync(`${file}.1`).size).toBeGreaterThanOrEqual(MAX_CALL_LEDGER_BYTES);
      expect(lines()).toHaveLength(1);
      expect(lines()[0].session).toBe("new");
      // The rotation lock does not outlive the rotation.
      expect(existsSync(`${file}.lock`)).toBe(false);
    });

    it("does not rotate one byte under the cap", async () => {
      const ledger = createCallLedger({ home, env: {}, maxBytes: 400 });
      mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
      writeFileSync(file, `${"x".repeat(398)}\n`);
      ledger.record(call());
      await ledger.flush();
      expect(existsSync(`${file}.1`)).toBe(false);
    });

    it("replaces the previous rotated generation", async () => {
      mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
      writeFileSync(`${file}.1`, "PREVIOUS GENERATION\n");
      const ledger = createCallLedger({ home, env: {}, maxBytes: 300 });
      for (let i = 0; i < 6; i++) {
        ledger.record(call({ ms: i }));
        await ledger.flush();
      }
      expect(readFileSync(`${file}.1`, "utf8")).not.toContain("PREVIOUS GENERATION");
      const all = await readCallLedger({ home });
      expect(all.at(-1)?.ms).toBe(5);
      // Bounded: neither generation runs far past the cap.
      expect(statSync(file).size).toBeLessThan(600);
      expect(statSync(`${file}.1`).size).toBeLessThan(600);
    });

    it("appends anyway when the rotation cannot happen, then stops at twice the cap", async () => {
      // A DIRECTORY at calls.jsonl.1 makes every rename fail, on every
      // platform, the way a held handle does on Windows.
      mkdirSync(`${file}.1`, { recursive: true });
      writeFileSync(join(`${file}.1`, "keep"), "x");
      const maxBytes = 500;
      const ledger = createCallLedger({ home, env: {}, maxBytes });
      for (let i = 0; i < 40; i++) {
        ledger.record(call({ ms: i }));
        await ledger.flush();
      }
      const size = statSync(file).size;
      // Kept appending past the cap ...
      expect(size).toBeGreaterThanOrEqual(maxBytes);
      // ... and stopped once it reached twice the cap (one line of overshoot).
      expect(size).toBeGreaterThanOrEqual(maxBytes * 2);
      expect(size).toBeLessThan(maxBytes * 2 + 400);
      expect(lines().length).toBeLessThan(40);
    });
  });

  describe("fail-open writes", () => {
    it("never throws or rejects when the ledger path is unwritable", async () => {
      // A directory where the file should be: every append fails.
      mkdirSync(file, { recursive: true });
      const ledger = createCallLedger({ home, env: {} });
      expect(() => ledger.record(call())).not.toThrow();
      await expect(ledger.flush()).resolves.toBeUndefined();
      // And again, so a failed drain did not wedge the queue.
      expect(() => ledger.record(call())).not.toThrow();
      await expect(ledger.flush()).resolves.toBeUndefined();
    });

    it("never throws when the config dir itself cannot be created", async () => {
      writeFileSync(join(home, ".yaw-mcp"), "a file where the directory goes");
      const ledger = createCallLedger({ home, env: {} });
      expect(() => ledger.record(call())).not.toThrow();
      await expect(ledger.flush()).resolves.toBeUndefined();
    });

    it("does not throw on a clock that throws", async () => {
      const ledger = createCallLedger({
        home,
        env: {},
        now: () => {
          throw new Error("clock");
        },
      });
      expect(() => ledger.record(call())).not.toThrow();
      await expect(ledger.flush()).resolves.toBeUndefined();
    });
  });

  describe("reading", () => {
    it("returns [] when no ledger exists", async () => {
      expect(await readCallLedger({ home })).toEqual([]);
    });

    it("reads the rotated generation before the current one", async () => {
      mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
      writeFileSync(`${file}.1`, `${JSON.stringify(event({ session: "older" }))}\n`);
      writeFileSync(file, `${JSON.stringify(event({ session: "newer" }))}\n`);
      expect((await readCallLedger({ home })).map((e) => e.session)).toEqual(["older", "newer"]);
    });

    it("skips blank, torn, garbage and unknown-version lines", async () => {
      mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
      writeFileSync(
        file,
        [
          JSON.stringify(event({ session: "a" })),
          "",
          "not json at all",
          JSON.stringify({ ...event(), v: 2 }),
          JSON.stringify({ v: 1, ts: "x" }),
          JSON.stringify(event({ session: "b" })),
          '{"v":1,"ts":"2026-01-01T00:00:00.000Z","kind":"call","sess',
        ].join("\n"),
      );
      expect((await readCallLedger({ home })).map((e) => e.session)).toEqual(["a", "b"]);
    });

    it("filters by sinceMs", async () => {
      mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify(event({ ts: "2026-01-01T00:00:00.000Z", session: "old" }))}\n${JSON.stringify(
          event({ ts: "2026-01-02T00:00:00.000Z", session: "new" }),
        )}\n`,
      );
      const got = await readCallLedger({ home, sinceMs: Date.parse("2026-01-01T12:00:00.000Z") });
      expect(got.map((e) => e.session)).toEqual(["new"]);
    });

    it("throws, naming the path, for a ledger that exists but cannot be read", async () => {
      mkdirSync(file, { recursive: true });
      await expect(readCallLedger({ home })).rejects.toThrow(/could not read the call ledger at .*calls\.jsonl \(E/);
    });

    it("names the file it reads", () => {
      expect(callLedgerPath(home)).toBe(join(home, ".yaw-mcp", CALL_LEDGER_FILENAME));
    });
  });

  describe("summary", () => {
    it("computes nearest-rank percentiles", () => {
      const ms = Array.from({ length: 100 }, (_, i) => i + 1);
      expect(percentile(ms, 50)).toBe(50);
      expect(percentile(ms, 95)).toBe(95);
      expect(percentile([7], 95)).toBe(7);
      expect(percentile([1, 2, 3, 4], 50)).toBe(2);
      expect(percentile([1, 2, 3, 4], 95)).toBe(4);
      expect(percentile([], 50)).toBeNull();
    });

    it("counts only answered calls per server, and totals the rest", () => {
      const s = summarizeLedger([
        event({ ns: "gh", tool: "create_issue", outcome: "ok", ms: 10 }),
        event({ ns: "gh", tool: "create_issue", outcome: "ok", ms: 30 }),
        event({ ns: "gh", tool: "list_prs", outcome: "error", category: "unauthorized", ms: 20 }),
        event({ ns: "gh", tool: "list_prs", outcome: "fault" }),
        event({ ns: "gh", tool: "list_prs", outcome: "cancelled", ms: 5 }),
        event({ ns: "pg", tool: "query", outcome: "ok", ms: 100 }),
        event({ kind: "refusal", ns: "ssh", tool: "run", outcome: "refused", reason: "blocked-tool" }),
        event({ kind: "activation", ns: "gh", tool: null, outcome: "ok" }),
        event({ kind: "activation", ns: "pg", tool: null, outcome: "error" }),
        event({ kind: "deactivation", ns: "gh", tool: null, outcome: "ok" }),
      ]);
      expect(s.servers).toEqual([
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
      ]);
      expect(s.refusals).toBe(1);
      expect(s.activations).toEqual({ ok: 1, failed: 1 });
      expect(s.deactivations).toBe(1);
    });

    it("lists at most five tools, most used first", () => {
      const events: CallLedgerEvent[] = [];
      for (let t = 0; t < 8; t++) for (let n = 0; n <= t; n++) events.push(event({ tool: `t${t}` }));
      const top = summarizeLedger(events).servers[0].topTools;
      expect(top.map((x) => x.tool)).toEqual(["t7", "t6", "t5", "t4", "t3"]);
    });
  });
});
