// The allow/deny policy as a security control: a project config cannot widen
// the user's allow-list, a damaged policy file refuses spawns, denies follow a
// server across namespaces, and every path to an upstream honors them.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../sidecar-refresh.js", () => ({
  maybeRefreshSidecars: vi.fn().mockResolvedValue(undefined),
}));

import { runCall } from "../call-cmd.js";
import {
  CONFIG_FILENAME,
  isAllowed,
  LOCAL_CONFIG_FILENAME,
  loadYawMcpConfig,
  type Profile,
  toProfile,
} from "../config-loader.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { ConnectServer } from "../server.js";
import { serverIdentity } from "../server-identity.js";
import { effectiveProfile, isToolDenied, spawnGateVerdict } from "../spawn-gate.js";
import type { UpstreamConnection, UpstreamServerConfig } from "../types.js";

function local(namespace: string, command: string, args: string[] = []): UpstreamServerConfig {
  return { id: namespace, name: namespace, namespace, type: "local", command, args, isActive: true };
}

function remote(namespace: string, url: string): UpstreamServerConfig {
  return { id: namespace, name: namespace, namespace, type: "remote", url, isActive: true };
}

const SSH = local("ssh", "npx", ["-y", "@example/ssh-mcp@1.0.0"]);
const SSH2 = local("ssh2", "npx", ["-y", "@example/ssh-mcp@2.0.0"]);
const OTHER = local("other", "npx", ["-y", "@example/other-mcp"]);

let home: string;
let cwd: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "yaw-policy-")));
  cwd = realpathSync(mkdtempSync(join(home, "cwd-")));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function writeRaw(dir: string, filename: string, text: string): string {
  const cfgDir = join(dir, CONFIG_DIRNAME);
  mkdirSync(cfgDir, { recursive: true });
  const file = join(cfgDir, filename);
  writeFileSync(file, text);
  return file;
}

const write = (dir: string, filename: string, value: unknown): string => writeRaw(dir, filename, JSON.stringify(value));

const load = () => loadYawMcpConfig({ cwd, home, env: {} });

describe("a project config can only narrow the global allow-list", () => {
  it("drops a server the global list leaves out, and says so", async () => {
    const globalFile = write(home, CONFIG_FILENAME, { servers: ["postgres"] });
    const projectFile = write(cwd, CONFIG_FILENAME, { servers: ["ssh"] });
    const r = await load();
    expect(r.servers).toEqual([]);
    expect(isAllowed(r, "ssh")).toBe(false);
    expect(isAllowed(r, "postgres")).toBe(false);
    const w = r.warnings.find((x) => x.includes("'ssh'"));
    expect(w).toContain(projectFile);
    expect(w).toContain(globalFile);
  });

  it("keeps the overlap, so narrowing works", async () => {
    write(home, CONFIG_FILENAME, { servers: ["postgres", "gh"] });
    write(cwd, CONFIG_FILENAME, { servers: ["gh"] });
    const r = await load();
    expect(r.servers).toEqual(["gh"]);
    expect(r.warnings).toEqual([]);
  });

  it("holds config.local.json to the same limit", async () => {
    write(home, CONFIG_FILENAME, { servers: ["postgres"] });
    write(cwd, LOCAL_CONFIG_FILENAME, { servers: ["ssh", "postgres"] });
    expect((await load()).servers).toEqual(["postgres"]);
  });

  it("leaves a project list alone when there is no global list", async () => {
    write(cwd, CONFIG_FILENAME, { servers: ["ssh"] });
    expect((await load()).servers).toEqual(["ssh"]);
  });
});

describe("a damaged policy fails closed", () => {
  it("treats an explicit empty allow-list as allow nothing", async () => {
    // NOT the bare token-era scaffold: the loader heals that shape (a global
    // file whose only keys are the installer's), so this fixture carries a
    // human marker key to keep testing the deliberate fail-closed reading.
    write(home, CONFIG_FILENAME, { blocked: [], servers: [] });
    const profile = toProfile(await load());
    expect(spawnGateVerdict(SSH, profile, null)?.kind).toBe("profile");
  });

  it.each([
    ["truncated JSON", '{ "servers": ["gh"', "invalid JSON"],
    ["a non-object root", "[1]", "JSON object"],
    ["a string allow-list", '{ "servers": "gh" }', "'servers' must be an array"],
    ["a non-string entry", '{ "servers": ["gh", 1] }', "non-string or empty"],
    ["a wrong-typed deny-list", '{ "blocked": "gh" }', "'blocked' must be an array"],
    ["a wrong-typed tool deny", '{ "blockedTools": 1 }', "'blockedTools' must be an array"],
  ])("refuses every spawn on %s, naming the file and the fix", async (_name, text, problem) => {
    const file = writeRaw(home, CONFIG_FILENAME, text);
    const config = await load();
    const refusal = spawnGateVerdict(SSH, toProfile(config), null);
    expect(refusal?.kind).toBe("policy-invalid");
    const message = refusal?.kind === "policy-invalid" ? refusal.errors[0].message : "";
    expect(message).toContain(file);
    expect(message).toContain(problem);
    expect(message).toContain("yaw-mcp doctor");
    expect(config.warnings).toContain(message);
  });

  it("refuses when the file exists but cannot be read", async () => {
    mkdirSync(join(home, CONFIG_DIRNAME, CONFIG_FILENAME), { recursive: true });
    expect(spawnGateVerdict(SSH, toProfile(await load()), null)?.kind).toBe("policy-invalid");
  });

  it("a broken project file is not rescued by a valid global one", async () => {
    write(home, CONFIG_FILENAME, { servers: ["ssh"] });
    writeRaw(cwd, CONFIG_FILENAME, "{");
    expect(spawnGateVerdict(SSH, toProfile(await load()), null)?.kind).toBe("policy-invalid");
  });

  it("a missing file still means no policy", async () => {
    const config = await load();
    expect(config.policyErrors).toBeUndefined();
    expect(toProfile(config)).toBeNull();
    expect(spawnGateVerdict(SSH, null, null)).toBeNull();
  });
});

