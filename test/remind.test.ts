import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Toolbox } from '../src/bash.js';
import type { Config } from '../src/config.js';
import { keepPromises, Reminders, withReminders } from '../src/remind.js';
import type { Router } from '../src/router.js';
import { log, NOTICES, Runtime } from '../src/runtime.js';
import type { Send } from '../src/runtime.js';
import { State } from '../src/state.js';

const HOUR = 3_600_000;
const start = Date.parse('2026-12-28T18:00:00Z');
const at = (ms: number) => new Date(start + ms).toISOString();
const plain = { max_steps: 5, tools: () => ({}) } as unknown as Toolbox;
let folder: string;
let config: Config;
let open: { close(): void }[];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-remind-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    thread_history: { max_messages: 20, max_chars: 10_000 }, reminders: { max_open: 3, max_days: 30 },
  };
  open = [];
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(log, level).mockImplementation(() => {});
});

afterEach(() => {
  for (const each of open) each.close();
  rmSync(folder, { recursive: true });
  vi.restoreAllMocks();
});

// One serving process: its own database handles, model, Slack and runtime over the shared state file.
function serving(answer: Router = async () => ({ reply: 'As promised.', served: 'example-served' })) {
  const state = new State(config);
  const reminders = new Reminders(config.state_path, config.reminders!);
  open.push(state, reminders);
  const model = vi.fn(answer);
  const send = vi.fn<Send>(async () => {});
  const history = vi.fn(async () => [{ role: 'user' as const, content: 'Tell me at 3 PM' }]);
  const runtime = new Runtime(config, state, model, send, history, undefined, true);
  const pass = (ms: number) => keepPromises(config, reminders, runtime, () => start + ms);
  const remind = (event: string, input: object, now = 0) => {
    const tools = withReminders(plain, reminders, () => start + now).tools(event, 'UREADER');
    return tools.remind!.execute!(input, {} as never) as Record<string, unknown>;
  };
  // A person's request being answered, whose thread the tool uses.
  const asked = (event: string, thread = '100.1') => { state.hold(event, 'CEXAMPLE', thread); };
  const sent = () => send.mock.calls.map(([event, text]) => [event.channel, event.thread, text]);
  return { state, reminders, model, send, history, runtime, pass, remind, asked, sent };
}

it('a promise made before a restart is answered once in its thread when due, with the note and the thread read again', async () => {
  const before = serving();
  before.asked('Ev1');
  expect(before.remind('Ev1', { at: '2026-12-28T11:00:00-08:00', note: 'Report the build.' }))
    .toEqual({ id: expect.any(String), at: at(HOUR) });
  await before.runtime.stop();

  const after = serving();
  await after.pass(HOUR - 1);
  expect(after.send).not.toHaveBeenCalled();
  await after.pass(3 * HOUR);
  await after.pass(4 * HOUR);
  expect(after.sent()).toEqual([['CEXAMPLE', '100.1', 'As promised.']]);
  expect(after.history).toHaveBeenCalledWith(expect.objectContaining({ thread: '100.1',
    ts: `${(start + 3 * HOUR) / 1000}.000000` }), expect.any(AbortSignal));
  const turns = after.model.mock.calls[0]![0];
  expect(turns[0]).toEqual({ role: 'user', content: 'Tell me at 3 PM' });
  expect(turns[1]!.content).toContain(`for ${at(HOUR)}. It is now ${at(3 * HOUR)}.`);
  expect(turns[1]!.content).toMatch(/\n\nReport the build\.$/);
});

it('a stop during the model call posts nothing, and the next process answers at its start', async () => {
  let called = () => {};
  const calling = new Promise<void>((done) => { called = done; });
  const stopped = serving((_turns, signal) => new Promise((_done, fail) => {
    called();
    signal.addEventListener('abort', () => { fail(new Error('aborted')); });
  }));
  stopped.asked('Ev1');
  stopped.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  const passing = stopped.pass(HOUR);
  await calling;
  await stopped.runtime.stop();
  await passing;
  expect(stopped.send).not.toHaveBeenCalled();
  // A pass that starts while the process stops leaves the follow-up for the next one too.
  await stopped.pass(HOUR);

  const next = serving();
  await next.pass(HOUR);
  expect(next.sent()).toEqual([['CEXAMPLE', '100.1', 'As promised.']]);
});

it('a process killed during the model call loses nothing: the next one answers once the lease ran out', async () => {
  const killed = serving(() => new Promise(() => {}));
  killed.asked('Ev1');
  killed.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  void killed.pass(HOUR);

  const next = serving();
  await next.pass(HOUR + 60_000);
  expect(next.send).not.toHaveBeenCalled();
  await next.pass(HOUR + 240_000);
  expect(next.sent()).toEqual([['CEXAMPLE', '100.1', 'As promised.']]);
});

