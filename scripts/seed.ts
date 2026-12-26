import path from "node:path";

import { config } from "dotenv";

const root = process.cwd();
config({ path: path.join(root, ".env.local"), quiet: true });
config({ path: path.join(root, ".env"), quiet: true });

const { loadSeedPlanFromFixtures } = await import("../lib/fixtures");
const { describeDatabaseUrl, seedPlanToDatabase } = await import("../db/seed");

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is not set. Copy .env.example to .env.local, or run `vercel env pull`.",
    );
  }

  const plan = loadSeedPlanFromFixtures(root);
  const summary = await seedPlanToDatabase(plan, databaseUrl);

  console.log("Seed complete");
  console.log(`  database        : ${describeDatabaseUrl(databaseUrl)}`);
  console.log(`  playbook steps  : ${summary.playbookStepCount} (all invoices start as NEW)`);
  console.log(`  invoices        : ${summary.invoiceCount}`);
  console.log(`  customers       : ${summary.customerCount}`);
  console.log(`  contact emails  : ${summary.emailMode}`);
  console.log(`  sample alias    : ${plan.invoices[0]?.contactEmail ?? "-"}`);
}

try {
  await main();
} catch (error) {
  console.error(`Seed failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
