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

/** 449460 -> "4,49,460" (Indian digit grouping, whole rupees). */
export function formatIndianRupees(amount: number): string {
  const sign = amount < 0 ? "-" : "";
  const digits = String(Math.trunc(Math.abs(amount)));
  if (digits.length <= 3) return `${sign}${digits}`;
  const lastThree = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${sign}${rest},${lastThree}`;
}

/**
 * Readable date that still shows the raw ISO date, e.g.
 * "30 Nov 2026 (2026-11-30)".
 */
export function formatDueDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  const [, year, month, day] = match;
  const monthName = MONTHS[Number(month) - 1];
  if (!monthName) return isoDate;
  return `${Number(day)} ${monthName} ${year} (${isoDate})`;
}

export interface TemplateStep {
  subject: string;
  body: string;
}

export interface TemplateInvoice {
  invoiceNo: string;
  contactName: string;
  amountInr: number;
  dueDate: string;
}

/** Fill every placeholder in a playbook step; unknown placeholders are left alone. */
export function renderTemplate(
  text: string,
  invoice: TemplateInvoice,
): string {
  const values: Record<string, string> = {
    contact_name: invoice.contactName,
    invoice_no: invoice.invoiceNo,
    amount_inr: formatIndianRupees(invoice.amountInr),
    due_date: formatDueDate(invoice.dueDate),
  };
  return text.replace(/\{([a-z_]+)\}/g, (whole, key: string) =>
    key in values ? values[key] : whole,
  );
}

export function renderPlaybookStep(
  step: TemplateStep,
  invoice: TemplateInvoice,
): TemplateStep {
  return {
    subject: renderTemplate(step.subject, invoice),
    body: renderTemplate(step.body, invoice),
  };
}

/** RFC 5322 style Message-ID; deterministic per invoice, step and attempt. */
export function buildMessageId(
  invoiceNo: string,
  stepNo: number,
  attempt = 1,
): string {
  const invoice = invoiceNo.toLowerCase();
  const suffix = attempt > 1 ? `.r${attempt}` : "";
  return `<${invoice}.step-${stepNo}${suffix}@followup.agent>`;
}
