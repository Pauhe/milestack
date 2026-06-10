# Staging Deploy Prep — Base Sepolia

Prepared 2026-06-10. Everything below is ready to run once the deployer address is funded.

## Deployer (STAGING ONLY — never reuse for mainnet)

| Item | Value |
|---|---|
| Address | `0x3E4F13A67243ead09652C9D9f803b5FdC54ca097` |
| Key location | `.env.staging-base-sepolia` (repo root, gitignored via `.env.*`, verified with `git check-ignore`) |
| Funding | Base Sepolia ETH via Coinbase CDP faucet; testnet USDC via faucet.circle.com |
| Gas needed for deploy | ~0.000053 ETH (from dry-run simulation) |

## Chosen configuration

| Variable | Value | Source / rationale |
|---|---|---|
| `DEPLOY_ENVIRONMENT` | `staging-base-sepolia` | New environment registered in backend + web manifest registries |
| `CHAIN_ID` | `84532` | Base Sepolia |
| `CHAIN_NAME` | `base-sepolia` | matches viem/wagmi `baseSepolia` |
| `RPC_URL` | `https://base-sepolia-rpc.publicnode.com` | `eth_getLogs` range cap 50k blocks vs `sepolia.base.org` 2k and drpc 10k (all tested 2026-06-10). The indexer scans from the factory deploy block; 50k blocks ≈ 27h headroom for full-rescan recovery. Fallback: `https://sepolia.base.org` |
| `USDC_ADDRESS` | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | Circle developer docs (developers.circle.com/stablecoins/usdc-contract-addresses), cross-checked on-chain: `symbol()` = USDC, `decimals()` = 6 |
| `FEE_RECIPIENT` | `0x3E4F13A67243ead09652C9D9f803b5FdC54ca097` | staging deployer address per deploy brief |
| `PROTOCOL_FEE_BPS` | `100` (1.0%) | PRODUCT_SPEC.md "0.5% to 1.0% fee on released milestone funds"; 100 bps matches the local and rehearsal manifests |
| `DEFAULT_REVIEW_WINDOW_SECONDS` | `432000` (5 days) | PRODUCT_SPEC.md "The default review window for MVP should be 5 days" |
| `METADATA_VISIBILITY` | `public` | MVP requirement enforced by manifest validation |
| Backend port | `4200` | avoids rehearsal (4100) and dev defaults |
| Web port | `3200` | avoids rehearsal (3000) |

## Code changes made during prep

- `deployments/staging-base-sepolia/manifest.json` — pre-deploy template (placeholder factory address); overwritten by the deploy script.
- `backend/src/config.ts`, `web/src/lib/deployment-manifest.ts` — registered `staging-base-sepolia`.
- `backend/src/index.ts` — seeds the indexer sync cursor from `manifest.deployedAt.blockNumber` on a fresh DB. Without this the first sync issues `eth_getLogs` from block 0, which every tested public Base Sepolia RPC rejects.
- `scripts/deploy-factory-and-write-manifest.sh` — honors `RPC_URL`, records the real deploy block number in the manifest (was hardcoded 0), writes the `frontend` manifest key.
- `scripts/with-staging-env.sh` — loads `.env.staging-base-sepolia` and execs a command (keeps secrets out of shell history/logs).
- `scripts/verify-staging-s02-recovery.sh` / `verify-staging-s03-operability.sh` — staging ports of the rehearsal gates (see below).
- Tests updated: `backend/src/config.test.ts` and `web/src/lib/deployment-manifest.test.ts` used `staging-base-sepolia` as their "unsupported env" fixture; switched to `production-base-mainnet`. Backend 84/84 and web 209/209 pass.

## Staging gate scope (what was ported, what was not)

The rehearsal gates' journey baseline (`verify-s01-rehearsal.sh` → `rehearse-journeys.ts`)
deploys a mock mintable USDC and transacts from anvil's well-known funded keys.
That is not executable on a live testnet, so the staging gates substitute:

- `verify-staging-s02-recovery.sh`: on-chain factory truth (chain-id, bytecode,
  constructor config vs manifest) → backend fresh start → settled health
  contract → kill + index-DB wipe → rebuild from Base Sepolia logs → settled
  again → seeded journey timelines replayed from chain truth.
- `verify-staging-s03-operability.sh`: runs the recovery gate, validates the
  artifact contract, applies fail-closed abort thresholds (settled health, lag 0),
  validates the journey execution artifact (on-chain tx evidence for all three
  paths), proves the web frontend serves with `NEXT_PUBLIC_CHAIN_ID=84532` +
  `NEXT_PUBLIC_DEPLOYMENT_ENV=staging-base-sepolia`, and runs the
  happy/timeout/dispute browser specs with screenshot gating.

The journey and browser phases self-skip (recorded in the phase log) when
`seeded-journeys.json` does not exist yet.

## Launch sequence (run after the deployer has ETH)

