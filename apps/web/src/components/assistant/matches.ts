/** `text` cut where it says `q`, in any case, so a search result can show what it found. */
export function splitMatches(text: string, q: string): { text: string; hit: boolean }[] {
  const words = q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  if (!words) return text ? [{ text, hit: false }] : [];
  // Split on a captured group: what it caught stands at the odd places.
  return text.split(new RegExp(`(${words})`, 'giu')).map((part, i) => ({ text: part, hit: i % 2 === 1 })).filter((p) => p.text);
}
