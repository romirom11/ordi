/**
 * Content planning routes (plan 2026-11-30-001): networks, brands, accounts,
 * rubrics (U1), publications (U2), the idea bank and the rubric balance
 * (U5). Access is decided by the brand's
 * project (access.ts), the way task routes decide by theirs, so these routes
 * carry no guard() of their own; networks are workspace settings.
 *
 * Approving and returning a publication take the same project access as any
 * other review step, from a person in the app or an agent over a token (KD6,
 * revised 2026-12-01): the owner reads a draft and tells their agent to
 * approve it. The approval records who approved and pins the snapshot and
 * its hash as before, and marking published is held to that hash (KD7).
 * The upsert by external key is the MCP's repeatable write (upsert_content).
 *
 * The media library (U6): assets and their versions, and a publication's
 * media. A file is uploaded through /attachments first; a version claims it.
 */
import { Hono } from 'hono';
import {
  contentAccountInputSchema, contentAccountPatchSchema, contentBrandInputSchema, contentBrandPatchSchema,
  contentNetworkInputSchema, contentNetworkPatchSchema, contentRubricInputSchema, contentRubricPatchSchema,
  contentItemInputSchema, contentItemPatchSchema, contentItemActionSchema, contentItemApproveSchema,
  contentItemBulkApproveSchema, contentItemReturnSchema, contentItemPublishedSchema, contentItemDuplicateSchema,
  contentCommentInputSchema, contentItemListQuerySchema, contentItemDeleteQuerySchema, contentItemUpsertSchema,
  contentIdeaInputSchema, contentIdeaPatchSchema, contentIdeaListQuerySchema, contentIdeaToContentSchema,
  contentIdeaDeleteQuerySchema, contentRubricBalanceQuerySchema,
  contentCrmLinkSchema, contentCrmUnlinkQuerySchema,
  contentAssetInputSchema, contentAssetPatchSchema, contentAssetListQuerySchema, contentAssetVersionInputSchema,
  contentAssetRejectSchema, contentItemAssetAttachSchema, contentItemAssetOrderSchema, contentItemAssetDetachQuerySchema,
  contentWritingInputSchema, contentChannelInputSchema, contentPublishNowSchema, contentDeliverySettleSchema, contentReviewLinkInputSchema,
} from '@ordi/shared';
import type { AppEnv } from '../../context';
import { requireAuth, requireSession, currentActor } from '../../core/auth';
import { guard, rejectReadOnlyWrites } from '../../core/rbac';
import { err } from '../../lib/errors';
import * as svc from './service';
import * as items from './items';
import * as ideas from './ideas';
import * as crmLinks from './crm-links';
import * as media from './media';
import * as writing from './writing';
import * as publishing from './publishing';
import * as deliveries from './deliveries';
import * as reviewLinks from './review-links';

/** A JSON body, or {} when the request sends none: the schema then names what is missing. */
async function body(c: { req: { text: () => Promise<string> } }): Promise<unknown> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw err.validation('The request body is not JSON');
  }
}

