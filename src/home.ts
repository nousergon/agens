import type { types } from '@slack/bolt';
import type { Catalog } from './catalog.js';
import type { Config } from './config.js';
import { trackKey } from './proposal.js';
import { escape } from './events.js';
import { activeModel } from './state.js';
import type { State } from './state.js';

export function homeView(config: Config, state: State, catalog: Catalog): types.HomeView {
  const listed = config.model_picker ? catalog.pickable : [];
  const pick = state.getPick();
  const active = activeModel(config, pick);
  const line = (id: string, by?: string, at?: string) => {
    const version = catalog.version(id);
    const name = version ? `${catalog.name(id)} (${version}) · ${id}` : id;
    return `${escape(name).slice(0, 2600)} (${by ? `set by <@${by}> at ${at}` : 'settings'})`;
  };
  const agent = line(active, pick?.picked_by, pick?.picked_at);
  const options = (listed ?? []).map((value) => {
    const version = catalog.version(value);
    return { text: { type: 'plain_text' as const, text: catalog.name(value) }, value,
      ...(version && { description: { type: 'plain_text' as const, text: [...version].slice(0, 75).join('') } }) };
  });
  const initial = options.find(({ value }) => value === active);
  const notes: string[] = [];
  if (listed === null) notes.push('The router model list is unavailable');
  if (config.model_picker && catalog.size > options.length) notes.push(`${catalog.size - options.length} more models not shown`);
  const section = { type: 'section' as const, text: { type: 'mrkdwn' as const, text: `Agent: ${agent}` } };
  const view: types.HomeView = { type: 'home', blocks: [
    options.length ? { ...section, accessory: { type: 'static_select', action_id: 'model_pick', options,
      placeholder: { type: 'plain_text', text: 'Pick a model' },
      ...(initial ? { initial_option: initial } : {}) } } : section,
  ] };
  if (notes.length) view.blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: notes.join(' · ') }] });
  for (const track of config.leads?.tracks ?? []) {
    if (track.runner !== 'api') continue;
    const key = trackKey(track);
    const saved = state.leadModel(key);
    const model = saved ? line(saved.model, saved.set_by, saved.set_at) : agent;
    view.blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `${key}: ${model}` } });
  }
  return view;
}
