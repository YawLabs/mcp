// Shared catalog resolver. Resolves a catalog slug to a concrete launch
// shape (command + args + required env keys) from the SAME static catalog
// the yaw.sh website and the Yaw Terminal app read:
//
//     https://yaw.sh/data/mcp-catalog.json
//
// Why one source: the website catalog page emits "Add to Yaw MCP" buttons
// carrying a `slug`, and both the Yaw Terminal app (yaw-install-handler.ts
// resolveSlug) and this CLI must accept the EXACT same slug set, or a button
// that works in the app silently fails in the CLI fallback. Keeping all three
// pointed at one static file is what guarantees slug parity.
//
// Both `yaw-mcp add <slug>` and `yaw-mcp try <slug>` resolve through here, so
// a catalog shape change is fixed in one place.

import { withoutControls } from "./ascii.js";
import { suggestCatalogSlugs } from "./catalog-search.js";
import { createStreamWriter } from "./logger.js";

const DEFAULT_CATALOG_URL = "https://yaw.sh/data/mcp-catalog.json";
/** Exported so the timeout test advances its fake clock by THIS value rather
 *  than a literal that silently desyncs the day the constant moves. */
export const FETCH_TIMEOUT_MS = 10_000;

/** The slug shape `add` and `try` gate on BEFORE touching the catalog:
 *  lowercase letters, digits and dashes, leading alphanumeric, 64 chars at
 *  most. One exported definition, because each verb used to carry a private
 *  copy and the two could only stay identical by accident; the catalog is
 *  the thing a slug names, so its resolver owns the shape. */
export const CATALOG_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A well-formed shell identifier -- the only thing that can be an env map
 *  key. Exported for the same reason as CATALOG_SLUG_RE: `add --env`, `set
 *  env.KEY=` and the catalog's requiredEnv filter below all write env keys,
 *  and `set` used to accept any non-empty name while `add` enforced this. */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A single required-env descriptor as the catalog stores it. */
export interface CatalogRequiredEnv {
  key: string;
  label?: string;
  placeholder?: string;
  docsUrl?: string;
  /** `true` marks a var the server runs WITHOUT -- one that only unlocks
   *  more of its tools (Terraform's TFE_TOKEN adds the 47 cloud tools to a
   *  9-tool local install). It is still declared, so `add` writes the key
   *  into the entry's env for the user to fill later, but its absence never
   *  blocks an add or a trial and never counts as a missing credential.
   *  Anything other than the boolean `true` (absent, `"true"`, `1`) reads as
   *  required: the gate is the safe default for a value that did not survive
   *  the wire, and the field is read by every client of one shared catalog,
   *  so the parse is deliberately strict rather than truthy. */
  optional?: boolean;
}

/** A raw catalog server entry (only the fields this resolver reads). */
export interface CatalogServer {
  slug: string;
  name?: string;
  description?: string;
  install?: { command?: string; runtime?: string; url?: string; type?: string };
  requiredEnv?: CatalogRequiredEnv[];
  repo?: string;
  homepage?: string;
  /** Published A-F grade from the Yaw MCP compliance suite. Typed as a bare
   *  string because this is remote data: normalizeCatalogGrade decides what
   *  is acceptable, rather than a cast asserting the wire was well-formed. */
  complianceGrade?: string;
}

/** The resolved launch shape `add`/`try` consume. command + args are split
 *  from the catalog's single `install.command` launch line via tokenizeCommand. */
