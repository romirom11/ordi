/**
 * Dictation as the composer shows it (plan 2026-12-24-006, U1, R1-R4): the
 * microphone beside the text, and a strip above it that says where the sound
 * goes, that it listens, and what went wrong.
 */
import { useEffect, useRef, useState } from 'react';
import { Mic, Square, X } from 'lucide-react';
import { DICTATION_MAX_SECONDS } from '@ordi/shared';
import { extendDict, useT } from '../../lib/i18n';
import { isMacDesktop, isTauri } from '../../lib/desktop';
import { focusIsLost } from '../../lib/overlayA11y';
import { Button, IconButton, Spinner, cn } from '../ui';
import { clock } from './dictation';
import type { Dictation } from './useDictation';

extendDict({
  en: {
    'dictation.start': 'Dictate',
    'dictation.stop': 'Stop',
    'dictation.stopLabel': 'Stop and add the text',
    'dictation.cancel': 'Cancel',
    'dictation.cancelLabel': 'Cancel the dictation',
    'dictation.asking': 'Allow the microphone…',
    'dictation.listening': 'Listening…',
    'dictation.transcribing': 'Turning it into text…',
    'dictation.landed': 'The text is in the message',
    'dictation.elsewhere': 'The text will go to the conversation you started it in.',
    'dictation.lang.uk': 'Укр',
    'dictation.lang.en': 'Eng',
    'dictation.langLabel.uk': 'Dictating in Ukrainian. Switch to English',
    'dictation.langLabel.en': 'Dictating in English. Switch to Ukrainian',
    'dictation.notice.title': 'Where your voice goes',
    'dictation.notice.server': 'The recording goes to {name}, the service your workspace connected, with the names of your projects as hints. ordi does not keep it. You see the text before you send it.',
    'dictation.notice.browser': 'Your browser turns speech into text and may send the sound to {name}. ordi gets only the text, and you see it before you send it.',
    'dictation.notice.moved': 'Your workspace has changed the service since you started. Your recording has not been sent yet.',
    'dictation.notice.send': 'Send the recording',
    'dictation.notice.maker': 'the company that makes it',
    'dictation.notice.go': 'Start dictating',
    'dictation.dismiss': 'Dismiss',
    'dictation.repeat': 'Try again',
    'dictation.error.denied': 'ordi has no access to the microphone. Allow it for this site in the browser’s address bar, then try again.',
    'dictation.error.deniedMac': 'ordi has no access to the microphone. Allow it in System Settings → Privacy & Security → Microphone, then try again.',
    'dictation.error.deniedWindows': 'ordi has no access to the microphone. Allow desktop apps to use it in Windows Settings → Privacy & security → Microphone, then try again.',
    'dictation.error.no_microphone': 'No microphone was found.',
    'dictation.error.microphone_busy': 'The microphone could not be opened. Another app may be using it.',
    'dictation.error.silence': 'Nothing was heard. Check which microphone is chosen, then try again.',
    'dictation.error.recognition_off': 'The browser’s speech recognition is off. In Safari it needs Siri or Dictation, both in System Settings.',
    'dictation.error.recognition_unreachable': 'This browser’s speech recognition does not answer. Chrome, Edge and Safari have one that works.',
    'dictation.error.language': 'This browser does not recognise this language.',
    'dictation.error.failed': 'The recording did not become text.',
    'dictation.error.voice_off': 'Transcription was switched off in this workspace.',
    'dictation.error.destination_changed': 'Your workspace has changed the transcription service, so the recording was not sent. Dictate it again.',
    'dictation.error.too_large': 'The recording is too large.',
    'dictation.error.bad_type': 'This browser records in a format the service does not take.',
    'dictation.error.hourly_limit': 'You have reached the hourly limit of recordings. Try again later.',
    'dictation.error.provider_key': 'The transcription service refused the workspace’s key. Someone who manages agents can replace it in Settings → Agents.',
    'dictation.error.provider_limit': 'The transcription service takes no more requests right now, or its quota is used up.',
    'dictation.error.provider_model': 'The transcription service has no such model. Someone who manages agents can change it in Settings → Agents.',
    'dictation.error.provider_refused': 'The transcription service did not accept the recording.',
    'dictation.error.provider_unreachable': 'The transcription service does not answer.',
    'dictation.error.provider_timeout': 'The transcription service took too long.',
  },
  uk: {
    'dictation.start': 'Надиктувати',
    'dictation.stop': 'Стоп',
    'dictation.stopLabel': 'Зупинити й додати текст',
    'dictation.cancel': 'Скасувати',
    'dictation.cancelLabel': 'Скасувати диктування',
    'dictation.asking': 'Дозвольте мікрофон…',
    'dictation.listening': 'Слухаю…',
    'dictation.transcribing': 'Перетворюю на текст…',
    'dictation.landed': 'Текст у повідомленні',
    'dictation.elsewhere': 'Текст потрапить у розмову, в якій ви почали.',
    'dictation.langLabel.uk': 'Диктування українською. Перемкнути на англійську',
    'dictation.langLabel.en': 'Диктування англійською. Перемкнути на українську',
    'dictation.notice.title': 'Куди йде ваш голос',
    'dictation.notice.server': 'Запис іде до {name}, сервісу, який підключив ваш воркспейс, разом із назвами ваших проєктів як підказками. ordi його не зберігає. Ви бачите текст, перш ніж надіслати.',
    'dictation.notice.browser': 'Мову розпізнає браузер і може надсилати звук до {name}. ordi отримує лише текст, і ви бачите його, перш ніж надіслати.',
    'dictation.notice.moved': 'Поки ви диктували, воркспейс змінив сервіс. Ваш запис ще не надіслано.',
    'dictation.notice.send': 'Надіслати запис',
    'dictation.notice.maker': 'компанії, яка його створила',
    'dictation.notice.go': 'Почати диктування',
    'dictation.dismiss': 'Закрити',
    'dictation.repeat': 'Спробувати ще раз',
    'dictation.error.denied': 'ordi не має доступу до мікрофона. Дозвольте його для цього сайту в адресному рядку браузера й спробуйте ще раз.',
    'dictation.error.deniedMac': 'ordi не має доступу до мікрофона. Дозвольте його в Системних параметрах → Приватність і безпека → Мікрофон і спробуйте ще раз.',
    'dictation.error.deniedWindows': 'ordi не має доступу до мікрофона. Дозвольте його класичним програмам у Параметрах Windows → Конфіденційність і захист → Мікрофон і спробуйте ще раз.',
    'dictation.error.no_microphone': 'Мікрофон не знайдено.',
    'dictation.error.microphone_busy': 'Не вдалося ввімкнути мікрофон. Можливо, його використовує інша програма.',
    'dictation.error.silence': 'Нічого не чути. Перевірте, який мікрофон обрано, і спробуйте ще раз.',
    'dictation.error.recognition_off': 'Розпізнавання мови в браузері вимкнено. У Safari для нього потрібні Siri або «Диктування» в Системних параметрах.',
    'dictation.error.recognition_unreachable': 'Розпізнавання мови в цьому браузері не відповідає. Воно працює в Chrome, Edge і Safari.',
    'dictation.error.language': 'Цей браузер не розпізнає цю мову.',
    'dictation.error.failed': 'Запис не вдалося перетворити на текст.',
    'dictation.error.voice_off': 'Розпізнавання вимкнули в цьому воркспейсі.',
    'dictation.error.destination_changed': 'Воркспейс змінив сервіс розпізнавання, тому запис не надіслано. Надиктуйте ще раз.',
    'dictation.error.too_large': 'Запис завеликий.',
    'dictation.error.bad_type': 'Цей браузер записує у форматі, якого сервіс не приймає.',
    'dictation.error.hourly_limit': 'Ви досягли погодинного обмеження записів. Спробуйте пізніше.',
    'dictation.error.provider_key': 'Сервіс розпізнавання не прийняв ключ воркспейсу. Замінити його може той, хто керує агентами, у Налаштування → Агенти.',
    'dictation.error.provider_limit': 'Сервіс розпізнавання зараз не приймає запитів або його квоту вичерпано.',
    'dictation.error.provider_model': 'У сервісі розпізнавання немає такої моделі. Змінити її може той, хто керує агентами, у Налаштування → Агенти.',
    'dictation.error.provider_refused': 'Сервіс розпізнавання не прийняв запис.',
    'dictation.error.provider_unreachable': 'Сервіс розпізнавання не відповідає.',
    'dictation.error.provider_timeout': 'Сервіс розпізнавання відповідав надто довго.',
  },
});

