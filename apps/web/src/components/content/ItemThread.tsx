/**
 * The lower half of a publication's card: comments with mentions, the
 * version history with a diff, and the trail (plan 2026-11-30-001, R6, R10).
 * A guest gets what the API gives them: the comments from review on, and
 * no history or trail, which are the team's working record.
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useUserMap } from '../../lib/queries';
import { Avatar, Button, Skeleton, Tabs, cn, fmtRelative } from '../ui';
import { toast } from '../overlays';
import { RichEditor, EMPTY_DOC } from '../richtext/RichEditor';
import { RichText } from '../richtext/RichText';
import { fill } from './i18n';
import { PartDiff } from './PartDiff';
import { clientLabel, partLabel } from './itemBits';
import './planI18n';
import './reviewI18n';

interface ItemComment { id: string; authorId: string | null; clientName: string | null; via: string | null; body: unknown; kind: 'comment' | 'review'; createdAt: string }
interface ItemVersion { id: string; parts: { body: string }[]; author: { id: string; name: string } | null; createdAt: string }
interface ItemTrail { id: string; action: string; actorId: string | null; actorType: string; via: string | null; createdAt: string; diff?: { clientLink?: { to?: { name: string | null } | null } } | null }

type Tab = 'comments' | 'history' | 'activity';

function docHasText(doc: unknown): boolean {
  if (!doc || typeof doc !== 'object') return false;
  const node = doc as { text?: string; content?: unknown[] };
  if (typeof node.text === 'string' && node.text.trim() !== '') return true;
  return (node.content ?? []).some((c) => docHasText(c));
}

/** `canComment` is the API's `access.comment`: the thread stays readable to all who see the publication. */
export function ItemThread({ itemId, guest, canComment }: { itemId: string; guest: boolean; canComment: boolean }) {
  const t = useT();
  const [tab, setTab] = useState<Tab>('comments');
  return (
    <section className="border-t border-border pt-4">
      <Tabs<Tab>
        className="mb-3"
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'comments', label: t('content.tab.comments') },
          { key: 'history', label: t('content.tab.history') },
          { key: 'activity', label: t('content.tab.activity') },
        ]}
      />
      {tab === 'comments' && <Comments itemId={itemId} canComment={canComment} />}
      {tab === 'history' && (guest ? <TeamOnly /> : <History itemId={itemId} />)}
      {tab === 'activity' && (guest ? <TeamOnly /> : <Trail itemId={itemId} />)}
    </section>
  );
}

function TeamOnly() {
  const t = useT();
  return <p className="text-xs text-muted-foreground">{t('content.teamOnly')}</p>;
}

function useItemComments(itemId: string) {
  return useQuery<ItemComment[]>({
    queryKey: ['content-item-comments', itemId],
    queryFn: () => api.get<{ data: ItemComment[] }>(`/content/items/${itemId}/comments`).then((r) => r.data),
  });
}

/** Who wrote it. No author at all: a client's words, left on a link's page. */
function authorName(c: ItemComment, users: ReturnType<typeof useUserMap>, t: (key: string, fallback?: string) => string): string {
  return (c.authorId ? users.get(c.authorId)?.name : clientLabel(c.clientName, t)) ?? t('common.someone', 'Someone');
}

/** On a returned publication: who asked for the correction, and their words, above the text to correct. */
export function ReturnedNote({ itemId }: { itemId: string }) {
  const t = useT();
  const users = useUserMap();
  const { data, isLoading } = useItemComments(itemId);
  const last = data?.filter((c) => c.kind === 'review').at(-1);
  if (isLoading) return null;
  return (
    <div className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs" data-testid="returned-note">
      <p>{fill(t('content.item.returned'), { who: last ? authorName(last, users, t) : t('common.someone', 'Someone') })}</p>
      {last && <div className="mt-1.5 max-h-48 overflow-y-auto border-l-2 border-warning/40 pl-2.5"><RichText doc={last.body} className="text-[13px]" /></div>}
    </div>
  );
}

