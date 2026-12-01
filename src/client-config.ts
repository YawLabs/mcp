// The format-agnostic client-config model: one module owns "classify the
// file, read the entry map, upsert, remove, find the legacy key, compare,
// report malformed" for every config syntax, so a consumer never learns
// whether a client stores its servers as JSON, JSONC or TOML.
//
// WHY THIS EXISTS. Every install target today is "a JSON object map under
// containerPath, entry keyed `mcp`", and that assumption is re-derived by a
// dozen functions across install-cmd, doctor-cmd, try-cmd and import-cmd --
// each with its own object-shape walk, its own `ENTRY_NAME in container` test
// and its own parseJsonc call. A target whose file is not JSON would
// therefore be read correctly by whichever consumer its author remembered and
// mis-read by the rest, and a mis-read reports "not installed" or aborts on a
// parse error. The fix is structural: the syntax lives behind ONE seam.
//
// WHAT LIVES WHERE.
//   * this file -- the model (formats, addresses, reads, entries, transforms,
//     sites, reload), the adapter REGISTRY, the single reader of the env vars
//     that relocate a client config, and the write facade that verifies its
//     own output before any caller can persist it.
//   * client-config-values.ts -- the LEAF the core and every adapter share:
//     canonicalJson, describeValueShape, positionAt, launchOf, normalizeEntry.
//     Re-exported from here, so a consumer still imports them from this file.
//     It is a separate module so that this file and client-config-json.ts do
//     not import each other (see the note on `builtInAdapter`).
//   * client-config-json.ts -- the JSON-family adapter (JSONC-tolerant and
//     strict JSON), which delegates every splice to jsonc.ts so it inherits
//     that module's byte-preservation contract. Imported HERE, at runtime, to
//     build it in; it imports nothing from this file at runtime.
//   * a sibling module -- one more adapter per syntax, registered through
//     `registerConfigAdapter`. The `"toml"` format is read by the adapter
//     target-codex-cli.ts registers at module scope, which any importer of
//     install-targets.ts gets; install, uninstall, try, import, doctor and
//     install --list all read a TOML file through this core. A format with
//     no registered adapter makes `adapterFor` throw
//     MissingConfigAdapterError.
//
// NO AMBIENT READS. This module reads `process.env` at exactly one place --
// the default argument of `readClientEnv` -- and the filesystem at exactly
// two, the default arguments of `selectSites` and `readClientConfigFile`.
// Everything else takes what it needs as a parameter, which is what keeps a
// hermetic test hermetic and what keeps a read and a write from resolving one
// path two different ways (the split `resolveAppDataDir` documents).
//
// ENTRY-LEVEL READS ARE NOT PER-ADAPTER, on purpose. `entries`, `entry`,
// `normalized`, `legacyKey`, `otherServerKeys`, `count`, `carryableEnv` and
// `carried` are methods of ClientConfigView, not of ConfigAdapter: once an adapter has
// classified the bytes into EntryView[], those questions have one answer for
// every syntax. Putting them on the adapter would mean one implementation per
// format of a rule with no format in it -- the "shared guard gets one
// adopter" failure this seam exists to remove.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { JSON_ADAPTER, JSONC_ADAPTER } from "./client-config-json.js";
import {
  canonicalJson,
  describeValueShape,
  isRecord,
  normalizeEntry,
  positionAt,
  stringMap,
} from "./client-config-values.js";
import {
  ENTRY_NAME,
  type InstallOS,
  type LaunchEntry,
  LEGACY_ENTRY_NAMES,
  type ResolvedPath,
} from "./install-target-model.js";

// The shared value helpers live in the leaf module (see the header) and are
// re-exported here so every consumer keeps one import path for the model.
export { canonicalJson, describeValueShape, launchOf, normalizeEntry, positionAt } from "./client-config-values.js";

// ---------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------

/** The config syntaxes a client can store its server map in.
 *
 *  `"jsonc"` is JSON as editors actually write it: `//` comments and trailing
 *  commas are legal and MUST survive a write. `"json"` is strict JSON -- a
 *  comment or a trailing comma makes the file unloadable for its client, so a
 *  write into one is refused rather than producing a file the client silently
 *  skips. Strictness is therefore a property the TARGET declares (see
 *  `effectiveConfigFormat`), never a guess about the bytes.
 *
 *  `"toml"` is read by the adapter target-codex-cli.ts registers at module
 *  scope (any importer of install-targets.ts gets it). It is still `adapterFor`
 *  that resolves it, so a build without that registration refuses the format
 *  by name instead of a consumer discovering the gap as a parse failure. */
export type ConfigFormat = "json" | "jsonc" | "toml";

/** Every DECLARED format, for a caller that has to enumerate them. Not "every
 *  format with an adapter" -- ask `hasConfigAdapter` for that. */
export const CONFIG_FORMATS: readonly ConfigFormat[] = ["json", "jsonc", "toml"];

/** How a format is NAMED in a user-facing sentence: "is not valid JSON",
 *  "exists but TOML is malformed". JSONC answers "JSON", which is what
 *  install and doctor print today and what the user's editor calls the file. */
export type SyntaxName = "JSON" | "TOML";

export function syntaxNameFor(format: ConfigFormat): SyntaxName {
  switch (format) {
    case "json":
    case "jsonc":
      return "JSON";
    case "toml":
      return "TOML";
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }
}

/** The container a syntax keeps its server map in, as the full noun phrase a
 *  sentence needs: "not a JSON object", "not a TOML table". It returns the
 *  article too, so a template cannot double a word. */
export function containerNounFor(syntax: SyntaxName): string {
  return syntax === "TOML" ? "a TOML table" : "a JSON object";
}

/** A value the USER's file holds for a top-level key, for the one note,
 *  warning, refusal or doctor line that names it. A scalar is spelled;
 *  anything else is named by its shape, never echoed (it is the user's, and
 *  it can be any size). One function for install-cmd.ts and doctor-cmd.ts,
 *  which used to hold a hand-twinned copy each. */
