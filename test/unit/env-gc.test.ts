import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { selectGcCandidates, envGcCommand } from '../../src/commands/env/gc.js';
import { EnvironmentRegistryStore } from '../../src/core/environments/registry.js';
import {
  envWorkerName,
  envR2Prefix,
} from '../../src/core/environments/provision.js';
import type { EnvironmentEntry, EnvironmentEntryInput } from '../../src/core/environments/types.js';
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

const DAY = 86_400_000;
const iso = (msFromNow: number) => new Date(Date.now() + msFromNow).toISOString();

/** A seedable env record; overrides let each test tune dates/status. */
const envInput = (
  project: string,
  name: string,
  overrides: Partial<EnvironmentEntryInput> = {},
): EnvironmentEntryInput => ({
  id: `env_${project}_${name}`,
  name,
  project,
  status: 'running',
  cloudflare: { workerName: envWorkerName(project, name) },
  state: { r2Prefix: envR2Prefix(project, name) },
  createdAt: iso(-DAY),
  ...overrides,
});

/** Build a fresh EnvironmentEntry (schema-parsed) for pure-helper tests. */
const entry = (
  name: string,
  overrides: Partial<EnvironmentEntry> = {},
): EnvironmentEntry => ({
  id: `env_${name}`,
  name,
  project: 'acme',
  status: 'running',
  source: { dirty: false },
  cloudflare: { workerName: `acme-${name}`, containers: [] },
  state: { r2Prefix: `envs/acme/${name}`, encrypt: 'age' },
  createdAt: iso(-DAY),
  ttl: '24h',
  revision: 1,
  ...overrides,
});

/**
 * A shared FakeRunner faking wrangler delete, the aws s3 rm state purge, and the
 * aws s3api JSON store backing the environment registry.
 */
function mkRunner(): FakeRunner {
  const runner = new FakeRunner({ available: ['wrangler', 'aws'] });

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
  runner.on('wrangler delete', { stdout: 'Deleted.' });
  runner.on((c, a) => c === 'aws' && a[0] === 's3' && a[1] === 'rm', { stdout: '' });
  return runner;
}

const now = new Date();

describe('selectGcCandidates', () => {
  it('selects only stale envs when no thresholds are given', () => {
    const stale = entry('stale', { deleteAfter: iso(-DAY) });
    const fresh = entry('fresh', { deleteAfter: iso(DAY) });
    const noTtl = entry('forever'); // deleteAfter undefined ⇒ never stale
    const got = selectGcCandidates([stale, fresh, noTtl], {}, now);
    expect(got.map((e) => e.name)).toEqual(['stale']);
  });

  it('--older-than selects by age even when not past TTL', () => {
    const old = entry('old', { createdAt: iso(-2 * DAY), deleteAfter: iso(DAY) });
    const young = entry('young', { createdAt: iso(-1 * 3600_000), deleteAfter: iso(DAY) });
    const got = selectGcCandidates([old, young], { olderThan: '1d' }, now);
    expect(got.map((e) => e.name)).toEqual(['old']);
  });

  it('--idle selects by last-active, ignoring envs with no activity timestamp', () => {
    const idle = entry('idle', { lastSeenActiveAt: iso(-3 * DAY), deleteAfter: iso(DAY) });
    const active = entry('active', { lastSeenActiveAt: iso(-1000), deleteAfter: iso(DAY) });
    const unknown = entry('unknown', { deleteAfter: iso(DAY) }); // no lastSeenActiveAt
    const got = selectGcCandidates([idle, active, unknown], { idle: '2d' }, now);
    expect(got.map((e) => e.name)).toEqual(['idle']);
  });

  it('treats a "never" threshold as never-matching (only TTL applies)', () => {
    const old = entry('old', { createdAt: iso(-30 * DAY), deleteAfter: iso(DAY) });
    const staleToo = entry('staleToo', { deleteAfter: iso(-DAY) });
    const got = selectGcCandidates([old, staleToo], { olderThan: 'never' }, now);
    expect(got.map((e) => e.name)).toEqual(['staleToo']);
  });

  it('combines criteria (union) and skips invalid dates for a criterion', () => {
    const stale = entry('stale', { deleteAfter: iso(-DAY) });
    const old = entry('old', { createdAt: iso(-5 * DAY), deleteAfter: iso(DAY) });
    const badDate = entry('bad', { createdAt: 'not-a-date', deleteAfter: iso(DAY) });
    const got = selectGcCandidates([stale, old, badDate], { olderThan: '2d', idle: '2d' }, now);
    expect(got.map((e) => e.name).sort()).toEqual(['old', 'stale']);
  });

  it('returns empty when nothing matches', () => {
    const fresh = entry('fresh', { deleteAfter: iso(DAY) });
    expect(selectGcCandidates([fresh], {}, now)).toEqual([]);
  });
});

