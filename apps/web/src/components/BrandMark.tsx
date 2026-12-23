/**
 * The ordi product mark – distinct from a customer's workspace logo (which is
 * uploaded in Settings and shown in the sidebar).
 *
 * The drawing is assets/ordi-mark.svg, the one source of the mark: the favicon
 * (index.html) uses the same file and scripts/gen-icons.mjs draws the desktop
 * icons and the README logo from it. Shown as an image, so its gradient id
 * cannot clash with another copy on the page.
 *
 * Every product-branded surface renders this component: login, the setup
 * wizard, the invite screen, OAuth consent and the desktop instance gate.
 */
import mark from '../assets/ordi-mark.svg';
import { cn } from './ui';

export function BrandMark({ size = 40, className }: { size?: number; className?: string }) {
  return (
    <img
      src={mark}
      alt="ordi"
      width={size}
      height={size}
      draggable={false}
      className={cn('shrink-0 shadow-sm', className)}
      // The tile's own corner, so the shadow follows it.
      style={{ borderRadius: size * 0.235 }}
    />
  );
}

/** Mark + wordmark, for headers of product-branded pages. */
export function BrandLockup({ size = 40, className }: { size?: number; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2.5', className)}>
      <BrandMark size={size} />
      <span className="text-[15px] font-semibold tracking-tight">ordi</span>
    </span>
  );
}
