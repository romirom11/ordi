/**
 * Linking a publication to the CRM, unit U7 (plan 2026-11-30-001, KD10, R20).
 *
 * Only a comment or a reply batch is linked: a public answer under someone's
 * post, which is a touch on that person as a lead. The link is a sales
 * activity carrying the publication's id (`sales_activities.content_item_id`),
 * so the lead card's activity list and the sales work queue show it as they
 * show any other step:
 * - type social_comment, channel the network (linkedin, x…), subject the
 *   topic, context the target link, due at the publish time;
 * - planned until the publication is marked published, which completes it in
 *   the same transaction with the live link as its outcome;
 * - one live touch per publication; unlinking cancels a planned one, and
 *   leaves a completed one in the CRM's history without the publication's
 *   words or links, since it no longer answers to the brand's project.
 *
 * A sales activity hangs on a lead or a deal, so a contact or a company is
 * linked through its open lead, or its open deal when it has no open lead.
 *
 * Who may link: someone who can see the publication and holds crm.write
 * (deals.write too, when it lands on a deal). A guest of the brand's project
 * never reaches the CRM. Who reads the touch's topic and links: those who can
 * see the publication (crm/touches.ts).
 *
 * A DM is never a publication: it is logged on the lead as a reply or an
 * outreach activity (crm/touches.ts, logLeadReply).
 */
import { getDb, schema, eq, and, ne, isNull, desc, inArray, notInArray } from '@ordi/db';
import { ulid } from 'ulid';
import type { z } from 'zod';
import { CONTENT_ITEM_TYPES_WITH_TARGET, SOCIAL_TOUCH_ACTIVITY_TYPE, type contentCrmLinkSchema } from '@ordi/shared';
import type { Actor } from '../../context';
import { writeActivity } from '../../core/activity';
import { assertVersion, assertUpdated } from '../../core/locking';
import { err } from '../../lib/errors';
import { assertContactCompany, wakeNurtureLead } from '../crm/common';
import { assertSalesWrite } from '../crm/sales-access';
import { assertItem, isGuest, type ItemRow } from './access';

const { salesActivities, leads, deals, dealStages, contacts, companies, contentItems, contentAccounts, contentNetworks, users } = schema;

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['db']['transaction']>[0]>[0];
type ActivityRow = typeof salesActivities.$inferSelect;

/** Lead statuses with no more work on them: a touch is not linked to such a lead through its contact or company. */
const CLOSED_LEAD_STATUSES = ['converted', 'disqualified', 'no_response'];

/** What the publication card shows of its link. */
export interface ContentCrmLinkView {
  activityId: string;
  status: string;
  version: number;
  channel: string | null;
  dueAt: string;
  completedAt: string | null;
  lead: { id: string; title: string } | null;
  deal: { id: string; title: string } | null;
  company: { id: string; name: string };
  contact: { id: string; name: string } | null;
  owner: { id: string; name: string } | null;
}

function linkable(type: string): boolean {
  return (CONTENT_ITEM_TYPES_WITH_TARGET as readonly string[]).includes(type);
}

/** A guest of the brand's project never reaches the CRM, whatever their role holds. */
function assertNotGuest(actor: Actor): void {
  if (isGuest(actor)) throw err.forbidden('A guest of the project cannot link publications to the CRM.', 'projects.read');
}

/** The live touch of a publication: planned or completed, not cancelled. */
async function liveTouch(reader: Pick<Tx, 'select'>, itemId: string, lock = false): Promise<ActivityRow | undefined> {
  const query = reader.select().from(salesActivities).where(and(
    eq(salesActivities.contentItemId, itemId), ne(salesActivities.status, 'cancelled'), isNull(salesActivities.deletedAt),
  ));
  const [row] = lock ? await query.for('update') : await query;
  return row;
}

/** The link as this actor may read it: a deal they do not read is left out. */
async function linkViewFor(reader: Pick<Tx, 'select'>, actor: Actor, a: ActivityRow): Promise<ContentCrmLinkView> {
  const view = await linkView(reader, a);
  return a.dealId && !actor.access.permissions.has('deals.read') ? { ...view, deal: null } : view;
}

