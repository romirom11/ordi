/**
 * Project structure and task tools: what an agent needs to run a planning
 * board – a content calendar, a release plan – out of ordi without inventing
 * its own storage. Everything here is the existing model: projects, task
 * statuses, task types, labels, custom fields, the task's due date as the
 * calendar date, comments and external links.
 *
 * Three properties the plain REST wrappers did not have, and that a repeated
 * agent run needs:
 *
 * - names instead of ids. Statuses, types and labels can be passed the way
 *   they read in the UI ("Scheduled", "LinkedIn"); the tools resolve them
 *   against the project and refuse an unknown one by listing what exists.
 * - one task per key. `externalKey` is stored in a custom field, and
 *   `upsert_task` looks it up before writing, so re-running the same
 *   generation updates the post instead of filing a second one.
 * - hand edits survive. Every write carries the version it read (optimistic
 *   locking), and `upsert_task` additionally fingerprints the content it
 *   wrote: if the text, date, title or status changed in ordi since, it
 *   refuses rather than overwriting a person's edit with stale generated text.
 */
import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MAX_SUBTASK_DEPTH, TASK_PRIORITIES, TASK_STATUS_CATEGORIES, PROJECT_BUDGET_PERIODS, docToText, markdownToDoc, secretEnvVars, textToDoc } from '@ordi/shared';
import { OrdiApiError, type OrdiClient } from './client';
import { absolutizeImageSrcs, projectDescriptionText, relativizeImageSrcs, wrap } from './format';
import { proposeCall, type ConfirmPolicy } from './proposals';
import { apiPath, queryOf, raw } from './paths';
import { PROJECT_STATUSES } from '@ordi/shared';

type Row = Record<string, any>;

/** Custom field holding the caller's own identifier for a task (PRD §8.3 customFields). */
const DEFAULT_KEY_FIELD = 'external_key';
/** Custom field holding the fingerprint of the content as MCP last wrote it. */
const HASH_FIELD = 'mcp_content_hash';
/** One scan window when the key field has no definition to filter on. */
const SCAN_LIMIT = 500;

/** Comments get_task answers per page: the latest, then older ones by cursor. */
const COMMENT_PAGE = 20;

/**
 * Task responses keep `version` (the scrub drops it everywhere else): it is
 * what update_task sends back as expectedVersion, so withholding it would make
 * the safe write impossible to perform.
 */
const VERSIONED = { keep: ['version'] } as const;

const isId = (v: string): boolean => /^[0-9a-hjkmnp-tv-z]{26}$/i.test(v.trim());

const linkSchema = z.object({
  url: z.string().url(),
  title: z.string().optional().describe('Defaults to the host name'),
});

// ── Resolution: keys and names in, ids out ──

interface Project { id: string; key: string; name: string; status?: string }

/** A project by id or by key ("CONTENT"), with the reachable keys in the error. */
async function resolveProject(client: OrdiClient, ref: string): Promise<Project> {
  const wanted = ref.trim();
  if (isId(wanted)) return client.get<Project>(apiPath`/projects/${wanted}`);
  const res = await client.get<{ data: Project[] }>('/projects');
  const hit = res.data.find((p) => String(p.key ?? '').toUpperCase() === wanted.toUpperCase());
  if (!hit) {
    const keys = res.data.map((p) => p.key).filter(Boolean).join(', ');
    throw new Error(`Project "${ref}" not found, or this token cannot see it. Projects it can reach: ${keys || '(none)'}.`);
  }
  return hit;
}

/** The same, for callers that only need the id – an id passed as an id costs no request. */
export async function resolveProjectId(client: OrdiClient, ref: string): Promise<string> {
  const wanted = ref.trim();
  return isId(wanted) ? wanted : (await resolveProject(client, wanted)).id;
}

interface Vocab { statuses: Row[]; types: Row[]; labels: Row[] }

/** The project's writable vocabulary, loaded once per tool call. */
function vocabLoader(client: OrdiClient, projectId: string): () => Promise<Vocab> {
  let pending: Promise<Vocab> | null = null;
  return () => {
    pending ??= Promise.all([
      client.get<{ data: Row[] }>(apiPath`/projects/${projectId}/task-statuses`),
      client.get<{ data: Row[] }>(apiPath`/task-types?projectId=${projectId}`),
      client.get<{ data: Row[] }>('/labels?scope=task'),
    ]).then(([statuses, types, labels]) => ({ statuses: statuses.data, types: types.data, labels: labels.data }));
    return pending;
  };
}

function resolveStatus(vocab: Vocab, ref: string): string {
  const wanted = ref.trim().toLowerCase();
  const hit = vocab.statuses.find((s) => s.id === ref.trim())
    ?? vocab.statuses.find((s) => String(s.name).toLowerCase() === wanted)
    ?? vocab.statuses.find((s) => String(s.category).toLowerCase() === wanted);
  if (!hit) {
    const known = vocab.statuses.map((s) => `${s.name} (${s.category})`).join(', ');
    throw new Error(`Unknown status "${ref}". This project has: ${known || '(none)'} – see get_project_schema.`);
  }
  return hit.id;
}

function resolveType(vocab: Vocab, ref: string): string {
  const wanted = ref.trim().toLowerCase();
  const hit = vocab.types.find((t) => t.id === ref.trim())
    ?? vocab.types.find((t) => String(t.name).toLowerCase() === wanted);
  if (!hit) {
    const known = vocab.types.map((t) => t.name).join(', ');
    throw new Error(`Unknown task type "${ref}". Available: ${known || '(none)'} – see get_project_schema.`);
  }
  return hit.id;
}

function resolveLabels(vocab: Vocab, refs: string[]): string[] {
  const unknown: string[] = [];
  const ids = refs.map((ref) => {
    const wanted = ref.trim().toLowerCase();
    const hit = vocab.labels.find((l) => l.id === ref.trim())
      ?? vocab.labels.find((l) => String(l.name).toLowerCase() === wanted);
    if (!hit) unknown.push(ref);
    return hit?.id ?? '';
  }).filter(Boolean);
  if (unknown.length) {
    const known = vocab.labels.map((l) => l.name).join(', ');
    throw new Error(`Unknown task labels: ${unknown.join(', ')}. Labels are workspace-wide and are created in ordi, not here. Existing: ${known || '(none)'}.`);
  }
  return ids;
}

// ── Hierarchy and cycles: checked here, because the API stores them as given ──

/**
 * A parent the API would accept but the board could not show: a task from
 * another project, the task itself, or one of its own subtasks (which would
 * close a loop the API's depth check walks around instead of refusing).
 */
async function resolveParent(client: OrdiClient, projectId: string, ref: string, selfId?: string): Promise<string> {
  const wanted = ref.trim();
  if (selfId && wanted === selfId) throw new Error('A task cannot be its own parent.');
  let parent: Row;
  try {
    parent = await client.get<Row>(taskPath(wanted));
  } catch (e) {
    if (e instanceof OrdiApiError && e.status === 404) {
      throw new Error(`Parent task "${ref}" not found, or this token cannot see it. Pass the task id or ref from list_tasks or get_task.`);
    }
    throw e;
  }
  // Named by its ref, the task itself is only recognised by the id it reads back as.
  if (selfId && parent.id === selfId) throw new Error('A task cannot be its own parent.');
  if (parent.projectId !== projectId) {
    throw new Error(`Parent task ${parent.ref ?? parent.id} is in another project; a subtask lives in its parent's project.`);
  }
  if (selfId) {
    let ancestor: string | null = parent.parentId ?? null;
    for (let hops = 0; ancestor && hops < MAX_SUBTASK_DEPTH; hops++) {
      if (ancestor === selfId) throw new Error(`Task ${parent.ref ?? parent.id} is a subtask of this task, so it cannot be its parent.`);
      ancestor = (await client.get<Row>(apiPath`/tasks/${ancestor}`)).parentId ?? null;
    }
  }
  return parent.id;
}

async function resolveCycle(client: OrdiClient, projectId: string, ref: string): Promise<string> {
  const wanted = ref.trim();
  const cycles = (await client.get<{ data: Row[] }>(apiPath`/projects/${projectId}/cycles`)).data;
  const hit = cycles.find((c) => c.id === wanted)
    ?? cycles.find((c) => String(c.name).toLowerCase() === wanted.toLowerCase());
  if (!hit) {
    const known = cycles.map((c) => `${c.name} (${c.status})`).join(', ');
    throw new Error(`Unknown cycle "${ref}". This project has: ${known || '(none)'} – see get_project_schema.`);
  }
  return hit.id;
}

