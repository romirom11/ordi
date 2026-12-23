/**
 * Settings → Workspace: solo mode, the workspace presented for one person.
 * Offered only while one person works here; a team is never switched for them.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api';
import { useT, extendDict } from '../../lib/i18n';
import { activeUsers, useUsersLookup } from '../../lib/queries';
import { useSolo } from '../../lib/solo';
import { Switch } from '../ui';
import { toast } from '../overlays';
import { RowList, SettingRow, SubHead } from './primitives';

extendDict({
  en: {
    'solo.title': 'Solo mode',
    'solo.label': 'I work alone',
    'solo.hintOff': 'Hides what only makes sense with other people: HR, Resourcing, roles, members, assignees and visibility. Nothing is deleted, and any module can be switched back on in Modules.',
    'solo.hintOn': 'HR, Resourcing, roles, members, assignees and visibility are hidden. They come back when you invite someone or turn this off. Assignees and members also show once you have an AI agent to give work to.',
    'solo.on': 'Solo mode is on',
    'solo.off': 'The team parts are back',
  },
  uk: {
    'solo.title': 'Соло-режим',
    'solo.label': 'Я працюю самостійно',
    'solo.hintOff': 'Ховає те, що має сенс лише з іншими людьми: HR, ресурси, ролі, учасників, виконавців і видимість. Нічого не видаляється, а будь-який модуль можна ввімкнути назад у «Модулях».',
    'solo.hintOn': 'HR, ресурси, ролі, учасники, виконавці й видимість приховані. Вони повернуться, коли ви когось запросите або вимкнете цей режим. Виконавці й учасники зʼявляться і тоді, коли у вас буде AI-агент, якому можна доручити роботу.',
    'solo.on': 'Соло-режим увімкнено',
    'solo.off': 'Командні розділи повернулися',
  },
});

export function SoloSection() {
  const t = useT();
  const qc = useQueryClient();
  const solo = useSolo();
  const usersQ = useUsersLookup();
  // Asked again here: someone may have joined since the lookup was cached.
  const invitesQ = useQuery({
    queryKey: ['invites'],
    queryFn: () => api.get<{ data: { id: string }[] }>('/users/invites'),
    retry: false,
  });

  const patch = useMutation({
    mutationFn: (soloMode: boolean) => api.patch('/settings/workspace', { soloMode }),
    onSuccess: (_r, on) => toast(t(on ? 'solo.on' : 'solo.off')),
    // The server says why: someone else is here, or invited.
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('settings.saveFailed')),
    onSettled: () => qc.invalidateQueries({ queryKey: ['workspace-settings'] }),
  });

  const people = activeUsers(usersQ.data).filter((u) => u.actorType !== 'agent').length;
  const invited = (invitesQ.data?.data.length ?? 0) > 0;
  if (!solo && (people !== 1 || invited)) return null;

  return (
    <section className="mb-6">
      <SubHead title={t('solo.title')} />
      <RowList className="px-4">
        <SettingRow label={t('solo.label')} hint={t(solo ? 'solo.hintOn' : 'solo.hintOff')}>
          <Switch checked={solo} disabled={patch.isPending} onChange={(v) => patch.mutate(v)} label={t('solo.label')} />
        </SettingRow>
      </RowList>
    </section>
  );
}
