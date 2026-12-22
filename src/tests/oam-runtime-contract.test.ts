// Runtime contracts yaw-mcp relies on, checked against the REAL oam on this
// machine rather than against the code's shape.
//
// Every other oam test in this repo mocks the binary, which is right for the
// probe and the spawn rewrite but blind to the runtime itself. That blindness
// cost a real leak: up to oam 0.17.x an explicit spawn `env` was laid over
// the environment oam started with, so a broker launched as `oam run ...
// dist/index.js` with the vault passphrase in its client env block handed it
// to every child -- while the spawn-shape scan in internal-secret-env.test.ts
// stayed green, because every call site DID pass the stripped env.
//
// The suite runs only where probeOam() finds a usable oam -- installed and at
// or above MIN_OAM_VERSION, the same gate the broker uses before hosting
// anything on it. Without one it skips: there is no runtime to check, and a
// below-floor oam is one the broker never hosts on.
//
// A skipped run reads exactly like a green one, and there is no CI leg to run
// these anywhere else. So YAW_MCP_REQUIRE_OAM=1 turns "no usable oam" into a
// FAILURE (the first describe below, which never skips): release.sh exports it
// for its test gate, so a release cannot ship with these contracts unmeasured.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stripInternalSecretsFromEnv } from "../internal-secret-env.js";
import {
  OAM_HOSTABLE_NODE_BOOLEAN_FLAGS,
  OAM_HOSTABLE_NODE_VALUE_FLAGS,
  oamHeapOomHint,
  probeOam,
  rewriteForOam,
} from "../oam-spawn.js";

const probe = await probeOam();
const OAM = probe.bin;

// Every node flag scanNodeLaunchFlags lets ride onto `oam run`, run below in
// the shape the rewrite emits (flags before --no-check for a .ts entry, script
// args after --). A flag oam refuses would exit 2 with a clap error; one it
// accepts but drops would be missing from execArgv. Tied to the allowlist by
// the un-skipped case below, so a flag added to the source cannot go unmeasured.
const hostable = [
  "--max-old-space-size=4096",
  "--max-http-header-size=32768",
  "--dns-result-order=ipv4first",
  "--disable-warning=DEP0005",
  "--no-warnings",
  "--no-deprecation",
  "--trace-warnings",
  "--trace-deprecation",
  "--throw-deprecation",
  "--trace-uncaught",
  "--expose-gc",
  "--pending-deprecation",
  "--title=sidecar",
  // The env-file entries name a FILE. Both runtimes resolve a relative
  // value against the spawn's cwd (measured identical on node 26.13.1 and
  // oam 0.22.0), and that cwd is whatever machine the suite runs on -- so
  // the <env> placeholder pins the ABSOLUTE path of the .env beforeAll
  // wrote. --title takes any non-empty value.
  "--env-file=<env>",
  "--env-file-if-exists=<env>",
  "--process-timeout=30s",
];

