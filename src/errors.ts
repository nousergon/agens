import { ErrorCode as BoltErrorCode } from '@slack/bolt';
import { ErrorCode as SocketModeErrorCode } from '@slack/socket-mode';
import { ErrorCode as WebApiErrorCode } from '@slack/web-api';

// Every fixed code this program raises.
const codes = ['invalid_command', 'missing_argument', 'invalid_config', 'invalid_slack_config', 'role_pin_mismatch',
  'missing_credential', 'state_identity_mismatch', 'invalid_deadline', 'script_requires_channel',
  'slack_start_failed', 'slack_send_failed', 'slack_history_failed', 'router_models_failed',
  'bash_sandbox_unavailable', 'bash_proxy_set', 'bash_run_failed', 'github_token_failed', 'tool_step_limit', 'invalid_questions', 'unknown_job',
  'invalid_run_id', 'prompt_pin_mismatch', 'slack_members_failed', 'job_channel_not_private', 'approvals_not_configured',
  'write_token_readable', 'github_refused', 'github_unconfirmed', 'invalid_note',
  'wiki_not_configured', 'wiki_locked', 'wiki_invalid_reply', 'wiki_check_failed', 'wiki_secret_found', 'wiki_scan_failed', 'wiki_sync_failed',
  'wiki_commit_failed', 'wiki_push_failed', 'leads_not_configured', 'lead_running', 'routine_refused', 'routine_limited',
  'routine_unconfirmed', 'routine_unreachable', 'unknown_fire'] as const;
export type Code = typeof codes[number];

// The diagnostic values a log line may carry. A value outside these lists logs as 'other'.
// Slack codes come from the SDKs' own enums; Node system codes name the failure without a path.
const sdkCodes = new Set<unknown>([
  ...Object.values(WebApiErrorCode), ...Object.values(SocketModeErrorCode), ...Object.values(BoltErrorCode),
  'ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENOTFOUND', 'ENOSPC', 'ABORT_ERR', 'ERR_SQLITE_ERROR',
]);
// Error strings that Slack's Web API documents.
const platformErrors = new Set<unknown>([
  'invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'ratelimited',
  'missing_scope', 'not_allowed_token_type', 'channel_not_found', 'not_in_channel', 'is_archived',
  'msg_too_long', 'no_text', 'invalid_arguments', 'request_timeout', 'service_unavailable', 'internal_error',
  'fatal_error',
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

// Read only recognised values from an error. Nothing else on it, such as request config,
// headers, bodies or message text, is read.
function diagnose(error: unknown): Diagnosis {
  const fields: Fields = typeof error === 'object' && error !== null ? error : {};
  const diagnosis: Diagnosis = { name: error instanceof Error ? known(names, fields.name) : 'other' };
  if (fields.code != null) diagnosis.code = known(sdkCodes, fields.code);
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

// An error whose message is a fixed code. It keeps only the diagnosis of its cause, never the cause.
export class FixedError extends Error {
  override readonly name = 'FixedError';
  readonly diagnosis: Diagnosis | undefined;
  // The config's own place names, already checked by the caller against what a log line may carry.
  readonly fields: string[] | undefined;

  constructor(message: Code, cause?: unknown, fields?: string[]) {
    super(message);
    if (cause !== undefined) this.diagnosis = diagnose(cause);
    if (fields !== undefined) this.fields = fields;
  }
}

// The only fields any error contributes to a log line.
export function failure(error: unknown) {
  if (error instanceof FixedError && codes.includes(error.message as Code)) {
    return { error: error.message, ...(error.fields ? { fields: error.fields } : {}), ...error.diagnosis };
  }
  return { error: 'unexpected_error', ...diagnose(error) };
}
