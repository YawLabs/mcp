// `yaw-mcp foundry export` -- fold the opt-in harvest (~/.yaw-mcp/foundry.jsonl,
// written when YAW_MCP_FOUNDRY is on) into a checked-in routing-regression
// corpus that the foundry-routing.test.ts gate consumes.
//
// This is a MAINTAINER command: it snapshots the local server catalog (from
// bundles.json) so the corpus is self-contained and the BM25 floor can be
// replayed by the local test suite without a live config. See foundry-corpus.ts for what the
// gate measures (a BM25-floor regression check on real intents, NOT a
// correctness oracle).
//
// Exit codes. These follow the CLI-wide convention stated in index.ts: 2 is
// reserved for an argv/usage error (emitted by the shared parse-then-dispatch
// tail, never by the runner below), 1 is any runtime failure.
//   0  corpus written
//   1  nothing to export -- no harvest file, no parseable traces, or no usable
//      entries after folding (every trace's `chosen` is unknown to the local
//      server catalog, or all tokens were empty); or the default --out from
//      a cwd that is not the repo root
//   2  bad argv (from parseFoundryArgs, via index.ts)

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fallbackToolsFor } from "./fallback-tools.js";
import { FOUNDRY_FILENAME } from "./foundry.js";
import {
  buildCorpusFromTraces,
  DEFAULT_CORPUS_CAP,
  FOUNDRY_TOP3_FLOOR,
  parseTraceLines,
  scoreCorpus,
  traceDropReason,
} from "./foundry-corpus.js";
import { loadLocalBundles, probeProjectTrust, projectFileIsHonoured } from "./local-bundles.js";
import { createStreamWriter } from "./logger.js";
import { userConfigDir } from "./paths.js";
import { loadState, statePath } from "./persistence.js";
import type { RankableServer } from "./relevance.js";

/** Default corpus destination, relative to the repo root. The parser's
 *  default and the usage text below both read it; runFoundryExport refuses
 *  it when the cwd is not the repo root (see isRepoRoot). The routing gate
 *  (src/tests/foundry-routing.test.ts) does NOT: it loads FOUNDRY_FIXTURE
 *  from src/tests/foundry-fixture.ts, resolved from a module URL so it works
 *  from any cwd. Exported so foundry-cmd.test.ts can pin this against that
 *  same FOUNDRY_FIXTURE -- move either one alone and that test fails, instead
 *  of `foundry export` writing where the gate never looks and routing going
 *  un-gated. */
export const DEFAULT_OUT = path.join("src", "tests", "fixtures", "foundry-corpus.json");

/** The package name whose checkout DEFAULT_OUT is relative to. */
const REPO_PACKAGE_NAME = "@yawlabs/mcp";

/** True when `dir` is a yaw-mcp checkout's root: its package.json names this
 *  package. DEFAULT_OUT resolves against the cwd, so from anywhere else it
 *  used to create a stray src/tests/fixtures/foundry-corpus.json there, exit
 *  0, and leave the routing gate dormant. */
export function isRepoRoot(dir: string): boolean {
  try {
    const pkg: unknown = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    return typeof pkg === "object" && pkg !== null && (pkg as { name?: unknown }).name === REPO_PACKAGE_NAME;
  } catch {
    return false;
  }
}

export interface ParsedFoundryArgs {
  action: "export";
  out: string;
  cap: number;
  json: boolean;
}

export const FOUNDRY_USAGE = `Usage: yaw-mcp foundry export [--out <path>] [--cap <n>] [--json]

  Fold the opt-in dispatch harvest (~/.yaw-mcp/foundry.jsonl) into a routing
  regression corpus consumed by the foundry-routing test gate. Maintainer
  command: requires a local bundles.json for the server-catalog snapshot.

  --out <path>   Where to write the corpus (default: ${DEFAULT_OUT},
                 which needs the yaw-mcp repo root as the cwd).
  --cap <n>      Max entries, stratified by chosen server (default: ${DEFAULT_CORPUS_CAP}).
  --json         Emit a machine-readable summary instead of text.`;

