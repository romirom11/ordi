/**
 * The ordi assistant's panel (plan 2026-11-28-001, R21, R26-R28). A sidebar,
 * not a dialog: the person keeps working on the page that "here" means. The
 * shell gives it a column beside the page; on a narrow window it lies over
 * the page, and on a phone it is the whole screen (layout.ts). Conversations
 * run side by side: the person moves between them freely, each keeps its
 * draft and its place, and the history button says when another one has
 * something for them; nothing switches by itself. It streams the turn that is running as readable lines of tool activity and the text so far, shows the
 * cards of actions waiting for their approval, and has Stop. Above a new
 * conversation it lists what ordi noticed today.
 *
 * Answers are Markdown drawn by the read-only renderer (answer.ts): no HTML
 * from the model reaches the page (KD9). Everything the assistant does, it
 * does with the person's own access – the API holds it to that.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUp, BookmarkCheck, BookmarkPlus, Clock, Eye, History, MessageSquarePlus, Pencil, ShieldAlert, Square, Wrench, X,
} from 'lucide-react';
import { ASSISTANT_REFUSALS, MESSENGER_NAMES, type AssistantPage, type AssistantQuote, type SkillView } from '@ordi/shared';
import { api, ApiError, appOrigin } from '../../lib/api';
import { useCan, useMe } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import { Link } from '../../lib/router';
import {
  ASSISTANT_SEARCH_KEY, useAssistantConversation, useAssistantConversations, useAssistantStatus, useAssistantTurnEvents, useSkills, useSuggestions,
  type AssistantConversation, type AssistantConversationDetail, type AssistantMessage, type AssistantRefusal,
} from '../../lib/queries';
import { Button, EmptyState, Input, Kbd, Skeleton, Spinner, Textarea, cn } from '../ui';
import { toast } from '../overlays';
import { RichText } from '../richtext/RichText';
import { ProposalCard } from '../task/ProposalCard';
import { SuggestionList, useFolded } from '../suggestions/SuggestionList';
import { MOD } from '../../lib/shortcuts';
import { KEEP_ATTR, focusIsLost, restoreFocus } from '../../lib/overlayA11y';
import { activityLines, answerDoc, streamingText, type ActivityLine } from './answer';
import { useAssistant } from './AssistantContext';
import { LAUNCHER_ATTR } from './AssistantLauncher';
import { AssistantMark } from './AssistantMark';
import { ConversationList, waitingKey } from './ConversationList';
import { DictationButton, DictationStrip } from './DictationStrip';
import { pickedSkill, saveDraft, saveSkill, useDraft, useDraftSkill, type PickedSkill } from './drafts';
import { UNNAMED } from './listFilters';
import { ASSISTANT_DEFAULT_WIDTH, ASSISTANT_MAX_WIDTH, ASSISTANT_MIN_WIDTH } from './layout';
import { NO_NEWS, newsElsewhere, type AssistantNews } from './news';
import { pageIdentity } from './pageStack';
import { SkillPicker, useSkillPicker } from './SkillPicker';
import { typedSkills } from './slash';
import { SkillConfirmCard, SkillConfirmDialog, skillRefusal, skillRefusalText } from '../skills/SkillConfirm';
import { SkillDialog } from '../skills/SkillDialog';
import { fill } from '../skills/i18n';
import { useDictation } from './useDictation';
import { useThreadScroll } from './useThreadScroll';

/** One message as it is sent: from which conversation, or a new one's place, on which page, running which skill. */
interface Outgoing { message: string; skill: PickedSkill | null; from: string | null; place: string; page: AssistantPage | null }

const messageBody = ({ message, skill, page }: Pick<Outgoing, 'message' | 'skill' | 'page'>) => ({
  text: message, page, ...(skill ? { skillId: skill.id, skillVersion: skill.version } : {}),
});

