/**
 * The desktop tray menu's half in the web layer. The menu itself is native
 * (apps/desktop/src-tauri/src/tray.rs); this reports what it cannot know – the
 * language, what the person may use, their inbox count and the running timer –
 * and acts on the commands only the tray sends. New task and Settings arrive on
 * the same `ordi://menu` event and are handled in Shell with the menu bar's.
 */
import { useEffect, useRef, useState } from 'react';
import { useCan } from '../lib/auth';
import { answerFirstClose, isMacDesktop, isTauri, onDesktopMenu, setTrayState, showDesktopWindow } from '../lib/desktop';
import { extendDict, guessLocale, useLocale, useT } from '../lib/i18n';
import { useInboxCount } from '../lib/inbox';
import { useAssistantStatus } from '../lib/queries';
import { useNavigate } from '../lib/router';
import { useActiveTimer, useStopTimer } from '../lib/timer';
import { useAssistant } from './assistant/AssistantContext';
import { Dialog, DialogBody, DialogFooter } from './overlays';
import { Button } from './ui';

extendDict({
  en: {
    'firstClose.titleMac': 'ordi stays in the menu bar',
    'firstClose.title': 'ordi stays in the tray',
    'firstClose.body': 'Closing the window keeps ordi running, so notifications, the timer and quick add still work. Click its icon to come back.',
    'firstClose.quitMac': 'To quit, press ⌘Q or choose Quit ordi in the icon’s menu.',
    'firstClose.quit': 'To quit, choose Quit ordi in the icon’s menu.',
    'firstClose.ok': 'Got it',
    'firstClose.quitInstead': 'Quit when I close the window',
  },
  uk: {
    'firstClose.titleMac': 'ordi лишається в рядку меню',
    'firstClose.title': 'ordi лишається в треї',
    'firstClose.body': 'Після закриття вікна ordi працює далі: сповіщення, таймер і швидке додавання лишаються з вами. Щоб повернутися, натисніть його іконку.',
    'firstClose.quitMac': 'Щоб вийти, натисніть ⌘Q або виберіть «Завершити ordi» в меню іконки.',
    'firstClose.quit': 'Щоб вийти, виберіть «Завершити ordi» в меню іконки.',
    'firstClose.ok': 'Зрозуміло',
    'firstClose.quitInstead': 'Завершувати, коли закриваю вікно',
  },
});

export function DesktopTray() {
  return isTauri ? <TrayBridge /> : null;
}

function TrayBridge() {
  const can = useCan();
  const locale = useLocale();
  const navigate = useNavigate();
  const assistant = useAssistant();
  const canAsk = can('assistant.use');
  const assistantOn = useAssistantStatus(canAsk).data?.enabled === true;
  // The menu is read while the window is hidden, so both keep polling there:
  // not every change, a timer started in a browser for one, sends a live event.
  const inbox = useInboxCount(true, true).data?.total ?? 0;
  const canTrack = can('time.track');
  const timerQ = useActiveTimer(canTrack, true);
  const timer = canTrack ? timerQ.data ?? null : null;
  const stopTimer = useStopTimer();
  const [firstClose, setFirstClose] = useState(false);

  const timerStartedAt = timer
    ? Math.round(timerQ.dataUpdatedAt - (Number(timer.elapsedSeconds) || 0) * 1000)
    : null;
  useEffect(() => {
    setTrayState({ locale, signedIn: true, assistant: canAsk && assistantOn, inbox, timerStartedAt });
  }, [locale, canAsk, assistantOn, inbox, timerStartedAt]);
  // Signed out (or the session ended): offer nothing that needs an account.
  useEffect(() => () => setTrayState({ locale: guessLocale(), signedIn: false }), []);

  const run = (command: string) => {
    if (command === 'inbox') navigate('/inbox');
    else if (command === 'first-close') setFirstClose(true);
    else if (command === 'window-hidden') setFirstClose(false);
    else if (command === 'my-tasks') navigate('/my-tasks');
    else if (command === 'assistant') { if (!assistant?.isOpen) assistant?.open(); }
    else if (command === 'stop-timer' && timer && !stopTimer.isPending) {
      // Stopping needs no window. The error toast does.
      stopTimer.mutate(timer, { onError: showDesktopWindow });
    }
  };
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => onDesktopMenu((command) => latest.current(command)), []);

  const answer = (choice: 'stay' | 'quit') => { setFirstClose(false); answerFirstClose(choice); };
  return <FirstCloseDialog open={firstClose} onAnswer={answer} />;
}

/** Said once, on the first close. Dismissing it is a "got it": the person was closing the window. */
function FirstCloseDialog({ open, onAnswer }: { open: boolean; onAnswer: (choice: 'stay' | 'quit') => void }) {
  const t = useT();
  return (
    // Focus starts on the close button: Enter must not be the answer that quits.
    <Dialog open={open} onClose={() => onAnswer('stay')} title={t(isMacDesktop ? 'firstClose.titleMac' : 'firstClose.title')} width={440} initialFocus="close">
      <DialogBody>
        <p className="text-[13px] text-muted-foreground">{t('firstClose.body')}</p>
        <p className="text-[13px] text-muted-foreground">{t(isMacDesktop ? 'firstClose.quitMac' : 'firstClose.quit')}</p>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={() => onAnswer('quit')}>{t('firstClose.quitInstead')}</Button>
          <Button type="button" size="sm" onClick={() => onAnswer('stay')}>{t('firstClose.ok')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
