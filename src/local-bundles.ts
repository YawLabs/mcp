// Local server-definitions file -- the source of truth for the local server
// set: which MCP servers yaw-mcp loads.
//
// File path: ~/.yaw-mcp/bundles.json (user-global) or
//            <project>/.yaw-mcp/bundles.json (project-local override).
//
// By DEFAULT project-local FULLY overrides user-global -- no merge. That
// keeps the mental model simple: if you've committed a .yaw-mcp/bundles.json
// with your repo, the team gets exactly that set, no surprises from a
// teammate's user-global file leaking in.
//
// OPT-IN LAYERING: a project file whose top level says `"extends": "user"`
// is merged ON TOP of the user-global file instead (mergeEffectiveServers):
// the user's servers load, a project entry replaces the user entry of the
// same namespace WHOLE (never field by field -- a project command must not
// inherit the user entry's env), and a project entry `{"namespace": "x",
// "disabled": true}` is a tombstone that drops the user's "x". The flag and
// every tombstone are bytes of the project file, so the trust pin below covers
// them: flipping `extends` is a "changed" file like any other edit.
//
// SECURITY: that override only applies to a project file the user has
// EXPLICITLY approved via `yaw-mcp trust` (see trust.ts). A project
// bundles.json is usually committed to a repo, so without a consent gate
// cloning a hostile repo and starting an MCP client inside it was enough to
// spawn its argv as you -- entries default to isActive:true and the server
// prewarms active servers at startup. An UNTRUSTED project file is ignored
// completely: none of its servers load, AND it does not suppress the
// user-global file (suppressing it would be a denial-of-service variant of
// the same bug -- a hostile repo blanking out your real servers). That
// covers a project file yaw-mcp cannot READ, too: unreadability is
// attacker-controlled from inside a repo (commit `bundles.json` as a symlink
// loop -> ELOOP, as a directory -> EISDIR, or as a symlink whose target has a
// file where a directory should be -> ENOTDIR), so an unreadable file counts
// as authoritative only when its path was approved
// before -- see projectFileIsHonoured. The user-global
// ~/.yaw-mcp/bundles.json is the user's own file and is NEVER gated.
// YAW_MCP_TRUST_PROJECT=1 opts out of the check for CI/automation.
// An untrusted project file is dropped before it is PARSED, so its `extends`
// and its tombstones are never read: it cannot remove, replace or add to the
// user-global set.
//
// If neither file exists, yaw-mcp starts with an empty server list and
// surfaces the "no servers configured" hint pointing at `yaw-mcp add <slug>`
// (NOT `install`, which connects a CLIENT to yaw-mcp).
//
// Exception to winner-takes-all: the top-level `defaultRuntime` knob
// ("oam" | "node") is a MACHINE-level preference, not a server definition --
// a shared bundles.json committed to a repo has no per-machine concept of
// "oam is installed here", so a project file that does not set it falls back
// to the user-global value instead of silently turning it off. See
// default-runtime.ts for the resolution order
// (YAW_MCP_DEFAULT_RUNTIME env > this file's defaultRuntime > unset).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type ParseError, parse as parseJsoncTolerant } from "jsonc-parser";
import { atomicWriteFile } from "./atomic-write.js";
// The cross-process write lock reuses the auto-upgrade lock primitive (O_EXCL
// sidecar, ownership-checked release, stale steal by rename) instead of
// growing a second copy here. See the write-path header for what it buys.
import { acquireUpgradeLock } from "./auto-upgrade.js";
import { editJsoncPath, parseJsonc, stripJsoncComments, stripTrailingCommas } from "./jsonc.js";
import { log } from "./logger.js";
import { managedNodeBin } from "./oam-spawn.js";
import { CONFIG_DIRNAME, findProjectConfigDir, gitBuildDir, normalizeForCompare, userConfigDir } from "./paths.js";
import { SECRET_NAME_RE } from "./secrets-vault.js";
import {
  grantTrust,
  hashTrustContent,
  isTrustBypassEnabled,
  normalizeTrustKey,
  readTrustStore,
  TRUST_BYPASS_ENV,
  type TrustStatus,
  trustStatusFor,
  trustStorePath,
} from "./trust.js";
import type { ConnectConfig, GitSource, UpstreamServerConfig } from "./types.js";

/** Canonical filename for the local bundles file. */
export const BUNDLES_FILENAME = "bundles.json";

/** Schema version emitted by current yaw-mcp. Older files load fine
 *  (back-compat is permissive); newer files trigger a warning. */
export const CURRENT_BUNDLES_SCHEMA_VERSION = 1;

/** The on-disk shape. Mirrors ConnectConfig but with `version` (a schema
 *  version the file may carry) instead of `configVersion`, which is never
 *  stored: the loader derives it from a content hash (see hashContent). */
export interface LocalBundlesFile {
  version?: number;
  /** `"extends": "user"` in a PROJECT file: load the user-global servers too,
   *  with this file's entries layered on top (see mergeEffectiveServers).
   *  Absent, the project file fully replaces the user-global one. Has no
   *  effect in the user-global file itself. */
  extends?: "user";
  servers: Array<Partial<UpstreamServerConfig>>;
  /** Config-level default runtime for servers that don't set a per-server
   *  `runtime`. Per-server `"node"` stays an escape hatch under a default of
   *  `"oam"`. Applied in connectToUpstream (via default-runtime.ts) rather than
   *  at load time because the effective default is a MACHINE fact -- whether
   *  oam is installed on the box that spawns the sidecar -- not a property of
   *  the file. */
  defaultRuntime?: "oam" | "node";
}

/** Build the absolute path to bundles.json inside a given config dir. */
export function localBundlesPath(configDir: string): string {
  return join(configDir, BUNDLES_FILENAME);
}

/** Is `path` the user-global `~/.yaw-mcp/bundles.json` -- the file
 *  `yaw-mcp set` edits -- rather than a project file? The ONE answer to that
 *  question: `status`'s config scope and doctor's vault and git-source
 *  sections all ask it, and three spellings of it could flip one surface to
 *  "project" while another still said user-global. Resolved and compared the
 *  way paths.ts folds case on case-insensitive filesystems, so it does not
 *  rest on loadLocalBundles returning the path verbatim. */
export function isUserGlobalBundlesPath(path: string, home: string): boolean {
  return normalizeForCompare(resolve(path)) === normalizeForCompare(resolve(localBundlesPath(userConfigDir(home))));
}

/** Canonical regex for valid MCP server namespaces: the single definition.
 *  validateEntry below applies it on load, and every other namespace check
 *  imports it -- config-loader.ts's allow/deny-list validation (every profile
 *  entry must be a namespace this loader could have produced) and the git
 *  build directories among them. Exported so they -- and the test suite --
 *  pin the SAME definition instead of maintaining an independent copy that
 *  drifts from the loader's. */
export const NAMESPACE_RE = /^[a-z][a-z0-9_]{0,29}$/;

/** The target shape `remove` and `set` accept when no stored entry answers to
 *  the literal text: a catalog slug (dashes) or a namespace (underscores).
 *
 *  Deliberately NOT case-insensitive. Every lookup downstream is exact and
 *  case-sensitive (namespacesForStoredIdentity compares `slug === target`,
 *  removeUserBundle filters on the exact namespace) and both stored forms are
 *  lowercase by construction (CATALOG_SLUG_RE is lowercase-only; deriveNamespace
 *  lowercases). An /i here accepted `remove GA`, matched nothing, and exited 0
 *  with "nothing to do" -- while `add GA` is rejected at the gate. ONE
 *  definition, shared by both verbs, because they document themselves as taking
 *  the same target and two byte-identical private copies only agreed by
 *  accident. */
export const STORED_TARGET_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** RFC 7230 header-name token charset. Validated at LOAD rather than left to
 *  the transport, because a bad name reaching `new Headers()` throws a
 *  TypeError that quotes the offending VALUE -- which for these is a
 *  credential. Rejecting the name here keeps the secret out of every error
 *  path. Exported so tests pin the loader's own definition. */
export const HTTP_HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Header names the MCP transport owns and a user entry must not set. Lowercase;
 *  matching is case-insensitive. Deliberately NOT including `authorization`
 *  (it is the whole point of the feature) or `content-type` / `accept`, which
 *  the SDK sets after merging, so a user value there is cleanly overridden
 *  rather than corrupted. */
export const RESERVED_HEADER_NAMES = new Set(["mcp-session-id", "mcp-protocol-version"]);

/** A full git commit id. A short SHA is refused: it names a different commit
 *  once the repo grows a collision, and the build directory is keyed on it. */
export const GIT_COMMIT_RE = /^[0-9a-f]{40}$/;

/** Does `s` hold a C0 control, DEL or a C1 control (0x80-0x9f, where 0x9b is
 *  an 8-bit CSI)? The one definition a bundles.json git field, a `--git` URL
 *  and a repo's yaw-mcp.json string are all held to. */
export function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

/** Why `p` cannot be a path relative to a git checkout, or null when it can.
 *  Both separators count, so `packages\server` written on Windows means the
 *  same directory everywhere and `..\x` cannot slip past the `..` test. */
export function unsafeRelativePathReason(p: string): string | null {
  if (p.trim() === "") return "it is empty";
  if (hasControlChar(p)) return "it contains control characters";
  if (p.startsWith("/") || p.startsWith("\\")) return "it is absolute";
  if (/^[A-Za-z]:/.test(p)) return "it starts with a drive letter";
  if (p.split(/[\\/]/).includes("..")) return 'it contains a ".." segment';
  return null;
}

/** The segments of a relative path, either separator, with empty and "."
 *  segments dropped: "./pkg", "pkg/" and "pkg" are one directory, and "." is
 *  none. */
export function relativeSegments(p: string): string[] {
  return p.split(/[\\/]/).filter((s) => s !== "" && s !== ".");
}

/** The launch a git entry derives on this machine, or no launch when the entry
 *  has no pinned commit (there is no build directory to point at). */
interface GitLaunch {
  git: GitSource;
  launch?: { entryPath: string; cwd: string };
}

/** Shape-check an entry's `git` block. Null means skip the whole entry: a
 *  malformed block must never fall back to a `command` the same entry carries.
 *  No warning ever quotes the url -- it is the one field here that can carry a
 *  credential a hand-edit put in it. */