extendDict({
  en: {
    'assistant.title': 'Assistant',
    'assistant.new': 'New conversation',
    'assistant.history': 'Conversations',
    'assistant.elsewhere.approval': 'Another conversation needs your approval',
    'assistant.elsewhere.answer': 'New answer in another conversation',
    'assistant.elsewhere.failed': 'An answer failed in another conversation',
    'assistant.elsewhere.working': 'Working in another conversation',
    'assistant.close': 'Close the assistant',
    'assistant.emptyTitle': 'Ask for what you need done',
    'assistant.emptyHint': 'The assistant works in ordi with your access. Anything that cannot be undone waits for your approval.',
    'assistant.placeholder': 'Move the overdue tasks to the next cycle…',
    'assistant.send': 'Send',
    'assistant.stop': 'Stop',
    'assistant.working': 'Working…',
    'assistant.queued': 'Sent after the current answer',
    'assistant.notSent': 'Not sent',
    'assistant.stopped': 'Stopped',
    'assistant.failed': 'This answer failed',
    'assistant.on': 'On {label}',
    'assistant.noticedMore': '{n} more in Inbox',
    'assistant.about': 'About: {label}',
    'assistant.aboutPlaceholder': 'Ask about it, or say what to change…',
    'assistant.dropPage': 'Do not send the page with the message',
    'assistant.untitled': 'New conversation',
    'assistant.rename': 'Rename',
    'assistant.unnamedFilter': 'unnamed',
    'assistant.failedToSend': 'Could not send the message',
    'assistant.openUnsent': 'Open it',
    'assistant.notice.approved': 'You approved the proposal; the assistant goes on from it.',
    'assistant.notice.declined': 'You declined the proposal; the assistant goes on from it.',
    'assistant.notice.failed': 'The approved action failed; the assistant goes on from it.',
    'assistant.notice.expired': 'The proposal expired.',
    'assistant.notice.notStarted': 'The next turn was not started.',
    'assistant.channel.noAmounts': 'From {name}: here the assistant sees neither amounts of money nor project secrets.',
    'assistant.channel.amounts': 'From {name}: here the assistant does not see project secrets.',
    'assistant.quote.forwarded': 'Forwarded from {name}',
    'assistant.quote.forwardedAnon': 'Forwarded',
    'assistant.quote.quoted': 'Quotes {name}',
    'assistant.quote.quotedAnon': 'Quote',
    'assistant.resize': 'Resize the assistant',
    'assistant.setup.title': 'Set up the assistant',
    'assistant.setup.off': 'The assistant answers questions and does work in ordi with each person’s own access. It is off in this workspace: turn it on in Settings → Agents.',
    'assistant.setup.credential': 'The assistant is on, but there is no Claude access for it to run on. Connect a Claude subscription or an API key in Settings → Agents.',
    'assistant.setup.open': 'Open Settings → Agents',
    'assistant.view.my_tasks': 'My tasks',
    'assistant.view.project_tasks': 'Tasks',
    'assistant.view.projects': 'Projects',
    'assistant.view.crm_work': 'Sales work',
    'assistant.view.leads': 'Leads',
    'assistant.view.deals': 'Pipeline',
    'assistant.view.companies': 'Companies',
    'assistant.view.finance_overview': 'Finance',
    'assistant.view.invoices': 'Invoices',
    'assistant.view.quotes': 'Quotes',
    'assistant.view.expenses': 'Expenses',
    'assistant.view.transactions': 'Transactions',
    'assistant.view.content_plan': 'Content plan',
    'assistant.view.content_ideas': 'Ideas',
    'assistant.view.content_media': 'Media library',
    'assistant.view.content_brands': 'Brands',
  },
  uk: {
    'assistant.title': 'Асистент',
    'assistant.new': 'Нова розмова',
    'assistant.history': 'Розмови',
    'assistant.elsewhere.approval': 'Інша розмова чекає на ваше погодження',
    'assistant.elsewhere.answer': 'Нова відповідь в іншій розмові',
    'assistant.elsewhere.failed': 'Відповідь в іншій розмові не вдалася',
    'assistant.elsewhere.working': 'Асистент працює в іншій розмові',
    'assistant.close': 'Закрити асистента',
    'assistant.emptyTitle': 'Попросіть зробити те, що потрібно',
    'assistant.emptyHint': 'Асистент працює в ordi з вашим доступом. Усе, що не можна скасувати, чекає на ваше погодження.',
    'assistant.placeholder': 'Перенеси прострочені задачі в наступний цикл…',
    'assistant.send': 'Надіслати',
    'assistant.stop': 'Зупинити',
    'assistant.working': 'Працює…',
    'assistant.queued': 'Буде надіслано після поточної відповіді',
    'assistant.notSent': 'Не надіслано',
    'assistant.stopped': 'Зупинено',
    'assistant.failed': 'Ця відповідь не вдалася',
    'assistant.on': 'На сторінці: {label}',
    'assistant.noticedMore': 'Ще {n} у Вхідних',
    'assistant.about': 'Про підказку: {label}',
    'assistant.aboutPlaceholder': 'Запитайте про неї або скажіть, що змінити…',
    'assistant.dropPage': 'Не надсилати сторінку з повідомленням',
    'assistant.untitled': 'Нова розмова',
    'assistant.rename': 'Перейменувати',
    'assistant.unnamedFilter': 'без назви',
    'assistant.failedToSend': 'Не вдалося надіслати повідомлення',
    'assistant.openUnsent': 'Відкрити',
    'assistant.notice.approved': 'Ви погодили пропозицію; асистент продовжує з неї.',
    'assistant.notice.declined': 'Ви відхилили пропозицію; асистент продовжує з цього.',
    'assistant.notice.failed': 'Погоджена дія не вдалася; асистент продовжує з цього.',
    'assistant.notice.expired': 'Термін пропозиції минув.',
    'assistant.notice.notStarted': 'Наступне звернення не розпочато.',
    'assistant.channel.noAmounts': 'З {name}: тут асистент не бачить ні сум, ні секретів проєктів.',
    'assistant.channel.amounts': 'З {name}: тут асистент не бачить секретів проєктів.',
    'assistant.quote.forwarded': 'Переслано від {name}',
    'assistant.quote.forwardedAnon': 'Переслано',
    'assistant.quote.quoted': 'Цитата: {name}',
    'assistant.quote.quotedAnon': 'Цитата',
    'assistant.resize': 'Змінити ширину асистента',
    'assistant.setup.title': 'Налаштуйте асистента',
    'assistant.setup.off': 'Асистент відповідає на запитання й виконує роботу в ordi з доступом того, хто просить. У цьому воркспейсі його вимкнено: увімкніть його в Налаштування → Агенти.',
    'assistant.setup.credential': 'Асистента увімкнено, але йому немає на чому працювати. Підключіть підписку Claude або API-ключ у Налаштування → Агенти.',
    'assistant.setup.open': 'Відкрити Налаштування → Агенти',
    'assistant.view.my_tasks': 'Мої задачі',
    'assistant.view.project_tasks': 'Задачі',
    'assistant.view.projects': 'Проєкти',
    'assistant.view.crm_work': 'Робота з продажами',
    'assistant.view.leads': 'Ліди',
    'assistant.view.deals': 'Воронка',
    'assistant.view.companies': 'Компанії',
    'assistant.view.finance_overview': 'Фінанси',
    'assistant.view.invoices': 'Рахунки',
    'assistant.view.quotes': 'Пропозиції',
    'assistant.view.expenses': 'Витрати',
    'assistant.view.transactions': 'Транзакції',
    'assistant.view.content_plan': 'Контент-план',
    'assistant.view.content_ideas': 'Ідеї',
    'assistant.view.content_media': 'Медіатека',
    'assistant.view.content_brands': 'Бренди',
    // The tools the assistant uses most, as its activity lines read; the rest keep the catalog's title.
    'assistant.tool.search': 'Пошук',
    'assistant.tool.list_skills': 'Список навичок',
    'assistant.tool.get_skill': 'Читання навички',
    'assistant.tool.create_skill': 'Збереження навички',
    'assistant.tool.update_skill': 'Переписування навички',
    'assistant.tool.delete_skill': 'Видалення навички',
    'assistant.tool.list_automations': 'Список автоматизацій',
    'assistant.tool.get_automation': 'Читання автоматизації',
    'assistant.tool.get_automation_run': 'Читання запуску автоматизації',
    'assistant.tool.get_automation_options': 'Що можна вибрати для автоматизації',
    'assistant.tool.list_automation_events': 'Події для автоматизації',
    'assistant.tool.create_automation': 'Створення автоматизації',
    'assistant.tool.update_automation': 'Зміна автоматизації',
    'assistant.tool.delete_automation': 'Видалення автоматизації',
    'assistant.tool.run_automation': 'Запуск автоматизації',
    'assistant.tool.try_automation': 'Пробний запуск автоматизації',
    'assistant.tool.get_automation_trial': 'Результат пробного запуску',
    'assistant.tool.stop_automation_trial': 'Зупинка пробного запуску',
    'assistant.tool.list_projects': 'Список проєктів',
    'assistant.tool.list_tasks': 'Список задач',
    'assistant.tool.list_my_tasks': 'Мої задачі',
    'assistant.tool.get_task': 'Читання задачі',
    'assistant.tool.create_task': 'Створення задачі',
    'assistant.tool.update_task': 'Переписування задачі',
    'assistant.tool.update_task_status': 'Зміна статусу задачі',
    'assistant.tool.assign_task': 'Призначення задачі',
    'assistant.tool.comment_on_task': 'Коментар до задачі',
    'assistant.tool.log_time': 'Облік часу',
    'assistant.tool.get_project_schema': 'Схема проєкту',
    'assistant.tool.list_companies': 'Список компаній',
    'assistant.tool.get_company': 'Читання компанії',
    'assistant.tool.list_deals': 'Список угод',
    'assistant.tool.move_deal': 'Переміщення угоди',
    'assistant.tool.get_scope': 'Читання домовленостей',
    'assistant.tool.set_scope': 'Зміна домовленостей',
    'assistant.tool.list_client_requests': 'Список запитів клієнта',
    'assistant.tool.create_client_request': 'Запис запиту клієнта',
    'assistant.tool.get_scope_check': 'Порівняння запиту з домовленостями',
    'assistant.tool.set_request_verdict': 'Рішення щодо запиту клієнта',
    'assistant.tool.list_quotes': 'Список пропозицій',
    'assistant.tool.get_quote': 'Читання пропозиції',
    'assistant.tool.create_quote': 'Створення пропозиції',
    'assistant.tool.create_change_order': 'Підготовка зміни до проєкту',
    'assistant.tool.update_quote': 'Редагування пропозиції',
    'assistant.tool.send_quote': 'Надсилання пропозиції',
    'assistant.tool.mark_quote_sent': 'Позначення пропозиції надісланою',
    'assistant.tool.mark_quote_accepted': 'Позначення пропозиції прийнятою',
    'assistant.tool.convert_quote_to_invoice': 'Створення рахунку за пропозицією',
    'assistant.tool.delete_quote': 'Видалення пропозиції',
    'assistant.tool.list_overdue_invoices': 'Прострочені рахунки',
    'assistant.tool.get_receivables_aging': 'Старіння дебіторки',
    'assistant.tool.get_finance_summary': 'Зведення фінансів',
    'assistant.tool.get_money_by_month': 'Гроші за місяцями',
    'assistant.tool.send_invoice': 'Надсилання рахунку',
    'assistant.tool.preview_invoice_reminder': 'Перегляд нагадування про оплату',
    'assistant.tool.send_invoice_reminder': 'Нагадування про оплату',
    'assistant.tool.find_kb_page': 'Пошук у базі знань',
    'assistant.tool.get_kb_page': 'Читання сторінки бази знань',
  },
});

