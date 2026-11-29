/**
 * Reads what `codex exec --json` prints (ORD-53): one JSON event per line,
 * as recorded in src/test/fixtures/runtimes/codex-*.jsonl.
 *
 *   thread.started  {thread_id}             the session a follow-up resumes
 *   turn.started / turn.completed {usage}   one per exec; usage is the thread's running total
 *   turn.failed {error: {message}}          the turn ended on an error
 *   item.started / item.updated / item.completed {item}
 *     agent_message {text}                  what the model said; the last one is its answer
 *     command_execution {command, aggregated_output, exit_code, status}
 *     mcp_tool_call {server, tool, arguments, result, error, status}
 *     file_change {changes: [{path, kind}]}, web_search {query},
 *     reasoning, todo_list, error {message}
 *   error {message}                         a fatal stream error
 *
 * Anything else is ignored, so a release that adds an event type does not
 * break a run.
 */
import type { RuntimeEvent } from './types';

export interface CodexRunState {
  threadId: string | null;
  /** The text of the last agent_message: the answer the report is read from. */
  lastAgentMessage: string;
  /**
   * The thread's token totals as of the last turn.completed: Codex reports
   * the running total of the whole thread, earlier runs included, not this
   * turn alone. `input` counts the cached tokens too.
   */
  usage: { input: number; cached: number; output: number };
  /** The message of a turn.failed or error event: Codex's own words for why the run stopped. */
  failure: string | null;
}

type Json = Record<string, unknown>;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** The text of an MCP tool result: its text content blocks, else the JSON. */
function mcpResultText(item: Json): { text: string; isError: boolean } {
  const error = item.error as Json | null | undefined;
  if (error && typeof error === 'object') return { text: str(error.message) || JSON.stringify(error), isError: true };
  const result = item.result as Json | null | undefined;
  if (!result || typeof result !== 'object') return { text: '', isError: item.status === 'failed' };
  const content = Array.isArray(result.content) ? (result.content as Json[]) : [];
  const text = content.map((c) => str(c.text)).filter(Boolean).join('\n');
  return { text: text || JSON.stringify(result.structured_content ?? result), isError: item.status === 'failed' };
}

/**
 * A line reader for the event stream. Feed it stdout as it arrives with
 * `push` (chunks may split lines); `end` reads a last unterminated line.
 * Each event that belongs in the live log goes to `onEvent`, in order.
 */
export function createCodexEventReader(opts: { model?: string | null; onEvent?: (event: RuntimeEvent) => void } = {}) {
  const state: CodexRunState = { threadId: null, lastAgentMessage: '', usage: { input: 0, cached: 0, output: 0 }, failure: null };
  let buffer = '';
  const emit = (event: RuntimeEvent) => opts.onEvent?.(event);

  const handleItem = (phase: 'started' | 'updated' | 'completed', item: Json) => {
    const id = str(item.id);
    switch (item.type) {
      case 'agent_message':
        if (phase !== 'completed') return;
        state.lastAgentMessage = str(item.text);
        emit({ type: 'assistant', text: str(item.text), toolUses: [] });
        return;
      case 'command_execution':
        if (phase === 'started') emit({ type: 'tool_use', toolUseId: id, name: 'shell', input: { command: str(item.command) } });
        if (phase === 'completed') {
          const exit = item.exit_code;
          emit({ type: 'tool_result', toolUseId: id, text: str(item.aggregated_output), isError: item.status === 'failed' || (typeof exit === 'number' && exit !== 0) });
        }
        return;
      case 'mcp_tool_call':
        // The name Claude Code gives the same tool, so the log reads alike.
        if (phase === 'started') emit({ type: 'tool_use', toolUseId: id, name: `mcp__${str(item.server)}__${str(item.tool)}`, input: item.arguments ?? null });
        if (phase === 'completed') emit({ type: 'tool_result', toolUseId: id, ...mcpResultText(item) });
        return;
      case 'file_change': {
        if (phase !== 'completed') return;
        const changes = Array.isArray(item.changes) ? (item.changes as Json[]) : [];
        const what = changes.map((c) => `${str(c.kind) || 'update'} ${str(c.path)}`).join(', ');
        if (what) emit({ type: 'log', message: `${item.status === 'failed' ? 'Failed to change' : 'Changed'}: ${what}` });
        return;
      }
      case 'web_search':
        if (phase === 'completed' && str(item.query)) emit({ type: 'log', message: `Searched the web: ${str(item.query)}` });
        return;
      case 'error':
        // A non-fatal warning inside the turn; turn.failed and error carry the fatal ones.
        if (phase === 'completed' && str(item.message)) emit({ type: 'log', message: `Codex: ${str(item.message)}` });
        return;
      default:
        // reasoning, todo_list and types a later release adds.
        return;
    }
  };

  const handle = (ev: Json) => {
    switch (ev.type) {
      case 'thread.started':
        state.threadId = str(ev.thread_id) || state.threadId;
        if (state.threadId) emit({ type: 'init', sessionId: state.threadId, model: opts.model ?? '', mcpServers: [] });
        return;
      case 'turn.completed': {
        const u = (ev.usage ?? {}) as Json;
        state.usage = { input: num(u.input_tokens), cached: num(u.cached_input_tokens), output: num(u.output_tokens) };
        return;
      }
      case 'turn.failed':
        state.failure = str((ev.error as Json | undefined)?.message) || 'The Codex turn failed';
        return;
      case 'error':
        state.failure = str(ev.message) || 'Codex reported an error';
        return;
      case 'item.started': case 'item.updated': case 'item.completed': {
        const item = ev.item as Json | undefined;
        if (item && typeof item === 'object') handleItem(ev.type.slice(5) as 'started' | 'updated' | 'completed', item);
        return;
      }
      default:
        return;
    }
  };

  const line = (raw: string) => {
    const t = raw.trim();
    if (!t.startsWith('{')) return;
    let ev: unknown;
    try { ev = JSON.parse(t); } catch { return; }
    if (ev && typeof ev === 'object') handle(ev as Json);
  };

  return {
    state,
    push(chunk: string) {
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        line(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
      }
    },
    end() {
      if (buffer) line(buffer);
      buffer = '';
    },
  };
}

/** Reads a whole stdout at once: for the short helper calls. */
export function readCodexEvents(stdout: string): CodexRunState {
  const reader = createCodexEventReader();
  reader.push(stdout);
  reader.end();
  return reader.state;
}

/**
 * The JSON object a final answer holds: all of it, its last line, or a
 * fenced ```json block, in that order.
 */
export function jsonFromAnswer(text: string): unknown | null {
  const tries = [text.trim(), text.trim().split('\n').pop()?.trim() ?? ''];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/g;
  for (const m of text.matchAll(fenced)) tries.push(m[1]!.trim());
  for (const t of tries) {
    if (!t.startsWith('{')) continue;
    try { return JSON.parse(t); } catch { /* next */ }
  }
  return null;
}
