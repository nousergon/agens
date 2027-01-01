import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, actCommand, github, keepShowing, showAll } from '../src/act.js';
import type { GitHub } from '../src/act.js';
import { card, collect, decide } from '../src/approve.js';
import type { Config } from '../src/config.js';
import { FixedError } from '../src/errors.js';
import { proposalDir, Proposals, trackKey } from '../src/proposal.js';
import type { Row } from '../src/proposal.js';
import { publishWrite } from '../src/lead-files.js';
import { check, Fires, settle, start } from '../src/lead.js';
import type { OpenItems } from '../src/lead.js';
import { log } from '../src/runtime.js';
import { State } from '../src/state.js';
import { cli } from './child.js';

let folder: string;
let config: Config;
let store: Proposals;
const comment = { kind: 'github_pr_comment', repo: 'example/queue', number: 7, body: 'Secret body text' };
const update = vi.fn(async () => ({ ok: true }));
const gh = (post: GitHub['post'], type: 'issue' | 'pull_request' | 'missing' = 'pull_request'): GitHub =>
  ({ post, target: async () => type });
const slack = { chat: { postMessage: vi.fn(async () => ({ ts: '200.000001' })), update } };

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-act-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UAPPROVER'], channels: ['CWORK'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '0'.repeat(64),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
    slack: { bot_token_env: 'EXAMPLE_BOT_TOKEN', app_token_env: 'EXAMPLE_APP_TOKEN' },
    approvals: { approvers: ['UAPPROVER'], repos: ['example/queue'], outbox_path: join(folder, 'outbox'),
      expire_minutes: 60, github_token_file: join(folder, 'github-token'), github_api_url: 'https://api.github.example' },
  };
  store = new Proposals(config.state_path);
  update.mockClear();
});

afterEach(() => {
  store.close();
  rmSync(folder, { recursive: true });
  vi.restoreAllMocks();
});

function db() {
  return (store as unknown as { db: { prepare: (sql: string) => {
    all: () => Row[]; run: (...a: unknown[]) => void;
  } } }).db;
}

function pendingRows(): Row[] {
  return db().prepare("SELECT * FROM proposals WHERE status = 'pending' ORDER BY rowid").all();
}

async function proposeLead(event: string, track: { repo: string; number: number }, runs?: number): Promise<Row> {
  const dir = proposalDir(config, event);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ kind: 'lead_start', repo: track.repo, number: track.number,
    ...(runs === undefined ? {} : { runs }) }));
  await collect(config, store, slack, { event_id: event, channel: 'CWORK', thread: '100.000001' });
  return pendingRows()[0]!;
}

function approve(row: Row, now?: number): Row {
  return decide(config, store, { team: { id: 'TEXAMPLE' }, api_app_id: 'AEXAMPLE', user: { id: 'UAPPROVER' },
    channel: { id: 'CWORK' }, message: { ts: row.card_ts },
    actions: [{ type: 'button', action_id: 'proposal_approve', value: row.id }] } as never, now)!;
}

it.each(['finished', 'running'])('one tap starts a job twice (%s)', async (state) => {
  const unit = 'example.service';
  config.approvals!.units = [unit];
  config.leads = { tracks: [{ runner: 'api', repo: comment.repo, number: 12 }], authors: ['lead-bot'],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: folder, workdir: join(folder, 'work'), max_steps: 50 } };
  const dir = proposalDir(config, 'Ev-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ kind: 'unit_start', unit, why: 'Stopped' }));
  await collect(config, store, slack, { event_id: 'Ev-1', channel: 'CWORK', thread: '100.000001' });
  const row = pendingRows()[0]!;
  const request = join(folder, `unit-${row.id}.json`);
  const result = join(folder, `outcome-${row.id}.json`);
  const github = { target: vi.fn(), post: vi.fn() };
  await act(config, store, github, slack);
  expect(existsSync(request)).toBe(false);
  approve(row);
  expect(approve(row)).toBeUndefined();
  // Serve must hand off unit starts even where act holds a GitHub token.
  await keepShowing(config, slack)();
  expect(JSON.parse(readFileSync(request, 'utf8'))).toEqual({ proposal: row.id, unit });
  rmSync(request);
  store.close();
  store = new Proposals(config.state_path);
  await act(config, store, github, slack);
  expect(existsSync(request)).toBe(false);
  for (const invalid of [{ state: 'unknown' }, { url: 'https://github.example/issue' }, { proposal: 'other', state },
    { outcome: 'failed', reason: 'github_refused' }]) {
    writeFileSync(result, JSON.stringify({ proposal: row.id, outcome: 'done', ...invalid }));
    expect(await act(config, store, github, slack)).toBe(false);
    expect(store.get(row.id)?.status).toBe('approved');
  }
  writeFileSync(result, JSON.stringify({ proposal: row.id, outcome: 'done', state }));
  expect(await act(config, store, github, slack)).toBe(true);
  expect(store.get(row.id)?.status).toBe('done');
  expect(JSON.stringify(update.mock.calls)).toContain(state);
  expect(github.post).not.toHaveBeenCalled();
  expect(github.target).not.toHaveBeenCalled();
});

// Stores one proposal per body and approves it, as a tap on its card would.
async function approved(...bodies: (string | { kind: string; body: string })[]): Promise<Row[]> {
  const dir = proposalDir(config, 'Ev-1');
  mkdirSync(dir, { recursive: true });
  bodies.forEach((body, n) => writeFileSync(join(dir, `${n}.json`),
    JSON.stringify({ ...comment, ...typeof body === 'string' ? { body } : body })));
  vi.spyOn(log, 'info').mockImplementation(() => log);
  await collect(config, store, slack, { event_id: 'Ev-1', channel: 'CWORK', thread: '100.000001' });
  vi.restoreAllMocks();
  return pendingRows().map((row) => approve(row));
}

it('a write that waits for an update reads as a failure', async () => {
  const [row] = await approved(comment.body);
  publishWrite(store, folder, row!.id, { ...comment, kind: 'github_pr_comment' });
  const postMessage = vi.fn(async () => ({ ts: '1' }));
  const client = { chat: { postMessage, update } };
  expect(await showAll(config, store, client, row!.decided_at! + 11 * 60_000)).toBe(true);
  expect(postMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({
    thread_ts: row!.card_ts,
    text: "This hasn't been posted on GitHub yet. The server is probably busy with an update; "
      + 'it goes out by itself, and the result will appear here.',
  }));
  const url = 'https://github.example/example/queue/pull/7#issuecomment-123';
  writeFileSync(join(folder, `outcome-${row!.id}.json`), JSON.stringify({ proposal: row!.id, outcome: 'done', url }));
  expect(await act(config, store, undefined, client)).toBe(true);
  expect(postMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
    thread_ts: row!.card_ts, text: expect.stringContaining(url),
  }));
});

