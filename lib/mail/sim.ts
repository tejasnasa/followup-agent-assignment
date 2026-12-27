import type { MailAdapter, MailSendResult, OutboundEmail } from "./types";

/**
 * No-network transport for deterministic tests and the offline demo. The send
 * is a no-op apart from returning the reserved Message-ID; the scheduler then
 * persists the rendered message to `email_messages` (the simulated outbox).
 */
export class SimulatedMailAdapter implements MailAdapter {
  readonly name = "sim";
  readonly sendConcurrency = 8;

  async sendOutbound(email: OutboundEmail): Promise<MailSendResult> {
    return {
      messageId: email.messageId,
      response: "simulated outbox (email_messages only)",
      accepted: [email.to],
      rejected: [],
    };
  }
}
