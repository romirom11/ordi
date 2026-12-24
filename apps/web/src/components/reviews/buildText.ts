/**
 * How a failed build of a pull request reads on screen (plan 2026-12-24-001,
 * U4, R32-R35): what became of it in one line, where the failure comes from,
 * and what to approve when ordi may not read it. Pure, so the rules are
 * unit-tested; the task page and the project's settings share them.
 */
import { BUILD_NOT_NEEDED_REASONS, docToText } from '@ordi/shared';
import { extendDict } from '../../lib/i18n';
import type { Build, ListedBuild, ListedReview } from '../../lib/reviews';
import { followUpLine } from './followUpText';
import { reviewLine } from './reviewText';

extendDict({
  en: {
    'builds.failed': 'Build failed',
    'builds.soon': 'The logs are read in a few minutes, together with anything else that fails.',
    'builds.queued': 'Waiting for the agent to start.',
    'builds.running': 'The agent is reading the logs.',
    'builds.notRead': 'Not explained. {reason}',
    'builds.notNeeded': 'No explanation needed. {reason}',
    'builds.brokeOff': 'The agent did not finish. {reason}',
    'builds.done': 'The agent has explained it.',
    'builds.unrelated': 'looks unrelated to the change',
    // Where the failure comes from, in the report itself.
    'builds.origin.change': 'Caused by this change',
    'builds.origin.flaky': 'Looks unrelated to the change: this check does not always give the same result',
    'builds.origin.infrastructure': 'Looks unrelated to the change: something around the code failed',
    'builds.origin.elsewhere': 'Looks unrelated to the change: the fault is elsewhere in the code or in a dependency',
    'builds.origin.unclear': 'Not clear whether the change caused it',
    'builds.confidence.high': 'the agent is sure',
    'builds.confidence.medium': 'the agent is fairly sure',
    'builds.confidence.low': 'the agent is guessing',
    // Why nobody read it.
    'builds.reason.recovered': 'The checks passed on another try.',
    'builds.reason.head_moved': 'A newer commit replaced this one.',
    'builds.reason.closed': 'The pull request was closed.',
    'builds.reason.draft': 'The pull request is a draft.',
    'builds.reason.switched_off': 'Explaining failed builds was switched off.',
    'builds.reason.no_repository': 'The repository no longer belongs to the project.',
    'builds.reason.no_agent': 'No agent is chosen in the project\'s code review settings.',
    'builds.reason.agent_disabled': 'The agent is switched off.',
    'builds.reason.agent_not_on_project': 'The agent is not a member of the project.',
    'builds.reason.wrong_runtime': 'The agent does not run on Claude Code.',
    'builds.reason.no_credential': 'The agent has no access to Claude.',
    'builds.reason.too_large': 'The change is larger than the project\'s limit.',
    'builds.reason.budget': 'The month\'s budget for code review was used up.',
    'builds.reason.forge_refused': 'The repository\'s host refused ordi access.',
    'builds.reason.fork_unsupported': 'It comes from a fork, and on Bitbucket those are not read.',
    'builds.reason.checks_not_readable': 'ordi may not see the checks of this repository.',
    'builds.reason.logs_not_readable': 'ordi may not read the logs of this repository.',
    'builds.reason.nothing_to_read': 'The checks do not say what went wrong; their own pages may.',
    // Why it broke off.
    'builds.reason.cancelled': 'It was cancelled.',
    'builds.reason.timeout': 'It ran out of time.',
    'builds.reason.max_turns': 'It reached its limit of steps.',
    'builds.reason.run_budget': 'It reached the limit per run.',
    'builds.reason.bad_output': 'Its answer could not be read.',
    'builds.reason.forge_error': 'The repository\'s host did not answer.',
    'builds.reason.secrets_unavailable': 'The project\'s secrets could not be loaded, so they could not be removed from the logs.',
    'builds.reason.run_failed': 'It stopped with an error; the log says which.',
    // Explained all the same.
    'builds.reason.task_not_told': 'The agent could not leave a comment on the task, so the explanation is only here.',
    'builds.reason.other': 'The reason was not recorded.',
    // What to approve.
    'builds.approve.github.checks': 'Give the GitHub App the permission “Checks: Read-only” and approve it for the account. Settings → Integrations shows both steps.',
    'builds.approve.github.logs': 'Give the GitHub App the permission “Actions: Read-only” and approve it for the account. Settings → Integrations shows both steps.',
    'builds.approve.bitbucket.checks': 'Make a Bitbucket token that may read repositories and pull requests, and connect the workspace again. Settings → Integrations lists the permissions.',
    'builds.approve.bitbucket.logs': 'Make a Bitbucket token that may also read pipelines (read:pipeline:bitbucket), and connect the workspace again. Settings → Integrations lists the permissions.',
    'builds.approve.other': 'The connection to the repository needs more permissions. Settings → Integrations says which.',
    'builds.approve.ask': 'Someone who manages integrations can do this.',
  },
  uk: {
    'builds.failed': 'Збірка впала',
    'builds.soon': 'Журнали буде прочитано за кілька хвилин, разом з усім, що впаде слідом.',
    'builds.queued': 'Чекає, доки агент почне.',
    'builds.running': 'Агент читає журнали.',
    'builds.notRead': 'Без пояснення. {reason}',
    'builds.notNeeded': 'Пояснення не потрібне. {reason}',
    'builds.brokeOff': 'Агент не закінчив. {reason}',
    'builds.done': 'Агент пояснив причину.',
    'builds.unrelated': 'схоже, зміни ні до чого',
    'builds.origin.change': 'Причина в цих змінах',
    'builds.origin.flaky': 'Схоже, зміни ні до чого: ця перевірка не завжди дає той самий результат',
    'builds.origin.infrastructure': 'Схоже, зміни ні до чого: збій стався не в коді, а навколо нього',
    'builds.origin.elsewhere': 'Схоже, зміни ні до чого: помилка в іншому місці коду або в залежності',
    'builds.origin.unclear': 'Незрозуміло, чи причина у змінах',
    'builds.confidence.high': 'агент упевнений',
    'builds.confidence.medium': 'агент майже впевнений',
    'builds.confidence.low': 'агент лише припускає',
    'builds.reason.recovered': 'З іншої спроби перевірки пройшли.',
    'builds.reason.head_moved': 'Цей коміт замінив новіший.',
    'builds.reason.closed': 'Пулреквест закрито.',
    'builds.reason.draft': 'Пулреквест іще чернетка.',
    'builds.reason.switched_off': 'Пояснення невдалих збірок вимкнули.',
    'builds.reason.no_repository': 'Репозиторій більше не належить до проєкту.',
    'builds.reason.no_agent': 'У налаштуваннях код-ревʼю проєкту не вибрано агента.',
    'builds.reason.agent_disabled': 'Агента вимкнено.',
    'builds.reason.agent_not_on_project': 'Агента немає серед учасників проєкту.',
    'builds.reason.wrong_runtime': 'Агент працює не на Claude Code.',
    'builds.reason.no_credential': 'Агент не має доступу до Claude.',
    'builds.reason.too_large': 'Зміни більші за обмеження проєкту.',
    'builds.reason.budget': 'Місячний бюджет на код-ревʼю вичерпано.',
    'builds.reason.forge_refused': 'Сервіс із репозиторієм відмовив ordi в доступі.',
    'builds.reason.fork_unsupported': 'Він із форка, а на Bitbucket такі не читаються.',
    'builds.reason.checks_not_readable': 'ordi не має права бачити перевірки цього репозиторію.',
    'builds.reason.logs_not_readable': 'ordi не має права читати журнали цього репозиторію.',
    'builds.reason.nothing_to_read': 'Перевірки не кажуть, що сталося; можливо, це видно на їхніх сторінках.',
    'builds.reason.cancelled': 'Запуск скасовано.',
    'builds.reason.timeout': 'Йому забракло часу.',
    'builds.reason.max_turns': 'Він вичерпав ліміт кроків.',
    'builds.reason.run_budget': 'Досягнуто ліміту на один запуск.',
    'builds.reason.bad_output': 'Його відповідь не вдалося прочитати.',
    'builds.reason.forge_error': 'Сервіс із репозиторієм не відповів.',
    'builds.reason.secrets_unavailable': 'Не вдалося завантажити секрети проєкту, щоб прибрати їх із журналів.',
    'builds.reason.run_failed': 'Він зупинився через помилку; яку саме, видно в журналі.',
    'builds.reason.task_not_told': 'Агент не зміг залишити коментар у задачі, тому пояснення є лише тут.',
    'builds.reason.other': 'Причину не записано.',
    'builds.approve.github.checks': 'Дайте GitHub App право «Checks: Read-only» і підтвердьте його для акаунта. Обидва кроки показано в Налаштуваннях → Інтеграції.',
    'builds.approve.github.logs': 'Дайте GitHub App право «Actions: Read-only» і підтвердьте його для акаунта. Обидва кроки показано в Налаштуваннях → Інтеграції.',
    'builds.approve.bitbucket.checks': 'Створіть токен Bitbucket із правом читати репозиторії й pull requests і підключіть воркспейс ще раз. Потрібні права перелічено в Налаштуваннях → Інтеграції.',
    'builds.approve.bitbucket.logs': 'Створіть токен Bitbucket, який може читати ще й pipelines (read:pipeline:bitbucket), і підключіть воркспейс ще раз. Потрібні права перелічено в Налаштуваннях → Інтеграції.',
    'builds.approve.other': 'Підключенню до репозиторію бракує прав. Яких саме, видно в Налаштуваннях → Інтеграції.',
    'builds.approve.ask': 'Це може зробити той, хто керує інтеграціями.',
  },
});

