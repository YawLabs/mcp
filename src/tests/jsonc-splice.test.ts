// Byte-exact pins for the comment-preserving splice in jsonc.ts.
//
// Every expectation here is a whole file, compared with toBe: the bug these
// guard against was never a wrong VALUE (the parsed result was always right)
// but wrong BYTES next to the edit -- a neighbouring entry re-rendered in
// another indent step, its `// comment` moved onto the new entry, or deleted
// outright on removal. A parse-and-compare assertion passes on all of that.

import { describe, expect, it } from "vitest";
import {
  addJsoncArrayElement,
  duplicateJsoncKeyOnPath,
  editJsoncEntry,
  editJsoncPath,
  parseJsonc,
  removeJsoncArrayElements,
  removeJsoncEntry,
} from "../jsonc.js";

const lf = (...lines: string[]): string => lines.join("\n");
const crlf = (...lines: string[]): string => lines.join("\r\n");

/** A UTF-8 BOM (U+FEFF) as text, spelled out rather than pasted into the file
 *  so the source itself stays plain ASCII. */
const BOM = String.fromCharCode(0xfeff);

const ENTRY = { command: "npx", args: ["-y", "@yawlabs/mcp"] };

/** The cursor repro: a 4-space file whose only server is written on one line
 *  with a trailing `// comment`. */
const CURSOR_4SPACE = lf(
  "{",
  '    "mcpServers": {',
  '        "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] } // fs server',
  "    }",
  "}",
  "",
);

const TAB_FILE = lf("{", '\t"mcpServers": {', '\t\t"a": { "command": "x" } // c', "\t}", "}", "");

const CRLF_FILE = crlf("{", '  "mcpServers": {', '    "a": 1 // c', "  }", "}", "");

const TRAILING_COMMA = lf("{", '  "mcpServers": {', '    "a": 1, // c', "  }", "}", "");

const NESTED_LOCAL = lf(
  "{",
  '  "projects": {',
  '    "/work/app": {',
  '      "allowedTools": [], // mine',
  '      "mcpServers": {',
  '        "db": { "command": "pg" } // local db',
  "      }",
  "    }",
  "  }",
  "}",
  "",
);

