import { tool } from 'ai';
import { z } from 'zod';
import type { Toolbox } from '../bash.js';
import type { Catalog } from '../catalog.js';
import { leadModelChain } from '../config.js';
import type { Config } from '../config.js';
import { trackKey } from '../proposal.js';
import { log } from '../runtime.js';
import type { State } from '../state.js';

const input = z.strictObject({
  action: z.enum(['set', 'clear', 'show']),
  track: z.string().min(1).optional(),
  models: leadModelChain.optional(),
  reason: z.string().trim().max(500).optional(),
});

export function withLeadModels(toolbox: Toolbox, config: Config, state: State, catalog: Catalog): Toolbox {
  const defaults = config.leads?.run?.models;
  const tracks = config.leads?.tracks.filter(({ runner }) => runner === 'api').map(trackKey) ?? [];
  if (!defaults || !tracks.length) return toolbox;

  const show = (track: string) => {
    const saved = state.leadModels(track);
    return saved ? { track, source: 'set', ...saved } : { track, source: 'default', models: defaults };
  };
  const leadModel = (user: string) => tool({
    description: 'Show lead models for one or all API tracks. Set an ordered list of model IDs for one track '
      + '(owner/repo#number) starting next run, or clear that track to restore the default. Include a reason when known.',
    inputSchema: input,
    execute: async ({ action, track, models, reason }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      if (track !== undefined && !tracks.includes(track)) return { error: 'track_not_listed' };
      if (action === 'show') return { tracks: (track ? [track] : tracks).map(show) };
      if (!track) return { error: 'track_required' };
      if (action === 'clear') {
        state.clearLeadModels(track);
        log.info({ event: 'lead_model_cleared', track });
      } else {
        if (!models?.length) return { error: 'models_required' };
        // Check the deployment's current list, independent of which names fit the Slack picker.
        try {
          await catalog.refresh(abortSignal ?? new AbortController().signal);
        } catch {
          abortSignal?.throwIfAborted();
          log.warn({ event: 'model_list_failed' });
          return { error: 'lead_model_unknown' };
        }
        abortSignal?.throwIfAborted();
        if (models.some((model) => catalog.kind(model) === null)) return { error: 'lead_model_unknown' };
        state.setLeadModels(track, { models, set_by: user, set_at: new Date().toISOString(), reason: reason ?? '' });
        log.info({ event: 'lead_model_set', track, models });
      }
      return show(track);
    },
  });
  return { ...toolbox, tools: (eventId, user) => {
    const tools = toolbox.tools(eventId, user);
    if (!eventId || eventId.startsWith('reminder:') || !user || !config.users.includes(user)) return tools;
    const record = state.result(eventId);
    return record && record.kind !== 'job' && record.status === 'unfinished'
      ? { ...tools, lead_model: leadModel(user) } : tools;
  } };
}
