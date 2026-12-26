import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { API, installationToken } from './github.js';
import { commands } from './help.js';
import { parse, Proposals, trackKey } from './proposal.js';
import { log } from './runtime.js';

type Leads = NonNullable<Config['leads']>;
export type Track = Leads['tracks'][number];
type RoutineTrack = Extract<Track, { runner: 'routine' }>;
// `delivery_unknown`: recorded before the fire request and kept when its answer is lost. The fire call takes no
// idempotency key, so such a fire is never repeated; a person settles it. `silent`: no "stopped at" line within
// `silent_minutes` of the run's last line. Both hold the lease, so no second run starts.
type Status = 'delivery_unknown' | 'running' | 'silent' | 'ended' | 'refused' | 'failed';
export type Fire = { fire_id: string; track: string; status: Status; session_url: string | null; fired_at: number;
  ended_at: number | null; error: string | null };
export type Comment = { body: string; author: string; at: number };

// The outside calls, injected so tests need no network.
export type Routine = (text: string, signal: AbortSignal) => Promise<{ session_url: string }>;
export type Comments = (track: Track, since: number, signal: AbortSignal) => Promise<Comment[]>;
// How many of the track issue's sub-issues are still open: the work a lead could take.
export type OpenItems = (track: Track, signal: AbortSignal) => Promise<number>;
export type Reach = (signal: AbortSignal) => Promise<void>;

const LIVE = `('delivery_unknown', 'running', 'silent')`;
// How long past its deadline an api run may still be settling before the check calls it stopped.
const RUN_MARGIN_S = 600;

