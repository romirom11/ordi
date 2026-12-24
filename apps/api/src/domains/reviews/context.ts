/**
 * What a review is told about the task and the team's knowledge (plan
 * 2026-12-24-001, R17). The review and its log are read by everyone on the
 * project, so nothing goes in that some of them could not open.
 */
import { getDb, schema, eq, and, desc, inArray, isNull, sql } from '@ordi/db';
import { docToText, REVIEW_PAGE_LIMIT, REVIEW_TASK_COMMENTS, type ReviewPage, type ReviewTask } from '@ordi/shared';
import { loadRolePermissions } from '../../core/rbac';
import { authorsOf } from '../agents/prompt';
import { redactPastedSecrets } from '../agents/pasted-secrets';

const { tasks, projects, comments, users, roles, projectMembers, taskLinks, kbPages, kbSpaces } = schema;

const MAX_PAGES = 5;

const text = (doc: unknown) => redactPastedSecrets(docToText(doc));

/** The task as the brief quotes it: its latest comments, without what people pasted by mistake. */
export async function reviewTask(taskId: string, ref: string): Promise<ReviewTask | null> {
  const { db } = getDb();
  const [task] = await db.select().from(tasks).where(and(eq(tasks.id, taskId), isNull(tasks.deletedAt)));
  if (!task) return null;
  const rows = (await db.select({ body: comments.body, authorId: comments.authorId, author: users.name, createdAt: comments.createdAt })
    .from(comments).leftJoin(users, eq(users.id, comments.authorId))
    .where(and(eq(comments.taskId, taskId), isNull(comments.deletedAt)))
    // One more than is shown: the brief says when there are older ones.
    .orderBy(desc(comments.createdAt), desc(comments.id)).limit(REVIEW_TASK_COMMENTS + 1)).reverse();
  const authors = await authorsOf(task.projectId, rows.flatMap((c) => (c.authorId ? [c.authorId] : [])));
  return {
    ref, title: redactPastedSecrets(task.title), description: text(task.description),
    comments: rows.map((c) => ({
      author: c.author ? redactPastedSecrets(c.author) : null, authorKind: (c.authorId ? authors.get(c.authorId)?.kind : null) ?? 'unknown',
      written: c.createdAt.toISOString(), body: text(c.body),
    })),
  };
}

/** Whether everyone who can open the project may read the knowledge base's shared spaces. */
async function projectReadsKnowledgeBase(projectId: string): Promise<boolean> {
  const { db } = getDb();
  const [project] = await db.select({ visibility: projects.visibility }).from(projects).where(eq(projects.id, projectId));
  const people = await db.select({ id: users.id, roleId: users.roleId }).from(users).innerJoin(roles, eq(roles.id, users.roleId))
    .where(and(eq(users.isActive, true), eq(users.actorType, 'user')));
  const members = new Set((await db.select({ userId: projectMembers.userId }).from(projectMembers).where(eq(projectMembers.projectId, projectId))).map((m) => m.userId));
  const permissions = new Map<string, Set<string>>();
  for (const roleId of new Set(people.map((p) => p.roleId))) permissions.set(roleId, await loadRolePermissions(roleId));
  return people.every((p) => {
    const can = permissions.get(p.roleId)!;
    const opens = members.has(p.id) || (project?.visibility === 'workspace' && can.has('projects.read'));
    return !opens || can.has('kb.read');
  });
}

/** Words worth searching for, from the titles of the task and the pull request. */
export function searchWords(...titles: string[]): string[] {
  const words = titles.join(' ').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  return [...new Set(words)].slice(0, 12);
}

/**
 * Up to five pages: those the task links, then the best matches in the
 * project's own spaces. Published and open to the whole project only.
 */
export async function reviewPages(projectId: string, taskId: string | null, task: ReviewTask | null, pullRequestTitle: string): Promise<ReviewPage[]> {
  const { db } = getDb();
  const open = and(eq(kbPages.published, true), eq(kbPages.visibility, 'public'), eq(kbPages.isTemplate, false), isNull(kbPages.deletedAt), isNull(kbSpaces.deletedAt));
  const columns = { id: kbPages.id, title: kbPages.title, body: kbPages.body, projectId: kbSpaces.projectId, space: kbSpaces.visibility };
  const found: Array<{ id: string; title: string; body: unknown }> = [];

  if (task && taskId) {
    const links = await db.select({ url: taskLinks.url }).from(taskLinks).where(eq(taskLinks.taskId, taskId));
    const everything = [task.description, ...task.comments.map((c) => c.body), ...links.map((l) => l.url)].join('\n');
    const ids = [...new Set([...everything.matchAll(/\/kb\/[0-9A-HJKMNP-TV-Z]{26}\/([0-9A-HJKMNP-TV-Z]{26})/g)].map((m) => m[1]!))].slice(0, 20);
    if (ids.length) {
      const rows = await db.select(columns).from(kbPages).innerJoin(kbSpaces, eq(kbSpaces.id, kbPages.spaceId)).where(and(open, inArray(kbPages.id, ids)));
      const shared = rows.some((r) => !r.projectId) && await projectReadsKnowledgeBase(projectId);
      const readable = rows.filter((r) => r.projectId === projectId || (!r.projectId && r.space === 'workspace' && shared));
      found.push(...ids.flatMap((id) => readable.filter((r) => r.id === id)));
    }
  }
  const words = searchWords(task?.title ?? '', pullRequestTitle);
  if (found.length < MAX_PAGES && words.length) {
    const query = sql`to_tsquery('simple', ${words.map((w) => `${w}:*`).join(' | ')})`;
    const vector = sql`${sql.identifier('kb_pages')}.search_vector`;
    const rows = await db.select(columns).from(kbPages).innerJoin(kbSpaces, eq(kbSpaces.id, kbPages.spaceId))
      .where(and(open, eq(kbSpaces.projectId, projectId), sql`${vector} @@ ${query}`)).orderBy(desc(sql`ts_rank(${vector}, ${query})`)).limit(MAX_PAGES * 2);
    found.push(...rows.filter((r) => !found.some((f) => f.id === r.id)));
  }
  return found.slice(0, MAX_PAGES).map((p) => ({ title: redactPastedSecrets(p.title), text: text(p.body).slice(0, REVIEW_PAGE_LIMIT + 1) })).filter((p) => p.text.trim());
}
