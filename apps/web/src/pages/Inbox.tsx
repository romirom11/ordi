/**
 * Inbox ("Вхідні"): everything waiting on me, in one place – questions put to
 * me on tasks, agents' irreversible actions waiting for my approval, agent
 * runs that stopped on my work, my mentions and the leave requests waiting on
 * my decision, publications to approve and those whose time to go out has
 * come, and what my automations reported. Each row links to the thing itself;
 * the work is done there, not here – except a proposal, which is approved or
 * declined on its card, a publication, which is read and approved in its row,
 * and what ordi noticed, which is decided on its own.
 *
 * One column, kept short enough that the next section is on screen: a strip
 * under the header names every section drawn and jumps to it, a section folds
 * on its heading (remembered on this device), and a section of up to six rows
 * is shown whole, one of seven or more as five with the rest behind "Show N
 * more". Folding hides rows and never unmounts
 * them, so a tick, an Undo or a draft typed on a card is kept.
 * The data, the links and the order of sections live in lib/inbox.ts; the
 * pieces a section is built from in components/inbox/InboxSection.tsx.
 */
import { Fragment, useState, type CSSProperties, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AtSign, Bot, CalendarCheck, Inbox, Lightbulb, Megaphone, MessageCircleQuestion, Repeat, Send, ShieldAlert, UserRound } from 'lucide-react';
import { MESSENGER_NAMES } from '@ordi/shared';
import { api } from '../lib/api';
import { useCan } from '../lib/auth';
import { Link } from '../lib/router';
import { useT, extendDict } from '../lib/i18n';
import { EmptyState, PageHeader, Skeleton, cn, fmtDate, fmtRelative } from '../components/ui';
import { ProposalCard } from '../components/task/ProposalCard';
import { useModules } from '../components/ModuleGate';
import { ReviewQueue, type ReviewResult } from '../components/content/ReviewQueue';
import { InboxSuggestions, useInboxSuggestions } from '../components/suggestions/InboxSuggestions';
import { InboxSection, STRIP_HEIGHT, SectionRows, SectionStrip, jumpToSection } from '../components/inbox/InboxSection';
import { useContentReviewQueue, usePublishQueue, useSuggestions } from '../lib/queries';
import { PublishRow } from '../components/content/PublishRow';
import '../components/content/publishI18n';
import {
  approvalLink, automationRunLink, inboxSectionOrder, loadFoldedSections, mentionLink, noticedCount, saveFoldedSections, taskLink, useInbox,
  type InboxAccountNote, type InboxApproval, type InboxAutomationReport, type InboxMention, type InboxQuestion, type InboxSectionKey, type InboxStoppedRun,
} from '../lib/inbox';

extendDict({
  en: {
    'inbox.subtitle': 'What is waiting on you',
    'inbox.waitingOnYou': 'Waiting on you',
    'inbox.agentStopped': 'Agent stopped',
    'inbox.mentions': 'Mentions',
    'inbox.approvals': 'Approvals',
    'inbox.proposals': 'Waiting for your approval',
    'inbox.allClear': 'All clear',
    'inbox.allClearHint': 'Questions put to you, agents\' actions waiting for your approval, stopped agent runs, mentions, approvals and what ordi noticed will show up here.',
    'inbox.loadFailed': 'Could not load the Inbox',
    'inbox.asks': '{name} asks',
    'inbox.failed': 'Failed',
    'inbox.waitingQuota': 'Waiting for quota',
    'inbox.retryAt': 'retries {when}',
    'inbox.mentionedBy': '{name} mentioned you',
    'inbox.leave': 'Leave',
    'inbox.halfDay': 'half day',
    'inbox.automationReports': 'Automation reports',
    'inbox.report.succeeded': 'Done',
    'inbox.report.failed': 'Failed',
    'inbox.report.needs_input': 'Needs you',
    'inbox.report.empty': 'No report.',
    'inbox.account': 'Your account',
    'inbox.messengerLinked': '{name} account {account} is connected to your assistant',
    'inbox.messengerLinkedHint': 'It works in ordi with your access. If this was not you, disconnect it in your profile.',
  },
  uk: {
    'inbox.subtitle': 'Що чекає на вас',
    'inbox.waitingOnYou': 'Чекає на вас',
    'inbox.agentStopped': 'Агент зупинився',
    'inbox.mentions': 'Згадки',
    'inbox.approvals': 'Погодження',
    'inbox.proposals': 'Чекає на ваше погодження',
    'inbox.allClear': 'Усе розібрано',
    'inbox.allClearHint': 'Тут з’являться питання до вас, дії агентів, що чекають на ваше погодження, зупинені запуски агентів, згадки, погодження і те, що помітив ordi.',
    'inbox.loadFailed': 'Не вдалося завантажити Вхідні',
    'inbox.asks': '{name} питає',
    'inbox.failed': 'Помилка',
    'inbox.waitingQuota': 'Чекає на квоту',
    'inbox.retryAt': 'повтор {when}',
    'inbox.mentionedBy': '{name} згадує вас',
    'inbox.leave': 'Відпустка',
    'inbox.halfDay': 'пів дня',
    'inbox.automationReports': 'Звіти автоматизацій',
    'inbox.report.succeeded': 'Виконано',
    'inbox.report.failed': 'Помилка',
    'inbox.report.needs_input': 'Потрібні ви',
    'inbox.report.empty': 'Без звіту.',
    'inbox.account': 'Ваш акаунт',
    'inbox.messengerLinked': 'Акаунт {name} {account} підключено до вашого асистента',
    'inbox.messengerLinkedHint': 'Він працює в ordi з вашим доступом. Якщо це були не ви, відключіть його у профілі.',
  },
});

