/**
 * Unbilled hours into a draft invoice (PRD §10.3): the client, the period, the
 * projects, how the lines are grouped, and the invoice as it will be. The
 * lines and totals come from the server, which makes the invoice the same way.
 */
import { useEffect, useMemo, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Clock } from 'lucide-react';
import { api, ApiError, qs } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import { useNavigate, usePathname, useSearchParams } from '../../lib/router';
import { useHasTeammates } from '../../lib/solo';
import { useModules } from '../ModuleGate';
import { ProjectRatesList } from '../project/ProjectRate';
import { QueryFeedback } from '../QueryFeedback';
import { SearchSelect } from '../SearchSelect';
import { Button, Checkbox, EmptySection, SegmentedControl, Skeleton, cn, fmtMoney } from '../ui';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { fmtBillableHours } from './hours';
import { Money, type CurrencyAmount } from './money';
import { PeriodPicker, isDay, presetRange, useFinancePeriod, type FinancePeriod } from './period';
import { queryView } from './queryState';

extendDict({
  en: {
    'billHours.action': 'Bill hours',
    'billHours.title': 'Bill unbilled hours',
    'billHours.client': 'Client',
    'billHours.pickClient': 'Choose a client',
    'billHours.noClients': 'No client has unbilled hours.',
    'billHours.projects': 'Projects',
    'billHours.none': 'No unbilled hours in this period.',
    'billHours.allTime': 'Show all time',
    'billHours.grouping': 'Lines',
    'billHours.byTask': 'By task',
    'billHours.byPerson': 'By person',
    'billHours.oneLine': 'One line',
    'billHours.currency': 'These hours have rates in several currencies. Each currency gets its own invoice: pick the one to make now, the other hours stay unbilled.',
    'billHours.invoice': 'The invoice will have',
    'billHours.pickProject': 'Pick a project to see the invoice.',
    'billHours.unrated': '{h} without a rate',
    'billHours.unratedOut': '{h} have no rate, so they are not on this invoice and stay unbilled.',
    'billHours.unratedIn': '{h} have no rate and are on this invoice at 0.',
    'billHours.unratedInclude': 'Put them on the invoice at 0',
    'billHours.setRate': 'Set a rate',
    'billHours.askRate': 'A project admin can set a rate in the project settings.',
    'billHours.ratesTitle': 'Hourly rates: {name}',
    'billHours.hidden': '{h} more are in projects you have no access to.',
    'billHours.changed': 'The hours changed while you were looking. Check the invoice again.',
    'billHours.draftHint': 'You can still edit the draft before sending it.',
  },
  uk: {
    'billHours.action': 'Виставити години',
    'billHours.title': 'Виставити години в рахунок',
    'billHours.client': 'Клієнт',
    'billHours.pickClient': 'Оберіть клієнта',
    'billHours.noClients': 'Немає клієнтів із невиставленими годинами.',
    'billHours.projects': 'Проєкти',
    'billHours.none': 'За цей період немає невиставлених годин.',
    'billHours.allTime': 'Показати весь час',
    'billHours.grouping': 'Рядки',
    'billHours.byTask': 'За задачами',
    'billHours.byPerson': 'За людьми',
    'billHours.oneLine': 'Один рядок',
    'billHours.currency': 'У цих годин ставки в кількох валютах. На кожну валюту окремий рахунок: оберіть, який створити зараз, решта годин залишиться невиставленою.',
    'billHours.invoice': 'У рахунку буде',
    'billHours.pickProject': 'Оберіть проєкт, щоб побачити рахунок.',
    'billHours.unrated': '{h} без ставки',
    'billHours.unratedOut': 'Без ставки: {h}. Їх немає в цьому рахунку, вони залишаться невиставленими.',
    'billHours.unratedIn': 'Без ставки: {h}. Вони в цьому рахунку за ціною 0.',
    'billHours.unratedInclude': 'Додати їх у рахунок за ціною 0',
    'billHours.setRate': 'Вказати ставку',
    'billHours.askRate': 'Ставку може вказати адмін проєкту в налаштуваннях проєкту.',
    'billHours.ratesTitle': 'Погодинні ставки: {name}',
    'billHours.hidden': 'Ще {h} у проєктах, до яких у вас немає доступу.',
    'billHours.changed': 'Поки ви дивилися, години змінилися. Перевірте рахунок ще раз.',
    'billHours.draftHint': 'Чернетку можна змінити перед надсиланням.',
  },
});

type Grouping = 'task' | 'user' | 'single';
interface UnbilledRow { companyId: string; companyName: string; hours: number }
interface PreviewProject { projectId: string; projectName: string; hours: number; unratedHours: number; amounts: CurrencyAmount[]; canSetRate: boolean }
interface PreviewInvoice { currency: string; hours: number; total: number; rev: string; lines: { description: string; quantity: number; unitPrice: number; amount: number }[] }
interface Preview { projects: PreviewProject[]; hiddenHours: number; invoices: PreviewInvoice[]; unrated: { hours: number; entries: number; included: boolean } }

