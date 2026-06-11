#!/usr/bin/env bash
# Staging port of verify-s02-recovery.sh for live testnets (Base Sepolia).
#
# Differences from the rehearsal-local variant:
# - No journey rehearsal baseline: rehearse-journeys.ts deploys a mock USDC and
#   spends from anvil's well-known keys, which is impossible on a public testnet.
#   Chain truth is asserted directly against the deployed factory instead.
# - Recovery is proven by wiping the index DB and rebuilding it from testnet
#   logs (manifest deployedAt.blockNumber seeds the scan cursor).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

DEPLOY_ENVIRONMENT="${DEPLOY_ENVIRONMENT:-staging-base-sepolia}"
RPC_URL="${RPC_URL:-https://base-sepolia-rpc.publicnode.com}"
BACKEND_PORT="${STAGING_BACKEND_PORT:-4200}"
BACKEND_URL="${BACKEND_URL:-http://127.0.0.1:${BACKEND_PORT}}"
# Scratch dir for logs/health snapshots. Overridable so the gate is re-runnable
# by a different OS user (the prior run's /tmp files are owned by that user).
STAGING_TMP_DIR="${STAGING_TMP_DIR:-/tmp}"
BACKEND_LOG_PATH="${STAGING_BACKEND_LOG_PATH:-${STAGING_TMP_DIR}/milestack-staging-backend.log}"
MANIFEST_PATH="${ROOT_DIR}/deployments/${DEPLOY_ENVIRONMENT}/manifest.json"
RECOVERY_RESULT_PATH="${STAGING_RECOVERY_RESULT_PATH:-deployments/${DEPLOY_ENVIRONMENT}/recovery-verification.json}"
FRESH_TIMEOUT_SECONDS="${STAGING_FRESH_TIMEOUT_SECONDS:-180}"
FRESH_POLL_INTERVAL_SECONDS="${STAGING_FRESH_POLL_INTERVAL_SECONDS:-3}"

BEFORE_HEALTH_FILE="${STAGING_TMP_DIR}/milestack-staging-s02-before-health.json"
DURING_HEALTH_FILE="${STAGING_TMP_DIR}/milestack-staging-s02-during-health.json"
AFTER_HEALTH_FILE="${STAGING_TMP_DIR}/milestack-staging-s02-after-health.json"

PHASE_LOG=()
PHASE_FAILED=""
PHASE_FAILURE_REASON=""
PHASE_START_TS=""

log() {
  printf '[verify-staging-s02] %s\n' "$1"
}

# Driver-aware index DB wipe: when DATABASE_URL points at Postgres the wipe runs
# through the backend db module; otherwise the local SQLite files are removed.
wipe_index_db() {
  if [[ -n "${DATABASE_URL:-}" ]]; then
    (cd "${ROOT_DIR}/backend" && npx tsx scripts/wipe-index-db.ts)
  else
    rm -f "${ROOT_DIR}/backend/data/milestack.sqlite" "${ROOT_DIR}/backend/data/milestack.sqlite-wal" "${ROOT_DIR}/backend/data/milestack.sqlite-shm"
  fi
}

json_escape() {
  local value="$1"
  python3 - "$value" <<'PY'
import json, sys
print(json.dumps(sys.argv[1]))
PY
}

phase_begin() {
  local phase="$1"
  PHASE_START_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  log "phase=${phase} status=running"
}

phase_end() {
  local phase="$1"
  local status="$2"
  local detail="$3"
  local ended_at
  ended_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local entry
  entry="{\"phase\":$(json_escape "$phase"),\"status\":$(json_escape "$status"),\"detail\":$(json_escape "$detail"),\"startedAt\":$(json_escape "$PHASE_START_TS"),\"endedAt\":$(json_escape "$ended_at")}"
  PHASE_LOG+=("$entry")
  log "phase=${phase} status=${status} detail=${detail}"
  if [[ "$status" == "failed" ]]; then
    PHASE_FAILED="$phase"
    PHASE_FAILURE_REASON="$detail"
  fi
}

