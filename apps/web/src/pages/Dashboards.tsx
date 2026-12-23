import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../lib/api';
import { useNavigate, useOpen } from '../lib/router';
import {
  Button, Input, Select, Card, Badge, IconButton, PageHeader, EmptyState, Skeleton, Spinner, ProgressBar, cn, fmtMoney,
} from '../components/ui';
import { Dialog, DialogBody, DialogFooter, ConfirmDialog, DropdownMenu, MenuItem, toast } from '../components/overlays';
import { ChevronLeft, LayoutGrid, Lock, MoreHorizontal, Plus, Trash2, Users } from 'lucide-react';
import { useT, extendDict } from '../lib/i18n';

extendDict({
  en: {
    'dashboards.widgetsLabel': 'widgets',
    'dashboards.widget': 'widget',
    'dashboards.deleteWidgetBody': 'This widget and its configuration will be removed from the dashboard.',
    'dashboards.widgetDeleted': 'Widget deleted',
    'dashboards.widgetAdded': 'Widget added',
    'dashboards.dashboardCreated': 'Dashboard created',
    'dashboards.widgetsFew': 'widgets',
    'dashboards.src.tasks': 'Tasks',
    'dashboards.src.invoices': 'Invoices',
    'dashboards.src.deals': 'Deals',
  },
  uk: {
    'dashboards.widgetsLabel': 'віджетів',
    'dashboards.widget': 'віджет',
    'dashboards.deleteWidgetBody': 'Цей віджет і його налаштування буде видалено з дашборда.',
    'dashboards.widgetDeleted': 'Віджет видалено',
    'dashboards.widgetAdded': 'Віджет додано',
    'dashboards.dashboardCreated': 'Дашборд створено',
    'dashboards.widgetsFew': 'віджети',
    'dashboards.src.tasks': 'Задачі',
    'dashboards.src.invoices': 'Рахунки',
    'dashboards.src.deals': 'Угоди',
  },
});

interface DashboardSummary {
  id: string;
  name: string;
  visibility?: string;
}
interface WidgetLayout { x?: number; y?: number; w?: number; h?: number }
interface Widget {
  id: string;
  widgetType: string;
  source?: string;
  config?: any;
  layout?: WidgetLayout;
}
interface DashboardDetail extends DashboardSummary {
  widgets?: Widget[];
  /** Only the owner changes a dashboard's widgets; a shared one is read-only to everyone else. */
  canEdit?: boolean;
}
/** `currency` on sums of money: one point per key and currency. */
interface DataPoint { key?: string | null; value?: number | string | null; currency?: string | null }

const CHART_COLORS = ['#6366f1', '#22c55e', '#f59e0b', '#ef4444', '#06b6d4', '#a855f7', '#84cc16', '#f43f5e'];

export function DashboardsPage({ id }: { id?: string }) {
  return id ? <DashboardDetailView id={id} /> : <DashboardListView />;
}

/** Slavic plural buckets: 1 віджет · 2-4 віджети · 5+ віджетів (English collapses to two). */
function pluralKey(n: number): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'dashboards.widget';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'dashboards.widgetsFew';
  return 'dashboards.widgetsLabel';
}

/** Extra request per card (same pattern as ProjectProgress in Projects.tsx) – the list
 * endpoint doesn't include widgets, but the detail endpoint (shared cache key) does. */
function DashboardCardMeta({ id }: { id: string }) {
  const t = useT();
  const q = useQuery({
    queryKey: ['dashboard', id],
    queryFn: () => api.get<DashboardDetail>(`/dashboards/${id}`),
    staleTime: 30_000,
  });
  const n = q.data?.widgets?.length ?? 0;
  return (
    <span className="inline-flex items-center gap-1 tabular-nums">
      <LayoutGrid size={12} />
      {q.isLoading ? '–' : `${n} ${t(pluralKey(n))}`}
    </span>
  );
}

