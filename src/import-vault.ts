// The vault step of `yaw-mcp import` / `yaw-mcp init`.
//
// WHY THIS EXISTS. A client config is where the credentials are: an API key
// inline in `env`, a bearer token inline in `headers`. Import carries them
// across as they are (an import that dropped them would produce servers that
// cannot start), which until now meant every one landed in bundles.json as a
// plain value and the transcript told the user to run `set <server> env.KEY
// --secret` once per key -- retyping each credential they had just imported.
// This step offers to do that move for them, in the same run, BEFORE the
// entry is written: the value goes to the encrypted vault and the entry gets
// the `${secret:NAME}` reference, so the plain value never reaches
// bundles.json at all.
//
// WHAT COUNTS AS A CREDENTIAL. Two rules, both borrowed rather than invented:
//   * the NAME rule doctor uses for its "plaintext credential" finding
//     (isPlaintextCredentialName), so the keys offered here are exactly the
//     keys doctor would flag afterwards; and
//   * ONE value rule, for a key whose name gives nothing away
//     (`"X_CONFIG": "sk-proj-..."`): looksLikeSecretToken, the redactor's
//     known-prefix-plus-key-material test (foundry.ts).
// A value that carries a `${...}` span is never touched -- it is already a
// reference of some kind (ours, or a variable its client expands).
//
// WHAT IT NEVER DOES. It never replaces a secret the vault already holds (a
// name that exists is skipped and named), never prints a value, and never
// moves anything without an answer: a [y/N] prompt on a terminal (bare Enter
// is NO), `--yes`, or -- off a terminal with neither -- nothing, with a note
// naming the flag and YAW_MCP_VAULT_PASSPHRASE. A value whose vault write
// fails stays in the entry as the plain value it was, and the run says so.

import { isPlaintextCredentialName } from "./doctor-cmd.js";
import { looksLikeSecretToken } from "./foundry.js";
import { secretNameFor } from "./local-set-cmd.js";
import { askYesNo, isInteractivePrompt, QUESTION_CANCELLED } from "./readline-question.js";
import { runSecrets } from "./secrets-cmd.js";
import { listKeys, loadVault, vaultPath, vaultVerifiesPassphrases } from "./secrets-vault.js";
import { displayArg, displaySafe } from "./trust-cmd.js";
import { CANCELLED, NO_ECHO, readLineFromTTY } from "./tty-reader.js";
import { isRemoteEntry, type UpstreamServerConfig } from "./types.js";

/** One inline value that looks like a credential. Never printed whole: only
 *  `field`, `name` and the vault name ever reach a transcript. */
export interface CredentialField {
  field: "env" | "headers";
  /** The env key or header name, as the entry spells it. */
  name: string;
  /** A header's auth scheme ("Bearer"), which stays in the entry in front of
   *  the reference. Absent for env and for a scheme-less header. */
  scheme?: string;
  /** The credential itself -- for a header, the value less its scheme. */
  value: string;
  /** Which rule matched: the key's NAME, or the value's shape. */
  why: "name" | "value";
}

/** Any `${...}` span: a vault reference, or a variable some client expands.
 *  Either way the value is not an inline credential. */
const VARIABLE_SPAN_RE = /\$\{[^}]*\}/;

/** The auth schemes split off a header value, as `set headers.NAME --secret`
 *  preserves them (local-set-cmd.ts). */
const HEADER_SCHEME_RE = /^(Bearer|Basic|Token)\s+(\S.*)$/i;

/** The inline credentials in one entry: env values on a local server, header
 *  values on a remote one (a remote entry's env is never read, a local
 *  entry's headers never sent, so neither is offered). */
export function findCredentialFields(entry: Partial<UpstreamServerConfig>): CredentialField[] {
  const field = isRemoteEntry(entry) ? "headers" : "env";
  const map = (entry as Record<string, unknown>)[field];
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  const found: CredentialField[] = [];
  for (const [name, raw] of Object.entries(map as Record<string, unknown>)) {
    if (typeof raw !== "string" || raw.trim() === "" || VARIABLE_SPAN_RE.test(raw)) continue;
    let value = raw;
    let scheme: string | undefined;
    if (field === "headers") {
      const m = HEADER_SCHEME_RE.exec(raw.trim());
      if (m) {
        scheme = m[1];
        value = m[2];
      }
    }
    if (isPlaintextCredentialName(name, field)) found.push({ field, name, scheme, value, why: "name" });
    else if (looksLikeSecretToken(value)) found.push({ field, name, scheme, value, why: "value" });
  }
  return found;
}