// `help: true` is the ONLY signal that `error` carries the usage text rather
// than a real argv complaint, and index.ts's shared run() tail branches on
// exactly that flag (stdout, exit 0) as it does for every sibling parser. It
// used to re-derive help by comparing `error === FOUNDRY_USAGE` -- and kept
// doing so after this flag existed, spreading its verdict OVER the flag -- so
// `foundry --help` became a usage ERROR (stderr, exit 2) the moment any site
// appended so much as a newline to the help body. Branch on the flag, never
// on string identity; cli-dispatch.test.ts runs the built CLI to pin it.
export function parseFoundryArgs(
  argv: string[],
): { ok: true; options: ParsedFoundryArgs } | { ok: false; error: string; help?: boolean } {
  let action: "export" | undefined;
  let out = DEFAULT_OUT;
  let cap = DEFAULT_CORPUS_CAP;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return { ok: false, error: FOUNDRY_USAGE, help: true };
    if (a === "--json") {
      json = true;
    } else if (a === "--out") {
      const v = argv[++i];
      // A value that starts with "-" is the NEXT flag, not a path: `--out
      // --json` used to write a corpus to a file named "--json".
      if (!v || v.startsWith("-"))
        return { ok: false, error: `yaw-mcp foundry: --out needs a path\n\n${FOUNDRY_USAGE}` };
      out = v;
    } else if (a === "--cap") {
      const raw = argv[++i];
      // Plain decimal digits only. Number() also reads "0x10" and "1e3", and
      // a fraction below 1 used to floor to a cap of 0 -- every entry capped
      // away, then reported as a harvest with no usable entries.
      const v = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(v) || v < 1)
        return {
          ok: false,
          error: `yaw-mcp foundry: --cap needs a positive integer${raw === undefined ? "" : `, got "${raw}"`}\n\n${FOUNDRY_USAGE}`,
        };
      cap = v;
    } else if (a.startsWith("-")) {
      return { ok: false, error: `yaw-mcp foundry: unknown argument "${a}"\n\n${FOUNDRY_USAGE}` };
    } else if (action === undefined) {
      if (a !== "export")
        return { ok: false, error: `yaw-mcp foundry: unknown action "${a}" (only "export")\n\n${FOUNDRY_USAGE}` };
      action = a;
    } else {
      return { ok: false, error: `yaw-mcp foundry: unexpected extra argument "${a}"\n\n${FOUNDRY_USAGE}` };
    }
  }
  if (action === undefined) return { ok: false, error: `yaw-mcp foundry: missing action.\n\n${FOUNDRY_USAGE}` };
  return { ok: true, options: { action, out, cap, json } };
}

export interface FoundryExportOptions {
  out: string;
  cap: number;
  json: boolean;
  home?: string;
  /** Directory both the bundles.json lookup and a RELATIVE `out` resolve
   *  against. Defaults to process.cwd(); `out` used to resolve against
   *  process.cwd() unconditionally, so this knob moved the catalog lookup
   *  without moving the file it produced. */
  cwd?: string;
  // Test hooks: inject the harvested blob + server catalog to bypass fs/bundles.
  readTraces?: () => string | null;
  loadServers?: () => Promise<RankableServer[]>;
  write?: (s: string) => void;
  writeErr?: (s: string) => void;
}

// The production catalog snapshot. Exported for tests: every runFoundryExport
// test injects `loadServers`, so this -- the path a maintainer actually runs --
// had no coverage at all, which is how the empty-tools snapshot the hydration
// below fixes went unnoticed.
export async function defaultLoadServers(cwd: string | undefined, home: string): Promise<RankableServer[]> {
  return (await loadServerCatalog(cwd, home)).servers;
}

