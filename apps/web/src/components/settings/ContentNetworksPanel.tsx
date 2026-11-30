/**
 * Settings → Content networks (plan 2026-11-30-001, R2): the social
 * networks brand accounts live on, each with its character limit (per part
 * of a thread) and the image sizes made for it. X, LinkedIn, Instagram and
 * Telegram come seeded. A network is archived, never deleted: accounts and
 * later publications point at it, and an archived one takes no new accounts.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Archive, ArchiveRestore, Pencil, Plus, Share2, Trash2 } from 'lucide-react';
import { CONTENT_NETWORK_KINDS } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useContentNetworks, type ContentNetwork, type ContentSizePreset } from '../../lib/queries';
import { Badge, Button, EmptyState, IconButton, Input, Skeleton, Switch } from '../ui';
import { SearchSelect } from '../SearchSelect';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { AnimatedRow, Field, RowList, SectionHead } from './primitives';
import { NetworkIcon } from '../content/shared';
import { fill } from '../content/i18n';

const KIND_NAMES: Record<string, string> = {
  x: 'X', linkedin: 'LinkedIn', instagram: 'Instagram', telegram: 'Telegram', threads: 'Threads',
  facebook: 'Facebook', youtube: 'YouTube', tiktok: 'TikTok',
};

export function ContentNetworksPanel() {
  const t = useT();
  const qc = useQueryClient();
  const [showArchived, setShowArchived] = useState(false);
  const networks = useContentNetworks(true);
  const rows = (networks.data ?? []).filter((n) => showArchived || !n.archived);
  const [editing, setEditing] = useState<ContentNetwork | null>(null);
  const [creating, setCreating] = useState(false);

  const archive = useMutation({
    mutationFn: (n: ContentNetwork) => api.patch(`/content/networks/${n.id}`, { archived: !n.archived }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['content-networks'] }); toast(t('common.saved')); },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('settings.saveFailed')),
  });

  return (
    <div>
      <SectionHead
        title={t('settings.contentNetworks')}
        desc={t('settings.contentNetworksDesc')}
        actions={<Button size="sm" onClick={() => setCreating(true)}><Plus size={14} /> {t('cnet.new')}</Button>}
      />
      <label className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
        <Switch checked={showArchived} onChange={setShowArchived} label={t('cnet.showArchived')} />
        {t('cnet.showArchived')}
      </label>

      {networks.isLoading ? (
        <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
      ) : rows.length === 0 ? (
        <RowList><EmptyState icon={<Share2 size={18} />} title={t('cnet.empty')} hint={t('cnet.emptyHint')} /></RowList>
      ) : (
        <RowList>
          {rows.map((n, i) => (
            <AnimatedRow key={n.id} index={i} className="group flex items-center gap-3 border-b border-border px-3 py-2.5 last:border-0">
              <NetworkIcon kind={n.kind} size={15} className="text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[13px] font-medium">{n.name}</span>
                  {n.archived && <Badge className="bg-muted text-faint">{t('content.archived')}</Badge>}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                  <span>{n.charLimit ? fill(t('cnet.chars'), { n: n.charLimit }) : t('cnet.noLimit')}</span>
                  {n.sizePresets.length > 0 && (
                    <>
                      <span className="text-faint">·</span>
                      <span className="truncate">{n.sizePresets.map((p) => `${p.label} ${p.width}×${p.height}`).join(', ')}</span>
                    </>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover:opacity-100">
                <IconButton size="sm" aria-label={t('cnet.edit')} onClick={() => setEditing(n)}><Pencil size={14} /></IconButton>
                <IconButton size="sm" aria-label={n.archived ? t('content.restore') : t('content.archive')} onClick={() => archive.mutate(n)}>
                  {n.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                </IconButton>
              </div>
            </AnimatedRow>
          ))}
        </RowList>
      )}

      <NetworkDialog open={creating || !!editing} network={editing} onClose={() => { setCreating(false); setEditing(null); }} />
    </div>
  );
}

function NetworkDialog({ open, network, onClose }: { open: boolean; network: ContentNetwork | null; onClose: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const [kind, setKind] = useState<string>('other');
  const [name, setName] = useState('');
  const [charLimit, setCharLimit] = useState('');
  const [presets, setPresets] = useState<ContentSizePreset[]>([]);

  useEffect(() => {
    if (!open) return;
    setKind(network?.kind ?? 'other');
    setName(network?.name ?? '');
    setCharLimit(network?.charLimit ? String(network.charLimit) : '');
    setPresets(network?.sizePresets.map((p) => ({ ...p })) ?? []);
  }, [open, network]);

  const save = useMutation({
    mutationFn: () => {
      const body = {
        kind, name: name.trim(),
        charLimit: charLimit.trim() ? Math.max(1, Math.round(Number(charLimit))) : null,
        sizePresets: presets.filter((p) => p.label.trim() && p.width > 0 && p.height > 0).map((p) => ({ ...p, label: p.label.trim() })),
      };
      return network ? api.patch(`/content/networks/${network.id}`, body) : api.post('/content/networks', body);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['content-networks'] });
      qc.invalidateQueries({ queryKey: ['content-brands'] });
      toast(t('common.saved'));
      onClose();
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('settings.saveFailed')),
  });

  const setPreset = (i: number, patch: Partial<ContentSizePreset>) =>
    setPresets((ps) => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  return (
    <Dialog open={open} onClose={onClose} title={network ? t('cnet.edit') : t('cnet.new')} width={520}>
      <DialogBody onSubmit={(e) => { e.preventDefault(); if (name.trim()) save.mutate(); }}>
        <div className="grid grid-cols-[1fr_10rem] gap-3">
          <Field label={t('content.name')}>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus />
          </Field>
          <Field label={t('cnet.kind')}>
            <SearchSelect
              className="w-full"
              value={kind}
              onChange={setKind}
              ariaLabel={t('cnet.kind')}
              options={CONTENT_NETWORK_KINDS.map((k) => ({ value: k, label: KIND_NAMES[k] ?? t('cnet.kind.other'), icon: <NetworkIcon kind={k} size={14} /> }))}
            />
          </Field>
        </div>
        <Field label={t('cnet.charLimit')}>
          <Input value={charLimit} onChange={(e) => setCharLimit(e.target.value)} type="number" min={1} placeholder={t('cnet.noLimit')} className="w-40" />
          <span className="mt-1 block text-[11px] text-faint">{t('cnet.charLimitHint')}</span>
        </Field>
        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">{t('cnet.presets')}</div>
          <div className="space-y-1.5">
            {presets.map((p, i) => (
              <div key={i} className="flex items-center gap-2">
                <Input value={p.label} onChange={(e) => setPreset(i, { label: e.target.value })} placeholder={t('cnet.presetLabel')} aria-label={t('cnet.presetLabel')} className="h-7 min-w-0 flex-1" maxLength={80} />
                <Input value={p.width || ''} onChange={(e) => setPreset(i, { width: Number(e.target.value) || 0 })} type="number" min={1} aria-label={t('cnet.width')} placeholder={t('cnet.width')} className="h-7 w-20 tabular-nums" />
                <span className="text-xs text-faint">×</span>
                <Input value={p.height || ''} onChange={(e) => setPreset(i, { height: Number(e.target.value) || 0 })} type="number" min={1} aria-label={t('cnet.height')} placeholder={t('cnet.height')} className="h-7 w-20 tabular-nums" />
                <IconButton type="button" size="sm" aria-label={t('cnet.removePreset')} onClick={() => setPresets((ps) => ps.filter((_, j) => j !== i))}><Trash2 size={13} /></IconButton>
              </div>
            ))}
            <Button type="button" size="xs" variant="outline" onClick={() => setPresets((ps) => [...ps, { label: '', width: 0, height: 0 }])}>
              <Plus size={12} /> {t('cnet.addPreset')}
            </Button>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!name.trim() || save.isPending}>{t('common.save')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
