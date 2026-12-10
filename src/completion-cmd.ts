// `yaw-mcp completion <shell>` — prints a shell completion script to
// stdout. Every decent CLI has this; surfacing it as a first-class
// subcommand means a user can one-line it into their completions dir
// (the install instructions render at the top of the script for each
// shell, commented out so they're preserved but don't pollute the
// sourced file).
//
// Supported shells:
//   bash        Writes to ~/.local/share/bash-completion/completions/yaw-mcp
//   zsh         Writes to a path on $fpath (e.g., ~/.zsh/completions/_yaw-mcp)
//   fish        Writes to ~/.config/fish/completions/yaw-mcp.fish
//   powershell  Sourced from $PROFILE
//
// The completion surface is derived from a single SUBCOMMAND_SPEC table
// so that adding a new subcommand or flag updates every shell template
// at once. Static strings would drift on a codebase that's been
// shipping a subcommand a day.

import { clientChoices } from "./client-aliases.js";
import { createStreamWriter } from "./logger.js";

export type CompletionShell = "bash" | "zsh" | "fish" | "powershell";

export interface CompletionCommandOptions {
  /** Required. parseCompletionArgs resolves and validates the shell before
   *  index.ts dispatches, so there is no runtime "missing shell" path left to
   *  guard -- the type is what keeps it that way. */
  shell: CompletionShell;
  out?: (s: string) => void;
  /** Accepted for symmetry with the sibling command options, and never
   *  written to: with `shell` required there is no error this command can
   *  report. Tests pass it to assert exactly that (stdout only, stderr empty). */
  err?: (s: string) => void;
}

export interface CompletionCommandResult {
  exitCode: number;
  lines: string[];
}

export const COMPLETION_USAGE = `Usage: yaw-mcp completion <bash|zsh|fish|powershell>

  Print a shell completion script to stdout. Redirect it to the right
  location for your shell:

    bash        yaw-mcp completion bash       > ~/.local/share/bash-completion/completions/yaw-mcp
    zsh         yaw-mcp completion zsh        > "\${fpath[1]}/_yaw-mcp"    (must be on $fpath)
    fish        yaw-mcp completion fish       > ~/.config/fish/completions/yaw-mcp.fish
    powershell  yaw-mcp completion powershell | Add-Content $PROFILE`;

// Central spec for every user-facing subcommand. One source of truth —
// every shell template derives from this so a new subcommand added
// elsewhere shows up in all four completions without hand-edits.
interface SubcommandSpec {
  name: string;
  /** One-line description. Used by the zsh generator (and kept here as the
   *  single source so descriptions can't drift from the spec). zsh `_values`
   *  takes each spec in `_arguments` form minus the leading option name --
   *  `name[description]:message:action` -- so the description is rendered
   *  INSIDE brackets, not after a colon (`name:description` is `_describe`
   *  syntax and `_values` would read the text after ':' as an argument spec).
   *  Keep it free of '[' / ']' (they close the description early) and of
   *  parentheses (they open an action group). An apostrophe is safe to write
   *  but better avoided: the zsh generator emits each spec inside single
   *  quotes and escapes one through zshSingleQuoted, while a bare one would
   *  unbalance the whole script. */
  description: string;
  /** Positional argument POSITIONS, in order. Each inner array is the set of
   *  one-of-N alternative candidates that complete at that single position
   *  (`install` takes ONE client out of the list, so every client lives
   *  together in position 0 -- NOT one candidate per position). An entry like
   *  "<slug>" is a documentation placeholder for a free-form argument;
   *  placeholders are filtered out of the generated scripts but keep their
   *  slot so later positions still line up. */
  positional?: string[][];
  /** Slot-1 candidates keyed by the slot-0 word: `secrets recovery <TAB>`
   *  offers new / remove, while `secrets set <TAB>` (whose slot 1 is the
   *  free-form <name>) offers none. Every generator emits these as a guard on
   *  the slot-0 word, ahead of the plain slot lists. */
  after?: Record<string, string[]>;
  flags: string[];
}

// Derived from the target table and the alias table, not a hand-kept copy: a
// fourth list of the same ids is a fourth place to forget when a client is
// added. `clientChoices` is the one function that answers "which names does
// this verb take", so install, uninstall and import complete exactly what
// their parsers accept -- aliases included.
const INSTALL_CLIENTS = clientChoices("install");

