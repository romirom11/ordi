/**
 * One publication written for several accounts at once (plan 2026-12-24-004,
 * R11): the first account's text, and for each other account either the same
 * text, which keeps following the first, or its own once somebody changed it.
 */
import type { ContentItemType } from '@ordi/shared';
import { typeForParts } from './itemDraft';

export type Parts = { body: string }[];

/** `parts` null: the text of the first account, whatever it becomes. */
export interface Version { accountId: string; parts: Parts | null }

export const versionParts = (v: Version, first: Parts): Parts => v.parts ?? first;

export const hasText = (parts: Parts): boolean => parts.some((p) => p.body.trim());

/** Without the empty parts at the end, as the text is saved. */
export function trimParts(parts: Parts): Parts {
  const out = [...parts];
  while (out.length && !out[out.length - 1]!.body.trim()) out.pop();
  return out;
}

/** A post and a thread are told apart by their parts; every other type stays what it is. */
export const typeOfParts = (type: ContentItemType, parts: number): ContentItemType => (type === 'thread' && parts <= 1 ? 'post' : typeForParts(type, parts));

/**
 * Another account becomes the first. When it already has a version with its
 * own text, that text comes along; the versions that followed the old first
 * text keep it as their own.
 */
export function promote(accountId: string, first: Parts, versions: readonly Version[]): { parts: Parts; versions: Version[] } {
  const own = versions.find((v) => v.accountId === accountId)?.parts;
  const rest = versions.filter((v) => v.accountId !== accountId);
  if (!own) return { parts: first, versions: rest };
  return { parts: own, versions: rest.map((v) => (v.parts ? v : { ...v, parts: first })) };
}

/** What POST /content/items takes in `also`. A version of its own text has the type its parts make of it. */
export function alsoBody(versions: readonly Version[], type: ContentItemType): Array<{ accountId: string; type?: ContentItemType; parts?: Parts }> {
  return versions.map((v) => {
    if (!v.parts) return { accountId: v.accountId };
    const parts = trimParts(v.parts);
    return { accountId: v.accountId, type: typeOfParts(type, parts.length), parts };
  });
}
