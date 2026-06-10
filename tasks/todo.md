# Post-clear resume — 2026-06-10

Hard gate: testnet + code only, NO mainnet, no outward action. Atomic commits.

- [x] SR-02: pull-payment model in MilestoneEscrow (pendingWithdrawals + withdraw()),
      so one blacklisted/paused USDC recipient can't freeze the others. Tests.
      Committed 63e4e39. Bonus: fixed inert invariant handler + pull-aware invariants.
- [x] Indexer SQLite -> Postgres migration. Dual-driver via DATABASE_URL; verified
      against local timescaledb-pg16 container (shared Timescale is internal-only
      per infra brief — cutover documented as operator step needing approved DB
      user). Committed 7485eac. 94/94 sqlite, 92+2skip postgres, tsc clean.
- [x] Re-run FULL staging gate (s03 chains s02 + journeys + browser evidence):
      PASS on Postgres driver AND on SQLite default. (One transient browser-spec
      failure on the first Postgres run — stale keep-alive SSR fetch right after
      the gate's backend restart; not reproducible.)
- [x] Final report: docs/hardening-report-2026-06-10.md.

## Review
All three resume items done; hard gate honored (testnet + code only, no mainnet,
shared Timescale untouched — internal-only per infra brief, cutover documented
as an operator step). Commits: 63e4e39 (SR-02 pull payments + invariant-handler
fix), 7485eac (dual-driver Postgres migration), plus report/evidence commit.
Notable extra: the foundry invariant suite had been running against a dead
system (prank consumed by a staticcall in argument position) — fixed and
invariants redefined for pull semantics. Open: SR-03/04/08/09/14/15 owner
decisions, shared-Timescale provisioning, staging redeploy for the new
contract surface, and a web withdraw/claim UX (new product flow).
