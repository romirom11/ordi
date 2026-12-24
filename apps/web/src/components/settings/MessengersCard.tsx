/**
 * Settings → Agents → Messengers (plan 2026-12-24-006, R9): the workspace's
 * own bot, through which people write to the assistant. Its token goes in and
 * is never shown again; whether the bot answers is read back while the page
 * is open.
 */
import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, Send } from 'lucide-react';
import type { MessengerConnectionView, MessengerMode, MessengersSettingsView } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useT, extendDict } from '../../lib/i18n';
import { MESSENGERS_KEY, useMessengersSettings } from '../../lib/queries';
import { Button, Input, Select, Skeleton, Spinner, Switch, cn, fmtRelative } from '../ui';
import { ConfirmDialog, toast } from '../overlays';
import { Disclosure, Field, RowList, SubHead } from './primitives';

extendDict({
  en: {
    'messengers.title': 'Messengers',
    'messengers.desc': 'People write to the assistant from Telegram, and it works in ordi with their own access.',
    'messengers.step1': 'In Telegram, open {link}, send /newbot and choose a name and a username for the bot.',
    'messengers.step2': 'Copy the token it answers with and paste it here.',
    'messengers.step3': 'Everyone then links their own account in their profile, under “Assistant in messengers”.',
    'messengers.whichBot': 'This is the bot people talk to. The bot that publishes to your channel is set up at the brand. One bot can do both.',
    'messengers.privacy': 'What people write to the bot, and what it answers, passes through Telegram. It answers only people who have linked their account.',
    'messengers.token': 'Bot token',
    'messengers.newToken': 'New token, or another bot',
    'messengers.connect': 'Check and connect',
    'messengers.replace': 'Check and replace',
    'messengers.connecting': 'Checking…',
    'messengers.connected': 'The bot is connected',
    'messengers.failed': 'Could not save the change',
    'messengers.health.ok': 'Works. Last answer from Telegram {when}',
    'messengers.health.waiting': 'Connected. Waiting for the first answer from Telegram',
    'messengers.health.webhook': 'Works. Telegram sends the messages to ordi',
    'messengers.health.conflict': 'Another program reads the messages of this bot, so some of them do not reach ordi. It may be a second ordi or a restored copy of it with the same token. Stop it there, or connect another bot here.',
    'messengers.health.refused': 'Telegram refuses the bot. Get a new token from @BotFather and replace it below.',
    'messengers.health.refusedWebhook': 'Telegram cannot deliver messages to ordi. Check that API_URL opens from the internet, or let ordi fetch them itself.',
    'messengers.health.unreachable': 'Telegram does not answer. ordi keeps trying.',
    'messengers.said': 'Telegram said: {error}',
    'messengers.people.0': 'Nobody has linked an account yet',
    'messengers.people': 'Accounts linked: {n}',
    'messengers.amounts': 'Show amounts in messengers',
    'messengers.amountsHint': 'Off, the assistant sees no invoices, rates, deal values or other amounts in conversations from messengers. On, it sees what the person’s role allows, and the figures it names pass through Telegram. Switching it off ends the conversations open there; they stay in ordi.',
    'messengers.never': 'Project secrets, salaries and personal data of employees are never in reach from a messenger.',
    'messengers.setup': 'Bot settings',
    'messengers.mode': 'How messages arrive',
    'messengers.mode.polling': 'ordi asks Telegram for them',
    'messengers.mode.webhook': 'Telegram sends them to ordi',
    'messengers.modeHint': 'Asking works anywhere, behind a firewall too. Sending needs a public https address of ordi.',
    'messengers.noWebhook': 'API_URL of this ordi is not a public https address, so Telegram cannot send messages to it.',
    'messengers.disconnect': 'Disconnect the bot',
    'messengers.disconnectTitle': 'Disconnect @{bot}?',
    'messengers.disconnectBody': 'The bot stops answering at once, and ordi forgets its token. The linked accounts are kept and work again if you connect the same bot.',
    'messengers.disconnected': 'The bot is disconnected',
  },
  uk: {
    'messengers.title': 'Месенджери',
    'messengers.desc': 'Люди пишуть асистентові з Telegram, а він працює в ordi з їхнім власним доступом.',
    'messengers.step1': 'У Telegram відкрийте {link}, надішліть /newbot і виберіть назву та юзернейм бота.',
    'messengers.step2': 'Скопіюйте токен, який він надішле у відповідь, і вставте сюди.',
    'messengers.step3': 'Далі кожен підключає свій акаунт у профілі, у «Асистент у месенджерах».',
    'messengers.whichBot': 'Це бот, з яким розмовляють люди. Бот, що публікує у ваш канал, налаштовується в бренді. Один бот може робити і те, і те.',
    'messengers.privacy': 'Те, що люди пишуть ботові, і його відповіді проходять через Telegram. Він відповідає лише тим, хто підключив свій акаунт.',
    'messengers.token': 'Токен бота',
    'messengers.newToken': 'Новий токен або інший бот',
    'messengers.connect': 'Перевірити й підключити',
    'messengers.replace': 'Перевірити й замінити',
    'messengers.connecting': 'Перевіряю…',
    'messengers.connected': 'Бота підключено',
    'messengers.failed': 'Не вдалося зберегти зміну',
    'messengers.health.ok': 'Працює. Остання відповідь Telegram {when}',
    'messengers.health.waiting': 'Підключено. Чекає на першу відповідь Telegram',
    'messengers.health.webhook': 'Працює. Telegram надсилає повідомлення в ordi',
    'messengers.health.conflict': 'Повідомлення цього бота читає ще одна програма, тож частина їх не доходить до ordi. Можливо, це другий ordi або його відновлена копія з тим самим токеном. Зупиніть її там або підключіть тут іншого бота.',
    'messengers.health.refused': 'Telegram не приймає бота. Візьміть новий токен у @BotFather і замініть його нижче.',
    'messengers.health.refusedWebhook': 'Telegram не може доставити повідомлення в ordi. Перевірте, що API_URL відкривається з інтернету, або нехай ordi забирає їх сам.',
    'messengers.health.unreachable': 'Telegram не відповідає. ordi пробує далі.',
    'messengers.said': 'Відповідь Telegram: {error}',
    'messengers.people.0': 'Ще ніхто не підключив акаунт',
    'messengers.people': 'Підключено акаунтів: {n}',
    'messengers.amounts': 'Показувати суми в месенджерах',
    'messengers.amountsHint': 'Якщо вимкнено, у розмовах із месенджерів асистент не бачить рахунків, ставок, сум угод та інших грошей. Якщо ввімкнено, бачить те, що дозволяє роль людини, і названі ним суми проходять через Telegram. Вимкнення завершує відкриті там розмови, вони лишаються в ordi.',
    'messengers.never': 'Секрети проєктів, зарплати й особисті дані працівників із месенджера недоступні ніколи.',
    'messengers.setup': 'Налаштування бота',
    'messengers.mode': 'Як надходять повідомлення',
    'messengers.mode.polling': 'ordi запитує їх у Telegram',
    'messengers.mode.webhook': 'Telegram надсилає їх в ordi',
    'messengers.modeHint': 'Запитувати можна звідусіль, зокрема з-за фаєрвола. Щоб надсилати, потрібна публічна https-адреса ordi.',
    'messengers.noWebhook': 'API_URL цього ordi не є публічною https-адресою, тож Telegram не може надсилати сюди повідомлення.',
    'messengers.disconnect': 'Відключити бота',
    'messengers.disconnectTitle': 'Відключити @{bot}?',
    'messengers.disconnectBody': 'Бот одразу перестане відповідати, а ordi забуде його токен. Підключені акаунти збережуться і знову запрацюють, якщо підключити того самого бота.',
    'messengers.disconnected': 'Бота відключено',
  },
});

