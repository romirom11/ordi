/** On a project shown on its client's page: that it is, and the note the client reads there about it (PRD §11.8). */
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, Pencil } from 'lucide-react';
import { CLIENT_NOTE_MAX, companyPath, type ClientNoteView } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { Link } from '../../lib/router';
import { toast } from '../overlays';
import { Button, IconButton, Textarea, cn, fmtDate } from '../ui';
import '../crm/portalI18n';

export function ClientNote({ projectId }: { projectId: string }) {
  const t = useT();
  const qc = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const key = ['client-note', projectId];
  const { data } = useQuery({ queryKey: key, queryFn: () => api.get<ClientNoteView>(`/projects/${projectId}/client-note`) });
  const save = useMutation({
    mutationFn: (note: string) => api.put<ClientNoteView>(`/projects/${projectId}/client-note`, { note: note || null }),
    onSuccess: (now) => {
      qc.setQueryData(key, now);
      void qc.invalidateQueries({ queryKey: ['project-audit', projectId] });
      setDraft(null);
      toast(t(now.note ? 'clientNote.saved' : 'clientNote.removed'));
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('common.saveFailed')),
  });
  if (!data?.shown) return null;
  const { note } = data;
  return (
    <div className="space-y-1.5 text-[13px]" data-testid="client-note">
      <p className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
        <Eye size={13} className="text-faint" aria-hidden /> {t('clientNote.shown')}
        {data.settingsOf && <Link to={`${companyPath(data.settingsOf)}?portal=settings`} className="text-faint hover:text-foreground hover:underline">{t('clientNote.settings')}</Link>}
        {data.canWrite && !note && draft === null && <button type="button" onClick={() => setDraft('')} className="text-faint hover:text-foreground hover:underline">{t('clientNote.add')}</button>}
      </p>
      {draft !== null ? (
        <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); save.mutate(draft.trim()); }}>
          <label className="block">
            <span className="mb-1 block text-xs text-muted-foreground"><span className="font-medium">{t('clientNote.label')}.</span> {t('clientNote.hint')}</span>
            <Textarea autoFocus rows={3} maxLength={CLIENT_NOTE_MAX} value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={t('clientNote.ph')} />
          </label>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={save.isPending || draft.trim() === (note?.text ?? '')}>{t('common.save')}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>{t('common.cancel')}</Button>
          </div>
        </form>
      ) : note && (
        <div className="flex items-start gap-1.5 border-l-2 border-border pl-3">
          <div className="min-w-0 flex-1">
            <p className={cn('whitespace-pre-line break-words', !data.noteShown && 'text-muted-foreground')}>{note.text} <span className="text-faint">{fmtDate(note.at)}</span></p>
            {!data.noteShown && <p className="mt-0.5 text-xs text-warning">{t('clientNote.notShown')}</p>}
          </div>
          {data.canWrite && <IconButton size="sm" aria-label={t('clientNote.label')} onClick={() => setDraft(note.text)}><Pencil size={13} /></IconButton>}
        </div>
      )}
    </div>
  );
}
