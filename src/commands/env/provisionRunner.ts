import pc from 'picocolors';
import { buildRunContext } from '../../core/pipeline/context.js';
import { EnvbeamError } from '../../core/util/errors.js';
import { ensureStorageReady } from '../storage.js';
import { ensureTools } from '../../core/util/tools.js';
import { createEnvironmentRegistryStore } from '../../core/environments/registry.js';
import { provisionEnvironment } from '../../core/environments/provision.js';
import { resolveEnvName } from './shared.js';
import type { Logger } from '../../core/util/logger.js';
import type { Prompter } from '../../core/util/prompt.js';
import type { GlobalCliOptions } from '../shared.js';

/** How an existing (or missing) env name is treated. */
export type NamePolicy = 'create-only' | 'update-only' | 'create-or-update';

export interface ProvisionCliOptions extends GlobalCliOptions {
  env?: string;
  ttl?: string;
  instanceType?: string;
  public?: boolean;
  json?: boolean;
}

/**
 * Shared engine behind `env create`, `env update`, and `push --target
 * cloudflare`: resolve context + name, enforce the create/update policy, run
 * {@link provisionEnvironment}, and report (human or `--json`). Returns a
 * process exit code.
 */
export async function runProvision(
  logger: Logger,
  prompter: Prompter,
  opts: ProvisionCliOptions,
  policy: NamePolicy,
): Promise<number> {
  const ctx = await buildRunContext({ dryRun: opts.dryRun, logger, prompter });

  if (!(await ensureStorageReady({ runner: ctx.runner, logger, prompter }))) {
    throw new EnvbeamError('Storage is required for environments but is not configured.', {
      exitCode: 2,
      hint: 'Run `envbeam storage setup` (Cloudflare R2).',
    });
  }
  // The env deploy shells out to wrangler; install it for the user if missing.
  const tools = await ensureTools(['wrangler'], ctx.runner, logger, prompter);
  if (!tools.allInstalled) {
    throw new EnvbeamError(`Missing required tools: ${tools.missing.join(', ')}`, { exitCode: 2 });
  }

  const store = await createEnvironmentRegistryStore(ctx.runner);
  const project = ctx.config.workspace;

  const name = await resolveEnvName(
    {
      runner: ctx.runner,
      store,
      project,
      config: ctx.config,
      workspaceRoot: ctx.workspaceRoot,
      environments: ctx.config.environments,
    },
    prompter,
    { env: opts.env, forCreate: policy !== 'update-only' },
  );

  const existing = await store.get(project, name);
  if (policy === 'create-only' && existing) {
    throw new EnvbeamError(`Environment "${name}" already exists.`, {
      exitCode: 1,
      hint: `Use \`envbeam env update ${name}\` (or \`push\`) to redeploy it.`,
    });
  }
  if (policy === 'update-only' && !existing) {
    throw new EnvbeamError(`No environment "${name}" to update.`, {
      exitCode: 1,
      hint: `Create it with \`envbeam env create ${name}\`.`,
    });
  }

  const result = await provisionEnvironment(ctx, store, {
    name,
    ttl: opts.ttl,
    instanceType: opts.instanceType,
    public: opts.public,
  });

  if (opts.json) {
    console.log(JSON.stringify({ name: result.entry.name, url: result.url ?? null, status: result.entry.status, created: result.created }));
    return 0;
  }

  logger.raw('');
  logger.success(`${result.created ? 'Created' : 'Updated'} environment "${result.entry.name}".`);
  if (result.url) logger.raw(`  ${pc.bold('URL')}  ${result.url}`);
  if (result.entry.deleteAfter) {
    logger.hint(`Self-deletes after ${result.entry.ttl} (resets on every deploy). Deadline: ${result.entry.deleteAfter}.`);
  }
  return 0;
}
