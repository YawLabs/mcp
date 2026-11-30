import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isPruneEnabled, MAX_PRUNE_CHARS, pruneContent } from "../prune.js";

// ═══════════════════════════════════════════════════════════════════════
// Response pruner — the F1 token-saver. Pins the conservative rules
// so a future edit can't silently start dropping data the LLM needs:
//   * nulls / undefined / empty collections go
//   * false / 0 / "" stay (load-bearing in many tool APIs)
//   * text-mode only collapses whitespace, never removes content
//   * refuses to apply if savings are below MIN_SAVINGS_RATIO
// ═══════════════════════════════════════════════════════════════════════

describe("isPruneEnabled", () => {
  const originalEnv = process.env.YAW_MCP_PRUNE_RESPONSES;
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.YAW_MCP_PRUNE_RESPONSES;
    else process.env.YAW_MCP_PRUNE_RESPONSES = originalEnv;
  });

  it("defaults to enabled when env is unset", () => {
    delete process.env.YAW_MCP_PRUNE_RESPONSES;
    expect(isPruneEnabled()).toBe(true);
  });

  it("disables on '0'", () => {
    process.env.YAW_MCP_PRUNE_RESPONSES = "0";
    expect(isPruneEnabled()).toBe(false);
  });

  it("disables on 'false' (case-insensitive)", () => {
    process.env.YAW_MCP_PRUNE_RESPONSES = "False";
    expect(isPruneEnabled()).toBe(false);
  });

  it("enables on '1'", () => {
    process.env.YAW_MCP_PRUNE_RESPONSES = "1";
    expect(isPruneEnabled()).toBe(true);
  });

  it("disables on '0 ' with trailing whitespace (cmd.exe `set VAR=0 && ...` keeps the space)", () => {
    // The untrimmed compare read "0 " as "not an opt-out" and pruned anyway,
    // while every sibling YAW_MCP_* opt-out had already moved to the shared
    // trimming parser in opt-out-env.ts.
    process.env.YAW_MCP_PRUNE_RESPONSES = "0 ";
    expect(isPruneEnabled()).toBe(false);
    process.env.YAW_MCP_PRUNE_RESPONSES = " false\t";
    expect(isPruneEnabled()).toBe(false);
  });
});

