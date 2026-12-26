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

// A config that loads, with the given parts replaced.
const config = (parts: object = {}) => ({
  workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
  state_path: 'state.db', context_path: 'role.md', context_sha256: pinned,
  router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
  ...parts,
});
const job = (channel: string) => ({ channel, prompt_path: 'prompt.md', prompt_sha256: pinned });

// The log line's fields for this config, as `failure` builds them.
function failed(value: unknown): unknown {
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(value));
  try {
    loadConfig(path);
  } catch (error) {
    return failure(error);
  }
  throw new Error('the config was accepted');
}
const line = (...fields: string[]) => ({ error: 'invalid_config', fields });

it('a wrong value, a missing field and an unknown key are named', () => {
  expect(failed(config({ reply_deadline_s: 1 }))).toStrictEqual(line('reply_deadline_s'));
  expect(failed(config({ workspace: undefined }))).toStrictEqual(line('workspace'));
  expect(failed(config({ bash: { workdir: '/w', workdirs: ['/x'] } }))).toStrictEqual(line('bash.workdirs'));
});

it('a rule across fields names each field it is about', () => {
  expect(failed(config({ policy_context_path: 'policy.md' })))
    .toStrictEqual(line('policy_context_path', 'policy_context_sha256'));
  expect(failed(config({ jobs: { daily: job('COTHER'), weekly: job('CEXAMPLE') } })))
    .toStrictEqual(line('jobs.daily.channel', 'channels'));
  expect(failed(config({ bash: { workdir: '/w', env: { TOKEN: 'EXAMPLE_KEY' } } })))
    .toStrictEqual(line('bash.env', 'router.key_env', 'slack', 'bash.github_app.app_id_env',
      'bash.github_app.private_key_env'));
});

it('a secret-looking value in a wrong field never reaches the line', () => {
  expect(failed(config({ workspace: 'sk-example-secret-value' }))).toStrictEqual(line('workspace'));
});

it('at most ten places, without repeats, and only keys that look like keys', () => {
  const extra = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`extra_${index}`, index]));
  expect(failed(config({ bash: { workdir: '/w', ...extra } })))
    .toStrictEqual(line(...Object.keys(extra).slice(0, 10).map((key) => `bash.${key}`)));
  expect(failed(config({ jobs: { daily: job('COTHER'), weekly: job('COTHER') } })))
    .toStrictEqual(line('jobs.daily.channel', 'channels', 'jobs.weekly.channel'));
  expect(failed(config({ bash: { workdir: '/w', 'sk example secret value': 1 } }))).toStrictEqual(line('bash.other'));
});