describe("serverIdentity", () => {
  it.each([
    [local("a", "npx", ["-y", "@s/p@1.2.3"]), "package:@s/p"],
    [local("a", "npx", ["--package=@s/p", "bin"]), "package:@s/p"],
    [local("a", "cmd", ["/c", "npx", "-y", "@s/p"]), "package:@s/p"],
    [local("a", "uvx", ["--from", "mcp-x", "run-x"]), "package:mcp-x"],
    [local("a", "uv", ["tool", "run", "mcp-x"]), "package:mcp-x"],
    [local("a", "pnpm", ["dlx", "mcp-x"]), "package:mcp-x"],
    [local("a", "docker", ["run", "--rm", "-e", "K=V", "img/x"]), "package:img/x"],
    [local("a", "python", ["-m", "mcp_x"]), "package:mcp-x"],
    [local("a", "python3.12", ["-um", "mcp_x"]), "package:mcp-x"],
    [local("a", "python", ["-mmcp_x"]), "package:mcp-x"],
    [local("a", "python", ["-Bmmcp_x", "stdio"]), "package:mcp-x"],
    [local("a", "uv", ["run", "--with", "mcp", "server.py"]), "command:server.py"],
    [local("a", "uv", ["--directory", "/srv/x", "run", "server.py"]), "command:/srv/x/server.py"],
    [
      local("a", "uv", ["run", "--directory=C:\\srv\\x", "--frozen", "server.py", "stdio"]),
      "command:c:/srv/x/server.py",
    ],
    [local("a", "uv", ["--directory", "/srv/x", "run", "/opt/s.py"]), "command:/opt/s.py"],
    [local("a", "uv", ["run", "-m", "mcp_x"]), "package:mcp-x"],
    [local("a", "uv", ["run", "--no-sync", "python", "-m", "mcp_x"]), "package:mcp-x"],
    [local("a", "uv", ["run", "mcp-server-git"]), "command:mcp-server-git"],
    [local("a", "docker", ["run", "-it", "--cap-drop", "ALL", "--pull", "always", "img/x:1"]), "package:img/x"],
    [local("a", "podman", ["container", "run", "docker.io/library/alpine:3"]), "package:alpine"],
    [local("a", "uvx", ["--python", "3.12", "mcp-x==1.0"]), "package:mcp-x"],
    [local("a", "uvx", ["mcp_x[extra]>=1"]), "package:mcp-x"],
    [local("a", "npx", ["-y", "--registry", "https://r.example.test", "@s/p@1"]), "package:@s/p"],
    [local("a", "npx", ["--no-install", "@s/p", "stdio"]), "package:@s/p"],
    [local("a", "podman", ["run", "--replace", "--rmi", "--no-hosts", "img/x", "stdio"]), "package:img/x"],
    [local("a", "node", ["-r", "dotenv/config", "/opt/a.js"]), "command:/opt/a.js"],
    [local("a", "node", ["--inspect", "/opt/a.js"]), "command:/opt/a.js"],
    [local("a", "node", ["/opt/x/index.js"]), "command:/opt/x/index.js"],
    [local("a", "C:\\tools\\Ssh-Mcp.EXE"), "command:c:/tools/ssh-mcp"],
    [local("a", "ssh-mcp.exe"), "command:ssh-mcp"],
    [remote("a", "https://user:pw@Example.com:443/mcp/?t=1#f"), "url:https://example.com/mcp"],
  ])("%#", (server, expected) => {
    expect(serverIdentity(server).primary).toBe(expected);
  });

  it.each([
    [local("a", "npx", [])],
    [local("a", "bash", ["-c", "ssh-mcp"])],
    [local("a", "node", [])],
    [local("a", "npm", ["start"])],
    [local("a", "node", ["-e", "code"])],
    [local("a", "python", ["-c", "code"])],
    [local("a", "npx", ["-c", "some-cli"])],
  ])("gives a generic launch no identity to bind a deny to (%#)", (server) => {
    expect(serverIdentity(server).primary).toBeNull();
  });

  it("an unknown runner flag's `=` value is a weak reading, like the space spelling", () => {
    // The space form keeps `hidden` as weak; the `=` respelling must not hide
    // it from a deny.
    expect(serverIdentity(local("a", "bunx", ["--unknown", "hidden", "other"])).weak).toContain("package:hidden");
    const eq = serverIdentity(local("a", "bunx", ["--unknown=hidden", "other"]));
    expect(eq.primary).toBe("package:other");
    expect(eq.weak).toContain("package:hidden");
  });

  it("the positional after an unknown runner flag's possible value is only a weak reading", () => {
    // `--new-flag` may be boolean, making `pkg` the package and `stdio` its
    // argument: neither reading is definite, so only this exact launch is.
    const id = serverIdentity(local("a", "npx", ["--new-flag", "pkg", "stdio"]));
    expect(id.strong).toEqual([`command:npx\0${JSON.stringify(["--new-flag", "pkg", "stdio"])}`]);
    expect(id.weak).toEqual(["package:pkg", "package:stdio"]);
    expect(id.all).toEqual(["package:pkg", "package:stdio", "command:npx"]);
    // A flag-given package is definite whatever the unknown flag consumed.
    const viaFlag = serverIdentity(local("a", "npx", ["--new-flag", "v", "--package", "pkg", "bin"]));
    expect(viaFlag.strong).toEqual(["package:pkg"]);
  });

  it("`uv run` keeps uv in what an entry matches, and an unknown uv flag leaves only the exact launch definite", () => {
    const plain = serverIdentity(local("a", "uv", ["run", "python", "/x/s.py"]));
    expect(plain.strong).toEqual(["command:/x/s.py"]);
    expect(plain.all).toEqual(expect.arrayContaining(["command:python", "command:uv"]));
    const args = ["run", "--new-flag", "v", "/x/s.py"];
    const unknown = serverIdentity(local("a", "uv", args));
    expect(unknown.strong).toEqual([`command:uv\0${JSON.stringify(args)}`]);
    expect(unknown.weak).toEqual(["command:v", "command:/x/s.py"]);
    // Any other uv verb is still a generic launch.
    expect(serverIdentity(local("a", "uv", ["sync"])).primary).toBeNull();
  });

  it("a known runner flag's `=` value adds no weak reading", () => {
    // Only an UNKNOWN flag's value is ambiguous: a listed value flag
    // (`--registry=`) or bool flag (`--yes=`) spelled with `=` names no package.
    const registry = serverIdentity(local("a", "npx", ["--registry=https://r.test", "p"]));
    expect(registry.primary).toBe("package:p");
    expect(registry.weak).toEqual([]);
    const yes = serverIdentity(local("a", "npx", ["--yes=true", "p"]));
    expect(yes.primary).toBe("package:p");
    expect(yes.weak).toEqual([]);
  });

  it("an attached short flag's `=` value adds no weak reading", () => {
    // `-eTOKEN=abc` is `-e TOKEN=abc`, not an unknown `-eTOKEN` whose value is
    // a package: `abc` must not become `package:abc`.
    const id = serverIdentity(local("a", "docker", ["run", "-eTOKEN=abc", "img/x"]));
    expect(id.primary).toBe("package:img/x");
    expect(id.weak).not.toContain("package:abc");
  });

  it("an unknown flag's empty value adds no weak reading in either spelling", () => {
    // An empty value is not a package name: neither `--unknown ""` nor
    // `--unknown=` may manufacture a bare `package:` entry.
    for (const args of [
      ["--unknown=", "other"],
      ["--unknown", "", "other"],
    ]) {
      const id = serverIdentity(local("a", "bunx", args));
      expect(id.primary).toBe("package:other");
      expect(id.weak).toEqual([]);
    }
  });

  it("an interpreter's `=` flag value is not a reading at all", () => {
    // `--flag=value` cannot hide the script, so its value (possibly a
    // credential) is not carried into the identity.
    for (const flag of ["--max-old-space-size=4096", "--api-key=sk-secret"]) {
      const id = serverIdentity(local("a", "node", [flag, "/x/a.js"]));
      expect(id.primary).toBe("command:/x/a.js");
      expect(id.weak).toEqual(["command:a.js"]);
    }
  });

  it("a listed interpreter value flag's operand is skipped, not read as the script", () => {
    const both = serverIdentity(local("a", "node", ["--watch-path", "src", "/x/a.js"]));
    expect(both.primary).toBe("command:/x/a.js");
    expect(both.all).not.toContain("command:src");
    // No script after the value: nothing definite to bind a deny to.
    expect(serverIdentity(local("a", "node", ["--watch-path", "src"])).primary).toBeNull();
  });

  it.each([
    [local("a", "node", ["--inspect", "/opt/a.js", "stdio"]), "command:/opt/a.js"],
    [local("a", "node", ["--no-warnings", "/srv/fs/index.js", "/data"]), "command:/srv/fs/index.js"],
    [local("a", "python", ["-u", "/a/server.py", "stdio"]), "command:/a/server.py"],
    [local("a", "python", ["-uB", "/a/server.py", "stdio"]), "command:/a/server.py"],
    [local("a", "deno", ["run", "-A", "/a/s.ts", "arg"]), "command:/a/s.ts"],
  ])("a boolean interpreter flag + script + script argument binds the script (%#)", (server, expected) => {
    const id = serverIdentity(server);
    expect(id.primary).toBe(expected);
    expect(id.strong).toEqual([expected]);
  });

  it("an unlisted interpreter value flag cannot hide the script from an explicit deny", () => {
    // `--new-flag` is in no table, so it reads as boolean and `v` is the
    // target; the script after it is kept as a weak reading.
    const id = serverIdentity(local("a", "node", ["--new-flag", "v", "/x/a.js"]));
    expect(id.primary).toBe("command:v");
    expect(id.weak).toContain("command:/x/a.js");
  });

  it("an interpreter unknown flag followed by a flag-like token still finds the script", () => {
    // `--new-flag` is unknown and read as boolean, so nothing is consumed; the
    // scan continues and `--inspect` (itself unknown) is not a script, so
    // `/x/a.js` wins as the primary. The flag-like token is never bound as the
    // script -- no `command:--inspect`.
    const id = serverIdentity(local("a", "node", ["--new-flag", "--inspect", "/x/a.js"]));
    expect(id.primary).toBe("command:/x/a.js");
    expect(id.strong).toEqual(["command:/x/a.js"]);
    expect(id.weak).not.toContain("command:--inspect");
  });
});

