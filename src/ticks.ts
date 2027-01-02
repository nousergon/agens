import type { Question, State, Tick } from './state.js';

const labels = { ticked: 'Done', hand: 'Hand to the agent' };
const checkbox = new RegExp(String.raw`^[ \t]*[-*+][ \t]+\[([ x])\][ \t]+(${labels.ticked}|${labels.hand}) \\?\(step (\d+)\\?\)[ \t]*$`, 'gim');

/** Takes over each checkbox that this program drew, by its number. One that isn't on the page, or whose copies differ, keeps what was known of it. */
export function look(markdown: string, ticks: readonly Tick[]) {
  const seen = new Map<string, Set<boolean>>();
  for (const [, box, label, number] of markdown.matchAll(checkbox)) {
    const key = number + (label!.toLowerCase() === labels.ticked.toLowerCase() ? 'ticked' : 'hand');
    seen.set(key, (seen.get(key) ?? new Set()).add(box !== ' '));
  }
  for (const tick of ticks) for (const field of ['ticked', 'hand'] as const) {
    const [checked, ...others] = seen.get(tick.number + field) ?? [];
    if (checked !== undefined && !others.length) tick[field] = checked ? tick[field] || 1 : 0;
  }
}

/** So many bytes of steps fit into one follow-up with all that stands around them, as a message may hold 20,000. */
const room = 16_000;
const size = ({ words }: Pick<Question, 'words'>) => Buffer.byteLength(words) + 20;

/** The checkboxes of the step that says these words on this list, and its number. A step that no follow-up can quote whole has none. */
export function box(state: State, list: string, words: string, pages: string[]) {
  if (size({ words }) > room) return;
  const { number, ticked, hand } = state.numberStep(list, words, pages);
  return { number, line: `- [${ticked ? 'x' : ' '}] ${labels.ticked} (step ${number})\n- [${hand ? 'x' : ' '}] ${labels.hand} (step ${number})` };
}

/** The page with every checkbox empty. */
export const unticked = (body: string) => body.replaceAll(checkbox, (line) => line.replace(/\[x\]/i, '[ ]'));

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
const steps = (ticks: readonly Question[]) => ticks.map(({ number, words }) => `\nStep ${number}: ${quote(words)}\n`).join('');

const done = (ticks: readonly Question[]) => `The person ticked ${ticks.length === 1 ? 'this step' : 'these steps'} on the to-do list, quoted as it stood there:
${steps(ticks)}
A tick says "I did this". It is never an approval. Look in the records whether each step is done. Close the issue of a step only if a record `
  + `shows that it is done, with a comment that names the record. If one isn't done, say in one sentence what is missing. If no record can show it, `
  + `say so, and leave its issue open unless your standing instructions say otherwise. The tick is taken off when the step is still on the list `
  + '30 minutes from now.';

export function note(questions: readonly Question[]) {
  const checked = questions.filter(({ hand }) => !hand);
  const handed = questions.filter(({ hand }) => hand);
  return [checked.length && done(checked), handed.length && `The reader could not finish the following work or wants the agent to do it:
${steps(handed)}
A tick is never an approval. Find out why each step failed, have it repaired, and say in one sentence who repairs it.`].filter(Boolean).join('\n\n');
}
