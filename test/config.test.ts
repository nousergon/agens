import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { failure } from '../src/errors.js';

let dir: string;
const pinned = '0'.repeat(64);

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'agens-config-')); });

afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

// A config that loads, and that a test may then spoil.
type Draft = Record<string, unknown>;

function good(): Draft {
  return {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: 'state.db', context_path: 'role.md', context_sha256: pinned,
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
  };
}

// The log line a command would write for this config, as `failure` builds it.
function failed(config: unknown): { error: string; fields: string[] } {
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(config));
  try {
    loadConfig(path);
  } catch (error) {
    return failure(error) as { error: string; fields: string[] };
  }
  throw new Error('the config was accepted');
}

it('a wrong value names the field without the value', () => {
  const config = good();
  (config.router as Record<string, unknown>).models = 'sk-example-secret-value';
  expect(failed(config)).toStrictEqual({ error: 'invalid_config', fields: ['router.models'] });
});

it('a missing field and an unknown key are named', () => {
  const missing = good();
  delete missing.workspace;
  expect(failed(missing)).toStrictEqual({ error: 'invalid_config', fields: ['workspace'] });
  const unknown = good();
  unknown.bash = { workdir: '/w', workdirs: ['/x'] };
  expect(failed(unknown)).toStrictEqual({ error: 'invalid_config', fields: ['bash.workdirs'] });
});

it('a rule across fields names the fields it is about', () => {
  const policy = good();
  policy.policy_context_path = 'policy.md';
  expect(failed(policy)).toStrictEqual({ error: 'invalid_config', fields: ['policy_context_path.policy_context_sha256'] });
  const job = good();
  job.jobs = { daily: { channel: 'COTHER', prompt_path: 'prompt.md', prompt_sha256: pinned } };
  expect(failed(job)).toStrictEqual({ error: 'invalid_config', fields: ['jobs.channels'] });
});

it('a secret-looking value in a wrong field never reaches the line', () => {
  const config = good();
  config.workspace = 'sk-example-secret-value';
  const line = failed(config);
  expect(line.fields).toStrictEqual(['workspace']);
  expect(JSON.stringify(line)).not.toContain('sk-example-secret-value');
});

it('at most ten places, without repeats, and a key only as a key may look', () => {
  const many = good();
  many.bash = { workdir: '/w', env: {}, ...Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`extra_${index}`, index])) };
  many.jobs = { daily: { channel: 'COTHER', prompt_path: 'prompt.md', prompt_sha256: pinned } };
  many.leads = { repo: 'owner/name', fire_url: 'https://example.invalid', token_file: 'token', authors: ['author'] };
  many.model_picker = { choosers: ['UOTHER'] };
  const { fields } = failed(many);
  expect(fields.length).toBeLessThanOrEqual(10);
  expect(new Set(fields).size).toBe(fields.length);
  expect(fields).not.toContain('extra_0.extra_1.extra_2.extra_3.extra_4.extra_5.extra_6.extra_7.extra_8.extra_9.' +
    'extra_10.extra_11');
  // A key a key may not look like, such as a pasted value, is never shown, while the place it sits in is.
  const bad = good();
  bad.bash = { workdir: '/w', 'sk example secret value': 1 };
  bad.jobs = { 'not a job name': { channel: 'CEXAMPLE', prompt_path: 'prompt.md', prompt_sha256: pinned } };
  expect(failed(bad)).toStrictEqual({ error: 'invalid_config', fields: ['bash.other', 'jobs.other'] });
});
