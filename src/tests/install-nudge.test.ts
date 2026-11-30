import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  INSTALL_NUDGE_COOLDOWN_MS,
  INSTALL_NUDGE_MIN_COUNT,
  INSTALL_NUDGE_STATE_FILENAME,
  installNudgeEnabled,
  installNudgeStatePath,
  recordNudge,
  recordNudges,
  shouldNudge,
} from "../install-nudge.js";
import { CONFIG_DIRNAME } from "../paths.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-mcp-nudge-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("installNudgeEnabled (the gate)", () => {
  it("is OFF by default (env unset, config null/empty)", () => {
    expect(installNudgeEnabled({}, null)).toBe(false);
    expect(installNudgeEnabled({}, {})).toBe(false);
    expect(installNudgeEnabled({}, { installNudge: false })).toBe(false);
  });

  it("env YAW_MCP_INSTALL_NUDGE=1 enables it", () => {
    expect(installNudgeEnabled({ YAW_MCP_INSTALL_NUDGE: "1" }, null)).toBe(true);
  });

  it("config installNudge:true enables it", () => {
    expect(installNudgeEnabled({}, { installNudge: true })).toBe(true);
  });

  it("env takes the product's opt-in spellings: 1 or true, any case, trimmed", () => {
    // The mirror of isFeatureDisabled's `0` / `false` rule in opt-out-env.ts.
    // The trimmed case is the one cmd.exe produces: `set VAR=1 && ...` keeps
    // the space before `&&`, so the value arrives as "1 ".
    for (const on of ["true", "TRUE", "True", " 1 ", "1\t", " true "]) {
      expect(installNudgeEnabled({ YAW_MCP_INSTALL_NUDGE: on }, null), JSON.stringify(on)).toBe(true);
    }
  });

  it("anything else leaves it off (no truthy coercion, near-misses fail closed)", () => {
    for (const off of ["yes", "on", "0", "", "   ", "11", "1abc", "false", "truee"]) {
      expect(installNudgeEnabled({ YAW_MCP_INSTALL_NUDGE: off }, null), JSON.stringify(off)).toBe(false);
    }
  });

  it("env OR config — either independently flips it on", () => {
    expect(installNudgeEnabled({ YAW_MCP_INSTALL_NUDGE: "1" }, { installNudge: false })).toBe(true);
    expect(installNudgeEnabled({ YAW_MCP_INSTALL_NUDGE: "0" }, { installNudge: true })).toBe(true);
  });
});

describe("install-nudge constants", () => {
  it("threshold is 5", () => {
    expect(INSTALL_NUDGE_MIN_COUNT).toBe(5);
  });

  it("state path lives under ~/.yaw-mcp/", () => {
    expect(installNudgeStatePath(home)).toBe(join(home, CONFIG_DIRNAME, INSTALL_NUDGE_STATE_FILENAME));
  });
});

describe("shouldNudge / recordNudge cadence", () => {
  it("a CLI never nudged should be nudged", () => {
    expect(shouldNudge("tailscale", home)).toBe(true);
  });

  it("after recordNudge, the same CLI is suppressed within the cooldown", () => {
    const t0 = 1_000_000_000;
    recordNudge("tailscale", home, () => t0);
    // 1 day later — still inside the 7-day cooldown.
    expect(shouldNudge("tailscale", home, () => t0 + 24 * 60 * 60 * 1000)).toBe(false);
  });

  it("re-nudges once the cooldown has fully elapsed", () => {
    const t0 = 1_000_000_000;
    recordNudge("tailscale", home, () => t0);
    expect(shouldNudge("tailscale", home, () => t0 + INSTALL_NUDGE_COOLDOWN_MS)).toBe(true);
    expect(shouldNudge("tailscale", home, () => t0 + INSTALL_NUDGE_COOLDOWN_MS + 1)).toBe(true);
  });

  it("suppression is per-CLI — recording one does not suppress another", () => {
    const t0 = 1_000_000_000;
    recordNudge("tailscale", home, () => t0);
    expect(shouldNudge("tailscale", home, () => t0)).toBe(false);
    expect(shouldNudge("psql", home, () => t0)).toBe(true);
  });

  it("persists multiple CLIs in one state file (read-modify-write)", () => {
    const t0 = 1_000_000_000;
    recordNudge("tailscale", home, () => t0);
    recordNudge("psql", home, () => t0 + 10);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    const clis = state.nudges.map((n: { cli: string }) => n.cli).sort();
    expect(clis).toEqual(["psql", "tailscale"]);
  });

  it("re-recording the same CLI replaces (not duplicates) its entry, refreshing the timestamp", () => {
    const t0 = 1_000_000_000;
    recordNudge("tailscale", home, () => t0);
    recordNudge("tailscale", home, () => t0 + 60_000);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    expect(state.nudges).toHaveLength(1);
    expect(state.nudges[0].nudgedAt).toBe(t0 + 60_000);
  });

  it("prunes entries whose cooldown has fully lapsed on the next write", () => {
    const t0 = 1_000_000_000;
    recordNudge("psql", home, () => t0);
    // Record a different CLI well past psql's cooldown — psql should be pruned.
    recordNudge("tailscale", home, () => t0 + INSTALL_NUDGE_COOLDOWN_MS + 1);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    const clis = state.nudges.map((n: { cli: string }) => n.cli);
    expect(clis).toEqual(["tailscale"]);
  });
});

