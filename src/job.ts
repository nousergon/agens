import { parts } from './away.js';
import { pinnedFile } from './config.js';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
import type { Router } from './router.js';
import { log, run } from './runtime.js';
import type { Result, State } from './state.js';

// The two Web API reads and writes a job makes, so a test can supply them without a network.
export type JobSlack = {
  members: (channel: string, signal: AbortSignal) => Promise<string[]>;
  post: (channel: string, reply: string) => Promise<void>;
};
export type JobSpec = { name: string; runId: string; channel: string; teammates?: readonly string[]; prompt: string;
  timeout_s: number; hold?: boolean };

export const runId = /^[A-Za-z0-9:._-]{1,128}$/;

// Refuses before any claim, so a bad invocation leaves no record that would block a corrected rerun.
export function loadJob(config: Config, name: string, id: string): JobSpec {
  const jobs = config.jobs ?? {};
  const job = Object.hasOwn(jobs, name) ? jobs[name] : undefined;
  if (!job) throw new FixedError('unknown_job');
  if (!runId.test(id)) throw new FixedError('invalid_run_id');
  return { name, runId: id, channel: job.channel, ...(job.teammates ? { teammates: job.teammates } : {}), timeout_s: job.timeout_s,
    ...(job.when_away === 'hold' ? { hold: true } : {}),
    prompt: pinnedFile(job.prompt_path, job.prompt_sha256, 'prompt_pin_mismatch') };
}

// A report carries private text, so its channel may hold only this bot, allowed users and the job's named
// teammates. The bot must be listed too: a list without it is not this channel's whole membership.
export async function privateChannel(config: Config, slack: JobSlack, spec: Pick<JobSpec, 'channel' | 'teammates'>, signal: AbortSignal) {
  const members = await slack.members(spec.channel, signal);
  const allowed = [config.bot_user, ...config.users, ...spec.teammates ?? []];
  if (!members.includes(config.bot_user) || !members.every((member) => allowed.includes(member))) {
    throw new FixedError('job_channel_not_private');
  }
}

// One scheduled post, at most once per run ID: a rerun returns the recorded result and posts nothing.
export function job(config: Config, state: State, answer: Router, slack: JobSlack, spec: JobSpec,
                    signal: AbortSignal): Promise<Result> {
  return run(state, answer, {
    record: { event_id: `job:${spec.name}:${spec.runId}`, kind: 'job' },
    fields: { job: spec.name, run_id: spec.runId },
    started: 'job_started',
    finished: 'job_finished',
    prepare: async (signal) => {
      await privateChannel(config, slack, spec, signal);
      return [{ role: 'user', content: spec.prompt }];
    },
    refusal: 'job_channel_not_private',
    // A held post is the serving process's from here on: it sends it once the operator is there (away.ts).
    deliver: async (reply) => {
      if (!spec.hold) return slack.post(spec.channel, reply);
      for (const part of parts(reply)) state.holdPost(spec.name, spec.channel, part);
      log.info({ event: 'post_held', job: spec.name, run_id: spec.runId });
    },
  }, signal);
}
