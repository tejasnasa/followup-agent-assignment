/**
 * Deterministic promised-date resolution (Phase 5).
 *
 * The LLM only extracts the customer's raw date phrase; this module turns it
 * into a calendar date relative to the reply's receipt time in IST (UTC+5:30).
 * Nothing here guesses allocations or amounts.
 */

export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

export interface ResolvedPromisedDate {
  /** Customer's raw phrase, trimmed. */
  raw: string;
  /** Resolved calendar date `YYYY-MM-DD`, or null if no usable date was found. */
  date: string | null;
  /** Vague window (e.g. "this week", "next week", "mid-January"). */
  approximate: boolean;
  /** Resolved date is before the reply receipt date in IST. */
  isPast: boolean;
  /** Which deterministic rule matched (useful for tests/audit). */
  method: string;
}

interface Ymd {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

interface IstParts extends Ymd {
  weekday: number; // 0 = Sunday
}

const MONTHS: Record<string, number> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

const MONTH_RE =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

const WEEKDAY_RE =
  "sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thu(?:rs?)?|fri|sat";

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if ([4, 6, 9, 11].includes(month)) return 30;
  return 31;
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  return day <= daysInMonth(year, month);
}

function dayNumber(ymd: Ymd): number {
  return Math.floor(Date.UTC(ymd.year, ymd.month - 1, ymd.day) / DAY_MS);
}

function addDays(ymd: Ymd, days: number): Ymd {
  const shifted = new Date(Date.UTC(ymd.year, ymd.month - 1, ymd.day) + days * DAY_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function addMonthsClamped(ymd: Ymd, months: number): Ymd {
  const total = ymd.month - 1 + months;
  const year = ymd.year + Math.floor(total / 12);
  const month = ((total % 12) + 12) % 12 + 1;
  const day = Math.min(ymd.day, daysInMonth(year, month));
  return { year, month, day };
}

function endOfMonth(year: number, month: number): Ymd {
  return { year, month, day: daysInMonth(year, month) };
}

function formatYmd(ymd: Ymd): string {
  return `${String(ymd.year).padStart(4, "0")}-${String(ymd.month).padStart(2, "0")}-${String(ymd.day).padStart(2, "0")}`;
}

function istParts(date: Date): IstParts {
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
  };
}

function parseMonth(name: string): number | null {
  return MONTHS[name.toLowerCase()] ?? null;
}

/**
 * Resolve a month/day that omitted its year.
 * - A date up to 60 days in the recent past stays in the past (so "24th
 *   December" or "18 Nov" received on 25 Dec resolves to the missed date
 *   rather than jumping to next year); this is the "resolved date is in the
 *   past → immediate alert" rule.
 * - Otherwise choose the next future occurrence (e.g. "5th Jan" received in
 *   late December resolves to 5 Jan next year).
 */
const RECENT_PAST_WINDOW_DAYS = 60;

function resolveMonthDayNoYear(recv: IstParts, month: number, day: number): Ymd {
  const recentPast: { ymd: Ymd; diff: number }[] = [];
  const future: { ymd: Ymd; diff: number }[] = [];
  for (const year of [recv.year - 1, recv.year, recv.year + 1]) {
    if (!isValidYmd(year, month, day)) continue;
    const ymd = { year, month, day };
    const diff = dayNumber(ymd) - dayNumber(recv);
    if (diff >= 0) future.push({ ymd, diff });
    else if (diff >= -RECENT_PAST_WINDOW_DAYS) recentPast.push({ ymd, diff });
  }
  if (recentPast.length > 0) {
    recentPast.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff));
    return recentPast[0].ymd;
  }
  future.sort((a, b) => a.diff - b.diff);
  if (future.length > 0) return future[0].ymd;
  // Defensive fallback for impossible dates (e.g. 31 February): take next year.
  return { year: recv.year + 1, month, day: Math.min(day, daysInMonth(recv.year + 1, month)) };
}

function normalizeRaw(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(/[\u2018\u2019\u201c\u201d]/g, "'")
    .replace(/[\u2013\u2014]/g, "-")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?,;:]+$/g, "")
    .trim();
}

function stripLeadingPrepositions(text: string): string {
  let current = text;
  for (let i = 0; i < 3; i += 1) {
    const next = current.replace(
      /^(?:by|on|before|until|till|for|from|expected|scheduled|due|around|approx(?:imately)?|the)\s+/,
      "",
    );
    if (next === current) break;
    current = next;
  }
  return current.trim();
}

