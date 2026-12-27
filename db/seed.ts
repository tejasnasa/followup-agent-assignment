import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import type { SeedPlan } from "../lib/seed-plan";
import * as schema from "./schema";
import { invoices, playbookSteps } from "./schema";

/**
 * Replace every row in the app tables with the given seed plan.
 * Runs in one transaction, so a failed seed leaves the previous state intact.
 */
export async function seedPlanToDatabase(
  plan: SeedPlan,
  databaseUrl: string,
): Promise<SeedPlan["summary"]> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const db = drizzle(pool, { schema });
    await db.transaction(async (tx) => {
      // CASCADE covers the FK dependants; listing them is documentation.
      await tx.execute(
        sql`truncate table activity_log, reply_matches, reply_analysis, promise_schedule, email_messages, invoices, playbook_steps, runs restart identity cascade`,
      );

      await tx.insert(playbookSteps).values(
        plan.playbookSteps.map((step) => ({
          step: step.step,
          name: step.name,
          day: step.day,
          subject: step.subject,
          body: step.body,
        })),
      );

      await tx.insert(invoices).values(
        plan.invoices.map((invoice) => ({
          invoiceNo: invoice.invoiceNo,
          customerName: invoice.customerName,
          contactName: invoice.contactName,
          contactEmail: invoice.contactEmail,
          invoiceDate: invoice.invoiceDate,
          dueDate: invoice.dueDate,
          amountInr: invoice.amountInr,
          status: "new" as const,
          attentionReason: null,
          chaseStartedAt: null,
          attachedAt: null,
          closedNote: null,
        })),
      );
    });
    return plan.summary;
  } finally {
    await pool.end();
  }
}

/** Describe a connection URL without leaking credentials. */
export function describeDatabaseUrl(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    return `${url.hostname}${url.port ? `:${url.port}` : ""}${url.pathname}`;
  } catch {
    return "(configured)";
  }
}
