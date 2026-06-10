# Indexer on Postgres

The backend/indexer data layer is dual-driver, selected by environment:

| `DATABASE_URL` | Driver |
| --- | --- |
| unset (default) | better-sqlite3 at `backend/data/milestack.sqlite` — zero-config dev/tests |
| `postgres://…` | `pg` connection pool |

All SQL is written in a shared dialect (`?` placeholders, `ON CONFLICT … DO UPDATE/DO NOTHING`,
`CAST(x AS BIGINT)`); the Postgres driver rewrites placeholders to `$1..$n`. The legacy SQLite
schema migrations in `backend/src/db.ts` run only on the SQLite driver.

## Running the local Postgres

A compose file at the repo root provides a local TimescaleDB/PG16 instance (the image matches
the eventual shared Timescale target):

```sh
docker compose -f docker-compose.indexer-db.yml up -d --wait
```

It binds to `127.0.0.1:5433` with local-only development credentials
(`milestack` / `milestack-dev`, database `milestack`). Data persists in the
`indexer-db-data` named volume.

## Pointing the backend at it

```sh
DATABASE_URL=postgres://milestack:milestack-dev@127.0.0.1:5433/milestack npm run dev
```

The same variable works for the test suite (`npm test`) and every script that goes through
`backend/src/db.ts`. The sqlite-only legacy-migration tests in `src/db.test.ts` skip
automatically when `DATABASE_URL` is set.

## No data migration needed

The database is a pure projection of chain logs — every table is rebuildable by re-sync.
To move between drivers (or recover from anything), wipe and re-sync:

```sh
# wipe all indexer tables (works for both drivers)
cd backend && npx tsx scripts/wipe-index-db.ts

# rebuild from the manifest deploy block
curl -X POST http://127.0.0.1:4000/sync
```

On startup the backend also self-seeds the sync cursor to `deployBlock - 1` from the
deployment manifest, so a fresh database re-indexes from the factory deployment block.

The S01/S02 verification gate scripts (`scripts/verify-s01-rehearsal.sh`,
`scripts/verify-s02-recovery.sh`, `scripts/verify-staging-s02-recovery.sh`) are
driver-aware: with `DATABASE_URL` set they wipe via `wipe-index-db.ts`, otherwise they
remove the SQLite files as before.

## Cutover to shared TimescaleDB

Per `docs/infra-capabilities.local.md` (and `.claude/infra-capabilities.local.md` where
present), connecting to the shared TimescaleDB requires an operator-provisioned,
project-specific database and user — never admin or shared credentials. Once that
database/user exists, cutover is just configuration:

1. Set `DATABASE_URL` to the provisioned project-specific connection string.
2. Start the backend; the shared DDL creates the tables on first boot.
3. `POST /sync` (or wait for the sync loop) to rebuild the projection from chain logs.

No ETL, no schema migration tooling, no downtime coordination beyond the wipe + re-sync.
