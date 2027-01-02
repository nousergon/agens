import { pinnedFile } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import type { Router } from './router.js';
import { log, modelNotices, offerProposals, proposalTurn, run, todoNote } from './runtime.js';
import type { Offer } from './runtime.js';
import type { HeldPost, Presence, Result, State } from './state.js';

// The two Web API reads and writes a job makes, so a test can supply them without a network.
export type JobSlack = {
  members: (channel: string, signal: AbortSignal) => Promise<string[]>;
  post: (channel: string, reply: string, dated?: boolean) => Promise<string>;
  // Undefined when Slack can't tell.
  away: (user: string) => Promise<boolean | undefined>;
};
export type JobSpec = { name: string; runId: string; channel: string; teammates?: readonly string[]; prompt: string;
  timeout_s: number; quiet?: boolean; waits_for?: string };

export const runId = /^[A-Za-z0-9:._-]{1,128}$/;

// Refuses before any claim, so a bad invocation leaves no record that would block a corrected rerun.
export function loadJob(config: Config, name: string, id: string): JobSpec {
  const jobs = config.jobs ?? {};
  const job = Object.hasOwn(jobs, name) ? jobs[name] : undefined;
  if (!job) throw new FixedError('unknown_job');
  if (!runId.test(id)) throw new FixedError('invalid_run_id');
  return { name, runId: id, channel: job.channel, ...(job.teammates ? { teammates: job.teammates } : {}), timeout_s: job.timeout_s,
    ...(job.quiet ? { quiet: true } : {}), ...(job.waits_for ? { waits_for: job.waits_for } : {}),
    prompt: pinnedFile(job.prompt_path, job.prompt_sha256, 'prompt_pin_mismatch') };
}

// A report carries private text, so its channel may hold only this bot, allowed users and the job's named
// teammates. The bot must be listed too: a list without it is not this channel's whole membership.
async function privateChannel(config: Config, slack: JobSlack, spec: Pick<JobSpec, 'channel' | 'teammates'>, signal: AbortSignal) {
  const members = await slack.members(spec.channel, signal);
  const allowed = [config.bot_user, ...config.users, ...spec.teammates ?? []];
  if (!members.includes(config.bot_user) || !members.every((member) => allowed.includes(member))) {
    throw new FixedError('job_channel_not_private');
  }
}

// A waiting post goes only where its own run could have posted it, and only such a run reads it.
const readers = ({ channel, teammates }: { channel: string; teammates?: readonly string[] | undefined }) => JSON.stringify([channel, [...teammates ?? []].sort()]);

const waitingNote = ({ text }: HeldPost, quiet?: boolean) =>
  `[Program note, not the person's words. This update of yours waits, because the person has not been back since and has not seen it:\n\n${text}\n\n`
  + 'What you write now replaces it, so that they get one update when they are back. Keep in it what still holds.'
  + `${quiet ? ' With nothing to add or to change, reply NOTHING, and it stays as it is.' : ''}]\n\n`;

// One scheduled post, at most once per run ID: a rerun returns the recorded result and posts nothing.
export async function job(config: Config, state: State, answer: Router, slack: JobSlack, spec: JobSpec,
                          signal: AbortSignal, offer?: Offer): Promise<Result> {
  const event_id = `job:${spec.name}:${spec.runId}`;
  const at = Date.now();
  const result = await run(state, answer, {
    site: ['job', spec.name],
    model: config.router.model,
    record: { event_id, kind: 'job' },
    fields: { job: spec.name, run_id: spec.runId },
    started: 'job_started',
    finished: 'job_finished',
    prepare: async (signal) => {
      await privateChannel(config, slack, spec, signal);
      const held = spec.waits_for && state.heldPosts().find((post) => post.job === spec.name && post.readers === readers(spec));
      return [proposalTurn(config, offer, event_id, todoNote(config, state) + (held ? waitingNote(held, spec.quiet) : '') + spec.prompt)];
    },
    refusal: 'job_channel_not_private',
    // Without a post there is no thread: a card that waits for a tap then stands in the channel itself.
    deliver: async (reply) => {
      const { name, channel, waits_for } = spec;
      if (spec.quiet && reply.trim() === 'NOTHING') return { channel, thread: '' };
      if (waits_for) {
        state.holdPost({ job: name, text: reply, at, readers: readers(spec) });
        log.info({ event: 'post_held', job: name, run_id: spec.runId });
        return { channel, thread: '' };
      }
      return { channel, thread: await slack.post(channel, reply) };
    },
  }, signal);
  const channel = config.channels[0];
  if (result.status === 'waiting' && channel) await modelNotices(state, (text) => slack.post(channel, text, true));
  if (offer && result.status === 'delivered') {
    await offerProposals(event_id, async () => {
      const post = state.jobPost(event_id);
      // Older delivered jobs did not record a thread or have a collector.
      if (post) await offer({ event_id, ...post });
    });
  }
  return result;
}

// A shorter break is no absence: the person still knows what they read before it.
const ABSENCE = 30 * 60_000;
// Slack that fails now and then changes nothing. After an hour without one good look the posts go out, so none waits for ever.
const BLIND = 60 * 60_000;

// What a look at the person changes. Undefined is a look that Slack didn't answer.
function seen(before: Presence, away: boolean | undefined, now: number): Presence {
  const { read_at, away_since, back_at } = before;
  if (away === undefined) return now - read_at >= BLIND ? { ...before, back_at: now } : before;
  if (away) return { read_at: now, away_since: away_since ?? now, back_at };
  return { read_at: now, away_since: null, back_at: away_since !== null && now - away_since >= ABSENCE ? now : back_at };
}

// Posts what each job wrote before its reader was last back. A failed send is tried again at the next look, until the job writes anew.
export async function sendHeld(config: Config, state: State, slack: JobSlack): Promise<void> {
  const jobs = new Map(Object.entries(config.jobs ?? {}));
  const back = new Map<string, number>();
  for (const user of new Set([...jobs.values()].flatMap(({ waits_for }) => waits_for ?? []))) {
    const away = await slack.away(user);
    const now = Date.now();
    const presence = seen(state.presence(user) ?? { read_at: now, away_since: null, back_at: 0 }, away, now);
    state.savePresence(user, presence);
    back.set(user, presence.back_at);
  }
  for (const post of state.heldPosts()) {
    const job = jobs.get(post.job);
    if (!job || readers(job) !== post.readers) {
      if (state.takeHeld(post)) log.warn({ event: 'held_dropped', job: post.job });
      continue;
    }
    // A job that no longer waits keeps nothing back.
    if (job.waits_for && post.at > back.get(job.waits_for)!) continue;
    try {
      // Who is in the channel may have changed since the job looked.
      await privateChannel(config, slack, { channel: job.channel, teammates: job.teammates ?? [] }, AbortSignal.timeout(30_000));
      if (!state.takeHeld(post)) continue;
      try {
        await slack.post(job.channel, post.text);
      } catch (error) {
        state.holdPost(post);
        throw error;
      }
      log.info({ event: 'held_sent', job: post.job });
    } catch (error) {
      log.warn({ event: 'held_unsent', job: post.job, ...failure(error) });
    }
  }
}

// Runs in the serving process. The next look starts a minute after the last one ended, so two never overlap.
export function keepHeld(config: Config, state: State, slack: JobSlack): void {
  void sendHeld(config, state, slack).catch((error: unknown) => log.error({ event: 'held_pass_failed', ...failure(error) })).finally(() => setTimeout(() => keepHeld(config, state, slack), 60_000).unref());
}
