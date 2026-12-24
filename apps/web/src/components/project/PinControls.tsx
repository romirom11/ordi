/** Pinning a project to the left menu: the button on a row or header, and the entry in its menus. */
import type { ReactNode } from 'react';
import { Pin, PinOff } from 'lucide-react';
import { useNavProjects, useSetPin } from '../../lib/projectNav';
import { extendDict, useT } from '../../lib/i18n';
import { toast } from '../overlays';
import { IconButton, Tooltip, cn } from '../ui';

extendDict({
  en: { 'projects.pin': 'Pin to the menu', 'projects.unpin': 'Unpin from the menu' },
  uk: { 'projects.pin': 'Закріпити в меню', 'projects.unpin': 'Відкріпити з меню' },
});

export function useProjectPin(projectId: string): { pinned: boolean; label: string; icon: ReactNode; toggle: () => void } {
  const t = useT();
  const pinned = typeof useNavProjects().data?.find((p) => p.id === projectId)?.pinned === 'number';
  const setPin = useSetPin();
  return {
    pinned,
    label: t(pinned ? 'projects.unpin' : 'projects.pin'),
    icon: pinned ? <PinOff size={15} /> : <Pin size={15} />,
    toggle: () => setPin.mutate({ id: projectId, to: pinned ? null : 'last' }, { onError: () => toast.error(t('common.saveFailed')) }),
  };
}

export function PinButton({ projectId, name, quiet = false, className }: {
  projectId: string; name: string;
  /** Shown on hover until the project is pinned, on a device that has hover. */
  quiet?: boolean; className?: string;
}) {
  const { pinned, label, toggle } = useProjectPin(projectId);
  return (
    <Tooltip label={label} side="top">
      <IconButton
        size="sm"
        type="button"
        aria-label={`${label}: ${name}`}
        aria-pressed={pinned}
        onClick={toggle}
        className={cn(
          pinned ? 'text-primary' : 'text-faint',
          quiet && !pinned && 'opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100',
          className,
        )}
      >
        <Pin size={14} className={cn(pinned && 'fill-current')} />
      </IconButton>
    </Tooltip>
  );
}
