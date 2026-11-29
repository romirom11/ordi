/**
 * The button on a record page that opens the assistant about this record
 * (plan 2026-11-28-001, R22, R26). Mounting it names the page, so "here" in
 * a message means this record; it renders nothing for someone without
 * `assistant.use`.
 */
import { Sparkles } from 'lucide-react';
import { useCan } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import type { AssistantPageRef } from '../../lib/queries';
import { MOD } from '../../lib/shortcuts';
import { Button, Kbd, Tooltip } from '../ui';
import { useAssistant, useAssistantPage } from './AssistantContext';

export function AskAssistantButton({ page }: { page: AssistantPageRef }) {
  const t = useT();
  const can = useCan();
  const ctx = useAssistant();
  useAssistantPage(can('assistant.use') ? page : null);
  if (!ctx || !can('assistant.use')) return null;
  return (
    <Tooltip label={<span className="flex items-center gap-1.5">{t('assistant.ask', 'Ask the assistant')} <Kbd>{MOD}</Kbd><Kbd>J</Kbd></span>} side="bottom">
      <Button size="xs" variant="ghost" aria-label={t('assistant.ask', 'Ask the assistant')} onClick={() => ctx.open()}>
        <Sparkles size={14} />
      </Button>
    </Tooltip>
  );
}
