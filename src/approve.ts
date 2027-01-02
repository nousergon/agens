import type { BlockAction } from '@slack/bolt';
import { rmSync } from 'node:fs';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { escape, slackPost } from './events.js';
import { NO_CARD, parse, proposalDir, readProposals, trackKey, UNATTENDED } from './proposal.js';
import type { Action, Proposals, Row } from './proposal.js';
import { log, logIntakeFailure } from './runtime.js';
import { instant } from './state.js';

// The Web API methods a card needs, so a test can supply them without a network.
export type CardClient = { chat: {
  postMessage: (args: { channel: string; thread_ts?: string; text: string; blocks?: unknown[]; parse?: 'none' }) => Promise<{ ts?: string }>;
  getPermalink?: (args: { channel: string; message_ts: string }) => Promise<{ permalink?: string }>;
  update: (args: { channel: string; ts: string; text: string; blocks?: unknown[]; parse?: 'none' }) => Promise<unknown>;
} };

const titles: Record<Exclude<Action['kind'], 'unit_start' | 'lead_starts'>, string> = {
  github_issue_comment: 'Comment on a GitHub issue', github_pr_comment: 'Comment on a GitHub pull request',
  github_issue_edit: 'Edit a GitHub issue', github_issue_create: 'Open a GitHub issue', lead_start: 'Start a run of a track lead' };
// Slack's "Escaping text" rule (docs.slack.dev/messaging/formatting-message-text) applies to every
// text object, plain_text included: &, < and > are control characters, sent as &amp;, &lt; and &gt;,
// and Slack decodes the entities for display. So the card displays exactly the raw text that will
// be posted. Slack caps a section's text at 3,000 characters of the escaped string it receives.
const SECTION = 3000;
// Block Kit's limits for one message: 50 blocks, and 4,000 characters of fallback text.
const BLOCKS = 50;
const TEXT = 4000;

const plain = (text: string) => ({ type: 'section', text: { type: 'plain_text', text, emoji: false } });

// Escaped pieces of at most SECTION characters, never splitting a character or an escape.
function pieces(text: string): string[] {
  const out: string[] = [];
  let piece = '';
  for (const char of text) {
    const escaped = escape(char);
    if (piece.length + escaped.length > SECTION) {
      out.push(piece);
      piece = '';
    }
    piece += escaped;
  }
  return piece ? [...out, piece] : out;
}

// Whole lines packed into as few sections as fit, so no line is cut unless it alone is too long for one.
function packed(lines: string[]): string[] {
  const out: string[] = [];
  for (const piece of lines.flatMap(pieces)) {
    const last = out.at(-1);
    if (last !== undefined && last.length + 1 + piece.length <= SECTION) out[out.length - 1] = `${last}\n${piece}`;
    else out.push(piece);
  }
  return out;
}

// The header comment an unattended post carries, so no reader takes it for a person's approval.
export function header(config: Config, row: Row): string {
  const { tag, attribution } = config.approvals!.unattended!;
  return `${tag} ${row.id} · hash ${row.sha256} · ${attribution}`;
}

export function outcome(row: Row): string {
  const by = row.decided_by !== UNATTENDED ? `<@${row.decided_by}>` : 'the unattended issue policy, without a tap';
  switch (row.status) {
    case 'approved': return `Approved by ${by}. Waiting for the ${row.kind === 'lead_start' ? 'lead unit' : 'executor'}.`;
    case 'rejected': return `Rejected by ${by}.`;
    case 'expired': return 'Expired without a decision.';
    case 'done':
      if (row.unit_state) return `Done (approved by ${by}): ${row.unit_state}.`;
      return row.url ? `Done (approved by ${by}): <${row.url}>` : `Done (approved by ${by}).`;
    case 'failed': return row.kind === 'unit_start' ? `Failed: ${row.error}.` : `Failed: ${row.error}. Nothing was written.`;
    default: return `Outcome unknown: ${row.error}. Not retried; check the target before proposing again.`;
  }
}

const weekday = (date: string) => new Date(date).toLocaleDateString('en-US',
  { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });

function titleOf(action: Action): string {
  if (action.kind === 'unit_start') return `Start ${action.unit} on the server`;
  if (action.kind === 'lead_starts') return `Start ${action.tracks.length} leads, until ${weekday(action.until)}`;
  if (action.kind !== 'lead_start' || !action.name) return titles[action.kind];
  return `Lead of ${action.name}${action.until ? `, until ${weekday(action.until)}` : ''}`;
}

