/**
 * Deal detail, in the same shape as the company and project records: a one-line
 * identity header, content at full width (custom fields + notes + activity
 * trail) and a rail carrying the short properties – stage, client, project,
 * owner, money, dates and files. Moving to a lost stage still prompts for a
 * reason.
 */
import { useMemo, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Activity as ActivityIcon, CalendarClock, ChevronRight,
  ExternalLink as ExternalLinkIcon, FolderKanban, Handshake, Target, UserCircle2,
} from 'lucide-react';
import { dealPath, projectSetupPath } from '@ordi/shared';
import { api, ApiError } from '../lib/api';
import { Link, useNavigate, useSearchParams } from '../lib/router';
import { useCan, useMe } from '../lib/auth';
import { usePageTitle } from '../lib/tabs';
import { useT } from '../lib/i18n';
import { RailResizeHandle, useRailWidth } from '../components/RailResize';
import {
  Avatar, Badge, Button, Card, EmptySection, Input, RailChip, RailField, Skeleton,
  cn, fmtMoney, fmtDate, fmtRelative,
} from '../components/ui';
import { DropdownMenu, MenuItem, MenuLabel, toast } from '../components/overlays';
import {
  useDealStages, useLead, useProjectsLookup, useUsersLookup,
  type Company, type Deal, type ProjectLite, type Stage,
} from '../components/crm/shared';
import { currencyOptions } from '../lib/currency';
import { EditableName, NotesSection, SectionHeader } from '../components/crm/detail';
import { CustomFieldsSection } from '../components/crm/CustomFieldsSection';
import { FilesSection } from '../components/FilesSection';
import { LostReasonDialog } from '../components/crm/dialogs';
import { ProjectSetupDialog } from '../components/crm/setup/ProjectSetupDialog';
import { LinkedQuotes } from '../components/finance/LinkedQuotes';
import { SalesActivityPanel } from '../components/crm/SalesActivityPanel';
import { DateRailPicker } from '../components/project/pickers';
import { useHasTeammates } from '../lib/solo';
import { AssistantHere } from '../components/assistant/AssistantContext';

interface DealFull extends Deal {
  customFields?: Record<string, unknown>; createdAt?: string | null;
  /** Null when it has none, or one the reader may not open: then `hasProject` is true. */
  project?: ProjectLite | null;
  hasProject?: boolean;
}
interface ActivityRow { id: string; action?: string; actorId?: string | null; createdAt?: string; sensitivity?: string }

