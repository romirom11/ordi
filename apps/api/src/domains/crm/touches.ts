/**
 * Social touches on the CRM side (content plan 2026-11-30-001, KD10, R20-R21).
 *
 * A touch is a sales activity that is either a publication's comment or
 * reply linked to the lead (`content_item_id`, type social_comment), or a
 * reply the lead sent back (type reply) – a DM included: DMs are not
 * publications.
 *
 * A touch copies its publication's topic (subject), target link (context)
 * and, once published, the live link (outcome). Those belong to the brand's
 * project, which not every CRM reader can open: such a reader sees the touch
 * as its type, channel, date and status only. Every read path that hands out
 * sales activities passes them through hideUnseenTouches, so the API never
 * sends the publication's topic or links to them:
 * - GET /sales-activities, and its PATCH answer;
 * - the next activity on the lead and deal lists and in the lead export;
 * - the sales work queue;
 * - GET /sales-touches.
 * A guest never reaches the CRM at all: every CRM route needs crm.read.
 */
import { getDb, schema, eq, and, or, isNull, isNotNull, inArray, desc } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import {
  contentItemVisibleToGuest, LEAD_REPLY_ACTIVITY_TYPE, SOCIAL_TOUCH_ACTIVITY_TYPE,
  type leadReplyInputSchema,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { writeActivity } from '../../core/activity';
import { err } from '../../lib/errors';
import { isGuest, visibleBrands } from '../content/access';
import { assertContactCompany, boundedLimit } from './common';
import { assertSalesWrite } from './sales-access';

const { salesActivities, contentItems, contentAccounts, contentNetworks, contentBrands, leads } = schema;

/** The fields of a sales activity that carry a publication's words or links. */
export interface TouchFields {
  contentItemId: string | null;
  subject: string | null;
  context: string | null;
  outcome?: string | null;
}

/**
 * The publications, of these, the actor may see by the content rule
 * (assertItem): a live publication whose brand's project they can open, and
 * for a guest only from review on.
 */
export async function visiblePublicationIds(actor: Actor, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Set();
  const brandIds = (await visibleBrands(actor)).map((b) => b.id);
  if (!brandIds.length) return new Set();
  const { db } = getDb();
  const rows = await db.select({ id: contentItems.id, status: contentItems.status, pausedFrom: contentItems.pausedFrom })
    .from(contentItems)
    .where(and(inArray(contentItems.id, unique), isNull(contentItems.deletedAt), inArray(contentItems.brandId, brandIds)));
  const guest = isGuest(actor);
  return new Set(rows.filter((r) => !guest || contentItemVisibleToGuest(r.status, r.pausedFrom)).map((r) => r.id));
}

/**
 * The same rows, with each touch of a publication the actor cannot see cut
 * down to what any CRM reader may know: its type, channel, date and status.
 * The topic, target link, live link and the publication's id are dropped.
 */
export async function hideUnseenTouches<T extends TouchFields>(actor: Actor, rows: T[]): Promise<T[]> {
  const linked = rows.filter((r) => r.contentItemId).map((r) => r.contentItemId!);
  if (!linked.length) return rows;
  const visible = await visiblePublicationIds(actor, linked);
  return rows.map((r) => {
    if (!r.contentItemId || visible.has(r.contentItemId)) return r;
    return { ...r, contentItemId: null, subject: null, context: null, ...('outcome' in r ? { outcome: null } : {}) };
  });
}

/** One row of a lead's, contact's or company's social touches. */
export interface SocialTouchView {
  id: string;
  type: string;
  status: string;
  channel: string | null;
  subject: string | null;
  context: string | null;
  outcome: string | null;
  dueAt: string;
  completedAt: string | null;
  ownerId: string | null;
  leadId: string | null;
  dealId: string | null;
  companyId: string;
  contactId: string | null;
  version: number;
  /** A publication's touch the reader cannot open: shown as channel, date and status only. */
  hidden: boolean;
  /** The publication behind a touch, for a reader who can open it. */
  publication: {
    id: string;
    type: string;
    status: string;
    topic: string;
    targetUrl: string | null;
    publishedUrl: string | null;
    brand: { id: string; name: string; color: string };
    account: { handle: string; network: { kind: string; name: string } };
  } | null;
}

/**
 * The social touches of exactly one lead, contact or company, newest first:
 * comments and replies from the content plan linked to them, and the
 * replies they sent back. A deal's touch (the lead was converted) is listed
 * only to a reader of deals.
 */
export async function listSocialTouches(actor: Actor, q: { leadId?: string; contactId?: string; companyId?: string; limit?: number }): Promise<SocialTouchView[]> {
  const given = [q.leadId, q.contactId, q.companyId].filter(Boolean).length;
  if (given !== 1) throw err.validation('Give exactly one of leadId, contactId or companyId');
  const { db } = getDb();
  const rows = await db.select().from(salesActivities).where(and(
    isNull(salesActivities.deletedAt),
    or(isNotNull(salesActivities.contentItemId), eq(salesActivities.type, LEAD_REPLY_ACTIVITY_TYPE), eq(salesActivities.type, SOCIAL_TOUCH_ACTIVITY_TYPE)),
    q.leadId ? eq(salesActivities.leadId, q.leadId) : undefined,
    q.contactId ? eq(salesActivities.contactId, q.contactId) : undefined,
    q.companyId ? eq(salesActivities.companyId, q.companyId) : undefined,
    actor.access.permissions.has('deals.read') ? undefined : isNull(salesActivities.dealId),
  )).orderBy(desc(salesActivities.dueAt), desc(salesActivities.createdAt)).limit(boundedLimit(q.limit, 100, 200));
  const shown = await hideUnseenTouches(actor, rows);
  const itemIds = shown.map((r) => r.contentItemId).filter((x): x is string => !!x);
  const pubs = itemIds.length
    ? await db.select({ item: contentItems, account: contentAccounts, network: contentNetworks, brand: contentBrands })
      .from(contentItems)
      .innerJoin(contentAccounts, eq(contentAccounts.id, contentItems.accountId))
      .innerJoin(contentNetworks, eq(contentNetworks.id, contentAccounts.networkId))
      .innerJoin(contentBrands, eq(contentBrands.id, contentItems.brandId))
      .where(inArray(contentItems.id, itemIds))
    : [];
  const pubById = new Map(pubs.map((p) => [p.item.id, p]));
  return shown.map((r, i) => {
    const p = r.contentItemId ? pubById.get(r.contentItemId) : undefined;
    return {
      id: r.id, type: r.type, status: r.status, channel: r.channel,
      subject: r.subject, context: r.context, outcome: r.outcome,
      dueAt: r.dueAt.toISOString(), completedAt: r.completedAt ? r.completedAt.toISOString() : null,
      ownerId: r.ownerId, leadId: r.leadId, dealId: r.dealId, companyId: r.companyId, contactId: r.contactId,
      version: r.version,
      hidden: !!rows[i]!.contentItemId && !r.contentItemId,
      publication: p ? {
        id: p.item.id, type: p.item.type, status: p.item.status, topic: p.item.topic,
        targetUrl: p.item.targetUrl, publishedUrl: p.item.publishedUrl,
        brand: { id: p.brand.id, name: p.brand.name, color: p.brand.color },
        account: { handle: p.account.handle, network: { kind: p.network.kind, name: p.network.name } },
      } : null,
    };
  });
}

/** The first line of a reply, cut to fit a subject. */
function replySubject(text: string): string {
  const line = text.split('\n').map((l) => l.trim()).find(Boolean) ?? text.trim();
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * A lead's reply, as it arrived (R21): a completed `reply` activity on the
 * lead, and – when asked – the follow-up it calls for, planned in the same
 * transaction. A DM is logged the same way, with the network as its channel.
 */
export async function logLeadReply(actor: Actor, leadId: string, input: z.infer<typeof leadReplyInputSchema>) {
  assertSalesWrite(actor, null);
  const { db } = getDb();
  return db.transaction(async (tx) => {
    const [lead] = await tx.select().from(leads).where(and(eq(leads.id, leadId), isNull(leads.deletedAt))).for('update');
    if (!lead) throw err.notFound('Lead not found');
    if (lead.status === 'converted') {
      throw err.domain('This lead was converted into a deal; log the reply on the deal with complete_sales_activity or a new activity there.');
    }
    const contactId = input.contactId === undefined ? lead.contactId : input.contactId;
    await assertContactCompany(lead.companyId, contactId, tx);
    const receivedAt = input.receivedAt ? new Date(input.receivedAt) : new Date();
    const activityId = ulid();
    await tx.insert(salesActivities).values({
      id: activityId,
      leadId: lead.id,
      dealId: null,
      companyId: lead.companyId,
      contactId: contactId ?? null,
      type: LEAD_REPLY_ACTIVITY_TYPE,
      status: 'completed',
      channel: input.channel,
      subject: replySubject(input.text),
      context: input.text,
      outcome: input.url ?? null,
      dueAt: receivedAt,
      completedAt: receivedAt,
      ownerId: lead.ownerId ?? actor.userId,
      createdBy: actor.userId,
    });
    await writeActivity(tx, {
      entityType: 'lead', entityId: lead.id, action: 'sales_activity_completed',
      after: { activityId, type: LEAD_REPLY_ACTIVITY_TYPE, channel: input.channel, status: 'completed' },
      actorId: actor.userId, actorType: actor.actorType,
    });
    let followUpActivityId: string | null = null;
    if (input.followUp) {
      // Planning the next step brings a lead out of nurture, as scheduling one does (createSalesActivity).
      if (lead.status === 'nurture') {
        await tx.update(leads).set({ status: 'ready', nurtureUntil: null }).where(eq(leads.id, lead.id));
        await writeActivity(tx, {
          entityType: 'lead', entityId: lead.id, action: 'updated',
          before: { status: lead.status, nurtureUntil: lead.nurtureUntil }, after: { status: 'ready', nurtureUntil: null },
          actorId: actor.userId, actorType: actor.actorType,
        });
      }
      followUpActivityId = ulid();
      await tx.insert(salesActivities).values({
        id: followUpActivityId,
        leadId: lead.id,
        dealId: null,
        companyId: lead.companyId,
        contactId: contactId ?? null,
        type: input.followUp.type,
        status: 'planned',
        channel: input.channel,
        subject: input.followUp.subject ?? null,
        dueAt: new Date(input.followUp.dueAt),
        ownerId: input.followUp.ownerId ?? lead.ownerId ?? actor.userId,
        createdBy: actor.userId,
      });
      await writeActivity(tx, {
        entityType: 'lead', entityId: lead.id, action: 'sales_activity_created',
        after: { activityId: followUpActivityId, type: input.followUp.type, dueAt: input.followUp.dueAt },
        actorId: actor.userId, actorType: actor.actorType,
      });
    }
    return { activityId, followUpActivityId };
  });
}
