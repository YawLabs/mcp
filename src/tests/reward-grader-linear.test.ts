import { describe, expect, it } from "vitest";
import { buildGraderPrompt } from "../reward-grader.js";

// The grader prompt's one wall-clock budget, on its own so it can sit in
// vitest.config.ts's TIMING_SENSITIVE list: elapsed time is the only
// observable for a quadratic regex, and in the contended parallel project a
// budget is measured on an oversubscribed box. The rest of the fence's
// behaviour lives in routing-learning-fixes.test.ts.
describe("reward-grader: the untrusted-output fence's delimiter strip", () => {
  const END = "--- END UNTRUSTED TOOL OUTPUT ---";

  it("stays linear on a long run of punctuation with no delimiter in it", () => {
    // The strip runs before the length backstop, so its cost must not depend
    // on the caller having truncated first.
    const started = Date.now();
    const p = buildGraderPrompt({ toolName: "t", resultText: `${"-".repeat(200_000)} ${" ".repeat(200_000)}x` });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(p.split(END).length - 1).toBe(1);
  });
});
