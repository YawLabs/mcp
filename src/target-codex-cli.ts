// The Codex CLI row, as DATA -- plus the one thing no other row needs: the
// TOML format adapter, registered into the core's registry at module scope, so
// that importing this row is what makes `format: "toml"` readable and writable.
//
// Imports the LEAF model (install-target-model.ts) and the core seam
// (client-config.ts), never install-targets.ts -- that module's own evaluation
// builds INSTALL_TARGETS out of this one, so an import back would be a cycle
// (the boundary test pins it).
//
// WHAT IS CODEX-SPECIFIC AND LIVES HERE:
//   * the file is TOML, not JSON, and its servers are `[mcp_servers.<name>]`
//     tables. The splice, the scanner, the renderer and the post-write check
//     are client-config-toml.ts's; this file is the ConfigAdapter face they
//     are reached through, and it is the ONLY module that registers "toml";
//   * `$CODEX_HOME/config.toml` else `~/.codex/config.toml` for user scope,
//     `<project>/.codex/config.toml` for project scope;
//   * `startup_timeout_sec = 60`, written because Codex's own default is 10
//     seconds and a warm `npx` fetch of @yawlabs/mcp does not reliably finish
//     inside that;
//   * `mcp_optional_startup_grace_ms = 0` at the TOP of config.toml (a root
//     key, not part of our table), added by install when it is missing and
//     never changed when it is there (S6). It is `config.rootDefaults` below
//     -- data the install core reads -- never a client-id branch, and so is
//     the type Codex reads it as (`accepts`, S7), which is how install knows
//     a value already there is one a Codex release that reads the key (0.151
//     on) will not load;
//   * `env_vars` and `enabled` are Codex's own per-server fields and are
//     carried from a stored entry on every path but --force, the way `env`
//     already is -- otherwise a user who allow-listed HTTPS_PROXY (which this
//     row's own notes tell them to do) would lose it to `install --repair`;
//   * a bare `npx` launch entry on Windows, because Codex resolves the `.cmd`
//     shim itself. That is `entry.windowsLaunch.broker: "bare"`, never a
//     client-id branch in a consumer.
//
// VENDOR EVIDENCE. Every claim below was checked on 2026-09-12 against the
// bytes named, with `curl` on the raw source / page rather than a rendered
// view:
//
//   D1 https://developers.openai.com/codex/mcp -- 308 to
//      https://learn.chatgpt.com/docs/extend/mcp?surface=cli
//      "Codex stores MCP configuration in config.toml ... By default this is
//      ~/.codex/config.toml, but you can also scope MCP servers to a project
//      with .codex/config.toml (trusted projects only)"; "Configure each MCP
//      server with a [mcp_servers.<server-name>] table"; the stdio field list
//      ("env (optional): Environment variables to set for the server",
//      "env_vars (optional): Environment variables to allow and forward",
//      `env_vars = ["LOCAL_TOKEN", { name = "REMOTE_TOKEN", source = "remote" }]`);
//      "startup_timeout_sec (optional): Timeout (seconds) for the server to
//      start. Default: 10"; "enabled (optional): Set false to dis[able]".
//   D2 https://learn.chatgpt.com/docs/config-file/config-advanced --
//      "Codex stores its local state under CODEX_HOME (defaults to ~/.codex)";
//      "Codex loads project-scoped config files only when the project is
//      trusted"; "By default, Codex treats a directory containing .git as the
//      project root".
//   S1 codex-rs/utils/home-dir/src/lib.rs -- `CODEX_HOME` counts only when set
//      AND non-empty; when set it must exist and be a directory, else Err;
//      unset falls back to `home_dir()/.codex`.
//   S2 codex-rs/rmcp-client/src/program_resolver.rs -- on Windows the program
//      is resolved with `which::which_in` against the forwarded PATH, which is
//      how "tools like `npx`, `pnpm`, and `yarn` ... work correctly on Windows
//      without requiring users to specify full paths or extensions". Unix
//      returns the program unchanged.
//   S3 the resolver landed in commit f828cd28 (2025-11-16, PR #3828);
//      `gh api repos/openai/codex/compare/f828cd28...rust-v0.58.0` reports
//      "diverged" and `...rust-v0.59.0` reports "ahead", so rust-v0.59.0
//      (published 2025-11-19) is the first release carrying it. That is the
//      floor the notes state for Windows.
//   S4 codex-rs/rmcp-client/src/stdio_server_launcher.rs -- the spawn is
//      `.current_dir(cwd).env_clear().envs(&envs)`, and
//      codex-rs/rmcp-client/src/utils.rs builds `envs` from an ALLOWLIST
//      (`DEFAULT_ENV_VARS`, `WINDOWS_CORE_ENV_VARS` on Windows) plus the names
//      in `env_vars`, the CA-certificate names, and the entry's own `env`.
//      Nothing else in the user's environment reaches the server.
//   S5 codex-rs/config/src/mcp_types.rs -- `RawMcpServerConfig` declares
//      `env: Option<HashMap<String, String>>` (string values only),
//      `env_vars: Option<Vec<McpServerEnvVar>>` where an item is a bare name
//      or `{ name, source }` with source "local" or "remote",
//      `startup_timeout_sec: Option<f64>`, `startup_timeout_ms: Option<u64>`,
//      `enabled: Option<bool>`; and `TryFrom` resolves the timeout as
//      `(Some(sec), _) => sec`, `(None, Some(ms)) => from_millis(ms)`, which
//      is the rule `normalizeCodexEntry` mirrors.
//   S6 codex-rs config_toml.rs at tag rust-v0.156.1 (lines ~309-313), the
//      ROOT key `mcp_optional_startup_grace_ms`: "Milliseconds to wait for
//      optional MCP servers while building the initial tool catalog. Defaults
//      to 1000. Set to 0 to disable the shared grace and wait for each
//      server's configured startup_timeout_sec instead." That quote, and the
//      behaviour below, come from a separate session's measurements with real
//      Codex binaries on 2026-09-24, not from a fetch made while writing this
//      row: on 0.156.1 yaw-mcp launched through this row's npx entry took 3-35+
//      s to start and its tools were ABSENT on all 8 turns of a 37 s session
//      (a server that misses the grace is left out for the whole session, not
//      added on a later turn); with `mcp_optional_startup_grace_ms = 0` at the
//      root, Codex waited the entry's `startup_timeout_sec` and the tools were
//      PRESENT from turn 1. Codex 0.144.0 accepts the key (no config error,
//      `codex mcp list` works). `required = true` on the entry was measured
//      FATAL when a start outlasts `startup_timeout_sec` ("required MCP
//      servers failed to initialize ... timed out handshaking"), so it is NOT
//      used: it would turn a slow or broken yaw-mcp into a Codex that refuses
//      to start.
//      Which releases this applies to, checked against source on 2026-09-24
//      (only 0.156.1 was measured): the key is absent from config_toml.rs at
//      rust-v0.150.0 and present from rust-v0.151.0, added by openai/codex
//      commit 124e560b93 "Make the optional MCP startup grace configurable
//      (#41199)". Before that the grace was FIXED: `OPTIONAL_MCP_STARTUP_GRACE:
//      Duration = Duration::from_secs(1)` in
//      codex-rs/codex-mcp/src/connection_manager/tool_catalog.rs is present at
//      rust-v0.147.0 and absent at rust-v0.146.0. So Codex 0.147 to 0.150 wait
//      a fixed 1 s that this key cannot change, and the fix needs Codex 0.151
//      or newer.
//   S7 the TYPE Codex reads that key as, which is `accepts` on the row's
//      rootDefault: config_toml.rs declares `pub mcp_optional_startup_grace_ms:
//      Option<u64>,` with no custom deserializer at every tag from
//      rust-v0.151.0 through rust-v0.156.1 (`gh api` on each tag's raw file,
//      2026-09-24). Measured on 0.156.1 only (`codex mcp list` with CODEX_HOME
//      in a scratch dir, 2026-09-24): 0, 1000, -0, +5, 0x10, 1_000 and
//      9223372036854775807 load; -1, "0", true, 0.0, 1979-05-27, [0] and
//      { a = 1 } each stop Codex with "failed to load bootstrap configuration"
//      and exit 1 ("expected u64"), and so do 9223372036854775808 and
//      18446744073709551615 ("u64 value was too large", at parse). Codex
//      0.144.0, which predates the key, loads every one of them but those two
//      past 2^63 - 1, which it refuses at parse as well.
//   S8 a config.toml that is not UTF-8. Measured on 0.144.0 only (`codex mcp
//      list` with CODEX_HOME in a scratch dir, 2026-09-25): over
//      `model = "o3<FF><FE>"` it exits 1 with "Failed to read config file
//      <path>: invalid utf-8 sequence of 1 bytes from index 11", and the index
//      it names is the 0-based byte offset of the first bad sequence (checked
//      at offsets 11, 22 and 5).