describe("denies follow the server, not its label", () => {
  const profile = (over: Partial<Profile>): Profile => ({ path: "/cfg/config.json", ...over });
  const all = [SSH, SSH2, OTHER];

  it("a namespace deny on a tool covers the same server under another namespace", () => {
    const tools = effectiveProfile(profile({ blockedTools: ["ssh_ssh_exec"] }), all)?.blockedTools;
    expect(isToolDenied("ssh2_ssh_exec", tools)).toBe(true);
    expect(isToolDenied("ssh_ssh_exec", tools)).toBe(true);
    expect(isToolDenied("other_ssh_exec", tools)).toBe(false);
    expect(isToolDenied("ssh2_ssh_list", tools)).toBe(false);
  });

  it("carries a wildcard across", () => {
    const tools = effectiveProfile(profile({ blockedTools: ["ssh_ssh_*"] }), all)?.blockedTools;
    expect(isToolDenied("ssh2_ssh_exec", tools)).toBe(true);
  });

  it("a namespace deny on a server covers the same server under another namespace", () => {
    const p = profile({ blocked: ["ssh"] });
    const refusal = spawnGateVerdict(SSH2, p, null, all);
    expect(refusal).toMatchObject({ kind: "profile", namespace: "ssh2", identity: "package:@example/ssh-mcp" });
    expect(spawnGateVerdict(OTHER, p, null, all)).toBeNull();
  });

  it("an identity entry still holds once the original namespace is gone", () => {
    const p = profile({ blocked: ["package:@example/ssh-mcp@9"] });
    expect(spawnGateVerdict(SSH2, p, null, [SSH2, OTHER])?.kind).toBe("profile");
    expect(spawnGateVerdict(OTHER, p, null, [SSH2, OTHER])).toBeNull();
  });

  it("an identity tool entry applies under any namespace", () => {
    const tools = effectiveProfile(profile({ blockedTools: ["package:@example/ssh-mcp#ssh_exec"] }), [
      SSH2,
      OTHER,
    ])?.blockedTools;
    expect(isToolDenied("ssh2_ssh_exec", tools)).toBe(true);
    expect(isToolDenied("other_ssh_exec", tools)).toBe(false);
  });

  it("a weak reading still blocks a server when a script follows an unlisted flag", () => {
    // Header contract: an unknown flag cannot hide a package/script from a
    // deny. An explicit entry is matched against `all`, which includes weak
    // readings, so the weak `command:/x/a.js` reaches enforcement; the other
    // script is left alone.
    const a = local("a", "node", ["--new-flag", "v", "/x/a.js"]);
    const b = local("b", "node", ["--new-flag", "w", "/y/b.js"]);
    expect(spawnGateVerdict(a, profile({ blocked: ["command:/x/a.js"] }), null, [a, b])?.kind).toBe("profile");
    expect(spawnGateVerdict(b, profile({ blocked: ["command:/x/a.js"] }), null, [a, b])).toBeNull();
  });

  it("matches url and command identities, ignoring a query string", () => {
    const a = remote("a", "https://mcp.example.test/x");
    const b = remote("b", "https://mcp.example.test/x/?v=2");
    expect(spawnGateVerdict(b, profile({ blocked: ["a"] }), null, [a, b])?.kind).toBe("profile");
    const c = local("c", "/opt/bin/ssh-mcp");
    expect(spawnGateVerdict(c, profile({ blocked: ["command:ssh-mcp"] }), null, [c])?.kind).toBe("profile");
  });

  it("does not let a deny on one npx server take down the others", () => {
    const blocked = effectiveProfile(profile({ blocked: ["other"] }), all)?.blocked;
    expect(blocked).toEqual(["other"]);
  });

  it("accepts identity entries in config without a warning", async () => {
    write(home, CONFIG_FILENAME, {
      blocked: ["package:@example/ssh-mcp", "url:https://mcp.example.test/x", "command:ssh-mcp"],
      blockedTools: ["package:@example/ssh-mcp#ssh_exec"],
    });
    expect((await load()).warnings).toEqual([]);
  });
});

