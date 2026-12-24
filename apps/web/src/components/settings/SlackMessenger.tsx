/**
 * Settings → Agents → Messengers → Slack (plan 2026-12-24-006, U5, R21): the
 * assistant in direct messages with the app connected in Settings →
 * Integrations. On or off, whether it works, and what an app made earlier
 * lacks, with the exact steps to bring it up to date.
 */
import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '../../lib/router';
import { CircleAlert, CircleDashed, Slack } from 'lucide-react';
import { SLACK_ASSISTANT_SCOPES, type MessengersSettingsView, type SlackAppView } from '@ordi/shared';
import { api } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { startExternalFlow } from '../../lib/desktop';
import { useT, extendDict } from '../../lib/i18n';
import { MESSENGERS_KEY } from '../../lib/queries';
import { Button, Spinner, Switch } from '../ui';
import { ConfirmDialog, toast } from '../overlays';
import { Health, textLink, withLink } from './messengerParts';
import { Disclosure, RowList } from './primitives';

extendDict({
  en: {
    'slackMessenger.switch': 'Assistant in Slack',
    'slackMessenger.off': 'Off. People could write to the assistant in a direct message with the app, once they link their account in their profile.',
    'slackMessenger.noApp': 'The assistant talks through the same Slack app as notifications. Connect it in {link} first.',
    'slackMessenger.integrations': 'Settings → Integrations',
    'slackMessenger.noAddress': 'Slack sends messages only to a public https address, and API_URL of this ordi is not one. Notifications work without it.',
    'slackMessenger.unsigned': 'ordi does not have the signing secret of the app, so it cannot tell what really comes from Slack. Copy it from Basic Information in the app’s settings at Slack and enter it in {link}.',
    'slackMessenger.credentials': 'Settings → Integrations → Slack',
    'slackMessenger.scope.im:history': 'The app may not read direct messages yet (im:history). Without it the assistant cannot be switched on.',
    'slackMessenger.scope.chat:write': 'The app may not write messages (chat:write). Without it the assistant cannot be switched on.',
    'slackMessenger.scope.files:read': 'The app may not open files yet (files:read), so voice clips are not heard.',
    'slackMessenger.noMessages': 'No message has come from Slack yet. An app made before the assistant came to Slack has to be updated for it.',
    'slackMessenger.noPresses': 'No press of a button has come yet. The first approval will show whether buttons work.',
    'slackMessenger.privacy': 'What people write, and what the assistant answers, passes through Slack. It answers only people who have linked their account, and reads nothing but direct messages with the app.',
    'slackMessenger.steps': 'How to update the app at Slack',
    'slackMessenger.step1': 'Open {link} and go to App Manifest.',
    'slackMessenger.step1link': 'the app’s settings at Slack',
    'slackMessenger.step2': 'Replace the manifest there with this one and save. If Slack says the address is not verified, press Verify.',
    'slackMessenger.step3': 'Connect the app again and allow what Slack asks for.',
    'slackMessenger.step4': 'Write “help” to the app in Slack. The note about messages goes away here.',
    'slackMessenger.kept': 'Notifications and /ordi go on working meanwhile. Channels and linked accounts stay; the app’s name and description become the ones in the manifest.',
    'slackMessenger.copy': 'Copy the manifest',
    'slackMessenger.copied': 'Manifest copied',
    'slackMessenger.copyFailed': 'Could not copy. Select the text and copy it yourself',
    'slackMessenger.manifest': 'See the manifest',
    'slackMessenger.again': 'Connect again',
    'slackMessenger.askAdmin': 'This takes somebody who manages integrations.',
    'slackMessenger.again.connected': 'Slack is connected again',
    'slackMessenger.again.error': 'Could not connect Slack. Try again',
    'slackMessenger.on': 'The assistant is on in Slack',
    'slackMessenger.offTitle': 'Switch the assistant off in Slack?',
    'slackMessenger.offBody': 'It stops answering there at once. Notifications and /ordi go on. The linked accounts are kept and work again when you switch it on.',
    'slackMessenger.offConfirm': 'Switch off',
    'slackMessenger.offDone': 'The assistant is off in Slack',
  },
  uk: {
    'slackMessenger.switch': 'Асистент у Slack',
    'slackMessenger.off': 'Вимкнено. Люди могли б писати асистентові в особистому чаті із застосунком, підключивши свій акаунт у профілі.',
    'slackMessenger.noApp': 'Асистент розмовляє через той самий застосунок Slack, що й сповіщення. Спершу підключіть його тут: {link}.',
    'slackMessenger.integrations': 'Налаштування → Інтеграції',
    'slackMessenger.noAddress': 'Slack надсилає повідомлення лише на публічну https-адресу, а API_URL цього ordi такою не є. Сповіщення працюють і без неї.',
    'slackMessenger.unsigned': 'ordi не має signing secret застосунку, тож не може перевірити, що справді надходить зі Slack. Скопіюйте його з розділу Basic Information у налаштуваннях застосунку в Slack і введіть тут: {link}.',
    'slackMessenger.credentials': 'Налаштування → Інтеграції → Slack',
    'slackMessenger.scope.im:history': 'Застосунок ще не може читати особисті повідомлення (im:history). Без цього асистента не ввімкнути.',
    'slackMessenger.scope.chat:write': 'Застосунок не може писати повідомлення (chat:write). Без цього асистента не ввімкнути.',
    'slackMessenger.scope.files:read': 'Застосунок ще не може відкривати файли (files:read), тож голосові не прослуховуються.',
    'slackMessenger.noMessages': 'Зі Slack ще не надійшло жодного повідомлення. Застосунок, створений до появи асистента в Slack, треба для цього оновити.',
    'slackMessenger.noPresses': 'Ще не надійшло жодного натискання кнопки. Чи працюють кнопки, покаже перше погодження.',
    'slackMessenger.privacy': 'Те, що люди пишуть, і відповіді асистента проходять через Slack. Він відповідає лише тим, хто підключив свій акаунт, і читає тільки особисті чати із застосунком.',
    'slackMessenger.steps': 'Як оновити застосунок у Slack',
    'slackMessenger.step1': 'Відкрийте {link} і перейдіть до App Manifest.',
    'slackMessenger.step1link': 'налаштування застосунку в Slack',
    'slackMessenger.step2': 'Замініть маніфест на цей і збережіть. Якщо Slack скаже, що адресу не перевірено, натисніть Verify.',
    'slackMessenger.step3': 'Підключіть застосунок знову й дозвольте те, що просить Slack.',
    'slackMessenger.step4': 'Напишіть застосунку в Slack «допомога». Примітка про повідомлення тут зникне.',
    'slackMessenger.kept': 'Сповіщення та /ordi тим часом працюють далі. Канали й підключені акаунти лишаться, а назва й опис застосунку стануть такими, як у маніфесті.',
    'slackMessenger.copy': 'Скопіювати маніфест',
    'slackMessenger.copied': 'Маніфест скопійовано',
    'slackMessenger.copyFailed': 'Не вдалося скопіювати. Виділіть текст і скопіюйте вручну',
    'slackMessenger.manifest': 'Переглянути маніфест',
    'slackMessenger.again': 'Підключити знову',
    'slackMessenger.askAdmin': 'Це може зробити той, хто керує інтеграціями.',
    'slackMessenger.again.connected': 'Slack підключено знову',
    'slackMessenger.again.error': 'Не вдалося підключити Slack. Спробуйте ще раз',
    'slackMessenger.on': 'Асистента в Slack увімкнено',
    'slackMessenger.offTitle': 'Вимкнути асистента в Slack?',
    'slackMessenger.offBody': 'Він одразу перестане там відповідати. Сповіщення та /ordi працюватимуть далі. Підключені акаунти збережуться і знову запрацюють, коли ви його ввімкнете.',
    'slackMessenger.offConfirm': 'Вимкнути',
    'slackMessenger.offDone': 'Асистента в Slack вимкнено',
  },
});

