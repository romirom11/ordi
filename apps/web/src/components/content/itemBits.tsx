/**
 * Small pieces every view of a publication shares: its status, account,
 * type, time and the title it is known by.
 */
import type { ContentItemStatus } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { appLocale, formatClock } from '../../lib/dates';
import type { ContentItem } from '../../lib/queries';
import { cn } from '../ui';
import { NetworkIcon } from './shared';
import { fill } from './i18n';
import './planI18n';

/** Status tones from the theme tokens: review waits, approved is good to go, published is done. */
export const STATUS_TONE: Record<ContentItemStatus, string> = {
  idea: 'bg-muted text-muted-foreground',
  draft: 'bg-muted text-foreground/80',
  in_review: 'bg-warning/15 text-warning',
  approved: 'bg-success/15 text-success',
  published: 'bg-primary/15 text-primary',
  paused: 'bg-muted text-faint',
};

export function StatusBadge({ status, returned, className }: { status: ContentItemStatus; returned?: boolean; className?: string }) {
  const t = useT();
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1', className)}>
      <span className={cn('min-w-0 truncate rounded px-1.5 py-px text-[11px] font-medium', STATUS_TONE[status])}>{t(`content.status.${status}`)}</span>
      {returned && <span className="min-w-0 truncate rounded bg-destructive/10 px-1.5 py-px text-[11px] font-medium text-destructive">{t('content.returnedMark')}</span>}
    </span>
  );
}

export function AccountLabel({ account, className }: { account: ContentItem['account']; className?: string }) {
  return (
    <span className={cn('inline-flex min-w-0 items-center gap-1', className)} title={account.network.name}>
      <NetworkIcon kind={account.network.kind} size={12} />
      <span className="truncate">{account.handle}</span>
    </span>
  );
}

/** The topic, or the first line of the text when there is none. */
export function itemTitle(item: Pick<ContentItem, 'topic' | 'parts'>, untitled: string): string {
  if (item.topic.trim()) return item.topic.trim();
  const first = (item.parts[0]?.body ?? '').split('\n')[0]!.trim();
  if (!first) return untitled;
  return first.length > 80 ? `${first.slice(0, 79).trimEnd()}…` : first;
}

/** Hours and minutes in the reader's zone. */
export function fmtTime(iso: string): string {
  return formatClock(iso);
}

/** A day heading: weekday, day and month. */
export function fmtDayHeading(d: Date): string {
  return d.toLocaleDateString(appLocale(), { weekday: 'short', day: 'numeric', month: 'short' });
}

/** Whoever answered on a client's page: the name they typed, if any, which proves nobody. */
export function clientLabel(name: string | null | undefined, t: (k: string) => string): string {
  return `${name || t('content.client')} (${t('content.viaLink')})`;
}

/** Date and time in the reader's zone. */
export function fmtWhen(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString(appLocale(), { weekday: 'short', day: 'numeric', month: 'short' })}, ${formatClock(d)}`;
}

/** A part's label in a thread: "1/", "2/", as it is numbered when posted. */
export function partLabel(i: number, total: number, t: (k: string) => string): string {
  return total > 1 ? `${i + 1}/` : fill(t('content.item.part'), { n: i + 1 });
}
