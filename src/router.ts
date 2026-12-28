import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, isStepCount } from 'ai';
import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import type { Toolbox } from './bash.js';
import { FixedError } from './errors.js';
import { log } from './runtime.js';

type RouterHeaders = Record<string, string>;

export type Turn = { role: 'user' | 'assistant'; content: string };
type SkipReason = 'model_limit' | 'model_credit' | 'model_down' | 'model_setup';
export type Skipped = { model: string; reason: SkipReason };
type RouterContext = { user?: string; chain?: readonly string[] };

export type Router = (turns: readonly Turn[], signal: AbortSignal, event_id?: string,
  context?: RouterContext) => Promise<{
  reply: string | null;
  served: string | null;
  headers?: RouterHeaders;
  steps?: number;
  skipped?: Skipped[];
}>;

function routerHeaders(headers: Record<string, string> | undefined): RouterHeaders {
  const picked: RouterHeaders = {};
  for (const name of ['x-litellm-attempted-fallbacks', 'x-litellm-model-id']) {
    const value = headers?.[name];
    if (value != null) picked[name] = value;
  }
  return picked;
}

const model = z.object({ id: z.string() });
const namedModel = model.extend({ display_name: z.string().nullish(), description: z.string().nullish() });
type Model = z.infer<typeof namedModel>;

// Health and App Home share the last good list. Before the first successful refresh the
// list is unknown, so a stored pick waits until it can be checked.
export class Catalog {
  private ids: readonly string[] | null = null;
  private names = new Map<string, Model>();

  constructor(private readonly list: (signal: AbortSignal) => Promise<readonly Model[]>,
              private readonly picker = true) {}

  async refresh(signal: AbortSignal): Promise<readonly string[]> {
    const rows = await this.list(signal);
    const named = this.picker ? rows.filter(({ description }) => description) : [];
    if (this.picker && !named.length) log.warn({ event: 'model_names_missing' });
    this.names = new Map(named.map((row) => [row.id, row]));
    this.ids = [...new Set((named.length ? named : rows).map(({ id }) => id))].sort();
    return this.ids;
  }

  name(id: string) {
    return this.names.get(id)?.display_name || id;
  }

  version(id: string) {
    return this.names.get(id)?.description;
  }

  get size() {
    return this.ids?.length ?? 0;
  }

  // Only options that fit Slack's static_select can be picked or kept as a pick.
  get pickable(): readonly string[] | null {
    if (!this.picker || !this.ids) return null;
    return this.ids.filter((id) => this.name(id).length <= 75 && id.length <= 150).slice(0, 100);
  }

  // Every model the router lists, whatever the picker's display cap.
  get listed(): readonly string[] | null {
    return this.ids;
  }
}

export function catalog(config: Config): Catalog {
  const key = secret(config.router.key_env);
  const picker = !!config.model_picker;
  const modelList = z.object({ data: z.array(picker ? namedModel : model) });
  return new Catalog(async (signal) => {
    const response = await fetch(`${config.router.base_url}/models`, { signal, redirect: 'error',
      headers: { authorization: `Bearer ${key}`, ...(picker && { 'anthropic-version': '2023-06-01' }) } });
    if (!response.ok) throw new FixedError('router_models_failed', response);
    return modelList.parse(await response.json()).data;
  }, picker);
}

// A confirmed pick leads and the rest of the configured list stays as fallbacks.
export function models(config: Config, pick: string | null, pickable: readonly string[] | null) {
  if (pick === null || !config.model_picker || !pickable?.includes(pick)) {
    return { chain: config.router.models, source: 'config' as const };
  }
  return { chain: [pick, ...config.router.models.filter((model) => model !== pick)], source: 'pick' as const };
}

type FailureFields = { statusCode?: unknown; status?: unknown; code?: unknown; type?: unknown; name?: unknown;
  data?: { error?: unknown }; responseBody?: unknown; cause?: unknown };
