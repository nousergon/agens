import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { RequestError } from '@agentclientprotocol/sdk';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { showAll } from '../src/act.js';
import { collect } from '../src/approve.js';
import type { CardClient } from '../src/approve.js';
import { forJob, loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { ModelError } from '../src/errors.js';
import { job, loadJob, returnRun, watchReturns } from '../src/job.js';
import type { JobSpec } from '../src/job.js';
import { proposalDir, Proposals } from '../src/proposal.js';
import type { Router } from '../src/router.js';
import { log } from '../src/runtime.js';
import { isAway, jobSlack, keepNotices } from '../src/slack.js';
import type { JobClient } from '../src/slack.js';
import { State } from '../src/state.js';
import { cli } from './child.js';

const prompt = 'Summarise the private weekly numbers.';
const historyNote = (last?: string) => "[Program note, not the person's words. "
  + (last ? `Last confirmed post for this job in this channel: ${last}.` : 'No confirmed prior post is recorded for this job in this channel.')
  + ' Post time records delivery and does not establish which source records an earlier run checked.]\n\n';
const firstPost = '1970-01-01T00:01:40.000Z';
const quietNote = '[If there is nothing to post, your whole reply must be the one word NOTHING. An empty reply counts as a failed run.]\n\n';
const reply = 'Weekly <report> & notes.';
const signal = new AbortController().signal;
const thread = '100.000001';
const cardTs = '100.000002';
const comment = { kind: 'github_issue_comment', repo: 'example/queue', number: 7, body: 'Work is stuck.' };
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
  const postMessage = vi.fn<CardClient['chat']['postMessage']>(async (args) => ({ ts: args.thread_ts ? cardTs : thread }));
  const web = { conversations: { members: membersCall }, chat: { postMessage, update: vi.fn() } } satisfies JobClient & CardClient;
  return { membersCall, postMessage, web, slack: jobSlack(web) };
}
const model = () => vi.fn(async () => ({ reply, served: 'example-served' }));

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-job-'));
  writeFileSync(join(folder, 'report.md'), prompt);
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CREPORT'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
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

function approvals() {
  config.approvals = { approvers: ['UREADER'], repos: [comment.repo], outbox_path: join(folder, 'proposals'),
    expire_minutes: 60, github_token_file: join(folder, 'absent-token'), github_api_url: 'https://api.github.com' };
}

function propose(dir: string) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'comment.json');
  writeFileSync(file, JSON.stringify(comment));
  return file;
}

function proposingJob() {
  approvals();
  config.bash = { workdir: folder } as Config['bash'];
  const scheduled = spec('proposal-run');
  const eventId = `job:${scheduled.name}:${scheduled.runId}`;
  const dir = proposalDir(config, eventId);
  const answer = vi.fn<Router>(async (turns, _signal, _site, id) => {
    expect(id).toBe(eventId);
    expect(turns).toEqual([{ role: 'user', content: expect.stringMatching(/^\[Program note[\s\S]+\]\n\nSummarise/) }]);
    expect(turns[0]?.content).toContain(dir);
    expect(turns[0]?.content).toContain(comment.kind);
    propose(dir);
    return { reply, served: 'example-served' };
  });
  const { slack, web, postMessage } = client();
  const store = new Proposals(config.state_path);
  const offer = vi.fn((event: Parameters<typeof collect>[3]) => collect(config, store, web, event));
  const run = (db = state) => job(config, db, answer, slack, spec(scheduled.runId), signal, offer);
  return { dir, eventId, run, store, postMessage, offer, answer };
}

