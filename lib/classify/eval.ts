import { z } from "zod";

import { buildSampleReplyMessage, parseSampleReplies } from "../inbound/sample-fixtures";
import type { SampleReplyFixture } from "../inbound/sample-fixtures";
import { REPLY_CLASSIFICATIONS, type ReplyClassification } from "../domain";
import { resolvePromisedDate } from "./dates";
import { reservePerReplyBudgetUsd } from "./pricing";
import type {
  ClassificationResult,
  ClassifierInvoiceContext,
  ClassifyReplyInput,
  ReplyClassifier,
} from "./types";

/** Reference receipt time for the 41 sample replies: Fri 25 Dec 2026 09:00 IST. */
export const EVAL_RECEIVED_AT = "2026-12-25T09:00:00+05:30";

export const expectedReplySchema = z.object({
  number: z.number().int().positive(),
  customer: z.string().min(1),
  classification: z.enum(REPLY_CLASSIFICATIONS),
  target_invoices: z.array(z.string().min(1)).min(1),
  promised_date_raw: z.string().nullable(),
  promised_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable(),
  promised_date_approximate: z.boolean(),
  promised_date_past: z.boolean(),
  promised_amount_inr: z.number().int().nonnegative().nullable(),
  paid_claim_amount_inr: z.number().int().nonnegative().nullable(),
  secondary_signals: z.array(z.string()),
  note: z.string().optional(),
});

export type ExpectedReply = z.infer<typeof expectedReplySchema>;

export interface EvalInvoiceSeed {
  invoiceNo: string;
  customerName: string;
  contactName?: string | null;
  contactEmail: string;
  amountInr: number;
  dueDate: string;
  invoiceDate: string;
  status?: string;
}

export interface EvalCase {
  number: number;
  expected: ExpectedReply;
  fixture: SampleReplyFixture;
  input: ClassifyReplyInput;
}

export interface EvalCaseOutcome {
  number: number;
  expected: ExpectedReply;
  ok: boolean;
  error?: string;
  actual: {
    classification: ReplyClassification | null;
    confidence: number | null;
    targetInvoices: string[];
    promisedDateRaw: string | null;
    promisedDate: string | null;
    promisedDateApproximate: boolean | null;
    promisedDatePast: boolean | null;
    promisedAmountInr: number | null;
    paidClaimAmountInr: number | null;
    secondarySignals: string[];
    needsReview: boolean;
    fallback: string;
    costUsd: number;
    attempts: number;
  };
  checks: {
    classification: boolean;
    targetInvoices: boolean;
    promisedDate: boolean;
    amounts: boolean;
    secondarySignals: boolean;
  };
}

export interface EvalSummary {
  totalCases: number;
  evaluated: number;
  complete: boolean;
  passed: boolean;
  budgetUsd: number;
  spentUsd: number;
  stoppedForBudget: boolean;
  correctClassification: number;
  correctTargetInvoices: number;
  correctPromisedDate: number;
  correctAmounts: number;
  correctSecondarySignals: number;
  classificationAccuracy: number;
  targetInvoiceAccuracy: number;
  promisedDateAccuracy: number;
  amountAccuracy: number;
  secondarySignalAccuracy: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  outcomes: EvalCaseOutcome[];
  failures: EvalCaseOutcome[];
}

export function parseExpectedReplies(input: unknown): ExpectedReply[] {
  const array = Array.isArray(input) ? input : [];
  return z.array(expectedReplySchema).parse(array);
}

/**
 * Build the 41 evaluation inputs from the parsed sample fixtures, hand
 * labels, and seeded invoice rows (pass the fixture-loaded SeedPlan invoices).
 */
