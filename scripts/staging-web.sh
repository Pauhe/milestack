#!/usr/bin/env bash
# Launch-representative staging web: production build + start (not `next dev`).
# Bakes the staging chain config and the demo escrow address into the build —
# NEXT_PUBLIC_* vars are inlined at build time, so the demo route must be set here.
#
# Usage:
#   scripts/staging-web.sh build   # produce the production build
#   scripts/staging-web.sh serve   # start next start (builds first if needed)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_ENVIRONMENT="${DEPLOY_ENVIRONMENT:-staging-base-sepolia}"
SEED_FILE="${ROOT_DIR}/deployments/${DEPLOY_ENVIRONMENT}/seeded-journeys.json"

# Demo route points at the seeded dispute deal — its full lifecycle
# (created → funded → submitted → disputed → resolved) gives the overview,
# milestone, and dispute screens real data. Override with STAGING_DEMO_ESCROW.
demo_escrow="${STAGING_DEMO_ESCROW:-}"
if [[ -z "${demo_escrow}" && -f "${SEED_FILE}" ]]; then
  demo_escrow="$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['journeys']['disputePath']['escrowAddress'])" "${SEED_FILE}" 2>/dev/null || true)"
fi

export NEXT_PUBLIC_DEPLOYMENT_ENV="${DEPLOY_ENVIRONMENT}"
export NEXT_PUBLIC_CHAIN_ID="${CHAIN_ID:-84532}"
export NEXT_PUBLIC_BACKEND_URL="${BACKEND_URL:-http://127.0.0.1:4200}"
export PORT="${STAGING_WEB_PORT:-3200}"
if [[ -n "${demo_escrow}" ]]; then
  export NEXT_PUBLIC_DEFAULT_ESCROW_ADDRESS="${demo_escrow}"
fi

cmd="${1:-serve}"
cd "${ROOT_DIR}/web"

case "${cmd}" in
  build)
    printf '[staging-web] build env=%s chain=%s demo=%s\n' "${NEXT_PUBLIC_DEPLOYMENT_ENV}" "${NEXT_PUBLIC_CHAIN_ID}" "${demo_escrow:-<unset>}"
    exec npm run build
    ;;
  serve)
    if [[ ! -d .next ]]; then
      printf '[staging-web] no build found; building first\n'
      npm run build
    fi
    printf '[staging-web] serve port=%s demo=%s\n' "${PORT}" "${demo_escrow:-<unset>}"
    exec npm run start -- --port "${PORT}"
    ;;
  *)
    printf 'usage: staging-web.sh [build|serve]\n' >&2
    exit 1
    ;;
esac
