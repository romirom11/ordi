import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle, Activity, CheckCircle2, ListTodo, Receipt, Handshake,
  FolderKanban, CheckSquare, MessageSquare, Users, Building2, BookText, Clock,
  CalendarRange, User as UserIcon, Rocket, ChevronRight, X, Cake, Sun, CalendarDays,
} from 'lucide-react';
import { api, qs } from '../lib/api';
import { useNavigate, useOpen } from '../lib/router';
import { useMe, useCan } from '../lib/auth';
import { usePageTitle } from '../lib/tabs';
import { Avatar, Card, Kbd, PageHeader, Skeleton, EmptyState, PriorityIcon, ProgressBar, appLocale, fmtDate, fmtRelative, cn } from '../components/ui';
import { QueryFeedback } from '../components/QueryFeedback';
import { QuickCreateTask } from '../components/QuickCreateTask';
import { useUsersLookup, type AssistantStatus } from '../lib/queries';
import { useSolo } from '../lib/solo';
import { AgentWorkMark, type TaskAgent } from '../components/task/Delegation';
import { buildConnections, type AgentToken, type OwnToken } from '../components/settings/connections';
import { extendDict, useT } from '../lib/i18n';

extendDict({
  en: {
    'dashboard.myOpenTasks': 'My open tasks',
    'dashboard.salesDue': 'Sales due today',
    'dashboard.salesOverdue': 'Sales overdue',
    'dashboard.activeDealsValue': 'Active deals value',
    'dashboard.outstanding': 'Outstanding',
    'dashboard.you': 'You',
    'dashboard.teamUpcoming': 'Team, next two weeks',
    'dashboard.openCalendar': 'Open calendar',
    'dashboard.teamQuiet': 'No absences, birthdays or holidays ahead.',
    'dashboard.today': 'Today',
    'dashboard.tomorrow': 'Tomorrow',
    'dashboard.until': 'until {date}',
    'dashboard.pendingApproval': 'pending approval',
    'dashboard.birthday': 'Birthday',
    'dashboard.noDeals': 'No open deals',
    'dashboard.noDealsHint': 'Deals in progress will show up here.',
    'onboarding.title': 'Getting started',
    'onboarding.subtitle': 'A few steps to make ordi yours.',
    'onboarding.project': 'Create your first project',
    'onboarding.task': 'Create a task',
    'onboarding.taskHint': 'Press',
    'onboarding.team': 'Invite your team',
    'onboarding.client': 'Add your first client',
    'onboarding.connect': 'Connect Claude or another MCP client',
    'onboarding.rate': 'Set an hourly rate',
    'dashboard.subtitleSolo': 'Your work at a glance',
    'dashboard.openTasks': 'Open tasks',
    'dashboard.noTasksSolo': 'No open tasks. Press C to add one.',
    'activity.phrase.solo_mode_on': 'switched the workspace to solo mode',
    'activity.phrase.solo_mode_off': 'switched the workspace back to a team',
    'onboarding.progress': '{done} of {total} done',
    'activity.verb.created': 'created',
    'activity.verb.updated': 'updated',
    'activity.verb.deleted': 'deleted',
    'activity.verb.viewed': 'viewed',
    'activity.verb.member_added': 'added a member to',
    'activity.verb.member_removed': 'removed a member from',
    'activity.verb.status_changed': 'changed the status of',
    'activity.verb.stage_changed': 'moved',
    'activity.verb.payment_recorded': 'recorded a payment on',
    'activity.verb.moved': 'moved',
    'activity.verb.reassigned': 'handed over',
    'activity.verb.archived': 'archived',
    'activity.verb.restored': 'restored',
    'activity.verb.published': 'published',
    'activity.verb.commented': 'commented on',
    'activity.verb.accepted': 'accepted',
    'activity.verb.declined': 'declined',
    'activity.verb.sent': 'sent',
    'activity.verb.marked_sent': 'marked as sent',
    'activity.verb.credit_note_created': 'added a credit note to',
    'activity.verb.credit_note_deleted': 'removed a credit note from',
    'activity.verb.payment_deleted': 'removed a payment from',
    'activity.verb.paid': 'paid',
    'activity.verb.desktop.authorize': 'signed in to the desktop app as',
    'activity.verb.oauth.authorize': 'authorized an MCP client as',
    'activity.verb.invite_revoked': 'revoked an invitation for',
    'activity.verb.role_changed': 'changed the role of',
    'activity.verb.deactivated': 'deactivated',
    'activity.verb.totp_enabled': 'enabled two-factor auth for',
    'activity.verb.totp_disabled': 'disabled two-factor auth for',
    'activity.phrase.mail_senders_updated': 'changed the mail senders',
    'activity.phrase.integrations_config_updated': 'changed the integration settings',
    'activity.phrase.portal_updated': 'changed a client\'s portal',
    'activity.phrase.portal_token_rotated': 'replaced the link to a client\'s portal',
    'activity.phrase.client_page_added': 'showed a project on the client\'s page',
    'activity.phrase.client_page_removed': 'took a project off the client\'s page',
    'activity.phrase.client_note_set': 'wrote a note for the client',
    'activity.phrase.client_note_removed': 'removed the note for the client',
    'activity.phrase.budget_set': 'changed a project\'s budget',
    'activity.phrase.budget_removed': 'removed a project\'s budget',
    'activity.phrase.change_order_accepted': 'recorded that the client accepted a change order',
    'activity.phrase.code_review_requested': 'asked for a review of a pull request',
    'activity.phrase.code_review_sent_to_author': 'sent a review to the agent that wrote the pull request',
    'activity.phrase.code_review_settings_updated': 'changed the code review settings',
    'activity.phrase.linked': 'connected a messenger account',
    'activity.phrase.unlinked': 'disconnected a messenger account',
    'activity.verb.payment_updated': 'corrected a payment on',
    'activity.verb.reminded': 'sent a reminder about',
    'activity.verb.canceled': 'canceled',
    'activity.verb.applied': 'applied',
    'activity.noun.project_rate': 'a project rate',
    'activity.noun.workspace': 'the workspace',
    'activity.noun.task': 'a task',
    'activity.noun.project': 'a project',
    'activity.noun.deal': 'a deal',
    'activity.noun.invoice': 'an invoice',
    'activity.noun.quote': 'a quote',
    'activity.noun.client_request': 'a client\'s request',
    'activity.noun.recurring_invoice': 'a recurring invoice',
    'activity.noun.expense': 'an expense',
    'activity.noun.credit_note': 'a credit note',
    'activity.noun.contact': 'a contact',
    'activity.noun.company': 'a client',
    'activity.noun.note': 'a note',
    'activity.noun.comment': 'a comment',
    'activity.noun.employee': 'an employee profile',
    'activity.noun.leave_request': 'a leave request',
    'activity.noun.applicant': 'an applicant',
    'activity.noun.job_opening': 'a job opening',
    'activity.noun.allocation': 'an allocation',
    'activity.noun.time_entry': 'a time entry',
    'activity.noun.compensation': 'compensation',
    'activity.noun.kb_page': 'a knowledge page',
    'activity.noun.kb_space': 'a knowledge space',
    'activity.noun.kb_page_comment': 'a page comment',
    'activity.noun.cycle': 'a cycle',
    'activity.noun.user': 'a user',
    'activity.noun.custom_field': 'a custom field',
    'activity.noun.attachment': 'a file',
  },
  uk: {
    'dashboard.myOpenTasks': 'Мої відкриті задачі',
    'dashboard.activeDealsValue': 'Сума активних угод',
    'dashboard.salesDue': 'Продажі на сьогодні',
    'dashboard.salesOverdue': 'Продажі прострочено',
    'dashboard.outstanding': 'Заборгованість',
    'dashboard.you': 'Ви',
    'dashboard.teamUpcoming': 'Команда: найближчі два тижні',
    'dashboard.openCalendar': 'Відкрити календар',
    'dashboard.teamQuiet': 'Попереду без відсутностей, ДР і свят.',
    'dashboard.today': 'Сьогодні',
    'dashboard.tomorrow': 'Завтра',
    'dashboard.until': 'до {date}',
    'dashboard.pendingApproval': 'очікує погодження',
    'dashboard.birthday': 'День народження',
    'dashboard.noDeals': 'Немає відкритих угод',
    'dashboard.noDealsHint': 'Угоди в роботі зʼявляться тут.',
    'onboarding.title': 'Початок роботи',
    'onboarding.subtitle': 'Кілька кроків, щоб зробити ordi своїм.',
    'onboarding.project': 'Створіть перший проєкт',
    'onboarding.task': 'Створіть задачу',
    'onboarding.taskHint': 'Натисніть',
    'onboarding.team': 'Запросіть команду',
    'onboarding.client': 'Додайте першого клієнта',
    'onboarding.connect': 'Підключіть Claude чи інший MCP-клієнт',
    'onboarding.rate': 'Вкажіть погодинну ставку',
    'dashboard.subtitleSolo': 'Ваша робота на одному екрані',
    'dashboard.openTasks': 'Відкриті задачі',
    'dashboard.noTasksSolo': 'Немає відкритих задач. Натисніть C, щоб додати.',
    'activity.phrase.solo_mode_on': 'перемкнув(ла) простір на соло-режим',
    'activity.phrase.solo_mode_off': 'повернув(ла) простір до командного',
    'activity.phrase.solo_mode_on.you': 'перемкнули простір на соло-режим',
    'activity.phrase.solo_mode_off.you': 'повернули простір до командного',
    'onboarding.progress': 'Виконано {done} з {total}',
    'activity.verb.created': 'створено',
    'activity.verb.updated': 'оновлено',
    'activity.verb.deleted': 'видалено',
    'activity.verb.viewed': 'переглянуто',
    'activity.verb.member_added': 'додано учасника до',
    'activity.verb.member_removed': 'вилучено учасника з',
    'activity.verb.status_changed': 'змінено статус',
    'activity.verb.stage_changed': 'переміщено',
    'activity.verb.payment_recorded': 'зафіксовано платіж за',
    'activity.verb.desktop.authorize': 'вхід у десктопний застосунок як',
    'activity.verb.oauth.authorize': 'надано доступ MCP-клієнту як',
    'activity.verb.invite_revoked': 'скасовано запрошення для',
    'activity.verb.role_changed': 'змінено роль',
    'activity.verb.deactivated': 'деактивовано',
    'activity.verb.totp_enabled': 'увімкнено двофакторний вхід для',
    'activity.verb.totp_disabled': 'вимкнено двофакторний вхід для',
    'activity.phrase.mail_senders_updated': 'змінено поштових відправників',
    'activity.phrase.mail_senders_updated.you': 'змінили поштових відправників',
    'activity.phrase.integrations_config_updated': 'змінено налаштування інтеграцій',
    'activity.phrase.integrations_config_updated.you': 'змінили налаштування інтеграцій',
    'activity.phrase.portal_updated': 'змінено портал клієнта',
    'activity.phrase.portal_updated.you': 'змінили портал клієнта',
    'activity.phrase.portal_token_rotated': 'замінено посилання на портал клієнта',
    'activity.phrase.portal_token_rotated.you': 'замінили посилання на портал клієнта',
    'activity.phrase.client_page_added': 'показано проєкт на сторінці клієнта',
    'activity.phrase.client_page_added.you': 'показали проєкт на сторінці клієнта',
    'activity.phrase.client_page_removed': 'прибрано проєкт зі сторінки клієнта',
    'activity.phrase.client_page_removed.you': 'прибрали проєкт зі сторінки клієнта',
    'activity.phrase.client_note_set': 'написано нотатку для клієнта',
    'activity.phrase.client_note_set.you': 'написали нотатку для клієнта',
    'activity.phrase.client_note_removed': 'прибрано нотатку для клієнта',
    'activity.phrase.client_note_removed.you': 'прибрали нотатку для клієнта',
    'activity.phrase.budget_set': 'змінено бюджет проєкту',
    'activity.phrase.budget_set.you': 'змінили бюджет проєкту',
    'activity.phrase.budget_removed': 'прибрано бюджет проєкту',
    'activity.phrase.budget_removed.you': 'прибрали бюджет проєкту',
    'activity.phrase.change_order_accepted': 'записано, що клієнт прийняв зміну до проєкту',
    'activity.phrase.change_order_accepted.you': 'записали, що клієнт прийняв зміну до проєкту',
    'activity.phrase.code_review_requested': 'запитано перевірку пулреквеста',
    'activity.phrase.code_review_requested.you': 'попросили перевірити пулреквест',
    'activity.phrase.code_review_sent_to_author': 'надіслано ревʼю агентові, який написав пулреквест',
    'activity.phrase.code_review_sent_to_author.you': 'надіслали ревʼю агентові, який написав пулреквест',
    'activity.phrase.code_review_settings_updated': 'змінено налаштування код-ревʼю',
    'activity.phrase.code_review_settings_updated.you': 'змінили налаштування код-ревʼю',
    'activity.phrase.linked': 'підключено акаунт месенджера',
    'activity.phrase.linked.you': 'підключили акаунт месенджера',
    'activity.phrase.unlinked': 'відʼєднано акаунт месенджера',
    'activity.phrase.unlinked.you': 'відʼєднали акаунт месенджера',
    'activity.verb.payment_updated': 'виправлено платіж за',
    'activity.verb.payment_updated.you': 'виправили платіж за',
    'activity.verb.reminded': 'надіслано нагадування про',
    'activity.verb.reminded.you': 'надіслали нагадування про',
    'activity.verb.canceled': 'скасовано',
    'activity.verb.canceled.you': 'скасували',
    'activity.verb.applied': 'застосовано',
    'activity.verb.applied.you': 'застосували',
    'activity.noun.project_rate': 'ставку проєкту',
    'activity.noun.workspace': 'воркспейс',
    'activity.verb.accepted': 'прийнято',
    'activity.verb.declined': 'відхилено',
    'activity.verb.payment_recorded.you': 'зафіксували платіж за',
    'activity.verb.moved': 'переміщено',
    'activity.verb.reassigned': 'передано іншому виконавцю',
    'activity.verb.archived': 'архівовано',
    'activity.verb.restored': 'відновлено',
    'activity.verb.published': 'опубліковано',
    'activity.verb.commented': 'прокоментовано',
    'activity.verb.sent': 'надіслано',
    'activity.verb.marked_sent': 'позначено надісланим',
    'activity.verb.credit_note_created': 'додано кредит-ноту до',
    'activity.verb.credit_note_deleted': 'видалено кредит-ноту з',
    'activity.verb.payment_deleted': 'видалено платіж за',
    'activity.verb.paid': 'оплачено',
    // 2nd-person forms used after the "Ви" prefix ("Ви створили…").
    'activity.verb.created.you': 'створили',
    'activity.verb.updated.you': 'оновили',
    'activity.verb.deleted.you': 'видалили',
    'activity.verb.viewed.you': 'переглянули',
    'activity.verb.member_added.you': 'додали учасника до',
    'activity.verb.member_removed.you': 'вилучили учасника з',
    'activity.verb.status_changed.you': 'змінили статус',
    'activity.verb.stage_changed.you': 'перемістили',
    'activity.verb.moved.you': 'перемістили',
    'activity.verb.archived.you': 'архівували',
    'activity.verb.restored.you': 'відновили',
    'activity.verb.published.you': 'опублікували',
    'activity.verb.commented.you': 'прокоментували',
    'activity.verb.sent.you': 'надіслали',
    'activity.verb.marked_sent.you': 'позначили надісланим',
    'activity.verb.credit_note_created.you': 'додали кредит-ноту до',
    'activity.verb.credit_note_deleted.you': 'видалили кредит-ноту з',
    'activity.verb.payment_deleted.you': 'видалили платіж за',
    'activity.verb.paid.you': 'оплатили',
    'activity.noun.task': 'задачу',
    'activity.noun.project': 'проєкт',
    'activity.noun.deal': 'угоду',
    'activity.noun.invoice': 'рахунок',
    'activity.noun.quote': 'пропозицію',
    'activity.noun.client_request': 'запит клієнта',
    'activity.noun.recurring_invoice': 'повторюваний рахунок',
    'activity.noun.expense': 'витрату',
    'activity.noun.credit_note': 'кредит-ноту',
    'activity.noun.contact': 'контакт',
    'activity.noun.company': 'клієнта',
    'activity.noun.note': 'нотатку',
    'activity.noun.comment': 'коментар',
    'activity.noun.employee': 'профіль співробітника',
    'activity.noun.leave_request': 'запит на відпустку',
    'activity.noun.applicant': 'кандидата',
    'activity.noun.job_opening': 'вакансію',
    'activity.noun.allocation': 'алокацію',
    'activity.noun.time_entry': 'запис часу',
    'activity.noun.compensation': 'компенсацію',
    'activity.noun.kb_page': 'сторінку бази знань',
    'activity.noun.kb_space': 'простір бази знань',
    'activity.noun.kb_page_comment': 'коментар до сторінки',
    'activity.noun.cycle': 'цикл',
    'activity.noun.user': 'користувача',
    'activity.noun.custom_field': 'кастомне поле',
    'activity.noun.attachment': 'файл',
  },
});

