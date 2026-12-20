import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GlobalStorageConfig } from '../config/schema.js';
import { EnvbeamError } from '../util/errors.js';
import type { CommandRunner } from '../util/exec.js';

/** The object does not exist yet. */
function isNotFound(stderr: string): boolean {
  return /\b404\b|NoSuchKey|does not exist|Not Found/i.test(stderr);
}

/**
 * The aws CLI refused the flag before sending anything. This is the only failure
 * we can classify from stderr alone — see {@link S3JsonStore.classifyConditionalFailure}
 * for why everything else is decided by looking at the object instead.
 */
export function isFlagRejectedLocally(stderr: string): boolean {
  return /Unknown options?:.*--if-(match|none-match)|no such option|unrecognized arguments/i.test(stderr);
}

/** Why a conditional put failed — decided by re-reading the object, not stderr. */
export type ConditionalFailure = 'precondition' | 'unsupported' | 'error';

/** Result of a conditional put. */
export type PutResult =
  | { ok: true }
  | { ok: false; why: ConditionalFailure; stderr: string };

/**
 * A single JSON object stored in an S3-compatible bucket, with compare-and-swap
 * writes. This is the storage primitive under both the project registry and the
 * environment registry — R2 included, since R2 is S3-compatible.
 *
 * The CAS handling copes with endpoints (Ceph RGW / Hetzner Object Storage) that
 * cannot parse a rejected conditional PUT: rather than trusting stderr, a failed
 * conditional write re-reads the object to decide whether it was a genuine lost
 * race (`precondition`) or an endpoint that simply ignores `If-Match`
 * (`unsupported`). See {@link classifyConditionalFailure}.
 */
export class S3JsonStore {
  constructor(
    private readonly storage: GlobalStorageConfig,
    private readonly runner: CommandRunner,
    /** Object key within the bucket, e.g. `envbeam-registry.json`. */
    readonly key: string,
  ) {}

  /** Get S3 credentials from environment or Doppler. */
  private async getS3Env(): Promise<Record<string, string>> {
    const accessKey = process.env.ENVBEAM_S3_ACCESS_KEY ?? process.env.ENVBEAM_R2_ACCESS_KEY;
    const secretKey = process.env.ENVBEAM_S3_SECRET_KEY ?? process.env.ENVBEAM_R2_SECRET_KEY;
    if (accessKey && secretKey) {
      return { AWS_ACCESS_KEY_ID: accessKey, AWS_SECRET_ACCESS_KEY: secretKey };
    }

    if (this.storage.credentialSource === 'doppler') {
      const res = await this.runner.run(
        'doppler',
        ['secrets', '--project', 'envbeam-global', '--config', 'prd', '--json'],
        { allowFailure: true },
      );
      if (res.code === 0) {
        try {
          const secrets = JSON.parse(res.stdout) as Record<string, { computed?: string }>;
          const dopplerAccess = secrets['ENVBEAM_S3_ACCESS_KEY']?.computed;
          const dopplerSecret = secrets['ENVBEAM_S3_SECRET_KEY']?.computed;
          if (dopplerAccess && dopplerSecret) {
            return { AWS_ACCESS_KEY_ID: dopplerAccess, AWS_SECRET_ACCESS_KEY: dopplerSecret };
          }
        } catch {
          /* ignore parse errors */
        }
      }
    }

    throw new EnvbeamError(
      'S3 credentials not found. Run `envbeam setup` or set ENVBEAM_S3_ACCESS_KEY and ENVBEAM_S3_SECRET_KEY.',
      { exitCode: 2 },
    );
  }

  /** Build AWS CLI base arguments (endpoint/region). */
  private baseArgs(): string[] {
    const args: string[] = [];
    if (this.storage.endpoint) args.push('--endpoint-url', this.storage.endpoint);
    if (this.storage.region) args.push('--region', this.storage.region);
    return args;
  }

