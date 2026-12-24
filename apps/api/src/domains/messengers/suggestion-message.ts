/**
 * A suggestion as a message with buttons (plan 2026-12-24-006, R19). Its
 * words, preview and actions are those of the Inbox: the check's describe()
 * through the suggestions service, read again each time the message is drawn.
 * What a press does is in suggestions.ts.
 *
 * Amounts leave here, in one place (`cleanFor`): while they are not shown in
 * messengers, a suggestion that needs finance is not sent at all, and out of
 * the others every amount goes, whichever check wrote it.
 */
import { getDb, schema, and, eq } from '@ordi/db';
import { messengerScopes, type SuggestionActionView, type SuggestionPreview, type SuggestionSnooze, type SuggestionView } from '@ordi/shared';
import type { Actor } from '../../context';
import { env } from '../../env';
import { sha256 } from '../../lib/crypto';
import { logger } from '../../lib/logger';
import { agentActor } from '../agents/run-service';
import { callReach } from '../agents/proposal-details';
import { loadSettings } from '../assistant/settings';
import { openDay, placeKey } from '../suggestions/engine';
import { localDateKey, safeTimeZone } from '../../lib/timezone';
import { ownSuggestion, type OwnSuggestion } from '../suggestions/service';
import { workspaceRules } from '../suggestions/settings';
import type { Button, Line, OutboundText } from './adapter';
import { cleaner, word } from './approval-words';
import { mint, type MessageRow, type Shown } from './shown';
import { adapterOf, errorKind, personWithAccess } from './store';
import { botLocale, type BotLocale } from './words';

const { messengerLinks, suggestionDeliveries, users } = schema;

/** The tests move it, as they do for the checks. */
export const clock = { now: () => new Date() };

const W = {
  later: { en: 'Later', uk: 'Пізніше' },
  dismiss: { en: 'Not needed', uk: 'Не потрібно' },
  tomorrow: { en: 'Tomorrow', uk: 'Завтра' },
  in_3_days: { en: 'In 3 days', uk: 'За 3 дні' },
  next_week: { en: 'Next week', uk: 'Наступного тижня' },
  yes: { en: 'Yes: {label}', uk: 'Так: {label}' },
  inOrdi: { en: 'in ordi', uk: 'в ordi' },
  failed: { en: 'It did not work: {error}', uk: 'Не вийшло: {error}' },
  running: { en: 'Working on it…', uk: 'Виконую…' },
  done: { en: 'Done.', uk: 'Готово.' },
  unknown: { en: 'No answer came back. Check in ordi whether it was done.', uk: 'Відповідь не надійшла. Перевірте в ordi, чи це зроблено.' },
  snoozed: { en: 'Put off until {day}.', uk: 'Відкладено до {day}.' },
  dismissed: { en: 'Marked as not needed.', uk: 'Позначено як непотрібне.' },
  resolved: { en: 'Already taken care of.', uk: 'Про це вже подбали.' },
  replaced: { en: 'Still open. See the newer message.', uk: 'Це досі актуально. Дивіться новіше повідомлення.' },
  elsewhere: { en: 'This can no longer be shown here. Look in ordi: {link}', uk: 'Тут це більше не можна показати. Подивіться в ordi: {link}' },
} as const satisfies Record<string, Record<BotLocale, string>>;
const say = (locale: BotLocale, key: keyof typeof W, vars: Record<string, string> = {}): string => W[key][locale].replace(/\{(\w+)\}/g, (whole, k: string) => vars[k] ?? whole);

/**
 * What the message shows (messenger_messages.view). How the suggestion stands:
 * open's `question`, or how it ended; and besides:
 * later – it asks until when; confirm – it asks a second time;
 * deciding – a press was taken and is being carried out;
 * redo – what it shows is not known: the question is to be put there again;
 * replaced – a newer message shows it; elsewhere – it can be read only in ordi;
 * late – a press came too late to count: the question is to be put there again;
 * changed, lapsed, interrupted, late, on a message not sent yet: why it asks again.
 */
export type SuggestionMessageView = 'question' | 'later' | 'confirm' | 'deciding' | 'redo' | 'running' | 'done' | 'unknown' | 'snoozed' | 'dismissed' | 'resolved' | 'replaced' | 'elsewhere' | SuggestionNote;
const NOTES = ['changed', 'interrupted', 'lapsed', 'late'] as const;
export type SuggestionNote = (typeof NOTES)[number];

/** The key of a message for a place (placeKey). One that takes a message's place has that message behind it (edit.ts). */
const PLACE = /:\d{4}-\d{2}-\d{2}$/;

