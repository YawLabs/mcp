// Pure ref-resolution logic for the `mcp_connect_exec` meta-tool.
//
// The exec surface is deliberately narrow: a declarative pipeline of
// upstream tool calls where one step's output can feed another step's
// args via `{"$ref": "<stepId>[.path]"}` markers. No expression
// language, no eval — just dot/bracket path lookup on previously-bound
// step outputs.
//
// Keeping this file pure (no I/O, no SDK) makes it trivial to unit-test
// the resolver without spinning up a whole server harness, and keeps
// the "no code execution" sandbox guarantee auditable in one place.

// Parse a ref path like "stepA.content[0].text" or "stepA.items.0.name"
// into an array of string keys / numeric indices. Supports both bracket
// ("[0]") and dot-numeric (".0") array indexing. Returns null if the
// path is malformed.
//
// A dot-numeric segment comes back as a NUMBER here, but that is the parsed
// shape, not the last word: resolveRef reads it as an object key instead
// when the value at that point is a plain object (see parseRefSegments).
//
// NOTE: the first segment is always the step id. Subsequent segments
// drill into the bound value. An empty trailing bracket, unbalanced
// brackets, or a leading dot (other than via the expected shape) all
// return null so callers fail loudly instead of silently reading `undefined`.
export function parseRefPath(raw: string): Array<string | number> | null {
  return parseRef(raw)?.tokens ?? null;
}

/** Which of a step's two outputs a ref reads: "text" is the parsed text body
 *  (every ref before exec v2), "structured" the result's `structuredContent`. */
export type RefView = "text" | "structured";

export interface ParsedRef {
  view: RefView;
  tokens: Array<string | number>;
  dotText: Array<string | undefined>;
}

// The one place the `<id>[structured]` marker is recognized. It is legal only
// directly after the step id, so `a.b[structured]` and `a[foo]` stay
// malformed, and it is written in brackets because that spelling was refused
// before step 0 until now (brackets took digits only): no pipeline that ever
// ran can change meaning. The marker is stripped and the rest parsed as an
// ordinary path, so both views share one grammar and `tokens[0]` is the step
// id either way.
export function parseRef(raw: string): ParsedRef | null {
  if (typeof raw !== "string") return null;
  const m = /^([^.[\]]+)\[structured\]/.exec(raw);
  if (!m) {
    const plain = parseRefSegments(raw);
    return plain ? { view: "text", ...plain } : null;
  }
  const rest = raw.slice(m[0].length);
  // After the marker: end of ref, a dot or a bracket. Anything else
  // ("a[structured]b") is malformed, as after any other bracket.
  if (rest.length > 0 && rest[0] !== "." && rest[0] !== "[") return null;
  const parsed = parseRefSegments(m[1] + rest);
  return parsed ? { view: "structured", ...parsed } : null;
}

// parseRefPath plus, for each token, the text a DOT-numeric segment was
// written as (`dotText[j]` is "2024" for `.2024` and "007" for `.007`;
// undefined for a key segment, a bracket index and the step id).
//
// resolveRef needs that text because the number alone cannot say what the
// author meant: `.2024` is an array index when the value there is an array,
// and the object key "2024" when it is an object keyed by year or id. The
// conversion to a number also drops leading zeros, so "007" could never be
// recovered from the token. A bracket index carries no text on purpose: `[n]`
// stays array-only.
function parseRefSegments(raw: string): { tokens: Array<string | number>; dotText: Array<string | undefined> } | null {
  if (typeof raw !== "string" || raw.length === 0) return null;

  const tokens: Array<string | number> = [];
  let i = 0;
  let current = "";
  // Tracks whether the last token emitted was a bracket index — in
  // that case `.` is legal as a separator even though `current` is
  // empty. Plain `.` right after another `.` (or at the start) is
  // always malformed.
  let lastWasBracket = false;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === ".") {
      // Leading dot, double dot, or trailing dot is malformed. After a
      // bracket ']' we tolerate a following '.' because "a[0].b" is
      // the canonical mixed form.
      if (current.length === 0 && !lastWasBracket) return null;
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      lastWasBracket = false;
      i++;
      continue;
    }
    if (ch === "[") {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      const close = raw.indexOf("]", i + 1);
      if (close === -1) return null;
      const inside = raw.slice(i + 1, close);
      if (inside.length === 0) return null;
      // Bracket contents must be an unsigned integer index — string keys
      // inside brackets (e.g. a["foo"]) are not supported. Rejecting
      // them here means the resolver only ever sees well-formed numeric
      // indices from the bracket path.
      if (!/^\d+$/.test(inside)) return null;
      tokens.push(Number(inside));
      i = close + 1;
      lastWasBracket = true;
      // After ']' we either hit end-of-string, another '[', or a '.'.
      // A bare identifier here ("foo[0]bar") is malformed.
      if (i < raw.length && raw[i] !== "." && raw[i] !== "[") return null;
      continue;
    }
    // A stray `]` with no opener is the other half of "unbalanced brackets":
    // accumulating it would turn `a]` into a step id `a]` instead of null.
    if (ch === "]") return null;
    current += ch;
    lastWasBracket = false;
    i++;
  }
  // Trailing dot is malformed — if the last char was '.' then `current`
  // is empty and `lastWasBracket` is false (dots reset it), so neither
  // a flush nor a trailing identifier closes the path.
  if (raw.endsWith(".")) return null;
  if (current.length > 0) tokens.push(current);
  if (tokens.length === 0) return null;

  // Post-pass: convert dot-numeric segments ("foo.0.bar") into numeric
  // indices so downstream resolution uses Array[n] uniformly. The first
  // token (step id) is always treated as a string even if it looks
  // numeric, since step ids may be any string. The written text is kept
  // beside the number for resolveRef's object-key case (see above).
  const dotText: Array<string | undefined> = tokens.map(() => undefined);
  for (let j = 1; j < tokens.length; j++) {
    const tok = tokens[j];
    if (typeof tok === "string" && /^\d+$/.test(tok)) {
      dotText[j] = tok;
      tokens[j] = Number(tok);
    }
  }

  return { tokens, dotText };
}