export function contentRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', requireAuth);
  app.use('*', rejectReadOnlyWrites());

  // ── Networks (workspace settings) ──
  app.get('/content/networks', async (c) =>
    c.json({ data: await svc.listNetworks(c.req.query('archived') === '1') }));
  app.post('/content/networks', guard('settings.manage'), async (c) =>
    c.json(await svc.createNetwork(currentActor(c), contentNetworkInputSchema.parse(await c.req.json())), 201));
  app.patch('/content/networks/:id', guard('settings.manage'), async (c) =>
    c.json(await svc.updateNetwork(currentActor(c), c.req.param('id'), contentNetworkPatchSchema.parse(await c.req.json()))));

  // ── Brands ──
  app.get('/content/brands', async (c) =>
    c.json({ data: await svc.listBrands(currentActor(c), { projectId: c.req.query('projectId') || undefined }) }));
  app.post('/content/brands', async (c) =>
    c.json(await svc.createBrand(currentActor(c), contentBrandInputSchema.parse(await c.req.json())), 201));
  app.get('/content/brands/:id', async (c) => c.json(await svc.getBrand(currentActor(c), c.req.param('id'))));
  app.patch('/content/brands/:id', async (c) =>
    c.json(await svc.updateBrand(currentActor(c), c.req.param('id'), contentBrandPatchSchema.parse(await c.req.json()))));
  app.delete('/content/brands/:id', async (c) => {
    await svc.deleteBrand(currentActor(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  app.get('/content/brands/:id/activity', async (c) =>
    c.json({ data: await svc.brandActivity(currentActor(c), c.req.param('id')) }));

  // ── Accounts ──
  app.post('/content/brands/:id/accounts', async (c) =>
    c.json(await svc.createAccount(currentActor(c), c.req.param('id'), contentAccountInputSchema.parse(await c.req.json())), 201));
  app.patch('/content/accounts/:id', async (c) =>
    c.json(await svc.updateAccount(currentActor(c), c.req.param('id'), contentAccountPatchSchema.parse(await c.req.json()))));

  // Where ordi publishes for the account by itself (plan 2026-12-24-004, U5). The token goes in and never comes out.
  app.put('/content/accounts/:id/channel', async (c) => {
    await deliveries.connectChannel(currentActor(c), c.req.param('id'), contentChannelInputSchema.parse(await body(c)));
    return c.json(await svc.getAccount(currentActor(c), c.req.param('id')));
  });
  app.delete('/content/accounts/:id/channel', async (c) => {
    await deliveries.disconnectChannel(currentActor(c), c.req.param('id'));
    return c.json(await svc.getAccount(currentActor(c), c.req.param('id')));
  });

  // ── Rubrics ──
  app.post('/content/brands/:id/rubrics', async (c) =>
    c.json(await svc.createRubric(currentActor(c), c.req.param('id'), contentRubricInputSchema.parse(await c.req.json())), 201));
  app.patch('/content/rubrics/:id', async (c) =>
    c.json(await svc.updateRubric(currentActor(c), c.req.param('id'), contentRubricPatchSchema.parse(await c.req.json()))));

  // ── AI in the editor (plan 2026-12-24-004, U2) ──
  // A suggestion is a turn of the assistant, so it takes assistant.use and
  // counts toward its limits, and is asked for from a signed-in session, as
  // the assistant's own routes are. It has no tools and saves nothing.
  app.post('/content/suggestions', guard('assistant.use'), requireSession, async (c) =>
    c.json(await writing.suggest(currentActor(c), contentWritingInputSchema.parse(await body(c))), 201));
  app.get('/content/suggestions/:id', guard('assistant.use'), requireSession, async (c) =>
    c.json(await writing.suggestion(currentActor(c), c.req.param('id'))));
  app.post('/content/suggestions/:id/stop', guard('assistant.use'), requireSession, async (c) =>
    c.json(await writing.stopSuggestion(currentActor(c), c.req.param('id'))));

  // The same rules and task for an agent, which writes the text itself. It
  // changes nothing, but is a POST since it carries the text, so a read-only
  // token is refused as for any POST: it could not save what it wrote.
  app.post('/content/writing-brief', async (c) =>
    c.json(await writing.writingBrief(currentActor(c), contentWritingInputSchema.parse(await body(c)))));

  // ── Publications (U2) ──
  app.get('/content/items', async (c) =>
    c.json({ data: await items.listItems(currentActor(c), contentItemListQuerySchema.parse(c.req.query())) }));
  app.post('/content/items', async (c) =>
    c.json(await items.createItem(currentActor(c), contentItemInputSchema.parse(await c.req.json())), 201));
  // Approved and due: what a person publishes by hand today (plan 2026-12-24-004, U3).
  app.get('/content/publish-queue', async (c) =>
    c.json(await publishing.publishQueue(currentActor(c), { brandId: c.req.query('brandId') || undefined })));
  // By the caller's own key, for repeated imports and generation runs (U4).
  app.post('/content/items/upsert', async (c) => {
    const out = await items.upsertItem(currentActor(c), contentItemUpsertSchema.parse(await c.req.json()));
    return c.json(out, out.action === 'created' ? 201 : 200);
  });
  // Before /content/items/:id, which would take "approve-bulk" for an id.
  app.post('/content/items/approve-bulk', async (c) =>
    c.json(await items.approveBulk(currentActor(c), contentItemBulkApproveSchema.parse(await c.req.json()).items)));
  app.get('/content/items/:id', async (c) => c.json(await items.getItem(currentActor(c), c.req.param('id'))));
  app.patch('/content/items/:id', async (c) =>
    c.json(await items.updateItem(currentActor(c), c.req.param('id'), contentItemPatchSchema.parse(await c.req.json()))));
  app.delete('/content/items/:id', async (c) => {
    const { version } = contentItemDeleteQuerySchema.parse(c.req.query());
    await items.deleteItem(currentActor(c), c.req.param('id'), version);
    return c.json({ ok: true });
  });
  app.post('/content/items/:id/submit', async (c) =>
    c.json(await items.submitItem(currentActor(c), c.req.param('id'), contentItemActionSchema.parse(await body(c)).version)));
  app.post('/content/items/:id/approve', async (c) =>
    c.json(await items.approveItem(currentActor(c), c.req.param('id'), contentItemApproveSchema.parse(await body(c)).version)));
  app.post('/content/items/:id/return', async (c) =>
    c.json(await items.returnItem(currentActor(c), c.req.param('id'), contentItemReturnSchema.parse(await body(c)))));
  app.post('/content/items/:id/pause', async (c) =>
    c.json(await items.pauseItem(currentActor(c), c.req.param('id'), contentItemActionSchema.parse(await body(c)).version)));
  app.post('/content/items/:id/resume', async (c) =>
    c.json(await items.resumeItem(currentActor(c), c.req.param('id'), contentItemActionSchema.parse(await body(c)).version)));
  app.post('/content/items/:id/published', async (c) =>
    c.json(await items.markPublished(currentActor(c), c.req.param('id'), contentItemPublishedSchema.parse(await c.req.json()))));
  // ordi sends it itself, to the channel its account is connected to (plan 2026-12-24-004, U5).
  app.post('/content/items/:id/publish-now', async (c) =>
    c.json(await deliveries.publishNow(currentActor(c), c.req.param('id'), contentPublishNowSchema.parse(await body(c)).snapshotHash)));
  app.post('/content/items/:id/delivery/settle', async (c) =>
    c.json(await deliveries.settleDelivery(currentActor(c), c.req.param('id'), contentDeliverySettleSchema.parse(await body(c)))));
  // ── A client's page for publications in review (U6); the page itself is public (domains/public) ──
  app.get('/content/review-links', async (c) => c.json({ data: await reviewLinks.listReviewLinks(currentActor(c), { brandId: c.req.query('brandId') || undefined }) }));
  app.post('/content/review-links', async (c) =>
    c.json(await reviewLinks.createReviewLink(currentActor(c), contentReviewLinkInputSchema.parse(await body(c))), 201));
  app.delete('/content/review-links/:id', async (c) => c.json(await reviewLinks.revokeReviewLink(currentActor(c), c.req.param('id'))));

  app.post('/content/items/:id/duplicate', async (c) =>
    c.json(await items.duplicateItem(currentActor(c), c.req.param('id'), contentItemDuplicateSchema.parse(await c.req.json()).accountId), 201));
  app.get('/content/items/:id/versions', async (c) =>
    c.json({ data: await items.listVersions(currentActor(c), c.req.param('id')) }));
  app.get('/content/items/:id/comments', async (c) =>
    c.json({ data: await items.listComments(currentActor(c), c.req.param('id')) }));
  app.post('/content/items/:id/comments', async (c) =>
    c.json(await items.addComment(currentActor(c), c.req.param('id'), contentCommentInputSchema.parse(await c.req.json())), 201));
  app.get('/content/items/:id/activity', async (c) =>
    c.json({ data: await items.itemActivity(currentActor(c), c.req.param('id')) }));

  // ── Ideas and the rubric balance (U5) ──
  app.get('/content/ideas', async (c) =>
    c.json({ data: await ideas.listIdeas(currentActor(c), contentIdeaListQuerySchema.parse(c.req.query())) }));
  app.post('/content/ideas', async (c) =>
    c.json(await ideas.createIdea(currentActor(c), contentIdeaInputSchema.parse(await c.req.json())), 201));
  app.get('/content/ideas/:id', async (c) => c.json(await ideas.getIdea(currentActor(c), c.req.param('id'))));
  app.patch('/content/ideas/:id', async (c) =>
    c.json(await ideas.updateIdea(currentActor(c), c.req.param('id'), contentIdeaPatchSchema.parse(await c.req.json()))));
  app.delete('/content/ideas/:id', async (c) => {
    const { version } = contentIdeaDeleteQuerySchema.parse(c.req.query());
    await ideas.deleteIdea(currentActor(c), c.req.param('id'), version);
    return c.json({ ok: true });
  });
  app.post('/content/ideas/:id/to-content', async (c) =>
    c.json(await ideas.ideaToContent(currentActor(c), c.req.param('id'), contentIdeaToContentSchema.parse(await body(c))), 201));
  app.get('/content/brands/:id/rubric-balance', async (c) =>
    c.json(await ideas.rubricBalance(currentActor(c), c.req.param('id'), contentRubricBalanceQuerySchema.parse(c.req.query()))));
  // ── The publication's touch on a CRM lead (U7, KD10) ──
  app.get('/content/items/:id/crm-link', async (c) =>
    c.json({ data: await crmLinks.getCrmLink(currentActor(c), c.req.param('id')) }));
  app.post('/content/items/:id/crm-link', async (c) =>
    c.json(await crmLinks.linkItemToCrm(currentActor(c), c.req.param('id'), contentCrmLinkSchema.parse(await body(c))), 201));
  app.delete('/content/items/:id/crm-link', async (c) => {
    const { version } = contentCrmUnlinkQuerySchema.parse(c.req.query());
    return c.json(await crmLinks.unlinkItemFromCrm(currentActor(c), c.req.param('id'), version));
  });

  // ── A publication's media (U6): each change sends the publication's version ──
  app.post('/content/items/:id/assets', async (c) =>
    c.json(await items.attachAsset(currentActor(c), c.req.param('id'), contentItemAssetAttachSchema.parse(await c.req.json()))));
  app.put('/content/items/:id/assets', async (c) =>
    c.json(await items.reorderAssets(currentActor(c), c.req.param('id'), contentItemAssetOrderSchema.parse(await c.req.json()))));
  app.delete('/content/items/:id/assets/:assetVersionId', async (c) => {
    const { version } = contentItemAssetDetachQuerySchema.parse(c.req.query());
    return c.json(await items.detachAsset(currentActor(c), c.req.param('id'), c.req.param('assetVersionId'), version));
  });

  // ── Media library (U6) ──
  app.get('/content/assets', async (c) =>
    c.json({ data: await media.listAssets(currentActor(c), contentAssetListQuerySchema.parse(c.req.query())) }));
  app.post('/content/assets', async (c) =>
    c.json(await media.createAsset(currentActor(c), contentAssetInputSchema.parse(await c.req.json())), 201));
  app.get('/content/assets/:id', async (c) => c.json(await media.getAsset(currentActor(c), c.req.param('id'))));
  app.patch('/content/assets/:id', async (c) =>
    c.json(await media.updateAsset(currentActor(c), c.req.param('id'), contentAssetPatchSchema.parse(await c.req.json()))));
  app.delete('/content/assets/:id', async (c) => {
    const { version } = contentItemDeleteQuerySchema.parse(c.req.query());
    await media.deleteAsset(currentActor(c), c.req.param('id'), version);
    return c.json({ ok: true });
  });
  app.post('/content/assets/:id/versions', async (c) =>
    c.json(await media.addAssetVersion(currentActor(c), c.req.param('id'), contentAssetVersionInputSchema.parse(await c.req.json())), 201));
  app.post('/content/asset-versions/:id/reject', async (c) =>
    c.json(await media.rejectAssetVersion(currentActor(c), c.req.param('id'), contentAssetRejectSchema.parse(await c.req.json()))));
  app.get('/content/assets/:id/activity', async (c) =>
    c.json({ data: await media.assetActivity(currentActor(c), c.req.param('id')) }));

  return app;
}
