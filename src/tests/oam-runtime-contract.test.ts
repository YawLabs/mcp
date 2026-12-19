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
  "--title=sidecar",
  // The env-file entries name a FILE. Both runtimes resolve a relative
  // value against the spawn's cwd (measured identical on node 26.13.1 and
  // oam 0.22.0), and that cwd is whatever machine the suite runs on -- so
  // the <env> placeholder pins the ABSOLUTE path of the .env beforeAll
  // wrote. --title takes any non-empty value.
  "--env-file=<env>",
  "--env-file-if-exists=<env>",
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

  it("--enable-source-maps: oam refuses it without running the entry, node runs it", async () => {
    const probe = writeProbe("esm.mjs");
    const { oam, node } = await runBoth("--enable-source-maps", probe);
    // The reason is "refused-by-oam": a non-zero exit and the entry's report
    // line ABSENT from stdout -- the entry never ran. The sentinel, not
    // stdout === "", is the property that matters: a refusal must not
    // half-run a sidecar's entry, while an oam notice printed to stdout on
    // some other platform would be fine. (Same shape as the execArgv-drop
    // case's not.toContain("ran"), line ~195.)
    expect(oam.code, `oam stderr: ${oam.stderr}`).not.toBe(0);
    expect(oam.stdout).not.toContain("execArgv");
    // The node control keeps the case honest: if node ever refuses the flag
    // too, it no longer belongs to a node launch and the reason needs
    // re-wording -- fail loudly here rather than let the pair drift.
    expect(node.code, `node stderr: ${node.stderr}`).toBe(0);
    JSON.parse(node.stdout);
  });

  it("--pending-deprecation: both run the entry, node emits DEP0111 and oam does not", async () => {
    const probe = writeProbe("pd.mjs", "try { process.binding('util'); } catch {}");
    const { oam, node } = await runBoth("--pending-deprecation", probe);
    expect(oam.code, `oam stderr: ${oam.stderr}`).toBe(0);
    expect(node.code, `node stderr: ${node.stderr}`).toBe(0);
    JSON.parse(oam.stdout);
    JSON.parse(node.stdout);
    // The reason is "effect-diverges": node's flag turns process.binding()
    // into a printed DEP0111; oam's copy does not. A floor raise that makes
    // oam emit it (or node drop it) converges the effects and voids the
    // reason -- the flag then needs a fresh by-hand measurement before it
    // could move to the allowlist.
    expect(node.stderr).toContain("DEP0111");
    expect(oam.stderr).not.toContain("DEP0111");
  });

  it("--process-timeout: oam enforces it but leaves it out of execArgv", async () => {
    // The oam half of the claim is node-independent -- the exclusion's whole
    // reason lives here, and the suite's engines floor is node 20, so this
    // case must NOT be gated on the local node's version: gated, a node-20
    // runner silently stops re-measuring the exclusion (the gap the
    // coverage pass found).
    const probe = writeProbe("pt.mjs");
    const { oam } = await runBoth("--process-timeout=30s", probe);
    // oam accepts and runs the entry (the watchdog itself is oam's behavior;
    // this case is only about the reflection).
    expect(oam.code, `oam stderr: ${oam.stderr}`).toBe(0);
    const oamSeen = JSON.parse(oam.stdout) as { execArgv: string[] };
    // The reason is "execArgv-dropped": oam runs the launch but the flag is
    // absent from execArgv, where node puts what it parsed. Stale when oam
    // starts reflecting it -- then the flag belongs on the allowlist, after
    // its effect is verified by hand.
    expect(oamSeen.execArgv).not.toContain("--process-timeout=30s");
  });

  it.skipIf(NODE_MAJOR < 26)(
    "--process-timeout: node 26 reflects it in execArgv (the divergence's other half)",
    async () => {
      // The node half needs node 26 -- the flag does not exist below it, and
      // an older node's parse-time refusal is a launcher the claim is not
      // about. Split from the oam half above so only THIS case is skipped on
      // a node-20 runner, never the exclusion's own re-measurement.
      const probe = writeProbe("pt-node.mjs");
      const { node } = await runBoth("--process-timeout=30s", probe);
      expect(node.code, `node stderr: ${node.stderr}`).toBe(0);
      const nodeSeen = JSON.parse(node.stdout) as { execArgv: string[] };
      expect(nodeSeen.execArgv).toContain("--process-timeout=30s");
    },
  );
});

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
    // What this rests on: at or above MIN_OAM_VERSION (0.26.0 here) oam's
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
