import path from 'node:path';
import type { ProviderContext } from '../providers/types.js';
import type { SyncConfig } from '../config/schema.js';
import { EnvbeamError } from '../util/errors.js';
import {
  type SnapshotEntry,
  type SyncTarget,
  type SyncTargetStatus,
  parseSnapshotName,
  sortByTimestampDesc,
} from './types.js';

/**
 * S3 target. Shells out to the AWS CLI; envbeam never holds the snapshot.
 *
 * Supports S3-compatible storage (Hetzner, MinIO, etc.) via:
 * - ENVBEAM_S3_ENDPOINT: custom endpoint URL
 * - ENVBEAM_S3_ACCESS_KEY / ENVBEAM_S3_SECRET_KEY: credentials
 * - ENVBEAM_S3_BUCKET: bucket name (overrides config)
 * - ENVBEAM_S3_REGION: region (overrides config)
 */
/** Resolved connection settings for an S3-compatible target. */
export interface S3Connection {
  bucket: string;
  prefix: string;
  region?: string;
  endpoint?: string;
  profile?: string;
}

export class S3Target implements SyncTarget {
  readonly kind: 's3' | 'r2' = 's3';
  protected readonly bucket: string;
  protected readonly prefix: string;
  protected readonly region?: string;
  protected readonly profile?: string;
  protected readonly endpoint?: string;

  constructor(cfg: SyncConfig, identityProfile?: string) {
    // `resolveConnection` is virtual so subclasses (R2) can supply their own
    // env-var precedence and endpoint construction. It reads only cfg + env,
    // never subclass instance state, so calling it from the constructor is safe.
    const conn = this.resolveConnection(cfg, identityProfile);
    this.bucket = conn.bucket;
    this.prefix = conn.prefix;
    this.region = conn.region;
    this.endpoint = conn.endpoint;
    this.profile = conn.profile;
  }

  /** Resolve bucket/prefix/region/endpoint/profile. Env wins over config. */
  protected resolveConnection(cfg: SyncConfig, identityProfile?: string): S3Connection {
    const envBucket = process.env.ENVBEAM_S3_BUCKET;
    const envEndpoint = process.env.ENVBEAM_S3_ENDPOINT;
    const envRegion = process.env.ENVBEAM_S3_REGION;

    const bucket = envBucket ?? cfg.bucket ?? '';
    if (!bucket) {
      throw new EnvbeamError('sync.target s3 requires sync.bucket or ENVBEAM_S3_BUCKET.', { exitCode: 2 });
    }
    return {
      bucket,
      prefix: (cfg.prefix ?? '').replace(/^\/+|\/+$/g, ''),
      region: envRegion ?? cfg.region,
      endpoint: envEndpoint,
      profile: identityProfile,
    };
  }

  protected key(name: string): string {
    return this.prefix ? `${this.prefix}/${name}` : name;
  }

  protected uri(name: string): string {
    return `s3://${this.bucket}/${this.key(name)}`;
  }

  protected baseArgs(): string[] {
    const args: string[] = [];
    if (this.endpoint) args.push('--endpoint-url', this.endpoint);
    if (this.region) args.push('--region', this.region);
    if (this.profile) args.push('--profile', this.profile);
    return args;
  }

  /** Environment variables for AWS CLI (credentials from ENVBEAM_S3_* vars). */
  protected awsEnv(): Record<string, string> | undefined {
    const accessKey = process.env.ENVBEAM_S3_ACCESS_KEY;
    const secretKey = process.env.ENVBEAM_S3_SECRET_KEY;
    if (accessKey && secretKey) {
      return {
        AWS_ACCESS_KEY_ID: accessKey,
        AWS_SECRET_ACCESS_KEY: secretKey,
      };
    }
    return undefined;
  }

