import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { RunContext } from '../pipeline/context.js';
import { resolveActiveProviders } from '../pipeline/providers.js';
import {
  createSyncTarget,
  encryptFile,
  encryptionSuffix,
  sha256File,
  recordArtifactHash,
  snapshotName,
  formatTimestamp,
} from '../sync/index.js';
import type { SyncConfig } from '../config/schema.js';
import { EnvbeamError } from '../util/errors.js';
import { machineName } from '../providers/database/base.js';
import {
  wranglerEnv,
  parseDeployedUrl,
  cloudflareFailureHint,
} from '../providers/container/cloudflare.js';
import { generateWranglerConfig, writeWranglerConfig } from './wrangler.js';
import { materializeCloudflareSecrets } from './secrets.js';
import { computeDeleteAfter } from '../util/duration.js';
import { workerTemplate, dockerfileTemplate } from './templates.js';
import type { EnvironmentRegistryStore } from './registry.js';
import type { EnvironmentEntry, EnvironmentEntryInput } from './types.js';

export interface ProvisionOptions {
  /** Environment name (already resolved by the caller). */
  name: string;
  /** TTL override (else environments.defaultTtl). */
  ttl?: string;
  /** Instance type override (else environments.cloudflare.instanceType). */
  instanceType?: string;
  /** Skip Cloudflare Access even if configured (O2). */
  public?: boolean;
}

export interface ProvisionResult {
  entry: EnvironmentEntry;
  url?: string;
  created: boolean;
}

/** DNS-safe Cloudflare Worker name for an environment. */
export function envWorkerName(project: string, name: string): string {
  return `${project}-${name}`
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 54);
}

/** The R2 key prefix holding an environment's durable state. */
export function envR2Prefix(project: string, name: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-');
  return `envs/${safe(project)}/${safe(name)}`;
}

/** The R2 bucket backing environments (from storage config or env). */
function resolveR2Bucket(ctx: RunContext): string {
  const bucket =
    process.env.ENVBEAM_R2_BUCKET ??
    process.env.ENVBEAM_S3_BUCKET ??
    ctx.globalConfig.storage?.bucket;
  if (!bucket) {
    throw new EnvbeamError('No R2/S3 bucket configured for environment state.', {
      exitCode: 2,
      hint: 'Run `envbeam storage setup` (pick Cloudflare R2).',
    });
  }
  return bucket;
}

/** The Cloudflare account id, from config or the environment. */
function resolveAccountId(ctx: RunContext): string | undefined {
  return (
    ctx.config.environments?.cloudflare?.accountId ??
    process.env.CLOUDFLARE_ACCOUNT_ID ??
    process.env.ENVBEAM_R2_ACCOUNT_ID
  );
}

