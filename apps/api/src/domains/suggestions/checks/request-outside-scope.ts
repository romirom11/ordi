/**
 * A client asked for something the project's scope does not cover, or nobody
 * can tell (plan 2026-12-24-005, R19, R21). The project's lead is told while
 * the request is open and no person has decided, and also when a round of
 * revisions goes beyond the number agreed: that is said by the count.
 */
import { createHash } from 'node:crypto';
import { sql } from '@ordi/db';
import { changeOrderDraftPath, clientRequestPath, projectAccessRank, projectPath } from '@ordi/shared';
import { moduleEnabled } from '../../../core/modules';
import { standing } from '../../scope/rounds';
import { peopleAccess, projectVisibilities } from '../access';
import { defineCheck } from '../check';
import { peopleWith } from '../holders';
import { SCORE } from '../scores';
import { ago, clip, quote, say } from '../words';

interface Facts {
  requestId: string;
  projectId: string;
  project: string;
  verdict: 'outside' | 'unclear';
  /** Beyond the number of rounds agreed. */
  revision: { round: number; agreed: number } | null;
  text: string;
  requester: string | null;
  line: { kind: 'included' | 'excluded'; text: string } | null;
  receivedAt: string;
  /** The request as the card shows it: its answer is refused once it has changed. */
  version: number;
  /** This person may write quotes, and the project has a client to offer it to. */
  canOffer: boolean;
}

interface Row {
  id: string; project_id: string; project: string; lead_id: string | null; owner_id: string | null; verdict: 'outside' | 'unclear'; is_revision: boolean;
  round: number; agreed: number | null; title: string; text: string; requester: string | null; line_kind: 'included' | 'excluded' | null; line_text: string | null; created_at: string | Date; version: number; billable: boolean;
}

const NOW = standing(sql.raw('r'));

