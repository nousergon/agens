import type { BlockAction } from '@slack/bolt';
import { rmSync } from 'node:fs';
import type { Config } from './config.js';
import { failure } from './errors.js';
import { escape, slackPost } from './events.js';
import { parse, proposalDir, readProposals, trackKey, UNATTENDED, writesEnabled } from './proposal.js';
import type { Action, Proposals, Row } from './proposal.js';
import { log } from './runtime.js';

// The two Web API methods a card needs, so a test can supply them without a network.
export type CardClient = { chat: {
  postMessage: (args: { channel: string; thread_ts?: string; text: string; blocks?: unknown[] }) => Promise<{ ts?: string }>;
  update: (args: { channel: string; ts: string; text: string; blocks: unknown[] }) => Promise<unknown>;
} };

const titles = { github_issue_comment: 'Comment on a GitHub issue', github_pr_comment: 'Comment on a GitHub pull request',
  github_issue_create: 'Open a GitHub issue', github_issue_edit: 'Edit a GitHub issue',
  lead_start: 'Start a run of a track lead' };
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

// The header comment an unattended post carries, so no reader takes it for a person's approval.
export function header(config: Config, row: Row): string {
  const { tag, attribution } = config.approvals!.unattended!;
  return `${tag} ${row.id} · hash ${row.sha256} · ${attribution}`;
}

export function outcome(row: Row): string {
  const by = row.decided_by !== UNATTENDED ? `<@${row.decided_by}>`
    : row.kind === 'github_pr_comment' ? 'a track inbox, without a tap' : 'the unattended issue policy, without a tap';
  switch (row.status) {
    case 'approved': return `Approved by ${by}. Waiting for the ${row.kind === 'lead_start' ? 'lead unit' : 'executor'}.`;
    case 'rejected': return `Rejected by ${by}.`;
    case 'expired': return 'Expired without a decision.';
    case 'done': return row.url ? `Done (approved by ${by}): <${row.url}>` : `Done (approved by ${by}).`;
    case 'failed': return `Failed: ${row.error}. Nothing was written.`;
    default: return `Outcome unknown: ${row.error}. Not retried; check the target before proposing again.`;
  }
}