export function DealDetailPage({ id }: { id: string }) {
  const t = useT();
  const rail = useRailWidth('crm', 320);
  const qc = useQueryClient();
  const can = useCan();
  const canWrite = can('deals.write');

  const dealQ = useQuery<DealFull>({ queryKey: ['deal', id], queryFn: () => api.get<DealFull>(`/deals/${id}`) });
  const stagesQ = useDealStages();
  const usersQ = useUsersLookup();
  const companyQ = useQuery<Company>({
    queryKey: ['company', dealQ.data?.companyId],
    queryFn: () => api.get<Company>(`/companies/${dealQ.data!.companyId}`),
    enabled: !!dealQ.data?.companyId && can('crm.read'),
  });

  const projectsQ = useProjectsLookup();

  const d = dealQ.data;
  const sourceLeadQ = useLead(d?.sourceLeadId, can('crm.read'));
  // Tab and window title carry the deal, not a generic "CRM".
  usePageTitle(d?.title);
  const stages = stagesQ.data ?? [];
  const stage = stages.find((s) => s.id === d?.stageId);
  const owner = d?.ownerId ? (usersQ.data ?? []).find((u) => u.id === d.ownerId) : undefined;
  const project = d?.project ?? undefined;
  // The address holds the open dialog, so a suggestion or a message can link to it.
  const navigate = useNavigate();
  const canSetUp = canWrite && can('projects.create');
  const settingUp = useSearchParams().get('setup') === 'project' && canSetUp;

  const [lostFor, setLostFor] = useState<string | null>(null);

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['deal', id] });
    qc.invalidateQueries({ queryKey: ['deals'] });
    qc.invalidateQueries({ queryKey: ['activity', 'deal', id] });
  };

  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.patch<DealFull>(`/deals/${id}`, { ...body, version: d?.version }),
    onSuccess: (updated) => { qc.setQueryData(['deal', id], updated); qc.invalidateQueries({ queryKey: ['deals'] }); toast(t('common.saved')); },
    onError: (e) => {
      qc.invalidateQueries({ queryKey: ['deal', id] });
      if (e instanceof ApiError && (e.code === 'version_conflict' || e.status === 409)) toast.error(t('crm.conflict'));
      else toast.error(e instanceof ApiError ? e.message : t('common.saveFailed'));
    },
  });

  const move = useMutation({
    mutationFn: (v: { stageId: string; lostReason?: string }) =>
      api.post(`/deals/${id}/move`, { ...v, version: d?.version }),
    onSuccess: () => { refresh(); toast(t('crm.moved')); },
    onError: (e) => {
      refresh();
      if (e instanceof ApiError && (e.code === 'version_conflict' || e.status === 409)) toast.error(t('crm.conflict'));
      else toast.error(e instanceof ApiError ? e.message : t('deals.moveFailed'));
    },
  });

  const pickStage = (s: Stage) => {
    if (!d || s.id === d.stageId) return;
    if (s.isLost) { setLostFor(s.id); return; }
    move.mutate({ stageId: s.id });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Identity row only – the deal's properties all live in the rail. */}
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-4">
        <Link to="/crm" className="hidden shrink-0 text-[13px] text-muted-foreground transition-colors duration-150 hover:text-foreground sm:block">
          {t('crm.title')}
        </Link>
        <ChevronRight size={12} className="hidden shrink-0 text-faint sm:block" aria-hidden />
        <Link to="/crm/deals" className="hidden shrink-0 text-[13px] text-muted-foreground transition-colors duration-150 hover:text-foreground sm:block">
          {t('crm.tabPipeline')}
        </Link>
        <ChevronRight size={12} className="hidden shrink-0 text-faint sm:block" aria-hidden />

        {dealQ.isLoading ? (
          <Skeleton className="h-4 w-52" />
        ) : d ? (
          <>
            <Handshake size={16} className="shrink-0 text-muted-foreground" />
            <EditableName value={d.title} editable={canWrite} size="sm" onSave={(title) => patch.mutate({ title })} />
            <AssistantHere page={{ entityType: 'deal', entityId: d.id, label: d.title }} />
            {canSetUp && stage?.isWon && !d.hasProject && (
              <Button size="sm" className="ml-auto shrink-0" onClick={() => navigate(projectSetupPath(d.id))}><FolderKanban size={14} /> {t('dealProject.title')}</Button>
            )}
          </>
        ) : (
          <span className="flex items-center gap-2 text-[13px] text-muted-foreground"><Handshake size={15} /> {t('common.error')}</span>
        )}
      </div>

      {/* Body: content at full width, rail pinned to the edge. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto min-[1100px]:flex-row min-[1100px]:overflow-visible">
        <div className="launcher-gap order-2 min-w-0 flex-1 min-[1100px]:order-1 min-[1100px]:overflow-auto">
          <div className="space-y-7 px-6 py-6">
            {sourceLeadQ.data && (
              <Card className="flex items-start gap-3 border-primary/20 p-4">
                <Target size={17} className="mt-0.5 shrink-0 text-warning" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{t('crm.qualifiedFromLead')}</p>
                  <p className="mt-0.5 line-clamp-2 text-[13px] text-muted-foreground">
                    {sourceLeadQ.data.painSignal || sourceLeadQ.data.whyFit || sourceLeadQ.data.title}
                  </p>
                  {sourceLeadQ.data.contact && (
                    <p className="mt-1 text-xs text-faint">
                      {[sourceLeadQ.data.contact.firstName, sourceLeadQ.data.contact.lastName].filter(Boolean).join(' ')}
                    </p>
                  )}
                </div>
                <Link
                  to={`/leads/${sourceLeadQ.data.id}`}
                  className="shrink-0 text-[13px] font-medium text-primary hover:underline"
                >
                  {t('crm.viewResearch')}
                </Link>
              </Card>
            )}
            {d && (
              <CustomFieldsSection
                entityType="deals"
                values={d.customFields}
                editable={canWrite}
                onSave={(customFields) => patch.mutate({ customFields })}
              />
            )}
            <SalesActivityPanel
              dealId={id}
              companyId={d?.companyId}
              contactId={sourceLeadQ.data?.contactId}
              canWrite={canWrite}
              canSchedule={canWrite && !!stage && !stage.isWon && !stage.isLost}
            />
            {d?.companyId && <LinkedQuotes deal={{ id, title: d.title, companyId: d.companyId, amount: d.amount ?? null, currency: d.currency ?? 'USD' }} />}
            {can('crm.read') && <NotesSection dealId={id} canWrite={can('crm.write')} />}
            <ActivitySection dealId={id} />
          </div>
        </div>
        {/* Same rail as the lead page: width is user-draggable and persisted. */}
        <aside style={rail.railStyle} className="launcher-gap-rail relative order-1 shrink-0 space-y-6 border-b border-border p-4 min-[1100px]:order-2 min-[1100px]:w-[var(--rail-w)] min-[1100px]:overflow-auto min-[1100px]:border-b-0 min-[1100px]:border-l">
          <DealRail
            deal={d}
            stage={stage}
            stages={stages}
            loading={dealQ.isLoading}
            editable={canWrite}
            company={companyQ.data}
            project={project}
            projects={projectsQ.data ?? []}
            owner={owner}
            users={usersQ.data ?? []}
            onPickStage={pickStage}
            onPatch={(body) => patch.mutate(body)}
          />
          <FilesSection entityType="deal" entityId={id} canWrite={canWrite} variant="rail" />
          <RailResizeHandle width={rail.width} base={rail.base} onWidth={rail.onWidth} className="!mt-0 min-[1100px]:block" />
        </aside>
      </div>

      <ProjectSetupDialog dealId={id} open={settingUp} onClose={() => navigate(dealPath(id), { replace: true })} />
      <LostReasonDialog
        open={!!lostFor}
        pending={move.isPending}
        onClose={() => setLostFor(null)}
        onConfirm={(reason) => {
          if (lostFor) move.mutate({ stageId: lostFor, lostReason: reason || undefined });
          setLostFor(null);
        }}
      />
    </div>
  );
}

