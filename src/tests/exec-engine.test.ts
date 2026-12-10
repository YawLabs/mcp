import { describe, expect, it } from "vitest";

import {
  collectRefDeps,
  ExecDepthError,
  isRefNode,
  MAX_EXEC_STEPS,
  MAX_REF_DEPTH,
  parseRefPath,
  RefError,
  resolveArgs,
  resolveRef,
  stepBindingKey,
  validateExecRefs,
  validateExecRequest,
} from "../exec-engine.js";

describe("exec-engine: parseRefPath", () => {
  it("parses a bare step id", () => {
    expect(parseRefPath("stepA")).toEqual(["stepA"]);
  });

  it("parses dot-separated keys", () => {
    expect(parseRefPath("stepA.content.text")).toEqual(["stepA", "content", "text"]);
  });

  it("parses bracket indices", () => {
    expect(parseRefPath("stepA.content[0].text")).toEqual(["stepA", "content", 0, "text"]);
  });

  it("canonicalizes dot-numeric to numeric indices (except step id)", () => {
    expect(parseRefPath("stepA.0.text")).toEqual(["stepA", 0, "text"]);
  });

  it("keeps step id as string even if it looks numeric", () => {
    const parsed = parseRefPath("42.foo");
    expect(parsed).toEqual(["42", "foo"]);
    expect(typeof (parsed ?? [])[0]).toBe("string");
  });

  it("rejects empty path", () => {
    expect(parseRefPath("")).toBeNull();
  });

  it("rejects leading dot", () => {
    expect(parseRefPath(".foo")).toBeNull();
  });

  it("rejects unbalanced brackets", () => {
    expect(parseRefPath("foo[0")).toBeNull();
  });

  it("rejects a stray closing bracket with no opener", () => {
    expect(parseRefPath("foo]")).toBeNull();
    expect(parseRefPath("foo]bar")).toBeNull();
    expect(parseRefPath("s.items]0")).toBeNull();
  });

  it("rejects non-numeric bracket contents", () => {
    expect(parseRefPath("foo[bar]")).toBeNull();
  });

  it("rejects empty brackets", () => {
    expect(parseRefPath("foo[]")).toBeNull();
  });

  it("rejects double dots", () => {
    expect(parseRefPath("foo..bar")).toBeNull();
  });

  it("rejects bare identifier glued to closing bracket (foo[0]bar)", () => {
    // parseRefPath's after-bracket check -- after ']', the next char must be '.', '[', or EOS.
    // A bare identifier immediately following ']' is malformed.
    expect(parseRefPath("foo[0]bar")).toBeNull();
  });

  it("rejects a trailing dot", () => {
    // A path ending in '.' names nothing past the last segment; without the
    // endsWith check it would parse as if the dot were not there.
    expect(parseRefPath("foo.")).toBeNull();
    expect(parseRefPath("foo[0].")).toBeNull();
  });

  it("parses chained brackets", () => {
    // After ']' another '[' is legal -- "matrix[0][1]" is the canonical
    // nested-array form.
    expect(parseRefPath("foo[0][1]")).toEqual(["foo", 0, 1]);
  });

  it("parses a bracket-leading path to a NUMERIC first token", () => {
    // Not malformed, but it names no step: the dot-numeric post-pass starts
    // at index 1, so the first token stays a number. resolveRef and
    // collectRefDeps both guard on exactly this shape.
    expect(parseRefPath("[0]")).toEqual([0]);
  });
});

describe("exec-engine: isRefNode", () => {
  it("recognizes a simple $ref node", () => {
    expect(isRefNode({ $ref: "stepA" })).toBe(true);
  });

  it("rejects node with extra keys alongside $ref", () => {
    expect(isRefNode({ $ref: "stepA", default: "x" })).toBe(false);
  });

  it("rejects node where $ref is not a string", () => {
    expect(isRefNode({ $ref: 42 })).toBe(false);
  });

  it("rejects arrays and primitives", () => {
    expect(isRefNode(["$ref"])).toBe(false);
    expect(isRefNode("stepA")).toBe(false);
    expect(isRefNode(null)).toBe(false);
  });
});