# Persistent owner-facing staging services (systemd user units) must be out of
# the way while the gate owns :3200/:4200; the cleanup trap brings them back.
# Only the top-level gate suspends/resumes (s03 chains s02 — the env guard
# stops the child from resuming services mid-run).
SERVICES_HELPER="${ROOT_DIR}/scripts/staging-services.sh"
GATE_OWNS_SERVICES=0
if [[ -z "${MILESTACK_GATE_SERVICES_SUSPENDED:-}" && -x "${SERVICES_HELPER}" ]]; then
  "${SERVICES_HELPER}" gate-suspend || true
  GATE_OWNS_SERVICES=1
  export MILESTACK_GATE_SERVICES_SUSPENDED=1
fi

cleanup() {
  if [[ -n "${MANAGED_BACKEND_PID:-}" ]]; then
    kill "${MANAGED_BACKEND_PID}" >/dev/null 2>&1 || true
    pkill -P "${MANAGED_BACKEND_PID}" >/dev/null 2>&1 || true
  fi
  pkill -f "tsx src/index.ts" >/dev/null 2>&1 || true
  if [[ "${GATE_OWNS_SERVICES:-0}" == "1" ]]; then
    "${SERVICES_HELPER}" gate-resume || true
  fi
}

trap cleanup EXIT INT TERM

manifest_field() {
  python3 - "$MANIFEST_PATH" "$1" <<'PY'
import json, sys
manifest = json.load(open(sys.argv[1]))
node = manifest
for key in sys.argv[2].split("."):
    node = node[key]
print(node)
PY
}

wait_for_backend() {
  local attempts=120
  for ((i=1; i<=attempts; i++)); do
    if curl --fail --silent --show-error "${BACKEND_URL}/health" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.5
  done
  return 1
}

stop_backend_managed() {
  if [[ -n "${MANAGED_BACKEND_PID:-}" ]]; then
    pkill -P "${MANAGED_BACKEND_PID}" >/dev/null 2>&1 || true
    kill "${MANAGED_BACKEND_PID}" >/dev/null 2>&1 || true
    wait "${MANAGED_BACKEND_PID}" >/dev/null 2>&1 || true
    MANAGED_BACKEND_PID=""
  fi
  pkill -f "tsx src/index.ts" >/dev/null 2>&1 || true
  sleep 1
}

start_backend_managed() {
  local reset_db="${1:-0}"

  stop_backend_managed

  if [[ "${reset_db}" == "1" ]]; then
    wipe_index_db
  fi

  (
    cd "${ROOT_DIR}/backend"
    # The gate bursts health polls well past the SR-14 per-IP rate limit;
    # the managed backend is gate-local, so the limiter is off by default here.
    DEPLOYMENT_ENV="${DEPLOY_ENVIRONMENT}" \
    RPC_URL="${RPC_URL}" \
    PORT="${BACKEND_PORT}" \
    RATE_LIMIT_DISABLED="${RATE_LIMIT_DISABLED:-1}" \
    npm run dev
  ) >"${BACKEND_LOG_PATH}" 2>&1 &
  MANAGED_BACKEND_PID=$!

  if ! wait_for_backend; then
    return 1
  fi

  if ! kill -0 "${MANAGED_BACKEND_PID}" >/dev/null 2>&1; then
    return 1
  fi

  return 0
}

capture_health() {
  local out_file="$1"
  curl --fail --silent --show-error "${BACKEND_URL}/health" >"${out_file}"
}

