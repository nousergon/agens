import { RequestError } from '@agentclientprotocol/sdk';
import { ErrorCode as BoltErrorCode } from '@slack/bolt';
import { ErrorCode as SocketModeErrorCode } from '@slack/socket-mode';
import { ErrorCode as WebApiErrorCode } from '@slack/web-api';
import { APICallError, RetryError } from 'ai';
import { z } from 'zod';

// Each failed model call maps to one class in classify.
const modelClass = z.enum(['model_limit', 'model_credit', 'model_down', 'model_setup', 'model_invalid',
  'model_requester_refused', 'tool_step_limit']);
type ModelClass = z.infer<typeof modelClass>;

// Every fixed code this program raises.
const codes = ['invalid_command', 'missing_argument', 'invalid_config', 'invalid_slack_config', 'role_pin_mismatch',
  ...modelClass.options,
  'missing_credential', 'state_identity_mismatch', 'invalid_deadline', 'script_requires_channel',
  'slack_start_failed', 'slack_send_failed', 'slack_history_failed', 'router_models_failed',
  'bash_sandbox_unavailable', 'bash_proxy_set', 'bash_run_failed', 'github_token_failed', 'invalid_questions', 'unknown_job',
  'invalid_run_id', 'prompt_pin_mismatch', 'slack_members_failed', 'job_channel_not_private', 'approvals_not_configured',
  'write_token_readable', 'write_conflict', 'github_refused', 'github_unconfirmed', 'invalid_note',
  'wiki_not_configured', 'wiki_locked', 'wiki_invalid_reply', 'wiki_check_failed', 'wiki_secret_found', 'wiki_scan_failed', 'wiki_sync_failed',
  'wiki_commit_failed', 'wiki_push_failed', 'leads_not_configured', 'lead_running', 'lead_limit', 'routine_refused', 'routine_limited',
  'routine_unconfirmed', 'routine_unreachable', 'unknown_fire', 'track_not_listed', 'lead_state_outdated', 'lead_reply_invalid', 'lead_result_unwritten', 'lead_fire_settled', 'lead_run_held', 'expert_outline_failed', 'expert_path_refused', 'report_invalid', 'report_too_long', 'report_path_refused', 'lead_outcome_refused', 'lead_capped', 'lead_model_unknown',
  'lead_models_invalid', 'model_pick_invalid'] as const;
export type Code = typeof codes[number];

// The diagnostic values a log line may carry. A value outside these lists logs as 'other'.
// Slack codes come from the SDKs' own enums; Node system codes name the failure without a path.
const sdkCodes = new Set<unknown>([
  ...Object.values(WebApiErrorCode), ...Object.values(SocketModeErrorCode), ...Object.values(BoltErrorCode),
  'ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENOTFOUND', 'ENOSPC', 'ABORT_ERR', 'ERR_SQLITE_ERROR',
  // Network failures that Node and its `fetch` report, including from an error's `cause`.
  'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);
// Error strings that Slack's Web API documents.
const platformErrors = new Set<unknown>([
  'invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'ratelimited',
  'missing_scope', 'not_allowed_token_type', 'channel_not_found', 'not_in_channel', 'is_archived',
  'msg_too_long', 'no_text', 'invalid_arguments', 'request_timeout', 'service_unavailable', 'internal_error',
  'fatal_error', 'already_reacted', 'no_reaction', 'invalid_name', 'message_not_found', 'too_many_reactions',
  'too_many_emoji', 'bad_timestamp', 'cant_react_to_message', 'external_channel_migrating',
  // The model router's error type when this key's budget is spent (LiteLLM's `budget_exceeded`).
  'budget_exceeded',
]);
const names = new Set<unknown>(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError',
  // The AI SDK's own error classes.
  'AI_APICallError', 'AI_RetryError', 'AI_NoSuchToolError', 'AI_InvalidToolInputError', 'AI_TypeValidationError',
  'AI_JSONParseError']);

type Diagnosis = { name: string; code?: string; platform?: string; status?: '4xx' | '5xx' | 'other' };
type Fields = { name?: unknown; code?: unknown; data?: { error?: unknown }; status?: unknown; statusCode?: unknown };

const known = (values: Set<unknown>, value: unknown) => values.has(value) ? value as string : 'other';

// A `fetch` failure carries its code in `cause`, whose own cause may carry it too.
// The chain is walked at most three levels down and stops if it circles back.
function causedCode(error: unknown): unknown {
  const seen = new Set<unknown>([error]);
  let current: unknown = error;
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const cause: unknown = (current as { cause?: unknown }).cause;
    if (typeof cause !== 'object' || cause === null || seen.has(cause)) return undefined;
    seen.add(cause);
    const code = (cause as { code?: unknown }).code;
    if (code != null) return code;
    current = cause;
  }
  return undefined;
}

