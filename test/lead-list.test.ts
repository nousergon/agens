import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Fires } from '../src/lead.js';
import { cli } from './child.js';

let folder: string;
let state: string;
let configPath: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-lead-list-'));
  state = join(folder, 'state.db');
  configPath = join(folder, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    state_path: state, context_path: join(folder, 'role.md'), context_sha256: '0'.repeat(64),
    approvals: { approvers: ['UREADER'], repos: ['example/two'], outbox_path: join(folder, 'outbox'),
      expire_minutes: 30, github_api_url: 'https://github.example/api/v3' },
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
  }));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

const run = async () => {
  const result = await cli(folder, 0, ['lead', 'list', '--config', configPath], {});
  return { ...result, lines: result.stdout.trimEnd().split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown) };
};

it('an empty database prints only the lead_list count', async () => {
  new Fires(state).close();
  const result = await run();
  expect(result).toMatchObject({ code: 0, stderr: '' });
  expect(result.lines).toEqual([{ event: 'lead_list', fires: 0 }]);
}, 60_000);

it('prints a mix of statuses newest first with ISO times and no session link', async () => {
  new Fires(state).close();
  const db = new DatabaseSync(state);
  const insert = db.prepare(`INSERT INTO lead_fires
    (fire_id, track, status, session_url, fired_at, ended_at, error, proposal, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run('1111111111111111', 'example/one#1', 'delivery_unknown', 'https://secret.example/session', 1_000, null, null, null, null);
  insert.run('2222222222222222', 'example/one#2', 'running', null, 2_000, null, null, 'proposal-2', null);
  insert.run('3333333333333333', 'example/two#3', 'ended', null, 3_000, 4_000, null, 'proposal-3',
    'https://github.example/pull/3');
  insert.run('4444444444444444', 'example/two#4', 'failed', null, 4_000, 5_000, 'lead_reply_invalid', null, null);
  insert.run('5555555555555555', 'example/three#5', 'refused', null, 5_000, 5_000, 'lead_limit', null, null);
  insert.run('6666666666666666', 'example/three#6', 'silent', null, 6_000, null, 'silent_timeout', 'proposal-6', null);
  db.close();
  const result = await run();
  expect(result.code).toBe(0);
  expect(result.lines).toEqual([
    { fire_id: '6666666666666666', track: 'example/three#6', status: 'silent',
      fired_at: new Date(6_000).toISOString(), ended_at: null, error: 'silent_timeout', outcome: null, proposal: 'proposal-6' },
    { fire_id: '5555555555555555', track: 'example/three#5', status: 'refused',
      fired_at: new Date(5_000).toISOString(), ended_at: new Date(5_000).toISOString(), error: 'lead_limit', outcome: null, proposal: null },
    { fire_id: '4444444444444444', track: 'example/two#4', status: 'failed',
      fired_at: new Date(4_000).toISOString(), ended_at: new Date(5_000).toISOString(), error: 'lead_reply_invalid', outcome: null, proposal: null },
    { fire_id: '3333333333333333', track: 'example/two#3', status: 'ended',
      fired_at: new Date(3_000).toISOString(), ended_at: new Date(4_000).toISOString(), error: null, outcome: 'https://github.example/pull/3', proposal: 'proposal-3' },
    { fire_id: '2222222222222222', track: 'example/one#2', status: 'running',
      fired_at: new Date(2_000).toISOString(), ended_at: null, error: null, outcome: null, proposal: 'proposal-2' },
    { fire_id: '1111111111111111', track: 'example/one#1', status: 'delivery_unknown',
      fired_at: new Date(1_000).toISOString(), ended_at: null, error: null, outcome: null, proposal: null },
    { event: 'lead_list', fires: 6 },
  ]);
  expect(result.stdout).not.toContain('secret.example');
}, 60_000);

it('preserves applied outcomes and sanitizes legacy pull request links', async () => {
  new Fires(state).close();
  const db = new DatabaseSync(state);
  const insert = db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, outcome)
    VALUES (?, 'example/two#3', 'ended', ?, ?)`);
  insert.run('1111111111111111', 1, 'https://user:secret@github.com/example/two/pull/7?access_token=secret#secret');
  insert.run('2222222222222222', 2, 'https://github.com/secret/pull/7');
  insert.run('3333333333333333', 3, 'https://secret.example/pull/7');
  insert.run('4444444444444444', 4, 'opened');
  insert.run('5555555555555555', 5, 'applied');
  db.close();
  const result = await run();
  expect(result.code).toBe(0);
  expect(result.lines).toMatchObject([
    { outcome: 'applied' }, { outcome: 'opened' }, { outcome: 'opened' }, { outcome: 'opened' },
    { outcome: 'https://github.com/example/two/pull/7' }, { event: 'lead_list', fires: 5 },
  ]);
  expect(result.output).not.toContain('secret');
}, 60_000);

it('leaves the database bytes unchanged', async () => {
  new Fires(state).close();
  const db = new DatabaseSync(state);
  db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at) VALUES (?, ?, ?, ?)`)
    .run('aaaaaaaaaaaaaaaa', 'example/one#1', 'running', 1_000);
  db.close();
  const before = readFileSync(state);
  const result = await run();
  expect(result.code).toBe(0);
  expect(result.lines.at(-1)).toEqual({ event: 'lead_list', fires: 1 });
  expect(readFileSync(state).equals(before)).toBe(true);
}, 60_000);