export interface ResolvedCatalogServer {
  slug: string;
  name: string;
  command: string;
  args: string[];
  /** Names (not values) of env vars the server NEEDS: the catalog's
   *  `requiredEnv` entries minus the ones flagged `"optional": true`. Every
   *  gate downstream (`add`'s refusal, `try`'s, the ambient-env note) reads
   *  this list, so its meaning is unchanged by the optional flag: a server
   *  whose declared vars are all optional resolves with an EMPTY list here
   *  and gates exactly like one that declares nothing. */
  requiredEnvKeys: string[];
  /** Names of env vars the catalog declares with `"optional": true`. Kept
   *  apart from requiredEnvKeys rather than folded into it with a marker, so
   *  a consumer that only knows the required list keeps its old meaning.
   *  `add` seeds these into the entry's env (empty when unset) so the
   *  app's env editor and `yaw-mcp set` have a key to fill; nothing refuses
   *  on them. */
  optionalEnvKeys: string[];
  description?: string;
  source?: string;
  docUrl?: string;
  /** The catalog's published grade, A-F, or undefined when the catalog has
   *  none or the value did not survive normalizeCatalogGrade. `add` writes it
   *  into bundles.json so YAW_MCP_MIN_COMPLIANCE has something to gate on
   *  before the user has run `yaw-mcp audit` on the server themselves. */
  complianceGrade?: "A" | "B" | "C" | "D" | "F";
}

export type FetchCatalog = (url: string) => Promise<CatalogServer[]>;

/**
 * Quote-aware split of a catalog `install.command` launch line into
 * command + argv. The catalog stores the whole line as one string
 * (e.g. `npx -y @yawlabs/aws-mcp`, or `docker run -i --rm -e FOO ghcr.io/...`),
 * but a bundles.json entry needs command and args separate. Mirror of the
 * app's tokenizeCommand (yaw-install-handler.ts) and the website's
 * (catalog/index.html), so all three produce identical splits for every
 * BALANCED line -- which is every line a healthy catalog carries.
 *
 * ONE deliberate divergence: the unbalanced-quote throw below. Neither the
 * app's copy nor the website's has it -- there an unterminated quote simply
 * runs to end-of-line and the mangled token is kept -- so a quote-broken
 * install line is silently accepted by the app and hard-fails here. That is
 * an app-works/CLI-fails split of the kind the module header says this file
 * exists to prevent, and it is accepted anyway: writing the mangled argv into
 * bundles.json only moves the failure to spawn time, where it reads as a
 * missing binary rather than as a bad catalog entry. A line that trips this
 * is a CATALOG bug -- fix the install line rather than matching the app by
 * dropping the check.
 */
export function tokenizeCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      has = true;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (has) {
        out.push(cur);
        cur = "";
        has = false;
      }
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote !== null) {
    throw new Error(`Unbalanced quote in command: ${cmd}`);
  }
  if (has) out.push(cur);
  return out;
}

/** Age past which the catalog's own `generated_at` stamp earns a staleness
 *  note. The catalog is a static file regenerated by the yaw.sh site build,
 *  so a gap of weeks is normal cadence -- but a quarter-old snapshot handing
 *  out install lines deserves a heads-up: package names, launch commands and
 *  required env drift on that timescale. Advisory only; a stale catalog
 *  still resolves. */
export const CATALOG_STALE_AFTER_DAYS = 90;

/** Surface the catalog's `generated_at` stamp when it is old enough to
 *  matter. The parser used to read only `body.servers` and drop the one
 *  field that distinguishes a frozen catalog from a fresh one -- `add` and
 *  `try` would keep handing out an old snapshot's install lines forever with
 *  nothing anywhere able to say the source went stale. A missing, non-string
 *  or unparsable stamp stays silent (the field is optional), as does a
 *  future-dated one (clock skew is not staleness). Warns on stderr so the
 *  note never contaminates machine-read stdout, and never throws.
 *
 *  The date printed is formatted from the PARSED instant, never sliced out
 *  of the stamp: the stamp is remote text, and Date.parse accepts strings
 *  that are not plain dates (V8 skips a parenthesised comment, so
 *  `(<ESC>[2J) Jan 1 2020` parses), which let the catalog host write a
 *  terminal escape to stderr. toISOString cannot throw here -- a non-NaN
 *  Date.parse result is always a valid time value. */