// Single source of truth for shell completion across bash/zsh/fish/powershell.
// MUST cover every dispatched subcommand in KNOWN_SUBCOMMANDS (src/subcommands.ts)
// -- the completion test imports that table directly and asserts every non-flag,
// non-`help` dispatched subcommand appears here, so drift fails the build.
export const SUBCOMMAND_SPEC: SubcommandSpec[] = [
  // Setup -- connect a client to yaw-mcp.
  // One-command onboarding: no positional (it works on every detected
  // client). Mirrors parseInitArgs in src/init-cmd.ts.
  {
    name: "init",
    description: "Detect clients, import their servers and wire yaw-mcp in",
    flags: [
      "--dry-run",
      "--json",
      "--yes",
      "--no-vault",
      "--remove-originals",
      "--force",
      "--repair",
      "--skip",
      "--help",
    ],
  },
  {
    name: "install",
    description: "Connect an MCP client to yaw-mcp",
    positional: [[...INSTALL_CLIENTS]],
    flags: [
      // --token and --no-yaw-mcp-config are still ACCEPTED (they warn and are
      // ignored) but are no longer suggested -- completing a deprecated flag
      // teaches it to new users.
      "--scope",
      "--project-dir",
      "--os",
      "--force",
      // --repair is the flag a setup script reaches for (replace a drifted
      // entry, no prompt) and --keep-legacy is the opt-out from the trim
      // install now performs by default. Both change what a re-run DOES, so
      // hiding them from the tab-completion is hiding the idempotence surface.
      "--repair",
      "--keep-legacy",
      "--skip",
      "--dry-run",
      "--list",
      "--all",
      "--detected",
      // parseInstallArgs accepts --help/-h, so it completes here like every
      // other subcommand.
      "--help",
    ],
  },
  // The subtract side. Same client list as `install` -- one INSTALL_CLIENTS
  // constant feeds both, so a new client cannot appear in one and not the
  // other. --force / -y gate the destructive write (confirm on a TTY, refuse
  // off one), so they MUST be completable for the same reason `remove`'s are:
  // a user who cannot tab --force will not discover how to script it.
  {
    name: "uninstall",
    description: "Remove the yaw-mcp entry from an MCP client",
    positional: [[...INSTALL_CLIENTS]],
    flags: ["--scope", "--project-dir", "--os", "--force", "--yes", "--keep-legacy", "--dry-run", "--help"],
  },
  // Local servers -- manage ~/.yaw-mcp/bundles.json (no account).
  // --command / --url / --header / --transport / --description are the
  // custom-server mode (a server you define rather than a catalog slug), and a
  // user who cannot tab them never learns `add` has that mode at all. Mirrors
  // parseAddArgs in src/local-add-cmd.ts -- and completion-cmd.test.ts now
  // pins BOTH directions, so a flag added to the parser without an entry here
  // fails the build.
  {
    name: "add",
    description: "Add a catalog server to bundles.json",
    positional: [["<slug>"]],
    flags: [
      "--env",
      "--command",
      "--url",
      "--header",
      "--transport",
      "--description",
      "--dry-run",
      "--json",
      "--catalog",
      "--git",
      "--git-token-secret",
      "--subdir",
      "--entry",
      "--project",
      "--yes",
      "--no-start-check",
      "--no-recovery",
      "--help",
    ],
  },
  // Same client list as install/uninstall -- one INSTALL_CLIENTS constant
  // feeds all three, so a new client cannot appear in one and not the others.
  // --remove-originals / --keep-originals answer the duplicate-run question
  // without a prompt, and --force answers the other one -- whether to change
  // a server bundles.json already has -- which off a TTY is refused without
  // it. A script needs both answers, so all three MUST be completable.
  // Mirrors parseImportArgs in src/import-cmd.ts.
  {
    name: "import",
    description: "Adopt the MCP servers a client already has into bundles.json",
    positional: [[...INSTALL_CLIENTS]],
    flags: [
      "--scope",
      "--project-dir",
      "--dry-run",
      "--remove-originals",
      "--keep-originals",
      "--force",
      // --all takes no client, so like install's --list / --all it has to be
      // completable at the client slot; --yes / --no-vault answer the vault
      // offer, which off a terminal has no other answer.
      "--all",
      "--yes",
      "--no-vault",
      "--help",
    ],
  },
  // --force / --yes gate the destructive removal (confirm on a TTY, refuse off
  // one), so they MUST be completable -- a user who cannot tab --force will not
  // discover the only way to script a remove. Mirrors parseRemoveArgs in
  // src/local-add-cmd.ts -- keep them in sync.
  {
    name: "remove",
    description: "Remove a local server",
    positional: [["<slug-or-namespace>"]],
    flags: ["--force", "--yes", "--keep-checkout", "--project", "--help"],
  },
  // The shell door onto a configured server. Its flags are the only way to
  // pass a JSON argument object without fighting shell quoting, so hiding them
  // from Tab hides the feature -- --args-stdin in particular is what a script
  // author reaches for once and never finds if it does not complete. Mirrors
  // parseCallArgs in src/call-cmd.ts -- keep them in sync.
  {
    name: "call",
    description: "Call one tool on one configured server",
    positional: [["<slug-or-namespace>"], ["<tool>"], ["<json>"]],
    flags: ["--args", "--args-stdin", "--json", "--help"],
  },
  // Keep these three in sync with KNOWN_SUBCOMMANDS: a verb that dispatches
  // but does not complete is invisible to anyone who found the CLI by
  // pressing Tab.
  {
    name: "search",
    description: "Search the public MCP catalog",
    positional: [["<text>"]],
    flags: ["--json", "--limit", "--catalog", "--help"],
  },
  {
    name: "set",
    description: "Change a per-server field in bundles.json",
    positional: [["<slug-or-namespace>"], ["<key=value>"]],
    flags: [
      "--json",
      "--force",
      "--yes",
      "--secret",
      "--secret-name",
      "--scheme",
      "--stdin",
      "--no-recovery",
      "--project",
      "--help",
    ],
  },
  {
    name: "enable",
    description: "Mark a server loadable -- isActive true",
    positional: [["<slug-or-namespace>"]],
    flags: ["--json", "--project", "--help"],
  },
  {
    name: "disable",
    description: "Keep a server out of the loaded set -- isActive false",
    positional: [["<slug-or-namespace>"]],
    flags: ["--json", "--project", "--help"],
  },
  { name: "list", description: "List the servers yaw-mcp loads locally", flags: ["--json", "--help"] },
  // Positional is the literal subcommand, not a placeholder -- `install` is
  // the only verb, and requiring it keeps room for later ones (list, prune)
  // without a bare `yaw-mcp sidecars` having ever meant something else.
  {
    name: "sidecars",
    description: "Install configured MCP servers into a managed directory",
    positional: [["install"]],
    flags: ["--yes", "--json", "--help"],
  },
  // Consent gate for a project-local .yaw-mcp/bundles.json. Flags mirror
  // parseTrustArgs in src/trust-cmd.ts -- keep them in sync. `tools` is the
  // literal sub-verb (`trust tools [<namespace>]`), and --accept / --all
  // belong to it.
  {
    name: "trust",
    description: "Approve a project-local bundles.json",
    positional: [["tools"]],
    flags: ["--yes", "--list", "--revoke", "--accept", "--all", "--json", "--help"],
  },
  // Per-tool policy. Slot 2 is `set`'s rule word; flags mirror
  // parsePolicyArgs in src/policy-cmd.ts -- keep them in sync.
  {
    name: "policy",
    description: "Show or edit the per-tool policy",
    positional: [["show", "set"], ["<namespace>"], ["read-only", "allow", "block", "confirm"]],
    flags: ["--scope", "--remove", "--json", "--help"],
  },
  {
    name: "try",
    description: "Wire a one-off trial of a catalog server",
    positional: [["<slug>"]],
    flags: ["--client", "--ttl", "--env", "--dry-run", "--yes", "--help"],
  },
  // --force / --yes skip the confirmation that gates the client-config
  // rewrite (required off a TTY), so they MUST complete for the same reason
  // `remove`'s do. Mirrors parseTryCleanupArgs in src/try-cmd.ts.
  {
    name: "try-cleanup",
    description: "Remove a wired trial",
    positional: [["<slug>"]],
    flags: ["--force", "--yes", "--help"],
  },
  // Inspection.
  // Flags mirror parseStatusArgs in src/status-cmd.ts -- keep them in sync.
  {
    name: "status",
    description: "Print a read-only snapshot of servers, vault and learning",
    flags: ["--json", "--help"],
  },
  // The call-ledger readers. Flags mirror parseLogsArgs / parseStatsArgs in
  // src/logs-cmd.ts -- keep them in sync.
  {
    name: "logs",
    description: "Show recorded tool calls from the local call ledger",
    flags: ["--server", "--tool", "--errors", "--since", "--limit", "--json", "--follow", "--help"],
  },
  {
    name: "stats",
    description: "Summarize recorded tool calls per server",
    flags: ["--since", "--json", "--help"],
  },
  { name: "doctor", description: "Print diagnostic of yaw-mcp setup", flags: ["--json", "--help"] },
  {
    name: "heal",
    description: "Re-point client entries whose launch file no longer exists",
    flags: ["--json", "--dry-run", "--quiet", "--help"],
  },
  // `servers` is not here because it no longer exists: it was deleted in
  // 1.0.0, and typing it gets the retired-verb hint from RETIRED_SUBCOMMANDS
  // in subcommands.ts. completion-cmd.test.ts pins it out of both this spec
  // and KNOWN_SUBCOMMANDS.
  {
    name: "bundles",
    description: "Browse curated multi-server bundles",
    positional: [["list", "match"]],
    flags: ["--json", "--help"],
  },
  // Maintenance.
  {
    name: "upgrade",
    description: "Move @yawlabs/mcp to the latest or Yaw Terminal bundled version",
    flags: ["--run", "--latest", "--json", "--help"],
  },
  // Flags mirror parseUpdateArgs in src/update-cmd.ts and parseShareArgs in
  // src/share-cmd.ts.
  {
    name: "update",
    description: "Move git servers to the commit their ref points at",
    positional: [["<namespace>"]],
    flags: [
      "--check",
      "--ref",
      "--to",
      "--git-token-secret",
      "--project",
      "--yes",
      "--no-start-check",
      "--json",
      "--help",
    ],
  },
  {
    name: "share",
    description: "Print the add command coworkers paste for a git server",
    positional: [["<namespace>"]],
    flags: ["--pin", "--project", "--json", "--help"],
  },
  // Same confirmation bypass as try-cleanup: parseResetLearningArgs accepts
  // --force / -y / --yes, and off a TTY the delete refuses without one.
  {
    name: "reset-learning",
    description: "Delete state.json: learning history and cached tool lists",
    flags: ["--force", "--yes", "--help"],
  },
  {
    name: "completion",
    description: "Print a shell completion script",
    positional: [["bash", "zsh", "fish", "powershell"]],
    flags: ["--help"],
  },
  // Secrets vault (local, encrypted). Actions/flags mirror parseSecretsArgs
  // in src/secrets-cmd.ts (its exported SECRETS_ACTIONS; completion-cmd.test.ts
  // checks the two agree). Slot 1 is the free-form <name>, except after
  // `recovery`, whose subcommands (RECOVERY_SUBCOMMANDS there) come from
  // `after` -- so they are never offered after `secrets set`.
  {
    name: "secrets",
    description: "Manage stored secrets",
    positional: [
      ["set", "get", "list", "remove", "unlock", "lock", "rotate", "reset", "audit", "recover", "recovery"],
      ["<name>"],
    ],
    after: { recovery: ["new", "remove"] },
    flags: ["--value", "--stdin", "--force", "--no-recovery", "--file", "--secret", "--server", "--json", "--help"],
  },
  // Other.
  {
    name: "audit",
    description: "Grade a stdio server against the compliance suite",
    positional: [["<namespace>"]],
    flags: ["--json", "--help"],
  },
  // --strict / --min-grade are forwarded verbatim to the mcp-compliance child
  // (see suiteArgs in compliance-cmd.ts) and are what turn a failing grade into a
  // non-zero exit, so they are the flags a CI gate is written around -- they
  // belong in completion even though this command's own parser only inspects
  // --help/--publish.
  {
    name: "compliance",
    description: "Run the compliance suite against a server",
    flags: ["--strict", "--min-grade", "--help"],
  },
  {
    name: "foundry",
    description: "Export the opt-in dispatch-trace corpus",
    positional: [["export"]],
    flags: ["--out", "--cap", "--json", "--help"],
  },
  { name: "help", description: "Show usage", flags: [] },
];