describe("exec-engine: resolveRef", () => {
  const bindings: Record<string, unknown> = {
    stepA: {
      content: [{ type: "text", text: "hello" }],
      count: 42,
    },
    stepB: "bare-string",
  };

  it("returns the whole step output for a bare id", () => {
    expect(resolveRef("stepA", bindings)).toEqual(bindings.stepA);
  });

  it("resolves nested object paths", () => {
    expect(resolveRef("stepA.count", bindings)).toBe(42);
  });

  it("resolves array indexing", () => {
    expect(resolveRef("stepA.content[0].text", bindings)).toBe("hello");
  });

  it("throws RefError on unknown step id", () => {
    expect(() => resolveRef("stepZ", bindings)).toThrow(RefError);
  });

  it("throws RefError on missing property", () => {
    expect(() => resolveRef("stepA.nope", bindings)).toThrow(/no property "nope"/);
  });

  it("throws RefError on out-of-range array index", () => {
    expect(() => resolveRef("stepA.content[5]", bindings)).toThrow(/out of range/);
  });

  it("throws RefError when drilling into a primitive", () => {
    expect(() => resolveRef("stepB.foo", bindings)).toThrow(/non-object/);
  });

  it("throws RefError on malformed path", () => {
    expect(() => resolveRef("stepA..foo", bindings)).toThrow(/malformed path/);
  });

  it("throws RefError on a bracket-leading ref instead of indexing the bindings map", () => {
    // LOAD-BEARING guard (resolveRef's missing-step-id check). "[0]" parses to the single
    // NUMBER token 0, which names no step. The bindings here deliberately
    // carry a "0" key -- the positional slot an unnamed step would bind
    // under -- so a regression to a bare `bindings[stepIdToken]` lookup would
    // resolve to "x" instead of throwing.
    expect(() => resolveRef("[0]", { "0": "x" })).toThrow(/missing step id/);
    expect(() => resolveRef("[0]", { "0": "x" })).toThrow(RefError);
  });

  it("throws RefError when drilling through a null intermediate", () => {
    expect(() => resolveRef("nested.inner.deep", { nested: { inner: null } })).toThrow(/cannot read "deep" of null/);
  });

  it("throws RefError when a numeric index lands on a non-array", () => {
    expect(() => resolveRef("stepA.count[0]", bindings)).toThrow(/index \[0\] applied to non-array/);
  });
});

