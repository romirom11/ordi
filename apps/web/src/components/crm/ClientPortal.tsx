/**
 * The client portal of one company, on its page (PRD §11.8): the switch, the
 * address to give the client, until when it works and when they last looked;
 * what it shows is set in a dialog, and a preview shows it as they see it.
 * Only for people who may see the client's invoices.
 */
import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, ExternalLink, Eye, RefreshCw, Settings2 } from 'lucide-react';
import type { ClientPage, ClientPortalChange, ClientPortalSection as Section, ClientPortalView } from '@ordi/shared';
import { api, appOrigin, ApiError } from '../../lib/api';
import { openExternal } from '../../lib/desktop';
import { toDayValue, today } from '../../lib/dates';
import { useT } from '../../lib/i18n';
import { Link, useNavigate, useSearchParams } from '../../lib/router';
import { ClientPageView } from '../../pages/public/Portal';
import { fill } from '../../pages/public/portalWords';
import { DateField } from '../DatePicker';
import { QueryFeedback } from '../QueryFeedback';
import { ConfirmDialog, Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { Button, Checkbox, IconButton, Select, Skeleton, Switch, Tooltip, fmtDate, fmtRelative } from '../ui';
import './portalI18n';

const portalKey = (companyId: string) => ['client-portal', companyId];
/** Those that are about the projects chosen. */
const OF_PROJECTS: Section[] = ['status', 'milestones', 'hours', 'content'];
const SECTIONS: Section[] = ['decisions', 'invoices', ...OF_PROJECTS];

export function ClientPortalSection({ companyId, editable }: { companyId: string; editable: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  // A project on the page links here with the settings open.
  const linked = useSearchParams().get('portal') === 'settings';
  const [setting, setSetting] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [renewing, setRenewing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const { data: portal, isError, isFetching, refetch } = useQuery({ queryKey: portalKey(companyId), queryFn: () => api.get<ClientPortalView>(`/companies/${companyId}/portal`) });
  const save = useSavePortal(companyId);

  const heading = <h2 className="text-[11px] font-semibold uppercase tracking-wider text-faint">{t('crm.portal')}</h2>;
  if (!portal) return isError ? <div className="space-y-2">{heading}<QueryFeedback pending={isFetching} onRetry={() => void refetch()} /></div> : <Skeleton className="h-16" />;
  const url = portal.state === 'open' && portal.portalToken ? `${appOrigin()}/portal/${portal.portalToken}` : null;
  const copy = () => {
    if (url) navigator.clipboard?.writeText(url).then(() => toast(t('crm.portalCopied'))).catch(() => toast.error(t('common.error')));
  };
  const projects = portal.projects.filter((p) => p.shown).length + portal.otherProjectsShown;

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        {heading}
        <Switch
          checked={portal.portalEnabled} disabled={!editable || save.isPending} label={t('crm.portal')}
          onChange={(enabled) => (enabled ? save.mutate({ enabled }, { onSuccess: () => toast(t('crm.portalOn')) }) : setStopping(true))}
        />
      </div>
      {portal.state === 'off' && <p className="text-xs text-muted-foreground">{t('crm.portalHint')}</p>}
      {url && (
        <div className="flex items-center gap-1">
          <a
            href={url} target="_blank" rel="noreferrer" onClick={(e) => { e.preventDefault(); openExternal(url); }}
            className="inline-flex min-w-0 flex-1 items-center gap-1 text-[13px] text-primary hover:underline"
          >
            <span className="truncate">{url.replace(/^https?:\/\//, '')}</span> <ExternalLink size={12} className="shrink-0" />
          </a>
          <Tooltip label={t('crm.copyLink')}><IconButton aria-label={t('crm.copyLink')} onClick={copy}><Copy size={13} /></IconButton></Tooltip>
          {editable && <Tooltip label={t('crm.portalRenew')}><IconButton aria-label={t('crm.portalRenew')} onClick={() => setRenewing(true)}><RefreshCw size={13} /></IconButton></Tooltip>}
        </div>
      )}
      {portal.portalEnabled && !portal.portalToken && <p className="text-xs text-muted-foreground">{t('crm.portalNoAddress')}</p>}
      {portal.state === 'open' && (
        <p className="mt-0.5 text-xs text-muted-foreground">
          {[
            portal.lastOpenedAt ? fill(t('crm.portalOpened'), { when: fmtRelative(portal.lastOpenedAt) }) : t('crm.portalNotOpened'),
            portal.endsOn && fill(t('crm.portalUntil'), { date: fmtDate(portal.endsOn) }),
            projects > 0 && fill(t('crm.portalProjects'), { n: projects }),
          ].filter(Boolean).join(' · ')}
        </p>
      )}
      {portal.state === 'ended' && (
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-warning">{fill(t('crm.portalEnded'), { date: fmtDate(portal.endsOn) })}</span>
          {editable && <Button size="xs" variant="outline" disabled={save.isPending} onClick={() => save.mutate({ endsOn: inAYear() }, { onSuccess: () => toast(t('crm.portalExtended')) })}>{t('crm.portalExtend')}</Button>}
        </div>
      )}
      {portal.state === 'ended' && <p className="mt-1 text-xs text-muted-foreground">{t('crm.portalOtherLinks')}</p>}
      {portal.state === 'open' && <NoLink portal={portal} />}
      <div className="-ml-2 mt-1 flex flex-wrap">
        {editable && <Button size="xs" variant="ghost" onClick={() => setSetting(true)}><Settings2 size={13} /> {t('crm.portalSet')}</Button>}
        <Button size="xs" variant="ghost" onClick={() => setPreviewing(true)}><Eye size={13} /> {t('crm.portalPreview')}</Button>
      </div>

      <Dialog open={editable && (setting || linked)} onClose={() => { setSetting(false); if (linked) navigate(`/companies/${companyId}`); }} title={t('crm.portalSetTitle')} width={460}>
        <Settings companyId={companyId} portal={portal} onClose={() => { setSetting(false); if (linked) navigate(`/companies/${companyId}`); }} />
      </Dialog>
      <Dialog open={previewing} onClose={() => setPreviewing(false)} title={t('crm.portalPreviewTitle')} width={440}>
        <Preview companyId={companyId} />
      </Dialog>
      <ConfirmDialog
        open={renewing} onClose={() => setRenewing(false)} pending={save.isPending} danger
        onConfirm={() => save.mutate('newLink', { onSuccess: () => { setRenewing(false); toast(t('crm.portalRenewed')); } })}
        title={t('crm.portalRenewTitle')} body={`${t('crm.portalRenewBody')} ${t('crm.portalOtherLinks')}`} confirmLabel={t('crm.portalRenew')}
      />
      <ConfirmDialog
        open={stopping} onClose={() => setStopping(false)} pending={save.isPending}
        onConfirm={() => save.mutate({ enabled: false }, { onSuccess: () => { setStopping(false); toast(t('crm.portalOff')); } })}
        title={t('crm.portalOffTitle')} body={`${t('crm.portalOffBody')} ${t('crm.portalOtherLinks')}`} confirmLabel={t('crm.portalOffConfirm')}
      />
    </div>
  );
}

function useSavePortal(companyId: string) {
  const t = useT();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (change: ClientPortalChange | 'newLink') => (change === 'newLink'
      ? api.post<ClientPortalView>(`/companies/${companyId}/portal`, {})
      : api.patch<ClientPortalView>(`/companies/${companyId}/portal`, change)),
    onSuccess: (now) => {
      qc.setQueryData(portalKey(companyId), now);
      // Switching it on or off moved the version of the company's own row.
      for (const key of [['company', companyId], ['companies'], ['audit', 'company', companyId], ['client-page-preview', companyId], ['client-note'], ['project-audit']]) void qc.invalidateQueries({ queryKey: key });
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
}

function inAYear(): string {
  const d = today();
  return toDayValue(new Date(d.getFullYear() + 1, d.getMonth(), d.getDate()));
}

/** Posts the client is waited for and cannot open: only an approval link opens them. */
function NoLink({ portal }: { portal: ClientPortalView }) {
  const t = useT();
  return portal.postsWithoutLink.map((b) => (
    <p key={b.brand} className="mt-1 text-xs text-muted-foreground">
      {fill(t('crm.portalNoPostLink'), { brand: b.brand, n: b.posts })} <Link to="/content" className="text-primary hover:underline">{t('crm.portalMakePostLink')}</Link>
    </p>
  ));
}

function Settings({ companyId, portal, onClose }: { companyId: string; portal: ClientPortalView; onClose: () => void }) {
  const t = useT();
  const save = useSavePortal(companyId);
  const [sections, setSections] = useState<Section[]>(portal.sections);
  const [projects, setProjects] = useState(() => portal.projects.filter((p) => p.shown).map((p) => p.id));
  const [language, setLanguage] = useState(portal.language);
  const [endsOn, setEndsOn] = useState(portal.endsOn);
  const toggle = <V,>(list: V[], value: V) => (list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
  const ofProjects = sections.some((s) => OF_PROJECTS.includes(s));

  const submit = () => save.mutate({
    sections, projectIds: projects, language,
    ...(endsOn && endsOn !== portal.endsOn ? { endsOn } : {}),
  }, { onSuccess: () => { toast(t('common.saved')); onClose(); } });

  return (
    <>
      <DialogBody scroll>
        <Group label={t('crm.portalShows')}>
          {SECTIONS.map((s) => (
            <Row key={s} label={t(`crm.portalSection.${s}`)} hint={t(`crm.portalSection.${s}.hint`)} onClick={() => setSections((v) => toggle(v, s))}>
              <Switch checked={sections.includes(s)} label={t(`crm.portalSection.${s}`)} onChange={() => setSections((v) => toggle(v, s))} />
            </Row>
          ))}
        </Group>
        {ofProjects && (
          <Group label={t('crm.portalOfProjects')}>
            {portal.projects.map((p) => (
              <Row key={p.id} label={p.name} hint={p.private ? <>{t('crm.portalPrivate')} <Link to={`/projects/${p.id}`} className="text-primary hover:underline">{t('crm.portalMakeOpen')}</Link></> : undefined} disabled={p.private} onClick={() => setProjects((v) => toggle(v, p.id))}>
                <Checkbox checked={projects.includes(p.id)} disabled={p.private} ariaLabel={p.name} onChange={() => setProjects((v) => toggle(v, p.id))} />
              </Row>
            ))}
            {!portal.projects.length && <p className="py-1.5 text-[13px] text-muted-foreground">{t('crm.portalNoProjects')}</p>}
            {portal.otherProjectsShown > 0 && <p className="py-1.5 text-xs text-muted-foreground">{fill(t('crm.portalOthers'), { n: portal.otherProjectsShown })}</p>}
          </Group>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('crm.portalEndsOn')}</span>
            <DateField value={endsOn} onChange={(v) => { if (v) setEndsOn(v); }} clearable={false} required={false} min={toDayValue(today())} placeholder={t('crm.portalNoEnd')} aria-label={t('crm.portalEndsOn')} className="w-full" />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('crm.portalLanguage')}</span>
            <Select className="w-full" value={language ?? ''} onChange={(e) => setLanguage((e.target.value || null) as ClientPortalView['language'])}>
              <option value="uk">Українська</option>
              <option value="en">English</option>
              <option value="">{t('crm.portalLanguageAuto')}</option>
            </Select>
          </label>
        </div>
      </DialogBody>
      <DialogFooter divided>
        <Button variant="ghost" size="sm" onClick={onClose}>{t('common.cancel')}</Button>
        <Button size="sm" disabled={save.isPending} onClick={submit}>{t('common.save')}</Button>
      </DialogFooter>
    </>
  );
}

const Group = ({ label, children }: { label: string; children: ReactNode }) => (
  <div>
    <h3 className="mb-1 text-xs font-medium text-muted-foreground">{label}</h3>
    <div className="divide-y divide-border">{children}</div>
  </div>
);

/** The whole line switches it, not only the control at its end. */
function Row({ label, hint, disabled, onClick, children }: { label: string; hint?: ReactNode; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <div className={disabled ? 'flex items-center gap-3 py-2' : 'flex cursor-pointer items-center gap-3 py-2'} onClick={(e) => { if (!disabled && !(e.target as HTMLElement).closest('button')) onClick(); }}>
      <span className="min-w-0 flex-1">
        <span className={disabled ? 'block break-words text-[13px] text-muted-foreground' : 'block break-words text-[13px]'}>{label}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

function Preview({ companyId }: { companyId: string }) {
  const t = useT();
  const page = useQuery({ queryKey: ['client-page-preview', companyId], queryFn: () => api.get<ClientPage>(`/companies/${companyId}/portal/preview`), staleTime: 0 });
  return (
    <DialogBody scroll>
      <p className="mb-4 text-xs text-muted-foreground">{t('crm.portalPreviewHint')}</p>
      {page.data ? <ClientPageView page={page.data} /> : page.isError ? <QueryFeedback pending={page.isFetching} onRetry={() => void page.refetch()} /> : <Skeleton className="h-64" />}
    </DialogBody>
  );
}
