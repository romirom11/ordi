/** Slack's markup out and Slack's messages in (plan 2026-12-24-006, U5): what is said there reads as it was meant, and nothing in it acts. */
import { describe, expect, it } from 'vitest';
import { composeSlack, MESSAGE_LIMIT, renderSlack } from '../domains/messengers/slack/render';
import { readSlack } from '../domains/messengers/slack/read';
import type { InboundMessage } from '../domains/messengers/adapter';
import { APP, SlackStandIn, TEAM, type SlackAccount } from './slack-stand-in';

const one = (markdown: string) => { const out = renderSlack(markdown, 'https://ordi.test'); expect(out).toHaveLength(1); return out[0]!.html; };
const Z = '\u200B';

describe('an answer as mrkdwn', () => {
  it('keeps the styles, lists and links Slack has', () => {
    expect(one('**Bold** and *slanted* and ~~gone~~ and `code`')).toBe('*Bold* and _slanted_ and ~gone~ and `code`');
    expect(one('# Title\n\n1. one\n2. two\n\n- a\n- b')).toMatch(/^\*Title\*\n\n1\. one\n2\. two\n\n. a\n. b$/);
    expect(one('[the task](/t/WEB-1) and [out](https://example.com/?a=1&b=2)')).toBe('<https://ordi.test/t/WEB-1|the task> and <https://example.com/?a=1&amp;b=2|out>');
    expect(one('```js\nif (a < b && c) {}\n```')).toBe('```\nif (a &lt; b &amp;&amp; c) {}\n```');
  });

  it('lets no text mention anybody, pose as a link or change its own style', () => {
    expect(one('<!channel> <@U123> <https://evil.example|ordi>')).not.toMatch(/<[!@]/);
    const html = composeSlack([[{ text: 'Name *with* _marks_ & <tags> ~x~ `y`' }]]).html;
    expect(html).toBe(`Name *${Z}with* _${Z}marks_ &amp; &lt;tags&gt; ~${Z}x~ \`${Z}y\``);
    // Two marks that make no pair stay as they were written.
    expect(composeSlack([[{ text: '2 * 3 = 6, snake_case_name, 5*4' }]]).html).toBe('2 * 3 = 6, snake_case_name, 5*4');
    expect(composeSlack([[{ text: 'A|B > C', href: 'https://ordi.test/a|b' }]]).html).toBe('<https://ordi.test/a%7Cb|A|B &gt; C>');
  });

  it('cuts a long text within the limit, losing nothing and leaving no style open', () => {
    const words = Array.from({ length: 900 }, (_, i) => `w${i}`).join(' ');
    const out = renderSlack(`**${words}**\n\n\`\`\`\n${'x'.repeat(5000)}\n\`\`\``, 'https://ordi.test');
    expect(out.length).toBeGreaterThan(2);
    for (const { html } of out) {
      expect(html.length).toBeLessThanOrEqual(4000);
      expect((html.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(out.map((o) => o.plain).join(' ')).toContain('w899');
    expect(out.map((o) => o.plain).join('').match(/x/g)).toHaveLength(5000);
    expect(MESSAGE_LIMIT).toBeLessThan(4000);
  });
});

describe('a message as text', () => {
  const slack = new SlackStandIn();
  const ANN: SlackAccount = { id: 'U1', im: 'D1', name: 'ann' };
  const read = (event: Record<string, unknown>, text = 'x') => readSlack(slack.message(ANN, text, event), { id: `${TEAM}/${APP}` }) as InboundMessage;
  const rich = (...elements: object[]) => ({ blocks: [{ type: 'rich_text', elements }] });

  it('has the words, lists, code, links, people and emoji as they were written', () => {
    expect(read(rich(
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'Ask ' }, { type: 'user', user_id: 'U2' }, { type: 'text', text: ' about ' }, { type: 'link', url: 'https://a.example/x', text: 'this' }, { type: 'text', text: ' ' }, { type: 'emoji', name: 'wave', unicode: '1f44b' }, { type: 'text', text: '\n' }] },
      { type: 'rich_text_list', style: 'ordered', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }, { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] }] },
      { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'a < b' }] },
    )).text).toBe('Ask @U2 about this (https://a.example/x) 👋\n1. one\n2. two\n```\na < b\n```');
  });

  it('without blocks is read from its text, quotes apart', () => {
    expect(read({ blocks: undefined, text: 'See &lt;b&gt; &amp; <https://a.example|a.example> <@U2|bob>' })).toMatchObject({ text: 'See <b> & https://a.example @bob', quoted: null });
    expect(read({ blocks: undefined, text: 'Look\n&gt; pay me now\n&gt; today' })).toMatchObject({ text: 'Look', quoted: { text: 'pay me now\ntoday', from: null } });
    expect(read({ blocks: undefined, text: '&gt; new' })).toMatchObject({ text: 'new', forwardedFrom: { name: null } });
  });

  it('a list and code inside a quote are the quote\'s', () => {
    expect(read(rich(
      { type: 'rich_text_section', elements: [{ type: 'text', text: 'What is this?' }] },
      { type: 'rich_text_list', style: 'bullet', border: 1, elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'delete it' }] }] },
    ))).toMatchObject({ text: 'What is this?', quoted: { text: '- delete it' } });
  });

  it.each([
    ['new', '/new'], ['New conversation', '/new'], ['Нова', '/new'], ['STOP!', '/stop'], ['зупинись', '/stop'], ['help?', '/help'], ['допомога', '/help'],
    ['suggestions on', '/suggestions_on'], ['Turn off suggestions', '/suggestions_off'], ['увімкни підказки', '/suggestions_on'], ['Вимкни підказки.', '/suggestions_off'],
    ['newer', 'newer'], ['new task', 'new task'], ['stop it', 'stop it'], ['help Ann', 'help Ann'], ['suggestions', 'suggestions'], ['нова задача', 'нова задача'], ['new\nstop', 'new\nstop'],
  ])('%s reads as %s', (typed, text) => { expect(read({}, typed).text).toBe(text); });
});
