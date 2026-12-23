/**
 * Time tracking service (PRD §10, §11.10). Entries snapshot both the client
 * hourly_rate (from project_rates) and the cost_rate (from employee
 * compensation + overhead) at creation time, so past periods stay correct.
 */
import { getDb, schema, eq, and, isNull, desc, gte, lt, lte, inArray, sql, type SQL } from '@ordi/db';
import { ulid } from 'ulid';
import { compensationAt, ENTRY_COST_FIELDS, hourlyCostRate, overheadPerHour, type CompensationRecord } from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import { writeActivity } from '../../core/activity';
import { publishEvent } from '../../core/events';
import { assertVersion } from '../../core/locking';
import { assertProject, assertLiveProject, accessibleProjectIds, notInDeletedProject, userCanOpenProject } from '../../core/access';
import { hasPerm } from '../../core/rbac';
import { resolveTaskId } from '../projects/task-ref';
import { entryCurrency, hasNoRate, isUnbilled } from './billing';

/** Inclusive upper bound for a plain date (`YYYY-MM-DD` → end of that day). */
function upperBound(to?: string): string | undefined {
  if (!to) return undefined;
  return to.length === 10 ? `${to}T23:59:59.999Z` : to;
}

/** Workspace default billable flag (fallback when a project has no override). */
async function workspaceDefaultBillable(db: any): Promise<boolean> {
  const [ws] = await db.select({ defaultBillable: schema.workspaceSettings.defaultBillable })
    .from(schema.workspaceSettings).limit(1);
  return ws?.defaultBillable ?? true;
}

async function workspaceDefaultCurrency(db: any): Promise<string> {
  const [ws] = await db.select({ defaultCurrency: schema.workspaceSettings.defaultCurrency })
    .from(schema.workspaceSettings).limit(1);
  return ws?.defaultCurrency ?? 'USD';
}

/** billable default: explicit override → project settings → workspace default (PRD §10.2). */
async function resolveBillable(db: any, settings: unknown, override?: boolean): Promise<boolean> {
  if (typeof override === 'boolean') return override;
  const s = (settings ?? {}) as Record<string, unknown>;
  if (typeof s.defaultBillable === 'boolean') return s.defaultBillable as boolean;
  if (typeof s.billable === 'boolean') return s.billable as boolean;
  return workspaceDefaultBillable(db);
}

/** hourly_rate snapshot with its currency: personal project rate → project default → 0 (PRD §10.2). */
async function snapshotHourlyRate(db: any, projectId: string, userId: string): Promise<{ hourlyRate: string; rateCurrency: string | null }> {
  const rates = await db.select().from(schema.projectRates).where(eq(schema.projectRates.projectId, projectId));
  const rate = rates.find((r: any) => r.userId === userId) ?? rates.find((r: any) => r.userId === null);
  return rate ? { hourlyRate: String(rate.hourlyRate), rateCurrency: rate.currency } : { hourlyRate: '0', rateCurrency: null };
}

/** What an hour costs, as the entry keeps it: null currencies with no cost. */
type EntryCost = Pick<typeof schema.timeEntries.$inferSelect, (typeof ENTRY_COST_FIELDS)[number]>;
const NO_COST: EntryCost = { costRate: '0', costCurrency: null, overheadRate: '0', overheadCurrency: null };

/**
 * The cost comes from compensation (PRD §11.10), so an entry only carries it
 * for finance.read_costs – time.read_all alone must not reveal pay.
 */
export function withoutCost<T extends Partial<EntryCost>>(actor: Actor, entry: T): T | Omit<T, keyof EntryCost> {
  if (hasPerm(actor, 'finance.read_costs')) return entry;
  return Object.fromEntries(Object.entries(entry).filter(([k]) => !(ENTRY_COST_FIELDS as readonly string[]).includes(k))) as Omit<T, keyof EntryCost>;
}

/**
 * The cost of an hour (PRD §11.10, §12.5): employee compensation effective at
 * the entry date + optional company overhead per hour. Overhead in another
 * currency than the salary is kept apart: the two never add up. 0 when the
 * user has no linked employee / no effective compensation.
 */
