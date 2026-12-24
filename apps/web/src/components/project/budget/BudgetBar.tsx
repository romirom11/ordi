/** One part of a budget at a glance: the bar, and the sentence under it. */
import { AlertTriangle, CircleAlert } from 'lucide-react';
import { useT } from '../../../lib/i18n';
import { cn } from '../../ui';
import { sentence, type Part } from './words';

const TONE = {
  ok: { text: 'text-foreground', fill: 'bg-primary', ahead: 'bg-primary/30' },
  high: { text: 'text-foreground', fill: 'bg-warning', ahead: 'bg-warning/30' },
  forecast_over: { text: 'text-warning', fill: 'bg-warning', ahead: 'bg-warning/30' },
  used_up: { text: 'text-destructive', fill: 'bg-destructive', ahead: 'bg-destructive/30' },
} as const;

/** The sentence, with a sign beside the colour when it is not enough. */
export function Says({ part, text, className }: { part: Part; text?: string; className?: string }) {
  const t = useT();
  const Icon = part.state === 'used_up' ? CircleAlert : part.state === 'forecast_over' ? AlertTriangle : null;
  return (
    <span className={cn('flex items-start gap-1.5 text-[13px]', TONE[part.state].text, className)}>
      {Icon && <Icon size={14} className="mt-[3px] shrink-0" aria-hidden />}
      <span className="min-w-0">{text ?? sentence(part, t)}</span>
    </span>
  );
}

/** Used, then what the forecast adds. When that is more than there is, a line stands where the budget ends. */
export function BudgetBar({ part }: { part: Part }) {
  const budget = part.budget!;
  const end = Math.max(part.forecast ?? 0, part.used);
  const scale = Math.max(budget, end);
  const at = (n: number) => `${(n / scale) * 100}%`;
  const tone = TONE[part.state];
  return (
    <span className="relative block py-0.5" aria-hidden>
      <span className="relative block h-2 overflow-hidden rounded-full bg-muted">
        <span className={cn('absolute inset-y-0 left-0', tone.ahead)} style={{ width: at(end) }} />
        <span className={cn('absolute inset-y-0 left-0 rounded-r-full', tone.fill)} style={{ width: at(part.used) }} />
      </span>
      {scale > budget && <span className="absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-1 ring-card" style={{ left: at(budget) }} />}
    </span>
  );
}
