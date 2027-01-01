import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '../src/act.js';
import { loadRole } from '../src/config.js';
import { admit } from '../src/events.js';
import type { Config } from '../src/config.js';
import { Health } from '../src/health.js';
import { FixedError, ModelError } from '../src/errors.js';
import { Catalog } from '../src/catalog.js';
import { publishWrite } from '../src/lead-files.js';
import { parse, proposalDir, Proposals } from '../src/proposal.js';
import type { GitHubAction } from '../src/proposal.js';
import { log, NOTICES, Runtime } from '../src/runtime.js';
import { threadHistory } from '../src/slack.js';
import { State } from '../src/state.js';

let folder: string;
let config: Config;
let state: State;
const envelope = {
  event_id: 'example-event', team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE',
  event: { type: 'message', channel: 'DREADER', channel_type: 'im', user: 'UREADER',
    ts: '123.456789', thread_ts: '120.456789', text: 'Hello' },
};
const signal = new AbortController().signal;
const none = async () => [];
const ACK = 'Got it. I am working on it and will reply here.';
const texts = (send: { mock: { calls: unknown[][] } }) => send.mock.calls.map((call) => call[1]);
const model = () => vi.fn(async () => ({ reply: 'Hello back.', served: 'example-served' }));

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-test-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
  };
  state = new State(config);
});

afterEach(() => {
  state.close();
  rmSync(folder, { recursive: true });
});

