/**
 * Profile → Assistant in messengers (plan 2026-12-24-006, R10, R14): the
 * person links their own account with a one-time code, says whether ordi's
 * suggestions go there too, and lets it go. Shown once the workspace has a bot.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink } from 'lucide-react';
import { MESSENGER_NAMES, type MessengerLinkCodeView, type MessengerProvider, type MyMessengerView } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT, extendDict } from '../../lib/i18n';
import { MESSENGERS_KEY, useMyMessengers } from '../../lib/queries';
import { Button, Card, Spinner, Switch, fmtDate } from '../ui';
import { ConfirmDialog, toast } from '../overlays';
import { SettingRow } from '../settings/primitives';
import { AssistantMark } from './AssistantMark';

extendDict({
  en: {
    'myMessenger.title': 'Assistant in messengers',
    'myMessenger.hint': 'Write to the assistant from {name}: it works in ordi with your access and answers there. The messages pass through {name}.',
    'myMessenger.connect': 'Connect {name}',
    'myMessenger.open': 'Open {name}',
    'myMessenger.openHint': 'Press Start in the chat that opens. {name} on another device? Send this code to {bot}:',
    'myMessenger.openHint.slack': 'Slack opens the chat with {bot}. Send it this code:',
    'myMessenger.expires': 'Works once, within 10 minutes. Do not share it: whoever sends it writes to the assistant as you.',
    'myMessenger.waiting': 'Waiting for the message from {name}…',
    'myMessenger.expired': 'The code has expired.',
    'myMessenger.again': 'New code',
    'myMessenger.linked': '{account} is connected since {date}',
    'myMessenger.linkedId': 'Connected since {date}, member ID {account}',
    'myMessenger.linkedToast': '{name} is connected',
    'myMessenger.suggestions': 'Send suggestions there',
    'myMessenger.suggestionsHint': 'What ordi notices also comes to {name}, with buttons: the same number a day and the same hours as in Inbox.',
    'myMessenger.suggestionsMove': 'They go to one messenger at a time. Now it is {other}; switching them on here moves them.',
    'myMessenger.suggestionsNoAmounts': 'Those about invoices and money stay in ordi, because amounts are not shown in messengers.',
    'myMessenger.chat': 'Open the chat',
    'myMessenger.disconnect': 'Disconnect',
    'myMessenger.disconnectTitle': 'Disconnect {name}?',
    'myMessenger.disconnectBody': 'The bot stops answering you at once, and what it is working on there is stopped. Your conversations stay in ordi.',
    'myMessenger.disconnected': '{name} is disconnected',
    'myMessenger.failed': 'Could not save the change',
  },
  uk: {
    'myMessenger.title': 'Асистент у месенджерах',
    'myMessenger.hint': 'Пишіть асистентові з {name}: він працює в ordi з вашим доступом і відповідає там само. Повідомлення проходять через {name}.',
    'myMessenger.connect': 'Підключити {name}',
    'myMessenger.open': 'Відкрити {name}',
    'myMessenger.openHint': 'Натисніть «Почати» в чаті, що відкриється. {name} на іншому пристрої? Надішліть цей код боту {bot}:',
    'myMessenger.openHint.slack': 'Slack відкриє чат з {bot}. Надішліть туди цей код:',
    'myMessenger.expires': 'Діє один раз, протягом 10 хвилин. Нікому його не показуйте: хто його надішле, той писатиме асистентові від вашого імені.',
    'myMessenger.waiting': 'Чекаю на повідомлення з {name}…',
    'myMessenger.expired': 'Термін дії коду минув.',
    'myMessenger.again': 'Новий код',
    'myMessenger.linked': '{account} підключено з {date}',
    'myMessenger.linkedId': 'Підключено з {date}, ID учасника {account}',
    'myMessenger.linkedToast': '{name} підключено',
    'myMessenger.suggestions': 'Надсилати туди підказки',
    'myMessenger.suggestionsHint': 'Те, що помічає ordi, приходитиме і в {name}, з кнопками: стільки ж на день і в ті самі години, що й у Вхідних.',
    'myMessenger.suggestionsMove': 'Вони приходять в один месенджер. Зараз це {other}; якщо ввімкнути тут, вони перейдуть сюди.',
    'myMessenger.suggestionsNoAmounts': 'Підказки про рахунки й гроші лишаються в ordi, бо суми в месенджерах не показуються.',
    'myMessenger.chat': 'Відкрити чат',
    'myMessenger.disconnect': 'Відключити',
    'myMessenger.disconnectTitle': 'Відключити {name}?',
    'myMessenger.disconnectBody': 'Бот одразу перестане вам відповідати, а те, що він там робить, зупиниться. Ваші розмови лишаться в ordi.',
    'myMessenger.disconnected': '{name} відключено',
    'myMessenger.failed': 'Не вдалося зберегти зміну',
  },
});

const button = 'ui-btn inline-flex h-7 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-[13px] font-medium transition-all duration-150';

export function MessengerLinkCard() {
  const allowed = useCan()('assistant.use');
  const t = useT();
  const [codes, setCodes] = useState<Partial<Record<MessengerProvider, MessengerLinkCodeView | null>>>({});
  const messengers = useMyMessengers(allowed, Object.values(codes).some(Boolean)).data ?? [];
  if (!messengers.length) return null;
  return (
    <Card className="p-4">
      <div className="flex items-center gap-1.5 text-sm font-medium"><AssistantMark size={14} />{t('myMessenger.title')}</div>
      {messengers.map((m, i) => (
        <div key={m.provider} className={i ? 'mt-4 border-t border-border pt-4' : undefined}>
          <LinkRow messenger={m} elsewhere={messengers.find((o) => o.provider !== m.provider && o.link?.suggestions)?.provider ?? null} code={codes[m.provider] ?? null} onCode={(code) => setCodes((was) => ({ ...was, [m.provider]: code }))} />
        </div>
      ))}
    </Card>
  );
}

function LinkRow({ messenger: m, elsewhere, code, onCode }: { messenger: MyMessengerView; /** Where the suggestions go now, if not here. */ elsewhere: MessengerProvider | null; code: MessengerLinkCodeView | null; onCode: (code: MessengerLinkCodeView | null) => void }) {
  const translate = useT();
  const qc = useQueryClient();
  const [leaving, setLeaving] = useState(false);
  const name = MESSENGER_NAMES[m.provider];
  const t = (key: string) => translate(`myMessenger.${key}`).replaceAll('{name}', name).replace('{bot}', `@${m.bot.username}`);
  const failed = (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('failed'));
  const refresh = () => qc.invalidateQueries({ queryKey: MESSENGERS_KEY });

  const take = useMutation({ mutationFn: () => api.post<MessengerLinkCodeView>(`/messengers/${m.provider}/link-code`), onSuccess: onCode, onError: failed });
  const leave = useMutation({
    mutationFn: () => api.del(`/messengers/${m.provider}/link`),
    onSuccess: () => { setLeaving(false); toast(t('disconnected')); },
    onError: failed,
    onSettled: () => { void refresh(); void qc.invalidateQueries({ queryKey: ['assistant'] }); },
  });
  const suggest = useMutation({
    mutationFn: (suggestions: boolean) => api.patch<{ data: MyMessengerView[] }>(`/messengers/${m.provider}/link`, { suggestions }).then((r) => r.data),
    onSuccess: (next) => qc.setQueryData([...MESSENGERS_KEY, 'mine'], next),
    onError: failed,
  });
  // Linked from the messenger while the code was on screen.
  useEffect(() => {
    if (m.link && code) { onCode(null); toast(t('linkedToast')); }
  }, [m.link, code]); // eslint-disable-line react-hooks/exhaustive-deps

  const [expired, setExpired] = useState(false);
  useEffect(() => {
    setExpired(false);
    if (!code) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, new Date(code.expiresAt).getTime() - Date.now()));
    return () => clearTimeout(timer);
  }, [code]);

  return (
    <>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-64">
          <p className="mt-0.5 text-xs text-muted-foreground">{t('hint')}</p>
          {m.link && <p className="mt-1.5 break-words text-[13px]">{t(m.provider === 'slack' ? 'linkedId' : 'linked').replace('{account}', m.link.username ? `@${m.link.username}` : m.link.name || name).replace('{date}', fmtDate(m.link.linkedAt))}</p>}
        </div>
        {m.link ? (
          <div className="flex shrink-0 gap-2">
            <a href={m.bot.url} target="_blank" rel="noreferrer noopener" className={`${button} border border-border bg-card text-foreground hover:border-border-strong hover:bg-muted`}>{t('chat')} <ExternalLink size={12} aria-hidden /></a>
            <Button size="sm" variant="ghost" onClick={() => setLeaving(true)}>{t('disconnect')}</Button>
          </div>
        ) : !code && (
          <Button size="sm" variant="outline" disabled={take.isPending} onClick={() => take.mutate()}>{take.isPending && <Spinner className="h-3 w-3" />}{t('connect')}</Button>
        )}
      </div>
      {m.link && (
        <div className="mt-3 border-t border-border">
          <SettingRow label={t('suggestions')} hint={<>{t('suggestionsHint')}{elsewhere && <span className="block">{t('suggestionsMove').replace('{other}', MESSENGER_NAMES[elsewhere])}</span>}{!m.amounts && <span className="block">{t('suggestionsNoAmounts')}</span>}</>} className="pb-0 pt-3">
            <Switch checked={m.link.suggestions} disabled={suggest.isPending} onChange={(on) => suggest.mutate(on)} label={`${t('suggestions')}: ${name}`} />
          </SettingRow>
        </div>
      )}
      {!m.link && code && (
        <div className="mt-3 space-y-2.5 border-t border-border pt-3 text-[13px]">
          {expired ? (
            <div className="flex items-center gap-3"><span role="status">{t('expired')}</span><Button size="sm" variant="outline" disabled={take.isPending} onClick={() => take.mutate()}>{t('again')}</Button></div>
          ) : (
            <>
              <a href={code.url} target="_blank" rel="noreferrer noopener" className={`${button} bg-[hsl(var(--action))] text-primary-foreground shadow-sm hover:bg-[hsl(var(--action-hover))]`}>{t('open')} <ExternalLink size={12} aria-hidden /></a>
              <p className="text-xs text-muted-foreground">{t(m.provider === 'slack' ? 'openHint.slack' : 'openHint')}</p>
              <p className="select-all font-mono text-base tracking-widest" data-testid="messenger-code">{`${code.code.slice(0, 5)} ${code.code.slice(5)}`}</p>
              <p className="text-xs text-muted-foreground">{t('expires')}</p>
              <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground"><Spinner className="h-3 w-3" />{t('waiting')}</p>
            </>
          )}
        </div>
      )}
      <ConfirmDialog
        open={leaving} onClose={() => setLeaving(false)} onConfirm={() => leave.mutate()} pending={leave.isPending} danger
        title={t('disconnectTitle')} body={t('disconnectBody')} confirmLabel={t('disconnect')}
      />
    </>
  );
}
