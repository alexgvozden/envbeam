import pc from 'picocolors';
import { makeLogger, makePrompter, runCommand, type GlobalCliOptions } from '../shared.js';
import { EnvbeamError } from '../../core/util/errors.js';
import { resolveEnvContext } from './shared.js';
import { isStale } from './list.js';
import { estimateCost, formatUsd } from '../../core/environments/cost.js';

export interface EnvStatusCliOptions extends GlobalCliOptions {
  json?: boolean;
}

/** `envbeam env status NAME` — detailed status + URL + TTL for one environment. */
export async function envStatusCommand(name: string, opts: EnvStatusCliOptions): Promise<number> {
  const logger = makeLogger(opts);
  const prompter = makePrompter(opts);

  return runCommand(logger, async () => {
    const ctx = await resolveEnvContext(logger, prompter, { requireWorkspace: true });
    const entry = await ctx.store.get(ctx.project!, name);
    if (!entry) {
      throw new EnvbeamError(`No environment "${name}" for project "${ctx.project}".`, {
        exitCode: 1,
        hint: 'Run `envbeam env list` to see what exists.',
      });
    }

    const now = new Date();
    if (opts.json) {
      console.log(JSON.stringify({ ...entry, stale: isStale(entry, now), cost: estimateCost(entry, now) }, null, 2));
      return 0;
    }

    const row = (k: string, v: string | undefined) =>
      logger.raw(`  ${k.padEnd(16)} ${v ? pc.dim(v) : pc.dim('—')}`);
    logger.raw('');
    logger.raw(pc.bold(`Environment: ${entry.name}`) + pc.dim(`  (${entry.project})`));
    logger.raw('');
    row('Status', entry.status);
    row('URL', entry.cloudflare.url);
    row('Worker', entry.cloudflare.workerName);
    row('Instance', entry.cloudflare.instanceType);
    row('Branch', entry.source.branch);
    row('Commit', entry.source.commit?.slice(0, 12) + (entry.source.dirty ? ' (dirty)' : ''));
    row('Created', entry.createdAt);
    row('Last deploy', entry.lastDeployedAt);
    row('TTL', entry.ttl);
    row('Delete after', entry.deleteAfter);
    row('R2 state', entry.state.r2Prefix);
    const cost = estimateCost(entry, now);
    row('Est. cost', `~${formatUsd(cost.estMonthlyUsd)}/mo · ~${formatUsd(cost.sinceUsd)} since created (approximate)`);
    if (isStale(entry, now)) {
      logger.raw('');
      logger.warn('This environment is past its TTL deadline and is still billing.');
      logger.hint(`Delete it: \`envbeam env delete ${entry.name}\``);
    }
    return 0;
  });
}
