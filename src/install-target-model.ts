// The TYPES a client-install target is made of, plus the constants and the
// small resolvers that every target row and every consumer needs.
//
// A LEAF on purpose. Its only runtime imports are `node:os` and `node:path`;
// everything it borrows from client-config.ts is `import type`, which
// `isolatedModules` requires be spelled that way and which both tsc and the
// bundler erase. So client-config.ts can import ENTRY_NAME and friends from
// HERE without a runtime cycle, and a `target-*.ts` row module can import the
// model without pulling in install-targets.ts (whose own evaluation builds the
// row array out of those modules -- the import that WOULD be a cycle, and the
// TDZ hazard the boundary test pins).
//
// `install-targets.ts` re-exports this file wholesale (`export * from
// "./install-target-model.js"`), so every pre-existing
// `from "./install-targets.js"` import path keeps resolving to the same names.
// Nothing here reads the environment or the filesystem except
// `resolveAppDataDir`, which exists to be the ONE place that CHOOSES the
// %APPDATA% directory a run resolves against. It is not the only code that
// sees the variable: `readClientEnv` (client-config.ts) also reports it raw as
// `ClientEnvValues.appData`, which locationEnvHint reads only to NAME
// %APPDATA% when it is what put a file where a write failed -- never to pick
// a path.
// (`envPathOverride` consults the process cwd for a relative value, as
// `path.resolve` does; the value itself is always handed in.)

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { ConfigShape, EntryTransform, ImportView, ReloadKind } from "./client-config.js";

// Re-exported so a target row module has ONE import specifier to reach for.
// Types only, so this adds no runtime edge back to client-config.ts.
export type { ConfigShape, EntryTransform, ImportView, ReloadKind };

export type InstallOS = "macos" | "linux" | "windows";
export type InstallScope = "user" | "project" | "local";

export const CURRENT_OS: InstallOS =
  process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

export interface ResolvedPath {
  /** Absolute path to the config file (with ~ / env vars expanded). */
  absolute: string;
  /** Human-friendly display path with ~ / env-var form preserved.
   *  Two runtime readers, both in uninstall: the Done line, and only for a row
   *  that declares `uninstallNote` (typed), and the `--os <another OS>
   *  --dry-run` preview, which names the file by it; `--list` re-derives a display from
   *  `absolute` (tildePath); doctor prints `absolute` itself. Every other per-row spelling is pinned by
   *  tests only -- keep them honest, but do not assume a surface prints them. */
  display: string;
  /** JSON key path to the mcpServers/servers container that holds the
   *  ENTRY_NAME entry. Almost always `[config.root]`, but Claude Code's
   *  local scope nests under `["projects", <absProjectDir>, "mcpServers"]`
   *  inside `~/.claude.json`. The client-config adapters walk this array to
   *  read/merge the entry while preserving every sibling at every level; no
   *  consumer walks it itself (the boundary test's R4 pins that). */
  containerPath: string[];
}

export interface InstallScopeSpec {
  scope: InstallScope;
  /** Short label for help output. */
  label: string;
  /** Why you'd choose this scope. */
  description: string;
  /** Whether project folder is needed to resolve the path. */
  requiresProjectDir: boolean;
  /** This scope's file is read by the client as STRICT JSON, narrowing the
   *  target's `config.format` from "jsonc" to "json" for this scope alone
   *  (Claude Code's project scope: it parses `.mcp.json` with JSON.parse, so
   *  a comment in it means no server in that file loads). `effectiveConfigFormat`
   *  in client-config.ts is what applies it. */
  strictJson?: boolean;
}

/** The MCP client `mcpServers["mcp"]` entry — what `install` writes. The key
 *  is ENTRY_NAME (`mcp`); `yaw-mcp` is a LEGACY_ENTRY_NAME nothing writes any
 *  more, so naming it here sent readers looking for the wrong key. */
export interface LaunchEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** The entry key we write into `mcpServers` (Claude Code / Desktop / Cursor),
 *  `servers` (VS Code) or `context_servers` (Zed). Stable across clients so
 *  doctor can detect collisions deterministically. */
export const ENTRY_NAME = "mcp";

/** Entry keys earlier installers wrote under: the dead `mcp.hosting` / `mcph`
 *  brand and the interim `yaw-mcp` key, so a client does not silently run two
 *  parallel servers from one config. `install` removes one in the same write
 *  as the new entry (`--keep-legacy` opts out); doctor and `install --list`
 *  report one that remains. Nothing writes these keys anymore. */
export const LEGACY_ENTRY_NAMES = ["mcp.hosting", "mcph", "yaw-mcp"] as const;

