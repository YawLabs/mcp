# Test fixtures

## `routing-real/` -- real install, consumed by `src/tests/routing-real.test.ts`

`servers.json` is the maintainer's installed-server inventory on 2026-11-03
(21 servers): namespace, name, description from `bundles.json`, and each
server's cached tool names and descriptions from `state.json`'s `toolCache`.
Nothing else was copied (no env, headers, args, urls, paths). github,
terraform and vault have empty tool lists because their prewarm fails; that
is the real condition the gate measures, so do not fill them in.

`corpus.json` is 192 labeled prompts: the routing eval's 125 plus 67 held-out
prompts written without reading any tool description. The floors in the test
are the measured values; raise them when ranking improves.

## `foundry-corpus.json` -- NOT COMMITTED (the routing gate is DORMANT)

`src/tests/foundry-routing.test.ts` is a BM25 routing-regression gate that
consumes a corpus of **real harvested dispatches**. That corpus has never been
produced, so the gate has never run. It reports itself as a `todo` plus a
stderr banner on every `npm test`; it does not fail `npm test` (there is no CI
by policy -- the local gates `release.sh` runs are the release check).

**The fixture is deliberately absent, not missing by accident.** Read the
"Do not hand-write this file" section before you try to make the gate green.

### What the gate measures

Each corpus entry is a real `(redacted token bag -> chosen namespace)` pair,
where `chosen` is the server the FULL pipeline (BM25 + health + learning +
sampling tiebreak) actually routed that intent to. The gate re-ranks the
snapshot catalog with **BM25 only** and asserts `chosen` is still in the top-3
for at least `FOUNDRY_TOP3_FLOOR` of the weighted entries.

It is a **regression gate, not a correctness oracle**: it does not claim
`chosen` was the objectively right server. It claims that a change to BM25
weights or tokenization has not dropped real-world choices out of contention.
See the header of `src/foundry-corpus.ts` for the full framing.

The sibling gate `src/tests/routing-quality.test.ts` already covers the
hand-written case (14 authored intents against a 15-server authored catalog).
This gate exists only to add the thing that file cannot have: real traffic.

### How to produce the fixture (maintainer procedure)

1. **Read the privacy scope first** -- the header of `src/foundry.ts`. Intents
   are redacted (structured PII and secret-shaped tokens are stripped, and the
   surviving tokens are sorted so word order is destroyed), but *ordinary words
   that happen to be sensitive survive*: personal names, company names, ticket
   prose. Do not harvest on a machine whose intents routinely carry those.

2. **Opt in to the harvest.** Set `YAW_MCP_FOUNDRY=1` (or `true`) in the
   environment of whatever runs the server, then use `dispatch` normally.
   Harvesting is off by default and no other value enables it.

   Traces append to `~/.yaw-mcp/foundry.jsonl` (one JSON line per dispatch:
   redacted tokens, chosen namespace, redacted-token count). The file is
   capped at 5 MiB; past that, new traces are dropped rather than rotated.
   Collect enough dispatches that the corpus is worth gating on -- a handful
   of entries makes a floor that measures noise.

3. **Export.** From the repo root, with a local `bundles.json` present (the
   export snapshots the server catalog so the corpus replays under `npm test` without a
   live config):

   ```
   yaw-mcp foundry export
   ```

   Defaults: `--out src/tests/fixtures/foundry-corpus.json`, `--cap 500`
   (stratified by `chosen`, so rare servers survive the cap). `--json` emits a
   machine-readable summary. Exit codes (the table at the top of
   `src/foundry-cmd.ts`): `0` corpus written; `1` any runtime failure -- no
   harvest file, no parseable traces, or no usable entries after folding
   (every trace's `chosen` is unknown to the local server catalog, or all
   tokens were empty), or the default `--out` from a cwd that is not the
   yaw-mcp repo root; `2` bad argv, the CLI-wide usage-error code.

4. **Review before committing.** Skim the token bags in the written JSON. They
   are what ships to the repo forever. Anything you would not put in a commit
   message should not be there -- drop those entries or re-harvest.

   **What the file contains, and whose it is.** A corpus has two parts
   (`FoundryCorpus` in `src/foundry-corpus.ts`): `entries`, the redacted
   token bags with the namespace each was routed to, and `servers`, a
   snapshot of the exporting machine's **entire local server catalog** --
   every namespace, name and description in that `bundles.json`, plus each
   server's cached tool names and descriptions out of `~/.yaw-mcp/state.json`
   (`defaultLoadServers` in `src/foundry-cmd.ts`). The snapshot is what the
   gate re-ranks against, so it cannot be trimmed to the servers the entries
   name. That makes the committed fixture the **maintainer's installed-server
   inventory**, not user data: it describes which MCP servers the maintainer
   had configured on the day of the export, and nothing about any other user.
   Review the `servers` block with the same eye as the token bags -- a server
   whose name or description you would not publish should be removed from
   the local catalog before exporting, not edited out of the file afterwards.