/** What the dialog opens with, instead of the last period looked at and every project. */
interface Start { companyId: string; from: string; to: string; projectIds: string[]; currency: string | null }

/** Whether this person may bill hours here at all. */
function useMayBillHours(): boolean {
  const can = useCan();
  const modules = useModules();
  return !modules.loading && modules.enabled('finance') && modules.enabled('time') && can('finance.read') && can('finance.write');
}

/**
 * The dialog as a link opens it, prefilled:
 * ?billHours=<client>&from=&to=&projects=<ids>&currency= (a suggestion's
 * "Edit first"). Closing it takes the selection out of the address.
 */
export function BillHoursFromLink() {
  const t = useT();
  const params = useSearchParams();
  const pathname = usePathname();
  const navigate = useNavigate();
  const may = useMayBillHours();
  const companyId = params.get('billHours');
  const [from, to] = [params.get('from'), params.get('to')];
  const start: Start | null = may && companyId && isDay(from) && isDay(to)
    ? { companyId, from, to, projectIds: (params.get('projects') ?? '').split(',').filter(Boolean), currency: params.get('currency') } : null;
  const close = () => navigate(pathname, { replace: true });
  return (
    <Dialog open={!!start} onClose={close} title={t('billHours.title')} width={620}>
      {start && <BillHours key={params.toString()} start={start} onClose={close} />}
    </Dialog>
  );
}

/** The "Bill hours" button with its dialog; nothing for someone who cannot make an invoice. */
export function BillHoursButton({ companyId, size = 'sm', className }: {
  /** Set on a client's page: that client is billed, with no choice of another. */
  companyId?: string; size?: 'xs' | 'sm'; className?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!useMayBillHours()) return null;
  return (
    <>
      <Button type="button" variant="outline" size={size} className={className} onClick={() => setOpen(true)}><Clock size={size === 'xs' ? 13 : 14} /> {t('billHours.action')}</Button>
      <Dialog open={open} onClose={() => setOpen(false)} title={t('billHours.title')} width={620}>
        {open && <BillHours companyId={companyId} onClose={() => setOpen(false)} />}
      </Dialog>
    </>
  );
}