export function spellRootValue(value: unknown, syntax: SyntaxName): string {
  if (!isRootScalar(value)) return Array.isArray(value) ? describeValueShape(value) : containerNounFor(syntax);
  if (typeof value === "string") return JSON.stringify(value);
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** Whether spellRootValue SPELLS `value` rather than naming its shape: the
 *  one scalar test, so install's by-hand step (keptRootStep) cannot drift from
 *  the spelling it follows -- a kind spelled as a scalar but handed the
 *  shape's delete-and-rewrite step, or the other way round. */
export function isRootScalar(value: unknown): value is string | number | bigint | boolean | Date {
  return (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    value instanceof Date
  );
}

/** Where a top-level line goes when the user adds it by hand. In TOML a
 *  `key = value` line after a `[table]` header is a key OF that table, so
 *  "at the top level" is not enough of an instruction there -- the end of the
 *  file is usually inside the last table. Shared by install and doctor. */
export function rootLinePlacement(syntax: SyntaxName): string {
  return syntax === "TOML" ? "above the first table in the file" : "at the top level of the file";
}

/** Where a client keeps its server map, as data.
 *
 *  `root` is the container key -- "mcpServers" for almost everyone, "servers"
 *  for VS Code, "context_servers" for Zed, "mcp_servers" for Codex. It is the
 *  LAST segment of a ResolvedPath's containerPath; the earlier segments (for
 *  Claude Code's local scope) are the resolver's business. */
export interface ConfigShape {
  format: ConfigFormat;
  root: string;
  /** Who owns the file. `"shared"` (the default, and every existing target)
   *  is a user config yaw-mcp splices into. `"dedicated"` is a file yaw-mcp
   *  creates for itself. Nothing in src/ reads it yet: it is carried data, and
   *  uninstall says exactly what it says for a shared file (pinned in
   *  target-continue.test.ts). */
  ownership?: "shared" | "dedicated";
  /** Settings OUTSIDE the server map that install adds at the top level of
   *  the file when they are missing, because the client's own default for
   *  them keeps yaw-mcp from working (Codex's
   *  `mcp_optional_startup_grace_ms = 0`). Absent on every row that needs
   *  none.
   *
   *  ADD-ONLY, by contract: a key already in the file -- at any value -- is
   *  the user's and is never changed. At another value install says which
   *  value it recommends and that the value is the user's to change (and,
   *  for a value outside the default's `accepts`, that a release of the
   *  client that reads the key will not load the file with it; for one NO
   *  release loads the file with, it refuses to write into the file at all:
   *  see `RootValueRefusal.everyRelease`); at the same value it says
   *  nothing. Only install adds one; uninstall leaves it (it is not a
   *  server, and it may be the user's own). A row may declare these only when
   *  its format's adapter implements `readRootKey` and `insertRootKey`;
   *  anything else is a programming error that `planRootDefaults` and the
   *  write facade name. */
  rootDefaults?: readonly ConfigRootDefault[];
}

/** A value a top-level default is written with. */
export type RootDefaultValue = number | string | boolean;

/** A type a client reads a top-level key as, when it will not load a file
 *  that sets the key to anything else (`ConfigRootDefault.accepts`).
 *
 *  `"unsigned-integer"`: an integer -- written as one, never as a float --
 *  from 0 to 2^63 - 1. The ceiling is the largest integer TOML has (its
 *  integers are 64-bit signed). The TOML reader here parses a larger one as a
 *  bigint, but Codex 0.156.1 refuses 2^63 at parse ("u64 value was too
 *  large") and loads 2^63 - 1. */
export type RootValueType = "unsigned-integer";

/** One top-level setting a row wants present, as DATA: consumers key on this,
 *  never on the client id. */
export interface ConfigRootDefault {
  /** The top-level key, unquoted (`mcp_optional_startup_grace_ms`). */
  key: string;
  /** An integer here must be written, and read back, as an integer, so an
   *  integral value the adapter can only spell as a float -- in TOML, one
   *  for a key the renderer always writes as a float (`startup_timeout_sec`,
   *  `tool_timeout_sec`), or one of magnitude 1e21 or more -- cannot be a
   *  default: the write and the --dry-run preview both refuse it. */
  value: RootDefaultValue;
  /** Why the value matters, as one clause install prints after
   *  `Added <key> = <value> to <file>: ` -- and after the recommendation when
   *  the file already sets another value the client takes. ASCII, no
   *  trailing period. */
  why: string;
  /** The type the CLIENT reads the key as, when it will not load a file that
   *  sets the key to anything else (Codex reads
   *  `mcp_optional_startup_grace_ms` as a u64). `planRootDefaults` marks a
   *  value already in the file outside it as `refused`, and install then
   *  says a release of the client that reads the key will not load the file
   *  with that value, in place of `why` -- which describes what a value the
   *  client takes does, and so is false for one it refuses. Where the
   *  refusal holds for every release (`RootValueRefusal.everyRelease`),
   *  install refuses to write into the file instead. Absent: install makes
   *  no claim about which values the client takes. The default's own `value`
   *  must be one of them. */
  accepts?: RootValueType;
}

/** Whether a top-level key is set in a file, and to what (read from the
 *  PARSED document, never from the text).
 *
 *  `float` is there only when the syntax wrote the value as a FLOAT (for
 *  example `0.0`, `1000.0`, `0.5` or `inf`), and holds the spelling as
 *  written. A float can parse to the same JS number an integer does (TOML
 *  `0.0` and `0`), so comparing values alone would call those equal; a client
 *  that types the key as an integer does not. */
export type RootKeyRead = { present: false } | { present: true; value: unknown; float?: string };

/** The part of a scope spec that can override the target's format.
 *
 *  Claude Code stores user and local scope in `~/.claude.json` (which it
 *  writes itself) but reads a project's `.mcp.json` strictly: a comment there
 *  makes it skip the whole file. So strictness is per SCOPE, not per client,
 *  and one flag on the scope spec turns a `"jsonc"` target into a strict
 *  `"json"` site. */
export interface ConfigStrictness {
  strictJson?: boolean;
}

/** The format a SITE is actually read and written with: the target's format,
 *  narrowed to strict JSON when the scope says the client parses that file
 *  strictly. Only `"jsonc"` narrows -- a scope cannot make TOML strict, and a
 *  target that already declares `"json"` is strict everywhere. */
export function effectiveConfigFormat(shape: ConfigShape, scope?: ConfigStrictness): ConfigFormat {
  return scope?.strictJson === true && shape.format === "jsonc" ? "json" : shape.format;
}

// ---------------------------------------------------------------------------
// Addresses, sites and reads
// ---------------------------------------------------------------------------

/** Where the entry map lives inside one file, in that file's own syntax.
 *
 *  OPAQUE to consumers: only this module and the adapters read its fields. A
 *  consumer holds one because the resolver produced it, passes it back, and
 *  never walks it -- which is the point, since walking it is what tied a
 *  dozen functions to JSON. */
export interface EntryAddress {
  format: ConfigFormat;
  /** Key path to the container: `["mcpServers"]`, `["servers"]`,
   *  `["context_servers"]`, `["mcp_servers"]`, or Claude Code's local-scope
   *  three-segment path through its per-project map. */
  containerPath: readonly string[];
}

/** One file a (client, scope) writes to.
 *
 *  Almost every target resolves to exactly one site. Cline fans out: a shared
 *  file plus one copy under every editor whose Cline extension storage
 *  exists, because a shared-file-only install is invisible to most Cline
 *  windows. `detectDir` is what splits the two kinds:
 *
 *    * `null`  -- written unconditionally (every existing target, and Cline's
 *                 shared file). The file need not exist yet.
 *    * a path  -- written only when that directory already exists. A
 *                 DIRECTORY rather than the config file itself, so a detected
 *                 editor with no MCP settings yet still gets one. */
export interface ConfigSite {
  /** Stable id for messages and tests: "default", "shared", "vscode". */
  id: string;
  /** How the site is named in a row or a Done line: "Cline (VS Code)". */
  label: string;
  /** Absolute path, display path and container path, from the resolver. */
  resolved: ResolvedPath;
  /** The site's EFFECTIVE format -- `effectiveConfigFormat` already applied,
   *  so a strict scope of a JSONC target reads as `"json"` here. */
  format: ConfigFormat;
  detectDir: string | null;
}

/** The sites of a target that this machine actually has: every unconditional
 *  site, plus each conditional one whose `detectDir` exists.
 *
 *  `exists` is the seam a test overrides. Order is preserved, so a shared file
 *  stays first and rows come out in table order. */
export function selectSites(sites: readonly ConfigSite[], exists: (p: string) => boolean = existsSync): ConfigSite[] {
  return sites.filter((site) => site.detectDir === null || exists(site.detectDir));
}

/** The address of a site's entry map. */
export function addressOf(site: ConfigSite): EntryAddress {
  return { format: site.format, containerPath: site.resolved.containerPath };
}

/** A position in the file's own bytes. `line` and `column` are 1-based, the
 *  spelling every editor uses; `offset` is a 0-based index into the raw text
 *  INCLUDING a leading BOM when the file has one. */
export interface ConfigPosition {
  offset: number;
  line: number;
  column: number;
}

/** The file parses for yaw-mcp but NOT for the client that owns it: strict
 *  JSON carrying a comment or a trailing comma. Every server in such a file
 *  is silently not loading, so splicing one more in would print Done over a
 *  file nothing reads.
 *
 *  `detail` is the client-side parser's own complaint and `position` points at
 *  the first byte it rejected. */
export interface StrictViolation {
  syntax: SyntaxName;
  detail: string;
  position: ConfigPosition | null;
}

/** What is WRONG with such a file, as one clause a message can put a path in
 *  front of (`<path> has comments or trailing commas, ...`).
 *
 *  ONE wording for every surface that describes the state, for the reason
 *  `unparseableConfigFix` gives for its own: the write facade's refusal below,
 *  install's own refusal, doctor's CLIENTS line for the same file, and
 *  import's refusal to remove originals. Doctor used to say `present, no "mcp"
 *  entry -- run ...` about a file install cannot be made to write, so what the
 *  refusal knows has to reach the surfaces that advise instead of being
 *  re-worded beside each one.
 *
 *  It says the CONSEQUENCE, not just the syntax: "has a comment" reads as
 *  cosmetic, and the fact the user needs is that their client is loading no
 *  server at all from this file -- including any yaw-mcp entry already in it. */
export function unloadableConfigProblem(v: StrictViolation): string {
  return `has comments or trailing commas, which its client reads as invalid ${v.syntax} (${v.detail}), so no server in it is loading`;
}

/** The by-hand fix for that file. yaw-mcp will not do it: the comments are the
 *  user's, and deleting them to make its own write land is not a repair it
 *  gets to make -- so every surface hands the same two options back, and
 *  `then` is the step once the file loads again (install passes "re-run",
 *  doctor the install command for the row it is describing, import that
 *  command plus its own re-run).
 *
 *  Defined HERE rather than beside `unparseableConfigFix` and
 *  `blockedContainerFix` in install-targets.ts -- which re-exports it so
 *  consumers reach all three in one place -- because the refusal that must not
 *  disagree with it is thrown in this module, and install-targets.ts imports
 *  this one. */
export function unloadableConfigFix(then: string): string {
  return `remove the comments and trailing commas, or move the file aside, then ${then}`;
}

/** One server in the container, in file order.
 *
 *  `key` is how the client addresses it (an object key in every JSON-family
 *  target, a sub-table name in TOML). `value` is the stored value exactly as
 *  the file holds it, which is what drift comparison and carry-forward read.
 *  `launch` is the normalised launch view -- `null` when the value is not an
 *  object with a string `command`. */
export interface EntryView {
  key: string;
  value: unknown;
  launch: LaunchEntry | null;
}

/** Why a file did not parse. `"syntax"` is the parser's refusal; `"root"` is a
 *  document whose root is not a map (a JSON array, a scalar) and so has no
 *  place to put a container; `"encoding"` is a file whose bytes are not text
 *  in the encoding its syntax requires -- a TOML file that is not UTF-8 (see
 *  `decodeClientConfigBytes`) -- so no parser ran at all. The commands that
 *  refuse the file (install, uninstall, import, try) word `"encoding"` as they
 *  word `"syntax"`: "is not valid <syntax> (<detail>)". doctor prints
 *  "exists but <syntax> is malformed", and adds the detail only for
 *  `"encoding"`. */
export type MalformedReason = "syntax" | "root" | "encoding";

/** Everything reading one client config file can conclude, in one union.
 *
 *  Each kind maps onto messages and exit codes the consumers already have:
 *  `absent` is "not installed", `unreadable` is the EISDIR/EACCES/EBUSY case,
 *  `malformed` is "is not valid <syntax>" / "is not a <syntax> object",
 *  `blocked` is the non-object container key install can sometimes repair, and
 *  `unspliceable` is a file that parses but holds our entry in a shape the
 *  splicer will not edit. */
export type ConfigRead =
  /** No file, or a file that is empty or whitespace-only. */
  | { kind: "absent" }
  /** The bytes could not be read. `code` is the errno, carried separately so a
   *  caller can tell a transient read (EBUSY, EAGAIN) from a real one without
   *  matching on node's message wording. */
  | { kind: "unreadable"; code: string | null; message: string }
  | { kind: "malformed"; syntax: SyntaxName; reason: MalformedReason; detail: string; position: ConfigPosition | null }
  /** A key along the container path holds a non-object. `reparable` is true
   *  when replacing it with an empty container throws nothing away (null, a
   *  scalar, an empty array) and false when it could hold real servers in the
   *  wrong shape (a non-empty array).
   *
   *  `unloadable` rides along for the same reason it does on `ok`: a file can
   *  be BOTH strict-unloadable and blocked, and without it here a repair would
   *  be allowed into a file the client does not read. */
  | {
      kind: "blocked";
      path: readonly string[];
      shape: string;
      reparable: boolean;
      unloadable: StrictViolation | null;
    }
  /** Parses, but the entry is spelled in a way the splicer will not edit -- a
   *  TOML inline or dotted table, which cannot be extended by a later header.
   *  `reason` is the shape, as one clause after "it is". `fix` is the by-hand
   *  step that makes it editable, worded for any surface to put its own "then
   *  run ..." after; optional so an adapter written against the earlier shape
   *  of this union still compiles, and a surface that needs one falls back to
   *  a generic clause. It is per shape on purpose: no one clause is true of
   *  every spelling (see ShapeProblem.fix in client-config-toml.ts). */
  | { kind: "unspliceable"; key: string; reason: string; fix?: string }
  /** Read. `containerPresent` distinguishes "no container at that path" from
   *  "an empty container", which is what `install --list` needs to tell
   *  no-entries from other-entries. `unloadable` is non-null when the client's
   *  own parser would reject the file (see StrictViolation).
   *
   *  `containerUnspliceable` is set when the container is fine to READ but
   *  cannot take our entry: a TOML root-level inline table
   *  (`mcp_servers = { ... }`) that a later `[mcp_servers.mcp]` header would
   *  redefine, so `upsert` refuses it. Optional for the same reason `fix` is
   *  above; the JSON adapters never set it. Distinct from `blocked`, which is
   *  a container that is not an object at all: this one loads for its client,
   *  so a read-only consumer treats the file as healthy and only a surface
   *  that would send the user to install (doctor) says the run is refused. */
  | {
      kind: "ok";
      containerPresent: boolean;
      entries: readonly EntryView[];
      unloadable: StrictViolation | null;
      containerUnspliceable?: { reason: string; fix: string };
      /** Entries OTHER than ours that the file holds in a spelling the splicer
       *  will not edit -- today a Codex legacy entry (`yaw-mcp = { ... }`
       *  inline) that install would trim. Unlike an `unspliceable` read, which
       *  refuses every edit, these refuse only an edit that names one of them
       *  (applyClientConfigEdits), so a run that leaves them alone -- install
       *  or uninstall with --keep-legacy -- still writes. Doctor reads it to
       *  print the by-hand step before install refuses. Optional for the same
       *  reason as above; absent when there are none. */
      unspliceableEntries?: readonly { key: string; reason: string; fix?: string }[];
    };

// ---------------------------------------------------------------------------
// Entry transforms
// ---------------------------------------------------------------------------

/** What an entry is being built FOR. `"broker"` is the yaw-mcp entry install
 *  writes; `"upstream"` is the one-off trial entry `try` writes, pointing at
 *  someone else's server. The two differ per client, which is why every
 *  transform hook takes the purpose. */
export type EntryPurpose = "broker" | "upstream";

/** One stored entry as `import` reads it: the canonical fields, plus the three
 *  facts a client can state about an entry that are not fields at all.
 *
 *  This exists so a client's own field SPELLINGS are mapped once, beside that
 *  client, instead of import learning five vocabularies (Codex spells headers
 *  `http_headers` and disables with `enabled: false`; Zed also uses `enabled`
 *  and marks a remote-only server `remote: true`; Cline uses `disabled`). The
 *  importer reads `entry`'s canonical fields and nothing else, so a new client
 *  is a new `forImport`, never an edit to the importer. */
export interface ImportView {
  /** The entry in the shape the importer reads -- command, args, env, url,
   *  headers, type, description. A client-specific key belongs in
   *  `discardedKeys`, not here. */
  entry: Record<string, unknown>;
  // The three below are reported by a `forImport` hook and acted on by
  // `import` (runImport in import-cmd.ts).
  /** The client stores this server switched OFF. `import` writes it with
   *  `"isActive": false` and says how to turn it on. */
  disabled?: boolean;
  /** Not importable at all, in the client's own terms ("Zed resolves it
   *  through an extension"). `import` skips the server by name with this
   *  reason, on its skipped list. */
  skipReason?: string;
  /** Keys the destination cannot hold. `import` names each one in a warning
   *  beside its env/headers discard notes. */
  discardedKeys?: string[];
}

/** How one target's entry differs from the canonical shape.
 *
 *  Every hook is optional and every default is today's behaviour, so a target
 *  that declares none reads and writes byte-for-byte what it does now. */
export interface EntryTransform {
  /** Stored value -> the entry every consumer compares and inspects.
   *
   *  A client whose own installer writes a nested transport form needs it
   *  folded to the flat shape here; without that, an entry yaw-mcp put there
   *  and the client then rewrote reads as a foreign server rather than as
   *  ours. Numeric normalisation belongs here too, so a value a vendor CLI
   *  re-serialises in another spelling is not drift. Default: identity. */
  normalize?: (stored: unknown) => unknown;
  /** Fields the CLIENT owns on our entry: install neither writes them nor
   *  treats them as drift, and every path but `--force` carries them forward
   *  (a disabled flag, an auto-approve list, a timeout). The target validates
   *  them here -- a `disabled: "yes"` is the user's to fix, not ours to
   *  propagate.
   *
   *  `env` is NOT carried here: the core carries it, with its own string-only
   *  filter and its own `--force` drop line, so returning it would mean two
   *  owners for one field. `carriedFieldsOf` drops the key.
   *
   *  The hook is handed the STORED value, not the `normalize`d one -- unlike
   *  the env, which `carryableEnvOf` reads off the normalised entry. So a
   *  field that lives only inside a wrapper `normalize` unfolds (the `type`
   *  inside Cline's nested `transport`) is not carried. */
  carry?: (stored: Record<string, unknown>) => Record<string, unknown>;
  /** Fields install WRITES beyond command/args/env, and therefore compares
   *  like them (a startup timeout the client requires). Part of the entry, so
   *  a user who changes one sees it in the drift diff. */
  extraFields?: (ctx: { os: InstallOS; purpose: EntryPurpose }) => Record<string, unknown>;
  /** Windows launch policy, by purpose: whether the entry is wrapped in
   *  `cmd /c` or emitted bare for the client to resolve the `.cmd` shim
   *  itself.
   *
   *  DATA ONLY -- nothing in client-config*.ts reads this field. It lives on
   *  the transform because an entry's shape is one idea. Only `broker` is a
   *  choice: install and heal read it and hand `buildLaunchEntry` (in
   *  install-targets.ts) its `windowsWrap`. `upstream` is typed to the one
   *  value the builder implements -- its upstream branch (try's entries)
   *  always wraps on Windows and no caller consults the row -- so a row cannot
   *  declare a `"bare"` that would be silently ignored. Widen it only together
   *  with a reader. */
  windowsLaunch?: { broker: "cmd-wrap" | "bare"; upstream: "cmd-wrap" };
  /** Stored value -> the entry `import` reads, in the client's own terms.
   *  `importViewOf` applies it; without it an entry imports as its normalised
   *  self and nothing is disabled, skipped or discarded.
   *
   *  The hook is what keeps a client's field names OUT of the importer: a
   *  target maps its own spellings here, so adding a client never edits
   *  import-cmd.ts (which is why it belongs to the transform rather than to
   *  the importer's own table). */
  forImport?: (stored: Record<string, unknown>) => ImportView;
}

/** The env a rewrite carries forward from a stored entry: string values only,
 *  undefined when there is nothing to carry.
 *
 *  Read off the entry as the target's `normalize` hook folds it, when a
 *  `transform` is passed: a client that stores the launch under a nested key
 *  (Cline's `{ transport: { command, args, env } }`) keeps its env there, and
 *  the stored value's own top level has none -- so a rewrite reading the
 *  stored value dropped an env the drift comparison could see. A hook that
 *  returns a non-object leaves the stored value as the one read, the rule
 *  `importViewOf` applies. */
export function carryableEnvOf(stored: unknown, transform?: EntryTransform): Record<string, string> | undefined {
  const normalized = normalizeEntry(stored, transform);
  const from = isRecord(normalized) ? normalized : stored;
  if (!isRecord(from)) return undefined;
  return stringMap(from.env);
}

/** The client-owned fields a rewrite carries forward, per the target's own
 *  `carry` hook. `env` is dropped here even if a hook returns it -- the core
 *  owns that field. */
export function carriedFieldsOf(stored: unknown, transform?: EntryTransform): Record<string, unknown> {
  if (transform?.carry === undefined) return {};
  if (!isRecord(stored)) return {};
  const carried = { ...transform.carry(stored) };
  delete carried.env;
  return carried;
}

/** One stored entry as `import` should read it.
 *
 *  With no `forImport` hook the entry imports as its NORMALISED self -- which
 *  is what makes a client that stores our own launch under a nested transport
 *  key import as a launchable server rather than as an opaque object -- and
 *  nothing is disabled, skipped or discarded. A hook replaces that default
 *  outright: the target has the whole say over its own entries.
 *
 *  A normalise hook that returns a non-object leaves the STORED value as the
 *  entry, so a transform written for one shape cannot turn a foreign server
 *  into an empty import. */
export function importViewOf(stored: Record<string, unknown>, transform?: EntryTransform): ImportView {
  if (transform?.forImport !== undefined) return transform.forImport(stored);
  const normalized = normalizeEntry(stored, transform);
  return { entry: isRecord(normalized) ? normalized : stored };
}

export interface ComposeEntryOptions {
  /** What the launcher built: command, args, and an env of its own for the
   *  upstream shape. Wins over everything else. */
  base: LaunchEntry | Record<string, unknown>;
  transform?: EntryTransform;
  os: InstallOS;
  purpose: EntryPurpose;
  /** Env carried from the stored entry, from `carryableEnvOf`. Fills a gap
   *  only: an entry that brings its own env is untouched. `--force` passes
   *  nothing, which is how that flag becomes a true overwrite. */
  env?: Record<string, string>;
  /** Client-owned fields carried from the stored entry, from
   *  `carriedFieldsOf`. `--force` passes nothing. */
  carried?: Record<string, unknown>;
}

/** The entry to write: carried client fields, then the target's extra fields,
 *  then the built launch entry, then the carried env.
 *
 *  Precedence is deliberate and tested: the launch entry is LAST of the three
 *  spreads, so neither a stale carried field nor a target's extra field can
 *  change the command or the args install is writing. The env fill matches
 *  install's rule exactly -- it applies only when the composed entry has no
 *  env of its own and the carried map is non-empty. */
export function composeEntry(opts: ComposeEntryOptions): Record<string, unknown> {
  const extra = opts.transform?.extraFields?.({ os: opts.os, purpose: opts.purpose }) ?? {};
  const out: Record<string, unknown> = { ...opts.carried, ...extra, ...opts.base };
  if (out.env === undefined && opts.env !== undefined && Object.keys(opts.env).length > 0) out.env = opts.env;
  return out;
}

// ---------------------------------------------------------------------------
// Reload
// ---------------------------------------------------------------------------

/** What the user has to do before the client picks up a config change.
 *
 *  `"restart"` is the default and today's wording. `"live"` is a client with a
 *  file watcher. `"reload-window"` is an editor extension with no watcher on
 *  the file yaw-mcp wrote, where a full restart is more than the user needs.
 *  `"next-session"` is a CLI that reads its MCP config once, when a session
 *  starts, so there is no running app to restart: the entry reaches the next
 *  session (typed). */
export type ReloadKind = "live" | "restart" | "reload-window" | "next-session";

/** The sentence after "Done: <label> is configured." for one reload kind.
 *
 *  `undefined` means `"restart"`, and that branch returns the string install
 *  prints today byte-for-byte, so routing the existing targets through here
 *  changes no output.
 *
 *  `what` is what the write changed. `"server"`, the default, is the wording
 *  every row has always printed, so a caller that does not pass it gets the
 *  bytes it always got. `"change"` is for a run that wrote files but gave none
 *  of them a new or changed entry -- it added a top-level default
 *  (`ConfigShape.rootDefaults`), trimmed a legacy key and/or added a
 *  permissions.allow grant, and left every entry as it was: "the new MCP
 *  server" would name a server the run did not add, so each kind names the
 *  change instead. */
export function reloadDoneClause(
  reload: ReloadKind | undefined,
  label: string,
  what: "server" | "change" = "server",
): string {
  const server = what === "server";
  switch (reload) {
    case "live":
      return server
        ? `${label} starts the server when the file is saved -- no restart needed.`
        : `${label} picks the change up when the file is saved -- no restart needed.`;
    case "reload-window":
      return `Reload the IDE window to pick up the ${server ? "new MCP server" : "change"}.`;
    case "next-session":
      return `${label} picks the ${server ? "entry" : "change"} up in its next session.`;
    default:
      return `Restart it to pick up the ${server ? "new MCP server" : "change"}.`;
  }
}

/** The sentence uninstall's Done line prints after "no longer launches
 *  yaw-mcp", for one reload kind.
 *
 *  Only `"next-session"` differs. Every other kind -- `"live"` and
 *  `"reload-window"` included -- returns the one clause uninstall printed for
 *  every row before this function existed, byte for byte, so routing those
 *  rows through here changes no output. Whether a live client needs that
 *  restart to DROP a server is a separate question this function does not
 *  reopen. */
export function reloadRemovalClause(reload: ReloadKind | undefined, label: string): string {
  return reload === "next-session"
    ? `${label} drops the server in its next session.`
    : "Restart it to drop the server.";
}

// ---------------------------------------------------------------------------
// Adapters and the registry
// ---------------------------------------------------------------------------

/** Everything one config syntax has to be able to do.
 *
 *  `classify` is pure and NEVER throws: every failure is a ConfigRead kind,
 *  because a consumer that has to try/catch a read is a consumer that will
 *  report a parse error as a missing install. The writing methods may throw (a
 *  splice can refuse), and `applyClientConfigEdits` is what turns that into
 *  the existing "Refusing to overwrite" path. */
export interface ConfigAdapter {
  /** How this syntax is named in a sentence. */
  syntax: SyntaxName;
  /** Read `raw` at `addr` and say what it is. `transform` only affects
   *  `EntryView.launch`, never the classification. */
  classify(raw: string, addr: EntryAddress, transform?: EntryTransform): ConfigRead;
  /** Upsert one entry, appending a NEW key after the container's last member
   *  and replacing an existing one in place. `raw === null` means the file
   *  does not exist: render a fresh document. */
  upsert(raw: string | null, addr: EntryAddress, key: string, entry: Record<string, unknown>): string;
  /** Remove one entry. Returns `raw` ITSELF -- the same reference,
   *  byte-identical, BOM included -- when the entry is not there, which is the
   *  no-op contract `removeJsoncEntry` already has and which try's cleanup and
   *  doctor's GC both detect by identity. */
  remove(raw: string, addr: EntryAddress, key: string): string;
  /** Replace a reparable blocked container key with an empty container. */
  repairContainer(raw: string, addr: EntryAddress, blockedPath: readonly string[]): string;
  /** What `--dry-run` prints: the entry as it would appear, in the file's own
   *  syntax. `creating` is true when the file does not exist yet. */
  renderPreview(addr: EntryAddress, key: string, entry: Record<string, unknown>, creating: boolean): string;
  /** How to name the container in a message: the file alone, or the file plus
   *  the nested container it holds. */
  describeLocation(absolute: string, addr: EntryAddress): string;
  /** The whole document, canonically rendered, with our entries taken out --
   *  the "everything the edit was not about" fingerprint the post-write check
   *  compares. Valid only on text `classify` returned `ok` for (or, for the
   *  strict flavour, `ok` with `unloadable` set); throws otherwise.
   *
   *  `drop` names the entries to remove from the container. `dropContainer`
   *  removes the container itself instead, for the two edits that legitimately
   *  change it: a repair, and an upsert that creates it. `dropRoot` names
   *  TOP-LEVEL keys to remove, for the one edit that legitimately adds one (a
   *  `rootDefault`); only an adapter that implements `insertRootKey` is ever
   *  handed it. */
  canon(
    raw: string,
    addr: EntryAddress,
    opts?: { drop?: readonly string[]; dropContainer?: boolean; dropRoot?: readonly string[] },
  ): string;
  /** OPTIONAL, with `insertRootKey`: read one top-level key of `raw` from the
   *  parsed document. Present only on an adapter whose syntax has top-level
   *  settings a row declares `rootDefaults` for (TOML); the JSON family does
   *  not implement it. Valid on text `classify` returned `ok` for. */
  readRootKey?(raw: string, key: string): RootKeyRead;
  /** OPTIONAL, with `readRootKey`: add one top-level `key = value` to `raw`
   *  (`null` means no file: render the line alone) and return the new text.
   *  MUST refuse (throw) when the key is already present, and must change no
   *  existing line (whitespace it adds around the new line -- a separating
   *  blank line, a line break on a last line that had none -- aside). It
   *  reaches a file only through `applyClientConfigEdits`, which verifies the
   *  result like every other edit; `previewRootDefaults` also calls it, with
   *  `null`, to render the line alone for --dry-run, and writes nothing. */
  insertRootKey?(raw: string | null, key: string, value: RootDefaultValue): string;
  /** OPTIONAL: `entry` as it will READ BACK once this syntax has written it --
   *  the adapter's own omissions applied. The TOML renderer writes no
   *  `[...env]` sub-table for an empty `env: {}` (Codex's own
   *  `!env.is_empty()`), so the stored table has no `env` key; without this
   *  hook the write facade compared the entry it was handed, saw the missing
   *  key, and refused a write that was correct. An adapter that writes every
   *  key it is given (the JSON family) leaves it out, and the facade compares
   *  the entry as handed. */
  entryAsWritten?(entry: Record<string, unknown>): Record<string, unknown>;
}

export class MissingConfigAdapterError extends Error {
  readonly format: ConfigFormat;
  constructor(format: ConfigFormat) {
    const syntax = syntaxNameFor(format);
    super(
      `no config adapter for "${format}" -- this build of yaw-mcp cannot read or write ${syntax} client configs. ` +
        `Register one with registerConfigAdapter("${format}", ...) before using a ${format} target.`,
    );
    this.name = "MissingConfigAdapterError";
    this.format = format;
  }
}

/** Adapters registered at runtime, by format. The JSON family is not in here
 *  -- it is built in (see `builtInAdapter`) -- so a stray reset cannot leave
 *  the existing targets without a reader. */
const REGISTERED = new Map<ConfigFormat, ConfigAdapter>();

/** The adapters this module ships.
 *
 *  Read inside a FUNCTION rather than at module scope. It USED to be
 *  load-bearing: client-config-json.ts imported its helpers from this file,
 *  so a top-level `const ADAPTERS = { json: JSON_ADAPTER }` here threw a TDZ
 *  ReferenceError whenever the json module happened to be loaded first. Those
 *  helpers now live in client-config-values.ts and the json adapter imports
 *  nothing from this file at runtime (its imports from here are `import
 *  type`, erased), so there is no cycle and no order to get wrong.
 *  client-config-json.test.ts still imports that module first, but that only
 *  shows the json-first order loads today: with this read function-scoped it
 *  would load just as well if the cycle came back, so the test cannot tell a
 *  removed cycle from a survived one. What keeps it removed is the
 *  types-only import at the top of client-config-json.ts, which nothing but
 *  review enforces. The function stays because a lookup by format is the
 *  shape the registry below has too. */
function builtInAdapter(format: ConfigFormat): ConfigAdapter | undefined {
  if (format === "json") return JSON_ADAPTER;
  if (format === "jsonc") return JSONC_ADAPTER;
  return undefined;
}

/** Add the adapter for one format. Call it from the adapter's OWN module, at
 *  module scope, so importing that module is what makes the format usable.
 *
 *  Refuses a second adapter for a format that already has one: two readers of
 *  one syntax is the split this seam exists to prevent, and a second
 *  registration is far more likely to be a mistake than an upgrade. */
export function registerConfigAdapter(format: ConfigFormat, adapter: ConfigAdapter): void {
  if (builtInAdapter(format) !== undefined || REGISTERED.has(format)) {
    throw new Error(`a config adapter for "${format}" is already registered`);
  }
  REGISTERED.set(format, adapter);
}

/** True when `format` can be read and written in this build. */
export function hasConfigAdapter(format: ConfigFormat): boolean {
  return builtInAdapter(format) !== undefined || REGISTERED.has(format);
}

/** The adapter for `format`, or a MissingConfigAdapterError naming it. */
export function adapterFor(format: ConfigFormat): ConfigAdapter {
  const adapter = builtInAdapter(format) ?? REGISTERED.get(format);
  if (adapter === undefined) throw new MissingConfigAdapterError(format);
  return adapter;
}

/** TEST SEAM. Drops every adapter registered at runtime; the built-in JSON
 *  family is unaffected. Exists so a test can assert the
 *  no-adapter-for-this-format refusal after another test registered a stub for
 *  that same format. */
export function resetConfigAdapterRegistry(): void {
  REGISTERED.clear();
}

// ---------------------------------------------------------------------------
// Shared value helpers (every adapter uses these)
// ---------------------------------------------------------------------------

// `canonicalJson` and `describeValueShape` live in client-config-values.ts
// (re-exported above).

/** A text's own line ending, read from its first line break: CRLF, LF or a
 *  lone CR, and LF when it has none.
 *
 *  Syntax-agnostic -- it reads line breaks, not JSON or TOML -- so it is the
 *  one answer for every writer that adds a line break of its own to a file
 *  the user owns. The TOML adapter's `detectTomlEol` is this function.
 *  jsonc.ts keeps a private copy of the same regex: the JSON adapter this
 *  module imports is built on it, so an import back from there would be a
 *  cycle. */
export function detectLineEnding(text: string): "\r\n" | "\n" | "\r" {
  const match = /\r\n|\n|\r/.exec(text);
  return match === null ? "\n" : (match[0] as "\r\n" | "\n" | "\r");
}

/** `text` with exactly one final line break, never doubled, in the text's own
 *  line ending.
 *
 *  A splice leaves the bytes outside its own span alone, so a file that did
 *  not end in a line break comes back without one. Every caller that WRITES
 *  terminates it -- POSIX tools and diffs both want the line break, and the
 *  file is being rewritten anyway.
 *
 *  The line break added is the text's own (`detectLineEnding`): LF only when
 *  the text uses LF or has no line break at all. A bare LF appended to a CRLF
 *  file left it with mixed line endings -- a CRLF config.toml whose last line
 *  had none, after a table in the middle was replaced, is how that was found.
 *  A text that already ends in a line break is returned as it is: one ending
 *  in LF (so CRLF too), and, in a CR-only file, one ending in a lone CR --
 *  there the CR is the file's whole line break. A lone CR at the end of any
 *  other text gets an LF after it. In a CRLF file that CR is half of the
 *  file's line break, so it is completed rather than left dangling. In an LF
 *  file it is no line break the file uses, so the file still needs its LF;
 *  the CR stays where the user put it, in front of that LF.
 *
 *  EMPTY text stays empty. A removal that takes the only table out of a
 *  config.toml leaves zero bytes (see `verifyEdits`), and a file of one line
 *  break is not "nothing": it would be one byte that is neither the empty
 *  file Codex reads as an empty table nor anything the user wrote. There is
 *  no line to terminate.
 *
 *  Apply this to text you are about to write, never to a value you are
 *  comparing by identity: a no-op removal returns its input string itself, and
 *  terminating that would turn "nothing changed" into a phantom write. */
export function terminateWithNewline(text: string): string {
  if (text === "") return text;
  if (text.endsWith("\n")) return text;
  const eol = detectLineEnding(text);
  if (text.endsWith("\r")) return eol === "\r" ? text : `${text}\n`;
  return text + eol;
}

/** The legacy entry key present among `keys`, or null -- in LEGACY_ENTRY_NAMES
 *  order, so the upgrade nudge names the stale key it found.
 *
 *  Over KEYS rather than an object, so it also answers for a syntax whose
 *  entries are not object members, and so a caller holding a parsed object
 *  (doctor) passes `Object.keys(container)`: own keys only, never a name that
 *  an `in` test would find on the prototype chain. The one lookup; an
 *  object-shaped twin in install-targets.ts was folded into it. */
export function findLegacyKey(keys: readonly string[]): string | null {
  return LEGACY_ENTRY_NAMES.find((name) => keys.includes(name)) ?? null;
}

/** The npm spec of this package as an argv token: bare, or with a version or
 *  dist-tag. Anchored at both ends, so `@yawlabs/mcp-compliance` and every
 *  other `@yawlabs/mcp-*` package is a different token. */
const BROKER_PACKAGE_SPEC = /^@yawlabs\/mcp(?:@[^/\s]*)?$/;
/** This package's entry file inside a node_modules tree, as a launcher is
 *  handed it (`node <path>`, or the oam-hosted entry install writes). */
const BROKER_ENTRY_FILE = /[\\/]@yawlabs[\\/]mcp[\\/]dist[\\/]index\.js$/;
/** The `yaw-mcp` bin, bare or as a path, with the shim extensions Windows
 *  adds. */
const BROKER_BIN = /(?:^|[\\/])yaw-mcp(?:\.cmd|\.exe|\.ps1)?$/i;
const CMD_EXE = /(?:^|[\\/])cmd(?:\.exe)?$/i;
/** cmd.exe's switch that runs the rest of the line: /c, or /k (run, then stay). */
const CMD_RUN_SWITCH = /^\/[ck]$/i;

/** The program a `cmd` argv runs: the first argument after `/c` (or `/k`),
 *  past any of cmd's own switches in front of it (`/d /s /c`, `/q`,
 *  `/e:on`, ...). Undefined when the argv reaches a non-switch argument, or
 *  its end, before a `/c` -- cmd then runs nothing from the argv. */
function cmdProgram(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (CMD_RUN_SWITCH.test(a)) return args[i + 1];
    if (!a.startsWith("/")) return undefined;
  }
  return undefined;
}

