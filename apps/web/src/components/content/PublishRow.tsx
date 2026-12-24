/** A publication waiting for the reader to publish it, as an Inbox row that opens it in the queue (plan 2026-12-24-004, R10). The section's list wraps it in its `<li>`. */
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import type { ContentItem } from '../../lib/queries';
import { BrandDot } from './shared';
import { AccountLabel, fmtWhen, itemTitle } from './itemBits';
import './planI18n';

export function PublishRow({ item }: { item: ContentItem }) {
  const t = useT();
  return (
    <Link to={`/content/publish?item=${item.id}`} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-[13px] transition-colors duration-150 hover:bg-muted/50">
      <span className="min-w-0 basis-full truncate font-medium sm:flex-1 sm:basis-0">{itemTitle(item, t('content.untitled'))}</span>
      <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"><BrandDot color={item.brand.color} size={8} /><AccountLabel account={item.account} /></span>
      <span className="ml-auto text-xs text-muted-foreground tabular-nums sm:ml-0">{item.publishAt && fmtWhen(item.publishAt)}</span>
    </Link>
  );
}
