import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pino from 'pino';
import { cites, uncited } from './cite.js';
import type { Config } from './config.js';
import { outside, REPLY_DEADLINE_S } from './config.js';
import { failure, FixedError, ModelError } from './errors.js';
import type { Attempt } from './errors.js';
import { admit, canvasLink, escape } from './events.js';
import type { Event } from './events.js';
import { parse, proposable, proposalDir, Proposals, trackKey } from './proposal.js';
import type { Row } from './proposal.js';
import type { CallSite, Router, Turn } from './router.js';
import type { Post, Result, State } from './state.js';

const stdout = pino.destination(1);
const stderr = pino.destination(2);
// `eval` may write its result table to /dev/stdout; while it does, all its log lines go to stderr.
let logToStderr = false;
export const setLogToStderr = (value: boolean) => { logToStderr = value; };
const destination = {
  write(line: string) {
    (logToStderr ? stderr : stdout).write(line);
  },
};
export const log = pino({ base: null }, destination);
export const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

export type Send = (event: Event, reply: string, dated?: boolean) => Promise<void>;
// False is a definite refusal. An unknown result still needs cleanup if Slack received the add.
export type React = (method: 'add' | 'remove', channel: string, timestamp: string) => Promise<boolean | undefined>;
// Offers the work's proposal files as Approve cards in its Slack thread.
export type Offer = (event: Post & { event_id: string }) => Promise<void>;
// The thread's earlier turns, oldest first, starting with a user turn. Null declines an implicit reply.
export type History = (event: Event, signal: AbortSignal) => Promise<Turn[] | null>;

// One unit of work through the shared lifecycle: a durable claim, the turns to send, one model
// call (with an optional rewrite) and at most one delivery. Reply text never reaches the log lines.
export type Work = {
  site: CallSite;
  record: Pick<Result, 'event_id' | 'kind'>;
  fields: Record<string, string>;
  started: string;
  finished: string;
  // Builds the turns. A throw fails the work closed with `refusal` before any model call.
  prepare: (signal: AbortSignal) => Promise<Turn[]>;
  refusal: string;
  // The model has answered, so what its note said counts as told.
  answered?: () => void;
  deliver: (reply: string, dated?: boolean) => Promise<void | Post>;
  model?: string;
  // A person is waiting on this reply: send a notice if the model cannot answer.
  notify?: boolean;
  requester?: string;
  // Tells the person at once, before any model call, that the request arrived and is being worked on.
  acknowledge?: () => Promise<void>;
  // Combine citation and length requests in one rewrite. Keep the first reply if it fails.
  repairCitations?: boolean;
  shorten?: { max_words: number; reports: boolean };
};

// Asks for the sources of what was read, not for a new answer: a rewrite that drops the facts is worse than none.
const CITE_NOTE = 'Your answer states facts without a source. Keep the answer and turn the words that name each source into a Markdown link to where you read it, as in: the [alert sorter\'s track](https://example.com/issue) has nine open items. Add no numbers and no list of sources.';

// What the model is told when its reply runs over the limit. Fixed text; only the two numbers vary.
function shortenNote(words: number, max: number, reports: boolean): string {
  return `[Program note, not the person's words. Your reply has ${words} words; replies here are at most ${max}. `
    + `Write it again in at most ${max} words: lead with the answer`
    + (reports ? ', and if the full answer is needed, save it with the report tool and give its link.]' : '.]');
}

// What the person sees when no reply can be produced. Fixed text: nothing from the failure reaches it.
export const NOTICES = {
  step_limit: 'I could not finish that within the steps I am allowed, so I stopped. Could you narrow the question?',
  model: 'I could not get an answer from my model service.',
  deadline: 'I ran out of time on that before I could finish, so I stopped. Could you split it into smaller asks?',
  restart: 'I was restarted while working on that, so I stopped. Please ask me again.',
  // Sent later for a request whose own reply or notice never reached the person.
  unfinished: 'I could not finish that or tell you why at the time. Please ask me again.',
  history: 'I could not read the earlier messages in this thread, so I did not answer. Please try again.',
} as const;

// Slack renders the date for each reader. Only the program supplies markup, never the model or refusal.
export function modelNotice(attempt: Attempt, advice?: string): string {
  const notice = modelFailure(attempt);
  if (advice) return notice + ' ' + advice;
  return attempt.error === 'model_credit' ? notice + ' Top it up, or pick another model in my Home tab.' : notice;
}

