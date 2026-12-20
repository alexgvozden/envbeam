import { z } from 'zod';

/**
 * The lifecycle state of an environment. `scale-to-zero` is *not* a status —
 * `sleeping` covers an idle-but-allocated instance, which still costs money and
 * is what stale-env detection (P4) keys off. `deleted` is a tombstone kept
 * briefly so `env list` can explain a name that just vanished.
 */
export const environmentStatusSchema = z.enum([
  'provisioning',
  'running',
  'sleeping',
  'error',
  'deleted',
]);
export type EnvironmentStatus = z.infer<typeof environmentStatusSchema>;

/** Where an environment was pushed from. */
export const environmentSourceSchema = z
  .object({
    gitRemote: z.string().optional(),
    branch: z.string().optional(),
    commit: z.string().optional(),
    /** Pushed from an uncommitted tree (mirrored to a scratch ref — O3). */
    dirty: z.boolean().default(false),
  })
  .strict();
export type EnvironmentSource = z.infer<typeof environmentSourceSchema>;

/** The Cloudflare-side coordinates of a deployed environment. */
export const environmentCloudflareSchema = z
  .object({
    accountId: z.string().optional(),
    workerName: z.string(),
    url: z.string().optional(),
    instanceType: z.string().optional(),
    containers: z.array(z.string()).default([]),
  })
  .strict();
export type EnvironmentCloudflare = z.infer<typeof environmentCloudflareSchema>;

/** Durable state (in R2) backing an environment. */
export const environmentStateSchema = z
  .object({
    r2Prefix: z.string(),
    dbSnapshot: z.string().optional(),
    encrypt: z.enum(['age', 'gpg']).default('age'),
  })
  .strict();
export type EnvironmentState = z.infer<typeof environmentStateSchema>;

/** Coarse cost estimate (refined against the billing API later — O7). */
export const environmentCostSchema = z
  .object({
    instanceType: z.string().optional(),
    estMonthlyUsd: z.number().optional(),
    sinceUsd: z.number().optional(),
  })
  .strict();
export type EnvironmentCost = z.infer<typeof environmentCostSchema>;

/**
 * One environment record — the unit the lifecycle operates on. Stored (encrypted
 * at rest, like all envbeam durable state) in the environment registry.
 */
export const environmentEntrySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    project: z.string(),
    status: environmentStatusSchema,
    source: environmentSourceSchema.default({ dirty: false }),
    cloudflare: environmentCloudflareSchema,
    state: environmentStateSchema,
    createdAt: z.string(),
    lastDeployedAt: z.string().optional(),
    lastSeenActiveAt: z.string().optional(),
    createdBy: z.string().optional(),
    /** Self-delete window, e.g. "24h" or "never". Reset from now on every deploy. */
    ttl: z.string().default('24h'),
    /** Absolute deadline the Worker cron enforces (ISO). Absent when ttl=never. */
    deleteAfter: z.string().optional(),
    cost: environmentCostSchema.optional(),
    /** Monotonic revision for compare-and-swap on this record (store-assigned). */
    revision: z.number().int().nonnegative().default(0),
  })
  .strict();
export type EnvironmentEntry = z.infer<typeof environmentEntrySchema>;

/** What a caller supplies: `revision` is assigned by the store. */
export type EnvironmentEntryInput = Omit<z.input<typeof environmentEntrySchema>, 'revision'>;

/** The whole environment registry object. Keyed by `${project}/${name}`. */
export const environmentRegistrySchema = z
  .object({
    version: z.literal(1),
    environments: z.record(z.string(), environmentEntrySchema),
  })
  .strict();
export type EnvironmentRegistry = z.infer<typeof environmentRegistrySchema>;

export const EMPTY_ENVIRONMENT_REGISTRY: EnvironmentRegistry = { version: 1, environments: {} };

/** Registry key for an environment: unique per (project, name). */
export function environmentKey(project: string, name: string): string {
  return `${project}/${name}`;
}