```bash
# 1. Deploy factory + write manifest (writes deployments/staging-base-sepolia/manifest.json)
scripts/with-staging-env.sh scripts/deploy-factory-and-write-manifest.sh

# 2. Verify on BaseScan (needs ETHERSCAN_API_KEY; Sourcify works keyless)
scripts/with-staging-env.sh bash -c 'cd contracts && forge verify-contract \
  --rpc-url "$RPC_URL" --verifier sourcify \
  "$(node -p "require(\"../deployments/staging-base-sepolia/manifest.json\").contracts.escrowFactory.address")" \
  src/EscrowFactory.sol:EscrowFactory'

# 3. Run the staging operability gate (manages backend+web lifecycles itself)
scripts/with-staging-env.sh scripts/verify-staging-s03-operability.sh

# 4. Stand up staging services for manual use
cd backend && DEPLOYMENT_ENV=staging-base-sepolia \
  RPC_URL=https://base-sepolia-rpc.publicnode.com PORT=4200 npm run dev
# Web runs a launch-representative production build (next build && next start),
# NOT next dev. The launcher bakes the staging chain config and the demo escrow
# (the seeded dispute deal) into the build — NEXT_PUBLIC_* are inlined at build.
scripts/staging-web.sh serve     # builds first if .next is missing; serves on :3200
```

### Demo route

The landing "Open demo deal" and the nav Deal/Milestone/Dispute links point at
`/deals/demo-deal`, which resolves to `NEXT_PUBLIC_DEFAULT_ESCROW_ADDRESS`.
`scripts/staging-web.sh` sets it to the seeded **dispute** deal so the overview,
milestone, and dispute screens all render real end-to-end data (the dispute deal
carries the full created→funded→submitted→disputed→resolved lifecycle).
Override with `STAGING_DEMO_ESCROW=0x...`. Re-run `scripts/staging-web.sh build`
after reseeding so the new address is baked in.

## Closed alpha (seeded 2026-06-10)

Actor wallets (keys appended to `.env.staging-base-sepolia` by
`scripts/generate-staging-actors.sh`; TESTNET ONLY):

| Role | Address |
|---|---|
| Buyer | `0xB74d068B380a3515f1b6E6Faf9A9419b39c3626d` (funded with USDC) |
| Seller | `0x5540bF12e0636be057E6Bf311e6c4855861B1e48` |
| Arbiter | `0x77723f8a0AaE4Df2c6AB854d80d01eA8765e5793` |

Seeded deals (`scripts/seed-staging-journeys.ts`, evidence in
`seeded-journeys.json` + gitignored `journey-verification.json`):

| Journey | Escrow | Outcome |
|---|---|---|
| happy | `0x6B04875773118C737B99f77Ce05aAa0c1Fff4D8B` | submit → approve, payout `buyer_approved` |
| timeout | `0x4DB3F2A6D0431627f5e5A8F348Cf198eB3e53A18` | 120s review window expired on-chain, claim `seller_timeout_or_unresolved` |
| dispute | `0xeEC5DC388Fc9Bbc7d8aF8291E341e61F9A554615` | dispute → arbiter split 40/60, resolved |

Re-seed fresh deals any time with:
`cd backend && ../scripts/with-staging-env.sh node --import tsx ../scripts/seed-staging-journeys.ts`

### Staging health policy ("settled")

The indexer populates the metadata cache during live syncs (fetching the
manifest's `frontend.defaultDealMetadataPath` payload and verifying it against
each escrow's on-chain hash), so the expected steady state is strict
`fresh`/`healthy` even with indexed escrows. A clean hash mismatch (payload
loads but doesn't match the deal hash) is recorded as deal ambiguity, not
infrastructure degradation. The gates accept exactly two states and fail
closed on everything else:

1. `fresh` / `healthy` / not degraded (expected), or
2. `stale` with `lagBlocks=0` and `lastError` matching `metadata verification
   degraded` — a transient metadata fetch failure; failed fetches retry on the
   next sync.

## Known limitations / follow-ups

- **BaseScan verification needs an API key.** `forge verify-contract --verifier etherscan`
  against `sepolia.basescan.org` requires a (free) Etherscan API key; none is configured.
  Sourcify verification succeeded keyless (exact_match, creation + runtime).
- **getLogs range headroom.** A fresh index rebuild scans from the deploy block.
  On publicnode the cap is 50k blocks (~27h of Base Sepolia). After that window a
  full DB-wipe recovery needs either chunked `getLogs` in `discoverLogs()` (todo)
  or a paid RPC.
- **Public RPC head regression.** publicnode's load balancer was repeatedly
  observed serving a syncing node that reported chain head 1, which can poison
  the persisted sync cursor through old-code processes sharing the index DB
  (this dev box runs concurrent sessions as different OS users). Three layers
  of defense: a regression guard rejects lagging heads during sync, the cursor
  write is floored in `persistSuccessfulOutcome`, and startup self-repairs any
  cursor below the manifest deploy block (`repairSyncCursor` — validated live
  against a poisoned DB). No manual recovery needed.
