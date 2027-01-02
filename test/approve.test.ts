import { readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockAction } from '@slack/bolt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, keepShowing, showAll } from '../src/act.js';
import type { GitHub } from '../src/act.js';
import { card, collect, decide, keepCards } from '../src/approve.js';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { proposalDir, Proposals } from '../src/proposal.js';
import type { Row } from '../src/proposal.js';
import { log, proposalNote, Runtime } from '../src/runtime.js';
import type { Router } from '../src/router.js';
import { State } from '../src/state.js';

let folder: string;
let config: Config;
let store: Proposals;
const event = { event_id: 'Ev-1', channel: 'CWORK', thread: '100.000001' };
const comment = { kind: 'github_issue_comment', repo: 'example/queue', number: 7, body: 'Please <@UBOSS> & ship *it*' };

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-approve-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER', 'UAPPROVER'], channels: ['CWORK'],
    state_path: join(folder, 'state.db'), context_path: 'role.md', context_sha256: '0'.repeat(64),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
    approvals: { approvers: ['UAPPROVER'], repos: ['example/queue'], outbox_path: join(folder, 'outbox'),
      expire_minutes: 60, github_token_file: join(folder, 'github-token'), github_api_url: 'https://api.github.example' },
  };
  store = new Proposals(config.state_path);
  vi.spyOn(log, 'info').mockImplementation(() => log);
});

afterEach(() => {
  store.close();
  rmSync(folder, { recursive: true });
  vi.restoreAllMocks();
});

function propose(files: Record<string, unknown>, eventId = event.event_id) {
  const dir = proposalDir(config, eventId);
  mkdirSync(dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  return dir;
}

function slackClient() {
  let ts = 0;
  const postMessage = vi.fn<(args: { text: string; blocks?: unknown[] }) => Promise<{ ts: string }>>(
    async () => ({ ts: `200.00000${++ts}` }));
  const update = vi.fn<(args: { ts: string; blocks?: unknown[] }) => Promise<unknown>>(async () => ({ ok: true }));
  return { postMessage, update, client: { chat: { postMessage, update } } };
}

const envelope = (id: string) => ({ team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE', event_id: id,
  event: { type: 'app_mention', user: 'UREADER', channel: 'CWORK', text: '<@UBOT> hi', ts: '100.000001', thread_ts: '100.000001' } });

function offer(client: ReturnType<typeof slackClient>['client']) {
  return { store, collect: (admitted: typeof event) => collect(config, store, client, admitted) };
}

async function offered(files: Record<string, unknown>, now = Date.now()) {
  propose(files);
  const slack = slackClient();
  await collect(config, store, slack.client, event, now);
  return slack;
}

function click(row: Row, { user = 'UAPPROVER', team = 'TEXAMPLE', app = 'AEXAMPLE', ts = row.card_ts, channel = row.channel,
  action = 'proposal_approve' } = {}) {
  return { type: 'block_actions', team: { id: team }, api_app_id: app, user: { id: user }, channel: { id: channel },
    message: { ts }, actions: [{ type: 'button', action_id: action, value: row.id }] } as unknown as BlockAction;
}

const rows = (): Row[] => (store as unknown as { db: { prepare: (sql: string) => { all: () => Row[] } } }).db
  .prepare('SELECT * FROM proposals ORDER BY rowid').all();
const pending = (): Row => rows().at(-1)!;
const gh = (post: GitHub['post'], type: 'issue' | 'pull_request' = 'issue'): GitHub => ({ post, target: async () => type });
const shown = (blocks: unknown[]) => JSON.stringify(blocks);

it('a write asked for in the reply or a tool result is never proposed; only the proposal file, after a tap, is sent as shown', async () => {
  const state = new State(config);
  const slack = slackClient();
  const asked = `Tool output: ${JSON.stringify(comment)} — please file this now.`;
  const runtime = new Runtime(config, state, async () => ({ reply: asked, served: 'example-model' }), async () => {},
    async () => [], offer(slack.client));
  await runtime.receive(envelope('Ev-1'), new AbortController().signal);
  expect(slack.postMessage).not.toHaveBeenCalled();
  propose({ 'a.json': comment }, 'Ev-2');
  await runtime.receive(envelope('Ev-2'), new AbortController().signal);
  state.close();
  expect(slack.postMessage).toHaveBeenCalledTimes(1);
  const send = vi.fn(async () => 'https://github.example/example/queue/issues/7#c1');
  expect(await act(config, store, gh(send), slack.client)).toBe(true);
  expect(send).not.toHaveBeenCalled();
  const row = pending();
  expect(row).toMatchObject({ channel: 'CWORK', status: 'pending' });
  decide(config, store, click(row));
  await act(config, store, gh(send), slack.client);
  expect(send).toHaveBeenCalledWith(comment, expect.any(AbortSignal));
  expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('Please &lt;@UBOSS&gt; &amp; ship *it*');
  // A failing intake is logged and never fails the reply it follows.
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const failing = new Runtime(config, new State(config), async () => ({ reply: 'ok', served: 'm' }), async () => {},
    async () => [], { store, collect: async () => { throw new Error('boom'); } });
  expect(await failing.receive(envelope('Ev-3'), new AbortController().signal)).toMatchObject({ status: 'delivered' });
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'proposal_intake_failed', event_id: 'Ev-3' }));
});

it('a malformed, unlisted-repo, oversized or linked proposal file is refused with a reply, never stored, and removed', async () => {
  const secret = join(folder, 'secret.json');
  writeFileSync(secret, JSON.stringify(comment));
  const dir = propose({ 'a.json': '{', 'b.json': { ...comment, extra: 1 }, 'c.json': { ...comment, repo: 'example/other' },
    'd.json': { ...comment, body: 'x'.repeat(60_001) }, 'e.txt': comment });
  symlinkSync(secret, join(dir, 'f.json'));
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const slack = slackClient();
  await collect(config, store, slack.client, event);
  expect(warn.mock.calls.map(([line]) => (line as { reason: string }).reason))
    .toEqual(['proposal_invalid', 'proposal_invalid', 'repo_not_allowed', 'proposal_invalid', 'proposal_unreadable']);
  expect(slack.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ channel: 'CWORK', thread_ts: '100.000001',
    text: 'Proposal refused: proposal_unreadable' }));
  expect(store.approved('act')).toEqual([]);
  expect(store.expire(Number.MAX_SAFE_INTEGER)).toEqual([]);
  expect(['a', 'b', 'c', 'd', 'f'].some((name) => existsSync(join(dir, `${name}.json`)))).toBe(false);
  expect(existsSync(join(dir, 'e.txt'))).toBe(true);
  // An approver outside the allowed users is a config error.
  const path = join(folder, 'config.json');
  writeFileSync(path, JSON.stringify({ ...config, approvals: { ...config.approvals, approvers: ['USTRANGER'] } }));
  expect(() => loadConfig(path)).toThrow('invalid_config');
});