import { join } from "node:path";
import {
  type ConfigAdapter,
  type ConfigPosition,
  type ConfigRead,
  configPositionClause,
  type EntryAddress,
  type EntryTransform,
  type EntryView,
  type ImportView,
  launchOf,
  normalizeEntry,
  type RootDefaultValue,
  type RootKeyRead,
  registerConfigAdapter,
} from "./client-config.js";
import {
  canonTomlConfig,
  entryAsWritten,
  insertTomlRootKey,
  readTomlConfig,
  readTomlRootKey,
  removeTomlEntry,
  renderTomlEntry,
  TOML_SYNTAX,
  type TomlConfigRead,
  tomlEntryNames,
  upsertTomlEntry,
} from "./client-config-toml.js";
import {
  defineTarget,
  displayJoin,
  ENTRY_NAME,
  envPathOverride,
  LEGACY_ENTRY_NAMES,
  type PathBase,
  type ResolvedPath,
} from "./install-target-model.js";

/** Codex's container key, and the one place this file spells it. */
const CONTAINER_KEY = "mcp_servers";

// ---------------------------------------------------------------------------
// The TOML adapter
// ---------------------------------------------------------------------------

/** The position a TOML parse error is at.
 *
 *  The line and column are the PARSER's own 1-based numbers, kept verbatim so
 *  the message points where smol-toml said; the offset is derived from them so
 *  a caller that wants to slice the text can. A leading BOM is stripped before
 *  the parse and is one character of the original text, so it is added back
 *  here -- otherwise every offset in a BOM-carrying file would be one short. */
