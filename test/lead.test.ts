import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { showAll } from '../src/act.js';
import type { CardClient } from '../src/approve.js';
import { loadConfig, refuseReadableWriteToken } from '../src/config.js';
import type { Config } from '../src/config.js';
import { FixedError } from '../src/errors.js';
import { check, comments, failurePause, fire, Fires, lead, notices, openItems, queue, routine, runReasons, settle, start } from '../src/lead.js';
import type { Comment, OpenItems, Reach, Routine, Track } from '../src/lead.js';
import { Proposals } from '../src/proposal.js';
import { log } from '../src/runtime.js';

let folder: string;
let fires: Fires;
let leads: NonNullable<Config['leads']>;
// Track N of the example repository: every test track shares the one fire URL and token file.
let t: (n: number) => Extract<Track, { runner: 'routine' }>;
const MIN = 60_000;
const ok: Routine = async () => ({ session_url: 'https://claude.ai/code/session_x' });
const up: Reach = async () => {};
const noItems: OpenItems = async () => 0;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-lead-'));
  fires = new Fires(join(folder, 'state.db'));
  t = (n) => ({ runner: 'routine', repo: 'example/strategy', number: n, fire_url: 'https://api.example/fire',
    token_file: join(folder, 'routine') });
  leads = { tracks: [t(7), t(8), t(9)], authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40 };
});

afterEach(() => {
  fires.close();
  rmSync(folder, { recursive: true, force: true });
});

it('a route that cannot reach the routine host fires nothing and leaves the lease free', async () => {
  let called = false;
  const down: Reach = async () => { throw new TypeError('fetch failed'); };
  await expect(fire(leads, fires, async () => { called = true; return { session_url: 'https://x' }; }, t(7), 0, down))
    .rejects.toThrow('routine_unreachable');
  expect([called, fires.live()]).toEqual([false, []]);
  expect((await fire(leads, fires, ok, t(7), 1, up)).status).toBe('running');
});

it('a fire past the live-lead limit is refused and counted; a track holding a lease is never fired twice, even from a second process', async () => {
  const first = await fire(leads, fires, ok, t(7), 0, up);
  await expect(fire(leads, fires, ok, t(8), 1, up)).rejects.toThrow('lead_limit');
  expect(fires.live().map((run) => run.track)).toEqual(['example/strategy#7']);
  settle(fires, first.fire_id, 2);
  expect((await fire(leads, fires, ok, t(8), 3, up)).status).toBe('running');
  const other = new Fires(join(folder, 'state.db'));
  await expect(fire({ ...leads, max_live: 2, max_runs_per_day: 40 }, other, ok, t(8), 4, up)).rejects.toThrow('lead_running');
  other.close();
  expect((await fire({ ...leads, max_live: 2, max_runs_per_day: 40 }, fires, ok, t(9), 5, up)).status).toBe('running');
});

it('a fire whose answer is lost holds the lease and is never repeated; only a person frees it', async () => {
  const lost: Routine = async () => { throw new FixedError('routine_unconfirmed'); };
  const run = await fire(leads, fires, lost, t(7), 0, up);
  expect(run.status).toBe('delivery_unknown');
  await expect(fire(leads, fires, ok, t(7), 1, up)).rejects.toThrow('lead_running');
  expect(await check(leads, fires, async () => [], noItems, 10 * 60 * MIN)).toBe(false);
  settle(fires, run.fire_id, 2);
  expect((await fire(leads, fires, ok, t(7), 3, up)).status).toBe('running');
});

it('a refused or rate-limited fire created no session, so the lease is free again', async () => {
  for (const code of ['routine_refused', 'routine_limited'] as const) {
    const run = await fire(leads, fires, async () => { throw new FixedError(code); }, t(7), 0, up);
    expect(run.status).toBe(code === 'routine_refused' ? 'failed' : 'refused');
  }
  expect((await fire(leads, fires, ok, t(7), 1, up)).status).toBe('running');
});

it('two consecutive failures on one track notify once, retrying an unsuccessful post', async () => {
  const fail = async () => { throw new FixedError('routine_refused'); };
  const post = vi.fn(async () => {}).mockRejectedValueOnce(new FixedError('slack_send_failed'));
  await fire(leads, fires, fail, t(7), 0, up);
  await fire(leads, fires, fail, t(8), MIN, up);
  await notices(leads, fires, post);
  expect(post).not.toHaveBeenCalled();
  await fire(leads, fires, fail, t(7), 2 * MIN, up);
  await notices(leads, fires, post);
  expect(post).toHaveBeenCalledExactlyOnceWith(
    'Track example/strategy#7 failed twice on item unknown (routine_refused). https://github.com/example/strategy/issues/7');
  await notices(leads, fires, post);
  expect(post).toHaveBeenCalledTimes(2);
  await fire(leads, fires, fail, t(7), 3 * MIN, up);
  await notices(leads, fires, post);
  expect(post).toHaveBeenCalledTimes(2);
});

it('only the run\'s own "stopped at" line, by a configured author, ends it and frees the lease; a check never overwrites a settle that landed while it waited', async () => {
  const run = await fire(leads, fires, ok, t(7), 0, up);
  const said = (body: string, author = 'lead-bot', at = MIN): Comment => ({ body, author, at });
  const forged = [said(`stopped at · fire ${run.fire_id} · #3 · done`, 'someone'),
    said('stopped at · fire 0000000000000000 · #3 · done'),
    said(`a stop was requested for fire ${run.fire_id}`)];
  expect(await check(leads, fires, async () => forged, noItems, 2 * MIN)).toBe(true);
  expect(fires.get(run.fire_id)!.status).toBe('running');
  await expect(fire(leads, fires, ok, t(7), 3, up)).rejects.toThrow('lead_running');
  expect(await check(leads, fires, async () => [...forged, said(`stopped at · fire ${run.fire_id} · #3 · done`)], noItems, 4 * MIN))
    .toBe(true);
  expect(fires.get(run.fire_id)!.status).toBe('ended');

  const raced = await fire(leads, fires, ok, t(7), 5 * MIN, up);
  const slow = async () => { settle(fires, raced.fire_id, 6 * MIN); return []; };
  expect(await check(leads, fires, slow, noItems, 10 * 60 * MIN)).toBe(true);
  expect(fires.get(raced.fire_id)!.status).toBe('ended');
  expect((await fire(leads, fires, ok, t(7), 7 * MIN, up)).status).toBe('running');
});

it('a run with no line of its own for silent_minutes alerts once and starts no replacement', async () => {
  const run = await fire(leads, fires, ok, t(7), 0, up);
  const progress: Comment[] = [{ body: `progress · fire ${run.fire_id} · #3 · done`, author: 'lead-bot', at: 50 * MIN }];
  expect(await check(leads, fires, async () => progress, noItems, 100 * MIN)).toBe(true);
  expect(await check(leads, fires, async () => progress, noItems, 111 * MIN)).toBe(false);
  expect(fires.get(run.fire_id)!.status).toBe('silent');
  await expect(fire(leads, fires, ok, t(7), 112 * MIN, up)).rejects.toThrow('lead_running');
});