async function linkView(reader: Pick<Tx, 'select'>, a: ActivityRow): Promise<ContentCrmLinkView> {
  const [lead] = a.leadId ? await reader.select({ id: leads.id, title: leads.title }).from(leads).where(eq(leads.id, a.leadId)) : [];
  const [deal] = a.dealId ? await reader.select({ id: deals.id, title: deals.title }).from(deals).where(eq(deals.id, a.dealId)) : [];
  const [company] = await reader.select({ id: companies.id, name: companies.name }).from(companies).where(eq(companies.id, a.companyId));
  const [contact] = a.contactId
    ? await reader.select({ id: contacts.id, firstName: contacts.firstName, lastName: contacts.lastName }).from(contacts).where(eq(contacts.id, a.contactId))
    : [];
  const [owner] = a.ownerId ? await reader.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, a.ownerId)) : [];
  return {
    activityId: a.id, status: a.status, version: a.version, channel: a.channel,
    dueAt: a.dueAt.toISOString(), completedAt: a.completedAt ? a.completedAt.toISOString() : null,
    lead: lead ?? null, deal: deal ?? null,
    company: company ?? { id: a.companyId, name: '' },
    contact: contact ? { id: contact.id, name: [contact.firstName, contact.lastName].filter(Boolean).join(' ') } : null,
    owner: owner ?? null,
  };
}

interface Parent { leadId: string | null; dealId: string | null; companyId: string; contactId: string | null }

/** The newest open deal of a company: not won or lost. */
async function openDeal(tx: Tx, companyId: string) {
  const [deal] = await tx.select({ id: deals.id }).from(deals)
    .innerJoin(dealStages, eq(dealStages.id, deals.stageId))
    .where(and(eq(deals.companyId, companyId), isNull(deals.deletedAt), eq(dealStages.isWon, false), eq(dealStages.isLost, false)))
    .orderBy(desc(deals.createdAt)).limit(1);
  return deal;
}

/** The newest lead still being worked, among those the condition picks. */
async function openLead(tx: Tx, where: ReturnType<typeof eq>) {
  const [lead] = await tx.select({ id: leads.id, contactId: leads.contactId }).from(leads)
    .where(and(where, isNull(leads.deletedAt), notInArray(leads.status, CLOSED_LEAD_STATUSES)))
    .orderBy(desc(leads.createdAt)).limit(1);
  return lead;
}

const NO_OPEN_RECORD = 'has no open lead or deal to hang the touch on: create a lead for it first (create_lead), then link to the lead';

/** Where the touch hangs: the lead given, or the open lead (else open deal) of the contact or company given. */
async function resolveParent(tx: Tx, input: z.infer<typeof contentCrmLinkSchema>): Promise<Parent> {
  if (input.leadId) {
    const [lead] = await tx.select().from(leads).where(and(eq(leads.id, input.leadId), isNull(leads.deletedAt)));
    if (!lead) throw err.notFound('Lead not found');
    if (lead.status === 'converted') throw err.domain('This lead was converted into a deal: link the publication to its company or contact instead, and it lands on the deal.');
    return { leadId: lead.id, dealId: null, companyId: lead.companyId, contactId: lead.contactId };
  }
  if (input.contactId) {
    const [contact] = await tx.select().from(contacts).where(and(eq(contacts.id, input.contactId), isNull(contacts.deletedAt)));
    if (!contact) throw err.notFound('Contact not found');
    const lead = (await openLead(tx, eq(leads.contactId, contact.id))) ?? (await openLead(tx, eq(leads.companyId, contact.companyId)));
    if (lead) return { leadId: lead.id, dealId: null, companyId: contact.companyId, contactId: contact.id };
    const deal = await openDeal(tx, contact.companyId);
    if (deal) return { leadId: null, dealId: deal.id, companyId: contact.companyId, contactId: contact.id };
    throw err.domain(`The contact ${NO_OPEN_RECORD}.`);
  }
  const [company] = await tx.select({ id: companies.id }).from(companies).where(and(eq(companies.id, input.companyId!), isNull(companies.deletedAt)));
  if (!company) throw err.notFound('Company not found');
  const lead = await openLead(tx, eq(leads.companyId, company.id));
  if (lead) return { leadId: lead.id, dealId: null, companyId: company.id, contactId: lead.contactId };
  const deal = await openDeal(tx, company.id);
  if (deal) return { leadId: null, dealId: deal.id, companyId: company.id, contactId: null };
  throw err.domain(`The company ${NO_OPEN_RECORD}.`);
}

