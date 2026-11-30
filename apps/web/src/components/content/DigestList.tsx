/**
 * The tomorrow digest as the bell shows it (plan 2026-11-30-001, U8, R23):
 * how many publications tomorrow and how many are not approved, then the
 * first few by brand – time, account, topic – with anything not approved
 * flagged. Times are the workspace zone's, the day the digest lists; the
 * zone is named when the reader's own reads differently. The row itself
 * opens tomorrow in the plan's day list.
 */
import type { ContentDigestPayload } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { cn } from '../ui';
import { BrandDot, NetworkIcon } from './shared';
import { StatusBadge } from './itemBits';
import { digestClock } from './digestTime';
import { fill } from './i18n';
import './digestI18n';

/** Lines the bell has room for; the day list has the rest. */
const MAX_LINES = 6;

export function DigestSummary({ payload }: { payload: Record<string, unknown> }) {
  const t = useT();
  const digest = payload as unknown as Partial<ContentDigestPayload>;
  const brands = Array.isArray(digest.brands) ? digest.brands : [];
  const total = Number(digest.total ?? 0);
  const notApproved = Number(digest.notApproved ?? 0);
  const first = brands.flatMap((b) => b.items)[0]?.publishAt;
  const clock = digestClock(digest.timeZone, first ? new Date(first) : new Date());
  let room = MAX_LINES;
  return (
    <div className="mt-0.5 min-w-0 space-y-1" data-testid="content-digest">
      <div className={cn('text-[11px]', notApproved ? 'text-warning' : 'text-muted-foreground')}>
        {notApproved ? fill(t('content.digest.summary'), { total, notApproved }) : fill(t('content.digest.allApproved'), { total })}
      </div>
      {clock.zoneLabel && (
        <div className="text-[11px] text-faint" data-testid="content-digest-zone">{fill(t('content.digest.zone'), { zone: clock.zoneLabel })}</div>
      )}
      {brands.map((b) => {
        const shown = b.items.slice(0, Math.max(room, 0));
        room -= shown.length;
        if (!shown.length) return null;
        return (
          <div key={b.id} className="min-w-0">
            <div className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
              <BrandDot color={b.color} size={7} />
              <span className="truncate">{b.name}</span>
            </div>
            <ul className="mt-0.5 space-y-0.5">
              {shown.map((it) => (
                <li key={it.id} className="flex min-w-0 items-center gap-1.5 text-[11px]">
                  <span className="shrink-0 tabular-nums text-muted-foreground">{clock.time(it.publishAt)}</span>
                  <NetworkIcon kind={it.network} size={11} className="text-faint" />
                  <span className="min-w-0 flex-1 truncate">{it.topic || t('content.untitled')}</span>
                  {it.blocked && <span className="shrink-0 rounded bg-destructive/10 px-1 text-[10px] font-medium text-destructive">{t('content.digest.blocked')}</span>}
                  {it.notApproved && <StatusBadge status={it.status} returned={it.returned} className="[&>span]:text-[10px]" />}
                </li>
              ))}
            </ul>
          </div>
        );
      })}
      {total > MAX_LINES && <div className="text-[11px] text-faint">{fill(t('content.digest.more'), { n: total - MAX_LINES })}</div>}
    </div>
  );
}
