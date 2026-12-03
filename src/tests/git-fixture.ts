// Shared fixtures for the git-source suites: an isolated git env, file://
// bare repos to clone from, and a zero-dependency stdio MCP server package
// that `npm ci` installs and `npm run build` builds with no network. Also the
// package-manager stand-in, the ssh shim and the undeletable-directory hold
// that more than one suite uses.

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll } from "vitest";
import type { RunNpmOptions } from "../sidecars-cmd.js";

const tmpRoots: string[] = [];

/** A fresh temp dir, deleted when the importing file's tests finish. */
export function newTmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tmpRoots.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

// Isolated git: no user or system config, no caller GIT_* (a hook's GIT_DIR
// would otherwise send these fixtures into the operator's repository).
const gitHome = newTmp("git-src-gitcfg-");
writeFileSync(join(gitHome, "config"), "");
export const GIT_ENV = {
  GIT_CONFIG_GLOBAL: join(gitHome, "config"),
  GIT_CONFIG_NOSYSTEM: "1",
  XDG_CONFIG_HOME: gitHome,
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
export function baseEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("GIT_")));
}
export const ENV: NodeJS.ProcessEnv = { ...baseEnv(), ...GIT_ENV };

/**
 * Real npm / pnpm / yarn installs in the importing file run under a throwaway
 * cache, user config and store instead of the developer's (~/.npmrc, the npm
 * cache and its logs, the yarn cache, the pnpm store). Set on process.env, not
 * on ENV: the install and build children start from process.env plus a small
 * overlay (defaultRunNpm), and `env: ENV` reaches only the git children.
 * Applied for the whole file (beforeAll) and restored after it.
 */