export interface RefResolutionError {
  ref: string;
  reason: string;
}

export class RefError extends Error {
  constructor(public readonly detail: RefResolutionError) {
    super(`Bad $ref "${detail.ref}": ${detail.reason}`);
    this.name = "RefError";
  }
}

// True for plain `{ $ref: "..." }` leaf markers. The `$ref` key must be
// the only own-property on the object — anything extra (e.g. `{ $ref,
// default }`) is treated as a regular object, not a ref, to avoid
// accidentally hiding merge bugs behind "I meant that."
export function isRefNode(node: unknown): node is { $ref: string } {
  if (node === null || typeof node !== "object" || Array.isArray(node)) return false;
  const obj = node as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || keys[0] !== "$ref") return false;
  return typeof obj.$ref === "string";
}

// Resolve a single ref against the bindings map. Throws RefError on any
// failure (unknown step id, missing intermediate key, index out of range,
// attempt to drill into a primitive). The thrown error carries the
// original ref string so the caller can surface it to the user.
//
// `structured` is the second bindings map, holding each step's
// `structuredContent`; only a `<id>[structured]` ref reads it. A step that ran
// but returned none gets its own error, so the reader is not told the step is
// missing when what is missing is its structured half.
export function resolveRef(
  refRaw: string,
  bindings: Record<string, unknown>,
  structured?: Record<string, unknown>,
): unknown {
  const parsed = parseRef(refRaw);
  if (!parsed) throw new RefError({ ref: refRaw, reason: "malformed path" });
  const { tokens, dotText, view } = parsed;

  const stepIdToken = tokens[0];
  if (typeof stepIdToken !== "string") {
    // LOAD-BEARING -- do not delete as "unreachable". parseRefPath does NOT
    // always emit a string first: a bracket-leading ref like "[0]" parses to
    // the single token [0] (a NUMBER), because the dot-numeric post-pass
    // starts at index 1 and never touches the first token. Without this
    // guard such a ref would look up `bindings[0]` instead of failing.
    throw new RefError({ ref: refRaw, reason: "missing step id" });
  }
  if (!Object.hasOwn(bindings, stepIdToken)) {
    throw new RefError({ ref: refRaw, reason: `no step named "${stepIdToken}" has run yet` });
  }

  let cursor: unknown = bindings[stepIdToken];
  if (view === "structured") {
    if (!structured || !Object.hasOwn(structured, stepIdToken)) {
      throw new RefError({ ref: refRaw, reason: `step "${stepIdToken}" returned no structuredContent` });
    }
    cursor = structured[stepIdToken];
  }
  for (let j = 1; j < tokens.length; j++) {
    let seg = tokens[j];
    if (cursor === null || cursor === undefined) {
      throw new RefError({ ref: refRaw, reason: `cannot read "${String(dotText[j] ?? seg)}" of ${String(cursor)}` });
    }
    // A dot-numeric segment on a plain object is that object's KEY, read as
    // the text it was written with: `{byYear: {"2024": 5}}` is reachable as
    // `a.byYear.2024`, and an id-keyed map keeps its leading zeros. Only an
    // array turns the segment into an index. Without this a digit-only key
    // could not be addressed at all -- brackets take digits only -- and the
    // failure surfaced at run time, after earlier steps had already run.
    const written = dotText[j];
    if (written !== undefined && typeof cursor === "object" && !Array.isArray(cursor)) seg = written;
    if (typeof seg === "number") {
      if (!Array.isArray(cursor)) {
        throw new RefError({ ref: refRaw, reason: `index [${seg}] applied to non-array` });
      }
      if (seg < 0 || seg >= cursor.length) {
        throw new RefError({ ref: refRaw, reason: `index [${seg}] out of range (length ${cursor.length})` });
      }
      cursor = cursor[seg];
      continue;
    }
    // String segment: only valid on a plain object. Arrays can only be
    // indexed by numeric segments -- `.length` on an array is refused, and
    // `.0` reaches one as a number through the numeric-dot canonicalization
    // in parseRefSegments.
    if (typeof cursor !== "object" || Array.isArray(cursor)) {
      throw new RefError({ ref: refRaw, reason: `cannot read "${seg}" of non-object` });
    }
    const obj = cursor as Record<string, unknown>;
    if (!Object.hasOwn(obj, seg)) {
      throw new RefError({ ref: refRaw, reason: `no property "${seg}" on step output` });
    }
    cursor = obj[seg];
  }
  return cursor;
}

