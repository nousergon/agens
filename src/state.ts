import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
import { log } from './runtime.js';
import type { Kind } from './events.js';

type Status = 'delivered' | 'failed' | 'cancelled' | 'delivery_unknown' | 'unfinished';
export type Result = {
  event_id: string;
  kind: Kind | 'job';
  status: Status;
  reply: string | null;
  seconds: number | null;
  served: string | null;
  error: string | null;
};

// A scheduled post that waits until the operator is back.
export type HeldPost = { id: number; job: string; channel: string; text: string; held_at: number };

export type Pick = { model: string; picked_by: string; picked_at: string };

export class State {
  private readonly db: DatabaseSync;
  private readonly active = new Set<string>();

  constructor(config: Config) {
    if (config.state_path !== ':memory:') mkdirSync(dirname(config.state_path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(config.state_path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT);
        CREATE TABLE IF NOT EXISTS events (
          event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
          reply TEXT, seconds REAL, served TEXT, error TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS pending (
          event_id TEXT PRIMARY KEY, channel TEXT NOT NULL, thread TEXT NOT NULL, held_at REAL NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS held_posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL, channel TEXT NOT NULL, text TEXT NOT NULL,
          held_at REAL NOT NULL, status TEXT NOT NULL DEFAULT 'waiting'
        ) STRICT;
        CREATE TABLE IF NOT EXISTS model_pick (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          model TEXT NOT NULL, picked_by TEXT NOT NULL, picked_at TEXT NOT NULL
        ) STRICT;
      `);
      const identity = JSON.stringify([config.workspace, config.app]);
      this.db.prepare('INSERT OR IGNORE INTO identity VALUES (1, ?)').run(identity);
      if (this.db.prepare('SELECT value FROM identity WHERE singleton = 1').get()?.value !== identity) {
        throw new FixedError('state_identity_mismatch');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  // A job run that failed before any send is claimed again, so a retry with the same run id can
  // still post; 'failed' is only ever written before delivery starts. A reminder its process left before any send is
  // claimed again too: its lease lets one process at a time try. Events are never retaken.
  claim(record: { event_id: string; kind: Result['kind'] }): boolean {
    const inserted = this.db.prepare(`INSERT INTO events (event_id, kind, status) VALUES (?, ?, 'unfinished')
      ON CONFLICT (event_id) DO UPDATE SET status = 'unfinished', reply = NULL, seconds = NULL, served = NULL, error = NULL
      WHERE (events.kind = 'job' AND events.status = 'failed') OR (events.kind = 'reminder' AND events.status = 'unfinished')`,
    ).run(record.event_id, record.kind);
    if (inserted.changes !== 1) return false;
    this.active.add(record.event_id);
    return true;
  }

  // A reminder's unfinished end never covers what the process that took it over has recorded.
  save(result: Result): void {
    this.db.prepare(`UPDATE events SET status = ?1, reply = ?2, seconds = ?3, served = ?4, error = ?5
      WHERE event_id = ?6 AND (?1 != 'unfinished' OR kind != 'reminder' OR status = 'unfinished')`)
      .run(result.status, result.reply, result.seconds, result.served, result.error, result.event_id);
  }

  // The one step before any send, in one statement: of two processes that work on the same event only the first may
  // send, and none after a cancel. A crash after it leaves the delivery unknown, never repeated.
  beginSend(result: Result): boolean {
    return this.db.prepare(`UPDATE events SET status = 'delivery_unknown', reply = ?, served = ?, error = 'send_pending'
      WHERE event_id = ? AND status = 'unfinished'`).run(result.reply, result.served, result.event_id).changes === 1;
  }

  result(eventId: string): Result | undefined {
    return this.db.prepare('SELECT * FROM events WHERE event_id = ?').get(eventId) as Result | undefined;
  }

  // A reply that will never reach the user: refused, undelivered, abandoned at its deadline, or
  // left unfinished by a process that stopped. Only events this process is working on are in flight.
  // Scheduled jobs run in their own process, whose exit status is their signal; counted here, a
  // job still running would read as failed.
  outcomes(): { delivered: number; failed: number } {
    return this.db.prepare(`SELECT
      COUNT(*) FILTER (WHERE status = 'delivered') AS delivered,
      COUNT(*) FILTER (WHERE status = 'failed' OR (status IN ('delivery_unknown', 'unfinished')
        AND event_id NOT IN (SELECT value FROM json_each(?))))
        + (SELECT COUNT(*) FROM held_posts WHERE status = 'unknown') AS failed
      FROM events WHERE kind != 'job'`).get(JSON.stringify([...this.active])) as { delivered: number; failed: number };
  }

  getPick(listed: readonly string[] | null = null): Pick | null {
    const pick = this.db.prepare('SELECT model, picked_by, picked_at FROM model_pick').get() as Pick | undefined;
    if (!pick || listed === null || listed.includes(pick.model)) return pick ?? null;
    if (this.db.prepare('DELETE FROM model_pick WHERE model = ?').run(pick.model).changes) {
      log.warn({ event: 'model_pick_cleared', model: pick.model });
    }
    return null;
  }

  setPick(model: string, by: string, at: string): void {
    this.db.prepare('INSERT OR REPLACE INTO model_pick VALUES (1, ?, ?, ?)').run(model, by, at);
  }

  // A request a person was told is being worked on, until its result or a plain failure notice reaches them. A row
  // left by a process that stopped without sending either is answered by the next process at its start.
  hold(eventId: string, channel: string, thread: string, now = Date.now()): void {
    this.db.prepare('INSERT OR IGNORE INTO pending VALUES (?, ?, ?, ?)').run(eventId, channel, thread, now);
  }

  release(eventId: string): void {
    this.db.prepare('DELETE FROM pending WHERE event_id = ?').run(eventId);
  }

  // Held requests no running handler of this process owns, with the recorded outcome of each.
  orphans(): { event_id: string; channel: string; thread: string; held_at: number; status: string | null }[] {
    return this.db.prepare(`SELECT p.event_id, p.channel, p.thread, p.held_at, e.status FROM pending p
      LEFT JOIN events e ON e.event_id = p.event_id
      WHERE p.event_id NOT IN (SELECT value FROM json_each(?)) ORDER BY p.held_at`)
      .all(JSON.stringify([...this.active])) as
      { event_id: string; channel: string; thread: string; held_at: number; status: string | null }[];
  }

  // The parts of one post, all or none.
  holdPost(job: string, channel: string, parts: readonly string[], now = Date.now()): void {
    this.db.prepare('INSERT INTO held_posts (job, channel, text, held_at) SELECT ?, ?, value, ? FROM json_each(?) ORDER BY key')
      .run(job, channel, now, JSON.stringify(parts));
  }

  heldPosts(): HeldPost[] {
    return this.db.prepare(`SELECT id, job, channel, text, held_at FROM held_posts WHERE status = 'waiting' ORDER BY id`)
      .all() as HeldPost[];
  }

  // Marks one message's posts before its send, all or none, so no post is ever sent by two passes or two processes.
  takeHeld(ids: readonly number[]): boolean {
    return this.db.prepare(`UPDATE held_posts SET status = 'sending' WHERE id IN (SELECT value FROM json_each(?1))
      AND NOT EXISTS (SELECT 1 FROM json_each(?1) AS wanted LEFT JOIN held_posts AS held
        ON held.id = wanted.value AND held.status = 'waiting' WHERE held.id IS NULL)`)
      .run(JSON.stringify(ids)).changes === ids.length;
  }

  // Sent: gone. Unknown: never sent again, counted as failed, and its text is dropped.
  settleHeld(ids: readonly number[], outcome: 'sent' | 'waiting' | 'unknown'): void {
    const sql = { sent: 'DELETE FROM held_posts', waiting: "UPDATE held_posts SET status = 'waiting'",
      unknown: "UPDATE held_posts SET status = 'unknown', text = ''" }[outcome];
    this.db.prepare(`${sql} WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(ids));
  }

  // At the start of serving: a send the last process began and never finished may have arrived.
  abandonHeld(): number {
    return Number(this.db.prepare("UPDATE held_posts SET status = 'unknown', text = '' WHERE status = 'sending'").run().changes);
  }

  done(eventId: string): void {
    this.active.delete(eventId);
  }

  close(): void {
    this.db.close();
  }
}
