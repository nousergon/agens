import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { comment, createIssue, editIssue, milestone } from './lead-files.js';
import { repoName, unitName } from './config.js';
import type { Config } from './config.js';
import type { Fire } from './lead.js';

const parentParts = z.tuple([repoName, z.string().regex(/^[1-9]\d*$/).refine((n) => Number.isSafeInteger(Number(n)))]);
const parent = z.string().refine((value) => parentParts.safeParse(value.split('#')).success).optional();

// Text on one line of a card.
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\r\n\v\f\u0085\u2028\u2029]+$/);
const leadTrack = { repo: repoName, number: z.int().min(1), name: line(60).optional(), goal: line(200).optional() };
// How many tracks one `lead_starts` may name.
const MIN_TRACKS = 2;
const MAX_TRACKS = 10;

// The closed set of actions a model may propose. Anything else in a proposal file is refused.
const schema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('github_issue_comment'), repo: repoName, ...comment }),
  z.strictObject({ kind: z.literal('github_pr_comment'), repo: repoName, ...comment }),
  z.strictObject({ kind: z.literal('github_issue_create'), repo: repoName, ...createIssue,
    labels: createIssue.labels.optional(), milestone: milestone.optional(), parent }),
  z.strictObject({ kind: z.literal('github_issue_edit'), repo: repoName, ...editIssue,
    milestone: milestone.or(z.literal('')).optional(), parent, state: z.enum(['open', 'closed']).optional(),
    reason: z.enum(['completed', 'not_planned']).optional() })
    .refine((edit) => edit.reason === undefined || edit.state === 'closed')
    .refine((edit) => edit.body !== undefined || edit.labels_add?.length || edit.labels_remove?.length
      || edit.milestone !== undefined || edit.parent || edit.state),
  z.strictObject({ kind: z.literal('unit_start'), unit: unitName, why: z.string().max(300).optional() }),
  // Start a listed track's lead. The lead unit performs it, not `agens act`: only it holds the start key.
  z.strictObject({ kind: z.literal('lead_start'), ...leadTrack,
    runs: z.int().min(1).max(20).optional(), until: z.iso.date().optional() })
    .refine((start) => !start.until || start.runs === undefined),
  // Start the leads of several tracks. Its approval stores one approved lead_start per track.
  z.strictObject({ kind: z.literal('lead_starts'), until: z.iso.date(),
    // GitHub ignores the case of a repository's name, so two spellings of one issue are one track.
    tracks: z.array(z.strictObject(leadTrack)).min(MIN_TRACKS).max(MAX_TRACKS)
      .refine((tracks) => new Set(tracks.map((track) => trackKey(track).toLowerCase())).size === tracks.length) }),
]);
export type Action = z.infer<typeof schema>;
export type WriteAction = Exclude<Action, { kind: 'lead_start' | 'lead_starts' }>;
export type GitHubAction = Exclude<WriteAction, { kind: 'unit_start' }>;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

// The stored bytes, in a fixed key order: the card, the approval and the executor all read these.
function canonical(action: Action): string {
  if (action.kind === 'github_issue_create') {
    return JSON.stringify({ kind: action.kind, repo: action.repo, title: action.title, body: action.body,
      labels: action.labels ?? [], milestone: action.milestone, parent: action.parent });
  }
  if (action.kind === 'github_issue_edit' || action.kind === 'unit_start' || action.kind === 'lead_starts') return JSON.stringify(action);
  if (action.kind === 'lead_start') {
    return JSON.stringify({ kind: action.kind, repo: action.repo, number: action.number, until: action.until,
      ...action.runs && action.runs > 1 ? { runs: action.runs } : {}, name: action.name, goal: action.goal });
  }
  return JSON.stringify({ kind: action.kind, repo: action.repo, number: action.number, body: action.body });
}

export const parse = (content: string): Action => schema.parse(JSON.parse(content));

// The lead starts an action asks for: itself, one per track, or none.
function leadStarts(action: Action): Extract<Action, { kind: 'lead_start' }>[] {
  if (action.kind === 'lead_starts') return action.tracks.map((track) => ({ kind: 'lead_start', ...track, until: action.until }));
  return action.kind === 'lead_start' ? [action] : [];
}

