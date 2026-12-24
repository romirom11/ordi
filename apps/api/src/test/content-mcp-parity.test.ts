/**
 * Every write the content module's API offers has an MCP tool (content plan
 * 2026-11-30-001, KD8 revised 2026-12-01): an agent works in the module as a
 * person with its project role does, so a route a person can use and an
 * agent cannot reach is a gap. The routes are read from the mounted Hono app,
 * not from a list, so a new write route without a tool fails here until it
 * gets one or a line on NO_TOOL saying why it has none.
 *
 * The test also holds each mapped tool to the catalog (MCP_TOOLS) and to the
 * run log's neutral lines (private-tools.ts): a content tool's arguments
 * carry a brand card or a publication's text, which a guest reading the run
 * log never sees.
 */
import { describe, it, expect } from 'vitest';
import { MCP_TOOLS } from '@ordi/shared';
import { contentRoutes } from '../domains/content/routes';
import { isPrivateTool } from '../domains/agents/private-tools';

/** Each content write route, as "METHOD path", and the MCP tool that makes it. */
const WRITE_ROUTE_TOOLS: Record<string, keyof typeof MCP_TOOLS> = {
  // Networks: workspace settings, for whoever holds settings.manage.
  'POST /content/networks': 'create_network',
  'PATCH /content/networks/:id': 'update_network',
  // Brands, accounts, rubrics.
  'POST /content/brands': 'create_brand',
  'PATCH /content/brands/:id': 'update_brand',
  'DELETE /content/brands/:id': 'delete_brand',
  'POST /content/brands/:id/accounts': 'add_brand_account',
  'PATCH /content/accounts/:id': 'update_brand_account',
  'PUT /content/accounts/:id/channel': 'connect_channel',
  'DELETE /content/accounts/:id/channel': 'disconnect_channel',
  'POST /content/brands/:id/rubrics': 'set_rubrics',
  'PATCH /content/rubrics/:id': 'set_rubrics',
  // AI in the editor: a person's request runs a text turn; an agent writes
  // itself, and gets the same rules and task from the brief.
  'POST /content/suggestions': 'get_writing_brief',
  'POST /content/writing-brief': 'get_writing_brief',
  // Publications.
  'POST /content/items': 'create_content',
  'POST /content/items/upsert': 'upsert_content',
  'PATCH /content/items/:id': 'update_content',
  'DELETE /content/items/:id': 'delete_content',
  'POST /content/items/:id/submit': 'submit_for_review',
  'POST /content/items/approve-bulk': 'approve_content',
  'POST /content/items/:id/approve': 'approve_content',
  'POST /content/items/:id/return': 'return_content',
  'POST /content/items/:id/pause': 'pause_content',
  'POST /content/items/:id/resume': 'pause_content',
  'POST /content/items/:id/published': 'mark_published',
  'POST /content/items/:id/publish-now': 'publish_content_now',
  'POST /content/items/:id/delivery/settle': 'settle_content_delivery',
  'POST /content/items/:id/duplicate': 'duplicate_content',
  'POST /content/review-links': 'create_review_link',
  'DELETE /content/review-links/:id': 'revoke_review_link',
  'POST /content/items/:id/comments': 'comment_on_content',
  // Ideas.
  'POST /content/ideas': 'create_idea',
  'PATCH /content/ideas/:id': 'update_idea',
  'DELETE /content/ideas/:id': 'delete_idea',
  'POST /content/ideas/:id/to-content': 'idea_to_content',
  // The publication's CRM touch: link_content_to_lead links, and unlinks with unlink: true.
  'POST /content/items/:id/crm-link': 'link_content_to_lead',
  'DELETE /content/items/:id/crm-link': 'link_content_to_lead',
  // A publication's media: attach also moves one already attached (position), which is the reorder.
  'POST /content/items/:id/assets': 'attach_asset_to_content',
  'PUT /content/items/:id/assets': 'attach_asset_to_content',
  'DELETE /content/items/:id/assets/:assetVersionId': 'detach_asset_from_content',
  // The media library: upload_asset creates an asset, or adds a version to one.
  'POST /content/assets': 'upload_asset',
  'POST /content/assets/:id/versions': 'upload_asset',
  'PATCH /content/assets/:id': 'update_asset',
  'DELETE /content/assets/:id': 'delete_asset',
  'POST /content/asset-versions/:id/reject': 'reject_asset_version',
};

/**
 * Write routes that deliberately have no MCP tool, each with its reason.
 * Approving and returning a publication are tools (approve_content,
 * return_content), for an agent a person told to.
 */
const NO_TOOL: Record<string, string> = {
  'POST /content/suggestions/:id/stop': 'Stops a text turn the editor started; get_writing_brief starts none, so there is nothing to stop.',
};

const WRITES = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

function writeRoutes(): string[] {
  const seen = new Set<string>();
  for (const r of contentRoutes().routes) {
    if (WRITES.has(r.method)) seen.add(`${r.method} ${r.path}`);
  }
  return [...seen].sort();
}

describe('the content module over MCP', () => {
  it('has a tool for every write route, or a written reason on NO_TOOL', () => {
    const routes = writeRoutes();
    expect(routes.length).toBeGreaterThan(30);
    const missing = routes.filter((r) => !(r in WRITE_ROUTE_TOOLS) && !(r in NO_TOOL));
    expect(missing, 'content write routes with no MCP tool: add one (packages/mcp/src/content*.ts), or put the route on NO_TOOL with why').toEqual([]);
  });

  it('maps only routes that exist, to tools the catalog has', () => {
    const routes = new Set(writeRoutes());
    expect(Object.keys(WRITE_ROUTE_TOOLS).filter((r) => !routes.has(r)), 'stale entries').toEqual([]);
    expect(Object.keys(NO_TOOL).filter((r) => !routes.has(r)), 'stale NO_TOOL entries').toEqual([]);
    for (const tool of Object.values(WRITE_ROUTE_TOOLS)) expect(MCP_TOOLS[tool], tool).toBeDefined();
    for (const [route, why] of Object.entries(NO_TOOL)) expect(why.trim().length, route).toBeGreaterThan(20);
  });

  it('keeps every one of those tools out of the run log, with a neutral line', () => {
    for (const tool of new Set(Object.values(WRITE_ROUTE_TOOLS))) expect(isPrivateTool(tool), tool).toBe(true);
    for (const tool of ['list_brands', 'get_brand', 'list_networks', 'list_content', 'get_content', 'get_writing_brief', 'list_to_publish', 'list_ideas', 'get_rubric_balance', 'list_assets', 'list_review_links']) {
      expect(isPrivateTool(tool), tool).toBe(true);
    }
  });
});