function validateGitSource(raw: unknown, namespace: string, warnings: string[], home: string): GitLaunch | null {
  const skip = (why: string): null => {
    warnings.push(`bundles.json: skipping "${namespace}": its git ${why}`);
    return null;
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return skip("field is not an object");
  const g = raw as Record<string, unknown>;
  const url = typeof g.url === "string" ? g.url.trim() : "";
  if (url === "") return skip("url is missing");
  if (hasControlChar(url) || url.startsWith("-")) return skip("url is not a usable git URL");
  let ref: string | undefined;
  if (g.ref !== undefined) {
    if (typeof g.ref !== "string" || g.ref.trim() === "" || hasControlChar(g.ref))
      return skip("ref is not a usable ref");
    ref = g.ref.trim();
  }
  let commit: string | undefined;
  if (g.commit !== undefined) {
    const c = typeof g.commit === "string" ? g.commit.trim().toLowerCase() : "";
    if (!GIT_COMMIT_RE.test(c)) return skip(`commit ${JSON.stringify(g.commit)} is not a full 40-character SHA`);
    commit = c;
  }
  let subdir: string | undefined;
  if (g.subdir !== undefined) {
    if (typeof g.subdir !== "string") return skip("subdir is not a string");
    const reason = unsafeRelativePathReason(g.subdir);
    if (reason) return skip(`subdir ${JSON.stringify(g.subdir)} is refused: ${reason}`);
    if (relativeSegments(g.subdir).length > 0) subdir = g.subdir;
  }
  if (typeof g.entry !== "string") return skip("entry is missing");
  const entryReason = unsafeRelativePathReason(g.entry);
  if (entryReason) return skip(`entry ${JSON.stringify(g.entry)} is refused: ${entryReason}`);
  if (relativeSegments(g.entry).length === 0) return skip(`entry ${JSON.stringify(g.entry)} names no file`);

  let tokenSecret: string | undefined;
  if (g.tokenSecret !== undefined) {
    if (typeof g.tokenSecret !== "string" || !SECRET_NAME_RE.test(g.tokenSecret))
      return skip("tokenSecret is not a vault secret name");
    tokenSecret = g.tokenSecret;
  }

  const git: GitSource = {
    url,
    ...(ref ? { ref } : {}),
    ...(commit ? { commit } : {}),
    ...(subdir ? { subdir } : {}),
    entry: g.entry,
    ...(tokenSecret ? { tokenSecret } : {}),
  };
  if (!commit) {
    warnings.push(
      `bundles.json: "${namespace}" has no git commit pinned, so it has no build to start. Pin one with: yaw-mcp update ${namespace}`,
    );
    return { git };
  }
  const cwd = join(gitBuildDir(namespace, commit, home), ...relativeSegments(subdir ?? ""));
  return { git, launch: { entryPath: join(cwd, ...relativeSegments(g.entry)), cwd } };
}

/**
 * The loader's own check of a raw `git` block, for the commands that read one
 * outside the loader (update, share, the build GC). Null, with the loader's
 * skip warning pushed, for a block the loader would refuse -- a `..` subdir, an
 * absolute entry, a short commit. An unpinned block is returned without the
 * loader's "no commit" note: pinning one is what `update` is for.
 */
export function gitSourceFromRaw(raw: unknown, namespace: string, warnings: string[]): GitSource | null {
  if (!NAMESPACE_RE.test(namespace)) {
    warnings.push(`bundles.json: skipping server with invalid namespace ${JSON.stringify(namespace)}`);
    return null;
  }
  const scratch: string[] = [];
  const hit = validateGitSource(raw, namespace, scratch, homedir());
  if (hit === null) warnings.push(...scratch);
  return hit?.git ?? null;
}

/** The node a git entry launches with: the one running yaw-mcp, which is the
 *  node its build ran npm beside and recorded in the build marker. A bare
 *  "node" would be whatever PATH finds at spawn time, and a native addon built
 *  for one node's ABI or arch fails to load under another. Derived at load,
 *  never stored, so bundles.json stays portable. */
export function gitNodeCommand(): string {
  return managedNodeBin() ?? "node";
}

/** Coerce a raw entry from bundles.json into a strict UpstreamServerConfig.
 *  Returns null when required fields are missing or malformed so the loader
 *  can skip the entry with a warning instead of crashing the whole load.
 *  `home` locates the git build directories a `git` entry launches from. */
function validateEntry(entry: unknown, warnings: string[], home: string): UpstreamServerConfig | null {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    warnings.push("bundles.json: skipping non-object server entry");
    return null;
  }
  const e = entry as Record<string, unknown>;

  const namespace = typeof e.namespace === "string" ? e.namespace : "";
  if (!namespace || !NAMESPACE_RE.test(namespace)) {
    warnings.push(`bundles.json: skipping server with invalid namespace ${JSON.stringify(namespace)}`);
    return null;
  }
  const name = typeof e.name === "string" && e.name.length > 0 ? e.name : namespace;
  const gitLaunch = e.git === undefined ? undefined : validateGitSource(e.git, namespace, warnings, home);
  if (gitLaunch === null) return null;
  // Default type to "local" -- bundles.json is the local-mode file by
  // definition. Existing configs use "local" for stdio/spawned
  // servers and "remote" for HTTP/SSE; users can override via the field.
  //
  // INFERRED, not merely defaulted, when the entry carries a `url` and no
  // `command`: that shape can only be remote. A flat default to "local" made
  // the config's two readers disagree about the same entry -- isRemoteEntry
  // (types.ts) calls it remote via its url fallback, so `doctor` reported its
  // headers as a vault credential, while upstream.ts refused it with
  // "command is required for local servers" and never sent them. The entry
  // failed either way; the cost was that the diagnostic named the vault when
  // the real fault was the missing field. Inferring here fixes it at the
  // source: one answer, decided once, before any reader sees the entry -- for
  // every entry without an explicit "local" (the documented override below).
  //
  // A url+command entry is NOT inferred -- that is genuinely ambiguous, and an
  // explicit `"type"` is the only honest way to resolve it, so it keeps the
  // "local" default and the connector's own error stands.
  // A BLANK command counts as no command. `typeof "" === "string"`, so a
  // `typeof` test alone let `{ url, command: "" }` fall back to "local" here
  // while isRemoteEntry (types.ts) called it remote via `!entry.command` --
  // reopening the exact reader disagreement this inference exists to close,
  // on the shape a hand-edit most plausibly produces (clearing the command
  // field rather than deleting the key). Both sides now agree that an empty
  // command is no command.
  //
  // A PRESENT but unrecognised `type` (VS Code's "http" / "sse", or a typo)
  // counts as unset for the inference, and warns: inferring only on an ABSENT
  // key left `{ url, type: "http" }` loading as "local" while isRemoteEntry
  // called it remote -- the same disagreement, silently. Only an explicit
  // "local" or "remote" overrides the inference.
  const hasCommand = typeof e.command === "string" && e.command.trim() !== "";
  const typeKnown = e.type === "local" || e.type === "remote";
  if (e.type !== undefined && !typeKnown) {
    warnings.push(
      `bundles.json: ignoring invalid type ${JSON.stringify(e.type)} on "${namespace}" (expected "local" or "remote")`,
    );
  }
  const inferredRemote = !typeKnown && typeof e.url === "string" && !hasCommand;
  let type: "local" | "remote" = e.type === "remote" || inferredRemote ? "remote" : "local";
  let transport =
    e.transport === "streamable-http" || e.transport === "sse" || e.transport === "stdio"
      ? (e.transport as "stdio" | "streamable-http" | "sse")
      : undefined;

  // Stdio servers need command; remote servers need url. Don't enforce
  // here -- the upstream connector will surface a clear error if the
  // entry can't be spawned/dialed. The validator's job is shape, not
  // semantics.
  let command = typeof e.command === "string" ? e.command : undefined;
  let args = Array.isArray(e.args) ? e.args.filter((a): a is string => typeof a === "string") : undefined;
  // A git entry is a local stdio server whose launch is DERIVED: the file's
  // `args` become the server's own arguments after the entry path. Git wins
  // over a hand-added command or url, out loud, because running the stale
  // half of a half-converted entry is the failure that would go unnoticed.
  let cwd: string | undefined;
  if (gitLaunch) {
    if (hasCommand || typeof e.url === "string" || e.type === "remote") {
      warnings.push(`bundles.json: "${namespace}" has both git and command/url/remote type; using git`);
    }
    type = "local";
    if (transport !== "stdio") transport = undefined;
    if (gitLaunch.launch) {
      command = gitNodeCommand();
      args = [gitLaunch.launch.entryPath, ...(args ?? [])];
      cwd = gitLaunch.launch.cwd;
    } else {
      command = undefined;
    }
  }
  // String values only -- and DROP blank ones, in SILENCE. `yaw-mcp add` seeds
  // every required key with "" to record the requirement while deliberately
  // NOT persisting the ambient shell value ("" means "nothing stored; the
  // server depends on that var being in the shell wherever yaw-mcp launches").
  // The spawn env is `{ ...parentEnv, ...serverEnv }` (upstream.ts), so a
  // loaded "" would CLOBBER the inherited shell value and start the server with
  // the var blanked -- the opposite of what `add` prints. Dropping blanks here
  // keeps the on-disk seed intact (the raw file still documents the required
  // keys for the removal preview and `add --json`) while every loader
  // consumer (spawn, `audit`, `list`) sees only the values actually stored.
  // Trim-blank, not just === "", matching the add path's uniform treatment of
  // whitespace-only values as missing. That drop is the ONE that must stay
  // quiet: `add` writes a seed for every required key of every server it
  // writes, so warning about it would fire on an ordinary user's config on
  // every single load.
  //
  // Every OTHER rejection WARNS, following the headers precedent below rather
  // than the blanket silence this block used to apply: an env var
  // authenticates for exactly the reason a header does, so dropping one
  // without a word leaves the same auth failure firing with nothing saying the
  // setting was thrown away. Two shapes reach it, and neither is ever
  // deliberate:
  //
  //   * `env` present but NOT a map -- a bare string ("GITHUB_TOKEN=abc"), a
  //     null, an array. A hand-edit produces all three, and the old expression
  //     answered `undefined` for every one, so EVERY variable vanished while
  //     `list` showed the server active, `doctor` printed "All good" and
  //     discover reported it ready. The server then started with no
  //     credentials and failed at runtime with an auth error pointing nowhere.
  //   * a non-string VALUE inside a real map -- a number, a null, an object.
  //     That is a stored credential being dropped, and `yaw-mcp set` REFUSES
  //     this exact shape ("env.KEY on ... is a number ..., not a string --
  //     remove it by hand") rather than treating it as absent, so a loader
  //     that ignored it silently contradicted its own sibling command.
  //
  // A non-map env still LOADS THE ENTRY, with no env, rather than skipping it.
  // Refusing to load is a much bigger behavioural change than warning: a
  // remote entry can authenticate via `headers` instead, and a stdio one can
  // rely on the ambient shell, so skipping would break servers that work
  // today. It also keeps `set`'s stated premise true (local-set-cmd.ts: "The
  // LOADER tolerates it (a non-object env is ignored, so the entry still
  // loads), which is exactly why one survives long enough to reach this
  // command") -- and `set` is where the user is sent to fix the field.
  //
  // A present-but-empty map still yields `{}` rather than undefined, exactly as
  // the old expression did. `configVersion` is a hash of the loaded server
  // list, so changing that shape would churn it for every such entry for no
  // gain.
  let env: Record<string, string> | undefined;
  if (e.env !== undefined) {
    if (typeof e.env !== "object" || e.env === null || Array.isArray(e.env)) {
      warnings.push(
        `bundles.json: ignoring 'env' on "${namespace}" (expected an object of string values) -- the server will start with none of its variables set`,
      );
    } else {
      const kept: Record<string, string> = {};
      for (const [key, value] of Object.entries(e.env as Record<string, unknown>)) {
        if (typeof value !== "string") {
          warnings.push(`bundles.json: ignoring env "${key}" on "${namespace}" (expected a string value)`);
          continue;
        }
        // `add`'s requirement marker. Dropped without a word -- see above.
        if (value.trim() === "") continue;
        kept[key] = value;
      }
      env = kept;
    }
  }
  const url = typeof e.url === "string" && !gitLaunch ? e.url : undefined;

  // HTTP headers for a REMOTE server, the channel a remote upstream takes its
  // credential through (types.ts). Same fixed-whitelist rule as every field
  // above: absent here means dropped at load, and a `headers` block would have
  // been silently discarded.
  //
  // Every rejection WARNS, following the connectTimeoutMs precedent below --
  // and now matched by env's shape rejections above, which took their
  // reasoning from this block: a header exists to fix an authentication
  // failure the user is already staring at, so dropping one without a word
  // leaves the same 401 firing with nothing anywhere saying the setting was
  // thrown away. (This sentence used to contrast with "env's silent
  // filtering". That stopped being true when a non-map env and a non-string
  // env VALUE started warning; only the blank-value drop is still silent, for
  // the reason the next paragraph gives.) Only a PRESENT `headers` key can
  // warn -- absent is the normal case for nearly every entry, and for every
  // local one.
  //
  // Blank values are dropped for a DIFFERENT reason than `env`'s. There the
  // empty string is a deliberate "required, but not stored here" seed that
  // would clobber an inherited shell value; here nothing is inherited and no
  // writer seeds one, so a blank header is either a half-finished edit or a
  // `${secret:...}` the user meant to fill in -- it claims a credential is
  // configured while sending nothing. Sending `Authorization:` with an empty
  // value reads to a server as a malformed credential rather than as no
  // credential, so the clearer failure is to omit it.
  //
  // Names are TRIMMED first and must then still be a real RFC 7230 token.
  // Trimming REPAIRS the hand-edit artifact -- `" Authorization "` in a JSON
  // file someone typed by hand -- rather than refusing it; the charset test
  // catches what trimming cannot, and a whitespace-only name trims to "" and
  // fails that same test, since the pattern requires at least one character.
  // Checking the name at LOAD rather than leaving it to the transport is the
  // point: a bad name reaching `new Headers()` throws a TypeError that quotes
  // the offending VALUE, which for these is a credential.
  let headers: Record<string, string> | undefined;
  if (e.headers !== undefined) {
    if (typeof e.headers !== "object" || e.headers === null || Array.isArray(e.headers)) {
      warnings.push(`bundles.json: ignoring 'headers' on "${namespace}" (expected an object of string values)`);
    } else {
      const kept: Record<string, string> = {};
      // Warnings quote the name AS WRITTEN, never the trimmed form, so the user
      // can find the offending line in their own file. No warning in this block
      // ever quotes a VALUE -- see the credential note above.
      for (const [rawName, value] of Object.entries(e.headers as Record<string, unknown>)) {
        // Two warnings, not one: a number or a null is a shape problem (the
        // same one env's non-string values report above), while a blank is a
        // value problem, and telling someone their `42` is "empty" sends them
        // looking for a blank that is not there.
        if (typeof value !== "string") {
          warnings.push(`bundles.json: ignoring header "${rawName}" on "${namespace}" (expected a string value)`);
          continue;
        }
        if (value.trim() === "") {
          warnings.push(`bundles.json: ignoring header "${rawName}" on "${namespace}" (empty value)`);
          continue;
        }
        const name = rawName.trim();
        if (!HTTP_HEADER_NAME_RE.test(name)) {
          warnings.push(`bundles.json: ignoring header "${rawName}" on "${namespace}" (not a valid HTTP header name)`);
          continue;
        }
        // The MCP transport owns these two. The SDK merges caller headers
        // LAST into `new Headers({ ...transportHeaders, ...callerHeaders })`,
        // and Headers COMBINES a case-differing duplicate rather than
        // replacing it -- `{"mcp-session-id":"a","Mcp-Session-Id":"b"}` reads
        // back as "a, b". So a user header under any casing of these names
        // corrupts the session id AFTER a successful initialize, and every
        // later request fails against a URL that just worked. Refused at
        // load, case-insensitively, because the failure is silent corruption
        // rather than a matter of preference.
        if (RESERVED_HEADER_NAMES.has(name.toLowerCase())) {
          warnings.push(
            `bundles.json: ignoring header "${rawName}" on "${namespace}" (reserved -- the MCP transport sets it)`,
          );
          continue;
        }
        // Only the NAME is trimmed. The VALUE keeps its own whitespace -- a
        // header value can legitimately carry spaces, and only its blankness
        // was ever in question.
        kept[name] = value;
      }
      // Undefined rather than {} when nothing survives, matching the env
      // merge's "no empty husk" rule below: an empty map reads to every
      // consumer as "headers are configured" while carrying nothing to send.
      if (Object.keys(kept).length > 0) headers = kept;
    }
  }

  const description = typeof e.description === "string" ? e.description : undefined;
  // Per-server runtime override. "oam" hosts the server on the oam runtime
  // (connectToUpstream's resolveOamSpawn rewrites node/npx -> `oam run`).
  // Absent = oam when it is installed and meets MIN_OAM_VERSION, else node (see
  // default-runtime.ts for the full resolution order). An explicit "node" is the
  // escape hatch that keeps a server off oam. Without propagating this here, a
  // bundles.json `"runtime": "oam"` is silently dropped and never reaches the
  // resolver -- and note that absent must stay UNDEFINED rather than being
  // normalized to "node": normalizing would pin every unconfigured server off
  // oam, and per-server wins over YAW_MCP_DEFAULT_RUNTIME (upstream.ts), so
  // nothing could undo it.
  const runtime = e.runtime === "oam" || e.runtime === "node" ? e.runtime : undefined;

  // Per-server connect timeout (types.ts). Carried through for the same reason
  // as `runtime` above: the return below is a fixed whitelist, so a field
  // missing from it is DROPPED, and bundles.json is now the only server source
  // -- without this line nothing in the process can ever set the value
  // connectToUpstream reads, and a user's `"connectTimeoutMs": 60000` silently
  // falls back to the global default. Non-numeric and non-positive values are
  // dropped rather than passed on: upstream ignores anything <= 0 anyway, and
  // dropping keeps a typo from reading as configured.
  //
  // A dropped value gets a WARNING, unlike transport/runtime above (and env's
  // silent blank-seed drop; env's shape rejections do warn), because this
  // field's whole purpose is to change a FAILURE the user is already staring
  // at. `MCP_CONNECT_TIMEOUT`'s help says a server's own
  // connectTimeoutMs wins, so the natural response to a handshake timeout is to
  // set it here -- and `"60000"` with the quotes (or a `0`, or a `null`) then
  // leaves the same timeout firing at the same ceiling with nothing anywhere
  // saying the setting was thrown away. Only a PRESENT key warns; absent is the
  // normal case for nearly every entry and must stay silent.
  const connectTimeoutMs =
    typeof e.connectTimeoutMs === "number" && Number.isFinite(e.connectTimeoutMs) && e.connectTimeoutMs > 0
      ? e.connectTimeoutMs
      : undefined;
  if (connectTimeoutMs === undefined && e.connectTimeoutMs !== undefined) {
    warnings.push(
      `bundles.json: ignoring invalid connectTimeoutMs ${JSON.stringify(e.connectTimeoutMs)} on "${namespace}" (expected a positive number)`,
    );
  }

  // Per-server compliance grade. Carried for the same reason as `runtime` and
  // `connectTimeoutMs` above -- the return below is a fixed whitelist, so a
  // field missing from it is DROPPED -- and this was the next instance of that
  // bug. hydrateComplianceGrades (server.ts) and runList both say outright
  // that bundles.json "never carries a grade of its own", which was true only
  // because this line was missing: grades.json, written by `yaw-mcp audit`
  // one server at a time, was the sole supplier, so on a fresh install every
  // server was ungraded and YAW_MCP_MIN_COMPLIANCE gated nothing at all.
  // `yaw-mcp add` now records the catalog's published grade here.
  //
  // Any non-empty string is passed through, NOT just A-F, and that is
  // deliberate: compliance.ts three-way classifies a grade as graded,
  // ungraded, or UNRECOGNIZED, and treats the third as a signal of
  // misconfiguration or tampering rather than a synonym for ungraded.
  // Narrowing here would make that arm unreachable from the one file a user
  // hand-edits, which is exactly where a garbled letter is worth reporting.
  // Uppercased to match the grades cache's own normalization so "a" and "A"
  // cannot rank differently.
  const complianceGrade =
    typeof e.complianceGrade === "string" && e.complianceGrade.trim() !== ""
      ? (e.complianceGrade.trim().toUpperCase() as UpstreamServerConfig["complianceGrade"])
      : undefined;

  // Default isActive=true in local mode -- if the user wrote a server
  // into bundles.json they presumably want it loadable. Toggle off with
  // explicit `"isActive": false`.
  const isActive = e.isActive !== false;

  // Idle-reaper exemption (types.ts). Carried for the same fixed-whitelist
  // reason as `runtime`, `connectTimeoutMs` and `complianceGrade` above -- the
  // return below is a closed list, so a field missing from it is DROPPED and
  // the reaper never sees the pin.
  //
  // Only `true` pins. An explicit `false` normalizes to undefined: it is the
  // default spelled out, every reader tests the flag as a boolean, and keeping
  // the stored false would make the two spellings of "unpinned" differ on disk
  // (and churn configVersion, which hashes the loaded list) for no behavioural
  // difference.
  //
  // A non-boolean WARNS, following connectTimeoutMs rather than runtime: this
  // is a field whose whole purpose is to stop a teardown the user is already
  // watching happen, so `"pinned": "true"` with the quotes would leave the same
  // server being unloaded with nothing anywhere saying the setting was thrown
  // away. Only a PRESENT key warns -- absent is the normal case for nearly
  // every entry and must stay silent.
  const pinned = e.pinned === true ? true : undefined;
  if (pinned === undefined && e.pinned !== undefined && e.pinned !== false) {
    warnings.push(
      `bundles.json: ignoring invalid pinned ${JSON.stringify(e.pinned)} on "${namespace}" (expected true or false)`,
    );
  }

  // Synthesize an id from the namespace when absent. The id is mainly
  // a stable handle; not strictly needed, but the
  // downstream code paths use it as a stable handle.
  const id = typeof e.id === "string" && e.id.length > 0 ? e.id : `local-${namespace}`;

  return {
    id,
    name,
    namespace,
    type,
    transport,
    command,
    args,
    env,
    url,
    headers,
    ...(gitLaunch ? { git: gitLaunch.git } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    isActive,
    connectTimeoutMs,
    description,
    runtime,
    complianceGrade,
    pinned,
  };
}

/** Tri-state read result so the caller can distinguish "file doesn't
 *  exist" (fall through to next location) from "file exists but is
 *  malformed" (commit to this location, don't silently substitute
 *  someone else's config). */
interface ReadResult {
  exists: boolean;
  file: LocalBundlesFile | null;
}

/** Raw read outcome, before any parsing. Split out from readBundlesAt so
 *  the trust gate can hash the EXACT bytes it is about to parse: reading
 *  once for the hash and again for the parse would open a TOCTOU window in
 *  which a hostile repo swaps the file between the two reads and gets
 *  unreviewed argv past an approved hash. */
type RawRead =
  | { kind: "ok"; raw: Buffer }
  | { kind: "absent" }
  | { kind: "error"; message: string; code: string | undefined };

/** Detail text attached when the bundles.json path is a DIRECTORY. Shared with
 *  readRawUserBundles (never re-spelled there) so the write path can turn the
 *  warning back into an actionable message. */
const IS_A_DIRECTORY_DETAIL = "the path is a directory, not a file";

async function readBundlesRawAt(path: string): Promise<RawRead> {
  try {
    // Read BYTES, not utf8 text: the trust hash must cover exactly what is
    // on disk. Decoding to a string and back is lossy for invalid UTF-8,
    // which would let two different files produce the same hash.
    return { kind: "ok", raw: await readFile(path) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    // EISDIR is NOT absent. A directory at the bundles.json path is a real,
    // fixable problem: existsSync() says true, so the write path committed to
    // the location and -- because "absent" produced no warning at all --
    // reported it as a phantom parse failure ("could not be parsed -- fix the
    // JSON") with an EMPTY detail, sending the user to hunt a syntax error in
    // a file that is not a file. Classify it as the read error it is and name
    // the shape, so every consumer (loader warning, `add`, doctor) says what
    // is actually wrong.
    if (code === "EISDIR") return { kind: "error", message: IS_A_DIRECTORY_DETAIL, code };
    // Any other error (EPERM, EACCES, ...) means the file likely exists but
    // we can't read it.
    return { kind: "error", message: err instanceof Error ? err.message : String(err), code };
  }
}

/** Marker readBundlesAt puts in EVERY read-failure warning, and in no parse
 *  warning. Read-vs-parse is told apart by matching this against the warning's
 *  known `<path>: ` prefix -- NOT by sniffing errno words out of the joined
 *  text, which embeds the full path and so let a home directory containing
 *  "eaccess" turn an ordinary JSON syntax error into the permissions message. */
const READ_FAILURE_MARKER = "could not read file (";

/** Read a bundles.json from `path`. Returns:
 *   - { exists: false, file: null } when the file doesn't exist
 *   - { exists: true,  file: <parsed> } when valid
 *   - { exists: true,  file: null } when present-but-malformed (warnings
 *     populated). Caller must NOT fall through in this case -- see
 *     loadLocalBundles.
 *  `read` is a read of `path` the caller already made, when it had to judge
 *  the same bytes itself (see doUpsertUserBundle); absent, the file is read
 *  here. */
async function readBundlesAt(
  path: string,
  warnings: string[],
  onWarning?: LoadWarningSink,
  read?: RawRead,
): Promise<ReadResult> {
  const r = read ?? (await readBundlesRawAt(path));
  if (r.kind === "absent") return { exists: false, file: null };
  if (r.kind === "error") {
    // Return exists:true so the caller stays committed to this path instead
    // of silently falling through to the user-global file.
    warnings.push(`${path}: ${READ_FAILURE_MARKER}${r.message}) -- skipping`);
    warnLoad(onWarning, "Could not read bundles.json", { path, error: r.message, code: r.code });
    return { exists: true, file: null };
  }
  return { exists: true, file: parseBundlesContent(path, r.raw, warnings, onWarning) };
}

/** Receives what the loader would otherwise send to logger.ts's
 *  log("warn"): the message and the structured data that line carries. See
 *  loadLocalBundles' `onWarning`. */
export type LoadWarningSink = (warning: { message: string; data?: Record<string, unknown> }) => void;

/** One loader warn line: to the caller's sink when it gave one, else to
 *  log("warn") exactly as before. Never both. */
function warnLoad(sink: LoadWarningSink | undefined, message: string, data: Record<string, unknown>): void {
  if (sink !== undefined) sink({ message, data });
  else log("warn", message, data);
}

/** Where a bundles.json parse failed, as "at line L, column C" (1-based, in
 *  the user's ORIGINAL text), or "(position unknown)". Built from offsets
 *  alone, never from the JSON.parse message, which embeds a slice of the
 *  source (see parseBundlesContent). jsonc-parser locates the first error
 *  against the original text, comments included. When it accepts what
 *  JSON.parse rejected, the number from V8's "position N" -- digits only --
 *  is mapped onto the comment-stripped text instead: the strippers keep every
 *  newline, so the line is still the user's, though the column can be short
 *  by an earlier block comment on that line. */
export function jsonErrorLocation(raw: string, err: unknown): string {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const errors: ParseError[] = [];
  parseJsoncTolerant(text, errors, { allowTrailingComma: true });
  let source = text;
  let offset: number | undefined = errors[0]?.offset;
  if (offset === undefined) {
    const m = /position (\d+)/.exec(err instanceof Error ? err.message : "");
    if (m) {
      offset = Number(m[1]);
      source = stripTrailingCommas(stripJsoncComments(text));
    }
  }
  if (offset === undefined || !Number.isFinite(offset)) return "(position unknown)";
  const before = source.slice(0, Math.min(offset, source.length));
  // \r\n, a bare \r and \n each end a line: counting \n alone put every error
  // in a bare-CR (classic-Mac) file on line 1 and undercounted lines in a
  // mixed-ending one.
  const lines = before.split(/\r\n|\r|\n/);
  const line = lines.length;
  const column = (lines[lines.length - 1] ?? "").length + 1;
  return `at line ${line}, column ${column}`;
}

/** Parse already-read bundles.json bytes. Returns null (with warnings
 *  populated) when the content is unusable. Separate from the read so the
 *  trust gate can decide whether to parse at all -- an untrusted file must
 *  produce ONLY the untrusted warning, not a pile of schema diagnostics
 *  about content we are refusing to look at. */
function parseBundlesContent(
  path: string,
  rawBytes: Buffer,
  warnings: string[],
  onWarning?: LoadWarningSink,
): LocalBundlesFile | null {
  const raw = rawBytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = parseJsonc(raw);
  } catch (err) {
    // NEVER err.message: V8 quotes about ten characters of source around the
    // bad token, and a bundles.json that fails to parse is often one with a
    // credential pasted in unquoted. The fragment would land in this warning,
    // which the commands that load bundles.json print (call, bundles, doctor,
    // ...), and on stderr via log() -- which is how `secrets set` reaches it
    // after every save. A position is all either gets.
    const where = jsonErrorLocation(raw, err);
    warnings.push(`${path}: invalid JSON ${where} -- file ignored`);
    warnLoad(onWarning, "bundles.json is not valid JSON; ignoring", { path, location: where });
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    warnings.push(`${path}: root must be a JSON object -- file ignored`);
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const version = typeof obj.version === "number" ? obj.version : undefined;
  if (version !== undefined && version > CURRENT_BUNDLES_SCHEMA_VERSION) {
    warnings.push(
      `${path}: schema version ${version} is newer than this yaw-mcp (${CURRENT_BUNDLES_SCHEMA_VERSION}); upgrade with \`npm i -g @yawlabs/mcp@latest\`. Loading best-effort.`,
    );
  }
  const rawServers = obj.servers;
  if (!Array.isArray(rawServers)) {
    warnings.push(`${path}: 'servers' must be an array -- file ignored`);
    return null;
  }
  // Top-level default runtime. Only "oam"/"node" are meaningful; anything
  // else is dropped with a warning (matching the per-server `runtime`
  // validation in validateEntry, which drops silently -- top-level gets a
  // warning because a typo here changes EVERY server's runtime).
  let defaultRuntime: "oam" | "node" | undefined;
  if (obj.defaultRuntime === "oam" || obj.defaultRuntime === "node") {
    defaultRuntime = obj.defaultRuntime;
  } else if (obj.defaultRuntime !== undefined) {
    warnings.push(
      `${path}: ignoring invalid 'defaultRuntime' ${JSON.stringify(obj.defaultRuntime)} (expected "oam" or "node")`,
    );
  }
  // Opt-in layering. Exactly the string "user"; anything else present is
  // dropped with a warning and the file stays a full replace -- failing
  // towards the default, never towards a merge nobody asked for.
  let extendsUser: "user" | undefined;
  if (obj.extends === "user") {
    extendsUser = "user";
  } else if (obj.extends !== undefined) {
    warnings.push(
      `${path}: ignoring invalid 'extends' ${JSON.stringify(obj.extends)} (expected "user") -- this file fully replaces your user-global bundles.json`,
    );
  }
  return {
    version,
    ...(extendsUser ? { extends: extendsUser } : {}),
    servers: rawServers as Array<Partial<UpstreamServerConfig>>,
    defaultRuntime,
  };
}

/** Whether a raw entry launches something (command, url or git block). */
function rawEntryHasLaunch(e: Record<string, unknown>): boolean {
  return (
    (typeof e.command === "string" && e.command.trim() !== "") ||
    (typeof e.url === "string" && e.url.trim() !== "") ||
    e.git !== undefined
  );
}

/** `disabled` means something only in a project file that extends the user
 *  one. Anywhere else the key is ignored, as it always was -- and said so
 *  once, because the reader who wrote it expects a server to be gone. */
function warnDisabledIgnored(rawServers: readonly unknown[], path: string, warnings: string[]): void {
  const named: string[] = [];
  for (const s of rawServers) {
    if (!s || typeof s !== "object" || Array.isArray(s)) continue;
    const e = s as Record<string, unknown>;
    if (e.disabled === undefined || e.disabled === false) continue;
    named.push(typeof e.namespace === "string" && NAMESPACE_RE.test(e.namespace) ? `"${e.namespace}"` : "(unnamed)");
  }
  if (named.length === 0) return;
  warnings.push(
    `${path}: ignoring "disabled" on ${[...new Set(named)].join(", ")} -- it is only honoured in a project file with "extends": "user"; use "isActive": false to turn a server off`,
  );
}

/** Where an effective server came from under `"extends": "user"`. */
export type BundleSource = "project" | "user";

export interface EffectiveServers {
  /** The user's entries the project file does not name, in the user's order,
   *  then the project's own entries in its order. */
  servers: UpstreamServerConfig[];
  /** The project's own entries (a subset of `servers`). */
  projectServers: UpstreamServerConfig[];
  /** Which file each effective namespace came from. */
  sources: Record<string, BundleSource>;
  /** User entries a project entry of the same namespace replaced. */
  overridden: UpstreamServerConfig[];
  /** User entries a project tombstone removed. */
  tombstoned: UpstreamServerConfig[];
  /** Every namespace the project file tombstones, whether or not the user
   *  file has it. */
  tombstones: string[];
}

/**
 * The effective server set of a project file that says `"extends": "user"`.
 * Pure. `userServers` is the user-global file as the loader validated it.
 *
 * WHOLE-ENTRY replace, never a field merge: a project entry that reuses a
 * user namespace must not inherit that entry's env or headers, which are the
 * user's credentials. A tombstone never reaches validateEntry, so it cannot
 * launch anything whatever else it carries. A tombstone naming a namespace
 * the user file does not have is silent: a shared file cannot know what each
 * teammate has.
 */
export function mergeEffectiveServers(
  projectRaw: readonly unknown[],
  userServers: readonly UpstreamServerConfig[],
  warnings: string[],
  home: string = homedir(),
): EffectiveServers {
  const tombstones: string[] = [];
  const candidates: UpstreamServerConfig[] = [];
  for (const raw of projectRaw) {
    const e = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (e !== null && e.disabled !== undefined && e.disabled !== false) {
      const namespace = typeof e.namespace === "string" ? e.namespace : "";
      if (!NAMESPACE_RE.test(namespace)) {
        warnings.push(`bundles.json: skipping server with invalid namespace ${JSON.stringify(namespace)}`);
        continue;
      }
      if (e.disabled !== true) {
        // Neither spawned nor treated as a tombstone: a typo must not decide
        // either way.
        warnings.push(
          `bundles.json: skipping "${namespace}": invalid disabled ${JSON.stringify(e.disabled)} (expected true or false)`,
        );
        continue;
      }
      if (rawEntryHasLaunch(e)) {
        warnings.push(
          `bundles.json: "${namespace}" is "disabled": true, so its command/url/git is ignored and your user-global "${namespace}" is removed`,
        );
      }
      if (!tombstones.includes(namespace)) tombstones.push(namespace);
      continue;
    }
    const validated = validateEntry(raw, warnings, home);
    if (validated) candidates.push(validated);
  }
  const dead = new Set(tombstones);
  const projectServers: UpstreamServerConfig[] = [];
  const warned = new Set<string>();
  for (const s of candidates) {
    if (dead.has(s.namespace)) {
      if (!warned.has(s.namespace)) {
        warnings.push(
          `bundles.json: "${s.namespace}" is both defined and "disabled": true in the project file; the tombstone wins`,
        );
        warned.add(s.namespace);
      }
      continue;
    }
    projectServers.push(s);
  }
  const named = new Set(projectServers.map((s) => s.namespace));
  const kept: UpstreamServerConfig[] = [];
  const overridden: UpstreamServerConfig[] = [];
  const tombstoned: UpstreamServerConfig[] = [];
  for (const u of userServers) {
    if (dead.has(u.namespace)) tombstoned.push(u);
    else if (named.has(u.namespace)) overridden.push(u);
    else kept.push(u);
  }
  // Null prototype: NAMESPACE_RE admits "constructor", and a bare index on a
  // plain object would find Object.prototype's member for a namespace that is
  // not in the map.
  const sources: Record<string, BundleSource> = Object.create(null);
  for (const u of kept) sources[u.namespace] = "user";
  for (const p of projectServers) sources[p.namespace] = "project";
  return { servers: [...kept, ...projectServers], projectServers, sources, overridden, tombstoned, tombstones };
}

export type BundlesServersRead =
  | { kind: "absent" }
  | { kind: "error"; message: string }
  | { kind: "ok"; servers: unknown[]; warnings: string[]; extends?: "user" };

/**
 * The RAW `servers` array of any bundles.json, read with the loader's parser
 * and its credential-safe error text (a position, never a source fragment).
 * Synchronous for the build GC, which re-reads every file that pins a build
 * while it holds the git lock. Trust is the caller's question: this never
 * decides whether a project file may be honoured.
 */
export function readBundlesServersSync(path: string): BundlesServersRead {
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    if (code === "EISDIR") return { kind: "error", message: `${path}: ${IS_A_DIRECTORY_DETAIL}` };
    return { kind: "error", message: `cannot read ${path}: ${err instanceof Error ? err.message : String(err)}` };
  }
  const warnings: string[] = [];
  const file = parseBundlesContent(path, raw, warnings);
  if (file === null) return { kind: "error", message: warnings[0] ?? `${path} could not be parsed` };
  return { kind: "ok", servers: file.servers, warnings, ...(file.extends ? { extends: file.extends } : {}) };
}

/** What a bundles.json would actually contribute if it loaded. Used by
 *  `yaw-mcp trust` to show the user the exact argv they are approving --
 *  it runs the SAME parse + validateEntry the loader runs, so the preview
 *  cannot drift from what would really spawn. */
export interface BundlePreview {
  /** False when the file is unparseable / structurally wrong. */
  ok: boolean;
  servers: UpstreamServerConfig[];
  warnings: string[];
}

export function previewBundlesContent(path: string, rawBytes: Buffer, home: string = homedir()): BundlePreview {
  const warnings: string[] = [];
  const file = parseBundlesContent(path, rawBytes, warnings);
  if (!file) return { ok: false, servers: [], warnings };
  const servers: UpstreamServerConfig[] = [];
  for (const entry of file.servers) {
    const validated = validateEntry(entry, warnings, home);
    if (validated) servers.push(validated);
  }
  return { ok: true, servers, warnings };
}

/** previewBundlesContent for a PROJECT file, with the merge the loader would
 *  apply when the file says `"extends": "user"`: the same parse, the same
 *  mergeEffectiveServers, the same read of the user-global file. `yaw-mcp
 *  trust` renders this, so what the user approves is the set that loads. */
export interface EffectiveBundlePreview extends BundlePreview {
  /** True when the file opts into layering AND is not the user-global file. */
  extends: boolean;
  /** The user-global file merged in. Set only when `extends`. */
  userPath?: string;
  /** With `extends`: the project's own entries. Otherwise all of `servers`. */
  projectServers: UpstreamServerConfig[];
  sources?: Record<string, BundleSource>;
  overridden: UpstreamServerConfig[];
  tombstoned: UpstreamServerConfig[];
  tombstones: string[];
}

export async function previewEffectiveBundles(
  path: string,
  rawBytes: Buffer,
  home: string = homedir(),
): Promise<EffectiveBundlePreview> {
  const none = { overridden: [], tombstoned: [], tombstones: [] };
  const warnings: string[] = [];
  const file = parseBundlesContent(path, rawBytes, warnings);
  if (!file) return { ok: false, extends: false, servers: [], projectServers: [], warnings, ...none };
  if (file.extends !== "user" || isUserGlobalBundlesPath(path, home)) {
    warnDisabledIgnored(file.servers, path, warnings);
    const servers: UpstreamServerConfig[] = [];
    for (const entry of file.servers) {
      const validated = validateEntry(entry, warnings, home);
      if (validated) servers.push(validated);
    }
    return { ok: true, extends: false, servers, projectServers: servers, warnings, ...none };
  }
  const userPath = localBundlesPath(userConfigDir(home));
  const user = await readUserServersForMerge(userPath, warnings, home);
  const merged = mergeEffectiveServers(file.servers, user, warnings, home);
  return { ok: true, extends: true, userPath, warnings, ...merged };
}

/** The user-global file's validated servers, for a merge. Empty when the file
 *  is absent or unusable -- its own diagnostics go into `warnings`, since
 *  under `extends` its servers are part of the result, not shadowed. */
async function readUserServersForMerge(
  userPath: string,
  warnings: string[],
  home: string,
  onWarning?: LoadWarningSink,
  read?: ReadResult,
): Promise<UpstreamServerConfig[]> {
  const r = read ?? (await readBundlesAt(userPath, warnings, onWarning));
  if (!r.file) return [];
  warnGlobalExtends(r.file, userPath, warnings);
  warnDisabledIgnored(r.file.servers, userPath, warnings);
  const servers: UpstreamServerConfig[] = [];
  for (const raw of r.file.servers) {
    const validated = validateEntry(raw, warnings, home);
    if (validated) servers.push(validated);
  }
  return servers;
}

/** `extends` in the user-global file names nothing to extend. */
function warnGlobalExtends(file: LocalBundlesFile, path: string, warnings: string[]): void {
  if (file.extends === undefined) return;
  warnings.push(`${path}: ignoring 'extends' -- it only applies to a project .yaw-mcp/bundles.json`);
}

/** Does the loader keep this raw `servers` element? The same validateEntry
 *  loadLocalBundles runs, with its warnings discarded, for a caller that walks
 *  the raw array beside the validated list and has to skip exactly the entries
 *  the loader skipped (`list --json`'s raw env keys). */
export function rawEntryLoads(entry: unknown, home: string = homedir()): boolean {
  return validateEntry(entry, [], home) !== null;
}

/** Deterministic content-derived configVersion. Nothing polls for a change
 *  any more -- the hosted backend whose ETag this once stood in for is gone.
 *  Its one remaining reading module is server.ts, which uses it twice: folded
 *  into a cache key, so two loads of a byte-identical server list share an
 *  entry and any edit to the list misses; and compared across a reload, where
 *  a changed version is what makes the reload reconcile the running servers
 *  and notify. Same servers in, same version out, on every machine -- except
 *  a git entry, whose derived launch embeds this machine's home. */
function hashContent(servers: UpstreamServerConfig[]): string {
  const h = createHash("sha256");
  h.update(JSON.stringify(servers));
  return `local-${h.digest("hex").slice(0, 16)}`;
}

// --- Project-trust gate -----------------------------------------------------

/** Everything a caller needs to know about the project bundles.json in
 *  play, WITHOUT re-reading it. `raw` carries the exact bytes the status
 *  was computed from so `yaw-mcp trust` can render the argv it is about to
 *  approve and grant against the very same content. */
export interface ProjectTrustProbe {
  /** Absolute path of the project bundles.json, or null when no `.yaw-mcp/`
   *  directory was found by walking up from cwd. Set even when the file
   *  itself is absent (status "none"), so the CLI can say where it looked. */
  path: string | null;
  status: "none" | "unreadable" | TrustStatus;
  /** YAW_MCP_TRUST_PROJECT is enabled -- the loader honours the project file
   *  regardless of `status`. Kept separate from `status` so diagnostics keep
   *  reporting the REAL trust state while the escape hatch is on. */
  bypassed: boolean;
  /** Exact bytes; null unless status is trusted/changed/untrusted/store-unreadable. */
  raw: Buffer | null;
  /** SHA-256 of `raw`; null when raw is null. */
  sha256: string | null;
  /** Read-error message when status === "unreadable". */
  error: string | null;
  /** Absolute path of the trust store consulted. */
  storePath: string;
  /** Is this PATH in the trust store at all, ignoring the content hash?
   *
   *  Only consulted for status "unreadable": we cannot hash a file we cannot
   *  read, so the content pin is unavailable and a path record is the only
   *  evidence of prior consent there is. Every other status uses the
   *  hash-checked `status` -- a path-only match must NEVER stand in for it,
   *  or a repo could swap an approved file's contents and keep loading.
   *  False when the store is malformed (fail closed) and when the store was
   *  never consulted (status "none").
   *
   *  Optional so callers that synthesize a probe for display purposes (the
   *  `untrustedProjectWarning` fixtures) don't have to name it; absent is
   *  read as false. probeProjectTrust always sets it. */
  pathTrusted?: boolean;
}

/**
 * Locate the project bundles.json from `cwd` and classify it against the
 * trust store. Reads the file exactly ONCE and hands the bytes back, so no
 * caller has to re-read (and no TOCTOU window opens between the hash and
 * the parse / the display / the grant).
 */
export async function probeProjectTrust(
  opts: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ProjectTrustProbe> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const bypassed = isTrustBypassEnabled(env);
  const storePath = trustStorePath(home);

  // `env` goes into the walk too: outside $HOME its ownership gate answers
  // from the env's ALLOW_UNOWNED opt-in (win32 has no uid to compare), and
  // reading process.env there instead of the env this probe was told to run
  // under made an injected opt-in a silent no-op for the project-dir half
  // while the trust half (isTrustBypassEnabled above) honoured it.
  const projectDir = await findProjectConfigDir(cwd, home, env).catch(() => null);
  const path = projectDir ? localBundlesPath(projectDir) : null;
  if (path === null) {
    return {
      path: null,
      status: "none",
      bypassed,
      raw: null,
      sha256: null,
      error: null,
      storePath,
      pathTrusted: false,
    };
  }
  const read = await readBundlesRawAt(path);
  if (read.kind === "absent") {
    return { path, status: "none", bypassed, raw: null, sha256: null, error: null, storePath, pathTrusted: false };
  }
  // The store is read for the unreadable case too: an unreadable file is
  // honoured only when its PATH was approved before (see
  // projectFileIsHonoured), and that question needs the store.
  const store = await readTrustStore(home);
  const pathTrusted = !store.malformed && normalizeTrustKey(path) in store.entries;
  if (read.kind === "error") {
    return {
      path,
      status: "unreadable",
      bypassed,
      raw: null,
      sha256: null,
      error: read.message,
      storePath,
      pathTrusted,
    };
  }
  return {
    path,
    status: trustStatusFor(path, read.raw, store),
    bypassed,
    raw: read.raw,
    sha256: hashTrustContent(read.raw),
    error: null,
    storePath,
    pathTrusted,
  };
}

/**
 * The warning a blocked project bundles.json produces. Names the ignored
 * path and the exact command to approve it -- a security gate the user
 * cannot see their way out of just reads as "my servers stopped working".
 *
 * SHORT BY DEFAULT. This fires on EVERY yaw-mcp invocation inside an
 * unapproved repo (`list`, `add`, the server's own startup), so the default
 * form is one line: what was ignored, and how to approve it. Pass
 * `{ detail: true }` for the full explanation -- `yaw-mcp doctor` does, and
 * doctor is the surface a confused user is pointed at.
 */
export function untrustedProjectWarning(probe: ProjectTrustProbe, opts: { detail?: boolean } = {}): string {
  const path = probe.path ?? "(unknown)";
  const approve = "`yaw-mcp trust` to approve";
  // Only the detailed form spells out the fallback and the escape hatch; the
  // short form names the env var without the paragraph explaining it.
  const detail = opts.detail === true;
  const fallback = detail
    ? " Falling back to your user-global ~/.yaw-mcp/bundles.json."
    : " Using user-global instead.";
  const escapeHatch = detail
    ? ` Set ${TRUST_BYPASS_ENV}=1 to skip this check (CI/automation only -- it lets any repo you run inside spawn commands as you).`
    : ` (${TRUST_BYPASS_ENV}=1 skips this check; CI only.)`;
  if (probe.status === "changed") {
    const why = detail ? " The new contents could spawn commands you never reviewed." : "";
    return `${path}: project bundles.json CHANGED since you approved it -- IGNORED.${why}${fallback} Re-review, then run ${approve}.${escapeHatch}`;
  }
  if (probe.status === "store-unreadable") {
    const fix = detail ? " Fix or delete that file, then re-approve from inside this project." : "";
    return `${path}: project bundles.json IGNORED -- the trust store at ${probe.storePath} could not be read, so nothing is trusted (fail-closed).${fallback}${fix} Then run ${approve}.${escapeHatch}`;
  }
  if (probe.status === "unreadable") {
    // Not a consent refusal: the bytes could not be read at all, so there is
    // nothing to hash and nothing to approve until the file is fixed. Kept
    // distinct so the user goes and looks at the file instead of at the
    // trust store. See projectFileIsHonoured for why this falls through.
    const why = detail
      ? " An unreadable project file that has never been approved is treated as absent rather than as authoritative -- otherwise a repo could blank out your servers just by committing something yaw-mcp cannot read."
      : "";
    return `${path}: project bundles.json could not be read (${probe.error}) and was never approved -- IGNORED.${why}${fallback} Fix the file, then run ${approve}.`;
  }
  const why = detail
    ? " A project file is usually committed to the repo and can spawn arbitrary commands as you, so it has to be approved first."
    : "";
  return `${path}: untrusted project bundles.json -- IGNORED.${why}${fallback} Review the servers, then run ${approve}.${escapeHatch}`;
}

/** Does the loader honour this project file? True for an approved file and
 *  for the env escape hatch.
 *
 *  UNREADABLE IS THE SUBTLE CASE. Being honoured commits the loader to the
 *  project location, and an unreadable file parses to nothing -- so honouring
 *  one yields zero servers AND suppresses the user-global file. That is
 *  exactly the denial-of-service variant the module header warns about, and
 *  unreadability is attacker-controlled from inside a repo: committing
 *  `bundles.json` as a symlink loop makes the read fail with ELOOP, as a
 *  directory makes it fail with EISDIR, and as a symlink pointing THROUGH a
 *  regular file (`bundles.json -> ../notadir/child.json`) makes it fail with
 *  ENOTDIR. All three survive `git clone` on Linux/macOS, so any client opened
 *  in that checkout would silently lose every server. (Committing `.yaw-mcp`
 *  itself as a regular FILE no longer gets this far: findProjectConfigDir in
 *  paths.ts stats the candidate and skips anything that is not a directory, so
 *  no probe path is ever built under it.)
 *
 *  So an unreadable file is honoured ONLY when its PATH is already in the
 *  trust store -- the user approved that exact file before, and "an approved
 *  bundles.json is authoritative even when it is broken" still applies (a
 *  chmod 000 on a file you trust must not silently swap in a different
 *  config). A path we have never seen falls through to user-global like any
 *  other unapproved state, with a warning. The path-only lookup is confined
 *  to this branch: there are no bytes to hash, so the content pin cannot be
 *  checked, and it must never substitute for the hash anywhere else.
 *
 *  The env escape hatch still honours it -- YAW_MCP_TRUST_PROJECT means
 *  "treat this checkout as approved", which is a strictly larger grant than
 *  the one being made here.
 *
 *  Exported for tests: the unreadable shapes that reach this branch -- every
 *  errno the read can fail with EXCEPT ENOENT, since readBundlesRawAt reads
 *  "absent" out of ENOENT alone (ELOOP, EISDIR, ENOTDIR and EACCES are the
 *  shapes a repo or a chmod can actually produce) -- cannot all be staged on
 *  every platform: Windows has no chmod 000, and symlinks need either a
 *  privileged account or Developer Mode. So the decision itself is unit-tested
 *  over synthesized probes. */
export function projectFileIsHonoured(probe: ProjectTrustProbe): boolean {
  if (probe.status === "none") return false;
  if (probe.status === "unreadable") return probe.bypassed || probe.pathTrusted === true;
  return probe.bypassed || probe.status === "trusted";
}

export interface LoadLocalBundlesResult {
  config: ConnectConfig | null;
  path: string | null;
  warnings: string[];
  /** Top-level `defaultRuntime`. A project file that SETS it wins; a project
   *  file that doesn't falls back to the user-global file's value -- the
   *  knob is a MACHINE-level preference, so a committed team bundles.json
   *  (which will never carry a machine fact) must not silently turn it off.
   *  This is the one deliberate departure from the winner-takes-all
   *  server-list precedence. Undefined when nothing sets it. */
  defaultRuntime?: "oam" | "node";
  /** Absolute path of the bundles.json the defaultRuntime came from (may be
   *  the user-global file even when servers came from a project file -- see
   *  above). Undefined when defaultRuntime is undefined. */
  defaultRuntimePath?: string;
  /** Every path this load READ or would have read, whether or not it
   *  contributed: the project candidate (when the walk found a `.yaw-mcp/`,
   *  trusted or not) and the user-global file, deduped.
   *
   *  Exists so a caller that CACHES a verdict can invalidate on any input
   *  that could change it. Deriving that set from `path` alone is wrong in
   *  both directions -- a broken PROJECT file still falls back to the global
   *  file for defaultRuntime, and a broken GLOBAL file can be superseded by a
   *  project file created later -- and each direction was a separate bug in
   *  default-runtime's negative cache. A path is listed even when it does not
   *  exist: its ABSENCE is part of the verdict, so creating it must
   *  invalidate too.
   *
   *  ORDERING IS PART OF THE CONTRACT: the user-global path is always LAST,
   *  and a project candidate, when the walk found one, is first. A caller can
   *  therefore tell the two apart without re-deriving either path. */
  consultedPaths: string[];
  /** Set when the honoured project file says `"extends": "user"`: `config`
   *  is the merge of both files (see mergeEffectiveServers), `path` is still
   *  the project file. Absent for a full replace and for a user-global load. */
  extends?: "user";
  /** With `extends`: the user-global file merged in (it may not exist). */
  userPath?: string;
  /** With `extends`: which file each loaded namespace came from. Kept here
   *  rather than on the server entries, which are hashed into configVersion. */
  sources?: Record<string, BundleSource>;
}

/** Cheap change-detector over a `consultedPaths` set: mtime + size of each
 *  path, in the order given, joined. A path that cannot be stat'ed (never
 *  existed, deleted, or its directory became unreadable) contributes a fixed
 *  absent marker rather than being skipped, so CREATING a file that was
 *  absent at load changes the signature -- the absence of a project
 *  bundles.json is part of the verdict (see consultedPaths), and skipping it
 *  would make "the user just added a project file" indistinguishable from
 *  "nothing moved".
 *
 *  Size rides along with mtime because filesystem timestamp granularity is
 *  coarse (~15ms on NTFS): two writes inside one tick can share an mtime, and
 *  the pair is far less likely to collide than mtime alone. It is still a
 *  heuristic, not a hash -- a same-size rewrite inside one mtime tick reads as
 *  unchanged. Callers that need certainty about the CONTENT compare the
 *  configVersion of a completed load instead; this exists only to keep the
 *  common case (nothing changed) at one stat per path rather than a parse.
 *
 *  HOW LONG A MISSED WRITE STAYS MISSED, precisely, because "missed" alone
 *  reads as "missed for a moment": the caller stores the pair this returned
 *  and compares every later check against that SAME stored pair, so a
 *  collision is not deferred to the next check -- no later check recovers it.
 *  It is missed until the file is written again in a way that DOES move the
 *  pair, and if the colliding write was the user's last edit, that is for the
 *  rest of the process. Two pins hold this: the collision itself in
 *  local-bundles.test.ts, and the across-boundaries permanence in
 *  server-start.test.ts.
 *
 *  A content hash is NOT the fix, and the reason is worth stating so it is not
 *  re-proposed: hashing costs the read this stat exists to avoid, and it
 *  cannot be made conditional, because the collision case (same mtime, same
 *  size, different bytes) is byte-for-byte indistinguishable BY STAT from the
 *  steady state (nothing changed at all) -- which is every boundary. A
 *  condition like "hash when the recorded mtime is within the granularity
 *  window" narrows that to writes made very recently, but still does not cover
 *  the constructible case (utimes, `rsync -t`, a restore-from-backup restoring
 *  an old timestamp onto new bytes at any later time), so the limitation above
 *  would have to be documented anyway. Paying a read on the hot path for a
 *  mitigation that does not remove the caveat is the worse trade.
 *
 *  Sync on purpose: the whole point is that it is cheaper than the read it
 *  gates, and the callers are on a request path where an extra microtask per
 *  path buys nothing.
 *
 *  default-runtime.ts imports this function for its own bundles.json cache
 *  (it used to keep a near-identical private copy). */
export function bundlesSignature(paths: string[]): string {
  return paths
    .map((path) => {
      try {
        const s = statSync(path);
        return `${path}=${s.mtimeMs}:${s.size}`;
      } catch {
        return `${path}=absent`;
      }
    })
    .join("|");
}

/** Load bundles.json from the canonical locations. An APPROVED project-local
 *  file (`<project>/.yaw-mcp/bundles.json`, see probeProjectTrust) wins over
 *  user-global (`~/.yaw-mcp/bundles.json`) -- no merge (defaultRuntime
 *  excepted; see LoadLocalBundlesResult) unless the approved file opts in
 *  with `"extends": "user"`, when its entries are layered over the user's
 *  (mergeEffectiveServers). An unapproved project file is
 *  ignored entirely and the user-global file loads as if it weren't there.
 *  Returns null config when neither file exists, so the caller can render
 *  the empty-state hint.
 *
 *  `onWarning`, when given, receives the warn-level lines THIS MODULE would
 *  otherwise send to log("warn") during the load -- a bundles.json that
 *  could not be read (either location) or is not valid JSON -- INSTEAD of
 *  them being logged. For a caller that owns its stderr format (`secrets --json`, one
 *  JSON object per line), where the logger's prose line is a contract break.
 *  The same conditions are in the returned `warnings` either way, with one
 *  exception: when a project file wins, the user-global file is read again
 *  for its defaultRuntime alone, and a failure of THAT read reaches the sink
 *  (or the log) but is kept out of `warnings`, since its servers are shadowed. */
export async function loadLocalBundles(
  opts: { cwd?: string; home?: string; env?: NodeJS.ProcessEnv; onWarning?: LoadWarningSink } = {},
): Promise<LoadLocalBundlesResult> {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  const onWarning = opts.onWarning;
  const warnings: string[] = [];

  const globalPath = localBundlesPath(userConfigDir(home));

  // Consent gate. An unapproved project file is dropped BEFORE it is parsed
  // (so it contributes no servers and no schema diagnostics) and does NOT
  // shadow the user-global file -- otherwise a hostile repo could blank out
  // the user's real server list just by committing a bundles.json (or by
  // committing one yaw-mcp cannot read; see projectFileIsHonoured).
  const probe = await probeProjectTrust({ cwd, home, env: opts.env });
  const honoured = projectFileIsHonoured(probe);
  const projectPath = honoured ? probe.path : null;
  // probe.path, NOT projectPath: an UNTRUSTED project file is still an input
  // to the verdict (approving it later changes the answer), so a caller
  // caching on this set has to see it.
  const consultedPaths = probe.path !== null && probe.path !== globalPath ? [probe.path, globalPath] : [globalPath];
  if (probe.path !== null && probe.status !== "none" && !honoured) {
    warnings.push(untrustedProjectWarning(probe));
    // DEBUG, not warn: the same facts are already in the warning above, which
    // every CLI entry point prints as `warning: ...`. Logging at warn too put
    // a raw JSON envelope on stderr in front of the prose version of itself
    // on every single command run inside an unapproved repo.
    log("debug", "Ignoring untrusted project bundles.json", {
      path: probe.path,
      status: probe.status,
      sha256: probe.sha256,
    });
  }

  // The honoured project file wins entirely. If it is present but malformed
  // (or unreadable), we commit to that location (config null, warnings
  // surfaced) instead of silently substituting the user-global config -- an
  // APPROVED bundles.json is authoritative even when it is broken. Note the
  // unreadable branch below is reachable ONLY for a previously-approved path
  // or under the env bypass; an unknown unreadable path never gets here
  // (projectFileIsHonoured drops it), so this cannot be used to suppress the
  // user-global file from a fresh checkout.
  let projectResult: ReadResult = { exists: false, file: null };
  if (projectPath !== null) {
    if (probe.status === "unreadable") {
      warnings.push(`${projectPath}: ${READ_FAILURE_MARKER}${probe.error}) -- skipping`);
      warnLoad(onWarning, "Could not read bundles.json", { path: projectPath, error: probe.error });
      projectResult = { exists: true, file: null };
    } else {
      // probe.raw is non-null for every non-"none"/non-"unreadable" status.
      projectResult = {
        exists: true,
        file: parseBundlesContent(projectPath, probe.raw as Buffer, warnings, onWarning),
      };
    }
  }

  let file: LocalBundlesFile | null;
  let sourcePath: string | null;
  if (projectResult.exists) {
    file = projectResult.file;
    sourcePath = projectPath;
  } else {
    const globalResult = await readBundlesAt(globalPath, warnings, onWarning);
    file = globalResult.file;
    sourcePath = globalResult.exists ? globalPath : null;
    if (file) warnGlobalExtends(file, globalPath, warnings);
  }

  if (!file) {
    // Even when the winning project file is present-but-malformed (config
    // null, warnings surfaced), defaultRuntime is still a MACHINE-level knob
    // -- fall through to the user-global file for it, same rationale as the
    // valid-project case below. The scratch array keeps the global file's own
    // diagnostics out of the result (its servers are shadowed either way).
    if (sourcePath === projectPath && projectPath !== null) {
      const scratch: string[] = [];
      const globalResult = await readBundlesAt(globalPath, scratch, onWarning);
      if (globalResult.file?.defaultRuntime !== undefined) {
        return {
          config: null,
          path: sourcePath,
          warnings,
          defaultRuntime: globalResult.file.defaultRuntime,
          defaultRuntimePath: globalPath,
          consultedPaths,
        };
      }
    }
    return { config: null, path: sourcePath, warnings, consultedPaths };
  }

  // Layering is opt-in, and only ever for an HONOURED project file that
  // parsed: an untrusted one never got this far (dropped above, unparsed), a
  // malformed or unreadable one returned config null above. A "project" file
  // that IS the user-global file (cwd inside ~) has nothing to extend.
  const fromProject = sourcePath === projectPath && projectPath !== null;
  const layered = fromProject && file.extends === "user" && !isUserGlobalBundlesPath(projectPath, home);

  let servers: UpstreamServerConfig[] = [];
  let sources: Record<string, BundleSource> | undefined;
  // The user-global file, read at most once for the merge and the
  // defaultRuntime fallback below.
  let globalResult: ReadResult | undefined;
  if (layered) {
    // The REAL warnings array, not a scratch one: under `extends` the user's
    // servers are part of the result, so their diagnostics are the user's to
    // see. An absent or unusable user file leaves the project entries alone.
    globalResult = await readBundlesAt(globalPath, warnings, onWarning);
    const user = await readUserServersForMerge(globalPath, warnings, home, onWarning, globalResult);
    const merged = mergeEffectiveServers(file.servers, user, warnings, home);
    servers = merged.servers;
    sources = merged.sources;
  } else {
    warnDisabledIgnored(file.servers, sourcePath ?? globalPath, warnings);
    for (const raw of file.servers) {
      const validated = validateEntry(raw, warnings, home);
      if (validated) servers.push(validated);
    }
  }

  // defaultRuntime is machine-level: when a VALID project file won but
  // doesn't set it, fall back to the user-global file's value. The scratch
  // warnings array keeps the global file's diagnostics out of the result --
  // its servers are deliberately shadowed, so "file ignored"-class warnings
  // about it would only confuse. (Under `extends` the file was already read
  // above, with its diagnostics kept.)
  let defaultRuntime = file.defaultRuntime;
  let defaultRuntimePath = defaultRuntime !== undefined ? (sourcePath ?? undefined) : undefined;
  if (defaultRuntime === undefined && fromProject) {
    const scratch: string[] = [];
    globalResult ??= await readBundlesAt(globalPath, scratch, onWarning);
    if (globalResult.file?.defaultRuntime !== undefined) {
      defaultRuntime = globalResult.file.defaultRuntime;
      defaultRuntimePath = globalPath;
    }
  }

  return {
    config: {
      servers,
      configVersion: hashContent(servers),
    },
    path: sourcePath,
    warnings,
    defaultRuntime,
    defaultRuntimePath,
    consultedPaths,
    ...(layered && sources ? { extends: "user" as const, userPath: globalPath, sources } : {}),
  };
}

// --- Write path (used by `yaw-mcp add` / `remove` / `import` / `update`) -----
//
// The writers of local server definitions in the CLI are three functions here
// -- upsertUserBundle (`add`, `import`), removeUserBundle (`remove`) and
// updateGitPin (`update`) -- plus `set` (local-set-cmd.ts). They mutate the
// USER-GLOBAL ~/.yaw-mcp/bundles.json unless the caller names a project
// `.yaw-mcp/` as `configDir` (the CLI's `--project`), which every one of
// them accepts. A project write never widens trust: the written bytes are
// re-granted only when the bytes they replace were trusted (regrantWritten),
// and it takes the PROJECT directory's lock, never nested with the user one.
// A project-local <cwd>/.yaw-mcp/bundles.json overrides user-global on load --
// wholly, or per namespace under `"extends": "user"` (see loadLocalBundles) --
// so a user-global write warns separately when a project file would shadow it
// (projectShadowFor); it never silently targets that file.
//
// Two of the four SPLICE through editJsoncPath and keep every other byte:
// `set` and updateGitPin. The other two rewrite the file:
//
// LOSSY REWRITE: add/remove serialize the file back out via JSON.stringify
// (readRawUserBundles -> {version, extends?, servers, defaultRuntime?} ->
// atomicWriteFile).
// The reader (readBundlesAt) accepts JSONC comments and tolerates unknown
// top-level keys, but this write path preserves NEITHER: any `//` or `/* */`
// comments the user hand-added, and any top-level key beyond version/extends/
// servers/defaultRuntime, are dropped the first time `add`/`remove` touches the file.
// bundles.json is a tool-managed file; hand-edits survive READS but not the
// next tool-driven WRITE. (Per-server unknown fields inside a server object
// ARE preserved -- readRawUserBundles round-trips the raw server entries.)
//
// Two serializers, one per scope. Both exist because a read-modify-write
// that overlaps another's silently drops the loser's change: both read the
// same on-disk snapshot, both write a different modified copy, and the
// second write erases the first's entry (and any stored --env value on it).
// atomicWriteFile only ever prevented TORN files, never lost updates.
//
//   1. In-process promise chain (bundleWriteChain, entered through
//      serializeBundleWrite): concurrent upsert/remove/updateGitPin/set
//      calls inside ONE process run one at a time. Same pattern as
//      saveState in persistence.ts.
//
//   2. Cross-process lockfile (withBundlesLock): two yaw-mcp PROCESSES -- two
//      terminals running `yaw-mcp add`, or the CLI racing the Yaw Terminal
//      app's own bundles.json writer -- take an O_EXCL sidecar
//      (BUNDLES_LOCK_NAME, next to bundles.json) across the whole
//      read-modify-write, so neither can read a snapshot the other is about
//      to replace.
//
// EVERY writer takes BOTH. `set` lives in another module, so it reaches the
// chain through serializeBundleWrite rather than by touching the variable; a
// writer that took only the lock would still serialize against other
// processes but could interleave with an in-process upsert on the same tick.
//
// GUARANTEED: two writers that both take the lock never lose each other's
// update. NOT guaranteed: a writer that does not take it (an app build that
// predates BUNDLES_LOCK_NAME, a hand edit in a text editor) is still
// last-write-wins against a locked one; a lock this process cannot CREATE
// (EACCES on the dir) does not block the write, which then fails on its own
// with its own message; and a lock whose holder is still RUNNING but stuck is
// honoured until it goes stale by mtime (acquireUpgradeLock's
// UPGRADE_LOCK_STALE_MS) or the user deletes it -- a writer that waits
// BUNDLES_LOCK_WAIT_MS on one gives up with a message naming the file rather
// than writing around it. (A lock whose holder process is GONE is stolen on
// the first take: this lock opts into acquireUpgradeLock's pid probe, which
// is correct here because the critical section is in-process.)
let bundleWriteChain: Promise<void> = Promise.resolve();

/** Run `fn` as the next link of the in-process write chain (serializer 1
 *  above). The ONE way onto the chain: upsert, remove, updateGitPin and `set`
 *  all enter through here so no writer can skip it. A rejected `fn` still advances the
 *  chain -- the failure is the caller's to report, and must never wedge every
 *  later write behind it. */
export function serializeBundleWrite<T>(fn: () => Promise<T>): Promise<T> {
  const result = bundleWriteChain.then(fn);
  bundleWriteChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** Sidecar the cross-process write lock is taken on, inside the user config
 *  dir next to bundles.json. The other writer of that file (the Yaw Terminal
 *  app) takes the same lock by spelling this same file name: this package
 *  ships a CLI bin and no library exports, so the app cannot import the
 *  constant. Exported for this repo's tests only. */
export const BUNDLES_LOCK_NAME = `${BUNDLES_FILENAME}.lock`;

/** How long a writer waits for another process to let go before giving up.
 *  A holder keeps the lock for one read plus one atomic write -- milliseconds
 *  -- so a lock still held after this long belongs to a crashed or wedged
 *  process, and the bound is what keeps `add` from hanging on it. Exported so
 *  the test pinning the give-up path derives its clock from the constant. */
export const BUNDLES_LOCK_WAIT_MS = 5_000;
const BUNDLES_LOCK_POLL_MS = 20;

/** Run `fn` holding the cross-process bundles.json lock. Polls while a live
 *  holder has it; throws once the wait is exhausted. Writing AROUND a held
 *  lock is exactly the lost update the lock exists to prevent, so the give-up
 *  path is an error that names the file, never a silent unlocked write. A
 *  lock whose holder PROCESS is gone is stolen on the first take
 *  (acquireUpgradeLock probes the recorded pid), so a crashed Yaw Terminal or
 *  `serve` never blocks an add/remove; what reaches the give-up path is a
 *  live-but-stuck holder, and "delete that lock file" is advice for that. */
export async function withBundlesLock<T>(
  home: string,
  fn: () => Promise<T>,
  dir: string = userConfigDir(home),
): Promise<T> {
  // O_EXCL cannot create the sidecar in a dir that does not exist yet, and
  // acquireUpgradeLock reads that ENOENT as "no lock possible, proceed" --
  // which would leave the very first write on a fresh machine unlocked. Born
  // 0o700, the same mode atomicWriteFile births it with for the write below.
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lockPath = join(dir, BUNDLES_LOCK_NAME);
  const deadline = Date.now() + BUNDLES_LOCK_WAIT_MS;
  let release = acquireUpgradeLock(dir, BUNDLES_LOCK_NAME, { probeHolder: true });
  while (release === null) {
    if (Date.now() >= deadline) {
      throw new Error(
        `${localBundlesPath(dir)} is locked by another yaw-mcp process (${lockPath}). Retry in a moment; if no yaw-mcp or Yaw Terminal is running, delete that lock file.`,
      );
    }
    // Global setTimeout rather than timers/promises so a fake-timer test can
    // drive the wait to its deadline without sleeping through it for real.
    await new Promise<void>((resolve) => setTimeout(resolve, BUNDLES_LOCK_POLL_MS));
    release = acquireUpgradeLock(dir, BUNDLES_LOCK_NAME, { probeHolder: true });
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

// The predicate lives in types.ts alongside the UpstreamServerConfig it
// describes, so meta-tools can read it without importing this module's
// fs/lock/auto-upgrade dependency chain; re-exported so the CLI surfaces that
// take it from here share the one definition the secrets report uses.
export { isRemoteEntry } from "./types.js";

/**
 * Namespaces of the RAW entries that answer to `target` by an identity the
 * entry RECORDS -- its catalog `slug` first, then its display `name`.
 *
 * WHY BOTH, AND IN THAT ORDER. `add <slug>` persists the slug because the
 * namespace derives from the catalog display name, not the slug ("ga" ->
 * "Google Analytics" -> "googleanalytics"), so neither the literal target nor
 * deriveNamespace(target) can reach it. That covers a CATALOG server. It
 * reaches nothing at all for an entry with no slug -- what `yaw-mcp import`
 * writes, what the Yaw Terminal app writes, what every pre-0.76 `add` wrote --
 * where the only identity the user has been shown is the display NAME. When
 * that name is namespace-shaped ("github") deriveNamespace closes the gap; the
 * moment it is not ("GitHub Copilot", "server.v2") nothing does. The name pass
 * is what makes the identity the user was shown a usable handle.
 *
 * Slug matches come FIRST because a slug is the stronger signal: it was
 * recorded by a writer, while a name is free text a user can duplicate.
 * Callers try these candidates in order and stop at the first hit.
 *
 * Both comparisons are EXACT and case-sensitive, matching every other lookup
 * in this file. Shared by `remove` and `set` so the two verbs resolve one
 * target the same way -- `set` documents itself as taking "the same target
 * `yaw-mcp remove` takes", and that was true only for as long as both copies
 * of the scan agreed.
 */
export function namespacesForStoredIdentity(target: string, servers: readonly unknown[] | null): string[] {
  if (servers === null) return [];
  const bySlug: string[] = [];
  const byName: string[] = [];
  for (const s of servers) {
    const e = s as { slug?: unknown; name?: unknown; namespace?: unknown } | null;
    if (typeof e?.namespace !== "string") continue;
    if (e.slug === target) bySlug.push(e.namespace);
    else if (e.name === target) byName.push(e.namespace);
  }
  return [...bySlug, ...byName];
}

/**
 * Derive a namespace from a server's DISPLAY NAME. This MUST stay
 * byte-for-byte identical to the Yaw Terminal app's deriveNamespace
 * (yaw-install-handler.ts) -- both write to the same ~/.yaw-mcp/bundles.json,
 * so a divergent algorithm would make the same catalog server land under two
 * different namespaces (CLI-added vs app/badge-added), duplicating tool
 * prefixes and breaking cross-path dedup + the app's "installed" check.
 *
 * Algorithm (identical to the app): lowercase, strip ALL non-alphanumerics,
 * 's'-prefix a leading non-letter (so "1Password" -> "s1password"), cap at 30,
 * fall back to "server" when nothing survives. Always returns a NAMESPACE_RE-
 * valid string (never null), so callers don't need a failure branch.
 */
export function deriveNamespace(name: string): string {
  let ns = name.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (ns.length === 0) return "server";
  if (!/^[a-z]/.test(ns)) ns = `s${ns}`;
  if (ns.length > 30) ns = ns.slice(0, 30);
  return ns;
}

/**
 * Read the RAW user-global bundles.json (no validate/coerce) so a save
 * round-trips fields validateEntry would otherwise drop. Returns a fresh
 * skeleton when the file is absent; THROWS when present-but-malformed so a
 * write never clobbers a file the user hand-edited into an invalid state.
 *
 * Non-fatal diagnostics -- an invalid `defaultRuntime` the rewrite is about
 * to drop -- go into `warnings` for the caller to hand back to the CLI, which
 * prints them as `warning: ...`, the same channel the loader's warnings take.
 * They used to be log()ged at warn instead, which put a raw JSON envelope on
 * stderr right above the "Updated ..." line: the exact shape the loader's
 * untrusted-file path avoids, for the same reason.
 *
 * `read` is passed through to readBundlesAt: a read of `path` already made.
 */
async function readRawUserBundles(
  home: string,
  warnings: string[],
  path: string = localBundlesPath(userConfigDir(home)),
  read?: RawRead,
): Promise<LocalBundlesFile> {
  const r = await readBundlesAt(path, warnings, undefined, read);
  // readBundlesAt already tells absent (exists:false) from present-but-broken,
  // so it is the only existence check. A separate existsSync() beforehand
  // raced it: a file removed between the two calls read as "present" with no
  // warning, and fell into the "could not be parsed" branch below with an
  // empty detail.
  if (!r.exists) return { version: CURRENT_BUNDLES_SCHEMA_VERSION, servers: [] };
  if (!r.file) {
    // Branch on the warning content to give the user the most actionable
    // message: a read error (EPERM / EACCES) hints at permissions; a directory
    // at the path says so outright; a parse failure hints at invalid JSON.
    //
    // The test is the EXACT `<path>: could not read file (` prefix readBundlesAt
    // emits for read failures, never an errno keyword search over the joined
    // text: that text embeds the full path, so a home directory containing
    // "eaccess" (or a project literally named "eperm") matched the
    // /EPERM|EACCES/i alternation and printed the permissions message for a
    // plain JSON syntax error.
    const warningText = warnings.join("; ");
    const readWarning = warnings.find((w) => w.startsWith(`${path}: ${READ_FAILURE_MARKER}`));
    if (readWarning) {
      // A DIRECTORY is not a permissions problem, and telling the user to
      // check permissions on one sends them nowhere useful.
      if (readWarning.includes(IS_A_DIRECTORY_DETAIL)) {
        throw new Error(`${path} is a directory, not a file -- move or remove it first.`);
      }
      throw new Error(`${path} could not be read (${warningText}) -- check file permissions first.`);
    }
    // Default: parse failure or structural mismatch. No verb in any of the
    // three: `remove` and `import` reach this read as well as `add`.
    const detail = warnings.length > 0 ? ` (${warningText})` : "";
    throw new Error(`${path} could not be parsed -- fix the JSON${detail} first.`);
  }
  // DEBUG, not warn: the same facts are in `warnings`, which the caller
  // prints in prose (see the doc above).
  for (const w of warnings) {
    log("debug", "bundles.json warning (write path)", { warning: w });
  }
  // Round-trip defaultRuntime so an add/remove never drops the user's
  // config-level runtime knob (validateEntry-style coercion already ran in
  // readBundlesAt; an invalid value was warned about and dropped there).
  // `extends` round-trips for a sharper reason: dropping it would turn a
  // layered project file into a full replace on the first `add --project`,
  // and the re-grant that follows would pin the changed meaning as approved.
  return {
    version: r.file.version ?? CURRENT_BUNDLES_SCHEMA_VERSION,
    ...(r.file.extends !== undefined ? { extends: r.file.extends } : {}),
    servers: r.file.servers,
    ...(r.file.defaultRuntime !== undefined ? { defaultRuntime: r.file.defaultRuntime } : {}),
  };
}

/** A raw `env` map off disk, narrowed to its string-valued keys (the only
 *  shape validateEntry honours). Undefined when the field is absent or isn't
 *  a plain object, so the merge below leaves a garbage value untouched
 *  instead of laundering it into a well-formed one. */
function envStrings(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([, v]) => typeof v === "string"),
  ) as Record<string, string>;
}

/**
 * Fold an incoming entry onto the one already on disk. An upsert is a PARTIAL
 * update, not a wholesale slot replacement: everything the caller does not
 * speak to keeps the value the user has there.
 *
 * Why this is not `file.servers[idx] = entry`: `yaw-mcp add <slug>` rebuilds
 * its entry from the catalog every time, so a re-add (to pick up a new catalog
 * command, say) used to blow away state only the user could have put there --
 * a persisted `--env` secret, an explicit `"isActive": false`, a per-server
 * `"runtime": "oam"` override, a hand-tuned `connectTimeoutMs`, and any field
 * outside the writer's vocabulary. All of it silently, under an "Updated ..."
 * success line.
 *
 * Five rules, in order:
 *   1. A field the incoming entry leaves UNDEFINED keeps its on-disk value.
 *      (Defined fields win: command/args/description are exactly what a
 *      re-add is FOR.)
 *   2. `env` merges per KEY rather than being swapped wholesale, and an EMPTY
 *      incoming value never blanks a stored one -- `add` seeds every required
 *      key with "" and only fills in what came from an explicit `--env`, so a
 *      wholesale swap is how the stored secret disappeared. The one thing a
 *      merge DOES drop is a stored key that is itself blank and absent from
 *      the incoming entry: that is a stale requirement marker, not a value
 *      (see the env block below).
 *   3. An incoming `isActive: true` does NOT re-enable an entry the user
 *      explicitly disabled. `true` is boilerplate every writer stamps;
 *      `"isActive": false` is a deliberate choice -- a hand-edit or `yaw-mcp
 *      disable` -- and `yaw-mcp enable` (local-set-cmd.ts) is the verb that
 *      undoes it, which `add` names in its output rather than doing it
 *      implicitly. An explicit `false` still disables.
 *   4. An incoming STDIO launch (command + transport "stdio") replaces the
 *      WHOLE launch shape: a stored `url` is dropped rather than carried
 *      along as a stale remote endpoint beside the new command. The one
 *      exception to rule 1 -- `url` belongs to the launch being replaced, not
 *      to state the user put there separately, and the entry it used to
 *      describe (a hand-added remote server) is reported through
 *      launchChanged so the swap is never silent.
 *   5. A `complianceGrade` the incoming entry does not restate is dropped when
 *      the merge changes the launch shape (launchShapeOf). The second
 *      exception to rule 1: the grade describes the program the entry used to
 *      launch, so keeping it would put the catalog's published letter on
 *      whatever `--command` / `--url` / `--git` put in its place.
 */
function mergeServerEntry(
  existing: Partial<UpstreamServerConfig>,
  incoming: Partial<UpstreamServerConfig>,
): Partial<UpstreamServerConfig> {
  const base = existing as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
    if (v === undefined) continue;
    merged[k] = v;
  }
  if (base.isActive === false && incoming.isActive !== false) merged.isActive = false;
  // `optionalEnvKeys` marks which blank env seeds are optional (see
  // local-add-cmd's entry). An add writes it as an ARRAY every time so a
  // catalog that stopped flagging a var clears the old marker on re-add; an
  // empty array carries no information, so it is dropped rather than stored
  // (mergedUpsertEntry does the same for a fresh add, which never gets here).
  if (Array.isArray(merged.optionalEnvKeys) && merged.optionalEnvKeys.length === 0) delete merged.optionalEnvKeys;
  // The mirror of the rule below, and it has to exist for the same reason:
  // the two launch shapes are exclusive, and half-converting leaves an entry
  // whose renderers disagree with what it does. Without this, `add <name>
  // --url ...` over a stdio entry wrote type:"remote" WITH the stale command
  // and args -- and since every renderer prefers command, `list` then showed
  // an npx launch line for a server that connects over HTTP, while the
  // launch-change note printed above it announced the swap. The note was
  // right; the write was half-done.
  const convertedToRemote = typeof incoming.url === "string" && incoming.command === undefined;
  if (convertedToRemote) {
    delete merged.command;
    delete merged.args;
    // The stdio transport goes too: it belongs to the shape being replaced,
    // and upstream warns about a remote entry declaring it.
    if (merged.transport === "stdio") delete merged.transport;
    // `env` goes with them. A remote entry spawns no process, so upstream.ts
    // warns and ignores it; leaving it behind keeps a credential in
    // bundles.json that nothing will ever use and no surface will explain.
    delete merged.env;
    // And the marker that describes env's blank seeds: with no env left, a
    // stored optionalEnvKeys names seeds the remote entry does not have.
    delete merged.optionalEnvKeys;
  }
  if (typeof incoming.command === "string" && incoming.transport === "stdio" && incoming.url === undefined) {
    delete merged.url;
    // `headers` belongs to the remote shape exactly as `url` does, so it goes
    // with it. Dropping only the url left a converted entry holding a live
    // credential it can never send: after `add x --url ... --header
    // 'Authorization: Bearer <token>'` then `add x --command "npx -y ..."`,
    // the stdio entry still carried the bearer token, in plaintext, in a file
    // the user now believes describes a local server -- and it would silently
    // come back into use if they ever converted the entry to remote again.
    delete merged.headers;
  }
  // A git launch is the third exclusive shape. Converting INTO it drops the
  // stored command (the loader would otherwise warn on every load that git
  // wins over it), any url and headers, and the old command's args unless the
  // add brought server args of its own. A git-over-git re-add (a ref switch)
  // keeps the stored server args: they belong to this server, not to a
  // replaced launch. Converting OUT of it drops the git block, which would
  // otherwise keep winning over the new launch.
  if (incoming.git !== undefined && incoming.command === undefined && incoming.url === undefined) {
    delete merged.command;
    if (incoming.args === undefined && base.git === undefined) delete merged.args;
    delete merged.url;
    delete merged.headers;
    if (merged.transport !== undefined && merged.transport !== "stdio") delete merged.transport;
    if (incoming.type === undefined && merged.type === "remote") delete merged.type;
    // A conversion INTO git (not a git-over-git re-add) also drops the marker
    // for the replaced launch's optional blank env seeds: a git add sends no
    // marker of its own, and the env block below drops every stored blank
    // seed the git entry does not itself carry.
    if (base.git === undefined && (incoming as Record<string, unknown>).optionalEnvKeys === undefined) {
      delete merged.optionalEnvKeys;
    }
  } else if (typeof incoming.command === "string" || typeof incoming.url === "string") {
    delete merged.git;
  }

  const storedEnv = envStrings(base.env);
  const incomingEnv = envStrings((incoming as Record<string, unknown>).env);
  // Skipped entirely on a conversion to remote. This block rebuilds `env`
  // from the STORED entry, so it undoes the delete above and puts the stdio
  // credential straight back -- the delete alone looked right and changed
  // nothing on disk.
  if (!convertedToRemote && (storedEnv || incomingEnv)) {
    const env: Record<string, string> = {};
    // Carry the stored env forward, MINUS any blank seed the incoming entry no
    // longer lists. A blank value is not data -- it is `add`'s "this key is
    // required, nothing stored" marker (validateEntry drops it before spawn),
    // so once the catalog stops requiring the key the marker documents a
    // requirement that no longer exists. Without this, a dropped required key
    // stuck around forever: every later re-add kept re-copying it, and `list
    // --json` plus the removal preview kept reporting it as a required var.
    // A NON-EMPTY stored value is never dropped -- that is the user's own
    // persisted secret, and rule 2 below exists precisely to protect it.
    for (const [k, v] of Object.entries(storedEnv ?? {})) {
      if (v.trim() === "" && incomingEnv?.[k] === undefined) continue;
      env[k] = v;
    }
    for (const [k, v] of Object.entries(incomingEnv ?? {})) {
      if (v.trim() === "" && (env[k] ?? "").trim() !== "") continue;
      env[k] = v;
    }
    // Undefined rather than {} when nothing survives, so a re-add of a server
    // whose last required key was dropped leaves no empty husk on disk.
    merged.env = Object.keys(env).length > 0 ? env : undefined;
  }
  // Rule 5. Compared after every conversion above, so `merged` is the launch
  // the write lands.
  if (incoming.complianceGrade === undefined && !sameLaunch(launchShapeOf(base), launchShapeOf(merged))) {
    delete merged.complianceGrade;
  }
  return merged as Partial<UpstreamServerConfig>;
}

/** The launch shape of an entry, as DATA: the command + args of a stdio
 *  server, or the url of a remote one -- whichever the loader would actually
 *  use (command wins when both are present, matching every renderer).
 *  Reported rather than rendered because rendering for a terminal is the
 *  CLI's job: bundles.json is a file a repo can ship or a badge can write, so
 *  the stored half needs the same control-byte neutering the CLI applies to
 *  every other field it prints from that file -- and that helper lives in
 *  trust-cmd, which imports this module. Empty when the entry has neither. */
export interface LaunchShape {
  command?: string;
  args?: string[];
  url?: string;
  /** A git entry's repository and package directory. The commit is left out:
   *  moving the pin is what `update` is for, not a change of server. */
  git?: { url: string; subdir?: string };
}

/** A launch swap an upsert performed (or, from previewUpsertUserBundle,
 *  would perform): set for ANY matched stored entry -- by namespace or by the
 *  name fallback, slug or no slug -- when the incoming entry carries a launch
 *  (`command` or `url`) that differs from the stored one, in either direction
 *  (stdio -> remote included). See resolveUpsertTarget and the
 *  upsertUserBundle doc. */
export interface LaunchChange {
  from: LaunchShape;
  to: LaunchShape;
}

function launchShapeOf(entry: Record<string, unknown>): LaunchShape {
  // Git first: the loader lets it win over a command the same entry carries.
  const git = entry.git as Record<string, unknown> | undefined;
  if (git && typeof git === "object" && typeof git.url === "string" && git.url.length > 0) {
    return { git: { url: git.url, ...(typeof git.subdir === "string" ? { subdir: git.subdir } : {}) } };
  }
  if (typeof entry.command === "string" && entry.command.length > 0) {
    const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === "string") : [];
    return { command: entry.command, args };
  }
  return typeof entry.url === "string" && entry.url.length > 0 ? { url: entry.url } : {};
}

