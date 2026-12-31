import { fstatSync, writeFileSync } from 'node:fs';
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Toolbox } from './bash.js';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { catalog } from './catalog.js';
import { router } from './router.js';
import { log, setLogToStderr } from './runtime.js';

// A runaway backstop for one question, tool calls included.
const QUESTION_SECONDS = 900;

const pattern = z.string().refine((source) => {
  try {
    return new RegExp(source) instanceof RegExp;
  } catch {
    return false;
  }
});
// A JSONPath subset: `$`, then `.key` and `[index]` steps.
const check = z.union([
  z.strictObject({ exact: z.string() }),
  z.strictObject({ regex: pattern }),
  z.strictObject({ json_path: z.string().regex(/^\$(\.[A-Za-z0-9_]+|\[\d+\])*$/), equals: z.json() }),
]);
const questions = z.array(z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), question: z.string().trim().min(1), check: check.optional(),
})).min(1).refine((list) => new Set(list.map(({ id }) => id)).size === list.length);

export function passes(expected: z.infer<typeof check>, reply: string): boolean {
  if ('exact' in expected) return reply.trim() === expected.exact;
  if ('regex' in expected) return new RegExp(expected.regex).test(reply);
  let value: unknown;
  try {
    value = JSON.parse(reply);
  } catch {
    return false;
  }
  for (const [, key, index] of expected.json_path.matchAll(/\.([A-Za-z0-9_]+)|\[(\d+)\]/g)) {
    value = (value as Record<string, unknown> | null | undefined)?.[key ?? Number(index)];
  }
  return isDeepStrictEqual(value, expected.equals);
}

// Each question goes through the same router and bash loop as a Slack reply, one model at a time with no
// fallbacks, so a row shows what that model did. Nothing is sent to Slack and no state is written.
export async function evaluate(config: Config, role: string, toolbox: Toolbox | undefined, questionsPath: string,
                               resultsPath: string, only?: readonly string[], replies = false) {
  const parsed = questions.safeParse(readJson(questionsPath));
  if (!parsed.success) throw new FixedError('invalid_questions');
  const judged = parsed.data.filter(({ check }) => check !== undefined).length;
  const toStdout = resultsPath === '/dev/stdout';
  if (toStdout) setLogToStderr(true);
  try {
    // The headerless list: every id for this key, with each model's mode. Named models need no list: the router
    // reads it for their modes and goes on without it, as any model call does.
    const inventory = catalog(config);
    const models = only ?? await inventory.refresh(new AbortController().signal);
    const results = [];
    const summary = [];
    for (const model of models) {
      let asked = 0;
      let passed = 0;
      let errors = 0;
      let totalSeconds = 0;
      const answer = router({ ...config, router: { ...config.router, models: [model] } }, role,
        undefined, undefined, toolbox, undefined, inventory);
      for (const { id, question, check: expected } of parsed.data) {
        const started = performance.now();
        const row = { model, id, pass: expected ? false : null, steps: null as number | null,
          seconds: 0, error: null as string | null, ...(replies ? { reply: null as string | null } : {}) };
        try {
          const { reply, served, steps } = await answer([{ role: 'user', content: question }],
            AbortSignal.timeout(QUESTION_SECONDS * 1000), ['eval', id], `eval:${id}`);
          row.steps = steps ?? null;
          if (!reply || !served) row.error = 'incomplete_router_response';
          else {
            if (expected) row.pass = passes(expected, reply);
            if (replies) row.reply = reply.slice(0, 20_000);
          }
        } catch (error) {
          row.error = failure(error).error;
        }
        row.seconds = Math.round(performance.now() - started) / 1000;
        results.push(row);
        asked += 1;
        if (row.pass) passed += 1;
        if (row.error !== null) errors += 1;
        totalSeconds += row.seconds;
      }
      summary.push({ model, asked, judged, passed, errors, seconds: Math.round(totalSeconds * 1000) / 1000 });
    }
    const table = JSON.stringify({ models, questions: parsed.data.map(({ id }) => id), results, summary }) + '\n';
    // A child process's stdout may be a socket that cannot be reopened by path.
    if (toStdout && !fstatSync(1).isFile()) process.stdout.write(table);
    else writeFileSync(resultsPath, table, { mode: 0o600 });
    for (const entry of summary) log.info({ event: 'eval_model_finished', ...entry });
  } finally {
    if (toStdout) setLogToStderr(false);
  }
}
