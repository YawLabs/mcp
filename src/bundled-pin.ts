// The bundled-copy pin: the one file through which Yaw Terminal tells this
// package which copy of @yawlabs/mcp it ships.
//
// WHY IT EXISTS. A Yaw Terminal machine carries two copies of this package:
// the one inside the app (`resources/app.asar.unpacked/node_modules/
// @yawlabs/mcp`), which only moves when Yaw itself updates, and the global
// `yaw-mcp` CLI (`npm i -g @yawlabs/mcp`), which used to move on its own --
// `upgrade --run` and the background self-upgrade both installed `@latest`.
// The two drifted. The policy now is that the BUNDLED version is the single
// source of truth: Yaw aligns the global copy to it (upgrade or downgrade) at
// launch, and nothing in this package moves a global copy off it unless the
// user passes `upgrade --run --latest`.
//
// THE CONTRACT (shared with the writer in Yaw Terminal; change both together):
//   path     cacheDir()/bundled-pin.json (paths.ts):
//              win32   (%LOCALAPPDATA% or ~/AppData/Local)/yaw-mcp/Cache/bundled-pin.json
//              darwin  ~/Library/Caches/yaw-mcp/bundled-pin.json
//              other   ($XDG_CACHE_HOME or ~/.cache)/yaw-mcp/bundled-pin.json
//   content  {"schema":1,"entry":"<abs path to the bundled dist/index.js>",
//             "version":"<bundled package.json version>","yawVersion":"<Yaw version>",
//             "writtenAt":"<ISO time>"}
//   writer   packaged Yaw builds only, atomic (temp + rename), rewritten only when
//            a field other than writtenAt changes.
//   reader   (this module) trusts the pin only when the entry exists as a file,
//            classifies as `bundled-app`, is not on an ephemeral/translocated
//            mount, and sits in a package whose package.json names
//            @yawlabs/mcp. The VERSION is read fresh from that package.json --
//            never from the pin, whose `version` field is advisory: a pin left
//            behind by an uninstalled or older Yaw must not be able to name a
//            version the bytes on disk do not carry.
//
// The file lives in this package's cache dir on purpose: it is regenerable (Yaw
// rewrites it on every packaged launch), and no ~/.yaw convention existed for a
// cross-app file. A missing pin means "no Yaw Terminal on this machine" (or one
// older than the writer), and every caller then behaves exactly as before.

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isTestSandbox } from "./opt-out-env.js";
import { cacheDir } from "./paths.js";
import { isEphemeralMountPath } from "./stable-entry.js";
import { classifyEntrypoint, isExactVersion, runningPackageDir } from "./upgrade-cmd.js";

/** The only schema this reader understands. A pin written by a newer Yaw with
 *  a higher number is ignored rather than half-read. */
export const BUNDLED_PIN_SCHEMA = 1;

export const BUNDLED_PIN_FILENAME = "bundled-pin.json";

/** Where Yaw Terminal writes the pin: `cacheDir()/bundled-pin.json`. */
export function bundledPinPath(): string {
  return join(cacheDir(), BUNDLED_PIN_FILENAME);
}

/** A pin that passed every check. */
export interface BundledPin {
  /** The pin file this came from. */
  pinPath: string;
  /** Absolute path of the bundled dist/index.js, as the pin names it. */
  entry: string;
  /** The `@yawlabs/mcp` package directory that entry sits in. */
  packageDir: string;
  /** The bundled copy's version, read from `<packageDir>/package.json` at
   *  inspection time -- never the pin's own `version` field. Always an exact
   *  `x.y.z[-pre]` version (isExactVersion), so it is safe to put on a
   *  command line. */
  version: string;
  /** The Yaw Terminal version that wrote the pin, or null when absent. */
  yawVersion: string | null;
  /** When the pin was written, as the pin says, or null when absent. */
  writtenAt: string | null;
}

export type BundledPinInspection =
  | { state: "absent"; pinPath: string }
  | { state: "invalid"; pinPath: string; entry: string | null; reason: string }
  | { state: "valid"; pin: BundledPin };