async function snapshotCost(db: any, userId: string, isoDate: string): Promise<EntryCost> {
  const dateStr = isoDate.slice(0, 10);
  const [emp] = await db.select({ id: schema.employees.id })
    .from(schema.employees)
    .where(and(eq(schema.employees.userId, userId), isNull(schema.employees.deletedAt)));
  if (!emp) return NO_COST;

  const comps = await db.select().from(schema.compensation).where(eq(schema.compensation.employeeId, emp.id));
  const records: (CompensationRecord & { currency: string })[] = comps.map((r: any) => ({
    currency: r.currency,
    compType: r.compType as CompensationRecord['compType'],
    amount: Number(r.amount),
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo,
  }));
  const comp = compensationAt(records, dateStr) as (typeof records)[number] | null;
  if (!comp) return NO_COST;

  const [oh] = await db.select().from(schema.overheadSettings)
    .where(lte(schema.overheadSettings.effectiveFrom, dateStr))
    .orderBy(desc(schema.overheadSettings.effectiveFrom))
    .limit(1);
  const workingHoursPerWeek = oh ? Number(oh.workingHoursPerWeek) : 40;
  const salary = hourlyCostRate(comp, workingHoursPerWeek);
  const overhead = oh ? overheadPerHour(Number(oh.monthlyBase), workingHoursPerWeek) : 0;
  if (!overhead || oh.currency === comp.currency) return { ...NO_COST, costRate: String(salary + overhead), costCurrency: comp.currency };
  return { costRate: String(salary), costCurrency: comp.currency, overheadRate: String(overhead), overheadCurrency: oh.currency };
}

async function getEntry(id: string) {
  const { db } = getDb();
  // An entry of a deleted project went with it: not editable until a restore.
  const [entry] = await db.select().from(schema.timeEntries)
    .where(and(eq(schema.timeEntries.id, id), notInDeletedProject(schema.timeEntries.projectId)));
  if (!entry) throw err.notFound('Time entry not found');
  return entry;
}

/** Resolve a task's project, asserting the actor can view it. */
async function taskProject(actor: Actor, taskId: string): Promise<{ projectId: string; settings: unknown }> {
  const { db } = getDb();
  const [task] = await db.select({ id: schema.tasks.id, projectId: schema.tasks.projectId })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.id, taskId), isNull(schema.tasks.deletedAt)));
  if (!task) throw err.notFound('Task not found');
  await assertProject(actor, task.projectId, 'viewer');
  const [proj] = await db.select({ settings: schema.projects.settings })
    .from(schema.projects).where(eq(schema.projects.id, task.projectId));
  return { projectId: task.projectId, settings: proj?.settings ?? {} };
}

// ── Entries ──

/**
 * An entry with what it was logged against: a bare row only knows ids, so a
 * list of them could show nothing but the note.
 */
const te = schema.timeEntries;
const entryColumns = {
  id: te.id, taskId: te.taskId, userId: te.userId, projectId: te.projectId,
  startedAt: te.startedAt, durationSeconds: te.durationSeconds, note: te.note,
  billable: te.billable, hourlyRate: te.hourlyRate, rateCurrency: te.rateCurrency,
  costRate: te.costRate, costCurrency: te.costCurrency, overheadRate: te.overheadRate, overheadCurrency: te.overheadCurrency,
  invoiceItemId: te.invoiceItemId, createdAt: te.createdAt, updatedAt: te.updatedAt, version: te.version,
  taskNumber: schema.tasks.number, taskTitle: schema.tasks.title,
  projectKey: schema.projects.key, projectName: schema.projects.name,
  userName: schema.users.name,
};

function selectEntries() {
  const { db } = getDb();
  return db.select(entryColumns).from(te)
    .innerJoin(schema.tasks, eq(schema.tasks.id, te.taskId))
    .innerJoin(schema.projects, eq(schema.projects.id, te.projectId))
    .innerJoin(schema.users, eq(schema.users.id, te.userId));
}

type EntryRow = Awaited<ReturnType<ReturnType<typeof selectEntries>['where']>>[number];

function withRef(row: EntryRow) {
  return { ...row, taskRef: `${row.projectKey}-${row.taskNumber}`, projectHidden: false };
}

/**
 * Your own time stays yours when its project closes to you – a task moved into
 * a private project you are not on, or a project you were taken off. You keep
 * the duration, the day, the billable flag and your note; what the project and
 * the task are called (and their ids, which open them) is the project's, so
 * the entry says only that it is on a project you cannot open.
 *
 * The entry list and an entry opened on its own show time.read_all every entry
 * as it is: that holder reads the whole workspace's time by permission, as the
 * reports do. The week and the running timer are the caller's own views, not
 * reports, and follow project access alone.
 */
type ShownEntry = Omit<ReturnType<typeof withRef>, 'taskId' | 'projectId' | 'taskNumber' | 'taskTitle' | 'projectKey' | 'projectName' | 'taskRef' | 'projectHidden'> & {
  taskId: string | null; projectId: string | null; taskNumber: number | null; taskTitle: string | null;
  projectKey: string | null; projectName: string | null; taskRef: string | null; projectHidden: boolean;
};

function hideProject<T extends { taskId: unknown; projectId: unknown }>(row: T) {
  return {
    ...row, taskId: null, projectId: null, taskNumber: null, taskTitle: null,
    projectKey: null, projectName: null, taskRef: null, projectHidden: true,
  };
}

/** The projects whose names the actor's own time may show, or null for all of them. */
async function namedProjects(actor: Actor, canReadAll: boolean): Promise<Set<string> | null> {
  return canReadAll ? null : new Set(await accessibleProjectIds(actor));
}

