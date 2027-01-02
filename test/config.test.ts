import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv from 'ajv';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkConfig, forJob, loadConfig } from '../src/config.js';
import { failure } from '../src/errors.js';
import { readProposals } from '../src/proposal.js';
import { proposalNote } from '../src/runtime.js';
import { cli } from './child.js';

let folder: string;
let path: string;

const base = () => ({
  workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
  state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
  router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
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

it('checks each key separately, names an unknown key by its place and an unsafe key as other without its value, and collapses repeated unsafe paths', () => {
  const key = 'a'.repeat(30);
  const token = 'sk-'.padEnd(40, 'x');
  const bash = { workdir: '/w', [key]: 1, [key + 'b']: 2, '': 3, env: { [token]: 'X' } };
  expect(failed({ ...base(), bash })).toStrictEqual({
    error: 'invalid_config', fields: ['bash.env.other', `bash.${key}`, 'bash.other'],
  });

  const unknown = { ...base(), bash: { workdir: '/w', workdirs: '/x' } };
  expect(failed(unknown)).toStrictEqual({ error: 'invalid_config', fields: ['bash.workdirs'] });

  const unsafe = { ...base(), bash: { workdir: '/w', 'bad key!': 'sk-secret-value' } };
  const line = failed(unsafe);
  expect(line).toStrictEqual({ error: 'invalid_config', fields: ['bash.other'] });
  expect(JSON.stringify(line)).not.toContain('sk-secret-value');
});

it('an old settings file is refused with the name router.models', () => {
  const { model, ...router } = base().router;
  expect(failed({ ...base(), router: { ...router, models: [model] } })).toMatchObject({
    error: 'invalid_config', fields: expect.arrayContaining(['router.models']),
  });
});

it('names a wrong value and a missing field, and the fields of a rule across fields', () => {
  const wrong = base();
  wrong.router.model = ' ';
  expect(failed(wrong)).toStrictEqual({ error: 'invalid_config', fields: ['router.model'] });

  const missing: Partial<ReturnType<typeof base>> = base();
  delete missing.context_path;
  expect(failed(missing)).toStrictEqual({ error: 'invalid_config', fields: ['context_path'] });

  const pair = { ...base(), policy_context_path: 'policy.md' };
  expect(failed(pair)).toStrictEqual({
    error: 'invalid_config', fields: ['policy_context_path', 'policy_context_sha256'],
  });

  const config = { ...base(), jobs: { daily: { ...job(), channel: 'COTHER' } } };
  expect(failed(config)).toStrictEqual({ error: 'invalid_config', fields: ['jobs.daily.channel'] });

  for (const wrong of [{ on_return: 'UNOBODY', quiet: true }, { on_return: base().users[0]! }]) {
    expect(failed({ ...base(), bash: { workdir: '/w' }, jobs: { daily: { ...job(), ...wrong } } })).toStrictEqual({ error: 'invalid_config', fields: ['jobs.daily.on_return'] });
  }
  // Without a sandbox its scheduled runs could keep nothing.
  expect(failed({ ...base(), jobs: { daily: { ...job(), on_return: base().users[0]!, quiet: true } } }))
    .toStrictEqual({ error: 'invalid_config', fields: ['jobs.daily.on_return'] });

  const both = { ...base(), router: { ...base().router, model: ' ' },
    jobs: { daily: { ...job(), channel: 'COTHER' } } };
  expect(failed(both)).toStrictEqual({
    error: 'invalid_config', fields: ['router.model', 'jobs.daily.channel'],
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

it('standing leads default to a twenty minute gap and reject malformed watch settings', () => {
  const github_app = { app_id_env: 'APP_ID', private_key_env: 'APP_KEY', owner: 'example', permissions: { issues: 'read' } };
  const track = { runner: 'routine', repo: 'example/repo', number: 1, fire_url: 'https://example.org', token_file: 'token' };
  const config = (settings: object) => ({ ...base(), bash: { workdir: '/w', github_app },
    leads: { tracks: [track], authors: ['example'], ...settings } });
  writeFileSync(path, JSON.stringify(config({})));
  expect(loadConfig(path).leads).toMatchObject({ gap_minutes: 20, builders: [] });
  const settings = { gap_minutes: 5, gather_minutes: 360, urgent_labels: ['P0'], builders: ['example[bot]'], stuck_path: join(folder, 'stuck.json') };
  writeFileSync(path, JSON.stringify(config(settings)));
  expect(loadConfig(path).leads).toMatchObject(settings);
  for (const bad of [{ gap_minutes: -1 }, { gather_minutes: 0 }, { gather_minutes: 1441 }, { urgent_labels: [''] }, { builders: ['bad login'] }, { stuck_path: 'relative' }]) {
    expect(failed(config(bad))).toMatchObject({ error: 'invalid_config' });
  }
});

it('an agent without leads offers a start', () => {
  const repo = 'example/queue';
  const github_app = { app_id_env: 'APP_ID', private_key_env: 'APP_KEY', owner: 'example', permissions: { issues: 'read' } };
  writeFileSync(path, JSON.stringify({ ...base(), bash: { workdir: folder, github_app },
    approvals: { approvers: ['UREADER'], repos: [repo], outbox_path: folder, expire_minutes: 60 },
    leads: { tracks: [], authors: ['example'], run: { brief_path: 'brief', brief_sha256: '0'.repeat(64),
      out_path: '/out', workdir: '/lead' } } }));
  const config = loadConfig(path);
  const note = proposalNote(config, 'Ev');
  expect(note).toContain('github_issue_create');
  expect(note).not.toContain('lead_start');
  writeFileSync(path, JSON.stringify({ kind: 'lead_start', repo, number: 1 }));
  expect(readProposals(folder, config)).toEqual([{ path, intake: { refused: 'track_not_listed' } }]);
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

const check = () => cli(folder, 0, ['config', 'check', '--config', path], {});

it('checks the job step limit before deployment without requiring prompt or context pins', async () => {
  const settings = { ...base(), context_path: undefined, context_sha256: undefined, bash: { workdir: '/work' },
    jobs: { daily: { channel: 'CEXAMPLE', bash: { max_steps: 80 } } } };
  writeFileSync(path, JSON.stringify(settings));
  expect(await check()).toMatchObject({ code: 1, stderr: '',
    stdout: '{"event":"config_checked","ok":false,"error":"invalid_config","fields":["jobs.daily.bash.max_steps"]}\n' });
  settings.jobs.daily.bash.max_steps = 50;
  writeFileSync(path, JSON.stringify(settings));
  expect(await check()).toMatchObject({ code: 0, stderr: '', stdout: '{"event":"config_checked","ok":true}\n' });
}, 60_000);

it('serve still requires the context hash', async () => {
  writeFileSync(path, JSON.stringify({ ...base(), context_sha256: undefined }));
  const run = await cli(folder, 0, ['serve', '--config', path], {});
  expect(run.code).toBe(1);
  expect(JSON.parse(run.stdout)).toMatchObject({ error: 'invalid_config', fields: ['context_sha256'] });
}, 60_000);

it('reports unreadable and malformed settings without echoing the file or parser error', async () => {
  const refused = { code: 1, stderr: '',
    stdout: '{"event":"config_checked","ok":false,"error":"invalid_config","fields":[]}\n' };
  expect(await check()).toMatchObject(refused);
  writeFileSync(path, 'rejected-value');
  expect(await check()).toMatchObject(refused);
}, 60_000);

it('checks supplied deployer fields, unknown keys and cross-field rules even without wiki and lead pins', () => {
  const settings = { ...base(), wiki: { author: 'example', secret_scan_config: 'scan' },
    bash: { workdir: '/work', github_app: { app_id_env: 'APP_ID', private_key_env: 'APP_KEY', owner: 'example',
      permissions: { issues: 'read' } } },
    leads: { tracks: [], authors: ['lead-bot'], run: { out_path: '/out', workdir: '/lead' } } };
  writeFileSync(path, JSON.stringify(settings));
  expect(checkConfig(path)).toEqual({ ok: true });
  writeFileSync(path, JSON.stringify({ ...settings, context_sha256: 'rejected-value', typo: 'rejected-value',
    wiki: { ...settings.wiki, prompt_path: ' ', inbox_path: '/work/inbox' } }));
  expect(checkConfig(path)).toEqual({ ok: false, error: 'invalid_config',
    fields: ['context_sha256', 'wiki.prompt_path', 'typo', 'wiki.inbox_path', 'bash.workdir'] });
});

it('still checks report separation from bash when the wiki paths are absent', () => {
  const reports = { rules_path: 'rules', rules_sha256: '0'.repeat(64), outbox_path: '/work/out', link_base: 'https://example.org' };
  writeFileSync(path, JSON.stringify({ ...base(), reports, bash: { workdir: '/work' },
    wiki: { author: 'example', secret_scan_config: 'scan' } }));
  expect(checkConfig(path)).toEqual({ ok: false, error: 'invalid_config', fields: ['reports.outbox_path', 'bash.workdir'] });
});

it('prints the schema without a config file and rejects unknown bash keys', async () => {
  const run = await cli(folder, 0, ['config', 'schema'], {});
  expect(run).toMatchObject({ code: 0, stderr: '' });
  const validate = new Ajv().compile(JSON.parse(run.stdout));
  expect(validate(base())).toBe(true);
  expect(validate({ ...base(), bash: { workdir: '/w' } })).toBe(true);
  expect(validate({ ...base(), bash: { workdir: '/w', workdirs: '/x' } })).toBe(false);
}, 60_000);

it('rejects flags on config schema', async () => {
  const run = await cli(folder, 0, ['config', 'schema', '--config', path], {});
  expect(run.code).toBe(1);
}, 60_000);

it('refuses reminders without bash, because the model would have no tool loop to use them in', () => {
  expect(failed({ ...base(), reminders: {} })).toStrictEqual({ error: 'invalid_config', fields: ['bash', 'reminders'] });
});

it('unattended issue kinds cannot authorize a lead start or arbitrary PR comment', () => {
  const settings = (kind: string) => ({ ...base(), approvals: { approvers: ['UREADER'], repos: ['example/queue'],
    outbox_path: folder, expire_minutes: 60, unattended: { enabled: true, kinds: [kind] } } });
  writeFileSync(path, JSON.stringify(settings('github_issue_edit')));
  expect(loadConfig(path).approvals?.unattended).toMatchObject({ kinds: ['github_issue_edit'] });
  const old = settings('github_issue_edit');
  Object.assign(old.approvals.unattended, { inboxes: [] });
  expect(failed(old)).toStrictEqual({ error: 'invalid_config', fields: ['approvals.unattended.inboxes'] });
  for (const kind of ['lead_start', 'github_pr_comment']) expect(failed(settings(kind)).error).toBe('invalid_config');
});

it('a restart runs without a tap', () => {
  const approvals = { approvers: ['UREADER'], repos: ['example/queue'], outbox_path: folder, expire_minutes: 60 };
  writeFileSync(path, JSON.stringify({ ...base(), approvals }));
  expect(loadConfig(path).approvals?.units).toEqual([]);
  expect(failed({ ...base(), approvals: { ...approvals, unattended: { enabled: true, kinds: ['unit_start'] } } })
    .error).toBe('invalid_config');
});

it('a unit start would have no host to take it', () => {
  const approvals = { approvers: ['UREADER'], repos: ['example/queue'], outbox_path: folder, expire_minutes: 60 };
  const settings = (unit: string) => ({ ...base(), approvals: { ...approvals, units: [unit] },
    bash: { workdir: '/work', github_app: { app_id_env: 'APP_ID', private_key_env: 'APP_KEY', owner: 'example',
      permissions: { issues: 'read' } } },
    leads: { tracks: [{ runner: 'api', repo: 'example/queue', number: 1 }], authors: ['lead-bot'],
      run: { brief_path: 'brief', brief_sha256: '0'.repeat(64), out_path: '/out', workdir: '/lead' } } });
  const valid = settings('example.service');
  writeFileSync(path, JSON.stringify(valid));
  expect(loadConfig(path).approvals?.units).toEqual(['example.service']);
  expect(failed({ ...base(), approvals: valid.approvals })).toStrictEqual({
    error: 'invalid_config', fields: ['approvals.units', 'leads.run'],
  });
  for (const unit of ['example.timer', '../example.service', '*.service', 'two names.service']) {
    expect(failed(settings(unit))).toStrictEqual({ error: 'invalid_config', fields: ['approvals.units'] });
  }
});

it('limits todo to listed channels, recipients and a valid local time window', () => {
  const tell = { users: ['UREADER'], timezone: 'UTC', from_hour: 8, to_hour: 24, every_minutes: 10 };
  const todo = { canvas: 'FCANVAS', channel: 'CEXAMPLE', items_path: 'items.json', title: 'To-do list', tell };
  writeFileSync(path, JSON.stringify({ ...base(), todo }));
  expect(loadConfig(path).todo).toEqual(todo);
  expect(failed({ ...base(), todo: { ...todo, canvas: undefined } }).fields).toEqual(['todo.canvas']);
  expect(failed({ ...base(), todo: { ...todo, merge: { command: 'yes', note: 'All' } } }).fields).toEqual(['todo.merge.owner']);
  expect(failed({ ...base(), todo: { ...todo, channel: 'COTHER' } }).fields).toEqual(['todo.channel', 'channels']);
  const mixed = { ...tell, users: ['UREADER', 'UOTHER'] };
  expect(failed({ ...base(), todo: { ...todo, tell: mixed } }).fields).toEqual(['todo.tell.users', 'users']);
  for (const change of [{ users: [] }, { timezone: 'Bad/Zone' },
    { from_hour: 24 }, { to_hour: 8 }, { every_minutes: 0 }]) {
    expect(failed({ ...base(), todo: { ...todo, tell: { ...tell, ...change } } }).error).toBe('invalid_config');
  }
});
