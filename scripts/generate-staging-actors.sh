#!/usr/bin/env bash
# Generates buyer/seller/arbiter keypairs for the staging closed alpha and
# appends them to the gitignored staging env file. Prints ONLY addresses.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ROOT_DIR}/.env.staging-base-sepolia"

if [[ ! -f "${ENV_FILE}" ]]; then
  printf 'Missing %s\n' "${ENV_FILE}" >&2
  exit 1
fi

if grep -q "BUYER_PRIVATE_KEY" "${ENV_FILE}"; then
  printf 'Actor keys already present in env file; refusing to overwrite.\n' >&2
  grep -E "^(BUYER|SELLER|ARBITER)_ADDRESS=" "${ENV_FILE}"
  exit 0
fi

{
  printf '\n# Closed-alpha actor wallets (TESTNET ONLY, generated %s)\n' "$(date -u +%Y-%m-%d)"
} >> "${ENV_FILE}"

for role in BUYER SELLER ARBITER; do
  json="$(cast wallet new --json)"
  addr="$(printf '%s' "$json" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["address"])')"
  key="$(printf '%s' "$json" | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["private_key"])')"
  {
    printf '%s_ADDRESS=%s\n' "$role" "$addr"
    printf '%s_PRIVATE_KEY=%s\n' "$role" "$key"
  } >> "${ENV_FILE}"
  printf '%s address: %s\n' "$role" "$addr"
done
