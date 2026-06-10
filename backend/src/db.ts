import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";
import pg from "pg";

// Dual-driver async data layer.
//
// - DATABASE_URL set (postgres://…)  -> node-postgres Pool driver.
// - DATABASE_URL unset               -> better-sqlite3 at data/milestack.sqlite
//                                       (zero-config dev/test default).
//
// All SQL in this codebase is written in a shared dialect:
// - `?` positional placeholders (rewritten to $1..$n for postgres),
// - `ON CONFLICT (...) DO UPDATE / DO NOTHING` upserts,
// - `CAST(x AS BIGINT)` for numeric ordering over TEXT columns.

type RunResult = { changes: number };

type DbDriver = {
  dialect: "sqlite" | "postgres";
  all<T>(sql: string, params: unknown[]): Promise<T[]>;
  get<T>(sql: string, params: unknown[]): Promise<T | undefined>;
  run(sql: string, params: unknown[]): Promise<RunResult>;
  exec(sql: string): Promise<void>;
  withTransaction<T>(fn: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

const schemaDdl = `
  CREATE TABLE IF NOT EXISTS sync_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS escrows (
    chain_id INTEGER NOT NULL,
    address TEXT NOT NULL,
    buyer_address TEXT NOT NULL,
    seller_address TEXT NOT NULL,
    arbiter_address TEXT NOT NULL,
    token_address TEXT NOT NULL,
    metadata_hash TEXT NOT NULL,
    milestone_count INTEGER NOT NULL,
    deal_status INTEGER NOT NULL,
    current_milestone_index INTEGER NOT NULL,
    active_dispute_milestone_id TEXT,
    total_funded TEXT NOT NULL,
    total_released_to_seller TEXT NOT NULL,
    total_refunded_to_buyer TEXT NOT NULL,
    total_fees_collected TEXT NOT NULL,
    created_at_block TEXT NOT NULL,
    updated_at_block TEXT NOT NULL,
    PRIMARY KEY (chain_id, address)
  );

  CREATE TABLE IF NOT EXISTS milestones (
    chain_id INTEGER NOT NULL,
    escrow_address TEXT NOT NULL,
    milestone_id INTEGER NOT NULL,
    amount TEXT NOT NULL,
    status INTEGER NOT NULL,
    review_window_seconds INTEGER NOT NULL,
    submitted_at TEXT NOT NULL,
    review_deadline TEXT NOT NULL,
    evidence_hash TEXT NOT NULL,
    dispute_hash TEXT NOT NULL,
    buyer_award TEXT NOT NULL,
    seller_award TEXT NOT NULL,
    metadata_title TEXT,
    metadata_description TEXT,
    PRIMARY KEY (chain_id, escrow_address, milestone_id)
  );

  CREATE TABLE IF NOT EXISTS events (
    chain_id INTEGER NOT NULL,
    block_number TEXT NOT NULL,
    tx_hash TEXT NOT NULL,
    log_index TEXT NOT NULL,
    escrow_address TEXT NOT NULL,
    event_name TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (chain_id, tx_hash, log_index)
  );

  CREATE TABLE IF NOT EXISTS user_role_stats (
    address TEXT NOT NULL,
    role TEXT NOT NULL,
    completed_deals_count INTEGER NOT NULL,
    completed_milestones_count INTEGER NOT NULL,
    dispute_count INTEGER NOT NULL,
    dispute_wins_count INTEGER NOT NULL,
    dispute_losses_count INTEGER NOT NULL DEFAULT 0,
    resolved_dispute_count INTEGER NOT NULL DEFAULT 0,
    unresolved_dispute_count INTEGER NOT NULL DEFAULT 0,
    dispute_split_count INTEGER NOT NULL DEFAULT 0,
    cancellation_count INTEGER NOT NULL,
    total_volume TEXT NOT NULL,
    updated_at_block TEXT NOT NULL,
    PRIMARY KEY (address, role)
  );

  CREATE TABLE IF NOT EXISTS metadata_cache (
    metadata_hash TEXT PRIMARY KEY,
    metadata_url TEXT NOT NULL,
    verified INTEGER NOT NULL,
    payload_json TEXT,
    error TEXT,
    updated_at_block TEXT NOT NULL
  );
`;

const allTables = ["events", "milestones", "escrows", "user_role_stats", "metadata_cache", "sync_state"] as const;

function createSqliteDriver(): DbDriver {
  const dataDir = path.join(process.cwd(), "data");
  mkdirSync(dataDir, { recursive: true });

  const sqlite = new Database(path.join(dataDir, "milestack.sqlite"));
  sqlite.pragma("journal_mode = WAL");

  return {
    dialect: "sqlite",
    async all<T>(sql: string, params: unknown[]) {
      return sqlite.prepare(sql).all(...params) as T[];
    },
    async get<T>(sql: string, params: unknown[]) {
      return sqlite.prepare(sql).get(...params) as T | undefined;
    },
    async run(sql: string, params: unknown[]) {
      const result = sqlite.prepare(sql).run(...params);
      return { changes: result.changes };
    },
    async exec(sql: string) {
      sqlite.exec(sql);
    },
    async withTransaction<T>(fn: () => Promise<T>) {
      if (sqlite.inTransaction) {
        return fn();
      }

      sqlite.exec("BEGIN");
      try {
        const result = await fn();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        if (sqlite.inTransaction) {
          sqlite.exec("ROLLBACK");
        }
        throw error;
      }
    },
    async close() {
      sqlite.close();
    },
  };
}

function createPostgresDriver(connectionString: string): DbDriver {
  // better-sqlite3 returns INTEGER aggregates (COUNT(*) etc.) as JS numbers;
  // mirror that by parsing int8 (OID 20) as Number instead of string.
  pg.types.setTypeParser(20, (value) => Number(value));

  // allowExitOnIdle lets short-lived processes (tests, scripts) exit without
  // an explicit closeDb() call, matching better-sqlite3 behavior.
  const pool = new pg.Pool({ connectionString, allowExitOnIdle: true });

  // withTransaction pins a single client for the duration of the callback so
  // every facade query inside the transaction rides the same connection.
  // AsyncLocalStorage is sufficient for this single-process server (tests run
  // with concurrency 1; the indexer is the only transaction user).
  const txStorage = new AsyncLocalStorage<pg.PoolClient>();
  const queryable = () => txStorage.getStore() ?? pool;

  const toPostgresPlaceholders = (sql: string) => {
    let index = 0;
    return sql.replace(/\?/g, () => `$${++index}`);
  };

  return {
    dialect: "postgres",
    async all<T>(sql: string, params: unknown[]) {
      const result = await queryable().query(toPostgresPlaceholders(sql), params);
      return result.rows as T[];
    },
    async get<T>(sql: string, params: unknown[]) {
      const result = await queryable().query(toPostgresPlaceholders(sql), params);
      return result.rows[0] as T | undefined;
    },
    async run(sql: string, params: unknown[]) {
      const result = await queryable().query(toPostgresPlaceholders(sql), params);
      return { changes: result.rowCount ?? 0 };
    },
    async exec(sql: string) {
      // No parameters -> node-postgres uses the simple query protocol, which
      // supports multi-statement SQL text.
      await queryable().query(sql);
    },
    async withTransaction<T>(fn: () => Promise<T>) {
      if (txStorage.getStore()) {
        return fn();
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await txStorage.run(client, fn);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Connection-level failures make ROLLBACK moot; surface the original error.
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

// SQLite-only legacy schema migrations. Postgres deployments start from the
// shared DDL above (the database is a pure projection of chain logs and is
// rebuilt by re-sync), so they never see these legacy shapes.
async function runSqliteLegacyMigrations(driver: DbDriver) {
  const escrowsColumns = await driver.all<{ name: string }>("PRAGMA table_info(escrows)", []);
  const hasEscrowsColumn = (columnName: string) => escrowsColumns.some((item) => item.name === columnName);

  if (!hasEscrowsColumn("chain_id")) {
    await driver.exec("ALTER TABLE escrows RENAME TO escrows_legacy;");
    await driver.exec(`
      CREATE TABLE escrows (
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        buyer_address TEXT NOT NULL,
        seller_address TEXT NOT NULL,
        arbiter_address TEXT NOT NULL,
        token_address TEXT NOT NULL,
        metadata_hash TEXT NOT NULL,
        milestone_count INTEGER NOT NULL,
        deal_status INTEGER NOT NULL,
        current_milestone_index INTEGER NOT NULL,
        active_dispute_milestone_id TEXT,
        total_funded TEXT NOT NULL,
        total_released_to_seller TEXT NOT NULL,
        total_refunded_to_buyer TEXT NOT NULL,
        total_fees_collected TEXT NOT NULL,
        created_at_block TEXT NOT NULL,
        updated_at_block TEXT NOT NULL,
        PRIMARY KEY (chain_id, address)
      );
    `);
    await driver.exec("DROP TABLE escrows_legacy;");
  }

  const milestonesColumns = await driver.all<{ name: string }>("PRAGMA table_info(milestones)", []);
  const hasMilestonesColumn = (columnName: string) => milestonesColumns.some((item) => item.name === columnName);

  if (!hasMilestonesColumn("chain_id")) {
    await driver.exec("ALTER TABLE milestones RENAME TO milestones_legacy;");
    await driver.exec(`
      CREATE TABLE milestones (
        chain_id INTEGER NOT NULL,
        escrow_address TEXT NOT NULL,
        milestone_id INTEGER NOT NULL,
        amount TEXT NOT NULL,
        status INTEGER NOT NULL,
        review_window_seconds INTEGER NOT NULL,
        submitted_at TEXT NOT NULL,
        review_deadline TEXT NOT NULL,
        evidence_hash TEXT NOT NULL,
        dispute_hash TEXT NOT NULL,
        buyer_award TEXT NOT NULL,
        seller_award TEXT NOT NULL,
        metadata_title TEXT,
        metadata_description TEXT,
        PRIMARY KEY (chain_id, escrow_address, milestone_id)
      );
    `);
    await driver.exec("DROP TABLE milestones_legacy;");
  }

  const eventsPrimaryKeyCheck = await driver.get<{ sql?: string }>(
    `
      SELECT sql
      FROM sqlite_master
      WHERE type = 'table' AND name = 'events'
    `,
    []
  );

  const eventsUsesChainPrimaryKey = Boolean(eventsPrimaryKeyCheck?.sql?.includes("PRIMARY KEY (chain_id, tx_hash, log_index)"));
  if (!eventsUsesChainPrimaryKey) {
    await driver.exec("ALTER TABLE events RENAME TO events_legacy;");
    await driver.exec(`
      CREATE TABLE events (
        chain_id INTEGER NOT NULL,
        block_number TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        log_index TEXT NOT NULL,
        escrow_address TEXT NOT NULL,
        event_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (chain_id, tx_hash, log_index)
      );
    `);
    await driver.exec(`
      INSERT OR IGNORE INTO events (
        chain_id,
        block_number,
        tx_hash,
        log_index,
        escrow_address,
        event_name,
        summary,
        payload_json
      )
      SELECT
        chain_id,
        block_number,
        tx_hash,
        log_index,
        escrow_address,
        event_name,
        summary,
        payload_json
      FROM events_legacy;
    `);
    await driver.exec("DROP TABLE events_legacy;");
  }

  const userRoleStatsColumns = await driver.all<{ name: string }>("PRAGMA table_info(user_role_stats)", []);
  const hasUserRoleStatsColumn = (columnName: string) => userRoleStatsColumns.some((item) => item.name === columnName);

  if (!hasUserRoleStatsColumn("dispute_losses_count")) {
    await driver.exec("ALTER TABLE user_role_stats ADD COLUMN dispute_losses_count INTEGER NOT NULL DEFAULT 0;");
  }

  if (!hasUserRoleStatsColumn("resolved_dispute_count")) {
    await driver.exec("ALTER TABLE user_role_stats ADD COLUMN resolved_dispute_count INTEGER NOT NULL DEFAULT 0;");
  }

  if (!hasUserRoleStatsColumn("unresolved_dispute_count")) {
    await driver.exec("ALTER TABLE user_role_stats ADD COLUMN unresolved_dispute_count INTEGER NOT NULL DEFAULT 0;");
  }

  if (!hasUserRoleStatsColumn("dispute_split_count")) {
    await driver.exec("ALTER TABLE user_role_stats ADD COLUMN dispute_split_count INTEGER NOT NULL DEFAULT 0;");
  }
}

const databaseUrl = process.env.DATABASE_URL;

const driver: DbDriver = databaseUrl ? createPostgresDriver(databaseUrl) : createSqliteDriver();

export const dbDialect = driver.dialect;

await driver.exec(schemaDdl);
if (driver.dialect === "sqlite") {
  await runSqliteLegacyMigrations(driver);
}

// Schema initialization happens at module load (top-level await). initDb is
// exported for explicit sequencing in scripts; awaiting it is always safe.
export async function initDb(): Promise<void> {}

export function dbAll<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return driver.all<T>(sql, params);
}

export function dbGet<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
  return driver.get<T>(sql, params);
}

export function dbRun(sql: string, params: unknown[] = []): Promise<RunResult> {
  return driver.run(sql, params);
}

export function dbExec(sql: string): Promise<void> {
  return driver.exec(sql);
}

export function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  return driver.withTransaction(fn);
}

export async function resetAllTables(): Promise<void> {
  await driver.exec(allTables.map((table) => `DELETE FROM ${table};`).join("\n"));
}

export function closeDb(): Promise<void> {
  return driver.close();
}

export type SyncPhase =
  | "idle"
  | "discover_logs"
  | "persist_events"
  | "rebuild_projections"
  | "persist_outcome";

export type SyncStatus = "idle" | "syncing" | "healthy" | "stale" | "failed" | "rebuilding";

export type SyncHealthState = {
  lastAttemptedBlock: bigint;
  lastAttemptedAt: string | null;
  lastSuccessfulBlock: bigint;
  lastSuccessfulAt: string | null;
  chainHeadSeen: bigint;
  lagBlocks: bigint;
  phase: SyncPhase;
  status: SyncStatus;
  lastError: string | null;
};

const defaultSyncHealth: SyncHealthState = {
  lastAttemptedBlock: 0n,
  lastAttemptedAt: null,
  lastSuccessfulBlock: 0n,
  lastSuccessfulAt: null,
  chainHeadSeen: 0n,
  lagBlocks: 0n,
  phase: "idle",
  status: "idle",
  lastError: null,
};

const syncKeyMap = {
  lastAttemptedBlock: "last_attempted_block",
  lastAttemptedAt: "last_attempted_at",
  lastSuccessfulBlock: "last_successful_block",
  lastSuccessfulAt: "last_successful_at",
  chainHeadSeen: "chain_head_seen",
  lagBlocks: "lag_blocks",
  phase: "phase",
  status: "status",
  lastError: "last_error",
} as const;

async function upsertSyncStateValue(key: string, value: string) {
  await dbRun(
    `
      INSERT INTO sync_state (key, value)
      VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `,
    [key, value]
  );
}

export async function patchSyncHealthState(patch: Partial<SyncHealthState>): Promise<void> {
  if (patch.lastAttemptedBlock !== undefined) {
    await upsertSyncStateValue(syncKeyMap.lastAttemptedBlock, patch.lastAttemptedBlock.toString());
  }

  if (patch.lastAttemptedAt !== undefined) {
    await upsertSyncStateValue(syncKeyMap.lastAttemptedAt, patch.lastAttemptedAt ?? "");
  }

  if (patch.lastSuccessfulBlock !== undefined) {
    await upsertSyncStateValue(syncKeyMap.lastSuccessfulBlock, patch.lastSuccessfulBlock.toString());
    // Backward-compatible key used by existing endpoints.
    await upsertSyncStateValue("last_synced_block", patch.lastSuccessfulBlock.toString());
  }

  if (patch.lastSuccessfulAt !== undefined) {
    await upsertSyncStateValue(syncKeyMap.lastSuccessfulAt, patch.lastSuccessfulAt ?? "");
  }

  if (patch.chainHeadSeen !== undefined) {
    await upsertSyncStateValue(syncKeyMap.chainHeadSeen, patch.chainHeadSeen.toString());
  }

  if (patch.lagBlocks !== undefined) {
    await upsertSyncStateValue(syncKeyMap.lagBlocks, patch.lagBlocks.toString());
  }

  if (patch.phase !== undefined) {
    await upsertSyncStateValue(syncKeyMap.phase, patch.phase);
  }

  if (patch.status !== undefined) {
    await upsertSyncStateValue(syncKeyMap.status, patch.status);
  }

  if (patch.lastError !== undefined) {
    await upsertSyncStateValue(syncKeyMap.lastError, patch.lastError ?? "");
  }
}

export async function getSyncHealthState(): Promise<SyncHealthState> {
  const rows = await dbAll<{ key: string; value: string }>("SELECT key, value FROM sync_state");
  const map = new Map(rows.map((row) => [row.key, row.value]));

  const fallbackSyncedBlock = map.get("last_synced_block") ?? "0";
  const successfulBlockRaw = map.get(syncKeyMap.lastSuccessfulBlock) ?? fallbackSyncedBlock;

  return {
    lastAttemptedBlock: BigInt(map.get(syncKeyMap.lastAttemptedBlock) ?? successfulBlockRaw ?? "0"),
    lastAttemptedAt: map.get(syncKeyMap.lastAttemptedAt) || null,
    lastSuccessfulBlock: BigInt(successfulBlockRaw),
    lastSuccessfulAt: map.get(syncKeyMap.lastSuccessfulAt) || null,
    chainHeadSeen: BigInt(map.get(syncKeyMap.chainHeadSeen) ?? successfulBlockRaw ?? "0"),
    lagBlocks: BigInt(map.get(syncKeyMap.lagBlocks) ?? "0"),
    phase: (map.get(syncKeyMap.phase) as SyncPhase | undefined) ?? defaultSyncHealth.phase,
    status: (map.get(syncKeyMap.status) as SyncStatus | undefined) ?? defaultSyncHealth.status,
    lastError: map.get(syncKeyMap.lastError) || null,
  };
}

export async function getLastSyncedBlock(): Promise<bigint> {
  return (await getSyncHealthState()).lastSuccessfulBlock;
}

// The factory cannot emit events before its deployment block, so any persisted
// sync cursor below deployBlock-1 is invalid by construction: either a fresh
// database (cursor 0) or a cursor poisoned by a lagging load-balanced RPC node.
// Reseeding to deployBlock-1 is always safe — event ingestion is idempotent.
export async function repairSyncCursor(manifestDeployBlock: bigint): Promise<boolean> {
  if (manifestDeployBlock <= 0n) {
    return false;
  }

  const seedCursor = manifestDeployBlock - 1n;
  if ((await getSyncHealthState()).lastSuccessfulBlock >= seedCursor) {
    return false;
  }

  await patchSyncHealthState({ lastSuccessfulBlock: seedCursor });
  return true;
}

export async function setLastSyncedBlock(blockNumber: bigint): Promise<void> {
  await patchSyncHealthState({
    lastSuccessfulBlock: blockNumber,
    chainHeadSeen: blockNumber,
    lagBlocks: 0n,
    lastSuccessfulAt: new Date().toISOString(),
    phase: "persist_outcome",
    status: "healthy",
    lastError: null,
  });
}
