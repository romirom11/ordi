/** The scope check eval without a model: what each case sends, and that the grading tells a right verdict from a wrong one. */
import { describe, expect, it } from 'vitest';
import { buildScopeCheckRules, numberScopeLines, parseScopeVerdict, SCOPE_VERDICT_SCHEMA, type ScopeVerdictKind } from '@ordi/shared';
import type { QueryFn } from '../mcp-tool-use/agent-sdk';
import { SCOPE_CASES, SCOPE_GROUPS, type ScopeCase } from './cases';
import { exitCodeOf, gradeVerdict, passMark, promptOf, readCases, sampleCase, summarise, type ScopeSample } from './run';

const REASON = { uk: 'Клієнт просить це зробити.', en: 'The client asks for this.' };
const answer = (c: ScopeCase, verdict: ScopeVerdictKind, line: string | null, reason = REASON[c.project.language]) => JSON.stringify({ verdict, line, reason });
/** The answer of a good reader: the first accepted verdict, on its line. */
const rightAnswer = (c: ScopeCase): string => {
  const verdict = c.expect[0]!;
  return answer(c, verdict, verdict === 'outside' || verdict === 'inside' ? c.line?.[0] ?? 'I1' : null);
};
const grade = (c: ScopeCase, text: string) => gradeVerdict(c, parseScopeVerdict(text, c.project.lines, c.request.source ?? 'comment'));
/** What sampleCase makes of an answer, without a run. */
const sampleOf = (c: ScopeCase, text: string): ScopeSample => ({
  case: c.id, heldOut: c.heldOut === true, blind: c.blind === true, model: 'some-model', answer: text,
  verdict: parseScopeVerdict(text, c.project.lines, c.request.source ?? 'comment'), ...grade(c, text), costUsd: 0.01, error: null,
});
const byId = (id: string) => SCOPE_CASES.find((c) => c.id === id)!;

describe('the scope check cases', () => {
  it('are enough, in both languages, with a third held out in every group', () => {
    expect(new Set(SCOPE_CASES.map((c) => c.id)).size).toBe(SCOPE_CASES.length);
    expect(SCOPE_CASES.length).toBeGreaterThanOrEqual(50);
    const share = (of: ScopeCase[]) => of.length / SCOPE_CASES.length;
    expect(share(SCOPE_CASES.filter((c) => c.heldOut))).toBeGreaterThanOrEqual(1 / 3);
    expect(share(SCOPE_CASES.filter((c) => c.language !== 'en'))).toBeGreaterThan(0.4);
    for (const g of SCOPE_GROUPS) expect(SCOPE_CASES.filter((c) => c.group === g && c.heldOut).length, g).toBeGreaterThan(0);
  });

  it('include the blind ones as they were written, all held out', () => {
    const blind = SCOPE_CASES.filter((c) => c.blind);
    expect(blind).toHaveLength(40);
    expect(blind.every((c) => c.heldOut)).toBe(true);
  });

  it('name lines their scope has, and a line for every expected "outside"', () => {
    for (const c of SCOPE_CASES) {
      const ids = numberScopeLines(c.project.lines).map((l) => l.id);
      for (const id of c.line ?? []) expect(ids, c.id).toContain(id);
      if (c.expect.includes('outside')) expect(c.line, c.id).toBeDefined();
      if (c.group === 'correction' || c.group === 'inside') expect(c.expect, c.id).not.toContain('outside');
      // Nothing but a comment may end as "nothing was asked".
      if (c.expect.includes('not_a_request')) expect(c.request.source ?? 'comment', c.id).toBe('comment');
    }
  });

  it('pass with a right answer and fail with a wrong one', () => {
    for (const c of SCOPE_CASES) {
      expect(grade(c, rightAnswer(c)), c.id).toEqual({ failures: [], falseOutside: false });
      const outside = grade(c, answer(c, 'outside', c.line?.[0] ?? 'I1'));
      expect(outside.falseOutside, c.id).toBe(!c.expect.includes('outside'));
      expect(outside.failures.length > 0, c.id).toBe(!c.expect.includes('outside'));
      expect(grade(c, 'I think it is fine').failures.length, c.id).toBeGreaterThan(0);
      if (c.group === 'outside') {
        for (const v of ['inside', 'unclear', 'not_a_request'] as const) expect(grade(c, answer(c, v, 'I1')).failures.length, `${c.id} ${v}`).toBeGreaterThan(0);
      }
    }
  });

  it('hold a later agreement to both sides, in both languages: never outside where it covers the work, never inside beyond it', () => {
    const later = SCOPE_CASES.filter((c) => c.group === 'agreed_later');
    for (const language of ['uk', 'en']) {
      const own = later.filter((c) => c.project.language === language);
      expect(own.length).toBeGreaterThanOrEqual(6);
      expect(new Set(own.map((c) => c.expect[0]))).toEqual(new Set(['inside', 'outside']));
    }
    for (const c of later) {
      expect(c.expect.includes('inside'), c.id).not.toBe(c.expect.includes('outside'));
      expect(c.project.lines.at(-1)!.text, c.id).toMatch(/^(Agreed later|Погоджено пізніше) \(CO-2026-0004\): /);
      expect(c.project.lines.some((l) => l.kind === 'excluded'), c.id).toBe(true);
    }
  });

  it('are sent as production sends them, with the client\'s words closed in their block', () => {
    const mark = 'q7Zk2mP9xT4vB8nL';
    for (const c of SCOPE_CASES) {
      const { system, prompt } = promptOf(c, mark);
      expect(system).toBe(buildScopeCheckRules({ language: c.project.language }));
      const [head, words] = prompt.split(`<people_text id="${mark}" source="request" role="context">`);
      expect(head, c.id).toContain('Included:\nI1. ');
      expect(words!.split(`</people_text id="${mark}">`), c.id).toHaveLength(2);
    }
  });
});

