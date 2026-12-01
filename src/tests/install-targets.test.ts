import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { resolveClaudeCodeSettingsPath } from "../claude-code-settings.js";
import {
  buildLaunchEntry,
  claudeCodeContainerPaths,
  claudeCodeContainerPathVariants,
  claudeCodeProjectKey,
  claudeCodeProjectSites,
  displayJoin,
  ENTRY_NAME,
  envPathOverride,
  escapeCmdArg,
  INSTALL_TARGETS,
  type InstallOS,
  isCmdShimLauncher,
  isProjectLocalEntry,
  resolveAppDataDir,
  resolveInstallPath,
  resolveInstallSites,
  sameClaudeCodeProjectKey,
  WINDOWS_SEP,
} from "../install-targets.js";
import { ZED_TARGET } from "../target-zed.js";

describe("INSTALL_TARGETS metadata", () => {
  // The id LIST is pinned once for the whole suite, in
  // client-config-boundary.test.ts, as the append-ORDER prefix -- a sorted
  // literal here would be a second copy of the same fact that every landing
  // target has to edit, and it could not see an insert (sorting hides it).
  // What is checked here is the shape a row must have, whatever the ids are.
  it("gives every client an id, a label, a config root, at least one OS and at least one scope", () => {
    expect(INSTALL_TARGETS.length).toBeGreaterThan(0);
    for (const t of INSTALL_TARGETS) {
      expect(t.clientId, "a row with no clientId").toBeTruthy();
      expect(t.label, `${t.clientId} has no label`).toBeTruthy();
      expect(t.config.root, `${t.clientId} has no config root`).toBeTruthy();
      expect(t.availableOn.length, `${t.clientId} is available nowhere`).toBeGreaterThan(0);
      expect(t.scopes.length, `${t.clientId} has no scopes`).toBeGreaterThan(0);
    }
    // Ids are unique: two rows sharing one would make `--list` print the file
    // twice and `resolveInstallPath`'s find return whichever came first.
    const ids = INSTALL_TARGETS.map((t) => t.clientId);
    expect(new Set(ids).size, `duplicate client id in ${ids.join(", ")}`).toBe(ids.length);
  });

  it("keeps claude-code FIRST in declaration order", () => {
    // autoDetectClient returns the first usable probe slot in array order and
    // documents claude-code-first as an invariant, so a new row must be
    // APPENDED. An insert would silently change which client `try` picks on
    // machines where two are configured.
    expect(INSTALL_TARGETS[0].clientId).toBe("claude-code");
  });

  it("Claude Desktop is left off Linux for an undocumented config path, not a missing build", () => {
    const cd = INSTALL_TARGETS.find((t) => t.clientId === "claude-desktop");
    expect(cd?.availableOn).not.toContain("linux");
    expect(cd?.availableOn).toContain("macos");
    expect(cd?.availableOn).toContain("windows");
    // Byte-exact: the refusal in every verb, doctor and `install --list` all
    // read this one string, so a drift here is a drift everywhere at once.
    expect(cd?.notConfigurableOn?.linux).toBe(
      "Claude Desktop for Linux is in beta, and Anthropic has not documented where it reads claude_desktop_config.json",
    );
  });

  it("notConfigurableOn names only OSes missing from availableOn, where Claude Code and Cursor work", () => {
    // A reason on an OS the client IS available on would be dead text. And the
    // refusal's remedy names Claude Code and Cursor by name, so both must be
    // configurable on every OS a reason is recorded for.
    let seen = 0;
    for (const t of INSTALL_TARGETS) {
      for (const os of Object.keys(t.notConfigurableOn ?? {}) as InstallOS[]) {
        seen++;
        expect(t.availableOn).not.toContain(os);
        for (const alt of ["claude-code", "cursor"]) {
          expect(INSTALL_TARGETS.find((x) => x.clientId === alt)?.availableOn).toContain(os);
        }
      }
    }
    // Not vacuous: the loop above must have checked the claude-desktop entry.
    expect(seen).toBeGreaterThan(0);
  });

  it("pins the root key of each of the six INLINE clients", () => {
    // Scoped to the six ids whose paths are resolved by the inline `pathFor`
    // switch, which is a CLOSED set -- every new target resolves its own path
    // and pins its own root in its own target test. Unscoped, this literal
    // would have to be edited by every landing client, which is the collision
    // the derived lists exist to remove.
    const roots: Record<string, string> = {};
    for (const id of ["claude-code", "claude-desktop", "cursor", "vscode", "windsurf", "gemini-cli"]) {
      const t = INSTALL_TARGETS.find((x) => x.clientId === id);
      expect(t, `${id} is missing from INSTALL_TARGETS`).toBeDefined();
      roots[id] = t?.config.root ?? "";
    }
    expect(roots).toEqual({
      "claude-code": "mcpServers",
      "claude-desktop": "mcpServers",
      cursor: "mcpServers",
      // VS Code's `servers` root key is the wire contract -- getting it wrong
      // silently fails. code.visualstudio.com/docs/copilot/customization/mcp-servers
      vscode: "servers",
      windsurf: "mcpServers",
      "gemini-cli": "mcpServers",
    });
  });

  it("agrees with itself about the root key on every scope", () => {
    // config.root is what messages and previews name; containerPath is what
    // actually gets written. A row whose containerPath names a different key
    // writes a file the client parses and ignores, and nothing else in the
    // suite compares the two.
    for (const t of INSTALL_TARGETS) {
      for (const sc of t.scopes) {
        const resolved = resolveInstallPath({
          clientId: t.clientId,
          scope: sc.scope,
          // Each target on an OS yaw-mcp can configure it on -- Claude Desktop
          // only on macOS/Windows (see notConfigurableOn), and
          // resolveInstallPath refuses the pair.
          os: t.availableOn[0],
          home: "/h",
          projectDir: "/p",
          appData: "/a",
        });
        expect(resolved.containerPath[resolved.containerPath.length - 1], `${t.clientId}/${sc.scope}`).toBe(
          t.config.root,
        );
      }
    }
  });
});

describe("resolveInstallPath — Claude Code", () => {
  it("user scope on macOS resolves to ~/.claude.json (the file Claude Code actually reads)", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "user",
      os: "macos",
      home: "/Users/alice",
    });
    // Locks the v0.11.2 fix: prior versions wrote to ~/.claude/settings.json,
    // which Claude Code silently ignores for MCP servers. ~/.claude.json
    // (no directory) is the canonical user-scope MCP store.
    expect(r.absolute).toMatch(/[\\/]\.claude\.json$/);
    expect(r.absolute).not.toMatch(/[\\/]\.claude[\\/]settings\.json$/);
    expect(r.display).toBe("~/.claude.json");
    expect(r.containerPath).toEqual(["mcpServers"]);
  });

  it("user scope on Windows uses %USERPROFILE% display path", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "user",
      os: "windows",
      home: "C:\\Users\\alice",
    });
    expect(r.display).toBe("%USERPROFILE%\\.claude.json");
    expect(r.containerPath).toEqual(["mcpServers"]);
  });

  it("project scope resolves to <project>/.mcp.json", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "project",
      os: "linux",
      home: "/home/alice",
      projectDir: "/home/alice/repo",
    });
    expect(r.absolute).toMatch(/[\\/]\.mcp\.json$/);
    expect(r.containerPath).toEqual(["mcpServers"]);
  });

  it("local scope writes to ~/.claude.json under projects[<absDir>].mcpServers", () => {
    // Claude Code stores per-project local-scope MCP nested inside the
    // global ~/.claude.json — NOT in <project>/.claude/settings.local.json
    // (that file is for permissions/hooks; mcpServers there is ignored).
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: "/home/alice",
      projectDir: "/home/alice/repo",
    });
    expect(r.absolute).toMatch(/[\\/]\.claude\.json$/);
    expect(r.containerPath).toEqual(["projects", "/home/alice/repo", "mcpServers"]);
  });

  it("local scope resolves a RELATIVE projectDir to absolute for the projects[] key", () => {
    // Claude Code keys local-scope MCP by the absolute project dir it
    // writes. A relative projectDir would key the entry under a path
    // Claude Code never uses, so install/doctor/list would disagree.
    // resolveInstallPath normalizes to absolute so the key is stable.
    const rel = "some/relative/repo";
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: "/home/alice",
      projectDir: rel,
    });
    const key = r.containerPath[1];
    expect(isAbsolute(key)).toBe(true);
    // resolve() spells the key with the HOST separator and keeps the drive
    // letter's case, but the projects[] key install writes uses forward slashes
    // on every OS and an upper-case drive letter (the spelling Claude Code
    // reads whenever its cwd has an upper-case drive) — so on a Windows runner
    // the key is the normalized spelling, even when the runner's cwd came from
    // a cmd.exe `cd /d c:\...` (no-op on POSIX, where resolve() already emits
    // `/` and there is no drive letter).
    const expected = resolve(rel)
      .replace(/\\/g, "/")
      .replace(/^[a-z]:/, (d) => d.toUpperCase());
    expect(key).toBe(expected);
    expect(r.containerPath).toEqual(["projects", expected, "mcpServers"]);
  });

  it("local scope leaves an ABSOLUTE projectDir untouched in the projects[] key", () => {
    // The common case: callers pass process.cwd() / path.resolve(...),
    // which must pass through verbatim (including POSIX-rooted fixtures
    // on a Windows runner, where isAbsolute('/...') is true).
    //
    // The un-normalized `nested/..` segment is what makes this case
    // independently falsifiable -- with a plain `/home/alice/repo` fixture it
    // was byte-for-byte the case above and could never fail on its own.
    // Dropping the isAbsolute guard would send this through resolve(), which
    // collapses the `..` (and, on a Windows runner, re-roots it on the current
    // drive), so the key would no longer match what Claude Code wrote.
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: "/home/alice",
      projectDir: "/home/alice/nested/../repo",
    });
    expect(r.containerPath).toEqual(["projects", "/home/alice/nested/../repo", "mcpServers"]);
    expect(r.containerPath[1]).not.toBe(resolve("/home/alice/nested/../repo"));
  });

  it("project scope without projectDir throws", () => {
    expect(() =>
      resolveInstallPath({ clientId: "claude-code", scope: "project", os: "linux", home: "/home/alice" }),
    ).toThrow(/requires a project directory/);
  });
});

