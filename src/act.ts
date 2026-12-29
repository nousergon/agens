import { readFileSync } from 'node:fs';
import { card, header, inbox } from './approve.js';
import type { CardClient } from './approve.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { parse, Proposals, UNATTENDED, writesEnabled } from './proposal.js';
import type { Action, GitHubAction, Row } from './proposal.js';
import { endedWithin, Fires, retryable, retryMinutes, runWindow, START_WAIT_MS, steps } from './lead.js';
import type { Fire } from './lead.js';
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

// One pass: perform each approved GitHub write at most once and show its outcome on its card. Everything else a card
// or thread shows is `showAll`'s, which only `serve` runs. Returns false when any action or card update did not
// succeed. `gh` is undefined with no write token: an approved GitHub row is then refused unsent.
export async function act(config: Config, store: Proposals, gh: GitHub | undefined, client: CardClient): Promise<boolean> {
  let ok = true;
  const show = async (row: Row) => { if (!await showCard(client, row)) ok = false; };
  for (const row of store.approved('github')) {
    const action = parse(row.content);
    if (action.kind === 'lead_start') continue;
    // Config may have changed since the tap: a repo or inbox removed since then is refused unsent.
    let refusal = !gh ? 'github_token_missing' : !config.approvals!.repos.includes(action.repo) ? 'repo_not_allowed'
      : row.decided_by === UNATTENDED && !inbox(config, action) ? 'unattended_not_allowed' : undefined;
    try {
      refusal ??= await targetRefusal(gh!, action);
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
      url = await gh!.post(action, AbortSignal.timeout(30_000));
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

// True when the card now shows the row; a failed update is logged and retried by a later pass.
async function showCard(client: CardClient, row: Row): Promise<boolean> {
  if (!row.card_ts) return false;
  try {
    await client.chat.update({ channel: row.channel, ts: row.card_ts, ...card(row) });
    return true;
  } catch (error) {
    log.warn({ event: 'card_update_failed', ...fields(row), ...failure(error) });
    return false;
  }
}

// Posts one line in a card's thread. False, logged, when Slack refused it.
async function post(client: CardClient, row: Row, text: string, extra: Record<string, unknown>): Promise<boolean> {
  try {
    await client.chat.postMessage({ channel: row.channel, thread_ts: row.card_ts!, text });
    return true;
  } catch (error) {
    log.warn({ event: 'lead_post_failed', ...fields(row), ...extra, ...failure(error) });
    return false;
  }
}

// How long an approved start may wait for a lead check, or a queued run for the host, before its thread is told.
const LATE_MS = 10 * 60_000;

// Everything a card and its thread must show that needs no write token: expired cards, lead start outcomes, a start
// or run still not begun after LATE_MS, and each step of each run of an approved start, in order, so the person
// learns of every start, success, failure and stop without asking. Only `serve` runs it, in one loop, so one
// process posts every line in order. A line is recorded after Slack accepted it, so a failed post, or a process
// stopped before Slack answered, is posted on a later pass. Returns false when any update or post failed.
export async function showAll(config: Config, store: Proposals, client: CardClient, now = Date.now(),
                              fires?: Fires): Promise<boolean> {
  let ok = true;
  for (const row of store.expire(now)) log.info({ event: 'proposal_expired', ...fields(row) });
  // Expired cards, and lead starts whose outcome the lead unit wrote without a Slack token.
  for (const row of store.unshown(now)) {
    if (await showCard(client, row)) store.setShown(row);
    else ok = false;
  }
  for (const listed of store.lateStarts(now - LATE_MS)) {
    // Read again: a lead check may have taken the start while an earlier line was being posted.
    const row = store.get(listed.id)!;
    if (row.status !== 'approved' || row.shown !== null) continue;
    log.warn({ event: 'lead_start_late', ...fields(row), reason: 'start_not_taken' });
    if (await post(client, row, LATE_START, {})) store.markLate(row.id);
    else ok = false;
  }
  for (const listed of fires?.recentGranted(now) ?? []) {
    const row = store.get(listed.proposal!);
    if (!row?.card_ts) continue;
    // Read again: the host may have taken the run while an earlier line was being posted.
    const run = fires!.get(listed.fire_id)!;
    const posted = JSON.parse(run.posted ?? '[]') as string[];
    const due = steps(run);
    // Queued, unclaimed by any run and not yet failed for it: the host has not taken its start file.
    if (run.status === 'running' && run.run_claimed_at == null && now - run.fired_at > LATE_MS) due.unshift('late');
    for (const step of due.filter((each) => !posted.includes(each))) {
      if (step === 'late') log.warn({ event: 'lead_run_late', ...fields(row), fire: run.fire_id, reason: 'run_not_taken' });
      const text = runLine(row, run, step, fires!, config.leads?.run ? runWindow(config.leads) : undefined);
      if (!await post(client, row, text, { fire: run.fire_id, step })) {
        ok = false;
        break;
      }
      fires!.addPosted(run.fire_id, step);
    }
  }
  return ok;
}

const LATE_START = 'Approved more than 10 minutes ago, but no lead check has taken this start yet, so no run has begun. '
  + 'The host\'s lead check may not be running.';

// One line on a run, in Slack's escaped text: the fixed codes and the bot's pull request address need no escaping
// beyond the angle brackets of a link.
function runLine(row: Row, run: Fire, step: string, fires: Fires, withinMs: number | undefined): string {
  const action = parse(row.content);
  const runs = action.kind === 'lead_start' ? action.runs ?? 1 : 1;
  const history = fires.ofProposal(row.id);
  const prior = history.slice(0, history.findIndex((each) => each.fire_id === run.fire_id));
  const isRetry = (each: Fire) => each.retry_of != null;
  const n = prior.filter((each) => !isRetry(each)).length + (isRetry(run) ? 0 : 1);
  const which = `Run ${n} of ${runs} on ${run.track}`;
  const [kind] = step.split(':', 1);
  switch (kind) {
    case 'started': return `${which} started.`;
    case 'applied':
    case 'planned':
    case 'opened': {
      const result = kind === 'applied' ? 'finished. The host applied its issue plan'
        : kind === 'planned' ? 'finished. The host recorded its issue plan and wrote nothing (record mode)'
        : run.outcome && run.outcome !== 'opened' ? `opened <${run.outcome}>` : 'opened its pull request';
      return `${which} ${result}. ${kind === 'planned' && n < runs ? 'No further run starts until a new approval.'
        : n >= runs ? 'That was the last approved run.'
        : withinMs === undefined || endedWithin(run, withinMs) ? 'The next starts within five minutes while the track has open items.'
          : 'It ran past its deadline, so no further run starts until a new approval.'}`;
    }
    case 'late': return `${which} has not begun 10 minutes after it was queued: the host has not taken it. `
      + `It fails by itself ${START_WAIT_MS / 60_000} minutes after queueing if no run takes it.`;
    case 'failed': {
      const detail = run.error_detail ? `: ${run.error_detail}` : '';
      const child = history.find((each) => each.retry_of === run.fire_id);
      const retry = child?.retry_number ?? child?.pending_retry;
      const retries = history.filter(isRetry).length;
      const minutes = retry != null ? retryMinutes(retry - 1)
        : withinMs !== undefined && retryable(run, withinMs) ? retryMinutes(retries) : undefined;
      const next = minutes === undefined ? 'No further run starts until a new approval.'
        : `Eligible for a retry under this approval after ${minutes} minutes.`;
      return `${which} failed (${run.error ?? 'unknown'}${detail}). ${next}`;
    }
    default: return `${which} stopped reporting (deadline passed). No further run starts until a new approval.`;
  }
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

// `serve` shows cards and threads on its own, every `every` ms after the last pass ended, so passes never overlap and
// a deployment needs no scheduled `agens act` for them. Returns a function that stops the loop.
export function keepShowing(config: Config, client: CardClient, every = 60_000): () => Promise<void> {
  const store = new Proposals(config.state_path);
  const fires = config.leads ? new Fires(config.state_path) : undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pass: Promise<void> = Promise.resolve();
  const tick = () => {
    pass = showAll(config, store, client, Date.now(), fires).then(() => undefined, (error: unknown) => {
      log.warn({ event: 'show_failed', ...failure(error) });
    }).then(() => {
      if (!stopped) timer = setTimeout(tick, every).unref();
    });
  };
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pass;
    fires?.close();
    store.close();
  };
}

// `agens act`: the only command that reads the write token. Exits 1 unless every action and card update succeeded.
export async function actCommand(config: Config): Promise<boolean> {
  const approvals = config.approvals;
  if (!approvals) throw new FixedError('approvals_not_configured');
  new State(config).close();
  const store = new Proposals(config.state_path);
  try {
    // With no write token, only lead starts are proposed: act shows their outcomes and refuses any GitHub row unsent.
    const client = writesEnabled(config) ? github(approvals.github_api_url, token(approvals.github_token_file!)) : undefined;
    return await act(config, store, client, webClient(config));
  } finally {
    store.close();
  }
}
