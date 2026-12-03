import { describe, expect, it } from "vitest";
import { escapeRegex } from "../escape-regex.js";

describe("escapeRegex", () => {
  const literal = String.raw`a.b*c+d?e^f$g{h}i(j)k|l[m]n\o-p/q`;

  it("makes every metacharacter match itself, with or without the u flag", () => {
    for (const flags of ["", "u"]) {
      const re = new RegExp(`^${escapeRegex(literal)}$`, flags);
      expect(re.test(literal), flags).toBe(true);
      // ...and only itself: an unescaped '.' or '*' would let this through.
      expect(re.test(literal.replace(".", "x")), flags).toBe(false);
    }
  });

  it("matches a Windows path's backslashes literally", () => {
    const p = String.raw`C:\Users\me\proj`;
    expect(new RegExp(escapeRegex(p)).exec(`dir ${p} end`)?.[0]).toBe(p);
  });
});
