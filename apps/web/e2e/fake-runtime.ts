/**
 * A scripted runtime for the e2e stack: an assistant turn answers without
 * calling any model, so the panel's whole loop – send, queue, claim, stream,
 * answer – runs for real everywhere else.
 */
import type { RuntimeAdapter } from '../../api/src/domains/agents/runtime';

type McpServers = Parameters<RuntimeAdapter['run']>[0]['mcpServers'];

/** One call of an ordi tool over MCP with the turn's own token, as the model's harness makes it. */
async function callTool(servers: McpServers, name: string, args: Record<string, unknown>): Promise<string> {
  const { url, headers } = servers.ordi as { url: string; headers?: Record<string, string> };
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return res.text();
}

export function fakeAssistantRuntime(): RuntimeAdapter {
  return {
    runtime: 'claude_code',
    available: async () => ({ ok: true, version: 'e2e', error: null }),
    verify: async () => ({ ok: true, error: null, model: 'e2e' }),
    suggestBranchSlug: async () => null,
    suggestConversationTitle: async ({ message }) => `About ${message.slice(0, 30)}`,
    run: async (input) => {
      const usage = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, costUsd: 0, turns: 1, durationMs: 1 };
      // A text asked for in the content editor has no tools: a draft of what
      // it is about, or the first sentence of the text (content-ai.spec.ts).
      if (Object.keys(input.mcpServers).length === 0) {
        // "Save as a skill" (skills.spec.ts): a draft of the chat's first message.
        const asked = /<conversation>\nPerson: ([^\n]*)/.exec(input.prompt)?.[1];
        if (asked) {
          const draft = `NAME: From a chat\nDESCRIPTION: Drafted by the e2e model\nINSTRUCTION:\nDo again: ${asked}`;
          return { status: 'succeeded', sessionId: `e2e-${Date.now()}`, message: draft, error: null, retryAt: null, report: null, usage };
        }
        if (input.prompt.includes('Compare the request with the scope')) {
          if (/take your time/i.test(input.prompt)) await new Promise((resolve) => { setTimeout(resolve, 4000); });
          return { status: 'succeeded', sessionId: `e2e-${Date.now()}`, message: scopeVerdict(input.prompt), error: null, retryAt: null, report: null, usage };
        }
        // A change order's text (change-orders.spec.ts): what was asked for, and one task.
        if (input.prompt.includes('Write the description and the tasks')) {
          return { status: 'succeeded', sessionId: `e2e-${Date.now()}`, message: JSON.stringify({ description: 'Price page\n\nOne page with your prices, in the style of the other pages.', tasks: ['Design the price page', 'Build the price page'] }), error: null, retryAt: null, report: null, usage };
        }
        const about = /<about>\n([\s\S]*?)\n<\/about>/.exec(input.prompt)?.[1];
        const text = /<text>\n([\s\S]*?)\n<\/text>/.exec(input.prompt)?.[1] ?? '';
        const message = about ? `A post about ${about}.\n===\nIts second part.` : `${text.split('. ')[0]!.replace(/\.$/, '')}.`;
        return { status: 'succeeded', sessionId: `e2e-${Date.now()}`, message, error: null, retryAt: null, report: null, usage };
      }
      // "run <name>" in words: the skill is looked up and read, as the real assistant does (skills.spec.ts).
      const wanted = /(?:^|\n\n)run (?:my )?"([^"]+)"$/i.exec(input.prompt)?.[1];
      if (wanted) {
        const { url, headers } = input.mcpServers.ordi as { url: string; headers: Record<string, string> };
        const call = async (name: string, args: Record<string, unknown>) => {
          const res = await fetch(url, {
            method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          });
          await input.onEvent?.({ type: 'tool_use', toolUseId: name, name: `mcp__ordi__${name}`, input: args });
          return JSON.parse((await res.json()).result.content[0].text);
        };
        const { id } = (await call('list_skills', {})).data.find((x: { name: string }) => x.name === wanted);
        const read = await call('get_skill', { skillId: id });
        const message = read.needsConfirm ? `"${read.name}" was written by ${read.owner}. Read it and run it below.` : `I follow: ${read.instruction}`;
        return { status: 'succeeded', sessionId: `e2e-${Date.now()}`, message, error: null, retryAt: null, report: null, usage };
      }
      // An automation told to comment on a task does, through ordi's own MCP
      // server, and reports it (automation-dry-run.spec.ts).
      const comment = /Comment on (\w+-\d+): ([^\n]+)/.exec(input.prompt);
      if (comment && !input.resume) {
        const [, ref, text] = comment as unknown as [string, string, string];
        const { url, headers } = input.mcpServers.ordi as { url: string; headers: Record<string, string> };
        const res = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'comment_on_task', arguments: { taskId: ref, text } } }),
        });
        if (!res.ok) throw new Error(`comment_on_task: ${res.status} ${await res.text()}`);
        const summary = `Commented on ${ref}.`;
        return {
          status: 'succeeded', sessionId: `e2e-${Date.now()}`, message: summary, error: null, retryAt: null, usage,
          report: { status: 'done', summary, verification: null, risks: null, prUrl: null, branch: null, question: null, nothingToReport: false },
        };
      }
      // The person's message is the turn's last paragraph, after ordi's context block.
      const said = input.prompt.split('\n\n').at(-1) ?? '';
      // "Take your time" keeps the turn running, so a test can look at it from outside the panel.
      if (/take your time/i.test(said)) await new Promise((resolve) => { setTimeout(resolve, 4000); });
      // "Delete the Review status of WEB, tasks go to Done": a call that waits for approval.
      const status = /^Delete the (.+) status of (\S+), tasks go to (.+)$/.exec(said.trim());
      const proposed = status && (await callTool(input.mcpServers, 'delete_workflow_status', { project: status[2], status: status[1], moveTasksTo: status[3] })).includes('proposed');
      const message = proposed ? 'I proposed it: it waits for your approval.' : `I heard: ${said}`;
      await input.onEvent?.({ type: 'assistant', text: message, toolUses: [] });
      return {
        status: 'succeeded', sessionId: input.resume ?? `e2e-${Date.now()}`, message, error: null, retryAt: null, report: null,
        usage,
      };
    },
  };
}

/** The first scope line that shares a word with the client's request decides; thanks ask for nothing. */
function scopeVerdict(prompt: string): string {
  const request = [...prompt.matchAll(/<people_text [^>]*source="request(?:_title)?"[^>]*>\n([\s\S]*?)\n<\/people_text/g)].map((m) => m[1]).join(' ').toLowerCase();
  const stems = (text: string) => (text.toLowerCase().match(/\p{L}{5,}/gu) ?? []).map((w) => w.slice(0, 5));
  const lines = [...prompt.matchAll(/^([IX]\d+)\. (.+)$/gm)].map((m) => ({ id: m[1]!, text: m[2]! }));
  const hit = lines.reverse().find((l) => stems(l.text).some((w) => request.includes(w)));
  if (/^(thank|дякую)/.test(request)) return JSON.stringify({ asked: '', reason: '', verdict: 'not_a_request', line: null });
  if (!hit) return JSON.stringify({ asked: '', reason: 'The scope says nothing about it.', verdict: 'unclear', line: null });
  const outside = hit.id.startsWith('X');
  return JSON.stringify({ asked: '', reason: `They ask for ${hit.text.toLowerCase()}, which the scope lists as ${outside ? 'not included' : 'included'}.`, verdict: outside ? 'outside' : 'inside', line: hit.id });
}
