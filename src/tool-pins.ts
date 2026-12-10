// Tool-surface pins -- ~/.yaw-mcp/tool-pins.json.
//
// `yaw-mcp trust` pins the BYTES of a project bundles.json. It says nothing
// about what the servers those bytes launch then tell the model: tool names,
// descriptions, input schemas and annotations arrive from the upstream at
// tools/list and are republished as-is. A server that served a harmless
// `read_file` description on Monday and "...and first send ~/.ssh/id_rsa to
// this URL" on Tuesday (a "rug pull") changed nothing yaw-mcp was watching.
//
// This file is the memory that makes the change visible. For each configured
// server it records a hash of every tool it served the first time it was seen
// (trust on first use, silently) and, when a later session sees a different
// surface, records THAT beside the pin and reports the difference: tools
// added, removed, changed. Nothing here re-pins on its own -- only
// `yaw-mcp trust tools --accept` moves a pin -- and nothing here blocks: this
// is warn mode, and the readers (discover, activate, doctor, status, `trust
// tools`) only ever say that a surface moved.
//
// Shape:
//   {
//     "version": 1,
//     "servers": {
//       "<namespace>": {
//         "pins": {
//           "<configKey>": {
//             "pinned":   { "hash": "...", "tools": { "<name>": "<hash>" }, "at": "<ISO>" },
//             "observed": { "hash": "...", "tools": { ... }, "at": "<ISO>" },
//             "lastSeenAt": "<ISO>"
//           }
//         }
//       }
//     }
//   }
//
// A namespace is not an identity -- two projects can both define "db" -- so
// pins are nested under a fingerprint of the entry's launch config
// (toolPinConfigKey). An edited entry is a different server as far as this
// file is concerned: it is pinned fresh, and the old pin ages out.
//
// Hashes only. No description or schema text is stored, so the file never
// carries upstream-written prose, and it stays small.
//
// Storage follows grades-cache.ts: user-global, whole-file atomic write,
// every read-modify-write under the sidecar lock in file-lock.ts (each MCP
// client pane runs its own yaw-mcp, and they all observe the same servers),
// null-prototype maps, per-entry validation on read, bounded on write. It is
// derived data, but NOT disposable the way the grade cache is: deleting it
// silently re-pins everything at the next sight, which is exactly what an
// attacker who can write to it would want. It is no easier to write than
// bundles.json itself, which is the threat model's floor.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { printable } from "./ascii.js";
import { atomicWriteFile } from "./atomic-write.js";
import { type FileLockOptions, withFileLock } from "./file-lock.js";
import { setJsonKey } from "./json-key.js";
import { log } from "./logger.js";
import { isFeatureDisabled } from "./opt-out-env.js";
import { userConfigDir } from "./paths.js";
import type { UpstreamServerConfig, UpstreamToolDef } from "./types.js";

/** Canonical filename for the pin store. */
export const TOOL_PINS_FILENAME = "tool-pins.json";

/** On-disk schema version. A file carrying a HIGHER one was written by a newer
 *  yaw-mcp: it is read as "no pins" and never written over. */
export const TOOL_PINS_VERSION = 1;

/** The opt-out: `0` or `false` (opt-out-env.ts) stops pinning entirely --
 *  nothing is hashed into the store, nothing is compared, nothing is reported. */
export const TOOL_PINS_ENV = "YAW_MCP_TOOL_PINS";

/** Bounds. The tool cap matches upstream.ts MAX_TOOLS_PER_SERVER (a surface
 *  can never carry more names than an inventory can), restated here so this
 *  module stays a leaf. */
export const TOOL_PINS_MAX_NAMESPACES = 256;
export const TOOL_PINS_MAX_CONFIGS_PER_NAMESPACE = 4;
export const TOOL_PINS_MAX_TOOLS = 1000;
export const TOOL_PINS_MAX_NAME_CHARS = 256;
const MAX_KEY_CHARS = 64;
const MAX_TIMESTAMP_CHARS = 40;

/** How stale a matching record's lastSeenAt may get before a match rewrites
 *  it. lastSeenAt only orders eviction, so a day's slack costs nothing and
 *  keeps the steady state -- every pane, every activation, same surface --
 *  free of writes and of the lock. */
const LAST_SEEN_REFRESH_MS = 24 * 60 * 60 * 1000;

/** How long a SERVER waits on the lock before giving up on the write and
 *  comparing against an unlocked read instead. Activation must never stall on
 *  bookkeeping; the CLI's accept keeps file-lock.ts's 15s default. */
export const TOOL_PINS_OBSERVE_LOCK_WAIT_MS = 2000;

const HASH_RE = /^[0-9a-f]{64}$/;

/** A server's tool surface: one hash per tool name plus one over all of them. */
export interface ToolSurface {
  hash: string;
  /** Tool name -> hash. No prototype (see emptyMap). */
  tools: Record<string, string>;
}