// One fire per row; the partial unique index is the lease: at most one live fire per track, whatever
// process or restart asks.
export class Fires {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS lead_fires (
        fire_id TEXT PRIMARY KEY, track TEXT NOT NULL, status TEXT NOT NULL, session_url TEXT,
        fired_at REAL NOT NULL, ended_at REAL, error TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS lead_lease ON lead_fires (track) WHERE status IN ${LIVE};
    `);
    // A table from before tracks spanned repositories keyed a track by its number alone. Its rows cannot be given a
    // repository, so an empty one is replaced and one holding fires is refused for a person to settle and clear.
    const track = (this.db.prepare('PRAGMA table_info(lead_fires)').all() as { name: string; type: string }[])
      .find((column) => column.name === 'track');
    if (track?.type === 'INTEGER') {
      if ((this.db.prepare('SELECT COUNT(*) AS n FROM lead_fires').get() as { n: number }).n > 0) {
        this.db.close();
        throw new FixedError('lead_state_outdated');
      }
      this.db.exec('DROP TABLE lead_fires');
      this.db.exec(`CREATE TABLE lead_fires (fire_id TEXT PRIMARY KEY, track TEXT NOT NULL, status TEXT NOT NULL,
        session_url TEXT, fired_at REAL NOT NULL, ended_at REAL, error TEXT) STRICT;
        CREATE UNIQUE INDEX lead_lease ON lead_fires (track) WHERE status IN ${LIVE};`);
    }
    // When an api run took its fire: a fire is run at most once, whatever starts it twice.
    const columns = this.db.prepare('PRAGMA table_info(lead_fires)').all() as { name: string }[];
    if (!columns.some((column) => column.name === 'run_claimed_at')) {
      try {
        this.db.exec('ALTER TABLE lead_fires ADD COLUMN run_claimed_at REAL');
      } catch (error) {
        // Another process opening the same database added it first.
        if (!String(error).includes('duplicate column')) throw error;
      }
    }
  }

  // Takes a running fire for its one api run. False when it is not running or a run already took it.
  claimRun(fire: string, now: number): boolean {
    return this.db.prepare(`UPDATE lead_fires SET run_claimed_at = ? WHERE fire_id = ? AND status = 'running'
      AND run_claimed_at IS NULL`).run(now, fire).changes === 1;
  }

  // Takes the track's lease and records the fire before any request, in one statement, so two processes can never
  // pass the limit together. 'running': a fire already holds this track. 'limit': `max` runs are live already; the
  // refusal is recorded as its own row, so every hit is counted.
  begin(fire: string, track: string, now: number, max: number): 'ok' | 'running' | 'limit' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const live = this.db.prepare(`SELECT track FROM lead_fires WHERE status IN ${LIVE}`).all() as { track: string }[];
      let result: 'ok' | 'running' | 'limit' = 'ok';
      if (live.some((row) => row.track === track)) result = 'running';
      else if (live.length >= max) {
        result = 'limit';
        this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, ended_at, error)
          VALUES (?, ?, 'refused', ?, ?, 'lead_limit')`).run(fire, track, now, now);
      } else {
        this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at)
          VALUES (?, ?, 'delivery_unknown', ?)`).run(fire, track, now);
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Moves a fire only from a state it is still in, so a check that read an old state cannot overwrite a newer one
  // (a settle that landed while it waited on GitHub). False when the fire had already moved.
  move(fire: string, from: readonly Status[], status: Status,
       fields: { session_url?: string; ended_at?: number; error?: string } = {}): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = ?, session_url = COALESCE(?, session_url), ended_at = ?,
      error = ? WHERE fire_id = ? AND status IN (SELECT value FROM json_each(?))`).run(status,
      fields.session_url ?? null, fields.ended_at ?? null, fields.error ?? null, fire, JSON.stringify(from))
      .changes === 1;
  }

  live(): Fire[] {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE status IN ${LIVE} ORDER BY fired_at`).all() as Fire[];
  }

  get(fire: string): Fire | undefined {
    return this.db.prepare('SELECT * FROM lead_fires WHERE fire_id = ?').get(fire) as Fire | undefined;
  }

  close(): void {
    this.db.close();
  }
}

const fields = (fire: Fire | { fire_id: string; track: string }) => ({ fire: fire.fire_id, track: fire.track });

// Fires one run for a track. The text names the track and the fire id; the run treats it as untrusted data.
// A fire first proves the routine's host answers, before it takes the lease: a fire request that cannot connect
// would otherwise leave a `delivery_unknown` fire that only a person can settle.
export async function fire(leads: Leads, fires: Fires, routine: Routine, target: Track, now: number,
                           reach: Reach): Promise<Fire> {
  const id = randomBytes(8).toString('hex');
  const track = trackKey(target);
  try {
    await reach(AbortSignal.timeout(15_000));
  } catch (error) {
    log.warn({ event: 'lead_unreachable', track, ...failure(error) });
    throw new FixedError('routine_unreachable');
  }
  const begun = fires.begin(id, track, now, leads.max_live);
  if (begun === 'running') {
    log.warn({ event: 'lead_running', track });
    throw new FixedError('lead_running');
  }
  if (begun === 'limit') {
    log.warn({ event: 'lead_limit', fire: id, track, max_live: leads.max_live });
    throw new FixedError('lead_limit');
  }
  try {
    const { session_url } = await routine(JSON.stringify({ track, fire: id }),
      AbortSignal.timeout(60_000));
    // A settle that landed during the request wins; the log says only what was stored.
    if (fires.move(id, ['delivery_unknown'], 'running', { session_url })) log.info({ event: 'lead_fired', fire: id, track });
  } catch (error) {
    const cause = failure(error);
    // A refusal or a limit created no session, so the lease is released; any other failure may have created one.
    const status = cause.error === 'routine_refused' ? 'failed'
      : cause.error === 'routine_limited' ? 'refused' : 'delivery_unknown';
    if (fires.move(id, ['delivery_unknown'], status,
      { error: cause.error, ...status !== 'delivery_unknown' ? { ended_at: now } : {} })) {
      log.warn({ event: 'lead_fire_failed', fire: id, track, status, ...cause });
    }
  }
  return fires.get(id)!;
}

// Starting an api run is the host's job: the lead unit's container cannot start one. So a start takes the lease and
// writes `start-<fire>.json` for the host, which starts `agens lead run --fire <id>` in its own container. A start
// file that cannot be written frees the lease again.
export function queue(leads: Leads, fires: Fires, target: Extract<Track, { runner: 'api' }>, now: number): Fire {
  const id = randomBytes(8).toString('hex');
  const track = trackKey(target);
  const start = join(leads.run!.out_path, `start-${id}.json`);
  const begun = fires.begin(id, track, now, leads.max_live);
  if (begun === 'running') {
    log.warn({ event: 'lead_running', track });
    throw new FixedError('lead_running');
  }
  if (begun === 'limit') {
    log.warn({ event: 'lead_limit', fire: id, track, max_live: leads.max_live });
    throw new FixedError('lead_limit');
  }
  try {
    mkdirSync(leads.run!.out_path, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(start, JSON.stringify({ fire: id, track }) + '\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // A partly written start file must not reach the host.
      rmSync(start, { force: true });
      throw error;
    }
    fires.move(id, ['delivery_unknown'], 'running');
    log.info({ event: 'lead_fired', fire: id, track, runner: 'api' });
  } catch (error) {
    fires.move(id, ['delivery_unknown'], 'failed', { ended_at: now, error: 'start_unwritten' });
    log.warn({ event: 'lead_fire_failed', fire: id, track, status: 'failed', ...failure(error) });
  }
  return fires.get(id)!;
}

// A run's line names its fire: "stopped at · fire <id> · ...". Only lines by a configured author count.
const line = (kind: string, id: string) => new RegExp(`^${kind} · fire ${id}(?: ·|$)`, 'm');

// Settles each running fire from its track issue: its "stopped at" line ends it and frees the lease; no line of its
// own for `silent_minutes` marks it silent, once, and keeps the lease. Returns false when any fire is silent or
// unsettled, or a read failed: the exit status is the alert.
export async function check(leads: Leads, fires: Fires, comments: Comments, openItems: OpenItems,
                            now = Date.now()): Promise<boolean> {
  let ok = true;
  for (const run of fires.live()) {
    if (run.status !== 'running') {
      ok = false;
      log.warn({ event: run.status === 'silent' ? 'lead_silent' : 'lead_fire_unsettled', ...fields(run) });
      continue;
    }
    // A track taken out of the config keeps its lease until a person settles it.
    const target = leads.tracks.find((listed) => trackKey(listed) === run.track);
    if (!target) {
      ok = false;
      log.warn({ event: 'lead_track_unlisted', ...fields(run) });
      continue;
    }
    // An api run settles itself when it exits; one still running past its deadline and a margin has stopped.
    if (target.runner === 'api') {
      if (now - run.fired_at > (leads.run!.timeout_s + RUN_MARGIN_S) * 1000
        && fires.move(run.fire_id, ['running'], 'silent', { error: 'run_overdue' })) {
        ok = false;
        log.warn({ event: 'lead_silent', ...fields(run) });
      }
      continue;
    }
    let seen: Comment[];
    try {
      seen = (await comments(target, run.fired_at, AbortSignal.timeout(30_000)))
        .filter((comment) => leads.authors.includes(comment.author));
    } catch (error) {
      ok = false;
      log.warn({ event: 'lead_check_failed', ...fields(run), ...failure(error) });
      continue;
    }
    const stopped = seen.find((comment) => line('stopped at', run.fire_id).test(comment.body));
    if (stopped) {
      if (fires.move(run.fire_id, ['running'], 'ended', { ended_at: stopped.at })) {
        log.info({ event: 'lead_ended', ...fields(run) });
      }
      continue;
    }
    const last = Math.max(run.fired_at, ...seen.filter((comment) => comment.body.includes(` · fire ${run.fire_id}`))
      .map((comment) => comment.at));
    if (now - last > leads.silent_minutes * 60_000) {
      if (fires.move(run.fire_id, ['running'], 'silent', { error: 'no_stopped_line' })) {
        ok = false;
        log.warn({ event: 'lead_silent', ...fields(run) });
      }
    }
  }
  // The last line, for the host: each listed track, whether a lead holds it, and its open sub-issues. A track with open
  // items and no lead is idle. An unreadable count is null and fails the check, never zero.
  const held = new Set(fires.live().map((run) => run.track));
  const tracks: { track: string; live: boolean; open_items: number | null }[] = [];
  for (const target of leads.tracks) {
    let open: number | null = null;
    try {
      open = await openItems(target, AbortSignal.timeout(30_000));
    } catch (error) {
      ok = false;
      log.warn({ event: 'lead_items_unread', track: trackKey(target), ...failure(error) });
    }
    tracks.push({ track: trackKey(target), live: held.has(trackKey(target)), open_items: open });
  }
  log.info({ event: 'lead_tracks', tracks, idle: tracks.filter((row) => !row.live && !!row.open_items).length });
  return ok;
}

// A person's word on a fire that holds its lease without a "stopped at" line: it ended (archived or seen over),
// which frees the lease. Nothing else frees it.
export function settle(fires: Fires, id: string, now = Date.now()): void {
  const run = fires.get(id);
  if (!run || !['delivery_unknown', 'silent', 'running'].includes(run.status)) throw new FixedError('unknown_fire');
  if (!fires.move(id, ['delivery_unknown', 'silent', 'running'], 'ended',
    { ended_at: now, ...run.error ? { error: run.error } : {} })) throw new FixedError('unknown_fire');
  log.info({ event: 'lead_settled', ...fields(run), was: run.status });
}

function secret(path: string): string {
  let value: string | undefined;
  try {
    value = readFileSync(path, 'utf8').trim();
  } catch {
    value = undefined;
  }
  if (!value) throw new FixedError('missing_credential');
  return value;
}

// The Claude Code routine fire endpoint: one new session per successful call, no idempotency key.
// The token is read here, before any lease is taken, so a missing credential leaves no unsettled fire behind.
export function routine(track: RoutineTrack): Routine {
  const token = secret(track.token_file);
  return async (text, signal) => {
    let response: Response;
    try {
      response = await fetch(track.fire_url, { method: 'POST', signal, body: JSON.stringify({ text }), headers: {
        authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01',
        'anthropic-beta': 'experimental-cc-routine-2026-04-01', 'content-type': 'application/json' } });
    } catch (error) {
      throw new FixedError('routine_unconfirmed', error);
    }
    if (response.status === 429) throw new FixedError('routine_limited', response);
    if (response.status >= 400 && response.status < 500) throw new FixedError('routine_refused', response);
    const url: unknown = (await response.json().catch(() => ({})) as { claude_code_session_url?: unknown })
      .claude_code_session_url;
    if (!response.ok || typeof url !== 'string' || !/^https:\/\/[^\s<>|]+$/.test(url)) {
      throw new FixedError('routine_unconfirmed', response);
    }
    return { session_url: url };
  };
}

// Any HTTP answer from the fire URL's origin proves the route (egress, proxy, DNS, TLS); no credential is sent.
function reach(track: RoutineTrack): Reach {
  return async (signal) => {
    await fetch(new URL(track.fire_url).origin, { method: 'HEAD', signal });
  };
}

// The track issue's comments since a time, through GitHub's REST API (`since` filters by update time).
function comments(token: () => Promise<string>): Comments {
  return async (track, since, signal) => {
    const out: Comment[] = [];
    for (let page = 1; page <= 10; page++) {
      const response = await fetch(`${API}/repos/${track.repo}/issues/${track.number}/comments`
        + `?since=${new Date(since).toISOString()}&per_page=100&page=${page}`, { signal, headers: {
        authorization: `Bearer ${await token()}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', 'user-agent': 'agens' } }).catch((error: unknown) => {
        throw new FixedError('github_unconfirmed', error);
      });
      const rows: unknown = response.ok ? await response.json().catch(() => null) : null;
      if (!Array.isArray(rows)) throw new FixedError('github_unconfirmed', response);
      for (const row of rows as { body?: unknown; user?: { login?: unknown }; created_at?: unknown }[]) {
        if (typeof row.body === 'string' && typeof row.user?.login === 'string' && typeof row.created_at === 'string') {
          out.push({ body: row.body, author: row.user.login, at: Date.parse(row.created_at) });
        }
      }
      if (rows.length < 100) return out;
    }
    throw new FixedError('github_unconfirmed');
  };
}