/** Whether everything the assistant cannot do without is there. */
const canStart = (app: SlackAppView): boolean => app.signed && !SLACK_ASSISTANT_SCOPES.some((s) => app.missingScopes.includes(s));

export function SlackMessenger({ settings, onDone, onError }: { settings: MessengersSettingsView; onDone: (next: MessengersSettingsView) => void; onError: (e: unknown) => void }) {
  const t = useT();
  const { slack: bot, slackApp: app, webhookUrl } = settings;
  const [leaving, setLeaving] = useState(false);
  const turn = useMutation({
    mutationFn: (on: boolean) => (on ? api.put<MessengersSettingsView>('/messengers/slack') : api.del<MessengersSettingsView>('/messengers/slack')),
    onSuccess: (next, on) => { setLeaving(false); toast(t(on ? 'slackMessenger.on' : 'slackMessenger.offDone')); onDone(next); },
    onError,
  });
  useReturnFromSlack();

  const integrations = <Link to="/settings/integrations" className={textLink}>{t('slackMessenger.integrations')}</Link>;
  const credentials = <Link to="/settings/integrations?credentials=slack" className={textLink}>{t('slackMessenger.credentials')}</Link>;
  const notes = app && webhookUrl ? [
    ...(app.signed ? [] : [{ key: 'unsigned', bad: true, text: withLink(t('slackMessenger.unsigned'), credentials) }]),
    ...app.missingScopes.map((s) => ({ key: s, bad: true, text: t(`slackMessenger.scope.${s}`) })),
    ...(app.messagesSeenAt || !canStart(app) ? [] : [{ key: 'messages', bad: false, text: t('slackMessenger.noMessages') }]),
    ...(app.pressesSeenAt || !canStart(app) ? [] : [{ key: 'presses', bad: false, text: t('slackMessenger.noPresses') }]),
  ] : [];

  return (
    <RowList className="mt-3 space-y-4 px-3 py-3">
      <div className="flex items-start gap-3">
        <Slack size={16} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="break-words text-[13px] font-medium">
            Slack{app && ` · ${app.teamName}`} {bot && <a href={bot.bot.url} target="_blank" rel="noreferrer noopener" className="font-normal text-muted-foreground hover:underline">@{bot.bot.username}</a>}
          </div>
          {bot ? <Health bot={bot} /> : (
            <p className="mt-0.5 text-xs text-muted-foreground">
              {!webhookUrl ? t('slackMessenger.noAddress') : app ? t('slackMessenger.off') : withLink(t('slackMessenger.noApp'), integrations)}
            </p>
          )}
          {bot && <p className="mt-0.5 text-xs text-muted-foreground">{bot.linkedPeople ? t('messengers.people').replace('{n}', String(bot.linkedPeople)) : t('messengers.people.0')}</p>}
        </div>
        {app && (bot || webhookUrl) && (
          <Switch checked={!!bot} disabled={turn.isPending || (!bot && !canStart(app))} onChange={(on) => (on ? turn.mutate(true) : setLeaving(true))} label={t('slackMessenger.switch')} />
        )}
      </div>
      {notes.length > 0 && (
        <ul className="space-y-1.5 border-t border-border pt-3 text-xs">
          {notes.map((n) => (
            <li key={n.key} className="flex items-start gap-1.5">
              {n.bad ? <CircleAlert size={13} aria-hidden className="mt-px shrink-0 text-warning" /> : <CircleDashed size={13} aria-hidden className="mt-px shrink-0 text-muted-foreground" />}
              <span className={n.bad ? undefined : 'text-muted-foreground'}>{n.text}</span>
            </li>
          ))}
        </ul>
      )}
      {app && webhookUrl && (
        <Disclosure label={t('slackMessenger.steps')} className="border-t border-border pt-2" defaultOpen={app.missingScopes.length > 0}>
          <Steps app={app} manifest={settings.slackManifest} />
        </Disclosure>
      )}
      {app && webhookUrl && <p className="text-xs text-muted-foreground">{t('slackMessenger.privacy')}</p>}
      <ConfirmDialog
        open={leaving} onClose={() => setLeaving(false)} onConfirm={() => turn.mutate(false)} pending={turn.isPending} danger
        title={t('slackMessenger.offTitle')} body={t('slackMessenger.offBody')} confirmLabel={t('slackMessenger.offConfirm')}
      />
    </RowList>
  );
}

