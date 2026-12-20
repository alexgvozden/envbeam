import { describe, it, expect, afterEach } from 'vitest';
import {
  sanitizeName,
  expandNameTemplate,
  deriveNameVars,
  deriveEnvName,
} from '../../src/core/environments/naming.js';
import { FakeRunner } from '../helpers/fakeRunner.js';

const CI_ENV = ['GITHUB_REF', 'GITHUB_HEAD_REF', 'GITHUB_REF_NAME', 'GITHUB_SHA', 'PR_NUMBER', 'CHANGE_ID', 'CI_COMMIT_REF_NAME'];
const saved: Record<string, string | undefined> = {};
afterEach(() => {
  for (const k of CI_ENV) {
    if (k in saved) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});
function clearCiEnv() {
  for (const k of CI_ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
}

describe('sanitizeName', () => {
  it('lowercases, replaces unsafe chars, trims dashes, and caps length', () => {
    expect(sanitizeName('Feature/My_Branch!')).toBe('feature-my-branch');
    expect(sanitizeName('---weird---')).toBe('weird');
    expect(sanitizeName('a'.repeat(60)).length).toBe(40);
  });
});

describe('expandNameTemplate', () => {
  it('expands {pr} and {branch}', () => {
    expect(expandNameTemplate('pr-{pr}', { pr: '123' })).toBe('pr-123');
    expect(expandNameTemplate('{branch}', { branch: 'feature/x' })).toBe('feature-x');
  });
  it('returns null when a referenced token has no value', () => {
    expect(expandNameTemplate('pr-{pr}', { branch: 'x' })).toBeNull();
  });
  it('drops unknown tokens but still resolves known ones', () => {
    expect(expandNameTemplate('env-{branch}', { branch: 'main' })).toBe('env-main');
  });
});

describe('deriveNameVars', () => {
  it('reads a PR number from GITHUB_REF and branch from GITHUB_HEAD_REF', async () => {
    clearCiEnv();
    process.env.GITHUB_REF = 'refs/pull/42/merge';
    process.env.GITHUB_HEAD_REF = 'feature/login';
    process.env.GITHUB_SHA = 'abcdef1234567890';
    const runner = new FakeRunner({ available: ['git'] });
    const vars = await deriveNameVars(runner, '/tmp/x');
    expect(vars.pr).toBe('42');
    expect(vars.branch).toBe('feature/login');
    expect(vars.sha).toBe('abcdef1');
  });

  it('falls back to local git branch/sha when no CI env', async () => {
    clearCiEnv();
    const runner = new FakeRunner({ available: ['git'] });
    runner.on('git rev-parse --abbrev-ref', { stdout: 'main\n' });
    runner.on('git rev-parse --short', { stdout: 'deadbee\n' });
    const vars = await deriveNameVars(runner, '/tmp/x');
    expect(vars.branch).toBe('main');
    expect(vars.sha).toBe('deadbee');
    expect(vars.pr).toBeUndefined();
  });
});

describe('deriveEnvName', () => {
  it('resolves a deterministic name from a pr-{pr} template in CI', async () => {
    clearCiEnv();
    process.env.GITHUB_REF = 'refs/pull/7/merge';
    const runner = new FakeRunner({ available: ['git'] });
    const { name } = await deriveEnvName(runner, '/tmp/x', 'pr-{pr}');
    expect(name).toBe('pr-7');
  });

  it('offers a branch suggestion when the template cannot resolve', async () => {
    clearCiEnv();
    const runner = new FakeRunner({ available: ['git'] });
    runner.on('git rev-parse --abbrev-ref', { stdout: 'feature/x\n' });
    const { name, suggestion } = await deriveEnvName(runner, '/tmp/x', 'pr-{pr}');
    expect(name).toBeUndefined(); // no PR number available
    expect(suggestion).toBe('feature-x');
  });
});
