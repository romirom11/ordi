import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Copy, ExternalLink, RefreshCw } from 'lucide-react';
import { api, appOrigin, ApiError } from '../../lib/api';
import { openExternal } from '../../lib/desktop';
import { useT } from '../../lib/i18n';
import { ConfirmDialog, toast } from '../overlays';
import { IconButton, Switch, Tooltip } from '../ui';
import type { Company } from './shared';

/**
 * The client portal of one company: a switch and, while it is on, the address
 * to give the client. Shown only to people who may see the invoices it lists.
 */
export function ClientPortalSection({ company, editable }: { company: Company; editable: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const [renewing, setRenewing] = useState(false);

  const save = useMutation({
    mutationFn: (change: { enabled: boolean } | 'newLink') => (change === 'newLink'
      ? api.post(`/companies/${company.id}/portal`, {})
      : api.patch(`/companies/${company.id}/portal`, change)),
    // The row's version moved with it, so the page reads the company again before anything else is saved.
    onSuccess: async (_portal, change) => {
      await qc.invalidateQueries({ queryKey: ['company', company.id] });
      qc.invalidateQueries({ queryKey: ['companies'] });
      qc.invalidateQueries({ queryKey: ['audit', 'company', company.id] });
      setRenewing(false);
      toast(change === 'newLink' ? t('crm.portalRenewed') : change.enabled ? t('crm.portalOn') : t('crm.portalOff'));
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });

  const url = company.portalEnabled && company.portalToken ? `${appOrigin()}/portal/${company.portalToken}` : null;

  const copy = () => {
    if (url) navigator.clipboard?.writeText(url).then(() => toast(t('crm.portalCopied'))).catch(() => toast.error(t('common.error')));
  };

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-faint">{t('crm.portal')}</h2>
        <Switch
          checked={!!company.portalEnabled}
          disabled={!editable || save.isPending}
          label={t('crm.portal')}
          onChange={(enabled) => save.mutate({ enabled })}
        />
      </div>
      <p className="text-xs text-muted-foreground">{t('crm.portalHint')}</p>
      {url && (
        <div className="mt-2 flex items-center gap-1">
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => { e.preventDefault(); openExternal(url); }}
            className="inline-flex min-w-0 flex-1 items-center gap-1 text-[13px] text-primary hover:underline"
          >
            <span className="truncate">{url.replace(/^https?:\/\//, '')}</span> <ExternalLink size={12} className="shrink-0" />
          </a>
          <Tooltip label={t('crm.copyLink')}>
            <IconButton aria-label={t('crm.copyLink')} onClick={copy}><Copy size={13} /></IconButton>
          </Tooltip>
          {editable && (
            <Tooltip label={t('crm.portalRenew')}>
              <IconButton aria-label={t('crm.portalRenew')} onClick={() => setRenewing(true)}><RefreshCw size={13} /></IconButton>
            </Tooltip>
          )}
        </div>
      )}
      <ConfirmDialog
        open={renewing}
        onClose={() => setRenewing(false)}
        onConfirm={() => save.mutate('newLink')}
        title={t('crm.portalRenewTitle')}
        body={t('crm.portalRenewBody')}
        confirmLabel={t('crm.portalRenew')}
        danger
        pending={save.isPending}
      />
    </div>
  );
}