function warnIfCatalogStale(body: unknown, opts: CatalogFetchDeps): void {
  const stamp = (body as { generated_at?: unknown } | null)?.generated_at;
  if (typeof stamp !== "string") return;
  const generated = Date.parse(stamp);
  if (Number.isNaN(generated)) return;
  const ageDays = Math.floor(((opts.now?.() ?? Date.now()) - generated) / 86_400_000);
  if (ageDays < CATALOG_STALE_AFTER_DAYS) return;
  const writeErr = createStreamWriter(process.stderr);
  const warn = opts.warn ?? ((line: string) => writeErr(`${line}\n`));
  warn(
    `yaw-mcp: note: the Yaw MCP catalog was generated ${new Date(generated).toISOString().slice(0, 10)} (${ageDays} days ago); its entries may be out of date.`,
  );
}

/** Test seams for defaultFetchCatalog's staleness note. Optional second
 *  parameter so the function stays assignable to FetchCatalog. */
export interface CatalogFetchDeps {
  /** Sink for the staleness note. Defaults to process.stderr. */
  warn?: (line: string) => void;
  /** Clock for the age computation. Defaults to Date.now. */
  now?: () => number;
}

/**
 * An EMPTY catalog URL means "not configured", not "fetch the empty string".
 * `YAW_MCP_CATALOG_URL=""` -- a CI variable declared with no value, an
 * `export YAW_MCP_CATALOG_URL=` line, a blank .env entry -- is not nullish, so
 * every `??` fallback upstream of here (add, try) handed "" straight through.
 * fetch("") then throws a bare `TypeError: Failed to parse URL from`, AND the
 * message-based rethrow gate defaultFetchCatalog used to carry
 * (`err.message.includes(url)`) was trivially TRUE for the empty string, so
 * the raw TypeError came back without even the friendly "could not reach the
 * Yaw MCP catalog" wrapper. That gate is a marker CLASS now (CatalogError), so
 * the wrapper holds even for a URL fetch itself refuses to parse -- but the
 * normalization still belongs here: "" is not a URL to attempt at all.
 *
 * Normalizing at this boundary (rather than at each call site) is what makes
 * the rule hold for every caller, including ones outside this repo's CLI.
 * Whitespace-only is treated the same way: it can never be a URL.
 */
export function normalizeCatalogUrl(url: string | undefined): string {
  return url !== undefined && url.trim() !== "" ? url : DEFAULT_CATALOG_URL;
}

/** Marks an error defaultFetchCatalog worded ITSELF -- every one of them
 *  already names the catalog and the URL, so the transport wrapper must
 *  rethrow them untouched rather than describing them a second time.
 *
 *  A marker class, not a message test. The old gate asked whether the message
 *  contained the url, which is also true of fetch's OWN URL-parse failure
 *  (`TypeError: Failed to parse URL from <url>`) -- so a malformed
 *  YAW_MCP_CATALOG_URL was rethrown raw, skipping the friendly wrapper and the
 *  `cause` detail this module promises for EVERY failure mode. The class
 *  cannot false-positive that way: only throws written here carry it. */
class CatalogError extends Error {}

/** Why a catalog URL cannot be fetched at all, or null when it can be tried.
 *
 *  A MALFORMED url and an UNREACHABLE one are different problems with
 *  different fixes, and undici reports them in a way that hid the difference:
 *  a scheme-less `cat.example/c.json` rejects with `TypeError: Failed to parse
 *  URL from ...` and an unsupported scheme (`ftp://`, `file://`) with a bare
 *  `TypeError: fetch failed` whose cause reads "unknown scheme" -- both of
 *  which fell into the transport branch below and came back as "could not
 *  reach the Yaw MCP catalog ... Check your network, then retry." The user
 *  then debugged a network that was never involved, on a request that was
 *  never made.
 *
 *  Deciding it HERE, with the URL parser rather than with the error text, is
 *  what makes the verdict stable: the branch below reads undici's wording,
 *  and undici rephrases across versions. Both shapes above are verified
 *  against the Node this ships on (22.x): `new URL` throws ERR_INVALID_URL for
 *  the first, and yields a non-http protocol for the second.
 *
 *  http/https only, because that is what fetch itself supports -- a `file://`
 *  catalog is a reasonable thing to want and simply does not work here, so it
 *  earns a message that says so instead of a network complaint. */
function catalogUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "it is not a URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return `its scheme is "${parsed.protocol.replace(":", "")}", and only http and https can be fetched`;
  }
  return null;
}

/** Fetch + shape-validate the catalog. Bounded by FETCH_TIMEOUT_MS. Throws a
 *  friendly Error on network / parse / shape failure. Injectable for tests. */
export async function defaultFetchCatalog(
  catalogUrl: string = DEFAULT_CATALOG_URL,
  deps: CatalogFetchDeps = {},
): Promise<CatalogServer[]> {
  // Every message below names `url`, so normalize before the first use -- an
  // empty string would otherwise produce "the catalog at  returned HTTP 404".
  const url = normalizeCatalogUrl(catalogUrl);
  // Before the request, not after the failure: a URL fetch cannot even parse
  // is a configuration typo, and reporting it as "could not reach ... check
  // your network" sends the user to debug a connection nothing attempted.
  const urlProblem = catalogUrlProblem(url);
  if (urlProblem !== null) {
    throw new CatalogError(
      `the Yaw MCP catalog URL "${url}" cannot be fetched -- ${urlProblem}. Fix the --catalog value or $YAW_MCP_CATALOG_URL, or unset it to use ${DEFAULT_CATALOG_URL}.`,
    );
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  let body: unknown;
  try {
    const res = await fetch(url, { signal: ac.signal, headers: { accept: "application/json" } });
    if (!res.ok) {
      throw new CatalogError(`the Yaw MCP catalog at ${url} returned HTTP ${res.status}.`);
    }
    // A 200 whose body isn't JSON is the captive-portal / corporate-proxy
    // shape: the request "succeeded" and returned an HTML login page. Left
    // unwrapped, the raw SyntaxError reaches the user as `yaw-mcp add:
    // Unexpected token '<', "<!DOCTYPE "... is not valid JSON` -- naming
    // neither the catalog nor the URL that produced it. Wrap it here so every
    // failure mode of this function carries the same "catalog at <url>" prefix
    // its docstring promises. An abort that lands while the BODY is streaming
    // also rejects here; rethrow that untouched so the outer catch keeps
    // reporting it as the timeout it is.
    try {
      body = await res.json();
    } catch (parseErr) {
      if (parseErr instanceof Error && parseErr.name === "AbortError") throw parseErr;
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      throw new CatalogError(`the Yaw MCP catalog at ${url} did not return valid JSON (${msg}).`);
    }
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new CatalogError(`timed out fetching the Yaw MCP catalog at ${url}.`);
    }
    // Anything thrown ABOVE already carries the "catalog at <url>" prefix, so
    // rethrow those untouched -- the marker CLASS is what tells them apart. A
    // message test (`err.message.includes(url)`) also matched fetch's own
    // `Failed to parse URL from <url>`, which is precisely a failure that
    // needs the wrapper below rather than a raw rethrow.
    if (err instanceof CatalogError) throw err;
    // Everything else is a TRANSPORT failure raised by fetch itself: offline,
    // DNS, connection refused, TLS, a proxy that drops the connection. undici
    // reports every one of them as a bare `TypeError: fetch failed`, which
    // names neither the catalog nor the URL -- so `yaw-mcp add <slug>` on a
    // laptop with no network printed exactly "yaw-mcp add: fetch failed".
    // That is the most common failure this function has, and it was the one
    // mode the wrapping above did not cover. The real reason lives on
    // `cause` (ECONNREFUSED, ENOTFOUND, ...); surface it.
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : null;
    const detail = cause ?? (err instanceof Error ? err.message : String(err));
    throw new CatalogError(
      `could not reach the Yaw MCP catalog at ${url} (${detail}). Check your network, then retry.`,
    );
  } finally {
    clearTimeout(timer);
  }
  const servers = (body as { servers?: unknown } | null)?.servers;
  if (!Array.isArray(servers)) {
    throw new CatalogError(`the Yaw MCP catalog at ${url} was not in the expected shape.`);
  }
  warnIfCatalogStale(body, deps);
  return servers.filter(
    (s): s is CatalogServer => typeof s === "object" && s !== null && typeof (s as CatalogServer).slug === "string",
  );
}

