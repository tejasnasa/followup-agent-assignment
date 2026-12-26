import { sql } from "drizzle-orm";

import type { DbTransaction } from "../../db";
import { TICK_LOCK_KEY } from "./constants";

/** Blocking transaction-scoped advisory lock for admin operations/tests. */
export async function lockForAdmin(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${TICK_LOCK_KEY}::bigint)`);
}

/**
 * Non-blocking transaction-scoped advisory lock for ticks. Returns false when
 * another tick/admin operation is already in flight, so the caller can skip
 * instead of queueing work inside a serverless request.
 */
export async function tryLockForTick(tx: DbTransaction): Promise<boolean> {
  const result = await tx.execute(
    sql`select pg_try_advisory_xact_lock(${TICK_LOCK_KEY}::bigint) as locked`,
  );
  const rows = (result as unknown as { rows?: Array<{ locked?: boolean }> }).rows;
  return rows?.[0]?.locked === true;
}
