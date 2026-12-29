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
import { log, logSync } from './runtime.js';

type Leads = NonNullable<Config['leads']>;
export type Track = Leads['tracks'][number];
type RoutineTrack = Extract<Track, { runner: 'routine' }>;
// `delivery_unknown`: recorded before the fire request and kept when its answer is lost. The fire call takes no
// idempotency key, so such a fire is never repeated; a person settles it. `silent`: no "stopped at" line within
// `silent_minutes` of the run's last line. Both hold the lease, so no second run starts.
type Status = 'delivery_unknown' | 'running' | 'silent' | 'ended' | 'refused' | 'failed';
// `proposal`: the approved start a fire runs under. `outcome`: `applied` for a plan the host applied, `planned` for one it
// only recorded (its record mode), or
// a pull request URL (or `opened` without its address) for older runs. `posted`: the JSON list of steps its card's thread shows.
export type Fire = { fire_id: string; track: string; status: Status; session_url: string | null; fired_at: number;
  ended_at: number | null; error: string | null; error_detail: SandboxDetail | null; proposal: string | null;
  outcome: string | null; posted: string | null; silenced_at: number | null; run_claimed_at?: number | null;
  retry_of?: string | null; retry_number?: number | null; pending_retry?: number | null;
  retries_exhausted?: number | null; log_owner?: number | null };
export type Comment = { body: string; author: string; at: number };

// The outside calls, injected so tests need no network.
export type Routine = (text: string, signal: AbortSignal) => Promise<{ session_url: string }>;
export type Comments = (track: Track, since: number, signal: AbortSignal) => Promise<Comment[]>;
type ItemSummary = { open_items: number; newest_item_at: string | null };
export type OpenItems = (track: Track, signal: AbortSignal) => Promise<number | ItemSummary>;
export type Reach = (signal: AbortSignal) => Promise<void>;

const LIVE = `('delivery_unknown', 'running', 'silent')`;
const MINUTE = 60_000;
const RETRY_MINUTES = [5, 15, 45];
export const retryMinutes = (priorFailures: number): number | undefined => RETRY_MINUTES[priorFailures];

const hasEnd = (run: Fire): run is Fire & { ended_at: number } =>
  run.ended_at !== null && Number.isFinite(run.ended_at) && run.ended_at >= run.fired_at;

export const endedWithin = (run: Fire, ms: number): run is Fire & { ended_at: number } =>
  run.silenced_at === null && hasEnd(run) && run.ended_at - run.fired_at <= ms;

export const retryable = (run: Fire, ms: number): run is Fire & { ended_at: number; error: 'model_down' } =>
  run.status === 'failed' && run.error === 'model_down' && endedWithin(run, ms);

const ownerAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

type RunCap = { runs: number; within_ms: number; after: string };
type Next =
  | { kind: 'retry'; last: Fire; number: number }
  | { kind: 'next'; last: Fire; number: number }
  | { kind: 'exhausted'; last: Fire };

