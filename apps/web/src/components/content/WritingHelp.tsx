/**
 * AI in the content editor (plan 2026-12-24-004, U2, R6-R8): a draft from an
 * idea or a few words, a shorter text, one in the brand's tone, one fit for
 * the network. The composer and the card show it under the text.
 *
 * A suggestion never touches the text. It appears below, with what it would
 * change and the same checks, and goes in only when the person says so – as
 * an unsaved change they can still undo, edit or discard.
 *
 * It is the workspace's assistant that answers, with its switch, credential
 * and limits. Someone who cannot use it sees nothing here; someone who can
 * set it up is told where.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router';
import { useMutation } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { checkContentText, contentTextLength, type ContentItemType, type ContentTextBrand, type ContentWritingAction } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { AssistantMark } from '../assistant/AssistantMark';
import { useAssistantStatus, useContentSuggestion, type ContentSuggestion } from '../../lib/queries';
import { Button, Textarea, cn } from '../ui';
import { toast } from '../overlays';
import { fill } from './i18n';
import { partLabel } from './itemBits';
import { PartDiff } from './PartDiff';
import { warningText } from './PartsEditor';
import './planI18n';
import './writingI18n';

type Parts = { body: string }[];

interface Asked { id: string; action: ContentWritingAction; about: string; before: Parts }

const textOf = (parts: Parts): string => parts.map((p) => p.body.trim()).filter(Boolean).join('\n\n');

/**
 * Mounted once per publication and account (the caller's `key`): what was
 * asked for one account is never offered to another. A request nobody waits
 * for any more is stopped, so it does not spend a turn unseen.
 */
