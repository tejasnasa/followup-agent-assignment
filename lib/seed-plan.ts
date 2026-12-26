import { parse } from "csv-parse/sync";
import { z } from "zod";

/** RFC 2606 reserved domains — mail sent here can never reach a real person. */
export const FORBIDDEN_EMAIL_DOMAINS = ["example.com", "example.org", "example.net"] as const;

/** Reserved `.invalid` TLD used only when no real test inbox is configured. */
export const RESERVED_FALLBACK_DOMAIN = "followup.invalid";

/** Placeholders our playbook templates are allowed to use. */
export const PLAYBOOK_PLACEHOLDERS = [
  "contact_name",
  "invoice_no",
  "amount_inr",
  "due_date",
] as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SLUG_RE = /[^a-z0-9]+/g;

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function isForbiddenEmail(email: string): boolean {
  const domain = email.trim().toLowerCase().split("@").pop() ?? "";
  return FORBIDDEN_EMAIL_DOMAINS.some(
    (forbidden) => domain === forbidden || domain.endsWith(`.${forbidden}`),
  );
}

export function slugifyCustomer(customerName: string): string {
  return customerName
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(SLUG_RE, "-")
    .replace(/^-+|-+$/g, "");
}

function assertDeliverableTestAddress(email: string, context: string): void {
  if (!EMAIL_RE.test(email)) {
    throw new Error(`${context}: "${email}" is not a valid email address`);
  }
  if (isForbiddenEmail(email)) {
    throw new Error(
      `${context}: "${email}" uses a reserved example domain. Use a test inbox you control.`,
    );
  }
}

/**
 * Turn a configured test inbox into a per-customer plus-address, e.g.
 * `agent@mail.test` -> `agent+sharma-traders@mail.test`.
 */
export function deriveTestEmail(customerName: string, testInbox: string): string {
  const normalized = testInbox.trim().toLowerCase();
  assertDeliverableTestAddress(normalized, "TEST_INBOX");
  const at = normalized.lastIndexOf("@");
  const baseLocal = (normalized.slice(0, at).split("+")[0] || "test").slice(0, 40);
  const domain = normalized.slice(at + 1);
  const slug = slugifyCustomer(customerName).slice(0, 40).replace(/-+$/g, "") || "customer";
  const local = `${baseLocal.slice(0, 63 - slug.length)}+${slug}`;
  return `${local}@${domain}`;
}

/**
 * Deterministic, non-deliverable address used when neither inboxes.csv nor
 * TEST_INBOX is configured. Keeps seed + simulator working offline while
 * guaranteeing nothing can ever be sent to an example.com placeholder.
 */
export function deriveReservedTestEmail(customerName: string): string {
  const slug = slugifyCustomer(customerName).slice(0, 40).replace(/-+$/g, "") || "customer";
  return `test+${slug}@${RESERVED_FALLBACK_DOMAIN}`;
}

// ---------------------------------------------------------------------------
// CSV / JSON parsing
// ---------------------------------------------------------------------------

const INVOICE_HEADERS = [
  "customer",
  "contact_name",
  "contact_email",
  "invoice_no",
  "invoice_date",
  "due_date",
  "amount_inr",
] as const;

const INBOX_HEADERS = ["customer", "test_email"] as const;

function parseCsv(
  csv: string,
  expectedHeaders: readonly string[],
  label: string,
): Record<string, string>[] {
  try {
    return parse(csv, {
      bom: true,
      skip_empty_lines: true,
      trim: true,
      columns: (header: string[]) => {
        const normalized = header.map((h) => h.trim());
        if (
          normalized.length !== expectedHeaders.length ||
          normalized.some((h, i) => h !== expectedHeaders[i])
        ) {
          throw new Error(
            `unexpected header [${normalized.join(", ")}], expected [${expectedHeaders.join(", ")}]`,
          );
        }
        return normalized;
      },
    }) as Record<string, string>[];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label}: ${message}`);
  }
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(value)"}: ${issue.message}`)
    .join("; ");
}

const isoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
  .refine(isValidIsoDate, "is not a real calendar date");

const wholeRupeesSchema = z
  .string()
  .trim()
  .regex(/^\d+$/, "must be a whole number of rupees")
  .transform((value) => Number(value))
  .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER));

