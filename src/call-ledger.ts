// Local call ledger: one JSON line per proxied tool call, policy refusal,
// activation and deactivation, appended to ~/.yaw-mcp/calls.jsonl. It is the
// data source behind `yaw-mcp logs` and `yaw-mcp stats`, and it never leaves
// the machine -- nothing here makes a network call.
//
// Discipline:
//   - METADATA ONLY. A line carries names (server, tool, client), an outcome,
//     a duration and a result SIZE. The event shape has no field for an
//     argument value, a result body or an error message, so none can be
//     written by accident. The error category is computed in memory from the
//     error text (error-category.ts) and only the category is kept.
//   - Writes are FAIL-OPEN and OFF the call path. record() is synchronous,
//     never throws and never returns a promise to wait on: it queues a line
//     and a background drain appends it. A full disk, an unwritable
//     directory or a held lock costs ledger lines, never a tool call.
//   - Reads are NOT fail-open: readCallLedger returns [] only for an ABSENT
//     ledger and throws for one that exists but cannot be read, the same
//     absent-vs-unreadable rule as readAuditLog (secrets-audit.ts).
//   - Bounded. At MAX_CALL_LEDGER_BYTES the file is renamed to calls.jsonl.1
//     (one generation, replacing the previous one) and a fresh file starts.
//     If the rename keeps failing the file may grow to twice the cap, after
//     which lines are dropped (foundry.ts's bounded-by-drop) until a rotation
//     gets through.
//
// Why a third append log rather than reusing one of the other two: the
// secrets audit log trims by LINE count and re-reads the whole file on every
// append once it has trimmed, which is fine once per spawned secret and not
// once per tool call; the foundry harvest stops at its cap and drops, which
// suits a sample and not a recent-activity log. The parts are shared instead:
// foundry's owner-only append (mkdir 0o700 + appendFile 0o600 behind a stat
// gate), withFileLock for the rotation, and the audit log's NDJSON read rule.
//
// Opt-out: YAW_MCP_CALL_LEDGER=0 (opt-out-env.ts), and
// YAW_MCP_DISABLE_PERSISTENCE=1 turns it off with the rest of the
// cross-session state.

import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ErrorCategory } from "./error-category.js";
import { withFileLock } from "./file-lock.js";
import { isFeatureDisabled, isTestSandbox } from "./opt-out-env.js";
import { userConfigDir } from "./paths.js";
import { isPersistenceDisabled } from "./persistence.js";

export const CALL_LEDGER_FILENAME = "calls.jsonl";

/** Suffix of the one rotated generation (`calls.jsonl.1`). */
export const CALL_LEDGER_ROTATED_SUFFIX = ".1";

/** Size at which the ledger rotates. A line is a few hundred bytes, so 5 MiB
 *  is on the order of 20k-30k events per generation, and at most two
 *  generations exist. Exported so the rotation test pins THIS number instead
 *  of a private copy (see MAX_FOUNDRY_BYTES for why that matters). */
export const MAX_CALL_LEDGER_BYTES = 5 * 1024 * 1024;

/** The opt-out variable: `0` or `false` stops recording. */
export const CALL_LEDGER_ENV = "YAW_MCP_CALL_LEDGER";

/** Lines the in-memory queue holds while the disk is not keeping up. Past it
 *  new lines are dropped, so a stuck filesystem cannot grow this process. */
export const MAX_PENDING_LEDGER_LINES = 1000;

/** How long a rotation waits for another pane's rotation before giving up and
 *  appending to the over-cap file. Short: this runs behind a tool call. */
const ROTATE_LOCK_WAIT_MS = 250;

export const CALL_LEDGER_SCHEMA_VERSION = 1;

export const LEDGER_KINDS = ["call", "refusal", "activation", "deactivation"] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

/** How the event reached the broker. `direct` is a plain tools/call on a
 *  proxied tool and `exec` a step of mcp_connect_exec; the rest name the
 *  surface a refusal was issued on. Absent on activation / deactivation. */
export type LedgerVia = "direct" | "exec" | "activate" | "read_tool" | "secrets" | "resource" | "prompt";

/** `ok` / `error`: the upstream answered. `fault`: yaw-mcp could not route
 *  the call (unknown or ambiguous tool, a server that would not load), so it
 *  says nothing about the upstream. `cancelled`: the client withdrew it.
 *  `refused`: policy stopped it before any upstream was reached. */