/** Does this (normalised) entry LAUNCH yaw-mcp, whatever key it sits under?
 *  A broker wired by hand under another name (`claude mcp add yaw -- npx -y
 *  @yawlabs/mcp@latest`) is one.
 *
 *  Three shapes: the package spec anywhere in the argv (`npx -y
 *  @yawlabs/mcp@latest`, and the `cmd /c npx ...` wrap of it), the package's
 *  own entry file anywhere in the argv, and the `yaw-mcp` bin as the command
 *  -- or as the program a `cmd /c` runs (cmdProgram). Only that program: a
 *  later argument named yaw-mcp (`cmd /c npx -y server-filesystem
 *  C:\src\yaw-mcp`, a `docker run --name yaw-mcp`) is that program's
 *  argument, not the broker.
 *
 *  Two readers: `import` skips such an entry rather than import yaw-mcp as a
 *  server of itself, and the view's `otherBrokerKeys` answers the wiring
 *  question with it. */
export function launchesBroker(entry: Record<string, unknown>): boolean {
  const command = typeof entry.command === "string" ? entry.command : "";
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
  if ([command, ...args].some((t) => BROKER_PACKAGE_SPEC.test(t) || BROKER_ENTRY_FILE.test(t))) return true;
  if (BROKER_BIN.test(command)) return true;
  if (!CMD_EXE.test(command)) return false;
  const program = cmdProgram(args);
  return program !== undefined && BROKER_BIN.test(program);
}

