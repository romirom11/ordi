/**
 * The rubric balance (plan 2026-11-30-001, U5, R17): for one brand and a
 * period, each rubric's share of the publications planned and published
 * against its target. A rubric whose share strays from its target by more
 * than the workspace's threshold is marked drifting, with the drift in
 * points, an icon and words – never by colour alone.
 *
 * It sits beside the calendar on the Plan tab and beside the idea bank on
 * the Ideas tab: where a planner decides what to write next. A guest of a
 * brand's project reads no balance, so their brands are not offered.
 */
import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BarChart3 } from 'lucide-react';
import { useT } from '../../lib/i18n';
import { today as todayDate, weekStartsOn } from '../../lib/dates';
import { useRubricBalance, type ContentBrand, type RubricBalanceRow } from '../../lib/queries';
import { SegmentedControl, Skeleton, cn } from '../ui';
import { DateField } from '../DatePicker';
import { SearchSelect } from '../SearchSelect';
import { BrandDot } from './shared';
import { fill } from './i18n';
import { barScale, barWidth, dayValue, periodRange, signed, type BalancePeriod } from './balance';
import './ideasI18n';

export function RubricBalancePanel({ brands, brandId: preferred, refreshAt, onOpenItem, className }: {
  brands: ContentBrand[];
  /** The brand to show first, e.g. the one the plan is filtered to. */
  brandId?: string;
  /** When what the panel counts may have changed (the plan's items reloaded): it reloads too. */
  refreshAt?: number;
  onOpenItem?: (id: string) => void;
  className?: string;
}) {
  const t = useT();
  const qc = useQueryClient();
  // Brands whose card this reader reads: a guest's brands carry no rubrics.
  const own = brands.filter((b) => b.rubrics !== undefined);
  const [picked, setPicked] = useState<string | null>(null);
  const brandId = (picked && own.some((b) => b.id === picked) ? picked : null)
    ?? (preferred && own.some((b) => b.id === preferred) ? preferred : null)
    ?? own[0]?.id ?? null;
  useEffect(() => { setPicked(null); }, [preferred]);
  const [period, setPeriod] = useState<BalancePeriod>('month');
  const now = todayDate();
  const [custom, setCustom] = useState(() => ({ from: dayValue(new Date(now.getFullYear(), now.getMonth(), 1)), to: dayValue(now) }));
  const range = useMemo(
    () => periodRange(period, now, weekStartsOn(), custom),
    [period, custom.from, custom.to, now.getTime()], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const q = useRubricBalance(range ? brandId : null, range?.from ?? '', range?.to ?? '');
  useEffect(() => {
    if (refreshAt) qc.invalidateQueries({ queryKey: ['content-rubric-balance'] });
  }, [refreshAt]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!own.length) return null;
  const bal = q.data;
  const scale = bal ? barScale(bal.rubrics) : 10;
  const drifting = bal?.rubrics.filter((r) => r.drifting).length ?? 0;

  return (
    <aside
      className={cn('w-72 shrink-0 rounded-lg border border-border bg-card p-3', className)}
      aria-label={t('balance.title')}
      data-testid="rubric-balance"
    >
      <div className="mb-2 flex items-center gap-2">
        <BarChart3 size={14} className="text-muted-foreground" />
        <h3 className="text-xs font-semibold">{t('balance.title')}</h3>
      </div>
      {own.length > 1 ? (
        <SearchSelect
          className="mb-2 w-full"
          value={brandId ?? ''}
          onChange={setPicked}
          ariaLabel={t('content.filter.brand')}
          options={own.map((b) => ({ value: b.id, label: b.name, icon: <BrandDot color={b.color} size={8} /> }))}
        />
      ) : (
        <p className="mb-2 flex items-center gap-1.5 text-[13px] font-medium"><BrandDot color={own[0]!.color} size={10} />{own[0]!.name}</p>
      )}
      <SegmentedControl<BalancePeriod>
        value={period}
        onChange={setPeriod}
        options={[
          { key: 'week', label: t('balance.week') },
          { key: 'month', label: t('balance.month') },
          { key: 'custom', label: t('balance.custom') },
        ]}
        className="mb-2 w-full"
      />
      {period === 'custom' && (
        <div className="mb-2 grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-0.5 block text-[11px] text-muted-foreground">{t('balance.from')}</span>
            <DateField size="sm" clearable={false} value={custom.from} onChange={(v) => setCustom((c) => ({ ...c, from: v ?? '' }))} aria-label={t('balance.from')} />
          </label>
          <label className="block">
            <span className="mb-0.5 block text-[11px] text-muted-foreground">{t('balance.to')}</span>
            <DateField size="sm" clearable={false} value={custom.to} onChange={(v) => setCustom((c) => ({ ...c, to: v ?? '' }))} aria-label={t('balance.to')} />
          </label>
        </div>
      )}

      {!range ? (
        <p className="text-xs text-muted-foreground">{t('balance.pickRange')}</p>
      ) : q.isLoading ? (
        <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-8 w-full" />)}</div>
      ) : q.isError || !bal ? (
        <p className="text-xs text-destructive">{t('balance.loadFailed')}</p>
      ) : (
        <>
          <p className="mb-2 text-[11px] text-muted-foreground" data-testid="rubric-balance-total">
            {fill(t('balance.counted'), { n: bal.total })}
            {' · '}
            {bal.rubrics.length > 0 && <>{' · '}{drifting ? fill(t('balance.driftingCount'), { n: drifting }) : t('balance.onTrack')}</>}
          </p>
          {bal.rubrics.length === 0 ? (
            // No live rubrics yet: say how to set them up, in place of the rows.
            // The total and the publications that need a rubric stay below.
            <p className="text-xs text-muted-foreground" data-testid="rubric-balance-setup">{t('balance.noRubrics')}</p>
          ) : (
            <>
              <div className="mb-2 flex items-center gap-3 text-[11px] text-muted-foreground" aria-hidden>
                <span className="flex items-center gap-1"><span className="h-1.5 w-3 rounded-full bg-foreground/60" />{t('balance.actual')}</span>
                <span className="flex items-center gap-1"><span className="h-1.5 w-3 rounded-full bg-muted-foreground/30" />{t('balance.target')}</span>
              </div>
              <ul className="space-y-1">
                {bal.rubrics.map((r) => <BalanceRow key={r.id} row={r} scale={scale} threshold={bal.threshold} />)}
              </ul>
            </>
          )}
          <dl className="mt-3 space-y-1 border-t border-border pt-2 text-[11px] text-muted-foreground">
            {bal.rubrics.length > 0 && (
              <div className="flex justify-between gap-2">
                <dt>{t('balance.targetSum')}</dt>
                <dd className={cn('tabular-nums', bal.targetSum !== 100 && 'text-warning')} data-testid="rubric-balance-target-sum">{bal.targetSum}%</dd>
              </div>
            )}
            <div className="flex justify-between gap-2">
              <dt>{t('balance.threshold')}</dt>
              <dd className="tabular-nums">±{bal.threshold} {t('balance.pp')}</dd>
            </div>
            {bal.archivedRubrics.count > 0 && (
              <div className="flex justify-between gap-2">
                <dt>{t('balance.archived')}</dt>
                <dd className="tabular-nums">{bal.archivedRubrics.count}</dd>
              </div>
            )}
          </dl>
          {bal.withoutRubric.count > 0 && (
            <div className="mt-2 rounded-md bg-muted/50 p-2">
              <p className="text-[11px] font-medium">{fill(t('balance.withoutRubric'), { n: bal.withoutRubric.count })}</p>
              <p className="mb-1 text-[11px] text-faint">{t('balance.withoutRubricHint')}</p>
              <ul className="space-y-0.5">
                {bal.withoutRubric.items.slice(0, 5).map((i) => (
                  <li key={i.id}>
                    <button
                      type="button"
                      className="w-full truncate text-left text-[11px] text-muted-foreground hover:text-foreground"
                      onClick={() => onOpenItem?.(i.id)}
                      disabled={!onOpenItem}
                    >
                      {i.topic.trim() || t('content.untitled')} · {i.account}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </aside>
  );
}

function BalanceRow({ row: r, scale, threshold }: { row: RubricBalanceRow; scale: number; threshold: number }) {
  const t = useT();
  const share = r.share ?? 0;
  const hover = r.targetShare === null
    ? fill(t('balance.hoverNoTarget'), { name: r.name, share, n: r.count })
    : fill(t('balance.hover'), { name: r.name, share, n: r.count, target: r.targetShare });
  return (
    <li
      className={cn('rounded-md px-1.5 py-1', r.drifting && 'bg-warning/10')}
      title={hover}
      data-testid="rubric-balance-row"
      data-drifting={r.drifting ? 'true' : 'false'}
    >
      <div className="flex items-baseline gap-1.5 text-xs">
        <span className="h-2 w-2 shrink-0 self-center rounded-full" style={{ backgroundColor: r.color }} aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium">{r.name}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {r.share === null ? '–' : `${r.share}%`}
          <span className="text-faint"> / {r.targetShare === null ? t('balance.noTarget') : `${r.targetShare}%`}</span>
        </span>
      </div>
      <div className="mt-1 space-y-[2px]" aria-hidden>
        <div className="h-1.5 rounded-full bg-muted">
          <div className="h-1.5 rounded-full" style={{ width: `${barWidth(r.share, scale)}%`, backgroundColor: r.color }} />
        </div>
        {r.targetShare !== null && (
          <div className="h-1 rounded-full bg-muted/60">
            <div className="h-1 rounded-full bg-muted-foreground/30" style={{ width: `${barWidth(r.targetShare, scale)}%` }} />
          </div>
        )}
      </div>
      {r.drifting && r.drift !== null && (
        <p className="mt-1 flex items-center gap-1 text-[11px] font-medium text-warning" data-testid="rubric-balance-drift">
          <AlertTriangle size={11} aria-hidden />
          {fill(t(r.drift > 0 ? 'balance.over' : 'balance.under'), { n: signed(r.drift), threshold })}
        </p>
      )}
    </li>
  );
}