describe('Slack admission', () => {
  it.each([
    ['another workspace', { ...envelope, team_id: 'TOTHER' }],
    ['another app', { ...envelope, api_app_id: 'AOTHER' }],
    ['a group DM', { ...envelope, event: { ...envelope.event, channel_type: 'mpim' } }],
  ])('declines %s before calling the router', async (_reason, payload) => {
    const answer = model();
    const send = vi.fn();
    const runtime = new Runtime(config, state, answer, send, none, undefined, true);
    expect(await runtime.receive(payload, signal)).toBeUndefined();
    expect(answer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

it('a state file created for one app is refused when opened with another, and still opens with its own', () => {
  expect(() => new State({ ...config, app: 'AOTHER' })).toThrow('state_identity_mismatch');
  const reopened = new State(config);
  try {
    expect(reopened.orphans()).toEqual([]);
  } finally {
    reopened.close();
  }
});

describe('thread history', () => {
  const caps = { max_messages: 20, max_chars: 10_000 };
  const earlier = [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Earlier reply' }] as const;

  it('a top-level mention starts a thread without a history read, while a threaded reply reaches the model after the earlier turns', async () => {
    config.thread_history = caps;
    const answer = model();
    const history = vi.fn(async () => [...earlier]);
    const result = await new Runtime(config, state, answer, vi.fn(), history, undefined, true)
      .receive({ ...envelope, event: { ...envelope.event, thread_ts: undefined, type: 'app_mention', channel: 'CEXAMPLE', text: '<@UBOT> Hello' } }, signal);
    expect(history).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledWith([{ role: 'user', content: 'Hello' }], expect.any(AbortSignal), ['reply', '123.456789'], 'example-event', 'UREADER');
    expect(result).toMatchObject({ status: 'delivered' });

    const threadState = new State({ ...config, state_path: join(folder, 'thread.db') });
    try {
      const threadAnswer = model();
      const threadHistory = vi.fn(async () => [...earlier]);
      await new Runtime(config, threadState, threadAnswer, vi.fn(), threadHistory, undefined, true).receive(envelope, signal);
      expect(threadHistory).toHaveBeenCalledWith(expect.objectContaining({ thread: '120.456789', ts: '123.456789',
        threaded: true }), expect.any(AbortSignal));
      expect(threadAnswer).toHaveBeenCalledWith([...earlier, { role: 'user', content: 'Hello' }], expect.any(AbortSignal),
        ['reply', '120.456789'], 'example-event', 'UREADER');
    } finally {
      threadState.close();
    }
  });

  it('an unreadable thread fails closed, and the person is told so instead of hearing nothing', async () => {
    config.thread_history = caps;
    const answer = model();
    const send = vi.fn();
    const info = vi.spyOn(log, 'info');
    try {
      const history = vi.fn(async () => { throw new FixedError('slack_history_failed'); });
      expect(await new Runtime(config, state, answer, send, history, undefined, true).receive(envelope, signal))
        .toMatchObject({ status: 'failed', error: 'thread_history_failed' });
      expect(answer).not.toHaveBeenCalled();
      expect(texts(send)).toEqual([ACK, NOTICES.history]);
      expect(info).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'reply_finished',
        error: 'thread_history_failed', cause: { error: 'slack_history_failed' } }));
    } finally {
      info.mockRestore();
    }
  });

  it('a deadline during the history read ends the event unfinished without calling the model', async () => {
    config.thread_history = caps;
    const cancel = new AbortController();
    const answer = model();
    const history = vi.fn(async () => { cancel.abort(); return [...earlier]; });
    expect(await new Runtime(config, state, answer, vi.fn(), history, undefined, true).receive(envelope, cancel.signal))
      .toMatchObject({ status: 'unfinished', error: 'deadline' });
    expect(answer).not.toHaveBeenCalled();
  });
});

it('never repeats a send across connections, concurrently or after an uncertain delivery', async () => {
  const answer = model();
  const send = vi.fn(async (_event: unknown, text: string) => { if (text !== ACK) throw new Error('connection lost'); });
  const reopened = new State(config);
  try {
    await Promise.all([new Runtime(config, state, answer, send, none, undefined, true).receive(envelope, signal),
      new Runtime(config, reopened, answer, send, none, undefined, true).receive(envelope, signal)]);
    expect(await new Runtime(config, reopened, answer, send, none, undefined, true).receive(envelope, signal))
      .toMatchObject({ status: 'delivery_unknown', error: 'delivery_unconfirmed' });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(texts(send)).toEqual([ACK, 'Hello back.']);
  } finally {
    reopened.close();
  }
});

it('records an unknown serving model as a failure and sends a notice, never the unverified reply', async () => {
  const send = vi.fn();
  const runtime = new Runtime(config, state, async () => ({ reply: 'Hello', served: null }), send, none, undefined, true);
  expect(await runtime.receive(envelope, signal)).toMatchObject({ status: 'failed', error: 'incomplete_router_response' });
  expect(texts(send)).toEqual([ACK, 'example-model gave an empty or unusable answer.']);
});

it('a stop ends a running request with the restart notice, and tells a request that arrives during the stop', async () => {
  const send = vi.fn();
  let started = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  const answer = vi.fn(async (_turns: unknown, inner: AbortSignal) => {
    started();
    await new Promise((_resolve, reject) => { inner.addEventListener('abort', () => reject(new Error('aborted'))); });
    return { reply: 'late', served: 'x' };
  });
  const runtime = new Runtime(config, state, answer, send, none, undefined, true);
  const result = runtime.receive(envelope, signal);
  await running;
  await runtime.stop();
  expect(await result).toMatchObject({ status: 'unfinished', error: 'deadline' });
  expect(texts(send)).toEqual([ACK, NOTICES.restart]);
  // A request arriving while the process stops is told so, not dropped.
  expect(await runtime.receive({ ...envelope, event_id: 'after-stop' }, signal)).toBeUndefined();
  expect(texts(send).at(-1)).toBe(NOTICES.restart);
});

it('working_agent_posts_a_message', async () => {
  const react = vi.fn(async () => true);
  const send = vi.fn();
  const answer = model();
  const runtime = new Runtime(config, state, answer, send, none, undefined, true, react);
  await Promise.all([runtime.receive(envelope, signal), runtime.receive(envelope, signal)]);
  expect(react.mock.calls).toEqual([['add', 'DREADER', '123.456789'], ['remove', 'DREADER', '123.456789']]);
  expect(texts(send)).toEqual(['Hello back.']);
  expect(react.mock.invocationCallOrder[0]).toBeLessThan(answer.mock.invocationCallOrder[0]!);
  expect(react.mock.invocationCallOrder[1]).toBeGreaterThan(send.mock.invocationCallOrder[0]!);
});

it('a slow reaction cannot delay the answer or arrive after cleanup', async () => {
  const added = Promise.withResolvers<boolean>();
  const react = vi.fn(async (method: string) => method === 'add' ? added.promise : true);
  const send = vi.fn();
  const runtime = new Runtime(config, state, model(), send, none, undefined, true, react);
  const task = runtime.receive(envelope, signal);
  await vi.waitFor(() => expect(texts(send)).toEqual(['Hello back.']));
  await runtime.recover();
  expect(react).toHaveBeenCalledTimes(1);
  added.resolve(true);
  await task;
  expect(react).toHaveBeenLastCalledWith('remove', 'DREADER', '123.456789');
});

it('sign_outlives_its_work', async () => {
  const react = vi.fn(async () => true);
  const send = vi.fn();
  const stop = new AbortController();
  const runtime = new Runtime(config, state, async () => { throw new Error('model'); }, send, none, undefined, true, react);
  await runtime.receive(envelope, signal);
  const timed = runtime.receive({ ...envelope, event_id: 'late' }, stop.signal);
  stop.abort();
  await timed;
  state.hold('killed', 'DREADER', '120.456789');
  state.trackReaction('killed', '125.000001');
  const reopened = new State(config);
  try {
    const restarted = new Runtime(config, reopened, model(), send, none, undefined, true, react);
    await Promise.all([restarted.recover(), restarted.recover()]);
  } finally {
    reopened.close();
  }
  expect(texts(send)).toEqual([NOTICES.model, NOTICES.deadline, NOTICES.unfinished]);
  expect(react.mock.calls).toEqual([
    ['add', 'DREADER', '123.456789'], ['remove', 'DREADER', '123.456789'],
    ['add', 'DREADER', '123.456789'], ['remove', 'DREADER', '123.456789'],
    ['remove', 'DREADER', '125.000001'],
  ]);
  for (const [i, index] of [1, 3, 4].entries()) {
    expect(react.mock.invocationCallOrder[index]).toBeGreaterThan(send.mock.invocationCallOrder[i]!);
  }
});

it.each(['reply', 'notice'])('a failed %s keeps the reaction until recovery posts the notice', async (post) => {
  const send = vi.fn().mockRejectedValueOnce(new Error('slack'));
  const react = vi.fn(async () => true);
  const answer = model();
  if (post === 'notice') answer.mockRejectedValueOnce(new Error('model'));
  const runtime = new Runtime(config, state, answer, send, none, undefined, true, react);
  await runtime.receive(envelope, signal);
  expect(react).toHaveBeenCalledTimes(1);
  await runtime.recover();
  expect(texts(send)).toEqual([post === 'reply' ? 'Hello back.' : NOTICES.model, NOTICES.unfinished]);
  expect(react).toHaveBeenLastCalledWith('remove', 'DREADER', '123.456789');
  expect(react.mock.invocationCallOrder[1]).toBeGreaterThan(send.mock.invocationCallOrder[1]!);
  expect(state.orphans()).toEqual([]);
});

it('a refused removal retries after restart without repeating the failure notice', async () => {
  const send = vi.fn();
  const react = vi.fn(async (method: string) => method === 'add');
  const runtime = new Runtime(config, state, async () => { throw new Error('model'); }, send, none, undefined, true, react);
  await runtime.receive(envelope, signal);
  const reopened = new State(config);
  try {
    react.mockResolvedValue(true);
    await new Runtime(config, reopened, model(), send, none, undefined, true, react).recover();
    expect(texts(send)).toEqual([NOTICES.model]);
    expect(react.mock.calls.map(([method]) => method)).toEqual(['add', 'remove', 'remove']);
    expect(reopened.orphans()).toEqual([]);
  } finally {
    reopened.close();
  }
});

it('a held request is answered later, once, only after its notice is sent; a delivered or day-old one is let go', async () => {
  // A process killed mid-request leaves its row, and a failed send keeps it for the next try.
  state.hold('killed', 'DREADER', '120.456789', 0);
  const down = vi.fn(async () => { throw new Error('slack'); });
  await new Runtime(config, state, model(), down, none, undefined, true).recover(1);
  expect(state.orphans().map((row) => row.event_id)).toEqual(['killed']);
  const next = vi.fn();
  await new Runtime(config, state, model(), next, none, undefined, true).recover(2);
  await new Runtime(config, state, model(), next, none, undefined, true).recover(3);
  expect(next).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: 'DREADER', thread: '120.456789' }),
    NOTICES.unfinished);
  // Killed after its reply was delivered: no notice. Held over a day: dropped with a log line, no notice.
  state.claim({ event_id: 'replied', kind: 'dm' });
  state.save({ event_id: 'replied', kind: 'dm', status: 'delivered', reply: 'x', seconds: 1, served: 'm', error: null });
  state.done('replied');
  state.hold('replied', 'DREADER', '1.0', 0);
  state.hold('old', 'DREADER', '2.0', 0);
  await new Runtime(config, state, model(), next, none, undefined, true).recover(86_400_001);
  expect(next).toHaveBeenCalledTimes(1);
  expect(state.orphans()).toEqual([]);
});

