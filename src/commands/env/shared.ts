import { RealCommandRunner, type CommandRunner } from '../../core/util/exec.js';
import { EnvbeamError } from '../../core/util/errors.js';
import { tryLoadWorkspaceConfig } from '../../core/config/load.js';
import { ensureStorageReady } from '../storage.js';
import {
  EnvironmentRegistryStore,
  createEnvironmentRegistryStore,
} from '../../core/environments/registry.js';
import { deriveEnvName } from '../../core/environments/naming.js';
import type { EnvironmentsConfig, WorkspaceConfig } from '../../core/config/schema.js';
import type { Logger } from '../../core/util/logger.js';
import type { Prompter } from '../../core/util/prompt.js';

/** Everything the `env` commands need, resolved once. */
export interface EnvContext {
  runner: CommandRunner;
  store: EnvironmentRegistryStore;
  /** The project name (workspace) — undefined outside a workspace. */
  project?: string;
  config?: WorkspaceConfig;
  workspaceRoot?: string;
  /** Merged environments config (defaults applied) — undefined if not opted in. */
  environments?: EnvironmentsConfig;
}

/**
 * Resolve the shared context for an `env` command: load the workspace config if
 * present (env list/status can run without one), self-heal storage, and build
 * the environment registry store. Storage is mandatory — envs live in R2/S3.
 */
export async function resolveEnvContext(
  logger: Logger,
  prompter: Prompter,
  opts: { runner?: CommandRunner; requireWorkspace?: boolean } = {},
): Promise<EnvContext> {
  const runner = opts.runner ?? new RealCommandRunner();
  const loaded = await tryLoadWorkspaceConfig();

  if (opts.requireWorkspace && !loaded) {
    throw new EnvbeamError('No .envbeam.yaml found in this directory or any parent.', {
      exitCode: 2,
      hint: 'Run `envbeam init` to scaffold one, or run this command inside a workspace.',
    });
  }

  if (!(await ensureStorageReady({ runner, logger, prompter }))) {
    throw new EnvbeamError('Storage is required for environments but is not configured.', {
      exitCode: 2,
      hint: 'Run `envbeam storage setup` (Cloudflare R2, Hetzner, B2, AWS, …).',
    });
  }

  const store = await createEnvironmentRegistryStore(runner);
  return {
    runner,
    store,
    project: loaded?.config.workspace,
    config: loaded?.config,
    workspaceRoot: loaded?.workspaceRoot,
    environments: loaded?.config.environments,
  };
}

/**
 * Resolve which environment name a command targets. Precedence (§7.1):
 * explicit `--env` → project default (`environments.default`) → a deterministic
 * `environments.naming` template (e.g. `pr-{pr}`, expanded from git/CI — this is
 * what lets CI run without `--env`) → prompt (with a branch-derived suggestion).
 * In non-interactive mode with none of the above, hard-error rather than invent
 * a paid env.
 */
export async function resolveEnvName(
  ctx: EnvContext,
  prompter: Prompter,
  opts: { env?: string; forCreate?: boolean },
): Promise<string> {
  if (opts.env) return opts.env;
  const configured = ctx.environments?.default;
  if (configured) return configured;

  // Deterministic naming from a template (CI-friendly, idempotent per PR/branch).
  const derived = await deriveEnvName(ctx.runner, ctx.workspaceRoot ?? process.cwd(), ctx.environments?.naming);
  if (ctx.environments?.naming && derived.name) return derived.name;

  if (!prompter.interactive) {
    throw new EnvbeamError('No environment name given and no project default or naming template set.', {
      exitCode: 2,
      hint: 'Pass --env NAME (CI must name the env explicitly), or set environments.default / environments.naming.',
    });
  }
  const name = await prompter.input('Environment name', derived.suggestion ?? '');
  if (!name.trim()) {
    throw new EnvbeamError('An environment name is required.', { exitCode: 2 });
  }
  return name.trim();
}
