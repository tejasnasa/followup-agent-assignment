import type { ExtractTablesWithRelations } from "drizzle-orm";
import { drizzle, type NodePgDatabase, type NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgTransaction } from "drizzle-orm/pg-core";
import { Pool } from "pg";

import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;

/** A Drizzle transaction on the node-postgres driver (used inside `db.transaction`). */
export type DbTransaction = PgTransaction<
  NodePgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

/** Anything that can run queries: the pool-backed db or an open transaction. */
export type DbExecutor = Database | DbTransaction;

const globalForDb = globalThis as typeof globalThis & {
  __followupPool?: Pool;
  __followupDb?: Database;
};

export function getDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Copy .env.example to .env.local and fill it in (or run `vercel env pull`).",
    );
  }
  return url;
}

/** One pooled client per server process (reused across Next.js dev hot reloads). */
export function getPool(): Pool {
  if (!globalForDb.__followupPool) {
    globalForDb.__followupPool = new Pool({
      connectionString: getDatabaseUrl(),
      max: 5,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 10_000,
    });
  }
  return globalForDb.__followupPool;
}

export function getDb(): Database {
  if (!globalForDb.__followupDb) {
    globalForDb.__followupDb = drizzle(getPool(), { schema });
  }
  return globalForDb.__followupDb;
}

export { schema };