// Maximum nesting depth either args walker will descend. The tree comes from
// client-supplied JSON, and JSON.parse happily accepts nesting far deeper
// than the JS stack can recurse over -- so without a cap a
// `{"a":{"a":{"a": ...}}}` args blob turns into a RangeError thrown from
// inside the walker, which reads as an internal crash rather than as bad
// input. 64 is orders of magnitude past any real tool's args shape (the
// deepest thing exec is meant to carry is a step output nested a few levels
// in), so the cap only ever fires on input that was never going to work.
export const MAX_REF_DEPTH = 64;

/** Thrown when args nest deeper than MAX_REF_DEPTH. Separate from RefError
 *  because the failure is about the args TREE, not about any one `$ref`:
 *  blaming a ref string that may not even exist at that depth would send the
 *  reader looking for a ref bug. handleExec reports it the same way -- the
 *  step fails with this message and the pipeline stops. */
export class ExecDepthError extends Error {
  constructor(public readonly limit: number) {
    super(`args nested deeper than the ${limit}-level exec limit`);
    this.name = "ExecDepthError";
  }
}

// Walk the args tree and replace every `{"$ref": "..."}` leaf with the
// resolved value from `bindings`. Returns a NEW tree — the input is not
// mutated — so callers can safely reuse the original args shape across
// retries or logging.
//
// Non-object primitives (string/number/boolean/null/undefined) pass
// through unchanged. Arrays are walked element-by-element. Objects are
// walked key-by-key, preserving insertion order. The recursion has no
// cycle guard because the caller constructs args from JSON that the
// LLM produced — it cannot contain cycles. It DOES have a depth cap: a
// non-cyclic tree can still be deep enough to blow the stack, and
// MAX_REF_DEPTH turns that into a loud, attributable step failure.
export function resolveArgs(
  args: unknown,
  bindings: Record<string, unknown>,
  structured?: Record<string, unknown>,
): unknown {
  return resolveArgsAt(args, bindings, structured, 0);
}

// `depth` counts containers entered: the root value is 0, its members are 1.
function resolveArgsAt(
  args: unknown,
  bindings: Record<string, unknown>,
  structured: Record<string, unknown> | undefined,
  depth: number,
): unknown {
  if (depth > MAX_REF_DEPTH) throw new ExecDepthError(MAX_REF_DEPTH);
  if (isRefNode(args)) {
    return resolveRef(args.$ref, bindings, structured);
  }
  if (Array.isArray(args)) {
    return args.map((v) => resolveArgsAt(v, bindings, structured, depth + 1));
  }
  if (args !== null && typeof args === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
      const resolved = resolveArgsAt(v, bindings, structured, depth + 1);
      // `out[k] = v` is wrong for k === "__proto__". JSON.parse produces
      // __proto__ as an OWN property, but plain assignment hits
      // Object.prototype's __proto__ setter instead of creating an own key,
      // so the key vanishes from the rebuilt object -- and since
      // JSON.stringify only serializes own properties, the argument is
      // silently dropped from the outgoing tools/call. (This is not
      // prototype pollution: only `out`'s own prototype is affected, never
      // Object.prototype.) defineProperty stores it as the plain data
      // property the input actually had. Branching keeps the common path
      // on plain assignment.
      if (k === "__proto__") {
        Object.defineProperty(out, k, { value: resolved, writable: true, enumerable: true, configurable: true });
      } else {
        out[k] = resolved;
      }
    }
    return out;
  }
  return args;
}

// Collect the set of step ids that a step's args depend on via {"$ref": ...}
// markers. Walks the SAME tree shape resolveArgs walks, finds every $ref
// leaf, and returns the unique first path-segments (the producer step ids).
// Used for cascading-blame attribution in exec: if a step fails on bad input
// it consumed via $ref, the upstream producer shares the blame. Pure; never
// throws (a malformed ref simply contributes no dep).
//
// Same MAX_REF_DEPTH bound as resolveArgs, but it STOPS rather than throws.
// Two reasons: this runs inside exec's failure-reporting path (server.ts
// blames the producers of a failed step), where an exception would replace a
// structured `{ok:false, failedStep, partial}` report with a raw error; and
// it is only ever called on args resolveArgs already walked successfully, so
// anything past the cap belongs to a tree that could never have reached a
// tools/call in the first place. Refusing to descend loses no real dep and
// keeps the "never throws" contract this function is called under.
export function collectRefDeps(args: unknown): string[] {
  const deps = new Set<string>();

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_REF_DEPTH) return;
    if (isRefNode(node)) {
      const tokens = parseRefPath(node.$ref);
      // A malformed ref (parseRefPath -> null) contributes no dep. The
      // typeof check is not redundant: a bracket-leading ref ("[0]") parses
      // to a NUMBER first token, which names no producer step -- same case
      // resolveRef guards against.
      if (tokens && tokens.length > 0 && typeof tokens[0] === "string") {
        deps.add(tokens[0]);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const v of node) walk(v, depth + 1);
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const v of Object.values(node as Record<string, unknown>)) walk(v, depth + 1);
      return;
    }
    // Primitives contribute nothing.
  };

  walk(args, 0);
  return Array.from(deps);
}

