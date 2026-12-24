/**
 * How a review of a pull request reads on screen: its status and its reason
 * in words, what a refusal means, and its text as a document. Pure, so the
 * rules are unit-tested; the task page and the project's settings share them.
 */
import { markdownInline, markdownToDoc } from '@ordi/shared';
import { extendDict } from '../../lib/i18n';
import type { CodeReviewAgent, Review } from '../../lib/reviews';

extendDict({
  en: {
    'reviews.status.queued': 'Queued',
    'reviews.status.running': 'Reviewing',
    'reviews.status.done': 'Reviewed',
    'reviews.status.skipped': 'Not reviewed',
    'reviews.status.failed': 'Broke off',
    // Why there was no review, or it broke off.
    'reviews.reason.no_repository': 'The repository no longer belongs to the project.',
    'reviews.reason.no_agent': 'No agent is chosen to review.',
    'reviews.reason.agent_disabled': 'The agent is switched off.',
    'reviews.reason.agent_not_on_project': 'The agent is not a member of the project.',
    'reviews.reason.wrong_runtime': 'The agent does not run on Claude Code.',
    'reviews.reason.no_credential': 'The agent has no access to Claude.',
    'reviews.reason.too_large': 'The change is larger than the project\'s limit.',
    'reviews.reason.budget': 'The month\'s budget for reviews was used up.',
    'reviews.reason.closed': 'The pull request was closed.',
    'reviews.reason.draft': 'The pull request became a draft.',
    'reviews.reason.forge_refused': 'The repository\'s host refused ordi access.',
    'reviews.reason.forge_error': 'The repository\'s host did not answer.',
    'reviews.reason.fork_unsupported': 'It comes from a fork, and on Bitbucket those are not reviewed.',
    'reviews.reason.cancelled': 'It was cancelled.',
    'reviews.reason.timeout': 'The agent ran out of time.',
    'reviews.reason.max_turns': 'The agent reached its limit of steps.',
    'reviews.reason.run_budget': 'It reached the limit per review.',
    'reviews.reason.bad_output': 'The agent\'s answer could not be read.',
    'reviews.reason.run_failed': 'The agent stopped with an error; the log says which.',
    'reviews.reason.other': 'The reason was not recorded.',
    // Why a finished review is not on the pull request.
    'reviews.notPosted.nothing_new': 'Nothing new since the last review, so nothing was posted.',
    'reviews.notPosted.closed': 'Not posted: the pull request was closed meanwhile.',
    'reviews.notPosted.became_public': 'Not posted: the repository became public meanwhile.',
    'reviews.notPosted.no_repository': 'Not posted: the repository no longer belongs to the project.',
    'reviews.notPosted.forge_refused': 'Not posted: the repository\'s host refused it.',
    'reviews.notPosted.forge_error': 'Not posted: the repository\'s host did not answer.',
    'reviews.notPosted.other': 'Not posted: the reason was not recorded.',
    // Why the reviewer cannot be asked.
    'reviews.refused.gone': 'The agent that reviews here is no longer a member of the project.',
    'reviews.refused.policy': 'You cannot give work to the agent that reviews here.',
    // Asking for one.
    'reviews.ask': 'Review',
    'reviews.askAgain': 'Review again',
    'reviews.askedQueued': 'The review is queued',
    'reviews.askedSkipped': 'Not reviewed. {reason}',
    'reviews.activeAlready': 'A review of this pull request is already going.',
    'reviews.problem.no_agent': 'No agent reviews pull requests here yet. A project admin chooses one in the project settings.',
    'reviews.problem.closed': 'The pull request is closed.',
    'reviews.problem.forge_refused': 'The repository\'s host did not show this pull request to ordi.',
    'reviews.problem.forge_error': 'The repository\'s host does not answer. Try again in a moment.',
    'reviews.problem.not_found': 'No repository of this project has that pull request.',
    'reviews.problem.forbidden': 'You cannot give work to the agent that reviews here.',
    'reviews.problem.url': 'Paste the address of the pull request\'s page.',
  },
  uk: {
    'reviews.status.queued': 'У черзі',
    'reviews.status.running': 'Перевіряється',
    'reviews.status.done': 'Перевірено',
    'reviews.status.skipped': 'Не перевірено',
    'reviews.status.failed': 'Перервано',
    'reviews.reason.no_repository': 'Репозиторій більше не належить до проєкту.',
    'reviews.reason.no_agent': 'Не вибрано агента для ревʼю.',
    'reviews.reason.agent_disabled': 'Агента вимкнено.',
    'reviews.reason.agent_not_on_project': 'Агента немає серед учасників проєкту.',
    'reviews.reason.wrong_runtime': 'Агент працює не на Claude Code.',
    'reviews.reason.no_credential': 'Агент не має доступу до Claude.',
    'reviews.reason.too_large': 'Зміни більші за обмеження проєкту.',
    'reviews.reason.budget': 'Місячний бюджет на ревʼю вичерпано.',
    'reviews.reason.closed': 'Пулреквест закрито.',
    'reviews.reason.draft': 'Пулреквест повернули в чернетки.',
    'reviews.reason.forge_refused': 'Сервіс із репозиторієм відмовив ordi в доступі.',
    'reviews.reason.forge_error': 'Сервіс із репозиторієм не відповів.',
    'reviews.reason.fork_unsupported': 'Він із форка, а на Bitbucket такі не перевіряються.',
    'reviews.reason.cancelled': 'Ревʼю скасовано.',
    'reviews.reason.timeout': 'Агентові забракло часу.',
    'reviews.reason.max_turns': 'Агент вичерпав ліміт кроків.',
    'reviews.reason.run_budget': 'Досягнуто ліміту на одне ревʼю.',
    'reviews.reason.bad_output': 'Відповідь агента не вдалося прочитати.',
    'reviews.reason.run_failed': 'Агент зупинився через помилку; яку саме, видно в журналі.',
    'reviews.reason.other': 'Причину не записано.',
    'reviews.notPosted.nothing_new': 'Від минулого ревʼю нічого нового, тому нічого не опубліковано.',
    'reviews.notPosted.closed': 'Не опубліковано: пулреквест тим часом закрили.',
    'reviews.notPosted.became_public': 'Не опубліковано: репозиторій тим часом став публічним.',
    'reviews.notPosted.no_repository': 'Не опубліковано: репозиторій більше не належить до проєкту.',
    'reviews.notPosted.forge_refused': 'Не опубліковано: сервіс із репозиторієм відмовив.',
    'reviews.notPosted.forge_error': 'Не опубліковано: сервіс із репозиторієм не відповів.',
    'reviews.notPosted.other': 'Не опубліковано: причину не записано.',
    'reviews.refused.gone': 'Агент, який тут перевіряє, більше не учасник проєкту.',
    'reviews.refused.policy': 'Ви не можете давати роботу агентові, який робить тут ревʼю.',
    'reviews.ask': 'Перевірити',
    'reviews.askAgain': 'Перевірити ще раз',
    'reviews.askedQueued': 'Ревʼю в черзі',
    'reviews.askedSkipped': 'Не перевірено. {reason}',
    'reviews.activeAlready': 'Ревʼю цього пулреквеста вже триває.',
    'reviews.problem.no_agent': 'Тут іще немає агента для ревʼю. Його вибирає адмін проєкту в налаштуваннях проєкту.',
    'reviews.problem.closed': 'Пулреквест закрито.',
    'reviews.problem.forge_refused': 'Сервіс із репозиторієм не показав ordi цей пулреквест.',
    'reviews.problem.forge_error': 'Сервіс із репозиторієм не відповідає. Спробуйте за хвилину.',
    'reviews.problem.not_found': 'У репозиторіях цього проєкту немає такого пулреквеста.',
    'reviews.problem.forbidden': 'Ви не можете давати роботу агентові, який робить тут ревʼю.',
    'reviews.problem.url': 'Вставте адресу сторінки пулреквеста.',
  },
});

