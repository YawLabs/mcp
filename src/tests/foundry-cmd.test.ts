import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fallbackToolsFor } from "../fallback-tools.js";
import { FOUNDRY_FILENAME } from "../foundry.js";
import {
  DEFAULT_OUT,
  defaultLoadServers,
  FOUNDRY_USAGE,
  isRepoRoot,
  parseFoundryArgs,
  runFoundryExport,
} from "../foundry-cmd.js";
import { DEFAULT_CORPUS_CAP, FOUNDRY_CORPUS_VERSION, FOUNDRY_TOP3_FLOOR } from "../foundry-corpus.js";
import { localBundlesPath } from "../local-bundles.js";
import { CONFIG_DIRNAME, userConfigDir } from "../paths.js";
import { STATE_SCHEMA_VERSION, statePath } from "../persistence.js";
import type { RankableServer } from "../relevance.js";
import { FOUNDRY_FIXTURE, REPO_ROOT } from "./foundry-fixture.js";

const SERVERS: RankableServer[] = [
  { namespace: "github", name: "GitHub", description: "issues pull requests", tools: [{ name: "create_issue" }] },
  { namespace: "slack", name: "Slack", description: "channels messages", tools: [{ name: "post_message" }] },
];

describe("parseFoundryArgs", () => {
  it("parses `export` with defaults", () => {
    const p = parseFoundryArgs(["export"]);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.options.action).toBe("export");
      // PIN the defaults, don't just prove cap is positive. `out` is the path
      // the routing gate loads its fixture from, so a silent change here
      // un-gates routing with the whole suite still green.
      expect(p.options.cap).toBe(DEFAULT_CORPUS_CAP);
      expect(p.options.out).toBe(DEFAULT_OUT);
      expect(p.options.json).toBe(false);
    }
  });

  it("DEFAULT_OUT names the same file the routing gate loads", () => {
    // foundry-routing.test.ts loads FOUNDRY_FIXTURE, not DEFAULT_OUT, so this
    // is the one place the two are tied together. Both sides import the gate's
    // path from foundry-fixture.ts, so moving either the gate's fixture or
    // DEFAULT_OUT alone fails here.
    expect(resolve(REPO_ROOT, DEFAULT_OUT)).toBe(resolve(FOUNDRY_FIXTURE));
  });

  it("flags --help with a `help` discriminant rather than by the error string", () => {
    // index.ts used to recover the help case by `error === FOUNDRY_USAGE`, so
    // appending anything to the usage body at one site turned `foundry --help`
    // into a stderr dump at exit 2. The flag is the signal.
    for (const flag of ["--help", "-h"]) {
      const p = parseFoundryArgs([flag]);
      expect(p.ok).toBe(false);
      if (!p.ok) {
        expect(p.help).toBe(true);
        expect(p.error).toBe(FOUNDRY_USAGE);
      }
    }
    // A genuine argv error must never read as help, even though it embeds the
    // same usage text.
    const bad = parseFoundryArgs(["export", "--nope"]);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.help).toBeUndefined();
  });

  it("parses --out / --cap / --json", () => {
    const p = parseFoundryArgs(["export", "--out", "x.json", "--cap", "50", "--json"]);
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.options.out).toBe("x.json");
      expect(p.options.cap).toBe(50);
      expect(p.options.json).toBe(true);
    }
  });

  it("rejects an unknown action, a bad cap, and a missing action", () => {
    expect(parseFoundryArgs(["wat"]).ok).toBe(false);
    expect(parseFoundryArgs(["export", "--cap", "-1"]).ok).toBe(false);
    expect(parseFoundryArgs([]).ok).toBe(false);
  });

  it("rejects a --cap that is not a plain positive integer, echoing it", () => {
    // 0.5 used to pass the `> 0` check and floor to a cap of 0, which capped
    // every entry away and then blamed the catalog; Number() also read the
    // hex and exponent spellings.
    for (const bad of ["0.5", "0", "2.5", "0x10", "1e3", "abc", ""]) {
      const p = parseFoundryArgs(["export", "--cap", bad]);
      expect(p.ok, `--cap ${JSON.stringify(bad)}`).toBe(false);
      if (!p.ok) {
        expect(p.error).toContain("--cap needs a positive integer");
        expect(p.error).toContain(`got "${bad}"`);
        expect(p.help).toBeUndefined();
      }
    }
    const missing = parseFoundryArgs(["export", "--cap"]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("--cap needs a positive integer\n");
    const one = parseFoundryArgs(["export", "--cap", "1"]);
    expect(one.ok && one.options.cap).toBe(1);
  });

  it("does not take the next flag as the --out path", () => {
    // `--out --json` used to write the corpus to a file named "--json".
    const p = parseFoundryArgs(["export", "--out", "--json"]);
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.error).toContain("--out needs a path");
    expect(parseFoundryArgs(["export", "--out"]).ok).toBe(false);
  });
});

