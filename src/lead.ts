import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import type { SandboxDetail } from './bash.js';
import { defaultLeadGap, loadConfig, repoName } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import type { Attempt } from './errors.js';
import { API, installationToken } from './github.js';
import { z } from 'zod';
import { readOutcome } from './lead-files.js';
import { commands } from './help.js';
import { type Action, approvedDeadline, parse, Proposals, type Row, storedProposal, trackKey } from './proposal.js';
import { log } from './runtime.js';

type Leads = NonNullable<Config['leads']>;
export type Track = Leads['tracks'][number];
type RoutineTrack = Extract<Track, { runner: 'routine' }>;
// `delivery_unknown`: recorded before the fire request and kept when its answer is lost. The fire call takes no
// idempotency key, so such a fire is never repeated; a person settles it. `silent`: no "stopped at" line within
// `silent_minutes` of the run's last line. Both hold the lease, so no second run starts.
type Status = 'waiting' | 'delivery_unknown' | 'running' | 'silent' | 'ended' | 'refused' | 'failed';
// `proposal`: the approved start a fire runs under. `outcome`: `applied` for a plan the host applied, `planned` for one it
// only recorded (its record mode), or
// a pull request URL (or `opened` without its address) for older runs. `posted`: the JSON list of steps its card's thread shows.
export type Fire = { fire_id: string; track: string; status: Status; session_url: string | null; fired_at: number;
  ended_at: number | null; error: string | null; error_detail: SandboxDetail | null; proposal: string | null;
  outcome: string | null; posted: string | null; silenced_at: number | null;
  decision: string | null; stopped: string | null; action_count: number | null; run_claimed_at?: number | null;
  more?: number | null; refused_count?: number; reasons?: string | null; watch?: string | null;
  open_items?: number | null; newest_item_at?: string | null; served?: string | null; tried?: string | null };
export type Comment = { body: string; author: string; at: number; edit?: boolean; bot?: boolean };

// The outside calls, injected so tests need no network.
export type Routine = (text: string, signal: AbortSignal) => Promise<{ session_url: string }>;
export type Comments = (track: Track, since: number, signal: AbortSignal) => Promise<Comment[]>;
type ItemSummary = { open_items: number; newest_item_at: string | null; items: z.infer<typeof SubIssues> };
type Reason = { reason: 'more' | 'refused' | 'live' | 'closed' | 'added' | 'sent_back' | 'answered' | 'stuck' | 'empty' | 'daily'; item: string | null };
type Watch = { known: Record<string, string>; held?: Record<string, number>;
  closures?: Record<string, string>; pending: Reason[]; given: string[]; empty: boolean };
type Begun = 'ok' | 'running' | 'limit' | 'capped' | 'taken' | 'lead_daily_limit' | 'lead_expired';
type Cap = { runs: number; previous?: string; last?: string; reasons?: Reason[]; watch?: Watch }
  & ({ deadline: number; daily: number } | { deadline?: never; within_ms: number });

export const runReasons = (run: Fire): Reason[] => JSON.parse(run.reasons ?? '[]') as Reason[];
export type OpenItems = (track: Track, signal: AbortSignal) => Promise<number | ItemSummary>;
export type Reach = (signal: AbortSignal) => Promise<void>;

const failedTwice = (done: Fire[]) => done.at(-1)?.status === 'failed' && done.at(-2)?.status === 'failed';

const LIVE = `('delivery_unknown', 'running', 'silent')`;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PROBE_MS = 15_000;
const SEND_MS = MINUTE;
// How long past its deadline an api run may still be settling before the check calls it stopped.
const RUN_MARGIN_S = 600;
// How long an api start may wait for its run to take it: six host dispatches, each five minutes apart.
export const START_WAIT_MS = 30 * 60_000;

// One fire per row; the partial unique index is the lease: at most one live fire per track, whatever
// process or restart asks.
export class Fires {
  private readonly db: DatabaseSync;

