/** The status of an invoice or a quote: its words and its colour, the same in the lists and on the document's page. */
import { useT, extendDict } from '../../lib/i18n';
import { cn } from '../ui';

extendDict({
  en: {
    'finance.status.draft': 'Draft',
    'finance.status.sent': 'Sent',
    'finance.status.viewed': 'Viewed',
    'finance.status.partially_paid': 'Partially paid',
    'finance.status.paid': 'Paid',
    'finance.status.canceled': 'Canceled',
    'finance.status.overdue': 'Overdue',
    'finance.status.accepted': 'Accepted',
    'finance.status.declined': 'Declined',
    'finance.status.expired': 'Expired',
    'finance.status.open': 'Open',
  },
  uk: {
    'finance.status.draft': 'Чернетка',
    'finance.status.sent': 'Надіслано',
    'finance.status.viewed': 'Переглянуто',
    'finance.status.partially_paid': 'Частково оплачено',
    'finance.status.paid': 'Оплачено',
    'finance.status.canceled': 'Скасовано',
    'finance.status.overdue': 'Прострочено',
    'finance.status.accepted': 'Прийнято',
    'finance.status.declined': 'Відхилено',
    'finance.status.expired': 'Термін минув',
    'finance.status.open': 'Відкрито',
  },
});

type Tone = 'faint' | 'primary' | 'success' | 'warning' | 'destructive';
const STATUS_TONE: Record<string, Tone> = {
  draft: 'faint', open: 'primary', sent: 'primary', viewed: 'primary',
  partially_paid: 'warning', paid: 'success', accepted: 'success',
  canceled: 'faint', declined: 'destructive', expired: 'faint', overdue: 'destructive',
};
const TONE_CLASS: Record<Tone, string> = {
  faint: 'bg-muted text-muted-foreground',
  primary: 'bg-primary/15 text-primary',
  success: 'bg-success/15 text-success',
  warning: 'bg-warning/15 text-warning',
  destructive: 'bg-destructive/15 text-destructive',
};
const toneClass = (status: string) => TONE_CLASS[STATUS_TONE[status] ?? 'faint'];

export function StatusPill({ status, overdue }: { status?: string | null; overdue?: boolean }) {
  const t = useT();
  const key = overdue ? 'overdue' : status ?? 'draft';
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium', toneClass(key))}>
      {overdue && <span className="h-1.5 w-1.5 rounded-full bg-destructive" />}
      {t(`finance.status.${key}`, key.replace('_', ' '))}
    </span>
  );
}

/** Off the table: the workspace's own colour would hide that. */
const CLOSED = ['canceled', 'declined', 'expired'];

/** The status beside a document's number, in the accent colour its PDF has when the workspace set one. */
export function DocumentStatus({ status, accent }: { status?: string | null; accent?: string }) {
  const t = useT();
  const key = status ?? 'draft';
  const branded = !!accent && !CLOSED.includes(key);
  return (
    <span
      className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium', !branded && toneClass(key))}
      style={branded ? { backgroundColor: accent + '22', color: accent } : undefined}
    >{t(`finance.status.${key}`, key.replace('_', ' '))}</span>
  );
}
