// `yaw-mcp logs` and `yaw-mcp stats`: the two readers of the local call
// ledger (call-ledger.ts).
//
// `logs` prints recorded events, newest last, and can follow the file.
// `stats` folds a window of them into per-server call counts, error rate,
// latency percentiles and most-used tools. Both only read
// ~/.yaw-mcp/calls.jsonl (and its one rotated generation); neither writes
// anything or makes a network call.
//
// Everything printed came out of a file any local process could have
// written, and the names in it originate in bundles.json and the client's
// own clientInfo, so every string goes through displaySafe before it reaches
// a terminal.

import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import {
  CALL_LEDGER_ENV,
  CALL_LEDGER_ROTATED_SUFFIX,
  type CallLedgerEvent,
  callLedgerPath,
  isCallLedgerEnabled,
  isLedgerEventSince,
  parseLedgerLines,
  readCallLedgerSnapshot,
  summarizeLedger,
} from "./call-ledger.js";
import { createStreamWriter } from "./logger.js";
import { displaySafe } from "./trust-cmd.js";
import { parseDurationMs } from "./try-cmd.js";

export const LOGS_DEFAULT_LIMIT = 50;
export const STATS_DEFAULT_SINCE = "7d";
export const STATS_SCHEMA_VERSION = 1;
const FOLLOW_POLL_MS = 500;

export const LOGS_USAGE = `Usage: yaw-mcp logs [--server <ns>] [--tool <name>] [--errors] [--since <dur>] [--limit <n>] [--json] [--follow]

Show the tool calls yaw-mcp proxied, newest last, from the local call
ledger (~/.yaw-mcp/calls.jsonl). One line per call, policy refusal, server
load and server unload: when, which server and tool, how it was reached
(a direct call or an mcp_connect_exec step), the outcome, how long it took
and how large the result was. Argument values and results are never
recorded.

Options:
  --server <ns>   Only events for this server namespace.
  --tool <name>   Only events for this tool: the server's own name for it
                  (create_issue) or the name the client calls (gh_create_issue).
  --errors        Only what went wrong: failed calls, calls yaw-mcp could not
                  route, failed loads and policy refusals.
  --since <dur>   Only events newer than this: 30s, 15m, 2h, 7d.
  --limit <n>     Show at most the newest <n> matching events (default ${LOGS_DEFAULT_LIMIT}).
  --json          One JSON object per line (NDJSON), also under --follow.
  --follow        Keep running and print new events as they are recorded.
                  Stop with Ctrl-C.
  --help, -h      Show this help.

Recording is on by default. ${CALL_LEDGER_ENV}=0 turns it off, and so does
YAW_MCP_DISABLE_PERSISTENCE=1.`;

export const STATS_USAGE = `Usage: yaw-mcp stats [--since <dur>] [--json]

Summarize the local call ledger (~/.yaw-mcp/calls.jsonl) per server: calls,
error rate, p50 and p95 latency, and the most-used tools. Counts the calls a
server answered; a call yaw-mcp could not route or the client cancelled is
not an observation of the server and is left out.

Options:
  --since <dur>   Window to summarize: 30s, 15m, 2h, 7d (default ${STATS_DEFAULT_SINCE}).
  --json          Print {schemaVersion, since, servers, refusals, activations,
                  deactivations} as JSON.
  --help, -h      Show this help.

Recording is on by default. ${CALL_LEDGER_ENV}=0 turns it off, and so does
YAW_MCP_DISABLE_PERSISTENCE=1.`;

type ParseResult<T> = { ok: true; options: T } | { ok: false; error: string; help?: boolean };

/** Seams shared by both runners; the defaults are the real process. */
interface LedgerCmdIo {
  home?: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  now?: () => number;
}

export interface LogsOptions extends LedgerCmdIo {
  server?: string;
  tool?: string;
  errors: boolean;
  sinceMs?: number;
  limit: number;
  json: boolean;
  follow: boolean;
  /** --follow ends when this aborts. Default: the process's SIGINT. */
  signal?: AbortSignal;
  /** --follow poll interval. */
  pollMs?: number;
}

export interface StatsOptions extends LedgerCmdIo {
  sinceMs: number;
  json: boolean;
}

/** The value of a flag that takes one, or null when it is missing. A value
 *  that starts with "-" is the NEXT flag, not a value. */
