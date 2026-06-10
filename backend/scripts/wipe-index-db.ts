// Wipes every indexer table through the shared db module, so it works for both
// drivers: better-sqlite3 (DATABASE_URL unset) and Postgres (DATABASE_URL set).
// The database is a pure projection of chain logs; POST /sync rebuilds it from
// the manifest deploy block.
//
// Usage (from backend/): npx tsx scripts/wipe-index-db.ts
import { closeDb, dbDialect, initDb, resetAllTables } from "../src/db.js";

await initDb();
await resetAllTables();
await closeDb();

console.log(`wipe-index-db: all indexer tables wiped (driver: ${dbDialect})`);