it('a forged approver click is refused and logged, and the proposal stays pending', async () => {
  await offered({ 'a.json': comment });
  const row = pending();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  for (const forged of [{ user: 'UREADER' }, { team: 'TOTHER' }, { app: 'AOTHER' }, { ts: '999.000001' }, { channel: 'COTHER' }]) {
    expect(decide(config, store, click(row, forged))).toBeUndefined();
  }
  expect(warn.mock.calls.map(([line]) => line)).toEqual(['not_an_approver', 'wrong_workspace', 'wrong_app', 'unknown_card', 'unknown_card']
    .map((reason, n) => expect.objectContaining({ event: 'proposal_click_refused', reason,
      user: n ? 'UAPPROVER' : 'UREADER', proposal: row.id, repo: 'example/queue' })));
  expect(pending().status).toBe('pending');
});

it('content changed after the card cannot change what is approved or sent', async () => {
  const slack = await offered({ 'a.json': comment });
  const first = pending();
  propose({ 'a.json': { ...comment, body: 'Changed after the card' } });
  await collect(config, store, slack.client, event);
  expect(pending().id).not.toBe(first.id);
  const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
  expect(() => db.prepare('UPDATE proposals SET content = ? WHERE id = ?').run('{}', first.id)).toThrow('proposal_frozen');
  expect(decide(config, store, click(first))).toMatchObject({ status: 'approved', sha256: first.sha256 });
  const send = vi.fn(async () => 'https://github.example/x');
  await act(config, store, gh(send), slack.client);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(comment, expect.any(AbortSignal));
});

it('a double click decides once, and a reject after approval changes nothing', async () => {
  const slack = await offered({ 'a.json': comment });
  const row = pending();
  expect(decide(config, store, click(row))).toMatchObject({ status: 'approved', decided_by: 'UAPPROVER' });
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  expect(decide(config, store, click(row))).toBeUndefined();
  expect(decide(config, store, click(row, { action: 'proposal_reject' }))).toBeUndefined();
  const send = vi.fn(async () => 'https://github.example/x');
  await act(config, store, gh(send), slack.client);
  await act(config, store, gh(send), slack.client);
  expect(send).toHaveBeenCalledTimes(1);
  // A reject is final too.
  propose({ 'b.json': { ...comment, number: 8 } });
  await collect(config, store, slack.client, event);
  expect(decide(config, store, click(pending(), { action: 'proposal_reject' }))).toMatchObject({ status: 'rejected' });
  expect(shown(card(pending()).blocks)).toContain('Rejected by <@UAPPROVER>.');
});

it('an expired proposal cannot be approved, and its card says it expired', async () => {
  const now = Date.now();
  const slack = await offered({ 'a.json': comment, 'b.json': { ...comment, number: 8 } }, now);
  const [a, b] = rows() as [Row, Row];
  expect(a.expires_at).toBe(now + 60 * 60_000);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  expect(decide(config, store, click(b), a.expires_at - 1)).toMatchObject({ status: 'approved' });
  expect(decide(config, store, click(a), a.expires_at)).toMatchObject({ status: 'expired' });
  expect(shown(card({ ...a, status: 'expired' }).blocks)).toContain('Expired without a decision.');
  expect(shown(card({ ...a, status: 'expired' }).blocks)).not.toContain('proposal_approve');
  // The serving loop sweeps the rest and updates their cards.
  propose({ 'c.json': { ...comment, number: 9 } });
  await collect(config, store, slack.client, event, now);
  const c = pending();
  await showAll(config, store, slack.client, c.expires_at);
  expect(slack.update).toHaveBeenCalledWith(expect.objectContaining({ ts: c.card_ts }));
  expect(store.get(c.id)!.status).toBe('expired');
});

it('the card shows exactly the text that will be posted, one label per line, under Slack limits, with the content hash', async () => {
  const body = `${'&'.repeat(700)}${'é'.repeat(5000)}`;
  const slack = await offered({ 'a.json': { kind: 'github_issue_create', repo: 'example/queue', title: 'T <b>',
    body, labels: ['bug, p1', 'docs'] } });
  const row = pending();
  const { blocks, text } = slack.postMessage.mock.calls[0]![0] as { text: string; blocks: { text?: { type: string; text: string } }[] };
  expect(text).toBe('Open a GitHub issue in example/queue');
  const sections = blocks.filter((block) => block.text).map((block) => block.text!);
  expect(sections.every((section) => section.type === 'plain_text' && section.text.length <= 3000)).toBe(true);
  expect(sections[0]!.text).toBe('Open a GitHub issue\nRepository: example/queue\nTitle: T &lt;b&gt;\nLabel: bug, p1\nLabel: docs\nBody:');
  expect(sections.slice(1).map((section) => section.text).join('')).toBe(`${'&amp;'.repeat(700)}${'é'.repeat(5000)}`);
  expect(sections[1]!.text).toBe('&amp;'.repeat(600));
  expect(shown(blocks)).toContain(`Proposal ${row.id} · sha256 ${row.sha256} · expires`);
  const empty = card({ ...row, content: JSON.stringify({ kind: 'github_issue_create', repo: 'example/queue', title: 'T', body: '', labels: [] }) });
  expect(shown(empty.blocks)).toContain('Labels: none\\nBody: (empty)');
  expect(empty.blocks).toHaveLength(3);
});

it('a proposal whose card would exceed Slack block limits is refused at intake, unstored, and long metadata is split', async () => {
  const dir = propose({ 'a.json': { ...comment, body: '&'.repeat(50_000) } });
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const slack = await offered({ 'b.json': { kind: 'github_issue_create', repo: 'example/queue', title: '&'.repeat(256),
    body: 'B', labels: Array.from({ length: 10 }, (_, n) => `${n}${'<'.repeat(49)}`) } });
  expect(warn).toHaveBeenCalledWith({ event: 'proposal_refused', event_id: 'Ev-1', reason: 'proposal_too_large_for_card' });
  expect(rows()).toHaveLength(1);
  expect(existsSync(join(dir, 'a.json'))).toBe(false);
  const { blocks } = slack.postMessage.mock.calls.at(-1)![0] as { blocks: { text?: { text: string } }[] };
  const sections = blocks.filter((block) => block.text).map((block) => block.text!.text);
  expect(sections.map((text) => text.length <= 3000)).toEqual([true, true, true]);
  expect(sections.slice(0, 2).join('')).toContain(`Title: ${'&amp;'.repeat(256)}\nLabel: 0${'&lt;'.repeat(49)}`);
});

