/**
 * A comment's or reply batch's link to the CRM, on its card (plan
 * 2026-11-30-001, U7, R20). Linked, it is a social touch on the lead:
 * planned until the publication is marked published, then completed with
 * the live link. A contact or company is linked through its open lead (or
 * open deal), which the API picks.
 *
 * Shown to CRM readers who are not guests of the brand's project; linking
 * and unlinking take crm.write. A DM is not a publication: the card says
 * where it goes instead.
 */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Link2, Target, Unlink, User } from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import { Link } from '../../lib/router';
import { useT } from '../../lib/i18n';
import { Button, SegmentedControl, Spinner, fmtDate } from '../ui';
import { ConfirmDialog, Dialog, toast } from '../overlays';
import { SearchSelect } from '../SearchSelect';
import { salesActivityStatusLabel, useCompanies, useContacts, useLeads } from '../crm/shared';
import '../crm/touchesI18n';

export interface ContentCrmLink {
  activityId: string;
  status: 'planned' | 'completed' | 'cancelled';
  version: number;
  channel: string | null;
  dueAt: string;
  completedAt: string | null;
  lead: { id: string; title: string } | null;
  deal: { id: string; title: string } | null;
  company: { id: string; name: string };
  contact: { id: string; name: string } | null;
  owner: { id: string; name: string } | null;
}

type Kind = 'lead' | 'contact' | 'company';

export function useContentCrmLink(itemId: string, enabled: boolean) {
  return useQuery<ContentCrmLink | null>({
    queryKey: ['content-item-crm-link', itemId],
    queryFn: () => api.get<{ data: ContentCrmLink | null }>(`/content/items/${itemId}/crm-link`).then((r) => r.data),
    enabled,
  });
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function CrmLinkSection({ itemId, itemVersion, canWrite }: { itemId: string; itemVersion: number; canWrite: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const linkQ = useContentCrmLink(itemId, true);
  const [picking, setPicking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const link = linkQ.data;

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['content-item-crm-link', itemId] });
    qc.invalidateQueries({ queryKey: ['content-item-activity', itemId] });
    qc.invalidateQueries({ queryKey: ['sales-touches'] });
    qc.invalidateQueries({ queryKey: ['sales-activities'] });
    qc.invalidateQueries({ queryKey: ['sales-work'] });
    qc.invalidateQueries({ queryKey: ['leads'] });
  };
  const unlink = useMutation({
    mutationFn: (version: number) => api.del(`/content/items/${itemId}/crm-link?version=${version}`),
    onSuccess: () => { refresh(); setUnlinking(false); toast(t('content.crm.unlinked')); },
    onError: (error) => { refresh(); setUnlinking(false); toast.error(errorText(error, t('common.error'))); },
  });

  return (
    <section className="rounded-lg border border-border p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold"><Target size={14} className="text-muted-foreground" /> {t('content.crm.title')}</h3>
        {link && canWrite && (
          <Button size="xs" variant="ghost" onClick={() => setUnlinking(true)}><Unlink size={13} /> {t('content.crm.unlink')}</Button>
        )}
      </div>
      {linkQ.isLoading ? (
        <Spinner />
      ) : link ? (
        <div className="space-y-1 text-[13px]">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {link.lead ? (
              <Link to={`/leads/${link.lead.id}`} className="inline-flex items-center gap-1 font-medium text-primary hover:underline"><Target size={13} /> {link.lead.title}</Link>
            ) : link.deal ? (
              <Link to={`/deals/${link.deal.id}`} className="font-medium text-primary hover:underline">{link.deal.title}</Link>
            ) : null}
            <Link to={`/companies/${link.company.id}`} className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"><Building2 size={12} /> {link.company.name}</Link>
            {link.contact && <span className="inline-flex items-center gap-1 text-muted-foreground"><User size={12} /> {link.contact.name}</span>}
          </div>
          <p className="text-[11px] text-faint">
            {salesActivityStatusLabel(t, link.status)} · {fmtDate(link.completedAt ?? link.dueAt)}
            {link.owner && <> · {t('content.crm.owner')}: {link.owner.name}</>}
          </p>
        </div>
      ) : (
        <div className="flex items-start justify-between gap-3">
          <p className="text-xs text-muted-foreground">{t('content.crm.linkHint')}</p>
          {canWrite && (
            <Button size="xs" variant="outline" onClick={() => setPicking(true)} className="shrink-0"><Link2 size={13} /> {t('content.crm.link')}</Button>
          )}
        </div>
      )}
      <p className="mt-2 text-[11px] text-faint">{t('content.crm.dmNote')}</p>
      {picking && (
        <LinkDialog
          itemId={itemId}
          itemVersion={itemVersion}
          onClose={() => setPicking(false)}
          onLinked={() => { refresh(); setPicking(false); toast(t('content.crm.linkedDone')); }}
        />
      )}
      <ConfirmDialog
        open={unlinking}
        onClose={() => setUnlinking(false)}
        onConfirm={() => { if (link) unlink.mutate(link.version); }}
        title={t('content.crm.unlinkTitle')}
        body={link?.status === 'completed' ? t('content.crm.unlinkCompleted') : t('content.crm.unlinkPlanned')}
        confirmLabel={t('content.crm.unlink')}
        cancelLabel={t('common.cancel')}
        pending={unlink.isPending}
      />
    </section>
  );
}