// Read only recognised values from an error. Nothing else on it, such as request config,
// headers, bodies or message text, is read.
function diagnose(error: unknown): Diagnosis {
  const fields: Fields = typeof error === 'object' && error !== null ? error : {};
  const diagnosis: Diagnosis = { name: error instanceof Error ? known(names, fields.name) : 'other' };
  const code = fields.code ?? causedCode(error);
  if (code != null) diagnosis.code = known(sdkCodes, code);
  // Slack puts its error string here; an OpenAI-compatible API puts an object whose `type` names the error.
  const platform = fields.data?.error;
  if (platform != null) {
    diagnosis.platform = known(platformErrors, typeof platform === 'object' ? (platform as { type?: unknown }).type : platform);
  }
  const status = fields.statusCode ?? fields.status;
  if (typeof status === 'number') {
    diagnosis.status = status >= 400 && status < 500 ? '4xx' : status >= 500 && status < 600 ? '5xx' : 'other';
  }
  return diagnosis;
}

// Check each key before joining the path. A long key may be a secret, even when it contains dots.
const fieldPattern = /^[A-Za-z0-9_.-]{1,30}$/;
const maxFields = 10;

function safeFields(fields: readonly PropertyKey[][]): string[] {
  const result: string[] = [];
  for (const field of fields) {
    const value = field.length
      ? field.map((key) => typeof key === 'string' && fieldPattern.test(key) ? key : 'other').join('.')
      : 'other';
    if (result.includes(value)) continue;
    result.push(value);
    if (result.length === maxFields) break;
  }
  return result;
}

// An error whose message is a fixed code. It keeps only the diagnosis of its cause, never the cause.
export class FixedError extends Error {
  override readonly name = 'FixedError';
  readonly diagnosis: Diagnosis | undefined;
  readonly fields: string[] | undefined;

  constructor(message: Code, cause?: unknown, fields?: readonly PropertyKey[][]) {
    super(message);
    // A fixed error wrapping another keeps the inner one's diagnosis, which is about the real cause.
    if (cause !== undefined) this.diagnosis = cause instanceof FixedError ? cause.diagnosis : diagnose(cause);
    if (message === 'invalid_config' && fields !== undefined) this.fields = safeFields(fields);
  }
}

export const attempt = z.object({ model: z.string().min(1), error: modelClass, requests: z.int().nonnegative(),
  resetsAt: z.int().min(0).max(8640000000000).optional() });
export type Attempt = z.infer<typeof attempt>;

// Keep only a validated reset instant in Unix seconds. ACP uses RFC 3339, HTTP Retry-After
// gives either a delay in seconds or an HTTP date.
function resetTime(error: unknown): number | undefined {
  if (RetryError.isInstance(error)) error = error.lastError;
  if (error instanceof ModelError) return error.resetsAt;
  let at: number;
  if (error instanceof RequestError) {
    const data = z.object({ resetsAt: z.iso.datetime({ offset: true }) }).safeParse(error.data);
    if (!data.success) return;
    at = Date.parse(data.data.resetsAt);
  } else if (APICallError.isInstance(error)) {
    const value = error.responseHeaders?.['retry-after'];
    if (!value) return;
    if (/^\d+$/.test(value)) at = Date.now() + Number(value) * 1000;
    else {
      at = Date.parse(value);
      if (new Date(at).toUTCString() !== value) return;
    }
  } else return;
  if (at >= 0 && Number.isFinite(new Date(at).getTime())) return Math.ceil(at / 1000);
}

