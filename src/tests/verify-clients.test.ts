import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALIASES,
  findEntry,
  lanes,
  parseClientIds,
  parseConfig,
  parseWrotePaths,
  readInstalledEntries,
  SHARED_FILE_LANE,
  sandboxEnv,
  startRegistry,
} from "../../scripts/verify-clients.mjs";
import { CLIENT_ALIASES, clientChoices } from "../client-aliases.js";
import { CLIENT_ENV_VARS } from "../client-config.js";
import { parseInstallArgs } from "../install-cmd.js";
import { INSTALL_TARGETS } from "../install-targets.js";

// The pure half of scripts/verify-clients.mjs, the release gate that installs
// the built dist/ into every client and launches what it wrote. The gate itself
// spawns real processes for ~100 s, so it runs from release.sh, not here; what
// these pin is every place the script RESTATES something the source owns, so a
// new client, alias or shared-file row cannot slip past the matrix.

describe("verify-clients: what it reads off the CLI", () => {
  it("parses every id `install --help` names, aliases included", () => {
    // The text index.ts prints for `install --help`, not a copy of its usage
    // line: the script's regex has to fit what the CLI really says, and accept
    // every character an id can hold.
    const help = parseInstallArgs(["--help"]);
    if (help.ok || !help.help) throw new Error("install --help did not parse as a help request");
    expect(parseClientIds(help.error)).toEqual(clientChoices("install"));
  });

  it("returns no ids for text with no usage line, so the gate fails instead of passing over nothing", () => {
    expect(parseClientIds("Unknown flag: --help")).toEqual([]);
  });

  it("reads each Wrote path and drops the permissions patch line", () => {
    const out = [
      "Target: Claude Code (user)",
      "Wrote C:\\h\\.claude.json",
      "Wrote C:\\h\\.claude\\settings.json (added mcp__mcp__* to permissions.allow)",
      "Wrote /h/.cline/data/settings/cline_mcp_settings.json  ",
    ].join("\n");
    expect(parseWrotePaths(out)).toEqual(["C:\\h\\.claude.json", "/h/.cline/data/settings/cline_mcp_settings.json"]);
  });
});

describe("verify-clients: the tables it keeps", () => {
  it("installs exactly the alias table's ids as aliases", () => {
    expect([...ALIASES].sort()).toEqual(CLIENT_ALIASES.map((a) => a.id).sort());
  });

  it("serializes every row that patches Claude Code's settings.json", () => {
    // Two installs patching the same settings.json in parallel is the one
    // shared-file race the gate's lanes exist to avoid.
    const patchers = INSTALL_TARGETS.filter((t) => t.hooks?.permissionsPatch).map((t) => t.clientId as string);
    expect(patchers.length).toBeGreaterThan(0);
    for (const id of patchers) expect(SHARED_FILE_LANE.has(id)).toBe(true);
  });

  it("puts the shared ids in one lane and every other id in its own", () => {
    expect(lanes(["cursor", "claude-code", "zed", "typed"])).toEqual([["claude-code", "typed"], ["cursor"], ["zed"]]);
  });
});

describe("verify-clients: finding the entry", () => {
  const entry = { command: "cmd", args: ["/c", "npx", "-y", "@yawlabs/mcp@latest"] };

  it.each(["mcpServers", "servers", "context_servers", "mcp_servers"])("finds it under %s", (key) => {
    expect(findEntry({ [key]: { other: {}, mcp: entry } }, "user", "/p")).toEqual(entry);
  });

  it("reads Claude Code's local scope from projects[<dir>], not the top level", () => {
    const dir = join("/tmp", "proj");
    const root = { mcpServers: { mcp: { command: "top" } }, projects: { [dir]: { mcpServers: { mcp: entry } } } };
    expect(findEntry(root, "local", dir)).toEqual(entry);
    expect(findEntry(root, "local", join("/tmp", "elsewhere"))).toBeNull();
  });

  it("returns null when there is no mcp entry", () => {
    expect(findEntry({ mcpServers: { other: entry } }, "user", "/p")).toBeNull();
    expect(findEntry(null, "user", "/p")).toBeNull();
  });

  it("parses TOML by extension and JSONC otherwise, and throws on a broken file", () => {
    expect(parseConfig("c.toml", '[mcp_servers.mcp]\ncommand = "npx"\n')).toEqual({
      mcp_servers: { mcp: { command: "npx" } },
    });
    expect(parseConfig("s.json", '{ // c\n "servers": { "mcp": {} }, }')).toEqual({ servers: { mcp: {} } });
    expect(() => parseConfig("s.json", '{ "servers": ')).toThrow(/parse error/);
  });

  it("reads every written file's npx entry, and hands back no entries at all when one file fails", () => {
    // A partial list used to be queued, and the gemini CLI check's
    // entries[0].command then threw a TypeError that ended the whole run
    // before the uninstall step and the summary.
    const good = JSON.stringify({ mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } });
    const files: Record<string, string> = {
      "a.json": good,
      "b.json": '{ "mcpServers": ',
      "c.json": JSON.stringify({ mcpServers: { other: {} } }),
      "d.json": JSON.stringify({ mcpServers: { mcp: { command: "node", args: ["x.js"] } } }),
    };
    const read = (f: string) => files[f];
    const all = readInstalledEntries(["a.json"], "user", "/p", read);
    expect(all.failures).toEqual([]);
    expect(all.entries).toEqual([{ command: "npx", args: ["-y", "@yawlabs/mcp@latest"] }]);
    for (const broken of ["b.json", "c.json", "d.json"]) {
      const r = readInstalledEntries(["a.json", broken], "user", "/p", read);
      expect(r.entries, broken).toBeNull();
      expect(r.failures, broken).toHaveLength(1);
      expect(r.failures[0], broken).toMatch(new RegExp(`^${broken.replace(".", "\\.")}: `));
    }
    expect(readInstalledEntries(["c.json"], "user", "/p", read).failures[0]).toContain("no `mcp` entry");
    expect(readInstalledEntries(["d.json"], "user", "/p", read).failures[0]).toContain("not the npx shape: node x.js");
  });
});

