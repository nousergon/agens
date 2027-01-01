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
  const update = vi.fn<(args: { ts: string; blocks: unknown[] }) => Promise<unknown>>(async () => ({ ok: true }));
  return { postMessage, update, client: { chat: { postMessage, update } } };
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
    async () => [], (admitted) => collect(config, store, slack.client, admitted));
  const envelope = (id: string) => ({ team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE', event_id: id,
    event: { type: 'app_mention', user: 'UREADER', channel: 'CWORK', text: '<@UBOT> hi', ts: '100.000001', thread_ts: '100.000001' } });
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
    async () => [], async () => { throw new Error('boom'); });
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

it('a card whose post failed is posted after a restart, with no new event, and a stopped loop posts nothing more', async () => {
  propose({ 'a.json': comment });
  const failing = slackClient();
  failing.postMessage.mockRejectedValueOnce(new Error('down'));
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  await collect(config, store, failing.client, event);
  store.close();
  store = new Proposals(config.state_path);
  const slack = slackClient();
  const stop = keepCards(store, slack.client, 5);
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
  const stop = keepCards(store, slack.client, 5, 20);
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
  const envelope = (id: string) => ({ team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE', event_id: id,
    event: { type: 'app_mention', user: 'UREADER', channel: 'CWORK', text: '<@UBOT> hi', ts: '100.000001', thread_ts: '100.000001' } });
  const state = new State(config);
  await new Runtime(config, state, model, async () => {}, async () => [], async () => {}).receive(envelope('Ev-1'), new AbortController().signal);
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
    expect(shown(slack.update.mock.calls[1]![0].blocks)).toContain('Failed: unit_not_allowed');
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
    expect(shown(slack.update.mock.calls[0]![0].blocks)).toContain('finished');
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
    expect(shown(slack.update.mock.calls[0]![0].blocks)).toContain(`Failed: ${reason}`);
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

describe('lead starts of one answer', () => {
  const now = Date.parse('2026-12-27T12:00:00Z');
  const start = (number: number, name?: string) => ({ kind: 'lead_start', repo: 'example/queue', number, until: '2027-01-10', name });
  const cards = (slack: ReturnType<typeof slackClient>) => slack.postMessage.mock.calls.map(([args]) => args)
    .filter((args) => shown(args.blocks ?? []).includes('proposal_approve'));
  const sections = (blocks: unknown[]) => (blocks as { type: string; text?: { text: string } }[])
    .filter((block) => block.type === 'section').map((block) => block.text!.text);

  beforeEach(() => {
    config.leads = { tracks: Array.from({ length: 30 }, (_, n) => ({ runner: 'api' as const, repo: 'example/queue', number: n + 1 })),
      authors: ['lead-bot'], silent_minutes: 60, max_live: 4, max_runs_per_day: 40 };
    vi.spyOn(log, 'warn').mockImplementation(() => log);
  });

  it('one tap on a card with three starts decides exactly these, and only for an approver', async () => {
    const slack = await offered({ 'a.json': start(1, 'Alert <sorter>'), 'b.json': start(2), 'c.json': start(3, 'Docs'),
      'd.json': { ...start(4), until: '2027-01-09' }, 'e.json': { ...start(5), until: undefined }, 'f.json': comment }, now);
    expect(cards(slack)).toHaveLength(4);
    expect(cards(slack)[0]!.text).toBe('Start 3 leads, until Sunday, January 10');
    expect(sections(cards(slack)[0]!.blocks!)).toEqual(['Start 3 leads, until Sunday, January 10',
      'Alert &lt;sorter&gt; · example/queue#1', 'example/queue#2', 'Docs · example/queue#3',
      'Each runs only when something in its track needs it.']);
    const statuses = () => rows().map((row) => row.status);
    const first = rows()[0]!;
    expect(decide(config, store, click(first, { user: 'UREADER' }), now)).toBeUndefined();
    expect(statuses()).toEqual(Array(6).fill('pending'));
    decide(config, store, click(first), now);
    expect(statuses()).toEqual(['approved', 'approved', 'approved', 'pending', 'pending', 'pending']);
    expect(decide(config, store, click(first, { action: 'proposal_reject' }), now)).toBeUndefined();
    expect(statuses().slice(0, 3)).toEqual(Array(3).fill('approved'));
  });

  it('a card pass while a refusal waits for Slack does not split the other starts', async () => {
    const until = new Date().toISOString().slice(0, 10);
    propose({ 'a.json': { ...start(1), until }, 'b.json': { ...start(99), until }, 'c.json': { ...start(3), until } });
    const slack = slackClient();
    let stop = () => {};
    slack.postMessage.mockImplementationOnce(async () => {
      stop = keepCards(store, slack.client);
      return { ts: '100.000002' };
    });
    await collect(config, store, slack.client, event);
    stop();
    expect(slack.postMessage.mock.calls[0]![0].text).toBe('Proposal refused: track_not_listed');
    await vi.waitFor(() => expect(new Set(rows().map((row) => row.card_ts)).size).toBe(1));
    expect(cards(slack).map(({ blocks }) => sections(blocks!).slice(1, -1))).toEqual([['example/queue#1', 'example/queue#3']]);
  });

  it('a card pass of another process during intake sees no part of the answer', async () => {
    const other = new Proposals(config.state_path);
    const add = store.add.bind(store);
    const seen: number[] = [];
    vi.spyOn(store, 'add').mockImplementation((...args) => {
      const added = add(...args);
      seen.push(other.uncarded(now).length);
      return added;
    });
    try {
      const slack = await offered({ 'a.json': start(1), 'b.json': start(2), 'c.json': start(3) }, now);
      expect(seen).toEqual([0, 0, 0]);
      expect(cards(slack)).toHaveLength(1);
    } finally {
      other.close();
    }
  });

  it('more starts than fit are split without losing one, and a failed post keeps them together', async () => {
    propose(Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`${n}.json`, start(n + 1, '&'.repeat(60))])));
    const slack = slackClient();
    slack.postMessage.mockRejectedValueOnce(new Error('down'));
    await collect(config, store, slack.client, event, now);
    await collect(config, store, slack.client, event, now);
    expect(slack.postMessage.mock.calls.map(([args]) => args.text.split(',')[0]))
      .toEqual(['Start 25 leads', 'Start 5 leads', 'Start 25 leads']);
    expect(rows().every((row) => row.card_ts)).toBe(true);
    const texts = JSON.stringify(slack.postMessage.mock.calls[2]![0].blocks).match(/"text":"[^"]*"/g)!;
    expect(Math.max(...texts.map((text) => text.length - 9))).toBeLessThanOrEqual(3000);
  });

  it('a start stored after a stop gets a card of its own, and no tap on one decides the other', async () => {
    store.add(event.event_id, JSON.stringify(start(1)), event, now, now + 60_000);
    const slack = await offered({ 'b.json': start(2, 'Late') }, now + 1000);
    expect(cards(slack).map(({ blocks }) => sections(blocks!)[0])).toEqual([1, 2].map((number) => 'Start a run of a track lead\n'
      + `Repository: example/queue\nNumber: ${number}\nUntil Sunday, January 10. It runs only when something in the track needs it.`));
    decide(config, store, click(rows()[1]!), now + 2000);
    expect(rows().map((row) => row.status)).toEqual(['pending', 'approved']);
  });

  it('a name that could disguise its line is refused', async () => {
    await offered(Object.fromEntries(['', ' ', 'a\nb', 'a\u2028b', 'a\u202eb', 'x'.repeat(61)]
      .map((name, n) => [`${n}.json`, start(1, name)])), now);
    expect(rows()).toEqual([]);
  });
});
