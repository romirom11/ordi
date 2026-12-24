/**
 * The Claude adapter over a fake `query` (plan 2026-09-05-001, R33-R35,
 * KTD3): the child env carries exactly one credential and none of the API's
 * secrets, SDK messages become run events, the structured report decides
 * between done and needs_input, rate limits surface as rate_limited, and an
 * abort ends the run as failed.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildRuntimeEnv, CREDENTIAL_FD, createClaudeCodeAdapter, type QueryFn, extractSlug } from '../domains/agents/runtime/claude-code';
import type { RuntimeEvent, RuntimeRunInput } from '../domains/agents/runtime/types';

/** The run's checkout: a scratch directory of its own, never /tmp itself, which a real child's directory sweep would reach (ORD-62). */
const CHECKOUT = mkdtempSync(join(tmpdir(), 'ordi-runtime-'));

function msg<T extends Partial<SDKMessage>>(m: T): SDKMessage {
  return { uuid: '00000000-0000-0000-0000-000000000000', session_id: 'sess-1', ...m } as unknown as SDKMessage;
}

function resultOk(extra: Record<string, unknown> = {}): SDKMessage {
  return msg({
    type: 'result', subtype: 'success', is_error: false, num_turns: 3, duration_ms: 1200, duration_api_ms: 900,
    total_cost_usd: 0.42, result: 'All done', stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
    modelUsage: {}, permission_denials: [], ...extra,
  } as never);
}

function scripted(messages: SDKMessage[], seen?: { options?: Options; prompt?: string }): QueryFn {
  return ({ prompt, options }) => {
    if (seen) { seen.options = options; seen.prompt = prompt; }
    return (async function* () { for (const m of messages) yield m; })();
  };
}

function input(overrides: Partial<RuntimeRunInput> = {}): RuntimeRunInput & { events: RuntimeEvent[] } {
  const events: RuntimeEvent[] = [];
  return {
    prompt: 'Fix it', systemAppend: 'rules', cwd: CHECKOUT, configDir: '/tmp/cfg',
    credential: { kind: 'subscription', secret: 'sk-ant-oat01-secret' },
    mcpServers: { ordi: { type: 'http', url: 'http://localhost:3000/api/v1/mcp', headers: { Authorization: 'Bearer t' } } },
    maxTurns: 20, maxBudgetUsd: null, resume: null, allowedTools: ['Read'], disallowedTools: [],
    signal: new AbortController().signal,
    onEvent: (e) => { events.push(e); },
    events,
    ...overrides,
  };
}