const invoiceRowSchema = z.object({
  customer: z.string().trim().min(1),
  contact_name: z.string().trim().min(1),
  contact_email: z.string().trim().min(1),
  invoice_no: z
    .string()
    .trim()
    .regex(/^INV-\d+$/, "must look like INV-123"),
  invoice_date: isoDateSchema,
  due_date: isoDateSchema,
  amount_inr: wholeRupeesSchema,
});

const playbookStepSchema = z
  .object({
    step: z.number().int().positive(),
    name: z.string().trim().min(1),
    day: z.number().int().min(0),
    subject: z.string().trim().min(1),
    body: z.string().trim().min(1),
  })
  .strict();

const playbookSchema = z
  .object({
    steps: z.array(playbookStepSchema).min(1),
  })
  .strict();

const inboxRowSchema = z.object({
  customer: z.string().trim().min(1),
  test_email: z
    .string()
    .trim()
    .min(1)
    .transform((value) => value.toLowerCase())
    .refine((value) => EMAIL_RE.test(value), "must be a valid email address")
    .refine((value) => !isForbiddenEmail(value), "must not use a reserved example domain"),
});

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface SeedInvoice {
  invoiceNo: string;
  customerName: string;
  contactName: string;
  contactEmail: string;
  invoiceDate: string;
  dueDate: string;
  amountInr: number;
}

export interface SeedPlaybookStep {
  step: number;
  name: string;
  day: number;
  subject: string;
  body: string;
}

export type EmailSource = "inbox_map" | "test_inbox_alias" | "reserved_fallback";

export interface SeedPlan {
  invoices: SeedInvoice[];
  playbookSteps: SeedPlaybookStep[];
  summary: {
    invoiceCount: number;
    customerCount: number;
    playbookStepCount: number;
    emailSources: Record<EmailSource, number>;
    emailMode: string;
  };
}

export interface BuildSeedPlanInput {
  invoicesCsv: string;
  playbookJson: string;
  /** Optional data/inboxes.csv contents: customer,test_email */
  inboxesCsv?: string | null;
  /** Optional TEST_INBOX address; per-customer plus-aliases are derived from it. */
  testInbox?: string | null;
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

export function parseInvoiceRows(csv: string): Omit<
  SeedInvoice,
  "contactEmail"
>[] {
  const rows = parseCsv(csv, INVOICE_HEADERS, "invoices.csv");
  if (rows.length === 0) throw new Error("invoices.csv: no invoice rows found");

  const invoices = rows.map((row, index) => {
    const parsed = invoiceRowSchema.safeParse(row);
    if (!parsed.success) {
      throw new Error(`invoices.csv row ${index + 2}: ${formatIssues(parsed.error)}`);
    }
    const r = parsed.data;
    if (r.due_date < r.invoice_date) {
      throw new Error(
        `invoices.csv row ${index + 2} (${r.invoice_no}): due_date ${r.due_date} is before invoice_date ${r.invoice_date}`,
      );
    }
    return {
      invoiceNo: r.invoice_no,
      customerName: r.customer,
      contactName: r.contact_name,
      invoiceDate: r.invoice_date,
      dueDate: r.due_date,
      amountInr: r.amount_inr,
    };
  });

  const seen = new Set<string>();
  for (const invoice of invoices) {
    if (seen.has(invoice.invoiceNo)) {
      throw new Error(`invoices.csv: duplicate invoice number ${invoice.invoiceNo}`);
    }
    seen.add(invoice.invoiceNo);
  }
  return invoices;
}

export function parsePlaybook(playbookJson: string): SeedPlaybookStep[] {
  let raw: unknown;
  try {
    raw = JSON.parse(playbookJson);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`playbook.json: invalid JSON (${message})`);
  }
  const parsed = playbookSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`playbook.json: ${formatIssues(parsed.error)}`);
  }

  const steps = [...parsed.data.steps].sort((a, b) => a.step - b.step);
  const seenSteps = new Set<number>();
  let previousDay = -1;
  for (const step of steps) {
    if (seenSteps.has(step.step)) {
      throw new Error(`playbook.json: duplicate step number ${step.step}`);
    }
    seenSteps.add(step.step);
    if (step.day < previousDay) {
      throw new Error(
        `playbook.json: step ${step.step} (day ${step.day}) is scheduled before step ${step.step - 1} (day ${previousDay})`,
      );
    }
    previousDay = step.day;

    const allowed = new Set<string>(PLAYBOOK_PLACEHOLDERS);
    for (const text of [step.subject, step.body]) {
      for (const match of text.matchAll(/\{([^{}]+)\}/g)) {
        if (!allowed.has(match[1])) {
          throw new Error(
            `playbook.json: step ${step.step} uses unknown placeholder {${match[1]}}`,
          );
        }
      }
    }
  }
  return steps;
}