// The card is rendered only from the stored row, so every version of it shows the stored content.
export function card(row: Row): { text: string; blocks: unknown[] } {
  const action = parse(row.content);
  const title = titleOf(action);
  const lines = [title];
  if (action.kind === 'lead_start' && action.goal) lines.push(`Goal: ${action.goal}`);
  if (action.kind === 'unit_start') {
    if (action.why) lines.push(`Why: ${action.why}`);
  } else if (action.kind === 'lead_starts') {
    // The track comes first, so no name or goal can pass for it.
    lines.push(...action.tracks.map(({ name, goal, ...track }) =>
      [trackKey(track), ...name ? [name] : [], ...goal ? [`Goal: ${goal}`] : []].join(' · ')),
    'Each runs only when something in its track needs it.');
  } else {
    lines.push(`Repository: ${action.repo}`);
  }
  if (action.kind === 'github_issue_create') {
    // One label per line, so a comma inside a label cannot pass for two labels.
    const labels = action.labels ?? [];
    lines.push(`Title: ${action.title}`, ...labels.length ? labels.map((label) => `Label: ${label}`) : ['Labels: none']);
  } else if ('number' in action) {
    lines.push(`Number: ${action.number}`);
  }
  const changes: string[] = [];
  if ('milestone' in action) changes.push(action.milestone === '' ? 'Remove milestone' : `Milestone: ${action.milestone}`);
  if ('parent' in action) changes.push(`Parent: ${action.parent}`);
  if (action.kind === 'github_issue_edit') {
    if (action.state) changes.push(`State: ${action.state}${action.reason ? ` (${action.reason})` : ''}`);
    for (const label of action.labels_add ?? []) lines.push(`Add label: ${label}`);
    for (const label of action.labels_remove ?? []) lines.push(`Remove label: ${label}`);
  }
  lines.push(...changes);
  // A lead start carries no text: the card names the track, and the run reads its own instructions.
  if (action.kind === 'lead_start' && action.until) {
    lines.push(`${action.name ? '' : `Until ${weekday(action.until)}. `}It runs only when something in the track needs it.`);
  } else if (action.kind === 'lead_start' && (action.runs ?? 1) > 1) {
    lines.push(`Runs: up to ${action.runs}. Each run returns a plan of issue changes.`,
      'After the host applies the plan, the next run waits for a reason or the daily check. A failed run stops the sequence.');
  }
  const content = 'body' in action ? action.body : undefined;
  const body = pieces(content ?? '');
  if (content !== undefined) lines.push(body.length ? 'Body:' : 'Body: (empty)');
  const blocks: unknown[] = [...packed(lines).map(plain), ...body.map(plain),
    { type: 'context', elements: [{ type: 'plain_text', emoji: false,
      text: `Proposal ${row.id} · sha256 ${row.sha256} · expires ${new Date(row.expires_at).toISOString()}` }] }];
  if (row.status === 'pending') {
    blocks.push({ type: 'actions', elements: [
      { type: 'button', action_id: 'proposal_approve', style: 'primary', value: row.id,
        text: { type: 'plain_text', text: 'Approve' } },
      { type: 'button', action_id: 'proposal_reject', style: 'danger', value: row.id,
        text: { type: 'plain_text', text: 'Reject' } },
    ] });
  } else {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: outcome(row) }] });
  }
  return { text: [escape('repo' in action ? `${title} in ${action.repo}` : title), ...changes.map(escape)].join('\n'), blocks };
}

// Whether Slack accepts the card as rendered. Sections are split to fit; a body too long to fit in
// the block limit cannot be shown whole, so it is refused before it is stored.
function fits(rendered: { text: string; blocks: unknown[] }): boolean {
  return rendered.blocks.length <= BLOCKS && rendered.text.length <= TEXT;
}

const fields = (row: Row) => ({ proposal: row.id, kind: row.kind, repo: row.repo });

// Intake and the executor apply the same unattended permissions.
export function allowedUnattended(config: Config, action: Action): boolean {
  const rules = config.approvals!.unattended;
  if (!rules?.enabled || action.kind === 'github_pr_comment' || action.kind === 'lead_start' || action.kind === 'lead_starts'
    || action.kind === 'unit_start') return false;
  return !!rules.kinds?.includes(action.kind);
}

