import type { types } from '@slack/bolt';
import type { Catalog } from './catalog.js';
import type { Config } from './config.js';
import { trackKey } from './proposal.js';
import { models } from './router.js';
import type { State } from './state.js';

// Slack section text is capped at 3000 characters and a Home view at 50 blocks; split before either limit.
const SECTION = 3000;
const BLOCKS = 50;

function chunks(text: string, size: number): string[] {
  const result: string[] = [];
  let current = '';
  const flush = () => {
    if (current) result.push(current);
    current = '';
  };
  for (const line of text.split('\n')) {
    if (line.length > size) {
      flush();
      for (let index = 0; index < line.length; index += size) result.push(line.slice(index, index + size));
    } else if (current && current.length + 1 + line.length > size) {
      flush();
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  flush();
  return result.length ? result : [''];
}

export function homeView(config: Config, state: State, catalog: Catalog, user?: string): types.HomeView {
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
  // A lead model chain is private to listed users; routine tracks have no chain here.
  const leadLines: string[] = [];
  if (user === undefined || config.users.includes(user)) {
    for (const track of config.leads?.tracks ?? []) {
      if (track.runner !== 'api') continue;
      const key = trackKey(track);
      const stored = state.getLeadModels(key);
      const chain = stored?.models.length ? stored.models : config.leads?.run?.models ?? [];
      leadLines.push(`Lead ${key}: ${chain.length ? chain.map(describe).join(' -> ') : 'none'} `
        + `(${stored?.models.length ? 'set' : 'default'})`);
    }
  }
  const options = (listed ?? []).map((value) => {
    const version = catalog.version(value);
    return { text: { type: 'plain_text' as const, text: catalog.name(value) }, value,
      ...(version && { description: { type: 'plain_text' as const, text: [...version].slice(0, 75).join('') } }) };
  });
  const initial = options.find(({ value }) => value === active);
  const notes: string[] = [];
  if (config.model_picker) {
    notes.push(pick ? `Last pick: <@${pick.picked_by}> at ${pick.picked_at}` : 'No pick yet');
    if (listed === null) notes.push('The router model list is unavailable');
    if (catalog.size > options.length) notes.push(`${catalog.size - options.length} more models not shown`);
  }
  const blocks: types.HomeView['blocks'] = [];
  const header = chunks(lines.join('\n'), SECTION);
  for (const [index, text] of header.entries()) {
    const section = { type: 'section' as const, text: { type: 'mrkdwn' as const, text } };
    blocks.push(index === 0 && options.length ? { ...section, accessory: { type: 'static_select', action_id: 'model_pick',
      options, placeholder: { type: 'plain_text', text: 'Pick a model' },
      ...(initial ? { initial_option: initial } : {}) } } : section);
  }
  const reserve = notes.length ? 1 : 0;
  if (leadLines.length) {
    for (const text of chunks(leadLines.join('\n'), SECTION)) {
      if (blocks.length >= BLOCKS - reserve) break;
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text } });
    }
  }
  if (notes.length && blocks.length < BLOCKS) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: notes.join(' · ') }] });
  }
  return { type: 'home', blocks };
}
