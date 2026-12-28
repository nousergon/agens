import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { messages, parts, sendHeld } from '../src/away.js';
import type { Config } from '../src/config.js';
import { FixedError } from '../src/errors.js';
import { escape } from '../src/events.js';
import { job, loadJob } from '../src/job.js';
import { log } from '../src/runtime.js';
import { isAway } from '../src/slack.js';
import { State } from '../src/state.js';

const HOUR = 3_600_000;
const now = Date.parse('2026-12-28T07:00:00Z');
const signal = new AbortController().signal;
let folder: string;
let config: Config;
let state: State;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-away-'));
  writeFileSync(join(folder, 'prompt.md'), 'Look.');
  const spec = { channel: 'CREPORT', prompt_path: join(folder, 'prompt.md'),
    prompt_sha256: createHash('sha256').update('Look.').digest('hex'), timeout_s: 120 };
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CREPORT'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    away: { user: 'UREADER', max_hold_h: 24 },
    jobs: { sweep: { ...spec, when_away: 'hold' }, check: { ...spec, when_away: 'hold' }, urgent: spec },
  };
  state = new State(config);
  vi.useFakeTimers({ now, toFake: ['Date'] });
  vi.spyOn(log, 'info').mockImplementation(() => {});
  warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  state.close();
  rmSync(folder, { recursive: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function slack(post: (channel: string, text: string) => Promise<void> = async () => {}) {
  return { members: vi.fn(async () => ['UBOT', 'UREADER']), post: vi.fn(post) };
}
const run = (name: string, reply: string, client = slack(), store = state) =>
  job(config, store, async () => ({ reply, served: 'example-served' }), client, loadJob(config, name, 'run-1'), signal);
const pass = (client: ReturnType<typeof slack>, away: boolean | Error, at = now, store = state) => {
  const asked = vi.fn(async () => { if (away instanceof Error) throw away; return away; });
  return sendHeld(config, store, client, asked, at).then(() => asked);
};

it('posts made while the operator is away arrive once, as one message on return, also after a restart', async () => {
  const client = slack();
  expect(await run('sweep', 'Two reviews wait.', client)).toMatchObject({ status: 'delivered' });
  await run('check', 'All fine.', client);
  await pass(client, true);
  expect(client.post).not.toHaveBeenCalled();

  const restarted = new State(config);
  try {
    expect(restarted.abandonHeld()).toBe(0);
    await pass(client, false, now + HOUR, restarted);
    await pass(client, false, now + HOUR, restarted);
  } finally {
    restarted.close();
  }
  expect(client.post.mock.calls).toEqual([['CREPORT',
    'sweep, 2026-12-28 07:00 UTC:\nTwo reviews wait.\n\ncheck, 2026-12-28 07:00 UTC:\nAll fine.']]);
});

it('a job without `when_away: hold` posts at once, and Slack is not asked while nothing waits', async () => {
  const client = slack();
  await run('urgent', 'Trading stopped.', client);
  expect(client.post).toHaveBeenCalledExactlyOnceWith('CREPORT', 'Trading stopped.');
  expect(await pass(client, true)).not.toHaveBeenCalled();
});

it('when presence cannot be read the post is sent at once, and the log says why', async () => {
  const client = slack();
  await run('sweep', 'Two reviews wait.');
  await pass(client, new FixedError('slack_presence_failed'));
  expect(client.post).toHaveBeenCalledExactlyOnceWith('CREPORT', 'Two reviews wait.');
  expect(warn).toHaveBeenCalledWith({ event: 'presence_unread', error: 'slack_presence_failed' });
});

it('a post that waited for max_hold_h is sent although the operator is still away', async () => {
  const client = slack();
  await run('sweep', 'Two reviews wait.');
  await pass(client, true, now + 24 * HOUR - 1);
  expect(client.post).not.toHaveBeenCalled();
  await pass(client, true, now + 24 * HOUR);
  expect(client.post).toHaveBeenCalledTimes(1);
});

it('a send whose outcome is unknown is never repeated and counts as failed; one that Slack refused is tried again', async () => {
  await run('sweep', 'Two reviews wait.');
  const answers = [new FixedError('slack_send_failed', { code: 'slack_webapi_platform_error', data: { error: 'channel_not_found' } }),
    new FixedError('slack_send_failed', { code: 'slack_webapi_request_error' })];
  const client = slack(async () => { throw answers.shift()!; });
  await pass(client, false);
  expect(state.outcomes()).toEqual({ delivered: 0, failed: 0 });
  await pass(client, false);
  await pass(client, false);
  expect(client.post).toHaveBeenCalledTimes(2);
  expect(state.outcomes()).toEqual({ delivered: 0, failed: 1 });
});

it('a send cut off by a crash is not repeated after the restart, and health counts it', async () => {
  await run('sweep', 'Two reviews wait.');
  let sending = () => {};
  const started = new Promise<void>((done) => { sending = done; });
  void pass(slack(() => { sending(); return new Promise(() => {}); }), false);
  await started;
  const client = slack();
  // A second pass or process in the meantime finds nothing to send.
  await pass(client, false);
  expect(state.abandonHeld()).toBe(1);
  await pass(client, false);
  expect(client.post).not.toHaveBeenCalled();
  expect(state.outcomes().failed).toBe(1);
});

it('a channel that someone else joined meanwhile gets nothing, and the post ends as a failure a day after its cap', async () => {
  const client = slack();
  await run('sweep', 'Private.');
  client.members.mockResolvedValue(['UBOT', 'UREADER', 'USTRANGER']);
  await pass(client, false);
  await pass(client, false, now + 48 * HOUR);
  expect(state.heldPosts()).toHaveLength(1);
  await pass(client, false, now + 49 * HOUR);
  expect(state.heldPosts()).toHaveLength(0);
  expect(state.outcomes().failed).toBe(1);
  expect(client.post).not.toHaveBeenCalled();
});

it('posts that do not fit into one Slack message go on in the next one, uncut and in order', () => {
  const posts = ['&', 'b', 'c'].map((letter, id) => ({ id, job: 'sweep', channel: 'C', held_at: now, text: letter.repeat(7_000) }));
  const made = messages(posts);
  expect(made.map((each) => each.posts.map((post) => post.id))).toEqual([[0], [1, 2]]);
  for (const post of posts) expect(made.some(({ text }) => text.includes(post.text))).toBe(true);
});

it.each(['internal_error', 'fatal_error'])('a send that Slack answers with %s may have arrived, so it is not repeated', async (error) => {
  await run('sweep', 'Two reviews wait.');
  const client = slack(async () => { throw new FixedError('slack_send_failed', { code: 'slack_webapi_platform_error', data: { error } }); });
  await pass(client, false);
  await pass(client, false);
  expect(client.post).toHaveBeenCalledTimes(1);
  expect(state.outcomes().failed).toBe(1);
});

it('a crash during the first of several messages leaves the others to the next process', async () => {
  await run('sweep', 'a'.repeat(30_000));
  await run('check', 'b'.repeat(30_000));
  let sending = () => {};
  const started = new Promise<void>((done) => { sending = done; });
  void pass(slack(() => { sending(); return new Promise(() => {}); }), false);
  await started;
  expect(state.abandonHeld()).toBe(1);
  const client = slack();
  await pass(client, false);
  expect(client.post.mock.calls).toEqual([['CREPORT', 'b'.repeat(30_000)]]);
});

it('a post too long for one Slack message arrives whole, in parts that each fit', async () => {
  const text = `${'&'.repeat(9_000)}\n${'line\n'.repeat(9_000)}end`;
  expect(parts(text).join('')).toBe(text);
  const client = slack();
  await run('sweep', text);
  await pass(client, false);
  expect(client.post.mock.calls.length).toBeGreaterThan(1);
  for (const [, sent] of client.post.mock.calls) expect(escape(sent).length).toBeLessThanOrEqual(39_000);
});

it('a post that waited too long does not take a newer one in another channel with it', async () => {
  config.jobs!.check!.channel = 'COTHER';
  const client = slack();
  await run('sweep', 'Old.');
  vi.setSystemTime(now + 23 * HOUR);
  await run('check', 'New.');
  await pass(client, true, now + 24 * HOUR);
  expect(client.post.mock.calls).toEqual([['CREPORT', 'Old.']]);
  expect(state.heldPosts().map((post) => post.job)).toEqual(['check']);
});

it('a message that Slack refuses for good does not take the later ones of its channel with it', async () => {
  await run('sweep', 'a'.repeat(30_000));
  await run('check', 'b'.repeat(30_000));
  const client = slack(async (_channel, text) => {
    if (text.startsWith('sweep')) throw new FixedError('slack_send_failed', { code: 'slack_webapi_platform_error', data: { error: 'is_archived' } });
  });
  await pass(client, false, now + 49 * HOUR);
  expect(client.post).toHaveBeenCalledTimes(2);
  expect(state.heldPosts()).toEqual([]);
  expect(state.outcomes().failed).toBe(1);
});

it("a teammate that only one job allows does not hold back that job's post", async () => {
  config.jobs!.sweep!.teammates = ['UMATE'];
  const client = slack();
  await run('sweep', 'Shared.');
  await run('check', 'Private.');
  client.members.mockResolvedValue(['UBOT', 'UREADER', 'UMATE']);
  await pass(client, false);
  expect(client.post.mock.calls).toEqual([['CREPORT', 'Shared.']]);
  expect(state.heldPosts().map((post) => post.job)).toEqual(['check']);
});

it('posts still waiting when `away` is taken out of the config are sent', async () => {
  const client = slack();
  await run('sweep', 'Two reviews wait.');
  delete config.away;
  expect(await pass(client, true)).not.toHaveBeenCalled();
  expect(client.post).toHaveBeenCalledTimes(1);
});

it('a post whose job moved to another channel meanwhile is dropped, counted as failed and logged', async () => {
  const client = slack();
  await run('sweep', 'Private.');
  config.jobs!.sweep!.channel = 'COTHER';
  await pass(client, false);
  expect(client.post).not.toHaveBeenCalled();
  expect(state.outcomes().failed).toBe(1);
  expect(warn).toHaveBeenCalledWith({ event: 'held_dropped', posts: 1, jobs: ['sweep'] });
});

it.each([
  ['active, no do-not-disturb', { presence: 'active' }, {}, false],
  ['away', { presence: 'away' }, {}, true],
  ['active inside do-not-disturb', { presence: 'active' }, { dnd_enabled: true, next_dnd_start_ts: now / 1000 - 60, next_dnd_end_ts: now / 1000 + 60 }, true],
  ['active after do-not-disturb', { presence: 'active' }, { dnd_enabled: true, next_dnd_start_ts: now / 1000 - 120, next_dnd_end_ts: now / 1000 }, false],
  ['active before do-not-disturb', { presence: 'active' }, { dnd_enabled: true, next_dnd_start_ts: now / 1000 + 60, next_dnd_end_ts: now / 1000 + 120 }, false],
  ['active with do-not-disturb off', { presence: 'active' }, { dnd_enabled: false, next_dnd_start_ts: now / 1000 - 60, next_dnd_end_ts: now / 1000 + 60 }, false],
])('reads %s from Slack', async (_name, presence, dnd, away) => {
  const client = { users: { getPresence: vi.fn(async () => presence) }, dnd: { info: vi.fn(async () => dnd) } };
  expect(await isAway(client, 'UREADER')()).toBe(away);
  expect(client.dnd.info).toHaveBeenCalledWith({ user: 'UREADER' });
});
