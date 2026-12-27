import { z } from "zod";

import { SchedulerError } from "../errors";
import { parseRawInboundEmail } from "./parse";
import type { InboundMessageInput } from "./types";

const idListSchema = z.union([z.string(), z.array(z.string())]).nullable().optional();

const simReplySchema = z
  .object({
    from: z.string().trim().min(1, "from is required").optional(),
    to: z.string().nullable().optional(),
    subject: z.string().nullable().optional(),
    body: z.string().optional(),
    text: z.string().optional(),
    raw: z.string().min(1).optional(),
    rawMessage: z.string().min(1).optional(),
    messageId: z.string().nullable().optional(),
    inReplyTo: idListSchema,
    references: idListSchema,
    uid: z.number().int().positive().nullable().optional(),
    receivedAt: z.string().nullable().optional(),
  })
  .refine((value) => value.raw !== undefined || value.rawMessage !== undefined || value.from, {
    message: "from is required unless raw/rawMessage is supplied",
    path: ["from"],
  });

export type SimReplyPayload = z.input<typeof simReplySchema>;

/**
 * Validate/normalise a `POST /api/sim/reply` (or CLI `--json`) payload into the
 * shared InboundMessageInput shape. A raw RFC822 `raw`/`rawMessage` body is
 * parsed with the same parser as IMAP; structured fields can override it.
 */
export async function parseSimReplyInput(payload: unknown): Promise<InboundMessageInput> {
  const parsed = simReplySchema.safeParse(payload);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(body)"}: ${issue.message}`)
      .join("; ");
    throw new SchedulerError("INVALID_REPLY", message, 400);
  }
  const data = parsed.data;
  const raw = data.raw ?? data.rawMessage;
  if (raw) {
    const parsedRaw = await parseRawInboundEmail(raw, {
      uid: data.uid ?? null,
      source: "sim",
    });
    return {
      ...parsedRaw,
      from: data.from ?? parsedRaw.from,
      to: data.to !== undefined ? data.to : parsedRaw.to,
      subject: data.subject !== undefined ? data.subject : parsedRaw.subject,
      body: data.body ?? data.text ?? parsedRaw.body,
      messageId: data.messageId !== undefined ? data.messageId : parsedRaw.messageId,
      inReplyTo: data.inReplyTo !== undefined ? data.inReplyTo : parsedRaw.inReplyTo,
      references: data.references !== undefined ? data.references : parsedRaw.references,
      receivedAt: data.receivedAt ?? parsedRaw.receivedAt ?? null,
      source: "sim",
    };
  }

  return {
    from: data.from!,
    to: data.to ?? null,
    subject: data.subject ?? "",
    body: data.body ?? data.text ?? "",
    messageId: data.messageId ?? null,
    inReplyTo: data.inReplyTo ?? null,
    references: data.references ?? null,
    uid: data.uid ?? null,
    receivedAt: data.receivedAt ?? null,
    source: "sim",
  };
}
