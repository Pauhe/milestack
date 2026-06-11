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

## Addendum — SR-14 / SR-15 backend follow-through (same day)

### SR-14 — read-API hardening (`backend/src/index.ts`)
- **Rate limiting** (`express-rate-limit`) on all routes. Defaults: 120
  requests / 60 s / IP. Env knobs:
  - `RATE_LIMIT_MAX` — max requests per window (default `120`).
  - `RATE_LIMIT_WINDOW_MS` — window length in ms (default `60000`).
  - `RATE_LIMIT_DISABLED=1|true` — disables the limiter entirely. Also
    disabled when `NODE_ENV=test`. Set the flag for the staging gate scripts
    (they burst health polls); leave both unset in production.
- **CORS**: `CORS_ORIGINS` (comma-separated origins) restricts cross-origin
  access to exactly those origins; unset allows any origin (`*`) — the
  pre-hardening behavior, kept as the documented dev default.
- **Body size**: JSON request bodies capped at 100 kb.
- **Pagination** on `GET /discover` and `GET /escrows/:address/timeline`:
  `limit` (default 50, clamped to 1–200) and `offset` query params; responses
  now carry `page: { limit, offset, total, hasMore }` alongside the unchanged
  `items`/`freshness`/`truth` fields, so existing consumers (web
  `lib/backend.ts`, staging gate scripts) are unaffected for small datasets.
  Timeline claim-attribution context is computed over the full event list, so
  truth semantics are identical across page boundaries.

### SR-15 — canonical metadata hashing (`backend/src/metadata.ts`)
- Verifier now hashes `keccak256(stringToHex(canonicalJsonStringify(payload)))`
  where `canonicalJsonStringify` recursively sorts object keys (arrays keep
  order) and emits compact JSON. The web producer uses the identical
  algorithm — producer and verifier MUST stay in lockstep.
- Deals whose onchain hash predates canonicalization will verify as
  `mismatched`; acceptable because staging is being re-seeded.

### Indexer (SR-01/SR-02 follow-through, `backend/src/indexer.ts`)
- New tracked events: `MilestoneReclaimed` (projects a full refund — milestone
  → `Refunded(8)`, `buyerAward` = amount, `totalRefundedToBuyer` +=, milestone
  index advance; `DealCompleted` in the same tx completes the deal),
  `PayoutCredited` and `Withdrawn` (timeline-only; the web reads
  `pendingWithdrawals` on chain). Unknown/untracked events remain ignored.

---

## 2026-06-11 — staging redeploy + remaining findings closed

Owner approved testnet redeploy; mainnet remains gated.

### New staging factory (Base Sepolia)
`0x0a630c65927382f47ad7ba5c1b8badf69a9566d1`, deploy block 42679352, built from
source including ALL contract fixes (SR-01/02/04/05/06/07/08/09). Config
verified on-chain: canonical USDC, 100 bps fee, 30-day submission timeout.
Journeys re-seeded (happy/timeout/dispute, all verified through backend truth
surfaces) and — new — every pull-payment credit was withdrawn on-chain by its
recipient as part of seeding, proving the SR-02 claim flow end-to-end on
testnet (seller x3 escrows, buyer x1 dispute refund).

### Findings closed this pass
- **SR-04**: escrow constructor re-validates all factory invariants
  (direct-deploy bypass closed).
- **SR-08**: `MIN_MILESTONE_AMOUNT = 10_000` ($0.01) in factory + constructor.
- **SR-09**: `revokeDelegation()` + `DelegationRevoked` event (per-milestone
  scoping remains an owner option).
- **SR-14**: rate limit (`RATE_LIMIT_MAX`/`RATE_LIMIT_WINDOW_MS`/
  `RATE_LIMIT_DISABLED`), `CORS_ORIGINS` policy, 100kb body cap, paginated
  `/discover` + `/timeline` (additive `page{}` field).
- **SR-15**: canonical (sorted-key) JSON hashing in lockstep across backend
  verifier, web producer, and the seed script.
- **SR-02 UX**: `payout-claim-panel` on the deal route (read
  `pendingWithdrawals`, submit `withdraw()`, full state coverage); indexer
  tracks `PayoutCredited`/`Withdrawn`/`MilestoneReclaimed` (reclaim projects a
  full refund).

### Operational fixes found by the redeploy itself
- Indexer chunked `eth_getLogs` address lists (`GETLOGS_ADDRESS_CHUNK_SIZE`,
  default 5) — public RPCs reject large address arrays, so indexing previously
  broke once enough escrows accumulated.
- Seed script: `getMilestone` ABI fragment updated for the SR-01 `fundedAt`
  struct field (the stale layout silently mis-decoded `reviewDeadline`);
  read-after-write polling for lagging load-balanced RPC nodes; resume support
  recovers tx evidence from chain when a prior run aborted mid-journey.
- `deploy-factory-and-write-manifest.sh`: Node 22 stdin-args invocation fix.
- Web SSR `fetchBackendJson` retries once on network-level failure (backend
  restarts no longer surface as "Read failure" on first render).
- Gate scripts default `RATE_LIMIT_DISABLED=1` for their gate-local backends.

### Gate results (new factory)
- Postgres driver: **PASS** (recovery, thresholds, journeys, 3/3 browser specs).
- SQLite driver: **PASS**.

### Still open for the owner
1. **SR-03** — arbiter-timeout fallback: deliberately not auto-fixed (changes
   dispute game theory; product decision).
2. **SR-09 residual** — per-milestone delegation scoping.
3. **Shared-Timescale provisioning** (operator step; local container until then).
4. **Mainnet** — hard-gated on the owner.

---

## 2026-06-11 (later) — SR-03/SR-09 redeploy: every finding closed

Owner funded the deployer and approved the second staging redeploy.

- **Factory:** `0xaaf0abcb19d07d6f18bd2ad413e8903baaf432df` (block 42698897,
  commit `c83ceb2`) — includes the SR-03 dispute redesign (scoped freeze,
  mutual consent, per-deal timeout fallback) and SR-09 per-milestone
  delegation scoping on top of all earlier fixes.
- **Five journeys seeded and verified**, including the two new dispute paths:
  *consent* (seller proposed 50/50, buyer accepted; seller withdrew 0.495
  net-of-fee, buyer 0.5) and *dispute-timeout* (RefundBuyer fallback at the
  300s floor; buyer withdrew the full 1.0). Seven pull-payment withdrawals
  cleared on-chain.
- **Full staging gate: PASS on Postgres and PASS on SQLite** (recovery,
  thresholds, five-journey artifact, web config, 3/3 browser specs).
- **Known reliability issue (open):** the first gate run after a cold
  backend/web cycle intermittently fails one browser spec (`rehearsal-timeout`,
  freshness banner not rendered); warm reruns pass deterministically. The SSR
  fetch retry shipped earlier removed one cause (dead keep-alive sockets after
  backend restart); at least one further first-run cause remains uncaptured —
  the passing rerun wipes the playwright error context. TODO: preserve
  playwright output per-run and root-cause.
- SECURITY-REVIEW.md: all 15 findings now Fixed/closed; remaining pre-mainnet
  items are operational (shared-Timescale provisioning, optional external
  audit of the dispute changes, owner-gated mainnet decision).