const link = 'text-foreground underline underline-offset-2 hover:no-underline';

export function MessengersCard() {
  const t = useT();
  const qc = useQueryClient();
  const settings = useMessengersSettings().data;
  const [token, setToken] = useState('');
  const [leaving, setLeaving] = useState(false);

  const done = (next: MessengersSettingsView) => {
    qc.setQueryData([...MESSENGERS_KEY, 'settings'], next);
    void qc.invalidateQueries({ queryKey: MESSENGERS_KEY });
    void qc.invalidateQueries({ queryKey: ['assistant'] });
  };
  const failed = (e: unknown) => toast.error(e instanceof ApiError ? e.message : t('messengers.failed'));
  const bot = settings?.telegram ?? null;
  const connect = useMutation({
    mutationFn: () => api.put<MessengersSettingsView>('/messengers/telegram', { token: token.trim(), mode: bot?.mode ?? 'polling' }),
    onSuccess: (next) => { setToken(''); toast(t('messengers.connected')); done(next); },
    onError: failed,
  });
  const change = useMutation({
    mutationFn: (what: { mode: MessengerMode } | { showAmounts: boolean }) =>
      api.patch<MessengersSettingsView>('mode' in what ? '/messengers/telegram' : '/messengers/settings', what),
    onSuccess: done,
    onError: failed,
  });
  const disconnect = useMutation({
    mutationFn: () => api.del<MessengersSettingsView>('/messengers/telegram'),
    onSuccess: (next) => { setLeaving(false); toast(t('messengers.disconnected')); done(next); },
    onError: failed,
  });

  const form = (
    <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); if (token.trim()) connect.mutate(); }}>
      <Field label={t(bot ? 'messengers.newToken' : 'messengers.token')} className="w-96 max-w-full">
        <Input type="password" autoComplete="off" spellCheck={false} value={token} maxLength={120} placeholder="123456789:AAE…" onChange={(e) => setToken(e.target.value)} />
      </Field>
      <Button type="submit" size="sm" variant={bot ? 'outline' : 'default'} disabled={!token.trim() || connect.isPending}>
        {connect.isPending && <Spinner className="h-3 w-3" />}
        {t(connect.isPending ? 'messengers.connecting' : bot ? 'messengers.replace' : 'messengers.connect')}
      </Button>
    </form>
  );

  return (
    <section className="mt-10" aria-labelledby="agents-messengers">
      <SubHead title={<span id="agents-messengers">{t('messengers.title')}</span>} desc={t('messengers.desc')} />
      {!settings ? <Skeleton className="h-24 w-full" /> : !bot ? (
        <RowList className="space-y-4 px-3 py-3">
          <ol className="list-decimal space-y-1 pl-4 text-[13px]">
            <li>{withLink(t('messengers.step1'), <a href="https://t.me/BotFather" target="_blank" rel="noreferrer noopener" className={link}>@BotFather</a>)}</li>
            <li>{t('messengers.step2')}</li>
            <li>{t('messengers.step3')}</li>
          </ol>
          {form}
          <p className="text-xs text-muted-foreground">{t('messengers.whichBot')} {t('messengers.privacy')}</p>
        </RowList>
      ) : (
        <RowList className="space-y-4 px-3 py-3">
          <div className="flex items-start gap-3">
            <Send size={16} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="break-words text-[13px] font-medium">
                Telegram · {bot.bot.name} <a href={bot.bot.url} target="_blank" rel="noreferrer noopener" className="font-normal text-muted-foreground hover:underline">@{bot.bot.username}</a>
              </div>
              <Health bot={bot} />
              <p className="mt-0.5 text-xs text-muted-foreground">{bot.linkedPeople ? t('messengers.people').replace('{n}', String(bot.linkedPeople)) : t('messengers.people.0')}</p>
            </div>
          </div>
          <div className="flex items-start gap-3 border-t border-border pt-3">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium">{t('messengers.amounts')}</div>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('messengers.amountsHint')} {t('messengers.never')}</p>
            </div>
            <Switch checked={settings.showAmounts} disabled={change.isPending} onChange={(showAmounts) => change.mutate({ showAmounts })} label={t('messengers.amounts')} />
          </div>
          <Disclosure label={t('messengers.setup')} className="border-t border-border pt-2">
            <div className="space-y-4 pb-1 pt-2">
              <div>
                <Field label={t('messengers.mode')} className="w-72 max-w-full">
                  <Select className="w-full" value={bot.mode} disabled={change.isPending} onChange={(e) => change.mutate({ mode: e.target.value as MessengerMode })}>
                    <option value="polling">{t('messengers.mode.polling')}</option>
                    <option value="webhook" disabled={!settings.webhookUrl}>{t('messengers.mode.webhook')}</option>
                  </Select>
                </Field>
                <p className="mt-1 text-xs text-muted-foreground">{t('messengers.modeHint')}{!settings.webhookUrl && ` ${t('messengers.noWebhook')}`}</p>
              </div>
              {form}
              <p className="text-xs text-muted-foreground">{t('messengers.whichBot')} {t('messengers.privacy')}</p>
              <Button size="sm" variant="outline" onClick={() => setLeaving(true)}>{t('messengers.disconnect')}</Button>
            </div>
          </Disclosure>
          <ConfirmDialog
            open={leaving} onClose={() => setLeaving(false)} onConfirm={() => disconnect.mutate()} pending={disconnect.isPending} danger
            title={t('messengers.disconnectTitle').replace('{bot}', bot.bot.username)} body={t('messengers.disconnectBody')} confirmLabel={t('messengers.disconnect')}
          />
        </RowList>
      )}
    </section>
  );
}

