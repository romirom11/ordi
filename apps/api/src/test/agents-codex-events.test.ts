/**
 * The Codex event reader on the events a recording cannot produce on demand
 * (an MCP call, a failed turn). Their shapes are those of codex-rs
 * exec/src/exec_events.rs; the recorded runs are in agents-runtime-replay.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCodexEventReader, jsonFromAnswer, readCodexEvents } from '../domains/agents/runtime/codex-events';
import { createCodexAdapter } from '../domains/agents/runtime/codex';
import type { RuntimeEvent, RuntimeRunInput } from '../domains/agents/runtime/types';

/** The run's checkout: a scratch directory of its own, never /tmp itself, which a real child's directory sweep would reach (ORD-62). */
const CHECKOUT = mkdtempSync(join(tmpdir(), 'ordi-codex-events-'));

const line = (ev: unknown) => `${JSON.stringify(ev)}\n`;

function spawnPrinting(stdout: string, exitCode: number, stderr = '') {
  return (() => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', exitCode);
    });
    return child;
  }) as never;
}

function runInput(): RuntimeRunInput {
  return {
    prompt: 'Fix it', systemAppend: '', cwd: CHECKOUT, configDir: '/tmp/codex-events-test',
    credential: { kind: 'api_key', secret: 'sk', provider: 'openai' } as never,
    mcpServers: {}, maxTurns: 20, maxBudgetUsd: null, resume: null, allowedTools: [], disallowedTools: [],
    signal: new AbortController().signal, onEvent: () => {},
  };
}

describe('codex event reader', () => {
  it('logs an ordi tool call under the name Claude Code gives it', () => {
    const events: RuntimeEvent[] = [];
    const reader = createCodexEventReader({ onEvent: (e) => { events.push(e); } });
    const call = { id: 'item_4', type: 'mcp_tool_call', server: 'ordi', tool: 'get_task', arguments: { taskId: 'ORD-12' }, result: null, error: null, status: 'in_progress' };
    reader.push(line({ type: 'item.started', item: call }));
    reader.push(line({ type: 'item.completed', item: { ...call, status: 'completed', result: { content: [{ type: 'text', text: '{"ref":"ORD-12"}' }], structured_content: null } } }));
    reader.push(line({ type: 'item.completed', item: { ...call, id: 'item_5', status: 'failed', error: { message: 'not_found' } } }));
    expect(events).toEqual([
      { type: 'tool_use', toolUseId: 'item_4', name: 'mcp__ordi__get_task', input: { taskId: 'ORD-12' } },
      { type: 'tool_result', toolUseId: 'item_4', text: '{"ref":"ORD-12"}', isError: false },
      { type: 'tool_result', toolUseId: 'item_5', text: 'not_found', isError: true },
    ]);
  });

  it('marks a command that exited non-zero as an error', () => {
    const events: RuntimeEvent[] = [];
    const reader = createCodexEventReader({ onEvent: (e) => { events.push(e); } });
    reader.push(line({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'false', aggregated_output: '', exit_code: 1, status: 'failed' } }));
    expect(events).toEqual([{ type: 'tool_result', toolUseId: 'item_1', text: '', isError: true }]);
  });

  it('reads a last line that has no newline, and ignores what it does not know', () => {
    const state = readCodexEvents(`not json\n${line({ type: 'thread.started', thread_id: 't-1' })}${line({ type: 'item.completed', item: { id: 'x', type: 'some_future_item' } })}{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":2}}`);
    expect(state).toEqual({ threadId: 't-1', lastAgentMessage: '', usage: { input: 10, cached: 4, output: 2 }, failure: null });
  });

  it('fails a run with Codex\'s words for a failed turn, not the agent\'s output', async () => {
    const stdout = line({ type: 'thread.started', thread_id: 't-2' })
      + line({ type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'npm test', aggregated_output: 'lots of test output', exit_code: 0, status: 'completed' } })
      + line({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } });
    const outcome = await createCodexAdapter({ spawn: spawnPrinting(stdout, 1), prepareHome: async () => {} }).run(runInput());
    expect(outcome.status).toBe('failed');
    expect(outcome.sessionId).toBe('t-2');
    expect(outcome.error).toBe('stream disconnected before completion');
  });
});

describe('the report in a final answer', () => {
  it('is the whole answer, its last line or a fenced block', () => {
    expect(jsonFromAnswer('{"status":"done"}')).toEqual({ status: 'done' });
    expect(jsonFromAnswer('All done.\n{"status":"done"}')).toEqual({ status: 'done' });
    expect(jsonFromAnswer('Here it is:\n```json\n{"status":"blocked"}\n```\nThanks')).toEqual({ status: 'blocked' });
    expect(jsonFromAnswer('No JSON here')).toBeNull();
  });
});

describe('codex helper answers', () => {
  it('names the branch from the model\'s answer, not from the usage line after it', async () => {
    const stdout = line({ type: 'thread.started', thread_id: 't-3' })
      + line({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'fix-login-form-validation' } })
      + line({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5 } });
    const adapter = createCodexAdapter({ spawn: spawnPrinting(stdout, 0), prepareHome: async () => {} });
    const slug = await adapter.suggestBranchSlug({ title: 'Fix the login form', description: '', credential: { kind: 'api_key', secret: 'sk' } as never, configDir: '/tmp/codex-events-test' });
    expect(slug).toBe('fix-login-form-validation');
  });
});

describe('codex live log', () => {
  it('a stuck log write neither holds the outcome nor turns a finished run into a cancelled one', async () => {
    const stdout = line({ type: 'thread.started', thread_id: 't-6' })
      + line({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '{"status":"done","summary":"Done."}' } });
    const controller = new AbortController();
    const pending = createCodexAdapter({ spawn: spawnPrinting(stdout, 0), prepareHome: async () => {} })
      .run({ ...runInput(), signal: controller.signal, onEvent: () => new Promise<void>(() => {}) });
    // Codex has exited; the log is stuck. A cancel now releases the run.
    setTimeout(() => controller.abort(), 50);
    const outcome = await pending;
    expect(outcome.status).toBe('succeeded');
    expect(outcome.sessionId).toBe('t-6');
  });
});

describe('codex rate limits', () => {
  const commandPrinting = (output: string) => line({ type: 'item.completed', item: { id: 'item_0', type: 'command_execution', command: 'npm test', aggregated_output: output, exit_code: 1, status: 'failed' } });

  it('a tool that prints 429 or "rate limit" does not park the run', async () => {
    const stdout = line({ type: 'thread.started', thread_id: 't-4' })
      + commandPrinting('listening on port 4290\n✗ returns 429 when the rate limit is hit')
      + line({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } });
    const outcome = await createCodexAdapter({ spawn: spawnPrinting(stdout, 1), prepareHome: async () => {} }).run(runInput());
    expect(outcome.status).toBe('failed');
  });

  it('Codex reporting a usage limit parks the run', async () => {
    const stdout = line({ type: 'thread.started', thread_id: 't-5' })
      + line({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 2 hours." } });
    const outcome = await createCodexAdapter({ spawn: spawnPrinting(stdout, 1), prepareHome: async () => {} }).run(runInput());
    expect(outcome.status).toBe('rate_limited');
    expect(outcome.sessionId).toBe('t-5');
  });

  it('a 429 on stderr parks the run', async () => {
    const outcome = await createCodexAdapter({ spawn: spawnPrinting('', 1, 'Error: exceeded retry limit, last status: 429 Too Many Requests'), prepareHome: async () => {} }).run(runInput());
    expect(outcome.status).toBe('rate_limited');
  });
});
