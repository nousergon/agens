import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { toolbox } from '../src/bash.js';
import { router } from '../src/router.js';
import { loadRole } from '../src/config.js';
import { admit } from '../src/events.js';
import type { Config } from '../src/config.js';
import { Health } from '../src/health.js';
import { FixedError } from '../src/errors.js';
import { job } from '../src/job.js';
import { Catalog } from '../src/catalog.js';
import { log, NOTICES, Runtime } from '../src/runtime.js';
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
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
  };
  state = new State(config);
});

afterEach(() => {
  state.close();
  rmSync(folder, { recursive: true });
});

describe('Slack thread status', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('silent_work: refreshes each minute until the reply', async () => {
    vi.useFakeTimers();
    const times: number[] = [];
    const start = Date.now();
    const status = vi.fn(async () => { times.push(Date.now() - start); });
    const send = vi.fn();
    const runtime = new Runtime(config, state, async () => {
      await new Promise((resolve) => setTimeout(resolve, 150_000));
      return { reply: 'Done', served: 'example' };
    }, send, none, undefined, status);
    const result = runtime.receive(envelope, signal);
    await vi.advanceTimersByTimeAsync(240_000);
    await result;
    expect(times).toEqual([0, 60_000, 120_000]);
    expect(texts(status)).toEqual(Array(3).fill('is thinking...'));
    expect(texts(send)).toEqual(['Done']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a reply does not leave another request in the same thread silent', async () => {
    const slow = Promise.withResolvers<{ reply: string; served: string }>();
    const status = vi.fn();
    const send = vi.fn();
    const runtime = new Runtime(config, state, model().mockReturnValueOnce(slow.promise), send, none, undefined, status);
    const first = runtime.receive(envelope, signal);
    await runtime.receive({ ...envelope, event_id: 'second' }, signal);
    expect(texts(send)).toEqual(['Hello back.']);
    expect(status).toHaveBeenCalledTimes(3);
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ event_id: envelope.event_id }), 'is thinking...');
    slow.resolve({ reply: 'Done', served: 'example' });
    await first;
    expect(texts(send)).toEqual(['Hello back.', 'Done']);
    expect(status).toHaveBeenCalledTimes(3);
  });

  it.each(['reply', 'follow-up', 'recovery'])('a %s clears a status before Slack confirms the write', async (post) => {
    vi.useFakeTimers();
    const slow = Promise.withResolvers<{ reply: string; served: string }>();
    const pending = Promise.withResolvers<void>();
    const status = vi.fn().mockReturnValueOnce(pending.promise);
    const send = vi.fn();
    const runtime = new Runtime(config, state, model().mockReturnValueOnce(slow.promise), send, none, undefined, status);
    const first = runtime.receive(envelope, signal);
    await vi.advanceTimersByTimeAsync(0);
    if (post === 'reply') {
      await runtime.receive({ ...envelope, event_id: 'second' }, signal);
    } else {
      state.hold('original', envelope.event.channel, envelope.event.thread_ts);
      if (post === 'follow-up') {
        state.promise('original', envelope.event.user, 1, 'Follow up', 0, 1);
        state.release('original');
        await runtime.followUp(2);
      } else await runtime.recover();
    }
    expect(texts(send)).toEqual([post === 'recovery' ? NOTICES.unfinished : 'Hello back.']);
    const writes = post === 'reply' ? 2 : 1;
    expect(status).toHaveBeenCalledTimes(writes);
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(status).toHaveBeenCalledTimes(writes + 1);
    expect(status).toHaveBeenLastCalledWith(expect.objectContaining({ event_id: envelope.event_id }), 'is thinking...');
    slow.resolve({ reply: 'Done', served: 'example' });
    await first;
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['model', 'deadline', 'restart'] as const)('status_outlives_its_work: %s', async (reason) => {
    vi.useFakeTimers();
    const status = vi.fn();
    const send = vi.fn();
    const cancel = new AbortController();
    const runtime = new Runtime(config, state, async (_turns, signal) => {
      if (reason === 'model') throw new Error();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error())));
    }, send, none, undefined, status);
    const result = runtime.receive(envelope, cancel.signal);
    await vi.advanceTimersByTimeAsync(0);
    if (reason === 'deadline') cancel.abort();
    if (reason === 'restart') await runtime.stop();
    await result;
    expect(texts(status)).toEqual(['is thinking...']);
    expect(texts(send)).toEqual([NOTICES[reason]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('status_outlives_its_work: a failed delivery clears the status and keeps the hold', async () => {
    vi.useFakeTimers();
    const status = vi.fn();
    await new Runtime(config, state, model(), vi.fn().mockRejectedValue(new Error()), none, undefined, status)
      .receive(envelope, signal);
    expect(texts(status)).toEqual(['is thinking...', '']);
    expect(state.orphans()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('status_refused_blocks_the_answer: only the first refusal per process logs, each request gets one line', async () => {
    const warn = vi.spyOn(log, 'warn');
    const status = vi.fn().mockRejectedValue(Object.assign(new Error('private'), {
      code: 'slack_webapi_platform_error', data: { error: 'missing_scope' },
    }));
    const send = vi.fn();
    const runtime = new Runtime(config, state, model(), send, none, undefined, status);
    for (const id of ['one', 'two']) await runtime.receive({ ...envelope, event_id: id }, signal);
    expect(texts(send)).toEqual([ACK, 'Hello back.', ACK, 'Hello back.']);
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'slack_status_refused', error: 'unexpected_error',
      name: 'Error', code: 'slack_webapi_platform_error', platform: 'missing_scope' });
  });

  it('a late status cannot delay the answer or restore the indicator after delivery', async () => {
    const late = Promise.withResolvers<void>();
    const status = vi.fn().mockReturnValueOnce(late.promise);
    const send = vi.fn();
    const runtime = new Runtime(config, state, model(), send, none, undefined, status);
    await runtime.receive(envelope, signal);
    expect(texts(send)).toEqual(['Hello back.']);
    const stopped = runtime.stop();
    late.resolve();
    await stopped;
    expect(texts(status)).toEqual(['is thinking...', '']);
  });

  it('status_leaks_a_tool_call: only fixed text surrounds a real tool execution', async () => {
    vi.stubEnv(config.router.key_env, 'example');
    const status = vi.fn();
    let during: unknown;
    const execute = vi.fn(async () => {
      during = texts(status).at(-1);
      return 'private result';
    });
    const tools = toolbox({ run: vi.fn(), close: vi.fn() }, 3, {
      private_name: tool({ inputSchema: z.object({ file: z.string() }), execute }),
    });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/models')) return Response.json({ data: [] });
      const message = execute.mock.calls.length ? { content: 'Done' } : { role: 'assistant', content: null,
        tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'private_name', arguments: '{"file":"private"}' } }] };
      return Response.json({ model: 'example', choices: [{ message, finish_reason: message.content ? 'stop' : 'tool_calls' }] });
    });
    const answer = router(config, 'Role', undefined, undefined, tools);
    await new Runtime(config, state, answer, vi.fn(), none, undefined, status).receive(envelope, signal);
    expect(execute).toHaveBeenCalledOnce();
    expect(during).toBe('is reading...');
    expect(texts(status)).toEqual(['is thinking...', 'is reading...', 'is thinking...']);
  });

  it('a promised follow-up shows no status or acknowledgement', async () => {
    state.hold('original', envelope.event.channel, envelope.event.thread_ts);
    state.promise('original', envelope.event.user, 1, 'Follow up', 0, 1);
    state.release('original');
    const status = vi.fn();
    const send = vi.fn();
    await new Runtime(config, state, model(), send, none, undefined, status).followUp(2);
    expect(status).not.toHaveBeenCalled();
    expect(texts(send)).toEqual(['Hello back.']);
  });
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
  expect(texts(send)).toEqual([ACK, NOTICES.model]);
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
  const second = 'There were 12 merged.¹\nSources: ¹ GitHub search';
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
      { role: 'user', content: 'Your answer states facts without a source. Keep the answer and add a footnote ¹ to each fact you read, with a Sources line naming where you read it.' },
    ], expect.any(AbortSignal), ['reply', envelope.event.thread_ts], envelope.event_id, envelope.event.user);
    expect(texts(send)).toEqual([second]);
    expect(info.mock.calls.filter(([line]) => (line as { event: string }).event === 'reply_uncited_repaired'))
      .toEqual([[{ event: 'reply_uncited_repaired', event_id: envelope.event_id, passed: true }]]);
  } finally {
    info.mockRestore();
  }
});

