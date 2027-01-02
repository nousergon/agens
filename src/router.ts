import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, generateText, isStepCount, wrapLanguageModel } from 'ai';
import type { LanguageModelMiddleware } from 'ai';
import { randomBytes } from 'node:crypto';
import { routerUrl, secret } from './config.js';
import type { Config } from './config.js';
import type { Toolbox } from './bash.js';
import { catalog } from './catalog.js';
import type { Catalog } from './catalog.js';
import { classify, failure, FixedError, ModelError } from './errors.js';
import { planReply } from './plan.js';
import { log } from './runtime.js';
import { hide, start } from './trace.js';
import type { Trace } from './trace.js';

type RouterHeaders = Record<string, string>;

export type Turn = { role: 'user' | 'assistant'; content: string };

export type CallSite = readonly [part: 'reply' | 'job' | 'lead' | 'wiki' | 'eval' | 'script', task: string];

function callSite([part, task]: CallSite): string {
  return `${part} ${task.trim() || '_'}`.replace(/[^a-zA-Z0-9 ./_#:-]/g, '_').slice(0, 80).trimEnd();
}

export type Router = (turns: readonly Turn[], signal: AbortSignal, site: CallSite, event_id?: string, requester?: string,
                      selected?: string, trace?: Trace) => Promise<{
  reply: string | null;
  served: string | null;
  selected?: string;
  headers?: RouterHeaders;
  steps?: number;
}>;

function routerHeaders(headers: Record<string, string> | undefined): RouterHeaders {
  const picked: RouterHeaders = {};
  for (const name of ['x-litellm-attempted-fallbacks', 'x-litellm-model-id']) {
    const value = headers?.[name];
    if (value != null) picked[name] = value;
  }
  return picked;
}

// Conversations check the pick against the live options. Lead runs pass their selection directly.
// A job or a script runs on `router.model` and never reads or clears a stored pick.
export function pickFor(conversation: boolean, pick: (listed: readonly string[] | null) => string | null,
                        inventory: Pick<Catalog, 'pickable'>) {
  return conversation
    ? { pick, pickable: () => inventory.pickable }
    : { pick: () => null, pickable: () => null };
}

// Home and health read the same selection as the router.
export function activeModel(config: Config, pick: string | null, pickable: readonly string[] | null) {
  if (pick === null || !config.model_picker || !pickable?.includes(pick)) {
    return { active: config.router.model, source: 'config' as const };
  }
  return { active: pick, source: 'pick' as const };
}

// Check attribution before generateText substitutes the requested model for a missing one.
const checked: LanguageModelMiddleware = {
  specificationVersion: 'v4',
  async wrapGenerate({ doGenerate }) {
    try {
      const result = await doGenerate();
      if (!result.response?.modelId?.trim()) throw new ModelError('incomplete_router_response');
      return result;
    } catch (error) {
      if (APICallError.isInstance(error) && error.isRetryable) {
        const code = classify(error);
        if (code !== 'model_down') throw new ModelError(code, error);
      }
      throw error;
    }
  },
};

// Model selection is local. Both transports attempt one model and report the same failures.
export function router(config: Config, role: string, pick: (listed: readonly string[] | null) => string | null = () => null,
                       pickable: () => readonly string[] | null = () => null, toolbox?: Toolbox,
                       context: () => string = () => '', inventory = catalog(config)): Router {
  const key = secret(config.router.key_env);
  const provider = createOpenAICompatible({ name: 'router', baseURL: routerUrl(config), apiKey: key });
  // A model the router lists with mode `responses` takes the Responses API through the same router and key.
  const responses = createOpenAI({ baseURL: routerUrl(config), apiKey: key });
  hide(key);
  const answer: Router = async (turns, signal, site, event_id, requester, selected, trace) => {
    const label = callSite(site);
    // Configured API models do not wait on the list: a failed read leaves every model unclassified, and an
    // unclassified model runs on the API for anyone a plan may serve and is refused to anyone else.
    await inventory.load(signal, event_id);
    const listed = selected ? null : pickable();
    const model = selected ?? activeModel(config, pick(listed), listed).active;
    const shared = context();
    const definitions = toolbox?.tools(event_id, requester);
    const tools = definitions && trace ? trace.tools(definitions) : definitions;
    if (trace) trace.model = model;
    let requests = 0;
    const requested = () => { requests += 1; };
    signal.throwIfAborted();
    try {
      const kind = inventory.kind(model);
      // Only the listed users' own requests run on a plan or an unclassified model.
      if (kind !== 'api' && requester !== undefined && !config.users.includes(requester)) {
        throw new ModelError('model_requester_refused');
      }
      if (kind === 'plan') {
        const planned = await planReply({ model, baseUrl: routerUrl(config), key, turns, signal, requested,
          callSite: label, ...trace && { trace }, statePath: config.state_path,
          system: shared ? role + '\n\n' + shared : role,
          ...(tools && toolbox ? { tools, maxSteps: toolbox.max_steps } : {}) });
        inventory.setup(model, true);
        return { ...planned, selected: model };
      }
      const viaResponses = inventory.responses(model);
      const languageModel = viaResponses ? responses.responses(model) : provider(model);
      const isLead = site[0] === 'lead';
      let started: number;
      let input: unknown;
      let carried: () => void;
      const result = await generateText({
        headers: { 'krepis-call-site': label, ...trace && { traceparent: trace.traceparent } },
        model: wrapLanguageModel({ model: languageModel, middleware: checked }),
        // `store: false` asks for the response not to be stored for later retrieval, and `forceReasoning` (the SDK does not know the
        // router's model names) asks for the encrypted reasoning that each tool step must then send back.
        ...(viaResponses ? { providerOptions: { openai: { store: false, forceReasoning: true } } } : {}),
        system: shared ? [{ role: 'system', content: role }, { role: 'system', content: shared }] : role,
        messages: turns.map(({ role, content }) => ({ role, content })),
        ...(tools && toolbox ? { tools, stopWhen: isStepCount(toolbox.max_steps) } : {}),
        abortSignal: signal,
        maxRetries: isLead ? 7 : 0,
        telemetry: { isEnabled: false },
        onWarning: () => {},
        onStepStart: (step) => {
          requested();
          if (trace) {
            trace.routerTrace = true;
            carried = trace.sent();
            started = Date.now();
            const system = step.instructions;
            input = [typeof system === 'string' ? { role: 'system', content: system } : system, ...step.messages].flat();
          }
        },
        ...trace && { onStepFinish: (step) => {
          carried();
          trace.chat(started, input, step.text, step.usage.raw);
        } },
      });
      if (toolbox && result.finishReason === 'tool-calls') throw new FixedError('tool_step_limit');
      const reply = result.text.trim();
      if (!reply) throw new ModelError('incomplete_router_response');
      inventory.setup(model, true);
      return { reply, selected: model, served: result.response.modelId, headers: routerHeaders(result.response.headers), steps: result.steps.length };
    } catch (error) {
      const failed = classify(error);
      // The scan's refusal is a 400 that names no reason, so each request refused as invalid may be one. This comes
      // before the look at the signal: a call that is stopped after its refusal still was refused.
      if (trace && failed === 'model_invalid') trace.withheld = true;
      signal.throwIfAborted();
      if (failed === 'model_setup') {
        inventory.setup(model, false);
        log.error({ event: 'model_setup_failed', event_id, model });
      } else if (failed === 'model_credit') {
        log.warn({ event: 'model_failed', event_id, model, error: failed });
      }
      throw new ModelError(failed, error, model, requests);
    }
  };
  const folder = config.traces_path;
  if (!folder) return answer;
  return async (turns, signal, site, event_id, requester, selected, recorder) => {
    if (recorder) return answer(turns, signal, site, event_id, requester, selected, recorder);
    const traceId = randomBytes(16).toString('hex');
    const [part, task] = site;
    const trace = start({ traceId, file: traceId,
      about: { 'agens.part': part, 'agens.task': task, 'agens.event': event_id } }, config);
    let error: string | undefined;
    try {
      return await answer(turns, signal, site, event_id, requester, selected, trace);
    } catch (failed) {
      error = signal.aborted ? 'stopped' : failure(failed).error;
      throw failed;
    } finally {
      try {
        trace.write(folder, error ? 'failed' : 'ended', error);
      } catch {
        log.warn({ event: 'trace_unwritten', event_id });
      }
    }
  };
}