it('an executor crash mid-send leaves delivery unknown, and no later run sends it again', async () => {
  const [claimed, dropped] = await approved('First', 'Second');
  const lines: unknown[] = [];
  for (const level of ['info', 'warn', 'error'] as const) {
    vi.spyOn(log, level).mockImplementation(((line: unknown) => { lines.push(line); }) as never);
  }
  // A process that claimed the first and died before recording an outcome.
  expect(store.claim(claimed!.id)).toBe(true);
  const send = vi.fn(async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); });
  expect(await act(config, store, gh(send), slack)).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await act(config, store, gh(send), slack)).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(store.get(claimed!.id)).toMatchObject({ status: 'delivery_unknown', error: 'send_pending' });
  expect(store.get(dropped!.id)).toMatchObject({ status: 'delivery_unknown', error: 'delivery_unconfirmed' });
  expect(JSON.stringify(update.mock.calls)).toContain('Outcome unknown: delivery_unconfirmed. Not retried');
  expect(lines).toEqual([expect.objectContaining({ event: 'action_finished', proposal: dropped!.id, kind: 'github_pr_comment',
    repo: 'example/queue', sha256: dropped!.sha256, decided_by: 'UAPPROVER', outcome: 'delivery_unknown',
    error: 'delivery_unconfirmed', cause: { error: 'unexpected_error', name: 'Error', code: 'ECONNRESET' } })]);
  expect(JSON.stringify(lines)).not.toMatch(/Secret body|First|Second/);
  // A card that cannot be updated is logged and fails the run, so its timer alerts.
  update.mockRejectedValueOnce(new Error('down'));
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const [third] = await approved('Third');
  expect(await act(config, store, gh(async () => 'https://github.example/c/1'), slack)).toBe(false);
  expect(store.get(third!.id)).toMatchObject({ status: 'done', url: 'https://github.example/c/1' });
});

