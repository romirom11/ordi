/**
 * Small pieces the Content section shares: the icon of a network and the
 * chip input the brand card's lists (bans, never-mention) are edited with.
 */
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AtSign, Facebook, Instagram, Linkedin, Music2, Send, Twitter, Youtube, X } from 'lucide-react';
import { cn } from '../ui';
import { useT } from '../../lib/i18n';
import { fill } from './i18n';
import { api } from '../../lib/api';
import { useMe } from '../../lib/auth';
import type { ProjectOption } from '../../lib/projectRoles';
import { brandProjects } from './brandProjects';
import type { ContentBrand } from '../../lib/queries';

/* A SearchSelect in a Content toolbar (the media library's Upload to): a
 * long brand truncates instead of stretching the row. */
export const FILTER_PILL = 'max-w-[14rem]';

/**
 * The projects where the user may create a brand (`member`) or move one to
 * (`admin`), by their effective role (brandProjects.ts). `loading` while the
 * project list is on its way; `all` is every project the user sees.
 */
export function useBrandProjects(minRole: 'member' | 'admin'): { projects: ProjectOption[]; all: ProjectOption[]; loading: boolean } {
  const me = useMe();
  const q = useQuery<ProjectOption[]>({
    queryKey: ['projects'],
    queryFn: () => api.get<{ data: ProjectOption[] }>('/projects').then((r) => r.data),
  });
  const projects = useMemo(() => brandProjects(me, q.data ?? [], minRole), [me, q.data, minRole]);
  return { projects, all: q.data ?? [], loading: q.isLoading };
}

/** The icon of a network kind (CONTENT_NETWORK_KINDS); anything else reads as a handle. */
export function NetworkIcon({ kind, size = 13, className }: { kind: string; size?: number; className?: string }) {
  const props = { size, className: cn('shrink-0', className), 'aria-hidden': true } as const;
  switch (kind) {
    case 'x': return <Twitter {...props} />;
    case 'linkedin': return <Linkedin {...props} />;
    case 'instagram': return <Instagram {...props} />;
    case 'telegram': return <Send {...props} />;
    case 'facebook': return <Facebook {...props} />;
    case 'youtube': return <Youtube {...props} />;
    case 'tiktok': return <Music2 {...props} />;
    default: return <AtSign {...props} />;
  }
}

/**
 * Accounts as picker options: the network's icon, the handle and the network,
 * led by the brand's name where accounts of several brands are offered, so a
 * search for either finds it.
 */
export function accountOptions(accounts: { brand?: Pick<ContentBrand, 'name'>; account: ContentBrand['accounts'][number] }[]) {
  return accounts.map(({ brand, account }) => ({
    value: account.id,
    label: brand ? `${brand.name} · ${account.handle}` : account.handle,
    hint: account.network.name,
    icon: <NetworkIcon kind={account.network.kind} size={14} />,
  }));
}

/** A brand's colour as a dot: data, not theme, so it is the one raw colour here. */
export function BrandDot({ color, size = 10 }: { color: string; size?: number }) {
  return <span aria-hidden className="inline-block shrink-0 rounded-full" style={{ width: size, height: size, background: color }} />;
}

/**
 * A list of short strings as chips. Enter or a comma adds what was typed,
 * Backspace on an empty field takes the last chip back; duplicates are
 * ignored without regard to case, as the API drops them.
 */
export function ChipInput({ value, onChange, placeholder, disabled, ariaLabel, mono }: {
  value: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
  ariaLabel: string;
  /** Show the chips in a monospace face: symbols read better there. */
  mono?: boolean;
}) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const add = (raw: string) => {
    const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const next = [...value];
    for (const p of parts) if (!next.some((x) => x.toLowerCase() === p.toLowerCase())) next.push(p);
    onChange(next);
    setDraft('');
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add(draft);
    } else if (e.key === 'Backspace' && !draft && value.length) {
      e.preventDefault();
      setDraft(value[value.length - 1]!);
      onChange(value.slice(0, -1));
    }
  };
  if (disabled) {
    return (
      <div className="flex min-h-8 flex-wrap items-center gap-1">
        {value.length ? value.map((v) => <Chip key={v} mono={mono}>{v}</Chip>) : <span className="text-xs text-faint">–</span>}
      </div>
    );
  }
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-1 rounded-md border border-border bg-background px-1.5 py-1 focus-within:ring-2 focus-within:ring-ring/30">
      {value.map((v) => (
        <Chip key={v} mono={mono} removeLabel={fill(t('content.removeChip'), { value: v })} onRemove={() => onChange(value.filter((x) => x !== v))}>{v}</Chip>
      ))}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        onBlur={() => add(draft)}
        placeholder={value.length ? undefined : placeholder}
        aria-label={ariaLabel}
        className="h-6 min-w-[8rem] flex-1 bg-transparent px-1 text-[13px] outline-none placeholder:text-faint"
      />
    </div>
  );
}

function Chip({ children, onRemove, removeLabel, mono }: { children: ReactNode; onRemove?: () => void; removeLabel?: string; mono?: boolean }) {
  return (
    <span className={cn('inline-flex max-w-full items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs', mono && 'font-mono')}>
      <span className="truncate">{children}</span>
      {onRemove && (
        <button type="button" onClick={onRemove} className="text-faint transition-colors hover:text-foreground" aria-label={removeLabel}>
          <X size={11} />
        </button>
      )}
    </span>
  );
}
