import { SchedulerError } from "../errors";

export const DEFAULT_DEEPSEEK_MODEL = "deepseek-flash";
export const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_CLASSIFIER_CONFIDENCE_THRESHOLD = 0.6;
export const DEFAULT_CLASSIFIER_MAX_TOKENS = 700;
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 30_000;
export const DEFAULT_EVAL_BUDGET_USD = 0.5;
export const HARD_EVAL_BUDGET_USD = 0.5;

export interface ClassifierConfig {
  apiKey: string;
  model: string;
  baseURL: string;
  confidenceThreshold: number;
  maxTokens: number;
  timeoutMs: number;
}

function parseBoundedNumber(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new SchedulerError(
      "CLASSIFIER_CONFIG",
      `${name} must be a number between ${min} and ${max} (received "${raw}")`,
      500,
    );
  }
  return value;
}

export function getClassifierConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ClassifierConfig {
  return {
    apiKey: env.DEEPSEEK_API_KEY?.trim() ?? "",
    model: env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL,
    baseURL: env.DEEPSEEK_BASE_URL?.trim() || DEFAULT_DEEPSEEK_BASE_URL,
    confidenceThreshold: parseBoundedNumber(
      env.CLASSIFIER_CONFIDENCE_THRESHOLD,
      DEFAULT_CLASSIFIER_CONFIDENCE_THRESHOLD,
      "CLASSIFIER_CONFIDENCE_THRESHOLD",
      0,
      1,
    ),
    maxTokens: Math.round(
      parseBoundedNumber(
        env.CLASSIFIER_MAX_TOKENS,
        DEFAULT_CLASSIFIER_MAX_TOKENS,
        "CLASSIFIER_MAX_TOKENS",
        100,
        8192,
      ),
    ),
    timeoutMs: Math.round(
      parseBoundedNumber(
        env.CLASSIFIER_TIMEOUT_MS,
        DEFAULT_CLASSIFIER_TIMEOUT_MS,
        "CLASSIFIER_TIMEOUT_MS",
        1000,
        120_000,
      ),
    ),
  };
}

export function getEvalBudgetUsd(
  env: Record<string, string | undefined> = process.env,
): number {
  const requested = parseBoundedNumber(
    env.EVAL_BUDGET_USD,
    DEFAULT_EVAL_BUDGET_USD,
    "EVAL_BUDGET_USD",
    0.001,
    10,
  );
  // The assignment hard-stops the evaluation at $0.50; never allow a larger cap.
  return Math.min(requested, HARD_EVAL_BUDGET_USD);
}
