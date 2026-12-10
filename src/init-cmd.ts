// `yaw-mcp init` -- one-command onboarding.
//
// THE CLIFF THIS EXISTS FOR. Getting from "I use four MCP clients, each with
// its own servers" to "yaw-mcp fronts all of them" used to be a command per
// client, twice: `yaw-mcp import <client>` for each one's servers, then
// `yaw-mcp install <client>` to wire each one in -- and after that, one
// `set <server> env.KEY --secret` per credential the imports had copied into
// bundles.json as plain text. Every step existed; nothing ran them together.
//
// WHAT IT COMPOSES. Nothing here is a second implementation of anything:
//
//   detect    install-cmd.ts's detectClients -- the probe behind
//             `install --list`, so the three verbs agree about which clients
//             this machine has.
//   import    `yaw-mcp import --all` (runImportAll): every detected client's
//             user-scope servers as ONE merged plan, with the vault offer
//             inside it (import-vault.ts) so a credential never reaches
//             bundles.json as a plain value.
//   install   `yaw-mcp install --detected`: the same clients, wired in.
//   originals only with --remove-originals, and only AFTER install: import
//             refuses to take a server out of a client that has no yaw-mcp
//             entry to reach it through, and before install none of them has
//             one.
//
// NON-DESTRUCTIVE BY DEFAULT. Without --remove-originals no client config
// loses anything: yaw-mcp's entry is added beside the servers that were
// there, and the summary says they would now run twice and names the flag.
// --dry-run writes nothing at all. An entry bundles.json already holds in a
// different form is asked about (or, off a terminal, refused without --force)
// exactly as a single import asks.
//
// `--json`. Stdout is ONE document; everything the phases print goes to
// stderr, and no question is asked (an answer has to come from a flag).

import { homedir } from "node:os";
import { Writable } from "node:stream";
import { estimateFromToolCache, formatCostLabel } from "./cost-estimate.js";
import { fallbackToolsFor } from "./fallback-tools.js";
import { type ImportAllResult, type ImportCommandOptions, runImportAll } from "./import-cmd.js";
import { detectClients, type InstallCommandOptions, runInstall } from "./install-cmd.js";
import type { ClientEnvValues, InstallClientId, InstallOS } from "./install-targets.js";
import { INSTALL_TARGETS } from "./install-targets.js";
import { createStreamWriter } from "./logger.js";
import { userConfigDir } from "./paths.js";
import { loadState, statePath } from "./persistence.js";
import { isInteractivePrompt } from "./readline-question.js";
import { displaySafe } from "./trust-cmd.js";

export const INIT_USAGE = `Usage: yaw-mcp init [flags]

  Set yaw-mcp up in one run: find the MCP clients on this machine, adopt the
  servers they already have, move their inline credentials into the vault,
  and wire yaw-mcp into each client.

  It runs, in order:
    1. detect   the clients \`yaw-mcp install --list\` finds a config file for.
    2. import   \`yaw-mcp import --all\`: each detected client's user-scope
                servers into ~/.yaw-mcp/bundles.json as one merged plan. A
                server two clients define identically is imported once; one
                they define differently is a conflict -- the first client's
                copy is kept, the other is not imported, and both are named.
    3. vault    inside the import, before anything is written: an env value
                or header that looks like a credential is offered to the
                encrypted vault, and the entry gets its \${secret:NAME}
                reference. Asked on a terminal (a bare Enter is NO); --yes
                moves them without asking, --no-vault never does.
    4. install  \`yaw-mcp install --detected\`: yaw-mcp's own entry into each
                detected client, at its user scope.
    5. summary  clients wired, servers adopted, secrets moved, and an
                estimate of the tool/token footprint for the servers whose
                tools yaw-mcp already knows.

  Nothing is removed from a client config unless you pass --remove-originals,
  so by default each client keeps launching its servers itself as well -- they
  would run twice -- and the summary says so. With --remove-originals the
  imported entries are taken out of each client AFTER it is wired in, and
  never from a client that ended up with no yaw-mcp entry.

  Safe to re-run: a server bundles.json already holds unchanged is not asked
  about, a vault reference already stored is kept, and install leaves a
  correct entry alone.

Flags:
  --dry-run            Show the whole plan and write nothing.
  --json               Print one JSON document on stdout (the phases' own
                       output goes to stderr). No question is asked.
  --yes                Move inline credentials into the vault without asking.
  --no-vault           Never move a credential; import them as plain values.
  --remove-originals   After wiring each client, remove the imported servers
                       from its config.
  --force              Overwrite a bundles.json entry the import would change
                       without asking (import's --force; install's own entry
                       is not overwritten by it).
  --repair             Bring a client's differing yaw-mcp entry up to date,
                       keeping its env (install's --repair).
  --skip               Leave a client's existing yaw-mcp entry untouched
                       (install's --skip).

Exit codes:
  0    done (or nothing to do).
  1    a client config could not be read or written, or a prompt was aborted.
  2    a question needed an answer and there was no terminal to ask on; the
       refusal names the flag.
  130  cancelled with Ctrl+C.
`;