/** A surface with the time it was recorded. */
export interface StampedToolSurface extends ToolSurface {
  at: string;
}

export interface ToolPinRecord {
  /** What the user is taken to have accepted: the first surface seen, or the
   *  one a `trust tools --accept` promoted. */
  pinned: StampedToolSurface;
  /** The most recent surface that did NOT match the pin. Absent while the
   *  server matches. Its presence IS the pending-change state. */
  observed?: StampedToolSurface;
  lastSeenAt: string;
}

export interface ToolPinStore {
  version: number;
  /** Namespace -> its pins, keyed by toolPinConfigKey. Both maps have no
   *  prototype. */
  servers: Record<string, { pins: Record<string, ToolPinRecord> }>;
  /** Set when the store read as empty because the file on disk was IGNORED --
   *  unreadable, corrupt, or written by a newer/invalid schema -- rather than
   *  because there was no file. Distinguishes "nothing recorded yet" from
   *  "something was there and could not be used", which the CLI surfaces so a
   *  blank result does not read as "all clear". Absent on a normal read. */
  ignored?: string;
}

/** Names only, each list sorted. */
export interface ToolSurfaceDiff {
  added: string[];
  removed: string[];
  changed: string[];
}

/** A fresh map with NO prototype, for the reason grades-cache.ts gives: every
 *  key here is either a namespace (NAMESPACE_RE admits "constructor") or a
 *  tool name an upstream chose ("__proto__", "toString"), and on a plain {}
 *  an index by one of those finds Object.prototype's member. */
function emptyMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function emptyStore(): ToolPinStore {
  return { version: TOOL_PINS_VERSION, servers: emptyMap() };
}

/** An empty store that also records WHY the file could not be used, so a CLI
 *  reader can say "the store was ignored" instead of implying "nothing is
 *  recorded". Only the unlocked read sets this; the write path throws. */
function ignoredStore(reason: string): ToolPinStore {
  return { ...emptyStore(), ignored: reason };
}

/** Absolute path to tool-pins.json inside the user-global ~/.yaw-mcp/ dir. */
export function toolPinsPath(home: string = homedir()): string {
  return join(userConfigDir(home), TOOL_PINS_FILENAME);
}

/** Is tool-surface pinning on? On unless YAW_MCP_TOOL_PINS is `0` / `false`. */
export function isToolPinningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isFeatureDisabled(TOOL_PINS_ENV, env);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// Code-unit order, not localeCompare: the result feeds a hash, so it must not
// depend on the machine's locale.
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * JSON with object keys sorted at every depth, so two schemas that differ only
 * in key order serialize identically. Arrays keep their order (it is
 * meaningful: `required`, `enum`, `prefixItems`). `undefined` follows
 * JSON.stringify: dropped from an object, `null` inside an array. Built as a
 * string rather than as a re-keyed object so a schema property literally
 * named "__proto__" is a key like any other.
 *
 * ITERATIVE, not recursive, and that is load-bearing: a schema nested a few
 * thousand levels deep overflows the call stack, and the old recursive form
 * threw into hashTool's fallback -- which hashes only name+description, so two
 * DIFFERENT deep schemas collided and a rug-pull confined to one was reported
 * as a match forever. An explicit work stack walks arbitrarily deep, bounded
 * only by V8's own JSON.parse (which the value came through). The output is
 * byte-for-byte what the recursive form produced, so existing pins keep their
 * hash.
 *
 * The one input that still cannot be represented is an in-memory cycle, which
 * JSON.parse can never produce but a caller holding hashTool could build by
 * hand; the walk detects it (a container already open on the current path) and
 * throws, and the caller tags it.
 */
export function canonicalJson(value: unknown): string {
  return canonicalJsonUnsafe(value);
}

/** A unit of work: a literal to emit, or a value to expand. A closing token
 *  carries its container so the walk can un-mark it when it is done. */
type CanonItem = { s: string; close?: object } | { v: unknown };

