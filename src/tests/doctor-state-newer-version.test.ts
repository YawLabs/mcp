// doctor's STATE section, for a state.json this build cannot read.
//
// A version ABOVE this build's was written by a newer yaw-mcp that is still
// using it (persistence.ts flags it so no save can overwrite it). The fix line
// used to advise `yaw-mcp reset-learning` for every unreadable version, which
// for that one deletes the newer broker's live learning.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../doctor-cmd.js";
import { STATE_FILENAME, STATE_SCHEMA_VERSION } from "../persistence.js";

/** probeOam's answer when oam is not installed: keeps the real probe (a spawn
 *  of `oam --version`) out of the suite. */
const oamNotInstalled = () => ({
  bin: null,
  binPath: null,
  version: null,
  belowMin: false,
  failure: null,
  failureDetail: null,
});

let home: string;
let cwd: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "yaw-state-newer-"));
  cwd = mkdtempSync(join(home, "cwd-"));
  mkdirSync(join(home, ".yaw-mcp"), { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

async function stateSection(version: unknown): Promise<string> {
  writeFileSync(
    join(home, ".yaw-mcp", STATE_FILENAME),
    JSON.stringify({ version, savedAt: Date.now(), learning: {}, packHistory: [] }),
  );
  const lines: string[] = [];
  await runDoctor({
    cwd,
    home,
    env: {},
    os: "linux",
    out: (s: string) => lines.push(s),
    err: () => {},
    oamProbe: oamNotInstalled,
    skipRegistryCheck: true,
  });
  const text = lines.join("");
  const start = text.indexOf("STATE\n");
  expect(start).toBeGreaterThan(-1);
  return text.slice(start, text.indexOf("\n\n", start));
}

describe("doctor STATE -- a state file this build cannot read", () => {
  it("a NEWER file is not something to reset: upgrade this install", async () => {
    const section = await stateSection(STATE_SCHEMA_VERSION + 1);
    expect(section).toContain(
      `schema mismatch (file is v${STATE_SCHEMA_VERSION + 1}, this yaw-mcp reads v${STATE_SCHEMA_VERSION})`,
    );
    expect(section).toContain(
      "fix:    written by a newer yaw-mcp -- upgrade this install; this process will not save over it",
    );
    expect(section).not.toContain("reset-learning");
  });

  it("an OLDER or version-less file keeps the reset-learning advice", async () => {
    // The string is this build's OWN number, so "right number, wrong type" is
    // what it tests whatever STATE_SCHEMA_VERSION becomes.
    for (const version of [0, undefined, String(STATE_SCHEMA_VERSION)]) {
      const section = await stateSection(version);
      expect(section, String(version)).toContain(
        "fix:    `yaw-mcp reset-learning` to drop the old file -- learning will rebuild on use",
      );
      expect(section, String(version)).not.toContain("newer yaw-mcp");
    }
  });

  it("names a non-number version with its type, so the mismatch line never names two equal versions", async () => {
    // Printed raw, the string "2" against a v2 build read "file is v2, this
    // yaw-mcp reads v2".
    const section = await stateSection(String(STATE_SCHEMA_VERSION));
    expect(section).toContain(
      `status: schema mismatch (file is v"${STATE_SCHEMA_VERSION}" (a string), this yaw-mcp reads v${STATE_SCHEMA_VERSION})`,
    );
    expect(await stateSection(undefined)).toContain(
      `status: schema mismatch (file is v?, this yaw-mcp reads v${STATE_SCHEMA_VERSION})`,
    );
  });

  it("--json state.detail carries the same wording as the status line", async () => {
    writeFileSync(
      join(home, ".yaw-mcp", STATE_FILENAME),
      JSON.stringify({ version: String(STATE_SCHEMA_VERSION), savedAt: Date.now(), learning: {}, packHistory: [] }),
    );
    const r = await runDoctor({
      cwd,
      home,
      env: {},
      os: "linux",
      json: true,
      out: () => {},
      err: () => {},
      oamProbe: oamNotInstalled,
      skipRegistryCheck: true,
    });
    const parsed = JSON.parse(r.lines[0]);
    expect(parsed.state.status).toBe("stale-version");
    expect(parsed.state.detail).toBe(
      `file is v"${STATE_SCHEMA_VERSION}" (a string), this yaw-mcp reads v${STATE_SCHEMA_VERSION}`,
    );
  });
});