function invalidResult(raw: string): ResolvedPromisedDate {
  return { raw, date: null, approximate: false, isPast: false, method: "unrecognized" };
}

export function resolvePromisedDate(
  rawInput: string | null | undefined,
  receivedAt: Date,
): ResolvedPromisedDate | null {
  if (rawInput === null || rawInput === undefined) return null;
  const raw = rawInput.trim();
  if (raw === "") return null;
  if (Number.isNaN(receivedAt.getTime())) {
    throw new Error("resolvePromisedDate requires a valid receivedAt date");
  }

  const recv = istParts(receivedAt);
  const recvDay = dayNumber(recv);
  const resultFor = (
    ymd: Ymd | null,
    approximate: boolean,
    method: string,
  ): ResolvedPromisedDate => {
    if (!ymd) return invalidResult(raw);
    return {
      raw,
      date: formatYmd(ymd),
      approximate,
      isPast: dayNumber(ymd) < recvDay,
      method,
    };
  };

  let text = normalizeRaw(raw);
  text = stripLeadingPrepositions(text);

  // ISO date YYYY-MM-DD.
  {
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      return resultFor(
        isValidYmd(year, month, day) ? { year, month, day } : null,
        false,
        "iso_date",
      );
    }
  }

  // "kal tak" = until tomorrow (Hindi/Hinglish). Checked before generic "kal".
  if (/\bkal\s+tak\b/.test(text)) {
    return resultFor(addDays(recv, 1), false, "kal_tak");
  }
  // "15 more days", "15 days", "15-day extension", "extension of 15 days".
  {
    const match =
      /\b(\d{1,3})\s*(?:more\s+)?(?:days?|day\s+extension|days?\s+extension)\b/.exec(text) ??
      /\bextension\s+of\s+(\d{1,3})\s+days?\b/.exec(text);
    if (match) {
      const days = Number(match[1]);
      if (Number.isInteger(days) && days > 0 && days <= 365) {
        return resultFor(addDays(recv, days), false, "relative_days");
      }
    }
  }

  // "day after tomorrow" must precede "tomorrow".
  if (/\bday\s+after\s+tomorrow\b/.test(text)) {
    return resultFor(addDays(recv, 2), false, "day_after_tomorrow");
  }
  if (/\b(?:tomorrow|tmrw)\b/.test(text)) {
    return resultFor(addDays(recv, 1), false, "tomorrow");
  }
  if (/\b(?:today|aaj)\b/.test(text)) {
    return resultFor(recv, false, "today");
  }

  // Vague relative windows.
  if (/\bnext\s+week\b/.test(text)) {
    return resultFor(addDays(recv, 7), true, "next_week");
  }
  if (/\bthis\s+week\b/.test(text)) {
    // Upcoming Sunday, including today when received on Sunday.
    const diff = (0 - recv.weekday + 7) % 7;
    return resultFor(addDays(recv, diff), true, "this_week");
  }
  if (/\bnext\s+month\b/.test(text)) {
    return resultFor(addMonthsClamped(recv, 1), true, "next_month");
  }

  // "end of January" / "month end" / "end of month".
  if (/\b(?:end\s+of\s+(?:the\s+)?month|month[\s-]?end)\b/.test(text)) {
    return resultFor(endOfMonth(recv.year, recv.month), false, "month_end");
  }
  {
    const endOfNamed =
      new RegExp(`\\bend\\s+of\\s+(?:the\\s+)?(${MONTH_RE})\\b`).exec(text) ??
      new RegExp(`\\b(${MONTH_RE})\\s+end\\b`).exec(text);
    if (endOfNamed) {
      const month = parseMonth(endOfNamed[1]);
      if (month) {
        const recentPast: { ymd: Ymd; diff: number }[] = [];
        const future: { ymd: Ymd; diff: number }[] = [];
        for (const year of [recv.year - 1, recv.year, recv.year + 1]) {
          const ymd = endOfMonth(year, month);
          const diff = dayNumber(ymd) - recvDay;
          if (diff >= 0) future.push({ ymd, diff });
          else if (diff >= -RECENT_PAST_WINDOW_DAYS) recentPast.push({ ymd, diff });
        }
        if (recentPast.length > 0) {
          recentPast.sort((a, b) => Math.abs(a.diff) - Math.abs(b.diff));
          return resultFor(recentPast[0].ymd, false, "named_month_end");
        }
        future.sort((a, b) => a.diff - b.diff);
        return resultFor(
          future[0]?.ymd ?? endOfMonth(recv.year + 1, month),
          false,
          "named_month_end",
        );
      }
    }
  }

  // "mid-January" / "middle of January" / "mid-month".
  {
    const named = new RegExp(
      `\\b(?:mid|middle\\s+of)[\\s-]+(${MONTH_RE})\\b`,
    ).exec(text);
    if (named) {
      const month = parseMonth(named[1]);
      if (month) return resultFor(resolveMonthDayNoYear(recv, month, 15), true, "mid_month");
    }
    if (/\b(?:mid|middle\s+of)[\s-]+month\b/.test(text)) {
      return resultFor(resolveMonthDayNoYear(recv, recv.month, 15), true, "mid_month");
    }
  }

  // Explicit day + month name, optionally with a year, and month-name-first.
  {
    const dayFirst = new RegExp(
      `^\\s*(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_RE})(?:\\s*,?\\s*(\\d{4}))?\\b`,
    ).exec(text);
    const monthFirst = new RegExp(
      `^\\s*(?:(${MONTH_RE})\\s+(\\d{1,2})(?:st|nd|rd|th)?)(?:\\s*,?\\s*(\\d{4}))?\\b`,
    ).exec(text);
    if (dayFirst) {
      const day = Number(dayFirst[1]);
      const month = parseMonth(dayFirst[2]);
      const yearText = dayFirst[3];
      if (month) {
        if (yearText) {
          const year = Number(yearText);
          return resultFor(
            isValidYmd(year, month, day) ? { year, month, day } : null,
            false,
            "explicit_date",
          );
        }
        return resultFor(resolveMonthDayNoYear(recv, month, day), false, "day_month");
      }
    }
    if (monthFirst) {
      const month = parseMonth(monthFirst[1]);
      const day = Number(monthFirst[2]);
      const yearText = monthFirst[3];
      if (month) {
        if (yearText) {
          const year = Number(yearText);
          return resultFor(
            isValidYmd(year, month, day) ? { year, month, day } : null,
            false,
            "explicit_date",
          );
        }
        return resultFor(resolveMonthDayNoYear(recv, month, day), false, "month_day");
      }
    }
  }

  // Numeric DD/MM(/YYYY) or DD-MM(/YYYY) — Indian day-first convention.
  {
    const match = /^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/.exec(text);
    if (match) {
      let day = Number(match[1]);
      let month = Number(match[2]);
      if (month > 12 && day <= 12) {
        // Tolerate MM/DD if unambiguous.
        [day, month] = [month, day];
      }
      if (match[3]) {
        let year = Number(match[3]);
        if (match[3].length === 2) year += 2000;
        return resultFor(
          isValidYmd(year, month, day) ? { year, month, day } : null,
          false,
          "numeric_date",
        );
      }
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return resultFor(resolveMonthDayNoYear(recv, month, day), false, "numeric_day_month");
      }
    }
  }

  // Weekday name ("this Friday", "next Friday", "Friday"). Always strictly
  // after the receipt date, so a Friday receipt saying "this Friday" means the
  // following Friday (Friday 25 Dec -> Friday 1 Jan).
  {
    const match = new RegExp(
      `\\b(?:(?:this|next|coming|on)\\s+)?(${WEEKDAY_RE})\\b`,
    ).exec(text);
    if (match) {
      const target = WEEKDAYS[match[1]];
      if (target !== undefined) {
        let diff = (target - recv.weekday + 7) % 7;
        if (diff === 0) diff = 7;
        return resultFor(addDays(recv, diff), false, "weekday");
      }
    }
  }

  // Bare day ("31st", "2nd", "on the 15th") → next occurrence relative to receipt.
  {
    const match = /^(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?$/.exec(text);
    if (match) {
      const day = Number(match[1]);
      if (day >= 1 && day <= 31) {
        for (let offset = 0; offset < 13; offset += 1) {
          const candidate = addMonthsClamped({ ...recv, day: 1 }, offset);
          if (day > daysInMonth(candidate.year, candidate.month)) continue;
          const ymd = { year: candidate.year, month: candidate.month, day };
          if (dayNumber(ymd) >= recvDay) {
            return resultFor(ymd, false, "bare_day");
          }
        }
      }
    }
  }

  return invalidResult(raw);
}
