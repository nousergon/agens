import { readFileSync } from 'node:fs';
import { card, header, inbox } from './approve.js';
import type { CardClient } from './approve.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { parse, Proposals, UNATTENDED } from './proposal.js';
import type { Action, Row } from './proposal.js';
import { log } from './runtime.js';
import { webClient } from './slack.js';
import { State } from './state.js';

// Performs one action and returns the created item's URL.
export type GitHub = (action: Action, signal: AbortSignal) => Promise<string>;

// GitHub's REST API. A pull request's conversation comments use the issue comments endpoint. A
// 4xx means nothing was written; anything else without a URL back may have written.
export function github(apiUrl: string, token: string): GitHub {
  return async (action, signal) => {
    const [path, payload] = action.kind === 'github_issue_create'
      ? [`/repos/${action.repo}/issues`, { title: action.title, body: action.body, labels: action.labels ?? [] }]
      : [`/repos/${action.repo}/issues/${action.number}/comments`, { body: action.body }];
    let response: Response;
    try {
      response = await fetch(`${apiUrl.replace(/\/$/, '')}${path}`, { method: 'POST', signal, body: JSON.stringify(payload),
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28', 'content-type': 'application/json', 'user-agent': 'agens' } });
    } catch (error) {
      throw new FixedError('github_unconfirmed', error);
    }
    if (response.status >= 400 && response.status < 500) throw new FixedError('github_refused', response);
    const url: unknown = (await response.json().catch(() => ({})) as { html_url?: unknown }).html_url;
    if (!response.ok || typeof url !== 'string' || !/^https:\/\/[^\s<>|]+$/.test(url)) {
      throw new FixedError('github_unconfirmed', response);
    }
    return url;
  };
}

const fields = (row: Row) => ({ proposal: row.id, kind: row.kind, repo: row.repo });

// One pass: expire undecided proposals, then perform each approved one at most once and show its
// outcome on its card. Returns false when any action or card update did not succeed.
export async function act(config: Config, store: Proposals, send: GitHub, client: CardClient,
                          now = Date.now()): Promise<boolean> {
  let ok = true;
  const show = async (row: Row) => {
    if (!row.card_ts) return;
    try {
      await client.chat.update({ channel: row.channel, ts: row.card_ts, ...card(row) });
    } catch (error) {
      ok = false;
      log.warn({ event: 'card_update_failed', ...fields(row), ...failure(error) });
    }
  };
  for (const row of store.expire(now)) {
    log.info({ event: 'proposal_expired', ...fields(row) });
    await show(row);
  }
  for (const row of store.approved()) {
    const action = parse(row.content);
    // Config may have changed since the tap: a repo or inbox removed since then is refused unsent.
    const refusal = !config.approvals!.repos.includes(action.repo) ? 'repo_not_allowed'
      : row.decided_by === UNATTENDED && !inbox(config, action) ? 'unattended_not_allowed' : undefined;
    if (refusal) {
      if (store.refuse(row.id, refusal)) {
        ok = false;
        log.warn({ event: 'action_refused', ...fields(row), reason: refusal });
        await show(store.get(row.id)!);
      }
      continue;
    }
    if (!store.claim(row.id)) continue;
    if (row.decided_by === UNATTENDED) {
      action.body = `${header(config, row)}\n\n${action.body}`;
    }
    let outcome: 'done' | 'failed' | 'delivery_unknown' = 'done';
    let url: string | null = null;
    let cause: ReturnType<typeof failure> | undefined;
    try {
      url = await send(action, AbortSignal.timeout(30_000));
    } catch (error) {
      cause = failure(error);
      outcome = cause.error === 'github_refused' ? 'failed' : 'delivery_unknown';
    }
    const error = outcome === 'done' ? null : outcome === 'failed' ? 'github_refused' : 'delivery_unconfirmed';
    store.finish(row.id, outcome, url, error);
    log.info({ event: 'action_finished', ...fields(row), sha256: row.sha256, decided_by: row.decided_by, outcome, error, cause });
    if (outcome !== 'done') ok = false;
    await show(store.get(row.id)!);
  }
  return ok;
}

function token(path: string): string {
  let value: string | undefined;
  try {
    value = readFileSync(path, 'utf8').trim();
  } catch {
    value = undefined;
  }
  if (!value) throw new FixedError('missing_credential');
  return value;
}

// `agens act`: the only command that reads the write token. Exits 1 unless every action and card update succeeded.
export async function actCommand(config: Config): Promise<boolean> {
  const approvals = config.approvals;
  if (!approvals) throw new FixedError('approvals_not_configured');
  new State(config).close();
  const store = new Proposals(config.state_path);
  try {
    return await act(config, store, github(approvals.github_api_url, token(approvals.github_token_file)), webClient(config));
  } finally {
    store.close();
  }
}