export type LedgerOutcome = "ok" | "error" | "fault" | "cancelled" | "refused";

export interface CallLedgerEvent {
  v: typeof CALL_LEDGER_SCHEMA_VERSION;
  /** ISO-8601 timestamp, stamped when the event is recorded. */
  ts: string;
  kind: LedgerKind;
  /** One id per broker process (one MCP client connection). */
  session: string;
  /** The MCP client's own name (clientInfo.name), when it gave one. */
  client: string | null;
  /** Server namespace; null when no server could be resolved. */
  ns: string | null;
  /** The upstream's tool name; null for events that are not about a tool. */
  tool: string | null;
  via?: LedgerVia;
  outcome: LedgerOutcome;
  /** Only on an `error` outcome: the bucket error-category.ts puts it in. */
  category?: ErrorCategory;
  /** Duration in milliseconds (calls and activations). */
  ms?: number;
  /** Serialized size of the result the upstream returned, in UTF-8 bytes;
   *  null when it could not be measured. Never the result itself. */
  bytes?: number | null;
  /** refusal: which policy (`blocked-tool`, `server-policy`, `disabled`,
   *  `profile`, `compliance`, `policy-invalid`, `cap`). activation: what
   *  started it (`prewarm`, `request`). deactivation: why (`explicit`,
   *  `idle`, `config`, `prewarm`). */
  reason?: string;
}

/** What a caller hands record(): everything but the version and timestamp. */
export type CallLedgerInput = Omit<CallLedgerEvent, "v" | "ts">;

export interface CallLedger {
  /** Queue one event. Synchronous, never throws, never blocks on I/O. */
  record(event: CallLedgerInput): void;
  /** Resolves once everything queued so far has been written or dropped.
   *  Never rejects. */
  flush(): Promise<void>;
}

export interface CallLedgerOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Rotation threshold. Tests lower it; production uses the default. */
  maxBytes?: number;
}

export function callLedgerPath(home: string = homedir()): string {
  return path.join(userConfigDir(home), CALL_LEDGER_FILENAME);
}

/** Recording is on unless the opt-out is set or persistence is disabled. */
export function isCallLedgerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isFeatureDisabled(CALL_LEDGER_ENV, env) && !isPersistenceDisabled(env);
}

const NOOP_LEDGER: CallLedger = { record: () => undefined, flush: () => Promise.resolve() };

/** The ledger a ConnectServer starts with. A no-op under a test harness, like
 *  every other background default (see isTestSandbox): a suite that builds a
 *  ConnectServer against the developer's real home must not write there. A
 *  test that wants the real path injects createCallLedger({ home }). */
export function defaultCallLedger(): CallLedger {
  return isTestSandbox() ? NOOP_LEDGER : createCallLedger();
}

function clamp(value: string | null | undefined, max: number): string | null {
  if (typeof value !== "string") return null;
  return value.length > max ? value.slice(0, max) : value;
}

/** The exact line record() writes for `event`, newline included. Fields are
 *  copied one by one from the known shape -- never spread -- so a caller that
 *  passes a wider object cannot smuggle an extra field onto disk, and string
 *  fields are clamped so one line stays far below a single append's size. */
export function formatLedgerLine(event: CallLedgerInput, nowMs: number): string {
  const line: CallLedgerEvent = {
    v: CALL_LEDGER_SCHEMA_VERSION,
    ts: new Date(nowMs).toISOString(),
    kind: event.kind,
    session: clamp(event.session, 64) ?? "",
    client: clamp(event.client, 64),
    ns: clamp(event.ns, 128),
    tool: clamp(event.tool, 128),
    ...(event.via !== undefined ? { via: event.via } : {}),
    outcome: event.outcome,
    ...(event.category !== undefined ? { category: event.category } : {}),
    ...(typeof event.ms === "number" && Number.isFinite(event.ms) ? { ms: Math.max(0, Math.round(event.ms)) } : {}),
    ...(event.bytes !== undefined
      ? { bytes: typeof event.bytes === "number" && Number.isFinite(event.bytes) ? event.bytes : null }
      : {}),
    ...(event.reason !== undefined ? { reason: clamp(event.reason, 32) ?? "" } : {}),
  };
  return `${JSON.stringify(line)}\n`;
}

