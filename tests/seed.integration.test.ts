import path from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seedPlanToDatabase } from "../db/seed";
import { loadSeedPlanFromFixtures } from "../lib/fixtures";

/**
 * Destructive integration test: it TRUNCATEs the database in TEST_DATABASE_URL.
 * Skipped unless TEST_DATABASE_URL is set explicitly (never point it at data
 * you care about). Example:
 *   TEST_DATABASE_URL=postgresql://... npm test
 */
const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const root = process.cwd();

describeDb("seed against a real Postgres database", () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: testUrl, max: 1 });
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: path.join(root, "drizzle") });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("migrates and seeds 43 NEW invoices, 3 steps, 20 customers; rerun is idempotent", async () => {
    const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@verify.test" });
    expect(plan.summary.invoiceCount).toBe(43);

    const first = await seedPlanToDatabase(plan, testUrl!);
    expect(first.customerCount).toBe(20);
    expect(first.playbookStepCount).toBe(3);
    expect(first.emailSources.test_inbox_alias).toBe(20);

    const snapshot = async () => {
      const counts = await pool.query<{
        invoices: string;
        customers: string;
        steps: string;
        new_invoices: string;
      }>(`
        select
          (select count(*) from invoices) as invoices,
          (select count(distinct customer_name) from invoices) as customers,
          (select count(*) from playbook_steps) as steps,
          (select count(*) from invoices where status = 'new') as new_invoices
      `);
      return counts.rows[0];
    };

    expect(await snapshot()).toEqual({
      invoices: "43",
      customers: "20",
      steps: "3",
      new_invoices: "43",
    });

    const { rows: invoiceRows } = await pool.query<{
      invoice_no: string;
      amount_inr: string;
      due_date: string;
      contact_email: string;
      status: string;
      attention_reason: string | null;
      chase_started_at: Date | null;
      attached_at: Date | null;
    }>(
      `select invoice_no, amount_inr, to_char(due_date, 'YYYY-MM-DD') as due_date,
              contact_email, status, attention_reason, chase_started_at, attached_at
       from invoices where invoice_no = 'INV-101'`,
    );
    expect(invoiceRows).toHaveLength(1);
    expect(invoiceRows[0]).toMatchObject({
      invoice_no: "INV-101",
      amount_inr: "75090",
      due_date: "2026-11-30",
      contact_email: "agent+sharma-traders@verify.test",
      status: "new",
      attention_reason: null,
      chase_started_at: null,
      attached_at: null,
    });

    const { rows: stepRows } = await pool.query<{ step: number; day: number; name: string }>(
      "select step, day, name from playbook_steps order by step",
    );
    expect(stepRows).toEqual([
      { step: 1, day: 0, name: "Reminder" },
      { step: 2, day: 3, name: "Follow-up" },
      { step: 3, day: 7, name: "Final notice" },
    ]);

    // Re-running the seed replaces, never duplicates.
    await seedPlanToDatabase(plan, testUrl!);
    expect(await snapshot()).toEqual({
      invoices: "43",
      customers: "20",
      steps: "3",
      new_invoices: "43",
    });
  });

  it("enforces status and attention-reason constraints in the database", async () => {
    await expect(
      pool.query("update invoices set status = 'bogus' where invoice_no = 'INV-101'"),
    ).rejects.toThrow(/invoices_status_ck/);

    await expect(
      pool.query(
        "update invoices set attention_reason = 'no_reply' where invoice_no = 'INV-101'",
      ),
    ).rejects.toThrow(/invoices_attached_needs_reason_ck/);

    await expect(
      pool.query(
        "update invoices set attention_reason = 'dispute', attached_at = now() where invoice_no = 'INV-101'",
      ),
    ).resolves.toBeDefined();

    await pool.query(
      "update invoices set attention_reason = null, attached_at = null where invoice_no = 'INV-101'",
    );
  });
});
