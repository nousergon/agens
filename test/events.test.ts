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
