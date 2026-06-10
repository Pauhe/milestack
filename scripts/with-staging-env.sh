#!/usr/bin/env bash
# Runs a command with the staging-base-sepolia deploy environment loaded.
# Usage: scripts/with-staging-env.sh <command> [args...]
# The env file is gitignored and never echoed; secrets stay out of logs.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${STAGING_ENV_FILE:-${ROOT_DIR}/.env.staging-base-sepolia}"

if [[ ! -f "${ENV_FILE}" ]]; then
  printf 'Missing staging env file: %s\n' "${ENV_FILE}" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "${ENV_FILE}"
set +a

exec "$@"