/** What a target's own `resolvePath` / `sites` hooks are handed: the resolved
 *  directories, already defaulted, plus the client env-var values read through
 *  `readClientEnv`. A row NEVER reads `process.env` itself -- the boundary
 *  test's R7 flags a read of any name in CLIENT_ENV_VARS outside its short
 *  allowlist. */
export interface PathBase {
  home: string;
  /** Windows `%APPDATA%`, chosen by the caller via `resolveAppDataDir`. */
  appData: string;
  /** Absolute project dir, or "" for a user-scope resolve. */
  projectDir: string;
  os: InstallOS;
  scope: InstallScope;
  /** Every client env var, as `readClientEnv` reported it -- verbatim, so each
   *  row applies its own resolution policy (they differ per client) -- with
   *  two exceptions the resolver reconciles before a row sees them:
   *  `claudeConfigDir` is the one install was told to use (the named option
   *  wins), already through `envPathOverride`; and `appData` is `appData`
   *  above, never the ambient %APPDATA%, so a row that reaches for either
   *  spelling gets the same directory. */
  env: ClientEnvValues;
}

/** The env values a row may consult, named rather than typed as the whole
 *  `ClientEnv` so this module stays a leaf. Field names mirror `ClientEnv` in
 *  client-config.ts exactly; a test pins that the two agree. */
export interface ClientEnvValues {
  /** Inside a `PathBase`, always the resolved `PathBase.appData`. */
  appData?: string;
  claudeConfigDir?: string;
  clineDataDir?: string;
  clineDir?: string;
  clineMcpSettingsPath?: string;
  codexHome?: string;
  continueGlobalDir?: string;
  typedCliBundle?: string;
  xdgConfigHome?: string;
  yawMode?: string;
}

/** How install tells that the client's own INSTALLED PROGRAM is too old to read
 *  the entry install writes: by probing that program's bytes for a literal the
 *  capability brings with it, never by comparing a version string -- a build
 *  can carry a version number without the feature, and the other way round.
 *
 *  A function-valued field like `resolvePath`, handed the same PathBase, so the
 *  program's location comes from the env values `readClientEnv` reported and
 *  never from a read of `process.env` in the row. */
export interface ProgramCapabilityProbe {
  /** The program file to probe. */
  programFile: (base: PathBase) => string;
  /** Literal strings; the program HAS the capability when any one of them
   *  occurs in its bytes. */
  markers: readonly string[];
  /** The one warning install prints when the file exists and carries none of
   *  the markers. Nothing is printed when the file is absent or unreadable --
   *  there is no program there to judge. */
  warning: (programFile: string, base: PathBase) => string;
}

/** One copy of a target's config file. A target with no `sites` hook has
 *  exactly one, `detectDir: null`, at its `resolvePath` result. */
export interface SiteSpec {
  /** Stable per-target id. Read by TESTS only: no command prints it -- a run,
   *  a `--list` row and a doctor line each name a copy by `label`. */
  id: string;
  /** What the run prints for this copy ("shared settings", "VS Code"). */
  label: string;
  resolved: ResolvedPath;
  /** A directory whose existence decides whether this copy is real. null keeps
   *  the site unconditionally. `selectSites` in client-config.ts applies it. */
  detectDir: string | null;
}

/** Behaviour a row opts into by NAME rather than by the consumer testing its
 *  `clientId`. The "a client-id branch or an unchecked cast to a client id"
 *  rule in client-config-boundary.test.ts forbids new clientId branches; one
 *  older one remains allow-listed by name until it becomes row data --
 *  install's project-scope approval clause in the Done line
 *  (`clientId === "claude-code" && scope === "project"`). */
export interface TargetHooks {
  /** Patch the permission file this client reads alongside the launch entry.
   *  "claude-code" is the only scheme there is -- `permissions.allow` in
   *  Claude Code's settings.json, which typed reads as well -- and the value
   *  names it rather than carrying a function so the row stays data. Install
   *  and uninstall both read it; two rows whose scheme resolves to the same
   *  file share one grant, and uninstall keeps it while the other still has
   *  its entry. */
  permissionsPatch?: "claude-code";
  /** The OTHER files this client loads a server entry from, each ranked BELOW
   *  the row's own file: an entry the row writes shadows one there for this
   *  client, and one there still launches yaw-mcp after the row's own entry is
   *  gone. READ-ONLY -- no verb writes, lists or probes them. Two readers:
   *  uninstall's shared-grant check counts an "mcp" entry in one as a client
   *  still using the grant (on this row's own uninstall as well as a peer's),
   *  and install says so when the npx entry it writes replaces a launch one of
   *  them already carries. A function, unlike the named schemes beside it,
   *  because the files are the client's and move with the `PathBase` (home,
   *  CLAUDE_CONFIG_DIR); it answers paths only, and the core reads each in the
   *  row's own format -- the one the client parses them with. */
  alsoReads?: (base: PathBase) => ResolvedPath[];
  /** Which `${...}` expansion rules `import` should apply to this client's
   *  entries (import-cmd.ts clientVarsFor reads it). In every scheme a span
   *  the client would expand itself, and whose value is not knowable at
   *  import time, makes the server unresolved: it is skipped by name rather
   *  than imported with the literal text.
   *    "vscode-inputs"  every span is a VS Code variable; the file's own
   *                     `inputs` block names the `${input:id}` ones, and
   *                     `${workspaceFolder}` expands at a workspace scope.
   *    "cline-env"      `${env:NAME}` only; other spans are carried verbatim.
   *    "posix-env"      `${VAR}` and `${VAR:-default}` (Claude Code).
   *    "cursor-env"     `${env:NAME}` plus Cursor's fixed interpolation names
   *                     (`${userHome}`, `${workspaceFolder}`, ...);
   *                     `${workspaceFolder}` expands at project scope. */
  importVariables?: "vscode-inputs" | "cline-env" | "posix-env" | "cursor-env";
}