describe("runFoundryExport", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yaw-foundry-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const silent = { write: () => {}, writeErr: () => {} };

  it("writes a corpus from injected traces + server catalog", async () => {
    const out = join(dir, "corpus.json");
    // A mixed harvest: rows written before `loaded` existed, and a current row
    // whose pick (github) failed to start and was served by slack. The
    // corpus folds on `chosen` either way.
    const blob = [
      JSON.stringify({ tokens: ["issue", "pull"], chosen: "github" }),
      JSON.stringify({ tokens: ["pull", "issue"], chosen: "github", loaded: "slack" }), // dedups -> weight 2
      JSON.stringify({ tokens: ["message", "channels"], chosen: "slack" }),
    ].join("\n");
    const r = await runFoundryExport({
      out,
      cap: 500,
      json: true,
      readTraces: () => blob,
      loadServers: async () => SERVERS,
      ...silent,
    });
    expect(r.exitCode).toBe(0);
    const corpus = JSON.parse(readFileSync(out, "utf8"));
    expect(corpus.version).toBe(FOUNDRY_CORPUS_VERSION);
    expect(corpus.servers).toHaveLength(2);
    const gh = corpus.entries.find((e: { chosen: string }) => e.chosen === "github");
    expect(gh.weight).toBe(2);
  });

  it("warns at export time when the corpus scores below the routing-gate floor", async () => {
    // foundry-routing.test.ts fails on a committed fixture below
    // FOUNDRY_TOP3_FLOOR; the fixture README only says to ratchet the floor
    // UP, so an export could land below it with no warning until `npm test`
    // went red. Traces whose tokens name NEITHER server's vocabulary rank
    // both near-zero, so top-3 for these two chosen servers is well under the
    // floor.
    const out = join(dir, "corpus.json");
    const blob = [
      JSON.stringify({ tokens: ["zzz", "qqq"], chosen: "github" }),
      JSON.stringify({ tokens: ["yyy", "www"], chosen: "slack" }),
    ].join("\n");
    const errs: string[] = [];
    const r = await runFoundryExport({
      out,
      cap: 500,
      json: false,
      readTraces: () => blob,
      loadServers: async () => SERVERS,
      write: () => {},
      writeErr: (s) => errs.push(s),
    });
    expect(r.exitCode).toBe(0);
    expect(errs.join("")).toContain("BELOW the routing gate floor");
    // --json carries the floor and the verdict so a script can gate on it.
    const jsonLines: string[] = [];
    await runFoundryExport({
      out,
      cap: 500,
      json: true,
      readTraces: () => blob,
      loadServers: async () => SERVERS,
      write: (s) => jsonLines.push(s),
      writeErr: () => {},
    });
    const summary = JSON.parse(jsonLines.join(""));
    expect(summary.floor).toBe(FOUNDRY_TOP3_FLOOR);
    // The premise, stated: these traces really do score under the floor, so
    // the verdict above is not the floor having been ratcheted past them.
    expect(summary.top3).toBeLessThan(FOUNDRY_TOP3_FLOOR);
    expect(summary.belowFloor).toBe(true);
  });

  it("exits 1 when there is no harvest file", async () => {
    const r = await runFoundryExport({
      out: join(dir, "c.json"),
      cap: 500,
      json: false,
      readTraces: () => null,
      loadServers: async () => SERVERS,
      ...silent,
    });
    expect(r.exitCode).toBe(1);
  });

  it("exits 1 (runtime failure, not a usage error) when no chosen server is in the local catalog", async () => {
    // Used to be 2, which the rest of the CLI reserves for an argv error --
    // a well-formed invocation must never claim the user mistyped it.
    const r = await runFoundryExport({
      out: join(dir, "c.json"),
      cap: 500,
      json: false,
      readTraces: () => JSON.stringify({ tokens: ["a", "b", "c"], chosen: "unknown" }),
      loadServers: async () => SERVERS,
      ...silent,
    });
    expect(r.exitCode).toBe(1);
  });

  it("names both drop reasons in the zero-entries message, not just the catalog mismatch", async () => {
    // buildCorpusFromTraces also drops every trace with an empty token bag
    // (the header lists both causes), but the message blamed the catalog
    // alone -- a harvest of empty bags read as "none of the chosen servers
    // are in the local catalog".
    const errs: string[] = [];
    const r = await runFoundryExport({
      out: join(dir, "c.json"),
      cap: 500,
      json: false,
      readTraces: () =>
        [
          JSON.stringify({ tokens: ["a", "b"], chosen: "unknown" }),
          JSON.stringify({ tokens: [], chosen: "github" }),
          JSON.stringify({ tokens: [], chosen: "slack" }),
        ].join("\n"),
      loadServers: async () => SERVERS,
      write: () => {},
      writeErr: (s) => {
        errs.push(s);
      },
    });
    expect(r.exitCode).toBe(1);
    const msg = errs.join("");
    expect(msg).toContain("3 traces but 0 usable entries");
    expect(msg).toContain("1 chose a server that is not in the local catalog (2 servers)");
    expect(msg).toContain("2 carried no tokens");
  });

  it("reads the harvest off disk when no readTraces hook is injected", async () => {
    // The PRODUCTION path. Every other case here injects readTraces, so the
    // readFileSync fallback -- the only thing a maintainer actually runs --
    // had no coverage at all.
    mkdirSync(userConfigDir(dir), { recursive: true });
    writeFileSync(
      join(userConfigDir(dir), FOUNDRY_FILENAME),
      `${JSON.stringify({ tokens: ["issue", "pull"], chosen: "github" })}\n`,
      "utf8",
    );
    const out = join(dir, "corpus.json");
    const r = await runFoundryExport({
      out,
      cap: 500,
      json: false,
      home: dir,
      loadServers: async () => SERVERS,
      ...silent,
    });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8")).entries).toHaveLength(1);
  });

  it("resolves a relative --out against opts.cwd, not process.cwd()", async () => {
    // `cwd` used to steer only the bundles.json lookup: the file the export
    // produced still landed relative to process.cwd(), so the one knob that
    // could redirect the command moved half of it.
    const r = await runFoundryExport({
      out: join("nested", "corpus.json"),
      cap: 500,
      json: false,
      cwd: dir,
      readTraces: () => JSON.stringify({ tokens: ["issue", "pull"], chosen: "github" }),
      loadServers: async () => SERVERS,
      ...silent,
    });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(dir, "nested", "corpus.json"))).toBe(true);
  });

  it("refuses the default --out from a cwd that is not the repo root", async () => {
    // DEFAULT_OUT is repo-root-relative but resolves against the cwd, so from
    // anywhere else it used to create a stray fixture tree, exit 0, and leave
    // the routing gate dormant.
    const errs: string[] = [];
    let read = false;
    const r = await runFoundryExport({
      out: DEFAULT_OUT,
      cap: 500,
      json: false,
      cwd: dir,
      readTraces: () => {
        read = true;
        return JSON.stringify({ tokens: ["issue", "pull"], chosen: "github" });
      },
      loadServers: async () => SERVERS,
      write: () => {},
      writeErr: (s) => errs.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(errs.join("")).toContain("pass --out <path>");
    expect(existsSync(join(dir, "src"))).toBe(false);
    expect(read).toBe(false);
  });

  it("refuses the default --out spelled with the other separator too", async () => {
    // DEFAULT_OUT is built with path.join, so on Windows it carries
    // backslashes while the usage text prints forward slashes -- a maintainer
    // typing what the usage shows would slip past a raw string compare and
    // recreate the stray tree. The guard compares normalized paths.
    const errs: string[] = [];
    const r = await runFoundryExport({
      out: DEFAULT_OUT.split(sep).join("/"),
      cap: 500,
      json: false,
      cwd: dir,
      readTraces: () => JSON.stringify({ tokens: ["issue", "pull"], chosen: "github" }),
      loadServers: async () => SERVERS,
      write: () => {},
      writeErr: (s) => errs.push(s),
    });
    expect(r.exitCode).toBe(1);
    expect(errs.join("")).toContain("pass --out <path>");
    expect(existsSync(join(dir, "src"))).toBe(false);
  });

  it("isRepoRoot knows this checkout and nothing else", () => {
    expect(isRepoRoot(REPO_ROOT)).toBe(true);
    expect(isRepoRoot(dir)).toBe(false); // no package.json
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "some-other-package" }));
    expect(isRepoRoot(dir)).toBe(false);
    writeFileSync(join(dir, "package.json"), "{ not json");
    expect(isRepoRoot(dir)).toBe(false);
  });

  it("warns when snapshot servers carry no tools", async () => {
    // A tool-less snapshot ranks on name + namespace only, so the printed
    // accuracy measures a catalog that cannot be the one that produced
    // `chosen`. Silence there reads as a bad corpus instead of a bad snapshot.
    const errs: string[] = [];
    const jsonLines: string[] = [];
    const r = await runFoundryExport({
      out: join(dir, "corpus.json"),
      cap: 500,
      json: true,
      readTraces: () => JSON.stringify({ tokens: ["issue", "pull"], chosen: "github" }),
      loadServers: async () => [{ namespace: "github", name: "GitHub", description: "issues", tools: [] }],
      write: (s) => jsonLines.push(s),
      writeErr: (s) => errs.push(s),
    });
    expect(r.exitCode).toBe(0);
    // Singular: the count here is 1, and "1/1 snapshot servers carry no tools"
    // was the "1 tools" bug the count-plurals scan exists for. The noun AND the
    // verb each track the count.
    expect(errs.join("")).toContain("1/1 snapshot server carries no tools");
    // The same count rides the machine-readable summary so a script can gate.
    expect(JSON.parse(jsonLines.join("")).toollessServers).toBe(1);
  });
});