export function parseCompletionArgs(
  argv: string[],
): { ok: true; options: { shell: CompletionShell } } | { ok: false; error: string; help?: boolean } {
  const positional: string[] = [];
  for (const a of argv) {
    if (a === "--help" || a === "-h") {
      return { ok: false, error: COMPLETION_USAGE, help: true };
    }
    // Reject unknown flags loudly (same shape as the sibling parsers, e.g.
    // parseSecretsArgs) instead of silently dropping them.
    if (a.startsWith("-")) {
      return { ok: false, error: `yaw-mcp completion: unknown flag "${a}"\n\n${COMPLETION_USAGE}` };
    }
    positional.push(a);
  }
  if (positional.length === 0) {
    return { ok: false, error: `yaw-mcp completion: missing shell argument\n\n${COMPLETION_USAGE}` };
  }
  if (positional.length > 1) {
    return { ok: false, error: `yaw-mcp completion: too many arguments\n\n${COMPLETION_USAGE}` };
  }
  const shell = positional[0];
  if (shell !== "bash" && shell !== "zsh" && shell !== "fish" && shell !== "powershell") {
    return { ok: false, error: `yaw-mcp completion: unknown shell "${shell}"\n\n${COMPLETION_USAGE}` };
  }
  return { ok: true, options: { shell } };
}