describe("recordNudges -- one write for a whole discover", () => {
  it("records every CLI in the batch", () => {
    const t0 = 1_000_000_000;
    recordNudges(["tailscale", "psql", "gh"], home, () => t0);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    const clis = state.nudges.map((n: { cli: string }) => n.cli).sort();
    expect(clis).toEqual(["gh", "psql", "tailscale"]);
    expect(shouldNudge("psql", home, () => t0)).toBe(false);
    expect(shouldNudge("gh", home, () => t0)).toBe(false);
  });

  it("stamps the whole batch with ONE timestamp (a single read-modify-write)", () => {
    // The per-candidate loop this replaces re-read and rewrote the file once
    // per CLI, and each record landed at its own Date.now() -- so the set of
    // timestamps is the observable difference between N writes and one.
    // The clock TICKS on every read: a constant one would hand a per-CLI loop
    // the same stamp three times and hide exactly that difference.
    const t0 = 1_000_000_000;
    let reads = 0;
    recordNudges(["tailscale", "psql", "gh"], home, () => t0 + reads++);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    expect(state.nudges).toHaveLength(3);
    const stamps = new Set(state.nudges.map((n: { nudgedAt: number }) => n.nudgedAt));
    expect([...stamps]).toEqual([t0]);
    expect(reads).toBe(1);
  });

  it("collapses a repeated CLI in the batch into one record", () => {
    const t0 = 1_000_000_000;
    recordNudges(["psql", "psql"], home, () => t0);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    expect(state.nudges).toHaveLength(1);
    expect(state.nudges[0].cli).toBe("psql");
  });

  it("replaces existing records and prunes lapsed ones, like the single-CLI path", () => {
    const t0 = 1_000_000_000;
    recordNudge("psql", home, () => t0);
    recordNudge("tailscale", home, () => t0);
    // Well past both cooldowns: tailscale is re-recorded by the batch, psql is
    // pruned because it is neither named nor still inside its cooldown.
    const later = t0 + INSTALL_NUDGE_COOLDOWN_MS + 1;
    recordNudges(["tailscale", "gh"], home, () => later);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    const clis = state.nudges.map((n: { cli: string }) => n.cli).sort();
    expect(clis).toEqual(["gh", "tailscale"]);
    expect(state.nudges.every((n: { nudgedAt: number }) => n.nudgedAt === later)).toBe(true);
  });

  it("writes nothing for an empty batch", () => {
    // No candidates is the common discover outcome; it must not create (or
    // rewrite) the state file just to prune it.
    recordNudges([], home, () => 1);
    expect(existsSync(installNudgeStatePath(home))).toBe(false);
  });

  it("refreshes the read memo, so a later shouldNudge sees the batch", () => {
    const t0 = 1_000_000_000;
    // Seed the memo with a parse that predates the batch.
    expect(shouldNudge("psql", home, () => t0)).toBe(true);
    recordNudges(["psql"], home, () => t0);
    expect(shouldNudge("psql", home, () => t0)).toBe(false);
  });
});

describe("fail-open behavior", () => {
  it("shouldNudge returns true when the state file is corrupt JSON", () => {
    const dir = join(home, CONFIG_DIRNAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(installNudgeStatePath(home), "{not json", "utf8");
    expect(shouldNudge("tailscale", home)).toBe(true);
  });

  it("shouldNudge returns true when the state file has a wrong shape", () => {
    const dir = join(home, CONFIG_DIRNAME);
    mkdirSync(dir, { recursive: true });
    // nudges is not an array — treat as empty.
    writeFileSync(installNudgeStatePath(home), JSON.stringify({ nudges: "nope" }), "utf8");
    expect(shouldNudge("tailscale", home)).toBe(true);
  });

  it("ignores malformed individual records but honors well-formed ones", () => {
    const t0 = 1_000_000_000;
    const dir = join(home, CONFIG_DIRNAME);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      installNudgeStatePath(home),
      JSON.stringify({
        nudges: [
          { cli: 123, nudgedAt: t0 }, // bad cli type — dropped
          { cli: "tailscale" }, // missing nudgedAt — dropped
          { cli: "psql", nudgedAt: t0 }, // good
        ],
      }),
      "utf8",
    );
    expect(shouldNudge("psql", home, () => t0 + 1000)).toBe(false); // honored
    expect(shouldNudge("tailscale", home, () => t0 + 1000)).toBe(true); // dropped -> never nudged
  });

  it("recordNudge does not throw and creates the ~/.yaw-mcp dir if missing", () => {
    expect(existsSync(join(home, CONFIG_DIRNAME))).toBe(false);
    expect(() => recordNudge("tailscale", home, () => 1)).not.toThrow();
    expect(existsSync(installNudgeStatePath(home))).toBe(true);
  });
});

