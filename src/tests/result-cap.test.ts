import { describe, expect, it, vi } from "vitest";
import {
  type CapContent,
  capContent,
  cutToBytes,
  DEFAULT_MAX_RESULT_BYTES,
  resolveMaxResultBytes,
} from "../result-cap.js";

const text = (s: string): CapContent => ({ type: "text", text: s });

describe("cutToBytes", () => {
  it("strips the replacement char a severed multi-byte sequence decodes to", () => {
    const s = "ab\u{1F600}"; // 61 62 F0 9F 98 80
    for (const max of [3, 4, 5]) expect(cutToBytes(s, max)).toBe("ab");
    expect(cutToBytes(s, 6)).toBe(s);
  });

  it("keeps a source U+FFFD that ends exactly at the cut", () => {
    const s = "ab�cd"; // 61 62 EF BF BD 63 64
    expect(cutToBytes(s, 5)).toBe("ab�");
  });

  it("never returns more than maxBytes when a source U+FFFD straddles the cut", () => {
    // The decoder repairs a partial EF / EF BF into the genuine U+FFFD the
    // source holds there, so the decoded cut is a true prefix of the text
    // -- and 1-2 bytes over budget. The old prefix test kept it.
    const s = "ab�cd";
    for (const max of [3, 4]) {
      const out = cutToBytes(s, max);
      expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(max);
      expect(out).toBe("ab");
    }
  });
});

describe("resolveMaxResultBytes", () => {
  it("defaults to the documented ceiling", () => {
    expect(resolveMaxResultBytes({} as NodeJS.ProcessEnv)).toBe(DEFAULT_MAX_RESULT_BYTES);
    expect(DEFAULT_MAX_RESULT_BYTES).toBe(100_000);
  });

  it("reads a plain digit run", () => {
    expect(resolveMaxResultBytes({ YAW_MCP_MAX_RESULT_BYTES: "4096" } as NodeJS.ProcessEnv)).toBe(4096);
  });

  it("takes 0 as the disable sentinel", () => {
    expect(resolveMaxResultBytes({ YAW_MCP_MAX_RESULT_BYTES: "0" } as NodeJS.ProcessEnv)).toBe(0);
  });

  it("falls back to the ceiling rather than DISABLING it on a typo", () => {
    // The failure that matters: parseInt reads "0x1000" as 0, which is the
    // disable sentinel -- so a typo would silently remove the ceiling while
    // looking like it set one. It reads "100_000" as 100 and "1e5" as 1, which
    // keeps a ceiling but one so small that every result is cut.
    for (const raw of ["0x1000", "100_000", "1e5", "abc", "  "]) {
      expect(resolveMaxResultBytes({ YAW_MCP_MAX_RESULT_BYTES: raw } as NodeJS.ProcessEnv)).toBe(
        DEFAULT_MAX_RESULT_BYTES,
      );
    }
  });
});