export class ModelError extends FixedError {
  declare readonly message: ModelClass;
  readonly resetsAt: number | undefined;
  readonly attempt?: Attempt;

  constructor(code: ModelClass, cause?: unknown, call?: { model: string; requests: number }) {
    super(code, cause);
    if (code === 'model_limit') this.resetsAt = resetTime(cause);
    if (call) this.attempt = { ...call, error: code, ...this.resetsAt !== undefined && { resetsAt: this.resetsAt } };
  }

  // A second request means tool calls whose effects a retry could repeat.
  get retry(): boolean {
    return this.message === 'model_down' && !!this.attempt && this.attempt.requests <= 1;
  }
}

// A sign-in or setup failure (401, 403, or a model the router does not have) needs the operator. An unclassified 4xx
// is the request itself. A 408 or any 5xx is the router or its upstream failing: the model is down for this call (decision 0030).
const statusClasses = new Map<number, ModelClass>([
  [429, 'model_limit'], [402, 'model_credit'], [503, 'model_down'], [408, 'model_down'],
  [401, 'model_setup'], [403, 'model_setup'], [404, 'model_setup'], [400, 'model_invalid'],
]);
// The connector's JSON-RPC errors (ACP), with the same meanings.
const planClasses = new Map<number, ModelClass>([
  [-32003, 'model_limit'], [-32004, 'model_credit'], [-32005, 'model_down'],
  [-32000, 'model_setup'], [-32600, 'model_invalid'], [-32602, 'model_invalid'],
]);

// The SDK omits data when the API sends a code without the usual message.
function quotaExceeded(error: APICallError): boolean {
  try {
    const data: unknown = error.data ?? JSON.parse(error.responseBody ?? '');
    return (data as { error?: { code?: unknown } } | null)?.error?.code === 'insufficient_quota';
  } catch {
    return false;
  }
}

// The one mapping from a failed model call to its class. A failure with no status, such as a refused connection, a
// timeout or an error nothing here names, is the model being down for this call.
export function classify(error: unknown): ModelClass {
  if (RetryError.isInstance(error)) error = error.lastError;
  if (error instanceof ModelError) return error.message;
  if (error instanceof FixedError && error.message === 'tool_step_limit') return 'tool_step_limit';
  if (error instanceof RequestError) return planClasses.get(error.code) ?? 'model_setup';
  if (!APICallError.isInstance(error) || error.statusCode === undefined) return 'model_down';
  const status = error.statusCode;
  // Anthropic reports an empty account as a 400; OpenAI reports a 429 with insufficient_quota.
  if (status === 400 && /credit balance is too low/i.test(error.message)) return 'model_credit';
  if (status === 429 && quotaExceeded(error)) return 'model_credit';
  const refusal = (error.data as { error?: { type?: unknown } } | undefined)?.error;
  // A router before its fixed statuses says a spent budget as 422 with LiteLLM's budget_exceeded. Only a 422 counts,
  // so a 400 still stops and a 401 or 403 still raises the setup alarm.
  if (status === 422 && refusal?.type === 'budget_exceeded') {
    return 'model_credit';
  }
  return statusClasses.get(status) ?? (status >= 400 && status < 500 ? 'model_invalid' : 'model_down');
}

// The only fields any error contributes to a log line.
export function failure(error: unknown) {
  if (error instanceof FixedError && codes.includes(error.message as Code)) {
    return { error: error.message, ...error.diagnosis, ...(error.fields?.length ? { fields: error.fields } : {}) };
  }
  return { error: 'unexpected_error', ...diagnose(error) };
}