/** defaultFetchCatalog with its staleness note routed to `warn`, as a plain
 *  FetchCatalog. The one-argument call every command used to make dropped
 *  the deps, so the note always hit real process.stderr -- past the `err`
 *  writer the command had been handed. */
export function withWarnSink(warn: ((line: string) => void) | undefined): FetchCatalog {
  return (url) => defaultFetchCatalog(url, warn ? { warn } : {});
}

/** True for an entry `add` and `try` refuse as remote (HTTP): one with an
 *  install URL, `"type": "remote"`, or a runtime that names a transport
 *  instead of a launcher. One definition, shared with `yaw-mcp search`, whose
 *  "remote -- add by hand" tag is a promise about what the resolver below
 *  will do with the same entry. */
export function isRemoteCatalogEntry(entry: CatalogServer): boolean {
  const install = entry.install ?? {};
  const runtime = typeof install.runtime === "string" ? install.runtime.toLowerCase() : "";
  return Boolean(install.url) || install.type === "remote" || /^(remote|https?|sse|url)$/.test(runtime);
}

/** The env var NAMES an entry declares, split by the `optional` flag:
 *  `required` is what the resolver below gates on, `optional` is declared and
 *  never gated on. Shared with `yaw-mcp search` so the listing and the add
 *  cannot disagree about one entry.
 *
 *  One pass over `requiredEnv`. The key filter is the same for both halves
 *  (only a well-formed shell identifier can be written into an env map), and
 *  the flag is read as `=== true`: this is remote data, and a truthy test
 *  would let `"false"` -- a string a hand edit of the catalog could plausibly
 *  leave -- lift a var out of the gate. A key listed twice with the flag
 *  disagreeing is a catalog bug; required wins, so the key is gated on AND
 *  never printed as both at once. An element that is not an object (a bare
 *  string, null) is skipped. */
export function catalogEnvKeys(entry: CatalogServer): { required: string[]; optional: string[] } {
  const required: string[] = [];
  const optional: string[] = [];
  const raw: unknown = entry.requiredEnv;
  if (Array.isArray(raw)) {
    for (const e of raw as unknown[]) {
      const key = e && typeof e === "object" ? (e as { key?: unknown }).key : undefined;
      if (typeof key !== "string" || !ENV_KEY_RE.test(key)) continue;
      ((e as { optional?: unknown }).optional === true ? optional : required).push(key);
    }
  }
  return { required, optional: optional.filter((k) => !required.includes(k)) };
}

/**
 * Resolve a catalog slug to a concrete launch shape. Refuses remote/HTTP
 * servers (they have no stdio spawn command) the same way the app's
 * resolveSlug does. Throws a friendly Error on miss / remote / empty command.
 */