export function WritingHelp({ parts, type, accountId, network, card, idea, disabled = false, onUse, className }: {
  parts: Parts;
  /** The publication's type, which using a suggestion may change and Undo brings back. */
  type: ContentItemType;
  accountId: string;
  network: { name: string; charLimit: number | null };
  /** The brand card, for the same checks as the text's. */
  card: ContentTextBrand | undefined;
  /** The idea the publication came from: a draft starts from it. */
  idea?: { id: string } | null;
  /** While the editor saves: shown, not usable. */
  disabled?: boolean;
  /** `type` only when Undo restores it. */
  onUse: (parts: Parts, type?: ContentItemType) => void;
  className?: string;
}) {
  const t = useT();
  const can = useCan();
  const allowed = can('assistant.use');
  const status = useAssistantStatus(allowed);
  const [about, setAbout] = useState<string | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  /** The text a used suggestion replaced, and what it put there: offered back until the text changes again. */
  const [used, setUsed] = useState<{ before: Parts; type: ContentItemType; text: string } | null>(null);
  const [changes, setChanges] = useState(false);
  const suggestion = useContentSuggestion(asked?.id ?? null);
  const written = parts.some((p) => p.body.trim());

  const gone = useRef(false);
  /** The request still being written, to stop when the editor goes away. */
  const pending = useRef<string | null>(null);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      if (pending.current) void api.post(`/content/suggestions/${pending.current}/stop`, {}).catch(() => {});
    };
  }, []);

  const ask = useMutation({
    mutationFn: async (input: { action: ContentWritingAction; about: string }) => {
      const before = parts.map((p) => ({ body: p.body }));
      const s = await api.post<ContentSuggestion>('/content/suggestions', {
        action: input.action, accountId, parts: before,
        ...(input.action === 'draft' && input.about.trim() ? { about: input.about.trim() } : {}),
        ...(input.action === 'draft' && idea ? { ideaId: idea.id } : {}),
      });
      if (gone.current) void api.post(`/content/suggestions/${s.id}/stop`, {}).catch(() => {});
      return { id: s.id, ...input, before };
    },
    onSuccess: (a) => { setAsked(a); setUsed(null); setAbout(null); setChanges(a.action === 'shorten'); },
  });
  const stop = useMutation({
    mutationFn: (id: string) => api.post(`/content/suggestions/${id}/stop`, {}),
    onSuccess: () => setAsked(null),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.action.failed')),
  });

  const s = asked ? suggestion.data : undefined;
  pending.current = asked && (!s || s.status === 'working' || s.status === 'waiting') ? asked.id : null;
  const warnings = useMemo(() => (s?.status === 'ready' ? checkContentText(s.parts, network, card) : []), [s, network, card]);

  const undo = used && textOf(parts) === used.text && (
    <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground" role="status">
      {t('content.ai.used')}
      <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => { onUse(used.before, used.type); setUsed(null); }}>{t('content.ai.undo')}</Button>
    </span>
  );

  const refusal = status.data?.refusal;
  if (!allowed || !status.data || !accountId) return null;
  if (refusal && (refusal.reason === 'assistant_off' || refusal.reason === 'no_credential')) {
    if (!can('agents.manage')) return null;
    const [before, after] = t('content.ai.off').split('{link}');
    return (
      <p className={cn('text-xs text-faint', className)}>
        {before}<Link to="/settings/agents" className="text-muted-foreground underline underline-offset-2 hover:text-foreground">{t('content.ai.offLink')}</Link>{after}
      </p>
    );
  }
  if (refusal && !asked) {
    // The last turn of the month can still be undone.
    return (
      <div className={cn('flex flex-wrap items-center gap-1.5 text-xs text-faint', className)}>
        {refusal.limit === undefined ? refusal.message : fill(t(refusal.reason === 'cost_limit' ? 'content.ai.costLimit' : 'content.ai.turnLimit'), { limit: refusal.limit })}
        {undo}
      </div>
    );
  }

  const error = ask.error ? (ask.error instanceof ApiError ? ask.error.message : t('content.action.failed')) : null;
  const working = ask.isPending || (!!asked && (!s || s.status === 'working' || s.status === 'waiting'));
  const start = (action: ContentWritingAction) => {
    // An empty editor has nothing to work from but a few words, or the idea.
    if (action === 'draft' && !written) { setAbout((v) => (v === null ? '' : null)); return; }
    ask.mutate({ action, about: '' });
  };

  return (
    <section aria-label={t('content.ai.group')} className={cn('space-y-2', className)} data-testid="writing-help">
      {!asked && !ask.isPending && (
        <div className="flex flex-wrap items-center gap-1.5">
          <AssistantMark size={13} className="text-muted-foreground" />
          <Button type="button" size="xs" variant="ghost" aria-expanded={written ? undefined : about !== null} disabled={disabled} onClick={() => start('draft')}>
            {t(written ? 'content.ai.expand' : 'content.ai.draft')}
          </Button>
          {written && (
            <>
              <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => start('shorten')}>{t('content.ai.shorten')}</Button>
              <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => start('tone')}>{t('content.ai.tone')}</Button>
              <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => start('adapt')}>{fill(t('content.ai.adapt'), { network: network.name })}</Button>
            </>
          )}
          {undo}
        </div>
      )}

      {about !== null && !written && !asked && !ask.isPending && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5">
          <Textarea
            rows={2}
            autoFocus
            value={about}
            maxLength={4000}
            onChange={(e) => setAbout(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && (about.trim() || idea)) { e.preventDefault(); ask.mutate({ action: 'draft', about }); }
            }}
            aria-label={t(idea ? 'content.ai.fromIdea' : 'content.ai.about')}
            placeholder={t(idea ? 'content.ai.fromIdea' : 'content.ai.about')}
          />
          <div className="flex justify-end gap-1.5">
            <Button type="button" size="xs" variant="ghost" onClick={() => setAbout(null)}>{t('common.cancel')}</Button>
            <Button type="button" size="xs" variant="primary" disabled={!about.trim() && !idea} onClick={() => ask.mutate({ action: 'draft', about })}>{t('content.ai.write')}</Button>
          </div>
        </div>
      )}

      {error && !asked && !ask.isPending && <p role="alert" className="text-xs text-destructive">{error}</p>}

      {working && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          <Loader2 size={13} aria-hidden className="shrink-0 animate-spin" />
          <span className="min-w-0 flex-1">{t(s?.status === 'waiting' ? 'content.ai.waiting' : 'content.ai.working')}</span>
          {asked && <Button type="button" size="xs" variant="ghost" disabled={stop.isPending} onClick={() => stop.mutate(asked.id)}>{t('content.ai.stop')}</Button>}
        </div>
      )}

      {asked && s && (s.status === 'failed' || s.status === 'cancelled') && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
          <span role="alert" className="min-w-0 flex-1">{fill(t('content.ai.failed'), { why: s.error ?? '' })}</span>
          <Button type="button" size="xs" variant="ghost" onClick={() => ask.mutate({ action: asked.action, about: asked.about })}>{t('content.ai.again')}</Button>
          <Button type="button" size="xs" variant="ghost" onClick={() => setAsked(null)}>{t('content.ai.dismiss')}</Button>
        </div>
      )}

      {asked && s?.status === 'ready' && !ask.isPending && (
        <div className="overflow-hidden rounded-lg border border-primary/40 bg-card" data-testid="suggestion">
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs">
            <AssistantMark size={12} className="text-muted-foreground" />
            <span className="font-medium">{t('content.ai.suggestion')}</span>
            {asked.before.some((p) => p.body.trim()) && (
              <Button type="button" size="xs" variant="ghost" className="ml-auto" aria-pressed={changes} onClick={() => setChanges((v) => !v)}>
                {t(changes ? 'content.ai.showText' : 'content.ai.showChanges')}
              </Button>
            )}
          </div>
          <div className="max-h-80 space-y-3 overflow-y-auto px-3 py-2">
            {changes ? <PartDiff before={asked.before} after={s.parts} /> : s.parts.map((p, i) => (
              <div key={i}>
                <div className="mb-0.5 flex font-mono text-[11px] text-faint">
                  {s.parts.length > 1 && <span>{partLabel(i, s.parts.length, t)}</span>}
                  <span className={cn('ml-auto tabular-nums', network.charLimit !== null && contentTextLength(p.body) > network.charLimit && 'font-semibold text-destructive')}>
                    {contentTextLength(p.body)}{network.charLimit !== null && ` / ${network.charLimit}`}
                  </span>
                </div>
                <p className="whitespace-pre-wrap break-words text-[13px] leading-relaxed">{p.body}</p>
              </div>
            ))}
          </div>
          {warnings.length > 0 && (
            <ul className="space-y-0.5 border-t border-warning/30 bg-warning/5 px-3 py-1.5 text-xs text-warning" role="list">
              {warnings.map((w, k) => <li key={k}>{s.parts.length > 1 && `${partLabel(w.part, s.parts.length, t)}: `}{warningText(w, network.name, t)}</li>)}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border px-3 py-2">
            {textOf(parts) !== textOf(asked.before) && <span className="mr-auto text-xs text-warning">{t('content.ai.changedSince')}</span>}
            <Button type="button" size="xs" variant="ghost" onClick={() => setAsked(null)}>{t('content.ai.dismiss')}</Button>
            <Button type="button" size="xs" variant="outline" onClick={() => ask.mutate({ action: asked.action, about: asked.about })}>{t('content.ai.again')}</Button>
            <Button
              type="button"
              size="xs"
              variant="primary"
              disabled={disabled}
              onClick={() => {
                setUsed({ before: parts.map((p) => ({ body: p.body })), type, text: textOf(s.parts) });
                onUse(s.parts.map((p) => ({ body: p.body })));
                setAsked(null);
              }}
            >{t('content.ai.accept')}</Button>
          </div>
        </div>
      )}
    </section>
  );
}
