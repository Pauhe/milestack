#!/usr/bin/env bash
# Staging port of verify-s03-operability.sh for live testnets (Base Sepolia).
#
# Runs the staging recovery gate, validates its artifact contract, applies
# fail-closed abort thresholds (production policy: fresh/healthy/no-degraded),
# and proves the web frontend serves with the staging chain config.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

DEPLOY_ENVIRONMENT="${DEPLOY_ENVIRONMENT:-staging-base-sepolia}"
RPC_URL="${RPC_URL:-https://base-sepolia-rpc.publicnode.com}"
BACKEND_PORT="${STAGING_BACKEND_PORT:-4200}"
BACKEND_URL="${BACKEND_URL:-http://127.0.0.1:${BACKEND_PORT}}"
WEB_PORT="${STAGING_WEB_PORT:-3200}"
WEB_URL="${STAGING_WEB_URL:-http://127.0.0.1:${WEB_PORT}}"
WEB_LOG_PATH="${STAGING_WEB_LOG_PATH:-/tmp/milestack-staging-web.log}"
CHAIN_ID="${CHAIN_ID:-84532}"

RECOVERY_RESULT_PATH="${STAGING_RECOVERY_RESULT_PATH:-deployments/${DEPLOY_ENVIRONMENT}/recovery-verification.json}"
OPERABILITY_RESULT_PATH="${STAGING_OPERABILITY_RESULT_PATH:-deployments/${DEPLOY_ENVIRONMENT}/operability-verification.json}"

# Fail-closed thresholds: staging is production-like, so no degraded truth and
# the recovered index must be healthy. The during-recovery snapshot is allowed
# to be non-fresh (that is the recovery drill); only the end state is gated.
ABORT_MAX_LAG_BLOCKS="${STAGING_ABORT_MAX_LAG_BLOCKS:-0}"
ABORT_REQUIRE_SYNC_STATUS="${STAGING_ABORT_REQUIRE_SYNC_STATUS:-healthy}"
ABORT_MAX_NONFRESH_SNAPSHOTS="${STAGING_ABORT_MAX_NONFRESH_SNAPSHOTS:-1}"

S03_STARTED_AT=""
S03_PHASE_START_TS=""
S03_PHASE_FAILED=""
S03_PHASE_FAILURE_REASON=""
S03_PHASE_LOG=()

log() {
  printf '[verify-staging-s03] %s\n' "$1"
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
  S03_PHASE_START_TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  log "phase=${phase} status=running"
}

phase_end() {
  local phase="$1"
  local status="$2"
  local detail="$3"
  local ended_at
  ended_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  local entry
  entry="{\"phase\":$(json_escape "$phase"),\"status\":$(json_escape "$status"),\"detail\":$(json_escape "$detail"),\"startedAt\":$(json_escape "$S03_PHASE_START_TS"),\"endedAt\":$(json_escape "$ended_at")}"
  S03_PHASE_LOG+=("$entry")
  log "phase=${phase} status=${status} detail=${detail}"
  if [[ "$status" == "failed" ]]; then
    S03_PHASE_FAILED="$phase"
    S03_PHASE_FAILURE_REASON="$detail"
  fi
}

cleanup() {
  if [[ -n "${MANAGED_WEB_PID:-}" ]]; then
    kill "${MANAGED_WEB_PID}" >/dev/null 2>&1 || true
    pkill -P "${MANAGED_WEB_PID}" >/dev/null 2>&1 || true
  fi
}

trap cleanup EXIT INT TERM

