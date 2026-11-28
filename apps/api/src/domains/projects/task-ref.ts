/**
 * A task named by id or by its ref ("ORD-12"), the way people and agents name
 * it. The ref is resolved once, at the edge; everything after it – reads,
 * includes, comments, writes – works with the canonical id, so no join ever
 * queries a foreign key with "ORD-12".
 */
import { getDb, schema, eq, and, isNull, sql } from '@ordi/db';
import type { Actor } from '../../context';
import { ApiException, err } from '../../lib/errors';
import { assertProject } from '../../core/access';

const { tasks, projects } = schema;

/** A task ref: project key, dash, number. The key matches case-insensitively. */
const TASK_REF = /^([A-Za-z][A-Za-z0-9]*)-(\d{1,9})$/;

/**
 * A live task by id or by ref. Visibility is checked by the caller
 * (assertTaskProject): a ref into a project closed to them reads as not
 * found, like an id does.
 */
export async function loadLiveTask(idOrRef: string) {
  const { db } = getDb();
  const ref = TASK_REF.exec(idOrRef.trim());
  const [task] = ref
    ? await db.select({ task: tasks }).from(tasks)
      .innerJoin(projects, and(eq(projects.id, tasks.projectId), isNull(projects.deletedAt)))
      .where(and(sql`upper(${projects.key}) = ${ref[1]!.toUpperCase()}`, eq(tasks.number, Number(ref[2])), isNull(tasks.deletedAt)))
      .then((rows) => rows.map((r) => r.task))
    : await db.select().from(tasks).where(and(eq(tasks.id, idOrRef), isNull(tasks.deletedAt)));
  if (!task) throw err.notFound('Task not found');
  return task;
}

/**
 * The task's project at the given role, read as the task: someone outside a
 * private project learns nothing from a ref, not even that the task exists.
 */
export async function assertTaskProject(actor: Actor, task: { projectId: string }, role: 'viewer' | 'member'): Promise<void> {
  try {
    await assertProject(actor, task.projectId, role);
  } catch (e) {
    if (e instanceof ApiException && e.code === 'not_found') throw err.notFound('Task not found');
    throw e;
  }
}

/**
 * The canonical id of the task a route names by id or by ref. An id passes
 * through unchanged: the service loads and checks it as before. A ref is
 * looked up and held to the caller's view of its project here, so one they
 * cannot open answers exactly like a ref that does not exist ("Task not
 * found"), never with the project's own not-found or a 403. The service then
 * checks the role the action needs, as it does for an id.
 */
export async function resolveTaskId(actor: Actor, idOrRef: string): Promise<string> {
  if (!TASK_REF.test(idOrRef.trim())) return idOrRef;
  const task = await loadLiveTask(idOrRef);
  await assertTaskProject(actor, task, 'viewer');
  return task.id;
}
