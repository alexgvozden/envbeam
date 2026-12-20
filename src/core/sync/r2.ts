import type { SyncConfig } from '../config/schema.js';
import { EnvbeamError } from '../util/errors.js';
import { S3Target, type S3Connection } from './s3.js';

/**
 * Cloudflare R2 target. R2 is S3-compatible, so this is an {@link S3Target}
 * whose endpoint is derived from a Cloudflare account id and whose region is
 * always `auto`. Credentials come from `ENVBEAM_R2_*` (falling back to the
 * generic `ENVBEAM_S3_*` used by `envbeam storage setup`, which already presets
 * R2). The at-rest encryption + integrity guarantees are inherited from the
 * pipeline wrappers exactly as for s3.
 *
 * Resolution precedence (highest first):
 * - bucket:    ENVBEAM_R2_BUCKET → ENVBEAM_S3_BUCKET → sync.bucket
 * - endpoint:  ENVBEAM_R2_ENDPOINT → ENVBEAM_S3_ENDPOINT
 *              → https://<accountId>.r2.cloudflarestorage.com
 * - accountId: ENVBEAM_R2_ACCOUNT_ID → sync.accountId
 * - creds:     ENVBEAM_R2_ACCESS_KEY/SECRET_KEY → ENVBEAM_S3_ACCESS_KEY/SECRET_KEY
 */
export class R2Target extends S3Target {
  override readonly kind = 'r2' as const;

  protected override resolveConnection(cfg: SyncConfig, identityProfile?: string): S3Connection {
    const bucket = process.env.ENVBEAM_R2_BUCKET ?? process.env.ENVBEAM_S3_BUCKET ?? cfg.bucket ?? '';
    if (!bucket) {
      throw new EnvbeamError('sync.target r2 requires sync.bucket or ENVBEAM_R2_BUCKET.', { exitCode: 2 });
    }
    const accountId = process.env.ENVBEAM_R2_ACCOUNT_ID ?? cfg.accountId;
    const endpoint =
      process.env.ENVBEAM_R2_ENDPOINT ??
      process.env.ENVBEAM_S3_ENDPOINT ??
      (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);
    if (!endpoint) {
      throw new EnvbeamError(
        'sync.target r2 requires sync.accountId or ENVBEAM_R2_ACCOUNT_ID (used to build the R2 endpoint), or an explicit ENVBEAM_R2_ENDPOINT.',
        { exitCode: 2 },
      );
    }
    return {
      bucket,
      prefix: (cfg.prefix ?? '').replace(/^\/+|\/+$/g, ''),
      // R2 ignores region but the AWS CLI still requires one; "auto" is canonical.
      region: 'auto',
      endpoint,
      profile: identityProfile,
    };
  }

  protected override awsEnv(): Record<string, string> | undefined {
    const accessKey = process.env.ENVBEAM_R2_ACCESS_KEY ?? process.env.ENVBEAM_S3_ACCESS_KEY;
    const secretKey = process.env.ENVBEAM_R2_SECRET_KEY ?? process.env.ENVBEAM_S3_SECRET_KEY;
    if (accessKey && secretKey) {
      return {
        AWS_ACCESS_KEY_ID: accessKey,
        AWS_SECRET_ACCESS_KEY: secretKey,
      };
    }
    return undefined;
  }
}