extendDict({
  en: {
    'reviews.log.read': 'Read {what}',
    'reviews.log.files': 'Looked for files: {what}',
    'reviews.log.search': 'Searched for {what}',
    'reviews.log.searchIn': 'Searched for {what} in {where}',
    'reviews.log.answer': 'Wrote its answer',
    'reviews.log.failed': 'That did not work',
    'reviews.count.none': 'No findings',
    'reviews.count.noneNew': 'No new findings',
    'reviews.count.findings': 'Findings: {n}',
    'reviews.count.major': 'important: {n}',
    'reviews.count.fixed': 'fixed: {n}',
    'reviews.count.missing': 'Missing from the task: {n}',
    'reviews.count.notAskedFor': 'Not asked for: {n}',
    'reviews.count.unclear': 'Unclear: {n}',
  },
  uk: {
    'reviews.log.read': 'Прочитано {what}',
    'reviews.log.files': 'Пошук файлів: {what}',
    'reviews.log.search': 'Пошук: {what}',
    'reviews.log.searchIn': 'Пошук: {what} у {where}',
    'reviews.log.answer': 'Відповідь написано',
    'reviews.log.failed': 'Не вдалося',
    'reviews.count.none': 'Зауважень немає',
    'reviews.count.noneNew': 'Нових зауважень немає',
    'reviews.count.findings': 'Зауважень: {n}',
    'reviews.count.major': 'важливих: {n}',
    'reviews.count.fixed': 'виправлено: {n}',
    'reviews.count.missing': 'Бракує за задачею: {n}',
    'reviews.count.notAskedFor': 'Поза задачею: {n}',
    'reviews.count.unclear': 'Незрозуміло: {n}',
  },
});

