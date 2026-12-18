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

const staleClaimMs = 3_600_000;

export type Claim = { op: string; created_at: number; attempts: number };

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
        CREATE TABLE IF NOT EXISTS filings (
          key TEXT PRIMARY KEY, op TEXT NOT NULL, status TEXT NOT NULL,
          created_at INTEGER NOT NULL, claimed_at INTEGER NOT NULL, attempts INTEGER NOT NULL
        ) STRICT;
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

  // One write per repository and normalized title at a time, across processes. A new claim gets a fresh
  // operation id. An uncertain write, or a claim left by a crash (older than any turn deadline), is taken over
  // with its operation id kept, so the next attempt can find what the earlier one wrote.
  claimFiling(key: string): Claim | undefined {
    const now = Date.now();
    return this.db.prepare(`INSERT INTO filings VALUES (?, ?, 'pending', ?, ?, 1) ON CONFLICT (key) DO UPDATE
      SET status = 'pending', claimed_at = excluded.claimed_at, attempts = attempts + 1
      WHERE filings.status = 'uncertain' OR filings.claimed_at < ? RETURNING op, created_at, attempts`)
      .get(key, randomUUID(), now, now, now - staleClaimMs) as Claim | undefined;
  }

  // A settled write frees its key. An uncertain one holds it until the next ask reconciles it.
  settleFiling(key: string, uncertain: boolean): void {
    if (uncertain) this.db.prepare("UPDATE filings SET status = 'uncertain' WHERE key = ?").run(key);
    else this.db.prepare('DELETE FROM filings WHERE key = ?').run(key);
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