const fill = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? '');

/** A row that opens the thing itself. The section's list wraps it in its `<li>`. */
function Row({ to, onOpen, unread, children }: { to: string; onOpen?: () => void; unread?: boolean; children: ReactNode }) {
  return (
    <Link
      to={to}
      onClick={onOpen}
      className={cn('flex min-w-0 items-start gap-3 px-3 py-2.5 text-[13px] transition-colors duration-150 hover:bg-muted/60', unread && 'bg-primary/5')}
    >
      {children}
    </Link>
  );
}

const Ref = ({ value }: { value: string | null }) => (value ? <span className="shrink-0 font-mono text-[11px] text-faint">{value}</span> : null);

function QuestionRow({ q }: { q: InboxQuestion }) {
  const t = useT();
  return (
    <Row to={taskLink(q.task)}>
      <MessageCircleQuestion size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <Ref value={q.task.ref} />
          <span className="truncate font-medium">{q.task.title}</span>
        </div>
        <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap text-muted-foreground">{q.question}</p>
      </div>
      <span className="shrink-0 text-xs text-faint">{fill(t('inbox.asks'), { name: q.askedBy.name })} · {fmtRelative(q.askedAt)}</span>
    </Row>
  );
}

function StoppedRow({ r }: { r: InboxStoppedRun }) {
  const t = useT();
  const failed = r.status === 'failed';
  return (
    <Row to={taskLink(r.task)}>
      <Bot size={15} className={cn('mt-0.5 shrink-0', failed ? 'text-destructive' : 'text-warning')} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <Ref value={r.task.ref} />
          <span className="truncate font-medium">{r.task.title}</span>
        </div>
        <p className="mt-0.5 truncate text-muted-foreground">
          <span className={failed ? 'text-destructive' : 'text-warning'}>{failed ? t('inbox.failed') : t('inbox.waitingQuota')}</span>
          {' · '}{r.agent.name}
          {!failed && r.retryAt && <> · {fill(t('inbox.retryAt'), { when: fmtRelative(r.retryAt) })}</>}
          {failed && r.error && <> · {r.error}</>}
        </p>
      </div>
      <span className="shrink-0 text-xs text-faint">{fmtRelative(r.at)}</span>
    </Row>
  );
}

/** Marks the bell's row read, here and in the bell. */
function useRead(id: string) {
  const qc = useQueryClient();
  return () => {
    void api.post(`/notifications/${id}/read`).then(() => {
      qc.invalidateQueries({ queryKey: ['notifications'] });
      qc.invalidateQueries({ queryKey: ['inbox'] });
    }).catch(() => {});
  };
}

function AccountNoteRow({ n }: { n: InboxAccountNote }) {
  const t = useT();
  const read = useRead(n.id);
  return (
    <Row to="/profile" onOpen={read} unread>
      <Send size={15} className="mt-0.5 shrink-0 text-primary" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{fill(t('inbox.messengerLinked'), { name: MESSENGER_NAMES[n.provider] ?? n.provider, account: n.account })}</p>
        <p className="mt-0.5 text-muted-foreground">{t('inbox.messengerLinkedHint')}</p>
      </div>
      <span className="shrink-0 text-xs text-faint">{fmtRelative(n.at)}</span>
    </Row>
  );
}

