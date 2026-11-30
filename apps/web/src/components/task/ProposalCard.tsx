/**
 * An agent's irreversible action waiting for a person (plan 2026-11-28-001,
 * R6): the card in the Inbox and in the task's runs block, with Approve and
 * Decline for whoever may decide. The API resolves what the card names for
 * this reader – a record they cannot open reads as such, and its arguments
 * stay out – and runs an approved call with the approver's own rights.
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ShieldAlert, X } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { AgentProposal, ProposalStatus } from '../../lib/inbox';
import { Link } from '../../lib/router';
import { useT, extendDict } from '../../lib/i18n';
import { Badge, Button, Input, Spinner, cn, fmtRelative } from '../ui';
import { toast } from '../overlays';
import '../content/i18n';

extendDict({
  en: {
    'proposal.tool.update_project': 'Edit a project',
    'proposal.tool.delete_workflow_status': 'Delete a task status',
    'proposal.tool.remove_project_resource': 'Remove a project resource',
    'proposal.tool.update_task': 'Rewrite a task',
    'proposal.tool.upsert_task': 'Overwrite a task by key',
    'proposal.tool.update_note': 'Rewrite a CRM note',
    'proposal.tool.update_kb_page': 'Rewrite a knowledge base page',
    'proposal.tool.send_invoice': 'Email an invoice to the client',
    'proposal.tool.update_brand': 'Change a brand card',
    'proposal.brand.factsEdited': 'edits {n}',
    'proposal.brand.factsRemoved': 'removes {n}',
    'proposal.hidden': 'a record you cannot open',
    'proposal.by': 'Proposed by {agent}',
    'proposal.waitingOn': 'waits for {name}',
    'proposal.expires': 'expires {when}',
    'proposal.status.pending': 'Waiting for approval',
    'proposal.status.approved': 'Approved',
    'proposal.status.declined': 'Declined',
    'proposal.status.expired': 'Expired',
    'proposal.status.failed': 'Failed',
    'proposal.decidedBy': '{status} by {name}',
    'proposal.details': 'What it will change',
    'proposal.result': 'Result',
    'proposal.approve': 'Approve',
    'proposal.decline': 'Decline',
    'proposal.declineReason': 'Reason (optional)',
    'proposal.declineConfirm': 'Decline',
    'proposal.cancel': 'Keep it',
    'proposal.approved': 'Approved – the action ran as you',
    'proposal.failedToast': 'Approved, but the action failed',
    'proposal.declined': 'Declined',
    'proposal.alreadyDecided': 'Someone already decided on this proposal',
    'proposal.actionFailed': 'Could not do that',
  },
  uk: {
    'proposal.tool.update_project': 'Редагування проєкту',
    'proposal.tool.delete_workflow_status': 'Видалення статусу задач',
    'proposal.tool.remove_project_resource': 'Видалення ресурсу проєкту',
    'proposal.tool.update_task': 'Переписування задачі',
    'proposal.tool.upsert_task': 'Перезапис задачі за ключем',
    'proposal.tool.update_note': 'Переписування нотатки CRM',
    'proposal.tool.update_kb_page': 'Переписування сторінки бази знань',
    'proposal.tool.send_invoice': 'Надсилання рахунку клієнтові',
    'proposal.tool.update_brand': 'Зміна картки бренду',
    'proposal.brand.factsEdited': 'змінює: {n}',
    'proposal.brand.factsRemoved': 'прибирає: {n}',
    'proposal.hidden': 'запис, до якого у вас немає доступу',
    'proposal.by': 'Пропонує {agent}',
    'proposal.waitingOn': 'чекає на {name}',
    'proposal.expires': 'спливає {when}',
    'proposal.status.pending': 'Чекає на погодження',
    'proposal.status.approved': 'Погоджено',
    'proposal.status.declined': 'Відхилено',
    'proposal.status.expired': 'Минув термін',
    'proposal.status.failed': 'Не вдалося',
    'proposal.decidedBy': '{status}: {name}',
    'proposal.details': 'Що буде змінено',
    'proposal.result': 'Результат',
    'proposal.approve': 'Погодити',
    'proposal.decline': 'Відхилити',
    'proposal.declineReason': 'Причина (необов’язково)',
    'proposal.declineConfirm': 'Відхилити',
    'proposal.cancel': 'Залишити',
    'proposal.approved': 'Погоджено – дію виконано від вашого імені',
    'proposal.failedToast': 'Погоджено, але дія не вдалася',
    'proposal.declined': 'Відхилено',
    'proposal.alreadyDecided': 'Цю пропозицію вже хтось розглянув',
    'proposal.actionFailed': 'Не вдалося виконати дію',
  },
});

const fill = (s: string, vars: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? '');

function statusClass(status: ProposalStatus): string {
  if (status === 'pending') return 'bg-warning/10 text-warning';
  if (status === 'approved') return 'bg-success/10 text-success';
  if (status === 'failed') return 'bg-destructive/10 text-destructive';
  return 'bg-muted text-faint';
}

export function ProposalCard({ proposal: p, showTask = false }: {
  proposal: AgentProposal;
  /** The Inbox names the task; the task's own runs block does not need to. */
  showTask?: boolean;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['inbox'] });
    qc.invalidateQueries({ queryKey: ['agent-proposals'] });
    if (p.taskId) qc.invalidateQueries({ queryKey: ['task', p.taskId] });
  };
  const onError = (e: unknown) => {
    refresh();
    if (e instanceof ApiError && e.status === 409) toast.error(t('proposal.alreadyDecided'));
    else toast.error(e instanceof ApiError ? e.message : t('proposal.actionFailed'));
  };
  const approve = useMutation({
    mutationFn: () => api.post<AgentProposal>(`/agent-proposals/${p.id}/approve`, {}),
    onSuccess: (done) => {
      refresh();
      if (done.status === 'failed') toast.error(done.error ? `${t('proposal.failedToast')}: ${done.error}` : t('proposal.failedToast'));
      else toast(t('proposal.approved'));
    },
    onError,
  });
  const decline = useMutation({
    mutationFn: () => api.post<AgentProposal>(`/agent-proposals/${p.id}/decline`, reason.trim() ? { reason: reason.trim() } : {}),
    onSuccess: () => { refresh(); setDeclining(false); toast(t('proposal.declined')); },
    onError,
  });
  const busy = approve.isPending || decline.isPending;

  const title = t(`proposal.tool.${p.tool}`, p.title);
  const label = p.target.label ?? t('proposal.hidden');

  return (
    <div className="flex min-w-0 items-start gap-3 px-3 py-2.5 text-[13px]">
      <ShieldAlert size={15} className={cn('mt-0.5 shrink-0', p.status === 'pending' ? 'text-warning' : 'text-faint')} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-medium">{title}</span>
          {p.target.link && p.target.label
            ? <Link to={p.target.link} className="min-w-0 truncate text-primary hover:underline">{label}</Link>
            : <span className={cn('min-w-0 truncate', !p.target.label && 'italic text-muted-foreground')}>{label}</span>}
          {p.target.context && <span className="truncate text-muted-foreground">· {p.target.context}</span>}
          {p.status !== 'pending' && <Badge className={statusClass(p.status)}>{t(`proposal.status.${p.status}`, p.status)}</Badge>}
        </div>
        <p className="mt-0.5 truncate text-xs text-faint">
          {showTask && p.task && (
            <>
              <Link to={`/projects/${p.task.projectId}/tasks/${p.task.id}`} className="font-mono hover:text-foreground">{p.task.ref}</Link>
              {' · '}
            </>
          )}
          {fill(t('proposal.by'), { agent: p.agent.name })} · {fmtRelative(p.createdAt)}
          {p.status === 'pending' && p.waitingOn && <> · {fill(t('proposal.waitingOn'), { name: p.waitingOn.name })}</>}
          {p.status === 'pending' && <> · {fill(t('proposal.expires'), { when: fmtRelative(p.expiresAt) })}</>}
          {p.decidedBy && p.status !== 'pending' && p.status !== 'expired' && (
            <> · {fill(t('proposal.decidedBy'), { status: t(`proposal.status.${p.status}`, p.status), name: p.decidedBy.name })}</>
          )}
        </p>
        {p.declineReason && <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">{p.declineReason}</p>}
        {p.error && <p className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs text-destructive">{p.error}</p>}
        {p.tool === 'update_brand' && p.arguments && <BrandChanges args={p.arguments} />}
        {p.arguments && (
          <details className="mt-1">
            <summary className="cursor-pointer list-none text-xs text-muted-foreground hover:text-foreground">{t('proposal.details')}</summary>
            <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-md bg-muted/60 p-2 font-mono text-[11px] text-foreground">
              {JSON.stringify(p.arguments, null, 2)}
            </pre>
          </details>
        )}
        {p.result && (
          <details className="mt-1">
            <summary className="cursor-pointer list-none text-xs text-muted-foreground hover:text-foreground">{t('proposal.result')}</summary>
            <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-md bg-muted/60 p-2 font-mono text-[11px] text-foreground">{p.result}</pre>
          </details>
        )}
        {p.canDecide && declining && (
          <form
            className="mt-2 flex flex-wrap items-center gap-2"
            onSubmit={(e) => { e.preventDefault(); decline.mutate(); }}
          >
            <Input value={reason} maxLength={2000} onChange={(e) => setReason(e.target.value)} placeholder={t('proposal.declineReason')} aria-label={t('proposal.declineReason')} className="h-7 min-w-0 flex-1 text-xs" autoFocus />
            <Button type="submit" size="xs" variant="outline" disabled={busy}>
              {decline.isPending ? <Spinner className="h-3 w-3" /> : <X size={12} />} {t('proposal.declineConfirm')}
            </Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setDeclining(false)} disabled={busy}>{t('proposal.cancel')}</Button>
          </form>
        )}
      </div>
      {p.canDecide && !declining && (
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" onClick={() => approve.mutate()} disabled={busy}>
            {approve.isPending ? <Spinner className="h-3 w-3" /> : <Check size={12} />} {t('proposal.approve')}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setDeclining(true)} disabled={busy}>
            <X size={12} /> {t('proposal.decline')}
          </Button>
        </div>
      )}
    </div>
  );
}

