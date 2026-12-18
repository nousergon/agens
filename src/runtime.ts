import pino from 'pino';
import { APIError } from 'openai';
import type { Config } from './config.js';
import { admit } from './events.js';
import type { Event } from './events.js';
import { parseAsk, scripted } from './filing.js';
import type { Filer } from './filing.js';
import { routerHeaders } from './router.js';
import type { Router } from './router.js';
import type { Result, State } from './state.js';

export const log = pino({ base: null });

export type Send = (event: Event, reply: string) => Promise<void>;

export class Runtime {
  constructor(private readonly config: Config, private readonly state: State, private readonly answer: Router,
              private readonly send: Send, private readonly file: Filer = scripted) {}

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
    const ask = parseAsk(event.text);
    try {
      if (ask) {
        const filing = await this.file(event, ask, signal);
        result.reply = filing.reply;
        // The operator's log alarm keys on this error line: a write failed, is unconfirmed, or was overridden.
        const alarm = filing.outcome === 'failed' || filing.outcome === 'uncertain' || filing.reason === 'filing_override';
        const level = alarm ? 'error' : 'info';
        log[level]({ event: 'filing_finished', event_id: event.event_id, outcome: filing.outcome,
          reason: filing.reason, issue: filing.issue });
      } else {
        const answer = await this.answer(event.text, signal);
        result.reply = answer.reply;
        result.served = answer.served;
        headers = answer.headers;
      }
    } catch (error) {
      if (error instanceof APIError) headers = routerHeaders(error.headers);
      return signal.aborted ? finish('unfinished', 'deadline') : finish('failed', 'router_request_failed');
    }
    // A filing reply reports a write that already happened or was refused, so it is sent even after the deadline.
    if (!ask && signal.aborted) return finish('unfinished', 'deadline');
    if (!result.reply || (!ask && !result.served)) return finish('failed', 'incomplete_router_response');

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
