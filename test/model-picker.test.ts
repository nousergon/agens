import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BlockAction } from '@slack/bolt';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { Catalog } from '../src/catalog.js';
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
      model: 'example-primary-id' },
    model_picker: { choosers: ['UCHOOSER'] },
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

it('Home shows the agent model once with the chooser and pick time', async () => {
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const rows = [
    { id: 'example-primary-id', display_name: 'Example (API)', description: 'example-5.6' },
    { id: 'example-second-id', display_name: 'Example (subscription)', description: 'example-5.7' },
  ];
  const catalog = new Catalog(async () => rows, async () => rows);
  await catalog.refresh(new AbortController().signal);
  const first = homeView(config, state, catalog);
  expect(first.blocks).toHaveLength(1);
  expect(first.blocks[0]).toMatchObject({ text: { text: 'Agent model: example-primary-id (settings)' } });
  pickModel(config, state, pick('example-second-id'), catalog.pickable);
  const second = homeView(config, state, catalog);
  const options = rows.map(({ id, display_name, description }) => ({
    text: { type: 'plain_text', text: display_name }, value: id, description: { type: 'plain_text', text: description },
  }));
  expect(second.blocks[0]).toMatchObject({
    text: { type: 'mrkdwn', text: `Agent model: example-second-id (<@UCHOOSER> at ${state.getPick()!.picked_at})` },
    accessory: { type: 'static_select', action_id: 'model_pick', options, initial_option: options[1] },
  });
  expect(second.blocks).toHaveLength(1);
});

it('Home follows a new agent pick only for leads without their own model', async () => {
  const tracks = Array.from({ length: 50 }, (_, i) => ({ runner: 'api' as const, repo: 'example/project', number: i + 1 }));
  config.leads = { tracks, authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40,
    run: { brief_path: 'brief', brief_sha256: '0'.repeat(64), timeout_s: 600,
      out_path: join(folder, 'out'), workdir: join(folder, 'work'), max_steps: 50 } };
  const rows = listed.map((id) => ({ id, display_name: 'Same', description: 'Same' }));
  const catalog = new Catalog(async () => rows, async () => rows);
  await catalog.refresh(new AbortController().signal);
  state.setLeadModel('example/project#7', { model: 'example-primary-id', set_by: 'UREADER', set_at: 'then', reason: '' });
  pickModel(config, state, pick('example-second-id'), catalog.pickable);
  const view = homeView(config, state, catalog);
  expect(view.blocks).toHaveLength(tracks.length + 1);
  const text = JSON.stringify(view);
  expect(text).toContain('Agent model: example-second-id');
  expect(text).toContain('example/project#7: example-primary-id (<@UREADER> at then)');
  const inherited = `example/project#50: example-second-id (agent, <@UCHOOSER> at ${state.getPick()!.picked_at})`;
  expect(text).toContain(inherited);

  // After a restart the lead still uses the saved pick before the first catalog read.
  const waiting = JSON.stringify(homeView(config, state, new Catalog(async () => rows, async () => rows)));
  expect(waiting).toContain('Agent model: example-primary-id (settings)');
  expect(waiting).toContain(inherited);
});

it('only the described keyword is selectable and its grey version fits Slack', async () => {
  const catalog = new Catalog(async () => [
    { id: 'example', display_name: 'Example (API)', description: 'v'.repeat(76) },
    { id: 'example-5.6' }, { id: 'group' },
  ], async () => [
    { id: 'example', display_name: 'Example (API)', description: 'v'.repeat(76) },
    { id: 'example-5.6' }, { id: 'group' },
  ]);
  await catalog.refresh(new AbortController().signal);
  expect(homeView(config, state, catalog).blocks[0]).toMatchObject({ accessory: { options: [
    { text: { type: 'plain_text', text: 'Example (API)' }, value: 'example',
      description: { type: 'plain_text', text: 'v'.repeat(75) } },
  ] } });
  const warn = refusals();
  state.setPick('example-5.6', 'UCHOOSER', 'then');
  expect(JSON.stringify(homeView(config, state, catalog))).toContain('Agent model: example-primary-id (settings)');
  expect(state.getPick()).toBeNull();
  expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'model_pick_cleared', model: 'example-5.6' });
});

it('Home handles an unknown list and caps the legacy id list at Slack limits', async () => {
  const many = [...Array.from({ length: 103 }, (_, index) => `example-${String(index).padStart(3, '0')}`), 'x'.repeat(76)];
  const catalog = new Catalog(async () => many.map((id) => ({ id })), async () => many.map((id) => ({ id })));
  const unknown = JSON.stringify(homeView(config, state, catalog));
  expect(unknown).not.toContain('static_select');
  expect(unknown).toContain('The router model list is unavailable');
  const warn = refusals();
  await catalog.refresh(new AbortController().signal);
  expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'model_names_missing' });
  const capped = homeView(config, state, catalog);
  expect(JSON.stringify(capped)).toContain('4 more models not shown');
  expect((capped.blocks[0] as { accessory: { options: unknown[] } }).accessory.options).toEqual(
    many.slice(0, 100).map((id) => ({ text: { type: 'plain_text', text: id }, value: id })));
});
