/**
 * Scheduled jobs (PRD §8.4, §8.7, §11.5, §11.6). All idempotent: safe to run more
 * often than required (reminder_log dedup, next_run guards, per-day snapshot unique).
 */
import { getDb, schema, eq, and, or, gt, lt, lte, isNull, isNotNull, sql, inArray, notInArray, desc } from '@ordi/db';
import { ulid } from 'ulid';
import { notInDeletedProject } from '../core/access';
import { giveToSoloPerson } from '../core/solo';
import { computeDocumentTotals, addMonthsIso, type EventFieldValues } from '@ordi/shared';
import { emit, publishEvent } from '../core/events';
import { postExpense, type DbOrTx } from '../domains/finance/ledger.service';
import { appLink, asLocale, loadBranding, renderEmail, tr } from '../lib/email-templates';
import { logger } from '../lib/logger';
import { runtimeConfig } from '../lib/runtime-config';
import { enqueueEmail } from './email-delivery';
import { sweepCredentialExpiry } from '../domains/agents/credentials';
import { runSecretExpiry } from '../domains/secrets/service';
import { writeActivity } from '../core/activity';
import { runAutomationTicker } from '../domains/automations/service';
import { pruneFailedCommits } from '../domains/integrations/pull-requests';

function today(): string {
  return new Date().toISOString().slice(0, 10);
}
function addFrequency(date: string, freq: string): string {
  if (freq === 'monthly') return addMonthsIso(date, 1);
  if (freq === 'quarterly') return addMonthsIso(date, 3);
  if (freq === 'yearly') return addMonthsIso(date, 12);
  const d = new Date(date + 'T00:00:00Z');
  if (freq === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (freq === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  return d.toISOString().slice(0, 10);
}

/** Create tasks from recurring rules whose next_run <= today. */
export async function runRecurringTasks(): Promise<void> {
  const { db } = getDb();
  const rules = await db.select().from(schema.recurringTasks)
    // Rules of a deleted project wait, untouched: a restore picks them up again.
    .where(and(eq(schema.recurringTasks.active, true), lte(schema.recurringTasks.nextRun, today()),
      notInDeletedProject(schema.recurringTasks.projectId)));
  for (const rule of rules) {
    const [tmpl] = await db.select().from(schema.taskTemplates).where(eq(schema.taskTemplates.id, rule.templateId));
    if (!tmpl) continue;
    const def = (tmpl.definition as any) ?? {};
    const [status] = await db.select().from(schema.taskStatuses)
      .where(eq(schema.taskStatuses.projectId, rule.projectId)).orderBy(schema.taskStatuses.position).limit(1);
    if (!status) continue;
    const taskId = ulid();
    const [created] = await db.insert(schema.tasks).values({
      id: taskId, projectId: rule.projectId, number: 0, title: def.titlePattern || tmpl.name,
      description: def.description ?? {}, statusId: status.id, priority: def.priority ?? 'none',
    }).returning({ number: schema.tasks.number });
    await giveToSoloPerson(db, [taskId]);
    const [project] = await db.select({ key: schema.projects.key }).from(schema.projects).where(eq(schema.projects.id, rule.projectId));
    await db.update(schema.recurringTasks)
      .set({ nextRun: addFrequency(rule.nextRun, rule.frequency === 'custom' ? 'weekly' : rule.frequency) })
      .where(eq(schema.recurringTasks.id, rule.id));
    await emit({
      type: 'task.created', aggregateType: 'task', aggregateId: taskId,
      payload: { ref: `${project?.key ?? ''}-${created!.number}`, taskId, projectId: rule.projectId } satisfies EventFieldValues<'task.created'>,
    });
  }
  if (rules.length) logger.info({ count: rules.length }, 'recurring tasks created');
}

/** Recurring invoices: create draft (or send), shift next_issue_date. */
export async function runRecurringInvoices(): Promise<void> {
  const { db } = getDb();
  const rules = await db.select().from(schema.recurringInvoices)
    .where(and(eq(schema.recurringInvoices.status, 'active'), lte(schema.recurringInvoices.nextIssueDate, today()),
      notInDeletedProject(schema.recurringInvoices.projectId)));
  for (const rule of rules) {
    if (rule.endDate && rule.endDate < today()) {
      await db.update(schema.recurringInvoices).set({ status: 'ended' }).where(eq(schema.recurringInvoices.id, rule.id));
      continue;
    }
    const items = (rule.itemsTemplate as any[]) ?? [];
    const totals = computeDocumentTotals({ items: items.map((i) => ({ quantity: i.quantity, unitPrice: i.unitPrice, taxRatePercent: 0 })) });
    const invoiceId = ulid();
    const number = await nextNumber('invoice');
    const dueDate = addFrequency(today(), 'monthly');
    await db.insert(schema.invoices).values({
      id: invoiceId, companyId: rule.companyId, projectId: rule.projectId, number,
      status: rule.autoSend ? 'sent' : 'draft', currency: rule.currency, issueDate: today(), dueDate,
      subtotal: String(totals.subtotal), taxTotal: String(totals.taxTotal), total: String(totals.total),
      source: 'recurring', publicToken: ulid(), sentAt: rule.autoSend ? new Date() : null,
    });
    for (const [i, it] of items.entries()) {
      await db.insert(schema.invoiceItems).values({
        id: ulid(), invoiceId, description: it.description, quantity: String(it.quantity),
        unitPrice: String(it.unitPrice), amount: String(it.quantity * it.unitPrice), position: String((i + 1) * 1000), source: 'manual',
      });
    }
    await db.update(schema.recurringInvoices)
      .set({ nextIssueDate: addFrequency(rule.nextIssueDate, rule.frequency) })
      .where(eq(schema.recurringInvoices.id, rule.id));
    await emit({
      type: 'invoice.created', aggregateType: 'invoice', aggregateId: invoiceId,
      payload: { ...({ number, companyId: rule.companyId } satisfies EventFieldValues<'invoice.created'>), source: 'recurring' },
    });
  }
}

/** Advance a YYYY-MM-DD date by one recurring-payment interval (UTC). */
function advanceInterval(date: string, interval: string): string {
  if (interval === 'weekly') {
    const d = new Date(date + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + 7);
    return d.toISOString().slice(0, 10);
  }
  if (interval === 'quarterly') return addMonthsIso(date, 3);
  if (interval === 'yearly') return addMonthsIso(date, 12);
  return addMonthsIso(date, 1);
}

/**
 * Recurring payments (subscriptions): for active rows due today or earlier,
 * advance next_date past today, stamp last_created_at, and – when
 * auto_create_expense is set – materialise a matching expense row. Idempotent:
 * next_date is advanced beyond today so a re-run in the same day is a no-op.
 */
export async function runRecurringPayments(): Promise<void> {
  const { db } = getDb();
  const t = today();
  const due = await db.select().from(schema.recurringPayments).where(and(
    eq(schema.recurringPayments.isActive, true),
    isNull(schema.recurringPayments.deletedAt),
    lte(schema.recurringPayments.nextDate, t),
  ));
  for (const rp of due) {
    if (rp.autoCreateExpense) {
      const expenseId = ulid();
      const description = rp.vendor ? `${rp.name} – ${rp.vendor}` : rp.name;
      await db.insert(schema.expenses).values({
        id: expenseId,
        companyId: rp.companyId ?? null,
        projectId: null,
        categoryId: null,
        amount: rp.amount,
        currency: rp.currency,
        date: rp.nextDate,
        description,
        billable: false,
        markup: '0',
        createdBy: rp.createdBy,
      });
      // Ledger mirror: same hook as user-created expenses (debit expense account / credit Bank).
      await postExpense(null, {
        id: expenseId, amount: rp.amount, currency: rp.currency, date: rp.nextDate,
        description, categoryId: null, projectId: null, companyId: rp.companyId ?? null,
      });
    }
    // Advance next_date until it is strictly in the future (catch up missed cycles).
    let next = advanceInterval(rp.nextDate, rp.interval);
    let guardCount = 0;
    while (next <= t && guardCount < 520) { next = advanceInterval(next, rp.interval); guardCount++; }
    await db.update(schema.recurringPayments)
      .set({ nextDate: next, lastCreatedAt: new Date() })
      .where(eq(schema.recurringPayments.id, rp.id));
  }
  if (due.length) logger.info({ count: due.length }, 'recurring payments processed');
}

/** The mail sender of an invoice's most recent send, from the activity log. */
async function lastInvoiceSenderId(invoiceId: string, db: DbOrTx): Promise<string | null> {
  const [row] = await db.select({ diff: schema.activityLog.diff }).from(schema.activityLog)
    .where(and(eq(schema.activityLog.entityType, 'invoice'), eq(schema.activityLog.entityId, invoiceId), eq(schema.activityLog.action, 'sent')))
    .orderBy(desc(schema.activityLog.createdAt))
    .limit(1);
  // Per-field diff: { senderId: { from: null, to: '<id>' } }.
  const senderId = (row?.diff as { senderId?: { to?: unknown } } | undefined)?.senderId?.to;
  return typeof senderId === 'string' ? senderId : null;
}

/**
 * Invoice reminders per reminder_rules, once per rule (reminder_log).
 *
 * An invoice gets one letter at a time: when several rules are due – the
 * invoice is old, a rule is new, the worker was down – only the latest one
 * writes and the ones before it are done with it. A rule whose day had come
 * before the invoice went out has nothing to remind about.
 */
export async function runReminders(): Promise<void> {
  const { db } = getDb();
  const rules = await db.select().from(schema.reminderRules).where(eq(schema.reminderRules.active, true));
  if (!rules.length) return;
  const day = today();
  const open = await db.select({ id: schema.invoices.id }).from(schema.invoices).where(and(
    isNull(schema.invoices.deletedAt), inArray(schema.invoices.status, OPEN_INVOICE_STATUSES),
    eq(schema.invoices.remindersPaused, false),
    // No payment deadline: nothing to remind about, and never overdue.
    isNotNull(schema.invoices.dueDate),
  ));
  const { invoiceSenderId } = await runtimeConfig();
  const branding = await loadBranding();
  for (const { id } of open) {
    // The reminder and its durable delivery request either both commit or
    // neither does. The invoice is locked, so the letter states what is owed
    // after a payment recorded a moment ago; SMTP is the email worker's.
    await db.transaction(async (tx) => {
      const [inv] = await tx.select().from(schema.invoices).where(eq(schema.invoices.id, id)).for('update');
      if (!inv?.dueDate || inv.deletedAt || inv.remindersPaused || !OPEN_INVOICE_STATUSES.includes(inv.status)) return;
      const due = rules.map((rule) => ({ ...rule, on: addDays(inv.dueDate!, rule.offsetDays) }))
        .filter((r) => r.on <= day).sort((x, y) => x.offsetDays - y.offsetDays);
      const latest = due.at(-1);
      if (!latest) return;
      const logged = await tx.select({ ruleId: schema.reminderLog.ruleId }).from(schema.reminderLog).where(eq(schema.reminderLog.invoiceId, id));
      const done = new Set(logged.map((l) => l.ruleId));
      const fresh = due.filter((r) => !done.has(r.id));
      if (!fresh.length) return;
      const cycle = ulid();
      const close = () => tx.insert(schema.reminderLog)
        .values(fresh.map((r) => ({ id: r.id === latest.id ? cycle : ulid(), invoiceId: id, ruleId: r.id }))).onConflictDoNothing();

      const issuedOn = inv.sentAt?.toISOString().slice(0, 10);
      if (done.has(latest.id) || (issuedOn && latest.on <= issuedOn)) return void await close();
      const [company] = await tx.select().from(schema.companies).where(eq(schema.companies.id, inv.companyId));
      // Nowhere to write yet: the reminder is still owed once there is an address.
      if (!company?.billingEmail) return;
      const [credit] = await tx.select({ total: sql<string>`coalesce(sum(${schema.creditNotes.amount}), 0)` }).from(schema.creditNotes).where(eq(schema.creditNotes.invoiceId, id));
      const owed = Number(inv.total) - Number(inv.amountPaid) - Number(credit?.total ?? 0);
      if (!(owed >= 0.005)) return;

      const locale = asLocale(inv.language);
      const overdue = inv.dueDate < day;
      const partly = owed < Number(inv.total);
      const vars = {
        number: inv.number,
        workspace: branding.workspaceName,
        amount: `${owed.toFixed(2)} ${inv.currency}`,
        total: `${inv.total} ${inv.currency}`,
        dueDate: inv.dueDate,
      };
      const rendered = renderEmail({
        locale,
        branding,
        heading: tr(locale, 'reminder.heading', vars),
        paragraphs: [tr(locale, `reminder.${partly ? 'rest' : 'body'}${overdue ? 'Overdue' : ''}`, vars)],
        cta: { label: tr(locale, 'reminder.cta'), url: appLink(`/i/${inv.publicToken}`) },
        note: tr(locale, 'reminder.thanks'),
      });
      await enqueueEmail({
        // The log row's id: a moved deadline clears the log, and its reminders are new letters.
        idempotencyKey: `invoice-reminder:${id}:${latest.id}:${cycle}`,
        // Follow up from the address the invoice went out from.
        senderId: (await lastInvoiceSenderId(id, tx)) ?? invoiceSenderId,
        to: company.billingEmail,
        subject: tr(locale, overdue ? 'reminder.subjectOverdue' : 'reminder.subject', vars),
        body: rendered.text,
        html: rendered.html,
      }, tx);
      await close();
    });
  }
}

/** Invoices a client still owes on: what can fall overdue. */
const OPEN_INVOICE_STATUSES = ['sent', 'viewed', 'partially_paid'];

/**
 * invoice.overdue, once per overdue spell (plan 2026-11-28-001, U7): an open
 * invoice past its due date is announced once, marked by
 * overdue_announced_at, whatever the reminder rules and whether its
 * reminders are paused. The mark goes when the invoice stops being overdue
 * – paid, canceled, its due date ahead or gone – here, and when its due date
 * changes or a payment is recorded on it (finance/service.ts): a spell after
 * that is news again.
 */
export async function runOverdueInvoices(): Promise<number> {
  const { db } = getDb();
  const day = today();
  await db.update(schema.invoices).set({ overdueAnnouncedAt: null }).where(and(
    isNotNull(schema.invoices.overdueAnnouncedAt),
    or(
      notInArray(schema.invoices.status, OPEN_INVOICE_STATUSES),
      isNull(schema.invoices.dueDate),
      sql`${schema.invoices.dueDate} >= ${day}`,
    ),
  ));
  const stillOverdue = and(
    isNull(schema.invoices.deletedAt), inArray(schema.invoices.status, OPEN_INVOICE_STATUSES),
    isNotNull(schema.invoices.dueDate), lt(schema.invoices.dueDate, day), isNull(schema.invoices.overdueAnnouncedAt),
  );
  const due = await db.select({ id: schema.invoices.id }).from(schema.invoices).where(stillOverdue);
  let announced = 0;
  for (const { id } of due) {
    await db.transaction(async (tx) => {
      // The mark and the event commit together; a second sweep at once finds the mark.
      const [inv] = await tx.update(schema.invoices).set({ overdueAnnouncedAt: new Date() })
        .where(and(eq(schema.invoices.id, id), stillOverdue))
        .returning({ number: schema.invoices.number, companyId: schema.invoices.companyId });
      if (!inv) return;
      await publishEvent(tx, {
        type: 'invoice.overdue', aggregateType: 'invoice', aggregateId: id,
        payload: { ref: inv.number, companyId: inv.companyId } satisfies EventFieldValues<'invoice.overdue'>,
      });
      announced++;
    });
  }
  return announced;
}

/** Daily burndown snapshot per active cycle. */
export async function runCycleSnapshots(): Promise<void> {
  const { db } = getDb();
  const cycles = await db.select().from(schema.cycles)
    .where(and(eq(schema.cycles.status, 'active'), notInDeletedProject(schema.cycles.projectId)));
  for (const cycle of cycles) {
    const [row] = await db.execute(sql`
      select count(*)::int as open_count, coalesce(sum(t.estimate),0) as open_estimate
      from tasks t join task_statuses ts on ts.id = t.status_id
      where t.cycle_id = ${cycle.id} and t.deleted_at is null and ts.category not in ('done','canceled')`) as any[];
    await db.insert(schema.cycleSnapshots).values({
      id: ulid(), cycleId: cycle.id, date: today(),
      openCount: Number(row?.open_count ?? 0), openEstimate: String(row?.open_estimate ?? 0),
    }).onConflictDoNothing();
  }
}

/** Auto-activate cycles whose start date has arrived; expire quotes. */
export async function runCycleActivation(): Promise<void> {
  const { db } = getDb();
  await db.update(schema.cycles).set({ status: 'active' })
    .where(and(eq(schema.cycles.status, 'upcoming'), lte(schema.cycles.startDate, today()),
      notInDeletedProject(schema.cycles.projectId)));
}

export async function runQuoteExpiry(): Promise<void> {
  const { db } = getDb();
  const expired = await db.select().from(schema.quotes)
    .where(and(inArray(schema.quotes.status, ['sent', 'viewed']), lte(schema.quotes.validUntil, today())));
  for (const q of expired) {
    if (!q.validUntil) continue;
    await db.update(schema.quotes).set({ status: 'expired' }).where(eq(schema.quotes.id, q.id));
  }
}

export async function runAllDailyJobs(): Promise<void> {
  await runCycleActivation();
  await runRecurringTasks();
  await runRecurringInvoices();
  await runRecurringPayments();
  await runReminders();
  await runOverdueInvoices();
  await runCycleSnapshots();
  await runQuoteExpiry();
  await runAgentCredentialExpiry();
  await runSecretExpiry();
  await pruneFailedCommits();
}

/** R11: expire subscription tokens and warn agents.manage holders two weeks ahead (once a day per credential). */
export async function runAgentCredentialExpiry(): Promise<void> {
  const { db } = getDb();
  const { expired, expiringSoon } = await sweepCredentialExpiry();
  if (!expired.length && !expiringSoon.length) return;
  const holders = await db.select({ userId: schema.users.id, locale: schema.users.locale, email: schema.users.email })
    .from(schema.users)
    .innerJoin(schema.rolePermissions, eq(schema.rolePermissions.roleId, schema.users.roleId))
    .where(and(eq(schema.rolePermissions.permission, 'agents.manage'), eq(schema.users.isActive, true), eq(schema.users.actorType, 'user')));
  const day = today();
  for (const cred of expiringSoon) {
    for (const h of holders) {
      const dedupeKey = `agent_credential:${cred.id}:expiring:${day}:${h.userId}`;
      await db.insert(schema.notifications).values({
        id: ulid(), userId: h.userId, type: 'agent.credential_expiring', dedupeKey, entityRef: cred.label,
        payload: { credentialId: cred.id, label: cred.label, expiresAt: cred.expiresAt, link: appLink('/settings/agents') },
      }).onConflictDoNothing();
    }
  }
  for (const id of expired) {
    for (const h of holders) {
      await db.insert(schema.notifications).values({
        id: ulid(), userId: h.userId, type: 'agent.credential_expired', dedupeKey: `agent_credential:${id}:expired:${h.userId}`, entityRef: id,
        payload: { credentialId: id, link: appLink('/settings/agents') },
      }).onConflictDoNothing();
    }
  }
  logger.info({ expired: expired.length, expiringSoon: expiringSoon.length }, 'agent credential expiry sweep');
}

/** A sign-in no client presented within this long was abandoned. */
export const OAUTH_UNUSED_MS = 24 * 3600_000;
/** A connection not used for this long is idle. */
export const OAUTH_IDLE_MS = 90 * 86_400_000;

/**
 * Clients repeat the OAuth sign-in (a new registration, a new consent) and
 * every consent keeps its own connection, so Profile → Connections would fill up
 * with tokens nobody holds. Revokes tokens issued through the OAuth exchange,
 * for a person or their agent, that were never used within a day of being
 * issued or have not been used for 90 days. Every other token – made by
 * hand, issued from the My agent card or for a team bot, minted for an agent
 * run – records no OAuth client and is never touched.
 *
 * A token past its expiry is already refused and gone from the lists: it is
 * left alone rather than logged, months later, as idle.
 *
 * One UPDATE over the partial index of live OAuth tokens, so it is cheap and
 * idempotent. A use whose "last used" write commits first is seen when
 * Postgres re-checks the row, which is then skipped. A request that read the
 * token just before the revocation still finishes, as it would after a
 * Revoke click; its late write does not stamp the revoked row.
 */
export async function runOAuthTokenCleanup(now = new Date()): Promise<{ revoked: number }> {
  const { db } = getDb();
  const t = schema.apiTokens;
  const unusedBefore = new Date(now.getTime() - OAUTH_UNUSED_MS);
  const idleBefore = new Date(now.getTime() - OAUTH_IDLE_MS);
  const revoked = await db.transaction(async (tx) => {
    const rows = await tx.update(t).set({ revokedAt: now })
      .where(and(
        isNotNull(t.oauthClientId), isNull(t.revokedAt),
        or(isNull(t.expiresAt), gt(t.expiresAt, now)),
        or(and(isNull(t.lastUsedAt), lt(t.createdAt, unusedBefore)), lt(t.lastUsedAt, idleBefore)),
      ))
      .returning({ id: t.id, userId: t.userId, name: t.name, lastUsedAt: t.lastUsedAt });
    if (!rows.length) return rows;
    const agents = new Set((await tx.select({ id: schema.users.id }).from(schema.users)
      .where(and(inArray(schema.users.id, [...new Set(rows.map((r) => r.userId))]), eq(schema.users.actorType, 'agent'))))
      .map((u) => u.id));
    for (const r of rows) {
      await writeActivity(tx, {
        // On the agent, like a token disconnected from its card; on the person otherwise.
        entityType: agents.has(r.userId) ? 'agent' : 'user', entityId: r.userId, action: 'token_revoked',
        actorId: null, actorType: 'system',
        diff: { tokenId: r.id, client: r.name.replace(/\s*\(OAuth\)$/, ''), oauth: true, reason: r.lastUsedAt ? 'idle' : 'never_used' },
      });
    }
    return rows;
  });
  if (revoked.length) logger.info({ count: revoked.length }, 'unused oauth connections revoked');
  return { revoked: revoked.length };
}

// helpers
function addDays(date: string, days: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Scheduled automations (plan 2026-11-28-001, KTD5): every minute, the due
 * ones start their runs. Safe to run on every replica at once: the ticker
 * claims rows with SKIP LOCKED and moves each past now as it starts it.
 */
export async function runAutomations(now = new Date()): Promise<void> {
  await runAutomationTicker(now);
}

/** Atomic document numbering (PRD §11.3) – shared by services and the recurring worker. In a transaction, a rolled back document gives its number back. */
export async function nextNumber(docType: 'invoice' | 'quote', db: DbOrTx = getDb().db): Promise<string> {
  const year = new Date().getUTCFullYear();
  const periodKey = String(year);
  const prefix = docType === 'invoice' ? 'INV' : 'QUO';
  const [seq] = await db.execute(sql`
    insert into number_sequences (id, doc_type, period_key, last_value, pattern, reset_period)
    values (${ulid()}, ${docType}, ${periodKey}, 1, ${prefix + '-{YYYY}-{seq:4}'}, 'year')
    on conflict (doc_type, period_key) do update set last_value = number_sequences.last_value + 1
    returning last_value`) as any[];
  const n = Number(seq.last_value);
  return `${prefix}-${year}-${String(n).padStart(4, '0')}`;
}
