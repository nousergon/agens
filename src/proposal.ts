import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { repoName, unattendedKinds } from './config.js';
import type { Config } from './config.js';
import { createIssue, editIssue, issueComment, issueNumber } from './lead-files.js';

// The closed set of actions a model may propose. Anything else in a proposal file is refused.
const comment = (kind: 'github_issue_comment' | 'github_pr_comment') =>
  z.strictObject({ kind: z.literal(kind), repo: repoName, ...issueComment });
const schema = z.discriminatedUnion('kind', [
  comment(unattendedKinds.enum.github_issue_comment),
  comment('github_pr_comment'),
  z.strictObject({ kind: z.literal(unattendedKinds.enum.github_issue_create), repo: repoName, ...createIssue,
    labels: createIssue.labels.optional() }),
  z.strictObject({ kind: z.literal(unattendedKinds.enum.github_issue_edit), repo: repoName, ...editIssue }),
  // Start one run of a listed track's lead. The lead unit performs it, not `agens act`: only it holds the start key.
  // `runs`: a standing start. After each successful run, `agens lead check` starts the next while the
  // track has open items, up to this many runs; a failed or silent run stops it.
  z.strictObject({ kind: z.literal('lead_start'), repo: repoName, number: issueNumber,
    runs: z.int().min(1).max(20).optional() }),
]);
export type Action = z.infer<typeof schema>;
export type GitHubAction = Exclude<Action, { kind: 'lead_start' }>;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

// The stored bytes, in a fixed key order: the card, the approval and the executor all read these.
function canonical(action: Action): string {
  if (action.kind === 'github_issue_create') {
    return JSON.stringify({ kind: action.kind, repo: action.repo, title: action.title, body: action.body,
      labels: action.labels ?? [] });
  }
  if (action.kind === 'lead_start') {
    return JSON.stringify({ kind: action.kind, repo: action.repo, number: action.number,
      ...action.runs && action.runs > 1 ? { runs: action.runs } : {} });
  }
  const { kind, repo, number, body } = action;
  return JSON.stringify({ kind, repo, number, body, ...kind === 'github_issue_edit' ? {
    labels_add: action.labels_add, labels_remove: action.labels_remove,
  } : {} });
}

export const parse = (content: string): Action => schema.parse(JSON.parse(content));

// Without the write token, act can hand writes to the host in the lead results directory.
export const hostWritePath = (config: Config): string | undefined => config.approvals && !config.approvals.github_token_file
  ? config.leads?.run?.out_path : undefined;
export const writesEnabled = (config: Config): boolean => !!(config.approvals?.github_token_file || hostWritePath(config));

// The kinds intake admits under this config, each with its fields as the schema states them (`?` when optional).
export function proposable(config: Config): string[] {
  const tracks = (config.leads?.tracks.length ?? 0) > 0;
  return schema.options.flatMap((option) => {
    const kind = option.shape.kind.value;
    if (kind === 'lead_start' ? !tracks : !writesEnabled(config)) return [];
    const fields = Object.entries(option.shape).filter(([name]) => name !== 'kind')
      .map(([name, field]) => field.safeParse(undefined).success ? `${name}?` : name);
    return [`${kind} {${fields.join(', ')}}`];
  });
}

// A conversation's own proposal directory. A sandbox can write here with no credential.
export function proposalDir(config: Config, eventId: string): string {
  return join(config.approvals!.outbox_path, sha256(eventId).slice(0, 32));
}

export type Intake = { content: string; action: Action }
  | { refused: 'proposal_unreadable' | 'proposal_invalid' | 'repo_not_allowed' | 'track_not_listed' | 'kind_not_enabled' };

// A track's key, as `leads.tracks` lists it and the lead table records it.
export const trackKey = (track: { repo: string; number: number }) => `${track.repo}#${track.number}`;

