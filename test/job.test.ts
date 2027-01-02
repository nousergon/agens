import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { RequestError } from '@agentclientprotocol/sdk';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showAll } from '../src/act.js';
import { collect } from '../src/approve.js';
import type { CardClient } from '../src/approve.js';
import { forJob, loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { ModelError } from '../src/errors.js';
import { job, keepHeld, loadJob, sendHeld } from '../src/job.js';
import type { JobSpec } from '../src/job.js';
import { proposalDir, Proposals } from '../src/proposal.js';
import type { Router } from '../src/router.js';
import { log } from '../src/runtime.js';
import { jobSlack, keepNotices } from '../src/slack.js';
import type { JobClient } from '../src/slack.js';
import { State } from '../src/state.js';
import { cli } from './child.js';

const prompt = 'Summarise the private weekly numbers.';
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
  const getPresence = vi.fn(async (): Promise<{ presence?: string }> => ({ presence: 'active' }));
  const web = { conversations: { members: membersCall }, chat: { postMessage, update: vi.fn() }, users: { getPresence } } satisfies JobClient & CardClient;
  return { membersCall, postMessage, getPresence, web, slack: jobSlack(web) };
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
  expect(answer.mock.calls.map((args) => args[0])).toEqual(Array.from({ length: 2 }, () => [{ role: 'user', content: prompt }]));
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

describe('a job that waits for its reader', () => {
  const minute = 60_000;
  const at = (minutes: number) => vi.setSystemTime(minutes * minute);
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('a person gets a post for each run, one while they work, an old one, none at all, or the same one twice', async () => {
    const { slack, postMessage, getPresence, membersCall } = client();
    config.jobs!.weekly!.waits_for = 'UREADER';
    config.jobs!.weekly!.quiet = true;
    const asked: string[] = [];
    const say = (id: string, text: string) => job(config, state, async ([turn]) => {
      asked.push(turn!.content);
      return { reply: text, served: 'example-served' };
    }, slack, spec(id), signal);
    const posted = () => postMessage.mock.calls.map(([args]) => args.text);
    const look = (minutes: number, presence: string) => {
      at(minutes);
      getPresence.mockResolvedValue({ presence });
      return sendHeld(config, state, slack);
    };

    await look(100, 'active');
    await say('1', 'One thing.');
    await look(101, 'active');
    await look(102, 'away');
    await look(131, 'active');  // A break of 29 minutes is no absence.
    await look(140, 'away');
    expect(await say('2', 'One thing and another.')).toMatchObject({ status: 'delivered' });
    await say('3', 'NOTHING');
    await look(169, 'away');
    expect(posted()).toEqual([]);
    expect(asked[0]).toBe(prompt);
    expect(asked[1]).toContain('\n\nOne thing.\n\n');
    expect(asked[2]).toContain('\n\nOne thing and another.\n\n');

    postMessage.mockRejectedValueOnce(Object.assign(new Error('later'), { code: 'slack_webapi_rate_limited_error' }));
    await look(170, 'active');
    await look(171, 'active');
    await look(172, 'active');
    expect(posted()).toEqual(Array(2).fill('One thing and another.'));
    await say('4', 'While they work.');
    await look(173, 'active');
    // It writes anew while the program looks who is in the channel: only the new post is right, and it waits for the next return.
    await look(174, 'away');
    membersCall.mockImplementationOnce(async () => {
      state.holdPost({ ...state.heldPosts()[0]!, text: 'Newer.', began: 205 * minute });
      return { members: ['UBOT', 'UREADER'], response_metadata: { next_cursor: '' } };
    });
    await look(204, 'active');
    await look(206, 'active');
    expect(posted()).toHaveLength(2);
    // A run that began earlier and ends later doesn't put its old text over it.
    at(150);
    await say('5', 'Older.');
    // Two serving processes look at the same moment. Then the setting is gone, and nothing is kept back.
    await look(207, 'away');
    at(240);
    await Promise.all([look(240, 'active'), look(240, 'active')]);
    expect(posted().slice(2)).toEqual(['Newer.']);
    // The run that began last has the last word, also once its post is out.
    at(151);
    await say('6', 'Older.');
    await look(241, 'active');
    expect(posted()).toHaveLength(3);
    // They come back while the next run has the waiting post: they get only what that run writes. Slack doesn't confirm it, so it may have it.
    at(250);
    await say('7', 'Waits.');
    await look(260, 'away');
    at(300);
    await job(config, state, async () => {
      await look(301, 'active');
      return { reply: 'All of it.', served: 'example-served' };
    }, slack, spec('8'), signal);
    postMessage.mockRejectedValueOnce(new Error('timeout'));
    await look(302, 'active');
    await look(303, 'active');
    expect(posted().slice(3)).toEqual(['All of it.']);
    // A failed run puts back what it took. The setting is gone then, and nothing is kept back.
    at(310);
    await say('9', 'Last.');
    at(311);
    await job(config, state, async () => { throw new Error('down'); }, slack, spec('10'), signal);
    // A killed run never ends its loan, so it ends by itself.
    expect(state.lendHeld(state.heldPosts()[0]!, 320 * minute)).toBe(true);
    delete config.jobs!.weekly!.waits_for;
    await look(319, 'active');
    expect(posted()).toHaveLength(4);
    await look(320, 'active');
    expect(posted().slice(4)).toEqual(['Last.']);
    expect(state.heldPosts()).toEqual([]);
  });

  it('a look that another one has overtaken loses a return or makes one up', () => {
    const active = (asked: number) => state.seePresence('UREADER', asked, (before) => ({ ...before, read_at: asked, back_at: asked }));
    expect(active(5)).toMatchObject({ back_at: 5 });
    expect(active(3)).toMatchObject({ read_at: 5, back_at: 5 });
  });

  it('a database that fails once stops the serving process or the looks that follow', async () => {
    vi.useFakeTimers();
    const error = vi.spyOn(log, 'error').mockReturnValue(undefined);
    const posts = vi.spyOn(state, 'heldPosts').mockImplementationOnce(() => { throw new Error('locked'); });
    keepHeld(config, state, client().slack);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'held_pass_failed' }));
    expect(posts).toHaveBeenCalledTimes(2);
    vi.clearAllTimers();
  });

  it.each(['teammates', 'users'] as const)('a waiting post reaches or is read by somebody who may join only since %s changed', async (setting) => {
    const { slack, postMessage } = client();
    const weekly = config.jobs!.weekly!;
    weekly.waits_for = 'UREADER';
    at(100);
    await job(config, state, model(), slack, spec(), signal);
    at(101);
    const people: { teammates?: string[] | undefined; users?: string[] | undefined } = setting === 'users' ? config : weekly;
    const before = people[setting];
    people[setting] = [...before ?? [], 'UNEW'];
    const later = model();
    await job(config, state, later, slack, spec('2'), signal);
    expect(JSON.stringify(later.mock.calls)).not.toContain(reply);
    people[setting] = before ?? [];
    delete weekly.waits_for;
    await sendHeld(config, state, slack);
    expect(postMessage).not.toHaveBeenCalled();
    expect(state.heldPosts()).toEqual([]);
  });

  it('a post waits for ever because Slack does not say who is there, or reaches a channel that somebody joined meanwhile', async () => {
    const warn = vi.spyOn(log, 'warn');
    const { slack, postMessage, getPresence, membersCall } = client();
    config.jobs!.weekly!.waits_for = 'UREADER';
    at(100);
    await job(config, state, model(), slack, spec(), signal);
    await sendHeld(config, state, slack);
    getPresence.mockRejectedValueOnce(platformError('missing_scope')).mockResolvedValue({});
    at(159);
    await sendHeld(config, state, slack);
    membersCall.mockResolvedValueOnce({ members: ['UBOT', 'UREADER', 'USTRANGER'], response_metadata: { next_cursor: '' } });
    at(160);
    await sendHeld(config, state, slack);
    expect(postMessage).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(([line]) => line)).toEqual([expect.objectContaining({ event: 'presence_unread', platform: 'missing_scope' }),
      expect.objectContaining({ event: 'presence_unread' }), expect.objectContaining({ event: 'held_unsent', error: 'job_channel_not_private' })]);
    at(161);
    await sendHeld(config, state, slack);
    expect(postMessage).toHaveBeenCalledOnce();
  });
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
      '--run-id', id], { EXAMPLE_KEY: 'synthetic-router-key', EXAMPLE_BOT_TOKEN: 'synthetic-bot-token' });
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
  expect(answer).toHaveBeenCalledWith([{ role: 'user', content: prompt }], signal, ['job', 'weekly'], 'job:weekly:2026-12-23T09:00:00Z', undefined);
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
      const slack = jobSlack({ ...client().web, conversations: { members }, chat: { postMessage } });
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
