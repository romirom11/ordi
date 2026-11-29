/**
 * How the assistant's answers and live work read in the panel (plan
 * 2026-11-28-001, R26, R27, KD9). Pure, so the rules are unit-tested.
 *
 * An answer is Markdown turned into the editor's JSON document
 * (markdownToDoc) and drawn by the read-only renderer: no HTML from the model
 * ever reaches the page. A link to an ordi page becomes a record chip that
 * opens in the app; any other link stays an ordinary link.
 */
import { markdownToDoc, MCP_TOOLS, type McpToolMeta } from '@ordi/shared';

type Node = { type?: string; text?: string; marks?: { type: string; attrs?: Record<string, unknown> }[]; content?: Node[]; attrs?: Record<string, unknown> };

/** The kind of record a path opens, for the chip's look. */
function kindOf(path: string): string {
  if (/\/tasks\//.test(path)) return 'task';
  if (/^\/projects\//.test(path)) return 'project';
  if (/^\/kb\//.test(path)) return 'page';
  if (/^\/(crm|companies|deals|leads|contacts)\b/.test(path)) return 'crm';
  if (/^\/finance\b|\/invoices\//.test(path)) return 'invoice';
  if (/^\/people\b/.test(path)) return 'person';
  return 'link';
}

/** The in-app path of an address on one of `origins`, or null for anywhere else. */
export function appPath(href: string, origins: readonly string[]): string | null {
  if (href.startsWith('/') && !href.startsWith('//')) return href;
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (!origins.includes(url.origin)) return null;
  return `${url.pathname}${url.search}${url.hash}` || '/';
}

function chips(node: Node, origins: readonly string[]): Node {
  if (node.type === 'text') {
    const link = node.marks?.find((m) => m.type === 'link');
    const path = typeof link?.attrs?.href === 'string' ? appPath(link.attrs.href, origins) : null;
    if (!path || !node.text) return node;
    return { type: 'entityMention', attrs: { label: node.text, url: path, kind: kindOf(path) } };
  }
  return Array.isArray(node.content) ? { ...node, content: node.content.map((c) => chips(c, origins)) } : node;
}

/** The answer as a document for the read-only renderer, with ordi links as chips. */
export function answerDoc(markdown: string, origins: readonly string[]): unknown {
  return chips(markdownToDoc(markdown) as Node, origins);
}

export interface RunEventLike { seq: number; type: string; payload: Record<string, unknown> }

export interface ActivityLine {
  tool: string;
  /** The tool's title in the catalog (English); the panel translates the ones it knows. */
  title: string;
  kind: McpToolMeta['kind'] | 'other';
  count: number;
  failed: number;
}

const ORDI_PREFIX = /^mcp__ordi__/;

/**
 * The turn's tool calls as a few readable lines: the same tool called in a
 * row is one line with a count ("Change a task's status ×4"), and a call
 * that answered an error is counted as failed.
 */
export function activityLines(events: readonly RunEventLike[]): ActivityLine[] {
  const failed = new Set(events.filter((e) => e.type === 'tool_result' && e.payload.isError === true).map((e) => String(e.payload.toolUseId ?? '')));
  const lines: ActivityLine[] = [];
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    if (e.type !== 'tool_use') continue;
    const tool = String(e.payload.name ?? '').replace(ORDI_PREFIX, '');
    if (!tool) continue;
    const meta = (MCP_TOOLS as Record<string, McpToolMeta | undefined>)[tool];
    const last = lines[lines.length - 1];
    const bad = failed.has(String(e.payload.toolUseId ?? '')) ? 1 : 0;
    if (last && last.tool === tool) {
      last.count += 1;
      last.failed += bad;
    } else {
      lines.push({ tool, title: meta?.title ?? tool.replace(/_/g, ' '), kind: meta?.kind ?? 'other', count: 1, failed: bad });
    }
  }
  return lines;
}

/**
 * What the model has written so far in the turn: its latest text – a whole
 * message, or the one it is still writing (`partial`, streamed as it comes).
 */
export function streamingText(events: readonly RunEventLike[]): string {
  const said = [...events].sort((a, b) => a.seq - b.seq).filter((e) => (e.type === 'assistant' || e.type === 'partial') && typeof e.payload.text === 'string' && e.payload.text.trim());
  return said.length ? String(said[said.length - 1]!.payload.text) : '';
}