function modelFailure({ model, error, resetsAt }: Attempt, scheduled = false): string {
  const plain = model.replace(/\s+/g, ' ');
  const label = scheduled && plain.endsWith('-plan') ? `the subscription behind ${plain}` : plain;
  const name = escape(label);
  if (scheduled) {
    switch (error) {
      case 'model_limit': {
        const until = resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt <= Date.now() ? 'for now'
          : `until <!date^${Math.ceil(resetsAt / 1000)}^{date_short} {time}|${new Date(resetsAt).toUTCString()}>`;
        return `${name} is used up ${until}. It goes on by itself, you don't need to do anything.`;
      }
      case 'model_credit': return `${name} is out of credit. Top it up, or pick another model in my Home tab.`;
      case 'model_down': return `${name} is not reachable. It tries again by itself.`;
    }
  }
  switch (error) {
    case 'model_limit': {
      const limit = `${name} is at its limit.`;
      const when = resetsAt === undefined || !Number.isFinite(resetsAt) || resetsAt < Date.now() ? 'The reset time is unknown.'
        : `It works again at the earliest at <!date^${Math.ceil(resetsAt / 1000)}^{date_short} {time_secs}|${new Date(resetsAt).toUTCString()}>.`;
      return `${limit} ${when}`;
    }
    case 'model_credit': return `${name} is out of credit.`;
    case 'model_down': return `${name} is not reachable. Please try again in a few minutes.`;
    case 'model_setup': return `${name} is not set up correctly.`;
    case 'model_requester_refused': return `${name} is not allowed for you.`;
    case 'model_invalid': return `${name} did not accept this request. Please ask in a new thread.`;
    case 'incomplete_router_response': return `${name} gave an empty or unusable answer.`;
    case 'tool_step_limit': return NOTICES.step_limit;
  }
}

export async function modelNotices(state: State, post: (text: string) => Promise<unknown>): Promise<void> {
  for (const event_id of state.pendingNotices()) {
    const now = Date.now();
    const notice = state.claimNotice(event_id, now);
    if (!notice) continue;
    try {
      await post(notice);
    } catch (error) {
      state.finishNotice(event_id, now, false);
      log.error({ event: 'model_notice_failed', event_id, ...failure(error) });
      continue;
    }
    state.finishNotice(event_id, now, true);
  }
}

export const ACKNOWLEDGED = 'Got it. I am working on it and will reply here.';
// The abort reason a stopping process gives the requests it is still working on.
const SHUTDOWN = 'shutdown';

// A finished event's record plus the model steps its reply took (null when no model answered), which a script
// caller reads to see whether the reply used a tool. Steps are not stored.
export type Outcome = Result & { steps: number | null; attempt?: Attempt };

