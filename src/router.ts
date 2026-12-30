import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, generateText, isStepCount, wrapLanguageModel } from 'ai';
import type { LanguageModelMiddleware, ToolSet } from 'ai';
import { routerUrl, secret } from './config.js';
import type { Config } from './config.js';
import type { Toolbox } from './bash.js';
import { catalog } from './catalog.js';
import type { Catalog } from './catalog.js';
import { classify, FixedError, ModelError } from './errors.js';
import type { Attempt, ModelClass } from './errors.js';
import { planReply } from './plan.js';
import { log } from './runtime.js';

type RouterHeaders = Record<string, string>;

export type Turn = { role: 'user' | 'assistant'; content: string };

export type CallSite = readonly [part: 'reply' | 'job' | 'lead' | 'wiki' | 'eval' | 'script', task: string];

function callSite([part, task]: CallSite): string {
  return `${part} ${task.trim() || '_'}`.replace(/[^a-zA-Z0-9 ./_#:-]/g, '_').slice(0, 80).trimEnd();
}

export type Router = (turns: readonly Turn[], signal: AbortSignal, site: CallSite, event_id?: string, requester?: string,
                      lead?: { models: string[]; tried: Attempt[] }, tool?: (start: boolean) => void) => Promise<{
  reply: string | null;
  served: string | null;
  headers?: RouterHeaders;
  steps?: number;
  // The first model in the chain that failed and its code, set only when a later model answered.
  fallback?: Fallback | null;
}>;

// The failures that move on to the next model; a 400 (model_invalid) is not one of them.
const movesOn = ['model_limit', 'model_credit', 'model_down', 'model_setup', 'model_requester_refused'] as const;
export type MovedOn = typeof movesOn[number];
export type Fallback = { from: string; error: MovedOn };
const moved = (code: ModelClass): code is MovedOn => (movesOn as readonly string[]).includes(code);

function routerHeaders(headers: Record<string, string> | undefined): RouterHeaders {
  const picked: RouterHeaders = {};
  for (const name of ['x-litellm-attempted-fallbacks', 'x-litellm-model-id']) {
    const value = headers?.[name];
    if (value != null) picked[name] = value;
  }
  return picked;
}

// What a router reads for the App Home pick. A pick covers conversations only: a job or a script runs on
// `router.models`, so neither the pick nor the router's list reaches it, and it never clears a stored pick.
export function pickFor(conversation: boolean, pick: (listed: readonly string[] | null) => string | null,
                        inventory: Pick<Catalog, 'pickable'>) {
  return conversation
    ? { pick, pickable: () => inventory.pickable }
    : { pick: () => null, pickable: () => null };
}

// A confirmed pick leads and the rest of the configured list stays as fallbacks.
export function models(config: Config, pick: string | null, pickable: readonly string[] | null) {
  if (pick === null || !config.model_picker || !pickable?.includes(pick)) {
    return { chain: config.router.models, source: 'config' as const };
  }
  return { chain: [pick, ...config.router.models.filter((model) => model !== pick)], source: 'pick' as const };
}

// The SDK also retries rate limits and conflicts. Keep their usual fallback rules even for leads.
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

// Both transports execute these same tools. Only the start and end cross into the runtime.
function watchTools(tools: ToolSet, notify: (start: boolean) => void): ToolSet {
  const watched = { ...tools };
  for (const [name, definition] of Object.entries(tools)) {
    const execute = definition.execute;
    if (!execute) continue;
    watched[name] = { ...definition, execute: async (...args: Parameters<typeof execute>) => {
      notify(true);
      try {
        return await execute(...args);
      } finally {
        notify(false);
      }
    } };
  }
  return watched;
}

// Model selection is local. Both transports attempt one model and report the same failures.
export function router(config: Config, role: string, pick: (listed: readonly string[] | null) => string | null = () => null,
                       pickable: () => readonly string[] | null = () => null, toolbox?: Toolbox,
                       context: () => string = () => '', inventory = catalog(config)): Router {
  const key = secret(config.router.key_env);
  const provider = createOpenAICompatible({ name: 'router', baseURL: routerUrl(config), apiKey: key });
  // A model the router lists with mode `responses` takes the Responses API through the same router and key.
  const responses = createOpenAI({ baseURL: routerUrl(config), apiKey: key });
  // Only a complete reply proves a model's setup works again; an empty or unattributed one leaves it listed.
  const answered = (model: string, { reply, served }: { reply: string | null; served: string | null }) => {
    if (reply !== null && served !== null) inventory.setup(model, true);
  };
  return async (turns, signal, site, event_id, requester, lead, tool) => {
    const label = callSite(site);
    // Configured API models do not wait on the list: a failed read leaves every model unclassified, and an
    // unclassified model runs on the API for anyone a plan may serve and is refused to anyone else.
    await inventory.load(signal, event_id);
    const listed = lead ? null : pickable();
    const chain = lead?.models ?? models(config, pick(listed), listed).chain;
    const shared = context();
    // One reply has one step budget across the chain: each model request counts once, where it is made (the AI SDK's
    // per-step hook, or the plan connector's report). A model that made more than one request had tool calls, run
    // or not, whose effects can be neither undone nor safely repeated, so no other model follows it.
    const available = toolbox?.tools(event_id, requester);
    const tools = available && tool ? watchTools(available, tool) : available;
    let used = 0;
    let requests = 0;
    const requested = () => { requests += 1; used += 1; };
    let fallback: Fallback | null = null;
    // A lead retains earlier failures even if its deadline interrupts the next request.
    const tried: Attempt[] = lead?.tried ?? [];
    for (const [index, model] of chain.entries()) {
      signal.throwIfAborted();
      const left = toolbox ? toolbox.max_steps - used : 0;
      requests = 0;
      try {
        const kind = inventory.kind(model);
        // Only the listed users' own requests run on a plan, or on a model that may be one; anyone else's goes on.
        if (kind !== 'api' && requester !== undefined && !config.users.includes(requester)) {
          throw new ModelError('model_requester_refused');
        }
        if (kind === 'plan') {
          const planned = await planReply({ model, baseUrl: routerUrl(config), key, turns, signal, requested,
            callSite: label, statePath: config.state_path,
            system: shared ? role + '\n\n' + shared : role,
            ...(tools ? { tools, maxSteps: left } : {}) });
          answered(model, planned);
          return { ...planned, fallback };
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
          ...(tools ? { tools, stopWhen: isStepCount(left) } : {}),
          abortSignal: signal,
          maxRetries: isLead ? 7 : 0,
          telemetry: { isEnabled: false },
          onWarning: () => {},
          onStepStart: requested,
        });
        if (toolbox && result.finishReason === 'tool-calls') throw new FixedError('tool_step_limit');
        const reply = { reply: result.text.trim() || null, served: result.response.modelId || null };
        answered(model, reply);
        return { ...reply, headers: routerHeaders(result.response.headers), steps: result.steps.length, fallback };
      } catch (error) {
        signal.throwIfAborted();
        const failed = classify(error);
        tried.push({ model, error: failed, requests });
        const next = index + 1 < chain.length && moved(failed) && requests <= 1 && (!toolbox || toolbox.max_steps > used);
        // A sign-in or setup failure needs the operator whether or not another model answers, so it logs at error.
        if (failed === 'model_setup') {
          inventory.setup(model, false);
          log.error({ event: 'model_setup_failed', event_id, model, next });
        } else if (next || failed === 'model_credit') {
          log.warn({ event: 'model_failed', event_id, model, error: failed, next });
        }
        // The chain ends here with every model's class, and the runtime decides the notice and any retry from them.
        if (!next || !moved(failed)) throw new ModelError(failed, error, tried);
        fallback ??= { from: model, error: failed };
      }
    }
    throw new ModelError('model_setup', undefined, tried);
  };
}
