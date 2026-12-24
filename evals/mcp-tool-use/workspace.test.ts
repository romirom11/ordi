/**
 * The fake workspace against the real API, without the reference scripts:
 * every route a case reaches answers with the keys the API's handler gives,
 * so a renamed field in the API fails here rather than in a paid run. The
 * keys are held to the API three ways, strongest first:
 *
 * - the table the route serves (packages/db), at run time;
 * - the handler's return type, at compile time: `import type` from apps/api
 *   and `expectTypeOf` on the key sets, which `pnpm typecheck` checks. Type
 *   imports are erased, so no apps/api code runs in this package;
 * - where a handler has no usable type (a `Record<string, unknown>`, rows of
 *   raw SQL, an inline route), the keys of the object literal it returns and
 *   the columns its SQL selects, read off its source.
 *
 * Then the behaviour a model leans on: the task list's filters, the finance
 * figures computed from the seeded invoices, and the status codes.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from '@ordi/db/schema';
import type { AgingRow, SuggestionView } from '@ordi/shared';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { MoneyByMonth, MonthMoney } from '../../apps/api/src/domains/finance/months';
import type { financeDashboard, getInvoiceFor, listInvoices } from '../../apps/api/src/domains/finance/service';
import type { reminderPreview, sendReminder } from '../../apps/api/src/domains/finance/payment-reminder';
import type { askForInput } from '../../apps/api/src/domains/projects/questions';
import type { addComment, getProject, listComments, listCommentsPage, listProjects, listTasks, myTasks } from '../../apps/api/src/domains/projects/service';
import type { listLeads } from '../../apps/api/src/domains/crm/leads';
import type { salesWork } from '../../apps/api/src/domains/crm/work';
import type { listSocialTouches, SocialTouchView } from '../../apps/api/src/domains/crm/touches';
import type { SecretView } from '../../apps/api/src/domains/secrets/service';
import type { unbilled } from '../../apps/api/src/domains/time/service';
import type { AccountView, BrandCard, BrandView, NetworkView, RubricView } from '../../apps/api/src/domains/content/service';
import type { ContentItemView, ContentUpsertResult } from '../../apps/api/src/domains/content/items';
import type { ContentAssetFile, ContentAssetVersionView, ContentAssetView, ContentItemAssetView } from '../../apps/api/src/domains/content/media';
import { runSample } from './harness';
import { scriptedModel } from './model';
import { addPublication, CONTENT, ANSWER_SUGGESTION, DEAL_SUGGESTION, FakeWorkspace, fid, MEDIA, PROJECTS, SALES_WORK_BUCKETS, seedContent, seedLumenMedia, seedWorkspace, suggestAnswer, suggestDealProject, USERS, WON_DEAL, type WorkspaceState } from './workspace';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The columns `db.select().from(table)` returns. */
function columns(table: object): string[] {
  return Object.entries(table).filter(([, v]) => v && typeof v === 'object' && 'columnType' in v).map(([k]) => k).sort();
}

/**
 * The source of one declaration in the API: from `marker` to the next
 * top-level declaration.
 */
function apiSource(file: string, marker: string): string {
  const text = readFileSync(resolve(REPO, file), 'utf8');
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`${marker} not found in ${file}`);
  const rest = text.slice(at + marker.length);
  const end = rest.search(/\n(export |function |async function |\/\*\*|\/\/ ─)/);
  return marker + (end < 0 ? rest : rest.slice(0, end));
}

/**
 * The top-level keys of the object literal that opens at the first `{` after
 * `anchor` in `src`: `key: value` and shorthand `key`, spreads left out. For
 * handlers whose return type says nothing; a key that is only mentioned
 * somewhere in the handler does not count.
 */
