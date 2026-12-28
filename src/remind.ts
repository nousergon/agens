import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import type { Toolbox } from './bash.js';
import { REPLY_DEADLINE_S } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { log } from './runtime.js';
import type { Runtime } from './runtime.js';

// Follow-ups the agent promised in a conversation. The model stores one with the `remind` tool; the serving process
// answers it in the same thread when it is due, through the lifecycle of a person's message. Slack's own scheduled
// messages were rejected: they send a text written now, and a follow-up needs the state at its time.

type Limits = NonNullable<Config['reminders']>;
type Reminder = { id: string; user: string; channel: string; thread: string; note: string; due_at: number; set_at: number; leased_until: number };

// So an agent that was down for long doesn't start every overdue follow-up at once.
const SLOTS = 5;
// Beyond the reply's own deadline: the time to send its notice.
const LEASE_SLACK_MS = 120_000;
const instant = z.iso.datetime({ offset: true });
const iso = (ms: number) => new Date(ms).toISOString();

export class Reminders {
  private readonly db: DatabaseSync;
  // Follow-ups this process is answering now.
  busy = 0;

  constructor(path: string, private readonly limits: Limits) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY, user TEXT NOT NULL, channel TEXT NOT NULL, thread TEXT NOT NULL, note TEXT NOT NULL,
        due_at REAL NOT NULL, set_at REAL NOT NULL, leased_until REAL NOT NULL DEFAULT 0
      ) STRICT;
    `);
  }

  // The thread of the conversation that calls the tool: a person's request still being answered, or a follow-up.
  private place(eventId: string): { channel: string; thread: string } {
    const row = this.db.prepare(`SELECT channel, thread FROM pending WHERE event_id = ?
      UNION ALL SELECT channel, thread FROM reminders WHERE 'reminder:' || id = ?`).get(eventId, eventId);
    if (!row) throw new FixedError('reminder_unknown');
    return row as { channel: string; thread: string };
  }

  add(eventId: string, user: string, at: string, note: string, now: number): { id: string; at: string } {
    if (!instant.safeParse(at).success) throw new FixedError('reminder_time_invalid');
    const due = Date.parse(at);
    if (due <= now) throw new FixedError('reminder_time_past');
    if (due > now + this.limits.max_days * 86_400_000) throw new FixedError('reminder_too_far');
    const { channel, thread } = this.place(eventId);
    const id = randomBytes(6).toString('hex');
    const stored = this.db.prepare(`INSERT INTO reminders (id, user, channel, thread, note, due_at, set_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM reminders) < ?`)
      .run(id, user, channel, thread, note, due, now, this.limits.max_open);
    if (stored.changes !== 1) throw new FixedError('reminder_limit');
    return { id, at: iso(due) };
  }

  // Only the conversation's own thread, so one person's conversation never shows or ends another's follow-up.
  // One whose lease has run out, after a crash, counts as open again.
  open(eventId: string, now: number): { id: string; at: string; note: string }[] {
    const { channel, thread } = this.place(eventId);
    return (this.db.prepare('SELECT * FROM reminders WHERE channel = ? AND thread = ? AND leased_until <= ? ORDER BY due_at')
      .all(channel, thread, now) as Reminder[]).map(({ id, due_at, note }) => ({ id, at: iso(due_at), note }));
  }

  cancel(eventId: string, id: string, now: number): void {
    const { channel, thread } = this.place(eventId);
    // Both or neither: a process that is late but alive finds the cancel before its send, and a send that has started
    // can't be cancelled any more.
    this.db.exec('BEGIN IMMEDIATE');
    let gone: boolean;
    try {
      gone = this.db.prepare(`DELETE FROM reminders WHERE id = ?1 AND channel = ?2 AND thread = ?3 AND leased_until <= ?4
        AND NOT EXISTS (SELECT 1 FROM events WHERE event_id = 'reminder:' || ?1 AND status != 'unfinished')`)
        .run(id, channel, thread, now).changes === 1;
      if (gone) {
        this.db.prepare(`INSERT INTO events (event_id, kind, status) VALUES ('reminder:' || ?, 'reminder', 'cancelled')
          ON CONFLICT (event_id) DO UPDATE SET status = 'cancelled'`).run(id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (!gone) throw new FixedError('reminder_unknown');
  }

  // Leases the first one due to this caller. One statement, so two processes never take the same row. A lease outlives
  // the run it covers; should a process be held up for longer than that, `beginSend` still lets only one send.
  take(now: number, lease: number): Reminder | undefined {
    return this.db.prepare(`UPDATE reminders SET leased_until = ? WHERE id IN (
      SELECT id FROM reminders WHERE due_at <= ? AND leased_until <= ? ORDER BY due_at LIMIT 1) RETURNING *`)
      .get(now + lease, now, now) as Reminder | undefined;
  }

  // Answered, or never to be sent again: gone. Stopped before its send: due at once for the next process, unless this
  // lease has run out and another process holds the row.
  settle(row: Reminder, done: boolean): void {
    if (done) this.db.prepare('DELETE FROM reminders WHERE id = ?').run(row.id);
    else this.db.prepare('UPDATE reminders SET leased_until = 0 WHERE id = ? AND leased_until = ?').run(row.id, row.leased_until);
  }

  close(): void {
    this.db.close();
  }
}

// The serving agent's tools plus `remind`. Jobs, scripts and lead runs keep the plain toolbox.
export function withReminders(toolbox: Toolbox, reminders: Reminders, clock = () => Date.now()): Toolbox {
  const act = (eventId: string, user: string, { at, note, cancel }: { at?: string | undefined; note?: string | undefined; cancel?: string | undefined }) => {
    if (cancel !== undefined) {
      reminders.cancel(eventId, cancel, clock());
      log.info({ event: 'reminder_cancelled', event_id: eventId, reminder: cancel });
      return { cancelled: cancel };
    }
    if (at === undefined && note === undefined) return { open: reminders.open(eventId, clock()) };
    if (at === undefined) throw new FixedError('reminder_time_invalid');
    if (!note?.trim()) throw new FixedError('reminder_note_missing');
    const added = reminders.add(eventId, user, at, note, clock());
    log.info({ event: 'reminder_set', event_id: eventId, reminder: added.id, due: added.at });
    return added;
  };
  const remind = (eventId: string, user: string): ToolSet => ({
    remind: tool({
      description: 'Keep a promise to come back to this thread. {at, note}: at that time you get the note and the '
        + 'thread again and your answer is posted here; `at` is ISO 8601 with a UTC offset. {cancel: id} drops one. {} lists the open ones.',
      inputSchema: z.object({ at: z.string().optional(), note: z.string().max(2000).optional(), cancel: z.string().optional() }),
      execute: (input) => {
        try {
          return act(eventId, user, input);
        } catch (error) {
          const { error: code } = failure(error);
          log.warn({ event: 'reminder_refused', event_id: eventId, error: code });
          return { error: code, now: iso(clock()) };
        }
      },
    }),
  });
  return { ...toolbox, tools: (eventId, user) => ({ ...toolbox.tools(eventId, user),
    ...eventId === undefined || user === undefined ? {} : remind(eventId, user) }) };
}

// One pass, at start and every minute: answers every follow-up that is due, at most SLOTS at a time. A pass that starts
// while an earlier one still answers only fills the free slots, so one slow answer never holds back the others.
export async function keepPromises(config: Config, reminders: Reminders, runtime: Runtime, clock = () => Date.now()): Promise<void> {
  const deadline = (config.reply_deadline_s ?? REPLY_DEADLINE_S) * 1000;
  // False once nothing is due or this process stops.
  const next = async (): Promise<boolean> => {
    const now = clock();
    const row = reminders.take(now, deadline + LEASE_SLACK_MS);
    if (!row) return false;
    // Whoever may no longer ask gets no follow-up either: the settings may have changed since the promise.
    if (!config.users.includes(row.user) || !(row.channel.startsWith('D') || config.channels.includes(row.channel))) {
      log.warn({ event: 'reminder_dropped', reminder: row.id });
      reminders.settle(row, true);
      return true;
    }
    let over = true;
    await runtime.follow({
      event_id: `reminder:${row.id}`, kind: 'reminder', channel: row.channel, thread: row.thread, threaded: true, user: row.user,
      // Thread history reads up to this moment.
      ts: (now / 1000).toFixed(6),
      text: `[Program note, not the person's words. At ${iso(row.set_at)} you promised a follow-up in this thread for `
        + `${iso(row.due_at)}. It is now ${iso(now)}. Do what your note says and answer the person.]\n\n${row.note}`,
    }, AbortSignal.timeout(deadline), (done) => { over = done; reminders.settle(row, done); });
    return over;
  };
  await Promise.all(Array.from({ length: SLOTS - reminders.busy }, async () => {
    reminders.busy += 1;
    for (let more = true; more;) {
      more = await next().catch((error: unknown) => {
        log.error({ event: 'reminder_failed', ...failure(error) });
        return false;
      });
    }
    reminders.busy -= 1;
  }));
}
