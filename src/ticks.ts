import type { State, Tick } from './state.js';

/** Takes over each checkbox that this program drew, by its number. One that isn't on the page keeps what was known of it. */
export function look(markdown: string, ticks: readonly Tick[]) {
  const byNumber = new Map(ticks.map((tick) => [tick.number, tick]));
  for (const [, box, number] of markdown.matchAll(/^\s*[-*+]\s+\[([ x])\]\s+Done \\?\(step (\d+)\\?\)/gim)) {
    const tick = byNumber.get(Number(number));
    if (tick) tick.ticked = box === ' ' ? 0 : 1;
  }
}

/** The checkbox of the step that says these words on this list, and its number. */
export function box(state: State, list: string, words: string) {
  const { number, ticked } = state.numberStep(list, words);
  return { number, line: `- [${ticked ? 'x' : ' '}] Done (step ${number})` };
}

/** The page with every checkbox empty. */
export const unticked = (body: string) => body.replaceAll('\n- [x] Done (step ', '\n- [ ] Done (step ');
