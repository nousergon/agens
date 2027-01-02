import type { ToolSet } from 'ai';
import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { secret, type Config } from './config.js';

const id = () => randomBytes(8).toString('hex');
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);
const limit = 256 * 1024;
// The fields of a span that hold what was said, as opposed to facts about it.
const said = new Set(['gen_ai.input.messages', 'gen_ai.output.messages', 'gen_ai.tool.call.arguments',
  'gen_ai.tool.call.result']);
// The version of the GenAI conventions with all of these fields.
const schemaUrl = 'https://opentelemetry.io/schemas/1.38.0';

// Every credential this process used, so also a token that replaced another. No trace may hold one.
const secrets = new Set<string>();
export const hide = (value: string) => { if (value) secrets.add(value); };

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

function attributes(name: string, fields: Fields, secrets: string[]) {
  const redact = (text: string) => secrets.reduce((s, value) => s.replaceAll(value, '***'), text);
  const result: { key: string; value: Fields }[] = [{ key: 'gen_ai.operation.name', value: { stringValue: name } }];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    // The facts about the run stay readable: a fire, a track or a model can have a long name with a digit.
    const clean = name === 'invoke_agent' || key === 'gen_ai.request.model' ? redact : (text: string) => mask(redact(text));
    if (typeof value === 'number' && key.startsWith('gen_ai.usage.')) {
      result.push({ key, value: { intValue: String(value) } });
    } else if (key === 'agens.router_trace') {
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

// `file` is the name between `trace-` and the ending. `about` is what the root span says of the run.
type Run = { traceId: string; file: string; about: Fields };

// Keep the original values until all sandbox credentials (including renewed ones) are known.
export function start({ traceId, file, about }: Run, config?: Config) {
  const root = id();
  const started = Date.now();
  const spans: Span[] = [];
  // The tool results that no request has carried yet, so the router's secret scan has not seen them.
  let unsent: (() => void)[] = [];
  for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', config?.router.key_env, ...Object.values(config?.bash?.env ?? {})]) {
    if (!name) continue;
    hide(process.env[name]?.trim() ?? '');
    if (!process.env[`${name}_FILE`]) continue;
    try { hide(secret(name)); } catch { /* An absent credential must not prevent recording setup failures. */ }
  }

  // Once for each call of a model. What the call before it left unsent, this one doesn't send either.
  function tools(definitions: ToolSet): ToolSet {
    unsent = [];
    const wrapped: ToolSet = {};
    for (const [name, definition] of Object.entries(definitions)) {
      const execute = definition.execute;
      wrapped[name] = !execute ? definition : { ...definition, execute: async (input, options) => {
        const started = Date.now();
        const fields: Fields = { 'gen_ai.tool.name': name, 'gen_ai.tool.call.id': options.toolCallId,
          'gen_ai.tool.call.arguments': input };
        try {
          const result = await execute(input, options);
          unsent.push(() => { fields['gen_ai.tool.call.result'] = result; });
          return result;
        } catch (error) {
          fields['error.type'] = error instanceof Error ? error.constructor.name : 'Error';
          throw error;
        } finally {
          spans.push({ name: 'execute_tool', started, ended: Date.now(), fields });
        }
      } };
    }
    return wrapped;
  }

  return {
    tools,
    // The results so far go out with a request. Call what it returns once the model answered that request.
    sent() {
      const results = unsent;
      unsent = [];
      return () => { for (const keep of results) keep(); };
    },
    traceparent: `00-${traceId}-${root}-01`,
    model: config?.router.model,
    routerTrace: false,
    // The router's secret scan may have refused a request, so the file keeps none of what was said.
    withheld: false,
    chat(started: number, input: unknown, text: string, usage?: Fields) {
      spans.push({ name: 'chat', started, ended: Date.now(), fields: {
        'gen_ai.request.model': this.model, 'gen_ai.input.messages': input,
        'gen_ai.output.messages': [{ role: 'assistant', content: text }],
        'gen_ai.usage.input_tokens': tokens(usage?.prompt_tokens ?? usage?.input_tokens),
        'gen_ai.usage.output_tokens': tokens(usage?.completion_tokens ?? usage?.output_tokens),
      } });
    },
    write(folder: string, status: string, error?: string) {
      const values = [...secrets].sort((a, b) => b.length - a.length);
      const withheld = this.withheld;
      function line({ name, started, ended, fields: all }: Span, parent: boolean) {
        const fields = withheld ? Object.fromEntries(Object.entries(all).filter(([key]) => !said.has(key))) : all;
        const span = { traceId, spanId: parent ? root : id(), ...parent ? {} : { parentSpanId: root },
          name, kind: name === 'chat' ? 3 : 1, startTimeUnixNano: nanos(started), endTimeUnixNano: nanos(ended),
          attributes: attributes(name, fields, values), status: { code: fields['error.type'] ? 2 : 1 } };
        return JSON.stringify({ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'agens' } }] },
          ...parent && { schemaUrl },
          scopeSpans: [{ scope: { name: 'agens' }, spans: [span] }] });
      }
      const run = line({ name: 'invoke_agent', started, ended: Date.now(), fields: {
        ...about, 'gen_ai.request.model': this.model,
        'agens.status': status, 'error.type': error, 'agens.router_trace': this.routerTrace,
      } }, true);
      const data = gzipSync([run, ...spans.map((span) => line(span, false))].join('\n') + '\n');
      const temp = join(folder, '.' + root + '.tmp');
      // Atomic publication like rename, with no replacement if the host already has a trace of this name.
      const fd = openSync(temp, 'wx', 0o600);
      try {
        try { writeFileSync(fd, data); } finally { closeSync(fd); }
        linkSync(temp, join(folder, `trace-${file}.jsonl.gz`));
      } finally {
        rmSync(temp, { force: true });
      }
    },
  };
}
