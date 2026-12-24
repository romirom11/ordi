import { clsx } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';
import { forwardRef, Fragment, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { Bot, ChevronDown, ChevronRight } from 'lucide-react';
import { usePageTitle } from '../lib/tabs';
import { Link } from '../lib/router';
import { resolveFileSrc } from '../lib/uploads';
import { appLocale, formatDay } from '../lib/dates';

/*
 * tailwind-merge, so a class a caller passes beats the component's own of the
 * same kind: `<Input className="w-40" />` is 160px wide, not the base
 * `w-full`. Plain clsx kept both, and whichever Tailwind happened to emit last
 * in the stylesheet won – usually the base. The theme's own names are taught
 * here (tailwind.config.js), so they are merged with their kind instead of
 * being mistaken for another: `shadow-pop` is a shadow, not a shadow colour.
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      shadow: [{ shadow: ['pop', 'modal'] }],
      ease: [{ ease: ['smooth-out', 'bounce'] }],
    },
  },
});

export function cn(...args: Parameters<typeof clsx>): string {
  return twMerge(clsx(...args));
}

/* ───────────────────────── Buttons ───────────────────────── */

export type ButtonVariant = 'default' | 'primary' | 'outline' | 'ghost' | 'destructive';

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant; size?: 'xs' | 'sm' | 'md';
}>(function Button({ variant = 'default', size = 'md', className, ...props }, ref) {
  return (
    <button
      ref={ref}
      className={cn(
        'ui-btn inline-flex select-none items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium',
        'transition-all duration-150 ease-smooth-out active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50',
        size === 'xs' ? 'h-6 px-2 text-xs' : size === 'sm' ? 'h-7 px-2.5 text-[13px]' : 'h-8 px-3 text-[13px]',
        (variant === 'default' || variant === 'primary') &&
          'bg-[hsl(var(--action))] text-primary-foreground shadow-sm hover:bg-[hsl(var(--action-hover))]',
        variant === 'outline' && 'border border-border bg-card text-foreground hover:bg-muted hover:border-border-strong',
        variant === 'ghost' && 'text-muted-foreground hover:bg-muted hover:text-foreground',
        variant === 'destructive' && 'bg-[hsl(var(--destructive-action))] text-destructive-foreground hover:bg-[hsl(var(--destructive-action-hover))]',
        className,
      )}
      {...props}
    />
  );
});

export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { size?: 'sm' | 'md' }>(
  function IconButton({ className, size = 'md', ...props }, ref) {
    return (
      <button
        ref={ref}
        className={cn(
          'ui-icon-btn inline-flex shrink-0 items-center justify-center rounded-md text-muted-foreground',
          'transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50',
          size === 'sm' ? 'h-6 w-6' : 'h-7 w-7',
          className,
        )}
        {...props}
      />
    );
  },
);

/* ───────────────────────── Form controls ───────────────────────── */

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...props }, ref) {
  return (
    <input
      ref={ref}
      className={cn(
        'h-8 w-full rounded-md border border-input bg-transparent px-2.5 text-[13px] outline-none',
        'transition-colors duration-150 placeholder:text-faint',
        'hover:border-border-strong focus:border-ring focus:ring-2 focus:ring-ring',
        className,
      )}
      {...props}
    />
  );
});

export function Textarea({ className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        'w-full rounded-md border border-input bg-transparent px-2.5 py-2 text-[13px] outline-none',
        'transition-colors duration-150 placeholder:text-faint',
        'hover:border-border-strong focus:border-ring focus:ring-2 focus:ring-ring',
        className,
      )}
      {...props}
    />
  );
}

export function Select({ className, children, ...props }: SelectHTMLAttributes<HTMLSelectElement> & { children: ReactNode }) {
  return (
    <select
      className={cn(
        'h-8 cursor-pointer rounded-md border border-input bg-transparent px-2 text-[13px] outline-none',
        'transition-colors duration-150 hover:border-border-strong focus:border-ring focus:ring-2 focus:ring-ring [&>option]:bg-elevated',
        className,
      )}
      {...props}
    >
      {children}
    </select>
  );
}

