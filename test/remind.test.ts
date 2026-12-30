import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Toolbox } from '../src/bash.js';
import type { Config } from '../src/config.js';
import { withReminders } from '../src/remind.js';
import type { Router } from '../src/router.js';
import { ACKNOWLEDGED, log, NOTICES, Runtime } from '../src/runtime.js';
import type { Send } from '../src/runtime.js';
import { State } from '../src/state.js';

const HOUR = 3_600_000;
const start = Date.parse('2026-12-28T18:00:00Z');
const at = (ms: number) => new Date(start + ms).toISOString();
const plain = { max_steps: 5, tools: () => ({}) } as unknown as Toolbox;
let folder: string;
let config: Config;
let open: State[];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-remind-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    thread_history: { max_messages: 20, max_chars: 10_000 }, reminders: { max_open: 3 },
  };
  open = [];
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
});

afterEach(() => {
  for (const each of open) each.close();
  rmSync(folder, { recursive: true });
  vi.restoreAllMocks();
});

// One serving process over the shared state file. `ask` is a person's request whose answer promises the follow-up.
function serving(answer: Router = async () => ({ reply: 'As promised.', served: 'example-served' })) {
  const state = new State(config);
  open.push(state);
  const send = vi.fn<Send>(async () => {});
  const history = vi.fn(async () => [{ role: 'user' as const, content: 'Tell me at 3 PM' }]);
  const model = vi.fn(answer);
  const runtime = new Runtime(config, state, model, send, history, undefined, true);
  const remind = (event: string, input: { at: string; note: string }, now = 0) =>
    withReminders(plain, config.reminders!, state, () => start + now).tools(event, 'UREADER').remind!.execute!(input, {} as never);
  const ask = async (id: string, input: { at: string; note: string }, channel = 'CEXAMPLE') => {
    let result: unknown;
    model.mockImplementationOnce(async (_turns, _signal, _site, event) => {
      result = remind(event!, input);
      return { reply: 'I will.', served: 'example-served' };
    });
    await runtime.receive({ team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE', event_id: id, event: {
      ...channel.startsWith('D') ? { type: 'message', channel_type: 'im' } : { type: 'app_mention' },
      user: 'UREADER', channel, text: 'Tell me at 3 PM', ts: `${id}.0` } }, AbortSignal.timeout(5000));
    send.mockClear();
    model.mockClear();
    return result;
  };
  const sent = () => send.mock.calls.map(([event, text]) => [event.channel, event.thread, text]);
  return { state, runtime, model, send, history, remind, ask, sent, pass: (ms: number) => runtime.followUp(start + ms) };
}

it.each(['CEXAMPLE', 'DEXAMPLE'])('a follow-up promised in %s before a restart arrives once, in its thread, with the note and the thread as they are then', async (channel) => {
  const before = serving();
  expect(await before.ask('100', { at: '2026-12-28T11:00:00-08:00', note: 'Report the build.' }, channel)).toEqual({ promised_for: at(HOUR) });
  await before.runtime.stop();

  const after = serving();
  await after.runtime.recover();
  await after.pass(HOUR - 1);
  expect(after.send).not.toHaveBeenCalled();
  await Promise.all([after.pass(3 * HOUR + 700), after.pass(3 * HOUR + 700)]);
  await after.pass(4 * HOUR);
  await after.runtime.recover();
  expect(after.sent()).toEqual([[channel, '100.0', 'As promised.']]);
  expect(after.history).toHaveBeenCalledWith(expect.objectContaining({ ts: `${(start + 3 * HOUR) / 1000}.700000` }), expect.any(AbortSignal));
  const [turns, , , , requester] = after.model.mock.calls[0]!;
  expect(turns[0]!.content).toBe('Tell me at 3 PM');
  expect(turns[1]!.content).toContain(`for ${at(HOUR)}. It is now ${at(3 * HOUR + 700)}.`);
  expect(turns[1]!.content).toMatch(/\n\nReport the build\.$/);
  expect(requester).toBe('UREADER');
});

