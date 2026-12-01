import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// How the fake stream treats the abort signal. "honour" is a hung READ: node's
// own fs stream destroys itself on abort once it is open. "ignore" is a hung
// OPEN: node defers destroying a ReadStream until its open() has returned, so
// on a stuck mount the abort reaches a stream that cannot act on it yet and
// the for-await over it sees nothing.
const mode = vi.hoisted(() => ({ abort: "honour" as "honour" | "ignore" }));

// Replace ONLY createReadStream. The stream it hands back never emits a byte
// and never ends -- a hung NFS mount, from readGuide's point of view. In
// "honour" mode it reacts to the abort signal exactly the way node's own fs
// stream does (addAbortSignal -> destroy(AbortError)), so the code under test
// sees the same ABORT_ERR it would see on the real thing. Everything else in
// node:fs stays real; guide.ts imports nothing else from it.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const { PassThrough, addAbortSignal } = await import("node:stream");
  return {
    ...actual,
    createReadStream: (_path: unknown, opts?: { signal?: AbortSignal }) => {
      const s = new PassThrough();
      if (opts?.signal && mode.abort === "honour") addAbortSignal(opts.signal, s);
      return s;
    },
  };
});

import { loadUserGuide } from "../guide.js";

describe("readGuide -- the read timeout", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-guide-timeout-"));
    // The assertions below read a warn line off stderr; logger.ts resolves
    // the level per call (YAW_MCP_LOG_LEVEL, else LOG_LEVEL), so an operator
    // shell that exports either as `error` would silence the line and fail the
    // test for a reason unrelated to the code under test (paths.test.ts pins
    // it the same way).
    vi.stubEnv("LOG_LEVEL", "warn");
    vi.stubEnv("YAW_MCP_LOG_LEVEL", undefined);
    vi.useFakeTimers();
  });

  afterEach(() => {
    mode.abort = "honour";
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  async function loadPastTheTimeout(): Promise<{ result: unknown; warned: string }> {
    const warned: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown): boolean => {
      warned.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      const pending = loadUserGuide(home);
      // GUIDE_READ_TIMEOUT_MS is 1000; the fake clock is the only thing that
      // can end this read, which is what makes the test deterministic.
      await vi.advanceTimersByTimeAsync(1000);
      return { result: await pending, warned: warned.join("") };
    } finally {
      process.stderr.write = orig;
    }
  }

  it("returns null and logs the TIMEOUT warning, not the generic unreadable one, when the read hangs", async () => {
    // The branch relies on the rejection carrying code ABORT_ERR. Nothing
    // pinned that: a refactor that rejected with the abort reason directly
    // would have routed a hung disk into "Guide exists but could not be read"
    // and lost the one word that tells the user what to look at.
    const { result, warned } = await loadPastTheTimeout();
    expect(result).toBeNull();
    expect(warned).toContain("Guide read timed out");
    expect(warned).not.toContain("could not be read");
  });

  it("also bounds a hung open(): the stream never acts on the abort, the timeout still ends the wait", async () => {
    // Aborting the stream used to be the only thing that ended the wait,
    // which covers a slow read but not the stuck-mount open() the timeout is
    // documented for. Without readCapped racing the signal itself, `pending`
    // never settles here and this test times out.
    mode.abort = "ignore";
    const { result, warned } = await loadPastTheTimeout();
    expect(result).toBeNull();
    expect(warned).toContain("Guide read timed out");
    expect(warned).not.toContain("could not be read");
  });
});
