/**
 * What a person reads before an update: the release notes of every version
 * they would gain, then the step that installs it. The desktop app restarts
 * itself, so it asks first. A server cannot replace its own container, so
 * whoever runs it gets the commands.
 *
 * The notes come from GitHub, from the CHANGELOG at the new version's tag:
 * this bundle was built before that version existed.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Copy, TriangleAlert } from 'lucide-react';
import { Dialog, DialogBody, DialogFooter, toast } from './overlays';
import { Button, IconButton, Skeleton } from './ui';
import { ReleaseNotes } from './ReleaseNotes';
import { installDesktopUpdate, openExternal } from '../lib/desktop';
import { breakingVersions, markSeen, parseChangelog, releasesBetween, type ChangelogRelease } from '../lib/changelog';
import { extendDict, useT } from '../lib/i18n';
import type { ServerUpdate } from '../lib/queries';
import { APP_VERSION } from '../lib/version';

extendDict({
  en: {
    'update.appTitle': 'Update the app to {version}',
    'update.appHint': 'ordi will close and open again on the new version.',
    'update.later': 'Later',
    'update.restart': 'Restart and update',
    'update.restarting': 'Updating…',
    'update.failed': 'Could not update. Try again.',
    'update.serverTitle': 'ordi {version} is available',
    'update.serverNow': 'Your server runs {version}. To update it, run this in the folder with its compose file:',
    'update.serverHint': 'If that file is docker-compose.prod.yml, add -f docker-compose.prod.yml after each "docker compose". On Dokploy, press Redeploy instead. If ORDI_VERSION pins a version, change it first.',
    'update.guide': 'Update guide',
    'update.copy': 'Copy the command',
    'update.copied': 'Command copied',
    'update.copyFailed': 'Could not copy. Select the command and copy it by hand.',
    'update.breaking': 'Read "Before you upgrade" first: {versions}',
    'update.notesFailed': 'Could not load the list of changes.',
    'update.openNotes': 'Read it on GitHub',
  },
  uk: {
    'update.appTitle': 'Оновити застосунок до {version}',
    'update.appHint': 'ordi закриється й відкриється знову вже на новій версії.',
    'update.later': 'Пізніше',
    'update.restart': 'Перезапустити й оновити',
    'update.restarting': 'Оновлюю…',
    'update.failed': 'Не вдалося оновити. Спробуйте ще раз.',
    'update.serverTitle': 'Доступна ordi {version}',
    'update.serverNow': 'Сервер працює на {version}. Щоб оновити його, виконайте в папці з compose-файлом:',
    'update.serverHint': 'Якщо це файл docker-compose.prod.yml, додайте -f docker-compose.prod.yml після кожного "docker compose". У Dokploy натомість натисніть Redeploy. Якщо версію закріплено в ORDI_VERSION, спершу змініть її.',
    'update.guide': 'Інструкція з оновлення',
    'update.copy': 'Скопіювати команду',
    'update.copied': 'Команду скопійовано',
    'update.copyFailed': 'Не вдалося скопіювати. Виділіть команду й скопіюйте вручну.',
    'update.breaking': 'Спершу прочитайте «Перед оновленням»: {versions}',
    'update.notesFailed': 'Не вдалося завантажити список змін.',
    'update.openNotes': 'Прочитати на GitHub',
  },
});

export const UPDATE_DOCS_URL = 'https://github.com/romirom11/ordi/blob/master/docs/deployment.md#updating';
const UPDATE_COMMAND = 'docker compose pull && docker compose up -d';
const REPO = 'romirom11/ordi';

/** The notes of every version after `from`, up to and including `to`. */
function useNotes(repo: string, from: string, to: string, enabled: boolean) {
  return useQuery({
    queryKey: ['release-notes', repo, from, to],
    queryFn: async () => {
      const res = await fetch(`https://raw.githubusercontent.com/${repo}/v${to}/CHANGELOG.md`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`release notes: ${res.status}`);
      // A server can be many versions behind: show all of them.
      return releasesBetween(parseChangelog(await res.text()), from, to, 100);
    },
    enabled,
    staleTime: Infinity,
    retry: 1,
  });
}

