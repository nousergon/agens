import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { card, header, outcome as outcomeText, unattendedAllowed } from './approve.js';
import type { CardClient } from './approve.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { HOST_WRITE_FAILED, hostWritePath, parse, Proposals, UNATTENDED } from './proposal.js';
import { parseWriteOutcome, readOutcome } from './lead-files.js';
import type { Action, GitHubAction, Row } from './proposal.js';
import { Fires, inTime, START_WAIT_MS, steps } from './lead.js';
import type { Fire } from './lead.js';
import { log } from './runtime.js';
import { webClient } from './slack.js';
import { State } from './state.js';

// post performs one action and returns the created item's URL. target reads whether an issue
// number is an issue or a pull request, which share one number space and one comments endpoint.
export type GitHub = {
  post: (action: GitHubAction, signal: AbortSignal) => Promise<string | null>;
  target: (repo: string, number: number, signal: AbortSignal) => Promise<'issue' | 'pull_request' | 'missing'>;
};

// GitHub's REST API. A 4xx to a write means nothing was written; anything else without a URL back
// may have written.
export function github(apiUrl: string, token: string): GitHub {
  const request = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, signal: AbortSignal, payload?: object) => {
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
    if (!issue || typeof issue !== 'object' || !('number' in issue) || issue.number !== number) {
      throw new FixedError('github_unconfirmed', response);
    }
    if (!('pull_request' in issue)) return 'issue';
    if (!issue.pull_request || typeof issue.pull_request !== 'object' || Array.isArray(issue.pull_request)) {
      throw new FixedError('github_unconfirmed', response);
    }
    return 'pull_request';
  };
  const post: GitHub['post'] = async (action, signal) => {
    if (action.kind === 'github_issue_edit') {
      if (invalidRemoval(action)) throw new FixedError('github_refused');
      const path = `/repos/${action.repo}/issues/${action.number}`;
      // GitHub's add/remove label endpoints change only those labels, not a snapshot of all labels.
      // Any failure after a successful step may have left a partial edit.
      let changed = false;
      const edit = async (method: 'PATCH' | 'POST' | 'DELETE', url: string, payload?: object) => {
        const response = await request(method, url, signal, payload);
        if (!changed && response.status >= 400 && response.status < 500) throw new FixedError('github_refused', response);
        if (!response.ok) throw new FixedError('github_unconfirmed', response);
        changed = true;
        return response;
      };
      for (const label of action.labels_remove ?? []) {
        await edit('DELETE', `${path}/labels/${encodeURIComponent(label)}`);
      }
      if (action.labels_add?.length) await edit('POST', `${path}/labels`, { labels: action.labels_add });
      // Label endpoints return labels, not an issue URL.
      if (action.body === undefined) return null;
      return resultUrl(await edit('PATCH', path, { body: action.body }));
    }
    const response = action.kind === 'github_issue_create'
      ? await request('POST', `/repos/${action.repo}/issues`, signal,
        { title: action.title, body: action.body, labels: action.labels ?? [] })
      : await request('POST', `/repos/${action.repo}/issues/${action.number}/comments`, signal, { body: action.body });
    if (response.status >= 400 && response.status < 500) throw new FixedError('github_refused', response);
    return resultUrl(response);
  };
  return { post, target };
}

async function resultUrl(response: Response): Promise<string> {
  const result: unknown = await response.json().catch(() => null);
  const url = result && typeof result === 'object' && 'html_url' in result ? result.html_url : null;
  if (!response.ok || typeof url !== 'string' || !/^https:\/\/[^\s<>|]+$/.test(url)) {
    throw new FixedError('github_unconfirmed', response);
  }
  return url;
}

// A comment goes only to the type of item it was proposed for. Undefined means the check passed;
// a failed read leaves the row approved for the next run, unsent.
async function targetRefusal(gh: GitHub, action: Action): Promise<string | undefined> {
  if (action.kind === 'github_issue_create' || action.kind === 'lead_start') return undefined;
  const found = await gh.target(action.repo, action.number, AbortSignal.timeout(30_000));
  const wanted = action.kind === 'github_pr_comment' ? 'pull_request' : 'issue';
  return found === 'missing' ? 'target_not_found' : found === wanted ? undefined : 'target_type_mismatch';
}