it.each([false, true])('stores the sandbox proposal and replies under the job post (unattended: %s)', async (unattended) => {
  const { dir, run, store, postMessage, answer } = proposingJob();
  if (unattended) config.approvals!.unattended = { enabled: true, kinds: ['github_issue_comment'],
    max_per_hour: 1, tag: 'agent', attribution: 'agent text' };
  // Capture the stored proposals before the card makes them disappear from the missing-card list.
  const uncarded = vi.spyOn(store, 'uncarded');
  try {
    expect(await run()).toMatchObject({ status: 'delivered' });
    const rows = uncarded.mock.results[0]?.value;
    expect(rows).toHaveLength(1);
    expect(store.get(rows[0]!.id)).toMatchObject({ content: JSON.stringify(comment), thread, card_ts: cardTs,
      status: unattended ? 'approved' : 'pending', decided_by: unattended ? 'unattended' : null });
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage.mock.calls[0]?.[0]).not.toHaveProperty('thread_ts');
    expect(postMessage.mock.calls[1]?.[0]).toMatchObject({ channel: 'CREPORT', thread_ts: thread, blocks: expect.any(Array) });
    expect(existsSync(join(dir, 'comment.json'))).toBe(false);
    expect(await run()).toMatchObject({ status: 'delivered' });
    expect(answer).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledTimes(2);
  } finally {
    store.close();
  }
});

it('after restart only the exact job and channel see the latest Slack time, even when stored first', async () => {
  const { slack, postMessage } = client();
  postMessage.mockResolvedValueOnce({ ts: '200.000001' });
  await job(config, state, model(), slack, spec('a'), signal);
  await job(config, state, model(), slack, spec('z'), signal);
  state.close();
  state = new State(config);
  const answer = vi.fn<Router>(async () => ({ reply, served: 'example-served' }));
  await job(config, state, answer, slack, spec('next'), signal);
  await job(config, state, answer, slack, { ...spec('other'), name: 'week' }, signal);
  await job(config, state, answer, slack, { ...spec('moved'), channel: 'COTHER' }, signal);
  expect(answer.mock.calls.map(([turns]) => turns[0]!.content)).toEqual([
    historyNote('1970-01-01T00:03:20.000Z') + prompt, historyNote() + prompt, historyNote() + prompt,
  ]);
});

it('quiet, uncertain and malformed posts cannot displace the last confirmed delivery', async () => {
  const { slack, postMessage } = client();
  await job(config, state, model(), slack, spec('sent'), signal);
  const quiet = model().mockResolvedValueOnce({ reply: 'NOTHING', served: 'example-served' });
  await job(config, state, quiet, slack, { ...spec('quiet'), quiet: true }, signal);
  expect(postMessage).toHaveBeenCalledOnce();
  postMessage.mockRejectedValueOnce(platformError('missing_scope'));
  expect(await job(config, state, model(), slack, spec('uncertain'), signal)).toMatchObject({ status: 'delivery_unknown' });
  for (const bad of ['900.000001x', '900.0000001', '8640000000000.000001']) {
    const event_id = `job:weekly:${bad}`;
    state.claim({ event_id, kind: 'job' });
    state.save({ ...state.result(event_id)!, status: 'delivered' }, { channel: 'CREPORT', thread: bad });
  }
  const answer = model();
  await job(config, state, answer, slack, spec('next'), signal);
  expect(answer).toHaveBeenCalledWith([{ role: 'user', content: historyNote(firstPost) + prompt }],
    signal, ['job', 'weekly'], 'job:weekly:next', undefined);
});

it('excludes the current event and undelivered rows across UTC midnight', async () => {
  for (const [id, ts] of [['before', '86399.999999'], ['after', '86400.1'], ['pending', '99999.0']] as const) {
    const event_id = `job:weekly:${id}`;
    state.claim({ event_id, kind: 'job' });
    state.save({ ...state.result(event_id)!, status: id === 'pending' ? 'delivery_unknown' : 'delivered' },
      { channel: 'CREPORT', thread: ts });
  }
  expect(state.lastJobPost('weekly', 'CREPORT', 'job:weekly:after')).toBe('1970-01-01T23:59:59.999Z');
  expect(state.lastJobPost('weekly', 'CREPORT', 'job:weekly:next')).toBe('1970-01-02T00:00:00.100Z');
});