it('the fire request carries the run\'s text and the routine headers, and reads the session link', async () => {
  let seen: { headers: Record<string, unknown>; body: string } | undefined;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString(); });
    request.on('end', () => {
      seen = { headers: request.headers, body };
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'routine_fire',
        claude_code_session_id: 'session_x', claude_code_session_url: 'https://claude.ai/code/session_x' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(t(7).token_file, 'secret-token\n');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fire`;
  try {
    expect(await routine({ ...t(7), fire_url: url })('{"track":"example/strategy#7"}', AbortSignal.timeout(5000)))
      .toEqual({ session_url: 'https://claude.ai/code/session_x' });
  } finally {
    server.close();
  }
  expect(seen!.headers.authorization).toBe('Bearer secret-token');
  expect(seen!.headers['anthropic-version']).toBe('2023-06-01');
  expect(JSON.parse(seen!.body)).toEqual({ text: '{"track":"example/strategy#7"}' });
});

it('a routine fire refuses a limit, a refusal, and a server error carrying a session link', async () => {
  const answers: [number, object][] = [
    [429, {}],
    [403, {}],
    [500, { type: 'routine_fire', claude_code_session_id: 'session_x',
      claude_code_session_url: 'https://claude.ai/code/session_x' }],
  ];
  const server = createServer((request, response) => {
    request.on('data', () => {});
    request.on('end', () => {
      const [status, body] = answers.shift()!;
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  writeFileSync(t(7).token_file, 'secret-token\n');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fire`;
  try {
    const send = routine({ ...t(7), fire_url: url });
    for (const code of ['routine_limited', 'routine_refused', 'routine_unconfirmed']) {
      await expect(send('{"track":"example/strategy#7"}', AbortSignal.timeout(5000))).rejects.toThrow(code);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  expect(answers).toEqual([]);
});

function leadConfig(issues = 'issues') {
  return { workspace: 'TEXAMPLE', app: 'AEXAMPLE',
    bot_user: 'UBOT', users: ['UREADER'], channels: [], state_path: join(folder, 'state.db'),
    context_path: join(folder, 'role.md'), context_sha256: 'a'.repeat(64), router: { base_url:
      'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' }, leads,
    bash: { workdir: join(folder, 'work'), github_app: { app_id_env: 'APP_ID', private_key_env: 'APP_KEY',
      owner: 'example', permissions: { [issues]: 'read' } } } };
}

it('a process that calls the model refuses to start while it can read a lead token', () => {
  const file = join(folder, 'config.json');
  const write = (issues: string) => writeFileSync(file, JSON.stringify(leadConfig(issues)));
  // The lead reads track comments with the App's token, so an App without issues read is refused at load.
  write('contents');
  expect(() => loadConfig(file)).toThrow('invalid_config');
  write('issues');
  writeFileSync(t(7).token_file, 'secret-token\n');
  expect(() => refuseReadableWriteToken(loadConfig(file))).toThrow('write_token_readable');
});

function withoutTracks() {
  const file = join(folder, 'config.json');
  const repo = 'example/queue';
  const out_path = join(folder, 'out');
  const config = leadConfig();
  writeFileSync(file, JSON.stringify({ ...config,
    approvals: { approvers: ['UREADER'], repos: [repo], outbox_path: join(folder, 'work'), expire_minutes: 60,
      unattended: { enabled: true, kinds: ['github_issue_create'] } },
    leads: { ...leads, tracks: [], run: { brief_path: 'brief', brief_sha256: '0'.repeat(64),
      out_path, workdir: join(folder, 'lead') } } }));
  return { file, out_path, repo, proposals: new Proposals(config.state_path) };
}

it("an agent without leads can't write an issue", async () => {
  const { file, out_path, repo, proposals } = withoutTracks();
  const info = vi.spyOn(log, 'info');
  try {
    const now = Date.now();
    const issue = { kind: 'github_issue_create', repo, title: 'Title', body: 'Body' };
    const row = proposals.add('Ev', JSON.stringify(issue), { channel: 'C', thread: '1' }, now, now + MIN, 1)!;
    expect(row.decided_by).toBe('unattended');
    const manual = proposals.add('Ev2', JSON.stringify(issue), { channel: 'C', thread: '2' }, now, now + MIN)!;
    proposals.setCard(manual.id, '2');
    proposals.decide(manual.id, 'approved', 'UREADER', now);
    expect(await lead(['check', '--config', file])).toBe(true);
    expect(info.mock.calls.at(-1)?.[0]).toEqual({ event: 'lead_tracks', tracks: [], idle: 0 });
    expect(JSON.parse(readFileSync(join(out_path, `write-${row.id}.json`), 'utf8'))).toMatchObject({
      proposal: row.id, repo, target: 'issue', action: { kind: 'create_issue', title: issue.title, body: issue.body },
      attribution: expect.stringContaining(row.id) });
    expect(existsSync(join(out_path, `write-${manual.id}.json`))).toBe(true);
    const request = join(out_path, `write-${row.id}.json`);
    rmSync(request);
    expect(await lead(['check', '--config', file])).toBe(true);
    expect(existsSync(request)).toBe(false);
  } finally {
    info.mockRestore();
    proposals.close();
  }
});

it('a refused issue stays approved for the next trackless check', async () => {
  const { file, out_path, repo, proposals } = withoutTracks();
  try {
    const now = Date.now();
    const issue = { kind: 'github_issue_comment', repo, number: 1, body: 'Body' };
    const row = proposals.add('Ev', JSON.stringify(issue), { channel: 'C', thread: '1' }, now, now + MIN, 1)!;
    expect(await lead(['check', '--config', file])).toBe(false);
    expect(proposals.get(row.id)).toMatchObject({ status: 'failed', error: 'unattended_not_allowed' });
    expect(proposals.uncarded(now).map((r) => r.id)).toEqual([row.id]);
    proposals.setCard(row.id, '1');
    expect(proposals.unshown(now).map((r) => r.id)).toEqual([row.id]);
    expect(await lead(['check', '--config', file])).toBe(true);
    expect(existsSync(join(out_path, `write-${row.id}.json`))).toBe(false);
  } finally {
    proposals.close();
  }
});

it('a missing routine token is refused before any lease is taken', async () => {
  expect(() => routine(t(7))).toThrow('missing_credential');
  expect(fires.live()).toEqual([]);
});

function starts() {
  const proposals = new Proposals(join(folder, 'state.db'));
  const approve = (number: number, at = 1, until?: string) => {
    const row = proposals.add(`Ev-${number}`, JSON.stringify({ kind: 'lead_start', repo: 'example/strategy', number, until }),
      { channel: 'C', thread: '1' }, 0, MIN)!;
    proposals.setCard(row.id, `card-${number}`);
    proposals.decide(row.id, 'approved', 'UAPPROVER', at);
    return row.id;
  };
  const runner = vi.fn(() => ({ routine: ok, reach: up }));
  const postMessage = vi.fn(async (args: { thread_ts?: string; text: string }) => ({ ts: args.text ? '1' : '0' }));
  const update = vi.fn<CardClient['chat']['update']>(async () => {});
  const show = (now: number) => showAll({ leads } as Config, proposals,
    { chat: { postMessage, update } }, now, fires);
  return { proposals, approve, runner, postMessage, update, show };
}

it('an approved start is lost because two leads are busy', async () => {
  const { proposals, approve, runner } = starts();
  leads.max_live = 2;
  leads.tracks.push(t(10));
  const busy = await fire(leads, fires, ok, t(7), 0, up);
  await fire(leads, fires, ok, t(8), 0, up);
  const later = approve(9, 2);
  const first = approve(10);
  expect(await start(leads, fires, proposals, runner, MIN)).toBe(true);
  expect(runner).not.toHaveBeenCalled();
  expect(proposals.approved('lead_start').map((row) => row.id)).toEqual([first, later]);
  settle(fires, busy.fire_id, 2 * MIN);
  await start(leads, fires, proposals, runner, 6 * MIN);
  expect(proposals.get(first)).toMatchObject({ status: 'done', error: null });
  expect(proposals.get(later)?.status).toBe('approved');
  expect(runner).toHaveBeenCalledExactlyOnceWith(t(10));
  proposals.close();
});

it('a busy minute raises an alert while another check probes the last place', async () => {
  const { proposals, approve, runner } = starts();
  const first = approve(7);
  const waiting = approve(8);
  const reach = async () => {
    expect(await start(leads, fires, proposals, runner, 3)).toBe(true);
    expect(await check(leads, fires, async () => [], noItems, 3, proposals)).toBe(true);
  };
  expect(await start(leads, fires, proposals, () => ({ routine: ok, reach }), 2)).toBe(true);
  expect(runner).not.toHaveBeenCalled();
  expect(proposals.get(first)?.status).toBe('done');
  expect(proposals.get(waiting)?.status).toBe('approved');
  proposals.close();
});

it('an overlapping check with a broken runner cannot refuse a start being probed or raise an alert', async () => {
  const { proposals, approve } = starts();
  const id = approve(8);
  const broken = vi.fn(() => { throw new FixedError('missing_credential'); });
  const reach = async () => {
    expect(await start(leads, fires, proposals, broken, 3)).toBe(true);
  };
  const routine = vi.fn(ok);
  expect(await start(leads, fires, proposals, () => ({ routine, reach }), 2)).toBe(true);
  expect(broken).not.toHaveBeenCalled();
  expect(routine).toHaveBeenCalledTimes(1);
  expect(proposals.get(id)?.status).toBe('done');
  proposals.close();
});

it('a slower check cannot repeat an approved start after the faster check’s fire has ended', async () => {
  const { proposals, approve, runner } = starts();
  approve(8);
  const stale = proposals.approved('lead_start');
  await start(leads, fires, proposals, runner, 2);
  settle(fires, fires.live()[0]!.fire_id, 3);
  vi.spyOn(proposals, 'approved').mockReturnValueOnce(stale);
  expect(await start(leads, fires, proposals, runner, 4)).toBe(true);
  expect(runner).toHaveBeenCalledTimes(1);
  proposals.close();
});

it('a stopped check leaves an unfinished routine start that must raise an alert', async () => {
  const { proposals, approve } = starts();
  const id = approve(8);
  expect(fires.begin('pending', 'example/strategy#8', 2, leads.max_live, null, undefined,
    (db) => proposals.claim(id, db, 2))).toBe('ok');
  expect(await check(leads, fires, async () => [], noItems, 5 * MIN, proposals)).toBe(false);
  proposals.close();
});

it('a lost routine answer raises an alert even during the approved start timeout', async () => {
  const { proposals, approve } = starts();
  approve(8);
  const routine = async () => { throw new FixedError('routine_unconfirmed'); };
  expect(await start(leads, fires, proposals, () => ({ routine, reach: up }), 2)).toBe(false);
  expect(await check(leads, fires, async () => [], noItems, 3, proposals)).toBe(false);
  proposals.close();
});

it('an unreachable routine host still fails the check of an approved start', async () => {
  const { proposals, approve } = starts();
  const id = approve(8);
  const reach = async () => { throw new TypeError('fetch failed'); };
  expect(await start(leads, fires, proposals, () => ({ routine: ok, reach }), 2)).toBe(false);
  expect(proposals.get(id)).toMatchObject({ status: 'failed', error: 'routine_unreachable' });
  expect(fires.live()).toEqual([]);
  proposals.close();
});

it('a waiting start is told every five minutes', async () => {
  const { proposals, approve, runner, show, postMessage } = starts();
  await fire(leads, fires, ok, t(7), 0, up);
  approve(8);
  for (const minute of [1, 6, 11]) {
    expect(await start(leads, fires, proposals, runner, minute * MIN)).toBe(true);
    expect(await show(minute * MIN)).toBe(true);
  }
  expect(postMessage.mock.calls).toEqual([[{ channel: 'C', thread_ts: 'card-8',
    text: 'The start waits until another lead has finished its run.' }]]);
  proposals.close();
});

it('a stopped checker leaves a waiting start silent, and recovery repeats the waiting line', async () => {
  const { proposals, approve, runner, show, postMessage } = starts();
  await fire(leads, fires, ok, t(7), 0, up);
  approve(8);
  await start(leads, fires, proposals, runner, MIN);
  await show(MIN);
  await show(11 * MIN);
  expect(postMessage).toHaveBeenCalledTimes(1);
  await show(12 * MIN);
  expect(postMessage.mock.calls[1]![0].text).toContain('not checked');
  await show(13 * MIN);
  await start(leads, fires, proposals, runner, 14 * MIN);
  await show(14 * MIN);
  expect(postMessage).toHaveBeenCalledTimes(2);
  proposals.close();
});

it('a newly claimed start looks lost after a long wait for capacity', async () => {
  const { proposals, approve, runner } = starts();
  const busy = await fire(leads, fires, ok, t(7), 0, up);
  approve(8);
  await start(leads, fires, proposals, runner, MIN);
  settle(fires, busy.fire_id, 19 * MIN);
  const routine = async () => {
    expect(proposals.unshown(20 * MIN)).toEqual([]);
    expect(proposals.unshown(36 * MIN)).toMatchObject([{ error: 'send_pending' }]);
    return { session_url: 'https://claude.ai/code/session_x' };
  };
  expect(await start(leads, fires, proposals, () => ({ routine, reach: up }), 20 * MIN)).toBe(true);
  proposals.close();
});

it('a start waits for ever', async () => {
  const { proposals, approve, runner, show, postMessage } = starts();
  await fire(leads, fires, ok, t(7), 0, up);
  const id = approve(8);
  const day = 24 * 60 * MIN;
  await start(leads, fires, proposals, runner, day);
  expect(proposals.get(id)?.status).toBe('approved');
  await show(day);
  expect(await start(leads, fires, proposals, runner, day + 1)).toBe(true);
  expect(proposals.get(id)).toMatchObject({ status: 'failed', error: 'lead_limit' });
  postMessage.mockRejectedValueOnce(new Error('slack down'));
  expect(await show(day + 1)).toBe(false);
  expect(await show(day + 2)).toBe(true);
  await show(day + 3);
  expect(postMessage).toHaveBeenCalledTimes(3);
  expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ thread_ts: 'card-8', text: expect.stringMatching(/24 hours.*lead_limit/) }));
  proposals.close();
});