assert_health_contract() {
  local json_path="$1"
  local phase_name="$2"
  python3 - "$json_path" "$phase_name" <<'PY'
import json
import sys

path = sys.argv[1]
phase = sys.argv[2]
with open(path, 'r', encoding='utf-8') as f:
    payload = json.load(f)

sync = payload.get('sync')
if not isinstance(sync, dict):
    raise SystemExit(f'{phase}: /health.sync missing')

required = ['freshness', 'degraded', 'phase', 'status', 'lagBlocks', 'lastError']
for key in required:
    if key not in sync:
        raise SystemExit(f'{phase}: /health.sync missing field {key}')

if sync['freshness'] not in ['fresh', 'stale', 'rebuilding', 'unavailable']:
    raise SystemExit(f"{phase}: unexpected freshness state {sync['freshness']}")

if not isinstance(sync['degraded'], bool):
    raise SystemExit(f'{phase}: degraded must be boolean')

if sync['freshness'] == 'fresh' and sync['degraded']:
    raise SystemExit(f'{phase}: fresh cannot be degraded=true')

if sync['freshness'] != 'fresh' and not sync['degraded']:
    raise SystemExit(f'{phase}: non-fresh freshness must be degraded=true')

print(f'[verify-staging-s02] health-contract=pass phase={phase} freshness={sync["freshness"]} status={sync["status"]}')
PY
}

# Settled = fresh/healthy (the expected state now that the indexer populates
# the metadata cache during sync), OR transiently stale from a metadata fetch
# failure ("metadata verification degraded") with chain truth still current
# (lagBlocks must be 0) — failed fetches retry on the next sync. Anything else
# is a gate failure.
wait_for_settled_health() {
  local out_file="$1"
  local deadline=$((SECONDS + FRESH_TIMEOUT_SECONDS))
  while ((SECONDS < deadline)); do
    if capture_health "${out_file}"; then
      if python3 - "$out_file" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1]))
sync = payload.get("sync") or {}
fresh_ok = (
    sync.get("freshness") == "fresh"
    and sync.get("degraded") is False
    and str(sync.get("status", "")).lower() == "healthy"
)
metadata_stale_ok = (
    sync.get("freshness") == "stale"
    and str(sync.get("status", "")).lower() == "stale"
    and str(sync.get("lagBlocks", "1")) == "0"
    and "metadata verification degraded" in str(sync.get("lastError") or "")
)
raise SystemExit(0 if (fresh_ok or metadata_stale_ok) else 1)
PY
      then
        return 0
      fi
    fi
    sleep "${FRESH_POLL_INTERVAL_SECONDS}"
  done
  return 1
}

build_recovery_artifact() {
  local run_started_at="$1"
  local run_completed_at="$2"

  local phase_json
  phase_json="[$(IFS=,; echo "${PHASE_LOG[*]}")]"

  python3 - <<PY
import json
from pathlib import Path

root = Path(${ROOT_DIR@Q})
recovery_path = root / ${RECOVERY_RESULT_PATH@Q}
before_file = Path(${BEFORE_HEALTH_FILE@Q})
during_file = Path(${DURING_HEALTH_FILE@Q})
after_file = Path(${AFTER_HEALTH_FILE@Q})
phase_log = json.loads(${phase_json@Q})

def read_json(path: Path):
    if not path.exists():
        return None
    return json.loads(path.read_text())

before = read_json(before_file)
during = read_json(during_file)
after = read_json(after_file)

payload = {
    "ok": ${PHASE_FAILED@Q} == "",
    "environment": ${DEPLOY_ENVIRONMENT@Q},
    "rpcUrl": ${RPC_URL@Q},
    "backendUrl": ${BACKEND_URL@Q},
    "runStartedAt": ${run_started_at@Q},
    "runCompletedAt": ${run_completed_at@Q},
    "failurePhase": ${PHASE_FAILED@Q} or None,
    "failureReason": ${PHASE_FAILURE_REASON@Q} or None,
    "healthSnapshots": {
        "beforeRestart": before,
        "duringRecovery": during,
        "afterRecovery": after,
    },
    "phases": phase_log,
    "portNotes": {
        "journeyBaseline": "Journeys are seeded on the live chain via scripts/seed-staging-journeys.ts; this gate replays their timelines after the index wipe instead of re-executing transactions.",
        "healthPolicy": "Settled health expects fresh/healthy (indexer populates the metadata cache during sync); stale with lagBlocks=0 is tolerated only as a transient metadata fetch failure that retries next sync.",
    },
}

recovery_path.parent.mkdir(parents=True, exist_ok=True)
recovery_path.write_text(json.dumps(payload, indent=2) + "\n")
print(f"[verify-staging-s02] artifact={recovery_path}")
PY
}