it('rejects a role edit when the configured SHA-256 still pins the old content', () => {
  writeFileSync(config.context_path, 'Use short replies.');
  config.context_sha256 = createHash('sha256').update('Use short replies.').digest('hex');
  expect(loadRole(config)).toBe('Use short replies.');
  writeFileSync(config.context_path, 'Unpinned role.');
  expect(() => loadRole(config)).toThrow('role_pin_mismatch');
});

it('health counts refused, undelivered and timed-out replies so a supervisor can roll back', async () => {
  const failing = vi.fn(async () => { throw new Error('down'); });
  const next = (id: string) => ({ ...envelope, event_id: id });
  await new Runtime(config, state, failing, vi.fn(), none, undefined, true).receive(envelope, signal);
  const late = new AbortController();
  const send = vi.fn();
  const result = await new Runtime(config, state, async () => { late.abort(); return { reply: 'Hi', served: 'x' }; }, send, none, undefined, true)
    .receive(next('late'), late.signal);
  expect(result).toMatchObject({ status: 'unfinished', error: 'deadline' });
  expect(texts(send)).toEqual([ACK, NOTICES.deadline]);
  expect(state.orphans()).toEqual([]);
  await new Runtime(config, state, model(), vi.fn(async () => { throw new Error('slack'); }), none, undefined, true).receive(next('undelivered'), signal);
  state.claim(admit(config, next('in-flight'))!);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const sending = new Runtime(config, state, model(), vi.fn(async (_event: unknown, text: string) => {
    if (text !== ACK) await held;
  }), none, undefined, true).receive(next('sending'), signal);
  await vi.waitFor(() => expect(state.result('sending')?.error).toBe('send_pending'));
  const path = join(folder, 'health.json');
  const probe = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('down'));
  const health = new Health(path, config, state, new Catalog(probe), async () => []);
  health.connected = true;
  const before = Date.now() / 1000;
  await health.beat();
  const row = JSON.parse(readFileSync(path, 'utf8'));
  expect(row).toMatchObject({ connected: true, inference_available: true, jobs: { delivered: 0, failed: 3 },
    model: { active: 'example-model', source: 'config' }, models_setup_failed: [] });
  expect(row.updated).toBeGreaterThanOrEqual(before);
  // The process start time stays put across beats; a supervisor reads a restart from it.
  expect(row.started).toBeLessThanOrEqual(before);
  expect(row.started).toBeGreaterThan(before - process.uptime() - 1);
  release();
  expect(await sending).toMatchObject({ status: 'delivered' });
  // A restart abandons the in-flight claim, and the new process counts it as failed.
  const restarted = new State(config);
  try {
    expect(restarted.outcomes()).toEqual({ delivered: 1, failed: 4 });
  } finally {
    restarted.close();
  }
  await health.beat();
  expect(JSON.parse(readFileSync(path, 'utf8')).inference_available).toBe(false);
  // With a toolbox, the beat carries its recent tool failures, which the supervisor turns red past its limit.
  const failures = { failed: 2, window_s: 3600, last: 'github_token_failed' };
  const tools = { tools: () => ({}), max_steps: 1, close: async () => {}, failures: () => failures,
    exec: () => Promise.reject(new Error('unused')) };
  await new Health(path, config, state, new Catalog(vi.fn().mockResolvedValue([])), async () => [], tools).beat();
  expect(JSON.parse(readFileSync(path, 'utf8')).tools).toEqual(failures);
});

