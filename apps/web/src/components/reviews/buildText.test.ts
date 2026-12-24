/** What the pages say of a failed build of a pull request, and when they say nothing (plan 2026-12-24-001, U4, R32-R35). */
import { describe, expect, it, vi } from 'vitest';
import { BUILD_CONFIDENCES, BUILD_NOT_NEEDED_REASONS, BUILD_ORIGINS, BUILD_REASONS, BUILD_STATUSES } from '@ordi/shared';

const said = vi.hoisted(() => ({ en: {} as Record<string, string>, uk: {} as Record<string, string> }));
vi.mock('../../lib/i18n', async (original) => {
  const real = await original<typeof import('../../lib/i18n')>();
  return { ...real, extendDict: (d: typeof said) => { Object.assign(said.en, d.en); Object.assign(said.uk, d.uk); real.extendDict(d); } };
});

import type { Build, FollowUp, ListedBuild, ListedReview } from '../../lib/reviews';
import { buildLine, buildNeedsDecision, buildReason, currentBuild, latestOf, looksUnrelated, originWords, plainLine, whatToApprove } from './buildText';

const t = (key: string, fallback?: string) => said.en[key] ?? fallback ?? key;
const uk = (key: string, fallback?: string) => said.uk[key] ?? fallback ?? key;
const HEAD = 'a'.repeat(40);
const build = (over: Partial<Build> = {}): Build => ({
  id: 'b', pullRequestId: 'p', projectId: 'x', headSha: HEAD, status: 'done', reason: null, dueAt: null, checks: [], agent: { id: 'r', name: 'Rev' }, runId: 'run',
  report: { cause: 'The total counts shipping twice.', origin: 'change', confidence: 'high' }, followUp: null, createdAt: '2026-12-24T10:00:00Z', finishedAt: null, ...over,
});
const followUp = (over: Partial<FollowUp> = {}): FollowUp => ({ status: 'sent', reason: null, run: null, round: 1, maxRounds: 2, sentBy: null, ...over });

describe('the words', () => {
  it('has one for every reason, origin and confidence, in both languages, and shows no code', () => {
    const keys = [...BUILD_REASONS.map((r) => `builds.reason.${r}`), ...BUILD_ORIGINS.map((o) => `builds.origin.${o}`), ...BUILD_CONFIDENCES.map((c) => `builds.confidence.${c}`)];
    for (const lang of ['en', 'uk'] as const) for (const k of keys) expect(said[lang][k], `${lang} ${k}`).toBeTruthy();
    expect(Object.keys(said.uk).sort()).toEqual(Object.keys(said.en).sort());
    for (const text of [...Object.values(said.en), ...Object.values(said.uk)]) expect(text).not.toContain('—');
    for (const say of [t, uk]) {
      for (const status of [...BUILD_STATUSES, 'something_new']) {
        for (const reason of [null, 'something_new', 'budget']) expect(buildLine(build({ status, reason, report: null }), null, say), status).not.toMatch(/[{}_]|builds\.|undefined|null/);
      }
      expect(originWords({ origin: 'something_new', confidence: 'something_new' }, say)).toBe(say('builds.origin.unclear'));
    }
    expect(buildReason('something_new', t)).toBe('The reason was not recorded.');
  });
});

describe('one line of what became of it', () => {
  const line = (over: Partial<Build>, author: string | null = 'Dev') => buildLine(build(over), author, t);

  it('gives the cause, or says who is on it', () => {
    expect(line({})).toBe('The total counts shipping twice.');
    expect(line({ status: 'waiting', report: null, dueAt: '2026-12-24T10:03:00Z' })).toContain('in a few minutes');
    expect(line({ status: 'waiting', report: null, followUp: followUp({ status: 'waiting', round: null }) })).toBe('Waiting for Dev to finish its current work');
    // Given back by the author, who could not start: it waits for the project's agent.
    expect(line({ status: 'waiting', report: null, followUp: followUp({ status: 'not_sent', reason: 'not_started' }) })).toContain('in a few minutes');
    expect(line({ status: 'running', report: null })).toBe('The agent is reading the logs.');
    expect(line({ status: 'sent', report: null, followUp: followUp() })).toBe('Sent to Dev, round 1 of 2');
  });

  it('says why nobody read it', () => {
    expect(line({ status: 'skipped', reason: 'logs_not_readable', report: null })).toBe('Not explained. ordi may not read the logs of this repository.');
    expect(line({ status: 'skipped', reason: 'recovered', report: null })).toBe('No explanation needed. The checks passed on another try.');
    expect(line({ status: 'failed', reason: 'timeout', report: null })).toBe('The agent did not finish. It ran out of time.');
  });

  it('is plain text, whatever the agent wrote', () => {
    expect(plainLine('The `total` is **wrong**.\n\nSee [the log](https://x.example/1)')).toBe('The total is wrong. See the log');
    expect(plainLine('Fine ![x](https://evil.example/?q=1) <img src=x>')).not.toContain('evil.example');
  });

  it('tells beforehand when the change is not to blame', () => {
    const of = (origin: string) => looksUnrelated(build({ report: { cause: 'x', origin, confidence: 'low' } }));
    expect(BUILD_ORIGINS.filter(of)).toEqual(['flaky', 'infrastructure', 'elsewhere']);
    expect(of('something_new')).toBe(false);
    expect(looksUnrelated(build({ report: null }))).toBe(false);
  });
});