  constructor(readonly path: string) {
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
    this.db.exec('CREATE INDEX IF NOT EXISTS lead_track ON lead_fires (track)');
    // `run_claimed_at`: when an api run took its fire, so a fire is run at most once, whatever starts it twice.
    const columns = this.db.prepare('PRAGMA table_info(lead_fires)').all() as { name: string }[];
    for (const [name, type] of [['served', 'TEXT'], ['tried', 'TEXT'], ['run_claimed_at', 'REAL'], ['proposal', 'TEXT'], ['outcome', 'TEXT'], ['posted', 'TEXT'],
      ['silenced_at', 'REAL'], ['error_detail', 'TEXT'], ['item', 'INTEGER'], ['decision', 'TEXT'], ['notice', 'TEXT'],
      ['reasons', 'TEXT'], ['watch', 'TEXT'], ['more', 'INTEGER'], ['refused_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['stopped', 'TEXT'], ['action_count', 'INTEGER'], ['open_items', 'INTEGER'], ['newest_item_at', 'TEXT']]) {
      if (columns.some((column) => column.name === name)) continue;
      try {
        this.db.exec(`ALTER TABLE lead_fires ADD COLUMN ${name} ${type}`);
      } catch (error) {
        // Another process opening the same database added it first.
        if (!String(error).includes('duplicate column')) throw error;
      }
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS lead_proposal ON lead_fires (proposal);
      CREATE TABLE IF NOT EXISTS lead_series (
        proposal TEXT PRIMARY KEY, track TEXT NOT NULL, deadline REAL NOT NULL, cause TEXT
      ) STRICT`);
  }

  seriesEnd(proposal: string, deadline?: number): string | null {
    const series = this.db.prepare('SELECT deadline, cause FROM lead_series WHERE proposal = ?').get(proposal) as
      { deadline: number; cause: string | null } | undefined;
    if (deadline !== undefined && series?.deadline !== deadline) throw new FixedError('lead_state_outdated');
    return series?.cause ?? null;
  }

  // A person may stop a dated series between runs using its latest fire.
  settleSeries(run: Fire, now: number): boolean {
    if (!run.proposal) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ended = this.ofProposal(run.proposal, true).at(-1)?.fire_id === run.fire_id
        && this.recordEnd(run.proposal, 'settled');
      if (ended) this.move(run.fire_id, ['delivery_unknown', 'silent', 'running'], 'ended',
        { ended_at: now, error: 'lead_settled' });
      this.db.exec('COMMIT');
      if (ended) log.info(ended);
      return !!ended;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // A rolled-back lease or settlement must not announce the end of a still-active series.
  private recordEnd(proposal: string, cause: string) {
    if (this.db.prepare('UPDATE lead_series SET cause = ? WHERE proposal = ? AND cause IS NULL')
      .run(cause, proposal).changes) return { event: 'lead_series_ended', proposal, cause };
  }

  endSeries(proposal: string, cause: string): void {
    const ended = this.recordEnd(proposal, cause);
    if (ended) log.info(ended);
  }

  endCause(proposal: string, deadline: number, now: number) {
    const done = this.ofProposal(proposal);
    if (failedTwice(done)) return 'two_failures';
    if (done.at(-1)?.outcome === 'planned') return 'planned';
    if (now >= deadline) return 'lead_expired';
  }

  // Include quiet and unlisted tracks. Only the first check to close a series logs it.
  checkSeries(now: number): void {
    const active = this.db.prepare('SELECT proposal, deadline FROM lead_series WHERE cause IS NULL').all() as
      { proposal: string; deadline: number }[];
    for (const { proposal, deadline } of active) {
      const cause = this.endCause(proposal, deadline, now);
      if (cause) this.endSeries(proposal, cause);
    }
  }

  // Takes a running fire for its one api run. False when it is not running or a run already took it.
  claimRun(fire: string, now: number): boolean {
    // A missing series row must not turn a dated approval into an unrestricted start.
    const proposal = this.get(fire)?.proposal;
    let deadline: number | undefined;
    if (proposal) {
      const grant = storedProposal(this.db, proposal);
      if (!grant) throw new FixedError('lead_state_outdated');
      deadline = approvedDeadline(parse(grant.content));
    }
    return this.db.prepare(`UPDATE lead_fires SET run_claimed_at = ? WHERE fire_id = ? AND status = 'running'
      AND run_claimed_at IS NULL AND (? IS NULL OR EXISTS (SELECT 1 FROM lead_series
        WHERE proposal = lead_fires.proposal AND cause IS NULL AND deadline = ? AND deadline > ?))`)
      .run(now, fire, deadline ?? null, deadline ?? null, now).changes === 1;
  }

  // Takes the track's lease and records the fire before any request, in one transaction, so two processes can never
  // pass the limit together. 'running': a fire already holds this track. 'limit': `max` runs are live already; the
  // refusal is recorded unless an approved start can wait. Claim that start only when taking its lease.
  // Recheck the last observed fire, the series and its limits under the same lock as the lease.
  begin(fire: string, track: string, now: number, max: number, proposal: string | null = null,
        cap?: Cap, claim?: (db: DatabaseSync) => boolean): Begun {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const live = this.db.prepare(`SELECT track FROM lead_fires WHERE status IN ${LIVE}`).all() as { track: string }[];
      let result: Begun = 'ok';
      let ended: ReturnType<typeof this.recordEnd>;
      const capped = () => {
        if (cap === undefined) return false;
        // A concurrent check may already have retried the run and hit the limit again.
        if (cap.previous && proposal && this.ofProposal(proposal, true).at(-1)?.fire_id !== cap.previous) return true;
        if (cap.last && this.lastEnded(track, cap.deadline !== undefined)?.fire_id !== cap.last) return true;
        if (cap.deadline !== undefined) {
          return cap.previous !== undefined && this.seriesEnd(proposal!, cap.deadline) !== null;
        }
        const seen = this.db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(status != 'ended' OR outcome IS NULL
          -- A plan the host only recorded applied nothing: its items are still open, so the next run waits for a person.
          OR outcome = 'planned'
          OR silenced_at IS NOT NULL OR ended_at - fired_at > ?), 0) AS bad FROM lead_fires
          WHERE proposal = ? AND status NOT IN ('refused', 'waiting')`).get(cap.within_ms, proposal) as { n: number; bad: number };
        return seen.n >= cap.runs || seen.bad > 0;
      };
      let until: number | undefined;
      const paused = (daily: number) => {
        const row = this.db.prepare(`SELECT MIN(COALESCE(run_claimed_at, fired_at)) AS oldest FROM lead_fires
          WHERE track = ? AND status != 'refused' AND COALESCE(run_claimed_at, fired_at) > ?
            AND (run_claimed_at IS NOT NULL OR COALESCE(error, '') NOT IN
              ('start_unwritten', 'run_never_started', 'lead_expired', 'lead_settled', 'routine_refused'))
          HAVING COUNT(*) >= ?`).get(track, now - DAY, daily) as
          { oldest: number | null } | undefined;
        if (!row) return false;
        if (typeof row.oldest === 'number' && Number.isFinite(row.oldest)) until = row.oldest + DAY;
        return true;
      };
      if (live.some((row) => row.track === track)) result = 'running';
      else if (capped()) result = 'capped';
      else if (cap?.deadline !== undefined && now >= cap.deadline) result = 'lead_expired';
      else if (cap?.deadline !== undefined && paused(cap.daily)) result = 'lead_daily_limit';
      else if (live.length >= max) {
        result = 'limit';
        if (!claim) this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, ended_at, error, proposal)
          VALUES (?, ?, 'refused', ?, ?, 'lead_limit', ?)`).run(fire, track, now, now, proposal);
      } else if (claim && !claim(this.db)) result = 'taken';
      else {
        // A manual run or a new grant resets the clock too. Keep one-shot deliveries across grants.
        if (claim && proposal !== null) {
          // Approved starts run before the regular check can record a previous series' end.
          const prior = this.db.prepare('SELECT proposal, deadline FROM lead_series WHERE track = ? AND cause IS NULL')
            .get(track) as { proposal: string; deadline: number } | undefined;
          if (prior) ended = this.recordEnd(prior.proposal, this.endCause(prior.proposal, prior.deadline, now) ?? 'superseded');
          if (cap?.deadline !== undefined) {
            this.db.prepare('INSERT INTO lead_series (proposal, track, deadline) VALUES (?, ?, ?)')
              .run(proposal, track, cap.deadline);
          }
        }
        const previous = cap?.previous ? null : this.lastEnded(track)?.watch;
        const watch = cap?.watch ?? (previous ? { ...JSON.parse(previous) as Watch, pending: [] } : null);
        const pending = claim && proposal === null ? 'send_pending' : null;
        this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, error, proposal, reasons, watch)
          VALUES (?, ?, 'delivery_unknown', ?, ?, ?, ?, ?)`).run(fire, track, now, pending, proposal,
          JSON.stringify(cap?.reasons ?? []), watch ? JSON.stringify(watch) : null);
      }
      this.db.exec('COMMIT');
      if (ended) log.info(ended);
      if (result === 'lead_daily_limit') log.info({ event: 'lead_paused', track, ...until === undefined ? {} : { until } });
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Moves a fire only from a state it is still in, so a check that read an old state cannot overwrite a newer one
  // (a settle that landed while it waited on GitHub). False when the fire had already moved.
  move(fire: string, from: readonly Status[], status: Status,
       fields: { session_url?: string; ended_at?: number; error?: string; error_detail?: SandboxDetail;
         item?: number; stopped?: string; action_count?: number; more?: boolean } = {}): boolean {
    const stopped = status === 'ended' ? fields.stopped : undefined;
    const actionCount = status === 'ended' ? fields.action_count : undefined;
    return this.db.prepare(`UPDATE lead_fires SET status = ?, session_url = COALESCE(?, session_url), ended_at = ?,
      error = ?, error_detail = ?, item = COALESCE(?, item), decision = ?, stopped = ?, action_count = ?, more = ?
      WHERE fire_id = ? AND status IN (SELECT value FROM json_each(?))`).run(status,
      fields.session_url ?? null, fields.ended_at ?? null, fields.error ?? null, fields.error_detail ?? null,
      fields.item ?? null, decisionCode(stopped), stopped ?? null, actionCount ?? null, status === 'ended' && fields.more ? 1 : null, fire,
      JSON.stringify(from)).changes === 1;
  }