async function resolveMilestone(client: OrdiClient, projectId: string, ref: string): Promise<string> {
  const wanted = ref.trim();
  const milestones = (await client.get<{ data: Row[] }>(apiPath`/projects/${projectId}/milestones`)).data;
  const hit = milestones.find((m) => m.id === wanted)
    ?? milestones.find((m) => String(m.name).toLowerCase() === wanted.toLowerCase());
  if (!hit) {
    const known = milestones.map((m) => String(m.name)).join(', ');
    throw new Error(`Unknown milestone "${ref}". This project has: ${known || '(none)'} – see get_project_schema, or create one with create_milestone.`);
  }
  return hit.id;
}

// ── Shapes ──

function nameOf(rows: Row[], id: unknown): string | null {
  return rows.find((r) => r.id === id)?.name ?? null;
}

/** The row shape every task-writing tool answers with. */
function compact(task: Row, vocab: Vocab | null, labelIds?: string[]) {
  const ids = labelIds ?? (task.labelIds as string[] | undefined) ?? [];
  return {
    id: task.id,
    ref: task.ref ?? null,
    projectId: task.projectId,
    title: task.title,
    statusId: task.statusId,
    status: vocab ? nameOf(vocab.statuses, task.statusId) : undefined,
    typeId: task.typeId ?? null,
    type: vocab && task.typeId ? nameOf(vocab.types, task.typeId) : undefined,
    parentId: task.parentId ?? null,
    cycleId: task.cycleId ?? null,
    milestoneId: task.milestoneId ?? null,
    reporterId: task.reporterId ?? null,
    priority: task.priority,
    dueDate: task.dueDate ?? null,
    startDate: task.startDate ?? null,
    labelIds: ids,
    labels: vocab ? ids.map((id) => nameOf(vocab.labels, id) ?? id) : undefined,
    customFields: task.customFields ?? {},
    updatedAt: task.updatedAt,
    version: task.version,
  };
}

const normalizeText = (value: string): string => docToText(textToDoc(value));

/**
 * The four fields a person edits by hand – title, body, date, status – hashed
 * together. Written with every upsert and compared on the next one: equal means
 * the card still says what MCP put there, different means somebody changed it.
 */
function fingerprint(parts: { title?: unknown; text?: unknown; dueDate?: unknown; statusId?: unknown }): string {
  // An embedded file's link is signed afresh with every read (it expires
  // within the hour): the file it names is what counts, not the token.
  const flat = [parts.title, parts.text, parts.dueDate, parts.statusId]
    .map((p) => (p == null ? '' : String(p).replace(/(\/api\/v1\/files\/[0-9A-Za-z_-]+)\/[0-9]*\.?[0-9a-f]{32}/g, '$1')))
    .join('\u0000');
  return createHash('sha256').update(flat).digest('hex').slice(0, 16);
}

/** The fingerprint of a task as it currently stands in ordi. */
function taskFingerprint(task: Row): string {
  return fingerprint({
    title: task.title,
    text: task.description ? docToText(task.description) : '',
    dueDate: task.dueDate,
    statusId: task.statusId,
  });
}

// ── Links ──

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'Link'; }
}

const sameUrl = (a: string, b: string): boolean => {
  const norm = (u: string) => String(u).trim().replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b);
};

/**
 * Append links, skipping the ones the task already carries. Re-running an
 * import that lists the same three sources must not leave nine rows on the
 * card, and the API deliberately has no unique index there (a link may
 * legitimately be added twice by two people).
 */
async function appendLinks(
  client: OrdiClient,
  taskId: string,
  links: { url: string; title?: string }[],
  existing: Row[],
): Promise<{ url: string; title: string; added: boolean }[]> {
  const known = [...existing];
  const out: { url: string; title: string; added: boolean }[] = [];
  for (const link of links) {
    const dupe = known.find((e) => sameUrl(e.url, link.url));
    if (dupe) { out.push({ url: dupe.url, title: dupe.title, added: false }); continue; }
    const title = link.title?.trim() || hostOf(link.url);
    await client.post(apiPath`/tasks/${taskId}/links`, { url: link.url, title });
    known.push({ url: link.url, title });
    out.push({ url: link.url, title, added: true });
  }
  return out;
}

async function loadLinks(client: OrdiClient, taskId: string): Promise<Row[]> {
  const task = await client.get<Row>(apiPath`/tasks/${taskId}?include=links`);
  return (task.links as Row[] | undefined) ?? [];
}

/**
 * The card as ordi actually holds it after a write. A create/update response
 * carries the columns but not the joins, and a tool that answered with the
 * labels it *sent* would report a set the server may have stored differently.
 */
async function readBack(client: OrdiClient, taskId: string, vocab: () => Promise<Vocab>) {
  const task = await client.get<Row>(apiPath`/tasks/${taskId}?include=labels`);
  const labels = (task.labels as Row[] | undefined) ?? [];
  return compact(task, await vocab(), labels.map((l) => l.id));
}

// ── Lookup by the caller's own key ──

async function findByKey(
  client: OrdiClient,
  projectId: string,
  keyField: string,
  key: string,
): Promise<Row | null> {
  const match = (rows: Row[]) => rows.find((t) => String(t.customFields?.[keyField] ?? '') === key) ?? null;
  const cf = JSON.stringify([{ field_key: keyField, op: 'eq', value: key }]);
  try {
    const res = await client.get<{ data: Row[] }>(apiPath`/tasks?projectId=${projectId}&limit=200&cf=${cf}`);
    return match(res.data);
  } catch (e) {
    // No definition for the key field means the API cannot filter on it (the
    // value is still stored – customFields is a free blob). Scan one window
    // instead, and say so rather than reporting a false "not found" when the
    // project is larger than the window.
    if (!(e instanceof OrdiApiError) || e.code !== 'validation_error') throw e;
    const res = await client.get<{ data: Row[]; nextCursor: string | null }>(apiPath`/tasks?projectId=${projectId}&limit=${SCAN_LIMIT}`);
    const hit = match(res.data);
    if (!hit && res.nextCursor) {
      throw new Error(`Cannot tell whether ${keyField}="${key}" already exists: the project holds more than ${SCAN_LIMIT} tasks and "${keyField}" is not a defined custom field, so the API cannot filter on it. Define it once with create_custom_field { entityType: "tasks", key: "${keyField}", type: "text" } and call again.`);
    }
    return hit;
  }
}

// ── Write bodies ──

interface WriteArgs {
  title?: string;
  text?: string;
  status?: string;
  type?: string;
  priority?: string;
  dueDate?: string | null;
  startDate?: string | null;
  labels?: string[];
  assigneeIds?: string[];
  reporterId?: string | null;
  customFields?: Record<string, unknown>;
  parentId?: string | null;
  cycle?: string | null;
  milestone?: string | null;
}

/** A task tool's task: its id or its ref, as the API takes either. */
export const taskIdArg = () => z.string().describe('Task id, or its ref such as ORD-12');

/** A task id or ref as a path segment. */
export const taskPath = (idOrRef: string) => `/tasks/${encodeURIComponent(idOrRef.trim())}`;

/** Where a write lands: the project names resolve in, and the task itself once it exists. */
interface WriteTarget { client: OrdiClient; projectId: string; taskId?: string }

/** Shared translation of the friendly write arguments into an API body. */
async function writeBody(args: WriteArgs, vocab: () => Promise<Vocab>, target: WriteTarget): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {};
  if (args.title !== undefined) body.title = args.title;
  if (args.text !== undefined) body.description = textToDoc(args.text);
  if (args.priority !== undefined) body.priority = args.priority;
  if (args.dueDate !== undefined) body.dueDate = args.dueDate;
  if (args.startDate !== undefined) body.startDate = args.startDate;
  if (args.customFields !== undefined) body.customFields = args.customFields;
  if (args.assigneeIds !== undefined) body.assigneeIds = args.assigneeIds;
  if (args.reporterId !== undefined) body.reporterId = args.reporterId;
  if (args.status !== undefined) body.statusId = resolveStatus(await vocab(), args.status);
  if (args.type !== undefined) body.typeId = resolveType(await vocab(), args.type);
  if (args.labels !== undefined) body.labelIds = resolveLabels(await vocab(), args.labels);
  if (args.parentId !== undefined) {
    body.parentId = args.parentId === null ? null : await resolveParent(target.client, target.projectId, args.parentId, target.taskId);
  }
  if (args.cycle !== undefined) {
    body.cycleId = args.cycle === null ? null : await resolveCycle(target.client, target.projectId, args.cycle);
  }
  if (args.milestone !== undefined) {
    body.milestoneId = args.milestone === null ? null : await resolveMilestone(target.client, target.projectId, args.milestone);
  }
  return body;
}