/** Every field of a row, with `clientId: string` so the literal ids can be
 *  DERIVED from the array below without circularity: a row typed with an id
 *  union that is itself derived from the rows widens to `string`, and the
 *  union collapses. `defineTarget`'s `const` type parameter is what keeps each
 *  row's own literal. */
export interface InstallTargetBase {
  clientId: string;
  label: string;
  /** Where and in what syntax this client keeps its server list. Replaces the
   *  old `jsonShape`, which was documentation only (nothing in src/ read it,
   *  so it could disagree with `containerPath` silently). */
  config: ConfigShape;
  /** How this client's stored entry differs from the canonical one: fields to
   *  carry, a normalisation, extra fields to write, the import spelling. */
  entry?: EntryTransform;
  /** READONLY arrays on purpose: a `const` type parameter infers a row's
   *  arrays as readonly tuples, and a mutable-array constraint would make TS
   *  widen them (and the row) back. Every consumer only reads. */
  scopes: readonly InstallScopeSpec[];
  /** OSes yaw-mcp can configure this client on -- the ones where it knows the
   *  config file path. Every verb refuses on any other OS. Normally that is
   *  every OS the client ships on; `notConfigurableOn` records the exception. */
  availableOn: readonly InstallOS[];
  /** An OS the client DOES ship on but that is still left out of
   *  `availableOn`, mapped to the reason, worded as one clause. The refusal
   *  (install, uninstall, import, try), the resolver's throw, doctor and the
   *  `--all` skip line print it; `install --list` only keys its "not
   *  supported yet" label off its presence. Either way the claim about a
   *  third party lives in one place. An OS missing from `availableOn` with no
   *  entry here is reported as one the client is not available on. */
  notConfigurableOn?: Partial<Record<InstallOS, string>>;
  /** Extra user-facing caveats (e.g., "restart the app after editing"). */
  notes?: string;
  /** How the client picks up a config change. Default "restart", which is the
   *  Done line every existing row prints. */
  reload?: ReloadKind;
  /** For a client that can go on starting yaw-mcp WITHOUT the entry uninstall
   *  removes: the sentence uninstall's Done line adds to say so and how to stop
   *  it. Its presence also scopes that line's "no longer launches yaw-mcp" to
   *  the file the entry left, since the unscoped claim would be false. Absent
   *  on every row whose client only ever launches what its config names. */
  uninstallNote?: string;
  /** For a client whose installed program may predate the file this row
   *  writes: how install probes for that, and what it warns. See
   *  ProgramCapabilityProbe. Absent on every row whose client has read its
   *  file for as long as yaw-mcp has written it. */
  programProbe?: ProgramCapabilityProbe;
  /** Every copy of the file for one (client, scope) -- a fan-out only Cline
   *  needs. Absent means one site at `resolvePath`/`pathFor`, `detectDir: null`. */
  sites?: (base: PathBase) => SiteSpec[];
  hooks?: TargetHooks;
}

/** The six rows that keep their inline `pathFor` branches. `resolvePath` is
 *  ABSENT here, which is what lets `pathFor` narrow: `if (t.resolvePath) return
 *  t.resolvePath(base)` leaves an InlineTarget, `pathFor` takes this id union
 *  and nothing wider, and its chain of `if (client === ...)` branches ends in
 *  a `const unhandled: never = client` check (install-targets.ts), so a new
 *  inline id fails to compile until it has a branch. */
export type InlineClientId = "claude-code" | "claude-desktop" | "cursor" | "vscode" | "windsurf" | "gemini-cli";

export interface InlineTarget extends InstallTargetBase {
  clientId: InlineClientId;
  resolvePath?: undefined;
}

/** New targets resolve their own paths; the six existing ids keep the inline
 *  `pathFor` branches so their bytes cannot move. */