function BillHours({ companyId: fixedCompany, start, onClose }: { companyId?: string; start?: Start; onClose: () => void }) {
  const t = useT();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const teammates = useHasTeammates();
  const [lastPeriod, setLastPeriod] = useFinancePeriod('ordi:view:billHours.period', 'all');
  // A period that came with a link is for this once: the one kept for next time stays.
  const [linkPeriod, setLinkPeriod] = useState<FinancePeriod | null>(start ? { preset: 'custom', from: start.from, to: start.to } : null);
  const period = linkPeriod ?? lastPeriod;
  const setPeriod = linkPeriod ? setLinkPeriod : setLastPeriod;
  const [pickedCompany, setPickedCompany] = useState<string | null>(start?.companyId ?? null);
  // What was ticked or cleared by hand. The rest are in, or, opened from a link, those the link names.
  const [choice, setChoice] = useState<ReadonlyMap<string, boolean>>(new Map());
  const linked = start && pickedCompany === start.companyId && start.projectIds.length ? start.projectIds : null;
  const isPicked = (id: string) => choice.get(id) ?? (linked ? linked.includes(id) : true);
  const [grouping, setGrouping] = useState<Grouping>('task');
  const [currency, setCurrency] = useState<string | null>(start?.currency ?? null);
  const [includeUnrated, setIncludeUnrated] = useState(false);
  const [ratesOf, setRatesOf] = useState<PreviewProject | null>(null);

  const clientsQ = useQuery({
    queryKey: ['bill-hours', 'clients'],
    queryFn: () => api.get<{ data: UnbilledRow[] }>('/time/unbilled'),
    enabled: !fixedCompany,
  });
  const clients = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; hours: number }>();
    for (const r of clientsQ.data?.data ?? []) {
      const c = byId.get(r.companyId) ?? { id: r.companyId, name: r.companyName, hours: 0 };
      c.hours += r.hours;
      byId.set(r.companyId, c);
    }
    return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [clientsQ.data]);
  const companyId = fixedCompany ?? pickedCompany ?? (clients.length === 1 ? clients[0]!.id : null);

  // "All time" is an open period, not one that starts in 1970: the single line prints its dates.
  const range = period.preset === 'all' ? {} : { from: period.from, to: period.to };
  const selection = { companyId, ...range, grouping };
  const previewQ = useQuery({
    queryKey: ['bill-hours', 'preview', companyId, range.from, range.to, grouping, includeUnrated, linked?.join(), [...choice].map(([id, on]) => `${id}:${on}`).sort().join()],
    queryFn: async () => {
      const read = (projectIds?: string) => api.get<Preview>(`/invoices/from-time/preview${qs({ ...selection, includeUnrated: String(includeUnrated), projectIds })}`);
      const all = await read();
      const picked = all.projects.filter((p) => isPicked(p.projectId));
      if (picked.length === all.projects.length) return all;
      return picked.length ? read(picked.map((p) => p.projectId).join()) : { ...all, invoices: [], unrated: { hours: 0, entries: 0, included: false } };
    },
    enabled: !!companyId,
    // Another client's lines must not stand in while this one's load.
    placeholderData: (prev, q) => (q?.queryKey[2] === companyId ? keepPreviousData(prev) : undefined),
  });
  const preview = previewQ.data;
  const { view, stale } = queryView(previewQ, (d) => !(d as Preview).projects.length);
  const invoices = preview?.invoices ?? [];
  const invoice = invoices.find((i) => i.currency === currency) ?? invoices[0];
  const picked = (preview?.projects ?? []).filter((p) => isPicked(p.projectId));
  const unratedProjects = picked.filter((p) => p.unratedHours > 0);

  const create = useMutation({
    mutationFn: (i: PreviewInvoice) => api.post<{ id: string }>('/invoices/from-time', {
      ...selection, projectIds: picked.map((p) => p.projectId), currency: i.currency, includeUnrated, expectedTotal: i.total, expectedHours: i.hours, expectedRev: i.rev,
    }),
    onSuccess: ({ id }) => {
      for (const queryKey of [['invoices'], ['financeDashboard'], ['bill-hours'], ['projects-without-rate']]) void qc.invalidateQueries({ queryKey });
      onClose();
      navigate(`/finance/invoices/${id}`);
    },
    onError: (e) => {
      const changed = e instanceof ApiError && (e.details as { code?: string } | undefined)?.code === 'preview_changed';
      toast.error(changed ? t('billHours.changed') : e instanceof ApiError ? e.message : t('common.saveFailed'));
      void previewQ.refetch();
    },
  });
  // What is on screen has to be what gets made.
  const settled = !previewQ.isFetching && !stale;

  return (
    <>
      <DialogBody scroll space="loose">
        {!fixedCompany && (
          <Row label={t('billHours.client')}>
            {clientsQ.isLoading ? <Skeleton className="h-8" />
              : clientsQ.isError && !clientsQ.data ? <QueryFeedback pending={clientsQ.isFetching} onRetry={() => void clientsQ.refetch()} />
              : clients.length === 0 ? <EmptySection icon={<Clock size={14} />} title={t('billHours.noClients')} />
              : (
                <SearchSelect
                  className="w-full" triggerClassName="w-full" ariaLabel={t('billHours.client')} placeholder={t('billHours.pickClient')}
                  value={companyId}
                  options={clients.map((c) => ({ value: c.id, label: c.name, hint: fmtBillableHours(c.hours) }))}
                  onChange={(id) => { setPickedCompany(id); setChoice(new Map()); setCurrency(null); }}
                />
              )}
          </Row>
        )}
        {companyId && (
          <Row label={t('finance.period.label')}><PeriodPicker value={period} onChange={setPeriod} /></Row>
        )}
        {companyId && view === 'loading' && <Skeleton className="h-40" />}
        {companyId && (view === 'error' || stale) && <QueryFeedback stale={stale} pending={previewQ.isFetching} onRetry={() => void previewQ.refetch()} />}
        {view === 'empty' && (
          <EmptySection
            icon={<Clock size={14} />} title={t('billHours.none')}
            action={period.preset !== 'all' && <Button type="button" size="xs" variant="ghost" onClick={() => setPeriod({ preset: 'all', ...presetRange('all') })}>{t('billHours.allTime')}</Button>}
          />
        )}
        {view === 'ready' && (
          <Row label={t('billHours.projects')}>
            <ul className="divide-y divide-border rounded-lg border border-border">
              {preview!.projects.map((p) => (
                <li key={p.projectId} className="flex items-start gap-2.5 px-3 py-2">
                  <span className="mt-0.5"><Checkbox
                    checked={isPicked(p.projectId)} ariaLabel={p.projectName}
                    onChange={(on) => setChoice((prev) => new Map(prev).set(p.projectId, on))}
                  /></span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px]" title={p.projectName}>{p.projectName}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {fmtBillableHours(p.hours)}
                      {p.unratedHours > 0 && <span className="text-warning"> · {t('billHours.unrated').replace('{h}', fmtBillableHours(p.unratedHours))}</span>}
                    </p>
                  </div>
                  <Money amounts={p.amounts} className="shrink-0 items-end text-right text-[13px]" />
                </li>
              ))}
            </ul>
          </Row>
        )}
        {!!preview?.hiddenHours && <p className="text-xs text-muted-foreground">{t('billHours.hidden').replace('{h}', fmtBillableHours(preview.hiddenHours))}</p>}

        {view === 'ready' && preview!.unrated.hours > 0 && (
          <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs">
            <p className="flex items-start gap-2">
              <AlertTriangle size={14} className="mt-px shrink-0 text-warning" aria-hidden />
              {t(preview!.unrated.included ? 'billHours.unratedIn' : 'billHours.unratedOut').replace('{h}', fmtBillableHours(preview!.unrated.hours))}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {unratedProjects.filter((p) => p.canSetRate).map((p) => (
                <Button key={p.projectId} type="button" size="xs" variant="outline" className="max-w-full" onClick={() => setRatesOf(p)}>
                  <span className="truncate">{t('billHours.setRate')}{unratedProjects.length > 1 && `: ${p.projectName}`}</span>
                </Button>
              ))}
              {unratedProjects.some((p) => !p.canSetRate) && <span className="text-muted-foreground">{t('billHours.askRate')}</span>}
            </div>
            <div className="flex items-center gap-2">
              <Checkbox checked={includeUnrated} onChange={setIncludeUnrated} ariaLabel={t('billHours.unratedInclude')} />
              <button type="button" tabIndex={-1} aria-hidden className="text-left" onClick={() => setIncludeUnrated(!includeUnrated)}>{t('billHours.unratedInclude')}</button>
            </div>
          </div>
        )}

        {view === 'ready' && (
          <Row label={t('billHours.grouping')}>
            <SegmentedControl<Grouping>
              fit value={grouping} onChange={setGrouping}
              options={[
                { key: 'task', label: t('billHours.byTask') },
                ...(teammates ? [{ key: 'user' as const, label: t('billHours.byPerson') }] : []),
                { key: 'single', label: t('billHours.oneLine') },
              ]}
            />
          </Row>
        )}
        {invoices.length > 1 && (
          <Row label={t('common.currency')} hint={t('billHours.currency')}>
            <SegmentedControl<string>
              fit value={invoice!.currency} onChange={setCurrency}
              options={invoices.map((i) => ({ key: i.currency, label: fmtMoney(i.total, i.currency) }))}
            />
          </Row>
        )}
        {view === 'ready' && !picked.length && <p className="text-[13px] text-muted-foreground">{t('billHours.pickProject')}</p>}
        {view === 'ready' && invoice && (
          <Row label={t('billHours.invoice')}>
            <div className={cn('rounded-lg border border-border transition-opacity', previewQ.isPlaceholderData && 'opacity-60')} aria-busy={previewQ.isFetching}>
              <ul className="divide-y divide-border">
                {invoice.lines.map((l, i) => (
                  <li key={i} className="flex items-start justify-between gap-3 px-3 py-2">
                    <div className="min-w-0">
                      <p className="break-words text-[13px]">{l.description}</p>
                      <p className="text-xs text-muted-foreground tabular-nums">{fmtBillableHours(l.quantity)} × {fmtMoney(l.unitPrice, invoice.currency)}</p>
                    </div>
                    <span className="shrink-0 text-[13px] tabular-nums">{fmtMoney(l.amount, invoice.currency)}</span>
                  </li>
                ))}
              </ul>
              <div className="flex items-baseline justify-between gap-3 border-t border-border bg-muted/30 px-3 py-2 font-medium">
                <span className="text-[13px]">{t('common.total')} · {fmtBillableHours(invoice.hours)}</span>
                <span className="tabular-nums">{fmtMoney(invoice.total, invoice.currency)}</span>
              </div>
            </div>
          </Row>
        )}
      </DialogBody>
      <DialogFooter divided start={invoice && <span className="hidden text-xs text-muted-foreground sm:inline">{t('billHours.draftHint')}</span>}>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="button" size="sm" disabled={!invoice || !settled || create.isPending} onClick={() => create.mutate(invoice!)}>{t('finance.createDraft')}</Button>
      </DialogFooter>

      <Dialog open={!!ratesOf} onClose={() => setRatesOf(null)} title={ratesOf && t('billHours.ratesTitle').replace('{name}', ratesOf.projectName)} width={520}>
        {ratesOf && (
          <DialogBody>
            <p className="text-xs text-muted-foreground">{t('projects.hourlyRatesHint')}</p>
            <ProjectRatesList projectId={ratesOf.projectId} companyId={companyId} isAdmin={ratesOf.canSetRate} />
          </DialogBody>
        )}
      </Dialog>
    </>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="mb-1.5 text-xs font-medium text-muted-foreground">{label}</p>
      {hint && <p className="mb-2 text-xs text-muted-foreground">{hint}</p>}
      {children}
    </div>
  );
}
