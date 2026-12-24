/** A project's scope and what its client asked for, in one place (plan 2026-12-24-005, U3). */
import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus } from 'lucide-react';
import { clientRequestPath, projectPath } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useCan, useMe, useProjectRole } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { useNavigate, useSearchParams } from '../../lib/router';
import { ChangeDialog } from '../finance/change/ChangeDialog';
import { ChangeOrders } from '../finance/change/ChangeOrders';
import { useCanOffer, useChangeOrders } from '../finance/change/data';
import { QueryFeedback } from '../QueryFeedback';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { Button, Card, Input, SegmentedControl, Skeleton, Spinner, Switch, Textarea } from '../ui';
import { listed, refreshRequests, useClientRequest, useProjectScope, useRequestPages, type ProjectScope, type RequestFilter } from './data';
import { RequestDialog, RequestOrigin } from './RequestDialog';
import { RequestMark } from './RequestChip';
import { ScopeEditor, scopeDraft, scopeOf } from './ScopeEditor';
import { ScopeLines } from './ScopeLines';
import { revisionsText } from './revisions';
import './i18n';

const scopeTab = (projectId: string) => `${projectPath(projectId)}?section=scope`;
const QUIET = '-mx-1 flex items-center gap-1.5 rounded px-1 text-[13px] text-faint transition-colors duration-150 hover:text-foreground';

/** For a project with nothing written down: a line to write it from, and one to price an extra, each for who may. */
export function AddScopeLine({ projectId, offer }: { projectId: string; offer?: boolean }) {
  const t = useT();
  const { data } = useProjectScope(projectId);
  const offers = useCanOffer() && !!offer;
  const changes = useChangeOrders(projectId).data;
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  if (!data || data.scope) return null;
  const extra = offers && changes?.data.length === 0;
  if (!data.canEdit && !extra) return null;
  return (
    <>
      <div className="flex flex-wrap gap-x-6 gap-y-1">
        {data.canEdit && <button type="button" onClick={() => setEditing(true)} className={QUIET}><Plus size={13} /> {t('scope.add')}</button>}
        {extra && <button type="button" onClick={() => navigate(`${scopeTab(projectId)}&change=new`)} className={QUIET}><Plus size={13} /> {t('change.prepare')}</button>}
      </div>
      {editing && <ScopeDialog projectId={projectId} project={data} onClose={() => setEditing(false)} onSaved={() => navigate(scopeTab(projectId))} />}
    </>
  );
}

