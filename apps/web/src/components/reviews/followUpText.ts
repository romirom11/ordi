/**
 * What became of a review of an agent's own pull request (plan
 * 2026-12-24-001, U3, R28-R31): whether it went back to the agent, whether a
 * person may send it, and what a refusal means. Pure, so the rules are
 * unit-tested; the task page, the project's settings and the task's runs
 * share them.
 */
import { AGENT_RUN_ACTIVE_STATUSES } from '@ordi/shared';
import { extendDict } from '../../lib/i18n';
import type { FollowUp, PullRequest, Review } from '../../lib/reviews';

extendDict({
  en: {
    'reviews.followUp.sent': 'Sent to {agent}',
    'reviews.followUp.sentBy': 'Sent to {agent} by {name}',
    'reviews.followUp.round': 'round {n} of {max}',
    'reviews.followUp.waiting': 'Waiting for {agent} to finish its current work',
    'reviews.followUp.waitingBy': 'Waiting for {agent} to finish its current work, asked for by {name}',
    'reviews.followUp.needsPerson': 'Both rounds are used: a person has to decide',
    'reviews.followUp.notSent': 'Not sent back. {reason}',
    'reviews.followUp.decide': 'Needs a decision',
    'reviews.followUp.theAgent': 'the agent',
    'reviews.followUp.openRun': 'Open the run',
    'reviews.followUp.send': 'Send to {agent}',
    // Why it was not sent, or cannot be.
    'reviews.notSent.closed': 'The pull request is not open.',
    'reviews.notSent.task_gone': 'The task it was made for no longer exists.',
    'reviews.notSent.task_closed': 'The task is done or cancelled.',
    'reviews.notSent.other_project': 'It was made for a task of another project.',
    'reviews.notSent.no_repository': 'The project no longer has its repository, or the connection does not work.',
    'reviews.notSent.agent_disabled': 'The agent that wrote it is switched off.',
    'reviews.notSent.agent_not_on_project': 'The agent that wrote it is no longer a member of the project.',
    'reviews.notSent.head_moved': 'The pull request has newer commits than this review.',
    'reviews.notSent.head_not_by_author': 'Somebody else pushed the latest commit.',
    'reviews.notSent.task_reassigned': 'The task was taken from the agent that wrote it.',
    'reviews.notSent.newer_review': 'A newer review was sent instead.',
    'reviews.notSent.not_started': 'The run ended before the agent could start.',
    'reviews.notSent.not_by_agent': 'No ordi agent wrote this pull request.',
    'reviews.notSent.not_finished': 'The review has not finished yet.',
    'reviews.notSent.nothing_to_fix': 'There is nothing left to fix.',
    'reviews.notSent.already_sent': 'The agent already has this review.',
    'reviews.notSent.author_running': 'The agent is working on the task, and this review is of an older commit. Send it when the run has ended.',
    'reviews.notSent.rounds_used': 'Both rounds are used: a person has to decide.',
    'reviews.notSent.build_once': 'A failed build is looked at once per commit. The next commit that fails is looked at again.',
    'reviews.notSent.forbidden': 'You cannot give work to the agent that wrote it.',
    'reviews.notSent.not_found': 'The review is no longer there.',
    'reviews.notSent.other': 'The review could not be sent to the agent.',
    // What started a run of the author, after "Started by".
    'runs.trigger.review': 'a review',
    'runs.trigger.ci': 'a failed build',
    'runs.trigger.other': 'something else',
    'runs.trigger.sentBy': '{trigger} that {name} sent',
  },
  uk: {
    'reviews.followUp.sent': 'Надіслано агентові {agent}',
    'reviews.followUp.sentBy': 'Надіслано агентові {agent} на прохання: {name}',
    'reviews.followUp.round': 'раунд {n} з {max}',
    'reviews.followUp.waiting': 'Чекає, доки {agent} завершить поточну роботу',
    'reviews.followUp.waitingBy': 'Чекає, доки {agent} завершить поточну роботу, на прохання: {name}',
    'reviews.followUp.needsPerson': 'Обидва раунди використано: вирішити має людина',
    'reviews.followUp.notSent': 'Агентові не надіслано. {reason}',
    'reviews.followUp.decide': 'Потрібне рішення',
    'reviews.followUp.theAgent': 'агент',
    'reviews.followUp.openRun': 'Відкрити запуск',
    'reviews.followUp.send': 'Надіслати: {agent}',
    'reviews.notSent.closed': 'Пулреквест не відкритий.',
    'reviews.notSent.task_gone': 'Задачі, для якої його створено, вже немає.',
    'reviews.notSent.task_closed': 'Задачу завершено або скасовано.',
    'reviews.notSent.other_project': 'Його створено для задачі іншого проєкту.',
    'reviews.notSent.no_repository': 'У проєкті вже немає його репозиторію, або підключення не працює.',
    'reviews.notSent.agent_disabled': 'Агента, який його написав, вимкнено.',
    'reviews.notSent.agent_not_on_project': 'Агент, який його написав, більше не учасник проєкту.',
    'reviews.notSent.head_moved': 'У пулреквесті є новіші коміти, ніж у цьому ревʼю.',
    'reviews.notSent.head_not_by_author': 'Останній коміт запушив хтось інший.',
    'reviews.notSent.task_reassigned': 'Задачу забрали в агента, який його написав.',
    'reviews.notSent.newer_review': 'Натомість надіслано новіше ревʼю.',
    'reviews.notSent.not_started': 'Запуск завершився, перш ніж агент зміг почати.',
    'reviews.notSent.not_by_agent': 'Цей пулреквест написав не агент ordi.',
    'reviews.notSent.not_finished': 'Ревʼю ще не завершено.',
    'reviews.notSent.nothing_to_fix': 'Виправляти вже нічого.',
    'reviews.notSent.already_sent': 'Агент уже має це ревʼю.',
    'reviews.notSent.author_running': 'Агент працює над задачею, а це ревʼю стосується старішого коміту. Надішліть його, коли запуск завершиться.',
    'reviews.notSent.rounds_used': 'Обидва раунди використано: вирішити має людина.',
    'reviews.notSent.build_once': 'Невдалу збірку агент розглядає один раз на коміт. Якщо впаде наступний, він розгляне і його.',
    'reviews.notSent.forbidden': 'Ви не можете давати роботу агентові, який його написав.',
    'reviews.notSent.not_found': 'Цього ревʼю вже немає.',
    'reviews.notSent.other': 'Не вдалося надіслати ревʼю агентові.',
    'runs.trigger.review': 'після ревʼю',
    'runs.trigger.ci': 'після невдалої збірки',
    'runs.trigger.other': 'з іншої причини',
    'runs.trigger.sentBy': '{trigger}, на прохання: {name}',
  },
});

