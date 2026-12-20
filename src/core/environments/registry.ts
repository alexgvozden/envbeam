import { loadGlobalConfig } from '../config/globalConfig.js';
import { ENVIRONMENTS_FILE_NAME } from '../config/paths.js';
import type { GlobalStorageConfig } from '../config/schema.js';
import { EnvbeamError, SafetyError } from '../util/errors.js';
import type { CommandRunner } from '../util/exec.js';
import { S3JsonStore } from '../registry/jsonStore.js';
import {
  type EnvironmentEntry,
  type EnvironmentEntryInput,
  type EnvironmentRegistry,
  environmentEntrySchema,
  environmentRegistrySchema,
  environmentKey,
  EMPTY_ENVIRONMENT_REGISTRY,
} from './types.js';

/**
 * The environment registry — the source of truth for the environment lifecycle
 * and cost governance. A sibling of the project registry (same bucket, same CAS
 * machinery via {@link S3JsonStore}), stored at {@link ENVIRONMENTS_FILE_NAME}.
 *
 * Like the project registry, the record itself is stored as plaintext metadata:
 * it holds URLs, git commits, instance types and cost estimates — never secret
 * values. The data that IS sensitive (the DB snapshot an environment hydrates
 * from) is encrypted at rest by the snapshot pipeline, as everywhere else.
 */
export class EnvironmentRegistryStore {
  private readonly json: S3JsonStore;
  /** Cached once the first conditional write reveals endpoint support. */
  private ifMatchUsable?: boolean;

  constructor(storage: GlobalStorageConfig, runner: CommandRunner) {
    this.json = new S3JsonStore(storage, runner, ENVIRONMENTS_FILE_NAME);
  }

  /** Load the registry with its CAS token. Empty when the object is absent. */
  private async loadWithEtag(): Promise<{ registry: EnvironmentRegistry; etag?: string }> {
    const { data, etag } = await this.json.loadRaw();
    if (data === null) return { registry: structuredClone(EMPTY_ENVIRONMENT_REGISTRY) };
    const parsed = environmentRegistrySchema.safeParse(JSON.parse(data));
    if (!parsed.success) {
      throw new EnvbeamError(`Invalid environment registry format: ${parsed.error.message}`, { exitCode: 2 });
    }
    return { registry: parsed.data, etag };
  }

  async load(): Promise<EnvironmentRegistry> {
    return (await this.loadWithEtag()).registry;
  }

  private async save(registry: EnvironmentRegistry): Promise<void> {
    const res = await this.json.put(JSON.stringify(registry, null, 2), {});
    if (!res.ok) {
      throw new EnvbeamError(`Failed to save environment registry: ${res.stderr}`, { exitCode: 2 });
    }
  }

  /**
   * Create or update an environment record, assigning the next revision.
   * The write is CAS-guarded (like the project registry) so two concurrent
   * deploys of *different* envs never drop each other. `expectedRevision`
   * refuses the write when the remote record has advanced since this caller's
   * base — a divergence, surfaced rather than silently overwritten.
   */
  async upsert(
    entry: EnvironmentEntryInput,
    opts: { expectedRevision?: number } = {},
  ): Promise<EnvironmentEntry> {
    const key = environmentKey(entry.project, entry.name);
    const MAX_ATTEMPTS = 5;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const { registry, etag } = await this.loadWithEtag();
      const existing = registry.environments[key];

      if (opts.expectedRevision !== undefined && existing && existing.revision !== opts.expectedRevision) {
        throw new SafetyError(
          `Environment "${entry.name}" is at revision ${existing.revision} in the registry, ` +
            `but this run last saw ${opts.expectedRevision}. Another deploy has run since.`,
          'Run `envbeam env status` to inspect it, or re-run to overwrite.',
        );
      }

      const revision = (existing?.revision ?? 0) + 1;
      const next = environmentEntrySchema.parse({ ...entry, revision });
      registry.environments[key] = next;

      const cond = etag ? (this.ifMatchUsable === false ? {} : { ifMatch: etag }) : { ifNoneMatch: true };
      const res = await this.json.put(JSON.stringify(registry, null, 2), cond);
      if (res.ok) {
        if (cond.ifMatch) this.ifMatchUsable = true;
        return next;
      }
      if (res.why === 'precondition') continue; // lost race — reload and re-apply
      if (res.why === 'unsupported') {
        if (cond.ifMatch) this.ifMatchUsable = false;
        await this.save(registry);
        return next;
      }
      throw new EnvbeamError(`Failed to save environment registry: ${res.stderr}`, { exitCode: 2 });
    }
    throw new EnvbeamError(
      `Could not update the environment registry after ${MAX_ATTEMPTS} attempts — it is being written concurrently.`,
      { exitCode: 2, hint: 'Retry in a moment.' },
    );
  }

  /** Remove an environment record. Returns true if it existed. */
  async remove(project: string, name: string): Promise<boolean> {
    const key = environmentKey(project, name);
    for (let attempt = 1; attempt <= 5; attempt++) {
      const { registry, etag } = await this.loadWithEtag();
      if (!(key in registry.environments)) return false;
      delete registry.environments[key];
      const cond = etag && this.ifMatchUsable !== false ? { ifMatch: etag } : {};
      const res = await this.json.put(JSON.stringify(registry, null, 2), cond);
      if (res.ok) return true;
      if (res.why === 'precondition') continue;
      if (res.why === 'unsupported') {
        this.ifMatchUsable = false;
        await this.save(registry);
        return true;
      }
      throw new EnvbeamError(`Failed to save environment registry: ${res.stderr}`, { exitCode: 2 });
    }
    throw new EnvbeamError('Could not update the environment registry — it is being written concurrently.', {
      exitCode: 2,
    });
  }

  /** Get one environment by (project, name). */
  async get(project: string, name: string): Promise<EnvironmentEntry | undefined> {
    return (await this.load()).environments[environmentKey(project, name)];
  }

  /** List environments, optionally filtered to one project. */
  async list(project?: string): Promise<EnvironmentEntry[]> {
    const all = Object.values((await this.load()).environments);
    return project ? all.filter((e) => e.project === project) : all;
  }
}

/** Build an environment registry store from global storage config. */
export async function createEnvironmentRegistryStore(runner: CommandRunner): Promise<EnvironmentRegistryStore> {
  const globalConfig = await loadGlobalConfig();
  if (!globalConfig.storage) {
    throw new EnvbeamError('Global storage not configured. Run `envbeam setup` first.', {
      exitCode: 2,
      hint: 'envbeam setup',
    });
  }
  return new EnvironmentRegistryStore(globalConfig.storage, runner);
}
