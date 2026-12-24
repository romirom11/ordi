/** The reminder rules of Settings → Finance, and that their preview is the letter a client gets. */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { getDb, schema } from '@ordi/db';
import { documentDate } from '@ordi/shared';
import { resetDb, seedRolesAndUsers, reqAs, json, setTestSmtp, userWith } from './helpers';
import { runReminders } from '../workers/scheduled';

let owner: ReturnType<typeof reqAs>;
beforeAll(async () => { await resetDb(); owner = reqAs((await seedRolesAndUsers()).owner!.cookie); });
beforeEach(async () => { await getDb().db.delete(schema.reminderRules); });
afterAll(async () => { await setTestSmtp(false); });

const add = async (offsetDays: number, extra = {}) => owner.post('/reminder-rules', { offsetDays, ...extra });
const list = async () => json(owner.get('/reminder-rules'));

describe('reminder rules', () => {
  it('come in the order of their days, with whether mail can go out', async () => {
    for (const d of [7, -3, 0]) expect((await add(d)).status).toBe(201);
    await setTestSmtp(false);
    const res = await list();
    expect(res.data.map((r: any) => [r.offsetDays, r.active])).toEqual([[-3, true], [0, true], [7, true]]);
    expect(res.mailConfigured).toBe(false);
    await setTestSmtp(true);
    expect((await list()).mailConfigured).toBe(true);
  });

  it('one a day: a second rule for the same day would never write', async () => {
    const { id } = await json(add(3));
    const { id: other } = await json(add(5));
    expect((await add(3)).status).toBe(422);
    expect((await owner.patch(`/reminder-rules/${other}`, { offsetDays: 3 })).status).toBe(422);
    expect((await owner.patch(`/reminder-rules/${id}`, { offsetDays: 3, active: false })).status).toBe(200);
    expect((await list()).data).toMatchObject([{ id, active: false }, { id: other, offsetDays: 5, active: true }]);
    expect((await add(4000)).status).toBe(400);
  });

  it('a change tied to the rule as it was read is refused once the rule has changed', async () => {
    const { id } = await json(add(7, { active: false }));
    const [seen] = (await list()).data;
    expect((await owner.patch(`/reminder-rules/${id}`, { offsetDays: -30 })).status).toBe(200);
    expect((await owner.patch(`/reminder-rules/${id}`, { active: true, expectedUpdatedAt: seen.updatedAt })).status).toBe(409);
    const [now] = (await list()).data;
    expect(now).toMatchObject({ offsetDays: -30, active: false });
    expect((await owner.patch(`/reminder-rules/${id}`, { active: true, expectedUpdatedAt: now.updatedAt })).status).toBe(200);
  });

  it('an unknown rule is a 404, and the rules take finance.settings', async () => {
    expect((await owner.patch('/reminder-rules/nope', { active: false })).status).toBe(404);
    expect((await owner.del('/reminder-rules/nope')).status).toBe(404);
    const writer = await userWith(['finance.read', 'finance.write']);
    for (const path of ['/reminder-rules', '/reminder-rules/preview']) expect((await writer.get(path)).status).toBe(403);
  });

  it('the preview reads as the letter that goes out, in the invoice’s language', async () => {
    const preview = await json(owner.get('/reminder-rules/preview'));
    await add(1);
    const { id: companyId } = await json(owner.post('/companies', { name: 'Late Payer', status: 'active', billingEmail: 'ap@late.test' }));
    const dueDate = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
    const { id } = await json(owner.post('/invoices', { companyId, issueDate: '2026-01-01', dueDate, currency: 'EUR', language: 'uk', items: [{ description: 'Work', quantity: 1, unitPrice: 1200 }] }));
    await owner.post(`/invoices/${id}/mark-sent`, {});
    await getDb().db.update(schema.invoices).set({ sentAt: new Date('2026-01-01T09:00:00Z') });
    await runReminders();
    const [letter] = await getDb().db.select().from(schema.emailDeliveries);
    const { number } = await json(owner.get(`/invoices/${id}`));
    const shown = preview.uk.after;
    const real = (s: string) => s.replace(/INV-\d{4}-0042/, number).replace(/15 червня \d{4} р\./, documentDate(dueDate, 'uk'));
    expect(letter!.subject).toBe(real(shown.subject));
    for (const part of [shown.heading, shown.body, shown.button, shown.note]) expect(letter!.body).toContain(real(part));
    expect(preview.en.before.body).not.toBe(preview.en.after.body);
  });
});