finish_failed() {
  local run_started_at="$1"
  local run_completed_at
  run_completed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  build_recovery_artifact "$run_started_at" "$run_completed_at"
  exit 1
}

log "environment=${DEPLOY_ENVIRONMENT} backend=${BACKEND_URL} rpc=${RPC_URL}"
run_started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

phase_begin "preflight-chain-truth"
FACTORY_ADDRESS="$(manifest_field contracts.escrowFactory.address)"
MANIFEST_CHAIN_ID="$(manifest_field chain.chainId)"
MANIFEST_USDC="$(manifest_field config.usdc)"
MANIFEST_FEE_RECIPIENT="$(manifest_field config.feeRecipient)"
MANIFEST_FEE_BPS="$(manifest_field config.protocolFeeBps)"
MANIFEST_DEPLOY_BLOCK="$(manifest_field deployedAt.blockNumber)"

if [[ "${FACTORY_ADDRESS,,}" == "0x1111111111111111111111111111111111111111" ]]; then
  phase_end "preflight-chain-truth" "failed" "manifest still contains placeholder factory address; deploy first"
  finish_failed "$run_started_at"
fi
if [[ "${MANIFEST_DEPLOY_BLOCK}" == "0" ]]; then
  phase_end "preflight-chain-truth" "failed" "manifest deployedAt.blockNumber is 0; indexer would scan from genesis which public RPCs reject"
  finish_failed "$run_started_at"
fi

ACTUAL_CHAIN_ID="$(cast chain-id --rpc-url "${RPC_URL}")"
if [[ "${ACTUAL_CHAIN_ID}" != "${MANIFEST_CHAIN_ID}" ]]; then
  phase_end "preflight-chain-truth" "failed" "rpc chain-id ${ACTUAL_CHAIN_ID} != manifest ${MANIFEST_CHAIN_ID}"
  finish_failed "$run_started_at"
fi

FACTORY_CODE="$(cast code "${FACTORY_ADDRESS}" --rpc-url "${RPC_URL}")"
if [[ "${FACTORY_CODE}" == "0x" || -z "${FACTORY_CODE}" ]]; then
  phase_end "preflight-chain-truth" "failed" "no bytecode at factory address ${FACTORY_ADDRESS}"
  finish_failed "$run_started_at"
fi

ONCHAIN_USDC="$(cast call "${FACTORY_ADDRESS}" "usdc()(address)" --rpc-url "${RPC_URL}")"
ONCHAIN_FEE_RECIPIENT="$(cast call "${FACTORY_ADDRESS}" "feeRecipient()(address)" --rpc-url "${RPC_URL}")"
ONCHAIN_FEE_BPS="$(cast call "${FACTORY_ADDRESS}" "protocolFeeBps()(uint16)" --rpc-url "${RPC_URL}")"

if [[ "${ONCHAIN_USDC,,}" != "${MANIFEST_USDC,,}" ]]; then
  phase_end "preflight-chain-truth" "failed" "on-chain usdc ${ONCHAIN_USDC} != manifest ${MANIFEST_USDC}"
  finish_failed "$run_started_at"
fi
if [[ "${ONCHAIN_FEE_RECIPIENT,,}" != "${MANIFEST_FEE_RECIPIENT,,}" ]]; then
  phase_end "preflight-chain-truth" "failed" "on-chain feeRecipient ${ONCHAIN_FEE_RECIPIENT} != manifest ${MANIFEST_FEE_RECIPIENT}"
  finish_failed "$run_started_at"
fi
if [[ "${ONCHAIN_FEE_BPS}" != "${MANIFEST_FEE_BPS}" ]]; then
  phase_end "preflight-chain-truth" "failed" "on-chain protocolFeeBps ${ONCHAIN_FEE_BPS} != manifest ${MANIFEST_FEE_BPS}"
  finish_failed "$run_started_at"