function flagValue(argv: string[], i: number): string | null {
  const v = argv[i + 1];
  return v === undefined || v.startsWith("-") ? null : v;
}

export function parseLogsArgs(argv: string[]): ParseResult<LogsOptions> {
  const fail = (msg: string): ParseResult<LogsOptions> => ({
    ok: false,
    error: `yaw-mcp logs: ${msg}\n\n${LOGS_USAGE}`,
  });
  const options: LogsOptions = { errors: false, limit: LOGS_DEFAULT_LIMIT, json: false, follow: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { ok: false, error: LOGS_USAGE, help: true };
    if (a === "--json") options.json = true;
    else if (a === "--errors") options.errors = true;
    else if (a === "--follow") options.follow = true;
    else if (a === "--server" || a === "--tool" || a === "--since" || a === "--limit") {
      const v = flagValue(argv, i);
      if (v === null) return fail(`${a} needs a value`);
      i++;
      if (a === "--server") options.server = v;
      else if (a === "--tool") options.tool = v;
      else if (a === "--since") {
        const ms = parseDurationMs(v);
        if (ms === null) return fail(`cannot parse --since "${v}" (use 30s, 15m, 2h or 7d)`);
        options.sinceMs = ms;
      } else {
        // Plain decimal digits only, as foundry's --cap: Number() also reads
        // "0x10" and "1e3".
        const n = /^\d+$/.test(v) ? Number(v) : Number.NaN;
        if (!Number.isSafeInteger(n) || n < 1) return fail(`--limit needs a positive integer, got "${v}"`);
        options.limit = n;
      }
    } else if (a.startsWith("-")) return fail(`unknown argument "${a}"`);
    else return fail(`unexpected argument "${a}"`);
  }
  return { ok: true, options };
}

export function parseStatsArgs(argv: string[]): ParseResult<StatsOptions> {
  const fail = (msg: string): ParseResult<StatsOptions> => ({
    ok: false,
    error: `yaw-mcp stats: ${msg}\n\n${STATS_USAGE}`,
  });
  // The default is a literal this file owns, so it always parses.
  const options: StatsOptions = { sinceMs: parseDurationMs(STATS_DEFAULT_SINCE) as number, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { ok: false, error: STATS_USAGE, help: true };
    if (a === "--json") options.json = true;
    else if (a === "--since") {
      const v = flagValue(argv, i);
      if (v === null) return fail("--since needs a value");
      i++;
      const ms = parseDurationMs(v);
      if (ms === null) return fail(`cannot parse --since "${v}" (use 30s, 15m, 2h or 7d)`);
      options.sinceMs = ms;
    } else if (a.startsWith("-")) return fail(`unknown argument "${a}"`);
    else return fail(`unexpected argument "${a}"`);
  }
  return { ok: true, options };
}

/** The --errors predicate: anything that is not a clean outcome. */
function isProblem(e: CallLedgerEvent): boolean {
  return e.outcome === "error" || e.outcome === "fault" || e.outcome === "refused";
}

/** Does the event pass the --server / --tool / --errors filters? `--tool`
 *  takes either spelling of a tool: the upstream's own name, which is what
 *  the ledger stores, or the namespaced name a client calls. */
export function matchesLogsFilter(
  e: CallLedgerEvent,
  filter: { server?: string; tool?: string; errors?: boolean },
): boolean {
  if (filter.server !== undefined && e.ns !== filter.server) return false;
  if (filter.tool !== undefined) {
    if (e.tool === null) return false;
    if (e.tool !== filter.tool && !(e.ns !== null && `${e.ns}_${e.tool}` === filter.tool)) return false;
  }
  if (filter.errors && !isProblem(e)) return false;
  return true;
}

