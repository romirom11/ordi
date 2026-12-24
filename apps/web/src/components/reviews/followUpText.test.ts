/** What the page says and offers when a review goes back to the agent that wrote the pull request (plan 2026-12-24-001, R28-R31). */
import { describe, expect, it, vi } from 'vitest';
import { AGENT_RUN_ACTIVE_STATUSES, AGENT_RUN_TRIGGERS, FOLLOW_UP_ROUNDS, REVIEW_FOLLOW_UP_STATUSES, REVIEW_NOT_SENT_REASONS, REVIEW_SEND_REFUSALS } from '@ordi/shared';

const said = vi.hoisted(() => ({ en: {} as Record<string, string>, uk: {} as Record<string, string> }));
vi.mock('../../lib/i18n', async (original) => {
  const real = await original<typeof import('../../lib/i18n')>();
  return { ...real, extendDict: (d: typeof said) => { Object.assign(said.en, d.en); Object.assign(said.uk, d.uk); real.extendDict(d); } };
});

import type { FollowUp } from '../../lib/reviews';
import './reviewText';
import '../task/AgentRunsBlock';
import { awaitsDecision, canSendToAuthor, followUpLine, leavesWork, needsDecision, onItsWay, runTrigger, sendProblem } from './followUpText';
import { giveWorkRule } from './useAskForReview';

const t = (key: string, fallback?: string) => said.en[key] ?? fallback ?? key;
const uk = (key: string, fallback?: string) => said.uk[key] ?? fallback ?? key;
const run = { id: 'r', status: 'running', taskId: 't', agent: { id: 'dev', name: 'Dev' }, createdAt: '' };
const f = (over: Partial<FollowUp> = {}): FollowUp => ({ status: 'sent', reason: null, run: null, round: null, maxRounds: 2, sentBy: null, ...over });

describe('what became of a review', () => {
  it('has words for every state, reason, refusal and trigger, in both languages', () => {
    const keys = [
      ...[...REVIEW_NOT_SENT_REASONS, ...REVIEW_SEND_REFUSALS].map((r) => `reviews.notSent.${r}`),
      ...AGENT_RUN_TRIGGERS.map((r) => `runs.trigger.${r}`),
    ];
    for (const lang of ['en', 'uk'] as const) for (const k of keys) expect(said[lang][k], `${lang} ${k}`).toBeTruthy();
    expect(Object.keys(said.uk).sort()).toEqual(Object.keys(said.en).sort());
    for (const text of [...Object.values(said.en), ...Object.values(said.uk)]) expect(text).not.toContain('—');
    for (const say of [t, uk]) for (const status of REVIEW_FOLLOW_UP_STATUSES) expect(followUpLine(f({ status }), 'Dev', say)).not.toMatch(/[{}]|reviews\.|undefined|null/);
    // "Both", in the texts.
    expect(FOLLOW_UP_ROUNDS).toBe(2);
  });

  it('says who has it, which round it is, and who sent it', () => {
    expect(followUpLine(f({ run, round: 1 }), null, t)).toBe('Sent to Dev, round 1 of 2');
    expect(followUpLine(f({ run, sentBy: { id: 'u', name: 'Ann' } }), null, t)).toBe('Sent to Dev by Ann');
    expect(followUpLine(f({ run, round: 2, sentBy: { id: 'c', name: 'Claude' } }), null, t)).toBe('Sent to Dev by Claude, round 2 of 2');
    expect(followUpLine(f(), null, t)).toBe('Sent to the agent');
    expect(followUpLine(f({ status: 'waiting' }), 'Dev', t)).toBe('Waiting for Dev to finish its current work');
    expect(followUpLine(f({ status: 'waiting', sentBy: { id: 'u', name: 'Ann' } }), 'Dev', t)).toBe('Waiting for Dev to finish its current work, asked for by Ann');
    expect(followUpLine(f({ status: 'needs_person' }), 'Dev', t)).toBe('Both rounds are used: a person has to decide');
  });

  it('says why it was not sent, and never a code', () => {
    expect(followUpLine(f({ status: 'not_sent', reason: 'task_closed' }), 'Dev', t)).toBe('Not sent back. The task is done or cancelled.');
    for (const reason of ['something_new', null]) expect(followUpLine(f({ status: 'not_sent', reason }), 'Dev', t)).toBe('Not sent back. The reason was not recorded.');
  });

  it('a run that ended before it started, and a round given back, name nobody as its sender', () => {
    const cancelled = { ...run, status: 'cancelled' };
    expect(followUpLine(f({ status: 'not_sent', reason: 'not_started', run: cancelled }), 'Dev', t)).toBe('Not sent back. The run ended before the agent could start.');
    expect(followUpLine(f({ run: cancelled, round: null }), 'Dev', t)).toBe('Sent to Dev');
    expect(runTrigger({ trigger: 'review', round: null }, null, 2, t)).toBe('a review');
  });

  it('a name is only a name', () => {
    expect(followUpLine(f({ run: { ...run, agent: { id: 'x', name: '{name} $&' } }, sentBy: { id: 'u', name: 'Ann' } }), null, t)).toBe('Sent to {name} $& by Ann');
  });
});

