/**
 * The runtime adapters against what the runtimes really emit (ORD-59). The
 * transcripts in fixtures/runtimes were recorded from the Claude Agent SDK
 * and `codex exec --json`, and fixtures/runtimes/README.md says how to record
 * them again. Hand-written frames are for what a recording cannot produce on
 * demand, and they live in agents-runtime.test.ts.
 *
 * When an adapter gets something wrong, mark the case `it.fails` with the
 * task that fixes it: it passes while the bug is there, and the fix turns it
 * into a plain `it`.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { createClaudeCodeAdapter, type QueryFn } from '../domains/agents/runtime/claude-code';
import { createCodexAdapter } from '../domains/agents/runtime/codex';
import type { RuntimeEvent, RuntimeOutcome, RuntimeRunInput } from '../domains/agents/runtime/types';
import { sessionLost } from '../workers/agent-runs';

/** The run's checkout: a scratch directory of its own, never /tmp itself, which a real child's directory sweep would reach (ORD-62). */
const CHECKOUT = mkdtempSync(join(tmpdir(), 'ordi-replay-'));
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'runtimes');
const read = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');
const lines = (name: string): Record<string, unknown>[] =>
  read(name).split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);

function runInput(overrides: Partial<RuntimeRunInput> = {}): RuntimeRunInput & { events: RuntimeEvent[] } {
  const events: RuntimeEvent[] = [];
  return {
    prompt: 'Fix it', systemAppend: 'rules', cwd: CHECKOUT, configDir: '/tmp/replay-home',
    credential: { kind: 'subscription', secret: 'secret' },
    mcpServers: {}, maxTurns: 20, maxBudgetUsd: null, resume: null, allowedTools: [], disallowedTools: [],
    signal: new AbortController().signal,
    onEvent: (e) => { events.push(e); },
    events,
    ...overrides,
  };
}

// ── Claude ──

/** Plays a recording back through `query()`: the messages, then the error the SDK raised, when it did. */
function replayClaude(name: string): QueryFn {
  const recorded = lines(name);
  return () => (async function* () {
    for (const m of recorded) {
      if ('thrown' in m) throw new Error(String(m.thrown));
      yield m as unknown as SDKMessage;
    }
  })();
}

async function runClaude(name: string, overrides: Partial<RuntimeRunInput> = {}) {
  const input = runInput(overrides);
  const outcome = await createClaudeCodeAdapter(replayClaude(name)).run(input);
  return { outcome, events: input.events };
}

describe('Claude Agent SDK 0.3.261, replayed', () => {
  it('a fresh run: the session, the report, usage and the live log', async () => {
    const { outcome, events } = await runClaude('claude-0.3.261-fresh.jsonl');
    expect(outcome.status).toBe('succeeded');
    expect(outcome.sessionId).toBe('8ebe6f6f-f575-46ea-a1d3-e211e4172b27');
    expect(outcome.report).toMatchObject({ status: 'done', summary: expect.stringContaining('NOTE.txt') });
    expect(outcome.usage.turns).toBe(5);
    expect(outcome.usage.costUsd).toBeGreaterThan(0);
    expect(outcome.usage.outputTokens).toBeGreaterThan(0);
    expect(events[0]).toMatchObject({ type: 'init', sessionId: '8ebe6f6f-f575-46ea-a1d3-e211e4172b27' });
    expect(events.some((e) => e.type === 'assistant' && e.toolUses.some((t) => t.name === 'Bash'))).toBe(true);
    expect(events.some((e) => e.type === 'tool_result' && e.text === 'hello')).toBe(true);
  });

  it('a resumed run keeps the session it continued', async () => {
    const { outcome } = await runClaude('claude-0.3.261-resume.jsonl', { resume: '8ebe6f6f-f575-46ea-a1d3-e211e4172b27' });
    expect(outcome.status).toBe('succeeded');
    expect(outcome.sessionId).toBe('8ebe6f6f-f575-46ea-a1d3-e211e4172b27');
    expect(outcome.report?.summary).toContain('ok again');
  });

  it('a lost session is recognised, so the worker starts a fresh one', async () => {
    // The SDK yields an error_during_execution result whose errors[] names the
    // missing session, then raises the same text.
    const { outcome } = await runClaude('claude-0.3.261-lost.jsonl', { resume: '00000000-0000-0000-0000-000000000000' });
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toMatch(/No conversation found with session ID/);
    expect(sessionLost(outcome)).toBe(true);
  });

  it('a lost session is recognised from the result alone, without the raise after it', async () => {
    const withoutRaise: QueryFn = () => (async function* () {
      for (const m of lines('claude-0.3.261-lost.jsonl')) if (!('thrown' in m)) yield m as unknown as SDKMessage;
    })();
    const input = runInput({ resume: '00000000-0000-0000-0000-000000000000' });
    const outcome = await createClaudeCodeAdapter(withoutRaise).run(input);
    expect(outcome.error).toMatch(/^error_during_execution: No conversation found with session ID/);
    expect(sessionLost(outcome)).toBe(true);
  });
});