  // The model call belongs to this fire even if a person settled it while the call was in flight.
  recordModels(fire: string, served: string | null, tried: readonly Attempt[]): void {
    this.db.prepare('UPDATE lead_fires SET served = ?, tried = ? WHERE fire_id = ?')
      .run(served, JSON.stringify(tried), fire);
  }

  // Release an unclaimed api fire unless the host took it meanwhile. Expiry is a normal end.
  abandon(fire: string, now: number, expired = false): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = ?, ended_at = ?, error = ?
      WHERE fire_id = ? AND status IN ('running', 'silent') AND run_claimed_at IS NULL`)
      .run(expired ? 'ended' : 'failed', now, expired ? 'lead_expired' : 'run_never_started', fire).changes === 1;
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

  lastEnded(track: string, includeFailed = false): Fire | undefined {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE track = ?
      AND (status = 'ended' OR (? AND status = 'failed'))
      ORDER BY ended_at DESC, rowid DESC LIMIT 1`).get(track, Number(includeFailed)) as Fire | undefined;
  }

  // Waiting attempts keep their run number. Include them only when scheduling a retry.
  ofProposal(proposal: string, includeWaiting = false): Fire[] {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE proposal = ? AND status != 'refused'
      AND (? OR status != 'waiting') ORDER BY fired_at, rowid`).all(proposal, Number(includeWaiting)) as Fire[];
  }

  // A proposal identifies an api run even if its track has since changed or disappeared.
  awaitingOutcome(tracks: string[]): Fire[] {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE status = 'ended' AND outcome IS NULL
      AND error IS NOT 'lead_settled' AND error IS NOT 'lead_expired'
      AND (proposal IS NOT NULL OR track IN (SELECT value FROM json_each(?))) ORDER BY fired_at`)
      .all(JSON.stringify(tracks)) as Fire[];
  }

  // Each settlement of an ended run's host outcome changes the run only while it is unsettled, in one statement, so of
  // two overlapping checks the first wins and the second changes nothing.
  setOutcome(fire: string, outcome: string, refusedCount = 0): boolean {
    return this.db.prepare(`UPDATE lead_fires SET outcome = ?, refused_count = ?
      WHERE fire_id = ? AND status = 'ended' AND outcome IS NULL`)
      .run(outcome, refusedCount, fire).changes === 1;
  }

  // A check that waited on GitHub must not overwrite another check's observations.
  recordItems(last: Fire, items: ItemSummary, watch: Watch): boolean {
    return this.db.prepare(`UPDATE lead_fires SET open_items = ?, newest_item_at = ?, watch = ?
      WHERE fire_id = ? AND watch IS ? AND ((status = 'ended' AND outcome IS NOT NULL) OR status = 'failed')`)
      .run(items.open_items, items.newest_item_at, JSON.stringify(watch), last.fire_id, last.watch ?? null).changes === 1;
  }

  failOutcome(fire: string, error: string, now: number): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = 'failed', ended_at = COALESCE(ended_at, ?), error = ?
      WHERE fire_id = ? AND status = 'ended' AND outcome IS NULL`).run(now, error, fire).changes === 1;
  }

  // A success resets every reason, even if another fire ended before serve looked. An approved api run
  // isn't successful until the host confirms its outcome. A dated series can retry between failures.
  sinceSuccess(track: string) {
    return this.db.prepare(`SELECT fire_id, status, error, item, decision, notice, stopped, proposal, outcome FROM lead_fires
      WHERE track = ? AND rowid > COALESCE((SELECT MAX(rowid) FROM lead_fires WHERE track = ?
        AND status = 'ended' AND decision IS NULL AND error IS NULL AND (proposal IS NULL OR outcome IS NOT NULL)), 0)
      AND NOT (status IN ('waiting', 'refused') AND EXISTS (SELECT 1 FROM lead_series WHERE proposal = lead_fires.proposal))
      ORDER BY rowid`).all(track, track) as (Pick<Fire, 'fire_id' | 'status' | 'error' | 'stopped' | 'proposal' | 'outcome' | 'decision'> &
        { item: number | null; notice: string | null })[];
  }

  recordNotice(fire: string, reason: string): void {
    this.db.prepare('UPDATE lead_fires SET notice = ? WHERE fire_id = ?').run(reason, fire);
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
  if (run.status === 'delivery_unknown' || run.status === 'refused' || run.status === 'waiting') return [];
  // A start file that was never written, or one no run took: the run never began, so the thread gets only why.
  if (run.error === 'start_unwritten' || run.error === 'run_never_started') return [`failed:${run.error}`];
  if (run.run_claimed_at == null) return run.status === 'failed' ? [`failed:${run.error ?? ''}`] : [];
  const out = ['started'];
  if (run.silenced_at !== null) out.push('silent');
  if (run.status === 'failed') out.push(`failed:${run.error ?? ''}`);
  if (run.status === 'ended' && run.outcome !== null) {
    out.push(run.outcome === 'applied' || run.outcome === 'planned' ? run.outcome : `opened:${run.outcome}`);
  }
  return out;
}

// Whether an api run ended inside its deadline and margin, the same bound the check calls it silent by: a run that
// outlived it never continues a counted start, even if it later ended well.
export const inTime = (leads: Leads, run: Fire) =>
  run.ended_at !== null && run.ended_at - run.fired_at <= (leads.run!.timeout_s + RUN_MARGIN_S) * 1000;

// Takes the track's lease or refuses the start, logging a busy track or a full limit.
function lease(leads: Leads, fires: Fires, id: string, track: string, now: number,
               proposal: string | null = null, cap?: Cap): void {
  const begun = fires.begin(id, track, now, leads.max_live, proposal, cap);
  if (begun === 'capped' || begun === 'lead_expired') throw new FixedError('lead_capped');
  if (begun === 'lead_daily_limit') throw new FixedError('lead_limit');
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
  await reachable(track, reach);
  lease(leads, fires, id, track, now);
  return sendRoutine(fires, routine, id, track, now);
}

async function reachable(track: string, reach: Reach): Promise<void> {
  try {
    await reach(AbortSignal.timeout(PROBE_MS));
  } catch (error) {
    log.warn({ event: 'lead_unreachable', track, ...failure(error) });
    throw new FixedError('routine_unreachable');
  }
}

async function sendRoutine(fires: Fires, routine: Routine, id: string, track: string, now: number): Promise<Fire> {
  try {
    const { session_url } = await routine(JSON.stringify({ track, fire: id }),
      AbortSignal.timeout(SEND_MS));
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
                      proposal: string | null = null, runs = 1, cap?: Cap): Fire {
  const id = randomBytes(8).toString('hex');
  const track = trackKey(target);
  lease(leads, fires, id, track, now, proposal, cap);
  return writeStart(leads, fires, id, track, now, proposal, runs, cap);
}

function writeStart(leads: Leads, fires: Fires, id: string, track: string, now: number,
                    proposal: string | null, runs: number, cap?: Cap): Fire {
  const start = join(leads.run!.out_path, `start-${id}.json`);
  try {
    mkdirSync(leads.run!.out_path, { recursive: true, mode: 0o700 });
    try {
      const position = proposal === null || cap?.deadline !== undefined ? {} : { run: cap?.runs ?? 1, runs };
      writeFileSync(start, JSON.stringify({ fire: id, track, ...position }) + '\n', { flag: 'wx', mode: 0o600 });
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
const stopLine = (id: string) => new RegExp(`^stopped at · fire ${id}(?: ·(.*))?$`, 'm');

const decisionPrefix = /^([a-z][a-z0-9_]{0,63})(?:$|:|\s+#\d+\b\s*:?)/i;
function decisionCode(stopped = ''): string | null {
  const text = stopped.trim().toLowerCase();
  const code = decisionPrefix.exec(text)?.[1];
  if (code && /^(?:(?:needs?|awaiting|requires?)_)?(?:operator_)?decision(?:_|$)/.test(code)) return code;
  return /\b(?:needs?|requires?|awaiting|waiting for) (?:an? |the )?(?:operator['’]s |operator )?decision\b/.test(text)
    || /\boperator decision (?:needed|required)\b/.test(text) ? 'needs_decision' : null;
}

const shortQuestion = (text: string) => Array.from(text).slice(0, 300).join('');

function questionNotice(leads: Leads, fires: Fires, target: Track, reason: string,
                        run: Pick<Fire, 'stopped' | 'proposal'>, issue: string) {
  const track = trackKey(target);
  const text = run.stopped?.trim() ?? '';
  const prefix = decisionPrefix.exec(text);
  const words = prefix?.[1]?.toLowerCase() === reason ? text.slice(prefix[0].length).trim() : text;
  const question = shortQuestion(words);
  let continues = false;
  if (target.runner === 'api') {
    const proposals = new Proposals(fires.path);
    try {
      // The check may already have started the next run before the notice goes out.
      continues = !!standing(leads, fires, track, latestSeries(fires, proposals, track)) || (run.proposal !== null
        && fires.live().some((next) => next.proposal === run.proposal && next.status === 'running'));
    } finally {
      proposals.close();
    }
  }
  return `The lead of ${track} has a question: ${question ? question + ' ' : ''}${issue}`
    + (continues ? ' The lead goes on with the rest by itself.' : ' It starts again with a new approval.');
}

// Each fire gets one post or skip. A failed delivery stays due for the next pass.
export async function notices(leads: Leads, fires: Fires, post: (text: string) => Promise<void>): Promise<void> {
  for (const target of leads.tracks) {
    const track = trackKey(target);
    const seen = new Set<string>();
    let failed = false;
    for (const run of fires.sinceSuccess(track)) {
      const twice = failed && run.status === 'failed';
      failed = run.status === 'failed';
      if (run.notice) {
        seen.add(run.notice);
        continue;
      }
      const reason = twice ? run.error ?? 'failed' : run.decision;
      if (!reason) continue;
      if (run.status === 'ended' && run.proposal !== null && run.outcome === null) continue;
      const item = run.item === null ? 'unknown' : `#${run.item}`;
      const info = { fire: run.fire_id, track, item, reason };
      const repeat = seen.has(reason);
      if (!repeat) {
        const issue = `https://github.com/${target.repo}/issues/${target.number}`;
        try {
          await post(run.status === 'ended'
            ? questionNotice(leads, fires, target, reason, run, issue)
            : `Track ${track} ${twice ? 'failed twice' : 'stopped'} on item ${item} (${reason}). ${issue}`);
        } catch (error) {
          log.warn({ event: 'lead_notice_failed', ...info, ...failure(error) });
          break;
        }
        seen.add(reason);
      }
      fires.recordNotice(run.fire_id, reason);
      log.info({ event: repeat ? 'lead_notice_skipped' : 'lead_notice_posted', ...info });
    }
  }
}