const BRAND_TEXTS = ['name', 'color', 'language', 'positioning', 'audience', 'tone', 'numberRules'] as const;
const BRAND_LISTS = ['bannedTopics', 'bannedWords', 'bannedSymbols', 'neverMention'] as const;
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * What an update_brand proposal changes, in the card's own words: texts it
 * replaces, entries it adds (+) or removes (−), facts it adds, edits or
 * removes. The raw arguments stay behind "What it will change".
 */
function BrandChanges({ args }: { args: Record<string, unknown> }) {
  const t = useT();
  const lines: { label: string; text: string }[] = [];
  for (const f of BRAND_TEXTS) {
    if (typeof args[f] === 'string') lines.push({ label: t(`content.${f}`, f), text: clip(args[f] as string) || '–' });
  }
  for (const f of BRAND_LISTS) {
    const change = args[f] as { add?: unknown; remove?: unknown } | undefined;
    if (!change || typeof change !== 'object') continue;
    const parts = [...strs(change.add).map((x) => `+ ${x}`), ...strs(change.remove).map((x) => `− ${x}`)];
    if (parts.length) lines.push({ label: t(`content.${f}`, f), text: parts.join(', ') });
  }
  const facts = args.facts as { add?: unknown; update?: unknown; remove?: unknown } | undefined;
  if (facts && typeof facts === 'object') {
    const parts: string[] = [];
    for (const a of Array.isArray(facts.add) ? facts.add as { text?: unknown; confirmed?: unknown }[] : []) {
      if (typeof a?.text === 'string') parts.push(`+ «${clip(a.text, 80)}» (${a.confirmed ? t('content.factConfirmed') : t('content.factUnconfirmed')})`);
    }
    if (Array.isArray(facts.update) && facts.update.length) parts.push(fill(t('proposal.brand.factsEdited'), { n: String(facts.update.length) }));
    if (Array.isArray(facts.remove) && facts.remove.length) parts.push(fill(t('proposal.brand.factsRemoved'), { n: String(facts.remove.length) }));
    if (parts.length) lines.push({ label: t('content.facts'), text: parts.join('; ') });
  }
  if (!lines.length) return null;
  return (
    <ul className="mt-1 space-y-0.5 text-xs">
      {lines.map((l) => (
        <li key={l.label} className="break-words [overflow-wrap:anywhere]">
          <span className="text-muted-foreground">{l.label}:</span> {l.text}
        </li>
      ))}
    </ul>
  );
}
