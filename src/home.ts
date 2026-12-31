import type { types } from '@slack/bolt';
import type { Catalog } from './catalog.js';
import type { Config } from './config.js';
import { escape } from './events.js';
import { trackKey } from './proposal.js';
import { activeModel } from './router.js';
import type { State } from './state.js';

// Show IDs even when two models share a name and version.
function section(label: string, model: string, source: string) {
  const line = `${label}: ${escape(model.replace(/\s+/g, ' '))} (${source})`;
  const text = line.length <= 3000 ? line : line.slice(0, 2999) + '…';
  return { type: 'section' as const, text: { type: 'mrkdwn' as const, text } };
}

export function homeView(config: Config, state: State, catalog: Catalog): types.HomeView {
  const listed = config.model_picker ? catalog.pickable : null;
  const pick = config.model_picker ? state.getPick(listed) : null;
  const { active, source } = activeModel(config, pick?.model ?? null, listed);
  const setter = pick ? `<@${pick.picked_by}> at ${pick.picked_at}` : 'settings';
  const agent = section('Agent model', active, source === 'pick' ? setter : 'settings');
  const options = (listed ?? []).map((value) => {
    const version = catalog.version(value);
    return { text: { type: 'plain_text' as const, text: catalog.name(value) }, value,
      ...(version && { description: { type: 'plain_text' as const, text: [...version].slice(0, 75).join('') } }) };
  });
  const initial = options.find(({ value }) => value === active);
  const view: types.HomeView = { type: 'home', blocks: [
    options.length ? { ...agent, accessory: { type: 'static_select', action_id: 'model_pick', options,
      placeholder: { type: 'plain_text', text: 'Pick a model' },
      ...(initial ? { initial_option: initial } : {}) } } : agent,
  ] };
  if (config.model_picker) {
    const notes = [];
    if (listed === null) notes.push('The router model list is unavailable');
    if (catalog.size > options.length) notes.push(`${catalog.size - options.length} more models not shown`);
    if (notes.length) view.blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: notes.join(' · ') }] });
  }

  const leads = config.leads;
  if (!leads?.run) return view;
  // Leads inherit the saved pick even while conversations wait for the list.
  const inherited = state.agentModel(config, pick);
  for (const track of leads.tracks) {
    if (track.runner !== 'api') continue;
    const key = trackKey(track);
    const saved = state.leadModel(key);
    view.blocks.push(saved ? section(key, saved.model, `<@${saved.set_by}> at ${saved.set_at}`)
      : section(key, inherited, `agent, ${setter}`));
  }
  return view;
}
