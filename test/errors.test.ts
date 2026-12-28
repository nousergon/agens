import { createServer } from 'node:net';
import { inspect } from 'node:util';
import { ErrorCode as BoltErrorCode } from '@slack/bolt';
import { ErrorCode as SocketModeErrorCode } from '@slack/socket-mode';
import { ErrorCode as WebApiErrorCode } from '@slack/web-api';
import { expect, it } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import { APICallError } from 'ai';
import { classify, FixedError, failure, ModelError } from '../src/errors.js';

it("an unrecognised error's message never becomes a log field", () => {
  const forged = new FixedError('invalid_config');
  forged.message = 'secret text';
  expect(failure(new Error('invalid_config'))).toStrictEqual({ error: 'unexpected_error', name: 'Error' });
  expect(failure(forged)).toStrictEqual({ error: 'unexpected_error', name: 'other' });
  expect(failure(undefined)).toStrictEqual({ error: 'unexpected_error', name: 'other' });
  expect(failure(new FixedError('invalid_config'))).toStrictEqual({ error: 'invalid_config' });
  const cause = Object.assign(new Error('secret text'),
    { code: 'ECONNRESET', config: { headers: { authorization: 'secret text' } } });
  const fixed = new FixedError('slack_send_failed', cause);
  expect(fixed.name).toBe('FixedError');
  expect(failure(fixed)).toStrictEqual({ error: 'slack_send_failed', name: 'Error', code: 'ECONNRESET' });
  expect(inspect(fixed, { depth: Infinity, showHidden: true })).not.toContain('secret text');
});

it('only recognised names, codes, platform errors and status classes become log fields', () => {
  const error = (fields: object) => Object.assign(new Error('secret text'), fields);
  const statuses = [[399, 'other'], [400, '4xx'], [499, '4xx'], [500, '5xx'], [599, '5xx'], [600, 'other']] as const;
  const cases: Array<[unknown, object]> = [
    ['secret text', { name: 'other' }],
    [null, { name: 'other' }],
    [{ name: 'Error', code: 'ECONNRESET' }, { name: 'other', code: 'ECONNRESET' }],
    ...[WebApiErrorCode.HTTPError, SocketModeErrorCode.WebsocketError, BoltErrorCode.AuthorizationError, 'ENOENT',
      'ENOSPC', 'ERR_SQLITE_ERROR'].map((code): [unknown, object] => [error({ code }), { name: 'Error', code }]),
    [new TypeError('secret text'), { name: 'TypeError' }],
    [error({ code: 'EPIPE' }), { name: 'Error', code: 'EPIPE' }],
    [error({ cause: error({ code: 'UND_ERR_CONNECT_TIMEOUT' }) }), { name: 'Error', code: 'UND_ERR_CONNECT_TIMEOUT' }],
    [error({ cause: error({ cause: error({ code: 'CERT_HAS_EXPIRED' }) }) }),
      { name: 'Error', code: 'CERT_HAS_EXPIRED' }],
    // A code of its own, as AggregateError carries, wins over its causes'.
    [error({ code: 'ECONNREFUSED', cause: error({ code: 'ENETUNREACH' }) }),
      { name: 'Error', code: 'ECONNREFUSED' }],
    // Causes deeper than three levels are not read.
    [error({ cause: error({ cause: error({ cause: error({ cause: error({ code: 'EHOSTUNREACH' }) }) }) }) }),
      { name: 'Error' }],
    [error({ cause: error({ code: 'secret text' }) }), { name: 'Error', code: 'other' }],
    [error({ cause: error({ message: 'secret text' }) }), { name: 'Error' }],
    [error({ cause: 'secret text' }), { name: 'Error' }],
    [error({ name: 'secret text' }), { name: 'other' }],
    [error({ code: 'secret text' }), { name: 'Error', code: 'other' }],
    [error({ code: null }), { name: 'Error' }],
    [error({ data: { error: 'invalid_auth' } }), { name: 'Error', platform: 'invalid_auth' }],
    [error({ data: { error: 'secret text' } }), { name: 'Error', platform: 'other' }],
    [error({ data: { error: null } }), { name: 'Error' }],
    [error({ status: '500' }), { name: 'Error' }],
    [error({ statusCode: 503, status: 400 }), { name: 'Error', status: '5xx' }],
    ...statuses.map(([status, kind]): [unknown, object] => [error({ status }), { name: 'Error', status: kind }]),
  ];
  for (const [input, expected] of cases) {
    expect(failure(input)).toStrictEqual({ error: 'unexpected_error', ...expected });
  }
});

it('a circle of causes ends', () => {
  const first = new Error('secret text');
  const second = new Error('secret text');
  (first as { cause?: unknown }).cause = second;
  (second as { cause?: unknown }).cause = first;
  expect(failure(first)).toStrictEqual({ error: 'unexpected_error', name: 'Error' });
  const self = new Error('secret text');
  (self as { cause?: unknown }).cause = self;
  expect(failure(self)).toStrictEqual({ error: 'unexpected_error', name: 'Error' });
});

it('a refused connection names its code', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const error = await fetch(`http://127.0.0.1:${port}/`).then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(TypeError);
  expect(failure(error)).toStrictEqual({ error: 'unexpected_error', name: 'TypeError', code: 'ECONNREFUSED' });
});

// An error with no fixed class once escaped the chain raw; every failure now maps to exactly one class.
it('unclassified_error_escaped: classify gives every failure one class', () => {
  const api = (statusCode?: number, type?: string) => new APICallError({ message: 'x', url: 'u', requestBodyValues: {},
    ...(statusCode === undefined ? {} : { statusCode }), ...(type ? { data: { error: { type } } } : {}) });
  expect([
    api(), api(503), api(500), api(408), api(429), api(402), api(401), api(403), api(404), api(400), api(413),
    api(422), api(422, 'budget_exceeded'), api(400, 'budget_exceeded'), api(500, 'budget_exceeded'),
    new RequestError(-32003, 'x'), new RequestError(-1, 'x'), new FixedError('tool_step_limit'),
    new ModelError('model_requester_refused'), new TypeError('fetch failed'), 'thrown text',
  ].map(classify)).toEqual([
    'model_down', 'model_down', 'model_down', 'model_down', 'model_limit', 'model_credit', 'model_setup', 'model_setup',
    'model_setup', 'model_invalid', 'model_invalid', 'model_invalid', 'model_credit', 'model_invalid', 'model_down',
    'model_limit', 'model_setup', 'tool_step_limit', 'model_requester_refused', 'model_down', 'model_down',
  ]);
});
