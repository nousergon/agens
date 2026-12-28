import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { card, header, outcome as outcomeText, unattendedAllowed } from './approve.js';
import type { CardClient } from './approve.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { parse, Proposals, UNATTENDED } from './proposal.js';
import type { Action, GitHubAction, Row } from './proposal.js';
import { Fires, inTime, START_WAIT_MS, steps } from './lead.js';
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
  const request = async (method: 'GET' | 'POST' | 'PATCH', path: string, signal: AbortSignal, payload?: object) => {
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
    let response;
    if (action.kind === 'github_issue_create') {
      response = await request('POST', `/repos/${action.repo}/issues`, signal,
        { title: action.title, body: action.body, labels: action.labels ?? [] });
    } else if (action.kind === 'github_issue_edit') {
      let labels: string[] | undefined;
      if (action.labels_add?.length || action.labels_remove?.length) {
        const current = await request('GET', `/repos/${action.repo}/issues/${action.number}`, signal);
        const issue: unknown = current.ok ? await current.json().catch(() => null) : null;
        const listed = typeof issue === 'object' && issue !== null && 'labels' in issue
          ? (issue as { labels?: unknown }).labels : undefined;
        if (current.status >= 400 && current.status < 500) throw new FixedError('github_refused', current);
        if (!Array.isArray(listed)) throw new FixedError('github_unconfirmed', current);
        const names = listed.flatMap((label) => typeof label === 'string' ? [label]
          : typeof label === 'object' && label !== null && 'name' in label && typeof label.name === 'string'
            ? [label.name] : []);
        const remove = new Set(action.labels_remove ?? []);
        labels = [...new Set([...names.filter((name) => !remove.has(name)), ...(action.labels_add ?? [])])];
      }
      response = await request('PATCH', `/repos/${action.repo}/issues/${action.number}`, signal,
        { ...action.body !== undefined ? { body: action.body } : {}, ...labels !== undefined ? { labels } : {} });
    } else {
      response = await request('POST', `/repos/${action.repo}/issues/${action.number}/comments`, signal,
        { body: action.body });
    }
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

// One action in the lead plan's shape, which the host applies from the write file.
function planAction(action: GitHubAction) {
  if (action.kind === 'github_issue_create') {
    return { kind: 'create_issue', title: action.title, body: action.body, labels: action.labels ?? [] };
  }
  if (action.kind === 'github_issue_edit') {
    return { kind: 'edit_issue', number: action.number,
      ...action.body !== undefined ? { body: action.body } : {},
      ...action.labels_add !== undefined ? { labels_add: action.labels_add } : {},
      ...action.labels_remove !== undefined ? { labels_remove: action.labels_remove } : {} };
  }
  return { kind: 'comment', number: action.number, body: action.body };
}

function attribute(config: Config, row: Row, action: GitHubAction): void {
  if (row.decided_by !== UNATTENDED) return;
  if (action.kind === 'github_issue_edit') {
    if (action.body !== undefined) action.body = `${header(config, row)}\n\n${action.body}`;
  } else {
    action.body = `${header(config, row)}\n\n${action.body}`;
  }
}

// Reads the host's outcome file for one write. Only a small regular file is read; a link is refused.
function readWriteOutcome(outPath: string, id: string):
  { kind: 'none' } | { kind: 'invalid'; error: string } |
  { kind: 'outcome'; outcome: 'done' | 'failed'; url: string | null; error: string | null } {
  for (const name of [`outcome-${id}.json`, `write-outcome-${id}.json`]) {
    const path = join(outPath, name);
    let text: string | undefined;
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const seen = fstatSync(fd);
      if (!seen.isFile() || seen.size > 4096) return { kind: 'invalid', error: 'write_outcome_refused' };
      const buffer = Buffer.alloc(4097);
      const size = readSync(fd, buffer, 0, buffer.length, 0);
      if (size > 4096) return { kind: 'invalid', error: 'write_outcome_refused' };
      text = buffer.subarray(0, size).toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return { kind: 'invalid', error: 'write_outcome_unread' };
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    let value: unknown;
    try { value = JSON.parse(text); } catch { return { kind: 'invalid', error: 'write_outcome_invalid' }; }
    if (typeof value !== 'object' || value === null) return { kind: 'invalid', error: 'write_outcome_invalid' };
    const record = value as Record<string, unknown>;
    const ref = record.write ?? record.proposal ?? record.id;
    if (ref !== id) return { kind: 'invalid', error: 'write_outcome_invalid' };
    const result = record.outcome ?? record.status ?? record.result;
    if (['done', 'applied', 'ok', 'success', 'opened'].includes(String(result))) {
      const url = record.url ?? record.html_url ?? record.link;
      if (url != null && (typeof url !== 'string' || !/^https:\/\/[^\s<>|]+$/.test(url))) {
        return { kind: 'invalid', error: 'write_outcome_invalid' };
      }
      return { kind: 'outcome', outcome: 'done', url: typeof url === 'string' ? url : null, error: null };
    }
    if (['failed', 'error', 'refused'].includes(String(result))) {
      const reason = record.reason ?? record.error ?? record.code;
      if (reason != null && (typeof reason !== 'string' || !reason.trim() || reason.length > 64)) {
        return { kind: 'invalid', error: 'write_outcome_invalid' };
      }
      return { kind: 'outcome', outcome: 'failed', url: null,
        error: typeof reason === 'string' ? reason.trim() : 'host_failed' };
    }
    return { kind: 'invalid', error: 'write_outcome_invalid' };
  }
  return { kind: 'none' };
}

// One pass: perform each approved GitHub write at most once and show its outcome on its card. Without a write token,
// an approved write is handed to the host as a `write-<id>.json` file in the lead run folder; the row stays approved
// until the host's `outcome-<id>.json` arrives, then it is finished and posted on its card's thread. Everything else a
// card or thread shows is `showAll`'s, which only `serve` runs. Returns false when any action or card update did not
// succeed.
export async function act(config: Config, store: Proposals, gh: GitHub | undefined, client: CardClient): Promise<boolean> {
  let ok = true;
  const show = async (row: Row) => { if (!await showCard(client, row)) ok = false; };
  const host = !gh && config.leads?.run;
  for (const row of store.approved('github')) {
    const action = parse(row.content);
    if (action.kind === 'lead_start') continue;
    // Config may have changed since the tap: a repo or kind removed since then is refused unsent.
    let refusal = !gh && !host ? 'github_token_missing' : !config.approvals!.repos.includes(action.repo) ? 'repo_not_allowed'
      : row.decided_by === UNATTENDED && !unattendedAllowed(config, action) ? 'unattended_not_allowed' : undefined;
    if (refusal) {
      if (store.refuse(row.id, refusal)) {
        ok = false;
        log.warn({ event: 'action_refused', ...fields(row), reason: refusal });
        await show(store.get(row.id)!);
      }
      continue;
    }
    if (host) {
      attribute(config, row, action);
      const found = readWriteOutcome(host.out_path, row.id);
      if (found.kind === 'invalid') {
        ok = false;
        log.warn({ event: 'write_outcome_unread', ...fields(row), error: found.error });
        continue;
      }
      if (found.kind === 'outcome') {
        store.finish(row.id, found.outcome, found.url, found.error);
        log.info({ event: 'action_finished', ...fields(row), sha256: row.sha256, decided_by: row.decided_by,
          outcome: found.outcome, error: found.error, cause: undefined });
        if (found.outcome !== 'done') ok = false;
        const updated = store.get(row.id)!;
        await show(updated);
        if (updated.card_ts && updated.shown === null) {
          if (await post(client, updated, outcomeText(updated), {})) store.setShown(updated);
          else ok = false;
        }
        continue;
      }
      const path = join(host.out_path, `write-${row.id}.json`);
      try {
        mkdirSync(host.out_path, { recursive: true, mode: 0o700 });
        writeFileSync(path, JSON.stringify({ write: row.id, repo: action.repo, action: planAction(action) }) + '\n',
          { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          rmSync(path, { force: true });
          ok = false;
          log.warn({ event: 'action_write_failed', ...fields(row), ...failure(error) });
        }
      }
      continue;
    }
    try {
      refusal = await targetRefusal(gh!, action);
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
    attribute(config, row, action);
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
    case 'opened': {
      const result = kind === 'applied' ? 'finished. The host applied its issue plan'
        : run.outcome && run.outcome !== 'opened' ? `opened <${run.outcome}>` : 'opened its pull request';
      return `${which} ${result}. ${n >= runs ? 'That was the last approved run.'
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
    // With no write token, act hands approved GitHub writes to the host's lead run folder, when configured, and
    // otherwise refuses any GitHub row unsent. Lead starts are performed by the lead unit.
    const client = approvals.github_token_file
      ? github(approvals.github_api_url, token(approvals.github_token_file)) : undefined;
    return await act(config, store, client, webClient(config));
  } finally {
    store.close();
  }
}
