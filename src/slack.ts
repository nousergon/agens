import Bolt from '@slack/bolt';
import { slackTokens } from './config.js';
import type { Config } from './config.js';
import { slackReply } from './events.js';
import { log } from './runtime.js';
import type { Runtime, Send } from './runtime.js';

export function slack(config: Config) {
  const app = new Bolt.App({
    ...slackTokens(config),
    socketMode: true,
    clientOptions: { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 30_000 },
    logLevel: Bolt.LogLevel.ERROR,
    logger: {
      getLevel: () => Bolt.LogLevel.ERROR,
      setLevel: () => {},
      setName: () => {},
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => log.error({ event: 'slack_sdk_error' }),
    },
  });
  const send: Send = async (event, reply) => { await app.client.chat.postMessage(slackReply(event, reply)); };
  return {
    send,
    async start(runtime: Runtime) {
      app.error(async () => { log.error({ event: 'slack_listener_failed' }); });
      app.event('message', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(120_000)); });
      app.event('app_mention', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(120_000)); });
      await app.start();
      log.info({ event: 'socket_mode_started' });
    },
  };
}
