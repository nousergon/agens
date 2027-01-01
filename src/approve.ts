import type { BlockAction } from '@slack/bolt';
import { rmSync } from 'node:fs';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { escape, slackPost } from './events.js';
import { approvedDeadline, NO_CARD, parse, proposalDir, readProposals, trackKey, UNATTENDED } from './proposal.js';
import type { Action, Proposals, Row } from './proposal.js';
import { log } from './runtime.js';

// The two Web API methods a card needs, so a test can supply them without a network.
export type CardClient = { chat: {
  postMessage: (args: { channel: string; thread_ts?: string; text: string; blocks?: unknown[]; parse?: 'none' }) => Promise<{ ts?: string }>;
  update: (args: { channel: string; ts: string; text: string; blocks: unknown[] }) => Promise<unknown>;
} };

const titles = { github_issue_comment: 'Comment on a GitHub issue', github_pr_comment: 'Comment on a GitHub pull request',
  github_issue_edit: 'Edit a GitHub issue', github_issue_create: 'Open a GitHub issue', lead_start: 'Start a run of a track lead' };
// Slack's "Escaping text" rule (docs.slack.dev/messaging/formatting-message-text) applies to every
// text object, plain_text included: &, < and > are control characters, sent as &amp;, &lt; and &gt;,
// and Slack decodes the entities for display. So the card displays exactly the raw text that will
// be posted. Slack caps a section's text at 3,000 characters of the escaped string it receives.
const SECTION = 3000;
// Block Kit's limits for one message: 50 blocks, and 4,000 characters of fallback text.
const BLOCKS = 50;
const TEXT = 4000;
// The most lead starts on one card: their ids and hashes still fit in the one element of SECTION characters below them.
const STARTS = 25;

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

const lastDay = (until: string) => new Date(until).toLocaleDateString('en-US',
  { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });

const buttons = (row: Row) => ({ type: 'actions', elements: [
  { type: 'button', action_id: 'proposal_approve', style: 'primary', value: row.id,
    text: { type: 'plain_text', text: 'Approve' } },
  { type: 'button', action_id: 'proposal_reject', style: 'danger', value: row.id,
    text: { type: 'plain_text', text: 'Reject' } },
] });

const identity = (rows: Row[]) => ({ type: 'context', elements: [{ type: 'plain_text', emoji: false,
  text: `${rows.map((row) => `Proposal ${row.id} · sha256 ${row.sha256}`).join('\n')} · expires ${new Date(rows[0]!.expires_at).toISOString()}` }] });

// One card for several lead starts with the same last day: a line for each, with its outcome once decided.
function startsCard(rows: Row[]): { text: string; blocks: unknown[] } {
  const starts = rows.flatMap((row) => {
    const action = parse(row.content);
    return action.kind === 'lead_start' ? [{ row, action }] : [];
  });
  const text = `Start ${starts.length} leads, until ${lastDay(starts[0]!.action.until!)}`;
  const lines = starts.map(({ row, action }) => {
    const line = plain(escape(`${action.name ? `${action.name} · ` : ''}${trackKey(action)}`));
    return row.status === 'pending' ? line
      : { type: 'context', elements: [line.text, { type: 'mrkdwn', text: outcome(row) }] };
  });
  return { text, blocks: [plain(text), ...lines, plain('Each runs only when something in its track needs it.'), identity(rows),
    ...rows.some((row) => row.status === 'pending') ? [buttons(rows[0]!)] : []] };
}

// The card is rendered only from the stored rows, so every version of it shows the stored content.
export function card(...rows: Row[]): { text: string; blocks: unknown[] } {
  if (rows.length > 1) return startsCard(rows);
  const row = rows[0]!;
  const action = parse(row.content);
  const title = action.kind === 'unit_start' ? `Start ${action.unit} on the server` : titles[action.kind];
  const lines = [title];
  if (action.kind === 'unit_start') {
    if (action.why) lines.push(`Why: ${action.why}`);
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
    lines.push(`Until ${lastDay(action.until)}. It runs only when something in the track needs it.`);
  } else if (action.kind === 'lead_start' && (action.runs ?? 1) > 1) {
    lines.push(`Runs: up to ${action.runs}. Each run returns a plan of issue changes.`,
      'After the host applies the plan, the next run waits for a reason or the daily check. A failed run stops the sequence.');
  }
  const content = 'body' in action ? action.body : undefined;
  const body = pieces(content ?? '');
  if (content !== undefined) lines.push(body.length ? 'Body:' : 'Body: (empty)');
  const blocks: unknown[] = [...pieces(lines.join('\n')).map(plain), ...body.map(plain), identity([row])];
  if (row.status === 'pending') {
    blocks.push(buttons(row));
  } else {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: outcome(row) }] });
  }
  return { text: [action.kind === 'unit_start' ? title : `${title} in ${action.repo}`, ...changes.map(escape)].join('\n'), blocks };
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
  if (!rules?.enabled || action.kind === 'github_pr_comment' || action.kind === 'lead_start' || action.kind === 'unit_start') return false;
  return !!rules.kinds?.includes(action.kind);
}

// Turns the work's proposal files into stored proposals, then posts every missing card.
// A file is removed only after its proposal is stored or its refusal is sent, and a card is posted
// from the stored row, so a failed Slack call loses nothing: the next pass retries it. Only these
// files can propose; nothing in a reply or a tool result is read as a proposal.
export async function collect(config: Config, store: Proposals, client: CardClient,
                              event: { event_id: string; channel: string; thread: string }, now = Date.now()) {
  const takenAt = Date.now();
  if (store.takeIntake(event.event_id, takenAt)) {
    try {
      await intake(config, store, client, event, now);
    } finally {
      store.releaseIntake(event.event_id, takenAt);
    }
  }
  await reconcile(store, client, now);
}