function safe(value: unknown): string {
  return displaySafe(String(value));
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** One event as one ASCII line. Fixed leading fields, then only the ones the
 *  event carries, so a followed stream needs no column widths up front. */
export function formatLedgerEvent(e: CallLedgerEvent): string {
  const subject = e.tool !== null ? `${safe(e.ns ?? "?")}/${safe(e.tool)}` : safe(e.ns ?? "?");
  const detail = e.category ?? e.reason;
  const parts = [
    safe(e.ts),
    safe(e.kind).padEnd(12),
    subject,
    detail !== undefined ? `${safe(e.outcome)} (${safe(detail)})` : safe(e.outcome),
  ];
  if (typeof e.ms === "number") parts.push(`${e.ms}ms`);
  if (typeof e.bytes === "number") parts.push(formatBytes(e.bytes));
  if (e.via !== undefined) parts.push(`via=${safe(e.via)}`);
  if (e.client !== null && e.client !== undefined) parts.push(`client=${safe(e.client)}`);
  return parts.join("  ");
}

function disabledNote(env: NodeJS.ProcessEnv): string | null {
  return isCallLedgerEnabled(env)
    ? null
    : `Recording is off (${CALL_LEDGER_ENV}=0 or YAW_MCP_DISABLE_PERSISTENCE=1 is set), so no new calls are being recorded.`;
}

async function fileIdentity(file: string): Promise<{ size: number; ino: number } | null> {
  try {
    const info = await stat(file);
    return { size: info.size, ino: info.ino };
  } catch {
    return null;
  }
}

/** Bytes [from, to) of `file`; an empty buffer when it cannot be read. */
async function readRange(file: string, from: number, to: number): Promise<Buffer> {
  if (to <= from) return Buffer.alloc(0);
  try {
    const handle = await open(file, "r");
    try {
      const buf = Buffer.alloc(to - from);
      const { bytesRead } = await handle.read(buf, 0, buf.length, from);
      return buf.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return Buffer.alloc(0);
  }
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Print events appended after byte `offset` of the current ledger file until
 * `signal` aborts. Polls stat rather than using fs.watch, which is unreliable
 * on Windows and on network homes. A partial trailing line is held until its
 * newline arrives. When the file shrinks or is replaced (a rotation), what
 * was left unread in the old file is drained from the rotated generation and
 * reading restarts at the top of the new one.
 */
async function followLedger(
  file: string,
  startOffset: number,
  emit: (e: CallLedgerEvent) => void,
  signal: AbortSignal,
  pollMs: number,
): Promise<void> {
  let offset = startOffset;
  let ino = (await fileIdentity(file))?.ino ?? 0;
  let carry: Buffer = Buffer.alloc(0);

  const consume = (chunk: Buffer): void => {
    const pending = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    const end = pending.lastIndexOf(0x0a);
    if (end === -1) {
      carry = pending;
      return;
    }
    carry = pending.subarray(end + 1);
    for (const event of parseLedgerLines(pending.subarray(0, end + 1).toString("utf8"))) emit(event);
  };

  while (!signal.aborted) {
    const current = await fileIdentity(file);
    const replaced = current !== null && ino !== 0 && current.ino !== 0 && current.ino !== ino;
    const size = current?.size ?? 0;
    if (replaced || size < offset) {
      const rotated = `${file}${CALL_LEDGER_ROTATED_SUFFIX}`;
      const old = await fileIdentity(rotated);
      // Only when the rotated generation IS the file that was being followed
      // (same inode, where the platform reports one): after a delete and
      // re-create it is some older generation whose tail was never ours.
      const sameFile = old !== null && (ino === 0 || old.ino === 0 || old.ino === ino);
      if (old !== null && sameFile && old.size > offset) consume(await readRange(rotated, offset, old.size));
      offset = 0;
      carry = Buffer.alloc(0);
      // The file was ABSENT at this poll -- the rotation's rename and re-create
      // straddled it, so the size read was 0 and the branch fired on `size <
      // offset` with no new inode to take. Forget the drained generation's
      // inode: the re-created file's inode would otherwise read as a SECOND
      // replacement on the next poll and re-drain the rotated file from byte 0,
      // re-emitting every event it holds.
      if (current === null) ino = 0;
    }
    if (current !== null) ino = current.ino;
    if (size > offset) {
      const chunk = await readRange(file, offset, size);
      offset += chunk.length;
      consume(chunk);
    }
    await pause(pollMs, signal);
  }
}

export async function runLogs(opts: LogsOptions): Promise<{ exitCode: number }> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const now = opts.now ?? Date.now;
  const file = callLedgerPath(home);

  let snapshot: Awaited<ReturnType<typeof readCallLedgerSnapshot>>;
  try {
    snapshot = await readCallLedgerSnapshot(home);
  } catch (e) {
    err(`yaw-mcp logs: ${displaySafe(e instanceof Error ? e.message : String(e))}\n`);
    return { exitCode: 1 };
  }

  const sinceMs = opts.sinceMs === undefined ? undefined : now() - opts.sinceMs;
  const matching = snapshot.events.filter(
    (e) => (sinceMs === undefined || isLedgerEventSince(e, sinceMs)) && matchesLogsFilter(e, opts),
  );
  const shown = matching.slice(-opts.limit);
  const emit = (e: CallLedgerEvent): void => out(`${opts.json ? JSON.stringify(e) : formatLedgerEvent(e)}\n`);
  for (const e of shown) emit(e);

  // The notes are for a person. Under --json stdout is NDJSON and nothing
  // else, so an empty ledger is simply zero lines.
  if (!opts.json) {
    if (shown.length === 0) {
      out(
        snapshot.events.length === 0
          ? `No calls recorded yet (the ledger is ${displaySafe(file)}).\n`
          : "No recorded events match.\n",
      );
    } else if (matching.length > shown.length) {
      const hidden = matching.length - shown.length;
      out(`(${hidden} older matching ${hidden === 1 ? "event" : "events"} not shown; raise --limit to see them)\n`);
    }
    const note = disabledNote(env);
    if (note) out(`${note}\n`);
  }

  if (!opts.follow) return { exitCode: 0 };

  let signal = opts.signal;
  let removeSigint: (() => void) | undefined;
  if (!signal) {
    const controller = new AbortController();
    const onSigint = (): void => controller.abort();
    process.once("SIGINT", onSigint);
    removeSigint = () => process.removeListener("SIGINT", onSigint);
    signal = controller.signal;
  }
  try {
    await followLedger(
      file,
      snapshot.currentBytes,
      (e) => {
        if (matchesLogsFilter(e, opts)) emit(e);
      },
      signal,
      opts.pollMs ?? FOLLOW_POLL_MS,
    );
  } finally {
    removeSigint?.();
  }
  return { exitCode: 0 };
}

function formatMs(ms: number | null): string {
  return ms === null ? "-" : `${ms}ms`;
}

function renderTable(rows: string[][]): string {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((r) => r[col].length)));
  return rows
    .map((r) =>
      r
        .map((cell, col) => (col === r.length - 1 ? cell : cell.padEnd(widths[col])))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

export async function runStats(opts: StatsOptions): Promise<{ exitCode: number }> {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const out = opts.out ?? createStreamWriter(process.stdout);
  const err = opts.err ?? createStreamWriter(process.stderr);
  const now = opts.now ?? Date.now;

  const sinceMs = now() - opts.sinceMs;
  let events: CallLedgerEvent[];
  try {
    events = (await readCallLedgerSnapshot(home)).events.filter((e) => isLedgerEventSince(e, sinceMs));
  } catch (e) {
    err(`yaw-mcp stats: ${displaySafe(e instanceof Error ? e.message : String(e))}\n`);
    return { exitCode: 1 };
  }
  const summary = summarizeLedger(events);
  const since = new Date(sinceMs).toISOString();

  if (opts.json) {
    out(
      `${JSON.stringify(
        { schemaVersion: STATS_SCHEMA_VERSION, since, recording: isCallLedgerEnabled(env), ...summary },
        null,
        2,
      )}\n`,
    );
    return { exitCode: 0 };
  }

  if (events.length === 0) {
    out(`No calls recorded since ${since} (the ledger is ${displaySafe(callLedgerPath(home))}).\n`);
  } else {
    out(`Calls since ${since}\n\n`);
    if (summary.servers.length === 0) {
      out("No server answered a call in this window.\n");
    } else {
      const rows = [["SERVER", "CALLS", "ERR%", "P50", "P95", "TOP TOOLS"]];
      for (const s of summary.servers) {
        rows.push([
          safe(s.server),
          String(s.calls),
          `${(s.errorRate * 100).toFixed(1)}%`,
          formatMs(s.p50Ms),
          formatMs(s.p95Ms),
          s.topTools.map((t) => `${safe(t.tool)} (${t.calls})`).join(", "),
        ]);
      }
      out(`${renderTable(rows)}\n`);
    }
    const { ok, failed } = summary.activations;
    out(
      `\nrefusals: ${summary.refusals}   loads: ${ok + failed}${failed > 0 ? ` (${failed} failed)` : ""}   unloads: ${summary.deactivations}\n`,
    );
  }
  const note = disabledNote(env);
  if (note) out(`${note}\n`);
  return { exitCode: 0 };
}
