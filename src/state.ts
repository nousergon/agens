import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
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
          event_id TEXT PRIMARY KEY, channel TEXT NOT NULL, thread TEXT NOT NULL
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
  // still post; 'failed' is only ever written before delivery starts. Events are never retaken.
  claim(record: { event_id: string; kind: Result['kind'] }): boolean {
    const inserted = this.db.prepare(`INSERT INTO events (event_id, kind, status) VALUES (?, ?, 'unfinished')
      ON CONFLICT (event_id) DO UPDATE SET status = 'unfinished', reply = NULL, seconds = NULL, served = NULL, error = NULL
      WHERE events.kind = 'job' AND events.status = 'failed'`,
    ).run(record.event_id, record.kind);
    if (inserted.changes !== 1) return false;
    this.active.add(record.event_id);
    return true;
  }

  save(result: Result): void {
    this.db.prepare('UPDATE events SET status = ?, reply = ?, seconds = ?, served = ?, error = ? WHERE event_id = ?')
      .run(result.status, result.reply, result.seconds, result.served, result.error, result.event_id);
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
        AND event_id NOT IN (SELECT value FROM json_each(?)))) AS failed
      FROM events WHERE kind != 'job'`).get(JSON.stringify([...this.active])) as { delivered: number; failed: number };
  }

  getPick(): Pick | null {
    return (this.db.prepare('SELECT model, picked_by, picked_at FROM model_pick').get() as Pick | undefined) ?? null;
  }

  setPick(model: string, by: string, at: string): void {
    this.db.prepare('INSERT OR REPLACE INTO model_pick VALUES (1, ?, ?, ?)').run(model, by, at);
  }

  // A request a person was told is being worked on, until its result or a plain failure notice reaches them. A row
  // left by a process that stopped without sending either is answered by the next process at its start.
  hold(eventId: string, channel: string, thread: string): void {
    this.db.prepare('INSERT OR IGNORE INTO pending VALUES (?, ?, ?)').run(eventId, channel, thread);
  }

  release(eventId: string): void {
    this.db.prepare('DELETE FROM pending WHERE event_id = ?').run(eventId);
  }

  orphans(): { event_id: string; channel: string; thread: string }[] {
    return this.db.prepare('SELECT event_id, channel, thread FROM pending ORDER BY event_id').all() as
      { event_id: string; channel: string; thread: string }[];
  }

  done(eventId: string): void {
    this.active.delete(eventId);
  }

  close(): void {
    this.db.close();
  }
}
