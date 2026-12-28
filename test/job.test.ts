import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forJob, loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { job, loadJob } from '../src/job.js';
import type { JobSpec } from '../src/job.js';
import { log } from '../src/runtime.js';
import { isAway, jobSlack } from '../src/slack.js';
import type { JobClient } from '../src/slack.js';
import { State } from '../src/state.js';
import { cli } from './child.js';

const prompt = 'Summarise the private weekly numbers.';
const reply = 'Weekly <report> & notes.';
const signal = new AbortController().signal;
let folder: string;
let config: Config;
let state: State;

// Fails as the Web API client does: a platform error carries Slack's error string in data.error.
const platformError = (error: string) =>
  Object.assign(new Error(`An API error occurred: ${error}`), { code: 'slack_webapi_platform_error', data: { ok: false, error } });

function client(members: string[] | Error = ['UBOT', 'UREADER']) {
  const membersCall = vi.fn(async () => {
    if (members instanceof Error) throw members;
    return { members, response_metadata: { next_cursor: '' } };
  });
  const postMessage = vi.fn(async () => ({ ok: true }));
  return { membersCall, postMessage, slack: jobSlack({ conversations: { members: membersCall }, chat: { postMessage } } satisfies JobClient) };
}
const model = () => vi.fn(async () => ({ reply, served: 'example-served' }));

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-job-'));
  writeFileSync(join(folder, 'report.md'), prompt);
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CREPORT'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    jobs: { weekly: { channel: 'CREPORT', prompt_path: join(folder, 'report.md'),
      prompt_sha256: createHash('sha256').update(prompt).digest('hex'), timeout_s: 120 } },
  };
  state = new State(config);
});

afterEach(() => {
  state.close();
  rmSync(folder, { recursive: true });
  vi.restoreAllMocks();
});

const spec = (runId = '2026-12-23T09:00:00Z'): JobSpec => loadJob(config, 'weekly', runId);

