import { buildRunContext } from '../../core/pipeline/context.js';
import { makeLogger, makePrompter, runCommand, type GlobalCliOptions } from '../shared.js';
import { EnvbeamError } from '../../core/util/errors.js';
import { ensureStorageReady } from '../storage.js';
import { createEnvironmentRegistryStore } from '../../core/environments/registry.js';
import { teardownEnvironment } from '../../core/environments/provision.js';

export interface EnvDeleteCliOptions extends GlobalCliOptions {
  /** Also delete the environment's R2 state prefix. */
  purgeState?: boolean;
  json?: boolean;
}

/** `envbeam env delete NAME` — tear down the Worker/containers, deregister, optionally purge R2. */
export async function envDeleteCommand(name: string, opts: EnvDeleteCliOptions): Promise<number> {
  const logger = makeLogger(opts);
  const prompter = makePrompter(opts);

  return runCommand(logger, async () => {
    const ctx = await buildRunContext({ dryRun: opts.dryRun, logger, prompter });
    if (!(await ensureStorageReady({ runner: ctx.runner, logger, prompter }))) {
      throw new EnvbeamError('Storage is required for environments but is not configured.', { exitCode: 2 });
    }
    const store = await createEnvironmentRegistryStore(ctx.runner);
    const project = ctx.config.workspace;
    const entry = await store.get(project, name);
    if (!entry) {
      throw new EnvbeamError(`No environment "${name}" for project "${project}".`, {
        exitCode: 1,
        hint: 'Run `envbeam env list` to see what exists.',
      });
    }

    if (!opts.yes && prompter.interactive) {
      const ok = await prompter.confirm(
        `Delete environment "${name}" (${entry.cloudflare.workerName})${opts.purgeState ? ' and purge its R2 state' : ''}?`,
        false,
      );
      if (!ok) {
        logger.raw('Cancelled.');
        return 1;
      }
    }

    await teardownEnvironment(ctx, store, entry, { purgeState: opts.purgeState });

    if (opts.json) {
      console.log(JSON.stringify({ name, deleted: true, purgedState: !!opts.purgeState }));
      return 0;
    }
    logger.success(`Deleted environment "${name}".`);
    return 0;
  });
}
