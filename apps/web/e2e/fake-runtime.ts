/**
 * A scripted runtime for the e2e stack: an assistant turn answers without
 * calling any model, so the panel's whole loop – send, queue, claim, stream,
 * answer – runs for real everywhere else.
 */
import type { RuntimeAdapter } from '../../api/src/domains/agents/runtime';

export function fakeAssistantRuntime(): RuntimeAdapter {
  return {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'e2e', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'e2e' }),
    suggestBranchSlug: async () => null,
    suggestConversationTitle: async ({ message }) => `About ${message.slice(0, 30)}`,
    run: async (input) => {
      // The person's message is the turn's last paragraph, after ordi's context block.
      const said = input.prompt.split('\n\n').at(-1) ?? '';
      // "Take your time" keeps the turn running, so a test can look at it from outside the panel.
      if (/take your time/i.test(said)) await new Promise((resolve) => { setTimeout(resolve, 4000); });
      const message = `I heard: ${said}`;
      await input.onEvent?.({ type: 'assistant', text: message, toolUses: [] });
      return {
        status: 'succeeded', sessionId: input.resume ?? `e2e-${Date.now()}`, message, error: null, retryAt: null, report: null,
        usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, costUsd: 0, turns: 1, durationMs: 1 },
      };
    },
  };
}