it('an unreadable post history fails preparation without exposing the database error', async () => {
  const { slack, postMessage } = client();
  const answer = model();
  const info = vi.spyOn(log, 'info');
  const db = new DatabaseSync(config.state_path);
  db.exec('DROP TABLE job_posts');
  db.close();
  const result = await job(config, state, answer, slack, spec(), signal);
  expect(state.result(result.event_id)).toMatchObject({ status: 'failed', error: 'job_channel_not_private' });
  expect(answer).not.toHaveBeenCalled();
  expect(postMessage).not.toHaveBeenCalled();
  expect(JSON.stringify(info.mock.calls)).not.toContain('job_posts');
});

it.each([true, false])('only quiet jobs get the instruction for ending without a post (quiet=%s)', async (quiet) => {
  const answer = model();
  const task = 'Look at the queue.';
  await job(config, state, answer, client().slack, { ...spec(), quiet, prompt: task }, signal);
  expect(answer).toHaveBeenCalledWith([{ role: 'user', content: historyNote() + (quiet ? quietNote : '') + task }],
    signal, ['job', 'weekly'], expect.any(String), undefined);
});

it('a quiet job with nothing to say stays out of the channel and still hands on its unattended write', async () => {
  const { dir, eventId, run, store, postMessage, answer } = proposingJob();
  config.jobs!.weekly!.quiet = true;
  config.approvals!.unattended = { enabled: true, kinds: ['github_issue_comment'], max_per_hour: 9, tag: 'agent', attribution: 'agent text' };
  answer.mockImplementation(async () => {
    propose(dir);
    writeFileSync(join(dir, 'pull.json'), JSON.stringify({ ...comment, kind: 'github_pr_comment' }));
    return { reply: 'NOTHING', served: 'example-served' };
  });
  try {
    expect(await run()).toMatchObject({ status: 'delivered' });
    expect(store.approved('act')).toMatchObject([{ kind: 'github_issue_comment', card_ts: '' }]);
    const [row] = store.approved('act');
    expect(store.claim(row!.id)).toBe(true);
    store.finish(row!.id, 'done', 'https://example.com/7', null);
    const slack = { chat: { postMessage, update: vi.fn() } };
    expect(await showAll(config, store, slack)).toBe(true);
    await collect(config, store, slack, { event_id: eventId, channel: 'CREPORT', thread: '' });
    expect(postMessage).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'pull.json'))).toBe(false);
  } finally {
    store.close();
  }
});

it.each(['rejected', 'missing timestamp', 'malformed timestamp'])('collects nothing when the job post is %s', async (failure) => {
  const { dir, run, store, postMessage, offer } = proposingJob();
  if (failure === 'rejected') postMessage.mockRejectedValueOnce(platformError('missing_scope'));
  else postMessage.mockResolvedValueOnce(failure === 'missing timestamp' ? {} : { ts: 'not-a-timestamp' });
  try {
    expect(await run()).toMatchObject({ status: 'delivery_unknown', error: 'delivery_unconfirmed' });
    expect(await run()).toMatchObject({ status: 'delivery_unknown' });
    expect(postMessage).toHaveBeenCalledOnce();
    expect(offer).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'comment.json'))).toBe(true);
  } finally {
    store.close();
  }
});

it('logs a failed intake without failing the delivered job, then a rerun collects without reposting', async () => {
  const { dir, eventId, run, store, postMessage } = proposingJob();
  const { outbox_path } = config.approvals!;
  const blocked = join(folder, 'blocked-outbox');
  writeFileSync(blocked, 'A file where a directory should be.');
  const error = vi.spyOn(log, 'error');
  const reopened = new State(config);
  try {
    // The model writes to the advertised directory; the reader then hits an unreadable directory.
    postMessage.mockImplementationOnce(async () => {
      config.approvals!.outbox_path = blocked;
      return { ts: thread };
    });
    expect(await run()).toMatchObject({ status: 'delivered' });
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'proposal_intake_failed', event_id: eventId,
      code: 'ENOTDIR' }));
    expect(JSON.stringify(error.mock.calls)).not.toContain(blocked);
    expect(existsSync(join(dir, 'comment.json'))).toBe(true);
    config.approvals!.outbox_path = outbox_path;
    // Routing changes must not redirect leftover files to another channel.
    config.jobs!.weekly!.channel = 'COTHER';
    expect(await run(reopened)).toMatchObject({ status: 'delivered' });
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'CREPORT', thread_ts: thread }));
    expect(existsSync(join(dir, 'comment.json'))).toBe(false);
  } finally {
    reopened.close();
    store.close();
  }
});