it('a track since unlisted is refused in its thread even when all places are taken', async () => {
  const { proposals, approve, runner, show, postMessage } = starts();
  await fire(leads, fires, ok, t(7), 0, up);
  const id = approve(99);
  expect(await start(leads, fires, proposals, runner, 2)).toBe(true);
  expect(proposals.get(id)).toMatchObject({ status: 'failed', error: 'track_not_listed' });
  await show(2);
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('track_not_listed') }));
  proposals.close();
});

it('an older fire table gains nullable columns without losing its rows, and one from before tracks spanned repositories is replaced when empty and refused when it holds fires', () => {
  fires.close();
  const older = join(folder, 'older.db');
  const old = new DatabaseSync(older);
  old.exec(`CREATE TABLE lead_fires (fire_id TEXT PRIMARY KEY, track TEXT NOT NULL, status TEXT NOT NULL,
    session_url TEXT, fired_at REAL NOT NULL, ended_at REAL, error TEXT) STRICT;
    INSERT INTO lead_fires (fire_id, track, status, fired_at, error)
      VALUES ('old', 'example/strategy#7', 'failed', 0, 'bash_sandbox_unavailable');`);
  old.close();
  fires = new Fires(older);
  expect(fires.get('old')).toMatchObject({ fire_id: 'old', track: 'example/strategy#7', status: 'failed',
    error: 'bash_sandbox_unavailable', error_detail: null, stopped: null, action_count: null, open_items: null, newest_item_at: null });
  fires.close();

  const path = join(folder, 'old.db');
  const make = (rows: boolean) => {
    const db = new DatabaseSync(path);
    db.exec(`DROP TABLE IF EXISTS lead_fires; CREATE TABLE lead_fires (fire_id TEXT PRIMARY KEY, track INTEGER NOT NULL,
      status TEXT NOT NULL, session_url TEXT, fired_at REAL NOT NULL, ended_at REAL, error TEXT) STRICT;`);
    if (rows) db.exec("INSERT INTO lead_fires VALUES ('f', 7, 'running', NULL, 0, NULL, NULL)");
    db.close();
  };
  make(true);
  expect(() => new Fires(path)).toThrow('lead_state_outdated');
  make(false);
  fires = new Fires(path);
  expect(fires.begin('g', 'example/strategy#7', 0, 1)).toBe('ok');
});

it('the check reports the newest open item per track across pages and null when none are open', async () => {
  const lines: unknown[] = [];
  vi.spyOn(log, 'info').mockImplementation(((line: unknown) => { lines.push(line); }) as never);
  const first = '2026-01-01T01:00:00Z';
  const second = '2026-01-02T01:00:00Z';
  const open = (updated_at: string, repo = 'strategy') => ({ state: 'open', updated_at, number: 1, user: { login: 'person' }, created_at: first,
    repository_url: `https://api.github.com/repos/example/${repo}` });
  const closed = { ...open(second), state: 'closed', closed_at: second };
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json([open(first), ...Array(99).fill(closed)]))
    .mockResolvedValueOnce(Response.json([open(second), open(first)]))
    .mockResolvedValueOnce(Response.json([open(first), open(second, 'other')]))
    .mockResolvedValueOnce(Response.json([closed]));
  try {
    await fire(leads, fires, ok, t(7), 0, up);
    expect(await check(leads, fires, async () => [], openItems(async () => 'token'), MIN)).toBe(true);
    expect(lines.at(-1)).toEqual({ event: 'lead_tracks', idle: 1, tracks: [
      { track: 'example/strategy#7', live: true, waiting: false, reasons: [], open_items: 3, newest_item_at: second },
      { track: 'example/strategy#8', live: false, waiting: false, reasons: [], open_items: 1, newest_item_at: first },
      { track: 'example/strategy#9', live: false, waiting: false, reasons: [], open_items: 0, newest_item_at: null }] });
  } finally {
    vi.restoreAllMocks();
  }
});