/** A suggestion's message with everything it speaks of, for the person it goes to. */
export interface Offer { message: MessageRow; actor: Actor; own: OwnSuggestion; locale: BotLocale; amounts: boolean; timezone: string }

/** Null when its person may not read it there now. */
export async function loadOffer(message: MessageRow): Promise<Offer | null> {
  if (!message.suggestionId || !message.linkId) return null;
  const [link] = await getDb().db.select({ userId: messengerLinks.userId }).from(messengerLinks).where(eq(messengerLinks.id, message.linkId));
  const who = link && await personWithAccess(link.userId);
  if (!who) return null;
  const actor = await agentActor(who.userId);
  const [own, { messengerAmounts: amounts }] = await Promise.all([ownSuggestion(actor, message.suggestionId, clock.now()), loadSettings()]);
  if (!own) return null;
  // What a turn there may not reach, a message there does not show: finance while amounts are off, pay and settings ever.
  const allowed = new Set(messengerScopes(actor.access.permissions, { amounts }));
  if (!own.permissions.every((p) => allowed.has(p))) return null;
  return { message, actor, own, locale: botLocale(who.locale), amounts, timezone: who.timezone };
}

/* ── The words ── */

interface Words { locale: BotLocale; amounts: boolean }

const PREVIEW_CHARS = 700;
const link = (path: string): string => `${env.appUrl.replace(/\/+$/, '')}${path}`;

/** The one place an amount is taken out: whole from a line of facts ("Acme · 12 000 EUR · won yesterday"), replaced inside a sentence. */
function cleanFor({ locale, amounts }: Words) {
  const clean = cleaner(locale, amounts);
  const nothing = word(locale, 'amountHidden');
  return {
    text: clean,
    facts: (text: string): string => text.split(' · ').map((part) => clean(part, 300)).filter((part) => part && part !== nothing).join(' · '),
  };
}

/** The person has to write or choose something first, or takes the text elsewhere themselves: that is done in ordi. */
export const runsHere = (a: SuggestionActionView): boolean =>
  !!a.tool && !a.editFirst && !a.copyField && !a.fields.some((f) => (f.fillIn && f.value.includes(f.fillIn)) || (!f.optional && !f.value.trim()));

const previewText = (p: SuggestionPreview | null): string => (!p ? '' : p.kind === 'text' ? p.text : p.lines.map((l) => [l.label, l.detail, l.value].join(' ')).join('\n'));

function previewLines(p: SuggestionPreview, w: Words): Line[] {
  const clean = cleanFor(w).text;
  const said = p.kind === 'text' ? p.text.split('\n').map((l) => clean(l, PREVIEW_CHARS)) : [
    ...p.lines.map((l) => [[l.label, l.detail].filter(Boolean).join(' · '), l.value].filter(Boolean).join(': ')).map((l) => clean(l)),
    ...(p.total ? [clean(`${p.total.label}: ${p.total.value}`)] : []),
  ];
  const lines: Line[] = [];
  let left = PREVIEW_CHARS;
  let whole = true;
  for (const text of said) {
    if (!text && !lines.at(-1)?.length) continue;
    if (text.length > left) whole = false;
    const shown = text.length > left ? clean(text, left) : text;
    lines.push(shown ? [{ text: shown, italic: true }] : []);
    left -= shown.length;
    if (!whole || left <= 0) { whole &&= text === said.at(-1); break; }
  }
  return [...lines, ...(whole ? [] : [[{ text: word(w.locale, 'readAll'), href: link('/inbox') }]])];
}

/** The card as lines: what the Inbox shows, and what a button here would use that the Inbox keeps behind "Edit first". */
export function suggestionLines(v: SuggestionView, w: Words, note: SuggestionNote | null = null): Line[] {
  const clean = cleanFor(w);
  const here = v.actions.filter(runsHere);
  const elsewhere = v.actions.filter((a) => !runsHere(a));
  const fields = here.flatMap((a) => a.fields.filter((f) => f.value && !previewText(a.preview).includes(f.value)));
  const previews = here.flatMap((a) => (a.preview ? [a.preview] : []));
  const more: Line[] = [
    ...fields.map((f): Line => [{ text: `${clean.text(f.label, 60)}: ${clean.text(f.value)}` }]),
    ...elsewhere.map((a): Line => [{ text: `${clean.text(a.label, 60)} ${say(w.locale, 'inOrdi')}`, href: link(a.href ?? '/inbox') }]),
  ];
  return [
    ...(note ? [[{ text: word(w.locale, note) }], []] : []),
    [{ text: clean.text(v.title, 300), bold: true, href: link(v.href) }],
    ...v.reasons.map((r): Line => [{ text: clean.facts(r.text), ...(r.href && r.href !== v.href ? { href: link(r.href) } : {}) }]).filter((l) => l[0]!.text),
    ...(previews.length ? [[], ...previews.flatMap((p) => previewLines(p, w))] : []),
    ...(more.length ? [[], ...more] : []),
    ...(v.error ? [[], [{ text: say(w.locale, 'failed', { error: clean.text(v.error, 400) }) }]] : []),
  ];
}