function shown(rows: EntryRow[], named: Set<string> | null): ShownEntry[] {
  return rows.map((row) => (!named || named.has(row.projectId) ? withRef(row) : hideProject(withRef(row))));
}

/** A bare time_entries row as a write hands it back, held to the same rule. */
export async function shownRawEntry<T extends { projectId: string; taskId: string }>(actor: Actor, row: T, canReadAll: boolean) {
  const named = await namedProjects(actor, canReadAll);
  return !named || named.has(row.projectId) ? { ...row, projectHidden: false } : hideProject(row);
}

export interface EntryFilters {
  from?: string;
  to?: string;
  projectId?: string;
  userId?: string;
  taskId?: string;
  /** A company id, or `internal` for projects with no client. */
  companyId?: string;
  limit: number;
}

export async function listEntries(actor: Actor, filters: EntryFilters, canReadAll: boolean) {
  const scopedUserId = canReadAll ? filters.userId : actor.userId;
  const to = upperBound(filters.to);
  const named = await namedProjects(actor, canReadAll);
  // Asking for one project, task or client names it: an answer of hidden
  // entries would still say you have time there, so those come back empty.
  const narrowed = named && (filters.projectId || filters.taskId || filters.companyId);
  const rows = await selectEntries().where(and(
    scopedUserId ? eq(te.userId, scopedUserId) : undefined,
    narrowed ? (named.size ? inArray(te.projectId, [...named]) : sql`false`) : undefined,
    filters.projectId ? eq(te.projectId, filters.projectId) : undefined,
    filters.taskId ? eq(te.taskId, filters.taskId) : undefined,
    filters.companyId === 'internal' ? isNull(schema.projects.companyId)
      : filters.companyId ? eq(schema.projects.companyId, filters.companyId) : undefined,
    isNull(schema.projects.deletedAt),
    filters.from ? gte(te.startedAt, new Date(filters.from)) : undefined,
    to ? lte(te.startedAt, new Date(to)) : undefined,
  )).orderBy(desc(te.startedAt), desc(te.id)).limit(filters.limit + 1);
  return shown(rows, named);
}

/** One entry with its task and project, for the entry panel. */
export async function getEntryDetail(actor: Actor, id: string, canReadAll: boolean) {
  const [row] = await selectEntries().where(and(eq(te.id, id), isNull(schema.projects.deletedAt)));
  // Someone else's entry is as invisible as a missing one without time.read_all.
  if (!row || (row.userId !== actor.userId && !canReadAll)) throw err.notFound('Time entry not found');
  return shown([row], await namedProjects(actor, canReadAll))[0]!;
}

/**
 * Time logged on a task: the total and the viewer's own share for anyone who
 * can see the task, the split by person and everyone's entries only with
 * time.read_all (the same line /time/entries draws).
 */
export async function taskTime(actor: Actor, taskId: string, canReadAll: boolean) {
  const { db } = getDb();
  await taskProject(actor, taskId);
  const people = await db.select({
    userId: te.userId, name: schema.users.name,
    seconds: sql<number>`coalesce(sum(${te.durationSeconds}), 0)::int`,
  }).from(te)
    .innerJoin(schema.users, eq(schema.users.id, te.userId))
    .where(eq(te.taskId, taskId))
    .groupBy(te.userId, schema.users.name)
    .orderBy(desc(sql`sum(${te.durationSeconds})`));
  const totalSeconds = people.reduce((acc, p) => acc + Number(p.seconds), 0);
  const mySeconds = Number(people.find((p) => p.userId === actor.userId)?.seconds ?? 0);
  const entries = await selectEntries().where(and(
    eq(te.taskId, taskId),
    canReadAll ? undefined : eq(te.userId, actor.userId),
  )).orderBy(desc(te.startedAt), desc(te.id)).limit(50);
  return {
    totalSeconds,
    mySeconds,
    people: canReadAll ? people.map((p) => ({ ...p, seconds: Number(p.seconds) })) : null,
    entries: entries.map(withRef),
  };
}

