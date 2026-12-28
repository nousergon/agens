import { tool } from 'ai';
import { z } from 'zod';
import type { Toolbox } from './bash.js';
import type { Config } from './config.js';
import { log } from './runtime.js';
import type { State } from './state.js';

const instant = z.iso.datetime({ offset: true });

// The serving agent's tools plus `remind`, with which it promises a follow-up in the conversation's own thread. When
// one is due, `Runtime.followUp` answers it like a request the person made at that moment. Slack's own scheduled
// messages were rejected: they send a text written now, and a follow-up needs the state at its time.
export function withReminders(toolbox: Toolbox, limits: NonNullable<Config['reminders']>, state: State, clock = () => Date.now()): Toolbox {
  const remind = (eventId: string, user: string) => tool({
    description: 'Promise a follow-up in this thread. At that time you get your note and the thread again, and your answer '
      + 'is posted here. `at` is ISO 8601 with a UTC offset.',
    inputSchema: z.object({ at: z.string(), note: z.string().trim().min(1).max(2000) }),
    execute: ({ at, note }) => {
      const now = clock();
      const due = instant.safeParse(at).success ? Date.parse(at) : NaN;
      const stored = due > now && state.promise(eventId, user, due, note, now, limits.max_open);
      log[stored ? 'info' : 'warn']({ event: stored ? 'reminder_set' : 'reminder_refused', event_id: eventId });
      return stored ? { promised_for: new Date(due).toISOString() }
        : { error: `Not stored. The time must be ISO 8601 with a UTC offset and later than ${new Date(now).toISOString()}, `
          + `and at most ${limits.max_open} follow-ups may be open.` };
    },
  });
  return { ...toolbox, tools: (eventId, user) => ({ ...toolbox.tools(eventId, user),
    ...eventId === undefined || user === undefined ? {} : { remind: remind(eventId, user) } }) };
}
