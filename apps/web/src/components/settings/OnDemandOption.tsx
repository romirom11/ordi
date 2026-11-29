/**
 * The "Load tools on demand" checkbox, wherever ordi hands out its MCP
 * address: Profile → Connections → Connect a client, and the token dialog of
 * an agent that connects from outside. Checked, the address carries
 * `?tools=on-demand` (see mcpClients.ts).
 */
import { Checkbox, cn } from '../ui';
import { useT, extendDict } from '../../lib/i18n';

extendDict({
  en: {
    'mcp.onDemand': 'Load tools on demand',
    'mcp.onDemandHint': 'For clients that list every tool up front, such as Codex and Cursor; Claude Code and claude.ai already load tools on demand, so connect them without it.',
  },
  uk: {
    'mcp.onDemand': 'Завантажувати інструменти на вимогу',
    'mcp.onDemandHint': 'Для клієнтів, які одразу отримують усі інструменти, як-от Codex і Cursor; Claude Code і claude.ai уже завантажують інструменти на вимогу, тож підключайте їх без цього.',
  },
});

export function OnDemandOption({ checked, onChange, className }: { checked: boolean; onChange: (checked: boolean) => void; className?: string }) {
  const t = useT();
  return (
    <label className={cn('flex cursor-pointer items-start gap-2 text-[13px]', className)}>
      <span className="mt-0.5"><Checkbox checked={checked} onChange={onChange} /></span>
      <span>
        <span className="block">{t('mcp.onDemand')}</span>
        <span className="mt-0.5 block text-xs text-muted-foreground">{t('mcp.onDemandHint')}</span>
      </span>
    </label>
  );
}
