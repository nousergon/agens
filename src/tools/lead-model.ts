import { tool } from 'ai';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import type { Catalog } from '../catalog.js';
import type { Config } from '../config.js';
import { failure, FixedError } from '../errors.js';
import { trackKey } from '../proposal.js';
import { log } from '../runtime.js';
import type { State } from '../state.js';

type LeadModelDeps = { state: State; config: Config; catalog: Catalog };

type Track = NonNullable<Config['leads']>['tracks'][number];

// Routine tracks fire an external routine and never read a lead model chain, so only api tracks are listed.
function tracks(config: Config): Track[] {
  return (config.leads?.tracks ?? []).filter((track) => track.runner === 'api');
}

function listedTrack(config: Config, name: string | undefined): { key: string; track: Track } | undefined {
  if (!name) return undefined;
  const track = tracks(config).find((candidate) => trackKey(candidate) === name);
  return track ? { key: trackKey(track), track } : undefined;
}

function defaultModels(config: Config): string[] {
  return [...(config.leads?.run?.models ?? [])];
}

function summary(config: Config, state: State, key: string): {
  track: string; models: string[]; source: 'set' | 'default'; set_by?: string; set_at?: string; reason?: string;
} {
  const stored = state.getLeadModels(key);
  if (stored) {
    return { track: key, models: [...stored.models], source: 'set', set_by: stored.set_by,
      set_at: stored.set_at, reason: stored.reason };
  }
  return { track: key, models: defaultModels(config), source: 'default' };
}

// The coordinating agent's only way to choose a track's lead model chain. Only a listed person's
// conversation gets this tool; jobs and lead runs are built without it, and the run itself never
// reads a person's own model pick.
export function leadModelTool(user: string, deps: LeadModelDeps): ToolSet {
  const { state, config, catalog } = deps;
  return {
    lead_model: tool({
      description: 'Show or change the ordered model chain a track lead run uses. Actions: `show` (optionally '
        + 'for one track), `set` (a listed track and an ordered list of models the router lists, with an optional '
        + 'reason), or `clear` (a listed track, or every track when omitted) to return to the default chain. '
        + 'Changes take effect on the next run.',
      inputSchema: z.object({
        action: z.enum(['set', 'clear', 'show']),
        track: z.string().min(1).optional(),
        models: z.array(z.string().min(1)).min(1).max(20).optional(),
        reason: z.string().min(1).max(500).optional(),
      }),
      execute: async ({ action, track, models, reason }, { abortSignal }) => {
        try {
          if (!config.users.includes(user)) throw new FixedError('lead_model_refused');
          if (action === 'show') {
            if (track !== undefined) {
              const found = listedTrack(config, track);
              if (!found) throw new FixedError('track_not_listed');
              return summary(config, state, found.key);
            }
            return { tracks: tracks(config).map((candidate) => summary(config, state, trackKey(candidate))) };
          }
          if (action === 'set') {
            const found = listedTrack(config, track);
            if (!found) throw new FixedError('track_not_listed');
            const wanted = models ?? [];
            if (wanted.length === 0) throw new FixedError('lead_model_unknown');
            try {
              await catalog.refresh(AbortSignal.any([
                abortSignal ?? new AbortController().signal, AbortSignal.timeout(5_000)]));
            } catch (error) {
              // Keep the last good list when the catalog cannot be read; before any read, no model is listed.
              log.warn({ event: 'lead_model_catalog_failed', ...failure(error) });
            }
            const available = catalog.listed ?? [];
            const unknown = wanted.find((model) => !available.includes(model));
            if (unknown !== undefined) throw new FixedError('lead_model_unknown');
            const at = new Date().toISOString();
            const why = reason ?? '';
            state.setLeadModels(found.key, wanted, user, at, why);
            log.info({ event: 'lead_model_set', track: found.key, models: wanted, set_by: user });
            return { ...summary(config, state, found.key), ok: true };
          }
          if (track !== undefined) {
            const found = listedTrack(config, track);
            if (!found) throw new FixedError('track_not_listed');
            const cleared = state.clearLeadModels(found.key);
            log.info({ event: 'lead_model_cleared', track: found.key, cleared });
            return { ...summary(config, state, found.key), cleared };
          }
          const cleared = state.clearLeadModels();
          log.info({ event: 'lead_model_cleared', cleared });
          return { tracks: tracks(config).map((candidate) => summary(config, state, trackKey(candidate))), cleared };
        } catch (error) {
          const code = error instanceof FixedError ? error.message : 'lead_model_refused';
          const safeAction = ['set', 'clear', 'show'].includes(action) ? action : 'other';
          log.warn({ event: 'lead_model_refused', error: code, action: safeAction });
          return { error: code };
        }
      },
    }),
  };
}