export interface ModularTarget extends InstallTargetBase {
  resolvePath: (base: PathBase) => ResolvedPath;
}

/** Identity with a `const` type parameter: the row's `clientId` literal
 *  survives inference, which is what lets `InstallClientId` be derived from
 *  the row array instead of hand-kept beside it. Every `target-*.ts` row is
 *  `export const ZED_TARGET = defineTarget({ clientId: "zed", ... })`. */
export function defineTarget<const T extends InlineTarget | ModularTarget>(t: T): T {
  return t;
}

/** The one place that decides where %APPDATA% lives for a caller.
 *
 *  `resolveInstallPath` is deliberately pure, which makes picking this the
 *  CALLER's job -- and every caller has to pick it the SAME way or read and
 *  write disagree. They did: `doctor` and `try` each derived it from `home`
 *  alone, so on a box with %APPDATA% redirected away from
 *  `<home>\AppData\Roaming` they reported the home-derived path while install
 *  wrote the real one. An explicit `appData` wins; an overridden `home` keeps a
 *  hermetic run inside that home; otherwise the ambient %APPDATA% is
 *  authoritative, because that is the directory Claude Desktop itself reads.
 *
 *  EMPTY counts as UNSET at both env-shaped steps -- matching `cacheDir()` in
 *  paths.ts and the `claudeConfigDir` guards in install-targets.ts. A
 *  nullish-only check let an empty-but-set %APPDATA% (ordinary on Windows and
 *  in CI) return "", which `resolveInstallPath` passed straight through,
 *  resolving claude-desktop to the RELATIVE
 *  `Claude\claude_desktop_config.json` -- a file doctor stat-ed and printed
 *  against the process cwd. `home` is deliberately NOT guarded that way:
 *  falling an empty `home` through to the ambient %APPDATA% would point a run
 *  that asked for a synthetic home at the developer's REAL config file. */
export function resolveAppDataDir(opts: { appData?: string; home?: string; env?: NodeJS.ProcessEnv }): string {
  if (opts.appData !== undefined && opts.appData.length > 0) return opts.appData;
  if (opts.home !== undefined) return join(opts.home, "AppData", "Roaming");
  const env = opts.env ?? process.env;
  const fromEnv = env.APPDATA;
  return fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), "AppData", "Roaming");
}

/** An env variable that RELOCATES a client file or directory, as the absolute
 *  path it names -- or undefined when it names none.
 *
 *  ONE rule for every such variable that is resolved rather than ignored when
 *  relative (CLAUDE_CONFIG_DIR, CLINE_MCP_SETTINGS_PATH, CLINE_DATA_DIR,
 *  CLINE_DIR, CODEX_HOME, CONTINUE_GLOBAL_DIR, TYPED_CLI_BUNDLE):
 *    * Surrounding whitespace is stripped, and a value that is ALL whitespace
 *      counts as unset: a path made of spaces is not one the user can have
 *      meant, and `resolve(" ")` would quietly name a space-named entry in the
 *      process cwd. Empty already counts as unset in `readClientEnv`.
 *    * A RELATIVE value is resolved against the process cwd -- what each of
 *      those clients does from its own cwd. Used verbatim, a relative value
 *      made every consumer's `absolute` relative too, so install, doctor and
 *      heal each stat-ed it against their OWN cwd and could name three files.
 *  XDG_CONFIG_HOME is deliberately NOT read through this: its rows honour it
 *  only when absolute (see the Zed row), the dirs-rs and VS Code rule.
 *
 *  Idempotent, so a value that already went through it can go through again. */
export function envPathOverride(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  return isAbsolute(trimmed) ? trimmed : resolve(trimmed);
}

/** A single backslash, from its code point -- the separator a Windows display
 *  path is spelled with. An escape typed into a source file is one shell layer
 *  away from collapsing into something else, so every row spells its Windows
 *  display strings through `displayJoin` rather than with a `\\` literal. */
export const WINDOWS_SEP = String.fromCharCode(92);

/** Join display SEGMENTS with the target OS's separator, spelling a leading
 *  `~` as `%USERPROFILE%` on Windows -- the form every row's display strings
 *  take.
 *
 *  Display is BUILT from the same segments the absolute path is built from,
 *  never derived by comparing the absolute path against the home prefix: that
 *  comparison is defeated by a forward-slash USERPROFILE, by a case-variant
 *  home, and by a sibling directory sharing the prefix -- which is why
 *  paths.ts owns the one helper that does it and no row re-rolls it. */
export function displayJoin(os: InstallOS, segments: readonly string[]): string {
  if (os !== "windows") return segments.join("/");
  const head = segments[0] === "~" ? "%USERPROFILE%" : segments[0];
  return [head, ...segments.slice(1)].join(WINDOWS_SEP);
}