export async function run(state: State, answer: Router, work: Work, signal: AbortSignal): Promise<Outcome> {
  if (!state.claim(work.record)) {
    const held = state.result(work.record.event_id)!;
    log.info({ event: 'claim_held', ...work.fields, status: held.status, error: held.error });
    return { ...held, steps: null };
  }

  const result: Outcome = { event_id: work.record.event_id, kind: work.record.kind, status: 'unfinished', reply: null, seconds: null, served: null, error: null, steps: null };
  const started = performance.now();
  let headers: Record<string, string> | undefined;
  let cause: ReturnType<typeof failure> | undefined;
  let wait: { model: string; notice: string } | undefined;
  const finish = (status: Result['status'], error: string | null, post?: Post) => {
    result.status = status;
    result.seconds = Math.round(performance.now() - started) / 1000;
    result.error = error;
    state.save(result, post, wait);
    state.done(result.event_id);
    log.info({ event: work.finished, ...work.fields, status, seconds: result.seconds, served: result.served, error,
      cause, router_headers: headers, steps: result.steps ?? undefined });
    return result;
  };

  log.info({ event: work.started, ...work.fields });
  // Start the acknowledgement before the model call, without making the answer wait for Slack.
  void work.acknowledge?.().catch((error: unknown) => {
    log.warn({ event: 'acknowledgement_unsent', ...work.fields, ...failure(error) });
  });
  // A person waiting on this reply hears a plain notice when none can be produced, whatever the cause.
  const tell = async (notice: keyof typeof NOTICES, failed?: Attempt) => {
    if (!work.notify) return;
    try {
      await work.deliver(failed ? modelNotice(failed) : NOTICES[notice], failed?.resetsAt !== undefined);
    } catch (sent) {
      log.warn({ event: 'notice_unsent', ...work.fields, notice, ...failure(sent) });
    }
  };
  const ended = async () => {
    await tell(signal.reason === SHUTDOWN ? 'restart' : 'deadline');
    return finish('unfinished', 'deadline');
  };
  let turns: Turn[];
  try {
    turns = await work.prepare(signal);
  } catch (error) {
    cause = failure(error);
    if (signal.aborted) return await ended();
    await tell('history');
    return finish('failed', work.refusal);
  }
  if (signal.aborted) return await ended();
  // A retry stays on the same model even if the Home pick changes meanwhile.
  let retry: [] | [string] = [];
  for (;;) {
    try {
      const reply = await answer(turns, signal, work.site, work.record.event_id, work.requester, ...retry);
      if (!reply.reply?.trim() || !reply.served?.trim()) {
        throw new ModelError('incomplete_router_response', undefined, work.model, reply.steps ?? 1);
      }
      state.modelAnswered(reply.selected ?? work.model ?? reply.served);
      result.reply = reply.reply;
      result.served = reply.served;
      headers = reply.headers;
      result.steps = reply.steps ?? null;
      break;
    } catch (error) {
      cause = failure(error);
      if (signal.aborted) return await ended();
      if (error instanceof ModelError) {
        if (work.notify && error.retry && !retry.length) {
          retry = [error.attempt!.model];
          continue;
        }
        if (error.attempt) result.attempt = error.attempt;
        const [kind, task] = work.site;
        const model = error.attempt?.model ?? work.model;
        if (model && error.waiting && (kind === 'job' || kind === 'lead')) {
          const why = modelFailure({ model, error: error.message, requests: 0, resetsAt: error.resetsAt }, true);
          wait = { model, notice: `The ${kind} ${task} waits: ${why}` };
          return finish('waiting', error.message);
        }
        await tell('model', error.attempt);
        return finish('failed', error.message);
      }
      await tell('model');
      return finish('failed', 'router_request_failed');
    }
  }
  if (signal.aborted) return await ended();
  const count = wordCount(result.reply);
  // The router counts one reply step plus any tool-backed steps on both transports.
  const needsCitation = work.repairCitations && uncited(result.reply, (result.steps ?? 0) > 1);
  const shorten = work.shorten && count > work.shorten.max_words ? work.shorten : undefined;
  const notes = needsCitation ? [CITE_NOTE] : [];
  if (shorten) {
    log.info({ event: 'reply_over_limit', ...work.fields, words: count, max_words: shorten.max_words });
    notes.push(shortenNote(count, shorten.max_words, shorten.reports));
  }
  if (notes.length) {
    let passed = false;
    try {
      const second = await answer([...turns, { role: 'assistant', content: result.reply },
        { role: 'user', content: notes.join('\n') }], signal, work.site, work.record.event_id, work.requester);
      if (second.reply?.trim() && second.served?.trim()) state.modelAnswered(second.selected ?? work.model ?? second.served);
      const sourced = second.reply !== null && cites(second.reply);
      // A rewrite asked for sources replaces the answer only when it brings them, with or without a shortening: one
      // that gives up, or still cites nothing, would replace facts the model read with less.
      const kept = Boolean(second.reply && second.served) && (!needsCitation || sourced);
      if (kept && second.reply && second.served) {
        passed = Boolean(needsCitation) && sourced;
        result.reply = second.reply;
        result.served = second.served;
        headers = second.headers;
        result.steps = (result.steps ?? 0) + (second.steps ?? 0) || null;
        if (shorten) log.info({ event: 'reply_shortened', ...work.fields, words: wordCount(second.reply) });
      } else if (shorten) {
        log.warn({ event: 'reply_shorten_failed', ...work.fields,
          error: second.reply && second.served ? 'rewrite_unsourced' : 'incomplete_router_response' });
      }
    } catch (error) {
      // Includes a deadline or stop during the second call: keep the first reply.
      if (shorten) log.warn({ event: 'reply_shorten_failed', ...work.fields, ...failure(error) });
    }
    if (needsCitation) {
      log.info({ event: 'reply_uncited_repaired', event_id: result.event_id, passed });
    }
  }

  // A crash after this write leaves delivery unknown; a repeat cannot send again, even across
  // processes or restarts. After a restart the row counts as failed.
  state.save({ ...result, status: 'delivery_unknown', error: 'send_pending' });
  work.answered?.();
  let post: Post | void;
  try {
    post = await work.deliver(result.reply);
  } catch (error) {
    cause = failure(error);
    return finish('delivery_unknown', 'delivery_unconfirmed');
  }
  return finish('delivered', null, post || undefined);
}