it('a stop while a follow-up is answered tells the person, and the next process does not answer it again', async () => {
  const stopped = serving((_turns, signal) => new Promise((_done, fail) => {
    signal.addEventListener('abort', () => { fail(new Error('aborted')); });
  }));
  await stopped.ask('100', { at: at(HOUR), note: 'Report.' });
  const passing = stopped.pass(HOUR);
  await vi.waitFor(() => { expect(stopped.model).toHaveBeenCalled(); });
  await stopped.runtime.stop();
  await passing;
  expect(stopped.sent()).toEqual([['CEXAMPLE', '100.0', NOTICES.restart]]);

  const next = serving();
  await next.runtime.recover();
  await next.pass(HOUR);
  expect(next.send).not.toHaveBeenCalled();
});

it('a follow-up that falls due while the process stops is left for the next one', async () => {
  const stopped = serving();
  await stopped.ask('100', { at: at(HOUR), note: 'Report.' });
  await stopped.runtime.stop();
  await stopped.pass(HOUR);
  expect(stopped.send).not.toHaveBeenCalled();
  const next = serving();
  await next.pass(HOUR);
  expect(next.sent()).toEqual([['CEXAMPLE', '100.0', 'As promised.']]);
});

it('a kill while a follow-up is answered is told by the next process', async () => {
  const killed = serving(() => new Promise(() => {}));
  await killed.ask('100', { at: at(HOUR), note: 'Report.' });
  void killed.pass(HOUR);
  const next = serving();
  await next.runtime.recover(start + 2 * HOUR);
  await next.runtime.recover(start + 2 * HOUR);
  await next.pass(2 * HOUR);
  expect(next.sent()).toEqual([['CEXAMPLE', '100.0', NOTICES.unfinished]]);
});

it('follow-ups due together are each answered in their own thread, also when one gets no model answer', async () => {
  const process = serving(async (turns) => {
    if (turns.at(-1)!.content.endsWith('First.')) throw new Error('model down');
    return { reply: 'Second answer.', served: 'example-served' };
  });
  await process.ask('100', { at: at(HOUR), note: 'First.' });
  await process.ask('200', { at: at(HOUR), note: 'Second.' });
  await process.pass(HOUR);
  expect(process.sent().sort()).toEqual([['CEXAMPLE', '100.0', NOTICES.model], ['CEXAMPLE', '200.0', 'Second answer.']]);
});

it.each([['person', 'users'], ['channel', 'channels']] as const)('a follow-up whose %s is no longer allowed is dropped, without a notice', async (_what, list) => {
  await serving().ask('100', { at: at(HOUR), note: 'Report.' });
  config[list] = ['OTHER'];
  const next = serving();
  await next.pass(HOUR);
  await next.runtime.recover();
  expect(next.model).not.toHaveBeenCalled();
  expect(next.send).not.toHaveBeenCalled();
});

it('a follow-up can promise the next one in the same thread', async () => {
  const process = serving();
  await process.ask('100', { at: at(HOUR), note: 'Report.' });
  process.model.mockImplementationOnce(async (_turns, _signal, _site, event) => {
    process.remind(event!, { at: at(2 * HOUR), note: 'Again.' }, HOUR);
    return { reply: 'Not yet.', served: 'example-served' };
  });
  await process.pass(HOUR);
  await process.pass(2 * HOUR);
  expect(process.sent()).toEqual([['CEXAMPLE', '100.0', 'Not yet.'], ['CEXAMPLE', '100.0', 'As promised.']]);
});

it('a time that has passed or has no offset, and one follow-up too many, are refused, and nothing is stored', async () => {
  const process = serving();
  expect(await process.ask('1', { at: at(0), note: 'x' })).toHaveProperty('error');
  expect(await process.ask('2', { at: '2026-12-29T15:00:00', note: 'x' })).toHaveProperty('error');
  for (const id of ['3', '4', '5']) expect(await process.ask(id, { at: at(HOUR), note: 'x' })).toHaveProperty('promised_for');
  expect(await process.ask('6', { at: at(HOUR), note: 'x' })).toHaveProperty('error');
  expect(process.state.dueReminders(Infinity)).toHaveLength(3);
});

it('a follow-up is not acknowledged like a new request, and no log line carries its note', async () => {
  const process = serving();
  await process.ask('100', { at: at(HOUR), note: 'private words' });
  await process.pass(HOUR);
  expect(process.sent().map(([, , text]) => text)).not.toContain(ACKNOWLEDGED);
  const lines = JSON.stringify([log.info, log.warn, log.error].flatMap((level) => vi.mocked(level).mock.calls));
  expect(lines).toContain('reminder_set');
  expect(lines).not.toContain('private words');
});
