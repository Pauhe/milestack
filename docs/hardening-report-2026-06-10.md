# Hardening & Migration Report — 2026-06-10

Closes out the adversarial security review (SECURITY-REVIEW.md) remediation pass
and the indexer storage migration. Hard gate honored throughout: testnet + code
only, no mainnet action, no redeploy — the live Base Sepolia factory is
unchanged and all contract fixes apply at the next owner-approved deploy.

## What was patched

### Contracts (`contracts/src/MilestoneEscrow.sol`)
| Finding | Fix | Commit |
|---------|-----|--------|
| SR-01 (High) — funded-but-unsubmitted milestone locks buyer funds | Buyer-callable `reclaimUnsubmittedMilestone` after immutable `submissionTimeoutSeconds`; window restarts when a pre-funded milestone becomes actionable | `209f8c3` |
| SR-02 (High) — USDC blacklist/pause bricks multi-recipient payouts | Pull payments: settlements credit `pendingWithdrawals`; each party `withdraw()`s independently; no token transfers in settlement actions; no `withdrawTo` (cannot route around a blacklist) | `63e4e39` |
| SR-05 (Low) — CEI ordering | Accounting before transfers | `9294f84` |
| SR-06 (Info) — no reentrancy guard | OZ `ReentrancyGuard` + documented non-callback-token invariant | `9294f84` |
| SR-07 (Med) — unilateral cancel | Cancel is buyer-only; removed from seller's delegable permissions | `c5526e9` |

### Backend (`backend/src/`)
| Finding | Fix | Commit |
|---------|-----|--------|
| SR-11 (Med) — unauthenticated `POST /sync` | Bearer-token auth via `SYNC_AUTH_TOKEN` (operator: set it in any non-localhost deploy) | `5e34b1f` |
| SR-12 (Med) — unbounded metadata fetch | 10s timeout + 1 MB cap | `5e34b1f` |
| SR-13 (Low) — unbounded `milestoneCount` loop | Clamped to 256 | `5e34b1f` |

### Test-infrastructure fix found during SR-02 (commit `63e4e39`)
The foundry invariant handler was **inert**: `vm.prank` was consumed by the
`milestoneCount()` staticcall inside the argument expression, so every
state-changing action reverted `Unauthorized` inside `try/catch` and the
invariants ran against a dead system. Fixed (ids derived before prank), the
handler now exercises fund/submit/approve/claim/dispute/resolve/cancel/reclaim/
withdraw, and the conservation invariants were redefined for pull semantics:
`escrow balance == unsettled funds + unwithdrawn credits`.

## What was migrated

Indexer storage: SQLite-only → dual-driver (commit `7485eac`).
- `DATABASE_URL` unset → better-sqlite3 at `backend/data/milestack.sqlite`
  (unchanged zero-config default).
- `DATABASE_URL=postgres://…` → node-postgres; verified against a local
  `timescale/timescaledb` (pg16) container (`docker-compose.indexer-db.yml`,
  127.0.0.1:5433).
- No data ETL: the index is a pure projection of chain logs; wipe + `/sync`
  rebuilds from the manifest deploy block (this is exactly what the recovery
  gate proves).
- Recovery gates wipe driver-aware (`backend/scripts/wipe-index-db.ts` on
  Postgres, file removal on SQLite).
- See `docs/indexer-postgres.md` for usage and the cutover runbook.

**Shared-Timescale cutover is deliberately NOT done.** The shared instance is
classed internal-only in the infra capability brief: direct reachability is not
authorization, no dev credentials are distributed, and project access requires
an operator-provisioned database/user. Cutover = provision an approved
`milestack` database + dedicated user on the shared instance, set
`DATABASE_URL`, run the recovery gate. Until then staging runs on the local
container (or SQLite).

## Test results

- **Contracts:** 191/191 foundry tests pass (incl. new `PullPayments` suite
  with blacklisted-recipient isolation scenarios and the now-live invariant
  suite).
- **Backend:** 94/94 on SQLite; 92 pass + 2 skipped on Postgres (the skips are
  SQLite-only legacy-migration tests); `tsc --noEmit` clean.
- **Full staging gate** (`verify-staging-s03-operability.sh`: chain-truth
  preflight → s02 recovery drill → artifact/abort-threshold/journey checks →
  web config → browser evidence):
  - **Postgres driver: PASS** (verdict PASS, freshness=fresh, lagBlocks=0,
    3/3 browser specs). One earlier run failed a single browser spec on a
    transient SSR `fetch failed` immediately after the gate's backend restart
    (stale keep-alive socket from the persistent staging web); not reproducible.
  - **SQLite driver: PASS** (see operability artifact).

## Still needs an owner decision (pre-mainnet)

1. **SR-03 (Med)** — unresponsive arbiter freezes the disputed deal
   (spec-acknowledged MVP trust assumption); recommend an arbiter-resolution
   deadline with fallback before mainnet.
2. **SR-04 (Med)** — re-validate core inputs in the escrow constructor
   (defense-in-depth vs direct deploys; currently mitigated by factory-only
   discovery).
3. **SR-08/09/14/15 (Low)** — minimum milestone amount (fee-evasion dust),
   delegation revocation, read-route rate-limit/CORS/pagination, canonical
   metadata hashing.
4. **Shared-Timescale provisioning** — operator must create the
   project-specific database/user before staging points at shared infra.
5. **Redeploy decision** — SR-01/SR-02/SR-05/SR-06/SR-07 fixes are source-only;
   the staging factory on Base Sepolia predates them. A staging redeploy +
   re-seed will be needed to exercise the new `withdraw()`/reclaim flows
   end-to-end on testnet (the UI currently has no withdraw affordance — see
   next item).
6. **Web: withdraw UX** — pull payments change the product flow (recipients
   must claim). The web app needs a "claim your funds" surface + indexer
   support for `PayoutCredited`/`Withdrawn` events before the next deploy
   ships. Not started here (blocked on the redeploy decision).