/* ─────────────── Rail ─────────────── */

function stageColor(stage?: Stage): string | undefined {
  if (stage?.isWon) return '#22c55e';
  if (stage?.isLost) return '#ef4444';
  return undefined;
}

/**
 * Every property of the deal, in the rail. The header used to carry stage,
 * company, project and owner as chips; they read better as labelled rows and
 * leave the header to identity alone.
 */
function DealRail({
  deal, stage, stages, loading, editable, company, project, projects, owner, users, onPickStage, onPatch,
}: {
  deal?: DealFull; stage?: Stage; stages: Stage[]; loading: boolean; editable: boolean;
  company?: Company; project?: ProjectLite; projects: ProjectLite[];
  owner?: { id: string; name: string; avatar?: string | null };
  users: { id: string; name: string; avatar?: string | null }[];
  onPickStage: (s: Stage) => void;
  onPatch: (body: Record<string, unknown>) => void;
}) {
  const t = useT();
  const teammates = useHasTeammates();

  if (loading || !deal) {
    return <div className="space-y-3">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-7" />)}</div>;
  }

  return (
    <div>
      <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-faint">{t('crm.properties')}</h2>
      <div className="space-y-0.5">
        <RailField label={t('deals.stage')}>
          {editable ? (
            <DropdownMenu
              align="start"
              className="w-full"
              trigger={<RailChip caret><Badge color={stageColor(stage)}>{stage?.name ?? t('deals.stage')}</Badge></RailChip>}
            >
              <MenuLabel>{t('crm.moveToStage')}</MenuLabel>
              {stages.map((s) => (
                <MenuItem key={s.id} checked={s.id === stage?.id} onSelect={() => onPickStage(s)}>
                  <Badge color={stageColor(s)}>{s.name}</Badge>
                </MenuItem>
              ))}
            </DropdownMenu>
          ) : (
            <RailChip disabled><Badge color={stageColor(stage)}>{stage?.name ?? '–'}</Badge></RailChip>
          )}
        </RailField>

        <RailField label={t('crm.client', 'Client')}>
          {company ? (
            <Link to={`/companies/${company.id}`} className="block">
              <RailChip>
                <Avatar name={company.name} size={18} />
                <span className="min-w-0 flex-1 break-words">{company.name}</span>
              </RailChip>
            </Link>
          ) : (
            <RailChip empty disabled>–</RailChip>
          )}
        </RailField>

        <RailField label={t('crm.project')}>
          <div className="flex items-center gap-1">
            <div className="min-w-0 flex-1">
              {editable ? (
                <DropdownMenu
                  align="start"
                  className="w-full"
                  trigger={
                    <RailChip empty={!project} caret>
                      <FolderKanban size={14} className={project ? 'shrink-0 text-muted-foreground' : 'shrink-0 text-faint'} />
                      <span className="min-w-0 flex-1 break-words">{project ? project.name : t(deal.hasProject ? 'crm.projectClosed' : 'crm.noProject')}</span>
                    </RailChip>
                  }
                >
                  <MenuLabel>{t('crm.linkProjectHint')}</MenuLabel>
                  <MenuItem checked={!deal.projectId} onSelect={() => deal.projectId && onPatch({ projectId: null })}>{t('crm.noProject')}</MenuItem>
                  {projects.map((p) => (
                    <MenuItem key={p.id} checked={p.id === project?.id} onSelect={() => p.id !== project?.id && onPatch({ projectId: p.id })}>
                      <span className="flex items-center gap-2">
                        <FolderKanban size={13} className="text-muted-foreground" />
                        <span className="flex-1 truncate">{p.name}</span>
                        {p.key && <span className="font-mono text-[10px] text-faint">{p.key}</span>}
                      </span>
                    </MenuItem>
                  ))}
                </DropdownMenu>
              ) : (
                <RailChip empty={!project} disabled>
                  <FolderKanban size={14} className="shrink-0 text-faint" />
                  <span className="min-w-0 flex-1 break-words">{project ? project.name : t(deal.hasProject ? 'crm.projectClosed' : 'crm.noProject')}</span>
                </RailChip>
              )}
            </div>
            {project && (
              <Link
                to={`/projects/${project.id}`}
                aria-label={t('crm.viewProject')}
                className="shrink-0 rounded p-1 text-faint transition-colors hover:text-foreground"
              >
                <ExternalLinkIcon size={12} />
              </Link>
            )}
          </div>
        </RailField>

        {teammates && <RailField label={t('crm.owner')}>
          {editable ? (
            <DropdownMenu
              align="start"
              className="w-full"
              width={220}
              trigger={
                <RailChip empty={!owner} caret>
                  {owner
                    ? <><Avatar name={owner.name} src={owner.avatar} size={18} /><span className="min-w-0 flex-1 break-words">{owner.name}</span></>
                    : <><UserCircle2 size={16} className="text-faint" /><span className="min-w-0 flex-1 break-words">{t('crm.noOwner')}</span></>}
                </RailChip>
              }
            >
              <MenuLabel>{t('crm.changeOwner')}</MenuLabel>
              {users.map((u) => (
                <MenuItem key={u.id} checked={u.id === deal.ownerId} onSelect={() => u.id !== deal.ownerId && onPatch({ ownerId: u.id })}>
                  <span className="flex items-center gap-2">
                    <Avatar name={u.name} src={u.avatar} size={18} />
                    <span className="flex-1 truncate">{u.name}</span>
                  </span>
                </MenuItem>
              ))}
            </DropdownMenu>
          ) : (
            <RailChip empty={!owner} disabled>
              {owner ? <><Avatar name={owner.name} src={owner.avatar} size={18} /><span className="min-w-0 flex-1 break-words">{owner.name}</span></> : t('crm.noOwner')}
            </RailChip>
          )}
        </RailField>}

        <RailField label={t('public.amount')}>
          <EditableAmount amount={deal.amount} currency={deal.currency ?? 'USD'} editable={editable} onSave={(v) => onPatch({ amount: v })} />
        </RailField>

        <RailField label={t('common.currency')}>
          {editable ? (
            <DropdownMenu
              align="start"
              className="w-full"
              trigger={<RailChip caret><span className="tabular-nums">{deal.currency ?? 'USD'}</span></RailChip>}
            >
              {currencyOptions(deal.currency).map((cur) => (
                <MenuItem key={cur} checked={cur === (deal.currency ?? 'USD')} onSelect={() => cur !== deal.currency && onPatch({ currency: cur })}>{cur}</MenuItem>
              ))}
            </DropdownMenu>
          ) : (
            <RailChip disabled><span className="tabular-nums">{deal.currency ?? 'USD'}</span></RailChip>
          )}
        </RailField>

        {/* Short label: "Expected close" wraps in the 76px label column. */}
        <RailField label={t('crm.expectedCloseShort')}>
          <DateRailPicker
            value={deal.expectedCloseDate ?? null}
            onChange={(v) => onPatch({ expectedCloseDate: v })}
            placeholder={t('crm.noCloseDate')}
            icon={<CalendarClock size={15} className="text-faint" />}
            disabled={!editable}
          />
        </RailField>

        {stage?.isLost && deal.lostReason && (
          <RailField label={t('crm.lostReasonLabel')}>
            {/* A user-typed sentence – the one rail value that must never truncate. */}
            <RailChip disabled><span className="min-w-0 flex-1 break-words text-destructive">{deal.lostReason}</span></RailChip>
          </RailField>
        )}

        <RailField label={t('crm.created')}>
          <RailChip disabled><span className="tabular-nums">{fmtDate(deal.createdAt)}</span></RailChip>
        </RailField>
      </div>
    </div>
  );
}


