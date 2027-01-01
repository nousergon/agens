import type { Question, State, Tick } from './state.js';

/** Takes over each checkbox that this program drew, by its number. One that isn't on the page, or whose copies differ, keeps what was known of it. */
export function look(markdown: string, ticks: readonly Tick[]) {
  const seen = new Map<number, Set<boolean>>();
  for (const [, box, number] of markdown.matchAll(/^\s*[-*+]\s+\[([ x])\]\s+Done \\?\(step (\d+)\\?\)/gim)) {
    seen.set(Number(number), (seen.get(Number(number)) ?? new Set()).add(box !== ' '));
  }
  for (const tick of ticks) {
    const [checked, ...others] = seen.get(tick.number) ?? [];
    if (checked !== undefined && !others.length) tick.ticked = checked ? tick.ticked || 1 : 0;
  }
}

/** So many bytes of steps fit into one follow-up with all that stands around them, as a message may hold 20,000. */
const room = 16_000;
const size = ({ words }: Pick<Question, 'words'>) => Buffer.byteLength(words) + 20;

/** The checkbox of the step that says these words on this list, and its number. A step that no follow-up can quote whole has none. */
export function box(state: State, list: string, words: string, parts?: { changes: string[]; now: number }) {
  if (size({ words }) > room) return;
  const step = state.numberStep(list, words);
  // A step of several changes gets shorter as they land after its tick. What is left of it was ticked too, and its question is asked already.
  const whole = !step.ticked && parts && state.ticks().find((tick) => {
    const before = tick.words.split('\n').filter((line) => line.startsWith('- '));
    return tick.list === list && tick.ticked && before.length > parts.changes.length && parts.changes.every((change) => before.includes(change));
  });
  if (whole) {
    step.ticked = whole.ticked === 1 ? parts.now : whole.ticked;
    state.saveTicks(list, [step]);
  }
  const { number, ticked } = step;
  return { number, line: `- [${ticked ? 'x' : ' '}] Done (step ${number})` };
}

/** The page with every checkbox empty. */
export const unticked = (body: string) => body.replaceAll('\n- [x] Done (step ', '\n- [ ] Done (step ');

/** Those questions that one follow-up can quote whole. The others wait for the next pass. One that an earlier release drew too long comes alone. */
export function fitting(questions: readonly Question[]) {
  let left = room;
  return questions.filter((question) => {
    if (left < room && size(question) > left) return false;
    left -= size(question);
    return true;
  });
}

const quote = (words: string) => size({ words }) <= room ? words
  : `${Buffer.from(words).subarray(0, room - 20).toString()}\n[Cut here, as it is too long. Ask the person which version of this step they did.]`;

/** What the agent is asked to do about ticks. Only the operator's file and settings speak here, never the canvas, which others can edit. */
export const note = (ticks: readonly Question[]) => `The person ticked ${ticks.length === 1 ? 'this step' : 'these steps'} on the to-do list, quoted as it stood there:
${ticks.map(({ number, words }) => `\nStep ${number}: ${quote(words)}\n`).join('')}
A tick says "I did this". It is never an approval. Look in the records whether each step is done. Close the issue of a step only if a record `
  + `shows that it is done, with a comment that names the record. If one isn't done, say in one sentence what is missing. If no record can show it, `
  + `say so, and leave its issue open unless your standing instructions say otherwise. The tick is taken off when the step is still on the list `
  + '30 minutes from now.';
