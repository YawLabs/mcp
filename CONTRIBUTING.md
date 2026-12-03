# Contributing

Thanks for your interest in contributing! This guide covers the workflow for both human contributors and AI coding agents.

## Quick Start

```bash
# 1. Fork this repo on GitHub, then clone your fork
git clone https://github.com/<your-username>/mcp.git
cd mcp

# 2. Install dependencies
npm install

# 3. Create a branch
git checkout -b your-branch-name

# 4. Make your changes, then verify everything passes
npm run lint:fix
npm run typecheck
npm run build
npm test
```

## Submitting a Pull Request

1. **One PR per change.** Keep PRs focused — a bug fix, a new feature, or a refactor, not all three.
2. **Branch from `main`.**
3. **Run `npm run lint:fix`** before committing — there is no CI here; the release script's lint gate is the only automated check, so a formatting diff reaches review unflagged.
4. **Run `npm run typecheck` and `npm test`** and confirm both pass. Neither the build nor the tests type-check, so `typecheck` is the only step that catches a type error.
5. **Write a clear PR title and description** — explain *what* changed and *why*.
6. **All PRs require approval** from a maintainer before merging.

## Development Workflow

| Command | What it does |
|---------|-------------|
| `npm install` | Install dependencies |
| `npm run build` | Bundle `src/` into `dist/index.js` (tsup; no type-check) |
| `npm run dev` | Rebuild `dist/` on every source change (pair with `npm start` or a client pointed at `dist/index.js`) |
| `npm start` | Run the built server (`node dist/index.js`) |
| `npm run typecheck` | Type-check with `tsc --noEmit` |
| `npm test` | Run the test suite |
| `npm run lint` | Check for lint errors |
| `npm run lint:fix` | Auto-fix lint and formatting |
| `npm run verify:oam-floor` | Host a real MCP server on this machine's oam and check it against `MIN_OAM_VERSION`; `release.sh` runs it. `-- --raise` is the only way the floor moves (see `scripts/verify-oam-floor.mjs`) |
| `npm run verify:clients` | Install the built `dist/` into every supported client inside a throwaway home, launch each written entry, and uninstall; `release.sh` runs it after the build. Needs `npm run build` first and network access, and takes about 100 seconds (see `scripts/verify-clients.mjs`) |
| `npm run verify:vault-v3-compat` | Pack and install three published releases (0.73.0, 0.73.1, 1.1.13) and check what each says to the checked-in schema-v3 vault fixture. Network only, and run by hand: neither `npm test` nor `release.sh` runs it (see `scripts/verify-vault-v3-compat.mjs`) |

## Code Style

- TypeScript, strict mode
- Formatting and linting are enforced by the project's linter — run `lint:fix` and let the tooling handle it
- No unnecessary abstractions — keep code simple and direct
- Add tests for new functionality, and verify each one actually gates the change: break the code deliberately and confirm a named test goes red. A test that passes both before and after your change is proving nothing, and that is not a rare failure — it is the normal outcome of writing the test after the fix

## For AI Coding Agents

If you're an AI agent (Claude Code, Copilot, Cursor, etc.) submitting a PR:

1. **Fork the repo** and work on a branch — direct pushes to the default branch are blocked.
2. **Always run `npm run lint:fix && npm run typecheck && npm run build && npm test`** before committing. Do not skip this.
3. **Do not add unrelated changes** — no drive-by refactors, no extra comments, no unrelated formatting fixes.
4. **PR description must explain the change clearly** — what problem does it solve, how does it work, how was it tested.
5. **One logical change per PR.** If you're fixing a bug and adding a feature, that's two PRs.

## Reporting Issues

Open an issue on GitHub. Include:
- What you expected to happen
- What actually happened
- Steps to reproduce
- Environment details (OS, Node version, etc.)

## License and Contributor Sign-Off

This project is source-available under the [Yaw MCP Source-Available License](LICENSE.md), not an open-source license. Read it before you contribute — in particular, it does not grant the right to offer this software to third parties as a competing product.

Contributions are accepted under the [Developer Certificate of Origin](https://developercertificate.org/) (DCO) 1.1. It is a short statement that you wrote the patch, or otherwise have the right to submit it under this project's license. There is no CLA to sign and no copyright assignment.

Certify it by adding a `Signed-off-by` line to each commit, using your real name:

```
Signed-off-by: Jane Developer <jane@example.com>
```

`git commit -s` adds this for you. Configure it once with:

```bash
git config user.name "Jane Developer"
git config user.email "jane@example.com"
```

By signing off, you agree that Yaw Labs may distribute your contribution as part of this project under the terms of the LICENSE.md file, including in future versions released under different terms.