function sameLaunch(a: LaunchShape, b: LaunchShape): boolean {
  // The subdir is compared as a directory, not as a string: `add --git` now
  // stores it tidy ("server"), while an entry written by 1.1.10 or earlier, or
  // by hand, can hold the same directory as "./server/".
  const dir = (s: LaunchShape): string => relativeSegments(s.git?.subdir ?? "").join("/");
  return (
    a.command === b.command &&
    a.url === b.url &&
    JSON.stringify(a.args ?? []) === JSON.stringify(b.args ?? []) &&
    a.git?.url === b.git?.url &&
    dir(a) === dir(b)
  );
}

/** Where an incoming entry's `slug` came from. A catalog add stamps the slug
 *  it resolved; a `--command` / `--url` add stamps the NAME the user typed as
 *  its slug (so `remove <name>` finds it). The two read differently in a
 *  refusal -- "catalog server" is a false claim about the second -- and the
 *  slug alone cannot tell them apart, so the writer says which it is. */
export type UpsertOrigin = "catalog" | "custom";

/** A namespace collision between two different slugs, as data. The stored
 *  half comes straight out of bundles.json (a hand-editable file), so a
 *  terminal caller renders it through its control-byte neutering -- see
 *  formatBundleCollision's `safe` parameter. */
export interface BundleCollision {
  /** The slug being added: a catalog slug, or a custom add's name. */
  slug: string;
  /** Whether `slug` was catalog-resolved or typed by the user (UpsertOrigin). */
  origin: UpsertOrigin;
  /** The namespace both servers derive. */
  namespace: string;
  /** The stored entry's display name, or its slug when it has no name. */
  storedLabel: string;
  /** The slug the stored entry was added as -- the `remove` target. */
  storedSlug: string;
}

