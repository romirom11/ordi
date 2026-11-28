/**
 * The fake workspace against the real API, without the reference scripts:
 * every route a case reaches answers with the keys the API's handler gives,
 * read either off the table it serves (packages/db) or off the handler's own
 * source, so a renamed field in the API fails here rather than in a paid run.
 * Then the behaviour a model leans on: the task list's filters, the finance
 * figures computed from the seeded invoices, and the status codes.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from '@ordi/db/schema';
import { describe, expect, it } from 'vitest';
import { runSample } from './harness';
import { scriptedModel } from './model';
import { FakeWorkspace, fid, PROJECTS, seedWorkspace, USERS, type WorkspaceState } from './workspace';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The columns `db.select().from(table)` returns. */
function columns(table: object): string[] {
  return Object.entries(table).filter(([, v]) => v && typeof v === 'object' && 'columnType' in v).map(([k]) => k).sort();
}

/**
 * The source of one declaration in the API: from `marker` to the next
 * top-level declaration. Keys a documented list names must appear in it, so
 * a rename in the API shows up here.
 */
function apiSource(file: string, marker: string): string {
  const text = readFileSync(resolve(REPO, file), 'utf8');
  const at = text.indexOf(marker);
  if (at < 0) throw new Error(`${marker} not found in ${file}`);
  const rest = text.slice(at + marker.length);
  const end = rest.search(/\n(export |function |async function |\/\*\*|\/\/ ─)/);
  return marker + (end < 0 ? rest : rest.slice(0, end));
}

function expectKeysInSource(keys: string[], file: string, marker: string): void {
  const src = apiSource(file, marker);
  const missing = keys.filter((k) => !new RegExp(`\\b${k}\\b`).test(src));
  expect(missing, `keys not found in ${file} ${marker}`).toEqual([]);
}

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
    expect(t.assignees.map(keys)).toEqual([['avatar', 'email', 'name', 'userId']]);
    expect(t.labels.map(keys)).toEqual([['color', 'id', 'name']]);
    expectKeysInSource(['ref', 'openQuestion'], 'apps/api/src/domains/projects/service.ts', 'export async function getTask');
  });

  it('serves the task list with the row, ref, join tables, blocked flag and waiting mark', async () => {
    const { api } = workspace();
    const res = await api.get<{ data: Record<string, any>[]; nextCursor: string | null }>(`/tasks?projectId=${PROJECTS.web}`);
    expect(keys(res)).toEqual(['data', 'nextCursor']);
    const extra = ['ref', 'assigneeIds', 'labelIds', 'blocked', 'waitingOnUserId'];
    expect(keys(res.data[0])).toEqual([...columns(db.tasks), ...extra].sort());
    expectKeysInSource(extra, 'apps/api/src/domains/projects/service.ts', 'export async function listTasks');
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
    expect(keys(projects.data[0])).toEqual([...columns(db.projects), 'health', 'healthAt'].sort());
    expectKeysInSource(['health', 'healthAt'], 'apps/api/src/domains/projects/service.ts', 'export async function listProjects');
    const one = await api.get<object>(`/projects/${PROJECTS.web}`);
    expect(keys(one)).toEqual([...columns(db.projects), 'labelIds', 'cyclesEnabled', 'intakeEnabled'].sort());
    expectKeysInSource(['labelIds', 'cyclesEnabled', 'intakeEnabled'], 'apps/api/src/domains/projects/service.ts', 'export async function getProject');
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
});