// ---------------------------------------------------------------------------
// The view every consumer reads
// ---------------------------------------------------------------------------

export interface ClientConfigView {
  /** What the file is. */
  readonly read: ConfigRead;
  /** The file's text, or null when there is no file. One exception: for a
   *  file refused as not UTF-8 (`malformed` with reason `"encoding"`) it is
   *  the text with every invalid sequence decoded as U+FFFD, so it is NOT the
   *  file's bytes -- which is why nothing may be written from it, and the
   *  write facade refuses every edit to a `malformed` read. */
  readonly raw: string | null;
  /** The address the entries were read at -- the one a write goes to. */
  readonly address: EntryAddress;
  /** Which of the candidate addresses that was: 0 unless the caller passed
   *  variants and a later one held the wiring. */
  readonly addressIndex: number;
  readonly adapter: ConfigAdapter;
  /** Every entry in the container, in file order. Empty for any read that is
   *  not `ok`. */
  entries(): readonly EntryView[];
  /** One entry by key (default: yaw-mcp's own). Defined whenever the KEY is
   *  present, whatever its value -- "has an entry" has always been key
   *  presence, and an entry whose value is a number is wired-and-broken, not
   *  absent. */
  entry(key?: string): EntryView | undefined;
  /** One entry's stored value as the target's `normalize` hook says every
   *  consumer should see it, or undefined when the key is absent.
   *
   *  This is the LEFT side of a drift comparison -- `EntryView.launch` answers
   *  "what would run", which is a strict subset, and the entry install is
   *  about to write carries fields beyond it. Reading it off the view rather
   *  than re-applying the hook at the callsite is what keeps the read and the
   *  comparison from normalising two different ways. */
  normalized(key?: string): unknown;
  /** The legacy key still in the container, or null. */
  legacyKey(): string | null;
  /** Other servers configured directly in this container: every key that is
   *  neither ours nor legacy and whose value is an object. */
  otherServerKeys(): string[];
  /** The `otherServerKeys` whose entry, as the target's `normalize` hook
   *  folds it, LAUNCHES yaw-mcp (`launchesBroker`): the broker wired by hand
   *  under a name that is neither ours nor legacy. `entry()` and
   *  `legacyKey()` go by key alone and do not see these. A `try` trial key is
   *  not filtered here -- a caller for whom a false "wired" is destructive
   *  excludes those itself (import's isWiredIn does). */
  otherBrokerKeys(): string[];
  /** How many entries the container holds, ours and any legacy one included.
   *  0 for every read that is not `ok`. */
  count(): number;
  /** The env a rewrite would carry forward from one entry. */
  carryableEnv(key?: string): Record<string, string> | undefined;
  /** The client-owned fields a rewrite would carry forward from one entry. */
  carried(key?: string): Record<string, unknown>;
  /** Non-null when the client's own parser would reject this file. */
  unloadable(): StrictViolation | null;
}