5. **Commit it.** The gate activates on the next `npm test` with no code
   change: the test file loads this path at module scope and branches on it.

   You are not betting the harvest on that handoff working. The export -> load
   contract -- that what `runFoundryExport` writes is something
   `loadFoundryCorpus` accepts, i.e. that the export lands the gate in state 3
   rather than its hard-fail state 2 -- is asserted end to end in
   `src/tests/foundry-activation.test.ts`, against a temp home and a temp
   `--out`. It drives the real writer and the real export (no `readTraces`
   hook, so the traces come off disk exactly as they do here); only the
   server-catalog load is injected. What it cannot tell you is anything about
   YOUR traffic: whether the corpus is big enough to gate on, and whether its
   token bags are safe to commit, are still step 2 and step 4 above.

6. **Ratchet the floor.** The export prints the measured BM25-floor top-1 and
   top-3 for the corpus it just wrote. Raise `FOUNDRY_TOP3_FLOOR` in
   `src/foundry-corpus.ts` toward (just under) the measured top-3, so the gate
   tightens with the data instead of rubber-stamping a later regression.

### Do not hand-write this file

A synthetic corpus at this path would be worse than the honest skip:

- **It would test nothing new.** Hand-authored `(query -> expected server)`
  pairs scored against a hand-authored catalog is exactly
  `routing-quality.test.ts`. Written into the corpus shape it measures whatever
  BM25 already does -- circular, and green by construction.
- **It would manufacture confidence.** The gate's whole premise is real
  traffic. A green "regression gate over REAL harvested dispatches" that never
  saw a dispatch is a false signal in every test-run summary that reads it.
- **It would be indistinguishable from real data later.** The corpus format
  carries no provenance field. A future reader cannot tell an invented token
  bag from a harvested one.
- **It would be clobbered silently.** This path is the default `--out` of
  `yaw-mcp foundry export`, so the first real export overwrites it without
  warning.

If you want to exercise the gate's machinery without harvesting, two tests
already do, and neither one writes to this directory:

- the self-check at the bottom of `src/tests/foundry-routing.test.ts` proves
  the gate can go RED, using an inline probe corpus that never touches disk;
- `src/tests/foundry-activation.test.ts` proves an exported corpus reaches the
  gate at all -- harvest, export off disk, load, score -- against a temp home
  and a temp `--out`.

Both are mechanism tests over invented intents and an invented catalog, and
both say so in their headers. Neither measures routing, and neither is a
substitute for the real corpus: they cover the plumbing, so that the only
thing still missing from this directory is real traffic.

### If the fixture exists but the gate still says it is dormant

It does not: a fixture that exists and fails `validateCorpus` is a hard test
FAILURE, not a skip. The likely causes are a bumped `FOUNDRY_CORPUS_VERSION`
(re-export), a truncated or hand-edited file, or an empty `entries` array.

## `vault-v1.json`, `vault-v2.json`, `vault-v3.json` -- golden secret vaults

Consumed by `src/tests/secrets-vault-v3.test.ts` and (for `vault-v3.json`
only) `src/tests/doctor-cmd.test.ts`. Written ONCE by a throwaway
generator that used raw `node:crypto` only (no yaw-mcp code), so each file is
an independent implementation of its schema that the vault module must read.
Do not regenerate them with the module itself -- that would turn the test into
a round trip of whatever the module currently does.

| file | passphrase | entries | notes |
|---|---|---|---|
| `vault-v1.json` | `golden-v1-fixture-passphrase` | github=`ghp_fixture_v1`, aws=`aws_fixture_v1` | no `kdf` (scrypt N=2^15 r=8 p=1), entries UNBOUND, check under `yaw-mcp:vault-check` |
| `vault-v2.json` | `golden-v2-fixture-passphrase` | github=`ghp_fixture_v2`, aws=`aws_fixture_v2` | `kdf` N=1024 r=8 p=1, entries bound to their names |
| `vault-v3.json` | `golden-v3-fixture-passphrase` | github=`ghp_fixture_v3`, aws=`aws_fixture_v3` | DEK + passphrase slot (N=1024) + recovery slot created `2026-11-16T12:00:00.000Z`; recovery code `YAWR-206S-0V9V-11BG-11MW-FTSJ-DXBZ-7MFX` |

The recovery code above is a test fixture's, not a secret.

`vault-v3.json`'s passphrase-slot `digest` was re-stamped once, when the digest
grew to cover the slot AAD: SHA-256 over the canonical slot AAD
(`{"kdf":{"N":1024,"p":1,"r":8},"role":"passphrase","salt":...,"vault_id":...,"version":3}`),
one 0x00 byte, then the wrapped key's iv || ciphertext || authTag. The restamp
used raw `node:crypto` only and first unwrapped the slot under the passphrase
with that hand-written AAD; every other byte of the file is unchanged.
