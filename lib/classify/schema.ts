import { z } from "zod";

import { REPLY_CLASSIFICATIONS } from "../domain";

/**
 * Zod schema for the single JSON object DeepSeek returns per reply.
 * Keys match the Phase 5 output contract (snake_case).
 */

const nullableAmount = z.preprocess(
  (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed === "" || /^(?:null|none|n\/a|not stated)$/i.test(trimmed)) return null;
      // Accept "Rs 40,670" / "2,00,000" / "₹50000" from slightly loose model output.
      const cleaned = trimmed.replace(/(?:₹|rs\.?|inr)/gi, "").replace(/[,\s_]/g, "");
      if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
      return value;
    }
    return value;
  },
  z
    .number()
    .min(0)
    .refine(Number.isFinite, "amount must be finite")
    .nullable(),
).transform((value) => (value === null ? null : Math.round(value)));

const invoiceNoArray = z
  .array(z.string().trim().min(1).max(40))
  .max(50)
  .transform((values) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of values) {
      const normalized = value.trim().toUpperCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
    return out;
  });

const signalArray = z
  .array(z.string().trim().min(1).max(80))
  .max(30)
  .transform((values) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of values) {
      const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
    }
    return out;
  });

const nullableDateRaw = z.preprocess(
  (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed === "" ? null : trimmed;
    }
    return value;
  },
  z.string().max(200).nullable(),
);

export const modelClassificationOutputSchema = z.object({
  classification: z.enum(REPLY_CLASSIFICATIONS),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .refine(Number.isFinite, "confidence must be finite"),
  target_invoices: invoiceNoArray,
  promised_date_raw: nullableDateRaw,
  promised_amount_inr: nullableAmount,
  paid_claim_amount_inr: nullableAmount,
  reason_text: z.string().trim().min(1).max(1000),
  secondary_signals: signalArray,
  quoted_evidence: z.string().trim().max(1000),
});

export type ModelClassificationOutput = z.infer<typeof modelClassificationOutputSchema>;

/** Canonical signal vocabulary used in the prompt; extras are still allowed. */
export const SECONDARY_SIGNAL_VOCABULARY = [
  "partial_payment",
  "unallocated_partial_payment",
  "tds_deduction",
  "payment_processing",
  "payment_reference",
  "out_of_office",
  "automated_reply",
  "doc_request",
  "wrong_contact",
  "unsubscribe",
  "time_extension",
  "forwarded",
  "prompt_injection_attempt",
] as const;

export function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("; ");
}

/** Parse a model JSON string (tolerating a fenced ```json block) and validate it. */
export function parseModelClassificationOutput(
  content: string,
):
  | { ok: true; output: ModelClassificationOutput }
  | { ok: false; error: string } {
  let text = content.trim();
  if (text === "") return { ok: false, error: "empty response content" };
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fenced) text = fenced[1].trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const validated = modelClassificationOutputSchema.safeParse(parsed);
  if (!validated.success) {
    return { ok: false, error: formatZodIssues(validated.error) };
  }
  return { ok: true, output: validated.data };
}
