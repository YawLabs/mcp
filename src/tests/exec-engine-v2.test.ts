import { describe, expect, it } from "vitest";

import {
  checkRefAgainstSchema,
  collectRefDeps,
  collectRefs,
  type ExecEntry,
  flattenExec,
  MAX_EXEC_CONCURRENCY,
  MAX_EXEC_PICK_PATHS,
  MAX_EXEC_STEPS,
  parseRef,
  parseRefPath,
  projectPick,
  resolveArgs,
  resolveExecConcurrency,
  resolveRef,
  runPool,
  validateExecRefs,
  validateExecRequest,
} from "../exec-engine.js";

// The pure half of exec v2: structured refs, pick, the group / forEach request
// shapes, the shape check and the fan-out pool. What a pipeline DOES with them
// is in exec-v2.test.ts, against a real ConnectServer.

describe("exec-engine v2: [structured] refs", () => {
  it("parses the marker only directly after the step id", () => {
    expect(parseRef("a[structured]")).toMatchObject({ view: "structured", tokens: ["a"] });
    expect(parseRef("a[structured].items[0].id")).toMatchObject({
      view: "structured",
      tokens: ["a", "items", 0, "id"],
    });
    expect(parseRef("a[structured][2]")).toMatchObject({ view: "structured", tokens: ["a", 2] });
    expect(parseRef("a.b")).toMatchObject({ view: "text", tokens: ["a", "b"] });
    // Everything else in brackets stays what it was: malformed.
    expect(parseRef("a[foo]")).toBeNull();
    expect(parseRef("a.b[structured]")).toBeNull();
    expect(parseRef("a[structured]b")).toBeNull();
    expect(parseRef("[structured].x")).toBeNull();
    // parseRefPath names the step for both views, which is what the dep and
    // forward-ref walkers read.
    expect(parseRefPath("a[structured].x")).toEqual(["a", "x"]);
  });

  it("reads the structured map, and the text map for a plain ref to the same step", () => {
    const bindings = { a: { n: "text" } };
    const structured = { a: { n: "structured", list: [{ id: 7 }] } };
    expect(resolveRef("a.n", bindings, structured)).toBe("text");
    expect(resolveRef("a[structured].n", bindings, structured)).toBe("structured");
    expect(resolveRef("a[structured].list[0].id", bindings, structured)).toBe(7);
    expect(resolveArgs({ x: { $ref: "a[structured].list.0.id" } }, bindings, structured)).toEqual({ x: 7 });
  });

  it("says the step sent no structuredContent, not that the step is missing", () => {
    expect(() => resolveRef("a[structured].n", { a: 1 }, {})).toThrow('step "a" returned no structuredContent');
    expect(() => resolveRef("a[structured].n", { a: 1 })).toThrow('step "a" returned no structuredContent');
    expect(() => resolveRef("z[structured].n", { a: 1 }, {})).toThrow('no step named "z" has run yet');
  });

  it("counts a structured ref as a dependency on its step", () => {
    expect(collectRefDeps({ x: { $ref: "a[structured].n" }, y: { $ref: "b.k" } }).sort()).toEqual(["a", "b"]);
    expect(collectRefs({ x: { $ref: "a[structured].n" }, y: [{ $ref: "b" }, { $ref: "b" }] })).toEqual([
      "a[structured].n",
      "b",
    ]);
  });
});