describe("defaultLoadServers", () => {
  let home: string;
  let cwd: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "yaw-foundry-home-"));
    // cwd lives INSIDE home so loadLocalBundles' project-trust walk-up stops
    // at the synthetic home boundary and never reaches the developer's real
    // ~/.yaw-mcp -- same isolation pattern as local-bundles.test.ts.
    cwd = mkdtempSync(join(home, "cwd-"));
    mkdirSync(userConfigDir(home), { recursive: true });
    writeFileSync(
      localBundlesPath(userConfigDir(home)),
      JSON.stringify({
        version: 1,
        servers: [{ namespace: "github", name: "GitHub", description: "issues and pulls", command: "npx" }],
      }),
      "utf8",
    );
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("hydrates each snapshot server's tools from the persisted tool cache", async () => {
    // bundles.json's loader drops `toolCache` on the way in, so a snapshot
    // built from the config alone gave EVERY server tools: [] -- and toolName
    // is tied with namespace for the heaviest BM25 field weight. The exported
    // corpus then replayed the floor against a catalog that could not be the
    // one that produced `chosen`.
    writeFileSync(
      statePath(userConfigDir(home)),
      JSON.stringify({
        // Derived, not retyped: a schema bump would otherwise turn this into
        // a version-mismatch test that still reads as "hydrates the tools".
        version: STATE_SCHEMA_VERSION,
        savedAt: Date.now(),
        learning: {},
        packHistory: [],
        toolCache: {
          github: { tools: [{ name: "create_issue", description: "open an issue" }], learnedAt: Date.now() },
        },
      }),
      "utf8",
    );
    const servers = await defaultLoadServers(cwd, home);
    expect(servers).toHaveLength(1);
    expect(servers[0].tools).toEqual([{ name: "create_issue", description: "open an issue" }]);
  });

  it("leaves tools empty when state.json has no entry for the namespace", async () => {
    // The honest degraded case the export's tool-less warning exists to name:
    // no state file (or an entry aged past the tool-cache TTL) means the
    // snapshot really does rank on name + namespace only.
    const servers = await defaultLoadServers(cwd, home);
    expect(servers).toHaveLength(1);
    expect(servers[0].tools).toEqual([]);
  });

  describe("bundled fallback list", () => {
    const writeGithubImage = (): void => {
      writeFileSync(
        localBundlesPath(userConfigDir(home)),
        JSON.stringify({
          version: 1,
          servers: [
            {
              namespace: "gh",
              name: "GitHub",
              command: "docker",
              args: ["run", "-i", "--rm", "ghcr.io/github/github-mcp-server"],
            },
          ],
        }),
        "utf8",
      );
    };

    it("snapshots a well-known server with no learned list on its bundled tools", async () => {
      // The live ranker falls back to fallback-tools.ts for such a server
      // (ConnectServer.rankableTools), so the dispatch that produced `chosen`
      // ranked it on those tools. The snapshot used to give it tools: [].
      writeGithubImage();
      const servers = await defaultLoadServers(cwd, home);
      expect(servers).toHaveLength(1);
      expect(servers[0].tools).toEqual(
        fallbackToolsFor({ command: "docker", args: ["run", "ghcr.io/github/github-mcp-server"] }),
      );
      expect(servers[0].tools.length).toBeGreaterThan(0);
    });

    it("lets a learned list win over the bundled one, even an empty learned list", async () => {
      writeGithubImage();
      const writeState = (tools: Array<{ name: string }>): void =>
        writeFileSync(
          statePath(userConfigDir(home)),
          JSON.stringify({
            version: STATE_SCHEMA_VERSION,
            savedAt: Date.now(),
            learning: {},
            packHistory: [],
            toolCache: { gh: { tools, learnedAt: Date.now() } },
          }),
          "utf8",
        );
      writeState([{ name: "real_tool" }]);
      expect((await defaultLoadServers(cwd, home))[0].tools).toEqual([{ name: "real_tool" }]);
      // "Spawned and offered nothing" is an observation, not a missing list.
      writeState([]);
      expect((await defaultLoadServers(cwd, home))[0].tools).toEqual([]);
    });
  });

  it("names an UNTRUSTED project bundles.json and points at `yaw-mcp trust` instead of saying none was found", async () => {
    // A project file that exists but is not approved is skipped by the loader
    // (no servers, no shadowing of the user-global file). With no user-global
    // file either, the diagnostic said "no bundles.json found -- looked for
    // <project> and <global>" -- false for the project file, which sits right
    // there, and silent on the one command that would make it count.
    rmSync(localBundlesPath(userConfigDir(home)));
    const projectDir = join(cwd, CONFIG_DIRNAME);
    mkdirSync(projectDir, { recursive: true });
    const projectFile = localBundlesPath(projectDir);
    writeFileSync(
      projectFile,
      JSON.stringify({ version: 1, servers: [{ namespace: "github", name: "GitHub", command: "npx" }] }),
      "utf8",
    );
    const dir = mkdtempSync(join(tmpdir(), "yaw-foundry-untrusted-"));
    const errs: string[] = [];
    try {
      const r = await runFoundryExport({
        out: join(dir, "c.json"),
        cap: 500,
        json: false,
        home,
        cwd,
        readTraces: () => JSON.stringify({ tokens: ["a"], chosen: "github" }),
        write: () => {},
        writeErr: (s) => {
          errs.push(s);
        },
      });
      expect(r.exitCode).toBe(1);
      const msg = errs.join("");
      expect(msg).not.toContain("no bundles.json found");
      expect(msg).toContain(projectFile);
      expect(msg).toContain("not approved");
      expect(msg).toContain("yaw-mcp trust");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names the missing bundles.json in the empty-corpus diagnostic instead of saying 0 servers", async () => {
    // With no catalog at all, "(0 servers)" told a maintainer their catalog
    // was empty when the truth was that nothing was found at any consulted
    // path. The production loader knows which, so the diagnostic says so.
    rmSync(localBundlesPath(userConfigDir(home)));
    const dir = mkdtempSync(join(tmpdir(), "yaw-foundry-nocat-"));
    const errs: string[] = [];
    try {
      const r = await runFoundryExport({
        out: join(dir, "c.json"),
        cap: 500,
        json: false,
        home,
        cwd,
        readTraces: () => JSON.stringify({ tokens: ["a"], chosen: "github" }),
        write: () => {},
        writeErr: (s) => {
          errs.push(s);
        },
      });
      expect(r.exitCode).toBe(1);
      const msg = errs.join("");
      expect(msg).toContain("no bundles.json found -- looked for ");
      expect(msg).toContain(localBundlesPath(userConfigDir(home)));
      expect(msg).not.toContain("(0 servers)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
