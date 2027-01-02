import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';
import { pinnedFile } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import type { Router } from './router.js';
import { log, modelNotices, offerProposals, proposalTurn, run, todoNote } from './runtime.js';
import type { Offer } from './runtime.js';
import type { Result, State } from './state.js';

// The two Web API reads and writes a job makes, so a test can supply them without a network.
export type JobSlack = {
  members: (channel: string, signal: AbortSignal) => Promise<string[]>;
  post: (channel: string, reply: string, dated?: boolean) => Promise<string>;
};
export type JobSpec = { name: string; runId: string; channel: string; teammates?: readonly string[]; prompt: string;
  timeout_s: number; quiet?: boolean; on_return?: 'scheduled' | 'returned' };

export const runId = /^[A-Za-z0-9:._-]{1,128}$/;

// Refuses before any claim, so a bad invocation leaves no record that would block a corrected rerun.
export function loadJob(config: Config, name: string, id: string, returned = false): JobSpec {
  const jobs = config.jobs ?? {};
  const job = Object.hasOwn(jobs, name) ? jobs[name] : undefined;
  if (!job) throw new FixedError('unknown_job');
  if (!runId.test(id)) throw new FixedError('invalid_run_id');
  return { name, runId: id, channel: job.channel, ...(job.teammates ? { teammates: job.teammates } : {}), timeout_s: job.timeout_s,
    ...(job.quiet ? { quiet: true } : {}), ...(job.on_return ? { on_return: returned ? 'returned' : 'scheduled' } : {}),
    prompt: pinnedFile(job.prompt_path, job.prompt_sha256, 'prompt_pin_mismatch') };
}

// A report carries private text, so its channel may hold only this bot, allowed users and the job's named
// teammates. The bot must be listed too: a list without it is not this channel's whole membership.
async function privateChannel(config: Config, slack: JobSlack, spec: JobSpec, signal: AbortSignal) {
  const members = await slack.members(spec.channel, signal);
  const allowed = [config.bot_user, ...config.users, ...spec.teammates ?? []];
  if (!members.includes(config.bot_user) || !members.every((member) => allowed.includes(member))) {
    throw new FixedError('job_channel_not_private');
  }
}

const NOTES = {
  quiet: '[If there is nothing to post, your whole reply must be the one word NOTHING. An empty reply counts as a failed run.]\n\n',
  scheduled: "[Program note, not the person's words. Nobody gets your reply to this run. Do its work and keep in your notes what the person should hear "
    + 'when they are back.]\n\n',
  returned: "[Program note, not the person's words. The person is just back after an absence, and this run is for your one update to them. Write it from "
    + 'your notes and from what you find now. Leave out what is settled by now or what they have heard already.]\n\n',
};

// One scheduled post, at most once per run ID: a rerun returns the recorded result and posts nothing.
export async function job(config: Config, state: State, answer: Router, slack: JobSlack, spec: JobSpec,
                          signal: AbortSignal, offer?: Offer): Promise<Result> {
  const event_id = `job:${spec.name}:${spec.runId}`;
  // Nothing of a scheduled run for a return reaches Slack: no reply, no notice, no card.
  const silent = spec.on_return === 'scheduled';
  const result = await run(state, answer, {
    site: ['job', spec.name],
    model: config.router.model,
    record: { event_id, kind: 'job' },
    fields: { job: spec.name, run_id: spec.runId },
    started: 'job_started',
    finished: 'job_finished',
    silent,
    prepare: async (signal) => {
      await privateChannel(config, slack, spec, signal);
      const last = state.lastJobPost(spec.name, spec.channel, event_id);
      const history = last ? `Last confirmed post for this job in this channel: ${last}.`
        : 'No confirmed prior post is recorded for this job in this channel.';
      const notes = `[Program note, not the person's words. ${history} Post time records delivery and does not establish which source records an earlier run checked.]\n\n`
        + todoNote(config, state) + (spec.on_return ? NOTES[spec.on_return] : '') + (spec.quiet ? NOTES.quiet : '');
      return [proposalTurn(config, offer, event_id, notes + spec.prompt)];
    },
    refusal: 'job_channel_not_private',
    // Without a post there is no thread: a card that waits for a tap then stands in the channel itself.
    deliver: async (reply) => ({ channel: spec.channel,
      thread: silent || (spec.quiet && reply.trim() === 'NOTHING') ? '' : await slack.post(spec.channel, reply) }),
  }, signal);
  const channel = config.channels[0];
  if (result.status === 'waiting' && channel && !silent) await modelNotices(state, (text) => slack.post(channel, text, true));
  if (offer && result.status === 'delivered') {
    await offerProposals(event_id, async () => {
      const post = state.jobPost(event_id);
      // Older delivered jobs did not record a thread or have a collector.
      if (post) await offer({ event_id, ...post, silent });
    });
  }
  return result;
}

// Starts the run for a return: the one-shot command that the operator's scheduler starts too, with its own claim, deadline and sandbox. `program` is this
// one, as Node's arguments. The run's own log lines name the cause of a failure.
export const returnRun = (program: string[], configPath: string) => async (name: string, runId: string): Promise<void> => {
  const run = spawn(process.execPath, [...program, 'job', '--config', configPath, '--job', name, '--run-id', runId, '--returned'],
    { stdio: ['ignore', 'inherit', 'inherit'] });
  const [code] = await once(run, 'exit') as [number | null];
  if (code !== 0) throw new FixedError('job_failed');
};

// A shorter break is no absence: the person still knows what they read before it.
const ABSENCE = 30 * 60_000;

// Looks who is there, and starts the jobs of everybody who is back after an absence. `start` ends with the run, which nothing here waits for.
export async function watchReturns(config: Config, state: State, isAway: (user: string) => Promise<boolean>,
                                   start: (job: string, runId: string) => Promise<void>): Promise<void> {
  const jobs = Object.entries(config.jobs ?? {});
  const logged = (error: unknown) => log.error({ event: 'return_failed', ...failure(error) });
  for (const user of new Set(jobs.flatMap(([, { on_return }]) => on_return ?? []))) {
    try {
      const away = await isAway(user);
      const now = Date.now();
      if (away) {
        state.away(user, now);
        continue;
      }
      const since = state.back(user);
      if (since === undefined || now - since < ABSENCE) continue;
      for (const [name, { on_return }] of jobs) {
        if (on_return === user) void start(name, `return-${new Date(now).toISOString()}`).catch(logged);
      }
    } catch (error) {
      logged(error);
    }
  }
}