function Notes({ releases, failed, url }: { releases: ChangelogRelease[] | undefined; failed: boolean; url: string }) {
  const t = useT();
  if (failed || releases?.length === 0) {
    return (
      <p className="text-[13px] text-muted-foreground">
        {t('update.notesFailed')}{' '}
        <button type="button" onClick={() => openExternal(url)} className="font-medium text-primary hover:underline">{t('update.openNotes')}</button>
      </p>
    );
  }
  if (!releases) return <div className="space-y-2"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-4/5" /></div>;
  const breaking = breakingVersions(releases);
  return (
    <>
      {breaking.length > 0 && (
        <p className="flex items-start gap-2 text-[13px] font-medium text-warning">
          <TriangleAlert size={15} className="mt-0.5 shrink-0" />
          {t('update.breaking').replace('{versions}', breaking.map((v) => `v${v}`).join(', '))}
        </p>
      )}
      {/* Its own scroll, so the step that updates stays in view. */}
      <div tabIndex={0} className="max-h-[42vh] space-y-4 overflow-y-auto"><ReleaseNotes releases={releases} /></div>
    </>
  );
}

const releasePage = (repo: string, version: string) => `https://github.com/${repo}/releases/tag/v${version}`;

/** The desktop app has downloaded `version`: read what changed, then restart into it. */
export function AppUpdateDialog({ version, open, onClose }: { version: string; open: boolean; onClose: () => void }) {
  const t = useT();
  const notes = useNotes(REPO, APP_VERSION, version, open);
  const [phase, setPhase] = useState<'idle' | 'installing' | 'failed'>('idle');

  const install = async () => {
    setPhase('installing');
    // Read here, so "What's new" does not repeat it after the restart.
    if (notes.data?.length) { try { markSeen(version, window.localStorage); } catch { /* storage off */ } }
    if (!await installDesktopUpdate()) setPhase('failed');
  };

  return (
    <Dialog open={open} onClose={onClose} title={t('update.appTitle').replace('{version}', `v${version}`)} width={600}>
      <DialogBody space="loose">
        <Notes releases={notes.data} failed={notes.isError} url={releasePage(REPO, version)} />
        <DialogFooter start={phase === 'failed'
          ? <span role="alert" className="text-[12px] text-destructive">{t('update.failed')}</span>
          : <span className="text-[12px] text-muted-foreground">{t('update.appHint')}</span>}
        >
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>{t('update.later')}</Button>
          <Button type="button" size="sm" disabled={phase === 'installing'} onClick={() => void install()}>
            {t(phase === 'installing' ? 'update.restarting' : 'update.restart')}
          </Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}

/** A newer release than the server runs: what it brings and how to install it. */
export function ServerUpdateDialog({ update, open, onClose }: { update: ServerUpdate; open: boolean; onClose: () => void }) {
  const t = useT();
  const notes = useNotes(update.repo, update.current, update.latest, open);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(UPDATE_COMMAND);
      toast(t('update.copied'));
    } catch {
      toast.error(t('update.copyFailed'));
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title={t('update.serverTitle').replace('{version}', `v${update.latest}`)} width={600}>
      <DialogBody space="loose">
        <Notes releases={notes.data} failed={notes.isError} url={releasePage(update.repo, update.latest)} />
        <div className="space-y-2 text-[13px] text-muted-foreground">
          <p>{t('update.serverNow').replace('{version}', `v${update.current}`)}</p>
          <div className="flex items-center gap-2 rounded-md bg-muted py-1 pl-3 pr-1">
            <code className="min-w-0 flex-1 select-text overflow-x-auto whitespace-nowrap font-mono text-[12px] text-foreground">{UPDATE_COMMAND}</code>
            <IconButton type="button" size="sm" aria-label={t('update.copy')} title={t('update.copy')} onClick={() => void copy()}><Copy size={13} /></IconButton>
          </div>
          <p className="text-[12px]">{t('update.serverHint')}</p>
        </div>
        <DialogFooter start={<button type="button" onClick={() => openExternal(UPDATE_DOCS_URL)} className="text-[13px] font-medium text-primary hover:underline">{t('update.guide')}</button>}>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>{t('common.close')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