export interface InitCommandOptions {
  dryRun?: boolean;
  json?: boolean;
  vault?: "yes" | "no";
  removeOriginals?: boolean;
  force?: boolean;
  repair?: boolean;
  skip?: boolean;
  home?: string;
  cwd?: string;
  os?: InstallOS;
  appData?: string;
  claudeConfigDir?: string;
  clientEnv?: ClientEnvValues;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** Test seams, as on ImportCommandOptions. */
  isTTY?: boolean;
  promptAnswer?: string;
  io?: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; terminal?: boolean };
  /** The vault passphrase (embedder / test hook) and the env its AI-agent
   *  check reads -- see ImportCommandOptions. */
  passphrase?: string;
  env?: NodeJS.ProcessEnv;
  /** Test seams handed to the install phase as they are (oamProbe,
   *  bundlesSummary, resolveOamEntry, promptAnswer, ...). */
  install?: Partial<InstallCommandOptions>;
}

/** The `--json` document, and the returned summary either way. */
export interface InitSummary {
  ok: boolean;
  dryRun: boolean;
  /** Every detected client, with what each phase did to it. */
  clients: Array<{
    client: InstallClientId;
    label: string;
    /** Servers adopted from this client's config (namespaces). */
    imported: string[];
    /** "wired": yaw-mcp's entry is in place (or, in a dry run, would be).
     *  "failed": the install refused or failed. "not-attempted": the run
     *  stopped before reaching it. */
    install: "wired" | "failed" | "not-attempted";
  }>;
  servers: Array<{ namespace: string; from: InstallClientId; action: "added" | "updated" }>;
  conflicts: ImportAllResult["conflicts"];
  secrets_moved: Array<{ namespace: string; field: "env" | "headers"; key: string; name: string }>;
  secrets_left_plain: Array<{ namespace: string; field: "env" | "headers"; key: string; reason: string }>;
  originals_removed: Array<{ client: InstallClientId; file: string; keys: string[] }>;
  /** Clients that still launch imported servers themselves. */
  still_launching: Array<{ client: InstallClientId; file: string; keys: string[] }>;
  footprint: {
    /** Tools and tokens across the MEASURED servers only. */
    tools: number;
    tokens: number;
    /** Servers whose tool list is known (learned, or bundled). */
    measured: number;
    /** Servers adopted in this run. */
    total: number;
  };
  exitCode: number;
}

export interface InitCommandResult {
  exitCode: number;
  written: string[];
  summary: InitSummary;
}

export function parseInitArgs(
  argv: string[],
): { ok: true; options: InitCommandOptions } | { ok: false; error: string; help?: boolean } {
  const opts: InitCommandOptions = {};
  let yes = false;
  let noVault = false;
  for (const a of argv) {
    switch (a) {
      case "--dry-run":
        opts.dryRun = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--yes":
        yes = true;
        break;
      case "--no-vault":
        noVault = true;
        break;
      case "--remove-originals":
        opts.removeOriginals = true;
        break;
      case "--force":
        opts.force = true;
        break;
      case "--repair":
        opts.repair = true;
        break;
      case "--skip":
        opts.skip = true;
        break;
      case "-h":
      case "--help":
        return { ok: false, error: INIT_USAGE, help: true };
      default:
        return {
          ok: false,
          error: a.startsWith("-")
            ? `yaw-mcp init: unknown flag "${a}"\n${INIT_USAGE}`
            : `yaw-mcp init: unexpected argument "${a}" -- init takes no client; it works on every detected one.\n${INIT_USAGE}`,
        };
    }
  }
  if (yes && noVault) {
    return { ok: false, error: `yaw-mcp init: --yes and --no-vault are opposites -- pass one.\n${INIT_USAGE}` };
  }
  if (opts.repair && opts.skip) {
    return { ok: false, error: `yaw-mcp init: --repair and --skip are opposites -- pass one.\n${INIT_USAGE}` };
  }
  if (yes) opts.vault = "yes";
  if (noVault) opts.vault = "no";
  return { ok: true, options: opts };
}

