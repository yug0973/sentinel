import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.js";

export type Schema = typeof schema;
export type Db = NodePgDatabase<Schema>;
/** A transaction handle; accepted anywhere a Db is, so repositories compose inside transactions. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type Executor = Db | Tx;

export interface DatabaseOptions {
  readonly url: string;
  /** Maximum pooled connections. Default 10. */
  readonly maxConnections?: number;
  /** Shows up in pg_stat_activity, which makes "which process holds this lock?" answerable. */
  readonly applicationName?: string;
  /** Per-statement timeout in milliseconds. Default 30s; 0 disables. */
  readonly statementTimeoutMs?: number;
  /**
   * Called when an idle pooled connection dies (Postgres restart, failover,
   * pg_terminate_backend). The pool has already discarded the connection and
   * the next query opens a new one; this is for logging. Without a listener
   * node-postgres re-throws the error and takes the process down.
   */
  readonly onConnectionError?: (error: Error) => void;
}

export interface Database {
  readonly db: Db;
  readonly pool: pg.Pool;
  close(): Promise<void>;
}

// Return int8 (bigint, count(*)) as JS numbers. Values in Sentinel (row ids,
// counts) stay far below 2^53; surfacing strings would leak a driver detail
// into every caller.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number.parseInt(value, 10));

export function createDatabase(options: DatabaseOptions): Database {
  const pool = new pg.Pool({
    connectionString: options.url,
    max: options.maxConnections ?? 10,
    application_name: options.applicationName ?? "sentinel",
    statement_timeout: options.statementTimeoutMs ?? 30_000,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  pool.on("error", (error) => {
    options.onConnectionError?.(error);
  });

  const db = drizzle({ client: pool, schema });

  return {
    db,
    pool,
    close: () => pool.end(),
  };
}