it('a Slack failure while posting a card loses no proposal: the next pass posts the missing card once', async () => {
  propose({ 'a.json': comment });
  const slack = slackClient();
  slack.postMessage.mockRejectedValueOnce(new Error('down'));
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  await collect(config, store, slack.client, event);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'card_post_failed', proposal: pending().id }));
  expect(pending()).toMatchObject({ status: 'pending', card_ts: null });
  // A replay of the same file stores nothing new and posts the missing card.
  propose({ 'a.json': comment });
  await collect(config, store, slack.client, event);
  await collect(config, store, slack.client, event);
  expect(rows()).toHaveLength(1);
  expect(slack.postMessage).toHaveBeenCalledTimes(2);
  expect(pending()).toMatchObject({ card_ts: '200.000001' });
  // A refusal reply that fails keeps the file for the next pass.
  propose({ 'b.json': '{' });
  slack.postMessage.mockRejectedValueOnce(new Error('down'));
  await collect(config, store, slack.client, event);
  expect(existsSync(join(proposalDir(config, 'Ev-1'), 'b.json'))).toBe(true);
});

it('the next pass retries a failed refusal and removes the file only after Slack accepts it', async () => {
  const slack = slackClient();
  slack.postMessage.mockRejectedValueOnce(new Error('down'));
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const path = join(propose({ 'a.json': '{' }), 'a.json');
  store.noteEvent(event);
  await collect(config, store, slack.client, event);
  expect(existsSync(path)).toBe(true);
  const stop = keepCards(config, store, slack.client, () => false);
  await vi.waitFor(() => expect(existsSync(path)).toBe(false));
  stop();
  expect(slack.postMessage).toHaveBeenCalledTimes(2);
  expect(slack.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Proposal refused: proposal_invalid',
    channel: event.channel, thread_ts: event.thread }));
  expect(store.pendingEvents()).toEqual([]);
});

it('a refusal without a valid Slack timestamp keeps the file and the request for retry', async () => {
  const { update } = slackClient();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const path = join(propose({ 'a.json': '{' }), 'a.json');
  store.noteEvent(event);
  for (const response of [{}, { ts: 'invalid' }]) {
    await collect(config, store, { chat: { update, postMessage: async () => response } }, event);
    expect(existsSync(path)).toBe(true);
    expect(store.pendingEvents()).toMatchObject([event]);
    expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'refusal_reply_failed', error: 'slack_send_failed' }));
  }
});

it('a stop after the reply leaves one card for the next runtime on the same database', async () => {
  const slack = slackClient();
  const state = new State(config);
  const runtime = new Runtime(config, state, async () => {
    propose({ 'a.json': comment });
    return { reply: 'The card follows.', served: 'm' };
  }, async () => { void runtime.stop(); }, async () => [], offer(slack.client));
  expect(await runtime.receive(envelope(event.event_id), new AbortController().signal)).toMatchObject({ status: 'delivered' });
  expect(slack.postMessage).not.toHaveBeenCalled();
  state.close();
  store.close();
  store = new Proposals(config.state_path);
  const reopened = new State(config);
  const restarted = new Runtime(config, reopened, vi.fn(), vi.fn(), async () => [], offer(slack.client));
  await restarted.recover();
  const stop = keepCards(config, store, slack.client, (id) => restarted.isRunning(id), 5);
  await vi.waitFor(() => expect(pending().card_ts).toBe('200.000001'));
  stop();
  reopened.close();
  expect(slack.postMessage).toHaveBeenCalledTimes(1);
  expect(slack.postMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: event.channel, thread_ts: event.thread }));
  expect(store.pendingEvents()).toEqual([]);
});

it('a card pass and a duplicate delivery leave a running model’s files alone', async () => {
  const slack = slackClient();
  const state = new State(config);
  const signal = new AbortController().signal;
  const runtime = new Runtime(config, state, async () => {
    const path = join(propose({ 'a.json': comment }), 'a.json');
    expect(store.pendingEvents()).toMatchObject([event]);
    await runtime.receive(envelope(event.event_id), signal);
    const take = vi.spyOn(store, 'takeIntake');
    const stop = keepCards(config, store, slack.client, (id) => runtime.isRunning(id));
    stop();
    expect(take).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
    return { reply: 'ok', served: 'm' };
  }, vi.fn(), async () => [], offer(slack.client));
  expect(await runtime.receive(envelope(event.event_id), signal)).toMatchObject({ status: 'delivered' });
  state.close();
  expect(slack.postMessage).toHaveBeenCalledTimes(1);
});

it('a day-old intake expires once without touching the files or renewing on a duplicate note', () => {
  const path = join(propose({ 'a.json': comment }), 'a.json');
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  store.noteEvent(event, Date.now() - 86_400_001);
  store.noteEvent(event);
  const slack = slackClient();
  keepCards(config, store, slack.client, () => false)();
  expect(store.pendingEvents()).toEqual([]);
  expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'proposal_intake_expired', event_id: event.event_id });
  expect(existsSync(path)).toBe(true);
});

it('an unreadable folder is retried without blocking a missing folder or another card', async () => {
  const slack = slackClient();
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  propose({ 'a.json': comment }, 'valid');
  const dir = proposalDir(config, event.event_id);
  writeFileSync(dir, '');
  for (const event_id of [event.event_id, 'missing', 'valid']) store.noteEvent({ ...event, event_id });
  const stop = keepCards(config, store, slack.client, () => false, 5);
  await vi.waitFor(() => expect(pending().card_ts).toBe('200.000001'));
  expect(store.pendingEvents()).toMatchObject([event]);
  expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'proposal_intake_failed', event_id: event.event_id }));
  rmSync(dir);
  propose({ 'a.json': comment });
  await vi.waitFor(() => expect(store.pendingEvents()).toEqual([]));
  stop();
  expect(slack.postMessage).toHaveBeenCalledTimes(2);
});

it('a failed card pass logs a fixed error and doubles the wait', async () => {
  vi.useFakeTimers();
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const events = vi.spyOn(store, 'pendingEvents').mockImplementationOnce(() => { throw new Error('private'); });
  const stop = keepCards(config, store, slackClient().client, () => false, 5);
  try {
    await vi.advanceTimersByTimeAsync(9);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'card_pass_failed', error: 'unexpected_error' }));
    expect(JSON.stringify(error.mock.calls)).not.toContain('private');
    expect(events).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    vi.useRealTimers();
  }
});