export async function resolveCatalogSlug(
  slug: string,
  opts: {
    catalogUrl?: string;
    fetchCatalog?: FetchCatalog;
    /** Sink for the default fetcher's staleness note (CatalogFetchDeps.warn).
     *  A command passes its own stderr writer so the note lands where the
     *  command's other diagnostics do, instead of on the real process.stderr
     *  behind an injected `err`. Ignored when `fetchCatalog` is injected: a
     *  custom fetcher owns its own diagnostics. */
    warn?: (line: string) => void;
  } = {},
): Promise<ResolvedCatalogServer> {
  // normalizeCatalogUrl, not `??`: an override that is set-but-empty (the
  // YAW_MCP_CATALOG_URL="" shape the CLI reads into this option) must fall
  // back to the default instead of being fetched.
  const url = normalizeCatalogUrl(opts.catalogUrl);
  const fetchCatalog = opts.fetchCatalog ?? withWarnSink(opts.warn);
  const servers = await fetchCatalog(url);
  const entry = servers.find((s) => s.slug === slug);
  if (!entry) {
    // The catalog is already fetched, so the suggestion costs nothing extra.
    // A miss that only names a URL is a dead end in a terminal: the link is
    // not clickable, and the user cannot see the list without leaving.
    // withoutControls: a suggested slug is fetched text, and this message is
    // printed to the terminal by the verb that called.
    const near = suggestCatalogSlugs(slug, servers, 3).map(withoutControls);
    const hint =
      near.length > 0
        ? ` Did you mean: ${near.join(", ")}? Or run \`yaw-mcp search ${slug}\`.`
        : ` Run \`yaw-mcp search ${slug}\` to look for it, or browse https://yaw.sh/mcp/catalog/.`;
    throw new Error(`no server with slug "${slug}" in the Yaw MCP catalog.${hint}`);
  }

  const install = entry.install ?? {};
  // A remote/HTTP server has no stdio spawn command; refuse rather than
  // tokenize a URL into a broken entry. Matches the app's resolveSlug.
  if (isRemoteCatalogEntry(entry)) {
    throw new Error(
      `"${slug}" is a remote (HTTP) server, which has no stdio command to spawn. Add it by hand to ~/.yaw-mcp/bundles.json with "type": "remote", its "url", and a "headers" block for any auth token (values may use \${secret:NAME}).`,
    );
  }
  const cmdStr = typeof install.command === "string" ? install.command.trim() : "";
  if (!cmdStr) {
    throw new Error(`catalog entry "${slug}" has no install command.`);
  }
  const tokens = tokenizeCommand(cmdStr);
  const [command, ...args] = tokens;
  // Guard the COMMAND token, not the token count. `tokens.length === 0` cannot
  // happen here -- cmdStr is already non-blank, and every non-blank line yields
  // at least one token -- while the degenerate case that CAN happen slipped
  // through it: a quoted-empty launch line (`"" -y foo`, or a bare `""`)
  // tokenizes to a first token of "", which was written into bundles.json as a
  // server with no command at all and then failed opaquely at spawn time.
  if (!command) {
    throw new Error(`catalog entry "${slug}" install command was empty.`);
  }

  const { required: requiredEnvKeys, optional: optionalOnly } = catalogEnvKeys(entry);

  const source =
    typeof entry.repo === "string" ? entry.repo : typeof entry.homepage === "string" ? entry.homepage : undefined;
  return {
    slug,
    name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : slug,
    command,
    args,
    requiredEnvKeys,
    optionalEnvKeys: optionalOnly,
    description: typeof entry.description === "string" ? entry.description : undefined,
    source,
    docUrl: source,
    complianceGrade: normalizeCatalogGrade(entry.complianceGrade),
  };
}

/** Accept a catalog grade only when it is exactly one of the A-F letters.
 *
 *  Deliberately STRICTER than compliance.ts's classifyGrade, which keeps an
 *  unrecognized letter as a distinct "unrecognized" signal rather than
 *  collapsing it to ungraded. That signal is worth having for a value in the
 *  user's OWN bundles.json, where a garbled grade plausibly means tampering
 *  or a bad hand-edit and the user should be told. It is not worth having
 *  here: this value arrives over the network and is about to be written into
 *  that same file, so anything unexpected is catalog corruption, and copying
 *  it in would manufacture the very tamper signal the other path exists to
 *  report. Unknown becomes ungraded, and ungraded passes. */
function normalizeCatalogGrade(raw: unknown): "A" | "B" | "C" | "D" | "F" | undefined {
  if (typeof raw !== "string") return undefined;
  const up = raw.trim().toUpperCase();
  return up === "A" || up === "B" || up === "C" || up === "D" || up === "F" ? up : undefined;
}

export { DEFAULT_CATALOG_URL };