type T = (key: string, fallback?: string) => string;

/** Why a review was skipped or broke off, or why a finished one is not on the pull request; null when there is nothing to say. */
export function reviewReason(r: Pick<Review, 'status' | 'reason'>, t: T): string | null {
  if (r.status === 'done') {
    return r.reason ? t(`reviews.notPosted.${r.reason}`, t('reviews.notPosted.other')) : null;
  }
  if (r.status !== 'skipped' && r.status !== 'failed') return null;
  return reasonWords(r.reason, t);
}

/** A reason that stands on its own: a review's, or its comparison's. One this build does not know is never shown as a code. */
export function reasonWords(reason: string | null, t: T): string {
  return t(`reviews.reason.${reason}`, t('reviews.reason.other'));
}

/** What a review found, in a few short pieces: "Findings: 3, important: 1", "Not asked for: 1". Empty while it has not reported. */
export function reviewCounts(r: Pick<Review, 'counts' | 'comparison' | 'reason'>, t: T): string[] {
  const { counts, comparison } = r;
  const n = (key: string, value: number) => t(`reviews.count.${key}`).replace('{n}', String(value));
  const out: string[] = [];
  if (counts) {
    const total = counts.major + counts.minor;
    if (!total) out.push(t(r.reason === 'nothing_new' ? 'reviews.count.noneNew' : 'reviews.count.none'));
    else out.push([n('findings', total), ...(counts.major ? [n('major', counts.major)] : []), ...(counts.open < total ? [n('fixed', total - counts.open)] : [])].join(', '));
  }
  if (comparison?.status === 'done') {
    for (const key of ['missing', 'notAskedFor', 'unclear'] as const) if (comparison[key]) out.push(n(key, comparison[key]));
  }
  return out;
}

/** A path of the review's checkout as the repository has it, not as the worker's disk does. */
const inRepository = (path: string) => path.replace(/^\/.*?\/checkout(?:\/|$)/, '');

/**
 * A line of a review's log. The log names what the agent read or searched
 * for and never what it found, so a result says nothing by itself: it shows
 * only when it failed. `hidden`: no line at all; null: shown as in any run.
 */