export class Runtime {
  private readonly stopping = new AbortController();
  private readonly reacting = new Set<string>();
  private recovery: Promise<void> | undefined;
  private readonly running = new Set<Promise<unknown>>();

  // `acknowledge`: a person waits in Slack, so each request is acknowledged at once and held until it is answered.
  // Script mode writes an outbox and passes false.
  constructor(private readonly config: Config, private readonly state: State, private readonly answer: Router,
              private readonly send: Send, private readonly history: History, private readonly offer?: Offer,
              private readonly acknowledge = false, private readonly react?: React) {}

  // Answers each acknowledged request that has no final message yet and no handler running: one a stopped process
  // left, or one whose notice failed to send. Run at start and on an interval. A row is released only once its
  // message is sent; a reply already delivered needs none; after a day the row is dropped, with a log line.
  recover(now = Date.now()): Promise<void> {
    return this.recovery ??= this.recoverPending(now).finally(() => { this.recovery = undefined; });
  }

  private async recoverPending(now: number): Promise<void> {
    for (const orphan of this.state.orphans()) {
      if (this.reacting.has(orphan.event_id)) continue;
      const expired = now - orphan.held_at > 86_400_000;
      const needsNotice = !orphan.answered && orphan.status !== 'delivered';
      if (needsNotice && expired) {
        log.warn({ event: 'orphan_expired', event_id: orphan.event_id });
      } else if (needsNotice) {
        try {
          await this.send({ event_id: orphan.event_id, kind: 'mention', text: '', channel: orphan.channel,
            thread: orphan.thread, ts: orphan.ts ?? orphan.thread, threaded: true }, NOTICES.unfinished);
          if (orphan.ts) this.state.answered(orphan.event_id);
          log.info({ event: 'orphan_answered', event_id: orphan.event_id });
        } catch (error) {
          log.warn({ event: 'notice_unsent', event_id: orphan.event_id, notice: 'unfinished', ...failure(error) });
          continue;
        }
      }
      if (orphan.ts && !await this.react?.('remove', orphan.channel, orphan.ts) && !expired) continue;
      this.state.release(orphan.event_id);
    }
  }

  // Ends every request still running with the restart notice, then returns, so a stop never ends one silently.
  async stop(): Promise<void> {
    this.stopping.abort(SHUTDOWN);
    await Promise.allSettled([...this.running]);
  }

  async receive(envelope: unknown, signal: AbortSignal, site?: CallSite): Promise<Outcome | undefined> {
    const event = admit(this.config, envelope);
    if (!event || signal.aborted) return;
    // A request that arrives while the process stops is told so, not dropped.
    if (this.stopping.signal.aborted && !event.implicit) {
      if (!this.acknowledge) return;
      try {
        await this.send(event, NOTICES.restart);
      } catch (error) {
        log.warn({ event: 'notice_unsent', event_id: event.event_id, notice: 'restart', ...failure(error) });
      }
      return;
    }
    const task = this.handle(event, AbortSignal.any([signal, this.stopping.signal]), site ?? ['reply', event.thread]);
    this.running.add(task);
    try {
      return await task;
    } finally {
      this.running.delete(task);
    }
  }

