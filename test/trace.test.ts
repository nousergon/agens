import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { tool } from 'ai';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { start } from '../src/trace.js';

it('a throwing tool records only its class and a large result is cut on a UTF-8 boundary after redaction', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'agens-trace-'));
  onTestFinished(() => { rmSync(folder, { recursive: true }); vi.unstubAllEnvs(); });
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'example-"signin');
  const trace = start({ fire_id: 'example', track: 'test' });
  const inputSchema = z.object({ value: z.string() });
  const result = 'example-"signin' + '€'.repeat(100_000);
  const failure = new TypeError('private message');
  const tools = trace.tools({
    read: tool({ inputSchema, execute: async () => result }),
    fail: tool({ inputSchema, execute: async (): Promise<string> => { throw failure; } }),
  });
  const call = (name: string) => tools[name]!.execute!({ value: 'example-"signin' },
    { toolCallId: name, messages: [], context: undefined });
  await expect(call('fail')).rejects.toBe(failure);
  await expect(call('read')).resolves.toBe(result);
  trace.write(folder, 'ended');
  const text = gunzipSync(readFileSync(join(folder, 'trace-example.jsonl.gz'))).toString();
  expect(text).not.toMatch(/private message|signin|�/);
  const [root, failed, read] = text.trim().split('\n').map((line) => JSON.parse(line).scopeSpans[0].spans[0]);
  expect(failed.parentSpanId).toBe(root.spanId);
  expect(failed.attributes).toContainEqual({ key: 'error.type', value: { stringValue: 'TypeError' } });
  expect(JSON.stringify(failed)).not.toContain('gen_ai.tool.call.result');
  expect(read.attributes).toContainEqual({ key: 'agens.cut', value: { boolValue: true } });
  const kept = read.attributes.find(({ key }: { key: string }) => key === 'gen_ai.tool.call.result').value.stringValue;
  expect(kept.startsWith('***€')).toBe(true);
  expect(Buffer.byteLength(kept)).toBe(256 * 1024 - 1);
});