const ONBOARDING_HINT_KEY = 'ordi:hint:onboarding-checklist';

interface OnboardingItem {
  key: string;
  label: string;
  done: boolean;
  onClick?: () => void;
  hint?: ReactNode;
}

/** Non-interactive Checkbox-style circle: draws a check when done, faint ring otherwise. */
function CheckCircle({ done }: { done: boolean }) {
  return (
    <span
      className={cn(
        'grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border transition-colors duration-150',
        done ? 'border-success bg-success/15' : 'border-border-strong bg-transparent',
      )}
    >
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden>
        <path
          d="M2.5 6.5L5 9L9.5 3.5"
          stroke="hsl(var(--success))" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
          style={{
            strokeDasharray: 12,
            strokeDashoffset: done ? 0 : 12,
            transition: 'stroke-dashoffset var(--duration-medium) var(--ease-smooth-out)',
          }}
        />
      </svg>
    </span>
  );
}

function OnboardingChecklist({ hasTasks }: { hasTasks: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const can = useCan();
  const solo = useSolo();
  const canCrm = can('crm.read');
  // Setup steps are the admin's homework – a member can complete none of them.
  const isAdmin = can('settings.manage');
  const [dismissed, setDismissed] = useState(() => {
    try { return localStorage.getItem(ONBOARDING_HINT_KEY) === '1'; } catch { return false; }
  });
  const [leaving, setLeaving] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);

  const projectsQ = useQuery({
    queryKey: ['onboarding', 'projects'],
    queryFn: () => api.get<{ data: { id: string }[] }>('/projects').then((r) => r.data),
    enabled: !dismissed,
    staleTime: 60_000,
  });
  const usersQ = useQuery({
    queryKey: ['onboarding', 'users'],
    queryFn: () => api.get<{ data: unknown[] }>('/users/lookup').then((r) => r.data),
    enabled: !dismissed,
    staleTime: 60_000,
  });
  const companiesQ = useQuery({
    queryKey: ['onboarding', 'companies'],
    queryFn: () => api.get<{ data: unknown[] }>('/companies').then((r) => r.data),
    enabled: !dismissed && canCrm,
    staleTime: 60_000,
  });

  // A person alone gets their own two steps in place of the team and client ones.
  const projectIds = (projectsQ.data ?? []).slice(0, 10).map((p) => p.id);
  const soloQ = useQuery({
    queryKey: ['onboarding', 'solo', projectIds],
    queryFn: async () => {
      const [own, mine, assistant, ...rates] = await Promise.all([
        api.get<{ data: OwnToken[] }>('/auth/tokens'),
        api.get<{ agent: { tokens?: AgentToken[] } | null }>('/my-agent').catch(() => null),
        api.get<AssistantStatus>('/assistant').catch(() => null),
        ...projectIds.map((projectId) => api.get<{ data: unknown[] }>(`/time/rates${qs({ projectId })}`)),
      ]);
      return {
        // A client of the person or of their own agent, or Claude through the assistant.
        connected: buildConnections(own.data, mine?.agent?.tokens ?? []).length > 0 || (!!assistant && assistant.refusal?.reason !== 'no_credential' && assistant.enabled),
        hasRate: rates.some((r) => r.data.length > 0),
      };
    },
    enabled: !dismissed && isAdmin && solo && projectsQ.isSuccess,
    retry: false,
  });

  const settled = projectsQ.isSuccess && usersQ.isSuccess && (!canCrm || companiesQ.isSuccess) && (!solo || !soloQ.isLoading);
  if (!isAdmin || dismissed || !settled) return null;

  const items: OnboardingItem[] = [
    {
      key: 'project',
      label: t('onboarding.project'),
      done: (projectsQ.data?.length ?? 0) > 0,
      onClick: () => navigate('/projects'),
    },
    {
      key: 'task',
      label: t('onboarding.task'),
      done: hasTasks,
      onClick: () => (projectsQ.data?.length ?? 0) > 0 ? setQuickOpen(true) : navigate('/projects'),
      hint: <span className="flex items-center gap-1 text-xs text-faint">{t('onboarding.taskHint')} <Kbd>C</Kbd></span>,
    },
  ];
  if (solo) {
    items.push(
      {
        key: 'connect',
        label: t('onboarding.connect'),
        done: soloQ.data?.connected ?? false,
        onClick: () => navigate('/profile/connections'),
      },
      {
        key: 'rate',
        label: t('onboarding.rate'),
        done: soloQ.data?.hasRate ?? false,
        onClick: () => navigate(projectIds[0] ? `/projects/${projectIds[0]}?section=settings` : '/projects'),
      },
    );
  } else {
    items.push({
      key: 'team',
      label: t('onboarding.team'),
      done: (usersQ.data?.length ?? 0) > 1,
      onClick: () => navigate('/settings/users'),
    });
  }
  if (canCrm && !solo) {
    items.push({
      key: 'client',
      label: t('onboarding.client'),
      done: (companiesQ.data?.length ?? 0) > 0,
      onClick: () => navigate('/crm/companies'),
    });
  }

  const total = items.length;
  const doneCount = items.filter((i) => i.done).length;
  // Fully done = gone for good; `>= 4` never fired for workspaces without CRM.
  if (doneCount >= total) return null;

  const dismiss = () => {
    try { localStorage.setItem(ONBOARDING_HINT_KEY, '1'); } catch { /* private mode */ }
    setLeaving(true);
    window.setTimeout(() => setDismissed(true), 150);
  };

  return (
    <><QuickCreateTask open={quickOpen} onClose={() => setQuickOpen(false)} /><div
      className={cn(
        'anim-pop-in overflow-hidden rounded-lg border border-primary/15 bg-primary/5',
        'transition-[opacity,transform] duration-[150ms] ease-smooth-out',
        leaving && 'scale-[0.98] opacity-0',
      )}
    >
      <div className="flex items-start justify-between gap-3 px-4 pt-3.5">
        <div className="flex items-start gap-2.5">
          <span className="mt-px shrink-0 text-primary"><Rocket size={16} /></span>
          <div>
            <div className="text-sm font-semibold">{t('onboarding.title')}</div>
            <div className="text-xs text-muted-foreground">{t('onboarding.subtitle')}</div>
          </div>
        </div>
        <button
          aria-label={t('hint.dismiss')}
          onClick={dismiss}
          className="-mr-1 grid h-5 w-5 shrink-0 place-items-center rounded text-faint transition-colors duration-150 hover:bg-primary/10 hover:text-foreground"
        >
          <X size={12} />
        </button>
      </div>

      <div className="mt-3 flex items-center gap-2 px-4">
        <div className="flex-1"><ProgressBar value={(doneCount / total) * 100} color="hsl(var(--success))" /></div>
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
          {t('onboarding.progress').replace('{done}', String(doneCount)).replace('{total}', String(total))}
        </span>
      </div>

      <div className="mt-2 pb-2">
        {items.map((item, i) => {
          const clickable = !item.done && !!item.onClick;
          return (
            <button
              key={item.key}
              type="button"
              onClick={clickable ? item.onClick : undefined}
              disabled={!clickable}
              style={{ ['--i' as string]: Math.min(i, 10) }}
              className={cn(
                'row-enter flex w-full items-center gap-2.5 px-4 py-2 text-left text-[13px]',
                clickable ? 'transition-colors duration-150 hover:bg-primary/5' : 'cursor-default',
              )}
            >
              <CheckCircle done={item.done} />
              <span className={cn('flex-1 truncate', item.done && 'text-muted-foreground line-through')}>{item.label}</span>
              {!item.done && item.hint}
              {clickable && <ChevronRight size={14} className="shrink-0 text-faint" />}
            </button>
          );
        })}
      </div>
    </div>
    </>
  );
}

