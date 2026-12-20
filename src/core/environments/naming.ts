import type { CommandRunner } from '../util/exec.js';

/**
 * Deterministic environment naming (P5 / §7.1). CI needs a stable, computed name
 * so a re-run of the same PR targets the same env (idempotent create-or-update).
 * A `naming` template like `pr-{pr}` or `{branch}` is expanded from git + CI
 * environment variables.
 */

export interface NameVars {
  pr?: string;
  branch?: string;
  sha?: string;
  custom?: string;
}

/** Make a raw value safe for a Cloudflare Worker / env name (DNS-ish, short). */
export function sanitizeName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/**
 * Expand a naming template. Supported tokens: `{pr}`, `{branch}`, `{sha}`,
 * `{custom}`. Unknown tokens are dropped. Returns a sanitized name, or `null`
 * when the template references a token that has no value (so the caller can fall
 * back to a prompt/default rather than emit `pr-` with an empty number).
 */
export function expandNameTemplate(template: string, vars: NameVars): string | null {
  const tokens = template.match(/\{(\w+)\}/g) ?? [];
  for (const tok of tokens) {
    const key = tok.slice(1, -1) as keyof NameVars;
    if (!vars[key]) return null; // referenced token has no value
  }
  const expanded = template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k as keyof NameVars] ?? '');
  const name = sanitizeName(expanded);
  return name || null;
}

/**
 * Derive naming variables from git + common CI environment. Recognizes GitHub
 * Actions (`GITHUB_REF_NAME`, `GITHUB_HEAD_REF`, PR number from
 * `GITHUB_REF=refs/pull/<n>/merge`); falls back to the local git branch/sha.
 */
export async function deriveNameVars(runner: CommandRunner, cwd: string): Promise<NameVars> {
  const git = async (args: string[]) =>
    (await runner.run('git', args, { cwd, allowFailure: true })).stdout.trim();

  // PR number: GitHub Actions puts it in GITHUB_REF as refs/pull/<n>/merge.
  let pr: string | undefined;
  const ghRef = process.env.GITHUB_REF ?? '';
  const prMatch = ghRef.match(/refs\/pull\/(\d+)\//);
  if (prMatch) pr = prMatch[1];
  pr ??= process.env.PR_NUMBER || process.env.CHANGE_ID || undefined; // generic / Jenkins

  // Branch: prefer CI-provided head ref, else git.
  const branch =
    process.env.GITHUB_HEAD_REF ||
    process.env.GITHUB_REF_NAME ||
    process.env.CI_COMMIT_REF_NAME ||
    (await git(['rev-parse', '--abbrev-ref', 'HEAD'])) ||
    undefined;

  const sha = (process.env.GITHUB_SHA || (await git(['rev-parse', '--short', 'HEAD'])) || '').slice(0, 7) || undefined;

  return { pr, branch, sha };
}

/**
 * Suggest/derive an environment name from the configured template. Returns the
 * expanded name when the template resolves, else a branch-derived fallback
 * suggestion, else undefined.
 */
export async function deriveEnvName(
  runner: CommandRunner,
  cwd: string,
  template: string | undefined,
): Promise<{ name?: string; suggestion?: string }> {
  const vars = await deriveNameVars(runner, cwd);
  if (template) {
    const name = expandNameTemplate(template, vars);
    if (name) return { name, suggestion: name };
  }
  const suggestion = vars.branch ? sanitizeName(vars.branch) : undefined;
  return { suggestion };
}
