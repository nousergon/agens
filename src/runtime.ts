import pino from 'pino';
import { APIError } from 'openai';
import type { Config } from './config.js';
import { admit } from './events.js';
import { issueLink } from './issues.js';
import type { Event } from './events.js';
import { routerHeaders } from './router.js';
import type { Router } from './router.js';
import type { Result, State } from './state.js';

export const log = pino({ base: null });

export type Send = (event: Event, reply: string) => Promise<void>;

export class Runtime {
  constructor(private readonly config: Config, private readonly state: State, private readonly answer: Router,
              private readonly send: Send) {}

  async receive(envelope: unknown, signal: AbortSignal): Promise<Result | undefined> {
    const event = admit(this.config, envelope);
    if (!event || signal.aborted) return;
    if (!this.state.claim(event)) return this.state.result(event.event_id);

    const result: Result = { event_id: event.event_id, kind: event.kind, status: 'unfinished',
      reply: null, seconds: null, served: null, error: null };
    const started = performance.now();
    let headers: Record<string, string> | undefined;
    const finish = (status: Result['status'], error: string | null) => {
      result.status = status;
      result.seconds = Math.round(performance.now() - started) / 1000;
      result.error = error;
      this.state.save(result);
      log.info({ event: 'reply_finished', event_id: result.event_id, kind: result.kind,
        status, seconds: result.seconds, served: result.served, error, router_headers: headers });
      return result;
    };

    log.info({ event: 'event_admitted', event_id: event.event_id, kind: event.kind });
    const link = issueLink(this.config, event.text);
    if (link) {
      result.reply = link;
      result.served = 'issue_link';
    } else {
      try {
        const answer = await this.answer(event.text, signal);
        result.reply = answer.reply;
        result.served = answer.served;
        headers = answer.headers;
      } catch (error) {
        if (error instanceof APIError) headers = routerHeaders(error.headers);
        return signal.aborted ? finish('unfinished', 'deadline') : finish('failed', 'router_request_failed');
      }
    }
    if (signal.aborted) return finish('unfinished', 'deadline');
    if (!result.reply || !result.served) return finish('failed', 'incomplete_router_response');

    // A crash or failed acknowledgement after this write leaves delivery unknown.
    // Redelivery cannot repeat a send, even across processes or restarts.
    this.state.save({ ...result, status: 'delivery_unknown', error: 'delivery_unconfirmed' });
    try {
      await this.send(event, result.reply);
    } catch {
      return finish('delivery_unknown', 'delivery_unconfirmed');
    }
    return finish('delivered', null);
  }
}
