/**
 * A deal was won and has no project (plan 2026-12-24-003, AE1, AE2): its owner
 * is offered to create one, linked to the deal and its client in the same call.
 */
import { sql } from '@ordi/db';
import { dealPath, freeProjectKey, projectPath, projectSetupPath } from '@ordi/shared';
import { clientProjectTypeId, projectKeysInUse } from '../../projects/new-project';
import { defineCheck } from '../check';
import { SCORE } from '../scores';
import { ago, money, say } from '../words';

/** A deal won longer ago than this without a project was a decision, not an oversight. */
const MAX_AGE_DAYS = 60;

interface Facts {
  dealId: string;
  title: string;
  company: string;
  amount: string | null;
  currency: string;
  wonAt: string;
  /** The type and key the project gets: a client type when there is one, and a key no live project has. */
  projectTypeId: string;
  projectKey: string;
}

interface Row {
  id: string; title: string; amount: string | null; currency: string; owner_id: string | null; created_by: string | null;
  company: string; company_owner_id: string | null; won_at: string | Date; won_event: string | null;
}

export const dealWonNoProject = defineCheck<Facts>({
  kind: 'deal_won_no_project',
  modules: ['crm'],
  permissions: ['crm.read', 'deals.read', 'deals.write', 'projects.create'],
  label: { en: 'Won deal without a project', uk: 'Виграна угода без проєкту' },
  hint: {
    en: 'A deal was won, and no project is linked to it.',
    uk: 'Угоду виграно, а проєкту до неї немає.',
  },
  events: {
    'deal.won': (e) => [e.aggregateId],
    'deal.stage_changed': (e) => [e.aggregateId],
    'project.created': (e) => [e.payload?.dealId],
  },

  async find({ db, now, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    // Won when it last moved to the stage it is in; one made in a won stage was won then. Never updated_at: any edit moves it.
    const rows = await db.execute(sql`
      select d.id, d.title, d.amount, d.currency, d.owner_id, d.created_by,
        c.name as company, c.owner_id as company_owner_id,
        coalesce(won.at, d.created_at) as won_at, won.id as won_event
      from deals d
      join deal_stages s on s.id = d.stage_id and s.is_won
      join companies c on c.id = d.company_id and c.deleted_at is null
      left join lateral (
        select a.id, a.created_at as at from activity_log a
        where a.entity_type = 'deal' and a.entity_id = d.id and a.action = 'stage_changed'
          and a.diff->'stageId'->>'to' = d.stage_id
        order by a.created_at desc, a.id desc limit 1
      ) won on true
      where d.deleted_at is null and d.project_id is null
        and coalesce(won.at, d.created_at) > ${new Date(now.getTime() - MAX_AGE_DAYS * 86_400_000).toISOString()}::timestamptz
        ${subjectIds ? sql`and d.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
      order by d.id`) as unknown as Row[];
    if (!rows.length) return [];

    const [typeId, taken] = [await clientProjectTypeId(db), await projectKeysInUse(db)];
    if (!typeId) return [];

    return rows.map((r) => ({
      subjectType: 'deal',
      subjectId: r.id,
      people: [r.owner_id, r.company_owner_id, r.created_by],
      facts: {
        dealId: r.id, title: r.title, company: r.company, amount: r.amount, currency: r.currency,
        wonAt: new Date(r.won_at).toISOString(), projectTypeId: typeId, projectKey: freeProjectKey([r.company, r.title], taken),
      },
      // Lost and won again is news; an edit of the deal is not.
      fingerprint: `won:${r.won_event ?? 'created'}`,
      score: SCORE.dealWonNoProject,
    }));
  },

  describe(f, ctx) {
    const amount = f.amount && Number(f.amount) > 0 ? money(f.amount, f.currency, ctx.locale) : null;
    const won = ago(f.wonAt, ctx);
    return {
      title: say(ctx, { en: `Deal won, no project yet: ${f.title}`, uk: `Угоду виграно, проєкту ще немає: ${f.title}` }),
      href: dealPath(f.dealId),
      reasons: [{
        text: [f.company, amount, say(ctx, { en: `won ${won}`, uk: `виграно ${won}` })].filter(Boolean).join(' · '),
        href: dealPath(f.dealId),
      }],
      actions: [{
        id: 'set_up', label: say(ctx, { en: 'Set up the project', uk: 'Створити проєкт' }), href: projectSetupPath(f.dealId),
      }, {
        // Name, client and link only, for whoever wants no questions.
        id: 'create_project',
        label: say(ctx, { en: 'Create an empty one', uk: 'Створити порожній' }),
        tool: 'create_project',
        fields: [
          { key: 'name', kind: 'text', label: say(ctx, { en: 'Project name', uk: 'Назва проєкту' }), value: f.title },
          { key: 'key', kind: 'text', label: say(ctx, { en: 'Key, 2 to 5 Latin letters', uk: 'Ключ, 2–5 латинських літер' }), value: f.projectKey },
        ],
        args: (v) => ({ name: v.name, key: v.key!.toUpperCase(), type: f.projectTypeId, dealId: f.dealId }),
        done: (result, v) => ({
          text: say(ctx, { en: `Project ${v.key!.toUpperCase()} created.`, uk: `Проєкт ${v.key!.toUpperCase()} створено.` }),
          href: result?.project?.id ? projectPath(result.project.id) : undefined,
        }),
      }],
    };
  },
});
