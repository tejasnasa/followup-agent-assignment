import OpenAI from "openai";

import { SchedulerError } from "../errors";
import type { ReplyClassification } from "../domain";
import {
  DEFAULT_CLASSIFIER_CONFIDENCE_THRESHOLD,
  DEFAULT_CLASSIFIER_MAX_TOKENS,
  getClassifierConfigFromEnv,
  type ClassifierConfig,
} from "./config";
import { resolvePromisedDate, type ResolvedPromisedDate } from "./dates";
import {
  addTokenUsage,
  computeUsageCostUsd,
  emptyTokenUsage,
} from "./pricing";
import { buildClassifierMessages } from "./prompt";
import {
  parseModelClassificationOutput,
  type ModelClassificationOutput,
} from "./schema";
import type {
  ClassificationResult,
  ClassifierChatMessage,
  ClassifierFallback,
  ClassifierModelClient,
  ClassifierUsage,
  ClassifyReplyInput,
  CompletionResult,
  ModelTokenUsage,
  ReplyClassifier,
} from "./types";

const MAX_ATTEMPTS = 2;

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeClientUsage(
  usage: Record<string, unknown> | null | undefined,
): ModelTokenUsage | undefined {
  if (!usage) return undefined;
  const promptTokens = numberOrUndefined(usage.prompt_tokens) ?? 0;
  const completionTokens = numberOrUndefined(usage.completion_tokens) ?? 0;
  const totalTokens =
    numberOrUndefined(usage.total_tokens) ?? promptTokens + completionTokens;
  const details =
    typeof usage.prompt_tokens_details === "object" && usage.prompt_tokens_details !== null
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const hit =
    numberOrUndefined(usage.prompt_cache_hit_tokens) ??
    numberOrUndefined(details?.cached_tokens);
  const miss = numberOrUndefined(usage.prompt_cache_miss_tokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(hit !== undefined ? { promptCacheHitTokens: hit } : {}),
    ...(miss !== undefined ? { promptCacheMissTokens: miss } : {}),
  };
}

/**
 * Real transport: OpenAI SDK pointed at DeepSeek's OpenAI-compatible endpoint.
 * `thinking: { type: "disabled" }` keeps classification fast and cheap (the
 * current `deepseek-flash` model otherwise defaults to high-effort thinking).
 */
export class OpenAiClassifierModelClient implements ClassifierModelClient {
  private readonly client: OpenAI;

  constructor(options: { apiKey: string; baseURL: string; timeoutMs: number }) {
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL,
      timeout: options.timeoutMs,
      // Our classifier owns the single retry; disable SDK hidden retries so
      // call counts and the eval budget stay exact.
      maxRetries: 0,
    });
  }

  async complete(input: {
    model: string;
    messages: ClassifierChatMessage[];
    maxTokens: number;
    temperature?: number;
    responseFormat: "json_object";
  }): Promise<CompletionResult> {
    const params = {
      model: input.model,
      messages: input.messages,
      response_format: { type: input.responseFormat },
      temperature: input.temperature ?? 0,
      max_tokens: input.maxTokens,
      thinking: { type: "disabled" },
    };
    const completion = await this.client.chat.completions.create(
      params as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
    );
    const choice = completion.choices[0];
    const message = choice?.message;
    const content =
      typeof message?.content === "string"
        ? message.content
        : message?.content
          ? JSON.stringify(message.content)
          : "";
    return {
      content,
      usage: normalizeClientUsage(
        completion.usage as unknown as Record<string, unknown> | undefined,
      ),
      finishReason: choice?.finish_reason ?? null,
    };
  }
}

export interface DeepSeekClassifierOptions {
  client: ClassifierModelClient;
  model?: string;
  confidenceThreshold?: number;
  maxTokens?: number;
  /** Clock used for peak/off-peak pricing; injectable for deterministic tests. */
  pricingClock?: () => Date;
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const status =
      "status" in error && typeof (error as { status?: unknown }).status === "number"
        ? ` (HTTP ${(error as { status?: number }).status})`
        : "";
    return `${error.message}${status}`.slice(0, 280);
  }
  return String(error).slice(0, 280);
}

function safeResolveDate(
  raw: string | null,
  receivedAt: Date | string,
): ResolvedPromisedDate | null {
  const date = receivedAt instanceof Date ? receivedAt : new Date(receivedAt);
  if (Number.isNaN(date.getTime())) return null;
  return resolvePromisedDate(raw, date);
}