  /**
   * Load the object along with its ETag (the CAS token). `data` is null and
   * `etag` undefined when the object does not exist yet — the caller then writes
   * with `--if-none-match '*'` so exactly one racing writer creates it.
   */
  async loadRaw(): Promise<{ data: string | null; etag?: string }> {
    const env = await this.getS3Env();
    const tmpFile = path.join(os.tmpdir(), `envbeam-json-${process.pid}-${Date.now()}.json`);
    try {
      const res = await this.runner.run(
        'aws',
        ['s3api', 'get-object', '--bucket', this.storage.bucket, '--key', this.key, tmpFile, ...this.baseArgs()],
        { allowFailure: true, env },
      );
      if (res.code !== 0) {
        if (isNotFound(res.stderr)) return { data: null };
        throw new EnvbeamError(`Failed to load ${this.key} from storage: ${res.stderr}`, { exitCode: 2 });
      }
      let etag: string | undefined;
      try {
        etag = (JSON.parse(res.stdout) as { ETag?: string }).ETag;
      } catch {
        /* some endpoints print nothing; fall back to unconditional write */
      }
      const content = await fs.readFile(tmpFile, 'utf8');
      return { data: content, etag };
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  }

  /** The live ETag of the object, or undefined if it does not exist. */
  private async currentEtag(): Promise<string | undefined> {
    const env = await this.getS3Env();
    const res = await this.runner.run(
      'aws',
      ['s3api', 'head-object', '--bucket', this.storage.bucket, '--key', this.key, ...this.baseArgs()],
      { allowFailure: true, env },
    );
    if (res.code !== 0) return undefined;
    try {
      return (JSON.parse(res.stdout) as { ETag?: string }).ETag;
    } catch {
      return undefined;
    }
  }

  /** See {@link ConditionalFailure} — decided by re-reading the object. */
  private async classifyConditionalFailure(
    cond: { ifMatch?: string; ifNoneMatch?: boolean },
    stderr: string,
  ): Promise<ConditionalFailure> {
    if (isFlagRejectedLocally(stderr)) return 'unsupported';
    const live = await this.currentEtag();
    if (cond.ifMatch) {
      if (live === undefined) return 'precondition';
      return live === cond.ifMatch ? 'unsupported' : 'precondition';
    }
    if (cond.ifNoneMatch) {
      return live === undefined ? 'unsupported' : 'precondition';
    }
    return 'error';
  }

  /**
   * Write `body` (a JSON string), optionally only if the remote object still
   * matches `ifMatch`, or only if it does not exist (`ifNoneMatch`). A lost race
   * is reported (not thrown) so the caller can reload and re-apply.
   */
  async put(body: string, cond: { ifMatch?: string; ifNoneMatch?: boolean }): Promise<PutResult> {
    const env = await this.getS3Env();
    const tmpFile = path.join(os.tmpdir(), `envbeam-json-${process.pid}-${Date.now()}.json`);
    try {
      await fs.writeFile(tmpFile, body);
      const args = [
        's3api', 'put-object',
        '--bucket', this.storage.bucket,
        '--key', this.key,
        '--body', tmpFile,
        ...this.baseArgs(),
      ];
      if (cond.ifMatch) args.push('--if-match', cond.ifMatch);
      if (cond.ifNoneMatch) args.push('--if-none-match', '*');

      const res = await this.runner.run('aws', args, { allowFailure: true, env });
      if (res.code === 0) return { ok: true };
      if (!cond.ifMatch && !cond.ifNoneMatch) return { ok: false, why: 'error', stderr: res.stderr };
      return { ok: false, why: await this.classifyConditionalFailure(cond, res.stderr), stderr: res.stderr };
    } finally {
      await fs.unlink(tmpFile).catch(() => {});
    }
  }

  /** True if the object currently exists. */
  async exists(): Promise<boolean> {
    const env = await this.getS3Env();
    const res = await this.runner.run(
      'aws',
      ['s3api', 'head-object', '--bucket', this.storage.bucket, '--key', this.key, ...this.baseArgs()],
      { allowFailure: true, env },
    );
    return res.code === 0;
  }
}