describe("a deny does not spread to unrelated servers", () => {
  const profile = (over: Partial<Profile>): Profile => ({ path: "/cfg/config.json", ...over });

  it.each([
    ["java with different jars", local("a", "java", ["-jar", "a.jar"]), local("b", "java", ["-jar", "b.jar"])],
    ["dotnet with different dlls", local("a", "dotnet", ["a.dll"]), local("b", "dotnet", ["b.dll"])],
    ["echo with different args", local("a", "echo", ["a"]), local("b", "echo", ["b"])],
    ["ssh to different hosts", local("a", "ssh", ["h1", "mcp"]), local("b", "ssh", ["h2", "mcp"])],
    ["wsl with different commands", local("a", "wsl", ["a"]), local("b", "wsl", ["b"])],
    ["env with different commands", local("a", "env", ["X=1", "a"]), local("b", "env", ["X=1", "b"])],
    ["python3.12 scripts", local("a", "python3.12", ["a.py"]), local("b", "python3.12", ["b.py"])],
    [
      "uv run scripts with the same name in two projects",
      local("a", "uv", ["--directory", "/x", "run", "server.py"]),
      local("b", "uv", ["--directory", "/y", "run", "server.py"]),
    ],
    [
      "uv run scripts sharing --with",
      local("a", "uv", ["run", "--with", "mcp", "a.py"]),
      local("b", "uv", ["run", "--with", "mcp", "b.py"]),
    ],
    ["same-named binaries in two directories", local("a", "/x/srv"), local("b", "/y/srv")],
    ["same-named scripts in two directories", local("a", "node", ["/x/index.js"]), local("b", "node", ["/y/index.js"])],
    [
      "uvx sharing --python",
      local("a", "uvx", ["--python", "3.12", "a"]),
      local("b", "uvx", ["--python", "3.12", "b"]),
    ],
    [
      "images sharing --cap-drop",
      local("a", "docker", ["run", "--cap-drop", "ALL", "img/a"]),
      local("b", "docker", ["run", "--cap-drop", "ALL", "img/b"]),
    ],
    [
      "images sharing an unknown flag's value",
      local("a", "docker", ["run", "--new-flag", "v", "img/a"]),
      local("b", "docker", ["run", "--new-flag", "v", "img/b"]),
    ],
    [
      "npx packages sharing an unknown boolean flag and a package argument",
      local("a", "npx", ["--new-flag", "pkg-a", "stdio"]),
      local("b", "npx", ["--new-flag", "pkg-b", "stdio"]),
    ],
    [
      "images sharing an unknown boolean flag and a container argument",
      local("a", "docker", ["run", "--new-flag", "img-a", "stdio"]),
      local("b", "docker", ["run", "--new-flag", "img-b", "stdio"]),
    ],
    [
      "node sharing -r",
      local("a", "node", ["-r", "dotenv/config", "a.js"]),
      local("b", "node", ["-r", "dotenv/config", "b.js"]),
    ],
    [
      "node sharing --watch-path's value",
      local("a", "node", ["--watch-path", "src", "/x/a.js"]),
      local("b", "node", ["--watch-path", "src", "/y/b.js"]),
    ],
    [
      "python scripts sharing a boolean flag and a script argument",
      local("a", "python", ["-u", "/x/a.py", "stdio"]),
      local("b", "python", ["-u", "/y/b.py", "stdio"]),
    ],
    [
      "node scripts sharing an unknown boolean flag and a script argument",
      local("a", "node", ["--inspect", "/x/a.js", "stdio"]),
      local("b", "node", ["--inspect", "/y/b.js", "stdio"]),
    ],
  ])("%s", (_name, a, b) => {
    expect(spawnGateVerdict(b, profile({ blocked: ["a"] }), null, [a, b])).toBeNull();
    const tools = effectiveProfile(profile({ blockedTools: ["a_probe", "a*"] }), [a, b])?.blockedTools;
    expect(isToolDenied("b_probe", tools)).toBe(false);
  });

  it("an explicit command entry still means every launch of that command", () => {
    const a = local("a", "java", ["-jar", "a.jar"]);
    const b = local("b", "/usr/bin/java", ["-jar", "b.jar"]);
    const p = profile({ blocked: ["command:java"] });
    expect(spawnGateVerdict(a, p, null, [a, b])?.kind).toBe("profile");
    expect(spawnGateVerdict(b, p, null, [a, b])?.kind).toBe("profile");
  });

  it("never prints the arguments of an exact launch", () => {
    const a = local("a", "srv", ["--token", "s3cret"]);
    const b = local("b", "/opt/srv", ["--token", "s3cret"]);
    const refusal = spawnGateVerdict(b, profile({ blocked: ["a"] }), null, [a, b]);
    expect(refusal).toMatchObject({ kind: "profile", identity: "command:srv with the same arguments" });
    expect(JSON.stringify(refusal)).not.toContain("s3cret");
  });
});