function EditableAmount({ amount, currency, editable, onSave }: {
  amount?: string | number | null; currency: string; editable: boolean; onSave: (v: number | null) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const display = amount != null ? fmtMoney(amount, currency) : '–';

  if (!editable) return <span className="font-semibold tabular-nums">{display}</span>;
  if (editing) {
    const commit = () => {
      setEditing(false);
      if (draft === '') {
        if (amount != null) onSave(null);
        return;
      }
      const v = Number(draft);
      if (Number.isFinite(v) && v >= 0 && v !== Number(amount ?? 0)) onSave(v);
    };
    return (
      <Input
        autoFocus
        type="number"
        min="0"
        step="0.01"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false); }}
        className="h-6 w-28 text-right text-[13px] tabular-nums"
      />
    );
  }
  return (
    <button
      onClick={() => { setDraft(amount != null ? String(Number(amount)) : ''); setEditing(true); }}
      className="-mx-1 rounded-md px-1 font-semibold tabular-nums transition-colors hover:bg-muted"
    >
      {display}
    </button>
  );
}

/* ─────────────── Activity trail ─────────────── */

function ActivitySection({ dealId }: { dealId: string }) {
  const t = useT();
  const me = useMe();
  const usersQ = useUsersLookup();
  const { data, isLoading } = useQuery<ActivityRow[]>({
    queryKey: ['activity', 'deal', dealId],
    queryFn: () => api.get<{ data: ActivityRow[] }>(`/audit/entity/deal/${dealId}`).then((r) => r.data),
  });
  const userMap = useMemo(() => new Map((usersQ.data ?? []).map((u) => [u.id, u])), [usersQ.data]);
  const rows = data ?? [];

  const verb = (a: ActivityRow) => {
    const action = a.action || 'updated';
    const base = t(`activity.verb.${action}`, action.replace(/_/g, ' '));
    return base.charAt(0).toUpperCase() + base.slice(1);
  };

  return (
    <section>
      <SectionHeader icon={<ActivityIcon size={15} />} title={t('crm.activity')} count={rows.length} />
      {isLoading ? (
        <div className="space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-8 rounded-md" />)}</div>
      ) : rows.length === 0 ? (
        <EmptySection icon={<ActivityIcon size={14} />} title={t('crm.noActivity')} />
      ) : (
        <ul className="space-y-0.5">
          {rows.map((a) => {
            const actor = a.actorId ? userMap.get(a.actorId) : undefined;
            const isMe = a.actorId === me.user.id;
            return (
              <li key={a.id} className="flex items-center gap-2.5 rounded-md px-1.5 py-1.5 text-[13px]">
                {actor
                  ? <Avatar name={actor.name} src={actor.avatar} size={20} />
                  : <span className={cn('grid h-5 w-5 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground')}><ActivityIcon size={11} /></span>}
                <span className="min-w-0 flex-1 truncate">
                  <span className="font-medium">{isMe ? t('dashboard.you') : actor?.name ?? '—'}</span>
                  <span className="text-muted-foreground"> · {verb(a)}</span>
                </span>
                <span className="shrink-0 text-xs text-faint">{fmtRelative(a.createdAt)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