describe("pruneContent", () => {
  const originalEnv = process.env.YAW_MCP_PRUNE_RESPONSES;
  beforeEach(() => {
    delete process.env.YAW_MCP_PRUNE_RESPONSES;
  });
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.YAW_MCP_PRUNE_RESPONSES;
    else process.env.YAW_MCP_PRUNE_RESPONSES = originalEnv;
  });

  it("strips null keys from a JSON body", () => {
    const raw = JSON.stringify({
      results: [{ id: 1, title: "First" }],
      nextCursor: null,
      previousCursor: null,
      meta: { ratelimit: null, remaining: null },
    });
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.nextCursor).toBeUndefined();
    expect(parsed.previousCursor).toBeUndefined();
    expect(parsed.meta).toBeUndefined();
    expect(parsed.results).toEqual([{ id: 1, title: "First" }]);
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("strips empty arrays and objects", () => {
    const raw = JSON.stringify({ data: [1, 2], errors: [], warnings: [], config: {} });
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.data).toEqual([1, 2]);
    expect(parsed.errors).toBeUndefined();
    expect(parsed.warnings).toBeUndefined();
    expect(parsed.config).toBeUndefined();
  });

  it("keeps false, 0, and empty strings (load-bearing values)", () => {
    const raw = JSON.stringify({
      completed: false,
      count: 0,
      error: "",
      name: "real name",
    });
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.completed).toBe(false);
    expect(parsed.count).toBe(0);
    expect(parsed.error).toBe("");
    expect(parsed.name).toBe("real name");
  });

  it("prunes nested structures recursively", () => {
    const raw = JSON.stringify({
      user: { id: "u1", email: null, phone: null, name: "Jeff" },
      audit: { created: null, updated: null },
    });
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.user).toEqual({ id: "u1", name: "Jeff" });
    expect(parsed.audit).toBeUndefined();
  });

  it("collapses trailing whitespace and runs of blank lines in non-JSON text", () => {
    const raw = "line one   \nline two\t\t\n\n\n\nline three";
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe("line one\nline two\n\nline three");
  });

  it("prunes CRLF text the same way (Windows-hosted servers)", () => {
    // The LF-only rules were a silent no-op here: `[ \t]+$` never matched
    // before a \r, and `\n{3,}` never saw three consecutive \n in
    // \r\n\r\n\r\n. Line endings are preserved as CRLF.
    const raw = "line one   \r\nline two\t\t\r\n\r\n\r\n\r\nline three";
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe("line one\r\nline two\r\n\r\nline three");
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("strips a trailing run in linear time when the line also has a long INTERIOR run", () => {
    // The old `/[ \t]+(?=\r?$)/` retried from every character of the interior
    // run: quadratic, ~6 s at 20k spaces, so this size never finished. The
    // interior run is content and stays; only the trailing run goes (it is
    // also what gets the block past the savings gate). Bound is generous --
    // the scan itself is well under a millisecond. The text is compared with
    // === because a failing toBe would diff two 200k-char strings.
    const interior = `a${" ".repeat(200_000)}x`;
    for (const eol of ["\n", "\r\n"]) {
      const raw = `${interior}${" \t".repeat(5_000)}${eol}${interior}${" ".repeat(10_000)}`;
      const started = performance.now();
      const r = pruneContent([{ type: "text", text: raw }]);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(r.content[0].text === `${interior}${eol}${interior}`).toBe(true);
    }
  });

  it("keeps LF-only collapse output LF (no CRLF introduced)", () => {
    const raw = "a   \n\n\n\n\nb                    ";
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe("a\n\nb");
  });

  it("returns original content when a REAL prune saves less than 2%", () => {
    // The gate is about savings, not about there being nothing to prune: a
    // 2 KB string next to one droppable null prunes by ~9 bytes, which is a
    // genuine prune and still far under MIN_SAVINGS_RATIO, so the original
    // comes back with the null intact. Input with nothing prunable at all
    // (the previous shape of this test) passes identically with the gate
    // deleted, so it pinned nothing.
    const raw = JSON.stringify({ pad: "x".repeat(2000), dropMe: null });
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe(raw);
    expect(JSON.parse(r.content[0].text).dropMe).toBeNull();
    expect(r.bytesPruned).toBe(r.bytesRaw);
  });

  it("passes through when YAW_MCP_PRUNE_RESPONSES=0", () => {
    process.env.YAW_MCP_PRUNE_RESPONSES = "0";
    const raw = JSON.stringify({
      data: [1],
      nothing: null,
      nobody: null,
    });
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe(raw);
    expect(r.bytesPruned).toBe(r.bytesRaw);
  });

  it("survives malformed JSON (falls back to text-mode pruning)", () => {
    const raw = "{ not, actually: json;;;\n\n\n\ntrailing    ";
    const r = pruneContent([{ type: "text", text: raw }]);
    // Not JSON — and text-mode cleanup actually RAN on it: the trailing run of
    // spaces is gone and the four-newline run collapsed to two. Asserting only
    // `typeof === "string"` also passed when the fallback did nothing at all.
    expect(r.content[0].text).toBe("{ not, actually: json;;;\n\ntrailing");
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("skips non-text content entries untouched", () => {
    const r = pruneContent([
      { type: "image", text: "", mimeType: "image/png", data: "AAA" } as any,
      { type: "text", text: JSON.stringify({ a: null, b: "keep" }) },
    ]);
    expect((r.content[0] as any).data).toBe("AAA");
    expect(JSON.parse(r.content[1].text)).toEqual({ b: "keep" });
  });

  it("reports bytesRaw and bytesPruned in utf8 bytes, not chars", () => {
    const raw = JSON.stringify({ emoji: "🚀🚀🚀", junk: null });
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.bytesRaw).toBe(Buffer.byteLength(JSON.stringify([{ type: "text", text: raw }]), "utf8"));
    // Pruned should be strictly smaller once the null is gone.
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("bails safely past the 2MB parse threshold without parsing as JSON", () => {
    // The droppable nulls are what make this pin the SIZE GUARD rather than
    // the savings gate: ~100 KB of them against a ~2.1 MB document is 4.8%, so
    // with the guard deleted the JSON path would prune them and clear
    // MIN_SAVINGS_RATIO. They survive only because JSON mode was skipped
    // outright. (A lone 3 MB string prunes to a 1-byte-shorter string that the
    // gate then rejects, which looks identical from the outside.)
    const source: Record<string, unknown> = { big: "x".repeat(2_000_000) };
    for (let i = 0; i < 6000; i++) source[`empty${i}`] = null;
    const huge = JSON.stringify(source);
    expect(huge.length).toBeGreaterThan(2_000_000);
    const r = pruneContent([{ type: "text", text: huge }]);
    // No crash, no JSON mangling, and every null still there.
    expect(r.content[0].text.length).toBe(huge.length);
    expect(r.content[0].text).toContain('"empty0":null');
    expect(r.content[0].text).toContain('"empty5999":null');
    expect(r.bytesPruned).toBe(r.bytesRaw);
  });

  it("applies the same size ceiling to the TEXT path (no whitespace pass over a huge non-JSON block)", () => {
    // The ceiling used to guard only the JSON.parse branch; a multi-megabyte
    // log tail still went through the per-line split/classify/join on the
    // synchronous proxy path. Build a block with plenty of prunable
    // whitespace (trailing spaces + blank runs) so the savings gate would
    // accept it -- it survives untouched only because the ceiling applies.
    const line = "log line with trailing spaces      \n\n\n\n";
    const huge = line.repeat(Math.ceil(MAX_PRUNE_CHARS / line.length) + 1);
    expect(huge.length).toBeGreaterThanOrEqual(MAX_PRUNE_CHARS);
    const r = pruneContent([{ type: "text", text: huge }]);
    expect(r.content[0].text).toBe(huge);
    expect(r.bytesPruned).toBe(r.bytesRaw);

    // Just under the ceiling the same shape IS pruned, so the test pins the
    // ceiling and not a broken whitespace rule.
    const under = line.repeat(Math.floor((MAX_PRUNE_CHARS - 1) / line.length));
    expect(under.length).toBeLessThan(MAX_PRUNE_CHARS);
    const u = pruneContent([{ type: "text", text: under }]);
    expect(u.content[0].text.length).toBeLessThan(under.length);
  });

  // Fix 4: array elements that prune to "empty" must NOT be dropped --
  // dropping shifts indices and breaks positional list data returned to
  // the model. They become null placeholders instead.
  it("keeps array positions stable when elements prune to empty (fix 4)", () => {
    const raw = JSON.stringify([
      { id: 1, name: "first", extras: null },
      { id: 2, name: "second", extras: null },
      { id: 3, name: "third", extras: null },
    ]);
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    // All three elements must still be present at indices 0, 1, 2.
    expect(parsed).toHaveLength(3);
    expect(parsed[0].id).toBe(1);
    expect(parsed[1].id).toBe(2);
    expect(parsed[2].id).toBe(3);
    // The null field should be pruned from each object.
    expect(parsed[0].extras).toBeUndefined();
  });

  it("preserves an OBJECT element that prunes to empty as {}, not null (fix 6)", () => {
    // An object element whose every value prunes away keeps its object shape
    // as `{}` (so a list of rows stays a list of objects), and stays in place.
    const raw = JSON.stringify([{ keep: "value" }, { drop: null }, { keep: "another" }]);
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed).toHaveLength(3);
    expect(parsed[0]).toEqual({ keep: "value" });
    // Index 1 was an object that pruned to empty -> {} (shape preserved), NOT null.
    expect(parsed[1]).toEqual({});
    expect(parsed[2]).toEqual({ keep: "another" });
  });

  it("keeps a null element null and an empty ARRAY element [], so indices and types both hold", () => {
    // A null element stays a null placeholder so indices stay stable. An
    // empty array element stays `[]`: turning it into null changed the
    // element's type, and a rows-as-arrays result (`[[1,2],[]]`) reached the
    // model with a null row the server never sent. The first element carries
    // droppable fields so the overall result clears the min-savings gate.
    const raw = JSON.stringify([{ keep: "value", a: null, b: null, c: null }, null, [], [[]], [1, 2]]);
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed).toHaveLength(5);
    expect(parsed[0]).toEqual({ keep: "value" });
    expect(parsed[1]).toBeNull();
    expect(parsed[2]).toEqual([]);
    expect(parsed[3]).toEqual([[]]);
    expect(parsed[4]).toEqual([1, 2]);
  });

  it("still returns undefined for a zero-length array (empty array = no info, fix 4)", () => {
    // An empty input array has no positional data to preserve — drop it.
    const raw = JSON.stringify({ results: [], meta: "ok" });
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.results).toBeUndefined();
    expect(parsed.meta).toBe("ok");
  });

  // Number fidelity. Pruning re-serializes through JSON.parse +
  // JSON.stringify, and JSON numbers are IEEE-754 doubles: a round-trip
  // rewrites 12345678901234567890 as 12345678901234567000. int64 row ids
  // are ordinary in SQL and REST MCP servers, so JSON mode is skipped for
  // the whole document whenever a literal would come back changed.
  it("returns the original bytes rather than truncating an int64 id", () => {
    const raw = '{"id": 12345678901234567890, "nextCursor": null, "prevCursor": null, "meta": null, "name": "row"}';
    const r = pruneContent([{ type: "text", text: raw }]);
    // Would otherwise clear the savings gate (136 bytes -> 73) and reach the
    // model with the id silently mangled.
    expect(r.content[0].text).toBe(raw);
    expect(r.content[0].text).toContain("12345678901234567890");
    expect(r.bytesPruned).toBe(r.bytesRaw);
  });

  it("leaves 2^53+1 alone — the first integer a double cannot hold", () => {
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const raw = `{"id": 9007199254740993, ${nulls}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toContain("9007199254740993");
    // Proof the whole document was skipped, not merely returned by the
    // savings gate: the droppable nulls are still there.
    expect(r.content[0].text).toContain("empty0");
  });

  it("leaves the '.0' spelling of 2^53+1 alone too", () => {
    // Same lost digit as the integer case, one character apart -- and the
    // fractional branch is the one that used to wave it through: a 17-digit
    // bound is the double->decimal direction, so 9007199254740993.0 was
    // declared faithful and the model got 9007199254740992 with nothing
    // logged. NUMERIC columns serialize in exactly this shape.
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const raw = `{"id": 9007199254740993.0, ${nulls}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toContain("9007199254740993.0");
    // Whole document skipped, not merely returned by the savings gate.
    expect(r.content[0].text).toContain("empty0");
  });

  it("leaves a 17-significant-digit fraction alone (0.12345678901234567)", () => {
    // Re-serializes as 0.12345678901234566 -- the last digit CHANGES, so the
    // document keeps its original bytes. A high-precision measurement is the
    // everyday shape here; the '.0' case above is its integer twin.
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const raw = `{"reading": 0.12345678901234567, ${nulls}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toContain("0.12345678901234567");
    expect(r.content[0].text).toContain("empty0");
  });

  it("leaves a literal that underflows to zero alone (1e-400)", () => {
    // The digits are GONE, not rounded: JSON.stringify emits 0, so a
    // measurement below the double's range would reach the model as nothing
    // at all.
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const raw = `{"tiny": 1e-400, ${nulls}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toContain("1e-400");
    expect(r.content[0].text).toContain("empty0");
  });

  // Key fidelity. The same round-trip re-sorts an object's integer-like keys
  // (JS enumerates them first, ascending) and keeps one value per repeated
  // key, so JSON mode is skipped for the whole document when either would
  // show. Each fixture carries 40 droppable nulls: "empty0" still being there
  // is the proof the document was skipped rather than returned by the gate.
  const NULLS = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");

  it("keeps a rank-ordered object of numeric ids in the order it was sent", () => {
    const raw = `{"hits": {"1532": "first", "87": "second", "3": "third"}, ${NULLS}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    const out = r.content[0].text;
    expect(out.indexOf('"1532"')).toBeLessThan(out.indexOf('"87"'));
    expect(out.indexOf('"87"')).toBeLessThan(out.indexOf('"3"'));
    expect(out).toContain("empty0");
  });

  it("keeps an integer-like key that follows a named key where it was", () => {
    const raw = `{"total": 2, "7": "seven", ${NULLS}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    const out = r.content[0].text;
    expect(out.indexOf('"total"')).toBeLessThan(out.indexOf('"7"'));
    expect(out).toContain("empty0");
  });

  it("finds a misordered object nested inside an array of rows", () => {
    const raw = `[{"ok": true}, {"row": [{"20": "a", "10": "b"}]}, {${NULLS}}]`;
    const r = pruneContent([{ type: "text", text: raw }]);
    const out = r.content[0].text;
    expect(out.indexOf('"20"')).toBeLessThan(out.indexOf('"10"'));
    expect(out).toContain("empty0");
  });

  it("decodes an escaped key before judging it integer-like", () => {
    // Backslash-u-0-0-3-1 spells the key "1". Built from a char code so no
    // tool or shell between here and the file can turn the escape into the
    // character it names.
    const escapedOne = `${String.fromCharCode(92)}u0031`;
    const raw = `{"name": "x", "${escapedOne}": "one", ${NULLS}}`;
    expect(Object.keys(JSON.parse(raw))[0]).toBe("1"); // the reorder being guarded
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe(raw);
  });

  it("does not re-serialize a document with a duplicate key, so its first value survives", () => {
    const raw = `{"status": "first", "status": "second", ${NULLS}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toContain('"first"');
    expect(r.content[0].text).toContain('"second"');
    expect(r.content[0].text).toContain("empty0");
  });

  it("still trims whitespace around a document it does not re-serialize", () => {
    // "Not re-serialized" is not "byte-identical": the skipped document falls
    // through to the whitespace rules, which only ever touch inter-token
    // whitespace. Keys, their order and every value stay as sent.
    const rows = Array.from({ length: 20 }, (_, i) => `  "empty${i}": null,   `).join("\n");
    const raw = `{\n  "status": "first",   \n  "status": "second",\n\n\n\n${rows}\n  "end": 1\n}`;
    const out = pruneContent([{ type: "text", text: raw }]).content[0].text;
    expect(out).not.toBe(raw);
    expect(out).toContain('"status": "first",\n  "status": "second",\n\n  "empty0": null,\n');
    expect(JSON.parse(out)).toEqual(JSON.parse(raw));
  });

  it("still prunes integer-like keys that are already where JS puts them", () => {
    // The counterweight: ascending integer keys ahead of the named ones is
    // exactly the order the round-trip produces, so nothing moves and the
    // document keeps its savings. A string VALUE full of braces, commas,
    // quotes and a repeated key is there to show values are not read as keys.
    const tricky = '{"a":1,"a":2},[9,"8":{';
    const raw = `{"3": "x", "87": "y", "1532": "z", "note": ${JSON.stringify(tricky)}, "list": ["7", "5"], ${NULLS}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.empty0).toBeUndefined();
    expect(Object.keys(parsed)).toEqual(["3", "87", "1532", "note", "list"]);
    expect(parsed.note).toBe(tricky);
    expect(parsed.list).toEqual(["7", "5"]);
  });

  it("still prunes when the same key repeats across sibling objects", () => {
    // One key per OBJECT is the rule; every row of a table repeats its columns.
    const rows = Array.from({ length: 30 }, (_, i) => `{"id": ${i}, "name": "r${i}", "note": null}`).join(", ");
    const r = pruneContent([{ type: "text", text: `[${rows}]` }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed).toHaveLength(30);
    expect(parsed[0]).toEqual({ id: 0, name: "r0" });
  });

  it("still prunes a computed double that needs all 17 digits (0.30000000000000004)", () => {
    // The counterweight to the three cases above. JSON.stringify reproduces
    // this literal byte for byte, so it is faithful -- but a mantissa bound of
    // 15 (the decimal->double->decimal guarantee) would call it unfaithful,
    // and ONE unfaithful literal costs the WHOLE document its pruning. Sums,
    // averages, and lat/lon land here constantly, so that bound would be a
    // savings regression on very ordinary responses.
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const raw = `{"sum": 0.30000000000000004, "lon": -122.41941550000001, ${nulls}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.sum).toBe(0.30000000000000004);
    expect(parsed.lon).toBe(-122.41941550000001);
    expect(parsed.empty0).toBeUndefined();
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("still prunes when a fractional literal is only REFORMATTED (19.90 -> 19.9)", () => {
    // 19.90 -> 19.9, 1.0 -> 1, 0.0000001 -> 1e-7: the double is unchanged and
    // only the spelling moves, which the module explicitly sanctions. Bailing
    // on these would disable pruning for every response carrying a
    // trailing-zero money column.
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const raw = `{"price": 19.90, "whole": 1.0, "tiny": 0.0000001, ${nulls}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.price).toBe(19.9);
    expect(parsed.whole).toBe(1);
    expect(parsed.tiny).toBe(1e-7);
    expect(parsed.empty0).toBeUndefined();
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("leaves a literal that overflows to Infinity alone (JSON.stringify emits null)", () => {
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const raw = `{"huge": 1e400, ${nulls}}`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toContain("1e400");
    expect(r.content[0].text).not.toContain('"huge": null');
  });

  it("still prunes when the long digit run is inside a STRING, not a number", () => {
    // String-quoted ids are the safe shape and must not lose their savings:
    // the scanner is one regex alternating string-literal | number with the
    // STRING form first, so a quoted run of digits is consumed as part of that
    // string match and never reaches the number test.
    const source: Record<string, unknown> = { id: "12345678901234567890", keep: "value" };
    for (let i = 0; i < 40; i++) source[`empty${i}`] = null;
    const r = pruneContent([{ type: "text", text: JSON.stringify(source) }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.id).toBe("12345678901234567890");
    expect(parsed.keep).toBe("value");
    expect(parsed.empty0).toBeUndefined();
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("does not mistake digits inside an escaped-quote string for a number", () => {
    // The fidelity scan is one regex alternating string-literal | number, with
    // the string form first, instead of blanking strings into a full second
    // copy of the response. Escapes are where that ordering earns its keep: if
    // the string branch stopped at the escaped quote, the digits after it would
    // be read as a bare number, the document would bail, and a perfectly
    // safe response would lose all its savings.
    const source: Record<string, unknown> = {
      note: 'he said "12345678901234567890" out loud',
      path: "C:\\logs\\",
      keep: "value",
    };
    for (let i = 0; i < 40; i++) source[`empty${i}`] = null;
    const r = pruneContent([{ type: "text", text: JSON.stringify(source) }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.note).toBe('he said "12345678901234567890" out loud');
    expect(parsed.path).toBe("C:\\logs\\");
    expect(parsed.empty0).toBeUndefined();
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("re-scans each content item from the start after an early bail", () => {
    // The scan returns the moment it sees an unfaithful literal, which leaves
    // the module-level /g regex with a non-zero lastIndex. Without an explicit
    // reset the NEXT item is scanned from that offset -- here past its end, so
    // it would be declared faithful without a single number being looked at,
    // and reach the model with 9007199254740993 rewritten to ...992.
    const bailsLate = `{"pad": "${"x".repeat(500)}", "id": 12345678901234567890}`;
    const nulls = Array.from({ length: 40 }, (_, i) => `"empty${i}": null`).join(", ");
    const r = pruneContent([
      { type: "text", text: bailsLate },
      { type: "text", text: `{"id": 9007199254740993, ${nulls}}` },
    ]);
    expect(r.content[0].text).toContain("12345678901234567890");
    expect(r.content[1].text).toContain("9007199254740993");
    // Proof the second item was actually scanned and skipped, not pruned.
    expect(r.content[1].text).toContain("empty0");
  });

  it("still prunes ordinary-sized numbers", () => {
    const source: Record<string, unknown> = { id: 9007199254740991, price: 19.9, keep: "value" };
    for (let i = 0; i < 40; i++) source[`empty${i}`] = null;
    const r = pruneContent([{ type: "text", text: JSON.stringify(source) }]);
    const parsed = JSON.parse(r.content[0].text);
    expect(parsed.id).toBe(9007199254740991);
    expect(parsed.price).toBe(19.9);
    expect(parsed.empty0).toBeUndefined();
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  // -------------------------------------------------------------------
  // Text-mode BLOCK classification. Every case here is built so the
  // pre-fix rules would have cleared MIN_SAVINGS_RATIO and actually
  // applied -- otherwise the savings gate returns the original and the
  // assertion passes without pinning anything.
  // -------------------------------------------------------------------

  it("leaves a unified diff byte-faithful (a stripped ' ' context line stops the hunk applying)", () => {
    // 40 context lines for empty source lines: each is a lone " " that the
    // per-line strip turns into "", which is no longer a context line at
    // all -- git refuses the hunk, and the @@ header's line count is wrong
    // besides. Big enough that the strip would have saved ~5%.
    const context = " \n".repeat(40);
    const raw = `diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1,44 +1,44 @@\n${context}-old line here\n+new line here\n`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe(raw);
    expect(r.bytesPruned).toBe(r.bytesRaw);
  });

  it("leaves a bare hunk header patch alone even without the `diff --git` line", () => {
    const raw = `@@ -1,42 +1,42 @@\n${" \n".repeat(40)}-a\n+b\n`;
    const r = pruneContent([{ type: "text", text: raw }]);
    expect(r.content[0].text).toBe(raw);
  });

  it("does not collapse blank runs or strip inside a fenced code block", () => {
    const fence = "```py\ndef a():\n    return 1   \n\n\n\n\ndef b():\n    return 2\n```";
    // Single trailing space, not two: inside a fenced (therefore Markdown)
    // document a two-space ending IS a hard break and would be kept, which
    // would make this case prove nothing about the fence.
    const prose = `${"prose line with trailing junk \n".repeat(20)}`;
    const raw = `${prose}\n${fence}\nafter   \n`;
    const r = pruneContent([{ type: "text", text: raw }]);
    const out = r.content[0].text;
    // Fence body verbatim: the blank run and the trailing spaces survive.
    expect(out).toContain("    return 1   \n\n\n\n\ndef b():");
    // Prose outside it still prunes, so this is not a whole-text bail.
    expect(out).toContain("prose line with trailing junk\n");
    expect(out).toContain("after\n");
    expect(r.bytesPruned).toBeLessThan(r.bytesRaw);
  });

  it("treats an unclosed fence as fencing the rest of the document", () => {
    const raw = `# Title\n\n${"pad line\n".repeat(30)}\`\`\`\nkept   \n\n\n\nkept too   \n`;
    const out = pruneContent([{ type: "text", text: raw }]).content[0].text;
    expect(out).toContain("kept   \n\n\n\nkept too   \n");
  });

  it("keeps Markdown hard line breaks when the text carries Markdown structure", () => {
    // A heading is the structural signal. The hard-break lines keep their
    // two trailing spaces; tabs and single trailing spaces still prune, and
    // so does a two-space line followed by a BLANK one.
    const raw = `# Notes\n\n${"filler with a tab\t\n".repeat(30)}first half  \nsecond half  \nplain\ntrailing one \nbefore blank  \n\ndone\n`;
    const out = pruneContent([{ type: "text", text: raw }]).content[0].text;
    expect(out).toContain("first half  \nsecond half  \nplain\n");
    expect(out).toContain("trailing one\n");
    expect(out).toContain("before blank\n\ndone");
    expect(out).not.toContain("filler with a tab\t");
  });

  it("still strips a two-space ending in text with no Markdown signal", () => {
    // The deliberate limit: "line one  " in a log is trailing junk, and the
    // module's primary text rule stays on for it. Pinned so a future widening
    // of the hard-break rule to ALL text is a visible decision.
    const raw = `${"log line  \n".repeat(30)}tail  \nend\n`;
    const out = pruneContent([{ type: "text", text: raw }]).content[0].text;
    expect(out).toContain("log line\n");
    expect(out).toContain("tail\nend");
  });
});

// Same footgun as resolveArgs in exec-engine.ts: JSON.parse yields
// "__proto__" as an OWN property, but rebuilding the tree with `out[k] = v`
// hits Object.prototype's setter instead of creating an own key, so the
// field an upstream server actually returned disappears from the pruned
// result handed back to the model.
describe("pruneJson __proto__ handling", () => {
  const originalEnv = process.env.YAW_MCP_PRUNE_RESPONSES;
  beforeEach(() => {
    delete process.env.YAW_MCP_PRUNE_RESPONSES;
  });
  afterEach(() => {
    if (originalEnv === undefined) delete process.env.YAW_MCP_PRUNE_RESPONSES;
    else process.env.YAW_MCP_PRUNE_RESPONSES = originalEnv;
  });

  it("keeps a __proto__ key that survives pruning", () => {
    // Padding nulls make the prune clear MIN_SAVINGS_RATIO so the result is
    // actually applied rather than falling back to the original content.
    const source = JSON.parse('{"__proto__": {"nested": "data"}, "keep": "value"}');
    for (let i = 0; i < 40; i++) source[`empty${i}`] = null;
    const result = pruneContent([{ type: "text", text: JSON.stringify(source) }]);
    const out = JSON.parse((result.content[0] as { text: string }).text);

    expect(result.bytesPruned).toBeLessThan(result.bytesRaw);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(out.keep).toBe("value");
    expect(JSON.parse(JSON.stringify(out))).toEqual(JSON.parse('{"__proto__": {"nested": "data"}, "keep": "value"}'));
  });

  it("never pollutes Object.prototype while pruning", () => {
    const source = JSON.parse('{"__proto__": {"polluted": true}, "keep": "value"}');
    for (let i = 0; i < 40; i++) source[`empty${i}`] = null;
    pruneContent([{ type: "text", text: JSON.stringify(source) }]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
