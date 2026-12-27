import { readFileSync } from "node:fs";
import path from "node:path";

import { config } from "dotenv";

const root = process.cwd();
config({ path: path.join(root, ".env.local"), quiet: true });
config({ path: path.join(root, ".env"), quiet: true });

const {
  DeepSeekClassifier,
  OpenAiClassifierModelClient,
  formatEvalSummary,
  getClassifierConfigFromEnv,
  getEvalBudgetUsd,
  loadEvalCasesFromSources,
  runEvaluation,
  validateEvalCases,
} = await import("../lib/classify/index");
const { loadSeedPlanFromFixtures } = await import("../lib/fixtures");

function getArg(args: string[], name: string): string | undefined {
  const prefix = `${name}=`;
  const eq = args.find((arg) => arg.startsWith(prefix));
  if (eq) return eq.slice(prefix.length);
  const index = args.indexOf(name);
  if (index !== -1 && index + 1 < args.length) return args[index + 1];
  return undefined;
}

function usage(): string {
  return [
    "Usage: npm run eval -- [--dry-run] [--model deepseek-flash] [--budget 0.50]",
    "",
    "Runs the single-call DeepSeek classifier against all 41 sample replies from",
    "data/sample_replies.md and tests/replies.expected.json, reporting accuracy,",
    "token usage and running cost. Hard-stops at $0.50.",
    "",
    "  --dry-run   Validate fixtures, labels and date resolution without spending money.",
    "  --model     Override DEEPSEEK_MODEL.",
    "  --budget    Lower the USD cap (maximum 0.50).",
  ].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage());
    return;
  }

  const dryRun = args.includes("--dry-run");
  const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@eval.test" });
  const sampleMarkdown = readFileSync(path.join(root, "data", "sample_replies.md"), "utf8");
  const expectedJson: unknown = JSON.parse(
    readFileSync(path.join(root, "tests", "replies.expected.json"), "utf8"),
  );

  let cases;
  try {
    cases = loadEvalCasesFromSources({
      sampleMarkdown,
      expectedJson,
      invoices: plan.invoices,
    });
  } catch (error) {
    console.error(`eval fixture error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  const validationErrors = validateEvalCases(cases);
  if (validationErrors.length > 0) {
    console.error("eval fixture validation failed:");
    for (const error of validationErrors) console.error(`  - ${error}`);
    process.exitCode = 1;
    return;
  }

  const envConfig = getClassifierConfigFromEnv(process.env);
  const model = getArg(args, "--model")?.trim() || envConfig.model;
  const envBudget = getEvalBudgetUsd(process.env);
  const budgetArg = getArg(args, "--budget");
  let budgetUsd = envBudget;
  if (budgetArg !== undefined) {
    const parsed = Number(budgetArg);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      console.error("--budget must be a positive number");
      process.exitCode = 1;
      return;
    }
    budgetUsd = Math.min(parsed, 0.5);
  }

  if (dryRun) {
    console.log(
      `Dry run OK: ${cases.length} fixtures validated; labels, target invoices and deterministic date resolution agree.`,
    );
    console.log(
      `Live run would call ${model} for ${cases.length} replies with a $${budgetUsd.toFixed(2)} hard cap (approx. max reservation $${(cases.length * 0.0044).toFixed(3)}).`,
    );
    console.log("Set DEEPSEEK_API_KEY in .env.local and run `npm run eval` to spend money.");
    return;
  }

  if (!envConfig.apiKey) {
    console.error(
      "DEEPSEEK_API_KEY is not configured. Add it to .env.local (or the environment) before running live eval.",
    );
    console.error("Use `npm run eval -- --dry-run` to validate the fixtures without an API key.");
    process.exitCode = 1;
    return;
  }

  const classifier = new DeepSeekClassifier({
    client: new OpenAiClassifierModelClient({
      apiKey: envConfig.apiKey,
      baseURL: envConfig.baseURL,
      timeoutMs: envConfig.timeoutMs,
    }),
    model,
    confidenceThreshold: envConfig.confidenceThreshold,
    maxTokens: envConfig.maxTokens,
  });

  console.log(
    `Running live eval: ${cases.length} replies, model ${model}, threshold ${envConfig.confidenceThreshold}, budget cap $${budgetUsd.toFixed(2)}`,
  );
  const summary = await runEvaluation({
    cases,
    classifier,
    budgetUsd,
    maxTokens: envConfig.maxTokens,
    log: (line) => console.log(line),
  });
  console.log("");
  console.log(formatEvalSummary(summary));
  if (!summary.passed) process.exitCode = 1;
}

await main();
