/**
 * A task named by id or by its ref ("ORD-12"), the way people and agents name
 * it. The ref is resolved once, at the edge; everything after it – reads,
 * includes, comments, writes – works with the canonical id, so no join ever
 * queries a foreign key with "ORD-12".
 */
import { getDb, schema, eq, and, isNull, sql } from '@ordi/db';
import type { Actor } from '../../context';
import { ApiException, err } from '../../lib/errors';
import { assertProjectRank } from '../../core/access';

const { tasks, projects } = schema;

/** A task ref: project key, dash, number. The key matches case-insensitively. */
const TASK_REF = /^([A-Za-z][A-Za-z0-9]*)-(\d{1,9})$/;

/**
 * A live task in a live project, by id or by ref, held to the caller's view
 * of its project at the given role. The task and its project's visibility come
 * back in one query, and the decision is made on them without another: a ref
 * that does not exist and one into a project closed to the caller cost the
 * same single round trip and answer the same "Task not found", so neither the
 * answer nor its timing tells whether a private task exists. Visible but
 * below the role: the project's 403, as assertProject gives it.
 */
export async function loadVisibleTask(actor: Actor, idOrRef: string, role: 'viewer' | 'member') {
  const { db } = getDb();
  const ref = TASK_REF.exec(idOrRef.trim());
  const [row] = await db.select({ task: tasks, visibility: projects.visibility }).from(tasks)
    .innerJoin(projects, and(eq(projects.id, tasks.projectId), isNull(projects.deletedAt)))
    .where(and(
      ref
        ? and(sql`upper(${projects.key}) = ${ref[1]!.toUpperCase()}`, eq(tasks.number, Number(ref[2])))
        : eq(tasks.id, idOrRef),
      isNull(tasks.deletedAt),
    ));
  if (!row) throw err.notFound('Task not found');
  try {
    assertProjectRank(actor, { id: row.task.projectId, visibility: row.visibility as 'workspace' | 'private' }, role);
  } catch (e) {
    if (e instanceof ApiException && e.code === 'not_found') throw err.notFound('Task not found');
    throw e;
  }
  return row.task;
}

/**
 * The canonical id of the task a route names by id or by ref. An id passes
 * through unchanged: the service loads and checks it as before. A ref is
 * looked up and held to the caller's view of its project here (loadVisibleTask),
 * so one they cannot open answers exactly like a ref that does not exist
 * ("Task not found"), never with the project's own not-found or a 403. The
 * service then checks the role the action needs, as it does for an id.
 */
export async function resolveTaskId(actor: Actor, idOrRef: string): Promise<string> {
  if (!TASK_REF.test(idOrRef.trim())) return idOrRef;
  return (await loadVisibleTask(actor, idOrRef, 'viewer')).id;
}
