/**
 * The round button that opens the assistant: one, at the bottom right of
 * every page, gone while the assistant is open. It says what the assistant is
 * doing without opening it: at work, a new answer, an approval waiting.
 *
 * It leaves room for what it could cover: a list's last rows (`.launcher-gap`),
 * the floating view controls and the toasts move over for it (index.css). Over
 * a side panel, which covers it, SidePanel draws a second one beside the panel.
 */
import { Sparkles } from 'lucide-react';
import { extendDict, useT } from '../../lib/i18n';
import { MOD } from '../../lib/shortcuts';
import { Kbd, Tooltip, cn } from '../ui';
import { useAssistant } from './AssistantContext';

extendDict({
  en: {
    'assistant.ask': 'Ask the assistant',
    'assistant.setUp': 'Set up the assistant',
    'assistant.news.working': 'The assistant is working',
    'assistant.news.answer': 'The assistant has a new answer',
    'assistant.news.approval': 'The assistant waits for your approval',
  },
  uk: {
    'assistant.ask': 'Запитати асистента',
    'assistant.setUp': 'Налаштувати асистента',
    'assistant.news.working': 'Асистент працює',
    'assistant.news.answer': 'Асистент відповів',
    'assistant.news.approval': 'Асистент чекає на ваше погодження',
  },
});

/** Marks the button, so closing the assistant can hand focus back to it. */
export const LAUNCHER_ATTR = 'data-assistant-launcher';

export function AssistantLauncher({ beside = 'page' }: { beside?: 'page' | 'panel' }) {
  const t = useT();
  const ctx = useAssistant();
  if (!ctx?.launcherShown) return null;
  const { state, count } = ctx.news;
  const label = ctx.needsSetup ? t('assistant.setUp') : t(state === 'idle' ? 'assistant.ask' : `assistant.news.${state}`);
  return (
    <div className={cn('assistant-launcher', beside === 'page' ? 'absolute z-30' : 'relative hidden shrink-0 self-end lg:block')}>
      {beside === 'page' && <span role="status" className="sr-only">{state === 'answer' || state === 'approval' ? label : ''}</span>}
      <Tooltip side="top" label={<span className="flex items-center gap-1.5">{label} <Kbd>{MOD}</Kbd><Kbd>J</Kbd></span>}>
        <button
          type="button"
          {...{ [LAUNCHER_ATTR]: '' }}
          data-state={state}
          aria-label={label}
          onClick={() => ctx.open()}
          className={cn(
            'anim-pop-in relative grid h-11 w-11 place-items-center rounded-full border border-border bg-elevated text-primary shadow-pop',
            'transition-colors duration-150 hover:border-border-strong hover:bg-muted',
          )}
        >
          <Sparkles size={18} aria-hidden />
          {state === 'working' && (
            <span aria-hidden className="absolute -inset-px animate-spin rounded-full border-2 border-transparent border-t-current motion-reduce:animate-none motion-reduce:border-current" />
          )}
          {state === 'answer' && <span aria-hidden className="absolute right-0 top-0 h-3 w-3 rounded-full border-2 border-elevated bg-current" />}
          {state === 'approval' && (
            <span aria-hidden className="absolute -right-1 -top-1 grid h-5 min-w-5 place-items-center rounded-full border-2 border-elevated bg-warning px-1 text-[10px] font-semibold tabular-nums text-background">
              {count > 9 ? '9+' : count}
            </span>
          )}
        </button>
      </Tooltip>
    </div>
  );
}