/** How long the panel takes to slide out: --duration-fast (index.css, `.assistant-panel`). */
const PANEL_OUT_MS = 250;

/**
 * The panel, mounted by the shell; nothing for someone without `assistant.use`.
 * It is drawn on <body> over the column the shell keeps for it, above side
 * panels and dialogs and never made inert by them: the person talks to it
 * with a publication's or a brand's panel still open.
 */
export function AssistantPanel() {
  const can = useCan();
  const ctx = useAssistant();
  const isOpen = !!ctx?.isOpen && can('assistant.use');
  const [visible, setVisible] = useState(isOpen);
  if (isOpen && !visible) setVisible(true);
  useEffect(() => {
    if (isOpen) return;
    const id = setTimeout(() => setVisible(false), PANEL_OUT_MS);
    return () => clearTimeout(id);
  }, [isOpen]);
  // Closed with focus inside it: the launcher took its place on the page.
  const wasOpen = useRef(isOpen);
  useEffect(() => {
    if (wasOpen.current && !isOpen && focusIsLost(document.querySelector('.assistant-panel'))) {
      restoreFocus(document.querySelector<HTMLElement>(`[${LAUNCHER_ATTR}]`));
    }
    wasOpen.current = isOpen;
  }, [isOpen]);
  return visible ? <Panel closing={!isOpen} /> : null;
}

// The words are shared with the messengers, which answer with them too.
const refusals = (locale: 'en' | 'uk') => Object.fromEntries(Object.entries(ASSISTANT_REFUSALS[locale]).map(([reason, text]) => [`assistant.refusal.${reason}`, text]));
extendDict({ en: refusals('en'), uk: refusals('uk') });

function refusalText(t: (k: string, f?: string) => string, refusal: AssistantRefusal): string {
  return t(`assistant.refusal.${refusal.reason}`, refusal.message).replace('{limit}', String(refusal.limit ?? ''));
}