/* ───────────────────────── Types (snake_case: raw SQL rows) ───────────────────────── */

interface MeTask {
  id: string;
  title: string;
  due_date?: string | null;
  priority?: string;
  number?: number;
  project_id?: string;
  key?: string;
  category?: string;
  status_name?: string;
  ref?: string;
  agents?: TaskAgent[];
}
interface MeTasksResponse {
  overdue: MeTask[];
  today: MeTask[];
  week: MeTask[];
  later: MeTask[];
}
interface ActivityItem {
  id: string;
  entityType?: string;
  entityId?: string;
  actorId?: string | null;
  action?: string;
  createdAt?: string;
}
interface TeamEvent {
  kind: 'absence' | 'birthday' | 'holiday';
  date: string;
  name: string;
  endDate?: string;
  label?: string | null;
  status?: string;
  avatar?: string | null;
}

interface DashboardData {
  recentActivity?: ActivityItem[];
  projectCount?: number;
  /** Absences, holidays and birthdays for the next two weeks. */
  teamEvents?: TeamEvent[];
}

/* ───────────────────────── Team calendar widget ───────────────────────── */

const ABSENCE_COLORS = ['#6366f1', '#f59e0b', '#06b6d4', '#ec4899', '#a855f7', '#84cc16', '#f43f5e', '#22c55e'];
function absenceColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return ABSENCE_COLORS[Math.abs(h) % ABSENCE_COLORS.length]!;
}