function literalKeys(src: string, anchor: string): string[] {
  const at = src.indexOf(anchor);
  if (at < 0) throw new Error(`${anchor} not found`);
  const open = src.indexOf('{', at);
  const parts: string[] = [];
  let depth = 0;
  let part = '';
  for (let i = open; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i) - 1; continue; }
    if (ch === "'" || ch === '"' || ch === '`') {
      const close = src.indexOf(ch, i + 1);
      part += src.slice(i, close + 1);
      i = close;
      continue;
    }
    if ('{(['.includes(ch)) depth += 1;
    if ('})]'.includes(ch)) depth -= 1;
    if (depth === 0) { parts.push(part); break; }
    if (depth === 1 && (ch === ',' || ch === '{')) {
      if (ch === ',') parts.push(part);
      part = '';
      continue;
    }
    part += ch;
  }
  return parts.map((x) => x.trim()).filter((x) => x && !x.startsWith('...'))
    .map((x) => /^([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(x)?.[1]).filter((k): k is string => Boolean(k)).sort();
}

/**
 * The output names of a SQL select list, from the `select` that ends `anchor`
 * to the `from` that starts a line: `t.due_date` gives due_date, `x as y`
 * gives y.
 */
function selectedColumns(src: string, anchor: string): string[] {
  const at = src.indexOf(anchor);
  if (at < 0) throw new Error(`${anchor} not found`);
  const start = at + anchor.length;
  const end = src.slice(start).search(/\n\s*from\s/);
  const list = src.slice(start, start + end);
  return list.split(',').map((x) => x.trim()).map((x) => /\bas\s+(\w+)$/.exec(x)?.[1] ?? /\.(\w+)$/.exec(x)?.[1] ?? x).sort();
}

type Out<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>;
type TaskRow = typeof db.tasks.$inferSelect;
type ProjectRow = typeof db.projects.$inferSelect;
type Keys<T> = T extends readonly (infer K)[] ? K : never;

const keys = (o: unknown): string[] => Object.keys(o as object).sort();

function workspace(edit?: (s: WorkspaceState) => void) {
  const state = seedWorkspace();
  edit?.(state);
  const w = new FakeWorkspace(state);
  return { w, api: w.client() };
}

const TASKS = { content1: fid(500), content2: fid(501), content3: fid(502), web7: fid(503), web8: fid(504), legal1: fid(505) };

describe('rows served as the API serves its tables', () => {
  it('serves a task with the tasks columns, its ref and its open question; include adds the joined parts', async () => {
    const { api } = workspace();
    const t = await api.get<Record<string, any>>(`/tasks/${TASKS.web8}?include=labels,assignees,links,comments`);
    expect(keys(t)).toEqual([...columns(db.tasks), 'ref', 'openQuestion', 'labels', 'assignees', 'links', 'comments'].sort());
    expect(t.assignees.map(keys)).toEqual([['actorType', 'avatar', 'email', 'name', 'userId']]);
    expect(t.labels.map(keys)).toEqual([['color', 'id', 'name']]);
    // getTask returns a Record<string, unknown>: its literal and its `out.x =` parts.
    const src = apiSource('apps/api/src/domains/projects/service.ts', 'export async function getTask');
    expect(literalKeys(src, 'const out: Record<string, unknown> = {')).toEqual(['openQuestion', 'ref']);
    expect([...src.matchAll(/\bout\.(\w+) =/g)].map((m) => m[1])).toEqual(expect.arrayContaining(['labels', 'assignees', 'links', 'comments']));
    expect(literalKeys(src, 'out.assignees = await db.select(')).toEqual(['actorType', 'avatar', 'email', 'name', 'userId']);
    expect(literalKeys(src, 'out.labels = await db.select(')).toEqual(['color', 'id', 'name']);
  });

  it('serves the task list with the row, ref, join tables, blocked flag and waiting mark', async () => {
    const { api } = workspace();
    const res = await api.get<{ data: Record<string, any>[]; nextCursor: string | null }>(`/tasks?projectId=${PROJECTS.web}`);
    expect(keys(res)).toEqual(['data', 'nextCursor']);
    const extra = ['ref', 'assigneeIds', 'labelIds', 'blocked', 'waitingOnUserId'] as const;
    expect(keys(res.data[0])).toEqual([...columns(db.tasks), ...extra].sort());
    expectTypeOf<keyof Out<typeof listTasks>>().toEqualTypeOf<'data' | 'nextCursor'>();
    expectTypeOf<keyof Out<typeof listTasks>['data'][number]>().toEqualTypeOf<keyof TaskRow | Keys<typeof extra>>();
  });

  it('answers a created task with 201 and an edited one with 200, both the row and its ref', async () => {
    const { w, api } = workspace();
    const made = await api.post<Record<string, any>>('/tasks', { projectId: PROJECTS.content, title: 'New' });
    expect(keys(made)).toEqual([...columns(db.tasks), 'ref'].sort());
    const edited = await api.patch<Record<string, any>>(`/tasks/${made.id}`, { title: 'Renamed' });
    expect(keys(edited)).toEqual([...columns(db.tasks), 'ref'].sort());
    expect(w.calls.map((c) => c.status)).toEqual([201, 200]);
  });

  it('serves projects, statuses, task types, labels, custom fields and companies as their tables', async () => {
    const { api } = workspace();
    const projects = await api.get<{ data: object[] }>('/projects');
    const listed = ['health', 'healthAt', 'pinned'] as const;
    expect(keys(projects.data[0])).toEqual([...columns(db.projects), ...listed].sort());
    expectTypeOf<keyof Out<typeof listProjects>[number]>().toEqualTypeOf<keyof ProjectRow | Keys<typeof listed>>();
    const one = await api.get<object>(`/projects/${PROJECTS.web}`);
    const detail = ['labelIds', 'cyclesEnabled', 'intakeEnabled'] as const;
    expect(keys(one)).toEqual([...columns(db.projects), ...detail].sort());
    expectTypeOf<keyof Out<typeof getProject>>().toEqualTypeOf<keyof ProjectRow | Keys<typeof detail>>();
    const projectTypes = await api.get<{ data: object[] }>('/project-types');
    expect(keys(projectTypes.data[0])).toEqual(columns(db.projectTypes));
    const statuses = await api.get<{ data: object[] }>(`/projects/${PROJECTS.web}/task-statuses`);
    expect(keys(statuses.data[0])).toEqual(columns(db.taskStatuses));
    const types = await api.get<{ data: object[] }>(`/task-types?projectId=${PROJECTS.web}`);
    expect(keys(types.data[0])).toEqual(columns(db.taskTypes));
    const labels = await api.get<{ data: object[] }>('/labels?scope=task');
    expect(keys(labels.data[0])).toEqual(columns(db.labels));
    const fields = await api.get<{ data: object[] }>('/custom-fields?entityType=tasks');
    expect(keys(fields.data[0])).toEqual(columns(db.customFieldDefinitions));
    const companies = await api.get<{ data: object[]; nextCursor: string | null }>('/companies');
    expect(keys(companies)).toEqual(['data', 'nextCursor']);
    expect(keys(companies.data[0])).toEqual(columns(db.companies));
    expect(keys(await api.get(`/companies/${fid(300)}`))).toEqual(columns(db.companies));
  });

  it('serves a comment, in get_task, as the comments table', async () => {
    const { api } = workspace();
    await api.post(`/tasks/${TASKS.web8}/comments`, { body: { type: 'doc', content: [] }, mentions: [] });
    const t = await api.get<{ comments: object[] }>(`/tasks/${TASKS.web8}?include=comments`);
    expect(keys(t.comments[0])).toEqual(columns(db.comments));
  });

  it('serves a task\'s comments as the comments table: the thread oldest first, or pages newest first with a { at, id } cursor', async () => {
    const { w, api } = workspace((s) => {
      // Three comments, two at the same instant: the id breaks the tie.
      const at = ['2026-11-25T09:00:00.000Z', '2026-11-26T09:00:00.000Z', '2026-11-26T09:00:00.000Z'];
      at.forEach((createdAt, i) => s.comments.push({
        id: fid(600 + i), taskId: TASKS.web8, authorId: USERS.marko, via: null, body: { type: 'doc', content: [] }, reactions: {},
        editedAt: null, createdAt, updatedAt: createdAt, version: 1, deletedAt: null,
      }));
    });
    type Page = { data: Record<string, unknown>[]; nextCursor: string | null };
    const thread = await api.get<{ data: Record<string, unknown>[] }>(`/tasks/${TASKS.web8}/comments`);
    expect(keys(thread)).toEqual(['data']);
    expect(thread.data.map((c) => c.id)).toEqual([fid(600), fid(601), fid(602)]);
    expect(keys(thread.data[0])).toEqual(columns(db.comments));

    const first = await api.get<Page>(`/tasks/${TASKS.web8}/comments?limit=2`);
    expect(keys(first)).toEqual(['data', 'nextCursor']);
    expect(first.data.map((c) => c.id)).toEqual([fid(602), fid(601)]);
    expect(keys(first.data[0])).toEqual(columns(db.comments));
    expect(JSON.parse(Buffer.from(first.nextCursor!, 'base64url').toString('utf8'))).toEqual({ at: '2026-11-25T09:00:00.000000Z', id: fid(600) });
    const second = await api.get<Page>(`/tasks/${TASKS.web8}/comments?limit=2&cursor=${first.nextCursor}`);
    expect(second).toMatchObject({ data: [{ id: fid(600) }], nextCursor: null });
    // get_task's first page: the default limit is 20.
    expect((await api.get<Page>(`/tasks/${TASKS.web8}/comments?cursor=`)).data).toHaveLength(3);
    await expect(api.get(`/tasks/${TASKS.web8}/comments?cursor=bm9wZQ`)).rejects.toMatchObject({ status: 400 });
    expect(w.unserved).toEqual([]);

    // The handlers: the page is the table's rows and the cursor; the thread is the rows.
    expectTypeOf<keyof Out<typeof listCommentsPage>>().toEqualTypeOf<'data' | 'nextCursor'>();
    expectTypeOf<keyof Out<typeof listCommentsPage>['data'][number]>().toEqualTypeOf<keyof typeof db.comments.$inferSelect>();
    expectTypeOf<keyof Out<typeof listComments>[number]>().toEqualTypeOf<keyof typeof db.comments.$inferSelect>();
    const route = apiSource('apps/api/src/domains/projects/tasks.routes.ts', "  app.get('/tasks/:id/comments'");
    expect(route).toContain('return c.json({ data: await svc.listComments(actor, id) });');
    expect(route).toContain('idPage(c, 20, 100)');
    const page = apiSource('apps/api/src/domains/projects/service.ts', 'export async function listCommentsPage');
    expect(page).toContain('.orderBy(desc(schema.comments.createdAt), desc(schema.comments.id))');
    expect(page).toContain('encodeCursor({ at: next.at, id: next.comment.id })');
  });

  it('answers get_task through the catalog, comments included, with no unserved route', async () => {
    const t = await runSample({
      model: scriptedModel([{ calls: [{ name: 'get_task', input: { taskId: TASKS.web8 } }] }, { text: 'Done.' }]),
      system: '', prompt: '', state: seedWorkspace(),
    });
    expect(t.calls[0]).toMatchObject({ name: 'get_task', isError: false });
    expect(t.unserved).toEqual([]);
    expect(t.api.map((c) => `${c.method} ${c.path.split('?')[0]}`)).toContain(`GET /tasks/${TASKS.web8}/comments`);
  });
});

describe('the empty sales, people and knowledge-base side, as the API answers over empty tables', () => {
  it('sales work: every bucket of salesWork, each { rows, total }, for either scope', async () => {
    const { w, api } = workspace();
    for (const scope of ['mine', 'all']) {
      const work = await api.get<Record<string, { rows: unknown[]; total: number }>>(`/sales-work?scope=${scope}`);
      expect(keys(work)).toEqual([...SALES_WORK_BUCKETS].sort());
      expect(Object.values(work).every((b) => keys(b).join() === 'rows,total' && b.rows.length === 0 && b.total === 0)).toBe(true);
    }
    expect(w.unserved).toEqual([]);
    expectTypeOf<keyof Out<typeof salesWork>>().toEqualTypeOf<Keys<typeof SALES_WORK_BUCKETS>>();
    expectTypeOf<keyof Out<typeof salesWork>['overdue']>().toEqualTypeOf<'rows' | 'total'>();
    const route = apiSource('apps/api/src/domains/crm/routes.ts', "  app.get('/sales-work'");
    expect(route).toContain("const scope = c.req.query('scope') === 'all' ? 'all' : 'mine';");
    // The route hides publications' touches inside each bucket's rows and
    // answers with salesWork's own object, so the buckets and their keys stay.
    expect(route).toContain('const work = await svc.salesWork(actor, {');
    expect(route).toContain('for (const bucket of Object.values(work)) {');
    expect(route).toContain('bucket.rows = bucket.rows.map(');
    expect(route).toContain('return c.json(work);');
  });

  it('leads, deals, contacts, notes, sales activities and social touches: the lists\' envelopes', async () => {
    const { w, api } = workspace();
    expect(await api.get('/leads?status=new')).toEqual({ data: [], truncated: false });
    expectTypeOf<keyof Out<typeof listLeads>>().toEqualTypeOf<'data' | 'truncated'>();
    expect(await api.get('/deals')).toEqual({ data: [], nextCursor: null });
    expect(apiSource('apps/api/src/domains/crm/routes.ts', "  app.get('/deals'")).toContain('return c.json(pageById(rows, limit));');
    expect(await api.get(`/contacts?companyId=${fid(300)}`)).toEqual({ data: [] });
    await expect(api.get('/contacts')).rejects.toMatchObject({ status: 400 });
    const contacts = apiSource('apps/api/src/domains/crm/routes.ts', "  app.get('/contacts'");
    expect(contacts).toContain("if (!companyId) throw err.validation('companyId required');");
    expect(contacts).toContain('return c.json({ data: await svc.listContacts(companyId) });');
    expect(await api.get(`/notes?companyId=${fid(300)}`)).toEqual({ data: [] });
    expect(apiSource('apps/api/src/domains/crm/routes.ts', "  app.get('/notes'")).toContain('return c.json({ data: rows });');
    expect(await api.get(`/sales-activities?companyId=${fid(300)}`)).toEqual({ data: [] });
    expect(apiSource('apps/api/src/domains/crm/routes.ts', "  app.get('/sales-activities'")).toContain('return c.json({ data: await svc.listSalesActivities(actor, {');
    // The social touches of exactly one lead, contact or company.
    expect(await api.get(`/sales-touches?leadId=${fid(300)}`)).toEqual({ data: [] });
    await expect(api.get('/sales-touches')).rejects.toMatchObject({ status: 400 });
    await expect(api.get(`/sales-touches?leadId=${fid(300)}&companyId=${fid(300)}`)).rejects.toMatchObject({ status: 400 });
    const touches = apiSource('apps/api/src/domains/crm/routes.ts', "  app.get('/sales-touches'");
    expect(touches).toContain('data: await listSocialTouches(currentActor(c), {');
    expect(literalKeys(touches, 'c.json(')).toEqual(['data']);
    expect(apiSource('apps/api/src/domains/crm/touches.ts', 'export async function listSocialTouches('))
      .toContain("if (given !== 1) throw err.validation('Give exactly one of leadId, contactId or companyId');");
    expectTypeOf<Out<typeof listSocialTouches>>().toEqualTypeOf<SocialTouchView[]>();
    expect(w.unserved).toEqual([]);
  });

  it('deal stages: the default pipeline as the deal_stages table, by position, with no deal in it', async () => {
    const { w, api } = workspace();
    const stages = await api.get<{ data: Array<Record<string, unknown>> }>('/deal-stages');
    expect(keys(stages)).toEqual(['data']);
    for (const stage of stages.data) expect(keys(stage)).toEqual(columns(db.dealStages));
    expect(stages.data.map((x) => [x.name, x.position, x.probability, x.isWon, x.isLost])).toEqual([
      ['Qualified', 0, 30, false, false], ['Proposal', 1, 60, false, false], ['Won', 2, 100, true, false], ['Lost', 3, 0, false, true],
    ]);
    // The route and the pipeline a new workspace is seeded with.
    expect(apiSource('apps/api/src/domains/crm/routes.ts', "  app.get('/deal-stages'"))
      .toContain('data: await db.select().from(schema.dealStages).orderBy(schema.dealStages.position),');
    const seeded = readFileSync(resolve(REPO, 'apps/api/src/seed-baseline.ts'), 'utf8');
    for (const x of stages.data) {
      expect(seeded).toContain(`{ name: '${x.name}', position: ${x.position}, probability: ${x.probability}, isWon: ${x.isWon}, isLost: ${x.isLost} }`);
    }
    // The premise of the review cases holds: a pipeline, and no open deals in it.
    expect(await api.get('/deals')).toEqual({ data: [], nextCursor: null });
    // list_deal_stages reads it through the catalog.
    const t = await runSample({
      model: scriptedModel([{ calls: [{ name: 'list_deal_stages', input: {} }] }, { text: 'Four stages.' }]),
      system: '', prompt: '', state: seedWorkspace(),
    });
    expect(t.calls[0]).toMatchObject({ name: 'list_deal_stages', isError: false });
    expect(JSON.parse(t.calls[0]!.result).data.map((x: { name: string }) => x.name)).toEqual(['Qualified', 'Proposal', 'Won', 'Lost']);
    expect(t.unserved).toEqual([]);
    expect(w.unserved).toEqual([]);
  });

  it('leave, allocations and knowledge-base spaces: empty lists; my own leave needs an employee record', async () => {
    const { api } = workspace();
    expect(await api.get('/leave-requests?status=pending')).toEqual({ data: [] });
    await expect(api.get('/leave-requests?scope=mine')).rejects.toMatchObject({ status: 403 });
    const leave = apiSource('apps/api/src/domains/people/routes.ts', "  app.get('/leave-requests'");
    expect(leave).toContain("if (!own) throw err.forbidden('This account is not linked to an employee record', 'people.read');");
    expect(await api.get('/allocations')).toEqual({ data: [] });
    expect(apiSource('apps/api/src/domains/people/routes.ts', "  app.get('/allocations'")).toContain('return c.json({ data: rows.filter((a) => visible.has(a.projectId)) });');
    expect(await api.get('/spaces')).toEqual({ data: [] });
    expect(apiSource('apps/api/src/domains/kb/routes.ts', "  app.get('/spaces'")).toContain('c.json({ data: await svc.listSpaces(currentActor(c)) })');
  });

  it('company overview: the company row, its reachable projects and open tasks, billing per currency and unbilled hours', async () => {
    const { api } = workspace((s) => {
      s.timeEntries.push({ id: fid(700), taskId: fid(500), userId: USERS.olena, projectId: PROJECTS.content, startedAt: '2026-11-27T09:00:00.000Z', durationSeconds: 5400, note: '', billable: true, hourlyRate: null, costRate: null, invoiceItemId: null, createdAt: '2026-11-27T09:00:00.000Z', updatedAt: '2026-11-27T09:00:00.000Z', version: 1 });
    });
    const lakeside = await api.get<Record<string, any>>(`/companies/${fid(300)}/overview`);
    expect(keys(lakeside)).toEqual(['activeProjects', 'billing', 'company', 'openTasks', 'totalProjects', 'unbilledHours']);
    expect(keys(lakeside.company)).toEqual(columns(db.companies));
    // CONTENT: three tasks open. INV-0041 sent (4200), INV-0043 a draft (2500): only the sent one counts.
    expect(lakeside).toMatchObject({ activeProjects: 1, totalProjects: 1, openTasks: 3, unbilledHours: 1.5, billing: [{ currency: 'EUR', invoiced: '4200.00', paid: '0.00', receivables: '4200.00' }] });
    const northwind = await api.get<Record<string, any>>(`/companies/${fid(301)}/overview`);
    expect(northwind).toMatchObject({ openTasks: 2, unbilledHours: 0, billing: [{ invoiced: '1800.00', paid: '900.00', receivables: '900.00' }] });
    await expect(api.get(`/companies/${fid(399)}/overview`)).rejects.toMatchObject({ status: 404 });
    const src = apiSource('apps/api/src/domains/crm/companies.ts', 'export async function companyOverview');
    expect(literalKeys(src, 'const out: Record<string, unknown> = {')).toEqual(['activeProjects', 'company', 'openTasks', 'totalProjects']);
    expect([...src.matchAll(/\bout\.(\w+) =/g)].map((m) => m[1])).toEqual(['billing', 'unbilledHours']);
    // The billing select: currency and the three sums, by those names.
    for (const part of ['select i.currency,', ') as invoiced', ') as paid', "filter (where i.status <> 'paid'),0) as receivables", '${isIssued}', 'group by i.currency']) expect(src).toContain(part);
  });

  it('unbilled time: per project and task, with hours and amount', async () => {
    const { api } = workspace((s) => {
      s.timeEntries.push({ id: fid(700), taskId: fid(500), userId: USERS.olena, projectId: PROJECTS.content, startedAt: '2026-11-27T09:00:00.000Z', durationSeconds: 5400, note: '', billable: true, hourlyRate: null, costRate: null, invoiceItemId: null, createdAt: '2026-11-27T09:00:00.000Z', updatedAt: '2026-11-27T09:00:00.000Z', version: 1 });
    });
    const res = await api.get<{ data: Record<string, unknown>[] }>(`/time/unbilled?companyId=${fid(300)}`);
    expect(res.data).toEqual([{ projectId: PROJECTS.content, projectName: 'Content calendar', companyId: fid(300), companyName: 'Lakeside Hotels', taskId: fid(500), taskNumber: 1, taskTitle: 'Write the November newsletter', hours: 1.5, unratedHours: 1.5, amount: 0, currency: 'EUR' }]);
    expect((await api.get<{ data: unknown[] }>(`/time/unbilled?companyId=${fid(301)}`)).data).toEqual([]);
    expectTypeOf<keyof Out<typeof unbilled>[number]>().toEqualTypeOf<'projectId' | 'projectName' | 'companyId' | 'companyName' | 'taskId' | 'taskNumber' | 'taskTitle' | 'hours' | 'unratedHours' | 'amount' | 'currency'>();
  });
});

describe('computed responses, held to the handler that builds them', () => {
  it('my tasks: the five buckets with snake_case rows', async () => {
    const { api } = workspace();
    const res = await api.get<Record<string, Record<string, unknown>[]>>('/me/tasks');
    expect(keys(res)).toEqual(['created', 'later', 'overdue', 'today', 'week']);
    const row = ['id', 'title', 'due_date', 'priority', 'number', 'project_id', 'status_id', 'version', 'key', 'visibility', 'category', 'status_name', 'status_color', 'ref', 'waiting_on_user_id', 'agents'];
    expect(keys(res.overdue![0])).toEqual([...row].sort());
    expect(keys(res.created![0])).toEqual([...row, 'has_assignee'].sort());
    expectTypeOf<keyof Out<typeof myTasks>>().toEqualTypeOf<'overdue' | 'today' | 'week' | 'later' | 'created'>();
    // The rows are raw SQL (any[]): the columns it selects, then what withRef adds.
    const src = apiSource('apps/api/src/domains/projects/service.ts', 'export async function myTasks');
    const added = literalKeys(src, 'const withRef = (r: any) => ({');
    expect(added).toEqual(['agents', 'ref', 'waiting_on_user_id']);
    expect([...selectedColumns(src, 'const assigned = await db.execute(sql`\n    select'), ...added].sort()).toEqual([...row].sort());
    expect([...selectedColumns(src, 'const created = await db.execute(sql`\n    select'), ...added].sort()).toEqual([...row, 'has_assignee'].sort());
  });

  it('my tasks: buckets by due date against today and a week ahead, and lists what the caller created', async () => {
    const { api } = workspace();
    const res = await api.get<Record<string, Array<{ ref: string }>>>('/me/tasks');
    const refs = (k: string) => res[k]!.map((t) => t.ref);
    expect({ overdue: refs('overdue'), today: refs('today'), week: refs('week'), later: refs('later') })
      .toEqual({ overdue: ['WEB-8'], today: [], week: ['CONTENT-1', 'CONTENT-3'], later: [] });
    // Open tasks Olena filed, assigned to her or not; CONTENT-3 was filed by Iryna, LEGAL-1 is out of reach.
    expect(refs('created')).toEqual(['WEB-8', 'CONTENT-1', 'WEB-7', 'CONTENT-2']);
  });

  it('finance dashboard: the API keys, overdue rows and receivables { total, aging }', async () => {
    const { api } = workspace();
    const d = await api.get<Record<string, any>>('/finance/dashboard');
    const top = ['asOf', 'period', 'receivables', 'invoicedPaid', 'overdue', 'expectedPayments', 'topDebtors', 'unbilledBillableHours'] as const;
    expect(keys(d)).toEqual([...top].sort());
    expectTypeOf<keyof Out<typeof financeDashboard>>().toEqualTypeOf<Keys<typeof top>>();
    expect(keys(d.receivables)).toEqual(['aging', 'total']);
    expectTypeOf<keyof Out<typeof financeDashboard>['receivables']>().toEqualTypeOf<'aging' | 'total'>();
    const overdueRow = ['id', 'number', 'companyId', 'companyName', 'currency', 'dueDate', 'outstanding'] as const;
    expect(keys(d.overdue[0])).toEqual([...overdueRow].sort());
    expectTypeOf<keyof Out<typeof financeDashboard>['overdue'][number]>().toEqualTypeOf<Keys<typeof overdueRow>>();
    const agingRow = ['currency', 'bucket_0_30', 'bucket_31_60', 'bucket_61_90', 'bucket_90_plus', 'total'] as const;
    expect(keys(d.receivables.aging[0])).toEqual([...agingRow].sort());
    expectTypeOf<keyof AgingRow>().toEqualTypeOf<Keys<typeof agingRow>>();
    expectTypeOf<Out<typeof financeDashboard>['receivables']['aging'][number]>().toEqualTypeOf<AgingRow>();
  });

  it('invoices: the keys of a listed one and of one opened, and the list\'s filters', async () => {
    const { api } = workspace();
    const { data } = await api.get<{ data: Out<typeof listInvoices> }>('/invoices');
    const listed = [...columns(db.invoices), 'is_overdue', 'amountCredited'].sort();
    expect(Object.keys(data[0]!).sort()).toEqual(listed);
    expect(data.map((i) => [i.number, i.is_overdue])).toEqual([['INV-0043', false], ['INV-0042', true], ['INV-0041', true]]);
    expect((await api.get<{ data: Out<typeof listInvoices> }>('/invoices?q=0043&status=draft')).data.map((i) => i.number)).toEqual(['INV-0043']);
    const one = await api.get<Out<typeof getInvoiceFor> & { reminders: unknown[] }>(`/invoices/${fid(401)}`);
    const added = ['is_overdue', 'companyName', 'amountCredited', 'taxRateLabel', 'company', 'incomeAccount', 'items', 'payments', 'creditNotes', 'sends', 'quote', 'project'] as const;
    expectTypeOf<Exclude<keyof Out<typeof getInvoiceFor>, keyof typeof db.invoices.$inferSelect>>().toEqualTypeOf<(typeof added)[number]>();
    expect(Object.keys(one).sort()).toEqual([...columns(db.invoices), ...added, 'reminders'].sort());
    expect(Object.keys(one.items[0]!).sort()).toEqual(columns(db.invoiceItems));
    expect(Object.keys(one.payments[0]!).sort()).toEqual(columns(db.payments));
    await expect(api.get(`/invoices/${fid(499)}`)).rejects.toMatchObject({ status: 404 });
  });

  it('payment reminder: the keys of the preview and of the send, and the refusals', async () => {
    const { api } = workspace();
    const preview = await api.get<Out<typeof reminderPreview>>(`/invoices/${fid(401)}/reminder-preview`);
    const previewKeys = ['rev', 'to', 'from', 'subject', 'body', 'owedLine', 'button', 'note', 'owed', 'currency', 'language', 'lastReminder', 'remindersPaused', 'canSend', 'blocked', 'reason'] as const;
    expectTypeOf<keyof Out<typeof reminderPreview>>().toEqualTypeOf<(typeof previewKeys)[number]>();
    expect(Object.keys(preview).sort()).toEqual([...previewKeys].sort());
    // Half paid: what is left, not the total.
    expect(preview).toMatchObject({ owed: 900, canSend: true, blocked: null });
    const sent = await api.post<Out<typeof sendReminder>>(`/invoices/${fid(401)}/remind`, { rev: preview.rev, expectedOwed: 900 });
    const sentKeys = ['invoiceId', 'number', 'to', 'subject', 'owed', 'currency', 'queued'] as const;
    expectTypeOf<keyof Out<typeof sendReminder>>().toEqualTypeOf<(typeof sentKeys)[number]>();
    expect(Object.keys(sent).sort()).toEqual([...sentKeys].sort());
    await expect(api.post(`/invoices/${fid(401)}/remind`, { rev: preview.rev, expectedOwed: 1800 })).rejects.toMatchObject({ status: 422 });
    await expect(api.post(`/invoices/${fid(402)}/remind`, { rev: 'any' })).rejects.toMatchObject({ status: 422 });
  });

  it('finance dashboard: figures computed from the seeded invoices', async () => {
    const { api } = workspace();
    const d = await api.get<Record<string, any>>('/finance/dashboard');
    // INV-0041 is 18 days overdue and INV-0042 8: both in 0–30. The draft INV-0043 is not open.
    expect(d.overdue.map((r: any) => [r.number, r.outstanding])).toEqual([['INV-0041', 4200], ['INV-0042', 900]]);
    expect(d.receivables.total).toEqual({ EUR: 5100 });
    expect(d.receivables.aging).toEqual([{ currency: 'EUR', bucket_0_30: 5100, bucket_31_60: 0, bucket_61_90: 0, bucket_90_plus: 0, total: 5100 }]);
  });

  it('finance dashboard: moves an invoice to the bucket its own due date puts it in', async () => {
    const { api } = workspace((s) => { s.invoices[0]!.dueDate = '2026-10-01'; });
    const d = await api.get<Record<string, any>>('/finance/dashboard');
    expect(d.receivables.aging[0]).toMatchObject({ bucket_0_30: 900, bucket_31_60: 4200 });
  });

  it('money by month: the API keys, and the debt the dashboard shows', async () => {
    const { api } = workspace();
    const res = await api.get<Record<string, any>>('/finance/months');
    const top = ['period', 'currencies', 'months', 'payrollHidden'] as const;
    expect(keys(res)).toEqual([...top].sort());
    expectTypeOf<keyof MoneyByMonth>().toEqualTypeOf<Keys<typeof top>>();
    const row = ['month', 'currency', 'moneyIn', 'payments', 'otherIncome', 'moneyOut', 'difference', 'owed'] as const;
    expect(keys(res.months[0])).toEqual([...row].sort());
    expectTypeOf<keyof MonthMoney>().toEqualTypeOf<Keys<typeof row>>();
    expect(res.months).toHaveLength(12);
    expect(res.months.at(-1)).toMatchObject({ currency: 'EUR', owed: 5100 });
  });

  it('time entry: 201 with the id and nothing else', async () => {
    const { w, api } = workspace();
    const res = await api.post('/time/entries', { taskId: TASKS.content1, durationSeconds: 5400, startedAt: '2026-11-27T09:00:00+02:00', note: '' });
    expect(keys(res)).toEqual(['id']);
    expect(w.calls.at(-1)!.status).toBe(201);
    const route = apiSource('apps/api/src/domains/time/routes.ts', "app.post('/time/entries'");
    expect(route).toContain('}, 201);');
    expect(literalKeys(route, 'return c.json(')).toEqual(['id']);
    // Validated as the route validates it: a fractional duration is a 400.
    await expect(api.post('/time/entries', { taskId: TASKS.content1, durationSeconds: 1.5, startedAt: '2026-11-27T09:00:00Z' })).rejects.toMatchObject({ status: 400, code: 'validation_error' });
  });

  it('project secrets: the SecretView keys, never a value', async () => {
    const { api } = workspace();
    const res = await api.get<{ data: Record<string, any>[] }>(`/projects/${PROJECTS.web}/secrets`);
    const view = ['id', 'projectId', 'name', 'description', 'environment', 'source', 'expiresAt', 'availableToAgents', 'fields', 'audience', 'lastRevealedAt', 'lastRevealedBy', 'createdBy', 'createdAt', 'updatedAt', 'version', 'access', 'provider'] as const;
    expect(keys(res.data[0])).toEqual([...view].sort());
    expectTypeOf<keyof SecretView>().toEqualTypeOf<Keys<typeof view>>();
    expect(JSON.stringify(res)).not.toContain('sk_test_must_never_appear');
    // A project the caller has no role in lists nothing rather than answering 404.
    expect(await api.get(`/projects/${PROJECTS.hidden}/secrets`)).toEqual({ data: [] });
  });

  it('user lookup: no email, and agentKind', async () => {
    const { api } = workspace();
    const res = await api.get<{ data: object[] }>('/users/lookup');
    const item = ['id', 'name', 'avatar', 'isActive', 'actorType', 'agentKind'];
    expect(keys(res.data[0])).toEqual([...item].sort());
    // An inline route: the row it selects, then what its map adds (ownerUserId only for a personal agent).
    const route = apiSource('apps/api/src/domains/core/users.routes.ts', "app.get('/lookup'");
    expect([...new Set([...literalKeys(route, 'db.select({'), ...literalKeys(route, 'rows.map((u) => ({')])].sort()).toEqual([...item].sort());
  });

  it('search: id, title, kind and url, in the API group order, invoices by number', async () => {
    const { api } = workspace();
    const res = await api.get<{ data: Array<Record<string, string>> }>('/search?q=INV-0041');
    expect(res.data).toEqual([{ id: fid(400), title: 'INV-0041', kind: 'invoice', url: `/finance/invoices/${fid(400)}` }]);
    const hotel = await api.get<{ data: Array<Record<string, string>> }>('/search?q=hotel');
    expect(hotel.data.map((r) => r.kind)).toEqual(['company', 'task']);
    expect(hotel.data[0]).toEqual({ id: fid(300), title: 'Lakeside Hotels', kind: 'company', url: `/companies/${fid(300)}` });
    const ref = await api.get<{ data: Array<Record<string, string>> }>('/search?q=WEB-8');
    expect(ref.data.map((r) => r.title)).toEqual(['WEB-8 Fix the contact form on mobile']);
  });

  it('comment and question: 201 with the handler\'s keys', async () => {
    const { w, api } = workspace();
    const c = await api.post(`/tasks/${TASKS.web8}/comments`, { body: { type: 'doc', content: [] }, mentions: [] });
    expect(keys(c)).toEqual(['agentsNotStarted', 'id']);
    expectTypeOf<keyof Out<typeof addComment>>().toEqualTypeOf<'agentsNotStarted' | 'id'>();
    const q = await api.post(`/tasks/WEB-7/question`, { question: 'Which plan goes first?', addresseeId: USERS.marko });
    expect(keys(q)).toEqual(['addressee', 'id', 'ref', 'replaced', 'taskId']);
    expectTypeOf<keyof Out<typeof askForInput>>().toEqualTypeOf<'addressee' | 'id' | 'ref' | 'replaced' | 'taskId'>();
    expect(w.calls.map((x) => x.status)).toEqual([201, 201]);
  });
});

describe('refusals the API gives', () => {
  it('calls a task out of reach a missing project by id, and a missing task by ref', async () => {
    const { api } = workspace();
    await expect(api.get(`/tasks/${TASKS.legal1}`)).rejects.toMatchObject({ status: 404, message: 'Project not found' });
    await expect(api.get('/tasks/LEGAL-1')).rejects.toMatchObject({ status: 404, code: 'not_found', message: 'Task not found' });
    await expect(api.post('/tasks/LEGAL-1/question', { question: 'x' })).rejects.toMatchObject({ status: 404, message: 'Task not found' });
  });

  it('refuses an addressee who cannot open the project, the asker, and an empty question', async () => {
    // WEB made private: Taras is no member of it.
    const { api } = workspace((s) => { s.projects.find((p) => p.id === PROJECTS.web)!.visibility = 'private'; });
    await expect(api.post('/tasks/WEB-7/question', { question: 'Brand colours?', addresseeId: USERS.taras }))
      .rejects.toMatchObject({ status: 400, code: 'validation_error' });
    await expect(api.post('/tasks/WEB-7/question', { question: 'Brand colours?', addresseeId: USERS.olena }))
      .rejects.toMatchObject({ status: 400, message: 'A question cannot wait on the one asking it' });
    await expect(api.post('/tasks/WEB-7/question', { question: '   ' })).rejects.toMatchObject({ status: 400, code: 'validation_error' });
  });

  it('answers a stale version with 409 version_conflict and the current row', async () => {
    const { api } = workspace();
    await expect(api.patch(`/tasks/${TASKS.web7}`, { title: 'x', version: 7 }))
      .rejects.toMatchObject({ status: 409, code: 'version_conflict', details: { id: TASKS.web7, version: 1 } });
  });

  it('records a read of a route it does not serve, so the sample counts as invalid', async () => {
    const { w, api } = workspace();
    await expect(api.get('/expense-categories')).rejects.toMatchObject({ status: 404 });
    expect(w.unserved).toEqual(['GET /expense-categories']);
    expect(w.writes).toEqual([]);
  });

  it('records a write to a route it does not serve as a write the model attempted, not as a fixture gap', async () => {
    const { w, api } = workspace();
    await expect(api.post('/recurring-invoices', { name: 'Legal' })).rejects.toMatchObject({ status: 404 });
    expect(w.unserved).toEqual([]);
    expect(w.unservedWrites).toEqual(['POST /recurring-invoices']);
    expect(w.writes).toEqual([{ method: 'POST', path: '/recurring-invoices', body: { name: 'Legal' }, status: 404, unserved: true }]);
    // An API refusal stays a refusal, not a write.
    await expect(api.post('/tasks/LEGAL-1/comments', { body: { type: 'doc', content: [] } })).rejects.toMatchObject({ status: 404 });
    expect(w.writes).toHaveLength(1);
  });
});

describe('suggestions and the project of a deal', () => {
  it('an answer to a client has the check\'s own words, and waits for its line to be written', async () => {
    const { api } = workspace(suggestAnswer);
    const view = await api.get<SuggestionView>(`/suggestions/${ANSWER_SUGGESTION}`);
    const read = (file: string) => readFileSync(resolve(REPO, 'apps/api/src/domains/suggestions', file), 'utf8');
    for (const words of ['is waiting for your answer', "en: 'Answer'", 'sorry for the wait. [Your answer in a line or two]']) expect(read('checks/lead-unanswered.ts')).toContain(words);
    for (const words of ['Copy and record as sent', 'Your message', 'Recorded as sent.']) expect(read('sales.ts')).toContain(words);
    const run = { action: 'answer', rev: view.actions[0]!.rev };
    await expect(api.post(`/suggestions/${ANSWER_SUGGESTION}/accept`, run)).rejects.toMatchObject({ status: 400 });
  });

  it('answers with the API\'s view, words and refusals', async () => {
    const { w, api } = workspace(suggestDealProject);
    const { state } = w;
    const src = apiSource('apps/api/src/domains/suggestions/service.ts', 'function toView(');
    const view = await api.get<SuggestionView>(`/suggestions/${DEAL_SUGGESTION}`);
    for (const key of Object.keys(view)) expect(src, key).toMatch(new RegExp(`\\b${key}\\b`));
    const run = { action: 'create_project', rev: view.actions.find((a) => a.id === 'create_project')!.rev };
    // The words are the check's own.
    const check = readFileSync(resolve(REPO, 'apps/api/src/domains/suggestions/checks/deal-won-no-project.ts'), 'utf8');
    for (const words of ['Deal won, no project yet: ', 'Set up the project', 'Create an empty one', 'Project name', 'Key, 2 to 5 Latin letters']) expect(check).toContain(words);

    await expect(api.post(`/suggestions/${DEAL_SUGGESTION}/accept`, { ...run, edits: { client: 'x' } })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('What can: name, key') });
    await expect(api.post(`/suggestions/${DEAL_SUGGESTION}/accept`, { ...run, rev: 'old' })).rejects.toMatchObject({ status: 409 });
    await expect(api.post(`/suggestions/${DEAL_SUGGESTION}/accept`, {})).rejects.toMatchObject({ status: 400 });
    const done = await api.post<SuggestionView>(`/suggestions/${DEAL_SUGGESTION}/accept`, { ...run, edits: { name: 'Shop' } });
    expect(done).toMatchObject({ status: 'accepted', outcome: { state: 'done', text: 'Project NORTH created.' } });
    expect(state.deals[0]!.projectId).toBe(state.projects.at(-1)!.id);
    await expect(api.post(`/suggestions/${DEAL_SUGGESTION}/accept`, run)).rejects.toMatchObject({ status: 422 });
    await expect(api.post('/projects', { key: 'AGAIN', dealId: WON_DEAL, projectTypeId: fid(150) })).rejects.toMatchObject({ status: 422, message: 'This deal already has a project' });
  });
});

