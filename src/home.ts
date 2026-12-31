import type { types } from '@slack/bolt';
import type { Catalog } from './catalog.js';
import type { Config } from './config.js';
import { trackKey } from './proposal.js';
import { models } from './router.js';
import type { State } from './state.js';

function pickerView(config: Config, state: State, catalog: Catalog): types.HomeView {
  const listed = catalog.pickable;
  const pick = state.getPick(listed);
  const { chain: [active], source } = models(config, pick?.model ?? null, listed);
  const scheduled = config.router.models[0];
  const describe = (id: string) => {
    const version = catalog.version(id);
    return version ? `${catalog.name(id)} (${version})` : `\`${id}\``;
  };
  const lines = [`Conversation model: ${describe(active)} (${source === 'pick' ? 'pick' : 'settings'})`,
    `Scheduled work: ${describe(scheduled)}`];
  if (active !== scheduled) lines.push('Scheduled work uses a different model.');
  const options = (listed ?? []).map((value) => {
    const version = catalog.version(value);
    return { text: { type: 'plain_text' as const, text: catalog.name(value) }, value,
      ...(version && { description: { type: 'plain_text' as const, text: [...version].slice(0, 75).join('') } }) };
  });
  const initial = options.find(({ value }) => value === active);
  const notes = [pick ? `Last pick: <@${pick.picked_by}> at ${pick.picked_at}` : 'No pick yet'];
  if (listed === null) notes.push('The router model list is unavailable');
  if (catalog.size > options.length) notes.push(`${catalog.size - options.length} more models not shown`);
  const section = { type: 'section' as const, text: { type: 'mrkdwn' as const, text: lines.join('\n') } };
  return { type: 'home', blocks: [
    options.length ? { ...section, accessory: { type: 'static_select', action_id: 'model_pick', options,
      placeholder: { type: 'plain_text', text: 'Pick a model' },
      ...(initial ? { initial_option: initial } : {}) } } : section,
    { type: 'context', elements: [{ type: 'mrkdwn', text: notes.join(' · ') }] },
  ] };
}

export function homeView(config: Config, state: State, catalog: Catalog): types.HomeView {
  const view: types.HomeView = config.model_picker ? pickerView(config, state, catalog) : { type: 'home', blocks: [] };
  const leads = config.leads;
  if (!leads?.run) return view;

  // Use IDs even when two models share a name and version. Reserve a section for every track before
  // spending any of Home's remaining 100 blocks on long chains.
  const tracks = leads.tracks.filter(({ runner }) => runner === 'api');
  let spare = 100 - view.blocks.length - tracks.length - 1;
  const section = (text: string) => {
    view.blocks.push({ type: 'section', text: { type: 'plain_text', text } });
  };
  const chain = (label: string, ids: string[]) => {
    let line = label;
    for (const [index, id] of ids.entries()) {
      const next = (index ? ' → ' : ': ') + id;
      if (line.length + next.length <= 3000) {
        line += next;
      } else if (spare > 0 && id.length <= 3000) {
        section(line);
        spare -= 1;
        line = id;
      } else {
        line = line.slice(0, 2999) + '…';
        break;
      }
    }
    section(line);
  };
  chain('Lead models (default)', leads.run.models);
  for (const track of tracks) {
    const key = trackKey(track);
    const saved = state.leadModels(key);
    if (saved) chain(`${key} (set)`, saved.models);
    else section(`${key} (default)`);
  }
  return view;
}