/** One server the vault step may edit. `entry` is MUTATED: a moved field is
 *  rewritten to its reference in place, so the caller's next write lands the
 *  reference. */
export interface VaultMoveItem {
  /** The namespace the entry will be stored under -- the vault name's prefix,
   *  by `set --secret`'s own rule (secretNameFor). */
  namespace: string;
  entry: Partial<UpstreamServerConfig>;
}

export interface VaultMoveOptions {
  /** "yes" (`--yes`): move without asking. "no" (`--no-vault`): never move. */
  vault?: "yes" | "no";
  dryRun?: boolean;
  /** Stdout is a document (`init --json`): never ask. */
  json?: boolean;
  home: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Embedder / test hook, as on SetCommandOptions: the vault passphrase. */
  passphrase?: string;
  isTTY?: boolean;
  promptAnswer?: string;
  io?: { stdin: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; terminal?: boolean };
}

/** One value that reached the vault. Names only. */
export interface MovedSecret {
  namespace: string;
  field: "env" | "headers";
  key: string;
  /** The vault entry name. */
  name: string;
  ref: string;
}

/** One value that stayed where it was, and why. Names only. */
export interface UnmovedSecret {
  namespace: string;
  field: "env" | "headers";
  key: string;
  reason: string;
}

export interface VaultMoveResult {
  /** 0, or 130 when the question was cancelled with Ctrl+C. */
  exitCode: number;
  /** Every inline credential found, moved or not. */
  found: number;
  moved: MovedSecret[];
  unmoved: UnmovedSecret[];
  /** Dry run only: what a real run would offer to move. */
  wouldOffer: MovedSecret[];
}

interface Planned {
  item: VaultMoveItem;
  cred: CredentialField;
  name: string;
  ref: string;
}

const label = (p: { namespace: string; field: string; key: string }): string =>
  `${displaySafe(p.namespace)} ${p.field}.${displayArg(p.key)}`;

/** Read the vault passphrase once, for the whole batch. `yaw-mcp secrets set`
 *  asks per call, so N moves through it unaided would be N prompts; this asks
 *  once (twice, to confirm, when the vault is being created) and hands the
 *  answer to every call. Null when it could not be read. */
async function promptPassphraseOnce(
  creating: boolean,
  io: VaultMoveOptions["io"],
): Promise<string | null | typeof CANCELLED> {
  const stdin = (io?.stdin ?? process.stdin) as NodeJS.ReadStream;
  const stdout = io?.stdout ?? process.stdout;
  for (let attempt = 0; attempt < 3; attempt++) {
    const first = await readLineFromTTY(stdin, stdout, creating ? "New vault passphrase: " : "Vault passphrase: ");
    if (first === CANCELLED) return CANCELLED;
    if (first === NO_ECHO) return null;
    if (first.length === 0) {
      stdout.write("Passphrase cannot be empty.\n");
      continue;
    }
    if (!creating) return first;
    const second = await readLineFromTTY(stdin, stdout, "Confirm passphrase: ");
    if (second === CANCELLED) return CANCELLED;
    if (second === NO_ECHO) return null;
    if (first === second) return first;
    stdout.write("Passphrases did not match. Try again.\n");
  }
  return null;
}

/**
 * Offer to move the inline credentials in `items` into the vault, and rewrite
 * each moved field to its `${secret:NAME}` reference IN PLACE. Called after
 * every other question of the import is answered and before the first write
 * to bundles.json.
 *
 * Never throws and never fails the import: a value that could not be moved
 * stays as the plain value the import would have written anyway. The one
 * non-zero exit is a Ctrl+C at the question (130), which the caller treats as
 * leaving -- nothing has been written yet.
 */
