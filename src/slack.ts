import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import { slackTokens } from './config.js';
import type { Config } from './config.js';
import { slackReply } from './events.js';
import { FixedError } from './errors.js';
import { log } from './runtime.js';
import type { Runtime, Send } from './runtime.js';

// Bolt and its receiver log only a fixed event name, never SDK text that may carry payloads.
const logger = {
  getLevel: () => LogLevel.ERROR,
  setLevel: () => {},
  setName: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => log.error({ event: 'slack_sdk_error' }),
};

// SDK errors can hold the request config, headers and body. Only a fixed code, the SDK's error
// code and the HTTP status cross this boundary.
async function boundary<T>(code: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const fields = error as { code?: unknown; data?: { error?: unknown }; statusCode?: unknown };
    throw new FixedError(code, fields.data?.error ?? fields.code, fields.statusCode);
  }
}

export function slack(config: Config, onConnection: (connected: boolean) => void = () => {}) {
  const { token, appToken } = slackTokens(config);
  const receiver = new SocketModeReceiver({ appToken, logger, logLevel: LogLevel.ERROR });
  receiver.client.on('connected', () => { onConnection(true); });
  for (const state of ['disconnected', 'reconnecting']) receiver.client.on(state, () => { onConnection(false); });
  // Deferred, so the token check runs inside start() and its failure reaches the boundary.
  const app = new App({
    token,
    receiver,
    deferInitialization: true,
    clientOptions: { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 30_000 },
    logLevel: LogLevel.ERROR,
    logger,
  });
  const send: Send = (event, reply) =>
    boundary('slack_send_failed', async () => { await app.client.chat.postMessage(slackReply(event, reply)); });
  return {
    send,
    async start(runtime: Runtime) {
      app.error(async () => { log.error({ event: 'slack_listener_failed' }); });
      app.event('message', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(120_000)); });
      app.event('app_mention', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(120_000)); });
      await boundary('slack_start_failed', async () => { await app.init(); await app.start(); });
      log.info({ event: 'socket_mode_started' });
    },
  };
}
