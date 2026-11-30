/**
 * Where the web app opens a content record: app-relative paths, the form the
 * search endpoint's `url` has. The routes are in apps/web/src/routes.tsx; a
 * publication and an idea open in a panel over their list, by a query
 * parameter (ContentPlan.tsx reads `item`, IdeasView.tsx reads `idea`), so
 * neither has a `/content/<id>` of its own.
 *
 * The server builds these for notifications and proposal summaries, and the
 * MCP content tools return them as each record's `url`, so the assistant
 * links a record with the address the app opens instead of guessing one.
 */
const seg = (id: string): string => encodeURIComponent(id);

/** A publication of the content plan: /content?item=<id>. */
export function contentItemPath(id: string): string {
  return `/content?item=${seg(id)}`;
}

/** A content brand: /content/brands/<id>. */
export function contentBrandPath(id: string): string {
  return `/content/brands/${seg(id)}`;
}

/** An idea of the idea bank: /content/ideas?idea=<id>. */
export function contentIdeaPath(id: string): string {
  return `/content/ideas?idea=${seg(id)}`;
}

/** An asset of the media library: /content/media/<id>. */
export function contentAssetPath(id: string): string {
  return `/content/media/${seg(id)}`;
}