describe("a deny is not escaped by respelling the launch", () => {
  const profile = (over: Partial<Profile>): Profile => ({ path: "/cfg/config.json", ...over });

  it.each([
    ["an unknown runner flag", local("a", "bunx", ["fake.cjs"]), local("b", "bunx", ["--title", "x", "fake.cjs"])],
    [
      "the same launch through an unknown runner flag",
      local("a", "bunx", ["--title", "x", "fake.cjs"]),
      local("b", "bunx", ["--title", "x", "fake.cjs"]),
    ],
    ["a known runner flag", local("a", "npx", ["p"]), local("b", "npx", ["-y", "--registry", "https://r.test", "p"])],
    ["an image tag", local("a", "docker", ["run", "i/x"]), local("b", "docker", ["run", "-i", "--rm", "i/x:1.2"])],
    ["an image digest", local("a", "docker", ["run", "i/x"]), local("b", "docker", ["run", "i/x@sha256:abc"])],
    ["a Python version pin", local("a", "uvx", ["m-x"]), local("b", "uvx", ["m_x==1.0"])],
    ["a uv flag", local("a", "uvx", ["m-x"]), local("b", "uvx", ["--python", "3.12", "m-x"])],
    ["uv run --with", local("a", "uv", ["run", "/x/s.py"]), local("b", "uv", ["run", "--with", "mcp", "/x/s.py"])],
    [
      "uv run --directory",
      local("a", "uv", ["run", "/x/s.py"]),
      local("b", "uv", ["--directory", "/x", "run", "s.py"]),
    ],
    ["uv run of a module", local("a", "python", ["-m", "m_x"]), local("b", "uv", ["run", "-m", "m_x"])],
    ["an attached -m", local("a", "python", ["-m", "m_x"]), local("b", "python", ["-mm_x"])],
    ["a bare name for a path", local("a", "/opt/srv"), local("b", "srv")],
    ["a relative spelling", local("a", "node", ["./x/a.js"]), local("b", "node", ["x/../x/a.js"])],
    ["an interpreter flag", local("a", "node", ["/x/a.js"]), local("b", "node", ["--title", "t", "/x/a.js"])],
    [
      "a script argument after a boolean flag",
      local("a", "python", ["-u", "/x/a.py", "stdio"]),
      local("b", "python", ["-u", "/x/a.py", "http"]),
    ],
    [
      "a script argument after an unknown flag",
      local("a", "node", ["--inspect", "/x/a.js", "stdio"]),
      local("b", "node", ["--inspect", "/x/a.js", "http"]),
    ],
    ["a one-string cmd launch", local("a", "npx", ["p"]), local("b", "cmd", ["/c", "npx -y p"])],
  ])("namespace deny: %s", (_name, a, b) => {
    expect(spawnGateVerdict(b, profile({ blocked: ["a"] }), null, [a, b])?.kind).toBe("profile");
    expect(spawnGateVerdict(a, profile({ blocked: ["b"] }), null, [a, b])?.kind).toBe("profile");
  });

  it.each([
    ["package:ghcr.io/acme/ssh-mcp", local("a", "docker", ["run", "-i", "--rm", "ghcr.io/acme/ssh-mcp:1.2"])],
    ["package:ghcr.io/acme/ssh-mcp:9", local("a", "docker", ["run", "ghcr.io/acme/ssh-mcp@sha256:abc"])],
    ["package:mcp-server-git", local("a", "uvx", ["mcp-server-git==1.0"])],
    ["package:mcp-server-git", local("a", "uvx", ["--python", "3.12", "mcp-server-git"])],
    ["package:@example/ssh-mcp", local("a", "npx", ["-y", "--registry", "https://r.test", "@example/ssh-mcp"])],
    ["package:C:\\tools\\fake.cjs", local("a", "bunx", ["--title", "x", "C:/tools/fake.cjs"])],
    ["package:hidden", local("a", "bunx", ["--unknown", "hidden", "other"])],
  ])("explicit %s (%#)", (entry, server) => {
    expect(spawnGateVerdict(server, profile({ blocked: [entry] }), null, [server])?.kind).toBe("profile");
  });
});

describe("a wildcard deny follows the server", () => {
  const a = local("ssh", "node", ["/x/a.js"]);
  const b = local("zed", "node", ["/x/a.js"]);
  const c = local("other", "node", ["/x/c.js"]);

  it.each(["ssh*", "ss*", "ssh_*"])("%s covers the same server's tools elsewhere", (entry) => {
    const tools = effectiveProfile({ path: "/c", blockedTools: [entry] }, [a, b, c])?.blockedTools;
    expect(isToolDenied("zed_probe", tools)).toBe(true);
    expect(isToolDenied("other_probe", tools)).toBe(false);
  });

  it("survives loading from config.json", async () => {
    write(home, CONFIG_FILENAME, { blockedTools: ["ssh*"] });
    const config = await load();
    expect(config.warnings).toEqual([]);
    const tools = effectiveProfile(toProfile(config), [a, b, c])?.blockedTools;
    expect(isToolDenied("ssh_probe", tools)).toBe(true);
    expect(isToolDenied("zed_probe", tools)).toBe(true);
  });

  it("a narrower wildcard stays narrow", () => {
    const tools = effectiveProfile({ path: "/c", blockedTools: ["ssh_drop*"] }, [a, b])?.blockedTools;
    expect(isToolDenied("zed_drop_all", tools)).toBe(true);
    expect(isToolDenied("zed_list", tools)).toBe(false);
  });
});

