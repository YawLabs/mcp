import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendFoundryTrace, FOUNDRY_FILENAME, isFoundryEnabled, MAX_FOUNDRY_BYTES, redactIntent } from "../foundry.js";
import { userConfigDir } from "../paths.js";

// Passthrough spies over the two fs calls appendFoundryTrace makes, so a test
// can read the MODE it asked for. Asserting the bits on disk instead pins
// nothing on Windows (stat reports a synthetic 0o666) -- the only place this
// suite runs -- and on POSIX would only measure the runner's umask. The real
// fs still runs underneath, so every other case here behaves as before.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), appendFile: vi.fn(actual.appendFile) };
});

describe("isFoundryEnabled", () => {
  const orig = process.env.YAW_MCP_FOUNDRY;

  afterEach(() => {
    if (orig === undefined) delete process.env.YAW_MCP_FOUNDRY;
    else process.env.YAW_MCP_FOUNDRY = orig;
  });

  it("is disabled by default (unset)", () => {
    delete process.env.YAW_MCP_FOUNDRY;
    expect(isFoundryEnabled()).toBe(false);
  });

  it('is enabled when "1"', () => {
    process.env.YAW_MCP_FOUNDRY = "1";
    expect(isFoundryEnabled()).toBe(true);
  });

  it('is enabled when "true" (case-insensitive, trimmed)', () => {
    process.env.YAW_MCP_FOUNDRY = " TRUE ";
    expect(isFoundryEnabled()).toBe(true);
  });

  it('is disabled for "0" / "false" / garbage', () => {
    for (const v of ["0", "false", "yes", "on", "nope"]) {
      process.env.YAW_MCP_FOUNDRY = v;
      expect(isFoundryEnabled()).toBe(false);
    }
  });
});