describe('the pull request it stands on', () => {
  const pr = (lastBuild: Build | null, over = {}) => ({ state: 'open', headSha: HEAD, lastBuild, ...over });

  it('shows the failure of its present commit alone', () => {
    const b = build();
    expect(currentBuild(pr(b))).toBe(b);
    // Bitbucket's short form of the same commit.
    expect(currentBuild(pr(build({ headSha: HEAD.slice(0, 12) })))).not.toBeNull();
    expect(currentBuild(pr(build({ headSha: 'b'.repeat(40) })))).toBeNull();
    expect(currentBuild(pr(b, { state: 'merged' }))).toBeNull();
    expect(currentBuild(pr(null))).toBeNull();
  });

  it('says nothing of one nobody had to look at', () => {
    for (const reason of BUILD_NOT_NEEDED_REASONS) expect(currentBuild(pr(build({ status: 'skipped', reason }))), reason).toBeNull();
    for (const reason of ['budget', 'logs_not_readable', 'something_new', null]) expect(currentBuild(pr(build({ status: 'skipped', reason }))), String(reason)).not.toBeNull();
  });

  it('calls for a person once the rounds are used, while that commit is the head', () => {
    const asks = build({ followUp: followUp({ status: 'needs_person', round: null }) });
    expect(buildNeedsDecision(asks, pr(null))).toBe(true);
    expect(buildNeedsDecision(asks, pr(null, { headSha: 'b'.repeat(40) }))).toBe(false);
    expect(buildNeedsDecision(asks, pr(null, { state: 'closed' }))).toBe(false);
    expect(buildNeedsDecision(build({ followUp: followUp({ status: 'not_sent' }) }), pr(null))).toBe(false);
  });
});

describe('a missing permission', () => {
  it('names what to approve, by the host of the repository', () => {
    const of = (reason: string | null, provider: string) => whatToApprove({ reason }, provider, t);
    expect(of('checks_not_readable', 'github')).toContain('Checks: Read-only');
    expect(of('logs_not_readable', 'github')).toContain('Actions: Read-only');
    expect(of('logs_not_readable', 'bitbucket')).toContain('read:pipeline:bitbucket');
    expect(of('logs_not_readable', 'gitlab')).toBe(t('builds.approve.other'));
    for (const reason of ['forge_refused', 'nothing_to_read', null]) expect(of(reason, 'github')).toBeNull();
  });
});

describe('the latest of a project', () => {
  it('puts reviews and failed builds in one list by date, no longer than either', () => {
    const row = (id: string, createdAt: string, finishedAt: string | null = null) => ({ id, createdAt, finishedAt });
    const reviews = [row('r2', '2026-12-24T12'), row('r1', '2026-12-24T08', '2026-12-24T09')] as unknown as ListedReview[];
    const builds = [row('b2', '2026-12-24T10', '2026-12-24T11'), row('b1', '2026-12-24T07')] as unknown as ListedBuild[];
    const ids = (limit: number) => latestOf(reviews, builds, limit).map((x) => (x.kind === 'review' ? x.review.id : x.build.id));
    expect(ids(10)).toEqual(['r2', 'b2', 'r1', 'b1']);
    expect(ids(3)).toEqual(['r2', 'b2', 'r1']);
  });
});
