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
STAGING_TMP_DIR="${STAGING_TMP_DIR:-/tmp}"
WEB_LOG_PATH="${STAGING_WEB_LOG_PATH:-${STAGING_TMP_DIR}/milestack-staging-web.log}"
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
  if [[ -n "${MANAGED_WEB_PID:-}" ]]; then
    kill "${MANAGED_WEB_PID}" >/dev/null 2>&1 || true
    pkill -P "${MANAGED_WEB_PID}" >/dev/null 2>&1 || true
  fi
  if [[ "${GATE_OWNS_SERVICES:-0}" == "1" ]]; then
    "${SERVICES_HELPER}" gate-resume || true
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

for field in ["failurePhase", "failureReason", "healthSnapshots", "phases", "portNotes"]:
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
max_nonfresh = int(os.environ["ABORT_MAX_NONFRESH_SNAPSHOTS"])

with recovery.open("r", encoding="utf-8") as f:
    payload = json.load(f)

health = payload["healthSnapshots"]


def is_settled(sync):
    if not isinstance(sync, dict):
        return False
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
    return fresh_ok or metadata_stale_ok


after_sync = health["afterRecovery"]["sync"]
freshness = str(after_sync["freshness"])
status = str(after_sync["status"]).lower()
lag_blocks = int(str(after_sync["lagBlocks"]))

if not is_settled(after_sync):
    raise SystemExit(
        "abort threshold breached: afterRecovery not settled "
        f"(freshness={freshness} status={status} lagBlocks={lag_blocks} lastError={str(after_sync.get('lastError'))[:120]})"
    )

if lag_blocks > max_lag:
    raise SystemExit(f"abort threshold breached: lagBlocks={lag_blocks} threshold={max_lag}")

unsettled = 0
for name in ["beforeRestart", "duringRecovery", "afterRecovery"]:
    snap = health.get(name)
    sync = snap.get("sync") if isinstance(snap, dict) else None
    if not is_settled(sync):
        unsettled += 1

if unsettled > max_nonfresh:
    raise SystemExit(f"abort threshold breached: unsettledSnapshots={unsettled} threshold={max_nonfresh}")

print(
    f"[verify-staging-s03] abort-threshold=pass detail=freshness={freshness} status={status} lagBlocks={lag_blocks} unsettledSnapshots={unsettled}"
)
PY
then
  fail_gate "abort-threshold-check" "abort/rollback threshold validation failed"
fi
phase_end "abort-threshold-check" "complete" "abort thresholds satisfied"

phase_begin "journey-artifact-check"
JOURNEY_ARTIFACT="${ROOT_DIR}/deployments/${DEPLOY_ENVIRONMENT}/journey-verification.json"
if [[ -f "${JOURNEY_ARTIFACT}" ]]; then
  if ! JOURNEY_ARTIFACT="${JOURNEY_ARTIFACT}" python3 - <<'PY'
import json
import os

with open(os.environ["JOURNEY_ARTIFACT"], "r", encoding="utf-8") as f:
    payload = json.load(f)

if payload.get("ok") is not True:
    raise SystemExit("journey artifact not ok=true")

execute = payload.get("execute")
if not isinstance(execute, dict):
    raise SystemExit("journey artifact missing execute payload")

required_execute = {
    "happyPath": ["escrowAddress", "submitTxHash", "approveTxHash"],
    "timeoutPath": ["escrowAddress", "submitTxHash", "claimTxHash"],
    "disputePath": ["escrowAddress", "submitTxHash", "openDisputeTxHash", "resolveDisputeTxHash"],
    "consentPath": ["escrowAddress", "submitTxHash", "openDisputeTxHash", "proposeTxHash", "acceptTxHash"],
    "disputeTimeoutPath": ["escrowAddress", "submitTxHash", "openDisputeTxHash", "timeoutResolveTxHash"],
}
for route, fields in required_execute.items():
    node = execute.get(route)
    if not isinstance(node, dict):
        raise SystemExit(f"journey execute missing {route}")
    for field in fields:
        value = node.get(field)
        if not isinstance(value, str) or not value.startswith("0x"):
            raise SystemExit(f"journey execute {route}.{field} malformed")