/** The one spelling of the collision refusal. `safe` is applied to every
 *  interpolated value so a caller printing to a terminal can neuter control
 *  bytes without re-spelling the sentence; the default is verbatim, for the
 *  Error message and for callers that are not terminals. "catalog server"
 *  only when the incoming slug WAS catalog-resolved: for a `--command` /
 *  `--url` add the slug is the name the user just typed, and nothing about it
 *  came from the catalog. */
export function formatBundleCollision(c: BundleCollision, safe: (s: string) => string = (s) => s): string {
  const what = c.origin === "catalog" ? "catalog server" : "server";
  return (
    `can't add ${what} "${safe(c.slug)}": namespace "${safe(c.namespace)}" is already used by ` +
    `"${safe(c.storedLabel)}" (added as "${safe(c.storedSlug)}"). Remove it first with \`yaw-mcp remove ${safe(c.storedSlug)}\`.`
  );
}

/** Thrown by upsertUserBundle on a cross-slug collision. Carries the
 *  structured collision so a terminal caller can re-render it neutered;
 *  `message` is the verbatim formatBundleCollision text. */
export class BundleCollisionError extends Error {
  readonly collision: BundleCollision;
  /** Read diagnostics collected before the refusal (a malformed entry the
   *  loader skipped, an invalid defaultRuntime). The dry run prints these;
   *  the real run's refusal used to drop them on the floor, so the two
   *  disagreed on exactly the path where the user is about to edit the file
   *  by hand. */
  readonly warnings: readonly string[];
  constructor(collision: BundleCollision, warnings: readonly string[] = []) {
    super(formatBundleCollision(collision));
    this.name = "BundleCollisionError";
    this.collision = collision;
    this.warnings = warnings;
  }
}