const MIC_ATTR = 'data-dictation-mic';

/** The microphone, with the language above it where only one is listened to at a time (R3). */
export function DictationButton({ dictation: d, disabled }: { dictation: Dictation; disabled: boolean }) {
  const t = useT();
  if (!d.mode) return null;
  const off = disabled || d.busy;
  return (
    <div className="flex shrink-0 flex-col items-center gap-0.5 self-end">
      {d.mode === 'browser' && (
        <button
          type="button" disabled={off} onClick={() => d.setLang(d.lang === 'uk' ? 'en' : 'uk')}
          aria-label={t(`dictation.langLabel.${d.lang}`)} title={t(`dictation.langLabel.${d.lang}`)}
          className="h-5 rounded px-1 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          {t(`dictation.lang.${d.lang}`)}
        </button>
      )}
      <IconButton type="button" {...{ [MIC_ATTR]: '' }} disabled={off} onClick={d.press} aria-label={t('dictation.start')} title={t('dictation.start')}>
        <Mic size={15} />
      </IconButton>
    </div>
  );
}

/** Drawn over the composer, or alone under the list of conversations: while the microphone is on, it is seen. */
export function DictationStrip({ dictation: d, here }: { dictation: Dictation; /** The place on screen; null under the list. */ here: string | null }) {
  const t = useT();
  const { state } = d;
  const strip = useRef<HTMLDivElement>(null);
  const { phase } = state;
  const failed = phase === 'idle' ? state.error : null;

  // The button that had the focus is gone with its state: the next one takes it, so Enter and Escape go on working.
  const was = useRef(phase);
  useEffect(() => {
    if (was.current === phase) return;
    const before = was.current;
    was.current = phase;
    if (phase === 'listening') strip.current?.querySelector<HTMLElement>('[data-stop]')?.focus({ preventScroll: true });
    else if (focusIsLost()) {
      const next = phase === 'idle' && before !== 'idle' && !failed
        ? document.querySelector<HTMLElement>(`[${MIC_ATTR}]`)
        : strip.current?.querySelector<HTMLElement>('[data-first]');
      next?.focus({ preventScroll: true });
    }
  }, [phase, failed]);

  const said = phase === 'asking' ? t('dictation.asking') : phase === 'listening' ? t('dictation.listening') : phase === 'transcribing' ? t('dictation.transcribing')
    : phase === 'idle' && state.landed ? t('dictation.landed') : '';
  const cancel = <Button data-first={phase === 'listening' ? undefined : ''} size="xs" variant="ghost" onClick={d.cancel} aria-label={t('dictation.cancelLabel')}>{t('dictation.cancel')}</Button>;
  return (
    <div ref={strip} data-phase={phase} className={cn((phase !== 'idle' || failed) && 'shrink-0 border-t border-border px-2.5 py-2')}>
      <span role="status" className="sr-only">{said}</span>
      {phase === 'notice' && (
        <section aria-labelledby="dictation-notice">
          <h3 id="dictation-notice" className="text-xs font-semibold">{t('dictation.notice.title')}</h3>
          {state.recorded && <p className="mt-0.5 text-xs">{t('dictation.notice.moved')}</p>}
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(`dictation.notice.${d.mode ?? 'browser'}`).replace('{name}', d.listener ?? t('dictation.notice.maker'))}
          </p>
          <div className="mt-2 flex gap-1.5">
            <Button data-first="" size="xs" onClick={d.agree}>{t(state.recorded ? 'dictation.notice.send' : 'dictation.notice.go')}</Button>
            <Button size="xs" variant="ghost" onClick={d.cancel}>{t('dictation.cancel')}</Button>
          </div>
        </section>
      )}
      {(phase === 'asking' || phase === 'listening' || phase === 'transcribing') && (
        <>
          <div className="flex items-center gap-2 text-xs">
            {phase === 'listening' ? <><Level levelRef={d.levelRef} /><Elapsed since={state.since} /></> : <Spinner className="h-3 w-3" />}
            <span aria-hidden className="min-w-0 flex-1 truncate text-muted-foreground">{said}</span>
            {cancel}
            {phase === 'listening' && (
              <Button data-stop="" size="xs" onClick={d.stop} aria-label={t('dictation.stopLabel')}><Square size={10} fill="currentColor" aria-hidden /> {t('dictation.stop')}</Button>
            )}
          </div>
          {phase === 'listening' && state.heard && <p className="mt-1.5 line-clamp-3 text-[13px] text-muted-foreground">{state.heard}</p>}
          {d.place !== null && d.place !== here && <p className="mt-1.5 text-[11px] text-muted-foreground">{t('dictation.elsewhere')}</p>}
        </>
      )}
      {phase === 'idle' && failed && (
        <div role="alert" className="flex items-start gap-1.5 text-xs">
          <p className="min-w-0 flex-1 py-0.5">{t(`dictation.error.${failed === 'denied' && isTauri ? (isMacDesktop ? 'deniedMac' : 'deniedWindows') : failed}`)}</p>
          {state.repeat && <Button data-first="" size="xs" variant="outline" onClick={d.repeat}>{t('dictation.repeat')}</Button>}
          <IconButton data-first={state.repeat ? undefined : ''} size="sm" onClick={d.dismiss} aria-label={t('dictation.dismiss')}><X size={12} /></IconButton>
        </div>
      )}
    </div>
  );
}

/** Five bars that follow the voice (index.css, `.dictation-level`). */
function Level({ levelRef }: { levelRef: Dictation['levelRef'] }) {
  return (
    <div ref={levelRef} aria-hidden data-dictation-level="" className="dictation-level flex h-4 shrink-0 items-center gap-0.5 text-destructive">
      {[0.5, 0.8, 1, 0.8, 0.5].map((share, i) => <span key={i} style={{ ['--share' as string]: share }} />)}
    </div>
  );
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);
  return <span className="shrink-0 tabular-nums">{clock((now - since) / 1000)}<span className="text-faint"> / {clock(DICTATION_MAX_SECONDS)}</span></span>;
}
