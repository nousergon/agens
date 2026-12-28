import type { types } from '@slack/bolt';
import type { Config } from './config.js';
import { trackKey } from './proposal.js';
import { models } from './router.js';
import type { Catalog } from './router.js';
import type { State } from './state.js';

export function homeView(config: Config, state: State, catalog: Catalog): types.HomeView {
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
  for (const track of config.leads?.tracks ?? []) {
    const key = trackKey(track);
    const stored = state.getLeadModels(key);
    const chain = stored?.models.length ? stored.models : config.leads?.run?.models ?? [];
    lines.push(`Lead ${key}: ${chain.length ? chain.map(describe).join(' -> ') : 'none'} (${stored?.models.length ? 'set' : 'default'})`);
  }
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