// Hard cap on steps per exec. Keeps the pipeline small enough to reason
// about while still letting the common a→b→c chains through. Tuned by
// vibes, not measurement — if someone actually needs more, bump it.
//
// Counts CALL SITES: a top-level step is one, and so is each child of a
// `parallel` group. A `forEach` step is one site however many items it fans
// out over; MAX_EXEC_FANOUT and MAX_EXEC_CALLS bound that side.
export const MAX_EXEC_STEPS = 16;

/** Most items one `forEach` step may fan out over. Past it the step fails with
 *  none of its calls made: a list that long was not meant to be iterated here. */
export const MAX_EXEC_FANOUT = 32;

/** Most upstream calls one exec may make in total, fan-out included. */
export const MAX_EXEC_CALLS = 64;

/** Most calls a `parallel` group or a `forEach` keeps in flight at once. */
export const MAX_EXEC_CONCURRENCY = 4;

/** Most paths one `pick` may list. */
export const MAX_EXEC_PICK_PATHS = 32;

/** The two ref heads a `forEach` step's args may use: the current element and
 *  its position. They live in the bindings map for that one call. */
export const FOREACH_ITEM = "$item";
export const FOREACH_INDEX = "$index";

// YAW_MCP_EXEC_CONCURRENCY, read by the caller (this file does no I/O). It can
// only LOWER the cap: an integer 1..MAX_EXEC_CONCURRENCY is used as written
// (1 = strictly one call at a time), anything else is the default.
export function resolveExecConcurrency(raw: string | undefined): number {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) return MAX_EXEC_CONCURRENCY;
  const n = Number(raw.trim());
  return n >= 1 && n <= MAX_EXEC_CONCURRENCY ? n : MAX_EXEC_CONCURRENCY;
}

export interface ExecStepInput {
  id?: string;
  tool: string;
  args?: Record<string, unknown>;
  /** Paths (in $ref path syntax, relative to the step's output) to keep in
   *  the echoed copy of this step's output. `$ref`s still read all of it. */
  pick?: string[];
  /** A `$ref` to an array: the step is called once per element. */
  forEach?: { $ref: string };
}

/** A `parallel` group: its children run concurrently and bind under their ids. */
export interface ExecGroupInput {
  parallel: ExecStepInput[];
}

export type ExecEntry = ExecStepInput | ExecGroupInput;

export interface ExecRequest {
  steps: ExecEntry[];
  return?: string;
  dryRun?: boolean;
}

/** True for a `{ parallel: [...] }` entry. Decided by the key alone, so a
 *  malformed group is reported as a group and not as a step missing `tool`. */
export function isExecGroup(entry: unknown): entry is ExecGroupInput {
  return entry !== null && typeof entry === "object" && !Array.isArray(entry) && Object.hasOwn(entry, "parallel");
}

/** One upstream call site of a validated request, in declared order. */
export interface ExecCall {
  step: ExecStepInput;
  /** The key its output binds under: the explicit id, else the TOP-LEVEL index. */
  key: string;
  /** Index of the entry in `steps` (shared by every child of one group). */
  topIndex: number;
  /** Set on a `parallel` child: the group's top-level index. */
  group?: number;
}

// Flatten a VALIDATED request's entries into call sites. A group's children
// follow each other in declared order, which is also the order their outputs
// are reported in, whatever order they complete in.
export function flattenExec(entries: ExecEntry[]): ExecCall[] {
  const calls: ExecCall[] = [];
  entries.forEach((entry, topIndex) => {
    if (isExecGroup(entry)) {
      for (const step of entry.parallel)
        calls.push({ step, key: stepBindingKey(step, topIndex), topIndex, group: topIndex });
    } else {
      calls.push({ step: entry, key: stepBindingKey(entry, topIndex), topIndex });
    }
  });
  return calls;
}

// A pick path is a $ref path without the step id, optionally led by the
// `[structured]` marker (`[structured]` alone keeps the whole structured
// output). Parsed by prefixing a placeholder id, so the two grammars cannot
// drift. Returns the parsed ref, or null when the path is malformed.
function parsePickPath(path: unknown): ParsedRef | null {
  if (typeof path !== "string" || path.length === 0) return null;
  const parsed = parseRef(path.startsWith("[") ? `p${path}` : `p.${path}`);
  // A text pick must name something: a bare placeholder cannot happen (the
  // path is non-empty), but `[structured]` alone legitimately has no tail.
  if (!parsed || (parsed.view === "text" && parsed.tokens.length < 2)) return null;
  return parsed;
}

