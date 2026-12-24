/**
 * Project activity feed: the shared audit trail, worded for projects. The
 * rendering lives in EntityActivity – this file owns only the project wording
 * and the legacy query key that ProjectUpdates/ProjectDetail invalidate.
 */
import { EntityActivity } from '../EntityActivity';
import { useT, extendDict } from '../../lib/i18n';
import type { UserLite } from './pickers';

extendDict({
  en: {
    'projects.activity': 'Activity',
    'projects.activity.created': 'created the project',
    'projects.activity.updated': 'updated the project',
    'projects.activity.deleted': 'deleted the project',
    'projects.activity.member_added': 'added a member',
    'projects.activity.member_removed': 'removed a member',
    'projects.activity.milestone_added': 'added a milestone',
    'projects.activity.milestone_completed': 'completed a milestone',
    'projects.activity.update_posted': 'posted a project update',
    'projects.activity.budget_set': 'changed the budget',
    'projects.activity.budget_removed': 'removed the budget',
    'projects.activity.client_page_added': 'showed the project on the client\'s page',
    'projects.activity.client_page_removed': 'took the project off the client\'s page',
    'projects.activity.client_note_set': 'wrote a note for the client',
    'projects.activity.client_note_removed': 'removed the note for the client',
    'projects.activity.resource_added': 'added a resource',
    'projects.activity.resource_removed': 'removed a resource',
    'projects.activity.code_review_settings_updated': 'changed the code review settings',
    'projects.activity.code_review_requested': 'asked for a review of a pull request',
    'projects.activity.change_order_accepted': 'recorded that the client accepted change order {number}',
    'projects.activity.clientAccepted': 'The client accepted change order {number}',
    'projects.activity.code_review_sent_to_author': 'sent a review to the agent that wrote the pull request',
    'projects.activity.seeAll': 'See all',
    'projects.activity.collapse': 'Show less',
    'projects.activity.empty': 'No activity yet',
  },
  uk: {
    'projects.activity': 'Активність',
    'projects.activity.created': 'створює проєкт',
    'projects.activity.updated': 'оновлює проєкт',
    'projects.activity.deleted': 'видаляє проєкт',
    'projects.activity.member_added': 'додає учасника',
    'projects.activity.member_removed': 'прибирає учасника',
    'projects.activity.milestone_added': 'додає етап',
    'projects.activity.milestone_completed': 'завершує етап',
    'projects.activity.update_posted': 'публікує оновлення проєкту',
    'projects.activity.budget_set': 'змінює бюджет',
    'projects.activity.budget_removed': 'прибирає бюджет',
    'projects.activity.client_page_added': 'показує проєкт на сторінці клієнта',
    'projects.activity.client_page_removed': 'прибирає проєкт зі сторінки клієнта',
    'projects.activity.client_note_set': 'пише нотатку для клієнта',
    'projects.activity.client_note_removed': 'прибирає нотатку для клієнта',
    'projects.activity.resource_added': 'додає ресурс',
    'projects.activity.resource_removed': 'прибирає ресурс',
    'projects.activity.code_review_settings_updated': 'змінює налаштування код-ревʼю',
    'projects.activity.code_review_requested': 'просить перевірити пулреквест',
    'projects.activity.change_order_accepted': 'записує, що клієнт прийняв зміну {number}',
    'projects.activity.clientAccepted': 'Клієнт прийняв зміну до проєкту {number}',
    'projects.activity.code_review_sent_to_author': 'надсилає ревʼю агентові, який написав пулреквест',
    'projects.activity.seeAll': 'Показати все',
    'projects.activity.collapse': 'Згорнути',
    'projects.activity.empty': 'Активності поки немає',
  },
});

/** The change order an entry is about. */
const numberOf = (diff: Record<string, unknown>): string => String((diff.changeOrder as { to?: unknown } | undefined)?.to ?? '');

export function ProjectActivity({ projectId, users }: { projectId: string; users: UserLite[] }) {
  const t = useT();
  return (
    <EntityActivity
      entityType="project"
      entityId={projectId}
      users={users}
      title={t('projects.activity')}
      emptyLabel={t('projects.activity.empty')}
      labelFor={(action, diff) => t(`projects.activity.${action}`, action).replace('{number}', numberOf(diff))}
      byNobody={(action, diff) => (action === 'change_order_accepted' ? t('projects.activity.clientAccepted').replace('{number}', numberOf(diff)) : null)}
      queryKey={['project-audit', projectId]}
    />
  );
}