type T = (key: string, fallback?: string) => string;

const fill = (template: string, values: Record<string, string | number>) => template.replace(/\{(\w+)\}/g, (all, k: string) => String(values[k] ?? all));

/** How many of something, given as a number by a list and as the things themselves by the review's own page. */
const many = (n: number | readonly unknown[]) => (typeof n === 'number' ? n : n.length);
type Differences = { status: string; missing: number | readonly unknown[]; notAskedFor: number | readonly unknown[] };

/** Whether a review leaves something to fix, as the API counts it: an open finding, or a difference from the task. */
export function leavesWork(r: { counts: Review['counts']; comparison: Differences | null }): boolean {
  return (r.counts?.open ?? 0) > 0 || (r.comparison?.status === 'done' && many(r.comparison.missing) + many(r.comparison.notAskedFor) > 0);
}

/** What became of the review, in one line. `author`: the agent's name, when the pull request says it. */
export function followUpLine(f: FollowUp, author: string | null | undefined, t: T): string {
  const agent = f.run?.agent?.name ?? author ?? t('reviews.followUp.theAgent');
  const name = f.sentBy?.name ?? '';
  switch (f.status) {
    case 'sent': return [
      fill(t(name ? 'reviews.followUp.sentBy' : 'reviews.followUp.sent'), { agent, name }),
      ...(f.round ? [fill(t('reviews.followUp.round'), { n: f.round, max: f.maxRounds })] : []),
    ].join(', ');
    case 'waiting': return fill(t(name ? 'reviews.followUp.waitingBy' : 'reviews.followUp.waiting'), { agent, name });
    case 'needs_person': return t('reviews.followUp.needsPerson');
    default: return fill(t('reviews.followUp.notSent'), { reason: t(`reviews.notSent.${f.reason}`, t('reviews.reason.other')) });
  }
}

