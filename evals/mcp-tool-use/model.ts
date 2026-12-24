/**
 * The models a sample can run on: Claude through the Messages API with tool
 * use (the `api` backend), and a scripted model for the CI tests that never
 * calls a paid API. The `agent-sdk` backend is in agent-sdk.ts.
 *
 * No refusal fallback is configured on purpose: a fallback would answer with
 * another model and grade that one. A refusal is recorded as the sample's
 * stop reason and fails it.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { ModelSession, ModelStep, SteppedModel, ToolCall, ToolOutcome, ToolSpec, Usage } from './harness';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const DEFAULT_MODEL = 'claude-opus-5-5';

/** USD per million tokens, Anthropic first-party rates as of 2026-11. Unknown models report tokens and no cost. */
const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

export function costUsd(model: string, usage: Usage): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return (usage.inputTokens * p.input + usage.outputTokens * p.output
    + usage.cacheReadTokens * p.cacheRead + usage.cacheWriteTokens * p.cacheWrite) / 1_000_000;
}

function stopOf(reason: string | null): string {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'end';
  return reason ?? 'other';
}

export function claudeModel(opts: { model: string; effort: Effort; client?: Anthropic }): SteppedModel {
  const client = opts.client ?? new Anthropic({ maxRetries: 4 });
  return {
    id: opts.model,
    start({ system, prompt, tools, reportSchema }): ModelSession {
      const apiTools: Anthropic.Tool[] = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      }));
      const messages: Anthropic.MessageParam[] = [{ role: 'user', content: prompt }];
      return {
        async step(results: ToolOutcome[] | null): Promise<ModelStep> {
          if (results) {
            // Every result of one turn in one user message, errors included.
            messages.push({
              role: 'user',
              content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.text, is_error: r.isError })),
            });
          }
          const response = await client.messages.create({
            model: opts.model,
            max_tokens: 16000,
            system,
            tools: apiTools,
            messages,
            thinking: { type: 'adaptive' },
            output_config: { effort: opts.effort, ...(reportSchema ? { format: { type: 'json_schema' as const, schema: reportSchema } } : {}) },
            // Tools and system are identical across samples and turns: cache the prefix.
            cache_control: { type: 'ephemeral' },
          });
          // The whole content goes back, thinking blocks included, unchanged.
          messages.push({ role: 'assistant', content: response.content });
          const text = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('\n');
          const calls: ToolCall[] = response.content
            .filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
            .map((b) => ({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }));
          const u = response.usage;
          return {
            text,
            calls,
            stop: stopOf(response.stop_reason),
            usage: {
              inputTokens: u.input_tokens,
              outputTokens: u.output_tokens,
              cacheReadTokens: u.cache_read_input_tokens ?? 0,
              cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
            },
          };
        },
      };
    },
  };
}

/**
 * A model that plays a fixed script, for tests: each entry is the next step,
 * or a function of the results the previous calls returned.
 */
export function scriptedModel(
  script: Array<{ text?: string; calls?: Array<Omit<ToolCall, 'id'>> } | ((results: ToolOutcome[] | null) => { text?: string; calls?: Array<Omit<ToolCall, 'id'>> })>,
): SteppedModel & { seenTools: ToolSpec[] } {
  const model = {
    id: 'scripted',
    seenTools: [] as ToolSpec[],
    start({ tools }: { system: string; prompt: string; tools: ToolSpec[] }): ModelSession {
      model.seenTools = tools;
      let i = 0;
      let n = 0;
      return {
        async step(results) {
          const entry = script[i++];
          const plan = typeof entry === 'function' ? entry(results) : entry ?? { text: '' };
          const calls = (plan.calls ?? []).map((c) => ({ ...c, id: `call_${++n}` }));
          return {
            text: plan.text ?? '',
            calls,
            stop: calls.length ? 'tool_use' : 'end',
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          };
        },
      };
    },
  };
  return model;
}