// Turns the work's proposal files into stored proposals, then posts every missing card.
// The card pass retries unfinished conversation folders. A job retries its folder on a rerun
// with the same ID. Only these files can propose; nothing in a reply or a tool result is read as a proposal.
export async function collect(config: Config, store: Proposals, client: CardClient,
                              event: { event_id: string; channel: string; thread: string; silent?: boolean }, now = Date.now()) {
  await collectFolder(config, store, client, event, now);
  await reconcile(store, client, now);
}

async function collectFolder(config: Config, store: Proposals, client: CardClient,
                             event: Parameters<typeof collect>[3], now: number): Promise<boolean> {
  const takenAt = Date.now();
  if (store.takeIntake(event.event_id, takenAt)) {
    try {
      return await intake(config, store, client, event, now);
    } finally {
      store.releaseIntake(event.event_id, takenAt);
    }
  }
  return true;
}

async function intake(config: Config, store: Proposals, client: CardClient,
                      event: Parameters<typeof collect>[3], now: number) {
  const approvals = config.approvals!;
  const expires = now + approvals.expire_minutes * 60_000;
  const job = /^job:([^:]+):/.exec(event.event_id)?.[1];
  const quiet = !!config.jobs?.[job ?? '']?.quiet;
  const dir = proposalDir(config, event.event_id);
  for (const { path, intake } of readProposals(dir, config, now)) {
    if ('refused' in intake || !fits(card(draft(intake.content, expires)))) {
      const refused = 'refused' in intake ? intake.refused : 'proposal_too_large_for_card';
      log.warn({ event: 'proposal_refused', event_id: event.event_id, reason: refused });
      try {
        if (!event.silent) {
          const { ts } = await client.chat.postMessage(slackPost(event.channel, `Proposal refused: ${refused}`, event.thread));
          if (!job && (typeof ts !== 'string' || instant(ts) === undefined)) throw new FixedError('slack_send_failed');
        }
        rmSync(path, { force: true });
      } catch (error) {
        log.warn({ event: 'refusal_reply_failed', event_id: event.event_id, ...failure(error) });
      }
      continue;
    }
    const limit = allowedUnattended(config, intake.action) ? approvals.unattended!.max_per_hour : undefined;
    // A quiet job never asks a person to approve a text on GitHub, and a silent run asks them nothing.
    if (limit === undefined && (event.silent || (quiet && intake.action.kind.startsWith('github_')))) {
      log.warn({ event: 'proposal_refused', event_id: event.event_id, reason: 'tap_in_quiet_job' });
      rmSync(path, { force: true });
      continue;
    }
    const added = store.add(event.event_id, intake.content, event, now, expires, limit);
    if (quiet && added?.status === 'approved') store.setCard(added.id, NO_CARD);
    if (added?.status === 'pending' && limit !== undefined) {
      log.warn({ event: 'backstop_hit', backstop: 'unattended_max_per_hour', limit, ...fields(added) });
    }
    rmSync(path, { force: true });
  }
  return !!job || store.finishEvent(event.event_id, dir);
}

// A stored proposal still without a card after this long is logged as an error on each failed try.
const CARD_LATE = 10 * 60_000;