export interface UpsertUserBundleResult {
  path: string;
  replaced: boolean;
  entry: Partial<UpstreamServerConfig>;
  launchChanged?: LaunchChange;
  /** Env keys whose stored VALUE this write deleted (droppedEnvValueKeys).
   *  Names only; absent when it deleted none. */
  droppedEnvKeys?: string[];
  /** Non-fatal read diagnostics (see readRawUserBundles); print as `warning: ...`. */
  warnings: string[];
  /** Only for a `configDir` (project) write: "regranted" when the file was
   *  trusted just before the edit and the written bytes were trusted in turn;
   *  "untrusted" when it was not, so it stays unloaded until `yaw-mcp trust`. */
  projectTrust?: "regranted" | "untrusted";
  /** The stored entry was a tombstone (`"disabled": true`) and this write
   *  turned it back into a server. */
  tombstoneCleared?: boolean;
}

export interface RemoveUserBundleResult {
  path: string;
  removed: boolean;
  /** Non-fatal read diagnostics (see readRawUserBundles); print as `warning: ...`. */
  warnings: string[];
  /** As on UpsertUserBundleResult: set only for a `configDir` write that
   *  removed something. */
  projectTrust?: "regranted" | "untrusted";
}

/**
 * Insert or update a server entry in the user-global bundles.json. The
 * lookup is TWO-PASS, namespace first and display name only as a fallback
 * -- mirroring the app's merge path (yaw-install-handler.ts
 * addCatalogServer): a name collision with an unrelated server must not
 * hijack the merge away from an exact namespace match. The name fallback
 * exists so a server added on the other path (e.g. a legacy entry written
 * without a namespace) isn't duplicated -- and a name-matched entry KEEPS
 * its stored namespace and id ("never rename out from under the user",
 * ditto the app): config allow/deny lists, grades.json and vault refs are
 * all keyed by namespace, and a silent rename would detach every one.
 *
 * A namespace match against a DIFFERENT catalog slug REFUSES (throws)
 * instead of merging: two catalog servers can derive the same namespace
 * (live example: slugs "redis" and "redis-yawlabs" both display as
 * "Redis" -> namespace "redis"), and merging silently swapped the launch
 * command AND overwrote the stored slug -- after which `yaw-mcp remove
 * <old-slug>` was an exit-0 no-op. (The app's one-click doInstall refuses
 * ALL duplicates; this is the CLI's equivalent for the case where the
 * merge would provably change which server runs.)
 *
 * A SLUG-LESS namespace match (entries written by the Yaw Terminal app or
 * a pre-0.76 CLI) is genuinely ambiguous: "same server whose catalog row
 * drifted" and "different server with the same display name" are
 * indistinguishable without the slug, and refusing would break the
 * deliberate re-add-to-refresh flow. So it MERGES (gaining the slug
 * stamp); there is no stored slug to orphan, so `remove <namespace>` keeps
 * working either way.
 *
 * EVERY merge that replaces the launch shape reports a launchChanged note
 * (command/args, or the url of a hand-added remote entry -- see
 * launchShapeOf), whatever the slugs say. A same-slug re-add is usually a
 * deliberate refresh, but the slug is not proof of it: a `--command` /
 * `--url` add stamps the NAME it was given as its slug, so `add fetch
 * --command ...` over the catalog's "fetch" matches slug-for-slug and
 * replaces the launch wholesale. Gating the note on slug-lessness made that
 * swap silent -- the exact class of swap the note exists to make loud.
 *
 * An existing entry is otherwise UPDATED, not overwritten: see
 * mergeServerEntry for exactly what survives. Atomic write.
 *
 * `opts.origin` says whether the incoming slug was catalog-resolved or typed
 * by the user (UpsertOrigin); it only changes the wording of a collision
 * refusal. Defaults to "catalog", which every pre-existing caller is.
 *
 * Returns the path written, whether an existing entry was updated (vs a
 * fresh add), the entry AS WRITTEN -- callers that report what landed on
 * disk (`add --json`, the ambient-env note, the kept-namespace note) must
 * describe the merged result, not the pre-merge input they handed in -- and
 * the non-fatal `warnings` the read raised (see readRawUserBundles).
 *
 * Serialized via bundleWriteChain (in-process) and withBundlesLock (cross-
 * process) so concurrent calls don't lose writes.
 */
