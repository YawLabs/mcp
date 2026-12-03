import { describe, expect, it } from "vitest";
import {
  debom,
  editJsoncEntry,
  parseJsonc,
  removeJsoncEntry,
  stripJsoncComments,
  stripTrailingCommas,
} from "../jsonc.js";

// Built from the code point, and used by every fixture below: a typed escape
// is one backslash level away from being a real control byte in this file, and
// a literal U+FEFF is invisible -- an editor that strips it leaves the BOM
// tests passing with no BOM in their input.
const BOM = String.fromCharCode(0xfeff);

describe("debom", () => {
  it("strips exactly one leading U+FEFF and nothing else", () => {
    expect(debom(`${BOM}{"a":1}`)).toBe('{"a":1}');
    // A second BOM survives: the TOML adapter refuses a doubled BOM by
    // finding it at the head of the stripped text.
    expect(debom(`${BOM}${BOM}x`)).toBe(`${BOM}x`);
    expect(debom(BOM)).toBe("");
  });

  it("returns a BOM-less string unchanged, including an interior U+FEFF", () => {
    expect(debom("")).toBe("");
    expect(debom('{"a":1}')).toBe('{"a":1}');
    expect(debom(`a${BOM}b`)).toBe(`a${BOM}b`);
  });
});

describe("stripJsoncComments", () => {
  it("leaves plain JSON untouched", () => {
    const src = '{"a":1,"b":"c"}';
    expect(stripJsoncComments(src)).toBe(src);
  });

  it("strips // line comments", () => {
    const src = '{\n  "a": 1 // inline\n}';
    expect(parseJsonc(src)).toEqual({ a: 1 });
  });

  it("strips /* block */ comments", () => {
    const src = '{ /* leading */ "a": 1 /* trailing */ }';
    expect(parseJsonc(src)).toEqual({ a: 1 });
  });

  it("strips multi-line block comments", () => {
    const src = '{\n/*\n  multi\n  line\n*/\n"a": 1\n}';
    expect(parseJsonc(src)).toEqual({ a: 1 });
  });

  it("preserves newlines inside block comments so line numbers in parse errors stay accurate", () => {
    const src = "/*\n\n\n*/\n{not valid json}";
    const stripped = stripJsoncComments(src);
    // Block comment is now whitespace, but the four newlines survive.
    expect((stripped.match(/\n/g) ?? []).length).toBe(4);
  });

  it("preserves // inside strings", () => {
    const src = '{"url": "https://yaw.sh/mcp"}';
    expect(parseJsonc(src)).toEqual({ url: "https://yaw.sh/mcp" });
  });

  it("preserves /* inside strings", () => {
    const src = '{"s": "a /* b */ c"}';
    expect(parseJsonc(src)).toEqual({ s: "a /* b */ c" });
  });

  it("honors escaped quote inside string so //-after-escape is not scanned as a comment", () => {
    // String: `he said "hi //"`. After that closes, // is a real comment.
    const src = '{"msg": "he said \\"hi //\\"" // real comment\n}';
    expect(parseJsonc(src)).toEqual({ msg: 'he said "hi //"' });
  });

  it("does not treat an apostrophe as a string delimiter: JSON has none", () => {
    // `'` used to open a "string" in both strippers, so a stray apostrophe
    // put the rest of the file inside one and let a real `//` comment through
    // to JSON.parse. Outside a `"` string it is just a byte, and the `//`
    // after it is a comment.
    expect(stripJsoncComments("{'s': 'a // b'}")).toBe("{'s': 'a ");
    expect(stripTrailingCommas("{'s': 1,}")).toBe("{'s': 1 }");
    // Inside a real string it is content, and so is the `//` beside it.
    const src = '{"s": "it\'s // not a comment"} // but this is\n';
    expect(parseJsonc(src)).toEqual({ s: "it's // not a comment" });
  });

  it("handles token on same line as // comment", () => {
    const src = '{"token": "mcp_pat_abc" // my token\n}';
    expect(parseJsonc(src)).toEqual({ token: "mcp_pat_abc" });
  });

  it("is robust to a /* that never closes — swallows to EOF rather than throwing mid-strip", () => {
    const src = '{"a": 1} /* unclosed';
    // Stripping succeeds; JSON.parse sees just `{"a": 1}` and returns ok.
    expect(parseJsonc(src)).toEqual({ a: 1 });
  });

  it("parseJsonc still throws SyntaxError on invalid JSON (not silently empty)", () => {
    expect(() => parseJsonc("{ not valid }")).toThrow(SyntaxError);
  });

  it("parseJsonc strips a leading UTF-8 BOM (Notepad-saved configs)", () => {
    const src = `${BOM}${JSON.stringify({ a: 1 })}`;
    expect(parseJsonc(src)).toEqual({ a: 1 });
  });

  it("parseJsonc strips BOM before processing comments", () => {
    const src = `${BOM}// header\n{"a": 1}`;
    expect(parseJsonc(src)).toEqual({ a: 1 });
  });
});