export interface ClassifyOptions {
  transform?: EntryTransform;
  /** Container addresses to consider, in priority order, INSTEAD of the site's
   *  own path.
   *
   *  This is how Claude Code's drive-letter-case fold reaches the model: the
   *  caller passes the helper's paths (canonical first) and the view reports
   *  the first container that holds our wiring, falling back to the first that
   *  exists and then to the canonical one. Deciding WHICH spellings are
   *  equivalent stays in install-targets.ts, which owns that question; this
   *  only picks among the paths it was handed. */
  containerPaths?: readonly (readonly string[])[];
}

/** Classify one client config file's bytes. Sync, so doctor's probe can use
 *  it; `null` raw means the file does not exist. */
export function classifyClientConfig(
  raw: string | null,
  site: ConfigSite,
  opts: ClassifyOptions = {},
): ClientConfigView {
  const adapter = adapterFor(site.format);
  const candidates =
    opts.containerPaths !== undefined && opts.containerPaths.length > 0
      ? opts.containerPaths
      : [site.resolved.containerPath];
  const addressAt = (index: number): EntryAddress => ({ format: site.format, containerPath: candidates[index] });
  if (raw === null) return makeView({ kind: "absent" }, null, addressAt(0), 0, adapter, opts);

  let chosen = 0;
  let read = adapter.classify(raw, addressAt(0), opts.transform);
  if (candidates.length > 1) {
    // The first container holding our wiring wins outright; otherwise the
    // first that exists at all, so an empty canonical container still reads as
    // "present, no entry" rather than as "not configured".
    let bestWired = isWired(read);
    let bestPresent = read.kind === "ok" && read.containerPresent;
    for (let i = 1; !bestWired && i < candidates.length; i++) {
      const other = adapter.classify(raw, addressAt(i), opts.transform);
      const wired = isWired(other);
      const present = other.kind === "ok" && other.containerPresent;
      if (wired || (present && !bestPresent)) {
        chosen = i;
        read = other;
        bestWired = wired;
        bestPresent = present;
      }
    }
  }
  return makeView(read, raw, addressAt(chosen), chosen, adapter, opts);
}

function isWired(read: ConfigRead): boolean {
  if (read.kind !== "ok") return false;
  const keys = read.entries.map((e) => e.key);
  return keys.includes(ENTRY_NAME) || findLegacyKey(keys) !== null;
}

function makeView(
  read: ConfigRead,
  raw: string | null,
  address: EntryAddress,
  addressIndex: number,
  adapter: ConfigAdapter,
  opts: ClassifyOptions,
): ClientConfigView {
  const entries = read.kind === "ok" ? read.entries : [];
  const at = (key: string | undefined): EntryView | undefined => entries.find((e) => e.key === (key ?? ENTRY_NAME));
  const others = (): EntryView[] => {
    const skip = new Set<string>([ENTRY_NAME, ...LEGACY_ENTRY_NAMES]);
    return entries.filter((e) => !skip.has(e.key) && isRecord(e.value));
  };
  return {
    read,
    raw,
    address,
    addressIndex,
    adapter,
    entries: () => entries,
    entry: (key?: string) => at(key),
    normalized: (key?: string) => {
      const found = at(key);
      return found === undefined ? undefined : normalizeEntry(found.value, opts.transform);
    },
    legacyKey: () => findLegacyKey(entries.map((e) => e.key)),
    otherServerKeys: () => others().map((e) => e.key),
    otherBrokerKeys: () =>
      others()
        .filter((e) => {
          const normalized = normalizeEntry(e.value, opts.transform);
          return isRecord(normalized) && launchesBroker(normalized);
        })
        .map((e) => e.key),
    count: () => entries.length,
    carryableEnv: (key?: string) => carryableEnvOf(at(key)?.value, opts.transform),
    carried: (key?: string) => carriedFieldsOf(at(key)?.value, opts.transform),
    unloadable: () => (read.kind === "ok" || read.kind === "blocked" ? read.unloadable : null),
  };
}

/** The keys present in the container at `prefix` inside `raw`, read with
 *  `site`'s own adapter -- `[]` for a file that is absent, does not parse, or
 *  has nothing at that prefix.
 *
 *  This is what lets a consumer enumerate candidate container paths WITHOUT
 *  parsing a client config itself. Claude Code's drive-letter-case fold is
 *  the one live user: the set of `projects[...]` keys a file carries is a
 *  question about the file, and the rule for which of them name the same
 *  project is a question about Claude Code -- so the keys come from here and
 *  the rule stays in install-targets.ts (`claudeCodeContainerPathVariants`).
 *
 *  Sync, and takes bytes rather than a path, so the async and the sync read
 *  paths can both use it on text they already hold. */
export function containerKeysAt(raw: string | null, site: ConfigSite, prefix: readonly string[]): readonly string[] {
  if (raw === null || prefix.length === 0) return [];
  const read = classifyClientConfig(raw, siteAt(site, prefix)).read;
  return read.kind === "ok" ? read.entries.map((entry) => entry.key) : [];
}

/** The same site with its container path replaced -- one FILE, a different
 *  container inside it.
 *
 *  Claude Code's `~/.claude.json` is the reason it exists: user scope reads
 *  the root container and local scope reads one per project, and an
 *  older-version drive-letter-case sibling is a third in the same file. A
 *  caller that needs the entries under a second container classifies the
 *  bytes it already has at this site, rather than mutating the site it was
 *  handed (which would send the read that follows to the wrong container) or
 *  building a ConfigSite literal of its own (which would have to restate the
 *  format, and could restate it wrong). */
export function siteAt(site: ConfigSite, containerPath: readonly string[]): ConfigSite {
  return { ...site, resolved: { ...site.resolved, containerPath: [...containerPath] } };
}

/** The offset of the first byte of `bytes` that does not begin a well-formed
 *  UTF-8 sequence, or -1 when every byte belongs to one.
 *
 *  "Well-formed" is the Unicode definition (Table 3-7 of the standard), which
 *  is what a strict decoder -- `new TextDecoder("utf-8", { fatal: true })`,
 *  Rust's `str::from_utf8` -- accepts: no overlong form (C0, C1, E0 80-9F,
 *  F0 80-8F), no surrogate (ED A0-BF), nothing past U+10FFFF (F4 90-BF,
 *  F5-FF), no stray continuation byte, no sequence cut short by another byte
 *  or by the end of the input. The offset is where the bad SEQUENCE starts --
 *  its lead byte -- which is the index Codex's own refusal names ("invalid
 *  utf-8 sequence of 1 bytes from index 11"), so the two point at one byte.
 *
 *  A scan of our own rather than a fatal TextDecoder because the decoder only
 *  says THAT the input is bad; the offset is what lets the refusal point at
 *  the byte. The test pins the two to agree. */
export function firstInvalidUtf8Offset(bytes: Uint8Array): number {
  let i = 0;
  while (i < bytes.length) {
    const lead = bytes[i];
    if (lead < 0x80) {
      i++;
      continue;
    }
    // How many continuation bytes follow this lead, and the range the FIRST
    // of them must fall in. The narrowed ranges are what rule out overlong
    // forms, surrogates and code points past U+10FFFF; every later
    // continuation byte is plain 80-BF.
    let follow: number;
    let low = 0x80;
    let high = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) follow = 1;
    else if (lead === 0xe0) {
      follow = 2;
      low = 0xa0;
    } else if (lead === 0xed) {
      follow = 2;
      high = 0x9f;
    } else if (lead >= 0xe1 && lead <= 0xef) follow = 2;
    else if (lead === 0xf0) {
      follow = 3;
      low = 0x90;
    } else if (lead === 0xf4) {
      follow = 3;
      high = 0x8f;
    } else if (lead >= 0xf1 && lead <= 0xf3) follow = 3;
    // 80-BF with no lead before it, C0/C1 (always overlong) and F5-FF (past
    // U+10FFFF, or no UTF-8 lead at all).
    else return i;
    if (i + follow >= bytes.length) return i;
    if (bytes[i + 1] < low || bytes[i + 1] > high) return i;
    for (let k = 2; k <= follow; k++) {
      if (bytes[i + k] < 0x80 || bytes[i + k] > 0xbf) return i;
    }
    i += follow + 1;
  }
  return -1;
}

/** Whether a format's files must be UTF-8, so that a read REFUSES bytes that
 *  are not, rather than decoding each bad sequence to U+FFFD -- which the next
 *  write would carry back to disk in place of the user's own bytes, far from
 *  anything the splice touched, and report success over.
 *
 *  TOML: the spec requires it ("A TOML file must be a valid UTF-8 encoded
 *  Unicode document"), and Codex will not load a config.toml that is not
 *  (S8 in target-codex-cli.ts: measured on 0.144.0, `codex mcp list` over
 *  `model = "o3<FF><FE>"` exits 1 with "Failed to read config file <path>:
 *  invalid utf-8 sequence of 1 bytes from index 11"). So a refusal costs the
 *  user nothing their client was reading.
 *
 *  The JSON family is decoded as it always has been: an invalid sequence
 *  becomes U+FFFD, and a write carries that U+FFFD back to disk. That is the
 *  same loss, but refusing those files would change what install, uninstall,
 *  try, import and heal do for every JSON client, so it is its own decision
 *  and is not made here. */
function mustBeUtf8(format: ConfigFormat): boolean {
  switch (format) {
    case "toml":
      return true;
    case "json":
    case "jsonc":
      return false;
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }
}

/** A client config's bytes as the text its adapter classifies.
 *
 *  `text` is always the file decoded as UTF-8, a leading BOM KEPT as U+FEFF
 *  -- exactly what `readFile(path, "utf8")` returns, which is how every read
 *  here decoded before this function existed, so a file that is valid UTF-8
 *  reads byte-for-byte as it always did (each adapter handles its own BOM).
 *  `malformed` is null unless the format must be UTF-8 (`mustBeUtf8`) and the
 *  bytes are not; then it is the read to report INSTEAD of classifying
 *  `text`, whose U+FFFD characters are the decoder's, not the user's.
 *
 *  Exported, and sync, so a reader that does its own IO can decode the bytes
 *  the one way `readClientConfigFile` does. */