it('the GitHub client posts the approved content with the token, and a 4xx is recorded as nothing written', async () => {
  const requests: { url: string; auth: string | undefined; body: string }[] = [];
  const statuses = [201, 201, 422, 500, 201];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const json = (status: number, value: object) =>
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (request.method === 'GET') {
        const number = request.url!.split('/').at(-1);
        return number === '7' ? json(200, { number: 7, pull_request: { url: 'x' } }) : number === '3' ? json(200, { number: 3 })
          : number === '9' ? json(404, {}) : json(500, {});
      }
      requests.push({ url: request.url!, auth: request.headers.authorization, body });
      const status = statuses.shift()!;
      response.writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify(status === 201 ? { html_url: requests.length === 5 ? 'javascript:x' : `https://github.example/${requests.length}` } : {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = github(`http://127.0.0.1:${(server.address() as { port: number }).port}/`, 'synthetic-write-token');
    const send = client.post;
    const signal = new AbortController().signal;
    expect(await Promise.all([7, 3, 9].map((number) => client.target('example/queue', number, signal))))
      .toEqual(['pull_request', 'issue', 'missing']);
    await expect(client.target('example/queue', 5, signal)).rejects.toThrow('github_unconfirmed');
    expect(await send({ kind: 'github_issue_create', repo: 'example/queue', title: 'T', body: 'B' }, signal))
      .toBe('https://github.example/1');
    expect(await send({ kind: 'github_issue_comment', repo: 'example/queue', number: 3, body: 'C' }, signal))
      .toBe('https://github.example/2');
    for (const code of ['github_refused', 'github_unconfirmed', 'github_unconfirmed']) {
      await expect(send({ kind: 'github_pr_comment', repo: 'example/queue', number: 7, body: 'P' }, signal)).rejects.toThrow(code);
    }
    expect(requests.slice(0, 3)).toEqual([
      { url: '/repos/example/queue/issues', auth: 'Bearer synthetic-write-token', body: '{"title":"T","body":"B","labels":[]}' },
      { url: '/repos/example/queue/issues/3/comments', auth: 'Bearer synthetic-write-token', body: '{"body":"C"}' },
      { url: '/repos/example/queue/issues/7/comments', auth: 'Bearer synthetic-write-token', body: '{"body":"P"}' },
    ]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await expect(github('http://127.0.0.1:1', 't').post(comment as never, new AbortController().signal)).rejects.toThrow('github_unconfirmed');
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const [row] = await approved('Refused');
  await act(config, store, gh(async () => { throw new FixedError('github_refused'); }), slack);
  expect(store.get(row!.id)).toMatchObject({ status: 'failed', error: 'github_refused' });
  expect(JSON.stringify(card(store.get(row!.id)!).blocks)).toContain('Failed: github_refused. Nothing was written.');
});

it('a write token file the model process could read stops it from starting, and only act uses it, once per approval', async () => {
  new State(config).close();
  await approved('Approved body');
  await expect(actCommand(config)).rejects.toThrow('missing_credential');
  writeFileSync(config.approvals!.github_token_file!, '  \n', { mode: 0o600 });
  await expect(actCommand(config)).rejects.toThrow('missing_credential');

  const seen: { url: string; auth: string | undefined }[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    request.on('end', () => {
      seen.push({ url: `${request.method} ${request.url!}`, auth: request.headers.authorization });
      const github = request.url!.startsWith('/repos/');
      response.writeHead(github && request.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' })
        .end(JSON.stringify(!github ? { ok: true } : request.method === 'GET' ? { number: 7, pull_request: {} }
          : { html_url: 'https://github.example/c/1' }));
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const role = 'Example role\n';
    writeFileSync(join(folder, 'role.md'), role);
    const path = join(folder, 'config.json');
    writeFileSync(path, JSON.stringify({ ...config, context_sha256: createHash('sha256').update(role).digest('hex'),
      approvals: { ...config.approvals, github_api_url: `http://127.0.0.1:${port}` } }));
    const env = { EXAMPLE_KEY: 'k', EXAMPLE_BOT_TOKEN: 'b', EXAMPLE_APP_TOKEN: 'a' };
    writeFileSync(config.approvals!.github_token_file!, 'synthetic-write-token\n', { mode: 0o600 });
    for (const command of [['serve'], ['script'], ['wiki', 'consolidate', '--run-id', 'r-1']]) {
      const refused = await cli(folder, port, [...command, '--config', path], env);
      expect(refused.code).toBe(1);
      expect(refused.output).toMatch(/"error":"write_token_readable"/);
    }
    expect(seen).toEqual([]);
    const actEnv = { EXAMPLE_BOT_TOKEN: 'b' };
    expect((await cli(folder, port, ['act', '--config', path], actEnv)).code).toBe(0);
    expect((await cli(folder, port, ['act', '--config', path], actEnv)).code).toBe(0);
    expect(seen).toEqual([{ url: 'GET /repos/example/queue/issues/7', auth: 'Bearer synthetic-write-token' },
      { url: 'POST /repos/example/queue/issues/7/comments', auth: 'Bearer synthetic-write-token' },
      { url: 'POST /api/chat.update', auth: 'Bearer b' }]);
    writeFileSync(path, JSON.stringify({ ...config, approvals: undefined }));
    expect((await cli(folder, port, ['act', '--config', path], actEnv)).output).toMatch(/"error":"approvals_not_configured"/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60_000);

it('act refuses an approval whose repo or unattended permission was removed from config after the tap, writing nothing', async () => {
  config.approvals!.unattended = { enabled: true, kinds: ['github_issue_comment'], max_per_hour: 30,
    tag: 'agent-instruction', attribution: 'not an approval' };
  await approved({ kind: 'github_issue_comment', body: 'Unattended' });
  config.approvals!.unattended = { ...config.approvals!.unattended, enabled: false };
  const send = vi.fn(async () => 'https://github.example/x');
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  expect(await act(config, store, gh(send), slack)).toBe(false);
  const [tapped] = await approved('Tapped');
  config.approvals!.repos = ['example/other'];
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  expect(await act(config, store, gh(send), slack)).toBe(false);
  expect(await act(config, store, gh(send), slack)).toBe(true);
  expect(send).not.toHaveBeenCalled();
  expect(store.get(tapped!.id)).toMatchObject({ status: 'failed', error: 'repo_not_allowed' });
  expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: 'action_refused', reason: 'repo_not_allowed' })]]);
  expect(JSON.stringify(update.mock.calls)).toContain('Failed: unattended_not_allowed. Nothing was written.');
  expect(JSON.stringify(update.mock.calls)).toContain('Failed: repo_not_allowed. Nothing was written.');
});

it('act refuses a comment whose number is the other type or missing, unsent, and retries a failed type read', async () => {
  const send = vi.fn(async () => 'https://github.example/x');
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const [down] = await approved('Read fails');
  const failing: GitHub = { post: send, target: async () => { throw new FixedError('github_unconfirmed'); } };
  expect(await act(config, store, failing, slack)).toBe(false);
  expect(store.get(down!.id)!.status).toBe('approved');
  expect(await act(config, store, gh(send, 'issue'), slack)).toBe(false);
  const [missing] = await approved('Missing');
  expect(await act(config, store, gh(send, 'missing'), slack)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(store.get(down!.id)).toMatchObject({ status: 'failed', error: 'target_type_mismatch' });
  expect(store.get(missing!.id)).toMatchObject({ status: 'failed', error: 'target_not_found' });
});

it('a lead start for a listed track is tapped, started by the lead unit alone, and its card shows the outcome once', async () => {
  const track = { runner: 'routine' as const, repo: 'example/queue', number: 12, fire_url: 'https://api.example/fire', token_file: join(folder, 'r') };
  const leads = { tracks: [track], authors: ['lead-bot'] as [string], silent_minutes: 60, max_live: 1, max_runs_per_day: 40 };
  config.leads = leads;
  const dir = proposalDir(config, 'Ev-2');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'b.json'), JSON.stringify({ kind: 'lead_start', repo: 'example/queue', number: 13 }));
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const row = await proposeLead('Ev-2', track);
  // Only a listed track can be proposed.
  expect(warn.mock.calls.map(([line]) => (line as { reason: string }).reason)).toEqual(['track_not_listed']);
  expect(card(row!).blocks.some((block) => JSON.stringify(block).includes('Body'))).toBe(false);
  approve(row!);
  // The executor never performs it: it holds no start key.
  const send = vi.fn(async () => 'https://github.example/never');
  update.mockClear();
  expect(await act(config, store, gh(send), slack)).toBe(true);
  expect([send.mock.calls.length, update.mock.calls.length, store.get(row!.id)!.status]).toEqual([0, 0, 'approved']);
  // A claimed start still in flight is not shown as an outcome.
  expect(store.claim(row!.id)).toBe(true);
  expect(store.unshown(Date.now())).toEqual([]);
  db().prepare("UPDATE proposals SET status = 'approved', error = NULL WHERE id = ?").run(row!.id);
  const fires = new Fires(config.state_path);
  const sent: string[] = [];
  const runner = () => ({ reach: async () => {},
    routine: async (text: string) => { sent.push(text); return { session_url: 'https://claude.ai/code/session_x' }; } });
  expect(await start(leads, fires, store, runner)).toBe(true);
  // Performed once: a second pass finds nothing approved.
  expect(await start(leads, fires, store, runner)).toBe(true);
  expect(sent.map((text) => (JSON.parse(text) as { track: string }).track)).toEqual(['example/queue#12']);
  expect(store.get(row!.id)).toMatchObject({ status: 'done', url: 'https://claude.ai/code/session_x' });
  fires.close();
  // A failed card update is retried on the next pass, then shown once, even in a pass that already failed.
  await approved('Earlier write');
  const refused = vi.fn(async () => { throw new FixedError('github_refused'); });
  expect(await act(config, store, gh(refused), slack)).toBe(false);
  update.mockRejectedValueOnce(new Error('slack down'));
  expect(await showAll(config, store, slack)).toBe(false);
  update.mockClear();
  expect(await showAll(config, store, slack)).toBe(true);
  expect(await showAll(config, store, slack)).toBe(true);
  expect(update).toHaveBeenCalledTimes(1);
});

it.each([
  { change: 'an item added', count: 4, day: 3 },
  { change: 'an item closing', count: 2, day: 2 },
])('a standing start ignores its own edits and unchanged checks, continues once on $change and stops on failure', async ({ count, day }) => {
  const track = { runner: 'api' as const, repo: 'example/queue', number: 12 };
  const runs = join(folder, 'runs');
  const leads = { tracks: [track], authors: ['lead-bot'] as [string], silent_minutes: 60, max_live: 1, max_runs_per_day: 40,
    run: { brief_path: join(folder, 'brief.md'), brief_sha256: '0'.repeat(64), timeout_s: 2700, out_path: runs,
      workdir: join(folder, 'work'), max_steps: 50 } };
  config.leads = leads;
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  slack.chat.postMessage.mockClear();
  const row = await proposeLead('Ev-3', track, 3);
  const blocks = JSON.stringify(card(row!).blocks);
  expect(blocks).toContain('Runs: up to 3. Each run returns a plan of issue changes.');
  expect(blocks).toContain('After the host applies the plan, the next run waits for a reason or the daily check.');
  approve(row!);
  const fires = new Fires(config.state_path);
  const threadLines = () => (slack.chat.postMessage.mock.calls as unknown as [{ thread_ts?: string; text: string }][])
    .map(([args]) => args)
    .filter((args) => args.thread_ts === row!.card_ts && /^(Run |The lead of |Updated )/.test(args.text)).map((args) => args.text);
  const summary = (open_items: number, date: number) => {
    const newest_item_at = `2026-01-0${date}T00:00:00Z`;
    const items = Array.from({ length: Math.max(open_items, 3) }, (_, i) => ({
      repository_url: track.repo, number: i + 1, created_at: new Date(0).toISOString(), user: { login: 'person' },
      updated_at: newest_item_at, ...i < open_items ? { state: 'open' as const }
        : { state: 'closed' as const, closed_at: newest_item_at },
    }));
    return { open_items, newest_item_at, items };
  };
  let current = summary(3, 1);
  const items: OpenItems = async () => current;
  const T = Date.parse('2026-01-01T00:00:00Z');
  const later = T + 21 * 60_000;
  expect(await start(leads, fires, store, () => { throw new Error('api runs need no routine'); }, T)).toBe(true);
  const [first] = fires.ofProposal(row!.id);
  expect(fires.claimRun(first!.fire_id, T)).toBe(true);
  expect(await showAll(config, store, slack, T, fires)).toBe(true);
  // The run ended in Agens; until the host confirms the plan was applied no next run starts.
  fires.move(first!.fire_id, ['running'], 'ended', { ended_at: T + 1, action_count: 1, stopped: 'Updated one issue.' });
  expect(await check(leads, fires, async () => [], items, T + 2, store)).toBe(true);
  expect(fires.ofProposal(row!.id)).toHaveLength(1);
  writeFileSync(join(runs, `outcome-${first!.fire_id}.json`),
    JSON.stringify({ fire: first!.fire_id, outcome: 'applied' }));
  current = summary(3, 2);
  const pass = (read = items) => check(leads, fires, async () => [], read, later + 3, store);
  expect(await pass(async () => { throw new FixedError('github_unconfirmed'); })).toBe(false);
  expect(fires.get(first!.fire_id)).toMatchObject({ outcome: 'applied', open_items: null, newest_item_at: null });
  expect(await pass()).toBe(true);
  expect(fires.get(first!.fire_id)).toMatchObject({ open_items: current.open_items, newest_item_at: current.newest_item_at });
  for (let i = 0; i < 3; i++) expect(await pass()).toBe(true);
  expect(fires.ofProposal(row!.id)).toHaveLength(1);
  expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ event: 'lead_tracks', tracks: [{ waiting: true, live: false }] });
  current = summary(count, day);
  expect(await pass()).toBe(true);
  expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ event: 'lead_tracks', tracks: [{ waiting: false, live: true }] });
  const [, second] = fires.ofProposal(row!.id);
  expect(second).toMatchObject({ status: 'running', proposal: row!.id });
  expect(fires.claimRun(second!.fire_id, later + 3)).toBe(true);
  fires.move(second!.fire_id, ['running'], 'ended', { ended_at: later + 4 });
  writeFileSync(join(runs, `outcome-${second!.fire_id}.json`),
    JSON.stringify({ fire: second!.fire_id, outcome: 'failed', reason: 'plan_apply_failed' }));
  // A host refusal fails the run and stops the standing start, though runs and open items remain.
  expect(await check(leads, fires, async () => [], items, later + 5, store)).toBe(true);
  expect(fires.ofProposal(row!.id).map((run) => run.status)).toEqual(['ended', 'failed']);
  expect(await showAll(config, store, slack, later + 6, fires)).toBe(true);
  expect(await showAll(config, store, slack, later + 7, fires)).toBe(true);
  expect(threadLines()).toEqual([
    'The lead of example/queue#12 is at work.',
    'Updated one issue.',
    count === 4 ? 'The lead of example/queue#12 is at work: example/queue#4 was added.'
      : 'The lead of example/queue#12 is at work: example/queue#3 closed.',
    'Run 2 of 3 on example/queue#12 failed (plan_apply_failed). No further run starts until a new approval.',
  ]);
  fires.close();
});