export async function runCompletion(opts: CompletionCommandOptions): Promise<CompletionCommandResult> {
  const write = opts.out ?? createStreamWriter(process.stdout);
  const lines: string[] = [];

  // No missing-shell guard: parseCompletionArgs (above) rejects an absent or
  // unknown shell with exit 2 BEFORE index.ts dispatches, so the branch that
  // used to live here could not fire from any user input -- and the only test
  // that reached it had to call runCompletion directly. `shell` is required by
  // the options type instead, which moves the check to compile time.
  const script = renderScript(opts.shell);
  // Write the script WITHOUT print's trailing newline: every renderScript
  // branch already ends its last line with "\n", so routing it through print
  // appended a second one and every generated script ended with a blank line.
  // Harmless when the script is eval'd, but `completion bash >> ~/.bashrc`
  // accumulates a blank line per regeneration, and a byte-comparison against a
  // checked-in copy never matches. `lines` keeps the un-suffixed script so the
  // transcript callers assert on is unchanged.
  lines.push(script);
  write(script);
  return { exitCode: 0, lines };
}

export function renderScript(shell: CompletionShell): string {
  switch (shell) {
    case "bash":
      return renderBash();
    case "zsh":
      return renderZsh();
    case "fish":
      return renderFish();
    case "powershell":
      return renderPowershell();
  }
}

