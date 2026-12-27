import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { configJsonSchema, forJob, loadConfig } from '../src/config.js';
import { failure } from '../src/errors.js';
import { cli } from './child.js';

let folder: string;
let path: string;

const base = () => ({
  workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
  state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
  router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
});

const job = () => ({
  channel: 'CEXAMPLE', prompt_path: 'prompt.md', prompt_sha256: '0'.repeat(64),
});

function failed(config: object) {
  writeFileSync(path, JSON.stringify(config));
  try {
    loadConfig(path);
  } catch (error) {
    return failure(error);
  }
  throw new Error('expected invalid_config');
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-config-'));
  path = join(folder, 'config.json');
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

it('names a wrong value and a missing field', () => {
  const wrong = base();
  wrong.router.models = [];
  expect(failed(wrong)).toStrictEqual({ error: 'invalid_config', fields: ['router.models'] });

  const missing: Partial<ReturnType<typeof base>> = base();
  delete missing.context_path;
  expect(failed(missing)).toStrictEqual({ error: 'invalid_config', fields: ['context_path'] });
});

it('names an unknown key by its place, and an unsafe key as other', () => {
  const unknown = { ...base(), bash: { workdir: '/w', workdirs: '/x' } };
  expect(failed(unknown)).toStrictEqual({ error: 'invalid_config', fields: ['bash.workdirs'] });

  const unsafe = { ...base(), bash: { workdir: '/w', 'bad key!': 'sk-secret-value' } };
  const line = failed(unsafe);
  expect(line).toStrictEqual({ error: 'invalid_config', fields: ['bash.other'] });
  expect(JSON.stringify(line)).not.toContain('sk-secret-value');
});

it('checks each key separately and collapses repeated unsafe paths', () => {
  const key = 'a'.repeat(30);
  const token = 'sk-'.padEnd(40, 'x');
  const bash = { workdir: '/w', [key]: 1, [key + 'b']: 2, '': 3, env: { [token]: 'X' } };
  expect(failed({ ...base(), bash })).toStrictEqual({
    error: 'invalid_config', fields: ['bash.env.other', `bash.${key}`, 'bash.other'],
  });
});

it('names the fields of a rule across fields', () => {
  const pair = { ...base(), policy_context_path: 'policy.md' };
  expect(failed(pair)).toStrictEqual({
    error: 'invalid_config', fields: ['policy_context_path', 'policy_context_sha256'],
  });

  const config = { ...base(), jobs: { daily: { ...job(), channel: 'COTHER' } } };
  expect(failed(config)).toStrictEqual({ error: 'invalid_config', fields: ['jobs.daily.channel'] });

  const both = { ...base(), router: { ...base().router, models: [] },
    jobs: { daily: { ...job(), channel: 'COTHER' } } };
  expect(failed(both)).toStrictEqual({
    error: 'invalid_config', fields: ['router.models', 'jobs.daily.channel'],
  });
});

it('never puts a config value or validator message in fields', () => {
  const secret = 'sk-live-secret-value';
  const line = failed({ ...base(), context_sha256: secret });
  expect(line).toStrictEqual({ error: 'invalid_config', fields: ['context_sha256'] });
  expect(JSON.stringify(line)).not.toContain(secret);
  expect(JSON.stringify(line)).not.toMatch(/Invalid|expected/);
  expect(failed({ ...base(), router: { ...base().router, base_url: secret } })).toStrictEqual({
    error: 'invalid_config', fields: ['router.base_url'],
  });
});

it('caps fields at ten without repeats', () => {
  const config = {
    ...base(),
    bash: { workdir: '/w', workdirs: '/x', 'bad key!': '/y' },
    jobs: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`job-${i}`, { ...job(), channel: 'COTHER' }])),
  };
  const fields = (failed(config) as { fields: string[] }).fields;
  expect(fields).toHaveLength(10);
  expect(new Set(fields).size).toBe(10);
});

function failedJob(bash: object, env: Record<string, string>) {
  const config = { ...base(), bash, jobs: { daily: { ...job(), bash: { env } } } };
  writeFileSync(path, JSON.stringify(config));
  const loaded = loadConfig(path);
  try {
    forJob(loaded, 'daily');
  } catch (error) {
    return failure(error);
  }
  throw new Error('expected invalid_config');
}

it("names a job's own wrong field by its place in the file", () => {
  expect(failedJob({ workdir: '/w' }, { PATH: 'EXAMPLE_PATH' })).toStrictEqual({
    error: 'invalid_config', fields: ['jobs.daily.bash.env'],
  });
});

it("keeps the agent's token target at its original path when a job overrides it", () => {
  const github_app = { app_id_env: 'APP_ID', private_key_env: 'APP_KEY', owner: 'example', permissions: { issues: 'read' } };
  expect(failedJob({ workdir: '/w', github_app }, { GH_TOKEN: 'EXAMPLE_TOKEN' })).toStrictEqual({
    error: 'invalid_config', fields: ['bash.github_app.target', 'jobs.daily.bash.env'],
  });
});

it('names the issues permission required by leads', () => {
  const github_app = { app_id_env: 'APP_ID', private_key_env: 'APP_KEY', owner: 'example', permissions: { contents: 'read' } };
  const track = { runner: 'routine', repo: 'example/repo', number: 1, fire_url: 'https://example.org', token_file: 'token' };
  const leads = { tracks: [track], authors: ['example'] };
  expect(failed({ ...base(), bash: { workdir: '/w', github_app }, leads })).toStrictEqual({
    error: 'invalid_config', fields: ['leads', 'bash.github_app.permissions.issues'],
  });
});

it('names the App private key field when the agent or a job reads it', () => {
  const github_app = { app_id_env: 'APP_ID', private_key_env: 'APP_KEY', owner: 'example', permissions: { issues: 'read' } };
  const bash = { workdir: '/w', github_app };
  const env = { KEY: 'APP_KEY' };
  expect(failed({ ...base(), bash: { ...bash, env } })).toStrictEqual({
    error: 'invalid_config', fields: ['bash.env', 'bash.github_app.private_key_env'],
  });
  expect(failedJob(bash, env)).toStrictEqual({
    error: 'invalid_config', fields: ['jobs.daily.bash.env', 'bash.github_app.private_key_env'],
  });
});

it('prints a JSON Schema that accepts configs with defaults omitted and rejects unknown keys', () => {
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(configJsonSchema);
  expect(validate(base())).toBe(true);
  expect(validate({ ...base(), bash: { workdir: '/w' } })).toBe(true);
  expect(validate({ ...base(), bash: { workdir: '/w', workdirs: '/x' } })).toBe(false);
  expect(validate({ ...base(), unknown: true })).toBe(false);
});

it('prints the schema without a config file', async () => {
  const run = await cli(folder, 0, ['config', 'schema'], {});
  expect(run).toMatchObject({ code: 0, stderr: '' });
  expect(JSON.parse(run.stdout)).toStrictEqual(configJsonSchema);
}, 60_000);
