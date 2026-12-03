// isInteractivePrompt -- THE TTY verdict for every confirmation the commands
// ask. Nine command files used to carry a private copy; the copies agreed on
// the two test hooks and had drifted on which streams they judged.

import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { isInteractivePrompt } from "../readline-question.js";
import { sourceFiles } from "./source-files.js";

const tty = (isTTY: boolean): PassThrough => Object.assign(new PassThrough(), { isTTY });

/** One end of a hand-rolled verdict: `process.stdin.isTTY`, optionally inside
 *  `Boolean(...)`, optionally compared `=== true` or `!== true`. The negated
 *  form is not hypothetical -- git-source.ts shipped
 *  `process.stdin.isTTY !== true || process.stderr.isTTY !== true`. */
const end = (stream: string): string =>
  `(?:Boolean\\()?process\\.${stream}\\.isTTY\\)?(?:\\s*!==\\s*true|\\s*===\\s*true)?`;

/** Two ends joined by `&&`, in either order -- the shape every private copy had. */
const anded = (a: string, b: string): string => `${end(a)}\\s*&&\\s*${end(b)}`;

/** The same two ends spelled the other way: `x !== true || y !== true`, a
 *  predicate that bails out on the first non-TTY. Matched too, because a rule
 *  that only knew `&&` would pass a re-introduced copy written this way. */
const oredNegated = (a: string, b: string): string => `${end(a)}\\s*!==\\s*true\\s*\\|\\|\\s*${end(b)}\\s*!==\\s*true`;

const PRIVATE_VERDICT = new RegExp(
  [
    anded("stdin", "stdout"),
    anded("stdout", "stdin"),
    oredNegated("stdin", "stdout"),
    oredNegated("stdin", "stderr"),
    oredNegated("stdout", "stdin"),
  ].join("|"),
);

describe("isInteractivePrompt", () => {
  it("isTTY forces the verdict, over a canned answer and over the streams", () => {
    const io = { stdin: tty(true), stdout: tty(true) };
    expect(isInteractivePrompt({ isTTY: false, promptAnswer: "y", io })).toBe(false);
    expect(isInteractivePrompt({ isTTY: true, io: { stdin: tty(false), stdout: tty(false) } })).toBe(true);
  });

  it("a canned promptAnswer is interactive: nothing is read, so nothing need be a TTY", () => {
    expect(isInteractivePrompt({ promptAnswer: "n", io: { stdin: tty(false), stdout: tty(false) } })).toBe(true);
    // An EMPTY canned answer is still a canned answer.
    expect(isInteractivePrompt({ promptAnswer: "", io: { stdin: tty(false), stdout: tty(false) } })).toBe(true);
  });

  it("otherwise BOTH injected ends must be a TTY -- the streams the prompt would use", () => {
    expect(isInteractivePrompt({ io: { stdin: tty(true), stdout: tty(true) } })).toBe(true);
    expect(isInteractivePrompt({ io: { stdin: tty(true), stdout: tty(false) } })).toBe(false);
    expect(isInteractivePrompt({ io: { stdin: tty(false), stdout: tty(true) } })).toBe(false);
    // A plain stream has no isTTY at all.
    expect(isInteractivePrompt({ io: { stdin: new PassThrough(), stdout: new PassThrough() } })).toBe(false);
  });

  it("falls back to process.std* for an end that was not injected", () => {
    const real = Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);
    expect(isInteractivePrompt({})).toBe(real);
    expect(isInteractivePrompt({ io: { stdin: tty(true) } })).toBe(Boolean(process.stdout.isTTY));
  });

  it("is the only TTY verdict in src/: no command re-derives it from process.std*", () => {
    // The shape every private copy had. secrets-cmd.ts's ttyEnds is not one:
    // it reports each end separately, for the refusal that names which failed.
    // install-cmd.ts is left out by name: its prompt options are a different
    // shape (`io.isTTY`, one flag for the injected streams, and a
    // three-valued promptAnswer), which this helper does not model.
    // sourceFiles() walks src/ recursively, so a copy in a subdirectory counts.
    const offenders = sourceFiles()
      .filter((f) => f.path !== "src/readline-question.ts" && f.path !== "src/install-cmd.ts")
      .filter((f) => PRIVATE_VERDICT.test(f.text))
      .map((f) => f.path);
    expect(offenders).toEqual([]);
  });

  it("the scan's pattern matches the shape it hunts, in every spelling", () => {
    // Positive control: install-cmd.ts, left out above, is the one file known
    // to carry the shape, so a pattern that matched nothing fails here rather
    // than passing the scan on an empty list.
    const install = sourceFiles().find((f) => f.path === "src/install-cmd.ts");
    expect(install, "src/install-cmd.ts").toBeDefined();
    expect(PRIVATE_VERDICT.test(install?.text ?? "")).toBe(true);
    for (const spelling of [
      "process.stdin.isTTY && process.stdout.isTTY",
      "process.stdout.isTTY && process.stdin.isTTY",
      "Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY)",
      "process.stdin.isTTY === true && process.stdout.isTTY === true",
      "process.stdout.isTTY===true&&process.stdin.isTTY",
      // The form git-source.ts shipped, verbatim.
      "if (process.stdin.isTTY !== true || process.stderr.isTTY !== true) return null;",
      "process.stdout.isTTY !== true || process.stdin.isTTY !== true",
    ]) {
      expect(PRIVATE_VERDICT.test(spelling), spelling).toBe(true);
    }
    // One end alone is not a verdict.
    expect(PRIVATE_VERDICT.test("if (!process.stdin.isTTY) return;")).toBe(false);
  });
});
