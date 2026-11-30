/**
 * Settings → Content: the rubric balance's drift threshold (plan
 * 2026-11-30-001, R17). A rubric whose share of a brand's publications in a
 * period differs from its target by more than this many percentage points
 * is marked drifting. Kept in the workspace settings, 10 unless set.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CONTENT_RUBRIC_DRIFT_PP_DEFAULT } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT } from '../../lib/i18n';
import { Button, Input } from '../ui';
import { toast } from '../overlays';
import { SettingRow, SubHead } from './primitives';
import '../content/ideasI18n';

export function ContentBalanceSetting() {
  const t = useT();
  const qc = useQueryClient();
  const ws = useQuery({ queryKey: ['workspace-settings'], queryFn: () => api.get<{ contentRubricDriftPp?: number }>('/settings/workspace') });
  const stored = ws.data?.contentRubricDriftPp ?? CONTENT_RUBRIC_DRIFT_PP_DEFAULT;
  const [value, setValue] = useState(String(stored));
  useEffect(() => { setValue(String(stored)); }, [stored]);
  const n = Number(value);
  const valid = Number.isInteger(n) && n >= 1 && n <= 100;
  const save = useMutation({
    mutationFn: () => api.patch('/settings/workspace', { contentRubricDriftPp: n }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workspace-settings'] });
      qc.invalidateQueries({ queryKey: ['content-rubric-balance'] });
      toast(t('common.saved'));
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('settings.saveFailed')),
  });
  return (
    <div className="mb-8">
      <SubHead title={t('settings.contentBalance')} desc={t('settings.contentBalanceDesc')} />
      <form onSubmit={(e) => { e.preventDefault(); if (valid && n !== stored) save.mutate(); }}>
        <SettingRow label={t('settings.driftLabel')} hint={t('settings.driftHint')}>
          <Input
            type="number" min={1} max={100} step={1} value={value} onChange={(e) => setValue(e.target.value)}
            className="w-20" aria-label={t('settings.driftLabel')} data-testid="content-drift-threshold"
          />
          <Button type="submit" size="sm" variant="primary" disabled={!valid || n === stored || save.isPending}>{t('common.save')}</Button>
        </SettingRow>
      </form>
    </div>
  );
}
