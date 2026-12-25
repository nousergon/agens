import { readFileSync } from 'node:fs';
import { card, header, inbox } from './approve.js';
import type { CardClient } from './approve.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { parse, Proposals, UNATTENDED } from './proposal.js';
import type { Action, GitHubAction, Row } from './proposal.js';
import { log } from './runtime.js';
import { webClient } from './slack.js';
import { State } from './state.js';

// post performs one action and returns the created item's URL. target reads whether an issue
// number is an issue or a pull request, which share one number space and one comments endpoint.
export type GitHub = {
  post: (action: GitHubAction, signal: AbortSignal) => Promise<string>;
  target: (repo: string, number: number, signal: AbortSignal) => Promise<'issue' | 'pull_request' | 'missing'>;
};

// GitHub's REST API. A 4xx to a write means nothing was written; anything else without a URL back
// may have written.
export function github(apiUrl: string, token: string): GitHub {
  const request = async (method: 'GET' | 'POST', path: string, signal: AbortSignal, payload?: object) => {
    try {
      return await fetch(`${apiUrl.replace(/\/$/, '')}${path}`, { method, signal,
        ...payload ? { body: JSON.stringify(payload) } : {},
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28', 'content-type': 'application/json', 'user-agent': 'agens' } });
    } catch (error) {
      throw new FixedError('github_unconfirmed', error);
    }
  };
  // An issue that is a pull request carries a pull_request key (GitHub REST, "Get an issue").
  const target: GitHub['target'] = async (repo, number, signal) => {
    const response = await request('GET', `/repos/${repo}/issues/${number}`, signal);
    if (response.status === 404 || response.status === 410) return 'missing';
    const issue: unknown = response.ok ? await response.json().catch(() => null) : null;
    if (typeof issue !== 'object' || issue === null) throw new FixedError('github_unconfirmed', response);
    return 'pull_request' in issue && issue.pull_request != null ? 'pull_request' : 'issue';
  };
  const post: GitHub['post'] = async (action, signal) => {
    const response = action.kind === 'github_issue_create'
      ? await request('POST', `/repos/${action.repo}/issues`, signal,
        { title: action.title, body: action.body, labels: action.labels ?? [] })
      : await request('POST', `/repos/${action.repo}/issues/${action.number}/comments`, signal, { body: action.body });
    if (response.status >= 400 && response.status < 500) throw new FixedError('github_refused', response);
    const url: unknown = (await response.json().catch(() => ({})) as { html_url?: unknown }).html_url;
    if (!response.ok || typeof url !== 'string' || !/^https:\/\/[^\s<>|]+$/.test(url)) {
      throw new FixedError('github_unconfirmed', response);
    }
    return url;
  };
  return { post, target };
}

// A comment goes only to the type of item it was proposed for. Undefined means the check passed;
// a failed read leaves the row approved for the next run, unsent.
async function targetRefusal(gh: GitHub, action: Action): Promise<string | undefined> {
  if (action.kind === 'github_issue_create' || action.kind === 'lead_start') return undefined;
  const found = await gh.target(action.repo, action.number, AbortSignal.timeout(30_000));
  const wanted = action.kind === 'github_pr_comment' ? 'pull_request' : 'issue';
  return found === 'missing' ? 'target_not_found' : found === wanted ? undefined : 'target_type_mismatch';
}

const fields = (row: Row) => ({ proposal: row.id, kind: row.kind, repo: row.repo });

// One pass: expire undecided proposals, then perform each approved one at most once and show its
// outcome on its card. Returns false when any action or card update did not succeed.
export async function act(config: Config, store: Proposals, gh: GitHub, client: CardClient,
                          now = Date.now()): Promise<boolean> {
  let ok = true;
  // True when the card now shows the row.
  const show = async (row: Row): Promise<boolean> => {
    if (!row.card_ts) return false;
    try {
      await client.chat.update({ channel: row.channel, ts: row.card_ts, ...card(row) });
      return true;
    } catch (error) {
      ok = false;
      log.warn({ event: 'card_update_failed', ...fields(row), ...failure(error) });
      return false;
    }
  };
  for (const row of store.expire(now)) {
    log.info({ event: 'proposal_expired', ...fields(row) });
    await show(row);
  }
  for (const row of store.approved('github')) {
    const action = parse(row.content);
    if (action.kind === 'lead_start') continue;
    // Config may have changed since the tap: a repo or inbox removed since then is refused unsent.
    let refusal = !config.approvals!.repos.includes(action.repo) ? 'repo_not_allowed'
      : row.decided_by === UNATTENDED && !inbox(config, action) ? 'unattended_not_allowed' : undefined;
    try {
      refusal ??= await targetRefusal(gh, action);
    } catch (error) {
      ok = false;
      log.warn({ event: 'target_check_failed', ...fields(row), ...failure(error) });
      continue;
    }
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
      url = await gh.post(action, AbortSignal.timeout(30_000));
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
  // The lead unit has no Slack token, so its outcomes reach their cards here.
  for (const row of store.unshown(now)) {
    if (await show(row)) store.setShown(row);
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
    // With no write token, only lead starts are ever proposed: act only shows their outcomes.
    const client = approvals.github_token_file ? github(approvals.github_api_url, token(approvals.github_token_file))
      : unwritable;
    return await act(config, store, client, webClient(config));
  } finally {
    store.close();
  }
}

// The GitHub client of an `act` with no write token: any write it is asked for fails closed.
const unwritable: GitHub = {
  post: () => Promise.reject(new FixedError('missing_credential')),
  target: () => Promise.reject(new FixedError('missing_credential')),
};
