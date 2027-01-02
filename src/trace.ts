import type { ToolSet } from 'ai';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, linkSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { secret, type Config } from './config.js';
import type { Fire } from './lead.js';

const id = () => randomBytes(8).toString('hex');
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);
const limit = 256 * 1024;

// The chat provider normalizes a missing half of a usage pair to zero. Keep only reported counts.
function tokens(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// A random key that nothing names has no value in a trace. Mask the long runs that hold a digit.
function mask(text: string) {
  return text.replace(/[\w+=-]{20,}/g, (run) => /\d/.test(run) ? run.slice(0, 6) + '***' : run);
}

type Fields = Record<string, unknown>;
type Span = { name: string; started: number; ended: number; fields: Fields };
export type Trace = ReturnType<typeof start>;

function resultCounts(input: unknown) {
  const counts = new Map<string, number>();
  if (!Array.isArray(input)) return counts;
  for (const message of input) {
    if (message?.role !== 'tool' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type !== 'tool-result' || typeof part.toolCallId !== 'string') continue;
      counts.set(part.toolCallId, (counts.get(part.toolCallId) ?? 0) + 1);
    }
  }
  return counts;
}

function attributes(name: string, fields: Fields, secrets: string[]) {
  const redact = (text: string) => secrets.reduce((s, value) => s.replaceAll(value, '***'), text);
  const result: { key: string; value: Fields }[] = [{ key: 'gen_ai.operation.name', value: { stringValue: name } }];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (fields['agens.unsent'] && (key === 'gen_ai.tool.call.arguments' || key === 'gen_ai.tool.call.result')) continue;
    // The facts about the run stay readable: a fire, a track or a model can have a long name with a digit.
    const clean = name === 'invoke_agent' || key === 'gen_ai.request.model' ? redact : (text: string) => mask(redact(text));
    if (typeof value === 'number' && key.startsWith('gen_ai.usage.')) {
      result.push({ key, value: { intValue: String(value) } });
    } else if (key === 'agens.router_trace' || key === 'agens.unsent') {
      result.push({ key, value: { boolValue: value } });
    } else {
      // The SDK can include a thrown tool's message in the next step's input.
      let text = typeof value === 'string' ? clean(value) : JSON.stringify(value, (_, part) => {
        if (typeof part === 'string') return clean(part);
        if (part?.type === 'error-text' || part?.type === 'error-json') return { type: part.type, value: '***' };
        if (!part || typeof part !== 'object' || Array.isArray(part)) return part;
        const kept = new Map<string, unknown>();
        for (const [key, value] of Object.entries(part)) {
          let name = clean(key);
          // Keys that differ only in their masked part must not replace each other.
          while (kept.has(name)) name += kept.size;
          kept.set(name, value);
        }
        return Object.fromEntries(kept);
      });
      if (key === 'gen_ai.tool.call.result' && Buffer.byteLength(text) > limit) {
        text = Buffer.from(text).subarray(0, limit).toString().replace(/\uFFFD$/, '');
        result.push({ key: 'agens.cut', value: { boolValue: true } });
      }
      result.push({ key, value: { stringValue: text } });
    }
  }
  return result;
}

// Keep the original values until all sandbox credentials (including renewed ones) are known.
export function start(fire: Pick<Fire, 'fire_id' | 'track'>, config?: Config) {
  const traceId = createHash('sha256').update('agens-lead:' + fire.fire_id).digest('hex').slice(0, 32);
  const root = id();
  const started = Date.now();
  const spans: Span[] = [];
  const calls = new Map<string, Fields[]>();
  const secrets = new Set<string>();
  const hide = (value: string) => { if (value) secrets.add(value); };
  for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', config?.router.key_env, ...Object.values(config?.bash?.env ?? {})]) {
    if (!name) continue;
    hide(process.env[name]?.trim() ?? '');
    if (!process.env[`${name}_FILE`]) continue;
    try { hide(secret(name)); } catch { /* An absent credential must not prevent recording setup failures. */ }
  }

  function tools(definitions: ToolSet): ToolSet {
    const wrapped: ToolSet = {};
    for (const [name, definition] of Object.entries(definitions)) {
      const execute = definition.execute;
      wrapped[name] = !execute ? definition : { ...definition, execute: async (input, options) => {
        const started = Date.now();
        const callId = options.toolCallId;
        const fields: Fields = { 'gen_ai.tool.name': name, 'gen_ai.tool.call.id': callId, 'agens.unsent': true,
          'gen_ai.tool.call.arguments': input };
        try {
          const result = await execute(input, options);
          fields['gen_ai.tool.call.result'] = result;
          return result;
        } catch (error) {
          fields['error.type'] = error instanceof Error ? error.constructor.name : 'Error';
          throw error;
        } finally {
          if (typeof callId === 'string' && callId.trim()) {
            const group = calls.get(callId) ?? [];
            // Invalid calls can have a result without an execution. Never count a result already in this step's input.
            const prior = resultCounts(options.messages).get(callId) ?? 0;
            group[Math.max(group.length, prior)] = fields;
            calls.set(callId, group);
          }
          spans.push({ name: 'execute_tool', started, ended: Date.now(), fields });
        }
      } };
    }
    return wrapped;
  }

  function answered(fields: Fields) {
    delete fields['agens.unsent'];
  }

  return {
    hide, tools,
    traceparent: `00-${traceId}-${root}-01`,
    model: config?.router.model,
    routerTrace: false,
    planAnswered() {
      for (const group of calls.values()) group.forEach(answered);
    },
    chat(started: number, input: unknown, text: string, usage?: Fields) {
      for (const [callId, count] of resultCounts(input)) {
        calls.get(callId)?.slice(0, count).forEach(answered);
      }
      spans.push({ name: 'chat', started, ended: Date.now(), fields: {
        'gen_ai.request.model': this.model, 'gen_ai.input.messages': input,
        'gen_ai.output.messages': [{ role: 'assistant', content: text }],
        'gen_ai.usage.input_tokens': tokens(usage?.prompt_tokens ?? usage?.input_tokens),
        'gen_ai.usage.output_tokens': tokens(usage?.completion_tokens ?? usage?.output_tokens),
      } });
    },
    write(folder: string, status: string, error?: string) {
      const values = [...secrets].sort((a, b) => b.length - a.length);
      function line({ name, started, ended, fields }: Span, parent: boolean) {
        const span = { traceId, spanId: parent ? root : id(), ...parent ? {} : { parentSpanId: root },
          name, kind: name === 'chat' ? 3 : 1, startTimeUnixNano: nanos(started), endTimeUnixNano: nanos(ended),
          attributes: attributes(name, fields, values), status: { code: fields['error.type'] ? 2 : 1 } };
        return JSON.stringify({ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'agens' } }] },
          scopeSpans: [{ scope: { name: 'agens' }, spans: [span] }] });
      }
      const run = line({ name: 'invoke_agent', started, ended: Date.now(), fields: {
        'agens.fire': fire.fire_id, 'agens.track': fire.track, 'gen_ai.request.model': this.model,
        'agens.status': status, 'error.type': error, 'agens.router_trace': this.routerTrace,
      } }, true);
      const data = gzipSync([run, ...spans.map((span) => line(span, false))].join('\n') + '\n');
      const temp = join(folder, '.' + root + '.tmp');
      // Atomic publication like rename, with no replacement if the host already has this fire's trace.
      const fd = openSync(temp, 'wx', 0o600);
      try {
        try { writeFileSync(fd, data); } finally { closeSync(fd); }
        linkSync(temp, join(folder, `trace-${fire.fire_id}.jsonl.gz`));
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}
