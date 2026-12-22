import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import type { BlockAction, types } from '@slack/bolt';
import { slackTokens } from './config.js';
import type { Config } from './config.js';
import { slackReply } from './events.js';
import { FixedError } from './errors.js';
import type { Code } from './errors.js';
import { models } from './router.js';
import { log } from './runtime.js';
import type { Runtime, Send } from './runtime.js';
import type { State } from './state.js';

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

export function homeView(config: Config, state: State): types.HomeView {
  const pick = state.getPick();
  const { chain: [active], source } = models(config, pick?.model ?? null);
  const listed: string[] = config.model_picker?.models ?? [];
  const option = (model: string) => ({ text: { type: 'plain_text' as const, text: model }, value: model });
  return { type: 'home', blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: `Active model: \`${active}\` (${source})` },
      accessory: { type: 'static_select', action_id: 'model_pick', options: listed.map(option),
        placeholder: { type: 'plain_text', text: 'Pick a model' },
        ...(listed.includes(active) ? { initial_option: option(active) } : {}) } },
    { type: 'context', elements: [{ type: 'mrkdwn',
      text: pick ? `Last pick: <@${pick.picked_by}> at ${pick.picked_at}` : 'No pick yet' }] },
  ] };
}

// Only a listed chooser in this workspace and app may pick, and only a listed model.
export function pickModel(config: Config, state: State, body: BlockAction): boolean {
  const action = body.actions[0];
  const model = action?.type === 'static_select' ? action.selected_option.value : '';
  let reason: string | undefined;
  if (body.team?.id !== config.workspace) reason = 'wrong_workspace';
  else if (body.api_app_id !== config.app) reason = 'wrong_app';
  else if (!config.model_picker?.choosers.includes(body.user.id)) reason = 'not_a_chooser';
  else if (!config.model_picker.models.includes(model)) reason = 'unlisted_model';
  if (reason) {
    log.warn({ event: 'model_pick_refused', reason });
    return false;
  }
  state.setPick(model, body.user.id, new Date().toISOString());
  log.info({ event: 'model_pick_accepted', model });
  return true;
}

// SDK errors can hold the request config, headers and body. Only a fixed code and the diagnosis
// errors.ts recognises cross this boundary.
async function boundary<T>(code: Code, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new FixedError(code, error);
  }
}

export function slack(config: Config, state: State, onConnection: (connected: boolean) => void = () => {}) {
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
      if (config.model_picker) {
        app.event('app_home_opened', async ({ event, client }) => {
          if (event.tab === 'home') await client.views.publish({ user_id: event.user, view: homeView(config, state) });
        });
        app.action<BlockAction>('model_pick', async ({ ack, body, client }) => {
          await ack();
          if (pickModel(config, state, body)) {
            await client.views.publish({ user_id: body.user.id, view: homeView(config, state) });
          }
        });
      }
      await boundary('slack_start_failed', async () => { await app.init(); await app.start(); });
      log.info({ event: 'socket_mode_started' });
    },
  };
}
