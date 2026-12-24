import pino from 'pino';
import type { Config } from './config.js';
import { failure } from './errors.js';
import { admit } from './events.js';
import type { Event } from './events.js';
import type { Router, Turn } from './router.js';
import type { Result, State } from './state.js';

export const log = pino({ base: null });

export type Send = (event: Event, reply: string) => Promise<void>;
// Runs after each admitted event, to offer the conversation's proposal files as Approve cards.
export type Offer = (event: Event) => Promise<void>;
// The thread's earlier turns, oldest first, starting with a user turn.
export type History = (event: Event, signal: AbortSignal) => Promise<Turn[]>;

// One unit of work through the shared lifecycle: a durable claim, the turns to send, one model
// call and at most one delivery. Only the identity fields, never text, reach the log lines.
export type Work = {
  record: Pick<Result, 'event_id' | 'kind'>;
  fields: Record<string, string>;
  started: string;
  finished: string;
  // Builds the turns. A throw fails the work closed with `refusal` before any model call.
  prepare: (signal: AbortSignal) => Promise<Turn[]>;
  refusal: string;
  deliver: (reply: string) => Promise<void>;
  // A person is waiting on this reply: a failed model call is retried once and then answered with a fixed notice.
  // Scheduled work is retried by its own timer, so it posts nothing on failure.
  notify?: boolean;
};

// What the person sees when no reply can be produced. Fixed text: nothing from the failure reaches it.
export const NOTICES = {
  step_limit: 'I could not finish that within the steps I am allowed, so I stopped. Could you narrow the question?',
  budget: 'I cannot answer right now because my model budget for this period is used up.',
  model: 'I could not get an answer from my model service just now. Please try again in a few minutes.',
} as const;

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
  let cause: ReturnType<typeof failure> | undefined;
  const finish = (status: Result['status'], error: string | null) => {
    result.status = status;
    result.seconds = Math.round(performance.now() - started) / 1000;
    result.error = error;
    state.save(result);
    state.done(result.event_id);
    log.info({ event: work.finished, ...work.fields, status, seconds: result.seconds, served: result.served, error,
      cause, router_headers: headers, steps: result.steps ?? undefined });
    return result;
  };

  log.info({ event: work.started, ...work.fields });
  let turns: Turn[];
  try {
    turns = await work.prepare(signal);
  } catch (error) {
    cause = failure(error);
    return signal.aborted ? finish('unfinished', 'deadline') : finish('failed', work.refusal);
  }
  if (signal.aborted) return finish('unfinished', 'deadline');
  // A failed model call is tried once more, except when the loop hit its step limit or the router says the budget
  // is spent. Then the person is told plainly, in a fixed notice, rather than hearing nothing.
  for (let attempt = 1; ; attempt += 1) {
    try {
      const reply = await answer(turns, signal, work.record.event_id);
      result.reply = reply.reply;
      result.served = reply.served;
      headers = reply.headers;
      result.steps = reply.steps ?? null;
      break;
    } catch (error) {
      cause = failure(error);
      if (signal.aborted) return finish('unfinished', 'deadline');
      const code = cause.error === 'tool_step_limit' ? cause.error : 'router_request_failed';
      const notice = code === 'tool_step_limit' ? 'step_limit' : cause.platform === 'budget_exceeded' ? 'budget' : 'model';
      if (!work.notify) return finish('failed', code);
      if (notice === 'model' && attempt === 1) continue;
      try {
        await work.deliver(NOTICES[notice]);
      } catch (sent) {
        log.warn({ event: 'notice_unsent', ...work.fields, notice, ...failure(sent) });
      }
      return finish('failed', code);
    }
  }
  if (signal.aborted) return finish('unfinished', 'deadline');
  if (!result.reply || !result.served) return finish('failed', 'incomplete_router_response');

  // A crash after this write leaves delivery unknown; a repeat cannot send again, even across
  // processes or restarts. After a restart the row counts as failed.
  state.save({ ...result, status: 'delivery_unknown', error: 'send_pending' });
  try {
    await work.deliver(result.reply);
  } catch (error) {
    cause = failure(error);
    return finish('delivery_unknown', 'delivery_unconfirmed');
  }
  return finish('delivered', null);
}

export class Runtime {
  constructor(private readonly config: Config, private readonly state: State, private readonly answer: Router,
              private readonly send: Send, private readonly history: History, private readonly offer?: Offer) {}

  async receive(envelope: unknown, signal: AbortSignal): Promise<Outcome | undefined> {
    const event = admit(this.config, envelope);
    if (!event || signal.aborted) return;
    const result = await run(this.state, this.answer, {
      record: { event_id: event.event_id, kind: event.kind },
      fields: { event_id: event.event_id, kind: event.kind },
      started: 'event_admitted',
      finished: 'reply_finished',
      // Fail closed: a thread that cannot be read is never answered as if it were empty.
      prepare: async (signal) => [
        ...this.config.thread_history && event.threaded ? await this.history(event, signal) : [],
        { role: 'user', content: event.text },
      ],
      refusal: 'thread_history_failed',
      deliver: (reply) => this.send(event, reply),
      notify: true,
    }, signal);
    await this.offer?.(event).catch((error: unknown) => {
      log.error({ event: 'proposal_intake_failed', event_id: event.event_id, ...failure(error) });
    });
    return result;
  }
}