describe("exec-engine: resolveArgs", () => {
  const bindings: Record<string, unknown> = {
    stepA: {
      issue: { number: 7, title: "login bug" },
      labels: ["bug", "P1"],
    },
  };

  it("passes primitive args through unchanged", () => {
    expect(resolveArgs(42, bindings)).toBe(42);
    expect(resolveArgs("hello", bindings)).toBe("hello");
    expect(resolveArgs(null, bindings)).toBeNull();
    expect(resolveArgs(undefined, bindings)).toBeUndefined();
    expect(resolveArgs(true, bindings)).toBe(true);
  });

  it("replaces a simple top-level $ref", () => {
    expect(resolveArgs({ $ref: "stepA.issue.number" }, bindings)).toBe(7);
  });

  it("resolves refs inside a shallow object", () => {
    const resolved = resolveArgs(
      {
        number: { $ref: "stepA.issue.number" },
        note: "manual",
      },
      bindings,
    );
    expect(resolved).toEqual({ number: 7, note: "manual" });
  });

  it("resolves refs nested deeply in the args tree", () => {
    const resolved = resolveArgs(
      {
        payload: {
          target: {
            issue: { $ref: "stepA.issue.number" },
            meta: { source: "exec" },
          },
        },
      },
      bindings,
    );
    expect(resolved).toEqual({
      payload: {
        target: {
          issue: 7,
          meta: { source: "exec" },
        },
      },
    });
  });

  it("resolves multiple refs in one args object", () => {
    const resolved = resolveArgs(
      {
        number: { $ref: "stepA.issue.number" },
        title: { $ref: "stepA.issue.title" },
        firstLabel: { $ref: "stepA.labels[0]" },
      },
      bindings,
    );
    expect(resolved).toEqual({
      number: 7,
      title: "login bug",
      firstLabel: "bug",
    });
  });

  it("walks arrays and resolves refs inside them", () => {
    const resolved = resolveArgs(
      [{ $ref: "stepA.issue.number" }, "literal", { inner: { $ref: "stepA.labels[1]" } }],
      bindings,
    );
    expect(resolved).toEqual([7, "literal", { inner: "P1" }]);
  });

  it("does not mutate the input args", () => {
    const input = { issue: { $ref: "stepA.issue.number" }, keep: "me" };
    const snapshot = JSON.parse(JSON.stringify(input));
    resolveArgs(input, bindings);
    expect(input).toEqual(snapshot);
  });

  it("propagates RefError with the bad ref string", () => {
    try {
      resolveArgs({ x: { $ref: "stepA.missing" } }, bindings);
      expect.fail("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(RefError);
      expect((err as RefError).detail.ref).toBe("stepA.missing");
    }
  });

  it("does not treat $ref-plus-extras as a ref node", () => {
    // Must behave as a plain object, not a ref — the `default` would
    // silently mask a programmer intent error otherwise.
    const resolved = resolveArgs({ $ref: "stepA.issue.number", default: 0 }, bindings) as Record<string, unknown>;
    expect(resolved.default).toBe(0);
    expect(resolved.$ref).toBe("stepA.issue.number");
  });
});

describe("exec-engine: validateExecRequest", () => {
  it("accepts a minimal valid request", () => {
    const r = validateExecRequest({ steps: [{ tool: "gh_list_prs" }] });
    expect(r.ok).toBe(true);
  });

  it("rejects non-object input", () => {
    const r = validateExecRequest([{ tool: "x" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("must be an object");
  });

  it("rejects missing steps", () => {
    const r = validateExecRequest({});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("must be an array");
  });

  it("rejects empty steps array", () => {
    const r = validateExecRequest({ steps: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("at least one");
  });

  it("rejects steps exceeding the hard cap", () => {
    const steps = Array.from({ length: MAX_EXEC_STEPS + 1 }, () => ({ tool: "t" }));
    const r = validateExecRequest({ steps });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("too many steps");
  });

  it('rejects "__proto__" as a step id', () => {
    // The id becomes a key in the plain-object bindings map, where
    // `bindings["__proto__"] = payload` hits Object.prototype's setter
    // instead of creating an own key: the step's output vanishes from the
    // serialized result and a later $ref to it reports "no step named" for
    // a step that ran successfully. resolveArgs hardens the args side of
    // this key; the id side is refused at the door.
    const r = validateExecRequest({ steps: [{ id: "__proto__", tool: "x" }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('"__proto__" is reserved');
  });

  it("rejects duplicate step ids", () => {
    const r = validateExecRequest({
      steps: [
        { id: "a", tool: "x" },
        { id: "a", tool: "y" },
      ],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("duplicate");
  });

  it("rejects step without tool", () => {
    const r = validateExecRequest({ steps: [{ id: "a" }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("`tool`");
  });

  it("rejects return that points at an unknown step", () => {
    const r = validateExecRequest({
      steps: [{ id: "a", tool: "x" }],
      return: "nope",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("unknown step id");
  });

  it("accepts a valid return pointer", () => {
    const r = validateExecRequest({
      steps: [
        { id: "a", tool: "x" },
        { id: "b", tool: "y" },
      ],
      return: "a",
    });
    expect(r.ok).toBe(true);
  });

  it("fix#1: accepts return pointing at a positional index for an unnamed step", () => {
    // Steps without an explicit id bind under String(index) ("0", "1", ...).
    // validateExecRequest was only tracking explicit ids, so `return: "0"`
    // for an unnamed step always failed with 'unknown step id'.
    const r = validateExecRequest({
      steps: [{ tool: "x" }, { tool: "y" }],
      return: "1",
    });
    expect(r.ok).toBe(true);
  });

  it("fix#1: rejects return pointing at a position that is out of range", () => {
    const r = validateExecRequest({
      steps: [{ tool: "x" }],
      return: "5",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("unknown step id");
  });

  it("rejects a step whose args is an array (Array.isArray guard in validateExecRequest)", () => {
    // args must be a plain object when provided; an array must be rejected.
    const r = validateExecRequest({ steps: [{ tool: "t", args: [] }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("`args` must be an object");
  });

  it("fix#1: positional keys do not shadow explicit ids -- both are valid targets", () => {
    // Mix: step 0 has no id (binds as "0"); step 1 has id "b".
    // return: "0" should be valid (positional), return: "b" also valid (explicit).
    const r0 = validateExecRequest({
      steps: [{ tool: "x" }, { id: "b", tool: "y" }],
      return: "0",
    });
    expect(r0.ok).toBe(true);
    const rb = validateExecRequest({
      steps: [{ tool: "x" }, { id: "b", tool: "y" }],
      return: "b",
    });
    expect(rb.ok).toBe(true);
  });

  it("fix#5: rejects an explicit id colliding with an earlier unnamed step's positional slot", () => {
    // Step 0 is unnamed -> binds as "0". Step 1 has explicit id "0" -> would
    // overwrite step 0 in the bindings map. Must be rejected.
    const r = validateExecRequest({
      steps: [{ tool: "x" }, { id: "0", tool: "y" }],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("collides with the positional binding key");
  });

  it("fix#5: accepts an integer-string id when no unnamed step claims that slot", () => {
    // Both steps are named, so positional slots are never reserved; an id of
    // "0" is fine here because no unnamed step binds under "0".
    const r = validateExecRequest({
      steps: [
        { id: "0", tool: "x" },
        { id: "1", tool: "y" },
      ],
    });
    expect(r.ok).toBe(true);
  });

  it("rejects a step that is not an object", () => {
    for (const bad of [null, "gh_list_prs", 42, ["gh_list_prs"]]) {
      const r = validateExecRequest({ steps: [bad] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain("step 0: must be an object");
    }
  });

  it("rejects an id that is present but not a non-empty string", () => {
    for (const bad of [42, "", null]) {
      const r = validateExecRequest({ steps: [{ id: bad, tool: "x" }] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain("`id` must be a non-empty string");
    }
  });

  it("rejects args that are present but not a plain object", () => {
    for (const bad of [null, "x", 7]) {
      const r = validateExecRequest({ steps: [{ tool: "t", args: bad }] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain("`args` must be an object");
    }
  });

  it("rejects a return that is present but not a non-empty string", () => {
    for (const bad of [42, "", null]) {
      const r = validateExecRequest({ steps: [{ id: "a", tool: "x" }], return: bad });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain("`return` must be a non-empty step id string");
    }
  });

  it("rejects ids containing a $ref path separator", () => {
    // '.', '[' and ']' split a ref path, so an id carrying one can never be
    // named by a $ref -- "a.b" reads as step "a" drilling into key "b".
    for (const id of ["a.b", "a[0", "a]b"]) {
      const r = validateExecRequest({ steps: [{ id, tool: "x" }] });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain("may not contain");
    }
  });

  it("rejects an unknown step key instead of dispatching with no arguments", () => {
    // `arguments:` is the classic typo: the step validates, `args` is
    // undefined, and the tool fires with {} -- a real call with every
    // argument silently dropped.
    const r = validateExecRequest({ steps: [{ tool: "gh_create_issue", arguments: { title: "x" } }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('step 0: unknown key "arguments" (allowed: id, tool, args, pick, forEach)');
  });

  it("still accepts the exact allowed key set", () => {
    const r = validateExecRequest({ steps: [{ id: "a", tool: "t", args: { x: 1 } }] });
    expect(r.ok).toBe(true);
  });
});

describe("exec-engine: validateExecRefs", () => {
  it("accepts refs that name an earlier step", () => {
    const r = validateExecRefs([
      { id: "a", tool: "gh_list_prs" },
      { id: "b", tool: "gh_get_pr", args: { number: { $ref: "a.items[0].number" } } },
    ]);
    expect(r.ok).toBe(true);
  });

  it("accepts a positional ref to an earlier unnamed step", () => {
    // Unnamed steps bind under String(index), so "0" is a real producer key
    // and must not be mistaken for an unknown step.
    const r = validateExecRefs([{ tool: "gh_list_prs" }, { tool: "gh_get_pr", args: { n: { $ref: "0.number" } } }]);
    expect(r.ok).toBe(true);
  });

  it("rejects a ref to a step that does not exist -- before step 0 runs", () => {
    // The whole point: steps 0..N-1 may be side-effecting (gh_create_issue),
    // so a typo in step 2 must not cost a filed issue plus a duplicate on the
    // re-run.
    const r = validateExecRefs([
      { id: "a", tool: "gh_create_issue" },
      { id: "b", tool: "gh_comment", args: { issue: { $ref: "aa.number" } } },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("step 1");
      expect(r.message).toContain('names step "aa"');
    }
  });

  it("rejects a forward ref to a LATER step", () => {
    const r = validateExecRefs([
      { id: "a", tool: "t", args: { x: { $ref: "b.value" } } },
      { id: "b", tool: "t" },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('names step "b"');
  });

  it("rejects a step referencing ITSELF", () => {
    // The producing key is bound only after its own args are checked, so a
    // self-ref is a forward ref.
    const r = validateExecRefs([{ id: "a", tool: "t", args: { x: { $ref: "a" } } }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('names step "a"');
  });

  it("rejects a malformed ref", () => {
    const r = validateExecRefs([
      { id: "a", tool: "t" },
      { tool: "t", args: { x: { $ref: "a..b" } } },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("is malformed");
  });

  it("rejects a bracket-leading ref with the runtime's own wording", () => {
    const r = validateExecRefs([
      { id: "a", tool: "t" },
      { tool: "t", args: { x: { $ref: "[0]" } } },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain("missing step id");
  });

  it("finds refs nested in arrays and objects", () => {
    const r = validateExecRefs([
      { id: "a", tool: "t" },
      { tool: "t", args: { payload: { list: ["literal", { deep: { $ref: "nope.value" } }] } } },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('names step "nope"');
  });

  it("ignores $ref-plus-extras, which is a plain object rather than a ref", () => {
    const r = validateExecRefs([{ tool: "t", args: { schema: { $ref: "#/defs/X", title: "T" } } }]);
    expect(r.ok).toBe(true);
  });

  it("reports an over-deep args tree in the resolver's words instead of throwing", () => {
    let node: unknown = { $ref: "nope" };
    for (let i = 0; i < MAX_REF_DEPTH + 1; i++) node = { a: node };
    const r = validateExecRefs([{ tool: "t", args: node as Record<string, unknown> }]);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.message).toContain("step 0");
      expect(r.message).toContain(String(MAX_REF_DEPTH));
    }
  });

  it("accepts steps with no args at all", () => {
    expect(validateExecRefs([{ tool: "a" }, { tool: "b" }]).ok).toBe(true);
  });
});

describe("exec-engine: collectRefDeps", () => {
  it("returns [] when there are no refs", () => {
    expect(collectRefDeps({ a: 1, b: "two", c: [3, { d: true }] })).toEqual([]);
    expect(collectRefDeps(null)).toEqual([]);
    expect(collectRefDeps("plain string")).toEqual([]);
    expect(collectRefDeps(undefined)).toEqual([]);
  });

  it("extracts the producer step id from a single $ref", () => {
    expect(collectRefDeps({ x: { $ref: "a.content[0].text" } })).toEqual(["a"]);
  });

  it("treats the whole-args-is-a-ref case", () => {
    expect(collectRefDeps({ $ref: "b" })).toEqual(["b"]);
  });

  it("collects unique ids from refs nested in arrays and objects", () => {
    const args = {
      payload: {
        first: { $ref: "a.issue.number" },
        list: [{ $ref: "b.items[0]" }, "literal", { deep: { $ref: "c.value" } }],
      },
      tail: { $ref: "d" },
    };
    const deps = collectRefDeps(args).sort();
    expect(deps).toEqual(["a", "b", "c", "d"]);
  });

  it("dedupes multiple refs to the same step", () => {
    const args = {
      a: { $ref: "stepA.x" },
      b: { $ref: "stepA.y[2]" },
      c: { $ref: "stepA" },
    };
    expect(collectRefDeps(args)).toEqual(["stepA"]);
  });

  it("excludes malformed refs without throwing", () => {
    const args = {
      good: { $ref: "a.valid" },
      bad1: { $ref: "" },
      bad2: { $ref: ".leadingDot" },
      bad3: { $ref: "foo..bar" },
    };
    let deps: string[] = [];
    expect(() => {
      deps = collectRefDeps(args);
    }).not.toThrow();
    expect(deps).toEqual(["a"]);
  });

  it("ignores $ref-plus-extras (not a real ref node)", () => {
    // isRefNode requires $ref to be the ONLY key; with extras it is a plain
    // object and contributes no dep (and its nested $ref string is just a value).
    expect(collectRefDeps({ $ref: "a.b", default: 0 })).toEqual([]);
  });

  it("contributes no dep for a bracket-leading ref", () => {
    // Pins collectRefDeps' typeof guard on the first token, which is NOT redundant:
    // "[0]" parses fine but to a NUMBER first token, which names no producer
    // step. Without the guard the number would be added as a dep and blame a
    // step that never existed.
    expect(collectRefDeps({ x: { $ref: "[0]" } })).toEqual([]);
  });
});

describe("exec-engine: args depth cap", () => {
  // Build `{a: {a: ... {leaf}}}` nested `levels` deep. Client args arrive as
  // JSON, and JSON.parse accepts nesting far past what the walkers can
  // recurse over -- so the cap has to fail loudly before the stack does.
  const nest = (levels: number, leaf: unknown): unknown => {
    let node: unknown = leaf;
    for (let i = 0; i < levels; i++) node = { a: node };
    return node;
  };

  it("resolves a tree right at the depth cap", () => {
    // MAX_REF_DEPTH counts containers entered, so MAX_REF_DEPTH wrappers put
    // the leaf exactly at the limit and must still resolve.
    const args = nest(MAX_REF_DEPTH, { $ref: "s.value" }) as Record<string, unknown>;
    const out = resolveArgs(args, { s: { value: "ok" } });
    let cursor: unknown = out;
    for (let i = 0; i < MAX_REF_DEPTH; i++) cursor = (cursor as Record<string, unknown>).a;
    expect(cursor).toBe("ok");
  });

  it("throws ExecDepthError past the cap instead of overflowing the stack", () => {
    const args = nest(MAX_REF_DEPTH + 1, { $ref: "s.value" }) as Record<string, unknown>;
    expect(() => resolveArgs(args, { s: { value: "ok" } })).toThrow(ExecDepthError);
    // The message names the limit so the exec failure report is actionable.
    expect(() => resolveArgs(args, { s: { value: "ok" } })).toThrow(String(MAX_REF_DEPTH));
  });

  it("fails on depth even when the deep tree contains no refs at all", () => {
    // The stack hazard is the WALK, not ref resolution -- a ref-free blob is
    // just as deep.
    expect(() => resolveArgs(nest(5000, "leaf"), {})).toThrow(ExecDepthError);
  });

  it("stops collectRefDeps at the cap without throwing", () => {
    // collectRefDeps runs inside exec's failure-reporting path, where an
    // exception would replace the structured failure report. It bounds the
    // same walk by refusing to descend -- and only ever sees trees resolveArgs
    // already accepted, so nothing real is lost.
    const shallow = { near: { $ref: "producer.value" } };
    const deep = { far: nest(MAX_REF_DEPTH + 5, { $ref: "buried.value" }) };
    expect(collectRefDeps(shallow)).toEqual(["producer"]);
    let deps: string[] = [];
    expect(() => {
      deps = collectRefDeps(deep);
    }).not.toThrow();
    expect(deps).toEqual([]);
  });
});

describe("exec-engine: stepBindingKey", () => {
  it("uses explicit id when present", () => {
    expect(stepBindingKey({ id: "myStep", tool: "t" }, 3)).toBe("myStep");
  });

  it("falls back to string index when id is absent", () => {
    expect(stepBindingKey({ tool: "t" }, 2)).toBe("2");
  });

  it("falls back to string index when id is empty", () => {
    expect(stepBindingKey({ id: "", tool: "t" }, 1)).toBe("1");
  });
});

// JSON.parse produces "__proto__" as an OWN property, but `out[k] = v` hits
// Object.prototype's __proto__ setter instead of creating an own key. The
// rebuilt object then has no own "__proto__", and because JSON.stringify only
// serializes own properties the argument is silently dropped from the
// outgoing tools/call rather than being passed through.
describe("resolveArgs __proto__ handling", () => {
  it("preserves a __proto__ argument as an own property", () => {
    const args = JSON.parse('{"__proto__": {"nested": 1}, "other": 2}');
    expect(Object.hasOwn(args, "__proto__")).toBe(true);

    const out = resolveArgs(args, {}) as Record<string, unknown>;

    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(out.other).toBe(2);
    // The argument must survive serialization to the upstream server.
    // NB: an object literal { __proto__: ... } would SET the prototype rather
    // than create an own key -- the very trap this test is about -- so the
    // expected value is built with JSON.parse too.
    expect(JSON.parse(JSON.stringify(out))).toEqual(JSON.parse(`{"__proto__": {"nested": 1}, "other": 2}`));
  });

  it("does not change the rebuilt object's prototype", () => {
    const args = JSON.parse('{"__proto__": {"polluted": true}}');
    const out = resolveArgs(args, {}) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  it("never pollutes Object.prototype", () => {
    const args = JSON.parse('{"__proto__": {"polluted": true}}');
    resolveArgs(args, {});
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("resolves $ref inside a __proto__-keyed argument", () => {
    const args = JSON.parse('{"__proto__": {"from": {"$ref": "step1.value"}}}');
    const out = resolveArgs(args, { step1: { value: "resolved" } }) as Record<string, unknown>;
    expect(JSON.parse(JSON.stringify(out))).toEqual(JSON.parse(`{"__proto__": {"from": "resolved"}}`));
  });
});