it('the start line explains a deployment and unfinished planning together', async () => {
  const track = { runner: 'api' as const, repo: 'example/queue', number: 12 };
  config.leads = { tracks: [track], authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40,
    run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 600,
      out_path: folder, workdir: join(folder, 'work'), max_steps: 50 } };
  const row = await proposeLead('Ev-live', track, 2);
  approve(row);
  const fires = new Fires(config.state_path);
  try {
    fires.begin('f1', trackKey(track), 0, 1, row.id, { runs: 2, within_ms: 600_000,
      reasons: [{ reason: 'live', item: 'example/queue#1' }, { reason: 'more', item: null }] });
    fires.move('f1', ['delivery_unknown'], 'running');
    fires.claimRun('f1', 1);
    expect(await showAll(config, store, slack, 2, fires)).toBe(true);
    expect(slack.chat.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: 'The lead of example/queue#12 is at work: example/queue#1 is live and there was more to plan.',
    }));
  } finally { fires.close(); }
});

it('approved runs still settle or time out after their track is removed', async () => {
  const runs = join(folder, 'runs');
  mkdirSync(runs);
  const leads = { tracks: [{ runner: 'api' as const, repo: 'example/queue', number: 12 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: runs, workdir: join(folder, 'work'), max_steps: 50 } };
  const fires = new Fires(config.state_path);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  expect(fires.begin('f1', 'example/queue#12', 0, 1, 'p1')).toBe('ok');
  fires.move('f1', ['delivery_unknown'], 'ended', { ended_at: 0 });
  expect(fires.begin('f2', 'example/queue#12', 0, 1, 'p2')).toBe('ok');
  fires.move('f2', ['delivery_unknown'], 'ended', { ended_at: 0 });
  expect(await check(leads, fires, async () => [], async () => 0, 60 * 60_000)).toBe(true);
  leads.tracks[0]!.number = 13;
  writeFileSync(join(runs, 'outcome-f2.json'), JSON.stringify({ fire: 'f2', outcome: 'planned' }));
  expect(await check(leads, fires, async () => [], async () => 0, 91 * 60_000)).toBe(false);
  expect(fires.get('f2')).toMatchObject({ status: 'ended', outcome: 'planned' });
  expect([fires.get('f1')?.status, fires.get('f1')?.error]).toEqual(['failed', 'lead_outcome_missing']);
  expect(warn.mock.calls.map(([line]) => (line as { event: string }).event)).toContain('lead_outcome_missing');
  fires.close();
});

function handFiredRun(runner: 'api' | 'routine' = 'api') {
  const runs = join(folder, 'runs');
  mkdirSync(runs);
  const track = { repo: 'example/queue', number: 12 };
  const api = { ...track, runner: 'api' as const };
  const routine = { ...track, runner: 'routine' as const, fire_url: 'https://api.example/fire', token_file: join(folder, 'r') };
  const leads = { tracks: runner === 'api' ? [api] : [routine, { ...api, number: 13 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: runs, workdir: join(folder, 'work'), max_steps: 50 } };
  const fires = new Fires(config.state_path);
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  expect(fires.begin('f1', trackKey(track), 0, 1)).toBe('ok');
  expect(fires.move('f1', ['delivery_unknown'], 'ended', { ended_at: 0 })).toBe(true);
  return { fires, info, warn, track: trackKey(track), path: join(runs, 'outcome-f1.json'),
    pass: (now: number) => check(leads, fires, async () => [], async () => 0, now, store) };
}

it.each([
  [{ outcome: 'planned' }, { status: 'ended', outcome: 'planned', error: null }],
  [{ outcome: 'failed', reason: 'bot_refused' }, { status: 'failed', outcome: null, error: 'bot_refused' }],
])('hand_fired_api_run_settles_its_outcome: %j', async (outcome, expected) => {
  const { fires, track, path, pass } = handFiredRun();
  writeFileSync(path, JSON.stringify({ fire: 'f1', ...outcome }));
  expect(await pass(1)).toBe(true);
  expect(fires.get('f1')).toMatchObject({ proposal: null, ...expected });
  expect(fires.sinceSuccess(track).map((run) => run.fire_id)).toEqual(expected.status === 'failed' ? ['f1'] : []);
  fires.close();
});

it('hand_fired_run_without_file_is_left_alone', async () => {
  const { fires, info, warn, pass } = handFiredRun();
  expect(await pass(1)).toBe(true);
  expect(await pass(1 + 91 * 60_000)).toBe(true);
  expect(fires.get('f1')).toMatchObject({ status: 'ended', outcome: null, error: null });
  expect(warn).not.toHaveBeenCalled();
  expect(info.mock.calls.map(([line]) => (line as { event: string }).event)).toEqual(['lead_tracks', 'lead_tracks']);
  fires.close();
});

it('routine_track_never_waits', async () => {
  const { fires, warn, path, pass } = handFiredRun('routine');
  // This would fail the run if the file were read, even though another track is api.
  writeFileSync(path, '[]');
  expect(await pass(91 * 60_000)).toBe(true);
  expect(fires.get('f1')).toMatchObject({ status: 'ended', outcome: null, error: null });
  expect(warn).not.toHaveBeenCalled();
  fires.close();
});

it.each(['', '[]'])('empty_or_odd_file: %j fails a hand-fired run only once', async (text) => {
  const { fires, warn, path, pass } = handFiredRun();
  writeFileSync(path, text);
  expect(await pass(1)).toBe(false);
  expect(fires.get('f1')).toMatchObject({ status: 'failed', outcome: null, error: 'lead_outcome_invalid' });
  expect(await pass(2)).toBe(true);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'lead_outcome_unread',
    error: 'lead_outcome_invalid' }));
  fires.close();
});