/** Filesystem seams. Each defaults to the real thing; tests pass fakes. */
export interface BundledPinDeps {
  /** Pin file to read. Defaults to bundledPinPath(). */
  pinPath?: string;
  /** Read a UTF-8 file; throws like readFileSync. */
  readFile?: (p: string) => string;
  /** Is `p` an existing regular file? */
  isFile?: (p: string) => boolean;
  /** realpath for the package-dir walk (runningPackageDir's fallback). */
  realpath?: (p: string) => string;
}

function defaultIsFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function optionalString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Read and validate the pin. Never throws: every failure is a state. */
export function inspectBundledPin(deps: BundledPinDeps = {}): BundledPinInspection {
  const pinPath = deps.pinPath ?? bundledPinPath();
  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  const isFile = deps.isFile ?? defaultIsFile;
  const invalid = (reason: string, entry: string | null = null): BundledPinInspection => ({
    state: "invalid",
    pinPath,
    entry,
    reason,
  });

  let raw: string;
  try {
    raw = readFile(pinPath);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "ENOENT") return { state: "absent", pinPath };
    return invalid(`the pin file could not be read (${err instanceof Error ? err.message : String(err)})`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return invalid("the pin file is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return invalid("the pin file is not a JSON object");
  }
  const pin = parsed as Record<string, unknown>;
  if (pin.schema !== BUNDLED_PIN_SCHEMA) {
    return invalid(`unsupported pin schema ${JSON.stringify(pin.schema ?? null)} (this yaw-mcp reads schema 1)`);
  }
  const entry = pin.entry;
  if (typeof entry !== "string" || entry.length === 0 || !isAbsolute(entry)) {
    return invalid("the pin's entry is not an absolute path");
  }
  // A translocated macOS app or a mounted AppImage has a fresh random path on
  // every launch; a pin naming one is dead the moment that Yaw exits.
  if (isEphemeralMountPath(entry)) return invalid("the entry is on an ephemeral (translocated or mounted) path", entry);
  if (classifyEntrypoint(entry) !== "bundled-app") {
    return invalid("the entry is not inside a Yaw Terminal app bundle (app.asar.unpacked)", entry);
  }
  if (!isFile(entry)) return invalid("the entry no longer exists (Yaw Terminal moved or was uninstalled)", entry);
  const packageDir = runningPackageDir(entry, deps.realpath);
  if (packageDir === null) return invalid("the entry is not inside a node_modules/@yawlabs/mcp package", entry);

  let pkg: unknown;
  try {
    pkg = JSON.parse(readFile(join(packageDir, "package.json")));
  } catch {
    return invalid("the bundled package.json could not be read", entry);
  }
  const name = (pkg as { name?: unknown } | null)?.name;
  const version = (pkg as { version?: unknown } | null)?.version;
  if (name !== "@yawlabs/mcp") return invalid("the bundled package.json does not name @yawlabs/mcp", entry);
  if (typeof version !== "string" || !isExactVersion(version)) {
    return invalid("the bundled package.json does not carry an exact version", entry);
  }
  return {
    state: "valid",
    pin: {
      pinPath,
      entry,
      packageDir,
      version,
      yawVersion: optionalString(pin.yawVersion),
      writtenAt: optionalString(pin.writtenAt),
    },
  };
}

/** The pin when it is valid, else null. */
export function readBundledPin(deps: BundledPinDeps = {}): BundledPin | null {
  const r = inspectBundledPin(deps);
  return r.state === "valid" ? r.pin : null;
}

/** inspectBundledPin as every command's DEFAULT calls it: auto-skipped under a
 *  test harness (mirrors npmGlobalPrefix), so a unit test on a machine that
 *  really runs Yaw Terminal never has its upgrade target or its doctor verdict
 *  changed by the real pin. Tests inject their own inspection. */
export function defaultInspectBundledPin(): BundledPinInspection {
  if (isTestSandbox()) return { state: "absent", pinPath: bundledPinPath() };
  return inspectBundledPin();
}

/** readBundledPin with the same test-harness skip as defaultInspectBundledPin. */
export function defaultReadBundledPin(): BundledPin | null {
  const r = defaultInspectBundledPin();
  return r.state === "valid" ? r.pin : null;
}
