import type { BlockAction } from '@slack/bolt';
import type { Config } from './config.js';
import { escape, slackPost } from './events.js';
import { parse, proposalDir, readProposals, UNATTENDED } from './proposal.js';
import type { Action, Proposals, Row } from './proposal.js';
import { log } from './runtime.js';

// The two Web API methods a card needs, so a test can supply them without a network.
export type CardClient = { chat: {
  postMessage: (args: { channel: string; thread_ts?: string; text: string; blocks?: unknown[] }) => Promise<{ ts?: string }>;
  update: (args: { channel: string; ts: string; text: string; blocks: unknown[] }) => Promise<unknown>;
} };

const titles = { github_issue_comment: 'Comment on a GitHub issue', github_pr_comment: 'Comment on a GitHub pull request',
  github_issue_create: 'Open a GitHub issue' };
// Slack's "Escaping text" rule (docs.slack.dev/messaging/formatting-message-text) applies to every
// text object, plain_text included: &, < and > are control characters, sent as &amp;, &lt; and &gt;,
// and Slack decodes the entities for display. So the card displays exactly the raw text that will
// be posted. Slack caps a section's text at 3,000 characters of the escaped string it receives.
const SECTION = 3000;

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

function outcome(row: Row): string {
  const by = row.decided_by === UNATTENDED ? 'a track inbox, without a tap' : `<@${row.decided_by}>`;
  switch (row.status) {
    case 'approved': return `Approved by ${by}. Waiting for the executor.`;
    case 'rejected': return `Rejected by ${by}.`;
    case 'expired': return 'Expired without a decision.';
    case 'done': return `Done (approved by ${by}): <${row.url}>`;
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
  const body = pieces(action.body);
  lines.push(body.length ? 'Body:' : 'Body: (empty)');
  const blocks: unknown[] = [plain(lines.map(escape).join('\n')), ...body.map(plain),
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

const fields = (row: Row) => ({ proposal: row.id, kind: row.kind, repo: row.repo });

// A PR comment to a listed track inbox runs without a tap while unattended is on and the hour's
// backstop is not reached. Every other proposal waits for an approver.
export function inbox(config: Config, action: Action): boolean {
  const rules = config.approvals!.unattended;
  return !!rules && rules.enabled && action.kind === 'github_pr_comment' &&
    rules.inboxes.some((listed) => listed.repo === action.repo && listed.number === action.number);
}

function unattended(config: Config, store: Proposals, row: Row, now: number): boolean {
  const rules = config.approvals!.unattended;
  if (!rules || !inbox(config, parse(row.content))) return false;
  if (store.unattendedSince(now - 3_600_000) >= rules.max_per_hour) {
    log.warn({ event: 'backstop_hit', backstop: 'unattended_max_per_hour', limit: rules.max_per_hour, ...fields(row) });
    return false;
  }
  return store.decide(row.id, 'approved', UNATTENDED, now);
}

// Turns the conversation's proposal files into stored proposals and posts one card for each.
// Only these files can propose; nothing in a reply or a tool result is read as a proposal.
export async function collect(config: Config, store: Proposals, client: CardClient,
                              event: { event_id: string; channel: string; thread: string }, now = Date.now()) {
  const approvals = config.approvals!;
  for (const intake of readProposals(proposalDir(config, event.event_id), approvals.repos)) {
    if ('refused' in intake) {
      log.warn({ event: 'proposal_refused', event_id: event.event_id, reason: intake.refused });
      await client.chat.postMessage(slackPost(event.channel, `Proposal refused: ${intake.refused}`, event.thread));
      continue;
    }
    const added = store.add(event.event_id, intake.content, event, now + approvals.expire_minutes * 60_000);
    if (!added) continue;
    const auto = unattended(config, store, added, now);
    const row = store.get(added.id)!;
    const posted = await client.chat.postMessage({ channel: event.channel, thread_ts: event.thread, ...card(row) });
    if (posted.ts) store.setCard(row.id, posted.ts);
    log.info({ event: 'proposal_offered', ...fields(row), outcome: auto ? 'unattended' : 'awaiting_tap' });
  }
}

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