it('a rerun and serve cannot both post the same missing card', async () => {
  const { eventId, run, offer, store, postMessage } = proposingJob();
  const other = new Proposals(config.state_path);
  const competing = client();
  try {
    // Reject the card, not the top-level post.
    postMessage.mockResolvedValueOnce({ ts: thread }).mockRejectedValueOnce(platformError('missing_scope'));
    expect(await run()).toMatchObject({ status: 'delivered' });
    postMessage.mockImplementationOnce(async () => {
      await collect(config, other, competing.web, { event_id: eventId, channel: 'CREPORT', thread });
      return { ts: cardTs };
    });
    expect(await run()).toMatchObject({ status: 'delivered' });
    expect(offer).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(competing.postMessage).not.toHaveBeenCalled();
    expect(other.uncarded(Date.now())).toEqual([]);
  } finally {
    other.close();
    store.close();
  }
});

it('overlapping reruns send only one reply for the same refused proposal file', async () => {
  approvals();
  const scheduled = spec('refusal');
  const eventId = `job:${scheduled.name}:${scheduled.runId}`;
  const file = propose(proposalDir(config, eventId));
  writeFileSync(file, '{');
  const first = client();
  const second = client();
  const store = new Proposals(config.state_path);
  const other = new Proposals(config.state_path);
  const answer = model();
  const rerun = () => job(config, state, answer, second.slack, scheduled, signal, (event) => collect(config, other, second.web, event));
  first.postMessage.mockResolvedValueOnce({ ts: thread }).mockImplementationOnce(async () => {
    expect(await rerun()).toMatchObject({ status: 'delivered' });
    return { ts: cardTs };
  });
  try {
    expect(await job(config, state, answer, first.slack, scheduled, signal, (event) => collect(config, store, first.web, event)))
      .toMatchObject({ status: 'delivered' });
    expect(first.postMessage).toHaveBeenCalledTimes(2);
    expect(first.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Proposal refused: proposal_invalid', thread_ts: thread }));
    expect(second.postMessage).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  } finally {
    other.close();
    store.close();
  }
});

it('does not tell a job to propose when no kind is admitted or no collector is supplied', async () => {
  approvals();
  config.bash = { workdir: folder } as Config['bash'];
  const { slack } = client();
  const answer = vi.fn<Router>(async () => ({ reply, served: 'example-served' }));
  await job(config, state, answer, slack, spec('no-collector'), signal);
  delete config.approvals!.github_token_file;
  await job(config, state, answer, slack, spec('no-kinds'), signal, async () => {});
  expect(answer.mock.calls.map((args) => args[0])).toEqual([undefined, firstPost].map((last) => [{ role: 'user', content: historyNote(last) + prompt }]));
});

it('overlapping jobs share one notice until the selected model answers, even under a different serving ID', async () => {
  const { slack, postMessage } = client();
  const limited = vi.fn<Router>(async () => { throw new ModelError('model_limit', new Error(prompt), config.router.model); });
  const other = new State(config);
  try {
    const results = await Promise.all([state, other, state].map((db, i) => job(config, db, limited, slack, spec(String(i)), signal)));
    for (const result of results) expect(other.result(result.event_id)).toMatchObject({ status: 'waiting', error: 'model_limit' });
    await job(config, state, limited, slack, spec('0'), signal);
    expect(limited).toHaveBeenCalledTimes(3);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      channel: 'CREPORT', text: 'The job weekly waits: example-model is used up for now. It goes on by itself, you don\'t need to do anything.' }));
    await job(config, other, model(), slack, spec('good'), signal);
    await job(config, state, limited, slack, spec('again'), signal);
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage.mock.calls[2]).toEqual(postMessage.mock.calls[0]);
  } finally {
    other.close();
  }
});