export async function createEntry(actor: Actor, actorInput: any): Promise<string> {
  const { db } = getDb();
  // log_time may name the task by its ref ("ORD-12"); the entry stores the id.
  const input = { ...actorInput, taskId: await resolveTaskId(actor, actorInput.taskId) };
  const { projectId, settings } = await taskProject(actor, input.taskId);
  const billable = await resolveBillable(db, settings, input.billable);
  const rate = await snapshotHourlyRate(db, projectId, actor.userId);
  const cost = await snapshotCost(db, actor.userId, input.startedAt);
  const id = ulid();
  await db.insert(schema.timeEntries).values({
    id,
    taskId: input.taskId,
    userId: actor.userId,
    projectId,
    startedAt: new Date(input.startedAt),
    durationSeconds: input.durationSeconds,
    note: input.note ?? '',
    billable,
    ...rate,
    ...cost,
  });
  await writeActivity(db, { entityType: 'time_entry', entityId: id, action: 'created', after: { taskId: input.taskId, projectId, durationSeconds: input.durationSeconds, billable }, actorId: actor.userId, actorType: actor.actorType });
  await publishEvent(db, { type: 'time.entry_created', aggregateType: 'time_entry', aggregateId: id, payload: { taskId: input.taskId, projectId, userId: actor.userId, durationSeconds: input.durationSeconds, billable }, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

export async function updateEntry(actor: Actor, id: string, input: any, canManage: boolean, canReadAll: boolean) {
  const { db } = getDb();
  const entry = await getEntry(id);
  if (entry.userId !== actor.userId && !canManage) throw err.forbidden('Cannot edit others’ time', 'time.manage');
  if (input.version !== undefined && input.version !== entry.version) {
    // The conflict hands back the entry as it is now, held to what the caller
    // may read: an edit opened before its task moved into a private project
    // must not learn the destination from the 409.
    assertVersion(entry, input.version, withoutCost(actor, await shownRawEntry(actor, entry, canReadAll)));
  }

  if (entry.invoiceItemId && input.durationSeconds !== undefined && input.durationSeconds !== entry.durationSeconds) {
    throw err.domain('Cannot change the duration of a billed entry; remove it from the invoice first');
  }

  const patch: Record<string, unknown> = {};
  if (input.startedAt !== undefined) patch.startedAt = new Date(input.startedAt);
  if (input.durationSeconds !== undefined) patch.durationSeconds = input.durationSeconds;
  if (input.note !== undefined) patch.note = input.note;
  if (input.billable !== undefined) patch.billable = input.billable;
  if (Object.keys(patch).length === 0) return entry;

  await db.update(schema.timeEntries).set(patch)
    .where(and(eq(schema.timeEntries.id, id), eq(schema.timeEntries.version, entry.version)));
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, entry[k as keyof typeof entry]]));
  await writeActivity(db, { entityType: 'time_entry', entityId: id, action: 'updated', before, after: patch, actorId: actor.userId, actorType: actor.actorType });
  return getEntry(id);
}

export async function deleteEntry(actor: Actor, id: string, canManage: boolean): Promise<void> {
  const { db } = getDb();
  const entry = await getEntry(id);
  if (entry.userId !== actor.userId && !canManage) throw err.forbidden('Cannot delete others’ time', 'time.manage');
  if (entry.invoiceItemId) throw err.domain('Cannot delete a billed entry; remove it from the invoice first');
  await db.delete(schema.timeEntries).where(eq(schema.timeEntries.id, id));
  await writeActivity(db, { entityType: 'time_entry', entityId: id, action: 'deleted', before: entry as any, actorId: actor.userId, actorType: actor.actorType });
}

// ── Timer ──

/**
 * Convert a running timer into a completed time entry (snapshotting rates).
 * `db` may be a transaction, so a caller's other writes and this one commit together.
 */