/** The catalog plus WHERE it came from, so the empty-corpus diagnostic can
 *  name a missing bundles.json instead of reporting "0 servers" -- which
 *  reads as "your catalog is empty" when the truth is "no catalog was found
 *  at any of the paths the loader consults". `bundlesPath` is null when no
 *  file was found (a present-but-malformed file still names its path, and
 *  its own warnings explain the empty server list).
 *
 *  `untrustedProjectPath` is set when bundlesPath is null BECAUSE the only
 *  file present is a project bundles.json the user has not approved: the
 *  loader skips it, so "no bundles.json found" would be false for a file that
 *  sits right there. Probed separately because loadLocalBundles reports the
 *  verdict only as warning prose. */
async function loadServerCatalog(
  cwd: string | undefined,
  home: string,
): Promise<{
  servers: RankableServer[];
  bundlesPath: string | null;
  consultedPaths: string[];
  untrustedProjectPath: string | null;
}> {
  const { config, path: bundlesPath, consultedPaths } = await loadLocalBundles({ cwd, home });
  let untrustedProjectPath: string | null = null;
  if (bundlesPath === null && consultedPaths.length > 1) {
    const probe = await probeProjectTrust({ cwd, home });
    if (probe.path !== null && probe.status !== "none" && !projectFileIsHonoured(probe)) {
      untrustedProjectPath = probe.path;
    }
  }
  // Give each server the tool list a COLD server ranks on, in the order
  // ConnectServer.rankableTools (server.ts) resolves it: the persisted learned
  // list, else the bundled list fallback-tools.ts keeps for a few well-known
  // servers. There is no live branch -- nothing is connected in a CLI run --
  // so a server that was connected when it was dispatched to can still
  // snapshot a different list than the one that produced `chosen`.
  //
  // bundles.json's loader does not carry `toolCache` through its field
  // whitelist, so a snapshot built from the config alone gives every server
  // `tools: []` -- and FIELD_WEIGHTS (relevance.ts) scores toolName at 2.0
  // (tied with namespace) and toolDescription at 1.0, while `description` is
  // absent on most entries. Without this the corpus replays the BM25 floor
  // against a catalog missing its two heaviest fields, i.e. NOT the catalog
  // that produced `chosen`, which is the corpus's whole premise.
  //
  // state.json is keyed by namespace, and loadState drops entries older than
  // TOOLCACHE_TTL_MS on the way in -- so a renamed server, or a stale state
  // file, snapshots empty unless fallback-tools.ts knows the image or binary
  // it launches. runFoundryExport counts the tool-less servers so that is
  // visible instead of silent.
  const state = await loadState(statePath(userConfigDir(home)));
  const servers = (config?.servers ?? []).map((s) => ({
    namespace: s.namespace,
    name: s.name,
    description: s.description,
    tools: coldToolsFor(s, state.toolCache[s.namespace]?.tools),
  }));
  return { servers, bundlesPath, consultedPaths, untrustedProjectPath };
}

/** The cold-server tool list for one bundles.json entry. Same order as
 *  ConnectServer.rankableTools without its live branch: the learned list
 *  wins, even EMPTY (the server was spawned and offered nothing, which is an
 *  observation), so only an entry with no learned list takes the bundled
 *  one. */
function coldToolsFor(
  server: { command?: string; args?: string[] },
  learned: RankableServer["tools"] | undefined,
): RankableServer["tools"] {
  if (learned !== undefined) return learned;
  const bundled = fallbackToolsFor(server);
  return bundled ? [...bundled] : [];
}

