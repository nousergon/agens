import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
import { log } from './runtime.js';
import type { Kind } from './events.js';
import type { Skipped } from './router.js';

type Status = 'delivered' | 'failed' | 'cancelled' | 'delivery_unknown' | 'unfinished';
export type Result = {
  event_id: string;
  kind: Kind | 'job';
  status: Status;
  reply: string | null;
  seconds: number | null;
  served: string | null;
  error: string | null;
  skipped?: Skipped[];
};

export type Pick = { model: string; picked_by: string; picked_at: string };
export type LeadModels = { models: string[]; set_by: string; set_at: string; reason: string };
export type StoredLeadModels = LeadModels & { track: string };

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
          reply TEXT, seconds REAL, served TEXT, error TEXT, skipped TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS pending (
          event_id TEXT PRIMARY KEY, channel TEXT NOT NULL, thread TEXT NOT NULL, held_at REAL NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS model_pick (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          model TEXT NOT NULL, picked_by TEXT NOT NULL, picked_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS lead_models (
          track TEXT PRIMARY KEY, models TEXT NOT NULL, set_by TEXT NOT NULL,
          set_at TEXT NOT NULL, reason TEXT NOT NULL
        ) STRICT;
      `);
      const columns = this.db.prepare('PRAGMA table_info(events)').all() as { name: string }[];
      if (!columns.some((column) => column.name === 'skipped')) {
        try {
          this.db.exec('ALTER TABLE events ADD COLUMN skipped TEXT');
        } catch (error) {
          if (!String(error).includes('duplicate column')) throw error;
        }
      }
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
      ON CONFLICT (event_id) DO UPDATE SET status = 'unfinished', reply = NULL, seconds = NULL, served = NULL,
        error = NULL, skipped = NULL
      WHERE events.kind = 'job' AND events.status = 'failed'`,
    ).run(record.event_id, record.kind);
    if (inserted.changes !== 1) return false;
    this.active.add(record.event_id);
    return true;
  }

  save(result: Result): void {
    this.db.prepare('UPDATE events SET status = ?, reply = ?, seconds = ?, served = ?, error = ?, skipped = ? WHERE event_id = ?')
      .run(result.status, result.reply, result.seconds, result.served, result.error,
        result.skipped?.length ? JSON.stringify(result.skipped) : null, result.event_id);
  }

  result(eventId: string): Result | undefined {
    const row = this.db.prepare(`SELECT event_id, kind, status, reply, seconds, served, error, skipped
      FROM events WHERE event_id = ?`).get(eventId) as
      (Omit<Result, 'skipped'> & { skipped: string | null }) | undefined;
    if (!row) return undefined;
    const { skipped, ...rest } = row;
    if (!skipped) return rest;
    try {
      const parsed: unknown = JSON.parse(skipped);
      if (Array.isArray(parsed)) return { ...rest, skipped: parsed as Skipped[] };
    } catch {
      // A corrupt list adds no facts to the record.
    }
    return rest;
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

  getLeadModels(track: string): LeadModels | null;
  getLeadModels(): StoredLeadModels[];
  getLeadModels(track?: string): LeadModels | StoredLeadModels[] | null {
    if (track === undefined) {
      return (this.db.prepare('SELECT track, models, set_by, set_at, reason FROM lead_models ORDER BY track')
        .all() as { track: string; models: string; set_by: string; set_at: string; reason: string }[])
        .flatMap((row) => {
          try {
            const models: unknown = JSON.parse(row.models);
            return Array.isArray(models) && models.every((model) => typeof model === 'string')
              ? [{ ...row, models: models as string[] }] : [];
          } catch {
            return [];
          }
        });
    }
    const row = this.db.prepare('SELECT models, set_by, set_at, reason FROM lead_models WHERE track = ?')
      .get(track) as { models: string; set_by: string; set_at: string; reason: string } | undefined;
    if (!row) return null;
    try {
      const models: unknown = JSON.parse(row.models);
      if (Array.isArray(models) && models.every((model) => typeof model === 'string')) {
        return { ...row, models: models as string[] };
      }
    } catch {
      // A corrupt row is treated as no override.
    }
    return null;
  }

  getLeadModel(track: string): LeadModels | null;
  getLeadModel(): StoredLeadModels[];
  getLeadModel(track?: string): LeadModels | StoredLeadModels[] | null {
    return track === undefined ? this.getLeadModels() : this.getLeadModels(track);
  }

  leadModels(track: string): LeadModels | null;
  leadModels(): StoredLeadModels[];
  leadModels(track?: string): LeadModels | StoredLeadModels[] | null {
    return track === undefined ? this.getLeadModels() : this.getLeadModels(track);
  }

  allLeadModels(): StoredLeadModels[] {
    return this.getLeadModels();
  }

  setLeadModels(track: string, models: readonly string[], by: string, at: string, reason?: string): void;
  setLeadModels(row: { track: string; models: readonly string[]; set_by?: string; set_at?: string; reason?: string }): void;
  setLeadModels(first: string | { track: string; models: readonly string[]; set_by?: string; set_at?: string; reason?: string },
                 second?: unknown, third?: string, fourth?: string, fifth?: string): void {
    if (typeof first === 'string') {
      const row = typeof second === 'object' && second !== null && !Array.isArray(second)
        ? second as { models?: readonly string[]; set_by?: string; set_at?: string; reason?: string } : undefined;
      const models = Array.isArray(second) ? second as readonly string[] : row?.models ?? [];
      const by = row?.set_by ?? third ?? '';
      const at = row?.set_at ?? fourth ?? '';
      const reason = row?.reason ?? fifth ?? '';
      this.db.prepare(`INSERT INTO lead_models (track, models, set_by, set_at, reason) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(track) DO UPDATE SET models = excluded.models, set_by = excluded.set_by,
          set_at = excluded.set_at, reason = excluded.reason`)
        .run(first, JSON.stringify(models), by, at, reason);
      return;
    }
    const row = first;
    const by = row.set_by ?? (typeof second === 'string' ? second : '');
    const at = row.set_at ?? third ?? '';
    const reason = row.reason ?? fourth ?? '';
    this.db.prepare(`INSERT INTO lead_models (track, models, set_by, set_at, reason) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(track) DO UPDATE SET models = excluded.models, set_by = excluded.set_by,
        set_at = excluded.set_at, reason = excluded.reason`)
      .run(row.track, JSON.stringify(row.models), by, at, reason);
  }

  setLeadModel(track: string, models: readonly string[], by: string, at: string, reason?: string): void;
  setLeadModel(row: { track: string; models: readonly string[]; set_by?: string; set_at?: string; reason?: string }): void;
  setLeadModel(first: string | { track: string; models: readonly string[]; set_by?: string; set_at?: string; reason?: string },
               second?: unknown, third?: string, fourth?: string, fifth?: string): void {
    if (typeof first === 'string') {
      if (typeof second === 'object' && second !== null && !Array.isArray(second)) {
        const row = second as { models?: readonly string[]; set_by?: string; set_at?: string; reason?: string };
        this.setLeadModels({ ...row, track: first, models: row.models ?? [] });
      } else this.setLeadModels(first, second as readonly string[] | undefined ?? [], third ?? '', fourth ?? '', fifth ?? '');
      return;
    }
    this.setLeadModels(first);
  }

  clearLeadModels(track?: string): boolean {
    const result = track === undefined
      ? this.db.prepare('DELETE FROM lead_models').run()
      : this.db.prepare('DELETE FROM lead_models WHERE track = ?').run(track);
    return result.changes > 0;
  }

  clearLeadModel(track?: string): boolean {
    return this.clearLeadModels(track);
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

  done(eventId: string): void {
    this.active.delete(eventId);
  }

  close(): void {
    this.db.close();
  }
}