function localDay(offset = 0): string {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function TeamUpcomingCard({ events }: { events: TeamEvent[] }) {
  const t = useT();
  const navigate = useNavigate();
  const today = localDay();
  const tomorrow = localDay(1);

  const byDate = new Map<string, TeamEvent[]>();
  for (const e of events) {
    const list = byDate.get(e.date);
    if (list) list.push(e); else byDate.set(e.date, [e]);
  }
  const dayLabel = (date: string) =>
    date === today ? t('dashboard.today')
      : date === tomorrow ? t('dashboard.tomorrow')
      : new Date(`${date}T00:00:00`).toLocaleDateString(appLocale(), { weekday: 'short', day: 'numeric', month: 'short' });

  return (
    <Card className="p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold"><CalendarDays size={14} /> {t('dashboard.teamUpcoming')}</h2>
        <button
          onClick={() => navigate('/people?tab=calendar')}
          className="text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          {t('dashboard.openCalendar')}
        </button>
      </div>
      {events.length === 0 ? (
        <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
          <CheckCircle2 size={16} className="text-primary" /> {t('dashboard.teamQuiet')}
        </div>
      ) : (
        <div className="space-y-2.5">
          {[...byDate.entries()].map(([date, list], gi) => (
            <div key={date} className="row-enter" style={{ ['--i' as string]: Math.min(gi, 10) }}>
              <div className={cn(
                'mb-1 text-[11px] font-semibold uppercase tracking-wide first-letter:uppercase',
                date === today ? 'text-primary' : 'text-faint',
              )}>
                {dayLabel(date)}
              </div>
              <div className="space-y-0.5">
                {list.map((e, i) => (
                  <div key={`${e.kind}-${e.name}-${i}`} className="flex items-center gap-2 rounded-md px-1.5 py-1 text-[13px]">
                    {e.kind === 'birthday' ? (
                      <Cake size={13} className="shrink-0 text-pink-500" />
                    ) : e.kind === 'holiday' ? (
                      <Sun size={13} className="shrink-0 text-warning" />
                    ) : (
                      <span
                        className={cn('h-2 w-2 shrink-0 rounded-full', e.status === 'pending' && 'border bg-transparent')}
                        style={e.status === 'pending'
                          ? { borderColor: absenceColor(e.label ?? '') }
                          : { backgroundColor: absenceColor(e.label ?? '') }}
                      />
                    )}
                    {(e.kind === 'birthday' || e.kind === 'absence') && e.avatar && (
                      <Avatar name={e.name} src={e.avatar} size={18} />
                    )}
                    <span className="min-w-0 truncate">{e.name}</span>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                      {e.kind === 'birthday' ? t('dashboard.birthday') : e.kind === 'absence' ? (e.label ?? '') : ''}
                      {e.kind === 'absence' && e.status === 'pending' ? ` · ${t('dashboard.pendingApproval')}` : ''}
                    </span>
                    {e.kind === 'absence' && e.endDate && e.endDate !== e.date && (
                      <span className="shrink-0 text-xs tabular-nums text-faint">
                        {t('dashboard.until').replace('{date}', fmtDate(e.endDate))}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

/* ───────────────────────── Helpers ───────────────────────── */

function taskRef(t: MeTask): string {
  if (t.ref) return t.ref;
  if (t.key && t.number != null) return `${t.key}-${t.number}`;
  return '';
}

const ACTIVITY_ICON: Record<string, ReactNode> = {
  task: <CheckSquare size={13} />,
  project: <FolderKanban size={13} />,
  deal: <Handshake size={13} />,
  invoice: <Receipt size={13} />,
  quote: <Receipt size={13} />,
  recurring_invoice: <Receipt size={13} />,
  expense: <Receipt size={13} />,
  credit_note: <Receipt size={13} />,
  contact: <UserIcon size={13} />,
  company: <Building2 size={13} />,
  note: <MessageSquare size={13} />,
  comment: <MessageSquare size={13} />,
  employee: <Users size={13} />,
  leave_request: <CalendarRange size={13} />,
  applicant: <Users size={13} />,
  job_opening: <Users size={13} />,
  allocation: <Users size={13} />,
  compensation: <Users size={13} />,
  kb_page: <BookText size={13} />,
  kb_space: <BookText size={13} />,
  kb_page_comment: <MessageSquare size={13} />,
  time_entry: <Clock size={13} />,
  cycle: <CalendarRange size={13} />,
  user: <UserIcon size={13} />,
};

function activityIcon(entityType?: string): ReactNode {
  return (entityType && ACTIVITY_ICON[entityType]) || <Activity size={13} />;
}

function humanize(s?: string): string {
  return (s ?? '').replace(/_/g, ' ').trim();
}

function activityText(a: ActivityItem, t: (k: string, fallback?: string) => string, isYou: boolean): string {
  const action = a.action || 'updated';
  const cap = (x: string) => (isYou ? x : x.charAt(0).toUpperCase() + x.slice(1));
  // Some actions read as a whole phrase rather than "verb + noun" (the noun's
  // grammatical case would differ per verb in Ukrainian).
  const phrase = (isYou && t(`activity.phrase.${action}.you`, '')) || t(`activity.phrase.${action}`, '');
  if (phrase) return cap(phrase);
  const base = t(`activity.verb.${action}`, humanize(action));
  // After a "You/Ви" prefix some locales need a different verb form.
  const verb = isYou ? t(`activity.verb.${action}.you`, base) : base;
  const noun = a.entityType ? t(`activity.noun.${a.entityType}`, humanize(a.entityType)) : '';
  const text = noun ? `${verb} ${noun}` : verb;
  // Standalone sentence starts with a capital; after "You " it stays lowercase.
  return cap(text);
}

/* ───────────────────────── Page ───────────────────────── */

export function DashboardPage() {
  const t = useT();
  const me = useMe();
  const navigate = useNavigate();
  const open = useOpen();
  // Tab/window title should say "Dashboard", not the greeting headline.
  // (Runs after PageHeader's registration, so this one wins.)
  usePageTitle(t('nav.dashboard'));

  const dash = useQuery<DashboardData>({
    queryKey: ['dashboard'],
    queryFn: () => api.get<DashboardData>('/dashboard'),
  });
  const meTasks = useQuery<MeTasksResponse>({
    queryKey: ['me', 'tasks'],
    queryFn: () => api.get<MeTasksResponse>('/me/tasks'),
  });
  const usersQ = useUsersLookup();
  const solo = useSolo();
  const subtitle = t(solo ? 'dashboard.subtitleSolo' : 'dashboard.subtitle');

  const isLoading = dash.isLoading || meTasks.isLoading;
  const firstName = me.user.name.split(' ')[0] ?? me.user.name;

  if (isLoading) {
    return (
      <div>
        <PageHeader title={`${t('dashboard.greeting')}, ${firstName}`} subtitle={subtitle} />
        <div className="launcher-gap space-y-4 p-6">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {[0, 1, 2].map((i) => <Skeleton key={i} className="h-[72px]" />)}
          </div>
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Skeleton className="h-64" />
            <Skeleton className="h-40" />
            <Skeleton className="h-56 xl:col-span-2" />
          </div>
        </div>
      </div>
    );
  }

  if ((dash.isError && dash.data === undefined) || (meTasks.isError && meTasks.data === undefined)) {
    return (
      <div>
        <PageHeader title={`${t('dashboard.greeting')}, ${firstName}`} subtitle={subtitle} />
        <div className="p-6"><QueryFeedback pending={dash.isFetching || meTasks.isFetching} onRetry={() => { void dash.refetch(); void meTasks.refetch(); }} /></div>
      </div>
    );
  }

  const buckets: { key: string; tasks: MeTask[]; overdue?: boolean }[] = [
    { key: 'overdue', tasks: meTasks.data?.overdue ?? [], overdue: true },
    { key: 'today', tasks: meTasks.data?.today ?? [] },
    { key: 'week', tasks: meTasks.data?.week ?? [] },
    { key: 'later', tasks: meTasks.data?.later ?? [] },
  ];
  const openTaskRows = buckets.flatMap((b) => b.tasks.map((task) => ({ task, overdue: !!b.overdue })));
  const totalOpen = openTaskRows.length;
  const overdueCount = meTasks.data?.overdue.length ?? 0;

  const activity = dash.data?.recentActivity ?? [];

  // One dashboard for everyone: personal work + the team, no role-dependent
  // money tiles. Finance lives in Finance and in custom dashboards.
  const stats: { key: string; icon: ReactNode; label: string; value: string; accent?: boolean; onClick: () => void }[] = [
    { key: 'myTasks', icon: <ListTodo size={14} />, label: t(solo ? 'dashboard.openTasks' : 'dashboard.myOpenTasks'), value: String(totalOpen), onClick: () => navigate('/my-tasks') },
    { key: 'overdue', icon: <AlertTriangle size={14} className={overdueCount > 0 ? 'text-destructive' : undefined} />, label: t('common.overdue'), value: String(overdueCount), accent: overdueCount > 0, onClick: () => navigate('/my-tasks') },
    { key: 'projects', icon: <FolderKanban size={14} />, label: t('nav.projects'), value: String(dash.data?.projectCount ?? 0), onClick: () => navigate('/projects') },
  ];

  return (
    <div>
      <PageHeader title={`${t('dashboard.greeting')}, ${firstName}`} subtitle={subtitle} />

      <div className="launcher-gap space-y-4 p-6">
        {(dash.isError || meTasks.isError) && <QueryFeedback stale pending={dash.isFetching || meTasks.isFetching} onRetry={() => { void dash.refetch(); void meTasks.refetch(); }} />}
        <OnboardingChecklist hasTasks={totalOpen > 0} />

        {/* Stat tiles */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {stats.map((s, i) => (
            <button
              key={s.key}
              onClick={s.onClick}
              style={{ ['--i' as string]: Math.min(i, 10) }}
              className="row-enter rounded-lg border border-border bg-card p-3 text-left transition-colors duration-150 hover:bg-muted/60"
            >
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">{s.icon} {s.label}</div>
              <div className={cn('mt-1.5 text-2xl font-semibold tabular-nums', s.accent && 'text-destructive')}>{s.value}</div>
            </button>
          ))}
        </div>

        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          {/* My tasks */}
          <Card className={cn('p-4', solo && 'xl:col-span-2')}>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold">{t('nav.myTasks')}</h2>
              <button onClick={() => navigate('/my-tasks')} className="text-xs text-muted-foreground transition-colors hover:text-foreground">{t('common.viewAll')}</button>
            </div>
            {totalOpen === 0 ? (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <CheckCircle2 size={16} className="text-primary" /> {t(solo ? 'dashboard.noTasksSolo' : 'dashboard.allCaughtUp')}
              </div>
            ) : (
              <div>
                {openTaskRows.slice(0, 8).map(({ task, overdue }, i) => (
                  <button
                    key={task.id}
                    onClick={(e) => task.project_id && open(`/projects/${task.project_id}/tasks/${task.id}`, e)}
                    onAuxClick={(e) => task.project_id && open(`/projects/${task.project_id}/tasks/${task.id}`, e)}
                    style={{ ['--i' as string]: Math.min(i, 10) }}
                    className="row-enter flex w-full items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-[13px] transition-colors duration-150 hover:bg-muted"
                  >
                    <PriorityIcon priority={task.priority} size={14} />
                    {taskRef(task) && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{taskRef(task)}</span>}
                    <span className="flex-1 truncate">{task.title}</span>
                    <AgentWorkMark agents={task.agents} />
                    {task.due_date && (
                      <span className={cn('inline-flex shrink-0 items-center gap-1 text-xs tabular-nums', overdue ? 'text-destructive' : 'text-muted-foreground')}>
                        {overdue && <><AlertTriangle size={12} aria-hidden /><span className="sr-only">{t('date.overdue')} </span></>}
                        {fmtDate(task.due_date)}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </Card>

          {/* Team calendar: who is away, birthdays, holidays */}
          {!solo && <TeamUpcomingCard events={dash.data?.teamEvents ?? []} />}

          {/* Recent activity */}
          <Card className="p-4 xl:col-span-2">
            <h2 className="mb-3 flex items-center gap-1.5 text-sm font-semibold"><Activity size={14} /> {t('dashboard.recentActivity')}</h2>
            {activity.length === 0 ? (
              <EmptyState title={t('dashboard.noActivity')} hint={t('dashboard.noActivityHint')} />
            ) : (
              <ul className="space-y-1">
                {activity.slice(0, 12).map((a, i) => {
                  const actor = a.actorId ? usersQ.data?.find((u) => u.id === a.actorId) : undefined;
                  return (
                  <li
                    key={a.id}
                    className="row-enter flex items-center gap-2.5 rounded-md px-1.5 py-1.5 text-[13px]"
                    style={{ ['--i' as string]: Math.min(i, 10) }}
                  >
                    {actor ? (
                      <Avatar name={actor.name} src={actor.avatar} size={24} />
                    ) : (
                      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
                        {activityIcon(a.entityType)}
                      </span>
                    )}
                    <span className="flex-1 truncate">
                      {a.actorId === me.user.id && <span className="font-medium">{t('dashboard.you')} </span>}
                      <span className="text-muted-foreground">{activityText(a, t, a.actorId === me.user.id)}</span>
                    </span>
                    <span className="shrink-0 text-xs text-faint">{fmtRelative(a.createdAt)}</span>
                  </li>
                  );
                })}
              </ul>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