export async function moveCredentialsToVault(
  items: readonly VaultMoveItem[],
  opts: VaultMoveOptions,
  print: (s?: string) => void,
  printErr: (s: string) => void,
): Promise<VaultMoveResult> {
  const result: VaultMoveResult = { exitCode: 0, found: 0, moved: [], unmoved: [], wouldOffer: [] };
  const all = items.flatMap((item) => findCredentialFields(item.entry).map((cred) => ({ item, cred })));
  result.found = all.length;
  if (all.length === 0) return result;
  const count = (n: number): string => `${n} credential value${n === 1 ? "" : "s"}`;
  const leave = (p: { item: VaultMoveItem; cred: CredentialField }, reason: string): void => {
    result.unmoved.push({ namespace: p.item.namespace, field: p.cred.field, key: p.cred.name, reason });
  };

  if (opts.vault === "no") {
    for (const p of all) leave(p, "--no-vault");
    print("");
    print(`Leaving ${count(all.length)} as plain text in bundles.json (--no-vault).`);
    return result;
  }

  // What the vault already holds. A name that exists is never replaced from
  // here: it may be another server's credential, or this one's from an earlier
  // run whose value the client config no longer matches.
  let existing: Set<string>;
  let creating: boolean;
  try {
    const vault = await loadVault(vaultPath(opts.home));
    existing = new Set(vault ? listKeys(vault) : []);
    creating = vault === null || !vaultVerifiesPassphrases(vault);
  } catch (e) {
    for (const p of all) leave(p, "the vault could not be read");
    printErr(
      `Not moving ${count(all.length)} into the vault: ${displaySafe(vaultPath(opts.home))} could not be read (${e instanceof Error ? e.message : String(e)}). They are imported as plain values; \`yaw-mcp doctor\` reports on the vault.`,
    );
    return result;
  }

  const planned: Planned[] = [];
  const taken = new Set<string>();
  const skipNotes: string[] = [];
  for (const p of all) {
    const name = secretNameFor(undefined, undefined, p.item.namespace, p.cred.name);
    const what = label({ namespace: p.item.namespace, field: p.cred.field, key: p.cred.name });
    if (name === null) {
      leave(p, "no valid vault name could be derived");
      skipNotes.push(`  ${what}: no valid vault name can be derived from that namespace and key`);
      continue;
    }
    if (existing.has(name) || taken.has(name)) {
      leave(p, `a secret named "${name}" already exists`);
      skipNotes.push(`  ${what}: the vault already has "${name}", and an import never replaces a stored secret`);
      continue;
    }
    taken.add(name);
    planned.push({ item: p.item, cred: p.cred, name, ref: `\${secret:${name}}` });
  }
  const asMoved = (p: Planned): MovedSecret => ({
    namespace: p.item.namespace,
    field: p.cred.field,
    key: p.cred.name,
    name: p.name,
    ref: p.ref,
  });
  const planLines = planned.map((p) => `  ${label(asMoved(p))} -> ${p.ref}`);
  const printSkips = (): void => {
    if (skipNotes.length === 0) return;
    printErr(
      `Not moved into the vault (left as plain values; \`yaw-mcp set <server> env.KEY --secret --secret-name NAME\` moves one under a name you choose):\n${skipNotes.join("\n")}`,
    );
  };

  if (opts.dryRun) {
    result.wouldOffer = planned.map(asMoved);
    if (planned.length > 0) {
      print("");
      print(
        `Would offer to move ${count(planned.length)} into the encrypted vault (names only; a value is never shown):`,
      );
      for (const line of planLines) print(line);
    }
    printSkips();
    return result;
  }

  printSkips();
  if (planned.length === 0) return result;

  // ----- consent ----------------------------------------------------------
  if (opts.vault !== "yes") {
    if (opts.json || !isInteractivePrompt(opts)) {
      for (const p of planned) leave(p, "no terminal to ask on");
      printErr(
        `Not moving ${count(planned.length)} into the vault: there is no terminal to ask on, so ${planned.length === 1 ? "it is" : "they are"} imported as plain text.\n${planLines.join("\n")}\n` +
          "  Re-run with --yes to move them (set YAW_MCP_VAULT_PASSPHRASE too, so the vault opens without a prompt -- Git Bash/MSYS has no terminal Node can prompt on), --no-vault to stop being told, or move one later with `yaw-mcp set <server> env.KEY --secret`.",
      );
      return result;
    }
    print("");
    print(
      `${count(planned.length)[0].toUpperCase()}${count(planned.length).slice(1)} would be written to bundles.json as plain text:`,
    );
    for (const line of planLines) print(line);
    const answer = await askYesNo(
      opts,
      `  Move ${planned.length === 1 ? "it" : "them"} into the encrypted vault instead? [y/N] `,
    );
    if (answer === QUESTION_CANCELLED) {
      result.exitCode = 130;
      return result;
    }
    if (answer !== "y" && answer !== "yes") {
      for (const p of planned) leave(p, "declined");
      print("Left as plain values.");
      return result;
    }
  }

  // ----- the passphrase, once ----------------------------------------------
  let passphrase = opts.passphrase;
  const envPassphrase = (process.env.YAW_MCP_VAULT_PASSPHRASE ?? "").length > 0;
  if (passphrase === undefined && !envPassphrase) {
    // Only the REAL streams can take a no-echo read: a canned promptAnswer
    // answers the yes/no above and nothing else.
    const canPrompt = !opts.json && isInteractivePrompt({ io: opts.io });
    const entered = canPrompt ? await promptPassphraseOnce(creating, opts.io) : null;
    if (entered === CANCELLED) {
      result.exitCode = 130;
      return result;
    }
    if (entered === null) {
      for (const p of planned) leave(p, "no vault passphrase");
      printErr(
        `Not moving ${count(planned.length)} into the vault: no passphrase could be read without a terminal prompt. Set YAW_MCP_VAULT_PASSPHRASE and re-run, or move one later with \`yaw-mcp set <server> env.KEY --secret\`. They are imported as plain values.`,
      );
      return result;
    }
    passphrase = entered;
  }

  // ----- the writes ---------------------------------------------------------
  //
  // `yaw-mcp secrets set` itself, one call per value: the vault's own create
  // path (recovery code included), its own save and its own concurrent-writer
  // check. Not --force: a name another writer stored since the pre-read above
  // is refused there rather than replaced.
  let createdVault = false;
  for (const [i, p] of planned.entries()) {
    const vaultOut: string[] = [];
    const vaultErr: string[] = [];
    let exitCode = 1;
    try {
      const res = await runSecrets(
        {
          action: "set",
          name: p.name,
          value: p.cred.value,
          referenceFollows: true,
          home: opts.home,
          cwd: opts.cwd,
          env: opts.env,
          passphrase,
          io: opts.io ? { stdin: opts.io.stdin, stdout: opts.io.stdout } : undefined,
        },
        { out: (s) => vaultOut.push(s), err: (s) => vaultErr.push(s) },
      );
      exitCode = res.exitCode;
    } catch (e) {
      vaultErr.push(`${e instanceof Error ? e.message : String(e)}\n`);
    }
    if (exitCode !== 0) {
      // The vault said why in its own words; they are passed on with the
      // verb the user did not type swapped out.
      const why = vaultErr
        .join("")
        .trim()
        .replace(/^yaw-mcp secrets set: /, "");
      leave(p, "the vault write failed");
      printErr(`Could not move ${label(asMoved(p))} into the vault${why ? `: ${why}` : "."}`);
      // The first failure is almost always the passphrase, and every later
      // call would fail on it the same way -- one refusal, not N.
      const rest = planned.slice(i + 1);
      for (const r of rest) leave(r, "the vault write failed");
      printErr(
        `  ${rest.length === 0 ? "It is" : `It and the ${rest.length} after it are`} imported as plain text; nothing else about the import changes.`,
      );
      break;
    }
    if (vaultOut.join("").startsWith("Created vault")) createdVault = true;
    // Whatever the vault had to say beside its result (a fresh vault's
    // passphrase note, a missing recovery code) is the user's to read.
    for (const line of vaultErr) printErr(line.replace(/\n$/, ""));
    const map = (p.item.entry as Record<string, unknown>)[p.cred.field] as Record<string, string>;
    map[p.cred.name] = p.cred.scheme !== undefined ? `${p.cred.scheme} ${p.ref}` : p.ref;
    result.moved.push(asMoved(p));
  }
  if (result.moved.length > 0) {
    print("");
    print(
      `${createdVault ? `Created the vault at ${displaySafe(vaultPath(opts.home))} and moved ${count(result.moved.length)} into it` : `Moved ${count(result.moved.length)} into the vault`}; bundles.json gets the reference, never the value:`,
    );
    for (const m of result.moved) print(`  ${label(m)} -> ${m.ref}`);
  }
  return result;
}