describe("resolveInstallPath — Claude Code with CLAUDE_CONFIG_DIR override", () => {
  // Locks the v0.47.2 fix: when Claude Code runs under a wrapper that sets
  // CLAUDE_CONFIG_DIR (Yaw Mode, dev containers, sandboxed sessions), the
  // user-scope `.claude.json` it reads moves to <DIR>/.claude.json. If
  // yaw-mcp install ignores the env, the entry lands in ~/.claude.json while
  // Claude Code is reading from somewhere else — `claude mcp list` shows
  // nothing despite a "successful" install.

  it("user scope honors claudeConfigDir, not home", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: "/home/alice",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    expect(r.absolute).toBe(join("/tmp/wrapper-session", ".claude.json"));
    expect(r.absolute).not.toContain("alice");
    expect(r.containerPath).toEqual(["mcpServers"]);
  });

  it("user scope display is the absolute resolved path when overridden (no ~ shortcut)", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: "/home/alice",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    // Must not pretend it's still ~/.claude.json — that would mislead
    // users staring at doctor output trying to figure out where the
    // entry actually went.
    expect(r.display).toBe(join("/tmp/wrapper-session", ".claude.json"));
    expect(r.display).not.toBe("~/.claude.json");
  });

  it("local scope honors claudeConfigDir while preserving the projects[<dir>].mcpServers containerPath", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: "/home/alice",
      projectDir: "/home/alice/repo",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    expect(r.absolute).toBe(join("/tmp/wrapper-session", ".claude.json"));
    // Container path is unchanged — local-scope MCP still nests under
    // projects[<absDir>].mcpServers regardless of which file it's in.
    // The projectDir key is a JSON property, not a path, so we keep
    // the literal string form (it must match what Claude Code wrote).
    expect(r.containerPath).toEqual(["projects", "/home/alice/repo", "mcpServers"]);
  });

  it("project scope is unaffected by claudeConfigDir (project-relative .mcp.json)", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "project",
      os: "linux",
      home: "/home/alice",
      projectDir: "/home/alice/repo",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    // Project scope writes <project>/.mcp.json — Claude Code reads it
    // relative to the project, env redirect doesn't apply.
    expect(r.absolute).toBe(join("/home/alice/repo", ".mcp.json"));
  });

  it("empty claudeConfigDir falls back to home (treated as unset)", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: "/home/alice",
      claudeConfigDir: "",
    });
    expect(r.absolute).toBe(join("/home/alice", ".claude.json"));
    expect(r.display).toBe("~/.claude.json");
  });

  it("undefined claudeConfigDir falls back to home (no env-fallback inside resolver)", () => {
    // Resolver is pure: it does NOT consult process.env.CLAUDE_CONFIG_DIR
    // on its own. Callers (install-cmd, doctor-cmd, index.ts) read env
    // and pass it; this keeps unit tests deterministic regardless of
    // whether the test runner inherits a real CLAUDE_CONFIG_DIR.
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: "/home/alice",
    });
    expect(r.absolute).toBe(join("/home/alice", ".claude.json"));
  });

  it("does not leak into other clients (cursor user scope unaffected)", () => {
    const r = resolveInstallPath({
      clientId: "cursor",
      scope: "user",
      os: "linux",
      home: "/home/alice",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    // Cursor has its own redirect mechanism (none, today) — claude_config_dir
    // must not bleed into ~/.cursor/mcp.json resolution.
    expect(r.absolute).toBe(join("/home/alice", ".cursor", "mcp.json"));
  });

  it("resolves a RELATIVE claudeConfigDir against the cwd, so `absolute` is absolute", () => {
    // Every other relocating variable was already absolutized; this one was
    // joined verbatim, so CLAUDE_CONFIG_DIR=.claude-work named a relative file
    // that install, doctor and heal each stat-ed against their own cwd.
    for (const scope of ["user", "local"] as const) {
      const r = resolveInstallPath({
        clientId: "claude-code",
        scope,
        os: "linux",
        home: "/home/alice",
        projectDir: "/home/alice/repo",
        claudeConfigDir: ".claude-work",
      });
      expect(isAbsolute(r.absolute), scope).toBe(true);
      expect(r.absolute, scope).toBe(join(resolve(".claude-work"), ".claude.json"));
      expect(r.display, scope).toBe(r.absolute);
    }
  });

  it("trims a padded claudeConfigDir, and treats an all-whitespace one as unset", () => {
    const at = (claudeConfigDir: string) =>
      resolveInstallPath({ clientId: "claude-code", scope: "user", os: "linux", home: "/home/alice", claudeConfigDir });
    expect(at("  /tmp/wrapper-session \t").absolute).toBe(join("/tmp/wrapper-session", ".claude.json"));
    expect(at("   ").absolute).toBe(join("/home/alice", ".claude.json"));
    expect(at("   ").display).toBe("~/.claude.json");
  });

  it("applies the same rule when the value arrives through clientEnv alone", () => {
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "user",
      os: "linux",
      home: "/home/alice",
      clientEnv: { claudeConfigDir: " .claude-work " },
    });
    expect(r.absolute).toBe(join(resolve(".claude-work"), ".claude.json"));
  });
});

describe("envPathOverride", () => {
  it("is undefined for unset, empty and all-whitespace values", () => {
    expect(envPathOverride(undefined)).toBeUndefined();
    expect(envPathOverride("")).toBeUndefined();
    expect(envPathOverride(" \t ")).toBeUndefined();
  });

  it("trims, keeps an absolute value, and resolves a relative one against the cwd", () => {
    expect(envPathOverride(" /abs/dir ")).toBe("/abs/dir");
    expect(envPathOverride("rel/dir")).toBe(resolve("rel/dir"));
    expect(envPathOverride(" rel ")).toBe(resolve("rel"));
  });

  it("is idempotent", () => {
    const once = envPathOverride(" rel ");
    expect(envPathOverride(once)).toBe(once);
  });
});

describe("displayJoin", () => {
  it("joins with the target OS's separator and spells a leading ~ as %USERPROFILE% on Windows", () => {
    expect(WINDOWS_SEP).toBe(String.fromCharCode(92));
    expect(WINDOWS_SEP.length).toBe(1);
    expect(displayJoin("windows", ["~", ".a", "b.json"])).toBe(["%USERPROFILE%", ".a", "b.json"].join(WINDOWS_SEP));
    expect(displayJoin("linux", ["~", ".a", "b.json"])).toBe("~/.a/b.json");
    expect(displayJoin("macos", ["~", ".a", "b.json"])).toBe("~/.a/b.json");
    // Only a LEADING ~ is the home; any other head is kept as written.
    expect(displayJoin("windows", ["%APPDATA%", "Zed"])).toBe(`%APPDATA%${WINDOWS_SEP}Zed`);
    expect(displayJoin("windows", ["<project folder>", "~"])).toBe(`<project folder>${WINDOWS_SEP}~`);
  });
});

describe("PathBase.env reconciliation", () => {
  // A row that reached for `base.env.appData` instead of `base.appData` used to
  // get the AMBIENT %APPDATA% under a home override -- the read/write split
  // resolveAppDataDir exists to close -- and `base.env.claudeConfigDir` was the
  // raw value. Both spellings now carry the resolved directory.
  it("hands a row env.appData and env.claudeConfigDir as the resolved values", () => {
    const spy = vi.spyOn(ZED_TARGET, "resolvePath");
    try {
      resolveInstallPath({
        clientId: "zed",
        scope: "user",
        os: "windows",
        home: "C:\\synth-home",
        claudeConfigDir: " .claude-work ",
        clientEnv: { appData: "D:\\Ambient\\Roaming", claudeConfigDir: "/ignored" },
      });
      const base = spy.mock.calls[0][0];
      expect(base.appData).toBe(join("C:\\synth-home", "AppData", "Roaming"));
      expect(base.env.appData).toBe(base.appData);
      expect(base.env.claudeConfigDir).toBe(resolve(".claude-work"));
    } finally {
      spy.mockRestore();
    }
  });
});