function uniqueViolation(e: unknown): boolean {
  return (e as { code?: string })?.code === '23505';
}

/** The link the publication card shows, or null; for a CRM reader who can see the publication. */
export async function getCrmLink(actor: Actor, itemId: string): Promise<ContentCrmLinkView | null> {
  assertNotGuest(actor);
  await assertItem(actor, itemId, 'viewer');
  if (!actor.access.permissions.has('crm.read')) throw err.forbidden('Missing permission crm.read', 'crm.read');
  const { db } = getDb();
  const touch = await liveTouch(db, itemId);
  // Linked to a deal this reader does not read: the deal is left out.
  return touch ? linkViewFor(db, actor, touch) : null;
}

/** Link a comment or reply to a lead, contact or company (R20): a touch on its lead or deal. */
export async function linkItemToCrm(actor: Actor, itemId: string, input: z.infer<typeof contentCrmLinkSchema>): Promise<ContentCrmLinkView> {
  assertNotGuest(actor);
  const { item } = await assertItem(actor, itemId, 'viewer');
  assertSalesWrite(actor, null);
  if (!linkable(item.type)) {
    throw err.domain('Only a comment or a reply batch is linked to the CRM: a public answer under someone\'s post. A DM is not a publication; log it on the lead with log_lead_reply or a sales activity.', { field: 'type' });
  }
  assertVersion(item, input.version, { id: item.id, version: item.version, type: item.type, status: item.status });
  const { db } = getDb();
  try {
    return await db.transaction(async (tx) => {
      const parent = await resolveParent(tx, input);
      assertSalesWrite(actor, parent.dealId);
      await assertContactCompany(parent.companyId, parent.contactId, tx);
      const existing = await liveTouch(tx, itemId);
      if (existing) throw err.conflict('This publication is already linked to the CRM: unlink it first to link it elsewhere.', await linkViewFor(tx, actor, existing));
      // The owner is the person who writes the comment; an agent's touch is owned by whoever linked it.
      const [assignee] = item.assigneeId
        ? await tx.select({ id: users.id, actorType: users.actorType }).from(users).where(eq(users.id, item.assigneeId))
        : [];
      const ownerId = assignee?.actorType === 'user' ? assignee.id : actor.userId;
      const published = item.status === 'published';
      const dueAt = item.publishAt ?? item.publishedAt ?? new Date();
      const id = ulid();
      // A step planned ahead on a nurture lead brings it back, as scheduling one does (createSalesActivity).
      if (parent.leadId && !published && dueAt.getTime() > Date.now()) {
        const [lead] = await tx.select({ id: leads.id, status: leads.status, nurtureUntil: leads.nurtureUntil })
          .from(leads).where(eq(leads.id, parent.leadId));
        if (lead) await wakeNurtureLead(tx, actor, lead);
      }
      await tx.insert(salesActivities).values({
        id, ...parent,
        type: SOCIAL_TOUCH_ACTIVITY_TYPE,
        status: published ? 'completed' : 'planned',
        channel: await networkKindOf(tx, item.accountId),
        subject: item.topic || null,
        context: item.targetUrl,
        outcome: published ? item.publishedUrl : null,
        dueAt,
        completedAt: published ? (item.publishedAt ?? new Date()) : null,
        ownerId,
        contentItemId: item.id,
        createdBy: actor.userId,
      });
      // The trails name records by id: the topic is the brand project's to read.
      // The CRM's trail does not name the publication either: every CRM reader
      // reads it, not only those who can open the brand's project.
      await writeActivity(tx, {
        entityType: parent.leadId ? 'lead' : 'deal', entityId: parent.leadId ?? parent.dealId!,
        action: 'sales_activity_created',
        after: { activityId: id, type: SOCIAL_TOUCH_ACTIVITY_TYPE },
        actorId: actor.userId, actorType: actor.actorType,
      });
      await writeActivity(tx, {
        entityType: 'content_item', entityId: item.id, action: 'crm_linked',
        after: { activityId: id, leadId: parent.leadId, dealId: parent.dealId, companyId: parent.companyId },
        actorId: actor.userId, actorType: actor.actorType,
      });
      const [row] = await tx.select().from(salesActivities).where(eq(salesActivities.id, id));
      return linkViewFor(tx, actor, row!);
    });
  } catch (e) {
    // Two links at once: the one-live-touch index lets only the first in.
    if (uniqueViolation(e)) throw err.conflict('This publication is already linked to the CRM: unlink it first to link it elsewhere.');
    throw e;
  }
}

