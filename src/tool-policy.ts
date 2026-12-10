// Tool policy tiers: what the profile says about ONE tool, as a verdict.
//
// `blockedTools` (spawn-gate.ts isToolDenied) is a deny-list over wire names.
// This module adds the three tiers that sit beside it, all per server under
// `toolPolicy.<namespace>` in config.json (config-loader.ts):
//
//   allowTools           only the listed tools are listed and callable
//   readOnly             only tools annotated readOnlyHint=true are callable
//   confirmDestructive / confirmTools
//                        the tool runs only after the user says yes
//
// WHY ITS OWN MODULE, AND PURE. The same reasoning as spawn-gate.ts: the broker
// (server.ts) and the shell entry point (`yaw-mcp call`, call-cmd.ts) must reach
// the same decision, and the CLI cannot import the broker to get it. So the
// DECISION lives here as data, with the wording both sides share; each caller
// decides what to do about it (the broker elicits, the CLI asks on the TTY).
//
// ANNOTATIONS ARE ADVISORY. readOnlyHint and destructiveHint are what the
// upstream server says about its own tools; nothing verifies them. readOnly
// is therefore fail-closed on the hint (missing or false refuses) and is a
// guard against accidents on an honest server, not a sandbox for a hostile
// one. `allowTools` and `blockedTools` are the tiers that do not depend on the
// upstream's word.
//
// A dormant server's annotations are not known: the persisted tool cache keeps
// names and descriptions only. That is the "pending" verdict -- the caller
// lets the (already spawn-gated) server load, then asks again with the live
// tool definition, which is the authority.

import type { NsToolPolicy, Profile, ToolPolicyKey } from "./config-loader.js";
import { blockedToolsSource, isToolDenied } from "./spawn-gate.js";

/** A tool's annotations as the caller knows them: the live object, `undefined`
 *  when the live definition carries none, or "unknown" when there is no live
 *  definition to read (the server is not connected). */
export type KnownAnnotations = Record<string, unknown> | undefined | "unknown";

export type ToolVerdict =
  | { kind: "allow" }
  /** On the `blockedTools` deny-list. */
  | { kind: "blocked" }
  /** The server has an allow-list and this tool is not on (all of) it. */
  | { kind: "not-allowed" }
  /** The server is read-only and the tool is not annotated readOnlyHint=true.
   *  `annotated` is false when the tool carries no annotations at all. */
  | { kind: "read-only"; annotated: boolean }
  /** The answer depends on annotations that are not known yet. */
  | { kind: "pending"; why: "read-only" | "confirm" }
  /** Callable once the user confirms. */
  | { kind: "confirm"; why: "destructive" | "confirmTools" };

/** Does `name` match an entry list in the tool-policy grammar: a literal, or a
 *  prefix when the entry ends in a single `*`? The same matcher as
 *  `blockedTools`, so the grammars cannot drift (and a bare `*` stays inert). */
export function matchesToolEntry(name: string, entries: readonly string[] | undefined): boolean {
  return isToolDenied(name, entries);
}

/** The policy for one namespace out of an EFFECTIVE profile (spawn-gate.ts
 *  effectiveProfile), which has already extended each entry to the servers
 *  sharing its launch identity. */
export function nsToolPolicy(policy: Profile | null, namespace: string): NsToolPolicy | undefined {
  const all = policy?.toolPolicy;
  return all && Object.hasOwn(all, namespace) ? all[namespace] : undefined;
}

/**
 * The verdict for tool `toolName` (the upstream's own, bare name) on
 * `namespace`. Looked up by the ROUTE's namespace and bare name, never by
 * splitting a wire name: `gh_actions_list` is ambiguous between (gh,
 * actions_list) and (gh_actions, list), and guessing would apply one server's
 * policy to another's tool.
 *
 * Order, most final first: the deny-list, the allow-list, read-only, then the
 * confirm tier. A refusal therefore always wins over a confirmation: nothing
 * the user can click turns a blocked tool into a callable one.
 */
export function toolVerdict(
  policy: Profile | null,
  namespace: string,
  toolName: string,
  annotations: KnownAnnotations,
): ToolVerdict {
  if (!policy) return { kind: "allow" };
  const wire = `${namespace}_${toolName}`;
  if (isToolDenied(wire, policy.blockedTools)) return { kind: "blocked" };
  const ns = nsToolPolicy(policy, namespace);
  // Every declaring scope's list must admit the tool; `[]` admits nothing.
  if (ns?.allowLists?.some((list) => !matchesToolEntry(toolName, list))) return { kind: "not-allowed" };
  if (ns?.readOnly) {
    if (annotations === "unknown") return { kind: "pending", why: "read-only" };
    if (annotations?.readOnlyHint !== true) {
      return { kind: "read-only", annotated: annotations !== undefined && Object.keys(annotations).length > 0 };
    }
  }
  if (matchesToolEntry(toolName, ns?.confirmTools) || isToolDenied(wire, policy.confirmTools)) {
    return { kind: "confirm", why: "confirmTools" };
  }
  if (ns?.confirmDestructive || policy.confirmDestructive) {
    if (annotations === "unknown") return { kind: "pending", why: "confirm" };
    // Strictly `true`. The MCP default for an absent destructiveHint is also
    // "destructive", but nearly every server omits annotations, and asking on
    // all of them would train the user to click through. An unannotated tool
    // joins the tier through `confirmTools`.
    if (annotations?.destructiveHint === true) return { kind: "confirm", why: "destructive" };
  }
  return { kind: "allow" };
}