/* ── The question ── */

/**
 * What the button that runs it stands for: the call, what it rests on, and all
 * the words above it. They count days ("won yesterday"), so the day they were
 * written on is kept in front of the hash, and a press asks what they would
 * have said on that day.
 */
export interface Reach { outgoing: boolean; recipient: string | null; fingerprint: string }
export async function reachOf(o: Offer, a: SuggestionActionView, made?: string): Promise<Reach | null> {
  const reach = await callReach(o.actor, a.tool!, o.own.calls[a.id] ?? {});
  const day = made?.slice(0, 10) ?? localDateKey(clock.now(), safeTimeZone(o.timezone));
  return reach && { ...reach, fingerprint: `${day}:${sha256(JSON.stringify([o.own.news, a.rev, o.own.saidOn(day), reach]))}` };
}
export const newsOf = (o: Offer): string => sha256(o.own.news);

const DAY_MS = 86_400_000;
/** How long "are you sure" stands. */
const SURE_MS = 5 * 60_000;
export const SNOOZES: readonly SuggestionSnooze[] = ['tomorrow', 'in_3_days', 'next_week'];

export type DrawnSuggestion = Shown<SuggestionMessageView>;

/** The open suggestion as it is now, with new buttons. `sure`: the second question about one of its actions. `later`: until when. */
export async function drawSuggestion(o: Offer, opts: { sure?: { action: SuggestionActionView; reach: Reach }; later?: boolean; note?: SuggestionNote | null; keepOld?: boolean } = {}): Promise<DrawnSuggestion> {
  const { locale, own: { view: v } } = o;
  const clean = cleanFor(o).text;
  const news = newsOf(o);
  const back = [{ text: word(locale, 'back'), action: 'back', fingerprint: news }];
  // Reached before it is drawn: one that cannot be told from here is left to ordi, as one to be edited is.
  const run: { action: SuggestionActionView; reach: Reach }[] = [];
  const actions: SuggestionActionView[] = [];
  for (const a of v.actions) {
    const reach = runsHere(a) ? await reachOf(o, a) : null;
    if (reach) run.push({ action: a, reach });
    actions.push(runsHere(a) && !reach ? { ...a, tool: null, href: null } : a);
  }
  const rows = opts.sure
    ? [[{ text: yesText(opts.sure.action, opts.sure.reach, clean, locale), action: 'confirm', fingerprint: opts.sure.reach.fingerprint, suggestionAction: opts.sure.action.id }], back]
    : opts.later
      ? [SNOOZES.map((s) => ({ text: say(locale, s), action: s as string, fingerprint: news })), back]
      : [
        ...(run.length ? [run.map((r) => ({ text: clean(r.action.label, 60), action: 'run', fingerprint: r.reach.fingerprint, suggestionAction: r.action.id }))] : []),
        [{ text: say(locale, 'later'), action: 'later', fingerprint: news }, { text: say(locale, 'dismiss'), action: 'dismiss', fingerprint: news }],
      ];
  const lines = suggestionLines({ ...v, actions }, o, opts.note);
  if (opts.sure) lines.push([], [{ text: word(locale, 'sure'), bold: true }]);
  return {
    text: adapterOf(o.message.provider).compose(lines),
    buttons: await mint(o.message, rows, new Date(Date.now() + (opts.sure ? SURE_MS : 30 * DAY_MS)), !!opts.keepOld),
    view: opts.sure ? 'confirm' : opts.later ? 'later' : 'question', head: null, note: opts.note,
  };
}

/** On a phone a long button is cut at its end, where the address stands: the name gives way first. */
function yesText(a: SuggestionActionView, reach: Reach, clean: (text: string, max?: number) => string, locale: BotLocale): string {
  const to = reach.recipient ? `, ${clean(reach.recipient, 80)}` : '';
  const text = (most: number) => `${say(locale, 'yes', { label: clean(a.label, most) })}${to}`;
  return text(60).length > 64 ? text(24) : text(60);
}

