/** Preferences → Desktop app: what belongs to this computer, not the account.
 *  The shell keeps it (apps/desktop/src-tauri/src/background.rs). */
import { useEffect, useState } from 'react';
import { desktopCloseBehaviour, isTauri, setQuitOnClose, type CloseBehaviour } from '../../lib/desktop';
import { extendDict, useT } from '../../lib/i18n';
import { Card, Switch } from '../ui';

extendDict({
  en: {
    'desktopApp.title': 'Desktop app',
    'desktopApp.quitOnClose': 'Quit ordi when I close the window',
    'desktopApp.quitOnCloseHint': 'When this is off, ordi stays in the tray or menu bar and notifications, the timer and quick add keep working.',
    'desktopApp.noTray': 'This desktop has no tray, so closing the window always quits ordi.',
  },
  uk: {
    'desktopApp.title': 'Десктопний застосунок',
    'desktopApp.quitOnClose': 'Завершувати ordi, коли я закриваю вікно',
    'desktopApp.quitOnCloseHint': 'Коли вимкнено, ordi лишається в треї або рядку меню, а сповіщення, таймер і швидке додавання працюють далі.',
    'desktopApp.noTray': 'На цьому робочому столі немає трею, тому закриття вікна завжди завершує ordi.',
  },
});

export function DesktopCard() {
  const t = useT();
  const [behaviour, setBehaviour] = useState<CloseBehaviour | null>(null);
  useEffect(() => { void desktopCloseBehaviour().then(setBehaviour); }, []);
  // In a browser, and in an app older than this page.
  if (!isTauri || !behaviour) return null;
  const { canStay } = behaviour;

  return (
    <Card className="p-4">
      <div className="mb-3 text-sm font-medium">{t('desktopApp.title')}</div>
      <div className="flex items-center justify-between gap-3 text-sm">
        <span>{t('desktopApp.quitOnClose')}</span>
        <Switch
          checked={behaviour.quitOnClose || !canStay}
          disabled={!canStay}
          onChange={(quitOnClose) => { setBehaviour({ ...behaviour, quitOnClose }); setQuitOnClose(quitOnClose); }}
          label={t('desktopApp.quitOnClose')}
        />
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{t(canStay ? 'desktopApp.quitOnCloseHint' : 'desktopApp.noTray')}</p>
    </Card>
  );
}