it('a failing health beat logs once until a beat works again, and the beat keeps running', async () => {
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const directory = join(folder, 'missing');
  const path = join(directory, 'health.json');
  const health = new Health(path, config, state, new Catalog(vi.fn().mockResolvedValue([])), async () => []);
  const beat = vi.spyOn(health, 'beat');
  health.start(0.01);
  // The health folder is gone: every beat fails with ENOENT and is logged once.
  await vi.waitFor(() => expect(beat.mock.calls.length).toBeGreaterThanOrEqual(3));
  expect(error).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenLastCalledWith({ event: 'health_write_failed', error: 'unexpected_error', name: 'Error',
    code: 'ENOENT' });
  // The folder comes back: a beat works, and the file is written.
  mkdirSync(directory);
  await vi.waitFor(() => expect(existsSync(path)).toBe(true));
  expect(JSON.parse(readFileSync(path, 'utf8')).inference_available).toBe(true);
  // It fails again: the next failure logs once more, and the beat keeps running.
  rmSync(directory, { recursive: true });
  await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(2));
  const calls = beat.mock.calls.length;
  await vi.waitFor(() => expect(beat.mock.calls.length).toBeGreaterThan(calls));
  expect(error).toHaveBeenCalledTimes(2);
  error.mockRestore();
  beat.mockRestore();
});

it('an overlong reply goes back to the model once and the second is sent; a failed second sends the first, never a cut', async () => {
  config.reply_max_words = 50;
  const long = 'word '.repeat(60).trim();
  const answer = vi.fn()
    .mockResolvedValueOnce({ reply: long, served: 'example-served' })
    .mockResolvedValueOnce({ reply: 'Short answer.', served: 'example-served' });
  const send = vi.fn();
  const info = vi.spyOn(log, 'info');
  await new Runtime(config, state, answer, send, none).receive(envelope, signal);
  expect(answer).toHaveBeenCalledTimes(2);
  expect(answer.mock.calls[1]![0].at(-1).content).toContain('Your reply has 60 words; replies here are at most 50.');
  expect(texts(send)).toEqual(['Short answer.']);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_over_limit', words: 60, max_words: 50 }));

  const failing = vi.fn()
    .mockResolvedValueOnce({ reply: long, served: 'example-served' })
    .mockRejectedValueOnce(new Error('router down'));
  const sent = vi.fn();
  await new Runtime(config, state, failing, sent, none).receive({ ...envelope, event_id: 'second-event' }, signal);
  expect(texts(sent)).toEqual([long]);

  // A deadline during the second call still sends the first reply, never the deadline notice.
  const stop = new AbortController();
  const slow = vi.fn()
    .mockResolvedValueOnce({ reply: long, served: 'example-served' })
    .mockImplementationOnce(async () => { stop.abort(); throw new Error('aborted'); });
  const third = vi.fn();
  await new Runtime(config, state, slow, third, none).receive({ ...envelope, event_id: 'third-event' }, stop.signal);
  expect(texts(third)).toEqual([long]);
});