// Settles each running fire from its track issue: its "stopped at" line ends it and frees the lease; no line of its
// own for `silent_minutes` marks it silent, once, and keeps the lease. Returns false when any fire is silent or
// unsettled, or a read failed: the exit status is the alert.
export async function check(leads: Leads, fires: Fires, comments: Comments, openItems: OpenItems,
                            now = Date.now(), proposals?: Proposals): Promise<boolean> {
  let ok = true;
  if (leads.run) {
    const apiTracks = leads.tracks.filter((track) => track.runner === 'api').map(trackKey);
    if (!settleOutcomes(leads.run.out_path, fires, apiTracks, now)) ok = false;
  }
  fires.checkSeries(now);
  for (const run of fires.live()) {
    const listed = leads.tracks.find((each) => trackKey(each) === run.track);
    if (listed?.runner === 'api' && run.run_claimed_at == null) {
      const expired = run.proposal !== null && fires.seriesEnd(run.proposal) === 'lead_expired';
      if ((expired || now - run.fired_at > START_WAIT_MS) && fires.abandon(run.fire_id, now, expired)) {
        rmSync(join(leads.run!.out_path, `start-${run.fire_id}.json`), { force: true });
        if (!expired) {
          ok = false;
          fires.checkSeries(now);
          log.warn({ event: 'lead_never_started', ...fields(run) });
        }
        continue;
      }
    }
    // Another check may still be probing or sending an approved routine. A lost answer replaces send_pending.
    if (run.status === 'delivery_unknown' && run.error === 'send_pending'
      && now - run.fired_at < PROBE_MS + SEND_MS) continue;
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
    const line = stopLine(run.fire_id);
    const stopped = seen.find((comment) => line.test(comment.body));
    if (stopped) {
      const [item, reason] = (line.exec(stopped.body)?.[1] ?? '').trim().split(' · ');
      const number = Number(/^#?(\d+)$/.exec(item ?? '')?.[1]);
      if (fires.move(run.fire_id, ['running'], 'ended', { ended_at: stopped.at, stopped: reason ?? item ?? '',
        ...Number.isSafeInteger(number) && number > 0 ? { item: number } : {} })) {
        log.info({ event: 'lead_ended', ...fields(run) });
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
  // items and no lead is idle. An unreadable count or time fails the check.
  const held = new Set(fires.live().map((run) => run.track));
  const products = readLive(leads.live_path, now);
  const stuck = readStuck(leads.stuck_path, now);
  const tracks = [];
  for (const target of leads.tracks) {
    const track = trackKey(target);
    let live = held.has(track);
    let series = proposals && !live && target.runner === 'api' ? latestSeries(fires, proposals, track) : undefined;
    let next = standing(leads, fires, track, series);
    let items: ItemSummary | null = null;
    let reasons: Reason[] = [];
    try {
      const result = await openItems(target, AbortSignal.timeout(30_000));
      items = typeof result === 'number' ? { open_items: result, newest_item_at: null, items: [] } : result;
      if (next && target.runner === 'api') {
        if (items.items.filter((item) => item.state === 'open').length !== items.open_items) throw new FixedError('github_unconfirmed');
        const due = next.retryAt === undefined
          ? await observe(leads, target, next.last, items, comments, stuck, products, now)
          : { reasons: runReasons(next.last), ready: now >= next.retryAt, watch: null };
        reasons = due.reasons;
        if (!due.watch || fires.recordItems(next.last, items, due.watch)) {
          const continued = proceed(leads, fires, target, next, due, now);
          if (continued === 'started') live = true;
          if (continued === 'ended' || continued === 'failed') {
            if (continued === 'failed') {
              ok = false;
              fires.checkSeries(now);
            }
            series = latestSeries(fires, proposals!, track);
            next = standing(leads, fires, track, series);
          }
        }
      }
    } catch (error) {
      ok = false;
      items = null;
      log.warn({ event: 'lead_items_unread', track, ...failure(error) });
    }
    const waiting = !!next && !live;
    tracks.push({ track, live, waiting, reasons: items ? reasons : null,
      ...target.runner === 'api' ? {
        needs: !items ? null : live || waiting ? [] : needs(leads, track, series, items.open_items),
      } : {},
      open_items: items?.open_items ?? null, newest_item_at: items?.newest_item_at ?? null });
  }
  log.info({ event: 'lead_tracks', tracks, idle: tracks.filter((row) => !row.live && !!row.open_items).length });
  return ok;
}

// How long an ended api run of an approved start may wait for the host to report its outcome.
const OUTCOME_WAIT_MS = 90 * 60_000;
const OutcomeFile = z.union([
  z.object({ fire: z.string(), outcome: z.literal('applied'), actions: z.array(z.object({
    action: z.string().min(1), repo: repoName, outcome: z.string().min(1),
    number: z.int().positive().optional(), title: z.string().optional(), bot_reason: z.string().optional(),
  })).nullable().catch(null).optional() }),
  z.object({ fire: z.string(), outcome: z.literal('planned') }),
  z.object({ fire: z.string(), outcome: z.literal('opened'), url: z.string().refine((url) => Buffer.byteLength(url) <= 4096).pipe(z.url()).nullish() }),
  z.object({ fire: z.string(), outcome: z.literal('failed'), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }),
]);

// Settles ended api runs from the host's `outcome-<fire>.json`. False when a run's outcome is unreadable or overdue.
function settleOutcomes(outPath: string, fires: Fires, apiTracks: string[], now: number): boolean {
  let ok = true;
  for (const run of fires.awaitingOutcome(apiTracks)) {
    let text: string | undefined;
    try {
      text = readOutcome(outPath, run.fire_id);
    } catch (error) {
      // Fails the run once, so one bad file is one alert, not one every five minutes.
      const code = error instanceof FixedError ? error.message : 'lead_outcome_unread';
      if (fires.failOutcome(run.fire_id, code, now)) {
        ok = false;
        log.warn({ event: 'lead_outcome_unread', ...fields(run), ...failure(error) });
      }
      continue;
    }
    if (text === undefined) {
      // A hand-fired run may predate host outcome files, so only approved starts time out waiting for one.
      if (run.proposal !== null && now - (run.ended_at ?? run.fired_at) > OUTCOME_WAIT_MS
        && fires.failOutcome(run.fire_id, 'lead_outcome_missing', now)) {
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
      if (fires.failOutcome(run.fire_id, 'lead_outcome_invalid', now)) {
        ok = false;
        log.warn({ event: 'lead_outcome_unread', ...fields(run), error: 'lead_outcome_invalid' });
      }
      continue;
    }
    if (parsed.data.outcome === 'applied' || parsed.data.outcome === 'planned') {
      const actions = parsed.data.outcome === 'applied' ? parsed.data.actions : undefined;
      const refused = actions?.filter((entry) => entry.outcome === 'refused').length;
      if (fires.setOutcome(run.fire_id, parsed.data.outcome, refused)) {
        if (actions === null) log.warn({ event: 'lead_actions_invalid', ...fields(run) });
        log.info({ event: `lead_${parsed.data.outcome}`, ...fields(run) });
      }
    } else if (parsed.data.outcome === 'opened') {
      if (fires.setOutcome(run.fire_id, parsed.data.url ?? 'opened')) {
        log.info({ event: 'lead_opened', ...fields(run), url: parsed.data.url ?? null });
      }
    } else if (fires.failOutcome(run.fire_id, parsed.data.reason, now)) {
      log.warn({ event: 'lead_host_failed', ...fields(run), error: parsed.data.reason });
    }
  }
  return ok;
}

const approvedRuns = (action: Action) => action.kind === 'lead_start' ? action.runs ?? 1 : 1;

function latestSeries(fires: Fires, proposals: Proposals, track: string) {
  const grant = proposals.latestStart(track);
  if (!grant) return;
  const attempts = fires.ofProposal(grant.id, true);
  const done = attempts.filter((run) => run.status !== 'waiting');
  const previous = attempts.at(-1);
  const action = parse(grant.content);
  const deadline = approvedDeadline(action);
  return { proposal: grant.id, runs: approvedRuns(action), deadline, cause: fires.seriesEnd(grant.id, deadline),
    done, previous,
    waits: attempts.length - 1 - attempts.findLastIndex((run) => run.status !== 'waiting') };
}

type Series = ReturnType<typeof latestSeries>;

function needs(leads: Leads, track: string, series: Series, open: number) {
  if (!series) return open ? [{ kind: 'none', item: track, what: null, since: null }] : [];
  const last = series.done.at(-1) ?? (series.cause ? series.previous : undefined);
  if (!last) return [];
  const item = `${track} ${last.fire_id}`;
  const since = last.ended_at === null ? null : new Date(last.ended_at).toISOString();
  const rows = [];
  if (last.status === 'failed') rows.push({ kind: 'failed', item, what: last.error, since });
  if (open && (series.deadline !== undefined ? series.cause : series.done.length >= series.runs || !inTime(leads, last))) {
    rows.push({ kind: 'ended', item, what: null, since });
  }
  if (last.decision) rows.push({ kind: 'asks', item, what: shortQuestion(last.stopped ?? ''), since });
  return rows;
}

// A model wait retries the same run. A dated start watches for new reasons after one failure too.
// `pending` tells which run without an outcome may still count as confirmed.
function standing(leads: Leads, fires: Fires, track: string, series: Series, pending: (run: Fire) => boolean = () => false) {
  if (!series) return;
  const { proposal, runs, done, previous, waits, deadline } = series;
  if (!previous || series.cause || (deadline === undefined ? done.length >= runs : failedTwice(done))) return;
  // A newer manual run cannot confirm a missing host outcome for the approved run.
  const confirmed = (run: Fire) => run.status === 'failed' ? deadline !== undefined
    : run.status === 'ended' && (run.outcome ? run.outcome !== 'planned' : pending(run))
      && (deadline !== undefined || (run.silenced_at === null && inTime(leads, run)));
  if (!done.every(confirmed)) return;
  const position = { proposal, previous: previous.fire_id, number: done.length + 1, runs, deadline };
  if (waits) {
    if (previous.ended_at === null) throw new FixedError('lead_state_outdated');
    const delay = 30 * MINUTE * 2 ** Math.min(waits - 1, 3);
    return { ...position, last: previous, retryAt: previous.ended_at + delay };
  }
  const last = fires.lastEnded(track, deadline !== undefined);
  if (!last || last.ended_at === null || !confirmed(last)) return;
  return { ...position, last, retryAt: undefined };
}

// The given lead starts that wait, run or may run again, at most `max`. One whose state is unreadable is left out.
export function ongoing(leads: Leads, path: string, proposals: Proposals, rows: Row[], now: number, max = Infinity): Row[] {
  const out: Row[] = [];
  const fires = new Fires(path);
  try {
    const live = fires.live();
    const latest = new Map<string, Series>();
    for (const row of rows) {
      if (out.length >= max) break;
      try {
        if (goesOn(leads, fires, proposals, row, live, latest, now)) out.push(row);
      } catch (error) {
        log.warn({ event: 'lead_start_unread', proposal: row.id, ...failure(error) });
      }
    }
  } finally {
    fires.close();
  }
  return out;
}

function goesOn(leads: Leads, fires: Fires, proposals: Proposals, row: Row, live: Fire[], latest: Map<string, Series>,
                now: number): boolean {
  if (row.status === 'pending') return now < row.expires_at;
  const action = parse(row.content);
  if (action.kind !== 'lead_start') return false;
  const track = trackKey(action);
  const target = leads.tracks.find((listed) => trackKey(listed) === track);
  if (row.status === 'approved') return !!target && !startRefusal(target, row, action, now);
  const deadline = approvedDeadline(action);
  // A routine's fire does not name its start, but the claim and the fire carry the same time.
  const run = live.find((each) => each.proposal === row.id
    || (each.proposal === null && each.track === track && each.fired_at === row.lead_checked_at));
  // No run can take a dated start's fire after its last day.
  if (run) return run.run_claimed_at != null || deadline === undefined || now < deadline;
  if (target?.runner !== 'api') return false;
  if (!latest.has(track)) latest.set(track, latestSeries(fires, proposals, track));
  const series = latest.get(track);
  if (series?.proposal !== row.id || series.cause) return false;
  if (deadline !== undefined && fires.endCause(row.id, deadline, now)) return false;
  // The host still has to report what came of the run.
  const awaiting = fires.awaitingOutcome([track]);
  const awaits = (ended: Fire) => awaiting.some((each) => each.fire_id === ended.fire_id)
    && now - (ended.ended_at ?? ended.fired_at) <= OUTCOME_WAIT_MS;
  const last = series.done.at(-1);
  return (!!last && awaits(last)) || !!standing(leads, fires, track, series, awaits);
}

const itemName = z.string().refine((item) => {
  const [repo, number, ...rest] = item.split('#');
  return !rest.length && repoName.safeParse(repo).success && /^[1-9]\d*$/.test(number ?? '');
});

const dateTime = z.iso.datetime({ offset: true });
const Live = z.object({ rows: z.array(z.object({
  issues: z.array(itemName),
  products: z.array(z.object({ product: z.string().trim().min(1), live_since: dateTime.nullable() })),
})) });

// A missing key means no products. Only an unreadable snapshot (null) preserves old holds without adding new ones.
function readLive(path: string | undefined, now: number) {
  const products = new Map<string, number | null>();
  if (!path) return products;
  try {
    if (now - statSync(path).mtimeMs <= 2 * 60 * MINUTE) {
      const parsed = Live.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      if (parsed.success) {
        for (const row of parsed.data.rows) {
          if (!row.products.length) continue;
          // The last deployment across all rows makes the item live. A pending product wins.
          let latest: number | null = -Infinity;
          for (const { live_since } of row.products) {
            if (live_since === null) { latest = null; break; }
            latest = Math.max(latest, Date.parse(live_since));
          }
          for (const issue of row.issues) {
            const key = issue.toLowerCase();
            const prior = products.get(key);
            products.set(key, latest === null || prior === null ? null : Math.max(latest, prior ?? latest));
          }
        }
        return products;
      }
    }
  } catch { /* Never log file contents or the operator's path. */ }
  log.warn({ event: 'lead_live_unread' });
  return null;
}

const Stuck = z.object({ stuck: z.array(z.object({
  item: itemName,
  state: z.string().trim().min(1).max(100).regex(/^[^<>\r\n]+$/), hours: z.number().nonnegative(), urgent: z.boolean(),
})) });

function readStuck(path: string | undefined, now: number) {
  if (!path) return;
  try {
    if (now - statSync(path).mtimeMs <= 60 * MINUTE) {
      const parsed = Stuck.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      if (parsed.success) return parsed.data.stuck;
    }
  } catch { /* Never log file contents or the operator's path. */ }
  log.warn({ event: 'lead_stuck_unread' });
}

async function observe(leads: Leads, target: Track, last: Fire, summary: ItemSummary, comments: Comments,
                       stuck: ReturnType<typeof readStuck>, products: ReturnType<typeof readLive>, now: number) {
  const since = last.ended_at!;
  const prior = last.watch ? JSON.parse(last.watch) as Watch : undefined;
  const held = prior?.held ?? {};
  const closures = prior?.closures ?? {};
  const pending = prior?.pending ?? [];
  const add = (reason: Reason['reason'], item: string) => {
    if (!pending.some((entry) => entry.reason === reason && entry.item === item)) pending.push({ reason, item });
  };
  const known: Record<string, string> = {};
  const open = new Set<string>();
  const authors = new Set(leads.authors.map((name) => name.toLowerCase()));
  const builders = new Set(leads.builders?.map((name) => name.toLowerCase()));
  for (const row of summary.items) {
    const repo = row.repository_url;
    const item = trackKey({ repo, number: row.number }).toLowerCase();
    const previous = prior?.known[item];
    if (previous && Date.parse(row.updated_at) < Date.parse(previous)) throw new FixedError('github_unconfirmed');
    const closed = row.state === 'closed';
    const ownClose = closed && authors.has(row.closed_by?.login.toLowerCase() ?? '');
    if (!closed || ownClose) {
      delete held[item];
      delete closures[item];
    } else {
      // Check deployments before the run cutoff. A merge may first appear after a run ended.
      // Remember handled closures so an expired hold cannot start again.
      const at = Date.parse(row.closed_at);
      const liveAt = products?.get(item);
      if (closures[item] !== row.closed_at) {
        delete held[item];
        if (leads.live_path && (at > since || liveAt !== undefined)) closures[item] = row.closed_at;
        if (liveAt === null) held[item] = now;
        else if (liveAt !== undefined) {
          if (previous || at >= last.fired_at || liveAt > since) add('live', item);
        } else if (at > since) add('closed', item);
      }
    }
    if (closed && Date.parse(row.closed_at) <= since) continue;
    if (!closed) open.add(item);
    known[item] = row.updated_at;
    if (!previous && held[item] === undefined && (prior || Date.parse(row.created_at) > since)
        && !authors.has(row.user.login.toLowerCase())) {
      add('added', item);
    }
    if (Date.parse(row.updated_at) <= since || previous === row.updated_at) continue;
    const changes = await comments({ ...target, repo, number: row.number }, since, AbortSignal.timeout(30_000));
    for (const change of changes) {
      const login = change.author.toLowerCase();
      // GraphQL Bot logins can lack REST's [bot] suffix.
      const listed = (names: Set<string>) => names.has(login) || (change.bot && names.has(`${login}[bot]`));
      if (change.at <= since || listed(authors)) continue;
      if (listed(builders)) {
        if (!change.edit && change.body.includes('<!-- shipru stopped-')) add('sent_back', item);
      } else if (!change.bot && !login.endsWith('[bot]')) add('answered', item);
    }
  }

  // A closure can predate the last run or disappear from the sub-issue list while waiting for deployment.
  for (const [item, start] of Object.entries(held)) {
    const liveAt = products?.get(item);
    const expired = now - start >= 48 * 60 * MINUTE;
    if (!expired && (!products || liveAt === null)) continue;
    add(!expired && liveAt != null ? 'live' : 'closed', item);
    delete held[item];
  }
  const reasons = [...pending];
  if (last.more && (last.action_count ?? 0) > 0 && last.outcome === 'applied') reasons.push({ reason: 'more', item: null });
  if (last.refused_count && last.outcome === 'applied') {
    const previous = runReasons(last);
    if (previous.length !== 1 || previous[0]!.reason !== 'refused') reasons.push({ reason: 'refused', item: null });
  }
  const empty = !open.size && !!prior?.empty;
  if (!open.size && !empty && !Object.keys(held).length) reasons.push({ reason: 'empty', item: null });
  if (now - since >= DAY) reasons.push({ reason: 'daily', item: null });
  let ready = reasons.length > 0;
  // An unreadable file cannot prove that a previously delivered pair disappeared.
  const pairs = new Map<string, z.infer<typeof Stuck>['stuck'][number]>();
  for (const entry of stuck ?? []) {
    const key = `${entry.item.toLowerCase()} (${entry.state})`;
    if (!pairs.has(key) || entry.urgent) pairs.set(key, entry);
  }
  const given = (prior?.given ?? []).filter((key) => !stuck || pairs.has(key));
  for (const [item, entry] of pairs) {
    if (!open.has(entry.item.toLowerCase()) || given.includes(item)) continue;
    reasons.push({ reason: 'stuck', item });
    if (entry.urgent) ready = true;
  }
  return { reasons, watch: { known, held, closures, pending, given, empty }, ready: ready && now - since >= (leads.gap_minutes ?? defaultLeadGap) * MINUTE };
}

function proceed(leads: Leads, fires: Fires, target: Extract<Track, { runner: 'api' }>,
                 next: NonNullable<ReturnType<typeof standing>>,
                 due: { ready: boolean; reasons: Reason[]; watch: Watch | null }, now: number):
  'started' | 'waiting' | 'none' | 'failed' | 'ended' {
  const { proposal, number, runs } = next;
  if (!due.ready) return 'waiting';
  const { reasons, watch } = due;
  // A retry carries the original observations and reasons forward without consuming them a second time.
  const cap: Cap = { runs: number, previous: next.previous, reasons,
    ...next.deadline === undefined ? { within_ms: (leads.run!.timeout_s + RUN_MARGIN_S) * 1000 } :
      { deadline: next.deadline, daily: leads.max_runs_per_day } };
  if (watch) {
    const given = [...watch.given, ...reasons.flatMap((entry) => entry.reason === 'stuck' ? [entry.item!] : [])];
    cap.last = next.last.fire_id;
    cap.watch = { ...watch, given, pending: [], empty: watch.empty || reasons.some((r) => r.reason === 'empty') };
  } else if (next.last.watch) cap.watch = JSON.parse(next.last.watch) as Watch;
  // Cap this check at the very next run in case another check already started and settled it.
  if (fires.live().length >= leads.max_live) return 'none';
  try {
    const run = queue(leads, fires, target, now, proposal, runs, cap);
    log.info({ event: 'lead_continued', proposal, ...fields(run), run: number, ...next.deadline === undefined ? { runs } : {} });
    if (run.status !== 'running') log.warn({ event: 'lead_continue_failed', proposal, ...fields(run), error: run.error });
    return run.status === 'running' ? 'started' : 'failed';
  } catch (error) {
    // Another check took the lease or the last run meanwhile: nothing to start, nothing wrong.
    if (error instanceof FixedError && error.message === 'lead_capped' && fires.seriesEnd(proposal)) return 'ended';
    if (error instanceof FixedError && ['lead_capped', 'lead_running', 'lead_limit'].includes(error.message)) return 'none';
    log.warn({ event: 'lead_continue_failed', proposal, track: trackKey(target), ...failure(error) });
    return 'failed';
  }
}

// A person can release a held lease or stop a dated series between runs.
export function settle(fires: Fires, id: string, now = Date.now()): void {
  const run = fires.get(id);
  if (!run) throw new FixedError('unknown_fire');
  if (!fires.settleSeries(run, now) && !fires.move(id, ['delivery_unknown', 'silent', 'running'], 'ended',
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
export function comments(token: () => Promise<string>): Comments {
  return async (track, since, signal) => {
    if (track.runner === 'api') return itemChanges(await token(), track, since, signal);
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

export function trackRepos(track: Track): string[] {
  return [track.repo, ...(track.runner === 'api' ? track.repos ?? [] : [])];
}

const repoPrefix = `${API}/repos/`;
const repository = z.string().startsWith(repoPrefix).transform((url) => url.slice(repoPrefix.length)).pipe(repoName);
const actor = z.object({ login: z.string().min(1) });
const issue = z.object({ repository_url: repository, number: z.int().positive(), updated_at: dateTime,
  created_at: dateTime, user: actor, pull_request: z.unknown().optional() });
const SubIssues = z.array(z.discriminatedUnion('state', [
  issue.extend({ state: z.literal('open') }),
  issue.extend({ state: z.literal('closed'), closed_at: dateTime, closed_by: actor.nullish() }),
]));

// REST's updated_at includes labels and links. GraphQL returns the actual body editor and edit
// time alongside the comments, so even a bot editing a person's issue is distinguishable.
const changesQuery = `query($owner:String!, $repo:String!, $number:Int!, $before:String) {
  repository(owner:$owner, name:$repo) { issue(number:$number) {
    editor { login __typename } lastEditedAt
    comments(last:100, before:$before) {
      nodes { author { login __typename } createdAt body }
      pageInfo { hasPreviousPage startCursor }
    }
  } }
}`;
const author = actor.extend({ __typename: z.string() }).nullable();
const Changes = z.object({ errors: z.never().optional(), data: z.object({ repository: z.object({ issue: z.object({
  editor: author, lastEditedAt: dateTime.nullable(),
  comments: z.object({
    nodes: z.array(z.object({ author, createdAt: dateTime, body: z.string() })),
    pageInfo: z.object({ hasPreviousPage: z.boolean(), startCursor: z.string().nullable() }),
  }),
}) }) }) });

async function itemChanges(token: string, track: Track, since: number, signal: AbortSignal): Promise<Comment[]> {
  const [owner, repo] = track.repo.split('/');
  const out: Comment[] = [];
  let before: string | null = null;
  for (let page = 0; page < 10; page++) {
    const response = await fetch(`${API}/graphql`, { method: 'POST', signal, headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'agens' },
      body: JSON.stringify({ query: changesQuery, variables: { owner, repo, number: track.number, before } }),
    }).catch((error: unknown) => { throw new FixedError('github_unconfirmed', error); });
    const result = Changes.safeParse(response.ok ? await response.json().catch(() => null) : null);
    if (!result.success) throw new FixedError('github_unconfirmed', response);
    const { editor, lastEditedAt, comments: { nodes, pageInfo } } = result.data.data.repository.issue;
    if (!page && lastEditedAt && Date.parse(lastEditedAt) > since) {
      if (!editor) throw new FixedError('github_unconfirmed');
      out.push({ edit: true, body: '', at: Date.parse(lastEditedAt), author: editor.login, bot: editor.__typename !== 'User' });
    }
    for (const row of nodes) {
      if (Date.parse(row.createdAt) <= since) continue;
      if (!row.author) throw new FixedError('github_unconfirmed');
      out.push({ body: row.body, at: Date.parse(row.createdAt), author: row.author.login, bot: row.author.__typename !== 'User' });
    }
    if (!pageInfo.hasPreviousPage || nodes.some((row) => Date.parse(row.createdAt) <= since)) return out;
    if (!pageInfo.startCursor) break;
    before = pageInfo.startCursor;
  }
  throw new FixedError('github_unconfirmed');
}

// Count and date the same set of open sub-issues, across all pages.
export function openItems(token: () => Promise<string>): OpenItems {
  return async (track, signal) => {
    const repos = new Set(trackRepos(track).map((repo) => repo.toLowerCase()));
    const items: ItemSummary['items'] = [];
    let count = 0;
    let newest: string | null = null;
    for (let page = 1; page <= 10; page++) {
      const response = await fetch(`${API}/repos/${track.repo}/issues/${track.number}/sub_issues`
        + `?per_page=100&page=${page}`, { signal, headers: {
        authorization: `Bearer ${await token()}`, accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28', 'user-agent': 'agens' } }).catch((error: unknown) => {
        throw new FixedError('github_unconfirmed', error);
      });
      const rows = SubIssues.safeParse(response.ok ? await response.json().catch(() => null) : null);
      if (!rows.success) throw new FixedError('github_unconfirmed', response);
      for (const row of rows.data) {
        if (row.pull_request || !repos.has(row.repository_url.toLowerCase())) continue;
        items.push(row);
        if (row.state === 'closed') continue;
        count++;
        if (newest === null || Date.parse(row.updated_at) > Date.parse(newest)) newest = row.updated_at;
      }
      if (rows.data.length < 100) return { items, open_items: count, newest_item_at: newest };
    }
    throw new FixedError('github_unconfirmed');
  };
}

// Why an approved start of a listed track can no longer begin.
function startRefusal(target: Track, row: Row, action: Action, now: number): string | undefined {
  if (row.decided_at === null) throw new FixedError('lead_state_outdated');
  const deadline = approvedDeadline(action);
  if (deadline !== undefined && target.runner !== 'api') return 'track_not_listed';
  if (deadline !== undefined && now >= deadline) return 'lead_expired';
  return row.lead_checked_at != null && now - row.decided_at >= DAY ? 'lead_limit' : undefined;
}

// Only the check that claims the start and takes the lease may probe or send.
export async function start(leads: Leads, fires: Fires, proposals: Proposals,
                            runner: (track: RoutineTrack) => { routine: Routine; reach: Reach }, now = Date.now()):
  Promise<boolean> {
  let ok = true;
  for (const row of proposals.approved('lead_start')) {
    const action = parse(row.content);
    const target = action.kind === 'lead_start'
      ? leads.tracks.find((listed) => trackKey(listed) === trackKey(action)) : undefined;
    const track = target ? trackKey(target) : null;
    const refuse = (error: string) => {
      if (proposals.refuse(row.id, error)) {
        log.info({ event: 'lead_start_finished', proposal: row.id, track, outcome: 'failed', error });
      }
    };
    if (!target || !track) {
      refuse('track_not_listed');
      continue;
    }
    const refusal = startRefusal(target, row, action, now);
    if (refusal) {
      refuse(refusal);
      continue;
    }
    const deadline = approvedDeadline(action);
    const id = randomBytes(8).toString('hex');
    const cap = deadline === undefined ? undefined : { runs: 1, deadline, daily: leads.max_runs_per_day };
    const begun = fires.begin(id, track, now, leads.max_live, target.runner === 'api' ? row.id : null,
      cap, (db) => proposals.claim(row.id, db, now));
    if (begun === 'limit' || begun === 'lead_daily_limit') {
      if (now - row.decided_at! >= DAY) refuse('lead_limit');
      else proposals.waitForLead(row.id, now);
      continue;
    }
    if (begun === 'lead_expired') refuse(begun);
    if (begun === 'running') refuse('lead_running');
    if (begun !== 'ok') continue;
    let run: Fire;
    if (target.runner === 'routine') {
      let send: Routine | undefined;
      try {
        const route = runner(target);
        await reachable(track, route.reach);
        send = route.routine;
      } catch (cause) {
        // Nothing was sent, so the next approved start can use this place.
        fires.move(id, ['delivery_unknown'], 'failed', { ended_at: now, error: failure(cause).error });
      }
      run = fires.get(id)!;
      if (send && run.status === 'delivery_unknown') run = await sendRoutine(fires, send, id, track, now);
    } else {
      run = writeStart(leads, fires, id, track, now, row.id, approvedRuns(action), cap);
      if (deadline !== undefined && run.status === 'failed') fires.endSeries(row.id, 'start_unwritten');
    }
    const outcome = run.status === 'running' ? 'done' : run.status === 'delivery_unknown' ? 'delivery_unknown' : 'failed';
    const error = outcome === 'done' ? null : run.error ?? run.status;
    proposals.finish(row.id, outcome, run.session_url, error);
    log.info({ event: 'lead_start_finished', proposal: row.id, track, outcome, error });
    if (outcome !== 'done' && error !== 'routine_refused' && error !== 'routine_limited') ok = false;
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
      let written = true;
      if (!leads.tracks.length && leads.run && config.approvals && !config.approvals.github_token_file) {
        const { act } = await import('./act.js');
        written = await act(config, proposals, undefined, undefined);
      }
      const token = installationToken(config.bash!.github_app!);
      return await check(leads, fires, comments(token), openItems(token), Date.now(), proposals) && started && written;
    } finally {
      proposals.close();
    }
  } finally {
    fires.close();
  }
}