it('an unreadable item repository, time or count fails the check and leaves the track unread', async () => {
  const lines: unknown[] = [];
  vi.spyOn(log, 'info').mockImplementation(((line: unknown) => { lines.push(line); }) as never);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json([{ state: 'open', repository_url: 'https://api.github.com/repos/example/strategy', updated_at: 'invalid' }]))
    .mockResolvedValueOnce(Response.json([{ state: 'open', updated_at: '2026-01-01T01:00:00Z' }]))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  try {
    expect(await check(leads, fires, async () => [], openItems(async () => 'token'), MIN)).toBe(false);
    expect(lines.at(-1)).toEqual({ event: 'lead_tracks', idle: 0, tracks: [
      { track: 'example/strategy#7', live: false, waiting: false, reasons: null, open_items: null, newest_item_at: null },
      { track: 'example/strategy#8', live: false, waiting: false, reasons: null, open_items: null, newest_item_at: null },
      { track: 'example/strategy#9', live: false, waiting: false, reasons: null, open_items: null, newest_item_at: null }] });
  } finally {
    vi.restoreAllMocks();
  }
});

it('a person cannot settle a fire that already ended or failed', async () => {
  const ended = await fire(leads, fires, ok, t(7), 0, up);
  settle(fires, ended.fire_id, 10);
  const failed = await fire(leads, fires, async () => { throw new FixedError('routine_refused'); }, t(8), 20, up);
  for (const before of [fires.get(ended.fire_id)!, fires.get(failed.fire_id)!]) {
    expect(['ended', 'failed']).toContain(before.status);
    expect(() => settle(fires, before.fire_id, 99)).toThrow('unknown_fire');
    expect(fires.get(before.fire_id)).toMatchObject({
      status: before.status, ended_at: before.ended_at, error: before.error });
  }
});

it('a running fire whose track was taken out of the config keeps its lease and is reported', async () => {
  const warnings: unknown[] = [];
  vi.spyOn(log, 'warn').mockImplementation(((line: unknown) => { warnings.push(line); }) as never);
  try {
    const run = await fire(leads, fires, ok, t(7), 0, up);
    const comments = vi.fn(async () => []);
    const listed = { ...leads, tracks: [t(8), t(9)] };
    expect(await check(listed, fires, comments, noItems, MIN)).toBe(false);
    expect(comments).not.toHaveBeenCalled();
    expect(warnings).toContainEqual({ event: 'lead_track_unlisted', fire: run.fire_id, track: 'example/strategy#7' });
    expect(fires.get(run.fire_id)!.status).toBe('running');
  } finally {
    vi.restoreAllMocks();
  }
});

const time = (minute: number) => new Date(minute * MIN).toISOString();
const sub = (number: number, minute = 0) => ({ number, state: 'open', created_at: time(0), updated_at: time(minute),
  repository_url: 'https://api.github.com/repos/example/strategy', user: { login: 'person' } });

async function watch(runs: number | string = 10, stopped = 'done', finishFirst = typeof runs === 'number') {
  const track = { repo: 'example/strategy', number: 7, runner: 'api' as const };
  leads.tracks = [track];
  leads.builders = ['Builder[bot]'];
  leads.run = { out_path: folder, workdir: join(folder, 'work'), timeout_s: 600, brief_path: 'brief',
    brief_sha256: '0'.repeat(64), max_steps: 50 };
  const { proposals, show, postMessage, update, approve, runner } = starts();
  const duration = typeof runs === 'string' ? { until: runs } : { runs };
  const row = proposals.add('Ev-watch', JSON.stringify({ kind: 'lead_start', repo: track.repo, number: 7, ...duration }),
    { channel: 'C', thread: '1' }, 0, 60_000)!;
  proposals.setCard(row.id, 'card');
  proposals.decide(row.id, 'approved', 'UAPPROVER', 1);
  await start(leads, fires, proposals, () => ({ routine: ok, reach: up }), 2);
  const end = (minute: number, details: { more?: boolean; action_count?: number; awaits?: string[] } = {}) => {
    const id = fires.live()[0]!.fire_id;
    fires.move(id, ['running'], 'ended', { ended_at: minute * MIN, stopped, ...details });
    fires.setOutcome(id, 'applied');
  };
  if (finishFirst) end(1);
  const fetch = vi.spyOn(globalThis, 'fetch');
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const token = async () => 'token';
  const pass = async (minute: number, items: object[], ...changes: Response[]) => {
    fetch.mockResolvedValueOnce(Response.json(items));
    for (const response of changes) fetch.mockResolvedValueOnce(response);
    return check(leads, fires, comments(token), openItems(token), minute * MIN, proposals);
  };
  return { pass, end, fetch, info, warn, proposals, show, postMessage, update, approve, runner, id: row.id, track };
}

it('waiting preserves all ten runs and backs off from settlement to four hours, resetting after success', async () => {
  const { proposals, pass, end, info } = await watch(10, 'done', false);
  try {
    const grant = proposals.latestStart('example/strategy#7')!;
    let minute = 1;
    for (const delay of [30, 60, 120, 240, 240]) {
      const run = fires.live()[0]!;
      fires.move(run.fire_id, ['running'], 'waiting', { ended_at: minute * MIN, error: 'model_limit' });
      expect(fires.ofProposal(grant.id)).toHaveLength(0);
      minute += delay;
      expect(await pass(minute - 1, [])).toBe(true);
      expect(fires.live()).toEqual([]);
      expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ waiting: true, needs: [] }] });
      expect(await pass(minute, [])).toBe(true);
      const next = fires.live()[0]!;
      expect(JSON.parse(readFileSync(join(folder, `start-${next.fire_id}.json`), 'utf8'))).toMatchObject({ run: 1, runs: 10 });
      minute++;
    }
    end(minute);
    await pass(minute + 20, []);
    const second = fires.live()[0]!;
    fires.move(second.fire_id, ['running'], 'waiting', { ended_at: (minute + 21) * MIN, error: 'model_down' });
    await pass(minute + 51, []);
    const retry = fires.live()[0]!;
    expect(runReasons(retry)).toEqual([{ reason: 'empty', item: null }]);
    expect(fires.ofProposal(grant.id)[1]?.fire_id).toBe(retry.fire_id);
  } finally {
    proposals.close();
    vi.restoreAllMocks();
  }
});

it('a slow check cannot bypass the doubled delay after a faster retry also waits', async () => {
  const { proposals, pass } = await watch(1, 'done', false);
  try {
    const wait = (minute: number) => fires.move(fires.live()[0]!.fire_id, ['running'], 'waiting',
      { ended_at: minute * MIN, error: 'model_limit' });
    wait(1);
    const slow = await check(leads, fires, async () => [], async () => {
      await pass(31, []);
      wait(32);
      return 0;
    }, 31 * MIN, proposals);
    expect(slow).toBe(true);
    expect(fires.live()).toEqual([]);
    await pass(92, []);
    expect(fires.live()).toHaveLength(1);
  } finally {
    proposals.close();
    vi.restoreAllMocks();
  }
});

it('a lead stops at night and nobody knows until noon, or the next failure is hidden by the first', async () => {
  const { proposals, pass, info } = await watch(3);
  try {
    await pass(21, []);
    const first = fires.live()[0]!;
    fires.move(first.fire_id, ['running'], 'failed', { ended_at: 22 * MIN, error: 'lead_reply_invalid' });
    const failed = { kind: 'failed', item: `${first.track} ${first.fire_id}`, what: 'lead_reply_invalid', since: time(22) };
    for (const minute of [23, 10 * 24 * 60]) {
      await pass(minute, []);
      expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ needs: [failed] }] });
    }

    const now = 11 * 24 * 60 * MIN;
    const row = proposals.add('Ev-again', proposals.latestStart(first.track)!.content,
      { channel: 'C', thread: '2' }, now, now + MIN)!;
    proposals.decide(row.id, 'approved', 'UAPPROVER', now + 1);
    await start(leads, fires, proposals, () => ({ routine: ok, reach: up }), now + 2);
    const second = fires.live()[0]!;
    fires.move(second.fire_id, ['running'], 'failed', { error: failed.what });
    await pass(now / MIN + 2, []);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ needs: [
      { ...failed, item: `${second.track} ${second.fire_id}`, since: null }] }] });
  } finally {
    proposals.close();
    vi.restoreAllMocks();
  }
});