/**
 * Unlink: a planned touch is cancelled; a completed one stays in the CRM's
 * history as a social comment on that date, without the publication's
 * topic and links, which no longer answer to it.
 */
export async function unlinkItemFromCrm(actor: Actor, itemId: string, version?: number): Promise<{ ok: true; activityId: string; status: 'cancelled' | 'completed' }> {
  assertNotGuest(actor);
  await assertItem(actor, itemId, 'viewer');
  assertSalesWrite(actor, null);
  const { db } = getDb();
  return db.transaction(async (tx) => {
    const touch = await liveTouch(tx, itemId, true);
    if (!touch) throw err.notFound('This publication is not linked to the CRM');
    assertSalesWrite(actor, touch.dealId);
    assertVersion(touch, version, await linkViewFor(tx, actor, touch));
    const planned = touch.status === 'planned';
    const [row] = await tx.update(salesActivities)
      .set(planned
        ? { status: 'cancelled' }
        : { contentItemId: null, subject: null, context: null, outcome: null })
      .where(and(eq(salesActivities.id, touch.id), eq(salesActivities.version, touch.version)))
      .returning({ id: salesActivities.id });
    assertUpdated(row, null);
    await writeActivity(tx, {
      entityType: touch.leadId ? 'lead' : 'deal', entityId: touch.leadId ?? touch.dealId!,
      action: planned ? 'sales_activity_cancelled' : 'sales_activity_updated',
      before: { activityId: touch.id, status: touch.status, linked: true },
      after: planned ? { activityId: touch.id, status: 'cancelled', linked: false } : { activityId: touch.id, status: touch.status, linked: false },
      actorId: actor.userId, actorType: actor.actorType,
    });
    await writeActivity(tx, {
      entityType: 'content_item', entityId: itemId, action: 'crm_unlinked',
      before: { activityId: touch.id, leadId: touch.leadId, dealId: touch.dealId, companyId: touch.companyId },
      actorId: actor.userId, actorType: actor.actorType,
    });
    return { ok: true as const, activityId: touch.id, status: planned ? 'cancelled' as const : 'completed' as const };
  });
}

/* ───────────── What publication changes do to their touch (items.ts) ───────────── */

/**
 * Marked published: its planned touch is completed in the same transaction,
 * with the live link as the outcome.
 */
export async function completeTouchOnPublish(tx: Tx, actor: Actor, item: ItemRow): Promise<void> {
  const [done] = await tx.update(salesActivities)
    .set({ status: 'completed', outcome: item.publishedUrl, completedAt: item.publishedAt ?? new Date() })
    .where(and(eq(salesActivities.contentItemId, item.id), eq(salesActivities.status, 'planned'), isNull(salesActivities.deletedAt)))
    .returning();
  if (!done) return;
  await writeActivity(tx, {
    entityType: done.leadId ? 'lead' : 'deal', entityId: done.leadId ?? done.dealId!,
    action: 'sales_activity_completed',
    before: { activityId: done.id, status: 'planned' },
    after: { activityId: done.id, status: 'completed' },
    actorId: actor.userId, actorType: actor.actorType,
  });
}