async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    // ENOENT (first write) or any stat error: treat as empty and let the
    // append attempt proceed or fail quietly.
    return 0;
  }
}

/** Move an over-cap ledger aside. Locked so two panes do not both rotate, and
 *  re-checked inside the lock: the loser of that race would otherwise rename
 *  the winner's fresh, nearly empty file over the generation just rotated.
 *  Every failure is the caller's to swallow. */
async function rotate(file: string, maxBytes: number): Promise<void> {
  await withFileLock(
    file,
    { lockWaitMs: ROTATE_LOCK_WAIT_MS },
    (lockPath) => `call ledger rotation lock busy at ${lockPath}`,
    async () => {
      if ((await sizeOf(file)) < maxBytes) return;
      await rename(file, `${file}${CALL_LEDGER_ROTATED_SUFFIX}`);
    },
  );
}

async function appendLines(file: string, chunk: string, maxBytes: number): Promise<void> {
  let size = await sizeOf(file);
  if (size >= maxBytes) {
    try {
      await rotate(file, maxBytes);
    } catch {
      // Lock timeout, or the rename refused (win32 EPERM / EBUSY while another
      // pane is mid-append or a scanner holds the file). Append anyway; the
      // next write tries again.
    }
    size = await sizeOf(file);
  }
  // Rotation has kept failing. Stop growing rather than fill the disk.
  if (size >= maxBytes * 2) return;
  // Born owner-only, as foundry.ts and secrets-audit.ts do: the names of the
  // servers and tools a user runs are theirs. `mode` applies only to what
  // these calls create.
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, chunk, { encoding: "utf8", mode: 0o600 });
}

export function createCallLedger(opts: CallLedgerOptions = {}): CallLedger {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const maxBytes = opts.maxBytes ?? MAX_CALL_LEDGER_BYTES;
  const file = callLedgerPath(opts.home ?? homedir());
  let pending: string[] = [];
  let draining: Promise<void> | null = null;

  // One drain at a time, and each pass writes everything queued as ONE
  // append: order is preserved, and a burst of calls costs one write rather
  // than one per call.
  const drain = async (): Promise<void> => {
    while (pending.length > 0) {
      const chunk = pending.join("");
      pending = [];
      try {
        await appendLines(file, chunk, maxBytes);
      } catch {
        // Swallow everything. The ledger must never break a call.
      }
    }
  };

  return {
    record(event) {
      try {
        if (!isCallLedgerEnabled(env)) return;
        if (pending.length >= MAX_PENDING_LEDGER_LINES) return;
        pending.push(formatLedgerLine(event, now()));
        if (draining === null) {
          draining = drain().finally(() => {
            draining = null;
          });
        }
      } catch {
        // Same contract as the drain: nothing here reaches the caller.
      }
    },
    flush() {
      return draining ?? Promise.resolve();
    },
  };
}

function isLedgerEvent(v: unknown): v is CallLedgerEvent {
  if (!v || typeof v !== "object") return false;
  const e = v as Record<string, unknown>;
  return (
    e.v === CALL_LEDGER_SCHEMA_VERSION &&
    typeof e.ts === "string" &&
    typeof e.kind === "string" &&
    (LEDGER_KINDS as readonly string[]).includes(e.kind) &&
    typeof e.outcome === "string" &&
    (e.ns === null || typeof e.ns === "string") &&
    (e.tool === null || typeof e.tool === "string")
  );
}

/** Parse ledger text into events, in file order. Blank lines, a torn tail
 *  line, anything that is not JSON and any line from a schema version this
 *  build does not know are skipped rather than failing the read. */
export function parseLedgerLines(text: string): CallLedgerEvent[] {
  const out: CallLedgerEvent[] = [];
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isLedgerEvent(parsed)) out.push(parsed);
  }
  return out;
}

async function readLedgerFile(file: string): Promise<Buffer | null> {
  try {
    return await readFile(file);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === "ENOENT") return null;
    throw new Error(`could not read the call ledger at ${file} (${e.code ?? e.message})`);
  }
}

export interface CallLedgerSnapshot {
  /** Rotated generation first, then the current file: oldest event first. */
  events: CallLedgerEvent[];
  /** Bytes of the CURRENT file this snapshot covers, for a reader that goes
   *  on to follow it. 0 when it does not exist. */
  currentBytes: number;
  /** False when neither file exists. */
  exists: boolean;
}