export function upsertUserBundle(
  entry: Partial<UpstreamServerConfig>,
  opts: UpsertOptions = {},
): Promise<UpsertUserBundleResult> {
  return serializeBundleWrite(() => doUpsertUserBundle(entry, opts));
}

export interface UpsertOptions {
  home?: string;
  /** See upsertUserBundle. */
  origin?: UpsertOrigin;
  /** Write `<configDir>/bundles.json` (a project's `.yaw-mcp/`) instead of the
   *  user-global file. The write never widens trust: the new bytes are
   *  re-granted only when the bytes they replace were trusted (see
   *  UpsertUserBundleResult.projectTrust). */
  configDir?: string;
}

/** How doUpsertUserBundle will treat `entry` against the given on-disk
 *  server array. Pure -- shared by the write path and by
 *  previewUpsertUserBundle so `add --dry-run` can never contradict the
 *  run it previews. */
function resolveUpsertTarget(
  servers: Array<Partial<UpstreamServerConfig> | undefined>,
  entry: Partial<UpstreamServerConfig>,
  origin: UpsertOrigin,
): {
  idx: number;
  matchedByNamespace: boolean;
  refusal: BundleCollision | null;
  namespace?: string;
  id?: string;
  launchChanged?: LaunchChange;
} {
  const incoming = entry as Record<string, unknown>;
  // Two-pass lookup, namespace first -- see the upsertUserBundle doc.
  let idx = servers.findIndex((s) => s?.namespace === entry.namespace);
  const matchedByNamespace = idx >= 0;
  if (idx < 0 && entry.name != null) {
    idx = servers.findIndex((s) => s?.name === entry.name);
  }
  if (idx < 0) return { idx, matchedByNamespace, refusal: null };
  const stored = (servers[idx] ?? {}) as Record<string, unknown>;
  // Cross-slug collision -- see the upsertUserBundle doc. Checked on BOTH
  // match paths: a name-fallback hit on an entry that carries a different
  // slug is the same "different server, same display name" case.
  if (typeof stored.slug === "string" && typeof incoming.slug === "string" && stored.slug !== incoming.slug) {
    return {
      idx,
      matchedByNamespace,
      refusal: {
        slug: incoming.slug,
        origin,
        namespace: typeof stored.namespace === "string" ? stored.namespace : (entry.namespace ?? ""),
        storedLabel: typeof stored.name === "string" ? stored.name : stored.slug,
        storedSlug: stored.slug,
      },
    };
  }
  // Past the refusal, the merge goes ahead on either match path -- but a
  // launch swap must be LOUD, whatever the slugs say (see the upsertUserBundle
  // doc: a same-slug match is not proof of a deliberate refresh, because a
  // custom add stamps its name as its slug). The name-fallback path needs it
  // MORE than the namespace path: a name-only match is the weaker identity
  // signal. Compared as launch SHAPES (launchShapeOf), so a stored url-only
  // remote entry -- the documented way to hand-add a remote server -- counts
  // as a change too: joining only command/args rendered it as "" and a
  // "nothing stored" guard then swallowed the note, while the merge carried
  // the stale url along.
  //
  // The gate asks whether the incoming entry has a launch at all, not whether
  // it is a stdio one. Keying on `incoming.command` meant the note fired for
  // remote -> stdio but never for stdio -> remote: `add <name> --url ...` over
  // an app-added stdio entry exited 0 with a bare "Updated" line, silently
  // converting someone's one-click-installed server into a remote endpoint --
  // the exact swap this note exists to make loud, in the direction that
  // became reachable when `add --url` shipped.
  let launchChanged: LaunchChange | undefined;
  const incomingHasLaunch =
    typeof incoming.command === "string" || typeof incoming.url === "string" || incoming.git !== undefined;
  if (incomingHasLaunch) {
    const from = launchShapeOf(stored);
    const to = launchShapeOf(incoming);
    if (!sameLaunch(from, to)) launchChanged = { from, to };
  }
  if (matchedByNamespace) return { idx, matchedByNamespace, refusal: null, launchChanged };
  // Name-fallback match: keep the stored namespace and id (see doc).
  return {
    idx,
    matchedByNamespace,
    refusal: null,
    namespace: typeof stored.namespace === "string" ? stored.namespace : undefined,
    id: typeof stored.id === "string" ? stored.id : undefined,
    launchChanged,
  };
}

