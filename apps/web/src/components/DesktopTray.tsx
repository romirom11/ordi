/**
 * The desktop tray menu's half in the web layer. The menu itself is native
 * (apps/desktop/src-tauri/src/tray.rs); this reports what it cannot know – the
 * language, what the person may use, their inbox count and the running timer –
 * and acts on the commands only the tray sends. New task and Settings arrive on
 * the same `ordi://menu` event and are handled in Shell with the menu bar's.
 */
import { useEffect, useRef } from 'react';
import { useCan } from '../lib/auth';
import { isTauri, onDesktopMenu, setTrayState, showDesktopWindow } from '../lib/desktop';
import { guessLocale, useLocale } from '../lib/i18n';
import { useInboxCount } from '../lib/inbox';
import { useAssistantStatus } from '../lib/queries';
import { useNavigate } from '../lib/router';
import { useActiveTimer, useStopTimer } from '../lib/timer';
import { useAssistant } from './assistant/AssistantContext';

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
  return null;
}