function tomlPosition(raw: string, line: number, column: number): ConfigPosition | null {
  if (line < 1 || column < 1) return null;
  const bom = raw.charCodeAt(0) === 0xfeff ? 1 : 0;
  let offset = bom;
  for (let seen = 1; seen < line; seen++) {
    const next = raw.indexOf("\n", offset);
    if (next === -1) return null;
    offset = next + 1;
  }
  return { offset: Math.min(offset + column - 1, raw.length), line, column };
}

/** The names `classify` asks about SPLICEABILITY in a way that refuses the
 *  whole file: ours alone.
 *
 *  An `unspliceable` read refuses EVERY edit through the write facade, so it
 *  is kept for the one entry every write touches. A legacy spelling install
 *  migrates is asked about separately (legacyUnspliceable, below): install
 *  EDITS a legacy entry -- it trims one with a `remove` edit in the same write
 *  that adds ours -- and the splice refuses to delete an inline or dotted
 *  spelling, so the read names it on `ok.unspliceableEntries`. The facade then
 *  refuses only an edit that would touch that entry (a legacy removal), doctor
 *  prints the by-hand step ahead of install, and an install or uninstall with
 *  --keep-legacy, which never touches it, still runs. Folding the legacy names
 *  in here instead made a file with a correct [mcp_servers.mcp] table read
 *  `unspliceable` over a neighbour that run would never edit.
 *  A SIBLING server (a third-party entry) in such a spelling is not asked
 *  about at all: nothing rewrites it. */
const SPLICEABLE_NAMES = [ENTRY_NAME];

/** The legacy entries present in an `ok` read whose spelling the splice will
 *  not remove, each with the adapter's reason and by-hand step. Re-reads only
 *  when a legacy key is actually in the container, so the common file (no
 *  legacy entry) costs nothing extra. */