build_operability_artifact() {
  local verdict="$1"
  local run_completed_at="$2"
  local detail="$3"

  local phase_json
  phase_json="[$(IFS=,; echo "${S03_PHASE_LOG[*]}")]"

  python3 - <<PY
import json
from pathlib import Path

root = Path(${ROOT_DIR@Q})
out_path = root / ${OPERABILITY_RESULT_PATH@Q}

payload = {
    "ok": ${S03_PHASE_FAILED@Q} == "" and ${verdict@Q} == "pass",
    "verdict": ${verdict@Q},
    "detail": ${detail@Q},
    "environment": ${DEPLOY_ENVIRONMENT@Q},
    "rpcUrl": ${RPC_URL@Q},
    "backendUrl": ${BACKEND_URL@Q},
    "webUrl": ${WEB_URL@Q},
    "inputs": {
        "recoveryArtifact": str(root / ${RECOVERY_RESULT_PATH@Q}),
    },
    "abortThresholds": {
        "maxLagBlocks": int(${ABORT_MAX_LAG_BLOCKS@Q}),
        "allowDegraded": False,
        "requiredSyncStatus": ${ABORT_REQUIRE_SYNC_STATUS@Q},
        "maxNonFreshSnapshots": int(${ABORT_MAX_NONFRESH_SNAPSHOTS@Q}),
    },
    "runStartedAt": ${S03_STARTED_AT@Q},
    "runCompletedAt": ${run_completed_at@Q},
    "failurePhase": ${S03_PHASE_FAILED@Q} or None,
    "failureReason": ${S03_PHASE_FAILURE_REASON@Q} or None,
    "phases": json.loads(${phase_json@Q}),
}

out_path.parent.mkdir(parents=True, exist_ok=True)
out_path.write_text(json.dumps(payload, indent=2) + "\n")
print(f"[verify-staging-s03] artifact={out_path}")
PY
}

fail_gate() {
  local phase="$1"
  local detail="$2"
  local completed_at
  completed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  phase_end "$phase" "failed" "$detail"
  build_operability_artifact "fail" "$completed_at" "$detail"
  exit 1
}

log "environment=${DEPLOY_ENVIRONMENT} backend=${BACKEND_URL} web=${WEB_URL}"
S03_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

phase_begin "recovery-proof"
if DEPLOY_ENVIRONMENT="${DEPLOY_ENVIRONMENT}" RPC_URL="${RPC_URL}" \
  STAGING_BACKEND_PORT="${BACKEND_PORT}" \
  bash "${ROOT_DIR}/scripts/verify-staging-s02-recovery.sh"; then
  phase_end "recovery-proof" "complete" "staging recovery verifier passed"
else
  fail_gate "recovery-proof" "staging recovery verifier failed"
fi

phase_begin "artifact-contract-check"
if ! ROOT_DIR="${ROOT_DIR}" \
  RECOVERY_RESULT_PATH="${RECOVERY_RESULT_PATH}" \
  python3 - <<'PY'
import json
import os
from pathlib import Path

root = Path(os.environ["ROOT_DIR"])
recovery = root / os.environ["RECOVERY_RESULT_PATH"]

if not recovery.exists():
    raise SystemExit(f"missing artifact: {recovery}")

with recovery.open("r", encoding="utf-8") as f:
    payload = json.load(f)

if payload.get("ok") is not True:
    raise SystemExit("recovery artifact not ok=true")

for field in ["failurePhase", "failureReason", "healthSnapshots", "phases", "skippedRehearsalPhases"]:
    if field not in payload:
        raise SystemExit(f"recovery artifact missing {field}")

health = payload.get("healthSnapshots")
if not isinstance(health, dict):
    raise SystemExit("recovery healthSnapshots malformed")

for snap_name in ["beforeRestart", "duringRecovery", "afterRecovery"]:
    snap = health.get(snap_name)
    if not isinstance(snap, dict):
        raise SystemExit(f"recovery health snapshot missing {snap_name}")
    sync = snap.get("sync")
    if not isinstance(sync, dict):
        raise SystemExit(f"recovery health snapshot {snap_name}.sync missing")
    for key in ["freshness", "degraded", "phase", "status", "lagBlocks", "lastError"]:
        if key not in sync:
            raise SystemExit(f"recovery health snapshot {snap_name}.sync missing {key}")

print("[verify-staging-s03] artifact-contract=pass detail=recovery artifact + health snapshots present")
PY
then
  fail_gate "artifact-contract-check" "artifact contract validation failed"
fi
phase_end "artifact-contract-check" "complete" "recovery artifact validated"