// The track issue's open sub-issues, from GitHub's own summary on the issue: one call, nothing counted here.
function openItems(token: () => Promise<string>): OpenItems {
  return async (track, signal) => {
    const response = await fetch(`${API}/repos/${track.repo}/issues/${track.number}`, { signal, headers: {
      authorization: `Bearer ${await token()}`, accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28', 'user-agent': 'agens' } }).catch((error: unknown) => {
      throw new FixedError('github_unconfirmed', error);
    });
    const issue = (response.ok ? await response.json().catch(() => null) : null) as
      { sub_issues_summary?: { total?: unknown; completed?: unknown } } | null;
    const { total, completed } = issue?.sub_issues_summary ?? {};
    if (!Number.isInteger(total) || !Number.isInteger(completed) || (completed as number) > (total as number)) {
      throw new FixedError('github_unconfirmed', response);
    }
    return (total as number) - (completed as number);
  };
}

// Performs each approved `lead_start` once: claimed before the start (its proposal id is the idempotency key), then
// fired under the lease and the live-lead limit. The outcome goes on the proposal; `agens act` shows it on the card.
// Returns false when any start did not end with a running lead.
export async function start(leads: Leads, fires: Fires, proposals: Proposals,
                            runner: (track: RoutineTrack) => { routine: Routine; reach: Reach }, now = Date.now()):
  Promise<boolean> {
  let ok = true;
  for (const row of proposals.approved('lead_start')) {
    if (!proposals.claim(row.id)) continue;
    const action = parse(row.content);
    // The config may have changed since the tap: a track no longer listed is refused unstarted.
    const target = action.kind === 'lead_start'
      ? leads.tracks.find((listed) => trackKey(listed) === trackKey(action)) : undefined;
    let outcome: 'done' | 'failed' | 'delivery_unknown' = 'failed';
    let url: string | null = null;
    let error: string | null = 'track_not_listed';
    if (target) {
      try {
        let run: Fire;
        if (target.runner === 'api') {
          run = queue(leads, fires, target, now);
        } else {
          const { routine: send, reach: route } = runner(target);
          run = await fire(leads, fires, send, target, now, route);
        }
        outcome = run.status === 'running' ? 'done' : run.status === 'delivery_unknown' ? 'delivery_unknown' : 'failed';
        url = run.session_url;
        error = outcome === 'done' ? null : run.error ?? run.status;
      } catch (cause) {
        error = failure(cause).error;
      }
    }
    proposals.finish(row.id, outcome, url, error);
    log.info({ event: 'lead_start_finished', proposal: row.id, track: target ? trackKey(target) : null, outcome, error });
    if (outcome !== 'done') ok = false;
  }
  return ok;
}

const perTrack = (track: RoutineTrack) => ({ routine: routine(track), reach: reach(track) });

// `agens lead fire --track OWNER/REPO#N`, `agens lead check` (performs approved starts, then settles running fires),
// `agens lead settle --fire ID`. Exits 1 on any unsettled outcome.
export async function lead(args: string[]): Promise<boolean> {
  const [command, ...rest] = args;
  const { values } = parseArgs({ args: rest, options: { ...commands['lead fire'].flags,
    ...commands['lead check'].flags, ...commands['lead settle'].flags } });
  if (!['fire', 'check', 'settle'].includes(command ?? '')) throw new FixedError('invalid_command');
  if (typeof values.config !== 'string') throw new FixedError('missing_argument');
  const config = loadConfig(values.config);
  const leads = config.leads;
  if (!leads) throw new FixedError('leads_not_configured');
  const fires = new Fires(config.state_path);
  try {
    if (command === 'fire') {
      const target = leads.tracks.find((listed) => trackKey(listed) === values.track);
      if (!target) throw new FixedError('track_not_listed');
      if (target.runner === 'api') return queue(leads, fires, target, Date.now()).status === 'running';
      return (await fire(leads, fires, routine(target), target, Date.now(), reach(target))).status === 'running';
    }
    if (command === 'settle') {
      if (typeof values.fire !== 'string') throw new FixedError('missing_argument');
      settle(fires, values.fire);
      return true;
    }
    const proposals = new Proposals(config.state_path);
    let started: boolean;
    try {
      started = await start(leads, fires, proposals, perTrack);
    } finally {
      proposals.close();
    }
    const token = installationToken(config.bash!.github_app!);
    return await check(leads, fires, comments(token), openItems(token)) && started;
  } finally {
    fires.close();
  }
}