const writeSchema = {
  text: z.string().optional().describe(
    'Full body as plain text; blank line = new paragraph, single newline = hard break. Replaces the whole body. '
    + 'An `![alt](url)` line on its own is an embedded image block (one per line, not inline). '
    + 'To embed new images at arbitrary positions among paragraphs, upload each image first with upload_attachment {filename, data} → {src/url}, then interleave the returned `![alt](url)` lines exactly where you want them inside text (e.g. "Intro\\n\\n![a](SRC1)\\n\\nBetween\\n\\n![b](SRC2)\\n\\nOutro"). '
    + 'Lines read from get_task already contain the fetchable image urls – keep those lines when rewriting or the image is removed.'),
  status: z.string().optional().describe('Status id, name ("Scheduled") or category (backlog|todo|in_progress|done|canceled)'),
  type: z.string().optional().describe('Task type id or name (see get_project_schema)'),
  priority: z.enum(TASK_PRIORITIES).optional(),
  dueDate: z.string().nullable().optional().describe('YYYY-MM-DD – the date the task sits on in the calendar, i.e. the publication date of a post'),
  startDate: z.string().nullable().optional().describe('YYYY-MM-DD'),
  labels: z.array(z.string()).optional().describe('Label ids or names; replaces the label set'),
  assigneeIds: z.array(z.string()).optional().describe('User ids (see list_users). Naming only agents keeps the people on the task, or makes whoever gives it to the agent responsible (see assign_task)'),
  reporterId: z.string().nullable().optional().describe('User id of who set the task – the person to ask what it is for (see list_users). Defaults to you on create; set it when you file a task on someone\'s behalf. null clears it'),
  customFields: z.record(z.string(), z.unknown()).optional().describe('Keyed by custom field key, e.g. { platform: "linkedin", rubric: "case-study" } (see list_custom_fields); merged by key on update, null clears one'),
  parentId: z.string().nullable().optional().describe('Id or ref (such as ORD-12) of the parent task (see list_tasks / get_task) – makes this a subtask; the parent must be in the same project. null makes it a top-level task again'),
  cycle: z.string().nullable().optional().describe('Cycle id or name (see get_project_schema) to put the task in; null takes it out of its cycle. Only for projects with cyclesEnabled.'),
  milestone: z.string().nullable().optional().describe('Milestone id or name (see get_project_schema) – the stage of the project this task delivers; null takes it out'),
};

/**
 * The upsert_task arguments its fingerprint covers (title, text, date and
 * status) and the ones that only find the task. An update setting nothing
 * else changes only what the fingerprint can vouch was the agent's own.
 */
const FINGERPRINTED_UPSERT_ARGS = new Set(['project', 'key', 'title', 'text', 'status', 'dueDate', 'keyField', 'ifExists']);

/** True when the call sets no field outside the fingerprint: no assignees, labels, priority, milestone, links, or custom field but the key. */
function onlyFingerprinted(input: Record<string, unknown>, keyField: string): boolean {
  return Object.entries(input).every(([k, v]) => v === undefined
    || FINGERPRINTED_UPSERT_ARGS.has(k)
    || (k === 'force' && !v)
    || (k === 'customFields' && !!v && typeof v === 'object' && Object.keys(v).every((f) => f === keyField)));
}

export interface TaskToolOptions {
  /** The token's confirm policy `irreversible` (proposals.ts). */
  confirm?: ConfirmPolicy;
  /**
   * An approved upsert_task: the task its key named when it was proposed.
   * The call refuses when its own lookup finds another task (or none).
   */
  pinnedUpsertTarget?: string | null;
}