/** A writable that hands each chunk to a line sink -- install writes to
 *  streams, and init's own output goes through `out` / `err`. */
function sinkStream(sink: (s: string) => void): Writable {
  return new Writable({
    write(chunk: Buffer | string, _enc, cb): void {
      sink(chunk.toString());
      cb();
    },
  });
}

const labelFor = (clientId: InstallClientId): string =>
  INSTALL_TARGETS.find((t) => t.clientId === clientId)?.label ?? clientId;

/** The worse of two exit codes, by what a script should hear first: a cancel,
 *  then a failure, then a refusal that only needs a flag. */
function worse(a: number, b: number): number {
  const rank = (c: number): number => (c === 130 ? 3 : c === 1 ? 2 : c === 0 ? 0 : 1);
  return rank(b) > rank(a) ? b : a;
}

export async function runInit(opts: InitCommandOptions): Promise<InitCommandResult> {
  const realOut = opts.out ?? createStreamWriter(process.stdout);
  const errOut = opts.err ?? createStreamWriter(process.stderr);
  // Under --json stdout carries the one document, so everything the phases
  // say is routed to stderr.
  const out = opts.json ? errOut : realOut;
  const print = (s = ""): void => out(`${s}\n`);
  const printErr = (s: string): void => errOut(`${s}\n`);
  const home = opts.home ?? homedir();
  const dryRun = opts.dryRun === true;
  // No question under --json: an answer has to come from a flag.
  const interactive = !opts.json && isInteractivePrompt(opts);

  const summary: InitSummary = {
    ok: true,
    dryRun,
    clients: [],
    servers: [],
    conflicts: [],
    secrets_moved: [],
    secrets_left_plain: [],
    originals_removed: [],
    still_launching: [],
    footprint: { tools: 0, tokens: 0, measured: 0, total: 0 },
    exitCode: 0,
  };
  const written: string[] = [];
  const finish = (exitCode: number): InitCommandResult => {
    summary.exitCode = exitCode;
    summary.ok = exitCode === 0;
    if (opts.json) realOut(`${JSON.stringify(summary, null, 2)}\n`);
    return { exitCode, written, summary };
  };

  const where = {
    home: opts.home,
    cwd: opts.cwd,
    os: opts.os,
    appData: opts.appData,
    claudeConfigDir: opts.claudeConfigDir,
    clientEnv: opts.clientEnv,
  };

  // ----- 1. detect ----------------------------------------------------------
  print(dryRun ? "yaw-mcp init (dry run: nothing will be written)" : "yaw-mcp init");
  print("");
  print("== 1/3  Detect clients and import their servers ==");
  const detected = await detectClients(where);
  if (detected.clientIds.length === 0) {
    print(
      "No MCP clients detected: none of the supported clients has a config file on this machine (`yaw-mcp install --list` shows where each was looked for).",
    );
    print(
      "Nothing to set up. Wire a client in directly with `yaw-mcp install <client>`, then add servers with `yaw-mcp add <slug>`.",
    );
    return finish(0);
  }

  // ----- 2. import (with the vault step inside it) ---------------------------
  const importOpts: ImportCommandOptions = {
    ...where,
    all: true,
    dryRun,
    force: opts.force,
    vault: opts.vault,
    passphrase: opts.passphrase,
    env: opts.env,
    quietPrompts: opts.json,
    // The originals are init's last phase, not import's: see the header.
    deferOriginals: true,
    out,
    err: errOut,
    isTTY: opts.json ? false : opts.isTTY,
    promptAnswer: opts.json ? undefined : opts.promptAnswer,
    io: opts.io,
  };
  const imported = await runImportAll(importOpts);
  for (const p of imported.written) if (!written.includes(p)) written.push(p);
  summary.servers = imported.servers.map((s) => ({ namespace: s.namespace, from: s.clientId, action: s.action }));
  summary.conflicts = imported.conflicts;
  summary.secrets_moved = imported.secretsMoved.map(({ namespace, field, key, name }) => ({
    namespace,
    field,
    key,
    name,
  }));
  summary.secrets_left_plain = imported.secretsUnmoved;
  summary.clients = detected.clientIds.map((client) => ({
    client,
    label: labelFor(client),
    imported: imported.clients.find((c) => c.clientId === client)?.imported ?? [],
    install: "not-attempted",
  }));
  let exitCode = imported.exitCode;
  // A cancel, or an [a]bort at the overwrite question, is the user leaving:
  // nothing was written, and wiring the clients in after "stop" is not what
  // they asked for. A refusal that only needs a flag (exit 2) and a client
  // file that would not read (exit 1) do not stop the wiring -- it is
  // independent of them, and it is what makes the servers reachable.
  if (imported.stopped) {
    printErr("yaw-mcp init: stopped before wiring any client -- nothing was written.");
    return finish(exitCode);
  }

  // ----- 3. install ----------------------------------------------------------
  print("");
  print("== 2/3  Wire yaw-mcp into each detected client ==");
  const installed = await runInstall({
    ...where,
    detected: true,
    dryRun,
    repair: opts.repair,
    skip: opts.skip,
    io: {
      stdin: opts.io?.stdin ?? process.stdin,
      stdout: sinkStream(out),
      stderr: sinkStream(errOut),
      isTTY: interactive,
    },
    // A dry run has written no bundles.json, so install's closing "Servers:
    // none configured yet -- add one" would contradict the import plan a few
    // lines above it. A summary that fails to load prints nothing, which is
    // the honest answer here: this run's own summary says what would be there.
    ...(dryRun
      ? {
          bundlesSummary: async () => {
            throw new Error("not read in a dry run");
          },
        }
      : {}),
    ...opts.install,
  });
  for (const p of installed.written) if (!written.includes(p)) written.push(p);
  for (const row of summary.clients) {
    const attempt = installed.clients?.find((c) => c.clientId === row.client);
    if (attempt !== undefined) row.install = attempt.exitCode === 0 ? "wired" : "failed";
  }
  exitCode = worse(exitCode, installed.exitCode);

  // ----- 4. the originals, now that the clients are wired ---------------------
  print("");
  print("== 3/3  Summary ==");
  const cancelledInstall = installed.exitCode === 130;
  for (const pending of imported.pendingOriginals) {
    const entry = { client: pending.clientId, file: pending.file, keys: pending.keys };
    if (!opts.removeOriginals || cancelledInstall || dryRun) {
      summary.still_launching.push(entry);
      continue;
    }
    print("");
    print(`-- ${pending.label}: removing the imported originals --`);
    const removalOpts: ImportCommandOptions = { ...importOpts, removeOriginals: true };
    const outcome = await pending.remove(removalOpts);
    if (outcome.wrote !== null) {
      if (!written.includes(outcome.wrote)) written.push(outcome.wrote);
      summary.originals_removed.push({ client: pending.clientId, file: outcome.wrote, keys: outcome.removed });
    }
    const left = pending.keys.filter((k) => !outcome.removed.includes(k));
    if (left.length > 0) summary.still_launching.push({ ...entry, keys: left });
    exitCode = worse(exitCode, outcome.exitCode);
  }

  // ----- 5. footprint ---------------------------------------------------------
  //
  // From what yaw-mcp already KNOWS about each adopted server -- the tool list
  // it learned the last time the server ran (state.json), else the bundled
  // list for a launch it recognises (fallback-tools.ts) -- exactly as the
  // foundry snapshot reads a cold server. A server with neither is counted as
  // unmeasured and contributes nothing: no number is claimed for it.
  const state = await loadState(statePath(userConfigDir(home))).catch(() => null);
  summary.footprint.total = imported.servers.length;
  for (const s of imported.servers) {
    // Own-property read: a namespace may be "constructor" / "toString"
    // (NAMESPACE_RE admits them), and a bare index would find
    // Object.prototype's member and report a bogus measured footprint.
    const cached = Object.hasOwn(state?.toolCache ?? {}, s.namespace) ? state?.toolCache?.[s.namespace] : undefined;
    const learned = cached?.tools;
    const tools = learned ?? fallbackToolsFor(imported.launches.get(s.namespace) ?? {});
    if (tools === undefined) continue;
    const sample = estimateFromToolCache([...tools]);
    summary.footprint.measured += 1;
    summary.footprint.tools += sample.tools;
    summary.footprint.tokens += sample.tokens;
  }

  // ----- the summary -----------------------------------------------------------
  const would = dryRun ? "would be " : "";
  const wired = summary.clients.filter((c) => c.install === "wired");
  const notWired = summary.clients.filter((c) => c.install !== "wired");
  print("");
  print(
    `Clients ${would}wired (${wired.length}/${summary.clients.length}): ${wired.map((c) => c.label).join(", ") || "none"}`,
  );
  if (notWired.length > 0) {
    printErr(
      `Not wired: ${notWired.map((c) => `${c.label} (${c.install === "failed" ? "install refused or failed -- see above" : "not attempted"})`).join(", ")}`,
    );
  }
  const added = summary.servers.filter((s) => s.action === "added").length;
  const updated = summary.servers.length - added;
  print(
    `Servers ${would}adopted (${summary.servers.length}): ${
      summary.servers.length === 0
        ? "none"
        : `${summary.servers.map((s) => displaySafe(s.namespace)).join(", ")} -- ${added} added, ${updated} already in bundles.json`
    }`,
  );
  if (summary.conflicts.length > 0) {
    print(
      `Conflicts (${summary.conflicts.length}): ${summary.conflicts.map((c) => `${displaySafe(c.namespace)} (kept ${labelFor(c.kept.clientId)}, not ${labelFor(c.dropped.clientId)})`).join(", ")} -- see the block above.`,
    );
  }
  print(
    `Secrets ${dryRun ? "that would be offered to" : "moved into"} the vault (${summary.secrets_moved.length})${
      summary.secrets_moved.length === 0
        ? ""
        : `: ${summary.secrets_moved.map((m) => `${displaySafe(m.namespace)} ${m.field}.${displaySafe(m.key)}`).join(", ")}`
    }`,
  );
  if (summary.secrets_left_plain.length > 0) {
    print(
      `Credentials left as plain text in bundles.json (${summary.secrets_left_plain.length}): ${summary.secrets_left_plain.map((m) => `${displaySafe(m.namespace)} ${m.field}.${displaySafe(m.key)}`).join(", ")} -- move one with \`yaw-mcp set <server> env.KEY --secret\` (headers.NAME for a remote server).`,
    );
  }
  if (summary.originals_removed.length > 0) {
    print(
      `Originals removed: ${summary.originals_removed.map((o) => `${labelFor(o.client)} (${o.keys.length})`).join(", ")}. Restart ${summary.originals_removed.length === 1 ? "that client" : "those clients"} to pick up the change.`,
    );
  }
  if (summary.still_launching.length > 0) {
    const names = summary.still_launching.map((o) => `${labelFor(o.client)} (${o.keys.length})`).join(", ");
    if (dryRun) {
      print(
        opts.removeOriginals
          ? `Originals: a real run would remove the imported entries from ${names} after wiring each client.`
          : `Originals: left in place in ${names}, so those servers would run twice -- once from the client, once through yaw-mcp. --remove-originals takes them out.`,
      );
    } else {
      print(
        `Originals still in place: ${names}. Each of those clients still launches the servers itself, so they would now run twice -- once directly, once through yaw-mcp. Re-run \`yaw-mcp init --remove-originals\` to take them out (or \`yaw-mcp import <client> --remove-originals\` for one client).`,
      );
    }
  }
  const fp = summary.footprint;
  if (fp.total > 0) {
    const label = formatCostLabel({ tools: fp.tools, bytes: 0, tokens: fp.tokens, cached: true });
    const rest = fp.total - fp.measured;
    if (fp.measured === 0) {
      print(
        `Footprint: not measured yet -- yaw-mcp learns each server's tools the first time it is activated, and none of these ${fp.total} has been.`,
      );
    } else {
      print(
        `Footprint when loaded: ${label || "0 tools"} across ${fp.measured} of ${fp.total} server${fp.total === 1 ? "" : "s"}${rest > 0 ? `; the other ${rest} ${rest === 1 ? "is" : "are"} measured on first activation` : ""}. yaw-mcp loads a server only when a task needs it.`,
      );
    }
  }
  print("");
  if (dryRun) print("--- dry run: nothing was written ---");
  else if (exitCode === 0) print("Done. Restart your clients, then run `yaw-mcp doctor` to verify the setup.");
  else printErr("yaw-mcp init finished with problems -- see the messages above. It is safe to re-run.");
  return finish(exitCode);
}
