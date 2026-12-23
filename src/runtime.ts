import pino from 'pino';
import type { Config } from './config.js';
import { failure } from './errors.js';
import { admit } from './events.js';
import type { Event } from './events.js';
import type { Router, Turn } from './router.js';
import type { Result, State } from './state.js';

export const log = pino({ base: null });

export type Send = (event: Event, reply: string) => Promise<void>;
// The thread's earlier turns, oldest first, starting with a user turn.
export type History = (event: Event, signal: AbortSignal) => Promise<Turn[]>;

export class Runtime {
  constructor(private readonly config: Config, private readonly state: State, private readonly answer: Router,
              private readonly send: Send, private readonly history: History) {}

  async receive(envelope: unknown, signal: AbortSignal): Promise<Result | undefined> {
    const event = admit(this.config, envelope);
    if (!event || signal.aborted) return;
    if (!this.state.claim(event)) return this.state.result(event.event_id);

    const result: Result = { event_id: event.event_id, kind: event.kind, status: 'unfinished',
      reply: null, seconds: null, served: null, error: null };
    const started = performance.now();
    let headers: Record<string, string> | undefined;
    let steps: number | undefined;
    let cause: ReturnType<typeof failure> | undefined;
    const finish = (status: Result['status'], error: string | null) => {
      result.status = status;
      result.seconds = Math.round(performance.now() - started) / 1000;
      result.error = error;
      this.state.save(result);
      this.state.done(result.event_id);
      log.info({ event: 'reply_finished', event_id: result.event_id, kind: result.kind,
        status, seconds: result.seconds, served: result.served, error, cause, router_headers: headers, steps });
      return result;
    };

    log.info({ event: 'event_admitted', event_id: event.event_id, kind: event.kind });
    // Fail closed: a thread that cannot be read is never answered as if it were empty.
    let earlier: Turn[] = [];
    if (this.config.thread_history && event.threaded) {
      try {
        earlier = await this.history(event, signal);
      } catch (error) {
        cause = failure(error);
        return signal.aborted ? finish('unfinished', 'deadline') : finish('failed', 'thread_history_failed');
      }
      if (signal.aborted) return finish('unfinished', 'deadline');
    }
    try {
      const answer = await this.answer([...earlier, { role: 'user', content: event.text }], signal, event.event_id);
      result.reply = answer.reply;
      result.served = answer.served;
      headers = answer.headers;
      steps = answer.steps;
    } catch (error) {
      cause = failure(error);
      if (signal.aborted) return finish('unfinished', 'deadline');
      return finish('failed', cause.error === 'tool_step_limit' ? cause.error : 'router_request_failed');
    }
    if (signal.aborted) return finish('unfinished', 'deadline');
    if (!result.reply || !result.served) return finish('failed', 'incomplete_router_response');

    // A crash after this write leaves delivery unknown; redelivery cannot repeat a send, even
    // across processes or restarts. After a restart the row counts as failed.
    this.state.save({ ...result, status: 'delivery_unknown', error: 'send_pending' });
    try {
      await this.send(event, result.reply);
    } catch (error) {
      cause = failure(error);
      return finish('delivery_unknown', 'delivery_unconfirmed');
    }
    return finish('delivered', null);
  }
}
