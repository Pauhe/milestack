# Milestack Security Review

Adversarial pre-mainnet review of the milestack non-custodial milestone escrow
(Base + USDC). Internal review by Fable 5 in lieu of a paid external audit.

- **Date:** 2026-06-10
- **Commit reviewed:** `03f380a` (review started); fixes committed on top.
- **Scope:** all Solidity under `contracts/src/` (EscrowFactory, MilestoneEscrow,
  types/errors/events) and the backend (`backend/src/` indexer, API, metadata
  cache, key/secret handling, scripts).
- **Method:** six parallel adversarial review passes by dimension (funds-safety,
  access control, state machine/griefing, USDC specifics, reentrancy/arithmetic,
  backend), each finding then re-verified by hand against the code and the
  product spec before inclusion here.
- **Out of scope / hard gate honored:** no mainnet action, no redeploy. The
  on-chain Base Sepolia factory is unchanged; contract fixes here are source-only
  and apply at the next (owner-approved) deploy.

## Non-custodial verdict

The non-custodial claim **holds against theft** for factory-created escrows: the
factory `owner` can only pause/unpause *new* creation and can never touch, drain,
freeze, or reconfigure a deployed escrow; `usdc`, `feeRecipient`, and
`protocolFeeBps` are immutable; each milestone pays out exactly once with
buyer+seller+fee conserved to the milestone amount (verified, incl. fuzz tests).

At review time it did **not** hold against *fund lock*: there were paths where
deposited USDC could be frozen permanently by counterparty inaction or by
USDC's blacklist (SR-01, SR-02, SR-03). SR-01 (buyer reclaim after submission
timeout) and SR-02 (pull payments) have since been fixed in source; the
remaining fund-lock path is SR-03 (unresponsive arbiter), which the spec
explicitly accepts as an MVP trust assumption and stays flagged for a v1
timeout fallback.

## Findings summary

| ID | Sev | Title | Disposition |
|----|-----|-------|-------------|
| SR-01 | High | Funded-but-unsubmitted milestone has no buyer refund/timeout | **Fixed** (reclaim after timeout) |
| SR-02 | High | USDC blacklist/pause bricks atomic multi-recipient payouts | **Fixed** (pull payments) |
| SR-03 | Med | Unresponsive arbiter freezes dispute + whole escrow | Owner decision (spec-acknowledged) |
| SR-04 | Med | Escrow constructor not factory-restricted (validation bypass) | Owner decision (mitigated by backend) |
| SR-05 | Low | CEI: accounting written after transfers in `_payoutMilestone` | **Fixed** |
| SR-06 | Info | No reentrancy guard (safe only via non-callback-token assumption) | **Fixed** |
| SR-07 | Med | Either party can unilaterally cancel remaining unfunded milestones | **Fixed** (buyer-only) |
| SR-08 | Low | Fee rounds to zero for sub-threshold milestones (fee evasion) | Owner decision |
| SR-09 | Low | Delegations are deal-wide and irrevocable | Owner decision |
| SR-10 | Info | Dead/transient milestone states can mislead indexers | Note |
| SR-11 | Med | POST /sync unauthenticated → RPC-amplification DoS | **Fixed** |
| SR-12 | Med | Metadata fetch had no timeout/size cap (latent SSRF/DoS) | **Fixed** (+ SSRF allowlist for owner) |
| SR-13 | Low | Unbounded `milestoneCount` loop in indexer | **Fixed** |
| SR-14 | Low | No rate-limit / CORS / pagination on read API routes | Owner decision |
| SR-15 | Low | Metadata hash is not canonical (false-degrade only) | Note / document |
| SR-16 | Info | Sync cursor guards sound; lying-RPC blast radius bounded | Positive |
| SR-17 | Info | Secrets handling and SQL parameterization clean | Positive |

---

## Contract findings

### SR-01 — High — Funded milestone with no submission has no refund/timeout path — **FIXED**
`contracts/src/MilestoneEscrow.sol:120-140` (fund), `:173-181` (submit gate),
`:284-311` (cancel), `:223-230` (dispute gate).

