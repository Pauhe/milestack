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
  constructor config vs manifest) → backend fresh start → fresh/healthy health
  contract → kill + index-DB wipe → rebuild from Base Sepolia logs → fresh/healthy again.
- `verify-staging-s03-operability.sh`: runs the recovery gate, validates the
  artifact contract, applies fail-closed abort thresholds (freshness=fresh,
  degraded=false, status=healthy, lag 0, ≤1 non-fresh snapshot — the
  during-recovery one), and proves the web frontend serves with
  `NEXT_PUBLIC_CHAIN_ID=84532` + `NEXT_PUBLIC_DEPLOYMENT_ENV=staging-base-sepolia`.

Deal-journey + browser-evidence gates return once closed-alpha test deals are
seeded (requires testnet USDC and funded actor wallets).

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
cd web && NEXT_PUBLIC_DEPLOYMENT_ENV=staging-base-sepolia NEXT_PUBLIC_CHAIN_ID=84532 \
  NEXT_PUBLIC_BACKEND_URL=http://127.0.0.1:4200 PORT=3200 npm run dev
```

## Known limitations / follow-ups

- **BaseScan verification needs an API key.** `forge verify-contract --verifier etherscan`
  against `sepolia.basescan.org` requires a (free) Etherscan API key; none is configured.
  Sourcify verification is keyless and attempted instead.
- **getLogs range headroom.** A fresh index rebuild scans from the deploy block.
  On publicnode the cap is 50k blocks (~27h of Base Sepolia). After that window a
  full DB-wipe recovery needs either chunked `getLogs` in `discoverLogs()` (todo)
  or a paid RPC.
- **Closed alpha still needs:** testnet USDC on actor wallets, seeded test deals,
  and the deal-journey/browser gates re-enabled against them.
