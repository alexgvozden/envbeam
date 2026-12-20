import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { RealCommandRunner } from '../../src/core/util/exec.js';
import { R2Target } from '../../src/core/sync/r2.js';
import { syncConfigSchema } from '../../src/core/config/schema.js';
import { snapshotName } from '../../src/core/sync/types.js';
import { makeTestContext, tmpDir } from '../helpers/context.js';
import type { ProviderContext } from '../../src/core/providers/types.js';

/**
 * Live R2 round-trip. Skips (no-ops) unless real R2 credentials + a throwaway
 * test bucket are provided, so it never fails in CI without infra. To run it:
 *
 *   ENVBEAM_R2_TEST_BUCKET=envbeam-test \
 *   ENVBEAM_R2_ACCOUNT_ID=<cf-account-id> \
 *   ENVBEAM_R2_ACCESS_KEY=<r2-access-key> \
 *   ENVBEAM_R2_SECRET_KEY=<r2-secret-key> \
 *   npm run test:integration -- r2
 *
 * R2 has a free tier (10 GB storage, free egress), so this costs nothing.
 * It writes under the `envbeam-r2-itest/` prefix and prunes what it creates.
 */
const runner = new RealCommandRunner();
const BUCKET = process.env.ENVBEAM_R2_TEST_BUCKET;
const ACCOUNT = process.env.ENVBEAM_R2_ACCOUNT_ID;
const ACCESS = process.env.ENVBEAM_R2_ACCESS_KEY;
const SECRET = process.env.ENVBEAM_R2_SECRET_KEY;
const PREFIX = `envbeam-r2-itest/${Date.now()}`;

let ready = false;
let cleanupTmp: (() => Promise<void>) | undefined;

function ctxFor(): ProviderContext {
  return makeTestContext({ config: { version: 1, workspace: 'r2keeper' }, runner }).providerCtx('database');
}

function target(): R2Target {
  return new R2Target(syncConfigSchema.parse({ target: 'r2', bucket: BUCKET, prefix: PREFIX }));
}

beforeAll(async () => {
  if (!BUCKET || !ACCOUNT || !ACCESS || !SECRET) return;
  if (!(await runner.which('aws'))) return;
  // Populate the env the R2Target reads.
  process.env.ENVBEAM_R2_BUCKET = BUCKET;
  ready = true;
});

afterAll(async () => {
  if (cleanupTmp) await cleanupTmp();
  if (!ready) return;
  // Best-effort: remove everything under our test prefix.
  const t = target();
  const ctx = ctxFor();
  try {
    await t.prune(ctx, 'r2keeper', 0);
  } catch {
    /* ignore */
  }
});

describe('r2 target (live Cloudflare R2)', () => {
  it('verifies bucket access', async () => {
    if (!ready) return;
    const res = await target().verify(ctxFor());
    expect(res.ok).toBe(true);
  });

  it('round-trips put → list (workspace-filtered) → get → prune', async () => {
    if (!ready) return;
    const t = target();
    const ctx = ctxFor();
    const { dir, cleanup } = await tmpDir();
    cleanupTmp = cleanup;

    // three snapshots for our workspace + one for another
    for (const ts of ['20260101T000000Z', '20260201T000000Z', '20260301T000000Z']) {
      const src = path.join(dir, `s-${ts}.dump`);
      await fs.writeFile(src, `dump ${ts}`);
      await t.put(ctx, src, snapshotName('r2keeper', ts, 'ci', 'dump'));
    }
    const other = path.join(dir, 'other.dump');
    await fs.writeFile(other, 'x');
    await t.put(ctx, other, snapshotName('otherws', '20260401T000000Z', 'ci', 'dump'));

    const list = await t.list(ctx, 'r2keeper');
    expect(list.map((e) => e.timestamp)).toEqual([
      '20260301T000000Z',
      '20260201T000000Z',
      '20260101T000000Z',
    ]);

    const dest = path.join(dir, 'restored.dump');
    await t.get(ctx, list[0]!.ref, dest);
    expect(await fs.readFile(dest, 'utf8')).toBe('dump 20260301T000000Z');

    const pruned = await t.prune(ctx, 'r2keeper', 2);
    expect(pruned).toHaveLength(1);
    expect((await t.list(ctx, 'r2keeper')).map((e) => e.timestamp)).toEqual([
      '20260301T000000Z',
      '20260201T000000Z',
    ]);
  }, 60_000);
});