/** True when a positional value is a documentation placeholder, not a real
 *  completion candidate. Placeholders look like "<slug>" or "<name>". */
function isPlaceholder(s: string): boolean {
  return s.startsWith("<") && s.endsWith(">");
}

/** Completable candidates per positional slot. Filters placeholders out of
 *  each slot's alternatives and drops slots left empty (free-form args),
 *  while preserving each slot's ORIGINAL index so the generators' position
 *  math (cword / token count / zsh slot number) stays aligned with the
 *  argument the user is actually typing. */
function realPositionals(spec: SubcommandSpec): Array<{ candidates: string[]; index: number }> {
  return (spec.positional ?? [])
    .map((alternatives, index) => ({ candidates: alternatives.filter((a) => !isPlaceholder(a)), index }))
    .filter(({ candidates }) => candidates.length > 0);
}

function renderBash(): string {
  const subcommandList = SUBCOMMAND_SPEC.map((s) => s.name).join(" ");
  const topLevelFlags = "--help -h --version -V";
  const cases = SUBCOMMAND_SPEC.map((spec) => {
    // Emit one if-block per positional SLOT, offering every alternative for
    // that slot in a single compgen word list (so `install <TAB>` shows every
    // client at once). The slot's original index computes the cword
    // position (cword == slotIndex + 2 because COMP_WORDS[0] is "yaw-mcp",
    // COMP_WORDS[1] is the subcommand).
    //
    // The `$cur != -*` guard is load-bearing: each clause ends in an
    // unconditional `return 0`, so without it a flag typed AT the slot
    // (`install --<TAB>`) matched the positional clause, compgen'd against
    // the positional word list, and returned an empty COMPREPLY -- zero
    // candidates, and (`complete -F` without `-o default`) no fallback.
    // `install --list` / `--all` forbid a client argument, so slot 0 is the
    // ONLY position those flags can occupy; fish and powershell both offer
    // flags there. A dash word now falls through to the flag compgen below.
    // A slot-1 list that depends on the slot-0 word (COMP_WORDS[2]) goes
    // first: the plain slot clauses below return unconditionally.
    const afterClauses = Object.entries(spec.after ?? {}).map(
      ([word, candidates]) =>
        `    if [[ $cword -eq 3 && $cur != -* && "\${COMP_WORDS[2]}" == "${word}" ]]; then\n      COMPREPLY=( $(compgen -W "${candidates.join(" ")}" -- "$cur") )\n      return 0\n    fi`,
    );
    const posClauses = realPositionals(spec).map(
      ({ candidates, index }) =>
        `    if [[ $cword -eq $((${index} + 2)) && $cur != -* ]]; then\n      COMPREPLY=( $(compgen -W "${candidates.join(" ")}" -- "$cur") )\n      return 0\n    fi`,
    );
    // No `.filter(p => p !== "")` here: every posClause is a non-empty
    // multi-line if-block and the two tail lines are literals, so the filter
    // could never drop an element.
    const parts = [
      ...afterClauses,
      ...posClauses,
      `    COMPREPLY=( $(compgen -W "${spec.flags.join(" ")}" -- "$cur") )`,
      "    return 0",
    ];
    return `  ${spec.name})\n${parts.join("\n")}\n    ;;`;
  }).join("\n");

  return `# bash completion for yaw-mcp -- generated by \`yaw-mcp completion bash\`
# Install: save this to ~/.local/share/bash-completion/completions/yaw-mcp
#          or source it from your .bashrc.
_yaw-mcp() {
  local cur cword
  cur="\${COMP_WORDS[COMP_CWORD]}"
  cword=$COMP_CWORD

  if [[ $cword -eq 1 ]]; then
    COMPREPLY=( $(compgen -W "${subcommandList} ${topLevelFlags}" -- "$cur") )
    return 0
  fi

  case "\${COMP_WORDS[1]}" in
${cases}
  esac
}
complete -F _yaw-mcp yaw-mcp
`;
}

