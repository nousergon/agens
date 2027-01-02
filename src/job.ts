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

type Audience = { channel: string; teammates?: readonly string[] | undefined };

// A report carries private text, so its channel may hold only this bot, allowed users and the job's named
// teammates. The bot must be listed too: a list without it is not this channel's whole membership.
const allowed = (config: Config, { teammates }: Audience) => [config.bot_user, ...config.users, ...teammates ?? []];

async function privateChannel(config: Config, slack: JobSlack, spec: Audience, signal: AbortSignal) {
  const members = await slack.members(spec.channel, signal);
  if (!members.includes(config.bot_user) || !members.every((member) => allowed(config, spec).includes(member))) {
    throw new FixedError('job_channel_not_private');
  }
}

// A waiting post goes only where its own run could have posted it, and only such a run reads it.
const readers = (config: Config, spec: Audience) => JSON.stringify([spec.channel, allowed(config, spec).sort()]);

const waitingNote = ({ text }: HeldPost, quiet?: boolean) =>
  `[Program note, not the person's words. This update of yours waits, because the person has not been back since and has not seen it:\n\n${text}\n\n`
  + 'What you write now replaces it, so that they get one update when they are back. Keep in it what still holds.'
  + `${quiet ? ' With nothing to add or to change, reply NOTHING, and it stays as it is.' : ''}]\n\n`;

// One scheduled post, at most once per run ID: a rerun returns the recorded result and posts nothing.
export async function job(config: Config, state: State, answer: Router, slack: JobSlack, spec: JobSpec,
                          signal: AbortSignal, offer?: Offer): Promise<Result> {
  const event_id = `job:${spec.name}:${spec.runId}`;
  const began = Date.now();
  // The waiting post that this run reads and may replace.
  let held: HeldPost | undefined;
  const result = await run(state, answer, {
    site: ['job', spec.name],
    model: config.router.model,
    record: { event_id, kind: 'job' },
    fields: { job: spec.name, run_id: spec.runId },
    started: 'job_started',
    finished: 'job_finished',
    prepare: async (signal) => {
      await privateChannel(config, slack, spec, signal);
      held = spec.waits_for ? state.heldPosts().find((post) => post.job === spec.name && post.readers === readers(config, spec)) : undefined;
      if (held && !state.lendHeld(held, began + spec.timeout_s * 1000 + 60_000)) held = undefined;
      return [proposalTurn(config, offer, event_id, todoNote(config, state) + (held ? waitingNote(held, spec.quiet) : '') + spec.prompt)];
    },
    refusal: 'job_channel_not_private',
    // Without a post there is no thread: a card that waits for a tap then stands in the channel itself.
    deliver: async (reply) => {
      const { name, channel, waits_for } = spec;
      if (spec.quiet && reply.trim() === 'NOTHING') return { channel, thread: '' };
      if (waits_for) {
        state.holdPost({ job: name, text: reply, began, readers: readers(config, spec) });
        log.info({ event: 'post_held', job: name, run_id: spec.runId });
        return { channel, thread: '' };
      }
      return { channel, thread: await slack.post(channel, reply) };
    },
  }, signal);
  if (held) state.endLoan(held);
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

// Posts what the runs that began before their reader was last back have written.
export async function sendHeld(config: Config, state: State, slack: JobSlack): Promise<void> {
  const jobs = new Map(Object.entries(config.jobs ?? {}));
  const back = new Map<string, number>();
  for (const user of new Set([...jobs.values()].flatMap(({ waits_for }) => waits_for ?? []))) {
    const asked = Date.now();
    const away = await slack.away(user);
    back.set(user, state.seePresence(user, asked, (before) => seen(before, away, asked)).back_at);
  }
  for (const post of state.heldPosts()) {
    const job = jobs.get(post.job);
    if (!job || readers(config, job) !== post.readers) {
      if (state.takeHeld(post)) log.warn({ event: 'held_dropped', job: post.job });
      continue;
    }
    // A job that no longer waits keeps nothing back.
    if (job.waits_for && post.began > back.get(job.waits_for)!) continue;
    let taken = false;
    try {
      // Who is in the channel may have changed since the job looked.
      await privateChannel(config, slack, job, AbortSignal.timeout(30_000));
      taken = state.takeHeld(post);
      if (!taken) continue;
      await slack.post(job.channel, post.text);
      log.info({ event: 'held_sent', job: post.job });
    } catch (error) {
      const cause = failure(error);
      // Slack surely doesn't have it after a rate limit. After any other failure nobody knows, so it is not sent again.
      const refused = cause.code === 'slack_webapi_rate_limited_error';
      if (refused) state.returnHeld(post);
      if (taken && !refused) log.error({ event: 'held_lost', job: post.job, ...cause });
      else log.warn({ event: 'held_unsent', job: post.job, ...cause });
    }
  }
}

// Runs in the serving process. The next look starts a minute after the last one ended, so two never overlap.
export function keepHeld(config: Config, state: State, slack: JobSlack): void {
  void sendHeld(config, state, slack).catch((error: unknown) => log.error({ event: 'held_pass_failed', ...failure(error) })).finally(() => setTimeout(() => keepHeld(config, state, slack), 60_000).unref());
}
