/**
 * What the "To publish" queue has shown of each publication since it was
 * opened. An edited one leaves the queue until it is approved again and then
 * comes back as a new card, so the queue remembers for it: whoever copied the
 * old text has to be told that it changed.
 */
export interface Shown {
  /** Of the approved snapshot last on the screen. */
  hash: string;
  /** It has been on the screen with another one. */
  replaced: boolean;
}
export type ShownTexts = Readonly<Record<string, Shown>>;

/** `shown` with what is in the queue now; the same object when nothing is new, as it is called while rendering. */
export function rememberShown(shown: ShownTexts, due: ReadonlyArray<{ id: string; snapshotHash?: string | null }>): ShownTexts {
  const news = due.flatMap(({ id, snapshotHash: hash }) => {
    const before = shown[id];
    return hash && before?.hash !== hash ? [[id, { hash, replaced: !!before }] as const] : [];
  });
  return news.length ? { ...shown, ...Object.fromEntries(news) } : shown;
}
