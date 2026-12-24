/** Who a check may turn to when nobody it names can act: everybody who may. */
import { sql } from '@ordi/db';
import type { Permission } from '@ordi/shared';
import type { CheckReader } from './check';

/** The active people whose role grants every one of these permissions, the longest-standing first. */
export async function peopleWith(db: CheckReader, permissions: readonly Permission[]): Promise<string[]> {
  return (await db.execute(sql`
    select u.id from users u
    where u.is_active and u.actor_type = 'user' and ${permissions.length} = (
      select count(distinct rp.permission) from role_permissions rp where rp.role_id = u.role_id and rp.permission = any(${sql.param([...new Set(permissions)])}::text[]))
    order by u.created_at, u.id`) as unknown as { id: string }[]).map((r) => r.id);
}