export const requestOutsideScope = defineCheck<Facts>({
  kind: 'request_outside_scope',
  modules: [],
  permissions: ['projects.read'],
  label: { en: 'Client request outside the scope', uk: 'Запит клієнта поза домовленостями' },
  hint: {
    en: 'A client asked for something that looks outside the project\'s scope, or it is not clear whether it is.',
    uk: 'Клієнт просить те, що, схоже, не входить у домовленості проєкту, або це не зрозуміло.',
  },
  events: { 'client_request.updated': (e) => [e.aggregateId], 'client_request.received': (e) => [e.aggregateId] },

  async find({ db, subjectIds }) {
    if (subjectIds && !subjectIds.length) return [];
    const rows = await db.execute(sql`
      select r.id, r.project_id, p.name as project, p.lead_id, c.owner_id, ${NOW.verdict} as verdict, r.is_revision, ${NOW.round} as round, s.revisions as agreed, r.title, r.text, r.requester, r.line_kind, r.line_text, r.created_at, r.version,
        p.company_id is not null and exists (select 1 from project_types pt where pt.id = p.project_type_id and pt.revenue_source = 'client_billing') as billable
      from client_requests r
      join projects p on p.id = r.project_id and p.deleted_at is null and p.status = 'active'
      left join companies c on c.id = p.company_id
      left join scopes s on s.project_id = r.project_id
      left join tasks t on t.id = r.task_id
      where r.status = 'open' and ${NOW.verdict} in ('outside', 'unclear') and (r.verdict_by = 'ai' or r.is_revision)
        and (r.source <> 'task' or t.deleted_at is null)
        and (r.source <> 'comment' or exists (select 1 from comments m where m.id = r.source_id and m.deleted_at is null))
        ${subjectIds ? sql`and r.id = any(${sql.param([...subjectIds])}::text[])` : sql``}
      order by r.id`) as unknown as Row[];
    if (!rows.length) return [];
    // For a project with nobody to run it: whoever could write the client a quote.
    const sellers = await peopleWith(db, ['projects.read', 'finance.write']);
    const finance = await moduleEnabled('finance');
    const access = await peopleAccess(db, [...rows.flatMap((r) => [r.lead_id, r.owner_id]), ...sellers]);
    const visibilities = await projectVisibilities(db, rows.map((r) => r.project_id));
    /** Who gets it: the first who works in the project, as the engine chooses. Only they are offered to price it. */
    const holderOf = (r: Row): string | undefined => [r.lead_id, r.owner_id, ...sellers].find((id): id is string => {
      const theirs = id && access.get(id);
      return !!theirs && theirs.permissions.has('projects.read') && projectAccessRank(theirs, { visibility: visibilities.get(r.project_id)!, projectId: r.project_id }) >= 2;
    });
    return rows.map((r) => {
      const text = [r.title, r.text.trim()].filter(Boolean).join(': ');
      const holder = holderOf(r);
      const may = holder && access.get(holder)!.permissions;
      return {
        subjectType: 'client_request', subjectId: r.id, projectId: r.project_id, projectRole: 'member' as const,
        people: [r.lead_id, r.owner_id, ...sellers],
        facts: {
          requestId: r.id, projectId: r.project_id, project: r.project, verdict: r.verdict,
          revision: r.is_revision ? { round: Number(r.round), agreed: r.agreed! } : null,
          text: clip(text, 140), requester: r.requester, line: r.line_text && r.line_kind ? { kind: r.line_kind, text: clip(r.line_text, 140) } : null,
          receivedAt: new Date(r.created_at).toISOString(), version: Number(r.version),
          canOffer: finance && r.billable && r.verdict === 'outside' && !!may && may.has('finance.read') && may.has('finance.write'),
        },
        // Another text, or another verdict on the same one, is news.
        fingerprint: `${r.is_revision ? 'revision' : r.verdict}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`,
        score: r.verdict === 'outside' ? SCORE.requestOutsideScope : SCORE.requestUnclear,
      };
    });
  },

  describe(f, ctx) {
    const href = clientRequestPath(f.projectId, f.requestId);
    const line = f.line && quote(f.line.text, ctx.locale);
    return {
      title: f.revision
        ? say(ctx, { en: `Revisions beyond the ${f.revision.agreed} agreed: ${f.project}`, uk: `Правки понад домовлені ${f.revision.agreed}: ${f.project}` })
        : f.verdict === 'outside'
          ? say(ctx, { en: `Looks outside the scope: ${f.project}`, uk: `Схоже, поза домовленостями: ${f.project}` })
          : say(ctx, { en: `In the scope or not? ${f.project}`, uk: `Входить у домовленості чи ні? ${f.project}` }),
      href,
      reasons: [
        { text: [f.requester ? clip(f.requester, 40) : null, quote(f.text, ctx.locale), ago(f.receivedAt, ctx)].filter(Boolean).join(' · '), href },
        ...(f.revision
          ? [{ text: say(ctx, { en: `Round ${f.revision.round}, ${f.revision.agreed} agreed`, uk: `Раунд ${f.revision.round}, домовлено про ${f.revision.agreed}` }), href }]
          : line
            ? [{ text: f.line!.kind === 'excluded' ? say(ctx, { en: `Not included: ${line}`, uk: `Не входить: ${line}` }) : say(ctx, { en: `Included: ${line}`, uk: `Входить: ${line}` }), href }]
            : []),
      ],
      actions: [
        f.canOffer
          ? { id: 'change_order', label: say(ctx, { en: 'Prepare a change order', uk: 'Підготувати зміну' }), href: changeOrderDraftPath(f.projectId, f.requestId) }
          : { id: 'open', label: say(ctx, { en: 'Open the request', uk: 'Відкрити запит' }), href },
        {
          id: 'inside', label: say(ctx, { en: 'It is in the scope', uk: 'Це в межах домовленостей' }), tool: 'set_request_verdict',
          args: () => ({ requestId: f.requestId, verdict: 'inside', basis: 'person', expectedVersion: f.version }),
          done: () => ({ text: say(ctx, { en: `The request in ${f.project} counts as part of the scope.`, uk: `Запит у проєкті ${quote(f.project, 'uk')} вважається частиною домовленостей.` }), href: projectPath(f.projectId) }),
        },
      ],
    };
  },
});