// URL parsers resolve these as path segments even after encodeURIComponent.
const invalidRemoval = (action: GitHubAction) => action.kind === 'github_issue_edit'
  && action.labels_remove?.some((label) => label === '.' || label === '..');

const fields = (row: Row) => ({ proposal: row.id, kind: row.kind, repo: row.repo });

// One pass: perform approved GitHub writes or hand them to the host, then reconcile host outcomes.
export async function act(config: Config, store: Proposals, gh: GitHub | undefined, client: CardClient,
                          now = Date.now()): Promise<boolean> {
  const outPath = hostWritePath(config);
  let ok = true;
  const show = async (row: Row) => { if (!await showCard(client, row)) ok = false; };
  for (const row of store.approved('github')) {
    const action = parse(row.content);
    if (action.kind === 'lead_start') continue;
    // Config may have changed since the tap: a repo or inbox removed since then is refused unsent.
    let refusal = !config.approvals!.repos.includes(action.repo) ? 'repo_not_allowed'
      : row.decided_by === UNATTENDED && !unattendedAllowed(config, action) ? 'unattended_not_allowed'
      : !outPath && !gh ? 'github_token_missing' : undefined;
    if (invalidRemoval(action)) {
      refusal ??= 'invalid_label_removal';
    }
    try {
      if (!outPath && !refusal) refusal = await targetRefusal(gh!, action);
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
    const attribution = row.decided_by === UNATTENDED ? header(config, row) : undefined;
    if (outPath) {
      if (!queueWrite(store, row, outPath, action, attribution, now)) ok = false;
      continue;
    }
    if (!store.claim(row.id)) continue;
    if (attribution !== undefined && action.body !== undefined) action.body = `${attribution}\n\n${action.body}`;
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
  const shown = await showWrites(store, client);
  return reportLateWrites(store, now) && shown && ok;
}

// The host must check target_type before applying a numbered action, and add attribution outside the plan's body.
function queueWrite(store: Proposals, row: Row, outPath: string, action: GitHubAction, attribution: string | undefined,
                    now: number): boolean {
  const { kind, repo, ...content } = action;
  const planKind = kind === 'github_issue_create' ? 'create_issue' : kind === 'github_issue_edit' ? 'edit_issue' : 'comment';
  const request = {
    write: row.id, repo,
    action: { kind: planKind, ...content, ...action.kind === 'github_issue_create' ? { labels: action.labels ?? [] } : {} },
    ...'number' in content ? { target_type: kind === 'github_pr_comment' ? 'pull_request' : 'issue' } : {},
    attribution,
  };
  let stage: string | undefined;
  let reserved = false;
  try {
    mkdirSync(outPath, { recursive: true, mode: 0o700 });
    stage = mkdtempSync(join(outPath, '.write-'));
    const file = join(stage, 'request');
    writeFileSync(file, JSON.stringify(request) + '\n', { mode: 0o600, flush: true });
    reserved = store.claimHostWrite(row.id, outPath, now);
    if (!reserved) return true;
    // Atomic publication without replacing a destination. Once reserved, never publish again: the host may have
    // taken the file already. A crash in this window is reported as an unknown outcome, not retried.
    linkSync(file, join(outPath, `write-${row.id}.json`));
  } catch (error) {
    if (reserved) store.finishHostWrite(row.id, 'delivery_unknown', null, 'write_not_published');
    log.warn({ event: 'write_queue_failed', ...fields(row), ...failure(error) });
    return false;
  } finally {
    if (stage) rmSync(stage, { recursive: true, force: true });
  }
  log.info({ event: 'write_queued', ...fields(row) });
  return true;
}

async function showWrites(store: Proposals, client: CardClient): Promise<boolean> {
  let ok = true;
  for (const write of store.hostWrites()) {
    if (write.status === 'approved') {
      let text: string | undefined;
      try {
        text = readOutcome(write.path, write.id);
      } catch (error) {
        if (store.hostWarning(write.id, 'write_outcome_unread')) {
          log.warn({ event: 'write_outcome_unread', ...fields(write), ...failure(error) });
        }
        ok = false;
        continue;
      }
      if (text === undefined) continue;
      const result = parseWriteOutcome(text, write.id);
      if (!result) {
        if (store.hostWarning(write.id, 'write_outcome_invalid')) log.warn({ event: 'write_outcome_invalid', ...fields(write) });
        ok = false;
        continue;
      }
      const status = result.outcome;
      const error = status === 'failed' ? HOST_WRITE_FAILED : null;
      if (store.finishHostWrite(write.id, status, result.outcome === 'done' ? result.url ?? null : null, error)) {
        log.info({ event: 'action_finished', ...fields(write), outcome: status, error });
        if (error) ok = false;
      }
    }
    const row = store.get(write.id)!;
    if (!row.card_ts) { ok = false; continue; }
    if (!store.claimHostNotice(row.id, Date.now())) continue;
    try {
      if (await showCard(client, row) && await post(client, row, outcomeText(row), {}, 'write_post_failed')) store.setShown(row);
      else ok = false;
    } finally {
      store.retryHostNotice(row.id);
    }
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
async function post(client: CardClient, row: Row, text: string, extra: Record<string, unknown>,
                    event = 'lead_post_failed'): Promise<boolean> {
  try {
    await client.chat.postMessage({ channel: row.channel, thread_ts: row.card_ts!, text });
    return true;
  } catch (error) {
    log.warn({ event, ...fields(row), ...extra, ...failure(error) });
    return false;
  }
}

// How long an approved start may wait for a lead check, or a queued run for the host, before its thread is told.
const LATE_MS = 10 * 60_000;

function reportLateWrites(store: Proposals, now: number): boolean {
  const late = store.lateWrites(now - LATE_MS);
  for (const row of late) {
    if (row.error === null && store.hostWarning(row.id, 'write_overdue')) log.warn({ event: 'write_overdue', ...fields(row) });
  }
  return late.length === 0;
}

// Everything a card and its thread must show that needs no write token: expired cards, lead start outcomes, a start
// or run still not begun after LATE_MS, and each step of each run of an approved start, in order, so the person
// learns of every start, success, failure and stop without asking. Only `serve` runs it, in one loop, so one
// process posts every line in order. A line is recorded after Slack accepted it, so a failed post, or a process
// stopped before Slack answered, is posted on a later pass. Returns false when any update or post failed.
export async function showAll(config: Config, store: Proposals, client: CardClient, now = Date.now(),
                              fires?: Fires): Promise<boolean> {
  let ok = true;
  for (const row of store.expire(now)) log.info({ event: 'proposal_expired', ...fields(row) });
  if (!reportLateWrites(store, now)) ok = false;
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
      const text = runLine(row, run, step, fires!, !!config.leads?.run && run.ended_at !== null && !inTime(config.leads, run));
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
function runLine(row: Row, run: Fire, step: string, fires: Fires, late: boolean): string {
  const action = parse(row.content);
  const runs = action.kind === 'lead_start' ? action.runs ?? 1 : 1;
  const n = fires.ofProposal(row.id).findIndex((each) => each.fire_id === run.fire_id) + 1;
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
        : !late ? 'The next starts within five minutes while the track has open items.'
          : 'It ran past its deadline, so no further run starts until a new approval.'}`;
    }
    case 'late': return `${which} has not begun 10 minutes after it was queued: the host has not taken it. `
      + `It fails by itself ${START_WAIT_MS / 60_000} minutes after queueing if no run takes it.`;
    case 'failed': {
      const detail = run.error_detail ? `: ${run.error_detail}` : '';
      return `${which} failed (${run.error ?? 'unknown'}${detail}). No further run starts until a new approval.`;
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
    const client = approvals.github_token_file ? github(approvals.github_api_url, token(approvals.github_token_file)) : undefined;
    return await act(config, store, client, webClient(config));
  } finally {
    store.close();
  }
}