function LinkDialog({ itemId, itemVersion, onClose, onLinked }: { itemId: string; itemVersion: number; onClose: () => void; onLinked: () => void }) {
  const t = useT();
  const [kind, setKind] = useState<Kind>('lead');
  const [leadId, setLeadId] = useState('');
  const [companyId, setCompanyId] = useState('');
  const [contactId, setContactId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const leadsQ = useLeads();
  const companiesQ = useCompanies();
  const contactsQ = useContacts(kind === 'contact' ? companyId : null);
  const openLeads = (leadsQ.data?.leads ?? []).filter((l) => !['converted', 'disqualified', 'no_response'].includes(l.status));

  const link = useMutation({
    mutationFn: () => api.post(`/content/items/${itemId}/crm-link`, {
      version: itemVersion,
      ...(kind === 'lead' ? { leadId } : kind === 'contact' ? { contactId } : { companyId }),
    }),
    onSuccess: onLinked,
    onError: (cause) => setError(errorText(cause, t('common.error'))),
  });
  const ready = kind === 'lead' ? !!leadId : kind === 'contact' ? !!contactId : !!companyId;

  return (
    <Dialog open onClose={onClose} title={t('content.crm.linkTitle')} width={460}>
      <form className="space-y-3 px-4 pb-4 pt-1" onSubmit={(event) => { event.preventDefault(); if (ready) link.mutate(); }}>
        <div className="space-y-1">
          <span className="text-xs font-medium text-muted-foreground">{t('content.crm.kind')}</span>
          <SegmentedControl<Kind>
            value={kind}
            onChange={(k) => { setKind(k); setError(null); }}
            options={[
              { key: 'lead', label: t('content.crm.kindLead') },
              { key: 'contact', label: t('content.crm.kindContact') },
              { key: 'company', label: t('content.crm.kindCompany') },
            ]}
          />
        </div>
        {kind === 'lead' ? (
          <SearchSelect
            className="w-full"
            searchable
            value={leadId}
            onChange={setLeadId}
            placeholder={t('content.crm.pickLead')}
            options={openLeads.map((l) => ({ value: l.id, label: l.title, hint: l.companyName ?? undefined }))}
          />
        ) : (
          <SearchSelect
            className="w-full"
            searchable
            value={companyId}
            onChange={(id) => { setCompanyId(id); setContactId(''); }}
            placeholder={t('content.crm.pickCompany')}
            options={(companiesQ.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.domain ?? undefined }))}
          />
        )}
        {kind === 'contact' && companyId && (
          <SearchSelect
            className="w-full"
            searchable
            value={contactId}
            onChange={setContactId}
            placeholder={t('content.crm.pickContact')}
            options={(contactsQ.data ?? []).map((c) => ({
              value: c.id,
              label: [c.firstName, c.lastName].filter(Boolean).join(' '),
              hint: c.position ?? undefined,
            }))}
          />
        )}
        {kind !== 'lead' && <p className="text-[11px] text-faint">{t('content.crm.viaLead')}</p>}
        {error && <p className="text-[13px] text-destructive">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" disabled={!ready || link.isPending}>{link.isPending ? <Spinner /> : t('content.crm.link')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