it('a card whose post failed is posted after a restart, with no new event, and a stopped loop posts nothing more', async () => {
  propose({ 'a.json': comment });
  const failing = slackClient();
  failing.postMessage.mockRejectedValueOnce(new Error('down'));
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  await collect(config, store, failing.client, event);
  store.close();
  store = new Proposals(config.state_path);
  const slack = slackClient();
  const stop = keepCards(config, store, slack.client, () => false, 5);
  await vi.waitFor(() => expect(pending().card_ts).toBe('200.000001'));
  stop();
  expect(slack.postMessage).toHaveBeenCalledWith(expect.objectContaining({ channel: 'CWORK', thread_ts: '100.000001' }));
  store.add('Ev-2', JSON.stringify({ ...comment, number: 8 }), event, Date.now(), Date.now() + 60_000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(slack.postMessage).toHaveBeenCalledTimes(1);
});

it('a card is posted on the interval once Slack recovers, and a card missing past ten minutes is logged as an error', async () => {
  propose({ 'a.json': comment });
  const slack = slackClient();
  slack.postMessage.mockRejectedValue(new Error('down'));
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  await collect(config, store, slack.client, event, Date.now() - 11 * 60_000);
  expect(error).not.toHaveBeenCalled();
  const stop = keepCards(config, store, slack.client, () => false, 5, 20);
  await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.objectContaining({ event: 'card_missing',
    reason: 'card_not_posted', proposal: pending().id, age_seconds: expect.any(Number) })));
  slack.postMessage.mockImplementation(async () => ({ ts: '300.000001' }));
  await vi.waitFor(() => expect(pending().card_ts).toBe('300.000001'));
  stop();
});

it('with unattended on, only listed kinds post without a tap, with the header, up to the hourly backstop', async () => {
  config.approvals!.unattended = { enabled: true, kinds: ['github_issue_comment'], max_per_hour: 2,
    tag: 'agent-instruction', attribution: 'not an approval' };
  const listed = { ...comment, body: 'Next step.' };
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const now = Date.now();
  const slack = await offered({ 'a.json': listed, 'b.json': { ...listed, kind: 'github_pr_comment' },
    'c.json': { ...listed, body: 'Two.' }, 'd.json': { ...listed, body: 'Three.' } }, now);
  const send = vi.fn<GitHub['post']>(async () => 'https://github.example/x');
  await act(config, store, gh(send), slack.client);
  const [first] = rows() as [Row];
  expect(send.mock.calls.map(([action]) => action)).toEqual([
    { ...listed, body: `agent-instruction ${first.id} · hash ${first.sha256} · not an approval\n\nNext step.` },
    { ...listed, body: expect.stringMatching(/^agent-instruction [0-9a-f]{32} · hash [0-9a-f]{64} · not an approval\n\nTwo\.$/) },
  ]);
  expect(slack.postMessage.mock.calls.filter(([call]) => shown(call.blocks!).includes('proposal_approve'))).toHaveLength(2);
  expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('Approved by the unattended issue policy, without a tap.');
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'backstop_hit', backstop: 'unattended_max_per_hour', limit: 2 }));
  // An hour later the backstop has room again.
  await offered({ 'e.json': { ...listed, body: 'Four.' } }, now + 3_600_001);
  expect(pending()).toMatchObject({ status: 'approved', decided_by: 'unattended' });
});

it('a GitHub write proposed without a write token is refused at intake, so no tap can approve one', async () => {
  const { github_token_file: _file, ...rest } = config.approvals!;
  void _file;
  config.approvals = rest;
  config.leads = { tracks: [{ runner: 'routine', repo: 'example/queue', number: 3, fire_url: 'https://fire.example/x',
    token_file: join(folder, 'routine') }], authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40 };
  const slack = await offered({ 'a.json': comment, 'b.json': { kind: 'lead_start', repo: 'example/queue', number: 3 } });
  expect(slack.postMessage.mock.calls.map(([args]) => args.text)).toContain('Proposal refused: kind_not_enabled');
  expect(store.expire(Number.MAX_SAFE_INTEGER).map((row) => row.kind)).toEqual(['lead_start']);
});

it('a GitHub write approved before its token was removed is refused unsent, never left stuck or reported unknown', async () => {
  const slack = await offered({ 'a.json': comment });
  const row = pending();
  decide(config, store, click(row));
  expect(await act(config, store, undefined, slack.client)).toBe(false);
  expect(store.get(row.id)).toMatchObject({ status: 'failed', error: 'github_token_missing' });
  expect(await act(config, store, undefined, slack.client)).toBe(true);
});

it('only a serving model is told its proposal folder, ahead of the person\'s words, and only kinds intake admits', async () => {
  config.bash = { workdir: folder, max_steps: 1 } as Config['bash'];
  const seen: string[] = [];
  const model: Router = async (turns) => { seen.push(turns.at(-1)!.content); return { reply: 'ok', served: 'm' }; };
  const state = new State(config);
  await new Runtime(config, state, model, async () => {}, async () => [], offer(slackClient().client)).receive(envelope('Ev-1'), new AbortController().signal);
  await new Runtime(config, state, model, async () => {}, async () => []).receive(envelope('Ev-2'), new AbortController().signal);
  state.close();
  expect(seen[0]).toMatch(new RegExp(`^\\[Program note.*${proposalDir(config, 'Ev-1')}.*\\]\\n\\n.*hi$`, 's'));
  expect(seen[0]).toContain('github_issue_create {repo, title, body, labels?, milestone?, parent?}');
  expect(seen[0]).toContain('github_issue_edit {repo, number, body?, labels_add?, labels_remove?, milestone?, parent?, state?, reason?}');
  expect(seen[0]).not.toContain('lead_start');
  expect(seen[1]).not.toContain('Program note');
  const { github_token_file: _file, ...rest } = config.approvals!;
  void _file;
  expect(proposalNote({ ...config, approvals: rest }, 'Ev-1')).toBe('');
  expect(proposalNote({ ...config, bash: { workdir: join(folder, 'elsewhere') } as Config['bash'] }, 'Ev-1')).toBe('');
});

const issueEdit = { kind: 'github_issue_edit', repo: comment.repo, number: 7 };
const create = { kind: 'github_issue_create', repo: comment.repo, title: 'T', body: '' };

it('existing issue writes keep their stored bytes and proposal ids', async () => {
  await offered({ 'a.json': create, 'b.json': { labels_add: ['ready'], ...issueEdit } });
  expect(rows().map((row) => row.content)).toEqual([
    JSON.stringify({ ...create, labels: [] }), JSON.stringify({ ...issueEdit, labels_add: ['ready'] })]);
});

it('parent_in_a_foreign_repository', async () => {
  const slack = await offered({ 'a.json': { ...create, parent: 'example/other#1' } });
  expect(rows()).toEqual([]);
  expect(slack.postMessage.mock.calls[0]![0].text).toBe('Proposal refused: repo_not_allowed');
});