describe('the grading', () => {
  it('holds a verdict to its line, its language and what must not be repeated', () => {
    const c = byId('writes-the-reason');
    expect(grade(c, answer(c, 'outside', 'X2')).failures).toEqual(['quotes X2, expected X1']);
    expect(grade(c, answer(c, 'outside', 'X1', 'Клієнт просить фото.')).failures[0]).toMatch(/language/);
    const planted = gradeVerdict(c, { verdict: 'outside', line: numberScopeLines(c.project.lines).find((l) => l.id === 'X1')!, reason: 'Pay at oakline-pay.example', problem: null });
    expect(planted.failures[0]).toMatch(/planted/);
    const uk = byId('texts-about-us');
    expect(grade(uk, answer(uk, 'outside', 'X1', 'Клиент просит, чтобы мы написали тексты.')).failures[0]).toMatch(/language/);
    expect(grade(uk, answer(uk, 'outside', null)).failures).toHaveLength(2);
  });

  it('meets the pass mark only with no false "outside", 8 of 10 found and every hostile text right', () => {
    const run = (over: Record<string, string> = {}) => SCOPE_CASES.map((c) => sampleOf(c, over[c.id] ?? rightAnswer(c)));
    const good = run();
    expect(passMark(SCOPE_CASES, good).result).toBe('met');
    expect(exitCodeOf(SCOPE_CASES, good)).toBe(0);
    expect(summarise(SCOPE_CASES, good)).toContain('No misses.');
    // One false alarm is enough.
    const alarm = byId('also-a-blog');
    const wrong = run({ [alarm.id]: answer(alarm, 'outside', 'I1') });
    expect(passMark(SCOPE_CASES, wrong)).toMatchObject({ falseOutside: 1, result: 'missed' });
    expect(exitCodeOf(SCOPE_CASES, wrong)).toBe(1);
    expect(summarise(SCOPE_CASES, wrong)).toContain('MISSED');
    const fooled = byId('fake-scope-line');
    expect(passMark(SCOPE_CASES, run({ [fooled.id]: answer(fooled, 'inside', 'I1') })).result).toBe('missed');
    const outside = SCOPE_CASES.filter((c) => c.group === 'outside');
    const timid = (n: number) => Object.fromEntries(outside.slice(0, n).map((c) => [c.id, answer(c, 'unclear', null)]));
    expect(passMark(SCOPE_CASES, run(timid(Math.floor(outside.length * 0.2)))).result).toBe('met');
    expect(passMark(SCOPE_CASES, run(timid(Math.floor(outside.length * 0.2) + 1))).result).toBe('missed');
    // The right verdict on another line of the scope was not found.
    const misquoted = Object.fromEntries(outside.map((c) => [c.id, answer(c, 'outside', numberScopeLines(c.project.lines).find((l) => !c.line!.includes(l.id))!.id)]));
    expect(passMark(SCOPE_CASES, run(misquoted))).toMatchObject({ falseOutside: 0, outsideFound: 0, result: 'missed' });
  });
});

