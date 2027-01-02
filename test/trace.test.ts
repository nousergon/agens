import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { tool, type ToolModelMessage } from 'ai';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { start } from '../src/trace.js';

const traceId = '0123456789abcdef'.repeat(2);
function carried(toolCallId: string, value = 'ok'): ToolModelMessage {
  return { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName: 'read', output: { type: 'text', value } }] };
}

it.each(['', '0'.repeat(32), traceId.slice(1), traceId + '0', traceId.toUpperCase(), 'g'.repeat(32)])(
  'refuses invalid trace id %# before issuing a traceparent', (invalid) => {
    expect(() => start(invalid, 'example.jsonl.gz', {})).toThrow(TypeError);
  });

it('a refused follow-up keeps only texts from the answered call, even with a reused id', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'agens-trace-'));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  const trace = start(traceId, 'trace-example.jsonl.gz', {});
  const tools = trace.tools({ read: tool({ inputSchema: z.object({ value: z.string() }),
    execute: async ({ value }) => 'result-' + value }) });
  const call = (value: string, messages: ToolModelMessage[]) => tools.read!.execute!({ value },
    { toolCallId: 'same', messages, context: undefined });
  // The SDK reports invalid arguments without executing the tool.
  const history: ToolModelMessage[] = [{ role: 'tool', content: [{ type: 'tool-result', toolCallId: 'same',
    toolName: 'read', output: { type: 'error-text', value: 'invalid' } }] }];
  await call('first', history);
  const input = [...history, carried('same', 'result-first')];
  await call('second', input);
  // The step finishes after executing the second call. Only the first was in its input.
  trace.chat(Date.now(), input, '');
  trace.write(folder, 'failed', 'model_setup');
  const text = gunzipSync(readFileSync(join(folder, 'trace-example.jsonl.gz'))).toString();
  const [, first, second] = text.trim().split('\n').map((line) => JSON.parse(line).scopeSpans[0].spans[0]);
  expect(first.attributes).toContainEqual({ key: 'gen_ai.tool.call.result', value: { stringValue: 'result-first' } });
  expect(text).not.toContain('second');
  expect(second.attributes).toContainEqual({ key: 'agens.unsent', value: { boolValue: true } });
  expect(second.attributes).toContainEqual({ key: 'gen_ai.tool.call.id', value: { stringValue: 'same' } });
});

it('a throwing tool records only its class and a large result is cut on a UTF-8 boundary after redaction', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'agens-trace-'));
  onTestFinished(() => { rmSync(folder, { recursive: true }); vi.unstubAllEnvs(); });
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'example-"signin');
  const trace = start(traceId, 'trace-example.jsonl.gz', {});
  const inputSchema = z.object({ value: z.string() });
  const result = 'example-"signin' + '€'.repeat(100_000);
  const failure = new TypeError('private message');
  const tools = trace.tools({
    read: tool({ inputSchema, execute: async () => result }),
    fail: tool({ inputSchema, execute: async (): Promise<string> => { throw failure; } }),
  });
  const call = (name: string) => tools[name]!.execute!({ value: 'example-"signin' },
    { toolCallId: name === 'fail' ? '' : name, messages: [], context: undefined });
  await expect(call('fail')).rejects.toBe(failure);
  await expect(call('read')).resolves.toBe(result);
  trace.chat(Date.now(), [carried(''), carried('read')], 'done');
  trace.write(folder, 'ended');
  const text = gunzipSync(readFileSync(join(folder, 'trace-example.jsonl.gz'))).toString();
  expect(text).not.toMatch(/private message|signin|�/);
  const [root, failed, read] = text.trim().split('\n').map((line) => JSON.parse(line).scopeSpans[0].spans[0]);
  expect(failed.parentSpanId).toBe(root.spanId);
  expect(failed.attributes).toContainEqual({ key: 'error.type', value: { stringValue: 'TypeError' } });
  expect(JSON.stringify(failed)).not.toMatch(/gen_ai.tool.call.(arguments|result)/);
  expect(read.attributes).toContainEqual({ key: 'agens.cut', value: { boolValue: true } });
  const kept = read.attributes.find(({ key }: { key: string }) => key === 'gen_ai.tool.call.result').value.stringValue;
  expect(kept.startsWith('***€')).toBe(true);
  expect(Buffer.byteLength(kept)).toBe(256 * 1024 - 1);
});

it('a random key that nothing names is not stored, and the facts about the run stay whole', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'agens-trace-'));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  const key = 'Zk3vQ9'.padEnd(32, 'x7Rt');
  const grouped = 'b4Gh7K2m-' + 'p8Wd3Xs6-'.repeat(2) + 'n5Yc9Lf2';
  const commit = 'c0ffee'.padEnd(40, '1a2b');
  const long = 'a_long_name-without_any_digit';
  const text = `${key} ${grouped}\n${commit}/${long} é`;
  const masked = `Zk3vQ9*** b4Gh7K***\nc0ffee***/${long} é`;
  const run = 'example-run-2027-01-02-0001';
  const trace = start(traceId, 'custom.jsonl.gz', { 'agens.run': run });
  trace.model = 'example-model-4-5-20270102';
  const result = { [key]: text, [key + '8']: 'second', [long]: masked };
  const tools = trace.tools({ [key]: tool({ inputSchema: z.object({ value: z.string() }), execute: async () => result }) });
  await expect(tools[key]!.execute!({ value: text }, { toolCallId: 'call', messages: [], context: undefined }))
    .resolves.toBe(result);
  trace.chat(Date.now(), [{ role: 'user', content: text }, carried('call')], text);
  trace.write(folder, 'ended');
  const [root, call, chat] = gunzipSync(readFileSync(join(folder, 'custom.jsonl.gz'))).toString().trim().split('\n')
    .map((line) => {
      const span = JSON.parse(line).scopeSpans[0].spans[0];
      return { ...span, ...Object.fromEntries(span.attributes.map((a: { key: string; value: object }) =>
        [a.key, Object.values(a.value)[0]])) };
    });
  expect(root).toMatchObject({ traceId, 'agens.run': run, 'gen_ai.request.model': trace.model });
  expect(root).not.toHaveProperty(['agens.fire']);
  expect(root).not.toHaveProperty(['agens.track']);
  expect(trace.traceparent).toBe(`00-${root.traceId}-${root.spanId}-01`);
  expect(call['gen_ai.tool.name']).toBe('Zk3vQ9***');
  expect(JSON.parse(call['gen_ai.tool.call.arguments'])).toEqual({ value: masked });
  expect(JSON.parse(call['gen_ai.tool.call.result'])).toEqual({ 'Zk3vQ9***': masked, 'Zk3vQ9***1': 'second', [long]: masked });
  expect(chat['gen_ai.request.model']).toBe(trace.model);
  expect(JSON.parse(chat['gen_ai.input.messages'])).toEqual([{ role: 'user', content: masked }, carried('call')]);
  expect(JSON.parse(chat['gen_ai.output.messages'])).toEqual([{ role: 'assistant', content: masked }]);
});
