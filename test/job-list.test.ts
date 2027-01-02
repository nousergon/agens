import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { State } from '../src/state.js';
import { cli } from './child.js';

let folder: string;
let state_path: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-job-list-'));
  state_path = join(folder, 'state.db');
  writeFileSync(join(folder, 'config.json'), JSON.stringify({
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    state_path, context_path: join(folder, 'role.md'), context_sha256: '0'.repeat(64),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
  }));
});
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

const run = async () => {
  const { code, stdout } = await cli(folder, 0, ['job', 'list', '--config', join(folder, 'config.json')], {});
  return { code, lines: stdout.trimEnd().split('\n').map((line) => JSON.parse(line) as unknown) };
};

it('a silent run is listed, an older post comes first, a bad thread gets the epoch, or a channel id is printed', async () => {
  const state = new State({ state_path, workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT' } as Config);
  const post = (event_id: string, reply: string, thread: string) => {
    state.claim({ event_id, kind: 'job' });
    state.save({ event_id, kind: 'job', status: 'delivered', reply, seconds: 1, served: null, error: null }, { channel: 'CSECRET', thread });
  };
  post('job:morning:2028-02-29', 'First.', '1835427600.123456');
  post('job:morning:2028-02-29-silent', 'NOTHING', '');
  post('job:morning:2028-03-01', 'Second.', '0.000000');
  post('job:update:return-2028-03-01T09:00:00.000Z', 'You are back.', '1835514000.000100');
  // Read beside the program that has the database open.
  const result = await run();
  state.close();
  expect(result).toEqual({ code: 0, lines: [
    { event_id: 'job:update:return-2028-03-01T09:00:00.000Z', job: 'update', run_id: 'return-2028-03-01T09:00:00.000Z', returned: true,
      sent_at: '2028-03-01T09:00:00.000Z', text: 'You are back.' },
    { event_id: 'job:morning:2028-03-01', job: 'morning', run_id: '2028-03-01', returned: false, sent_at: null, text: 'Second.' },
    { event_id: 'job:morning:2028-02-29', job: 'morning', run_id: '2028-02-29', returned: false, sent_at: '2028-02-29T09:00:00.123Z', text: 'First.' },
    { event: 'job_list', posts: 3 },
  ] });
});

it('a missing state file, or one of a release without job posts, is an error', async () => {
  const none = { code: 0, lines: [{ event: 'job_list', posts: 0 }] };
  expect(await run()).toEqual(none);
  const db = new DatabaseSync(state_path);
  db.exec('CREATE TABLE events (event_id TEXT PRIMARY KEY, reply TEXT) STRICT');
  db.close();
  expect(await run()).toEqual(none);
});