  // Answers each promised follow-up that is due as a request of the person it was promised to: the same admission, so
  // whoever may no longer ask gets none, the same lifecycle, and the same notices at a stop or a crash.
  async followUp(now = Date.now()): Promise<void> {
    if (this.stopping.signal.aborted) return;
    const iso = (ms: number) => new Date(ms).toISOString();
    const deadline = (this.config.reply_deadline_s ?? REPLY_DEADLINE_S) * 1000;
    await Promise.all(this.state.dueReminders(now).map(async (row) => {
      const outcome = await this.receive({ team_id: this.config.workspace, api_app_id: this.config.app, event_id: row.event_id,
        event: { ...row.channel.startsWith('D') ? { type: 'message', channel_type: 'im' } : { type: 'app_mention' },
          user: row.user, channel: row.channel, thread_ts: row.thread, ts: (now / 1000).toFixed(6),
          text: `[Program note, not the person's words. At ${iso(row.set_at)} you promised a follow-up in this thread for `
            + `${iso(row.due_at)}. It is now ${iso(now)}. Do what your note says and answer the person.]\n\n${row.note}` },
      }, AbortSignal.timeout(deadline));
      if (outcome) return;
      log.warn({ event: 'reminder_dropped', event_id: row.event_id });
      this.state.release(row.event_id);
    }));
  }

  private async handle(event: Event, signal: AbortSignal, site: CallSite): Promise<Outcome | undefined> {
    // Decide before claiming or promising a reply. Reuse the same snapshot for the model.
    let earlier: Turn[] | null = null;
    if (event.implicit) {
      try {
        signal.throwIfAborted();
        earlier = await this.history(event, signal);
        signal.throwIfAborted();
      } catch {
        log.warn({ event: 'thread_unread', event_id: event.event_id });
        return;
      }
      if (!earlier) {
        log.info({ event: 'thread_not_ours', event_id: event.event_id });
        return;
      }
    }
    let answered = false;
    let sending = false;
    let reaction: ReturnType<React> | undefined;
    const result = await run(this.state, this.answer, {
      site,
      record: { event_id: event.event_id, kind: event.kind },
      fields: { event_id: event.event_id, kind: event.kind },
      started: 'event_admitted',
      finished: 'reply_finished',
      // Fail closed: a thread that cannot be read is never answered as if it were empty.
      prepare: async (signal) => {
        const turns = earlier ?? (this.config.thread_history && event.threaded ? await this.history(event, signal) : []);
        if (!turns) throw new FixedError('slack_history_failed');
        return [...turns, proposalTurn(this.config, this.offer, event.event_id,
          todoNote(this.config, this.state) + event.text)];
      },
      refusal: 'thread_history_failed',
      answered: () => refusalsTold(this.config, event.event_id),
      model: this.config.router.model,
      deliver: async (reply, dated) => {
        sending = true;
        if (dated) await this.send(event, reply, true);
        else await this.send(event, reply);
        answered = true;
      },
      notify: true,
      repairCitations: true,
      ...(event.user ? { requester: event.user } : {}),
      ...this.config.reply_max_words
        ? { shorten: { max_words: this.config.reply_max_words, reports: this.config.reports !== undefined } } : {},
      ...this.acknowledge ? { acknowledge: async () => {
        // One that was held before it came here is a promised follow-up, which nobody just asked for.
        if (!this.state.hold(event.event_id, event.channel, event.thread)) return;
        if (this.react) {
          this.state.trackReaction(event.event_id, event.ts);
          reaction = this.react('add', event.channel, event.ts);
        }
        if (!await reaction && !sending) await this.send(event, ACKNOWLEDGED);
      } } : {},
    }, signal);
    // Record delivery before waiting for Slack. Recovery can retry removal without repeating a notice.
    if (reaction && this.react) {
      if (answered) this.state.answered(event.event_id);
      // The model run has ended, but recovery must not race a slow add or removal.
      this.reacting.add(event.event_id);
      try {
        const added = await reaction;
        if (answered && (added === false || await this.react('remove', event.channel, event.ts))) {
          this.state.release(event.event_id);
        }
      } finally {
        this.reacting.delete(event.event_id);
      }
    } else if (answered) this.state.release(event.event_id);
    if (this.stopping.signal.aborted) return result;
    const offer = this.offer;
    if (offer) await offerProposals(event.event_id, () => offer(event));
    return result;
  }
}

export async function offerProposals(eventId: string, offer: () => Promise<void>): Promise<void> {
  try {
    await offer();
  } catch (error) {
    log.error({ event: 'proposal_intake_failed', event_id: eventId, ...failure(error) });
  }
}

