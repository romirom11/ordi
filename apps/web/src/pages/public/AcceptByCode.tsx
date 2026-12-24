/**
 * Accepting with a code (PRD §11.2): the client picks one of their masked
 * addresses, gets six digits there and enters them here. "I have a code" is
 * for a phone that reloaded the page while they were in their mail.
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError } from '../../lib/api';
import { Button, Input, Spinner } from '../../components/ui';
import { Check, Mail } from 'lucide-react';
import { useT, extendDict } from '../../lib/i18n';

extendDict({
  en: {
    'public.code.one': 'To confirm it is you, we will email a six-digit code to {address}.',
    'public.code.choose': 'To confirm it is you, we will email a six-digit code. Where to?',
    'public.code.send': 'Send code',
    'public.code.have': 'I have a code',
    'public.code.sent': 'We sent a code to {address}. It works for 10 minutes.',
    'public.code.label': 'Code from the email',
    'public.code.accept': 'Accept the quote',
    'public.code.acceptChange': 'Accept the change',
    'public.code.again': 'Send a new code',
    'public.code.againIn': 'New code in {n} s',
    'public.code.wrong': 'That code is not right. Tries left: {n}.',
    'public.code.expired': 'This code no longer works. Send a new one.',
    'public.code.notSent': 'The email could not be sent.',
    'public.code.tooMany': 'Too many codes were asked for.',
    'public.help.noEmail': 'No email?',
    'public.help.spam': 'check your spam folder',
    'public.help.later': 'try again later',
    'public.help.other': 'pick another address',
    'public.help.ask': 'write to the sender',
    'public.help.or': 'or',
    'public.code.addressGone': 'Your addresses have changed. Please choose again.',
    'public.code.failed': 'That did not work. Please try again.',
  },
  uk: {
    'public.code.one': 'Щоб підтвердити, що це ви, ми надішлемо шестизначний код на {address}.',
    'public.code.choose': 'Щоб підтвердити, що це ви, ми надішлемо шестизначний код. На яку адресу?',
    'public.code.send': 'Надіслати код',
    'public.code.have': 'У мене є код',
    'public.code.sent': 'Ми надіслали код на {address}. Він діє 10 хвилин.',
    'public.code.label': 'Код із листа',
    'public.code.accept': 'Прийняти пропозицію',
    'public.code.acceptChange': 'Прийняти зміну',
    'public.code.again': 'Надіслати новий код',
    'public.code.againIn': 'Новий код через {n} с',
    'public.code.wrong': 'Код неправильний. Залишилося спроб: {n}.',
    'public.code.expired': 'Цей код уже не діє. Надішліть новий.',
    'public.code.notSent': 'Не вдалося надіслати лист.',
    'public.code.tooMany': 'Забагато запитів на код.',
    'public.help.noEmail': 'Листа немає?',
    'public.help.spam': 'перевірте папку «Спам»',
    'public.help.later': 'спробуйте пізніше',
    'public.help.other': 'оберіть іншу адресу',
    'public.help.ask': 'напишіть відправнику',
    'public.help.or': 'або',
    'public.code.addressGone': 'Ваші адреси змінилися. Оберіть ще раз.',
    'public.code.failed': 'Не вдалося. Спробуйте ще раз.',
  },
});

export interface MaskedAddress { id: string; masked: string }

/** What a refusal carries: which one it is, and for a wrong code the tries left. */
export const refusalOf = (e: unknown) => (e instanceof ApiError ? (e.details as { code?: string; triesLeft?: number } | undefined) : undefined);

/** The other things to do, as one sentence: "Check your spam folder, pick another address or write to the sender." */
function Ways({ ways }: { ways: (ReactNode | false)[] }) {
  const t = useT();
  const shown = ways.filter(Boolean);
  return shown.map((way, i) => <Fragment key={i}>{i > 0 && (i === shown.length - 1 ? ` ${t('public.help.or')} ` : ', ')}{way}</Fragment>).concat(<Fragment key="end">.</Fragment>);
}
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const WAY = 'underline underline-offset-2 hover:text-foreground';

const RESEND_SECONDS = 30;
/** On a phone, a size that is easy to hit and that iOS does not zoom into. */
const TALL = 'h-10 px-4 text-sm sm:h-9';
/** The other ways out, as words: beside or under the button they line up with the text. */
const ASIDE = 'min-h-10 text-sm tabular-nums text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-60 sm:min-h-9';

