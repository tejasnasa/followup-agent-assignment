/** Transport-neutral outbound email passed to a MailAdapter. */
export interface OutboundEmail {
  invoiceId: number;
  invoiceNo: string;
  customerName: string;
  stepNo: number;
  stepName: string;
  /** Delivery round for this step (1 = first send, 2 = fresh notice after resume). */
  attempt: number;
  /** Deterministic RFC 5322 Message-ID reserved for this send (includes <...>). */
  messageId: string;
  inReplyTo: string | null;
  references: string | null;
  from: string;
  to: string;
  subject: string;
  body: string;
  /** Virtual send time; used as the outbound Date header and stored sent_at. */
  sentAt: Date;
}

export interface MailSendResult {
  /** Message-ID actually used/imposed by the transport; stored on email_messages. */
  messageId: string;
  response?: string;
  accepted?: string[];
  rejected?: string[];
  /** Preview URL returned by test transports such as Ethereal, when available. */
  previewUrl?: string;
}

/**
 * Pluggable transport. `sim` is the no-network default; `smtp` sends real
 * mail through Nodemailer. The scheduler owns templating, activity logging and
 * persistence in `email_messages` for both implementations.
 */
export interface MailAdapter {
  readonly name: string;
  /** Suggested max invoices processed concurrently (per-invoice chains stay ordered). */
  readonly sendConcurrency?: number;
  sendOutbound(email: OutboundEmail): Promise<MailSendResult>;
  close?(): Promise<void>;
}
