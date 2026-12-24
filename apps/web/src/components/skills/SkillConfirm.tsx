/**
 * Before a skill runs in a version its person has not read (plan
 * 2026-12-24-003, R23): somebody else's, the first time and once it changed,
 * or their own that a connected app wrote. What it says and whose it is, with
 * Run and Cancel. It works with the access of whoever runs it, so they read it
 * first. The same text in a dialog over the composer, and on the assistant's
 * answer when the skill was asked for in words.
 */
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { SkillRefusal, SkillView } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { Button } from '../ui';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { fill } from './i18n';

/** Why ordi did not run a skill, when that is what an error says. */
export function skillRefusal(e: unknown): SkillRefusal | null {
  const reason = e instanceof ApiError ? (e.details as { reason?: string } | null | undefined)?.reason : null;
  return reason === 'skill_changed' || reason === 'skill_unconfirmed' ? reason : null;
}

/** The refusal in the person's language, or null when the error is another one. */
export function skillRefusalText(t: (k: string) => string, e: unknown, name: string): string | null {
  const why = skillRefusal(e);
  return why && fill(t(why === 'skill_changed' ? 'skill.refused.changed' : 'skill.refused.unconfirmed'), { name });
}

function Body({ skill, onRun, onCancel }: {
  skill: SkillView;
  /** They agreed to this version: run it. */
  onRun: () => void; onCancel: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const agree = useMutation({
    mutationFn: () => api.post(`/skills/${skill.id}/confirm`, { version: skill.version }),
    onSuccess: onRun,
    // Changed while they read it: the list brings the new text, to be read in its turn.
    onError: (e) => toast.error(skillRefusalText(t, e, skill.name) ?? (e instanceof ApiError ? e.message : t('skill.actionFailed'))),
    onSettled: () => qc.invalidateQueries({ queryKey: ['assistant', 'skills'] }),
  });
  return (
    <>
      <p className="text-xs text-muted-foreground">{skill.mine ? t('skill.confirm.own') : fill(t(skill.owner.active ? 'skill.by' : 'skill.byGone'), { name: skill.owner.name })}</p>
      <p className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-surface px-3 py-2 text-[13px]" tabIndex={0}>{skill.instruction}</p>
      <p className="text-xs text-muted-foreground">{t(skill.mine ? 'skill.confirm.whyOwn' : 'skill.confirm.why')}</p>
      <DialogFooter>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>{t('skill.cancel')}</Button>
        <Button type="button" size="sm" variant="primary" onClick={() => agree.mutate()} disabled={agree.isPending}>{t('skill.confirm.run')}</Button>
      </DialogFooter>
    </>
  );
}

export function SkillConfirmDialog({ skill, onRun, onClose }: { skill: SkillView | null; onRun: () => void; onClose: () => void }) {
  const t = useT();
  // What it was about stays on screen while it closes.
  const shown = useRef(skill);
  if (skill) shown.current = skill;
  return (
    <Dialog open={!!skill} onClose={onClose} title={fill(t('skill.confirm.title'), { name: shown.current?.name ?? '' })} width={480}>
      {shown.current && <DialogBody><Body skill={shown.current} onRun={onRun} onCancel={onClose} /></DialogBody>}
    </Dialog>
  );
}

/** The same on an answer that found the skill by name; Cancel puts it away. */
export function SkillConfirmCard({ skill, onRun }: { skill: SkillView; onRun: () => void }) {
  const t = useT();
  const [away, setAway] = useState(false);
  if (away) return null;
  return (
    <section aria-label={fill(t('skill.confirm.title'), { name: skill.name })} className="mt-2 space-y-2 rounded-md border border-border bg-card p-3">
      <h3 className="text-[13px] font-semibold">{fill(t('skill.confirm.title'), { name: skill.name })}</h3>
      <Body skill={skill} onRun={onRun} onCancel={() => setAway(true)} />
    </section>
  );
}
