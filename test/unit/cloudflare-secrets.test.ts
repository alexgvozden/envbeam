import { promises as fs, readFileSync } from 'node:fs';
import { describe, it, expect, afterEach } from 'vitest';
import {
  materializeCloudflareSecrets,
  listCloudflareSecrets,
} from '../../src/core/environments/secrets.js';
import { FakeRunner } from '../helpers/fakeRunner.js';
import { makeTestContext, tmpDir } from '../helpers/context.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
});

async function ctxFor(
  runner: FakeRunner,
  opts: { dryRun?: boolean } = {},
): Promise<ReturnType<ReturnType<typeof makeTestContext>['providerCtx']>> {
  const { dir, cleanup } = await tmpDir();
  cleanups.push(cleanup);
  return makeTestContext({
    config: { version: 1, workspace: 'w' },
    runner,
    workspaceRoot: dir,
    dryRun: opts.dryRun,
  }).providerCtx('secrets');
}

describe('materializeCloudflareSecrets', () => {
  it('writes a bulk file and calls `wrangler secret bulk` with --name; returns count/keys', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    let bulkFileContent: string | undefined;
    runner.on('wrangler secret bulk', (_cmd, args) => {
      // The bulk file is the first arg after `bulk`; it must exist at call time.
      const file = args[2]!;
      bulkFileContent = readFileSync(file, 'utf8');
      return { stdout: 'Uploaded 2 secrets' };
    });
    const ctx = await ctxFor(runner);

    const res = await materializeCloudflareSecrets(ctx, {
      workerName: 'acme-api',
      secrets: { DATABASE_URL: 'postgres://x', API_KEY: 'sk-123' },
    });

    expect(res).toEqual({ count: 2, keys: ['API_KEY', 'DATABASE_URL'] });
    const call = runner.callsTo('wrangler').find((c) => c.args.includes('bulk'))!;
    expect(call.args).toContain('--name');
    expect(call.args).toContain('acme-api');
    // The secret values traveled through the file, not argv.
    expect(call.args.some((a) => a.includes('sk-123'))).toBe(false);
    expect(JSON.parse(bulkFileContent!)).toEqual({
      DATABASE_URL: 'postgres://x',
      API_KEY: 'sk-123',
    });
  });

  it('deletes the temp bulk file after the run', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    let file: string | undefined;
    runner.on('wrangler secret bulk', (_cmd, args) => {
      file = args[2]!;
      return { stdout: 'ok' };
    });
    const ctx = await ctxFor(runner);
    await materializeCloudflareSecrets(ctx, { workerName: 'w', secrets: { A: '1' } });
    await expect(fs.access(file!)).rejects.toBeTruthy();
  });

  it('passes CLOUDFLARE_API_TOKEN through env when set', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'cf-token';
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler secret bulk', { stdout: 'ok' });
    const ctx = await ctxFor(runner);
    await materializeCloudflareSecrets(ctx, { workerName: 'w', secrets: { A: '1' } });
    const call = runner.callsTo('wrangler').find((c) => c.args.includes('bulk'))!;
    expect(call.options.env).toMatchObject({ CLOUDFLARE_API_TOKEN: 'cf-token' });
  });

  it('passes --config when a wrangler config is given', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler secret bulk', { stdout: 'ok' });
    const ctx = await ctxFor(runner);
    await materializeCloudflareSecrets(ctx, {
      workerName: 'w',
      wranglerConfig: '/ws/wrangler.toml',
      secrets: { A: '1' },
    });
    const call = runner.callsTo('wrangler').find((c) => c.args.includes('bulk'))!;
    expect(call.args).toContain('--config');
    expect(call.args).toContain('/ws/wrangler.toml');
  });

  it('empty secrets -> no wrangler call, count 0', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    const ctx = await ctxFor(runner);
    const res = await materializeCloudflareSecrets(ctx, { workerName: 'w', secrets: {} });
    expect(res).toEqual({ count: 0, keys: [] });
    expect(runner.callsTo('wrangler')).toHaveLength(0);
  });

  it('dryRun -> no wrangler call, still reports count/keys', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    const ctx = await ctxFor(runner, { dryRun: true });
    const res = await materializeCloudflareSecrets(ctx, {
      workerName: 'w',
      secrets: { B: '2', A: '1' },
    });
    expect(res).toEqual({ count: 2, keys: ['A', 'B'] });
    expect(runner.callsTo('wrangler')).toHaveLength(0);
  });

  it('throws on a non-zero exit', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler secret bulk', { code: 1, stderr: 'Authentication error [code: 10000]' });
    const ctx = await ctxFor(runner);
    await expect(
      materializeCloudflareSecrets(ctx, { workerName: 'w', secrets: { A: '1' } }),
    ).rejects.toThrow(/wrangler secret bulk failed/);
  });
});

describe('listCloudflareSecrets', () => {
  it('parses a JSON array and returns the names', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler secret list', {
      stdout: JSON.stringify([{ name: 'API_KEY' }, { name: 'DATABASE_URL' }]),
    });
    const ctx = await ctxFor(runner);
    const names = await listCloudflareSecrets(ctx, 'acme-api');
    expect(names).toEqual(['API_KEY', 'DATABASE_URL']);
    const call = runner.callsTo('wrangler').find((c) => c.args.includes('list'))!;
    expect(call.args).toContain('--format');
    expect(call.args).toContain('json');
  });

  it('returns [] on wrangler failure', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler secret list', { code: 1, stderr: 'boom' });
    const ctx = await ctxFor(runner);
    expect(await listCloudflareSecrets(ctx, 'w')).toEqual([]);
  });

  it('returns [] on unparseable output', async () => {
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler secret list', { stdout: 'not json' });
    const ctx = await ctxFor(runner);
    expect(await listCloudflareSecrets(ctx, 'w')).toEqual([]);
  });
});