describe('sending it by hand', () => {
  const counts = { major: 1, minor: 0, open: 1 };
  const review = { status: 'done', counts, comparison: null, followUp: null as FollowUp | null };
  const pr = { state: 'open', authorAgent: { id: 'dev', name: 'Dev', taskId: 't', roundsUsed: 0, maxRounds: 2 } };
  const anyone = () => true;

  it('is offered where there is something to fix and an agent to fix it', () => {
    expect(canSendToAuthor(review, pr, anyone)).toBe(true);
    expect(canSendToAuthor({ ...review, counts: { major: 0, minor: 0, open: 0 }, comparison: { status: 'done', missing: ['A test'], notAskedFor: [] } }, pr, anyone)).toBe(true);
    for (const status of ['queued', 'running', 'skipped', 'failed']) expect(canSendToAuthor({ ...review, status }, pr, anyone)).toBe(false);
    expect(canSendToAuthor({ ...review, counts: { major: 1, minor: 0, open: 0 } }, pr, anyone)).toBe(false);
    expect(canSendToAuthor(review, { ...pr, state: 'merged' }, anyone)).toBe(false);
    expect(canSendToAuthor(review, { ...pr, authorAgent: null }, anyone)).toBe(false);
    expect(canSendToAuthor(review, pr, () => false)).toBe(false);
  });

  it('is offered when a person has to decide, and again once its run has ended, but not while it is on its way', () => {
    const after = (over: Partial<FollowUp>, taskClosed?: boolean) => canSendToAuthor({ ...review, followUp: f(over) }, pr, anyone, taskClosed);
    expect(after({ status: 'needs_person' })).toBe(true);
    for (const status of AGENT_RUN_ACTIVE_STATUSES) {
      expect(after({ status: 'sent', run: { ...run, status } }), status).toBe(false);
      expect(onItsWay(f({ status: 'sent', run: { ...run, status } })), status).toBe(true);
    }
    for (const status of ['succeeded', 'failed', 'cancelled', 'needs_input']) {
      expect(after({ status: 'sent', run: { ...run, status } }), status).toBe(true);
      // A refusal of the repeat is shown then, too.
      expect(onItsWay(f({ status: 'sent', run: { ...run, status } })), status).toBe(false);
    }
    expect(after({ status: 'waiting' })).toBe(false);
    for (const reason of ['head_moved', 'head_not_by_author', 'task_reassigned', 'newer_review', 'not_started', 'something_new']) expect(after({ status: 'not_sent', reason }), reason).toBe(true);
    for (const reason of ['task_gone', 'other_project', 'no_repository', 'task_closed']) expect(after({ status: 'not_sent', reason }), reason).toBe(false);
    // The task's own page knows better: opened again, or closed since.
    expect(after({ status: 'not_sent', reason: 'task_closed' }, false)).toBe(true);
    expect(after({ status: 'needs_person' }, true)).toBe(false);
  });

  it('needs the right to give that agent work', () => {
    const agent = { id: 'dev', name: 'Dev', runtime: 'codex', enabled: true, assignable: true };
    expect(giveWorkRule({ agents: [agent] }, true)('dev')).toBe(true);
    expect(giveWorkRule({ agents: [agent] }, false)('dev')).toBe(false);
    expect(giveWorkRule({ agents: [agent] }, true)('gone')).toBe(false);
    for (const over of [{ enabled: false }, { assignable: false }]) expect(giveWorkRule({ agents: [{ ...agent, ...over }] }, true)('dev')).toBe(false);
    expect(giveWorkRule(undefined, true)('dev')).toBe(false);
  });

  it('words a refusal', () => {
    expect(sendProblem({ status: 422, details: { code: 'head_moved' } }, t)).toBe('The pull request has newer commits than this review.');
    expect(sendProblem({ status: 403 }, t)).toBe('You cannot give work to the agent that wrote it.');
    for (const e of [{ status: 422, details: { code: 'something_new' } }, { status: 500 }, {}]) expect(sendProblem(e, t)).toBe('The review could not be sent to the agent.');
  });

  it('a closed row calls for a person only while one can still decide', () => {
    const asks = { ...review, followUp: f({ status: 'needs_person' }) };
    expect(needsDecision(asks, { state: 'open' })).toBe(true);
    expect(needsDecision(asks, { state: 'merged' })).toBe(false);
    expect(needsDecision({ ...asks, counts: { major: 1, minor: 0, open: 0 } }, { state: 'open' })).toBe(false);
    expect(needsDecision({ ...asks, followUp: f({ status: 'waiting' }) }, { state: 'open' })).toBe(false);
  });

  it('a later review that found nothing new leaves the decision open; one on its way settles it', () => {
    const asks = { ...review, followUp: f({ status: 'needs_person' }) };
    const quiet = { ...review, counts: { major: 0, minor: 0, open: 0 } };
    expect(awaitsDecision([quiet, asks], { state: 'open' })).toBe(true);
    expect(awaitsDecision([{ ...review, followUp: f() }, asks], { state: 'open' })).toBe(false);
    expect(awaitsDecision([quiet], { state: 'open' })).toBe(false);
    expect(awaitsDecision([quiet, asks], { state: 'closed' })).toBe(false);
  });

  it('counts what is left the way the API does', () => {
    expect(leavesWork({ counts: null, comparison: null })).toBe(false);
    expect(leavesWork({ counts: null, comparison: { status: 'skipped', missing: 1, notAskedFor: 0 } })).toBe(false);
    expect(leavesWork({ counts: null, comparison: { status: 'done', missing: 0, notAskedFor: 1 } })).toBe(true);
  });
});

describe('the run of the author', () => {
  it('says what started it', () => {
    expect(runTrigger({ trigger: 'review', round: 1 }, null, 2, t)).toBe('a review, round 1 of 2');
    expect(runTrigger({ trigger: 'review', round: null }, 'Ann', 2, t)).toBe('a review that Ann sent');
    expect(runTrigger({ trigger: 'review', round: 2 }, null, 2, uk)).toBe('після ревʼю, раунд 2 з 2');
    expect(runTrigger({ trigger: 'ci', round: 2 }, null, 2, t)).toBe('a failed build, round 2 of 2');
    expect(runTrigger({ trigger: 'assigned' }, null, 2, t)).toBe('assignment');
    expect(runTrigger({ trigger: 'something_new' }, null, 2, t)).toBe('something else');
  });
});