export function parseInboxMap(csv: string): Map<string, string> {
  const rows = parseCsv(csv, INBOX_HEADERS, "inboxes.csv");
  const map = new Map<string, string>();
  rows.forEach((row, index) => {
    const parsed = inboxRowSchema.safeParse(row);
    if (!parsed.success) {
      throw new Error(`inboxes.csv row ${index + 2}: ${formatIssues(parsed.error)}`);
    }
    const { customer, test_email } = parsed.data;
    if (map.has(customer)) {
      throw new Error(`inboxes.csv: duplicate mapping for "${customer}"`);
    }
    map.set(customer, test_email);
  });
  return map;
}

/**
 * Pure, deterministic seed planner: parse fixtures, validate them, replace every
 * placeholder email with a test-inbox address, and return rows ready to insert.
 */
export function buildSeedPlan(input: BuildSeedPlanInput): SeedPlan {
  const baseInvoices = parseInvoiceRows(input.invoicesCsv);
  const playbookSteps = parsePlaybook(input.playbookJson);
  const inboxMap = input.inboxesCsv ? parseInboxMap(input.inboxesCsv) : new Map<string, string>();
  const testInbox = input.testInbox?.trim() ? input.testInbox.trim().toLowerCase() : null;
  if (testInbox) assertDeliverableTestAddress(testInbox, "TEST_INBOX");

  // Customer-facing fields must be consistent across that customer's invoices.
  const customers = new Map<string, { contactName: string }>();
  for (const invoice of baseInvoices) {
    const existing = customers.get(invoice.customerName);
    if (existing && existing.contactName !== invoice.contactName) {
      throw new Error(
        `invoices.csv: customer "${invoice.customerName}" has conflicting contact names ("${existing.contactName}" vs "${invoice.contactName}")`,
      );
    }
    customers.set(invoice.customerName, { contactName: invoice.contactName });
  }

  for (const customer of inboxMap.keys()) {
    if (!customers.has(customer)) {
      throw new Error(`inboxes.csv: "${customer}" does not match any customer in invoices.csv`);
    }
  }

  const resolvedByCustomer = new Map<string, { email: string; source: EmailSource }>();
  const usedEmails = new Map<string, string>();
  const emailSources: Record<EmailSource, number> = {
    inbox_map: 0,
    test_inbox_alias: 0,
    reserved_fallback: 0,
  };

  for (const customer of customers.keys()) {
    const mapped = inboxMap.get(customer);
    let resolved: { email: string; source: EmailSource };
    if (mapped) {
      resolved = { email: mapped, source: "inbox_map" };
    } else if (testInbox) {
      resolved = { email: deriveTestEmail(customer, testInbox), source: "test_inbox_alias" };
    } else {
      resolved = { email: deriveReservedTestEmail(customer), source: "reserved_fallback" };
    }

    const clash = usedEmails.get(resolved.email);
    if (clash) {
      throw new Error(
        `Test address ${resolved.email} is assigned to both "${clash}" and "${customer}". Give each customer a distinct inbox/alias.`,
      );
    }
    usedEmails.set(resolved.email, customer);
    resolvedByCustomer.set(customer, resolved);
    emailSources[resolved.source] += 1;
  }

  const invoices: SeedInvoice[] = baseInvoices.map((invoice) => {
    const resolved = resolvedByCustomer.get(invoice.customerName)!;
    return {
      ...invoice,
      contactEmail: resolved.email,
    };
  });

  const modeParts: string[] = [];
  if (emailSources.inbox_map > 0) modeParts.push(`inboxes.csv (${emailSources.inbox_map})`);
  if (emailSources.test_inbox_alias > 0)
    modeParts.push(`TEST_INBOX aliases (${emailSources.test_inbox_alias})`);
  if (emailSources.reserved_fallback > 0)
    modeParts.push(`reserved .invalid fallback (${emailSources.reserved_fallback})`);

  return {
    invoices,
    playbookSteps,
    summary: {
      invoiceCount: invoices.length,
      customerCount: customers.size,
      playbookStepCount: playbookSteps.length,
      emailSources,
      emailMode: modeParts.join(" + "),
    },
  };
}
