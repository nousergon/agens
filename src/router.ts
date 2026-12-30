import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, generateText, isStepCount, wrapLanguageModel } from 'ai';
import type { LanguageModelMiddleware } from 'ai';
import { routerUrl, secret } from './config.js';
import type { Config } from './config.js';
import type { Toolbox } from './bash.js';
import { catalog } from './catalog.js';
import { classify, FixedError, ModelError } from './errors.js';
import { planReply } from './plan.js';
import { log } from './runtime.js';

type RouterHeaders = Record<string, string>;

export type Turn = { role: 'user' | 'assistant'; content: string };

export type CallSite = readonly [part: 'reply' | 'job' | 'lead' | 'wiki' | 'eval' | 'script', task: string];

function callSite([part, task]: CallSite): string {
  return `${part} ${task.trim() || '_'}`.replace(/[^a-zA-Z0-9 ./_#:-]/g, '_').slice(0, 80).trimEnd();
}

export type Router = (turns: readonly Turn[], signal: AbortSignal, site: CallSite, event_id?: string, requester?: string,
                      model?: string) => Promise<{
  reply: string | null;
  served: string | null;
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

// Only availability failures may use the SDK retries for a lead.
const leadRetries: LanguageModelMiddleware = {
  specificationVersion: 'v4',
  async wrapGenerate({ doGenerate }) {
    try {
      return await doGenerate();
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
export function router(config: Config, role: string, toolbox?: Toolbox,
                       context: () => string = () => '', inventory = catalog(config)): Router {
  const key = secret(config.router.key_env);
  const provider = createOpenAICompatible({ name: 'router', baseURL: routerUrl(config), apiKey: key });
  // A model the router lists with mode `responses` takes the Responses API through the same router and key.
  const responses = createOpenAI({ baseURL: routerUrl(config), apiKey: key });
  // Only a complete reply proves a model's setup works again; an empty or unattributed one leaves it listed.
  const answered = (model: string, { reply, served }: { reply: string | null; served: string | null }) => {
    if (reply !== null && served !== null) inventory.setup(model, true);
  };
  return async (turns, signal, site, event_id, requester, override) => {
    const label = callSite(site);
    // Configured API models do not wait on the list: a failed read leaves every model unclassified, and an
    // unclassified model runs on the API for anyone a plan may serve and is refused to anyone else.
    await inventory.load(signal, event_id);
    const model = override ?? config.router.model;
    const shared = context();
    const tools = toolbox?.tools(event_id, requester);
    let requests = 0;
    const requested = () => { requests += 1; };
    signal.throwIfAborted();
    try {
      const kind = inventory.kind(model);
      // Only the listed users' own requests run on a plan, or on a model that may be one.
      if (kind !== 'api' && requester !== undefined && !config.users.includes(requester)) {
        throw new ModelError('model_requester_refused');
      }
      if (kind === 'plan') {
        const planned = await planReply({ model, baseUrl: routerUrl(config), key, turns, signal, requested,
          callSite: label, statePath: config.state_path,
          system: shared ? role + '\n\n' + shared : role,
          ...(toolbox && tools ? { tools, maxSteps: toolbox.max_steps } : {}) });
        answered(model, planned);
        return planned;
      }
      const viaResponses = inventory.responses(model);
      const languageModel = viaResponses ? responses.responses(model) : provider(model);
      const isLead = site[0] === 'lead';
      const result = await generateText({
        headers: { 'krepis-call-site': label },
        model: isLead ? wrapLanguageModel({ model: languageModel, middleware: leadRetries }) : languageModel,
        // `store: false` asks for the response not to be stored for later retrieval, and `forceReasoning` (the SDK does not know the
        // router's model names) asks for the encrypted reasoning that each tool step must then send back.
        ...(viaResponses ? { providerOptions: { openai: { store: false, forceReasoning: true } } } : {}),
        system: shared ? [{ role: 'system', content: role }, { role: 'system', content: shared }] : role,
        messages: turns.map(({ role, content }) => ({ role, content })),
        ...(toolbox && tools ? { tools, stopWhen: isStepCount(toolbox.max_steps) } : {}),
        abortSignal: signal,
        maxRetries: isLead ? 7 : 0,
        telemetry: { isEnabled: false },
        onWarning: () => {},
        onStepStart: requested,
      });
      if (toolbox && result.finishReason === 'tool-calls') throw new FixedError('tool_step_limit');
      const reply = { reply: result.text.trim() || null, served: result.response.modelId || null };
      answered(model, reply);
      return { ...reply, headers: routerHeaders(result.response.headers), steps: result.steps.length };
    } catch (error) {
      signal.throwIfAborted();
      const failed = classify(error);
      if (failed === 'model_setup') {
        inventory.setup(model, false);
        log.error({ event: 'model_setup_failed', event_id, model });
      } else if (failed === 'model_credit') {
        log.warn({ event: 'model_failed', event_id, model, error: failed });
      }
      throw new ModelError(failed, error, { model, requests });
    }
  };
}