interface BuildResultOptions {
  model: string;
  usage: ClassifierUsage;
  attempts: number;
  rawOutput: ModelClassificationOutput | null;
  rawContent: string | null;
  fallback: ClassifierFallback;
  needsReview: boolean;
  errors: string[];
  receivedAt: Date | string;
}

function successResult(
  output: ModelClassificationOutput,
  options: BuildResultOptions,
): ClassificationResult {
  const resolved = safeResolveDate(output.promised_date_raw, options.receivedAt);
  return {
    classification: output.classification,
    confidence: output.confidence,
    targetInvoices: output.target_invoices,
    promisedDateRaw: output.promised_date_raw,
    promisedDate: resolved?.date ?? null,
    promisedDateApproximate: resolved?.approximate ?? false,
    promisedDatePast: resolved?.isPast ?? false,
    promisedAmountInr: output.promised_amount_inr,
    paidClaimAmountInr: output.paid_claim_amount_inr,
    reasonText: output.reason_text,
    secondarySignals: output.secondary_signals,
    quotedEvidence: output.quoted_evidence,
    model: options.model,
    rawOutput: output,
    rawContent: options.rawContent,
    fallback: "none",
    needsReview: false,
    attempts: options.attempts,
    usage: options.usage,
    errors: options.errors,
    resolvedPromisedDate: resolved,
  };
}

/** Build an `other` + needs-review result when the model cannot be used. */
export function fallbackClassificationResult(options: {
  model: string;
  input: ClassifyReplyInput;
  fallback: Exclude<ClassifierFallback, "none">;
  error: string;
  usage?: ClassifierUsage;
  attempts?: number;
  rawOutput?: ModelClassificationOutput | null;
  rawContent?: string | null;
  errors?: string[];
  confidence?: number;
  preserved?: Pick<
    ModelClassificationOutput,
    "target_invoices" | "secondary_signals" | "quoted_evidence" | "reason_text"
  >;
}): ClassificationResult {
  const usage =
    options.usage ??
    ({
      ...emptyTokenUsage(),
      model: options.model,
      calls: 0,
      costUsd: 0,
    } satisfies ClassifierUsage);
  const detail = options.error.trim() || "classification unavailable";
  const lowConfidence = options.fallback === "low_confidence" && options.preserved;
  const reasonText = lowConfidence
    ? `Needs human review (low confidence ${(options.confidence ?? 0).toFixed(2)}): ${options.preserved?.reason_text ?? ""}`.slice(
        0,
        1000,
      )
    : `Needs human review (${detail})`.slice(0, 1000);
  return {
    classification: "other" satisfies ReplyClassification,
    confidence: options.confidence ?? 0,
    targetInvoices: options.preserved?.target_invoices ?? [],
    promisedDateRaw: null,
    promisedDate: null,
    promisedDateApproximate: false,
    promisedDatePast: false,
    promisedAmountInr: null,
    paidClaimAmountInr: null,
    reasonText,
    secondarySignals: options.preserved?.secondary_signals ?? [],
    quotedEvidence: options.preserved?.quoted_evidence ?? "",
    model: options.model,
    rawOutput: options.rawOutput ?? null,
    rawContent: options.rawContent ?? null,
    fallback: options.fallback,
    needsReview: true,
    attempts: options.attempts ?? 0,
    usage,
    errors: options.errors ?? [detail],
    resolvedPromisedDate: null,
  };
}

function retryHint(
  fallback: ClassifierFallback,
  threshold: number,
  lastLow: ModelClassificationOutput | null,
  lastError: string,
): string {
  if (fallback === "low_confidence" && lastLow) {
    return `Your previous JSON had confidence ${lastLow.confidence.toFixed(2)}, below the ${threshold} threshold. Re-read the rules and decide the single best label from the evidence; do not default to "other" when a rule clearly applies. Use a calibrated confidence >= ${threshold} when the rules clearly determine the label.`;
  }
  if (fallback === "provider") {
    return "The previous model call failed. Return the required JSON object for the customer reply below.";
  }
  return `Your previous response was invalid (${lastError}). Return ONLY one valid JSON object with exactly the required keys and types. Amounts and confidence must be JSON numbers (not strings), arrays must be JSON arrays, and unavailable amounts/dates must be null.`;
}

/**
 * Single-call DeepSeek classifier with Zod validation, one retry on schema
 * failure or low confidence, and safe `other` + needs-review fallback.
 */
export class DeepSeekClassifier implements ReplyClassifier {
  readonly model: string;
  private readonly client: ClassifierModelClient;
  private readonly confidenceThreshold: number;
  private readonly maxTokens: number;
  private readonly pricingClock: () => Date;

