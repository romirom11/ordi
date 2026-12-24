/**
 * Where the web app opens a record: app-relative paths, the form the search
 * endpoint's `url` has. Each pattern is a route of apps/web/src/routes.tsx
 * (record-paths.test.ts checks that), or a panel over a list that the page
 * opens by a query parameter: ContentPlan.tsx reads `item`, IdeasView.tsx
 * reads `idea`, so neither a publication nor an idea has a `/content/<id>`.
 *
 * The server builds its links with these (search, notifications, proposal
 * summaries), the MCP content tools return them as each record's `url`, and
 * the assistant and automation rules list the same patterns
 * (recordPathList), so the model links a record where the app opens it
 * instead of guessing an address.
 */
const RECORD_ROUTES = {
  task: { what: 'a task', pattern: '/projects/:projectId/tasks/:id' },
  project: { what: 'a project', pattern: '/projects/:id' },
  company: { what: 'a company', pattern: '/companies/:id' },
  lead: { what: 'a lead', pattern: '/leads/:id' },
  deal: { what: 'a deal', pattern: '/deals/:id' },
  invoice: { what: 'an invoice', pattern: '/finance/invoices/:id' },
  quote: { what: 'a quote', pattern: '/finance/quotes/:id' },
  kbPage: { what: 'a knowledge base page', pattern: '/kb/:spaceId/:id' },
  publication: { what: 'a publication', pattern: '/content?item=:id' },
  brand: { what: 'a content brand', pattern: '/content/brands/:id' },
  idea: { what: 'an idea', pattern: '/content/ideas?idea=:id' },
  asset: { what: 'a media asset', pattern: '/content/media/:id' },
} as const;

export type RecordKind = keyof typeof RECORD_ROUTES;

/** Every record kind with its pattern, `:name` marking each id it takes. */
export const RECORD_PATTERNS: Readonly<Record<RecordKind, string>> = Object.fromEntries(
  Object.entries(RECORD_ROUTES).map(([k, r]) => [k, r.pattern]),
) as Record<RecordKind, string>;

/** A pattern with its ids filled in, each kept inside its segment or parameter. */
function fill(pattern: string, ids: Record<string, string>): string {
  return pattern.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(ids[name]!));
}

/** A task: /projects/<projectId>/tasks/<id>. */
export const taskPath = (projectId: string, id: string): string => fill(RECORD_ROUTES.task.pattern, { projectId, id });
/** A project: /projects/<id>. */
export const projectPath = (id: string): string => fill(RECORD_ROUTES.project.pattern, { id });
/** A project with the details of its budget open: /projects/<id>?budget=details. */
export const projectBudgetPath = (projectId: string): string => `${projectPath(projectId)}?budget=details`;
/** A client's request beside the project's scope: /projects/<projectId>?section=scope&request=<id>. */
export const clientRequestPath = (projectId: string, id: string): string => `${projectPath(projectId)}?section=scope&request=${encodeURIComponent(id)}`;
/** The same page with a change order for that request being prepared. */
export const changeOrderDraftPath = (projectId: string, requestId: string): string => `${clientRequestPath(projectId, requestId)}&change=new`;
/** A company: /companies/<id>. */
export const companyPath = (id: string): string => fill(RECORD_ROUTES.company.pattern, { id });
/** A lead: /leads/<id>. */
export const leadPath = (id: string): string => fill(RECORD_ROUTES.lead.pattern, { id });
/** A deal: /deals/<id>. */
export const dealPath = (id: string): string => fill(RECORD_ROUTES.deal.pattern, { id });
/** A won deal with the dialog that sets up its project open: /deals/<id>?setup=project. */
export const projectSetupPath = (dealId: string): string => `${dealPath(dealId)}?setup=project`;
/** An invoice: /finance/invoices/<id>. */
export const invoicePath = (id: string): string => fill(RECORD_ROUTES.invoice.pattern, { id });
/** A quote: /finance/quotes/<id>. */
export const quotePath = (id: string): string => fill(RECORD_ROUTES.quote.pattern, { id });
/** A knowledge base page: /kb/<spaceId>/<id>. */
export const kbPagePath = (spaceId: string, id: string): string => fill(RECORD_ROUTES.kbPage.pattern, { spaceId, id });
/** A publication of the content plan: /content?item=<id>. */
export const contentItemPath = (id: string): string => fill(RECORD_ROUTES.publication.pattern, { id });
/** A content brand: /content/brands/<id>. */
export const contentBrandPath = (id: string): string => fill(RECORD_ROUTES.brand.pattern, { id });
/** An idea of the idea bank: /content/ideas?idea=<id>. */
export const contentIdeaPath = (id: string): string => fill(RECORD_ROUTES.idea.pattern, { id });
/** An asset of the media library: /content/media/<id>. */
export const contentAssetPath = (id: string): string => fill(RECORD_ROUTES.asset.pattern, { id });

/**
 * The patterns as the rules give them to the model: "a task
 * /projects/<projectId>/tasks/<id>; a project /projects/<id>; …".
 */
export function recordPathList(): string {
  return Object.values(RECORD_ROUTES).map((r) => `${r.what} ${r.pattern.replace(/:(\w+)/g, '<$1>')}`).join('; ');
}

/**
 * The rule the assistant and automation rules give for links, opening with
 * `lead` ("Link a record"). Model-facing text: a tool's `url` wins; past it
 * the model fills in a pattern of recordPathList and nothing else, since
 * search finds only some kinds (no deals, people or quotes) and a ref such as
 * WEB-8 is not an id. `app` is the app's origin, with no trailing slash.
 */
export function linkRule(app: string, lead: string): string {
  return `${lead} with its page in ordi. A \`url\` a tool returned for the record that starts with / is that page: use it. `
    + 'A `url` that does not start with / (a file, a profile, a post) is not a page of ordi. '
    + 'With no such `url`, build the path from the ids the tools returned (a record\'s id, never a ref or number such as WEB-8), '
    + `and only with one of these: ${recordPathList()}. `
    + `Write ${app} before the path, so /deals/<id> links as ${app}/deals/<id>. `
    + 'Never put together any other address: a record none of these fits is named without a link.';
}