/** Somebody has to act: both rounds are used, and what was found is still open on an open pull request. */
export function needsDecision(r: Pick<Review, 'followUp' | 'counts'> & { comparison: Differences | null }, pr: { state: string }): boolean {
  return r.followUp?.status === 'needs_person' && pr.state === 'open' && leavesWork(r);
}

/**
 * The same for a pull request, by its reviews from the newest: a later review
 * that found nothing new leaves the decision open, one that went on its way
 * settles it.
 */
export function awaitsDecision(reviews: readonly Pick<Review, 'followUp' | 'counts' | 'comparison'>[], pr: { state: string }): boolean {
  const newest = reviews.find((r) => r.followUp);
  return !!newest && needsDecision(newest, pr);
}

/** The author has the review, or is about to: its run goes on, or the review waits for another one to end. */
export function onItsWay(f: FollowUp | null | undefined): boolean {
  return f?.status === 'waiting' || (f?.status === 'sent' && (AGENT_RUN_ACTIVE_STATUSES as readonly string[]).includes(f.run?.status ?? ''));
}

/**
 * Whether a person is offered to send the review to the pull request's
 * author: only where the API would take it, as far as the page can know, and
 * again once the run it was sent with has ended, whatever became of that.
 * `mayGiveWork`: whether the reader may give that agent work here.
 * `taskClosed`: undefined where the page does not know the author's task; the
 * reason of the last try stands in for it.
 */
export function canSendToAuthor(
  r: { status: string; counts: Review['counts']; comparison: Differences | null; followUp: FollowUp | null },
  pr: Pick<PullRequest, 'state' | 'authorAgent'>, mayGiveWork: (agentId: string) => boolean, taskClosed?: boolean,
): boolean {
  if (r.status !== 'done' || pr.state !== 'open' || !pr.authorAgent || !leavesWork(r)) return false;
  if (onItsWay(r.followUp)) return false;
  const reason = r.followUp?.reason;
  if (reason === 'task_gone' || reason === 'other_project' || reason === 'no_repository' || (taskClosed ?? reason === 'task_closed')) return false;
  return mayGiveWork(pr.authorAgent.id);
}

/** What the API's refusal to send a review means. */
export function sendProblem(e: { status?: number; details?: unknown }, t: T): string {
  const code = (e.details as { code?: string } | undefined)?.code ?? (e.status === 403 ? 'forbidden' : e.status === 404 ? 'not_found' : 'other');
  return t(`reviews.notSent.${code}`, t('reviews.notSent.other'));
}

/** What started a task's run, after "Started by": also which round of a review it is, or who sent it. */
export function runTrigger(run: { trigger: string; round?: number | null }, sentBy: string | null | undefined, maxRounds: number, t: T): string {
  const trigger = t(`runs.trigger.${run.trigger}`, t('runs.trigger.other'));
  return [
    sentBy ? fill(t('runs.trigger.sentBy'), { trigger, name: sentBy }) : trigger,
    ...(run.round ? [fill(t('reviews.followUp.round'), { n: run.round, max: maxRounds })] : []),
  ].join(', ');
}
