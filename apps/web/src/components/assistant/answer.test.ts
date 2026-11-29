/**
 * The assistant's answers and live work in the panel (R26, R27, KD9): ordi
 * links become chips, nothing else does, and tool calls read as a few lines.
 */
import { describe, expect, it } from 'vitest';
import { activityLines, answerDoc, appPath, streamingText } from './answer';

const ORIGINS = ['https://ordi.example.test'];

describe('an answer', () => {
  it('turns a link to an ordi page into a record chip that opens in the app', () => {
    const doc = answerDoc('Moved [CONTENT-1](https://ordi.example.test/projects/p1/tasks/t1) to review.', ORIGINS) as any;
    const nodes = doc.content[0].content;
    expect(nodes).toContainEqual({ type: 'entityMention', attrs: { label: 'CONTENT-1', url: '/projects/p1/tasks/t1', kind: 'task' } });
  });

  it('keeps a link elsewhere an ordinary link, and drops HTML to text', () => {
    const doc = answerDoc('See [docs](https://example.com/x) <script>alert(1)</script>', ORIGINS) as any;
    const nodes = doc.content[0].content as any[];
    expect(nodes.some((n) => n.type === 'entityMention')).toBe(false);
    expect(nodes.find((n) => n.marks?.[0]?.type === 'link')?.marks[0].attrs.href).toBe('https://example.com/x');
    expect(JSON.stringify(doc)).not.toMatch(/"type":"(html|script)"/);
  });

  it('reads a root-relative path as in-app, a protocol-relative one as not', () => {
    expect(appPath('/finance/invoices/i1', ORIGINS)).toBe('/finance/invoices/i1');
    expect(appPath('//evil.test/x', ORIGINS)).toBeNull();
    expect(appPath('https://ordi.example.test.evil.test/x', ORIGINS)).toBeNull();
  });
});

describe('a turn\'s activity', () => {
  const ev = (seq: number, type: string, payload: Record<string, unknown>) => ({ seq, type, payload });

  it('collapses the same tool called in a row into one line, counting failures', () => {
    const lines = activityLines([
      ev(1, 'tool_use', { toolUseId: 'a', name: 'mcp__ordi__list_tasks' }),
      ev(2, 'tool_use', { toolUseId: 'b', name: 'mcp__ordi__update_task_status' }),
      ev(3, 'tool_use', { toolUseId: 'c', name: 'mcp__ordi__update_task_status' }),
      ev(4, 'tool_result', { toolUseId: 'c', isError: true, text: '[forbidden]' }),
      ev(5, 'tool_use', { toolUseId: 'd', name: 'mcp__ordi__update_task_status' }),
    ]);
    expect(lines).toEqual([
      { tool: 'list_tasks', title: 'List tasks', kind: 'read', count: 1, failed: 0 },
      { tool: 'update_task_status', title: 'Change a task\'s status', kind: 'write', count: 3, failed: 1 },
    ]);
  });

  it('streams the message being written, and the whole message replaces it', () => {
    const partials = [ev(1, 'partial', { text: 'Moving the' }), ev(2, 'partial', { text: 'Moving the four tasks' })];
    expect(streamingText(partials)).toBe('Moving the four tasks');
    expect(streamingText([...partials, ev(3, 'assistant', { text: 'Moving the four tasks to Next week.' })])).toBe('Moving the four tasks to Next week.');
  });

  it('shows the latest text the model wrote', () => {
    expect(streamingText([ev(1, 'assistant', { text: 'Looking…' }), ev(3, 'assistant', { text: '' }), ev(2, 'assistant', { text: 'Found 4.' })])).toBe('Found 4.');
  });
});
