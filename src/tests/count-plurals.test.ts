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
// followed by a plural noun, adjectives allowed (`${n} servers`, `${n} snapshot
// servers`). A count held in a plain variable (`${n} tools`) is out of its
// reach: nothing in the name says it is a count.
//
// A count+plural SITE is settled when the 1 case is handled AT that site --
// not when some ternary shares its line. Two settled shapes exist:
//
//   - an inline `=== 1 ?` inside the interpolation carrying the count, the
//     house idiom: `${n === 1 ? "tool" : "tools"}`;
//   - the plural as the false branch of `one ? "1 tool" : `${n} tools`` -- a
//     single boolean drives several swaps at once, which shadowedToolNote
//     does for the subject, for "That name routes" vs "Those names route",
//     and for "the name" vs "the names". Rewriting those as four inline
//     comparisons would be worse code, so the scan accommodates the shape.
//
// Both are judged at the SITE. That is the correction, and it is not a
// refinement: a line-scoped test waved through
// `${n} tools${flag === 1 ? " (one)" : ""}`, which renders "1 tools". The
// ternary has nothing to do with the count; the two differ only in which
// interpolation the `=== 1 ?` sits in.

/** A `${...length}` or `${...size}` interpolation followed by a plural noun,
 *  adjectives allowed. STATELESS on purpose -- a `/g` here would make `.test`
 *  and `.exec` carry `lastIndex` between calls, so a later check would start
 *  mid-string and silently miss. Group 1 is the interpolation body up to and
 *  including the count. */
const COUNT_THEN_PLURAL = /\$\{([^}]*\.(?:length|size))\}[ ]+(?:[a-z]+[ ]+)*[a-z]+s\b/;
/** The same pattern, global, for iterating every site on a line. Built fresh
 *  from the source so the two can never drift. */
const COUNT_THEN_PLURAL_ALL = new RegExp(COUNT_THEN_PLURAL.source, "g");

/** A hardcoded singular branch, `? "1 <noun>"`. */
const SINGULAR_BRANCH = /\?\s*"1 [a-z]/;

/** Whether the count+plural site matched by `m` in `line` settles the 1 case
 *  at the site -- an inline `=== 1 ?`, or a singular branch governing it from
 *  the same interpolation (nested-template form) or from just before it
 *  (the flat form). */
function siteIsSettled(line: string, m: RegExpMatchArray): boolean {
  // `[^}]*` up to the count means the body can span a nested `${...}` false
  // branch, which is exactly how import-cmd.ts and sidecar-refresh.ts spell
  // `${one ? "1 x" : `${n} xs`}`.
  const body = m[1] ?? "";
  if (/=== 1 \?/.test(body)) return true;
  // Or the plural is the false branch of `one ? "1 tool" : ...`: the singular
  // branch sits in the body itself, or in the text ending where the count
  // begins.
  return SINGULAR_BRANCH.test(body) || SINGULAR_BRANCH.test(line.slice(0, m.index ?? 0));
}

/** Every count+plural site on `line` the 1 case is not settled for, once
 *  `removed` has been taken out of it -- every occurrence, because removing
 *  only the first would leave a second copy of an exempt count as a phantom. */
function unsettledSites(line: string, removed = ""): RegExpMatchArray[] {
  const rest = removed === "" ? line : line.split(removed).join("");
  return [...rest.matchAll(COUNT_THEN_PLURAL_ALL)].filter((m) => !siteIsSettled(rest, m));
}

/** Whether `line` carries any count+plural site the 1 case is not settled for. */
const stillUnsettled = (line: string, removed = ""): boolean => unsettledSites(line, removed).length > 0;

