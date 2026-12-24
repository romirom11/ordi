/** Inbox → "ordi noticed": the day's suggestions, and what waits behind them, closed (plan 2026-12-24-003, R16). */
import { Lightbulb } from 'lucide-react';
import type { SuggestionList as Suggestions } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { InboxSection } from '../inbox/InboxSection';
import { Disclosure } from '../settings/primitives';
import { SuggestionList, useFolded } from './SuggestionList';

/** Held by the page, which would otherwise call itself empty the moment the last one is decided. */
export function useInboxSuggestions(data: Suggestions | undefined) {
  const today = useFolded();
  const more = useFolded();
  const shown = (data?.today.length ?? 0) + (data?.moreTotal ?? 0) + today.folded.length + more.folded.length > 0;
  return { data, today, more, shown };
}

/** What stands beside the section's name, in its heading and on the page's strip. */
export const noticedCount = (data: Suggestions | undefined): number => data?.today.length ?? 0;

export function InboxSuggestions({ data, today, more, folded, onToggle }: ReturnType<typeof useInboxSuggestions> & {
  /** The section's own fold, kept by the page. Folded, the cards stay mounted: a draft being edited on one is kept. */
  folded: boolean;
  onToggle: () => void;
}) {
  const t = useT();
  const total = data?.moreTotal ?? 0;
  const listed = data?.more ?? [];
  return (
    // The product's name keeps its small letters.
    <InboxSection id="noticed" icon={<Lightbulb size={13} />} title={t('suggestion.section')} plainTitle count={noticedCount(data)} folded={folded} onToggle={onToggle}>
      {(data?.today.length ?? 0) + today.folded.length > 0 && <SuggestionList items={data?.today ?? []} state={today} today />}
      {total + more.folded.length > 0 && (
        <Disclosure label={t('suggestion.more').replace('{n}', String(total))} className="mt-1.5">
          <div className="pt-1.5">
            <SuggestionList items={listed} state={more} />
            {total > listed.length && <p className="mt-1.5 text-xs text-faint">{t('suggestion.moreFirst').replace('{shown}', String(listed.length)).replace('{n}', String(total))}</p>}
          </div>
        </Disclosure>
      )}
    </InboxSection>
  );
}
