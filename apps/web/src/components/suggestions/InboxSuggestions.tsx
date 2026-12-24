/** Inbox → "ordi noticed": the day's suggestions, and what waits behind them, closed (plan 2026-12-24-003, R16). */
import { Lightbulb } from 'lucide-react';
import type { SuggestionList as Suggestions } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { Disclosure } from '../settings/primitives';
import { SuggestionList, useFolded } from './SuggestionList';

/** Held by the page, which would otherwise call itself empty the moment the last one is decided. */
export function useInboxSuggestions(data: Suggestions | undefined) {
  const today = useFolded();
  const more = useFolded();
  const shown = (data?.today.length ?? 0) + (data?.moreTotal ?? 0) + today.folded.length + more.folded.length > 0;
  return { data, today, more, shown };
}

export function InboxSuggestions({ data, today, more }: ReturnType<typeof useInboxSuggestions>) {
  const t = useT();
  const total = data?.moreTotal ?? 0;
  const listed = data?.more ?? [];
  return (
    <section className="px-6 pt-5">
      <header className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        <Lightbulb size={13} />
        {/* The product's name keeps its small letters. */}
        <h2 className="normal-case tracking-normal">{t('suggestion.section')}</h2>
        <span className="font-normal tabular-nums text-faint">{data?.today.length ?? 0}</span>
      </header>
      {(data?.today.length ?? 0) + today.folded.length > 0 && <SuggestionList items={data?.today ?? []} state={today} today />}
      {total + more.folded.length > 0 && (
        <Disclosure label={t('suggestion.more').replace('{n}', String(total))} className="mt-1.5">
          <div className="pt-1.5">
            <SuggestionList items={listed} state={more} />
            {total > listed.length && <p className="mt-1.5 text-xs text-faint">{t('suggestion.moreFirst').replace('{shown}', String(listed.length)).replace('{n}', String(total))}</p>}
          </div>
        </Disclosure>
      )}
    </section>
  );
}