function MentionRow({ m }: { m: InboxMention }) {
  const t = useT();
  const read = useRead(m.id);
  const open = () => { if (!m.readAt) read(); };
  return (
    <Row to={mentionLink(m)} onOpen={open} unread={!m.readAt}>
      <AtSign size={15} className="mt-0.5 shrink-0 text-primary" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <Ref value={m.ref} />
          <span className="truncate font-medium">{m.title ?? ''}</span>
        </div>
        {m.actorName && <p className="mt-0.5 truncate text-muted-foreground">{fill(t('inbox.mentionedBy'), { name: m.actorName })}</p>}
      </div>
      <span className="shrink-0 text-xs text-faint">{fmtRelative(m.at)}</span>
    </Row>
  );
}

function ApprovalRow({ a, to }: { a: InboxApproval; to: string }) {
  const t = useT();
  return (
    <Row to={to}>
      <CalendarCheck size={15} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <span className="truncate font-medium">{a.employeeName}</span>
        <p className="mt-0.5 truncate text-muted-foreground">
          {a.leaveTypeName ?? t('inbox.leave')} · {fmtDate(a.fromDate)}{a.toDate !== a.fromDate && <> – {fmtDate(a.toDate)}</>}
          {a.halfDay && <> · {t('inbox.halfDay')}</>}
        </p>
      </div>
      <span className="shrink-0 text-xs text-faint">{fmtRelative(a.at)}</span>
    </Row>
  );
}

function ReportRow({ r }: { r: InboxAutomationReport }) {
  const t = useT();
  const tone = r.status === 'failed' ? 'text-destructive' : r.status === 'needs_input' ? 'text-warning' : 'text-success';
  return (
    <Row to={automationRunLink(r)}>
      <Repeat size={15} className={cn('mt-0.5 shrink-0', tone)} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">{r.automation.name}</span>
          <span className={cn('shrink-0 text-xs', tone)}>{t(`inbox.report.${r.status}`)}</span>
        </div>
        <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap text-muted-foreground">{r.summary || r.error || t('inbox.report.empty')}</p>
      </div>
      <span className="shrink-0 text-xs text-faint">{fmtRelative(r.at)}</span>
    </Row>
  );
}

