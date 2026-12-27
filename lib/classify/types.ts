import type { ReplyClassification } from "../domain";
import type { ResolvedPromisedDate } from "./dates";
import type { ModelClassificationOutput } from "./schema";

/** Invoice context passed to the classifier for one reply. */
export interface ClassifierInvoiceContext {
  id?: number;
  invoiceNo: string;
  customerName: string;
  amountInr: number;
  dueDate: string;
  invoiceDate?: string;
  status?: string;
  contactName?: string | null;
}

export interface ClassifyReplyInput {
  replyId?: number;
  /** Full From header or bare address for the customer's reply. */
  from: string;
  subject: string;
  body: string;
  /** Receipt time; date resolution runs in IST relative to this. */
  receivedAt: Date | string;
  /** Matched invoices, or candidate invoices awaiting a choice. */
  invoices: ClassifierInvoiceContext[];
}

export interface ModelTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptCacheHitTokens?: number;
  promptCacheMissTokens?: number;
}

export interface ClassifierUsage extends ModelTokenUsage {
  model: string;
  /** Number of model HTTP calls made (1, or 2 after one retry). */
  calls: number;
  /** Estimated USD cost using DeepSeek's peak/off-peak published rates. */
  costUsd: number;
}

export interface CompletionResult {
  content: string;
  usage?: ModelTokenUsage;
  finishReason?: string | null;
}

export interface ClassifierChatMessage {
  role: "system" | "user";
  content: string;
}

export interface ClassifierModelClient {
  complete(input: {
    model: string;
    messages: ClassifierChatMessage[];
    maxTokens: number;
    temperature?: number;
    responseFormat: "json_object";
  }): Promise<CompletionResult>;
}

export type ClassifierFallback =
  | "none"
  | "schema"
  | "low_confidence"
  | "provider"
  | "missing_api_key";

export interface ClassificationResult {
  classification: ReplyClassification;
  /** Calibrated model confidence 0..1; 0 for hard provider/schema fallbacks. */
  confidence: number;
  targetInvoices: string[];
  promisedDateRaw: string | null;
  /** Deterministic IST resolution of promisedDateRaw. */
  promisedDate: string | null;
  promisedDateApproximate: boolean;
  promisedDatePast: boolean;
  promisedAmountInr: number | null;
  paidClaimAmountInr: number | null;
  reasonText: string;
  secondarySignals: string[];
  quotedEvidence: string;
  model: string;
  rawOutput: ModelClassificationOutput | null;
  rawContent: string | null;
  fallback: ClassifierFallback;
  needsReview: boolean;
  attempts: number;
  usage: ClassifierUsage;
  errors: string[];
  resolvedPromisedDate: ResolvedPromisedDate | null;
}

export interface ReplyClassifier {
  readonly model?: string;
  classify(input: ClassifyReplyInput): Promise<ClassificationResult>;
}

export interface ClassifyReplyOptions {
  classifier?: ReplyClassifier;
  /** Re-run the model even if reply_analysis already exists. */
  force?: boolean;
  realNow?: Date;
  /** Override reply.received_at for hidden tests/deterministic samples. */
  receivedAt?: Date | string | null;
}