const skipTypes: Record<string, SkipReason> = {
  model_limit: 'model_limit', rate_limit_exceeded: 'model_limit', rate_limit_error: 'model_limit',
  too_many_requests: 'model_limit', requests: 'model_limit',
  model_credit: 'model_credit', budget_exceeded: 'model_credit', insufficient_quota: 'model_credit',
  insufficient_funds: 'model_credit', billing_not_active: 'model_credit', credit_exhausted: 'model_credit',
  model_down: 'model_down', internal_error: 'model_down', service_unavailable: 'model_down',
  server_error: 'model_down', api_connection_error: 'model_down', timeout: 'model_down',
  model_setup: 'model_setup', authentication_error: 'model_setup', permission_error: 'model_setup',
  not_found_error: 'model_setup', invalid_request_error: 'model_setup', model_not_found: 'model_setup',
  invalid_model: 'model_setup', unsupported_model: 'model_setup', configuration_error: 'model_setup',
};
const networkCodes = new Set<unknown>(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND',
  'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'ABORT_ERR']);

function errorType(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return undefined;
    seen.add(current);
    const fields = current as FailureFields;
    if (typeof fields.type === 'string') return fields.type;
    if (typeof fields.code === 'string' && skipTypes[fields.code]) return fields.code;
    const data = fields.data?.error;
    if (typeof data === 'string') return data;
    if (typeof data === 'object' && data !== null) {
      const detail = data as { type?: unknown; code?: unknown };
      if (typeof detail.type === 'string') return detail.type;
      if (typeof detail.code === 'string') return detail.code;
    }
    if (typeof fields.responseBody === 'string') {
      try {
        const body: unknown = JSON.parse(fields.responseBody);
        const detail = (body as { error?: { type?: unknown; code?: unknown }; type?: unknown; code?: unknown } | null)?.error
          ?? body as { type?: unknown; code?: unknown } | null;
        if (typeof detail?.type === 'string') return detail.type;
        if (typeof detail?.code === 'string') return detail.code;
      } catch {
        // Not JSON: fall through to the status.
      }
    }
    current = fields.cause;
  }
  return undefined;
}

function errorCode(error: unknown): unknown {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return undefined;
    seen.add(current);
    const fields = current as FailureFields;
    if (typeof fields.code === 'string') return fields.code;
    current = fields.cause;
  }
  return undefined;
}

function skipReason(error: unknown): SkipReason | undefined {
  const type = errorType(error);
  if (type !== undefined) {
    const exact = skipTypes[type];
    if (exact) return exact;
    if (/rate|limit|too_many/i.test(type)) return 'model_limit';
    if (/quota|credit|budget|billing/i.test(type)) return 'model_credit';
    if (/auth|permission|not_found|invalid_model|unsupported|configuration/i.test(type)) return 'model_setup';
  }
  const fields = typeof error === 'object' && error !== null ? error as FailureFields : {};
  const status = typeof fields.statusCode === 'number' ? fields.statusCode
    : typeof fields.status === 'number' ? fields.status : undefined;
  if (status === 429) return 'model_limit';
  if (status === 402) return 'model_credit';
  if (status !== undefined && status >= 400 && status < 500) return 'model_setup';
  if (status !== undefined && status >= 500 && status < 600) return 'model_down';
  const code = errorCode(error);
  if (networkCodes.has(code)) return 'model_down';
  const name = typeof fields.name === 'string' ? fields.name : undefined;
  if (name === 'TimeoutError' || name === 'AI_APIConnectionError') return 'model_down';
  return undefined;
}

// No SDK telemetry, retries or warning output: a warning can carry request data, and the router
// owns retries through its fallbacks.
export function router(config: Config, role: string, pick: (listed: readonly string[] | null) => string | null = () => null,
                       pickable: () => readonly string[] | null = () => null, toolbox?: Toolbox,
                       context: () => string = () => ''): Router {
  const provider = createOpenAICompatible({ name: 'router', baseURL: config.router.base_url,
    apiKey: secret(config.router.key_env) });
  return async (turns, signal, event_id, run) => {
    const listed = pickable();
    const chain = run?.chain?.length ? [...run.chain] : models(config, pick(listed), listed).chain;
    const shared = context();
    const skipped: Skipped[] = [];
    const toolContext = run?.user !== undefined ? { user: run.user } : undefined;
    for (let index = 0; index < chain.length; index += 1) {
      const model = chain[index]!;
      const fallbacks = chain.slice(index + 1);
      try {
        const result = await generateText({
          model: provider(model),
          // The shared notes are read for each request and sent as their own system message after the role, so the role's
          // prefix still caches and this data stays apart from the role's instructions.
          system: shared ? [{ role: 'system', content: role }, { role: 'system', content: shared }] : role,
          messages: turns.map(({ role, content }) => ({ role, content })),
          ...(toolbox ? { tools: toolbox.tools(event_id, toolContext), stopWhen: isStepCount(toolbox.max_steps) } : {}),
          providerOptions: { router: { fallbacks } },
          abortSignal: signal,
          maxRetries: 0,
          telemetry: { isEnabled: false },
          onWarning: () => {},
        });
        // The loop stopped at max_steps while the model still wanted a tool: there is no reply to send.
        if (toolbox && result.finishReason === 'tool-calls') throw new FixedError('tool_step_limit');
        return {
          reply: result.text.trim() || null,
          served: result.response.modelId || null,
          headers: routerHeaders(result.response.headers),
          steps: result.steps.length,
          skipped,
        };
      } catch (error) {
        if (signal.aborted || index === chain.length - 1) throw error;
        const reason = skipReason(error);
        if (!reason) throw error;
        skipped.push({ model, reason });
      }
    }
    throw new FixedError('router_models_failed');
  };
}
