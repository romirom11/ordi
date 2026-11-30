/**
 * Content brands over MCP (plan 2026-11-30-001, U1, R25): list_brands,
 * get_brand and update_brand.
 *
 * A brand card is the rulebook a writer follows: language, positioning,
 * audience, tone, what never to say, number rules and facts with their
 * sources. Agents read it before they write anything for the brand.
 *
 * Only a person changes a card (KD8). update_brand is `destructive` in
 * MCP_TOOLS, so on an agent run that asks before irreversible actions its
 * call is stored as a proposal and runs, as the approving person, only once
 * they approve it (proposals.ts); the API refuses an agent actor outright
 * otherwise. Because the call may run days after it was made, it carries
 * changes, not a whole card: lists and facts change by add and remove,
 * applied to the card as it is when the call runs, so nothing a person
 * added in between is lost.
 *
 * update_brand stores its proposal itself (annotations.ts leaves it so):
 * the brand it names is looked up first, with the proposer's own access,
 * and the proposal carries that brand's id. Approved, the call changes that
 * brand and no other, though the approver may see another brand by the
 * same name; the proposal's summary names the same one.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath } from './paths';
import { proposeCall, type ConfirmPolicy } from './proposals';

type Row = Record<string, any>;

interface Fact { id: string; text: string; sourceUrl: string | null; confirmed: boolean }

export interface BrandCard {
  language: string;
  positioning: string;
  audience: string;
  tone: string;
  bannedTopics: string[];
  bannedWords: string[];
  bannedSymbols: string[];
  neverMention: string[];
  numberRules: string;
  facts: Fact[];
}

const isId = (v: string): boolean => /^[0-9a-hjkmnp-tv-z]{26}$/i.test(v.trim());

/** The brand's card lists an agent changes by add and remove. */
export const BRAND_LISTS = ['bannedTopics', 'bannedWords', 'bannedSymbols', 'neverMention'] as const;
/** The brand's fields an agent replaces whole. */
export const BRAND_TEXTS = ['name', 'color', 'language', 'positioning', 'audience', 'tone', 'numberRules'] as const;

const listChange = z.object({
  add: z.array(z.string().min(1)).optional().describe('Entries to add; one already there is left as it is'),
  remove: z.array(z.string().min(1)).optional().describe('Entries to remove, as get_brand lists them; one not there is ignored'),
}).strict();

const factInput = z.object({
  text: z.string().min(1),
  sourceUrl: z.string().url().nullable().optional().describe('Where the fact comes from: a page that shows it'),
  confirmed: z.boolean().optional().describe('true only when a person confirmed it or the source shows it; defaults to false'),
}).strict();

