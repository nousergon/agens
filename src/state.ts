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

export type Claim = { op: string; status: 'pending' | 'checking'; created_at: number };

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
          key TEXT PRIMARY KEY, op TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER NOT NULL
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

  // One write per repository and normalized title at a time, across processes. A fresh claim is 'pending' with a
  // new operation id. An uncertain write, or a claim older than any turn deadline (a crash), is taken over as
  // 'checking' with its operation id kept. An override takes over only such a claim and never inserts.
  claimFiling(key: string, override: boolean): Claim | undefined {
    const now = Date.now();
    const unresolved = "status = 'uncertain' OR claimed_at < ?";
    const statement = override
      ? `UPDATE filings SET status = 'checking', claimed_at = ? WHERE key = ? AND (${unresolved})`
      : `INSERT INTO filings VALUES (?, ?, 'pending', ?, ?) ON CONFLICT (key) DO UPDATE
         SET status = 'checking', claimed_at = excluded.claimed_at WHERE filings.${unresolved}`;
    const args = override ? [now, key] : [key, randomUUID(), now, now];
    return this.db.prepare(`${statement} RETURNING op, status, created_at`).get(...args, now - staleClaimMs) as
      Claim | undefined;
  }

  // An override files under a new operation id, recorded before the request so a crash leaves it findable.
  renewFiling(key: string): string {
    const op = randomUUID();
    this.db.prepare('UPDATE filings SET op = ?, created_at = ? WHERE key = ?').run(op, Date.now(), key);
    return op;
  }

  // A filed or definitely failed write frees its key. An unresolved one holds it until its marker is found.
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
