/**
 * AI's version of a change order's text and tasks, asked for by a button and
 * shown above the person's own until they take it (as the project brief is,
 * components/crm/setup/Brief.tsx). It fills the form and nothing else.
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import type { ChangeOrderText, ChangeTextInput } from '@ordi/shared';
import { api, ApiError } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { useT } from '../../../lib/i18n';
import { useAssistantStatus } from '../../../lib/queries';
import { AssistantMark } from '../../assistant/AssistantMark';
import { toast } from '../../overlays';
import { Button } from '../../ui';
import './i18n';

interface TextTurn { id: string; status: 'working' | 'waiting' | 'ready' | 'failed' | 'cancelled'; text: ChangeOrderText | null; error: string | null }

const running = (turn?: TextTurn): boolean => !turn || turn.status === 'working' || turn.status === 'waiting';
const stop = (id: string) => void api.post(`/quotes/change-texts/${id}/stop`, {}).catch(() => {});

export function useChangeText(input: ChangeTextInput, onUse: (text: ChangeOrderText) => void) {
  const t = useT();
  const allowed = useCan()('assistant.use');
  const status = useAssistantStatus(allowed);
  const [asked, setAsked] = useState<string | null>(null);
  const turn = useQuery({
    queryKey: ['assistant', 'change-text', asked],
    queryFn: () => api.get<TextTurn>(`/quotes/change-texts/${asked}`),
    enabled: !!asked,
    refetchInterval: (query) => (running(query.state.data) ? 3000 : false),
  }).data;
  const gone = useRef(false);
  const ask = useMutation({
    mutationFn: () => api.post<TextTurn>('/quotes/change-texts', input),
    onSuccess: ({ id }) => { if (gone.current) stop(id); else setAsked(id); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  const working = ask.isPending || (!!asked && running(turn));

  // Nobody waits for it once the dialog is closed, so it does not spend a turn unseen.
  const pending = useRef<string | null>(null);
  pending.current = working ? asked : null;
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; if (pending.current) stop(pending.current); };
  }, []);

  const available = allowed && !!status.data && !status.data.refusal && (!!input.requestId || !!input.text.trim());
  const suggested = turn?.status === 'ready' ? turn.text : null;
  return {
    button: available && !asked && !ask.isPending
      ? <Button type="button" size="xs" variant="ghost" onClick={() => ask.mutate()}><AssistantMark size={13} /> {t('change.ai.write')}</Button> : null,
    panel: (
      <>
        {working && (
          <div role="status" className="mb-2 flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
            <Loader2 size={13} aria-hidden className="shrink-0 animate-spin" />
            <span className="min-w-0 flex-1">{t(turn?.status === 'waiting' ? 'change.ai.waiting' : 'change.ai.working')}</span>
            {asked && <Button type="button" size="xs" variant="ghost" onClick={() => { stop(asked); setAsked(null); }}>{t('change.ai.stop')}</Button>}
          </div>
        )}
        {turn && (turn.status === 'failed' || turn.status === 'cancelled') && !ask.isPending && (
          <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
            <span role="alert" className="min-w-0 flex-1">{t('change.ai.failed').replace('{why}', () => turn.error ?? '')}</span>
            <Button type="button" size="xs" variant="ghost" onClick={() => setAsked(null)}>{t('change.ai.keep')}</Button>
            <Button type="button" size="xs" variant="outline" onClick={() => ask.mutate()}>{t('change.ai.again')}</Button>
          </div>
        )}
        {suggested && !ask.isPending && (
          <div className="mb-2 overflow-hidden rounded-lg border border-primary/40 bg-card" data-testid="change-suggestion">
            <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs font-medium">
              <AssistantMark size={12} className="text-muted-foreground" /> {t('change.ai.ready')}
            </div>
            <div className="max-h-60 space-y-2 overflow-y-auto px-3 py-2 text-[13px]">
              <p className="whitespace-pre-line break-words">{suggested.description}</p>
              {suggested.tasks.length > 0 && (
                <div>
                  <p className="text-xs text-muted-foreground">{t('change.ai.tasks')}</p>
                  <ul className="list-disc pl-4">{suggested.tasks.map((title, i) => <li key={i} className="break-words">{title}</li>)}</ul>
                </div>
              )}
            </div>
            <div className="flex flex-wrap justify-end gap-1.5 border-t border-border px-3 py-2">
              <Button type="button" size="xs" variant="ghost" onClick={() => ask.mutate()}>{t('change.ai.again')}</Button>
              <Button type="button" size="xs" variant="outline" onClick={() => setAsked(null)}>{t('change.ai.keep')}</Button>
              <Button type="button" size="xs" onClick={() => { onUse(suggested); setAsked(null); }}>{t('change.ai.use')}</Button>
            </div>
          </div>
        )}
      </>
    ),
  };
}