export interface UpdateBrandArgs {
  brand: string;
  name?: string;
  color?: string;
  language?: string;
  positioning?: string;
  audience?: string;
  tone?: string;
  numberRules?: string;
  bannedTopics?: { add?: string[]; remove?: string[] };
  bannedWords?: { add?: string[]; remove?: string[] };
  bannedSymbols?: { add?: string[]; remove?: string[] };
  neverMention?: { add?: string[]; remove?: string[] };
  facts?: {
    add?: { text: string; sourceUrl?: string | null; confirmed?: boolean }[];
    update?: { id: string; text?: string; sourceUrl?: string | null; confirmed?: boolean }[];
    remove?: string[];
  };
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The PATCH body for these changes against the card as it is now: replaced
 * texts, and each list or the facts recomputed from the current one. Throws
 * when a fact to update or remove does not exist, naming the ones that do.
 */
export function brandPatch(current: { name: string; color: string; card: BrandCard }, args: UpdateBrandArgs): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const f of BRAND_TEXTS) {
    if (args[f] !== undefined) patch[f] = args[f];
  }
  for (const f of BRAND_LISTS) {
    const change = args[f];
    if (!change) continue;
    let list = [...current.card[f]];
    for (const r of change.remove ?? []) list = list.filter((x) => !same(x, r));
    for (const a of change.add ?? []) if (!list.some((x) => same(x, a))) list.push(a.trim());
    patch[f] = list;
  }
  if (args.facts) {
    const known = new Map(current.card.facts.map((f) => [f.id, f]));
    const missing = [...(args.facts.update ?? []).map((u) => u.id), ...(args.facts.remove ?? [])].filter((id) => !known.has(id));
    if (missing.length) {
      const ids = current.card.facts.map((f) => `${f.id} (${f.text.slice(0, 40)})`).join('; ');
      throw new Error(`No fact with id ${missing.join(', ')} on this brand. Its facts: ${ids || '(none)'}. Read them with get_brand.`);
    }
    const removed = new Set(args.facts.remove ?? []);
    const updates = new Map((args.facts.update ?? []).map((u) => [u.id, u]));
    const facts: Array<Omit<Fact, 'id'> & { id?: string }> = current.card.facts
      .filter((f) => !removed.has(f.id))
      .map((f) => {
        const u = updates.get(f.id);
        if (!u) return f;
        return {
          id: f.id,
          text: u.text ?? f.text,
          sourceUrl: u.sourceUrl !== undefined ? u.sourceUrl : f.sourceUrl,
          confirmed: u.confirmed ?? f.confirmed,
        };
      });
    for (const a of args.facts.add ?? []) {
      facts.push({ text: a.text, sourceUrl: a.sourceUrl ?? null, confirmed: a.confirmed ?? false });
    }
    patch.facts = facts;
  }
  return patch;
}

const brandLabel = (b: Row) => `${b.name} (${b.project?.key ?? '?'})`;

/**
 * A brand by id, or by its name in any case. Names are unique per project,
 * so a name two visible projects share needs the id; the errors list what
 * this token can see.
 */
async function resolveBrand(client: OrdiClient, ref: string): Promise<Row> {
  const wanted = ref.trim();
  if (isId(wanted)) return client.get<Row>(apiPath`/content/brands/${wanted}`);
  const res = await client.get<{ data: Row[] }>('/content/brands');
  const hits = res.data.filter((b) => same(String(b.name ?? ''), wanted));
  if (hits.length > 1) {
    throw new Error(`More than one brand is named "${ref}": ${hits.map((b) => `${brandLabel(b)} id ${b.id}`).join('; ')}. Pass the id.`);
  }
  if (!hits.length) {
    const names = res.data.map(brandLabel).join(', ');
    throw new Error(`Brand "${ref}" not found, or this token cannot see it. Brands it can see: ${names || '(none)'}.`);
  }
  return hits[0]!;
}

const accountOut = (a: Row) => ({
  id: a.id, network: a.network?.name, networkKind: a.network?.kind, charLimit: a.network?.charLimit ?? null,
  handle: a.handle, url: a.url ?? null, kind: a.kind, archived: !!a.archived,
});

/** What get_brand answers: the card for writers, accounts, rubrics with their targets. */
export function brandOut(b: Row) {
  const rubrics = (b.rubrics ?? []) as Row[];
  const live = rubrics.filter((r) => !r.archived);
  return {
    id: b.id, name: b.name, color: b.color, version: b.version,
    project: b.project ? { key: b.project.key, name: b.project.name } : null,
    ...(b.card
      ? {
        card: {
          ...b.card,
          facts: ((b.card.facts ?? []) as Fact[]).map((f) => ({ ...f, status: f.confirmed ? 'confirmed' : 'unconfirmed: do not state as fact' })),
        },
      }
      : { card: null, note: 'This token reaches the brand as a guest of its project: the card is not shared with guests.' }),
    accounts: ((b.accounts ?? []) as Row[]).map(accountOut),
    ...(b.card ? {
      rubrics: rubrics.map((r) => ({ id: r.id, name: r.name, targetShare: r.targetShare ?? null, archived: !!r.archived })),
      rubricTargetSum: live.reduce((sum, r) => sum + (Number(r.targetShare) || 0), 0),
    } : {}),
  };
}

