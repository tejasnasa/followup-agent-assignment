import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { buildSeedPlan, type SeedPlan } from "./seed-plan";

export interface FixturePaths {
  invoices: string;
  playbook: string;
  inboxes: string;
}

export function fixturePaths(rootDir: string): FixturePaths {
  const dataDir = path.join(rootDir, "data");
  return {
    invoices: path.join(dataDir, "invoices.csv"),
    playbook: path.join(dataDir, "playbook.json"),
    inboxes: path.join(dataDir, "inboxes.csv"),
  };
}

/**
 * Load the read-only fixtures from data/ (plus optional data/inboxes.csv) and
 * build a seed plan. Nothing here mutates the fixture files.
 */
export function loadSeedPlanFromFixtures(
  rootDir: string,
  options: { testInbox?: string | null } = {},
): SeedPlan {
  const paths = fixturePaths(rootDir);
  const invoicesCsv = readFileSync(paths.invoices, "utf8");
  const playbookJson = readFileSync(paths.playbook, "utf8");
  const inboxesCsv = existsSync(paths.inboxes) ? readFileSync(paths.inboxes, "utf8") : null;
  return buildSeedPlan({
    invoicesCsv,
    playbookJson,
    inboxesCsv,
    testInbox:
      "testInbox" in options ? options.testInbox : (process.env.TEST_INBOX ?? null),
  });
}