export function reviewLogLine(e: { type: string; payload: Record<string, unknown> }, t: T): { text: string; failed?: boolean } | 'hidden' | null {
  const p = e.payload ?? {};
  if (e.type === 'tool_result') return p.isError ? { text: t('reviews.log.failed'), failed: true } : 'hidden';
  if (e.type === 'assistant') return typeof p.text === 'string' && p.text.trim() ? null : 'hidden';
  if (e.type !== 'tool_use') return null;
  const input = (p.input && typeof p.input === 'object' ? p.input : {}) as Record<string, unknown>;
  const text = (key: string) => (typeof input[key] === 'string' ? input[key] as string : '');
  const say = (key: string, what: string, where = '') => (what ? { text: t(key).replace('{where}', () => where).replace('{what}', () => what) } : null);
  switch (p.name) {
    case 'Read': return say('reviews.log.read', inRepository(text('file_path')));
    case 'Glob': return say('reviews.log.files', inRepository(text('pattern')));
    case 'Grep': {
      const where = inRepository(text('path')) || text('glob');
      return say(where ? 'reviews.log.searchIn' : 'reviews.log.search', text('pattern'), where);
    }
    case 'StructuredOutput': return { text: t('reviews.log.answer') };
    default: return null;
  }
}

const PROBLEMS = new Set(['no_agent', 'closed', 'forge_refused', 'forge_error']);

/** What the API's refusal to start a review means, in the reader's language. */
export function requestProblem(e: { status?: number; message?: string; details?: unknown }, t: T): string {
  const code = (e.details as { code?: string } | undefined)?.code;
  if (code === 'review_active') return t('reviews.activeAlready');
  if (code && PROBLEMS.has(code)) return t(`reviews.problem.${code}`);
  if (e.status === 404) return t('reviews.problem.not_found');
  if (e.status === 403) return t('reviews.problem.forbidden');
  return t('common.error');
}

/** What stands between this agent and reviewing, as a key of the settings' strings; null when it can be chosen. */
export function agentProblem(a: Pick<CodeReviewAgent, 'runtime' | 'enabled' | 'assignable'>): 'runtime' | 'disabled' | 'policy' | null {
  if (a.runtime !== 'claude_code') return 'runtime';
  if (!a.enabled) return 'disabled';
  return a.assignable ? null : 'policy';
}

export type LimitField = 'maxChangedLines' | 'monthlyBudgetUsd' | 'maxRunUsd';
/** The most each limit may be, as the API has it. */
export const LIMIT_TOP: Record<LimitField, number> = { maxChangedLines: 50_000, monthlyBudgetUsd: 100_000, maxRunUsd: 1_000 };

/**
 * A typed limit as the API will take it, or what is wrong with it: not a
 * number in the field's range, or a limit per review over the month's.
 */
export function readLimit(field: LimitField, typed: string, now: { monthlyBudgetUsd: number; maxRunUsd: number }): { value: number } | { problem: 'range' | 'overBudget' } {
  const n = Number(typed.trim().replace(',', '.'));
  const value = field === 'maxChangedLines' ? n : Math.round(n * 100) / 100;
  if (!typed.trim() || !Number.isFinite(value) || value <= 0 || value > LIMIT_TOP[field] || (field === 'maxChangedLines' && !Number.isInteger(value))) return { problem: 'range' };
  const run = field === 'maxRunUsd' ? value : now.maxRunUsd;
  const month = field === 'monthlyBudgetUsd' ? value : now.monthlyBudgetUsd;
  return field !== 'maxChangedLines' && run > month ? { problem: 'overBudget' } : { value };
}

/**
 * What the agent wrote, as a document for the read-only renderer. It read
 * code strangers may have written, so this is Markdown turned to a tree:
 * no HTML, no image is fetched, and a link is http, https or mailto.
 */
export const reviewDoc = (markdown: string): unknown => markdownToDoc(markdown);
/** The same for one line: a finding's title, an item of a list. */
export const reviewLine = (markdown: string): unknown => ({ type: 'doc', content: [{ type: 'paragraph', content: markdownInline(markdown.replace(/\s+/g, ' ').trim()) }] });

/** An address from the forge, only when a browser may open it. */
export const webAddress = (url: string | null | undefined): string | null => (url && /^https?:\/\//i.test(url) ? url : null);

const samePage = (url: string) => url.replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();

/** The task's git links without the pull requests that have a block of their own. */
export function linksBeside<L extends { type: string; url?: string | null }>(links: readonly L[], pullRequests: readonly { url: string }[]): L[] {
  const shown = new Set(pullRequests.map((pr) => samePage(pr.url)));
  return links.filter((l) => !((l.type === 'pr' || l.type === 'mr') && l.url && shown.has(samePage(l.url))));
}