/** One zsh single-quoted word. Nothing is special inside single quotes, the
 *  quote itself included, so an embedded one is written as close-quote,
 *  backslash-quote, reopen (`'\''`). Exported for the test that pins it. */
export function zshSingleQuoted(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

function renderZsh(): string {
  // Descriptions come straight from the spec (single source of truth), so a
  // newly-added subcommand can never render with a blank zsh description.
  //
  // Two things this line has to get right, both of which were wrong before:
  //   1. `name[description]`, NOT `name:description`. `_values` takes each
  //      spec in `_arguments` form without the leading option name, so the
  //      description belongs in brackets; with a ':' zsh reads the text after
  //      it as an argument spec and the subcommand renders with no
  //      description at all. (`name:description` is `_describe` syntax.)
  //   2. Join with " \\\n" -- every spec line but the last must end in a
  //      line-continuation. Joining on a bare newline continued only the
  //      FIRST spec onto the `_values` call; every other one was emitted as a
  //      standalone command, so a user got `install` as the only candidate
  //      plus a `command not found: add:...` error per remaining spec on the
  //      first TAB.
  //   3. An apostrophe in a description. Each spec is one single-quoted word,
  //      so a bare one (`a client's ...`) ended the word early and left the
  //      script with an odd number of quotes -- zsh refused to load the whole
  //      file. zshSingleQuoted closes, escapes and reopens the quote.
  const subcommandList = SUBCOMMAND_SPEC.map((s) => `    ${zshSingleQuoted(`${s.name}[${s.description}]`)}`).join(
    " \\\n",
  );

  const argsCases = SUBCOMMAND_SPEC.map((spec) => {
    const lines = [`      ${spec.name})`];
    // Emit one _arguments entry per positional SLOT with every alternative
    // for that slot in its candidate group, using the slot's original index
    // for the zsh slot number (slot == slotIndex + 1 because zsh _arguments
    // slot numbering is 1-based and slot 1 is already claimed by the
    // subcommand dispatch in the outer _arguments call).
    const posArgs = realPositionals(spec).map(({ candidates, index }) => `'${index + 1}: :(${candidates.join(" ")})'`);
    // Flags are real zsh OPTION specs, not a `'*: :(...)'` rest group. The rest
    // group is only consulted once the numbered slots are used up, so at the
    // FIRST argument slot -- the only position `install --list` / `--all` can
    // occupy -- `yaw-mcp install --<TAB>` offered nothing at all. As option
    // specs zsh offers them at every position, which is what bash's `$cur != -*`
    // fallthrough already does. A bare name is a valid spec (no description
    // needed), and `(...)`-free so nothing here can open an action group.
    const flagArgs = spec.flags.map((f) => `'${f}'`);
    // Slot 1 keyed on the slot-0 word: inside the `*::arg:->args` state
    // $words is shifted, so $words[2] is that word. No slot-1 list exists
    // when `after` is used (slot 1 is free-form), so this is its only spec.
    const after = Object.entries(spec.after ?? {});
    const afterArgs =
      after.length === 0
        ? []
        : [
            `'2: :{${after.map(([word, candidates]) => `[[ $words[2] == ${word} ]] && compadd -- ${candidates.join(" ")}`).join("; ")}}'`,
          ];
    const argSpecs = [...posArgs, ...afterArgs, ...flagArgs];
    // `help` carries neither, and `_arguments` with no spec at all is a usage
    // error -- keep the inert rest group for that case only.
    lines.push(`        _arguments ${argSpecs.length > 0 ? argSpecs.join(" ") : "'*: :()'"}`);
    lines.push("        ;;");
    return lines.join("\n");
  }).join("\n");

  return `#compdef yaw-mcp
# zsh completion for yaw-mcp -- generated by \`yaw-mcp completion zsh\`
# Install: save this to a file on your $fpath named _yaw-mcp
#          (e.g., ~/.zsh/completions/_yaw-mcp), then rebuild completions:
#            autoload -U compinit && compinit
_yaw-mcp() {
  local context state line
  _arguments -C \\
    '1: :->cmd' \\
    '*::arg:->args'

  case $state in
    cmd)
      _values 'yaw-mcp subcommand' \\
${subcommandList}
      ;;
    args)
      case $line[1] in
${argsCases}
      esac
      ;;
  esac
}
_yaw-mcp "$@"
`;
}

function renderFish(): string {
  // One helper, emitted once, resolves the ACTIVE subcommand. The flag lines
  // below (and, one release later, the positional lines) used to be guarded
  // by `__fish_seen_subcommand_from <name>`, which
  // matches a token ANYWHERE on the line -- so `yaw-mcp sidecars install
  // --<TAB>` saw the `install` token (a positional VALUE of `sidecars`) and
  // offered install's flags, none of which `sidecars` accepts. The helper takes
  // the FIRST token that is one of yaw-mcp's own subcommands, so `sidecars`
  // wins there. It scans rather than indexing a fixed position because a
  // wrapper invocation (`command yaw-mcp ...`, `env FOO=1 yaw-mcp ...`) shifts
  // the subcommand off any hardcoded slot, and it reads `commandline -opc`
  // ONCE per call instead of once per guard.
  const header = `# fish completion for yaw-mcp -- generated by \`yaw-mcp completion fish\`
# Install: save this to ~/.config/fish/completions/yaw-mcp.fish
function __yaw_mcp_using_subcommand
  set -l tokens (commandline -opc)
  set -l known ${SUBCOMMAND_SPEC.map((s) => s.name).join(" ")}
  for tok in $tokens
    if contains -- $tok $known
      if test "$tok" = "$argv[1]"
        return 0
      end
      return 1
    end
  end
  return 1
end
complete -c yaw-mcp -f`;

  const subcommandLines = SUBCOMMAND_SPEC.map((spec) => {
    return `complete -c yaw-mcp -n __fish_use_subcommand -a ${spec.name}`;
  });

  const positionalLines: string[] = [];
  const flagLines: string[] = [];
  for (const spec of SUBCOMMAND_SPEC) {
    // One `complete` line per positional SLOT, offering every alternative for
    // that slot in a single space-separated -a list (fish splits it into
    // individual candidates). The slot's original index keeps the position
    // guard's argument count right: `count (commandline -opc)` returns the
    // number of tokens before the cursor (including "yaw-mcp" and the
    // subcommand), so the expected count for slotIndex N is N + 2.
    for (const { candidates, index } of realPositionals(spec)) {
      const expectedCount = index + 2;
      // Same active-subcommand helper the flag lines use (see the header
      // above): `__fish_seen_subcommand_from` matches its argument ANYWHERE
      // on the line, so with a positional VALUE that is also a subcommand
      // name (`sidecars install`, `secrets list`) the token count alone
      // decided whose candidates fish offered.
      positionalLines.push(
        `complete -c yaw-mcp -n "__yaw_mcp_using_subcommand ${spec.name}; and test (count (commandline -opc)) -eq ${expectedCount}" -a "${candidates.join(" ")}"`,
      );
    }
    // Slot 1 keyed on the slot-0 word: three tokens before the cursor
    // (yaw-mcp, the subcommand, that word), the third being the key.
    for (const [word, candidates] of Object.entries(spec.after ?? {})) {
      positionalLines.push(
        `complete -c yaw-mcp -n "__yaw_mcp_using_subcommand ${spec.name}; and test (count (commandline -opc)) -eq 3; and test (commandline -opc)[3] = ${word}" -a "${candidates.join(" ")}"`,
      );
    }
    for (const f of spec.flags) {
      // `-l` takes a LONG option name (no dashes). Only emit for `--` flags;
      // a single-dash flag (e.g. `-V`) would produce invalid `-l -V` syntax.
      if (!f.startsWith("--")) continue;
      const long = f.slice(2);
      flagLines.push(`complete -c yaw-mcp -n "__yaw_mcp_using_subcommand ${spec.name}" -l ${long}`);
    }
  }

  return [header, "", ...subcommandLines, "", ...positionalLines, "", ...flagLines, ""].join("\n");
}

function renderPowershell(): string {
  const subcommandNames = SUBCOMMAND_SPEC.map((s) => `'${s.name}'`).join(", ");
  const caseBranches = SUBCOMMAND_SPEC.map((spec) => {
    const flags = spec.flags.map((f) => `'${f}'`).join(", ");
    // Emit one guarded block per positional SLOT, adding every alternative
    // for that slot to the candidate array. The guard compares the slot's
    // index against $argIndex -- the NORMALIZED index of the argument being
    // completed, where 0 is the first argument after the subcommand.
    //
    // It must NOT compare a raw $tokens.Count: this switch only runs once the
    // user is past the subcommand, so a `Count -eq 2` test for slot 0 is dead
    // code and no positional candidate would ever be offered. A raw count is
    // also ambiguous, because a partially typed word is already part of
    // $tokens ("install <TAB>" and "install cl<TAB>" are both slot 0 but have
    // different counts); $argIndex normalizes that away below.
    const positionalLines = realPositionals(spec)
      .map(
        ({ candidates, index }) =>
          `      if ($argIndex -eq ${index}) { $completions += @(${candidates.map((c) => `'${c}'`).join(", ")}) }`,
      )
      .join("\n");
    // Slot 1 keyed on the slot-0 word, which is $tokens[2] whenever
    // $argIndex is 1 (a partial word at slot 1 is $tokens[3]).
    const afterLines = Object.entries(spec.after ?? {})
      .map(
        ([word, candidates]) =>
          `      if ($argIndex -eq 1 -and $tokens[2] -eq '${word}') { $completions += @(${candidates.map((c) => `'${c}'`).join(", ")}) }`,
      )
      .join("\n");
    const positionalBlock = [positionalLines, afterLines]
      .filter((b) => b !== "")
      .map((b) => `${b}\n`)
      .join("");
    return `    '${spec.name}' {
${positionalBlock}      $completions += @(${flags})
    }`;
  }).join("\n");

  return `# PowerShell completion for yaw-mcp -- generated by \`yaw-mcp completion powershell\`
# Install: yaw-mcp completion powershell | Add-Content $PROFILE
#          then reload your profile. Not \`>> $PROFILE\`: Windows PowerShell 5.1
#          appends UTF-16 there, which corrupts an existing UTF-8 profile.
Register-ArgumentCompleter -CommandName yaw-mcp -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $tokens = @($commandAst.CommandElements | ForEach-Object { $_.ToString() })
  $completions = @()
  # $argIndex is the normalized index of the positional being completed: 0 is
  # the first argument AFTER the subcommand. $tokens[0] is "yaw-mcp" and
  # $tokens[1] is the subcommand, hence -2. A partially typed word is already
  # one of $tokens, so back off one more when $wordToComplete is non-empty --
  # that keeps "install <TAB>" and "install cl<TAB>" both on slot 0. Negative
  # means the user is still on the subcommand itself.
  $argIndex = $tokens.Count - 2
  if ($wordToComplete -ne '') { $argIndex-- }
  if ($argIndex -lt 0) {
    $completions = @(${subcommandNames}, '--help', '-h', '--version', '-V')
  } else {
    switch ($tokens[1]) {
${caseBranches}
    }
  }
  $completions | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
    [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
  }
}
`;
}
