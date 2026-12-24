/**
 * A change to an automation that waits for a person (agents/proposals.ts).
 * What could never be saved is refused before anybody is asked: a caller that
 * may not have it at all (access.ts), arguments that would fail, an automation
 * edited since it was read. What is stored is pinned to the automation as it
 * is now (`rev`), so approving never covers a later edit.
 */
import { ZodError } from 'zod';
import { getDb, schema, eq } from '@ordi/db';
import {
  automationChange, automationIdentity, automationInputSchema, automationPatchSchema, describeTrigger, filterableFields, type AutomationProposalView, type AutomationSchedule, type EventFilterKind,
} from '@ordi/shared';
import type { Actor } from '../../context';
import { err } from '../../lib/errors';
import type { ReaderScope } from '../agents/proposal-summary';
import { assertMaySave, callerOf, OWNER_APPROVES } from './access';
import { editedAutomation, loadChangeable, loadManageable, newAutomation, revOf, triggerOf, withZone, workspaceTimeZone, type AutomationRow } from './service';

type Args = Record<string, unknown>;

/** The tools whose calls wait and come here first. */
export const AUTOMATION_PROPOSALS: readonly string[] = ['create_automation', 'update_automation', 'delete_automation'];

/** The tool's arguments as the API reads them: one `runAs`, "me" or an agent's id. */
const inputOf = ({ runAs, ...rest }: Args) => automationInputSchema.parse({ ...rest, ...automationIdentity(runAs as string | undefined) });

/**
 * A local time with the zone it is read in, as the person will be shown it:
 * stored without one, it would be saved in whatever the workspace's is by the
 * time they approve.
 */
async function zoned(args: Args, schedule: AutomationSchedule | undefined, row: AutomationRow | null): Promise<Args> {
  return schedule ? { ...args, schedule: withZone(schedule, (row && keptZone(row)) ?? await workspaceTimeZone()) } : args;
}

/** The arguments to store, and why the call waits when that is more than the caller's own setting. */
export async function checkAutomationProposal(actor: Actor, tool: string, args: Args): Promise<{ args: Args; note?: string }> {
  try {
    const c = await callerOf(actor);
    // A person's own agent cannot save one, which is why its owner is asked.
    const saves = () => { if (c.kind !== 'personal_agent') assertMaySave(c); };
    const note = c.kind === 'personal_agent' ? { note: OWNER_APPROVES } : {};
    if (tool === 'create_automation') {
      const input = inputOf(args);
      await newAutomation(c, input);
      saves();
      return { args: await zoned(args, input.schedule, null), ...note };
    }
    const row = await loadChangeable(c, String(args.automationId), { rev: args.rev as string | undefined });
    const rev = revOf(row);
    if (tool === 'delete_automation') return { args: { ...args, rev } };
    const patch = automationPatchSchema.parse({ ...args, rev });
    const { changed, switchedOn } = await editedAutomation(row, patch);
    if (!changed && !switchedOn) throw err.validation(`Nothing would change: "${row.name}" already is as you ask`);
    const saving = automationChange(args) === 'save';
    if (saving) saves();
    return { args: { ...await zoned(args, patch.schedule, row), rev }, ...(saving ? note : {}) };
  } catch (e) {
    if (e instanceof ZodError) throw err.validation(e.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; '));
    throw e;
  }
}

const { companies, contentBrands, dealStages, gitRepositories, projectRepositories, projects, users } = schema;

/** A filter's record by name, for a reader who may see it. */
async function filterName(actor: Actor, scope: ReaderScope, kind: EventFilterKind, id: string): Promise<string | null> {
  const { db } = getDb();
  const inProject = async (projectId: string | undefined, name: string | undefined) => (projectId && name && (await scope.projectIds()).has(projectId) ? name : null);
  switch (kind) {
    case 'project': {
      const [p] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, id));
      return inProject(id, p?.name);
    }
    case 'brand': {
      const [b] = await db.select({ name: contentBrands.name, projectId: contentBrands.projectId }).from(contentBrands).where(eq(contentBrands.id, id));
      return actor.access.permissions.has('projects.read') ? inProject(b?.projectId, b?.name) : null;
    }
    case 'repository': {
      const bound = await db.select({ name: gitRepositories.fullName, projectId: projectRepositories.projectId })
        .from(gitRepositories).innerJoin(projectRepositories, eq(projectRepositories.repositoryId, gitRepositories.id)).where(eq(gitRepositories.id, id));
      const open = await scope.projectIds();
      return bound.find((r) => open.has(r.projectId))?.name ?? null;
    }
    case 'company': {
      const [c] = actor.access.permissions.has('crm.read') ? await db.select({ name: companies.name }).from(companies).where(eq(companies.id, id)) : [];
      return c?.name ?? null;
    }
    case 'deal_stage': {
      const [s] = actor.access.permissions.has('crm.read') ? await db.select({ name: dealStages.name }).from(dealStages).where(eq(dealStages.id, id)) : [];
      return s?.name ?? null;
    }
  }
}