it('a rejected wait notice survives for serve and a different reason gets its own notice', async () => {
  const { slack, postMessage, web } = client();
  postMessage.mockRejectedValueOnce(platformError('ratelimited'));
  for (const reason of ['model_credit', 'model_down'] as const) {
    const answer = async () => { throw new ModelError(reason, undefined, config.router.model); };
    expect(await job(config, state, answer, slack, spec(reason), signal)).toMatchObject({ status: 'waiting', error: reason });
    await keepNotices(config, web)();
  }
  expect(postMessage.mock.calls.map(([args]) => args.text)).toEqual([
    'The job weekly waits: example-model is out of credit. Top it up, or pick another model in my Home tab.',
    'The job weekly waits: example-model is out of credit. Top it up, or pick another model in my Home tab.',
    'The job weekly waits: example-model is not reachable. It tries again by itself.',
  ]);
});

it('a wait notice gives a known reset time and names the subscription behind a plan model', async () => {
  const { slack, postMessage } = client();
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:00Z'));
  const limited = async () => { throw new ModelError('model_limit',
    new RequestError(-32003, 'private', { resetsAt: '2027-01-01T00:01:00Z' }), 'example-plan'); };
  await job(config, state, limited, slack, spec('reset'), signal);
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    text: 'The job weekly waits: the subscription behind example-plan is used up until '
      + '<!date^1798761660^{date_short} {time}|Fri, 01 Jan 2027 00:01:00 GMT>. '
      + 'It goes on by itself, you don\'t need to do anything.' }));
  const past = async () => { throw new ModelError('model_limit',
    new RequestError(-32003, 'private', { resetsAt: '2026-12-31T23:59:00Z' }), 'example-model'); };
  await job(config, state, past, slack, spec('past'), signal);
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    text: 'The job weekly waits: example-model is used up for now. '
      + 'It goes on by itself, you don\'t need to do anything.' }));
  const unreadable = new ModelError('model_limit', undefined, 'example-unreadable');
  Object.defineProperty(unreadable, 'resetsAt', { value: Number.NaN });
  await job(config, state, async () => { throw unreadable; }, slack, spec('bad'), signal);
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    text: 'The job weekly waits: example-unreadable is used up for now. '
      + 'It goes on by itself, you don\'t need to do anything.' }));
});

it('an unconfirmed notice cannot hide another wait or announce a recovered model', async () => {
  const { slack, postMessage, web } = client();
  postMessage.mockRejectedValueOnce(platformError('ratelimited')).mockResolvedValueOnce({});
  for (const reason of ['model_limit', 'model_credit'] as const) {
    const answer = async () => { throw new ModelError(reason, undefined, config.router.model); };
    await job(config, state, answer, slack, spec(reason), signal);
  }
  expect(postMessage.mock.calls.at(-1)?.[0].text).toContain('out of credit');
  postMessage.mockResolvedValueOnce({ ts: 'bad' });
  await keepNotices(config, web)();
  expect(state.pendingNotices()).toEqual(['job:weekly:model_limit']);
  await job(config, state, model(), slack, spec('recovered'), signal);
  await keepNotices(config, web)();
  expect(postMessage).toHaveBeenCalledTimes(5);
  expect(state.pendingNotices()).toEqual([]);
});

it('the first run reports no history and a timer rerun with the same run id posts only once', async () => {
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
  expect(answer).toHaveBeenCalledExactlyOnceWith([{ role: 'user', content: historyNote() + prompt }],
    signal, ['job', 'weekly'], expect.any(String), undefined);
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(await job(config, state, answer, slack, spec('next-run'), signal)).toMatchObject({ status: 'delivered' });
  expect(postMessage).toHaveBeenCalledTimes(2);
});