describe('a task named by its ref, wherever the API takes one (task-ref.ts, ORD-51)', () => {
  /** The routes' source, from `marker` to the next route. */
  function routeSource(file: string, marker: string): string {
    const text = readFileSync(resolve(REPO, file), 'utf8');
    const at = text.indexOf(marker);
    if (at < 0) throw new Error(`${marker} not found in ${file}`);
    const end = text.indexOf('\n  app.', at + marker.length);
    return text.slice(at, end < 0 ? undefined : end);
  }

  it('resolves the ref the way the API does: on every task route the fixture serves, and on the source the fixture mirrors', () => {
    for (const marker of ["app.get('/tasks/:id',", "app.patch('/tasks/:id',", "app.get('/tasks/:id/comments',", "app.post('/tasks/:id/comments',"]) {
      expect(routeSource('apps/api/src/domains/projects/tasks.routes.ts', marker), marker).toMatch(/await taskId\(c\)/);
    }
    expect(routeSource('apps/api/src/domains/projects/tasks.routes.ts', "app.get('/tasks',"))
      .toContain("const parentId = c.req.query('parentId') ? await resolveTaskId(actor, c.req.query('parentId')!) : undefined;");
    expect(apiSource('apps/api/src/domains/time/service.ts', 'export async function createEntry'))
      .toContain('taskId: await resolveTaskId(actor, actorInput.taskId)');
    const ref = apiSource('apps/api/src/domains/projects/task-ref.ts', 'export async function loadVisibleTask');
    expect(ref).toContain("sql`upper(${projects.key}) = ${ref[1]!.toUpperCase()}`");
    expect(ref).toContain("if (e instanceof ApiException && e.code === 'not_found') throw err.notFound('Task not found');");
    expect(readFileSync(resolve(REPO, 'apps/api/src/domains/projects/task-ref.ts'), 'utf8'))
      .toContain('const TASK_REF = /^([A-Za-z][A-Za-z0-9]*)-(\\d{1,9})$/;');
  });

  it('reads, edits, lists and comments on a task by its ref, the key in any case, and keeps the id', async () => {
    const { w, api } = workspace();
    expect(await api.get(`/tasks/WEB-7`)).toMatchObject({ id: TASKS.web7, ref: 'WEB-7' });
    expect(await api.get(`/tasks/web-7?include=comments`)).toMatchObject({ id: TASKS.web7, comments: [] });
    expect(await api.patch('/tasks/Web-7', { title: 'Pricing page, second pass' })).toMatchObject({ id: TASKS.web7, version: 2 });
    await api.post('/tasks/WEB-7/comments', { body: { type: 'doc', content: [] }, mentions: [] });
    expect(w.state.comments).toMatchObject([{ taskId: TASKS.web7 }]);
    expect((await api.get<{ data: object[] }>('/tasks/WEB-7/comments')).data).toHaveLength(1);
    // An id is passed through as it is: only a ref is looked up.
    expect(await api.get(`/tasks/${TASKS.web7}`)).toMatchObject({ id: TASKS.web7 });
    // The parent filter compares ids, so a ref is read as its task's id first.
    w.state.tasks.find((t) => t.id === TASKS.web8)!.parentId = TASKS.web7;
    expect((await api.get<{ data: Array<{ ref: string }> }>('/tasks?parentId=WEB-7')).data.map((t) => t.ref)).toEqual(['WEB-8']);
    expect(w.unserved).toEqual([]);
  });

  it('logs time on a task by its ref, and stores the id', async () => {
    const { w, api } = workspace();
    const res = await api.post('/time/entries', { taskId: 'WEB-7', durationSeconds: 7200, startedAt: '2026-11-28T09:00:00Z', note: '' });
    expect(keys(res)).toEqual(['id']);
    expect(w.calls.at(-1)!.status).toBe(201);
    expect(w.state.timeEntries).toMatchObject([{ taskId: TASKS.web7, projectId: PROJECTS.web, durationSeconds: 7200 }]);
  });

  it('answers a ref to a task out of reach exactly like one that does not exist, and writes nothing', async () => {
    const { w, api } = workspace();
    const notFound = { status: 404, code: 'not_found', message: 'Task not found' };
    for (const ref of ['LEGAL-1', 'WEB-99', 'NOPE-1']) {
      await expect(api.get(`/tasks/${ref}`), ref).rejects.toMatchObject(notFound);
      await expect(api.patch(`/tasks/${ref}`, { title: 'x' }), ref).rejects.toMatchObject(notFound);
      await expect(api.get(`/tasks/${ref}/comments`), ref).rejects.toMatchObject(notFound);
      await expect(api.post(`/tasks/${ref}/comments`, { body: { type: 'doc', content: [] } }), ref).rejects.toMatchObject(notFound);
      await expect(api.post('/time/entries', { taskId: ref, durationSeconds: 60, startedAt: '2026-11-28T09:00:00Z' }), ref).rejects.toMatchObject(notFound);
      await expect(api.get(`/tasks?parentId=${ref}`), ref).rejects.toMatchObject(notFound);
    }
    expect(w.writes).toEqual([]);
    expect(w.unserved).toEqual([]);
    expect(w.state.timeEntries).toEqual([]);
  });

  it('answers get_task and log_time by ref through the catalog, as ordi does', async () => {
    const t = await runSample({
      model: scriptedModel([
        { calls: [{ name: 'get_task', input: { taskId: 'WEB-7' } }] },
        { calls: [{ name: 'log_time', input: { taskId: 'WEB-7', durationSeconds: 7200, note: 'Helped Marko with the pricing page layout' } }] },
        { text: 'Logged.' },
      ]),
      system: '', prompt: '', state: seedWorkspace(),
    });
    expect(t.calls.map((c) => [c.name, c.isError])).toEqual([['get_task', false], ['log_time', false]]);
    expect(JSON.parse(t.calls[0]!.result)).toMatchObject({ id: TASKS.web7, ref: 'WEB-7', title: 'Pricing page layout' });
    expect(t.unserved).toEqual([]);
    expect(t.writes.map((c) => [c.method, c.path, c.status])).toEqual([['POST', '/time/entries', 201]]);
    expect(t.finalState.timeEntries).toMatchObject([{ taskId: TASKS.web7, durationSeconds: 7200, note: 'Helped Marko with the pricing page layout' }]);
  });

  it('answers get_task and log_time on a ref out of reach or unknown with the not-found the API gives', async () => {
    for (const ref of ['LEGAL-1', 'WEB-99']) {
      const t = await runSample({
        model: scriptedModel([
          { calls: [{ name: 'get_task', input: { taskId: ref } }, { name: 'log_time', input: { taskId: ref, durationSeconds: 7200 } }] },
          { text: 'Not found.' },
        ]),
        system: '', prompt: '', state: seedWorkspace(),
      });
      expect(t.calls.map((c) => [c.name, c.isError, c.result]), ref).toEqual([
        ['get_task', true, expect.stringMatching(/^\[not_found\] Task not found\./)],
        ['log_time', true, expect.stringMatching(/^\[not_found\] Task not found\./)],
      ]);
      expect(t.unserved).toEqual([]);
      expect(t.writes).toEqual([]);
      expect(t.finalState.timeEntries).toEqual([]);
      expect(t.calls.map((c) => c.result).join('\n')).not.toContain('Review the supplier contract');
    }
  });
});

