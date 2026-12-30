import pino from 'pino';
import { cites, uncited } from './cite.js';
import type { Config } from './config.js';
import { outside, REPLY_DEADLINE_S } from './config.js';
import { failure, ModelError } from './errors.js';
import { admit } from './events.js';
import type { Event } from './events.js';
import { proposable, proposalDir, trackKey } from './proposal.js';
import type { CallSite, Fallback, MovedOn, Router, Turn } from './router.js';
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

const thinking = 'is thinking...';
const reading = 'is reading...';
type Status = typeof thinking | typeof reading | '';
export type SetStatus = (event: Event, status: Status) => Promise<unknown>;
export type Send = (event: Event, reply: string) => Promise<void>;
// Offers the work's proposal files as Approve cards in its Slack thread.
export type Offer = (event: Post & { event_id: string }) => Promise<void>;
// The thread's earlier turns, oldest first, starting with a user turn.
export type History = (event: Event, signal: AbortSignal) => Promise<Turn[]>;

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
  deliver: (reply: string) => Promise<void | Post>;
  // A person is waiting on this reply: send a fixed notice if the model list cannot answer.
  // Scheduled work is retried by its own timer, so it posts nothing on failure.
  notify?: boolean;
  requester?: string;
  // Tells the person at once, before any model call, that the request arrived and is being worked on.
  acknowledge?: () => Promise<void>;
  // Combine citation and length requests in one rewrite. Keep the first reply if it fails.
  repairCitations?: boolean;
  shorten?: { max_words: number; reports: boolean };
};

// Asks for the sources of what was read, not for a new answer: a rewrite that drops the facts is worse than none.
const CITE_NOTE = 'Your answer states facts without a source. Keep the answer and add a footnote ¹ to each fact you read, with a Sources line naming where you read it.';

// What the model is told when its reply runs over the limit. Fixed text; only the two numbers vary.
function shortenNote(words: number, max: number, reports: boolean): string {
  return `[Program note, not the person's words. Your reply has ${words} words; replies here are at most ${max}. `
    + `Write it again in at most ${max} words: lead with the answer`
    + (reports ? ', and if the full answer is needed, save it with the report tool and give its link.]' : '.]');
}

// What the person sees when no reply can be produced. Fixed text: nothing from the failure reaches it.
export const NOTICES = {
  step_limit: 'I could not finish that within the steps I am allowed, so I stopped. Could you narrow the question?',
  budget: 'I cannot answer right now because my model budget for this period is used up.',
  model: 'I could not get an answer from my model service just now. Please try again in a few minutes.',
  deadline: 'I ran out of time on that before I could finish, so I stopped. Could you split it into smaller asks?',
  restart: 'I was restarted while working on that, so I stopped. Please ask me again.',
  // Sent later for a request whose own reply or notice never reached the person.
  unfinished: 'I could not finish that or tell you why at the time. Please ask me again.',
  history: 'I could not read the earlier messages in this thread, so I did not answer. Please try again.',
  // Every model_invalid failure: the same thread sent again would most likely fail again. The class does not say which
  // cause it was, so the notice names none and lists what the person can change.
  refused: 'My model service did not accept this request, and trying again in this thread will probably not help. '
    + 'Please ask in a new thread, shorter if it was long, and without anything that looks like a password or key.',
} as const;
// Why the first model did not answer, in the line that names the model that did. One entry per failure that moves on.
const FALLBACK_REASONS: Record<MovedOn, string> = {
  model_limit: 'reached its limit',
  model_credit: 'is out of credit',
  model_down: 'is down',
  model_setup: 'is not set up correctly',
  model_requester_refused: 'is not available to you',
};

// The line a delivered reply ends with when a later model in the chain answered it.
function fallbackLine(served: string, fallback: Fallback | null): string {
  return fallback ? `\n\n_Answered by ${served} because ${fallback.from} ${FALLBACK_REASONS[fallback.error]}._` : '';
}
export const ACKNOWLEDGED = 'Got it. I am working on it and will reply here.';
// The abort reason a stopping process gives the requests it is still working on.
const SHUTDOWN = 'shutdown';

// A finished event's record plus the model steps its reply took (null when no model answered), which a script
// caller reads to see whether the reply used a tool. Steps are not stored.
export type Outcome = Result & { steps: number | null };