it('a send that started is never repeated, and health counts it as failed', async () => {
  const killed = serving();
  killed.asked('Ev1');
  killed.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  let sending = () => {};
  const started = new Promise<void>((done) => { sending = done; });
  killed.send.mockImplementation(() => { sending(); return new Promise(() => {}); });
  void killed.pass(HOUR);
  await started;

  const next = serving();
  await next.pass(5 * HOUR);
  await next.pass(9 * HOUR);
  expect(next.model).not.toHaveBeenCalled();
  expect(next.send).not.toHaveBeenCalled();
  expect(next.state.outcomes()).toEqual({ delivered: 0, failed: 1 });
  next.asked('Ev2');
  expect(next.remind('Ev2', {})).toEqual({ open: [] });
});

it('a crash while a failure notice is sent never answers the same follow-up again', async () => {
  const killed = serving(async () => { throw new Error('model down'); });
  killed.asked('Ev1');
  killed.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  let sending = () => {};
  const started = new Promise<void>((done) => { sending = done; });
  killed.send.mockImplementation(() => { sending(); return new Promise(() => {}); });
  void killed.pass(HOUR);
  await started;

  const next = serving();
  await next.pass(5 * HOUR);
  expect(next.model).not.toHaveBeenCalled();
  expect(next.send).not.toHaveBeenCalled();
});

it.each([['person', 'users'], ['channel', 'channels']] as const)('a follow-up whose %s is no longer allowed is dropped', async (_what, list) => {
  const before = serving();
  before.asked('Ev1');
  before.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  config[list] = ['OTHER'];
  const next = serving();
  await next.pass(HOUR);
  expect(next.model).not.toHaveBeenCalled();
  expect(next.send).not.toHaveBeenCalled();
  next.asked('Ev2');
  expect(next.remind('Ev2', {})).toEqual({ open: [] });
});

it('a process held up beyond its lease sends nothing once another has answered, or once the follow-up is cancelled', async () => {
  const release: (() => void)[] = [];
  const late = serving(() => new Promise((done) => { release.push(() => { done({ reply: 'Late.', served: 'm' }); }); }));
  late.asked('Ev1');
  late.remind('Ev1', { at: at(HOUR), note: 'One.' });
  const { id } = late.remind('Ev1', { at: at(HOUR), note: 'Two.' });
  const passing = late.pass(HOUR);
  await vi.waitFor(() => { expect(release).toHaveLength(2); });

  const next = serving();
  next.asked('Ev2');
  expect(next.remind('Ev2', { cancel: id }, 2 * HOUR)).toEqual({ cancelled: id });
  await next.pass(2 * HOUR);
  for (const each of release) each();
  await passing;
  expect(next.sent()).toEqual([['CEXAMPLE', '100.1', 'As promised.']]);
  expect(late.send).not.toHaveBeenCalled();
});

it('more follow-ups than slots are all answered in one pass, five at a time, also when a pass starts meanwhile', async () => {
  config.reminders!.max_open = 8;
  let running = 0;
  let most = 0;
  const process = serving(async () => {
    most = Math.max(most, running += 1);
    await new Promise((done) => { setTimeout(done, 5); });
    running -= 1;
    return { reply: 'As promised.', served: 'example-served' };
  });
  process.asked('Ev1');
  for (let i = 0; i < 8; i += 1) process.remind('Ev1', { at: at(HOUR), note: `Report ${i}.` });
  await Promise.all([process.pass(HOUR), process.pass(HOUR)]);
  expect(process.send).toHaveBeenCalledTimes(8);
  expect(most).toBe(5);
});

it('a message posted in the same second as the check is part of the thread that is read', async () => {
  const process = serving();
  process.asked('Ev1');
  process.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  await process.pass(HOUR + 700);
  expect(process.history).toHaveBeenCalledWith(expect.objectContaining({ ts: `${(start + HOUR) / 1000}.700000` }), expect.any(AbortSignal));
});

it('two follow-ups due together are each answered in their own thread, also when the first gets no model answer', async () => {
  const process = serving(async (turns) => {
    if (turns.at(-1)!.content.endsWith('First.')) throw new Error('model down');
    return { reply: 'Second answer.', served: 'example-served' };
  });
  process.asked('Ev1', '100.1');
  process.asked('Ev2', '200.2');
  process.remind('Ev1', { at: at(HOUR), note: 'First.' });
  process.remind('Ev2', { at: at(HOUR), note: 'Second.' });
  await process.pass(HOUR);
  await process.pass(9 * HOUR);
  expect(process.sent().sort()).toEqual([['CEXAMPLE', '100.1', NOTICES.model], ['CEXAMPLE', '200.2', 'Second answer.']]);
});

it('two processes that find the same follow-up due send one answer', async () => {
  const [one, two] = [serving(), serving()];
  one.asked('Ev1');
  one.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  await Promise.all([one.pass(HOUR), two.pass(HOUR)]);
  expect(one.send.mock.calls.length + two.send.mock.calls.length).toBe(1);
});

