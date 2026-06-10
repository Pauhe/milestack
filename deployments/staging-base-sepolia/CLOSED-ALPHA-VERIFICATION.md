# Closed-Alpha Staging Verification — Base Sepolia

Date: 2026-06-10. Author: milestack worker (re-verification pass over commit
`4a5901f` "feat(staging): closed-alpha seeding and full journey/browser gates").

**Scope guard honored:** staging / Base Sepolia testnet only. No mainnet deploy,
no real funds, no publish. The audit-vs-capped-canary mainnet decision remains
OPEN and is the owner's to make.

## What this pass did

Commit `4a5901f` (prior session) had already seeded the three closed-alpha deals
and wired the journey + browser gates. The tree was clean at the start of this
pass. The goal here was independent verification (not re-implementation) plus the
committed report the handoff asked for.

To re-run the staging gates as a different OS user than the one that produced the
committed evidence, two small, backward-compatible robustness fixes were made
(the only code this pass committed):

- `scripts/verify-staging-s02-recovery.sh` and `verify-staging-s03-operability.sh`:
  introduced `STAGING_TMP_DIR` (default `/tmp`, so prior behavior is unchanged) and
  based the backend/web logs and the three health-snapshot files on it. Without
  this the gate could not write its scratch files when a previous run's `/tmp`
  files were owned by another user. Consistent with the log-path env-var pattern
  already in the scripts.

Foundry (`cast`) was installed locally to satisfy the recovery gate's on-chain
preflight; it was absent from this pass's environment.

## Independent verification result (this pass)

Ran `verify-staging-s03-operability.sh` against the live deployed factory
`0xc7f4aB6D48b89Dc9C2B9c06EcbD676A7173Ec8Df` on Base Sepolia (chain 84532), backend
on an isolated port, scratch in `STAGING_TMP_DIR`. Evidence in the gitignored
`recovery-verification.json` / `operability-verification.json` (run at ~13:40Z).

PASS — all product-critical phases:

| Phase | Result |
|---|---|
| preflight-chain-truth | PASS — chain-id, factory bytecode, and constructor config (usdc, feeRecipient, protocolFeeBps=100) match the manifest, read on-chain via `cast` |
| backend fresh start | PASS — clean index DB, reached settled health |
| index wipe → rebuild from chain | PASS — `before`/`during`/`after` health contract held; recovered to `lagBlocks=0`, indexedBlock = chainHead = 42665258 |
| journey-replay-continuity | PASS — happyPath (6 events), timeoutPath (5), disputePath (6) all replayed from chain after the wipe |
| journey-artifact | PASS — all three journeys carry on-chain tx evidence |
| abort-thresholds | PASS — freshness=stale (documented metadata-degraded policy), lagBlocks=0, unsettledSnapshots=0 |

All three seeded escrows were present in the rebuilt index (their metadata hashes
appear in the by-design "metadata verification degraded" notice, confirming chain
truth is current while the metadata pipeline has no production writer).

### Seeded closed-alpha deals (unchanged from `4a5901f`, re-confirmed on-chain)

| Journey | Escrow | Outcome / key txs |
|---|---|---|
| happy | `0x6B04875773118C737B99f77Ce05aAa0c1Fff4D8B` | submit `0xc21fdf9e…`, approve `0xb977b119…`, payout buyer_approved |
| timeout | `0x4DB3F2A6D0431627f5e5A8F348Cf198eB3e53A18` | submit `0x1c992672…`, claim `0x0c4177d7…` after 120s on-chain review window |
| dispute | `0xeEC5DC388Fc9Bbc7d8aF8291E341e61F9A554615` | submit `0xeb3b10f6…`, openDispute `0x89ce1eca…`, resolve `0x61438a40…` split 400000/600000 |

## NOT independently re-verified this pass: web-serve + browser-evidence

The `web-staging-config` and `browser-evidence` phases could **not** be re-run
independently in this environment. They remain wired in the committed gate and
carry passing evidence from the prior clean run (committed screenshots in
`browser-evidence/`, and the prior `operability-verification.json` PASS).

Blocker (environment, not product): this is a **shared workspace with concurrent
active Claude sessions** (see below). Next.js 16 refuses a second `dev` server for
the same project directory, and a peer `next dev` already holds that lock on the
default web port; the gate's "reuse an already-serving staging web" fallback only
checks the configured `WEB_URL`, so an alternate-port run cannot satisfy it. The
backend on the default port was also observed degraded (indexedBlock=1, failed
`discover_logs` — consistent with the documented publicnode head-regression), so
reusing the existing stack for the browser specs was not viable either.

## ⚠️ Environment / concurrency caveat — for the manager

The handoff stated solo work on a clean tree. In reality this is a **shared
checkout with at least one other active `claude` session** (owned by user
`henning`):

- `backend/src/indexer.ts` was edited **during this pass** (mtime 13:44Z) by a
  concurrent session — it adds the metadata-cache population pipeline
  (`populateMetadataCacheForEscrows`, `setIndexerMetadataLoader`), i.e. the exact
  "Metadata pipeline" follow-up listed in `PREP.md`. **This pass did NOT author,
  stage, commit, stash, or revert that change.** It is left exactly as the peer
  left it in the working tree.
- Long-running `claude --dangerously-skip-permissions` processes and orphaned
  `next dev` / backend services (user `henning`) were present and not killable
  from this pass's user.
- This pass's recovery gate wiped `backend/data/milestack.sqlite` (its normal
  drill). SQLite keeps an open fd across `unlink`, so a peer backend that already
  had the DB open is not expected to have lost data; this is flagged for
  awareness only. The data dir was returned to its original empty state.

**Recommendation:** coordinate before any further automated gate runs in this
checkout — concurrent `git add -A`/commit or service/DB contention across agents
can corrupt each other's work. A dedicated worktree per agent would remove the
collision surface.

## Bottom line

- Closed-alpha deals: seeded and re-confirmed on-chain. ✅
- Journey gates (recovery, replay, artifact, abort-thresholds, chain truth):
  independently re-verified PASS today. ✅
- Browser gate: wired + prior passing evidence; not independently re-run this
  pass (shared-environment blocker). ⚠️
- Mainnet: untouched, decision still OPEN. ⛔ (owner's call)
