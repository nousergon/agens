import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig, refuseReadableWriteToken } from '../src/config.js';
import type { Config } from '../src/config.js';
import { FixedError } from '../src/errors.js';
import { check, fire, Fires, notices, openItems, routine, settle, start } from '../src/lead.js';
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
  leads = { tracks: [t(7), t(8), t(9)], authors: ['lead-bot'], silent_minutes: 60, max_live: 1 };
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
  await expect(fire({ ...leads, max_live: 2 }, other, ok, t(8), 4, up)).rejects.toThrow('lead_running');
  other.close();
  expect((await fire({ ...leads, max_live: 2 }, fires, ok, t(9), 5, up)).status).toBe('running');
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
  expect(post).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('example/strategy#7 failed twice on item unknown (routine_refused)'));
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

it('a process that calls the model refuses to start while it can read a lead token', () => {
  const file = join(folder, 'config.json');
  const write = (issues: string) => writeFileSync(file, JSON.stringify({ workspace: 'TEXAMPLE', app: 'AEXAMPLE',
    bot_user: 'UBOT', users: ['UREADER'], channels: [], state_path: join(folder, 'state.db'),
    context_path: join(folder, 'role.md'), context_sha256: 'a'.repeat(64), router: { base_url:
      'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] }, leads,
    bash: { workdir: join(folder, 'work'), github_app: { app_id_env: 'APP_ID', private_key_env: 'APP_KEY',
      owner: 'example', permissions: { [issues]: 'read' } } } }));
  // The lead reads track comments with the App's token, so an App without issues read is refused at load.
  write('contents');
  expect(() => loadConfig(file)).toThrow('invalid_config');
  write('issues');
  writeFileSync(t(7).token_file, 'secret-token\n');
  expect(() => refuseReadableWriteToken(loadConfig(file))).toThrow('write_token_readable');
});

it('a missing routine token is refused before any lease is taken', async () => {
  expect(() => routine(t(7))).toThrow('missing_credential');
  expect(fires.live()).toEqual([]);
});

it('an approved start past the live-lead limit, or for a track since unlisted, starts nothing and says why', async () => {
  const proposals = new Proposals(join(folder, 'state.db'));
  const approve = (number: number) => {
    const row = proposals.add(`Ev-${number}`, JSON.stringify({ kind: 'lead_start', repo: 'example/strategy', number }),
      { channel: 'C', thread: '1' }, 0, Number.MAX_SAFE_INTEGER)!;
    proposals.decide(row.id, 'approved', 'UAPPROVER', 1);
    return row.id;
  };
  await fire(leads, fires, ok, t(7), 0, up);
  const [limited, unlisted] = [approve(8), approve(99)];
  expect(await start(leads, fires, proposals, () => ({ routine: ok, reach: up }))).toBe(false);
  expect([proposals.get(limited), proposals.get(unlisted)]).toMatchObject([
    { status: 'failed', error: 'lead_limit' }, { status: 'failed', error: 'track_not_listed' }]);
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
  const closed = { state: 'closed', updated_at: '2026-01-03T01:00:00Z' };
  const open = (updated_at: string, repo = 'strategy') => ({ state: 'open', updated_at,
    repository_url: `https://api.github.com/repos/example/${repo}` });
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json([open(first), ...Array(99).fill(closed)]))
    .mockResolvedValueOnce(Response.json([open(second), open(first)]))
    .mockResolvedValueOnce(Response.json([open(first), open(second, 'other')]))
    .mockResolvedValueOnce(Response.json([closed]));
  try {
    await fire(leads, fires, ok, t(7), 0, up);
    expect(await check(leads, fires, async () => [], openItems(async () => 'token'), MIN)).toBe(true);
    expect(lines.at(-1)).toEqual({ event: 'lead_tracks', idle: 1, tracks: [
      { track: 'example/strategy#7', live: true, waiting: false, open_items: 3, newest_item_at: second },
      { track: 'example/strategy#8', live: false, waiting: false, open_items: 1, newest_item_at: first },
      { track: 'example/strategy#9', live: false, waiting: false, open_items: 0, newest_item_at: null }] });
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
      { track: 'example/strategy#7', live: false, waiting: false, open_items: null, newest_item_at: null },
      { track: 'example/strategy#8', live: false, waiting: false, open_items: null, newest_item_at: null },
      { track: 'example/strategy#9', live: false, waiting: false, open_items: null, newest_item_at: null }] });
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