function Comments({ itemId, canComment }: { itemId: string; canComment: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const users = useUserMap();
  const [draft, setDraft] = useState<unknown>(EMPTY_DOC);
  const [composerKey, setComposerKey] = useState(0);
  const q = useItemComments(itemId);
  const add = useMutation({
    mutationFn: () => api.post(`/content/items/${itemId}/comments`, { body: draft }),
    onSuccess: () => {
      setDraft(EMPTY_DOC);
      setComposerKey((k) => k + 1);
      qc.invalidateQueries({ queryKey: ['content-item-comments', itemId] });
      qc.invalidateQueries({ queryKey: ['content-item-activity', itemId] });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('content.comments.failed')),
  });
  const canSend = docHasText(draft) && !add.isPending;
  const submit = () => { if (canSend) add.mutate(); };

  return (
    <div className="space-y-3">
      {q.isLoading ? <Skeleton className="h-10 w-full" /> : (q.data ?? []).length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('content.comments.empty')}</p>
      ) : (
        <ul className="space-y-3">
          {(q.data ?? []).map((c) => {
            const author = c.authorId ? users.get(c.authorId) : undefined;
            return (
              <li key={c.id} className={cn('rounded-lg border px-3 py-2', c.kind === 'review' ? 'border-warning/40 bg-warning/5' : 'border-border bg-card')}>
                <div className="mb-1 flex items-center gap-2 text-xs">
                  <Avatar name={author?.name ?? (c.authorId ? '?' : c.clientName || t('content.client'))} src={author?.avatar} size={16} agent={author?.actorType === 'agent'} />
                  <span className="font-medium">{authorName(c, users, t)}</span>
                  {c.kind === 'review' && <span className="rounded bg-warning/15 px-1.5 py-px text-[11px] font-medium text-warning">{t('content.comments.review')}</span>}
                  <span className="text-faint">{fmtRelative(c.createdAt)}</span>
                </div>
                <RichText doc={c.body} className="text-[13px]" />
              </li>
            );
          })}
        </ul>
      )}
      {canComment && <div>
        <RichEditor key={composerKey} value={draft} onChange={setDraft} placeholder={t('content.comments.placeholder')} compact onSubmit={submit} />
        <div className="mt-2 flex justify-end">
          <Button size="sm" variant="primary" disabled={!canSend} onClick={submit}>{t('content.comments.send')}</Button>
        </div>
      </div>}
    </div>
  );
}

function History({ itemId }: { itemId: string }) {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery<ItemVersion[]>({
    queryKey: ['content-item-versions', itemId],
    queryFn: () => api.get<{ data: ItemVersion[] }>(`/content/items/${itemId}/versions`).then((r) => r.data),
  });
  const versions = q.data ?? [];
  if (q.isLoading) return <Skeleton className="h-10 w-full" />;
  if (!versions.length) return <p className="text-xs text-muted-foreground">{t('content.history.empty')}</p>;
  return (
    <ul className="divide-y divide-border rounded-lg border border-border bg-card">
      {versions.map((v, i) => {
        // Newest first: the one below is the version this one changed.
        const prev = versions[i + 1];
        const n = versions.length - i;
        const expanded = open === v.id;
        return (
          <li key={v.id}>
            <button
              type="button"
              onClick={() => setOpen(expanded ? null : v.id)}
              aria-expanded={expanded}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-muted/50"
            >
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="font-medium">{fill(t('content.history.version'), { n })}</span>
              <span className="text-muted-foreground">{v.author?.name ?? ''}</span>
              <span className="ml-auto text-faint">{fmtRelative(v.createdAt)}</span>
            </button>
            {expanded && <VersionDiff before={prev?.parts ?? null} after={v.parts} />}
          </li>
        );
      })}
    </ul>
  );
}

function VersionDiff({ before, after }: { before: { body: string }[] | null; after: { body: string }[] }) {
  const t = useT();
  return (
    <div className="space-y-2 border-t border-border px-3 py-2">
      {!before && <p className="text-[11px] text-faint">{t('content.history.first')}</p>}
      <PartDiff before={before} after={after} />
    </div>
  );
}

function Trail({ itemId }: { itemId: string }) {
  const t = useT();
  const users = useUserMap();
  const q = useQuery<ItemTrail[]>({
    queryKey: ['content-item-activity', itemId],
    queryFn: () => api.get<{ data: ItemTrail[] }>(`/content/items/${itemId}/activity`).then((r) => r.data),
  });
  if (q.isLoading) return <Skeleton className="h-10 w-full" />;
  const rows = q.data ?? [];
  if (!rows.length) return <p className="text-xs text-muted-foreground">{t('content.activity.empty')}</p>;
  return (
    <ul className="space-y-1.5">
      {rows.map((r) => {
        const actor = r.actorId ? users.get(r.actorId) : undefined;
        const client = r.diff?.clientLink?.to;
        return (
          <li key={r.id} className="flex items-center gap-2 text-xs text-muted-foreground">
            {actor ? <Avatar name={actor.name} src={actor.avatar} size={16} agent={actor.actorType === 'agent'} /> : <span className="mx-1 h-1.5 w-1.5 rounded-full bg-border-strong" />}
            <span className="min-w-0 truncate">
              <span className="font-medium text-foreground/80">{actor?.name ?? (client ? clientLabel(client.name, t) : t('content.activity.system'))}</span>{' '}
              {t(`content.activity.${r.action}`, r.action)}
              {r.via && <span className="text-faint"> · {r.via}</span>}
            </span>
            <span className="ml-auto shrink-0 text-faint">{fmtRelative(r.createdAt)}</span>
          </li>
        );
      })}
    </ul>
  );
}