type T = (key: string, fallback?: string) => string;

const known = <V extends string>(list: readonly V[], value: string | null | undefined): value is V => (list as readonly (string | null | undefined)[]).includes(value);

/** Bitbucket names a commit by its first characters in some places. */
const sameCommit = (a: string, b: string) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

/** Whether an agent is on it: the logs wait to be read, or are being read. */
export const buildIsActive = (b: { status: string }): boolean => b.status === 'queued' || b.status === 'running';

/** Nobody had to look: the checks passed after all, or the commit no longer counts. */
export const notNeeded = (b: Pick<Build, 'status' | 'reason'>): boolean => b.status === 'skipped' && known(BUILD_NOT_NEEDED_REASONS, b.reason);

/** The failed build a pull request still has: of its present commit, while it is open, and one that somebody had to look at. */
export function currentBuild<B extends Pick<Build, 'status' | 'reason' | 'headSha'>>(pr: { state: string; headSha: string; lastBuild: B | null }): B | null {
  const b = pr.lastBuild;
  return b && pr.state === 'open' && sameCommit(b.headSha, pr.headSha) && !notNeeded(b) ? b : null;
}

/** Why it was not explained. A reason this build of the app does not know is never shown as a code. */
export const buildReason = (reason: string | null, t: T): string => t(`builds.reason.${reason}`, t('builds.reason.other'));

