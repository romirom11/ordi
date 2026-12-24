/**
 * The Skills tab beside automations (plan 2026-12-24-003, R23): the person's
 * own skills and those others shared, to run, edit, share or delete. `openId`
 * opens one, from a link.
 */
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { BookmarkCheck, Globe, Lock, MoreHorizontal, Pencil, Play, Repeat, Trash2 } from 'lucide-react';
import type { SkillView } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useSkills } from '../../lib/queries';
import { useNavigate } from '../../lib/router';
import { useAssistant } from '../assistant/AssistantContext';
import { pickedSkill } from '../assistant/drafts';
import { Badge, Button, EmptyState, IconButton, Skeleton } from '../ui';
import { ConfirmDialog, DropdownMenu, MenuItem, MenuSeparator, toast } from '../overlays';
import { SkillDialog } from './SkillDialog';
import { fill } from './i18n';

export function SkillsList({ openId, onOpen, action }: {
  openId: string | null; onOpen: (id: string | null) => void;
  /** "New skill", again in the empty list. */
  action?: React.ReactNode;
}) {
  const t = useT();
  const q = useSkills();
  const skills = q.data ?? [];
  const open = skills.find((s) => s.id === openId) ?? null;
  const mine = skills.filter((s) => s.mine);
  const others = skills.filter((s) => !s.mine);
  if (q.isLoading) return <div className="space-y-3 px-6 pt-5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-12 w-full" />)}</div>;
  if (q.isError) return <EmptyState icon={<BookmarkCheck size={20} />} title={t('skill.loadFailed')} />;
  return (
    <>
      {skills.length === 0
        ? <EmptyState icon={<BookmarkCheck size={20} />} title={t('skill.emptyTitle')} hint={t('skill.emptyHint')} action={action} />
        : (
          <div className="space-y-6 px-6 pb-10 pt-5">
            {([['skill.mine', mine], ['skill.others', others]] as const).map(([label, list]) => list.length > 0 && (
              <section key={label}>
                {others.length > 0 && <h2 className="mb-1.5 text-xs font-semibold text-muted-foreground">{t(label)}</h2>}
                <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                  {list.map((s) => <SkillRow key={s.id} skill={s} onOpen={() => onOpen(s.id)} />)}
                </ul>
              </section>
            ))}
          </div>
        )}
      <SkillDialog open={!!open} skill={open} onClose={() => onOpen(null)} />
    </>
  );
}

function SkillRow({ skill: s, onOpen }: { skill: SkillView; onOpen: () => void }) {
  const t = useT();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const run = useAssistant()?.runSkill ?? null;
  const [confirm, setConfirm] = useState(false);
  const refresh = () => qc.invalidateQueries({ queryKey: ['assistant', 'skills'] });
  const onError = (e: unknown) => { toast.error(e instanceof ApiError ? e.message : t('skill.actionFailed')); void refresh(); };
  const share = useMutation({
    mutationFn: (shared: boolean) => api.patch(`/skills/${s.id}`, { shared, version: s.version }),
    onSuccess: (_d, shared) => { toast(t(shared ? 'skill.nowShared' : 'skill.nowPrivate')); void refresh(); },
    onError,
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/skills/${s.id}`),
    onSuccess: () => { toast(t('skill.deleted')); setConfirm(false); void refresh(); },
    onError: (e) => { setConfirm(false); onError(e); },
  });
  return (
    <li className="flex items-center gap-2 px-3 py-2.5 text-[13px] transition-colors duration-150 hover:bg-muted/60">
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium">{s.name}</span>
          {s.mine && s.shared && <Badge className="shrink-0">{t('skill.shared')}</Badge>}
        </span>
        <span className="mt-0.5 block truncate text-muted-foreground">
          {[s.description, s.mine ? '' : fill(t(s.owner.active ? 'skill.by' : 'skill.byGone'), { name: s.owner.name })].filter(Boolean).join(' · ') || s.instruction}
        </span>
      </button>
      {run && (
        <Button size="sm" variant="ghost" aria-label={`${t('skill.run')}: ${s.name}`} onClick={() => run(pickedSkill(s))}>
          <Play size={13} /> <span className="hidden sm:inline">{t('skill.run')}</span>
        </Button>
      )}
      <DropdownMenu align="end" trigger={<IconButton size="sm" aria-label={fill(t('skill.actions'), { name: s.name })}><MoreHorizontal size={14} /></IconButton>}>
        <MenuItem icon={<Repeat size={13} />} onSelect={() => navigate(`/automations?new=1&skill=${s.id}`)}>{t('skill.automate')}</MenuItem>
        {(s.canEdit || s.canDelete) && <MenuSeparator />}
        {s.canEdit && <MenuItem icon={<Pencil size={13} />} onSelect={onOpen}>{t('skill.edit')}</MenuItem>}
        {s.canEdit && (
          <MenuItem icon={s.shared ? <Lock size={13} /> : <Globe size={13} />} disabled={share.isPending} onSelect={() => share.mutate(!s.shared)}>
            {t(s.shared ? 'skill.unshare' : 'skill.share')}
          </MenuItem>
        )}
        {s.canEdit && s.canDelete && <MenuSeparator />}
        {s.canDelete && <MenuItem icon={<Trash2 size={13} />} danger onSelect={() => setConfirm(true)}>{t('skill.delete')}</MenuItem>}
      </DropdownMenu>
      <ConfirmDialog
        open={confirm} onClose={() => setConfirm(false)} onConfirm={() => remove.mutate()} danger pending={remove.isPending}
        title={fill(t('skill.deleteTitle'), { name: s.name })} body={t(s.shared ? 'skill.deleteSharedBody' : 'skill.deleteBody')} confirmLabel={t('skill.delete')}
      />
    </li>
  );
}
