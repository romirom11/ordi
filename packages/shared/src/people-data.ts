/**
 * Taking people's private data out of what a messenger turn reads (plan
 * 2026-12-24-006, KD7). It is always out, whatever the settings. Called where
 * a tool's result is filtered (packages/mcp/src/restrictions.ts).
 */
import { beginsAsJson } from './amounts';
import { MCP_PEOPLE_FIELDS } from './mcp-restrictions';

const FIELDS: ReadonlyMap<string, ReadonlySet<string>> = new Map(Object.entries(MCP_PEOPLE_FIELDS).map(([tool, fields]) => [tool, new Set<string>(fields)]));

/** Whether this tool's results are people's records. */
export const readsPeople = (tool: string): boolean => FIELDS.has(tool);

/** Left out as well, and nobody's secret: not worth a word to the model. */
const PLAIN = new Set(['avatar', 'employeeAvatar', 'version', 'createdAt', 'updatedAt', 'createdBy', 'createdFrom', 'source', 'canRecruit', 'canApproveLeave']);

/** The refusal names the kind of leave and what is left of it: "Not enough Sick leave left: 3 day(s) requested, 1 available". */
const NOT_ENOUGH = /Not enough .+? left: .+? day\(s\) requested, .+? available/g;

/** A people tool's result as text, with the fields a messenger may have and no others. Another tool's is left as it is. */
export function resultTextWithoutPrivate(tool: string, text: string): { text: string; removed: number } {
  const keep = FIELDS.get(tool);
  if (!keep) return { text, removed: 0 };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (!parsed || typeof parsed !== 'object') {
    // JSON cut short somewhere is left out whole: read as a sentence, its fields would pass.
    if (beginsAsJson(text)) return { text: '[private data hidden]', removed: 1 };
    const clean = text.replace(NOT_ENOUGH, 'Not enough leave left');
    return { text: clean, removed: clean === text ? 0 : 1 };
  }
  let removed = 0;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(v)) {
      if (keep.has(key)) out[key] = walk(item);
      // An empty field says nothing was there to hide.
      else if (!PLAIN.has(key) && item !== null && item !== '' && !(Array.isArray(item) && !item.length)) removed += 1;
    }
    return out;
  };
  const value = walk(parsed);
  return { text: JSON.stringify(value), removed };
}
