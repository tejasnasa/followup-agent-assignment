import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;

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
