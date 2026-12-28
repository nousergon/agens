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
// Leaves room for the line that names the job (at most 100 characters) and its time.
const PART_CHARS = MESSAGE_CHARS - 500;
const GIVE_UP_MS = 86_400_000;

// Slack answered and refused, so nothing was posted. Any other failure leaves that open, and so do the two answers
// that Slack documents as possibly half done.
function refused(error: unknown): boolean {
  const { code, platform } = (error instanceof FixedError && error.diagnosis) || {};
  return code === 'slack_webapi_rate_limited_error'
    || (code === 'slack_webapi_platform_error' && platform !== 'internal_error' && platform !== 'fatal_error');
}

// A text longer than one message, cut into parts that each fit, at a line end where there is one.
export function parts(text: string): string[] {
  const made: string[] = [];
  let part = '';
  let size = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const units = escape(line).length > PART_CHARS ? [...line] : [line];
    for (const unit of units) {
      const length = escape(unit).length;
      if (size + length > PART_CHARS) {
        made.push(part);
        part = '';
        size = 0;
      }
      part += unit;
      size += length;
    }
  }
  return [...made, part];
}

// Whole posts, oldest first, in as few messages as fit. A post alone is sent as it is; several get a line each that
// names the job and its time.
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
// it cannot tell, the operator counts as there: a post too early is better than one that never comes. Without `away`
// in the config there is no hold: what an earlier config held is sent.
export async function sendHeld(config: Config, state: State, slack: JobSlack, isAway: () => Promise<boolean>,
                               now = Date.now()): Promise<void> {
  // A job that was removed or moved to another channel since: its post was meant for a place no longer agreed on.
  const [kept, moved] = [true, false].map((same) =>
    state.heldPosts().filter((post) => (config.jobs?.[post.job]?.channel === post.channel) === same)) as [HeldPost[], HeldPost[]];
  if (moved.length) {
    log.warn({ event: 'held_dropped', posts: moved.length, jobs: [...new Set(moved.map((post) => post.job))] });
    state.settleHeld(moved.map((post) => post.id), 'unknown');
  }
  const cap = (config.away?.max_hold_h ?? 0) * 3_600_000;
  let waiting = kept.filter((post) => now - post.held_at >= cap);
  if (waiting.length < kept.length) {
    const away = await isAway().catch((error: unknown) => {
      log.warn({ event: 'presence_unread', ...failure(error) });
      return false;
    });
    if (!away) waiting = kept;
  }
  // A post that can't be sent for a day after its cap never will be: it ends as a failure that health shows.
  const failed = (posts: readonly HeldPost[], error: unknown) => {
    log.warn({ event: 'held_unsent', posts: posts.length, ...failure(error) });
    const [over, again] = [true, false].map((late) =>
      posts.filter((post) => (now - post.held_at > cap + GIVE_UP_MS) === late).map((post) => post.id)) as [number[], number[]];
    state.settleHeld(over, 'unknown');
    state.settleHeld(again, 'waiting');
  };
  // Who is in the channel may have changed since the job checked it, and each job allows its own teammates.
  const open: HeldPost[] = [];
  for (const name of new Set(waiting.map((post) => post.job))) {
    const { channel, teammates = [] } = config.jobs![name]!;
    const posts = waiting.filter((post) => post.job === name);
    try {
      await privateChannel(config, slack, { channel, teammates }, AbortSignal.timeout(30_000));
      open.push(...posts);
    } catch (error) {
      // Leaves out what an overlapping pass has begun to send.
      const still = new Set(state.heldPosts().map((post) => post.id));
      failed(posts.filter((post) => still.has(post.id)), error);
    }
  }
  for (const channel of new Set(open.map((post) => post.channel))) {
    const ready = open.filter((post) => post.channel === channel).sort((a, b) => a.id - b.id);
    for (const { posts, text } of messages(ready)) {
      const ids = posts.map((post) => post.id);
      // Another pass or process has them. Only what is being sent now is marked, so a crash leaves the rest waiting.
      if (!state.takeHeld(ids)) continue;
      try {
        await slack.post(channel, text);
      } catch (error) {
        if (refused(error)) failed(posts, error);
        else {
          log.warn({ event: 'held_unsent', posts: posts.length, ...failure(error) });
          state.settleHeld(ids, 'unknown');
        }
        continue;
      }
      state.settleHeld(ids, 'sent');
      log.info({ event: 'held_sent', posts: posts.length, jobs: [...new Set(posts.map((post) => post.job))] });
    }
  }
}
