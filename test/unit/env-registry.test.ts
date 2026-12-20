import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { EnvironmentRegistryStore } from '../../src/core/environments/registry.js';
import type { EnvironmentEntryInput } from '../../src/core/environments/types.js';
import { SafetyError } from '../../src/core/util/errors.js';
import { FakeRunner } from '../helpers/fakeRunner.js';
import type { GlobalStorageConfig } from '../../src/core/config/schema.js';

const STORAGE: GlobalStorageConfig = {
  type: 's3',
  bucket: 'b',
  region: 'auto',
  credentialSource: 'doppler',
};

beforeEach(() => {
  process.env.ENVBEAM_S3_ACCESS_KEY = 'ak';
  process.env.ENVBEAM_S3_SECRET_KEY = 'sk';
});
afterEach(() => {
  delete process.env.ENVBEAM_S3_ACCESS_KEY;
  delete process.env.ENVBEAM_S3_SECRET_KEY;
});

/**
 * Minimal in-memory S3 object standing in for the aws CLI, mirroring the
 * get-object/put-object faking proven in registry-store.test.ts. get-object
 * writes the stored body to the tmp path (the positional arg after `--key K`),
 * or 404s when nothing has been written yet; put-object stores the body.
 */
class FakeS3 {
  content: string | null = null;
  private seq = 0;
  etag = '';

  install(runner: FakeRunner): FakeRunner {
    runner.on(
      (c, a) => c === 'aws' && a[0] === 's3api' && a[1] === 'get-object',
      (_c, a) => {
        if (this.content === null) return { code: 1, stderr: 'An error occurred (404) NoSuchKey' };
        const out = a[a.indexOf('--key') + 2]!;
        writeFileSync(out, this.content);
        return { stdout: JSON.stringify({ ETag: this.etag }) };
      },
    );
    runner.on(
      (c, a) => c === 'aws' && a[0] === 's3api' && a[1] === 'put-object',
      (_c, a) => {
        const body = a[a.indexOf('--body') + 1]!;
        this.content = readFileSync(body, 'utf8');
        this.etag = `"etag-${++this.seq}"`;
        return { stdout: '{}' };
      },
    );
    return runner;
  }
}

function storeOn(s3: FakeS3): EnvironmentRegistryStore {
  return new EnvironmentRegistryStore(STORAGE, s3.install(new FakeRunner({ available: ['aws'] })));
}

const envInput = (project: string, name: string, over: Partial<EnvironmentEntryInput> = {}): EnvironmentEntryInput => ({
  id: `env_${project}_${name}`,
  name,
  project,
  status: 'running',
  cloudflare: { workerName: `${project}-${name}` },
  state: { r2Prefix: `envs/${project}/${name}` },
  createdAt: '2026-07-10T00:00:00Z',
  ...over,
});

describe('EnvironmentRegistryStore upsert', () => {
  it('creates a record at revision 1 and returns it from get()', async () => {
    const store = storeOn(new FakeS3());
    const created = await store.upsert(envInput('acme', 'x'));
    expect(created.revision).toBe(1);
    expect(created.name).toBe('x');

    const got = await store.get('acme', 'x');
    expect(got).toBeDefined();
    expect(got!.revision).toBe(1);
    expect(got!.cloudflare.workerName).toBe('acme-x');
  });

  it('bumps the revision on a second upsert of the same (project,name)', async () => {
    const store = storeOn(new FakeS3());
    expect((await store.upsert(envInput('acme', 'x'))).revision).toBe(1);
    expect((await store.upsert(envInput('acme', 'x'))).revision).toBe(2);
    expect((await store.get('acme', 'x'))!.revision).toBe(2);
  });

  it('refuses a stale expectedRevision with a SafetyError', async () => {
    const store = storeOn(new FakeS3());
    await store.upsert(envInput('acme', 'x')); // revision 1
    await store.upsert(envInput('acme', 'x')); // revision 2
    // This run's base is still revision 1, but the remote moved to 2.
    await expect(store.upsert(envInput('acme', 'x'), { expectedRevision: 1 })).rejects.toThrow(SafetyError);
    expect((await store.get('acme', 'x'))!.revision).toBe(2); // untouched
  });

  it('proceeds when expectedRevision matches the remote', async () => {
    const store = storeOn(new FakeS3());
    await store.upsert(envInput('acme', 'x')); // revision 1
    expect((await store.upsert(envInput('acme', 'x'), { expectedRevision: 1 })).revision).toBe(2);
  });
});

describe('EnvironmentRegistryStore list', () => {
  it('filters by project and lists across projects', async () => {
    const store = storeOn(new FakeS3());
    await store.upsert(envInput('acme', 'x'));
    await store.upsert(envInput('acme', 'y'));
    await store.upsert(envInput('other', 'z'));

    const acme = await store.list('acme');
    expect(acme.map((e) => e.name).sort()).toEqual(['x', 'y']);
    expect(acme.every((e) => e.project === 'acme')).toBe(true);

    const all = await store.list();
    expect(all.map((e) => e.name).sort()).toEqual(['x', 'y', 'z']);
  });
});

describe('EnvironmentRegistryStore remove', () => {
  it('deletes an existing record and returns true', async () => {
    const store = storeOn(new FakeS3());
    await store.upsert(envInput('acme', 'x'));
    expect(await store.remove('acme', 'x')).toBe(true);
    expect(await store.get('acme', 'x')).toBeUndefined();
  });

  it('returns false when removing a missing key', async () => {
    const store = storeOn(new FakeS3());
    expect(await store.remove('acme', 'nope')).toBe(false);
  });
});