describe("editJsoncEntry -- insert leaves the previous entry's bytes alone", () => {
  it("cursor repro: sibling line gains only its separator comma; new entry below the comment, 4-space step", () => {
    expect(editJsoncEntry(CURSOR_4SPACE, ["mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '    "mcpServers": {',
        '        "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem"] }, // fs server',
        '        "mcp": {',
        '            "command": "npx",',
        '            "args": [',
        '                "-y",',
        '                "@yawlabs/mcp"',
        "            ]",
        "        }",
        "    }",
        "}",
        "",
      ),
    );
  });

  it("tab-indented file: the new entry is tab-indented", () => {
    expect(editJsoncEntry(TAB_FILE, ["mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '\t"mcpServers": {',
        '\t\t"a": { "command": "x" }, // c',
        '\t\t"mcp": {',
        '\t\t\t"command": "npx",',
        '\t\t\t"args": [',
        '\t\t\t\t"-y",',
        '\t\t\t\t"@yawlabs/mcp"',
        "\t\t\t]",
        "\t\t}",
        "\t}",
        "}",
        "",
      ),
    );
  });

  it("CRLF file: every new line ends in CRLF", () => {
    const out = editJsoncEntry(CRLF_FILE, ["mcpServers"], "mcp", ENTRY);
    expect(out).toBe(
      crlf(
        "{",
        '  "mcpServers": {',
        '    "a": 1, // c',
        '    "mcp": {',
        '      "command": "npx",',
        '      "args": [',
        '        "-y",',
        '        "@yawlabs/mcp"',
        "      ]",
        "    }",
        "  }",
        "}",
        "",
      ),
    );
    expect(out.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });

  it("trailing comma + end-of-line comment: the comment stays put and the new entry copies the trailing comma", () => {
    expect(editJsoncEntry(TRAILING_COMMA, ["mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '  "mcpServers": {',
        '    "a": 1, // c',
        '    "mcp": {',
        '      "command": "npx",',
        '      "args": [',
        '        "-y",',
        '        "@yawlabs/mcp"',
        "      ]",
        "    },",
        "  }",
        "}",
        "",
      ),
    );
  });

  it("steps over a trailing /* block */ comment the same way", () => {
    expect(editJsoncEntry(lf("{", '  "s": {', '    "a": 1 /* c */', "  }", "}", ""), ["s"], "mcp", 2)).toBe(
      lf("{", '  "s": {', '    "a": 1, /* c */', '    "mcp": 2', "  }", "}", ""),
    );
  });

  it("nested containerPath (claude-code local scope): indents at the nested depth, siblings untouched", () => {
    expect(editJsoncEntry(NESTED_LOCAL, ["projects", "/work/app", "mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '  "projects": {',
        '    "/work/app": {',
        '      "allowedTools": [], // mine',
        '      "mcpServers": {',
        '        "db": { "command": "pg" }, // local db',
        '        "mcp": {',
        '          "command": "npx",',
        '          "args": [',
        '            "-y",',
        '            "@yawlabs/mcp"',
        "          ]",
        "        }",
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ),
    );
  });

  it("creates missing containers as one new member, after the last sibling's comment", () => {
    expect(editJsoncEntry(lf("{", '  "a": 1 // c', "}", ""), ["mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '  "a": 1, // c',
        '  "mcpServers": {',
        '    "mcp": {',
        '      "command": "npx",',
        '      "args": [',
        '        "-y",',
        '        "@yawlabs/mcp"',
        "      ]",
        "    }",
        "  }",
        "}",
        "",
      ),
    );
  });

  it("creates two missing levels (projects[<dir>].mcpServers) beside an existing project", () => {
    const src = lf("{", '  "projects": {', '    "/other": {} // keep', "  }", "}", "");
    expect(editJsoncEntry(src, ["projects", "/work/app", "mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '  "projects": {',
        '    "/other": {}, // keep',
        '    "/work/app": {',
        '      "mcpServers": {',
        '        "mcp": {',
        '          "command": "npx",',
        '          "args": [',
        '            "-y",',
        '            "@yawlabs/mcp"',
        "          ]",
        "        }",
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ),
    );
  });

  it("opens an empty {} in a multi-line file onto lines of its own", () => {
    expect(editJsoncEntry(lf("{", '  "mcpServers": {}', "}", ""), ["mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '  "mcpServers": {',
        '    "mcp": {',
        '      "command": "npx",',
        '      "args": [',
        '        "-y",',
        '        "@yawlabs/mcp"',
        "      ]",
        "    }",
        "  }",
        "}",
        "",
      ),
    );
  });

  it("an empty container whose `{` carries a comment keeps it; the entry goes on the next line", () => {
    const src = lf("{", '  "mcpServers": { // none yet', "  }", "}", "");
    expect(editJsoncEntry(src, ["mcpServers"], "mcp", 1)).toBe(
      lf("{", '  "mcpServers": { // none yet', '    "mcp": 1', "  }", "}", ""),
    );
  });

  it("a one-line container stays on one line: compact value, the container's own spacing", () => {
    const src = lf("{", '  "mcpServers": { "a": { "command": "x" } }', "}", "");
    expect(editJsoncEntry(src, ["mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '  "mcpServers": { "a": { "command": "x" }, "mcp": {"command":"npx","args":["-y","@yawlabs/mcp"]} }',
        "}",
        "",
      ),
    );
  });

  it("copies the container's own member step when it differs from the file's shallowest indent", () => {
    // Top level at 2 spaces, this container's members 4 deeper than its line:
    // the new value's step comes from the members, not from the file.
    const src = lf("{", '  "mcpServers": {', '      "a": 1', "  }", "}", "");
    expect(editJsoncEntry(src, ["mcpServers"], "mcp", ENTRY)).toBe(
      lf(
        "{",
        '  "mcpServers": {',
        '      "a": 1,',
        '      "mcp": {',
        '          "command": "npx",',
        '          "args": [',
        '              "-y",',
        '              "@yawlabs/mcp"',
        "          ]",
        "      }",
        "  }",
        "}",
        "",
      ),
    );
  });

  it("a minified document stays minified, into a non-empty and an empty container alike", () => {
    expect(editJsoncEntry('{"mcpServers":{"a":1}}', ["mcpServers"], "mcp", ENTRY)).toBe(
      '{"mcpServers":{"a":1,"mcp":{"command":"npx","args":["-y","@yawlabs/mcp"]}}}',
    );
    expect(editJsoncEntry('{"mcpServers":{}}', ["mcpServers"], "mcp", ENTRY)).toBe(
      '{"mcpServers":{"mcp":{"command":"npx","args":["-y","@yawlabs/mcp"]}}}',
    );
  });
});

describe("editJsoncEntry -- replacing a value", () => {
  it("re-renders only the value, in the file's step, and keeps the comment after it (permissions.allow)", () => {
    const src = lf(
      "{",
      '    "permissions": {',
      '        "allow": ["a"], // mine',
      '        "deny": []',
      "    }",
      "}",
      "",
    );
    expect(editJsoncEntry(src, ["permissions"], "allow", ["a", "b"])).toBe(
      lf(
        "{",
        '    "permissions": {',
        '        "allow": [',
        '            "a",',
        '            "b"',
        "        ], // mine",
        '        "deny": []',
        "    }",
        "}",
        "",
      ),
    );
  });

  it("a value in a one-line container is replaced compact, on that line (claude-code permissions)", () => {
    const src = lf("{", '  "permissions": { "allow": ["Bash(ls)"] } // mine', "}", "");
    expect(editJsoncEntry(src, ["permissions"], "allow", ["Bash(ls)", "mcp__mcp__*"])).toBe(
      lf("{", '  "permissions": { "allow": ["Bash(ls)","mcp__mcp__*"] } // mine', "}", ""),
    );
  });

  it("keeps CRLF inside the replaced value", () => {
    const src = crlf("{", '  "p": {', '    "allow": ["a"]', "  }", "}", "");
    expect(editJsoncEntry(src, ["p"], "allow", ["a", "b"])).toBe(
      crlf("{", '  "p": {', '    "allow": [', '      "a",', '      "b"', "    ]", "  }", "}", ""),
    );
  });

  it("refuses a value JSON cannot represent instead of writing `undefined` into the file", () => {
    expect(() => editJsoncEntry(lf("{", '  "a": 1', "}", ""), [], "f", () => 1)).toThrow(
      /cannot write a function value as JSON/,
    );
  });
});

describe("removeJsoncEntry -- removal takes the entry's own lines and nothing of its neighbours", () => {
  it("gemini repro: middle entry goes; the comments on the lines around it stay", () => {
    const src = lf(
      "{",
      '  "mcpServers": {',
      '    "filesystem": { "command": "x" }, // keep me',
      '    "mcp": { "command": "npx" },',
      '    "other": { "command": "y" } /* tail */',
      "  }",
      "}",
      "",
    );
    expect(removeJsoncEntry(src, ["mcpServers"], "mcp")).toBe(
      lf(
        "{",
        '  "mcpServers": {',
        '    "filesystem": { "command": "x" }, // keep me',
        '    "other": { "command": "y" } /* tail */',
        "  }",
        "}",
        "",
      ),
    );
  });

  it("last entry: the previous entry loses its separator comma and keeps its comment", () => {
    const src = lf(
      "{",
      '  "mcpServers": {',
      '    "filesystem": { "command": "x" }, // keep me',
      '    "mcp": { "command": "npx" }',
      "  }",
      "}",
      "",
    );
    expect(removeJsoncEntry(src, ["mcpServers"], "mcp")).toBe(
      lf("{", '  "mcpServers": {', '    "filesystem": { "command": "x" } // keep me', "  }", "}", ""),
    );
  });

  it("first entry: its own comment goes with it, the next entry's stays", () => {
    const src = lf(
      "{",
      '  "mcpServers": {',
      '    "mcp": { "command": "npx" }, // ours',
      '    "other": 1 // theirs',
      "  }",
      "}",
      "",
    );
    expect(removeJsoncEntry(src, ["mcpServers"], "mcp")).toBe(
      lf("{", '  "mcpServers": {', '    "other": 1 // theirs', "  }", "}", ""),
    );
  });

  it("legacy-trim shape: a multi-line entry between two commented siblings", () => {
    const src = lf(
      "{",
      '  "mcpServers": {',
      '    "a": 1, // first',
      '    "yaw-mcp": {',
      '      "command": "npx",',
      '      "args": ["-y", "@yawlabs/mcp"]',
      "    }, // legacy",
      '    "b": 2 /* last */',
      "  }",
      "}",
      "",
    );
    expect(removeJsoncEntry(src, ["mcpServers"], "yaw-mcp")).toBe(
      lf("{", '  "mcpServers": {', '    "a": 1, // first', '    "b": 2 /* last */', "  }", "}", ""),
    );
  });

  it("last entry in a trailing-comma file: the previous entry's comma stays (the file uses them)", () => {
    const src = lf("{", '  "s": {', '    "a": 1, // c', '    "mcp": 2,', "  }", "}", "");
    expect(removeJsoncEntry(src, ["s"], "mcp")).toBe(lf("{", '  "s": {', '    "a": 1, // c', "  }", "}", ""));
  });

  it("only entry: its line goes and the braces stay where they were", () => {
    const src = lf("{", '  "mcpServers": {', '    "mcp": 1', "  }", "}", "");
    expect(removeJsoncEntry(src, ["mcpServers"], "mcp")).toBe(lf("{", '  "mcpServers": {', "  }", "}", ""));
  });

  it("CRLF: the removed line takes its CRLF with it", () => {
    const src = crlf("{", '  "s": {', '    "a": 1, // c', '    "mcp": 2', "  }", "}", "");
    expect(removeJsoncEntry(src, ["s"], "mcp")).toBe(crlf("{", '  "s": {', '    "a": 1 // c', "  }", "}", ""));
  });

  it("one-line containers: first, last and only entry", () => {
    expect(removeJsoncEntry('{ "a": 1, "mcp": 2 }', [], "mcp")).toBe('{ "a": 1 }');
    expect(removeJsoncEntry('{ "mcp": 2, "a": 1 }', [], "mcp")).toBe('{ "a": 1 }');
    expect(removeJsoncEntry('{ "mcp": 2 }', [], "mcp")).toBe("{}");
    expect(removeJsoncEntry('{"mcpServers":{"mcp":2}}', ["mcpServers"], "mcp")).toBe('{"mcpServers":{}}');
  });

  it("comma-first style: never strands a comma", () => {
    const src = lf("{", '  "s": {', '    "a": 1', '    , "mcp": 2', '    , "b": 3', "  }", "}", "");
    const out = removeJsoncEntry(src, ["s"], "mcp");
    expect(out).toBe(lf("{", '  "s": {', '    "a": 1', '    , "b": 3', "  }", "}", ""));
    expect(JSON.parse(out)).toEqual({ s: { a: 1, b: 3 } });
  });

  it("comma-first style, FIRST member: its separator is on the next line, so the member and that comma go", () => {
    const src = lf("{", '  "s": {', '    "mcp": 2', '    , "a": 1', '    , "b": 3', "  }", "}", "");
    const out = removeJsoncEntry(src, ["s"], "mcp");
    expect(out).toBe(lf("{", '  "s": {', '    "a": 1', '    , "b": 3', "  }", "}", ""));
    expect(JSON.parse(out)).toEqual({ s: { a: 1, b: 3 } });
  });

  it("comma-first style, FIRST member with a comment before its separator: the comment goes with it", () => {
    const src = lf("{", '  "s": {', '    "mcp": 2 // ours', '    , "a": 1', "  }", "}", "");
    const out = removeJsoncEntry(src, ["s"], "mcp");
    expect(out).toBe(lf("{", '  "s": {', '    "a": 1', "  }", "}", ""));
    expect(JSON.parse(out)).toEqual({ s: { a: 1 } });
  });
});

describe("install then uninstall restores the original file byte for byte", () => {
  const cases: Array<[string, string, string[]]> = [
    ["4-space + one-line sibling + // comment", CURSOR_4SPACE, ["mcpServers"]],
    ["tab-indented", TAB_FILE, ["mcpServers"]],
    ["CRLF", CRLF_FILE, ["mcpServers"]],
    ["trailing comma + comment", TRAILING_COMMA, ["mcpServers"]],
    ["nested claude-code local container", NESTED_LOCAL, ["projects", "/work/app", "mcpServers"]],
  ];
  for (const [name, src, path] of cases) {
    it(name, () => {
      const installed = editJsoncEntry(src, path, "mcp", ENTRY);
      expect(installed).not.toBe(src);
      expect(removeJsoncEntry(installed, path, "mcp")).toBe(src);
    });
  }
});

describe("editJsoncPath -- the bundles.json splice (yaw-mcp set)", () => {
  const BUNDLES = lf(
    "{",
    '  "servers": [',
    "    {",
    '      "namespace": "gh", // hub',
    '      "env": {',
    '        "A": "1" // first',
    "      }",
    "    }",
    "  ]",
    "}",
    "",
  );
  const WITH_B = lf(
    "{",
    '  "servers": [',
    "    {",
    '      "namespace": "gh", // hub',
    '      "env": {',
    '        "A": "1", // first',
    '        "B": "2"',
    "      }",
    "    }",
    "  ]",
    "}",
    "",
  );

  it("adding an env key keeps the previous key's comment on the previous key", () => {
    expect(editJsoncPath(BUNDLES, ["servers", 0, "env", "B"], "2")).toBe(WITH_B);
  });

  it("clearing that key again restores the file exactly", () => {
    expect(editJsoncPath(WITH_B, ["servers", 0, "env", "B"], undefined)).toBe(BUNDLES);
  });

  it("setting a scalar inside a one-line server object touches only the value", () => {
    const src = lf("{", '  "servers": [', '    { "namespace": "gh", "isActive": true } // on', "  ]", "}", "");
    expect(editJsoncPath(src, ["servers", 0, "isActive"], false)).toBe(
      lf("{", '  "servers": [', '    { "namespace": "gh", "isActive": false } // on', "  ]", "}", ""),
    );
  });

  it("replacing an existing array element touches only that element", () => {
    expect(editJsoncPath(lf("{", '  "xs": [1, 2] // two', "}", ""), ["xs", 1], 3)).toBe(
      lf("{", '  "xs": [1, 3] // two', "}", ""),
    );
  });
});

describe("a BOM-prefixed bundles.json through the three writers", () => {
  // `debom` is called at the top of editJsoncPath, addJsoncArrayElement and
  // removeJsoncArrayElements -- the same strip parseJsonc and the reading
  // helpers already pin. Measured: all three edit and return the debommed
  // text, so the BOM is dropped by an edit and KEPT byte for byte on a no-op
  // (`return src`), which is the contract each doc states. parseJsonc strips a
  // BOM itself, so comparing its value is the check that the edit reached the
  // content rather than dying on the prefix.
  it("editJsoncPath debomms: setting a scalar in a BOM-prefixed document lands", () => {
    const src = `${BOM}{"servers":[{"isActive":true}]}`;
    const out = editJsoncPath(src, ["servers", 0, "isActive"], false);
    expect(parseJsonc(out)).toEqual({ servers: [{ isActive: false }] });
    // Not a silent no-op: the bytes really changed and `true` is gone.
    expect(out).not.toBe(src);
    expect(out).toContain('"isActive":false');
  });

  it("addJsoncArrayElement debomms: appending to a BOM-prefixed allow list lands", () => {
    const src = `${BOM}{"permissions":{"allow":["x"]}}`;
    const out = addJsoncArrayElement(src, ["permissions", "allow"], "y");
    expect(parseJsonc(out)).toEqual({ permissions: { allow: ["x", "y"] } });
    expect(out).not.toBe(src);
    // The element already there is still a no-op on the same BOM-prefixed
    // input, and a no-op returns the input byte for byte, BOM included.
    expect(addJsoncArrayElement(src, ["permissions", "allow"], "x")).toBe(src);
  });

  it("removeJsoncArrayElements debomms: removing from a BOM-prefixed allow list lands", () => {
    const src = `${BOM}{"permissions":{"allow":["x","y"]}}`;
    const out = removeJsoncArrayElements(src, ["permissions", "allow"], (v) => v === "x");
    expect(parseJsonc(out)).toEqual({ permissions: { allow: ["y"] } });
    expect(out).not.toBe(src);
    expect(removeJsoncArrayElements(src, ["permissions", "allow"], (v) => v === "z")).toBe(src);
  });
});

describe("shapes left to jsonc-parser keep its behaviour and its messages", () => {
  it("a container key holding a non-object throws jsonc-parser's own message (install-cmd names the key first)", () => {
    expect(() => editJsoncEntry(lf("{", '  "mcpServers": null', "}", ""), ["mcpServers"], "mcp", ENTRY)).toThrow(
      "Can not add index to parent of type null",
    );
  });

  it("deleting under a container that does not exist throws (try-cmd walks the path first)", () => {
    expect(() => removeJsoncEntry(lf("{", '  "a": 1', "}", ""), ["mcpServers"], "mcp")).toThrow(
      "Can not delete in empty document",
    );
  });

  it("an empty document still gets a fresh object", () => {
    expect(parseJsonc(editJsoncEntry("", ["mcpServers"], "mcp", ENTRY))).toEqual({ mcpServers: { mcp: ENTRY } });
  });
});

// The two ARRAY helpers, tested DIRECTLY rather than only through
// claude-code-settings.ts's permissions patch.
//
// That one caller passes strings, so every non-scalar path below is
// unreachable from it today -- and `mergePermissionsAllow`'s own doc
// anticipates "an object rule, a nested array" in that list, so the shapes are
// documented as supported and have to be true. They were not: both helpers
// read `Node.value`, which jsonc-parser populates only for a SCALAR, so an
// object element compared as `undefined` -- the dedupe appended a duplicate
// instead of returning the input, and a predicate got `undefined` to decide
// on.
describe("addJsoncArrayElement / removeJsoncArrayElements over non-scalar elements", () => {
  const OBJECT_LIST = lf("{", '  "rules": [', '    { "tool": "Bash" }, // shell', '    "Read(*)"', "  ]", "}", "");

  it("treats an OBJECT element already in the list as a byte-for-byte no-op", () => {
    // The `Node.value` bug: this appended a second copy of the same object.
    expect(addJsoncArrayElement(OBJECT_LIST, ["rules"], { tool: "Bash" })).toBe(OBJECT_LIST);
  });

  it("treats a nested ARRAY element already in the list as a no-op too", () => {
    const nested = lf("{", '  "rules": [', "    [1, 2] // pair", "  ]", "}", "");
    expect(addJsoncArrayElement(nested, ["rules"], [1, 2])).toBe(nested);
  });

  it("appends an object that differs, keeping the comment on the element beside it", () => {
    // The new element is rendered at the file's own indent step, one key per
    // line -- jsonc-parser's own formatting for a fresh member, which is what
    // every other splice in this file produces too.
    expect(addJsoncArrayElement(OBJECT_LIST, ["rules"], { tool: "Write" })).toBe(
      lf(
        "{",
        '  "rules": [',
        '    { "tool": "Bash" }, // shell',
        '    "Read(*)",',
        "    {",
        '      "tool": "Write"',
        "    }",
        "  ]",
        "}",
        "",
      ),
    );
  });

  it("compares by stringify, so a re-ordered object is a DIFFERENT element", () => {
    // Stated rather than fixed: an order-insensitive compare would need a
    // canonicaliser, and the one caller writes strings. The contract is what
    // the doc says it is.
    const one = lf("{", '  "rules": [', '    { "a": 1, "b": 2 }', "  ]", "}", "");
    expect(addJsoncArrayElement(one, ["rules"], { b: 2, a: 1 })).not.toBe(one);
    expect(addJsoncArrayElement(one, ["rules"], { a: 1, b: 2 })).toBe(one);
  });

  it("hands the predicate the materialised element, so an object can be removed by shape", () => {
    expect(removeJsoncArrayElements(OBJECT_LIST, ["rules"], (v) => (v as { tool?: string })?.tool === "Bash")).toBe(
      lf("{", '  "rules": [', '    "Read(*)"', "  ]", "}", ""),
    );
  });

  it("leaves the list byte for byte when the predicate matches no object", () => {
    expect(removeJsoncArrayElements(OBJECT_LIST, ["rules"], (v) => (v as { tool?: string })?.tool === "Write")).toBe(
      OBJECT_LIST,
    );
  });

  it("empties a list of objects to [] rather than deleting the key", () => {
    const only = lf("{", '  "rules": [', '    { "tool": "Bash" }', "  ],", '  "other": 1', "}", "");
    expect(removeJsoncArrayElements(only, ["rules"], () => true)).toBe(
      lf("{", '  "rules": [],', '  "other": 1', "}", ""),
    );
  });

  // The case above closes up only BLANK space between the brackets. A comment
  // sitting there is content the user wrote, and the closing-up rule at
  // jsonc.ts:882-887 tests for exactly that with `/^\s*$/` -- so an emptied
  // list keeps its comment instead of collapsing to `[]`. Both spellings of
  // the comment (on its own line, and on the element's line) land here,
  // because the removal takes the element and leaves the comment where the
  // shared block-comment stepping in `removeMember` puts it.
  it("keeps a COMMENT between the brackets when a removal empties the list", () => {
    const only = lf("{", '  "rules": [', "    /* keep me */", '    { "tool": "Bash" }', "  ]", "}", "");
    const out = removeJsoncArrayElements(only, ["rules"], () => true);
    expect(out).toBe(lf("{", '  "rules": [', "    /* keep me */", "  ]", "}", ""));
    // Valid JSON, and the list the caller asked to empty really is empty --
    // keeping the comment must not keep the element with it.
    expect(parseJsonc(out)).toEqual({ rules: [] });
  });

  it("keeps a comment written on the removed element's own line ahead of it", () => {
    const only = lf("{", '  "rules": [', '    /* keep me */ { "tool": "Bash" }', "  ]", "}", "");
    const out = removeJsoncArrayElements(only, ["rules"], () => true);
    expect(out).toBe(lf("{", '  "rules": [', "    /* keep me */", "  ]", "}", ""));
    expect(parseJsonc(out)).toEqual({ rules: [] });
  });

  it("creates the list, and the objects above it, when the path names nothing", () => {
    expect(parseJsonc(addJsoncArrayElement(lf("{}", ""), ["permissions", "allow"], "Read(*)"))).toEqual({
      permissions: { allow: ["Read(*)"] },
    });
  });

  it("refuses a path that names something which is not an array", () => {
    expect(() => addJsoncArrayElement(lf("{", '  "rules": 1', "}", ""), ["rules"], "x")).toThrow(
      "rules is a number, not an array",
    );
  });

  // parseJsonc tolerates an unterminated `/*` at end of file; parseTree flags
  // it but still builds the tree. The array is an array -- it must not be
  // reported as "a array, not an array".
  it("appends to an array in a document with a recoverable parse error", () => {
    const src = '{"permissions":{"allow":["x"]}} /* unterminated';
    const out = addJsoncArrayElement(src, ["permissions", "allow"], "y");
    expect(parseJsonc(out)).toEqual({ permissions: { allow: ["x", "y"] } });
    expect(addJsoncArrayElement(src, ["permissions", "allow"], "x")).toBe(src);
  });

  // The remove path's half of the case above: it returned `src` unchanged, so
  // a caller that read the element from `parseJsonc` reported it removed while
  // the bytes still carried it.
  it("removes from an array in a document with a recoverable parse error", () => {
    const src = '{"permissions":{"allow":["x","y"]}} /* unterminated';
    const out = removeJsoncArrayElements(src, ["permissions", "allow"], (v) => v === "x");
    expect(parseJsonc(out)).toEqual({ permissions: { allow: ["y"] } });
    expect(removeJsoncArrayElements(src, ["permissions", "allow"], (v) => v === "z")).toBe(src);
  });

  it("the parse-error fallback's whole-array write leaves the trailing junk bytes untouched", () => {
    // The fallback re-renders the array because there is no node to splice
    // from; everything OUTSIDE it -- here the unterminated `/*` the parse
    // error lives in -- must survive byte for byte, or the write is repairing
    // one thing while mangling the file's tail.
    const src = '{"permissions":{"allow":["x", /* keep */ "y"]}} /* unterminated';
    const added = addJsoncArrayElement(src, ["permissions", "allow"], "z");
    expect(added.endsWith(" /* unterminated")).toBe(true);
    expect(parseJsonc(added)).toEqual({ permissions: { allow: ["x", "y", "z"] } });
    const removed = removeJsoncArrayElements(added, ["permissions", "allow"], (v) => v === "x");
    expect(removed.endsWith(" /* unterminated")).toBe(true);
    expect(parseJsonc(removed)).toEqual({ permissions: { allow: ["y", "z"] } });
  });

  it("the parse-error fallback writes the file's own CRLF, not LF", () => {
    // jsonc-parser's `modify` renders the whole array across lines. jsonc.ts
    // hands it `eol: "\n"`, which is safe only because the formatter takes the
    // line ending from the document's own first line break and falls back to
    // the option just for a text with none: this pins that.
    const src = `${crlf("{", '  "permissions": {', '    "allow": [', '      "x"', "    ]", "  }", "}")} /* unterminated`;
    const added = addJsoncArrayElement(src, ["permissions", "allow"], "y");
    expect(parseJsonc(added)).toEqual({ permissions: { allow: ["x", "y"] } });
    expect(added).toContain('"y"\r\n');
    expect(added.replace(/\r\n/g, "")).not.toContain("\n");
    const removed = removeJsoncArrayElements(added, ["permissions", "allow"], (v) => v === "x");
    expect(parseJsonc(removed)).toEqual({ permissions: { allow: ["y"] } });
    expect(removed.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("returns the input when a removal's path names no array", () => {
    const src = lf("{", '  "rules": 1', "}", "");
    expect(removeJsoncArrayElements(src, ["rules"], () => true)).toBe(src);
  });
});

describe("a key written twice -- the splicer and the reader disagree, and duplicateJsoncKeyOnPath says so", () => {
  const src = lf("{", '  "s": {', '    "mcp": {"command": "A"},', '    "mcp": {"command": "B"}', "  }", "}", "");

  it("pins the disagreement itself: the reader takes the last definition, the splice edits the first", () => {
    // Not a behaviour anyone wants -- recorded so that a change to either
    // half (a splice that targets the last, a reader that takes the first)
    // shows up here and the guard below is re-thought with it.
    expect(parseJsonc(src)).toEqual({ s: { mcp: { command: "B" } } });
    const edited = editJsoncEntry(src, ["s"], "mcp", { command: "C" });
    expect(edited).toContain('"mcp": {"command": "B"}');
    expect(edited).not.toContain('"command": "A"');
    expect(parseJsonc(edited)).toEqual({ s: { mcp: { command: "B" } } });
  });

  it("names the first duplicated key on a path, and how many times it is written", () => {
    expect(duplicateJsoncKeyOnPath(src, ["s", "mcp"])).toEqual({ path: ["s", "mcp"], count: 2 });
    expect(duplicateJsoncKeyOnPath(`${String.fromCharCode(0xfeff)}${src}`, ["s", "mcp"])).toEqual({
      path: ["s", "mcp"],
      count: 2,
    });
    // A container written three times is reported before anything under it.
    expect(duplicateJsoncKeyOnPath('{"s": {}, "s": {"mcp": 1, "mcp": 2}, "s": 3}', ["s", "mcp"])).toEqual({
      path: ["s"],
      count: 3,
    });
    // An escaped spelling is the same key.
    const escaped = `{"mcp": 1, "${String.fromCharCode(92)}u006dcp": 2}`;
    expect(parseJsonc(escaped)).toEqual({ mcp: 2 });
    expect(duplicateJsoncKeyOnPath(escaped, ["mcp"])).toEqual({ path: ["mcp"], count: 2 });
  });

  it("returns null when every key on the path is written at most once", () => {
    expect(duplicateJsoncKeyOnPath(src, ["s"])).toBeNull();
    expect(duplicateJsoncKeyOnPath(src, ["s", "other"])).toBeNull();
    expect(duplicateJsoncKeyOnPath(src, ["absent", "mcp"])).toBeNull();
    // A duplicate that is not on the path, a non-object on the way, and text
    // with no tree at all.
    expect(duplicateJsoncKeyOnPath('{"a": 1, "a": 2, "s": {"mcp": 1}}', ["s", "mcp"])).toBeNull();
    expect(duplicateJsoncKeyOnPath('{"s": [1, 2]}', ["s", "mcp"])).toBeNull();
    expect(duplicateJsoncKeyOnPath("", ["s"])).toBeNull();
  });
});
