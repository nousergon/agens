import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import type { SandboxDetail } from './bash.js';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { API, installationToken } from './github.js';
import { z } from 'zod';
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
// `proposal`: the approved start a fire runs under. `outcome`: for an api run that ended, the pull request the host
// opened (or `opened` without its address). `posted`: the JSON list of steps its card's thread shows.
export type Fire = { fire_id: string; track: string; status: Status; session_url: string | null; fired_at: number;
  ended_at: number | null; error: string | null; error_detail: SandboxDetail | null; proposal: string | null;
  outcome: string | null; posted: string | null; silenced_at: number | null; run_claimed_at?: number | null;
  item?: string | null; reason?: string | null };
export type Comment = { body: string; author: string; at: number };

// The outside calls, injected so tests need no network.
export type Routine = (text: string, signal: AbortSignal) => Promise<{ session_url: string }>;
export type Comments = (track: Track, since: number, signal: AbortSignal) => Promise<Comment[]>;
// How many of the track issue's sub-issues are still open: the work a lead could take.
export type OpenItems = (track: Track, signal: AbortSignal) => Promise<number>;
export type Reach = (signal: AbortSignal) => Promise<void>;

const LIVE = `('delivery_unknown', 'running', 'silent')`;
const MINUTE = 60_000;
// How long past its deadline an api run may still be settling before the check calls it stopped.
const RUN_MARGIN_S = 600;
// How long an api start may wait for its run to take it: six host dispatches, each five minutes apart.
export const START_WAIT_MS = 30 * 60_000;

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
      CREATE TABLE IF NOT EXISTS lead_notices (
        track TEXT NOT NULL, reason TEXT NOT NULL, posted_at REAL NOT NULL, PRIMARY KEY (track, reason)
      ) STRICT;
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
    // `run_claimed_at`: when an api run took its fire, so a fire is run at most once, whatever starts it twice.
    const columns = this.db.prepare('PRAGMA table_info(lead_fires)').all() as { name: string }[];
    for (const [name, type] of [['run_claimed_at', 'REAL'], ['proposal', 'TEXT'], ['outcome', 'TEXT'], ['posted', 'TEXT'],
      ['silenced_at', 'REAL'], ['error_detail', 'TEXT'], ['item', 'TEXT'], ['reason', 'TEXT']]) {
      if (columns.some((column) => column.name === name)) continue;
      try {
        this.db.exec(`ALTER TABLE lead_fires ADD COLUMN ${name} ${type}`);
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
  // 'capped': a continuation of the approved start `proposal` that may not run: it ran `cap` times already, or one of
  // its runs did not end in time with a pull request (`cap.within_ms`), checked in the same transaction.
  begin(fire: string, track: string, now: number, max: number, proposal: string | null = null,
        cap?: { runs: number; within_ms: number }):
    'ok' | 'running' | 'limit' | 'capped' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const live = this.db.prepare(`SELECT track FROM lead_fires WHERE status IN ${LIVE}`).all() as { track: string }[];
      let result: 'ok' | 'running' | 'limit' | 'capped' = 'ok';
      const capped = () => {
        if (cap === undefined) return false;
        const seen = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(status != 'ended' OR outcome IS NULL
          OR silenced_at IS NOT NULL OR ended_at - fired_at > ?), 0) AS bad FROM lead_fires
          WHERE proposal = ? AND status != 'refused'`).get(cap.within_ms, proposal) as { n: number; bad: number };
        return seen.n >= cap.runs || seen.bad > 0;
      };
      if (live.some((row) => row.track === track)) result = 'running';
      else if (capped()) result = 'capped';
      else if (live.length >= max) {
        result = 'limit';
        this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, ended_at, error, proposal)
          VALUES (?, ?, 'refused', ?, ?, 'lead_limit', ?)`).run(fire, track, now, now, proposal);
      } else {
        this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, proposal)
          VALUES (?, ?, 'delivery_unknown', ?, ?)`).run(fire, track, now, proposal);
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
       fields: { session_url?: string; ended_at?: number; error?: string; error_detail?: SandboxDetail;
         item?: string; reason?: string } = {}): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = ?, session_url = COALESCE(?, session_url), ended_at = ?,
      error = ?, error_detail = ?, item = COALESCE(?, item), reason = COALESCE(?, reason)
      WHERE fire_id = ? AND status IN (SELECT value FROM json_each(?))`).run(status,
      fields.session_url ?? null, fields.ended_at ?? null, fields.error ?? null, fields.error_detail ?? null,
      fields.item ?? null, fields.reason ?? null, fire, JSON.stringify(from)).changes === 1;
  }

  // Fails an api fire whose run never took it, in one statement, so a run that takes it meanwhile keeps it.
  abandon(fire: string, now: number): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = 'failed', ended_at = ?, error = 'run_never_started'
      WHERE fire_id = ? AND status IN ('running', 'silent') AND run_claimed_at IS NULL`).run(now, fire).changes === 1;
  }

  // Calls a running fire silent and keeps that it was, whatever state it ends in later.
  silence(fire: string, error: string, now: number): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = 'silent', error = ?, silenced_at = ?
      WHERE fire_id = ? AND status = 'running'`).run(error, now, fire).changes === 1;
  }

  live(): Fire[] {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE status IN ${LIVE} ORDER BY fired_at`).all() as Fire[];
  }

  get(fire: string): Fire | undefined {
    return this.db.prepare('SELECT * FROM lead_fires WHERE fire_id = ?').get(fire) as Fire | undefined;
  }

  // The fires one approved start ran, oldest first.
  ofProposal(proposal: string): Fire[] {
    return this.db.prepare('SELECT * FROM lead_fires WHERE proposal = ? ORDER BY fired_at, rowid').all(proposal) as Fire[];
  }

  // Ended api runs of an approved start whose host step has not reported yet.
  awaitingOutcome(): Fire[] {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE status = 'ended' AND proposal IS NOT NULL
      AND outcome IS NULL ORDER BY fired_at`).all() as Fire[];
  }

  setOutcome(fire: string, outcome: string): void {
    this.db.prepare(`UPDATE lead_fires SET outcome = ? WHERE fire_id = ? AND status = 'ended'`).run(outcome, fire);
  }

  // Fires of an approved start from the last week, oldest first: `showAll` posts the steps each has not posted yet.
  recentGranted(now: number): Fire[] {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE proposal IS NOT NULL AND fired_at > ?
      ORDER BY fired_at, rowid`).all(now - 7 * 24 * 60 * MINUTE) as Fire[];
  }

  // Records one more step as posted; `posted` is the JSON list of the steps the thread shows.
  addPosted(fire: string, step: string): void {
    this.db.prepare(`UPDATE lead_fires SET posted = json_insert(COALESCE(posted, '[]'), '$[#]', ?) WHERE fire_id = ?`)
      .run(step, fire);
  }

  // Every fire, oldest first, and one track's fires in the same order.
  all(): Fire[] {
    return this.db.prepare('SELECT * FROM lead_fires ORDER BY fired_at, rowid').all() as Fire[];
  }

  byTrack(track: string): Fire[] {
    return this.db.prepare('SELECT * FROM lead_fires WHERE track = ? ORDER BY fired_at, rowid').all(track) as Fire[];
  }

  tracks(): string[] {
    return (this.db.prepare('SELECT DISTINCT track FROM lead_fires ORDER BY track').all() as { track: string }[])
      .map((row) => row.track);
  }

  // Whether this track and reason were already posted since the track last moved.
  noticed(track: string, reason: string): boolean {
    return this.db.prepare('SELECT 1 FROM lead_notices WHERE track = ? AND reason = ?').get(track, reason) !== undefined;
  }

  markNoticed(track: string, reason: string, now: number): void {
    this.db.prepare(`INSERT INTO lead_notices (track, reason, posted_at) VALUES (?, ?, ?)
      ON CONFLICT(track, reason) DO UPDATE SET posted_at = excluded.posted_at`).run(track, reason, now);
  }

  clearNotices(track: string): void {
    this.db.prepare('DELETE FROM lead_notices WHERE track = ?').run(track);
  }

  close(): void {
    this.db.close();
  }
}

const fields = (fire: Fire | { fire_id: string; track: string }) => ({ fire: fire.fire_id, track: fire.track });

// The steps a run's thread must show, in order: its start (unless the start file was never written), a stop it was
// called on, and its end once known (an ended run waits for the host's outcome). Each is posted once, so a run that
// ends before its start is posted still gets both lines. Only api runs have a thread (a routine fire has no approved
// start), and an api run has started only once a run claimed its fire: until then, and when a person settles it
// unclaimed, its thread shows nothing, and an unclaimed start that failed shows only why.
export function steps(run: Fire): string[] {
  if (run.status === 'delivery_unknown' || run.status === 'refused') return [];
  // A start file that was never written, or one no run took: the run never began, so the thread gets only why.
  if (run.error === 'start_unwritten' || run.error === 'run_never_started') return [`failed:${run.error}`];
  if (run.run_claimed_at == null) return run.status === 'failed' ? [`failed:${run.error ?? ''}`] : [];
  const out = ['started'];
  if (run.silenced_at !== null) out.push('silent');
  if (run.status === 'failed') out.push(`failed:${run.error ?? ''}`);
  if (run.status === 'ended' && run.outcome !== null) out.push(`opened:${run.outcome}`);
  return out;
}

// Whether an api run ended inside its deadline and margin, the same bound the check calls it silent by: a run that
// outlived it never continues a standing start, even if it later ended well.
export const inTime = (leads: Leads, run: Fire) =>
  run.ended_at !== null && run.ended_at - run.fired_at <= (leads.run!.timeout_s + RUN_MARGIN_S) * 1000;

// Takes the track's lease or refuses the start, logging a busy track or a full limit.
function lease(leads: Leads, fires: Fires, id: string, track: string, now: number,
               proposal: string | null = null, cap?: { runs: number; within_ms: number }): void {
  const begun = fires.begin(id, track, now, leads.max_live, proposal, cap);
  if (begun === 'capped') throw new FixedError('lead_capped');
  if (begun === 'running') {
    log.warn({ event: 'lead_running', track });
    throw new FixedError('lead_running');
  }
  if (begun === 'limit') {
    log.warn({ event: 'lead_limit', fire: id, track, max_live: leads.max_live });
    throw new FixedError('lead_limit');
  }
}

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
  lease(leads, fires, id, track, now);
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
export function queue(leads: Leads, fires: Fires, target: Extract<Track, { runner: 'api' }>, now: number,
                      proposal: string | null = null, cap?: { runs: number; within_ms: number }): Fire {
  const id = randomBytes(8).toString('hex');
  const track = trackKey(target);
  const start = join(leads.run!.out_path, `start-${id}.json`);
  lease(leads, fires, id, track, now, proposal, cap);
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

// A stop line carries the item and reason code after the fire id: "... · #3 · done".
function stopDetails(body: string, id: string): { item?: string; reason?: string } {
  const match = new RegExp(`^stopped at · fire ${id}(?: · (.*))?$`, 'm').exec(body);
  if (!match) return {};
  const parts = (match[1] ?? '').split(' · ').map((part) => part.trim()).filter(Boolean);
  const item = parts[0];
  const reason = parts.length > 1 ? parts.slice(1).join(' · ') : undefined;
  return { ...item ? { item } : {}, ...reason ? { reason } : {} };
}

const successReason = (reason: string) => /^(done|opened|complete|completed|success|ok)\b/i.test(reason.trim());

// Settles each running fire from its track issue: its "stopped at" line ends it and frees the lease; no line of its
// own for `silent_minutes` marks it silent, once, and keeps the lease. Returns false when any fire is silent or
// unsettled, or a read failed: the exit status is the alert.
export async function check(leads: Leads, fires: Fires, comments: Comments, openItems: OpenItems,
                            now = Date.now(), proposals?: Proposals | unknown, ...extra: unknown[]): Promise<boolean> {
  let ok = true;
  let store: Proposals | undefined;
  let noticeArgs: unknown[] = [...extra];
  if (proposals instanceof Proposals || (proposals !== null && typeof proposals === 'object'
    && typeof (proposals as { latestStart?: unknown }).latestStart === 'function'
    && typeof (proposals as { approved?: unknown }).approved === 'function')) {
    store = proposals as Proposals;
  } else if (proposals !== undefined) {
    noticeArgs = [proposals, ...noticeArgs];
  }
  if (leads.run && !settleOutcomes(leads.run.out_path, fires, now)) ok = false;
  for (const run of fires.live()) {
    const listed = leads.tracks.find((each) => trackKey(each) === run.track);
    // An api start that no run took within the wait (the host dispatches every five minutes): it never began, so it
    // fails and frees its lease, and its start file goes so a late dispatch finds nothing.
    if (listed?.runner === 'api' && run.run_claimed_at == null && now - run.fired_at > START_WAIT_MS
      && fires.abandon(run.fire_id, now)) {
      ok = false;
      rmSync(join(leads.run!.out_path, `start-${run.fire_id}.json`), { force: true });
      log.warn({ event: 'lead_never_started', ...fields(run) });
      continue;
    }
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
        && fires.silence(run.fire_id, 'run_overdue', now)) {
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
      const details = stopDetails(stopped.body, run.fire_id);
      if (fires.move(run.fire_id, ['running'], 'ended', { ended_at: stopped.at,
        ...details.item ? { item: details.item } : {}, ...details.reason ? { reason: details.reason } : {} })) {
        log.info({ event: 'lead_ended', ...fields(run) });
        if (details.reason && successReason(details.reason)) fires.clearNotices(run.track);
      }
      continue;
    }
    const last = Math.max(run.fired_at, ...seen.filter((comment) => comment.body.includes(` · fire ${run.fire_id}`))
      .map((comment) => comment.at));
    if (now - last > leads.silent_minutes * 60_000) {
      if (fires.silence(run.fire_id, 'no_stopped_line', now)) {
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
  if (store) {
    for (const row of tracks) {
      if (row.live || !row.open_items) continue;
      const continued = proceed(leads, fires, store, row.track, now);
      if (continued === 'started') row.live = true;
      if (continued === 'failed') ok = false;
    }
  }
  log.info({ event: 'lead_tracks', tracks, idle: tracks.filter((row) => !row.live && !!row.open_items).length });
  if (noticeArgs.length) {
    if (!await notices(leads, fires, ...noticeArgs, now)) ok = false;
  }
  return ok;
}

// How long an ended api run may wait for the host's push and pull request (its two bot calls) before the check calls
// the host step lost.
const OUTCOME_WAIT_MS = 90 * 60_000;
const OutcomeFile = z.union([
  z.object({ fire: z.string(), outcome: z.literal('opened'), url: z.string().url().nullish() }),
  z.object({ fire: z.string(), outcome: z.literal('failed'), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }),
]);

// Settles each ended run of an approved start from the host's `outcome-<fire>.json`: the pull request it opened, or
// the host step that refused, which fails the fire. False when a run's outcome is unreadable or overdue.
function settleOutcomes(outPath: string, fires: Fires, now: number): boolean {
  let ok = true;
  for (const run of fires.awaitingOutcome()) {
    const path = join(outPath, `outcome-${run.fire_id}.json`);
    let text: string | undefined;
    let fd: number | undefined;
    try {
      // A link or anything but a small regular file is never read: the checks and the read use one open descriptor.
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const seen = fstatSync(fd);
      if (!seen.isFile() || seen.size > 4096) throw new FixedError('lead_outcome_refused');
      const buffer = Buffer.alloc(4097);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      if (size > 4096) throw new FixedError('lead_outcome_refused');
      text = buffer.subarray(0, size).toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        ok = false;
        log.warn({ event: 'lead_outcome_unread', ...fields(run), ...failure(error) });
        continue;
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (text === undefined) {
      if (now - (run.ended_at ?? run.fired_at) > OUTCOME_WAIT_MS
        && fires.move(run.fire_id, ['ended'], 'failed', { ended_at: run.ended_at ?? now, error: 'lead_outcome_missing' })) {
        ok = false;
        log.warn({ event: 'lead_outcome_missing', ...fields(run) });
      }
      continue;
    }
    const parsed = (() => {
      try {
        return OutcomeFile.safeParse(JSON.parse(text));
      } catch {
        return undefined;
      }
    })();
    if (!parsed?.success || parsed.data.fire !== run.fire_id) {
      ok = false;
      log.warn({ event: 'lead_outcome_unread', ...fields(run), error: 'lead_outcome_invalid' });
      continue;
    }
    if (parsed.data.outcome === 'opened') {
      fires.setOutcome(run.fire_id, parsed.data.url ?? 'opened');
      fires.clearNotices(run.track);
      log.info({ event: 'lead_opened', ...fields(run), url: parsed.data.url ?? null });
    } else if (fires.move(run.fire_id, ['ended'], 'failed', { ended_at: run.ended_at ?? now, error: parsed.data.reason })) {
      log.warn({ event: 'lead_host_failed', ...fields(run), error: parsed.data.reason });
    }
  }
  return ok;
}

// A small result file written by an api run, read without following links. Only the item and stop reason are used.
function resultDetails(leads: Leads | undefined, fire: string): { item?: string; reason?: string } {
  if (!leads?.run) return {};
  let fd: number | undefined;
  try {
    fd = openSync(join(leads.run.out_path, `${fire}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const seen = fstatSync(fd);
    if (!seen.isFile() || seen.size > 65_536) return {};
    const buffer = Buffer.alloc(65_537);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size > 65_536) return {};
    const parsed = JSON.parse(buffer.subarray(0, size).toString('utf8')) as { item?: unknown; stopped?: unknown };
    const item = typeof parsed.item === 'number' ? `#${parsed.item}` : typeof parsed.item === 'string' ? parsed.item : undefined;
    const stopped = typeof parsed.stopped === 'string' ? parsed.stopped.trim() : '';
    const reason = /^[a-z][a-z0-9_]{0,63}$/.test(stopped) ? stopped
      : /decision|need|blocked|question|choose/i.test(stopped) ? 'needs_decision'
        : /done|complete|finished|opened|success/i.test(stopped) ? 'done' : undefined;
    return { ...item ? { item } : {}, ...reason ? { reason } : {} };
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const isSuccess = (run: Fire, leads: Leads | undefined) => {
  if (run.status !== 'ended' || run.error || run.silenced_at != null) return false;
  if (run.outcome) return true;
  const reason = run.reason ?? resultDetails(leads, run.fire_id).reason;
  return reason === undefined || successReason(reason);
};

