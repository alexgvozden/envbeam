import pc from 'picocolors';
import { makeLogger, makePrompter, runCommand, type GlobalCliOptions } from '../shared.js';
import { resolveEnvContext } from './shared.js';
import { isExpired } from '../../core/util/duration.js';
import { estimateCost, formatUsd, totalMonthlyUsd } from '../../core/environments/cost.js';
import type { EnvironmentEntry } from '../../core/environments/types.js';

export interface EnvListCliOptions extends GlobalCliOptions {
  json?: boolean;
  /** Only environments past their idle/age threshold or TTL deadline. */
  stale?: boolean;
  /** List across all projects, not just the current workspace. */
  all?: boolean;
}

function ageDays(iso: string | undefined, now: Date): number | undefined {
  if (!iso) return undefined;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return undefined;
  return Math.floor((now.getTime() - t) / 86_400_000);
}

/** An env is stale when its TTL deadline has passed. */
export function isStale(e: EnvironmentEntry, now: Date): boolean {
  return isExpired(e.deleteAfter, now);
}

/** `envbeam env list` — list environments with age, status, URL, and stale flag. */
export async function envListCommand(opts: EnvListCliOptions): Promise<number> {
  const logger = makeLogger(opts);
  const prompter = makePrompter(opts);

  return runCommand(logger, async () => {
    const ctx = await resolveEnvContext(logger, prompter);
    const now = new Date();
    let envs = await ctx.store.list(opts.all ? undefined : ctx.project);
    envs = envs.filter((e) => e.status !== 'deleted');
    if (opts.stale) envs = envs.filter((e) => isStale(e, now));

    if (opts.json) {
      console.log(
        JSON.stringify(
          envs.map((e) => ({ ...e, stale: isStale(e, now), cost: estimateCost(e, now) })),
          null,
          2,
        ),
      );
      return 0;
    }

    if (envs.length === 0) {
      logger.raw(pc.dim(opts.stale ? 'No stale environments.' : 'No environments.'));
      if (!opts.stale) logger.hint('Create one with `envbeam push --target cloudflare --env NAME`.');
      return 0;
    }

    logger.raw('');
    logger.raw(pc.bold(opts.all ? 'Environments (all projects)' : `Environments — ${ctx.project ?? ''}`));
    logger.raw('');
    const nameW = Math.max(12, ...envs.map((e) => e.name.length));
    const header = `${'NAME'.padEnd(nameW)}  ${'STATUS'.padEnd(12)}  ${'AGE'.padEnd(6)}  ${'~COST/MO'.padEnd(9)}  URL`;
    logger.raw(pc.dim(header));
    logger.raw(pc.dim('─'.repeat(Math.min(header.length + 10, 100))));

    for (const e of [...envs].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const age = ageDays(e.createdAt, now);
      const ageStr = age === undefined ? '—' : `${age}d`;
      const stale = isStale(e, now);
      const cost = formatUsd(estimateCost(e, now).estMonthlyUsd);
      const statusColor =
        e.status === 'running' ? pc.green : e.status === 'error' ? pc.red : pc.yellow;
      const line =
        `${e.name.padEnd(nameW)}  ${statusColor(e.status.padEnd(12))}  ${ageStr.padEnd(6)}  ${cost.padEnd(9)}  ` +
        `${pc.dim(e.cloudflare.url ?? '—')}${stale ? pc.yellow('  ⚠ stale') : ''}`;
      logger.raw(line);
    }
    logger.raw('');
    logger.raw(pc.dim(`Est. total ~${formatUsd(totalMonthlyUsd(envs))}/mo (approximate — active time only; scale-to-zero costs less).`));
    const staleCount = envs.filter((e) => isStale(e, now)).length;
    if (staleCount > 0 && !opts.stale) {
      logger.hint(`${staleCount} stale env(s) still billing — \`envbeam env list --stale\` or \`envbeam env gc\`.`);
    }
    return 0;
  });
}