describe("exec-engine v2: validateExecRequest", () => {
  const ok = (req: unknown) => expect(validateExecRequest(req)).toEqual({ ok: true });
  const refused = (req: unknown, message: string) => expect(validateExecRequest(req)).toEqual({ ok: false, message });
  const call = (id: string, extra: Record<string, unknown> = {}) => ({ id, tool: "t", ...extra });

  it("accepts pick, forEach, a parallel group and a boolean dryRun", () => {
    ok({
      steps: [
        call("a", { pick: ["user.login", "[structured].id", "[0].name", "[structured]"] }),
        { parallel: [call("b"), call("c")] },
        call("d", { forEach: { $ref: "a.items" }, args: { n: { $ref: "$item.id" } } }),
      ],
      return: "c",
      dryRun: false,
    });
  });

  it("refuses a non-boolean dryRun rather than guess which way a truthy string was meant", () => {
    refused({ steps: [call("a")], dryRun: "true" }, "`dryRun` must be a boolean");
    refused({ steps: [call("a")], dryRun: 1 }, "`dryRun` must be a boolean");
  });

  it("refuses each malformed group shape with its own message", () => {
    refused({ steps: [{ parallel: [call("a")] }] }, "step 0: `parallel` must be an array of at least 2 steps");
    refused({ steps: [{ parallel: "x" }] }, "step 0: `parallel` must be an array of at least 2 steps");
    refused(
      { steps: [{ parallel: [call("a"), call("b")], id: "g" }] },
      "step 0: a `parallel` group takes no other keys",
    );
    refused(
      { steps: [{ parallel: [call("a"), { tool: "t" }] }] },
      "step 0.parallel[1]: a step in a `parallel` group needs an `id`",
    );
    refused(
      { steps: [{ parallel: [call("a"), { parallel: [call("b"), call("c")] }] }] },
      "step 0.parallel[1]: a `parallel` group cannot be nested",
    );
    refused(
      { steps: [call("s"), { parallel: [call("a"), call("b", { forEach: { $ref: "s" } })] }] },
      "step 1.parallel[1]: `forEach` is not allowed inside a `parallel` group",
    );
    refused({ steps: [{ parallel: [call("a"), call("a")] }] }, 'step 0.parallel[1]: duplicate id "a"');
  });

  it("refuses a malformed pick and a malformed forEach", () => {
    refused({ steps: [call("a", { pick: [] })] }, "step 0: `pick` must be an array of 1-32 path strings");
    refused({ steps: [call("a", { pick: "x" })] }, "step 0: `pick` must be an array of 1-32 path strings");
    refused(
      { steps: [call("a", { pick: Array.from({ length: MAX_EXEC_PICK_PATHS + 1 }, (_, i) => `k${i}`) })] },
      "step 0: `pick` must be an array of 1-32 path strings",
    );
    for (const bad of ["", "a..b", "a[x]", "a.[structured]", 5]) {
      const r = validateExecRequest({ steps: [call("a", { pick: [bad] })] });
      expect(r.ok, String(bad)).toBe(false);
      if (!r.ok) expect(r.message).toContain(`step 0: \`pick\` path ${JSON.stringify(bad)} is malformed`);
    }
    refused(
      { steps: [call("a"), call("b", { forEach: "a" })] },
      'step 1: `forEach` must be {"$ref": "<stepId>[.path]"} naming an array',
    );
    refused({ steps: [call("a"), { tool: "t", forEach: { $ref: "a" } }] }, "step 1: a `forEach` step needs an `id`");
  });

  it("names the v2 keys in the unknown-key refusal", () => {
    refused(
      { steps: [{ tool: "t", arguments: {} }] },
      'step 0: unknown key "arguments" (allowed: id, tool, args, pick, forEach)',
    );
  });

  it("reserves $item and $index only in a pipeline that uses forEach", () => {
    // Legal before forEach existed, so it stays legal without one.
    ok({ steps: [call("$item"), call("$index")] });
    refused(
      { steps: [call("$item"), call("b", { forEach: { $ref: "$item" } })] },
      'step id "$item" is reserved in a pipeline that uses `forEach`; rename it',
    );
  });

  it("counts call sites across groups against the one step cap", () => {
    const group = (n: number, at: number) => ({
      parallel: Array.from({ length: n }, (_, i) => call(`g${at}_${i}`)),
    });
    ok({ steps: [group(8, 0), group(8, 1)] });
    refused({ steps: [group(8, 0), group(8, 1), call("x")] }, `too many steps (17); max is ${MAX_EXEC_STEPS}`);
  });

  it("lets return name a group child, and keys an unnamed step after a group by its TOP-LEVEL index", () => {
    ok({ steps: [{ parallel: [call("a"), call("b")] }, { tool: "t" }], return: "1" });
    ok({ steps: [{ parallel: [call("a"), call("b")] }, { tool: "t" }], return: "b" });
    refused(
      { steps: [{ parallel: [call("a"), call("b")] }, { tool: "t" }], return: "2" },
      '`return` references unknown step id "2"',
    );
    expect(
      flattenExec([{ parallel: [call("a"), call("b")] }, { tool: "t" }]).map((c) => [c.key, c.topIndex, c.group]),
    ).toEqual([
      ["a", 0, 0],
      ["b", 0, 0],
      ["1", 1, undefined],
    ]);
  });
});

