/**
 * Where a person goes to publish by hand (plan 2026-12-24-004, R9). A
 * comment, a reply batch, a quote or a repost happens at the post it answers.
 * X and Threads open their composer with a single part already in it; the
 * other networks take no text by link, so they open at the account, or at
 * their own front page.
 */
const HOMES: Record<string, string> = {
  x: 'https://x.com/', linkedin: 'https://www.linkedin.com/feed/', instagram: 'https://www.instagram.com/', telegram: 'https://web.telegram.org/',
  threads: 'https://www.threads.net/', facebook: 'https://www.facebook.com/', youtube: 'https://studio.youtube.com/', tiktok: 'https://www.tiktok.com/upload',
};
const COMPOSERS: Record<string, string> = { x: 'https://x.com/intent/post?text=', threads: 'https://www.threads.net/intent/post?text=' };

export interface PublishTarget { url: string; kind: 'target' | 'composer' | 'network' }

const isWeb = (v: string | null | undefined): v is string => !!v && /^https?:\/\//i.test(v);

export function publishTarget(
  snap: { parts: ReadonlyArray<{ body: string }>; targetUrl: string | null; assets: readonly string[] },
  networkKind: string,
  accountUrl: string | null | undefined,
): PublishTarget | null {
  if (isWeb(snap.targetUrl)) return { url: snap.targetUrl, kind: 'target' };
  const composer = COMPOSERS[networkKind];
  // A composer link carries text only: with media, or a thread, the person pastes part by part.
  if (composer && snap.parts.length === 1 && !snap.assets.length) return { url: composer + encodeURIComponent(snap.parts[0]!.body), kind: 'composer' };
  const url = isWeb(accountUrl) ? accountUrl : HOMES[networkKind];
  return url ? { url, kind: 'network' } : null;
}