export function registerTaskTools(server: McpServer, client: OrdiClient, options: TaskToolOptions = {}): void {
  const { confirm, pinnedUpsertTarget } = options;
  // Bodies cross the tool boundary with image markers resolved to fetchable
  // urls, and come back relative before anything is stored or fingerprinted –
  // fingerprints always compare the stored (relative) form.
  const toAgent = (text: string): string => absolutizeImageSrcs(text, client.publicUrl);
  const fromAgent = (text: string): string => relativizeImageSrcs(text, client.publicUrl);

  server.tool('get_project_schema', 'The writable structure of one project: its statuses, task types, task labels, milestones (stages: what is delivered by when), cycles (time-boxed sprints, only when cyclesEnabled) and task custom fields – everything create_task / update_task / list_tasks accept as a name. Takes a project key ("CONTENT") or id, so this is also how a project is looked up by key.', {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
  }, ({ project }) => wrap(async () => {
    const p = await resolveProject(client, project);
    const vocab = await vocabLoader(client, p.id)();
    const fields = await client.get<{ data: Row[] }>('/custom-fields?entityType=tasks');
    const [cycles, milestones, full] = await Promise.all([
      client.get<{ data: Row[] }>(apiPath`/projects/${p.id}/cycles`),
      client.get<{ data: Row[] }>(apiPath`/projects/${p.id}/milestones`),
      client.get<Row>(apiPath`/projects/${p.id}`),
    ]);
    return {
      project: { id: p.id, key: p.key, name: p.name, status: p.status, cyclesEnabled: !!full.cyclesEnabled },
      statuses: vocab.statuses.map((s) => ({ id: s.id, name: s.name, category: s.category, isDefault: s.isDefault, position: s.position })),
      taskTypes: vocab.types.map((t) => ({ id: t.id, name: t.name, scope: t.projectId ? 'project' : 'workspace' })),
      labels: vocab.labels.map((l) => ({ id: l.id, name: l.name, color: l.color })),
      milestones: milestones.data.map((m) => ({
        id: m.id, name: m.name, targetDate: m.targetDate ?? null, done: !!m.done, position: m.position,
        taskCount: m.taskCount ?? 0, doneCount: m.doneCount ?? 0,
      })),
      cycles: cycles.data.map((c) => ({ id: c.id, name: c.name, status: c.status, startDate: c.startDate, endDate: c.endDate, goal: c.goal ?? null })),
      customFields: fields.data
        .filter((f) => !f.deprecated)
        .map((f) => ({ key: f.key, label: f.label, type: f.type, options: f.options, required: f.required })),
    };
  }));

  // ── Workflow: the project's own task statuses (board columns) ──

  const statusOut = (s: Row) => ({ id: s.id, name: s.name, category: s.category, color: s.color, isDefault: !!s.isDefault, position: s.position });
  const STATUS_CATEGORY_HINT = 'category says what the status means to ordi: backlog | todo | in_progress | done (counts as finished) | canceled (closed, not finished). Overdue, progress and cycle carry-over read it, not the name.';

  /** A status by id or exact name only – management never guesses from a category. */
  const pickStatus = (list: Row[], ref: string): Row => {
    const wanted = ref.trim().toLowerCase();
    const hit = list.find((s) => s.id === ref.trim()) ?? list.find((s) => String(s.name).trim().toLowerCase() === wanted);
    if (!hit) throw new Error(`Unknown status "${ref}". This project has: ${list.map((s) => s.name).join(', ') || '(none)'}.`);
    return hit;
  };
  const listStatuses = async (projectId: string): Promise<Row[]> =>
    (await client.get<{ data: Row[] }>(apiPath`/projects/${projectId}/task-statuses`)).data;
  /** Move one status to a 0-based board index, keeping the rest in order. */
  const moveStatus = async (projectId: string, list: Row[], id: string, index: number): Promise<Row[]> => {
    const ids = list.map((s) => s.id).filter((x) => x !== id);
    ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id);
    return (await client.patch<{ data: Row[] }>(apiPath`/projects/${projectId}/task-statuses/order`, { ids })).data;
  };

  server.tool('create_workflow_status', `Add a task status (a board column) to one project, e.g. "Awaiting client". Statuses belong to a project, not the workspace. ${STATUS_CATEGORY_HINT} Needs project admin. Lands at the end of the board unless index is given. Returns the project's statuses in board order.`, {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
    name: z.string().min(1).max(60).describe('Unique within the project, case-insensitive'),
    category: z.enum(TASK_STATUS_CATEGORIES),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('#rrggbb; defaults to grey'),
    isDefault: z.boolean().optional().describe('New tasks start in this status; the previous default stops being one'),
    index: z.number().int().min(0).optional().describe('0-based place on the board; omitted, the status goes last'),
  }, ({ project, index, ...input }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const created = await client.post<Row>(apiPath`/projects/${projectId}/task-statuses`, input);
    let list = await listStatuses(projectId);
    if (index !== undefined) list = await moveStatus(projectId, list, created.id, index);
    return { action: 'created', status: statusOut(created), statuses: list.map(statusOut) };
  }));

  server.tool('update_workflow_status', `Rename, recolour, recategorise or reorder one of a project's task statuses, or make it the default for new tasks. This edits the status itself, for every task in it; to move one task to another status use update_task_status. ${STATUS_CATEGORY_HINT} Needs project admin.`, {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
    status: z.string().describe('Status id or its current name'),
    name: z.string().min(1).max(60).optional(),
    category: z.enum(TASK_STATUS_CATEGORIES).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('#rrggbb'),
    isDefault: z.literal(true).optional().describe('Make this the default; to change the default, set it on another status'),
    index: z.number().int().min(0).optional().describe('0-based place on the board'),
  }, ({ project, status, index, ...patch }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const target = pickStatus(await listStatuses(projectId), status);
    const body = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (!Object.keys(body).length && index === undefined) throw new Error('Nothing to update – pass name, category, color, isDefault or index.');
    if (Object.keys(body).length) await client.patch(apiPath`/task-statuses/${target.id}`, body);
    let list = await listStatuses(projectId);
    if (index !== undefined) list = await moveStatus(projectId, list, target.id, index);
    return { action: 'updated', status: statusOut(list.find((s) => s.id === target.id) ?? target), statuses: list.map(statusOut) };
  }));

  server.tool('delete_workflow_status', 'Remove a task status from a project. Its tasks are not lost: they all move to moveTasksTo first, and if the removed status was the default, moveTasksTo becomes the default. Needs project admin.', {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
    status: z.string().describe('Status id or name to remove'),
    moveTasksTo: z.string().describe('Status id or name its tasks move to; must be another status of the same project'),
  }, ({ project, status, moveTasksTo }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const list = await listStatuses(projectId);
    const target = pickStatus(list, status);
    const to = pickStatus(list, moveTasksTo);
    if (to.id === target.id) throw new Error('moveTasksTo must be a different status than the one being removed.');
    const res = await client.del<{ movedTasks?: number }>(apiPath`/task-statuses/${target.id}?migrateTo=${to.id}`);
    return {
      action: 'deleted', status: { id: target.id, name: target.name },
      movedTasks: res.movedTasks ?? null, movedTo: { id: to.id, name: to.name },
      statuses: (await listStatuses(projectId)).map(statusOut),
    };
  }));

  server.tool('get_project_draft', 'What the project of a won deal starts from, the same as the "Set up the project" dialog: a name and a free key, the lead, dates, the budget, the accepted quotes it can deliver with their lines, and the brief put together from the deal\'s notes and the quote, each piece with its source. Nothing is created. '
    + 'Rework the brief if you like, keeping every promise, number and date, then pass what you decide to create_project with the same dealId. When the deal has a project already, only that project is returned (existing; its project is null when you may not open it).', {
    dealId: z.string().describe('The deal (list_deals)'),
    quoteId: z.string().optional().describe('Use this quote of the ones offered, or "none". Left out: the only one there is; with several none is chosen, so ask the person which'),
  }, ({ dealId, quoteId }) => wrap(() => client.get(apiPath`/deals/${dealId}/project-draft${queryOf({ quoteId })}`)));

  server.tool('create_project', 'Create a project – the container tasks, milestones and cycles live in. Needs a name and a short key (2-5 uppercase letters, becomes the task prefix: KEY-12). '
    + 'For the project of a won deal pass dealId: the deal is linked to it in the same step, and its title and client are the defaults (get_project_draft gives the rest: budget, quote, brief). '
    + 'type is a project type by name or id; omitted, the workspace default is used. Some types require a client (companyId, see list_companies). '
    + 'You become the project admin; leadId and memberIds (ids from list_users) join as members. Returns the id and key the other project tools take.', {
    name: z.string().min(1).optional().describe('Required unless dealId is given'),
    key: z.string().regex(/^[A-Z]{2,5}$/, '2-5 uppercase letters').describe('e.g. MKT; must be unused'),
    type: z.string().optional().describe('Project type name or id; defaults to the workspace default'),
    companyId: z.string().optional().describe('Client company id (list_companies)'),
    dealId: z.string().optional().describe('The deal this project delivers (list_deals); refused when that deal has a project already'),
    leadId: z.string().optional().describe('User id of the project lead (list_users)'),
    memberIds: z.array(z.string()).optional().describe('User ids to add as members (list_users)'),
    visibility: z.enum(['workspace', 'private']).optional().describe('workspace (default): everyone with project access sees it; private: members only'),
    summary: z.string().max(500).optional().describe('One-line summary'),
    description: z.string().optional().describe('Longer description, plain text; blank lines separate paragraphs'),
    brief: z.string().optional().describe('Instead of description: the project\'s brief in Markdown, as get_project_draft returns it. Everybody in the project reads it'),
    quoteId: z.string().optional().describe('The accepted quote the project delivers; it and its invoice are linked to the project. Refused when it is another client\'s or already has a project'),
    budget: z.object({
      period: z.enum(PROJECT_BUDGET_PERIODS).optional().describe('total (default) or month, for a retainer'),
      amount: z.number().positive().optional().describe('Before tax; goes with currency'),
      currency: z.string().length(3).optional(),
      hours: z.number().positive().optional(),
    }).optional().describe('Money, hours or both'),
    milestones: z.array(z.object({ name: z.string().min(1), targetDate: z.string().optional().describe('YYYY-MM-DD') })).optional().describe('What it starts with, in order'),
    tasks: z.array(z.object({
      title: z.string().min(1), estimate: z.number().min(0).optional().describe('In the project\'s estimate unit, hours by default'),
      milestone: z.number().int().min(0).optional().describe('Its milestone\'s place in milestones, from 0'),
    })).optional(),
    template: z.string().optional().describe('A project template by name or id; its task statuses are used'),
    priority: z.enum(TASK_PRIORITIES).optional(),
    startDate: z.string().optional().describe('YYYY-MM-DD'),
    targetDate: z.string().optional().describe('YYYY-MM-DD'),
    customFields: z.record(z.string(), z.unknown()).optional().describe('Project custom field values by key (list_custom_fields entityType=projects)'),
  }, (args) => wrap(async () => {
    if (!args.name && !args.dealId) throw new Error('Pass name, or dealId to name the project after the deal.');
    const types = (await client.get<{ data: Row[] }>('/project-types')).data;
    let type: Row | undefined;
    if (args.type) {
      const wanted = args.type.trim().toLowerCase();
      type = types.find((x) => x.id === args.type!.trim() || String(x.name).toLowerCase() === wanted);
      if (!type) throw new Error(`Unknown project type "${args.type}". Available: ${types.map((x) => x.name).join(', ') || '(none)'}.`);
    } else {
      type = types.find((x) => x.isDefault) ?? types[0];
      if (!type) throw new Error('This workspace has no project types yet – create one in Settings → Projects first.');
    }
    if (type.requiresClient && !args.companyId && !args.dealId) {
      throw new Error(`Project type "${type.name}" requires a client – pass companyId (see list_companies), or pick another type: ${types.filter((x) => !x.requiresClient).map((x) => x.name).join(', ') || '(none)'}.`);
    }

    let templateId: string | undefined;
    if (args.template) {
      const wanted = args.template.trim().toLowerCase();
      const templates = (await client.get<{ data: Row[] }>('/project-templates')).data;
      templateId = templates.find((x) => x.id === args.template!.trim() || String(x.name).toLowerCase() === wanted)?.id;
      if (!templateId) throw new Error(`Unknown project template "${args.template}". Available: ${templates.map((x) => x.name).join(', ') || '(none)'}.`);
    }
    // The project page reads the description as stored tiptap JSON.
    const description = args.brief?.trim() ? markdownToDoc(fromAgent(args.brief.trim()))
      : args.description?.trim() ? textToDoc(fromAgent(args.description.trim())) : null;

    const created = await client.post<{ id: string; key: string; name?: string; companyId?: string | null }>('/projects', {
      ...(args.name ? { name: args.name } : {}),
      key: args.key,
      projectTypeId: type.id,
      ...(args.companyId ? { companyId: args.companyId } : {}),
      ...(args.dealId ? { dealId: args.dealId } : {}),
      ...(args.visibility ? { visibility: args.visibility } : {}),
      ...(args.leadId ? { leadId: args.leadId } : {}),
      ...(args.startDate ? { startDate: args.startDate } : {}),
      ...(args.targetDate ? { targetDate: args.targetDate } : {}),
      ...(description ? { description: JSON.stringify(description) } : {}),
      ...(templateId ? { templateSourceId: templateId } : {}),
      ...(args.quoteId ? { quoteId: args.quoteId } : {}),
      ...(args.budget ? { budget: { ...args.budget, ...(args.budget.currency ? { currency: args.budget.currency.toUpperCase() } : {}) } } : {}),
      ...(args.milestones?.length ? { milestones: args.milestones } : {}),
      ...(args.tasks?.length ? { tasks: args.tasks } : {}),
      ...(args.customFields ? { customFields: args.customFields } : {}),
    }).catch((e: unknown) => {
      // Someone was first: the project to go on with is the one there is.
      const made = e instanceof OrdiApiError ? e.details as { code?: string; projectId?: string | null } | undefined : undefined;
      if (made?.code !== 'deal_has_project') throw e;
      throw new Error(made.projectId ? `This deal already has a project, id ${made.projectId}. Nothing was created; work in that one.` : 'This deal already has a project, one you may not open. Nothing was created.');
    });

    // Summary and priority are project edits, not creation fields.
    const patch: Row = {};
    if (args.summary?.trim()) patch.summary = args.summary.trim();
    if (args.priority && args.priority !== 'none') patch.priority = args.priority;
    if (Object.keys(patch).length) await client.patch(apiPath`/projects/${created.id}`, patch);

    // The creator is already the admin: re-adding them as a member would
    // demote them, so anyone already on the project is skipped.
    const members = (await client.get<{ data: Row[] }>(apiPath`/projects/${created.id}/members`)).data;
    const existing = members.map((m) => m.userId);
    // A deal's project comes with its lead in it.
    const joined = members.filter((m) => m.role === 'member').map((m) => m.userId);
    const invite = [...new Set([...(args.memberIds ?? []), ...(args.leadId ? [args.leadId] : [])])].filter((id) => !existing.includes(id));
    const failed: { userId: string; error: string }[] = [];
    for (const userId of invite) {
      try {
        await client.post(apiPath`/projects/${created.id}/members`, { userId, role: 'member', canWriteTasks: true });
      } catch (e) {
        failed.push({ userId, error: e instanceof Error ? e.message : String(e) });
      }
    }

    return {
      action: 'created',
      project: {
        id: created.id, key: created.key, name: created.name ?? args.name, type: type.name,
        companyId: created.companyId ?? args.companyId ?? null, ...(args.dealId ? { dealId: args.dealId } : {}), leadId: args.leadId ?? null,
        visibility: args.visibility ?? 'workspace',
      },
      members: { added: [...joined, ...invite.filter((id) => !failed.some((f) => f.userId === id))], ...(failed.length ? { failed } : {}) },
    };
  }));

  server.tool('update_project', 'Edit a project: its description, one-line summary, name, status, priority, dates or lead. '
    + 'description replaces the whole description with plain text (blank lines separate paragraphs) – headings, lists and other formatting in the current one are not kept, so read it with get_project_status first and write back the full text you want. '
    + 'Send the version get_project_status returned as expectedVersion and the call refuses instead of overwriting an edit someone made in ordi meanwhile. Needs project admin.', {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
    description: z.string().nullable().optional().describe('Plain text; empty string or null clears it'),
    summary: z.string().max(500).optional().describe('One line; empty string clears it'),
    name: z.string().min(1).optional(),
    status: z.enum(PROJECT_STATUSES).optional(),
    priority: z.enum(TASK_PRIORITIES).optional(),
    startDate: z.string().nullable().optional().describe('YYYY-MM-DD; null clears it'),
    targetDate: z.string().nullable().optional().describe('YYYY-MM-DD; null clears it'),
    leadId: z.string().nullable().optional().describe('User id of the project lead (list_users); null clears it'),
    expectedVersion: z.number().int().optional().describe('The version get_project_status returned; omit only for a blind write'),
  }, ({ project, expectedVersion, description, summary, ...rest }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const body: Row = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
    if (summary !== undefined) body.summary = summary.trim();
    if (description !== undefined) {
      const plain = description === null ? '' : fromAgent(description.trim());
      // The project page reads the description as stored tiptap JSON.
      body.description = plain ? JSON.stringify(textToDoc(plain)) : null;
    }
    if (!Object.keys(body).length) throw new Error('Nothing to update – pass description, summary, name, status, priority, startDate, targetDate or leadId.');

    // Always lock: with no expectedVersion a fresh read is the baseline.
    const version = expectedVersion ?? (await client.get<Row>(apiPath`/projects/${projectId}`)).version;
    let updated: Row;
    try {
      updated = await client.patch<Row>(apiPath`/projects/${projectId}`, { ...body, version });
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') {
        throw new Error('The project was changed in ordi after you read it – read it again with get_project_status and re-apply your change on top of the current version instead of overwriting it.');
      }
      throw e;
    }
    return {
      action: 'updated',
      project: {
        id: updated.id, key: updated.key, name: updated.name, status: updated.status, priority: updated.priority,
        summary: updated.summary ?? null, description: toAgent(projectDescriptionText(updated.description)),
        startDate: updated.startDate ?? null, targetDate: updated.targetDate ?? null, leadId: updated.leadId ?? null,
        version: updated.version,
      },
    };
  }, VERSIONED));

  // ── Pins: the token owner's own left menu ──

  server.tool('pin_project', 'Pin a project in the left menu of the person this token acts as, move its pin, or take it off with pinned false. '
    + 'Pins are personal: nobody else sees them. list_projects shows which projects are pinned.', {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
    pinned: z.boolean().optional().describe('Default true; false takes the pin off'),
    position: z.number().int().min(0).optional().describe('Place among the pins, 0 is the top; without it a new pin goes last'),
  }, ({ project, pinned = true, position }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    return pinned ? client.post(apiPath`/projects/${projectId}/pin`, { position }) : client.del(apiPath`/projects/${projectId}/pin`);
  }));

  // ── Hourly rate: what an hour of the project's time is billed at ──

  server.tool('get_project_rates', 'Hourly rates of a project: the default, and any rate set for one person, which wins over the default. '
    + 'A rate is copied onto time when it is logged, and invoices made from time use that copy.', {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
  }, ({ project }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const { data, unrated } = await client.get<{ data: Row[]; unrated?: { hours: number } }>(apiPath`/time/rates?projectId=${projectId}`);
    const view = (r: Row) => ({ hourlyRate: Number(r.hourlyRate), currency: r.currency });
    const base = data.find((r) => !r.userId);
    return {
      projectId,
      default: base ? view(base) : null,
      people: data.filter((r) => r.userId).map((r) => ({ userId: r.userId, ...(r.userName ? { name: r.userName } : {}), ...view(r) })),
      ...(unrated ? { unbilledHoursWithoutRate: unrated.hours } : {}),
    };
  }));

  server.tool('set_project_rate', 'Set a project\'s default hourly rate, or clear it with hourlyRate null. '
    + 'It applies to time logged from now on: time already logged keeps the rate it was logged with. Rates set for one person stay as they are. Needs project admin.', {
    project: z.string().describe('Project key (e.g. CONTENT) or id'),
    hourlyRate: z.number().min(0).nullable().describe('Amount per hour; null clears the default rate'),
    currency: z.string().length(3).optional().describe('ISO code such as USD; required unless clearing. For a client project use the client\'s defaultCurrency (get_company): that is what the client is invoiced in'),
  }, ({ project, hourlyRate, currency }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    if (hourlyRate === null) {
      const { data } = await client.get<{ data: Row[] }>(apiPath`/time/rates?projectId=${projectId}`);
      const base = data.find((r) => !r.userId);
      if (base) await client.del(apiPath`/time/rates/${base.id}`);
      return { projectId, default: null };
    }
    if (!currency) throw new Error('Pass currency with hourlyRate, for example USD.');
    // Stored to the cent, so what comes back is what was saved.
    const rate = { hourlyRate: Math.round(hourlyRate * 100) / 100, currency: currency.toUpperCase() };
    await client.post('/time/rates', { projectId, ...rate });
    return { projectId, default: rate };
  }));

  // ── Plan: milestones (what, by when) and cycles (time boxes) ──

  server.tool('create_milestone', 'Add a milestone – a stage of the project such as "Design sign-off" or "Launch", with an optional target date. Tasks join it through create_task / update_task `milestone`. A milestone is about scope; for a time box use a cycle.', {
    project: z.string().describe('Project key or id'),
    name: z.string().min(1),
    targetDate: z.string().nullable().optional().describe('YYYY-MM-DD the stage should be reached by'),
  }, ({ project, name, targetDate }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const created = await client.post<Row>(apiPath`/projects/${projectId}/milestones`, { name, targetDate: targetDate ?? null });
    return { action: 'created', milestone: { id: created.id, name: created.name, targetDate: created.targetDate ?? null, done: !!created.done } };
  }));

  server.tool('update_milestone', 'Rename a milestone, move its target date, mark it done or reopen it, or change its place in the plan (position: lower comes first).', {
    milestoneId: z.string(),
    name: z.string().min(1).optional(),
    targetDate: z.string().nullable().optional().describe('YYYY-MM-DD; null clears it'),
    done: z.boolean().optional(),
    position: z.number().int().optional(),
  }, ({ milestoneId, ...patch }) => wrap(async () => {
    const body = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (!Object.keys(body).length) throw new Error('Nothing to update – pass name, targetDate, done or position.');
    const updated = await client.patch<Row>(apiPath`/milestones/${milestoneId}`, body);
    return { action: 'updated', milestone: { id: updated.id, name: updated.name, targetDate: updated.targetDate ?? null, done: !!updated.done, position: updated.position } };
  }));

  // ── Resources: the project's links, files and KB pages in one list ──

  const resourceOut = (r: Row) => ({
    id: r.id, kind: r.kind, label: r.label, url: r.url ?? null,
    ...(r.file ? { file: r.file } : {}),
    ...(r.page ? { page: r.page } : {}),
  });

  server.tool('list_project_resources', 'The project\'s resources in their order: links (label + url), files (name, size, type – download through the app) and pinned knowledge-base pages (title, id; read one with get_kb_page). Pages the token owner cannot open are left out.', {
    project: z.string().describe('Project key or id'),
  }, ({ project }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const res = await client.get<{ data: Row[] }>(apiPath`/projects/${projectId}/resources`);
    return { data: res.data.map(resourceOut) };
  }));

  server.tool('add_project_resource', 'Add a resource to a project: kind "link" with a label and an http(s) url (designs, staging, a client\'s drive), or kind "kb_page" with a knowledge-base page id (find_kb_page) to pin it. A file becomes a resource by uploading it with upload_attachment {entityType:"project", entityId}; rename it with rename_attachment.', {
    project: z.string().describe('Project key or id'),
    kind: z.enum(['link', 'kb_page']),
    label: z.string().min(1).max(200).optional().describe('For a link: what it is, e.g. "Figma designs"'),
    url: z.string().optional().describe('For a link: the http(s) address'),
    kbPageId: z.string().optional().describe('For a page: the knowledge-base page id'),
  }, ({ project, kind, label, url, kbPageId }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    let body: Record<string, unknown>;
    if (kind === 'link') {
      if (!url) throw new Error('A link needs url.');
      body = { kind, label: label?.trim() || url, url };
    } else {
      if (!kbPageId) throw new Error('A page needs kbPageId (find it with find_kb_page).');
      body = { kind, kbPageId };
    }
    const created = await client.post<Row>(apiPath`/projects/${projectId}/resources`, body);
    return { action: 'created', resource: resourceOut(created) };
  }));

  server.tool('update_project_link', 'Change a link resource\'s label or url. Files rename with rename_attachment; a page keeps its knowledge-base title.', {
    resourceId: z.string(),
    label: z.string().min(1).max(200).optional(),
    url: z.string().optional().describe('New http(s) address'),
  }, ({ resourceId, label, url }) => wrap(async () => {
    const body = Object.fromEntries(Object.entries({ label, url }).filter(([, v]) => v !== undefined));
    if (!Object.keys(body).length) throw new Error('Nothing to update – pass label or url.');
    const updated = await client.patch<Row>(apiPath`/project-resources/${resourceId}`, body);
    return { action: 'updated', resource: resourceOut(updated) };
  }));

  server.tool('remove_project_resource', 'Remove a resource from its project. A link is dropped and a page unpinned (the page itself stays in the knowledge base), but a file is deleted.', {
    resourceId: z.string(),
  }, ({ resourceId }) => wrap(async () => {
    await client.del(apiPath`/project-resources/${resourceId}`);
    return { action: 'removed', resourceId };
  }));

  // ── Secrets: names and fields only, never a value ──

  /**
   * What an agent may know about a secret. Built field by field from the API's
   * metadata so nothing else – a url or login value, an API-key hint – can slip
   * through even if the API one day sends more.
   */
  const secretOut = (s: Row) => {
    const fields = ((s.fields as Row[] | undefined) ?? []).map((f) => ({
      key: f.key as string, label: f.label as string, type: f.type as string, hasValue: !!f.hasValue,
    }));
    const expiresAt = (s.expiresAt as string | null) ?? null;
    const provider = (s.provider as Row | null | undefined) ?? null;
    return {
      name: s.name as string,
      description: (s.description as string | null) ?? null,
      environment: s.environment as string,
      fields,
      expiresAt,
      expired: !!expiresAt && expiresAt < new Date().toISOString().slice(0, 10),
      availableToAgents: !!s.availableToAgents,
      // The variables an ordi agent run gets when availableToAgents is on.
      envVars: secretEnvVars(s.name as string, fields),
      // ordi, or the external store (doppler) the values are fetched from at run start.
      storedIn: s.source === 'provider' ? ((provider?.kind as string | null) ?? 'provider') : 'ordi',
      // A provider secret whose store is unreachable or unlinked is left out of runs.
      reachable: s.source !== 'provider' || provider?.state === 'ok',
    };
  };
  const SECRET_VALUES_NOTE = 'Values are never returned here. An ordi agent run receives the secrets marked availableToAgents as environment variables (envVars) – read them from the environment and never print, commit or post them. Anyone else gets a value from a person, who reveals it in the project\'s Resources.';

  server.tool('list_project_secrets', `The secrets of a project the token owner may see – credentials a client handed over (logins, test API keys): name, description, environment (test/staging/production/other), fields (key, label, type, whether set), expiry, agent availability, and where the values live (storedIn: ordi or doppler; reachable false when the store cannot be reached). ${SECRET_VALUES_NOTE}`, {
    project: z.string().describe('Project key or id'),
  }, ({ project }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const res = await client.get<{ data: Row[] }>(apiPath`/projects/${projectId}/secrets`);
    return { data: res.data.map(secretOut) };
  }));

  server.tool('check_project_secret', `Check that a project has a secret before relying on it: exists, its fields and whether each is set, expired, and whether agent runs get it (with the environment variable names). A secret the token owner may not see answers exists: false. ${SECRET_VALUES_NOTE}`, {
    project: z.string().describe('Project key or id'),
    name: z.string().min(1).describe('Secret name, e.g. STRIPE_TEST'),
  }, ({ project, name }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const res = await client.get<{ data: Row[] }>(apiPath`/projects/${projectId}/secrets`);
    const wanted = name.trim().toUpperCase();
    const hit = res.data.find((s) => String(s.name).toUpperCase() === wanted);
    return hit ? { exists: true, ...secretOut(hit) } : { exists: false, name: wanted };
  }));

  server.tool('create_cycle', 'Start a cycle – a time box (usually one or two weeks) the team commits a set of tasks to. Put tasks in it with create_task / update_task `cycle`. Refused where the project has cycles switched off.', {
    project: z.string().describe('Project key or id'),
    name: z.string().min(1).describe('e.g. "Sprint 12" or "Week 46"'),
    startDate: z.string().describe('YYYY-MM-DD'),
    endDate: z.string().describe('YYYY-MM-DD, inclusive'),
    goal: z.string().optional().describe('What the cycle should achieve, one line'),
  }, ({ project, name, startDate, endDate, goal }) => wrap(async () => {
    const projectId = await resolveProjectId(client, project);
    const full = await client.get<Row>(apiPath`/projects/${projectId}`);
    if ((full.settings as { cycles?: boolean } | undefined)?.cycles === false) {
      throw new Error('Cycles are switched off for this project (project settings). Plan with milestones instead, or ask an admin to turn cycles on.');
    }
    if (endDate < startDate) throw new Error('endDate is before startDate.');
    const created = await client.post<Row>('/cycles', { projectId, name, startDate, endDate, goal: goal ?? null });
    return { action: 'created', cycle: { id: created.id, name, startDate, endDate, goal: goal ?? null } };
  }));

  server.tool('complete_cycle', 'Close a cycle. Its unfinished tasks move to the backlog, or into another cycle when nextCycle is given.', {
    cycleId: z.string(),
    nextCycle: z.string().optional().describe('Cycle id or name to roll unfinished tasks into; omit to send them to the backlog'),
  }, ({ cycleId, nextCycle }) => wrap(async () => {
    const cycle = await client.get<Row>(apiPath`/cycles/${cycleId}`);
    const projectId = String(cycle.projectId ?? (cycle.cycle as Row | undefined)?.projectId ?? '');
    const nextCycleId = nextCycle ? await resolveCycle(client, projectId, nextCycle) : null;
    await client.post(apiPath`/cycles/${cycleId}/complete`, nextCycleId ? { moveTo: 'next_cycle', nextCycleId } : { moveTo: 'backlog' });
    return { action: 'completed', cycleId, movedTo: nextCycleId ? { cycleId: nextCycleId } : 'backlog' };
  }));

  server.tool('list_tasks', 'List tasks of a project – the calendar view an agent plans from. Filters by due-date window (the publication date), status, labels, type, parent task, milestone, cycle, title text and custom fields (e.g. platform). Statuses, labels, types, milestones and cycles may be passed by name.', {
    project: z.string().optional().describe('Project key or id; omit to search every project the token can reach (then statuses/labels must be ids)'),
    status: z.string().optional().describe('Status id, name or category'),
    labels: z.array(z.string()).optional().describe('Label ids or names – a task must carry all of them'),
    type: z.string().optional().describe('Task type id or name'),
    parentId: z.string().optional().describe('Only the subtasks of this task: its id, or its ref such as ORD-12'),
    cycle: z.string().optional().describe('Cycle id or name (a name needs `project`)'),
    milestone: z.string().optional().describe('Milestone id or name (a name needs `project`)'),
    dueFrom: z.string().optional().describe('YYYY-MM-DD, inclusive'),
    dueTo: z.string().optional().describe('YYYY-MM-DD, inclusive'),
    q: z.string().optional().describe('Substring of the title'),
    customFields: z.record(z.string(), z.unknown()).optional().describe('Exact match per key, e.g. { platform: "linkedin" }; an array value matches any of its members'),
    limit: z.number().int().min(1).max(200).optional().describe('Defaults to 50'),
    cursor: z.string().optional().describe('nextCursor from the previous call with the same filters, to read the next page'),
  }, ({ project, status, labels, type, parentId, cycle, milestone, dueFrom, dueTo, q, customFields, limit, cursor }) => wrap(async () => {
    const projectId = project ? await resolveProjectId(client, project) : null;
    const vocab = projectId ? vocabLoader(client, projectId) : async (): Promise<Vocab> => {
      throw new Error('Statuses, labels and types can only be resolved by name inside one project – pass `project`, or pass ids.');
    };

    const qs = new URLSearchParams();
    if (projectId) qs.set('projectId', projectId);
    if (status) qs.set('status', resolveStatus(await vocab(), status));
    if (type) qs.set('type', resolveType(await vocab(), type));
    if (labels?.length) qs.set('label', resolveLabels(await vocab(), labels).join(','));
    if (parentId) qs.set('parentId', parentId);
    if (cycle) qs.set('cycleId', projectId ? await resolveCycle(client, projectId, cycle) : cycle);
    if (milestone) qs.set('milestoneId', projectId ? await resolveMilestone(client, projectId, milestone) : milestone);
    if (dueFrom) qs.set('dueFrom', dueFrom);
    if (dueTo) qs.set('dueTo', dueTo);
    if (q) qs.set('q', q);
    qs.set('limit', String(limit ?? 50));
    if (cursor) qs.set('cursor', cursor);
    const cf = Object.entries(customFields ?? {}).map(([field_key, value]) => (
      Array.isArray(value) ? { field_key, op: 'in', value } : { field_key, op: 'eq', value }
    ));
    if (cf.length) qs.set('cf', JSON.stringify(cf));

    const res = await client.get<{ data: Row[]; nextCursor: string | null }>(apiPath`/tasks?${raw(qs)}`);
    const known = projectId ? await vocab() : null;
    // Planning reads by date, so the calendar order is the useful one; the API
    // pages newest-created first, so a page is sorted on its own and a later
    // page may hold earlier dates.
    const rows = [...res.data].sort((a, b) => String(a.dueDate ?? '9999').localeCompare(String(b.dueDate ?? '9999')));
    return {
      data: rows.map((t) => compact(t, known)),
      nextCursor: res.nextCursor ?? null,
      ...(res.nextCursor
        ? { next: 'More tasks match: call list_tasks again with the same filters and cursor set to nextCursor. Pages follow creation order (newest first), each sorted by due date, so a later page can hold earlier dates.' }
        : {}),
    };
  }, VERSIONED));

  server.tool('get_task', `One task card in full, by its id or its ref (such as ORD-12): body text, calendar date, status, labels, custom fields, assignees, external links (sources, published permalink), the latest ${COMMENT_PAGE} comments (oldest first) and the version to send back with update_task. Images embedded in the body or comments appear as \`![name](url)\` lines in place – the url is signed and can be fetched without signing in. `
    + 'When the thread is longer, olderCommentsCursor is set: pass it back as commentsCursor to read the comments before those, without the card again.', {
    taskId: taskIdArg(),
    commentsCursor: z.string().optional().describe('olderCommentsCursor from a previous get_task: answers only the comments before that page, not the card'),
  }, ({ taskId, commentsCursor }) => wrap(async () => {
    const usersLookup = () => client.get<{ data: Row[] }>('/users/lookup').catch(() => ({ data: [] as Row[] }));
    const commentsPage = (cursor?: string) => {
      const qs = new URLSearchParams({ limit: String(COMMENT_PAGE) });
      if (cursor) qs.set('cursor', cursor);
      return client.get<{ data: Row[]; nextCursor: string | null }>(apiPath`${raw(taskPath(taskId))}/comments?${raw(qs)}`);
    };
    // The API pages newest first; a page reads oldest first, like a thread.
    const commentView = (page: { data: Row[]; nextCursor: string | null }, users: { data: Row[] }) => {
      const userName = (id: unknown) => users.data.find((u) => u.id === id)?.name ?? null;
      return {
        comments: [...page.data].reverse().map((c) => ({
          id: c.id, authorId: c.authorId, author: userName(c.authorId),
          createdAt: c.createdAt, editedAt: c.editedAt, text: toAgent(docToText(c.body)),
          reactions: c.reactions ?? {},
        })),
        olderCommentsCursor: page.nextCursor ?? null,
        ...(page.nextCursor
          ? { next: `Older comments exist: call get_task with taskId "${taskId}" and commentsCursor set to olderCommentsCursor to read them.` }
          : {}),
      };
    };

    if (commentsCursor) {
      const [page, users] = await Promise.all([commentsPage(commentsCursor), usersLookup()]);
      return { taskId, ...commentView(page, users) };
    }

    const [task, page, users] = await Promise.all([
      client.get<Row>(apiPath`${raw(taskPath(taskId))}?include=labels,assignees,links`),
      commentsPage(),
      usersLookup(),
    ]);
    const vocab = await vocabLoader(client, task.projectId)();
    const labels = (task.labels as Row[] | undefined) ?? [];
    const { next, ...thread } = commentView(page, users);
    return {
      ...compact(task, vocab, labels.map((l) => l.id)),
      text: task.description ? toAgent(docToText(task.description)) : '',
      statusCategory: vocab.statuses.find((s) => s.id === task.statusId)?.category ?? null,
      assignees: ((task.assignees as Row[] | undefined) ?? []).map((a) => ({ userId: a.userId, name: a.name, ...(a.actorType === 'agent' ? { agent: true } : {}) })),
      links: ((task.links as Row[] | undefined) ?? []).map((l) => ({ id: l.id, url: l.url, title: l.title })),
      ...thread,
      // The open question the task waits on (ask_for_input), if any.
      waitingOn: task.openQuestion
        ? (() => {
          const q = task.openQuestion as Row;
          return { questionId: q.id, question: q.question, askedAt: q.askedAt, addressee: q.addressee, askedBy: q.askedBy ? { id: (q.askedBy as Row).id, name: (q.askedBy as Row).name } : null };
        })()
        : null,
      createdAt: task.createdAt,
      ...(next ? { next } : {}),
    };
  }, VERSIONED));

  server.tool('create_task', 'Create a task with everything a planned item needs: title, body text, calendar date, status, type, labels, custom fields and source links – or a subtask, with parentId, and straight into a milestone or a cycle. '
    + 'For rich descriptions with images at specific positions, upload each image first with upload_attachment → src, then interleave `![alt](src)` lines inside text at the exact spots you want (images are block-level, one per line). '
    + 'Pass externalKey to keep re-runs identifiable – the tool then refuses to file a second task under the same key. Use upsert_task when the run is meant to be repeatable.', {
    projectId: z.string().describe('Project id or key (see list_projects)'),
    title: z.string(),
    ...writeSchema,
    links: z.array(linkSchema).optional().describe('External links: trend sources, references, the published post'),
    clientRequest: z.boolean().optional().describe('The client asked for it: recorded as their request too, to be compared with the project\'s scope'),
    externalKey: z.string().optional().describe('Your own unique id for this item, stored in a custom field'),
    keyField: z.string().optional().describe(`Custom field key holding externalKey; defaults to ${DEFAULT_KEY_FIELD}`),
  }, ({ projectId, title, links, externalKey, keyField, clientRequest, ...args }) => wrap(async () => {
    if (args.text !== undefined) args.text = fromAgent(args.text);
    const project = await resolveProjectId(client, projectId);
    const vocab = vocabLoader(client, project);
    const field = keyField ?? DEFAULT_KEY_FIELD;

    // The key however it is set: externalKey, or – on a connection that asks
    // before irreversible actions, where a second task under an existing key
    // would slip past upsert_task's approval – the key field among the
    // custom fields. Without the policy only externalKey is checked, as before.
    const keyed = confirm ? args.customFields?.[field] : undefined;
    const key = externalKey ?? (typeof keyed === 'string' && keyed !== '' ? keyed : undefined);
    if (key) {
      const dupe = await findByKey(client, project, field, key);
      if (dupe) {
        throw new Error(`Task with ${field}="${key}" already exists: ${dupe.ref ?? dupe.id} "${dupe.title}" (id ${dupe.id}). Update it with update_task, or use upsert_task to make this call repeatable.`);
      }
    }

    const body = await writeBody(args, vocab, { client, projectId: project });
    const customFields = {
      ...(args.customFields ?? {}),
      ...(externalKey
        ? { [field]: externalKey, [HASH_FIELD]: fingerprint({
          title,
          text: args.text === undefined ? '' : normalizeText(args.text),
          dueDate: args.dueDate ?? null,
          statusId: body.statusId ?? null,
        }) }
        : {}),
    };
    const created = await client.post<Row>('/tasks', {
      ...body,
      projectId: project,
      title,
      priority: args.priority ?? 'none',
      assigneeIds: args.assigneeIds ?? [],
      labelIds: body.labelIds ?? [],
      ...(clientRequest ? { clientRequest } : {}),
      ...(Object.keys(customFields).length ? { customFields } : {}),
    });
    const added = links?.length ? await appendLinks(client, created.id, links, []) : [];
    return { action: 'created', task: await readBack(client, created.id, vocab), links: added };
  }, VERSIONED));

  server.tool('update_task', 'Rewrite a task: text, calendar date, status, type, labels, priority, custom fields, parent task, milestone, cycle, plus links to append. '
    + 'For images, text fully replaces the body – read the current text with get_task, keep existing `![…](…)` lines you want, insert new ones (from upload_attachment) at the positions you want, then write back with expectedVersion. '
    + 'Send the version you read with get_task as expectedVersion and the call refuses instead of overwriting an edit someone made in ordi meanwhile.', {
    taskId: taskIdArg(),
    title: z.string().optional(),
    ...writeSchema,
    assigneeIds: writeSchema.assigneeIds.describe('User ids (see list_users); replaces the list. To add or take off one person use assign_task'),
    addLinks: z.array(linkSchema).optional().describe('Links to append – sources, or the permalink of the published post. Already-present urls are skipped.'),
    expectedVersion: z.number().int().optional().describe('The version get_task returned; omit only for a blind write'),
  }, ({ taskId: named, addLinks, expectedVersion, ...args }) => wrap(async () => {
    if (args.text !== undefined) args.text = fromAgent(args.text);
    const before = await client.get<Row>(apiPath`${raw(taskPath(named))}?include=links`);
    // From here on the task's own id: a ref is resolved once, and the
    // own-parent check compares ids.
    const taskId: string = before.id;
    const vocab = vocabLoader(client, before.projectId);
    const body = await writeBody(args, vocab, { client, projectId: before.projectId, taskId });
    if (!Object.keys(body).length && !addLinks?.length) throw new Error('Nothing to update – pass at least one field or addLinks.');

    // Always lock: with no expectedVersion the read above is the baseline, so a
    // concurrent edit still loses to nobody.
    if (Object.keys(body).length) {
      await client.patch<Row>(apiPath`/tasks/${taskId}`, { ...body, version: expectedVersion ?? before.version });
    }
    const added = addLinks?.length
      ? await appendLinks(client, taskId, addLinks, (before.links as Row[] | undefined) ?? [])
      : [];
    return { action: 'updated', task: await readBack(client, taskId, vocab), links: added };
  }, VERSIONED));

  server.tool('add_task_link', 'Attach an external link to a task – a trend source before writing, the published post permalink after. Adding a url the task already has is a no-op, so this is safe to re-run.', {
    taskId: taskIdArg(),
    url: z.string().url(),
    title: z.string().optional().describe('Defaults to the host name, e.g. linkedin.com'),
  }, ({ taskId: named, url, title }) => wrap(async () => {
    const task = await client.get<Row>(apiPath`${raw(taskPath(named))}?include=links`);
    const taskId: string = task.id;
    const [link] = await appendLinks(client, taskId, [{ url, title }], (task.links as Row[] | undefined) ?? []);
    return {
      added: link?.added ?? false,
      links: (await loadLinks(client, taskId)).map((l) => ({ id: l.id, url: l.url, title: l.title })),
    };
  }));

  server.tool('upsert_task', 'Create or update a task by your own unique key – the repeatable write. The key is stored in a custom field, so running the same generation twice updates the one task instead of filing a duplicate. '
    + 'For images, upload with upload_attachment first and interleave `![alt](src)` lines inside text. '
    + 'If the title, text, date or status changed in ordi since the last upsert, the call refuses (pass force to overwrite) so a person’s edit is never replaced with stale generated content.', {
    project: z.string().describe('Project key or id'),
    key: z.string().describe('Your unique id for this item, e.g. 2026-08-03-linkedin-ai-agents'),
    title: z.string(),
    ...writeSchema,
    links: z.array(linkSchema).optional().describe('Links to append (existing urls are skipped)'),
    keyField: z.string().optional().describe(`Custom field key holding the key; defaults to ${DEFAULT_KEY_FIELD}`),
    ifExists: z.enum(['update', 'skip']).optional().describe('What to do when the key is already there; defaults to update'),
    force: z.boolean().optional().describe('Overwrite even when the task was edited in ordi after the last upsert'),
  }, (input) => wrap(async () => {
    const { project, key, title, links, keyField, ifExists, force, ...args } = input;
    if (args.text !== undefined) args.text = fromAgent(args.text);
    const projectId = await resolveProjectId(client, project);
    const vocab = vocabLoader(client, projectId);
    const field = keyField ?? DEFAULT_KEY_FIELD;
    const existing = await findByKey(client, projectId, field, key);
    if (pinnedUpsertTarget !== undefined && (existing ? String(existing.id) : null) !== pinnedUpsertTarget) {
      throw new Error('Not run: the key now names a different task (or none) than when this was proposed. Nothing was changed; the agent can propose it again.');
    }

    // Under the confirm policy `irreversible`, updating a task that exists
    // is the rewrite update_task proposes, and waits the same way – stored
    // as asked, with the task the key found, run on approval – unless it is
    // the agent refreshing its own untouched content: a stored fingerprint
    // that still matches, no force, and nothing set outside the fingerprint.
    // An edit in ordi without force is refused first, as without the
    // policy; creating and skipping run at once.
    if (confirm && existing && ifExists !== 'skip') {
      const storedHash = existing.customFields?.[HASH_FIELD];
      const untouched = !!storedHash && storedHash === taskFingerprint(existing);
      if (storedHash && !untouched && !force) {
        throw new Error(`${existing.ref ?? existing.id} was edited in ordi after the last upsert (title, text, date or status differs from what was written then). Read it with get_task and merge your change into it with update_task, or call again with force: true to replace it.`);
      }
      if (!(untouched && !force && onlyFingerprinted(input as Record<string, unknown>, field))) {
        return proposeCall(confirm, { tool: 'upsert_task', arguments: input as Record<string, unknown>, target: String(existing.id) });
      }
    }

    const body = await writeBody(args, vocab, { client, projectId, taskId: existing?.id });

    if (!existing) {
      const customFields = {
        ...(args.customFields ?? {}),
        [field]: key,
        [HASH_FIELD]: fingerprint({
          title,
          text: args.text === undefined ? '' : normalizeText(args.text),
          dueDate: args.dueDate ?? null,
          statusId: body.statusId ?? null,
        }),
      };
      const created = await client.post<Row>('/tasks', {
        ...body,
        projectId,
        title,
        priority: args.priority ?? 'none',
        assigneeIds: args.assigneeIds ?? [],
        labelIds: body.labelIds ?? [],
        customFields,
      });
      const added = links?.length ? await appendLinks(client, created.id, links, []) : [];
      return { action: 'created', task: await readBack(client, created.id, vocab), links: added };
    }

    if (ifExists === 'skip') {
      return { action: 'skipped', reason: `${field}="${key}" already exists`, task: compact(existing, await vocab()) };
    }

    const storedHash = existing.customFields?.[HASH_FIELD];
    if (storedHash && storedHash !== taskFingerprint(existing) && !force) {
      throw new Error(`${existing.ref ?? existing.id} was edited in ordi after the last upsert (title, text, date or status differs from what was written then). Read it with get_task and merge your change into it with update_task, or call again with force: true to replace it.`);
    }

    // The fingerprint describes the row as it will stand after this write, so
    // the next run compares against what was actually stored.
    const nextText = args.text === undefined
      ? (existing.description ? docToText(existing.description) : '')
      : normalizeText(args.text);
    const customFields = {
      ...(args.customFields ?? {}),
      [field]: key,
      [HASH_FIELD]: fingerprint({
        title,
        text: nextText,
        dueDate: args.dueDate === undefined ? existing.dueDate ?? null : args.dueDate,
        statusId: body.statusId ?? existing.statusId,
      }),
    };
    await client.patch<Row>(apiPath`/tasks/${existing.id}`, {
      ...body,
      title,
      customFields,
      version: existing.version,
    });
    const added = links?.length
      ? await appendLinks(client, existing.id, links, await loadLinks(client, existing.id))
      : [];
    return { action: 'updated', task: await readBack(client, existing.id, vocab), links: added };
  }, VERSIONED));
}