/** Whether the bot works, in words; what Telegram said when it does not. */
function Health({ bot }: { bot: MessengerConnectionView }) {
  const t = useT();
  const ok = bot.health === 'ok';
  const words = !ok ? t(`messengers.health.${bot.health === 'refused' && bot.mode === 'webhook' ? 'refusedWebhook' : bot.health}`)
    : bot.mode === 'webhook' ? t('messengers.health.webhook')
      : bot.lastSeenAt ? t('messengers.health.ok').replace('{when}', fmtRelative(bot.lastSeenAt)) : t('messengers.health.waiting');
  const Icon = ok ? CircleCheck : CircleAlert;
  return (
    <p role={ok ? undefined : 'status'} className={cn('mt-0.5 flex items-start gap-1.5 text-xs', ok ? 'text-muted-foreground' : 'text-foreground')}>
      <Icon size={13} aria-hidden className={cn('mt-px shrink-0', ok ? 'text-success' : 'text-warning')} />
      <span>{words}{!ok && bot.lastError && <span className="block text-muted-foreground">{t('messengers.said').replace('{error}', bot.lastError)}</span>}</span>
    </p>
  );
}

/** The sentence with `node` where it says {link}. */
function withLink(text: string, node: ReactNode): ReactNode {
  const [before, after] = text.split('{link}');
  return <>{before}{node}{after}</>;
}
