# Persistent staging services (owner-facing)

The owner-facing staging stack on dev2 — backend `:4200` (Base Sepolia indexer
+ API, Postgres driver) and web `:3200` (production `next start`) — runs as
systemd **user units** so it survives crashes and gate runs.

- Units: `scripts/systemd/milestack-staging-{backend,web}.service`
  (installed copies live in `~/.config/systemd/user/`).
- Manage: `scripts/staging-services.sh install|start|stop|restart|status`.
- `Restart=on-failure` restarts crashes within seconds but honors explicit
  stops. User lingering is enabled, so units survive logout.

## Gate coordination

The staging gates bind `:3200`/`:4200` themselves. Both
`verify-staging-s02-recovery.sh` and `verify-staging-s03-operability.sh` call
`staging-services.sh gate-suspend` on start (stops whichever units are active
and remembers them) and `gate-resume` in their EXIT trap (restarts exactly
those). Only the top-level gate owns this (env guard
`MILESTACK_GATE_SERVICES_SUSPENDED`), so the s03→s02 chain doesn't resume
services mid-run. Both verbs are no-ops when systemd or the units are absent.

## After changing web code or the manifest

The web unit serves the existing `.next` build. Rebuild it with the staging
env baked in, then restart:

    scripts/with-staging-env.sh scripts/staging-web.sh build
    scripts/staging-services.sh restart