  async verify(ctx: ProviderContext): Promise<SyncTargetStatus> {
    // Try head-bucket to verify credentials and bucket access
    const res = await ctx.runner.run(
      'aws',
      ['s3api', 'head-bucket', '--bucket', this.bucket, ...this.baseArgs()],
      { cwd: ctx.workspaceRoot, allowFailure: true, env: this.awsEnv() },
    );
    if (res.code === 0) {
      const endpointNote = this.endpoint ? ` via ${this.endpoint}` : '';
      return { ok: true, detail: `bucket s3://${this.bucket} accessible${endpointNote}` };
    }
    // Parse common errors
    const stderr = res.stderr.toLowerCase();
    if (stderr.includes('403') || stderr.includes('forbidden')) {
      return { ok: false, detail: `access denied to bucket s3://${this.bucket}` };
    }
    if (stderr.includes('404') || stderr.includes('not found')) {
      return { ok: false, detail: `bucket s3://${this.bucket} does not exist` };
    }
    if (stderr.includes('unable to locate credentials')) {
      return { ok: false, detail: 'AWS/S3 credentials not configured' };
    }
    return { ok: false, detail: res.stderr.trim() || 'failed to access bucket' };
  }

  async put(ctx: ProviderContext, localFile: string, name: string): Promise<SnapshotEntry> {
    await ctx.runner.run('aws', ['s3', 'cp', localFile, this.uri(name), ...this.baseArgs()], {
      cwd: ctx.workspaceRoot,
      env: this.awsEnv(),
    });
    const parsed = parseSnapshotName(name);
    return { ref: name, name, timestamp: parsed?.timestamp ?? '', machine: parsed?.machine };
  }

  async list(ctx: ProviderContext, workspace: string): Promise<SnapshotEntry[]> {
    const listPrefix = this.prefix ? `${this.prefix}/` : '';
    const res = await ctx.runner.run(
      'aws',
      ['s3api', 'list-objects-v2', '--bucket', this.bucket, '--prefix', listPrefix, ...this.baseArgs()],
      { cwd: ctx.workspaceRoot, allowFailure: true, env: this.awsEnv() },
    );
    if (res.code !== 0 || !res.stdout.trim()) return [];
    let parsed: { Contents?: Array<{ Key?: string; Size?: number }> };
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return [];
    }
    const sane = workspace.replace(/[^A-Za-z0-9._-]/g, '-');
    const entries: SnapshotEntry[] = [];
    for (const obj of parsed.Contents ?? []) {
      if (!obj.Key) continue;
      const name = obj.Key.slice(obj.Key.lastIndexOf('/') + 1);
      const p = parseSnapshotName(name);
      if (!p || p.workspace !== sane) continue;
      entries.push({ ref: name, name, timestamp: p.timestamp, machine: p.machine, sizeBytes: obj.Size });
    }
    return sortByTimestampDesc(entries);
  }

  async listNames(ctx: ProviderContext, namePrefix: string): Promise<Array<{ name: string; sizeBytes?: number }>> {
    const listPrefix = this.prefix ? `${this.prefix}/` : '';
    const res = await ctx.runner.run(
      'aws',
      ['s3api', 'list-objects-v2', '--bucket', this.bucket, '--prefix', `${listPrefix}${namePrefix}`, ...this.baseArgs()],
      { cwd: ctx.workspaceRoot, allowFailure: true, env: this.awsEnv() },
    );
    if (res.code !== 0 || !res.stdout.trim()) return [];
    let parsed: { Contents?: Array<{ Key?: string; Size?: number }> };
    try {
      parsed = JSON.parse(res.stdout);
    } catch {
      return [];
    }
    const out: Array<{ name: string; sizeBytes?: number }> = [];
    for (const obj of parsed.Contents ?? []) {
      if (!obj.Key) continue;
      out.push({ name: obj.Key.slice(obj.Key.lastIndexOf('/') + 1), sizeBytes: obj.Size });
    }
    return out;
  }

  async get(ctx: ProviderContext, ref: string, localPath: string): Promise<void> {
    await ctx.runner.run('aws', ['s3', 'cp', this.uri(ref), localPath, ...this.baseArgs()], {
      cwd: ctx.workspaceRoot,
      env: this.awsEnv(),
    });
  }

  async prune(ctx: ProviderContext, workspace: string, keep: number): Promise<string[]> {
    const entries = await this.list(ctx, workspace);
    const toRemove = entries.slice(keep);
    for (const e of toRemove) {
      await ctx.runner.run('aws', ['s3', 'rm', this.uri(e.ref), ...this.baseArgs()], {
        cwd: ctx.workspaceRoot,
        allowFailure: true,
        env: this.awsEnv(),
      });
    }
    return toRemove.map((e) => e.ref);
  }
}

export function s3KeyHelper(prefix: string, name: string): string {
  return prefix ? `${path.posix.join(prefix, name)}` : name;
}
