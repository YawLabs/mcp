// Compliance-aware routing helpers, keyed on the optional
// `complianceGrade` field on UpstreamServerConfig (see types.ts). Grades
// come from the LOCAL grades cache: `yaw-mcp audit <namespace>` writes
// ~/.yaw-mcp/grades.json, and hydrateComplianceGrades (server.ts) /
// runList (local-add-cmd.ts) overlay those letters onto the loaded config
// -- so the YAW_MCP_MIN_COMPLIANCE filter is LIVE for any audited server.
// A server never audited stays "ungraded" and passes.
//
// Policy (matches README + activate tool description):
//   - Graded server:   must be >= the configured YAW_MCP_MIN_COMPLIANCE.
//   - Ungraded server: always passes. We don't punish absent.
//   - Server with an unrecognized grade string ("Z", "AAA", typos): when
//     a min is set, fail closed with a one-shot warn. We treat a present-
//     but-garbled grade as a signal of misconfiguration or tampering, not
//     as a synonym for "ungraded".
//
// Exposed as helpers so server.ts, spawn-gate.ts and the unit tests share one
// implementation -- no env reads in here, callers pass the parsed value. Not
// pure: parseMinCompliance and passesMinCompliance log their warnings and hold
// module-level one-shot latches for them.
import { log } from "./logger.js";

export type ComplianceGrade = "A" | "B" | "C" | "D" | "F";

const GRADE_ORDER: Record<ComplianceGrade, number> = {
  A: 4,
  B: 3,
  C: 2,
  D: 1,
  F: 0,
};

export type GradeClassification =
  | { kind: "ungraded" }
  | { kind: "unrecognized"; raw: string }
  | { kind: "graded"; rank: number };

/**
 * Three-way classification of a grade string: ungraded (absent/empty),
 * unrecognized (present but not A-F), or graded (with its integer rank).
 * Exported so callers can distinguish "unrecognized grade" from "below
 * min" -- passesMinCompliance collapses both to `false`, which is fine
 * for the routing decision but wrong for the user-facing message.
 */
export function classifyGrade(grade: string | undefined | null): GradeClassification {
  if (grade === undefined || grade === null) return { kind: "ungraded" };
  const trimmed = grade.trim();
  if (trimmed === "") return { kind: "ungraded" };
  const up = trimmed.toUpperCase();
  if (up in GRADE_ORDER) return { kind: "graded", rank: GRADE_ORDER[up as ComplianceGrade] };
  return { kind: "unrecognized", raw: grade };
}

/**
 * Integer rank for a grade letter (A=4 ... F=0). Case-insensitive.
 * Returns -1 for ungraded AND unrecognized; callers wanting the three-
 * way distinction (graded vs ungraded vs garbage) should use
 * classifyGrade -- passesMinCompliance collapses it back to a boolean.
 */
export function gradeRank(grade: string | undefined | null): number {
  const c = classifyGrade(grade);
  return c.kind === "graded" ? c.rank : -1;
}

let invalidWarned = false;
/** One-shot latch for the unrecognized-grade warn, keyed on the server's
 *  namespace AND its raw grade: two servers with the same garbled grade are
 *  two refusals the log has to name, and one server whose grade changes is a
 *  new misconfiguration. */
const unrecognizedGradeWarned = new Set<string>();

/**
 * Parse the YAW_MCP_MIN_COMPLIANCE env value into a canonical uppercase
 * grade, or null when the filter is disabled. Empty/undefined disables.
 * Invalid values log a single warning per process and are treated as
 * unset -- we never fail closed on a typo in an env var.
 */
export function parseMinCompliance(raw: string | undefined): ComplianceGrade | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const up = trimmed.toUpperCase();
  if (up === "A" || up === "B" || up === "C" || up === "D" || up === "F") {
    return up;
  }
  if (!invalidWarned) {
    invalidWarned = true;
    log("warn", "Invalid YAW_MCP_MIN_COMPLIANCE; filter disabled", { value: raw });
  }
  return null;
}

/**
 * Test hook -- reset the one-shot warning latches so repeated tests on
 * invalid values still exercise the warn path. Not exported from
 * index.ts; internal to tests.
 */
export function __resetComplianceWarningLatch(): void {
  invalidWarned = false;
  unrecognizedGradeWarned.clear();
}

/**
 * True when `serverGrade` passes the minimum. Ungraded (absent / empty /
 * whitespace) servers pass when a min is set ("don't punish absent" --
 * most current deploys have no grade yet). Unrecognized grade strings
 * fail closed when a min is set, with a one-shot warn per server and grade
 * naming both; a garbled grade should not be treated as a free pass.
 *
 * `namespace` is the server whose grade this is, carried only into that
 * warn: without it the log said a server failed closed without saying which.
 * Required, so a new caller cannot bring the anonymous warn back by omission.
 */
export function passesMinCompliance(
  serverGrade: string | undefined | null,
  min: ComplianceGrade | null,
  namespace: string,
): boolean {
  if (min === null) return true;
  const c = classifyGrade(serverGrade);
  if (c.kind === "ungraded") return true;
  if (c.kind === "unrecognized") {
    // NUL-joined: a namespace cannot carry one (NAMESPACE_RE), so the first
    // NUL splits the pair unambiguously whatever the grade holds.
    const key = `${namespace}\0${c.raw}`;
    if (!unrecognizedGradeWarned.has(key)) {
      unrecognizedGradeWarned.add(key);
      log("warn", "Unrecognized server compliance grade; failing closed under YAW_MCP_MIN_COMPLIANCE", {
        namespace,
        grade: c.raw,
        min,
      });
    }
    return false;
  }
  return c.rank >= gradeRank(min);
}