describe('runtime env', () => {
  it('names where to read exactly one credential, and holds neither it nor the API secrets (ORD-71)', () => {
    process.env.DATABASE_URL = 'postgres://secret';
    const sub = buildRuntimeEnv({ kind: 'subscription', secret: 'oat' }, '/cfg');
    expect(sub.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe(String(CREDENTIAL_FD));
    expect(sub.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR).toBeUndefined();
    expect(sub.DATABASE_URL).toBeUndefined();
    expect(sub.ENCRYPTION_KEY).toBeUndefined();
    expect(sub.HOME).toBe('/cfg');
    expect(sub.CLAUDE_CONFIG_DIR).toBe('/cfg');
    const key = buildRuntimeEnv({ kind: 'api_key', secret: 'sk' }, '/cfg');
    expect(key.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR).toBe(String(CREDENTIAL_FD));
    expect(key.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBeUndefined();
    // The CLI passes its environment on to every command the agent runs: the secret is never in it.
    for (const env of [sub, key]) {
      expect(Object.values(env)).not.toContain('oat');
      expect(Object.values(env)).not.toContain('sk');
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    }
  });
});

describe('claude adapter', () => {
  it('passes the harness options the plan requires and turns messages into events and a report', async () => {
    const seen: { options?: Options; prompt?: string } = {};
    const adapter = createClaudeCodeAdapter(scripted([
      msg({ type: 'system', subtype: 'init', model: 'claude-test', mcp_servers: [{ name: 'ordi', status: 'connected' }], tools: [], cwd: '/tmp', permissionMode: 'dontAsk', apiKeySource: 'none', claude_code_version: 'x', slash_commands: [], output_style: 'default' } as never),
      msg({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Looking at the test' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { path: 'a.ts' } }] } } as never),
      msg({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'file contents' }] }] } } as never),
      resultOk({ structured_output: { status: 'done', summary: 'Fixed the retry', verification: 'pnpm test: 12 passed', risks: '', prUrl: null, branch: 'fix/AGT-1', question: null } }),
    ], seen));
    const inp = input({ maxBudgetUsd: 3, resume: 'prev-session' });
    const outcome = await adapter.run(inp);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.sessionId).toBe('sess-1');
    expect(outcome.report?.summary).toBe('Fixed the retry');
    expect(outcome.report?.verification).toBe('pnpm test: 12 passed');
    expect(outcome.report?.risks).toBeNull(); // blank reads as nothing to flag
    expect(outcome.usage).toMatchObject({ turns: 3, costUsd: 0.42, inputTokens: 100, outputTokens: 50 });
    expect(inp.events.map((e) => e.type)).toEqual(['init', 'assistant', 'tool_result']);
    expect(seen.prompt).toBe('Fix it');
    expect(seen.options).toMatchObject({
      permissionMode: 'dontAsk', strictMcpConfig: true, maxTurns: 20, maxBudgetUsd: 3, resume: 'prev-session', cwd: CHECKOUT,
      settingSources: ['project'], allowedTools: ['Read'],
    });
    expect((seen.options!.systemPrompt as { append: string }).append).toBe('rules');
    expect(seen.options!.env!.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe(String(CREDENTIAL_FD));
    expect(JSON.stringify(seen.options!.env)).not.toContain('sk-ant-oat01-secret');
    expect((seen.options!.mcpServers as Record<string, unknown>).ordi).toBeDefined();
    // The servers and their bearer go over stdin, not on the CLI's command line.
    expect(seen.options!.mcpServersDelivery).toBe('initialize');
  });

  it('an MCP-only run is offered no built-in tool and its hook refuses any tool that is not an MCP tool', async () => {
    type PreToolUse = NonNullable<NonNullable<Options['hooks']>['PreToolUse']>;
    const callHook = async (matchers: PreToolUse, toolName: string) => {
      const outputs = await Promise.all(matchers[0]!.hooks.map((h) => h({
        hook_event_name: 'PreToolUse', session_id: 'sess-1', transcript_path: '', cwd: CHECKOUT,
        tool_name: toolName, tool_input: {}, tool_use_id: `tu-${toolName}`,
      } as never, `tu-${toolName}`, { signal: new AbortController().signal })));
      return (outputs[0] as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision ?? 'none';
    };

    const mcpOnly: { options?: Options; prompt?: string } = {};
    // The run log fails on every write: the refusal holds regardless.
    const inp = input({ builtInTools: false, structuredReport: false, onEvent: () => { throw new Error('log down'); } });
    const outcome = await createClaudeCodeAdapter(scripted([resultOk({ result: 'Logged 2h on SUB-1.' })], mcpOnly)).run(inp);
    expect(mcpOnly.options!.tools).toEqual([]);
    // No settings file applies: its command hooks or allow rules stay out.
    expect(mcpOnly.options!.settingSources).toEqual([]);
    // No structured task report: the run ends with free text.
    expect(mcpOnly.options!.outputFormat).toBeUndefined();
    expect(outcome).toMatchObject({ status: 'succeeded', report: null, message: 'Logged 2h on SUB-1.' });
    const hooks = mcpOnly.options!.hooks!.PreToolUse!;
    for (const tool of ['Bash', 'Agent', 'Task', 'WebFetch', 'Read', 'Monitor', 'Workflow', 'CronCreate', 'SomeToolOfALaterRelease']) {
      expect(await callHook(hooks, tool)).toBe('deny');
    }
    expect(await callHook(hooks, 'mcp__ordi__get_task')).toBe('none');
    expect(await callHook(hooks, 'StructuredOutput')).toBe('none');
    // Logged when the log works.
    const logged = input({ builtInTools: false });
    const withLog: { options?: Options; prompt?: string } = {};
    await createClaudeCodeAdapter(scripted([resultOk()], withLog)).run(logged);
    expect(await callHook(withLog.options!.hooks!.PreToolUse!, 'Bash')).toBe('deny');
    expect(logged.events.some((e) => e.type === 'tool_use' && e.name === 'Bash')).toBe(true);

    const task: { options?: Options; prompt?: string } = {};
    await createClaudeCodeAdapter(scripted([resultOk()], task)).run(input());
    expect('tools' in task.options!).toBe(false);
    expect(task.options!.settingSources).toEqual(['project']);
    expect(task.options!.outputFormat).toMatchObject({ type: 'json_schema' });
    expect(await callHook(task.options!.hooks!.PreToolUse!, 'Bash')).toBe('none');
  });

  it('holds the answer of a run without a report to a schema when given one, and returns it as the text', async () => {
    const schema = { type: 'object', properties: { verdict: { type: 'string' } } };
    const text = (over: Partial<RuntimeRunInput> = {}) => input({ builtInTools: false, structuredReport: false, answerSchema: schema, ...over });
    const seen: { options?: Options } = {};
    // Even an answer that looks like a task's report is only an answer.
    const answer = { status: 'needs_input', summary: 'x', verdict: 'outside' };
    const held = await createClaudeCodeAdapter(scripted([resultOk({ result: 'Compared.', structured_output: answer })], seen)).run(text());
    expect(seen.options!.outputFormat).toEqual({ type: 'json_schema', schema });
    expect(held).toMatchObject({ status: 'succeeded', report: null, message: JSON.stringify(answer) });
    // An endpoint that ignores the schema: the text as it came.
    expect(await createClaudeCodeAdapter(scripted([resultOk({ result: 'outside, I think' })])).run(text())).toMatchObject({ status: 'succeeded', message: 'outside, I think' });
    const failed = msg({ type: 'result', subtype: 'error_max_structured_output_retries', is_error: true, num_turns: 5, duration_ms: 1, total_cost_usd: 0.1, usage: {}, errors: [] } as never);
    expect(await createClaudeCodeAdapter(scripted([failed])).run(text())).toMatchObject({ status: 'failed', failure: 'answer_shape' });
    expect((await createClaudeCodeAdapter(scripted([failed])).run(input())).failure).toBeNull();
  });

  it('streams a conversation\'s answer as it is written, coalesced, and only when asked to', async () => {
    const delta = (text: string) => msg({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } } as never);
    const start = msg({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: {} } } as never);
    const whole = msg({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Moved four tasks.' }] } } as never);
    const script = () => [start, delta('Moved'), delta(' four'), delta(' tasks.'), whole, resultOk({ result: 'Moved four tasks.' })];

    const streaming: { options?: Options; prompt?: string } = {};
    const inp = input({ builtInTools: false, structuredReport: false, streamText: true });
    await createClaudeCodeAdapter(scripted(script(), streaming)).run(inp);
    expect(streaming.options!.includePartialMessages).toBe(true);
    // The deltas of one flush window are one event; the whole message follows.
    expect(inp.events.filter((e) => e.type === 'partial')).toEqual([{ type: 'partial', text: 'Moved' }]);
    expect(inp.events.at(-1)).toMatchObject({ type: 'assistant', text: 'Moved four tasks.' });

    const plain: { options?: Options; prompt?: string } = {};
    const quiet = input({ builtInTools: false, structuredReport: false });
    await createClaudeCodeAdapter(scripted(script(), plain)).run(quiet);
    expect('includePartialMessages' in plain.options!).toBe(false);
    expect(quiet.events.some((e) => e.type === 'partial')).toBe(false);
  });

  it('a run without a report that saw a rejected rate limit and then answered succeeded; a task run so ended is rate-limited', async () => {
    const rejected = msg({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_900_000_000, rateLimitType: 'five_hour' } } as never);
    const answered = resultOk({ result: 'Logged 2h on SUB-1.' });
    const free = await createClaudeCodeAdapter(scripted([rejected, answered])).run(input({ builtInTools: false, structuredReport: false }));
    expect(free).toMatchObject({ status: 'succeeded', message: 'Logged 2h on SUB-1.', report: null });
    // An answer that happens to hold a 429 or a dollar amount is an answer (ORD-54).
    for (const answer of ['Sent invoice INV-1429.', 'Recorded the payment of $4,290.']) {
      const sent = await createClaudeCodeAdapter(scripted([rejected, resultOk({ result: answer })])).run(input({ builtInTools: false, structuredReport: false }));
      expect(sent).toMatchObject({ status: 'succeeded', message: answer });
    }
    // The SDK's own rate-limit error on the last assistant message is the limit.
    const sdkError = msg({ type: 'assistant', parent_tool_use_id: null, error: 'rate_limit', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: Rate limit reached' }] } } as never);
    const erred = await createClaudeCodeAdapter(scripted([sdkError, resultOk({ result: 'API Error: Rate limit reached' })])).run(input({ builtInTools: false, structuredReport: false }));
    expect(erred.status).toBe('rate_limited');
    // With no text, or with the limit's own words, it is still the limit.
    const silent = await createClaudeCodeAdapter(scripted([rejected, resultOk({ result: '' })])).run(input({ builtInTools: false, structuredReport: false }));
    expect(silent.status).toBe('rate_limited');
    const task = await createClaudeCodeAdapter(scripted([rejected, answered])).run(input());
    expect(task).toMatchObject({ status: 'rate_limited', failure: 'rate_limit' });
  });

  it('a subagent the run starts gets the run rules through a SubagentStart hook', async () => {
    const seen: { options?: Options; prompt?: string } = {};
    const adapter = createClaudeCodeAdapter(scripted([resultOk()], seen));
    const rules = 'Rules:\n- Do not push.\n- Never print secrets.';
    await adapter.run(input({ systemAppend: rules }));
    const matchers = seen.options!.hooks!.SubagentStart!;
    expect(matchers).toHaveLength(1);
    const hookInput = {
      hook_event_name: 'SubagentStart' as const, session_id: 'sess-1', transcript_path: '', cwd: '/tmp',
      agent_id: 'agent-1', agent_type: 'general-purpose',
    };
    const outputs = await Promise.all(matchers[0]!.hooks.map((h) => h(hookInput, undefined, { signal: new AbortController().signal })));
    expect(outputs).toHaveLength(1);
    const out = outputs[0] as { continue?: boolean; hookSpecificOutput?: { hookEventName: string; additionalContext?: string } };
    expect(out.continue).toBe(true);
    expect(out.hookSpecificOutput?.hookEventName).toBe('SubagentStart');
    expect(out.hookSpecificOutput?.additionalContext).toContain(rules);
    expect(out.hookSpecificOutput?.additionalContext).toMatch(/structured report .* not yours/);
    // The rules point at the brief's run context, which a subagent never sees: it is told where the secrets are instead.
    expect(out.hookSpecificOutput?.additionalContext).toContain('You do not get the task brief, its run context or its block id');
    expect(out.hookSpecificOutput?.additionalContext).toContain('SECRET_<NAME> variables in your environment');
    // The main agent still gets the rules as the system prompt append.
    expect((seen.options!.systemPrompt as { append: string }).append).toBe(rules);
  });

  describe('a turn after the report (a background command, Monitor event or subagent finished)', () => {
    const report = { status: 'done', summary: 'Fixed the retry', prUrl: null, branch: null, question: null };
    const budget = msg({
      type: 'result', subtype: 'error_max_budget_usd', is_error: true, num_turns: 1, duration_ms: 50, duration_api_ms: 40,
      total_cost_usd: 5.2, usage: { input_tokens: 7, output_tokens: 3 }, modelUsage: {}, permission_denials: [], stop_reason: null, errors: ['Reached maximum budget ($5)'],
    } as never);

    it('keeps the report, and what the late turn said follows the summary', async () => {
      const ev = input();
      const outcome = await createClaudeCodeAdapter(scripted([
        resultOk({ structured_output: report, result: 'Reported.' }),
        resultOk({ result: 'The build finished green.', num_turns: 1, total_cost_usd: 0.5, usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 1 } }),
      ])).run(ev);
      expect(outcome).toMatchObject({ status: 'succeeded', error: null, report: { status: 'done', summary: 'Fixed the retry\n\nAfter the report: The build finished green.' } });
      expect(outcome.message).toBe('Reported.\n\nAfter the report: The build finished green.');
      // Turns and tokens add up across the results; the cost is the session's total, from the last one.
      expect(outcome.usage).toMatchObject({ turns: 4, inputTokens: 120, outputTokens: 55, cacheReadInputTokens: 11, costUsd: 0.5, durationMs: 2400 });
    });

    it('a later turn that makes a report of its own replaces the first', async () => {
      const asked = await createClaudeCodeAdapter(scripted([
        resultOk({ structured_output: report }),
        resultOk({ structured_output: { ...report, status: 'needs_input', question: 'v1 or v2?' } }),
      ])).run(input());
      expect(asked).toMatchObject({ status: 'needs_input', report: { question: 'v1 or v2?', summary: 'Fixed the retry' } });
    });

    it('an error result after the report (the budget) ends the run with the report, and says so', async () => {
      const ev = input();
      const outcome = await createClaudeCodeAdapter(scripted([resultOk({ structured_output: report }), budget])).run(ev);
      expect(outcome).toMatchObject({ status: 'succeeded', error: null, report: { status: 'done' } });
      expect(outcome.report!.summary).toBe('Fixed the retry\n\nA background step failed after the report: error_max_budget_usd: Reached maximum budget ($5)');
      expect(outcome.usage).toMatchObject({ turns: 4, costUsd: 5.2 });
      expect(ev.events).toContainEqual({ type: 'log', message: 'A turn after the report failed: error_max_budget_usd: Reached maximum budget ($5)' });
      // A needs_input report stays needs_input.
      const asked = await createClaudeCodeAdapter(scripted([resultOk({ structured_output: { ...report, status: 'needs_input', question: 'v1?' } }), budget])).run(input());
      expect(asked).toMatchObject({ status: 'needs_input', report: { question: 'v1?' } });
    });

    it('a rate limit or a raise after the report ends the run with the report, not parked or failed', async () => {
      const limited = await createClaudeCodeAdapter(scripted([
        resultOk({ structured_output: report }),
        msg({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour' } } as never),
        resultOk({ result: "You've hit your 5-hour limit", is_error: true, num_turns: 1 }),
      ])).run(input());
      expect(limited).toMatchObject({ status: 'succeeded', error: null, retryAt: null, report: { status: 'done' } });
      expect(limited.report!.summary).toContain("A background step failed after the report: You've hit your 5-hour limit");
      const raised = await createClaudeCodeAdapter(() => (async function* () {
        yield resultOk({ structured_output: report });
        throw new Error('API Error: 400 prompt is too long');
      })()).run(input());
      expect(raised).toMatchObject({ status: 'succeeded', error: null, report: { status: 'done' } });
      expect(raised.report!.summary).toContain('A background step failed after the report: API Error: 400 prompt is too long');
      // Without a report the same errors still fail or park the run.
      expect(await createClaudeCodeAdapter(scripted([resultOk(), budget])).run(input())).toMatchObject({ status: 'failed', failure: 'max_budget' });
    });

    /** A query that yields these messages and then stays open, as the CLI does while a background command runs, until it is aborted. */
    const lingering = (messages: SDKMessage[]): QueryFn => ({ options }) => (async function* () {
      for (const m of messages) yield m;
      const signal = options!.abortController!.signal;
      await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
      throw new Error('Claude Code process aborted by user');
    })();

    it('stops a run that is still going a grace period after its report, and ends with the report', async () => {
      const ev = input({ reportGraceMs: 50 });
      const started = Date.now();
      const outcome = await createClaudeCodeAdapter(lingering([resultOk({ structured_output: report })])).run(ev);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(outcome).toMatchObject({ status: 'succeeded', error: null, report: { status: 'done' } });
      expect(outcome.report!.summary).toBe('Fixed the retry\n\nA background step was still running 0 s after the report and was stopped.');
      expect(ev.events).toContainEqual({ type: 'log', message: 'Stopped the run 0 s after its report: a background step was still running' });
      // A needs_input report stays needs_input.
      const asked = await createClaudeCodeAdapter(lingering([resultOk({ structured_output: { ...report, status: 'needs_input', question: 'v1?' } })])).run(input({ reportGraceMs: 50 }));
      expect(asked).toMatchObject({ status: 'needs_input', report: { question: 'v1?' } });
    });

    it('the worker\'s own stop is not the grace: a cancel after the report, or a run with no report, ends as the worker stopped it', async () => {
      const cancel = new AbortController();
      const cancelled = createClaudeCodeAdapter(lingering([resultOk({ structured_output: report })])).run(input({ signal: cancel.signal, reportGraceMs: 60_000 }));
      setTimeout(() => cancel.abort(), 20);
      expect(await cancelled).toMatchObject({ status: 'failed', report: null, error: expect.stringContaining('aborted') });
      // No report, no grace: the run stays open until the worker stops it (here at once).
      const timeout = new AbortController();
      const noReport = createClaudeCodeAdapter(lingering([])).run(input({ signal: timeout.signal, reportGraceMs: 10 }));
      setTimeout(() => timeout.abort(), 100);
      expect(await noReport).toMatchObject({ status: 'failed', report: null });
    });

    it('a rate limit seen before the report does not turn a later turn\'s plain text into a failure', async () => {
      const outcome = await createClaudeCodeAdapter(scripted([
        msg({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour' } } as never),
        resultOk({ structured_output: report }),
        resultOk({ result: 'Noted the build.', num_turns: 1 }),
      ])).run(input());
      expect(outcome).toMatchObject({ status: 'succeeded', error: null, report: { summary: 'Fixed the retry\n\nAfter the report: Noted the build.' } });
    });

    it('a raise after an error result adds nothing the result did not say; a different raise is added', async () => {
      const raising = (error: string): QueryFn => () => (async function* () {
        yield resultOk({ structured_output: report });
        yield budget;
        throw new Error(error);
      })();
      const same = await createClaudeCodeAdapter(raising('Claude Code returned an error result: Reached maximum budget ($5)')).run(input());
      expect(same.report!.summary.match(/A background step failed/g)).toHaveLength(1);
      const other = await createClaudeCodeAdapter(raising('socket hang up')).run(input());
      expect(other.report!.summary).toContain('A background step failed after the report: error_max_budget_usd: Reached maximum budget ($5)');
      expect(other.report!.summary).toContain('A background step failed after the report: socket hang up');
    });

    it('keeps what turns after the report add to the summary bounded', async () => {
      const outcome = await createClaudeCodeAdapter(scripted([
        resultOk({ structured_output: report }),
        ...Array.from({ length: 5 }, (_, i) => resultOk({ result: `${i}`.repeat(1000), num_turns: 1 })),
      ])).run(input());
      expect(outcome.report!.summary.length).toBeLessThanOrEqual('Fixed the retry\n\n'.length + 1500);
      expect(outcome.report!.summary.endsWith('…')).toBe(true);
    });
  });

  it('a needs_input report ends the run as needs_input with the question', async () => {
    const adapter = createClaudeCodeAdapter(scripted([
      resultOk({ structured_output: { status: 'needs_input', summary: 'Which API?', prUrl: null, branch: null, question: 'v1 or v2?' } }),
    ]));
    const outcome = await adapter.run(input());
    expect(outcome.status).toBe('needs_input');
    expect(outcome.report?.question).toBe('v1 or v2?');
  });

  it('a rejected rate limit event marks the run rate_limited with the reset time', async () => {
    const adapter = createClaudeCodeAdapter(scripted([
      msg({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour' } } as never),
      msg({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 1, duration_ms: 10, duration_api_ms: 5, total_cost_usd: 0, usage: {}, modelUsage: {}, permission_denials: [], stop_reason: null } as never),
    ]));
    const outcome = await adapter.run(input());
    expect(outcome.status).toBe('rate_limited');
    expect(outcome.retryAt).toBe(1_800_000_000 * 1000);
  });

  it('a usage-limit error text without an event still counts as rate limited', async () => {
    const adapter = createClaudeCodeAdapter(scripted([
      resultOk({ is_error: true, result: "You've hit your usage limit for this week" }),
    ]));
    expect((await adapter.run(input())).status).toBe('rate_limited');
  });

  it('max turns is a failure with the subtype as the error', async () => {
    const adapter = createClaudeCodeAdapter(scripted([
      msg({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 20, duration_ms: 10, duration_api_ms: 5, total_cost_usd: 1, usage: {}, modelUsage: {}, permission_denials: [], stop_reason: null } as never),
    ]));
    const outcome = await adapter.run(input());
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toBe('error_max_turns');
  });

  it('a thrown query is a failure, not a crash', async () => {
    const adapter = createClaudeCodeAdapter(() => { throw new Error('spawn ENOENT'); });
    const outcome = await adapter.run(input());
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('ENOENT');
  });

  it('suggestBranchSlug asks haiku for one turn without tools and validates the answer', async () => {
    const seen: { options?: Options; prompt?: string } = {};
    const adapter = createClaudeCodeAdapter(scripted([resultOk({ result: 'Show Remaining Leave Days\n' })], seen));
    const slug = await adapter.suggestBranchSlug({ title: 'Додати доступну кількість днів відпустки', description: 'щоб не брати більше, ніж є', credential: { kind: 'subscription', secret: 's' }, configDir: '/tmp/cfg' });
    expect(slug).toBe('show-remaining-leave-days');
    expect(seen.options).toMatchObject({ model: 'haiku', maxTurns: 1, tools: [], settingSources: [] });
    expect(seen.prompt).toContain('днів відпустки');
    expect(seen.options!.env!.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR).toBe(String(CREDENTIAL_FD));
    // Garbage, an error result or a throw all mean "no suggestion".
    expect(await createClaudeCodeAdapter(scripted([resultOk({ result: '???' })])).suggestBranchSlug({ title: 't', description: '', credential: { kind: 'api_key', secret: 'k' }, configDir: '/tmp' })).toBeNull();
    expect(await createClaudeCodeAdapter(scripted([resultOk({ is_error: true, result: 'nope' })])).suggestBranchSlug({ title: 't', description: '', credential: { kind: 'api_key', secret: 'k' }, configDir: '/tmp' })).toBeNull();
    expect(await createClaudeCodeAdapter(() => { throw new Error('down'); }).suggestBranchSlug({ title: 't', description: '', credential: { kind: 'api_key', secret: 'k' }, configDir: '/tmp' })).toBeNull();
  });

  it('extractSlug keeps only a usable kebab-case answer', () => {
    expect(extractSlug('`add-leave-balance`')).toBe('add-leave-balance');
    expect(extractSlug('Sure! Here it is:\nadd leave balance to profile')).toBe('sure-here-it-is');
    expect(extractSlug('1234')).toBeNull();
    expect(extractSlug('')).toBeNull();
    expect(extractSlug('a'.repeat(80))).toHaveLength(50);
  });

  it('verify reports the model and refuses on an auth error', async () => {
    const ok = createClaudeCodeAdapter(scripted([
      msg({ type: 'system', subtype: 'init', model: 'claude-test', mcp_servers: [], tools: [], cwd: '/tmp', permissionMode: 'dontAsk', apiKeySource: 'none', claude_code_version: 'x', slash_commands: [], output_style: 'default' } as never),
      resultOk({ result: 'OK' }),
    ]));
    expect(await ok.verify({ kind: 'api_key', secret: 'sk' }, { configDir: '/tmp' })).toEqual({ ok: true, error: null, model: 'claude-test' });
    const bad = createClaudeCodeAdapter(scripted([
      msg({ type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed', message: { role: 'assistant', content: [] } } as never),
    ]));
    expect((await bad.verify({ kind: 'api_key', secret: 'sk' }, { configDir: '/tmp' })).ok).toBe(false);
  });
});

describe('project secrets in the runtime environment (plan 2026-11-05-001, U4)', () => {
  it('adds them to the Claude Code environment without replacing its own variables', async () => {
    const seen: { options?: Options } = {};
    const adapter = createClaudeCodeAdapter(scripted([resultOk()], seen));
    await adapter.run(input({ extraEnv: { SECRET_STRIPE_TEST: 'sk_test_value', HOME: '/elsewhere' } }));
    const env = seen.options!.env as Record<string, string>;
    expect(env.SECRET_STRIPE_TEST).toBe('sk_test_value');
    expect(env.HOME).toBe('/tmp/cfg');
  });

  it('gives Codex its built environment only, never the worker process\'s', async () => {
    const { createCodexAdapter } = await import('../domains/agents/runtime/codex');
    const { EventEmitter } = await import('node:events');
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const configDir = await mkdtemp(join(tmpdir(), 'codex-env-'));
    process.env.DATABASE_URL = 'postgres://worker-secret';
    process.env.ENCRYPTION_KEY = 'f'.repeat(64);
    let childEnv: Record<string, string> | undefined;
    const spawn = ((_cmd: string, _args: string[], opts: { env: Record<string, string> }) => {
      childEnv = opts.env;
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      setImmediate(() => child.emit('close', 0));
      return child;
    }) as never;
    const adapter = createCodexAdapter({ spawn, prepareHome: async () => {} });
    await adapter.run(input({ configDir, credential: { kind: 'api_key', secret: 'sk-openai', provider: 'openai' } as never, extraEnv: { SECRET_STRIPE_TEST: 'sk_test_value' } }));
    expect(childEnv!.SECRET_STRIPE_TEST).toBe('sk_test_value');
    expect(childEnv!.DATABASE_URL).toBeUndefined();
    expect(childEnv!.ENCRYPTION_KEY).toBeUndefined();
    expect(childEnv!.CODEX_HOME).toBe(configDir);
    delete process.env.ENCRYPTION_KEY;
  });
});