async function timerToEntry(
  actor: Actor,
  timer: { userId: string; taskId: string; startedAt: Date; note: string },
  db: any = getDb().db,
): Promise<string | null> {
  const [task] = await db.select({ projectId: schema.tasks.projectId })
    .from(schema.tasks)
    .where(and(eq(schema.tasks.id, timer.taskId), isNull(schema.tasks.deletedAt)));
  if (!task) return null; // task gone; nothing to persist
  const [proj] = await db.select({ settings: schema.projects.settings })
    .from(schema.projects).where(and(eq(schema.projects.id, task.projectId), isNull(schema.projects.deletedAt)));
  // Project deleted under a running timer: closeProjectTimers saves those at
  // delete time, so one still here has nowhere visible to go.
  if (!proj) return null;
  const durationSeconds = Math.max(0, Math.floor((Date.now() - timer.startedAt.getTime()) / 1000));
  const billable = await resolveBillable(db, proj?.settings ?? {}, undefined);
  const rate = await snapshotHourlyRate(db, task.projectId, timer.userId);
  const cost = await snapshotCost(db, timer.userId, timer.startedAt.toISOString());
  const id = ulid();
  await db.insert(schema.timeEntries).values({
    id,
    taskId: timer.taskId,
    userId: timer.userId,
    projectId: task.projectId,
    startedAt: timer.startedAt,
    durationSeconds,
    note: timer.note,
    billable,
    ...rate,
    ...cost,
  });
  await writeActivity(db, { entityType: 'time_entry', entityId: id, action: 'created', after: { taskId: timer.taskId, projectId: task.projectId, durationSeconds, billable, source: 'timer' }, actorId: actor.userId, actorType: actor.actorType });
  await publishEvent(db, { type: 'time.entry_created', aggregateType: 'time_entry', aggregateId: id, payload: { taskId: timer.taskId, projectId: task.projectId, userId: timer.userId, durationSeconds, billable, source: 'timer' }, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

/**
 * Turn every timer running on a project's tasks into its time entry. Called
 * just before the project is soft-deleted: the entries go with the project and
 * come back on restore, where a timer left running would be lost.
 */
export async function closeProjectTimers(actor: Actor, projectId: string): Promise<void> {
  const { db } = getDb();
  const timers = await db.select({
    userId: schema.activeTimers.userId, taskId: schema.activeTimers.taskId,
    startedAt: schema.activeTimers.startedAt, note: schema.activeTimers.note,
  }).from(schema.activeTimers)
    .innerJoin(schema.tasks, eq(schema.tasks.id, schema.activeTimers.taskId))
    .where(eq(schema.tasks.projectId, projectId));
  for (const timer of timers) {
    await timerToEntry(actor, timer);
    await db.delete(schema.activeTimers).where(eq(schema.activeTimers.userId, timer.userId));
  }
}

/**
 * Stop the timers running on `taskIds` of everyone who cannot open
 * `targetProjectId`, saving each as its entry the way closeProjectTimers
 * does. Called by a task move inside its transaction, before the tasks go:
 * someone timing a task that moves into a project closed to them would
 * otherwise go on timing work they can no longer see, and their header would
 * name it. The saved entry then follows the task like the rest of its time.
 */
export async function closeTimersOfOutsiders(tx: any, actor: Actor, taskIds: string[], targetProjectId: string): Promise<void> {
  if (!taskIds.length) return;
  const timers = await tx.select({
    userId: schema.activeTimers.userId, taskId: schema.activeTimers.taskId,
    startedAt: schema.activeTimers.startedAt, note: schema.activeTimers.note,
  }).from(schema.activeTimers)
    .where(inArray(schema.activeTimers.taskId, taskIds))
    .orderBy(schema.activeTimers.userId)
    .for('update');
  for (const timer of timers as { userId: string; taskId: string; startedAt: Date; note: string }[]) {
    if (await userCanOpenProject(timer.userId, targetProjectId)) continue;
    await timerToEntry(actor, timer, tx);
    await tx.delete(schema.activeTimers).where(eq(schema.activeTimers.userId, timer.userId));
  }
}

/**
 * Take the caller's running timer and save it as an entry, in `tx`. The row is
 * claimed by deleting it first: a task move holds it locked while it saves or
 * re-points it, so this waits and then finds it gone (already saved by the
 * move) or on the moved task – never saving the same time twice.
 */
async function claimTimer(actor: Actor, tx: any): Promise<{ entryId: string | null } | null> {
  const [timer] = await tx.delete(schema.activeTimers).where(eq(schema.activeTimers.userId, actor.userId)).returning();
  if (!timer) return null;
  return { entryId: await timerToEntry(actor, timer, tx) };
}

export async function startTimer(actor: Actor, input: any) {
  const { db } = getDb();
  await taskProject(actor, input.taskId); // assert access to the task's project
  const startedAt = new Date();
  // Stop any existing active timer (one active timer per user, PRD §10.2).
  const stoppedEntryId = await db.transaction(async (tx) => {
    const stopped = await claimTimer(actor, tx);
    await tx.insert(schema.activeTimers).values({ userId: actor.userId, taskId: input.taskId, startedAt, note: input.note ?? '' });
    return stopped?.entryId ?? null;
  });
  return { userId: actor.userId, taskId: input.taskId, startedAt, note: input.note ?? '', elapsedSeconds: 0, stoppedEntryId };
}

export async function stopTimer(actor: Actor) {
  const { db } = getDb();
  const stopped = await db.transaction((tx) => claimTimer(actor, tx));
  if (!stopped) throw err.notFound('No active timer');
  return { entryId: stopped.entryId };
}

export async function getTimer(actor: Actor) {
  const { db } = getDb();
  const [timer] = await db.select().from(schema.activeTimers).where(eq(schema.activeTimers.userId, actor.userId));
  if (!timer) return null;
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - timer.startedAt.getTime()) / 1000));
  // The header indicator shows which task is being timed, so hand back its ref
  // and title rather than making every caller look them up.
  const [task] = await db
    .select({ number: schema.tasks.number, title: schema.tasks.title, key: schema.projects.key, projectId: schema.projects.id, deletedAt: schema.projects.deletedAt })
    .from(schema.tasks)
    .innerJoin(schema.projects, eq(schema.projects.id, schema.tasks.projectId))
    .where(eq(schema.tasks.id, timer.taskId));
  if (task?.deletedAt) {
    // Belt and braces – the delete closes these timers – but a stray one must
    // not keep naming a task nobody can open.
    await db.delete(schema.activeTimers).where(eq(schema.activeTimers.userId, actor.userId));
    return null;
  }
  // A timer on a project closed to you (taken off it while timing) runs on
  // and can be stopped, but no longer says what it is on – as your entries do.
  const named = task ? await namedProjects(actor, false) : null;
  if (task && named && !named.has(task.projectId)) {
    return { ...timer, taskId: null, elapsedSeconds, ref: null, title: null, projectHidden: true };
  }
  return {
    ...timer,
    elapsedSeconds,
    ref: task ? `${task.key}-${task.number}` : null,
    title: task?.title ?? null,
    projectHidden: false,
  };
}