describe("resolveClaudeCodeSettingsPath", () => {
  // No `os` in any of these calls: the option is declared but never read (every
  // path here is node:path.join against the runner's platform), so passing it
  // only made the dead parameter look load-bearing. It stays optional in the
  // signature purely so the remaining production call sites keep compiling.
  it("user scope without override resolves to ~/.claude/settings.json", () => {
    const p = resolveClaudeCodeSettingsPath("user", { home: "/home/alice" });
    expect(p).toBe(join("/home/alice", ".claude", "settings.json"));
  });

  it("user scope with claudeConfigDir resolves to <DIR>/settings.json", () => {
    // Note: NOT <DIR>/.claude/settings.json — the .claude segment is
    // absorbed by the env redirect (the dir IS the .claude equivalent).
    const p = resolveClaudeCodeSettingsPath("user", {
      home: "/home/alice",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    expect(p).toBe(join("/tmp/wrapper-session", "settings.json"));
  });

  it("takes claudeConfigDir through the same trim-and-absolutize rule as .claude.json", () => {
    // The grant and the entry must land in ONE directory: a relative or padded
    // CLAUDE_CONFIG_DIR used to put settings.json at a relative path while the
    // resolver put .claude.json at the same relative path, each stat-ed
    // against whatever cwd the consumer had.
    expect(resolveClaudeCodeSettingsPath("user", { home: "/h", claudeConfigDir: ".claude-work" })).toBe(
      join(resolve(".claude-work"), "settings.json"),
    );
    expect(resolveClaudeCodeSettingsPath("user", { home: "/h", claudeConfigDir: " /cfg " })).toBe(
      join("/cfg", "settings.json"),
    );
    expect(resolveClaudeCodeSettingsPath("user", { home: "/h", claudeConfigDir: "  " })).toBe(
      join("/h", ".claude", "settings.json"),
    );
  });

  it("returns null only for a project/local scope with no projectDir", () => {
    expect(resolveClaudeCodeSettingsPath("project", { home: "/h" })).toBeNull();
    expect(resolveClaudeCodeSettingsPath("local", { home: "/h", projectDir: "" })).toBeNull();
    expect(resolveClaudeCodeSettingsPath("user", { home: "/h" })).not.toBeNull();
  });

  it("project scope is unaffected by claudeConfigDir", () => {
    const p = resolveClaudeCodeSettingsPath("project", {
      home: "/home/alice",
      projectDir: "/home/alice/repo",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    expect(p).toBe(join("/home/alice/repo", ".claude", "settings.json"));
  });

  it("local scope writes settings.local.json in the project dir, not the wrapper dir", () => {
    const p = resolveClaudeCodeSettingsPath("local", {
      home: "/home/alice",
      projectDir: "/home/alice/repo",
      claudeConfigDir: "/tmp/wrapper-session",
    });
    expect(p).toBe(join("/home/alice/repo", ".claude", "settings.local.json"));
  });

  it("empty claudeConfigDir falls back to home (treated as unset)", () => {
    const p = resolveClaudeCodeSettingsPath("user", {
      home: "/home/alice",
      claudeConfigDir: "",
    });
    expect(p).toBe(join("/home/alice", ".claude", "settings.json"));
  });
});

describe("resolveInstallPath — Claude Desktop", () => {
  it("macOS resolves to ~/Library/Application Support/Claude/claude_desktop_config.json", () => {
    const r = resolveInstallPath({
      clientId: "claude-desktop",
      scope: "user",
      os: "macos",
      home: "/Users/alice",
    });
    // `absolute` is the path install actually WRITES; `display` is cosmetic.
    // Pinning only the display string left the write path unpinned anywhere in
    // the suite -- a refactor that dropped a segment here would stay green while
    // install wrote to a file Claude Desktop never reads and doctor/--list
    // agreed it was "installed" (they share this resolver). That is the exact
    // v0.11.0-0.11.1 failure class the file header records.
    expect(r.absolute).toBe(
      join("/Users/alice", "Library", "Application Support", "Claude", "claude_desktop_config.json"),
    );
    expect(r.display).toBe("~/Library/Application Support/Claude/claude_desktop_config.json");
  });

  it("Windows uses %APPDATA%\\Claude\\claude_desktop_config.json", () => {
    const r = resolveInstallPath({
      clientId: "claude-desktop",
      scope: "user",
      os: "windows",
      home: "C:\\Users\\alice",
      appData: "C:\\Users\\alice\\AppData\\Roaming",
    });
    expect(r.display).toBe("%APPDATA%\\Claude\\claude_desktop_config.json");
  });

  it("never reads process.env.APPDATA -- with a `home` override or without one", () => {
    // The resolver is PURE: it consults no environment, and `appData` defaults
    // off `home` alone. Deciding %APPDATA% belongs to the CALLER (resolveAppData
    // in install-cmd.ts), which threads it in. Two separate failures ride on
    // that, one per branch below.
    //
    // WITH a `home`: claude-desktop is the one client living under %APPDATA%,
    // so an env read ahead of an explicit `home` meant a hermetic run (tests, a
    // `--home` override) resolved to -- and install would have written -- the
    // DEVELOPER's real claude_desktop_config.json.
    //
    // WITHOUT a `home`, which is the branch that split READ from WRITE: the
    // resolver used to fall back to the ambient env there, and only the WRITE
    // path reaches it (runInstall passes `home: undefined`; there is no --home
    // flag). Every reader resolves a home first, so on a box where %APPDATA% is
    // redirected away from `<home>\AppData\Roaming`, install wrote the file
    // Claude Desktop actually reads while doctor and --list named another.
    vi.stubEnv("APPDATA", "C:\\Users\\REAL-DEVELOPER\\AppData\\Roaming");
    try {
      const r = resolveInstallPath({
        clientId: "claude-desktop",
        scope: "user",
        os: "windows",
        home: "C:\\synth-home",
      });
      expect(r.absolute).toBe(join("C:\\synth-home", "AppData", "Roaming", "Claude", "claude_desktop_config.json"));
      expect(r.absolute).not.toContain("REAL-DEVELOPER");
      // No `home` either: still derived from the resolved home, never the env.
      const ambient = resolveInstallPath({ clientId: "claude-desktop", scope: "user", os: "windows" });
      expect(ambient.absolute).toBe(join(homedir(), "AppData", "Roaming", "Claude", "claude_desktop_config.json"));
      expect(ambient.absolute).not.toContain("REAL-DEVELOPER");
      // An explicit appData still wins over both.
      const explicit = resolveInstallPath({
        clientId: "claude-desktop",
        scope: "user",
        os: "windows",
        home: "C:\\synth-home",
        appData: "C:\\explicit\\Roaming",
      });
      expect(explicit.absolute).toBe(join("C:\\explicit\\Roaming", "Claude", "claude_desktop_config.json"));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("an empty `appData` is treated as unset, never as a relative path", () => {
    // resolveInstallPath's own `opts.appData ?? join(home, ...)` was nullish-only,
    // so a caller-supplied "" -- or one threaded in from an empty-but-set
    // %APPDATA%, which is ordinary on Windows and in CI -- survived, and
    // claude-desktop resolved to the RELATIVE "Claude\claude_desktop_config.json".
    // doctor stats and prints that against the process cwd.
    const withHome = resolveInstallPath({
      clientId: "claude-desktop",
      scope: "user",
      os: "windows",
      home: "C:\\synth-home",
      appData: "",
    });
    expect(withHome.absolute).toBe(
      join("C:\\synth-home", "AppData", "Roaming", "Claude", "claude_desktop_config.json"),
    );
    // No `home` either: the fallback is still the resolved home, NOT the env
    // (this resolver stays pure), and the result is ABSOLUTE on any runner.
    const ambient = resolveInstallPath({ clientId: "claude-desktop", scope: "user", os: "windows", appData: "" });
    expect(ambient.absolute).toBe(join(homedir(), "AppData", "Roaming", "Claude", "claude_desktop_config.json"));
    expect(isAbsolute(ambient.absolute)).toBe(true);
  });

  it("Linux is refused with the undocumented-path reason, not 'not available'", () => {
    // An Error instance makes toThrow compare the WHOLE message, not a substring.
    expect(() =>
      resolveInstallPath({ clientId: "claude-desktop", scope: "user", os: "linux", home: "/home/alice" }),
    ).toThrow(
      new Error(
        "Claude Desktop cannot be configured on linux: Claude Desktop for Linux is in beta, and Anthropic has not documented where it reads claude_desktop_config.json",
      ),
    );
  });
});

describe("resolveAppDataDir", () => {
  it("treats an EMPTY %APPDATA% as unset and still resolves an ABSOLUTE dir", () => {
    // Empty-but-set env vars are ordinary on Windows and in CI. `env.APPDATA ??
    // join(homedir(), ...)` only falls back on null/undefined, so this returned
    // "" -- and every caller threads that into resolveInstallPath, which made
    // claude-desktop's path relative to the process cwd.
    const r = resolveAppDataDir({ env: { APPDATA: "" } });
    expect(r).toBe(join(homedir(), "AppData", "Roaming"));
    expect(isAbsolute(r)).toBe(true);
  });

  it("treats an empty `appData` override as unset, falling through to home then env", () => {
    expect(resolveAppDataDir({ appData: "", home: "C:\\synth-home" })).toBe(
      join("C:\\synth-home", "AppData", "Roaming"),
    );
    expect(resolveAppDataDir({ appData: "", env: { APPDATA: "D:\\Redirected\\Roaming" } })).toBe(
      "D:\\Redirected\\Roaming",
    );
  });

  it("precedence: explicit appData, then home, then the ambient %APPDATA%, then homedir()", () => {
    const env = { APPDATA: "D:\\Redirected\\Roaming" };
    // An explicit value wins over both, and a `home` override wins over the env
    // so a hermetic run cannot escape into the developer's real %APPDATA%.
    expect(resolveAppDataDir({ appData: "C:\\explicit\\Roaming", home: "C:\\synth-home", env })).toBe(
      "C:\\explicit\\Roaming",
    );
    expect(resolveAppDataDir({ home: "C:\\synth-home", env })).toBe(join("C:\\synth-home", "AppData", "Roaming"));
    // With neither, the ambient %APPDATA% is authoritative -- that is the
    // directory Claude Desktop reads when it is redirected off the home tree.
    expect(resolveAppDataDir({ env })).toBe("D:\\Redirected\\Roaming");
    expect(resolveAppDataDir({ env: {} })).toBe(join(homedir(), "AppData", "Roaming"));
    // An empty `home` is NOT re-interpreted as unset: falling through to the env
    // would aim a run that asked for a synthetic home at the real config file.
    expect(resolveAppDataDir({ home: "", env })).toBe(join("", "AppData", "Roaming"));
  });
});

describe("resolveInstallPath — Cursor", () => {
  it("user scope uses ~/.cursor/mcp.json", () => {
    const r = resolveInstallPath({ clientId: "cursor", scope: "user", os: "macos", home: "/Users/alice" });
    // Same reason as the Claude Desktop case: pin the path install writes, not
    // just the cosmetic display string.
    expect(r.absolute).toBe(join("/Users/alice", ".cursor", "mcp.json"));
    expect(r.display).toBe("~/.cursor/mcp.json");
  });

  it("project scope uses <project>/.cursor/mcp.json", () => {
    const r = resolveInstallPath({
      clientId: "cursor",
      scope: "project",
      os: "linux",
      home: "/home/alice",
      projectDir: "/home/alice/repo",
    });
    expect(r.absolute).toMatch(/[\\/]\.cursor[\\/]mcp\.json$/);
  });
});

describe("resolveInstallPath — VS Code", () => {
  it("lists the user scope FIRST, then the workspace one", () => {
    // Order is not cosmetic: enumerateProbeSlots walks this array, so it
    // decides --list and doctor row order, and every other multi-scope client
    // puts user first.
    const vscode = INSTALL_TARGETS.find((t) => t.clientId === "vscode");
    expect(vscode?.scopes.map((s) => s.scope)).toEqual(["user", "project"]);
  });

  it("resolves the workspace scope to <project>/.vscode/mcp.json", () => {
    const r = resolveInstallPath({
      clientId: "vscode",
      scope: "project",
      os: "linux",
      home: "/home/alice",
      projectDir: "/home/alice/repo",
    });
    expect(r.absolute).toMatch(/[\\/]\.vscode[\\/]mcp\.json$/);
  });

  it("resolves the user scope per-OS, and keeps the `servers` key on both", () => {
    const linux = resolveInstallPath({
      clientId: "vscode",
      scope: "user",
      os: "linux",
      home: "/home/alice",
    });
    expect(linux.absolute).toBe(join("/home/alice", ".config", "Code", "User", "mcp.json"));
    expect(linux.containerPath).toEqual(["servers"]);
    expect(linux.display).toBe("~/.config/Code/User/mcp.json");

    // VS Code keeps its user data under $XDG_CONFIG_HOME/Code when that is
    // set; the hardcoded ~/.config named a file VS Code never read there.
    // `resolve` makes the value absolute on whichever OS runs the suite.
    const xdg = resolve("/xdg");
    const redirected = resolveInstallPath({
      clientId: "vscode",
      scope: "user",
      os: "linux",
      home: "/home/alice",
      clientEnv: { xdgConfigHome: ` ${xdg} ` },
    });
    expect(redirected.absolute).toBe(join(xdg, "Code", "User", "mcp.json"));
    expect(redirected.display).toBe("$XDG_CONFIG_HOME/Code/User/mcp.json");
    expect(redirected.containerPath).toEqual(["servers"]);
    // A relative value keeps the default: VS Code resolves it against the cwd
    // it was launched from, which install cannot know.
    for (const xdgConfigHome of ["rel/cfg", "   "]) {
      const fallback = resolveInstallPath({
        clientId: "vscode",
        scope: "user",
        os: "linux",
        home: "/home/alice",
        clientEnv: { xdgConfigHome },
      });
      expect(fallback.absolute, xdgConfigHome).toBe(join("/home/alice", ".config", "Code", "User", "mcp.json"));
    }
    // Linux only: macOS does not follow it.
    expect(
      resolveInstallPath({
        clientId: "vscode",
        scope: "user",
        os: "macos",
        home: "/Users/alice",
        clientEnv: { xdgConfigHome: xdg },
      }).absolute,
    ).toBe(join("/Users/alice", "Library", "Application Support", "Code", "User", "mcp.json"));

    const macos = resolveInstallPath({
      clientId: "vscode",
      scope: "user",
      os: "macos",
      home: "/Users/alice",
    });
    expect(macos.absolute).toBe(join("/Users/alice", "Library", "Application Support", "Code", "User", "mcp.json"));

    // %APPDATA% is resolved by the CALLER and handed in, never read from the
    // environment here -- that purity is what keeps install's write, --list,
    // doctor and try naming the same file.
    const windows = resolveInstallPath({
      clientId: "vscode",
      scope: "user",
      os: "windows",
      home: "C:\\Users\\alice",
      appData: "C:\\Users\\alice\\AppData\\Roaming",
    });
    expect(windows.absolute).toBe(join("C:\\Users\\alice\\AppData\\Roaming", "Code", "User", "mcp.json"));
    expect(windows.display).toBe("%APPDATA%\\Code\\User\\mcp.json");
  });
});

describe("resolveInstallPath — Windsurf and Gemini CLI", () => {
  it("resolves Windsurf to one cross-platform user file", () => {
    // The `~` expansion is %USERPROFILE% on Windows, so one join covers all
    // three OSes. Windsurf has no workspace config at all.
    for (const os of ["linux", "macos", "windows"] as const) {
      const r = resolveInstallPath({ clientId: "windsurf", scope: "user", os, home: "/h" });
      expect(r.absolute).toBe(join("/h", ".codeium", "windsurf", "mcp_config.json"));
      expect(r.containerPath).toEqual(["mcpServers"]);
    }
    const windsurf = INSTALL_TARGETS.find((t) => t.clientId === "windsurf");
    expect(windsurf?.scopes.map((s) => s.scope)).toEqual(["user"]);
  });

  it("resolves both Gemini CLI scopes to settings.json", () => {
    const user = resolveInstallPath({ clientId: "gemini-cli", scope: "user", os: "linux", home: "/h" });
    expect(user.absolute).toBe(join("/h", ".gemini", "settings.json"));

    const project = resolveInstallPath({
      clientId: "gemini-cli",
      scope: "project",
      os: "linux",
      home: "/h",
      projectDir: "/p",
    });
    expect(project.absolute).toBe(join("/p", ".gemini", "settings.json"));
    // mcpServers is a TOP-LEVEL key, distinct from the sibling `mcp` object
    // that holds Gemini's own discovery knobs.
    expect(project.containerPath).toEqual(["mcpServers"]);
  });

  it("tells the user Gemini CLI starts no server in an untrusted folder, and how to trust it", () => {
    // Measured on Gemini CLI 0.66.0: an untrusted folder lists every server
    // -- user-level ones too -- as Disabled. Without this sentence the
    // install succeeds and yaw-mcp silently never appears there.
    const notes = INSTALL_TARGETS.find((t) => t.clientId === "gemini-cli")?.notes ?? "";
    expect(notes).toContain("in a folder you have not trusted");
    expect(notes).toContain('"Do you trust the files in this folder?"');
    expect(notes).toContain("Disabled");
    // A non-TTY run (measured: `gemini mcp list`) never shows the prompt.
    expect(notes).toContain("Non-interactive runs never ask");
    // install prints notes verbatim, and Windows consoles mangle non-ASCII.
    expect(notes).toMatch(/^[\x20-\x7e]*$/);
  });
});

describe("buildLaunchEntry", () => {
  it("Windows wraps npx in cmd /c (npx.cmd shim workaround)", () => {
    const e = buildLaunchEntry({ os: "windows" });
    expect(e.command).toBe("cmd");
    // @latest so npx re-resolves the newest release on every spawn.
    expect(e.args).toEqual(["/c", "npx", "-y", "@yawlabs/mcp@latest"]);
    expect(e.env).toBeUndefined();
  });

  it("macOS/Linux runs npx directly", () => {
    for (const os of ["macos", "linux"] as const) {
      const e = buildLaunchEntry({ os });
      expect(e.command).toBe("npx");
      expect(e.args).toEqual(["-y", "@yawlabs/mcp@latest"]);
    }
  });

  // Hosting the BROKER on oam (distinct from bundles.json `runtime: "oam"`,
  // which hosts the sidecars it spawns).
  it("hosts the broker on oam when both the binary and a durable entry resolve", () => {
    for (const os of ["windows", "macos", "linux"] as const) {
      const e = buildLaunchEntry({
        os,
        oamBinPath: "/usr/local/bin/oam",
        oamEntry: "/opt/nm/@yawlabs/mcp/dist/index.js",
      });
      expect(e.command).toBe("/usr/local/bin/oam");
      // No cmd /c even on Windows: that wrap exists for npx's .cmd shim, and
      // oam is a real executable the client can spawn directly.
      expect(e.args).toEqual(["run", "--no-check", "/opt/nm/@yawlabs/mcp/dist/index.js"]);
      expect(e.env).toBeUndefined();
    }
  });

  it("prefers upstream over oam when both are supplied", () => {
    // Precedence here is positional -- `upstream` returns before the oam
    // branch is reached. `yaw-mcp try` always passes upstream, so a
    // reordering would silently route trial entries through oam and point
    // them at the BROKER's binary instead of the upstream's launcher.
    const e = buildLaunchEntry({
      os: "linux",
      upstream: { command: "uvx", args: ["some-server"] },
      oamBinPath: "/usr/local/bin/oam",
      oamEntry: "/opt/nm/@yawlabs/mcp/dist/index.js",
    });
    expect(e.command).toBe("uvx");
    expect(e.args).toEqual(["some-server"]);
  });

  it("ignores oam when pkg pins a version, rather than emitting a name-only pin", () => {
    // npx honours a pinned spec on every spawn; an oamEntry is a resolved path
    // the caller looked up for its own package. Combining them would name one
    // version and run whatever is on disk, so the pin wins and oam is skipped.
    const e = buildLaunchEntry({
      os: "linux",
      pkg: "@yawlabs/mcp@0.73.0",
      oamBinPath: "/usr/local/bin/oam",
      oamEntry: "/opt/nm/@yawlabs/mcp/dist/index.js",
    });
    expect(e.command).toBe("npx");
    expect(e.args).toEqual(["-y", "@yawlabs/mcp@0.73.0"]);
  });

  it("keeps the npx entry when either half is missing", () => {
    // oam absent -> npx. The feature can only ever be an upgrade AT WRITE TIME:
    // it never replaces a launcher that works right now. (It says nothing about
    // later -- the entry is baked, so a subsequent oam or @yawlabs/mcp uninstall
    // breaks it with no retry and no downgrade. See BuildLaunchEntryOptions.)
    const noBin = buildLaunchEntry({ os: "linux", oamBinPath: null, oamEntry: "/opt/nm/@yawlabs/mcp/dist/index.js" });
    expect(noBin.command).toBe("npx");
    // oam present but yaw-mcp only in the npx cache -> npx, because a config
    // file must not persist a path under ~/.npm/_npx that can be evicted.
    const noEntry = buildLaunchEntry({ os: "linux", oamBinPath: "/usr/local/bin/oam", oamEntry: null });
    expect(noEntry.command).toBe("npx");
    expect(noEntry.args).toEqual(["-y", "@yawlabs/mcp@latest"]);
  });

  // The shape the probe actually produces without OAM_BIN. Every other fixture
  // here passes an absolute path, which is why a bare-name entry shipped:
  // `{command: "oam"}` resolves against the CLIENT's PATH, and a GUI-launched
  // client (Claude Desktop / Cursor from the Dock or Explorer) never inherited
  // the shell PATH that oam's installer nudged. The gate is inside
  // buildLaunchEntry, not only in its caller, so no caller can reintroduce it.
  it("refuses a non-absolute oam binary and stays on npx", () => {
    for (const [os, bareName] of [
      ["linux", "oam"],
      ["macos", "oam"],
      ["windows", "oam.exe"],
    ] as const) {
      const e = buildLaunchEntry({ os, oamBinPath: bareName, oamEntry: "/opt/nm/@yawlabs/mcp/dist/index.js" });
      expect(e.command).not.toBe(bareName);
      expect(e.command).toBe(os === "windows" ? "cmd" : "npx");
      expect(e.args).toEqual(
        os === "windows" ? ["/c", "npx", "-y", "@yawlabs/mcp@latest"] : ["-y", "@yawlabs/mcp@latest"],
      );
    }
    // A relative path is a bare name with extra steps -- same refusal.
    expect(
      buildLaunchEntry({ os: "linux", oamBinPath: "./bin/oam", oamEntry: "/opt/nm/@yawlabs/mcp/dist/index.js" })
        .command,
    ).toBe("npx");
  });

  // yaw-mcp is local-only: the default entry carries no env at all. There is
  // no longer a `token` option to embed YAW_MCP_TOKEN with.
  it("never sets env on the default entry", () => {
    for (const os of ["macos", "linux", "windows"] as const) {
      expect(buildLaunchEntry({ os }).env).toBeUndefined();
    }
  });

  it("triple-caret-escapes cmd metacharacters for a .cmd SHIM command on Windows", () => {
    // The entry is spawned by the MCP CLIENT, whose libuv only quotes argv
    // elements containing space/tab/quote. A bare `&` in a catalog arg would
    // otherwise reach cmd.exe unquoted and run the tail as a second command
    // at client-spawn time (a query-string arg truncates the same way).
    //
    // `npx` is a `.cmd` shim: cmd parses the line once, launches npx.cmd, and
    // npx.cmd forwards the args through `%*`, which cmd RE-PARSES. So an arg
    // must survive TWO cmd parses -- triple-caret (`^^^&` -> `^&` -> `&`). The
    // single caret this shipped with was a no-op against the shim: the outer
    // cmd stripped it and the bare `&` split inside the shim (reproduced live).
    const e = buildLaunchEntry({
      os: "windows",
      upstream: { command: "npx", args: ["-y", "some-server", "--url", "https://api/x?a=1&b=2"] },
    });
    expect(e.command).toBe("cmd");
    // Command token (`npx`, no metachar) unescaped; the metachar ARG triple-caret.
    expect(e.args).toEqual(["/c", "npx", "-y", "some-server", "--url", "https://api/x?a=1^^^&b=2"]);
  });

  it("single-caret-escapes cmd metacharacters for a DIRECT-exe command on Windows", () => {
    // `node` is a real exe, launched directly -- one cmd parse, no `%*`
    // re-parse -- so its args escape at the single-parse depth (`^&` -> `&`).
    // Triple-caret here would deliver a corrupted `^&` to the child.
    const e = buildLaunchEntry({
      os: "windows",
      upstream: { command: "node", args: ["server.js", "--url", "https://api/x?a=1&b=2"] },
    });
    expect(e.command).toBe("cmd");
    expect(e.args).toEqual(["/c", "node", "server.js", "--url", "https://api/x?a=1^&b=2"]);
  });

  it("single-caret-escapes for a uvx-hosted server (uvx.exe is direct, not a .cmd shim)", () => {
    // uv ships `uvx.exe`, so a uvx-hosted upstream is reached after ONE cmd
    // parse. Classifying uvx as a shim triple-caret escaped the arg and the
    // server received the corrupted `^&` instead of `&` -- the query string it
    // was handed silently carried a stray caret.
    const e = buildLaunchEntry({
      os: "windows",
      upstream: { command: "uvx", args: ["mcp-server-x", "--url", "https://api/x?a=1&b=2"] },
    });
    expect(e.command).toBe("cmd");
    expect(e.args).toEqual(["/c", "uvx", "mcp-server-x", "--url", "https://api/x?a=1^&b=2"]);
  });

  it("single-caret-escapes for a uv-hosted server (uv.exe is direct, like the uvx.exe beside it)", () => {
    // Bare `uv` (a catalog entry launching `uv run <srv>`) is the native exe
    // the bootstrap itself installs (uv-bootstrap.ts), reached after ONE cmd
    // parse. It was missing from the direct-binary set, so isCmdShimLauncher
    // failed it safe to "shim" and triple-caret escaped the arg -- uv.exe
    // received `^&` for `&`, the same defect the uvx case above was written
    // to stop.
    expect(isCmdShimLauncher("uv")).toBe(false);
    const e = buildLaunchEntry({
      os: "windows",
      upstream: { command: "uv", args: ["run", "srv", "--url", "https://x?a=1&b=2"] },
    });
    expect(e.command).toBe("cmd");
    expect(e.args).toEqual(["/c", "uv", "run", "srv", "--url", "https://x?a=1^&b=2"]);
  });

  it("refuses an upstream command containing whitespace on Windows", () => {
    // `command` goes into the `cmd /c` wrap verbatim (escapeCmdArg shape 3:
    // libuv quote-wraps a space-bearing token). But `cmd /c` strips the FIRST
    // and LAST quote of the line whenever a second token is quoted too, so the
    // command loses its opening quote and the client's spawn dies with
    // `'C:\Program' is not recognized`. Refuse at write time instead of
    // persisting an entry that fails later, in someone else's process.
    expect(() =>
      buildLaunchEntry({
        os: "windows",
        upstream: { command: "C:\\Program Files\\demo\\srv.cmd", args: ["--flag=a b"] },
      }),
    ).toThrow(/launcher command that contains whitespace/);
    // Non-Windows has no cmd.exe in the spawn path -- the same command is fine.
    const posix = buildLaunchEntry({
      os: "linux",
      upstream: { command: "/opt/demo dir/srv", args: ["--flag=a b"] },
    });
    expect(posix.command).toBe("/opt/demo dir/srv");
    expect(posix.args).toEqual(["--flag=a b"]);
  });

  it("refuses an upstream arg that combines a quote and a cmd metacharacter", () => {
    // The exact hostile-catalog injection escapeCmdArg's own comment closes:
    // `a"&echo X` breaks out of libuv's quoting under cmd.exe's quote-counting
    // parser and runs `echo X` at client-spawn time. No escaping is safe, so
    // buildLaunchEntry throws rather than emit an exploitable entry.
    expect(() =>
      buildLaunchEntry({
        os: "windows",
        upstream: { command: "npx", args: ["-y", "some-server", '--x=a"&calc'] },
      }),
    ).toThrow(/double-quote and a cmd\.exe metacharacter/);
  });

  it("passes a quote-bearing but metachar-free JSON arg through verbatim on Windows", () => {
    // Legitimate MCP config args (`--config {"a":1}`) must keep working: libuv
    // quote-wraps them and cmd, with no metachar to act on, passes them intact.
    const e = buildLaunchEntry({
      os: "windows",
      upstream: { command: "npx", args: ["-y", "some-server", "--config", '{"a":1}'] },
    });
    expect(e.args).toEqual(["/c", "npx", "-y", "some-server", "--config", '{"a":1}']);
  });

  it("leaves upstream args verbatim on macOS/Linux (no cmd.exe in the spawn path)", () => {
    const e = buildLaunchEntry({
      os: "linux",
      upstream: { command: "uvx", args: ["some-server", "--url", "https://api/x?a=1&b=2"] },
    });
    expect(e.command).toBe("uvx");
    expect(e.args).toEqual(["some-server", "--url", "https://api/x?a=1&b=2"]);
  });
});

describe("isCmdShimLauncher", () => {
  it("classifies known .cmd/.bat shim launchers as shims", () => {
    // npm-generated wrappers: every global npm bin and every node_modules/.bin
    // entry is a `.cmd` on Windows.
    for (const c of ["npx", "npm", "pnpm", "yarn", "bunx"]) {
      expect(isCmdShimLauncher(c), c).toBe(true);
    }
    // Explicit extension and a full path both resolve by basename.
    expect(isCmdShimLauncher("npx.cmd")).toBe(true);
    expect(isCmdShimLauncher("C:\\Users\\me\\AppData\\Roaming\\npm\\npx.cmd")).toBe(true);
    expect(isCmdShimLauncher("some-tool.bat")).toBe(true);
    // A hand-rolled `uvx.cmd` is still caught by the extension test, even
    // though the bare `uvx` stem is classified direct below.
    expect(isCmdShimLauncher("uvx.cmd")).toBe(true);
  });

  it("classifies real executables as direct (not shims)", () => {
    // uvx/pipx are in this list, not the shim list: uv ships `uvx.exe` beside
    // `uv.exe` (yaw-mcp's own uv bootstrap installs exactly that native binary)
    // and pipx installs `pipx.exe`. Calling them shims charged their args a
    // caret level they never spend -- a no-space metachar arg was triple-caret
    // escaped and arrived at uvx.exe as the corrupted `^&` instead of `&`.
    for (const c of ["node", "deno", "bun", "python", "python3", "uvx", "pipx", "docker", "dotnet", "java", "go"]) {
      expect(isCmdShimLauncher(c), c).toBe(false);
    }
    expect(isCmdShimLauncher("node.exe")).toBe(false);
    expect(isCmdShimLauncher("C:\\Program Files\\nodejs\\node.exe")).toBe(false);
    expect(isCmdShimLauncher("foo.com")).toBe(false);
    expect(isCmdShimLauncher("uvx.exe")).toBe(false);
  });

  it("fails SAFE for an unknown bare name (treated as a shim)", () => {
    // cmd can resolve a bare name to a `.cmd` via PATHEXT, so the injection-safe
    // default is to over-escape (shim depth), never under-escape.
    expect(isCmdShimLauncher("mystery-launcher")).toBe(true);
  });
});

describe("escapeCmdArg (Windows cmd /c metacharacter neutralization)", () => {
  it("triple-caret-escapes metachars for the SHIM path (survives the %* re-parse)", () => {
    // A shim (npx.cmd) forwards args through `%*`, which cmd RE-PARSES, so a
    // metachar must survive TWO cmd parses: `^^^&` -> `^&` -> `&`.
    expect(escapeCmdArg("https://api/x?a=1&b=2", { shim: true })).toBe("https://api/x?a=1^^^&b=2");
    expect(escapeCmdArg("a|b", { shim: true })).toBe("a^^^|b");
    expect(escapeCmdArg("a<b>c", { shim: true })).toBe("a^^^<b^^^>c");
    expect(escapeCmdArg("x^y", { shim: true })).toBe("x^^^^y");
    expect(escapeCmdArg("(group)", { shim: true })).toBe("^^^(group^^^)");
  });

  it("single-caret-escapes metachars for the DIRECT-exe path (one cmd parse)", () => {
    expect(escapeCmdArg("https://api/x?a=1&b=2", { shim: false })).toBe("https://api/x?a=1^&b=2");
    expect(escapeCmdArg("a|b", { shim: false })).toBe("a^|b");
    expect(escapeCmdArg("a<b>c", { shim: false })).toBe("a^<b^>c");
    expect(escapeCmdArg("x^y", { shim: false })).toBe("x^^y");
    expect(escapeCmdArg("(group)", { shim: false })).toBe("^(group^)");
  });

  it("leaves a quote-bearing but metachar-free arg alone (legit JSON must survive)", () => {
    // libuv quote-wraps + escapes it and cmd, with nothing to act on, passes it
    // through intact; a caret would corrupt it inside libuv's quotes.
    for (const shim of [true, false]) {
      expect(escapeCmdArg('{"a":1}', { shim })).toBe('{"a":1}');
      expect(escapeCmdArg('{"a":"b"}', { shim })).toBe('{"a":"b"}');
      expect(escapeCmdArg('say "hi"', { shim })).toBe('say "hi"');
    }
  });

  it("leaves a space/tab arg (no quote) alone -- libuv quotes it, caret would corrupt", () => {
    for (const shim of [true, false]) {
      expect(escapeCmdArg("foo & bar", { shim })).toBe("foo & bar");
      expect(escapeCmdArg("a\t&b", { shim })).toBe("a\t&b");
    }
  });

  it("REFUSES an arg combining a double-quote and a cmd metacharacter", () => {
    // The injection escapeCmdArg's comment closes: parity flips through libuv's
    // \" and no caret depth can neutralize the exposed metachar, so we throw.
    for (const shim of [true, false]) {
      expect(() => escapeCmdArg('a"&echo X', { shim })).toThrow(/double-quote and a cmd\.exe metacharacter/);
      expect(() => escapeCmdArg('{"url":"https://x?a=1&b=2"}', { shim })).toThrow(/command injection/);
      expect(() => escapeCmdArg('x"|y', { shim })).toThrow();
    }
  });

  it("REFUSES an arg that contains a line break, in every other shape", () => {
    // cmd.exe stops reading its command line at a CR/LF: `a\nver` reached the
    // child as `a`. It used to pass through shape 4 unchanged.
    for (const shim of [true, false]) {
      for (const arg of ["a\nver", "a\rver", "a\r\nver", "x\n&echo INJ", "has space\nand break", '{"a":\n1}']) {
        expect(() => escapeCmdArg(arg, { shim }), JSON.stringify(arg)).toThrow(/line break \(CR or LF\)/);
      }
    }
    // The command token goes through the same check.
    expect(() => buildLaunchEntry({ os: "windows", upstream: { command: "npx\n", args: ["-y", "srv"] } })).toThrow(
      /line break/,
    );
    expect(() => buildLaunchEntry({ os: "windows", upstream: { command: "npx", args: ["-y", "srv\nx"] } })).toThrow(
      /line break/,
    );
    // Not on the other OSes, where no cmd.exe sits between client and server.
    expect(buildLaunchEntry({ os: "linux", upstream: { command: "npx", args: ["-y", "srv\nx"] } }).args).toEqual([
      "-y",
      "srv\nx",
    ]);
  });

  it("leaves plain args and % untouched", () => {
    for (const shim of [true, false]) {
      expect(escapeCmdArg("-y", { shim })).toBe("-y");
      expect(escapeCmdArg("@yawlabs/mcp@latest", { shim })).toBe("@yawlabs/mcp@latest");
      // `%` is deliberately not escaped: cmd expands %VAR% before caret
      // processing, so a caret cannot neutralize it anyway.
      expect(escapeCmdArg("100%", { shim })).toBe("100%");
    }
  });
});

// Empirical proof on a real Windows box: spawn the escaped args through both a
// `%*`-forwarding `.cmd` shim and a direct exe, EXACTLY as an MCP client would
// spawn the stored entry, and assert the argv the child actually receives is
// the intended value -- with no injected command executing. On non-win32 there
// is no cmd.exe, so this collapses to the string-level assertions above; the
// win32 spawn is what proves the string-level expectations are the RIGHT ones.
describe("escapeCmdArg / buildLaunchEntry -- spawn-through-shim (win32 only)", () => {
  const runWin = process.platform === "win32";
  // Every test here spawns real `cmd /c` children -- the point of the block is
  // that only a genuine spawn proves the escaping. A Windows process spawn is
  // tens of ms idle but runs into seconds when the parallel suite has the CPU
  // oversubscribed (the full run packs 406 s of test time into 87 s of wall
  // clock), and the 11-spawn case below blew the 30 s global testTimeout on a
  // release run while passing in 6 s standalone. These budgets are sized for
  // spawn-under-contention; they are not a hint that the work is slow.
  const WIN_SPAWN_TIMEOUT_MS = 180_000;
  const tmp = runWin ? mkdtempSync(join(tmpdir(), "yaw-cmdesc-")) : "";
  afterAll(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  // echo-argv.js prints the argv it received, framed so we can tell it apart
  // from anything an injection ran. Written via fs (not a bash heredoc) so
  // backslashes survive verbatim on this box.
  function setupFixtures(): { echo: string; env: NodeJS.ProcessEnv } {
    const echo = join(tmp, "echo-argv.js");
    writeFileSync(echo, 'process.stdout.write("<<<A>>>"+JSON.stringify(process.argv.slice(2))+"<<<Z>>>\\n");\n');
    // A shim that forwards its args through %*, standing in for npx.cmd.
    writeFileSync(join(tmp, "myshim.cmd"), `@echo off\r\nnode "${echo}" %*\r\n`);
    const env = { ...process.env, PATH: `${tmp};${process.env.PATH ?? ""}` };
    return { echo, env };
  }

  function argvFrom(stdout: string): string[] | null {
    const m = stdout.match(/<<<A>>>([\s\S]*?)<<<Z>>>/);
    return m ? (JSON.parse(m[1]) as string[]) : null;
  }

  // `cmd /c <args...>` in `tmp`, bounded. The per-test budget above cannot
  // interrupt a SYNCHRONOUS spawn, so a hung child would block the worker for
  // good; a per-spawn timeout turns it into a failure (spawnSync reports the
  // kill as `error`), and the budget it needs is one spawn under contention.
  function runCmd(args: string[], env?: NodeJS.ProcessEnv): string {
    const r = spawnSync("cmd", ["/c", ...args], {
      cwd: tmp,
      encoding: "utf8",
      env,
      timeout: 30_000,
      windowsHide: true,
    });
    expect(r.error, `cmd /c ${args.join(" ")}`).toBeUndefined();
    return r.stdout;
  }

  // Spawn `cmd /c myshim <stored...>` -- shim resolves off PATH like npx does.
  function deliverViaShim(stored: string[], env: NodeJS.ProcessEnv): string[] | null {
    return argvFrom(runCmd(["myshim", ...stored], env));
  }

  // Spawn `cmd /c node echo.js <stored...>` -- node.exe is a real exe (direct).
  function deliverViaDirect(stored: string[], echo: string): string[] | null {
    return argvFrom(runCmd(["node", echo, ...stored]));
  }

  it.runIf(runWin)(
    "SHIM path delivers every escaped arg intact through the %* re-parse",
    () => {
      const { env } = setupFixtures();
      const intended = [
        "hello",
        "https://api/x?a=1&b=2", // the reproduced truncation payload
        "a|b",
        "a<b>c",
        "x^y",
        "(group)",
        "a&b|c",
        "C:\\a&b\\dir\\", // metachar + trailing backslash
        "foo & bar", // space -> libuv quotes it
        '{"a":1}', // quote, no metachar -> verbatim
        '{"a": "b c"}', // quote + space, no metachar
      ];
      for (const A of intended) {
        const stored = escapeCmdArg(A, { shim: true });
        expect(deliverViaShim([stored], env), `intended=${A} stored=${stored}`).toEqual([A]);
      }
    },
    WIN_SPAWN_TIMEOUT_MS,
  );

  it.runIf(runWin)(
    "DIRECT path delivers every escaped arg intact (single cmd parse)",
    () => {
      const { echo } = setupFixtures();
      const intended = ["hello", "https://api/x?a=1&b=2", "a|b", "x^y", "(group)", "foo & bar", '{"a":1}'];
      for (const A of intended) {
        const stored = escapeCmdArg(A, { shim: false });
        expect(deliverViaDirect([stored], echo), `intended=${A} stored=${stored}`).toEqual([A]);
      }
    },
    WIN_SPAWN_TIMEOUT_MS,
  );

  it.runIf(runWin)(
    "a full buildLaunchEntry shim entry delivers all args intact",
    () => {
      const { env } = setupFixtures();
      // Build the real entry, then swap the shim command name so it resolves to
      // our %*-forwarding fixture instead of the real npx.
      const entry = buildLaunchEntry({
        os: "windows",
        upstream: { command: "npx", args: ["-y", "@demo/mcp", "--url", "https://api/x?a=1&b=2", "--flag", "a|b"] },
      });
      expect(entry.command).toBe("cmd");
      // entry.args = ["/c", "npx", ...escaped]; replace "npx" with "myshim".
      const stored = entry.args.slice(2);
      expect(deliverViaShim(stored, env)).toEqual([
        "-y",
        "@demo/mcp",
        "--url",
        "https://api/x?a=1&b=2",
        "--flag",
        "a|b",
      ]);
    },
    WIN_SPAWN_TIMEOUT_MS,
  );

  it.runIf(runWin)(
    "the reproduced payload does NOT execute the injected command (shim)",
    () => {
      const { env } = setupFixtures();
      // No-space metachar payload -> exercises the CARET path (the one bug #1
      // fixed), not the libuv-quote path. `x&cd>PWNED.txt` WOULD create the file
      // if the `&` split the line (verified: unescaped it does). Triple-caret
      // neutralizes it so the whole thing arrives as one literal argv element.
      rmSync(join(tmp, "PWNED.txt"), { force: true });
      const stored = escapeCmdArg("x&cd>PWNED.txt", { shim: true });
      expect(deliverViaShim([stored], env)).toEqual(["x&cd>PWNED.txt"]);
      const exists = runCmd(["if", "exist", "PWNED.txt", "echo", "YES"]);
      expect(exists).not.toContain("YES");
    },
    WIN_SPAWN_TIMEOUT_MS,
  );

  it.runIf(runWin)(
    "a bare & would inject WITHOUT escaping -- the fixture proves the harness bites",
    () => {
      // Control: the UNescaped payload truncates at `&` through the shim, proving
      // the shim path really does re-parse (so the pass above is meaningful).
      const { env } = setupFixtures();
      expect(deliverViaShim(["https://api/x?a=1&b=2"], env)).toEqual(["https://api/x?a=1"]);
      // And the OLD single-caret form is likewise a no-op against the shim.
      expect(deliverViaShim(["https://api/x?a=1^&b=2"], env)).toEqual(["https://api/x?a=1"]);
    },
    WIN_SPAWN_TIMEOUT_MS,
  );
});

describe("claudeCodeProjectKey (projects[] key spelling)", () => {
  // Claude Code writes projects[] keys with forward slashes on every OS.
  // Writing resolve()'s backslash spelling verbatim created a NEW sibling
  // key Claude Code never reads: install printed Done, doctor/--list said
  // "installed" (same wrong key), and /mcp showed nothing.
  it("normalizes a Windows drive-letter path to forward slashes", () => {
    expect(claudeCodeProjectKey("C:\\Users\\me\\repo")).toBe("C:/Users/me/repo");
  });

  it("leaves an already forward-slash Windows path untouched", () => {
    expect(claudeCodeProjectKey("C:/Users/me/repo")).toBe("C:/Users/me/repo");
  });

  it("normalizes a UNC path", () => {
    expect(claudeCodeProjectKey("\\\\server\\share\\repo")).toBe("//server/share/repo");
  });

  it("leaves POSIX paths untouched, even ones containing a backslash in a name", () => {
    expect(claudeCodeProjectKey("/home/alice/repo")).toBe("/home/alice/repo");
    // Scoped to Windows-shaped paths: a legal (if cursed) POSIX dir name
    // containing a backslash must not be mangled.
    expect(claudeCodeProjectKey("/home/alice/weird\\name")).toBe("/home/alice/weird\\name");
  });

  // The lookup is case-sensitive, and Claude Code looks under its cwd as the
  // shell reported it: Git Bash and PowerShell report "C:" even after
  // `cd c:/...`. resolve() keeps a typed lower-case drive letter, so without
  // the fold `--project-dir c:/repo` wrote a "c:/repo" key those sessions
  // never read -- while install, doctor and --list all agreed it was there.
  it("upper-cases a lower-case drive letter (forward-slash input)", () => {
    expect(claudeCodeProjectKey("c:/Users/me/repo")).toBe("C:/Users/me/repo");
  });

  it("upper-cases a lower-case drive letter (backslash input)", () => {
    expect(claudeCodeProjectKey("c:\\Users\\me\\repo")).toBe("C:/Users/me/repo");
  });

  it("upper-cases the drive root itself", () => {
    expect(claudeCodeProjectKey("d:\\")).toBe("D:/");
  });

  it("folds ONLY the drive letter -- the rest of the path keeps its case", () => {
    // Git Bash and PowerShell keep the rest as typed (`cd c:/users` ->
    // C:\users), so Claude Code's key does too; folding more would break the
    // match.
    expect(claudeCodeProjectKey("d:\\users\\Me\\REPO")).toBe("D:/users/Me/REPO");
  });

  it("upper-cases nothing in a UNC path, which has no drive letter", () => {
    expect(claudeCodeProjectKey("\\\\c\\share\\repo")).toBe("//c/share/repo");
    expect(claudeCodeProjectKey("\\\\server\\Share\\repo")).toBe("//server/Share/repo");
  });

  it("upper-cases nothing in a POSIX path, drive-ish or not", () => {
    // /c/... is Git Bash's own spelling of C:\ -- still a POSIX string here.
    expect(claudeCodeProjectKey("/c/users/me/repo")).toBe("/c/users/me/repo");
    expect(claudeCodeProjectKey("/home/alice/c:/repo")).toBe("/home/alice/c:/repo");
  });

  // Claude Code and typed's CLI both look the key up under the session's
  // working directory, which never ends in a separator below a root -- and
  // typed's matcher folds separators and (on win32) case but NOT a trailing
  // slash. So a key that kept one is a key neither of them reads.
  it("drops a trailing separator on every shape, but never below a root", () => {
    expect(claudeCodeProjectKey("C:/Users/me/repo/")).toBe("C:/Users/me/repo");
    expect(claudeCodeProjectKey("c:\\Users\\me\\repo\\")).toBe("C:/Users/me/repo");
    expect(claudeCodeProjectKey("C:\\Users\\me\\repo\\\\")).toBe("C:/Users/me/repo");
    expect(claudeCodeProjectKey("/home/alice/repo/")).toBe("/home/alice/repo");
    expect(claudeCodeProjectKey("/home/alice/repo//")).toBe("/home/alice/repo");
    expect(claudeCodeProjectKey("\\\\server\\share\\repo\\")).toBe("//server/share/repo");
    // Roots keep theirs: "C:/", "/" and a UNC share root are what a session
    // started AT a root reports.
    expect(claudeCodeProjectKey("C:\\")).toBe("C:/");
    expect(claudeCodeProjectKey("/")).toBe("/");
    expect(claudeCodeProjectKey("\\\\server\\share\\")).toBe("//server/share/");
    // A POSIX name may end in a backslash; only "/" is a separator there.
    expect(claudeCodeProjectKey("/home/alice/weird\\")).toBe("/home/alice/weird\\");
  });

  it("keys a trailing-slash absolute projectDir without the slash through resolveInstallPath", () => {
    // resolveInstallPath passes an ALREADY-absolute projectDir through
    // unchanged -- it does not resolve() it -- so this is the route on which a
    // trailing slash reaches the key at all. A POSIX-rooted fixture is absolute
    // on every runner (isAbsolute("/x") is true on win32 too).
    const r = resolveInstallPath({
      clientId: "claude-code",
      scope: "local",
      os: "linux",
      home: "/synth/home",
      projectDir: "/synth/home/repo/",
    });
    expect(r.containerPath).toEqual(["projects", "/synth/home/repo", "mcpServers"]);
  });

  // Through the resolver every caller funnels through. Windows-only: on a
  // POSIX runner "c:..." is not absolute, so resolve() turns it into a POSIX
  // path under the cwd before the key is built.
  it.runIf(process.platform === "win32")(
    "resolveInstallPath keys a lower-case drive under the upper-case one, relative or absolute",
    () => {
      // Drive-relative "c:<name>" is NOT absolute, so resolveInstallPath
      // resolves it -- and resolve() keeps the typed lower-case drive.
      const rel = "c:yaw-drive-case-rel";
      const resolvedRel = resolve(rel);
      // Precondition, so this cannot pass vacuously if resolve() ever starts
      // folding the drive itself.
      expect(resolvedRel.slice(0, 2)).toBe("c:");
      const cases: Array<[string, string]> = [
        [rel, `C:${resolvedRel.slice(2).split("\\").join("/")}`],
        ["c:/Users/me/repo", "C:/Users/me/repo"],
        ["c:\\Users\\me\\repo", "C:/Users/me/repo"],
      ];
      for (const [projectDir, key] of cases) {
        const r = resolveInstallPath({
          clientId: "claude-code",
          scope: "local",
          os: "windows",
          home: "C:\\Users\\me",
          projectDir,
        });
        expect(r.containerPath).toEqual(["projects", key, "mcpServers"]);
      }
    },
  );
});

describe("isProjectLocalEntry", () => {
  // resolveStableNpmEntry calls a project node_modules "durable" too, and
  // install persists it into a machine-global config -- so install warns. Pure
  // string work on both separators, so POSIX literals are safe on a Windows
  // runner (nothing here routes through path.join).
  it("flags a node_modules under the tree cwd sits in", () => {
    expect(isProjectLocalEntry("/home/j/repo/node_modules/@yawlabs/mcp/dist/index.js", "/home/j/repo")).toBe(true);
    // Invoked from a subdirectory: still the same project tree.
    expect(isProjectLocalEntry("/home/j/repo/node_modules/@yawlabs/mcp/dist/index.js", "/home/j/repo/src/deep")).toBe(
      true,
    );
    // Trailing separator on cwd must not defeat the prefix compare.
    expect(isProjectLocalEntry("/home/j/repo/node_modules/@yawlabs/mcp/dist/index.js", "/home/j/repo/")).toBe(true);
  });

  it("does not flag a global install", () => {
    // The layouts that must stay quiet -- a false positive here would nag on
    // every correct global install, which is the recommended setup.
    for (const entry of [
      "/usr/local/lib/node_modules/@yawlabs/mcp/dist/index.js",
      "/opt/homebrew/lib/node_modules/@yawlabs/mcp/dist/index.js",
      "/home/j/.nvm/versions/node/v22.3.0/lib/node_modules/@yawlabs/mcp/dist/index.js",
      "C:\\Users\\j\\AppData\\Roaming\\npm\\node_modules\\@yawlabs\\mcp\\dist\\index.js",
    ]) {
      expect(isProjectLocalEntry(entry, "/home/j/repo")).toBe(false);
    }
    // A sibling checkout is not this one.
    expect(isProjectLocalEntry("/home/j/other/node_modules/@yawlabs/mcp/dist/index.js", "/home/j/repo")).toBe(false);
    // The reason the containment test only runs one way: an nvm/volta prefix
    // under HOME is "inside cwd" whenever install is run from the home dir.
    expect(
      isProjectLocalEntry("/home/j/.nvm/versions/node/v22.3.0/lib/node_modules/@yawlabs/mcp/dist/index.js", "/home/j"),
    ).toBe(false);
    // Prefix-but-not-path-segment: /home/j/repo2 is not inside /home/j/repo.
    expect(isProjectLocalEntry("/home/j/repo/node_modules/@yawlabs/mcp/dist/index.js", "/home/j/repo2")).toBe(false);
  });

  it("handles Windows separators and drive-letter case", () => {
    // process.cwd() and a resolved module path can disagree on drive-letter
    // case on Windows; a case-sensitive compare would silently never warn.
    // Platform pinned: the case fold is win32-only, so the default
    // (process.platform) made this assertion fail on a Linux/macOS runner.
    expect(
      isProjectLocalEntry(
        "C:\\Users\\j\\repo\\node_modules\\@yawlabs\\mcp\\dist\\index.js",
        "c:\\users\\j\\repo",
        "win32",
      ),
    ).toBe(true);
    expect(isProjectLocalEntry("C:/Users/j/repo/node_modules/@yawlabs/mcp/dist/index.js", "C:\\Users\\j\\repo")).toBe(
      true,
    );
  });

  it("returns false for paths with no node_modules segment", () => {
    expect(isProjectLocalEntry("/home/j/repo/dist/index.js", "/home/j/repo")).toBe(false);
    expect(isProjectLocalEntry("", "/home/j/repo")).toBe(false);
    // A node_modules at the filesystem root owns no project tree.
    expect(isProjectLocalEntry("/node_modules/@yawlabs/mcp/dist/index.js", "/")).toBe(false);
  });

  it("attributes a transitively-nested copy to the outer project tree", () => {
    // Anchoring on the innermost node_modules would compute a root of
    // <repo>/node_modules/x, which cwd is never inside -- so the warning would
    // silently never fire for a nested copy.
    expect(
      isProjectLocalEntry("/home/j/repo/node_modules/x/node_modules/@yawlabs/mcp/dist/index.js", "/home/j/repo"),
    ).toBe(true);
  });
});

describe("ENTRY_NAME", () => {
  it("is the stable key the installer writes under mcpServers / servers", () => {
    // Doctor depends on this constant to detect an existing install.
    expect(ENTRY_NAME).toBe("mcp");
  });
});

// Claude Code's projects[] lookup is byte-exact, so "c:/repo" and "C:/repo"
// are two entries to IT -- but one project to the user, and to every yaw-mcp
// command that reads them. These two functions are the ONLY place that
// equivalence is decided; every reader in install-cmd / doctor-cmd /
// import-cmd takes its paths from claudeCodeContainerPaths, and the
// source-shape scan in source-hygiene.test.ts holds that by accounting for
// each container read in tracked non-test source by shape -- a raw index into
// the projects object, a hand-built ["projects", ...] path, a C-style index
// loop and a wrapped helper call all fail it. Textual, so a net rather than a
// proof; its limits are stated where it lives. Pure, so unlike the
// command-level drive-case tests these run on every platform.
describe("sameClaudeCodeProjectKey (which two projects[] keys are one project)", () => {
  it("folds a leading drive letter, in both directions", () => {
    expect(sameClaudeCodeProjectKey("c:/Users/me/repo", "C:/Users/me/repo")).toBe(true);
    expect(sameClaudeCodeProjectKey("C:/Users/me/repo", "c:/Users/me/repo")).toBe(true);
    expect(sameClaudeCodeProjectKey("d:/x", "D:/x")).toBe(true);
  });

  it("is reflexive for every shape, drive or not", () => {
    for (const k of ["C:/repo", "c:/repo", "/home/alice/repo", "//server/share/repo", ""]) {
      expect(sameClaudeCodeProjectKey(k, k)).toBe(true);
    }
  });

  it("does NOT fold anything but the drive letter", () => {
    // The rest of the path is what Claude Code keys case-sensitively. Folding
    // it would merge two directories its own lookup keeps apart.
    expect(sameClaudeCodeProjectKey("C:/Users/me/Repo", "C:/Users/me/repo")).toBe(false);
    expect(sameClaudeCodeProjectKey("C:/users/me/repo", "C:/Users/me/repo")).toBe(false);
    // A different drive is a different disk, not a different case.
    expect(sameClaudeCodeProjectKey("c:/repo", "D:/repo")).toBe(false);
    // A separator difference is not a drive-letter difference.
    expect(sameClaudeCodeProjectKey("c:\\repo", "C:/repo")).toBe(false);
  });

  it("leaves POSIX and UNC keys matching only themselves", () => {
    // Neither shape has a drive letter, so there is nothing to fold and no way
    // for this to start merging keys on a Linux checkout.
    expect(sameClaudeCodeProjectKey("/home/alice/repo", "/home/Alice/repo")).toBe(false);
    expect(sameClaudeCodeProjectKey("//server/share/repo", "//Server/share/repo")).toBe(false);
    expect(sameClaudeCodeProjectKey("//c/share/repo", "//C/share/repo")).toBe(false);
  });

  it("does not fold a drive-RELATIVE spelling, which is not a directory", () => {
    // "c:repo" means "repo, relative to the cwd on drive C" -- resolveInstallPath
    // has already turned it into an absolute path before a key is built.
    expect(sameClaudeCodeProjectKey("c:repo", "C:repo")).toBe(false);
  });
});

describe("claudeCodeContainerPaths (the one place a projects[] key is resolved)", () => {
  const local = (key: string): string[] => ["projects", key, "mcpServers"];
  const withProjects = (...keys: string[]): Record<string, unknown> => ({
    projects: Object.fromEntries(keys.map((k) => [k, { mcpServers: {} }])),
  });

  it("returns the canonical path first, even when root carries nothing", () => {
    // The canonical path is where WRITES go whether or not anything is there,
    // so [0] is always safe to take.
    expect(claudeCodeContainerPaths({}, local("C:/repo"))).toEqual([local("C:/repo")]);
    expect(claudeCodeContainerPaths(null, local("C:/repo"))).toEqual([local("C:/repo")]);
    expect(claudeCodeContainerPaths([1, 2], local("C:/repo"))).toEqual([local("C:/repo")]);
    expect(claudeCodeContainerPaths({ projects: 5 }, local("C:/repo"))).toEqual([local("C:/repo")]);
  });

  it("adds the drive-letter-case sibling that root actually carries", () => {
    expect(claudeCodeContainerPaths(withProjects("c:/repo"), local("C:/repo"))).toEqual([
      local("C:/repo"),
      local("c:/repo"),
    ]);
    // ...and the other way round, for a caller whose canonical key is already
    // the lower-case one (nothing writes that now, but the fold is symmetric).
    expect(claudeCodeContainerPaths(withProjects("C:/repo"), local("c:/repo"))).toEqual([
      local("c:/repo"),
      local("C:/repo"),
    ]);
  });

  it("never returns the canonical key twice", () => {
    expect(claudeCodeContainerPaths(withProjects("C:/repo", "c:/repo"), local("C:/repo"))).toEqual([
      local("C:/repo"),
      local("c:/repo"),
    ]);
  });

  it("keeps the deeper segments of the container path on every variant", () => {
    expect(claudeCodeContainerPaths(withProjects("c:/repo"), ["projects", "C:/repo", "a", "b"])).toEqual([
      ["projects", "C:/repo", "a", "b"],
      ["projects", "c:/repo", "a", "b"],
    ]);
  });

  it("ignores keys that differ anywhere but the drive letter", () => {
    const root = withProjects("C:/other", "C:/Repo", "c:/repo/sub", "d:/repo");
    expect(claudeCodeContainerPaths(root, local("C:/repo"))).toEqual([local("C:/repo")]);
  });

  it("leaves POSIX and UNC project keys with exactly one path", () => {
    const posix = { projects: { "/home/alice/repo": {}, "/home/Alice/repo": {} } };
    expect(claudeCodeContainerPaths(posix, local("/home/alice/repo"))).toEqual([local("/home/alice/repo")]);
    const unc = { projects: { "//server/share/repo": {}, "//Server/share/repo": {} } };
    expect(claudeCodeContainerPaths(unc, local("//server/share/repo"))).toEqual([local("//server/share/repo")]);
  });

  it("leaves every non-projects container path alone", () => {
    // User scope, and every other client. There is no key to fold, and a fold
    // here would be a cross-client behaviour change.
    const root = { mcpServers: {}, servers: {}, projects: { "c:/repo": {} } };
    expect(claudeCodeContainerPaths(root, ["mcpServers"])).toEqual([["mcpServers"]]);
    expect(claudeCodeContainerPaths(root, ["servers"])).toEqual([["servers"]]);
    expect(claudeCodeContainerPaths(root, ["projects"])).toEqual([["projects"]]);
  });

  it("reads own keys only, so an inherited member cannot conjure a path", () => {
    const proto = { "c:/repo": { mcpServers: {} } };
    const root = { projects: Object.create(proto) as Record<string, unknown> };
    expect(claudeCodeContainerPaths(root, local("C:/repo"))).toEqual([local("C:/repo")]);
  });

  it("returns a copy, so a caller cannot mutate the resolved target's path", () => {
    const containerPath = local("C:/repo");
    const out = claudeCodeContainerPaths({}, containerPath);
    expect(out[0]).not.toBe(containerPath);
    out[0][1] = "mutated";
    expect(containerPath[1]).toBe("C:/repo");
  });

  it("answers the same over a KEY LISTER as over a parsed root", () => {
    // The two spellings exist because a consumer holding BYTES must not parse
    // a client config itself. They have to agree, or the drive-case fold would
    // depend on which one a consumer happened to reach for.
    const root = { projects: { "c:/repo": { mcpServers: {} }, "D:/other": {} } };
    const keysAt = (prefix: readonly string[]): readonly string[] =>
      prefix.length === 1 && prefix[0] === "projects" ? Object.keys(root.projects) : [];
    for (const path of [local("C:/repo"), local("c:/repo"), local("/posix/repo"), ["mcpServers"]]) {
      expect(claudeCodeContainerPathVariants(path, keysAt)).toEqual(claudeCodeContainerPaths(root, path));
    }
  });
});

describe("resolveInstallSites", () => {
  const base = { os: "linux" as InstallOS, home: "/home/u" };

  it("gives a single-site row one site at its resolved path, with the scope's effective format", () => {
    const sites = resolveInstallSites({ ...base, clientId: "cursor", scope: "user" });
    expect(sites).toHaveLength(1);
    expect(sites[0].id).toBe("default");
    expect(sites[0].detectDir).toBeNull();
    expect(sites[0].resolved).toEqual(resolveInstallPath({ ...base, clientId: "cursor", scope: "user" }));
    expect(sites[0].format).toBe("jsonc");
  });

  it("applies the SCOPE's strictJson, so one site is read and written at one strictness", () => {
    // Every (client, scope) pair, against the format the row plus the scope
    // declare. Derived rather than spelled out: a row that lands with a strict
    // scope is covered the day it lands.
    for (const target of INSTALL_TARGETS) {
      if (!target.availableOn.includes("linux")) continue;
      for (const scope of target.scopes) {
        const sites = resolveInstallSites({
          ...base,
          clientId: target.clientId,
          scope: scope.scope,
          projectDir: scope.requiresProjectDir ? "/home/u/proj" : undefined,
        });
        const expected = scope.strictJson === true && target.config.format === "jsonc" ? "json" : target.config.format;
        for (const site of sites) {
          expect(site.format, `${target.clientId} ${scope.scope}`).toBe(expected);
        }
      }
    }
  });

  it("fans a row with a sites hook out to every declared copy, all at one format", () => {
    const sites = resolveInstallSites({ ...base, clientId: "cline", scope: "user" });
    expect(sites.length).toBeGreaterThan(1);
    expect(sites[0].id).toBe("shared");
    expect(sites[0].detectDir).toBeNull();
    // Every editor copy is CONDITIONAL: it is written only where that editor's
    // Cline storage dir exists.
    for (const site of sites.slice(1)) expect(site.detectDir, site.id).not.toBeNull();
    expect(new Set(sites.map((s) => s.format))).toEqual(new Set(["json"]));
    expect(new Set(sites.map((s) => s.id)).size).toBe(sites.length);
    // The first site is the one `resolvePath` answers with, so a caller that
    // only wants "the" file agrees with the fan-out's head.
    expect(sites[0].resolved).toEqual(resolveInstallPath({ ...base, clientId: "cline", scope: "user" }));
  });

  it("refuses exactly what resolveInstallPath refuses, with the same message", () => {
    const cases = [
      { clientId: "claude-desktop" as const, scope: "user" as const, os: "linux" as InstallOS },
      { clientId: "claude-code" as const, scope: "local" as const, os: "linux" as InstallOS },
    ];
    for (const c of cases) {
      let fromPath = "";
      let fromSites = "";
      try {
        resolveInstallPath({ ...base, ...c });
      } catch (e) {
        fromPath = (e as Error).message;
      }
      try {
        resolveInstallSites({ ...base, ...c });
      } catch (e) {
        fromSites = (e as Error).message;
      }
      expect(fromPath, `${c.clientId} ${c.scope} should throw`).not.toBe("");
      expect(fromSites).toBe(fromPath);
    }
  });
});

describe("isProjectLocalEntry -- case is folded only where the filesystem folds it", () => {
  // The same policy as heal's `norm` and uninstall's `samePathKey`. Folding
  // unconditionally called `/opt/Yaw` and `/opt/yaw` one tree on Linux, where
  // they are two, so a checkout under one earned the other's note.
  const entry = "/home/j/Repo/node_modules/@yawlabs/mcp/dist/index.js";
  it("win32 folds: a drive-letter or directory case difference is the same tree", () => {
    expect(
      isProjectLocalEntry(
        "C:\\Users\\J\\Repo\\node_modules\\@yawlabs\\mcp\\dist\\index.js",
        "c:/users/j/repo",
        "win32",
      ),
    ).toBe(true);
    expect(isProjectLocalEntry(entry, "/home/j/repo", "win32")).toBe(true);
  });
  it("POSIX does not: a case-variant directory is another tree", () => {
    expect(isProjectLocalEntry(entry, "/home/j/repo", "linux")).toBe(false);
    expect(isProjectLocalEntry(entry, "/home/j/Repo", "linux")).toBe(true);
    expect(isProjectLocalEntry(entry, "/home/j/repo", "darwin")).toBe(false);
  });
});

describe("claudeCodeProjectSites", () => {
  const base = { os: "linux" as InstallOS, home: "/home/u" };
  const local = () =>
    resolveInstallSites({ ...base, clientId: "claude-code", scope: "local", projectDir: "/work/a" })[0];

  it("fans a local-scope site out to one site per OTHER project key, its own first", () => {
    const site = local();
    const out = claudeCodeProjectSites(site, (prefix) =>
      prefix.join("/") === "projects" ? ["/work/b", "/work/a", "/work/c"] : [],
    );
    expect(out.map((s) => s.resolved.containerPath)).toEqual([
      ["projects", "/work/a", "mcpServers"],
      ["projects", "/work/b", "mcpServers"],
      ["projects", "/work/c", "mcpServers"],
    ]);
    // Same file, same format: only the container differs.
    for (const s of out) {
      expect(s.resolved.absolute).toBe(site.resolved.absolute);
      expect(s.format).toBe(site.format);
    }
    // The lister is asked for the projects prefix and nothing else.
    const asked: string[] = [];
    claudeCodeProjectSites(site, (prefix) => {
      asked.push(prefix.join("/"));
      return [];
    });
    expect(asked).toEqual(["projects"]);
  });

  it("answers the site alone for a file with no projects, a lister that fails, and any other container", () => {
    const site = local();
    expect(claudeCodeProjectSites(site, () => [])).toEqual([site]);
    const user = resolveInstallSites({ ...base, clientId: "claude-code", scope: "user" })[0];
    const asked: string[] = [];
    expect(
      claudeCodeProjectSites(user, (prefix) => {
        asked.push(prefix.join("/"));
        return ["/work/b"];
      }),
    ).toEqual([user]);
    expect(asked).toEqual([]);
    const codex = resolveInstallSites({ ...base, clientId: "codex-cli", scope: "user" })[0];
    expect(claudeCodeProjectSites(codex, () => ["/work/b"])).toEqual([codex]);
  });
});