function Panel({ closing }: { closing: boolean }) {
  const t = useT();
  const ctx = useAssistant()!;
  const canSetUp = useCan()('agents.manage');
  const userId = useMe().user.id;
  const qc = useQueryClient();
  const { conversationId, selectConversation, mode, page, place, isSending, composerAt, sending } = ctx;
  const [view, setView] = useState<'thread' | 'list'>('thread');
  // Each conversation keeps its own unsent text; the palette may add to it.
  const text = useDraft(userId, place);
  const setText = (value: string) => saveDraft(userId, place, value);
  const skill = useDraftSkill(userId, place);
  const setSkill = (value: PickedSkill | null) => saveSkill(userId, place, value);
  const skills = useSkills(!ctx.needsSetup).data;
  const picker = useSkillPicker({ text, skills: skill ? undefined : skills, onPick: (s, details) => { setSkill(pickedSkill(s)); setText(details); } });
  // Somebody else's, not read yet in this version: what it says first, then the message.
  const [confirming, setConfirming] = useState<{ skill: SkillView; message: Outgoing } | null>(null);
  const [savingSkill, setSavingSkill] = useState<string | null>(null);
  // Something outside wants the composer ("Discuss", the palette): the list gives way.
  const [revision, setRevision] = useState(ctx.draftRevision);
  if (revision !== ctx.draftRevision) { setRevision(ctx.draftRevision); setView('thread'); }
  useLayoutEffect(() => {
    composerAt.current = view === 'thread' && !closing ? place : null;
    return () => { composerAt.current = null; };
  }, [composerAt, view, closing, place]);
  const [withPage, setWithPage] = useState(true);
  const statusQ = useAssistantStatus();
  const conversations = useAssistantConversations(false, !ctx.needsSetup).data ?? [];
  const elsewhere = newsElsewhere(conversations, conversationId);
  // From the list, which is fresher than the conversation as it was last open.
  const unseen = conversations.some((c) => c.id === conversationId && c.unread);
  const [query, setQuery] = useState('');
  // The message a search found, while its conversation is on screen.
  const [foundId, setFoundId] = useState<string | null>(null);
  const detailQ = useAssistantConversation(view === 'thread' ? conversationId : null);
  // The composer's wrapper: the shared Textarea takes no ref.
  const composerRef = useRef<HTMLDivElement>(null);
  const focusComposer = () => composerRef.current?.querySelector('textarea')?.focus();

  const dictation = useDictation({
    userId, place, composerAt, composerRef, closing,
    transcription: statusQ.data?.transcription ?? null, ready: !!statusQ.data,
    // Not on a phone, where the keyboard would cover the text to be checked.
    onLanded: (textarea) => { if (mode !== 'full') textarea.focus(); },
  });

  // A conversation that is gone (another browser archived nothing; a reset
  // database did) starts a fresh one instead of an error.
  useEffect(() => {
    if (detailQ.error instanceof ApiError && detailQ.error.status === 404) selectConversation(null);
  }, [detailQ.error, selectConversation]);
  // On a phone the keyboard would cover the answer the person came to read.
  useEffect(() => { if (mode !== 'full') focusComposer(); }, [ctx.draftRevision]); // eslint-disable-line react-hooks/exhaustive-deps
  const identity = pageIdentity(page);
  useEffect(() => { setWithPage(true); }, [identity]);

  // Opened from the list, whose row had the focus: it goes on into the thread.
  const [fromList, setFromList] = useState(false);
  const open = (id: string | null, messageId?: string) => { selectConversation(id); setFoundId(messageId ?? null); setFromList(view === 'list'); setView('thread'); };
  const refresh = () => qc.invalidateQueries({ queryKey: ['assistant'] });

  const send = useMutation({
    mutationFn: async (out: Outgoing) => {
      const { from } = out;
      const body = messageBody(out);
      if (from) {
        await api.post(`/assistant/conversations/${from}/messages`, body);
        return from;
      }
      return (await api.post<{ conversation: AssistantConversation }>('/assistant/conversations', body)).conversation.id;
    },
    // The composer is free at once: for more here, or for another conversation.
    onMutate: ({ place: left }) => sending.started(left),
    onSuccess: (id, { place: left }) => sending.sent(left, id),
    onError: (e, { message, skill: ran, from, place: left }) => {
      const why = (ran && skillRefusalText(t, e, ran.name)) ?? (e instanceof ApiError ? e.message : t('assistant.failedToSend'));
      // A skill that changed is not kept: the person picks it again as it is now.
      const kept = skillRefusal(e) === 'skill_changed' ? null : ran;
      // A new one is not in the list: the way back to its text is here, and under "New conversation".
      if (sending.failed(left, message, kept, !from) || from) toast.error(why);
      else toast.action(why, { label: t('assistant.openUnsent'), onSelect: () => ctx.showUnsent(left) }, 'error');
    },
    onSettled: () => {
      void refresh();
      void qc.invalidateQueries({ queryKey: ASSISTANT_SEARCH_KEY });
    },
  });
  const stop = useMutation({
    mutationFn: () => api.post(`/assistant/conversations/${conversationId}/stop`, {}),
    onSettled: () => { void refresh(); },
  });

  const detail = detailQ.data;
  const active = detail?.conversation.activeRun ?? null;
  const refusal = statusQ.data?.refusal ?? null;
  // Someone who can turn it on is shown where, instead of being told to ask.
  const setUp = ctx.needsSetup && canSetUp && !conversationId;
  const submit = () => {
    // "/weekly review for Acme" written out is the skill with its details.
    const typed = skill ? null : typedSkills(skills ?? [], text.trim());
    // Several by that name: the list stays open until one is chosen.
    if (typed && typed.skills.length > 1) { picker.show(); focusComposer(); return; }
    const ran = skill ?? (typed && pickedSkill(typed.skills[0]!));
    const message = typed ? typed.details : text.trim();
    if ((!message && !ran) || isSending || refusal) return;
    const out: Outgoing = { message, skill: ran, from: conversationId, place, page: withPage ? page : null };
    const known = ran && skills?.find((s) => s.id === ran.id && s.version === ran.version);
    if (known?.needsConfirm) setConfirming({ skill: known, message: out });
    else send.mutate(out);
  };
  const onComposerKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (picker.onKey(e)) return;
    if (e.key === 'Backspace' && !text && skill) { e.preventDefault(); setSkill(null); return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  };

  const pageLabel = !page ? '' : 'view' in page
    ? [t(`assistant.view.${page.view}`), page.project?.label, page.filters?.map((f) => (f.value === UNNAMED ? t('assistant.unnamedFilter') : f.value)).join(', ')].filter(Boolean).join(' · ')
    : page.label || page.entityType;

  // "Discuss" on a suggestion: the message is about it, wherever the person is.
  const discussing = !!page && 'entityType' in page && page.entityType === 'suggestion';

  // An answered chat can be kept as a skill; the draft is one more turn.
  const canKeep = view === 'thread' && !!detail?.messages.some((m) => m.role === 'assistant' && m.status === 'sent');

  // Docked, side panels and dialogs keep clear of it, so it stays above them
  // (z-55, under menus and toasts). Over the page nothing makes room, so it
  // goes under them (z-40) and never covers a panel's header or a dialog's buttons.
  return createPortal(
    <aside
      aria-label={t('assistant.title')}
      inert={closing || undefined}
      data-mode={mode}
      data-motion={closing ? 'out' : 'in'}
      style={{ ['--assistant-width' as string]: `${ctx.width}px` }}
      {...{ [KEEP_ATTR]: '' }}
      onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (dictation.busy) dictation.cancel(); else ctx.close(); } }}
      className={cn(
        'assistant-panel fixed flex flex-col overflow-hidden bg-surface',
        mode === 'full' ? 'inset-0 z-40' : 'bottom-2 right-2 top-2 rounded-lg border border-border',
        mode === 'docked' && 'z-[55] shadow-sm',
        mode === 'overlay' && 'z-40 shadow-lg',
      )}
    >
      {mode === 'docked' && <ResizeHandle width={ctx.width} onWidth={ctx.setWidth} />}
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-border px-3">
        <AssistantMark size={16} />
        <ConversationTitle detail={view === 'thread' ? detail ?? null : null} fallback={view === 'list' ? t('assistant.history') : t('assistant.title')} />
        {canKeep && (
          <Button size="xs" variant="ghost" aria-label={t('skill.fromChat')} title={t('skill.fromChat')} onClick={() => setSavingSkill(conversationId)}>
            <BookmarkPlus size={14} />
          </Button>
        )}
        <HistoryButton news={view === 'list' ? NO_NEWS : elsewhere} pressed={view === 'list'} onClick={() => setView(view === 'list' ? 'thread' : 'list')} />
        <Button size="xs" variant="ghost" aria-label={t('assistant.new')} onClick={() => { open(null); focusComposer(); }}>
          <MessageSquarePlus size={14} />
        </Button>
        <Button size="xs" variant="ghost" aria-label={t('assistant.close')} onClick={ctx.close}>
          <X size={14} />
        </Button>
      </header>

      {/* One per conversation, so none starts at another's place. */}
      <div key={view === 'list' ? 'list' : conversationId ?? 'new'} className="min-h-0 flex-1 overflow-y-auto">
        {view === 'list'
          ? <ConversationList onOpen={open} currentId={conversationId} query={query} onQuery={setQuery} focusSearch={mode !== 'full'} />
          : setUp ? (
            <div className="px-4">
            <EmptyState
              icon={<AssistantMark size={20} />}
              title={t('assistant.setup.title')}
              hint={t(refusal?.reason === 'no_credential' ? 'assistant.setup.credential' : 'assistant.setup.off')}
              action={<Link to="/settings/agents" onClick={() => { if (mode !== 'docked') ctx.close(); }} className="text-[13px] font-medium text-primary hover:underline">{t('assistant.setup.open')}</Link>}
            />
            </div>
          ) : (
            <Thread
              conversationId={conversationId} detail={detail ?? null} loading={!!conversationId && detailQ.isLoading}
              foundId={foundId} unseen={unseen} sending={isSending} fromList={fromList} closing={closing}
            />
          )}
      </div>

      <DictationStrip dictation={dictation} here={view === 'thread' ? place : null} />
      {view === 'thread' && (
        <div className="shrink-0 border-t border-border p-2.5">
          {refusal && !setUp && <p role="status" className="mb-2 rounded-md border border-warning/40 bg-warning/5 px-2.5 py-2 text-xs">{refusalText(t, refusal)}</p>}
          {page && withPage && !setUp && (
            <div className="mb-1.5 flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground">
              <span className="min-w-0 truncate">{t(discussing ? 'assistant.about' : 'assistant.on').replace('{label}', pageLabel)}</span>
              <button type="button" aria-label={t('assistant.dropPage')} onClick={() => setWithPage(false)} className="rounded p-0.5 hover:bg-muted hover:text-foreground">
                <X size={11} />
              </button>
            </div>
          )}
          {detail?.conversation.channel && (
            <p className="mb-1.5 text-[11px] text-muted-foreground">
              {t(detail.conversation.channel.amounts ? 'assistant.channel.amounts' : 'assistant.channel.noAmounts').replace('{name}', MESSENGER_NAMES[detail.conversation.channel.provider])}
            </p>
          )}
          {picker.open && <SkillPicker picker={picker} onManage={() => { if (mode !== 'docked') ctx.close(); }} />}
          {skill && (
            <div className="mb-1.5 flex">
              <SkillChip name={skill.name} by={skill.by}>
                <button type="button" aria-label={fill(t('skill.remove'), { name: skill.name })} onClick={() => { setSkill(null); focusComposer(); }} className="rounded p-0.5 hover:bg-primary/15">
                  <X size={11} />
                </button>
              </SkillChip>
            </div>
          )}
          <div ref={composerRef} className="flex items-end gap-1.5">
            <Textarea
              rows={2}
              value={text}
              maxLength={8000}
              disabled={!!refusal}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onComposerKey}
              {...picker.field}
              placeholder={t(skill ? 'skill.details' : discussing && withPage ? 'assistant.aboutPlaceholder' : 'assistant.placeholder')}
              aria-label={t('assistant.title')}
              className="max-h-40 min-h-[2.5rem] resize-none"
            />
            {!setUp && <DictationButton dictation={dictation} disabled={!!refusal} />}
            {active ? (
              <Button size="sm" variant="outline" onClick={() => stop.mutate()} disabled={stop.isPending} aria-label={t('assistant.stop')}>
                <Square size={13} /> {t('assistant.stop')}
              </Button>
            ) : (
              <Button size="sm" onClick={submit} disabled={(!text.trim() && !skill) || isSending || !!refusal} aria-label={t('assistant.send')}>
                {isSending ? <Spinner className="h-3 w-3" /> : <ArrowUp size={14} />}
              </Button>
            )}
          </div>
          {/* A message sent while a turn runs waits for it (R11): sending stays open. */}
          {active && (text.trim() || skill) && (
            <div className="mt-1.5 flex justify-end">
              <Button size="xs" variant="ghost" onClick={submit} disabled={isSending || !!refusal}>{t('assistant.send')}</Button>
            </div>
          )}
        </div>
      )}
      <SkillConfirmDialog
        skill={confirming?.skill ?? null} onClose={() => setConfirming(null)}
        onRun={() => { const out = confirming?.message; setConfirming(null); if (out) send.mutate(out); }}
      />
      <SkillDialog open={!!savingSkill} conversationId={savingSkill} onClose={() => setSavingSkill(null)} />
    </aside>,
    document.body,
  );
}

