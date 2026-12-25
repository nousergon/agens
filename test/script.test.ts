import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import type { Turn } from '../src/router.js';
import { Runtime } from '../src/runtime.js';
import { outbox, script } from '../src/script.js';
import { State } from '../src/state.js';

afterEach(() => vi.unstubAllEnvs());

it('runs the script contract through the same runtime without reading Slack credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-script-'));
  const events = join(dir, 'events.json');
  const output = join(dir, 'outbox.jsonl');
  const results = join(dir, 'results.json');
  const config: Config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: ':memory:', context_path: 'role.md', context_sha256: 'unused',
    router: { base_url: 'https://router.example/v1', models: ['example-model'], key_env: 'EXAMPLE_KEY' },
    slack: { bot_token_env: 'MISSING_BOT_TOKEN', app_token_env: 'MISSING_APP_TOKEN' },
  };
  vi.stubEnv('MISSING_BOT_TOKEN', undefined);
  vi.stubEnv('MISSING_APP_TOKEN', undefined);
  const state = new State(config);
  try {
    writeFileSync(events, JSON.stringify([
      { event_id: 'example-dm', kind: 'dm', text: 'Hello' },
      { event_id: 'example-mention', kind: 'mention', text: 'Hello in channel' },
      { event_id: 'example-command', kind: 'dm', text: 'settle unknown' },
    ]));
    const answer = vi.fn(async (turns: readonly Turn[]) => ({ reply: turns[0]!.content, served: 'example-model' }));
    await script(new Runtime(config, state, answer, outbox(output), async () => []), config, events, results, 1);
    expect(answer.mock.calls).toEqual([
      [[{ role: 'user', content: 'Hello' }], expect.any(AbortSignal), 'example-dm'],
      [[{ role: 'user', content: 'Hello in channel' }], expect.any(AbortSignal), 'example-mention'],
      [[{ role: 'user', content: 'settle unknown' }], expect.any(AbortSignal), 'example-command'],
    ]);
    expect(JSON.parse(readFileSync(results, 'utf8'))).toMatchObject([
      { event_id: 'example-dm', kind: 'dm', status: 'delivered', reply: 'Hello', served: 'example-model', error: null },
      { event_id: 'example-mention', kind: 'mention', status: 'delivered', reply: 'Hello in channel', served: 'example-model' },
      { event_id: 'example-command', kind: 'dm', status: 'delivered', reply: 'settle unknown', served: 'example-model' },
    ]);
    // Results carry the outcome record only, never the admitted event's text or Slack metadata.
    for (const result of JSON.parse(readFileSync(results, 'utf8'))) {
      expect(Object.keys(result).sort()).toEqual(['error', 'event_id', 'kind', 'reply', 'seconds', 'served', 'status', 'steps']);
    }
    const sent = readFileSync(output, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(sent).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: 'DUREADER', text: 'Hello' }),
      expect.objectContaining({ channel: 'CEXAMPLE', text: 'Hello in channel' }),
      expect.objectContaining({ channel: 'DUREADER', text: 'settle unknown' }),
    ]));
    // Script mode writes only the replies: no acknowledgement line per event.
    expect(sent).toHaveLength(3);
  } finally {
    state.close();
    rmSync(dir, { recursive: true });
  }
});

it('a script result counts the model steps its reply took, so a bench can see that a tool was used', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-script-'));
  const events = join(dir, 'events.json');
  const results = join(dir, 'results.json');
  const config: Config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: ':memory:', context_path: 'role.md', context_sha256: 'unused',
    router: { base_url: 'https://router.example/v1', models: ['example-model'], key_env: 'EXAMPLE_KEY' },
    slack: { bot_token_env: 'MISSING_BOT_TOKEN', app_token_env: 'MISSING_APP_TOKEN' },
  };
  const state = new State(config);
  try {
    writeFileSync(events, JSON.stringify([
      { event_id: 'looked-up', kind: 'dm', text: 'Which pull requests are open?' },
      { event_id: 'no-tools', kind: 'dm', text: 'Hello' },
    ]));
    const answer = vi.fn(async (turns: readonly Turn[]) =>
      ({ reply: 'ok', served: 'example-model', ...(turns[0]!.content === 'Hello' ? {} : { steps: 2 }) }));
    await script(new Runtime(config, state, answer, outbox(join(dir, 'outbox.jsonl')), async () => []), config, events,
      results, 1);
    expect(JSON.parse(readFileSync(results, 'utf8'))).toMatchObject([
      { event_id: 'looked-up', status: 'delivered', steps: 2 },
      { event_id: 'no-tools', status: 'delivered', steps: null },
    ]);
  } finally {
    state.close();
    rmSync(dir, { recursive: true });
  }
});
