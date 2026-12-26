import { describe, expect, it } from "vitest";

import {
  DEFAULT_TIME_SCALE,
  DAY_MS,
  HOUR_MS,
  assertTimeScale,
  formatDuration,
  getEnvTimeScale,
  offsetAfterFastForward,
  offsetAfterScaleChange,
  parseTimeScale,
  roundOffsetSeconds,
  virtualNow,
} from "../lib/clock";
import { SchedulerError } from "../lib/errors";

const T0 = new Date("2026-12-26T00:00:00.000Z");
const base = { startedAtReal: T0, timeScale: 2880, virtualOffsetSeconds: 0 };

describe("virtual clock", () => {
  it("defaults to 2880× (one virtual day every 30 real seconds)", () => {
    expect(DEFAULT_TIME_SCALE).toBe(2880);
    expect(virtualNow(base, new Date(T0.getTime() + 30_000)).toISOString()).toBe(
      new Date(T0.getTime() + DAY_MS).toISOString(),
    );
    expect(virtualNow(base, new Date(T0.getTime() + 90_000)).toISOString()).toBe(
      new Date(T0.getTime() + 3 * DAY_MS).toISOString(),
    );
  });

  it("supports real-time (TIME_SCALE=1) and arbitrary scales", () => {
    const realTime = { ...base, timeScale: 1 };
    expect(
      virtualNow(realTime, new Date(T0.getTime() + 7 * DAY_MS)).toISOString(),
    ).toBe(new Date(T0.getTime() + 7 * DAY_MS).toISOString());

    const fast = { ...base, timeScale: 86400 };
    expect(virtualNow(fast, new Date(T0.getTime() + 1000)).toISOString()).toBe(
      new Date(T0.getTime() + DAY_MS).toISOString(),
    );
  });

  it("adds virtualOffsetSeconds independently of elapsed real time", () => {
    const jumped = { ...base, virtualOffsetSeconds: 3 * 86400 };
    expect(virtualNow(jumped, T0).toISOString()).toBe(
      new Date(T0.getTime() + 3 * DAY_MS).toISOString(),
    );
  });

  it("changing time scale holds virtualNow exactly where it was", () => {
    const realNow = new Date(T0.getTime() + 45_000);
    const before = virtualNow(base, realNow);
    for (const newScale of [1, 60, 2880, 86_400, 0.5]) {
      const offset = offsetAfterScaleChange(base, newScale, realNow);
      const next = { ...base, timeScale: newScale, virtualOffsetSeconds: offset };
      expect(virtualNow(next, realNow).getTime()).toBe(before.getTime());
      // And it continues at the new speed afterwards.
      const later = new Date(realNow.getTime() + 10_000);
      expect(virtualNow(next, later).getTime()).toBe(
        before.getTime() + 10_000 * newScale,
      );
    }
  });

  it("offsetAfterFastForward lands exactly on target and rejects non-future targets", () => {
    const realNow = new Date(T0.getTime() + 10_000); // virtual = +8h at 2880×
    const target = new Date(T0.getTime() + 3 * DAY_MS);
    const plan = offsetAfterFastForward(base, target, realNow);
    expect(plan.jumpMs).toBe(3 * DAY_MS - 8 * HOUR_MS);
    const next = { ...base, virtualOffsetSeconds: plan.offsetSeconds };
    expect(virtualNow(next, realNow).toISOString()).toBe(target.toISOString());

    const atTarget = { ...base, virtualOffsetSeconds: target.getTime() - T0.getTime() };
    expect(() =>
      offsetAfterFastForward(atTarget, target, realNow),
    ).toThrowError(SchedulerError);
    expect(() =>
      offsetAfterFastForward(atTarget, new Date(target.getTime() - 1), realNow),
    ).toThrowError(SchedulerError);
    expect(() =>
      offsetAfterFastForward(base, new Date("not-a-date"), realNow),
    ).toThrowError(SchedulerError);
  });
});

describe("time scale parsing", () => {
  it("parses valid values and defaults blank env to 2880", () => {
    expect(parseTimeScale(undefined)).toBe(2880);
    expect(parseTimeScale("")).toBe(2880);
    expect(parseTimeScale("1")).toBe(1);
    expect(parseTimeScale(" 2880 ")).toBe(2880);
    expect(parseTimeScale("0.5")).toBe(0.5);
    expect(getEnvTimeScale({ TIME_SCALE: "3600" })).toBe(3600);
  });

  it("rejects zero, negative, non-numeric and non-finite scales", () => {
    for (const bad of ["0", "-1", "abc", "Infinity", "NaN"]) {
      expect(() => parseTimeScale(bad)).toThrowError(SchedulerError);
    }
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
      expect(() => assertTimeScale(bad)).toThrowError(SchedulerError);
    }
  });
});

describe("small helpers", () => {
  it("formats durations for activity reasons", () => {
    expect(formatDuration(3 * DAY_MS)).toBe("3d 0h");
    expect(formatDuration(DAY_MS + 2 * HOUR_MS + 30 * 60_000)).toBe("1d 2h");
    expect(formatDuration(HOUR_MS + 30 * 60_000)).toBe("1h 30m");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(30_000)).toBe("30s");
  });

  it("rounds offsets to microseconds", () => {
    expect(roundOffsetSeconds(230400.00000000003)).toBe(230400);
    expect(roundOffsetSeconds(-604800.1234567)).toBe(-604800.123457);
  });
});