  constructor(options: DeepSeekClassifierOptions) {
    this.client = options.client;
    this.model = options.model ?? "deepseek-flash";
    this.confidenceThreshold =
      options.confidenceThreshold ?? DEFAULT_CLASSIFIER_CONFIDENCE_THRESHOLD;
    this.maxTokens = options.maxTokens ?? DEFAULT_CLASSIFIER_MAX_TOKENS;
    this.pricingClock = options.pricingClock ?? (() => new Date());
  }

  async classify(input: ClassifyReplyInput): Promise<ClassificationResult> {
    let tokens: ModelTokenUsage = emptyTokenUsage();
    let costUsd = 0;
    let calls = 0;
    const errors: string[] = [];
    let lastRawContent: string | null = null;
    let lastLow: ModelClassificationOutput | null = null;
    let lastFallback: ClassifierFallback = "provider";
    let lastError = "classification unavailable";

    const usageSoFar = (): ClassifierUsage => ({
      ...tokens,
      model: this.model,
      calls,
      costUsd,
    });

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      const retry =
        attempt === 1
          ? undefined
          : retryHint(lastFallback, this.confidenceThreshold, lastLow, lastError);
      const messages = buildClassifierMessages(input, retry);

      let completion: CompletionResult;
      calls += 1;
      try {
        completion = await this.client.complete({
          model: this.model,
          messages,
          maxTokens: this.maxTokens,
          temperature: 0,
          responseFormat: "json_object",
        });
      } catch (error) {
        lastFallback = "provider";
        lastError = `provider error: ${errorText(error)}`;
        errors.push(`attempt ${attempt}: ${lastError}`);
        continue;
      }

      const usedTokens = completion.usage ?? emptyTokenUsage();
      tokens = addTokenUsage(tokens, usedTokens);
      costUsd += computeUsageCostUsd(usedTokens, this.pricingClock());
      lastRawContent = completion.content;

      const parsed = parseModelClassificationOutput(completion.content);
      if (!parsed.ok) {
        lastFallback = "schema";
        lastError = `schema validation failed: ${parsed.error}`;
        lastLow = null;
        errors.push(`attempt ${attempt}: ${lastError}`);
        continue;
      }

      if (parsed.output.confidence < this.confidenceThreshold) {
        lastFallback = "low_confidence";
        lastLow = parsed.output;
        lastError = `low confidence ${parsed.output.confidence.toFixed(2)} below ${this.confidenceThreshold}`;
        errors.push(`attempt ${attempt}: ${lastError}`);
        continue;
      }

      return successResult(parsed.output, {
        model: this.model,
        usage: usageSoFar(),
        attempts: attempt,
        rawOutput: parsed.output,
        rawContent: completion.content,
        fallback: "none",
        needsReview: false,
        errors,
        receivedAt: input.receivedAt,
      });
    }

    const usage = usageSoFar();
    if (lastFallback === "low_confidence" && lastLow) {
      return fallbackClassificationResult({
        model: this.model,
        input,
        fallback: "low_confidence",
        error: lastError,
        confidence: lastLow.confidence,
        preserved: {
          target_invoices: lastLow.target_invoices,
          secondary_signals: lastLow.secondary_signals,
          quoted_evidence: lastLow.quoted_evidence,
          reason_text: lastLow.reason_text,
        },
        rawOutput: lastLow,
        rawContent: lastRawContent,
        usage,
        attempts: calls,
        errors,
      });
    }

    return fallbackClassificationResult({
      model: this.model,
      input,
      fallback: lastFallback === "schema" ? "schema" : "provider",
      error: lastError,
      rawOutput: null,
      rawContent: lastRawContent,
      usage,
      attempts: calls,
      errors,
    });
  }
}

/** Build the production classifier from env. Throws when the key is missing. */
export function createDeepSeekClassifierFromEnv(
  env: Record<string, string | undefined> = process.env,
): DeepSeekClassifier {
  const config: ClassifierConfig = getClassifierConfigFromEnv(env);
  if (!config.apiKey) {
    throw new SchedulerError(
      "CLASSIFIER_CONFIG",
      "DEEPSEEK_API_KEY is required for reply classification",
      500,
    );
  }
  return new DeepSeekClassifier({
    client: new OpenAiClassifierModelClient({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
      timeoutMs: config.timeoutMs,
    }),
    model: config.model,
    confidenceThreshold: config.confidenceThreshold,
    maxTokens: config.maxTokens,
  });
}
