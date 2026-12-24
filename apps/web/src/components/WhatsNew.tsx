/**
 * After an update, one quiet row in the sidebar footer: "What's new in vX", an
 * ordinary row of the menu with a dot on its icon.
 * It opens the CHANGELOG sections of every version since the one this person
 * last saw on this device, and goes away once opened or dismissed.
 *
 * The web app updates on its own (UpdateIndicator turns the next page change
 * into a reload), so web users never see an update prompt and learn what
 * changed here. Desktop users read the same notes before they update
 * (UpdateDialogs), which counts as seen.
 */
import { useEffect, useState } from 'react';
import { Gift, X } from 'lucide-react';
import { Dialog, DialogBody } from './overlays';
import { RailTip } from './rail';
import { ReleaseNotes } from './ReleaseNotes';
import { extendDict, useT } from '../lib/i18n';
import { markSeen, parseChangelog, releasesBetween, unseenSince, type ChangelogRelease } from '../lib/changelog';
import { APP_VERSION } from '../lib/version';

extendDict({
  en: {
    'whatsNew.row': "What's new in {version}",
    'whatsNew.title': "What's new",
    'whatsNew.dismiss': 'Dismiss',
  },
  uk: {
    'whatsNew.row': 'Що нового у {version}',
    'whatsNew.title': 'Що нового',
    'whatsNew.dismiss': 'Приховати',
  },
});

function store(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

export function WhatsNew() {
  const t = useT();
  const [releases, setReleases] = useState<ChangelogRelease[]>([]);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const s = store();
    const since = s ? unseenSince(APP_VERSION, s) : null;
    if (!since) return;
    let cancelled = false;
    // The notes are a separate chunk, fetched only when there is news.
    void import('virtual:changelog').then(({ default: markdown }) => {
      if (cancelled) return;
      const unseen = releasesBetween(parseChangelog(markdown), since, APP_VERSION);
      // Nothing written for these versions: nothing to announce.
      if (unseen.length) setReleases(unseen);
      else markSeen(APP_VERSION, s!);
    }).catch(() => { /* a stale chunk after a deploy: try again next load */ });
    return () => { cancelled = true; };
  }, []);

  const dismiss = () => {
    const s = store();
    if (s) markSeen(APP_VERSION, s);
    setReleases([]);
  };

  if (!releases.length) return null;

  return (
    <>
      <RailTip label={t('whatsNew.row').replace('{version}', `v${APP_VERSION}`)}>
      <div className="nav-row group/new anim-fade-in flex w-full items-center gap-2.5 rounded-md px-2 py-[5px] pr-1 text-[13px] text-muted-foreground transition-colors duration-150 hover:bg-muted/60 hover:text-foreground">
        <button type="button" onClick={() => setOpen(true)} className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="relative shrink-0 text-faint transition-colors group-hover/new:text-muted-foreground">
            <Gift size={16} />
            <span aria-hidden className="absolute -right-1 -top-1 h-1.5 w-1.5 rounded-full bg-[hsl(var(--primary-text))]" />
          </span>
          <span className="nav-label flex-1 truncate text-left">{t('whatsNew.row').replace('{version}', `v${APP_VERSION}`)}</span>
        </button>
        <button
          type="button"
          aria-label={t('whatsNew.dismiss')}
          onClick={dismiss}
          className="nav-extra grid h-5 w-5 shrink-0 place-items-center rounded opacity-0 transition-opacity hover:bg-black/10 focus-visible:opacity-100 group-hover/new:opacity-100 dark:hover:bg-white/10"
        >
          <X size={13} />
        </button>
      </div>
      </RailTip>
      <Dialog open={open} onClose={() => { setOpen(false); dismiss(); }} title={t('whatsNew.title')} width={600}>
        <DialogBody space="loose" scroll>
          <ReleaseNotes releases={releases} />
        </DialogBody>
      </Dialog>
    </>
  );
}