/** The panel's left edge: dragged, or moved with the arrow keys; a double click goes back to the default width. */
function ResizeHandle({ width, onWidth }: { width: number; onWidth: (px: number) => void }) {
  const t = useT();
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const startX = e.clientX;
    let frame = 0;
    // Captured, so a PDF or a preview frame on the page cannot swallow the moves.
    handle.setPointerCapture(e.pointerId);
    document.documentElement.setAttribute('data-assistant-resizing', '');
    const move = (ev: PointerEvent) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => onWidth(width + startX - ev.clientX));
    };
    const stop = () => {
      handle.removeEventListener('pointermove', move);
      document.documentElement.removeAttribute('data-assistant-resizing');
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', stop, { once: true });
  };
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('assistant.resize')}
      aria-valuenow={width}
      aria-valuemin={ASSISTANT_MIN_WIDTH}
      aria-valuemax={ASSISTANT_MAX_WIDTH}
      onPointerDown={onPointerDown}
      onDoubleClick={() => onWidth(ASSISTANT_DEFAULT_WIDTH)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        onWidth(width + (e.key === 'ArrowLeft' ? 24 : -24));
      }}
      className="absolute inset-y-0 left-0 z-10 w-1.5 cursor-col-resize touch-none transition-colors hover:bg-primary/40 focus-visible:bg-primary/50 active:bg-primary/50"
    />
  );
}