**Exploit.** Buyer calls `fundMilestone` / `fundAllMilestones`; the milestone
becomes `Funded` and USDC moves into the escrow. The seller then never calls
`submitMilestone`. Every value-moving exit requires `status == Submitted`:
`approveMilestone` (`:199`), `claimAfterReviewWindow` (`:215`), `openDispute`
(`:230`). The only buyer escape, `cancelUnfundedMilestones`, *reverts* the moment
a milestone in range is `Funded` (`:293-298`). There is no `fundedAt` timestamp,
no funding deadline, and no buyer-initiated refund from `Funded`.

**Impact.** Deposited USDC is locked permanently by seller inaction — no party,
arbiter, or owner can recover it. The product spec's own "Failure Modes" section
handles "buyer never approves" (seller timeout-claim) and "arbiter disappears"
(explicit MVP trust assumption) but never anticipates "seller never submits."
This asymmetry is a genuine gap, not a documented design choice.

**Fix applied.** `fundedAt` is stored when a milestone enters `Funded` (and
restarted when a pre-funded milestone becomes the actionable one, so a long
prior milestone cannot pre-expire the seller's window). A buyer-callable
`reclaimUnsubmittedMilestone(milestoneId)` refunds the milestone in full (no
fee — no work was delivered) once
`block.timestamp > fundedAt + submissionTimeoutSeconds` with the milestone
still `Funded`. `submissionTimeoutSeconds` is an immutable constructor
parameter (must be non-zero), so the buyer can never reclaim immediately and
rug a seller mid-work. Regression suite: `MilestoneEscrow.Reclaim.t.sol`.

### SR-02 — High — USDC blacklist/pause bricks atomic multi-recipient payouts — **FIXED**
`contracts/src/MilestoneEscrow.sol:533-554` (`_payoutMilestone`), `:241-282`
(`resolveDispute`).

**Exploit.** Both functions push USDC to multiple recipients in one transaction.
USDC (Base) is a Circle-controlled upgradeable proxy with an address blacklist
and a global pause. SafeERC20 reverts on any failed transfer, so if **any one**
recipient — seller, buyer, or `feeRecipient` — is blacklisted (or USDC is
paused), the entire payout reverts and cannot succeed by any path:
- `_payoutMilestone`: a frozen seller or `feeRecipient` makes the milestone
  unpayable; `approveMilestone` and `claimAfterReviewWindow` both route here.
- `resolveDispute`: a seller who gets themselves frozen blocks every resolution
  with `sellerNetAmount > 0`; a frozen `feeRecipient` blocks every resolution
  with a non-zero fee — so the arbiter's "always able to finalize" guarantee the
  spec relies on is defeated, and the buyer's bundled refund is collateral.

Because `feeRecipient` is a single immutable address shared by every escrow
(`EscrowFactory.sol:38,49`), one blacklist event on it freezes settlements
**protocol-wide**, not per-deal.

**Impact.** Permanent fund lock under a realistic external trigger; no rescue
function exists.

**Fix applied (pull payments).** All value exits (`_payoutMilestone`,
`resolveDispute`, `reclaimUnsubmittedMilestone`) now credit
`pendingWithdrawals[recipient]` (emitting `PayoutCredited`) instead of pushing
tokens; each recipient withdraws their own balance via a new `nonReentrant`
`withdraw()` (emitting `Withdrawn`). A blacklisted/paused recipient's failed
transfer only reverts *their own* `withdraw()` and leaves their credit intact
for retry — it can never block the counterparty's award or the protocol fee,
and a frozen `feeRecipient` no longer freezes settlements protocol-wide.
`withdraw()` pays strictly `msg.sender` (no `withdrawTo`), so the escrow cannot
be used to route around a blacklist. Settlement actions (approve, claim,
resolve, reclaim) now contain no token transfers at all and therefore cannot be
bricked by token-side reverts. Residual (accepted): a recipient blacklisted
*forever* leaves their own credit parked in the escrow — unavoidable without a
rescue authority, which would contradict the non-custodial claim. Regression
suite: `MilestoneEscrow.PullPayments.t.sol` (blacklisted-seller dispute split,
blacklisted feeRecipient isolation, credit accumulation, double-withdraw).

### SR-03 — Med (spec-acknowledged) — Unresponsive arbiter freezes the escrow
`contracts/src/MilestoneEscrow.sol:223-282`, guards at `:123,145,175,201,217`.

**Exploit.** Once `openDispute` sets `activeDisputeMilestoneId`, the only exit is
`resolveDispute` (arbiter-only). A passive/unreachable/colluding arbiter never
resolves; meanwhile `activeDisputeMilestoneId != max` blocks funding, submission,
approval, and claims on **all** milestones, freezing the whole deal.

**Impact.** Single point of failure → permanent lock of the disputed milestone
and the rest of the deal. The spec ("Arbiter disappears") explicitly accepts this
as an MVP trust assumption, so this is a documented limitation rather than a
surprise — listed so the owner can prioritize a v1 fix.

**Recommended fix.** Arbiter-resolution deadline with a default fallback (e.g.
after a timeout, allow a full buyer refund or a buyer/seller-agreed split to
close a stuck dispute).

### SR-04 — Med — Escrow constructor is not factory-restricted
`contracts/src/MilestoneEscrow.sol:71-86`, `EscrowFactory.sol:83,110`.

**Exploit.** `MilestoneEscrow` has a public constructor and no factory/deployer
check. Anyone can deploy one directly with an arbitrary `DealConfig` (including
arbitrary `protocolFeeBps`, `feeRecipient`, identical parties, zero metadata),
bypassing all factory validation (`_validateCoreInputs`, fee bound, pause gate).

**Impact.** A hand-rolled escrow can violate every factory invariant. **Mitigated
in practice:** the backend only ever discovers/indexes escrows emitted by the
canonical factory's `EscrowCreated` (verified in `indexer.ts` `discoverLogs`), so
a directly-deployed escrow is invisible to the product; the residual risk is a
user manually funding an unverified escrow address (phishing). Not raised to High
because provenance is already gated off-chain.

**Recommended fix (owner decision).** Re-validate core inputs (distinct non-zero
parties, non-zero amounts/windows/metadata) in the escrow constructor as
defense-in-depth, and document that only factory-created escrows are canonical.
Not auto-applied because the foundry suite constructs escrows directly and a
naive constructor revert could mask intended test configs; this needs a deliberate
pass.

### SR-05 — Low — CEI: accounting written after transfers — **FIXED**
`contracts/src/MilestoneEscrow.sol` `_payoutMilestone`.

`totalReleasedToSeller`/`totalFeesCollected` were incremented *after* the token
transfers while status was finalized before. Safe today (USDC has no transfer
callback) but a CEI violation and fragile against a future hook-bearing token.

**Fix applied.** Moved both `+=` updates above the transfers (effects before
interactions). Pure improvement, no behavior change. Covered by
`testPayoutAccountingMatchesTransfersUnderCEIOrdering`.

### SR-06 — Info — No reentrancy guard — **FIXED**
`contracts/src/MilestoneEscrow.sol`.

The contract was safe only because the fixed token performs no callback — an
undocumented, unenforced assumption. A USDC proxy upgrade adding hooks would
turn SR-05's ordering into a live cross-milestone reentrancy.

**Fix applied.** Inherit OZ `ReentrancyGuard`; `nonReentrant` on `fundMilestone`,
`fundAllMilestones`, `approveMilestone`, `claimAfterReviewWindow`,
`resolveDispute`. Documented the non-callback-token invariant in NatSpec.
Regression test `testReentrantTokenCannotReenterDuringPayout` proves a hostile
token re-entering `fundMilestone` during a payout transfer is blocked (a reentry
the status/sequence guards alone would *not* stop).

### SR-07 — Med — Either party can unilaterally cancel remaining unfunded milestones — **FIXED**
`contracts/src/MilestoneEscrow.sol:284-311`, auth at `:469-477`.

`cancelUnfundedMilestones` is authorized for **buyer or seller**. After an early
milestone is paid out, either side can unilaterally cancel all remaining
`PendingFunding` milestones and force `dealStatus = Cancelled`, ending the deal
without counterparty consent. It correctly refuses `Funded/Submitted/Disputed`,
so it cannot strip funded value — but it is a unilateral deal-termination lever.

**Fix applied.** Cancel is restricted to the buyer (and buyer-delegated
authority); `Cancel` was removed from the seller's delegable permission set.
Cancel only ever touches `PendingFunding` milestones — the buyer's own
un-committed funds — so it is properly a buyer prerogative.

### SR-08 — Low — Fee rounds to zero for sub-threshold milestones
`contracts/src/MilestoneEscrow.sol:534`, `:256`.

`feeAmount = amount * bps / 10000` truncates. With 6-decimal USDC at 50–100 bps,
milestones below ~100–200 base units (sub-cent) pay zero fee; a deal split into
many tiny milestones evades fees. Rounding is otherwise correct (`seller + fee ==
amount`, no dust stranded; buyer refunds correctly untaxed). The factory only
checks `amount != 0` (`EscrowFactory.sol:140`).

**Recommended fix (owner decision).** Enforce a minimum milestone amount in
factory validation, or accept the documented sub-cent leakage.

### SR-09 — Low — Delegations are deal-wide and irrevocable
`contracts/src/MilestoneEscrow.sol:417` (`_requireAction` ignores `milestoneId`),
no revocation setter anywhere.

A widened-authority delegation grants a permission for the entire deal lifetime
with no per-milestone scoping and no way to revoke a compromised delegate key.
A leaked buyer-`Approve` delegate could approve-and-release every remaining
milestone. Verified safe against privilege *escalation* (bitmask math is correct;
Observer/self/duplicate delegation all rejected) — this is a least-privilege gap,
not an escalation.

**Recommended fix (owner decision).** Add a delegator-gated revoke/`setActive`,
and optionally per-milestone delegation scope.

### SR-10 — Info — Dead/transient states can mislead indexers
`contracts/src/MilestackTypes.sol` (`Claimable`, `Resolved` never assigned;
`Approved` is transient within `approveMilestone`). `claimAfterReviewWindow`
routes straight to `PaidOut`. Off-chain consumers keyed on the spec's named
states may mislabel; harmless to funds. Recommend pruning unused states or
documenting the actual reachable set.

---

## Backend findings

### SR-11 — Med — POST /sync was unauthenticated — **FIXED**
`backend/src/index.ts` (`/sync` route).

`POST /sync` forced a full re-index (getBlockNumber + getLogs over factory + every
escrow + full projection rebuild) with no auth or rate limit, amplifying anonymous
requests into heavy upstream RPC load.

**Fix applied.** Optional bearer-token auth: when `SYNC_AUTH_TOKEN` is set,
`/sync` requires `Authorization: Bearer <token>` (or `x-sync-token`) and returns
401 otherwise; unset leaves it open for local/dev. Tests: `POST /sync enforces
SYNC_AUTH_TOKEN when configured`, `POST /sync stays open when SYNC_AUTH_TOKEN is
unset`. **Operator action:** set `SYNC_AUTH_TOKEN` in any non-localhost deploy.

### SR-12 — Med — Metadata fetch had no timeout or size cap — **FIXED**
`backend/src/metadata.ts` (`loadMetadataPayload` remote branch).

The remote-URL branch did an unbounded `fetch` inside a sync; a slow-loris or
multi-GB response would stall or OOM the indexer. Latent today (manifest uses the
local-path branch) but a hazard the moment remote metadata is enabled.

**Fix applied.** `AbortSignal.timeout(10s)`, reject when declared
`content-length` or actual body exceed `MAX_METADATA_BYTES` (1 MB). Tests:
`rejects oversized remote payloads`, `rejects oversized declared content-length`.
**Owner decision before enabling remote metadata:** add an SSRF host-allowlist
(block internal IPs) — not implemented because no remote metadata source exists
yet.

### SR-13 — Low — Unbounded `milestoneCount` loop — **FIXED**
`backend/src/indexer.ts` (`applyEscrowCreatedEvent`).

`EscrowCreated.milestoneCount` drove a placeholder-creation loop with no upper
bound; a buggy/crafted event could exhaust indexer memory.

**Fix applied.** Clamp to `MAX_MILESTONES_PER_ESCROW = 256`. Real per-milestone
state still arrives from escrow logs. Test: `syncIndexer clamps a maliciously
large milestoneCount on EscrowCreated`.

### SR-14 — Low — No rate-limit / CORS / pagination on read routes
`backend/src/index.ts` (`/discover`, `/escrows/:addr/*`).

No `express-rate-limit`, CORS policy, body-size limit, or pagination. `/discover`
and `/timeline` do O(escrows)/O(events) work and grow unbounded with usage.
**Recommended (owner decision):** add rate limiting, an explicit CORS policy, and
`LIMIT`/pagination. Not auto-applied (broad middleware scope-creep); the worst
amplification vector (`/sync`) is closed by SR-11.

### SR-15 — Low — Metadata hash is not canonical
`backend/src/metadata.ts` (`hashJson = keccak256(stringToHex(JSON.stringify(...)))`).

`JSON.stringify` is order/whitespace-sensitive, so a semantically identical
payload with reordered keys verifies as `mismatched`. This only ever
**over-degrades** (labels a deal mismatched) — it can never forge a `verified`
row, so chain truth is never corrupted. **Recommended:** hash a canonicalized
(sorted-key) form on both producer and verifier, or document the canonical-JSON
requirement.

### SR-16 — Info (positive) — Sync cursor guards are sound
`backend/src/db.ts` (`repairSyncCursor`), `backend/src/indexer.ts` (head-regression
guard + `persistSuccessfulOutcome` floor). A lying/lagging RPC cannot rewind the
cursor to skip indexed events or spoof freshness forward; worst case is a stale
read-model, correctly surfaced as degraded. No custody or signing at risk.

### SR-17 — Info (positive) — Secrets and SQL handling clean
`.env.staging-base-sepolia` is gitignored (`.env.*`) and untracked; key-material
grep over tracked source is clean (only `node_modules` docstrings).
`generate-staging-actors.sh` and `seed-staging-journeys.ts` emit only
addresses/tx hashes, never private keys; `with-staging-env.sh` sources without
echoing. All SQL in `repository.ts`/`db.ts` is parameterized (including dynamic
`IN (...)` placeholder counts) — no injection. The staging deployer key signs no
production transactions and is testnet-only.

---

## What was fixed in this pass

- **Contracts** (`MilestoneEscrow.sol`): SR-05 (CEI reorder), SR-06
  (`ReentrancyGuard` + documented token invariant) with a reentrancy + accounting
  regression suite; SR-01 (buyer `reclaimUnsubmittedMilestone` after the
  submission timeout); SR-07 (cancel restricted to buyer); SR-02 (pull-payment
  model: `pendingWithdrawals` + `withdraw()`, no token transfers in settlement
  actions). Contract fixes are source-only and apply at the next owner-approved
  deploy — the live Base Sepolia factory is unchanged.
- **Backend**: SR-11 (`/sync` bearer-token auth), SR-12 (metadata fetch
  timeout + size cap), SR-13 (`milestoneCount` clamp), each with tests. All 94
  backend tests pass. Staging gates remain green.

## What needs owner decision before mainnet

Ranked (SR-01 and SR-02 have since been fixed in source — see their entries;
they apply at the next owner-approved deploy):
1. **SR-03** (Med) — arbiter-resolution timeout fallback (spec-acknowledged).
2. **SR-04** (Med) — constructor re-validation / documented factory provenance.
3. **SR-08 / SR-09 / SR-14 / SR-15** (Low) — min milestone amount, delegation
   revocation, read-route rate-limit/CORS/pagination, canonical metadata hashing.

These are design-level and were deliberately **not** guessed. (SR-07,
cancellation policy, was resolved as buyer-only and is fixed in source.)
