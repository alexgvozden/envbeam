import { EnvbeamError } from './errors.js';

type Unit = 'w' | 'd' | 'h' | 'm' | 's';

/** Order matters: largest unit first, used for both parsing regex and formatting. */
const UNIT_MS: Record<Unit, number> = {
  w: 7 * 24 * 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  m: 60 * 1000,
  s: 1000,
};

function isUnit(value: string): value is Unit {
  return value in UNIT_MS;
}

const DURATION_RE = /(\d+)\s*([smhdw])/gi;

/**
 * Parse a human duration string like "24h", "3d", "90m", "1w", "30s", or a
 * combined form like "1h30m" (parts are summed). The literal "never"
 * (case-insensitive) returns the string 'never'.
 */
export function parseDurationMs(input: string): number | 'never' {
  const trimmed = input.trim();

  if (trimmed.toLowerCase() === 'never') {
    return 'never';
  }

  const invalid = (): never => {
    throw new EnvbeamError(
      `Invalid duration: "${input}". Use forms like 24h, 3d, 90m, 1w, or "never".`,
      { exitCode: 2 },
    );
  };

  if (!trimmed) invalid();

  // Ensure the whole string is composed of number+unit pairs with nothing left over.
  const stripped = trimmed.replace(/\s+/g, '');
  const matches = stripped.match(/(\d+[smhdwSMHDW])/g);
  const rejoined = matches?.join('') ?? '';
  if (!matches || rejoined.toLowerCase() !== stripped.toLowerCase()) {
    invalid();
  }

  let totalMs = 0;
  DURATION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DURATION_RE.exec(stripped)) !== null) {
    const [, amountStr, unitRaw] = match;
    const amount = Number(amountStr);
    const unit = unitRaw?.toLowerCase() ?? '';
    if (!isUnit(unit) || Number.isNaN(amount)) {
      invalid();
      return 0; // unreachable; keeps TS control-flow analysis happy
    }
    totalMs += amount * UNIT_MS[unit];
  }

  if (totalMs <= 0) invalid();

  return totalMs;
}

/**
 * Compute the ISO 8601 timestamp at which a resource with the given TTL
 * (relative to `from`) should be deleted. Returns undefined when the TTL is
 * "never".
 */
export function computeDeleteAfter(ttl: string, from: Date): string | undefined {
  const ms = parseDurationMs(ttl);
  if (ms === 'never') return undefined;
  return new Date(from.getTime() + ms).toISOString();
}

/**
 * Format a millisecond duration as a compact human string, e.g. "1h30m",
 * "3d", "45s". Largest unit first; zero-valued components are omitted.
 */
export function formatDuration(ms: number): string {
  if (ms <= 0) return '0s';

  let remaining = Math.floor(ms / 1000) * 1000;
  const parts: string[] = [];

  for (const unit of ['w', 'd', 'h', 'm', 's'] as const) {
    const unitMs = UNIT_MS[unit];
    const count = Math.floor(remaining / unitMs);
    if (count > 0) {
      parts.push(`${count}${unit}`);
      remaining -= count * unitMs;
    }
  }

  return parts.length ? parts.join('') : '0s';
}

/**
 * True when `deleteAfter` is a valid ISO timestamp in the past relative to
 * `now`. Undefined (i.e. "never" expires) is never expired.
 */
export function isExpired(deleteAfter: string | undefined, now: Date): boolean {
  if (!deleteAfter) return false;
  const t = new Date(deleteAfter).getTime();
  if (Number.isNaN(t)) return false;
  return t < now.getTime();
}