function ScopeDialog({ projectId, project, onClose, onSaved }: { projectId: string; project: ProjectScope; onClose: () => void; onSaved?: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [draft, setDraft] = useState(() => scopeDraft(project.scope));
  // As it was opened: a newer one from the stream must not be overwritten.
  const [version] = useState(project.scope?.version);
  const written = draft.lines.some((l) => l.text.trim());
  const save = useMutation({
    mutationFn: () => api.patch<ProjectScope>(`/projects/${projectId}/scope`, { ...scopeOf(draft), version }),
    onSuccess: (now) => {
      qc.setQueryData(['project-scope', projectId], now);
      void refreshRequests(qc, projectId);
      toast(t('scope.saved'));
      onClose();
      if (now.scope) onSaved?.();
    },
    onError: (e) => toast.error(e instanceof ApiError ? (e.status === 409 ? t('scope.changed') : e.message) : t('common.saveFailed')),
  });
  return (
    <Dialog open onClose={onClose} title={t('scope.editTitle')} width={560}>
      <DialogBody space="loose" scroll onSubmit={(e: FormEvent) => { e.preventDefault(); if (!save.isPending) save.mutate(); }}>
        {project.fromQuote && !written && (
          <Button type="button" size="sm" variant="outline" onClick={() => setDraft(scopeDraft(project.fromQuote!.scope))}>{t('scope.fromQuote').replace('{number}', project.fromQuote.number)}</Button>
        )}
        <ScopeEditor draft={draft} onChange={setDraft} autoFocus={!project.scope} />
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={save.isPending}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

export function ProjectScopeTab({ projectId, visibility }: { projectId: string; visibility?: 'workspace' | 'private' }) {
  const t = useT();
  const scopeQ = useProjectScope(projectId);
  const team = useCan()('projects.read');
  const [editing, setEditing] = useState(false);
  const project = scopeQ.data;
  const role = useProjectRole(projectId, visibility);
  const offers = useCanOffer() && (role === 'admin' || role === 'member');
  // The address says what is open: a suggestion's card links straight to the change order for a request.
  const navigate = useNavigate();
  const params = useSearchParams();
  const requestId = params.get('request');
  const preparing = offers && params.get('change') === 'new';
  if (scopeQ.isLoading) return <div className="mx-auto max-w-3xl space-y-3 px-4 py-6 sm:px-6"><Skeleton className="h-40" /><Skeleton className="h-24" /></div>;
  if (!project) return <div className="mx-auto max-w-3xl px-4 py-6 sm:px-6"><QueryFeedback pending={scopeQ.isFetching} onRetry={() => void scopeQ.refetch()} /></div>;
  const rounds = project.scope && revisionsText(project.scope, t);
  return (
    <div className="mx-auto max-w-3xl space-y-8 px-4 py-6 sm:px-6">
      {project.scope ? (
        <Card className="p-4 text-[13px]">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 className="text-sm font-medium">{t('scope.editTitle')}</h2>
            {project.canEdit && <Button size="xs" variant="ghost" onClick={() => setEditing(true)}><Pencil size={12} /> {t('common.edit')}</Button>}
          </div>
          <ScopeLines scope={project.scope} revisions={false} />
          {rounds && <p className="mt-4 text-muted-foreground">{rounds}</p>}
          {project.canEdit && project.autoWaits !== 'assistant_off' && <AutoCompare projectId={projectId} project={project} />}
        </Card>
      ) : <AddScopeLine projectId={projectId} />}
      {team && <ChangeOrders projectId={projectId} onNew={offers ? () => navigate(`${scopeTab(projectId)}&change=new`) : undefined} />}
      {team && <Requests projectId={projectId} project={project} visibility={visibility} preparing={preparing} />}
      {preparing && <ChangeDialog projectId={projectId} requestId={requestId} onClose={() => navigate(requestId ? clientRequestPath(projectId, requestId) : scopeTab(projectId))} />}
      {editing && <ScopeDialog projectId={projectId} project={project} onClose={() => setEditing(false)} />}
    </div>
  );
}

function AutoCompare({ projectId, project }: { projectId: string; project: ProjectScope }) {
  const t = useT();
  const qc = useQueryClient();
  const me = useMe();
  const on = !!project.scope?.autoCheck;
  const set = useMutation({
    mutationFn: (autoCheck: boolean) => api.patch<ProjectScope>(`/projects/${projectId}/scope`, { autoCheck }),
    onSuccess: (now) => qc.setQueryData(['project-scope', projectId], now),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  const line = project.autoWaits === 'no_lead' ? 'scope.autoNoLead' : project.autoWaits === 'lead_cannot' ? 'scope.autoLeadCannot'
    : project.lead?.id === me.user.id ? 'scope.autoLimitMine' : 'scope.autoLimit';
  return (
    <div className="mt-4 flex items-start gap-3 border-t border-border pt-3">
      <div className="min-w-0 flex-1">
        <p>{t('scope.auto')}</p>
        {on && <p className="mt-0.5 text-xs text-muted-foreground">{t(line).replace('{name}', project.lead?.name ?? '')}</p>}
      </div>
      <Switch checked={on} disabled={set.isPending} onChange={(v) => set.mutate(v)} label={t('scope.auto')} />
    </div>
  );
}

/** `preparing`: a change order is being made for the request in the address, over this list. */
function Requests({ projectId, project, visibility, preparing }: { projectId: string; project: ProjectScope; visibility?: 'workspace' | 'private'; preparing: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const params = useSearchParams();
  const role = useProjectRole(projectId, visibility);
  const canWrite = role === 'admin' || role === 'member';
  const [{ filter, pages }, setList] = useState<{ filter: RequestFilter; pages: number }>({ filter: 'all', pages: 1 });
  const query = useRequestPages(projectId, filter, pages);
  const [writing, setWriting] = useState(false);
  const rows = (query.data?.rows ?? []).filter(listed);
  const openId = preparing ? null : params.get('request');
  const one = useClientRequest(projectId, openId);
  const known = one.data ?? rows.find((r) => r.id === openId);
  const opened = known && known.id === openId && known.projectId === projectId && known.verdict !== 'not_a_request' ? known : undefined;
  const show = (id: string | null) => navigate(id ? clientRequestPath(projectId, id) : scopeTab(projectId));
  const waiting = project.toDecide ?? 0;

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-sm font-medium">{t('request.list')}</h2>
        {canWrite && <Button size="xs" variant="ghost" className="ml-auto" onClick={() => setWriting(true)}><Plus size={12} /> {t('request.write')}</Button>}
        {(rows.length > 0 || filter !== 'all') && (
          <div className="w-full">
            <SegmentedControl<RequestFilter>
              fit value={filter} onChange={(next) => setList({ filter: next, pages: 1 })}
              options={[
                { key: 'all', label: t('request.all') },
                { key: 'decide', label: waiting ? `${t('request.toDecide')} ${waiting}` : t('request.toDecide') },
                { key: 'outside', label: t('request.onlyOutside') },
              ]}
            />
          </div>
        )}
      </div>
      {query.isError && <QueryFeedback stale={!!query.data} pending={query.isFetching} onRetry={() => void query.refetch()} />}
      {query.isLoading ? <Skeleton className="h-24" /> : rows.length === 0 && filter === 'all' ? (
        !query.isError && <p className="text-[13px] text-muted-foreground">{t('request.none')}. <span className="text-faint">{t('request.noneHint')}</span></p>
      ) : rows.length === 0 ? (
        !query.isError && <p className="text-[13px] text-muted-foreground">{t(filter === 'decide' ? 'request.noneToDecide' : 'request.noneOutside')}</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
          {rows.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={() => show(r.id)} className="flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors duration-150 hover:bg-muted/50 sm:flex-row sm:items-start sm:gap-4">
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 break-words text-[13px]">{r.title && <span className="font-medium">{r.title}{r.text ? ' ' : ''}</span>}{r.title && r.text ? <span className="text-muted-foreground">{r.text}</span> : r.text}</span>
                  <span className="mt-1 block"><RequestOrigin request={r} /></span>
                </span>
                <span className="shrink-0"><RequestMark request={r} /></span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {query.data?.more && (
        <Button size="sm" variant="ghost" className="mt-2 text-muted-foreground" disabled={query.isPlaceholderData} onClick={() => setList({ filter, pages: pages + 1 })}>
          {query.isPlaceholderData && <Spinner className="h-3 w-3" />} {t('request.more')}
        </Button>
      )}
      {opened && <RequestDialog key={opened.id} request={opened} project={project} canWrite={canWrite} onClose={() => show(null)} />}
      {openId && !opened && !one.isFetching && (one.error && !(one.error instanceof ApiError && one.error.status === 404)
        ? <QueryFeedback pending={false} onRetry={() => void one.refetch()} />
        : <p className="mt-3 text-[13px] text-muted-foreground">{t('request.gone')}</p>)}
      {writing && <WriteDown projectId={projectId} onClose={() => setWriting(false)} />}
    </section>
  );
}

function WriteDown({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [who, setWho] = useState('');
  const save = useMutation({
    mutationFn: () => api.post(`/projects/${projectId}/client-requests`, { text: text.trim(), requester: who.trim() || null }),
    onSuccess: () => { void refreshRequests(qc, projectId); toast(t('request.written')); onClose(); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  return (
    <Dialog open onClose={onClose} title={t('request.write')} width={480}>
      <DialogBody onSubmit={(e: FormEvent) => { e.preventDefault(); if (text.trim() && !save.isPending) save.mutate(); }}>
        <Textarea autoFocus rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('request.writePh')} aria-label={t('request.writePh')} maxLength={20_000} />
        <Input className="w-full" value={who} onChange={(e) => setWho(e.target.value)} placeholder={t('request.who')} aria-label={t('request.who')} maxLength={200} />
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={!text.trim() || save.isPending}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