export function decodeClientConfigBytes(
  bytes: Uint8Array,
  format: ConfigFormat,
): { text: string; malformed: Extract<ConfigRead, { kind: "malformed" }> | null } {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = buffer.toString("utf8");
  if (!mustBeUtf8(format)) return { text, malformed: null };
  const bad = firstInvalidUtf8Offset(bytes);
  if (bad === -1) return { text, malformed: null };
  const syntax = syntaxNameFor(format);
  // Everything before the bad sequence is well-formed, so it decodes to the
  // same characters on its own as it does at the head of `text`: its length is
  // where the bad sequence sits in `text`, and the line and column follow.
  const valid = buffer.subarray(0, bad).toString("utf8");
  return {
    text,
    malformed: {
      kind: "malformed",
      syntax,
      reason: "encoding",
      // The BYTE offset belongs in the detail and the position does not: the
      // facade's refusal adds " at line L column C" from `position` itself,
      // while install, uninstall, import and try print the detail alone.
      detail: `invalid UTF-8 at byte offset ${bad}, and a ${syntax} file must be UTF-8 -- re-save the file as UTF-8`,
      position: positionAt(text, valid.length),
    },
  };
}

export interface ReadSeam {
  /** Reads the file. The seam doctor's probe already has, kept so its EBUSY
   *  and EISDIR tests keep working.
   *
   *  The default returns the BYTES, and `decodeClientConfigBytes` turns them
   *  into text -- which is what lets a TOML file that is not UTF-8 be refused
   *  instead of read as U+FFFD. A seam that returns a string hands over text
   *  that is already decoded, so no UTF-8 check applies to it; return a
   *  Uint8Array to exercise that check. */
  readFile?: (path: string) => Promise<string | Uint8Array>;
}

/** Read and classify one site's file, owning the IO.
 *
 *  ENOENT is `absent`, not an error: a client that has never been configured
 *  has no file, and that is the ordinary case. Every other errno is
 *  `unreadable` WITH its code, so a caller can tell a directory at the path
 *  (EISDIR) or an AV scanner holding the handle (EBUSY) from a syntax error
 *  the user would otherwise be sent to fix.
 *
 *  A file its format requires to be UTF-8 (TOML) that is not is `malformed`
 *  with reason `"encoding"`, never classified. install, uninstall, try, import
 *  and heal read through here and already stop on a `malformed` read -- the
 *  first four refuse with exit 1, heal lists the file as one it could not
 *  check -- so none of them writes the U+FFFD a lenient decode would have put
 *  in place of the user's bytes. */
export async function readClientConfigFile(
  site: ConfigSite,
  opts: ClassifyOptions & ReadSeam = {},
): Promise<ClientConfigView> {
  const load = opts.readFile ?? ((path: string) => readFile(path));
  // The two reads this function makes WITHOUT `classifyClientConfig` (bytes it
  // could not load, bytes that are not UTF-8) are addressed the way that
  // function addresses an absent file: the first candidate container, index 0.
  const firstAddress: EntryAddress = {
    format: site.format,
    containerPath: opts.containerPaths?.[0] ?? site.resolved.containerPath,
  };
  let loaded: string | Uint8Array;
  try {
    loaded = await load(site.resolved.absolute);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === "ENOENT") return classifyClientConfig(null, site, opts);
    const read: ConfigRead = {
      kind: "unreadable",
      code: typeof code === "string" ? code : null,
      message: err instanceof Error ? err.message : String(err),
    };
    return makeView(read, null, firstAddress, 0, adapterFor(site.format), opts);
  }
  if (typeof loaded === "string") return classifyClientConfig(loaded, site, opts);
  const decoded = decodeClientConfigBytes(loaded, site.format);
  if (decoded.malformed === null) return classifyClientConfig(decoded.text, site, opts);
  return makeView(decoded.malformed, decoded.text, firstAddress, 0, adapterFor(site.format), opts);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** One edit to a client config file.
 *
 *  `rootDefault` ADDS one top-level `key = value` (a row's `rootDefaults`),
 *  and only when the key is ABSENT: the adapter refuses a present key, and
 *  the post-write check refuses it again. `key` is a top-level key, never a
 *  server name, so it is not one of the entries the entry checks drop. */
export type ClientConfigEdit =
  | { op: "upsert"; key: string; entry: Record<string, unknown> }
  | { op: "remove"; key: string }
  | { op: "repair"; path: readonly string[] }
  | { op: "rootDefault"; key: string; value: RootDefaultValue };

/** A write that was refused. Nothing has been written when this is thrown:
 *  `applyClientConfigEdits` returns TEXT, so a refusal simply means the caller
 *  has nothing to persist, and every caller already turns a splice failure
 *  into a "Refusing to overwrite" line and exit 1. */
export class ClientConfigWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientConfigWriteError";
  }
}

/** Apply `edits` to the view's text, one at a time against the running text,
 *  and return the new text -- AFTER verifying it.
 *
 *  This is the only exported way to obtain edited client-config text, which is
 *  what makes the verification unskippable: an adapter's `upsert` / `remove` /
 *  `repairContainer` is reached through here. The caller still does its own IO
 *  (install re-checks the file's fingerprint between read and write; try
 *  writes with a tightened mode), so the write itself stays where it is.
 *
 *  What it refuses before touching anything:
 *    * any read that is not `ok` -- malformed, unreadable, unspliceable, or
 *      blocked without a `repair` edit for the blocked key;
 *    * an upsert or remove naming an entry an `ok` read lists in
 *      `unspliceableEntries` (a Codex legacy entry spelled inline);
 *    * an upsert or a repair into a file the CLIENT cannot load (strict JSON
 *      carrying a comment or a trailing comma). A remove is still allowed
 *      there: taking our entry out of a file the client skips is correct, and
 *      refusing it would leave the user unable to uninstall.
 *
 *  What it verifies after:
 *    1. the result classifies `ok`, and is no less loadable than the input;
 *    2. every entry no edit named keeps its value AND its relative order;
 *    3. every upserted key reads back equal, and every removed key is gone;
 *    4. every `rootDefault` key was absent before and reads back as its value
 *       (an integer as an integer: a float of the same number is refused);
 *    5. the rest of the document -- everything but the entries the edits named,
 *       and the top-level keys a `rootDefault` edit added -- is unchanged.
 *
 *  The cost is one extra parse per write. What it buys is that a bug in a
 *  splicer refuses the write instead of corrupting the user's config. */