function Steps({ app, manifest }: { app: SlackAppView; manifest: string }) {
  const t = useT();
  const can = useCan()('integrations.manage');
  const qc = useQueryClient();
  const copy = () => navigator.clipboard.writeText(manifest).then(() => toast(t('slackMessenger.copied')), () => toast.error(t('slackMessenger.copyFailed')));
  const again = useMutation({
    mutationFn: () => api.get<{ url: string }>('/integrations/slack/oauth/start?back=agents'),
    onSuccess: ({ url }) => { startExternalFlow(url, () => qc.invalidateQueries({ queryKey: MESSENGERS_KEY })); },
    onError: () => toast.error(t('slackMessenger.again.error')),
  });
  return (
    <div className="space-y-3 pb-1 pt-2">
      <ol className="list-decimal space-y-2.5 pl-4 text-[13px]">
        <li>{withLink(t('slackMessenger.step1'), <a href={app.settingsUrl} target="_blank" rel="noreferrer noopener" className={textLink}>{t('slackMessenger.step1link')}</a>)}</li>
        <li>
          {t('slackMessenger.step2')}
          <div className="mt-1.5"><Button size="sm" variant="outline" onClick={() => void copy()}>{t('slackMessenger.copy')}</Button></div>
          <Disclosure label={t('slackMessenger.manifest')} className="mt-1">
            <pre tabIndex={0} className="max-h-56 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] leading-relaxed text-muted-foreground">{manifest}</pre>
          </Disclosure>
        </li>
        <li>
          {t('slackMessenger.step3')}
          {can ? (
            <div className="mt-1.5"><Button size="sm" variant="outline" disabled={again.isPending} onClick={() => again.mutate()}>{again.isPending && <Spinner className="h-3 w-3" />}{t('slackMessenger.again')}</Button></div>
          ) : <span className="text-muted-foreground"> {t('slackMessenger.askAdmin')}</span>}
        </li>
        <li>{t('slackMessenger.step4')}</li>
      </ol>
      <p className="text-xs text-muted-foreground">{t('slackMessenger.kept')}</p>
    </div>
  );
}

/** Back from Slack's own page (?slack=connected|error): said once, and out of the address. */
function useReturnFromSlack() {
  const t = useT();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const how = params.get('slack');
    if (how !== 'connected' && how !== 'error') return;
    if (how === 'connected') toast(t('slackMessenger.again.connected')); else toast.error(t('slackMessenger.again.error'));
    params.delete('slack');
    const rest = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : '') + window.location.hash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
