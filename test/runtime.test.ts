import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from '../src/act.js';
import { loadRole } from '../src/config.js';
import { admit } from '../src/events.js';
import type { Config } from '../src/config.js';
import { installationToken } from '../src/github.js';
import { Health } from '../src/health.js';
import { FixedError } from '../src/errors.js';
import { Catalog } from '../src/catalog.js';
import { Proposals } from '../src/proposal.js';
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

it('the health file shows GitHub\'s remaining limit, asked once in five minutes, and null when the read fails or hangs', async () => {
  vi.stubEnv('EXAMPLE_APP_ID', '123');
  vi.stubEnv('EXAMPLE_APP_KEY', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    .export({ type: 'pkcs1', format: 'pem' }).toString());
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.UTC(2026, 0, 1) });
  try {
    const core = { limit: 5000, remaining: 4321, reset: Date.UTC(2026, 0, 1, 0, 30) / 1000, used: 679 };
    const good = async () => Response.json({ resources: { core } });
    const read = vi.fn<() => Promise<Response>>(good);
    const request = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/installation')) return Response.json({ id: 42 });
      if (url.endsWith('/access_tokens')) {
        return Response.json({ token: 'ghs_example', expires_at: '2026-01-01T01:00:00Z', permissions: { issues: 'read' } });
      }
      expect([url, init.method, new Headers(init.headers).get('authorization')])
        .toEqual(['https://api.github.com/rate_limit', 'GET', 'Bearer ghs_example']);
      return read();
    });
    const { limit } = installationToken({ app_id_env: 'EXAMPLE_APP_ID', private_key_env: 'EXAMPLE_APP_KEY',
      owner: 'example-org', permissions: { issues: 'read' }, target: 'GH_TOKEN' }, request as unknown as typeof fetch);
    const path = join(folder, 'health.json');
    const create = (ask?: typeof limit) =>
      new Health(path, config, state, new Catalog(async () => []), async () => [], undefined, ask);
    const row = () => JSON.parse(readFileSync(path, 'utf8'));
    await create().beat();
    const others = row();
    expect(others).not.toHaveProperty('github_limit');

    const health = create(limit);
    const first = { limit: 5000, remaining: 4321, resets: '2026-01-01T00:30:00.000Z', read_at: '2026-01-01T00:00:00.000Z' };
    await health.beat();
    expect(row().github_limit).toEqual(first);
    vi.setSystemTime(Date.now() + 299_999);
    await health.beat();
    expect(row().github_limit).toEqual(first);
    expect(read).toHaveBeenCalledTimes(1);

    for (const bad of [async () => Response.json({ message: 'private' }, { status: 403 }), async () => Response.json(null),
      async () => Response.json({ resources: { core: { ...core, remaining: undefined } } }),
      async () => Response.json({ resources: { core: { ...core, reset: Number.MAX_SAFE_INTEGER } } }),
      async () => new Response('private'), async () => { throw new TypeError('private'); }]) {
      read.mockImplementation(bad);
      vi.setSystemTime(Date.now() + 300_000);
      await health.beat();
      expect(row()).toEqual({ ...others, updated: Date.now() / 1000, github_limit: null });
    }
    // A failed read also waits its five minutes.
    await health.beat();
    expect(read).toHaveBeenCalledTimes(7);

    read.mockImplementation(() => new Promise(() => {}));
    vi.setSystemTime(Date.now() + 300_000);
    const hung = health.beat();
    await vi.advanceTimersByTimeAsync(10_000);
    await hung;
    expect(row()).toEqual({ ...others, updated: Date.now() / 1000, github_limit: null });

    // A restarted process reads at once.
    read.mockImplementation(good);
    await create(limit).beat();
    expect(row().github_limit).toEqual({ ...first, read_at: new Date().toISOString() });
  } finally {
    vi.useRealTimers();
  }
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