export function Switch({ checked, onChange, disabled, label }: {
  checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'ui-switch relative inline-flex h-[18px] w-[30px] shrink-0 items-center rounded-full transition-colors duration-150',
        checked ? 'bg-primary' : 'bg-border-strong',
        disabled && 'pointer-events-none opacity-50',
      )}
    >
      <span
        className="absolute left-[2px] h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform"
        style={{ transform: checked ? 'translateX(12px)' : 'translateX(0)', transitionDuration: 'var(--duration-medium)', transitionTimingFunction: 'var(--ease-bounce)' }}
      />
    </button>
  );
}

/** Animated checkbox – box fills, then the checkmark path draws (transitions.dev №25). */
export function Checkbox({ checked, onChange, disabled, ariaLabel }: { checked: boolean; onChange?: (v: boolean) => void; disabled?: boolean; ariaLabel?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={(e) => { e.stopPropagation(); onChange?.(!checked); }}
      className={cn(
        'ui-check grid h-4 w-4 shrink-0 place-items-center rounded border transition-colors duration-150',
        checked ? 'border-primary bg-primary' : 'border-border-strong bg-transparent hover:border-primary/60',
        disabled && 'pointer-events-none opacity-50',
      )}
    >
      <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden>
        <path
          d="M2.5 6.5L5 9L9.5 3.5"
          stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
          style={{
            strokeDasharray: 12,
            strokeDashoffset: checked ? 0 : 12,
            transition: 'stroke-dashoffset var(--duration-medium) var(--ease-smooth-out)',
          }}
        />
      </svg>
    </button>
  );
}

/* ───────────────────────── Layout / surfaces ───────────────────────── */

