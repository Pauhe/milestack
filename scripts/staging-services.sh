#!/usr/bin/env bash
# Manage the persistent owner-facing staging services (backend :4200, web :3200)
# as systemd user units, and coordinate them with gate runs.
#
#   scripts/staging-services.sh install       # copy units, daemon-reload, enable
#   scripts/staging-services.sh start|stop|restart|status
#   scripts/staging-services.sh gate-suspend  # stop active units, remember them
#   scripts/staging-services.sh gate-resume   # restart whatever gate-suspend stopped
#
# gate-suspend/gate-resume are called by the staging gate scripts: the gates
# bind :3200/:4200 themselves, so the persistent services must be out of the
# way during a run and come back automatically afterwards. Both verbs are
# no-ops when systemd or the units are absent (CI safety).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNITS=(milestack-staging-backend.service milestack-staging-web.service)
UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
SUSPEND_STATE="${MILESTACK_GATE_SUSPEND_STATE:-/tmp/milestack-gate-suspended-units}"

have_systemd() {
  command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1
}

unit_installed() {
  [[ -f "${UNIT_DIR}/$1" ]]
}

case "${1:-}" in
  install)
    have_systemd || { echo "systemd user manager unavailable" >&2; exit 1; }
    mkdir -p "${UNIT_DIR}"
    for unit in "${UNITS[@]}"; do
      cp "${ROOT_DIR}/scripts/systemd/${unit}" "${UNIT_DIR}/${unit}"
    done
    systemctl --user daemon-reload
    systemctl --user enable "${UNITS[@]}"
    echo "installed: ${UNITS[*]}"
    ;;
  start|stop|restart)
    have_systemd || { echo "systemd user manager unavailable" >&2; exit 1; }
    systemctl --user "$1" "${UNITS[@]}"
    ;;
  status)
    for unit in "${UNITS[@]}"; do
      printf '%s: %s\n' "${unit}" "$(systemctl --user is-active "${unit}" 2>/dev/null || true)"
    done
    ;;
  gate-suspend)
    have_systemd || exit 0
    : > "${SUSPEND_STATE}"
    for unit in "${UNITS[@]}"; do
      unit_installed "${unit}" || continue
      if systemctl --user is-active --quiet "${unit}"; then
        systemctl --user stop "${unit}"
        echo "${unit}" >> "${SUSPEND_STATE}"
      fi
    done
    ;;
  gate-resume)
    have_systemd || exit 0
    if [[ -f "${SUSPEND_STATE}" ]]; then
      while IFS= read -r unit; do
        [[ -n "${unit}" ]] && systemctl --user start "${unit}" || true
      done < "${SUSPEND_STATE}"
      rm -f "${SUSPEND_STATE}"
    fi
    ;;
  *)
    echo "usage: $0 install|start|stop|restart|status|gate-suspend|gate-resume" >&2
    exit 1
    ;;
esac
