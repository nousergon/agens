import { expect, it } from 'vitest';
import { cites, uncited } from '../src/cite.js';

it('uncited_edge_input', () => {
  expect(uncited('', true)).toBe(false);
  expect(uncited('Released 2026-12-29', true)).toBe(true);
  expect(uncited('See https://example.com', true)).toBe(true);
  expect(uncited('See http://example.com', true)).toBe(true);
});

it.each([...'¹²³⁴⁵⁶⁷⁸⁹⁰'])('does not send a reply citing footnote %s back', (marker) => {
  expect(uncited(`There were 12 merged.${marker}`, true)).toBe(false);
});

it('recognizes a Sources line but not Sources in the middle of a line', () => {
  expect(uncited('There were 12 merged.\nSources: search', true)).toBe(false);
  expect(uncited('There were 12 merged. Sources: search', true)).toBe(true);
});

it.each([
  "I don't know", 'I do not know', "I couldn't", 'I could not', "I can't", 'I cannot', 'not able to',
])('does not send an admission of uncertainty (%s) back even with a number', (phrase) => {
  expect(uncited(`${phrase.toUpperCase()} read issue 12.`, true)).toBe(false);
});

it('cites: a footnote marker or a Sources line, and nothing else', () => {
  expect(cites('')).toBe(false);
  expect(cites('12 merged.²')).toBe(true);
  expect(cites('12 merged.\nSources: search')).toBe(true);
  expect(cites('12 merged. Sources: search')).toBe(false);
});