it.each([[2, 22], [3, 42]])('a host failure hides an ended series and a question (approved %i, ended at minute %i)', async (runs, minute) => {
  const stopped = 'needs_decision: ' + 'a'.repeat(310);
  const { proposals, pass, info } = await watch(runs);
  try {
    await pass(21, []);
    const { track, fire_id: fire } = fires.live()[0]!;
    fires.move(fire, ['running'], 'ended', { ended_at: minute * MIN, stopped });
    writeFileSync(join(folder, `outcome-${fire}.json`), JSON.stringify({ fire, outcome: 'failed', reason: 'apply_failed' }));
    await pass(10 * 24 * 60, [sub(1)]);
    const item = `${track} ${fire}`;
    const since = time(minute);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ needs: [
      { kind: 'failed', item, what: 'apply_failed', since },
      { kind: 'ended', item, what: null, since },
      { kind: 'asks', item, what: stopped.slice(0, 300), since },
    ] }] });
  } finally {
    proposals.close();
    vi.restoreAllMocks();
  }
});

it('a track without a start needs help only with open items and an unread track stays unknown', async () => {
  const { proposals, pass, info } = await watch();
  try {
    leads.tracks = [{ runner: 'api', repo: 'example/strategy', number: 8 }];
    await pass(2, [sub(1)]);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ needs: [
      { kind: 'none', item: 'example/strategy#8', what: null, since: null }] }] });
    await pass(3, []);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ needs: [] }] });
    expect(await pass(4, [{}])).toBe(false);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ needs: null }] });
  } finally {
    proposals.close();
    vi.restoreAllMocks();
  }
});

it.each([
  [20, false, 'The lead goes on with the rest by itself.'],
  [20, true, 'The lead goes on with the rest by itself.'],
  [1, false, 'It starts again with a new approval.'],
] as const)('a person knows whether to restart after a question in run 1 of %i (next running %s)', async (runs, running, next) => {
  const { proposals, pass } = await watch(runs, 'needs_decision #3: Keep the old mail?');
  try {
    if (running) {
      expect(await pass(21, [])).toBe(true);
      expect(fires.live()).toHaveLength(1);
    }
    const post = vi.fn(async () => {});
    await notices(leads, fires, post);
    expect(post).toHaveBeenCalledExactlyOnceWith(
      `The lead of example/strategy#7 has a question: Keep the old mail? https://github.com/example/strategy/issues/7 ${next}`);
  } finally {
    proposals.close();
    vi.restoreAllMocks();
  }
});

const changes = (editor: string | null, ...nodes: [string, string, number][]) => Response.json({
  data: { repository: { issue: {
    editor: editor && { login: editor, __typename: 'User' }, lastEditedAt: editor && time(4),
    comments: { nodes: nodes.map(([login, body, minute]) => ({ body, createdAt: time(minute),
      author: { login: login.replace('[bot]', ''), __typename: login.endsWith('[bot]') ? 'Bot' : 'User' } })),
    pageInfo: { hasPreviousPage: false, startCursor: null } },
  } } },
});

