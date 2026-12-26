import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Toolbox } from './bash.js';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { catalog, router } from './router.js';
import { log } from './runtime.js';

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
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), question: z.string().trim().min(1), check,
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

type Row = { model: string; id: string; pass: boolean; steps: number | null; seconds: number; error: string | null };
type Summary = { model: string; asked: number; passed: number; errors: number; seconds: number };

// A count in thousandths, so a sum of already rounded rows carries no floating point tail.
const thousandths = (value: number) => Math.round(value * 1000) / 1000;

// Each question goes through the same router and bash loop as a Slack reply, one model at a time with no
// fallbacks, so a row shows what that model did. Nothing is sent to Slack and no state is written.
export async function evaluate(config: Config, role: string, toolbox: Toolbox | undefined, questionsPath: string,
                               resultsPath: string, only?: readonly string[]) {
  const parsed = questions.safeParse(readJson(questionsPath));
  if (!parsed.success) throw new FixedError('invalid_questions');
  const models = only ?? await catalog(config).refresh(AbortSignal.timeout(30_000));
  const results: Row[] = [];
  const summary: Summary[] = [];
  for (const model of models) {
    const answer = router({ ...config, model_picker: undefined, router: { ...config.router, models: [model] } }, role,
      undefined, undefined, toolbox);
    const rows: Row[] = [];
    for (const { id, question, check: expected } of parsed.data) {
      const started = performance.now();
      const row: Row = { model, id, pass: false, steps: null, seconds: 0, error: null };
      try {
        const { reply, steps } = await answer([{ role: 'user', content: question }],
          AbortSignal.timeout(QUESTION_SECONDS * 1000), `eval:${id}`);
        row.pass = reply !== null && passes(expected, reply);
        row.steps = steps ?? null;
      } catch (error) {
        row.error = failure(error).error;
      }
      row.seconds = Math.round(performance.now() - started) / 1000;
      rows.push(row);
    }
    results.push(...rows);
    summary.push({ model, asked: rows.length, passed: rows.filter(({ pass }) => pass).length,
      errors: rows.filter(({ error }) => error !== null).length,
      seconds: thousandths(rows.reduce((total, { seconds }) => total + seconds, 0)) });
  }
  writeFileSync(resultsPath,
    JSON.stringify({ models, questions: parsed.data.map(({ id }) => id), results, summary }) + '\n', { mode: 0o600 });
  // One line per model once the table is written, with the counts only: never a question, reply or expectation.
  for (const { model, asked, passed, errors, seconds } of summary) {
    log.info({ event: 'eval_model_finished', model, asked, passed, errors, seconds });
  }
}