describe("capContent", () => {
  it("passes an ordinary result through untouched, by reference", () => {
    const content = [text("hello"), text("world")];
    const r = capContent(content, 100_000);
    expect(r.capped).toBe(false);
    expect(r.content).toBe(content);
  });

  it("is a no-op when the ceiling is disabled, however large the result", () => {
    const content = [text("x".repeat(5_000_000))];
    const r = capContent(content, 0);
    expect(r.capped).toBe(false);
    expect(r.content).toBe(content);
  });

  it("is a no-op on empty content", () => {
    const r = capContent([], 10);
    expect(r.capped).toBe(false);
    expect(r.content).toEqual([]);
  });

  it("cuts an oversized result and says so", () => {
    const r = capContent([text("x".repeat(50_000))], 4_000);
    expect(r.capped).toBe(true);
    const notice = r.content[r.content.length - 1];
    expect(notice?.text).toContain("over the 4000-byte ceiling");
    expect(notice?.text).toContain("TRUNCATED");
    expect(notice?.text).toContain("Do not treat what you received as the whole answer");
  });

  // The payload shapes this ceiling actually meets. The FIXTURE is the whole
  // point of this table: JSON escaping is multiplicative, so plain "xxxx..."
  // is the one input that cannot detect an over-cut -- it escapes to nothing.
  // A previous version of this test used exactly that and passed while the
  // real result ran 66% over on ANSI-coloured output.
  const ESC = String.fromCharCode(27);
  const SHAPES: Array<[string, string]> = [
    ["plain, escapes to nothing", "x".repeat(500_000)],
    ["log lines, newline-heavy", "2026-09-10 INFO something happened\n".repeat(20_000)],
    ["JSON-ish, quote-heavy", '{"key":"value","n":123},'.repeat(30_000)],
    ["ANSI-coloured, control bytes", `${ESC}[32mgreen${ESC}[0m `.repeat(40_000)],
    ["multi-byte, no escaping", "日本語テキスト".repeat(50_000)],
  ];

  it.each(SHAPES)("keeps the WHOLE RETURNED RESULT under the ceiling: %s", (_label, body) => {
    // Measures the array actually handed back, not `bytesKept` -- that field
    // counts only content blocks, so asserting on it passed while the notice
    // pushed the real payload over.
    for (const cap of [1_000, 4_000, 10_000, 100_000]) {
      const r = capContent([text(body)], cap);
      expect(r.capped).toBe(true);
      const actual = Buffer.byteLength(JSON.stringify(r.content), "utf8");
      expect(actual, `cap=${cap} returned ${actual} bytes`).toBeLessThanOrEqual(cap);
    }
  });

  it("still returns something USEFUL, not just the notice, on escape-heavy text", () => {
    // The ceiling is easy to satisfy by cutting everything. Pin that the
    // binary search actually keeps content: a 100000-byte budget on ANSI text
    // should still carry a substantial prefix, not collapse to the marker.
    const body = `${ESC}[32mgreen${ESC}[0m `.repeat(40_000);
    const r = capContent([text(body)], 100_000);
    expect(r.content.length).toBe(2); // the cut block plus the notice
    expect(r.bytesKept).toBeGreaterThan(50_000);
  });

  it("stays under the ceiling with many blocks, not just one oversized one", () => {
    // A different shape reaching the same budget: the loop keeps whole blocks
    // until one crosses, so the accounting has to hold across iterations too.
    const many = Array.from({ length: 200 }, (_, i) => text(`block ${i} ${"y".repeat(300)}`));
    const r = capContent(many, 8_000);
    expect(r.capped).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(r.content), "utf8")).toBeLessThanOrEqual(8_000);
  });

  it("drops blocks, and says so, when only the array framing puts a result over", () => {
    // 3704 tiny blocks: their sizes sum to 96304, under the ceiling less the
    // notice reserve, while the array they sit in is 100009 -- the brackets
    // and 3703 commas are what put it over. The loop used to budget bare block
    // sizes, so every block "fit": nothing was dropped, the notice still said
    // CUT, and the array handed back was the whole input plus the notice.
    const many = Array.from({ length: 3704 }, () => text("x"));
    const summed = many.reduce((acc, b) => acc + Buffer.byteLength(JSON.stringify(b), "utf8"), 0);
    const serialized = Buffer.byteLength(JSON.stringify(many), "utf8");
    // The fixture has to sit in the gap or it proves nothing.
    expect(summed).toBeLessThan(DEFAULT_MAX_RESULT_BYTES - 1_000);
    expect(serialized).toBeGreaterThan(DEFAULT_MAX_RESULT_BYTES);

    const r = capContent(many, DEFAULT_MAX_RESULT_BYTES);
    expect(r.capped).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(r.content), "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_RESULT_BYTES);
    // Something really was cut, and the notice counts it.
    const kept = r.content.length - 1;
    expect(kept).toBeLessThan(many.length);
    expect(r.content[r.content.length - 1]?.text).toContain(
      `${many.length - kept} further content block(s) were dropped`,
    );
  });

  it("encodes an oversized text once, not once per search step", () => {
    // The fit is a binary search, and each step used to hand the WHOLE text to
    // cutToBytes, which encodes its argument -- a couple of dozen full encodes
    // of a payload that is oversized by definition. Counted rather than timed,
    // so the pin does not depend on the host.
    const body = "2026-09-10 INFO something happened\n".repeat(20_000);
    const spy = vi.spyOn(Buffer, "from");
    try {
      const r = capContent([text(body)], 10_000);
      const fullEncodes = spy.mock.calls.filter((args) => (args[0] as unknown) === body).length;
      expect(r.capped).toBe(true);
      expect(fullEncodes).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("reports bytesKept as the CONTENT it kept, excluding the notice", () => {
    // The field is still useful and still means what it says -- it is just
    // not the ceiling check. Pinned so the two do not get conflated again.
    const r = capContent([text("x".repeat(50_000))], 4_000);
    expect(r.bytesKept).toBeLessThan(4_000);
    expect(r.bytesRaw).toBeGreaterThan(40_000);
  });

  it("keeps whole leading blocks and drops the tail", () => {
    const r = capContent([text("head"), text("y".repeat(50_000)), text("tail")], 4_000);
    expect(r.content[0]?.text).toBe("head");
    // The middle block is cut, and the block after it is gone.
    expect(r.content.some((c) => c.text === "tail")).toBe(false);
    expect(r.content[r.content.length - 1]?.text).toContain("content block(s) were dropped");
  });

  it("counts dropped blocks by position, not by the first equal reference", () => {
    // The same block object three times: the third one crosses the ceiling
    // and is the only one dropped. An identity search (indexOf) found the
    // FIRST copy and reported all three as dropped.
    const block = text("z".repeat(1_500));
    // Two blocks plus 600: the notice reserve is a few hundred bytes, so the
    // second block still fits and what is left for the third is under the
    // 512-byte useful-tail floor -- dropped whole, not truncated.
    const r = capContent([block, block, block], 2 * JSON.stringify(block).length + 600);
    expect(r.capped).toBe(true);
    expect(r.content.filter((c) => c.text === block.text)).toHaveLength(2);
    expect(r.content[r.content.length - 1]?.text).toContain("1 further content block(s) were dropped");
  });

  it("does not split a multi-byte character", () => {
    // fitTextBlock binary-searches the largest cut whose serialized block
    // fits, so the naive cut (a bare Buffer.subarray decode, keeping the
    // U+FFFD a severed sequence turns into) only shows up when the U+FFFD
    // costs no more than the bytes it replaces. For a two-byte "é" it costs
    // MORE (3 bytes for 1), so the search always settles on a whole-char cut
    // and a two-byte fixture cannot fail. A four-byte emoji severed after 3
    // bytes decodes to ONE U+FFFD of exactly 3 bytes: that cut fits wherever
    // the whole-char one does and is longer, so the search keeps it. Four
    // consecutive budgets put that 3-byte remainder under one of them
    // whatever the envelope overhead is.
    for (const budget of [2_001, 2_002, 2_003, 2_004]) {
      const r = capContent([text("\u{1F600}".repeat(1_000))], budget);
      expect(r.capped).toBe(true);
      const cut = r.content[0]?.text ?? "";
      expect(cut.length, `budget ${budget}`).toBeGreaterThan(0);
      expect(cut, `budget ${budget}`).not.toContain("�");
      // Every kept character survived whole.
      expect([...cut].every((ch) => ch === "\u{1F600}")).toBe(true);
    }
  });

  it("drops a non-text block whole rather than cutting it in half", () => {
    const image: CapContent = { type: "image", data: "A".repeat(50_000), mimeType: "image/png" };
    const r = capContent([text("caption"), image], 4_000);
    expect(r.capped).toBe(true);
    expect(r.content.some((c) => c.type === "image")).toBe(false);
    expect(r.content[0]?.text).toBe("caption");
  });

  it("drops a block it cannot even measure", () => {
    // A cyclic block cannot be serialized, so its size is unknown. Treating
    // an unmeasurable block as free would let exactly the payload this
    // ceiling exists to stop through on every call.
    const cyclic: CapContent = { type: "resource" };
    (cyclic as Record<string, unknown>).self = cyclic;
    const r = capContent([text("fine"), cyclic], 100_000);
    expect(r.capped).toBe(true);
    expect(r.content.some((c) => c.type === "resource")).toBe(false);
  });

  it("exceeds a sub-notice ceiling rather than cutting silently -- the one exception", () => {
    // A ceiling smaller than the notice cannot be honoured AND still say the
    // result was cut. Reporting the cut wins: a silently truncated log reads
    // to the model as a complete one, which is the failure this whole module
    // exists to prevent. Pinned so the exception stays deliberate and known
    // rather than turning up later as a surprise.
    const r = capContent([text("z".repeat(10_000))], 10);
    expect(r.capped).toBe(true);
    const actual = Buffer.byteLength(JSON.stringify(r.content), "utf8");
    expect(actual).toBeGreaterThan(10);
    // And it is ONLY the notice -- no content rode along past the budget.
    expect(r.content).toHaveLength(1);
    expect(r.content[0]?.text).toContain("has been CUT");
    expect(r.bytesKept).toBe(0);
  });

  it("names the ops escape hatch so the ceiling is not a dead end", () => {
    const r = capContent([text("q".repeat(50_000))], 1_000);
    expect(r.content[r.content.length - 1]?.text).toContain("YAW_MCP_MAX_RESULT_BYTES");
  });

  it("tells the model how to get the rest rather than only that it is missing", () => {
    const r = capContent([text("q".repeat(50_000))], 4_000);
    const notice = r.content[r.content.length - 1]?.text ?? "";
    expect(notice).toContain("narrower arguments");
    expect(notice).toContain("mcp_connect_exec");
  });

  it("reports the true raw size, not the kept size", () => {
    const r = capContent([text("w".repeat(30_000)), text("w".repeat(30_000))], 4_000);
    expect(r.bytesRaw).toBeGreaterThan(60_000);
    expect(r.content[r.content.length - 1]?.text).toContain(String(r.bytesRaw));
  });

  it("does not cap a result that sits exactly on the ceiling", () => {
    // Measured as the ARRAY, the way capContent measures it -- brackets
    // included. The fixture has to sit EXACTLY on the boundary or an
    // off-by-one in the comparison is invisible, so measuring the block alone
    // (two bytes less) would leave this one under the ceiling and prove
    // nothing.
    const content = [text("a".repeat(100))];
    const size = Buffer.byteLength(JSON.stringify(content), "utf8");
    expect(capContent(content, size).capped).toBe(false);
    // And one byte under it does cap, which pins the boundary from the other
    // side.
    expect(capContent(content, size - 1).capped).toBe(true);
  });

  it("counts the array's own framing, so the total matches what the body serializes to", () => {
    // The number in the "exceeded the size ceiling" warning and the number
    // health books upstream for the same call are one quantity. They were
    // measured two ways -- this summed the blocks, measureResultBytes
    // serialized the array -- so they disagreed by the framing: the brackets,
    // plus a comma between each pair of blocks.
    for (const n of [1, 2, 5]) {
      const content = Array.from({ length: n }, (_, i) => text(`${i}`.repeat(2_000)));
      const summed = content.reduce((acc, b) => acc + Buffer.byteLength(JSON.stringify(b), "utf8"), 0);
      const serialized = Buffer.byteLength(JSON.stringify(content), "utf8");
      // The gap this fixture exists to expose, pinned so a fixture that cannot
      // tell the two rules apart fails here rather than passing silently.
      expect(serialized - summed).toBe(n + 1);
      // Both sides of the ceiling: a capped body and an untouched one.
      expect(capContent(content, 1_000).bytesRaw).toBe(serialized);
      expect(capContent(content, 1_000_000).bytesRaw).toBe(serialized);
    }
  });
});
