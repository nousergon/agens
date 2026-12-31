import { expect, it } from 'vitest';
import { slackPost } from '../src/events.js';

it('markdown_link_shown_raw: named links at both ends keep balanced parentheses in the address', () => {
  const post = slackPost('C', '[the change](https://example.com/1) and [details](http://example.com/a(b(c)))', '1');
  expect(post).toMatchObject({ thread_ts: '1', mrkdwn: false, parse: 'none',
    text: 'the change (https://example.com/1) and details (http://example.com/a(b(c)))' });
  expect(post).toHaveProperty('blocks', [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
    { type: 'link', text: 'the change', url: 'https://example.com/1' },
    { type: 'text', text: ' and ' },
    { type: 'link', text: 'details', url: 'http://example.com/a(b(c))' },
  ] }] }]);
});

it('reply_notifies_a_channel: mentions, formatting and non-web links stay literal beside a bare URL', () => {
  const literal = '<!channel> <@U123> *bold*\n[words](javascript:x)\n\n';
  const url = 'https://example.com/a(b)?x=1&y=2';
  const post = slackPost('C', literal + url + '.');
  expect(post.text).toBe('&lt;!channel&gt; &lt;@U123&gt; *bold*\n[words](javascript:x)\n\nhttps://example.com/a(b)?x=1&amp;y=2.');
  expect(post).toHaveProperty('blocks.0.elements.0.elements', [
    { type: 'text', text: literal }, { type: 'link', url }, { type: 'text', text: '.' },
  ]);
});

it('blocks_refused_by_size: long or link-heavy replies keep the original escaped text', () => {
  for (const reply of ['x'.repeat(3000) + '[a](https://example.com)', 'https://example.com '.repeat(51)]) {
    const post = slackPost('C', '<' + reply);
    expect(post).not.toHaveProperty('blocks');
    expect(post.text).toBe('&lt;' + reply);
  }
});

it('a reply without a valid web link stays plain', () => {
  expect(slackPost('C', '[words](javascript:x) [bad](https://)')).not.toHaveProperty('blocks');
});

it('a bold result shows its asterisks: bold and links share a section', () => {
  const post = slackPost('C', '**Done.** See [the page](https://example.com/a).');
  expect(post.text).toBe('Done. See the page (https://example.com/a).');
  expect(post).toHaveProperty('blocks.0.elements.0.elements', [
    { type: 'text', text: 'Done.', style: { bold: true } },
    { type: 'text', text: ' See ' },
    { type: 'link', text: 'the page', url: 'https://example.com/a' },
    { type: 'text', text: '.' },
  ]);
});

it('links lose bold inside a result: both named and bare links inherit the style', () => {
  const post = slackPost('C', '**See [one](https://example.com/a) and https://example.com/b**');
  const style = { bold: true };
  expect(post).toHaveProperty('blocks.0.elements.0.elements', [
    { type: 'text', text: 'See ', style },
    { type: 'link', text: 'one', url: 'https://example.com/a', style },
    { type: 'text', text: ' and ', style },
    { type: 'link', url: 'https://example.com/b', style },
  ]);
});

it('a multiplication becomes bold: spaced, empty, unmatched and multiline pairs stay literal', () => {
  for (const reply of ['2 ** 3 ** 4', 'a**', '****', '** a**', '**a **', '**a\nb**', '`**code**`', '```\n**code**\n```']) {
    const post = slackPost('C', reply);
    expect(post).not.toHaveProperty('blocks');
    expect(post.text).toBe(reply);
  }
});

it('a reply notifies the whole channel: bold alone gets blocks with literal mentions', () => {
  const post = slackPost('C', '**<!channel>**');
  expect(post).toMatchObject({ text: '&lt;!channel&gt;', mrkdwn: false, parse: 'none' });
  expect(post).toHaveProperty('blocks.0.elements.0.elements', [
    { type: 'text', text: '<!channel>', style: { bold: true } },
  ]);
});

it('a long reply shows asterisks: both limits strip only valid bold markers', () => {
  for (const [count, padding] of [[1, 'x'.repeat(3000)], [51, '']] as const) {
    const post = slackPost('C', '**a** '.repeat(count) + padding + '`**b**`');
    expect(post).not.toHaveProperty('blocks');
    expect(post.text).toBe('a '.repeat(count) + padding + '`**b**`');
  }
});

it('backticks hide later bold words: only the code stays literal', () => {
  const code = '`**https://example.com**`';
  const post = slackPost('C', code + '\n**Next**');
  expect(post.text).toBe(code + '\nNext');
  expect(post).toHaveProperty('blocks.0.elements.0.elements', [
    { type: 'text', text: code },
    { type: 'text', text: '\n' },
    { type: 'text', text: 'Next', style: { bold: true } },
  ]);
});

it('bold drops at the limit: 100 elements and 3000 characters still fit', () => {
  expect(slackPost('C', '**a** '.repeat(50).padEnd(3000))).toHaveProperty('blocks.0.elements.0.elements.length', 100);
});
