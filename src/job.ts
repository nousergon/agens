import { allowedUnattended } from './approve.js';
import { pinnedFile } from './config.js';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
import type { Router } from './router.js';
import { modelNotices, offerProposals, proposalTurn, RefusedWrite, run, todoNote } from './runtime.js';
import type { Offer } from './runtime.js';
import type { Result, State } from './state.js';

// The two Web API reads and writes a job makes, so a test can supply them without a network.
export type JobSlack = {
  members: (channel: string, signal: AbortSignal) => Promise<string[]>;
  post: (channel: string, reply: string, dated?: boolean) => Promise<string>;
};
export type JobSpec = { name: string; runId: string; channel: string; teammates?: readonly string[]; prompt: string;
  timeout_s: number; quiet?: boolean };

export const runId = /^[A-Za-z0-9:._-]{1,128}$/;

// Refuses before any claim, so a bad invocation leaves no record that would block a corrected rerun.
export function loadJob(config: Config, name: string, id: string): JobSpec {
  const jobs = config.jobs ?? {};
  const job = Object.hasOwn(jobs, name) ? jobs[name] : undefined;
  if (!job) throw new FixedError('unknown_job');
  if (!runId.test(id)) throw new FixedError('invalid_run_id');
  return { name, runId: id, channel: job.channel, ...(job.teammates ? { teammates: job.teammates } : {}), timeout_s: job.timeout_s,
    ...(job.quiet ? { quiet: true } : {}),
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

// One scheduled post, at most once per run ID: a rerun returns the recorded result and posts nothing.
export async function job(config: Config, state: State, answer: Router, slack: JobSlack, spec: JobSpec,
                          signal: AbortSignal, offer?: Offer): Promise<Result> {
  const event_id = `job:${spec.name}:${spec.runId}`;
  // Intake refuses what a quiet job proposes if it would need a tap, so leave such a write to other work.
  const refused = new RefusedWrite(config, spec.channel, (action) => !spec.quiet || allowedUnattended(config, action));
  const result = await run(state, answer, {
    site: ['job', spec.name],
    model: config.router.model,
    record: { event_id, kind: 'job' },
    fields: { job: spec.name, run_id: spec.runId },
    started: 'job_started',
    finished: 'job_finished',
    prepare: async (signal) => {
      await privateChannel(config, slack, spec, signal);
      return [proposalTurn(config, offer, event_id, todoNote(config, state) + spec.prompt, refused)];
    },
    refusal: 'job_channel_not_private',
    // Without a post there is no thread: a card that waits for a tap then stands in the channel itself.
    deliver: async (reply) => ({ channel: spec.channel,
      thread: spec.quiet && reply.trim() === 'NOTHING' ? '' : await slack.post(spec.channel, reply) }),
  }, signal);
  const channel = config.channels[0];
  if (result.status === 'waiting' && channel) await modelNotices(state, (text) => slack.post(channel, text, true));
  if (offer && result.status === 'delivered') {
    await offerProposals(event_id, async () => {
      const post = state.jobPost(event_id);
      // Older delivered jobs did not record a thread or have a collector.
      if (post) await offer({ event_id, ...post });
    });
    refused.told();
  }
  return result;
}
