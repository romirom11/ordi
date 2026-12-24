/**
 * A lead that never replied, or a deal nobody has touched, with no next step
 * (plan 2026-12-24-003): the owner is offered a follow-up to finish,
 * copy and record as sent, or a day to do it on.
 */
import { dealPath, leadPath } from '@ordi/shared';
import { defineCheck, type SuggestionLocale } from '../check';
import { workCalendar } from '../calendar';
import { channelName, greeting, languageOf, planMessage, refused, salesRecords, unanswered, writeMessage, type MessageFacts } from '../sales';
import { SCORE } from '../scores';
import { days, daysSince, money, say } from '../words';

const DAY_MS = 86_400_000;
const LEAD_DAYS = 5;
const DEAL_DAYS = 10;
/** What was left alone longer ago than this was dropped, not forgotten (R14). */
const MAX_AGE_DAYS = 60;
/** A deal expected to close later than this is quiet on purpose. */
const FAR_CLOSE_DAYS = 30;

interface Facts extends MessageFacts {
  title: string;
  company: string;
  who: string | null;
  firstName: string | null;
  stage: string;
  amount: string | null;
  currency: string | null;
  quietSince: string;
  /** They have written before: the silence is ours as much as theirs. */
  replied: boolean;
  language: SuggestionLocale | null;
}

const DRAFT: Record<'lead' | 'deal', Record<SuggestionLocale, string>> = {
  lead: {
    en: 'I am coming back to my last message. [What is new or useful for them, in one line]\n\nIs this still relevant for you? If now is not the time, tell me when to write again.',
    uk: 'Повертаюся до свого попереднього повідомлення. [Що нового або корисного для них, одним реченням]\n\nЧи це для вас іще актуально? Якщо зараз не на часі, підкажіть, коли краще написати.',
  },
  deal: {
    en: 'I am coming back to our conversation. [What you suggest as the next step, in one line]\n\nIs there anything you still need from us to decide?',
    uk: 'Повертаюся до нашої розмови. [Що ви пропонуєте далі, одним реченням]\n\nЧи потрібно вам ще щось від нас, щоб ухвалити рішення?',
  },
};

export const salesStalled = defineCheck<Facts>({
  kind: 'sales_stalled',
  modules: ['crm'],
  permissions: ['crm.read'],
  label: { en: 'Quiet lead or deal', uk: 'Лід або угода без руху' },
  events: { 'deal.stage_changed': (e) => [e.aggregateId] },
  hint: {
    en: 'A lead has not replied for 5 days, or a deal has had no activity for 10, and no next step is planned.',
    uk: 'Лід не відповідає 5 днів або в угоді нічого не відбувається 10 днів, а наступного кроку не заплановано.',
  },

  async find({ db, now, subjectIds }) {
    const calendar = await workCalendar(db, now);
    const nextDay = calendar.nextWorkingDay(calendar.today);
    return (await salesRecords(db, subjectIds)).flatMap((r) => {
      const quiet = (now.getTime() - r.lastTouch.getTime()) / DAY_MS;
      // Whose owner left, somebody has to hand over first. Whose client waits for an answer, lead_unanswered says so.
      if (r.planned || (r.ownerId && !r.ownerActive) || quiet > MAX_AGE_DAYS || unanswered(r)) return [];
      if (r.kind === 'lead' ? r.state !== 'waiting_reply' || quiet < LEAD_DAYS : quiet < DEAL_DAYS) return [];
      // They said no: the lead is to be closed, not reminded.
      if (r.reply && refused(r.reply.text)) return [];
      if (r.expectedClose && Date.parse(r.expectedClose) - now.getTime() > FAR_CLOSE_DAYS * DAY_MS) return [];
      return [{
        subjectType: r.kind, subjectId: r.id, people: r.people,
        permissions: r.kind === 'lead' ? ['crm.write'] as const : ['deals.read', 'deals.write'] as const,
        facts: {
          kind: r.kind, id: r.id, title: r.title, company: r.company, who: r.contact?.name ?? null, firstName: r.contact?.firstName ?? null,
          channel: r.channel, contactId: r.contact?.id ?? null, assignTo: r.takesOver, nextDay, stage: r.state, amount: r.amount, currency: r.currency,
          quietSince: r.lastTouch.toISOString(), replied: r.reply !== null, language: languageOf(r.reply?.text, r.opener),
        },
        fingerprint: `quiet:${r.mark}`,
        score: r.kind === 'lead' ? SCORE.leadStalled(r.leadScore) : SCORE.dealStalled(r.probability),
      }];
    });
  },

  describe(f, ctx) {
    const href = f.kind === 'lead' ? leadPath(f.id) : dealPath(f.id);
    const language = f.language ?? ctx.locale;
    const quiet = days(daysSince(f.quietSince, ctx), ctx.locale);
    const amount = f.amount && f.currency && Number(f.amount) > 0 ? money(f.amount, f.currency, ctx.locale) : null;
    const silence = f.kind === 'lead' && !f.replied
      ? say(ctx, { en: `no reply for ${quiet}`, uk: `без відповіді ${quiet}` })
      : say(ctx, { en: `nothing for ${quiet}, no next step`, uk: `${quiet} без руху, наступного кроку немає` });
    const facts = f.kind === 'lead' ? [f.company, f.who, channelName(f.channel, ctx), silence] : [f.company, amount, f.stage, silence];
    const subject = say(ctx, { en: `Follow up with ${f.who ?? f.company}`, uk: `Нагадати про себе: ${f.who ?? f.company}` });
    return {
      title: f.kind === 'lead'
        ? say(ctx, { en: `Time to follow up: ${f.title}`, uk: `Час нагадати про себе: ${f.title}` })
        : say(ctx, { en: `The deal has gone quiet: ${f.title}`, uk: `Угода затихла: ${f.title}` }),
      href,
      reasons: [{ text: facts.filter(Boolean).join(' · '), href }],
      actions: [
        writeMessage(f, ctx, {
          id: 'write', label: say(ctx, { en: 'Write', uk: 'Написати' }), subject,
          text: `${greeting(language, f.firstName)}\n\n${DRAFT[f.kind][language]}`,
        }, href),
        planMessage(f, ctx, { label: say(ctx, { en: 'Plan the next step', uk: 'Запланувати' }), subject }, href),
      ],
    };
  },
});