// Validate the exec input shape. Returns { ok: false, message } on the
// first violation (caller surfaces the message verbatim) and { ok: true }
// when the input is clean. Pure — no I/O, no side effects.
export function validateExecRequest(req: unknown): { ok: true } | { ok: false; message: string } {
  if (req === null || typeof req !== "object" || Array.isArray(req)) {
    return { ok: false, message: "exec input must be an object with a `steps` array" };
  }
  const { steps, return: ret, dryRun } = req as { steps?: unknown; return?: unknown; dryRun?: unknown };
  if (!Array.isArray(steps)) {
    return { ok: false, message: "`steps` must be an array" };
  }
  if (steps.length === 0) {
    return { ok: false, message: "`steps` must contain at least one step" };
  }
  if (steps.length > MAX_EXEC_STEPS) {
    return { ok: false, message: `too many steps (${steps.length}); max is ${MAX_EXEC_STEPS}` };
  }
  // A truthy non-boolean must not run for real: `dryRun: "false"` is a string,
  // and guessing either way is wrong for a pipeline with side effects.
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    return { ok: false, message: "`dryRun` must be a boolean" };
  }
  const seenIds = new Set<string>();
  // Positional fallback slots ("0".."N-1") reserved by UNNAMED steps. An
  // explicit id that is a pure-integer string colliding with one of these
  // slots would silently overwrite the other step in the bindings map, so
  // a later `$ref:"0.foo"` / `return:"0"` resolves to the wrong step.
  const positionalSlots = new Set<string>();
  let usesForEach = false;
  let callSites = 0;

  // One call step: a top-level entry (`group` false) or a `parallel` child.
  // `label` is how messages name it; for a top-level step it is `step <i>`,
  // exactly as before groups existed.
  const checkCall = (step: unknown, label: string, topIndex: number, inGroup: boolean): string | null => {
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      return `${label}: must be an object`;
    }
    const s = step as Record<string, unknown>;
    if (inGroup && Object.hasOwn(s, "parallel")) {
      return `${label}: a \`parallel\` group cannot be nested`;
    }
    if (typeof s.tool !== "string" || s.tool.length === 0) {
      return `${label}: \`tool\` is required and must be a string`;
    }
    if (s.id !== undefined) {
      if (typeof s.id !== "string" || s.id.length === 0) {
        return `${label}: \`id\` must be a non-empty string`;
      }
      // `.`, `[` and `]` are the $ref path separators (see parseRefPath), so
      // an id containing one can never be named by a ref: "a.b" parses as
      // step "a" drilling into key "b", and the runtime error then blames a
      // step id the request never declared. Refusing the id up front is the
      // only place the mismatch is still explainable.
      if (/[.[\]]/.test(s.id)) {
        return `${label}: \`id\` "${s.id}" may not contain '.', '[' or ']' (they are $ref path separators)`;
      }
      // The id becomes a key in the plain-object bindings map (server.ts:
      // `bindings[key] = ...`), where assigning "__proto__" hits
      // Object.prototype's setter instead of creating an own key: the step's
      // output silently vanishes from the result and a later $ref to it
      // reports `no step named "__proto__"` for a step that actually ran.
      // resolveArgs hardens the ARGS side of this same key via
      // defineProperty; on the id side refusing up front is cheaper than
      // threading defineProperty through every bindings writer/reader.
      if (s.id === "__proto__") {
        return `${label}: \`id\` "__proto__" is reserved; use a different id`;
      }
      if (seenIds.has(s.id)) {
        return `${label}: duplicate id "${s.id}"`;
      }
      seenIds.add(s.id);
    } else if (inGroup) {
      // Children finish in any order, so a positional key would name whichever
      // the reader guessed; and all of them share one top-level index.
      return `${label}: a step in a \`parallel\` group needs an \`id\``;
    } else {
      positionalSlots.add(String(topIndex));
    }
    if (s.args !== undefined && (s.args === null || typeof s.args !== "object" || Array.isArray(s.args))) {
      return `${label}: \`args\` must be an object if provided`;
    }
    if (s.pick !== undefined) {
      if (!Array.isArray(s.pick) || s.pick.length === 0 || s.pick.length > MAX_EXEC_PICK_PATHS) {
        return `${label}: \`pick\` must be an array of 1-${MAX_EXEC_PICK_PATHS} path strings`;
      }
      for (const p of s.pick) {
        if (!parsePickPath(p)) {
          return `${label}: \`pick\` path ${JSON.stringify(p)} is malformed (use $ref path syntax without the step id, e.g. "user.login")`;
        }
      }
    }
    if (s.forEach !== undefined) {
      if (inGroup) return `${label}: \`forEach\` is not allowed inside a \`parallel\` group`;
      if (!isRefNode(s.forEach)) return `${label}: \`forEach\` must be {"$ref": "<stepId>[.path]"} naming an array`;
      // Its output is an array of per-item outputs; a positional key for a
      // step that is really N calls reads as one of them.
      if (s.id === undefined) return `${label}: a \`forEach\` step needs an \`id\``;
      usesForEach = true;
    }
    // Unknown keys are a typo, not an extension point. A step written as
    // `{tool, arguments: {...}}` (or `arg` / `input` / `params`) otherwise
    // validates clean and dispatches the tool with `{}` -- a real call with
    // every argument silently dropped. The advertised item schema carries a
    // matching `additionalProperties: false` (meta-tools.ts), but the
    // low-level Server never validates against it, so the check has to live
    // here too.
    for (const k of Object.keys(s)) {
      if (k !== "id" && k !== "tool" && k !== "args" && k !== "pick" && k !== "forEach") {
        return `${label}: unknown key "${k}" (allowed: id, tool, args, pick, forEach)`;
      }
    }
    callSites++;
    return null;
  };

  for (let i = 0; i < steps.length; i++) {
    const entry = steps[i];
    if (!isExecGroup(entry)) {
      const problem = checkCall(entry, `step ${i}`, i, false);
      if (problem) return { ok: false, message: problem };
      continue;
    }
    const children = entry.parallel as unknown;
    if (Object.keys(entry).length !== 1) {
      return { ok: false, message: `step ${i}: a \`parallel\` group takes no other keys` };
    }
    if (!Array.isArray(children) || children.length < 2) {
      return { ok: false, message: `step ${i}: \`parallel\` must be an array of at least 2 steps` };
    }
    for (let j = 0; j < children.length; j++) {
      const problem = checkCall(children[j], `step ${i}.parallel[${j}]`, i, true);
      if (problem) return { ok: false, message: problem };
    }
  }
  // Same sentence as the top-level length check above: one limit, counted in
  // call sites, whether the steps are written flat or grouped.
  if (callSites > MAX_EXEC_STEPS) {
    return { ok: false, message: `too many steps (${callSites}); max is ${MAX_EXEC_STEPS}` };
  }
  // Reject explicit ids that collide with another step's positional slot --
  // both would bind under the same key and the second overwrites the first.
  for (const id of seenIds) {
    if (positionalSlots.has(id)) {
      return {
        ok: false,
        message: `step id "${id}" collides with the positional binding key of an unnamed step; rename it`,
      };
    }
  }
  // `$item` / `$index` are bound per call inside a forEach, where a step of
  // the same name would be shadowed. Refused only when the request HAS a
  // forEach, so a pipeline written before forEach existed keeps its ids.
  if (usesForEach) {
    for (const reserved of [FOREACH_ITEM, FOREACH_INDEX]) {
      if (seenIds.has(reserved)) {
        return {
          ok: false,
          message: `step id "${reserved}" is reserved in a pipeline that uses \`forEach\`; rename it`,
        };
      }
    }
  }
  if (ret !== undefined) {
    if (typeof ret !== "string" || ret.length === 0) {
      return { ok: false, message: "`return` must be a non-empty step id string" };
    }
    // The full set of valid binding keys is explicit ids PLUS the positional
    // fallback keys the loop above already collected -- every step that
    // reached this point either carries a valid non-empty string id or has
    // none at all, so `positionalSlots` is exactly the positional half.
    const allBindingKeys = new Set([...seenIds, ...positionalSlots]);
    if (!allBindingKeys.has(ret)) {
      return { ok: false, message: `\`return\` references unknown step id "${ret}"` };
    }
  }
  return { ok: true };
}

