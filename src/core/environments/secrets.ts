import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProviderContext } from '../providers/types.js';
import { EnvbeamError } from '../util/errors.js';
import { wranglerEnv } from '../providers/container/cloudflare.js';

/**
 * Injecting an environment's secrets into Cloudflare as Worker secrets — the
 * O4 step of CLOUDFLARE_TARGET.md §10 (provision). Secrets are pushed straight
 * to the Worker's encrypted secret store: they are never committed and never
 * baked into the container image. Values only ever travel through a temp file
 * that is deleted in a `finally` (and are never placed in argv, where they
 * would leak into process listings and command traces).
 */

export interface MaterializeCloudflareOptions {
  /** The Worker these secrets belong to (`wrangler ... --name <workerName>`). */
  workerName: string;
  /** Explicit wrangler config path (else wrangler's own resolution). */
  wranglerConfig?: string;
  /** The secret set to upload: `{ KEY: value, ... }`. Values never logged. */
  secrets: Record<string, string>;
}

function configArgs(wranglerConfig?: string): string[] {
  return wranglerConfig ? ['--config', wranglerConfig] : [];
}

/**
 * Push `opts.secrets` to the Worker's encrypted secret store via
 * `wrangler secret bulk`. Returns the number of secrets and their (sorted) key
 * names — never the values.
 */
export async function materializeCloudflareSecrets(
  ctx: ProviderContext,
  opts: MaterializeCloudflareOptions,
): Promise<{ count: number; keys: string[] }> {
  const keys = Object.keys(opts.secrets).sort();
  const count = keys.length;

  // Nothing to do — skip the shell-out entirely.
  if (count === 0) return { count: 0, keys: [] };

  if (ctx.dryRun) {
    ctx.logger.sub(
      `would run: wrangler secret bulk --name ${opts.workerName} (${count} secret(s): ${keys.join(', ')})`,
    );
    return { count, keys };
  }

  // Write the bulk payload to a temp file. wrangler reads the secret VALUES
  // from this file rather than argv, keeping them out of process listings.
  const file = path.join(
    await fs.mkdtemp(path.join(os.tmpdir(), 'envbeam-cf-secrets-')),
    'secrets.json',
  );
  try {
    await fs.writeFile(file, JSON.stringify(opts.secrets), { mode: 0o600 });
    ctx.logger.sub(
      `Uploading ${count} secret(s) to Cloudflare Worker "${opts.workerName}" (${keys.join(', ')})…`,
    );
    const res = await ctx.runner.run(
      'wrangler',
      ['secret', 'bulk', file, '--name', opts.workerName, ...configArgs(opts.wranglerConfig)],
      {
        cwd: ctx.workspaceRoot,
        allowFailure: true,
        env: wranglerEnv(),
      },
    );
    if (res.code !== 0) {
      const err = res.stderr.trim() || res.stdout.trim();
      throw new EnvbeamError(`wrangler secret bulk failed: ${err}`, { exitCode: 2 });
    }
    return { count, keys };
  } finally {
    // Secrets must not linger on disk — remove the file (and its dir) always.
    await fs.rm(path.dirname(file), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * List the secret KEY names configured on a Worker (never the values, which
 * Cloudflare does not return). Best-effort: returns [] when wrangler fails or
 * the output cannot be parsed.
 */
export async function listCloudflareSecrets(
  ctx: ProviderContext,
  workerName: string,
  wranglerConfig?: string,
): Promise<string[]> {
  const res = await ctx.runner.run(
    'wrangler',
    ['secret', 'list', '--name', workerName, ...configArgs(wranglerConfig), '--format', 'json'],
    {
      cwd: ctx.workspaceRoot,
      allowFailure: true,
      env: wranglerEnv(),
    },
  );
  if (res.code !== 0) return [];
  try {
    const parsed = JSON.parse(res.stdout) as Array<{ name?: string }>;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => entry?.name)
      .filter((name): name is string => typeof name === 'string');
  } catch {
    return [];
  }
}