/** Read the current git commit/branch/dirty state (best-effort). */
async function resolveGitSource(ctx: RunContext): Promise<EnvironmentEntryInput['source']> {
  const run = (args: string[]) =>
    ctx.runner.run('git', args, { cwd: ctx.workspaceRoot, allowFailure: true });
  const commit = (await run(['rev-parse', 'HEAD'])).stdout.trim() || undefined;
  const branch = (await run(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim() || undefined;
  const remote = (await run(['remote', 'get-url', 'origin'])).stdout.trim() || undefined;
  const status = (await run(['status', '--porcelain'])).stdout.trim();
  return { gitRemote: remote, branch, commit, dirty: status.length > 0 };
}

/**
 * Capture the workspace DB into the environment's R2 prefix, encrypted at rest
 * (mandatory) and integrity-hashed — the same recipe the pause pipeline uses,
 * targeted at the env's prefix rather than the project's. Returns the stored
 * snapshot name, or undefined when there's no DB to capture.
 */
async function captureDbSnapshot(
  ctx: RunContext,
  r2Prefix: string,
): Promise<string | undefined> {
  const active = resolveActiveProviders(ctx);
  if (!active.database || ctx.config.database?.mode !== 'snapshot') return undefined;
  if (ctx.dryRun) {
    ctx.logger.sub('would capture a DB snapshot into the env R2 prefix');
    return undefined;
  }

  const bucket = resolveR2Bucket(ctx);
  const syncCfg: SyncConfig = {
    target: 'r2',
    bucket,
    prefix: r2Prefix,
    accountId: resolveAccountId(ctx),
    encrypt: ctx.config.database?.sync?.encrypt ?? 'age',
    recipient: ctx.config.database?.sync?.recipient,
    maxSizeMB: ctx.config.database?.sync?.maxSizeMB ?? 500,
    keep: ctx.config.database?.sync?.keep ?? 5,
  } as SyncConfig;

  const dbCtx = ctx.providerCtx('database');
  const machine = machineName();
  const timestamp = formatTimestamp(new Date());
  const snap = await active.database.snapshot(dbCtx, {
    dataOnly: ctx.config.database?.snapshot?.dataOnly ?? true,
    compress: ctx.config.database?.snapshot?.compress ?? true,
    includeTables: ctx.config.database?.changeTables ?? [],
    excludeTables: [],
    machine,
    timestamp,
  });

  const ext = snap.file.endsWith('.gz') ? 'sql.gz' : 'sql';
  const baseName = snapshotName(ctx.config.workspace, timestamp, machine, ext);
  const encName = `${baseName}${encryptionSuffix(syncCfg)}`;
  const encPath = path.join(path.dirname(snap.file), encName);
  await encryptFile(dbCtx, syncCfg, snap.file, encPath);

  const target = createSyncTarget(syncCfg, ctx.identities.database);
  await target.put(dbCtx, encPath, encName);
  const hash = await sha256File(encPath);
  await recordArtifactHash(ctx.runner, ctx.config.workspace, encName, hash);
  await fs.rm(encPath, { force: true });
  ctx.logger.sub(`captured DB snapshot → ${r2Prefix}/${encName}`);
  return encName;
}

/** Write the generated wrangler config + worker + Dockerfile into a provisioning dir. */
async function writeProvisioningDir(
  ctx: RunContext,
  name: string,
  opts: {
    workerName: string;
    instanceType: string;
    sleepAfter: string;
    r2Bucket: string;
    vars: Record<string, string>;
    /** Enable the Worker cron TTL-enforcement handler (§8). */
    selfDelete: boolean;
  },
): Promise<{ dir: string; wranglerPath: string }> {
  const dir = path.join(ctx.workspaceRoot, '.envbeam', 'environments', name);
  await fs.mkdir(path.join(dir, 'worker'), { recursive: true });

  const cfg = generateWranglerConfig({
    workerName: opts.workerName,
    image: './Dockerfile',
    instanceType: opts.instanceType,
    sleepAfter: opts.sleepAfter,
    r2Bucket: opts.r2Bucket,
    r2Binding: 'STATE',
    vars: opts.vars,
    main: 'worker/index.js',
    // Hourly cron drives the self-report/self-delete safety net when a TTL is set.
    ...(opts.selfDelete ? { cronExpression: '0 * * * *' } : {}),
  });
  const wranglerPath = await writeWranglerConfig(dir, cfg);
  await fs.writeFile(
    path.join(dir, 'worker', 'index.js'),
    workerTemplate({ sleepAfter: opts.sleepAfter, selfDelete: opts.selfDelete }),
  );
  await fs.writeFile(path.join(dir, 'Dockerfile'), dockerfileTemplate());
  return { dir, wranglerPath };
}

/**
 * Provision (create or update) a Cloudflare environment from the current dev
 * state — the engine behind `push --target cloudflare` and `env create/update`.
 * Idempotent: re-running for an existing name updates it in place (§7).
 */
export async function provisionEnvironment(
  ctx: RunContext,
  store: EnvironmentRegistryStore,
  opts: ProvisionOptions,
): Promise<ProvisionResult> {
  const project = ctx.config.workspace;
  const envConfig = ctx.config.environments;
  const cf = envConfig?.cloudflare;
  const name = opts.name;

  const existing = await store.get(project, name);
  const created = !existing;

  // Concurrency safety cap (§8) — refuse to spin up beyond the configured max.
  if (created) {
    const live = (await store.list(project)).filter((e) => e.status !== 'deleted');
    const max = envConfig?.maxConcurrent ?? 10;
    if (live.length >= max) {
      throw new EnvbeamError(
        `Environment cap reached: ${live.length}/${max} for project "${project}".`,
        { exitCode: 2, hint: 'Delete an env (`envbeam env delete NAME`) or raise environments.maxConcurrent.' },
      );
    }
  }

  const workerName = envWorkerName(project, name);
  const r2Prefix = envR2Prefix(project, name);
  const r2Bucket = resolveR2Bucket(ctx);
  const instanceType = opts.instanceType ?? cf?.instanceType ?? 'standard-2';
  const sleepAfter = cf?.sleepAfter ?? '10m';

  ctx.logger.info(`${created ? 'Creating' : 'Updating'} environment "${name}" (${workerName})…`);

  // TTL is resolved up front: every deploy resets the self-delete countdown from
  // now (§7.2), and the deadline is baked into the Worker for remote enforcement.
  const now = new Date();
  const ttl = opts.ttl ?? envConfig?.defaultTtl ?? '24h';
  const deleteAfter = computeDeleteAfter(ttl, now);
  const selfDelete = Boolean(deleteAfter); // ttl !== 'never'

  // 1. Capture current state into the env's R2 prefix.
  const source = await resolveGitSource(ctx);
  const dbSnapshot = await captureDbSnapshot(ctx, r2Prefix);

  // 2. Generate the wrangler project (config + worker + Dockerfile).
  const vars: Record<string, string> = {
    ENVBEAM_ENV_NAME: name,
    ENVBEAM_ENV_PROJECT: project,
    ENVBEAM_R2_PREFIX: r2Prefix,
    ENVBEAM_WORKER_NAME: workerName,
    ...(deleteAfter ? { ENVBEAM_DELETE_AFTER: deleteAfter } : {}),
    ...(dbSnapshot ? { ENVBEAM_DB_SNAPSHOT: dbSnapshot } : {}),
  };
  const { wranglerPath } = await writeProvisioningDir(ctx, name, {
    workerName,
    instanceType,
    sleepAfter,
    r2Bucket,
    vars,
    selfDelete,
  });

  // 3. Materialize secrets into Cloudflare Worker secrets (never in the image).
  const active = resolveActiveProviders(ctx);
  if (active.secrets && !ctx.dryRun) {
    const pulled = await active.secrets.pull(ctx.providerCtx('secrets'));
    if (pulled.count > 0) {
      const res = await materializeCloudflareSecrets(ctx.providerCtx('secrets'), {
        workerName,
        wranglerConfig: wranglerPath,
        secrets: pulled.values,
      });
      ctx.logger.sub(`injected ${res.count} secret(s) into Cloudflare`);
    }
  }

  // 4. Deploy.
  let url: string | undefined;
  if (ctx.dryRun) {
    ctx.logger.sub(`would run: wrangler deploy --config ${path.relative(ctx.workspaceRoot, wranglerPath)}`);
  } else {
    const res = await ctx.runner.run('wrangler', ['deploy', '--config', wranglerPath], {
      cwd: ctx.workspaceRoot,
      allowFailure: true,
      env: wranglerEnv(),
    });
    if (res.code !== 0) {
      const err = res.stderr.trim() || res.stdout.trim();
      throw new EnvbeamError(`wrangler deploy failed: ${err}`, { exitCode: 2, hint: cloudflareFailureHint(err) });
    }
    url = parseDeployedUrl(res.stdout) ?? undefined;
  }

  // 5. Register / update the environment record.
  const entryInput: EnvironmentEntryInput = {
    id: existing?.id ?? `env_${workerName}`,
    name,
    project,
    status: ctx.dryRun ? 'provisioning' : 'running',
    source,
    cloudflare: {
      accountId: resolveAccountId(ctx),
      workerName,
      url: url ?? existing?.cloudflare.url,
      instanceType,
      containers: ['app'],
    },
    state: { r2Prefix, dbSnapshot: dbSnapshot ?? existing?.state.dbSnapshot, encrypt: 'age' },
    createdAt: existing?.createdAt ?? now.toISOString(),
    lastDeployedAt: now.toISOString(),
    lastSeenActiveAt: now.toISOString(),
    createdBy: existing?.createdBy ?? process.env.USER ?? process.env.USERNAME,
    ttl,
    // Every deploy resets the self-delete countdown from now (§7.2).
    deleteAfter,
    cost: existing?.cost,
  };
  const entry = await store.upsert(entryInput, existing ? { expectedRevision: existing.revision } : {});

  return { entry, url, created };
}

export interface TeardownOptions {
  /** Also delete the environment's R2 state prefix. */
  purgeState?: boolean;
}

/** Tear down an environment: delete the Worker, optionally purge R2 state, deregister. */
export async function teardownEnvironment(
  ctx: RunContext,
  store: EnvironmentRegistryStore,
  entry: EnvironmentEntry,
  opts: TeardownOptions = {},
): Promise<void> {
  const workerName = entry.cloudflare.workerName;

  if (!ctx.dryRun) {
    const res = await ctx.runner.run('wrangler', ['delete', '--name', workerName, '--force'], {
      cwd: ctx.workspaceRoot,
      allowFailure: true,
      env: wranglerEnv(),
    });
    if (res.code !== 0 && !/does not exist|not found|no worker/i.test(res.stderr)) {
      ctx.logger.warn(`wrangler delete reported: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  } else {
    ctx.logger.sub(`would run: wrangler delete --name ${workerName} --force`);
  }

  if (opts.purgeState && !ctx.dryRun) {
    await purgeR2Prefix(ctx, entry.state.r2Prefix);
  }

  await store.remove(entry.project, entry.name);
  ctx.logger.sub(`removed "${entry.name}" from the environment registry`);
}

/** Delete every object under an environment's R2 prefix (best-effort). */
async function purgeR2Prefix(ctx: RunContext, prefix: string): Promise<void> {
  const bucket = resolveR2Bucket(ctx);
  const accountId = resolveAccountId(ctx);
  const endpoint =
    process.env.ENVBEAM_R2_ENDPOINT ??
    process.env.ENVBEAM_S3_ENDPOINT ??
    ctx.globalConfig.storage?.endpoint ??
    (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);
  const env: Record<string, string> = {};
  const ak = process.env.ENVBEAM_R2_ACCESS_KEY ?? process.env.ENVBEAM_S3_ACCESS_KEY;
  const sk = process.env.ENVBEAM_R2_SECRET_KEY ?? process.env.ENVBEAM_S3_SECRET_KEY;
  if (ak && sk) {
    env.AWS_ACCESS_KEY_ID = ak;
    env.AWS_SECRET_ACCESS_KEY = sk;
  }
  const args = ['s3', 'rm', `s3://${bucket}/${prefix}`, '--recursive'];
  if (endpoint) args.push('--endpoint-url', endpoint);
  args.push('--region', 'auto');
  const res = await ctx.runner.run('aws', args, { cwd: ctx.workspaceRoot, allowFailure: true, env });
  if (res.code === 0) ctx.logger.sub(`purged R2 state under ${prefix}/`);
  else ctx.logger.warn(`could not purge R2 state under ${prefix}/: ${res.stderr.trim()}`);
}