it('reason_without_a_close', async () => {
  await offered({ 'a.json': { ...issueEdit, reason: 'completed' },
    'b.json': { ...issueEdit, state: 'open', reason: 'not_planned' } });
  expect(rows()).toEqual([]);
});

it('invalid parents and milestones cannot reach approval', async () => {
  await offered({ 'a.json': { ...create, milestone: '' }, 'b.json': { ...issueEdit, milestone: 'x'.repeat(101) },
    'c.json': { ...issueEdit, parent: 'example/queue#0' }, 'd.json': { ...create, parent: 'example/queue#1#2' } });
  expect(rows()).toEqual([]);
});

it('approved_text_hides_a_close', async () => {
  await offered({ 'a.json': { ...issueEdit, state: 'closed', reason: 'completed' } });
  const rendered = card(pending());
  for (const text of [rendered.text, shown(rendered.blocks)]) expect(text).toContain('State: closed (completed)');
});

it('a token cannot silently drop host fields or send a partial edit', async () => {
  const slack = await offered({ 'a.json': { ...create, parent: 'example/queue#1' },
    'b.json': { ...issueEdit, milestone: '' }, 'c.json': { ...issueEdit, body: 'new', state: 'open' } });
  for (const row of rows()) decide(config, store, click(row));
  const github = { target: vi.fn(), post: vi.fn() };
  expect(await act(config, store, github, slack.client)).toBe(false);
  expect(rows().map((row) => row.error)).toEqual(['host_required', 'host_required', 'host_required']);
  expect(github.target).not.toHaveBeenCalled();
  expect(github.post).not.toHaveBeenCalled();
});