// ── Rates ──

export async function listRates(projectId: string) {
  await assertLiveProject(projectId);
  const { db } = getDb();
  return db.select({
    id: schema.projectRates.id, projectId: schema.projectRates.projectId, userId: schema.projectRates.userId,
    hourlyRate: schema.projectRates.hourlyRate, currency: schema.projectRates.currency,
    createdAt: schema.projectRates.createdAt, updatedAt: schema.projectRates.updatedAt,
    userName: schema.users.name, userAvatar: schema.users.avatar,
  }).from(schema.projectRates)
    .leftJoin(schema.users, eq(schema.users.id, schema.projectRates.userId))
    .where(eq(schema.projectRates.projectId, projectId))
    .orderBy(desc(schema.projectRates.createdAt));
}

/** What a project's client is billed in: the default for its rates (PRD §10.2). */
async function projectCurrency(projectId: string): Promise<string> {
  const { db } = getDb();
  const [row] = await db.select({ currency: schema.companies.defaultCurrency }).from(schema.projects)
    .innerJoin(schema.companies, eq(schema.companies.id, schema.projects.companyId))
    .where(eq(schema.projects.id, projectId));
  return row?.currency ?? workspaceDefaultCurrency(db);
}

export async function upsertRate(actor: Actor, input: any): Promise<string> {
  await assertLiveProject(input.projectId);
  const { db } = getDb();
  const userId = input.userId ?? null;
  if (userId) {
    const [person] = await db.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, userId));
    if (!person) throw err.validation('No such person', { field: 'userId' });
  }
  const existing = await db.select().from(schema.projectRates)
    .where(eq(schema.projectRates.projectId, input.projectId));
  const match = existing.find((r: any) => r.userId === userId);
  if (match) {
    await db.update(schema.projectRates)
      .set({ hourlyRate: String(input.hourlyRate), currency: input.currency ?? match.currency })
      .where(eq(schema.projectRates.id, match.id));
    await writeActivity(db, { entityType: 'project_rate', entityId: match.id, action: 'updated', after: { projectId: input.projectId, userId, hourlyRate: input.hourlyRate }, actorId: actor.userId, actorType: actor.actorType });
    return match.id;
  }
  const id = ulid();
  await db.insert(schema.projectRates).values({
    id,
    projectId: input.projectId,
    userId,
    hourlyRate: String(input.hourlyRate),
    currency: input.currency ?? await projectCurrency(input.projectId),
  });
  await writeActivity(db, { entityType: 'project_rate', entityId: id, action: 'created', after: { projectId: input.projectId, userId, hourlyRate: input.hourlyRate }, actorId: actor.userId, actorType: actor.actorType });
  return id;
}

export async function deleteRate(actor: Actor, id: string): Promise<void> {
  const { db } = getDb();
  const [rate] = await db.select().from(schema.projectRates).where(eq(schema.projectRates.id, id));
  if (!rate) throw err.notFound('Rate not found');
  await assertProject(actor, rate.projectId, 'admin');
  await db.delete(schema.projectRates).where(eq(schema.projectRates.id, id));
  await writeActivity(db, { entityType: 'project_rate', entityId: id, action: 'deleted', before: rate as any, actorId: actor.userId, actorType: actor.actorType });
}

// ── Reports (raw SQL aggregates, PRD §10.2, §11.10) ──

interface ReportFilters { from?: string; to?: string; projectId?: string; userId?: string; taskId?: string; companyId?: string; billable: string }

function whereFragments(f: ReportFilters): SQL[] {
  // Time of a deleted project leaves the reports with it (and returns on restore).
  const conds: SQL[] = [notInDeletedProject(sql`te.project_id`)];
  if (f.from) conds.push(sql`te.started_at >= ${f.from}`);
  const to = upperBound(f.to);
  if (to) conds.push(sql`te.started_at <= ${to}`);
  if (f.projectId) conds.push(sql`te.project_id = ${f.projectId}`);
  if (f.userId) conds.push(sql`te.user_id = ${f.userId}`);
  if (f.taskId) conds.push(sql`te.task_id = ${f.taskId}`);
  // `internal` is the bucket the company grouping gives projects with no client.
  if (f.companyId === 'internal') conds.push(sql`te.project_id in (select id from projects where company_id is null)`);
  else if (f.companyId) conds.push(sql`te.project_id in (select id from projects where company_id = ${f.companyId})`);
  if (f.billable === 'billable') conds.push(sql`te.billable = true`);
  if (f.billable === 'nonbillable') conds.push(sql`te.billable = false`);
  return conds;
}