it('the job command exits 1 without posting or leaking the prompt or credentials until a same-id retry posts once', async () => {
  // The command's exit status is what the timer's OnFailure acts on.
  approvals();
  let routerUp = false;
  const posts: URLSearchParams[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const json = (status: number, value: object) =>
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (request.url === '/api/conversations.members') return json(200, { ok: true, members: ['UBOT', 'UREADER'] });
      if (request.url === '/api/chat.postMessage') {
        posts.push(new URLSearchParams(body));
        return json(200, { ok: true, ts: posts.length === 1 ? thread : cardTs });
      }
      if (request.url === '/v1/chat/completions' && routerUp) {
        propose(proposalDir(config, 'job:weekly:first'));
        return json(200, { model: 'example-served', choices: [{ message: { role: 'assistant', content: reply } }] });
      }
      return json(401, { error: { message: 'wrong key' } });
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
      '--run-id', id, '--returned'], { EXAMPLE_KEY: 'synthetic-router-key', EXAMPLE_BOT_TOKEN: 'synthetic-bot-token' });
    const failed = await run('first');
    expect(failed.code).toBe(1);
    expect(failed.output).toContain('"error":"model_setup"');
    expect(posts).toEqual([]);
    routerUp = true;
    // A retry with the same run id after a failure before any send still posts, once.
    expect((await run('first')).code).toBe(0);
    const repeat = await run('first');
    expect(repeat.code).toBe(0);
    expect(repeat.output).toMatch(/"event":"claim_held"/);
    expect(posts).toHaveLength(2);
    expect(posts[0]?.get('text')).toBe('Weekly &lt;report&gt; &amp; notes.');
    expect(posts[0]?.has('thread_ts')).toBe(false);
    expect(posts[1]?.get('channel')).toBe('CREPORT');
    expect(posts[1]?.get('thread_ts')).toBe(thread);
    expect(JSON.parse(posts[1]!.get('blocks')!)).toEqual(expect.any(Array));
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
  expect(answer).toHaveBeenCalledWith([{ role: 'user', content: historyNote() + prompt }], signal, ['job', 'weekly'], 'job:weekly:2026-12-23T09:00:00Z', undefined);
  expect(postMessage).toHaveBeenCalledWith({ channel: 'CREPORT', text: 'Weekly &lt;report&gt; &amp; notes.',
    mrkdwn: false, unfurl_links: false, unfurl_media: false });
});