// The timestamp is already durable. A missing link must never cause another post or lookup.
async function savePermalink(store: Proposals, client: CardClient, row: Row, ts: string) {
  if (!row.lookup_permalink || !client.chat.getPermalink) return;
  try {
    const { permalink } = await client.chat.getPermalink({ channel: row.channel, message_ts: ts });
    // URL accepts stray percent signs and silently escapes control characters.
    if (typeof permalink !== 'string' || !/^https:\/\/(?!\/)[^\s\p{Cc}<>|"\\]+$/iu.test(permalink)
      || /%(?![\da-f]{2})/i.test(permalink)) throw new TypeError();
    const url = new URL(permalink);
    if (url.username || url.password) throw new TypeError();
    store.setCardPermalink(row.id, ts, permalink);
  } catch (error) {
    log.warn({ event: 'card_permalink_failed', ...fields(row), ...failure(error) });
  }
}

// Posts every stored card still missing. Returns false when any post failed.
async function reconcile(store: Proposals, client: CardClient, now: number): Promise<boolean> {
  let ok = true;
  for (const row of store.uncarded(now)) {
    const claimedAt = Date.now();
    if (!store.takeCard(row.id, claimedAt)) continue;
    try {
      const posted = await client.chat.postMessage({ channel: row.channel, ...(row.thread ? { thread_ts: row.thread } : {}), ...card(row) });
      if (!posted.ts) throw new FixedError('slack_send_failed');
      store.setCard(row.id, posted.ts);
      log.info({ event: 'proposal_offered', ...fields(row), outcome: row.decided_by === null ? 'awaiting_tap'
        : row.decided_by === UNATTENDED ? 'unattended' : 'approved' });
      await savePermalink(store, client, row, posted.ts);
    } catch (error) {
      ok = false;
      log.warn({ event: 'card_post_failed', ...fields(row), ...failure(error) });
      if (now - row.created_at > CARD_LATE) {
        log.error({ event: 'card_missing', reason: 'card_not_posted', ...fields(row),
          age_seconds: Math.round((now - row.created_at) / 1000) });
      }
      store.releaseCard(row.id, claimedAt);
    }
  }
  return ok;
}

async function cardPass(config: Config, store: Proposals, client: CardClient, running: (id: string) => boolean) {
  let ok = true;
  for (const event of store.pendingEvents()) {
    if (running(event.event_id)) continue;
    try {
      const now = Date.now();
      if (event.expires_at < now) {
        if (store.forgetEvent(event.event_id)) log.error({ event: 'proposal_intake_expired', event_id: event.event_id });
      } else if (!await collectFolder(config, store, client, event, now)) ok = false;
    } catch (error) {
      ok = false;
      logIntakeFailure(event.event_id, error);
    }
  }
  return await reconcile(store, client, Date.now()) && ok;
}

// Reconciles cards at start and then on an interval, independent of conversation traffic, so a
// card whose post failed is posted once Slack recovers. A failed pass doubles the wait up to the
// ceiling. Returns a function that stops the loop.
export function keepCards(config: Config, store: Proposals, client: CardClient, running: (id: string) => boolean,
                          every = 60_000, ceiling = 15 * 60_000): () => void {
  let delay = every;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    const ok = await cardPass(config, store, client, running).catch((error: unknown) => {
      log.error({ event: 'card_pass_failed', ...failure(error) });
      return false;
    });
    delay = ok ? every : Math.min(delay * 2, ceiling);
    if (!stopped) timer = setTimeout(() => void tick(), delay).unref();
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// A stand-in row, to check that a proposal's card fits before the proposal is stored.
const draft = (content: string, expires: number): Row => ({ id: '0'.repeat(32), kind: parse(content).kind, repo: '',
  content, sha256: '0'.repeat(64), channel: '', thread: '', card_ts: null, card_permalink: null, lookup_permalink: null,
  created_at: 0, expires_at: expires, status: 'pending',
  decided_by: null, decided_at: null, unit_state: null, url: null, error: null, shown: null });

// One click on a card. Only an approver in this workspace and app, on the card the runtime posted,
// can decide a pending proposal, once, before it expires. Returns the row when the card must change.
export function decide(config: Config, store: Proposals, body: BlockAction, now = Date.now()): Row | undefined {
  const action = body.actions[0];
  const id = action?.type === 'button' ? action.value ?? '' : '';
  const row = store.get(id);
  let reason: string | undefined;
  if (body.team?.id !== config.workspace) reason = 'wrong_workspace';
  else if (body.api_app_id !== config.app) reason = 'wrong_app';
  else if (!config.approvals?.approvers.includes(body.user.id)) reason = 'not_an_approver';
  else if (!row || row.card_ts !== body.message?.ts || row.channel !== body.channel?.id) reason = 'unknown_card';
  else if (row.status !== 'pending') reason = 'already_decided';
  else if (row.expires_at <= now) reason = 'expired';
  const approve = action?.action_id === 'proposal_approve';
  // A click racing another click loses at the conditional update.
  if (!reason && !store.decide(id, approve ? 'approved' : 'rejected', body.user.id, now)) reason = 'already_decided';
  if (reason) {
    log.warn({ event: 'proposal_click_refused', reason, user: body.user.id, ...row ? fields(row) : {} });
    return reason === 'expired' && store.expire(now).length ? store.get(id) : undefined;
  }
  log.info({ event: 'proposal_decided', ...fields(row!), outcome: approve ? 'approved' : 'rejected' });
  return store.get(id);
}
