// Session-scoped "routing miss" tracker.
//
// When the dispatcher routes an intent to server A, A replies cleanly once,
// and then is never used again -- and shortly after a SIMILAR intent gets
// routed to a DIFFERENT server B -- that's a strong signal that A was the
// WRONG route for the original intent: the model tried A, A answered but
// didn't actually help, and the model re-dispatched to B. We call A the
// "loser" of that miss.
//
// This is a pure in-memory ring buffer. It does NO I/O, holds no SDK
// handles, and never calls Date.now() -- the caller always passes `now` in,
// so a test controls the clock. Nothing here is persisted or restorable: the
// ring lives and dies with the process.

import { ACTION_VERBS, GENERIC_PRODUCT_WORDS, QUERY_FUNCTION_WORDS, tokenize } from "./relevance.js";

export interface RedispatchMiss {
  loser: string;
}

// One dispatch decision in the ring.
interface DispatchRecord {
  namespace: string;
  // Pre-tokenized intent (caller passes tokenize(intent)), minus function
  // words (see contentTokens) -- stored as a Set so similarity is a straight
  // set operation with no re-tokenizing.
  tokens: Set<string>;
  // The intent named this record's own server (see namesOwnServer).
  namedOwnServer: boolean;
  time: number;
  // True once ANY reply (clean or not) has been observed for this record.
  // The SECOND observed reply flips furtherUse, so an error-then-success
  // sequence still counts as "kept using" and can't be a loser.
  replied: boolean;
  // First clean reply flips this true. It's the precondition for being a
  // miss candidate at all: a server that never replied cleanly wasn't
  // "tried and abandoned", it just failed.
  cleanReply: boolean;
  // A SECOND (or later) reply flips this true -> the server kept getting
  // used, so it was NOT abandoned and can't be a loser.
  furtherUse: boolean;
  // Once a record fires as a loser it's consumed so it can't fire twice.
  consumed: boolean;
}

// Drop the oldest record past this many. Small on purpose: a miss is a
// near-immediate re-route, so we only need the recent tail.
const RING_CAP = 8;

// A re-route more than this long after the original dispatch is a NEW task,
// not a correction -- don't treat it as a miss.
const WINDOW_MS = 120_000;

// Jaccard similarity floor. Below this the two intents are too different to
// call the re-route a correction of the earlier one.
const JACCARD_THRESHOLD = 0.4;

// Even at high Jaccard, require this many literally-shared tokens so a single
// common word ("list", "get") on two short intents can't trip a false miss.
const MIN_SHARED_TOKENS = 3;

// The intent's CONTENT tokens. The caller tokenizes with relevance.ts's
// tokenize, which has a 3-character floor and no stopword list, so "what",
// "are", "the" and "for" arrive here as tokens. Counted, they satisfied both
// thresholds on their own: "what are the alerts for today" and "what are the
// meetings for today" share 5 of 7 tokens (0.71), and the first server took a
// persisted recordMiss for an unrelated task. Dropping the same closed-class
// list the rankers drop from a query leaves only words that can name a task.
// Done here, on both sides of the comparison, so no caller can forget it.
function contentTokens(intentTokens: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const t of intentTokens) {
    if (!QUERY_FUNCTION_WORDS.has(t)) out.add(t);
  }
  return out;
}

// Whether an intent's content tokens name the server it was routed to. A
// route the intent asked for by name is the right route even when the next
// dispatch is a near-copy: "create github issue for login bug" -> github,
// then "create linear issue for login bug" -> linear share 4 of 6 tokens
// (0.67), but that is a second task on a second tracker, not a correction,
// and github used to take a persisted recordMiss for doing what it was asked.
// A namespace token under tokenize's 3-character floor ("gh") cannot match.
// Nor can one that is an action verb or a generic product word: "brave-search"
// and "fetch" carry the verbs an intent uses to say what it wants done, so
// "search for login bug docs" -> brave-search names no server, and a
// re-dispatch to confluence for the same task is still brave-search's miss.
//
// This is only HALF the exemption: detectMiss also requires the NEW intent to
// name the server it went to. Several namespaces are ordinary English words as
// well -- "git", "memory", "time" and "notion" are all real bundled namespaces
// -- so "check the git history for the login bug" contains "git" without asking
// for the git server, and exempting on presence alone silently dropped every
// real miss for those servers. Requiring the new intent to name the new server
// keeps them: a genuine switch of servers is what introduces the second name,
// while a sibling task on another server names neither.
function namesOwnServer(namespace: string, tokens: Set<string>): boolean {
  return tokenize(namespace).some((t) => !ACTION_VERBS.has(t) && !GENERIC_PRODUCT_WORDS.has(t) && tokens.has(t));
}

function jaccard(a: Set<string>, b: Set<string>): { score: number; shared: number } {
  if (a.size === 0 || b.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const t of a) {
    if (b.has(t)) shared++;
  }
  // |A ∪ B| = |A| + |B| - |A ∩ B|
  const union = a.size + b.size - shared;
  return { score: union === 0 ? 0 : shared / union, shared };
}

