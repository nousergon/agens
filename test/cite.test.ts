import { expect, it } from 'vitest';
import { cites, uncited } from '../src/cite.js';

it('uncited_edge_input', () => {
  expect(uncited('', true)).toBe(false);
  expect(uncited('Released 2026-12-29', true)).toBe(true);
  expect(uncited('See https://example.com', true)).toBe(true);
  expect(uncited('See http://example.com', true)).toBe(true);
});

it('link_in_text_counted_as_missing', () => {
  expect(cites('The [search results](https://example.com/search) show 12 merged.')).toBe(true);
  expect(cites('[Search](http://example.com)')).toBe(true);
  expect(cites('12 merged.¹')).toBe(false);
  expect(cites('12 merged.\nSources: search')).toBe(false);
  expect(cites('See https://example.com')).toBe(false);
  expect(cites('')).toBe(false);
});

it.each([
  "I don't know", 'I do not know', "I couldn't", 'I could not', "I can't", 'I cannot', 'not able to',
])('does not send an admission of uncertainty (%s) back even with a number', (phrase) => {
  expect(uncited(`${phrase.toUpperCase()} read issue 12.`, true)).toBe(false);
});