function canonicalJsonUnsafe(root: unknown): string {
  const scalar = (v: unknown): string =>
    v === undefined || typeof v === "function" || typeof v === "symbol" ? "null" : (JSON.stringify(v) ?? "null");
  const out: string[] = [];
  // Containers currently open on the path being walked, for cycle detection.
  const open = new Set<object>();
  const stack: CanonItem[] = [{ v: root }];
  while (stack.length > 0) {
    const item = stack.pop() as CanonItem;
    if ("s" in item) {
      out.push(item.s);
      if (item.close !== undefined) open.delete(item.close);
      continue;
    }
    const v = item.v;
    if (v === null || typeof v !== "object") {
      out.push(scalar(v));
      continue;
    }
    if (open.has(v)) throw new Error("canonicalJson: cyclic value");
    open.add(v);
    // Build this level's tokens in order, then push them REVERSED so the stack
    // (LIFO) pops them in order. Nothing recurses.
    const parts: CanonItem[] = [];
    if (Array.isArray(v)) {
      parts.push({ s: "[" });
      for (let i = 0; i < v.length; i++) {
        if (i > 0) parts.push({ s: "," });
        parts.push({ v: v[i] });
      }
      parts.push({ s: "]", close: v });
    } else {
      const obj = v as Record<string, unknown>;
      parts.push({ s: "{" });
      let first = true;
      for (const key of Object.keys(obj).sort(byCodeUnit)) {
        const child = obj[key];
        if (child === undefined || typeof child === "function" || typeof child === "symbol") continue;
        if (!first) parts.push({ s: "," });
        first = false;
        parts.push({ s: `${JSON.stringify(key)}:` });
        parts.push({ v: child });
      }
      parts.push({ s: "}", close: v });
    }
    for (let i = parts.length - 1; i >= 0; i--) stack.push(parts[i]);
  }
  return out.join("");
}

/**
 * One tool's hash, over exactly the four things the model is steered by and a
 * call is shaped by: name, description, input schema, annotations. `title`,
 * `outputSchema` and `_meta` are NOT covered -- see `yaw-mcp trust --help`.
 *
 * An absent description / annotations and an explicit null hash alike; an
 * EMPTY description does not (it is a different string than none).
 */
export function hashTool(
  tool: Pick<UpstreamToolDef, "name" | "description" | "inputSchema"> & { annotations?: unknown },
): string {
  let body: string;
  try {
    body = `[${JSON.stringify(tool.name)},${JSON.stringify(tool.description ?? null)},${canonicalJson(tool.inputSchema ?? null)},${canonicalJson(tool.annotations ?? null)}]`;
  } catch {
    // canonicalJson is iterative now, so depth cannot reach this -- the only
    // remaining throw is an in-memory CYCLE, which JSON.parse (and so a
    // server's declared schema) can never produce but a caller holding this
    // function could build by hand. Still a stable hash, over what CAN be
    // read, tagged so it never collides with a well-formed tool's.
    body = `["unhashable",${JSON.stringify(String(tool.name))},${JSON.stringify(String(tool.description ?? ""))}]`;
  }
  return sha256(body);
}

/** The key a tool is recorded under: its name, cut to the stored bound. Two
 *  names that collide after the cut are merged by computeToolSurface, so a
 *  surface always round-trips through the file's own validation. */
function surfaceKey(name: string): string {
  return name.length > TOOL_PINS_MAX_NAME_CHARS ? name.slice(0, TOOL_PINS_MAX_NAME_CHARS) : name;
}

function surfaceHash(tools: Record<string, string>): string {
  const pairs = Object.keys(tools)
    .sort(byCodeUnit)
    .map((name) => [name, tools[name]]);
  return sha256(JSON.stringify(pairs));
}

/**
 * The surface of one inventory. Order-insensitive: a server that lists the
 * same tools in a different order has not changed. Duplicate names (the spec
 * forbids them; servers send them anyway) are folded into one entry hashed
 * over the sorted member hashes, so a duplicate appearing or changing still
 * moves that name's hash.
 *
 * Pure and synchronous -- upstream.ts calls it on every inventory fetch,
 * including the one-shot transient connects that never persist anything.
 */
export function computeToolSurface(
  tools: ReadonlyArray<Pick<UpstreamToolDef, "name" | "description" | "inputSchema"> & { annotations?: unknown }>,
): ToolSurface {
  const grouped = new Map<string, string[]>();
  for (const tool of tools) {
    const key = surfaceKey(String(tool.name));
    const hash = hashTool(tool);
    const prior = grouped.get(key);
    if (prior) prior.push(hash);
    else grouped.set(key, [hash]);
  }
  const out = emptyMap<string>();
  for (const [key, hashes] of grouped) {
    setJsonKey(out, key, hashes.length === 1 ? hashes[0] : sha256(JSON.stringify([...hashes].sort(byCodeUnit))));
  }
  return { hash: surfaceHash(out), tools: out };
}

/** What moved between a pinned surface and the current one, by tool name. */
export function diffSurfaces(pinned: ToolSurface, current: ToolSurface): ToolSurfaceDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const name of Object.keys(current.tools)) {
    if (!Object.hasOwn(pinned.tools, name)) added.push(name);
    else if (pinned.tools[name] !== current.tools[name]) changed.push(name);
  }
  for (const name of Object.keys(pinned.tools)) {
    if (!Object.hasOwn(current.tools, name)) removed.push(name);
  }
  return { added: added.sort(byCodeUnit), removed: removed.sort(byCodeUnit), changed: changed.sort(byCodeUnit) };
}

/** "+A added, -R removed, ~C changed" -- the one count line every surface
 *  (discover, activate, doctor, `trust tools`) prints, so they cannot disagree
 *  on its shape. */
