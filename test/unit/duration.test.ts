import { describe, it, expect } from 'vitest';
import {
  parseDurationMs,
  computeDeleteAfter,
  formatDuration,
  isExpired,
} from '../../src/core/util/duration.js';
import { EnvbeamError } from '../../src/core/util/errors.js';

describe('parseDurationMs', () => {
  it('parses seconds', () => {
    expect(parseDurationMs('30s')).toBe(30 * 1000);
  });

  it('parses minutes', () => {
    expect(parseDurationMs('90m')).toBe(90 * 60 * 1000);
  });

  it('parses hours', () => {
    expect(parseDurationMs('24h')).toBe(24 * 60 * 60 * 1000);
  });

  it('parses days', () => {
    expect(parseDurationMs('3d')).toBe(3 * 24 * 60 * 60 * 1000);
  });

  it('parses weeks', () => {
    expect(parseDurationMs('1w')).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('parses a combined form like 1h30m', () => {
    expect(parseDurationMs('1h30m')).toBe(60 * 60 * 1000 + 30 * 60 * 1000);
  });

  it('is case-insensitive and trims whitespace', () => {
    expect(parseDurationMs('  24H  ')).toBe(24 * 60 * 60 * 1000);
  });

  it('returns "never" for the literal "never" (case-insensitive)', () => {
    expect(parseDurationMs('never')).toBe('never');
    expect(parseDurationMs('NEVER')).toBe('never');
    expect(parseDurationMs('  Never  ')).toBe('never');
  });

  it('throws EnvbeamError on empty input', () => {
    expect(() => parseDurationMs('')).toThrow(EnvbeamError);
    expect(() => parseDurationMs('   ')).toThrow(EnvbeamError);
  });

  it('throws EnvbeamError on invalid input', () => {
    expect(() => parseDurationMs('garbage')).toThrow(EnvbeamError);
    expect(() => parseDurationMs('24x')).toThrow(EnvbeamError);
    expect(() => parseDurationMs('h24')).toThrow(EnvbeamError);
  });

  it('throws with exitCode 2 and a helpful message', () => {
    let caught: unknown;
    try {
      parseDurationMs('nope');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(EnvbeamError);
    expect((caught as EnvbeamError).exitCode).toBe(2);
    expect((caught as EnvbeamError).message).toContain('Invalid duration: "nope"');
  });
});

describe('computeDeleteAfter', () => {
  const from = new Date('2026-01-01T00:00:00Z');

  it('returns undefined for "never"', () => {
    expect(computeDeleteAfter('never', from)).toBeUndefined();
  });

  it('returns a correct future ISO string for a bounded ttl', () => {
    expect(computeDeleteAfter('24h', from)).toBe('2026-01-02T00:00:00.000Z');
  });

  it('handles combined durations', () => {
    expect(computeDeleteAfter('1h30m', from)).toBe('2026-01-01T01:30:00.000Z');
  });
});

describe('formatDuration', () => {
  it('formats minutes as compact hm form', () => {
    expect(formatDuration(90 * 60 * 1000)).toBe('1h30m');
  });

  it('formats whole days', () => {
    expect(formatDuration(3 * 24 * 60 * 60 * 1000)).toBe('3d');
  });

  it('formats seconds', () => {
    expect(formatDuration(45 * 1000)).toBe('45s');
  });

  it('formats whole weeks', () => {
    expect(formatDuration(7 * 24 * 60 * 60 * 1000)).toBe('1w');
  });

  it('omits zero-valued components', () => {
    expect(formatDuration(60 * 60 * 1000)).toBe('1h');
  });

  it('formats zero as 0s', () => {
    expect(formatDuration(0)).toBe('0s');
  });
});

describe('isExpired', () => {
  const now = new Date('2026-01-01T00:00:00Z');

  it('is false when deleteAfter is undefined', () => {
    expect(isExpired(undefined, now)).toBe(false);
  });

  it('is true when deleteAfter is in the past', () => {
    expect(isExpired('2025-12-31T00:00:00Z', now)).toBe(true);
  });

  it('is false when deleteAfter is in the future', () => {
    expect(isExpired('2026-01-02T00:00:00Z', now)).toBe(false);
  });
});
