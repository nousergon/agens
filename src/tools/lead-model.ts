import { tool } from 'ai';
import { z } from 'zod';
import type { Toolbox } from '../bash.js';
import type { Catalog } from '../catalog.js';
import type { Config } from '../config.js';
import { trackKey } from '../proposal.js';
import { log } from '../runtime.js';
import type { State } from '../state.js';

const input = z.strictObject({
  action: z.enum(['set', 'clear', 'show']),
  track: z.string().min(1).optional(),
  model: z.string().trim().min(1).nullable().optional(),
  reason: z.string().trim().max(500).optional(),
});

export function withLeadModels(toolbox: Toolbox, config: Config, state: State, catalog: Catalog): Toolbox {
  const tracks = config.leads?.tracks.filter(({ runner }) => runner === 'api').map(trackKey) ?? [];
  if (!config.leads?.run || !tracks.length) return toolbox;

  const show = (track: string) => {
    const saved = state.leadModel(track);
    return saved ? { track, source: 'set', ...saved } : { track, source: 'default', model: state.agentModel(config) };
  };
  const leadModel = (user: string) => tool({
    description: 'Show lead models for one or all API tracks. Set one model ID for one track '
      + '(owner/repo#number) starting next run, or set model to null to use my model. Include a reason when known.',
    inputSchema: input,
    execute: async ({ action, track, model, reason }, { abortSignal }) => {
      abortSignal?.throwIfAborted();
      if (track !== undefined && !tracks.includes(track)) return { error: 'track_not_listed' };
      if (action === 'show') return { tracks: (track ? [track] : tracks).map(show) };
      if (!track) return { error: 'track_required' };
      if (action === 'clear' && model != null) return { error: 'model_unexpected' };
      if (action === 'clear' || model === null) {
        state.clearLeadModel(track);
        log.info({ event: 'lead_model_cleared', track });
      } else {
        if (!model) return { error: 'model_required' };
        // Check the deployment's current list, independent of which names fit the Slack picker.
        try {
          await catalog.refresh(abortSignal ?? new AbortController().signal);
        } catch {
          abortSignal?.throwIfAborted();
          log.warn({ event: 'model_list_failed' });
          return { error: 'lead_model_unknown' };
        }
        abortSignal?.throwIfAborted();
        if (catalog.kind(model) === null) return { error: 'lead_model_unknown' };
        state.setLeadModel(track, { model, set_by: user, set_at: new Date().toISOString(), reason: reason ?? '' });
        log.info({ event: 'lead_model_set', track, model });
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