/** The network kind an account posts to: a touch's channel. */
async function networkKindOf(tx: Tx, accountId: string): Promise<string | null> {
  const [net] = await tx.select({ kind: contentNetworks.kind }).from(contentAccounts)
    .innerJoin(contentNetworks, eq(contentNetworks.id, contentAccounts.networkId))
    .where(eq(contentAccounts.id, accountId));
  return net?.kind ?? null;
}

/**
 * Its topic, target, time or account changed: a planned touch follows, so the
 * CRM shows what goes out, where and when. Another account may post to
 * another network, which is the touch's channel.
 */
export async function syncTouchOnEdit(tx: Tx, after: ItemRow, changed: ReadonlySet<string>): Promise<void> {
  if (!changed.has('topic') && !changed.has('targetUrl') && !changed.has('publishAt') && !changed.has('accountId')) return;
  await tx.update(salesActivities)
    .set({
      ...(changed.has('topic') ? { subject: after.topic || null } : {}),
      ...(changed.has('targetUrl') ? { context: after.targetUrl } : {}),
      ...(changed.has('publishAt') && after.publishAt ? { dueAt: after.publishAt } : {}),
      ...(changed.has('accountId') ? { channel: await networkKindOf(tx, after.accountId) } : {}),
    })
    .where(and(eq(salesActivities.contentItemId, after.id), eq(salesActivities.status, 'planned'), isNull(salesActivities.deletedAt)));
}

/**
 * An account moved to another network (service.ts, updateAccount): the
 * planned touches of its publications take the new network as their channel.
 */
export async function syncTouchChannelOnAccount(tx: Tx, accountId: string): Promise<void> {
  await tx.update(salesActivities)
    .set({ channel: await networkKindOf(tx, accountId) })
    .where(and(
      inArray(salesActivities.contentItemId, tx.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.accountId, accountId))),
      eq(salesActivities.status, 'planned'), isNull(salesActivities.deletedAt),
    ));
}

/** A linked publication stays a comment or a reply batch: a post is not a touch on a lead. */
export async function assertTypeKeepsLink(itemId: string, nextType: string): Promise<void> {
  if (linkable(nextType)) return;
  const { db } = getDb();
  if (await liveTouch(db, itemId)) {
    throw err.domain('This publication is linked to the CRM as a comment: unlink it first to make it another type.', { field: 'type' });
  }
}

/** Deleted: its planned touch is cancelled with it; a completed one is history and stays. */
export async function cancelTouchOnDelete(tx: Tx, actor: Actor, itemId: string): Promise<void> {
  await cancelPlannedTouches(tx, actor, eq(salesActivities.contentItemId, itemId));
}

/**
 * A brand deleted (service.ts, deleteBrand): its publications' planned
 * touches are cancelled with it, so none is left in the Work queue for a
 * publication that will not go out. Completed ones are history and stay.
 */
export async function cancelTouchesOnBrandDelete(tx: Tx, actor: Actor, brandId: string): Promise<void> {
  await cancelPlannedTouches(tx, actor, inArray(
    salesActivities.contentItemId,
    tx.select({ id: contentItems.id }).from(contentItems).where(eq(contentItems.brandId, brandId)),
  ));
}

async function cancelPlannedTouches(tx: Tx, actor: Actor, which: ReturnType<typeof eq>): Promise<void> {
  const cancelled = await tx.update(salesActivities).set({ status: 'cancelled' })
    .where(and(which, eq(salesActivities.status, 'planned'), isNull(salesActivities.deletedAt)))
    .returning({ id: salesActivities.id, leadId: salesActivities.leadId, dealId: salesActivities.dealId });
  for (const a of cancelled) {
    await writeActivity(tx, {
      entityType: a.leadId ? 'lead' : 'deal', entityId: a.leadId ?? a.dealId!,
      action: 'sales_activity_cancelled',
      before: { activityId: a.id, status: 'planned' }, after: { activityId: a.id, status: 'cancelled' },
      actorId: actor.userId, actorType: actor.actorType,
    });
  }
}
