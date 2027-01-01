import type { State, Tick } from './state.js';

/** Takes over each checkbox that this program drew, by its number. One that isn't on the page keeps what was known of it. */
export function look(markdown: string, ticks: readonly Tick[]) {
  const byNumber = new Map(ticks.map((tick) => [tick.number, tick]));
  for (const [, box, number] of markdown.matchAll(/^\s*[-*+]\s+\[([ x])\]\s+Done \\?\(step (\d+)\\?\)/gim)) {
    const tick = byNumber.get(Number(number));
    if (tick) Object.assign(tick, box === ' ' ? { ticked: 0, asked: null } : { ticked: 1 });
  }
}

/** So many bytes of steps fit into one follow-up with all that stands around them, as a message may hold 20,000. */
const room = 16_000;
const size = ({ words }: Pick<Tick, 'words'>) => Buffer.byteLength(words) + 20;

/** The checkbox of the step that says these words on this list, and its number. A step that no follow-up can quote whole has none. */
export function box(state: State, list: string, words: string) {
  if (size({ words }) > room) return;
  const { number, ticked } = state.numberStep(list, words);
  return { number, line: `- [${ticked ? 'x' : ' '}] Done (step ${number})` };
}

/** The page with every checkbox empty. */
export const unticked = (body: string) => body.replaceAll('\n- [x] Done (step ', '\n- [ ] Done (step ');

/** Those of the new ticks that one follow-up can quote whole. The others stay new until the next pass. */
export function fitting(ticks: readonly Tick[]) {
  let left = room;
  return ticks.filter((tick) => {
    if (size(tick) > left) return false;
    left -= size(tick);
    return true;
  });
}

/** What the agent is asked to do about ticks. Only the operator's file and settings speak here, never the canvas, which others can edit. */
export const question = (ticks: readonly Tick[]) => `The person ticked ${ticks.length === 1 ? 'this step' : 'these steps'} on the to-do list, quoted as it stood there:
${ticks.map(({ number, words }) => `\nStep ${number}: ${words}\n`).join('')}
A tick says "I did this". It is never an approval. Look in the records whether each step is done. Close the issue of a step only if a record `
  + `shows that it is done, with a comment that names the record. If one isn't done, say in one sentence what is missing. If no record can show it, `
  + `say so, and leave its issue open unless your standing instructions say otherwise. The tick is taken off when the step is still on the list `
  + '30 minutes from now.';