it.each([
  '12 merged.¹\nSources: ¹ x', "I can't read that repository.", 'Done, see above.',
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
    expect(note).toContain('add a footnote ¹ to each fact you read, with a Sources line');
    expect(note).toContain('Your reply has 64 words; replies here are at most 50.');
    expect(info).not.toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_shortened' }));
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_shorten_failed', error: 'rewrite_unsourced' }));
    expect(texts(send)).toEqual([first]);
    expect(info).toHaveBeenCalledWith({ event: 'reply_uncited_repaired', event_id: envelope.event_id, passed: false });
    // A shorter rewrite with its source replaces it.
    const cited = '12 merged.¹\nSources: ¹ x';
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

// A person once could not tell that a reply came from a fallback model rather than the one they picked.
it('fallback_reply_says_which_model_answered', async () => {
  const line = '\n\n_Answered by example-second because example-first is not set up correctly._';
  const fallback = { from: 'example-first', error: 'model_setup' as const };
  const info = vi.spyOn(log, 'info');
  const send = vi.fn();
  await new Runtime(config, state, vi.fn(async () => ({ reply: 'Hello back.', served: 'example-second', fallback })), send, none)
    .receive(envelope, signal);
  expect(texts(send)).toEqual(['Hello back.' + line]);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_finished', served: 'example-second', fallback }));

  // The first model answered: no line.
  const plain = vi.fn();
  await new Runtime(config, state, vi.fn(async () => ({ reply: 'Hello back.', served: 'example-first', fallback: null })), plain, none)
    .receive({ ...envelope, event_id: 'plain-event' }, signal);
  expect(texts(plain)).toEqual(['Hello back.']);

  // After the shorten pass the second answer's fallback wins, whichever way it goes.
  config.reply_max_words = 5;
  const long = 'word '.repeat(10).trim();
  const shortened = vi.fn();
  await new Runtime(config, state, vi.fn()
    .mockResolvedValueOnce({ reply: long, served: 'example-first', fallback: null })
    .mockResolvedValueOnce({ reply: 'Short.', served: 'example-third', fallback: { from: 'example-first', error: 'model_limit' } }),
  shortened, none).receive({ ...envelope, event_id: 'shortened-event' }, signal);
  expect(texts(shortened)).toEqual(['Short.\n\n_Answered by example-third because example-first reached its limit._']);
  const cleared = vi.fn();
  await new Runtime(config, state, vi.fn()
    .mockResolvedValueOnce({ reply: long, served: 'example-second', fallback })
    .mockResolvedValueOnce({ reply: 'Short.', served: 'example-first', fallback: null }),
  cleared, none).receive({ ...envelope, event_id: 'cleared-event' }, signal);
  expect(texts(cleared)).toEqual(['Short.']);
  delete config.reply_max_words;

  // A scheduled job's post carries the same line.
  const posted: string[] = [];
  await job(config, state, vi.fn(async () => ({ reply: 'Report.', served: 'example-second',
    fallback: { from: 'example-first', error: 'model_down' as const } })),
  { members: async () => ['UBOT', 'UREADER'], post: async (_channel, reply) => { posted.push(reply); return '100.000001'; } },
  { name: 'weekly', runId: 'run-1', channel: 'CREPORT', prompt: 'Report', timeout_s: 60 }, signal);
  expect(posted).toEqual(['Report.\n\n_Answered by example-second because example-first is down._']);
  info.mockRestore();
});
