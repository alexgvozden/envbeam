import { describe, it, expect } from 'vitest';
import {
  estimateCost,
  formatUsd,
  totalMonthlyUsd,
  INSTANCE_MONTHLY_USD,
  DEFAULT_MONTHLY_USD,
} from '../../src/core/environments/cost.js';
import {
  environmentEntrySchema,
  type EnvironmentEntry,
  type EnvironmentStatus,
} from '../../src/core/environments/types.js';

const NOW = new Date('2026-07-13T00:00:00Z');
const MS_PER_30_DAYS = 30 * 24 * 60 * 60 * 1000;

/** Build a minimal, schema-valid entry, filling the rest with sensible defaults. */
function makeEntry(opts: {
  name?: string;
  instanceType?: string;
  createdAt?: string;
  status?: EnvironmentStatus;
}): EnvironmentEntry {
  const name = opts.name ?? 'test-env';
  return environmentEntrySchema.parse({
    id: `id-${name}`,
    name,
    project: 'proj',
    status: opts.status ?? 'running',
    cloudflare: { workerName: `worker-${name}`, instanceType: opts.instanceType },
    state: { r2Prefix: `r2/${name}` },
    createdAt: opts.createdAt ?? NOW.toISOString(),
  });
}

describe('estimateCost', () => {
  it('maps a known instance type to its rate', () => {
    const entry = makeEntry({ instanceType: 'standard-3', createdAt: NOW.toISOString() });
    expect(estimateCost(entry, NOW).estMonthlyUsd).toBe(INSTANCE_MONTHLY_USD['standard-3']);
    expect(estimateCost(entry, NOW).estMonthlyUsd).toBe(40);
  });

  it('falls back to DEFAULT_MONTHLY_USD for an unknown type', () => {
    const entry = makeEntry({ instanceType: 'mystery-9' });
    expect(estimateCost(entry, NOW).estMonthlyUsd).toBe(DEFAULT_MONTHLY_USD);
  });

  it('falls back to DEFAULT_MONTHLY_USD for an undefined type', () => {
    const entry = makeEntry({ instanceType: undefined });
    expect(estimateCost(entry, NOW).estMonthlyUsd).toBe(DEFAULT_MONTHLY_USD);
  });

  it('always flags the estimate as approximate', () => {
    const entry = makeEntry({ instanceType: 'dev' });
    expect(estimateCost(entry, NOW).approximate).toBe(true);
  });

  it('accrues sinceUsd ≈ the monthly rate over exactly 30 days (standard-2)', () => {
    const createdAt = new Date(NOW.getTime() - MS_PER_30_DAYS).toISOString();
    const entry = makeEntry({ instanceType: 'standard-2', createdAt });
    const { sinceUsd } = estimateCost(entry, NOW);
    // 30 days on a 20/mo rate == 20; allow a cent of rounding slack.
    expect(sinceUsd).toBeCloseTo(INSTANCE_MONTHLY_USD['standard-2']!, 1);
    expect(sinceUsd).toBe(20);
  });

  it('returns sinceUsd 0 for a missing createdAt', () => {
    const entry = makeEntry({ instanceType: 'standard-2', createdAt: NOW.toISOString() });
    // Bypass the schema (which requires createdAt) to simulate a corrupt record.
    const broken = { ...entry, createdAt: undefined } as unknown as EnvironmentEntry;
    expect(estimateCost(broken, NOW).sinceUsd).toBe(0);
  });

  it('returns sinceUsd 0 for a garbage createdAt', () => {
    const entry = makeEntry({ instanceType: 'standard-2' });
    const broken = { ...entry, createdAt: 'not-a-date' } as EnvironmentEntry;
    expect(estimateCost(broken, NOW).sinceUsd).toBe(0);
  });
});

describe('formatUsd', () => {
  it('formats with two decimals and a leading $', () => {
    expect(formatUsd(14.2)).toBe('$14.20');
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(5)).toBe('$5.00');
  });
});

describe('totalMonthlyUsd', () => {
  it('sums non-deleted entries and skips deleted ones', () => {
    const entries = [
      makeEntry({ name: 'a', instanceType: 'standard-1' }), // 10
      makeEntry({ name: 'b', instanceType: 'standard-3' }), // 40
      makeEntry({ name: 'c', instanceType: 'standard-2', status: 'deleted' }), // skipped
      makeEntry({ name: 'd', instanceType: 'mystery' }), // 20 (default)
    ];
    expect(totalMonthlyUsd(entries)).toBe(70);
  });

  it('returns 0 for an empty list', () => {
    expect(totalMonthlyUsd([])).toBe(0);
  });
});