it('uncited_fact_is_sent_back_once', async () => {
  const first = 'There were 12 merged.';
  const second = '[GitHub search](https://example.com/search) shows 12 merged.';
  const answer = vi.fn()
    .mockResolvedValueOnce({ reply: first, served: 'example-served', steps: 2 })
    .mockResolvedValueOnce({ reply: second, served: 'example-served', steps: 1 });
  const send = vi.fn();
  const info = vi.spyOn(log, 'info');
  try {
    const runtime = new Runtime(config, state, answer, send, none);
    expect(await runtime.receive(envelope, signal)).toMatchObject({ status: 'delivered', reply: second, steps: 3 });
    await runtime.receive(envelope, signal);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(answer).toHaveBeenNthCalledWith(2, [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: first },
      { role: 'user', content: 'Your answer states facts without a source. Keep the answer and turn the words that name each source into a Markdown link to where you read it, as in: the [alert sorter\'s track](https://example.com/issue) has nine open items. Add no numbers and no list of sources.' },
    ], expect.any(AbortSignal), ['reply', envelope.event.thread_ts], envelope.event_id, envelope.event.user);
    expect(texts(send)).toEqual([second]);
    expect(info.mock.calls.filter(([line]) => (line as { event: string }).event === 'reply_uncited_repaired'))
      .toEqual([[{ event: 'reply_uncited_repaired', event_id: envelope.event_id, passed: true }]]);
  } finally {
    info.mockRestore();
  }
});

it.each([
  'The [search results](https://example.com/search) show 12.', "I can't read that repository.", 'Done, see above.',
])('cited_or_unknown_reply_is_posted_as_is: %s', async (reply) => {
  const answer = vi.fn().mockResolvedValueOnce({ reply, served: 'example-served', steps: 2 });
  const send = vi.fn();
  await new Runtime(config, state, answer, send, none).receive(envelope, signal);
  expect(answer).toHaveBeenCalledTimes(1);
  expect(texts(send)).toEqual([reply]);
});

it('no_tool_no_repair', async () => {
  const reply = 'There were 12 merged.';
  const answer = vi.fn().mockResolvedValueOnce({ reply, served: 'example-served', steps: 1 });
  const send = vi.fn();
  await new Runtime(config, state, answer, send, none).receive(envelope, signal);
  expect(answer).toHaveBeenCalledTimes(1);
  expect(texts(send)).toEqual([reply]);
});

// The repair note once invited the model to "say what you could not read": it gave up on facts it had read, and
// the bench's lookup cases failed because the posted reply said it could not look them up.
it.each([
  ["I could not read the repository's dashboards."],
  ['There are 12 dashboards: Code size, Costs and Runs.'],
])('repair_dropped_read_facts: a rewrite without sources keeps the first answer (%s)', async (second) => {
  const first = 'There are 12 dashboards: Code size, Costs and Runs.';
  const answer = vi.fn()
    .mockResolvedValueOnce({ reply: first, served: 'example-served', steps: 3 })
    .mockResolvedValueOnce({ reply: second, served: 'example-served', steps: 1 });
  const send = vi.fn();
  const info = vi.spyOn(log, 'info');
  try {
    expect(await new Runtime(config, state, answer, send, none).receive(envelope, signal))
      .toMatchObject({ status: 'delivered', reply: first, steps: 3 });
    expect(answer).toHaveBeenCalledTimes(2);
    expect(texts(send)).toEqual([first]);
    expect(info).toHaveBeenCalledWith({ event: 'reply_uncited_repaired', event_id: envelope.event_id, passed: false });
  } finally {
    info.mockRestore();
  }
});

