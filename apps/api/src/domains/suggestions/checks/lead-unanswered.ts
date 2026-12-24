/**
 * A lead wrote back and nobody answered (plan 2026-12-24-003, AE4): its owner
 * is offered an answer to finish, copy and record as sent, or a day to do it
 * on. A lead that became a deal is answered on the deal.
 */
import { dealPath, leadPath } from '@ordi/shared';
import { defineCheck, type SuggestionLocale } from '../check';
import { workCalendar } from '../calendar';
import { channelName, greeting, languageOf, planMessage, salesRecords, unanswered, writeMessage, type MessageFacts } from '../sales';
import { SCORE } from '../scores';
import { ago, clip, quote, say } from '../words';

/** Two of the workspace's working days: a weekend is not a silence. */
const WAIT_DAYS = 2;
/** What was left alone longer ago than this is over (R14). */
const MAX_AGE_DAYS = 60;

interface Facts extends MessageFacts {
  title: string;
  company: string;
  who: string | null;
  firstName: string | null;
  repliedAt: string;
  said: string;
  language: SuggestionLocale | null;
}

const DRAFT: Record<SuggestionLocale, string> = {
  en: 'Thank you for getting back to me, and sorry for the wait. [Your answer in a line or two]\n\nIf it is easier to talk, tell me when a short call would suit you.',
  uk: 'Дякую за відповідь і перепрошую за паузу. [Ваша відповідь одним-двома реченнями]\n\nЯкщо зручніше поговорити, напишіть, коли вам підійде короткий дзвінок.',
};

export const leadUnanswered = defineCheck<Facts>({
  kind: 'lead_unanswered',
  modules: ['crm'],
  permissions: ['crm.read'],
  label: { en: 'Client without an answer', uk: 'Клієнт без відповіді' },
  events: { 'deal.stage_changed': (e) => [e.aggregateId] },
  hint: {
    en: 'A lead or a deal wrote back, and nobody did or planned anything for 2 working days.',
    uk: 'Лід або угода відповіли, а за 2 робочі дні ніхто нічого не зробив і не запланував.',
  },

  async find({ db, now, subjectIds }) {
    const calendar = await workCalendar(db, now);
    const records = await salesRecords(db, subjectIds);
    return records.flatMap((r) => {
      const open = unanswered(r);
      if (!open || !calendar.waited(open.waitsSince, WAIT_DAYS) || now.getTime() - open.reply.at.getTime() > MAX_AGE_DAYS * 86_400_000) return [];
      return [{
        subjectType: r.kind, subjectId: r.id, people: r.people,
        permissions: r.kind === 'lead' ? ['crm.write'] as const : ['deals.read', 'deals.write'] as const,
        facts: {
          kind: r.kind, id: r.id, title: r.title, company: r.company, who: r.contact?.name ?? null, firstName: r.contact?.firstName ?? null,
          channel: open.reply.channel, contactId: r.contact?.id ?? null, assignTo: r.takesOver, nextDay: calendar.nextWorkingDay(calendar.today), repliedAt: open.reply.at.toISOString(),
          said: clip(open.reply.text, 160), language: languageOf(open.reply.text),
        },
        // They wrote again: news. Anything else about the lead is not.
        fingerprint: `reply:${open.reply.id}`,
        score: SCORE.unanswered(r.kind, calendar.workingDaysSince(open.waitsSince)),
      }];
    });
  },

  describe(f, ctx) {
    const who = f.who ?? f.company;
    const href = f.kind === 'lead' ? leadPath(f.id) : dealPath(f.id);
    const language = f.language ?? ctx.locale;
    return {
      title: say(ctx, { en: `${who} is waiting for your answer`, uk: `${who} чекає на вашу відповідь` }),
      href,
      reasons: [
        { text: [f.who ? f.company : null, f.title, channelName(f.channel, ctx), say(ctx, { en: `wrote ${ago(f.repliedAt, ctx)}`, uk: `написали ${ago(f.repliedAt, ctx)}` })].filter(Boolean).join(' · '), href },
        { text: quote(f.said, ctx.locale) },
      ],
      actions: [
        writeMessage(f, ctx, {
          id: 'answer', label: say(ctx, { en: 'Answer', uk: 'Відповісти' }),
          subject: say(ctx, { en: `Answer to ${who}`, uk: `Відповідь: ${who}` }),
          text: `${greeting(language, f.firstName)}\n\n${DRAFT[language]}`,
        }, href),
        planMessage(f, ctx, {
          label: say(ctx, { en: 'Plan it', uk: 'Запланувати' }),
          subject: say(ctx, { en: `Answer ${who}`, uk: `Відповісти: ${who}` }), context: quote(f.said, ctx.locale),
        }, href),
      ],
    };
  },
});