// The card is rendered only from the stored row, so every version of it shows the stored content.
export function card(row: Row): { text: string; blocks: unknown[] } {
  const action = parse(row.content);
  const lines = [titles[action.kind], `Repository: ${action.repo}`];
  if (action.kind === 'github_issue_create') {
    // One label per line, so a comma inside a label cannot pass for two labels.
    const labels = action.labels ?? [];
    lines.push(`Title: ${action.title}`, ...labels.length ? labels.map((label) => `Label: ${label}`) : ['Labels: none']);
  } else {
    lines.push(`Number: ${action.number}`);
  }
  if (action.kind === 'github_issue_edit') {
    const added = action.labels_add ?? [];
    const removed = action.labels_remove ?? [];
    lines.push(...added.length ? added.map((label) => `Label to add: ${label}`) : [],
      ...removed.length ? removed.map((label) => `Label to remove: ${label}`) : []);
  }
  // A lead start carries no text: the card names the track, and the run reads its own instructions.
  if (action.kind === 'lead_start' && (action.runs ?? 1) > 1) {
    lines.push(`Runs: up to ${action.runs}. Each run returns a plan of issue changes.`,
      'The next run can start once the host confirms it applied the plan. A failed run stops the sequence.');
  }
  const body = action.kind === 'lead_start' ? []
    : pieces(action.kind === 'github_issue_edit' ? action.body ?? '' : action.body);
  if (action.kind !== 'lead_start' && (action.kind !== 'github_issue_edit' || action.body !== undefined)) {
    lines.push(body.length ? 'Body:' : 'Body: (empty)');
  }
  const blocks: unknown[] = [...pieces(lines.join('\n')).map(plain), ...body.map(plain),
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
  return { text: `${titles[action.kind]} in ${action.repo}`, blocks };
}

// Whether Slack accepts the card as rendered. Sections are split to fit; a body too long to fit in
// the block limit cannot be shown whole, so it is refused before it is stored.
function fits(rendered: { text: string; blocks: unknown[] }): boolean {
  return rendered.blocks.length <= BLOCKS && rendered.text.length <= TEXT;
}

const fields = (row: Row) => ({ proposal: row.id, kind: row.kind, repo: row.repo });

// A PR comment to a listed track inbox runs without a tap while unattended is on and the hour's
// backstop is not reached.
function inbox(config: Config, action: Action): boolean {
  const rules = config.approvals!.unattended;
  return !!rules && rules.enabled && action.kind === 'github_pr_comment' &&
    rules.inboxes.some((listed) => listed.repo === action.repo && listed.number === action.number);
}

// Whether this proposal's kind may run without a tap under the current config: a listed PR-comment inbox,
// or an issue kind in `kinds` on a repo still in `repos`. `lead_start` is never listed.
export function unattendedAllowed(config: Config, action: Action): boolean {
  const rules = config.approvals!.unattended;
  if (!rules || !rules.enabled || action.kind === 'lead_start') return false;
  if (inbox(config, action)) return true;
  return action.kind !== 'github_pr_comment' && config.approvals!.repos.includes(action.repo)
    && (rules.kinds ?? []).includes(action.kind);
}

function unattended(config: Config, store: Proposals, row: Row, now: number): boolean {
  const rules = config.approvals!.unattended;
  if (!rules || !unattendedAllowed(config, parse(row.content))) return false;
  if (store.unattendedSince(now - 3_600_000) >= rules.max_per_hour) {
    log.warn({ event: 'backstop_hit', backstop: 'unattended_max_per_hour', limit: rules.max_per_hour, ...fields(row) });
    return false;
  }
  return store.decide(row.id, 'approved', UNATTENDED, now);
}

// Turns the conversation's proposal files into stored proposals, then posts every missing card.
// A file is removed only after its proposal is stored or its refusal is sent, and a card is posted
// from the stored row, so a failed Slack call loses nothing: the next pass retries it. Only these
// files can propose; nothing in a reply or a tool result is read as a proposal.
export async function collect(config: Config, store: Proposals, client: CardClient,
                              event: { event_id: string; channel: string; thread: string }, now = Date.now()) {
  const approvals = config.approvals!;
  const expires = now + approvals.expire_minutes * 60_000;
  for (const { path, intake } of readProposals(proposalDir(config, event.event_id), approvals.repos,
    (config.leads?.tracks ?? []).map(trackKey), writesEnabled(config))) {
    const refused = 'refused' in intake ? intake.refused
      : fits(card(draft(intake.content, expires))) ? undefined : 'proposal_too_large_for_card';
    if (refused) {
      log.warn({ event: 'proposal_refused', event_id: event.event_id, reason: refused });
      try {
        await client.chat.postMessage(slackPost(event.channel, `Proposal refused: ${refused}`, event.thread));
        rmSync(path, { force: true });
      } catch (error) {
        log.warn({ event: 'refusal_reply_failed', event_id: event.event_id, ...failure(error) });
      }
      continue;
    }
    const added = store.add(event.event_id, (intake as { content: string }).content, event, now, expires);
    rmSync(path, { force: true });
    if (added) unattended(config, store, added, now);
  }
  await reconcile(store, client, now);
}

// Rows whose card is being posted by this process, so concurrent passes post each card once.
const posting = new Set<string>();
// A stored proposal still without a card after this long is logged as an error on each failed try.
const CARD_LATE = 10 * 60_000;

// Posts every stored card still missing. Returns false when any post failed.
async function reconcile(store: Proposals, client: CardClient, now: number): Promise<boolean> {
  let ok = true;
  for (const row of store.uncarded(now)) {
    if (posting.has(row.id)) continue;
    posting.add(row.id);
    try {
      const posted = await client.chat.postMessage({ channel: row.channel, thread_ts: row.thread, ...card(row) });
      if (posted.ts) store.setCard(row.id, posted.ts);
      log.info({ event: 'proposal_offered', ...fields(row), outcome: row.status === 'approved' ? 'unattended' : 'awaiting_tap' });
    } catch (error) {
      ok = false;
      log.warn({ event: 'card_post_failed', ...fields(row), ...failure(error) });
      if (now - row.created_at > CARD_LATE) {
        log.error({ event: 'card_missing', reason: 'card_not_posted', ...fields(row),
          age_seconds: Math.round((now - row.created_at) / 1000) });
      }
    } finally {
      posting.delete(row.id);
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
  decided_by: null, decided_at: null, url: null, error: null, shown: null,
  handoff: null, handoff_dir: null, outcome_shown: null, outcome_claim: null, outcome_claim_at: null });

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