describe("stripTrailingCommas", () => {
  it("strips trailing comma in an object", () => {
    expect(stripTrailingCommas('{"a":1,"b":2,}')).toBe('{"a":1,"b":2 }');
  });

  it("strips trailing comma in an array", () => {
    expect(stripTrailingCommas("[1,2,3,]")).toBe("[1,2,3 ]");
  });

  it("strips trailing comma with whitespace before closing brace", () => {
    expect(stripTrailingCommas('{"a":1,  }')).toBe('{"a":1   }');
  });

  it("does not touch non-trailing commas", () => {
    expect(stripTrailingCommas('{"a":1,"b":2}')).toBe('{"a":1,"b":2}');
  });

  it("does not touch commas inside strings", () => {
    expect(stripTrailingCommas('{"a":"foo,}"}')).toBe('{"a":"foo,}"}');
  });

  it("does not close a string on an escaped quote, so a comma inside it is not treated as trailing", () => {
    // stripTrailingCommas carries its OWN copy of the backslash-escape branch
    // (it does not reuse stripJsoncComments'), and nothing exercised it. Value
    // here is the four characters `x",}` -- if the escape branch is dropped,
    // the \" closes the string early, the comma reads as trailing, and this
    // legitimate config is rewritten into `{"a":"x\" }"}`, a parse error.
    const src = '{"a":"x\\",}"}';
    expect(stripTrailingCommas(src)).toBe(src);
    expect(parseJsonc(src)).toEqual({ a: 'x",}' });
  });
});

describe("editJsoncEntry", () => {
  it("round-trips a JSONC file preserving comments", () => {
    const src = '// top-level comment\n{\n  "a": 1, // inline\n  "b": 2\n}';
    const result = editJsoncEntry(src, [], "b", 99);
    // Comment must survive
    expect(result).toContain("// top-level comment");
    expect(result).toContain("// inline");
    // Value must be updated
    const parsed = parseJsonc(result);
    expect((parsed as Record<string, unknown>).b).toBe(99);
    expect((parsed as Record<string, unknown>).a).toBe(1);
  });

  it("handles BOM-prefixed input without throwing", () => {
    // Notepad on Windows writes a UTF-8 BOM before the first char.
    const src = `${BOM}{"x": 1}`;
    const result = editJsoncEntry(src, [], "x", 42);
    const parsed = parseJsonc(result);
    expect((parsed as Record<string, unknown>).x).toBe(42);
  });
});

describe("removeJsoncEntry", () => {
  it("returns the input BYTE for byte when the path does not exist, BOM included", () => {
    // The no-op contract is detected by callers via `next !== raw` (try-cmd's
    // cleanup and doctor's GC both do). Returning the de-BOM'd copy made a
    // no-op look like a change on any Notepad-saved config: the caller wrote
    // the file back and printed "Removed <entry>" having removed nothing,
    // silently stripping the BOM.
    const src = `${BOM}{\n  "mcpServers": { "keep": 1 }\n}`;
    const result = removeJsoncEntry(src, ["mcpServers"], "absent");
    expect(result).toBe(src);
    expect(result.charCodeAt(0)).toBe(0xfeff);
  });

  it("removes the specified key while preserving other content", () => {
    const src = '// header\n{\n  "keep": "yes",\n  "remove": "gone"\n}';
    const result = removeJsoncEntry(src, [], "remove");
    // The header comment and the kept key must survive
    expect(result).toContain("// header");
    const parsed = parseJsonc(result);
    expect((parsed as Record<string, unknown>).keep).toBe("yes");
    expect((parsed as Record<string, unknown>).remove).toBeUndefined();
  });

  it("drops the BOM on a REAL removal -- the byte-for-byte promise covers the no-op path only", () => {
    // Pinning the asymmetry rather than fixing it: jsonc-parser's edit offsets
    // are computed against the de-BOM'd text, so a genuine removal returns a
    // string starting at `{`. Harmless where the no-op case was not -- the
    // caller asked for this change and is writing the file back regardless --
    // but it is silent, so a caller that must keep a Notepad-saved BOM has to
    // re-prepend it. This test is what makes that visible.
    const src = `${BOM}{\n  "keep": "yes",\n  "remove": "gone"\n}`;
    const result = removeJsoncEntry(src, [], "remove");
    expect(result).not.toBe(src);
    expect(result.charCodeAt(0)).not.toBe(0xfeff);
    expect((parseJsonc(result) as Record<string, unknown>).keep).toBe("yes");
  });
});

describe("editJsoncEntry / removeJsoncEntry — empty entryName guard", () => {
  // The guard used to fire only when containerPath was ALSO empty, and its
  // message ("must specify at least one path segment") described a condition
  // it never actually checked: [...containerPath, entryName] always has at
  // least one segment. What it means to reject is an empty KEY, at any depth
  // -- `(["a"], "")` previously wrote a literal `"": value` into the config.
  it("rejects an empty entryName at the root", () => {
    expect(() => editJsoncEntry('{"a":1}', [], "", 2)).toThrow(/non-empty key/);
    expect(() => removeJsoncEntry('{"a":1}', [], "")).toThrow(/non-empty key/);
  });

  it("rejects an empty entryName nested under a container path too", () => {
    expect(() => editJsoncEntry('{"a":{}}', ["a"], "", 2)).toThrow(/non-empty key/);
    expect(() => removeJsoncEntry('{"a":{}}', ["a"], "")).toThrow(/non-empty key/);
  });
});

describe("parseJsonc trailing comma integration", () => {
  it("parses object with trailing comma", () => {
    expect(parseJsonc('{"a":1,"b":2,}')).toEqual({ a: 1, b: 2 });
  });

  it("parses array with trailing comma", () => {
    expect(parseJsonc("[1,2,3,]")).toEqual([1, 2, 3]);
  });

  it("parses nested trailing commas", () => {
    expect(parseJsonc('{"a":{"b":1,},"c":[1,2,],}')).toEqual({ a: { b: 1 }, c: [1, 2] });
  });

  it("parses trailing comma combined with line comments", () => {
    expect(parseJsonc('{\n  "a": 1, // comment\n  "b": 2,\n}')).toEqual({ a: 1, b: 2 });
  });
});
