/**
 * The media library's small decisions, kept pure so they are tested on
 * their own: what an upload becomes, which sizes the chosen networks offer,
 * and how a move reorders a publication's media.
 */
import type { ContentAssetType } from '@ordi/shared';
import type { ContentSizePreset } from '../../lib/queries';

export const isImageMime = (mime: string | null | undefined): boolean => !!mime && /^image\//i.test(mime);
export const isVideoMime = (mime: string | null | undefined): boolean => !!mime && /^video\//i.test(mime);

/** A file's name without its extension: the title a dropped file starts with. */
export function titleFromFilename(name: string): string {
  const base = name.replace(/\.[^./\\]+$/, '').trim();
  return (base || name).slice(0, 200);
}

/** What a dropped file is, until someone says otherwise: video for a video, else the type the library is filtered to. */
export function typeForUpload(mime: string, filtered: ContentAssetType | ''): ContentAssetType {
  if (isVideoMime(mime)) return 'video';
  return filtered && filtered !== 'video' ? filtered : 'other';
}

export interface PresetOption extends ContentSizePreset { network: string }

/** Every size preset of the chosen networks, each once by label and size. */
export function presetsOf(networks: Array<{ name: string; sizePresets: ContentSizePreset[] }>): PresetOption[] {
  const out: PresetOption[] = [];
  for (const n of networks) {
    for (const p of n.sizePresets) {
      if (!out.some((o) => o.label === p.label && o.width === p.width && o.height === p.height)) out.push({ ...p, network: n.name });
    }
  }
  return out;
}

/** The list with the entry at `from` moved to `to`; the same list when either is out of range. */
export function moveEntry<T>(list: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length || to < 0 || to >= list.length || from === to) return [...list];
  const next = [...list];
  const [x] = next.splice(from, 1);
  next.splice(to, 0, x!);
  return next;
}

/**
 * How an image's pixels compare with the size the asset is meant for:
 * null when either is unknown (a video, a size not set yet).
 */
export function sizeCheck(
  actual: { width: number; height: number } | null,
  wanted: { width: number | null; height: number | null },
): 'match' | 'mismatch' | null {
  if (!actual || !wanted.width || !wanted.height) return null;
  return actual.width === wanted.width && actual.height === wanted.height ? 'match' : 'mismatch';
}

/**
 * A form rebased onto a newer read without losing what the person typed: the
 * newer read's values, except for each field the person changed from the
 * read they started from, which keeps their value. Used when one of their
 * own actions (a new version, a rejection) moves the asset's version under
 * a form with unsaved edits.
 */
export function keepEdits<T extends object>(started: T, edited: T, next: T): T {
  const out = { ...next };
  for (const k of Object.keys(edited) as Array<keyof T>) {
    if (JSON.stringify(edited[k]) !== JSON.stringify(started[k])) out[k] = edited[k];
  }
  return out;
}