/** Sites where the count provably cannot be 1, each named with its reason
 *  rather than listed for convenience. A compile-time constant is the only
 *  case that qualifies -- anything whose length depends on user data or
 *  runtime state does not, however unlikely 1 seems.
 *
 *  Keyed on the COUNT, not the file or the line: `contains` is the count the
 *  reason is about, and the exemption waives only a line whose ONLY unsettled
 *  count is that one. `contains` must carry the whole flagged site (count AND
 *  the plural it governs), since that is the text the check strips out. A
 *  file-wide waiver would wave through the next `${x.length} servers` written
 *  anywhere in the same file; a whole-line one would wave through a second
 *  count on the exempt line itself. */
const EXEMPT: Array<{ file: string; contains: string; reason: string }> = [
  {
    file: "src/bundles-cmd.ts",
    contains: "${CURATED_BUNDLES.length} bundles",
    reason: "CURATED_BUNDLES is a literal array in bundles.ts with six entries, fixed at compile time",
  },
  {
    file: "src/bundles-cmd.ts",
    contains: "${CURATED_BUNDLES.length} curated bundles",
    reason: "same compile-time constant, rendered bare at the head of the list `bundles` prints",
  },
];

/** The exemption covering `line` of `file`, if any: one whose count the line
 *  carries and which settles every OTHER count on the line. */
const exemptionFor = (file: string, line: string) =>
  EXEMPT.find((e) => e.file === file && line.includes(e.contains) && !stillUnsettled(line, e.contains));

/** Every line under `src/` (recursively, tests excluded) carrying a count+plural
 *  the 1 case is not settled for, with the exemption (if any) that waives it. */
function unsettledCounts(): Array<{ site: string; line: string; exemption: (typeof EXEMPT)[number] | undefined }> {
  const out: Array<{ site: string; line: string; exemption: (typeof EXEMPT)[number] | undefined }> = [];
  for (const { path: file, text } of sourceFiles()) {
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (!stillUnsettled(line)) return;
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
    // The predicate driven directly: a scan whose regex silently stopped
    // matching would report the same clean tree.
    expect(COUNT_THEN_PLURAL.test("`${tools.length} tools`")).toBe(true);
    expect(COUNT_THEN_PLURAL.test("`${seen.size} servers`")).toBe(true);
    // Adjectival: the plural does not have to sit flush against the count.
    expect(COUNT_THEN_PLURAL.test("`${servers.length} snapshot servers carry no tools`")).toBe(true);
    expect(COUNT_THEN_PLURAL.test("`${tools.length} tool`")).toBe(false);
    // Stateless: `.test` twice in a row, and a fresh match found after the
    // first -- a `/g` here would carry `lastIndex` and fail the second call.
    expect(COUNT_THEN_PLURAL.test("`${a.length} tools`")).toBe(true);
    expect(COUNT_THEN_PLURAL.test("`${a.length} tools`")).toBe(true);
  });

  it("settles a site on its OWN interpolation, not on the line's ternaries", () => {
    // The correction this file's own history earned: an unrelated `=== 1 ?`
    // elsewhere on the line no longer waves the count through.
    expect(stillUnsettled('const m = `${n.length} tools${flag === 1 ? " (one)" : ""}`;')).toBe(true);
    // The house idiom, inside the count's own interpolation.
    expect(stillUnsettled('const m = `${n.length === 1 ? "tool" : "tools"}`;')).toBe(false);
    // The flat singular-branch form: `one ? "1 tool" : `${n} tools``.
    expect(stillUnsettled('const subject = one ? "1 tool" : `${n.length} tools`;')).toBe(false);
    // The nested form, the singular branch inside the same `${...}`.
    expect(stillUnsettled('const s = `${one ? "1 tool" : `${n.length} tools`}`;')).toBe(false);
  });

  it("strips every occurrence of an exempt count, so a repeated one is not a phantom", () => {
    const twice = "`Checked ${CURATED_BUNDLES.length} bundles and ${CURATED_BUNDLES.length} bundles`";
    expect(
      exemptionFor("src/bundles-cmd.ts", twice),
      "the exempt count appearing twice must still be exempt",
    ).toBeDefined();
  });

  it("keeps the exemption from covering a second, different count", () => {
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
