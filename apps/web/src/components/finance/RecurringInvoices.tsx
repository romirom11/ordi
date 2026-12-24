/** Finance → Invoices → Recurring: the rules that make invoices by themselves, and the switch between them and the invoices. */
import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, MoreHorizontal, Pause, Pencil, Play, Plus, Repeat, Trash2 } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { extendDict, useT } from '../../lib/i18n';
import { oneOfPref, usePersistedState } from '../../lib/prefs';
import { Link } from '../../lib/router';
import { QueryFeedback } from '../QueryFeedback';
import { ConfirmDialog, DropdownMenu, MenuItem, MenuSeparator, toast } from '../overlays';
import { Button, EmptyState, SegmentedControl, Skeleton, cn, fmtDate, fmtMoney } from '../ui';
import { queryView } from './queryState';
import { RecurringInvoiceDialog, useRecurringInvoices, type RecurringInvoice, type RecurringInvoices } from './RecurringInvoiceDialog';

extendDict({
  en: {
    'recurring.viewAll': 'All invoices',
    'recurring.viewRecurring': 'Recurring',
    'recurring.empty': 'No recurring invoices',
    'recurring.emptyHint': 'For a retainer or hosting: ordi makes the invoice on its day and leaves it as a draft, or emails it to the client.',
    'recurring.status.active': 'Active',
    'recurring.status.paused': 'Paused',
    'recurring.status.ended': 'Ended',
    'recurring.nextOn': 'Next {date}',
    'recurring.late': 'Not made on {date}',
    'recurring.projectDeleted': 'Its project is deleted, so no invoices are made.',
    'recurring.sends': 'Emailed by itself',
    'recurring.drafts': 'Leaves a draft',
    'recurring.rowNoEmail': 'Cannot be emailed: the client has no billing email',
    'recurring.rowNoMail': 'Cannot be emailed: email is not set up',
    'recurring.last': 'Last:',
    'recurring.noneYet': 'None made yet',
    'recurring.pause': 'Pause',
    'recurring.resume': 'Resume',
    'recurring.paused': 'Paused. No invoices until you resume it.',
    'recurring.resumed': 'Resumed. Next invoice {date}.',
    'recurring.actions': 'Actions for {name}',
    'recurring.deleteTitle': 'Delete recurring invoice',
    'recurring.deleteBody': 'No more invoices will be made for {name}. The ones already made stay.',
    'recurring.deleted': 'Recurring invoice deleted',
    'recurring.changedMeanwhile': 'This recurring invoice has changed since you opened the list. Check it and try again.',
    'recurring.resumeTitle': 'Resume and email the client?',
    'recurring.resumeBody': 'ordi will again email the invoices to {name} by itself. The time it was paused is not billed.',
  },
  uk: {
    'recurring.viewAll': 'Усі рахунки',
    'recurring.viewRecurring': 'Повторювані',
    'recurring.empty': 'Повторюваних рахунків немає',
    'recurring.emptyHint': 'Для ретейнера чи хостингу: ordi створює рахунок у потрібний день і лишає чернетку або сам надсилає його клієнту.',
    'recurring.status.active': 'Активний',
    'recurring.status.paused': 'На паузі',
    'recurring.status.ended': 'Завершений',
    'recurring.nextOn': 'Наступний {date}',
    'recurring.late': 'Не створено {date}',
    'recurring.projectDeleted': 'Проєкт видалено, тож рахунки не створюються.',
    'recurring.sends': 'Надсилається автоматично',
    'recurring.drafts': 'Лишає чернетку',
    'recurring.rowNoEmail': 'Надіслати не вийде: у клієнта немає email для рахунків',
    'recurring.rowNoMail': 'Надіслати не вийде: пошту не налаштовано',
    'recurring.last': 'Останній:',
    'recurring.noneYet': 'Ще не створювався',
    'recurring.pause': 'Призупинити',
    'recurring.resume': 'Відновити',
    'recurring.paused': 'Призупинено. Рахунків не буде, доки не відновите.',
    'recurring.resumed': 'Відновлено. Наступний рахунок {date}.',
    'recurring.actions': 'Дії: {name}',
    'recurring.deleteTitle': 'Видалити повторюваний рахунок',
    'recurring.deleteBody': 'Нових рахунків для «{name}» не буде. Уже створені залишаться.',
    'recurring.deleted': 'Повторюваний рахунок видалено',
    'recurring.changedMeanwhile': 'Цей повторюваний рахунок змінився, відколи ви відкрили список. Перевірте його і спробуйте ще раз.',
    'recurring.resumeTitle': 'Відновити й надсилати клієнту?',
    'recurring.resumeBody': 'ordi знову сам надсилатиме рахунки клієнту «{name}». Час на паузі до рахунку не входить.',
  },
});