describe("oam runtime contract coverage (never skipped)", () => {
  it("measures every flag on the hostable allowlist, no more and no fewer", () => {
    // oam-spawn.test.ts pins the allowlist against its OWN list; this pins the
    // list the real-oam cases below actually run, which nothing else did.
    const names = new Set(hostable.map((f) => f.split("=")[0]));
    expect([...names].sort()).toEqual(
      [...OAM_HOSTABLE_NODE_BOOLEAN_FLAGS, ...OAM_HOSTABLE_NODE_VALUE_FLAGS.keys()].sort(),
    );
  });

  it.runIf(process.env.YAW_MCP_REQUIRE_OAM === "1")(
    "finds a usable oam, so the contracts below run instead of skipping (YAW_MCP_REQUIRE_OAM=1)",
    () => {
      expect(
        OAM,
        `no usable oam (failure: ${probe.failure ?? "not installed"}${probe.belowMin ? `, below the floor at ${probe.version}` : ""}${probe.failureDetail ? ` -- ${probe.failureDetail}` : ""})`,
      ).not.toBeNull();
    },
  );
});

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runOam(args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(OAM as string, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** The LOCAL node, because `runOam` pins its first argument to the oam
 *  binary and the claims below are about the PAIR -- a reason goes
 *  stale when either side moves. Callers pass the stripped env they
 *  build for the oam side: without it the control would inherit the
 *  live NODE_OPTIONS (measured: with NODE_OPTIONS=--no-warnings set, the
 *  --pending-deprecation control prints no DEP0111 and the case
 *  false-fails), and an outer knob must not decide a case that is about
 *  another flag. */
function runNode(args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** One probe shape for every case: write any caller-supplied statements,
 *  then print execArgv as the LAST stdout line, so every case can parse
 *  stdout and read stderr for what the runtime itself printed (a deprecation
 *  warning, a refusal). stdout stays the report channel, as it is for a
 *  hosted sidecar. Module-level, taking its directory, so the describes that
 *  each own a temp dir can share it. */
function writeProbeIn(dir: string, name: string, statements = ""): string {
  const p = nodePath.join(dir, name);
  writeFileSync(
    p,
    [statements, "process.stdout.write(JSON.stringify({ execArgv: process.execArgv }) + '\\n');"].join("\n"),
  );
  return p;
}

describe.skipIf(OAM === null)(`oam runtime contracts (oam ${probe.version ?? "absent"})`, () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(nodePath.join(tmpdir(), "yaw-oam-contract-"));
    // A real env file, for the --env-file hostable-flag cases below: the flag
    // names a PATH, so the case runs it against a file that exists. The two
    // runtimes agree that a missing file exits 9 (--env-file) or exits 0 with
    // a stderr notice (--env-file-if-exists) -- measured on node 26.13.1 and
    // oam 0.22.0 -- but this case is about execArgv retention, not that.
    writeFileSync(nodePath.join(dir, ".env"), "OAM_CONTRACT_ENV_FILE=1\n");
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("a child spawned with the stripped env does not see the vault passphrase the oam-hosted parent started with", async () => {
    const SENTINEL = "oam-contract-sentinel-passphrase";
    const startEnv = { ...process.env, YAW_MCP_VAULT_PASSPHRASE: SENTINEL };

    const child = nodePath.join(dir, "child.mjs");
    writeFileSync(
      child,
      "process.stdout.write(JSON.stringify({ seen: process.env.YAW_MCP_VAULT_PASSPHRASE ?? null }));\n",
    );
    // The env the broker would hand a child, computed by the real helper from
    // the same start-up env the parent gets.
    const envFile = nodePath.join(dir, "child-env.json");
    writeFileSync(envFile, JSON.stringify(stripInternalSecretsFromEnv(startEnv)));

    // The parent runs ON oam and spawns its child the way the broker does: an
    // async spawn with an explicit env. A second child with no env option is
    // the control -- it must inherit the passphrase, or the first assertion
    // could pass because the passphrase never reached the parent at all.
    const parent = nodePath.join(dir, "parent.mjs");
    writeFileSync(
      parent,
      [
        'import { spawn } from "node:child_process";',
        'import { readFileSync } from "node:fs";',
        "const [childPath, envFile] = process.argv.slice(2);",
        "const run = (opts) => new Promise((resolve, reject) => {",
        '  const c = spawn(process.execPath, ["run", childPath], { stdio: ["ignore", "pipe", "pipe"], ...opts });',
        '  let out = ""; let err = "";',
        '  c.stdout.on("data", (d) => { out += d; });',
        '  c.stderr.on("data", (d) => { err += d; });',
        '  c.on("error", reject);',
        '  c.on("close", (code) => code === 0 ? resolve(JSON.parse(out).seen) : reject(new Error(`child exit ${code}: ${err}`)));',
        "});",
        'const explicit = JSON.parse(readFileSync(envFile, "utf8"));',
        "const result = {",
        "  parentSees: process.env.YAW_MCP_VAULT_PASSPHRASE ?? null,",
        "  inherited: await run({}),",
        "  stripped: await run({ env: explicit }),",
        "};",
        "process.stdout.write(JSON.stringify(result));",
        "",
      ].join("\n"),
    );

    const r = await runOam(["run", parent, "--", child, envFile], startEnv);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ parentSees: SENTINEL, inherited: SENTINEL, stripped: null });
  });

  it("a child that exhausts its heap cap exits 134 with OAM-RT-OOM on stderr, a clean stdout, and gets the heap hint", async () => {
    const script = nodePath.join(dir, "oom.mjs");
    writeFileSync(script, "const keep = [];\nfor (;;) keep.push(new Array(1e6).fill(Math.random()));\n");

    // A small cap keeps the run to a fraction of a second; the banner and the
    // exit code are the same at any cap.
    // heapFreeEnv: an outer NODE_OPTIONS cap would win over OAM_MAX_HEAP_MB and
    // change the banner's label.
    const r = await runOam(["run", script], heapFreeEnv({ OAM_MAX_HEAP_MB: "64" }));
    expect(r.code).toBe(134);
    expect(r.stderr).toContain("error[OAM-RT-OOM]");
    expect(r.stderr).toContain("set by OAM_MAX_HEAP_MB");
    // stdout is the MCP protocol channel for a hosted sidecar; the death must
    // not write to it.
    expect(r.stdout).toBe("");
    const hint = oamHeapOomHint(r.stderr);
    expect(hint, `no hint for this stderr:\n${r.stderr}`).not.toBeNull();
    expect(hint).toContain("OAM_MAX_HEAP_MB");
  });

  /** process.env without the heap knobs, so an outer NODE_OPTIONS or
   *  OAM_MAX_HEAP_MB cannot decide a case meant to test another one. */
  function heapFreeEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    if (!("NODE_OPTIONS" in extra)) delete env.NODE_OPTIONS;
    if (!("OAM_MAX_HEAP_MB" in extra)) delete env.OAM_MAX_HEAP_MB;
    return env;
  }

  function oomScript(): string {
    const script = nodePath.join(dir, "oom-flag.mjs");
    writeFileSync(script, "const keep = [];\nfor (;;) keep.push(new Array(1e6).fill(Math.random()));\n");
    return script;
  }

  it("a node launch's --max-old-space-size, as the rewrite emits it, caps the heap on oam, and the banner names the flag", async () => {
    // The exact argv rewriteForOam builds for `node --max-old-space-size=64 x`,
    // so this proves the rewrite's shape AND oam's honoring of the flag.
    const script = oomScript();
    const rewritten = rewriteForOam("node", ["--max-old-space-size=64", script], {
      oamBin: OAM as string,
      resolveEntry: () => null,
    });
    expect(rewritten.args).toEqual(["run", "--max-old-space-size=64", script]);
    const r = await runOam(rewritten.args, heapFreeEnv({}));
    expect(r.code, r.stderr).toBe(134);
    expect(r.stderr).toContain("error[OAM-RT-OOM]");
    expect(r.stderr).toContain("64 MB");
    // From 0.20.0 the banner names the setting that set the cap; oamHeapOomHint's
    // comment rests on it.
    expect(r.stderr).toContain("set by --max-old-space-size");
    expect(r.stdout).toBe("");
  });

  it("a node launch's --max-old-space-size below 16 runs on oam's 16 MB minimum, and the banner says it was raised", async () => {
    // Why scanNodeLaunchFlags hosts a cap of 1-15 (HEAP_MB): from oam 0.20.1
    // (below the floor) oam raises it instead of dying at startup (YawLabs/oam#479; 0.20.0
    // exited 3 at 1-6). The OOM proves the entry ran under the raised cap.
    const script = oomScript();
    const rewritten = rewriteForOam("node", ["--max-old-space-size=5", script], {
      oamBin: OAM as string,
      resolveEntry: () => null,
    });
    expect(rewritten.args).toEqual(["run", "--max-old-space-size=5", script]);
    const r = await runOam(rewritten.args, heapFreeEnv({}));
    expect(r.code, r.stderr).toBe(134);
    expect(r.stderr).toContain("error[OAM-RT-OOM]");
    expect(r.stderr).toContain("set by --max-old-space-size to 5 MB, raised to oam's 16 MB minimum");
    expect(r.stdout).toBe("");
  });

  it("a non-whole-number --max-old-space-size exits 9 on oam, as on node", async () => {
    // Why keeping such a launch on node (scanNodeLaunchFlags' bad-value) loses
    // nothing: from 0.20.0 oam refuses it the way node does, so it would die
    // on either runtime.
    const script = nodePath.join(dir, "ok.mjs");
    writeFileSync(script, "console.log('ran');\n");
    const r = await runOam(["run", "--max-old-space-size=abc", script], heapFreeEnv({}));
    expect(r.code, r.stderr).toBe(9);
    expect(r.stderr).toContain("illegal value for flag");
    expect(r.stdout).not.toContain("ran");
  });

  it("NODE_OPTIONS=--max-old-space-size caps the heap on oam, and beats OAM_MAX_HEAP_MB", async () => {
    // Below 0.19.5 oam ignored this NODE_OPTIONS token. The precedence half is
    // what oamHeapOomHint's advice rests on: with both set, NODE_OPTIONS wins,
    // so raising OAM_MAX_HEAP_MB alone would change nothing.
    const script = oomScript();
    const r = await runOam(
      ["run", script],
      heapFreeEnv({ NODE_OPTIONS: "--max-old-space-size=64", OAM_MAX_HEAP_MB: "4096" }),
    );
    expect(r.code, r.stderr).toBe(134);
    expect(r.stderr).toContain("error[OAM-RT-OOM]");
    expect(r.stderr).toContain("64 MB");
    // The label proves the precedence directly: NODE_OPTIONS set the cap, not
    // OAM_MAX_HEAP_MB=4096.
    expect(r.stderr).toContain("set by NODE_OPTIONS --max-old-space-size");
    expect(r.stdout).toBe("");
  });

  // The module-level `hostable` list, each entry against the real oam.
  for (const entry of hostable) {
    // The env-file entries carry an `<env>` placeholder standing for the
    // .env beforeAll wrote. The substitution runs INSIDE the it() callback:
    // the loop body executes at describe-collection time, before beforeAll
    // has assigned dir, so a flag computed here would name undefined.
    it(`oam takes ${entry} in the rewrite's shape, keeps it in execArgv, and hands the script its own args`, async () => {
      const flag = entry.replace("<env>", nodePath.join(dir, ".env"));
      const script = nodePath.join(dir, "flags.ts");
      writeFileSync(
        script,
        "const out: string = JSON.stringify({ execArgv: process.execArgv, argv: process.argv.slice(2) });\nprocess.stdout.write(out);\n",
      );
      const rewritten = rewriteForOam("node", [flag, script, "--port", "1"], {
        oamBin: OAM as string,
        resolveEntry: () => null,
      });
      expect(rewritten.args).toEqual(["run", flag, "--no-check", script, "--", "--port", "1"]);
      const r = await runOam(rewritten.args, heapFreeEnv({}));
      expect(r.code, r.stderr).toBe(0);
      const seen = JSON.parse(r.stdout) as { execArgv: string[]; argv: string[] };
      expect(seen.execArgv).toContain(flag);
      expect(seen.argv).toEqual(["--port", "1"]);
    });
  }
});