function legacyUnspliceable(
  raw: string,
  containerPath: readonly string[],
  read: Extract<TomlConfigRead, { kind: "ok" }>,
): { key: string; reason: string; fix: string }[] {
  const out: { key: string; reason: string; fix: string }[] = [];
  for (const legacy of LEGACY_ENTRY_NAMES) {
    if (!read.entries.some((e) => e.key === legacy)) continue;
    const probe = readTomlConfig(raw, containerPath, [legacy]);
    if (probe.kind === "unspliceable") out.push({ key: probe.key, reason: probe.shape, fix: probe.fix });
  }
  return out;
}

function entryViewsOf(read: TomlConfigRead, transform?: EntryTransform): EntryView[] {
  if (read.kind !== "ok") return [];
  // `value` stays the STORED value -- drift comparison and carry-forward read
  // what the file holds -- while `launch` is the normalised view. Identical to
  // the JSON adapter's `entriesOf`, because that rule has no syntax in it.
  return read.entries.map(({ key, value }) => ({ key, value, launch: launchOf(normalizeEntry(value, transform)) }));
}

function classifyToml(raw: string, addr: EntryAddress, transform?: EntryTransform): ConfigRead {
  const read = readTomlConfig(raw, addr.containerPath, SPLICEABLE_NAMES);
  switch (read.kind) {
    case "absent":
      return { kind: "absent" };
    case "malformed": {
      // The codec's `detail` is the reason WITHOUT the position, and
      // smol-toml's reason names no place of its own (JSON.parse's message
      // does). install, uninstall, import and try print this read's `detail`
      // alone, so the position is appended here, as the facade's own clause:
      // its refusal recognises that ending and prints the position once.
      const position = tomlPosition(raw, read.line, read.column);
      return {
        kind: "malformed",
        syntax: TOML_SYNTAX,
        reason: "syntax",
        detail: `${read.detail}${configPositionClause(position)}`,
        position,
      };
    }
    case "blocked":
      // A document whose ROOT is not a table has no container key to name, so
      // it reads as a malformed root rather than as a blocked `""`. smol-toml
      // always returns a table, so this is a guard, not a path with a fixture.
      if (read.path.length === 0) {
        return { kind: "malformed", syntax: TOML_SYNTAX, reason: "root", detail: read.shape, position: null };
      }
      // NEVER reparable: Codex refuses to load a file whose `mcp_servers` is
      // not a table at all, and replacing that key would mean rewriting a
      // root-level key-value line -- a second kind of splice, for a shape no
      // tool writes. `repairContainer` below therefore throws, and the facade
      // never calls it because it only repairs a `reparable` read.
      return { kind: "blocked", path: read.path, shape: read.shape, reparable: false, unloadable: null };
    case "unspliceable":
      // `shape` is the clause a message puts after "it is"; `fix` is the
      // by-hand step for that shape. The splice's own `remedy` stays behind:
      // it is worded for the refusal beside install's preview.
      return { kind: "unspliceable", key: read.key, reason: read.shape, fix: read.fix };
    default: {
      // `unloadable` is a strict-JSON concept: a comment makes a .mcp.json
      // unreadable to its client. TOML has no such gap -- what smol-toml
      // accepts here, Codex's `toml` crate accepts (parseTomlConfig refuses
      // the one input 1.9.0 alone takes, a doubled BOM) -- so it is always
      // null.
      // An inline root container rides along the same way, so the one surface
      // that would send the user to install (doctor) can say the run is
      // refused; every other consumer reads a healthy file, which it is.
      // A legacy entry in a refused spelling rides along the same way.
      const unspliceableEntries = legacyUnspliceable(raw, addr.containerPath, read);
      return {
        kind: "ok",
        containerPresent: read.containerPresent,
        entries: entryViewsOf(read, transform),
        unloadable: null,
        ...(read.containerUnspliceable === null
          ? {}
          : {
              containerUnspliceable: { reason: read.containerUnspliceable.shape, fix: read.containerUnspliceable.fix },
            }),
        ...(unspliceableEntries.length === 0 ? {} : { unspliceableEntries }),
      };
    }
  }
}

function upsertToml(raw: string | null, addr: EntryAddress, key: string, entry: Record<string, unknown>): string {
  return upsertTomlEntry(raw, addr.containerPath, key, entry);
}