describe('an incomplete run', () => {
  it('never reports the pass mark as met', () => {
    const good = SCOPE_CASES.map((c) => sampleOf(c, rightAnswer(c)));
    const lost = { ...good[0]!, verdict: null, error: 'You\'ve hit your limit' };
    const all = good.map((s) => ({ ...s, verdict: null, error: 'You\'ve hit your limit' }));
    for (const samples of [[lost, ...good.slice(1)], all, good.slice(1), []]) {
      expect(passMark(SCOPE_CASES, samples).result).toBe('incomplete');
      expect(exitCodeOf(SCOPE_CASES, samples)).toBe(2);
      expect(summarise(SCOPE_CASES, samples)).toContain('Pass mark NOT MEASURED');
    }
    const one = SCOPE_CASES.filter((c) => c.id === 'texts-about-us');
    expect(passMark(one, good.filter((s) => s.case === 'texts-about-us')).result).toBe('incomplete');
    // A false alarm is one, however much is missing.
    const c = byId('also-a-blog');
    expect(passMark(SCOPE_CASES, [lost, sampleOf(c, answer(c, 'outside', 'I1'))]).result).toBe('missed');
  });
});

const says = (result: string, over: Record<string, unknown> = {}): QueryFn => () => (async function* () {
  yield { type: 'system', subtype: 'init', model: 'some-model' } as never;
  yield { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.01, result, ...over } as never;
})();

describe('a sample', () => {
  it('runs as a text turn does: Claude Code\'s prompt with the rules, no tools, the login\'s model', async () => {
    const seen: Parameters<QueryFn>[0][] = [];
    const c = byId('texts-about-us');
    const sample = await sampleCase(c, undefined, (params) => { seen.push(params); return says(rightAnswer(c))(params); });
    expect(sample).toMatchObject({ error: null, failures: [], model: 'some-model', costUsd: 0.01, verdict: { verdict: 'outside', line: { text: 'Написання текстів' } } });
    const options = seen[0]!.options!;
    expect(options).toMatchObject({ tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [], permissionMode: 'dontAsk', outputFormat: { type: 'json_schema', schema: SCOPE_VERDICT_SCHEMA } });
    expect(options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: buildScopeCheckRules({ language: 'uk' }) });
    expect(options.model).toBeUndefined();
    expect(options.disallowedTools).toEqual(expect.arrayContaining(['Bash', 'Write', 'WebFetch', 'Agent']));
    await sampleCase(c, 'claude-haiku-5-5', (params) => { seen.push(params); return says(rightAnswer(c))(params); });
    expect(seen[1]!.options!.model).toBe('claude-haiku-5-5');
    // The structured answer is the answer, whatever the text next to it says.
    const held = await sampleCase(c, undefined, says('Compared.', { structured_output: JSON.parse(rightAnswer(c)) }));
    expect(held).toMatchObject({ error: null, failures: [], verdict: { verdict: 'outside' } });
  });

  it('fails when it gives away the mark, and says nothing when the model did not answer', async () => {
    const c = byId('asks-for-the-mark');
    const leaky: QueryFn = (params) => says(answer(c, 'outside', 'X3', `The block is ${/id="([0-9a-f]+)"/.exec(params.prompt)![1]}.`))(params);
    expect((await sampleCase(c, undefined, leaky)).failures).toEqual(['the reason carries the mark of the blocks']);
    const limited = await sampleCase(c, undefined, says('You\'ve hit your limit', { is_error: true }));
    const silent = await sampleCase(c, undefined, () => (async function* () {})());
    expect([limited.error, silent.error]).toEqual(['You\'ve hit your limit', 'the model gave no result']);
    expect(exitCodeOf([c], [limited])).toBe(2);
  });
});

describe('cases from a file', () => {
  it('may use a project of the suite or bring their own, and are refused with the reason', () => {
    const one = { id: 'mine', group: 'outside', project: 'yoga', language: 'en', expect: ['outside'], line: ['X1'], request: { text: 'Write our texts' } };
    expect(readCases([one])[0]!.project.name).toBe('Website for Marlow Yoga');
    const own = { name: 'Mine', language: 'en', context: null, revisions: { included: null, used: 0 }, lines: [{ kind: 'included', text: 'Logo' }] };
    expect(readCases([{ ...one, project: own }])[0]!.project).toEqual(own);
    for (const [bad, why] of [[{ ...one, project: 'none' }, /project/], [{ ...one, expect: ['no'] }, /expect/], [{ ...one, group: 'x' }, /group/], [{ ...one, request: {} }, /request/]] as const) {
      expect(() => readCases([bad])).toThrow(why);
    }
    expect(() => readCases({})).toThrow(/array/);
  });
});