/** What became of a failed build, in one line that stands after "Build failed". `author`: the agent that wrote the pull request. */
export function buildLine(b: Pick<Build, 'status' | 'reason' | 'report' | 'followUp'>, author: string | null | undefined, t: T): string {
  const why = (key: string) => t(key).replace('{reason}', () => buildReason(b.reason, t));
  switch (b.status) {
    case 'waiting': return b.followUp?.status === 'waiting' ? followUpLine(b.followUp, author, t) : t('builds.soon');
    case 'queued': return t('builds.queued');
    case 'running': return t('builds.running');
    case 'done': return b.report ? plainLine(b.report.cause) : t('builds.done');
    case 'sent': return b.followUp ? followUpLine(b.followUp, author, t) : why('builds.notRead');
    case 'failed': return why('builds.brokeOff');
    default: return why(notNeeded(b) ? 'builds.notNeeded' : 'builds.notRead');
  }
}

/** What the agent wrote as one line of plain text: no markup, no picture, no link. */
export const plainLine = (markdown: string): string => docToText(reviewLine(markdown)).replace(/\s+/g, ' ').trim();

/** Worth knowing before the report is opened: the pull request is not to blame. */
export const looksUnrelated = (b: Pick<Build, 'report'>): boolean => known(['flaky', 'infrastructure', 'elsewhere'], b.report?.origin);

/** Where the failure comes from and how sure the agent is of it. */
export function originWords(r: { origin: string; confidence: string }, t: T): string {
  return [t(`builds.origin.${r.origin}`, t('builds.origin.unclear')), t(`builds.confidence.${r.confidence}`, '')].filter(Boolean).join(' · ');
}

/** Both rounds of the pull request's author are used, and its build still fails. */
export function buildNeedsDecision(b: Pick<Build, 'status' | 'reason' | 'followUp' | 'headSha'>, pr: { state: string; headSha: string }): boolean {
  return b.followUp?.status === 'needs_person' && pr.state === 'open' && !notNeeded(b) && sameCommit(b.headSha, pr.headSha);
}

/** What to approve so that ordi can read the next failed build; null when that is not what stopped it. */
export function whatToApprove(b: Pick<Build, 'reason'>, provider: string, t: T): string | null {
  const what = b.reason === 'checks_not_readable' ? 'checks' : b.reason === 'logs_not_readable' ? 'logs' : null;
  return what && t(`builds.approve.${provider}.${what}`, t('builds.approve.other'));
}

export type Latest = { kind: 'review'; at: string; review: ListedReview } | { kind: 'build'; at: string; build: ListedBuild };

/** The newest reviews and failed builds of a project together, as many as asked for of either. */
export function latestOf(reviews: readonly ListedReview[], builds: readonly ListedBuild[], limit: number): Latest[] {
  const at = (r: { finishedAt: string | null; createdAt: string }) => r.finishedAt ?? r.createdAt;
  return [
    ...reviews.map((review): Latest => ({ kind: 'review', at: at(review), review })),
    ...builds.map((build): Latest => ({ kind: 'build', at: at(build), build })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
}
