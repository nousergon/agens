import { readFileSync } from 'node:fs';
import { allowedUnattended, card, header, outcome } from './approve.js';
import type { CardClient } from './approve.js';
import type { Config } from './config.js';
import { failure, FixedError, lastAttempt } from './errors.js';
import { plainPost } from './events.js';
import { approvedDeadline, NO_CARD, parse, permissionRefusal, Proposals, UNATTENDED } from './proposal.js';
import type { GitHubAction, Row } from './proposal.js';
import { publishWrite, targetType, writeOutcome } from './lead-files.js';
import { failurePause, failures, Fires, inTime, runReasons, START_WAIT_MS, steps } from './lead.js';
import type { Fire } from './lead.js';
import { log, modelNotice } from './runtime.js';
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
  const request = async (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', path: string, signal: AbortSignal, payload?: object) => {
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
    if (typeof issue !== 'object' || issue === null || !('number' in issue) || issue.number !== number) {
      throw new FixedError('github_unconfirmed', response);
    }
    if (!('pull_request' in issue)) return 'issue';
    if (!issue.pull_request || typeof issue.pull_request !== 'object') throw new FixedError('github_unconfirmed', response);
    return 'pull_request';
  };
  const post: GitHub['post'] = async (action, signal) => {
    if (action.kind === 'github_issue_edit') {
      const path = `/repos/${action.repo}/issues/${action.number}`;
      // Label endpoints change only the approved names, even if other labels change concurrently.
      // A later failure cannot prove that nothing was written.
      const remove = action.labels_remove ?? [];
      if (remove.some((name) => name === '.' || name === '..')) throw new FixedError('github_refused');
      let changed = false;
      const change = async (method: 'POST' | 'DELETE' | 'PATCH', suffix: string, payload?: object) => {
        const response = await request(method, path + suffix, signal, payload);
        if (!response.ok) {
          throw new FixedError(!changed && response.status >= 400 && response.status < 500
            ? 'github_refused' : 'github_unconfirmed', response);
        }
        changed = true;
        return response;
      };
      if (action.labels_add?.length) await change('POST', '/labels', { labels: action.labels_add });
      for (const name of remove) await change('DELETE', '/labels/' + encodeURIComponent(name));
      return result(action.body === undefined ? await request('GET', path, signal)
        : await change('PATCH', '', { body: action.body }));
    }
    const response = action.kind === 'github_issue_create'
      ? await request('POST', `/repos/${action.repo}/issues`, signal,
        { title: action.title, body: action.body, labels: action.labels ?? [] })
      : await request('POST', `/repos/${action.repo}/issues/${action.number}/comments`, signal, { body: action.body });
    if (response.status >= 400 && response.status < 500) throw new FixedError('github_refused', response);
    return result(response);
  };
  async function result(response: Response) {
    const url: unknown = (await response.json().catch(() => ({})) as { html_url?: unknown }).html_url;
    if (!response.ok || typeof url !== 'string' || !/^https:\/\/[^\s<>|]+$/.test(url)) {
      throw new FixedError('github_unconfirmed', response);
    }
    return url;
  }
  return { post, target };
}

// A comment goes only to the type of item it was proposed for. Undefined means the check passed;
// a failed read leaves the row approved for the next run, unsent.
async function targetRefusal(gh: GitHub, action: GitHubAction): Promise<string | undefined> {
  if ('milestone' in action || 'parent' in action || 'state' in action || 'reason' in action) return 'host_required';
  if (action.kind === 'github_issue_create') return undefined;
  const found = await gh.target(action.repo, action.number, AbortSignal.timeout(30_000));
  const wanted = targetType(action);
  return found === 'missing' ? 'target_not_found' : found === wanted ? undefined : 'target_type_mismatch';
}

const fields = (row: Row) => ({ proposal: row.id, kind: row.kind, repo: row.repo });

// A queued write belongs to the host even if the token or permissions have since changed.
function settleWrite(store: Proposals, row: Row, directory: string): boolean {
  try {
    const result = writeOutcome(directory, row.id, row.kind);
    if (!result) {
      if (Date.now() - row.decided_at! <= LATE_MS) return true;
      log.warn({ event: 'write_outcome_missing', ...fields(row) });
      return false;
    }
    const error = result.outcome === 'failed' ? result.reason : null;
    if (store.settleWrite(row.id, 'url' in result ? result.url : null, error, 'state' in result ? result.state : null)) {
      log.info({ event: 'action_finished', ...fields(row), outcome: result.outcome, error });
    }
    return !error;
  } catch (error) {
    log.warn({ event: 'write_outcome_invalid', ...fields(row), ...failure(error) });
    return false;
  }
}