async function intake(config: Config, store: Proposals, client: CardClient,
                      event: Parameters<typeof collect>[3], now: number) {
  const approvals = config.approvals!;
  const expires = now + approvals.expire_minutes * 60_000;
  const quiet = !!config.jobs?.[/^job:([^:]+):/.exec(event.event_id)?.[1] ?? '']?.quiet;
  const refusals: { path: string; refused: string }[] = [];
  const settled: string[] = [];
  const files = readProposals(proposalDir(config, event.event_id), config, now);
  store.together(() => {
    for (const { path, intake } of files) {
      if ('refused' in intake || !fits(card(draft(intake.content, expires)))) {
        refusals.push({ path, refused: 'refused' in intake ? intake.refused : 'proposal_too_large_for_card' });
        continue;
      }
      const limit = allowedUnattended(config, intake.action) ? approvals.unattended!.max_per_hour : undefined;
      // A quiet job never asks a person to approve a text on GitHub.
      if (quiet && limit === undefined && intake.action.kind.startsWith('github_')) {
        log.warn({ event: 'proposal_refused', event_id: event.event_id, reason: 'tap_in_quiet_job' });
        settled.push(path);
        continue;
      }
      const added = store.add(event.event_id, intake.content, event, now, expires, limit);
      if (quiet && added?.status === 'approved') store.setCard(added.id, NO_CARD);
      if (added?.status === 'pending' && limit !== undefined) {
        log.warn({ event: 'backstop_hit', backstop: 'unattended_max_per_hour', limit, ...fields(added) });
      }
      settled.push(path);
    }
  });
  for (const path of settled) rmSync(path, { force: true });
  // Replied to only now: a card pass during an earlier wait for Slack would split the starts of one answer.
  for (const { path, refused } of refusals) {
    log.warn({ event: 'proposal_refused', event_id: event.event_id, reason: refused });
    try {
      await client.chat.postMessage(slackPost(event.channel, `Proposal refused: ${refused}`, event.thread));
      rmSync(path, { force: true });
    } catch (error) {
      log.warn({ event: 'refusal_reply_failed', event_id: event.event_id, ...failure(error) });
    }
  }
}

// Lead starts that one intake stored for the same last day share a card, up to STARTS. Any other proposal has its own.
// Starts of a later intake expire later, so they never join an earlier one's card.
function byCard(rows: Row[]): Row[][] {
  const groups = Map.groupBy(rows, (row) => {
    const deadline = row.kind === 'lead_start' && row.event_id ? approvedDeadline(parse(row.content)) : undefined;
    return deadline === undefined ? row.id : JSON.stringify([row.event_id, deadline, row.expires_at]);
  });
  return [...groups.values()].flatMap((group) =>
    Array.from({ length: Math.ceil(group.length / STARTS) }, (_, n) => group.slice(n * STARTS, (n + 1) * STARTS)));
}

// A stored proposal still without a card after this long is logged as an error on each failed try.
const CARD_LATE = 10 * 60_000;

// Posts every stored card still missing. Returns false when any post failed.
async function reconcile(store: Proposals, client: CardClient, now: number): Promise<boolean> {
  let ok = true;
  for (const group of byCard(store.uncarded(now))) {
    const claimedAt = Date.now();
    const rows = store.takeCard(group, claimedAt);
    const row = rows[0];
    if (!row) continue;
    try {
      const posted = await client.chat.postMessage({ channel: row.channel, ...(row.thread ? { thread_ts: row.thread } : {}), ...card(...rows) });
      if (!posted.ts) throw new FixedError('slack_send_failed');
      store.setCard(rows.map(({ id }) => id), posted.ts);
      for (const each of rows) {
        log.info({ event: 'proposal_offered', ...fields(each), outcome: each.status === 'approved' ? 'unattended' : 'awaiting_tap' });
      }
    } catch (error) {
      ok = false;
      for (const each of rows) {
        log.warn({ event: 'card_post_failed', ...fields(each), ...failure(error) });
        if (now - each.created_at > CARD_LATE) {
          log.error({ event: 'card_missing', reason: 'card_not_posted', ...fields(each),
            age_seconds: Math.round((now - each.created_at) / 1000) });
        }
      }
      store.releaseCard(rows, claimedAt);
    }
  }
  return ok;
}

// Reconciles cards at start and then on an interval, independent of conversation traffic, so a
// card whose post failed is posted once Slack recovers. A failed pass doubles the wait up to the
// ceiling. Returns a function that stops the loop.
export function keepCards(store: Proposals, client: CardClient, every = 60_000, ceiling = 15 * 60_000): () => void {
  let delay = every;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    const ok = await reconcile(store, client, Date.now()).catch(() => false);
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
  content, sha256: '0'.repeat(64), channel: '', thread: '', card_ts: null, created_at: 0, expires_at: expires, status: 'pending',
  decided_by: null, decided_at: null, unit_state: null, url: null, error: null, shown: null });

// One click on a card. Only an approver in this workspace and app, on the card the runtime posted,
// can decide the card's pending proposals, once, before they expire. Returns the clicked row when the card must change.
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
  const decided = reason ? [] : store.decide(id, approve ? 'approved' : 'rejected', body.user.id, now);
  if (!decided.length) reason ??= 'already_decided';
  if (reason) {
    log.warn({ event: 'proposal_click_refused', reason, user: body.user.id, ...row ? fields(row) : {} });
    return reason === 'expired' && store.expire(now).length ? store.get(id) : undefined;
  }
  for (const each of decided) log.info({ event: 'proposal_decided', ...fields(each), outcome: approve ? 'approved' : 'rejected' });
  return store.get(id);
}