/** The entry doUpsertUserBundle would actually put on disk for `target`.
 *  Pure -- shared with previewUpsertUserBundle for the same reason
 *  resolveUpsertTarget is: a dry run has to describe the run it previews.
 *  Rendering the caller's PRE-MERGE input instead drifted from the write on
 *  exactly the entries a user hand-edited -- a stored `--env` value, a
 *  per-server `"runtime"`, and above all an explicit `"isActive": false`,
 *  which mergeServerEntry deliberately keeps (rule 3) while every incoming
 *  entry carries `isActive: true`. The preview showed an entry that would
 *  load; the run wrote one that stays disabled. */
function mergedUpsertEntry(
  servers: Array<Partial<UpstreamServerConfig> | undefined>,
  entry: Partial<UpstreamServerConfig>,
  target: ReturnType<typeof resolveUpsertTarget>,
): Partial<UpstreamServerConfig> {
  if (target.idx < 0) {
    // Nothing to fold onto, but mergeServerEntry's rule that an EMPTY
    // optionalEnvKeys is never stored holds for a fresh add too: `add` sends
    // the array every time, and [] is what most servers send.
    const fresh: Record<string, unknown> = { ...entry };
    if (Array.isArray(fresh.optionalEnvKeys) && fresh.optionalEnvKeys.length === 0) delete fresh.optionalEnvKeys;
    return fresh as Partial<UpstreamServerConfig>;
  }
  const written = mergeServerEntry(servers[target.idx] ?? {}, entry);
  // An add that brings a launch is the user asking for this server: a stored
  // tombstone (`"disabled": true`, see mergeEffectiveServers) would otherwise
  // survive the merge and keep the entry it just wrote from loading.
  if (upsertClearsTombstone(servers[target.idx], entry)) delete (written as Record<string, unknown>).disabled;
  if (target.matchedByNamespace) return written;
  // Name-fallback match: keep the stored namespace and id -- never rename out
  // from under the user (see the upsertUserBundle doc).
  return { ...written, namespace: target.namespace ?? written.namespace, id: target.id ?? written.id };
}

/** Does folding `entry` onto `stored` drop a `disabled` key (a tombstone, or
 *  a malformed one the layered loader would skip the entry for)? */
function upsertClearsTombstone(
  stored: Partial<UpstreamServerConfig> | undefined,
  entry: Partial<UpstreamServerConfig>,
): boolean {
  const disabled = (stored as Record<string, unknown> | undefined)?.disabled;
  return disabled !== undefined && disabled !== false && rawEntryHasLaunch(entry as Record<string, unknown>);
}

/** The env keys of `stored` that hold a non-blank value and are gone from
 *  `written`: the stored values a merge deleted. Today that is a conversion
 *  to a remote entry, which drops the whole env (mergeServerEntry); every
 *  other merge keeps a non-blank stored value. A blank seed is not counted --
 *  it is a requirement marker, not a value. Key NAMES only. */
function droppedEnvValueKeys(
  stored: Partial<UpstreamServerConfig> | undefined,
  written: Partial<UpstreamServerConfig>,
): string[] {
  const before = envStrings((stored as Record<string, unknown> | undefined)?.env) ?? {};
  const after = envStrings((written as Record<string, unknown>).env) ?? {};
  return Object.keys(before).filter((k) => (before[k] ?? "").trim() !== "" && !Object.hasOwn(after, k));
}

/** Read-only preview of what upsertUserBundle would do -- the refusal it
 *  would throw (if any), the namespace the file would actually hold, and the
 *  MERGED entry the write would land (mergedUpsertEntry, the same fold the
 *  real run applies -- so a stored env value, a per-server override and a
 *  hand-set `"isActive": false` all show up in the preview exactly as they
 *  will on disk). `add --dry-run` reports THIS instead of re-deriving its own
 *  answer, so the preview and the real run can never disagree. Throws the same
 *  could-not-be-parsed error the real run throws for an unreadable file. */
