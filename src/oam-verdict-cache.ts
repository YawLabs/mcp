// Cross-process cache of `oam --version` answers, keyed by the binary's
// identity (absolute path + size + mtime).
//
// Why it exists: every yaw-mcp process probes oam once before its first
// oam-hosted spawn, and the probe is a process start. Measured 2026-10-09
// (perf study m3): with 8 aggregators cold-starting together on a saturated
// box, that probe outlived its timeout -- twice -- in 37 of 260 aggregators,
// and each of those hosted its sidecars on node for the rest of its life. The
// answer it was waiting for never changes for a given binary, so it is asked
// once per binary and remembered here; a self-update or a different OAM_BIN
// changes the identity and is probed afresh. Two bounds cover the case where
// the identity does NOT change -- PATH resolving to a wrapper or shim whose
// bytes stay put while the runtime behind it is updated: an entry lapses after
// OAM_VERDICT_MAX_AGE_MS, and the caller (oam-spawn.ts probeOam) never trusts a
// cached answer below MIN_OAM_VERSION, so an update is noticed on the next
// launch rather than the next day.
//
// What is stored is only what a CLEAN `--version` exit printed (the parsed
// version, or null when nothing version-shaped came out). Timeouts, non-zero
// exits and spawn errors are never written: they describe the moment, not the
// binary, and the next launch must ask again. The MIN_OAM_VERSION gate runs on
// the cached version at read time, so raising the floor needs no invalidation.
//
// Best-effort in both directions. A missing, unreadable or malformed file is a
// miss, and so is a malformed entry inside a readable one (the next write
// drops it); a failed write is silent beyond a debug line. Concurrent writers (N
// brokers sharing a home) race read-modify-write on the whole file; the loser
// at worst drops another binary's entry, which costs one re-probe.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { atomicWriteFile } from "./atomic-write.js";
import { log } from "./logger.js";
import { userConfigDir } from "./paths.js";
import { isPersistenceDisabled } from "./persistence.js";

export const OAM_VERDICT_FILENAME = "oam-probe.json";
const SCHEMA = 1;
/** Bound on remembered binaries. Real machines have one or two oam builds; a
 *  developer cycling through local builds should not grow the file forever. */
const MAX_ENTRIES = 16;

/** The identity a verdict is valid for. */
export interface OamBinaryIdentity {
  path: string;
  size: number;
  mtimeMs: number;
}

interface StoredEntry {
  size: number;
  mtimeMs: number;
  version: string | null;
  probedAt: string;
}

interface StoredFile {
  schema: number;
  entries: Record<string, StoredEntry>;
}

function verdictFile(): string {
  return path.join(userConfigDir(), OAM_VERDICT_FILENAME);
}

/** Identity of the file at `absPath`, or null when it cannot be stat'ed (in
 *  which case nothing is read or written for it). */
export function oamBinaryIdentity(absPath: string): OamBinaryIdentity | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile()) return null;
    return { path: absPath, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

/** A stored entry with every field the reader and the writer rely on. */
function isStoredEntry(value: unknown): value is StoredEntry {
  if (typeof value !== "object" || value === null) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.size === "number" &&
    typeof e.mtimeMs === "number" &&
    (e.version === null || typeof e.version === "string") &&
    typeof e.probedAt === "string"
  );
}

/** The file's well-shaped entries. Anything else in it -- a null, a number, an
 *  entry missing a field, an `entries` that is an array -- is DROPPED rather
 *  than returned: the writer sorts on each entry's fields, so one damaged
 *  value used to throw there, and since the write is what replaces the file,
 *  the damage then outlived every later write and each process re-ran the
 *  probe. Dropping it here means the next write heals the file. */
function readFileEntries(): Record<string, StoredEntry> {
  try {
    const parsed = JSON.parse(readFileSync(verdictFile(), "utf8")) as Partial<StoredFile> | null;
    if (!parsed || parsed.schema !== SCHEMA || typeof parsed.entries !== "object" || parsed.entries === null) {
      return {};
    }
    if (Array.isArray(parsed.entries)) return {};
    const entries: Record<string, StoredEntry> = {};
    for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (isStoredEntry(value)) entries[key] = value;
    }
    return entries;
  } catch {
    return {};
  }
}

/** Key on the path as Windows compares it: case-insensitively there. */
function keyOf(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

/** How long a verdict stands even while the identity still matches. The
 *  identity is the file PATH resolves to, and that is not always the runtime:
 *  a wrapper script or a shim whose own bytes never change keeps the same
 *  size and mtime across `oam self-update` (or a downgrade) of the binary it
 *  execs, so without an age bound a stale answer would stand forever. A day
 *  keeps the cold-start saving (one probe per binary per day, not per launch)
 *  while bounding how long such a shim can be described wrongly. */
export const OAM_VERDICT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The remembered `--version` answer for this exact binary: a version string,
 * null for "exited cleanly with nothing parsable", or undefined for a miss.
 * An entry older than OAM_VERDICT_MAX_AGE_MS -- or one whose probedAt does not
 * parse, or lies in the future -- is a miss: the next write replaces it.
 */
export function readOamVerdict(id: OamBinaryIdentity, now: number = Date.now()): string | null | undefined {
  if (isPersistenceDisabled()) return undefined;
  const entry = readFileEntries()[keyOf(id.path)];
  if (!entry || entry.size !== id.size || entry.mtimeMs !== id.mtimeMs) return undefined;
  const age = now - Date.parse(entry.probedAt);
  if (!(age >= 0 && age <= OAM_VERDICT_MAX_AGE_MS)) return undefined;
  return entry.version;
}

/** Remember a clean `--version` answer. Fire-and-forget; never throws. */
export async function writeOamVerdict(id: OamBinaryIdentity, version: string | null): Promise<void> {
  if (isPersistenceDisabled()) return;
  try {
    const entries = readFileEntries();
    entries[keyOf(id.path)] = { size: id.size, mtimeMs: id.mtimeMs, version, probedAt: new Date().toISOString() };
    // Newest MAX_ENTRIES only.
    const kept = Object.entries(entries)
      .sort((a, b) => String(b[1].probedAt).localeCompare(String(a[1].probedAt)))
      .slice(0, MAX_ENTRIES);
    const file: StoredFile = { schema: SCHEMA, entries: Object.fromEntries(kept) };
    await atomicWriteFile(verdictFile(), `${JSON.stringify(file, null, 2)}\n`);
  } catch (err) {
    log("debug", "could not record the oam --version verdict; the next launch probes again", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