/** Opens the list. Its mark says what goes on in the conversations that are not on screen. */
function HistoryButton({ news, pressed, onClick }: { news: AssistantNews; pressed: boolean; onClick: () => void }) {
  const t = useT();
  const { state } = news;
  const said = state === 'idle' || state === 'suggestion' ? '' : t(`assistant.elsewhere.${state}`);
  const label = said ? `${t('assistant.history')}. ${said}` : t('assistant.history');
  return (
    <>
      <span role="status" className="sr-only">{state === 'working' ? '' : said}</span>
      <Button
        size="xs" variant="ghost" data-state={state} className="relative" onClick={onClick}
        aria-label={label} title={label} aria-pressed={pressed}
      >
        <History size={14} />
        {state === 'working' && <Spinner className="absolute right-0 top-0 h-2.5 w-2.5" />}
        {(state === 'answer' || state === 'failed' || state === 'approval') && (
          <span
            aria-hidden
            className={cn('absolute right-0.5 top-0 h-2.5 w-2.5 rounded-full border-2 border-surface', state === 'answer' ? 'bg-primary' : state === 'failed' ? 'bg-destructive' : 'bg-warning')}
          />
        )}
      </Button>
    </>
  );
}

function ConversationTitle({ detail, fallback }: { detail: AssistantConversationDetail | null; fallback: string }) {
  const t = useT();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState('');
  const rename = useMutation({
    mutationFn: (value: string) => api.patch(`/assistant/conversations/${detail!.conversation.id}`, { title: value }),
    onSuccess: () => { setEditing(false); void qc.invalidateQueries({ queryKey: ['assistant'] }); void qc.invalidateQueries({ queryKey: ASSISTANT_SEARCH_KEY }); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('assistant.failedToSend')),
  });
  const name = detail ? (detail.conversation.title || detail.conversation.preview || t('assistant.untitled')) : fallback;
  if (editing && detail) {
    return (
      <form className="min-w-0 flex-1" onSubmit={(e) => { e.preventDefault(); if (title.trim()) rename.mutate(title.trim()); }}>
        <Input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} onBlur={() => setEditing(false)} aria-label={t('assistant.rename')} className="h-7 text-[13px]" />
      </form>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <h2 className="min-w-0 truncate text-[13px] font-semibold">{name}</h2>
      {detail && (
        <button type="button" aria-label={t('assistant.rename')} onClick={() => { setTitle(detail.conversation.title || detail.conversation.preview); setEditing(true); }} className="shrink-0 rounded p-0.5 text-faint hover:bg-muted hover:text-foreground">
          <Pencil size={11} />
        </button>
      )}
    </div>
  );
}

