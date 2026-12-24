/**
 * An invoice is past due, money is still owed on it and nothing is being done
 * about it (plan 2026-12-24-003, U4): the reminder is drafted, and goes out
 * when the person says so.
 *
 * Nothing is suggested while the reminder rules see to it, for a week after
 * any reminder, or when somebody paused the invoice's reminders on purpose.
 * One a person sent that never went out comes back at once, and says why.
 * The letter, what is owed and the send itself are finance/payment-reminder.ts;
 * which letters went out, finance/reminder-letters.ts.
 */
import { sql } from '@ordi/db';
import { companyPath, invoicePath, type Permission } from '@ordi/shared';
import { emailConfigured } from '../../../lib/email';
import { loadBranding } from '../../../lib/email-templates';
import { letterRev, reminderLetter, type ReminderLetter } from '../../finance/payment-reminder';
import { isByHand, isUnderway, OPEN_INVOICE_STATUSES, owedAmount, QUIET_DAYS, type HeldBack } from '../../finance/reminder-letters';
import { defineCheck, type Bilingual, type DescribeContext } from '../check';
import { peopleWith } from '../holders';
import { addDays, dayText, daysSince, money, plural, say } from '../words';

/** What its person has to hold, all of it. */
const PERMISSIONS: readonly Permission[] = ['finance.read', 'finance.send'];
/** A payment a day or two late is on its way. */
const MIN_DAYS_LATE = 3;
/** What nobody chased for longer than this was let go on purpose. */
const MAX_DAYS_LATE = 180;
/** How long a client has to answer a reminder, and how far ahead a rule's own reminder is worth waiting for. */
const WAIT_DAYS = 7;

interface Facts {
  invoiceId: string;
  number: string;
  companyId: string;
  company: string;
  currency: string;
  dueDate: string;
  owed: number;
  total: number;
  to: string | null;
  mailConfigured: boolean;
  remindedOn: string | null;
  /** The reminder a person sent since then that did not go out: held back because of `why`, or refused with `error`. */
  failed: { on: string; why: HeldBack | null; error: string } | null;
  letter: ReminderLetter;
  /** Stands for the letter; the send is refused when it would be another one. */
  rev: string;
}

interface Row {
  id: string; number: string; status: string; currency: string; language: string; due_date: string; sent_on: string | null;
  total: string; amount_paid: string; owed: string; created_by: string | null;
  company_id: string; company: string; billing_email: string | null; company_owner_id: string | null; lead_id: string | null;
  public_token: string; last_id: string | null; last_on: string | null; by_hand_on: string | null; done_rules: string[] | null; usual: string | null;
  failed_id: string | null; failed_on: string | null; failed_status: string | null; failed_error: string | null;
}

/** Whether a rule is about to write by itself: one due and not sent yet, or one whose day comes within a week. */
function ruleWrites(row: Row, rules: { id: string; offset_days: number }[], today: string): boolean {
  const days = rules.map((r) => ({ id: r.id, on: addDays(row.due_date, r.offset_days) }));
  const fresh = (r: { id: string }) => !row.done_rules?.includes(r.id);
  if (days.some((r) => r.on > today && r.on <= addDays(today, WAIT_DAYS) && fresh(r))) return true;
  // Only the latest of those whose day has come writes, and not about a day before the invoice went out (runReminders).
  const latest = days.filter((r) => r.on <= today).sort((a, b) => (a.on < b.on ? -1 : 1)).at(-1);
  const byHand = row.by_hand_on;
  return !!latest && fresh(latest) && !(row.sent_on && latest.on <= row.sent_on) && !(byHand && latest.on <= addDays(byHand, QUIET_DAYS));
}

/**
 * Its size is what is owed against the usual invoice in the same currency: no
 * amount is compared across currencies. A usual invoice or more is large, 90
 * to 100, above everything else; less is 62 to 79. Each week adds to it.
 */
function overdueScore(owed: number, usual: number, daysLate: number): number {
  const weeks = Math.min(3, Math.floor(daysLate / 7));
  const share = usual > 0 ? owed / usual : 1;
  return share >= 1 ? 90 + weeks + Math.min(7, 3 * (share - 1)) : 62 + 14 * share + weeks;
}