function removeToml(raw: string, addr: EntryAddress, key: string): string {
  // Returns `raw` ITSELF when the entry is absent -- the identity contract the
  // facade and try's cleanup both detect by reference.
  return removeTomlEntry(raw, addr.containerPath, key);
}

function repairTomlContainer(_raw: string, _addr: EntryAddress, blockedPath: readonly string[]): string {
  throw new Error(
    `"${blockedPath.join(".")}" is not a TOML table, and a TOML container cannot be repaired in place -- ` +
      `make it a table (or remove the key) by hand, then re-run`,
  );
}

/** What `--dry-run` prints: the entry's own table, exactly the bytes the write
 *  would splice in. `creating` is unused -- a TOML entry is a `[header]` block
 *  that reads the same whether or not the file exists, and the block is all
 *  this prints either way, never the merged file (which would put a sibling
 *  server's env into a transcript the user pastes into a bug report). */
function previewToml(addr: EntryAddress, key: string, entry: Record<string, unknown>, _creating: boolean): string {
  return renderTomlEntry(addr.containerPath, key, entry);
}

/** Where the counted entries live. Codex's container is a table header inside
 *  the file and there is no nesting above it, so the file alone says it. */
function describeTomlLocation(absolute: string, _addr: EntryAddress): string {
  return absolute;
}

function canonToml(
  raw: string,
  addr: EntryAddress,
  opts: { drop?: readonly string[]; dropContainer?: boolean; dropRoot?: readonly string[] } = {},
): string {
  // Dropping the CONTAINER is spelled as dropping every name in it:
  // `canonTomlConfig` deletes a container it has emptied, so the two are the
  // same document. Doing it this way keeps one canonicaliser rather than two.
  const drop =
    opts.dropContainer === true ? tomlEntryNames(readTomlConfig(raw, addr.containerPath)) : (opts.drop ?? []);
  return canonTomlConfig(raw, addr.containerPath, drop, opts.dropRoot ?? []);
}

/** A top-level key of config.toml, read off the parsed document. */
function readTomlRoot(raw: string, key: string): RootKeyRead {
  return readTomlRootKey(raw, key);
}

/** Add a top-level `key = value` line before the first table. Refuses a key
 *  already there (TomlSpliceRefusal), and verifies its own output. */
function insertTomlRoot(raw: string | null, key: string, value: RootDefaultValue): string {
  return insertTomlRootKey(raw, key, value);
}

/** Codex CLI's config.toml, spliced table by table.
 *
 *  Registered below at module scope: importing this row is what makes the
 *  format usable, which is the contract `registerConfigAdapter` documents. */
const TOML_ADAPTER: ConfigAdapter = {
  syntax: TOML_SYNTAX,
  classify: classifyToml,
  upsert: upsertToml,
  remove: removeToml,
  repairContainer: repairTomlContainer,
  renderPreview: previewToml,
  describeLocation: describeTomlLocation,
  canon: canonToml,
  // The two root-key methods: what lets a TOML row declare a top-level
  // default (`ConfigShape.rootDefaults`). The JSON family implements neither.
  readRootKey: readTomlRoot,
  insertRootKey: insertTomlRoot,
  // The renderer's own omissions (an empty `env: {}` writes no sub-table), so
  // the facade's read-back check compares against what this syntax writes.
  entryAsWritten,
};

registerConfigAdapter("toml", TOML_ADAPTER);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Codex's config.toml for one scope.
 *
 *  User scope follows `CODEX_HOME` when it is set, because that is the whole
 *  of Codex's own rule (S1): the variable relocates the directory holding
 *  config.toml, auth.json and the rest, and an empty value counts as unset --
 *  which `readClientEnv` has already applied, so a value that arrives here is
 *  non-empty. A RELATIVE value is resolved against this process's cwd, which
 *  is what Codex's own canonicalisation does from ITS cwd: the two agree when
 *  both are run from the same directory, and a relative CODEX_HOME has no
 *  other defensible reading from here.
 *
 *  `CODEX_HOME` does NOT move the project file: Codex discovers that by
 *  walking up from the working directory, independently of where its home is.
 *
 *  The display path is the absolute one in the CODEX_HOME case -- the same
 *  choice the `claudeConfigDir` branch makes, and for the same reason: a `~`
 *  spelling would name a file the run is not writing.
 *
 *  On Windows `home` is Node's `os.homedir()` (USERPROFILE) while Codex asks
 *  the OS for FOLDERID_Profile. They agree on an ordinary box and can differ
 *  when USERPROFILE is overridden -- a hermetic-test concern, and the reason
 *  every test here passes `home` and `codexHome` explicitly rather than
 *  relying on the ambient environment. */
