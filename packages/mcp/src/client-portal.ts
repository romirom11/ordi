/**
 * A client's portal over MCP (PRD §11.8; plan 2026-12-24-005, U6): the
 * settings on the company's page and the note on the project's, with the same
 * rights.
 *
 * The page can lead to the approval link of posts, now or after its next
 * change, and whoever opens that approves. So a run that asks before
 * irreversible actions is never given the address (see
 * content-review-links.ts): the person copies it in the app.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CLIENT_NOTE_MAX, CLIENT_PORTAL_SECTIONS, DOC_LANGUAGES, companyPath, type ClientNoteView, type ClientPage, type ClientPortalView } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath } from './paths';
import type { ConfirmPolicy } from './proposals';
import { resolveProjectId } from './tasks';

const IN_THE_APP = 'This connection is not given the address, because the page can lead to posts that whoever opens it approves: the person copies it in ordi, on the client\'s page.';

/** What a page that leaked leaves open: its lines led to links that also go out by email. */
const OTHER_LINKS = 'the links it opened to separate invoices, quotes and post approvals keep working. An approval link is ended with revoke_review_link.';

export function registerClientPortalTools(server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy } = {}): void {
  const out = (companyId: string, view: ClientPortalView) => {
    const { portalToken: _token, url, ...rest } = view;
    return { ...rest, ...(opts.confirm ? { note: IN_THE_APP } : { url }), settings: companyPath(companyId) };
  };

  server.tool('get_client_portal', 'A client\'s portal: one page they open by link, without a login. Whether it is open, off or ended, its url (null when you may not open all it shows), which sections it shows, the client\'s projects with those shown, its language, its last day (null: no end) and when the client last opened it. '
    + 'postsWithoutLink: posts in review the page cannot open until an approval link holds them (create_review_link). With preview, also the page as the client would see it now, without links. Needs crm.read and finance.read.', {
    companyId: z.string(),
    preview: z.boolean().optional().describe('Also return what the page says now'),
  }, ({ companyId, preview }) => wrap(async () => {
    const view = out(companyId, await client.get<ClientPortalView>(apiPath`/companies/${companyId}/portal`));
    return preview ? { ...view, preview: await client.get<ClientPage>(apiPath`/companies/${companyId}/portal/preview`) } : view;
  }));

  server.tool('set_client_portal', 'Turn a client\'s portal on or off, or change what it shows. Send only what changes. The portal is a page without a login for whoever has its url: a new one shows the quotes and invoices already sent to this client and works for a year. '
    + 'The other sections and every project are off until chosen; a private project cannot be. Nothing is decided on the page: each line opens its document. The url stays the same when the portal is turned off and on again. Turning it off or letting it end closes the page only: ' + OTHER_LINKS + ' Returns the portal as get_client_portal does.', {
    companyId: z.string(),
    enabled: z.boolean().optional(),
    sections: z.array(z.enum(CLIENT_PORTAL_SECTIONS)).optional().describe('All the sections to show. decisions: quotes. invoices. Of the projects chosen: status (its state and planned finish, in a sentence, and the note for the client), milestones (the stages; with status, also what is done and next in that sentence), hours (billable, this month and in total), content (posts in review, through their approval link)'),
    projects: z.array(z.string()).optional().describe('All the projects to show, by key or id; [] shows none'),
    language: z.enum(DOC_LANGUAGES).nullable().optional().describe('null: the language of the client\'s browser'),
    endsOn: z.string().optional().describe('YYYY-MM-DD, the last day the link works; a later day extends it'),
  }, ({ companyId, projects, ...change }) => wrap(async () => out(companyId, await client.patch<ClientPortalView>(apiPath`/companies/${companyId}/portal`, {
    ...change, ...(projects ? { projectIds: await Promise.all(projects.map((p) => resolveProjectId(client, p))) } : {}),
  }))));

  server.tool('renew_client_portal_link', 'Give a client\'s portal a new url, for when the old one reached someone it should not have. The old url stops working at once and cannot be restored, but that closes the page only: ' + OTHER_LINKS, {
    companyId: z.string(),
  }, ({ companyId }) => wrap(async () => out(companyId, await client.post<ClientPortalView>(apiPath`/companies/${companyId}/portal`, {}))));

  const project = () => z.string().describe('Project key (e.g. CONTENT) or id');

  server.tool('get_client_note', 'Whether a project is on its client\'s page now, and the note about it. The client reads the note only while noteShownToClient is true: with the status section off it is kept, not shown.', {
    project: project(),
  }, ({ project: ref }) => wrap(async () => noteOut(await client.get<ClientNoteView>(apiPath`/projects/${await resolveProjectId(client, ref)}/client-note`))));

  server.tool('set_client_note', 'Write the note about a project that the client reads on their page, beside how the project goes. It replaces the one before; null removes it. The client reads it word for word: write to them, in their language, and nothing internal. Needs the project\'s lead or an admin, and the project\'s status on the client\'s page.', {
    project: project(),
    note: z.string().max(CLIENT_NOTE_MAX).nullable(),
  }, ({ project: ref, note }) => wrap(async () => noteOut(await client.put<ClientNoteView>(apiPath`/projects/${await resolveProjectId(client, ref)}/client-note`, { note }))));
}

const noteOut = ({ shown, note, noteShown, canWrite }: ClientNoteView) => ({ shownToClient: shown, note, noteShownToClient: !!note && noteShown, canWrite });
