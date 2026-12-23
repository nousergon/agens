import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { job, loadJob } from '../src/job.js';
import type { JobSpec } from '../src/job.js';
import { log } from '../src/runtime.js';
import { jobSlack } from '../src/slack.js';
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
      prompt_sha256: createHash('sha256').update(prompt).digest('hex') } },
  };
  state = new State(config);
});

afterEach(() => {
  state.close();
  rmSync(folder, { recursive: true });
  vi.restoreAllMocks();
});

const spec = (runId = '2026-12-23T09:00:00Z'): JobSpec => loadJob(config, 'weekly', runId);

it('a timer rerun with the same run id posts once, so a retried trigger never duplicates a report', async () => {
  const { slack, postMessage } = client();
  const answer = model();
  expect(await job(config, state, answer, slack, spec(), signal)).toMatchObject({ status: 'delivered' });
  const reopened = new State(config);
  try {
    expect(await job(config, reopened, answer, slack, spec(), signal)).toMatchObject({ status: 'delivered' });
  } finally {
    reopened.close();
  }
  expect(answer).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(await job(config, state, answer, slack, spec('next-run'), signal)).toMatchObject({ status: 'delivered' });
  expect(postMessage).toHaveBeenCalledTimes(2);
});

it('posts the reply top-level, escaped, to the job channel, so a report never lands in a thread or pings anyone', async () => {
  const { slack, postMessage } = client();
  const answer = model();
  await job(config, state, answer, slack, spec(), signal);
  expect(answer).toHaveBeenCalledWith([{ role: 'user', content: prompt }], signal);
  expect(postMessage).toHaveBeenCalledWith({ channel: 'CREPORT', text: 'Weekly &lt;report&gt; &amp; notes.',
    mrkdwn: false, unfurl_links: false, unfurl_media: false });
});

describe('privacy gate', () => {
  it.each([
    ['a member outside config.users', ['UBOT', 'UREADER', 'USTRANGER']],
    ['a member list without this bot', ['UREADER']],
  ])('refuses a channel with %s before any model call, so private text never reaches them', async (_case, members) => {
    const { slack, postMessage } = client(members);
    const answer = model();
    expect(await job(config, state, answer, slack, spec(), signal))
      .toMatchObject({ status: 'failed', error: 'job_channel_not_private' });
    expect(answer).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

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

  it('reads every page of members, so a stranger on a later page is still refused', async () => {
    const pages = [['UBOT', 'UREADER'], ['USTRANGER']];
    const members = vi.fn(async ({ cursor }: { cursor?: string }) => {
      const index = cursor ? Number(cursor) : 0;
      return { members: pages[index] ?? [], response_metadata: { next_cursor: index + 1 < pages.length ? String(index + 1) : '' } };
    });
    const postMessage = vi.fn();
    const slack = jobSlack({ conversations: { members }, chat: { postMessage } });
    expect(await job(config, state, model(), slack, spec(), signal)).toMatchObject({ error: 'job_channel_not_private' });
    expect(members).toHaveBeenCalledTimes(2);
  });
});

describe('refuses at start, before any claim, Slack read or model call', () => {
  it.each([
    ['an unknown job name', () => loadJob(config, 'missing', 'run'), 'unknown_job'],
    ['a prototype key as job name', () => loadJob(config, 'constructor', 'run'), 'unknown_job'],
    ['a run id with a space', () => loadJob(config, 'weekly', 'bad id'), 'invalid_run_id'],
    ['an edited prompt still pinned to the old hash', () => {
      writeFileSync(join(folder, 'report.md'), 'Unpinned prompt.');
      return loadJob(config, 'weekly', 'run');
    }, 'prompt_pin_mismatch'],
  ])('%s', (_case, load, code) => {
    expect(load).toThrow(code);
  });

  it('a job whose channel is not in config.channels is an invalid config', () => {
    const path = join(folder, 'config.json');
    writeFileSync(path, JSON.stringify({ ...config, jobs: { weekly: { ...config.jobs!.weekly, channel: 'COTHER' } } }));
    expect(() => loadConfig(path)).toThrow('invalid_config');
  });
});

it('health does not count a job running in another process as a failed reply, so serve is not rolled back mid-run', () => {
  const runner = new State(config);
  try {
    expect(runner.claim({ event_id: 'job:weekly:run', kind: 'job' })).toBe(true);
    expect(state.outcomes()).toEqual({ delivered: 0, failed: 0 });
  } finally {
    runner.close();
  }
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

// The command's exit status is what the timer's OnFailure acts on.
it('the job command exits 1 and posts nothing when the router fails, and 0 once delivered or already delivered', async () => {
  let routerUp = false;
  const posts: string[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const json = (status: number, value: object) =>
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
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
    expect((await run('second')).code).toBe(0);
    const repeat = await run('second');
    expect(repeat.code).toBe(0);
    expect(repeat.output).toMatch(/"event":"claim_held"/);
    expect(posts).toHaveLength(1);
    expect([failed.output, repeat.output].join('')).not.toMatch(/weekly numbers|synthetic-/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60_000);
