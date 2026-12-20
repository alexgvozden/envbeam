import { describe, it, expect, afterEach } from 'vitest';
import {
  CloudflareContainerProvider,
  parseDeployedUrl,
  cloudflareFailureHint,
} from '../../src/core/providers/container/cloudflare.js';
import {
  detectCloudflare,
  readWranglerInfo,
  wranglerConfigName,
  wranglerHasContainers,
  findWranglerConfig,
} from '../../src/core/detect/cloudflare.js';
import { FakeRunner } from '../helpers/fakeRunner.js';
import { makeTestContext, tmpDir, writeFiles } from '../helpers/context.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  delete process.env.CLOUDFLARE_API_TOKEN;
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
});

const WRANGLER_TOML = `name = "acme-api"
main = "src/index.ts"
compatibility_date = "2026-01-01"

[[containers]]
class_name = "AppContainer"
image = "./Dockerfile"

[observability]
enabled = true
`;

const WRANGLER_JSONC = `{
  // the worker
  "name": "acme-jsonc",
  "main": "src/index.ts",
  "containers": [
    { "class_name": "AppContainer", "image": "./Dockerfile" }
  ],
}`;

describe('wrangler config detection', () => {
  it('reads name + [[containers]] from wrangler.toml', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    await writeFiles(dir, { 'wrangler.toml': WRANGLER_TOML });
    const file = (await findWranglerConfig(dir))!;
    expect(file).toMatch(/wrangler\.toml$/);
    const info = await readWranglerInfo(file);
    expect(info).toEqual({ name: 'acme-api', hasContainers: true });
    expect(await wranglerConfigName(file)).toBe('acme-api');
    expect(await wranglerHasContainers(file)).toBe(true);
  });

  it('reads name + containers[] from wrangler.jsonc (comments + trailing comma)', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    await writeFiles(dir, { 'wrangler.jsonc': WRANGLER_JSONC });
    const file = (await findWranglerConfig(dir))!;
    const info = await readWranglerInfo(file);
    expect(info).toEqual({ name: 'acme-jsonc', hasContainers: true });
  });

  it('detectCloudflare emits container.mode=cloudflare only when [[containers]] present', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    await writeFiles(dir, { 'wrangler.toml': WRANGLER_TOML });
    const fields = await detectCloudflare(dir);
    const mode = fields.find((f) => f.field === 'container.mode');
    expect(mode?.value).toBe('cloudflare');
    expect(fields.find((f) => f.field === 'container.workerName')?.value).toBe('acme-api');
    expect(fields.find((f) => f.field === 'container.wranglerConfig')?.value).toMatch(/wrangler\.toml/);
  });

  it('a plain Worker (no containers) is NOT detected as a cloudflare container target', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    await writeFiles(dir, { 'wrangler.toml': 'name = "just-a-worker"\nmain = "src/index.ts"\n' });
    expect(await detectCloudflare(dir)).toEqual([]);
  });

  it('does not treat a nested name (under [[containers]]) as the worker name', async () => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    await writeFiles(dir, {
      'wrangler.toml': '[[containers]]\nname = "db-container"\nimage = "./Dockerfile"\n',
    });
    const info = await readWranglerInfo((await findWranglerConfig(dir))!);
    expect(info?.hasContainers).toBe(true);
    expect(info?.name).toBeUndefined();
  });
});