// Recheck the same permissions at execution, before handing anything to the host.
export function permissionRefusal(config: Config, action: Action) {
  const { repos, units } = config.approvals!;
  if (action.kind === 'unit_start') return units?.includes(action.unit) ? undefined : 'unit_not_allowed';
  const starts = leadStarts(action);
  if (!('repo' in action ? [action] : starts).every(({ repo }) => repos.includes(repo))
    || ('parent' in action && action.parent && !repos.includes(action.parent.split('#')[0]!))) {
    return 'repo_not_allowed';
  }
  if (!starts.every((start) => config.leads?.tracks.some((track) => trackKey(track) === trackKey(start)))) {
    return 'track_not_listed';
  }
}

// Whether GitHub writes may be proposed: either act has a token or the host takes files.
const writesEnabled = (config: Config): boolean => !!config.approvals?.github_token_file || !!config.leads?.run;

// The kinds intake admits under this config, each with its fields as the schema states them (`?` when optional).
export function proposable(config: Config): string[] {
  const units = config.approvals?.units ?? [];
  const tracks = config.leads?.tracks ?? [];
  const names = (shape: Record<string, z.ZodType>) => Object.entries(shape).filter(([name]) => name !== 'kind')
    .map(([name, field]) => field.safeParse(undefined).success ? `${name}?` : name).join(', ');
  return schema.options.flatMap((option) => {
    const kind = option.shape.kind.value;
    if (kind === 'unit_start' ? !units.length : kind === 'lead_start' ? !tracks.length
      : kind === 'lead_starts' ? tracks.filter((track) => track.runner === 'api').length < MIN_TRACKS : !writesEnabled(config)) return [];
    const detail = kind === 'unit_start' ? ` (tap required, units: ${units.join(', ')})`
      : kind === 'lead_starts' ? ` (one card for ${MIN_TRACKS} to ${MAX_TRACKS} tracks, each {${names(leadTrack)}})` : '';
    return [`${kind} {${names(option.shape)}}${detail}`];
  });
}

// A conversation's own proposal directory. A sandbox can write here with no credential.
export function proposalDir(config: Config, eventId: string): string {
  return join(config.approvals!.outbox_path, sha256(eventId).slice(0, 32));
}

export type Intake = { content: string; action: Action }
  | { refused: 'proposal_unreadable' | 'proposal_invalid' | NonNullable<ReturnType<typeof permissionRefusal>> | 'kind_not_enabled' };

// A track's key, as `leads.tracks` lists it and the lead table records it.
export const trackKey = (track: { repo: string; number: number }) => `${track.repo}#${track.number}`;

// Reads every *.json file in the directory; the caller removes each one only once it is stored or
// refused. Only a regular file is read: a link or a device could point the card at text the model
// was never given.
// A lead start is admitted only for a track in `tracks`.
export function readProposals(dir: string, config: Config, now = Date.now()):
  { path: string; intake: Intake }[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return names.map((name) => ({ path: join(dir, name), intake: readOne(join(dir, name), config, now) }));
}

const DAY = 24 * 60 * 60_000;
export const approvedDeadline = (action: Action) =>
  action.kind === 'lead_start' && action.until ? Date.parse(action.until) + DAY : undefined;

function readOne(path: string, config: Config, now: number): Intake {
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
  const starts = leadStarts(action);
  if (!writesEnabled(config) && !starts.length && action.kind !== 'unit_start') return { refused: 'kind_not_enabled' };
  const refused = permissionRefusal(config, action);
  if (refused) return { refused };
  // Check the horizon only at intake. Stored proposals must still parse after their last day.
  for (const start of starts) {
    if (!start.until) continue;
    const days = Date.parse(start.until) / DAY - Math.floor(now / DAY);
    if (days < 0 || days > 14
      || !config.leads?.tracks.some((track) => track.runner === 'api' && trackKey(track) === trackKey(start))) {
      return { refused: 'proposal_invalid' };
    }
  }
  return { content: canonical(action), action };
}

type Status = 'pending' | 'approved' | 'rejected' | 'expired' | 'delivery_unknown' | 'done' | 'failed';
export type Row = {
  id: string; kind: Action['kind']; repo: string; content: string; sha256: string; channel: string; thread: string;
  card_ts: string | null; created_at: number; expires_at: number; status: Status; decided_by: string | null; decided_at: number | null;
  lead_checked_at?: number | null; permalink?: string | null; unit_state: string | null; url: string | null; error: string | null; shown: string | null;
};
export const UNATTENDED = 'unattended';
// The card_ts of a write that no post in Slack shows. Its outcome is in the log.
export const NO_CARD = '';
// Longer than any lead unit run (its unit's start timeout is 6 minutes), so a claim this old is no longer in flight.
const IN_FLIGHT_MS = 15 * 60_000;
// How long past its deadline an api run may still be settling before the check calls it stopped.
export const RUN_MARGIN_S = 600;

