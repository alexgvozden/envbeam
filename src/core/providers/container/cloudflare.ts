import path from 'node:path';
import type {
  ContainerProvider,
  ContainerStatus,
  ProviderContext,
  ToolRequirement,
} from '../types.js';
import type { ProviderFactory } from '../registry.js';
import { EnvbeamError } from '../../util/errors.js';
import { findWranglerConfig, wranglerConfigName } from '../../detect/cloudflare.js';

/**
 * Cloudflare Containers provider. Deploys a single Worker + its bound
 * container(s) by shelling out to `wrangler` — the analog of how the compose
 * provider drives `docker compose`. `up` = `wrangler deploy`, `down` =
 * `wrangler delete`, `status` = `wrangler deployments`.
 *
 * The container disk is ephemeral on Cloudflare (a sleep/restart gets a fresh
 * image), so durable state lives in R2 and is hydrated on boot — exactly
 * envbeam's pause/resume model. This provider only owns the deploy lifecycle;
 * the environment orchestrator (P3) composes app + DB on top and runs the
 * in-container `resume` to hydrate from R2.
 *
 * Auth is via `CLOUDFLARE_API_TOKEN` (and `CLOUDFLARE_ACCOUNT_ID`), matching
 * wrangler's own precedence; interactively, `wrangler login` also works.
 */
export class CloudflareContainerProvider implements ContainerProvider {
  readonly name = 'cloudflare';
  readonly kind = 'container' as const;

  requiredTools(): ToolRequirement[] {
    return [
      {
        command: 'wrangler',
        versionArgs: ['--version'],
        installHint: 'Install Wrangler: npm install -g wrangler',
        authCheck: async (ctx) => {
          // A token in the environment is sufficient and non-interactive.
          if (process.env.CLOUDFLARE_API_TOKEN) return { ok: true };
          const res = await ctx.runner.run('wrangler', ['whoami'], {
            cwd: ctx.workspaceRoot,
            allowFailure: true,
            env: wranglerEnv(),
          });
          if (res.code === 0 && !/not authenticated|you are not/i.test(res.stdout + res.stderr)) {
            return { ok: true };
          }
          return {
            ok: false,
            detail: 'not authenticated — set CLOUDFLARE_API_TOKEN or run `wrangler login`',
          };
        },
      },
    ];
  }

  /** Resolve the wrangler config path (config override → auto-detect). */
  async resolveConfig(ctx: ProviderContext): Promise<string> {
    const configured = ctx.config.container?.wranglerConfig;
    if (configured) return path.resolve(ctx.workspaceRoot, configured);
    const found = await findWranglerConfig(ctx.workspaceRoot);
    if (!found) {
      throw new EnvbeamError('No wrangler config found for cloudflare container mode.', {
        exitCode: 2,
        hint: 'Set container.wranglerConfig in .envbeam.yaml or add a wrangler.toml/.jsonc.',
      });
    }
    return found;
  }

  private configArgs(file: string): string[] {
    return ['--config', file];
  }

  async up(ctx: ProviderContext): Promise<ContainerStatus> {
    const file = await this.resolveConfig(ctx);
    const rel = path.relative(ctx.workspaceRoot, file);
    if (ctx.dryRun) {
      ctx.logger.sub(`would run: wrangler deploy --config ${rel}`);
      return { running: false, services: [], detail: 'dry-run' };
    }
    ctx.logger.sub(`Deploying to Cloudflare (wrangler deploy --config ${rel})…`);
    const res = await ctx.runner.run('wrangler', ['deploy', ...this.configArgs(file)], {
      cwd: ctx.workspaceRoot,
      allowFailure: true,
      env: wranglerEnv(),
    });
    if (res.code !== 0) {
      const err = res.stderr.trim() || res.stdout.trim();
      throw new EnvbeamError(`wrangler deploy failed: ${err}`, {
        exitCode: 2,
        hint: cloudflareFailureHint(err),
      });
    }
    const url = parseDeployedUrl(res.stdout);
    const name = ctx.config.container?.workerName ?? (await wranglerConfigName(file));
    return {
      running: true,
      services: [{ name: name ?? 'worker', state: 'deployed' }],
      detail: url ? `deployed at ${url}` : 'deployed',
    };
  }

  async down(ctx: ProviderContext): Promise<void> {
    const file = await this.resolveConfig(ctx);
    if (ctx.dryRun) {
      ctx.logger.sub('would run: wrangler delete');
      return;
    }
    const name = ctx.config.container?.workerName;
    const args = ['delete', ...this.configArgs(file), '--force', ...(name ? ['--name', name] : [])];
    const res = await ctx.runner.run('wrangler', args, {
      cwd: ctx.workspaceRoot,
      allowFailure: true,
      env: wranglerEnv(),
    });
    if (res.code !== 0 && !/does not exist|not found|no worker/i.test(res.stderr)) {
      ctx.logger.warn(`wrangler delete failed: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  async status(ctx: ProviderContext): Promise<ContainerStatus> {
    const file = await this.resolveConfig(ctx);
    const name = ctx.config.container?.workerName ?? (await wranglerConfigName(file));
    const res = await ctx.runner.run('wrangler', ['deployments', 'list', ...this.configArgs(file)], {
      cwd: ctx.workspaceRoot,
      allowFailure: true,
      env: wranglerEnv(),
    });
    if (res.code !== 0) {
      return { running: false, services: [], detail: 'not deployed or wrangler unavailable' };
    }
    // A non-empty deployments list means the worker exists remotely.
    const deployed = /\bversion|deployment|created/i.test(res.stdout);
    return {
      running: deployed,
      services: deployed ? [{ name: name ?? 'worker', state: 'deployed' }] : [],
    };
  }
}

/** Pass through the Cloudflare credentials wrangler understands, if present. */
export function wranglerEnv(): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  if (process.env.CLOUDFLARE_API_TOKEN) env.CLOUDFLARE_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
  if (process.env.CLOUDFLARE_ACCOUNT_ID) env.CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
  return Object.keys(env).length ? env : undefined;
}

/** Pull the deployed URL out of `wrangler deploy` output. */
export function parseDeployedUrl(stdout: string): string | null {
  // wrangler prints e.g. "Deployed my-worker triggers ... https://my-worker.acct.workers.dev"
  const m = stdout.match(/https:\/\/[^\s]+\.workers\.dev\S*/i) ?? stdout.match(/https:\/\/[^\s]+/i);
  return m ? m[0].replace(/[.,)]+$/, '') : null;
}

/** Tailor the failure hint to what wrangler actually reported. */
export function cloudflareFailureHint(err: string): string {
  if (/not authenticated|10000|authentication error|invalid api token/i.test(err)) {
    return 'Set CLOUDFLARE_API_TOKEN (Workers Scripts + Containers edit) or run `wrangler login`.';
  }
  if (/workers\.dev|subdomain/i.test(err)) {
    return 'Register a workers.dev subdomain for the account (Cloudflare dashboard → Workers).';
  }
  if (/containers|paid plan|not entitled|billing/i.test(err)) {
    return 'Cloudflare Containers require a Workers Paid plan on the account.';
  }
  return 'Run with --verbose to see the full wrangler output.';
}

export const cloudflareProviderFactory: ProviderFactory<ContainerProvider> = {
  kind: 'container',
  name: 'cloudflare',
  create: () => new CloudflareContainerProvider(),
};
