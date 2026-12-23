import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRole } from '../src/config.js';
import { admit } from '../src/events.js';
import type { Config } from '../src/config.js';
import { Health } from '../src/health.js';
import { FixedError } from '../src/errors.js';
import { Catalog } from '../src/router.js';
import { log, Runtime } from '../src/runtime.js';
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

describe('Slack admission', () => {
  it.each([
    ['another workspace', { ...envelope, team_id: 'TOTHER' }],
    ['another app', { ...envelope, api_app_id: 'AOTHER' }],
    ['a group DM', { ...envelope, event: { ...envelope.event, channel_type: 'mpim' } }],
  ])('declines %s before calling the router', async (_reason, payload) => {
    const answer = model();
    const send = vi.fn();
    const runtime = new Runtime(config, state, answer, send, none);
    expect(await runtime.receive(payload, signal)).toBeUndefined();
    expect(answer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('thread history', () => {
  const caps = { max_messages: 20, max_chars: 10_000 };
  const earlier = [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Earlier reply' }] as const;

  it('a top-level mention starts a thread, so no history read is spent on it', async () => {
    config.thread_history = caps;
    const answer = model();
    const history = vi.fn(async () => [...earlier]);
    const result = await new Runtime(config, state, answer, vi.fn(), history)
      .receive({ ...envelope, event: { ...envelope.event, thread_ts: undefined, type: 'app_mention', channel: 'CEXAMPLE', text: '<@UBOT> Hello' } }, signal);
    expect(history).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledWith([{ role: 'user', content: 'Hello' }], signal, 'example-event');
    expect(result).toMatchObject({ status: 'delivered' });
  });

  it('a threaded reply reaches the model after the earlier turns, so it is not answered out of context', async () => {
    config.thread_history = caps;
    const answer = model();
    const history = vi.fn(async () => [...earlier]);
    await new Runtime(config, state, answer, vi.fn(), history).receive(envelope, signal);
    expect(history).toHaveBeenCalledWith(expect.objectContaining({ thread: '120.456789', ts: '123.456789',
      threaded: true }), signal);
    expect(answer).toHaveBeenCalledWith([...earlier, { role: 'user', content: 'Hello' }], signal, 'example-event');
  });

  it('an unreadable thread fails closed instead of answering as if the thread were empty', async () => {
    config.thread_history = caps;
    const answer = model();
    const send = vi.fn();
    const info = vi.spyOn(log, 'info');
    try {
      const history = vi.fn(async () => { throw new FixedError('slack_history_failed'); });
      expect(await new Runtime(config, state, answer, send, history).receive(envelope, signal))
        .toMatchObject({ status: 'failed', error: 'thread_history_failed' });
      expect(answer).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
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
    expect(await new Runtime(config, state, answer, vi.fn(), history).receive(envelope, cancel.signal))
      .toMatchObject({ status: 'unfinished', error: 'deadline' });
    expect(answer).not.toHaveBeenCalled();
  });
});

describe('thread history', () => {
  const caps = { max_messages: 20, max_chars: 10_000 };
  const earlier = [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Earlier reply' }] as const;

  it('without thread_history configured, reads no Slack history so an install without history scopes still answers', async () => {
    const answer = model();
    const history = vi.fn(async () => [...earlier]);
    await new Runtime(config, state, answer, vi.fn(), history).receive(envelope, signal);
    expect(history).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledWith([{ role: 'user', content: 'Hello' }], signal, 'example-event');
  });

  it('a top-level mention starts a thread, so no history read is spent on it', async () => {
    config.thread_history = caps;
    const answer = model();
    const history = vi.fn(async () => [...earlier]);
    const result = await new Runtime(config, state, answer, vi.fn(), history)
      .receive({ ...envelope, event: { ...envelope.event, thread_ts: undefined, type: 'app_mention', channel: 'CEXAMPLE', text: '<@UBOT> Hello' } }, signal);
    expect(history).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledWith([{ role: 'user', content: 'Hello' }], signal, 'example-event');
    expect(result).toMatchObject({ status: 'delivered' });
  });

  it('a threaded reply reaches the model after the earlier turns, so it is not answered out of context', async () => {
    config.thread_history = caps;
    const answer = model();
    const history = vi.fn(async () => [...earlier]);
    await new Runtime(config, state, answer, vi.fn(), history).receive(envelope, signal);
    expect(history).toHaveBeenCalledWith(expect.objectContaining({ thread: '120.456789', ts: '123.456789',
      threaded: true }), signal);
    expect(answer).toHaveBeenCalledWith([...earlier, { role: 'user', content: 'Hello' }], signal, 'example-event');
  });

  it('an unreadable thread fails closed instead of answering as if the thread were empty', async () => {
    config.thread_history = caps;
    const answer = model();
    const send = vi.fn();
    const info = vi.spyOn(log, 'info');
    try {
      const history = vi.fn(async () => { throw new FixedError('slack_history_failed'); });
      expect(await new Runtime(config, state, answer, send, history).receive(envelope, signal))
        .toMatchObject({ status: 'failed', error: 'thread_history_failed' });
      expect(answer).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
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
    expect(await new Runtime(config, state, answer, vi.fn(), history).receive(envelope, cancel.signal))
      .toMatchObject({ status: 'unfinished', error: 'deadline' });
    expect(answer).not.toHaveBeenCalled();
  });
});

it('never repeats a send across connections, concurrently or after an uncertain delivery', async () => {
  const answer = model();
  const send = vi.fn(async () => { throw new Error('connection lost'); });
  const reopened = new State(config);
  try {
    await Promise.all([new Runtime(config, state, answer, send, none).receive(envelope, signal),
      new Runtime(config, reopened, answer, send, none).receive(envelope, signal)]);
    expect(await new Runtime(config, reopened, answer, send, none).receive(envelope, signal))
      .toMatchObject({ status: 'delivery_unknown', error: 'delivery_unconfirmed' });
    expect(answer).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    reopened.close();
  }
});

it('records an unknown serving model as a failure before delivery', async () => {
  const send = vi.fn();
  const runtime = new Runtime(config, state, async () => ({ reply: 'Hello', served: null }), send, none);
  expect(await runtime.receive(envelope, signal)).toMatchObject({ status: 'failed', error: 'incomplete_router_response' });
  expect(send).not.toHaveBeenCalled();
});

it('ends an aborted model request without sending a reply', async () => {
  const cancel = new AbortController();
  const send = vi.fn();
  const runtime = new Runtime(config, state, async () => {
    cancel.abort();
    return { reply: 'Hello', served: 'example-served' };
  }, send, none);
  expect(await runtime.receive(envelope, cancel.signal)).toMatchObject({ status: 'unfinished', error: 'deadline' });
  expect(send).not.toHaveBeenCalled();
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
  await new Runtime(config, state, failing, vi.fn(), none).receive(envelope, signal);
  await new Runtime(config, state, model(), vi.fn(async () => { throw new Error('slack'); }), none).receive(next('undelivered'), signal);
  const late = new AbortController();
  await new Runtime(config, state, async () => { late.abort(); return { reply: 'Hi', served: 'x' }; }, vi.fn(), none)
    .receive(next('late'), late.signal);
  state.claim(admit(config, next('in-flight'))!);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const sending = new Runtime(config, state, model(), vi.fn(() => held), none).receive(next('sending'), signal);
  await vi.waitFor(() => expect(state.result('sending')?.error).toBe('send_pending'));
  const path = join(folder, 'health.json');
  const probe = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('down'));
  const health = new Health(path, config, state, new Catalog(probe));
  health.connected = true;
  const before = Date.now() / 1000;
  await health.beat();
  const row = JSON.parse(readFileSync(path, 'utf8'));
  expect(row).toMatchObject({ connected: true, inference_available: true, jobs: { delivered: 0, failed: 3 },
    model: { active: 'example-model', source: 'config' } });
  expect(row.updated).toBeGreaterThanOrEqual(before);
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
});
