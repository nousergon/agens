const safe = /^[\w.-]{1,64}$/;

// An error whose message is a fixed code. Its optional SDK code and HTTP status are kept only in
// a safe shape, so the error can be logged whole.
export class FixedError extends Error {
  override readonly name = 'FixedError';
  readonly code: string | undefined;
  readonly status: number | undefined;

  constructor(message: string, code?: unknown, status?: unknown) {
    super(message);
    this.code = typeof code === 'string' && safe.test(code) ? code : undefined;
    this.status = Number.isInteger(status) ? status as number : undefined;
  }
}

// The only fields any error contributes to a log line. Anything else, including request config,
// headers and bodies attached by an SDK, is dropped.
export function failure(error: unknown) {
  if (error instanceof FixedError) return { error: error.message, code: error.code, status: error.status };
  const name = error instanceof Error && safe.test(error.name) ? error.name : 'unknown';
  return { error: 'unexpected_error', name };
}
