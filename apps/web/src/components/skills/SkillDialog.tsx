/**
 * A skill written, read or changed (plan 2026-12-24-003, R23). Opened from a
 * chat it asks the assistant for a draft first: a turn with no tools that
 * saves nothing. The person can write it by hand instead at any moment, and
 * only Save saves it.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { SKILL_DESCRIPTION_MAX, SKILL_INSTRUCTION_MAX, SKILL_NAME_MAX, type SkillDraftView, type SkillView } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { useAssistantStatus, useSkillDraft } from '../../lib/queries';
import { Button, Input, Spinner, Switch, Textarea } from '../ui';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { Field } from '../settings/primitives';
import { fill } from './i18n';

interface Fields { name: string; description: string; instruction: string; shared: boolean }

const EMPTY: Fields = { name: '', description: '', instruction: '', shared: false };

export function SkillDialog({ open, onClose, ...rest }: {
  open: boolean; onClose: () => void;
  /** The skill to change, or to read when it is somebody else's; none writes a new one. */
  skill?: SkillView | null;
  /** The conversation to draft a new one from. */
  conversationId?: string | null;
}) {
  const t = useT();
  // What it was about stays on screen while it closes.
  const shown = useRef(rest);
  if (open) shown.current = rest;
  const { skill, conversationId } = shown.current;
  const title = skill ? (skill.canEdit ? t('skill.editTitle') : skill.name) : t(conversationId ? 'skill.fromChat' : 'skill.newTitle');
  return (
    <Dialog open={open} onClose={onClose} title={title} width={560}>
      {skill && !skill.canEdit ? <SkillText skill={skill} /> : conversationId && !skill
        ? <DraftedSkill conversationId={conversationId} onDone={onClose} />
        : <SkillForm key={skill ? `${skill.id}:${skill.version}` : 'new'} skill={skill ?? null} start={skill ?? EMPTY} onDone={onClose} />}
    </Dialog>
  );
}

/** Somebody else's: what it tells the assistant to do, to read before running it. */
function SkillText({ skill }: { skill: SkillView }) {
  const t = useT();
  return (
    <DialogBody scroll>
      <p className="text-xs text-muted-foreground">{fill(t(skill.owner.active ? 'skill.by' : 'skill.byGone'), { name: skill.owner.name })}</p>
      {skill.description && <p className="text-[13px]">{skill.description}</p>}
      <p className="whitespace-pre-wrap break-words rounded-md border border-border bg-surface px-3 py-2 text-[13px]">{skill.instruction}</p>
    </DialogBody>
  );
}

function DraftedSkill({ conversationId, onDone }: { conversationId: string; onDone: () => void }) {
  const t = useT();
  const refusal = useAssistantStatus().data?.refusal ?? null;
  const [draftId, setDraftId] = useState<string | null>(null);
  const [byHand, setByHand] = useState(false);
  const draft = useSkillDraft(byHand ? null : draftId).data;
  /** The draft still being written, stopped when nobody waits for it any more. */
  const pending = useRef<string | null>(null);
  const gone = useRef(false);
  const stop = (id: string) => { void api.post(`/skills/drafts/${id}/stop`, {}).catch(() => {}); };
  const ask = useMutation({
    mutationFn: () => api.post<SkillDraftView>('/skills/drafts', { conversationId }),
    onSuccess: (d) => { if (gone.current) stop(d.id); else setDraftId(d.id); },
  });
  const start = ask.mutate;
  useEffect(() => {
    gone.current = false;
    const id = setTimeout(() => start(), 0);
    return () => {
      clearTimeout(id);
      gone.current = true;
      if (pending.current) stop(pending.current);
    };
  }, [start]);
  const working = !byHand && !ask.isError && (!draft || draft.status === 'working' || draft.status === 'waiting');
  pending.current = working ? draftId : null;

  if (working) {
    return (
      <DialogBody>
        <p role="status" className="flex items-start gap-2 py-4 text-[13px] text-muted-foreground">
          <Spinner className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {t(draft?.status === 'waiting' ? 'skill.draftWaiting' : 'skill.drafting')}
        </p>
        <DialogFooter>
          <Button
            type="button" size="sm" variant="ghost"
            onClick={() => { if (draftId) stop(draftId); else gone.current = true; setByHand(true); }}
          >
            {t('skill.byHand')}
          </Button>
        </DialogFooter>
      </DialogBody>
    );
  }
  const why = byHand ? null
    : ask.isError ? (refusal?.message ?? (ask.error instanceof ApiError ? ask.error.message : t('skill.actionFailed')))
      : draft?.status === 'ready' ? null : draft?.error ?? '';
  return (
    <SkillForm
      skill={null}
      start={draft?.draft && !byHand ? { ...draft.draft, shared: false } : EMPTY}
      onDone={onDone}
      note={why !== null ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-xs">
          <span role="alert" className="min-w-0 flex-1">{fill(t('skill.draftFailed'), { why })}</span>
          {!refusal && <Button type="button" size="xs" variant="ghost" onClick={() => { setDraftId(null); ask.mutate(); }}>{t('skill.draftAgain')}</Button>}
        </div>
      ) : draft?.draft && !byHand ? <p role="status" className="text-xs text-muted-foreground">{t('skill.drafted')}</p> : undefined}
    />
  );
}