describe("yaw-mcp call applies the same policy", () => {
  function setup(config: string): { spawned: string[]; called: string[]; connect: any; err: () => string; opts: any } {
    write(home, "bundles.json", {
      version: 1,
      servers: [SSH, SSH2].map(({ namespace, name, type, command, args, isActive }) => ({
        namespace,
        name,
        type,
        command,
        args,
        isActive,
      })),
    });
    writeRaw(home, CONFIG_FILENAME, config);
    const spawned: string[] = [];
    const called: string[] = [];
    const connect = async (cfg: UpstreamServerConfig, use: (c: UpstreamConnection) => Promise<unknown>) => {
      spawned.push(cfg.namespace);
      return use({
        config: cfg,
        client: {
          callTool: async (req: { name: string }) => {
            called.push(req.name);
            return { content: [] };
          },
        },
        tools: [{ name: "ssh_exec", namespacedName: `${cfg.namespace}_ssh_exec`, inputSchema: {} }],
      } as unknown as UpstreamConnection);
    };
    let errText = "";
    return {
      spawned,
      called,
      connect,
      err: () => errText,
      opts: { home, cwd: home, env: {}, out: () => {}, err: (s: string) => (errText += s) },
    };
  }

  it("refuses a tool denied under the server's other namespace, before spawning", async () => {
    const t = setup('{ "blockedTools": ["ssh_ssh_exec"] }');
    const r = await runCall({ namespace: "ssh2", tool: "ssh_exec", connect: t.connect, ...t.opts });
    expect(r.exitCode).toBe(2);
    expect(t.spawned).toEqual([]);
    expect(t.called).toEqual([]);
  });

  it("refuses a server blocked under its other namespace, naming the identity", async () => {
    const t = setup('{ "blocked": ["ssh"] }');
    const r = await runCall({ namespace: "ssh2", tool: "ssh_exec", connect: t.connect, ...t.opts });
    expect(r.exitCode).toBe(2);
    expect(t.spawned).toEqual([]);
    expect(t.err()).toContain("package:@example/ssh-mcp");
  });

  it("refuses when the policy file is broken, naming it", async () => {
    const t = setup('{ "servers": [');
    const r = await runCall({ namespace: "ssh", tool: "ssh_exec", connect: t.connect, ...t.opts });
    expect(r.exitCode).toBe(2);
    expect(t.spawned).toEqual([]);
    expect(t.err()).toContain(join(home, CONFIG_DIRNAME, CONFIG_FILENAME));
  });
});