export const invoiceOverdue = defineCheck<Facts>({
  kind: 'invoice_overdue',
  modules: ['finance'],
  permissions: PERMISSIONS,
  label: { en: 'Overdue invoice', uk: 'Прострочений рахунок' },
  hint: {
    en: 'An invoice is 3 days past due or more, and no reminder goes out by itself.',
    uk: 'Рахунок прострочено на 3 дні або більше, а нагадування саме не піде.',
  },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const today = now.toISOString().slice(0, 10);
    const rows = await db.execute(sql`
      select i.id, i.number, i.status, i.currency, i.language, i.due_date, i.public_token, to_char(i.sent_at at time zone 'UTC', 'YYYY-MM-DD') as sent_on,
        i.total, i.amount_paid, ${owedAmount} as owed, i.created_by,
        c.id as company_id, c.name as company, nullif(trim(c.billing_email), '') as billing_email, c.owner_id as company_owner_id, p.lead_id,
        last.id as last_id, last.on_day as last_on, hand.on_day as by_hand_on, log.done_rules, usual.total as usual,
        failed.id as failed_id, failed.on_day as failed_on, failed.status as failed_status, failed.last_error as failed_error
      from invoices i
      join companies c on c.id = i.company_id and c.deleted_at is null
      left join projects p on p.id = i.project_id
      left join lateral (select d.id, d.created_at, to_char(d.created_at at time zone 'UTC', 'YYYY-MM-DD') as on_day from email_deliveries d
        where d.invoice_id = i.id and ${isUnderway} order by d.created_at desc, d.id desc limit 1) last on true
      left join lateral (select to_char(max(d.created_at) at time zone 'UTC', 'YYYY-MM-DD') as on_day from email_deliveries d
        where d.invoice_id = i.id and ${isUnderway} and ${isByHand} and d.stated->>'dueDate' = i.due_date) hand on true
      left join lateral (select d.id, d.status, d.last_error, to_char(d.created_at at time zone 'UTC', 'YYYY-MM-DD') as on_day from email_deliveries d
        where d.invoice_id = i.id and not ${isUnderway} and ${isByHand} and (last.created_at is null or d.created_at > last.created_at)
        order by d.created_at desc, d.id desc limit 1) failed on true
      left join lateral (select array_agg(rl.rule_id) as done_rules from reminder_log rl where rl.invoice_id = i.id) log on true
      left join (select o.currency, avg(o.total) as total from invoices o
        where o.deleted_at is null and o.status not in ('draft', 'canceled') and o.issue_date > ${addDays(today, -365)}
        group by o.currency) usual on usual.currency = i.currency
      where i.deleted_at is null and not i.reminders_paused and i.status = any(${sql.param(OPEN_INVOICE_STATUSES)}::text[])
        and i.due_date <= ${addDays(today, -MIN_DAYS_LATE)} and i.due_date > ${addDays(today, -MAX_DAYS_LATE)}
        and ${owedAmount} >= 0.005
        ${subjectIds ? sql`and i.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
      order by i.id`) as unknown as Row[];
    if (!rows.length) return [];

    const rules = await db.execute(sql`select id, offset_days from reminder_rules where active`) as unknown as { id: string; offset_days: number }[];
    const mailConfigured = await emailConfigured('invoices');
    const branding = await loadBranding();
    const senders = await peopleWith(db, PERMISSIONS);

    return rows.flatMap((r) => {
      // A person who sent one that did not go out is told, whatever was sent before it or a rule may do later.
      if (!r.failed_id) {
        if (r.last_on && addDays(r.last_on, WAIT_DAYS) > today) return [];
        // With nowhere to write or nothing to write with, no rule does either.
        if (r.billing_email && mailConfigured && ruleWrites(r, rules, today)) return [];
      }
      const owed = Math.round(Number(r.owed) * 100) / 100;
      const about = { number: r.number, language: r.language, dueDate: r.due_date, currency: r.currency, total: Number(r.total), owed };
      const letter = reminderLetter(about, today);
      return [{
        subjectType: 'invoice',
        subjectId: r.id,
        people: [r.company_owner_id, r.lead_id, r.created_by, ...senders],
        facts: {
          invoiceId: r.id, number: r.number, companyId: r.company_id, company: r.company, currency: r.currency, dueDate: r.due_date,
          owed, total: about.total, to: r.billing_email, mailConfigured, remindedOn: r.last_on,
          failed: r.failed_id ? { on: r.failed_on!, why: r.failed_status === 'canceled' ? r.failed_error as HeldBack : null, error: (r.failed_error ?? '').split('\n')[0]!.slice(0, 160) } : null,
          letter, rev: letterRev(letter, { ...about, to: r.billing_email ?? '', publicToken: r.public_token }, branding),
        },
        // News: another reminder that did not help or did not go out, a new deadline, or an address to write to at last.
        fingerprint: `${r.due_date}:${r.last_id ?? 'never'}${r.failed_id ? `:failed:${r.failed_id}` : ''}${!r.billing_email ? ':no-email' : mailConfigured ? '' : ':no-mail'}`,
        score: overdueScore(owed, Number(r.usual ?? 0), Math.round((Date.parse(today) - Date.parse(r.due_date)) / 86_400_000)),
      }];
    });
  },

  describe(f, ctx) {
    const late = daysSince(f.dueDate, ctx);
    const owed = money(f.owed, f.currency, ctx.locale);
    const partly = f.owed < f.total;
    const canSend = !!f.to && f.mailConfigured;
    return {
      title: say(ctx, {
        en: `Invoice ${f.number} is ${late} ${plural(late, 'en', { en: ['day', 'days'], uk: ['', '', ''] })} overdue: ${f.company}`,
        uk: `Рахунок ${f.number} прострочено на ${late} ${plural(late, 'uk', { en: ['', ''], uk: ['день', 'дні', 'днів'] })}: ${f.company}`,
      }),
      href: invoicePath(f.invoiceId),
      reasons: [
        { text: `${say(ctx, partly
          ? { en: `${owed} of ${money(f.total, f.currency, 'en')} owed`, uk: `Залишилося сплатити ${owed} із ${money(f.total, f.currency, 'uk')}` }
          : { en: `${owed} owed`, uk: `До сплати ${owed}` })} · ${say(ctx, { en: `due ${dayText(f.dueDate, ctx)}`, uk: `термін був ${dayText(f.dueDate, ctx)}` })}` },
        { text: whyNow(f, ctx) },
      ],
      actions: [canSend ? {
        id: 'send_reminder',
        label: say(ctx, { en: 'Send the reminder', uk: 'Надіслати нагадування' }),
        tool: 'send_invoice_reminder',
        fields: [
          // While it is edited the preview is closed: the address stays in sight here.
          { key: 'subject', kind: 'text', label: say(ctx, { en: `To ${f.to} · Subject`, uk: `Кому: ${f.to} · Тема` }), value: f.letter.subject },
          { key: 'body', kind: 'long_text', label: say(ctx, { en: 'Message', uk: 'Текст листа' }), value: f.letter.body },
        ],
        args: (v) => ({ invoiceId: f.invoiceId, subject: v.subject, body: v.body, rev: f.rev, expectedTo: f.to, expectedOwed: f.owed }),
        preview: (v) => ({
          kind: 'text',
          text: [
            `${say(ctx, { en: 'To', uk: 'Кому' })}: ${f.to}\n${say(ctx, { en: 'Subject', uk: 'Тема' })}: ${v.subject}`,
            f.letter.owedLine, v.body, `[${f.letter.button}]`, f.letter.note,
          ].join('\n\n'),
        }),
        done: (result: { to?: string }) => ({
          text: say(ctx, { en: `Reminder is on its way to ${result?.to ?? f.to}.`, uk: `Нагадування надсилається на ${result?.to ?? f.to}.` }),
          href: invoicePath(f.invoiceId),
        }),
      } : !f.to ? {
        id: 'add_email', label: say(ctx, { en: 'Add the address', uk: 'Додати адресу' }), href: companyPath(f.companyId),
      } : {
        id: 'open_invoice', label: say(ctx, { en: 'Open the invoice', uk: 'Відкрити рахунок' }), href: invoicePath(f.invoiceId),
      }],
    };
  },
});

const NOT_SENT: Partial<Record<HeldBack, Bilingual>> = {
  due_date_changed: { en: 'the due date changed', uk: 'змінився термін оплати' },
  address_changed: { en: 'the client\'s address changed', uk: 'змінилася адреса клієнта' },
  amount_changed: { en: 'the amount owed changed', uk: 'змінилася сума до сплати' },
};

function whyNow(f: Facts, ctx: DescribeContext): string {
  if (!f.to) return say(ctx, { en: 'The client has no billing email, so no reminder can go out.', uk: 'У клієнта немає email для рахунків, тож нагадування нікуди надіслати.' });
  if (!f.mailConfigured) return say(ctx, { en: 'Outgoing email is not set up in ordi, so remind the client another way.', uk: 'Вихідна пошта в ordi не налаштована, тож нагадайте клієнтові в інший спосіб.' });
  if (f.failed) {
    const why = f.failed.why ? NOT_SENT[f.failed.why]?.[ctx.locale] : f.failed.error;
    return `${say(ctx, { en: `The reminder of ${dayText(f.failed.on, ctx)} did not go out`, uk: `Нагадування від ${dayText(f.failed.on, ctx)} не надіслано` })}${why ? `: ${why}` : ''}${why?.endsWith('.') ? '' : '.'}`;
  }
  if (f.remindedOn) return say(ctx, { en: `The last reminder went out on ${dayText(f.remindedOn, ctx)}, and it is still unpaid.`, uk: `Останнє нагадування пішло ${dayText(f.remindedOn, ctx)}, але оплати досі немає.` });
  return say(ctx, { en: 'No reminder went out, and none will by itself.', uk: 'Нагадування ще не було, і саме воно не піде.' });
}
