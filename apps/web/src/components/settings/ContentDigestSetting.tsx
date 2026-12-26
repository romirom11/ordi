/**
 * Settings → Content: the hour the tomorrow digest goes out (plan
 * 2026-11-30-001, R23), in the workspace's time zone. Kept in the workspace
 * settings, 17:00 unless set.
 */
import { useEffect, useState } from 'react';
import { Link } from '../../lib/router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CONTENT_DIGEST_HOUR_DEFAULT } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { formatHour } from '../../lib/dates';
import { useT } from '../../lib/i18n';
import { Button, Select } from '../ui';
import { toast } from '../overlays';
import { SettingRow, SubHead } from './primitives';
import { fill } from '../content/i18n';
import '../content/digestI18n';

const HOURS = Array.from({ length: 24 }, (_, h) => h);

export function ContentDigestSetting() {
  const t = useT();
  const qc = useQueryClient();
  const ws = useQuery({ queryKey: ['workspace-settings'], queryFn: () => api.get<{ contentDigestHour?: number; timezone?: string }>('/settings/workspace') });
  const stored = ws.data?.contentDigestHour ?? CONTENT_DIGEST_HOUR_DEFAULT;
  const [value, setValue] = useState(stored);
  useEffect(() => { setValue(stored); }, [stored]);
  const save = useMutation({
    mutationFn: () => api.patch('/settings/workspace', { contentDigestHour: value }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workspace-settings'] });
      toast(t('common.saved'));
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : t('settings.saveFailed')),
  });
  return (
    <div className="mb-8">
      <SubHead title={t('settings.contentDigest')} desc={t('settings.contentDigestDesc')} />
      <form onSubmit={(e) => { e.preventDefault(); if (value !== stored) save.mutate(); }}>
        <SettingRow
          label={t('settings.digestHourLabel')}
          hint={(
            <>
              {fill(t('settings.digestHourHint'), { zone: ws.data?.timezone ?? 'Europe/Kyiv' })}{' '}
              {/* The zone is a workspace setting: say where it is set. */}
              <Link to="/settings/workspace" className="text-primary hover:underline">{t('settings.digestZoneLink')}</Link>
            </>
          )}
        >
          <Select
            value={String(value)} onChange={(e) => setValue(Number(e.target.value))}
            className="w-28" aria-label={t('settings.digestHourLabel')} data-testid="content-digest-hour"
          >
            {HOURS.map((h) => <option key={h} value={h}>{formatHour(h)}</option>)}
          </Select>
          <Button type="submit" size="sm" variant="primary" disabled={value === stored || save.isPending}>{t('common.save')}</Button>
        </SettingRow>
      </form>
    </div>
  );
}