describe("exec-engine v2: validateExecRefs", () => {
  const call = (id: string, extra: Record<string, unknown> = {}) => ({ id, tool: "t", ...extra });

  it("treats a ref between group siblings as a forward ref, and binds them after the group", () => {
    expect(
      validateExecRefs([{ parallel: [call("a"), call("b", { args: { x: { $ref: "a" } } })] }] as ExecEntry[]),
    ).toEqual({ ok: false, message: 'step 0.parallel[1]: $ref "a" names step "a" which has not run by then' });
    expect(
      validateExecRefs([{ parallel: [call("a"), call("b")] }, call("c", { args: { x: { $ref: "b.k" } } })]),
    ).toEqual({ ok: true });
  });

  it("binds $item and $index inside a forEach step's args and nowhere else", () => {
    expect(
      validateExecRefs([
        call("a"),
        call("b", { forEach: { $ref: "a.items" }, args: { id: { $ref: "$item.id" }, i: { $ref: "$index" } } }),
      ]),
    ).toEqual({ ok: true });
    expect(validateExecRefs([call("a"), call("b", { args: { id: { $ref: "$item.id" } } })])).toEqual({
      ok: false,
      message: 'step 1: $ref "$item.id" names step "$item" which has not run by then',
    });
    // The forEach source is read before any item exists.
    expect(validateExecRefs([call("a"), call("b", { forEach: { $ref: "$item" } })])).toEqual({
      ok: false,
      message: 'step 1: $ref "$item" names step "$item" which has not run by then',
    });
    expect(validateExecRefs([call("b", { forEach: { $ref: "later" } }), call("later")])).toEqual({
      ok: false,
      message: 'step 0: $ref "later" names step "later" which has not run by then',
    });
    expect(
      validateExecRefs([
        call("a"),
        call("b", { forEach: { $ref: "a" }, args: { x: { $ref: "$item[structured].y" } } }),
      ]),
    ).toEqual({
      ok: false,
      message: 'step 1: $ref "$item[structured].y": [structured] applies to a step id, not $item',
    });
  });

  it("accepts a structured ref to an earlier step and still refuses a bracketed word", () => {
    expect(validateExecRefs([call("a"), call("b", { args: { x: { $ref: "a[structured].y" } } })])).toEqual({
      ok: true,
    });
    expect(validateExecRefs([call("a"), call("b", { args: { x: { $ref: "a[foo].y" } } })])).toEqual({
      ok: false,
      message: 'step 1: $ref "a[foo].y" is malformed',
    });
  });
});

