/**
 * How reviews read (plan 2026-12-24-001, R13, R26): every reason in words in
 * both languages, what a refusal means, and the agent's text as a document
 * that cannot run or fetch anything.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { REVIEW_FAIL_REASONS, REVIEW_NOT_POSTED_REASONS, REVIEW_SKIP_REASONS, REVIEW_STATUSES } from '@ordi/shared';

const said = vi.hoisted(() => ({ en: {} as Record<string, string>, uk: {} as Record<string, string> }));
vi.mock('../../lib/i18n', async (original) => {
  const real = await original<typeof import('../../lib/i18n')>();
  return { ...real, extendDict: (d: typeof said) => { Object.assign(said.en, d.en); Object.assign(said.uk, d.uk); real.extendDict(d); } };
});
// A record chip opens in the app through the router; nothing here has one.
vi.mock('../richtext/entityRefClick', () => ({ useEntityRefClick: () => () => {} }));

import { RichText } from '../richtext/RichText';
import {
  agentProblem, linksBeside, readLimit, reasonWords, requestProblem, reviewCounts, reviewDoc, reviewLine, reviewLogLine, reviewReason, webAddress,
} from './reviewText';
import { canAskForReview, reviewerRefusal } from './useAskForReview';

const t = (key: string, fallback?: string) => said.en[key] ?? fallback ?? key;

describe('a review in words', () => {
  it('has words for every status and reason, in both languages', () => {
    const keys = [
      ...REVIEW_STATUSES.map((s) => `reviews.status.${s}`),
      ...[...REVIEW_SKIP_REASONS, ...REVIEW_FAIL_REASONS].map((r) => `reviews.reason.${r}`),
      ...REVIEW_NOT_POSTED_REASONS.map((r) => `reviews.notPosted.${r}`),
      'reviews.refused.gone', 'reviews.refused.policy',
    ];
    for (const lang of ['en', 'uk'] as const) for (const k of keys) expect(said[lang][k], `${lang} ${k}`).toBeTruthy();
    expect(Object.keys(said.uk).sort()).toEqual(Object.keys(said.en).sort());
    for (const text of [...Object.values(said.en), ...Object.values(said.uk)]) expect(text).not.toContain('—');
  });

  it('tells a review that did not run from one that ran and was not posted', () => {
    expect(reviewReason({ status: 'skipped', reason: 'closed' }, t)).toBe('The pull request was closed.');
    expect(reviewReason({ status: 'done', reason: 'closed' }, t)).toBe('Not posted: the pull request was closed meanwhile.');
    expect(reviewReason({ status: 'done', reason: 'something_new' }, t)).toBe('Not posted: the reason was not recorded.');
    expect(reviewReason({ status: 'done', reason: null }, t)).toBeNull();
    expect(reviewReason({ status: 'running', reason: null }, t)).toBeNull();
  });

  it('never shows a code it does not know', () => {
    expect(reasonWords('some_new_reason', t)).toBe('The reason was not recorded.');
    expect(reviewReason({ status: 'failed', reason: null }, t)).toBe('The reason was not recorded.');
  });

  it('counts what was found, what is fixed and how it differs from the task', () => {
    const comparison = { status: 'done', reason: null, ref: 'WEB-4', missing: 1, notAskedFor: 0, unclear: 2 };
    expect(reviewCounts({ counts: { major: 1, minor: 2, open: 2 }, comparison, reason: null }, t))
      .toEqual(['Findings: 3, important: 1, fixed: 1', 'Missing from the task: 1', 'Unclear: 2']);
    expect(reviewCounts({ counts: { major: 0, minor: 0, open: 0 }, comparison: null, reason: 'nothing_new' }, t)).toEqual(['No new findings']);
    expect(reviewCounts({ counts: null, comparison: { ...comparison, status: 'failed' }, reason: null }, t)).toEqual([]);
  });
});

describe('the log of a review', () => {
  const line = (type: string, payload: Record<string, unknown>) => reviewLogLine({ type, payload }, t);

  it('names the file or the search, as the repository has it', () => {
    expect(line('tool_use', { name: 'Read', input: { file_path: '/work/pulls/01M/checkout/src/checkout/total.ts' } })).toEqual({ text: 'Read src/checkout/total.ts' });
    expect(line('tool_use', { name: 'Glob', input: { pattern: '**/*.ts' } })).toEqual({ text: 'Looked for files: **/*.ts' });
    expect(line('tool_use', { name: 'Grep', input: { pattern: "$& {where}", path: 'src' } })).toEqual({ text: "Searched for $& {where} in src" });
    expect(line('tool_use', { name: 'Grep', input: { pattern: 'total(', path: '/work/pulls/01M/checkout' } })).toEqual({ text: 'Searched for total(' });
  });

  it('leaves out results that say nothing, and keeps a failure and the agent\'s words', () => {
    expect(line('tool_result', { text: 'Not recorded: what a review reads stays out of the log', isError: false })).toBe('hidden');
    expect(line('tool_result', { text: '', isError: true })).toEqual({ text: 'That did not work', failed: true });
    expect(line('assistant', { text: '' })).toBe('hidden');
    expect(line('assistant', { text: 'The total is off.' })).toBeNull();
    expect(line('status', { status: 'running' })).toBeNull();
    expect(line('tool_use', { name: 'Read', input: {} })).toBeNull();
  });
});

describe('asking for a review', () => {
  it('words the API\'s refusals', () => {
    expect(requestProblem({ status: 422, details: { code: 'review_active' } }, t)).toBe('A review of this pull request is already going.');
    expect(requestProblem({ status: 404 }, t)).toBe('No repository of this project has that pull request.');
    expect(requestProblem({ status: 422, details: { code: 'closed' } }, t)).toBe('The pull request is closed.');
  });

  it('is for those who write in the project and may give the agent work', () => {
    const agent = { id: 'a', name: 'Rev', runtime: 'claude_code', enabled: true, assignable: true };
    const settings = { agent: { id: 'a', name: 'Rev' }, agents: [agent] };
    expect(canAskForReview(settings, true)).toBe(true);
    expect(canAskForReview(settings, false)).toBe(false);
    expect(canAskForReview({ ...settings, agents: [{ ...agent, assignable: false }] }, true)).toBe(false);
    // Chosen, and taken off the project since.
    expect(canAskForReview({ ...settings, agents: [] }, true)).toBe(false);
    expect([settings, { ...settings, agents: [] }, { ...settings, agents: [{ ...agent, assignable: false }] }, { agent: null, agents: [] }].map(reviewerRefusal)).toEqual([null, 'gone', 'policy', null]);
    expect(canAskForReview({ agent: null, agents: [agent] }, true)).toBe(false);
    expect(canAskForReview(undefined, true)).toBe(false);
  });
});

describe('the settings', () => {
  it('say why an agent cannot be chosen', () => {
    expect(agentProblem({ runtime: 'codex', enabled: false, assignable: false })).toBe('runtime');
    expect(agentProblem({ runtime: 'claude_code', enabled: false, assignable: true })).toBe('disabled');
    expect(agentProblem({ runtime: 'claude_code', enabled: true, assignable: false })).toBe('policy');
    expect(agentProblem({ runtime: 'claude_code', enabled: true, assignable: true })).toBeNull();
  });

  it('read a typed limit as the API takes it', () => {
    const now = { monthlyBudgetUsd: 25, maxRunUsd: 2 };
    expect(readLimit('maxRunUsd', '1,5', now)).toEqual({ value: 1.5 });
    expect(readLimit('maxRunUsd', '26', now)).toEqual({ problem: 'overBudget' });
    expect(readLimit('monthlyBudgetUsd', '1', now)).toEqual({ problem: 'overBudget' });
    expect(readLimit('maxChangedLines', '100', now)).toEqual({ value: 100 });
    for (const bad of ['', '0', '-3', 'abc', '10.5', '50001']) expect(readLimit('maxChangedLines', bad, now), bad).toEqual({ problem: 'range' });
    expect(readLimit('maxRunUsd', '0.001', now)).toEqual({ problem: 'range' });
  });
});

describe('what the agent wrote', () => {
  const html = (doc: unknown) => renderToStaticMarkup(createElement(RichText, { doc }));

  it('is text: no markup, no image, no script address', () => {
    const out = html(reviewDoc('<img src=x onerror=alert(1)> ![pixel](https://evil.test/p.png) [run](javascript:alert(1)) [data](data:text/html,x)'));
    expect(out).not.toMatch(/<img|<script|href="(?!https:\/\/evil\.test\/p\.png")/);
    expect(out).toContain('&lt;img src=x');
  });

  it('keeps a web link, opened apart from the app, and code in a title', () => {
    expect(html(reviewDoc('See [docs](https://example.com/x)'))).toContain('<a href="https://example.com/x" target="_blank" rel="noreferrer noopener">');
    expect(html(reviewLine('`rows[0]` may be\n undefined'))).toContain('<code>rows[0]</code>');
  });

  it('opens only web addresses', () => {
    expect(webAddress('https://github.com/acme/site/pull/1')).toBe('https://github.com/acme/site/pull/1');
    for (const bad of ['javascript:alert(1)', '/x', '', null]) expect(webAddress(bad)).toBeNull();
  });
});

describe('the task\'s git links', () => {
  it('leave out a pull request that has its own block, and nothing else', () => {
    const links = [
      { type: 'pr', url: 'https://github.com/Acme/site/pull/12/' }, { type: 'pr', url: 'https://github.com/acme/site/pull/120' },
      { type: 'branch', url: 'https://github.com/acme/site/pull/12' }, { type: 'pr', url: null },
    ];
    expect(linksBeside(links, [{ url: 'https://github.com/acme/site/pull/12' }])).toEqual(links.slice(1));
  });
});