export function buildEvalCases(
  fixtures: SampleReplyFixture[],
  expectedList: ExpectedReply[],
  invoices: EvalInvoiceSeed[],
): EvalCase[] {
  const fixtureByNumber = new Map(fixtures.map((fixture) => [fixture.number, fixture]));
  const expectedByNumber = new Map(expectedList.map((item) => [item.number, item]));
  const invoiceByNo = new Map(invoices.map((invoice) => [invoice.invoiceNo, invoice]));
  const cases: EvalCase[] = [];

  for (const fixture of fixtures) {
    const expected = expectedByNumber.get(fixture.number);
    if (!expected) {
      throw new Error(`tests/replies.expected.json is missing sample #${fixture.number}`);
    }
    if (expected.customer !== fixture.customerName) {
      throw new Error(
        `expected #${fixture.number}: customer "${expected.customer}" != fixture "${fixture.customerName}"`,
      );
    }
    const expectedInvoices = [...expected.target_invoices].map((no) => no.toUpperCase()).sort();
    const fixtureInvoices = [...fixture.invoiceNos].map((no) => no.toUpperCase()).sort();
    if (JSON.stringify(expectedInvoices) !== JSON.stringify(fixtureInvoices)) {
      throw new Error(
        `expected #${fixture.number}: target invoices ${expected.target_invoices.join(",")} != fixture ${fixture.invoiceNos.join(",")}`,
      );
    }

    const contextInvoices: ClassifierInvoiceContext[] = fixture.invoiceNos.map((invoiceNo) => {
      const invoice = invoiceByNo.get(invoiceNo);
      if (!invoice) throw new Error(`sample #${fixture.number}: unknown invoice ${invoiceNo}`);
      if (invoice.customerName !== fixture.customerName) {
        throw new Error(
          `sample #${fixture.number}: ${invoiceNo} belongs to ${invoice.customerName}, not ${fixture.customerName}`,
        );
      }
      return {
        invoiceNo: invoice.invoiceNo,
        customerName: invoice.customerName,
        amountInr: invoice.amountInr,
        dueDate: invoice.dueDate,
        invoiceDate: invoice.invoiceDate,
        status: invoice.status ?? "chasing",
        contactName: invoice.contactName ?? null,
      };
    });

    const built = buildSampleReplyMessage(fixture, {
      invoices: invoices.map((invoice) => ({
        invoiceNo: invoice.invoiceNo,
        customerName: invoice.customerName,
        contactName: invoice.contactName ?? undefined,
        contactEmail: invoice.contactEmail,
      })),
      includeThread: true,
    });

    cases.push({
      number: fixture.number,
      expected,
      fixture,
      input: {
        from: built.from,
        subject: built.subject ?? `Re: Payment reminder: ${fixture.invoiceNos[0]}`,
        body: fixture.body,
        receivedAt: EVAL_RECEIVED_AT,
        invoices: contextInvoices,
      },
    });
  }

  const extraExpected = expectedList.filter((item) => !fixtureByNumber.has(item.number));
  if (extraExpected.length > 0) {
    throw new Error(
      `expected replies not found in sample_replies.md: #${extraExpected.map((item) => item.number).join(", #")}`,
    );
  }
  return cases.sort((a, b) => a.number - b.number);
}

/** Validate hand labels + deterministic date resolution before spending money. */
export function validateEvalCases(cases: EvalCase[]): string[] {
  const errors: string[] = [];
  const expectedNumbers = Array.from({ length: 41 }, (_, index) => index + 1);
  const actualNumbers = cases.map((item) => item.number);
  if (JSON.stringify(actualNumbers) !== JSON.stringify(expectedNumbers)) {
    errors.push(
      `Expected all 41 sample replies in order; got ${actualNumbers.length} (${actualNumbers.join(",") || "none"})`,
    );
  }
  for (const item of cases) {
    const receivedAt = new Date(item.input.receivedAt);
    const label = `#${item.number}`;
    const resolved = item.expected.promised_date_raw
      ? resolvePromisedDate(item.expected.promised_date_raw, receivedAt)
      : null;
    const resolvedDate = resolved?.date ?? null;
    if (resolvedDate !== item.expected.promised_date) {
      errors.push(
        `${label}: raw date ${JSON.stringify(item.expected.promised_date_raw)} resolves to ${resolvedDate}, expected ${item.expected.promised_date}`,
      );
    }
    if ((resolved?.approximate ?? false) !== item.expected.promised_date_approximate) {
      errors.push(
        `${label}: approximate flag ${resolved?.approximate ?? false} != expected ${item.expected.promised_date_approximate}`,
      );
    }
    if ((resolved?.isPast ?? false) !== item.expected.promised_date_past) {
      errors.push(
        `${label}: past flag ${resolved?.isPast ?? false} != expected ${item.expected.promised_date_past}`,
      );
    }
    if (item.expected.target_invoices.length !== item.input.invoices.length) {
      errors.push(`${label}: target_invoices and invoice context length mismatch`);
    }
  }
  return errors;
}