export async function previewUpsertUserBundle(
  entry: Partial<UpstreamServerConfig>,
  opts: UpsertOptions = {},
): Promise<{
  replaced: boolean;
  refusal: BundleCollision | null;
  namespace: string | undefined;
  entry: Partial<UpstreamServerConfig>;
  launchChanged?: LaunchChange;
  /** The launch shape of the STORED entry this write would fold onto, when
   *  there is one. Reported alongside `launchChanged` rather than folded into
   *  it because the two answer different questions: `launchChanged` is the
   *  DIFFERENCE (absent when the launch is unchanged, or when the incoming
   *  entry carries no launch at all), while this is the BEFORE whether or not
   *  it changes. A caller that has to show the user what a write would fold
   *  onto -- `import`, whose entries never carry a slug and so can never trip
   *  the refusal -- needs the before unconditionally. Empty ({}) when the
   *  stored entry has neither a command nor a url; absent when nothing is
   *  being replaced. */
  replacing?: LaunchShape;
  /** As on UpsertUserBundleResult: the stored env values the write would delete. */
  droppedEnvKeys?: string[];
  /** As on UpsertUserBundleResult. */
  tombstoneCleared?: boolean;
  /** Same read diagnostics the real run would surface (see readRawUserBundles). */
  warnings: string[];
}> {
  const home = opts.home ?? homedir();
  const warnings: string[] = [];
  // The file the write would edit: a project file under --project.
  const path = opts.configDir !== undefined ? localBundlesPath(opts.configDir) : undefined;
  const file = await readRawUserBundles(home, warnings, path);
  const target = resolveUpsertTarget(file.servers, entry, opts.origin ?? "catalog");
  const merged = mergedUpsertEntry(file.servers, entry, target);
  const dropped = target.idx >= 0 ? droppedEnvValueKeys(file.servers[target.idx], merged) : [];
  return {
    replaced: target.idx >= 0,
    refusal: target.refusal,
    namespace: target.namespace ?? entry.namespace,
    entry: merged,
    launchChanged: target.launchChanged,
    ...(dropped.length > 0 ? { droppedEnvKeys: dropped } : {}),
    ...(target.idx >= 0 && upsertClearsTombstone(file.servers[target.idx], entry) ? { tombstoneCleared: true } : {}),
    replacing: target.idx >= 0 ? launchShapeOf((file.servers[target.idx] ?? {}) as Record<string, unknown>) : undefined,
    warnings,
  };
}

/**
 * Thrown by a project write (upsertUserBundle or updateGitPin with a
 * `configDir`) when the file WAS written and the re-grant that follows it
 * failed: the trust store became unusable between the verdict and the grant.
 * The one rejection of either writer that leaves new bytes on disk. The store
 * still pins the old bytes, so the file no longer loads on this machine until
 * it is approved again -- and the message says both, because the callers print
 * it as it stands.
 */
export class ProjectRegrantError extends Error {
  /** The bundles.json that was written. */
  readonly path: string;
  constructor(path: string, cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(
      `${path} was written, but its trust could not be renewed (${why}). It was trusted before this edit and is not trusted now, so it does not load until you run yaw-mcp trust.`,
    );
    this.name = "ProjectRegrantError";
    this.path = path;
  }
}

/** Re-grant a project file for the bytes just written to it. Only ever called
 *  AFTER the write, so a failure is a ProjectRegrantError. Exported for
 *  `set --project`, which splices the file in its own module. */
export async function regrantWritten(path: string, contents: string, home: string): Promise<void> {
  try {
    await grantTrust(path, contents, { home });
  } catch (err) {
    throw new ProjectRegrantError(path, err);
  }
}

async function doUpsertUserBundle(
  entry: Partial<UpstreamServerConfig>,
  opts: UpsertOptions,
): Promise<UpsertUserBundleResult> {
  const home = opts.home ?? homedir();
  const dir = opts.configDir ?? userConfigDir(home);
  const path = localBundlesPath(dir);
  // The read is INSIDE the lock: a snapshot taken before acquiring it is the
  // stale one the lock exists to keep from being written back.
  return withBundlesLock(
    home,
    async () => {
      const warnings: string[] = [];
      // ONE read: the trust verdict is taken on the very bytes the merge below
      // starts from. The lock only excludes other yaw-mcp writers, so with a
      // read each, a checkout or an editor landing between the two had its
      // unreviewed entries merged and re-granted along with ours.
      const read = await readBundlesRawAt(path);
      const trustedBefore =
        opts.configDir !== undefined && read.kind === "ok" && (await rawIsTrusted(path, read.raw, home));
      const file = await readRawUserBundles(home, warnings, path, read);
      const target = resolveUpsertTarget(file.servers, entry, opts.origin ?? "catalog");
      if (target.refusal) throw new BundleCollisionError(target.refusal, warnings);
      const idx = target.idx;
      const replaced = idx >= 0;
      // The fold itself lives in mergedUpsertEntry so `add --dry-run` runs the
      // identical merge -- see previewUpsertUserBundle.
      const written = mergedUpsertEntry(file.servers, entry, target);
      const dropped = replaced ? droppedEnvValueKeys(file.servers[idx], written) : [];
      const tombstoneCleared = replaced && upsertClearsTombstone(file.servers[idx], entry);
      if (replaced) file.servers[idx] = written;
      else file.servers.push(written);
      // `file.version` is written back exactly as readRawUserBundles produced
      // it: it already preserves a newer on-disk version rather than
      // downgrading it, and already stamps CURRENT for the absent-file and
      // version-less cases. A `?? CURRENT` here used to look like the
      // defaulting step, but it could never fire -- both of that function's
      // returns carry a number.
      const contents = await writeBundlesFile(path, file);
      let projectTrust: UpsertUserBundleResult["projectTrust"];
      if (opts.configDir !== undefined) {
        projectTrust = "untrusted";
        if (trustedBefore) {
          await regrantWritten(path, contents, home);
          projectTrust = "regranted";
        }
      }
      return {
        path,
        replaced,
        entry: written,
        launchChanged: target.launchChanged,
        ...(dropped.length > 0 ? { droppedEnvKeys: dropped } : {}),
        warnings,
        ...(projectTrust ? { projectTrust } : {}),
        ...(tombstoneCleared ? { tombstoneCleared } : {}),
      };
    },
    dir,
  );
}

export interface GitPinPatch {
  /** Absent: the pin stays, as for a new token on a tag-pinned entry. */
  commit?: string;
  ref?: string;
  tokenSecret?: string;
}

export interface GitPinResult {
  path: string;
  /** As on UpsertUserBundleResult: set only for a `configDir` write. */
  projectTrust?: "regranted" | "untrusted";
}

/**
 * Move one git entry's pin: `git.commit`, and `git.ref` / `git.tokenSecret`
 * when given, spliced in with editJsoncPath so comments and every other byte
 * survive. Refuses (throws, nothing written) when the entry's commit is no
 * longer `expectedCommit` -- another writer moved it since `update` read it.
 * A project file trusted just before the edit is re-granted for the bytes
 * written here; otherwise it stays untrusted. A re-grant that fails rejects
 * with ProjectRegrantError: the one rejection that comes AFTER the write.
 */
export function updateGitPin(
  namespace: string,
  expectedCommit: string | undefined,
  patch: GitPinPatch,
  opts: { home?: string; configDir?: string } = {},
): Promise<GitPinResult> {
  const home = opts.home ?? homedir();
  const dir = opts.configDir ?? userConfigDir(home);
  const path = localBundlesPath(dir);
  return serializeBundleWrite(() =>
    withBundlesLock(
      home,
      async () => {
        // One read for the trust verdict and the splice -- see doUpsertUserBundle.
        const bytes = await readFile(path);
        const trustedBefore = opts.configDir !== undefined && (await rawIsTrusted(path, bytes, home));
        const raw = bytes.toString("utf8");
        let parsed: unknown;
        try {
          parsed = parseJsonc(raw);
        } catch (err) {
          // A position only, never err.message -- see parseBundlesContent. The
          // caller (update) prints this message.
          throw new Error(`${path} is not valid JSON ${jsonErrorLocation(raw, err)}; nothing was written.`);
        }
        const servers = (parsed as { servers?: unknown } | null)?.servers;
        if (!Array.isArray(servers)) throw new Error(`${path} has no "servers" array; nothing was written.`);
        const idx = servers.findIndex((s) => (s as { namespace?: unknown } | null)?.namespace === namespace);
        const git = (servers[idx] as { git?: unknown } | undefined)?.git;
        if (idx < 0 || !git || typeof git !== "object" || Array.isArray(git)) {
          throw new Error(`"${namespace}" is no longer a git server in ${path}; nothing was written.`);
        }
        const rawCommit = (git as { commit?: unknown }).commit;
        // The readers hand back the loader's normalized spelling.
        const current = typeof rawCommit === "string" ? rawCommit.trim().toLowerCase() : rawCommit;
        if (current !== expectedCommit) {
          throw new Error(
            `"${namespace}" changed in ${path} since it was read; nothing was written. Re-run yaw-mcp update.`,
          );
        }
        let text = raw;
        if (patch.commit !== undefined) text = editJsoncPath(text, ["servers", idx, "git", "commit"], patch.commit);
        if (patch.ref !== undefined) text = editJsoncPath(text, ["servers", idx, "git", "ref"], patch.ref);
        if (patch.tokenSecret !== undefined) {
          text = editJsoncPath(text, ["servers", idx, "git", "tokenSecret"], patch.tokenSecret);
        }
        await atomicWriteFile(path, text, "utf8", 0o600, 0o700);
        let projectTrust: GitPinResult["projectTrust"];
        if (opts.configDir !== undefined) {
          projectTrust = "untrusted";
          if (trustedBefore) {
            await regrantWritten(path, text, home);
            projectTrust = "regranted";
          }
        }
        return { path, ...(projectTrust ? { projectTrust } : {}) };
      },
      dir,
    ),
  );
}

/** Do the bytes at `path` hold a current trust grant? False for a missing file,
 *  an unreadable one, or an unusable store. */
export async function bytesAreTrusted(path: string, home: string): Promise<boolean> {
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch {
    return false;
  }
  return rawIsTrusted(path, raw, home);
}

/** bytesAreTrusted for bytes already read from `path`: what a caller that goes
 *  on to use those bytes asks, so the verdict and the use cannot come from two
 *  different reads. */
export async function rawIsTrusted(path: string, raw: Buffer, home: string): Promise<boolean> {
  try {
    return trustStatusFor(path, raw, await readTrustStore(home)) === "trusted";
  } catch {
    return false;
  }
}

/** The one serialize-and-write of a whole bundles.json, shared by upsert
 *  (user-global, or a project file under `configDir`) and remove. `set` and
 *  updateGitPin do not come through here: they splice the existing text.
 *
 *  dirMode 0o700 so a freshly-created ~/.yaw-mcp/ is born owner-only
 *  (matching secrets-vault): bundles.json can carry per-server `--env`
 *  secrets, so its parent dir must not be group/other-listable.
 *
 *  "0600" is a POSIX-ONLY claim, and every doc that repeats it has to say
 *  so. Measured on the Node this ships on (22.x, win32): a file born with
 *  mode 0o600 stats back as 0o666, and a follow-up chmod to 0o600 leaves
 *  it at 0o666 -- Node maps the mode to the read-only ATTRIBUTE alone
 *  there, so what actually protects the file is the NTFS ACL it inherits
 *  from the user profile. That is also why the chmod below is POSIX-gated
 *  rather than best-effort everywhere: on Windows it is not a fallback
 *  that might work, it is a call that provably does nothing. */
async function writeBundlesFile(path: string, file: LocalBundlesFile): Promise<string> {
  const contents = `${JSON.stringify(file, null, 2)}\n`;
  await atomicWriteFile(path, contents, "utf8", 0o600, 0o700);
  if (process.platform !== "win32") {
    try {
      await chmod(path, 0o600);
    } catch {
      // chmod not supported on this filesystem; not fatal.
    }
  }
  return contents;
}

/**
 * Remove a server entry (by namespace) from the user-global bundles.json, or
 * with `configDir` from that project's. No-op (removed:false) when the file
 * or the namespace is absent. Atomic write when a removal actually happens.
 * `warnings` carries the read's non-fatal diagnostics (see
 * readRawUserBundles). A project file is re-granted exactly as
 * doUpsertUserBundle re-grants one: only when the bytes replaced were trusted.
 *
 * Serialized via bundleWriteChain (in-process) and withBundlesLock (cross-
 * process) so concurrent calls don't lose writes.
 */
export function removeUserBundle(
  namespace: string,
  opts: { home?: string; configDir?: string } = {},
): Promise<RemoveUserBundleResult> {
  return serializeBundleWrite(() => doRemoveUserBundle(namespace, opts));
}

async function doRemoveUserBundle(
  namespace: string,
  opts: { home?: string; configDir?: string },
): Promise<RemoveUserBundleResult> {
  const home = opts.home ?? homedir();
  const dir = opts.configDir ?? userConfigDir(home);
  const path = localBundlesPath(dir);
  // Early-out BEFORE the lock: taking it creates ~/.yaw-mcp/ (see
  // withBundlesLock), and a no-op remove on a machine that has no bundles.json
  // must not leave a config dir behind as its only effect. Absence is
  // re-checked by the read inside the lock either way.
  if (!existsSync(path)) return { path, removed: false, warnings: [] };
  return withBundlesLock(
    home,
    async () => {
      const warnings: string[] = [];
      // ONE read for the trust verdict and the rewrite -- see doUpsertUserBundle.
      const read = await readBundlesRawAt(path);
      const trustedBefore =
        opts.configDir !== undefined && read.kind === "ok" && (await rawIsTrusted(path, read.raw, home));
      const file = await readRawUserBundles(home, warnings, path, read);
      const before = file.servers.length;
      file.servers = file.servers.filter((s) => s?.namespace !== namespace);
      if (file.servers.length === before) return { path, removed: false, warnings };
      // `file.version` round-trips from readRawUserBundles, which already
      // preserves a newer on-disk version and defaults a version-less file to
      // CURRENT -- see the same note in doUpsertUserBundle.
      const contents = await writeBundlesFile(path, file);
      let projectTrust: RemoveUserBundleResult["projectTrust"];
      if (opts.configDir !== undefined) {
        projectTrust = "untrusted";
        if (trustedBefore) {
          await regrantWritten(path, contents, home);
          projectTrust = "regranted";
        }
      }
      return { path, removed: true, warnings, ...(projectTrust ? { projectTrust } : {}) };
    },
    dir,
  );
}

/**
 * Does a project-local bundles.json exist that would shadow a user-global
 * write? `add`/`remove` warn when this returns a path, since a write to
 * user-global won't load while the project file is in effect.
 *
 * Trust-aware: an UNAPPROVED project file no longer shadows anything (see
 * loadLocalBundles), so reporting it as a shadow would send the user off to
 * edit a file that is being ignored. Only a file the loader would actually
 * honour is returned.
 */
export async function findShadowingProjectBundles(
  cwd: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const probe = await probeProjectTrust({ cwd, home, env });
  return projectFileIsHonoured(probe) ? probe.path : null;
}

/** How an honoured project file affects one namespace of the user-global
 *  file: "replace" when the project file replaces the whole user set (the
 *  default, and a project file that is honoured but unusable), "override" when
 *  a layered file defines the namespace itself, "tombstone" when it removes it. */
export interface ProjectShadow {
  path: string;
  kind: "replace" | "override" | "tombstone";
}

/**
 * findShadowingProjectBundles for ONE namespace, aware of `"extends":
 * "user"`: under it a user-global entry keeps loading unless the project file
 * names that namespace, so null is the common answer. Trust-aware the same
 * way: a file the loader ignores shadows nothing.
 */
export async function projectShadowFor(
  namespace: string,
  cwd: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProjectShadow | null> {
  const probe = await probeProjectTrust({ cwd, home, env });
  if (!projectFileIsHonoured(probe) || probe.path === null) return null;
  if (isUserGlobalBundlesPath(probe.path, home)) return null;
  const path = probe.path;
  const file = probe.raw === null ? null : parseBundlesContent(path, probe.raw, []);
  if (file === null || file.extends !== "user") return { path, kind: "replace" };
  let kind: ProjectShadow["kind"] | null = null;
  for (const s of file.servers) {
    const e = s as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || e.namespace !== namespace) continue;
    // A tombstone wins over a definition of the same namespace, as in the merge.
    if (e.disabled === true) return { path, kind: "tombstone" };
    if (e.disabled === undefined || e.disabled === false) kind = "override";
  }
  return kind === null ? null : { path, kind };
}

/**
 * The bundles.json a write targets: the user's, or with `project` the
 * project's. `create` is for `add`, which may start a project file -- with
 * no `.yaw-mcp/` at or above `cwd` it names `<cwd>/.yaw-mcp`. Every other
 * verb edits what exists and gets an error instead.
 */
export async function resolveProjectBundlesTarget(
  project: boolean,
  home: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: { create?: boolean } = {},
): Promise<{ path: string; configDir?: string } | { error: string }> {
  if (!project) return { path: localBundlesPath(userConfigDir(home)) };
  let dir = await findProjectConfigDir(cwd, home, env).catch(() => null);
  if (!dir && opts.create) dir = join(cwd, CONFIG_DIRNAME);
  if (!dir) return { error: `no project .yaw-mcp/ directory at or above ${cwd}.` };
  return { path: localBundlesPath(dir), configDir: dir };
}