function resolveCodexPath(base: PathBase): ResolvedPath {
  const containerPath = [CONTAINER_KEY];
  if (base.scope === "project") {
    return {
      absolute: join(base.projectDir, ".codex", "config.toml"),
      display: displayJoin(base.os, ["<project folder>", ".codex", "config.toml"]),
      containerPath,
    };
  }
  // Trimmed, and a whitespace-only value counts as unset (`envPathOverride`):
  // a directory made of spaces is not one the user can have meant, and
  // `resolve(" ")` would quietly put config.toml under a space-named directory
  // in the process cwd.
  const codexHome = envPathOverride(base.env.codexHome);
  if (codexHome !== undefined) {
    const absolute = join(codexHome, "config.toml");
    return { absolute, display: absolute, containerPath };
  }
  return {
    absolute: join(base.home, ".codex", "config.toml"),
    display: displayJoin(base.os, ["~", ".codex", "config.toml"]),
    containerPath,
  };
}

// ---------------------------------------------------------------------------
// The entry: what Codex owns on it, and how it reads back
// ---------------------------------------------------------------------------

/** True for one `env_vars` item Codex accepts: a bare variable NAME, or a
 *  table with a string `name` and an optional `source` of "local" or "remote"
 *  (S5, D1). Anything else makes Codex refuse to load the whole file, so
 *  carrying it forward would write back a config the user cannot start. */
function isEnvVarItem(item: unknown): boolean {
  if (typeof item === "string") return true;
  if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  if (typeof record.name !== "string") return false;
  const source = record.source;
  const sourceOk = source === undefined || source === "local" || source === "remote";
  return sourceOk && Object.keys(record).every((key) => key === "name" || key === "source");
}

/** Codex's own per-server fields, carried from a stored entry.
 *
 *  `env_vars` because this row's notes tell the user to put yaw-mcp's settings
 *  there (Codex forwards an allowlist and nothing else, S4), so dropping it on
 *  a re-run would delete what our own advice made them add. `enabled` because
 *  a user who switched the server off means it: without the carry, `--repair`
 *  would switch it back on and every re-run would report drift.
 *
 *  Each is TYPE-CHECKED, for the reason the Zed row checks its own: carrying
 *  an ill-typed value forward writes back something the client rejects, and a
 *  wrong type here is not a value Codex tolerates -- it refuses to load the
 *  file. `env` is deliberately absent: the core carries that one, with its own
 *  string-only filter and its own --force drop line.
 *
 *  An EMPTY `env_vars = []` is carried too, the way the Cline row carries an
 *  empty `autoApprove: []`. It is a line the user wrote and Codex loads; drop
 *  it and the re-rendered entry lacks it, so every re-run reports drift and
 *  prompts until --repair rewrites the file without the line the user had. */
function carryCodexFields(stored: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(stored.env_vars) && stored.env_vars.every(isEnvVarItem)) {
    out.env_vars = [...stored.env_vars];
  }
  if (typeof stored.enabled === "boolean") out.enabled = stored.enabled;
  return out;
}

/** The stored entry as every consumer should see it.
 *
 *  ONE rule, and it is Codex's own (S5): a `startup_timeout_ms` with no
 *  `startup_timeout_sec` beside it IS the startup timeout, in milliseconds, so
 *  an entry spelling our 60 seconds as `startup_timeout_ms = 60000` means what
 *  we would write and must not read as drift. When both are present Codex uses
 *  the seconds one and ignores the other -- so the other is left in place here,
 *  where it shows up in the drift diff as the stale key it is.
 *
 *  What this hook does NOT have to do, because the reader already does it:
 *  make `60` and `60.0` compare equal. Measured on smol-toml 1.8.0, and again
 *  on the pinned 1.9.0, with the adapter's own parse options -- `60`, `60.0`
 *  and `6e1` all come back as the JS number 60 -- so a Codex round-trip of our
 *  block (it re-serialises every entry, and writes an integral f64 as `60.0`)
 *  is not drift. A parser bump that broke this would fail "reads a
 *  Codex-re-serialised timeout as identical, not as drift" in
 *  target-codex-cli.test.ts, which installs over all three spellings. */