describe('a job for the return of a person', () => {
  const minute = 60_000;
  let getPresence: Mock<() => Promise<{ presence?: string }>>;
  let start: Mock<(name: string, runId: string) => Promise<void>>;
  const look = (minutes: number, presence: string) => {
    vi.setSystemTime(minutes * minute);
    getPresence.mockResolvedValue({ presence });
    return watchReturns(config, state, isAway({ users: { getPresence } }), start);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    Object.assign(config.jobs!.weekly!, { quiet: true, on_return: 'UREADER' });
    getPresence = vi.fn();
    start = vi.fn(async () => {});
  });
  afterEach(() => { vi.useRealTimers(); });

  it('an update meets a person while they work, after a short break, twice, or not at all', async () => {
    await look(0, 'active');
    await look(1, 'away');
    await look(30, 'active');
    expect(start).not.toHaveBeenCalled();
    await look(40, 'away');
    await look(60, 'away');
    // Two serving processes see the same return.
    await Promise.all([look(70, 'active'), look(70, 'active')]);
    await look(71, 'active');
    expect(start.mock.calls).toEqual([['weekly', 'return-1970-01-01T01:10:00.000Z']]);
  });

  it('a failed look or a failed run ends an absence early, the looks that follow or the run of another job', async () => {
    const error = vi.spyOn(log, 'error').mockReturnValue(undefined);
    await look(0, 'away');
    getPresence.mockRejectedValueOnce(platformError('missing_scope'));
    await look(20, 'active');
    await look(25, 'unheard-of');
    config.jobs!.daily = config.jobs!.weekly!;
    start.mockRejectedValueOnce(new Error('down'));
    await look(30, 'active');
    expect(start.mock.calls.map(([name]) => name)).toEqual(['weekly', 'daily']);
    expect(error.mock.calls.map(([line]) => line)).toEqual([
      expect.objectContaining({ event: 'return_failed', error: 'slack_presence_failed', platform: 'missing_scope' }),
      expect.objectContaining({ event: 'return_failed', error: 'slack_presence_failed' }), expect.objectContaining({ event: 'return_failed' })]);
    await look(31, 'away');
    await look(61, 'active');
    expect(start).toHaveBeenCalledTimes(4);
  });

  it('a scheduled run posts while nobody is there, or the run for the return posts nothing', async () => {
    const { slack, postMessage } = client();
    const answer = vi.fn<Router>(async () => ({ reply, served: 'example-served' }));
    expect(await job(config, state, answer, slack, spec(), signal)).toMatchObject({ status: 'delivered' });
    expect(postMessage).not.toHaveBeenCalled();
    await job(config, state, answer, slack, loadJob(config, 'weekly', 'return-1', true), signal);
    expect(postMessage).toHaveBeenCalledOnce();
    const [scheduled, returned] = answer.mock.calls.map(([turns]) => turns[0]!.content);
    expect(scheduled).not.toContain('Then reply NOTHING');
    expect(scheduled!.split(quietNote)).toEqual([expect.stringContaining('Nobody gets your reply'), prompt]);
    expect(returned!.split(quietNote)).toEqual([expect.stringContaining('just back'), prompt]);
  });

  it.each(['a wait', 'cards'])('a scheduled run reaches the channel with %s while nobody is there', async (what) => {
    const { dir, run, store, postMessage, answer } = proposingJob();
    Object.assign(config.jobs!.weekly!, { quiet: true, on_return: 'UREADER' });
    config.approvals!.unattended = { enabled: true, kinds: ['github_issue_comment'], max_per_hour: 1, tag: 'agent', attribution: 'agent text' };
    answer.mockImplementation(async () => {
      if (what === 'a wait') throw new ModelError('model_down', undefined, config.router.model);
      propose(dir);
      writeFileSync(join(dir, 'over.json'), JSON.stringify({ ...comment, number: 8 }));
      writeFileSync(join(dir, 'tap.json'), JSON.stringify({ ...comment, kind: 'github_pr_comment' }));
      writeFileSync(join(dir, 'wrong.json'), '{}');
      return { reply, served: 'example-served' };
    });
    try {
      expect(await run()).toMatchObject({ status: what === 'a wait' ? 'waiting' : 'delivered' });
      expect(state.pendingNotices()).toEqual([]);
      expect(store.uncarded(Date.now())).toEqual([]);
      expect(store.approved('act')).toHaveLength(what === 'a wait' ? 0 : 1);
      expect(postMessage).not.toHaveBeenCalled();
    } finally {
      store.close();
    }
  });

  it('a return starts another command than the one for its job, or a failed run passes for a good one', async () => {
    const program = join(folder, 'program.mjs');
    const seen = join(folder, 'seen.json');
    writeFileSync(program, `import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2))); process.exit(process.argv.includes('bad') ? 1 : 0);`);
    const run = returnRun([program], 'config.json');
    await run('weekly', 'return-1');
    expect(JSON.parse(readFileSync(seen, 'utf8'))).toEqual(['job', '--config', 'config.json', '--job', 'weekly', '--run-id', 'return-1', '--returned']);
    await expect(run('bad', 'return-1')).rejects.toThrow('job_failed');
  });

  it('a long run keeps another job or another person waiting', async () => {
    config.users = ['UREADER', 'UOTHER'];
    config.jobs!.other = { ...config.jobs!.weekly!, on_return: 'UOTHER' };
    start.mockImplementation(() => new Promise(() => {}));
    await look(0, 'away');
    await look(30, 'active');
    expect(start.mock.calls.map(([name]) => name)).toEqual(['weekly', 'other']);
  });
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