it('uncited_repair_runs_once and requests shortening in the same turn', async () => {
  config.reply_max_words = 50;
  const first = 'word '.repeat(60) + 'There were 12 merged.';
  const info = vi.spyOn(log, 'info');
  const warn = vi.spyOn(log, 'warn');
  try {
    // A shorter rewrite without a source would drop what the model read: the first answer is posted.
    let answer = vi.fn()
      .mockResolvedValueOnce({ reply: first, served: 'example-served', steps: 2 })
      .mockResolvedValueOnce({ reply: '12 merged.', served: 'example-served', steps: 1 });
    let send = vi.fn();
    await new Runtime(config, state, answer, send, none).receive(envelope, signal);
    expect(answer).toHaveBeenCalledTimes(2);
    const note = answer.mock.calls[1]![0].at(-1).content;
    expect(note).toContain('Markdown link');
    expect(note).not.toMatch(/Sources:|[¹²³⁴⁵⁶⁷⁸⁹⁰]/);
    expect(note).toContain('Your reply has 64 words; replies here are at most 50.');
    expect(info).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_shortened' }));
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_shorten_failed', error: 'rewrite_unsourced' }));
    expect(texts(send)).toEqual([first]);
    expect(info).toHaveBeenCalledWith({ event: 'reply_uncited_repaired', event_id: envelope.event_id, passed: false });
    // A shorter rewrite with its source replaces it.
    const cited = 'The [search results](https://example.com/search) show 12.';
    answer = vi.fn()
      .mockResolvedValueOnce({ reply: first, served: 'example-served', steps: 2 })
      .mockResolvedValueOnce({ reply: cited, served: 'example-served', steps: 1 });
    send = vi.fn();
    const next = { ...envelope, event_id: 'Ev-shortened-cited' };
    await new Runtime(config, state, answer, send, none).receive(next, signal);
    expect(texts(send)).toEqual([cited]);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_shortened', words: 5 }));
    expect(info).toHaveBeenCalledWith({ event: 'reply_uncited_repaired', event_id: 'Ev-shortened-cited', passed: true });
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

it.each([
  ['a router rejection', () => { throw new Error('private error detail'); }],
  ['an empty model response', () => ({ reply: null, served: 'example-served', steps: 1 })],
])('keeps the first answer after %s during citation repair', async (_reason, repair) => {
  config.reply_max_words = 3;
  const reply = 'There were 12 merged.';
  const answer = vi.fn()
    .mockResolvedValueOnce({ reply, served: 'example-served', steps: 2 })
    .mockImplementationOnce(repair);
  const send = vi.fn();
  const info = vi.spyOn(log, 'info');
  const warn = vi.spyOn(log, 'warn');
  try {
    await new Runtime(config, state, answer, send, none).receive(envelope, signal);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(texts(send)).toEqual([reply]);
    expect(info).toHaveBeenCalledWith({ event: 'reply_uncited_repaired', event_id: envelope.event_id, passed: false });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_shorten_failed' }));
    expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain('private error detail');
  } finally {
    warn.mockRestore();
    info.mockRestore();
  }
});

describe('channel thread replies', () => {
  const event = { ...envelope.event, channel: 'CEXAMPLE', channel_type: 'channel' };
  const question = { ts: event.thread_ts, user: event.user, text: 'Question' };
  const bot = (user: string, ts: string) => ({ user, ts, bot_id: 'B' + user, text: 'Answer' });

  function setup(messages: typeof question[] | null) {
    config.thread_history = { max_messages: 2, max_chars: 1000 };
    const answer = model();
    const send = vi.fn();
    const replies = vi.fn(async () => {
      if (!messages) throw new Error('private');
      return { messages };
    });
    const history = threadHistory(config, { conversations: { replies } });
    const react = vi.fn(async () => true);
    const runtime = new Runtime(config, state, answer, send, history, undefined, true, react);
    return { runtime, answer, send, react, replies };
  }

  it.each(['channel', 'group'])('thread_reply_needs_no_name in a %s', async (channel_type) => {
    const { runtime, answer, send, react, replies } = setup([question, bot('UBOT', '121.0'), event, bot('UOTHER', '124.0')]);
    expect(await runtime.receive({ ...envelope, event: { ...event, channel_type } }, signal))
      .toMatchObject({ status: 'delivered', kind: 'mention' });
    expect(replies).toHaveBeenCalledExactlyOnceWith({ channel: event.channel, ts: event.thread_ts, limit: 200 });
    expect(replies).toHaveBeenCalledBefore(react);
    expect(react.mock.calls).toEqual([['add', event.channel, event.ts], ['remove', event.channel, event.ts]]);
    expect(answer).toHaveBeenCalledWith([{ role: 'user', content: 'Question' }, { role: 'assistant', content: 'Answer' },
      { role: 'user', content: 'Hello' }], expect.any(AbortSignal), ['reply', event.thread_ts], envelope.event_id, event.user);
    expect(texts(send)).toEqual(['Hello back.']);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ thread: event.thread_ts, channel: event.channel }), 'Hello back.');
  });

  it.each(['UBOT', 'UOTHER'])('two_agents_answer_one_message when %s wrote or was named last', async (last) => {
    const first = last === 'UBOT' ? 'UOTHER' : 'UBOT';
    const posts = [question, bot(first, '121.0'), bot(last, '122.0')];
    for (const named of [false, true]) {
      const messages = named ? [...posts, { ...question, ts: '123.0', text: `Ask <@${first}>` }] : posts;
      const { runtime, send, answer } = setup(messages);
      await runtime.receive({ ...envelope, event_id: String(named), event }, signal);
      const ours = (named ? first : last) === config.bot_user;
      expect(texts(send)).toEqual(ours ? ['Hello back.'] : []);
      expect(answer).toHaveBeenCalledTimes(ours ? 1 : 0);
    }
  });

  it('overlapping thread reads and a retry produce only one acknowledgement and answer', async () => {
    const { runtime, answer, send } = setup([question, bot('UBOT', '121.0')]);
    const receive = () => runtime.receive({ ...envelope, event }, signal);
    await Promise.all([receive(), receive()]);
    await receive();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(texts(send)).toEqual(['Hello back.']);
  });

  it('without thread history a channel reply still needs a mention', () => {
    expect(admit(config, { ...envelope, event })).toBeUndefined();
  });

  it('named_message_answered_twice', async () => {
    const { runtime, answer, send } = setup([question, bot('UBOT', '121.0')]);
    const named = { ...event, text: 'Hello <@UBOT>' };
    await runtime.receive({ ...envelope, event: named }, signal);
    await runtime.receive({ ...envelope, event_id: 'mention', event: { ...named, type: 'app_mention' } }, signal);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(texts(send)).toEqual(['Hello back.']);
    expect(state.result('mention')?.status).toBe('delivered');
  });

  it('channel_talk_is_answered', async () => {
    const { runtime, answer, send, react, replies } = setup([question, { ts: '121.0', user: 'UOTHER', text: '<@UBOT>' }]);
    for (const change of [{ thread_ts: undefined }, { thread_ts: event.ts }, { text: 'Ask <@UOTHER|other>' },
      { user: 'UOTHER' }, { channel: 'COTHER' }, { channel_type: 'mpim' }, { bot_id: 'BBOT' },
      { subtype: 'thread_broadcast' }, { is_ext_shared_channel: true }, { text: 'x'.repeat(20_001) }]) {
      expect(await runtime.receive({ ...envelope, event: { ...event, ...change } }, signal)).toBeUndefined();
    }
    const info = vi.spyOn(log, 'info');
    try {
      expect(await runtime.receive({ ...envelope, event }, signal)).toBeUndefined();
      expect(info).toHaveBeenCalledExactlyOnceWith({ event: 'thread_not_ours', event_id: envelope.event_id });
    } finally {
      info.mockRestore();
    }
    expect(replies).toHaveBeenCalledTimes(1);
    expect(react).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
    expect(state.result(envelope.event_id)).toBeUndefined();
    expect(state.orphans()).toEqual([]);
  });

  it('a stopped agent never sends a restart notice to an unverified thread', async () => {
    const { runtime, send, replies } = setup([question]);
    await runtime.stop();
    await runtime.receive({ ...envelope, event }, signal);
    expect(replies).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('unread_thread_guesses', async () => {
    const { runtime, answer, send } = setup(null);
    const warn = vi.spyOn(log, 'warn');
    try {
      expect(await runtime.receive({ ...envelope, event }, signal)).toBeUndefined();
      expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'thread_unread', event_id: envelope.event_id });
      expect(send).not.toHaveBeenCalled();
      expect(answer).not.toHaveBeenCalled();
      expect(state.result(envelope.event_id)).toBeUndefined();
      expect(state.orphans()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('refused proposals', () => {
  const HOUR = 3_600_000;
  let store: Proposals;
  let notes: string[];
  let told: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    config.bash = { workdir: join(folder, 'work') } as Config['bash'];
    config.approvals = { approvers: ['UREADER'], repos: ['example/queue'], outbox_path: join(folder, 'work', 'outbox'),
      expire_minutes: 60, github_token_file: join(folder, 'absent'), github_api_url: 'https://api.github.example' };
    store = new Proposals(config.state_path);
    notes = [];
    told = vi.spyOn(log, 'info').mockImplementation(() => log);
  });

  afterEach(() => {
    store.close();
    vi.restoreAllMocks();
  });

  // Stores an approved issue and lets the host refuse it.
  async function refused(title: string, detail?: string) {
    const content = JSON.stringify({ kind: 'github_issue_create', repo: 'example/queue', title, body: 'Secret body', labels: [] });
    const now = Date.now();
    const { id } = store.add(title, content, { channel: 'C', thread: '1' }, now, now + HOUR, 100)!;
    publishWrite(store, folder, id, parse(content) as GitHubAction);
    writeFileSync(join(folder, `outcome-${id}.json`), JSON.stringify({ proposal: id, outcome: 'failed', reason: 'write_refused', detail }));
    vi.spyOn(log, 'warn').mockImplementation(() => log);
    await act(config, store, undefined, undefined);
    expect(store.get(id)?.status).toBe('failed');
    return { id, content, copy: join(realpathSync(folder), 'work', 'outbox', 'refused', `${id}.txt`) };
  }

  const ask = (id: string, fail?: () => unknown) => new Runtime(config, state, async (turns) => {
    notes.push(turns.at(-1)!.content);
    await fail?.();
    return { reply: 'ok', served: 'm' };
  }, async () => {}, none, async () => {}).receive({ ...envelope, event_id: id }, signal);
  const toldLines = () => (told.mock.calls as [{ event: string }][]).map(([line]) => line)
    .filter((line) => line.event === 'proposal_refusal_told');

  it('a refused text is lost because its agent never hears of it, or hears of it in every note', async () => {
    const { id, content, copy } = await refused('Broken "issue"', 'files_not_paths');
    await ask('first');
    expect(notes[0]).toContain(`Your github_issue_create in example/queue ("Broken \\"issue\\"") was refused and not written, with the `
      + `reason write_refused (files_not_paths): read the copy in ${copy} and repair it`);
    expect(notes[0]).not.toContain('Secret body');
    expect(readFileSync(copy, 'utf8')).toBe(content + '\n');
    await ask('second');
    expect(notes[1]).not.toContain('was refused');
    expect(toldLines()).toEqual([{ event: 'proposal_refusal_told', proposal: id, reason: 'write_refused' }]);
  });

  it('a model error uses up the only telling, and a work beside it names the refusal too', async () => {
    await refused('Broken');
    await ask('first', async () => {
      await ask('beside');
      throw new ModelError('model_limit');
    });
    expect(notes[0]).toContain('reason write_refused: read');
    expect(notes[1]).not.toContain('was refused');
    expect(toldLines()).toEqual([]);
    await ask('second');
    expect(notes[2]).toContain('was refused');
    await ask('third');
    expect(notes[3]).not.toContain('was refused');
  });

  it('a killed work keeps its refusal for ever', async () => {
    await refused('Broken');
    state.claim({ event_id: 'killed', kind: 'dm' });
    const now = Date.now();
    const take = (id: string, at: number) => {
      const tell = vi.fn(() => true);
      store.takeRefusals(id, at, tell);
      return tell.mock.calls.length;
    };
    // A store that fails before the commit has told nothing.
    expect(() => store.takeRefusals('killed', now, () => { throw new Error('disk'); })).toThrow('disk');
    expect(store.refusalsOf('killed')).toEqual([]);
    expect(take('killed', now)).toBe(1);
    expect(take('next', now + HOUR)).toBe(0);
    expect(take('next', now + 2 * HOUR)).toBe(1);
  });

  it('a note of many refusals grows without limit or drops the newest', async () => {
    for (let n = 1; n <= 6; n += 1) await refused(`Issue ${n}`);
    await ask('first');
    await ask('second');
    const titles = (note: string) => [...note.matchAll(/\("(Issue \d)"\)/g)].map((match) => match[1]);
    expect(notes.map(titles)).toEqual([['Issue 1', 'Issue 2', 'Issue 3', 'Issue 4', 'Issue 5'], ['Issue 6']]);
  });

  it('a job that failed keeps its refusal when its retry succeeds without a note', async () => {
    await refused('Broken');
    const job = { event_id: 'job:weekly:1', kind: 'job' } as const;
    const end = (status: 'failed' | 'delivered') => state.save({ ...job, status, reply: null, seconds: null, served: null, error: null });
    state.claim(job);
    store.takeRefusals(job.event_id, Date.now(), () => true);
    expect(store.refusalsOf(job.event_id)).toHaveLength(1);
    end('failed');
    expect(state.claim(job)).toBe(true);
    expect(store.refusalsOf(job.event_id)).toEqual([]);
    end('delivered');
    await ask('next');
    expect(notes[0]).toContain('was refused');
  });

  it('a relative outbox names a copy that the shell, which runs in another folder, cannot find', async () => {
    const { copy } = await refused('Broken');
    config.approvals!.outbox_path = relative(process.cwd(), config.approvals!.outbox_path);
    await ask('first');
    expect(notes[0]).toContain(`read the copy in ${copy} and`);
    expect(existsSync(copy)).toBe(true);
  });

  it('a folder the sandbox linked to a proposal folder receives the copy, or the refusal is lost with it', async () => {
    await refused('Broken');
    const elsewhere = proposalDir(config, 'first');
    mkdirSync(elsewhere, { recursive: true });
    const link = join(config.approvals!.outbox_path, 'refused');
    symlinkSync(elsewhere, link);
    expect(await ask('first')).toMatchObject({ status: 'delivered' });
    expect(notes[0]).not.toContain('was refused');
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(link);
    await ask('second');
    expect(notes[1]).toContain('was refused');
  });

  it('a database of the release before does not open, or tells refusals that are old or only an operator can solve', async () => {
    config.state_path = join(folder, 'before.db');
    const old = new DatabaseSync(config.state_path);
    old.exec(`CREATE TABLE proposals (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, repo TEXT NOT NULL, content TEXT NOT NULL, sha256 TEXT NOT NULL,
      channel TEXT NOT NULL, thread TEXT NOT NULL, card_ts TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL,
      decided_by TEXT, decided_at INTEGER, url TEXT, error TEXT, shown TEXT, card_posting_at INTEGER, unit_state TEXT,
      lead_checked_at INTEGER, wait_posted_at INTEGER) STRICT`);
    const insert = old.prepare(`INSERT INTO proposals (id, kind, repo, content, sha256, channel, thread, created_at, expires_at, status,
      decided_at, error) VALUES (?, ?, 'example/queue', ?, '', 'C', '1', 0, 0, 'failed', ?, ?)`);
    for (const [id, kind, hours, error] of [['old', 'github_issue_comment', 25, 'write_refused'],
      ['recent', 'github_issue_comment', 23, 'write_refused'], ['token', 'github_issue_comment', 1, 'github_token_missing'],
      ['unit', 'unit_start', 1, 'unit_not_allowed']] as const) {
      insert.run(id, kind, JSON.stringify({ kind, repo: 'example/queue', number: 7, body: 'B' }), Date.now() - hours * HOUR, error);
    }
    old.close();
    state.close();
    state = new State(config);
    await ask('first');
    expect(notes[0]!.match(/was refused/g)).toHaveLength(1);
    expect(notes[0]).toContain('github_issue_comment in example/queue (#7)');
    expect(notes[0]).toContain('/refused/recent.txt');
  });
});
