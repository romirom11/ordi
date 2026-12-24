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

extendDict({
  en: {
    'proposal.tool.update_project': 'Edit a project',
    'proposal.tool.delete_workflow_status': 'Delete a task status',
    'proposal.tool.remove_project_resource': 'Remove a project resource',
    'proposal.tool.remove_project_budget': 'Remove a project\'s budget',
    'proposal.tool.update_task': 'Rewrite a task',
    'proposal.tool.upsert_task': 'Overwrite a task by key',
    'proposal.tool.update_note': 'Rewrite a CRM note',
    'proposal.tool.update_kb_page': 'Rewrite a knowledge base page',
    'proposal.tool.renew_client_portal_link': 'Replace a client portal link',
    'proposal.tool.send_invoice': 'Email an invoice to the client',
    'proposal.tool.send_invoice_reminder': 'Email the client a payment reminder',
    'proposal.tool.mark_invoice_sent': 'Mark an invoice as sent',
    'proposal.tool.delete_expense': 'Delete an expense',
    'proposal.tool.apply_rate_to_unbilled_time': 'Price unbilled hours that have no rate',
    'proposal.tool.cancel_invoice': 'Cancel an invoice',
    'proposal.tool.delete_invoice': 'Delete an invoice',
    'proposal.tool.create_credit_note': 'Credit an invoice',
    'proposal.tool.delete_credit_note': 'Remove a credit note',
    'proposal.tool.delete_payment': 'Remove a payment',
    'proposal.tool.send_quote': 'Email a quote to the client',
    'proposal.tool.mark_quote_sent': 'Mark a quote as sent',
    'proposal.tool.mark_quote_accepted': 'Mark a quote as accepted',
    'proposal.tool.convert_quote_to_invoice': 'Turn a quote into a draft invoice',
    'proposal.tool.delete_quote': 'Delete a quote',
    'proposal.tool.create_recurring_invoice': 'Email a client an invoice on a schedule',
    'proposal.tool.update_recurring_invoice': 'Change a recurring invoice that is emailed by itself',
    'proposal.tool.delete_recurring_invoice': 'Delete a recurring invoice',
    'proposal.tool.set_reminder_rule': 'Email payment reminders to clients',
    'proposal.tool.delete_reminder_rule': 'Delete a payment reminder',
    'proposal.tool.delete_brand': 'Delete a content brand',
    'proposal.tool.delete_content': 'Delete a publication',
    'proposal.tool.publish_content_now': 'Publish to the channel now',
    'proposal.tool.approve_content': 'Approve, and ordi publishes it by itself',
    'proposal.tool.pause_content': 'Resume, and ordi publishes it by itself',
    'proposal.tool.delete_idea': 'Delete a content idea',
    'proposal.tool.delete_asset': 'Delete a media asset',
    'proposal.tool.accept_suggestion': 'Accept a suggestion',
    'proposal.tool.create_skill': 'Save a skill',
    'proposal.tool.update_skill': 'Rewrite a skill',
    'proposal.tool.delete_skill': 'Delete a skill',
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
    'proposal.tool.remove_project_budget': 'Видалення бюджету проєкту',
    'proposal.tool.update_task': 'Переписування задачі',
    'proposal.tool.upsert_task': 'Перезапис задачі за ключем',
    'proposal.tool.update_note': 'Переписування нотатки CRM',
    'proposal.tool.update_kb_page': 'Переписування сторінки бази знань',
    'proposal.tool.renew_client_portal_link': 'Заміна посилання на портал клієнта',
    'proposal.tool.send_invoice': 'Надсилання рахунку клієнтові',
    'proposal.tool.send_invoice_reminder': 'Нагадування клієнтові про оплату',
    'proposal.tool.mark_invoice_sent': 'Позначення рахунку надісланим',
    'proposal.tool.delete_expense': 'Видалення витрати',
    'proposal.tool.apply_rate_to_unbilled_time': 'Застосування ставок до невиставлених годин без ставки',
    'proposal.tool.cancel_invoice': 'Скасування рахунку',
    'proposal.tool.delete_invoice': 'Видалення рахунку',
    'proposal.tool.create_credit_note': 'Кредит-нота до рахунку',
    'proposal.tool.delete_credit_note': 'Видалення кредит-ноти',
    'proposal.tool.delete_payment': 'Видалення оплати',
    'proposal.tool.send_quote': 'Надсилання пропозиції клієнтові',
    'proposal.tool.mark_quote_sent': 'Позначення пропозиції надісланою',
    'proposal.tool.mark_quote_accepted': 'Позначення пропозиції прийнятою',
    'proposal.tool.convert_quote_to_invoice': 'Створення рахунку за пропозицією',
    'proposal.tool.delete_quote': 'Видалення пропозиції',
    'proposal.tool.create_recurring_invoice': 'Регулярне надсилання рахунку клієнтові',
    'proposal.tool.update_recurring_invoice': 'Зміна повторюваного рахунку, який надсилається сам',
    'proposal.tool.delete_recurring_invoice': 'Видалення повторюваного рахунку',
    'proposal.tool.set_reminder_rule': 'Надсилання клієнтам нагадувань про оплату',
    'proposal.tool.delete_reminder_rule': 'Видалення нагадування про оплату',
    'proposal.tool.delete_brand': 'Видалення контент-бренду',
    'proposal.tool.delete_content': 'Видалення публікації',
    'proposal.tool.publish_content_now': 'Публікація в канал зараз',
    'proposal.tool.approve_content': 'Погодження, після якого ordi публікує сам',
    'proposal.tool.pause_content': 'Відновлення, після якого ordi публікує сам',
    'proposal.tool.delete_idea': 'Видалення контент-ідеї',
    'proposal.tool.delete_asset': 'Видалення медіафайлу',
    'proposal.tool.accept_suggestion': 'Прийняття підказки',
    'proposal.tool.create_skill': 'Збереження навички',
    'proposal.tool.update_skill': 'Переписування навички',
    'proposal.tool.delete_skill': 'Видалення навички',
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
          {p.target.context && <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">· {p.target.context}</span>}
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
        {p.arguments && (
          // Approving a skill's text counts as having read it (api: assistant/skills.ts), so it is not folded away.
          <details className="mt-1" open={p.status === 'pending' && ['create_skill', 'update_skill'].includes(p.tool)}>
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
