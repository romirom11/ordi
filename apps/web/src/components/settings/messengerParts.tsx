/** What the cards of the messengers share (MessengersCard, SlackMessenger). */
import type { ReactNode } from 'react';
import { CircleAlert, CircleCheck } from 'lucide-react';
import { MESSENGER_NAMES, type MessengerConnectionView } from '@ordi/shared';
import { useT } from '../../lib/i18n';
import { cn, fmtRelative } from '../ui';

export const textLink = 'text-foreground underline underline-offset-2 hover:no-underline';

/** The sentence with `node` where it says {link}. */
export function withLink(text: string, node: ReactNode): ReactNode {
  const [before, after] = text.split('{link}');
  return <>{before}{node}{after}</>;
}

/** Whether the bot works, in words; what the messenger said when it does not. */
export function Health({ bot }: { bot: MessengerConnectionView }) {
  const translate = useT();
  const t = (key: string) => translate(key).replaceAll('{name}', MESSENGER_NAMES[bot.provider]);
  const ok = bot.health === 'ok';
  const words = !ok ? t(`messengers.health.${bot.health !== 'refused' ? bot.health : bot.provider === 'slack' ? 'refusedSlack' : bot.mode === 'webhook' ? 'refusedWebhook' : 'refused'}`)
    : bot.mode === 'webhook' ? t('messengers.health.webhook')
      : bot.lastSeenAt ? t('messengers.health.ok').replace('{when}', fmtRelative(bot.lastSeenAt)) : t('messengers.health.waiting');
  const Icon = ok ? CircleCheck : CircleAlert;
  return (
    <p role={ok ? undefined : 'status'} className={cn('mt-0.5 flex items-start gap-1.5 text-xs', ok ? 'text-muted-foreground' : 'text-foreground')}>
      <Icon size={13} aria-hidden className={cn('mt-px shrink-0', ok ? 'text-success' : 'text-warning')} />
      <span>{words}{!ok && bot.lastError && <span className="block text-muted-foreground">{(bot.provider === 'slack' ? '{error}' : t('messengers.said')).replace('{error}', bot.lastError)}</span>}</span>
    </p>
  );
}