describe('computed responses, held to the handler that builds them', () => {
  it('my tasks: the five buckets with snake_case rows', async () => {
    const { api } = workspace();
    const res = await api.get<Record<string, Record<string, unknown>[]>>('/me/tasks');
    expect(keys(res)).toEqual(['created', 'later', 'overdue', 'today', 'week']);
    const row = ['id', 'title', 'due_date', 'priority', 'number', 'project_id', 'status_id', 'version', 'key', 'visibility', 'category', 'status_name', 'status_color', 'ref', 'waiting_on_user_id'];
    expect(keys(res.overdue![0])).toEqual([...row].sort());
    expect(keys(res.created![0])).toEqual([...row, 'has_assignee'].sort());
    expectKeysInSource(['overdue', 'today', 'week', 'later', 'created', ...row, 'has_assignee'], 'apps/api/src/domains/projects/service.ts', 'export async function myTasks');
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
    const top = ['asOf', 'period', 'receivables', 'invoicedPaid', 'overdue', 'expectedPayments', 'topDebtors', 'unbilledBillableHours'];
    expect(keys(d)).toEqual([...top].sort());
    expect(keys(d.receivables)).toEqual(['aging', 'total']);
    const overdueRow = ['id', 'number', 'companyId', 'companyName', 'currency', 'dueDate', 'outstanding'];
    expect(keys(d.overdue[0])).toEqual([...overdueRow].sort());
    expectKeysInSource([...top, 'total', 'aging', ...overdueRow], 'apps/api/src/domains/finance/service.ts', 'export async function financeDashboard');
    const agingRow = ['currency', 'bucket_0_30', 'bucket_31_60', 'bucket_61_90', 'bucket_90_plus', 'total'];
    expect(keys(d.receivables.aging[0])).toEqual([...agingRow].sort());
    expectKeysInSource(agingRow, 'packages/shared/src/calc/aging.ts', 'export interface AgingRow');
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

  it('time entry: 201 with the id and nothing else', async () => {
    const { w, api } = workspace();
    const res = await api.post('/time/entries', { taskId: TASKS.content1, durationSeconds: 5400, startedAt: '2026-11-27T09:00:00+02:00', note: '' });
    expect(keys(res)).toEqual(['id']);
    expect(w.calls.at(-1)!.status).toBe(201);
    expect(apiSource('apps/api/src/domains/time/routes.ts', "app.post('/time/entries'")).toContain('return c.json({ id }, 201);');
    // Validated as the route validates it: a fractional duration is a 400.
    await expect(api.post('/time/entries', { taskId: TASKS.content1, durationSeconds: 1.5, startedAt: '2026-11-27T09:00:00Z' })).rejects.toMatchObject({ status: 400, code: 'validation_error' });
  });

  it('project secrets: the SecretView keys, never a value', async () => {
    const { api } = workspace();
    const res = await api.get<{ data: Record<string, any>[] }>(`/projects/${PROJECTS.web}/secrets`);
    const view = ['id', 'projectId', 'name', 'description', 'environment', 'source', 'expiresAt', 'availableToAgents', 'fields', 'audience', 'lastRevealedAt', 'lastRevealedBy', 'createdBy', 'createdAt', 'updatedAt', 'version', 'access', 'provider'];
    expect(keys(res.data[0])).toEqual([...view].sort());
    expectKeysInSource(view, 'apps/api/src/domains/secrets/service.ts', 'export interface SecretView');
    expect(JSON.stringify(res)).not.toContain('sk_test_must_never_appear');
    // A project the caller has no role in lists nothing rather than answering 404.
    expect(await api.get(`/projects/${PROJECTS.hidden}/secrets`)).toEqual({ data: [] });
  });

  it('user lookup: no email, and agentKind', async () => {
    const { api } = workspace();
    const res = await api.get<{ data: object[] }>('/users/lookup');
    const item = ['id', 'name', 'avatar', 'isActive', 'actorType', 'agentKind'];
    expect(keys(res.data[0])).toEqual([...item].sort());
    expectKeysInSource(item, 'apps/api/src/domains/core/users.routes.ts', "app.get('/lookup'");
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
    expectKeysInSource(['agentsNotStarted'], 'apps/api/src/domains/projects/service.ts', 'export async function addComment');
    const q = await api.post(`/tasks/WEB-7/question`, { question: 'Which plan goes first?', addresseeId: USERS.marko });
    expect(keys(q)).toEqual(['addressee', 'id', 'ref', 'replaced', 'taskId']);
    expectKeysInSource(['ref', 'addressee', 'replaced'], 'apps/api/src/domains/projects/questions.ts', 'export async function askForInput');
    expect(w.calls.map((x) => x.status)).toEqual([201, 201]);
  });
});

describe('refusals the API gives', () => {
  it('takes only an id on /tasks/:id, and calls a task out of reach a missing project', async () => {
    const { api } = workspace();
    await expect(api.get('/tasks/WEB-8')).rejects.toMatchObject({ status: 404, message: 'Task not found' });
    await expect(api.get(`/tasks/${TASKS.legal1}`)).rejects.toMatchObject({ status: 404, message: 'Project not found' });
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

  it('records a route it does not serve, so the sample counts as invalid', async () => {
    const { w, api } = workspace();
    await expect(api.get('/deals')).rejects.toMatchObject({ status: 404 });
    expect(w.unserved).toEqual(['GET /deals']);
  });
});

describe('the task list filters the way the API does', () => {
  /** list_tasks through the real catalog: MCP resolves names to ids, the fake filters by them. */
  async function listTasks(args: Record<string, unknown>): Promise<{ refs: string[]; hasMore: boolean; error?: string }> {
    const t = await runSample({
      model: scriptedModel([{ calls: [{ name: 'list_tasks', input: args }] }, { text: 'Done.' }]),
      system: '', prompt: '', state: seedWorkspace(),
    });
    expect(t.unserved).toEqual([]);
    const call = t.calls[0]!;
    if (call.isError) return { refs: [], hasMore: false, error: call.result };
    const out = JSON.parse(call.result) as { data: Array<{ ref: string }>; hasMore: boolean };
    return { refs: out.data.map((x) => x.ref), hasMore: out.hasMore };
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