export function InboxPage() {
  const t = useT();
  const q = useInbox();
  const d = q.data;
  const modules = useModules();
  // Publications in review this person may approve (content plan, R13).
  const review = useContentReviewQueue(!modules.loading && modules.enabled('content')).data ?? [];
  // Approved publications whose time has come, for whoever publishes them by hand (plan 2026-12-24-004, R10).
  const can = useCan();
  const queue = usePublishQueue(!modules.loading && modules.enabled('content') && can('projects.read')).data;
  const toPublish = queue ? queue.due.filter((i) => queue.yours.includes(i.id)) : [];
  // The last bulk approval's answer: held here so it stays, until dismissed, after the queue empties.
  const [reviewResult, setReviewResult] = useState<ReviewResult | null>(null);
  const showReview = review.length > 0 || reviewResult !== null;
  const reports = d?.automationReports ?? [];
  const accountNotes = d?.accountNotes ?? [];
  const noticed = useInboxSuggestions(useSuggestions().data);
  // People and agents who wait come first; with nobody waiting, what ordi noticed does.
  const someoneWaits = !!d && d.waitingOnYou.length + (d.proposals?.length ?? 0) + d.approvals.length + review.length + toPublish.length > 0;
  const total = d ? d.waitingOnYou.length + (d.proposals?.length ?? 0) + d.agentStopped.length + d.mentions.length + d.approvals.length + reports.length + accountNotes.length + review.length + toPublish.length : 0;

  // The sections this person folded, remembered on this device like the nav's.
  const [folded, setFolded] = useState(loadFoldedSections);
  const toggle = (key: InboxSectionKey) => setFolded((f) => {
    const next = { ...f, [key]: !f[key] };
    saveFoldedSections(next);
    return next;
  });
  const fold = (key: InboxSectionKey) => ({ folded: !!folded[key], onToggle: () => toggle(key) });
  const jump = (key: InboxSectionKey) => {
    if (folded[key]) toggle(key);
    // A frame later: the section has opened by then, so there is room to bring it under the strip.
    requestAnimationFrame(() => jumpToSection(key));
  };

  /** Every section the page knows; one is drawn only when something is in it: an empty box is one more thing to read past. */
  const sections: Array<{ key: InboxSectionKey; title: string; icon: ReactNode; count: number | null; drawn: boolean; rows?: ReactNode; node?: ReactNode }> = d ? [
    {
      key: 'waiting', title: t('inbox.waitingOnYou'), icon: <MessageCircleQuestion size={13} />,
      count: Math.max(d.totals?.waitingOnYou ?? 0, d.waitingOnYou.length), drawn: true,
      rows: d.waitingOnYou.map((x) => <QuestionRow key={x.id} q={x} />),
    },
    {
      key: 'proposals', title: t('inbox.proposals'), icon: <ShieldAlert size={13} />,
      count: Math.max(d.totals?.proposals ?? 0, d.proposals?.length ?? 0), drawn: true,
      rows: (d.proposals ?? []).map((x) => <ProposalCard key={x.id} proposal={x} showTask />),
    },
    {
      // Only for someone who reviews publications, like the automation reports below.
      key: 'review', title: t('content.review.section'), icon: <Megaphone size={13} />, count: review.length, drawn: showReview,
      node: <ReviewQueue items={review} result={reviewResult} onResult={setReviewResult} {...fold('review')} />,
    },
    {
      key: 'publish', title: t('content.publish.section'), icon: <Send size={13} />, count: toPublish.length, drawn: true,
      rows: toPublish.map((i) => <PublishRow key={i.id} item={i} />),
    },
    {
      key: 'approvals', title: t('inbox.approvals'), icon: <CalendarCheck size={13} />, count: d.approvals.length, drawn: true,
      rows: d.approvals.map((x) => <ApprovalRow key={x.id} a={x} to={approvalLink(d.approverEmployeeId)} />),
    },
    {
      key: 'noticed', title: t('suggestion.section'), icon: <Lightbulb size={13} />, count: noticedCount(noticed.data), drawn: noticed.shown,
      node: <InboxSuggestions {...noticed} {...fold('noticed')} />,
    },
    {
      key: 'stopped', title: t('inbox.agentStopped'), icon: <Bot size={13} />, count: d.agentStopped.length, drawn: true,
      rows: d.agentStopped.map((x) => <StoppedRow key={x.id} r={x} />),
    },
    {
      key: 'mentions', title: t('inbox.mentions'), icon: <AtSign size={13} />, count: d.mentions.length, drawn: true,
      rows: d.mentions.map((x) => <MentionRow key={x.id} m={x} />),
    },
    {
      key: 'account', title: t('inbox.account'), icon: <UserRound size={13} />, count: accountNotes.length, drawn: true,
      rows: accountNotes.map((x) => <AccountNoteRow key={x.id} n={x} />),
    },
    {
      key: 'reports', title: t('inbox.automationReports'), icon: <Repeat size={13} />, count: reports.length, drawn: true,
      rows: reports.map((x) => <ReportRow key={x.id} r={x} />),
    },
  ] : [];
  // A section of rows is drawn by its count; the two that draw themselves say so.
  const drawn = sections.filter((x) => (x.node ? x.drawn : (x.count ?? 0) > 0));
  const order = inboxSectionOrder(new Set(drawn.map((x) => x.key)), someoneWaits).map((key) => drawn.find((x) => x.key === key)!);
  // With one section there is nowhere to jump.
  const strip = order.length > 1;

  return (
    <div
      // Named for the sections' sticky headers, which watch where they are in it.
      data-inbox-scroll
      className="launcher-gap flex min-h-0 flex-1 flex-col overflow-y-auto"
      style={{ '--inbox-strip': strip ? STRIP_HEIGHT : '0px' } as CSSProperties}
    >
      <PageHeader title={t('nav.inbox')} subtitle={t('inbox.subtitle')} />
      {q.isLoading ? (
        <div className="space-y-3 px-6 pt-5">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-12 w-full" />)}
        </div>
      ) : q.isError || !d ? (
        <EmptyState icon={<Inbox size={20} />} title={t('inbox.loadFailed')} />
      ) : total === 0 && !showReview && !noticed.shown ? (
        <EmptyState icon={<Inbox size={20} />} title={t('inbox.allClear')} hint={t('inbox.allClearHint')} />
      ) : (
        <>
          {strip && <SectionStrip sections={order} onJump={jump} />}
          <div className="pb-10 pt-2">
            {/* Keyed, so a section that changes place (what ordi noticed does) is moved, not made anew. */}
            {order.map((x) => (
              <Fragment key={x.key}>
                {x.node ?? (
                  <InboxSection id={x.key} icon={x.icon} title={x.title} count={x.count} {...fold(x.key)}>
                    <SectionRows>{x.rows}</SectionRows>
                  </InboxSection>
                )}
              </Fragment>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
