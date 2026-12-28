import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { escape } from './events.js';
import { privateChannel } from './job.js';
import type { JobSlack } from './job.js';
import { log } from './runtime.js';
import type { HeldPost, State } from './state.js';

// Posts of jobs with `when_away: hold`. The job stores its post; the serving process sends what waits as one message
// once the operator is there. Slack's do-not-disturb was rejected: it only mutes, and every post still arrives alone.

// Slack cuts a message's text at 40,000 characters, counted after escaping.
const MESSAGE_CHARS = 39_000;
const GIVE_UP_MS = 86_400_000;
// Slack answered and refused, so nothing was posted. Any other failure leaves that open.
const REFUSED = new Set<unknown>(['slack_webapi_platform_error', 'slack_webapi_rate_limited_error']);

// Whole posts, oldest first, in as few messages as fit. A post alone is sent as it is; several get a line each that
// names the job and its time. Nothing is cut.
export function messages(posts: readonly HeldPost[]): { posts: HeldPost[]; text: string }[] {
  if (posts.length === 1) return [{ posts: [...posts], text: posts[0]!.text }];
  const made: { posts: HeldPost[]; text: string }[] = [];
  for (const post of posts) {
    const text = `${post.job}, ${new Date(post.held_at).toISOString().slice(0, 16).replace('T', ' ')} UTC:\n${post.text}`;
    const last = made.at(-1);
    if (last && escape(`${last.text}\n\n${text}`).length <= MESSAGE_CHARS) {
      last.posts.push(post);
      last.text += `\n\n${text}`;
    } else made.push({ posts: [post], text });
  }
  return made;
}

// One pass, run by the serving process at start and every minute. `isAway` is asked only while something waits. When
// it cannot tell, the operator counts as there: a post too early is better than one that never comes.
export async function sendHeld(config: Config, state: State, slack: JobSlack, isAway: () => Promise<boolean>,
                               now = Date.now()): Promise<void> {
  const waiting = state.heldPosts();
  if (!waiting.length) return;
  const cap = (config.away?.max_hold_h ?? 0) * 3_600_000;
  const overdue = now - waiting[0]!.held_at >= cap;
  if (!overdue) {
    try {
      if (await isAway()) return;
    } catch (error) {
      log.warn({ event: 'presence_unread', ...failure(error) });
    }
  }
  for (const channel of new Set(waiting.map((post) => post.channel))) {
    try {
      await sendChannel(config, state, slack, channel);
    } catch (error) {
      log.warn({ event: 'held_unsent', ...failure(error) });
      // A post that can't be sent for a day after its cap never will be: it ends as a failure that health shows.
      state.settleHeld(waiting.filter((post) => post.channel === channel && now - post.held_at > cap + GIVE_UP_MS)
        .map((post) => post.id), 'unknown');
    }
  }
}

async function sendChannel(config: Config, state: State, slack: JobSlack, channel: string): Promise<void> {
  // Who is in the channel may have changed since the job checked it.
  const jobs = new Set(state.heldPosts().filter((post) => post.channel === channel).map((post) => post.job));
  for (const name of jobs) {
    await privateChannel(config, slack, { channel, teammates: config.jobs?.[name]?.teammates ?? [] }, AbortSignal.timeout(30_000));
  }
  const batch = messages(state.takeHeld(channel, [...jobs]));
  for (const [index, { posts, text }] of batch.entries()) {
    const ids = posts.map((post) => post.id);
    try {
      await slack.post(channel, text);
    } catch (error) {
      const refused = error instanceof FixedError && REFUSED.has(error.diagnosis?.code);
      if (!refused) state.settleHeld(ids, 'unknown');
      state.settleHeld(batch.slice(refused ? index : index + 1).flatMap((each) => each.posts.map((post) => post.id)), 'waiting');
      throw error;
    }
    state.settleHeld(ids, 'sent');
    log.info({ event: 'held_sent', posts: posts.length, jobs: [...new Set(posts.map((post) => post.job))] });
  }
}