describe("verify-clients: the local registry", () => {
  it("serves the build as the only version of @yawlabs/mcp, and counts what it served", async () => {
    // Every launch resolves @yawlabs/mcp@latest through this server, and the
    // gate's "the entries ran this build" check is its tarball hit count.
    const dir = mkdtempSync(join(tmpdir(), "verify-clients-registry-"));
    const tarball = join(dir, "local.tgz");
    const bytes = Buffer.from("not really a tarball, but bytes all the same");
    writeFileSync(tarball, bytes);
    const registry = await startRegistry(tarball, { name: "@yawlabs/mcp", description: "d" }, "9.9.9-clientmatrix.1");
    try {
      expect(registry.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      // npm asks for the scoped name with its slash escaped, and a query string.
      const doc = (await (await fetch(`${registry.base}/@yawlabs%2fmcp?write=true`)).json()) as {
        "dist-tags": Record<string, string>;
        versions: Record<string, { name: string; version: string; dist: Record<string, string> }>;
      };
      expect(doc["dist-tags"]).toEqual({ latest: "9.9.9-clientmatrix.1" });
      expect(Object.keys(doc.versions)).toEqual(["9.9.9-clientmatrix.1"]);
      const v = doc.versions["9.9.9-clientmatrix.1"];
      expect(v.name).toBe("@yawlabs/mcp");
      expect(v.version).toBe("9.9.9-clientmatrix.1");
      expect(v.dist.integrity).toBe(`sha512-${createHash("sha512").update(bytes).digest("base64")}`);
      expect(v.dist.shasum).toBe(createHash("sha1").update(bytes).digest("hex"));
      expect(v.dist.tarball).toBe(`${registry.base}/-/local.tgz`);
      const served = Buffer.from(await (await fetch(v.dist.tarball)).arrayBuffer());
      expect(served.equals(bytes)).toBe(true);
      expect(registry.hits).toEqual({ packument: 1, tarball: 1 });
    } finally {
      registry.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("verify-clients: the sandbox environment", () => {
  it("points every home variable at the sandbox and drops what would leak the real one", () => {
    // A plain object, not process.env: on Windows process.env folds case, so
    // it cannot hold the `Codex_Home` / `NPM_CONFIG_USERCONFIG` spellings a
    // parent process really can hand down -- vitest itself passes npm's
    // variables through upper-cased.
    const env = sandboxEnv("/sb/home", {
      PATH: "/bin",
      NPM_CONFIG_USERCONFIG: "/real/.npmrc",
      npm_config_cache: "/real/cache",
      Claude_Config_Dir: "/real/claude",
      Codex_Home: "/real/codex",
      oam_bin: "/real/oam",
      YAW_MCP_TRUST_PROJECT: "1",
      Home: "/real/home",
    });
    const named = (re: RegExp) => Object.keys(env).filter((k) => re.test(k));
    expect(env.PATH).toBe("/bin");
    expect(named(/^home$/i)).toEqual(["HOME"]);
    expect(env.HOME).toBe("/sb/home");
    expect(env.USERPROFILE).toBe("/sb/home");
    expect(named(/^codex_home$/i)).toEqual(["CODEX_HOME"]);
    expect(env.CODEX_HOME).toBe(join("/sb/home", ".codex"));
    expect(named(/^npm_/i)).toEqual([]);
    expect(named(/^(claude_config_dir|oam_bin|yaw_mcp_trust_project)$/i)).toEqual([]);
    expect(env.YAW_MCP_AUTO_HEAL).toBe("0");
  });

  it("lets no variable that relocates a client config through with the operator's value", () => {
    // install and `uninstall --force` run with this environment. One of these
    // names surviving sends them to the operator's real Cline / Continue /
    // Claude Code file instead of the sandbox.
    const real = "/real/operator/value";
    const env = sandboxEnv("/sb/home", Object.fromEntries(CLIENT_ENV_VARS.map((name) => [name, real])));
    const leaked = CLIENT_ENV_VARS.filter((name) => env[name] === real);
    expect(leaked).toEqual([]);
  });
});