function DashboardListView() {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const open = useOpen();
  const list = useQuery({
    queryKey: ['dashboards'],
    queryFn: () => api.get<{ data: DashboardSummary[] }>('/dashboards'),
  });

  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<'private' | 'workspace'>('private');
  const create = useMutation({
    mutationFn: () => api.post<DashboardSummary>('/dashboards', { name, visibility }),
    onSuccess: (d) => {
      setName('');
      setShowForm(false);
      qc.invalidateQueries({ queryKey: ['dashboards'] });
      toast(t('dashboards.dashboardCreated'));
      if (d?.id) navigate('/dashboards/' + d.id);
    },
    onError: () => toast.error(t('dashboards.createFailed')),
  });

  const dashboards = list.data?.data ?? [];

  return (
    <div>
      <PageHeader
        title={t('nav.dashboards')}
        subtitle={t('dashboards.subtitle')}
        actions={<Button size="sm" onClick={() => setShowForm(true)}><Plus size={14} /> {t('dashboards.newDashboard')}</Button>}
      />

      <Dialog open={showForm} onClose={() => setShowForm(false)} title={t('dashboards.newDashboard')} width={420}>
        <DialogBody
          onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}
        >
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">{t('common.name')}</label>
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t('dashboards.namePlaceholder')} />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">{t('dashboards.visibility')}</label>
            <Select value={visibility} onChange={(e) => setVisibility(e.target.value as 'private' | 'workspace')} className="w-full">
              <option value="private">{t('dashboards.private')}</option>
              <option value="workspace">{t('dashboards.workspace')}</option>
            </Select>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowForm(false)}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" disabled={create.isPending || !name.trim()}>{create.isPending ? <Spinner /> : t('common.create')}</Button>
          </DialogFooter>
        </DialogBody>
      </Dialog>

      <div className="launcher-gap p-6">
        {list.isLoading ? (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {[0, 1, 2].map((i) => <Skeleton key={i} className="h-28 w-full" />)}
          </div>
        ) : list.isError ? (
          <EmptyState title={t('dashboards.loadFailed')} />
        ) : dashboards.length === 0 ? (
          <EmptyState
            icon={<LayoutGrid size={20} />}
            title={t('dashboards.empty')}
            hint={t('dashboards.emptyHint')}
            action={<Button size="sm" onClick={() => setShowForm(true)}><Plus size={14} /> {t('dashboards.newDashboard')}</Button>}
          />
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {dashboards.map((d, i) => (
              <button
                key={d.id}
                className="row-enter text-left"
                style={{ ['--i' as string]: Math.min(i, 10) }}
                onClick={(e) => open('/dashboards/' + d.id, e)}
                onAuxClick={(e) => open('/dashboards/' + d.id, e)}
              >
                <Card className="flex h-28 flex-col justify-between p-4 transition-colors duration-150 hover:border-border-strong hover:bg-muted/40">
                  <div className="flex items-center gap-2.5">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                      <LayoutGrid size={16} />
                    </span>
                    <span className="min-w-0 truncate text-[13px] font-medium">{d.name}</span>
                  </div>
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <DashboardCardMeta id={d.id} />
                    <span className="inline-flex items-center gap-1">
                      {d.visibility === 'workspace' ? <Users size={12} /> : <Lock size={12} />}
                      {d.visibility === 'workspace' ? t('dashboards.workspace') : t('dashboards.private')}
                    </span>
                  </div>
                </Card>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function DashboardDetailView({ id }: { id: string }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const dash = useQuery({
    queryKey: ['dashboard', id],
    queryFn: () => api.get<DashboardDetail>(`/dashboards/${id}`),
  });

  const [showAdd, setShowAdd] = useState(false);
  const [wForm, setWForm] = useState({ widgetType: 'bar', source: 'tasks', groupBy: 'status', metric: 'count' });
  const addWidget = useMutation({
    mutationFn: () =>
      api.post(`/dashboards/${id}/widgets`, {
        widgetType: wForm.widgetType,
        source: wForm.source,
        config: { filters: {}, groupBy: wForm.groupBy, metric: wForm.metric },
        layout: { x: 0, y: 0, w: 4, h: 3 },
      }),
    onSuccess: () => {
      setShowAdd(false);
      qc.invalidateQueries({ queryKey: ['dashboard', id] });
      toast(t('dashboards.widgetAdded'));
    },
    onError: () => toast.error(t('dashboards.addWidgetFailed')),
  });
  const deleteWidget = useMutation({
    mutationFn: (widgetId: string) => api.del(`/dashboards/${id}/widgets/${widgetId}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['dashboard', id] });
      toast(t('dashboards.widgetDeleted'));
    },
    onError: () => toast.error(t('dashboards.dataFailed')),
  });

  if (dash.isLoading) {
    return (
      <div>
        <PageHeader title={<Skeleton className="h-5 w-48" />} />
        <div className="grid grid-cols-12 gap-3 p-6">
          {[0, 1, 2].map((i) => (
            <div key={i} style={{ gridColumn: 'span 4' }}><Skeleton className="h-56 w-full" /></div>
          ))}
        </div>
      </div>
    );
  }
  if (dash.isError || !dash.data) {
    const status = dash.error instanceof ApiError ? dash.error.status : undefined;
    return (
      <div>
        <PageHeader title={t('nav.dashboard')} />
        <EmptyState
          icon={<LayoutGrid size={20} />}
          title={status === 403 ? t('dashboards.noAccess') : status === 404 ? t('dashboards.notFound') : t('dashboards.loadOneFailed')}
          action={<Button variant="outline" size="sm" onClick={() => navigate('/dashboards')}><ChevronLeft size={14} /> {t('dashboards.all')}</Button>}
        />
      </div>
    );
  }

  const widgets = dash.data.widgets ?? [];
  const canEdit = dash.data.canEdit === true;

  return (
    <div>
      <PageHeader
        title={
          <span className="flex items-center gap-1.5">
            <IconButton size="sm" onClick={() => navigate('/dashboards')} title={t('dashboards.all')}>
              <ChevronLeft size={16} />
            </IconButton>
            <span className="truncate">{dash.data.name}</span>
          </span>
        }
        subtitle={dash.data.visibility === 'workspace' ? t('dashboards.visibleToWorkspace') : t('dashboards.private')}
        actions={canEdit ? <Button size="sm" onClick={() => setShowAdd(true)}><Plus size={14} /> {t('dashboards.addWidget')}</Button> : undefined}
      />

      <Dialog open={showAdd} onClose={() => setShowAdd(false)} title={t('dashboards.addWidget')} width={560}>
        <DialogBody
          space="none" className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => { e.preventDefault(); addWidget.mutate(); }}
        >
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">{t('dashboards.type')}</label>
            <Select value={wForm.widgetType} onChange={(e) => setWForm((f) => ({ ...f, widgetType: e.target.value }))}>
              <option value="bar">{t('dashboards.typeBar')}</option>
              <option value="line">{t('dashboards.typeLine')}</option>
              <option value="pie">{t('dashboards.typePie')}</option>
              <option value="number">{t('dashboards.typeNumber')}</option>
              <option value="table">{t('dashboards.typeTable')}</option>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">{t('dashboards.source')}</label>
            <Select value={wForm.source} onChange={(e) => setWForm((f) => ({ ...f, source: e.target.value }))}>
              <option value="tasks">{t('common.tasks')}</option>
              <option value="invoices">{t('finance.invoices')}</option>
              <option value="deals">{t('nav.deals')}</option>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">{t('time.groupBy')}</label>
            <Input
              value={wForm.groupBy}
              onChange={(e) => setWForm((f) => ({ ...f, groupBy: e.target.value }))}
              placeholder="status / priority / assignee"
              className="w-44"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-muted-foreground">{t('dashboards.metric')}</label>
            <Select value={wForm.metric} onChange={(e) => setWForm((f) => ({ ...f, metric: e.target.value }))}>
              <option value="count">{t('dashboards.metricCount')}</option>
              <option value="sum_amount">{t('dashboards.metricSumAmount')}</option>
              <option value="sum_estimate">{t('dashboards.metricSumEstimate')}</option>
            </Select>
          </div>
          <div className="ml-auto flex gap-2 pt-1">
            <Button type="button" variant="ghost" size="sm" onClick={() => setShowAdd(false)}>{t('common.cancel')}</Button>
            <Button type="submit" size="sm" disabled={addWidget.isPending}>{addWidget.isPending ? <Spinner /> : t('common.add')}</Button>
          </div>
        </DialogBody>
      </Dialog>

      <div className="launcher-gap p-6">
        {widgets.length === 0 ? (
          <EmptyState
            icon={<LayoutGrid size={20} />}
            title={t('dashboards.noWidgets')}
            hint={canEdit ? t('dashboards.noWidgetsHint') : undefined}
            action={canEdit ? <Button size="sm" onClick={() => setShowAdd(true)}><Plus size={14} /> {t('dashboards.addWidget')}</Button> : undefined}
          />
        ) : (
          <div className="grid grid-cols-12 gap-3">
            {widgets.map((w, i) => (
              <WidgetCard
                key={w.id}
                dashboardId={id}
                widget={w}
                index={i}
                deleting={deleteWidget.isPending && deleteWidget.variables === w.id}
                onDelete={canEdit ? () => deleteWidget.mutate(w.id) : undefined}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Group keys come back as raw enum values (`partially_paid`, `urgent`). Reuse the
 * translations the finance and task pages already register, and fall back to a
 * humanised form so a free-text groupBy never shows snake_case.
 */
function pointLabel(t: (k: string, f?: string) => string, source: string | undefined, key: string): string {
  const humanized = key.replace(/_/g, ' ');
  if (source === 'invoices' || source === 'deals') return t(`finance.status.${key}`, humanized);
  if (source === 'tasks') return t(`task.priority.${key}`, humanized);
  return humanized;
}

function WidgetCard({ dashboardId, widget, index, deleting, onDelete }: {
  dashboardId: string; widget: Widget; index: number; deleting: boolean; onDelete?: () => void;
}) {
  const t = useT();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const w = Math.min(Math.max(widget.layout?.w ?? 4, 2), 12);
  const h = widget.layout?.h ?? 3;
  const data = useQuery({
    queryKey: ['widgetData', dashboardId, widget.id],
    queryFn: async () => {
      try {
        return await api.get<{ data: DataPoint[] }>(`/dashboards/${dashboardId}/widgets/${widget.id}/data`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 403) return { forbidden: true as const, data: [] as DataPoint[] };
        throw err;
      }
    },
  });

  const sourceLabel = widget.source ? t(`dashboards.src.${widget.source}`, widget.source) : widget.widgetType;
  const title = widget.config?.groupBy
    ? `${sourceLabel} · ${widget.config.groupBy}`
    : sourceLabel;

  const points: { key: string; value: number; currency?: string }[] = (data.data?.data ?? []).map((p) => ({
    currency: p.currency ?? undefined,
    key: p.key != null && p.key !== '' ? pointLabel(t, widget.source, String(p.key)) : '–',
    value: Number(p.value ?? 0),
  }));
  const currencies = [...new Set(points.map((p) => p.currency))];
  const forbidden = (data.data as { forbidden?: boolean } | undefined)?.forbidden === true;

  return (
    <div className="row-enter" style={{ gridColumn: `span ${w}`, minHeight: h * 80, ['--i' as string]: Math.min(index, 10) }}>
      <Card className="flex h-full flex-col p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="truncate text-[13px] font-medium capitalize">{title}</span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Badge className="bg-muted text-[10px] uppercase tracking-wide text-muted-foreground">{widget.widgetType}</Badge>
            {onDelete && (
              <DropdownMenu align="end" trigger={<IconButton size="sm" title={t('people.actions')}><MoreHorizontal size={14} /></IconButton>}>
                <MenuItem icon={<Trash2 size={13} />} danger onSelect={() => setConfirmOpen(true)}>{t('dashboards.deleteWidget')}</MenuItem>
              </DropdownMenu>
            )}
          </div>
        </div>
        <div className="min-h-0 flex-1">
          {data.isLoading ? (
            <Skeleton className="h-full min-h-16 w-full" />
          ) : forbidden ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t('dashboards.widgetForbidden')}</p>
          ) : data.isError ? (
            <p className="py-4 text-center text-xs text-destructive">{t('dashboards.dataFailed')}</p>
          ) : points.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">{t('dashboards.noData')}</p>
          ) : (
            // Amounts in two currencies do not compare, let alone add up: each gets a chart of its own.
            <div className={cn(currencies.length > 1 ? 'space-y-3' : 'h-full')}>
              {currencies.map((currency) => (
                <div key={currency ?? 'all'} className={cn(currencies.length === 1 && 'h-full')}>
                  {currencies.length > 1 && widget.widgetType !== 'number' && <div className="mb-1 text-[11px] font-medium text-muted-foreground">{currency}</div>}
                  <WidgetBody type={widget.widgetType} points={points.filter((p) => p.currency === currency)} currency={currency} small={currencies.length > 1} />
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>
      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={() => { onDelete?.(); setConfirmOpen(false); }}
        title={t('dashboards.deleteWidget')}
        body={t('dashboards.deleteWidgetBody')}
        confirmLabel={t('common.delete')}
        danger
        pending={deleting}
      />
    </div>
  );
}

function WidgetBody({ type, points, currency, small }: { type: string; points: { key: string; value: number }[]; currency?: string; small?: boolean }) {
  if (type === 'number') {
    const total = points.reduce((a, p) => a + p.value, 0);
    return (
      <div className="flex h-full items-center justify-center">
        <span className={cn('font-bold tabular-nums', small ? 'text-2xl' : currency ? 'text-3xl' : 'text-4xl')}>{currency ? fmtMoney(total, currency) : Number.isInteger(total) ? total : total.toFixed(2)}</span>
      </div>
    );
  }

  if (type === 'pie') {
    const total = points.reduce((a, p) => a + p.value, 0) || 1;
    return (
      <ul className="space-y-1.5">
        {points.map((p, i) => (
          <li key={p.key + i} className="flex items-center gap-2 text-xs">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: CHART_COLORS[i % CHART_COLORS.length] }} />
            <span className="min-w-0 flex-1 truncate">{p.key}</span>
            <span className="tabular-nums text-muted-foreground">{p.value}</span>
            <span className="w-10 text-right tabular-nums font-medium">{((p.value / total) * 100).toFixed(0)}%</span>
          </li>
        ))}
      </ul>
    );
  }

  if (type === 'table') {
    return (
      <table className="w-full text-xs">
        <tbody>
          {points.map((p, i) => (
            <tr key={p.key + i} className={cn('border-border', i < points.length - 1 && 'border-b')}>
              <td className="py-1.5 pr-2">{p.key}</td>
              <td className="py-1.5 text-right tabular-nums">{p.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  if (type === 'line') return <LineChart points={points} />;

  const max = Math.max(...points.map((p) => p.value), 1);
  return (
    <div className="space-y-2">
      {points.map((p, i) => (
        <div key={p.key + i} className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="min-w-0 truncate text-muted-foreground" title={p.key}>{p.key}</span>
            <span className="shrink-0 tabular-nums font-medium">{p.value}</span>
          </div>
          <ProgressBar value={(p.value / max) * 100} color={CHART_COLORS[i % CHART_COLORS.length]} />
        </div>
      ))}
    </div>
  );
}

/**
 * Hand-rolled line chart – the app draws its own SVG rather than pulling in a
 * charting library for a handful of points.
 */
function LineChart({ points }: { points: { key: string; value: number }[] }) {
  const t = useT();
  if (points.length === 0) return null;
  if (points.length === 1) {
    return (
      <div className="flex h-full items-center justify-center">
        <span className="text-4xl font-bold tabular-nums">{points[0]!.value}</span>
      </div>
    );
  }

  const W = 100;
  const H = 40;
  const max = Math.max(...points.map((p) => p.value), 1);
  const stepX = W / (points.length - 1);
  const xy = points.map((p, i) => [i * stepX, H - (p.value / max) * H] as const);
  const line = xy.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ');
  const area = `0,${H} ${line} ${W},${H}`;
  const color = CHART_COLORS[0]!;

  return (
    <div className="flex h-full flex-col">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-24 w-full overflow-visible" role="img"
        aria-label={t('dashboards.lineChart', 'Line chart')}>
        <polygon points={area} fill={color} opacity={0.12} />
        <polyline points={line} fill="none" stroke={color} strokeWidth={1.2}
          vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
        {xy.map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r={1.6} fill={color} vectorEffect="non-scaling-stroke">
            <title>{`${points[i]!.key}: ${points[i]!.value}`}</title>
          </circle>
        ))}
      </svg>
      <div className="mt-2 flex justify-between gap-2 text-[10px] text-faint">
        <span className="truncate">{points[0]!.key}</span>
        <span className="truncate">{points[points.length - 1]!.key}</span>
      </div>
    </div>
  );
}
