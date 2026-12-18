import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRole } from '../src/config.js';
import type { Config } from '../src/config.js';
import { Health } from '../src/health.js';
import { Runtime } from '../src/runtime.js';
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
    const runtime = new Runtime(config, state, answer, send);
    expect(await runtime.receive(payload, signal)).toBeUndefined();
    expect(answer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('strips the configured mention and preserves the reply thread', async () => {
    const answer = model();
    const send = vi.fn();
    const runtime = new Runtime(config, state, answer, send);
    const mention = { ...envelope, event: { ...envelope.event, type: 'app_mention',
      channel: 'CEXAMPLE', text: '<@UBOT> Hello' } };
    const result = await runtime.receive(mention, signal);
    expect(answer).toHaveBeenCalledWith('Hello', signal);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ channel: 'CEXAMPLE', thread: '120.456789' }),
      'Hello back.');
    expect(result).toMatchObject({ kind: 'mention', status: 'delivered', served: 'example-served' });
  });
});

it('claims a concurrent redelivery once across database connections', async () => {
  const answer = model();
  const send = vi.fn();
  const other = new State(config);
  try {
    await Promise.all([new Runtime(config, state, answer, send).receive(envelope, signal),
      new Runtime(config, other, answer, send).receive(envelope, signal)]);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(other.result(envelope.event_id)).toMatchObject({ status: 'delivered', served: 'example-served' });
  } finally {
    other.close();
  }
});

it('never repeats a send when Slack delivery is uncertain', async () => {
  const answer = model();
  const send = vi.fn(async () => { throw new Error('connection lost'); });
  const runtime = new Runtime(config, state, answer, send);
  expect(await runtime.receive(envelope, signal)).toMatchObject({ status: 'delivery_unknown' });
  const reopened = new State(config);
  try {
    expect(await new Runtime(config, reopened, answer, send).receive(envelope, signal))
      .toMatchObject({ status: 'delivery_unknown' });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    reopened.close();
  }
});

it('records an unknown serving model as a failure before delivery', async () => {
  const send = vi.fn();
  const runtime = new Runtime(config, state, async () => ({ reply: 'Hello', served: null }), send);
  expect(await runtime.receive(envelope, signal)).toMatchObject({ status: 'failed', error: 'incomplete_router_response' });
  expect(send).not.toHaveBeenCalled();
});

it('ends an aborted model request without sending a reply', async () => {
  const cancel = new AbortController();
  const send = vi.fn();
  const runtime = new Runtime(config, state, async () => {
    cancel.abort();
    return { reply: 'Hello', served: 'example-served' };
  }, send);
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

it('health shows a failed reply and an unreachable router so a supervisor can roll back', async () => {
  const failing = vi.fn(async () => { throw new Error('down'); });
  await new Runtime(config, state, failing, vi.fn()).receive(envelope, signal);
  const path = join(folder, 'health.json');
  const probe = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('down'));
  const health = new Health(path, state, probe);
  health.connected = true;
  const before = Date.now() / 1000;
  await health.beat();
  const row = JSON.parse(readFileSync(path, 'utf8'));
  expect(row).toMatchObject({ connected: true, inference_available: true, jobs: { delivered: 0, failed: 1 } });
  expect(row.updated).toBeGreaterThanOrEqual(before);
  await health.beat();
  expect(JSON.parse(readFileSync(path, 'utf8')).inference_available).toBe(false);
});
