// Every fixed code this program raises.
const codes = ['invalid_command', 'missing_argument', 'invalid_config', 'invalid_slack_config', 'role_pin_mismatch',
  'missing_credential', 'state_identity_mismatch', 'invalid_deadline', 'script_requires_channel',
  'slack_start_failed', 'slack_send_failed'] as const;
export type Code = typeof codes[number];

// The diagnostic values a log line may carry. A value outside these lists logs as 'other'.
const sdkCodes = new Set<unknown>([
  'slack_webapi_request_error', 'slack_webapi_http_error', 'slack_webapi_platform_error',
  'slack_webapi_rate_limited_error', 'slack_socket_mode_websocket_error', 'slack_socket_mode_no_reply_received_error',
  'slack_socket_mode_initialization_error', 'slack_socket_mode_send_while_disconnected_error',
  'slack_socket_mode_send_while_not_ready_error', 'slack_bolt_app_initialization_error', 'slack_bolt_authorization_error',
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ABORT_ERR',
]);
const names = new Set<unknown>(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError']);

type Diagnosis = { code?: string; status?: '4xx' | '5xx' | 'other'; name: string };

// Read only recognised values from an error. Nothing else on it, such as request config,
// headers, bodies or message text, is read.
export function diagnose(error: unknown): Diagnosis {
  const fields = (typeof error === 'object' && error !== null ? error : {}) as
    { code?: unknown; status?: unknown; statusCode?: unknown; name?: unknown };
  const diagnosis: Diagnosis = { name: error instanceof Error && names.has(fields.name) ? fields.name as string : 'other' };
  if (fields.code !== undefined) diagnosis.code = sdkCodes.has(fields.code) ? fields.code as string : 'other';
  const status = fields.statusCode ?? fields.status;
  if (typeof status === 'number') diagnosis.status = status >= 400 && status < 500 ? '4xx' : status >= 500 && status < 600 ? '5xx' : 'other';
  return diagnosis;
}

// An error whose message is a fixed code. It keeps only the diagnosis of its cause, never the cause.
export class FixedError extends Error {
  override readonly name = 'FixedError';
  readonly diagnosis: Diagnosis | undefined;

  constructor(message: Code, cause?: unknown) {
    super(message);
    this.diagnosis = cause === undefined ? undefined : diagnose(cause);
  }
}

// The only fields any error contributes to a log line.
export function failure(error: unknown) {
  if (error instanceof FixedError && codes.includes(error.message as Code)) {
    return { error: error.message, ...error.diagnosis };
  }
  return { error: 'unexpected_error', ...diagnose(error) };
}
