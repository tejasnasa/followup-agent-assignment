import { describe, expect, it } from "vitest";

import { resolvePromisedDate } from "../lib/classify/dates";

// Canonical receipt used by the evaluation fixtures: Fri 25 Dec 2026, 09:00 IST.
const RECEIVED = new Date("2026-12-25T09:00:00+05:30");

function resolve(raw: string, receivedAt: Date = RECEIVED) {
  return resolvePromisedDate(raw, receivedAt)!;
}

describe("deterministic promised-date resolution (IST)", () => {
  it("returns null for missing/empty raw dates", () => {
    expect(resolvePromisedDate(null, RECEIVED)).toBeNull();
    expect(resolvePromisedDate(undefined, RECEIVED)).toBeNull();
    expect(resolvePromisedDate("   ", RECEIVED)).toBeNull();
  });

  it.each([
    // [raw, expected YYYY-MM-DD, approximate, isPast]
    ["30th December", "2026-12-30", false, false],
    ["by 30th December", "2026-12-30", false, false],
    ["this Friday", "2027-01-01", false, false],
    ["5th Jan", "2027-01-05", false, false],
    ["kal tak", "2026-12-26", false, false],
    ["31st", "2026-12-31", false, false],
    ["2nd", "2027-01-02", false, false],
    ["next week", "2027-01-01", true, false],
    ["month end", "2026-12-31", false, false],
    ["end of January", "2027-01-31", false, false],
    ["end of December", "2026-12-31", false, false],
    ["2nd Jan", "2027-01-02", false, false],
    ["24th December", "2026-12-24", false, true],
    ["this week", "2026-12-27", true, false],
    ["15 more days", "2027-01-09", false, false],
    ["mid-January", "2027-01-15", true, false],
    ["18 Nov", "2026-11-18", false, true],
    ["15 Dec", "2026-12-15", false, true],
    ["28th December", "2026-12-28", false, false],
    ["10th January", "2027-01-10", false, false],
    ["2nd January", "2027-01-02", false, false],
    ["tomorrow", "2026-12-26", false, false],
    ["today", "2026-12-25", false, false],
    ["Monday", "2026-12-28", false, false],
  ])("resolves %j -> %s", (raw, date, approximate, isPast) => {
    const result = resolve(raw, RECEIVED);
    expect(result).toMatchObject({ raw, date, approximate, isPast });
    expect(result.method).not.toBe("unrecognized");
  });

  it("covers weekday and month-name edge cases", () => {
    // Received on a Friday: "this Friday" means the following Friday.
    expect(resolve("this Friday", new Date("2026-12-25T10:00:00+05:30")).date).toBe(
      "2027-01-01",
    );
    // Received Saturday: upcoming Friday is 1 Jan.
    expect(resolve("Friday", new Date("2026-12-26T10:00:00+05:30")).date).toBe(
      "2027-01-01",
    );
    // Named month-end within the recent-past window stays in the past.
    expect(resolve("end of November")).toMatchObject({
      date: "2026-11-30",
      isPast: true,
    });
    // Named month-end well past rolls forward (end of January is next year).
    expect(resolve("end of January")).toMatchObject({
      date: "2027-01-31",
      isPast: false,
    });
    // Bare day skips months that lack that day.
    expect(resolve("31st", new Date("2026-02-10T10:00:00+05:30")).date).toBe(
      "2026-03-31",
    );
    // Mid-month is approximate; mid-month in the recent past stays past.
    expect(resolve("mid-January", new Date("2027-01-20T10:00:00+05:30"))).toMatchObject({
      date: "2027-01-15",
      approximate: true,
      isPast: true,
    });
    // Next month clamps the day.
    expect(resolve("next month", new Date("2027-01-31T10:00:00+05:30")).date).toBe(
      "2027-02-28",
    );
  });

  it("supports explicit numeric/ISO dates, including past explicit dates", () => {
    expect(resolve("30/12/2026")).toMatchObject({ date: "2026-12-30", isPast: false });
    expect(resolve("30/12")).toMatchObject({ date: "2026-12-30", isPast: false });
    expect(resolve("2027-01-05")).toMatchObject({ date: "2027-01-05", isPast: false });
    expect(resolve("2025-01-05")).toMatchObject({ date: "2025-01-05", isPast: true });
    expect(resolve("January 5, 2027")).toMatchObject({ date: "2027-01-05" });
    expect(resolve("5 January 2027")).toMatchObject({ date: "2027-01-05" });
    expect(resolve("31/02/2026").date).toBeNull();
  });

  it("resolves relative to receipt date in IST, not UTC", () => {
    // 20:00 UTC on 24 Dec = 01:30 IST on 25 Dec.
    const received = new Date("2026-12-24T20:00:00.000Z");
    expect(resolve("tomorrow", received).date).toBe("2026-12-26");
    expect(resolve("15 more days", received).date).toBe("2027-01-09");
    // "today" is 25 Dec in IST even though UTC is still 24 Dec.
    expect(resolve("today", received).date).toBe("2026-12-25");
  });

  it("keeps the raw phrase, and returns date null for unusable phrases", () => {
    const result = resolve("  sometime soon  ");
    expect(result).toMatchObject({
      raw: "sometime soon",
      date: null,
      approximate: false,
      isPast: false,
      method: "unrecognized",
    });
  });

  it("flags a past date so Phase 6 can raise an immediate promise-date alert (#36)", () => {
    const result = resolve("24th December");
    expect(result.date).toBe("2026-12-24");
    expect(result.isPast).toBe(true);
  });
});