it('a timer rerun with the same run id posts once, and the job command exits 1 without posting or leaking the prompt or credentials until a same-id retry posts once', async () => {
  const { slack, postMessage } = client();
  const answer = model();
  expect(await job(config, state, answer, slack, spec(), signal)).toMatchObject({ status: 'delivered' });
  const reopened = new State(config);
  try {
    expect(await job(config, reopened, answer, slack, spec(), signal)).toMatchObject({ status: 'delivered' });
    // Serve's health ignores job rows, so a job running in another process never reads as a failed reply.
    expect(reopened.claim({ event_id: 'job:weekly:in-flight', kind: 'job' })).toBe(true);
    expect(state.outcomes()).toEqual({ delivered: 0, failed: 0 });
    // Only a job run that failed before sending is claimed again; a failed Slack event never is.
    expect(reopened.claim({ event_id: 'Ev-failed', kind: 'dm' })).toBe(true);
    reopened.save({ event_id: 'Ev-failed', kind: 'dm', status: 'failed', reply: null, seconds: null, served: null, error: null });
    expect(reopened.claim({ event_id: 'Ev-failed', kind: 'dm' })).toBe(false);
  } finally {
    reopened.close();
  }
  expect(answer).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(await job(config, state, answer, slack, spec('next-run'), signal)).toMatchObject({ status: 'delivered' });
  expect(postMessage).toHaveBeenCalledTimes(2);

  // The command's exit status is what the timer's OnFailure acts on.
  let routerUp = false;
  const posts: string[] = [];
  let presence = 'away';
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const json = (status: number, value: object) =>
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (request.url === '/api/users.getPresence') return json(200, { ok: true, presence });
      if (request.url === '/api/dnd.info') return json(200, { ok: true, dnd_enabled: false });
      if (request.url === '/api/conversations.members') return json(200, { ok: true, members: ['UBOT', 'UREADER'] });
      if (request.url === '/api/chat.postMessage') {
        posts.push(body);
        return json(200, { ok: true, ts: '1.000001' });
      }
      if (request.url === '/v1/chat/completions' && routerUp) {
        return json(200, { model: 'example-served', choices: [{ message: { role: 'assistant', content: reply } }] });
      }
      return json(500, { error: 'down' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const role = 'Example role\n';
    writeFileSync(join(folder, 'role.md'), role);
    writeFileSync(join(folder, 'config.json'), JSON.stringify({ ...config,
      context_sha256: createHash('sha256').update(role).digest('hex'),
      router: { ...config.router, base_url: `http://127.0.0.1:${port}/v1` },
      slack: { bot_token_env: 'EXAMPLE_BOT_TOKEN', app_token_env: 'EXAMPLE_APP_TOKEN' } }));
    const run = (id: string) => cli(folder, port, ['job', '--config', join(folder, 'config.json'), '--job', 'weekly',
      '--run-id', id], { EXAMPLE_KEY: 'synthetic-router-key', EXAMPLE_BOT_TOKEN: 'synthetic-bot-token' });
    const failed = await run('first');
    expect(failed.code).toBe(1);
    expect(posts).toEqual([]);
    routerUp = true;
    // A retry with the same run id after a failure before any send still posts, once.
    expect((await run('first')).code).toBe(0);
    const repeat = await run('first');
    expect(repeat.code).toBe(0);
    expect(repeat.output).toMatch(/"event":"claim_held"/);
    expect(posts).toHaveLength(1);
    // A job that waits for a person leaves its run id free until they are back.
    const file = JSON.parse(readFileSync(join(folder, 'config.json'), 'utf8')) as Config;
    file.jobs!.weekly!.wait_for = 'UREADER';
    writeFileSync(join(folder, 'config.json'), JSON.stringify(file));
    const waiting = await run('second');
    expect(waiting.code).toBe(0);
    expect(waiting.output).toMatch(/"event":"job_waiting"/);
    expect(posts).toHaveLength(1);
    presence = 'active';
    expect((await run('second')).code).toBe(0);
    expect((await run('second')).code).toBe(0);
    expect(posts).toHaveLength(2);
    expect([failed.output, repeat.output].join('')).not.toMatch(/weekly numbers|synthetic-/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60_000);

it('posts the reply top-level, escaped, to the job channel, so a report never lands in a thread or pings anyone', async () => {
  const { slack, postMessage } = client();
  const answer = model();
  await job(config, state, answer, slack, spec(), signal);
  expect(answer).toHaveBeenCalledWith([{ role: 'user', content: prompt }], signal, 'job:weekly:2026-12-23T09:00:00Z', undefined);
  expect(postMessage).toHaveBeenCalledWith({ channel: 'CREPORT', text: 'Weekly &lt;report&gt; &amp; notes.',
    mrkdwn: false, unfurl_links: false, unfurl_media: false });
});

describe('privacy gate', () => {
  it('refuses when the member list cannot be read, failing closed instead of posting unchecked', async () => {
    const { slack, postMessage } = client(platformError('missing_scope'));
    const answer = model();
    const info = vi.spyOn(log, 'info');
    expect(await job(config, state, answer, slack, spec(), signal))
      .toMatchObject({ status: 'failed', error: 'job_channel_not_private' });
    expect(answer).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    expect(info).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'job_finished',
      cause: expect.objectContaining({ error: 'slack_members_failed', platform: 'missing_scope' }) }));
  });

  it('lets in only the teammates that the job names, so another agent in the channel does not stop its post', async () => {
    const { slack, postMessage } = client(['UBOT', 'UREADER', 'UMATE']);
    expect(await job(config, state, model(), slack, spec(), signal)).toMatchObject({ error: 'job_channel_not_private' });
    config.jobs!.weekly!.teammates = ['UMATE'];
    expect(await job(config, state, model(), slack, spec('named'), signal)).toMatchObject({ status: 'delivered' });
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it('refuses a stranger on any page, or a list without this bot, before any model call, so private text never reaches them', async () => {
    // The last case has more pages than are read, so the list is unreadable and refused.
    const cases = [[['UBOT', 'UREADER'], ['USTRANGER']], [['UBOT', 'UREADER', 'USTRANGER']], [['UREADER']],
      Array.from({ length: 11 }, () => ['UBOT', 'UREADER'])];
    for (const [n, pages] of cases.entries()) {
      const members = vi.fn(async ({ cursor }: { cursor?: string }) => {
        const index = cursor ? Number(cursor) : 0;
        return { members: pages[index] ?? [], response_metadata: { next_cursor: index + 1 < pages.length ? String(index + 1) : '' } };
      });
      const postMessage = vi.fn();
      const answer = model();
      const slack = jobSlack({ conversations: { members }, chat: { postMessage } });
      expect(await job(config, state, answer, slack, spec(`run-${n}`), signal))
        .toMatchObject({ status: 'failed', error: 'job_channel_not_private' });
      expect(members).toHaveBeenCalledTimes(Math.min(pages.length, 10));
      expect(answer).not.toHaveBeenCalled();
      expect(postMessage).not.toHaveBeenCalled();
    }
  });
});

it('refuses a bad job, run id, prompt pin or job channel at start, before any claim, Slack read or model call', () => {
  expect(() => loadJob(config, 'missing', 'run')).toThrow('unknown_job');
  expect(() => loadJob(config, 'constructor', 'run')).toThrow('unknown_job');
  expect(() => loadJob(config, 'weekly', 'bad id')).toThrow('invalid_run_id');
  const path = join(folder, 'config.json');
  writeFileSync(path, JSON.stringify({ ...config, jobs: { weekly: { ...config.jobs!.weekly, channel: 'COTHER' } } }));
  expect(() => loadConfig(path)).toThrow('invalid_config');
  writeFileSync(join(folder, 'report.md'), 'Unpinned prompt.');
  expect(() => loadJob(config, 'weekly', 'run')).toThrow('prompt_pin_mismatch');
});

it('logs job steps without the prompt or reply text, so a report never leaks into logs', async () => {
  const lines: unknown[] = [];
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(log, level).mockImplementation(((line: unknown) => { lines.push(line); }) as never);
  }
  const { slack } = client();
  await job(config, state, model(), slack, spec(), signal);
  await job(config, state, model(), slack, spec(), signal);
  expect(lines).toEqual([
    { event: 'job_started', job: 'weekly', run_id: '2026-12-23T09:00:00Z' },
    expect.objectContaining({ event: 'job_finished', job: 'weekly', run_id: '2026-12-23T09:00:00Z', status: 'delivered',
      error: null, served: 'example-served', seconds: expect.any(Number) }),
    { event: 'claim_held', job: 'weekly', run_id: '2026-12-23T09:00:00Z', status: 'delivered', error: null },
  ]);
  expect(JSON.stringify(lines)).not.toMatch(/weekly numbers|Weekly|report>/);
});

it('a job\'s extra host and credential reach only that job, never the live agent, and meet the agent\'s own rules', () => {
  const path = join(folder, 'config.json');
  const valid = { ...config, context_sha256: '0'.repeat(64) };
  const bash = { workdir: join(folder, 'work'), allow_hosts: ['api.github.com'], env: {} };
  const extra = { allow_hosts: ['search.example'], env: { SEARCH_API_KEY: 'EXAMPLE_SEARCH_KEY' }, max_steps: 40 };
  writeFileSync(path, JSON.stringify({ ...valid, bash, jobs: { weekly: { ...config.jobs!.weekly, bash: extra } } }));
  const live = loadConfig(path);
  expect(live.bash).toMatchObject({ allow_hosts: ['api.github.com'], env: {}, max_steps: 20 });
  expect(forJob(live, 'weekly').bash).toMatchObject({ allow_hosts: ['api.github.com', 'search.example'],
    env: { SEARCH_API_KEY: 'EXAMPLE_SEARCH_KEY' }, max_steps: 40 });
  expect(forJob(live, 'other')).toBe(live);
  // The router key never enters the sandbox, whether the agent or one of its jobs names it.
  writeFileSync(path, JSON.stringify({ ...valid, bash,
    jobs: { weekly: { ...config.jobs!.weekly, bash: { env: { KEY: 'EXAMPLE_KEY' } } } } }));
  expect(() => forJob(loadConfig(path), 'weekly')).toThrow('invalid_config');
  // A job cannot give itself a sandbox the agent does not have.
  writeFileSync(path, JSON.stringify({ ...valid, jobs: { weekly: { ...config.jobs!.weekly, bash: extra } } }));
  expect(() => loadConfig(path)).toThrow('invalid_config');
});

it.each([
  ['active, no do-not-disturb', { presence: 'active' }, {}, false],
  ['away', { presence: 'away' }, {}, true],
  ['active inside do-not-disturb', { presence: 'active' }, { dnd_enabled: true, next_dnd_start_ts: 900, next_dnd_end_ts: 1001 }, true],
  ['active after do-not-disturb', { presence: 'active' }, { dnd_enabled: true, next_dnd_start_ts: 900, next_dnd_end_ts: 1000 }, false],
  ['active before do-not-disturb', { presence: 'active' }, { dnd_enabled: true, next_dnd_start_ts: 1001, next_dnd_end_ts: 1100 }, false],
  ['active with do-not-disturb off', { presence: 'active' }, { dnd_enabled: false, next_dnd_start_ts: 900, next_dnd_end_ts: 1001 }, false],
])('a person shown as %s is there or away accordingly', async (_name, presence, dnd, away) => {
  const slack = { users: { getPresence: async () => presence }, dnd: { info: async () => dnd } };
  expect(await isAway(slack, 'UREADER', 1000)).toBe(away);
});

it('a presence that Slack refuses to tell counts as there, so the post is never lost, and the log says why', async () => {
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  const refused = async () => { throw platformError('missing_scope'); };
  expect(await isAway({ users: { getPresence: refused }, dnd: { info: refused } }, 'UREADER')).toBe(false);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'presence_unread', error: 'slack_presence_failed', platform: 'missing_scope' }));
});