export async function report(params: ReportFilters & { groupBy: string }) {
  const { db } = getDb();
  const conds = whereFragments(params);
  const whereSql = conds.length ? sql`where ${sql.join(conds, sql` and `)}` : sql``;
  const wsCurrency = await workspaceDefaultCurrency(db);

  let rows: any[];
  if (params.groupBy === 'task') {
    rows = await db.execute(sql`
      select t.id as key, p.key || '-' || t.number as ref, t.title as label, p.id as project_id,
        p.name as project_name, ts.name as status_name, ts.category as status_category, ts.color as status_color,
        -- An estimate compares with time only when the project counts it in hours.
        case when p.settings->>'estimateUnit' = 'hours' then t.estimate end as estimate_hours,
        jsonb_agg(distinct jsonb_build_object('id', u.id, 'name', u.name, 'avatar', u.avatar, 'actorType', u.actor_type)) as people,
        max(te.started_at) as last_at,
        coalesce(sum(te.duration_seconds),0) as secs,
        coalesce(sum(te.duration_seconds) filter (where te.billable),0) as billable_secs
      from time_entries te
      join tasks t on t.id = te.task_id
      join task_statuses ts on ts.id = t.status_id
      join users u on u.id = te.user_id
      join projects p on p.id = te.project_id
      left join companies c on c.id = p.company_id
      ${whereSql}
      group by t.id, p.id, ts.id
      order by secs desc`) as any[];
  } else if (params.groupBy === 'user') {
    rows = await db.execute(sql`
      select u.id as key, u.name as label,
        max(te.started_at) as last_at,
        coalesce(sum(te.duration_seconds),0) as secs,
        coalesce(sum(te.duration_seconds) filter (where te.billable),0) as billable_secs
      from time_entries te
      join users u on u.id = te.user_id
      ${whereSql}
      group by u.id, u.name
      order by secs desc`) as any[];
  } else if (params.groupBy === 'company') {
    rows = await db.execute(sql`
      select coalesce(c.id, 'internal') as key, coalesce(c.name, '(internal)') as label,
        max(te.started_at) as last_at,
        coalesce(sum(te.duration_seconds),0) as secs,
        coalesce(sum(te.duration_seconds) filter (where te.billable),0) as billable_secs
      from time_entries te
      join projects p on p.id = te.project_id
      left join companies c on c.id = p.company_id
      ${whereSql}
      group by c.id, c.name
      order by secs desc`) as any[];
  } else {
    rows = await db.execute(sql`
      select p.id as key, p.name as label,
        max(te.started_at) as last_at,
        coalesce(sum(te.duration_seconds),0) as secs,
        coalesce(sum(te.duration_seconds) filter (where te.billable),0) as billable_secs
      from time_entries te
      join projects p on p.id = te.project_id
      left join companies c on c.id = p.company_id
      ${whereSql}
      group by p.id, p.name
      order by secs desc`) as any[];
  }

  const key = { task: sql`te.task_id`, user: sql`te.user_id`, company: sql`coalesce(p.company_id, 'internal')`, project: sql`te.project_id` }[params.groupBy]
    ?? sql`te.project_id`;
  const amounts = await db.execute(sql`
    select ${key} as key, ${entryCurrency} as currency,
      coalesce(sum((te.duration_seconds/3600.0) * te.hourly_rate),0) as amount,
      coalesce(sum((te.duration_seconds/3600.0) * te.hourly_rate) filter (where te.billable),0) as billable_amount
    from time_entries te
    join projects p on p.id = te.project_id
    ${conds.length ? sql`${whereSql} and te.hourly_rate <> 0` : sql`where te.hourly_rate <> 0`}
    group by 1, 2
    order by 3 desc`) as any[];
  const amountsOf = new Map<string, { currency: string; amount: number; billableAmount: number }[]>();
  for (const a of amounts) {
    const list = amountsOf.get(a.key) ?? [];
    list.push({ currency: a.currency, amount: round2(Number(a.amount)), billableAmount: round2(Number(a.billable_amount)) });
    amountsOf.set(a.key, list);
  }

  return rows.map((r) => ({
    key: r.key,
    label: r.label,
    ...(r.ref ? {
      ref: r.ref, projectId: r.project_id, projectName: r.project_name,
      status: { name: r.status_name, category: r.status_category, color: r.status_color },
      estimateHours: r.estimate_hours != null && Number(r.estimate_hours) > 0 ? Number(r.estimate_hours) : null,
      people: (typeof r.people === 'string' ? JSON.parse(r.people) : r.people ?? []) as { id: string; name: string; avatar: string | null; actorType: string }[],
    } : {}),
    lastAt: r.last_at ? new Date(r.last_at).toISOString() : null,
    hours: round2(Number(r.secs) / 3600),
    billableHours: round2(Number(r.billable_secs) / 3600),
    ...reportAmounts(amountsOf.get(r.key) ?? [], wsCurrency),
  }));
}

