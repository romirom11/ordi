/**
 * request_outside_scope (plan 2026-12-24-005, U3, R19, R21): which requests
 * it speaks of, to whom, and that "it is in the scope" is the person's word.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, schema } from '@ordi/db';
import { changeOrderDraftPath, clientRequestPath } from '@ordi/shared';
import { ulid } from 'ulid';
import { requestOutsideScope as check } from '../domains/suggestions/checks/request-outside-scope';
import { SCORE } from '../domains/suggestions/scores';
import { accept, cardOf, daysAgo, db, found, foundIds, idOf, listening, listOf, pass, start } from './suggestions-helpers';

const server = listening();
beforeAll(() => server.start());
afterAll(() => server.stop());

let projectId: string;
let companyId: string;

beforeEach(async () => {
  await start(check);
  companyId = ulid();
  await db().insert(schema.companies).values({ id: companyId, name: 'Smile', status: 'active', ownerId: idOf('sales') } as any);
  const [type] = await db().select().from(schema.projectTypes).where(eq(schema.projectTypes.requiresClient, true));
  projectId = ulid();
  await db().insert(schema.projects).values({ id: projectId, name: 'Clinic site', key: 'CLI', projectTypeId: type!.id, companyId, leadId: idOf('manager'), status: 'active' } as any);
  await db().insert(schema.scopes).values({ id: ulid(), projectId, revisions: 1, createdBy: idOf('owner') });
});

let minute = 0;
async function request(over: Partial<typeof schema.clientRequests.$inferInsert> = {}): Promise<string> {
  const id = ulid();
  await db().insert(schema.clientRequests).values({
    id, projectId, source: 'manual', sourceId: id, title: '', text: 'Please write the texts for About us', requester: 'Olena', verdict: 'outside', verdictBy: 'ai',
    lineKind: 'excluded', lineText: 'Copywriting', reason: 'Not included.', checkedAt: new Date(daysAgo(1).getTime() + ++minute * 60_000), createdAt: daysAgo(1), ...over,
  });
  return id;
}

describe('request_outside_scope', () => {
  it('speaks of what looks outside, lower of what is not clear, and of nothing decided, inside or not compared', async () => {
    const [outside, unclear] = [await request(), await request({ verdict: 'unclear', lineKind: null, lineText: null })];
    await request({ verdict: 'inside' });
    await request({ verdict: null, verdictBy: null });
    await request({ verdictBy: 'person' });
    await request({ verdict: 'not_a_request' });
    for (const status of ['accepted', 'declined', 'change_order']) await request({ status });
    expect((await found(check)).map((m) => [m.subjectId, m.score]).sort()).toEqual([[outside, SCORE.requestOutsideScope], [unclear, SCORE.requestUnclear]].sort());
    expect(SCORE.requestUnclear).toBeLessThan(50);
    await db().update(schema.projects).set({ status: 'completed' }).where(eq(schema.projects.id, projectId));
    expect(await foundIds(check)).toEqual([]);
  });

  it('R21: a round beyond the number agreed is said by the count, until one is taken back', async () => {
    const first = await request({ isRevision: true, verdict: 'inside', verdictBy: 'person' });
    const second = await request({ isRevision: true, verdict: 'inside', verdictBy: 'person', lineKind: null, lineText: null, reason: null });
    const card = await cardOf('manager');
    expect(card.title).toBe('Revisions beyond the 1 agreed: Clinic site');
    expect(card.reasons[1]!.text).toBe('Round 2, 1 agreed');
    expect(await foundIds(check)).toEqual([second]);
    await db().update(schema.clientRequests).set({ isRevision: false }).where(eq(schema.clientRequests.id, first));
    expect(await foundIds(check)).toEqual([]);
  });

  it('goes to the lead; without one, to the client\'s owner; without either, to who may write a quote', async () => {
    const id = await request();
    const card = await cardOf('manager');
    expect(card).toMatchObject({ title: 'Looks outside the scope: Clinic site', href: clientRequestPath(projectId, id) });
    expect(card.reasons.map((r) => r.text)).toEqual([expect.stringMatching(/^Olena · .Please write the texts for About us. · /), expect.stringMatching(/^Not included: .Copywriting.$/)]);
    // The lead may write quotes: the paid change is the first way out, and the title still opens the request.
    expect(card.actions.map((a) => [a.id, a.href])).toEqual([['change_order', changeOrderDraftPath(projectId, id)], ['inside', null]]);
    for (const other of ['sales', 'guest', 'member'] as const) expect(await listOf(other)).toEqual([]);
    const first = async () => (await found(check))[0]!.people.filter(Boolean)[0];
    await db().update(schema.projects).set({ leadId: null }).where(eq(schema.projects.id, projectId));
    expect(await first()).toBe(idOf('sales'));
    await db().update(schema.companies).set({ ownerId: null }).where(eq(schema.companies.id, companyId));
    const writers = (await found(check))[0]!.people.filter(Boolean);
    expect(writers).toContain(idOf('owner'));
    expect(writers).not.toContain(idOf('member'));
  });

  it('"it is in the scope" is the word of the person who clicked', async () => {
    const id = await request();
    const card = await cardOf('manager');
    // Not of a request that changed after the card was read.
    await db().update(schema.clientRequests).set({ text: 'Please write all the texts' }).where(eq(schema.clientRequests.id, id));
    await expect(accept('manager', card, { action: 'inside' })).rejects.toThrow();
    await accept('manager', await cardOf('manager'), { action: 'inside' });
    const [row] = await db().select().from(schema.clientRequests).where(eq(schema.clientRequests.id, id));
    expect(row).toMatchObject({ verdict: 'inside', verdictBy: 'person', decidedBy: idOf('manager'), status: 'accepted' });
    await pass();
    expect(await listOf('manager')).toEqual([]);
  });
});