function Thread({ conversationId, detail, loading, foundId, unseen, sending, fromList, closing }: {
  conversationId: string | null; detail: AssistantConversationDetail | null; loading: boolean;
  /** The message a search opened it at. */
  foundId: string | null;
  /** It has an answer the person has not seen. */
  unseen: boolean;
  /** A message is on its way from its composer. */
  sending: boolean;
  /** Opened from the list: the focus of its row comes here. */
  fromList: boolean;
  closing: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const contentRef = useRef<HTMLDivElement>(null);
  const origins = useMemo(() => [appOrigin()], []);
  const messages = detail?.messages ?? [];
  const active = detail?.conversation.activeRun ?? null;
  const ready = !loading && !!detail;
  const atEnd = useThreadScroll({
    content: contentRef, conversationId, ready, unseen, messageId: foundId,
    sending,
  });

  // Not to the composer, whose keyboard would cover a phone; and not if the focus went elsewhere meanwhile.
  useEffect(() => {
    if (!ready || !fromList || !focusIsLost()) return;
    const body = contentRef.current;
    const found = foundId ? body?.querySelector<HTMLElement>(`[data-message="${CSS.escape(foundId)}"]`) : null;
    (found ?? body)?.focus({ preventScroll: true });
  }, [ready, fromList, foundId]);

  // An answer is read once the end of the thread was on screen: the launcher stops announcing it, here and on the
  // person's other devices. Opened far above, at what a search found, it stays news until they come down to it.
  // It says how far it was read, so an answer that lands meanwhile stays news.
  const unreadUpTo = atEnd && !closing && detail?.conversation.unread ? messages.filter((m) => m.role === 'assistant').at(-1)?.id : undefined;
  useEffect(() => {
    if (!unreadUpTo) return;
    const read = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', read);
      api.post(`/assistant/conversations/${conversationId}/read`, { upTo: unreadUpTo }).then(() => qc.invalidateQueries({ queryKey: ['assistant'] })).catch(() => {});
    };
    document.addEventListener('visibilitychange', read);
    read();
    return () => document.removeEventListener('visibilitychange', read);
  }, [unreadUpTo, conversationId, qc]);

  if (!conversationId) {
    return (
      <div className="px-3">
        <Noticed />
        <EmptyState icon={<AssistantMark size={20} />} title={t('assistant.emptyTitle')} hint={t('assistant.emptyHint')} action={<span className="hidden text-[11px] text-faint sm:inline"><Kbd>{MOD}</Kbd> <Kbd>J</Kbd></span>} />
      </div>
    );
  }
  if (loading || !detail) return <div className="space-y-2 p-3">{[0, 1].map((i) => <Skeleton key={i} className="h-12" />)}</div>;

  const proposalsOf = (runId: string | null) => detail.proposals.filter((p) => p.runId && p.runId === runId);
  const shownRuns = new Set([...messages.filter((m) => m.role === 'assistant').map((m) => m.runId), active?.id ?? null]);
  const loose = detail.proposals.filter((p) => !shownRuns.has(p.runId));

  return (
    <div ref={contentRef} tabIndex={-1} className="space-y-3 p-3 outline-none">
      {messages.map((m) => (
        <div key={m.id} data-message={m.id} tabIndex={m.id === foundId ? -1 : undefined} className={cn(m.id === foundId && '-mx-1.5 rounded-md bg-primary/10 px-1.5 py-1')}>
          <MessageRow message={m} origins={origins} />
          {m === messages.at(-1) && !active && m.meta.toConfirm?.map((s) => (
            <AskedSkill key={s.id} id={s.id} conversationId={conversationId} page={messages.filter((x) => x.role === 'user').at(-1)?.page ?? null} />
          ))}
          {m.role === 'assistant' && proposalsOf(m.runId).map((p) => (
            <div key={p.id} className="mt-2 rounded-md border border-border bg-card"><ProposalCard proposal={p} /></div>
          ))}
        </div>
      ))}
      {active && conversationId && <LiveTurn conversationId={conversationId} runId={active.id} status={active.status} origins={origins} />}
      {active && proposalsOf(active.id).map((p) => (
        <div key={p.id} className="rounded-md border border-border bg-card"><ProposalCard proposal={p} /></div>
      ))}
      {loose.map((p) => <div key={p.id} className="rounded-md border border-border bg-card"><ProposalCard proposal={p} /></div>)}
    </div>
  );
}

/** Today's suggestions, above a new conversation; the rest are in Inbox. */
function Noticed() {
  const t = useT();
  const ctx = useAssistant()!;
  const data = useSuggestions().data;
  const state = useFolded();
  // Being discussed: the conversation is about that one, and the list would only push it down.
  if (ctx.page && 'entityType' in ctx.page && ctx.page.entityType === 'suggestion') return null;
  if (!data || data.today.length + state.folded.length === 0) return null;
  return (
    <section className="pt-3">
      <h3 className="mb-1.5 text-xs font-semibold text-muted-foreground">{t('suggestion.section')}</h3>
      <SuggestionList items={data.today} state={state} today />
      {data.moreTotal > 0 && (
        <Link to="/inbox" onClick={() => { if (ctx.mode !== 'docked') ctx.close(); }} className="mt-1.5 inline-block text-xs text-muted-foreground hover:text-foreground hover:underline">
          {t('assistant.noticedMore').replace('{n}', String(data.moreTotal))}
        </Link>
      )}
    </section>
  );
}