export function isolatePackageManagers(): void {
  const dir = newTmp("git-src-pm-");
  const userconfig = join(dir, "npmrc");
  writeFileSync(userconfig, "");
  const vars: Record<string, string> = {
    npm_config_cache: join(dir, "npm-cache"),
    npm_config_userconfig: userconfig,
    // pnpm's own prefix (pnpm 12 reads no other). Not npm_config_store_dir:
    // npm 11 warns 'Unknown env config "store-dir"' into every build log.
    pnpm_config_store_dir: join(dir, "pnpm-store"),
    YARN_CACHE_FOLDER: join(dir, "yarn-cache"),
    YARN_GLOBAL_FOLDER: join(dir, "yarn-global"),
  };
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const [k, v] of Object.entries(vars)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
  });
  afterAll(() => {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

export function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = ENV): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A minimal stdio MCP server: answers initialize and tools/list. */
export const SERVER_JS = `const rl = require("node:readline").createInterface({ input: process.stdin });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fx", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }] } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;
export const BUILD_JS = `const fs = require("node:fs");
fs.mkdirSync("dist", { recursive: true });
fs.copyFileSync("src/server.js", "dist/index.js");
`;

export function packageJson(extra: Record<string, unknown> = {}): string {
  return JSON.stringify(
    { name: "fx-server", version: "1.0.0", bin: "dist/index.js", scripts: { build: "node build.js" }, ...extra },
    null,
    2,
  );
}
export const NPM_LOCK = JSON.stringify({
  name: "fx-server",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: { "": { name: "fx-server", version: "1.0.0", bin: { "fx-server": "dist/index.js" } } },
});

export interface Repo {
  work: string;
  bare: string;
  url: string;
  commit(files: Record<string, string>, message?: string): string;
}

/** A work tree plus the bare repo it pushes to; `url` is the bare's file:// URL. */
export function makeRepo(files: Record<string, string>, root = newTmp("git-src-repo-")): Repo {
  const work = join(root, "work");
  const bare = join(root, "srv", "acme", "fx.git");
  mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  git(work, ["config", "core.autocrlf", "false"]);
  mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare", "-b", "main"]);
  git(work, ["remote", "add", "origin", bare]);
  const repo: Repo = {
    work,
    bare,
    url: pathToFileURL(bare).href,
    commit(next, message = "change") {
      for (const [rel, body] of Object.entries(next)) {
        const file = join(work, ...rel.split("/"));
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, body);
      }
      git(work, ["add", "-A"]);
      git(work, ["commit", "-q", "-m", message]);
      git(work, ["push", "-q", "origin", "HEAD:main", "--tags"]);
      return git(work, ["rev-parse", "HEAD"]);
    },
  };
  repo.commit(files, "initial");
  return repo;
}

export const NPM_FILES = {
  "package.json": packageJson(),
  "package-lock.json": NPM_LOCK,
  "build.js": BUILD_JS,
  "src/server.js": SERVER_JS,
};

/**
 * Lay down what a finished build looks like on disk without running one: the
 * checkout's `.git/HEAD`, the entry file and, written after both, the
 * `<sha12>.built` marker outside the checkout. Returns the build directory.
 */
export function fakeFinishedBuild(
  dir: string,
  commit: string,
  opts: { subdir?: string; entry?: string; marker?: Record<string, unknown> } = {},
): string {
  const entry = opts.entry ?? "index.js";
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), `${commit}\n`);
  const pkg = join(dir, ...(opts.subdir ?? "").split("/").filter(Boolean));
  const entryFile = join(pkg, ...entry.split("/"));
  mkdirSync(join(entryFile, ".."), { recursive: true });
  writeFileSync(entryFile, "");
  const marker = {
    url: "file:///repo",
    commit,
    ...(opts.subdir ? { subdir: opts.subdir } : {}),
    entry,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pm: "npm",
    pmVersion: "10.0.0",
    builtAt: "2026-11-04T00:00:00.000Z",
    ...opts.marker,
  };
  writeFileSync(`${dir}.built`, JSON.stringify(marker));
  return dir;
}

/** Stands in for npm: install is a no-op, `run build` does what the fixture's
 *  build.js does (or fails like a type error, with `failBuild`), and
 *  `--version` answers. Records every call in `calls`. */
export function fakePm(calls: string[][], failBuild = false) {
  return async (args: string[], cwd: string, opts: RunNpmOptions): Promise<number> => {
    calls.push(args);
    if (args.includes("--version")) {
      opts.output?.("10.9.0\n");
      return 0;
    }
    if (args.includes("build")) {
      if (failBuild) {
        opts.output?.("error TS2304: cannot find name\n");
        return 2;
      }
      mkdirSync(join(cwd, "dist"), { recursive: true });
      copyFileSync(join(cwd, "src", "server.js"), join(cwd, "dist", "index.js"));
    }
    return 0;
  };
}

/** An ssh stand-in for GIT_SSH_COMMAND that serves the bare repos under
 *  `repo`'s server root: git runs `<cmd> [opts] host "git-upload-pack
 *  '<path>'"`, and the shim runs upload-pack on `<srv>/<path>`. Returns the
 *  env to pass: ENV plus the shim. */
export function sshShimEnv(repo: Repo): NodeJS.ProcessEnv {
  const srv = join(repo.bare, "..", "..");
  const shim = join(newTmp("git-src-ssh-"), "ssh-shim.sh");
  writeFileSync(
    shim,
    [
      "#!/bin/sh",
      "for last; do :; done",
      `root='${srv.replace(/\\/g, "/")}'`,
      `path=\${last#*\\'}`,
      `path=\${path%\\'}`,
      "path=${path#/}",
      'exec git upload-pack "$root/$path"',
      "",
    ].join("\n"),
  );
  return { ...ENV, GIT_SSH_COMMAND: `sh '${shim.replace(/\\/g, "/")}'`, GIT_SSH_VARIANT: "simple" };
}

/** holdUndeletable cannot hold here: root ignores directory modes, so the
 *  read-only directory it relies on off Windows can still be emptied. A case
 *  that needs a delete to FAIL skips on it. */
export const CANNOT_HOLD_UNDELETABLE = process.platform !== "win32" && process.geteuid?.() === 0;

/** Make `dir` impossible to delete until the returned release runs: on
 *  Windows another process holds a file in it open with no sharing (EBUSY,
 *  as a running server's native addon does); elsewhere the directory is made
 *  read-only, so its entries cannot be unlinked (not as root: see
 *  CANNOT_HOLD_UNDELETABLE). */
export async function holdUndeletable(dir: string): Promise<() => Promise<void>> {
  const held = join(dir, "held.bin");
  writeFileSync(held, "x");
  if (process.platform !== "win32") {
    chmodSync(dir, 0o555);
    return async () => chmodSync(dir, 0o755);
  }
  const child = spawn(
    "powershell",
    ["-NoProfile", "-Command", '$h=[IO.File]::Open($env:HELD,"Open","Read","None"); Start-Sleep 60'],
    { env: { ...process.env, HELD: held }, stdio: "ignore" },
  );
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      closeSync(openSync(held, "r+"));
    } catch {
      break;
    }
    if (Date.now() > deadline) throw new Error("could not lock the file");
    await new Promise((r) => setTimeout(r, 100));
  }
  return async () => {
    child.kill();
    await new Promise((r) => setTimeout(r, 500));
  };
}