// Only GitHub writes can go directly with a token. Unit starts always go through the host.
export async function act(config: Config, store: Proposals, gh: GitHub | undefined, client: CardClient | undefined,
                          unitsOnly = false): Promise<boolean> {
  let ok = true;
  const show = async (row: Row) => {
    if (!client || row.card_ts === NO_CARD) return;
    if (!await showCard(client, row)) ok = false;
    else if (row.kind === 'unit_start') store.setShown(row);
  };
  for (const row of store.approved('act')) {
    // lead check has no Slack client. Leave other actions and card updates to serve.
    if (!client && !row.kind.startsWith('github_issue_')) continue;
    if (unitsOnly && row.kind !== 'unit_start') continue;
    let directory: string | undefined;
    try {
      directory = store.hostDirectory(row.id);
    } catch (error) {
      ok = false;
      log.warn({ event: 'write_handoff_unread', ...fields(row), ...failure(error) });
      continue;
    }
    if (directory) {
      if (!settleWrite(store, row, directory)) ok = false;
      continue;
    }
    const action = parse(row.content);
    if (action.kind === 'lead_start' || action.kind === 'lead_starts') continue;
    const dir = config.leads?.run?.out_path;
    const host = action.kind === 'unit_start' || !gh;
    let refusal: string | undefined = permissionRefusal(config, action);
    if (!refusal && row.decided_by === UNATTENDED && !allowedUnattended(config, action)) refusal = 'unattended_not_allowed';
    if (!refusal && host && !dir) refusal = action.kind === 'unit_start' ? 'host_required' : 'github_token_missing';
    if (!refusal && host && dir) {
      try {
        publishWrite(store, dir, row.id, action, row.decided_by === UNATTENDED ? header(config, row) : undefined);
      } catch (error) {
        ok = false;
        log.warn({ event: 'write_unwritten', ...fields(row), ...failure(error) });
      }
      continue;
    }
    try {
      if (action.kind !== 'unit_start') refusal ??= await targetRefusal(gh!, action);
    } catch (error) {
      ok = false;
      log.warn({ event: 'target_check_failed', ...fields(row), ...failure(error) });
      continue;
    }
    if (refusal) {
      if (store.refuse(row.id, refusal, client ? undefined : Date.now())) {
        ok = false;
        log.warn({ event: 'action_refused', ...fields(row), reason: refusal });
        await show(store.get(row.id)!);
      }
      continue;
    }
    if (action.kind === 'unit_start' || !store.claim(row.id)) continue;
    if (row.decided_by === UNATTENDED && action.body !== undefined) {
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
  return (!client || await showWrites(store, client)) && ok;
}

// Both act and serve can retry. Claim the card and thread together before either Slack call.
async function showWrites(store: Proposals, client: CardClient): Promise<boolean> {
  let ok = true;
  for (const row of store.unpostedWrites()) {
    if (!row.card_ts) {
      ok = false;
      continue;
    }
    if (!store.takePost(row.id, Date.now())) continue;
    try {
      if (await showCard(client, row) && await post(client, row, outcome(row), {})) store.setShown(row);
      else ok = false;
    } finally {
      store.releasePost(row.id);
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
// With `line`, it rewrites the one line of the start's runs instead: Slack notifies the people in a thread of each new
// reply and never of an edit, and a start that lasts for days has many runs.
async function post(client: CardClient, row: Row, text: string, extra: Record<string, unknown>, plain = false,
                    line?: Proposals): Promise<boolean> {
  const ts = line?.line(row.id);
  try {
    if (ts) {
      await client.chat.update({ channel: row.channel, ts,
        ...plain ? { text: plainPost(row.channel, text).text, parse: 'none' } : { text } });
      return true;
    }
    // plainPost escapes explicit links; Slack's parse: 'none' also disables bare URL autolinking.
    const sent = await client.chat.postMessage(plain ? { ...plainPost(row.channel, text, row.card_ts!), parse: 'none' }
      : { channel: row.channel, thread_ts: row.card_ts!, text });
    if (sent.ts) line?.setLine(row.id, sent.ts);
    return true;
  } catch (error) {
    const cause = failure(error);
    // A line that is gone or can't be edited any more is written anew on the next pass.
    if (ts && 'platform' in cause && ['message_not_found', 'edit_window_closed', 'cant_update_message'].includes(cause.platform!)) {
      line!.setLine(row.id, null);
    }
    log.warn({ event: row.kind === 'lead_start' ? 'lead_post_failed' : 'write_post_failed', ...fields(row), ...extra, ...cause });
    return false;
  }
}

// How long an approval or a queued run may wait before its thread is told.
const LATE_MS = 10 * 60_000;

// Serve retries host notices and shows expired cards, lead start outcomes, a start
// or run still not begun after LATE_MS, and each step of each run of an approved start, in order, so the person
// learns of every start, success, failure and stop without asking. Only `serve` runs it, in one loop, so one
// process posts every line in order. A line is recorded after Slack accepted it, so a failed post, or a process
// stopped before Slack answered, is posted on a later pass. Returns false when any update or post failed.
export async function showAll(config: Config, store: Proposals, client: CardClient, now = Date.now(),
                              fires?: Fires): Promise<boolean> {
  let ok = await showWrites(store, client);
  for (const row of store.expire(now)) log.info({ event: 'proposal_expired', ...fields(row) });
  // Expired cards, unit refusals before handoff and outcomes written by the lead unit.
  for (const row of store.unshown(now)) {
    if (row.status === 'approved') {
      // A place may have opened while an earlier card was being updated.
      if (store.get(row.id)?.status !== 'approved') continue;
      if (await post(client, row, 'The start waits until another lead has finished its run.', {})) store.markWaiting(row.id, now);
      else ok = false;
      continue;
    }
    const refused = row.kind === 'lead_start' && row.status === 'failed' && row.error !== 'start_unwritten';
    const line = row.error === 'lead_limit' ? 'The start failed after waiting 24 hours for a free place (lead_limit).' : outcome(row);
    if (await showCard(client, row) && (!refused || await post(client, row, line, {}))) store.setShown(row);
    else ok = false;
  }
  for (const listed of store.lateApprovals(now - LATE_MS)) {
    // Read again: a lead check may have taken the start while an earlier line was being posted.
    const row = store.get(listed.id)!;
    if (row.status !== 'approved' || row.shown !== null || row.lead_checked_at !== listed.lead_checked_at) continue;
    const lead = row.kind === 'lead_start';
    log.warn(lead ? { event: 'lead_start_late', ...fields(row), reason: 'start_not_taken' }
      : { event: 'write_late', ...fields(row) });
    const write = row.kind === 'unit_start' ? 'No unit start outcome after 10 minutes. Check the executor and host.'
      : "This hasn't been posted on GitHub yet. The server is probably busy with an update; "
        + 'it goes out by itself, and the result will appear here.';
    const late = row.lead_checked_at == null ? LATE_START
      : 'The host has not checked this waiting start for over 10 minutes. Check that lead check is running.';
    if (await post(client, row, lead ? late : write, {})) store.markLate(row);
    else ok = false;
  }
  // After a failed post the start's later runs wait for the next pass, so an older step never overwrites a newer one.
  const held = new Set<string>();
  for (const listed of fires?.recentGranted(now) ?? []) {
    const row = store.get(listed.proposal!);
    if (!row?.card_ts || held.has(row.id)) continue;
    // Read again: the host may have taken the run while an earlier line was being posted.
    const run = fires!.get(listed.fire_id)!;
    const posted = JSON.parse(run.posted ?? '[]') as string[];
    const lasting = approvedDeadline(parse(row.content)) !== undefined;
    const due = steps(run);
    // Queued, unclaimed by any run and not yet failed for it: the host has not taken its start file.
    if (run.status === 'running' && run.run_claimed_at == null && now - run.fired_at > LATE_MS) due.unshift('late');
    for (const step of due.filter((each) => !posted.includes(each))) {
      if (step === 'late') log.warn({ event: 'lead_run_late', ...fields(row), fire: run.fire_id, reason: 'run_not_taken' });
      const text = runLine(row, run, step, fires!, now, !!config.leads?.run && run.ended_at !== null && !inTime(config.leads, run));
      if (!await post(client, row, text, { fire: run.fire_id, step }, step === 'applied' || step === 'planned', lasting ? store : undefined)) {
        ok = false;
        held.add(row.id);
        break;
      }
      fires!.addPosted(run.fire_id, step);
    }
  }
  return ok;
}

// Counted from the stored end of the run, like the try itself.
function nextTry(run: Fire, failed: number, deadline: number): string {
  if (run.ended_at === null) throw new FixedError('lead_state_outdated');
  const at = run.ended_at + failurePause(failed);
  return at >= deadline ? 'The approval ends before the next try, so no further run starts.'
    : `It tries again by itself, at the earliest at <!date^${Math.ceil(at / 1000)}^{date_short} {time}|${new Date(at).toUTCString()}>. `
      + 'The daily limit of runs can delay that.';
}

const LATE_START = 'Approved more than 10 minutes ago, but no lead check has taken this start yet, so no run has begun. '
  + 'The host\'s lead check may not be running.';

// One line on a run. Plan completions are posted as plain text; older PR outcomes keep their explicit links.
function runLine(row: Row, run: Fire, step: string, fires: Fires, now: number, late: boolean): string {
  const action = parse(row.content);
  const runs = action.kind === 'lead_start' ? action.runs ?? 1 : 1;
  const deadline = approvedDeadline(action);
  const dated = deadline !== undefined;
  const series = fires.ofProposal(row.id);
  const n = series.findIndex((each) => each.fire_id === run.fire_id) + 1;
  const lead = `The lead of ${run.track}`;
  const which = `Run ${n}${dated ? '' : ` of ${runs}`} on ${run.track}`;
  const [kind] = step.split(':', 1);
  switch (kind) {
    case 'started': {
      const reasons = runReasons(run).map(({ reason, item }) => {
        switch (reason) {
          case 'daily': return '24 hours since the last run';
          case 'empty': return 'no open items left';
          case 'stuck': return `${item} is stuck`;
          case 'more': return 'there was more to plan';
          case 'refused': return 'the bot refused a part of the last plan';
          case 'live': return `${item} is live`;
          case 'closed': return `${item} closed`;
          case 'added': return `${item} was added`;
          case 'sent_back': return `${item} was sent back`;
          case 'answered': return `a person answered on ${item}`;
        }
      });
      const shown = reasons.slice(0, 2).join(' and ') + (reasons.length > 2 ? `, and ${reasons.length - 2} more changes` : '');
      return `${lead} is at work${shown ? `: ${shown}` : ''}.`;
    }
    case 'applied':
    case 'planned':
    case 'opened': {
      const result = kind === 'opened'
        ? run.outcome && run.outcome !== 'opened' ? `opened <${run.outcome}>` : 'opened its pull request'
        : run.action_count === 0 ? 'finished and changed nothing'
        : kind === 'applied' ? 'finished and changed its issues'
          : 'finished. Its plan was recorded and nothing was written (record mode)';
      // The lead's own words are the message. The count matters only when no further run follows.
      const said = kind !== 'opened' && run.stopped;
      const next = !dated && n >= runs ? 'That was the last approved run.'
        : kind === 'planned' ? 'No further run starts until a new approval.'
        : !dated && late ? 'It ran past its deadline, so no further run starts until a new approval.' : '';
      return [said && (kind === 'applied' || run.action_count === 0) ? said : `${lead} ${result}.${said ? ` ${said}` : ''}`, next]
        .filter(Boolean).join(' ');
    }
    case 'late': return `${which} has not begun 10 minutes after it was queued: the host has not taken it. `
      + `It fails by itself ${START_WAIT_MS / 60_000} minutes after queueing if no run takes it.`;
    case 'failed': {
      const failed = failures(series.slice(0, n));
      let next = 'No further run starts until a new approval.';
      if (dated && n < series.length) {
        next = 'The approval continued after this failure.';
      } else if (dated && now < deadline && !fires.seriesEnd(row.id, deadline)) {
        next = failed < 2 ? 'The lead will wait for the next reason to run.'
          : `That is failure ${failed} in a row. ${nextTry(run, failed, deadline)}`;
      }
      const attempt = lastAttempt(run.tried);
      if (attempt && attempt.error === run.error) {
        const advice = attempt.leadOverride && action.kind === 'lead_start'
          ? `Tell me which model the lead of #${action.number} should use, or to use mine.`
          : attempt.error === 'model_limit' ? 'Pick another model in my Home tab.' : undefined;
        return `${which} failed. ${modelNotice(attempt, advice)} ${next}`;
      }
      const detail = run.error_detail ? `: ${run.error_detail}` : '';
      return `${which} failed (${run.error ?? 'unknown'}${detail}). ${next}`;
    }
    default: return `${which} stopped reporting (deadline passed).`
      + (dated ? '' : ' No further run starts until a new approval.');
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
// retries do not depend on conversation traffic. Each pass hands unit starts to the host and reads their outcomes.
// Without a write token it also hands over GitHub writes, so such a deployment needs no schedule for `act`.
// Returns a function that stops the loop.
export function keepShowing(config: Config, client: CardClient, every = 60_000): () => Promise<void> {
  const store = new Proposals(config.state_path);
  const fires = config.leads ? new Fires(config.state_path) : undefined;
  // A queued unit start still has an outcome directory even after leads.run is removed.
  const unitsOnly = !config.leads?.run || !!config.approvals?.github_token_file;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pass: Promise<void> = Promise.resolve();
  const once = async () => {
    if (config.approvals) await act(config, store, undefined, client, unitsOnly);
    await showAll(config, store, client, Date.now(), fires);
  };
  const tick = () => {
    pass = once().then(() => undefined, (error: unknown) => {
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
