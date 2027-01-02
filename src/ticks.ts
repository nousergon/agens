import type { Question, State, Tick } from './state.js';

const labels = { ticked: 'Done', handed: 'Hand to the agent' };
const boxes = Object.keys(labels) as (keyof typeof labels)[];

/** A checkbox that isn't on the page, or whose copies differ, keeps what was known of it. */
export function look(markdown: string, ticks: readonly Tick[]) {
  for (const key of boxes) {
    const seen = new Map<number, Set<boolean>>();
    const pattern = new RegExp(String.raw`^[ \t]*[-*+][ \t]+\[([ x])\][ \t]+${labels[key]} \\?\(step ([1-9]\d*)\\?\)[ \t]*$`, 'gim');
    for (const [, box, number] of markdown.matchAll(pattern)) {
      seen.set(Number(number), (seen.get(Number(number)) ?? new Set()).add(box !== ' '));
    }
    for (const tick of ticks) {
      const [checked, ...others] = seen.get(tick.number) ?? [];
      if (checked !== undefined && !others.length) tick[key] = checked ? tick[key] || 1 : 0;
    }
  }
}

/** So many bytes of steps fit into one follow-up with all that stands around them, as a message may hold 20,000. */
const room = 16_000;
const size = ({ words }: Pick<Question, 'words'>) => Buffer.byteLength(words) + 20;

/** The checkboxes of the step that says these words on this list, and its number. A step that no follow-up can quote whole has none. */
export function box(state: State, list: string, words: string) {
  if (size({ words }) > room) return;
  const tick = state.numberStep(list, words);
  const line = boxes.map((key) => `- [${tick[key] ? 'x' : ' '}] ${labels[key]} (step ${tick.number})`).join('\n');
  return { number: tick.number, line };
}

/** The page with every checkbox empty. */
export function unticked(body: string) {
  for (const label of Object.values(labels)) body = body.replaceAll(`\n- [x] ${label} (step `, `\n- [ ] ${label} (step `);
  return body;
}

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
const steps = (ticks: readonly Question[]) => `The person ticked ${ticks.length === 1 ? 'this step' : 'these steps'} on the to-do list, quoted as it stood there:
${ticks.map(({ number, words }) => `\nStep ${number}: ${quote(words)}\n`).join('')}
`;

const done = `A tick says "I did this". It is never an approval. Look in the records whether each step is done. Close the issue of a step only if a record `
  + `shows that it is done, with a comment that names the record. If one isn't done, say in one sentence what is missing. If no record can show it, `
  + `say so, and leave its issue open unless your standing instructions say otherwise. The tick is taken off when the step is still on the list `
  + '30 minutes from now.';

export function note(ticks: readonly Question[]) {
  const checked = ticks.filter(({ handed }) => !handed);
  const handed = ticks.filter(({ handed }) => handed);
  return [
    checked.length && steps(checked) + done,
    handed.length && `${labels.handed}\n` + steps(handed) + 'The person wants you to take over the unfinished work. '
      + 'For each step in this group, find out why it failed, '
      + 'have it repaired, and say in one sentence who will repair it. The tick approves nothing.',
  ].filter(Boolean).join('\n\n');
}