/** One automation a proposal is about, for a reader who may manage it. */
async function readable(actor: Actor, id: string): Promise<AutomationRow | null> {
  return loadManageable(await callerOf(actor), id).catch(() => null);
}

/** What the proposal would leave behind: every word it will act on, when, and as whom. Null when the reader may not see it. */
export async function automationProposal(actor: Actor, tool: string, args: Args, scope: ReaderScope): Promise<AutomationProposalView | null> {
  const row = tool === 'create_automation' ? null : await readable(actor, String(args.automationId));
  if (!row && tool !== 'create_automation') return null;
  const { automationId: _id, rev: _rev, ...patch } = args;
  // Checked when it was stored; one that no longer reads is not shown half.
  const input = row ? null : attempt(() => inputOf(patch));
  const change = row ? attempt(() => automationPatchSchema.parse({ ...(tool === 'delete_automation' ? {} : patch), rev: 'now' })) : null;
  if (row ? !change : !input) return null;
  const zone = await workspaceTimeZone();
  const said = (input ?? change)!;
  const base = row ?? input!;
  const trigger = said.event ? { type: 'event' as const, event: said.event }
    : said.schedule ? { type: 'schedule' as const, schedule: withZone(said.schedule, row ? keptZone(row) ?? zone : zone) } : triggerOf(row!);
  const runAs = base.runAs as AutomationProposalView['runAs'];
  const identity = runAs === 'agent' ? base.agentUserId! : row?.ownerId ?? actor.userId;
  const [who] = await getDb().db.select({ name: users.name }).from(users).where(eq(users.id, identity));
  const filters = trigger.type === 'event'
    ? await Promise.all(filterableFields(trigger.event.type).filter((f) => trigger.event.filters[f.key])
      .map(async (f) => ({ kind: f.filter!, name: await filterName(actor, scope, f.filter!, trigger.event.filters[f.key]!) })))
    : [];
  const get = <K extends 'name' | 'instruction' | 'enabled' | 'maxTurns' | 'maxRunMinutes' | 'maxRunsPerHour' | 'notify'>(key: K) => (said[key] ?? base[key]) as AutomationProposalView[K];
  return {
    name: get('name'), instruction: get('instruction'), trigger, filters, runAs, runsAsName: who?.name ?? '', enabled: get('enabled'),
    maxTurns: get('maxTurns'), maxRunMinutes: get('maxRunMinutes'), maxRunsPerHour: get('maxRunsPerHour'), notify: get('notify'),
    changes: row ? Object.keys(patch).filter((k) => patch[k] !== undefined) : [],
  };
}

function attempt<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

/** The zone the automation's own local times are in: a new time without one stays in it, as saving it does. */
function keptZone(row: AutomationRow): string | undefined {
  const trigger = triggerOf(row);
  return trigger.type === 'schedule' && trigger.schedule.kind !== 'interval' ? trigger.schedule.timezone : undefined;
}

/** The automation a call names, for the summary a list or a run's log shows. */
export async function automationTarget(actor: Actor, id: string): Promise<{ label: string; context: string; link: string } | null> {
  const row = await readable(actor, id);
  return row ? { label: row.name, context: describeTrigger(triggerOf(row)), link: `/automations?automation=${row.id}` } : null;
}
