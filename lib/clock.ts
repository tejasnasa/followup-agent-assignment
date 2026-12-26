import { SchedulerError } from "./errors";

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/** Default demo speed: 2880 virtual seconds per real second (1 virtual day = 30s). */
export const DEFAULT_TIME_SCALE = 2880;

export interface ClockRun {
  startedAtReal: Date;
  timeScale: number;
  virtualOffsetSeconds: number;
}

/**
 * The one source of truth for "now" in the scheduler.
 *
 *   virtualNow = startedAtReal + virtualOffsetSeconds + (realNow - startedAtReal) × timeScale
 *
 * `startedAtReal` is the real instant the run started and also the virtual
 * clock's origin at that instant. `virtualOffsetSeconds` only changes on admin
 * fast-forward / speed changes so the virtual clock stays continuous.
 */
export function virtualNow(run: ClockRun, realNow: Date = new Date()): Date {
  const elapsedRealMs = realNow.getTime() - run.startedAtReal.getTime();
  const virtualMs =
    run.startedAtReal.getTime() +
    run.virtualOffsetSeconds * 1000 +
    elapsedRealMs * run.timeScale;
  return new Date(virtualMs);
}

/** Validate a time scale from env or an admin request. */
export function assertTimeScale(value: unknown, context = "timeScale"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new SchedulerError(
      "INVALID_TIME_SCALE",
      `${context} must be a finite number greater than 0`,
      400,
    );
  }
  return value;
}

export function parseTimeScale(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TIME_SCALE;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new SchedulerError(
      "INVALID_TIME_SCALE",
      `TIME_SCALE must be a finite number greater than 0 (received "${raw}")`,
      500,
    );
  }
  return value;
}

export function getEnvTimeScale(
  env: Record<string, string | undefined> = process.env,
): number {
  return parseTimeScale(env.TIME_SCALE);
}

/**
 * New virtual offset that changes the speed while holding virtualNow exactly
 * where it was at `realNow`:
 *   offset' = offset + elapsedRealSeconds × (oldScale − newScale)
 */
export function offsetAfterScaleChange(
  run: ClockRun,
  newScale: number,
  realNow: Date,
): number {
  assertTimeScale(newScale);
  const elapsedRealSeconds = (realNow.getTime() - run.startedAtReal.getTime()) / 1000;
  return run.virtualOffsetSeconds + elapsedRealSeconds * (run.timeScale - newScale);
}

/**
 * New virtual offset that lands virtualNow exactly on `targetVirtual` at
 * `realNow`. Target must be strictly after the current virtual time.
 */
export function offsetAfterFastForward(
  run: ClockRun,
  targetVirtual: Date,
  realNow: Date,
): { offsetSeconds: number; previousVirtualNow: Date; jumpMs: number } {
  if (Number.isNaN(targetVirtual.getTime())) {
    throw new SchedulerError("INVALID_TARGET", "Fast-forward target is not a valid date", 400);
  }
  const previousVirtualNow = virtualNow(run, realNow);
  const jumpMs = targetVirtual.getTime() - previousVirtualNow.getTime();
  if (jumpMs <= 0) {
    throw new SchedulerError(
      "TARGET_NOT_IN_FUTURE",
      `Fast-forward target (${targetVirtual.toISOString()}) must be after the current virtual time (${previousVirtualNow.toISOString()})`,
      400,
    );
  }
  return {
    offsetSeconds: run.virtualOffsetSeconds + jumpMs / 1000,
    previousVirtualNow,
    jumpMs,
  };
}

/** Round an offset to microseconds to avoid float dust in the DB. */
export function roundOffsetSeconds(seconds: number): number {
  return Math.round(seconds * 1_000_000) / 1_000_000;
}

/** Human-readable duration for activity logs, e.g. "3d 0h", "1h 30m". */
export function formatDuration(ms: number): string {
  const absMs = Math.abs(ms);
  if (absMs < 60_000) return `${Math.max(1, Math.round(absMs / 1000))}s`;
  const totalMinutes = Math.round(absMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
  return parts.join(" ");
}