describe('envGcCommand', () => {
  beforeEach(() => {
    process.env.ENVBEAM_S3_BUCKET = 'b';
    process.env.ENVBEAM_S3_ACCESS_KEY = 'ak';
    process.env.ENVBEAM_S3_SECRET_KEY = 'sk';
    process.env.CLOUDFLARE_API_TOKEN = 't';
  });
  afterEach(() => {
    delete process.env.ENVBEAM_S3_BUCKET;
    delete process.env.ENVBEAM_S3_ACCESS_KEY;
    delete process.env.ENVBEAM_S3_SECRET_KEY;
    delete process.env.CLOUDFLARE_API_TOKEN;
    vi.restoreAllMocks();
  });

  it('--yes reaps only the stale env, leaving the fresh one', async () => {
    const { dir, cleanup } = await tmpDir();
    try {
      const runner = mkRunner();
      const ctx = makeTestContext({ config: baseConfig(), runner, workspaceRoot: dir });
      const store = new EnvironmentRegistryStore(STORAGE, runner);
      await store.upsert(envInput('acme', 'stale', { deleteAfter: iso(-DAY) }));
      await store.upsert(envInput('acme', 'fresh', { deleteAfter: iso(DAY) }));

      const code = await envGcCommand({ yes: true }, { ctx, store });
      expect(code).toBe(0);

      // wrangler delete shelled out for the stale env's worker only.
      const deletes = runner
        .callsTo('wrangler')
        .filter((c) => c.args.includes('delete'))
        .flatMap((c) => c.args.filter((a) => a.startsWith('acme-')));
      expect(deletes).toEqual([envWorkerName('acme', 'stale')]);

      expect(await store.get('acme', 'stale')).toBeUndefined();
      expect(await store.get('acme', 'fresh')).toBeDefined();
    } finally {
      await cleanup();
    }
  });

  it('--older-than reaps an env created 2 days ago even if not past TTL', async () => {
    const { dir, cleanup } = await tmpDir();
    try {
      const runner = mkRunner();
      const ctx = makeTestContext({ config: baseConfig(), runner, workspaceRoot: dir });
      const store = new EnvironmentRegistryStore(STORAGE, runner);
      await store.upsert(envInput('acme', 'old', { createdAt: iso(-2 * DAY), deleteAfter: iso(DAY) }));
      await store.upsert(envInput('acme', 'young', { createdAt: iso(-3600_000), deleteAfter: iso(DAY) }));

      const code = await envGcCommand({ yes: true, olderThan: '1d' }, { ctx, store });
      expect(code).toBe(0);

      expect(await store.get('acme', 'old')).toBeUndefined();
      expect(await store.get('acme', 'young')).toBeDefined();
    } finally {
      await cleanup();
    }
  });

  it('--json emits { reaped: [...] }', async () => {
    const { dir, cleanup } = await tmpDir();
    try {
      const runner = mkRunner();
      const ctx = makeTestContext({ config: baseConfig(), runner, workspaceRoot: dir });
      const store = new EnvironmentRegistryStore(STORAGE, runner);
      await store.upsert(envInput('acme', 'stale', { deleteAfter: iso(-DAY) }));

      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const code = await envGcCommand({ yes: true, json: true }, { ctx, store });
      expect(code).toBe(0);

      const payload = JSON.parse(log.mock.calls.at(-1)![0] as string);
      expect(payload).toEqual({ reaped: ['stale'] });
    } finally {
      await cleanup();
    }
  });

  it('--json with nothing to reap emits { reaped: [] }', async () => {
    const { dir, cleanup } = await tmpDir();
    try {
      const runner = mkRunner();
      const ctx = makeTestContext({ config: baseConfig(), runner, workspaceRoot: dir });
      const store = new EnvironmentRegistryStore(STORAGE, runner);
      await store.upsert(envInput('acme', 'fresh', { deleteAfter: iso(DAY) }));

      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const code = await envGcCommand({ yes: true, json: true }, { ctx, store });
      expect(code).toBe(0);
      expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toEqual({ reaped: [] });
    } finally {
      await cleanup();
    }
  });
});