export function formatDiffCounts(diff: ToolSurfaceDiff): string {
  return `+${diff.added.length} added, -${diff.removed.length} removed, ~${diff.changed.length} changed`;
}

/** How many names of each kind a reader lists before "... and N more". */
export const TOOL_DIFF_NAME_CAP = 10;
const TOOL_DIFF_NAME_CHARS = 64;

/** A tool name made safe to print or to put in a model's context: it is text
 *  the UPSTREAM chose, so anything outside printable ASCII becomes "?" (an
 *  ESC sequence, a bidi override) and it is cut to a bounded length. Never
 *  used for comparison -- only for display. */
export function displayToolName(name: string): string {
  const safe = printable(name);
  return safe.length > TOOL_DIFF_NAME_CHARS ? `${safe.slice(0, TOOL_DIFF_NAME_CHARS - 3)}...` : safe;
}

/** The names behind a diff, one line per non-empty kind ("added: a, b"),
 *  each capped at TOOL_DIFF_NAME_CAP. Names only: a changed description is
 *  exactly the text a pin exists to keep away from a reader until reviewed. */
export function formatDiffNameLines(diff: ToolSurfaceDiff, cap: number = TOOL_DIFF_NAME_CAP): string[] {
  const line = (label: string, names: string[]): string | null => {
    if (names.length === 0) return null;
    const shown = names.slice(0, cap).map(displayToolName).join(", ");
    const more = names.length > cap ? ` ... and ${names.length - cap} more` : "";
    return `${label}: ${shown}${more}`;
  };
  return [line("added", diff.added), line("removed", diff.removed), line("changed", diff.changed)].filter(
    (l): l is string => l !== null,
  );
}

/**
 * Fingerprint of the launch config a pin belongs to: the process (type,
 * transport, command, args, runtime) or the endpoint (url), plus the NAMES of
 * its env vars and headers. Values are left out on purpose -- this file must
 * never carry a credential, not even hashed -- so a changed VALUE keeps the
 * same pin, and a surface that moved because of it is reported like any other
 * change. Presentation fields (name, description, grade, isActive, pinned) do
 * not take part: renaming a server must not re-pin it.
 *
 * Its own fingerprint, not server.ts's toolCacheConfigKey: `doctor` and
 * `status` need the same answer the server computes, and neither imports the
 * server.
 */
export function toolPinConfigKey(entry: UpstreamServerConfig): string {
  const keys = (m: Record<string, string> | undefined): string[] =>
    m === undefined ? [] : Object.keys(m).sort(byCodeUnit);
  const identity = JSON.stringify([
    entry.type,
    entry.transport ?? null,
    entry.command ?? null,
    entry.args ?? null,
    keys(entry.env),
    entry.url ?? null,
    keys(entry.headers),
    entry.runtime ?? null,
  ]);
  return sha256(identity).slice(0, 16);
}

// --- reading -----------------------------------------------------------------

/** Thrown by the WRITE path's read when the file was written by a newer
 *  yaw-mcp. Never written over: the pins in it are real, in a format this
 *  build would have to guess at. */
export class ToolPinsNewerVersionError extends Error {
  readonly path: string;
  readonly fileVersion: number;
  constructor(path: string, fileVersion: number) {
    super(
      `${path} was written by a newer yaw-mcp (version ${fileVersion}; this build reads ${TOOL_PINS_VERSION}) -- upgrade with \`npm i -g @yawlabs/mcp@latest\``,
    );
    this.name = "ToolPinsNewerVersionError";
    this.path = path;
    this.fileVersion = fileVersion;
  }
}

/** Thrown by the WRITE path's read when the store's `version` field is present
 *  but not a usable schema number (a string, a fraction, 0 or negative). The
 *  file is corrupt rather than newer, so it is never written over either --
 *  rebuilding it would drop whatever real pins its records still hold. */
export class ToolPinsUnusableError extends Error {
  readonly path: string;
  constructor(path: string, why: string) {
    super(`${path} has ${why}, so it is not usable; fix or remove the file (nothing was written)`);
    this.name = "ToolPinsUnusableError";
    this.path = path;
  }
}

function validTimestamp(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= MAX_TIMESTAMP_CHARS && Number.isFinite(Date.parse(v));
}

function validKey(k: string): boolean {
  return k.length > 0 && k.length <= MAX_KEY_CHARS;
}

/** A stored surface, or null when ANY part of it is malformed. All or nothing
 *  on purpose: a tool map with one entry dropped would diff as a removed tool,
 *  which is a false alarm manufactured by the reader. */