fi
phase_end "preflight-chain-truth" "complete" "chain-id, factory bytecode, and constructor config match manifest"

phase_begin "backend-fresh-start"
if start_backend_managed 1; then
  phase_end "backend-fresh-start" "complete" "backend started with clean index DB log=${BACKEND_LOG_PATH}"
else
  phase_end "backend-fresh-start" "failed" "backend start failed log=${BACKEND_LOG_PATH}"
  finish_failed "$run_started_at"
fi

phase_begin "before-restart-health"
if wait_for_settled_health "${BEFORE_HEALTH_FILE}" && assert_health_contract "${BEFORE_HEALTH_FILE}" "before-restart"; then
  phase_end "before-restart-health" "complete" "backend reached settled health against ${RPC_URL}"
else
  phase_end "before-restart-health" "failed" "backend did not reach settled health within ${FRESH_TIMEOUT_SECONDS}s log=${BACKEND_LOG_PATH}"
  finish_failed "$run_started_at"
fi

phase_begin "managed-restart-backend"
stop_backend_managed
wipe_index_db
phase_end "managed-restart-backend" "complete" "backend stopped and index DB wiped"

phase_begin "during-recovery-health"
if start_backend_managed 0 && capture_health "${DURING_HEALTH_FILE}" && assert_health_contract "${DURING_HEALTH_FILE}" "during-recovery"; then
  phase_end "during-recovery-health" "complete" "health contract held while index rebuilds"
else
  phase_end "during-recovery-health" "failed" "backend restart or health capture failed log=${BACKEND_LOG_PATH}"
  finish_failed "$run_started_at"
fi

phase_begin "after-recovery-health"
if wait_for_settled_health "${AFTER_HEALTH_FILE}" && assert_health_contract "${AFTER_HEALTH_FILE}" "after-recovery"; then
  phase_end "after-recovery-health" "complete" "index rebuilt from testnet logs and returned to settled health"
else
  phase_end "after-recovery-health" "failed" "backend did not recover to settled health within ${FRESH_TIMEOUT_SECONDS}s log=${BACKEND_LOG_PATH}"
  finish_failed "$run_started_at"
fi

phase_begin "journey-replay-continuity"
SEED_FILE="${ROOT_DIR}/deployments/${DEPLOY_ENVIRONMENT}/seeded-journeys.json"
if [[ -f "${SEED_FILE}" ]]; then
  if SEED_FILE="${SEED_FILE}" BACKEND_URL="${BACKEND_URL}" python3 - <<'PY'
import json
import os
import urllib.request

seed = json.load(open(os.environ["SEED_FILE"]))
backend = os.environ["BACKEND_URL"]

def timeline_types(escrow):
    with urllib.request.urlopen(f"{backend}/escrows/{escrow}/timeline", timeout=15) as response:
        payload = json.load(response)
    return [item.get("type") for item in payload.get("items", []) if isinstance(item.get("type"), str)]

def assert_subsequence(actual, expected, scope):
    cursor = 0
    for name in actual:
        if name == expected[cursor]:
            cursor += 1
            if cursor == len(expected):
                return
    raise SystemExit(f"{scope}: expected {'->'.join(expected)} not replayed, got {'->'.join(actual)}")

for key, journey in seed["journeys"].items():
    types = timeline_types(journey["escrowAddress"])
    assert_subsequence(types, journey["events"], key)
    print(f"[verify-staging-s02] journey-replay=pass journey={key} events={len(types)}")
PY
  then
    phase_end "journey-replay-continuity" "complete" "seeded journeys replayed from chain after index wipe"
  else
    phase_end "journey-replay-continuity" "failed" "seeded journey timelines incomplete after recovery rebuild"
    finish_failed "$run_started_at"
  fi
else
  phase_end "journey-replay-continuity" "complete" "skipped: no seeded-journeys.json yet"
fi

run_completed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
build_recovery_artifact "$run_started_at" "$run_completed_at"
log "status=complete"