export function AcceptByCode({ path, version, change, addresses, accept, pending, error, clearError, ask, onStale, onCancel }: {
  path: string;
  version: number;
  /** A change order, not a quote. */
  change?: boolean;
  addresses: MaskedAddress[];
  accept: (code: string) => void;
  pending: boolean;
  /** Why the last acceptance was refused, until the client does something about it. */
  error: unknown;
  clearError: () => void;
  /** Where a question goes, as a mailto link; null when there is no address to give. */
  ask: string | null;
  /** The quote or the addresses are not what this page shows any more. */
  onStale: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [chosen, setChosen] = useState(addresses[0]?.id);
  const [code, setCode] = useState('');
  /** Where a code went, for the text it accepts; the address is not known for a code from before a reload. */
  const [sent, setSent] = useState<{ masked?: string; version: number; at: number } | null>(null);
  const [now, setNow] = useState(Date.now);
  const address = addresses.find((a) => a.id === chosen) ?? addresses[0];

  const send = useMutation({
    mutationFn: (to: MaskedAddress) => api.post(`${path}/code`, { address: to.id, version }),
    onSuccess: (_ok, to) => { setNow(Date.now()); setSent({ masked: to.masked, version, at: Date.now() }); setCode(''); clearError(); },
    onError: (e) => { if (e instanceof ApiError && e.status !== 429) onStale(); },
  });

  // A code accepts the version it was sent for; after an edit the step starts over.
  const entering = sent?.version === version ? sent : null;
  const wait = entering ? Math.max(0, RESEND_SECONDS - Math.floor((now - entering.at) / 1000)) : 0;
  const waiting = wait > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  const problem = (e: unknown): string => {
    if (e instanceof ApiError && e.status === 429) return t('public.code.tooMany');
    const refused = refusalOf(e);
    switch (refused?.code) {
      case 'quote_changed': return t(change ? 'public.changeChanged' : 'public.quoteChanged');
      case 'code_wrong': return t('public.code.wrong').replace('{n}', String(refused.triesLeft));
      case 'code_expired': return t('public.code.expired');
      case 'code_not_sent': return t('public.code.notSent');
      case 'unknown_address': return t('public.code.addressGone');
      default: return t('public.code.failed');
    }
  };
  const shown = send.isPending || pending ? null : send.error ?? error;
  // No email, or none to come: what else the client can do, so that nobody is left at a dead end.
  const askWay = ask && <a href={ask} className={WAY}>{t('public.help.ask')}</a>;
  const other = addresses.length > 1 && (sent?.version === version
    ? <button type="button" className={WAY} onClick={() => setSent(null)}>{t('public.help.other')}</button>
    : t('public.help.other'));
  const stuck = shown instanceof ApiError && (shown.status === 429 || refusalOf(shown)?.code === 'code_not_sent');
  const alert = shown ? (
    <p role="alert" className="text-sm text-destructive">
      {problem(shown)}{stuck && <> <Ways ways={[capital(t('public.help.later')), other, askWay]} /></>}
    </p>
  ) : null;

  if (entering) {
    return (
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (code.length === 6 && !pending) { send.reset(); accept(code); } }}>
        {entering.masked && <p className="text-sm">{t('public.code.sent').replace('{address}', entering.masked)}</p>}
        <label className="block text-sm">
          <span className="mb-1.5 block text-muted-foreground">{t('public.code.label')}</span>
          <Input
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            // No maxLength: it would cut a code pasted with spaces before they are taken out.
            onChange={(e) => { setCode(e.target.value.replace(/\D/g, '').slice(0, 6)); clearError(); }}
            className="h-12 max-w-52 text-center font-mono text-xl tracking-[0.3em] sm:h-11"
          />
        </label>
        {alert}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <Button type="submit" className={TALL} disabled={code.length !== 6 || pending}>{pending ? <Spinner className="h-4 w-4" /> : <Check size={15} />} {t(change ? 'public.code.acceptChange' : 'public.code.accept')}</Button>
          <button type="button" className={ASIDE} disabled={waiting || send.isPending || pending} onClick={() => (address && entering.masked && addresses.length === 1 ? send.mutate(address) : setSent(null))}>
            {waiting ? t('public.code.againIn').replace('{n}', String(wait)) : t('public.code.again')}
          </button>
        </div>
        {!waiting && !stuck && (
          <p className="text-xs leading-relaxed text-muted-foreground">{t('public.help.noEmail')} <Ways ways={[capital(t('public.help.spam')), other, askWay]} /></p>
        )}
      </form>
    );
  }

  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (address && !send.isPending) send.mutate(address); }}>
      {addresses.length === 1
        ? <p className="text-sm">{t('public.code.one').replace('{address}', address?.masked ?? '')}</p>
        : (
          <fieldset>
            <legend className="mb-2 text-sm">{t('public.code.choose')}</legend>
            <div className="max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border">
              {addresses.map((a) => (
                <label key={a.id} className="flex min-h-11 cursor-pointer items-center gap-3 px-3 text-sm hover:bg-muted/60">
                  <input type="radio" name="address" className="accent-[hsl(var(--primary))]" checked={a.id === address?.id} onChange={() => setChosen(a.id)} />
                  <span className="min-w-0 break-all">{a.masked}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
      {alert}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
        <Button type="submit" className={TALL} disabled={send.isPending}>{send.isPending ? <Spinner className="h-4 w-4" /> : <Mail size={15} />} {t('public.code.send')}</Button>
        <button type="button" className={ASIDE} disabled={send.isPending} onClick={onCancel}>{t('common.cancel')}</button>
        <button type="button" className={ASIDE} disabled={send.isPending} onClick={() => setSent({ version, at: 0 })}>{t('public.code.have')}</button>
      </div>
    </form>
  );
}
