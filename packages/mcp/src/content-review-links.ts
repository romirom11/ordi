/**
 * A client's approval by link, over MCP (plan 2026-12-24-004, U6):
 * create_review_link, list_review_links, revoke_review_link, with the same
 * permissions as in the app.
 *
 * Whoever opens the link approves, and it needs no account. So the tools say
 * whom it is for, and a run that asks before irreversible actions gets no
 * address at all: approving there waits for a person (approve_content), and
 * the link must not be a way around that. The person copies it in the app.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CONTENT_REVIEW_LINK_DAYS, contentItemPath } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath } from './paths';
import type { ConfirmPolicy } from './proposals';
import { resolveBrand } from './content';

type Row = Record<string, any>;

const FOR_THE_CLIENT = 'The link is for the client: give it to the person who asked, to send. Never open it or decide through it yourself.';
const IN_THE_APP = 'This connection is not given the address, because whoever opens it approves without an account: the person copies it in ordi, under Content, Client approval.';

export function registerContentReviewLinkTools(server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy } = {}) {
  const linkOut = (l: Row) => ({
    id: l.id, brand: l.brand?.name, ...(l.label ? { label: l.label } : {}), state: l.state,
    ...(l.url && !opts.confirm ? { url: l.url } : {}),
    expiresAt: l.expiresAt, createdBy: l.createdBy?.name ?? null, lastOpenedAt: l.lastOpenedAt ?? null,
    publications: ((l.items ?? []) as Row[]).map((i) => ({ id: i.id, title: i.title, status: i.status, url: contentItemPath(String(i.id)) })),
  });

  server.tool('create_review_link', 'Make a link to a page where a client, without an account, reads publications in review and approves each or returns it with a comment. For when a person wants somebody outside ordi to approve. It sends nothing: the person passes the link on. '
    + 'The page shows only what is in review among these publications, so submit_for_review comes first. What the client decides is recorded as made through the link. Needs member rank on the brand\'s project.', {
    publications: z.array(z.string()).min(1).max(50).describe('Ids of publications in review, all of one brand (list_content with status in_review)'),
    expiresInDays: z.number().int().min(1).max(CONTENT_REVIEW_LINK_DAYS.max).optional().describe(`How long it works; ${CONTENT_REVIEW_LINK_DAYS.default} days when left out`),
    label: z.string().max(120).optional().describe('Whom it is for, a note for the team; the client does not see it'),
  }, ({ publications, expiresInDays, label }) => wrap(async () => {
    const l = await client.post<Row>('/content/review-links', { itemIds: publications, ...(expiresInDays ? { expiresInDays } : {}), ...(label ? { label } : {}) });
    return { ...linkOut(l), next: opts.confirm ? IN_THE_APP : FOR_THE_CLIENT };
  }));

  server.tool('list_review_links', 'List the links made for clients to approve publications: their state (open, expired, revoked), when the client last opened the page, and where each publication stands now.', {
    brand: z.string().optional().describe('Only the links of this brand: its name or id'),
  }, ({ brand }) => wrap(async () => {
    const path = brand ? apiPath`/content/review-links?brandId=${(await resolveBrand(client, brand)).id}` : '/content/review-links';
    const rows = (await client.get<{ data: Row[] }>(path)).data;
    return { data: rows.map(linkOut), ...(rows.some((l) => l.state === 'open') ? { note: opts.confirm ? IN_THE_APP : FOR_THE_CLIENT } : {}) };
  }));

  server.tool('revoke_review_link', 'Turn off a client\'s link: its page stops opening at once. What was decided through it stays. A revoked link cannot be brought back; make a new one instead.', {
    id: z.string().describe('The link\'s id, from list_review_links'),
  }, ({ id }) => wrap(async () => linkOut(await client.del<Row>(apiPath`/content/review-links/${id}`))));
}