function sameStringSet(actual: string[], expected: string[]): boolean {
  const a = [...new Set(actual.map((value) => value.toUpperCase()))].sort();
  const b = [...new Set(expected.map((value) => value.toUpperCase()))].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function secondarySignalsCorrect(actual: string[], expected: string[]): boolean {
  const set = new Set(actual.map((value) => value.toLowerCase()));
  return expected.every((signal) => set.has(signal.toLowerCase()));
}

export function evaluateOutcome(
  expected: ExpectedReply,
  actual: ClassificationResult,
): EvalCaseOutcome["checks"] {
  return {
    classification: actual.classification === expected.classification,
    targetInvoices: sameStringSet(actual.targetInvoices, expected.target_invoices),
    promisedDate:
      actual.promisedDate === expected.promised_date &&
      actual.promisedDateApproximate === expected.promised_date_approximate &&
      actual.promisedDatePast === expected.promised_date_past,
    amounts:
      actual.promisedAmountInr === expected.promised_amount_inr &&
      actual.paidClaimAmountInr === expected.paid_claim_amount_inr,
    secondarySignals: secondarySignalsCorrect(
      actual.secondarySignals,
      expected.secondary_signals,
    ),
  };
}

export interface RunEvaluationOptions {
  cases: EvalCase[];
  classifier: ReplyClassifier;
  budgetUsd?: number;
  /** Conservative per-reply budget reservation (default from max output tokens). */
  reservePerReplyUsd?: number;
  maxTokens?: number;
  log?: (line: string) => void;
}

/**
 * Run the 41-reply evaluation with a hard per-run budget. Classification and
 * target-invoice accuracy gate `passed` (>=95% and 100%); date/amount/signal
 * accuracy are reported alongside token usage and running cost.
 */
export async function runEvaluation(options: RunEvaluationOptions): Promise<EvalSummary> {
  const budgetUsd = options.budgetUsd ?? 0.5;
  const reserve =
    options.reservePerReplyUsd ?? reservePerReplyBudgetUsd(options.maxTokens ?? 700);
  const outcomes: EvalCaseOutcome[] = [];
  let spentUsd = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalTokens = 0;
  let stoppedForBudget = false;

  const emptyActual = (
    overrides: Partial<EvalCaseOutcome["actual"]> = {},
  ): EvalCaseOutcome["actual"] => ({
    classification: null,
    confidence: null,
    targetInvoices: [],
    promisedDateRaw: null,
    promisedDate: null,
    promisedDateApproximate: null,
    promisedDatePast: null,
    promisedAmountInr: null,
    paidClaimAmountInr: null,
    secondarySignals: [],
    needsReview: true,
    fallback: "not_run",
    costUsd: 0,
    attempts: 0,
    ...overrides,
  });

  for (const item of options.cases) {
    if (spentUsd + reserve > budgetUsd + 1e-12) {
      stoppedForBudget = true;
      options.log?.(
        `Budget hard-stop before #${item.number}: spent $${spentUsd.toFixed(6)} + reserve $${reserve.toFixed(6)} would exceed $${budgetUsd.toFixed(2)}`,
      );
      break;
    }

    let actual: ClassificationResult;
    try {
      actual = await options.classifier.classify(item.input);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedOutcome: EvalCaseOutcome = {
        number: item.number,
        expected: item.expected,
        ok: false,
        error: message,
        actual: emptyActual({ fallback: "error" }),
        checks: {
          classification: false,
          targetInvoices: false,
          promisedDate: false,
          amounts: false,
          secondarySignals: false,
        },
      };
      outcomes.push(failedOutcome);
      options.log?.(`#${item.number} ERROR: ${message}`);
      continue;
    }

    const cost = Math.max(0, actual.usage.costUsd || 0);
    spentUsd += cost;
    totalPromptTokens += actual.usage.promptTokens;
    totalCompletionTokens += actual.usage.completionTokens;
    totalTokens += actual.usage.totalTokens;

    const checks = evaluateOutcome(item.expected, actual);
    const ok = Object.values(checks).every(Boolean);
    const outcome: EvalCaseOutcome = {
      number: item.number,
      expected: item.expected,
      ok,
      actual: {
        classification: actual.classification,
        confidence: actual.confidence,
        targetInvoices: actual.targetInvoices,
        promisedDateRaw: actual.promisedDateRaw,
        promisedDate: actual.promisedDate,
        promisedDateApproximate: actual.promisedDateApproximate,
        promisedDatePast: actual.promisedDatePast,
        promisedAmountInr: actual.promisedAmountInr,
        paidClaimAmountInr: actual.paidClaimAmountInr,
        secondarySignals: actual.secondarySignals,
        needsReview: actual.needsReview,
        fallback: actual.fallback,
        costUsd: cost,
        attempts: actual.attempts,
      },
      checks,
    };
    outcomes.push(outcome);
    options.log?.(
      `#${String(item.number).padStart(2, "0")} ${ok ? "PASS" : "FAIL"} ${actual.classification} (${actual.confidence.toFixed(2)}) target=${actual.targetInvoices.join(",") || "-"} date=${actual.promisedDate ?? "-"} cost=$${cost.toFixed(6)} running=$${spentUsd.toFixed(6)}`,
    );

    if (spentUsd > budgetUsd + 1e-12) {
      stoppedForBudget = true;
      options.log?.(
        `Budget hard-stop after #${item.number}: spent $${spentUsd.toFixed(6)} exceeds $${budgetUsd.toFixed(2)}`,
      );
      break;
    }
  }

  const totalCases = options.cases.length;
  const evaluated = outcomes.length;
  const count = (key: keyof EvalCaseOutcome["checks"]) =>
    outcomes.filter((outcome) => outcome.checks[key]).length;
  const correctClassification = count("classification");
  const correctTargetInvoices = count("targetInvoices");
  const correctPromisedDate = count("promisedDate");
  const correctAmounts = count("amounts");
  const correctSecondarySignals = count("secondarySignals");
  const denominator = Math.max(1, totalCases);
  const classificationAccuracy = correctClassification / denominator;
  const targetInvoiceAccuracy = correctTargetInvoices / denominator;
  const promisedDateAccuracy = correctPromisedDate / denominator;
  const amountAccuracy = correctAmounts / denominator;
  const secondarySignalAccuracy = correctSecondarySignals / denominator;
  const complete = evaluated === totalCases;
  const passed =
    complete &&
    !stoppedForBudget &&
    classificationAccuracy >= 0.95 &&
    targetInvoiceAccuracy === 1;

  return {
    totalCases,
    evaluated,
    complete,
    passed,
    budgetUsd,
    spentUsd,
    stoppedForBudget,
    correctClassification,
    correctTargetInvoices,
    correctPromisedDate,
    correctAmounts,
    correctSecondarySignals,
    classificationAccuracy,
    targetInvoiceAccuracy,
    promisedDateAccuracy,
    amountAccuracy,
    secondarySignalAccuracy,
    totalPromptTokens,
    totalCompletionTokens,
    totalTokens,
    totalCostUsd: spentUsd,
    outcomes,
    failures: outcomes.filter((outcome) => !outcome.ok),
  };
}

export function formatEvalSummary(summary: EvalSummary): string {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const lines = [
    `Replies evaluated: ${summary.evaluated}/${summary.totalCases}${summary.stoppedForBudget ? " (HARD-STOPPED BY BUDGET)" : ""}`,
    `Classification accuracy: ${summary.correctClassification}/${summary.totalCases} (${pct(summary.classificationAccuracy)}) — gate >=95%`,
    `Target invoices accuracy: ${summary.correctTargetInvoices}/${summary.totalCases} (${pct(summary.targetInvoiceAccuracy)}) — gate 100%`,
    `Promised date accuracy: ${summary.correctPromisedDate}/${summary.totalCases} (${pct(summary.promisedDateAccuracy)})`,
    `Amount accuracy: ${summary.correctAmounts}/${summary.totalCases} (${pct(summary.amountAccuracy)})`,
    `Secondary signals: ${summary.correctSecondarySignals}/${summary.totalCases} (${pct(summary.secondarySignalAccuracy)})`,
    `Tokens: prompt ${summary.totalPromptTokens}, completion ${summary.totalCompletionTokens}, total ${summary.totalTokens}`,
    `Estimated cost: $${summary.totalCostUsd.toFixed(6)} / $${summary.budgetUsd.toFixed(2)} cap`,
    `Result: ${summary.passed ? "PASS" : "FAIL"}`,
  ];
  if (summary.failures.length > 0) {
    lines.push("Failures:");
    for (const failure of summary.failures) {
      const expected = failure.expected;
      const actual = failure.actual;
      lines.push(
        `  #${failure.number}: expected ${expected.classification} ${expected.target_invoices.join(",")} date=${expected.promised_date ?? "-"} amounts=${expected.promised_amount_inr ?? "-"}/${expected.paid_claim_amount_inr ?? "-"}; got ${failure.error ?? `${actual.classification} ${actual.targetInvoices.join(",") || "-"} date=${actual.promisedDate ?? "-"} amounts=${actual.promisedAmountInr ?? "-"}/${actual.paidClaimAmountInr ?? "-"}`} [${Object.entries(failure.checks)
          .filter(([, ok]) => !ok)
          .map(([name]) => name)
          .join(", ")}]`,
      );
    }
  }
  return lines.join("\n");
}

/** Helper for tests/scripts: parse fixtures + JSON labels into cases. */
export function loadEvalCasesFromSources(options: {
  sampleMarkdown: string;
  expectedJson: unknown;
  invoices: EvalInvoiceSeed[];
}): EvalCase[] {
  const fixtures = parseSampleReplies(options.sampleMarkdown);
  const expected = parseExpectedReplies(options.expectedJson);
  return buildEvalCases(fixtures, expected, options.invoices);
}