describe('cloudflare container provider', () => {
  const provider = () => new CloudflareContainerProvider();
  const ctxIn = async (extra: Record<string, string> = {}) => {
    const { dir, cleanup } = await tmpDir();
    cleanups.push(cleanup);
    await writeFiles(dir, { 'wrangler.toml': WRANGLER_TOML, ...extra });
    return dir;
  };

  it('deploys with `wrangler deploy` and reports the deployed URL', async () => {
    const dir = await ctxIn();
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler deploy', {
      stdout: 'Total Upload: 12 KiB\nDeployed acme-api\n  https://acme-api.myacct.workers.dev',
    });
    const ctx = makeTestContext({
      config: { version: 1, workspace: 'w', container: { mode: 'cloudflare' } },
      runner,
      workspaceRoot: dir,
    }).providerCtx('container');

    const status = await provider().up(ctx);
    expect(status.running).toBe(true);
    expect(status.detail).toContain('https://acme-api.myacct.workers.dev');
    const deploy = runner.callsTo('wrangler').find((c) => c.args.includes('deploy'))!;
    expect(deploy.args).toContain('--config');
  });

  it('surfaces a helpful hint when deploy fails on auth', async () => {
    const dir = await ctxIn();
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler deploy', { code: 1, stderr: 'Authentication error [code: 10000]' });
    const ctx = makeTestContext({
      config: { version: 1, workspace: 'w', container: { mode: 'cloudflare' } },
      runner,
      workspaceRoot: dir,
    }).providerCtx('container');
    await expect(provider().up(ctx)).rejects.toThrow(/wrangler deploy failed/);
  });

  it('down runs `wrangler delete --force` and tolerates a missing worker', async () => {
    const dir = await ctxIn();
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler delete', { code: 1, stderr: 'worker does not exist' });
    const ctx = makeTestContext({
      config: { version: 1, workspace: 'w', container: { mode: 'cloudflare' } },
      runner,
      workspaceRoot: dir,
    }).providerCtx('container');
    await provider().down(ctx); // must not throw
    const del = runner.callsTo('wrangler').find((c) => c.args.includes('delete'))!;
    expect(del.args).toContain('--force');
  });

  it('status reports deployed when a deployment exists', async () => {
    const dir = await ctxIn();
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler deployments list', { stdout: 'Created: 2026-07-13\nVersion(s): abc\n' });
    const ctx = makeTestContext({
      config: { version: 1, workspace: 'w', container: { mode: 'cloudflare' } },
      runner,
      workspaceRoot: dir,
    }).providerCtx('container');
    const status = await provider().status(ctx);
    expect(status.running).toBe(true);
  });

  it('passes CLOUDFLARE_API_TOKEN through to wrangler', async () => {
    process.env.CLOUDFLARE_API_TOKEN = 'cf-token';
    const dir = await ctxIn();
    const runner = new FakeRunner({ available: ['wrangler'] });
    runner.on('wrangler deploy', { stdout: 'https://x.workers.dev' });
    const ctx = makeTestContext({
      config: { version: 1, workspace: 'w', container: { mode: 'cloudflare' } },
      runner,
      workspaceRoot: dir,
    }).providerCtx('container');
    await provider().up(ctx);
    const deploy = runner.callsTo('wrangler').find((c) => c.args.includes('deploy'))!;
    expect(deploy.options.env).toMatchObject({ CLOUDFLARE_API_TOKEN: 'cf-token' });
  });

  it('dry-run does not shell out', async () => {
    const dir = await ctxIn();
    const runner = new FakeRunner({ available: ['wrangler'] });
    const ctx = makeTestContext({
      config: { version: 1, workspace: 'w', container: { mode: 'cloudflare' } },
      runner,
      workspaceRoot: dir,
      dryRun: true,
    }).providerCtx('container');
    await provider().up(ctx);
    expect(runner.callsTo('wrangler').some((c) => c.args.includes('deploy'))).toBe(false);
  });
});

describe('cloudflare helpers', () => {
  it('parseDeployedUrl prefers a workers.dev URL and trims trailing punctuation', () => {
    expect(parseDeployedUrl('Deployed foo\n https://foo.acct.workers.dev.')).toBe(
      'https://foo.acct.workers.dev',
    );
    expect(parseDeployedUrl('no url here')).toBeNull();
  });

  it('cloudflareFailureHint maps common failures', () => {
    expect(cloudflareFailureHint('Authentication error 10000')).toMatch(/CLOUDFLARE_API_TOKEN/);
    expect(cloudflareFailureHint('containers require a paid plan')).toMatch(/Workers Paid plan/);
    expect(cloudflareFailureHint('no workers.dev subdomain')).toMatch(/subdomain/);
  });
});