/** A skill the person asked for in words and has not read yet; Run sends it on the page they asked from. */
function AskedSkill({ id, conversationId, page }: { id: string; conversationId: string; page: AssistantPage | null }) {
  const t = useT();
  const qc = useQueryClient();
  const skill = useSkills().data?.find((s) => s.id === id);
  const run = useMutation({
    mutationFn: (s: SkillView) => api.post(`/assistant/conversations/${conversationId}/messages`, messageBody({ message: '', skill: pickedSkill(s), page })),
    onError: (e, s) => toast.error(skillRefusalText(t, e, s.name) ?? (e instanceof ApiError ? e.message : t('assistant.failedToSend'))),
    onSettled: () => qc.invalidateQueries({ queryKey: ['assistant'] }),
  });
  if (!skill || run.isPending || run.isSuccess || (!skill.needsConfirm && !run.isError)) return null;
  return <SkillConfirmCard key={skill.version} skill={skill} onRun={() => run.mutate(skill)} />;
}

/** A skill by its name, and whose it is when it is somebody else's: picked for a message, run by one, or followed in an answer. */
function SkillChip({ name, by, children }: { name: string; by?: string | null; children?: ReactNode }) {
  const t = useT();
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-primary/10 px-1.5 py-0.5 text-xs font-medium text-primary" title={fill(t('skill.used'), { name })}>
      <BookmarkCheck size={12} aria-hidden className="shrink-0" />
      <span className="sr-only">{fill(t('skill.used'), { name: '' })}</span>
      <span className="min-w-0 truncate">{name}{by && <span className="font-normal"> · {fill(t('skill.by'), { name: by })}</span>}</span>
      {children}
    </span>
  );
}

function MessageRow({ message: m, origins }: { message: AssistantMessage; origins: string[] }) {
  const t = useT();
  if (m.role === 'user') {
    return (
      <div className="ml-8 flex flex-col items-end">
        <div className={cn('flex max-w-full flex-col items-start gap-1 rounded-lg bg-muted px-3 py-2 text-[13px]', m.status === 'cancelled' && 'opacity-60')}>
          {m.meta.quote && <Quote quote={m.meta.quote} />}
          {m.meta.skill && <SkillChip name={m.meta.skill.name} by={m.meta.skill.by} />}
          {m.text && <p className="max-w-full whitespace-pre-wrap break-words">{m.text}</p>}
        </div>
        {m.status === 'queued' && <span className="mt-0.5 text-[11px] text-faint">{t('assistant.queued')}</span>}
        {m.status === 'cancelled' && <span className="mt-0.5 text-[11px] text-faint">{t('assistant.notSent')}</span>}
      </div>
    );
  }
  if (m.role === 'notice') {
    if (m.meta.kind === 'not_started') {
      const reason = m.meta.reason ? refusalText(t, { reason: m.meta.reason, message: m.text, limit: m.meta.limit }) : m.text;
      return (
        <p role="status" className="rounded-md border border-warning/40 bg-warning/5 px-2.5 py-1.5 text-[11px]">
          {t('assistant.notice.notStarted')} {reason}
        </p>
      );
    }
    return (
      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <ShieldAlert size={12} aria-hidden className="shrink-0" />
        {t(`assistant.notice.${m.meta.status ?? 'approved'}`)}
      </p>
    );
  }
  return (
    <div className="text-[13px]">
      {!!m.meta.skills?.length && <div className="mb-1.5 flex flex-wrap gap-1">{m.meta.skills.map((s) => <SkillChip key={s.id} name={s.name} by={s.by} />)}</div>}
      {m.text && <RichText doc={answerDoc(m.text, origins)} />}
      {m.status === 'failed' && <p className="mt-1 text-xs text-destructive">{t('assistant.failed')}{m.error ? `: ${m.error}` : ''}</p>}
      {m.status === 'cancelled' && <p className="mt-1 text-xs text-faint">{t('assistant.stopped')}</p>}
    </div>
  );
}

/** Somebody else's words, passed on from a messenger. */
function Quote({ quote }: { quote: AssistantQuote }) {
  const t = useT();
  return (
    <blockquote className="border-l-2 border-border-strong pl-2 text-muted-foreground">
      <p className="text-[11px] text-faint">{t(`assistant.quote.${quote.how}${quote.from ? '' : 'Anon'}`).replace('{name}', quote.from ?? '')}</p>
      <p className="line-clamp-6 whitespace-pre-wrap break-words">{quote.text}</p>
    </blockquote>
  );
}

function ActivityRow({ line }: { line: ActivityLine }) {
  const t = useT();
  const Icon = line.kind === 'read' ? Eye : line.kind === 'destructive' ? ShieldAlert : line.kind === 'write' ? Pencil : Wrench;
  return (
    <li className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <Icon size={11} aria-hidden className="shrink-0" />
      <span className="min-w-0 truncate">{t(`assistant.tool.${line.tool}`, line.title)}{line.count > 1 ? ` ×${line.count}` : ''}</span>
      {line.failed > 0 && <span className="text-destructive">({line.failed} ✕)</span>}
    </li>
  );
}

/** The turn as it runs: its tool calls in a few lines, and the text written so far. */
function LiveTurn({ conversationId, runId, status, origins }: { conversationId: string; runId: string; status: string; origins: string[] }) {
  const t = useT();
  const eventsQ = useAssistantTurnEvents(conversationId, runId);
  const events = eventsQ.data ?? [];
  const lines = activityLines(events);
  const textSoFar = streamingText(events);
  // Not started: other turns have the places (two at once per person), or Claude's limit is reached.
  const waits = status === 'queued' || status === 'waiting_quota';
  return (
    <div className="space-y-1.5 text-[13px]" aria-live="polite">
      {lines.length > 0 && <ul className="space-y-0.5">{lines.map((l, i) => <ActivityRow key={`${l.tool}-${i}`} line={l} />)}</ul>}
      {textSoFar && <RichText doc={answerDoc(textSoFar, origins)} />}
      <p className="flex items-center gap-1.5 text-[11px] text-faint">{waits ? <Clock size={12} aria-hidden /> : <Spinner className="h-3 w-3" />} {t(waits ? waitingKey(status) : 'assistant.working')}</p>
    </div>
  );
}
