/**
 * Strings of the tomorrow digest (plan 2026-11-30-001, U8): its row in the
 * bell and its setting. Imported for its side effect, like ./planI18n.ts.
 */
import { extendDict } from '../../lib/i18n';

extendDict({
  en: {
    'content.digest.summary': '{total} planned, {notApproved} not approved',
    'content.digest.allApproved': '{total} planned, all approved',
    'content.digest.more': '+{n} more',
    'content.digest.blocked': 'Blocked',
    'content.digest.zone': 'Times in {zone}',
    'settings.contentDigest': 'Tomorrow digest',
    'settings.contentDigestDesc': 'Once a day, everyone who approves in a brand, or is assigned a publication tomorrow, gets tomorrow\'s publications in their notifications, with anything not approved flagged.',
    'settings.digestHourLabel': 'Sent at',
    'settings.digestHourHint': 'In the workspace time zone, {zone}.',
    'settings.digestZoneLink': 'Change it',
  },
  uk: {
    'content.digest.summary': 'Заплановано: {total}, не погоджено: {notApproved}',
    'content.digest.allApproved': 'Заплановано: {total}, усі погоджено',
    'content.digest.more': 'Ще {n}',
    'content.digest.blocked': 'Заблоковано',
    'content.digest.zone': 'Час за поясом {zone}',
    'settings.contentDigest': 'Дайджест на завтра',
    'settings.contentDigestDesc': 'Раз на день кожен, хто погоджує в бренді або має публікацію на завтра, отримує в нотифікаціях публікації на завтра; непогоджені позначено.',
    'settings.digestHourLabel': 'Надсилати о',
    'settings.digestHourHint': 'За часовим поясом робочого простору, {zone}.',
    'settings.digestZoneLink': 'Змінити',
  },
});
