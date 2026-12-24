/** Finance settings and records for agents: the same endpoints, and the same permissions, as the screens under Finance. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { NUMBERED_DOCUMENTS } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';

interface NumberSequence { docType: string; pattern: string; resetPeriod: 'none' | 'year'; nextValue: number; nextNumber: string }

export function registerFinanceTools(server: McpServer, client: OrdiClient): void {
  const numbering = async () => (await client.get<{ data: NumberSequence[] }>('/number-sequences')).data;
  const view = (s: NumberSequence) => ({ document: s.docType, pattern: s.pattern, restartsYearly: s.resetPeriod === 'year', nextCount: s.nextValue, nextNumber: s.nextNumber });

  server.tool('get_document_numbering', 'How invoices, quotes and change orders are numbered: the pattern, whether the count starts over every year, and the number the next document gets.', {},
    () => wrap(async () => ({ numbering: (await numbering()).map(view) })));

  server.tool('set_document_numbering', 'Change how new invoices, quotes or change orders are numbered. Only what you pass changes, and existing documents keep their numbers.', {
    document: z.enum(NUMBERED_DOCUMENTS),
    pattern: z.string().optional().describe('For example INV-{YYYY}-{seq:4}: {seq:4} is the count in four digits, {YYYY}, {YY} and {MM} the date'),
    restartsYearly: z.boolean().optional().describe('Start the count over every year; the pattern then needs {YYYY} or {YY}'),
    nextCount: z.number().int().min(1).optional().describe('The count the next document takes'),
  }, ({ document, pattern, restartsYearly, nextCount }) => wrap(async () => {
    const current = (await numbering()).find((s) => s.docType === document)!;
    const { data } = await client.patch<{ data: NumberSequence[] }>('/number-sequences', {
      docType: document, pattern: pattern ?? current.pattern,
      resetPeriod: restartsYearly === undefined ? current.resetPeriod : restartsYearly ? 'year' : 'none',
      ...(nextCount !== undefined ? { nextValue: nextCount } : {}),
    });
    return view(data.find((s) => s.docType === document)!);
  }));
}