export class RedispatchTracker {
  // Newest record is at the END of the array. Capped at RING_CAP by shifting
  // the oldest off the front.
  private ring: DispatchRecord[] = [];

  // Record a new dispatch decision. intentTokens = tokenize(intent).
  push(namespace: string, intentTokens: string[], now: number): void {
    // A re-dispatch to a namespace means any earlier un-consumed record for
    // that same namespace was NOT abandoned -- the model came back to it.
    // Mark those furtherUse so a second clean dispatch to A can't leave the
    // first record frozen as a false abandoned-clean loser candidate.
    for (const rec of this.ring) {
      if (rec.namespace === namespace && !rec.consumed) rec.furtherUse = true;
    }
    const tokens = contentTokens(intentTokens);
    this.ring.push({
      namespace,
      tokens,
      namedOwnServer: namesOwnServer(namespace, tokens),
      time: now,
      replied: false,
      cleanReply: false,
      furtherUse: false,
      consumed: false,
    });
    while (this.ring.length > RING_CAP) {
      this.ring.shift();
    }
  }

  // Called from the proxy path when the dispatched server replied. We only
  // care about the MOST-RECENT record for `namespace` (that's the dispatch
  // the reply belongs to).
  //
  // First clean reply for that record sets cleanReply=true. Any SUBSEQUENT
  // call for that same record sets furtherUse=true (the server kept getting
  // used -> NOT abandoned, so it can never be a loser).
  markReply(namespace: string, clean: boolean): void {
    // Walk from the newest end backwards to the most-recent matching record.
    for (let i = this.ring.length - 1; i >= 0; i--) {
      const rec = this.ring[i];
      if (rec.namespace !== namespace) continue;

      if (!rec.replied) {
        // First reply we've seen for this record (clean or not).
        rec.replied = true;
        if (clean) rec.cleanReply = true;
      } else {
        // A second (or later) reply of ANY kind -- clean OR error -- means
        // the server kept getting used, so it was not abandoned.
        rec.furtherUse = true;
      }
      return;
    }
  }

  // A reply-shaped event that must NOT grade the record but must still
  // count as continued use: yaw-mcp's own routing faults (see the
  // ROUTING_FAULT_* markers in server.ts). A fault says nothing about the
  // server's quality, so it must not set replied/cleanReply on a fresh
  // record -- a later clean retry still gets to grade it -- but on a
  // record that already has its graded reply, the fault IS evidence the
  // model kept using the server, so flip furtherUse exactly the way a
  // second markReply would. Without this, excluding faults from markReply
  // left a clean record frozen as cleanReply-without-furtherUse, and
  // detectMiss turned yaw-mcp's own teardown fault into a recordMiss
  // penalty against a healthy server.
  markUse(namespace: string): void {
    for (let i = this.ring.length - 1; i >= 0; i--) {
      const rec = this.ring[i];
      if (rec.namespace !== namespace) continue;
      if (rec.replied) rec.furtherUse = true;
      return;
    }
  }

  // When a new dispatch (newNamespace) lands, look back over the recent ring
  // for an ABANDONED record (cleanReply && !furtherUse) on a DIFFERENT
  // namespace, whose intent did not name that namespace, and whose intent is
  // SIMILAR to newTokens and within the time window. If found, that earlier server was the wrong route -> return
  // { loser }. isExcluded(a, b) returns true when a->b is a known legitimate
  // multi-server chain (curated bundle / detected pack) and must NOT be
  // treated as a miss. Returns null when no miss.
  detectMiss(
    newNamespace: string,
    newTokens: string[],
    now: number,
    isExcluded: (a: string, b: string) => boolean,
  ): RedispatchMiss | null {
    const newSet = contentTokens(newTokens);

    // Scan newest-first so we return the MOST-RECENT qualifying record.
    for (let i = this.ring.length - 1; i >= 0; i--) {
      const rec = this.ring[i];

      if (rec.consumed) continue;
      // Same-server re-dispatch is a retry, not a miss.
      if (rec.namespace === newNamespace) continue;
      // Must have been tried-and-abandoned.
      if (!rec.cleanReply || rec.furtherUse) continue;
      // Asked for by name AND the new intent names the server it went to: a
      // real swap of one named server for another, not a sibling task. Both
      // halves matter. On presence alone, any ordinary-word namespace ("git",
      // "memory", "time", "notion" are all real ones) exempts every miss for
      // that server, because the word is in the intent without being asked
      // for; requiring the NEW intent to name the NEW server keeps those,
      // since a genuine switch is what introduces the second name.
      if (rec.namedOwnServer && namesOwnServer(newNamespace, newSet)) continue;
      // Time window: gate on the timestamps, not array position.
      if (now - rec.time > WINDOW_MS) continue;
      // Legitimate multi-server chain -> not a miss.
      if (isExcluded(rec.namespace, newNamespace)) continue;

      const { score, shared } = jaccard(rec.tokens, newSet);
      if (shared < MIN_SHARED_TOKENS) continue;
      if (score < JACCARD_THRESHOLD) continue;

      // Consume so this record can't fire as a loser twice.
      rec.consumed = true;
      return { loser: rec.namespace };
    }

    return null;
  }
}