describe("clock skew -- a nudgedAt in the future", () => {
  const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

  function seedState(cli: string, nudgedAt: number): void {
    mkdirSync(join(home, CONFIG_DIRNAME), { recursive: true });
    writeFileSync(installNudgeStatePath(home), JSON.stringify({ nudges: [{ cli, nudgedAt }] }), "utf8");
  }

  it("normalises a future timestamp on the next write instead of keeping it forever", () => {
    // A laptop that syncs its clock BACKWARDS (or a state file copied from a
    // machine that was ahead) leaves a future nudgedAt behind. The prune
    // filter kept it -- `at - nudgedAt` is negative, so it never cleared the
    // cooldown and never aged out of the file either.
    const t0 = 1_000_000_000;
    seedState("psql", t0 + YEAR_MS);
    recordNudge("tailscale", home, () => t0);
    const state = JSON.parse(readFileSync(installNudgeStatePath(home), "utf8"));
    const psql = state.nudges.find((n: { cli: string }) => n.cli === "psql");
    expect(psql?.nudgedAt).toBe(t0);
  });

  it("lets a clock-skewed entry age out normally once it has been clamped", () => {
    const t0 = 1_000_000_000;
    seedState("psql", t0 + YEAR_MS);
    recordNudge("tailscale", home, () => t0);
    // Unclamped, psql stayed suppressed until wall-clock time caught up with
    // a timestamp a YEAR ahead. Clamped, it expires one cooldown from now.
    expect(shouldNudge("psql", home, () => t0 + INSTALL_NUDGE_COOLDOWN_MS)).toBe(true);
  });

  it("reads a future timestamp as 'just nudged', not as 'never nudged'", () => {
    const t0 = 1_000_000_000;
    seedState("psql", t0 + YEAR_MS);
    expect(shouldNudge("psql", home, () => t0)).toBe(false);
  });
});

describe("state-file read memoization", () => {
  it("re-reads whenever the file actually changes", () => {
    // The memo is keyed on the file's identity, not a TTL, so an edit from
    // any process is picked up on the very next call.
    const t0 = 1_000_000_000;
    recordNudge("psql", home, () => t0);
    expect(shouldNudge("psql", home, () => t0)).toBe(false);
    writeFileSync(installNudgeStatePath(home), JSON.stringify({ nudges: [] }), "utf8");
    expect(shouldNudge("psql", home, () => t0)).toBe(true);
  });

  it("reuses the parse when a rewrite leaves mtime AND size identical", () => {
    // One discover asks shouldNudge once per candidate and then recordNudge
    // once per candidate, so this tiny file used to be read 2N times per
    // discover. Memoizing the parse on (path, mtime, size) collapses the read
    // side to one. The documented tradeoff is exactly what this pins: a
    // rewrite that changes neither mtime nor byte length is indistinguishable
    // from the memoized file, and this module is fail-open by design -- the
    // worst case is one extra nudge, the same as a lost write.
    const t0 = 1_000_000_000;
    const FIXED_MTIME_S = 1_600_000_000;
    recordNudge("psql", home, () => t0);
    const path = installNudgeStatePath(home);
    const raw = readFileSync(path, "utf8");
    // Both utimesSync calls pass the SAME value, so the two mtimes are byte
    // identical whatever the filesystem's timestamp resolution rounds to.
    utimesSync(path, FIXED_MTIME_S, FIXED_MTIME_S);
    expect(shouldNudge("psql", home, () => t0)).toBe(false);
    const rewritten = raw.replace(String(t0), String(1_111_111_111));
    expect(rewritten.length).toBe(raw.length);
    expect(rewritten).not.toBe(raw);
    writeFileSync(path, rewritten, "utf8");
    utimesSync(path, FIXED_MTIME_S, FIXED_MTIME_S);
    // Memoized parse (nudgedAt = t0) is reused, so the cooldown is measured
    // from t0; a fresh read would measure it from the rewritten timestamp and
    // report the CLI as still suppressed.
    expect(shouldNudge("psql", home, () => t0 + INSTALL_NUDGE_COOLDOWN_MS)).toBe(true);
  });

  it("a recordNudge write refreshes the memo rather than leaving a stale parse", () => {
    const t0 = 1_000_000_000;
    recordNudge("psql", home, () => t0);
    expect(shouldNudge("psql", home, () => t0)).toBe(false);
    recordNudge("tailscale", home, () => t0 + 1);
    expect(shouldNudge("tailscale", home, () => t0 + 2)).toBe(false);
    expect(shouldNudge("psql", home, () => t0 + 2)).toBe(false);
  });
});