export function registerContentTools(server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy } = {}) {
  const { confirm } = opts;
  server.tool('list_brands', 'List the content brands this token can see (each belongs to a project), with their accounts: the way to find a brand before get_brand. The rules a writer follows are on the card, which only get_brand returns.', {
    project: z.string().optional().describe('Only the brands of this project: its key (e.g. SOL) or id'),
  }, ({ project }) => wrap(async () => {
    const res = await client.get<{ data: Row[] }>('/content/brands');
    const ref = project?.trim();
    const rows = ref
      ? res.data.filter((b) => b.project && (b.project.id === ref || same(String(b.project.key ?? ''), ref)))
      : res.data;
    return {
      data: rows.map((b) => ({
        id: b.id, name: b.name, color: b.color,
        project: b.project ? { key: b.project.key, name: b.project.name } : null,
        language: b.card?.language ?? null,
        accounts: ((b.accounts ?? []) as Row[]).filter((a) => !a.archived).map(accountOut),
      })),
    };
  }));

  server.tool('get_brand', 'Read a brand\'s card before writing anything for the brand, and before proposing a change to it: its language, positioning, audience and tone, what never to say (banned topics, words and symbols, never-mention), the rules for numbers, and facts with their sources. A fact marked unconfirmed must not be stated as fact. Also returns its accounts (with each network\'s character limit) and rubrics with their target share.', {
    brand: z.string().describe('The brand\'s name (any case) or id, from list_brands'),
  }, ({ brand }) => wrap(async () => brandOut(await resolveBrand(client, brand))));

  server.tool('update_brand', 'Propose a change to a brand card. A brand card is changed by people: from an agent run this call waits for a person to approve it in ordi, and the change is not made until they do, so tell the person what you proposed. Read the card with get_brand first and change only what you were asked to. Texts given here replace the current ones; lists and facts change by add and remove, applied to the card as it is when the change is approved. Never mark a fact confirmed unless a person confirmed it or its source shows it.', {
    brand: z.string().describe('The brand\'s name (any case) or id'),
    name: z.string().min(1).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('e.g. #1f6feb'),
    language: z.string().min(2).optional().describe('The language posts are written in, e.g. uk or en'),
    positioning: z.string().optional().describe('One sentence: what the brand is and for whom'),
    audience: z.string().optional(),
    tone: z.string().optional(),
    numberRules: z.string().optional().describe('Which numbers may be published, how to round them, which never'),
    bannedTopics: listChange.optional(),
    bannedWords: listChange.optional(),
    bannedSymbols: listChange.optional().describe('Characters a text must not contain, e.g. the em dash (U+2014)'),
    neverMention: listChange.optional().describe('Names or things never to mention'),
    facts: z.object({
      add: z.array(factInput).optional(),
      update: z.array(factInput.partial().extend({ id: z.string().describe('The fact\'s id from get_brand') }).strict()).optional(),
      remove: z.array(z.string()).optional().describe('Ids of facts to remove'),
    }).strict().optional(),
  }, (args) => wrap(async () => {
    const current = await resolveBrand(client, args.brand);
    if (!current.card) throw new Error('This token reaches the brand as a guest of its project and cannot change its card.');
    const patch = brandPatch(current as { name: string; color: string; card: BrandCard }, args);
    if (!Object.keys(patch).length) throw new Error('Nothing to change: name at least one field of the card.');
    // Stored, not run: by the id of the brand this token found.
    if (confirm) return proposeCall(confirm, { tool: 'update_brand', arguments: { ...args, brand: String(current.id) }, target: String(current.id) });
    const updated = await client.patch<Row>(apiPath`/content/brands/${current.id}`, { ...patch, version: current.version });
    // A receipt, not the card: an approved proposal keeps what its call answered.
    return { action: 'updated' as const, brandId: String(updated.id), version: Number(updated.version) };
  }, { keep: ['version'] }));
}
