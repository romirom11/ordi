/**
 * list_my_tasks: the token owner's open tasks, a page at a time (ORD-78).
 *
 * GET /me/tasks answers every open task at once, bucketed by due date for the
 * web page. Handed to a model whole, a person with a long list got a result
 * past the client's inline limit: Claude Code saved it to a file that an
 * MCP-only run cannot open, and the assistant could not say what was on them.
 * The tool reads the same answer and hands it back in pages, soonest due
 * first, in the compact shape list_tasks uses.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { TASK_PRIORITIES } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';

type Row = Record<string, any>;

/** The answer of GET /me/tasks (projects/service.ts myTasks). */
export interface MeTasks {
  overdue: Row[];
  today: Row[];
  week: Row[];
  later: Row[];
  created: Row[];
}

const BUCKETS = ['overdue', 'today', 'week', 'later'] as const;
export const MY_TASKS_PAGE = 50;
const MAX_PAGE = 200;

export interface MyTasksArgs {
  scope?: 'assigned' | 'created';
  status?: string;
  project?: string;
  dueFrom?: string;
  dueTo?: string;
  limit?: number;
  cursor?: string;
}

/** Higher priority first within one due date. */
const priorityRank = (p: unknown) => {
  const i = TASK_PRIORITIES.indexOf(p as (typeof TASK_PRIORITIES)[number]);
  return i < 0 ? TASK_PRIORITIES.length : TASK_PRIORITIES.length - 1 - i;
};

/**
 * Where a row stands in the order: due date (none last), priority, id. The
 * cursor is the key of a page's last row, so a page starts after it even
 * when a task was closed or added in between.
 */
const sortKey = (r: Row) => `${r.due_date ?? '9999-12-31'}|${priorityRank(r.priority)}|${r.id}`;

const encodeCursor = (key: string) => Buffer.from(key, 'utf8').toString('base64url');
const decodeCursor = (cursor: string) => Buffer.from(cursor, 'base64url').toString('utf8');

export function pageMyTasks(res: MeTasks, args: MyTasksArgs) {
  const scope = args.scope ?? 'assigned';
  let rows: Row[] = scope === 'created'
    ? (res.created ?? []).map((r) => ({ ...r }))
    : BUCKETS.flatMap((bucket) => (res[bucket] ?? []).map((r) => ({ ...r, bucket })));

  if (args.status) {
    const want = args.status.trim().toLowerCase();
    rows = rows.filter((r) => String(r.status_name ?? '').toLowerCase() === want || String(r.category ?? '').toLowerCase() === want || r.status_id === args.status);
  }
  if (args.project) {
    const want = args.project.trim().toLowerCase();
    rows = rows.filter((r) => String(r.key ?? '').toLowerCase() === want || r.project_id === args.project);
  }
  if (args.dueFrom) rows = rows.filter((r) => r.due_date && r.due_date >= args.dueFrom!);
  if (args.dueTo) rows = rows.filter((r) => r.due_date && r.due_date <= args.dueTo!);

  rows.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  const total = rows.length;
  if (args.cursor) {
    const after = decodeCursor(args.cursor);
    rows = rows.filter((r) => sortKey(r) > after);
  }
  const limit = args.limit ?? MY_TASKS_PAGE;
  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? encodeCursor(sortKey(page.at(-1)!)) : null;

  return {
    scope,
    total,
    data: page.map((r) => ({
      id: r.id,
      ref: r.ref ?? null,
      title: r.title,
      project: r.key ?? null,
      status: r.status_name ?? null,
      statusCategory: r.category ?? null,
      dueDate: r.due_date ?? null,
      ...(r.bucket ? { bucket: r.bucket } : {}),
      priority: r.priority ?? null,
      ...(r.waiting_on_user_id ? { waitingOn: r.waiting_on_user_id } : {}),
      ...(r.agents?.length ? { agents: r.agents.map((a: Row) => ({ id: a.id, name: a.name, state: a.state ?? null, ...(a.waitingOn ? { waitingOn: a.waitingOn } : {}) })) } : {}),
      ...(scope === 'created' ? { hasAssignee: Boolean(r.has_assignee) } : {}),
    })),
    nextCursor,
    ...(nextCursor
      ? { next: 'More tasks match: call list_my_tasks again with the same arguments and cursor set to nextCursor.' }
      : {}),
  };
}

export function registerMyTasksTool(server: McpServer, client: OrdiClient): void {
  server.tool('list_my_tasks', 'The token owner\'s open tasks, soonest due first: assigned to them, or with scope "created" the ones they filed. Each assigned task has a bucket (overdue, today, week, later); total counts every match. A task with agents is done by them while the owner stays responsible, so it is not work to do by hand; each agent has a state: working, needs_input (waits on the person in waitingOn), stopped (failed, cancelled or out of quota), done (its result is ready to look at), or null when ordi has not seen it start. Paged: pass the returned nextCursor to continue.', {
    scope: z.enum(['assigned', 'created']).optional().describe('Defaults to assigned'),
    status: z.string().optional().describe('Status name or category (backlog, todo, in_progress)'),
    project: z.string().optional().describe('Project key or id'),
    dueFrom: z.string().optional().describe('YYYY-MM-DD, inclusive'),
    dueTo: z.string().optional().describe('YYYY-MM-DD, inclusive'),
    limit: z.number().int().min(1).max(MAX_PAGE).optional().describe(`Defaults to ${MY_TASKS_PAGE}`),
    cursor: z.string().optional().describe('nextCursor from the previous call with the same arguments'),
  }, (args) => wrap(async () => pageMyTasks(await client.get<MeTasks>('/me/tasks'), args)));
}