export function applyClientConfigEdits(
  view: ClientConfigView,
  edits: readonly ClientConfigEdit[],
  site?: { resolved: Pick<ResolvedPath, "absolute"> },
): string {
  if (edits.length === 0) throw new ClientConfigWriteError("applyClientConfigEdits: no edits to apply");
  const where = site === undefined ? "the config file" : site.resolved.absolute;
  const { adapter, address, read } = view;
  const writes = edits.some((edit) => edit.op !== "remove");
  // A `rootDefault` on an adapter that cannot read or add a top-level key is
  // a row declared against the wrong format -- a programming error, named
  // before anything is attempted rather than surfacing as a missing method.
  // Same for a key that IS the container: adding it would be a second,
  // conflicting definition of the server map.
  for (const edit of edits) {
    if (edit.op !== "rootDefault") continue;
    rootKeySupport(adapter, `a "${edit.key}" rootDefault edit`, ClientConfigWriteError);
    if (edit.key === address.containerPath[0]) {
      throw new ClientConfigWriteError(
        `a rootDefault edit cannot set "${edit.key}": that key holds the server map in ${where}`,
      );
    }
  }

  if (read.kind === "absent") {
    // A file that does not exist, or one that holds only whitespace, is
    // CREATED: the entry rendered fresh, plus any top-level defaults, applied
    // in list order. There is nothing in it to remove or repair, and one write
    // creates it with at most one entry -- the shape it has always had, plus
    // the keys.
    const state = view.raw === null ? "does not exist" : "holds only whitespace";
    const refused = edits.find((edit) => edit.op === "remove" || edit.op === "repair");
    if (refused !== undefined) {
      throw new ClientConfigWriteError(
        `${where} ${state}, so there is nothing in it to ${refused.op === "remove" ? "remove" : "repair"}`,
      );
    }
    const upserts = edits.filter((edit) => edit.op === "upsert").length;
    if (upserts > 1) {
      throw new ClientConfigWriteError(
        `${where} ${state}, and a write that creates it adds at most one entry -- ${upserts} upserts were asked for`,
      );
    }
    // The first edit starts from no text, or -- when the file is there and its
    // whitespace is CRLF -- from that whitespace, so that the TOML adapter,
    // which copies a whitespace-only file's line ending, writes the new file
    // in CRLF too. The JSON adapter renders whitespace-only text exactly as it
    // renders no text, so this changes nothing there. CRLF ONLY: a lone CR is
    // not a TOML newline, so a line the adapter ended with one would not parse,
    // and its own check would refuse a file that, started from no text, is
    // created in LF.
    let fresh: string | null = view.raw !== null && detectLineEnding(view.raw) === "\r\n" ? view.raw : null;
    try {
      for (const edit of edits) {
        if (edit.op === "upsert") fresh = adapter.upsert(fresh, address, edit.key, edit.entry);
        else if (edit.op === "rootDefault") fresh = insertRootKeyWith(adapter, fresh, edit.key, edit.value);
      }
    } catch (err) {
      throw new ClientConfigWriteError(
        `${where} could not be created (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (fresh === null) throw new ClientConfigWriteError(`${where} could not be created (no edit produced text)`);
    verifyEdits(adapter, address, null, fresh, edits, where, view);
    return fresh;
  }
  if (read.kind === "blocked") {
    // A blocked container is editable only with a `repair` edit naming that
    // exact key, and only when replacing it throws nothing away. The repair
    // has to come FIRST -- a splice into a key that still holds a non-object
    // is what the repair exists to prevent.
    const repair = edits.find((edit) => edit.op === "repair" && sameSegments(edit.path, read.path));
    if (repair === undefined || !read.reparable || edits[0] !== repair) {
      throw new ClientConfigWriteError(refusalFor(read, where, edits, adapter.syntax));
    }
  } else if (read.kind !== "ok") {
    throw new ClientConfigWriteError(refusalFor(read, where, edits, adapter.syntax));
  } else {
    // An entry the read flagged as one the splicer will not edit refuses only
    // the edit that names it -- with the same words, and the same by-hand
    // step, as an `unspliceable` read -- so the edits that leave it alone run.
    for (const edit of edits) {
      if (edit.op !== "upsert" && edit.op !== "remove") continue;
      const stuck = read.unspliceableEntries?.find((e) => e.key === edit.key);
      if (stuck !== undefined) {
        throw new ClientConfigWriteError(refusalFor({ kind: "unspliceable", ...stuck }, where, edits, adapter.syntax));
      }
    }
  }
  const unloadable = view.unloadable();
  if (unloadable !== null && writes) {
    // The remedy rides along, so a caller that surfaces this error verbatim
    // (`try`) tells the user the same two options install and doctor do. The
    // wording is the shared helpers' -- see unloadableConfigProblem.
    throw new ClientConfigWriteError(
      `${where} ${unloadableConfigProblem(unloadable)} -- refusing to write into it; ${unloadableConfigFix("re-run")}`,
    );
  }

  const before = view.raw;
  if (before === null) throw new ClientConfigWriteError(`${where} was classified without its bytes`);
  // One edit at a time, each against the RESULT of the last: every splice
  // computes its offsets against the text it is handed, so two edits applied
  // to the same input would each drop the other's change.
  //
  // A splicer that refuses becomes a ClientConfigWriteError like every other
  // refusal, so a caller has exactly one error type to handle and its message
  // still carries the splicer's own words.
  let text = before;
  try {
    for (const edit of edits) {
      if (edit.op === "upsert") text = adapter.upsert(text, address, edit.key, edit.entry);
      else if (edit.op === "remove") text = adapter.remove(text, address, edit.key);
      else if (edit.op === "rootDefault") text = insertRootKeyWith(adapter, text, edit.key, edit.value);
      else text = adapter.repairContainer(text, address, edit.path);
    }
  } catch (err) {
    if (err instanceof ClientConfigWriteError) throw err;
    throw new ClientConfigWriteError(
      `${where} could not be edited (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  verifyEdits(adapter, address, before, text, edits, where, view);
  return text;
}

/** " at line L column C", or "" with no position: the clause the write
 *  facade's refusal puts after "is not valid <syntax>".
 *
 *  Exported for an adapter whose parser reason names no place of its own (the
 *  TOML one): it ends its `detail` with this same clause, so the commands that
 *  print the detail alone still say where the file broke, and `refusalFor`
 *  below recognises the clause and does not print the position twice. */
export function configPositionClause(position: ConfigPosition | null): string {
  return position === null ? "" : ` at line ${position.line} column ${position.column}`;
}

function refusalFor(read: ConfigRead, where: string, edits: readonly ClientConfigEdit[], syntax: SyntaxName): string {
  if (read.kind === "unreadable") return `${where} could not be read (${read.message})`;
  if (read.kind === "malformed") {
    const at = configPositionClause(read.position);
    // A detail that already ENDS with this clause (see configPositionClause)
    // gives it up here, so the position is printed once, in its usual place.
    const detail = at !== "" && read.detail.endsWith(at) ? read.detail.slice(0, -at.length) : read.detail;
    return read.reason === "root"
      ? `${where} is not ${containerNounFor(read.syntax)} (it is ${read.detail})`
      : `${where} is not valid ${read.syntax}${at} (${detail})`;
  }
  if (read.kind === "unspliceable") {
    // The by-hand step rides along when the adapter gave one, the way the
    // unloadable refusal above carries its fix: a caller that prints this
    // verbatim (`try`) then tells the user what to do, not only what is wrong.
    const fix = read.fix === undefined ? "" : `; ${read.fix}, then re-run`;
    return `the "${read.key}" entry in ${where} is ${read.reason}, so yaw-mcp will not edit it${fix}`;
  }
  if (read.kind === "blocked") {
    const key = read.path.join(".");
    const repaired = edits.some((edit) => edit.op === "repair" && sameSegments(edit.path, read.path));
    if (repaired && read.reparable) {
      return `"${key}" in ${where} is ${read.shape}: its repair has to be the FIRST edit, before anything is spliced in`;
    }
    return read.reparable
      ? `"${key}" in ${where} is ${read.shape}, not ${containerNounFor(syntax)} -- it has to be repaired before an entry can be written`
      : `"${key}" in ${where} is ${read.shape}, not ${containerNounFor(syntax)} -- refusing to overwrite it`;
  }
  return `${where} cannot be edited`;
}

function sameSegments(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((segment, i) => segment === b[i]);
}

function verifyEdits(
  adapter: ConfigAdapter,
  address: EntryAddress,
  before: string | null,
  after: string,
  edits: readonly ClientConfigEdit[],
  where: string,
  view: ClientConfigView,
): void {
  // ENTRY keys only. A `rootDefault` key is a top-level setting, not a server:
  // adding it to this set would drop a same-named SERVER from every entry
  // check below, and the one key it may change is dropped from the document
  // comparison at the end instead -- and only from the top level.
  const touched = new Set<string>();
  const rootKeys: string[] = [];
  for (const edit of edits) {
    if (edit.op === "upsert" || edit.op === "remove") touched.add(edit.key);
    else if (edit.op === "rootDefault") rootKeys.push(edit.key);
  }
  let reread = adapter.classify(after, address, undefined);
  // A removal can legitimately empty the DOCUMENT, and `absent` is this
  // module's own word for "no file, or a file that is empty or whitespace-only"
  // -- so an emptied file is read back exactly, not unreadable. It cannot
  // happen in the JSON family, which leaves a residue (`{"mcpServers": {}}`);
  // a TOML file whose only table was ours comes back as zero bytes, which
  // Codex reads as an empty table, and `terminateWithNewline` leaves those
  // zero bytes alone, so that is what reaches the disk. Treating it as an
  // empty container keeps
  // every check below meaningful (no entries, so a removed key is gone and no
  // neighbour moved) instead of refusing the one uninstall that empties a
  // file. An UPSERT that produced an empty file is still a refusal: the entry
  // it claims to have written would not be there.
  if (reread.kind === "absent" && edits.every((edit) => edit.op === "remove")) {
    reread = { kind: "ok", containerPresent: false, entries: [], unloadable: null };
  }
  if (reread.kind !== "ok") {
    throw new ClientConfigWriteError(
      `writing to ${where} would have produced a file yaw-mcp cannot read back (${reread.kind}) -- nothing was written`,
    );
  }
  if (reread.unloadable !== null && view.unloadable() === null) {
    throw new ClientConfigWriteError(
      `writing to ${where} would have produced a file its client cannot load ` +
        `(${reread.unloadable.detail}) -- nothing was written`,
    );
  }

  const keptBefore = view.entries().filter((e) => !touched.has(e.key));
  const keptAfter = reread.entries.filter((e) => !touched.has(e.key));
  // Joined on NUL, as the TOML adapter's own order check is: a server name can
  // hold a space (`"my server"` is a legal JSON key and a legal quoted TOML
  // key), so a space-joined list could read two different orders as one.
  if (keptAfter.map((e) => e.key).join("\u0000") !== keptBefore.map((e) => e.key).join("\u0000")) {
    throw new ClientConfigWriteError(
      `writing to ${where} would have changed which other servers it holds, or their order -- nothing was written`,
    );
  }
  for (let i = 0; i < keptBefore.length; i++) {
    if (canonicalJson(keptBefore[i].value) !== canonicalJson(keptAfter[i].value)) {
      throw new ClientConfigWriteError(
        `writing to ${where} would have changed the "${keptBefore[i].key}" entry beside it -- nothing was written`,
      );
    }
  }

  for (const edit of edits) {
    if (edit.op === "upsert") {
      const written = reread.entries.find((e) => e.key === edit.key);
      // Compared against the entry as THIS syntax writes it back (see
      // `ConfigAdapter.entryAsWritten`): an adapter that omits a key on
      // purpose is held to its own rule, not to a key it never writes.
      const expected = adapter.entryAsWritten === undefined ? edit.entry : adapter.entryAsWritten(edit.entry);
      if (written === undefined || canonicalJson(written.value) !== canonicalJson(expected)) {
        throw new ClientConfigWriteError(
          `the "${edit.key}" entry did not read back from ${where} as it was written -- nothing was written`,
        );
      }
    } else if (edit.op === "remove" && reread.entries.some((e) => e.key === edit.key)) {
      throw new ClientConfigWriteError(
        `the "${edit.key}" entry is still in ${where} after removing it -- nothing was written`,
      );
    }
  }

  // A top-level default is ADD-ONLY: absent before, and exactly its value
  // after. Checked here as well as in the adapter's own insert, so an adapter
  // that overwrote a present key instead of refusing is still caught.
  //
  // "Exactly its value" includes the TYPE for an integer default, by the rule
  // `planRootDefaults` and the TOML adapter's `verifyTomlRootInsert` apply
  // (the same condition, spelled the same way): a float parses to the same JS
  // number (`0.0` and `0`), but it is not the integer the default is, and a
  // client that types the key as an integer refuses it. Without this check a
  // write from an adapter that spelled the integer as a float would pass, and
  // the next run's plan would report the key as another value. A default that
  // is not an integer is compared by value alone: it reads back as the float
  // it is.
  for (const edit of edits) {
    if (edit.op !== "rootDefault") continue;
    const readRoot = rootKeySupport(adapter, `a "${edit.key}" rootDefault edit`, ClientConfigWriteError).read;
    if (before !== null && readRoot(before, edit.key).present) {
      throw new ClientConfigWriteError(
        `"${edit.key}" is already set in ${where}, and a rootDefault never changes a value that is there -- nothing was written`,
      );
    }
    const back = readRoot(after, edit.key);
    if (!back.present || canonicalJson(back.value) !== canonicalJson(edit.value)) {
      throw new ClientConfigWriteError(
        `"${edit.key}" did not read back from ${where} as ${canonicalJson(edit.value)} -- nothing was written`,
      );
    }
    const integerDefault = typeof edit.value === "number" && Number.isInteger(edit.value);
    if (integerDefault && back.float !== undefined) {
      throw new ClientConfigWriteError(
        `"${edit.key}" read back from ${where} as the float ${back.float}, not the integer ${canonicalJson(edit.value)} -- nothing was written`,
      );
    }
  }

  if (before !== null) {
    // A repair replaces the container, and an upsert into a file that had none
    // creates it, so on those two paths the container itself is what the edit
    // was about -- comparing it would fail a change the caller asked for. Every
    // other path compares the container minus the entries the edits named.
    //
    // `dropRoot` takes the top-level keys a `rootDefault` edit added out of
    // both sides -- ONLY when such an edit is in the list, and only those keys,
    // so a change to any other top-level key (or to that one, on any other
    // write) still fails this comparison.
    const containerChanged =
      edits.some((edit) => edit.op === "repair") || (view.read.kind === "ok" && !view.read.containerPresent);
    const dropRoot = rootKeys.length > 0 ? { dropRoot: rootKeys } : {};
    const opts = containerChanged ? { dropContainer: true, ...dropRoot } : { drop: [...touched], ...dropRoot };
    if (adapter.canon(before, address, opts) !== adapter.canon(after, address, opts)) {
      throw new ClientConfigWriteError(
        `writing to ${where} would have changed other settings in the file -- nothing was written`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Top-level defaults (ConfigShape.rootDefaults)
// ---------------------------------------------------------------------------

/** The adapter's two root-key methods, or a throw naming the programming
 *  error: a row declared `rootDefaults` on a format whose adapter cannot read
 *  or add a top-level key. `ErrorType` lets the write facade keep its one
 *  error type while a read-side caller gets a plain Error. */
function rootKeySupport(
  adapter: ConfigAdapter,
  what: string,
  ErrorType: new (message: string) => Error = Error,
): {
  read: (raw: string, key: string) => RootKeyRead;
  insert: (raw: string | null, key: string, value: RootDefaultValue) => string;
} {
  const read = adapter.readRootKey;
  const insert = adapter.insertRootKey;
  if (read === undefined || insert === undefined) {
    throw new ErrorType(
      `${what} needs a config adapter that can read and add a top-level key, and the ${adapter.syntax} adapter ` +
        "does not implement both readRootKey and insertRootKey -- a target may declare rootDefaults only on a " +
        "format whose adapter does (a programming error, not a problem with the file)",
    );
  }
  return { read: read.bind(adapter), insert: insert.bind(adapter) };
}

function insertRootKeyWith(adapter: ConfigAdapter, raw: string | null, key: string, value: RootDefaultValue): string {
  return rootKeySupport(adapter, `a "${key}" rootDefault edit`, ClientConfigWriteError).insert(raw, key, value);
}

/** Why a value in the file is one a release of the client that reads the key
 *  will not load, as install's stderr warning spells it: "<value>, <kind>
 *  where <client> needs <needs>" -- or, when `everyRelease` is set, as the
 *  refusal install prints in place of that warning spells it.
 *
 *  `kind` is what the value is, with its article ("a string", "a negative
 *  integer", "a float"). It is absent where the value's own spelling already
 *  says what it is: install spells an array or a table as its shape, and an
 *  integer past the ceiling as the integer itself. `needs` names the rule the
 *  value breaks: "an integer" for a float, the ceiling for an integer past
 *  it, and the type's own noun for everything else.
 *
 *  `everyRelease` is set when NO release of the client loads a file that
 *  holds the value -- not only a release that reads the key -- and is the
 *  clause install prints saying why ("larger than a TOML integer holds").
 *  The only such values are integers outside the range a TOML integer
 *  holds: TOML integers are 64-bit signed, and the TOML spec has a parser
 *  throw on an integer it cannot hold, so the client's parser refuses the
 *  whole file before it reads a single key. S7 in target-codex-cli.ts has
 *  Codex 0.144.0, which predates the key, and 0.156.1 both refusing
 *  9223372036854775808 at parse; an integer below the range is the same
 *  rule, and was not run. (The reader here parses such an integer as a
 *  bigint, which is how a plan sees it at all.) A file whose key holds one
 *  as its whole value is a file its client loads nothing from, so install
 *  refuses to write into it. Only that shape is seen: a plan reads the one
 *  key's value, so an out-of-range integer NESTED in it (an array or a
 *  table) gets the array-or-table refusal and its warning, and one at any
 *  other key is never read -- the file is just as unloadable in both cases,
 *  and nothing here says so. Every other refusal depends on the release --
 *  0.144.0 loaded each such value measured -- and gets the warning, with the
 *  exit left at 0. */
export interface RootValueRefusal {
  kind?: string;
  needs: string;
  everyRelease?: string;
}

/** A key the file already sets to another value: see `RootDefaultPlan.kept`. */
export interface KeptRootDefault {
  rootDefault: ConfigRootDefault;
  value: unknown;
  float?: string;
  refused?: RootValueRefusal;
}

/** What install does about a row's `rootDefaults` in one file. */
export interface RootDefaultPlan {
  /** Absent from the file: the write adds each, as a `rootDefault` edit. */
  set: readonly ConfigRootDefault[];
  /** Present with ANOTHER value: left exactly as it is, and reported. `float`
   *  is the file's spelling when the default is an integer and the file
   *  writes the value as a float (see `planRootDefaults`). `refused` is there
   *  when the default declares `accepts` and the value is outside it. */
  kept: readonly KeptRootDefault[];
}

/** The largest integer a TOML file holds (TOML integers are 64-bit signed),
 *  and so the ceiling of `"unsigned-integer"` -- see RootValueType. */
const ROOT_INTEGER_CEILING = 9223372036854775807n;

/** The smallest integer a TOML file holds: the other end of the range. */
const ROOT_INTEGER_FLOOR = -9223372036854775808n;

/** Why a release of the client that reads the key as `type` will not load
 *  `value`, or undefined when it takes it -- with `everyRelease` set when no
 *  release loads the file at all. `float` is the reader's own mark: a JS
 *  number cannot tell `0.0` from `0`, so the value alone would pass a
 *  float. */
function refusalOf(type: RootValueType, value: unknown, float: string | undefined): RootValueRefusal | undefined {
  switch (type) {
    case "unsigned-integer": {
      const needs = "a non-negative integer";
      if (float !== undefined || (typeof value === "number" && !Number.isInteger(value))) {
        return { kind: "a float", needs: "an integer" };
      }
      if (typeof value === "number" || typeof value === "bigint") {
        // Outside TOML's integer range the file does not parse, whatever the
        // release: see RootValueRefusal.everyRelease.
        if (BigInt(value) < ROOT_INTEGER_FLOOR) {
          return { kind: "a negative integer", needs, everyRelease: "smaller than a TOML integer holds" };
        }
        if (value < 0) return { kind: "a negative integer", needs };
        if (BigInt(value) > ROOT_INTEGER_CEILING) {
          return {
            // The whole range the type takes, not only the bound this value
            // broke: a negative integer meets "no larger than" and is refused
            // too.
            needs: `a non-negative integer no larger than ${ROOT_INTEGER_CEILING}`,
            everyRelease: "larger than a TOML integer holds",
          };
        }
        return undefined;
      }
      if (typeof value === "string") return { kind: "a string", needs };
      if (typeof value === "boolean") return { kind: "a boolean", needs };
      if (value instanceof Date) return { kind: "a date or time", needs };
      // Anything else is an array or a table (TOML, the one format with a
      // root-key reader, has no null), and install spells it as its shape.
      return { needs };
    }
  }
}

/** Sort a row's `rootDefaults` for the file a view read.
 *
 *  A key the file already holds at the SAME value is in neither list: there
 *  is nothing to do and nothing to say. "Same" is canonical-JSON equality of
 *  the parsed value, so `0` and a hand-written `0` agree and a string `"0"`
 *  does not -- and, for an integer default, the TYPE as well: a float
 *  (`0.0`, `-0.0`, `0e0`) parses to the same JS number, but it is not the
 *  integer the default is (and Codex, which reads
 *  `mcp_optional_startup_grace_ms` as `Option<u64>`, refuses it), so it is
 *  kept and reported with its spelling, never read as the recommended value.
 *
 *  A default that declares `accepts` also gets every kept value outside that
 *  type marked `refused`, with the reason (a float, a string, a boolean, a
 *  date, an array, a table, a negative integer, an integer past the
 *  ceiling), and `everyRelease` as well for an integer outside TOML's
 *  range. A kept value inside it -- `1000` for Codex's key -- is not.
 *
 *  Only a file that is absent or reads `ok` gets a plan. Every other read is
 *  one the write facade refuses anyway (malformed, unreadable, unspliceable,
 *  a blocked container), and a note about a key in a file nothing will be
 *  written to is noise beside that refusal -- so those get an empty plan.
 *
 *  An empty or missing `defaults` never touches the adapter, so a row that
 *  declares none (every JSON-family row) runs exactly as before. */
export function planRootDefaults(
  view: ClientConfigView,
  defaults: readonly ConfigRootDefault[] | undefined,
): RootDefaultPlan {
  if (defaults === undefined || defaults.length === 0) return { set: [], kept: [] };
  const { read } = rootKeySupport(view.adapter, `a target's rootDefaults (${defaults.map((d) => d.key).join(", ")})`);
  if (view.read.kind === "absent") return { set: [...defaults], kept: [] };
  if (view.read.kind !== "ok" || view.raw === null) return { set: [], kept: [] };
  const set: ConfigRootDefault[] = [];
  const kept: KeptRootDefault[] = [];
  for (const rootDefault of defaults) {
    const current = read(view.raw, rootDefault.key);
    if (!current.present) {
      set.push(rootDefault);
      continue;
    }
    const integerDefault = typeof rootDefault.value === "number" && Number.isInteger(rootDefault.value);
    const float = integerDefault ? current.float : undefined;
    const refused =
      rootDefault.accepts === undefined ? undefined : refusalOf(rootDefault.accepts, current.value, current.float);
    if (float === undefined && refused === undefined) {
      if (canonicalJson(current.value) !== canonicalJson(rootDefault.value)) {
        kept.push({ rootDefault, value: current.value });
      }
      continue;
    }
    kept.push({
      rootDefault,
      value: current.value,
      ...(float === undefined ? {} : { float }),
      ...(refused === undefined ? {} : { refused }),
    });
  }
  return { set, kept };
}

/** What `--dry-run` prints for the top-level defaults a write would add: each
 *  `key = value` line in the file's own syntax, spelled as the write spells
 *  it, and nothing else. It is the LINE, not the edit: it does not show
 *  where in the file the line lands, nor the blank line the write puts under
 *  it when the file starts with a table (as a file an earlier install
 *  created does), nor a line break the write gives a last line that had
 *  none.
 *
 *  Each line comes from the adapter's own insert, so a default that insert
 *  refuses -- the TOML adapter's refuses an integral value it can only spell
 *  as a float -- throws here as the write refuses it, rather than preview a
 *  line no write would add. */
export function previewRootDefaults(view: ClientConfigView, defaults: readonly ConfigRootDefault[]): string {
  if (defaults.length === 0) return "";
  const { insert } = rootKeySupport(view.adapter, "a rootDefault preview");
  return defaults.map((d) => insert(null, d.key, d.value)).join("");
}

// ---------------------------------------------------------------------------
// The one reader of the env vars that relocate a client config
// ---------------------------------------------------------------------------

/** Every environment variable that moves a client's config file -- or says
 *  something install needs about where the client runs (typed's CLI bundle,
 *  a Yaw Mode pane) -- as DATA, so a test can assert the CLI's Environment
 *  help block names all of them.
 *
 *  Before this, `CLAUDE_CONFIG_DIR` was read in six hand-rolled places in
 *  src/. Adding more variables to six sites is exactly the one-adopter trap
 *  that makes a client honour an override in `install` and ignore it in
 *  `doctor`. */
export const CLIENT_ENV_VARS = [
  "APPDATA",
  "CLAUDE_CONFIG_DIR",
  "CLINE_DATA_DIR",
  "CLINE_DIR",
  "CLINE_MCP_SETTINGS_PATH",
  "CODEX_HOME",
  "CONTINUE_GLOBAL_DIR",
  "TYPED_CLI_BUNDLE",
  "XDG_CONFIG_HOME",
  "YAW_MODE",
] as const;

/** The overrides one environment carries. A variable that is unset -- or set
 *  to the empty string -- is ABSENT here, never present-and-empty. */
export interface ClientEnv {
  /** Windows `%APPDATA%`, reported so the env report names every variable.
   *  It does NOT drive path resolution: `resolveAppDataDir` is the one reader
   *  that decides the directory, the caller passes that to the resolver as
   *  `appData`, and the resolver overwrites this field in the `PathBase` a row
   *  sees with that same directory -- so a home override can never be
   *  undercut by the ambient value through this spelling. */
  appData?: string;
  /** Claude Code: moves BOTH `.claude.json` and `settings.json` into that
   *  directory. Reported verbatim; every path built from it goes through
   *  `envPathOverride` (trimmed, absolutized). */
  claudeConfigDir?: string;
  clineDataDir?: string;
  clineDir?: string;
  clineMcpSettingsPath?: string;
  /** Codex: the directory its `config.toml` lives in. */
  codexHome?: string;
  continueGlobalDir?: string;
  /** typed's launcher: the typed CLI bundle it runs instead of
   *  `~/.config/typed/typed-cli/cli.mjs`. Not a config location -- install
   *  probes that bundle's bytes to tell whether the typed CLI can read the file
   *  `install typed` writes. */
  typedCliBundle?: string;
  /** XDG config root. Reported VERBATIM: whether a relative value is usable is
   *  the resolver's call -- each client's own resolver is the reference for
   *  its files -- and a reader that silently dropped one would make "why is my
   *  XDG_CONFIG_HOME ignored" invisible. */
  xdgConfigHome?: string;
  /** Yaw Terminal's marker for a Yaw Mode pane: `augment` or `fresh`, where
   *  CLAUDE_CONFIG_DIR is a per-pane overlay whose settings.json does not
   *  outlive the pane. Reported verbatim; `yawModeOverlay` in
   *  claude-code-settings.ts decides what a value means. */
  yawMode?: string;
}

/** Read every client-config override from one environment.
 *
 *  THE one place this module touches `process.env`, via the default argument;
 *  every other function takes what it needs as a parameter. An EMPTY string
 *  counts as UNSET, the rule `resolveAppDataDir` already follows: an
 *  empty-but-set `%APPDATA%` is ordinary on Windows and in CI, and passing it
 *  through once made every Claude Desktop path relative, which doctor then
 *  stat-ed against the process cwd. */
export function readClientEnv(env: NodeJS.ProcessEnv = process.env): ClientEnv {
  const value = (name: (typeof CLIENT_ENV_VARS)[number]): string | undefined => {
    const raw = env[name];
    return raw !== undefined && raw.length > 0 ? raw : undefined;
  };
  const out: ClientEnv = {};
  const appData = value("APPDATA");
  if (appData !== undefined) out.appData = appData;
  const claudeConfigDir = value("CLAUDE_CONFIG_DIR");
  if (claudeConfigDir !== undefined) out.claudeConfigDir = claudeConfigDir;
  const clineDataDir = value("CLINE_DATA_DIR");
  if (clineDataDir !== undefined) out.clineDataDir = clineDataDir;
  const clineDir = value("CLINE_DIR");
  if (clineDir !== undefined) out.clineDir = clineDir;
  const clineMcpSettingsPath = value("CLINE_MCP_SETTINGS_PATH");
  if (clineMcpSettingsPath !== undefined) out.clineMcpSettingsPath = clineMcpSettingsPath;
  const codexHome = value("CODEX_HOME");
  if (codexHome !== undefined) out.codexHome = codexHome;
  const continueGlobalDir = value("CONTINUE_GLOBAL_DIR");
  if (continueGlobalDir !== undefined) out.continueGlobalDir = continueGlobalDir;
  const typedCliBundle = value("TYPED_CLI_BUNDLE");
  if (typedCliBundle !== undefined) out.typedCliBundle = typedCliBundle;
  const xdgConfigHome = value("XDG_CONFIG_HOME");
  if (xdgConfigHome !== undefined) out.xdgConfigHome = xdgConfigHome;
  const yawMode = value("YAW_MODE");
  if (yawMode !== undefined) out.yawMode = yawMode;
  return out;
}