// Canonical binding key for a step: explicit id if provided, otherwise
// the step's positional index as a string ("0", "1", ...). Exposed so
// callers can build {stepId: output} maps consistently with what ref
// lookup expects.
export function stepBindingKey(step: ExecStepInput, index: number): string {
  return typeof step.id === "string" && step.id.length > 0 ? step.id : String(index);
}

// Walk one step's args exactly as resolveArgsAt does, checking every `$ref`
// against the keys bound by EARLIER steps. Returns the first problem as a
// message, or null when the subtree is clean. Throws ExecDepthError past the
// cap, mirroring the resolver so a too-deep tree is reported once, in the
// same words, whichever walker sees it first.
//
// `inForEach` is true for the args of a forEach step, the one place the
// `$item` / `$index` heads are bound.
function checkRefsAt(
  node: unknown,
  bound: Set<string>,
  label: string,
  depth: number,
  inForEach: boolean,
): string | null {
  if (depth > MAX_REF_DEPTH) throw new ExecDepthError(MAX_REF_DEPTH);
  if (isRefNode(node)) {
    const raw = node.$ref;
    const parsed = parseRef(raw);
    if (!parsed) return `${label}: $ref "${raw}" is malformed`;
    const head = parsed.tokens[0];
    if (typeof head !== "string") {
      // Same case resolveRef guards at runtime: a bracket-leading ref like
      // "[0]" parses to a NUMBER first token, which names no producer step.
      return `${label}: $ref "${raw}": missing step id (a bracket index cannot name a step)`;
    }
    if (inForEach && (head === FOREACH_ITEM || head === FOREACH_INDEX)) {
      // The element is a plain value, not a tool result: it has no second view.
      if (parsed.view === "structured")
        return `${label}: $ref "${raw}": [structured] applies to a step id, not ${head}`;
      return null;
    }
    if (!bound.has(head)) {
      return `${label}: $ref "${raw}" names step "${head}" which has not run by then`;
    }
    return null;
  }
  if (Array.isArray(node)) {
    for (const v of node) {
      const problem = checkRefsAt(v, bound, label, depth + 1, inForEach);
      if (problem) return problem;
    }
    return null;
  }
  if (node !== null && typeof node === "object") {
    for (const v of Object.values(node as Record<string, unknown>)) {
      const problem = checkRefsAt(v, bound, label, depth + 1, inForEach);
      if (problem) return problem;
    }
    return null;
  }
  return null;
}