describe('a refused write', () => {
  const DAY = 86_400_000;
  let store: Proposals;
  let asked: string[];
  const issue = (title: string, body = `Finding of ${title}\nsecond line`) =>
    ({ kind: 'github_issue_create', repo: 'example/queue', title, body, labels: ['bug'] });

  beforeEach(() => {
    config.bash = { workdir: folder, max_steps: 1 } as Config['bash'];
    config.approvals = { approvers: ['UREADER'], repos: ['example/queue'], outbox_path: join(folder, 'outbox'),
      expire_minutes: 60, github_api_url: 'https://api.github.example' };
    config.leads = { tracks: [], authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40,
      run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700, out_path: folder, workdir: join(folder, 'work'), max_steps: 50 } };
    store = new Proposals(config.state_path);
    asked = [];
  });

  afterEach(() => {
    store.close();
    vi.restoreAllMocks();
  });

  // The host refuses the write with the outcome file it returns.
  async function refuse(action: object, outcome: object = { reason: 'write_refused' }, channel = 'DREADER') {
    const now = Date.now();
    const row = store.add('Ev-1', JSON.stringify(action), { channel, thread: '1.0' }, now, now + 60_000)!;
    store.setCard(row.id, '');
    store.decide(row.id, 'approved', 'UREADER', now);
    await act(config, store, undefined, undefined);
    writeFileSync(join(folder, `outcome-${row.id}.json`), JSON.stringify({ proposal: row.id, outcome: 'failed', ...outcome }));
    await act(config, store, undefined, undefined);
    return row.id;
  }

  // One event through the runtime; returns what the model was asked.
  async function work(id: string, fails = false, send = async () => {}) {
    await new Runtime(config, state, async (turns) => {
      asked.push(turns.at(-1)!.content);
      if (fails) throw new Error('model');
      return { reply: 'Hello back.', served: 'example-served' };
    }, send, none, async () => {}).receive({ ...envelope, event_id: id }, signal);
    return asked.at(-1)!;
  }

  it('is told with its code and text until an answer is stored, also after a model error', async () => {
    const info = vi.spyOn(log, 'info').mockImplementation(() => log);
    const id = await refuse(issue('A'), { reason: 'write_refused', detail: 'files_not_paths' });
    const told = () => info.mock.calls.map(([line]) => line as unknown as { event: string })
      .filter((line) => line.event === 'proposal_refusal_told');
    const first = await work('fails', true);
    expect(first).toContain('github_issue_create in example/queue, {"title":"A","labels":["bug"]}. Reason: write_refused, detail: files_not_paths.');
    expect(first).toContain(`\n--- refused text ${id} ---\nFinding of A\nsecond line\n--- end of refused text ${id} ---\n`);
    expect(first).toMatch(/Repair it and propose it again, or leave it if it is no longer needed\.\]\n\nHello$/);
    expect(told()).toEqual([]);
    expect(await work('answers')).toContain('files_not_paths');
    expect(told()).toEqual([{ event: 'proposal_refusal_told', proposal: id, reason: 'write_refused' }]);
    const after = await work('later');
    expect(after).toContain('To propose one');
    expect(after).not.toMatch(/files_not_paths|Finding of A/);
  });

  it('is told again after an answer whose post is unconfirmed', async () => {
    const id = await refuse(issue('A'));
    await work('unconfirmed', false, async () => { throw new Error('slack'); });
    expect(state.result('unconfirmed')?.status).toBe('delivery_unknown');
    expect(store.get(id)?.told_at).toBeNull();
    expect(await work('next')).toContain('Finding of A');
  });

  it('is not told in another channel, where a repair would show its text to others', async () => {
    const id = await refuse(issue('A'), undefined, 'CEXAMPLE');
    expect(await work('elsewhere')).not.toContain('Finding of A');
    expect(store.get(id)?.told_at).toBeNull();
  });

  it('is told one at a time, the oldest failure first, without a detail from a host of today', async () => {
    await refuse(issue('A'));
    await refuse(issue('B'));
    const first = await work('one');
    expect(first).toContain('Reason: write_refused. ');
    expect(first).toContain('Finding of A');
    expect(first).not.toContain('Finding of B');
    const second = await work('two');
    expect(second).toContain('Finding of B');
    expect(second).not.toContain('Finding of A');
  });

  it('leaves a text of more than 20,000 characters out of the note', async () => {
    await refuse(issue('A', 'x'.repeat(20_001)));
    const note = await work('one');
    expect(note).toContain('has to be written again');
    expect(note).not.toContain('xxx');
  });

  it('is not told a day later, nor for a failure that the release before recorded, whose database still opens', async () => {
    const ids = [await refuse(issue('A')), await refuse(issue('B'))];
    store.close();
    const db = new DatabaseSync(config.state_path);
    for (const column of ['detail', 'failed_at', 'told_at']) db.exec(`ALTER TABLE proposals DROP COLUMN ${column}`);
    store = new Proposals(config.state_path);
    expect(store.get(ids[0]!)).toMatchObject({ status: 'failed', error: 'write_refused', failed_at: null });
    expect(await work('old release')).not.toContain('refused');
    const set = db.prepare('UPDATE proposals SET failed_at = ? WHERE id = ?');
    set.run(Date.now() - DAY - 1000, ids[0]!);
    expect(await work('a day later')).not.toContain('refused');
    set.run(Date.now() - DAY + 60_000, ids[1]!);
    expect(await work('within the day')).toContain('Finding of B');
    db.close();
  });

  it('that cannot be read costs the person no answer', async () => {
    const id = await refuse(issue('A'));
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
    vi.spyOn(Proposals.prototype, 'untold').mockImplementationOnce(() => { throw new Error('locked'); });
    await work('locked');
    expect(state.result('locked')?.status).toBe('delivered');
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'proposal_refusal_untold' }));
    expect(store.get(id)?.told_at).toBeNull();
  });
});
