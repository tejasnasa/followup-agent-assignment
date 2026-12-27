export {
  DEFAULT_MAIL_FROM,
  createMailAdapterFromEnv,
  getMailFrom,
  getMailRetryOptionsFromEnv,
  parseBooleanEnv,
  parseIntegerEnv,
} from "./config";
export {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  MailDeliveryError,
  describeError,
  getErrorCode,
  getResponseCode,
  isTransientMailError,
  sendWithRetry,
  type RetryOptions,
} from "./retry";
export { SimulatedMailAdapter } from "./sim";
export {
  SmtpMailAdapter,
  normalizeMessageId,
  type SmtpAdapterConfig,
} from "./smtp";
export type { MailAdapter, MailSendResult, OutboundEmail } from "./types";
