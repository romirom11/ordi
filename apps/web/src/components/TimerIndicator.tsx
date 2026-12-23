import { Square, TriangleAlert } from 'lucide-react';
import { useCan } from '../lib/auth';
import { useT } from '../lib/i18n';
import { timerLabel, useActiveTimer, useStopTimer, useTimerElapsed } from '../lib/timer';
import { RailTip, useRail } from './rail';
import { IconButton, Spinner } from './ui';

function fmt(sec: number): string {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function TimerIndicator() {
  const t = useT();
  const can = useCan();
  const timerQ = useActiveTimer(can('time.track'));
  const timer = timerQ.data ?? null;
  const elapsed = useTimerElapsed(timer, timerQ.dataUpdatedAt);
  const stop = useStopTimer();
  const rail = useRail();
  if (!can('time.track')) return null;
  if (rail && (timer || timerQ.isError)) {
    const name = !timer ? t('time.timerUnavailable', 'Could not check the timer. Retry')
      : `${t('time.stopTimer', 'Stop timer')} · ${timerLabel(timer, t) ?? 'timer'}`;
    // The time shown may be behind: said here as the wide menu says it under the timer.
    const stale = timer && timerQ.isError ? t('time.timerStale', 'Timer status could not be refreshed') : null;
    return (
      <RailTip label={timer ? <>{name} <span className="font-mono">{fmt(elapsed)}</span>{stale && <span className="text-destructive">{stale}</span>}</> : name}>
        <button
          type="button"
          aria-label={stale ? `${name}. ${stale}` : name}
          disabled={stop.isPending}
          onClick={() => { if (timer) stop.mutate(timer); else void timerQ.refetch(); }}
          className="flex w-full flex-col items-center gap-1 rounded-md bg-primary/10 py-1.5 text-destructive transition-colors duration-150 hover:bg-primary/15"
        >
          {timer && <span className="font-mono text-[9px] leading-none text-foreground">{fmt(elapsed).slice(0, 5)}</span>}
          {stale && <TriangleAlert size={12} className="text-warning" />}
          {stop.isPending ? <Spinner /> : timer ? <Square size={12} /> : <TriangleAlert size={14} />}
        </button>
      </RailTip>
    );
  }
  if (!timer) return timerQ.isError ? (
    <button type="button" onClick={() => void timerQ.refetch()} className="text-xs text-destructive">
      {t('time.timerUnavailable', 'Could not check the timer. Retry')}
    </button>
  ) : null;

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md bg-primary/10 px-2 py-1 text-xs">
      <span className="font-mono">{fmt(elapsed)}</span>
      <span className="truncate text-muted-foreground" title={timer.title ?? undefined}>{timerLabel(timer, t) ?? 'timer'}</span>
      <IconButton type="button" onClick={() => stop.mutate(timer)} disabled={stop.isPending} className="ml-auto text-destructive" aria-label={t('time.stopTimer', 'Stop timer')} title={t('time.stopTimer', 'Stop timer')}>
        {stop.isPending ? <Spinner /> : <Square size={12} />}
      </IconButton>
      {timerQ.isError && <span role="status" className="w-full text-destructive">{t('time.timerStale', 'Timer status could not be refreshed')}</span>}
    </div>
  );
}