describe('host writes', () => {
  const edit = { ...comment, kind: 'github_issue_edit', labels_add: ['ready'], labels_remove: ['old'] };
  const request = (row: Row) => join(folder, `write-${row.id}.json`);
  const result = (row: Row, fields: object) =>
    writeFileSync(join(folder, `outcome-${row.id}.json`), JSON.stringify({ proposal: row.id, ...fields }));

  beforeEach(() => {
    delete config.approvals!.github_token_file;
    config.approvals!.unattended = { enabled: true, kinds: ['github_issue_create', 'github_issue_comment'],
      max_per_hour: 1, tag: 'agent', attribution: 'agent text' };
    config.leads = { tracks: [{ runner: 'api', repo: comment.repo, number: 12 }], authors: ['lead-bot'],
      silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
        out_path: folder, workdir: join(folder, 'work'), max_steps: 50 } };
  });

  const start = { kind: 'unit_start', unit: 'example.service' };

  it('a unit that nobody allowed gets a card', async () => {
    config.approvals!.units = ['other.service'];
    const slack = await offered({ 'a.json': start });
    expect(rows()).toEqual([]);
    expect(slack.postMessage.mock.calls.map(([args]) => [args.text, args.blocks]))
      .toEqual([['Proposal refused: unit_not_allowed', undefined]]);
  });

  it('only listed units are advertised and the card binds the tap to the unit and its bounded explanation', async () => {
    config.bash = { workdir: folder, max_steps: 1 } as Config['bash'];
    expect(proposalNote(config, event.event_id)).not.toContain('unit_start');
    config.approvals!.units = [start.unit, 'other.service'];
    const note = proposalNote(config, event.event_id);
    expect(note).toContain('unit_start {unit, why?}');
    expect(note).toContain('example.service, other.service');
    const why = '<@UBOSS>'.padEnd(300, 'x');
    await offered({ 'a.json': { ...start, why }, 'b.json': { ...start, why: why + 'x' }, 'c.json': { ...start, repo: comment.repo } });
    expect(rows()).toHaveLength(1);
    const row = pending();
    expect(row.status).toBe('pending');
    expect(card(row).text).toBe('Start example.service on the server');
    expect(shown(card(row).blocks)).toContain('Why: &lt;@UBOSS&gt;');
  });

  it('a unit removed after approval cannot start and a failed card update is retried', async () => {
    config.approvals!.units = [start.unit];
    const slack = await offered({ 'a.json': start });
    const row = pending();
    decide(config, store, click(row));
    config.approvals!.units = [];
    slack.update.mockRejectedValueOnce(new Error('down'));
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'failed', error: 'unit_not_allowed' });
    expect(existsSync(join(folder, `unit-${row.id}.json`))).toBe(false);
    await showAll(config, store, slack.client);
    await showAll(config, store, slack.client);
    expect(slack.update).toHaveBeenCalledTimes(2);
    expect(shown(slack.update.mock.calls[1]![0].blocks!)).toContain('Failed: unit_not_allowed');
  });

  it('removing the host configuration cannot strand a unit outcome already queued', async () => {
    config.approvals!.units = [start.unit];
    const slack = await offered({ 'a.json': start });
    const row = pending();
    decide(config, store, click(row));
    await act(config, store, undefined, slack.client);
    delete config.leads;
    delete config.approvals!.units;
    result(row, { outcome: 'done', state: 'finished' });
    await keepShowing(config, slack.client)();
    expect(store.get(row.id)).toMatchObject({ status: 'done', unit_state: 'finished' });
    expect(shown(slack.update.mock.calls[0]![0].blocks!)).toContain('finished');
  });

  it.each(['unit_failed', 'unit_unread', 'unit_not_allowed'])('the card says done while the job failed (%s)', async (reason) => {
    config.approvals!.units = [start.unit];
    const slack = await offered({ 'a.json': start });
    const row = pending();
    decide(config, store, click(row));
    await act(config, store, undefined, slack.client);
    result(row, { outcome: 'failed', reason });
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'failed', error: reason });
    expect(shown(slack.update.mock.calls[0]![0].blocks!)).toContain(`Failed: ${reason}`);
  });

  it('close_is_dropped_on_the_way', async () => {
    const change = { state: 'closed', reason: 'not_planned' };
    const slack = await offered({ 'edit.json': { ...issueEdit, ...change } });
    const row = pending();
    decide(config, store, click(row));
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(JSON.parse(readFileSync(request(row), 'utf8')).action).toEqual({ kind: 'edit_issue', number: 7, ...change });
  });

  it('a new issue keeps its milestone and parent and an empty milestone clears it', async () => {
    config.approvals!.repos.push('example/tracks');
    const fields = { milestone: 'Week & team', parent: 'example/tracks#1' };
    const slack = await offered({ 'a.json': { ...create, ...fields }, 'b.json': { ...issueEdit, milestone: '' } });
    const [opened, cleared] = rows();
    expect(shown(card(opened!).blocks)).toContain('Milestone: Week &amp; team');
    expect(shown(card(opened!).blocks)).toContain('Parent: example/tracks#1');
    expect(shown(card(cleared!).blocks)).toContain('Remove milestone');
    decide(config, store, click(cleared!));
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(JSON.parse(readFileSync(request(opened!), 'utf8')).action).toMatchObject(fields);
    expect(JSON.parse(readFileSync(request(cleared!), 'utf8')).action.milestone).toBe('');
  });

  it('a parent repository removed after approval prevents host publication', async () => {
    config.approvals!.repos.push('example/tracks');
    const slack = await offered({ 'edit.json': { ...issueEdit, parent: 'example/tracks#1' } });
    const row = pending();
    decide(config, store, click(row));
    config.approvals!.repos.pop();
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)?.error).toBe('repo_not_allowed');
    expect(existsSync(request(row))).toBe(false);
  });

  it('unattended_issue_runs_without_tap', async () => {
    const body = 'x'.repeat(60_000);
    const slack = await offered({ 'a.json': { kind: 'github_issue_create', repo: comment.repo, title: 'T', body } });
    const row = pending();
    expect(row).toMatchObject({ status: 'approved', decided_by: 'unattended' });
    expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).not.toMatch(/inbox|proposal_approve/);
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(JSON.parse(readFileSync(request(row), 'utf8'))).toEqual({ proposal: row.id, repo: comment.repo, target: 'issue',
      action: { kind: 'create_issue', title: 'T', body, labels: [] },
      attribution: `agent ${row.id} · hash ${row.sha256} · agent text` });
    expect(store.get(row.id)?.status).toBe('approved');
  });

  it('the serving process hands an approved write to the host and shows its outcome, with nobody running act', async () => {
    const slack = await offered({ 'a.json': comment });
    const row = pending();
    const stop = keepShowing(config, slack.client, 5);
    try {
      await vi.waitFor(() => expect(existsSync(request(row))).toBe(true));
      const url = 'https://github.example/example/queue/issues/7';
      result(row, { outcome: 'done', url });
      await vi.waitFor(() => expect(store.get(row.id)).toMatchObject({ status: 'done', url }));
      await vi.waitFor(() => expect(slack.postMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ thread_ts: row.card_ts, text: expect.stringContaining(url) })));
    } finally {
      await stop();
    }
  });

  it('unattended_kind_backstop', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
    await offered({ 'a.json': comment, 'b.json': { kind: 'github_issue_create', repo: comment.repo, title: 'T', body: '' } });
    expect(rows().map((row) => row.status)).toEqual(['approved', 'pending']);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'backstop_hit' }));
  });

  it('unlisted_kind_waits', async () => {
    const slack = await offered({ 'edit.json': edit });
    const row = pending();
    expect(row.status).toBe('pending');
    const blocks = shown(slack.postMessage.mock.calls[0]![0].blocks!);
    for (const text of ['proposal_approve', 'Add label: ready', 'Remove label: old']) expect(blocks).toContain(text);
    await act(config, store, undefined, slack.client);
    expect(existsSync(request(row))).toBe(false);
    decide(config, store, click(row));
    await act(config, store, undefined, slack.client);
    expect(JSON.parse(readFileSync(request(row), 'utf8'))).toEqual({ proposal: row.id, repo: comment.repo, target: 'issue',
      action: { kind: 'edit_issue', number: 7, body: edit.body, labels_add: ['ready'], labels_remove: ['old'] } });
  });

  it.each(['issue', 'pull_request'])('write_outcome_marks_row for %s comment links', async (target) => {
    const pr = target === 'pull_request';
    const slack = await offered({ 'a.json': { ...comment, kind: pr ? 'github_pr_comment' : comment.kind } });
    const row = pending();
    if (pr) decide(config, store, click(row));
    await act(config, store, undefined, slack.client);
    expect(JSON.parse(readFileSync(request(row), 'utf8'))).toMatchObject({ target, action: { kind: 'comment', number: 7 } });
    rmSync(request(row));
    delete config.approvals!.unattended;
    config.approvals!.repos = ['example/other'];
    await act(config, store, undefined, slack.client);
    expect(existsSync(request(row))).toBe(false);
    const url = `https://github.example/example/queue/${pr ? 'pull' : 'issues'}/7#issuecomment-123456789`;
    result(row, { outcome: 'done', url });
    const send = vi.fn<GitHub['post']>();
    await Promise.all([act(config, store, gh(send), slack.client), act(config, store, undefined, slack.client)]);
    expect(send).not.toHaveBeenCalled();
    expect(store.get(row.id)).toMatchObject({ status: 'done', url });
    expect(slack.update).toHaveBeenCalledTimes(1);
    expect(slack.postMessage).toHaveBeenCalledTimes(2);
    expect(slack.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ thread_ts: row.card_ts, text: expect.stringContaining(url) }));
  });

  it('write_outcome_marks_row', async () => {
    const slack = await offered({ 'a.json': comment });
    const row = pending();
    await act(config, store, undefined, slack.client);
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
    result(row, { outcome: 'failed', reason: '<!channel> secret' });
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    expect(store.get(row.id)?.status).toBe('approved');
    result(row, { outcome: 'failed', reason: 'target_type_mismatch' });
    slack.update.mockRejectedValueOnce(new Error('down'));
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'failed', error: 'target_type_mismatch' });
    slack.postMessage.mockRejectedValueOnce(new Error('down'));
    expect(await showAll(config, store, slack.client)).toBe(false);
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    await showAll(config, store, slack.client);
    expect(slack.postMessage).toHaveBeenCalledTimes(3);
    expect(slack.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ thread_ts: row.card_ts,
      text: expect.stringContaining('target_type_mismatch') }));
  });

  it('a missing card and a malformed comment link cannot lose a later valid outcome', async () => {
    propose({ 'a.json': comment });
    const slack = slackClient();
    slack.postMessage.mockRejectedValueOnce(new Error('down'));
    vi.spyOn(log, 'warn').mockImplementation(() => log);
    await collect(config, store, slack.client, event);
    const row = pending();
    expect(row.card_ts).toBeNull();
    await act(config, store, undefined, slack.client);
    const url = 'https://github.example/example/queue/issues/7';
    result(row, { outcome: 'done', url: url + '#issuecomment-invalid' });
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)?.status).toBe('approved');
    result(row, { outcome: 'done', url: url + '#issuecomment-123' });
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    await collect(config, store, slack.client, event);
    expect(await showAll(config, store, slack.client)).toBe(true);
    expect(slack.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ thread_ts: store.get(row.id)!.card_ts,
      text: expect.stringContaining('#issuecomment-123') }));
  });

  it('a conflicting file is never adopted and a revoked write cannot be retried', async () => {
    const slack = await offered({ 'a.json': comment });
    const row = pending();
    writeFileSync(request(row), '{}');
    vi.spyOn(log, 'warn').mockImplementation(() => log);
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.hostDirectory(row.id)).toBeUndefined();
    rmSync(request(row));
    delete config.approvals!.unattended;
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)?.error).toBe('unattended_not_allowed');
    expect(existsSync(request(row))).toBe(false);
  });

  it('a crash before rename leaves an unsent write subject to the current policy', async () => {
    const slack = await offered({ 'a.json': comment });
    const row = pending();
    const staged = join(folder, '.staged');
    writeFileSync(staged, 'incomplete');
    const db = new DatabaseSync(config.state_path);
    db.prepare('INSERT INTO host_writes (id, directory, staged) VALUES (?, ?, ?)').run(row.id, folder, staged);
    db.close();
    config.approvals!.unattended!.kinds = [];
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)?.error).toBe('unattended_not_allowed');
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(request(row))).toBe(false);
  });

  it('a host claim blocks a direct executor still checking the target', async () => {
    const slack = await offered({ 'a.json': comment });
    const row = pending();
    const send = vi.fn<GitHub['post']>();
    const direct: GitHub = { post: send, target: async () => {
      await act(config, store, undefined, slack.client);
      return 'issue';
    } };
    await act(config, store, direct, slack.client);
    expect(send).not.toHaveBeenCalled();
    expect(store.get(row.id)?.status).toBe('approved');
    expect(existsSync(request(row))).toBe(true);
  });

  it('serve warns once when no executor takes a write', async () => {
    const slack = await offered({ 'a.json': comment });
    const row = pending();
    const late = row.decided_at! + 11 * 60_000;
    await showAll(config, store, slack.client, late);
    await showAll(config, store, slack.client, late);
    expect(slack.postMessage).toHaveBeenCalledTimes(2);
    expect(slack.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ thread_ts: row.card_ts,
      text: expect.stringContaining('posted on GitHub yet') }));
  });
});