describe("exec-engine v2: projectPick", () => {
  it("keeps only the picked paths of an object, keyed by the path as written", () => {
    const out = { number: 7, user: { login: "o", id: 1 }, labels: [{ name: "bug" }], body: "long" };
    expect(projectPick(out, ["number", "user.login", "labels[0].name"])).toEqual({
      number: 7,
      "user.login": "o",
      "labels[0].name": "bug",
    });
  });

  it("omits a path that is not there instead of failing", () => {
    expect(projectPick({ a: 1 }, ["a", "b", "c.d", "a.x"])).toEqual({ a: 1 });
  });

  it("maps an array output per element and leaves scalars alone", () => {
    expect(projectPick([{ id: 1, big: "x" }, { id: 2, big: "y" }, "s"], ["id"])).toEqual([{ id: 1 }, { id: 2 }, "s"]);
    expect(projectPick("plain text", ["id"])).toBe("plain text");
    expect(projectPick(42, ["id"])).toBe(42);
    expect(projectPick(null, ["id"])).toBeNull();
  });

  it("reads [structured] paths from the structured output, and then addresses the output as a whole", () => {
    expect(projectPick("text body", ["[structured].id", "[structured].missing"], { id: 9, other: 1 })).toEqual({
      "[structured].id": 9,
    });
    expect(projectPick([{ n: 1 }], ["[0].n", "[structured]"], { all: true })).toEqual({
      "[0].n": 1,
      "[structured]": { all: true },
    });
    // No structured output at all: every such path is a miss.
    expect(projectPick({ a: 1 }, ["a", "[structured].id"])).toEqual({ a: 1 });
  });

  it("stores a __proto__ path as an own key and pollutes nothing", () => {
    const source = JSON.parse('{"__proto__": {"x": 1}, "a": 2}');
    const picked = projectPick(source, ["__proto__", "a"]) as Record<string, unknown>;
    expect(Object.keys(picked).sort()).toEqual(["__proto__", "a"]);
    expect(Object.getPrototypeOf(picked)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe("exec-engine v2: checkRefAgainstSchema", () => {
  const closed = {
    type: "object",
    additionalProperties: false,
    properties: {
      id: { type: "number" },
      "2024": { type: "number" },
      items: { type: "array", items: { type: "object", additionalProperties: false, properties: { name: {} } } },
      open: { type: "object", properties: { a: {} } },
      either: { anyOf: [{ type: "object" }] },
      tuple: { type: "array", items: [{ type: "string" }] },
    },
  };

  it("says ok when every segment is listed", () => {
    expect(checkRefAgainstSchema(closed, [])).toEqual({ check: "ok" });
    expect(checkRefAgainstSchema(closed, ["id"])).toEqual({ check: "ok" });
    expect(checkRefAgainstSchema(closed, ["items", 0, "name"])).toEqual({ check: "ok" });
    // A dot-numeric segment on an object node is a key, as in resolveRef.
    expect(checkRefAgainstSchema(closed, [2024], ["2024"])).toEqual({ check: "ok" });
  });

  it("says missing only on provable absence", () => {
    expect(checkRefAgainstSchema(closed, ["nope"])).toEqual({ check: "missing", segment: "nope" });
    expect(checkRefAgainstSchema(closed, ["items", 0, "nope"])).toEqual({ check: "missing", segment: "nope" });
    expect(checkRefAgainstSchema(closed, ["items", "name"])).toEqual({ check: "missing", segment: "name" });
    expect(checkRefAgainstSchema(closed, [0])).toEqual({ check: "missing", segment: "[0]" });
  });

  it("says unverified wherever the schema leaves room", () => {
    const unverified = { check: "unverified" };
    expect(checkRefAgainstSchema(closed, ["open", "z"])).toEqual(unverified);
    expect(checkRefAgainstSchema(closed, ["either", "z"])).toEqual(unverified);
    expect(checkRefAgainstSchema(closed, ["tuple", 0])).toEqual(unverified);
    expect(checkRefAgainstSchema(closed, ["id", "deeper"])).toEqual(unverified);
    expect(checkRefAgainstSchema({ type: "object", properties: {} }, ["z"])).toEqual(unverified);
    expect(checkRefAgainstSchema({ type: "object", additionalProperties: false }, ["z"])).toEqual(unverified);
    expect(
      checkRefAgainstSchema({ type: "object", additionalProperties: false, properties: {}, patternProperties: {} }, [
        "z",
      ]),
    ).toEqual(unverified);
    expect(checkRefAgainstSchema({ ...closed, allOf: [] }, ["nope"])).toEqual(unverified);
    // A non-object root: how it arrives depends on the protocol era.
    expect(checkRefAgainstSchema({ type: "array", items: { type: "object" } }, ["x"])).toEqual(unverified);
    expect(checkRefAgainstSchema(undefined, ["x"])).toEqual(unverified);
  });
});

describe("exec-engine v2: resolveExecConcurrency", () => {
  it("lets the env only lower the cap", () => {
    expect(resolveExecConcurrency(undefined)).toBe(MAX_EXEC_CONCURRENCY);
    expect(resolveExecConcurrency("1")).toBe(1);
    expect(resolveExecConcurrency(" 2 ")).toBe(2);
    expect(resolveExecConcurrency(String(MAX_EXEC_CONCURRENCY))).toBe(MAX_EXEC_CONCURRENCY);
    for (const bad of ["0", "5", "99", "-1", "1.5", "two", ""]) {
      expect(resolveExecConcurrency(bad), bad).toBe(MAX_EXEC_CONCURRENCY);
    }
  });
});

describe("exec-engine v2: runPool", () => {
  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("returns results in task order whatever order they finish in, never passing the limit", async () => {
    const gates = Array.from({ length: 5 }, () => deferred<number>());
    let inFlight = 0;
    let peak = 0;
    const tasks = gates.map((g) => async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      const v = await g.promise;
      inFlight--;
      return v;
    });
    const run = runPool(tasks, 2, () => false);
    // Finish in reverse of launch order within each window.
    gates[1].resolve(11);
    gates[0].resolve(10);
    await tick();
    gates[3].resolve(13);
    gates[2].resolve(12);
    await tick();
    gates[4].resolve(14);
    expect(await run).toEqual([10, 11, 12, 13, 14].map((value) => ({ state: "done", value })));
    expect(peak).toBe(2);
  });

  it("launches nothing after a failure but lets the calls in flight settle", async () => {
    const launched: number[] = [];
    const slow = deferred<string>();
    const tasks = [
      async () => {
        launched.push(0);
        return "bad";
      },
      async () => {
        launched.push(1);
        return slow.promise;
      },
      async () => {
        launched.push(2);
        return "never";
      },
    ];
    const run = runPool(tasks, 2, (v) => v === "bad");
    await tick();
    slow.resolve("late");
    expect(await run).toEqual([{ state: "done", value: "bad" }, { state: "done", value: "late" }, { state: "notRun" }]);
    expect(launched).toEqual([0, 1]);
  });

  it("reports a throw in place, stops launching, and does not reject", async () => {
    const boom = new Error("boom");
    const results = await runPool(
      [
        async () => {
          throw boom;
        },
        async () => 1,
      ],
      1,
      () => false,
    );
    expect(results).toEqual([{ state: "threw", error: boom }, { state: "notRun" }]);
  });

  it("launches nothing once aborted, and is strictly serial at limit 1", async () => {
    let aborted = false;
    const order: number[] = [];
    const tasks = [0, 1, 2].map((n) => async () => {
      order.push(n);
      if (n === 1) aborted = true;
      return n;
    });
    const results = await runPool(
      tasks,
      1,
      () => false,
      () => aborted,
    );
    expect(order).toEqual([0, 1]);
    expect(results[2]).toEqual({ state: "notRun" });
  });
});