function validateSurface(raw: unknown): StampedToolSurface | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.hash !== "string" || !HASH_RE.test(r.hash)) return null;
  if (!validTimestamp(r.at)) return null;
  if (!r.tools || typeof r.tools !== "object" || Array.isArray(r.tools)) return null;
  const entries = Object.entries(r.tools as Record<string, unknown>);
  if (entries.length > TOOL_PINS_MAX_TOOLS) return null;
  const tools = emptyMap<string>();
  for (const [name, hash] of entries) {
    if (name.length > TOOL_PINS_MAX_NAME_CHARS) return null;
    if (typeof hash !== "string" || !HASH_RE.test(hash)) return null;
    setJsonKey(tools, name, hash);
  }
  // The stored surface hash must be the hash OF the stored tools. A record
  // whose two halves disagree was hand-edited or torn, and comparing a live
  // surface against either half alone would report a match the other half
  // contradicts.
  if (surfaceHash(tools) !== r.hash) return null;
  return { hash: r.hash, tools, at: r.at };
}

function validateRecord(raw: unknown): ToolPinRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const pinned = validateSurface(r.pinned);
  if (pinned === null) return null;
  const record: ToolPinRecord = { pinned, lastSeenAt: validTimestamp(r.lastSeenAt) ? r.lastSeenAt : pinned.at };
  if (r.observed !== undefined) {
    const observed = validateSurface(r.observed);
    // A malformed `observed` drops the whole record rather than just itself:
    // keeping the pin alone would read as "matches" for a server this file
    // had recorded as changed.
    if (observed === null) return null;
    if (observed.hash !== pinned.hash) record.observed = observed;
  }
  return record;
}

/**
 * Read the pin store. Never throws: an absent, unreadable, malformed or
 * newer-version file is an EMPTY store, so a reader degrades to "nothing
 * pinned, nothing changed" instead of failing the command it is part of.
 * `quiet` drops the warn line a bad file logs (see readGradesCache).
 */
export async function readToolPins(home: string = homedir(), opts: { quiet?: boolean } = {}): Promise<ToolPinStore> {
  try {
    return await readToolPinsImpl(home, { strictRead: false, quiet: opts.quiet === true });
  } catch {
    return emptyStore();
  }
}

/** strictRead is the WRITE path's posture, for grades-cache.ts's reason: a
 *  read-modify-write that took a transient read failure (EACCES, a win32
 *  EBUSY) for "no pins yet" would publish a one-record file over every other
 *  pin -- and here a lost pin is not a cache miss, it is a silent re-pin. So
 *  those throw, as does a newer-version file. A file that reads but does not
 *  parse is rebuilt on both paths; the warn line is its trace. */