/** Will a call be refused outright (no prompt can change it)? */
export function isRefusal(
  verdict: ToolVerdict,
): verdict is Extract<ToolVerdict, { kind: "blocked" | "not-allowed" | "read-only" }> {
  return verdict.kind === "blocked" || verdict.kind === "not-allowed" || verdict.kind === "read-only";
}

/** Should tools/list leave the tool out? Every refusal, plus a read-only
 *  server's tool whose annotations are not known yet: advertising it would
 *  claim something the gate cannot promise. A confirm-tier tool stays listed
 *  -- it is callable, after a question. */
export function hidesFromLists(verdict: ToolVerdict): boolean {
  return isRefusal(verdict) || (verdict.kind === "pending" && verdict.why === "read-only");
}

/** Which file(s) turn a tool-policy rule on, for a refusal to name. `key` is a
 *  per-server member, or the global `confirmDestructive` / `confirmTools` when
 *  `namespace` is null. Several files are all named: the rules merge across
 *  scopes, and sending the user to the wrong one is worse than to several. */
export function toolPolicySource(profile: Profile | null, namespace: string | null, key: ToolPolicyKey): string | null {
  const files = profile?.toolPolicySources?.[namespace === null ? key : `${namespace}.${key}`];
  if (!files || files.length === 0) return null;
  return files.length === 1 ? files[0] : `${files.join(" and ")} (the rule merges across scopes)`;
}

/** `"toolPolicy.<ns>.<key>" in <file>`, or the launch-identity wording when
 *  the rule reached this namespace from another one's entry. */
function ruleRef(profile: Profile | null, namespace: string, key: ToolPolicyKey): string {
  const source = toolPolicySource(profile, namespace, key);
  if (source) return `"toolPolicy.${namespace}.${key}" in ${source}`;
  return `a "toolPolicy" entry in ${profile?.path ?? "your yaw-mcp config"} for a server with the same launch command, which covers "${namespace}" too`;
}

/** Why a refused tool is refused and how to change that, as one paragraph with
 *  no trailing instruction -- the broker and the CLI each add their own. */
export function toolRefusalReason(
  profile: Profile | null,
  namespace: string,
  toolName: string,
  verdict: Extract<ToolVerdict, { kind: "blocked" | "not-allowed" | "read-only" }>,
): string {
  const wire = `${namespace}_${toolName}`;
  switch (verdict.kind) {
    case "blocked":
      return `Tool "${wire}" is blocked by the "blockedTools" list in ${blockedToolsSource(profile)}.`;
    case "not-allowed":
      return `Tool "${wire}" is refused: server "${namespace}" has an allow-list (${ruleRef(profile, namespace, "allowTools")}) and "${toolName}" is not on it. To allow it, run \`yaw-mcp policy set ${namespace} allow ${toolName}\` (or add it to that list by hand) and restart the MCP client.`;
    case "read-only":
      return `Tool "${wire}" is refused: server "${namespace}" is read-only (${ruleRef(profile, namespace, "readOnly")}) and this tool ${verdict.annotated ? "is not annotated readOnlyHint=true" : "carries no annotations"}. To allow just this tool, replace read-only with an allow-list naming the tools to keep: \`yaw-mcp policy set ${namespace} read-only off\`, then \`yaw-mcp policy set ${namespace} allow ${toolName} <other tools...>\`; then restart the MCP client.`;
  }
}

/** Why a confirm-tier tool asks first. */
export function confirmWhy(why: "destructive" | "confirmTools"): string {
  return why === "destructive"
    ? 'its server marks it destructive (destructiveHint=true) and "confirmDestructive" is on'
    : 'it is on a "confirmTools" list';
}

/** How to stop a confirm-tier tool from asking, for the refusals that cannot
 *  ask (no elicitation, no terminal). */
export function confirmOffHint(
  profile: Profile | null,
  namespace: string,
  toolName: string,
  why: "destructive" | "confirmTools",
): string {
  if (why === "confirmTools") {
    const perServer = toolPolicySource(profile, namespace, "confirmTools");
    const global = toolPolicySource(profile, null, "confirmTools");
    const where = [
      perServer ? `"toolPolicy.${namespace}.confirmTools" in ${perServer}` : null,
      global ? `"confirmTools" in ${global}` : null,
    ].filter((w): w is string => w !== null);
    return `To allow it without asking, remove "${toolName}" from ${where.length > 0 ? where.join(" / ") : 'the "confirmTools" list in your yaw-mcp config'} and restart the MCP client.`;
  }
  const global = toolPolicySource(profile, null, "confirmDestructive");
  const globalNote = global ? ` (the global "confirmDestructive" in ${global} must be off too)` : "";
  return `To allow it without asking, run \`yaw-mcp policy set ${namespace} confirm off\`${globalNote} and restart the MCP client.`;
}