it('labels, links, pull requests, progress and the lead’s plan stay quiet until a builder sends an item back', async () => {
  const { pass, fetch, proposals } = await watch();
  try {
    const own = { ...sub(4, 5), user: { login: 'lead-bot' }, created_at: time(5) };
    expect(await pass(21, [sub(1), sub(2, 5), { ...sub(3, 5), pull_request: {} }, own],
      changes('lead-bot', ['lead-bot', 'plan', 3], ['builder[bot]', 'progress', 4],
        ['other[bot]', 'done', 4], ['person', 'old', 1]), changes(null))).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fires.live()).toHaveLength(0);
    expect(await pass(22, [sub(1), sub(2, 22)], changes(null, ['builder[bot]', '<!-- shipru stopped-review -->', 22]))).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'sent_back', item: 'example/strategy#2' }]);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a partial comments read cannot consume a human edit or reply while the gap batches closures and empty once', async () => {
  const { pass, end, info, proposals } = await watch();
  try {
    const items = [sub(1, 5), sub(2, 5)];
    expect(await pass(5, items, changes('person'), Response.json({ errors: [{}] }))).toBe(false);
    const missing = await changes('person').json();
    missing.data.repository.issue.editor = null;
    expect(await pass(6, items, Response.json(missing))).toBe(false);
    expect(await pass(6, items, changes('person'), changes(null, ['person', 'reply', 5]))).toBe(true);
    expect(await pass(7, [sub(1, 0), sub(2, 5)])).toBe(false);
    const closed = items.map((item) => ({ ...item, state: 'closed', updated_at: time(8), closed_at: time(8) }));
    expect(await pass(20, closed, changes(null), changes(null))).toBe(true);
    expect(fires.live()).toHaveLength(0);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ waiting: true, needs: [], reasons: expect.any(Array) }] });
    expect(await pass(21, closed)).toBe(true);
    expect(info.mock.calls.at(-1)?.[0]).toMatchObject({ tracks: [{ live: true, needs: [] }] });
    expect(runReasons(fires.live()[0]!).map(({ reason }) => reason)).toEqual(['answered', 'answered', 'closed', 'closed', 'empty']);
    end(22);
    expect(await pass(45, closed)).toBe(true);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('more continues once after a closed run with no actions', async () => {
  const { pass, end, proposals } = await watch();
  try {
    const items = [closedItem(1, 2), sub(2)];
    expect(await pass(21, items, changes(null))).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'closed', item: 'example/strategy#1' }]);
    end(22, { more: true, action_count: 0 });
    expect(await pass(42, items)).toBe(true);
    expect(fires.live()).toHaveLength(1);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'more', item: null }]);
    end(43, { more: true, action_count: 0 });
    expect(await pass(63, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('more waits for the gap, starts once across overlapping checks and cannot repeat with no actions', async () => {
  const { pass, end, proposals } = await watch(5, 'done', false);
  try {
    end(1, { more: true, action_count: 1 });
    leads.gap_minutes = 5;
    expect(await pass(5, [sub(1)])).toBe(true);
    expect(fires.live()).toHaveLength(0);
    expect(await Promise.all([pass(6, [sub(1)]), pass(6, [sub(1)])])).toEqual([true, true]);
    expect(fires.live()).toHaveLength(1);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'more', item: null }]);
    end(7, { more: true, action_count: 0 });
    expect(await pass(12, [sub(1)])).toBe(true);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

const refused = { action: 'create_issue', repo: 'example/strategy', outcome: 'refused', title: 'Work', bot_reason: 'paths' };

function applied(minute: number, actions?: unknown) {
  const fire = fires.live()[0]!.fire_id;
  fires.move(fire, ['running'], 'ended', { ended_at: minute * MIN, stopped: 'done' });
  writeFileSync(join(folder, `outcome-${fire}.json`), JSON.stringify({ fire, outcome: 'applied', actions }));
  return fire;
}

it('a partial refusal starts one repair after the gap on an unchanged track, even if the repair is refused', async () => {
  const { pass, proposals, show, postMessage } = await watch(5, 'done', false);
  try {
    leads.gap_minutes = 5;
    const first = applied(1, [refused, { ...refused, outcome: 'created', number: 2, extra: true }]);
    expect(await pass(5, [sub(1)])).toBe(true);
    expect(fires.live()).toHaveLength(0);
    expect(fires.get(first)).toMatchObject({ outcome: 'applied', refused_count: 1 });
    rmSync(join(folder, `outcome-${first}.json`));
    expect(await pass(6, [sub(1)])).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'refused', item: null }]);
    expect(fires.claimRun(fires.live()[0]!.fire_id, 6 * MIN)).toBe(true);
    await show(6 * MIN);
    expect(postMessage.mock.calls.at(-1)![0].text).toContain('the bot refused a part of the last plan');
    const repair = applied(7, [refused]);
    expect(await pass(12, [sub(1)])).toBe(true);
    expect(fires.get(repair)?.refused_count).toBe(1);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it.each([
  { kind: 'missing', actions: undefined, warnings: 0 },
  { kind: 'malformed', actions: [refused, { ...refused, number: 'bad' }], warnings: 1 },
])('$kind actions leave the plan applied without starting a repair', async ({ actions, warnings }) => {
  const { pass, proposals, warn } = await watch(5, 'done', false);
  try {
    const fire = applied(1, actions);
    expect(await pass(21, [sub(1)])).toBe(true);
    expect(await pass(22, [sub(1)])).toBe(true);
    expect(fires.get(fire)).toMatchObject({ status: 'ended', outcome: 'applied', refused_count: 0 });
    expect(fires.live()).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(warnings);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

const closedItem = (number: number, minute: number) =>
  ({ ...sub(number, minute), state: 'closed', closed_at: time(minute) });

it.each([
  ['a change that nothing waits for starts a run of its own, or is lost', [closedItem(1, 11), sub(2)], {}, 360, ['closed 1']],
  ['a change that the last run waits for is gathered too', [closedItem(1, 11), closedItem(3, 15), sub(2)], {}, 21, ['closed 1', 'closed 3']],
  ['an urgent issue is gathered', [closedItem(1, 11), sub(2), { ...sub(4, 12), created_at: time(12), labels: [{ name: 'p0' }] }], {}, 21, ['closed 1', 'added 4']],
  ['an added issue without an urgent label hurries', [sub(2), { ...sub(4, 12), created_at: time(12), labels: [{ name: 'P2' }] }], {}, 360, ['added 4']],
  ['more waits with the rest', [closedItem(1, 11), sub(2)], { more: true, action_count: 1 }, 21, ['closed 1', 'more null']],
  ['a lead without the setting gathers', [closedItem(1, 11), sub(2)], { gather: false }, 21, ['closed 1']],
  ['a run without rows gathers', [closedItem(1, 11), sub(2)], { rows: false }, 21, ['closed 1']],
] as const)('%s', async (_name, items, last, starts, reasons) => {
  const { pass, end, proposals } = await watch(5, 'done', false);
  try {
    const { rows = true, gather = true, ...details } = last as { rows?: boolean; gather?: boolean };
    if (gather) Object.assign(leads, { gather_minutes: 360, urgent_labels: ['P0'] });
    end(1, { ...details, ...rows ? { awaits: ['example/strategy#3'] } : {} });
    // Each check sees a changed item once, and keeps why it matters in the database.
    const changed = items.filter((item) => item.updated_at !== time(0));
    expect(await pass(16, [...items], ...changed.map(() => changes(null)))).toBe(true);
    expect(fires.live()).toHaveLength(0);
    for (const minute of [starts, starts + 1]) {
      expect(fires.live()).toHaveLength(0);
      expect(await pass(minute, [...items])).toBe(true);
      if (starts === 21 || minute > starts) break;
    }
    expect(runReasons(fires.live()[0]!).map(({ reason, item }) => `${reason} ${item && item.split('#')[1]}`)).toEqual(reasons);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('merges before and during a manual run wait for deployment even if no check saw them close', async () => {
  const { pass, end, proposals } = await watch();
  try {
    const path = leads.live_path = join(folder, 'live.json');
    const issues = ['example/strategy#1', 'example/strategy#2'];
    const write = (live_since: string | null) => writeFileSync(path, JSON.stringify({
      rows: [{ issues, products: [{ product: 'a', live_since }] }],
    }));
    write(null);
    expect(await pass(2, [sub(1), sub(2)])).toBe(true);
    expect(fires.begin('manual', 'example/strategy#7', 4 * MIN, 1)).toBe('ok');
    fires.move('manual', ['delivery_unknown'], 'running');
    end(6);
    const items = [closedItem(1, 3), closedItem(2, 5)];
    expect(await pass(26, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
    write(time(27));
    expect(await pass(27, items)).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([
      ...issues.map((item) => ({ reason: 'live', item })), { reason: 'empty', item: null }]);
    end(28);
    expect(await pass(48, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a last closure waits across another run for every product of every row and gives live once', async () => {
  const { pass, end, proposals } = await watch();
  try {
    const path = leads.live_path = join(folder, 'live.json');
    const issues = ['Example/Strategy#1'];
    const write = (live_since: string | null) => writeFileSync(path, JSON.stringify({ rows: [
      { issues, products: [{ product: 'a', live_since: time(3) }, { product: 'b', live_since }] },
      { issues, products: [{ product: 'c', live_since: time(4) }] },
    ] }));
    const items = [closedItem(1, 2)];
    write(null);
    expect(await pass(21, items, changes(null))).toBe(true);
    expect(fires.live()).toHaveLength(0);
    items[0]!.updated_at = time(22);
    expect(await pass(22, items, changes('person', ['person', 'reply', 22]))).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'answered', item: 'example/strategy#1' }]);
    end(23);
    expect(await pass(43, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
    write(time(44));
    expect(await pass(44, items)).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([
      { reason: 'live', item: 'example/strategy#1' }, { reason: 'empty', item: null }]);
    end(45);
    expect(await pass(65, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('only mapped products change a closure reason and the lead’s own closure stays quiet', async () => {
  const { pass, proposals } = await watch();
  try {
    const path = leads.live_path = join(folder, 'live.json');
    writeFileSync(path, JSON.stringify({ rows: [
      { issues: ['example/strategy#1'], products: [] },
      { issues: ['example/strategy#2', 'example/strategy#3'], products: [{ product: 'a', live_since: time(4) }] },
    ] }));
    const own = { ...closedItem(3, 2), closed_by: { login: 'Lead-Bot' } };
    expect(await pass(21, [closedItem(1, 2), closedItem(2, 2), own, sub(4)],
      changes(null), changes(null), changes(null))).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([
      { reason: 'closed', item: 'example/strategy#1' }, { reason: 'live', item: 'example/strategy#2' }]);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('bad live data releases new closures only and a stale file cannot hold an item beyond 48 hours', async () => {
  const { pass, end, warn, proposals } = await watch();
  try {
    const path = leads.live_path = join(folder, 'live.json');
    const write = (live_since: string | null) => writeFileSync(path, JSON.stringify({ rows: [
      { issues: ['example/strategy#1', 'example/strategy#2'], products: [{ product: 'a', live_since }] },
    ] }));
    write(null);
    expect(await pass(2, [sub(2), sub(3)])).toBe(true);
    // An item first seen already closed must not bypass the hold as an addition.
    expect(await pass(21, [closedItem(1, 3), sub(2), sub(3)], changes(null))).toBe(true);
    expect(fires.live()).toHaveLength(0);
    write('invalid');
    const items = [closedItem(1, 3), closedItem(2, 22), sub(3)];
    expect(await pass(22, items, changes(null))).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'lead_live_unread' });
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'closed', item: 'example/strategy#2' }]);
    end(23);
    write(time(24));
    utimesSync(path, 0, 0);
    const expiry = 21 + 48 * 60;
    expect(await pass(expiry - 22, items)).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'daily', item: null }]);
    end(expiry - 21);
    expect(await pass(expiry - 1, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
    // The item can leave the sub-issue list while held and return after expiry.
    expect(await pass(expiry, items.slice(1))).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'closed', item: 'example/strategy#1' }]);
    end(expiry + 1);
    write(null);
    expect(await pass(expiry + 21, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
    write(time(expiry + 22));
    expect(await pass(expiry + 22, items)).toBe(true);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('only an urgent stuck pair starts a run and an unreadable file cannot rearm it', async () => {
  const { pass, end, warn, proposals } = await watch();
  try {
    const path = leads.stuck_path = join(folder, 'watch.json');
    const pair = { item: 'example/strategy#1', state: 'building', hours: 3, urgent: true };
    const items = [sub(1)];
    const write = (stuck: object[]) => writeFileSync(path, JSON.stringify({ stuck }));
    write([{ ...pair, urgent: false }]);
    await pass(21, items);
    expect(fires.live()).toHaveLength(0);
    write([pair]);
    await pass(22, items);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'stuck', item: 'example/strategy#1 (building)' }]);
    end(23);
    utimesSync(path, 0, 0);
    await pass(61, items);
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'lead_stuck_unread' });
    write([pair]);
    await pass(62, items);
    expect(fires.live()).toHaveLength(0);
    write([]);
    await pass(63, items);
    write([pair]);
    await pass(64, items);
    expect(fires.live()).toHaveLength(1);
    end(65);
    write([{ ...pair, state: 'review', urgent: false }]);
    await pass(65 + 1439, items);
    expect(fires.live()).toHaveLength(0);
    await pass(65 + 1440, items);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'daily', item: null },
      { reason: 'stuck', item: 'example/strategy#1 (review)' }]);
    end(65 + 1441);
    rmSync(path);
    expect(await pass(65 + 1461, [...items, sub(2)])).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'added', item: 'example/strategy#2' }]);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a manual run resets the standing track’s gap and daily clock', async () => {
  const { pass, end, proposals } = await watch();
  try {
    leads.gap_minutes = 5;
    expect(await pass(2, [sub(1)])).toBe(true);
    expect(fires.begin('manual', 'example/strategy#7', 1439 * MIN, 1)).toBe('ok');
    fires.move('manual', ['delivery_unknown'], 'running');
    end(1440);
    expect(await pass(1441, [sub(1)])).toBe(true);
    expect(await pass(1444, [sub(1), sub(2)])).toBe(true);
    expect(fires.live()).toHaveLength(0);
    expect(await pass(1445, [sub(1), sub(2)])).toBe(true);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'added', item: 'example/strategy#2' }]);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it.each(['overdue', 'silenced'])('an applied but %s manual run cannot continue a standing start', async (condition) => {
  const { pass, proposals } = await watch();
  try {
    expect(fires.begin('manual', 'example/strategy#7', 2 * MIN, 1)).toBe('ok');
    fires.move('manual', ['delivery_unknown'], 'running');
    if (condition === 'silenced') {
      expect(await pass(23, [sub(1)])).toBe(false);
      leads.run!.timeout_s = 1800; // A longer deadline cannot undo a recorded silence.
    }
    expect(fires.move('manual', ['running', 'silent'], 'ended', { ended_at: 24 * MIN })).toBe(true);
    expect(fires.setOutcome('manual', 'applied')).toBe(true);
    expect(await pass(24 + 1440, [sub(1)])).toBe(true);
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a live limit refusal during overlapping checks cannot consume an approved run or strand its pending reasons', async () => {
  const { pass, proposals } = await watch();
  try {
    expect(await pass(2, [sub(1, 2)], changes(null, ['person', 'reply', 2]))).toBe(true);
    const grant = proposals.latestStart('example/strategy#7')!;
    expect(fires.begin('other', 'example/strategy#8', 21 * MIN, 1)).toBe('ok');
    expect(fires.begin('refused', 'example/strategy#7', 21 * MIN, 1, grant.id)).toBe('limit');
    fires.move('other', ['delivery_unknown'], 'failed', { ended_at: 22 * MIN });
    expect(await pass(23, [sub(1, 2)])).toBe(true);
    expect(fires.get('refused')?.status).toBe('refused');
    expect(fires.ofProposal(grant.id)).toHaveLength(2);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'answered', item: 'example/strategy#1' }]);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a time-out on Monday stops the track for the week', async () => {
  const { proposals, pass, show, postMessage, end } = await watch('1970-01-07');
  try {
    const fail = (minute: number) => fires.move(fires.live()[0]!.fire_id, ['running'], 'failed',
      { ended_at: minute * MIN, error: 'model_timeout' });
    fail(1);
    await show(2 * MIN);
    expect(postMessage.mock.calls.at(-1)![0].text).toContain('next reason');
    await pass(21, [sub(1)]);
    expect(fires.live()).toHaveLength(0);
    await pass(22, [sub(1), sub(2)]);
    expect(runReasons(fires.live()[0]!)).toEqual([{ reason: 'added', item: 'example/strategy#2' }]);
    end(23);
    await pass(43, []);
    fail(44);
    await pass(64, [sub(3)]);
    expect(fires.live()).toHaveLength(1);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('the person who started a lead for days is notified of every run', async () => {
  const { proposals, pass, show, postMessage, update, end } = await watch('1970-01-07', 'Wrote <one> issue.');
  const claim = (minute: number) => fires.claimRun(fires.live()[0]!.fire_id, minute * MIN);
  try {
    claim(0);
    await show(1);
    end(1);
    await show(2 * MIN);
    await pass(21, [sub(1)]);
    await pass(41, [sub(1), sub(2)]);
    claim(41);
    await show(42 * MIN);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(update.mock.calls.filter(([line]) => line.ts !== 'card').map(([line]) => line.text)).toEqual(
      ['Wrote &lt;one&gt; issue.', expect.stringContaining('is at work')]);
    // Somebody deleted the line: the next pass writes a new one and ends with the newest step.
    end(43);
    await pass(63, [sub(1), sub(2)]);
    await pass(83, [sub(1), sub(2), sub(3)]);
    claim(83);
    update.mockRejectedValueOnce(Object.assign(new Error(), { data: { error: 'message_not_found' } }));
    expect(await show(84 * MIN)).toBe(false);
    expect(await show(85 * MIN)).toBe(true);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Wrote &lt;one&gt; issue.' }));
    expect(update.mock.calls.at(-1)![0].text).toContain('is at work: example/strategy#3 was added');
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a broken lead stops for good, runs without a pause, or nobody hears of it', async () => {
  const { proposals, pass, info, show, update, end, id } = await watch('1970-01-07');
  const tracks = () => (info.mock.calls.map(([line]) => line as { event: string; tracks?: { needs: unknown[] }[] })
    .filter((line) => line.event === 'lead_tracks').at(-1)!.tracks![0]!.needs);
  const fail = (minute: number, error = 'model_timeout') =>
    fires.move(fires.live()[0]!.fire_id, ['running'], 'failed', { ended_at: minute * MIN, error });
  try {
    fail(1);
    await pass(21, []);
    const reasons = runReasons(fires.live()[0]!);
    fires.move(fires.live()[0]!.fire_id, ['running'], 'waiting', { ended_at: 22 * MIN, error: 'model_limit' });
    await pass(52, []);
    fail(53, 'lead_reply_invalid');
    await show(53 * MIN);
    expect(update.mock.calls.at(-1)![0].text).toContain(
      `That is failure 2 in a row. It tries again by itself, at the earliest at <!date^${113 * 60}^`);
    // Not even a new reason shortens the pause, and the lead's need is listed meanwhile.
    await pass(112, [sub(1)]);
    expect(fires.live()).toHaveLength(0);
    expect(tracks()).toEqual([expect.objectContaining({ kind: 'failed', what: 'lead_reply_invalid' })]);
    await pass(113, [sub(1)]);
    expect(runReasons(fires.live()[0]!)).toEqual(reasons);
    fail(114);
    await pass(233, [sub(1)]);
    expect(fires.live()).toHaveLength(0);
    await pass(234, [sub(1)]);
    expect(fires.live()).toHaveLength(1);
    // A good run ends the pauses.
    end(235);
    await pass(255, [sub(1), sub(2)]);
    fail(256);
    await pass(276, [sub(1), sub(2), sub(3)]);
    expect(fires.live()).toHaveLength(1);
    expect(fires.seriesEnd(id)).toBeNull();
    const post = vi.fn(async () => {});
    fail(277);
    await notices(leads, fires, post);
    await notices(leads, fires, post);
    expect(post).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('failed twice'));
    await pass(337, []);
    fail(10_075);
    await show(10_076 * MIN);
    expect(update.mock.calls.at(-1)![0].text).toContain('That is failure 3 in a row. The approval ends before the next try');
    expect([2, 3, 6, 7, 40].map((failed) => failurePause(failed) / (60 * MIN))).toEqual([1, 2, 16, 24, 24]);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a delayed failure notice promises another run after the approved day', async () => {
  const { proposals, show, postMessage } = await watch('1970-01-01');
  try {
    fires.move(fires.live()[0]!.fire_id, ['running'], 'failed', { ended_at: MIN, error: 'model_timeout' });
    await show(1440 * MIN);
    expect(postMessage.mock.calls.at(-1)![0].text).toContain('No further run starts until a new approval.');
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('an approval outlives its sprint', async () => {
  const { proposals, pass, end, id } = await watch('1970-01-01');
  try {
    end(1);
    await pass(1439, []);
    expect(fires.claimRun(fires.live()[0]!.fire_id, 1440 * MIN)).toBe(false);
    expect(await pass(1440, [sub(1)])).toBe(true);
    await pass(3000, []);
    expect(fires.live()).toHaveLength(0);
    expect(fires.seriesEnd(id)).toBe('lead_expired');
    expect(fires.ofProposal(id)).toHaveLength(2);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a missing series record lets a queued run bypass the approved deadline', async () => {
  const { proposals, id } = await watch('1970-01-07');
  const db = new DatabaseSync(fires.path);
  try {
    db.prepare('DELETE FROM lead_series WHERE proposal = ?').run(id);
    expect(fires.claimRun(fires.live()[0]!.fire_id, MIN)).toBe(false);
    expect(fires.live()[0]!.run_claimed_at).toBeNull();
  } finally { db.close(); proposals.close(); vi.restoreAllMocks(); }
});

it('a loop of wakes spends the plan', async () => {
  const { proposals, pass, end, id, track, info } = await watch('1970-01-07');
  try {
    // At the 41st wake the first queue time is outside the window but its host pickup is still inside.
    expect(fires.claimRun(fires.live()[0]!.fire_id, 10 * MIN)).toBe(true);
    const more = { more: true, action_count: 1 };
    for (let i = 1; i < 40; i++) {
      end(i === 1 ? 11 : 11 + i * 21, more);
      if (i === 1) {
        const missed = queue(leads, fires, track, 12 * MIN);
        expect(fires.abandon(missed.fire_id, 32 * MIN)).toBe(true);
      }
      expect(await pass(31 + i * 21, i === 1 ? [] : [sub(1)])).toBe(true);
    }
    end(11 + 40 * 21, more);
    expect(await pass(1441, [sub(1), sub(2)])).toBe(true);
    expect(fires.live()).toHaveLength(0);
    expect(fires.seriesEnd(id)).toBeNull();
    expect(fires.ofProposal(id)).toHaveLength(40);
    expect(info.mock.calls.filter(([line]) => (line as { event: string }).event === 'lead_paused'))
      .toEqual([[{ event: 'lead_paused', track: 'example/strategy#7', until: 1450 * MIN }]]);
    await pass(1450, [sub(1), sub(2)]);
    expect(fires.ofProposal(id)).toHaveLength(41);
    expect(runReasons(fires.live()[0]!)).toContainEqual({ reason: 'added', item: 'example/strategy#2' });
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

// The first approved run fills the window until minute 60.
function priorRuns() {
  for (let i = 0; i < 39; i++) {
    const at = (i - 1380) * MIN;
    const fire = String(i);
    fires.begin(fire, 'example/strategy#7', at, 1);
    fires.move(fire, ['delivery_unknown'], 'ended', { ended_at: at + 1 });
  }
}

it('a new dated start waits once at the daily limit and starts when the oldest fire leaves', async () => {
  priorRuns();
  const { proposals, approve, runner, end, show, postMessage, id } = await watch('1970-01-07');
  try {
    end(1);
    const next = approve(7, 3, '1970-01-07');
    for (const minute of [5, 10]) {
      await start(leads, fires, proposals, runner, minute * MIN);
      expect(proposals.get(next)?.status).toBe('approved');
      expect(fires.live()).toHaveLength(0);
      await show(minute * MIN);
    }
    expect(postMessage.mock.calls.filter(([line]) => line.thread_ts === 'card-7'))
      .toEqual([[expect.objectContaining({ text: 'The start waits until another lead has finished its run.' })]]);
    await start(leads, fires, proposals, runner, 60 * MIN);
    expect(proposals.get(next)?.status).toBe('done');
    expect(fires.live()[0]?.proposal).toBe(next);
    expect(fires.seriesEnd(id)).toBe('superseded');
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a raised daily limit that one of the two start paths ignores still pauses the track', async () => {
  priorRuns();
  leads.max_runs_per_day = 42;
  const { proposals, approve, runner, end, pass, id } = await watch('1970-01-07');
  try {
    end(1, { more: true, action_count: 1 });
    await pass(30, [sub(1)]);
    expect(fires.ofProposal(id)).toHaveLength(2);
    end(31);
    const next = approve(7, 3, '1970-01-07');
    await start(leads, fires, proposals, runner, 32 * MIN);
    expect(proposals.get(next)?.status).toBe('done');
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a daily pause between two failures does not reset the failure count', async () => {
  priorRuns();
  const { proposals, pass, id } = await watch('1970-01-07');
  try {
    fires.move(fires.live()[0]!.fire_id, ['running'], 'failed', { ended_at: MIN, error: 'model_timeout' });
    await pass(21, []);
    expect(fires.live()).toHaveLength(0);
    expect(fires.seriesEnd(id)).toBeNull();
    await pass(60, []);
    fires.move(fires.live()[0]!.fire_id, ['running'], 'failed', { ended_at: 61 * MIN, error: 'model_timeout' });
    await pass(81, [sub(1)]);
    expect(fires.seriesEnd(id)).toBeNull();
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a settled series wakes up again after a quiet day', async () => {
  const { proposals, pass, end, id } = await watch('1970-01-07');
  try {
    end(1);
    settle(fires, fires.ofProposal(id)[0]!.fire_id, 2 * MIN);
    await pass(1500, []);
    expect(fires.seriesEnd(id)).toBe('settled');
    expect(fires.live()).toHaveLength(0);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a start waiting for capacity gets its first run after the approved day', async () => {
  const { proposals, approve, runner } = starts();
  try {
    leads.tracks.push({ runner: 'api', repo: 'example/strategy', number: 10 });
    const busy = await fire(leads, fires, ok, t(7), 0, up);
    const id = approve(10, 1, '1970-01-01');
    await start(leads, fires, proposals, runner, 2 * MIN);
    expect(proposals.get(id)?.status).toBe('approved');
    settle(fires, busy.fire_id, 1439 * MIN);
    await start(leads, fires, proposals, runner, 1440 * MIN);
    expect(proposals.get(id)).toMatchObject({ status: 'failed', error: 'lead_expired' });
    expect(fires.ofProposal(id)).toEqual([]);
  } finally { proposals.close(); }
});

it('a rolled-back settlement announces that the series ended', async () => {
  const { proposals, id, info } = await watch('1970-01-07');
  const db = new DatabaseSync(fires.path);
  try {
    db.exec(`CREATE TRIGGER fail_settle BEFORE UPDATE OF status ON lead_fires
      BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
    const fire = fires.live()[0]!.fire_id;
    expect(() => settle(fires, fire, MIN)).toThrow('write failed');
    expect(fires.seriesEnd(id)).toBeNull();
    expect(info).not.toHaveBeenCalled();
    db.exec('DROP TRIGGER fail_settle');
    settle(fires, fire, 2 * MIN);
    expect(fires.seriesEnd(id)).toBe('settled');
  } finally { db.close(); proposals.close(); vi.restoreAllMocks(); }
});

it('a manual run lets a dated start bypass a missing host outcome', async () => {
  const { proposals, pass, end, track } = await watch('1970-01-07');
  try {
    const first = fires.live()[0]!;
    fires.move(first.fire_id, ['running'], 'ended', { ended_at: MIN });
    queue(leads, fires, track, 2 * MIN);
    end(3);
    await pass(23, []);
    expect(fires.live()).toHaveLength(0);
    fires.setOutcome(first.fire_id, 'applied');
    await pass(24, []);
    expect(fires.live()).toHaveLength(1);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});

it('a replacement approval hides the previous sprint expiry', async () => {
  const { proposals, end, id } = await watch('1970-01-01');
  try {
    end(1);
    const now = 1440 * MIN;
    const row = proposals.add('Ev-next', JSON.stringify({ kind: 'lead_start', repo: 'example/strategy', number: 7 }),
      { channel: 'C', thread: '2' }, now, now + MIN)!;
    proposals.decide(row.id, 'approved', 'UAPPROVER', now + 1);
    await start(leads, fires, proposals, () => ({ routine: ok, reach: up }), now + 2);
    expect(fires.seriesEnd(id)).toBe('lead_expired');
    expect(fires.live()[0]?.proposal).toBe(row.id);
  } finally { proposals.close(); vi.restoreAllMocks(); }
});
