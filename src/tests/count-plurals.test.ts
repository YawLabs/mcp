import { describe, expect, it } from "vitest";
import { sourceFiles } from "./source-files.js";

// `Loaded "gh_actions" — 1 tools: gh_actions_run`.
//
// Eight messages interpolated a count straight in front of a hardcoded plural
// noun, so every one of them read wrong whenever the count was 1. It is only
// grammar, but these are the strings an LLM reads back mid-conversation and the
// ones a user sees in `list` and `discover`, and "1 tools" is the kind of thing
// that makes a tool look unfinished.
//
// What makes it worth a guard rather than just a fix is that the codebase
// already KNEW the idiom -- cost-estimate.ts, doctor-cmd.ts, config-loader.ts,
// import-cmd.ts and search-cmd.ts all spell the inline
// `n === 1 ? "thing" : "things"` ternary correctly, and search-cmd.ts had a
// correct one on the line directly below an incorrect one. So the failure mode
// is not ignorance of the rule, it is a new message being written without it,
// which is exactly what a scan catches and a pinned assertion does not.
//
// The predicate is `${...length}` or `${...size}` -- a count that can be 1 --
// immediately followed by a bare plural word. A count held in a plain variable
// (`${n} tools`) is out of its reach: nothing in the name says it is a count.
// Two kinds of line are skipped, because both demonstrably handle the 1 case
// on the line itself:
//
//   - it carries an inline `=== 1 ?` ternary, the house idiom; or
//   - its ternary selects a hardcoded singular, `? "1 tool" : ...`. That form
//     earns its place where one boolean drives several swaps at once --
//     shadowedToolNote computes `one` once and uses it for the subject, for
//     "That name routes" vs "Those names route", and for "the name" vs "the
//     names". Rewriting those as four inline comparisons would be worse code,
//     so the scan accommodates the shape rather than the code contorting to
//     satisfy the scan.

/** A `${...length}` or `${...size}` interpolation followed by a hardcoded
 *  lowercase plural. */
const COUNT_THEN_PLURAL = /\$\{[^}]*\.(?:length|size)\}[ ]+[a-z]+s\b/;

/** A line that settles the singular case itself: an inline `=== 1 ?`, or a
 *  ternary picking a hardcoded `"1 <noun>"`. Either way the plural on that
 *  line only renders when the count is not 1. */
const HANDLES_ONE = /=== 1 \?|\?\s*"1 [a-z]/;

/** Sites where the count provably cannot be 1, each named with its reason
 *  rather than listed for convenience. A compile-time constant is the only
 *  case that qualifies -- anything whose length depends on user data or
 *  runtime state does not, however unlikely 1 seems.
 *
 *  Keyed on the COUNT, not the file or the line: `contains` is the count the
 *  reason is about, and an exemption waives only that interpolation. A
 *  file-wide waiver would wave through the next `${x.length} servers` written
 *  anywhere in the same file, and a whole-line one would wave through a second
 *  count on the exempt line itself. */
const EXEMPT: Array<{ file: string; contains: string; reason: string }> = [
  {
    file: "src/bundles-cmd.ts",
    contains: "${CURATED_BUNDLES.length} bundles",
    reason: "CURATED_BUNDLES is a literal array in bundles.ts with six entries, fixed at compile time",
  },
];

/** The exemption covering `line` of `file`, if any: one whose count the line
 *  carries, and which leaves nothing for the predicate to flag once that
 *  count is taken out. */
const exemptionFor = (file: string, line: string) =>
  EXEMPT.find(
    (e) => e.file === file && line.includes(e.contains) && !COUNT_THEN_PLURAL.test(line.replace(e.contains, "")),
  );

/** Every line under `src/` (recursively, tests excluded) the predicate flags and HANDLES_ONE does
 *  not settle, with the exemption (if any) that waives it. */
function unsettledCounts(): Array<{ site: string; line: string; exemption: (typeof EXEMPT)[number] | undefined }> {
  const out: Array<{ site: string; line: string; exemption: (typeof EXEMPT)[number] | undefined }> = [];
  for (const { path: file, text } of sourceFiles()) {
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (!COUNT_THEN_PLURAL.test(line)) return;
      // The line already pluralizes, either way the header describes, so
      // what matched is the false branch of a correct ternary.
      if (HANDLES_ONE.test(line)) return;
      out.push({ site: `${file}:${i + 1}`, line: line.trim(), exemption: exemptionFor(file, line) });
    });
  }
  return out;
}

describe("a count is never printed in front of a hardcoded plural", () => {
  it("has no message that can render '1 tools'", () => {
    const offenders = unsettledCounts()
      .filter((hit) => hit.exemption === undefined)
      .map((hit) => `${hit.site}  ${hit.line.slice(0, 100)}`);

    expect(
      offenders,
      "These print a count straight in front of a plural noun, so they read " +
        '"1 tools" when the count is 1. Use the inline ternary the rest of this ' +
        'codebase uses -- `${n} ${n === 1 ? "tool" : "tools"}` -- or add an ' +
        "exemption to EXEMPT with the reason the count cannot be 1:\n  " +
        offenders.join("\n  "),
    ).toEqual([]);
  });

  it("keeps every exemption waiving exactly one line that still has the pattern", () => {
    // An exemption outliving the line it excuses is how the next real offender
    // gets waved through; one that matches a second line is already doing it.
    const hits = unsettledCounts();
    for (const e of EXEMPT) {
      const waived = hits.filter((hit) => hit.exemption === e).map((hit) => hit.site);
      expect(waived, `${e.file} "${e.contains}" (${e.reason}) should waive exactly one line`).toHaveLength(1);
    }
  });

  it("flags the shapes it claims to, so an empty offender list means something", () => {
    // The predicates driven directly: a scan whose regex silently stopped
    // matching would report the same clean tree.
    expect(COUNT_THEN_PLURAL.test("`${tools.length} tools`")).toBe(true);
    expect(COUNT_THEN_PLURAL.test("`${seen.size} servers`")).toBe(true);
    expect(COUNT_THEN_PLURAL.test("`${tools.length} tool`")).toBe(false);
    expect(HANDLES_ONE.test('`${n.length} ${n.length === 1 ? "tool" : "tools"}`')).toBe(true);
    expect(exemptionFor("src/bundles-cmd.ts", "`Checked ${CURATED_BUNDLES.length} bundles`")).toBeDefined();
    // Same file, a different count: not covered by the exemption.
    expect(exemptionFor("src/bundles-cmd.ts", "`${installed.length} servers`")).toBeUndefined();
    // The exempt count's own line, with a second count that can be 1: the
    // exemption covers the count it names, not whatever shares its line.
    expect(
      exemptionFor(
        "src/bundles-cmd.ts",
        "`Checked ${CURATED_BUNDLES.length} bundles against ${installed.length} servers`",
      ),
    ).toBeUndefined();
  });
});