function normalizeCodexEntry(stored: unknown): unknown {
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return stored;
  const record = stored as Record<string, unknown>;
  const ms = record.startup_timeout_ms;
  if (record.startup_timeout_sec !== undefined || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    return stored;
  }
  const { startup_timeout_ms: _dropped, ...rest } = record;
  return { ...rest, startup_timeout_sec: ms / 1000 };
}

/** The fields `ImportView.entry` holds (see its doc in client-config.ts): the
 *  only keys of a stored Codex entry that are copied across as they are.
 *
 *  An ALLOW list on purpose. It used to be a list of Codex keys to leave out,
 *  and every key that list did not know -- `scopes`, `oauth_resource`,
 *  `omit_tools_from`, anything a later Codex adds -- went into `entry`
 *  unnamed. */
const IMPORT_FIELDS = ["command", "args", "env", "url", "headers", "type", "description"];

/** Codex's two own spellings that are MAPPED rather than dropped: neither is
 *  copied into `entry` under its own name, and neither is ever named in
 *  `discardedKeys` -- not even when its value has the wrong type and so maps
 *  to nothing (an `http_headers` that is not a table, an `enabled` that is
 *  not `false`). */
const IMPORT_MAPPED = ["enabled", "http_headers"];

/** One stored Codex entry as `import` reads it.
 *
 *  Two spellings are Codex's own and are mapped here rather than in the
 *  importer: HTTP headers are `http_headers` (D1), and a server switched off
 *  is `enabled = false` (D1) rather than the `disabled: true` other clients
 *  use. Every other key that is not one of IMPORT_FIELDS is NAMED in
 *  `discardedKeys`, in the order the entry holds them, and `import` prints a
 *  warning for each. The two mapped keys are the exception (see
 *  IMPORT_MAPPED): a non-table `http_headers` is dropped unnamed, and a table
 *  one replaces a stored `headers` key without naming it.
 *
 *  All three take effect: the headers land in the entry, an `enabled = false`
 *  server is imported `"isActive": false`, and the discarded keys are
 *  printed. This view never sets `skipReason`. */
function codexImportView(stored: Record<string, unknown>): ImportView {
  const entry: Record<string, unknown> = {};
  const discarded: string[] = [];
  for (const [key, value] of Object.entries(stored)) {
    if (IMPORT_MAPPED.includes(key) || value === undefined) continue;
    if (IMPORT_FIELDS.includes(key)) entry[key] = value;
    else discarded.push(key);
  }
  if (typeof stored.http_headers === "object" && stored.http_headers !== null && !Array.isArray(stored.http_headers)) {
    entry.headers = stored.http_headers;
  }
  const view: ImportView = { entry };
  if (stored.enabled === false) view.disabled = true;
  if (discarded.length > 0) view.discardedKeys = discarded;
  return view;
}

/** The top-level Codex setting install adds (S6), as data. `why` is printed
 *  after `Added mcp_optional_startup_grace_ms = 0 to <file>: `, and after "0
 *  is recommended: " when the file already sets another value Codex takes --
 *  so it is true whatever that value is, and it is ASCII (it prints to a
 *  Windows console).
 *
 *  `accepts` is the type Codex reads the key as (S7): a value in the file
 *  outside it -- a float, a negative, a string, a boolean, a date, an array,
 *  a table -- is one a Codex release that reads the key will not load the
 *  file with (measured on 0.156.1; the source types the key as a u64 from
 *  0.151.0 on, and an older Codex does not read it), and install's warning
 *  says so in place of `why`. An integer past 2^63 - 1, or below -2^63, is
 *  outside it too, and is one NO Codex release loads the file with -- no
 *  TOML integer holds it, and 0.144.0 refuses 2^63 at parse as well -- so
 *  install refuses to write into that file instead of warning. */