const issueUrl = (track: string) => {
  const match = /^([^#]+)#(\d+)$/.exec(track);
  return match ? `https://github.com/${match[1]}/issues/${match[2]}` : `https://github.com/${track}`;
};

type NoticeClient = {
  chat?: { postMessage?: (args: { channel: string; text: string }) => Promise<unknown> };
  postMessage?: (args: { channel: string; text: string }) => Promise<unknown>;
  post?: (channel: string, text: string) => Promise<unknown>;
  channel?: string;
};
type NoticeSender = (channel: string, text: string) => Promise<unknown>;

function noticeSender(sender: unknown): NoticeSender | undefined {
  if (typeof sender === 'function') {
    return async (channel, text) => (sender as (...args: unknown[]) => Promise<unknown>).length >= 2
      ? await (sender as (channel: string, text: string) => Promise<unknown>)(channel, text)
      : await (sender as (text: string) => Promise<unknown>)(text);
  }
  if (typeof sender !== 'object' || sender === null) return undefined;
  const client = sender as NoticeClient;
  if (client.chat?.postMessage) {
    return async (channel, text) => await client.chat!.postMessage!({ channel, text });
  }
  if (client.postMessage) return async (channel, text) => await client.postMessage!({ channel, text });
  if (client.post) return async (channel, text) => await client.post!(channel, text);
  return undefined;
}

// Tells the operator once per track and reason when a run stopped for a decision, or when the track's last two
// fires failed. A later successful run clears the track's notices so a new stop is told again. Each post or skipped
// repeat is one structured log line. The arguments are accepted loosely so callers can pass config, leads, a Slack
// client or a plain sender in any order.
export async function notices(...args: unknown[]): Promise<boolean> {
  let fires: Fires | undefined;
  let leads: Leads | undefined;
  let config: Config | undefined;
  let channel: string | undefined;
  let now: number | undefined;
  let sender: unknown;
  for (const arg of args) {
    if (arg instanceof Fires || (arg !== null && typeof arg === 'object'
      && typeof (arg as { byTrack?: unknown }).byTrack === 'function' && typeof (arg as { get?: unknown }).get === 'function')) {
      fires = arg as Fires;
    } else if (typeof arg === 'number') now = arg;
    else if (typeof arg === 'string') channel ??= arg;
    else if (typeof arg === 'function') sender ??= arg;
    else if (arg !== null && typeof arg === 'object') {
      const value = arg as Record<string, unknown>;
      if (Array.isArray(value.channels)) { config = arg as Config; channel ??= value.channels[0] as string | undefined; }
      if (Array.isArray(value.tracks)) leads = arg as Leads;
      if (value.leads !== null && typeof value.leads === 'object'
        && Array.isArray((value.leads as { tracks?: unknown }).tracks)) leads = value.leads as Leads;
      if (typeof value.client === 'object' && value.client !== null) sender ??= value.client;
      if (typeof value.slack === 'object' && value.slack !== null) sender ??= value.slack;
      if (typeof value.notify === 'function') sender ??= value.notify;
      if (typeof value.channel === 'string') channel ??= value.channel;
      if (typeof value.now === 'number') now ??= value.now;
      if (value.fires instanceof Fires) fires = value.fires;
      if (typeof value.postMessage === 'function' || typeof value.post === 'function'
        || (typeof value.chat === 'object' && value.chat !== null)) sender ??= arg;
    }
  }
  if (!fires) return false;
  const clock = now ?? Date.now();
  const send = noticeSender(sender);
  const postChannel = channel ?? (sender as NoticeClient | undefined)?.channel ?? config?.channels[0] ?? '';
  let ok = true;
  const tracks = new Set<string>([...fires.tracks(), ...(leads?.tracks.map(trackKey) ?? [])]);
  for (const track of tracks) {
    const runs = fires.byTrack(track);
    if (runs.length === 0) continue;
    const latest = runs.at(-1)!;
    if (isSuccess(latest, leads)) {
      fires.clearNotices(track);
      continue;
    }
    let trigger: { item: string; reason: string; kind: 'stopped' | 'failed' } | undefined;
    if (latest.status === 'ended') {
      const details = resultDetails(leads, latest.fire_id);
      const reason = latest.reason ?? details.reason;
      const item = latest.item ?? details.item ?? 'unknown';
      if (reason && !successReason(reason)) trigger = { item, reason, kind: 'stopped' };
    } else if (latest.status === 'failed') {
      const previous = runs.at(-2);
      if (previous?.status === 'failed') {
        const details = resultDetails(leads, latest.fire_id);
        const item = latest.item ?? details.item ?? previous.item ?? 'unknown';
        trigger = { item, reason: latest.error ?? 'failed', kind: 'failed' };
      }
    }
    if (!trigger) continue;
    if (fires.noticed(track, trigger.reason)) {
      log.info({ event: 'lead_notice_skipped', track, item: trigger.item, reason: trigger.reason });
      continue;
    }
    const text = trigger.kind === 'stopped'
      ? `Track ${track} stopped on item ${trigger.item} (${trigger.reason}). ${issueUrl(track)}`
      : `Track ${track} failed twice on item ${trigger.item} (${trigger.reason}). ${issueUrl(track)}`;
    if (!send) {
      ok = false;
      log.warn({ event: 'lead_notice_failed', track, item: trigger.item, reason: trigger.reason,
        error: 'missing_credential' });
      continue;
    }
    try {
      await send(postChannel, text);
      fires.markNoticed(track, trigger.reason, clock);
      log.info({ event: 'lead_notice_posted', track, item: trigger.item, reason: trigger.reason,
        channel: postChannel });
    } catch (error) {
      ok = false;
      log.warn({ event: 'lead_notice_failed', track, item: trigger.item, reason: trigger.reason,
        channel: postChannel, ...failure(error) });
    }
  }
  return ok;
}

export function notify(...args: unknown[]): Promise<boolean> { return notices(...args); }
export function notifyOperator(...args: unknown[]): Promise<boolean> { return notices(...args); }
export function leadNotices(...args: unknown[]): Promise<boolean> { return notices(...args); }
export function announce(...args: unknown[]): Promise<boolean> { return notices(...args); }
export function checkNotices(...args: unknown[]): Promise<boolean> { return notices(...args); }
export function notice(...args: unknown[]): Promise<boolean> { return notices(...args); }
export function operatorNotice(...args: unknown[]): Promise<boolean> { return notices(...args); }

// Starts the next run of a standing start: the track's latest approved start allows more runs, and every run it
// started so far opened a pull request. A failed, refused or silent run stops it until a person approves again.
// Respects `max_live` before taking the lease, so a waiting track records no refusal every five minutes.
function proceed(leads: Leads, fires: Fires, proposals: Proposals, track: string, now: number):
  'started' | 'none' | 'failed' {
  const target = leads.tracks.find((listed) => trackKey(listed) === track);
  if (target?.runner !== 'api') return 'none';
  const grant = proposals.latestStart(track);
  if (!grant) return 'none';
  const action = parse(grant.content);
  const runs = action.kind === 'lead_start' ? action.runs ?? 1 : 1;
  const done = fires.ofProposal(grant.id);
  if (done.length === 0 || done.length >= runs) return 'none';
  if (!done.every((run) => run.status === 'ended' && run.outcome !== null && run.silenced_at === null
    && inTime(leads, run))) return 'none';
  if (fires.live().length >= leads.max_live) return 'none';
  try {
    const run = queue(leads, fires, target, now, grant.id,
      { runs, within_ms: (leads.run!.timeout_s + RUN_MARGIN_S) * 1000 });
    log.info({ event: 'lead_continued', proposal: grant.id, ...fields(run), run: done.length + 1, runs });
    if (run.status !== 'running') log.warn({ event: 'lead_continue_failed', proposal: grant.id, ...fields(run), error: run.error });
    return run.status === 'running' ? 'started' : 'failed';
  } catch (error) {
    // Another check took the lease or the last run meanwhile: nothing to start, nothing wrong.
    if (error instanceof FixedError && ['lead_capped', 'lead_running', 'lead_limit'].includes(error.message)) return 'none';
    log.warn({ event: 'lead_continue_failed', proposal: grant.id, track, ...failure(error) });
    return 'failed';
  }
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
          run = queue(leads, fires, target, now, row.id);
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
    try {
      const started = await start(leads, fires, proposals, perTrack);
      const token = installationToken(config.bash!.github_app!);
      return await check(leads, fires, comments(token), openItems(token), Date.now(), proposals) && started;
    } finally {
      proposals.close();
    }
  } finally {
    fires.close();
  }
}