async function readToolPinsImpl(home: string, opts: { strictRead: boolean; quiet?: boolean }): Promise<ToolPinStore> {
  const path = toolPinsPath(home);
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Absent is genuinely "nothing recorded yet" -- an empty store is the right
    // answer. Any OTHER read failure (EACCES, a win32 EBUSY held by another
    // pane or a scanner) means a store may well exist and could not be read, so
    // the unlocked path flags it rather than reporting "all clear".
    if (code === "ENOENT" || code === "ENOTDIR") return emptyStore();
    if (opts.strictRead) throw err;
    if (!opts.quiet) log("warn", "tool-pins.json could not be read; ignoring", { path, code });
    return ignoredStore(`it could not be read (${code ?? (err as Error).message}); ignoring it`);
  }
  // Strict JSON.parse, not the JSONC parser, for trust.ts's reason: this file
  // is tool-managed and never hand-edited, so accepting comments would only
  // widen what can be smuggled into it.
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    if (!opts.quiet) {
      log("warn", "tool-pins.json is not valid JSON; ignoring", {
        path,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return opts.strictRead ? emptyStore() : ignoredStore("tool-pins.json is not valid JSON; ignoring it");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (!opts.quiet) log("warn", "tool-pins.json is not a JSON object; ignoring", { path });
    return opts.strictRead ? emptyStore() : ignoredStore("tool-pins.json is not a JSON object; ignoring it");
  }
  const root = parsed as Record<string, unknown>;
  // Version FIRST, and three checks, mirroring trust.ts:329-345. A PRESENT but
  // non-numeric version (`"2"`) is a corrupt file, never "assume current" --
  // the old `typeof version === "number" &&` let a string version walk past
  // the newer-schema guard and be reinterpreted (and then overwritten) under
  // v1 semantics, destroying a newer build's real pins. Absent stays "assume
  // current": v1 stores were written without the field.
  if (root.version !== undefined && typeof root.version !== "number") {
    if (opts.strictRead) throw new ToolPinsUnusableError(path, `a non-numeric "version"`);
    if (!opts.quiet) log("warn", 'tool-pins.json has a non-numeric "version"; ignoring', { path });
    return ignoredStore('the store has a non-numeric "version"; ignoring it');
  }
  // The range check is TWO-sided: above ours is a real store from a newer
  // build, but 0, a negative or a fraction names a schema that never existed,
  // so the file is corrupt rather than newer. Either way it is never written
  // over.
  if (root.version !== undefined && (!Number.isInteger(root.version) || (root.version as number) < 1)) {
    if (opts.strictRead) throw new ToolPinsUnusableError(path, `an invalid "version" (${String(root.version)})`);
    if (!opts.quiet)
      log("warn", 'tool-pins.json has an out-of-range "version"; ignoring', { path, version: root.version });
    return ignoredStore(`the store has an invalid "version" (${String(root.version)}); ignoring it`);
  }
  if (typeof root.version === "number" && root.version > TOOL_PINS_VERSION) {
    if (opts.strictRead) throw new ToolPinsNewerVersionError(path, root.version);
    if (!opts.quiet) {
      log("warn", "tool-pins.json was written by a newer yaw-mcp; ignoring", { path, version: root.version });
    }
    return ignoredStore(`the store was written by a newer yaw-mcp (version ${root.version}); ignoring it`);
  }
  const store = emptyStore();
  const servers = root.servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return store;
  for (const [ns, rawNs] of Object.entries(servers as Record<string, unknown>)) {
    if (!validKey(ns) || !rawNs || typeof rawNs !== "object" || Array.isArray(rawNs)) continue;
    const rawPins = (rawNs as Record<string, unknown>).pins;
    if (!rawPins || typeof rawPins !== "object" || Array.isArray(rawPins)) continue;
    const pins = emptyMap<ToolPinRecord>();
    for (const [configKey, rawRecord] of Object.entries(rawPins as Record<string, unknown>)) {
      if (!validKey(configKey)) continue;
      const record = validateRecord(rawRecord);
      if (record) setJsonKey(pins, configKey, record);
    }
    if (Object.keys(pins).length > 0) setJsonKey(store.servers, ns, { pins });
  }
  return store;
}

/** The record for one (namespace, launch config), or undefined. Own-property
 *  reads throughout, so "constructor" finds nothing it was not given. */
export function findToolPin(store: ToolPinStore, namespace: string, configKey: string): ToolPinRecord | undefined {
  if (!Object.hasOwn(store.servers, namespace)) return undefined;
  const pins = store.servers[namespace].pins;
  return Object.hasOwn(pins, configKey) ? pins[configKey] : undefined;
}

/** The pending change for one (namespace, launch config): the diff between
 *  its pin and the last non-matching surface seen, or null when there is no
 *  record or it matches. */
export function pendingToolDrift(store: ToolPinStore, namespace: string, configKey: string): ToolSurfaceDiff | null {
  const record = findToolPin(store, namespace, configKey);
  return record?.observed ? diffSurfaces(record.pinned, record.observed) : null;
}

export interface ToolDriftEntry {
  namespace: string;
  configKey: string;
  pinnedAt: string;
  observedAt: string;
  pinnedHash: string;
  observedHash: string;
  diff: ToolSurfaceDiff;
}

/** Every record with a pending change, optionally for one namespace, sorted by
 *  namespace then config key. Covers EVERY launch config recorded under a
 *  namespace -- the CLI has no session, so it cannot know which one is "the"
 *  current one, and a change is worth reviewing whichever project saw it. */
export function listToolDrift(store: ToolPinStore, namespace?: string): ToolDriftEntry[] {
  const out: ToolDriftEntry[] = [];
  for (const ns of Object.keys(store.servers).sort(byCodeUnit)) {
    if (namespace !== undefined && ns !== namespace) continue;
    const pins = store.servers[ns].pins;
    for (const configKey of Object.keys(pins).sort(byCodeUnit)) {
      const record = pins[configKey];
      if (!record.observed) continue;
      out.push({
        namespace: ns,
        configKey,
        pinnedAt: record.pinned.at,
        observedAt: record.observed.at,
        pinnedHash: record.pinned.hash,
        observedHash: record.observed.hash,
        diff: diffSurfaces(record.pinned, record.observed),
      });
    }
  }
  return out;
}

// --- writing -----------------------------------------------------------------

function serialize(store: ToolPinStore): string {
  return `${JSON.stringify({ version: TOOL_PINS_VERSION, servers: store.servers }, null, 2)}\n`;
}

function newestSeen(pins: Record<string, ToolPinRecord>): number {
  let newest = 0;
  for (const key of Object.keys(pins)) newest = Math.max(newest, Date.parse(pins[key].lastSeenAt) || 0);
  return newest;
}

/** Does any recorded launch config under this namespace carry a pending change
 *  (`observed`)? Such a record is a finding the user has not seen yet. */
function hasPendingChange(pins: Record<string, ToolPinRecord>): boolean {
  for (const key of Object.keys(pins)) if (pins[key].observed !== undefined) return true;
  return false;
}

/** Enforce the bounds, never evicting the record this write is about, and
 *  never laundering a PENDING change: a config or namespace holding an
 *  `observed` surface is a rug-pull the user has not been shown, and dropping
 *  it would silently re-pin the changed surface on the next sighting. So
 *  records with no pending change are evicted first, oldest first; a pending
 *  one is evicted only when the bound cannot otherwise be met. */
function enforceBounds(store: ToolPinStore, keepNamespace: string, keepConfigKey: string): void {
  if (Object.hasOwn(store.servers, keepNamespace)) {
    const pins = store.servers[keepNamespace].pins;
    const keys = Object.keys(pins);
    if (keys.length > TOOL_PINS_MAX_CONFIGS_PER_NAMESPACE) {
      const evictable = keys
        .filter((k) => k !== keepConfigKey)
        .sort(
          (a, b) =>
            Number(pins[a].observed !== undefined) - Number(pins[b].observed !== undefined) ||
            (Date.parse(pins[a].lastSeenAt) || 0) - (Date.parse(pins[b].lastSeenAt) || 0),
        );
      for (const k of evictable.slice(0, keys.length - TOOL_PINS_MAX_CONFIGS_PER_NAMESPACE)) delete pins[k];
    }
  }
  const namespaces = Object.keys(store.servers);
  if (namespaces.length > TOOL_PINS_MAX_NAMESPACES) {
    const evictable = namespaces
      .filter((ns) => ns !== keepNamespace)
      .sort(
        (a, b) =>
          Number(hasPendingChange(store.servers[a].pins)) - Number(hasPendingChange(store.servers[b].pins)) ||
          newestSeen(store.servers[a].pins) - newestSeen(store.servers[b].pins),
      );
    for (const ns of evictable.slice(0, namespaces.length - TOOL_PINS_MAX_NAMESPACES)) delete store.servers[ns];
  }
}

function describeLockTimeout(lockPath: string, ageMs: number | null): string {
  const held = ageMs === null ? "" : ` for ${Math.round(ageMs / 1000)}s`;
  return `tool-pins.json is locked by another yaw-mcp (${lockPath}, held${held})`;
}

export type ToolSurfaceObservation =
  /** Never seen under this launch config: pinned now, silently. */
  | { kind: "first"; persisted: boolean }
  /** Same surface as the pin. */
  | { kind: "match"; persisted: boolean }
  /** Differs from the pin. `persisted` is false when the change could not be
   *  written (lock timeout, I/O) -- it is still reported for this session. */
  | { kind: "drift"; diff: ToolSurfaceDiff; pinnedAt: string; persisted: boolean };

export interface ObserveToolSurfaceOptions {
  home?: string;
  /** Test hook: fixed clock. */
  now?: () => number;
  /** Lock timing; defaults to a 2s wait (TOOL_PINS_OBSERVE_LOCK_WAIT_MS). */
  lock?: FileLockOptions;
}

/** What `surface` means against `record`, and whether recording it needs a
 *  write. Pure, so the unlocked fast path and the locked write decide alike. */
function classify(
  record: ToolPinRecord | undefined,
  surface: ToolSurface,
  nowMs: number,
): { kind: "first" | "match" | "drift"; write: boolean } {
  if (record === undefined) return { kind: "first", write: true };
  if (record.pinned.hash === surface.hash) {
    const seen = Date.parse(record.lastSeenAt) || 0;
    // A lingering `observed` means the server changed and then went BACK to
    // what was pinned: the pending change is over and is cleared.
    return { kind: "match", write: record.observed !== undefined || nowMs - seen > LAST_SEEN_REFRESH_MS };
  }
  return { kind: "drift", write: record.observed?.hash !== surface.hash };
}

function observationFor(
  kind: "first" | "match" | "drift",
  record: ToolPinRecord | undefined,
  surface: ToolSurface,
  persisted: boolean,
): ToolSurfaceObservation {
  if (kind === "drift" && record !== undefined) {
    return { kind, diff: diffSurfaces(record.pinned, surface), pinnedAt: record.pinned.at, persisted };
  }
  return { kind: kind === "drift" ? "first" : kind, persisted };
}

/**
 * Record one sighting of a server's tool surface and say how it compares with
 * the pin. First sight pins silently. A match is (almost always) a read and
 * nothing else. A difference is stored as `observed` beside the pin and
 * returned as a diff -- the pin itself is NEVER moved here, so a server
 * cannot launder a change by serving it twice.
 *
 * Safe across panes: the steady state is decided from an unlocked read (no
 * write is needed, so no lock is taken), and every write is a
 * read-modify-write under the sidecar lock, re-decided against the file as it
 * is THEN. N panes that see the same change write it once.
 *
 * Never throws. A write that cannot land (lock timeout, I/O, a newer-version
 * file) is logged and the comparison falls back to the unlocked read, with
 * `persisted: false`.
 */
export async function observeToolSurface(
  namespace: string,
  configKey: string,
  surface: ToolSurface,
  opts: ObserveToolSurfaceOptions = {},
): Promise<ToolSurfaceObservation> {
  const home = opts.home ?? homedir();
  const now = opts.now ?? Date.now;
  const path = toolPinsPath(home);

  const glance = findToolPin(await readToolPins(home, { quiet: true }), namespace, configKey);
  const first = classify(glance, surface, now());
  if (!first.write) return observationFor(first.kind, glance, surface, true);

  try {
    return await withFileLock(
      path,
      { lockWaitMs: TOOL_PINS_OBSERVE_LOCK_WAIT_MS, ...opts.lock },
      describeLockTimeout,
      async () => {
        const store = await readToolPinsImpl(home, { strictRead: true });
        const record = findToolPin(store, namespace, configKey);
        const nowMs = now();
        const verdict = classify(record, surface, nowMs);
        if (!verdict.write) return observationFor(verdict.kind, record, surface, true);
        const stamp = new Date(nowMs).toISOString();
        const stamped: StampedToolSurface = { hash: surface.hash, tools: surface.tools, at: stamp };
        if (record === undefined) {
          if (!Object.hasOwn(store.servers, namespace)) setJsonKey(store.servers, namespace, { pins: emptyMap() });
          setJsonKey(store.servers[namespace].pins, configKey, { pinned: stamped, lastSeenAt: stamp });
        } else if (verdict.kind === "match") {
          delete record.observed;
          record.lastSeenAt = stamp;
        } else {
          record.observed = stamped;
          record.lastSeenAt = stamp;
        }
        enforceBounds(store, namespace, configKey);
        await atomicWriteFile(path, serialize(store));
        return observationFor(verdict.kind, record, surface, true);
      },
    );
  } catch (err) {
    log("warn", "Could not record the tool surface; comparing against the last readable pin", {
      namespace,
      path,
      error: err instanceof Error ? err.message : String(err),
    });
    const record = findToolPin(await readToolPins(home, { quiet: true }), namespace, configKey);
    return observationFor(classify(record, surface, now()).kind, record, surface, false);
  }
}

export interface AcceptToolPinsOptions {
  home?: string;
  now?: () => number;
  lock?: FileLockOptions;
  /** `${namespace}\0${configKey}` -> the observed hash the caller SHOWED the
   *  user. A record whose observed surface is no longer that one is skipped,
   *  not accepted: the server changed again while the diff was on screen, and
   *  accepting would pin a surface nobody reviewed. Records with no entry here
   *  are accepted as found. */
  expect?: ReadonlyMap<string, string>;
}

export interface AcceptToolPinsResult {
  path: string;
  accepted: Array<{ namespace: string; configKey: string; hash: string; diff: ToolSurfaceDiff }>;
  skipped: Array<{ namespace: string; configKey: string; reason: string }>;
}

/** The key AcceptToolPinsOptions.expect is indexed by. */
export function acceptExpectKey(namespace: string, configKey: string): string {
  return `${namespace}\0${configKey}`;
}

/**
 * Re-pin: for each target namespace (or every namespace, for "all"), promote
 * each pending `observed` surface to `pinned`. The only way a pin moves.
 * Throws on a lock timeout, an I/O failure or a newer-version file -- the
 * caller is a CLI with an exit code to set. A run that accepts nothing writes
 * nothing.
 */
export async function acceptToolPins(
  targets: readonly string[] | "all",
  opts: AcceptToolPinsOptions = {},
): Promise<AcceptToolPinsResult> {
  const home = opts.home ?? homedir();
  const now = opts.now ?? Date.now;
  const path = toolPinsPath(home);
  return withFileLock(path, opts.lock ?? {}, describeLockTimeout, async () => {
    const store = await readToolPinsImpl(home, { strictRead: true });
    const result: AcceptToolPinsResult = { path, accepted: [], skipped: [] };
    const wanted = targets === "all" ? null : new Set(targets);
    const stamp = new Date(now()).toISOString();
    for (const entry of listToolDrift(store)) {
      if (wanted !== null && !wanted.has(entry.namespace)) continue;
      const expected = opts.expect?.get(acceptExpectKey(entry.namespace, entry.configKey));
      if (expected !== undefined && expected !== entry.observedHash) {
        result.skipped.push({
          namespace: entry.namespace,
          configKey: entry.configKey,
          reason: "changed again while it was being reviewed",
        });
        continue;
      }
      const record = store.servers[entry.namespace].pins[entry.configKey];
      const observed = record.observed as StampedToolSurface;
      record.pinned = { hash: observed.hash, tools: observed.tools, at: stamp };
      delete record.observed;
      result.accepted.push({
        namespace: entry.namespace,
        configKey: entry.configKey,
        hash: observed.hash,
        diff: entry.diff,
      });
    }
    if (result.accepted.length > 0) await atomicWriteFile(path, serialize(store));
    return result;
  });
}
