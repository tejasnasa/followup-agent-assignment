import { HOUR_MS } from "../clock";

/**
 * Scheduler constants shared by the tick engine, tests and the README.
 */

/**
 * Advisory-lock key for every operation that mutates the run / chase state.
 * One Postgres transaction-scoped lock serializes ticks, admin actions and
 * (later) workspace actions across all serverless instances.
 */
export const TICK_LOCK_KEY = 842_671_001;

/** How long after the final playbook step we wait for a reply before no_reply. */
export const SILENCE_GRACE_HOURS = 24;
export const SILENCE_GRACE_MS = SILENCE_GRACE_HOURS * HOUR_MS;

/**
 * After a human resumes a fully-exhausted chase (status chasing, every playbook
 * step already sent), wait this long before issuing a fresh final notice.
 */
export const FINAL_REISSUE_DELAY_HOURS = 24;
export const FINAL_REISSUE_DELAY_MS = FINAL_REISSUE_DELAY_HOURS * HOUR_MS;
