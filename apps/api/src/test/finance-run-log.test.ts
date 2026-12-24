/**
 * What a run's log keeps of a finance tool's call: everyone who reads the
 * task reads the log, a guest of the project included, and amounts, rates and
 * costs need finance permissions (private-tools.ts).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { eq, getDb, schema } from '@ordi/db';
import { ulid } from 'ulid';
import { MCP_FINANCE_TOOLS, MCP_PEOPLE_FIELDS, MCP_SECRET_TOOLS, MCP_TOOLS } from '@ordi/shared';
import { resetDb, seedRolesAndUsers } from './helpers';
import { recordRunEvent } from '../domains/agents/run-events';
import { PRIVATE_RESULT_TEXT, isPrivateTool, privateToolLine } from '../domains/agents/private-tools';

let users: Awaited<ReturnType<typeof seedRolesAndUsers>>;
beforeAll(async () => { await resetDb(); users = await seedRolesAndUsers(); });

/** The names in a section of the MCP catalog. */
function toolsOf(name: string): string[] {
  const source = readFileSync(new URL('../../../../packages/shared/src/mcp-tools.ts', import.meta.url), 'utf8');
  const section = source.split(`// ── ${name} ──`)[1]!.split('// ── ')[0]!;
  return [...section.matchAll(/^ {2}([a-z_]+): \{/gm)].map((m) => m[1]!);
}

const financeTools = () => toolsOf('Finance');

describe('finance tools in the run log', () => {
  it('has a neutral line for every finance tool of the catalog', () => {
    const tools = financeTools();
    expect(tools.length).toBeGreaterThan(40);
    for (const tool of tools) expect(Object.keys(MCP_TOOLS), tool).toContain(tool);
    expect(tools.filter((t) => !isPrivateTool(`mcp__ordi__${t}`)), 'finance tools whose calls reach the run log: add a line in private-tools.ts').toEqual([]);
    expect(isPrivateTool('get_company_overview')).toBe(true);
    // The same figures listed in another section, such as a project's rates.
    const named = Object.entries(MCP_TOOLS).filter(([, t]) => /\b(invoices?|quotes?|payments?|expenses?|rates?|costs?|profitability|receivables)\b/i.test(t.title)).map(([name]) => name);
    expect(named).toEqual(expect.arrayContaining(['get_project_rates', 'set_project_rate']));
    expect(named.filter((t) => !isPrivateTool(t))).toEqual([]);
    // Ordinary work stays readable.
    for (const tool of ['get_task', 'comment_on_task', 'log_time']) expect(isPrivateTool(tool), tool).toBe(false);
  });

  it('are what a messenger turn without amounts leaves out of its catalog, all of them', () => {
    // packages/shared/src/mcp-restrictions.ts. Left in, one would answer with amounts, and one that waits for approval would be proposed.
    expect(financeTools().filter((t) => !MCP_FINANCE_TOOLS.includes(t as never)), 'add it to MCP_FINANCE_TOOLS').toEqual([]);
    expect(MCP_FINANCE_TOOLS.filter((t) => !isPrivateTool(t))).toEqual([]);
    const secrets = Object.entries(MCP_TOOLS).filter(([name, t]) => /secret/i.test(`${name} ${t.title}`)).map(([name]) => name);
    expect(secrets.filter((t) => !MCP_SECRET_TOOLS.includes(t as never)), 'add it to MCP_SECRET_TOOLS').toEqual([]);
  });

  it('and every tool of the People section says which of its fields a messenger may have', () => {
    expect(toolsOf('People').length).toBeGreaterThan(5);
    expect(toolsOf('People').filter((t) => !(t in MCP_PEOPLE_FIELDS)), 'add it to MCP_PEOPLE_FIELDS').toEqual([]);
  });

  it('says nothing of the call, whoever wrote the line', () => {
    const args = { companyId: ulid(), expectedTotal: 4200, currency: 'EUR' };
    expect(privateToolLine('mcp__ordi__create_invoice_from_time', args)).toBe('drafted an invoice from hours');
    expect(privateToolLine('create_invoice_from_time', 'Acme, 4200 EUR')).toBe('drafted an invoice from hours');
  });

  it('keeps neither the arguments nor the result', async () => {
    const { db } = getDb();
    const runId = ulid();
    await db.insert(schema.agentRuns).values({
      id: runId, agentUserId: users.owner!.userId, subject: 'conversation', conversationId: ulid(), trigger: 'manual', status: 'running', runtime: 'claude_code',
    });
    await recordRunEvent(runId, 'tool_use', { toolUseId: 'call-1', name: 'mcp__ordi__preview_invoice_from_time', input: { companyId: 'Acme-secret' } });
    await recordRunEvent(runId, 'tool_result', { toolUseId: 'call-1', text: '{"unitPrice":95,"total":4200}', isError: false });
    const rows = await db.select().from(schema.agentRunEvents).where(eq(schema.agentRunEvents.runId, runId)).orderBy(schema.agentRunEvents.seq);
    expect(rows.map((r) => r.payload)).toEqual([
      { toolUseId: 'call-1', name: 'mcp__ordi__preview_invoice_from_time', input: 'previewed an invoice from hours' },
      { toolUseId: 'call-1', text: PRIVATE_RESULT_TEXT, isError: false },
    ]);
  });
});
