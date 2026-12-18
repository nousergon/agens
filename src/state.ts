import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import type { Event, Kind } from './events.js';

export type Status = 'delivered' | 'failed' | 'cancelled' | 'delivery_unknown' | 'unfinished';
export type Result = {
  event_id: string;
  kind: Kind;
  status: Status;
  reply: string | null;
  seconds: number | null;
  served: string | null;
  error: string | null;
};

export type Claim = { op: string; created_at: number; mine: boolean };

export class State {
  private readonly db: DatabaseSync;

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
        CREATE TABLE IF NOT EXISTS filings (key TEXT PRIMARY KEY, op TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
      `);
      const identity = JSON.stringify([config.workspace, config.app]);
      this.db.prepare('INSERT OR IGNORE INTO identity VALUES (1, ?)').run(identity);
      if (this.db.prepare('SELECT value FROM identity WHERE singleton = 1').get()?.value !== identity) {
        throw new Error('state_identity_mismatch');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  claim(event: Event): boolean {
    const inserted = this.db.prepare(
      "INSERT INTO events (event_id, kind, status) VALUES (?, ?, 'unfinished') ON CONFLICT DO NOTHING",
    ).run(event.event_id, event.kind);
    return inserted.changes === 1;
  }

  // One write per repository and normalized title, across processes. A new claim gets an operation id and is
  // `mine`. An existing claim is returned as found, never taken over: only its marker or an operator clears it.
  claimFiling(key: string, insert: boolean): Claim | undefined {
    const row = insert ? this.db.prepare('INSERT INTO filings VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING op, created_at')
      .get(key, randomUUID(), Date.now()) : undefined;
    if (row) return { ...(row as Omit<Claim, 'mine'>), mine: true };
    const held = this.db.prepare('SELECT op, created_at FROM filings WHERE key = ?').get(key);
    if (held) return { ...(held as Omit<Claim, 'mine'>), mine: false };
  }

  // Release only the claim this operation holds; a stale operation id changes nothing.
  releaseFiling(key: string, op: string): void {
    this.db.prepare('DELETE FROM filings WHERE key = ? AND op = ?').run(key, op);
  }

  // The operator's resolution of an unknown outcome, after checking GitHub.
  clearFiling(key: string): boolean {
    return this.db.prepare('DELETE FROM filings WHERE key = ?').run(key).changes === 1;
  }

  save(result: Result): void {
    this.db.prepare('UPDATE events SET status = ?, reply = ?, seconds = ?, served = ?, error = ? WHERE event_id = ?')
      .run(result.status, result.reply, result.seconds, result.served, result.error, result.event_id);
  }

  result(eventId: string): Result | undefined {
    return this.db.prepare('SELECT * FROM events WHERE event_id = ?').get(eventId) as Result | undefined;
  }

  close(): void {
    this.db.close();
  }
}