describe.skipIf(OAM === null)(`oam exclusion re-measurement (oam ${probe.version ?? "absent"})`, () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(nodePath.join(tmpdir(), "yaw-oam-excl-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** Bound to this describe's temp dir; see writeProbeIn for the shape. */
  function writeProbe(name: string, statements = ""): string {
    return writeProbeIn(dir, name, statements);
  }

  /** The flag on OAM the way the rewrite would carry it (after `run`, `=`
   *  form) and on the local node the same way, both without NODE_OPTIONS:
   *  an outer --max-old-space-size or similar must not decide a case that is
   *  about another flag. */
  async function runBoth(flagArg: string, probePath: string): Promise<{ oam: Run; node: Run }> {
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const [oamRun, nodeRun] = await Promise.all([
      runOam(["run", flagArg, probePath], env),
      runNode([flagArg, probePath], env),
    ]);
    return { oam: oamRun, node: nodeRun };
  }

  /** The local node's major, for the one case whose node half needs node 26
   *  (--process-timeout is a node 26 flag; an older node refuses it at parse,
   *  which is not a divergence to catch but a launcher the claim is not
   *  about). */
  const NODE_MAJOR = Number(process.versions.node.split(".")[0]);

  // The documented exclusions, re-measured. Each case asserts the observation
  // its reason in OAM_NODE_FLAG_EXCLUSIONS (oam-spawn.ts) rests on, against
  // BOTH runtimes -- a floor raise that changes oam's behavior under a reason
  // fails here with the flag named, instead of leaving the exclusion silently
  // stale the way --title's was (it survived three floor raises unexamined).

  it("--enable-source-maps: both accept and reflect it, but only node remaps a plain JS file's declared source map", async () => {
    // The reason is "effect-diverges" on oam 0.27.0 (measured 2026-12-20):
    // oam accepts the flag and reflects it in execArgv as spelled, but it
    // switches nothing -- the transpiled-TS remap is always on, and a plain
    // JS file's inline `sourceMappingURL` is never applied. node remaps the
    // stack frame through it. A sidecar launched on node with the flag would
    // silently lose mapped traces on oam, so the rewrite keeps it on node.
    // An inline map that maps line 1 of the generated file to original.js.
    const INLINE_MAP =
      "//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbIm9yaWdpbmFsLmpzIl0sIm5hbWVzIjpbXSwibWFwcGluZ3MiOiJBQUFBIn0=";
    const probe = writeProbe(
      "esm-map.js",
      [
        "function boom() { throw new Error('boomsm'); }",
        "let stack = '';",
        "try { boom(); } catch (e) { stack = String(e.stack); }",
        "process.stdout.write(JSON.stringify({ hasOriginal: stack.includes('original.js') }) + '\\n');",
        INLINE_MAP,
      ].join("\n"),
    );
    const { oam, node } = await runBoth("--enable-source-maps", probe);
    expect(oam.code, `oam stderr: ${oam.stderr}`).toBe(0);
    expect(node.code, `node stderr: ${node.stderr}`).toBe(0);
    const reportOf = (r: Run): { hasOriginal: boolean } => {
      const line = r.stdout.split("\n").find((l) => l.includes('"hasOriginal"'));
      expect(line, `no report line in: ${r.stdout}`).toBeDefined();
      return JSON.parse(line as string) as { hasOriginal: boolean };
    };
    const lastJson = (r: Run): { execArgv: string[] } =>
      JSON.parse(
        r.stdout
          .split("\n")
          .filter((l) => l.trim().startsWith("{"))
          .pop() as string,
      ) as { execArgv: string[] };
    // Both accept and retain the flag as spelled.
    expect(lastJson(oam).execArgv).toContain("--enable-source-maps");
    expect(lastJson(node).execArgv).toContain("--enable-source-maps");
    // node remaps through the declared map; oam does not.
    expect(reportOf(node).hasOriginal, `node stdout: ${node.stdout}`).toBe(true);
    expect(reportOf(oam).hasOriginal, `oam stdout: ${oam.stdout}`).toBe(false);
  });

  it("--report-on-process-timeout: oam refuses it without running the entry", async () => {
    // The reason is "refused-by-oam" on oam 0.27.0 (measured 2026-12-20): with
    // --process-timeout=30s it exits 9 "not supported: oam does not write
    // diagnostic reports". Alone, both exit 9 "must be used with
    // --process-timeout" (not the divergence this pins). The node half needs
    // node 26 (the flag does not exist below it) and is the separate gated
    // case below, so the oam-side reason is re-measured on every runner.
    const probe = writeProbe("rp.mjs");
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const oam = await runOam(["run", "--process-timeout=30s", "--report-on-process-timeout", probe], env);
    expect(oam.code, `oam stderr: ${oam.stderr}`).toBe(9);
    expect(oam.stderr).toContain("not supported");
    // The entry never ran: a refusal must not half-run a sidecar's entry.
    expect(oam.stdout).not.toContain("execArgv");
  });

  it.skipIf(NODE_MAJOR < 26)(
    "--report-on-process-timeout: node 26 runs the entry (the divergence's other half)",
    async () => {
      const probe = writeProbe("rp-node.mjs");
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      const node = await runNode(["--process-timeout=30s", "--report-on-process-timeout", probe], env);
      expect(node.code, `node stderr: ${node.stderr}`).toBe(0);
      JSON.parse(node.stdout);
    },
  );

  it("--pending-deprecation: both emit node's DEP0111 once for process.binding(), as node does", async () => {
    // Promoted onto the allowlist on oam 0.27.0 (measured 2026-12-20): oam now
    // wraps process.binding() with node's once-per-process [DEP0111], matching
    // node's text, code, type and exit code. The trace-deprecation stack omits
    // node's internal frames on oam, as --trace-deprecation already tolerates.
    const probe = writeProbe(
      "pd.mjs",
      "for (let i = 0; i < 3; i++) { try { process.binding('util'); } catch {} }\n" +
        "process.stdout.write(JSON.stringify({ bindingName: process.binding.name }) + '\\n');",
    );
    const { oam, node } = await runBoth("--pending-deprecation", probe);
    expect(oam.code, `oam stderr: ${oam.stderr}`).toBe(0);
    expect(node.code, `node stderr: ${node.stderr}`).toBe(0);
    const count = (s: string, needle: string): number => s.split(needle).length - 1;
    const warning = "[DEP0111] DeprecationWarning: process.binding() is deprecated. Please use public APIs instead.";
    expect(count(node.stderr, warning), `node stderr: ${node.stderr}`).toBe(1);
    expect(count(oam.stderr, warning), `oam stderr: ${oam.stderr}`).toBe(1);
  });

  it("--process-timeout: oam kills the process at the deadline with exit 124", async () => {
    // Promoted onto the allowlist on oam 0.27.0 (measured 2026-12-20): oam
    // enforces the deadline from process start on a watchdog thread, exits 124
    // without running beforeExit/exit, and reflects the flag in execArgv and
    // into a fork() child. The stderr wording differs (oam says "after
    // 1000ms" where node echoes "1s" and adds its event-loop report lines):
    // wording only. The node half is the gated case below.
    const probe = writeProbe("pt.mjs", "setTimeout(() => { process.stdout.write('still alive\\n'); }, 5000);");
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const oam = await runOam(["run", "--process-timeout=1s", probe], env);
    expect(oam.code, `oam exit, stderr: ${oam.stderr}`).toBe(124);
    expect(oam.stderr).toContain("Process timed out after");
    expect(oam.stderr).toContain("--process-timeout");
    expect(oam.stdout).not.toContain("still alive");
  });

  it.skipIf(NODE_MAJOR < 26)(
    "--process-timeout: node 26 kills the process at the deadline with exit 124 (the control)",
    async () => {
      const probe = writeProbe("pt-node.mjs", "setTimeout(() => { process.stdout.write('still alive\\n'); }, 5000);");
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      const node = await runNode(["--process-timeout=1s", probe], env);
      expect(node.code, `node exit, stderr: ${node.stderr}`).toBe(124);
      expect(node.stderr).toContain("Process timed out after");
      expect(node.stdout).not.toContain("still alive");
    },
  );
});

describe.skipIf(OAM === null || process.platform !== "win32")(
  `oam windowsVerbatimArguments contract (oam ${probe.version ?? "absent"})`,
  () => {
    let dir: string;
    beforeAll(() => {
      dir = mkdtempSync(nodePath.join(tmpdir(), "yaw-oam-verbatim-"));
    });
    afterAll(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("honors windowsVerbatimArguments on a non-shell Windows spawn -- the premise npxUnderNode's 0.27.0 gate rests on", async () => {
      // What this rests on: upstream.ts's npxUnderNode rewrite exists for the
      // cross-spawn shape (`cmd.exe /d /s /c "\"...\""` with
      // windowsVerbatimArguments:true), which oam ignored through 0.26.0 (the
      // whole quoted line became the program name). oam 0.27.0 honors the flag,
      // and WINDOWS_VERBATIM_FIXED_IN_OAM = "0.27.0" (oam-spawn.ts) is the gate
      // that leaves bare npx alone on a broker hosted on 0.27.0+. The rewrite
      // tests mock this; this case measures it against the real runtime.
      const probe = nodePath.join(dir, "verbatim.cjs");
      writeFileSync(
        probe,
        [
          'const { spawnSync } = require("node:child_process");',
          // cross-spawn's exact shape for a bare `npx`: cmd.exe with /d /s /c
          // and the whole command line in one quoted argument, verbatim.
          `const r = spawnSync("cmd.exe", ["/d", "/s", "/c", '"echo hi"'], { windowsVerbatimArguments: true, encoding: "utf8" });`,
          'process.stdout.write(JSON.stringify({ status: r.status, stdout: r.stdout, stderr: r.stderr }) + "\\n");',
        ].join("\n"),
      );
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      const [oamRun, nodeRun] = await Promise.all([runOam(["run", probe], env), runNode([probe], env)]);
      expect(oamRun.code, `oam stderr: ${oamRun.stderr}`).toBe(0);
      expect(nodeRun.code, `node stderr: ${nodeRun.stderr}`).toBe(0);
      const oamSeen = JSON.parse(oamRun.stdout) as { status: number | null; stdout: string };
      const nodeSeen = JSON.parse(nodeRun.stdout) as { status: number | null; stdout: string };
      // Both runtimes run the verbatim line as written: `hi`, exit 0. Under
      // the pre-0.27.0 bug the re-escaped line became the program name and the
      // status was non-zero with a "not recognized" stderr.
      expect(nodeSeen.status).toBe(0);
      expect(nodeSeen.stdout.trim()).toBe("hi");
      expect(oamSeen.status).toBe(0);
      expect(oamSeen.stdout.trim()).toBe("hi");
    });
  },
);

describe.skipIf(OAM === null)(`oam undici shim contract (oam ${probe.version ?? "absent"})`, () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(nodePath.join(tmpdir(), "yaw-oam-undici-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** A URL that serves headers at once and then trickles a chunk every 200 ms
   *  forever, so a body read never finishes on its own. Each test gets its own
   *  server and closes it in a finally: the connection is still open when the
   *  probe aborts, so closeAllConnections() is what lets close() return rather
   *  than wait for a keep-alive socket that would outlive the case. */
  async function withTrickleServer<T>(fn: (url: string) => Promise<T>): Promise<T> {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write("x");
      const iv = setInterval(() => res.write("x"), 200);
      res.on("close", () => clearInterval(iv));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      return await fn(`http://127.0.0.1:${port}/blob`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** The probe both halves run, configured through PROBE_CONFIG so the same
   *  file is measured on both runtimes. It mirrors fetchWithRedirects' body
   *  read in uv-bootstrap.ts: undici's request() with idle timers far above
   *  the abort and an AbortSignal, an abort fired ~400 ms in -- after headers,
   *  while the body is still streaming -- carrying one Error as its reason,
   *  then `await res.body.arrayBuffer()` and a JSON report of what the
   *  rejection was. It exits on its own after the report (measured: the leak
   *  of the abandoned connection does not hold either runtime open). */
  const PROBE = [
    "const CONFIG = JSON.parse(process.env.PROBE_CONFIG);",
    "const ABORT_AFTER_MS = 400;",
    "const REASON = new Error('deadline');",
    "const { request } = CONFIG.mode === 'oam'",
    "  ? await import('undici')",
    "  : await (async () => {",
    "      const { createRequire } = await import('node:module');",
    "      const { pathToFileURL } = await import('node:url');",
    "      return import(pathToFileURL(createRequire(CONFIG.anchor).resolve('undici')).href);",
    "    })();",
    "const controller = new AbortController();",
    "const t0 = performance.now();",
    "const res = await request(CONFIG.url, {",
    "  method: 'GET',",
    "  headersTimeout: 30000,",
    "  bodyTimeout: 30000,",
    "  signal: controller.signal,",
    "});",
    "const headersAt = performance.now() - t0;",
    // Armed only once headers are in, so the abort is guaranteed to land
    // mid-body whatever the launcher's startup time was.
    "let settled = false;",
    "let settledAtAbort = null;",
    "let abortedAt = 0;",
    "const timer = setTimeout(() => {",
    "  settledAtAbort = settled;",
    "  abortedAt = performance.now() - t0;",
    "  controller.abort(REASON);",
    "}, ABORT_AFTER_MS);",
    // A signal-ignoring runtime would leave the read pending forever, out to
    // the 30 s bodyTimeout and past this case's own timeout, with the child
    // still running. The watchdog makes that failure crisp and bounded.
    "const watchdog = setTimeout(() => {",
    "  process.stdout.write(JSON.stringify({ headersAt, settledAtAbort, outcome: { phase: 'hung' } }) + '\\n');",
    "  process.exit(3);",
    "}, 8000);",
    "let outcome;",
    "try {",
    "  const buf = await res.body.arrayBuffer();",
    "  settled = true;",
    "  outcome = { phase: 'body-resolved', bytes: buf.byteLength };",
    "} catch (e) {",
    "  settled = true;",
    "  outcome = {",
    "    phase: 'body-rejected',",
    "    name: e?.name ?? null,",
    "    message: e?.message ?? null,",
    "    sameReason: e === REASON,",
    "    sinceAbortMs: abortedAt === 0 ? null : performance.now() - t0 - abortedAt,",
    "  };",
    "}",
    "clearTimeout(timer);",
    "clearTimeout(watchdog);",
    "process.stdout.write(JSON.stringify({ headersAt, settledAtAbort, outcome }) + '\\n');",
  ].join("\n");

  interface Report {
    headersAt: number;
    settledAtAbort: boolean | null;
    outcome: {
      phase: string;
      name?: string | null;
      message?: string | null;
      sameReason?: boolean;
      sinceAbortMs?: number | null;
      bytes?: number;
    };
  }

  it("undici.request(url, { signal }) aborts a body read mid-stream with the abort reason, as oam's shim and as node", async () => {
    // What this rests on: at or above MIN_OAM_VERSION (0.28.0 here) oam's
    // `undici` module resolves to its own shim, and yaw-mcp's uv download
    // (src/uv-bootstrap.ts fetchWithRedirects) depends on that shim honoring
    // the AbortSignal exactly as node's undici does -- the signal is the
    // 20-minute wall-clock bound on the whole download, and the abort reason
    // is what its catch clauses key on to report a clear timeout. The shim
    // ignored the idle timers and dropped the reason before oam 0.18.0; this
    // pins the CURRENT behavior of the timers' wall-clock companion: an abort
    // fired after headers, while the body is still trickling, must reject the
    // pending read promptly with the SAME Error object. Both halves run the
    // same probe: oam imports `undici` as the broker does (that is the module
    // under contract; under oam a bare import resolves to the shim even with
    // no undici installed), while node resolves the real undici package from
    // this repo's node_modules -- the node control, asserting the property is
    // node's own behavior rather than something the shim invented.
    const anchor = nodePath.join(process.cwd(), "package.json");
    const probePath = writeProbeIn(dir, "abort-mid-body.mjs", PROBE);
    const parse = (r: Run, label: string): Report => {
      // stdout carries the probe's own report (the watchdog's `phase: "hung"`
      // line included), so print both streams rather than an empty stderr.
      expect(r.code, `${label} exit ${r.code}, stdout: ${r.stdout}, stderr: ${r.stderr}`).toBe(0);
      // writeProbeIn appends its own execArgv report line after the probe's,
      // so pick the report by its shape rather than by position.
      const reports: Report[] = [];
      for (const line of r.stdout.split("\n")) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line) as Partial<Report>;
          if (parsed.outcome !== undefined) reports.push(parsed as Report);
        } catch {}
      }
      expect(reports.length, `${label} report lines in stdout:\n${r.stdout}`).toBe(1);
      return reports[0] as Report;
    };
    const report = await withTrickleServer(async (url) => {
      // Same as runBoth: no NODE_OPTIONS, so an outer knob (e.g. one oam
      // refuses at startup, exit 9) cannot fail a case about the abort signal.
      const env = (mode: "oam" | "node"): NodeJS.ProcessEnv => {
        const e: NodeJS.ProcessEnv = { ...process.env, PROBE_CONFIG: JSON.stringify({ url, mode, anchor }) };
        delete e.NODE_OPTIONS;
        return e;
      };
      const [oamRun, nodeRun] = await Promise.all([
        runOam(["run", probePath], env("oam")),
        runNode([probePath], env("node")),
      ]);
      return { oamRun, nodeRun };
    });
    for (const [label, run] of [
      ["oam", report.oamRun],
      ["node", report.nodeRun],
    ] as const) {
      const seen = parse(run, label);
      // The abort landed after headers and before the body settled, so the
      // assertion below is about a mid-stream abort, not a pre-headers timeout
      // or a body that finished on its own.
      expect(seen.headersAt, `${label} headers`).toBeLessThan(3000);
      expect(seen.settledAtAbort, `${label} settled at abort`).toBe(false);
      expect(seen.outcome.phase, `${label} outcome`).toBe("body-rejected");
      // The reason is surfaced verbatim: same object, its message, its name.
      expect(seen.outcome.sameReason, `${label} sameReason`).toBe(true);
      expect(seen.outcome.message, `${label} message`).toBe("deadline");
      expect(seen.outcome.name, `${label} name`).toBe("Error");
      // Promptly: the rejection follows the abort by milliseconds, not by the
      // 30 s idle timers (measured ~2-8 ms on both runtimes). A regression
      // that ignores the signal rejects only when a timer fires -- 30 s out,
      // well past this bound and past the case's own timeout.
      expect(seen.outcome.sinceAbortMs, `${label} sinceAbortMs`).not.toBeNull();
      expect(seen.outcome.sinceAbortMs as number, `${label} sinceAbortMs`).toBeLessThan(3000);
    }
  });
});