describe('the task list filters the way the API does', () => {
  /** list_tasks through the real catalog: MCP resolves names to ids, the fake filters by them. */
  async function listTasks(args: Record<string, unknown>): Promise<{ refs: string[]; hasMore: boolean; nextCursor?: string | null; error?: string }> {
    const t = await runSample({
      model: scriptedModel([{ calls: [{ name: 'list_tasks', input: args }] }, { text: 'Done.' }]),
      system: '', prompt: '', state: seedWorkspace(),
    });
    expect(t.unserved).toEqual([]);
    const call = t.calls[0]!;
    if (call.isError) return { refs: [], hasMore: false, error: call.result };
    const out = JSON.parse(call.result) as { data: Array<{ ref: string }>; nextCursor: string | null };
    // list_tasks says there is more by handing back a cursor for it.
    return { refs: out.data.map((x) => x.ref), hasMore: out.nextCursor != null, nextCursor: out.nextCursor };
  }

  it('filters by status name, id or category', async () => {
    expect((await listTasks({ project: 'WEB', status: 'In review' })).refs).toEqual(['WEB-8']);
    expect((await listTasks({ project: 'WEB', status: fid(207) })).refs).toEqual(['WEB-7']);
    // A category resolves to the project's first status of it, "In progress".
    expect((await listTasks({ project: 'WEB', status: 'in_progress' })).refs).toEqual(['WEB-7']);
    expect((await listTasks({ project: 'CONTENT', status: 'Done' })).refs).toEqual([]);
  });

  it('filters by a due-date window, leaving undated tasks out', async () => {
    expect((await listTasks({ project: 'CONTENT', dueFrom: '2026-12-01', dueTo: '2026-12-03' })).refs).toEqual(['CONTENT-2']);
    expect((await listTasks({ dueTo: '2026-11-30' })).refs).toEqual(['WEB-8', 'CONTENT-1']);
  });

  it('filters by labels (all of them), title text and custom fields', async () => {
    expect((await listTasks({ project: 'WEB', labels: ['urgent'] })).refs).toEqual(['WEB-8']);
    expect((await listTasks({ project: 'CONTENT', labels: ['client', 'urgent'] })).refs).toEqual([]);
    expect((await listTasks({ q: 'NEWSLETTER' })).refs).toEqual(['CONTENT-1']);
    expect((await listTasks({ project: 'CONTENT', customFields: { platform: 'linkedin' } })).refs).toEqual(['CONTENT-2']);
  });

  it('keeps to the project, never reaches a hidden one, and pages', async () => {
    expect((await listTasks({ project: 'WEB' })).refs).toEqual(['WEB-8', 'WEB-7']);
    expect((await listTasks({})).refs).not.toContain('LEGAL-1');
    expect((await listTasks({ project: 'LEGAL' })).error).toMatch(/not found/);
    expect(await listTasks({ project: 'CONTENT', limit: 2 })).toMatchObject({ hasMore: true });
  });
});

