import type { InboundSource } from "../domain";

/**
 * Normalised inbound message accepted by the shared ingest pipeline. Both the
 * IMAP parser and the simulator endpoint/CLI produce this shape.
 */
export interface InboundMessageInput {
  messageId?: string | null;
  inReplyTo?: string | string[] | null;
  references?: string | string[] | null;
  /** Full From header or bare address, e.g. `"Rakesh Sharma <a@b>"`. */
  from: string;
  to?: string | null;
  subject?: string | null;
  body: string;
  /** Raw RFC822 source; synthesized for simulator messages if absent. */
  rawMessage?: string | null;
  uid?: number | null;
  source?: InboundSource;
  /**
   * Optional business-time override (tests/fixtures). By default ingestion uses
   * the active run's virtual clock, or the real clock when no run is active.
   */
  receivedAt?: Date | string | null;
}