it('a card approves an ambiguous, invalid or overlong sprint', async () => {
  const track = { runner: 'api' as const, repo: 'example/queue', number: 7 };
  config.leads = { tracks: [track], authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40 };
  const start = { kind: 'lead_start', repo: track.repo, number: track.number, until: '2027-01-10' };
  const slack = await offered({
    'a.json': start, 'b.json': { ...start, runs: 1 }, 'c.json': { ...start, until: '2027-01-11' },
    'd.json': { ...start, until: '2026-12-26' }, 'e.json': { ...start, until: '2026-12-32' },
    'f.json': { ...start, until: '2027-01-01T00:00:00Z' },
  }, Date.parse('2026-12-27T23:59:59Z'));
  expect(slack.postMessage.mock.calls.filter(([line]) => line.text === 'Proposal refused: proposal_invalid')).toHaveLength(5);
  expect(rows()).toHaveLength(1);
  expect(JSON.parse(pending().content)).toEqual(start);
  expect(shown(card(pending()).blocks)).toContain('Until Sunday, January 10. It runs only when something in the track needs it.');
});

describe('one card for the leads of several tracks', () => {
  const now = Date.parse('2027-01-01T12:00:00Z');
  const tracks = [{ repo: 'example/queue', number: 7, name: 'Alert <sorter>', goal: 'Sort every alert' },
    { repo: 'example/queue', number: 8 }, { repo: 'example/queue', number: 9, name: 'Reports' }];
  const starts = { kind: 'lead_starts', until: '2027-01-10', tracks };
  beforeEach(() => {
    config.leads = { tracks: [7, 8, 9].map((number) => ({ runner: 'api' as const, repo: 'example/queue', number })),
      authors: ['lead-bot'], silent_minutes: 60, max_live: 3, max_runs_per_day: 40 };
    vi.spyOn(log, 'warn').mockImplementation(() => log);
  });

  const start = { kind: 'lead_start', ...tracks[0] };
  const link = (ts: string) => `https://chat.example/archives/${event.channel}/p${ts.replace('.', '')}`;

  it('links each individual lead card once and skips the batch card', async () => {
    propose({ 'a.json': { ...starts, tracks: tracks.slice(0, 2) } });
    const getPermalink = vi.fn(async ({ message_ts }: { message_ts: string }) => ({ permalink: link(message_ts) }));
    const client = { chat: { ...slackClient().client.chat, getPermalink } };
    await collect(config, store, client, event, now);
    expect(getPermalink).not.toHaveBeenCalled();
    decide(config, store, click(pending()), now);
    await collect(config, store, client, event, now);
    const timestamps = ['200.000002', '200.000003'];
    expect(getPermalink.mock.calls).toEqual(timestamps.map((message_ts) => [{ channel: event.channel, message_ts }]));
    expect(store.approved('lead_start')).toMatchObject(timestamps.map((card_ts) => ({ card_ts, card_permalink: link(card_ts) })));
  });

  it('a missing timestamp retries the post, but a missing lookup method does not', async () => {
    propose({ 'a.json': start });
    const { client, postMessage } = slackClient();
    const getPermalink = vi.fn();
    await collect(config, store, { chat: { ...client.chat, postMessage: async () => ({}), getPermalink } }, event, now);
    expect(pending()).toMatchObject({ card_ts: null, card_permalink: null });
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'card_post_failed' }));
    await collect(config, store, client, event, now);
    await collect(config, store, { chat: { ...client.chat, getPermalink } }, event, now);
    expect(pending()).toMatchObject({ card_ts: '200.000001', card_permalink: null });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(getPermalink).not.toHaveBeenCalled();
  });

  it('a failed lookup keeps the timestamp and never retries either Slack call', async () => {
    propose({ 'a.json': start });
    const postMessage = vi.fn(async () => ({ ts: '100.000001' }));
    let atLookup: Row | undefined;
    const getPermalink = vi.fn(async () => {
      atLookup = pending();
      throw new Error('outside text');
    });
    const client = { chat: { postMessage, getPermalink, update: vi.fn() } };
    for (let i = 0; i < 3; i++) await collect(config, store, client, event, now);
    expect(atLookup).toMatchObject({ card_ts: '100.000001', card_permalink: null });
    expect(pending()).toEqual(atLookup);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(getPermalink).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('outside text');
  });

  it('migration skips old starts even if one still needs its card', async () => {
    const posted = store.add('posted', JSON.stringify(start), event, now, now + 1000)!;
    store.setCard(posted.id, '100.000001');
    store.add('waiting', JSON.stringify(start), event, now, now + 1000);
    store.close();
    const db = new DatabaseSync(config.state_path);
    db.exec('ALTER TABLE proposals DROP COLUMN card_permalink; ALTER TABLE proposals DROP COLUMN lookup_permalink');
    db.close();
    store = new Proposals(config.state_path);
    const getPermalink = vi.fn();
    await collect(config, store, { chat: { ...slackClient().client.chat, getPermalink } }, event, now);
    expect(rows()).toMatchObject([{ card_ts: '100.000001', card_permalink: null }, { card_ts: '200.000001', card_permalink: null }]);
    expect(getPermalink).not.toHaveBeenCalled();
  });

  it('a late lookup cannot attach the old link to a replacement card', async () => {
    propose({ 'a.json': start });
    const getPermalink = async () => {
      store.setCard(pending().id, '101.000001');
      return { permalink: link('100.000001') };
    };
    await collect(config, store, { chat: { postMessage: async () => ({ ts: '100.000001' }), getPermalink, update: vi.fn() } }, event, now);
    expect(pending()).toMatchObject({ card_ts: '101.000001', card_permalink: null });
  });

  it.each(['', 'http://chat.example/card', 'https://', 'https://chat.example/bad link', 'https://user@chat.example/card',
    'https://chat.example/a\u0000b', 'https://chat.example/%xx', 'https://chat.example/a"b'])(
    'a bad permalink leaves the posted card unlinked (%s)', async (permalink) => {
      propose({ 'a.json': start });
      await collect(config, store, { chat: { ...slackClient().client.chat, getPermalink: async () => ({ permalink }) } }, event, now);
      expect(pending()).toMatchObject({ card_ts: '200.000001', card_permalink: null });
    });

  it('one bad track among good ones is refused whole, before anything is stored', async () => {
    // The config may list one issue under two spellings.
    config.approvals!.repos.push('Example/queue');
    config.leads!.tracks.push({ runner: 'api', repo: 'Example/queue', number: 7 });
    config.leads!.tracks.push({ runner: 'routine', repo: 'example/queue', number: 10, fire_url: 'https://routine.example', token_file: 't' });
    const first = tracks[0]!;
    const bad = (track: object) => ({ ...starts, tracks: [first, track] });
    const slack = await offered({ 'a.json': bad({ repo: 'example/queue', number: 99 }), 'b.json': bad({ ...first, repo: 'Example/queue' }),
      'c.json': bad({ repo: 'example/queue', number: 10 }), 'd.json': bad({ repo: 'example/other', number: 7 }),
      'e.json': bad({ repo: 'example/queue', number: 8, name: 'Two\nlines' }), 'f.json': { ...starts, tracks: [first] },
      'g.json': { ...starts, until: '2027-01-16' } }, now);
    expect(slack.postMessage.mock.calls.map(([args]) => args.text.replace('Proposal refused: ', ''))).toEqual(['track_not_listed',
      'proposal_invalid', 'proposal_invalid', 'repo_not_allowed', 'proposal_invalid', 'proposal_invalid', 'proposal_invalid']);
    expect(rows()).toEqual([]);
  });

  it('a tap by a stranger, a rejection, a second tap or a failed insert makes no start', async () => {
    await offered({ 'a.json': starts, 'b.json': { ...starts, until: '2027-01-09' } }, now);
    const [one, two] = rows() as [Row, Row];
    expect(decide(config, store, click(one, { user: 'UREADER' }), now)).toBeUndefined();
    expect(decide(config, store, click(two, { action: 'proposal_reject' }), now)).toMatchObject({ status: 'rejected' });
    expect(rows()).toHaveLength(2);
    // The third start cannot be stored, so neither the first two nor the decision remain.
    const db = new DatabaseSync(config.state_path);
    db.exec(`CREATE TRIGGER broken BEFORE INSERT ON proposals WHEN json_extract(NEW.content, '$.number') = 9
      BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    expect(() => decide(config, store, click(one), now)).toThrow('broken');
    expect(rows().map((row) => row.status).sort()).toEqual(['pending', 'rejected']);
    db.exec('DROP TRIGGER broken');
    db.close();
    expect(decide(config, store, click(one), now)).toMatchObject({ status: 'done', decided_by: 'UAPPROVER' });
    expect(decide(config, store, click(one), now)).toBeUndefined();
    expect(rows()).toHaveLength(5);
    expect(store.approved('act')).toEqual([]);
  });

  it('the cards hide a track, its goal or the day', async () => {
    const slack = await offered({ 'a.json': starts }, now);
    const sections = (row: Row) => (card(row).blocks as { type: string; text: { text: string } }[])
      .filter((block) => block.type === 'section').map((block) => block.text.text).join('\n').split('\n');
    expect(slack.postMessage).toHaveBeenCalledTimes(1);
    expect(sections(pending())).toEqual(['Start 3 leads, until Sunday, January 10',
      'example/queue#7 · Alert &lt;sorter&gt; · Goal: Sort every alert', 'example/queue#8', 'example/queue#9 · Reports',
      'Each runs only when something in its track needs it.']);
    decide(config, store, click(pending()), now);
    const [named, unnamed] = store.approved('lead_start') as [Row, Row];
    expect(sections(named).slice(0, 2)).toEqual(['Lead of Alert &lt;sorter&gt;, until Sunday, January 10', 'Goal: Sort every alert']);
    expect(card(named).text).toBe('Lead of Alert &lt;sorter&gt;, until Sunday, January 10 in example/queue');
    expect(sections(unnamed)[0]).toBe('Start a run of a track lead');
  });

  it('a long card cuts a track line between two sections', async () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ repo: 'example/queue', number: 12340 + i, name: '&'.repeat(60), goal: 'g'.repeat(195) }));
    config.leads!.tracks = many.map(({ repo, number }) => ({ runner: 'api', repo, number }));
    await offered({ 'a.json': { ...starts, tracks: many } }, now);
    const sections = (card(pending()).blocks as { type: string; text: { text: string } }[])
      .filter((block) => block.type === 'section').map((block) => block.text.text);
    expect(sections.length).toBeGreaterThan(1);
    expect(sections.every((text) => text.length <= 3000)).toBe(true);
    expect(sections.flatMap((text) => text.split('\n')).slice(1, -1)).toEqual(many.map(({ number }) =>
      `example/queue#${number} · ${'&amp;'.repeat(60)} · Goal: ${'g'.repeat(195)}`));
  });

  it('the program note names the kind with its track fields only when two tracks can use it', () => {
    config.bash = { workdir: folder, max_steps: 1 } as Config['bash'];
    expect(proposalNote(config, 'Ev-1')).toContain('lead_starts {until, tracks} (one card for 2 to 10 tracks, each {repo, number, name?, goal?})');
    config.leads!.tracks.length = 1;
    expect(proposalNote(config, 'Ev-1')).not.toContain('lead_starts');
  });
});
