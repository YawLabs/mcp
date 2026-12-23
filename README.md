# @yawlabs/mcp

**One install. Every MCP server. Managed from one place.**

Yaw MCP (the `yaw-mcp` CLI) is an MCP server that fronts every other MCP server you use. Point each AI client (Claude Code, Claude Desktop, Cursor, VS Code) at it once, and your servers load lazily from a single connection instead of a hand-edited `mcpServers` block per client.

It runs entirely on your machine. No account, no sign-in, no telemetry -- your servers live in a local `bundles.json` and your credentials in a local encrypted vault. Running as an MCP server, its only outbound calls are two background npm checks: one for its own updates (`YAW_MCP_AUTO_UPGRADE=0` to disable) and, if you have run `yaw-mcp sidecars install`, a once-a-day check that the managed sidecar packages are current (`YAW_MCP_SIDECAR_REFRESH=0` to disable). One more is conditional: if a configured server launches through `uv`/`uvx` and `uv` is not on your PATH, yaw-mcp downloads Astral's `uv` release from GitHub once and caches it (see [Runtime detection & `uv` bootstrap](#runtime-detection--uv-bootstrap)). `yaw-mcp add`, `search` and `try` fetch the public server catalog on demand. Nothing else leaves your machine.

It earns its keep when you hit any of these:

- **More than one client.** Define a server once in `bundles.json`; every client on the machine picks it up. No copy-pasting the same JSON into four config files. (Sync `bundles.json` across machines with your dotfiles if you want it everywhere.)
- **Tool-context bloat.** The `dispatch` meta-tool ranks your servers against the task and loads only the top match. A 30-server setup keeps a handful of tools in context at a time instead of hundreds.
- **Tokens you'd rather not leave in disk configs.** Credentials live encrypted in a local vault and inject at spawn time. Rotate once; every client picks up the new value.
- **A trust signal before you activate.** Every scored server shows an A-F compliance grade. Set `YAW_MCP_MIN_COMPLIANCE=B` to refuse anything below.

One client, a few servers? `claude mcp add` is fine -- yaw-mcp's value shows up when that setup stops scaling.

## How it works

```
Your MCP client (Claude Code, Cursor, ...)
    |
    |  single stdio connection
    v
@yawlabs/mcp  --lazy load-->  GitHub | Slack | Stripe | ...  (your servers)
```

1. Add servers with `yaw-mcp add <slug>` (or edit `~/.yaw-mcp/bundles.json` directly).
2. yaw-mcp reads that file on startup.
3. The model uses a handful of **meta-tools** to control which servers' tools are in context. Adding a server puts it on your list; loading it brings its tools into the session.

| Meta-tool | What it does |
|-----------|--------------|
| `mcp_connect_dispatch` | Describe a task in plain English; picks the best server, loads its tools, exposes them in one call. The fast path. |
| `mcp_connect_discover` | List available servers, optionally ranked by a context string. Auto-loads the top match when one clearly wins. Tool-name lists are capped at five per server; pass `server` for one server's full list. `listOnly: true` (for client UIs) returns the same listing with no side effects: no auto-load, no idle tick, no install suggestions. |
| `mcp_connect_activate` / `deactivate` | Load / unload specific servers by namespace. |
| `mcp_connect_read_tool` | Return one tool's schema without loading its server. |
| `mcp_connect_find_tool` | Search every installed server's tools by what they do, from cache: nothing is loaded and no server is contacted. A hit on a loaded server carries its full schema. |
| `mcp_connect_exec` | Run a short declarative pipeline of tool calls in one round-trip (`{"$ref": "<step>[.path]"}` splices prior outputs; `<step>[structured].path` reads `structuredContent`; no eval, max 16 steps). A step may add `pick: [paths]` to trim its echoed output, or `forEach: {"$ref": ...}` to call once per array element; an entry may instead be `{"parallel": [steps]}` to run 2+ calls at once (max 4 concurrent, 32 per `forEach`, 64 calls per exec). `dryRun: true` runs every check and returns the plan, calling nothing. |
| `mcp_connect_bundles` | List curated multi-server presets (PR review, DevOps incident, ...) and match them against your config. |
| `mcp_connect_suggest` | Surface recurring multi-server workflows learned from usage, with a ready-to-run `activate` call. |
| `mcp_connect_secrets` | Show which local-vault secrets each server's `${secret:NAME}` refs resolve to -- by name only, never a value. |
| `mcp_connect_health` | Call counts, error rates, and latency per loaded server. |

**What `tools/list` carries.** By default (`gateway`) it is the meta-tools above plus the tools of the servers loaded *this session* -- never the whole catalog, which on a large install ran to ~27,000 tokens before the first prompt. The routing advice (dispatch for a concrete task, discover to browse, exec for a known chain, loading is per session) is sent once as the server's MCP `instructions`, which Claude Code puts in the system prompt, so the per-tool descriptions stay short. A client that cannot defer tool descriptions and inlines every listed tool into every request gets `lite` instead: only `mcp_connect_exec`, `mcp_connect_find_tool` and `mcp_connect_read_tool` are listed, which between them find, describe and call any installed tool (exec loads a cached server on first use). yaw-mcp picks `lite` on its own when the client identifies itself as `typed-cli` (in the MCP `initialize` handshake, or on 2026-07-28 in each request's `clientInfo`); the unlisted meta-tools stay callable by name. `YAW_MCP_TOOL_EXPOSURE` overrides either default.

**The list changes during a session, on purpose.** `tools/list` reflects what this yaw-mcp process has loaded: loading and unloading a server adds and removes its tools, and each change is announced with `list_changed` (on 2026-07-28, through `subscriptions/listen`) and never cached (`ttlMs: 0`). MCP 2026-07-28 (SEP-2567) asks that lists not vary per connection; on stdio one client owns one yaw-mcp process, so this is the server's own state changing through its own tools, which is what `listChanged` is for. Servers are listed in namespace order, so the same loaded set gives the same list whatever order it was loaded in, and when two namespaces flatten onto one tool name the lexically first one owns it. See [`docs/protocol-eras.md`](./docs/protocol-eras.md) for both protocol eras, including what a 2026-07-28 session does without server-to-client requests.

**Ranking.** dispatch/discover rank with BM25, computed locally. On top of the ranker, three signals adjust scores:

- **Health-aware** -- servers that recently failed or error often get down-ranked (never boosted above raw).
- **Learning** -- servers that succeeded before get a small nudge (+10% max), persisted across restarts.
- **Sampling tiebreak** -- when the top two are within 10% and your client supports [MCP sampling](https://modelcontextprotocol.io/specification/server/sampling), yaw-mcp asks your own model to pick (no extra provider key or cost).

Servers auto-unload after ~10 tool calls to other servers, so context stays clean even if you forget. The threshold is adaptive per namespace (`[5, 50]`): bursty servers get more patience, long-idle ones unload at the baseline. A server that is expensive to *start* can opt out entirely with `yaw-mcp set <server> pinned=true` -- it then stays loaded however idle it gets, and `mcp_connect_health` still reports how idle that is.

## Install

### One command (recommended)

```bash
npx -y @yawlabs/mcp@latest install <claude-code|claude-desktop|cursor|vscode|windsurf|gemini-cli|zed|cline|continue|codex-cli|typed>
```

This edits the chosen client's config (correct path + JSON shape for your OS) to launch yaw-mcp. On Windows it wraps `npx` in `cmd /c` (without which MCP clients hit `ENOENT` on the `npx.cmd` shim), except for Continue, Codex CLI and typed, which resolve that shim themselves and get a bare `npx`. Run it once per client. `mcp` is accepted too, as another name for Claude Code's project scope (`<project>/.mcp.json`).

`install typed` writes typed's own `~/.config/typed/mcp.json` (the same path on every OS, whatever `CLAUDE_CONFIG_DIR` says), which typed ranks above the user-scope files it shares with Claude Code -- so it wins over an `mcp` entry Yaw Terminal manages in `~/.claude.json`, while a project's `.mcp.json` still wins over it. On a Yaw Terminal machine that is a trade when install writes an `npx` entry (no oam, or no global install to point it at): the entry replaces Yaw Terminal's local launch for typed, and npx resolves `@latest` on every typed start, which is slow and can exceed typed's MCP connect timeout. Install says so when it happens; `npm i -g @yawlabs/mcp` with oam installed, then a re-run, writes a fast absolute-path entry instead, or raise `MCP_TIMEOUT`. **It needs a typed CLI newer than 1.5.0** -- typed 1.5.0 and older do not read `~/.config/typed/mcp.json` at all; with one of those, use `install claude-code`, whose files typed also reads. `install typed` checks the typed CLI bundle on this machine (`~/.config/typed/typed-cli/cli.mjs`, or `$TYPED_CLI_BUNDLE`) and warns when it cannot read the file yet, naming `typed update`, which installs the newest typed release. Like `install claude-code`, it adds `mcp__mcp__*` to `permissions.allow` in Claude Code's user `settings.json`, which typed reads for permissions too -- `$CLAUDE_CONFIG_DIR/settings.json` when that is set, so outside a Yaw Mode pane the grant is scoped to that config dir while typed's `mcp.json` is not, and install says so. The two clients share that one grant, so `uninstall` of either keeps it while the other still has its entry (or typed still loads an `mcp` entry from another file it reads), and says so. In a Yaw Mode pane, where `CLAUDE_CONFIG_DIR` is a per-pane overlay (a `yaw-mode-*` directory) whose `settings.json` is discarded with the pane, install and uninstall of either client at user scope add and remove the grant in `~/.claude/settings.json` too (augment). In a fresh pane, which keeps nothing of its overlay, install says what goes with the pane -- the grant at user scope, and for `install claude-code` its entry in the overlay's `.claude.json` as well (at local scope, that entry alone) -- and to install from a normal shell to keep it.

`install codex-cli` writes an `[mcp_servers.mcp]` table into Codex's `config.toml` (`$CODEX_HOME/config.toml`, else `~/.codex/config.toml`; the project's `.codex/config.toml` at `--scope project`) and, when the file does not set it, adds `mcp_optional_startup_grace_ms = 0` on one line above the first table: without it, Codex 0.151 and later give optional MCP servers one shared second to start and leave a slower yaw-mcp's tools out of the whole session. The key is add-only -- a value you set yourself is left alone, and install says so -- and `--dry-run` shows the line before anything is written. A re-run over an entry that is already correct adds it to a file set up before install did; `install --list` marks such a row `installed (setting missing)`, and `doctor` names the run. `uninstall codex-cli` leaves the key in place.

Claude Desktop on Linux is not supported yet. Anthropic ships a Linux beta but has not documented where it reads `claude_desktop_config.json`, so `install claude-desktop` refuses on Linux rather than write a guessed path, and `--all` skips it. Add the entry by hand, or use another client.

Useful flags:

- `--scope user|project|local` -- which file to write. Claude Code supports user, project and local; Cursor, VS Code, Gemini CLI, Zed, Continue and Codex CLI support user and project; Claude Desktop, Windsurf, Cline and typed are user-only.
- `--dry-run` -- print what would be added (never the rest of the file) and exit without writing.
- `--repair` / `--force` / `--skip` -- what to do about an existing `mcp` entry that differs from the one install writes. `--repair` brings it up to date and keeps the string values in its `env` block (where the [secret vault](#local-secret-vault) has you put `YAW_MCP_VAULT_PASSPHRASE`); on an entry that already matches it does what a plain re-run does -- nothing, unless the file lacks a top-level setting install adds (Codex CLI's startup grace, above), which it writes. `--force` overwrites it outright, `env` included, naming each key it drops. `--skip` leaves it, and the rest of the file, untouched. Without one of them install prompts on a TTY; off a TTY it shows what differs and refuses with exit 2 (a real failure, such as a malformed config, exits 1). Under `--all` the run exits 2 when every client that did not succeed was refused this way, and 1 if any one failed.

After it writes, install reports two things it did **not** change. First, how many servers `~/.yaw-mcp/bundles.json` gives yaw-mcp to serve -- and when that is none, the `yaw-mcp add <slug>` step still to take -- though no longer *before* a restart, since yaw-mcp re-reads that file while the session runs and picks up a server added afterwards on the next `mcp_connect_*` call. Second, how many other MCP servers were already configured in the client file it just edited; those keep launching directly from the client, and installing yaw-mcp does not move them behind the broker. The count is a number, never the server names. Under `--all` the bundles.json line prints once for the run, while the per-client count prints under each client.

Or work across every client at once:

```bash
yaw-mcp install --list       # detect clients + show install state (read-only)
yaw-mcp install --detected   # install into every client --list finds a config file for
yaw-mcp install --all        # install into every client yaw-mcp supports on this OS
```

`--all` plans from the list of clients yaw-mcp supports on this OS, so it creates a config for a client you may not have. `--detected` is the same run narrowed to the clients this machine actually has: one with a config file at any scope, wired in at its user scope. A client that is installed but has never written its config is not detected -- `install <client>` reaches it -- and with no client detected the run writes nothing and exits 1. Like `--all` it takes no client, `--scope` or `--project-dir`.

When a client already has a different `mcp` entry, `install` asks on a terminal before overwriting it. Under `--all` or `--detected`, answering `[a]bort` (exit 1) or pressing Ctrl+C (exit 130) at that question ends the whole run and names the clients it did not attempt.

### Everything at once: `yaw-mcp init`

If you already use MCP servers in one or more clients, `init` is the whole setup in one run:

```bash
yaw-mcp init --dry-run            # show the whole plan, write nothing
yaw-mcp init                      # detect -> import -> vault -> install, then a summary
yaw-mcp init --remove-originals   # ...and take the imported servers out of each client
yaw-mcp init --json               # one JSON document on stdout, no questions asked
```

It detects the clients on this machine (what `install --list` finds), adopts each one's user-scope servers into `bundles.json` as one merged plan ([`import --all`](#cli)), offers to move their inline credentials into the [secret vault](#local-secret-vault) before anything is written, wires yaw-mcp into each detected client (`install --detected`), and ends with a summary: clients wired, servers adopted, conflicts, secrets moved, and an estimate of the tool and token footprint for the servers whose tools yaw-mcp already knows (the rest are measured the first time each is activated; no number is claimed for them).

It is non-destructive by default. Nothing is removed from a client config unless you pass `--remove-originals`, so each client keeps launching its own servers as well -- they would run twice -- and the summary says so and names the flag. With `--remove-originals` the imported entries come out of each client *after* it is wired in, and never from a client that ended up with no yaw-mcp entry. It is also safe to re-run: a server `bundles.json` already holds unchanged is not asked about, a vault reference already stored is kept rather than overwritten with the client's plain value, and install leaves a correct entry alone.

`--yes` moves credentials into the vault without asking and `--no-vault` never does; `--force` answers import's "this would change a stored server" question, and `--repair` / `--skip` answer install's about an existing `mcp` entry. Off a terminal a question with no flag to answer it is refused, not guessed: the import writes nothing and the run exits 2, though the clients are still wired in. Exit 1 means a client config could not be read or written, 130 a Ctrl+C.

> The launch entry is keyed `"mcp"`, so its tools surface under the `mcp__mcp__` namespace. Installs made before the rename used `"mcp.hosting"` / `"yaw-mcp"`; `yaw-mcp install` detects and migrates those.

### On a Yaw Terminal machine

[Yaw Terminal](https://yaw.sh) ships its own copy of yaw-mcp, and it keeps the global `yaw-mcp` CLI installed and on that **same version**: at each launch it installs the global copy if it is missing and moves it to the bundled version if it differs -- up or down. Yaw Terminal records which copy it ships in `bundled-pin.json` in yaw-mcp's cache directory (`%LOCALAPPDATA%\yaw-mcp\Cache` on Windows, `~/Library/Caches/yaw-mcp` on macOS, `$XDG_CACHE_HOME/yaw-mcp` or `~/.cache/yaw-mcp` elsewhere), and yaw-mcp reads it:

- `yaw-mcp upgrade --run` moves a global install (npm, pnpm or bun) to exactly that version instead of npm's latest -- up or down -- and does nothing when it already matches. The background self-upgrade moves a global install that is behind up to it, and never downgrades one (that is Yaw Terminal's job, under its global-sync setting). `yaw-mcp upgrade --run --latest` installs npm's latest anyway; Yaw Terminal moves it back at its next launch unless its global-sync setting is off. To get a newer yaw-mcp, update Yaw Terminal.
- `yaw-mcp doctor` lists every copy the machine runs under COPIES -- the bundled one, the one doctor runs from, and the tree each client's `oam run` entry launches -- and warns (exit 2) about any that is on a different version from the bundled one.

The pin is used only when the copy it names is still there, inside a Yaw Terminal app bundle, and its `package.json` is `@yawlabs/mcp`; the version comes from that `package.json`. On a machine without Yaw Terminal there is no pin, so nothing changes: `npm i -g @yawlabs/mcp` is the install, and `upgrade` and the self-upgrade follow npm's latest.

### Manual install

The JSON shape (top-level `mcpServers`, except VS Code uses `servers` in `.vscode/mcp.json`):

```json
{
  "mcpServers": {
    "mcp": { "command": "npx", "args": ["-y", "@yawlabs/mcp@latest"] }
  }
}
```

On **Windows**, use `"command": "cmd", "args": ["/c", "npx", "-y", "@yawlabs/mcp@latest"]`.

### Running yaw-mcp on oam

yaw-mcp can host itself on [oam](https://oamjs.org), a Rust+V8 JavaScript runtime built for this shape of workload — short-lived, mostly-idle MCP processes.

`yaw-mcp install` writes the oam entry for you when two things are true:

- **oam is installed** — `curl -fsSL https://oamjs.org/install.sh | sh`, or `irm https://oamjs.org/install.ps1 | iex` on Windows. Those install the current release, which always satisfies the minimum. An older build is refused rather than silently used: the minimum is the last oam release yaw-mcp's own check (`npm run verify:oam-floor` in the repo) hosted a real MCP server on -- not the latest release, so a new oam release does not by itself raise it -- and nothing older than that is supported. `yaw-mcp doctor` prints the exact minimum under OAM RUNTIME, and `oam self-update` is the fix when yours is below it.
- **yaw-mcp is durably installed** — `npm i -g @yawlabs/mcp`, or a project `node_modules`. A path in the npx cache is deliberately not used: that directory is evictable, and an entry pointing into it breaks the moment npm cleans it.

Neither is required, and nothing breaks without them — the npx entry is written as before, and install tells you which one you got. Afterwards `yaw-mcp doctor` marks a client whose entry launches the broker on oam with `(runs on oam)`, and its OAM RUNTIME section reports the binary, version, and minimum.

The entry it writes:

```json
{
  "mcpServers": {
    "mcp": { "command": "/path/to/oam", "args": ["run", "--no-check", "/path/to/@yawlabs/mcp/dist/index.js"] }
  }
}
```

Two consequences worth knowing. It pins a path, so it does not re-resolve `@latest` on every spawn the way the npx entry does — `npm update -g` still picks up new versions, because it rewrites that path in place, and an app upgrade that deletes the directory the path named (a scoop `current` junction is used instead, where one exists) is repaired by the broker's startup sweep or by `yaw-mcp heal`. And this setting is about the **broker itself**; which runtime the *sidecars* get is decided separately, below.

### Which runtime the sidecars get

When oam is installed and meets the minimum, yaw-mcp hosts the MCP servers it spawns on it. Nothing needs configuring — install oam and the sidecars move over. Without oam the launch still does not spawn raw npx when it can be helped: the package is resolved on disk (the managed sidecar tree first, then durable installs, then npm's npx cache) and spawned as `node <entry>` — a direct spawn that skips npx's per-spawn registry re-resolution. Only a package with no resolvable on-disk copy falls back to npx itself, and no warning is printed for any of this, because nothing was asked for.

Only Node-based launches are rewritten. A server whose command is `docker`, `uvx`, or a native binary is left alone, as is an npx package that cannot be found on disk.

A `node` launch that puts node runtime flags before its script moves over with them when every flag is one yaw-mcp has checked behaves the same on oam: `--max-old-space-size=<mb>`, `--max-http-header-size=<n>`, `--dns-result-order=<order>`, `--disable-warning=<code>`, `--process-timeout=<n><ms|s|m|h>`, `--no-warnings`, `--no-deprecation`, `--trace-warnings`, `--trace-deprecation`, `--throw-deprecation`, `--trace-uncaught`, `--expose-gc` and `--pending-deprecation`. A value has to be given with `=`. Any other flag — `--enable-source-maps`, `--report-on-process-timeout`, `--inspect`, `--require`, or one of these with its value as a separate argument — keeps that server on node, and `yaw-mcp doctor` names the flag.

Two more npx shapes stay on npx, because npx re-resolves its spec against the registry while `oam run <entry>` — and the managed `node <entry>` spawn — just run whatever sits at the path they are handed. A spec that **constrains the version** keeps npx unless the copy on disk can be shown to satisfy it — an exact pin moves over only when the resolved copy declares that same version, and a range or partial (`^1.2.3`, `~1.2`, `1.x`) always keeps npx, since honouring one would mean evaluating semver ranges against the tree. A spec naming a **git or path target** (`npx -y ./local-server`, `github:owner/repo`) keeps npx too: it is not a package name, so there is nothing to look it up as. A plain `@latest`, or no version at all, is the everyday case and does move over.

**One tradeoff worth knowing.** `npx -y <pkg>@latest` re-resolves that tag on every spawn, so those servers update themselves. Once a server moves onto `oam run <entry>` or the managed `node <entry>` spawn, it runs the copy already on disk — oam has no fetch-on-demand, and the direct spawn deliberately doesn't re-resolve either — and npx stops running for that server, so the copy stops being refreshed. The version pins itself until something fetches a newer one. yaw-mcp logs the resolved version once per package at startup so this is visible rather than silent, and picks the newest copy present.

### Installing the servers durably

```
yaw-mcp sidecars install
```

Installs the npx-launched servers from your `bundles.json` into `~/.yaw-mcp/sidecars`, and yaw-mcp resolves from there in preference to npm's npx cache. That gives one copy per package at a version that is written down, instead of whichever of the several copies in the cache happened to be newest — and re-running the command is how you move them forward.

It is not automatic and nothing requires it. Acquiring packages means network and minutes, and the connect path is what an MCP client blocks on while waiting for its tools; a first connect that silently turned into an npm install would be the wrong trade. Without it, resolution falls back to the npx cache exactly as before.

Only npx servers naming a **registry package** are installed. An npx launch pointing at a git or path target — `npx -y github:owner/repo`, `npx -y ./local-server` — is skipped and named in the output; those keep using npx, since resolving them would mean fetching the target just to learn the name it declares. Two servers pinning the same package at different versions is also reported: one flat `node_modules` holds a single version, so the command tells you which one it installed rather than letting the loser start on something it did not ask for.

`yaw-mcp doctor` prints the installed version of each configured package under OAM RUNTIME, so a pinned or missing one is visible. To keep npx's self-updating behavior for a particular server instead, give its spec a version range (`pkg@^1.2.3`) or a git/path target — the shapes that always stay on npx. A per-server `runtime: "node"` does NOT keep it: that escape hatch opts out of oam, and the managed tree still supplies the spawn.

`--json` emits the same keys on every run — `root`, `installed`, `reason`, `error`, `updateError`, `markerError`, `unhosted`, `conflicts`, `skipped`, `git` — so a script can read the result without first working out which path it took.

To override, in `~/.yaw-mcp/bundles.json`:

```json
{
  "defaultRuntime": "node",
  "servers": [{ "namespace": "postgres", "runtime": "oam" }]
}
```

- `runtime` on a server wins over everything, and `"node"` is the per-server escape hatch.
- `defaultRuntime` at the top level sets the machine-wide default; `"node"` opts the whole machine out.
- `YAW_MCP_DEFAULT_RUNTIME=node|oam` overrides `defaultRuntime` for one process.

`yaw-mcp doctor` prints the resolved runtime for every configured server, with the reason — including the cases where oam was wanted but not used, so a silent fallback is visible rather than guessed at.

## CLI

`yaw-mcp` with no subcommand runs as the MCP server, serving the servers in your `~/.yaw-mcp/bundles.json`. Most read-only subcommands accept `--json`. Run `yaw-mcp <cmd> --help` for per-command flags.

**Setup**

```bash
yaw-mcp init [--dry-run]       # one-command onboarding: detect clients, import their servers, wire yaw-mcp in
yaw-mcp install <client>       # connect a client to yaw-mcp (see above)
yaw-mcp uninstall <client>     # unwire a client; leaves servers in bundles.json untouched
yaw-mcp doctor [--json]        # diagnose config, clients, learning, reliability, upgrade
yaw-mcp status [--json]        # read-only snapshot of loaded servers, activity, vault state, and call counts
yaw-mcp logs [--server <ns>] [--tool <name>] [--errors] [--since 2h] [--limit <n>] [--json] [--follow]
                               # recorded tool calls, newest last, from the local call ledger
yaw-mcp stats [--since 7d] [--json]   # per-server calls, error rate, p50/p95 latency, most-used tools
```

`doctor` is not offline: it asks the public npm registry for the latest version of `@yawlabs/mcp` and of each sidecar package that is both named in `bundles.json` and installed in the managed tree. Each answer is cached for 24 hours in `~/.yaw-mcp/registry-cache.json`, so a repeated run inside that window makes no request, and a newly published version can take up to a day to show under UPGRADE AVAILABLE or as a stale sidecar. A missing, corrupt or expired entry is fetched again, and an unreachable registry is never cached. Under `YAW_MCP_DISABLE_PERSISTENCE=1` the cache is not used at all: it is neither read nor written, and every run asks the registry.

`logs` and `stats` read the local call ledger, `~/.yaw-mcp/calls.jsonl`. The server appends one line to it per proxied tool call, policy refusal, server load and server unload: the time, the server and tool, whether it was a direct call or an `mcp_connect_exec` step, the outcome (with an error category on a failure), the duration, the result size in bytes, the client's name and a per-session id. Argument values and results are never recorded -- only sizes -- and the file stays on your machine; nothing is sent anywhere. `logs --errors` keeps failed calls, calls yaw-mcp could not route, failed loads and refusals; `--tool` takes the server's own name for a tool or the namespaced name the client calls; `--follow` keeps printing new events until Ctrl-C; `--json` prints one event per line. `stats` counts the calls a server answered (a call yaw-mcp could not route, or one the client cancelled, is left out) over the last 7 days unless `--since` says otherwise. The file rotates at 5 MB into `calls.jsonl.1`, so at most two generations are kept. `yaw-mcp call` talks to a server directly rather than through the running broker, so its calls are not in the ledger. Set `YAW_MCP_CALL_LEDGER=0` to stop recording.

**Servers** -- managed in `~/.yaw-mcp/bundles.json`, browse the catalog at [yaw.sh/mcp/catalog](https://yaw.sh/mcp/catalog/):

```bash
yaw-mcp add <slug> [--env KEY=value] [--dry-run]   # add a catalog server to bundles.json
yaw-mcp add <name> --command "npx -y my-mcp"       # ...or define a local server yourself
yaw-mcp add <name> --url https://host/mcp          # ...or a remote one
yaw-mcp add [<name>] --git <url>[#ref]             # ...or build one from a git repo (see Private git servers)
yaw-mcp update [<name>] [--check] [--to <sha>]     # move git servers to their branch's new commit (yaw-mcp itself: upgrade)
yaw-mcp share <name> [--pin]                       # print the one-line add --git command coworkers paste
yaw-mcp import <client> [--dry-run]                # adopt the servers a client already has
yaw-mcp import --all [--dry-run]                   # ...from every detected client, as one merged plan
yaw-mcp remove <slug-or-namespace-or-name>         # drop a server
yaw-mcp add|remove|set|enable|disable ... --project   # the same edit, on the project's .yaw-mcp/bundles.json instead of yours
yaw-mcp list [--json]                              # list configured servers with their cached compliance grade
yaw-mcp try <slug> [--client <name>] [--ttl 1h]    # wire a one-off trial straight into your client (expires)
yaw-mcp try-cleanup <slug>                          # remove a trial early (doctor GCs expired ones)
yaw-mcp trust [--yes|--list|--revoke [<path>]]     # approve the project-local .yaw-mcp/bundles.json found from cwd so yaw-mcp loads it (pinned to its exact contents)
yaw-mcp policy show [<namespace>] [--json]         # each server's effective tool policy, with the scope and file every rule comes from
yaw-mcp policy set <namespace> read-only|allow <tool..>|block <tool..>|confirm on|off   # edit it (see Tool policy)
yaw-mcp trust tools [<ns>]                          # show servers whose tool names, descriptions or schemas changed since yaw-mcp first saw them (warning only)
yaw-mcp trust tools --accept <ns>|--all             # accept the change: re-pin that server (or every flagged one) to what it serves now
```

`add` is not `install`: `install <client>` connects an AI client to yaw-mcp; `add <slug>` adds an MCP server to yaw-mcp itself. `try` points the client directly at the upstream server, bypassing yaw-mcp, so you can evaluate it in isolation. `try-cleanup`, and `doctor` for an expired trial, take the entry back out of the client's config, Codex CLI's `config.toml` included; when `try-cleanup` cannot, it keeps the trial and exits 1 rather than report a cleanup that did not happen. A `--env` value lands in your shell history and process argv like any argument. With `add` it is stored in plain text in `bundles.json` (written owner-only, mode `0600`, on macOS and Linux; on Windows that mode is not applied -- Node maps it to the read-only attribute only -- so the file is protected by the NTFS permissions it inherits from your user profile) -- keep real credentials in the [local secret vault](#local-secret-vault) and pass `--env KEY='${secret:NAME}'` instead (the single quotes are for bash, zsh and PowerShell; in cmd.exe pass it unquoted, since `$` is not special there and cmd.exe would keep the quotes as part of the value). A `missing` row in `yaw-mcp secrets audit` whose name starts with `<malformed ref>` is a reference that did not parse -- fix the typo in `bundles.json`. With `try` the value is written inline, in plain text, into the client's own config for the trial's lifetime, and is not vault-resolved (the client spawns the server, not yaw-mcp).

**Servers you already have.** If a client is already configured with MCP servers, `yaw-mcp import <client>` reads that client's own config and adds every server in it to your `bundles.json` -- command, args, url, headers and env as they stand, so the imported server starts exactly as it did before. yaw-mcp's own entry is never imported, under any key that launches it. One kind of server is skipped, by name and with the reason on stderr: one written with a variable its client expands itself and yaw-mcp cannot -- VS Code's `${input:...}`, `${env:...}` and every other variable except `${workspaceFolder}` and `${workspaceFolderBasename}` in a workspace file; Cline's `${env:...}`; Cursor's `${env:...}`, plus `${workspaceFolder}` and `${workspaceFolderBasename}` in its user-scope file; Claude Code's `${VAR}` and `${VAR:-default}`. (Cursor's `${userHome}`, `${pathSeparator}` and `${/}` are filled in from this machine, and the workspace variables from the project directory.) yaw-mcp expands only `${secret:NAME}`, so such an entry would launch with the literal text; add it by hand with the value -- `yaw-mcp add <name> --command ... --env KEY='${secret:NAME}'` for a local server, `yaw-mcp add <name> --url <url> --header 'Authorization: Bearer ${secret:NAME}'` for a variable in a header. A variable in a url has no `${secret:NAME}` form (yaw-mcp fills those in only in env and headers), so write the value into the url, or send it as a header if the server accepts one. The skip does not change the exit code; when it took every server, the run says `Nothing imported` rather than that the file holds none. A config file that does not exist or is empty is not an error either: `import` says there is nothing to import and exits 0, while a file it cannot read or parse exits 1. A server `bundles.json` already has is merged, the client's copy winning; when that would change the stored entry, `import` shows what differs and asks first on a terminal (`[o]verwrite`, `[s]kip` or `[a]bort`, and a bare Enter skips that server), and off one it writes nothing and exits 2 unless you pass `--force`. `--dry-run` shows what would come across without writing anything, and with `--remove-originals` it also lists the client entries a real run would remove, or says why it would remove none.

**Every client at once.** `yaw-mcp import --all` does the same for every client detected on this machine (the ones `install --list` finds a config file for), each at its user scope, and prints one merged plan. A server two clients define identically is imported once and listed `also in: <client>`. When two clients define the same server with different settings (another `env` key, another argument), or different servers under one namespace, that is a **conflict**: the first client's copy is kept -- clients are read in a fixed order, so "first" is the same on every run -- the other is *not* imported, and both are named on stderr with the fields that differ (names only, never values). Nothing is merged field by field; to take the other copy instead, import that client on its own. "The same server" is judged by what it launches (the package, the script, the URL), not by the key a client filed it under. Servers skipped for a client-side variable are listed under their client, and scopes other than the user scope that hold servers are listed with the `yaw-mcp import <client> --scope ...` line that imports each. One client whose file cannot be read does not stop the others; the run then exits 1. `--all` takes no client, `--scope` or `--project-dir`.

**Credentials on the way in.** An import would otherwise copy every inline credential into `bundles.json` as plain text, so before anything is written it offers to move them into the [secret vault](#local-secret-vault) instead: an `env` value (local server) or header (remote server) whose name reads as a credential -- `GITHUB_TOKEN`, `API_KEY`, `Authorization` -- or whose value has the shape of an API key. Each one moved is stored as `<namespace>_<key>`, lowercased, and the entry gets the `${secret:NAME}` reference; a header keeps its scheme, `Bearer ${secret:NAME}`. On a terminal it asks (a bare Enter is no). `--yes` moves them without asking, `--no-vault` never does, and off a terminal with neither they stay plain and the run says so, naming the flag. The vault passphrase comes from `YAW_MCP_VAULT_PASSPHRASE` or a no-echo prompt, asked once for the whole import. A name the vault already holds is never replaced -- that key stays plain and is named -- and a value whose vault write fails stays plain too, without failing the import. A value that already carries a `${...}` is left alone. Once a reference is in `bundles.json` a later import keeps it rather than writing the client's plain value back over it. A value never appears in the transcript; `--dry-run` names what would be offered.

From Codex CLI, a server stored with `enabled = false` is imported switched off (`"isActive": false`), so it does not load until `yaw-mcp enable <namespace>`; the run says which ones. A Codex key `bundles.json` has no field for (`cwd`, `startup_timeout_sec`, `enabled_tools`, ...) is not carried over, and each one is named in a warning.

After an import the client is *still* launching those servers itself, so each one would run twice -- once directly, once through yaw-mcp (a Codex server stored `enabled = false` runs in neither place, and is not counted). `import` says so and offers to remove the originals from the client config: on a terminal it asks (a bare Enter is no), and off one it leaves them alone and names the `--remove-originals` flag. It refuses to remove them at all if the client has no yaw-mcp entry, since that entry is the only way it would still reach them -- run `yaw-mcp install <client>` first.

An imported entry carries no catalog slug, so its handles are its namespace and its **name** (the key the client used). `remove`, `set`, `enable` and `disable` all accept either: `yaw-mcp remove "GitHub Copilot"` works as well as `yaw-mcp remove githubcopilot`.

A credential that was sitting in the client config comes across as a plain value in `bundles.json` (file mode `0600` on macOS and Linux; on Windows that mode is not applied, so the file is only as private as the NTFS permissions it inherits from your user profile); the import prints the key names -- never the values -- and points at `yaw-mcp secrets set` for moving them into the [vault](#local-secret-vault).

**Servers the catalog does not list.** The catalog is a curated front door, not the only one. Pass `--command` for a local (stdio) server or `--url` for a remote (HTTP) one, and `add` defines the server from your flags instead of looking up a slug -- no catalog fetch, so this also works offline:

```bash
yaw-mcp add mytool --command "npx -y @scope/my-mcp@latest" --description "what it is for"
yaw-mcp add linear --url https://mcp.linear.app/mcp \
  --header 'Authorization: Bearer ${secret:linear}'
```

`--header` is repeatable and remote-only: a remote server spawns no process, so `--env` cannot reach it (see [`headers`](#remote-servers-headers)). `--transport sse` selects SSE over the streamable-HTTP default. `--description` is worth setting either way, since dispatch ranks servers on it.

`add --json` prints the written entry as a JSON document. An add that writes nothing prints one `{"ok":false,"error":"yaw-mcp add: ...","exitCode":n}` document on stdout instead, with the message on stderr (`error` is that message, or a one-line summary of a multi-line one); an `add --git` that was written but failed its start check prints the `ok:true` document with `"started":false` and a `startError`, and exits 1.

A project-local `.yaw-mcp/bundles.json` (committed with a repo) is ignored until `yaw-mcp trust` approves it, since every server in it is a command yaw-mcp spawns as you. Approval is pinned to the file's exact contents, so an edited file needs approving again; `--list` shows approvals (stale ones flagged) and `--revoke` withdraws one. Your own `~/.yaw-mcp/bundles.json` is never gated.

**Tool-surface pinning (rug-pull detection, warn mode).** That approval pins a file, not what the servers in it tell the model. So the first time yaw-mcp loads a server it also records a hash of every tool it serves -- name, description, input schema and annotations (not title, output schema or `_meta`) -- in `~/.yaw-mcp/tool-pins.json`, silently (trust on first use; hashes only, no description text is stored). When a later session, or a `tools/list_changed` in the middle of one, serves a different set, the server is flagged: a `[TOOLS CHANGED]` marker on its `mcp_connect_discover` card, a one-time note in the reply that loads it, a `TOOL SURFACE` section in `yaw-mcp doctor`, and `!tools` in `yaw-mcp status` (`toolsChanged` under `--json`). Nothing is blocked and the changed tools stay callable; doctor's exit code does not move. `yaw-mcp trust tools [<ns>]` lists the tools added (`+`), removed (`-`) and changed (`~`), and `yaw-mcp trust tools --accept <ns>` (or `--accept --all`) re-pins -- no prompt, so it works off a terminal, and a running session drops the marker at its next `mcp_connect_*` call. A server that goes back to its pinned surface clears itself. Pins are kept per launch config, so editing a server's command, args, URL or env/header names starts a fresh pin, and several panes can record at once. A store that cannot be read -- a corrupt file, a file from a newer yaw-mcp, or one with a bad `version` -- is reported rather than treated as empty: `yaw-mcp trust tools` warns on stderr (and carries `ignored` under `--json`), `yaw-mcp doctor` prints the TOOL SURFACE section, and `yaw-mcp status` shows `tool pins: unreadable`, so a blank result never reads as "nothing changed". `YAW_MCP_TOOL_PINS=0` turns the whole thing off (it is also off under `YAW_MCP_DISABLE_PERSISTENCE=1`, which forbids the write).

**Layering a project file over your own.** By default an approved project file *replaces* your user-global one: inside that project you get exactly the servers the repo lists. A project file can opt into layering instead with a top-level `"extends": "user"`:

```jsonc
{
  "version": 1,
  "extends": "user",
  "servers": [
    { "namespace": "team_db", "command": "npx", "args": ["-y", "@example/db-mcp"] },
    { "namespace": "github", "disabled": true }
  ]
}
```

The servers that load are then yours plus the project's. A project entry wins its namespace, and replaces your entry of that name whole -- it never inherits your entry's `env` or `headers`. A project entry with `"disabled": true` is a tombstone: it launches nothing and turns your server of that namespace off while you work in the project (a tombstone for a server you do not have does nothing). `"disabled"` only means this in a project file that says `"extends": "user"`; anywhere else it is ignored with a warning, and `"isActive": false` is the switch.

Layering does not loosen the trust gate. `extends` and every tombstone are bytes of the project file, so they are covered by the pin: adding or removing `"extends": "user"` makes the file `changed` and it stops loading until you approve it again. An unapproved file is not parsed at all, so it can neither add to nor remove from your own servers. `yaw-mcp trust` reviews the merged result: an `Extends:` line, each project row tagged `[project]` (and `REPLACES your user-global "<name>"` with the launch it displaces), each tombstone as `REMOVES your user-global "<name>"`, and your own servers listed as `[user] inherited, not part of this approval` -- your file is never pinned. `yaw-mcp list` (a SOURCE column; `source` under `--json`), `yaw-mcp status` (`config.extends`, `config.userPath` and a per-server `source`) and `yaw-mcp doctor` say which file each server came from whenever a layered file is in effect. `YAW_MCP_TRUST_PROJECT=1` honours `extends` like any other content of the file it waves through. The file's shape ships as a JSON Schema, [`schemas/yaw-mcp.bundles.v1.json`](schemas/yaw-mcp.bundles.v1.json).

**Editing the project file.** `add` (catalog, `--command`, `--url` and `--git`), `remove`, `set`, `enable`, `disable` and `update` all take `--project` to edit the nearest `.yaw-mcp/bundles.json` at or above the current directory instead of yours (`add --project` creates `./.yaw-mcp/bundles.json` when there is none; the others exit 1). None of them widens trust: when the file was approved just before the edit, the approval is renewed for the new contents; when it was not, it stays unapproved and the command says so. `remove <name> --project` is also how a tombstone is taken out again, and `add <name> ... --project` over a tombstone turns it back into a server. `set` / `enable` / `disable --project` only change an entry the project file has -- `disable --project` does not write a tombstone for one of your own servers. A project file is usually committed, so give it `${secret:NAME}` references rather than literal `--env` values.
**Calling a server from a shell** -- for a git hook, a Makefile, a cron job or an agent loop that does not speak MCP:

```bash
yaw-mcp call <namespace> <tool> '{"key":"value"}'   # call one tool, print the result
yaw-mcp call github search --args-stdin < args.json # ...or pipe the argument object in
yaw-mcp call github search --json                   # the raw MCP envelope, not just its text
```

One call, one spawn: the server is started for the call and torn down again, so nothing stays loaded and two calls are two spawns (for a batch, the `mcp_connect_exec` pipeline is the right tool). The tool's text goes to stdout verbatim so it can be piped; diagnostics go to stderr. Exit `0` when the tool answered, `1` when it could not be called or answered with an error, `2` when your own config refused the call. With `--json`, a call that fails prints one `{"ok":false,"error":"yaw-mcp call: ...","exitCode":n}` document on stdout instead of the envelope, with the same message on stderr; a tool that answers with an error still prints its raw MCP envelope (`isError: true`) and exits `1`.

It gets the same policy a proxied call gets: a disabled server, one your project profile blocks and one below `YAW_MCP_MIN_COMPLIANCE` are refused *before* the server is spawned, and a tool on the [`blockedTools`](#blocking-individual-tools) deny list is refused before it is called (before the spawn too, except when the deny only matches the tool's name as the server itself lists it). A `${secret:NAME}` in the server's env resolves from the vault exactly as it does for the broker.

**Inspection & maintenance**

```bash
yaw-mcp bundles [list|match] [--json]  # browse curated bundles; match partitions against your enabled servers
yaw-mcp upgrade [--run] [--latest] [--json]   # show (or run) the command that bumps @yawlabs/mcp
yaw-mcp heal [--dry-run] [--json]      # re-point yaw-mcp client entries whose launch file an app upgrade deleted (runs at startup too)
yaw-mcp reset-learning                 # delete ~/.yaw-mcp/state.json: cross-session learning, cached tool lists, pack history
yaw-mcp completion <bash|zsh|fish|powershell>   # print a shell-completion script
```

**Compliance**

```bash
yaw-mcp compliance <target>   # run the compliance suite (88 tests on 2025-11-25, 103 on 2026-07-28)
yaw-mcp audit <namespace>     # audit a stdio server from bundles.json, cache its A-F grade in grades.json
```

`audit` exit codes: `0` graded and cached; `1` no server with that namespace in bundles.json; `2` nothing was graded (not a stdio server, a git-sourced server not built on this machine -- run `yaw-mcp sidecars install` --, a `${secret:NAME}` the vault could not resolve, a Windows command the suite's shell would split, or the suite ran and failed); `3` graded and printed, but grades.json could not be written; `4` bundles.json exists but could not be loaded, so the namespace could not be looked up.

`heal` exists for the entry that pins a path (see [Running yaw-mcp on oam](#running-yaw-mcp-on-oam)): an app upgrade that deletes the directory the path named leaves the client unable to start the broker, and the client cannot report that because it cannot start the thing that would. The broker runs the same sweep at every startup, cross-client, so a client whose entry still works repairs the ones that do not; `heal` is for the machine whose only configured client is the broken one. It touches only an oam entry that points into an `@yawlabs/mcp` package tree and whose launch file is missing or not a file (a hand-written entry of that shape included) -- a working entry is never rewritten, however unusual it looks -- and prints each old and new path. A stale entry it finds and cannot re-point -- a read-only config file on Windows, say -- is reported on stderr with the step past it, listed under `failed` in `--json`, and makes the run exit 1. `--dry-run` reports without writing; `--quiet` keeps the exit code and `--json` and drops the transcript. `YAW_MCP_AUTO_HEAL=0` turns the startup sweep off; `YAW_MCP_READONLY_DIAGNOSTICS=1` turns both off.

To install completion, redirect to your shell's completions dir, e.g. `yaw-mcp completion zsh > "${fpath[1]}/_yaw-mcp"`, or `yaw-mcp completion powershell | Add-Content $PROFILE` (not `>> $PROFILE`: Windows PowerShell 5.1 appends UTF-16 with `>>`, which corrupts a UTF-8 profile).

## Private git servers

A TypeScript MCP server that lives in a private repository -- your own, or your team's -- does not need to be published to npm. `add --git` clones it, installs its dependencies, builds it, and pins the exact commit:

```bash
yaw-mcp add acme-tools --git git@github.com:acme/acme-tools-mcp.git#main
yaw-mcp add --git https://github.com/acme/crm-mcp.git#v1.4.0      # name from the repo's yaw-mcp.json
yaw-mcp add tools --git git@gitlab.acme.dev:infra/mono.git --subdir packages/mcp --entry dist/index.js -- --verbose
```

- **The ref** after `#` can be a branch, a tag, or a short or full SHA (default: the remote's default branch). It is resolved to a full 40-character commit, and that commit is what `bundles.json` records. Each build lives in its own directory, `~/.yaw-mcp/git/<namespace>/<sha12>`, and the server runs as `node <entry>` from there, with the node yaw-mcp itself runs on -- on oam when oam is installed, like any other node server.
- **npm, pnpm and yarn** repos all build. The package manager comes from `packageManager` in the root `package.json` (run through corepack when it pins a version), else from the lockfile. Installs are always frozen (`npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile` or `--immutable`) and include dev dependencies; yarn 2+ builds with `nodeLinker: node-modules`, and a pnpm workspace subdir builds with `--filter`. The build is `<pm> run build`, run only when the package has a `build` script. bun repos are refused.
- **The entry** is the package's `bin`, then `main`, unless `--entry` says otherwise. `add` starts the server once and lists its tools before it reports success (`--no-start-check` skips that).
- `--dry-run` only resolves the ref and prints the commit it would pin.

**Build-script consent is asked once per repository.** The first build of a repo shows its install and build lifecycle scripts (pre/post hooks and every workspace package's scripts included), plus any repo config that can run code at install -- `.npmrc`, `.yarnrc`, `.yarnrc.yml` (`yarnPath`, `plugins`), `.pnpmfile.cjs`, `pnpm-workspace.yaml` hooks -- and asks before running them. That config is shown, not blocked. The answer is stored per repository in `~/.yaw-mcp/git/consent.json`, and later builds of the same repo -- `update`, a new ref, `--to`, `sidecars install`, a second server from the same repo -- do not ask again, even when the scripts change. `git@host:org/repo`, `ssh://git@host/org/repo` and `https://host/org/repo.git` count as the same repository. Off a terminal there is nobody to ask, so a repo with no stored grant needs `--yes`, which also records the grant. At the `Proceed? [Y/n]` question a bare Enter consents, Ctrl+D declines, and Ctrl+C stops the command with exit 130 -- in `add --git`, `update`, `sidecars install` and `trust` alike -- with nothing more built (`sidecars install` also skips its npm step). Nothing is ever cloned or built when yaw-mcp loads, lists, prewarms or activates a server: a server with no build on this machine fails activation with `Run: yaw-mcp sidecars install`.

**The repo's `yaw-mcp.json` (optional).** A server repo can carry a `yaw-mcp.json` at its root (and at `<subdir>/yaw-mcp.json`, which overrides the root key by key) so that a bare `add --git <url>` needs no other flags:

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/YawLabs/mcp/main/schemas/yaw-mcp.manifest.v1.json",
  "version": 1,
  "namespace": "acme_crm",
  "description": "Acme CRM: accounts, deals, contacts",
  "entry": "dist/index.js",
  "env": {
    "CRM_TOKEN": { "secret": "crm_token", "required": true, "help": "https://wiki.acme/crm-token" },
    "CRM_REGION": { "default": "us" }
  }
}
```

It can set the namespace, description, entry, subdir and env declarations -- never what runs: a `command`, `args` or `scripts` key is refused with a warning. Flags beat the manifest, and the manifest beats what `package.json` implies. A nameless `add --git` whose manifest names a namespace a different server already uses is refused, so a repo cannot take over another server's env; give the server a name instead. A secret is written to `bundles.json` as a `${secret:NAME}` reference, never as a value, and `add` offers to store a missing one in the [vault](#local-secret-vault). Every `add --git` prints the env keys it writes, each with the vault secret behind it or `a value (not shown)`. The file is strictly optional: everything in it has a flag, a repo may keep it out of a public mirror, and yaw-mcp never creates it or asks you to.

**Sharing with coworkers.** `yaw-mcp share <name>` prints the line a coworker pastes -- an `SSH:` and an `HTTPS:` form when the URL converts cleanly -- and the secrets they will be asked for. It prints the ref the server tracks, or the exact commit with `--pin`, and warns when that ref is a branch, since each coworker would get whatever the branch points at that day. It never prints env values, vault contents or local paths, and whatever the repo's `yaw-mcp.json` does not declare is spelled out as flags. Read access to the repository is the whole permission model: there is no registry and no sharing layer.

**Updating.** `yaw-mcp update` moves each git server tracking a branch to the commit the branch points at now. The new commit is built beside the current one and `bundles.json` is repointed only after the build succeeds and the server starts (one real handshake), so a failed build changes nothing. A build that finishes but does not start is not pinned either: on a move to a new commit nothing is written to `bundles.json` (not even a `--ref` or `--git-token-secret` change), the previous build stays pinned and keeps running, the entry is reported as failed with the reason and the re-run command, and the exit code is 1 (`ok: false` under `--json`). The new build stays on disk, so the re-run after you fix the cause does not rebuild it; `--no-start-check` pins without the check. When the commit does not move (only `--ref` or `--git-token-secret` changed), the build that failed is the one already pinned, so the change is written anyway; the entry is still reported as failed (exit 1, `ok: false`), and its error says the change was written and the pinned build does not start. A server tracking a tag or a commit is pinned: it is reported, not moved. `--check` only asks the remote and reports each server as up to date, behind or pinned, plus newer version tags for one tracking a tag. `--ref <ref>` switches what a server tracks, and `--to <sha>` goes back to a build kept on this machine (the current build and the one before it are kept, plus any build another bundles.json on this machine still pins; older ones are deleted). `yaw-mcp remove` deletes the server's builds with it, except one another bundles.json still pins, which it names. A project file you have not trusted is refused by `update` (even `--check`) and `share`, so its URL and vault secret are never used. `update` never touches yaw-mcp itself -- that is `yaw-mcp upgrade`.

**Teammates, through a project file.** `add --git --project` and `update --project` write the server, with its pinned commit, into the project's `.yaw-mcp/bundles.json` (`update` keeps the file's comments; `add` rewrites the file); commit that file. `remove <name> --project` takes it out again and `set <name> env.KEY=... --project` changes its env. A teammate who pulls it runs `yaw-mcp trust`, which shows the git server, its commit, and any vault token the entry would send together with the host it goes to, and, after approval, offers to build it (or run `yaw-mcp sidecars install` later). With `--yes` (which a run off a terminal requires; without it such a run is refused and nothing is recorded), `trust` does not build: it records the approval, prints the build command and exits 1 -- approved, but not runnable yet. Declining the build offer exits 0; Ctrl+C at it, or at a repo's script-consent question, exits 130 with the approval kept and names `yaw-mcp sidecars install` for the build. Project trust and repo consent are separate gates: approving the file does not skip the once-per-repo script consent, and a project entry with no pinned commit is refused rather than built from a moving branch. When the file was approved before your own `--project` write, the approval is renewed for you; otherwise it stays unapproved and the command says so.

**Doctor.** `yaw-mcp doctor` lists git servers under OAM RUNTIME: commit, tracked ref, the last `update --check` result and its age, build status, and the node version and platform the build was made with. Doctor never runs git (a private SSH remote can prompt or hang), so "behind" is only as fresh as your last `update --check`. A missing build, a failed build, or one made for another platform, arch or node major is a warning (exit 2) that names the rebuild command. `doctor --json` carries the same rows in `oamRuntime.git`.

**Credentials.** yaw-mcp uses your own git authentication and never stores a credential:

- **SSH** (`git@host:org/repo`, `ssh://...`): whatever your git already uses -- ssh-agent, `~/.ssh/config`, `core.sshCommand` or `GIT_SSH_COMMAND`.
- **HTTPS**: your git credential helper (Git Credential Manager, osxkeychain, libsecret), or `--git-token-secret NAME` to read a token from the vault. The token reaches git through a `GIT_ASKPASS` helper for that one git call only; it never goes into argv, the URL, `.git/config`, `bundles.json`, logs or `--json`, and only the secret's name is stored.
- A URL carrying a token or password (`https://TOKEN@host/...`) is refused before anything is written. A bare username (`https://git@host/...`) is fine.
- Off a terminal, git runs with `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`, so it fails fast instead of waiting on a prompt nobody can see. Clone and build output is redacted before it is printed or saved.
- **Windows and ssh-agent:** Git for Windows ships its own `ssh`, which does not use the Windows OpenSSH agent service. If `ssh -T git@github.com` works in PowerShell but the clone fails to authenticate, point git at the Windows client: `git config --global core.sshCommand C:/Windows/System32/OpenSSH/ssh.exe`.
- **Host keys:** yaw-mcp never accepts an ssh host key for you. A host ssh does not know yet is reported with the fix (`ssh -T git@<host>` once, to accept it); a host key that CHANGED is reported as a possible interception.
- A teammate who uses the other protocol than a committed project entry does not need to edit the shared file: git's own rewrite covers it, for example `git config --global url."https://github.com/".insteadOf "git@github.com:"`.

## Configuration -- `.yaw-mcp/`

yaw-mcp keeps its config under a `.yaw-mcp/` directory (mirroring `.git/`, `.vscode/`, `.claude/`). It reads `config.json` from three optional scopes, highest precedence first:

| Scope | Path | Use |
|-------|------|-----|
| **local** | `<project>/.yaw-mcp/config.local.json` | Machine-local overrides; gitignore it. |
| **project** | `<project>/.yaw-mcp/config.json` | Shared via git with the repo. |
| **global** | `~/.yaw-mcp/config.json` | Personal default for every project. |

The project `.yaw-mcp/` is found by walking up from the cwd -- stopping just before `$HOME` when started under it (so a `.yaw-mcp/` at `$HOME` is treated as global only); a cwd outside `$HOME` walks to the filesystem root with an ownership check. Files may contain `//` and `/* */` comments. Full schema:

```jsonc
{
  // optional -- gives editors key completion + inline validation
  "$schema": "https://raw.githubusercontent.com/YawLabs/mcp/main/schemas/yaw-mcp.config.v1.json",
  "version": 1,                          // schema version; newer versions log a warning
  "servers": ["gh", "pg", "linear"],     // allow-list; a project file can only narrow the global one
  "blocked": ["prod_db"],                // deny-list (UNION across all scopes); also takes identities
  "blockedTools": ["gh_delete_repo"],    // per-tool deny-list -- see "Blocking individual tools" below
  "installNudge": true                   // opt-in: discover may suggest installing MCP servers for
                                         // CLIs found in your recent shell history (off by default)
}
```

That shape ships as a JSON Schema -- [`schemas/yaw-mcp.config.v1.json`](schemas/yaw-mcp.config.v1.json), served from the raw URL in the `$schema` line above -- so any editor that honors `$schema` completes the keys and flags a typo as you type. A namespace is `[a-z][a-z0-9_]{0,29}` (so `prod_db`, not `prod-db`); the schema rejects anything else, while the loader warns about a misspelled entry and keeps it, where it matches nothing. A misspelled top-level key (`"blokced"`) is ignored, so it enforces nothing: the loader warns with a suggested spelling, and `mcp_connect_health` and every activation refusal repeat the warning until the key is fixed. It does not refuse servers, since the key may belong to a newer release.

**How the lists combine.** `config.local.json` beats the project `config.json` for `servers`, and either one can only *narrow* a global `servers` list: an entry the global list leaves out is dropped with a warning naming both files. An explicit `"servers": []` allows nothing, with one exception: in the user-global `~/.yaw-mcp/config.json`, an empty list whose only other keys are `version`, `token` or `apiBase` is an old installer's leftover and is removed on load with a warning -- add any other key (for example `"blocked": []`) to keep it. With no `servers` key anywhere, every server not denied is allowed.

**A broken policy file stops servers from starting.** A missing file means no policy from that file. A file that exists but cannot be read or parsed, or whose `servers`, `blocked` or `blockedTools` is the wrong type or holds a non-string or blank entry, refuses every server spawn until it is fixed. The `mcp_connect_*` tools keep working, and `mcp_connect_health`, `yaw-mcp doctor` and each refusal name the file and what is wrong with it. Fix or delete the file, then restart the client.

yaw-mcp reads *this* file once at startup, so restart the client after editing it -- unlike `bundles.json`, which is re-read while the session runs. `mcp_connect_health` shows which files are applied.

**What this policy is.** It controls what yaw-mcp itself will start and forward. It is advisory when the agent runs as the same OS user as yaw-mcp: that agent can edit these files and `bundles.json`, run the server's command directly, or use the credential from a shell, and no MCP-side control can stop that. To enforce a boundary, run the agent under a different user or in a container that cannot reach the config, the vault or the network targets.

### Project guide -- `YAW-MCP.md`

Drop a `YAW-MCP.md` next to `config.json` in either `.yaw-mcp/` and yaw-mcp surfaces it via a `yaw-mcp://guide` MCP resource. The `discover`/`dispatch` descriptions tell the model to read it first, so project routing conventions ("use the `gh` server, not bash") and credential guidance stick without restating them each session. A user guide (`~/.yaw-mcp/YAW-MCP.md`) and a project guide are concatenated with the project one last; a missing file is skipped silently.

### Finding a server

```bash
yaw-mcp search sql              # slug, name, tags, category, description
yaw-mcp search                  # list the whole catalog
yaw-mcp search sql --json       # machine-readable
```

Each match prints its runtime, tool count and the credentials it needs by name, so you know what an `add` will ask for before you run it. Nothing is written; `yaw-mcp add <slug>` is what installs. A slug that misses now suggests the closest real one rather than only naming a URL.

### Changing a server without editing JSON

```bash
yaw-mcp set github isActive=false           # or: yaw-mcp disable github
yaw-mcp set github pinned=true              # never idle-unload this one
yaw-mcp set github runtime=oam              # host it on the oam runtime
yaw-mcp set github connectTimeoutMs=60000   # slower handshake, this server only
yaw-mcp set github env.GITHUB_TOKEN='${secret:gh}'   # point at the vault
yaw-mcp set github env.OLD_VAR=             # remove one variable
yaw-mcp set github env.GITHUB_TOKEN --secret         # prompt for the value, store it in the vault, write the reference
yaw-mcp set linear headers.X-Team=platform           # one header on a remote server
yaw-mcp set linear headers.Authorization --secret    # ...or its credential, into the vault ("Bearer ${secret:...}")
```

Only the entry you name is rewritten, so comments and formatting elsewhere in `bundles.json` survive -- unlike `add` and `remove`, which rewrite the whole file. `enable` and `disable` are the same edit as `set <server> isActive=true|false`. Add `--project` to any of them to edit the project's `.yaw-mcp/bundles.json` instead of yours.

Settable: `isActive`, `pinned`, `runtime`, `connectTimeoutMs`, `description`, and one `env.KEY` (local servers) or `headers.NAME` (remote servers) at a time. Everything else is refused, including `command`, `args` and `url` -- those decide which program yaw-mcp launches as you, and belong to `add`/`remove` or a deliberate edit. A trailing `=` clears a field; clearing or replacing a stored env or header value asks first, since it does not come back.

`env.KEY` is refused on a remote server and `headers.NAME` on a local one, each naming the other: a remote server spawns no process to read an env, and a local one sends no headers. A header name takes the rules `add --header` applies (a valid HTTP header name, not one the MCP transport sets, no newline in the value) and is matched without regard to case against the headers already stored, so `headers.authorization=` edits a stored `Authorization` rather than adding a second one.

`--secret` is the one-step way to put a credential in the [vault](#local-secret-vault): `set <server> env.KEY --secret` (or `headers.NAME --secret`) reads the value from a no-echo prompt or piped stdin -- never from the command line -- stores it, and writes the `${secret:NAME}` reference to the entry. For a header only the credential is stored, never the scheme in front of it: `--scheme Bearer` writes `Bearer ${secret:NAME}`, and without `--scheme` a stored value that already starts `Bearer `, `Basic ` or `Token ` keeps that scheme, so type the token alone at the prompt. The vault entry is named `--secret-name NAME` when given, else the name the key already references (so a second run rotates it), else `<namespace>_<key>` lowercased.

### Blocking individual tools

`blocked` turns a whole server off. `blockedTools` turns off individual tools on servers you otherwise want:

```jsonc
// .yaw-mcp/config.json
{ "blockedTools": ["gh_delete_repo", "pg_drop_*"] }
```

Entries are the flattened `<namespace>_<tool>` names that appear in the tool list, matched literally and case-sensitively, with an optional single trailing `*` for a prefix match. `<identity>#<tool>` (below) names a server's own tool under whatever namespace it has. A bare `*` is refused, and a bare tool name does not match across servers -- `<namespace>_<tool>` cannot be split back apart reliably, because a namespace may itself contain `_`. The broker's own `mcp_connect_*` tools cannot be blocked.

The two keys act on different events. `blocked` is checked when a server would start; `blockedTools` is checked when a tool would be called, which is also what makes it cover a tool reached inside an `mcp_connect_exec` pipeline. A pipeline naming a blocked tool is refused before any step runs, rather than failing partway through. Denies merge across config scopes, so a project config can add one but never remove one. The allow-list counterpart, and the tiers between "callable" and "blocked", are per server: see [Tool policy](#tool-policy-allow-lists-read-only-and-confirmation) below.

A blocked tool is withheld from the tool list, so the model does not see it as an option, but it keeps its route: calling it by name returns an explicit refusal rather than an unknown-tool error that reads like a typo. `discover` still shows it in a server's known-tools line, marked `[blocked]`, since that line describes what the server offers.

A server blocked with `blocked` is refused everywhere yaw-mcp reaches it: activation, `mcp_connect_read_tool`, `mcp_connect_exec`, `tools/call`, `resources/read`, `prompts/get`, the resource and prompt lists, `yaw-mcp call`, `yaw-mcp audit`, and the start check in `yaw-mcp add` and `yaw-mcp update`. `yaw-mcp compliance <target>` takes a command you type rather than a configured server, so the policy does not apply to it. `blockedTools` covers tools only, not a server's resources or prompts.

#### Denies follow the server, not just its name

A namespace is only a label, so a deny also applies to the server behind it. With `ssh` and `ssh2` both launching `@example/ssh-mcp`, `"blocked": ["ssh"]` refuses both and `"blockedTools": ["ssh_exec_command"]` also covers `ssh2_exec_command`. Two namespaces count as the same server when they launch the same package or image, the same script through an interpreter, or the same URL. Any other command (`java`, `dotnet`, a server binary) counts only with identical arguments, since one such command can host many unrelated servers. Arguments and `env` are not part of a package, script or URL identity, so two namespaces on the same package with different arguments (`prod_db` and `staging_db` on one postgres server package) are the same server here, and blocking one blocks both. That link exists only while the named namespace is still in `bundles.json`. To make a deny hold after a rename, name the identity directly:

```jsonc
{
  "blocked": ["package:@example/ssh-mcp", "command:ssh-mcp", "url:https://mcp.example.com/v1"],
  "blockedTools": ["package:@example/ssh-mcp#exec_command", "url:https://mcp.example.com/v1#drop_*"]
}
```

`package:` is the package a runner launches (`npx`, `bunx`, `pnpm dlx`, `uvx`, `uv tool run`, `pipx run`, `python -m`, or a `docker run` image), ignoring the version, whether written `@1.2`, `==1.2`, `:1.2` or as a digest. `command:` is the executable or the script an interpreter runs, under any arguments: a bare name matches it at any path, and a path matches only that path. `command:java` therefore blocks every `java` server. `url:` is a remote endpoint or git source, ignoring credentials, query string and fragment.

These checks catch the same package, command or URL registered again. They do not establish what a program does: a wrapper script, a renamed copy of a binary, a fork under another package name, a launch through a shell string (`bash -c`, `npx -c`), or a server binary given different arguments has a different identity or none, and a namespace deny does not extend to it. Use a `command:` entry for the last case. The `servers` allow-list matches namespaces only.

### Tool policy: allow-lists, read-only and confirmation

`blockedTools` names what is off. `toolPolicy` says, per server, what is on and what has to ask first:

```jsonc
// ~/.yaw-mcp/config.json
{
  "toolPolicy": {
    "postgres": { "readOnly": true },                       // only tools annotated readOnlyHint=true
    "github": {
      "allowTools": ["search_*", "get_issue", "create_issue"], // nothing else is listed or callable
      "confirmTools": ["create_issue"]                         // ...and this one asks first
    },
    "filesystem": { "confirmDestructive": true }            // destructiveHint=true tools ask first
  },
  "confirmDestructive": true,                               // the same switch, for every server
  "confirmTools": ["k8s_delete_*"]                          // wire names, like blockedTools
}
```

| Key | Effect |
|---|---|
| `allowTools` | Once a server has one, only the listed tools are in the tool list and callable. `[]` allows nothing. |
| `readOnly` | Refuses every tool the server does not annotate `readOnlyHint: true`. A tool with no annotations is refused too. |
| `confirmDestructive` | A tool annotated `destructiveHint: true` runs only after you say yes. Per server, or top-level for all of them. |
| `confirmTools` | Tools that always ask, whatever their annotations say. |

Inside `toolPolicy.<namespace>`, tools are named as the server names them (`search`, not `github_search`), with an optional single trailing `*`. The top-level `confirmTools` takes wire names in the `blockedTools` grammar.

The tiers are checked in a fixed order -- `blockedTools`, then the allow-list, then read-only, then confirmation -- so a refusal always wins: no prompt can make a blocked tool callable. They are enforced at the same places the deny-list is: a `tools/call`, every `mcp_connect_exec` step (a pipeline naming a refused tool is refused before any step runs), `mcp_connect_read_tool` (a refused tool's schema is withheld), the tool list, `mcp_connect_find_tool`, and `yaw-mcp call`. `discover` and `mcp_connect_health` mark a refused tool `[blocked]` and a confirm-tier tool `[confirm]`. Like `blockedTools`, the policy covers tools only, not a server's resources or prompts.

**Confirmation** uses MCP elicitation: the client shows a yes/no dialog naming the tool and its arguments. On the 2026-07-28 protocol the question rides on the tool call as `input_required` (see [docs/protocol-eras.md](docs/protocol-eras.md)). An `mcp_connect_exec` pipeline asks once, before its first step, for every step that needs it. If the client cannot be asked -- it declares no form elicitation, or the dialog fails or times out -- the call is refused with a message naming the setting to change; a missing answer is never a yes. `yaw-mcp call` asks `[y/N]` on the terminal instead and refuses when there is no terminal, and has no `--yes`: the script or agent that would pass it is who the question is for.

**Annotations are the server's own word.** `readOnlyHint` and `destructiveHint` are what an MCP server says about its tools, and nothing verifies them. `readOnly` fails closed on a missing hint, which makes it a guard against accidents on an honest server, not a sandbox for a hostile one -- `allowTools` and `blockedTools` do not depend on the server's claims. `confirmDestructive` asks only for an explicit `destructiveHint: true`; most servers annotate nothing, so put an unannotated tool in `confirmTools`. A server that is not loaded yet has no annotations to read (only tool names are cached), so a read-only server's tools are left out of the tool list until it loads, and the call itself is checked against the live annotations.

**Scopes only tighten.** As with `blocked`, a project config can add a restriction but never lift one: `readOnly` and `confirmDestructive` are on if any scope turns them on, `confirmTools` is a union, and each scope's `allowTools` is its own list that a tool has to be on. A policy also follows the server's launch identity (above), so registering the same package under a second namespace does not step out from under it. A value of the wrong type (`"readOnly": "yes"`) is a policy error and stops every server until fixed.

```bash
yaw-mcp policy show                          # every server, each rule with its scope and file
yaw-mcp policy show github --json
yaw-mcp policy set postgres read-only        # or: read-only off
yaw-mcp policy set github allow search_* get_issue
yaw-mcp policy set github allow get_issue --remove   # take one off; `allow --remove` alone deletes the list
yaw-mcp policy set github block delete_repo  # adds github_delete_repo to blockedTools
yaw-mcp policy set filesystem confirm on --scope project
```

`policy set` edits one file -- `~/.yaw-mcp/config.json` unless `--scope project` or `--scope local` names the project's -- under a lock, keeping its comments, and then prints the merged result; if another scope still turns a rule on, it says so. To let one write tool through on a read-only server, switch that server from `readOnly` to an `allowTools` list naming the tools to keep. Restart your MCP client after a change: a running session keeps the policy it started with.

## Local secret vault

Rather than putting credentials in a client config, keep a value in an encrypted file on your own machine and reference it with a `${secret:NAME}` placeholder. A **local** server takes it in `env`, which becomes the child process's environment:

```jsonc
"env": {
  "GITHUB_PERSONAL_ACCESS_TOKEN": "${secret:gh}",
  "AUTH_HEADER": "Bearer ${secret:gh}"   // placeholders compose inline
}
```

A **remote** (HTTP/SSE) server takes it in `headers`, which are sent on every request the transport makes:

```jsonc
{ "namespace": "linear", "type": "remote", "url": "https://mcp.linear.app/mcp",
  "headers": { "Authorization": "Bearer ${secret:linear}" } }
```

The two are the local and remote halves of one mechanism: same vault, same placeholder, same refusal. `env` on a remote entry is ignored (it warns and tells you to use `headers`), and `headers` on a local entry is ignored the same way. A header name is dropped at load, with a warning, if its value is blank, if the name is not a valid HTTP header name, or if it is `Mcp-Session-Id` or `Mcp-Protocol-Version` in any casing -- the transport sets those, and a duplicate would corrupt the session rather than override it.

When the server starts -- a spawn for a local one, a connect for a remote one -- if `YAW_MCP_VAULT_PASSPHRASE` is set in yaw-mcp's own env, it decrypts the referenced names and substitutes them into the child's env or onto the request headers. If the passphrase is absent or a name isn't stored, the start is **refused** -- the literal `${secret:NAME}` is never passed through, since some servers would treat the placeholder as a real token. The value never leaves your machine, and it is stripped out of error text before that text reaches a log or the model.

### Remote servers: `headers`

A remote (HTTP/SSE) server spawns no process, so it has no env to put a credential in -- yaw-mcp warns and ignores `env` on a remote entry. Its credential channel is `headers`, which takes the same `${secret:NAME}` references:

```jsonc
{
  "namespace": "linear",
  "type": "remote",
  "url": "https://mcp.linear.app/mcp",
  "headers": {
    "Authorization": "Bearer ${secret:linear}"
  }
}
```

Headers are resolved through the same fail-closed path: a missing or malformed reference refuses the **connect**, so no request is made at all rather than one carrying the literal to a third party. They apply to both transports, including the SSE stream.

You do not have to write that by hand: `yaw-mcp set linear headers.Authorization --secret` prompts for the token, stores it, and writes `Bearer ${secret:linear_authorization}` in one step (see [Changing a server without editing JSON](#changing-a-server-without-editing-json)), and `yaw-mcp import` offers the same move for a header credential it finds in a client config.

**Where the passphrase comes from.** Three ways -- items 1, 2 and 4 below, in the order you'll meet them. Item 3 is the same in-session page asking for a different thing: a credential a child server is missing, not the vault passphrase. A passphrase you type is asked for once per device every 7 days, not once per session, where the device has an OS credential store: see **Remembered unlock** below.

1. **`YAW_MCP_VAULT_PASSPHRASE` in yaw-mcp's own env** -- the `env` block of the *yaw-mcp* entry in your MCP client config, not the upstream server's (yaw-mcp strips its own secrets from the env of every child it starts: every server it spawns, the npm runs behind its self-upgrade and the daily sidecar refresh, and the compliance suite). This is the only option for a spawn, which happens over stdio with no terminal to prompt on.
2. **An in-session prompt for the vault.** If your client supports MCP [elicitation](https://modelcontextprotocol.io/specification/server/elicitation), a locked vault asks for the passphrase and retries the server. The passphrase is never typed into your client's dialog: it goes into a masked field on a one-shot page yaw-mcp serves on `127.0.0.1`. A client with URL-mode elicitation opens that page from its own prompt. A client with form mode only (Claude Code, for one) asks whether to open it, and on yes yaw-mcp opens it in your default browser; with no browser to open (no graphical session), the call fails and names the env var instead. The page takes one submission and expires after 3 minutes. A mistyped passphrase gets one more try per session; a decline stops the asking, while closing the prompt without answering spends only that try. A prompt the startup pre-warm raised, for a server you have not called yet, is different: declining or closing it stops only pre-warm's asking, and activating a server yourself still asks. The passphrase is held in memory for that session only -- never written to disk, and never handed to the server being started; once it unlocks the vault, the unlock is remembered for later sessions (below).
3. **An in-session prompt for a child's own missing credential.** The same masked page (and the same URL / form mode rules above) is used when a child server's stderr names a key yaw-mcp does not have: a `GITHUB_TOKEN is required` line, an `AWS_ACCESS_KEY_ID is required` line, and the like. One masked field per missing key, the same URL-mode completion notification, the same page hardening (no CORS, no script, `Cache-Control: no-store`, 256-bit random token, Host header check, 3-minute TTL). The value lands in the child's env for the session -- not the vault slot, and not any other server -- and only for a key the server's `bundles.json` entry leaves unset or empty: a non-empty value there wins, and that key is never asked for. A value the child still reports missing on the retry is dropped. Each server gets two asks per session. A decline ends the asking for the session, and so does a no-page or no-browser, a wall a second prompt would hit too. Closing the prompt without answering, or letting the page expire, spends that ask but ends nothing, since the user may simply have been away; so does declining a prompt the startup pre-warm raised, for a server you have not called yet.
4. **The CLI prompt**, for `yaw-mcp secrets` runs: no-echo on a real TTY. If the terminal will not switch echo off, the prompt refuses rather than show what you type. Note that Git Bash/MSYS can't offer one (Node sees pipes, not a TTY) -- use PowerShell, `winpty`, or the env var there.

`yaw-mcp doctor` has a **SECRET VAULT** section showing what's stored, which servers reference it, and whether the passphrase it can see is set and unlocks the vault -- start there when a server won't load. It reports names and a yes/no, never a value.

```bash
yaw-mcp secrets set <name>      # store a value (no-echo prompt, piped stdin, or --value)
yaw-mcp secrets get <name>      # decrypt and print one value
yaw-mcp secrets list            # show entry NAMES only (values stay encrypted)
yaw-mcp secrets remove <name>   # delete an entry
yaw-mcp secrets unlock          # sign in once: check the passphrase and have this device remember the unlock for later sessions
yaw-mcp secrets lock            # sign out: forget the remembered unlock, so the next session asks again; cannot reach a running server or change the vault
yaw-mcp secrets rotate          # re-encrypt the whole vault under a NEW passphrase and a fresh data key
yaw-mcp secrets recover         # forgot the passphrase? the recovery code gets you back in, every entry kept
yaw-mcp secrets recovery new    # add (or replace) the vault's recovery code -- needs a terminal
yaw-mcp secrets recovery remove # drop the recovery code
yaw-mcp secrets reset           # forgot the passphrase AND have no code? move the vault aside, list its entry names, start a new one
yaw-mcp secrets audit [--secret NAME] [--server NS] [--json]   # who consumed which secret, when
```

Entries are encrypted (AES-256-GCM, per-entry IV + tag) under a random data key; the passphrase -- through scrypt -- and, optionally, a recovery code each wrap that key in a key slot, and the derived key is cached in memory for one process. The vault file holds only ciphertext. `rotate` decrypts every entry first and aborts untouched if any fails; it then re-encrypts everything under a **fresh** data key, so the old passphrase, an old recovery code and any backup of the old file open only the old file. It re-keys the **encryption**, not the underlying tokens (a leaked token is still leaked; rotate it at its source). `rotate` and `recovery new` also upgrade a vault written by an older yaw-mcp (schema v1 or v2) to the current schema, v3; every other command leaves the file as it is and says so on stderr. A yaw-mcp of 0.73.1 or later that meets a v3 file says it was written by a newer yaw-mcp; 0.73.0 and earlier report it as a **wrong passphrase** -- upgrade every yaw-mcp that reads the vault (your MCP client launches one) before you upgrade the vault. `audit` reads an append-only NDJSON log (mode `0600` on macOS and Linux; Windows does not apply that mode, so it inherits your profile's NTFS permissions) of secret NAME + namespace + timestamp -- never a value -- and writes fail-open so a broken log never blocks a spawn. Under `--json`, `secrets` prints its result as one JSON line on stdout and puts warnings, and on failure the `{"ok":false,"error":...}` envelope, on stderr as one JSON object per line; an argument error also puts one compact line on stdout, `{"ok":false,"error":"<message>","exitCode":2}`, carrying the same message. At a terminal, `--json` sends the interactive prompts (passphrase, value, confirmations) to stderr, so stdout carries the envelope and nothing else; a prompt then needs stdin and stderr to be the terminal and ignores stdout, so `yaw-mcp secrets get GH --json > out.json` still asks for the passphrase. A secret name that starts with `-` goes after a `--` end-of-options marker: `yaw-mcp secrets get -- -name`.

**Remembered unlock.** Every MCP client session starts its own yaw-mcp process, so a passphrase held only in memory had to be typed again in each one. A passphrase that unlocks the vault -- typed into the in-session page, or at `yaw-mcp secrets unlock` in a terminal (the way in for a client with no elicitation) -- is now remembered by the device for 7 days from that unlock (the window does not slide), and a yaw-mcp started in that time opens the vault without asking. This is on by default. What is kept is the vault's data key, never the passphrase, in `~/.yaw-mcp/vault-unlock.json`, sealed by the protected store of your OS user account: DPAPI on Windows; on macOS and Linux, AES-256-GCM under a random wrapping key held in the login Keychain or the Secret Service. Linux needs both `secret-tool` (libsecret) and a D-Bus session (`DBUS_SESSION_BUS_ADDRESS`); without either -- a headless box, say -- nothing is remembered and the vault asks as before. There is no plaintext fallback on any platform. **While an unlock is remembered, any process running as you -- including every MCP server yaw-mcp starts -- can obtain the vault key, and with it every secret in the vault**, not only the ones that server references. `YAW_MCP_VAULT_REMEMBER_DAYS=0` turns the feature off and `yaw-mcp secrets lock` forgets an unlock already remembered; those are the ways to opt out. The remembered key is checked against the vault every time it is used. A record that is expired, damaged, bound to another key or rejected by the vault is deleted; one the OS store will not open at that moment (a locked keyring, a timeout) or that a different store sealed is left in place and not used. Either way the passphrase is asked for. `yaw-mcp secrets lock` forgets it (and exits 1, saying the device is still signed in, if the record could not be removed); so do `rotate`, `recover`, `reset` and the `recovery` commands, since each re-keys the vault and the remembered key opens only the old one. `YAW_MCP_VAULT_REMEMBER_DAYS` sets the window: a whole number of days from `0` to `365` (more is capped at `365`), where `0` turns the feature off. Any other non-empty value -- `off`, `false`, `-1`, `1.5` -- is treated as `0`, with one warning in the log, so a mistyped opt-out fails closed. A passphrase supplied through `YAW_MCP_VAULT_PASSPHRASE` is never remembered -- it already persists where you put it -- and that includes `yaw-mcp secrets unlock`: with the variable set it checks the passphrase, remembers nothing and exits 1; unset it and run `unlock` at a terminal to sign in.

**Recovery code.** Creating a vault at a terminal (the first `secrets set`, or `reset`) shows a recovery code -- `YAWR-` and seven groups of four -- once, on an alternate screen that clears afterwards, and asks you to type two of its groups back before anything is saved; three wrong tries or Ctrl-C save nothing. Write it down and keep it apart from the passphrase: it opens the vault on its own. It is shown only on the terminal you are typing at -- never in a redirected or captured stdout, a `--json` envelope, a log or the audit log -- and never when an AI agent drives the command (an agent session: any of `CLAUDECODE`, `AI_AGENT`, `CLAUDE_CODE`, `CURSOR_AGENT`, `CODEX_SANDBOX`, `CODEX_THREAD_ID`, `GEMINI_CLI`, `OPENCODE` or `AUGMENT_AGENT` set to a non-empty value -- an agent harness that sets none of its own should export `AI_AGENT`): there, off a terminal, and when `set --stdin` has read the value from stdin to its end, the vault is created without one and a one-line nudge says to run `yaw-mcp secrets recovery new` at a terminal. `--no-recovery` creates a vault without one on purpose; `yaw-mcp set <server> env.KEY --secret` and `yaw-mcp add --git` accept it too, for the vault their secret store may create. `recovery new` adds or replaces the code and `recovery remove` drops it; both re-key the vault, so the old code stops working. `rotate` gives a vault that has a code a new one, so it needs a terminal for that vault -- or `--no-recovery`, which drops the code. It is all local: no server, email or account is involved. No MCP tool ever accepts or shows a recovery code.

**Forgot the passphrase?** There are two ways out, both run at a terminal -- `recover` when you have the recovery code (nothing is lost), `reset` when you do not (the stored secrets are given up) -- and the in-session passphrase page and its wrong-passphrase message name both. Nothing else gets you back in: there is no server or account behind it. An unlock a device still remembers keeps yaw-mcp's servers reading the secrets until it expires, but the CLI cannot show an entry or set a new passphrase with it. With the recovery code, `yaw-mcp secrets recover` gets you back in with every entry intact: at a terminal it asks for the code (no echo; a typo gets another try), then a new passphrase -- `YAW_MCP_VAULT_PASSPHRASE_NEW` or a confirm-twice prompt, never `YAW_MCP_VAULT_PASSPHRASE` -- re-keys the vault, and shows a new code (the one you used stops working on it). `recover --file <path>` brings back a copy that `reset` moved aside; the source copy is left untouched, so the code you used still opens IT (only the recovered vault at the path is under the new passphrase and code). It refuses (exit 2) while a vault sits at the vault path -- move that one aside first (after a `reset`, that is the new empty vault). In an AI agent session `recover` refuses (exit 2) unless `--no-recovery`: the new code could not be shown. `--no-recovery` leaves the recovered vault without a code and says so (`recovery new` adds one). If one entry turns out to be corrupt, `recover` stops with nothing changed and names the entry to delete from the vault file by hand -- `secrets remove` would ask for the passphrase you do not have. Without a code there is no way back in: the file holds only ciphertext, and no server or account can open it. `yaw-mcp secrets reset` is then the way back to a working vault (it points at `recover` first when the vault has a code). It prints the entry names the vault holds (plaintext keys, so no passphrase is needed) so you know what to set again, says that a reset recovers nothing -- and, when this device still remembers an unlock for the vault, that running servers can still read the secrets until it expires, that the reset discards that too, and to copy out anything you need first (from the server that uses it) -- asks you to type `RESET` (or takes `--force` from a script; without it, no TTY means a refusal, and so does an AI agent session -- any of the markers listed under **Recovery code** set -- even at a terminal), moves the old file aside as `secrets.json.reset-<timestamp>` next to the vault -- it still opens under the old passphrase, should that turn up -- and creates an empty vault under a new passphrase, confirmed twice on a TTY or taken from `YAW_MCP_VAULT_PASSPHRASE` when it is set. It refuses when the passphrase it is given already opens the vault: that is `rotate`, not a reset. Both commands forget the unlock the device remembered and leave a line in `yaw-mcp secrets audit` (`vault-reset`, or `recovery-used` and `vault-rekeyed`, plus what happened to the recovery code). Afterwards, a yaw-mcp server that is already running keeps the passphrase it started with and needs a restart, and a `YAW_MCP_VAULT_PASSPHRASE` in a client config's `env` block still holds the old value. `yaw-mcp doctor` says whether the passphrase it can see unlocks the vault.

**Threat model.** The vault protects the on-disk file against offline brute-force after exfiltration (stolen laptop, leaked backup): useless without the passphrase, tamper-evident via GCM. It does **not** defend against a keylogger or a value already leaked at its source, and it does **not** defend against a process running as you. A remembered unlock (on by default) widens that last one: while it lasts, any process running as you -- an MCP server yaw-mcp starts, an agent's shell -- can read `vault-unlock.json`, ask the OS store to open it and get the vault key, and so every secret in the vault, without the passphrase and without a yaw-mcp running. `vault-unlock.json` is useless on its own or under another account, but someone holding the whole machine **and** your OS login can open it, so while an unlock is remembered the vault is as strong as your OS account rather than as the passphrase. If that is not the trade you want, set `YAW_MCP_VAULT_REMEMBER_DAYS=0` (nothing is remembered) and run `yaw-mcp secrets lock` (forgets what already is).

## Runtime detection & `uv` bootstrap

yaw-mcp itself needs only Node.js, and it does not probe for each server's runtime up front: a server whose command is not on PATH fails when it is loaded, with a message naming the command (and, after a `uv` or oam rewrite, the binary that actually failed to spawn). Two probes do run. `oam --version` (10 s) decides whether node/npx sidecars are hosted on oam, and its verdict is remembered per binary in `~/.yaw-mcp/oam-probe.json`. `uv --version` (3 s) runs ahead of a Python server -- at startup when an active server launches through `uv`/`uvx`, otherwise on its first load.

Python servers (`sqlite`, `time`, `sentry`, ...) launch via Astral's `uv`/`uvx`. On first encounter, if `uv` isn't on your PATH, yaw-mcp downloads Astral's standalone release, verifies the sha256, and caches it -- reusing your own `uv` if you have one. `uvx ARGS` is always rewritten to `uv tool run ARGS`, so only `uv` needs to be reachable.

## Trust & security

MCP servers are third-party code you choose to run. yaw-mcp doesn't sandbox them -- that's your OS and network. What it gives you is **visibility and a gate**. The gate is advisory against an agent running as your OS user: an agent with a shell and the credential can bypass any MCP-side control (see [Configuration](#configuration----yaw-mcp) above).

- **Compliance grades (A-F)** -- the `@yawlabs/mcp-compliance` suite (88 tests for MCP 2025-11-25, 103 for 2026-07-28, picked by what the server speaks) grades a server; `yaw-mcp list` shows it in a `GRADE` column and `discover` shows it inline (`github [ready] [A]`). `YAW_MCP_MIN_COMPLIANCE=B` makes `activate` refuse anything below the floor. Ungraded servers pass (don't punish unknown); audit them yourself with `yaw-mcp compliance <target>`.
- **Source transparency** -- `list` and `discover` show the exact `command`, `args`, and `url` each server launches with. Nothing is wrapped.
- **Local credentials** -- vault values are encrypted at rest (scrypt + AES-256-GCM), injected at spawn, and never logged. Nothing is transmitted off the machine.
- **Failure output reaches your client** -- when a server fails to start, the tail of its stderr is attached to the activation error, so it lands in your client's context (and your model's) as well as the log. That tail is the server's own output -- never your files, buffers or shell history -- and it is redacted first: values yaw-mcp injected from the vault, literal `bundles.json` env values under a credential-shaped name or holding a URL with a password (`postgres://user:pass@host/db`, an unencoded password with a `/` or space in it included), resolved request headers, and credential-named variables inherited from your shell (`GITHUB_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `NPM_TOKEN`, ...) are each replaced with `***NAME***`, which names the credential to rotate without showing it. An inherited name whose last segment is `PATH`, `FILE`, `DIR`, `HOST`, `PORT`, `PREFIX` or `SIZE` (`SSH_KEY_PATH`, `TOKEN_BUCKET_SIZE`) does not count as credential-named. A URL value with an `@` in its path or query and a `:` before its first `/` (`https://host:8443/mcp?user=a@b.example`) is redacted too, since it cannot be told apart from one carrying a password. Redaction is exact-substring on values of 8 characters or more, so a credential parked under a name that does not read as one is not covered. There is no opt-out: the tail is what makes a failed start diagnosable, and the missing-credential prompt below reads the same text.
- **Response pruning** (`YAW_MCP_PRUNE_RESPONSES`, on by default) -- trims token cost by dropping no-information keys (null / empty array / empty object) and trimming trailing whitespace and long blank runs in text results. The text rules classify the block before editing it, so a unified diff comes back byte-faithful, fenced code blocks are left alone, and Markdown hard line breaks survive. A file returned as plain text is treated like any other text, so trailing whitespace and long blank runs in it are trimmed too; set `YAW_MCP_PRUNE_RESPONSES=0` when you need file contents byte for byte. JSON is not re-serialized when doing so would reorder numeric-looking keys or merge a repeated key: its keys, their order and its values stay as sent, and only trailing whitespace and long blank runs are trimmed. Structured values are never altered or redacted; it is a token-savings feature, not a security control.
- **Namespace isolation** -- served tool names are always namespace-prefixed (`gh_create_issue`), so a server can't impersonate another's tools. A bare name (`create_issue`) is accepted as input only when exactly one server has it and it is not itself a served name; a name two servers share is refused, and deny rules run on the resolved full name. `mcp_connect_read_tool` inspects a schema before any code runs.

yaw-mcp does **not** block outbound traffic, firewall DNS, analyze source, or pin the code a server runs (it pins each server's tool surface, and only warns when that changes -- see `yaw-mcp trust tools`) -- a malicious server you chose to run can reach any URL your machine can. Review the command before adding a server, run untrusted ones under a restricted user or container, and prefer graded servers when alternatives are equivalent. Report a security issue in yaw-mcp itself via [GitHub private advisories](https://github.com/YawLabs/mcp/security/advisories/new) (see [`SECURITY.md`](./SECURITY.md)).

## Missing credentials

If a server exits with something like `GITHUB_TOKEN is required` and your client advertises MCP [elicitation](https://modelcontextprotocol.io/specification/server/elicitation), yaw-mcp prompts for the value and retries, rather than failing the call outright. On MCP 2026-07-28, which has no server-to-client requests, the prompt comes back inside the tool call's reply and the client's retry carries the answer (see [`docs/protocol-eras.md`](./docs/protocol-eras.md)).

## Environment variables

Common ones (run `yaw-mcp --help` for the full list):

| Variable | Description |
|----------|-------------|
| `YAW_MCP_SERVER_CAP` | Max concurrently active servers. Default `6`; `0` disables the cap. Counts servers that are loaded and advertising tools, not upstream processes: startup pre-warm briefly spawns servers it never advertises (see `YAW_MCP_PREWARM`), so on a first session the live child count can exceed this by up to the pre-warm batch size of three, each extra child closing as soon as its tool list is read. |
| `YAW_MCP_MIN_COMPLIANCE` | Minimum grade (`A`-`F`) an installed server must report before `activate` loads it. |
| `YAW_MCP_VAULT_PASSPHRASE` | Passphrase for the local secret vault. Required for spawn-time `${secret:NAME}` substitution -- set it in yaw-mcp's own env, not the upstream server's. Clients supporting elicitation prompt for it instead. When set, `yaw-mcp secrets reset` keys the fresh vault it creates under it. |
| `YAW_MCP_VAULT_REMEMBER_DAYS` | How many days a device remembers a vault unlock, so new sessions do not ask for the passphrase again (see **Remembered unlock**). Default `7`; a whole number `0`-`365` (more is capped at `365`). `0` turns it off -- nothing is written, and a record already there is ignored (`yaw-mcp secrets lock` still removes it). Any other non-empty value is invalid and is treated as `0`, with a warning. While an unlock is remembered, any process running as you can obtain the vault key. |
| `YAW_MCP_TRUST_PROJECT` | `1` skips the consent check on a project-local `.yaw-mcp/bundles.json` and loads it unconditionally -- including its `"extends": "user"` and any `"disabled": true` entry that turns off one of your own servers. CI/automation only -- it lets any repo you run yaw-mcp inside spawn commands as you. Default: the file must be approved with `yaw-mcp trust`. |
| `YAW_MCP_AUTO_ACTIVATE` | `0` disables discover auto-loading a clearly-winning server. Default on. |
| `YAW_MCP_AUTO_UPGRADE` | `0` disables the background self-upgrade check at startup. Default on. The check asks registry.npmjs.org whatever registry npm is configured for; if that is a mirror that trails it, set this to `0` (the background install would otherwise repeat every 6 hours without moving the version). On a Yaw Terminal machine (see **On a Yaw Terminal machine**) a global install is checked against the bundled version instead, with no registry request, and `0` also turns off the install that moves a copy that is behind up to it. |
| `YAW_MCP_AUTO_HEAL` | `0` disables the startup pass that re-points client entries whose launch file no longer exists -- what an app upgrade leaves behind when it deletes the directory the entry named. The pass only rewrites an oam entry that points into an `@yawlabs/mcp` package tree and whose launch file is missing or not a file (a hand-written entry of that shape included); `yaw-mcp heal` is the same sweep on demand and ignores this variable. Default on. |
| `YAW_MCP_SIDECAR_REFRESH` | `0` disables the daily background check that keeps managed sidecars current. Only ever runs if you have run `yaw-mcp sidecars install`; explicit pins and semver ranges are never moved. Skipped while the managed tree holds a package or version the user-global `bundles.json` does not name (for example after `sidecars install` from a project); it resumes once `yaw-mcp sidecars install` is run from the user-global config, outside the project. A tree kept filled from a project is refreshed only by hand. A package npm could not move to the version npmjs.org lists (a registry mirror that is behind) is not retried for a week, or until a newer version appears. Default on. |
| `YAW_MCP_PREWARM` | `0` stops yaw-mcp spawning a server at startup just to learn its tool list. Learning is rare -- the list persists and is only re-learned once it ages out -- but the session that does it starts the upstream twice, once to read the list and once for the activate that follows, which matters if the server startup is not idempotent. Off, a server whose tools are not already known cannot be called by tool name through `mcp_connect_exec` until you activate it, and `mcp_connect_find_tool` ranks it only where yaw-mcp ships a bundled tool list for it (under `YAW_MCP_TOOL_EXPOSURE=full` its tools are also missing from `tools/list` until then); `discover` still lists it. Default on. |
| `YAW_MCP_PROTOCOL` | Which MCP protocol eras yaw-mcp serves to the client that launched it. `auto` (the default) serves both: a client that opens with `server/discover` gets 2026-07-28, a client that opens with `initialize` gets the 2025 protocol it asked for. `legacy` serves the 2025 protocol only and answers `server/discover` with method-not-found, so a probing client falls back to `initialize` -- the server-side twin of Claude Code's own `MCP_PROTOCOL_NEGOTIATION=legacy`, for when a 2026-07-28 session misbehaves. An unrecognised value logs a warning and serves `auto`. Read at startup. |
| `OAM_BIN` | Path to the `oam` binary to use instead of the one on `PATH`. A path that does not exist is reported by `doctor` as an unusable oam (fix the variable), not as oam being absent. |
| `OAM_MAX_HEAP_MB` | Raises the V8 heap cap oam applies to a hosted server (8 GiB by default on oam 0.24.0 and later -- the floor this build requires is 0.29.0 -- and 4 GiB before 0.24.0; can be lower inside a memory-limited Linux container). Set it in that server's `env` when a hosted sidecar dies with a heap out-of-memory error, or give that server `"runtime": "node"`. oam also honors node's own `NODE_OPTIONS=--max-old-space-size=<mb>` in that `env`, or the flag on a `node` launch, so one setting works on both runtimes; either takes precedence over `OAM_MAX_HEAP_MB`, except `NODE_OPTIONS=--max-old-space-size=0`, which leaves `OAM_MAX_HEAP_MB` in charge on oam. `<mb>` must be a whole number: `512m` or `1.5` makes the server exit 9 at startup on oam and node alike. oam raises a cap below 16 MB to 16 MB, wherever it was set. oam's out-of-memory message names which of them set the cap (`set by --max-old-space-size`, `set by NODE_OPTIONS --max-old-space-size` or `set by OAM_MAX_HEAP_MB`), and says when it raised one (`to 5 MB, raised to oam's 16 MB minimum`). |
| `YAW_MCP_AUTO_LOAD` | `1` pre-activates the top recurring pack at startup (needs persistence). Default off. |
| `YAW_MCP_PRUNE_RESPONSES` | `0` disables response pruning. Default on. |
| `YAW_MCP_CALL_LEDGER` | `0` stops recording tool calls in the local call ledger (`~/.yaw-mcp/calls.jsonl`), the file `yaw-mcp logs` and `yaw-mcp stats` read. A line holds metadata only (server, tool, outcome, duration, result size, client name), never argument values or results. What is already recorded stays readable. Default on. |
| `YAW_MCP_EXEC_CONCURRENCY` | How many `mcp_connect_exec` calls a `{parallel: [...]}` entry or a `forEach` step may have in flight at once. Default `4`, the built-in cap; can only LOWER it (`1`..`4`, anything else falls back to `4`). |
| `YAW_MCP_TOOL_PINS` | `0` stops pinning upstream tool surfaces: nothing is recorded in `~/.yaw-mcp/tool-pins.json` and no change is reported. Default on -- each server's tools are hashed the first time it is loaded, and a later change is flagged (never blocked) until `yaw-mcp trust tools --accept` re-pins it. |
| `YAW_MCP_MAX_RESULT_BYTES` | Ceiling on a single proxied tool result. Over it, the reply is cut and carries a marker saying so, with the byte total and what was dropped -- a silently truncated result reads to the model as a complete one. Default `100000` (~25k tokens); `0` disables. `structuredContent` is passed through verbatim and is never cut. A `pick` that would come out larger than this ceiling falls back to the capped copy, so projection is never a way around it. |
| `YAW_MCP_TOOL_TOKEN_CAP` | Ceiling on the estimated tokens of the whole loaded tool surface, checked alongside `YAW_MCP_SERVER_CAP` when a server is activated. The server cap counts servers, which says nothing about their size: six 3-tool servers and six 60-tool servers both sit at a cap of `6`. Default off. |
| `YAW_MCP_TOOL_EXPOSURE` | How much of the catalog `tools/list` advertises. `gateway`: the meta-tools plus the servers loaded this session. `lite`: only `mcp_connect_exec` / `find_tool` / `read_tool` plus the loaded servers, for a client that inlines every listed tool into every request; the other meta-tools stay callable by name. `full`: the pre-gateway surface, with a placeholder for every cached-but-unloaded tool. Unset, yaw-mcp picks `lite` when the client's MCP `clientInfo.name` is `typed-cli` and `gateway` otherwise; a set value always wins over that. Re-read on every `tools/list`, so a change lands without a restart. An unrecognised value logs a warning once and falls back to the client default. |
| `MCP_CONNECT_TIMEOUT` | Milliseconds to wait for a server's MCP handshake. Default `15000`; a server's own `connectTimeoutMs` in `bundles.json` always wins. Whole milliseconds in `1..2147483647` -- anything else falls back to the default with one warn. When the machine is saturated (CPU at least 50% busy over the wait) and the local child is still running at the deadline, it gets the same deadline once more -- at most twice the value in all (a runtime that reports no CPU load, such as oam before 0.19.2, counts as busy); a per-server `connectTimeoutMs` is never extended. |
| `MCP_LIST_TIMEOUT` | Milliseconds to wait for a server's tool/resource/prompt inventory calls after the handshake. Default `15000`; same `1..2147483647` whole-millisecond parse, invalid values fall back with one warn. |
| `MCP_CALL_TIMEOUT` | Milliseconds to wait for a single proxied `tools/call`, `resources/read` or `prompts/get`. Default `60000` (the SDK's own bound); raise it for legitimately slow servers. Same `1..2147483647` whole-millisecond parse, invalid values fall back with one warn. |
| `YAW_MCP_IDLE_THRESHOLD` | Non-matching tool calls a loaded server tolerates before it is unloaded. Default `10`; bursty servers earn more patience automatically. The older name `MCP_CONNECT_IDLE_THRESHOLD` still works as a fallback. |
| `YAW_MCP_DISABLE_PERSISTENCE` | `1` keeps learning + pack history process-scoped and turns off doctor's 24 h registry cache and the call ledger (CI, containers). Default off. |
| `YAW_MCP_READONLY_DIAGNOSTICS` | `1` makes `doctor` (text and `--json`), `bundles`, `yaw-mcp heal` and the broker's startup heal pass write nothing, for a caller that runs them in the background on a timer. `doctor` still scans `yaw-mcp try` trials but does not sweep expired ones out of your client configs: each is reported as a warning (so the run exits 2) and listed in `--json`'s `trials.unswept`, with `trials.sweepHint` naming the fix -- a plain `yaw-mcp doctor` with the variable unset, or `yaw-mcp try-cleanup <slug>`. A pre-0.12 `~/.yaw-mcp.json` or project `.yaw-mcp.json` / `.yaw-mcp.local.json` is not moved into `.yaw-mcp/`; each is reported as a warning instead (its settings are not loaded for that run). `--json` carries `"readOnly": true` on such a run. `doctor` still reads its 24-hour registry cache (`~/.yaw-mcp/registry-cache.json`) but never writes it, so it only saves requests on answers an ordinary `doctor` run stored. `status` never writes, so it is unaffected. Default off. |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error`. Default `info`. Sets the level of yaw-mcp's log lines on stderr. CLI subcommands (`list`, `doctor`, `call`, ...) drop debug and info lines under `LOG_LEVEL` alone and keep printing plain `yaw-mcp: warning: ...` lines, so there it can only raise the threshold (`warn`, `error`); to see a subcommand's debug lines set `YAW_MCP_LOG_LEVEL=debug`. |
| `YAW_MCP_LOG_LEVEL` | Same values as `LOG_LEVEL`, and wins over it when both are set; an unrecognized value is ignored, as for `LOG_LEVEL`. Also switches CLI subcommands (`list`, `doctor`, ...) from plain `yaw-mcp: warning: ...` lines to the server's JSON log lines on stderr. |

## Requirements

- Node.js 20+.
- No account. Everything runs locally.

## License

Source-available, not open source. Copyright (c) 2026 Yaw Labs, all rights reserved.

The source is published so you can read and audit it before running it -- `yaw-mcp` spawns processes on your machine and handles your credentials, and you should not have to take that on faith. You may use it freely, personally or commercially, and redistribute unmodified copies. You may not offer it to third parties as a competing product. See [LICENSE.md](./LICENSE.md) for the terms, and [CONTRIBUTING.md](./CONTRIBUTING.md) for the DCO sign-off contributors use.

## Links

- [yaw.sh/mcp/catalog](https://yaw.sh/mcp/catalog/) -- browse the server catalog
- [@yawlabs/mcp-compliance](https://www.npmjs.com/package/@yawlabs/mcp-compliance) -- test your MCP servers for spec compliance
- [CHANGELOG](./CHANGELOG.md) -- release notes
- [GitHub](https://github.com/YawLabs/mcp) -- source and issues
- [![Follow @YawLabs on X](https://img.shields.io/badge/follow-%40YawLabs-000000?logo=x&logoColor=white)](https://x.com/YawLabs)