it('a time that cannot be kept, a missing note and one follow-up too many are refused with the current time, and nothing is stored', () => {
  const process = serving();
  process.asked('Ev1');
  const refused = (input: object) => process.remind('Ev1', input);
  const now = at(0);
  expect(refused({ at: at(0), note: 'x' })).toEqual({ error: 'reminder_time_past', now });
  expect(refused({ at: '2026-12-29T15:00:00', note: 'x' })).toEqual({ error: 'reminder_time_invalid', now });
  expect(refused({ note: 'x' })).toEqual({ error: 'reminder_time_invalid', now });
  expect(refused({ at: at(30 * 24 * HOUR + 1), note: 'x' })).toEqual({ error: 'reminder_too_far', now });
  expect(refused({ at: at(HOUR), note: ' ' })).toEqual({ error: 'reminder_note_missing', now });
  expect(refused({})).toEqual({ open: [] });
  for (let i = 1; i <= 3; i += 1) expect(refused({ at: at(i * HOUR), note: 'x' })).toHaveProperty('id');
  expect(refused({ at: at(HOUR), note: 'x' })).toEqual({ error: 'reminder_limit', now });
});

it('a cancelled follow-up is never answered, and another thread can neither see nor cancel it', async () => {
  const process = serving();
  process.asked('Ev1', '100.1');
  process.asked('Ev2', '200.2');
  const { id } = process.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  expect(process.remind('Ev2', {})).toEqual({ open: [] });
  expect(process.remind('Ev2', { cancel: id })).toMatchObject({ error: 'reminder_unknown' });
  expect(process.remind('Ev1', {})).toEqual({ open: [{ id, at: at(HOUR), note: 'Report.' }] });
  expect(process.remind('Ev1', { cancel: id })).toEqual({ cancelled: id });
  await process.pass(HOUR);
  expect(process.send).not.toHaveBeenCalled();
});

it('a follow-up that a crash left leased can be seen and cancelled again once the lease ran out', async () => {
  const killed = serving(() => new Promise(() => {}));
  killed.asked('Ev1');
  const { id } = killed.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  void killed.pass(HOUR);

  const next = serving();
  next.asked('Ev2');
  expect(next.remind('Ev2', { cancel: id }, HOUR + 60_000)).toMatchObject({ error: 'reminder_unknown' });
  expect(next.remind('Ev2', {}, HOUR + 240_000)).toEqual({ open: [{ id, at: at(HOUR), note: 'Report.' }] });
  expect(next.remind('Ev2', { cancel: id }, HOUR + 240_000)).toEqual({ cancelled: id });
  await next.pass(HOUR + 240_000);
  expect(next.send).not.toHaveBeenCalled();
});

it('a process that stops after its lease ran out leaves the follow-up to the one that took it over', () => {
  const [late, next] = [serving(), serving()];
  late.asked('Ev1');
  late.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  const old = late.reminders.take(start + HOUR, 1000)!;
  expect(next.reminders.take(start + 2 * HOUR, 1000)).toBeDefined();
  late.reminders.settle(old, false);
  expect(late.reminders.take(start + 2 * HOUR, 1000)).toBeUndefined();
});

it('a deadline is recorded as such once its notice was sent', async () => {
  const process = serving((_turns, signal) => new Promise((_done, fail) => { signal.addEventListener('abort', () => { fail(new Error('aborted')); }); }));
  const event = { team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE', event_id: 'Ev1', event: { type: 'app_mention', user: 'UREADER', channel: 'CEXAMPLE', text: 'Hi', ts: '1.0' } };
  await process.runtime.receive(event, AbortSignal.timeout(5));
  expect(process.state.result('Ev1')).toMatchObject({ status: 'unfinished', error: 'deadline' });
});

it('a cancel that comes after the send has started is refused', async () => {
  const killed = serving();
  killed.asked('Ev1');
  const { id } = killed.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  let sending = () => {};
  const started = new Promise<void>((done) => { sending = done; });
  killed.send.mockImplementation(() => { sending(); return new Promise(() => {}); });
  void killed.pass(HOUR);
  await started;
  expect(killed.remind('Ev1', { cancel: id }, 5 * HOUR)).toMatchObject({ error: 'reminder_unknown' });
});

it('a follow-up can promise the next one in the same thread', async () => {
  const process = serving(async (_turns, _signal, event) => {
    if (process.model.mock.calls.length === 1) process.remind(event!, { at: at(2 * HOUR), note: 'Again.' }, HOUR);
    return { reply: 'Not yet.', served: 'example-served' };
  });
  process.asked('Ev1');
  process.remind('Ev1', { at: at(HOUR), note: 'Report.' });
  await process.pass(HOUR);
  await process.pass(2 * HOUR);
  expect(process.sent()).toEqual([['CEXAMPLE', '100.1', 'Not yet.'], ['CEXAMPLE', '100.1', 'Not yet.']]);
});

it('no log line carries the note', async () => {
  const process = serving();
  process.asked('Ev1');
  process.remind('Ev1', { at: at(HOUR), note: 'private words' });
  await process.pass(HOUR);
  const lines = JSON.stringify([log.info, log.warn, log.error].flatMap((level) => vi.mocked(level).mock.calls));
  expect(lines).toContain('reminder_set');
  expect(lines).not.toContain('private words');
});