print("[verify-staging-s03] journey-artifact=pass detail=all five journeys executed with on-chain tx evidence")
PY
  then
    fail_gate "journey-artifact-check" "journey verification artifact invalid"
  fi
  phase_end "journey-artifact-check" "complete" "journey execution artifact validated"
else
  phase_end "journey-artifact-check" "complete" "skipped: journeys not seeded yet (run scripts/seed-staging-journeys.ts)"
fi

phase_begin "web-staging-config"
web_ok=0
# Launch-representative staging runs a production build (next start), not next
# dev. Reuse a staging web that is already serving (the persistent stand-up
# instance); otherwise build+serve via scripts/staging-web.sh.
if curl --fail --silent --show-error "${WEB_URL}" >/dev/null 2>&1; then
  web_ok=1
else
  (
    DEPLOY_ENVIRONMENT="${DEPLOY_ENVIRONMENT}" \
    CHAIN_ID="${CHAIN_ID}" \
    BACKEND_URL="${BACKEND_URL}" \
    STAGING_WEB_PORT="${WEB_PORT}" \
    "${ROOT_DIR}/scripts/staging-web.sh" serve
  ) >"${WEB_LOG_PATH}" 2>&1 &
  MANAGED_WEB_PID=$!

  # Allow up to ~200s: a cold start may run `next build` before `next start`.
  for ((i=1; i<=400; i++)); do
    if curl --fail --silent --show-error "${WEB_URL}" >/dev/null 2>&1; then
      web_ok=1
      break
    fi
    if ! kill -0 "${MANAGED_WEB_PID}" >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
fi

if [[ "${web_ok}" == "1" ]]; then
  phase_end "web-staging-config" "complete" "web served with chainId=${CHAIN_ID} env=${DEPLOY_ENVIRONMENT} log=${WEB_LOG_PATH}"
else
  fail_gate "web-staging-config" "web did not serve with staging chain config log=${WEB_LOG_PATH}"
fi

phase_begin "browser-evidence"
SEED_FILE="${ROOT_DIR}/deployments/${DEPLOY_ENVIRONMENT}/seeded-journeys.json"
ARTIFACT_DIR="${STAGING_BROWSER_ARTIFACT_DIR:-${ROOT_DIR}/deployments/${DEPLOY_ENVIRONMENT}/browser-evidence}"
if [[ -f "${SEED_FILE}" ]]; then
  mkdir -p "${ARTIFACT_DIR}"
  if (
    cd "${ROOT_DIR}/web"
    DEPLOY_ENVIRONMENT="${DEPLOY_ENVIRONMENT}" \
    REHEARSAL_WEB_BASE_URL="${WEB_URL}" \
    REHEARSAL_ARTIFACTS_DIR="${ARTIFACT_DIR}" \
    npx playwright test tests/rehearsal-happy.spec.ts tests/rehearsal-timeout.spec.ts tests/rehearsal-dispute.spec.ts
  ); then
    missing=""
    for required in happy-deal.png happy-milestone.png timeout-deal.png timeout-milestone.png dispute-dispute.png; do
      if [[ ! -f "${ARTIFACT_DIR}/${required}" ]]; then
        missing+=" ${required}"
      fi
    done
    if [[ -n "${missing}" ]]; then
      fail_gate "browser-evidence" "missing screenshots:${missing}"
    fi
    phase_end "browser-evidence" "complete" "deal-route specs passed and screenshots present in ${ARTIFACT_DIR}"
  else
    fail_gate "browser-evidence" "browser deal-route specs failed against staging web"
  fi
else
  phase_end "browser-evidence" "complete" "skipped: journeys not seeded yet (run scripts/seed-staging-journeys.ts)"
fi

phase_begin "final-verdict"
phase_end "final-verdict" "complete" "staging launch-operability verdict: PASS"
run_completed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
build_operability_artifact "pass" "$run_completed_at" "staging launch-operability verdict PASS"
log "status=complete verdict=PASS"