export async function run(state: State, answer: Router, work: Work, signal: AbortSignal): Promise<Outcome> {
  if (!state.claim(work.record)) {
    const held = state.result(work.record.event_id)!;
    log.info({ event: 'claim_held', ...work.fields, status: held.status, error: held.error });
    return { ...held, steps: null };
  }

  const result: Outcome = { event_id: work.record.event_id, kind: work.record.kind, status: 'unfinished', reply: null, seconds: null, served: null, error: null, steps: null };
  const started = performance.now();
  let headers: Record<string, string> | undefined;
  let fallback: Fallback | null = null;
  let cause: ReturnType<typeof failure> | undefined;
  const finish = (status: Result['status'], error: string | null, post?: Post) => {
    result.status = status;
    result.seconds = Math.round(performance.now() - started) / 1000;
    result.error = error;
    state.save(result, post);
    state.done(result.event_id);
    log.info({ event: work.finished, ...work.fields, status, seconds: result.seconds, served: result.served, fallback, error,
      cause, router_headers: headers, steps: result.steps ?? undefined });
    return result;
  };

  log.info({ event: work.started, ...work.fields });
  // The person hears that their request is being worked on from the program, whatever the model then does.
  if (work.acknowledge) {
    try {
      await work.acknowledge();
    } catch (error) {
      log.warn({ event: 'acknowledgement_unsent', ...work.fields, ...failure(error) });
    }
  }
  // A person waiting on this reply hears a plain notice when none can be produced, whatever the cause.
  const tell = async (notice: keyof typeof NOTICES) => {
    if (!work.notify) return;
    try {
      await work.deliver(NOTICES[notice]);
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
  // A failed model call is tried once more only when every model was down. Otherwise the person is told plainly,
  // in a fixed notice, rather than hearing nothing.
  for (let attempt = 1; ; attempt += 1) {
    try {
      const reply = await answer(turns, signal, work.site, work.record.event_id, work.requester);
      result.reply = reply.reply;
      result.served = reply.served;
      headers = reply.headers;
      fallback = reply.fallback ?? null;
      result.steps = reply.steps ?? null;
      break;
    } catch (error) {
      cause = failure(error);
      if (signal.aborted) return await ended();
      // The router's ModelError carries each model's class; nothing else about the failure decides the outcome.
      const code = error instanceof ModelError ? error.message : 'router_request_failed';
      const notice = code === 'tool_step_limit' ? 'step_limit' : code === 'model_credit' ? 'budget'
        : code === 'model_invalid' ? 'refused' : 'model';
      if (!work.notify) return finish('failed', code);
      // Only a chain whose every model was down is tried once more; any other class would fail, and alarm, again.
      if (error instanceof ModelError && error.retry && attempt === 1) continue;
      await tell(notice);
      return finish('failed', code);
    }
  }
  if (signal.aborted) return await ended();
  if (!result.reply || !result.served) {
    await tell('model');
    return finish('failed', 'incomplete_router_response');
  }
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
      const sourced = second.reply !== null && cites(second.reply);
      // A rewrite asked for sources replaces the answer only when it brings them, with or without a shortening: one
      // that gives up, or still cites nothing, would replace facts the model read with less.
      const kept = Boolean(second.reply && second.served) && (!needsCitation || sourced);
      if (kept && second.reply && second.served) {
        passed = Boolean(needsCitation) && sourced;
        result.reply = second.reply;
        result.served = second.served;
        headers = second.headers;
        fallback = second.fallback ?? null;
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
  let post: Post | void;
  try {
    post = await work.deliver(result.reply + fallbackLine(result.served, fallback));
  } catch (error) {
    cause = failure(error);
    return finish('delivery_unknown', 'delivery_unconfirmed');
  }
  return finish('delivered', null, post || undefined);
}

let statusRefused = false;
type ThreadStatus = Post & { refresh: () => Promise<void> };

// Slack clears the whole thread on any reply. Restore one request still working there.
function restore(threads: Set<ThreadStatus>, post: Post): boolean {
  for (const other of threads) {
    if (other.channel === post.channel && other.thread === post.thread) {
      void other.refresh();
      return true;
    }
  }
  return false;
}

// Keep Slack writes in order without making the model or delivery wait for them.
function progress(event: Event, set: SetStatus, acknowledge: () => Promise<void>, threads: Set<ThreadStatus>) {
  let active = true;
  let pending: Promise<boolean> | undefined;
  let queued = false;
  let tools = 0;
  const current = () => tools ? reading : thinking;
  const write = async (status: Status) => {
    try {
      await set(event, status);
      return true;
    } catch (error) {
      if (!statusRefused) log.warn({ event: 'slack_status_refused', ...failure(error) });
      statusRefused = true;
      return false;
    }
  };
  const refresh = async (first = false) => {
    if (!active) return;
    if (pending) {
      queued = true;
      return;
    }
    queued = false;
    const status = current();
    pending = write(status);
    const accepted = await pending;
    if (!active) return;
    pending = undefined;
    if (first && !accepted) {
      try {
        await acknowledge();
      } catch (error) {
        log.warn({ event: 'acknowledgement_unsent', event_id: event.event_id, ...failure(error) });
      }
    }
    if (queued) void refresh();
  };
  const timer = setInterval(() => { void refresh(); }, 60_000).unref();
  const thread = { channel: event.channel, thread: event.thread, refresh };
  threads.add(thread);
  void refresh(true);
  return {
    tool(start: boolean) {
      const before = current();
      tools += start ? 1 : -1;
      if (before !== current()) void refresh();
    },
    stop() {
      active = false;
      threads.delete(thread);
      clearInterval(timer);
    },
    async finish(answered: boolean) {
      // A write in flight can reach Slack after the reply that would have cleared it.
      const late = await pending;
      if ((!answered || late) && !restore(threads, event)) {
        await write('');
        // Another request may have started while the clear was in flight.
        restore(threads, event);
      }
    },
  };
}

export class Runtime {
  private readonly stopping = new AbortController();
  private readonly running = new Set<Promise<unknown>>();
  private readonly threads = new Set<ThreadStatus>();

  // `acknowledge`: a person waits in Slack, so each request is acknowledged at once and held until it is answered.
  // Script mode writes an outbox and passes false.
  constructor(private readonly config: Config, private readonly state: State, private readonly answer: Router,
              private readonly deliver: Send, private readonly history: History, private readonly offer?: Offer,
              private readonly acknowledge: boolean | SetStatus = false) {}

  posted(post: Post) {
    restore(this.threads, post);
  }

  private async send(event: Event, reply: string) {
    await this.deliver(event, reply);
    this.posted(event);
  }

  // Answers each acknowledged request that has no final message yet and no handler running: one a stopped process
  // left, or one whose notice failed to send. Run at start and on an interval. A row is released only once its
  // message is sent; a reply already delivered needs none; after a day the row is dropped, with a log line.
  async recover(now = Date.now()): Promise<void> {
    for (const orphan of this.state.orphans()) {
      if (orphan.status === 'delivered') {
        this.state.release(orphan.event_id);
        continue;
      }
      if (now - orphan.held_at > 86_400_000) {
        log.warn({ event: 'orphan_expired', event_id: orphan.event_id });
        this.state.release(orphan.event_id);
        continue;
      }
      try {
        await this.send({ event_id: orphan.event_id, kind: 'mention', text: '', channel: orphan.channel,
          thread: orphan.thread, ts: orphan.thread, threaded: true }, NOTICES.unfinished);
        log.info({ event: 'orphan_answered', event_id: orphan.event_id });
        this.state.release(orphan.event_id);
      } catch (error) {
        log.warn({ event: 'notice_unsent', event_id: orphan.event_id, notice: 'unfinished', ...failure(error) });
      }
    }
  }

  // Ends every request still running with the restart notice, then returns, so a stop never ends one silently.
  async stop(): Promise<void> {
    this.stopping.abort(SHUTDOWN);
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  async receive(envelope: unknown, signal: AbortSignal, site?: CallSite): Promise<Outcome | undefined> {
    const event = admit(this.config, envelope);
    if (!event || signal.aborted) return;
    // A request that arrives while the process stops is told so, not dropped.
    if (this.stopping.signal.aborted) {
      if (!this.acknowledge) return;
      try {
        await this.send(event, NOTICES.restart);
      } catch (error) {
        log.warn({ event: 'notice_unsent', event_id: event.event_id, notice: 'restart', ...failure(error) });
      }
      return;
    }
    return this.track(this.handle(event, AbortSignal.any([signal, this.stopping.signal]), site ?? ['reply', event.thread]));
  }

  private async track<T>(task: Promise<T>): Promise<T> {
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

  private async handle(event: Event, signal: AbortSignal, site: CallSite): Promise<Outcome> {
    let answered = false;
    let status: ReturnType<typeof progress> | undefined;
    const answer: Router = (turns, signal, site, id, user) => status
      ? this.answer(turns, signal, site, id, user, undefined, status.tool)
      : this.answer(turns, signal, site, id, user);
    const result = await run(this.state, answer, {
      site,
      record: { event_id: event.event_id, kind: event.kind },
      fields: { event_id: event.event_id, kind: event.kind },
      started: 'event_admitted',
      finished: 'reply_finished',
      // Fail closed: a thread that cannot be read is never answered as if it were empty.
      prepare: async (signal) => [
        ...this.config.thread_history && event.threaded ? await this.history(event, signal) : [],
        proposalTurn(this.config, this.offer, event.event_id, event.text),
      ],
      refusal: 'thread_history_failed',
      deliver: async (reply) => {
        status?.stop();
        await this.send(event, reply);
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
        const acknowledge = () => this.send(event, ACKNOWLEDGED);
        if (typeof this.acknowledge === 'function') status = progress(event, this.acknowledge, acknowledge, this.threads);
        else await acknowledge();
      } } : {},
    }, signal).finally(() => {
      if (!status) return;
      status.stop();
      // Drain outstanding Slack writes on shutdown without holding up a delivered reply.
      void this.track(status.finish(answered));
    });
    // Released only once the reply or a notice reached the person; otherwise `recover` sends the notice later.
    if (answered) this.state.release(event.event_id);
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
    + (tracks.length ? ` Tracks a lead_start may name: ${tracks.join(', ')}.` : '') + ']\n\n';
}