// Whether an api run ended inside its deadline and margin, the same bound the check calls it silent by: a run that
// outlived it never continues a counted start, even if it later ended well.
export const inTime = (leads: NonNullable<Config['leads']>, run: Fire) =>
  run.ended_at !== null && run.ended_at - run.fired_at <= (leads.run!.timeout_s + RUN_MARGIN_S) * 1000;

// Whether a start may go on after this run. Without `leads.run` the run's length is not checked.
export const letsContinue = (leads: Config['leads'], run: Fire, dated: boolean) => run.status === 'failed' ? dated
  : run.status === 'ended' && !!run.outcome && run.outcome !== 'planned'
    && (dated || (run.silenced_at === null && (!leads?.run || inTime(leads, run))));

// What `shown` holds after a late notice.
const LATE = 'approved:late';
// How far back an expired card is still updated: cards that expired before `shown` recorded them are shown once.
const RECENT_MS = 7 * 24 * 60 * 60_000;

export function storedProposal(db: DatabaseSync, id: string): Row | undefined {
  return db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as Row | undefined;
}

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
      CREATE TABLE IF NOT EXISTS proposal_intakes (
        event_id TEXT PRIMARY KEY, taken_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS host_writes (
        id TEXT PRIMARY KEY REFERENCES proposals(id), directory TEXT NOT NULL, staged TEXT NOT NULL, posting_at INTEGER
      ) STRICT;
    `);
    // The last shown lead outcome, and the lease shared by serving and one-shot card posters.
    // `permalink`: the address of a lead start's card, empty until Slack gives it. Null on a card from before the column.
    const columns = this.db.prepare('PRAGMA table_info(proposals)').all() as { name: string }[];
    for (const [name, type] of [['shown', 'TEXT'], ['card_posting_at', 'INTEGER'], ['unit_state', 'TEXT'],
      ['lead_checked_at', 'INTEGER'], ['wait_posted_at', 'INTEGER'], ['permalink', 'TEXT']]) {
      if (columns.some((column) => column.name === name)) continue;
      try {
        this.db.exec(`ALTER TABLE proposals ADD COLUMN ${name} ${type}`);
      } catch (error) {
        // Another process opening the same database added it first.
        if (!String(error).includes('duplicate column')) throw error;
      }
    }
    this.db.exec(`CREATE TRIGGER IF NOT EXISTS proposals_frozen BEFORE UPDATE OF id, kind, repo, content, sha256
      ON proposals BEGIN SELECT RAISE(ABORT, 'proposal_frozen'); END;`);
  }

  // Serialize reading and removing one event's files, including refusal replies, across processes.
  takeIntake(eventId: string, now: number): boolean {
    return this.db.prepare(`INSERT INTO proposal_intakes VALUES (?, ?)
      ON CONFLICT (event_id) DO UPDATE SET taken_at = excluded.taken_at WHERE taken_at < ?`)
      .run(eventId, now, now - IN_FLIGHT_MS).changes === 1;
  }

  releaseIntake(eventId: string, now: number): void {
    this.db.prepare('DELETE FROM proposal_intakes WHERE event_id = ? AND taken_at = ?').run(eventId, now);
  }

  // The id is derived from the event and the content, so a file read twice is stored once.
  add(eventId: string, content: string, where: { channel: string; thread: string }, now: number, expiresAt: number,
      unattendedLimit?: number):
    Row | undefined {
    const action = parse(content);
    const hash = sha256(content);
    const id = sha256(`${eventId}\n${hash}`).slice(0, 32);
    // Insert and decide together, before a failed or overlapping intake can leave a listed action pending.
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO proposals (id, kind, repo, content, sha256, channel, thread,
      created_at, expires_at, status, decided_by, decided_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN unattended THEN 'approved' ELSE 'pending' END,
        CASE WHEN unattended THEN ? END, CASE WHEN unattended THEN ? END
      FROM (SELECT COUNT(*) < ? AND ? > ? AS unattended FROM proposals WHERE decided_by = ? AND decided_at > ?)`)
      .run(id, action.kind, 'repo' in action ? action.repo : '', content, hash, where.channel, where.thread, now, expiresAt, UNATTENDED, now,
        unattendedLimit ?? 0, expiresAt, now, UNATTENDED, now - 3_600_000);
    return inserted.changes === 1 ? this.get(id) : undefined;
  }

  get(id: string): Row | undefined {
    return storedProposal(this.db, id);
  }

  // Stored proposals whose card was never posted, so a failed post is retried on the next pass. A lead check can
  // finish a start from `lead_starts` before its card is posted; one still in flight waits for its outcome.
  uncarded(now: number): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE card_ts IS NULL
      AND (status = 'approved' OR id IN (SELECT id FROM host_writes)
        OR (status = 'failed' AND lead_checked_at IS NOT NULL AND kind != 'lead_start')
        OR (kind = 'lead_start' AND (status IN ('done', 'failed')
          OR (status = 'delivery_unknown' AND (error IS NOT 'send_pending' OR lead_checked_at < ?))))
        OR (status = 'pending' AND expires_at > ?)) ORDER BY rowid`).all(now - IN_FLIGHT_MS, now) as Row[];
  }

  // A job and serve can both see the same missing card. Only one may post it; a crashed sender's lease expires.
  takeCard(id: string, now: number): boolean {
    return this.db.prepare(`UPDATE proposals SET card_posting_at = ? WHERE id = ? AND card_ts IS NULL
      AND (card_posting_at IS NULL OR card_posting_at < ?)`).run(now, id, now - IN_FLIGHT_MS).changes === 1;
  }

  releaseCard(id: string, now: number): void {
    this.db.prepare('UPDATE proposals SET card_posting_at = NULL WHERE id = ? AND card_posting_at = ?').run(id, now);
  }

  setCard(id: string, ts: string): void {
    this.db.prepare(`UPDATE proposals SET card_ts = ?, card_posting_at = NULL,
      permalink = CASE WHEN kind = 'lead_start' THEN '' END WHERE id = ?`).run(ts, id);
  }

  setLink(id: string, link: string): void {
    this.db.prepare('UPDATE proposals SET permalink = ? WHERE id = ?').run(link, id);
  }

  // Lead starts that have not ended and whose card still lacks its address.
  unlinked(now: number): Row[] {
    return (this.db.prepare(`SELECT * FROM proposals WHERE permalink = ''
      AND status IN ('pending', 'approved', 'delivery_unknown', 'done')`).all() as Row[])
      .filter((row) => row.status === 'pending' || this.goesOn(row, now));
  }

  // The newest approved lead starts that have not ended and whose card has an address.
  linked(leads: Config['leads'], now: number, max: number): { track: string; link: string }[] {
    const out: { track: string; link: string }[] = [];
    for (const row of this.db.prepare(`SELECT * FROM proposals WHERE permalink != ''
      AND status IN ('approved', 'delivery_unknown', 'done') ORDER BY decided_at DESC, rowid DESC`).all() as Row[]) {
      if (out.length === max) break;
      const action = parse(row.content);
      if (action.kind === 'lead_start' && this.goesOn(row, now, leads)) out.push({ track: trackKey(action), link: row.permalink! });
    }
    return out;
  }

  // Whether an approved lead start waits, runs or may run again. Its status is `done` once its first run has begun,
  // so its runs tell. Without `leads`, a counted run that outlived its deadline is not recognized as the last one.
  private goesOn(row: Row, now: number, leads?: Config['leads']): boolean {
    if (row.status === 'approved') return true;
    const action = parse(row.content);
    if (action.kind !== 'lead_start') return false;
    const track = trackKey(action);
    // A routine's fire does not name its proposal, but the claim and the fire carry the same time.
    const runs = this.db.prepare(`SELECT * FROM lead_fires WHERE status != 'refused'
      AND (proposal = ? OR (proposal IS NULL AND track = ? AND fired_at = ?)) ORDER BY fired_at, rowid`)
      .all(row.id, track, row.lead_checked_at ?? null) as Fire[];
    if (runs.some((run) => run.ended_at === null)) return true;
    const last = runs.at(-1);
    if (!last?.proposal) return false;
    // The host still has to report what came of the last run.
    if (last.status === 'ended' && last.outcome === null && last.error !== 'lead_settled' && last.error !== 'lead_expired') return true;
    // Only the track's latest start continues.
    if (this.latestStart(track)?.id !== row.id) return false;
    const deadline = approvedDeadline(action);
    if (deadline !== undefined) {
      return now < deadline && !!this.db.prepare('SELECT 1 FROM lead_series WHERE proposal = ? AND cause IS NULL').get(row.id);
    }
    // A run that waits for its model is retried under the same number.
    const done = runs.filter((run) => run.status !== 'waiting');
    return done.length < (action.runs ?? 1) && done.every((run) => letsContinue(leads, run, false));
  }

  // One-shot: only a pending, unexpired proposal can be decided, so a second click changes nothing.
  // Approved `lead_starts` are done at once: the same transaction stores an approved start per track. Each has no
  // card and no thread yet, so its card is posted in the channel.
  decide(id: string, status: 'approved' | 'rejected', by: string, now: number): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const [row] = this.db.prepare(`UPDATE proposals SET decided_by = ?, decided_at = ?,
        status = CASE WHEN kind = 'lead_starts' AND ? = 'approved' THEN 'done' ELSE ? END
        WHERE id = ? AND status = 'pending' AND expires_at > ? RETURNING *`).all(by, now, status, status, id, now) as Row[];
      for (const start of row?.status === 'done' ? leadStarts(parse(row.content)) : []) {
        const content = canonical(start);
        const hash = sha256(content);
        this.db.prepare(`INSERT INTO proposals (id, kind, repo, content, sha256, channel, thread,
          created_at, expires_at, status, decided_by, decided_at)
          SELECT ?, ?, ?, ?, ?, channel, '', decided_at, expires_at, 'approved', decided_by, decided_at FROM proposals WHERE id = ?`)
          .run(sha256(`${id}\n${hash}`).slice(0, 32), start.kind, start.repo, content, hash, id);
      }
      this.db.exec('COMMIT');
      return !!row;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  expire(now: number): Row[] {
    return this.db.prepare(`UPDATE proposals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?
      RETURNING *`).all(now) as Row[];
  }

  // Approved proposals of one performer: `agens act` performs GitHub writes and unit starts, the lead unit the lead starts.
  approved(kind: 'act' | 'lead_start'): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE status = 'approved' AND (kind = 'lead_start') = ?
      ORDER BY decided_at, rowid`).all(kind === 'lead_start' ? 1 : 0) as Row[];
  }

  // Expired cards from the last week, actions refused before handoff and lead starts awaiting a card update.
  // Approved `lead_starts` are shown once more, in case the update after the tap failed and left live buttons.
  // A lead start claimed and still in flight (`send_pending`) is
  // left alone until the lead unit's run could no longer be going, then shown as unknown. `shown` records the status
  // and error a card showed, so a later outcome still reaches it.
  unshown(now: number): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE card_ts != ''
      AND ((kind = 'lead_starts' AND status = 'done') OR (kind = 'lead_start' AND (status IN ('done', 'failed')
          OR (status = 'approved' AND lead_checked_at IS NOT NULL AND wait_posted_at IS NULL)
          OR (status = 'delivery_unknown' AND (error IS NOT 'send_pending' OR COALESCE(lead_checked_at, decided_at) < ?))))
        OR ((kind = 'unit_start' OR lead_checked_at IS NOT NULL) AND status = 'failed' AND id NOT IN (SELECT id FROM host_writes))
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

  // Approvals still waiting since before `cutoff`, whose thread has not been told yet.
  lateApprovals(cutoff: number): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE status = 'approved'
      AND card_ts != '' AND COALESCE(lead_checked_at, decided_at) < ? AND shown IS NULL ORDER BY rowid`).all(cutoff) as Row[];
  }

  // A later outcome still reaches the card because its status differs from the late notice.
  markLate(row: Row): void {
    this.db.prepare(`UPDATE proposals SET shown = ? WHERE id = ? AND status = 'approved'
      AND shown IS NULL AND lead_checked_at IS ?`).run(LATE, row.id, row.lead_checked_at ?? null);
  }

  setShown(row: Row): void {
    this.db.prepare('UPDATE proposals SET shown = ? WHERE id = ?').run(`${row.status}:${row.error ?? ''}`, row.id);
  }

  // Commit the unique staging name before publishing. Rename consumes that name atomically,
  // so even if the host takes the request immediately, a crash cannot make it look unsent.
  handoff(id: string, directory: string, staged: string, publish: () => void): void {
    if (!this.db.prepare(`INSERT OR IGNORE INTO host_writes (id, directory, staged)
      SELECT id, ?, ? FROM proposals WHERE id = ? AND status = 'approved'`).run(directory, staged, id).changes) return;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      if (this.db.prepare('SELECT 1 FROM host_writes WHERE id = ? AND staged = ?').get(id, staged)) publish();
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      this.hostDirectory(id);
      throw error;
    }
  }

  // Serialize recovery with the rename. If staging survived, release the unsent reservation
  // and let intake permissions be checked again before any new attempt.
  hostDirectory(id: string): string | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    let unsent: string | undefined;
    try {
      const file = this.db.prepare('SELECT directory, staged FROM host_writes WHERE id = ?').get(id) as
        { directory: string; staged: string } | undefined;
      if (file && lstatSync(file.staged, { throwIfNoEntry: false })) {
        this.db.prepare('DELETE FROM host_writes WHERE id = ?').run(id);
        unsent = file.staged;
      }
      this.db.exec('COMMIT');
      if (!unsent) return file?.directory;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    rmSync(unsent, { force: true });
  }

  settleWrite(id: string, url: string | null, error: string | null, state: string | null): boolean {
    return this.db.prepare(`UPDATE proposals SET status = ?, url = ?, error = ?, unit_state = ?
      WHERE id = ? AND status = 'approved' AND id IN (SELECT id FROM host_writes)`)
      .run(error ? 'failed' : 'done', url, error, state, id).changes === 1;
  }

  // Only host writes have thread outcomes. A crashed Slack sender's lease expires.
  unpostedWrites(): Row[] {
    return this.db.prepare(`SELECT * FROM proposals WHERE status IN ('done','failed') AND card_ts IS NOT ''
      AND id IN (SELECT id FROM host_writes) AND shown IS NOT (status || ':' || COALESCE(error, ''))`).all() as Row[];
  }

  takePost(id: string, now: number): boolean {
    return this.db.prepare(`UPDATE host_writes SET posting_at = ? WHERE id = ?
      AND (posting_at IS NULL OR posting_at < ?) AND id IN
      (SELECT id FROM proposals WHERE shown IS NOT (status || ':' || COALESCE(error, '')))`)
      .run(now, id, now - IN_FLIGHT_MS).changes === 1;
  }

  releasePost(id: string): void {
    this.db.prepare('UPDATE host_writes SET posting_at = NULL WHERE id = ?').run(id);
  }

  // A fresh check clears a late warning without repeating the waiting line or changing approval order.
  waitForLead(id: string, now: number): void {
    this.db.prepare(`UPDATE proposals SET lead_checked_at = ?, shown = NULL
      WHERE id = ? AND kind = 'lead_start' AND status = 'approved'
      AND (lead_checked_at IS NULL OR lead_checked_at < ?)`).run(now, id, now);
  }

  markWaiting(id: string, now: number): void {
    this.db.prepare('UPDATE proposals SET wait_posted_at = ? WHERE id = ?').run(now, id);
  }

  // Lead starts claim on the lease transaction’s connection before probing the routine.
  // The row says delivery_unknown until the outcome is written, so a crash
  // mid-send is never retried, by this process or another.
  claim(id: string, db = this.db, now = Date.now()): boolean {
    return db.prepare(`UPDATE proposals SET status = 'delivery_unknown', error = 'send_pending',
      lead_checked_at = CASE WHEN kind = 'lead_start' THEN ? END
      WHERE id = ? AND status = 'approved' AND id NOT IN (SELECT id FROM host_writes)`).run(now, id).changes === 1;
  }

  // Refused before any claim, so nothing was sent.
  refuse(id: string, error: string, checkedAt?: number): boolean {
    return this.db.prepare(`UPDATE proposals SET status = 'failed', error = ?, lead_checked_at = COALESCE(?, lead_checked_at)
      WHERE id = ? AND status = 'approved' AND id NOT IN (SELECT id FROM host_writes)`)
      .run(error, checkedAt ?? null, id).changes === 1;
  }

  finish(id: string, status: 'done' | 'failed' | 'delivery_unknown', url: string | null, error: string | null): void {
    this.db.prepare('UPDATE proposals SET status = ?, url = ?, error = ? WHERE id = ?').run(status, url, error, id);
  }

  close(): void {
    this.db.close();
  }
}