describe("redactIntent", () => {
  it("drops a sk_live_...-style secret token but keeps normal words", () => {
    // Two layers can catch this now: the raw-string prefix scrub eats
    // `sk_...` whole before tokenize sees it, and even if it did not, the
    // long mixed letter+digit run left behind trips the entropy rule. Either
    // way no fragment of the key material reaches the bag.
    const r = redactIntent("please use sk_live4242aaaa9999bbbb8888cccc to authenticate");
    expect(r.tokens).toContain("please");
    expect(r.tokens).toContain("use");
    expect(r.tokens).toContain("authenticate");
    // The long mixed alphanumeric run must be gone.
    expect(r.tokens.some((t) => t.includes("4242aaaa9999bbbb"))).toBe(false);
    expect(r.redactedCount).toBeGreaterThanOrEqual(1);
  });

  it("drops a known secret prefix token (xox)", () => {
    // xox has no underscore in the prefix, so the Slack-token run survives
    // tokenize as one piece and is dropped by the prefix rule.
    const r = redactIntent("token xoxbabcdef0123456789 here");
    expect(r.tokens).toContain("token");
    expect(r.tokens).toContain("here");
    expect(r.tokens.some((t) => t.startsWith("xox"))).toBe(false);
    expect(r.redactedCount).toBe(1);
  });

  it("drops a long pure-hex token (>= 16 chars)", () => {
    const r = redactIntent("commit deadbeefcafef00d1234 and move on");
    expect(r.tokens).toContain("commit");
    expect(r.tokens).toContain("and");
    expect(r.tokens).toContain("move");
    expect(r.tokens).not.toContain("deadbeefcafef00d1234");
    expect(r.redactedCount).toBe(1);
  });

  it("keeps ordinary words (sorted, order destroyed) and reports redactedCount 0", () => {
    const r = redactIntent("create a github pull request for the docs");
    // Tokens are SORTED so word order can't reconstruct the sentence.
    expect(r.tokens).toEqual(["create", "docs", "for", "github", "pull", "request", "the"]);
    expect(r.redactedCount).toBe(0);
  });

  it("drops a long pure-alpha passphrase-style secret", () => {
    const r = redactIntent("login with correcthorsebatterystaple please");
    expect(r.tokens).not.toContain("correcthorsebatterystaple");
    expect(r.tokens).toContain("login");
    expect(r.tokens).toContain("with");
    expect(r.tokens).toContain("please");
    expect(r.redactedCount).toBe(1);
  });

  it("KNOWN GAP: a key cut into short groups by punctuation survives as its groups", () => {
    // Pins the gap foundry.ts's privacy scope note documents, so the note
    // cannot go stale in either direction: every group is under the 12-char
    // mixed floor, and no raw-string rule covers the shape.
    const key = redactIntent("activate AB12C-DE34F-GH56I-JK78L");
    expect(key.tokens).toEqual(expect.arrayContaining(["ab12c", "de34f", "gh56i", "jk78l"]));
    // A UUID keeps its short groups; only the 12-digit tail goes (phone shape).
    const uuid = redactIntent("lookup 550e8400-e29b-41d4-a716-446655440000");
    expect(uuid.tokens).toEqual(expect.arrayContaining(["550e8400", "e29b", "41d4", "a716"]));
    expect(uuid.tokens).not.toContain("446655440000");
  });

  it("drops a 12-19 char mixed letter+digit key (below the old 20 floor)", () => {
    const r = redactIntent("key a1b2c3d4e5f6g7 here");
    expect(r.tokens).not.toContain("a1b2c3d4e5f6g7");
    expect(r.tokens).toContain("key");
    expect(r.tokens).toContain("here");
    expect(r.redactedCount).toBe(1);
  });

  it("counts every dropped token", () => {
    // AKIA-prefixed (AWS key id) + a long pure-hex digest both drop; the
    // ordinary words survive.
    const r = redactIntent("AKIAIOSFODNN7EXAMPLE and deadbeefcafef00d0011 plus normalword");
    expect(r.redactedCount).toBe(2);
    expect(r.tokens).toContain("and");
    expect(r.tokens).toContain("plus");
    expect(r.tokens).toContain("normalword");
  });

  it("strips punctuated secret prefixes on the RAW intent, before tokenize splits them", () => {
    // REGRESSION: every SECRET_PREFIXES entry containing '_' or '-' was dead
    // code. looksSensitive only ever sees tokenize() output, which is always a
    // bare [a-z0-9]+ run, so `token.startsWith("ghp_")` could never be true.
    // These now match on the raw string, where the punctuation still exists.
    for (const secret of [
      "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
      "gho_16C7e42F292c6912E7710c838347Ae178B4a",
      "sk-proj-AbCd1234EfGh5678",
      "sk_test_51H8xTestKeyMaterial",
      "tok_1JKlmNOpQrStUvWx",
      "pk_live_ZZTopKeyMaterial",
    ]) {
      const r = redactIntent(`deploy with ${secret} now`);
      expect(r.tokens).toEqual(["deploy", "now", "with"]);
      expect(r.redactedCount).toBe(1);
    }
  });

  it("keeps an identifier that starts with a secret prefix but carries no key tail", () => {
    for (const ident of ["sk-learn", "pk_id", "tok_count", "SK-II", "ghp_value"]) {
      const r = redactIntent(`use ${ident} here`);
      expect(r.redactedCount, ident).toBe(0);
      expect(r.tokens, ident).toEqual(expect.arrayContaining(["use", "here"]));
      expect(r.tokens.length, ident).toBe(4);
    }
    // The floors: 12 characters mixing letters and digits, else 16 of anything.
    expect(redactIntent("use sk-abcd1234efgh now").redactedCount).toBe(1);
    expect(redactIntent("use sk-abcdefghijk now").redactedCount).toBe(0);
    expect(redactIntent("use sk-abcdefghijklmnop now").redactedCount).toBe(1);
    // The floors apply to one unbroken run, not the separated tail as a whole:
    // a multi-word identifier stays, a key behind a second prefix segment goes.
    for (const ident of ["tok_count_per_request", "pk_order_items_2024"]) {
      expect(redactIntent(`use ${ident} here`).redactedCount, ident).toBe(0);
    }
    expect(redactIntent("use sk-proj-abcd1234efgh5678 now").redactedCount).toBe(1);
  });

  it("scrubs a key whose material punctuation cuts into groups", () => {
    // REGRESSION: hasSecretTail required ONE unbroken [A-Za-z0-9] run, so the
    // keys this very rule exists to catch -- the shape foundry.ts's privacy
    // note calls out, a license key the '-' cuts into groups -- were declined
    // and leaked as their groups. Both of these were scrubbed whole before the
    // gate was added. A key cut this way is many groups, long in total, and
    // key-shaped (a group mixing letters and digits); an identifier is groups
    // of ordinary words with no digit inside any of them.
    for (const secret of ["sk-AB12C-DE34F-GH56I-JK78L", "ghp_ab12-cd34-ef56-gh78-ij90-kl12-mn34-op56"]) {
      const r = redactIntent(`use ${secret} here`);
      expect(r.redactedCount, secret).toBe(1);
      expect(r.tokens, secret).toEqual(["here", "use"]);
    }
    // The other side of that gate: several groups, but no group is key-length,
    // so these stay. "tok_count_per_request" / "pk_order_items_2024" have no
    // group mixing letters and digits at all. The rest carry a short
    // letter+digit segment ("2fa", "h2", "b2b", "sha256", "s3", "v2"), which a
    // bare "a group mixing letters and digits" test scrubbed; the last four are
    // only excluded by the 20-character total -- at a 16-character floor
    // ("pk_s3_bucket_v2_policy") they were scrubbed whole, the same class of
    // ordinary identifier as the two above.
    for (const ident of [
      "tok_count_per_request",
      "pk_order_items_2024",
      "tok_2fa_recovery_codes",
      "pk_h2_database_config",
      "sk_b2b_tenant_settings",
      "sk_sha256_checksum_field",
      "pk_s3_bucket_v2_policy",
      "sk_v2_config_h2_defaults",
      "sk_settings_v3_sha256",
      "sk_bucket_oauth2_ipv6",
    ]) {
      expect(redactIntent(`use ${ident} here`).redactedCount, ident).toBe(0);
    }
  });

  it("does not scrub an ordinary hyphenated word that merely contains a prefix", () => {
    // The `(?<![A-Za-z0-9])` boundary keeps the raw pattern off the "sk-" in
    // "task-list"; only a prefix at a real token boundary counts.
    const r = redactIntent("update the task-list and risk-report");
    expect(r.redactedCount).toBe(0);
    expect(r.tokens).toEqual(expect.arrayContaining(["task", "list", "risk", "report"]));
  });

  it("strips an email address before tokenize and increments redactedCount", () => {
    // The RAW_PII_RULES email regex fires on the raw string before tokenize()
    // shreds it. The whole address is replaced with a space, so "user",
    // "example", and "com" never reach the token bag.
    const r = redactIntent("send email to user@example.com");
    expect(r.redactedCount).toBe(1);
    expect(r.tokens).not.toContain("user");
    expect(r.tokens).not.toContain("example");
    expect(r.tokens).not.toContain("com");
    // Ordinary words from the rest of the intent survive.
    expect(r.tokens).toContain("send");
    expect(r.tokens).toContain("email");
  });

  it("scrubs an email whose local part carries punctuation, whole, from the run start", () => {
    // The email rule may only START at the head of a local-part run. These
    // pin that the anchored start still takes the whole address, including
    // leading / interior punctuation the local-part class allows.
    for (const address of ["first.last+tag@example.com", "..user_name%x@mail.example.co", "-a-b-@example.org"]) {
      const r = redactIntent(`send ${address} today`);
      expect(r.redactedCount, address).toBe(1);
      expect(r.tokens, address).toEqual(["send", "today"]);
    }
  });

  it("scrubs BOTH addresses when a second one starts right after the first one's domain", () => {
    // REGRESSION: a lookbehind excluding the whole local-part class forbade a
    // start after '.', '-', '_', '%', '+', so the second address survived
    // whenever one of those joined it to the first address's domain.
    for (const [pair, joiner] of [
      ["a@x.com%20b@y.com", "%"],
      ["alice@a.com-bob@b.com", "-"],
      ["alice@x.com_bob@y.com", "_"],
      ["a@x.com+b@y.com", "+"],
      ["a@x.com.b@y.org", "."],
    ]) {
      const r = redactIntent(`send ${pair} today`);
      expect(r.redactedCount, joiner).toBe(2);
      expect(r.tokens, joiner).toEqual(["send", "today"]);
    }
  });

  it("scrubs the domain of an address whose local part is over the 64-char bound", () => {
    // The one place the bounded rule departs from v1.2.0: the match keeps the
    // LAST 64 local-part characters plus the domain instead of the whole
    // address. The domain never reaches the bag; the leftover head here is a
    // long pure-alpha run the token rule drops.
    const r = redactIntent(`send ${"x".repeat(100)}@example.com today`);
    expect(r.tokens).toEqual(["send", "today"]);
    expect(r.redactedCount).toBe(2);
  });

  it("puts the local-part bound at exactly 64 characters", () => {
    // The 100-char case above cannot see an off-by-one: its leftover head is a
    // long pure-alpha run the token rule drops whatever its length. Here the
    // head is one distinguishable character, so it is in the bag exactly when
    // the local part is one over the bound.
    const atBound = redactIntent(`send ${"x".repeat(64)}@example.com today`);
    expect(atBound.tokens).toEqual(["send", "today"]);
    expect(atBound.redactedCount).toBe(1);

    // 65: the second alternative takes the LAST 64 plus the domain, leaving
    // the 1-char head ("q") as an ordinary token. One redaction, not two.
    const overByOne = redactIntent(`send q${"x".repeat(64)}@example.com today`);
    expect(overByOne.tokens).toEqual(["q", "send", "today"]);
    expect(overByOne.redactedCount).toBe(1);
  });

  it("scrubs addresses written with capital letters, in the local part and the domain", () => {
    // Every other address in this file is lowercase, and the local-part class
    // is written twice (once per alternative), so a class that lost A-Z in one
    // place would leave capitalized addresses in the harvest. The delimiters
    // around an address are not part of it and are simply left behind.
    for (const address of ["Bob@X.IO.", "<Bob.Smith@Mail.Example.COM>", "JANE_DOE@EXAMPLE.ORG"]) {
      const r = redactIntent(`send ${address} today`);
      expect(r.redactedCount, address).toBe(1);
      expect(r.tokens, address).toEqual(["send", "today"]);
    }

    // The over-bound alternative has its own copy of the class: a 65-char
    // local part with capitals and digits still loses its last 64 characters
    // and the domain, leaving the 1-char head.
    const local = `q${"Ab3".repeat(21)}Z`;
    expect(local).toHaveLength(65);
    const r = redactIntent(`send ${local}@Example.COM today`);
    expect(r.tokens).toEqual(["q", "send", "today"]);
    expect(r.redactedCount).toBe(1);
  });

  it("scrubs a long punctuation run in linear time (no quadratic email scan)", () => {
    // REGRESSION: the email rule's local part was unbounded, so every '.',
    // '-', '_', '%', '+' inside a whitespace-free run was a fresh start that
    // rescanned to the end of the run looking for '@'. 40,000 dashes took
    // seconds, synchronously, on the dispatch path. Linear is milliseconds;
    // the bound is loose so a slow runner passes.
    for (const run of ["-".repeat(40_000), "a.".repeat(20_000), "a%b+c_d-".repeat(5_000)]) {
      const started = performance.now();
      const r = redactIntent(`route ${run} now`);
      expect(performance.now() - started, run.slice(0, 8)).toBeLessThan(1000);
      expect(r.redactedCount, run.slice(0, 8)).toBe(0);
      expect(r.tokens).toEqual(expect.arrayContaining(["route", "now"]));
    }
    // Same class of scan on the domain side: after "a@" fails to find a TLD,
    // every label of the run was a fresh local-part start. 200,000 chars.
    const domainRun = `a@${"b.".repeat(100_000)}`;
    const started = performance.now();
    const r = redactIntent(`route ${domainRun} now`);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(r.redactedCount).toBe(0);
    expect(r.tokens).toEqual(expect.arrayContaining(["route", "now"]));
  });

  it("matches the v1.2.0 email rule on generated short strings", () => {
    // Differential check against the unbounded v1.2.0 regex, inlined. Every
    // string is at most 60 chars, so no local part can exceed the 64-char
    // bound -- the only place the two rules are allowed to differ (pinned
    // above). The expected side applies the old regex, then hands redactIntent
    // only the bare alphanumeric runs that are left: with no '@' the email
    // rule cannot fire again, and these parts cannot form any other raw
    // shape, so the token rules are all that run on both sides.
    const V1_2_0_EMAIL = /(?<![A-Za-z0-9])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?![A-Za-z0-9])/g;
    const parts = ["a", "bob", "c1", ".", "-", "_", "%", "+", "@", " ", ",", "@x.com", "@y.org", "@m.io", ".io"];
    let seed = 20261130;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    let withAddress = 0;
    for (let i = 0; i < 400; i++) {
      let s = "";
      for (let j = 2 + next(9); j > 0; j--) s += parts[next(parts.length)];
      expect(s.length).toBeLessThanOrEqual(60);
      let oldCount = 0;
      const oldScrubbed = s.replace(V1_2_0_EMAIL, () => {
        oldCount++;
        return " ";
      });
      if (oldCount > 0) withAddress++;
      const expected = redactIntent(oldScrubbed.split(/[^A-Za-z0-9]+/).join(" "));
      const actual = redactIntent(s);
      expect(actual.tokens, s).toEqual(expected.tokens);
      expect(actual.redactedCount, s).toBe(expected.redactedCount + oldCount);
    }
    // Not vacuous: a healthy share of the corpus really contains an address.
    expect(withAddress).toBeGreaterThan(100);
  });

  it("keeps ordinary tech tokens the loose phone / ticket shapes used to swallow", () => {
    // REGRESSION: the phone shape (`\+?[0-9][0-9\s().-]{8,}`) and the ticket
    // shape (`[A-Z]+-\d+`) matched dates, IP literals, dotted versions and
    // standards names, so a routing corpus lost exactly the vocabulary it
    // exists to score. Each of these must survive with redactedCount 0.
    const r = redactIntent("on 2024-01-15 ping 192.168.1.100 with 1.2.3.4.5 using UTF-8 GPT-4 SHA-256");
    expect(r.redactedCount).toBe(0);
    expect(r.tokens).toEqual(expect.arrayContaining(["2024", "192", "168", "100", "utf", "gpt", "sha", "256"]));
  });

  it("still redacts a real phone number and a real ticket ref", () => {
    // The other side of the gate above: 9+ actual digits is a phone, and a
    // multi-digit suffix on a non-standards prefix is a ticket key.
    const phone = redactIntent("call +1 (555) 123-4567 today");
    expect(phone.redactedCount).toBe(1);
    expect(phone.tokens).toEqual(["call", "today"]);

    const ticket = redactIntent("fix PROJ-1234 before the demo");
    expect(ticket.redactedCount).toBe(1);
    expect(ticket.tokens).not.toContain("proj");
    expect(ticket.tokens).toContain("demo");
  });

  it("redacts a DOT-separated phone number without re-swallowing dotted IPs and versions", () => {
    // The IPv4/version exclusion is written as "three or more dots" but the
    // regex quantifier said {2,}, so a 2-dot 10-digit run -- the ordinary
    // 555.123.4567 phone format -- matched the exclusion and was persisted
    // verbatim into the harvest. Digit count alone does not save it: at 10
    // digits it clears the 9+ phone floor, so the exclusion was the only
    // thing deciding, and it decided wrong.
    const phone = redactIntent("call me at 555.123.4567 tomorrow");
    expect(phone.redactedCount).toBe(1);
    // Assert on the DIGIT GROUPS, not the joined literal: tokenize splits on
    // the dots, so no implementation can ever emit "555.123.4567" as a token
    // and asserting its absence proves nothing. These are what the pre-fix
    // code actually persisted.
    expect(phone.tokens).toEqual(["call", "tomorrow"]);

    // The shapes the exclusion exists for must still survive it. tokenize()
    // splits on the dots, so the surviving evidence is the digit groups plus
    // a redactedCount of 0 -- same shape the sibling case above asserts.
    const kept = redactIntent("ping 192.168.1.100 running 1.2.3.4.5");
    expect(kept.redactedCount).toBe(0);
    expect(kept.tokens).toEqual(expect.arrayContaining(["192", "168", "100"]));
  });

  it("keeps TWO whitespace-adjacent IP literals, which arrive as one phone-shape match", () => {
    // Whitespace is inside the nominating character class, so the pair is ONE
    // match -- and the exclusion, anchored on the whole match, recognized
    // neither literal. Their digits also sum past the 9-digit phone floor
    // that a single IP never reaches, so nothing else caught it: two IPs in a
    // row were redacted while one was kept.
    const r = redactIntent("route 192.168.1.100 10.0.0.1 both ways");
    expect(r.redactedCount).toBe(0);
    expect(r.tokens).toEqual(expect.arrayContaining(["192", "168", "100", "10"]));
  });

  it("keeps TWO whitespace-adjacent dates, which the IPv4 pair fix did not cover", () => {
    // Same mechanism as the IP pair: one date is 8 digits (under the phone
    // floor), but "2024-01-15 2024-01-16" arrives as ONE 16-digit match, and
    // the per-group exclusion knew dotted literals only. A date range is
    // ordinary intent vocabulary ("logs between X and Y").
    const r = redactIntent("fetch logs between 2024-01-15 2024-01-16 please");
    expect(r.redactedCount).toBe(0);
    expect(r.tokens).toEqual(expect.arrayContaining(["2024", "01", "15", "16", "logs"]));
    // Dotted day.month.year pairs are the same shape with the other separator.
    const dotted = redactIntent("between 15.01.2024 16.01.2024");
    expect(dotted.redactedCount).toBe(0);
    // A date NEXT TO a real phone number is still a phone number: the excluded
    // group is set aside and the remaining digits clear the floor on their own.
    // Truly adjacent -- one whitespace-joined run, so the matcher nominates
    // date and phone TOGETHER and the set-aside-then-count path is what has to
    // decide. (A word between them, as this case used to have, splits them
    // into two matches -- the date judged alone, the phone judged alone -- and
    // never reaches that path.) The verdict is per MATCH, so the whole run is
    // scrubbed, date included; only the phone side is pinned here.
    const mixed = redactIntent("deploy 2024-01-15 555 123 4567");
    expect(mixed.redactedCount).toBe(1);
    expect(mixed.tokens).not.toContain("555");
    expect(mixed.tokens).not.toContain("4567");
    expect(mixed.tokens).toContain("deploy");
  });

  it("applies the same 2-digit floor to #N that the ticket rule applies to PROJ-N", () => {
    // "#1" is a priority marker or a list index, not an issue ref, and the
    // sibling rule already keeps "PROJ-1" for exactly that reason. The two
    // rules disagreeing about one digit cost the corpus ordinary vocabulary.
    const kept = redactIntent("bump the docs task to priority #1");
    expect(kept.redactedCount).toBe(0);
    expect(kept.tokens).toEqual(expect.arrayContaining(["priority", "1"]));

    // A real issue ref still goes.
    const dropped = redactIntent("close issue #1234 after the release");
    expect(dropped.redactedCount).toBe(1);
    expect(dropped.tokens).not.toContain("1234");
    expect(dropped.tokens).toContain("issue");
  });

  it("keeps short identifiers (pg, gh, s3) -- harvest tokenizes at the ranker's 1-char floor", () => {
    // Harvesting with the 3-char prose tokenizer deleted every short
    // identifier from the corpus, so rankServers (which tokenizes queries at
    // the 1-char floor) could never be scored on the very tokens that matter.
    const r = redactIntent("use pg and gh to check the s3 bucket");
    expect(r.tokens).toEqual(expect.arrayContaining(["pg", "gh", "s3"]));
    // Closed-class sub-floor words still stay out of the bag.
    expect(r.tokens).not.toContain("to");
  });
});