export async function runFoundryExport(opts: FoundryExportOptions): Promise<{ exitCode: number; lines: string[] }> {
  const write = opts.write ?? createStreamWriter(process.stdout);
  const writeErr = opts.writeErr ?? createStreamWriter(process.stderr);
  const lines: string[] = [];
  const print = (s = ""): void => {
    lines.push(s);
    write(`${s}\n`);
  };
  const printErr = (s: string): void => {
    lines.push(s);
    writeErr(`${s}\n`);
  };

  // Checked before any work, so a maintainer in the wrong directory learns it
  // without a stray fixture tree to clean up. Compared NORMALIZED: DEFAULT_OUT
  // is built with path.join, so on Windows it carries backslashes and a
  // maintainer typing the same path with forward slashes -- exactly what the
  // usage text prints -- would slip past a raw string compare.
  const cwd = opts.cwd ?? process.cwd();
  if (path.normalize(opts.out) === path.normalize(DEFAULT_OUT) && !isRepoRoot(cwd)) {
    printErr(
      `yaw-mcp foundry: the default --out (${DEFAULT_OUT}) is relative to the yaw-mcp repo root, and ${cwd} is not one. Run from the repo root, or pass --out <path>.`,
    );
    return { exitCode: 1, lines };
  }

  const home = opts.home ?? homedir();
  const harvestPath = path.join(userConfigDir(home), FOUNDRY_FILENAME);

  // Only "there is no file" (ENOENT, or ENOTDIR on a path component) means no
  // harvest. Any other read error -- EACCES, EISDIR, EBUSY -- is about a file
  // that EXISTS, and answering it with "set YAW_MCP_FOUNDRY=1 and dispatch
  // first" sends the maintainer off to produce a harvest they already have.
  let blob: string | null;
  if (opts.readTraces) {
    blob = opts.readTraces();
  } else {
    try {
      blob = readFileSync(harvestPath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        printErr(
          `yaw-mcp foundry: could not read the harvest at ${harvestPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return { exitCode: 1, lines };
      }
      blob = null;
    }
  }

  if (blob === null) {
    printErr(`yaw-mcp foundry: no harvest at ${harvestPath}. Set YAW_MCP_FOUNDRY=1 and dispatch first.`);
    return { exitCode: 1, lines };
  }

  const traces = parseTraceLines(blob);
  if (traces.length === 0) {
    printErr(`yaw-mcp foundry: ${harvestPath} has no parseable traces.`);
    return { exitCode: 1, lines };
  }

  let servers: RankableServer[];
  // Where the catalog came from, for the diagnostic below. Only the production
  // loader can report "no bundles.json at all"; an injected catalog is
  // whatever the caller passed, so an empty one really is 0 servers.
  let catalogNote: string;
  if (opts.loadServers) {
    servers = await opts.loadServers();
    catalogNote = `${servers.length} ${servers.length === 1 ? "server" : "servers"}`;
  } else {
    const catalog = await loadServerCatalog(opts.cwd, home);
    servers = catalog.servers;
    if (catalog.untrustedProjectPath !== null) {
      // bundlesPath null with an untrusted project file means the user-global
      // file is absent too (it would have loaded otherwise), so the project
      // file is the whole story -- and `yaw-mcp trust` the fix.
      const others = catalog.consultedPaths.filter((p) => p !== catalog.untrustedProjectPath);
      catalogNote = `${catalog.untrustedProjectPath} is not approved, so it was skipped -- run \`yaw-mcp trust\` to approve it${others.length > 0 ? `; no bundles.json at ${others.join(" or ")}` : ""}`;
    } else {
      catalogNote =
        catalog.bundlesPath === null
          ? `no bundles.json found -- looked for ${catalog.consultedPaths.join(" and ")}`
          : `${servers.length} ${servers.length === 1 ? "server" : "servers"} in ${catalog.bundlesPath}`;
    }
  }
  const corpus = buildCorpusFromTraces(traces, servers, { cap: opts.cap });

  if (corpus.entries.length === 0) {
    // Name BOTH ways a trace folds to nothing (the header lists both), counted
    // by the same rule buildCorpusFromTraces applied. This used to blame the
    // catalog alone, so a harvest of empty token bags read as "none of the
    // chosen servers are in the local catalog".
    const known = new Set(servers.map((s) => s.namespace));
    let unknownChosen = 0;
    let emptyTokens = 0;
    for (const t of traces) {
      const reason = traceDropReason(t, known);
      if (reason === "unknown-chosen") unknownChosen++;
      else if (reason === "empty-tokens") emptyTokens++;
    }
    printErr(
      `yaw-mcp foundry: ${traces.length} ${traces.length === 1 ? "trace" : "traces"} but 0 usable entries -- ${unknownChosen} chose a server that is not in the local catalog (${catalogNote}) and ${emptyTokens} carried no tokens.`,
    );
    // 1, not 2: this is a runtime outcome (the harvest and the catalog do not
    // overlap), and 2 means "you typed the command wrong" everywhere else in
    // the CLI. A wrapper script keying on 2 to re-print usage was being told
    // to do that for a perfectly well-formed invocation.
    return { exitCode: 1, lines };
  }

  // A snapshot server with no tools is indexed on its namespace, name and
  // description only, so any
  // intent phrased in tool vocabulary ("create issue") scores near zero
  // against it and drags the measured floor down for reasons that have
  // nothing to do with the ranker. Say so rather than letting the maintainer
  // read it as a bad corpus.
  const toolless = servers.filter((s) => s.tools.length === 0).length;
  if (toolless > 0) {
    // "snapshot servers" is a hardcoded plural, so it needs the direct count to
    // be two or more: `1 snapshot servers` is the same "1 tools" bug the
    // count-plurals scan exists for, and `${toolless}/${servers.length} ...`
    // reads as "0/1 snapshot servers" whenever the corpus holds one server.
    printErr(
      `yaw-mcp foundry: warning -- ${toolless}/${servers.length} snapshot ${servers.length === 1 ? "server" : "servers"} ${servers.length === 1 ? "carries" : "carry"} no tools (no entry in ~/.yaw-mcp/state.json, or it aged past the tool-cache TTL, and no bundled fallback list for that server). Those rank on namespace, name and description only, which depresses the accuracy printed below; activate them once and re-export.`,
    );
  }

  const outPath = path.resolve(cwd, opts.out);
  mkdirSync(path.dirname(outPath), { recursive: true });
  // Indent 2 for a reviewable diff when the fixture is committed. Verified
  // against biome 2.4.16: `biome check` WOULD reformat this (it collapses the
  // short `tokens` arrays onto one line), which would red the lint gate the
  // moment a real corpus lands under src/. biome.json therefore excludes
  // src/tests/fixtures/*.json -- keep the two in step if either moves.
  writeFileSync(outPath, `${JSON.stringify(corpus, null, 2)}\n`, "utf8");

  const score = scoreCorpus(corpus);
  // The routing gate (foundry-routing.test.ts) fails when top-3 is below
  // FOUNDRY_TOP3_FLOOR. Say so HERE, at export time, rather than letting a
  // maintainer commit a corpus that reds `npm test` with no warning --
  // the fixtures README only tells them to ratchet the floor UP.
  const belowFloor = score.top3 < FOUNDRY_TOP3_FLOOR;
  if (opts.json) {
    print(
      JSON.stringify(
        {
          out: outPath,
          entries: corpus.entries.length,
          servers: corpus.servers.length,
          toollessServers: toolless,
          fromTraces: traces.length,
          top1: score.top1,
          top3: score.top3,
          floor: FOUNDRY_TOP3_FLOOR,
          belowFloor,
        },
        null,
        2,
      ),
    );
    return { exitCode: 0, lines };
  }

  print(
    `Wrote ${corpus.entries.length} ${corpus.entries.length === 1 ? "entry" : "entries"} (from ${traces.length} ${
      traces.length === 1 ? "trace" : "traces"
    }) to ${outPath}`,
  );
  print(
    `BM25-floor accuracy on this corpus: top-1 ${(score.top1 * 100).toFixed(1)}%, top-3 ${(score.top3 * 100).toFixed(1)}%`,
  );
  if (belowFloor) {
    printErr(
      `yaw-mcp foundry: warning -- top-3 ${(score.top3 * 100).toFixed(1)}% is BELOW the routing gate floor (${(FOUNDRY_TOP3_FLOOR * 100).toFixed(0)}%, FOUNDRY_TOP3_FLOOR in foundry-corpus.ts). Committing this fixture will fail foundry-routing.test.ts; harvest more traces or lower the floor deliberately.`,
    );
  }
  return { exitCode: 0, lines };
}
