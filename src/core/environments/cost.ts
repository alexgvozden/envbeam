import type { EnvironmentEntry } from './types.js';

/**
 * COARSE, deliberately-approximate cost estimates for Cloudflare container
 * environments (design ref planning/CLOUDFLARE_TARGET.md §8, O7). These power
 * the cost *hints* in `env list` / `env status` / `doctor` — they are not, and
 * are not meant to be, billing-accurate. Refine against the billing API later.
 *
 * Cloudflare bills on active CPU + memory time (with scale-to-zero), so the
 * figures below are upper-bound "always-on" monthly rates: what an instance
 * *would* cost if it ran 24/7 for a month. Real usage-based cost is lower.
 */

const MS_PER_30_DAYS = 30 * 24 * 60 * 60 * 1000;

/** Approximate monthly USD per instance type, assuming a 24/7 month. */
export const INSTANCE_MONTHLY_USD: Record<string, number> = {
  dev: 5,
  'standard-1': 10,
  'standard-2': 20,
  'standard-3': 40,
  'standard-4': 80,
};

/** Fallback monthly rate for an unknown or undefined instance type. */
export const DEFAULT_MONTHLY_USD = 20;

export interface CostEstimate {
  estMonthlyUsd: number;
  sinceUsd: number;
  approximate: true;
}

function round(n: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(n * factor) / factor;
}

/** Monthly rate for an instance type, falling back to DEFAULT for unknowns. */
function monthlyRateFor(instanceType: string | undefined): number {
  if (instanceType !== undefined && instanceType in INSTANCE_MONTHLY_USD) {
    return INSTANCE_MONTHLY_USD[instanceType]!;
  }
  return DEFAULT_MONTHLY_USD;
}

/**
 * Estimate the cost of a single environment. `sinceUsd` assumes the instance
 * has been allocated continuously since `createdAt` — a deliberate over-estimate
 * (ignores scale-to-zero) that errs toward a "you're still paying" nudge.
 */
export function estimateCost(entry: EnvironmentEntry, now: Date): CostEstimate {
  const monthlyRate = monthlyRateFor(entry.cloudflare?.instanceType);
  const estMonthlyUsd = round(monthlyRate, 1);

  let sinceUsd = 0;
  const createdMs = entry.createdAt ? new Date(entry.createdAt).getTime() : NaN;
  if (!Number.isNaN(createdMs)) {
    const elapsedMs = now.getTime() - createdMs;
    if (elapsedMs > 0) {
      sinceUsd = round(Math.max(0, monthlyRate * (elapsedMs / MS_PER_30_DAYS)), 2);
    }
  }

  return { estMonthlyUsd, sinceUsd, approximate: true };
}

/** Format a USD amount like `$14.20` (two decimals, leading `$`). */
export function formatUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** Sum of estimated monthly cost across all non-deleted entries. */
export function totalMonthlyUsd(entries: EnvironmentEntry[]): number {
  const total = entries
    .filter((e) => e.status !== 'deleted')
    .reduce((sum, e) => sum + monthlyRateFor(e.cloudflare?.instanceType), 0);
  return round(total, 1);
}
