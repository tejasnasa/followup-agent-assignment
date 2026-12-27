/**
 * Small, dependency-free helpers for RFC 5322 Message-IDs, sender addresses,
 * invoice numbers and quoted reply text. Shared by outbound mail, inbound
 * parsing and the deterministic invoice matcher.
 */

/** Wrap a bare id in angle brackets once; never double-wrap. */
export function normalizeMessageId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
  return `<${trimmed.replace(/^<+/, "").replace(/>+$/, "")}>`;
}

/**
 * Pull every Message-ID out of an `In-Reply-To` / `References` style header.
 * Handles `<id@host> <id2@host>`, arrays from mailparser, and bare addr-specs
 * that some clients forget to put in angle brackets.
 */
export function extractMessageIds(
  value: string | string[] | null | undefined,
): string[] {
  if (value === null || value === undefined) return [];
  const text = Array.isArray(value) ? value.join(" ") : String(value);
  const matches =
    text.match(/<[^<>\s]+>|[^\s,;<>]+@[^\s,;<>]+/g) ?? [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const match of matches) {
    const id = normalizeMessageId(match);
    const key = id.toLowerCase();
    if (!id || seen.has(key)) continue;
    seen.add(key);
    ids.push(id);
  }
  return ids;
}

/** Extract a bare lower-case email address from `"Name <a@b>"` or `"a@b"`. */
export function normalizeEmailAddress(value: string | null | undefined): string {
  if (!value) return "";
  const angle = value.match(/<([^<>\s]+@[^<>\s]+)>/);
  const candidate = angle?.[1] ?? value.match(/[^\s<>@,;:"]+@[^\s<>@,;:"]+/)?.[0] ?? "";
  return candidate.trim().toLowerCase();
}

/** Extract invoice numbers (`INV-123`) from free text, upper-case, deduped, in order. */
export function extractInvoiceNumbers(text: string | null | undefined): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const numbers: string[] = [];
  for (const match of text.matchAll(/\bINV-\d+\b/gi)) {
    const invoiceNo = match[0].toUpperCase();
    if (seen.has(invoiceNo)) continue;
    seen.add(invoiceNo);
    numbers.push(invoiceNo);
  }
  return numbers;
}

/**
 * Best-effort extraction of the quoted part of a plain-text reply. Used only
 * as a matching hint when the sender address is unknown and the client
 * stripped threading headers: numbers in the new text alone are not trusted.
 */
export function extractQuotedText(body: string): string {
  const lines = body.split(/\r?\n/);
  const quoted: string[] = [];
  let inQuotedBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^>/.test(trimmed)) {
      quoted.push(trimmed.replace(/^(>\s*)+/, ""));
      continue;
    }
    if (
      /^(on\s+.+\s+wrote:|-----+\s*original message\s*-----+|-{2,}\s*original message|from:\s)/i.test(
        trimmed,
      )
    ) {
      inQuotedBlock = true;
      continue;
    }
    if (inQuotedBlock) {
      if (trimmed === "") continue;
      quoted.push(trimmed);
    }
  }
  return quoted.join("\n");
}