/**
 * The message as it is first sent, or null when it is not to be sent any more:
 * its day or its hours are over, the person has seen it, decided it or
 * switched this off, it is no longer true, or they may not read it here. One
 * that takes the place of a message the person pressed is their answer: it
 * says how things stand, whatever the hour.
 */
export async function drawFirstSuggestion(message: MessageRow): Promise<{ text: OutboundText; buttons: Button[][]; then: Partial<MessageRow>; delivery?: Delivery } | null> {
  const [person] = await getDb().db.select({ on: messengerLinks.suggestions, timezone: users.timezone, settings: users.suggestionSettings }).from(messengerLinks)
    .innerJoin(users, eq(users.id, messengerLinks.userId)).where(eq(messengerLinks.id, message.linkId ?? ''));
  // Its check does not work now: nothing is said here that nobody could look at. The Inbox still has it.
  const o = person?.on ? await loadOffer(message).catch((e: unknown) => { logger.error({ ...errorKind(e), messageId: message.id }, 'messenger suggestion not looked at'); return null; }) : null;
  if (!person || !o) return null;
  const now = standing(o.own.view);
  let drawn: DrawnSuggestion;
  let delivery: Delivery | undefined;
  if (PLACE.test(message.key)) {
    const today = openDay(person, await workspaceRules(), clock.now());
    if (!today || message.key !== placeKey(message.suggestionId!, today) || o.own.shownOn !== today || now !== 'open' || o.own.view.seen) return null;
    drawn = await drawSuggestion(o, { keepOld: true });
    delivery = { userId: o.actor.userId, suggestionId: message.suggestionId!, day: today };
  } else drawn = now === 'open' ? await drawSuggestion(o, { note: NOTES.find((n) => n === message.view), keepOld: true }) : drawEnding(o, now);
  return { text: drawn.text, buttons: drawn.buttons, then: { view: drawn.view, body: drawn.head, attempts: 0, nextAttemptAt: new Date() }, delivery };
}

/** That a suggestion comes to its person on a day (suggestion_deliveries). */
export type Delivery = Pick<typeof suggestionDeliveries.$inferInsert, 'userId' | 'suggestionId' | 'day'>;

/** Right before it is sent. False: it came to them that day already. */
export async function noteDelivery(delivery: Delivery): Promise<boolean> {
  return (await getDb().db.insert(suggestionDeliveries).values(delivery).onConflictDoNothing().returning({ day: suggestionDeliveries.day })).length > 0;
}

/** It certainly was not sent. */
export async function forgetDelivery(d: Delivery): Promise<void> {
  await getDb().db.delete(suggestionDeliveries).where(and(eq(suggestionDeliveries.userId, d.userId), eq(suggestionDeliveries.suggestionId, d.suggestionId), eq(suggestionDeliveries.day, d.day)));
}

/* ── How it ended ── */

/** How the suggestion stands, as the message says it. */
export function standing(v: SuggestionView): 'open' | 'running' | 'done' | 'unknown' | 'snoozed' | 'dismissed' | 'resolved' {
  return v.status === 'accepted' ? v.outcome?.state ?? 'running' : v.status;
}

/** Decided, here or in ordi: what it was and what came of it, with no buttons. */
export function drawEnding(o: Offer, view: Exclude<ReturnType<typeof standing>, 'open'> | 'replaced'): DrawnSuggestion {
  const { locale, own: { view: v } } = o;
  const clean = cleanFor(o).text;
  const day = v.snoozedUntil ? new Intl.DateTimeFormat(locale === 'uk' ? 'uk' : 'en-GB', { day: 'numeric', month: 'long', timeZone: o.timezone }).format(new Date(v.snoozedUntil)) : '';
  const outcome = view === 'done' && v.outcome?.text ? clean(v.outcome.text, 300) : null;
  const lines: Line[] = [
    [{ text: clean(v.title, 300), bold: true, href: link(v.href) }], [],
    [outcome ? { text: outcome, ...(v.outcome!.href ? { href: link(v.outcome!.href) } : {}) } : { text: say(locale, view, { day }) }],
  ];
  return { text: adapterOf(o.message.provider).compose(lines), buttons: [], view, head: null };
}

/** Its person may not read it here any more: not even what it was. */
export function drawElsewhere(message: MessageRow, locale: BotLocale): DrawnSuggestion {
  return { text: adapterOf(message.provider).compose([[{ text: say(locale, 'elsewhere', { link: link('/inbox') }) }]]), buttons: [], view: 'elsewhere', head: null };
}
