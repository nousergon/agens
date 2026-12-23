import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockAction } from '@slack/bolt';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { log } from '../src/runtime.js';
import { homeView, pickModel } from '../src/slack.js';
import { State } from '../src/state.js';

let folder: string;
let config: Config;
let state: State;
const listed = ['example-primary-id', 'example-second-id'];

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-picker-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER', 'UCHOOSER'], channels: [],
    state_path: join(folder, 'state.db'), health_path: join(folder, 'health.json'), context_path: 'role.md', context_sha256: '0'.repeat(64),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY',
      models: ['example-primary-id', 'example-second-id', 'example-third-id'] },
    model_picker: { choosers: ['UCHOOSER'], hide: [] },
  };
  state = new State(config);
});

afterEach(() => {
  vi.restoreAllMocks();
  state.close();
  rmSync(folder, { recursive: true });
});

function pick(value: string, { team = 'TEXAMPLE', app = 'AEXAMPLE', user = 'UCHOOSER' } = {}) {
  return {
    type: 'block_actions', team: { id: team, domain: 'example' }, api_app_id: app,
    user: { id: user, username: 'example' },
    actions: [{ type: 'static_select', action_id: 'model_pick', block_id: 'example', action_ts: '1.000',
      selected_option: { text: { type: 'plain_text', text: value }, value } }],
  } as unknown as BlockAction;
}

function refusals() {
  return vi.spyOn(log, 'warn').mockImplementation(() => log);
}

it('a non-chooser pick is refused and leaves the model unchanged', () => {
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const warn = refusals();
  expect(pickModel(config, state, pick('example-second-id'), listed)).toBe(true);
  for (const from of [{ user: 'UREADER' }, { team: 'TOTHER' }, { app: 'AOTHER' }]) {
    expect(pickModel(config, state, pick('example-primary-id', from), listed)).toBe(false);
  }
  expect(state.getPick()).toMatchObject({ model: 'example-second-id', picked_by: 'UCHOOSER' });
  expect(warn.mock.calls).toEqual(['not_a_chooser', 'wrong_workspace', 'wrong_app']
    .map((reason) => [{ event: 'model_pick_refused', reason }]));
});

it('a pick of an unlisted model is refused', () => {
  const warn = refusals();
  expect(pickModel(config, state, pick('example-third-id'), listed)).toBe(false);
  expect(state.getPick()).toBeNull();
  // Nothing is pickable while the router list is unknown.
  expect(pickModel(config, state, pick('example-primary-id'), null)).toBe(false);
  expect(warn.mock.calls).toEqual([[{ event: 'model_pick_refused', reason: 'unlisted_model' }], [{ event: 'model_pick_refused', reason: 'unlisted_model' }]]);
  // The config itself refuses a chooser who is not a user, and a picker without the health beat
  // that keeps its list fresh.
  const path = join(folder, 'config.json');
  for (const bad of [{ ...config, model_picker: { choosers: ['UCHOOSER', 'UOTHER'] } }, { ...config, health_path: undefined }]) {
    writeFileSync(path, JSON.stringify(bad));
    expect(() => loadConfig(path)).toThrow('invalid_config');
  }
  writeFileSync(path, JSON.stringify(config));
  expect(loadConfig(path).model_picker).toEqual(config.model_picker);
});

it('a pick persists across a state reopen', () => {
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  const before = new Date().toISOString();
  pickModel(config, state, pick('example-primary-id'), listed);
  pickModel(config, state, pick('example-second-id'), listed);
  expect(info).toHaveBeenLastCalledWith({ event: 'model_pick_accepted', model: 'example-second-id' });
  state.close();
  state = new State(config);
  const stored = state.getPick();
  expect(stored).toMatchObject({ model: 'example-second-id', picked_by: 'UCHOOSER' });
  expect(stored!.picked_at >= before && stored!.picked_at <= new Date().toISOString()).toBe(true);
});

it('the home view lists the router models and the active one', () => {
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const options = listed.map((model) => ({ text: { type: 'plain_text', text: model }, value: model }));
  const view = (active: string, source: string) => expect.objectContaining({ type: 'home', blocks: [
    expect.objectContaining({ text: { type: 'mrkdwn', text: `Active model: \`${active}\` (${source})` },
      accessory: expect.objectContaining({ type: 'static_select', action_id: 'model_pick', options }) }),
    expect.anything(),
  ] });
  const first = homeView(config, state, listed);
  expect(first).toEqual(view('example-primary-id', 'config'));
  expect(JSON.stringify(first)).toContain('No pick yet');
  pickModel(config, state, pick('example-second-id'), listed);
  const second = homeView(config, state, listed);
  expect(second).toEqual(view('example-second-id', 'pick'));
  expect(JSON.stringify(second)).toContain('"initial_option":{"text":{"type":"plain_text","text":"example-second-id"}');
  expect(JSON.stringify(second)).toContain(`Last pick: <@UCHOOSER> at ${state.getPick()!.picked_at}`);
  // An unknown list shows no dropdown and says so; a list past Slack's 100-option cap names the rest.
  const unknown = JSON.stringify(homeView(config, state, null));
  expect(unknown).not.toContain('static_select');
  expect(unknown).toContain('The router model list is unavailable');
  const many = [...Array.from({ length: 103 }, (_, index) => `example-${String(index).padStart(3, '0')}`), 'x'.repeat(76)];
  const capped = homeView(config, state, many);
  expect(JSON.stringify(capped)).toContain('4 more models not shown');
  expect((capped.blocks[0] as { accessory: { options: unknown[] } }).accessory.options).toHaveLength(100);
});
