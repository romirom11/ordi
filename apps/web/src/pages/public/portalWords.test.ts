import { describe, expect, it } from 'vitest';
import type { ClientPageProject } from '@ordi/shared';
import { WORDS, fill, formats, projectSentence } from './portalWords';

const year = new Date().getFullYear();
type Status = NonNullable<ClientPageProject['status']>;
const status = (over: Partial<Status> = {}): Status => ({
  state: 'active', startsOn: null, stages: { done: 3, total: 5 }, next: { name: 'Design', by: { day: `${year}-01-14`, past: false } },
  finish: { day: `${year}-03-01`, past: false }, note: null, ...over,
});
const say = (s: Status, locale: 'en' | 'uk') => projectSentence(s, (k) => WORDS[locale][k]!, locale, formats(locale));

describe('the sentence about a project', () => {
  it('is made of the facts, in the client\'s language', () => {
    expect(say(status(), 'en')).toBe('In progress. 3 of 5 stages are done. Next: Design, by 14 January. Planned finish: 1 March.');
    expect(say(status(), 'uk')).toBe('У роботі. Готово 3 з 5 етапів. Далі етап «Design», до 14 січня. Плануємо завершити 1 березня.');
  });

  it('does not promise a day that is over, and says nothing of what it does not know', () => {
    const late = status({ next: { name: 'Design', by: { day: `${year}-01-14`, past: true } }, finish: { day: `${year}-03-01`, past: true } });
    expect(say(late, 'en')).toBe('In progress. 3 of 5 stages are done. Next: Design, planned for 14 January. The planned finish was 1 March.');
    expect(say(status({ stages: { done: 0, total: 5 }, next: { name: 'Design', by: null }, finish: null }), 'en')).toBe('In progress. Next: Design.');
    expect(say(status({ stages: null, next: null, finish: null }), 'uk')).toBe('У роботі.');
  });

  it('ends a sentence with one full stop when the date carries a year', () => {
    const next = status({ next: null, finish: { day: `${year + 1}-03-01`, past: false } });
    expect(say(next, 'uk')).toBe(`У роботі. Готово 3 з 5 етапів. Плануємо завершити 1 березня ${year + 1}.`);
  });

  it('puts a name in quotes after a noun, never bare after a preposition', () => {
    const uk = WORDS.uk!;
    expect(fill(uk['portal.question']!, { company: 'Студія' })).toBe('Запитання від компанії «Студія»');
    expect(fill(uk['portal.changeTo']!, { project: 'Сайт клініки', number: 'CO-1' })).toBe('Зміна до проєкту «Сайт клініки», CO-1');
    for (const [key, text] of Object.entries(uk)) if (/\{(name|project|company)\}/.test(text)) expect(text, key).toMatch(/[а-яєіїґ] «\{(name|project|company)\}»/);
  });

  it('counts right', () => {
    const only = (done: number, total: number) => status({ state: 'finished', stages: { done, total }, next: null, finish: null });
    expect([say(only(1, 5), 'en'), say(only(5, 5), 'en'), say(only(5, 5), 'uk'), say(only(1, 1), 'uk')]).toEqual([
      'Finished. 1 of 5 stages is done.', 'Finished. All stages are done.', 'Завершено. Усі етапи готові.', 'Завершено. Готово 1 з 1 етапу.',
    ]);
    expect([1, 3, 5, 21].map(formats('uk').posts)).toEqual(['1 допис', '3 дописи', '5 дописів', '21 допис']);
  });
});
