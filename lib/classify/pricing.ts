import type { ModelTokenUsage } from "./types";

/**
 * DeepSeek `deepseek-flash` published per-1M-token prices (USD), checked
 * 2026-12-27. Off-peak is half of peak. Peak hours are 01:00–04:00 and
 * 06:00–10:00 UTC, Monday–Friday.
 */
export const DEEPSEEK_FLASH_PRICES_USD_PER_MTOK = {
  peak: {
    cacheHitInput: 0.006,
    cacheMissInput: 0.3,
    output: 1.2,
  },
  offPeak: {
    cacheHitInput: 0.003,
    cacheMissInput: 0.15,
    output: 0.6,
  },
} as const;

export function isDeepSeekPeakUtc(date: Date): boolean {
  const weekday = date.getUTCDay(); // 0 = Sunday, 6 = Saturday
  if (weekday === 0 || weekday === 6) return false;
  const hour = date.getUTCHours();
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export function computeUsageCostUsd(
  usage: ModelTokenUsage,
  at: Date = new Date(),
): number {
  const prices = isDeepSeekPeakUtc(at)
    ? DEEPSEEK_FLASH_PRICES_USD_PER_MTOK.peak
    : DEEPSEEK_FLASH_PRICES_USD_PER_MTOK.offPeak;
  const promptTokens = Math.max(0, usage.promptTokens);
  const cacheHit = Math.max(
    0,
    Math.min(promptTokens, usage.promptCacheHitTokens ?? 0),
  );
  const cacheMiss =
    usage.promptCacheMissTokens !== undefined
      ? Math.max(0, usage.promptCacheMissTokens)
      : Math.max(0, promptTokens - cacheHit);
  const output = Math.max(0, usage.completionTokens);
  const cost =
    cacheHit * prices.cacheHitInput +
    cacheMiss * prices.cacheMissInput +
    output * prices.output;
  return cost / 1_000_000;
}

export function addTokenUsage(
  base: ModelTokenUsage,
  next: ModelTokenUsage | undefined,
): ModelTokenUsage {
  if (!next) return base;
  const merged: ModelTokenUsage = {
    promptTokens: base.promptTokens + next.promptTokens,
    completionTokens: base.completionTokens + next.completionTokens,
    totalTokens: base.totalTokens + next.totalTokens,
  };
  const hit = (base.promptCacheHitTokens ?? 0) + (next.promptCacheHitTokens ?? 0);
  const miss = (base.promptCacheMissTokens ?? 0) + (next.promptCacheMissTokens ?? 0);
  if (hit > 0 || base.promptCacheHitTokens !== undefined || next.promptCacheHitTokens !== undefined) {
    merged.promptCacheHitTokens = hit;
  }
  if (miss > 0 || base.promptCacheMissTokens !== undefined || next.promptCacheMissTokens !== undefined) {
    merged.promptCacheMissTokens = miss;
  }
  return merged;
}

export function emptyTokenUsage(): ModelTokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

/**
 * Conservative maximum USD cost of one classifier reply attempt
 * (DEFAULT max tokens + generous prompt budget at peak prices).
 */
export function maxClassifierAttemptCostUsd(maxTokens = 700): number {
  const peak = DEEPSEEK_FLASH_PRICES_USD_PER_MTOK.peak;
  const maxPromptTokens = 4500;
  return (
    (maxPromptTokens * peak.cacheMissInput + maxTokens * peak.output) / 1_000_000
  );
}

/** Conservative per-reply budget reservation (up to one retry = 2 calls). */
export function reservePerReplyBudgetUsd(maxTokens = 700): number {
  return maxClassifierAttemptCostUsd(maxTokens) * 2;
}
