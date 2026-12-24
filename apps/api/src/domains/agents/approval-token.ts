/**
 * The token an approved proposal's call runs with (run-as-person.ts) is the
 * approver's and is named after the proposal, so what the call writes can
 * still say who thought of it.
 */
import { getDb, schema, eq } from '@ordi/db';
import { ASSISTANT_CLIENT_LABEL } from '@ordi/shared';
import type { Actor } from '../../context';

const { agentProposals, users } = schema;

const NAMED = 'approved proposal ';

export const approvalTokenName = (proposalId: string): string => `${NAMED}${proposalId}`;

/** The agent, or the ordi assistant, whose proposal this call carries out; null for any other call. */
export async function proposedBy(actor: Pick<Actor, 'tokenPurpose' | 'tokenName'>): Promise<string | null> {
  if (actor.tokenPurpose !== 'approval' || !actor.tokenName?.startsWith(NAMED)) return null;
  const [by] = await getDb().db.select({ name: users.name, actorType: users.actorType })
    .from(agentProposals).innerJoin(users, eq(users.id, agentProposals.agentUserId))
    .where(eq(agentProposals.id, actor.tokenName.slice(NAMED.length)));
  // A person's own token proposes only through their assistant.
  return by ? (by.actorType === 'user' ? ASSISTANT_CLIENT_LABEL : by.name) : null;
}
