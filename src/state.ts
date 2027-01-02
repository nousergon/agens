import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { leadModelChain } from './config.js';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
import { log } from './runtime.js';
import type { Kind } from './events.js';

type Status = 'waiting' | 'delivered' | 'failed' | 'cancelled' | 'delivery_unknown' | 'unfinished';
export type Result = {
  event_id: string;
  kind: Kind | 'job';
  status: Status;
  reply: string | null;
  seconds: number | null;
  served: string | null;
  error: string | null;
};

export type Post = { channel: string; thread: string };

type Orphan = Post & { event_id: string; ts: string | null; answered: number | null; held_at: number; status: string | null };

export type Reminder = { id: number; event_id: string; channel: string; thread: string; user: string; note: string;
  set_at: number; due_at: number };

type LeadModel = { model: string; set_by: string; set_at: string; reason: string };

export type Pick = { model: string; picked_by: string; picked_at: string };

export const todoItem = z.string().regex(/^[\w.-]+#[1-9]\d*$/);
const todoState = z.strictObject({
  canvas: z.string(), generated: z.int(), last: z.int().optional(),
  // The page as it was last written. Empty while a write isn't confirmed.
  text: z.string(),
  // When each step that held up work, and was announced, was last in the file, by its page.
  told: z.record(z.url(), z.int()),
});
type TodoState = z.infer<typeof todoState>;
// One step under Now with its heading's ID in Slack, which ends when the page is rewritten.
const todoStep = z.strictObject({ page: z.string(), item: z.string(), heading: z.string(), section: z.string().nullable() });
export type TodoStep = z.infer<typeof todoStep>;
// The boxes of a step on one list. Its number stands there for exactly these words and is never used again. Each of `ticked` and `hand` is 0 without a tick, 1 with
// one whose question waits, and from then on the time of the question.
export type Tick = { number: number; list: string; words: string; ticked: number; hand: number; handed: number; pages: string };
/** What the agent is still to be asked about a tick: the step as it stood on the page. */
export type Question = { number: number; words: string; hand: number };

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
        CREATE TABLE IF NOT EXISTS model_waits (
          event_id TEXT PRIMARY KEY, model TEXT NOT NULL, error TEXT NOT NULL, notice TEXT,
          claimed_at INTEGER, UNIQUE(model, error)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS absences (user TEXT PRIMARY KEY, since INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS job_posts (
          event_id TEXT PRIMARY KEY REFERENCES events(event_id), channel TEXT NOT NULL, thread TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS pending (
          event_id TEXT PRIMARY KEY, channel TEXT NOT NULL, thread TEXT NOT NULL, held_at REAL NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS pending_reactions (
          event_id TEXT PRIMARY KEY REFERENCES pending(event_id) ON DELETE CASCADE,
          ts TEXT NOT NULL, answered INTEGER NOT NULL DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS reminders (
          id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, thread TEXT NOT NULL, user TEXT NOT NULL,
          note TEXT NOT NULL, set_at REAL NOT NULL, due_at REAL NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS lead_models (
          track TEXT PRIMARY KEY, models TEXT NOT NULL, set_by TEXT NOT NULL, set_at TEXT NOT NULL, reason TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS model_pick (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          model TEXT NOT NULL, picked_by TEXT NOT NULL, picked_at TEXT NOT NULL
        ) STRICT;
      `);
      if (config.todo) this.db.exec(`
        CREATE TABLE IF NOT EXISTS todo_list (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS todo_pass (channel TEXT PRIMARY KEY, at INTEGER NOT NULL, status TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS todo_steps (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), text TEXT NOT NULL, value TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS todo_ticks (number INTEGER PRIMARY KEY AUTOINCREMENT, list TEXT NOT NULL, words TEXT NOT NULL,
          ticked INTEGER NOT NULL DEFAULT 0, UNIQUE (list, words)) STRICT;
        CREATE TABLE IF NOT EXISTS todo_questions (number INTEGER PRIMARY KEY, list TEXT NOT NULL, words TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS todo_agents (page TEXT PRIMARY KEY, list TEXT NOT NULL, number INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS todo_thread (channel TEXT PRIMARY KEY, ts TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
      `);
      const identity = JSON.stringify([config.workspace, config.app]);
      this.db.prepare('INSERT OR IGNORE INTO identity VALUES (1, ?)').run(identity);
      if (this.db.prepare('SELECT value FROM identity WHERE singleton = 1').get()?.value !== identity) {
        throw new FixedError('state_identity_mismatch');
      }
      // The list of a release before 2027, also when it is there again after a rollback. The newest time of a file counts,
      // so that an older one stays refused. That release may have rewritten the page, so its text isn't confirmed.
      // One step, because a job may open this file at the same time.
      if (config.todo) this.db.exec('BEGIN IMMEDIATE');
      if (config.todo && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'todo'").get()) {
        const last = Number(this.db.prepare("SELECT max(json_extract(value, '$.generated')) AS at FROM todo").get()?.at ?? 0);
        const kept = this.todo();
        this.saveTodo({ canvas: '', told: {}, ...kept, text: '', generated: Math.max(last, kept?.generated ?? 0) });
        this.db.exec('DROP TABLE todo');
      }
      if (config.todo) {
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('todo_ticks') WHERE name = 'hand'").get()) {
          this.db.exec(`
            ALTER TABLE todo_ticks ADD COLUMN hand INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE todo_ticks ADD COLUMN handed INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE todo_ticks ADD COLUMN pages TEXT NOT NULL DEFAULT '[]';
            ALTER TABLE todo_questions ADD COLUMN hand INTEGER NOT NULL DEFAULT 0;
          `);
        }
        this.db.exec('COMMIT');
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  // One state for the one list, so that no other channel's memory of the canvas can be out of date.
  todo(): TodoState | undefined {
    const row = this.db.prepare('SELECT value FROM todo_list').get();
    return row && todoState.parse(JSON.parse(String(row.value)));
  }

  recordTodoPass(channel: string, at: number, status: 'running' | 'finished' | 'failed' | 'skipped'): void {
    this.db.prepare('INSERT OR REPLACE INTO todo_pass VALUES (?, ?, ?)').run(channel, at, status);
  }

  saveTodo(value: TodoState): void {
    this.db.prepare('INSERT OR REPLACE INTO todo_list VALUES (1, ?)').run(JSON.stringify(value));
  }

  /** Only for the page that was confirmed last, on this canvas: the steps are stored with the text that they belong to. */
  todoSteps(canvas: string): TodoStep[] {
    const found = this.db.prepare(`SELECT todo_steps.value FROM todo_steps, todo_list
      WHERE todo_list.value ->> 'canvas' = ? AND todo_list.value ->> 'text' = todo_steps.text`).get(canvas) as { value: string } | undefined;
    return found ? z.array(todoStep).parse(JSON.parse(found.value)) : [];
  }

  saveTodoSteps(text: string, steps: readonly TodoStep[]): void {
    this.db.prepare('INSERT OR REPLACE INTO todo_steps VALUES (1, ?, ?)').run(text, JSON.stringify(steps));
  }

  ticks(): Tick[] {
    return this.db.prepare('SELECT * FROM todo_ticks ORDER BY number').all() as Tick[];
  }

  /** Gives a step its number. A tick says that these words were followed, so other words are another step. */
  numberStep(list: string, words: string, pages: string[] = []): Tick {
    // An insert that meets the step itself would use up a number each time.
    const members = JSON.stringify(pages);
    const tick = (this.db.prepare('SELECT * FROM todo_ticks WHERE list = ? AND words = ?').get(list, words)
      ?? this.db.prepare('INSERT INTO todo_ticks (list, words, pages) VALUES (?, ?, ?) RETURNING *').get(list, words, members)) as Tick;
    // A step carried over from the previous release has no pages yet.
    if (members !== tick.pages) {
      this.db.prepare('UPDATE todo_ticks SET pages = ? WHERE number = ?').run(members, tick.number);
      tick.pages = members;
    }
    return tick;
  }

  /** Stores what the page shows. The question about a tick is its own from here on, so that the checkbox can go with its step. */
  saveTicks(list: string, ticks: readonly Tick[], agents = new Map<string, string>()): void {
    this.together(() => {
      this.db.prepare('DELETE FROM todo_questions WHERE list <> ?').run(list);
      this.db.prepare('DELETE FROM todo_agents WHERE list <> ? OR page NOT IN (SELECT value FROM json_each(?))')
        .run(list, JSON.stringify([...agents.keys()]));
      const requests = new Map<string, number>();
      const queue = this.db.prepare('INSERT OR REPLACE INTO todo_questions (number, list, words, hand) VALUES (?, ?, ?, ?)');
      for (const { number, list: source, words, ticked, hand, handed, pages } of ticks) {
        if (source.split('\n')[0] !== list) continue;
        this.db.prepare('UPDATE todo_ticks SET ticked = ?, hand = ? WHERE number = ?').run(ticked, hand, number);
        // Taking a tick back cannot recall a question that was already asked.
        // A retired step can still be read after a lost write reply, but its question belongs to the old step.
        if (source === list && (hand || handed)) {
          for (const page of JSON.parse(pages) as string[]) requests.set(page, number);
        }
        // A failure reported by the file stands even if an old copy of the page loses its tick.
        if (agents.size && this.db.prepare('SELECT 1 FROM todo_agents WHERE number = ?').get(number)) continue;
        if ((hand || ticked) === 1) queue.run(number, list, words, hand);
        else this.db.prepare('DELETE FROM todo_questions WHERE number = ?').run(number);
      }
      // Remember the transition and queue its question together, before the canvas write can lose its reply.
      for (const [page, words] of agents) {
        if (this.db.prepare('SELECT 1 FROM todo_agents WHERE page = ?').get(page)) continue;
        let number = requests.get(page);
        if (number === undefined) {
          // Keep the number of a matching step. A reported failure supersedes a pending Done for it.
          number = this.numberStep(list, words, [page]).number;
          this.dropTick(number);
          queue.run(number, list, words, 1);
        }
        this.db.prepare('INSERT INTO todo_agents VALUES (?, ?, ?)').run(page, list, number);
      }
    });
  }

  /** Ends the life of a checkbox: its step gets a new one when it is drawn again. Until a page without it is confirmed it is still read there. */
  retireTick(number: number): void {
    this.db.prepare("UPDATE todo_ticks SET list = list || char(10) || 'retired ' || number WHERE number = ? AND instr(list, char(10)) = 0").run(number);
  }

  dropTick(number: number): void {
    this.db.prepare('DELETE FROM todo_ticks WHERE number = ?').run(number);
  }

  questions(): Question[] {
    return this.db.prepare('SELECT number, words, hand FROM todo_questions ORDER BY number').all() as Question[];
  }

  /** Turns these questions into one follow-up. */
  askQuestions(questions: readonly Question[], ask: { channel: string; thread: string; user: string; note: string; now: number }): void {
    this.together(() => {
      for (const { number, hand } of questions) {
        this.db.prepare('DELETE FROM todo_questions WHERE number = ?').run(number);
        this.db.prepare(`UPDATE todo_ticks SET ticked = CASE WHEN ticked = 1 THEN ? ELSE ticked END,
          hand = CASE WHEN hand = 1 THEN ? ELSE hand END, handed = max(handed, ?) WHERE number = ?`)
          .run(ask.now, ask.now, hand, number);
      }
      this.db.prepare('INSERT INTO reminders (channel, thread, user, note, set_at, due_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(ask.channel, ask.thread, ask.user, ask.note, ask.now, ask.now);
    });
  }

  /** The channel's thread in which ticks are checked, unless it began before `since`. */
  tickThread(channel: string, since: number): string | undefined {
    return (this.db.prepare('SELECT ts FROM todo_thread WHERE channel = ? AND at >= ?').get(channel, since) as { ts: string } | undefined)?.ts;
  }

  saveTickThread(channel: string, ts: string, at: number): void {
    this.db.prepare('INSERT OR REPLACE INTO todo_thread VALUES (?, ?, ?)').run(channel, ts, at);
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

  // Commit the result together with its delivery thread or the first notice of a model wait.
  save(result: Result, post?: Post, wait?: { model: string; notice: string }): void {
    const update = this.db.prepare('UPDATE events SET status = ?, reply = ?, seconds = ?, served = ?, error = ? WHERE event_id = ?');
    const save = () => update.run(result.status, result.reply, result.seconds, result.served, result.error, result.event_id);
    if (!post && !wait) {
      save();
      return;
    }
    this.together(() => {
      save();
      if (wait) this.db.prepare(`INSERT INTO model_waits(event_id, model, error, notice) VALUES (?, ?, ?, ?)
        ON CONFLICT(model, error) DO NOTHING`).run(result.event_id, wait.model, result.error, wait.notice);
      if (post) this.db.prepare('INSERT INTO job_posts VALUES (?, ?, ?)').run(result.event_id, post.channel, post.thread);
    });
  }

  modelAnswered(model: string): void {
    this.db.prepare('DELETE FROM model_waits WHERE model = ?').run(model);
  }

  pendingNotices(): string[] {
    return this.db.prepare('SELECT event_id FROM model_waits WHERE notice IS NOT NULL ORDER BY rowid')
      .all().map((row) => row.event_id as string);
  }

  // A job, serve or a good answer may have taken the notice since the list was read.
  claimNotice(id: string, now: number): string | undefined {
    const row = this.db.prepare(`UPDATE model_waits SET claimed_at = ? WHERE event_id = ? AND notice IS NOT NULL
      AND (claimed_at IS NULL OR claimed_at < ?) RETURNING notice`).get(now, id, now - 60_000);
    return row?.notice as string | undefined;
  }

  finishNotice(id: string, now: number, sent: boolean): void {
    this.db.prepare(`UPDATE model_waits SET claimed_at = NULL, notice = CASE WHEN ? THEN NULL ELSE notice END
      WHERE event_id = ? AND claimed_at = ?`).run(Number(sent), id, now);
  }

  // An absence begins with the first look that finds the user away.
  away(user: string, now: number): void {
    this.db.prepare('INSERT OR IGNORE INTO absences (user, since) VALUES (?, ?)').run(user, now);
  }

  // Ends the user's absence and says when it began. Only one caller gets it.
  back(user: string): number | undefined {
    return (this.db.prepare('DELETE FROM absences WHERE user = ? RETURNING since').get(user) as { since: number } | undefined)?.since;
  }

  jobPost(eventId: string): Post | undefined {
    return this.db.prepare('SELECT channel, thread FROM job_posts WHERE event_id = ?').get(eventId) as Post | undefined;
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

  // Only serve checks the pick against the live Slack options. Lead runs read its last saved choice.
  agentModel(config: Config, pick = config.model_picker ? this.getPick() : null): string {
    return pick?.model ?? config.router.model;
  }

  leadModel(track: string): LeadModel | null {
    const row = this.db.prepare('SELECT models, set_by, set_at, reason FROM lead_models WHERE track = ?').get(track);
    if (!row) return null;
    let models: unknown;
    try {
      models = JSON.parse(String(row.models));
    } catch (error) {
      throw new FixedError('lead_models_invalid', error);
    }
    const parsed = leadModelChain.safeParse(models);
    // Stored IDs were already normalized and checked against the catalog when set; do not repair them on read.
    if (!parsed.success || !Array.isArray(models) || parsed.data.some((id, i) => id !== models[i])) {
      throw new FixedError('lead_models_invalid');
    }
    return { model: parsed.data[0]!, set_by: String(row.set_by), set_at: String(row.set_at), reason: String(row.reason) };
  }

  setLeadModel(track: string, settings: LeadModel): void {
    this.db.prepare('INSERT OR REPLACE INTO lead_models VALUES (?, ?, ?, ?, ?)')
      .run(track, JSON.stringify([settings.model]), settings.set_by, settings.set_at, settings.reason);
  }

  clearLeadModel(track: string): void {
    this.db.prepare('DELETE FROM lead_models WHERE track = ?').run(track);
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
  // False when it is held already.
  hold(eventId: string, channel: string, thread: string, now = Date.now()): boolean {
    return this.db.prepare('INSERT OR IGNORE INTO pending VALUES (?, ?, ?, ?)').run(eventId, channel, thread, now).changes === 1;
  }

  trackReaction(eventId: string, ts: string): void {
    this.db.prepare('INSERT INTO pending_reactions (event_id, ts) VALUES (?, ?)').run(eventId, ts);
  }

  // A crash during removal must not turn an already posted notice into another notice on restart.
  answered(eventId: string): void {
    this.db.prepare('UPDATE pending_reactions SET answered = 1 WHERE event_id = ?').run(eventId);
  }

  release(eventId: string): void {
    this.db.prepare('DELETE FROM pending WHERE event_id = ?').run(eventId);
  }

  // Held requests no running handler of this process owns, with the recorded outcome of each.
  orphans(): Orphan[] {
    return this.db.prepare(`SELECT p.event_id, p.channel, p.thread, r.ts, r.answered, p.held_at, e.status FROM pending p
      LEFT JOIN pending_reactions r ON r.event_id = p.event_id
      LEFT JOIN events e ON e.event_id = p.event_id
      WHERE p.event_id NOT IN (SELECT value FROM json_each(?)) ORDER BY p.held_at`)
      .all(JSON.stringify([...this.active])) as Orphan[];
  }

  // A follow-up in the thread of the held request that makes the promise. False when `max` are open already.
  promise(eventId: string, user: string, due: number, note: string, now: number, max: number): boolean {
    return this.db.prepare(`INSERT INTO reminders (channel, thread, user, note, set_at, due_at)
      SELECT channel, thread, ?, ?, ?, ? FROM pending WHERE event_id = ? AND (SELECT COUNT(*) FROM reminders) < ?`)
      .run(user, note, now, due, eventId, max).changes === 1;
  }

  // Turns every follow-up that is due into a held request, in one transaction: from here on it is a request like a
  // person's, and `orphans` finds it if this process dies.
  dueReminders(now: number): Reminder[] {
    return this.together(() => {
      const due = this.db.prepare('DELETE FROM reminders WHERE due_at <= ? RETURNING *').all(now) as Omit<Reminder, 'event_id'>[];
      const rows = due.map((row) => ({ ...row, event_id: `reminder:${row.id}` }));
      for (const row of rows) this.hold(row.event_id, row.channel, row.thread, now);
      return rows;
    });
  }

  /** All of a change or nothing of it. */
  private together<T>(change: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = change();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  done(eventId: string): void {
    this.active.delete(eventId);
  }

  close(): void {
    this.db.close();
  }
}