// Reads every *.json file in the directory; the caller removes each one only once it is stored or
// refused. Only a regular file is read: a link or a device could point the card at text the model
// was never given.
// A lead start is admitted only for a track in `tracks`.
export function readProposals(dir: string, repos: readonly string[], tracks: readonly string[] = [], writes = true):
  { path: string; intake: Intake }[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
  return names.map((name) => ({ path: join(dir, name), intake: readOne(join(dir, name), repos, tracks, writes) }));
}

function readOne(path: string, repos: readonly string[], tracks: readonly string[], writes: boolean): Intake {
  let raw: string;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 65_536) return { refused: 'proposal_unreadable' };
    raw = readFileSync(fd, 'utf8');
  } catch {
    return { refused: 'proposal_unreadable' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let parsed;
  try {
    parsed = schema.safeParse(JSON.parse(raw));
  } catch {
    return { refused: 'proposal_invalid' };
  }
  if (!parsed.success) return { refused: 'proposal_invalid' };
  const action = parsed.data;
  if (action.kind === 'github_issue_edit' && action.body === undefined && !action.labels_add?.length && !action.labels_remove?.length) {
    return { refused: 'proposal_invalid' };
  }
  if (!writes && parsed.data.kind !== 'lead_start') return { refused: 'kind_not_enabled' };
  if (!repos.includes(parsed.data.repo)) return { refused: 'repo_not_allowed' };
  if (parsed.data.kind === 'lead_start' && !tracks.includes(trackKey(parsed.data))) return { refused: 'track_not_listed' };
  return { content: canonical(parsed.data), action: parsed.data };
}

type Status = 'pending' | 'approved' | 'rejected' | 'expired' | 'delivery_unknown' | 'done' | 'failed';
export type Row = {
  id: string; kind: Action['kind']; repo: string; content: string; sha256: string; channel: string; thread: string;
  card_ts: string | null; created_at: number; expires_at: number; status: Status; decided_by: string | null; decided_at: number | null;
  url: string | null; error: string | null; shown: string | null;
};
export const UNATTENDED = 'unattended';
export const HOST_WRITE_FAILED = 'host_write_failed';
const HOUR_MS = 3_600_000;
// Longer than any lead unit run (its unit's start timeout is 6 minutes), so a claim this old is no longer in flight.
const IN_FLIGHT_MS = 15 * 60_000;
// What `shown` holds once an approved start's thread was told that no lead check has taken it.
const LATE = 'approved:late';
// How far back an expired card is still updated: cards that expired before `shown` recorded them are shown once.
const RECENT_MS = 7 * 24 * 60 * 60_000;

// Proposals share the state database. Content is frozen by a trigger once stored, so what a card
// showed is what an approval binds to and what the executor sends.
export class Proposals {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS proposals (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, repo TEXT NOT NULL, content TEXT NOT NULL, sha256 TEXT NOT NULL,
        channel TEXT NOT NULL, thread TEXT NOT NULL, card_ts TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL,
        decided_by TEXT, decided_at INTEGER, url TEXT, error TEXT
      ) STRICT;
    `);
    // The status a lead start's card last showed: the lead unit finishes it, and `agens act` updates its card.
    const columns = this.db.prepare('PRAGMA table_info(proposals)').all() as { name: string }[];
    if (!columns.some((column) => column.name === 'shown')) {
      try {
        this.db.exec('ALTER TABLE proposals ADD COLUMN shown TEXT');
      } catch (error) {
        // Another process opening the same database added it first.
        if (!String(error).includes('duplicate column')) throw error;
      }
    }
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS proposals_frozen BEFORE UPDATE OF id, kind, repo, content, sha256
      ON proposals BEGIN SELECT RAISE(ABORT, 'proposal_frozen'); END;
      CREATE TABLE IF NOT EXISTS host_writes (
        id TEXT PRIMARY KEY, path TEXT NOT NULL, queued_at INTEGER NOT NULL, posting_until INTEGER NOT NULL DEFAULT 0
      ) STRICT;`);
  }

  // The id is derived from the conversation and the content, so a file read twice is stored once.
  add(eventId: string, content: string, where: { channel: string; thread: string }, now: number, expiresAt: number,
      unattendedLimit?: number): Row | undefined {
    const action = parse(content);
    const hash = sha256(content);
    const id = sha256(`${eventId}\n${hash}`).slice(0, 32);
    // In the same statement as intake, check the shared backstop and record the decision. A crash or a duplicate
    // proposal file cannot leave a different decision, and two concurrent intakes cannot exceed the limit.
    return this.db.prepare(`INSERT OR IGNORE INTO proposals (id, kind, repo, content, sha256, channel, thread,
      created_at, expires_at, status, decided_by, decided_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN by IS NULL THEN 'pending' ELSE 'approved' END,
        by, CASE WHEN by IS NOT NULL THEN ? END
      FROM (SELECT CASE WHEN ? > (SELECT COUNT(*) FROM proposals WHERE decided_by = ? AND decided_at > ?)
        THEN ? END AS by) RETURNING *`)
      .get(id, action.kind, action.repo, content, hash, where.channel, where.thread, now, expiresAt, now,
        unattendedLimit ?? 0, UNATTENDED, now - HOUR_MS, UNATTENDED) as Row | undefined;
  }

  get(id: string): Row | undefined {
    return this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Row | undefined;
  }

  // Stored proposals whose card was never posted, so a failed post is retried on the next pass.
  uncarded(now: number): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE card_ts IS NULL
      AND (status = 'approved' OR (status = 'pending' AND expires_at > ?)
        OR (shown IS NULL AND id IN (SELECT id FROM host_writes))) ORDER BY rowid`).all(now) as Row[];
  }

  setCard(id: string, ts: string): void {
    this.db.prepare('UPDATE proposals SET card_ts = ? WHERE id = ?').run(ts, id);
  }

  // One-shot: only a pending, unexpired proposal can be decided, so a second click changes nothing.
  decide(id: string, status: 'approved' | 'rejected', by: string, now: number): boolean {
    return this.db.prepare(`UPDATE proposals SET status = ?, decided_by = ?, decided_at = ?
      WHERE id = ? AND status = 'pending' AND expires_at > ?`).run(status, by, now, id, now).changes === 1;
  }

  expire(now: number): Row[] {
    return this.db.prepare(`UPDATE proposals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?
      RETURNING *`).all(now) as Row[];
  }

  // Approved proposals of one performer: `agens act` performs the GitHub writes, the lead unit the lead starts.
  approved(kind: 'github' | 'lead_start'): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE status = 'approved' AND (kind = 'lead_start') = ?
      AND id NOT IN (SELECT id FROM host_writes) ORDER BY decided_at, rowid`).all(kind === 'lead_start' ? 1 : 0) as Row[];
  }

  // Expired cards from the last week, and lead starts, whose card does not show their outcome yet. A start claimed and still in flight (`send_pending`) is
  // left alone until the lead unit's run could no longer be going, then shown as unknown. `shown` records the status
  // and error a card showed, so a later outcome still reaches it.
  unshown(now: number): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE card_ts IS NOT NULL
      AND ((kind = 'lead_start' AND (status IN ('done', 'failed')
          OR (status = 'delivery_unknown' AND (error IS NOT 'send_pending' OR decided_at < ?))))
        OR (status = 'expired' AND expires_at > ?))
      AND shown IS NOT (status || ':' || COALESCE(error, '')) ORDER BY rowid`).all(now - IN_FLIGHT_MS, now - RECENT_MS) as Row[];
  }

  // The latest lead start for a track that the lead unit carried out: the one a standing start continues from.
  latestStart(track: string): Row | undefined {
    return (this.db.prepare(`SELECT * FROM proposals WHERE kind = 'lead_start' AND status = 'done'
      ORDER BY decided_at DESC, rowid DESC`).all() as Row[]).find((row) => {
      const action = parse(row.content);
      return action.kind === 'lead_start' && trackKey(action) === track;
    });
  }

  // Approved lead starts that no lead check has claimed since before `cutoff`, whose thread has not been told yet.
  lateStarts(cutoff: number): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE kind = 'lead_start' AND status = 'approved'
      AND card_ts IS NOT NULL AND decided_at < ? AND shown IS NULL ORDER BY rowid`).all(cutoff) as Row[];
  }

  // Records that an approved start's thread was told no lead check has taken it. A later outcome still reaches the
  // card: `shown` then differs from its status.
  markLate(id: string): void {
    this.db.prepare(`UPDATE proposals SET shown = ? WHERE id = ? AND shown IS NULL`).run(LATE, id);
  }

  setShown(row: Row): void {
    this.db.prepare('UPDATE proposals SET shown = ? WHERE id = ?').run(`${row.status}:${row.error ?? ''}`, row.id);
  }

  // Claim before send: the row says delivery_unknown until the outcome is written, so a crash
  // mid-send is never retried, by this process or another.
  claim(id: string): boolean {
    return this.db.prepare(`UPDATE proposals SET status = 'delivery_unknown', error = 'send_pending'
      WHERE id = ? AND status = 'approved' AND id NOT IN (SELECT id FROM host_writes)`).run(id).changes === 1;
  }

  // Refused before any claim, so nothing was sent.
  refuse(id: string, error: string): boolean {
    return this.db.prepare(`UPDATE proposals SET status = 'failed', error = ? WHERE id = ? AND status = 'approved'
      AND id NOT IN (SELECT id FROM host_writes)`).run(error, id).changes === 1;
  }

  finish(id: string, status: 'done' | 'failed' | 'delivery_unknown', url: string | null, error: string | null): void {
    this.db.prepare('UPDATE proposals SET status = ?, url = ?, error = ? WHERE id = ?').run(status, url, error, id);
  }

  // Reserve publication before exposing the file, excluding direct execution and all later publishers.
  claimHostWrite(id: string, path: string, now: number): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO host_writes (id, path, queued_at)
      SELECT id, ?, ? FROM proposals WHERE id = ? AND status = 'approved'`).run(path, now, id).changes === 1;
  }

  lateWrites(cutoff: number): Row[] {
    return this.db.prepare(`SELECT proposals.* FROM proposals LEFT JOIN host_writes USING (id)
      WHERE kind != 'lead_start' AND status = 'approved' AND COALESCE(queued_at, decided_at) < ? ORDER BY proposals.rowid`)
      .all(cutoff) as Row[];
  }

  hostWrites(): (Row & { path: string })[] {
    return this.db.prepare(`SELECT proposals.*, path FROM host_writes JOIN proposals USING (id)
      WHERE status = 'approved' OR shown IS NULL ORDER BY queued_at`).all() as (Row & { path: string })[];
  }

  hostWarning(id: string, error: string): boolean {
    return this.db.prepare(`UPDATE proposals SET error = ? WHERE id = ? AND status = 'approved' AND error IS NOT ?`)
      .run(error, id, error).changes === 1;
  }

  finishHostWrite(id: string, status: 'done' | 'failed' | 'delivery_unknown', url: string | null, error: string | null): boolean {
    return this.db.prepare(`UPDATE proposals SET status = ?, url = ?, error = ? WHERE id = ? AND status = 'approved'
      AND id IN (SELECT id FROM host_writes)`).run(status, url, error, id).changes === 1;
  }

  // A bounded claim prevents concurrent act passes from posting the same outcome. A dead process's claim expires.
  claimHostNotice(id: string, now: number): boolean {
    return this.db.prepare(`UPDATE host_writes SET posting_until = ? WHERE id = ? AND posting_until <= ?
      AND id IN (SELECT id FROM proposals WHERE shown IS NULL AND card_ts IS NOT NULL AND status <> 'approved')`)
      .run(now + 5 * 60_000, id, now).changes === 1;
  }

  retryHostNotice(id: string): void {
    this.db.prepare('UPDATE host_writes SET posting_until = 0 WHERE id = ?').run(id);
  }

  close(): void {
    this.db.close();
  }
}
