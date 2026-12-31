import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { RequestError } from '@agentclientprotocol/sdk';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { ModelError } from '../src/errors.js';
import type { Turn } from '../src/router.js';
import { Runtime } from '../src/runtime.js';
import type { Send } from '../src/runtime.js';
import { outbox, script } from '../src/script.js';
import { State } from '../src/state.js';

afterEach(() => vi.unstubAllEnvs());

const config: Config = {
  workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
  state_path: ':memory:', context_path: 'role.md', context_sha256: 'unused',
  router: { base_url: 'https://router.example/v1', models: ['example-model'], key_env: 'EXAMPLE_KEY' },
  slack: { bot_token_env: 'MISSING_BOT_TOKEN', app_token_env: 'MISSING_APP_TOKEN' },
};

it('keeps reset dates renderable in the script outbox and internal attempts out of results', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-script-'));
  const events = join(dir, 'events.json');
  const output = join(dir, 'outbox.jsonl');
  const results = join(dir, 'results.json');
  vi.stubEnv('MISSING_BOT_TOKEN', undefined);
  vi.stubEnv('MISSING_APP_TOKEN', undefined);
  const state = new State(config);
  try {
    writeFileSync(events, JSON.stringify([
      { event_id: 'example-dm', kind: 'dm', text: 'Hello' },
      { event_id: 'example-mention', kind: 'mention', text: 'Hello in channel' },
      { event_id: 'example-command', kind: 'dm', text: 'settle unknown' },
      { event_id: 'example-limit', kind: 'dm', text: 'Limited' },
    ]));
    // A reply that used a tool took more than one model step, so a bench can see it; one without steps records null.
    // All events at once would be a burst that a router's rate limit refuses: the bench then fails by its own pace.
    let open = 0;
    let most = 0;
    const resetsAt = new Date(Date.now() + 60000).toISOString();
    const answer = vi.fn(async (turns: readonly Turn[]) => {
      most = Math.max(most, open += 1);
      await setTimeout(5);
      open -= 1;
      if (turns[0]!.content === 'Limited') {
        throw new ModelError('model_limit', new RequestError(-32003, 'private', { resetsAt }), 'example-model', 1);
      }
      return { reply: turns[0]!.content, served: 'example-model',
        ...(turns[0]!.content === 'Hello in channel' ? { steps: 2 } : {}) };
    });
    await script(new Runtime(config, state, answer, outbox(output), async () => []), config, events, results, 1);
    expect(most).toBe(2);
    expect(answer.mock.calls).toEqual([
      [[{ role: 'user', content: 'Hello' }], expect.any(AbortSignal), ['script', 'example-dm'], 'example-dm', 'UREADER'],
      [[{ role: 'user', content: 'Hello in channel' }], expect.any(AbortSignal), ['script', 'example-mention'], 'example-mention', 'UREADER'],
      [[{ role: 'user', content: 'settle unknown' }], expect.any(AbortSignal), ['script', 'example-command'], 'example-command', 'UREADER'],
      [[{ role: 'user', content: 'Limited' }], expect.any(AbortSignal), ['script', 'example-limit'], 'example-limit', 'UREADER'],
    ]);
    expect(JSON.parse(readFileSync(results, 'utf8'))).toMatchObject([
      { event_id: 'example-dm', kind: 'dm', status: 'delivered', reply: 'Hello', served: 'example-model', error: null, steps: null },
      { event_id: 'example-mention', kind: 'mention', status: 'delivered', reply: 'Hello in channel', served: 'example-model', steps: 2 },
      { event_id: 'example-command', kind: 'dm', status: 'delivered', reply: 'settle unknown', served: 'example-model' },
      { event_id: 'example-limit', kind: 'dm', status: 'failed', error: 'model_limit', reply: null, steps: null },
    ]);
    // Results carry the outcome record only, never the admitted event's text or Slack metadata.
    for (const result of JSON.parse(readFileSync(results, 'utf8'))) {
      expect(Object.keys(result).sort()).toEqual(['error', 'event_id', 'kind', 'reply', 'seconds', 'served', 'status', 'steps']);
    }
    const sent = readFileSync(output, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(sent).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: 'DUREADER', text: 'Hello' }),
      expect.objectContaining({ channel: 'CEXAMPLE', text: 'Hello in channel' }),
      expect.objectContaining({ channel: 'DUREADER', text: 'settle unknown' }),
      { channel: 'DUREADER', thread_ts: expect.any(String), text: expect.stringContaining('example-model is at its limit. It works again at the earliest at <!date^') },
    ]));
    // Script mode writes only the replies: no acknowledgement line per event.
    expect(sent).toHaveLength(4);
  } finally {
    state.close();
    rmSync(dir, { recursive: true });
  }
});

function scriptFixture(count: number, send: Send = async () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agens-script-'));
  const events = join(dir, 'events.json');
  const results = join(dir, 'results.json');
  const state = new State(config);
  onTestFinished(() => {
    state.close();
    rmSync(dir, { recursive: true });
  });
  const eventIds = Array.from({ length: count }, (_, index) => `event-${index + 1}`);
  writeFileSync(events, JSON.stringify(eventIds.map((event_id) => ({ event_id, kind: 'dm', text: 'Hello' }))));
  const answer = async () => ({ reply: 'Hello', served: config.router.models[0]! });
  const runtime = new Runtime(config, state, answer, send, async () => []);
  const receive = vi.spyOn(runtime, 'receive');
  return { eventIds, state, receive, run: () => script(runtime, config, events, results, 1),
    results: () => JSON.parse(readFileSync(results, 'utf8')) };
}

it('later_events_wait_for_the_first', async () => {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const send = vi.fn<Send>(async (event) => gates[eventIds.indexOf(event.event_id)]!.promise);
  const { eventIds, state, receive, run, results } = scriptFixture(gates.length, send);
  const running = run();
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(receive).toHaveBeenCalledTimes(1);
    gates[0]!.resolve();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(state.result(eventIds[0]!)).toMatchObject({ status: 'delivered' });
    expect(receive.mock.calls.map(([envelope]) => envelope)).toEqual(eventIds.map((event_id) => expect.objectContaining({ event_id })));
    expect(new Set(receive.mock.calls.map(([, signal]) => signal)).size).toBe(1);
    // Finish the third event before the second; the file must still follow input order.
    gates[2]!.resolve();
    await vi.waitFor(() => expect(state.result(eventIds[2]!)).toMatchObject({ status: 'delivered' }));
  } finally {
    for (const gate of gates) gate.resolve();
    await running;
  }
  expect(results()).toMatchObject(eventIds.map((event_id) => ({ event_id, status: 'delivered' })));
});

it('first_event_failing_does_not_stop_the_rest', async () => {
  const { eventIds, receive, run, results } = scriptFixture(3);
  receive.mockResolvedValueOnce(undefined);
  await run();
  expect(receive).toHaveBeenCalledTimes(3);
  expect(results()).toMatchObject([
    { event_id: eventIds[0], status: 'failed', error: 'not_admitted' },
    { event_id: eventIds[1], status: 'delivered' },
    { event_id: eventIds[2], status: 'delivered' },
  ]);
});

it('single_event_script', async () => {
  const { eventIds, receive, run, results } = scriptFixture(1);
  await run();
  expect(receive).toHaveBeenCalledTimes(1);
  expect(results()).toMatchObject([{ event_id: eventIds[0], status: 'delivered' }]);
});