function SkillForm({ skill, start, note, onDone }: {
  skill: SkillView | null; start: Fields; note?: React.ReactNode; onDone: () => void;
}) {
  const t = useT();
  const qc = useQueryClient();
  const [f, setF] = useState<Fields>({ name: start.name, description: start.description, instruction: start.instruction, shared: start.shared });
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof Fields>(k: K, v: Fields[K]) => setF((was) => ({ ...was, [k]: v }));
  const refresh = () => qc.invalidateQueries({ queryKey: ['assistant', 'skills'] });
  const save = useMutation({
    mutationFn: () => (skill
      ? api.patch<SkillView>(`/skills/${skill.id}`, { ...f, version: skill.version })
      : api.post<SkillView>('/skills', f)),
    onSuccess: () => { toast(t('skill.saved')); void refresh(); onDone(); },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409) { toast.error(t('skill.changed')); void refresh(); return; }
      const taken = e instanceof ApiError && (e.details as { name?: string } | undefined)?.name === 'taken';
      setError(taken ? t('skill.nameTaken') : e instanceof ApiError ? e.message : t('skill.actionFailed'));
    },
  });
  const submit = (e: FormEvent) => { e.preventDefault(); setError(null); save.mutate(); };
  return (
    <DialogBody onSubmit={submit} scroll>
      {note}
      <Field label={t('skill.name')}>
        <Input value={f.name} onChange={(e) => set('name', e.target.value)} placeholder={t('skill.namePlaceholder')} required maxLength={SKILL_NAME_MAX} autoFocus />
        <span className="mt-1 block text-xs text-faint">{t('skill.nameHint')}</span>
      </Field>
      <Field label={t('skill.description')}>
        <Input value={f.description} onChange={(e) => set('description', e.target.value)} placeholder={t('skill.descriptionPlaceholder')} maxLength={SKILL_DESCRIPTION_MAX} />
      </Field>
      <Field label={t('skill.instruction')}>
        <Textarea value={f.instruction} onChange={(e) => set('instruction', e.target.value)} placeholder={t('skill.instructionPlaceholder')} rows={9} required maxLength={SKILL_INSTRUCTION_MAX} />
      </Field>
      <div className="flex items-start gap-2.5 text-[13px]">
        <span className="mt-0.5 flex"><Switch checked={f.shared} onChange={(v) => set('shared', v)} label={t('skill.share')} /></span>
        <div className="min-w-0">
          <div>{t('skill.share')}</div>
          <p className="mt-0.5 text-xs text-faint">{t('skill.shareHint')}</p>
        </div>
      </div>
      {error && <p className="text-[13px] text-destructive" role="alert">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>{t('skill.cancel')}</Button>
        <Button type="submit" variant="primary" size="sm" disabled={save.isPending || !f.name.trim() || !f.instruction.trim()}>{t('skill.save')}</Button>
      </DialogFooter>
    </DialogBody>
  );
}