/** The invoices tab: the invoices themselves (children), or what makes them on a schedule. */
export function InvoicesOrRecurring({ children }: { children: ReactNode }) {
  const t = useT();
  const [view, setView] = usePersistedState<'all' | 'recurring'>('ordi:view:finance.invoices.kind', 'all', oneOfPref(['all', 'recurring'], 'all'));
  return (
    <>
      <div className="px-6 pt-4">
        <SegmentedControl fit options={[{ key: 'all', label: t('recurring.viewAll') }, { key: 'recurring', label: t('recurring.viewRecurring') }]} value={view} onChange={setView} />
      </div>
      {view === 'all' ? children : <RecurringInvoicesView />}
    </>
  );
}

const STATUS_CLASS: Record<RecurringInvoice['status'], string> = {
  active: 'bg-success/15 text-success', paused: 'bg-warning/15 text-warning', ended: 'bg-muted text-muted-foreground',
};

function RecurringInvoicesView() {
  const t = useT();
  const qc = useQueryClient();
  const can = useCan();
  const q = useRecurringInvoices();
  const { view, stale } = queryView(q, (d) => (d as RecurringInvoices).data.length === 0);
  // The rule as it was when the form opened: its version is what tells a later change.
  const [dialog, setDialog] = useState<{ rule?: RecurringInvoice } | null>(null);
  const [toDelete, setToDelete] = useState<RecurringInvoice | null>(null);
  const [toResume, setToResume] = useState<RecurringInvoice | null>(null);

  const refresh = () => qc.invalidateQueries({ queryKey: ['recurring-invoices'] });
  const failed = (e: unknown) => { void refresh(); toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')); };
  const setStatus = useMutation({
    // With the version on screen: a rule someone meanwhile set to email the client must not start without being asked about.
    mutationFn: ({ rule, status }: { rule: RecurringInvoice; status: 'active' | 'paused' }) => api.patch<RecurringInvoice>(`/recurring-invoices/${rule.id}`, { status, version: rule.version }),
    onSuccess: (r) => {
      setToResume(null);
      void refresh();
      toast(r.status === 'paused' ? t('recurring.paused') : t('recurring.resumed').replace('{date}', fmtDate(r.nextIssueDate)));
    },
    onError: (e) => {
      if (!(e instanceof ApiError && e.status === 409)) return failed(e);
      setToResume(null);
      void refresh();
      toast.error(t('recurring.changedMeanwhile'));
    },
  });
  const del = useMutation({
    mutationFn: (id: string) => api.del(`/recurring-invoices/${id}`),
    onSuccess: () => { setToDelete(null); void refresh(); toast(t('recurring.deleted')); },
    onError: failed,
  });

  const add = can('finance.write') && <Button size="sm" onClick={() => setDialog({})}><Plus size={14} /> {t('recurring.new')}</Button>;
  return (
    <div className="launcher-gap p-6">
      {add && view === 'ready' && <div className="mb-4 flex justify-end">{add}</div>}
      {(stale || view === 'error') && <QueryFeedback stale={stale} pending={q.isFetching} onRetry={() => void q.refetch()} />}
      {view === 'loading' && <div className="space-y-px">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-16 rounded-lg" />)}</div>}
      {view === 'empty' && <EmptyState icon={<Repeat size={20} />} title={t('recurring.empty')} hint={t('recurring.emptyHint')} action={add || undefined} />}
      {view === 'ready' && (
        <ul className="overflow-hidden rounded-xl border border-border bg-card">
          {q.data!.data.map((r) => (
            <Row
              key={r.id} rule={r} mailConfigured={q.data!.mailConfigured}
              onEdit={() => setDialog({ rule: r })} onDelete={() => setToDelete(r)}
              onPause={() => setStatus.mutate({ rule: r, status: 'paused' })}
              // It would email the client again: asked first. Drafts go to nobody.
              onResume={() => (r.autoSend ? setToResume(r) : setStatus.mutate({ rule: r, status: 'active' }))}
            />
          ))}
        </ul>
      )}

      {dialog && <RecurringInvoiceDialog rule={dialog.rule} onClose={() => setDialog(null)} />}
      <ConfirmDialog
        open={!!toDelete} onClose={() => setToDelete(null)} onConfirm={() => toDelete && del.mutate(toDelete.id)}
        title={t('recurring.deleteTitle')} body={toDelete && t('recurring.deleteBody').replace('{name}', toDelete.companyName)}
        confirmLabel={t('common.delete')} danger pending={del.isPending}
      />
      <ConfirmDialog
        open={!!toResume} onClose={() => setToResume(null)} onConfirm={() => toResume && setStatus.mutate({ rule: toResume, status: 'active' })}
        title={t('recurring.resumeTitle')} body={toResume && t('recurring.resumeBody').replace('{name}', toResume.companyName)}
        confirmLabel={t('recurring.resume')} pending={setStatus.isPending}
      />
    </div>
  );
}

function Row({ rule: r, mailConfigured, onEdit, onDelete, onPause, onResume }: {
  rule: RecurringInvoice; mailConfigured: boolean; onEdit: () => void; onDelete: () => void; onPause: () => void; onResume: () => void;
}) {
  const t = useT();
  const can = useCan();
  const canWrite = can('finance.write');
  const running = r.status === 'active';
  // The job runs every night: a date behind today was not made.
  const late = running && r.nextIssueDate < new Date().toISOString().slice(0, 10);
  const problem = !running ? null
    : r.projectDeleted ? t('recurring.projectDeleted')
      : r.autoSend && !r.billingEmail ? t('recurring.rowNoEmail')
        : r.autoSend && !mailConfigured ? t('recurring.rowNoMail') : null;
  return (
    <li className="flex items-start gap-3 border-t border-border px-4 py-3 text-[13px] first:border-t-0">
      <div className="grid min-w-0 flex-1 gap-x-6 gap-y-1.5 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            {canWrite
              ? <button type="button" onClick={onEdit} className="min-w-0 truncate text-left font-medium hover:underline">{r.companyName}</button>
              : <span className="min-w-0 truncate font-medium">{r.companyName}</span>}
            <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', STATUS_CLASS[r.status])}>{t(`recurring.status.${r.status}`)}</span>
          </div>
          <div className="truncate text-xs text-muted-foreground">
            {r.projectName ? `${r.projectName} · ` : ''}{r.itemsTemplate.map((l) => l.description).join(', ')}
          </div>
        </div>
        <div className="min-w-0">
          <div><span className="font-semibold tabular-nums">{fmtMoney(r.total, r.currency)}</span> <span className="text-xs text-muted-foreground">{t(`recurring.every.${r.frequency}`).toLowerCase()}</span></div>
          {running && <div className={cn('text-xs tabular-nums', late ? 'text-warning' : 'text-muted-foreground')}>{t(late ? 'recurring.late' : 'recurring.nextOn').replace('{date}', fmtDate(r.nextIssueDate))}</div>}
        </div>
        <div className="min-w-0 text-xs text-muted-foreground">
          <div>{t(r.autoSend ? 'recurring.sends' : 'recurring.drafts')}</div>
          <div className="truncate">
            {r.lastInvoice
              ? <>{t('recurring.last')} <Link to={`/finance/invoices/${r.lastInvoice.id}`} className="font-mono text-foreground hover:underline">{r.lastInvoice.number}</Link> · {t(`finance.status.${r.lastInvoice.status}`).toLowerCase()}</>
              : t('recurring.noneYet')}
          </div>
        </div>
        {problem && <p className="flex gap-1.5 text-xs text-warning sm:col-span-3"><AlertTriangle size={13} className="mt-0.5 shrink-0" aria-hidden /> {problem}</p>}
      </div>
      {canWrite && (
        <DropdownMenu
          align="end"
          trigger={
            <button type="button" aria-label={t('recurring.actions').replace('{name}', r.companyName)} className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
              <MoreHorizontal size={15} />
            </button>
          }
        >
          <MenuItem icon={<Pencil size={14} />} onSelect={onEdit}>{t('common.edit')}</MenuItem>
          {running && <MenuItem icon={<Pause size={14} />} onSelect={onPause}>{t('recurring.pause')}</MenuItem>}
          {r.status === 'paused' && (!r.autoSend || can('finance.send')) && <MenuItem icon={<Play size={14} />} onSelect={onResume}>{t('recurring.resume')}</MenuItem>}
          <MenuSeparator />
          <MenuItem icon={<Trash2 size={14} />} danger onSelect={onDelete}>{t('common.delete')}</MenuItem>
        </DropdownMenu>
      )}
    </li>
  );
}