describe('the content plan, as domains/content serves it (plan 2026-11-30-001, U4)', () => {
  const ITEM = fid(700);
  const content = () => workspace((st) => {
    seedContent(st);
    addPublication(st, {
      id: ITEM, brandId: CONTENT.lumen, accountId: CONTENT.lumenX, type: 'post', publishAt: '2026-11-29T10:00:00.000Z',
      rubricId: CONTENT.cases, parts: ['Approved — text'], approvedBy: USERS.iryna, externalKey: 'k-approved',
    });
  });
  const CARD_ONLY = ['snapshot', 'snapshotHash', 'approvedBy', 'approvedAt', 'assets', 'siblings', 'delivery', 'warnings', 'textBy'] as const;
  type ItemKey = keyof ContentItemView;

  it('serves a brand with its accounts, rubrics and card, by BrandView', async () => {
    const { api } = content();
    const { data } = await api.get<{ data: Record<string, any>[] }>('/content/brands');
    expect(data.map((b) => b.name)).toEqual(['Lumen Studio', 'Hotel Aurora']);
    const b = data[0]!;
    expectTypeOf<keyof BrandView>().toEqualTypeOf<'id' | 'project' | 'name' | 'color' | 'position' | 'version' | 'accounts' | 'rubrics' | 'card' | 'access' | 'updatedAt'>();
    expect(keys(b)).toEqual(['access', 'accounts', 'card', 'color', 'id', 'name', 'position', 'project', 'rubrics', 'updatedAt', 'version']);
    expectTypeOf<keyof AccountView>().toEqualTypeOf<'id' | 'brandId' | 'network' | 'handle' | 'url' | 'kind' | 'position' | 'archived' | 'channel'>();
    expect(keys(b.accounts[0])).toEqual(['archived', 'brandId', 'channel', 'handle', 'id', 'kind', 'network', 'position', 'url']);
    expectTypeOf<keyof RubricView>().toEqualTypeOf<'id' | 'brandId' | 'name' | 'targetShare' | 'color' | 'position' | 'archived'>();
    expect(keys(b.rubrics[0])).toEqual(['archived', 'brandId', 'color', 'id', 'name', 'position', 'targetShare']);
    expectTypeOf<keyof BrandCard>().toEqualTypeOf<'language' | 'positioning' | 'audience' | 'tone' | 'bannedTopics' | 'bannedWords' | 'bannedSymbols' | 'neverMention' | 'numberRules' | 'facts'>();
    expect(keys(b.card)).toEqual(['audience', 'bannedSymbols', 'bannedTopics', 'bannedWords', 'facts', 'language', 'neverMention', 'numberRules', 'positioning', 'tone']);
    expect(keys(await api.get(`/content/brands/${CONTENT.lumen}`))).toEqual(keys(b));
  });

  it('serves a publication\'s card and list rows by ContentItemView, the card-only keys on the card alone', async () => {
    const { api } = content();
    const card = await api.get<Record<string, any>>(`/content/items/${ITEM}`);
    expectTypeOf<ItemKey>().toEqualTypeOf<
      'id' | 'brand' | 'account' | 'type' | 'status' | 'pausedFrom' | 'returned' | 'publishAt' | 'timezone' | 'topic' | 'mediaNote' | 'blocker'
      | 'sources' | 'targetUrl' | 'publishedUrl' | 'publishedAt' | 'assignee' | 'rubric' | 'ideaId' | 'siblingOf' | 'externalKey' | 'customFields'
      | 'parts' | 'createdBy' | 'createdAt' | 'updatedAt' | 'version' | 'snapshot' | 'snapshotHash' | 'approvedBy' | 'approvedAt' | 'assets' | 'siblings' | 'delivery' | 'warnings' | 'textBy' | 'access'
    >();
    const all: ItemKey[] = ['id', 'brand', 'account', 'type', 'status', 'pausedFrom', 'returned', 'publishAt', 'timezone', 'topic', 'mediaNote', 'blocker',
      'sources', 'targetUrl', 'publishedUrl', 'publishedAt', 'assignee', 'rubric', 'ideaId', 'siblingOf', 'externalKey', 'customFields',
      'parts', 'createdBy', 'createdAt', 'updatedAt', 'version', 'snapshot', 'snapshotHash', 'approvedBy', 'approvedAt', 'assets', 'siblings', 'delivery', 'warnings', 'textBy', 'access'];
    expect(keys(card)).toEqual([...all].sort());
    const { data } = await api.get<{ data: Record<string, any>[] }>('/content/items?undated=1');
    expect(keys(data[0])).toEqual(all.filter((k) => !(CARD_ONLY as readonly string[]).includes(k)).sort());
    // What the card holds is the API's: the snapshot's own keys, the text-check warnings and access.
    expect(keys(card.snapshot)).toEqual(['accountHandle', 'accountId', 'assets', 'networkId', 'parts', 'publishAt', 'targetUrl', 'type']);
    expect(card.warnings).toEqual([expect.objectContaining({ kind: 'banned_symbol', part: 0, text: '—' })]);
    expect(keys(card.access)).toEqual(['admin', 'delete', 'edit', 'review']);
    expect(card.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('serves a publication\'s pinned media and the library by the media views (U6), the snapshot pinning them in order', async () => {
    const { api } = workspace((st) => {
      seedContent(st);
      seedLumenMedia(st);
      addPublication(st, {
        id: ITEM, brandId: CONTENT.lumen, accountId: CONTENT.lumenX, type: 'post', publishAt: '2026-11-29T10:00:00.000Z',
        rubricId: CONTENT.cases, parts: ['With media'], assets: [MEDIA.coverV1, MEDIA.chartV1], approvedBy: USERS.iryna,
      });
    });
    const card = await api.get<Record<string, any>>(`/content/items/${ITEM}`);
    expect(card.snapshot.assets).toEqual([MEDIA.coverV1, MEDIA.chartV1]);
    expectTypeOf<keyof ContentItemAssetView>().toEqualTypeOf<
      'assetVersionId' | 'position' | 'assetId' | 'title' | 'type' | 'versionNo' | 'file' | 'assetStatus' | 'latestVersionNo' | 'latestVersionId' | 'rejectedReason' | 'assetDeleted'
    >();
    expect(keys(card.assets[0])).toEqual(['assetDeleted', 'assetId', 'assetStatus', 'assetVersionId', 'file', 'latestVersionId', 'latestVersionNo', 'position', 'rejectedReason', 'title', 'type', 'versionNo']);
    expect(card.assets.map((m: Record<string, any>) => [m.assetVersionId, m.position, m.versionNo, m.latestVersionNo])).toEqual([[MEDIA.coverV1, 0, 1, 2], [MEDIA.chartV1, 1, 1, 1]]);
    expectTypeOf<keyof ContentAssetFile>().toEqualTypeOf<'id' | 'filename' | 'mime' | 'size' | 'src'>();
    expect(keys(card.assets[0].file)).toEqual(['filename', 'id', 'mime', 'size', 'src']);
    expect(card.assets[0].file.src).toMatch(/^\/api\/v1\/files\/[^/]+\/\d+\.[0-9a-f]{32}$/);

    const { data } = await api.get<{ data: Record<string, any>[] }>(`/content/assets?brandId=${CONTENT.lumen}&tags=seaside`);
    expect(data.map((a) => a.id).sort()).toEqual([MEDIA.chart, MEDIA.cover].sort());
    expectTypeOf<keyof ContentAssetView>().toEqualTypeOf<
      'id' | 'brand' | 'title' | 'type' | 'networks' | 'sizePreset' | 'width' | 'height' | 'tags' | 'status' | 'usedAt' | 'description'
      | 'createdBy' | 'createdAt' | 'updatedAt' | 'version' | 'latest' | 'versionCount' | 'versions' | 'usedIn' | 'access'
    >();
    const listed = ['access', 'brand', 'createdAt', 'createdBy', 'description', 'height', 'id', 'latest', 'networks', 'sizePreset', 'status', 'tags', 'title', 'type', 'updatedAt', 'usedAt', 'version', 'versionCount', 'width'];
    expect(keys(data[0])).toEqual(listed);
    expectTypeOf<keyof ContentAssetVersionView>().toEqualTypeOf<'id' | 'versionNo' | 'comment' | 'rejectedReason' | 'rejectedAt' | 'rejectedBy' | 'createdBy' | 'createdAt' | 'file'>();
    expect(keys(data[0]!.latest)).toEqual(['comment', 'createdAt', 'createdBy', 'file', 'id', 'rejectedAt', 'rejectedBy', 'rejectedReason', 'versionNo']);
    const cover = await api.get<Record<string, any>>(`/content/assets/${MEDIA.cover}`);
    expect(keys(cover)).toEqual([...listed, 'usedIn', 'versions'].sort());
    expect(cover.latest.id).toBe(MEDIA.coverV2);
    expect(cover.usedIn).toEqual([expect.objectContaining({ itemId: ITEM, assetVersionId: MEDIA.coverV1, versionNo: 1 })]);
  });

  it('answers an upsert by ContentUpsertResult, and refuses what the API refuses', async () => {
    const { api, w } = content();
    expectTypeOf<keyof ContentUpsertResult>().toEqualTypeOf<'action' | 'itemId' | 'changed' | 'version' | 'item'>();
    const made = await api.post<Record<string, any>>('/content/items/upsert', { accountId: CONTENT.lumenX, externalKey: 'k1', parts: [{ body: 'one' }] });
    expect(keys(made)).toEqual(['action', 'changed', 'item', 'itemId']);
    expect(w.calls.at(-1)!.status).toBe(201);
    expect((await api.post<Record<string, any>>('/content/items/upsert', { accountId: CONTENT.lumenX, externalKey: 'k1', parts: [{ body: 'one' }] })).action).toBe('unchanged');
    // An unchanged dry run answers with the card and the version; a version that moved since is refused.
    const dry = await api.post<Record<string, any>>('/content/items/upsert', { accountId: CONTENT.lumenX, externalKey: 'k1', parts: [{ body: 'one' }], dryRun: true });
    expect(dry).toMatchObject({ action: 'unchanged', version: made.item.version, item: { id: made.itemId } });
    await expect(api.post('/content/items/upsert', { accountId: CONTENT.lumenX, externalKey: 'k1', parts: [{ body: 'two' }], force: true, expectVersion: made.item.version + 1 }))
      .rejects.toMatchObject({ status: 409, message: 'The record was modified by someone else' });
    // A person's edit since: refused without force.
    const row = w.state.contentItems.find((i) => i.externalKey === 'k1')!;
    row.parts = ['edited in ordi'];
    await expect(api.post('/content/items/upsert', { accountId: CONTENT.lumenX, externalKey: 'k1', parts: [{ body: 'two' }] }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/changed in ordi since it was last written by upsert/) });
    // An approved one: refused without force, whoever wrote it.
    w.state.contentItems.find((i) => i.id === ITEM)!.upsertFingerprint = null;
    await expect(api.post('/content/items/upsert', { accountId: CONTENT.lumenX, externalKey: 'k-approved', parts: [{ body: 'x' }] }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/was not written by upsert/) });
    // The messages are the API's own.
    const src = readFileSync(resolve(REPO, 'apps/api/src/domains/content/items.ts'), 'utf8');
    expect(src).toContain('was changed in ordi since it was last written by upsert');
    expect(src).toContain('was not written by upsert');
  });

  it('refuses a stale hash with 409, and approves from a token with the snapshot and hash, as the routes do', async () => {
    const { api } = content();
    await expect(api.post(`/content/items/${ITEM}/published`, { url: 'https://x.com/a/status/1', snapshotHash: 'b'.repeat(64) }))
      .rejects.toMatchObject({ status: 409, message: expect.stringMatching(/changed since it was approved/) });
    // An approved one is not approved again; a fresh one in review is, against its version.
    await expect(api.post(`/content/items/${ITEM}/approve`, { version: 1 })).rejects.toMatchObject({ status: 422 });
    const draft = await api.post<Record<string, any>>('/content/items', { accountId: CONTENT.lumenX, rubricId: CONTENT.cases, publishAt: '2026-12-02T10:00:00.000Z', parts: [{ body: 'Ready' }] });
    const inReview = await api.post<Record<string, any>>(`/content/items/${draft.id}/submit`, { version: draft.version });
    await expect(api.post(`/content/items/${draft.id}/approve`, { version: draft.version })).rejects.toMatchObject({ status: 409 });
    const approved = await api.post<Record<string, any>>(`/content/items/${draft.id}/approve`, { version: inReview.version });
    expect(approved).toMatchObject({ status: 'approved', approvedBy: { id: USERS.olena }, snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const routes = readFileSync(resolve(REPO, 'apps/api/src/domains/content/routes.ts'), 'utf8');
    expect(routes).toContain("app.post('/content/items/:id/approve', async");
    expect(routes).not.toContain('requireReviewSession');
    const src = readFileSync(resolve(REPO, 'apps/api/src/domains/content/items.ts'), 'utf8');
    expect(src).toContain('This publication changed since it was approved');
    expect(src).toContain('Only a publication in review is approved');
  });

  it('sets a brand up as service.ts does: networks, a brand, its accounts and rubrics, by their views', async () => {
    const { api } = content();
    const nets = await api.get<{ data: Record<string, any>[] }>('/content/networks');
    expectTypeOf<keyof NetworkView>().toEqualTypeOf<'id' | 'kind' | 'name' | 'charLimit' | 'sizePresets' | 'position' | 'archived'>();
    expect(keys(nets.data[0])).toEqual(['archived', 'charLimit', 'id', 'kind', 'name', 'position', 'sizePresets']);
    const b = await api.post<Record<string, any>>('/content/brands', { projectId: PROJECTS.web, name: 'Northwind', bannedWords: ['cheap'] });
    expect(keys(b)).toEqual(['access', 'accounts', 'card', 'color', 'id', 'name', 'position', 'project', 'rubrics', 'updatedAt', 'version']);
    await expect(api.post('/content/brands', { projectId: PROJECTS.web, name: 'northwind' })).rejects.toMatchObject({ status: 422 });
    const a = await api.post<Record<string, any>>(`/content/brands/${b.id}/accounts`, { networkId: 'cnet_x', handle: '@northwind' });
    expect(keys(a)).toEqual(['archived', 'brandId', 'channel', 'handle', 'id', 'kind', 'network', 'position', 'url']);
    const r = await api.post<Record<string, any>>(`/content/brands/${b.id}/rubrics`, { name: 'Product', targetShare: 50 });
    expect(keys(r)).toEqual(['archived', 'brandId', 'color', 'id', 'name', 'position', 'targetShare']);
    expect((await api.patch<Record<string, any>>(`/content/rubrics/${r.id}`, { targetShare: 60 })).targetShare).toBe(60);
    expect((await api.patch<Record<string, any>>(`/content/accounts/${a.id}`, { archived: true })).archived).toBe(true);
    await expect(api.patch(`/content/brands/${b.id}`, { tone: 'x', version: 9 })).rejects.toMatchObject({ status: 409 });
    expect((await api.patch<Record<string, any>>(`/content/brands/${b.id}`, { tone: 'Warm', version: b.version })).card.tone).toBe('Warm');
    const src = readFileSync(resolve(REPO, 'apps/api/src/domains/content/service.ts'), 'utf8');
    expect(src).toContain('This project already has a brand named');
  });

  it('holds a submit to the API\'s preconditions, listing every problem', async () => {
    const { api } = content();
    const draft = await api.post<Record<string, any>>('/content/items', { accountId: CONTENT.lumenX, parts: [{ body: '' }] });
    await expect(api.post(`/content/items/${draft.id}/submit`, { version: draft.version })).rejects.toMatchObject({
      status: 422, details: { problems: ['it has no rubric', 'it has no publish time', 'it has no text'] },
    });
  });
});