it('a recorded plan settles its run as planned and ends its start, and a bad outcome file fails its run once', async () => {
  const runs = join(folder, 'runs');
  mkdirSync(runs);
  const leads = { tracks: [{ runner: 'api' as const, repo: 'example/queue', number: 12 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: runs, workdir: join(folder, 'work'), max_steps: 50 } };
  const fires = new Fires(config.state_path);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  for (const id of ['f1', 'f2', 'f3']) {
    expect(fires.begin(id, 'example/queue#12', 0, 1, `p-${id}`)).toBe('ok');
    fires.move(id, ['delivery_unknown'], 'ended', { ended_at: 1 });
  }
  writeFileSync(join(runs, 'outcome-f1.json'), JSON.stringify({ fire: 'f1', outcome: 'planned', item: 1, track: 'example/queue#12' }));
  writeFileSync(join(runs, 'outcome-f2.json'), JSON.stringify({ fire: 'f2', outcome: 'unknown' }));
  // A file past the reader's limit.
  writeFileSync(join(runs, 'outcome-f3.json'), JSON.stringify({ fire: 'f3', outcome: 'planned', actions: ['x'.repeat(1 << 20)] }));
  expect(await check(leads, fires, async () => [], async () => 0, 2)).toBe(false);
  expect([fires.get('f1')?.status, fires.get('f1')?.outcome]).toEqual(['ended', 'planned']);
  expect([fires.get('f2')?.status, fires.get('f2')?.error]).toEqual(['failed', 'lead_outcome_invalid']);
  expect([fires.get('f3')?.status, fires.get('f3')?.error]).toEqual(['failed', 'lead_outcome_refused']);
  // The next check finds nothing left to settle: each bad file was one alert.
  expect(await check(leads, fires, async () => [], async () => 0, 3)).toBe(true);
  expect(warn.mock.calls.filter(([line]) => (line as { event: string }).event === 'lead_outcome_unread')).toHaveLength(2);
  // A settled run is never failed afterwards by a check that read late, and a recorded plan ends its start.
  expect(fires.failOutcome('f1', 'lead_outcome_missing', 4)).toBe(false);
  expect(fires.setOutcome('f1', 'applied')).toBe(false);
  expect(fires.get('f1')).toMatchObject({ status: 'ended', outcome: 'planned' });
  expect(fires.begin('f4', 'example/queue#12', 5, 1, 'p-f1', { runs: 5, within_ms: 1e9 })).toBe('capped');
  fires.close();
});

it('a host outcome that carries its whole plan settles its run, and its one URL keeps its old bound', async () => {
  const runs = join(folder, 'runs');
  mkdirSync(runs);
  const leads = { tracks: [{ runner: 'api' as const, repo: 'example/queue', number: 12 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: runs, workdir: join(folder, 'work'), max_steps: 50 } };
  const fires = new Fires(config.state_path);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  for (const id of ['f1', 'f2']) {
    expect(fires.begin(id, 'example/queue#12', 0, 1, `p-${id}`)).toBe('ok');
    fires.move(id, ['delivery_unknown'], 'ended', { ended_at: 1 });
  }
  // The 12-29 run's outcome held its 3 issue texts, past the old 4 KB limit; a full plan is far larger.
  const actions = Array.from({ length: 20 }, (_, n) => ({ action: 'issue-comment', number: n + 1, body: 'é'.repeat(20000), outcome: 'planned' }));
  writeFileSync(join(runs, 'outcome-f1.json'), JSON.stringify({ fire: 'f1', outcome: 'planned', actions, item: 1, track: 'example/queue#12' }));
  // 3,000 characters, over 4 KB in UTF-8.
  writeFileSync(join(runs, 'outcome-f2.json'), JSON.stringify({ fire: 'f2', outcome: 'opened', url: `https://github.com/${'é'.repeat(3000)}` }));
  expect(await check(leads, fires, async () => [], async () => 0, 2)).toBe(false);
  expect(fires.get('f1')?.outcome).toBe('planned');
  expect([fires.get('f2')?.status, fires.get('f2')?.error]).toEqual(['failed', 'lead_outcome_invalid']);
  fires.close();
});

it.each([
  [false, 'model_limit', 'Pick another model in my Home tab.'],
  [false, 'model_credit', 'Top it up, or pick another model in my Home tab.'],
  [true, 'model_credit', 'Tell me which model the lead of #12 should use, or to use mine.'],
] as const)('failure advice changes the wrong model (override %s, %s)', async (leadOverride, error, advice) => {
  const track = { runner: 'api' as const, repo: comment.repo, number: 12 };
  config.leads = { tracks: [track], authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40,
    run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 600,
      out_path: folder, workdir: join(folder, 'work'), max_steps: 50 } };
  const row = await proposeLead('Ev-failed', track);
  approve(row);
  const fires = new Fires(config.state_path);
  try {
    fires.begin('f1', trackKey(track), 0, 1, row.id);
    fires.recordModels('f1', null, [{ model: 'b', error, requests: 1, leadOverride }]);
    fires.move('f1', ['delivery_unknown'], 'failed', { ended_at: 1, error });
    const posted = vi.fn(async (args: { text: string }) => ({ ts: args.text ? '1' : '0' }));
    expect(await showAll(config, store, { chat: { postMessage: posted, update } }, 2, fires)).toBe(true);
    const line = posted.mock.calls.at(-1)![0].text;
    expect(line).toContain(advice);
    if (leadOverride) expect(line).not.toContain('Home tab');
  } finally {
    fires.close();
  }
});

it('a run that outlived its deadline never continues a standing start, even when it later opens a pull request', async () => {
  const runs = join(folder, 'runs');
  mkdirSync(runs);
  const leads = { tracks: [{ runner: 'api' as const, repo: 'example/queue', number: 12 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: runs, workdir: join(folder, 'work'), max_steps: 50 } };
  config.leads = leads;
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const row = await proposeLead('Ev-4', { repo: 'example/queue', number: 12 }, 2);
  approve(row!);
  const fires = new Fires(config.state_path);
  expect(await start(leads, fires, store, () => { throw new Error('api runs need no routine'); }, 0)).toBe(true);
  const [first] = fires.ofProposal(row!.id);
  expect(fires.claimRun(first!.fire_id, 1)).toBe(true);
  // Called silent past the deadline, then the run ends and the host opens its pull request anyway.
  expect(await check(leads, fires, async () => [], async () => 3, 56 * 60_000, store)).toBe(false);
  fires.move(first!.fire_id, ['silent'], 'ended', { ended_at: 57 * 60_000 });
  writeFileSync(join(runs, `outcome-${first!.fire_id}.json`),
    JSON.stringify({ fire: first!.fire_id, outcome: 'opened', url: 'https://github.example/pull/42' }));
  await check(leads, fires, async () => [], async () => 3, 58 * 60_000, store);
  expect(fires.ofProposal(row!.id)).toHaveLength(1);
  // The thread still learns the run went silent, though it ended before act first ran.
  const posted = vi.fn(async (args: { thread_ts?: string; text: string }) => ({ ts: args.text ? '1' : '0' }));
  expect(await showAll(config, store, { chat: { postMessage: posted, update } }, 59 * 60_000, fires)).toBe(true);
  expect(posted.mock.calls.map(([args]) => args.text)).toEqual([
    'The lead of example/queue#12 is at work.',
    'Run 1 of 2 on example/queue#12 stopped reporting (deadline passed). No further run starts until a new approval.',
    'The lead of example/queue#12 opened <https://github.example/pull/42>. It ran past its deadline, so no further run starts until a new approval.',
  ]);
  // A second run under the same approval past its cap is refused inside the lease's transaction.
  expect(fires.begin('f2', 'example/queue#12', 0, 1, row!.id, { runs: 1, within_ms: 1e9 })).toBe('capped');
  // So is one after a run that did not end well, whatever budget remains: the check that read an old state can't pass.
  expect(fires.begin('f3', 'example/queue#12', 0, 1, row!.id, { runs: 5, within_ms: 1e9 })).toBe('capped');
  fires.close();
});

it('a continuation whose start file cannot be written fails the check and says why in the thread', async () => {
  const runs = join(folder, 'runs');
  const leads = { tracks: [{ runner: 'api' as const, repo: 'example/queue', number: 12 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: runs, workdir: join(folder, 'work'), max_steps: 50 } };
  config.leads = leads;
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const row = await proposeLead('Ev-5', { repo: 'example/queue', number: 12 }, 2);
  approve(row!);
  const fires = new Fires(config.state_path);
  expect(await start(leads, fires, store, () => { throw new Error('api runs need no routine'); }, 0)).toBe(true);
  const [first] = fires.ofProposal(row!.id);
  fires.move(first!.fire_id, ['running'], 'ended', { ended_at: 1 });
  writeFileSync(join(runs, `outcome-${first!.fire_id}.json`), JSON.stringify({ fire: first!.fire_id, outcome: 'opened', url: null }));
  expect(await check(leads, fires, async () => [], async () => 0, 2, store)).toBe(true);
  // The run folder is gone and a file stands in its place: the next start cannot be written.
  rmSync(runs, { recursive: true });
  writeFileSync(runs, '');
  expect(await check(leads, fires, async () => [], async () => 0, 21 * 60_000, store)).toBe(false);
  const posted = vi.fn(async (args: { thread_ts?: string; text: string }) => ({ ts: args.text ? '1' : '0' }));
  expect(await showAll(config, store, { chat: { postMessage: posted, update } }, 4, fires)).toBe(true);
  expect(posted.mock.calls.map(([args]) => args.text).at(-1))
    .toBe('Run 2 of 2 on example/queue#12 failed (start_unwritten). No further run starts until a new approval.');
  fires.close();
});

it('an api start that no run takes within the wait fails, frees its lease and its start file, and says so in the thread', async () => {
  const runs = join(folder, 'runs');
  const leads = { tracks: [{ runner: 'api' as const, repo: 'example/queue', number: 12 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40, run: { brief_path: 'b', brief_sha256: '0'.repeat(64), timeout_s: 2700,
      out_path: runs, workdir: join(folder, 'work'), max_steps: 50 } };
  config.leads = leads;
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const row = await proposeLead('Ev-6', { repo: 'example/queue', number: 12 });
  approve(row!);
  const fires = new Fires(config.state_path);
  expect(await start(leads, fires, store, () => { throw new Error('api runs need no routine'); }, 0)).toBe(true);
  const [run] = fires.ofProposal(row!.id);
  expect(existsSync(join(runs, `start-${run!.fire_id}.json`))).toBe(true);
  expect(await check(leads, fires, async () => [], async () => 0, 29 * 60_000, store)).toBe(true);
  // While no run has taken the start it is never posted as started; after ten minutes the thread says it waits.
  const waiting = vi.fn(async (args: { thread_ts?: string; text: string }) => ({ ts: args.text ? '1' : '0' }));
  expect(await showAll(config, store, { chat: { postMessage: waiting, update } }, 9 * 60_000, fires)).toBe(true);
  expect(waiting).not.toHaveBeenCalled();
  expect(await showAll(config, store, { chat: { postMessage: waiting, update } }, 29 * 60_000, fires)).toBe(true);
  expect(waiting.mock.calls.map(([args]) => args.text)).toEqual(['Run 1 of 1 on example/queue#12 has not begun '
    + '10 minutes after it was queued: the host has not taken it. It fails by itself 30 minutes after queueing if no run takes it.']);
  waiting.mockClear();
  expect(await check(leads, fires, async () => [], async () => 0, 31 * 60_000, store)).toBe(false);
  expect([fires.get(run!.fire_id)?.status, fires.get(run!.fire_id)?.error, fires.live()]).toEqual(['failed', 'run_never_started', []]);
  expect(existsSync(join(runs, `start-${run!.fire_id}.json`))).toBe(false);
  // A run that took its fire in time is never abandoned.
  expect(fires.begin('f9', 'example/queue#12', 0, 1)).toBe('ok');
  fires.move('f9', ['delivery_unknown'], 'running');
  expect(fires.claimRun('f9', 1)).toBe(true);
  expect(fires.abandon('f9', 40 * 60_000)).toBe(false);
  // A start a person settles before any run took it never began either: its thread shows nothing.
  expect(fires.begin('f8', 'example/queue#13', 0, 2, row!.id)).toBe('ok');
  fires.move('f8', ['delivery_unknown'], 'running');
  settle(fires, 'f8', 2);
  const posted = vi.fn(async (args: { thread_ts?: string; text: string }) => ({ ts: args.text ? '1' : '0' }));
  expect(await showAll(config, store, { chat: { postMessage: posted, update } }, 32 * 60_000, fires)).toBe(true);
  expect(posted.mock.calls.map(([args]) => args.text)).toEqual([
    'Run 1 of 1 on example/queue#12 failed (run_never_started). No further run starts until a new approval.']);
  fires.close();
});

it('an approved start that no lead check takes is told in its thread after ten minutes, once, and only serve shows it', async () => {
  config.leads = { tracks: [{ runner: 'api' as const, repo: 'example/queue', number: 12 }], authors: ['lead-bot'] as [string],
    silent_minutes: 60, max_live: 1, max_runs_per_day: 40 };
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const row = await proposeLead('Ev-7', { repo: 'example/queue', number: 12 });
  const tapped = Date.now() - 11 * 60_000;
  approve(row!, tapped);
  const lines = vi.fn(async (args: { thread_ts?: string; text: string }) => ({ ts: args.text ? '1' : '0' }));
  const client = { chat: { postMessage: lines, update } };
  // Nine minutes after the tap nothing is said yet.
  expect(await showAll(config, store, client, tapped + 9 * 60_000)).toBe(true);
  expect(lines).not.toHaveBeenCalled();
  // A failed post is given back and posted on the next pass, then never again.
  lines.mockRejectedValueOnce(new Error('slack down'));
  expect(await showAll(config, store, client, tapped + 11 * 60_000)).toBe(false);
  // serve's own loop shows it, with no `agens act` run.
  const stop = keepShowing(config, client, 3_600_000);
  await vi.waitFor(() => expect(lines).toHaveBeenCalledTimes(2));
  await stop();
  expect(await showAll(config, store, client, tapped + 12 * 60_000)).toBe(true);
  expect(lines.mock.calls.map(([args]) => [args.thread_ts, args.text])).toEqual(Array(2).fill([row!.card_ts,
    'Approved more than 10 minutes ago, but no lead check has taken this start yet, so no run has begun. '
    + "The host's lead check may not be running."]));
  expect(warn.mock.calls.filter(([line]) => (line as { event: string }).event === 'lead_start_late')).toHaveLength(2);
  // Once the lead check takes it, its outcome still reaches the card.
  expect(store.claim(row!.id)).toBe(true);
  store.finish(row!.id, 'failed', null, 'track_not_listed');
  update.mockClear();
  expect(await showAll(config, store, client, tapped + 13 * 60_000)).toBe(true);
  expect(update).toHaveBeenCalledTimes(1);
});

it('an expired card whose update failed is updated on a later pass, so it never keeps live buttons', async () => {
  const [row] = await approved('Never tapped');
  db().prepare("UPDATE proposals SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE id = ?").run(row!.id);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  update.mockRejectedValueOnce(new Error('slack down'));
  expect(await showAll(config, store, slack, row!.expires_at)).toBe(false);
  update.mockClear();
  expect(await showAll(config, store, slack, row!.expires_at + 1)).toBe(true);
  expect(await showAll(config, store, slack, row!.expires_at + 2)).toBe(true);
  expect(update.mock.calls).toEqual([[expect.objectContaining({ ts: row!.card_ts })]]);
  expect(store.get(row!.id)!.status).toBe('expired');
});

it('the GitHub client refuses a 500 answer that carries a link and treats a 410 target as missing', async () => {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.on('data', () => {});
    request.on('end', () => {
      if (request.method === 'GET') {
        const status = request.url!.endsWith('/410') ? 410 : 404;
        response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      response.writeHead(500, { 'content-type': 'application/json' })
        .end(JSON.stringify({ html_url: 'https://github.example/c/9' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = github(`http://127.0.0.1:${(server.address() as { port: number }).port}`, 'synthetic-write-token');
    const signal = new AbortController().signal;
    await expect(client.post({ kind: 'github_pr_comment', repo: 'example/queue', number: 7, body: 'B' }, signal))
      .rejects.toThrow('github_unconfirmed');
    expect(await client.target('example/queue', 410, signal)).toBe('missing');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('an approved start a lead check takes while an earlier late notice is posted gets no late notice', async () => {
  config.leads = { tracks: [12, 13].map((number) => ({ runner: 'api' as const, repo: 'example/queue', number })),
    authors: ['lead-bot'] as [string], silent_minutes: 60, max_live: 2, max_runs_per_day: 40 };
  const dir = proposalDir(config, 'Ev-8');
  mkdirSync(dir, { recursive: true });
  for (const number of [12, 13]) {
    writeFileSync(join(dir, `${number}.json`), JSON.stringify({ kind: 'lead_start', repo: 'example/queue', number }));
  }
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  await collect(config, store, slack, { event_id: 'Ev-8', channel: 'CWORK', thread: '100.000001' });
  const rows = pendingRows();
  const tapped = Date.now() - 11 * 60_000;
  for (const row of rows) approve(row, tapped);
  // The lead check claims the second start while Slack takes the first notice.
  const lines = vi.fn(async (args: { thread_ts?: string; text: string }) => {
    store.claim(rows[1]!.id);
    return { ts: args.text ? '1' : '0' };
  });
  expect(await showAll(config, store, { chat: { postMessage: lines, update } }, tapped + 11 * 60_000)).toBe(true);
  expect(lines).toHaveBeenCalledTimes(1);
});

it('issue edits change only the named labels and report a partial edit as unconfirmed', async () => {
  const send = github('https://api.github.example', 'synthetic').post;
  const edit = { kind: 'github_issue_edit' as const, repo: comment.repo, number: 7, body: 'Edited',
    labels_add: ['new'], labels_remove: ['old / label'] };
  const url = 'https://github.example/example/queue/issues/7';
  const signal = AbortSignal.timeout(1000);
  const request = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json([{ name: 'new' }]))
    .mockResolvedValueOnce(Response.json([{ name: 'new' }]))
    .mockResolvedValueOnce(Response.json({ html_url: url }));
  expect(await send(edit, signal)).toBe(url);
  const path = 'https://api.github.example/repos/example/queue/issues/7';
  expect(request.mock.calls.map(([url, init]) => [init?.method, url, init?.body])).toEqual([
    ['POST', path + '/labels', '{"labels":["new"]}'],
    ['DELETE', path + '/labels/old%20%2F%20label', undefined],
    ['PATCH', path, '{"body":"Edited"}'],
  ]);
  request.mockClear();
  for (const name of ['.', '..']) {
    await expect(send({ ...edit, labels_remove: [name] }, signal)).rejects.toThrow('github_refused');
  }
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(send(edit, signal)).rejects.toThrow('github_unconfirmed');
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(send({ ...edit, labels_add: [] }, signal)).rejects.toThrow('github_refused');
});

it('an incomplete issue read cannot authorize an issue edit', async () => {
  const client = github('https://api.github.example', 'synthetic');
  const request = vi.spyOn(globalThis, 'fetch');
  for (const response of [{}, { number: 8 }, { number: 7, pull_request: null }]) {
    request.mockResolvedValueOnce(Response.json(response));
    await expect(client.target(comment.repo, 7, AbortSignal.timeout(1000))).rejects.toThrow('github_unconfirmed');
  }
});

it('a start that cannot begin shows its reason in its own line while the others on the card start', async () => {
  const numbers = [12, 13, 14, 15];
  const leads = { tracks: numbers.map((number) => ({ runner: 'api' as const, repo: 'example/queue', number })),
    authors: ['lead-bot'] as [string], silent_minutes: 60, max_live: 5, max_runs_per_day: 40, run: { brief_path: 'b',
      brief_sha256: '0'.repeat(64), timeout_s: 2700, out_path: join(folder, 'runs'), workdir: join(folder, 'work'), max_steps: 50 } };
  config.leads = leads;
  slack.chat.postMessage.mockClear();
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const dir = proposalDir(config, 'Ev-9');
  mkdirSync(dir, { recursive: true });
  const until = new Date(Date.now() + 2 * 24 * 60 * 60_000).toISOString().slice(0, 10);
  for (const number of numbers) {
    writeFileSync(join(dir, `${number}.json`), JSON.stringify({ kind: 'lead_start', repo: 'example/queue', number, until }));
  }
  await collect(config, store, slack, { event_id: 'Ev-9', channel: 'CWORK', thread: '100.000001' });
  const rows = pendingRows();
  approve(rows[0]!);
  const fires = new Fires(config.state_path);
  expect(fires.begin('manual', 'example/queue#13', Date.now(), 5)).toBe('ok');
  await start(leads, fires, store, () => { throw new Error('api runs need no routine'); });
  // The last start is being sent while the card is drawn: that is no unknown outcome.
  db().prepare("UPDATE proposals SET status = 'delivery_unknown', error = 'send_pending' WHERE id = ?").run(rows[3]!.id);
  expect(await showAll(config, store, slack, Date.now(), fires)).toBe(true);
  const { blocks } = (update.mock.calls.at(-1) as unknown as [{ blocks: { type: string; elements?: { text: string }[] }[] }])[0];
  expect(blocks.filter((block) => block.elements?.length === 2).map((block) => block.elements!.map(({ text }) => text))).toEqual([
    ['example/queue#12', 'Done (approved by <@UAPPROVER>).'],
    ['example/queue#13', 'Failed: lead_running. Nothing was written.'],
    ['example/queue#14', 'Done (approved by <@UAPPROVER>).'],
    ['example/queue#15', 'Approved by <@UAPPROVER>. Waiting for the lead unit.'],
  ]);
  expect(JSON.stringify(blocks)).not.toContain('proposal_approve');
  // Every line in the shared thread says which track it is about.
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const now = Date.now();
  db().prepare("UPDATE proposals SET status = 'approved', error = NULL, lead_checked_at = ? WHERE id = ?").run(now, rows[3]!.id);
  for (const [n, count] of [[0, 1], [2, 0]] as const) {
    const [run] = fires.ofProposal(rows[n]!.id);
    fires.claimRun(run!.fire_id, now);
    fires.move(run!.fire_id, ['running'], 'ended', { ended_at: now, action_count: count, stopped: 'All is said.' });
    fires.setOutcome(run!.fire_id, 'applied');
  }
  for (const at of [now, now + 11 * 60_000]) expect(await showAll(config, store, slack, at, fires)).toBe(true);
  store.refuse(rows[3]!.id, 'lead_limit');
  expect(await showAll(config, store, slack, now, fires)).toBe(true);
  const lines = (slack.chat.postMessage.mock.calls as unknown as [{ text: string; blocks?: unknown }][])
    .map(([args]) => args).filter((args) => !args.blocks).map((args) => args.text);
  expect(lines.filter((line) => !line.includes(' is at work'))).toEqual([
    'example/queue#13: Failed: lead_running. Nothing was written.',
    'example/queue#15: The start waits until another lead has finished its run.',
    'The lead of example/queue#12 finished and changed its issues. All is said.',
    'The lead of example/queue#14 finished and changed nothing. All is said.',
    'example/queue#15: The host has not checked this waiting start for over 10 minutes. Check that lead check is running.',
    expect.stringMatching(/^Run 1 on example\/queue#15 has not begun/),
    'example/queue#15: The start failed after waiting 24 hours for a free place (lead_limit).',
  ]);
  fires.close();
});
