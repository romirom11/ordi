/**
 * The project's brief in "Set up the project": put together from the deal and
 * the quote, edited in place. With the assistant on, AI rewrites it on
 * request; its version appears above their text, by the button they pressed, and
 * goes in only when they take it, with a way back.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { docToText, markdownToDoc } from '@ordi/shared';
import { api, ApiError } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { useT } from '../../../lib/i18n';
import { useAssistantStatus, useBriefTurn, type BriefTurn } from '../../../lib/queries';
import { AssistantMark } from '../../assistant/AssistantMark';
import { toast } from '../../overlays';
import { RichEditor } from '../../richtext/RichEditor';
import { RichText } from '../../richtext/RichText';
import { Button } from '../../ui';
import './i18n';

const stop = (id: string) => api.post(`/deals/project-briefs/${id}/stop`, {});

export function Brief({ dealId, quoteId, assembled, edited, onChange }: {
  dealId: string;
  quoteId: string | null;
  /** As the draft put it together, in Markdown. */
  assembled: string;
  /** The person's own document; null while it is still the assembled one. */
  edited: unknown | null;
  onChange: (doc: unknown | null) => void;
}) {
  const t = useT();
  const allowed = useCan()('assistant.use');
  const status = useAssistantStatus(allowed);
  const start = useMemo(() => markdownToDoc(assembled), [assembled]);
  const [asked, setAsked] = useState<string | null>(null);
  /** What AI's version replaced, while that version is still as it came. */
  const [replaced, setReplaced] = useState<{ mine: unknown | null; text: string } | null>(null);
  const turn = useBriefTurn(asked).data;
  const text = edited === null ? assembled : docToText(edited);

  /** The quote the brief is written about now, for an answer that comes after it changed. */
  const about = useRef(quoteId);
  const ask = useMutation({
    mutationFn: (forQuote: string | null) => api.post<BriefTurn>(`/deals/${dealId}/project-brief`, { quoteId: forQuote, ...(edited === null ? {} : { text }) }),
    onSuccess: ({ id }, forQuote) => { if (gone.current || about.current !== forQuote) void stop(id).catch(() => {}); else setAsked(id); },
    onError: (e, forQuote) => { if (about.current === forQuote) toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')); },
  });
  const working = ask.isPending || (!!asked && (!turn || turn.status === 'working' || turn.status === 'waiting'));

  // Nobody waits for it once the dialog is closed, so it does not spend a turn unseen.
  const gone = useRef(false);
  const pending = useRef<string | null>(null);
  pending.current = working ? asked : null;
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; if (pending.current) void stop(pending.current).catch(() => {}); };
  }, []);

  // Another quote promises other things: AI's version of the last one goes, taken or not, unless the person has worked on it since.
  useEffect(() => {
    if (about.current === quoteId) return;
    about.current = quoteId;
    if (pending.current) void stop(pending.current).catch(() => {});
    setAsked(null);
    ask.reset();
    if (replaced && text === replaced.text) onChange(replaced.mine);
    setReplaced(null);
    // Only the quote's change matters; the rest is read as it is at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoteId]);

  const available = allowed && !!status.data && !status.data.refusal && !!text.trim();
  const suggested = turn?.status === 'ready' ? markdownToDoc(turn.text) : null;

  return (
    <section>
      <div className="mb-1 flex min-h-7 flex-wrap items-center gap-x-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t('dealProject.brief')}</h3>
        <span className="text-xs text-faint">{t('dealProject.briefReaders')}</span>
        <span className="ml-auto flex items-center gap-1">
          {replaced && text === replaced.text ? (
            <Button type="button" size="xs" variant="ghost" onClick={() => { onChange(replaced.mine); setReplaced(null); }}>{t('dealProject.ai.back')}</Button>
          ) : edited !== null && !!assembled && (
            <Button type="button" size="xs" variant="ghost" onClick={() => onChange(null)}>{t('dealProject.briefReset')}</Button>
          )}
          {available && !asked && !ask.isPending && (
            <Button type="button" size="xs" variant="ghost" onClick={() => ask.mutate(quoteId)}><AssistantMark size={13} /> {t('dealProject.ai.write')}</Button>
          )}
        </span>
      </div>
      {working && (
        <div role="status" className="mb-2 flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <Loader2 size={13} aria-hidden className="shrink-0 animate-spin" />
          <span className="min-w-0 flex-1">{t(turn?.status === 'waiting' ? 'dealProject.ai.waiting' : 'dealProject.ai.working')}</span>
          {asked && <Button type="button" size="xs" variant="ghost" onClick={() => { void stop(asked).catch(() => {}); setAsked(null); }}>{t('dealProject.ai.stop')}</Button>}
        </div>
      )}
      {turn && (turn.status === 'failed' || turn.status === 'cancelled') && !ask.isPending && (
        <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
          <span role="alert" className="min-w-0 flex-1">{t('dealProject.ai.failed').replace('{why}', turn.error ?? '')}</span>
          <Button type="button" size="xs" variant="ghost" onClick={() => setAsked(null)}>{t('dealProject.ai.keep')}</Button>
          <Button type="button" size="xs" variant="outline" onClick={() => ask.mutate(quoteId)}>{t('dealProject.ai.again')}</Button>
        </div>
      )}
      {suggested && !ask.isPending && (
        <div className="mb-2 overflow-hidden rounded-lg border border-primary/40 bg-card" data-testid="brief-suggestion">
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs font-medium">
            <AssistantMark size={12} className="text-muted-foreground" /> {t('dealProject.ai.ready')}
          </div>
          <div className="max-h-72 overflow-y-auto px-3 py-2 text-sm"><RichText doc={suggested} /></div>
          <div className="flex flex-wrap justify-end gap-1.5 border-t border-border px-3 py-2">
            <Button type="button" size="xs" variant="ghost" onClick={() => ask.mutate(quoteId)}>{t('dealProject.ai.again')}</Button>
            <Button type="button" size="xs" variant="outline" onClick={() => setAsked(null)}>{t('dealProject.ai.keep')}</Button>
            <Button
              type="button"
              size="xs"
              onClick={() => { setReplaced({ mine: edited, text: docToText(suggested) }); onChange(suggested); setAsked(null); }}
            >{t('dealProject.ai.use')}</Button>
          </div>
        </div>
      )}
      <div className="max-h-72 overflow-y-auto rounded-md" data-testid="brief">
        <RichEditor value={edited ?? start} onChange={onChange} compact placeholder={t('dealProject.briefPlaceholder')} />
      </div>
    </section>
  );
}
