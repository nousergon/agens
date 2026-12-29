import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockAction } from '@slack/bolt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, showAll } from '../src/act.js';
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
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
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
  expect(store.approved('github')).toEqual([]);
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

describe('unattended track inboxes', () => {
  const inbox = { kind: 'github_pr_comment', repo: 'example/queue', number: 7, body: 'Next step.' };

  it('with unattended off, even a listed inbox PR comment waits for a tap', async () => {
    config.approvals!.unattended = { enabled: false, inboxes: [{ repo: 'example/queue', number: 7 }], max_per_hour: 30,
      tag: 'agent-instruction', attribution: 'not an approval' };
    const slack = await offered({ 'a.json': inbox });
    expect(pending()).toMatchObject({ status: 'pending', decided_by: null });
    expect(log.info).toHaveBeenCalledWith({ event: 'proposal_offered', proposal: pending().id, kind: 'github_pr_comment',
      repo: 'example/queue', outcome: 'awaiting_tap' });
    expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('proposal_approve');
  });

  it('with unattended on, a listed inbox number in another allowed repository waits for a tap', async () => {
    config.approvals!.repos = ['example/queue', 'example/other'];
    config.approvals!.unattended = { enabled: true, inboxes: [{ repo: 'example/queue', number: 7 }], max_per_hour: 30,
      tag: 'agent-instruction', attribution: 'not an approval' };
    const slack = await offered({ 'a.json': { ...inbox, repo: 'example/other' } });
    expect(pending()).toMatchObject({ status: 'pending', decided_by: null, repo: 'example/other' });
    expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('proposal_approve');
  });

  it('with unattended on, only listed inbox PR comments post without a tap, with the header, up to the hourly backstop', async () => {
    config.approvals!.unattended = { enabled: true, inboxes: [{ repo: 'example/queue', number: 7 }], max_per_hour: 2,
      tag: 'agent-instruction', attribution: 'not an approval' };
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
    const now = Date.now();
    const slack = await offered({ 'a.json': inbox, 'b.json': { ...inbox, number: 8 }, 'c.json': { ...comment, number: 7 },
      'd.json': { ...inbox, body: 'Two.' }, 'e.json': { ...inbox, body: 'Three.' } }, now);
    const send = vi.fn<GitHub['post']>(async () => 'https://github.example/x');
    await act(config, store, gh(send, 'pull_request'), slack.client);
    const [first] = rows() as [Row];
    expect(send.mock.calls.map(([action]) => action)).toEqual([
      { ...inbox, body: `agent-instruction ${first.id} · hash ${first.sha256} · not an approval\n\nNext step.` },
      { ...inbox, body: expect.stringMatching(/^agent-instruction [0-9a-f]{32} · hash [0-9a-f]{64} · not an approval\n\nTwo\.$/) },
    ]);
    expect(slack.postMessage.mock.calls.filter(([call]) => shown(call.blocks!).includes('proposal_approve'))).toHaveLength(3);
    expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('Approved by a track inbox, without a tap.');
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'backstop_hit', backstop: 'unattended_max_per_hour', limit: 2 }));
    // An hour later the backstop has room again.
    await offered({ 'f.json': { ...inbox, body: 'Four.' } }, now + 3_600_001);
    expect(pending()).toMatchObject({ status: 'approved', decided_by: 'unattended' });
  });
});