// Only successful runs spend the run budget. Router failures spend the separate, start-wide retry budget. A failure
// that already has a retry stays a router failure even if the configured deadline later changes.
function continuation(history: Fire[], runs: number, withinMs: number, now: number): Next | undefined {
  const last = history.at(-1);
  if (!last) return;
  const retried = new Set(history.flatMap((run) => run.retry_of ? [run.retry_of] : []));
  const routerFailure = (run: Fire) => retryable(run, withinMs) || (run.status === 'failed'
    && run.error === 'model_down' && retried.has(run.fire_id));
  let completed = 0;
  let failures = 0;
  for (const run of history) {
    if (routerFailure(run)) failures++;
    else if (run.status === 'ended' && run.outcome !== null && run.outcome !== 'planned'
      && endedWithin(run, withinMs)) completed++;
    else return;
  }
  if (completed >= runs) return;
  if (routerFailure(last)) {
    const minutes = retryMinutes(failures - 1);
    if (minutes === undefined) return { kind: 'exhausted', last };
    if (last.ended_at !== null && now - last.ended_at >= minutes * MINUTE) {
      return { kind: 'retry', last, number: failures };
    }
  } else if (last.ended_at !== null && now >= last.ended_at) {
    return { kind: 'next', last, number: completed + 1 };
  }
}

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
    for (const [name, type] of [['run_claimed_at', 'REAL'], ['proposal', 'TEXT'], ['outcome', 'TEXT'], ['posted', 'TEXT'],
      ['silenced_at', 'REAL'], ['error_detail', 'TEXT'], ['item', 'INTEGER'], ['decision', 'TEXT'], ['notice', 'TEXT'],
      ['retries_exhausted', 'INTEGER'], ['retry_of', 'TEXT'], ['retry_number', 'INTEGER'],
      ['pending_retry', 'INTEGER'], ['log_owner', 'INTEGER']]) {
      if (columns.some((column) => column.name === name)) continue;
      try {
        this.db.exec(`ALTER TABLE lead_fires ADD COLUMN ${name} ${type}`);
      } catch (error) {
        // Another process opening the same database added it first.
        if (!String(error).includes('duplicate column')) throw error;
      }
    }
    this.db.exec(`UPDATE lead_fires SET retry_number = pending_retry
      WHERE retry_number IS NULL AND pending_retry IS NOT NULL`);
  }

  // Takes a running fire for its one api run. False when it is not running or a run already took it.
  claimRun(fire: string, now: number): boolean {
    return this.db.prepare(`UPDATE lead_fires SET run_claimed_at = ? WHERE fire_id = ? AND status = 'running'
      AND run_claimed_at IS NULL`).run(now, fire).changes === 1;
  }

  // Takes the track's lease and records the fire before any request, in one transaction, so two processes can never
  // pass the limit together. 'running': a fire already holds this track. 'limit': `max` runs are live already; the
  // refusal is recorded as its own row, except for a standing start waiting for capacity.
  // 'capped': the continuation is no longer due, or the predecessor changed. Recheck under the write lock.
  begin(fire: string, track: string, now: number, max: number, proposal: string | null = null, cap?: RunCap):
    'ok' | 'running' | 'limit' | 'capped' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const live = this.db.prepare(`SELECT track FROM lead_fires WHERE status IN ${LIVE}`).all() as { track: string }[];
      let result: 'ok' | 'running' | 'limit' | 'capped' = 'ok';
      const next = cap && proposal ? continuation(this.ofProposal(proposal), cap.runs, cap.within_ms, now) : undefined;
      if (live.some((row) => row.track === track)) result = 'running';
      else if (cap && (!next || next.kind === 'exhausted' || next.last.fire_id !== cap.after)) result = 'capped';
      else if (live.length >= max) {
        result = 'limit';
        if (!cap) this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, ended_at, error, proposal)
          VALUES (?, ?, 'refused', ?, ?, 'lead_limit', ?)`).run(fire, track, now, now, proposal);
      } else {
        const retry = next?.kind === 'retry' ? next : undefined;
        this.db.prepare(`INSERT INTO lead_fires (fire_id, track, status, fired_at, proposal, retry_of, retry_number,
          pending_retry) VALUES (?, ?, 'delivery_unknown', ?, ?, ?, ?, ?)`).run(fire, track, now, proposal,
          retry?.last.fire_id ?? null, retry?.number ?? null, retry?.number ?? null);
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
         item?: number; stopped?: string } = {}): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = ?, session_url = COALESCE(?, session_url), ended_at = ?,
      error = ?, error_detail = ?, item = COALESCE(?, item), decision = ?
      WHERE fire_id = ? AND status IN (SELECT value FROM json_each(?))`).run(status,
      fields.session_url ?? null, fields.ended_at ?? null, fields.error ?? null, fields.error_detail ?? null,
      fields.item ?? null, status === 'ended' ? decisionCode(fields.stopped) : null, fire,
      JSON.stringify(from)).changes === 1;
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

  // Zero means the warning is due. A later check must never reset a delivered warning.
  markRetriesExhausted(fire: string): void {
    this.db.prepare('UPDATE lead_fires SET retries_exhausted = 0 WHERE fire_id = ? AND retries_exhausted IS NULL')
      .run(fire);
  }

  // Claim each retry and exhaustion event under the write lock before emitting it, so overlapping checks never emit
  // the same event. A claim is recoverable: a later check takes over when its owner is gone, and a failed write puts
  // the event back as due.
  reportRetries(): void {
    const due = this.db.prepare(`SELECT f.fire_id, f.track, f.proposal, f.pending_retry, f.retry_of,
      f.retries_exhausted, f.log_owner, p.error FROM lead_fires f LEFT JOIN lead_fires p ON p.fire_id = f.retry_of
      WHERE f.pending_retry IS NOT NULL OR f.retries_exhausted IN (0, -1) ORDER BY f.rowid`).all() as {
      fire_id: string; track: string; proposal: string | null; pending_retry: number | null;
      retry_of: string | null; retries_exhausted: number | null; log_owner: number | null;
      error: string | null }[];
    for (const run of due) {
      const info = { fire: run.fire_id, track: run.track, proposal: run.proposal };
      if (run.pending_retry !== null) {
        const retry = Math.abs(run.pending_retry);
        const owner = run.log_owner;
        if (run.pending_retry > 0 || owner === null || !ownerAlive(owner)) {
          const claimed = this.claim(`UPDATE lead_fires SET pending_retry = ?, log_owner = ?
            WHERE fire_id = ? AND pending_retry = ? AND log_owner IS ?`,
          [-retry, process.pid, run.fire_id, run.pending_retry, owner]);
          if (claimed) {
            try {
              logSync('info', { event: 'lead_retried', ...info, failed_fire: run.retry_of, error: run.error, retry });
            } catch (error) {
              this.db.prepare(`UPDATE lead_fires SET pending_retry = ?, log_owner = NULL
                WHERE fire_id = ? AND pending_retry = ? AND log_owner = ?`)
                .run(retry, run.fire_id, -retry, process.pid);
              throw error;
            }
            this.db.prepare(`UPDATE lead_fires SET pending_retry = NULL, log_owner = NULL
              WHERE fire_id = ? AND pending_retry = ? AND log_owner = ?`)
              .run(run.fire_id, -retry, process.pid);
          }
        }
      }
      if (run.retries_exhausted === 0 || run.retries_exhausted === -1) {
        const owner = run.log_owner;
        if (run.retries_exhausted === 0 || owner === null || !ownerAlive(owner)) {
          const claimed = this.claim(`UPDATE lead_fires SET retries_exhausted = -1, log_owner = ?
            WHERE fire_id = ? AND retries_exhausted = ? AND log_owner IS ?`,
          [process.pid, run.fire_id, run.retries_exhausted, owner]);
          if (claimed) {
            try {
              logSync('warn', { event: 'lead_retries_exhausted', ...info });
            } catch (error) {
              this.db.prepare(`UPDATE lead_fires SET retries_exhausted = 0, log_owner = NULL
                WHERE fire_id = ? AND retries_exhausted = -1 AND log_owner = ?`)
                .run(run.fire_id, process.pid);
              throw error;
            }
            this.db.prepare(`UPDATE lead_fires SET retries_exhausted = 1, log_owner = NULL
              WHERE fire_id = ? AND retries_exhausted = -1 AND log_owner = ?`)
              .run(run.fire_id, process.pid);
          }
        }
      }
    }
  }

  private claim(sql: string, args: (string | number | null)[]): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const claimed = this.db.prepare(sql).run(...args).changes === 1;
      this.db.exec('COMMIT');
      return claimed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Ended api runs of an approved start whose host step has not reported yet.
  awaitingOutcome(): Fire[] {
    return this.db.prepare(`SELECT * FROM lead_fires WHERE status = 'ended' AND proposal IS NOT NULL
      AND outcome IS NULL ORDER BY fired_at`).all() as Fire[];
  }

  // Each settlement of an ended run's host outcome changes the run only while it is unsettled, in one statement, so of
  // two overlapping checks the first wins and the second changes nothing.
  setOutcome(fire: string, outcome: string): boolean {
    return this.db.prepare(`UPDATE lead_fires SET outcome = ? WHERE fire_id = ? AND status = 'ended' AND outcome IS NULL`)
      .run(outcome, fire).changes === 1;
  }

  failOutcome(fire: string, error: string, now: number): boolean {
    return this.db.prepare(`UPDATE lead_fires SET status = 'failed', ended_at = COALESCE(ended_at, ?), error = ?
      WHERE fire_id = ? AND status = 'ended' AND outcome IS NULL`).run(now, error, fire).changes === 1;
  }

  // A success resets every reason, even if another fire ended before serve looked. An approved api run
  // isn't successful until the host confirms its outcome.
  sinceSuccess(track: string) {
    return this.db.prepare(`SELECT fire_id, status, error, item, decision, notice FROM lead_fires
      WHERE track = ? AND rowid > COALESCE((SELECT MAX(rowid) FROM lead_fires WHERE track = ?
        AND status = 'ended' AND decision IS NULL AND error IS NULL AND (proposal IS NULL OR outcome IS NOT NULL)), 0)
      ORDER BY rowid`).all(track, track) as (Pick<Fire, 'fire_id' | 'status' | 'error'> &
        { item: number | null; decision: string | null; notice: string | null })[];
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
  if (run.status === 'delivery_unknown' || run.status === 'refused') return [];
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
// outlived it never continues a standing start, even if it later ended well.
export const runWindow = (leads: Leads) => (leads.run!.timeout_s + RUN_MARGIN_S) * 1000;

// Takes the track's lease or refuses the start, logging a busy track or a full limit.
function lease(leads: Leads, fires: Fires, id: string, track: string, now: number,
               proposal: string | null = null, cap?: RunCap): void {
  const begun = fires.begin(id, track, now, leads.max_live, proposal, cap);
  if (begun === 'capped') throw new FixedError('lead_capped');
  if (begun === 'running') {
    log.warn({ event: 'lead_running', track });
    throw new FixedError('lead_running');
  }
  if (begun === 'limit') {
    if (!cap) log.warn({ event: 'lead_limit', fire: id, track, max_live: leads.max_live });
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
                      proposal: string | null = null, cap?: RunCap): Fire {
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
const stopLine = (id: string) => new RegExp(`^stopped at · fire ${id}(?: ·(.*))?$`, 'm');

// Keep only a short decision code. A lead's explanation stays on the issue or in its result.
function decisionCode(stopped = ''): string | null {
  const text = stopped.trim().toLowerCase();
  const code = /^([a-z][a-z0-9_]{0,63})(?:$|:|\s+#\d+\b)/.exec(text)?.[1];
  if (code && /^(?:(?:needs?|awaiting|requires?)_)?(?:operator_)?decision(?:_|$)/.test(code)) return code;
  return /\b(?:needs?|requires?|awaiting|waiting for) (?:an? |the )?(?:operator['’]s |operator )?decision\b/.test(text)
    || /\boperator decision (?:needed|required)\b/.test(text) ? 'needs_decision' : null;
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
      const item = run.item === null ? 'unknown' : `#${run.item}`;
      const info = { fire: run.fire_id, track, item, reason };
      const repeat = seen.has(reason);
      if (!repeat) {
        const issue = `https://github.com/${target.repo}/issues/${target.number}`;
        try {
          await post(`Track ${track} ${twice ? 'failed twice' : 'stopped'} on item ${item} (${reason}). ${issue}`);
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
      if (now - run.fired_at > runWindow(leads)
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
  const tracks: { track: string; live: boolean; open_items: number | null; newest_item_at: string | null }[] = [];
  for (const target of leads.tracks) {
    let items: ItemSummary | null = null;
    try {
      const result = await openItems(target, AbortSignal.timeout(30_000));
      items = typeof result === 'number' ? { open_items: result, newest_item_at: null } : result;
    } catch (error) {
      ok = false;
      log.warn({ event: 'lead_items_unread', track: trackKey(target), ...failure(error) });
    }
    tracks.push({ track: trackKey(target), live: held.has(trackKey(target)),
      open_items: items?.open_items ?? null, newest_item_at: items?.newest_item_at ?? null });
  }
  if (proposals) {
    // Report exhaustion for every completed start, even one whose track a later approval has since replaced.
    for (const grant of proposals.doneStarts()) {
      const action = parse(grant.content);
      if (action.kind !== 'lead_start') continue;
      const target = leads.tracks.find((listed) => trackKey(listed) === trackKey(action));
      if (target?.runner !== 'api') continue;
      const runs = action.runs ?? 1;
      const next = continuation(fires.ofProposal(grant.id), runs, runWindow(leads), now);
      if (next?.kind === 'exhausted') fires.markRetriesExhausted(next.last.fire_id);
    }
    for (const row of tracks) {
      const continued = proceed(leads, fires, proposals, row.track, now, !row.live && !!row.open_items);
      if (continued === 'started') row.live = true;
      if (continued === 'failed') ok = false;
    }
  }
  fires.reportRetries();
  log.info({ event: 'lead_tracks', tracks, idle: tracks.filter((row) => !row.live && !!row.open_items).length });
  return ok;
}

// How long an ended api run may wait for the host to report its outcome.
const OUTCOME_WAIT_MS = 90 * 60_000;
// The host's outcome may carry its run's plan (krepis lead_run: MAX_OUTCOME, about 575 KiB). The one free-text field
// read from it, the URL, keeps the 4 KB bound the whole file used to have.
const OUTCOME_MAX_BYTES = 1 << 20;
const OutcomeFile = z.union([
  z.object({ fire: z.string(), outcome: z.literal('applied') }),
  z.object({ fire: z.string(), outcome: z.literal('planned') }),
  z.object({ fire: z.string(), outcome: z.literal('opened'), url: z.string().refine((url) => Buffer.byteLength(url) <= 4096).pipe(z.url()).nullish() }),
  z.object({ fire: z.string(), outcome: z.literal('failed'), reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }),
]);

// Settles each ended run of an approved start from the host's `outcome-<fire>.json`: the plan it applied, or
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
      if (!seen.isFile() || seen.size > OUTCOME_MAX_BYTES) throw new FixedError('lead_outcome_refused');
      const buffer = Buffer.alloc(OUTCOME_MAX_BYTES + 1);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      if (size > OUTCOME_MAX_BYTES) throw new FixedError('lead_outcome_refused');
      text = buffer.subarray(0, size).toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Fails the run once, so one bad file is one alert, not one every five minutes.
        const code = error instanceof FixedError ? error.message : 'lead_outcome_unread';
        if (fires.failOutcome(run.fire_id, code, now)) {
          ok = false;
          log.warn({ event: 'lead_outcome_unread', ...fields(run), ...failure(error) });
        }
        continue;
      }
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    if (text === undefined) {
      if (now - (run.ended_at ?? run.fired_at) > OUTCOME_WAIT_MS && fires.failOutcome(run.fire_id, 'lead_outcome_missing', now)) {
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
      if (fires.setOutcome(run.fire_id, parsed.data.outcome)) log.info({ event: `lead_${parsed.data.outcome}`, ...fields(run) });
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

// Continues the latest standing start, retrying only router failures. Exhaustion is reported even when there are
// no open items or no spare lease. A waiting track records no refusal every five minutes.
function proceed(leads: Leads, fires: Fires, proposals: Proposals, track: string, now: number, canStart: boolean):
  'started' | 'none' | 'failed' {
  const target = leads.tracks.find((listed) => trackKey(listed) === track);
  if (target?.runner !== 'api') return 'none';
  const grant = proposals.latestStart(track);
  if (!grant) return 'none';
  const action = parse(grant.content);
  const runs = action.kind === 'lead_start' ? action.runs ?? 1 : 1;
  const within_ms = runWindow(leads);
  const next = continuation(fires.ofProposal(grant.id), runs, within_ms, now);
  if (!next) return 'none';
  if (next.kind === 'exhausted') return 'none';
  if (!canStart) return 'none';
  try {
    const run = queue(leads, fires, target, now, grant.id, { runs, within_ms, after: next.last.fire_id });
    if (next.kind === 'next') {
      log.info({ event: 'lead_continued', proposal: grant.id, ...fields(run), run: next.number, runs });
    }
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

const SubIssues = z.array(z.discriminatedUnion('state', [
  z.object({ state: z.literal('open'), updated_at: z.iso.datetime({ offset: true }) }),
  z.object({ state: z.literal('closed') }),
]));

// Count and date the same set of open sub-issues, across all pages.
export function openItems(token: () => Promise<string>): OpenItems {
  return async (track, signal) => {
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
        if (row.state === 'closed') continue;
        count++;
        if (newest === null || Date.parse(row.updated_at) > Date.parse(newest)) newest = row.updated_at;
      }
      if (rows.data.length < 100) return { open_items: count, newest_item_at: newest };
    }
    throw new FixedError('github_unconfirmed');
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