// ── Codex ──

/** Plays a recording back as the `codex` child process: its stdout, its stderr, its exit code. */
function replayCodex(stem: string, exitCode: number) {
  const stdout = read(`${stem}.jsonl`);
  const stderr = read(`${stem}.stderr.txt`);
  return ((_cmd: string, _args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
    setImmediate(() => {
      // In chunks that split lines, as a pipe delivers them.
      for (let i = 0; i < stdout.length; i += 700) child.stdout.emit('data', Buffer.from(stdout.slice(i, i + 700)));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', exitCode);
    });
    return child;
  }) as never;
}

async function runCodex(stem: string, exitCode: number, overrides: Partial<RuntimeRunInput> = {}): Promise<{ outcome: RuntimeOutcome; events: RuntimeEvent[] }> {
  const input = runInput({ credential: { kind: 'api_key', secret: 'sk-openai', provider: 'openai' } as never, ...overrides });
  const outcome = await createCodexAdapter({ spawn: replayCodex(stem, exitCode), prepareHome: async () => {} }).run(input);
  return { outcome, events: input.events };
}

describe('codex-cli 0.172.0, replayed', () => {
  it('a fresh run that ends cleanly is not a failure', async () => {
    const { outcome } = await runCodex('codex-0.172.0-fresh', 0);
    expect(outcome.status).toBe('succeeded');
  });

  it('captures the thread id, so a follow-up can resume', async () => {
    const { outcome } = await runCodex('codex-0.172.0-fresh', 0);
    expect(outcome.sessionId).toBe('01a223f4-3488-7e23-b710-266a7c6f276a');
  });

  it('reads the report from the last agent message', async () => {
    const { outcome } = await runCodex('codex-0.172.0-fresh', 0);
    expect(outcome.report).toMatchObject({ status: 'done', summary: expect.stringContaining('NOTE.txt') });
  });

  it('counts the tokens turn.completed reports, cached input apart as for Claude', async () => {
    const { outcome } = await runCodex('codex-0.172.0-fresh', 0);
    expect(outcome.usage.inputTokens).toBe(51024 - 33536);
    expect(outcome.usage.cacheReadInputTokens).toBe(33536);
    expect(outcome.usage.outputTokens).toBe(129);
  });

  it('streams the session, agent messages and commands to the live log, in order', async () => {
    const { events } = await runCodex('codex-0.172.0-fresh', 0, { model: 'gpt-5' });
    expect(events[0]).toEqual({ type: 'init', sessionId: '01a223f4-3488-7e23-b710-266a7c6f276a', model: 'gpt-5', mcpServers: [] });
    expect(events.map((e) => e.type)).toEqual(['init', 'assistant', 'tool_use', 'tool_result', 'tool_use', 'tool_result', 'assistant']);
    expect(events[1]).toMatchObject({ type: 'assistant', text: expect.stringContaining('README.md') });
    expect(events[2]).toEqual({ type: 'tool_use', toolUseId: 'item_1', name: 'shell', input: { command: "/bin/zsh -lc 'cat README.md'" } });
    expect(events[3]).toEqual({ type: 'tool_result', toolUseId: 'item_1', text: 'hello\n', isError: false });
  });

  it('a resumed run counts only the tokens it added to the thread', async () => {
    // turn.completed carries the thread's running total: 129 output tokens
    // after the fresh run, 226 after the resume.
    const configDir = mkdtempSync(join(tmpdir(), 'codex-usage-'));
    await runCodex('codex-0.172.0-fresh', 0, { configDir });
    const { outcome } = await runCodex('codex-0.172.0-resume', 0, { configDir, resume: '01a223f4-3488-7e23-b710-266a7c6f276a' });
    expect(outcome.usage.outputTokens).toBe(226 - 129);
    expect(outcome.usage.cacheReadInputTokens).toBe(75008 - 33536);
    expect(outcome.usage.inputTokens).toBe((100388 - 51024) - (75008 - 33536));
  });

  it('a resumed run keeps its thread', async () => {
    const { outcome } = await runCodex('codex-0.172.0-resume', 0, { resume: '01a223f4-3488-7e23-b710-266a7c6f276a' });
    expect(outcome.sessionId).toBe('01a223f4-3488-7e23-b710-266a7c6f276a');
    expect(outcome.report?.summary).toContain('ok again');
  });

  it('a lost thread fails the run with Codex\'s own message', async () => {
    const { outcome } = await runCodex('codex-0.172.0-lost', 1, { resume: '00000000-0000-0000-0000-000000000000' });
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toMatch(/no rollout found for thread id/);
  });

  it('a lost thread is recognised, so the worker starts a fresh one', async () => {
    const { outcome } = await runCodex('codex-0.172.0-lost', 1, { resume: '00000000-0000-0000-0000-000000000000' });
    expect(sessionLost(outcome)).toBe(true);
  });
});