phase_begin "abort-threshold-check"
if ! ROOT_DIR="${ROOT_DIR}" \
  RECOVERY_RESULT_PATH="${RECOVERY_RESULT_PATH}" \
  ABORT_MAX_LAG_BLOCKS="${ABORT_MAX_LAG_BLOCKS}" \
  ABORT_REQUIRE_SYNC_STATUS="${ABORT_REQUIRE_SYNC_STATUS}" \
  ABORT_MAX_NONFRESH_SNAPSHOTS="${ABORT_MAX_NONFRESH_SNAPSHOTS}" \
  python3 - <<'PY'
import json
import os
from pathlib import Path

root = Path(os.environ["ROOT_DIR"])
recovery = root / os.environ["RECOVERY_RESULT_PATH"]

max_lag = int(os.environ["ABORT_MAX_LAG_BLOCKS"])
required_status = os.environ["ABORT_REQUIRE_SYNC_STATUS"].strip().lower()
max_nonfresh = int(os.environ["ABORT_MAX_NONFRESH_SNAPSHOTS"])

with recovery.open("r", encoding="utf-8") as f:
    payload = json.load(f)

health = payload["healthSnapshots"]
after_sync = health["afterRecovery"]["sync"]

freshness = str(after_sync["freshness"])
status = str(after_sync["status"]).lower()
degraded = bool(after_sync["degraded"])
lag_blocks = int(str(after_sync["lagBlocks"]))

if freshness != "fresh":
    raise SystemExit(f"abort threshold breached: afterRecovery freshness={freshness} requires fresh")

if degraded:
    raise SystemExit("abort threshold breached: afterRecovery degraded=true")

if lag_blocks > max_lag:
    raise SystemExit(f"abort threshold breached: lagBlocks={lag_blocks} threshold={max_lag}")

if required_status and status != required_status:
    raise SystemExit(f"abort threshold breached: status={status} required={required_status}")

nonfresh = 0
for name in ["beforeRestart", "duringRecovery", "afterRecovery"]:
    snap = health.get(name)
    sync = snap.get("sync") if isinstance(snap, dict) else None
    if not isinstance(sync, dict) or str(sync.get("freshness", "")) != "fresh":
        nonfresh += 1

if nonfresh > max_nonfresh:
    raise SystemExit(f"abort threshold breached: nonFreshSnapshots={nonfresh} threshold={max_nonfresh}")

print(
    f"[verify-staging-s03] abort-threshold=pass detail=freshness={freshness} degraded={degraded} status={status} lagBlocks={lag_blocks} nonFreshSnapshots={nonfresh}"
)
PY
then
  fail_gate "abort-threshold-check" "abort/rollback threshold validation failed"
fi
phase_end "abort-threshold-check" "complete" "abort thresholds satisfied"

phase_begin "web-staging-config"
(
  cd "${ROOT_DIR}/web"
  NEXT_PUBLIC_DEPLOYMENT_ENV="${DEPLOY_ENVIRONMENT}" \
  NEXT_PUBLIC_CHAIN_ID="${CHAIN_ID}" \
  NEXT_PUBLIC_BACKEND_URL="${BACKEND_URL}" \
  PORT="${WEB_PORT}" \
  npm run dev
) >"${WEB_LOG_PATH}" 2>&1 &
MANAGED_WEB_PID=$!

web_ok=0
for ((i=1; i<=120; i++)); do
  if curl --fail --silent --show-error "${WEB_URL}" >/dev/null 2>&1; then
    web_ok=1
    break
  fi
  if ! kill -0 "${MANAGED_WEB_PID}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

if [[ "${web_ok}" == "1" ]]; then
  phase_end "web-staging-config" "complete" "web served with chainId=${CHAIN_ID} env=${DEPLOY_ENVIRONMENT} log=${WEB_LOG_PATH}"
else
  fail_gate "web-staging-config" "web did not serve with staging chain config log=${WEB_LOG_PATH}"
fi

phase_begin "final-verdict"
phase_end "final-verdict" "complete" "staging launch-operability verdict: PASS"
run_completed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
build_operability_artifact "pass" "$run_completed_at" "staging launch-operability verdict PASS"
log "status=complete verdict=PASS"
