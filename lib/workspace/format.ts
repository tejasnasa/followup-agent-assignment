import type { AttentionReason, InvoiceStatus } from "../domain";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function toDate(value: string | Date): Date | null {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** Deterministic UTC display for virtual/real instants (safe for SSR + hydration). */
export function formatUtcTimestamp(
  value: string | Date,
  options: { seconds?: boolean; compact?: boolean } = {},
): string {
  const date = toDate(value);
  if (!date) return "—";
  const day = date.getUTCDate();
  const month = MONTHS[date.getUTCMonth()];
  const year = date.getUTCFullYear();
  const time = `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}${
    options.seconds ? `:${two(date.getUTCSeconds())}` : ""
  }`;
  if (options.compact) return `${day} ${month}, ${time} UTC`;
  return `${day} ${month} ${year}, ${time} UTC`;
}

/** Display a calendar date column (`YYYY-MM-DD`) without timezone drift. */
export function formatCalendarDate(value: string | null | undefined): string {
  if (!value) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return value;
  const month = MONTHS[Number(match[2]) - 1] ?? match[2];
  return `${Number(match[3])} ${month} ${match[1]}`;
}

/** Whole-rupee Indian formatting, e.g. ₹1,67,610. */
export function formatInr(amountInr: number | null | undefined): string {
  if (amountInr === null || amountInr === undefined || !Number.isFinite(amountInr)) {
    return "—";
  }
  return `₹${Math.round(amountInr).toLocaleString("en-IN")}`;
}

/** Compact elapsed time used for "time in queue". */
export function formatElapsedCompact(from: string | Date, to: string | Date): string {
  const start = toDate(from);
  const end = toDate(to);
  if (!start || !end) return "—";
  const ms = Math.max(0, end.getTime() - start.getTime());
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "just now";
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return minutes > 0 ? `${totalHours}h ${minutes}m` : `${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export const STATUS_LABELS: Record<InvoiceStatus, string> = {
  new: "New",
  chasing: "Chasing",
  promised: "Promised",
  disputed: "Disputed",
  waiting_confirmation: "Waiting for confirmation",
  paid: "Paid",
  closed: "Closed",
};

export const STATUS_STYLES: Record<InvoiceStatus, string> = {
  new: "border-border bg-muted text-muted-foreground",
  chasing: "border-sky-600/40 bg-sky-500/10 text-sky-800 dark:text-sky-200",
  promised: "border-violet-600/40 bg-violet-500/10 text-violet-800 dark:text-violet-200",
  disputed: "border-amber-600/50 bg-amber-500/10 text-amber-900 dark:text-amber-200",
  waiting_confirmation:
    "border-emerald-600/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200",
  paid: "border-teal-600/40 bg-teal-500/10 text-teal-800 dark:text-teal-200",
  closed: "border-border bg-muted text-muted-foreground",
};

export const REASON_LABELS: Record<AttentionReason, string> = {
  says_paid: "Says paid",
  dispute: "Dispute",
  promise_date_passed: "Promise date passed",
  no_reply: "No reply",
};

export const REASON_STYLES: Record<AttentionReason, string> = {
  says_paid: "border-emerald-600/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200",
  dispute: "border-amber-600/50 bg-amber-500/10 text-amber-900 dark:text-amber-200",
  promise_date_passed:
    "border-violet-600/40 bg-violet-500/10 text-violet-800 dark:text-violet-200",
  no_reply: "border-rose-600/40 bg-rose-500/10 text-rose-800 dark:text-rose-200",
};

export const STATUS_ORDER: readonly InvoiceStatus[] = [
  "chasing",
  "promised",
  "disputed",
  "waiting_confirmation",
  "paid",
  "closed",
  "new",
];