// Preflight every `{"$ref": ...}` in the pipeline BEFORE step 0 runs.
//
// Every producer key is known statically from the steps array, so an
// unknown, forward (self or later), or malformed ref is decidable without
// executing anything -- yet resolveRef only sees it at step N, after steps
// 0..N-1 have already fired their real side effects. A one-character typo in
// step 2 of `create issue -> comment on it` therefore costs a filed issue,
// and the usual reaction (fix the ref, re-run the exec) files a second one.
//
// ORDERING CONTRACT: run this AFTER the meta-tool refusal pass over all
// steps, never before it. What makes a meta-tool step illegal is the tool it
// names, not its args, so a `{tool: "mcp_connect_exec", args: {x: {$ref:
// "nope"}}}` step must report the meta-tool refusal -- a ref error there
// sends the model off fixing arguments for a call exec will never make. That
// is also why this is a separate function rather than part of
// validateExecRequest, which server.ts runs first: exec-engine is
// dependency-free by design and cannot ask what a meta-tool is.
//
// Rejects exactly the set of requests that would have thrown at runtime,
// only earlier: `$ref`-shaped DATA (a JSON-Schema `{"$ref": "#/defs/X"}`
// travelling as an argument) already matches isRefNode and already fails
// during resolution, so no working pipeline loses.
//
// Takes the request's entries as written (groups included). A group's
// children are bound only once the WHOLE group is past, so one child naming a
// sibling is a forward ref: they run concurrently and neither has an output
// the other could read.
export function validateExecRefs(entries: ExecEntry[]): { ok: true } | { ok: false; message: string } {
  // Keys bound so far, built with stepBindingKey so a positional ref ("0",
  // "1") to an unnamed step is accepted rather than falsely rejected.
  const bound = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const group = isExecGroup(entry);
    const members = group ? entry.parallel : [entry];
    for (let j = 0; j < members.length; j++) {
      const step = members[j];
      const label = group ? `step ${i}.parallel[${j}]` : `step ${i}`;
      try {
        // The forEach source is read before any of the step's calls, so it
        // sees only earlier steps -- never `$item`.
        const problem =
          (step.forEach !== undefined ? checkRefsAt(step.forEach, bound, label, 0, false) : null) ??
          checkRefsAt(step.args, bound, label, 0, step.forEach !== undefined);
        if (problem) return { ok: false, message: problem };
      } catch (err) {
        if (err instanceof ExecDepthError) return { ok: false, message: `${label}: ${err.message}` };
        throw err;
      }
    }
    // Added AFTER the check, so a step referencing itself is a forward ref.
    for (const step of members) bound.add(stepBindingKey(step, i));
  }
  return { ok: true };
}

// Every `$ref` string in an args tree, in walk order, duplicates removed.
// For the dry-run plan. Same depth bound and same never-throws contract as
// collectRefDeps.
export function collectRefs(args: unknown): string[] {
  const refs = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_REF_DEPTH) return;
    if (isRefNode(node)) {
      refs.add(node.$ref);
      return;
    }
    if (Array.isArray(node)) {
      for (const v of node) walk(v, depth + 1);
    } else if (node !== null && typeof node === "object") {
      for (const v of Object.values(node as Record<string, unknown>)) walk(v, depth + 1);
    }
  };
  walk(args, 0);
  return Array.from(refs);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Keep only the picked paths of one step output, for the ECHOED copy. Never