// Only work with a collector tells the model where to write proposals.
export function proposalTurn(config: Config, offer: Offer | undefined, eventId: string, text: string): Turn {
  return { role: 'user', content: (offer ? proposalNote(config, eventId) : '') + text };
}

// Where each step stands on the person's to-do list, so that an answer can link the step itself.
export function todoNote(config: Config, state: State): string {
  const { todo, workspace } = config;
  const links = (todo ? state.todoSteps(todo.canvas) : []).flatMap(({ page, item, section }) =>
    section ? [`- ${item} (${page}): ${canvasLink(workspace, todo!.canvas, section)}`] : []);
  return links.length ? `[Program note, not the person's words. Links to the steps on the to-do list:\n${links.join('\n')}]\n\n` : '';
}

// Where this work's sandbox may write proposals, and what intake admits. Only when the sandbox can
// write there and some kind is admitted.
export function proposalNote(config: Config, eventId: string): string {
  const approvals = config.approvals;
  if (!approvals || !config.bash || outside(approvals.outbox_path, config.bash.workdir)) return '';
  const kinds = proposable(config);
  if (!kinds.length) return '';
  const tracks = (config.leads?.tracks ?? []).map(trackKey);
  return `[Program note, not the person's words. An action may run without a tap under unattended rules. To propose one, write it as `
    + `one JSON object, {"kind": ..., ...}, in its own .json file in ${proposalDir(config, eventId)} (create the folder). `
    + `Kinds: ${kinds.join(', ')}. Repositories: ${approvals.repos.join(', ')}.`
    + (tracks.length ? ` Tracks a lead_start may name: ${tracks.join(', ')}.` : '') + refusalNote(config, eventId) + ']\n\n';
}

// One sentence for each refused GitHub write this work is the one to hear of. A refusal that cannot be read or copied
// stays for a later note and never stops the answer.
function refusalNote(config: Config, eventId: string): string {
  return withProposals(config, eventId, (store) => {
    let note = '';
    store.takeRefusals(eventId, Date.now(), (row) => {
      try {
        const path = refusedCopy(config, row);
        const action = parse(row.content);
        const item = 'title' in action ? JSON.stringify(action.title) : 'number' in action ? `#${action.number}` : '';
        note += ` Your ${row.kind} in ${row.repo} (${item}) was refused and not written, with the reason ${row.error}`
          + `${row.error_detail ? ` (${row.error_detail})` : ''}: read the copy in ${path} and repair it and propose it again, `
          + 'or leave it if it is no longer needed.';
        return true;
      } catch (error) {
        log.warn({ event: 'proposal_refusal_untold', proposal: row.id, ...failure(error) });
        return false;
      }
    });
    return note;
  }) ?? '';
}

// The refused proposal as it was stored, under its real path, the one the sandbox can read. The sandbox can write here
// too, so a folder it linked elsewhere is refused, and the name is never one that intake reads (`*.json`).
function refusedCopy(config: Config, row: Row): string {
  const outbox = config.approvals!.outbox_path;
  mkdirSync(join(outbox, 'refused'), { recursive: true, mode: 0o700 });
  const folder = realpathSync(join(outbox, 'refused'));
  if (folder !== join(realpathSync(outbox), 'refused') || outside(folder, config.bash!.workdir)) {
    throw new FixedError('refused_folder_redirected');
  }
  const path = join(folder, `${row.id}.txt`);
  rmSync(path, { force: true });
  writeFileSync(path, row.content + '\n', { flag: 'wx', mode: 0o600 });
  return path;
}

export function refusalsTold(config: Config, eventId: string): void {
  if (!config.approvals) return;
  withProposals(config, eventId, (store) => {
    for (const row of store.refusalsOf(eventId)) log.info({ event: 'proposal_refusal_told', proposal: row.id, reason: row.error });
  });
}

function withProposals<T>(config: Config, eventId: string, use: (store: Proposals) => T): T | undefined {
  let store: Proposals | undefined;
  try {
    store = new Proposals(config.state_path);
    return use(store);
  } catch (error) {
    log.warn({ event: 'proposal_refusals_unread', event_id: eventId, ...failure(error) });
  } finally {
    store?.close();
  }
}