/** Read both generations. ENOENT on either is "not there"; any other read
 *  error throws, naming the path and the errno. */
export async function readCallLedgerSnapshot(home: string = homedir()): Promise<CallLedgerSnapshot> {
  const file = callLedgerPath(home);
  const rotated = await readLedgerFile(`${file}${CALL_LEDGER_ROTATED_SUFFIX}`);
  const current = await readLedgerFile(file);
  return {
    events: [
      ...(rotated ? parseLedgerLines(rotated.toString("utf8")) : []),
      ...(current ? parseLedgerLines(current.toString("utf8")) : []),
    ],
    currentBytes: current ? current.length : 0,
    exists: rotated !== null || current !== null,
  };
}

/** Is the event at or after `sinceMs`? An unparseable timestamp is kept out. */
export function isLedgerEventSince(event: CallLedgerEvent, sinceMs: number): boolean {
  const t = Date.parse(event.ts);
  return Number.isFinite(t) && t >= sinceMs;
}

/** The recorded events, oldest first; only those at or after `sinceMs` when
 *  it is given. [] when no ledger exists. */
export async function readCallLedger(opts: { home?: string; sinceMs?: number } = {}): Promise<CallLedgerEvent[]> {
  const { events } = await readCallLedgerSnapshot(opts.home ?? homedir());
  const sinceMs = opts.sinceMs;
  return sinceMs === undefined ? events : events.filter((e) => isLedgerEventSince(e, sinceMs));
}

export interface LedgerServerSummary {
  server: string;
  /** Calls the upstream answered (ok + error). */
  calls: number;
  errors: number;
  /** errors / calls, 0..1. */
  errorRate: number;
  p50Ms: number | null;
  p95Ms: number | null;
  topTools: Array<{ tool: string; calls: number }>;
}

export interface LedgerSummary {
  servers: LedgerServerSummary[];
  refusals: number;
  activations: { ok: number; failed: number };
  deactivations: number;
}

/** How many tools a server's `topTools` lists. */
export const LEDGER_TOP_TOOLS = 5;

/** Nearest-rank percentile of an ASCENDING list; null when it is empty. */
export function percentile(sortedAsc: readonly number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  return sortedAsc[Math.min(sortedAsc.length, Math.max(1, rank)) - 1];
}

/** Per-server call counts, error rate, latency percentiles and most-used
 *  tools. Only `call` events the upstream ANSWERED count (ok / error): a
 *  routing fault or a client cancel is not an observation of the server, the
 *  same rule the broker's own health counters follow. */
export function summarizeLedger(events: readonly CallLedgerEvent[]): LedgerSummary {
  const byServer = new Map<string, { calls: number; errors: number; ms: number[]; tools: Map<string, number> }>();
  let refusals = 0;
  let deactivations = 0;
  const activations = { ok: 0, failed: 0 };
  for (const e of events) {
    if (e.kind === "refusal") refusals++;
    else if (e.kind === "deactivation") deactivations++;
    else if (e.kind === "activation") {
      if (e.outcome === "ok") activations.ok++;
      else activations.failed++;
    } else if (e.outcome === "ok" || e.outcome === "error") {
      const server = e.ns ?? "(unknown)";
      let s = byServer.get(server);
      if (!s) {
        s = { calls: 0, errors: 0, ms: [], tools: new Map() };
        byServer.set(server, s);
      }
      s.calls++;
      if (e.outcome === "error") s.errors++;
      if (typeof e.ms === "number" && Number.isFinite(e.ms)) s.ms.push(e.ms);
      if (e.tool !== null) s.tools.set(e.tool, (s.tools.get(e.tool) ?? 0) + 1);
    }
  }
  const servers: LedgerServerSummary[] = [...byServer].map(([server, s]) => {
    const ms = [...s.ms].sort((a, b) => a - b);
    return {
      server,
      calls: s.calls,
      errors: s.errors,
      errorRate: s.calls === 0 ? 0 : s.errors / s.calls,
      p50Ms: percentile(ms, 50),
      p95Ms: percentile(ms, 95),
      topTools: [...s.tools]
        .map(([tool, calls]) => ({ tool, calls }))
        .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
        .slice(0, LEDGER_TOP_TOOLS),
    };
  });
  servers.sort((a, b) => b.calls - a.calls || a.server.localeCompare(b.server));
  return { servers, refusals, activations, deactivations };
}