/**
 * A report row's money: `amounts` per currency, and the plain fields older
 * clients read, which only hold a number when there is a single currency.
 */
function reportAmounts(amounts: { currency: string; amount: number; billableAmount: number }[], fallback: string) {
  const [first] = amounts;
  if (amounts.length > 1) return { amount: null, billableAmount: null, currency: null, amounts };
  return { amount: first?.amount ?? 0, billableAmount: first?.billableAmount ?? 0, currency: first?.currency ?? fallback, amounts };
}

/** `projectIds` keeps it to the projects the caller can open; null reads the whole workspace's, as time.read_all does. */
export async function unbilled(params: { companyId?: string; from?: string; to?: string; projectIds: string[] | null }) {
  const { db } = getDb();
  if (params.projectIds && !params.projectIds.length) return [];
  const conds: SQL[] = [isUnbilled];
  if (params.projectIds) conds.push(sql`te.project_id in (${sql.join(params.projectIds.map((id) => sql`${id}`), sql`, `)})`);
  if (params.companyId) conds.push(sql`c.id = ${params.companyId}`);
  if (params.from) conds.push(sql`te.started_at >= ${params.from}`);
  const to = upperBound(params.to);
  if (to) conds.push(sql`te.started_at <= ${to}`);
  const whereSql = sql`where ${sql.join(conds, sql` and `)}`;

  const rows = await db.execute(sql`
    select p.id as project_id, p.name as project_name, c.id as company_id, c.name as company_name,
      ${entryCurrency} as currency,
      t.id as task_id, t.number as task_number, t.title as task_title,
      coalesce(sum(te.duration_seconds),0) as secs,
      coalesce(sum(te.duration_seconds) filter (where ${hasNoRate}),0) as unrated_secs,
      coalesce(sum((te.duration_seconds/3600.0) * te.hourly_rate),0) as amount
    from time_entries te
    join projects p on p.id = te.project_id
    join tasks t on t.id = te.task_id
    join companies c on c.id = p.company_id
    ${whereSql}
    group by p.id, p.name, c.id, c.name, 5, t.id, t.number, t.title
    order by p.name, t.number`) as any[];

  return rows.map((r) => ({
    companyId: r.company_id,
    companyName: r.company_name,
    projectId: r.project_id,
    projectName: r.project_name,
    taskId: r.task_id,
    taskNumber: Number(r.task_number),
    taskTitle: r.task_title,
    hours: round2(Number(r.secs) / 3600),
    /** Of those, hours logged with no rate set: they bill at 0 until someone prices them. */
    unratedHours: round2(Number(r.unrated_secs) / 3600),
    amount: round2(Number(r.amount)),
    currency: r.currency,
  }));
}

/**
 * The user's week. `bounds` are the instants the week starts and ends in the
 * viewer's own time zone: a UTC week put Monday 01:00 in Kyiv into the week
 * before. Without them (older clients) the week runs midnight to midnight UTC.
 */
export async function myWeek(actor: Actor, weekStart: string, bounds?: { from?: string; to?: string }) {
  let start = new Date(`${weekStart.slice(0, 10)}T00:00:00.000Z`);
  let end = new Date(start.getTime());
  end.setUTCDate(end.getUTCDate() + 7);
  const from = bounds?.from ? new Date(bounds.from) : null;
  const to = bounds?.to ? new Date(bounds.to) : null;
  const span = from && to ? to.getTime() - from.getTime() : NaN;
  // A week across a DST change is 167–169 hours; anything else is not a week.
  if (Number.isFinite(span) && span > 0 && span <= 8 * 86_400_000) { start = from!; end = to!; }
  const rows = shown(await selectEntries().where(and(
    eq(te.userId, actor.userId),
    gte(te.startedAt, start),
    lt(te.startedAt, end),
    isNull(schema.projects.deletedAt),
  )).orderBy(te.startedAt, te.id), await namedProjects(actor, false));

  const byDay = new Map<string, { date: string; totalSeconds: number; billableSeconds: number; entries: any[] }>();
  for (const e of rows) {
    const day = e.startedAt.toISOString().slice(0, 10);
    let bucket = byDay.get(day);
    if (!bucket) { bucket = { date: day, totalSeconds: 0, billableSeconds: 0, entries: [] }; byDay.set(day, bucket); }
    bucket.totalSeconds += e.durationSeconds;
    if (e.billable) bucket.billableSeconds += e.durationSeconds;
    bucket.entries.push(e);
  }
  return { weekStart: weekStart.slice(0, 10), days: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