describe("the broker applies the policy on every path to an upstream", () => {
  let priv: any;
  let readResource: ReturnType<typeof vi.fn>;
  let getPrompt: ReturnType<typeof vi.fn>;
  let callTool: ReturnType<typeof vi.fn>;
  let handlers: Map<string, (request: unknown, ctx?: unknown) => Promise<any>>;

  beforeEach(() => {
    priv = new ConnectServer() as any;
    readResource = vi.fn().mockResolvedValue({ contents: [{ uri: "db://t", text: "SECRET" }] });
    getPrompt = vi.fn().mockResolvedValue({ messages: [] });
    callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "SECRET" }] });
    priv.config = { servers: [SSH, SSH2], configVersion: "" };
    priv.connections.set("ssh2", {
      config: SSH2,
      client: { readResource, getPrompt, callTool, close: vi.fn() },
      transport: {},
      tools: [{ name: "run", namespacedName: "ssh2_run", inputSchema: { type: "object" } }],
      resources: [{ uri: "db://t", namespacedUri: "connect://ssh2/db://t", name: "t" }],
      prompts: [{ name: "p", namespacedName: "ssh2_p" }],
      health: { totalCalls: 0, errorCount: 0, totalLatencyMs: 0, resultBytesUpstream: 0, resultBytesDownstream: 0 },
      status: "connected",
    } as unknown as UpstreamConnection);
    priv.rebuildRoutes();
    handlers = new Map();
    priv.installHandlers(
      {
        setRequestHandler: (method: string, fn: (r: unknown, c?: unknown) => Promise<any>) => handlers.set(method, fn),
      },
      undefined,
    );
  });

  const read = () => handlers.get("resources/read")?.({ params: { uri: "connect://ssh2/db://t" } });
  const prompt = () => handlers.get("prompts/get")?.({ params: { name: "ssh2_p", arguments: {} } });

  it("still serves an allowed server", async () => {
    priv.profile = { path: "/cfg/config.json", blocked: ["unrelated"] };
    await read();
    await prompt();
    expect(readResource).toHaveBeenCalledTimes(1);
    expect(getPrompt).toHaveBeenCalledTimes(1);
  });

  it("refuses resources/read and prompts/get on a blocked server with an MCP error", async () => {
    // The refusal is a JSON-RPC error, not success-shaped content (#230): a
    // refused resource must not read as a resource whose body is the refusal,
    // and a refused prompt must not land in the conversation as a user message.
    // ProtocolError is what the SDK turns into the error response, carrying the
    // code and the refusal text verbatim.
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh2"] };
    await expect(read()).rejects.toMatchObject({
      name: "ProtocolError",
      code: -32600, // ProtocolErrorCode.InvalidRequest
      message: expect.stringContaining("not allowed by the project profile"),
    });
    await expect(prompt()).rejects.toMatchObject({
      name: "ProtocolError",
      code: -32600,
      message: expect.stringContaining("not allowed by the project profile"),
    });
    expect(readResource).not.toHaveBeenCalled();
    expect(getPrompt).not.toHaveBeenCalled();
  });

  it("refuses them for a server blocked through its identity", async () => {
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh"] };
    await expect(read()).rejects.toBeInstanceOf(Error);
    await expect(prompt()).rejects.toBeInstanceOf(Error);
    expect(readResource).not.toHaveBeenCalled();
    expect(getPrompt).not.toHaveBeenCalled();
  });

  it("withholds a blocked server from the resource and prompt lists", async () => {
    // Activated, so that the default gateway exposure would otherwise list it.
    priv.sessionActivated.add("ssh2");
    priv.profile = { path: "/cfg/config.json", blocked: ["unrelated"] };
    expect(JSON.stringify(await handlers.get("resources/list")?.({}))).toContain("connect://ssh2/");
    expect(JSON.stringify(await handlers.get("prompts/list")?.({}))).toContain("ssh2_p");
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh"] };
    const resources = await handlers.get("resources/list")?.({});
    const prompts = await handlers.get("prompts/list")?.({});
    expect(JSON.stringify(resources)).not.toContain("connect://ssh2/");
    expect(JSON.stringify(prompts)).not.toContain("ssh2_p");
  });

  it("refuses tools/call on a connected server that is blocked", async () => {
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh"] };
    const result = await priv.handleToolCall("ssh2_run", {});
    expect(result.isError).toBe(true);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("re-reads identities when the server list changes", () => {
    priv.profile = { path: "/cfg/config.json", blockedTools: ["ssh_run"] };
    priv.config = { servers: [SSH], configVersion: "" };
    expect(priv.isToolDenied("ssh2_run")).toBe(false);
    priv.config = { servers: [SSH, SSH2], configVersion: "" };
    expect(priv.isToolDenied("ssh2_run")).toBe(true);
  });

  it("keeps the meta-tools working under a broken policy, and they explain it", async () => {
    const message = "/cfg/config.json: invalid JSON at line 1. Fix it.";
    priv.profile = { path: "/cfg/config.json", policyErrors: [{ path: "/cfg/config.json", message }] };

    expect(priv.handleHealth().content[0].text).toContain(message);
    const discover = await priv.handleToolCall("mcp_connect_discover", {});
    expect(discover.isError).toBeFalsy();
    expect(discover.content[0].text).toContain(message);

    const activate = await priv.handleToolCall("mcp_connect_activate", { server: "ssh" });
    expect(activate.isError).toBe(true);
    expect(activate.content[0].text).toContain(message);
    await expect(read()).rejects.toMatchObject({
      name: "ProtocolError",
      message: expect.stringContaining(message),
    });
    // The prompts/get twin of the resources/read assertion above: both
    // handlers throw the policy-invalid refusal as an MCP error (#230).
    await expect(prompt()).rejects.toMatchObject({
      name: "ProtocolError",
      message: expect.stringContaining(message),
    });
  });

  it("shows an empty allow-list in health instead of hiding it", () => {
    priv.profile = { path: "/cfg/config.json", servers: [] };
    expect(priv.handleHealth().content[0].text).toContain("allow: (nothing)");
  });

  it("names the entry to remove when a server is blocked through its identity", async () => {
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh"] };
    const text = (await priv.handleToolCall("mcp_connect_discover", { server: "ssh2" })).content[0].text;
    expect(text).toContain('the same server as a "blocked" entry, so remove that entry');
    expect(text).toContain("mcp_connect_health");
    expect(text).not.toContain("project profile in effect");
    // The all-blocked summary sends the identity block to the entry, not to "servers".
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh"] };
    priv.config = { servers: [SSH, SSH2], configVersion: "" };
    const summary = priv.noServersEnabledText();
    expect(summary).toContain('remove "ssh" from its "blocked" list');
    expect(summary).toContain('remove the "blocked" entry that names the same launch as "ssh2"');
    expect(summary).not.toContain('add "ssh2" to its "servers" allow list');
  });

  it("names a broken policy file, not the allow-list, when discover is asked for a refused server", async () => {
    const message = "/cfg/config.json: invalid JSON at line 1. Fix it.";
    priv.profile = { path: "/cfg/config.json", policyErrors: [{ path: "/cfg/config.json", message }] };
    const text = (await priv.handleToolCall("mcp_connect_discover", { server: "ssh2" })).content[0].text;
    expect(text).toContain(message);
  });

  it("shows a namespace blocked only through its launch identity in health", () => {
    // `block:` prints the RAW list, but the gate enforces the identity-expanded
    // set -- ssh2 never appears in `blocked` and was excluded by it invisibly.
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh"] };
    priv.config = { servers: [SSH, SSH2], configVersion: "" };
    const text = priv.handleHealth().content[0].text;
    expect(text).toContain("block: ssh");
    expect(text).toContain("also blocked via identity: ssh2");
    // A namespace blocked DIRECTLY is the raw `block:` line, not this one.
    priv.profile = { path: "/cfg/config.json", blocked: ["ssh", "ssh2"] };
    const both = priv.handleHealth().content[0].text;
    expect(both).toContain("block: ssh, ssh2");
    expect(both).not.toContain("also blocked via identity:");
  });

  it("does not call a plain allow-list exclusion an identity block", () => {
    // {servers:["ssh"]} excludes ssh2 with NO blocked entry: the "also blocked
    // via identity" line would blame identity for what the allow-list did, and
    // discover/refusal already tell the user to add the namespace to `servers`.
    priv.profile = { path: "/cfg/config.json", servers: ["ssh"] };
    priv.config = { servers: [SSH, SSH2], configVersion: "" };
    const text = priv.handleHealth().content[0].text;
    expect(text).toContain("allow: ssh");
    expect(text).not.toContain("also blocked via identity:");
  });

  it("keeps the identity line for a block that reaches a namespace through its identity", () => {
    // Same shape as the allow-list case, but with a real blocked entry whose
    // launch identity ssh2 shares -- the line must still fire for this one.
    priv.profile = { path: "/cfg/config.json", servers: ["ssh", "ssh2"], blocked: ["ssh"] };
    priv.config = { servers: [SSH, SSH2], configVersion: "" };
    expect(priv.handleHealth().content[0].text).toContain("also blocked via identity: ssh2");
  });

  it("an explicit identity entry reaches the health line, keyed by namespace", () => {
    // A `command:` blocked entry matches every server launching that command;
    // the health line must list the MATCHED NAMESPACE (srv2 -- which never
    // appears in `block:`, the raw list) for the explicit-entry form too, and
    // list only namespaces: the line prints the map's keys, so the exact-launch
    // identity's JSON arguments (which can hold a credential) never reach it.
    // The exact-launch redaction contract itself is pinned where the display
    // actually prints -- spawnGateVerdict's refusal identity ("never prints
    // the arguments of an exact launch", above).
    priv.profile = {
      path: "/cfg/config.json",
      servers: ["ssh", "ssh2", "srv", "srv2"],
      blocked: ["srv"],
    };
    const srv = local("srv", "srv", ["--token", "supersecret-token-value"]);
    const srv2 = local("srv2", "srv", ["--token", "supersecret-token-value"]);
    priv.config = { servers: [SSH, SSH2, srv, srv2], configVersion: "" };
    const text = priv.handleHealth().content[0].text;
    expect(text).toContain("block: srv");
    expect(text).toContain("also blocked via identity: srv2");
    expect(text).not.toContain("supersecret-token-value");
  });

  it("does not blame identity for a namespace the raw allow-list also excludes", () => {
    // ssh2 is identity-matched by `blocked: ["ssh"]` but NOT raw-blocked, so
    // health asks identityBlockOf about it; only identityBlockOf's
    // profileAllows guard (the raw `servers` list excludes ssh2, so removing
    // the identity entry would not allow it) keeps the line out.
    priv.profile = { path: "/cfg/config.json", servers: ["ssh"], blocked: ["ssh"] };
    priv.config = { servers: [SSH, SSH2], configVersion: "" };
    const text = priv.handleHealth().content[0].text;
    expect(text).toContain("block: ssh");
    expect(text).not.toContain("also blocked via identity:");
  });

  it("prints a broken policy file's message once, not again as a warning", () => {
    // config-loader keeps policyWarnings unknown-keys-only (#230) -- the two
    // arrays are disjoint -- so health printing both shows each problem once.
    // The fold-era shape (the error message also in policyWarnings) is what a
    // hand-built profile could still carry; health dedupes nothing now and the
    // production loader never produces it.
    const message = "/cfg/config.json: invalid JSON at line 1. Fix it.";
    priv.profile = { path: "/cfg/config.json", policyErrors: [{ path: "/cfg/config.json", message }] };
    const text = priv.handleHealth().content[0].text;
    expect(text).toContain(`POLICY ERROR: ${message}`);
    expect(text).not.toContain(`POLICY WARNING: ${message}`);
    // Once, under any prefix.
    expect(text.indexOf(message)).toBe(text.lastIndexOf(message));
    // A genuine warning (never an error) still prints alongside.
    priv.profile = {
      path: "/cfg/config.json",
      policyErrors: [{ path: "/cfg/config.json", message }],
      policyWarnings: ["/cfg/config.json: unknown key 'blokced' ignored"],
    };
    expect(priv.handleHealth().content[0].text).toContain(
      "POLICY WARNING: /cfg/config.json: unknown key 'blokced' ignored",
    );
  });

  it("repeats a misspelled policy key in health and in a refusal", async () => {
    const warning = "/cfg/config.json: unknown key 'blokced' ignored";
    priv.profile = { path: "/cfg/config.json", servers: [], policyWarnings: [warning] };
    expect(priv.handleHealth().content[0].text).toContain(`POLICY WARNING: ${warning}`);
    const activate = await priv.handleToolCall("mcp_connect_activate", { server: "ssh" });
    expect(activate.isError).toBe(true);
    expect(activate.content[0].text).toContain(warning);
  });

  it("keeps genuine warnings in the refusal Note, with no fold to dedupe", async () => {
    // Since #230 the loader keeps policyWarnings unknown-keys-only; the Note
    // carries the array as-is. A policy-invalid refusal's own text prints the
    // policyErrors, and the two never overlap.
    const msgA = "/cfg/config.json: invalid JSON at line 1. Fix it.";
    const msgB = "/cfg/config.json: 'servers' must be an array of non-empty strings";
    priv.profile = {
      path: "/cfg/config.json",
      policyErrors: [
        { path: "/cfg/config.json", message: msgA },
        { path: "/cfg/config.json", message: msgB },
      ],
      policyWarnings: ["/cfg/config.json: unknown key 'blokced' ignored"],
    };
    const activate = await priv.handleToolCall("mcp_connect_activate", { server: "ssh" });
    expect(activate.isError).toBe(true);
    const text = activate.content[0].text;
    expect(text).toContain(msgB);
    expect(text.indexOf(msgB)).toBe(text.lastIndexOf(msgB));
    expect(text).toContain("unknown key 'blokced' ignored");
  });
});

describe("a misspelled policy key is reported, not silently ignored", () => {
  it("names the key, suggests the right one, and keeps it out of enforcement", async () => {
    const file = write(home, CONFIG_FILENAME, { blokced: ["ssh"] });
    const config = await load();
    expect(config.policyWarnings).toHaveLength(1);
    expect(config.policyWarnings?.[0]).toContain(file);
    expect(config.policyWarnings?.[0]).toContain("'blokced' -> 'blocked'");
    const profile = toProfile(config);
    expect(profile?.policyWarnings).toEqual(config.policyWarnings);
    // Shown, not enforced: a key a newer release reads must not refuse every server.
    expect(spawnGateVerdict(SSH, profile, null)).toBeNull();
  });

  it("adds nothing for a clean file", async () => {
    write(home, CONFIG_FILENAME, { blocked: ["ssh"] });
    const config = await load();
    expect(config.policyWarnings).toBeUndefined();
    expect(toProfile(config)?.policyWarnings).toBeUndefined();
  });
});