const STARTUP_GRACE_DEFAULT = {
  key: "mcp_optional_startup_grace_ms",
  value: 0,
  why:
    "Codex 0.151 and later otherwise give optional MCP servers one shared grace (1000 ms unless set) to start " +
    "and leave a slower yaw-mcp out of the whole session; at 0 each server gets its own startup_timeout_sec " +
    "(60 s on the entry install writes)",
  accepts: "unsigned-integer",
} as const;

export const CODEX_CLI_TARGET = defineTarget({
  clientId: "codex-cli",
  label: "Codex CLI",
  config: { format: "toml", root: CONTAINER_KEY, rootDefaults: [STARTUP_GRACE_DEFAULT] },
  availableOn: ["macos", "linux", "windows"],
  entry: {
    normalize: normalizeCodexEntry,
    carry: carryCodexFields,
    // Written on OUR entry and on a `try` trial alike, and compared like
    // command and args -- a user who changes it sees it in the drift diff.
    //
    // 60, against Codex's documented default of 10 (D1). The install command
    // in the README is itself `npx -y @yawlabs/mcp@latest`, so Codex's first
    // launch finds a warm npm cache; 10 seconds is the wrong order of
    // magnitude for that launch and 60 is not. A genuinely COLD fetch (a fresh
    // machine, or the first spawn after a new release) can still exceed it --
    // the remedy there is to re-run the spawn, not a timeout we could pick.
    //
    // On Codex 0.151 and later this timeout is only half of it: the shared
    // `mcp_optional_startup_grace_ms` (1000 ms by default) decides whether a
    // server's tools make the session at all, and it is the root key in
    // `config.rootDefaults` above, set to 0, that makes Codex wait these 60
    // seconds instead (S6). Codex 0.147 to 0.150 already wait a fixed 1 s
    // that the key cannot change.
    extraFields: () => ({ startup_timeout_sec: 60 }),
    // Bare `npx` on Windows: Codex resolves the `.cmd` shim itself (S2), which
    // is also what `codex mcp add` writes, so a `cmd /c` entry of ours would
    // read as drift the moment the user ran that command. It needs Codex
    // 0.59.0 or newer (S3), which the notes state. A `try` upstream still
    // takes the shared wrap: that entry names a THIRD-PARTY launcher whose
    // args have to survive cmd's parse, which is what escapeCmdArg's caret
    // depths are for, and `buildLaunchEntry`'s upstream branch wraps on
    // Windows regardless of this field.
    windowsLaunch: { broker: "bare", upstream: "cmd-wrap" },
    forImport: codexImportView,
  },
  notes:
    "Codex CLI reads MCP servers from config.toml ([mcp_servers.<name>] tables) under CODEX_HOME, which defaults to ~/.codex. A project's .codex/config.toml is read only once Codex trusts the project. Codex starts a server with a cleared environment and forwards an allowlist, so put yaw-mcp settings in the entry's [mcp_servers.mcp.env] table or name them in env_vars. On Windows the entry is bare npx, not cmd /c npx, and needs Codex 0.59.0 or newer, which resolves npx's .cmd shim itself. " +
    "Install also sets mcp_optional_startup_grace_ms = 0 at the top of config.toml: Codex 0.151 and later otherwise give MCP servers a shared 1 s grace to start and leave a slower yaw-mcp out of the whole session. With 0, Codex waits up to each server's startup_timeout_sec, which the entry sets to 60. Codex 0.147 to 0.150 already wait a fixed 1 s that this key cannot change, so the fix needs Codex 0.151 or newer. A value already in the file is left alone, and uninstall leaves the key in place (it only changes how long Codex waits for servers to start). " +
    "Restart Codex after editing; `codex mcp list` shows the entry.",
  resolvePath: resolveCodexPath,
  scopes: [
    // User FIRST, like every other multi-scope row: the probe walks this array
    // in order and it decides `--list` and doctor row order.
    {
      scope: "user",
      label: "User (global)",
      description: "Private to this machine; applies to every project.",
      requiresProjectDir: false,
    },
    {
      scope: "project",
      label: "Project",
      description: "Commit to share with your team; Codex reads it once the project is trusted.",
      requiresProjectDir: true,
    },
  ],
});
