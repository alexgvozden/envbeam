import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  provisionEnvironment,
  teardownEnvironment,
  envWorkerName,
  envR2Prefix,
} from '../../src/core/environments/provision.js';
import { EnvironmentRegistryStore } from '../../src/core/environments/registry.js';
import type { EnvironmentEntryInput } from '../../src/core/environments/types.js';
import { FakeRunner } from '../helpers/fakeRunner.js';
import { makeTestContext, tmpDir } from '../helpers/context.js';
import type { GlobalStorageConfig } from '../../src/core/config/schema.js';

const STORAGE: GlobalStorageConfig = { type: 's3', bucket: 'b', region: 'auto', credentialSource: 'env' };

const baseConfig = () => ({
  version: 1,
  workspace: 'acme',
  environments: {
    provider: 'cloudflare',
    cloudflare: { instanceType: 'standard-2', sleepAfter: '10m' },
    defaultTtl: '24h',
    maxConcurrent: 10,
    db: 'ephemeral-r2',
    default: null,
    staleAfter: '7d',
    autoReap: false,
  },
});

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  delete process.env.ENVBEAM_S3_BUCKET;
  delete process.env.ENVBEAM_S3_ACCESS_KEY;
  delete process.env.ENVBEAM_S3_SECRET_KEY;
  delete process.env.CLOUDFLARE_API_TOKEN;
});
beforeEach(() => {
  process.env.ENVBEAM_S3_BUCKET = 'b';
  process.env.ENVBEAM_S3_ACCESS_KEY = 'ak';
  process.env.ENVBEAM_S3_SECRET_KEY = 'sk';
  process.env.CLOUDFLARE_API_TOKEN = 't';
});

/**
 * A shared FakeRunner that fakes git, wrangler deploy/delete, and the aws JSON
 * store (get-object 404 for an empty registry; put-object stores the body).
 */
function mkRunner(): FakeRunner {
  const runner = new FakeRunner({ available: ['wrangler', 'git', 'aws'] });
  runner.on('git rev-parse HEAD', { stdout: 'abc1230000000000000000000000000000000000\n' });
  runner.on('git rev-parse --abbrev-ref HEAD', { stdout: 'main\n' });
  runner.on('git remote get-url origin', { stdout: 'git@github.com:acme/app.git\n' });
  runner.on('git status --porcelain', { stdout: '' });
  runner.on('wrangler deploy', { stdout: 'Deployed acme-x\n https://acme-x.acct.workers.dev' });

  // Minimal in-memory S3 for the environment registry.
  let content: string | null = null;
  let seq = 0;
  runner.on(
    (c, a) => c === 'aws' && a[0] === 's3api' && a[1] === 'get-object',
    (_c, a) => {
      if (content === null) return { code: 1, stderr: 'An error occurred (404) NoSuchKey' };
      writeFileSync(a[a.indexOf('--key') + 2]!, content);
      return { stdout: JSON.stringify({ ETag: `"etag-${seq}"` }) };
    },
  );
  runner.on(
    (c, a) => c === 'aws' && a[0] === 's3api' && a[1] === 'put-object',
    (_c, a) => {
      content = readFileSync(a[a.indexOf('--body') + 1]!, 'utf8');
      seq++;
      return { stdout: '{}' };
    },
  );
  return runner;
}

const envInput = (project: string, name: string): EnvironmentEntryInput => ({
  id: `env_${project}_${name}`,
  name,
  project,
  status: 'running',
  cloudflare: { workerName: envWorkerName(project, name) },
  state: { r2Prefix: envR2Prefix(project, name) },
  createdAt: '2026-07-10T00:00:00Z',
});

describe('provisionEnvironment', () => {
  it('creates an environment: deploys, records it, writes the wrangler config', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    const runner = mkRunner();
    const ctx = makeTestContext({ config: baseConfig(), runner, workspaceRoot: dir });
    const store = new EnvironmentRegistryStore(STORAGE, runner);

    const res = await provisionEnvironment(ctx, store, { name: 'x' });

    expect(res.created).toBe(true);
    expect(res.url).toBe('https://acme-x.acct.workers.dev');
    expect(res.entry.status).toBe('running');
    expect(res.entry.cloudflare.workerName).toBe(envWorkerName('acme', 'x'));
    expect(res.entry.state.r2Prefix).toBe(envR2Prefix('acme', 'x'));
    // ttl 24h → a future absolute deadline.
    expect(res.entry.deleteAfter).toBeDefined();
    expect(new Date(res.entry.deleteAfter!).getTime()).toBeGreaterThan(Date.now());

    // A deploy actually shelled out.
    expect(runner.callsTo('wrangler').some((c) => c.args.includes('deploy'))).toBe(true);

    // The generated wrangler config landed on disk.
    const wranglerPath = path.join(dir, '.envbeam', 'environments', 'x', 'wrangler.jsonc');
    expect(existsSync(wranglerPath)).toBe(true);
    expect(readFileSync(wranglerPath, 'utf8')).toContain(envWorkerName('acme', 'x'));

    // The registry now has the env.
    expect((await store.get('acme', 'x'))!.status).toBe('running');
  });

  it('dry-run does not deploy and marks the env provisioning', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    const runner = mkRunner();
    const ctx = makeTestContext({ config: baseConfig(), runner, workspaceRoot: dir, dryRun: true });
    const store = new EnvironmentRegistryStore(STORAGE, runner);

    const res = await provisionEnvironment(ctx, store, { name: 'x' });

    expect(runner.callsTo('wrangler').some((c) => c.args.includes('deploy'))).toBe(false);
    expect(res.entry.status).toBe('provisioning');
    expect(res.url).toBeUndefined();
  });

  it('refuses to exceed maxConcurrent', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    const runner = mkRunner();
    const config = baseConfig();
    config.environments.maxConcurrent = 1;
    const ctx = makeTestContext({ config, runner, workspaceRoot: dir });
    const store = new EnvironmentRegistryStore(STORAGE, runner);

    // One env already registered → cap of 1 reached.
    await store.upsert(envInput('acme', 'first'));
    await expect(provisionEnvironment(ctx, store, { name: 'second' })).rejects.toThrow(/cap reached/i);
  });
});

describe('envWorkerName', () => {
  it('produces a DNS-safe name (lowercase, no slashes)', () => {
    const name = envWorkerName('acme', 'Feature/X');
    expect(name).toBe('acme-feature-x');
    expect(name).not.toContain('/');
    expect(name).toBe(name.toLowerCase());
  });
});

describe('teardownEnvironment', () => {
  it('deletes the worker, purges R2 state, and deregisters', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    const runner = mkRunner();
    const ctx = makeTestContext({ config: baseConfig(), runner, workspaceRoot: dir });
    const store = new EnvironmentRegistryStore(STORAGE, runner);

    const { entry } = await provisionEnvironment(ctx, store, { name: 'x' });

    await teardownEnvironment(ctx, store, entry, { purgeState: true });

    const del = runner.callsTo('wrangler').find((c) => c.args.includes('delete'))!;
    expect(del).toBeDefined();
    expect(del.args).toEqual(expect.arrayContaining(['--name', entry.cloudflare.workerName, '--force']));

    const rm = runner
      .callsTo('aws')
      .find((c) => c.args[0] === 's3' && c.args[1] === 'rm' && c.args.includes('--recursive'));
    expect(rm).toBeDefined();
    expect(rm!.args.some((a) => a.includes(entry.state.r2Prefix))).toBe(true);

    expect(await store.get('acme', 'x')).toBeUndefined();
  });
});