describe("appendFoundryTrace", () => {
  let home: string;
  const orig = process.env.YAW_MCP_FOUNDRY;

  // A rescued dispatch: the ranker picked gh, gh failed to start, and the
  // runner-up gitlab served the call.
  const trace = {
    tokens: ["create", "issue"],
    chosen: "gh",
    loaded: "gitlab",
    redactedCount: 1,
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-mcp-foundry-"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    if (orig === undefined) delete process.env.YAW_MCP_FOUNDRY;
    else process.env.YAW_MCP_FOUNDRY = orig;
  });

  it("is a no-op when disabled (no file written)", async () => {
    delete process.env.YAW_MCP_FOUNDRY;
    await expect(appendFoundryTrace(trace, home)).resolves.toBeUndefined();
    // Path derived from the SOURCE (userConfigDir + FOUNDRY_FILENAME) and
    // asserted ABSENT. A hardcoded ".yaw-mcp" plus a throwing read passes for
    // the wrong reason the moment the config dirname moves: the read throws
    // at a path nothing would ever have written to either.
    expect(existsSync(join(userConfigDir(home), FOUNDRY_FILENAME))).toBe(false);
  });

  it("writes one JSON line when enabled, with no raw intent", async () => {
    process.env.YAW_MCP_FOUNDRY = "1";
    await appendFoundryTrace(trace, home);
    const file = join(userConfigDir(home), FOUNDRY_FILENAME);
    const contents = readFileSync(file, "utf8");
    const lines = contents.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    // The written line is the redacted bag plus the routing decision --
    // the ranked pick AND the server that served it -- nothing else (no
    // candidate shortlist: nothing ever read it back).
    expect(parsed).toEqual({
      tokens: trace.tokens,
      chosen: "gh",
      loaded: "gitlab",
      redactedCount: trace.redactedCount,
    });
  });

  it("writes loaded: null when nothing loaded, not an absent key", async () => {
    process.env.YAW_MCP_FOUNDRY = "1";
    await appendFoundryTrace({ ...trace, loaded: null }, home);
    const parsed = JSON.parse(readFileSync(join(userConfigDir(home), FOUNDRY_FILENAME), "utf8").trim());
    expect(parsed).toHaveProperty("loaded", null);
    expect(parsed.chosen).toBe("gh");
  });

  it("appends additional lines on repeat calls", async () => {
    process.env.YAW_MCP_FOUNDRY = "1";
    await appendFoundryTrace(trace, home);
    await appendFoundryTrace(trace, home);
    const file = join(userConfigDir(home), FOUNDRY_FILENAME);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
  });

  it("creates the harvest owner-only: 0o700 on the dir it makes, 0o600 on the file", async () => {
    // Names, company names and ticket text survive redaction (see the file
    // header), so on a multi-user host a harvest born at the umask default
    // handed every token bag to any local user. The MODE handed to fs is the
    // decision under test; whether the OS honours it is the OS's business.
    process.env.YAW_MCP_FOUNDRY = "1";
    await appendFoundryTrace(trace, home);
    const dir = userConfigDir(home);
    const file = join(dir, FOUNDRY_FILENAME);
    const mk = vi.mocked(mkdir).mock.calls.find((c) => c[0] === dir);
    expect(mk, "mkdir was never asked for the harvest dir").toBeDefined();
    expect(mk?.[1]).toEqual({ recursive: true, mode: 0o700 });
    const ap = vi.mocked(appendFile).mock.calls.find((c) => c[0] === file);
    expect(ap, "appendFile was never asked for the harvest file").toBeDefined();
    expect(ap?.[2]).toEqual({ encoding: "utf8", mode: 0o600 });
    // And the line still landed through the passthrough.
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("never throws even when the home path is invalid", async () => {
    process.env.YAW_MCP_FOUNDRY = "1";
    // A path with a NUL byte cannot be created; the helper must swallow it.
    await expect(appendFoundryTrace(trace, "\0bad")).resolves.toBeUndefined();
  });

  it("does not append when foundry.jsonl is already at the 5 MiB cap", async () => {
    process.env.YAW_MCP_FOUNDRY = "1";
    const dir = userConfigDir(home);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, FOUNDRY_FILENAME);
    // Grow the file to exactly MAX_FOUNDRY_BYTES with truncate (sparse on most
    // filesystems) instead of allocating and writing 5 MiB of real bytes, and
    // measure with stat so the cap's worth of content is never pulled into the
    // heap. The cap is IMPORTED, not re-declared: a local copy meant lowering
    // MAX_FOUNDRY_BYTES in the source left this test staging a file at the old
    // size and passing vacuously.
    writeFileSync(file, "");
    truncateSync(file, MAX_FOUNDRY_BYTES);
    expect(statSync(file).size).toBe(MAX_FOUNDRY_BYTES);
    await appendFoundryTrace(trace, home);
    expect(statSync(file).size).toBe(MAX_FOUNDRY_BYTES);
  });
});
