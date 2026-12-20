import pc from 'picocolors';
import { buildRunContext, type RunContext } from '../../core/pipeline/context.js';
import { makeLogger, makePrompter, runCommand, type GlobalCliOptions } from '../shared.js';
import { EnvbeamError } from '../../core/util/errors.js';
import { ensureStorageReady } from '../storage.js';
import {
  createEnvironmentRegistryStore,
  type EnvironmentRegistryStore,
} from '../../core/environments/registry.js';
import { teardownEnvironment } from '../../core/environments/provision.js';
import { parseDurationMs } from '../../core/util/duration.js';
import type { EnvironmentEntry } from '../../core/environments/types.js';
import { isStale } from './list.js';

export interface EnvGcCliOptions extends GlobalCliOptions {
  /** Reap envs created at least this long ago (e.g. "3d"), regardless of TTL. */
  olderThan?: string;
  /** Reap envs idle (no activity) at least this long (e.g. "48h"). */
  idle?: string;
  /** Consider environments across all projects, not just the current workspace. */
  all?: boolean;
  json?: boolean;
}

/**
 * Test seam: `envbeam env gc` builds its own RunContext + store from disk/global
 * config. Tests inject a ready-made pair to exercise the command without touching
 * real config or storage.
 */
export interface EnvGcDeps {
  ctx?: RunContext;
  store?: EnvironmentRegistryStore;
}

/** A duration threshold that actually constrains selection (never/undefined dropped). */
interface Threshold {
  ms: number;
  label: string;
}

interface GcThresholds {
  olderThan?: Threshold;
  idle?: Threshold;
}

/**
 * Parse the `--older-than` / `--idle` thresholds once. A threshold of "never"
 * (or an absent flag) is dropped — it never matches — so callers only see the
 * criteria that can actually select an env. Invalid durations throw (exit 2).
 */
function parseThresholds(opts: { olderThan?: string; idle?: string }): GcThresholds {
  const one = (raw: string | undefined): Threshold | undefined => {
    if (raw === undefined) return undefined;
    const ms = parseDurationMs(raw);
    return ms === 'never' ? undefined : { ms, label: raw };
  };
  return { olderThan: one(opts.olderThan), idle: one(opts.idle) };
}

function msSince(iso: string | undefined, now: Date): number | undefined {
  if (!iso) return undefined;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return undefined;
  return now.getTime() - t;
}

/**
 * The reasons (if any) an env is a GC candidate. An empty array means "keep it".
 * An env is a candidate if it is past its TTL, or older than `--older-than`, or
 * idle beyond `--idle`. Missing/invalid dates simply skip that criterion.
 */
function reasonsFor(entry: EnvironmentEntry, thresholds: GcThresholds, now: Date): string[] {
  const reasons: string[] = [];
  if (isStale(entry, now)) reasons.push('past TTL');

  if (thresholds.olderThan) {
    const age = msSince(entry.createdAt, now);
    if (age !== undefined && age >= thresholds.olderThan.ms) {
      reasons.push(`age ≥ ${thresholds.olderThan.label}`);
    }
  }

  if (thresholds.idle) {
    const idleFor = msSince(entry.lastSeenActiveAt, now);
    if (idleFor !== undefined && idleFor >= thresholds.idle.ms) {
      reasons.push(`idle ≥ ${thresholds.idle.label}`);
    }
  }

  return reasons;
}

/**
 * Pure selection: which of `envs` should be reaped, given the thresholds. Shared
 * by the command and unit-tested directly. Does not filter `status` — the caller
 * excludes tombstones before calling.
 */
export function selectGcCandidates(
  envs: EnvironmentEntry[],
  opts: { olderThan?: string; idle?: string },
  now: Date,
): EnvironmentEntry[] {
  const thresholds = parseThresholds(opts);
  return envs.filter((e) => reasonsFor(e, thresholds, now).length > 0);
}

/**
 * `envbeam env gc` — bulk-prune stale/idle environments. Non-interactive by
 * default for CI/cron: with `--yes` (or no TTY) it reaps without prompting;
 * interactively it lists candidates and confirms once. GC always purges the
 * environment's R2 state — these records are being reaped, not archived.
 */
export async function envGcCommand(opts: EnvGcCliOptions, deps: EnvGcDeps = {}): Promise<number> {
  const logger = makeLogger(opts);
  const prompter = makePrompter(opts);

  return runCommand(logger, async () => {
    const ctx = deps.ctx ?? (await buildRunContext({ dryRun: opts.dryRun, logger, prompter }));
    if (!deps.ctx) {
      if (!(await ensureStorageReady({ runner: ctx.runner, logger, prompter }))) {
        throw new EnvbeamError('Storage is required for environments but is not configured.', {
          exitCode: 2,
        });
      }
    }
    const store = deps.store ?? (await createEnvironmentRegistryStore(ctx.runner));

    const now = new Date();
    const thresholds = parseThresholds(opts);
    const all = (await store.list(opts.all ? undefined : ctx.config.workspace)).filter(
      (e) => e.status !== 'deleted',
    );
    const candidates = all
      .map((entry) => ({ entry, reasons: reasonsFor(entry, thresholds, now) }))
      .filter((c) => c.reasons.length > 0);

    if (candidates.length === 0) {
      if (opts.json) {
        console.log(JSON.stringify({ reaped: [] }));
      } else {
        logger.raw('No environments to reap.');
      }
      return 0;
    }

    if (!opts.json) {
      logger.raw('');
      logger.raw(pc.bold(`${candidates.length} environment(s) to reap:`));
      for (const { entry, reasons } of candidates) {
        logger.raw(`  ${entry.name} ${pc.dim(`(${reasons.join(', ')})`)}`);
      }
      logger.raw('');
    }

    if (!opts.yes && prompter.interactive) {
      const ok = await prompter.confirm(`Delete ${candidates.length} environment(s)?`, false);
      if (!ok) {
        logger.raw('Cancelled.');
        return 1;
      }
    }

    const reaped: string[] = [];
    for (const { entry } of candidates) {
      try {
        await teardownEnvironment(ctx, store, entry, { purgeState: true });
        reaped.push(entry.name);
      } catch (err) {
        logger.warn(`Failed to reap "${entry.name}": ${(err as Error)?.message ?? String(err)}`);
      }
    }

    if (opts.json) {
      console.log(JSON.stringify({ reaped }));
      return 0;
    }
    logger.success(`Reaped ${reaped.length} environment(s).`);
    return 0;
  });
}
