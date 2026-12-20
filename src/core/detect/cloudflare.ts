import path from 'node:path';
import { readFileIfExists } from '../util/fs.js';
import { findFileShallow } from './scan.js';
import type { DetectedField } from './types.js';

const WRANGLER_NAMES = ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'];

/** The bits of a wrangler config envbeam actually reads. */
export interface WranglerInfo {
  name?: string;
  hasContainers: boolean;
}

/** Find the nearest wrangler config (root wins over nested). */
export async function findWranglerConfig(root: string): Promise<string | null> {
  return findFileShallow(root, WRANGLER_NAMES, {
    maxDepth: 2,
    preferDirs: ['.', 'worker', 'workers', 'infra', 'deploy'],
  });
}

/**
 * Read the fields envbeam needs from a wrangler config (toml or jsonc): the
 * Worker `name` and whether it declares `[[containers]]`. This is intentionally
 * a minimal reader — a full TOML/JSONC parse would be a new dependency for two
 * fields — so it targets the canonical shapes wrangler itself emits.
 */
export async function readWranglerInfo(file: string): Promise<WranglerInfo | null> {
  const text = await readFileIfExists(file);
  if (!text) return null;
  return file.endsWith('.toml') ? readToml(text) : readJsonc(text);
}

/** The `name` field of a wrangler config (the Worker name), if present. */
export async function wranglerConfigName(file: string): Promise<string | undefined> {
  return (await readWranglerInfo(file))?.name;
}

/** True when the config at `file` declares one or more `[[containers]]`. */
export async function wranglerHasContainers(file: string): Promise<boolean> {
  return (await readWranglerInfo(file))?.hasContainers ?? false;
}

/**
 * Detect a Cloudflare Containers setup. Emits `container.mode: cloudflare`
 * only when a wrangler config exists AND declares `[[containers]]` — a plain
 * Worker (no container) isn't an envbeam container target.
 */
export async function detectCloudflare(workspaceRoot: string): Promise<DetectedField[]> {
  const file = await findWranglerConfig(workspaceRoot);
  if (!file) return [];
  const info = await readWranglerInfo(file);
  if (!info?.hasContainers) return [];

  const rel = path.relative(workspaceRoot, file);
  const fields: DetectedField[] = [
    { field: 'container.mode', value: 'cloudflare', source: rel, status: 'detected' },
    { field: 'container.wranglerConfig', value: rel, source: 'filesystem', status: 'detected' },
  ];
  if (info.name) {
    fields.push({ field: 'container.workerName', value: info.name, source: rel, status: 'detected' });
  }
  return fields;
}

/** Minimal TOML reader for `name = "…"` and `[[containers]]` presence. */
function readToml(text: string): WranglerInfo {
  let name: string | undefined;
  let hasContainers = false;
  // Track the current table so a nested `name =` (e.g. under [[containers]])
  // isn't mistaken for the top-level Worker name.
  let topLevel = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = stripTomlComment(raw).trim();
    if (!line) continue;
    if (/^\[\[\s*containers\s*\]\]/.test(line)) {
      hasContainers = true;
      topLevel = false;
      continue;
    }
    if (/^\[/.test(line)) {
      topLevel = false;
      continue;
    }
    if (topLevel && name === undefined) {
      const m = line.match(/^name\s*=\s*["']([^"']+)["']/);
      if (m) name = m[1];
    }
  }
  return { name, hasContainers };
}

/** Minimal JSONC reader (strips comments + trailing commas, then JSON.parse). */
function readJsonc(text: string): WranglerInfo {
  const cleaned = text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/,(\s*[}\]])/g, '$1');
  try {
    const cfg = JSON.parse(cleaned) as Record<string, unknown>;
    const name = typeof cfg.name === 'string' ? cfg.name : undefined;
    const hasContainers = Array.isArray(cfg.containers) && cfg.containers.length > 0;
    return { name, hasContainers };
  } catch {
    return { hasContainers: false };
  }
}

/** Drop a trailing `# comment` that isn't inside a quoted string. */
function stripTomlComment(line: string): string {
  let inStr = false;
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (ch === quote) inStr = false;
    } else if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}