// throws, and a path that is not there is simply omitted: by the time a pick
// is applied the call has happened, so there is nothing left to refuse.
//
//   * A plain-object output becomes a flat object keyed by each path as
//     written (`{"user.login": "octocat"}`), which keeps two paths ending in
//     the same key apart and never invents nesting.
//   * An array output is mapped per element, unless a `[structured]` path is
//     listed: then the paths address the array as a whole (`[0].name`),
//     because the structured output belongs to the step, not to an element.
//   * Anything else (a string, a number) has no fields to pick and is
//     returned unchanged, again unless a `[structured]` path is listed.
//
// `structuredValue` is the step's structuredContent; undefined when it sent
// none, which makes every `[structured]` path a miss.
export function projectPick(value: unknown, paths: string[], structuredValue?: unknown): unknown {
  const parsed = paths.map((p) => ({ path: p, ref: parsePickPath(p) })).filter((p) => p.ref !== null);
  const usesStructured = parsed.some((p) => p.ref?.view === "structured");
  const pickFrom = (source: unknown): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const { path } of parsed) {
      let hit: unknown;
      try {
        hit = resolveRef(
          path.startsWith("[") ? `p${path}` : `p.${path}`,
          { p: source },
          structuredValue === undefined ? undefined : { p: structuredValue },
        );
      } catch {
        continue;
      }
      // Same own-key hazard resolveArgsAt documents: a path spelled
      // "__proto__" must land as a data property, not hit the setter.
      Object.defineProperty(out, path, { value: hit, writable: true, enumerable: true, configurable: true });
    }
    return out;
  };
  if (!usesStructured) {
    if (Array.isArray(value)) return value.map((el) => (isPlainObject(el) || Array.isArray(el) ? pickFrom(el) : el));
    if (!isPlainObject(value)) return value;
  }
  return pickFrom(value);
}

/** What a ref's path looks like against the producer tool's outputSchema. */
export type RefShapeCheck = { check: "ok" } | { check: "unverified" } | { check: "missing"; segment: string };

const SCHEMA_COMBINATORS = ["$ref", "anyOf", "oneOf", "allOf", "if", "not"];

// Walk `tokens` (a ref's path AFTER the step id) through a JSON Schema and
// say whether the path can exist. "missing" is a refusal before step 0, so it
// is returned only on PROVABLE absence: a closed object node (type "object",
// `properties` present, `additionalProperties: false`, no patternProperties,
// no combinator) that does not list the key, an index applied to an object
// node, or a key applied to an array node. Everything else this cannot follow
// is "unverified" and left to run time -- including a root whose type is not
// "object", since how a non-object structuredContent arrives varies by
// protocol era.
export function checkRefAgainstSchema(
  outputSchema: unknown,
  tokens: Array<string | number>,
  dotText: Array<string | undefined> = [],
): RefShapeCheck {
  if (!isPlainObject(outputSchema) || outputSchema.type !== "object") return { check: "unverified" };
  let node: unknown = outputSchema;
  for (let j = 0; j < tokens.length; j++) {
    if (!isPlainObject(node)) return { check: "unverified" };
    const schema = node;
    if (SCHEMA_COMBINATORS.some((k) => Object.hasOwn(schema, k))) return { check: "unverified" };
    const seg = tokens[j];
    if (schema.type === "object") {
      // A dot-numeric segment on an object is that object's key (resolveRef);
      // a bracket index never is.
      const key = typeof seg === "number" ? dotText[j] : seg;
      if (key === undefined) return { check: "missing", segment: `[${seg}]` };
      const props = schema.properties;
      if (isPlainObject(props) && Object.hasOwn(props, key)) {
        node = props[key];
        continue;
      }
      const closed =
        isPlainObject(props) && schema.additionalProperties === false && !Object.hasOwn(schema, "patternProperties");
      return closed ? { check: "missing", segment: key } : { check: "unverified" };
    }
    if (schema.type === "array") {
      if (typeof seg !== "number") return { check: "missing", segment: seg };
      if (!isPlainObject(schema.items)) return { check: "unverified" };
      node = schema.items;
      continue;
    }
    return { check: "unverified" };
  }
  return { check: "ok" };
}

/** How one task of a pool ended. `notRun` means it was never launched. */
export type PoolResult<T> = { state: "done"; value: T } | { state: "threw"; error: unknown } | { state: "notRun" };

// Run `tasks` with at most `limit` in flight and return their results IN TASK
// ORDER, whatever order they finish in -- the ordering guarantee fan-out
// output rests on.
//
// Once `halt()` says stop (a result `failed`, a throw, or the caller's abort
// signal) nothing further is launched, and what is already in flight is left
// to settle rather than aborted: a side-effecting call cut off mid-flight has
// an unknown outcome, which is worse to report than a slow one. Never rejects.
export async function runPool<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
  failed: (value: T) => boolean,
  aborted: () => boolean = () => false,
): Promise<Array<PoolResult<T>>> {
  const results: Array<PoolResult<T>> = tasks.map(() => ({ state: "notRun" }));
  let next = 0;
  let stopped = false;
  const worker = async (): Promise<void> => {
    while (!stopped && !aborted() && next < tasks.length) {
      const i = next++;
      try {
        const value = await tasks[i]();
        results[i] = { state: "done", value };
        if (failed(value)) stopped = true;
      } catch (error) {
        results[i] = { state: "threw", error };
        stopped = true;
      }
    }
  };
  const width = Math.max(1, Math.min(Math.floor(limit) || 1, tasks.length));
  await Promise.all(Array.from({ length: width }, worker));
  return results;
}