it('a GitHub write proposed without a write token or host path is refused at intake, so no tap can approve one', async () => {
  const { github_token_file: _file, ...rest } = config.approvals!;
  void _file;
  config.approvals = rest;
  config.leads = { tracks: [{ runner: 'routine', repo: 'example/queue', number: 3, fire_url: 'https://fire.example/x',
    token_file: join(folder, 'routine') }], authors: ['lead-bot'], silent_minutes: 60, max_live: 1 };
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

describe('host writes', () => {
  const issue = { kind: 'github_issue_create', repo: comment.repo, title: 'File an issue', body: 'Work to do' };
  const edit = { kind: 'github_issue_edit', repo: comment.repo, number: comment.number, labels_add: ['ready'] };
  const rules = (kinds: NonNullable<NonNullable<Config['approvals']>['unattended']>['kinds'] = ['github_issue_create']) =>
    ({ enabled: true, kinds, inboxes: [], max_per_hour: 1, tag: 'agent-instruction', attribution: 'not a tap' });
  const path = (id: string, prefix = 'write') => join(config.leads!.run!.out_path, `${prefix}-${id}.json`);

  beforeEach(() => {
    delete config.approvals!.github_token_file;
    const workdir = join(folder, 'sandbox');
    config.bash = { workdir } as Config['bash'];
    config.approvals!.outbox_path = join(workdir, 'outbox');
    config.approvals!.unattended = rules();
    config.leads = { tracks: [{ runner: 'api', repo: comment.repo, number: 2 }], authors: ['lead-bot'], silent_minutes: 60,
      max_live: 1, run: { out_path: join(folder, 'host'), workdir: join(folder, 'runs'), brief_path: 'brief.md',
        brief_sha256: '0'.repeat(64), timeout_s: 60, model: 'example-model', max_steps: 1 } };
  });

  it('unattended_issue_runs_without_tap', async () => {
    const slack = await offered({ 'a.json': issue });
    const row = pending();
    expect(row).toMatchObject({ status: 'approved', decided_by: 'unattended' });
    expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('the unattended issue policy, without a tap');
    expect(proposalNote(config, event.event_id)).toContain('can run without a tap: github_issue_create');
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(JSON.parse(readFileSync(path(row.id), 'utf8'))).toEqual({ write: row.id, repo: issue.repo,
      action: { kind: 'create_issue', title: issue.title, body: issue.body, labels: [] },
      attribution: `agent-instruction ${row.id} · hash ${row.sha256} · not a tap` });
    expect(store.get(row.id)?.status).toBe('approved');
  });

  it('unattended_kind_backstop', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
    const slack = await offered({ 'a.json': issue, 'b.json': { ...issue, title: 'Later' } });
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(pending()).toMatchObject({ status: 'pending', decided_by: null });
    expect(existsSync(path(pending().id))).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'backstop_hit', proposal: pending().id }));
  });

  it('rejects lead_start as an unattended kind even on a listed track', () => {
    const file = join(folder, 'config.json');
    writeFileSync(file, JSON.stringify({ ...config, approvals: { ...config.approvals,
      unattended: { ...config.approvals!.unattended, kinds: ['lead_start'] } } }));
    expect(() => loadConfig(file)).toThrow(expect.objectContaining({ fields: expect.arrayContaining(['approvals.unattended.kinds']) }));
  });

  it('unlisted_kind_waits', async () => {
    const slack = await offered({ 'a.json': edit });
    expect(pending()).toMatchObject({ status: 'pending', card_ts: '200.000001' });
    expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('Add label: ready');
    expect(shown(slack.postMessage.mock.calls[0]![0].blocks!)).toContain('proposal_approve');
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(existsSync(path(pending().id))).toBe(false);
  });

  it('write_outcome_marks_row', async () => {
    const slack = await offered({ 'a.json': issue, 'b.json': edit });
    const [created, edited] = rows() as [Row, Row];
    decide(config, store, click(edited));
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(JSON.parse(readFileSync(path(edited.id), 'utf8'))).toMatchObject({ target_type: 'issue',
      action: { kind: 'edit_issue', number: edit.number, labels_add: edit.labels_add } });
    const url = 'https://github.example/issues/1';
    writeFileSync(path(created.id, 'outcome'), JSON.stringify({ write: created.id, outcome: 'done', url }));
    writeFileSync(path(edited.id, 'outcome'), JSON.stringify({ write: edited.id, outcome: 'failed', reason: 'plan_apply_failed' }));
    slack.postMessage.mockClear();
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(created.id)).toMatchObject({ status: 'done', url });
    expect(store.get(edited.id)).toMatchObject({ status: 'failed', error: 'host_write_failed' });
    expect(slack.postMessage.mock.calls).toEqual([
      [expect.objectContaining({ thread_ts: created.card_ts, text: expect.stringContaining(url) })],
      [expect.objectContaining({ thread_ts: edited.card_ts, text: expect.stringContaining('host reported a failed write') })],
    ]);
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(slack.postMessage).toHaveBeenCalledTimes(2);
  });

  it('never republishes a taken write or sends it directly after a policy or token change', async () => {
    const slack = await offered({ 'a.json': issue });
    const row = pending();
    await act(config, store, undefined, slack.client);
    rmSync(path(row.id));
    await act(config, store, undefined, slack.client);
    expect(existsSync(path(row.id))).toBe(false);
    config.approvals!.repos = ['example/other'];
    delete config.approvals!.unattended;
    config.approvals!.github_token_file = join(folder, 'new-token');
    const send = vi.fn(async () => 'https://github.example/unexpected');
    writeFileSync(path(row.id, 'outcome'), JSON.stringify({ write: row.id, outcome: 'done' }));
    await act(config, store, gh(send), slack.client);
    expect(send).not.toHaveBeenCalled();
    expect(store.get(row.id)?.status).toBe('done');
  });

  it.each(['issue', 'missing'] as const)('a direct target read returning %s cannot send or refuse a newly handed-off write', async (target) => {
    const slack = await offered({ 'a.json': comment });
    const row = pending();
    decide(config, store, click(row));
    const direct = { ...config, approvals: { ...config.approvals!, github_token_file: join(folder, 'token') } };
    const send = vi.fn(async () => 'https://github.example/unexpected');
    const taking = act(direct, store, { post: send, target: async () => target }, slack.client);
    await act(config, store, undefined, slack.client);
    await taking;
    expect(send).not.toHaveBeenCalled();
    expect(store.get(row.id)?.status).toBe('approved');
    expect(existsSync(path(row.id))).toBe(true);
  });

  it('does not adopt a conflicting file or publish it again after the conflict is removed', async () => {
    const slack = await offered({ 'a.json': issue });
    const row = pending();
    mkdirSync(config.leads!.run!.out_path);
    writeFileSync(path(row.id), '{}');
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'delivery_unknown', error: 'write_not_published' });
    expect(readFileSync(path(row.id), 'utf8')).toBe('{}');
    rmSync(path(row.id));
    await act(config, store, undefined, slack.client);
    expect(existsSync(path(row.id))).toBe(false);
  });

  it('rechecks unattended permission after a staging failure, before any file becomes executable', async () => {
    const slack = await offered({ 'a.json': issue });
    const row = pending();
    const dir = config.leads!.run!.out_path;
    writeFileSync(dir, 'not a directory');
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    rmSync(dir);
    delete config.approvals!.unattended;
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'failed', error: 'unattended_not_allowed' });
    expect(existsSync(path(row.id))).toBe(false);
  });

  it('keeps distinct target types and full-length attributed bodies without a sandbox App read', async () => {
    const body = 'x'.repeat(60_000);
    config.approvals!.unattended = rules(['github_issue_comment']);
    const slack = await offered({ 'a.json': { ...comment, body }, 'b.json': { ...comment, kind: 'github_pr_comment' } });
    const [issueComment, prComment] = rows() as [Row, Row];
    decide(config, store, click(prComment));
    expect(await act(config, store, undefined, slack.client)).toBe(true);
    expect(JSON.parse(readFileSync(path(issueComment.id), 'utf8'))).toMatchObject({ target_type: 'issue',
      attribution: expect.any(String), action: { kind: 'comment', number: comment.number, body } });
    expect(JSON.parse(readFileSync(path(prComment.id), 'utf8'))).toMatchObject({ target_type: 'pull_request' });
  });

  it('records invalid or missing host results as unknown and excludes raw failure text from notices', async () => {
    const slack = await offered({ 'a.json': issue });
    const row = pending();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
    const now = Date.now();
    await act(config, store, undefined, slack.client, now);
    expect(await act(config, store, undefined, slack.client, now + 11 * 60_000)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'approved', error: 'write_overdue' });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'write_overdue', proposal: row.id }));
    writeFileSync(path(row.id, 'outcome'), JSON.stringify({ write: row.id, outcome: 'failed', reason: '<!channel> secret' }));
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'approved', error: 'write_outcome_invalid' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('retries a missing card and failed Slack calls without posting an outcome twice across overlapping passes', async () => {
    propose({ 'a.json': issue });
    const slack = slackClient();
    slack.postMessage.mockRejectedValueOnce(new Error('Slack refused card'));
    await collect(config, store, slack.client, event);
    const row = pending();
    await act(config, store, undefined, slack.client);
    writeFileSync(path(row.id, 'outcome'), JSON.stringify({ write: row.id, outcome: 'done' }));
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(store.get(row.id)).toMatchObject({ status: 'done', card_ts: null });
    await collect(config, store, slack.client, event);
    slack.postMessage.mockClear();
    slack.update.mockRejectedValueOnce(new Error('Slack refused update'));
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    expect(slack.postMessage).not.toHaveBeenCalled();
    slack.postMessage.mockRejectedValueOnce(new Error('Slack refused outcome'));
    expect(await act(config, store, undefined, slack.client)).toBe(false);
    slack.postMessage.mockClear();
    const other = new Proposals(config.state_path);
    try {
      await Promise.all([act(config, store, undefined, slack.client), act(config, other, undefined, slack.client)]);
    } finally {
      other.close();
    }
    expect(slack.postMessage).toHaveBeenCalledTimes(1);
  });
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
  expect(seen[0]).toContain('github_issue_create {repo, title, body, labels?}');
  expect(seen[0]).not.toContain('lead_start');
  expect(seen[1]).not.toContain('Program note');
  const { github_token_file: _file, ...rest } = config.approvals!;
  void _file;
  expect(proposalNote({ ...config, approvals: rest }, 'Ev-1')).toBe('');
  expect(proposalNote({ ...config, bash: { workdir: join(folder, 'elsewhere') } as Config['bash'] }, 'Ev-1')).toBe('');
});