export function Card({ className, children, onClick }: { className?: string; children: ReactNode; onClick?: () => void }) {
  return (
    <div
      onClick={onClick}
      className={cn(
        'rounded-lg border border-border bg-card text-card-foreground',
        onClick && 'cursor-pointer transition-colors duration-150 hover:border-border-strong',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function Badge({ children, color, className }: { children: ReactNode; color?: string; className?: string }) {
  return (
    <span
      className={cn('inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium', !color && 'bg-muted text-muted-foreground', className)}
      style={color ? { backgroundColor: `color-mix(in srgb, ${color} 15%, transparent)`, color: `color-mix(in srgb, ${color} 35%, hsl(var(--foreground)))` } : undefined}
    >
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-border bg-muted px-1 font-sans text-[10px] font-medium text-muted-foreground">
      {children}
    </kbd>
  );
}

/** Breadcrumb trail – 13px links separated by chevrons; last item is the current page. */
export interface BreadcrumbItem { label: ReactNode; to?: string; icon?: ReactNode }

export function Breadcrumbs({ items, className }: { items: BreadcrumbItem[]; className?: string }) {
  // A lone crumb for the current page only repeats the page title – render
  // trails, not echoes. A lone parent link is a real trail, so it stays.
  if (items.length === 0 || (items.length === 1 && !items[0]!.to)) return null;
  return (
    <nav aria-label="Breadcrumb" className={cn('flex min-w-0 items-center gap-1 text-[13px]', className)}>
      {items.map((it, i) => {
        const inner = (
          <>
            {it.icon && <span className="shrink-0 [&>svg]:block">{it.icon}</span>}
            <span className="truncate">{it.label}</span>
          </>
        );
        return (
          <Fragment key={i}>
            {i > 0 && <ChevronRight size={12} className="shrink-0 text-faint" aria-hidden />}
            {it.to ? (
              <Link
                to={it.to}
                className="flex min-w-0 items-center gap-1 text-muted-foreground transition-colors duration-150 hover:text-foreground"
              >
                {inner}
              </Link>
            ) : (
              <span className="flex min-w-0 items-center gap-1 font-medium text-foreground">{inner}</span>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}

/** The one standard page content container – pages wrap their body in this. */
export function PageBody({ children, width = 'default', className, style }: {
  children: ReactNode; width?: 'default' | 'wide' | 'full'; className?: string; style?: CSSProperties;
}) {
  return (
    <div
      style={style}
      className={cn(
        'launcher-gap w-full px-6 py-6',
        width === 'default' && 'mx-auto max-w-3xl',
        width === 'wide' && 'mx-auto max-w-5xl',
        className,
      )}
    >
      {children}
    </div>
  );
}

export function PageHeader({ title, actions, subtitle, breadcrumbs }: {
  title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; breadcrumbs?: ReactNode;
}) {
  // Name the active in-app tab after this page (no-op outside TabsProvider).
  usePageTitle(typeof title === 'string' ? title : undefined);
  return (
    <div className="flex min-h-[52px] flex-wrap items-center justify-between gap-3 border-b border-border px-6 py-2.5">
      <div className="min-w-0 flex-[1_1_10rem]">
        {breadcrumbs && <div className="mb-0.5 text-xs">{breadcrumbs}</div>}
        <h1 className="truncate text-[15px] font-semibold leading-tight">{title}</h1>
        {subtitle && <p className="truncate text-xs text-muted-foreground">{subtitle}</p>}
      </div>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>
    </div>
  );
}

export function EmptyState({ title, hint, action, icon }: { title: string; hint?: string; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="anim-fade-in flex flex-col items-center justify-center gap-1.5 py-16 text-center">
      {icon && <div className="mb-2 grid h-11 w-11 place-items-center rounded-xl border border-border bg-muted/50 text-muted-foreground">{icon}</div>}
      <p className="text-sm font-medium">{title}</p>
      {hint && <p className="max-w-sm text-[13px] text-muted-foreground">{hint}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

/**
 * Compact empty state for a section that lives inside a populated page. The
 * full EmptyState burns 16rem of vertical space – on a record page with six
 * sections that turns a fresh client into three screens of nothing.
 */
export function EmptySection({ icon, title, action }: { icon?: ReactNode; title: string; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-2.5 text-[13px] text-faint">
      {icon && <span className="shrink-0">{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {action}
    </div>
  );
}

/* ───────────────── Rail primitives (Linear-style property rows) ───────────────── */

/**
 * Labeled row: faint label on the left, control filling the rest.
 *
 * `wideLabel` widens the label column for blocks whose names the user writes.
 * 76px suits our own property names (the longest built-in label measures 87px)
 * but starves a custom field called "Дата наступного кроку", which needs 147px
 * and otherwise wraps to three lines beside a value column holding a dash.
 * 150px fits those names on one line and still leaves the control 130px, which
 * covers a select chip or a date picker; a longer name still wraps rather than
 * truncating, because a field's name is the one part you cannot guess.
 */
export function RailField({ label, children, wideLabel }: {
  label: string; children: ReactNode; wideLabel?: boolean;
}) {
  return (
    <div className="flex items-start gap-2 py-0.5">
      <span className={cn('shrink-0 pt-[7px] text-xs text-faint', wideLabel ? 'w-[150px]' : 'w-[76px]')}>{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** Full-width trigger chip that hovers, matching the task sidebar. */
export function RailChip({ children, empty, disabled, caret }: {
  children: ReactNode; empty?: boolean; disabled?: boolean; caret?: boolean;
}) {
  return (
    <span
      className={cn(
        'group flex min-h-7 w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-[13px]',
        'transition-colors duration-150',
        disabled ? 'cursor-default' : 'cursor-pointer hover:bg-muted',
        empty && 'text-faint',
      )}
    >
      {children}
      {caret && !disabled && (
        <ChevronDown size={13} className="ml-auto shrink-0 text-faint opacity-0 transition-opacity group-hover:opacity-100" />
      )}
    </span>
  );
}

/**
 * A span, not a div, because a spinner belongs next to text – inside a <p>, a
 * <button>, a label. A block element there is invalid HTML, and the parser
 * fixes it by closing the paragraph early: React's tree then disagrees with
 * the real DOM, and removing the spinner when the save finishes throws
 * NotFoundError. WebKit (the desktop app) crashes the page on it; Chromium
 * only warns, which is how "changing project visibility breaks the page"
 * reached a user before it reached a test.
 */
export function Spinner({ className }: { className?: string }) {
  return <span className={cn('inline-block h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-muted-foreground/40 border-t-foreground align-middle', className)} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton', className)} />;
}

/**
 * Fade + rise content in the moment it stops being a skeleton.
 *
 * The route entrance (Shell's .page-enter) fires while a page is still loading,
 * so the real data lands afterwards with no transition of its own – that snap
 * is what reads as a jolt even on a page that "has an animation". Pass
 * `when={!isLoading}` and the block animates exactly once, when it becomes
 * real; a later background refetch is latched out so nothing flickers.
 *
 * Give it a `key` instead (tabs, switched views) to replay on every remount.
 */
export function Reveal({ when = true, className, children, style }: {
  when?: boolean;
  className?: string;
  children: ReactNode;
  style?: CSSProperties;
}) {
  const revealed = useRef(false);
  if (when) revealed.current = true;
  return (
    <div className={cn(revealed.current && 'reveal-in', className)} style={style}>
      {children}
    </div>
  );
}

/* ───────────────────────── Avatars ───────────────────────── */

const AVATAR_HUES = [211, 262, 330, 16, 42, 152, 190, 280, 100];
function hueFor(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return AVATAR_HUES[Math.abs(h) % AVATAR_HUES.length]!;
}

/**
 * The marker that tells a human apart from an AI agent employee (R4). It rides
 * on the avatar itself, so every list, chip and comment that already renders a
 * face gets the distinction for free.
 */
function AgentMark({ size }: { size: number }) {
  const dot = Math.max(9, Math.round(size * 0.46));
  return (
    <span
      aria-hidden
      style={{ width: dot, height: dot }}
      className="pointer-events-none absolute -bottom-0.5 -right-0.5 grid place-items-center rounded-full border border-card bg-primary text-primary-foreground"
    >
      <Bot size={Math.max(6, Math.round(dot * 0.68))} strokeWidth={2.5} />
    </span>
  );
}

export function Avatar({ name, src, size = 20, className, agent }: {
  name?: string | null; src?: string | null; size?: number; className?: string;
  /** Render the AI agent marker over the avatar. */
  agent?: boolean;
}) {
  const initials = (name ?? '?')
    .split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';
  const hue = hueFor(name ?? '?');
  const style: CSSProperties = { width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.42)) };
  const face = src
    // Stored avatars are root-relative signed paths; in the desktop shell they
    // would resolve against tauri://localhost and silently render nothing.
    ? <img src={resolveFileSrc(src)} alt={name ?? ''} style={style} className={cn('shrink-0 rounded-full object-cover', className)} />
    : (
      <span
        style={{ ...style, backgroundColor: `hsl(${hue} 45% 38%)`, color: 'white' }}
        className={cn('grid shrink-0 select-none place-items-center rounded-full font-semibold leading-none', className)}
        title={name ?? undefined}
      >
        {initials}
      </span>
    );
  if (!agent) return face;
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {face}
      <AgentMark size={size} />
    </span>
  );
}

/** Overlapping avatar row with lift-on-hover (transitions.dev №11, simplified). */
export function AvatarGroup({ users, size = 20, max = 4 }: {
  users: { id: string; name?: string | null; avatar?: string | null; actorType?: string | null }[];
  size?: number; max?: number;
}) {
  const shown = users.slice(0, max);
  const rest = users.length - shown.length;
  return (
    <span className="flex items-center">
      {shown.map((u, i) => (
        <span
          key={u.id}
          className="rounded-full ring-2 ring-card transition-transform duration-[350ms] [transition-timing-function:var(--ease-bounce-strong)] hover:-translate-y-0.5 hover:scale-105 hover:duration-150 hover:[transition-timing-function:var(--ease-smooth-out)]"
          style={{ marginLeft: i === 0 ? 0 : -Math.round(size / 3), zIndex: i + 1 }}
        >
          <Avatar name={u.name} src={u.avatar} size={size} agent={u.actorType === 'agent'} />
        </span>
      ))}
      {rest > 0 && (
        <span
          style={{ width: size, height: size, marginLeft: -Math.round(size / 3), fontSize: Math.max(8, Math.round(size * 0.38)) }}
          className="z-10 grid place-items-center rounded-full bg-muted font-medium text-muted-foreground ring-2 ring-card"
        >
          +{rest}
        </span>
      )}
    </span>
  );
}

/* ───────────────────────── Status / priority icons (Linear-style) ───────────────────────── */

export const CATEGORY_COLOR: Record<string, string> = {
  backlog: '#8a8f98',
  todo: '#8a8f98',
  in_progress: '#f2c94c',
  done: '#5e6ad2',
  canceled: '#8a8f98',
};

/** Linear-style status circle: dashed=backlog, ring=todo, pie=in progress, check=done, ×=canceled. */
export function StatusIcon({ category, color, size = 14, className }: { category?: string; color?: string; size?: number; className?: string }) {
  const c = color || CATEGORY_COLOR[category ?? 'todo'] || '#8a8f98';
  const common = { width: size, height: size, viewBox: '0 0 14 14', className: cn('shrink-0', className) };
  switch (category) {
    case 'backlog':
      return (
        <svg {...common} aria-hidden>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke={c} strokeWidth="1.6" strokeDasharray="1.8 2.1" strokeLinecap="round" />
        </svg>
      );
    case 'in_progress':
      return (
        <svg {...common} aria-hidden>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke={c} strokeWidth="1.6" />
          <path d="M7 3.8 A3.2 3.2 0 0 1 7 10.2 Z" fill={c} />
        </svg>
      );
    case 'done':
      return (
        <svg {...common} aria-hidden>
          <circle cx="7" cy="7" r="6" fill={c} />
          <path d="M4.3 7.2 L6.2 9 L9.8 5.2" fill="none" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'canceled':
      return (
        <svg {...common} aria-hidden>
          <circle cx="7" cy="7" r="6" fill={c} />
          <path d="M5 5 L9 9 M9 5 L5 9" stroke="white" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    default: // todo
      return (
        <svg {...common} aria-hidden>
          <circle cx="7" cy="7" r="5.5" fill="none" stroke={c} strokeWidth="1.6" />
        </svg>
      );
  }
}

export const PRIORITY_META: Record<string, { label: string; color: string }> = {
  urgent: { label: 'Urgent', color: '#fc7840' },
  high: { label: 'High', color: '#8a8f98' },
  medium: { label: 'Medium', color: '#8a8f98' },
  low: { label: 'Low', color: '#8a8f98' },
  none: { label: 'No priority', color: '#8a8f98' },
};

/** Linear-style priority glyph: signal bars, orange “!” square for urgent, dash for none. */
export function PriorityIcon({ priority = 'none', size = 14, className }: { priority?: string; size?: number; className?: string }) {
  const common = { width: size, height: size, viewBox: '0 0 14 14', className: cn('shrink-0', className) };
  const gray = '#8a8f98';
  if (priority === 'urgent') {
    return (
      <svg {...common} aria-hidden>
        <rect x="1" y="1" width="12" height="12" rx="3" fill="#fc7840" />
        <path d="M7 3.6 V7.8 M7 9.8 v0.4" stroke="white" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    );
  }
  if (priority === 'none') {
    return (
      <svg {...common} aria-hidden>
        <path d="M2.5 7 h2 M6 7 h2 M9.5 7 h2" stroke={gray} strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  const active = priority === 'low' ? 1 : priority === 'medium' ? 2 : 3;
  return (
    <svg {...common} aria-hidden>
      <rect x="1.5" y="8" width="2.6" height="4" rx="1" fill={active >= 1 ? gray : 'none'} stroke={gray} strokeWidth={active >= 1 ? 0 : 1} opacity={active >= 1 ? 1 : 0.4} />
      <rect x="5.7" y="5.5" width="2.6" height="6.5" rx="1" fill={active >= 2 ? gray : 'none'} stroke={gray} strokeWidth={active >= 2 ? 0 : 1} opacity={active >= 2 ? 1 : 0.4} />
      <rect x="9.9" y="2.5" width="2.6" height="9.5" rx="1" fill={active >= 3 ? gray : 'none'} stroke={gray} strokeWidth={active >= 3 ? 0 : 1} opacity={active >= 3 ? 1 : 0.4} />
    </svg>
  );
}

/* ───────────────────────── Progress ───────────────────────── */

export function ProgressBar({ value, className, color }: { value: number; className?: string; color?: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className={cn('h-1.5 overflow-hidden rounded-full bg-muted', className)}>
      <div
        className="h-full origin-left rounded-full transition-transform duration-500 ease-smooth-out"
        style={{ width: '100%', transform: `scaleX(${pct / 100})`, backgroundColor: color ?? 'hsl(var(--primary))' }}
      />
    </div>
  );
}

/** Small circular progress (Linear-style project/cycle donut). */
export function ProgressRing({ value, size = 16, stroke = 2.5, color, className }: {
  value: number; size?: number; stroke?: number; color?: string; className?: string;
}) {
  const pct = Math.max(0, Math.min(100, value));
  const r = (size - stroke) / 2;
  const circ = 2 * Math.PI * r;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={cn('shrink-0 -rotate-90', className)} aria-hidden>
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="hsl(var(--border-strong))" strokeWidth={stroke} />
      <circle
        cx={size / 2} cy={size / 2} r={r} fill="none"
        stroke={color ?? 'hsl(var(--primary))'} strokeWidth={stroke} strokeLinecap="round"
        strokeDasharray={circ} strokeDashoffset={circ * (1 - pct / 100)}
        style={{ transition: 'stroke-dashoffset var(--duration-very-slow) var(--ease-smooth-out)' }}
      />
    </svg>
  );
}

/* ───────────────────────── Tooltip (portal, clamped to the viewport) ───────────────────────── */

/**
 * Rendered through a portal with fixed positioning: the old CSS-absolute
 * version was clipped by any overflow ancestor and by the viewport edge
 * (e.g. a phone-number tooltip on the rightmost column of a table).
 */
/** `label` null shows nothing: the child stays the same element while its tip comes and goes. */
export function Tooltip({ label, children, side = 'top', className = 'inline-flex' }: { label: ReactNode; children: ReactNode; side?: 'top' | 'bottom' | 'right'; className?: string }) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<CSSProperties>({ visibility: 'hidden' });

  useLayoutEffect(() => {
    if (!anchor) return;
    const tip = tipRef.current;
    if (!tip) return;
    const { width: tw, height: th } = tip.getBoundingClientRect();
    const GAP = 6;
    const PAD = 8;
    let top: number;
    let left: number;
    if (side === 'right') {
      top = anchor.top + anchor.height / 2 - th / 2;
      left = anchor.right + GAP;
      if (left + tw > window.innerWidth - PAD) left = anchor.left - tw - GAP; // flip to the left
    } else {
      left = anchor.left + anchor.width / 2 - tw / 2;
      top = side === 'bottom' ? anchor.bottom + GAP : anchor.top - th - GAP;
      if (top < PAD) top = anchor.bottom + GAP; // flip below
      if (top + th > window.innerHeight - PAD) top = anchor.top - th - GAP; // flip above
    }
    left = Math.min(Math.max(left, PAD), window.innerWidth - tw - PAD);
    top = Math.min(Math.max(top, PAD), window.innerHeight - th - PAD);
    setPos({ top, left });
  }, [anchor, side, label]);

  const show = (e: { currentTarget: Element }) => { if (label) setAnchor(e.currentTarget.getBoundingClientRect()); };
  const hide = () => { setAnchor(null); setPos({ visibility: 'hidden' }); };

  return (
    <span
      className={className}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      // A context menu opens at the pointer, which is where the tooltip is.
      onContextMenu={hide}
    >
      {children}
      {anchor && label && createPortal(
        <span
          ref={tipRef}
          role="tooltip"
          style={pos}
          className="anim-fade-in pointer-events-none fixed z-[70] whitespace-nowrap rounded-md bg-elevated px-2 py-1 text-xs text-foreground shadow-pop"
        >
          {label}
        </span>,
        document.body,
      )}
    </span>
  );
}

/* ─────────────── Tabs (the active tab is a filled item, like nav rows) ─────────────── */

export function Tabs<T extends string>({ tabs, value, onChange, className }: {
  tabs: { key: T; label: ReactNode; icon?: ReactNode }[]; value: T; onChange: (t: T) => void; className?: string;
}) {
  return (
    <nav className={cn('flex items-center gap-0.5', className)} role="tablist">
      {tabs.map((tb) => (
        <button
          key={tb.key}
          type="button"
          role="tab"
          aria-selected={value === tb.key}
          tabIndex={value === tb.key ? 0 : -1}
          onKeyDown={(e) => {
            const at = tabs.findIndex((item) => item.key === tb.key);
            const idx = e.key === 'ArrowRight' ? (at + 1) % tabs.length : e.key === 'ArrowLeft' ? (at - 1 + tabs.length) % tabs.length : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
            if (idx < 0) return;
            e.preventDefault();
            onChange(tabs[idx]!.key);
            (e.currentTarget.parentElement?.querySelectorAll('button')[idx] as HTMLButtonElement | undefined)?.focus();
          }}
          onClick={() => onChange(tb.key)}
          className={cn(
            'relative flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px] transition-colors duration-150',
            value === tb.key ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
          )}
        >
          {tb.icon} {tb.label}
        </button>
      ))}
    </nav>
  );
}

/** Segmented control with sliding pill (transitions.dev №16, CSS-grid variant). */
/**
 * A row of choices with a thumb that slides to the picked one. By default the
 * segments share the width equally. With `fit` each segment is as wide as its
 * label plus the same padding, so short and long names sit evenly spaced and
 * the control is only as wide as they are; where the screen is narrower than
 * that, it scrolls sideways instead of spilling out.
 */
export function SegmentedControl<T extends string>({ options, value, onChange, className, fit }: {
  options: { key: T; label: ReactNode; icon?: ReactNode; title?: string }[]; value: T; onChange: (v: T) => void; className?: string;
  fit?: boolean;
}) {
  const idx = Math.max(0, options.findIndex((o) => o.key === value));
  const root = useRef<HTMLDivElement>(null);
  // Segments of their own width: the thumb follows the picked one's box.
  const [box, setBox] = useState<{ left: number; width: number } | null>(null);
  // Scrolled sideways, the side with more segments beyond it fades out, so
  // a cut-off label reads as "more this way" rather than as a broken control.
  const [edges, setEdges] = useState({ start: false, end: false });
  const measureEdges = () => {
    const el = root.current;
    if (!el) return;
    const next = { start: el.scrollLeft > 1, end: el.scrollLeft + el.clientWidth < el.scrollWidth - 1 };
    setEdges((e) => (e.start === next.start && e.end === next.end ? e : next));
  };
  useLayoutEffect(() => {
    if (!fit || !root.current) return;
    const el = root.current;
    const items = [...el.querySelectorAll<HTMLElement>(':scope > .ui-seg-item')];
    const measure = () => {
      const item = items[idx];
      if (item) setBox({ left: item.offsetLeft, width: item.offsetWidth });
      measureEdges();
    };
    measure();
    // Labels change width when a font loads or the language switches, and
    // the control itself when the screen does: each of them is watched.
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    items.forEach((i) => ro.observe(i));
    return () => ro.disconnect();
  }, [fit, idx, options.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const thumbStyle: CSSProperties | undefined = fit
    ? (box ? { width: box.width, transform: `translateX(${box.left}px)` } : { display: 'none' })
    : { width: `calc((100% - 4px) / ${options.length})`, transform: `translateX(calc(${idx} * 100% + 2px))` };
  const fade = fit && (edges.start || edges.end)
    ? `linear-gradient(to right, ${edges.start ? 'transparent' : '#000'}, #000 28px, #000 calc(100% - 28px), ${edges.end ? 'transparent' : '#000'})`
    : undefined;

  return (
    <div
      ref={root}
      className={cn(
        'ui-seg relative select-none items-stretch rounded-md border border-border bg-muted/60 p-0.5',
        fit ? 'inline-flex max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden' : 'inline-grid',
        className,
      )}
      style={fit ? (fade ? { maskImage: fade, WebkitMaskImage: fade } : undefined) : { gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      onScroll={fit ? measureEdges : undefined}
    >
      <span
        aria-hidden
        className={cn(
          'ui-seg-thumb absolute bottom-0.5 top-0.5 rounded-[5px] bg-card shadow-sm ring-1 ring-border transition-transform duration-[250ms] ease-smooth-out',
          fit && 'left-0 transition-[transform,width]',
        )}
        style={thumbStyle}
      />
      {options.map((o) => (
        <button
          key={o.key}
          type="button"
          title={o.title}
          aria-label={typeof o.label === 'string' ? o.label : o.title}
          aria-pressed={value === o.key}
          onClick={(e) => { onChange(o.key); if (fit) e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }}
          className={cn(
            'ui-seg-item relative z-10 flex items-center justify-center gap-1 rounded py-1 text-xs transition-colors duration-150',
            fit ? 'shrink-0 whitespace-nowrap px-3' : 'px-2',
            value === o.key ? 'font-medium text-foreground' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {o.icon}{' '}
          {fit ? (
            // The picked label turns medium: its bold twin holds the width, so
            // no segment shifts its neighbours when the choice changes.
            <span className="inline-grid">
              <span aria-hidden className="invisible col-start-1 row-start-1 font-medium">{o.label}</span>
              <span className="col-start-1 row-start-1">{o.label}</span>
            </span>
          ) : o.label}
        </button>
      ))}
    </div>
  );
}

/* ───────────────────────── Formatters ───────────────────────── */

/** BCP-47 locale matching the APP language (not the browser), for date/number formatting. */
export { appLocale, formatDay, formatDateTime } from '../lib/dates';

const money = new Map<string, Intl.NumberFormat>();
export function fmtMoney(amount: number | string, currency = 'USD'): string {
  const loc = appLocale();
  const key = `${loc ?? ''}:${currency}`;
  if (!money.has(key)) money.set(key, new Intl.NumberFormat(loc, { style: 'currency', currency }));
  return money.get(key)!.format(Number(amount));
}

/** Compact rendering of a calendar day, honouring the user's date format. */
export function fmtDate(d?: string | null): string {
  return formatDay(d, { compact: true }) || '–';
}

const relative = new Map<string, Intl.RelativeTimeFormat>();

/**
 * Relative time in the user's language: "5 хв тому", "через 5 дн".
 *
 * Intl owns the sign, the units, pluralisation and the locale — all of which a
 * hand-rolled ladder gets wrong one at a time. The sign in particular: this was
 * written for activity feeds and reused for the due date of planned sales work,
 * where `now - timestamp` goes negative and every future instant collapsed to
 * "now". Beyond a month an exact date says more than "in 2 months", so the
 * ladder stops there.
 */
export function fmtRelative(d?: string | null): string {
  if (!d) return '';
  const loc = appLocale();
  const key = loc ?? '';
  if (!relative.has(key)) {
    relative.set(key, new Intl.RelativeTimeFormat(loc, { numeric: 'auto', style: 'narrow' }));
  }
  const fmt = relative.get(key)!;
  const diffMs = new Date(d).getTime() - Date.now();
  const minutes = Math.round(diffMs / 60_000);
  if (Math.abs(minutes) < 1) return fmt.format(0, 'second');
  if (Math.abs(minutes) < 60) return fmt.format(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return fmt.format(hours, 'hour');
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 30) return fmt.format(days, 'day');
  return fmtDate(d);
}
