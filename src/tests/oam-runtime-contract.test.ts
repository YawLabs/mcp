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
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stripInternalSecretsFromEnv } from "../internal-secret-env.js";
import { oamHeapOomHint, probeOam, rewriteForOam } from "../oam-spawn.js";

const probe = await probeOam();
const OAM = probe.bin;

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

  // Every node flag scanNodeLaunchFlags lets ride onto `oam run`, run in the
  // shape the rewrite emits (flags before --no-check for a .ts entry, script
  // args after --). A flag oam refuses would exit 2 with a clap error; one it
  // accepts but drops would be missing from execArgv.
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
    // The env-file entries name a FILE: the <env> placeholder becomes the
    // absolute path of the .env beforeAll wrote, because oam resolves the
    // value against the spawn's cwd -- the repo, where a bare `.env` exits 9
    // before the entry runs. --title takes any non-empty value.
    "--env-file=<env>",
    "--env-file-if-exists=<env>",
  ];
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
