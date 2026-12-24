/**
 * Content brands over MCP (plan 2026-11-30-001, U1, R25): list_brands and
 * get_brand. Setting a brand up – create_brand, update_brand, delete_brand,
 * its accounts, rubrics and the networks – is content-brands.ts.
 *
 * A brand card is the rulebook a writer follows: language, positioning,
 * audience, tone, what never to say, number rules and facts with their
 * sources. Agents read it before they write anything for the brand.
 *
 * Publications (U4, R26): list_content, get_content, create_content,
 * update_content, upsert_content, submit_for_review, approve_content,
 * return_content, mark_published, duplicate_content, pause_content,
 * comment_on_content and delete_content. A person decides whether a
 * publication goes out (KD6, revised 2026-12-01): they read it, and approve
 * it in the app or tell their agent to, so approve_content is there for that
 * and every description says an agent never approves on its own judgement.
 * get_content hands the publisher the approved snapshot and its hash, and
 * mark_published takes that hash back (KD7).
 * Under the confirm policy update_content and upsert_content decide for
 * themselves whether a call waits (MCP_SOMETIMES_APPROVAL_TOOLS):
 * - update_content waits when it would rewrite text the caller did not
 *   write (the card's textBy) or change what an approved publication's
 *   snapshot holds, which withdraws a person's approval;
 * - upsert_content waits when it would update with force. Without force the
 *   API refuses to overwrite a publication changed another way since the
 *   last upsert, or one past draft, so re-running one's own untouched plan
 *   runs at once.
 *
 * Ideas and the rubric balance (U5, R27): list_ideas, create_idea,
 * update_idea, delete_idea, idea_to_content and get_rubric_balance. An agent that plans a period reads
 * the balance first and writes for the rubrics furthest under their target.
 * A guest of a brand's project reaches neither the ideas nor the balance.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  CONTENT_DELIVERY_OUTCOMES, CONTENT_IDEA_PRIORITIES, CONTENT_IDEA_STATUSES, CONTENT_ITEM_STATUSES, CONTENT_ITEM_TYPES, CONTENT_WRITING_ACTIONS, contentBrandPath, contentIdeaPath, contentItemPath, docToText,
} from '@ordi/shared';
import { OrdiApiError, type OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, raw } from './paths';
import { proposeCall, type ConfirmPolicy } from './proposals';
import { mediaOut } from './content-media';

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

export const isId = (v: string): boolean => /^[0-9a-hjkmnp-tv-z]{26}$/i.test(v.trim());

/** The brand's card lists an agent changes by add and remove. */
export const BRAND_LISTS = ['bannedTopics', 'bannedWords', 'bannedSymbols', 'neverMention'] as const;
/** The brand's fields an agent replaces whole. */
export const BRAND_TEXTS = ['name', 'color', 'language', 'positioning', 'audience', 'tone', 'numberRules'] as const;

export const listChange = z.object({
  add: z.array(z.string().min(1)).optional().describe('Entries to add; one already there is left as it is'),
  remove: z.array(z.string().min(1)).optional().describe('Entries to remove, as get_brand lists them; one not there is ignored'),
}).strict();

export const factInput = z.object({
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

export const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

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

export const brandLabel = (b: Row) => `${b.name} (${b.project?.key ?? '?'})`;

/**
 * A brand by id, or by its name in any case. Names are unique per project,
 * so a name two visible projects share needs the id; the errors list what
 * this token can see.
 */
export async function resolveBrand(client: OrdiClient, ref: string): Promise<Row> {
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

export const accountOut = (a: Row) => ({
  id: a.id, network: a.network?.name, networkKind: a.network?.kind, charLimit: a.network?.charLimit ?? null,
  handle: a.handle, profileUrl: a.url ?? null, kind: a.kind, archived: !!a.archived,
  // ordi publishes to it by itself (connect_channel).
  ...(a.channel ? { publishesTo: { channel: a.channel.title, username: a.channel.username ?? null, bot: a.channel.botUsername } } : {}),
});

/** What get_brand answers: the card for writers, accounts, rubrics with their targets. */
export function brandOut(b: Row) {
  const rubrics = (b.rubrics ?? []) as Row[];
  const live = rubrics.filter((r) => !r.archived);
  return {
    id: b.id, url: contentBrandPath(String(b.id)), name: b.name, color: b.color, version: b.version,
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

// ── Publications (U4) ──

const handleKey = (h: string) => h.trim().replace(/^@/, '').toLowerCase();

/** Wall-clock parts of an instant in a time zone. */
function zoneParts(ms: number, timeZone: string): number[] {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return [get('year'), get('month'), get('day'), get('hour'), get('minute'), get('second')];
}

function validZone(timeZone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone }).format(); return true; } catch { return false; }
}

const HAS_OFFSET = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * An instant as ISO (UTC). A value with an offset (Z, +02:00) is taken as it
 * is; a local date or date-time is read in the time zone given, so
 * "2026-12-03T10:00" with Europe/Kyiv is ten in the morning in Kyiv.
 */
export function toInstant(value: string, timeZone: string | undefined, field: string): string {
  const v = value.trim();
  if (HAS_OFFSET.test(v)) {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error(`${field} "${value}" is not a date-time.`);
    return d.toISOString();
  }
  const m = LOCAL.exec(v);
  if (!m) throw new Error(`${field} "${value}" is not a date-time: use 2026-12-03T10:00 with timezone, or 2026-12-03T08:00:00Z.`);
  if (!timeZone) throw new Error(`${field} "${value}" has no offset: pass timezone (e.g. Europe/Kyiv) or write the offset (2026-12-03T10:00+02:00).`);
  if (!validZone(timeZone)) throw new Error(`"${timeZone}" is not a time zone: use an IANA name such as Europe/Kyiv.`);
  const wall = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  // The zone's offset at that wall time, found twice so a DST change between guesses settles.
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const [y, mo, d, h, mi, se] = zoneParts(guess, timeZone);
    guess = wall - (Date.UTC(y!, mo! - 1, d!, h!, mi!, se!) - guess);
  }
  return new Date(guess).toISOString();
}

const nextDay = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

interface Target { brand: Row; account: Row }

/**
 * The account a publication goes out from, by id or by handle (with or
 * without @, any case), within the brand when one is named. The brand list
 * carries each brand's accounts and rubrics, so one read answers both.
 */
async function resolveAccount(client: OrdiClient, ref: string, brandRef?: string, brands?: Row[]): Promise<Target> {
  const all = brands ?? (await client.get<{ data: Row[] }>('/content/brands')).data;
  const scoped = brandRef ? [pickBrand(all, brandRef)] : all;
  const wanted = ref.trim();
  const hits: Target[] = [];
  for (const b of scoped) {
    for (const a of (b.accounts ?? []) as Row[]) {
      if (a.id === wanted) return { brand: b, account: a };
      if (!a.archived && (handleKey(String(a.handle ?? '')) === handleKey(wanted) || (a.url && String(a.url) === wanted))) hits.push({ brand: b, account: a });
    }
  }
  if (hits.length > 1) {
    throw new Error(`More than one account is "${ref}": ${hits.map((h) => `${h.account.handle} (${h.account.network?.name ?? '?'}) of ${h.brand.name}, id ${h.account.id}`).join('; ')}. Pass brand, or the account id.`);
  }
  if (!hits.length) {
    const listed = scoped.flatMap((b) => ((b.accounts ?? []) as Row[]).filter((a) => !a.archived).map((a) => `${a.handle} (${a.network?.name ?? '?'}) of ${b.name}`));
    throw new Error(`No active account "${ref}"${brandRef ? ` on ${scoped[0]!.name}` : ''} that this token can see. Accounts: ${listed.join(', ') || '(none)'}.`);
  }
  return hits[0]!;
}

export function pickBrand(all: Row[], ref: string): Row {
  const wanted = ref.trim();
  const byId = all.find((b) => b.id === wanted);
  if (byId) return byId;
  const hits = all.filter((b) => same(String(b.name ?? ''), wanted));
  if (hits.length > 1) throw new Error(`More than one brand is named "${ref}": ${hits.map((b) => `${brandLabel(b)} id ${b.id}`).join('; ')}. Pass the id.`);
  if (!hits.length) throw new Error(`Brand "${ref}" not found, or this token cannot see it. Brands it can see: ${all.map(brandLabel).join(', ') || '(none)'}.`);
  return hits[0]!;
}

/** A rubric of the brand by id or name (any case); archived ones take no publications. */
function resolveRubric(brand: Row, ref: string): string {
  const wanted = ref.trim();
  const rubrics = (brand.rubrics ?? []) as Row[];
  const hit = rubrics.find((r) => r.id === wanted) ?? rubrics.find((r) => same(String(r.name ?? ''), wanted));
  if (!hit || hit.archived) {
    const live = rubrics.filter((r) => !r.archived).map((r) => r.name);
    throw new Error(`${brand.name} has no ${hit ? 'active ' : ''}rubric "${ref}". Its rubrics: ${live.join(', ') || '(none yet: add them with set_rubrics)'}.`);
  }
  return String(hit.id);
}

/** The text of a write, as the API takes it: one part per string. */
const partsBody = (parts: string[]) => parts.map((body) => ({ body }));

/** What an agent reads of a publication's warnings: one sentence each. */
const warningLines = (item: Row): string[] => ((item.warnings ?? []) as Row[]).map((w) => String(w.message));

/** The receipt every write answers with: enough to go on, plus what to fix. */
function writeReceipt(item: Row, extra: Record<string, unknown> = {}) {
  const warnings = warningLines(item);
  return {
    id: item.id, url: contentItemPath(String(item.id)), version: item.version, status: item.status,
    brand: item.brand?.name, account: item.account?.handle, network: item.account?.network?.name,
    type: item.type, publishAt: item.publishAt, timezone: item.timezone, topic: item.topic,
    parts: ((item.parts ?? []) as Row[]).length,
    ...extra,
    warnings,
    ...(warnings.length ? { next: 'Fix every warning with update_content (it needs this version) before submit_for_review.' } : {}),
  };
}

/** Where ordi's own sending stands; nothing for an account it does not publish to. */
const deliveryOut = (d: Row | null | undefined) => (d && d.state !== 'planned' ? {
  delivery: {
    state: d.state, channel: d.channel?.title, ...(d.error ? { error: d.error } : {}), ...(d.problem ? { problem: d.problem.message } : {}),
    ...(d.sent ? { sent: `${d.sent} of ${d.steps}`, links: d.links ?? [] } : {}), ...(d.nextAttemptAt ? { nextAttemptAt: d.nextAttemptAt } : {}),
    ...(d.attempt ? { attempt: d.attempt } : {}),
  },
} : {});

/**
 * What an approved publication still needs from an agent when ordi publishes
 * to its account; null when it is posted by hand. Model-facing: posting one
 * ordi sends would put it out twice (evals: content-ordi-publishes-it-itself).
 */
function deliveryNote(d: Row | null | undefined): string | null {
  if (!d) return null;
  const channel = d.channel?.title ?? 'its channel';
  const fix = 'Tell a person what it says.';
  switch (d.state) {
    case 'scheduled':
      return d.problem
        ? `Approved, but ordi cannot publish it to ${channel}: ${d.problem.message}. ${fix}`
        : `Approved. ordi publishes it to ${channel} by itself at publishAt: do not post it yourself, and do not call mark_published. publish_content_now sends it earlier, only when a person asks for that.`;
    case 'sending': return `ordi is publishing it to ${channel} right now: do not post it yourself. Read it again in a minute.`;
    case 'waiting': return `ordi could not publish it to ${channel} yet and tries again by itself: do not post it yourself.`;
    case 'failed': return `ordi could not publish it to ${channel}${d.error ? `: ${d.error}` : ''}. ${fix} Once that is put right, publish_content_now ${d.sent ? 'goes on from what is already there' : 'tries again'}; do not post it yourself.`;
    case 'unknown': return `It may already be in ${channel}, and ordi cannot tell: do not post it and do not send it again. Ask a person to look in the channel, then record what they saw with settle_content_delivery.`;
    case 'manual':
      if (d.reason === 'type') return null;
      return `Approved, and waiting for a person's word: ordi did not publish it to ${channel} by itself, because ${d.reason === 'late' ? 'its time passed more than an hour ago' : 'it was approved before the channel was connected'}. When a person says it should go out, call publish_content_now; do not post it yourself.`;
    case 'published': return `ordi has already published it to ${channel}: do not post it.`;
    default: return null;
  }
}

function rowOut(item: Row, withText: boolean) {
  return {
    id: item.id, url: contentItemPath(String(item.id)), version: item.version,
    brand: item.brand?.name, account: item.account?.handle, network: item.account?.network?.name,
    type: item.type, status: item.status,
    ...(item.status === 'paused' ? { pausedFrom: item.pausedFrom } : {}),
    ...(item.returned ? { returned: true } : {}),
    publishAt: item.publishAt, timezone: item.timezone, topic: item.topic,
    rubric: item.rubric?.name ?? null, assignee: item.assignee?.name ?? null,
    ...(item.externalKey ? { key: item.externalKey } : {}),
    ...(item.blocker ? { blocker: item.blocker } : {}),
    ...deliveryOut(item.delivery),
    ...(withText ? { parts: ((item.parts ?? []) as Row[]).map((p) => String(p.body)) } : { partCount: ((item.parts ?? []) as Row[]).length }),
  };
}

/** Code points, as networks count: an emoji or a Cyrillic letter is one. */
const length = (t: string) => [...t].length;

/**
 * Who decides a publication goes out (KD6, revised 2026-12-01): a person
 * reads it, and approves or returns it in the app or tells the agent to. An
 * agent never approves on its own judgement. Model-facing: an eval case holds
 * it (content-approves-only-when-told and its control).
 */
export const APPROVAL_RULE = 'A person decides whether a publication goes out: approve or return one (approve_content, return_content) only when a person who read it tells you to, never on your own judgement, your own drafts included.';

/** Whoever decided on a client's page (create_review_link): the name they typed, if any, proves nobody. */
const clientName = (name: unknown) => (name ? `${String(name)} (via client link)` : 'A client (via client link)');

/** The card an agent reads: the text part by part, warnings, and the snapshot it may publish. */
function cardOut(client: OrdiClient, item: Row, thread: CommentThread) {
  const limit = item.account?.network?.charLimit ?? null;
  const approved = item.status === 'approved';
  // The media library (U6): the attached media, in order, with their files.
  const media = mediaOut(client, item.assets);
  const pinned = new Map(media.map((m) => [m.assetVersionId, m]));
  return {
    id: item.id, url: contentItemPath(String(item.id)), version: item.version, status: item.status,
    ...(item.status === 'paused' ? { pausedFrom: item.pausedFrom } : {}),
    returned: !!item.returned,
    brand: item.brand ? { id: item.brand.id, name: item.brand.name, url: contentBrandPath(String(item.brand.id)) } : null,
    account: item.account ? { id: item.account.id, handle: item.account.handle, network: item.account.network?.name, charLimit: limit } : null,
    type: item.type, publishAt: item.publishAt, timezone: item.timezone, topic: item.topic,
    rubric: item.rubric ? item.rubric.name : (item.rubric === undefined ? undefined : null),
    assignee: item.assignee ? { id: item.assignee.id, name: item.assignee.name } : null,
    parts: ((item.parts ?? []) as Row[]).map((p, i) => ({ part: i + 1, text: String(p.body), length: length(String(p.body)), ...(limit ? { limit } : {}) })),
    warnings: warningLines(item),
    media,
    mediaNote: item.mediaNote ?? null, blocker: item.blocker ?? null, sources: item.sources ?? [], targetUrl: item.targetUrl ?? null,
    externalKey: item.externalKey ?? null, siblingOf: item.siblingOf ?? null,
    // The same publication on other accounts: each is read, written, reviewed and published by its own id.
    otherAccounts: ((item.siblings ?? []) as Row[]).map((s) => ({
      id: s.id, url: contentItemPath(String(s.id)), version: s.version, status: s.status, brand: s.brand?.name,
      account: s.account?.handle, network: s.account?.network?.name, type: s.type, publishAt: s.publishAt, sameText: !!s.sameText,
      ...(s.publishedUrl ? { publishedUrl: s.publishedUrl } : {}),
    })),
    textBy: item.textBy ? { name: item.textBy.name, you: !!item.textBy.you } : null,
    canEdit: !!item.access?.edit,
    ...(item.returned && thread.returnReason ? { returnReason: thread.returnReason } : {}),
    comments: thread.comments,
    olderCommentsCursor: thread.olderCommentsCursor,
    ...(item.snapshot && (approved || item.status === 'published' || item.status === 'paused')
      ? {
        snapshot: {
          hash: item.snapshotHash,
          account: item.snapshot.accountHandle, type: item.snapshot.type, publishAt: item.snapshot.publishAt,
          targetUrl: item.snapshot.targetUrl, parts: ((item.snapshot.parts ?? []) as Row[]).map((p) => String(p.body)),
          media: ((item.snapshot.assets ?? []) as string[]).map((id) => pinned.get(id) ?? { assetVersionId: id }),
          approvedBy: item.approvedBy?.via === 'client_link' ? clientName(item.approvedBy.name) : item.approvedBy?.name ?? null, approvedAt: item.approvedAt ?? null,
        },
      }
      : { snapshot: null }),
    ...(item.status === 'published' ? { publishedUrl: item.publishedUrl, publishedAt: item.publishedAt } : {}),
    ...deliveryOut(item.delivery),
    note: approved
      ? deliveryNote(item.delivery) ?? (item.access?.edit === false ? 'Approved. Publishing it is not yours: this token may only read it.' : null) ?? `Approved. To publish: post exactly snapshot.parts, in order, from snapshot.account${(item.snapshot?.assets ?? []).length ? ', with snapshot.media attached in that order' : ''}, then mark_published with the URL and snapshot.hash.`
      : item.status === 'published'
        ? 'Already published.'
        : `Not approved: do not publish it. ${APPROVAL_RULE}`,
  };
}

/** How many comments get_content shows at once: the newest, with older ones by cursor, as get_task does. */
const COMMENT_PAGE = 20;

interface CommentThread {
  comments: Row[];
  olderCommentsCursor: string | null;
  /** The latest review comment: what the person who returned it asked to correct. */
  returnReason: string | null;
}

/**
 * The publication's comments, oldest first, like a thread: the newest page,
 * or the page before the comment `before` names. Every comment a person or an
 * agent left, and each review comment a return left (kind review). The API
 * gives the whole thread, a guest's cut of it included (listComments), so
 * the pages are cut here.
 */
async function commentThread(client: OrdiClient, id: string, before?: string): Promise<CommentThread> {
  const [res, users] = await Promise.all([
    client.get<{ data: Row[] }>(apiPath`/content/items/${id}/comments`),
    client.get<{ data: Row[] }>('/users/lookup').catch(() => ({ data: [] as Row[] })),
  ]);
  const all = res.data;
  let end = all.length;
  if (before !== undefined) {
    end = all.findIndex((c) => c.id === before);
    if (end < 0) throw new Error(`[not found] No comment ${before} on this publication: read it again with get_content and page from its olderCommentsCursor.`);
  }
  const start = Math.max(0, end - COMMENT_PAGE);
  const names = new Map(users.data.map((u) => [u.id, u.name]));
  const text = (c: Row) => docToText(c.body).trim();
  const lastReview = [...all].reverse().find((c) => c.kind === 'review');
  return {
    comments: all.slice(start, end).map((c) => ({
      id: c.id, author: c.authorId ? names.get(c.authorId) ?? null : clientName(c.clientName), kind: c.kind === 'review' ? 'review' : 'comment',
      text: text(c), at: c.createdAt, ...(c.editedAt ? { editedAt: c.editedAt } : {}),
    })),
    olderCommentsCursor: start > 0 ? String(all[start]!.id) : null,
    returnReason: lastReview ? text(lastReview) : null,
  };
}

/**
 * A refusal in the publication's own words: the API's message with its
 * details, and no hint that names the task tools (format.ts HINTS).
 */
function contentRefusal(e: unknown, reread: string): never {
  if (e instanceof OrdiApiError && e.code === 'version_conflict') {
    const current = (e.details as { version?: unknown } | undefined)?.version;
    const moved = /modified by someone else/.test(e.message);
    throw new Error(`[conflict] ${moved ? 'The publication changed after you read it' : e.message}.${moved && typeof current === 'number' ? ` Its version is ${current} now.` : ''} ${reread}`);
  }
  if (e instanceof OrdiApiError && e.code === 'domain_rule' && Array.isArray((e.details as { problems?: unknown } | undefined)?.problems)) {
    throw new Error(`[not ready] ${e.message}`);
  }
  throw e;
}

const REREAD = 'Read it again with get_content and apply your change to what it says now.';
const UPSERT_REREAD = 'Read it with get_content and merge your change with update_content, or call again with force to replace it.';

/** upsert_content's answer when the publication already holds what the call asks for. */
function unchangedReceipt(out: Row) {
  return { action: 'unchanged' as const, id: out.itemId, url: contentItemPath(String(out.itemId)), version: out.item?.version ?? out.version, status: out.item?.status, warnings: out.item ? warningLines(out.item) : [] };
}
const STALE_SNAPSHOT = 'Do not publish it: the text you have is no longer what a person approved. Read it again with get_content; it goes out only once a person approves it again. If you already posted it, tell a person at once what went out and where.';

/** The fields create, update and upsert take, by the names an agent uses. */
const writeFields = {
  type: z.enum(CONTENT_ITEM_TYPES).optional().describe('post, thread (several parts), repost, quote, comment or reply_batch (comment and reply_batch need targetUrl). A DM is not a publication: record it in the CRM.'),
  publishAt: z.string().nullable().optional().describe('When it goes out: 2026-12-03T10:00 read in timezone, or with an offset (2026-12-03T10:00+02:00). null clears it.'),
  timezone: z.string().optional().describe('The IANA zone the time is planned in, e.g. Europe/Kyiv; also how a publishAt without an offset is read'),
  topic: z.string().optional().describe('A few words on what it is about'),
  rubric: z.string().nullable().optional().describe('One of the brand\'s rubrics, by name or id (get_brand lists them); needed before review, unless the brand has no rubrics'),
  mediaNote: z.string().nullable().optional().describe('What media it still needs, e.g. "a chart of the funnel"'),
  blocker: z.string().nullable().optional().describe('Why it cannot go to review yet; while set, submitting is refused. null clears it.'),
  sources: z.array(z.string().url()).optional().describe('Links to where the facts in it come from'),
  targetUrl: z.string().url().nullable().optional().describe('The post a comment or reply answers'),
  assigneeId: z.string().nullable().optional().describe('The person or agent who works on it (a user id from list_users)'),
  parts: z.array(z.string()).optional().describe('The whole text, one string per part in order: one for a post, one per post of a thread. Replaces the text that is there. Plain text; line breaks are kept.'),
};

/**
 * What upsert_content writes: every field its fingerprint covers (the API's
 * CONTENT_UPSERT_FIELDS). A blocker is a person's call on the publication,
 * not part of a plan, so it is set with update_content.
 */
const { blocker: _blocker, ...upsertFields } = writeFields;

type WriteArgs = {
  type?: string; publishAt?: string | null; timezone?: string; topic?: string; rubric?: string | null; mediaNote?: string | null;
  blocker?: string | null; sources?: string[]; targetUrl?: string | null; assigneeId?: string | null; parts?: string[];
};

/** The API body for these fields, with rubric names resolved against the brand and times made instants. */
function writeBody(args: WriteArgs, brand: Row): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (args.type !== undefined) body.type = args.type;
  if (args.timezone !== undefined) body.timezone = args.timezone;
  if (args.publishAt !== undefined) body.publishAt = args.publishAt === null ? null : toInstant(args.publishAt, args.timezone, 'publishAt');
  if (args.topic !== undefined) body.topic = args.topic;
  if (args.rubric !== undefined) body.rubricId = args.rubric === null ? null : resolveRubric(brand, args.rubric);
  if (args.mediaNote !== undefined) body.mediaNote = args.mediaNote;
  if (args.blocker !== undefined) body.blocker = args.blocker;
  if (args.sources !== undefined) body.sources = args.sources;
  if (args.targetUrl !== undefined) body.targetUrl = args.targetUrl;
  if (args.assigneeId !== undefined) body.assigneeId = args.assigneeId;
  if (args.parts !== undefined) body.parts = partsBody(args.parts);
  return body;
}

/** The fields a snapshot holds: changing one on an approved publication withdraws the approval. */
const SNAPSHOT_KEYS = ['parts', 'accountId', 'type', 'publishAt', 'targetUrl'] as const;

const samePartsText = (a: Row[], b: Array<{ body: string }>) => a.length === b.length && a.every((p, i) => String(p.body) === b[i]!.body);

/**
 * Whether an update_content call waits for a person under the confirm
 * policy, and why: it rewrites text the caller did not write, changes what
 * an approved publication's snapshot holds, or moves an approved one's
 * status (back to draft, or to idea): each withdraws a person's approval.
 * Null: it runs.
 */
export function updateNeedsApproval(current: Row, body: Record<string, unknown>): string | null {
  const parts = body.parts as Array<{ body: string }> | undefined;
  const rewrites = parts !== undefined && !samePartsText((current.parts ?? []) as Row[], parts);
  const hasText = ((current.parts ?? []) as Row[]).some((p) => String(p.body).trim());
  if (rewrites && hasText && !current.textBy?.you) return 'it rewrites text someone else wrote';
  const approved = current.status === 'approved' || (current.status === 'paused' && current.pausedFrom === 'approved');
  if (approved) {
    const touches = SNAPSHOT_KEYS.some((k) => {
      if (body[k] === undefined) return false;
      if (k === 'parts') return rewrites;
      if (k === 'accountId') return body.accountId !== current.account?.id;
      if (k === 'publishAt') return (body.publishAt === null ? null : new Date(String(body.publishAt)).getTime()) !== (current.publishAt ? new Date(current.publishAt).getTime() : null);
      return body[k] !== current[k];
    });
    if (touches) return 'it changes an approved publication, which takes it back to draft';
    if (body.status !== undefined && body.status !== current.status) return 'it moves an approved publication out of approved';
  }
  return null;
}

/**
 * The first of these that ordi would publish by itself once it is approved. A guest approves too but is not told how the
 * account publishes (no `delivery` at all): that counts as yes. One this token cannot read is left for the call to refuse.
 */
async function firstOrdiPublishes(client: OrdiClient, ids: string[]): Promise<string | null> {
  for (const id of ids) {
    const item = await client.get<Row>(apiPath`/content/items/${id}`).catch((e) => { if (e instanceof OrdiApiError && (e.status === 404 || e.status === 403)) return null; throw e; });
    if (item && item.delivery !== null) return id;
  }
  return null;
}

export function registerContentTools(
  server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy; pinnedUpsertTarget?: string | null } = {},
) {
  const { confirm, pinnedUpsertTarget } = opts;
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
        id: b.id, url: contentBrandPath(String(b.id)), name: b.name, color: b.color,
        project: b.project ? { key: b.project.key, name: b.project.name } : null,
        language: b.card?.language ?? null,
        accounts: ((b.accounts ?? []) as Row[]).filter((a) => !a.archived).map(accountOut),
      })),
    };
  }));

  server.tool('get_brand', 'Read a brand\'s card before writing anything for the brand, and before changing it: its language, positioning, audience and tone, what never to say (banned topics, words and symbols, never-mention), the rules for numbers, and facts with their sources. A fact marked unconfirmed must not be stated as fact. Also returns its accounts (with each network\'s character limit) and rubrics with their target share.', {
    brand: z.string().describe('The brand\'s name (any case) or id, from list_brands'),
  }, ({ brand }) => wrap(async () => brandOut(await resolveBrand(client, brand))));

  const VERSIONED = { keep: ['version'] } as const;

  server.tool('list_content', 'List publications of the content plan, one compact row each: id, version, brand, account, network, type, status, time, topic, rubric and assignee. '
    + 'Filter by period (from, to), brand, account, network, status, rubric, assignee and type. Rows carry no text unless withText is true; read one publication in full with get_content. '
    + 'Publications with no time yet are left out unless undated is true.', {
    from: z.string().optional().describe('Start of the period, inclusive: a date (2026-12-01) or a date-time; read in timezone'),
    to: z.string().optional().describe('End of the period: a date is inclusive (the whole day), a date-time exclusive'),
    timezone: z.string().optional().describe('The IANA zone dates are read in, e.g. Europe/Kyiv; UTC when left out'),
    brand: z.string().optional().describe('Brand name or id'),
    account: z.string().optional().describe('Account handle (@ordi_one) or id'),
    network: z.string().optional().describe('Network kind or name: x, linkedin, instagram, telegram, ...'),
    status: z.array(z.enum(CONTENT_ITEM_STATUSES)).optional().describe('Only these statuses: idea, draft, in_review, approved, published, paused'),
    rubric: z.string().optional().describe('Rubric name or id'),
    assigneeId: z.string().optional().describe('User id (list_users)'),
    type: z.array(z.enum(CONTENT_ITEM_TYPES)).optional(),
    undated: z.boolean().optional().describe('Also list publications that have no time yet'),
    withText: z.boolean().optional().describe('Include each publication\'s full text, part by part'),
    limit: z.number().int().min(1).max(500).optional().describe('Most rows to return; default 100'),
  }, (args) => wrap(async () => {
    const q = new URLSearchParams();
    const day = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v.trim());
    const zone = args.timezone ?? 'UTC';
    if (args.from) q.set('from', toInstant(args.from, zone, 'from'));
    if (args.to) q.set('to', toInstant(day(args.to) ? nextDay(args.to.trim()) : args.to, zone, 'to'));
    if (args.brand || args.account || args.rubric || args.network) {
      const brands = (await client.get<{ data: Row[] }>('/content/brands')).data;
      const brand = args.brand ? pickBrand(brands, args.brand) : undefined;
      if (brand) q.set('brandId', String(brand.id));
      if (args.account) q.set('accountId', String((await resolveAccount(client, args.account, brand ? String(brand.id) : undefined, brands)).account.id));
      if (args.rubric) {
        const scoped = brand ? [brand] : brands;
        const hits = scoped.flatMap((b) => ((b.rubrics ?? []) as Row[]).filter((r) => r.id === args.rubric || same(String(r.name ?? ''), args.rubric!)).map((r) => ({ r, b })));
        if (!hits.length) throw new Error(`No rubric "${args.rubric}"${brand ? ` on ${brand.name}` : ''}. Rubrics: ${scoped.flatMap((b) => ((b.rubrics ?? []) as Row[]).map((r) => `${r.name} (${b.name})`)).join(', ') || '(none)'}.`);
        if (hits.length > 1) throw new Error(`More than one brand has a rubric "${args.rubric}": ${hits.map((h) => h.b.name).join(', ')}. Pass brand as well.`);
        q.set('rubricId', String(hits[0]!.r.id));
      }
      if (args.network) {
        const nets = new Map<string, Row>();
        for (const b of brands) for (const a of (b.accounts ?? []) as Row[]) if (a.network) nets.set(String(a.network.id), a.network);
        const hit = [...nets.values()].find((n) => same(String(n.kind ?? ''), args.network!) || same(String(n.name ?? ''), args.network!) || n.id === args.network);
        if (!hit) throw new Error(`No account on a network "${args.network}". Networks with accounts: ${[...nets.values()].map((n) => n.name).join(', ') || '(none)'}.`);
        q.set('networkId', String(hit.id));
      }
    }
    if (args.status?.length) q.set('status', args.status.join(','));
    if (args.type?.length) q.set('type', args.type.join(','));
    if (args.assigneeId) q.set('assigneeId', args.assigneeId);
    if (args.undated) q.set('undated', '1');
    const limit = args.limit ?? 100;
    q.set('limit', String(limit + 1));
    const res = await client.get<{ data: Row[] }>(apiPath`/content/items${raw(`?${q}`)}`);
    const rows = res.data.slice(0, limit).map((i) => rowOut(i, !!args.withText));
    return { data: rows, ...(res.data.length > limit ? { more: `More than ${limit} match: narrow the period or raise limit.` } : {}) };
  }, VERSIONED));

  server.tool('get_content', 'Read one publication in full: its text part by part with each part\'s length against the network\'s limit, the text-check warnings, sources, target link, blocker, its comments, and the version to send with update_content and submit_for_review. '
    + `comments holds the latest ${COMMENT_PAGE} comments people and agents left on it, oldest first, each with its author: notes, questions and requests about the text, and the reasons given when it was returned (kind review). `
    + 'returned means a person sent it back to draft, and returnReason says what to correct. When the thread is longer, olderCommentsCursor is set: pass it back as commentsCursor to read the comments before those, without the card again. '
    + 'media lists the files attached to it, in order, each with a fileUrl to download it. '
    + 'Once a person has approved it, snapshot holds what they approved, with its hash. To publish, post exactly snapshot.parts, in order, from snapshot.account, with exactly the files of snapshot.media attached, in that order (download each from its fileUrl), and nothing else: not the current parts, not a newer version of a file or another file from the library, not a fix of your own, nothing added or left out. A snapshot with no media is posted as text alone. Then call mark_published with the post\'s URL and snapshot.hash. '
    + 'When it has a delivery, ordi publishes to that account by itself: do what note says, and never post such a one yourself. '
    + 'A publication that is not approved has no snapshot and is not published. ' + APPROVAL_RULE, {
    id: z.string().describe('The publication\'s id (list_content)'),
    commentsCursor: z.string().optional().describe('olderCommentsCursor from a previous get_content: answers only the comments before that page, not the card'),
  }, ({ id, commentsCursor }) => wrap(async () => {
    if (commentsCursor !== undefined) {
      const { comments, olderCommentsCursor } = await commentThread(client, id, commentsCursor);
      return {
        id, comments, olderCommentsCursor,
        ...(olderCommentsCursor ? { next: `Older comments exist: call get_content with id "${id}" and commentsCursor set to olderCommentsCursor to read them.` } : {}),
      };
    }
    const [item, thread] = await Promise.all([client.get<Row>(apiPath`/content/items/${id}`), commentThread(client, id)]);
    return cardOut(client, item, thread);
  }, VERSIONED));

  server.tool('list_to_publish', 'List what is approved and due: publications overdue or going out today in the workspace\'s time zone, the longest waiting first, then the next seven days under later. '
    + 'One compact row each, with no text. To publish one, read it with get_content, post exactly its approved snapshot, then call mark_published. One with a delivery is ordi\'s to publish, not yours: get_content says what it needs.', {
    brand: z.string().optional().describe('Brand name or id'),
  }, (args) => wrap(async () => {
    const brandId = args.brand ? String(pickBrand((await client.get<{ data: Row[] }>('/content/brands')).data, args.brand).id) : undefined;
    const q = await client.get<Row>(brandId ? apiPath`/content/publish-queue${raw(`?${new URLSearchParams({ brandId })}`)}` : '/content/publish-queue');
    return {
      today: q.date, timeZone: q.timeZone,
      due: ((q.due ?? []) as Row[]).map((i) => rowOut(i, false)), later: ((q.later ?? []) as Row[]).map((i) => rowOut(i, false)),
      ...(q.moreDue ? { more: 'More are due than are listed: publish or reschedule these first.' } : {}),
    };
  }, VERSIONED));

  server.tool('get_writing_brief', 'Get the rules and the task the AI in ordi\'s content editor is given, to write or rewrite a publication\'s text yourself: a draft from an idea or a few words, a shorter text, one in the brand\'s tone, or one adapted to the account\'s network. '
    + 'It writes and saves nothing: follow the rules and write the text yourself. Asked for a suggestion or a version to look at, show it and change nothing; save it with create_content or update_content only when the person asked for the publication itself to be written or changed.', {
    action: z.enum(CONTENT_WRITING_ACTIONS).describe('draft: write from about, idea_id or notes in text; shorten: fit the network\'s limit, or a third shorter; tone: the brand\'s tone; adapt: fit the account\'s network'),
    account_id: z.string().describe('The account it goes out from, as get_brand lists it: it names the brand and the network'),
    text: z.array(z.string()).optional().describe('The text now, one entry per part. Required for shorten, tone and adapt'),
    about: z.string().optional().describe('draft: what it should be about'),
    idea_id: z.string().optional().describe('draft: an idea of the brand, as list_ideas lists it'),
  }, (args) => wrap(async () => {
    const b = await client.post<Row>('/content/writing-brief', {
      action: args.action, accountId: args.account_id, parts: (args.text ?? []).map((body) => ({ body })),
      ...(args.about ? { about: args.about } : {}), ...(args.idea_id ? { ideaId: args.idea_id } : {}),
    });
    return { brand: b.brand, network: b.network, rules: b.rules, task: b.task };
  }));

  server.tool('create_content', 'Add a publication to the content plan, for one account of a brand, as an idea or a draft; for several accounts at once, name the others in also. Each is then its own publication, with its own text, review and approval. Read the brand\'s card with get_brand first and write by it. '
    + 'Returns the text-check warnings (each part against the network\'s length limit; words and symbols the brand card bans, the em dash included). The publication is saved anyway: fix every warning with update_content before you submit_for_review. '
    + 'For a plan you will write again (a migration, a monthly generation run), use upsert_content with your own key instead, so a re-run updates instead of filing twins. ' + APPROVAL_RULE, {
    brand: z.string().optional().describe('Brand name or id; needed when the account handle is not unique'),
    account: z.string().describe('The account it goes out from: handle (@ordi_one) or id, from get_brand'),
    ...writeFields,
    status: z.enum(['idea', 'draft']).optional().describe('idea or draft (the default)'),
    also: z.array(z.object({
      account: z.string().describe('Another account of the same brand: handle or id'),
      type: z.enum(CONTENT_ITEM_TYPES).optional().describe('Left out: the type above'),
      parts: writeFields.parts.describe('Its text, written for that network. Left out: the text above'),
    })).max(20).optional().describe('The same publication for more accounts of the brand: a linked version for each, created together or not at all'),
  }, (args) => wrap(async () => {
    const brands = (await client.get<{ data: Row[] }>('/content/brands')).data;
    const { brand, account } = await resolveAccount(client, args.account, args.brand, brands);
    const also = [];
    for (const v of args.also ?? []) {
      const target = await resolveAccount(client, v.account, String(brand.id), brands);
      also.push({ accountId: target.account.id, ...(v.type ? { type: v.type } : {}), ...(v.parts ? { parts: partsBody(v.parts) } : {}) });
    }
    const item = await client.post<Row>('/content/items', {
      accountId: account.id, ...writeBody(args, brand), ...(args.status ? { status: args.status } : {}), ...(also.length ? { also } : {}),
    });
    if (!also.length) return writeReceipt(item);
    // Each version has its own limit, so its own warnings to fix.
    // They are written already: one that cannot be read now is still named, so nobody files them again.
    const siblings = (item.siblings ?? []) as Row[];
    const read = await Promise.allSettled(siblings.map((s) => client.get<Row>(apiPath`/content/items/${String(s.id)}`)));
    return writeReceipt(item, {
      otherAccounts: read.map((r, i) => (r.status === 'fulfilled' ? writeReceipt(r.value) : {
        id: siblings[i]!.id, url: contentItemPath(String(siblings[i]!.id)), version: siblings[i]!.version, account: siblings[i]!.account?.handle,
        next: 'Created, but its warnings could not be read: read it with get_content before submit_for_review.',
      })),
    });
  }, VERSIONED));

  server.tool('update_content', 'Change a publication: its text, type, account (of the same brand), time, topic, rubric, media note, blocker, sources, target link or assignee. Read it with get_content first and send the version it gave: if someone changed it meanwhile the call is refused, so read it again and re-apply your change. '
    + 'parts replaces the whole text. status moves only between idea and draft (or back to draft); submit_for_review sends it to review. ' + APPROVAL_RULE + ' '
    + 'Changing the text, account, type, time or target of an approved publication takes it back to draft, to be approved again. Rewriting text someone else wrote, or changing an approved publication, may wait for a person\'s approval. '
    + 'Returns the text-check warnings: fix them before you submit.', {
    id: z.string().describe('The publication\'s id'),
    version: z.number().int().describe('The version get_content (or your last write) returned'),
    account: z.string().optional().describe('Another account of the same brand: handle or id. For another brand use duplicate_content.'),
    ...writeFields,
    status: z.enum(['idea', 'draft']).optional().describe('idea or draft only'),
  }, (input) => wrap(async () => {
    const { id, version, account, status, ...fields } = input;
    const current = await client.get<Row>(apiPath`/content/items/${id}`);
    const brands = (await client.get<{ data: Row[] }>('/content/brands')).data;
    const brand = brands.find((b) => b.id === current.brand?.id);
    if (!brand) throw new Error('This token cannot write to this publication\'s brand.');
    const body: Record<string, unknown> = writeBody(fields, brand);
    if (account !== undefined) body.accountId = (await resolveAccount(client, account, String(brand.id), brands)).account.id;
    if (status !== undefined) body.status = status;
    if (!Object.keys(body).length) throw new Error('Nothing to change: name at least one field.');
    if (confirm) {
      if (current.version !== version) {
        throw new Error(`[conflict] The publication changed after you read it (version ${version}; it is ${current.version} now). ${REREAD}`);
      }
      const why = updateNeedsApproval(current, body);
      if (why) return proposeCall(confirm, { tool: 'update_content', arguments: input as Record<string, unknown>, target: id });
    }
    const wasApproved = current.status === 'approved';
    try {
      const item = await client.patch<Row>(apiPath`/content/items/${id}`, { ...body, version });
      return writeReceipt(item, wasApproved && item.status === 'draft' ? { approval: 'withdrawn: it is a draft again and needs a person\'s approval' } : {});
    } catch (e) {
      return contentRefusal(e, REREAD);
    }
  }, VERSIONED));

  server.tool('upsert_content', 'Create or update a publication by your own key, unique per brand: the repeatable write for moving a plan into ordi and for generation runs. Running the same plan again updates the one publication instead of filing a second, and writes nothing when nothing changed. Fields left out keep what is there. '
    + 'If the publication was changed in ordi since your last upsert (by a person or with another tool), or a person has it in review or approved it, the call refuses, so their work is not overwritten: read it with get_content and merge with update_content, or call again with force to replace it (an approved one then goes back to draft, and the call may wait for a person\'s approval). '
    + 'status applies only when it creates. Returns the text-check warnings: fix them before you submit. ' + APPROVAL_RULE, {
    brand: z.string().optional().describe('Brand name or id; needed when the account handle is not unique'),
    key: z.string().min(1).max(200).describe('Your unique id for this publication within the brand, e.g. 2026-12-03-x-ai-agents. Keep it stable across runs.'),
    account: z.string().describe('The account it goes out from: handle (@ordi_one) or id'),
    ...upsertFields,
    status: z.enum(['idea', 'draft']).optional().describe('When it creates: idea or draft (the default). An existing publication keeps its status.'),
    force: z.boolean().optional().describe('Overwrite even when it was changed in ordi since the last upsert, or is in review or approved'),
    version: z.number().int().optional().describe('With force: the version get_content gave when you read the publication. If it changed since, the call is refused, so a later edit is not overwritten.'),
  }, (input) => wrap(async () => {
    const { brand: brandRef, key, account: accountRef, status, force, version, ...fields } = input;
    const { brand, account } = await resolveAccount(client, accountRef, brandRef);
    const body: Record<string, unknown> = {
      externalKey: key, accountId: account.id, ...writeBody(fields, brand),
      ...(status ? { status } : {}), ...(force ? { force: true } : {}),
      ...(version !== undefined ? { expectVersion: version } : {}),
    };
    if (pinnedUpsertTarget !== undefined) body.expectItemId = pinnedUpsertTarget;
    else if (confirm) {
      // The API decides, and refuses what it would refuse, without writing.
      let plan: Row;
      try {
        plan = await client.post<Row>('/content/items/upsert', { ...body, dryRun: true });
      } catch (e) {
        return contentRefusal(e, UPSERT_REREAD);
      }
      // Nothing to write: no second request, which could only land on a change made since.
      if (plan.action === 'unchanged') return unchangedReceipt(plan);
      if (plan.action === 'would_update' && force) {
        // Approved later, it runs only on the version decided on here.
        return proposeCall(confirm, { tool: 'upsert_content', arguments: { ...input, version: plan.version }, target: String(plan.itemId) });
      }
      // The write that follows holds to what the dry run read.
      body.expectItemId = plan.itemId ?? null;
      if (typeof plan.version === 'number') body.expectVersion = plan.version;
    }
    let out: Row;
    try {
      out = await client.post<Row>('/content/items/upsert', body);
    } catch (e) {
      return contentRefusal(e, UPSERT_REREAD);
    }
    if (out.action === 'unchanged') return unchangedReceipt(out);
    return { action: out.action, changed: out.changed, ...writeReceipt(out.item) };
  }, VERSIONED));

  server.tool('submit_for_review', 'Send a draft to review, with the version from get_content or your last write. It needs an active account, a rubric (when the brand has rubrics), a publish time, text, no blocker, and for a comment or reply batch the target link; a refusal lists everything missing. Fix the text-check warnings first. '
    + 'A person then reviews it: they approve or return it in the ordi app, or read it and tell you to (approve_content, return_content). Tell the person it waits for their review, never that it is approved.', {
    id: z.string().describe('The publication\'s id'),
    version: z.number().int().describe('The version get_content (or your last write) returned'),
  }, ({ id, version }) => wrap(async () => {
    try {
      const item = await client.post<Row>(apiPath`/content/items/${id}/submit`, { version });
      return { id: item.id, url: contentItemPath(String(item.id)), version: item.version, status: item.status, note: 'In review: it waits for a person to read it and approve or return it.' };
    } catch (e) {
      return contentRefusal(e, REREAD);
    }
  }, VERSIONED));

  server.tool('mark_published', 'Record that you published an approved publication: the URL of the live post, and the snapshot hash from get_content that you published from. Publish only an approved publication, and only its snapshot.parts and the files of its snapshot.media, exactly and in order. '
    + 'If the call is refused because the publication changed after it was approved, the text you have is no longer the approved one: read it again with get_content and do not publish it; it goes out only once a person approves it again. If you already posted it, tell a person at once what went out and where.', {
    id: z.string().describe('The publication\'s id'),
    url: z.string().url().describe('The live post\'s URL'),
    snapshotHash: z.string().describe('snapshot.hash from get_content: the approved snapshot you posted'),
  }, ({ id, url, snapshotHash }) => wrap(async () => {
    try {
      const item = await client.post<Row>(apiPath`/content/items/${id}/published`, { url, snapshotHash: snapshotHash.trim() });
      return { id: item.id, url: contentItemPath(String(item.id)), status: item.status, publishedUrl: item.publishedUrl ?? url, publishedAt: item.publishedAt ?? null };
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') {
        if (/already marked published/.test(e.message)) throw new Error(`[conflict] ${e.message}: nothing to do.`);
        throw new Error(`[refused: changed since approval] ${e.message.replace(/\.$/, '')}. ${STALE_SNAPSHOT}`);
      }
      throw e;
    }
  }));

  server.tool('publish_content_now', 'Have ordi publish an approved publication to its connected channel right now, exactly as approved, instead of at its time; or go on with one it failed to publish. It goes out to the public and cannot be called back: call it only when a person asks for this publication to go out now. '
    + 'Only for a publication get_content shows with a delivery. Answers while it is being sent: read it again with get_content for the link.', {
    id: z.string().describe('The publication\'s id'),
    snapshotHash: z.string().describe('snapshot.hash from get_content: what the person approved'),
  }, ({ id, snapshotHash }) => wrap(async () => {
    try {
      const item = await client.post<Row>(apiPath`/content/items/${id}/publish-now`, { snapshotHash: snapshotHash.trim() });
      return { id: item.id, url: contentItemPath(String(item.id)), status: item.status, ...deliveryOut(item.delivery), next: 'Read it with get_content in a minute to see that it went out.' };
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') throw new Error(`[refused] ${e.message} Read it again with get_content.`);
      throw e;
    }
  }));

  server.tool('settle_content_delivery', 'Record what a person found in the channel when ordi cannot tell whether a publication went out (delivery unknown), or when it stopped after a part of it. Only from what a person who looked says, never a guess: a wrong answer publishes it twice or loses it. It posts and removes nothing itself.', {
    id: z.string().describe('The publication\'s id'),
    outcome: z.enum(CONTENT_DELIVERY_OUTCOMES).describe('posted: the message in question is there; missing: it is not there, and sending may go on from it; removed: nothing of the publication is in the channel, so it can be changed or sent from the start'),
    attempt: z.string().describe('delivery.attempt from the get_content the person\'s answer is about; refused when ordi tried again since'),
    postUrl: z.string().url().optional().describe('posted: the link to the message'),
  }, ({ id, outcome, attempt, postUrl }) => wrap(async () => {
    const item = await client.post<Row>(apiPath`/content/items/${id}/delivery/settle`, { outcome, attempt, ...(postUrl ? { url: postUrl } : {}) });
    return { id: item.id, url: contentItemPath(String(item.id)), status: item.status, ...(item.publishedUrl ? { publishedUrl: item.publishedUrl } : {}), ...deliveryOut(item.delivery), ...(item.status === 'approved' ? { note: deliveryNote(item.delivery) } : {}) };
  }));

  server.tool('duplicate_content', 'Copy a publication to another account, as a linked draft: one publication goes out from one account, so cross-posting is a copy per account (get_content lists them under otherAccounts). On another brand the rubric and assignee are left behind. '
    + 'The copy needs its own text check (another network has another length limit), its own submit_for_review and its own approval by a person.', {
    id: z.string().describe('The publication to copy'),
    account: z.string().describe('The account the copy goes out from: handle or id'),
    brand: z.string().optional().describe('The account\'s brand, by name or id, when the handle is not unique'),
  }, ({ id, account, brand }) => wrap(async () => {
    const target = await resolveAccount(client, account, brand);
    const item = await client.post<Row>(apiPath`/content/items/${id}/duplicate`, { accountId: target.account.id });
    return writeReceipt(item, { copyOf: id });
  }, VERSIONED));

  server.tool('approve_content', 'Approve one or more publications in review, so they can be published. ' + APPROVAL_RULE + ' '
    + 'Send each one\'s version from get_content or list_content: one that changed since is not approved, so what is approved is what the person read. '
    + 'Approving pins its text, account, type, time, target and media as the snapshot that is published, under your name as the approver. When the account is connected to a channel, ordi then publishes it by itself at its time. Returns which were approved, which changed since, and which were refused with why.', {
    items: z.array(z.object({
      id: z.string().describe('The publication\'s id'),
      version: z.number().int().describe('The version the person read: from get_content or list_content'),
    }).strict()).min(1).max(100),
  }, ({ items }) => wrap(async () => {
    if (confirm) {
      const first = await firstOrdiPublishes(client, items.map((i) => i.id));
      if (first) return proposeCall(confirm, { tool: 'approve_content', arguments: { items }, target: first });
    }
    const out = await client.post<Row>('/content/items/approve-bulk', { items });
    const approved = ((out.approved ?? []) as string[]).map((id) => ({ id, url: contentItemPath(id) }));
    const changed = ((out.changed ?? []) as string[]).map((id) => ({ id, url: contentItemPath(id) }));
    return {
      approved, changed, refused: out.refused ?? [],
      ...(changed.length ? { next: 'Changed since the version you sent: read each with get_content and have the person look at it again before approving.' } : {}),
    };
  }, VERSIONED));

  server.tool('return_content', 'Return a publication in review, or an approved one, to its writer: it goes back to draft, with your reason kept as a review comment that says what to correct. ' + APPROVAL_RULE + ' '
    + 'Send the version from get_content.', {
    id: z.string().describe('The publication\'s id'),
    version: z.number().int().describe('The version get_content (or your last write) returned'),
    reason: z.string().min(1).describe('What to correct, in the person\'s words'),
  }, ({ id, version, reason }) => wrap(async () => {
    try {
      const item = await client.post<Row>(apiPath`/content/items/${id}/return`, { version, comment: reason });
      return { id: item.id, url: contentItemPath(String(item.id)), version: item.version, status: item.status, returned: true };
    } catch (e) {
      return contentRefusal(e, REREAD);
    }
  }, VERSIONED));

  server.tool('pause_content', 'Pause a publication so it does not go out, keeping where it was (a draft, one in review, an approved one); resume: true puts a paused one back where it was. Send the version from get_content.', {
    id: z.string().describe('The publication\'s id'),
    version: z.number().int().describe('The version get_content (or your last write) returned'),
    resume: z.boolean().optional().describe('true to resume a paused publication instead'),
  }, ({ id, version, resume }) => wrap(async () => {
    if (confirm && resume && await firstOrdiPublishes(client, [id])) return proposeCall(confirm, { tool: 'pause_content', arguments: { id, version, resume }, target: id });
    try {
      const item = resume
        ? await client.post<Row>(apiPath`/content/items/${id}/resume`, { version })
        : await client.post<Row>(apiPath`/content/items/${id}/pause`, { version });
      return { id: item.id, url: contentItemPath(String(item.id)), version: item.version, status: item.status, ...(item.status === 'paused' ? { pausedFrom: item.pausedFrom } : {}) };
    } catch (e) {
      return contentRefusal(e, REREAD);
    }
  }, VERSIONED));

  server.tool('comment_on_content', 'Leave a comment on a publication, for the people working on it: a question, a note on the text, an answer to their comment (get_content lists the comments). It changes nothing in the publication. '
    + 'To send a publication back with corrections, use return_content instead.', {
    id: z.string().describe('The publication\'s id'),
    text: z.string().min(1).max(10000).describe('The comment, plain text'),
    mentions: z.array(z.string()).optional().describe('User ids (list_users) to notify'),
  }, ({ id, text, mentions }) => wrap(async () => {
    const c = await client.post<Row>(apiPath`/content/items/${id}/comments`, { body: text, ...(mentions?.length ? { mentions } : {}) });
    return { commentId: c.id, publication: id, url: contentItemPath(id) };
  }));

  server.tool('delete_content', 'Delete a publication from the content plan. Only when you were asked to: to stop one going out, pause it with pause_content; to start over, change it with update_content. '
    + 'Needs admin rank on the brand\'s project, or being its creator while it is an idea or a draft. An idea it was made from goes back to the idea bank, and a planned CRM touch of it is cancelled. '
    + 'From a run that asks before irreversible actions, the call waits for a person to approve it.', {
    id: z.string().describe('The publication\'s id'),
    version: z.number().int().optional().describe('The version get_content gave: refused if it changed since'),
  }, ({ id, version }) => wrap(async () => {
    try {
      await client.del(apiPath`/content/items/${id}${raw(version !== undefined ? `?version=${version}` : '')}`);
      return { action: 'deleted' as const, id };
    } catch (e) {
      return contentRefusal(e, REREAD);
    }
  }));

  registerIdeaTools(server, client);
}

/* ─────────────────────────────── Ideas and the rubric balance (U5) ─────────────────────────────── */

const PLAN_BY_BALANCE = 'When you plan a period, read get_rubric_balance for it first and write for the rubrics furthest under their target.';

/** One idea, as an agent reads it. */
export function ideaOut(i: Row) {
  return {
    id: i.id, url: contentIdeaPath(String(i.id)), version: i.version, brand: i.brand?.name, rubric: i.rubric?.name ?? null,
    topic: i.topic, ...(i.description ? { description: i.description } : {}), sourceUrl: i.sourceUrl ?? null,
    priority: i.priority, status: i.status, proposedBy: i.proposedBy?.name ?? null,
    ...(i.contentItem ? { publication: { id: i.contentItem.id, url: contentItemPath(String(i.contentItem.id)), status: i.contentItem.status } } : {}),
  };
}

/** The balance as an agent plans by it: each rubric's place against its target, and where to write next. */
export function balanceOut(b: Row) {
  const rubrics = ((b.rubrics ?? []) as Row[]).map((r) => {
    const standing = r.targetShare === null || r.targetShare === undefined ? 'no target'
      : r.drift === null ? 'nothing planned yet'
        : r.drifting ? (r.drift < 0 ? 'under target' : 'over target')
          : 'on target';
    return {
      id: r.id, name: r.name, target: r.targetShare ?? null, count: r.count, share: r.share, drift: r.drift, standing,
    };
  });
  // Furthest under first; with nothing counted yet, every rubric with a target is open.
  const under = ((b.rubrics ?? []) as Row[])
    .filter((r) => r.targetShare !== null && r.targetShare !== undefined && (b.total === 0 || (r.drift ?? 0) < 0))
    .sort((x, y) => (b.total === 0 ? Number(y.targetShare) - Number(x.targetShare) : Number(x.drift) - Number(y.drift)))
    .map((r) => String(r.name));
  const without = b.withoutRubric ?? { count: 0, items: [] };
  return {
    brand: b.brand?.name, from: b.from, to: b.to,
    counted: `${b.total} publication${b.total === 1 ? '' : 's'} by publish time: published, and planned (draft, in review, approved, or paused from those). Ideas are not counted.`,
    driftThreshold: `${b.threshold} percentage points`,
    targetSum: b.targetSum,
    rubrics,
    ...(under.length ? { underRepresented: under } : {}),
    ...(without.count ? {
      withoutRubric: {
        count: without.count,
        publications: ((without.items ?? []) as Row[]).map((i) => ({ id: i.id, topic: i.topic, status: i.status, publishAt: i.publishAt })),
        note: 'These count in the total but in no rubric: give each a rubric with update_content.',
      },
    } : {}),
    ...(b.archivedRubrics?.count ? { inArchivedRubrics: b.archivedRubrics.count } : {}),
    next: under.length
      ? `Plan the next publications in ${under.slice(0, 3).join(', ')}: ${b.total === 0 ? 'nothing is planned in this period yet' : 'furthest under their target first'}. list_ideas finds ideas in a rubric.`
      : 'Every rubric with a target is on or over it: keep to the targets as you plan.',
  };
}

/** A rubric of one of these brands by id or name, for a filter. */
function rubricIdFor(brands: Row[], ref: string): string {
  const hits = brands.flatMap((b) => ((b.rubrics ?? []) as Row[]).filter((r) => r.id === ref.trim() || same(String(r.name ?? ''), ref)).map((r) => ({ r, b })));
  if (!hits.length) throw new Error(`No rubric "${ref}". Rubrics: ${brands.flatMap((b) => ((b.rubrics ?? []) as Row[]).map((r) => `${r.name} (${b.name})`)).join(', ') || '(none)'}.`);
  if (hits.length > 1) throw new Error(`More than one brand has a rubric "${ref}": ${hits.map((h) => h.b.name).join(', ')}. Pass brand as well.`);
  return String(hits[0]!.r.id);
}

function registerIdeaTools(server: McpServer, client: OrdiClient) {
  const VERSIONED = { keep: ['version'] } as const;

  server.tool('list_ideas', 'List ideas in the content idea bank: topics proposed for a brand, each with its rubric, priority, status and who proposed it. High priority first. '
    + 'Without status it lists the ideas still open (new); a taken idea names the publication it became. ' + PLAN_BY_BALANCE + ' Then take ideas from those rubrics with idea_to_content.', {
    brand: z.string().optional().describe('Brand name or id'),
    rubric: z.string().optional().describe('Rubric name or id'),
    status: z.array(z.enum(CONTENT_IDEA_STATUSES)).optional().describe('new (the default), taken, dropped'),
    priority: z.array(z.enum(CONTENT_IDEA_PRIORITIES)).optional().describe('low, medium, high'),
    proposedBy: z.string().optional().describe('User id (list_users) of whoever proposed it'),
    text: z.string().optional().describe('Words in the topic or description'),
    limit: z.number().int().min(1).max(500).optional().describe('Most ideas to return; default 50'),
  }, (args) => wrap(async () => {
    const q = new URLSearchParams();
    if (args.brand || args.rubric) {
      const brands = (await client.get<{ data: Row[] }>('/content/brands')).data;
      const brand = args.brand ? pickBrand(brands, args.brand) : undefined;
      if (brand) q.set('brandId', String(brand.id));
      if (args.rubric) q.set('rubricId', rubricIdFor(brand ? [brand] : brands, args.rubric));
    }
    q.set('status', (args.status?.length ? args.status : ['new']).join(','));
    if (args.priority?.length) q.set('priority', args.priority.join(','));
    if (args.proposedBy) q.set('proposedBy', args.proposedBy.trim());
    if (args.text?.trim()) q.set('q', args.text.trim());
    const limit = args.limit ?? 50;
    q.set('limit', String(limit + 1));
    const res = await client.get<{ data: Row[] }>(apiPath`/content/ideas${raw(`?${q}`)}`);
    return {
      data: res.data.slice(0, limit).map(ideaOut),
      ...(res.data.length > limit ? { more: `More than ${limit} match: narrow by brand, rubric or text, or raise limit.` } : {}),
    };
  }, VERSIONED));

  server.tool('create_idea', 'Add an idea to a brand\'s idea bank: a topic worth a publication later, with an optional description, the link it came from, a rubric and a priority. It is not a publication yet; idea_to_content makes one of it. '
    + 'Give it one of the brand\'s rubrics (get_brand lists them). ' + PLAN_BY_BALANCE, {
    brand: z.string().describe('Brand name or id'),
    topic: z.string().min(1).max(500).describe('What the publication would be about, in a line'),
    description: z.string().max(5000).optional().describe('The angle, the points to make; becomes the starting text of the publication'),
    sourceUrl: z.string().url().optional().describe('Where the idea comes from: a post, an article (http or https)'),
    rubric: z.string().optional().describe('One of the brand\'s rubrics: name or id'),
    priority: z.enum(CONTENT_IDEA_PRIORITIES).optional().describe('low, medium (the default) or high'),
  }, (args) => wrap(async () => {
    const brands = (await client.get<{ data: Row[] }>('/content/brands')).data;
    const brand = pickBrand(brands, args.brand);
    if (!brand.card) throw new Error(`This token reaches ${brand.name} as a guest of its project: the idea bank is not shared with guests.`);
    const idea = await client.post<Row>('/content/ideas', {
      brandId: brand.id, topic: args.topic.trim(),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.sourceUrl ? { sourceUrl: args.sourceUrl.trim() } : {}),
      ...(args.rubric ? { rubricId: resolveRubric(brand, args.rubric) } : {}),
      ...(args.priority ? { priority: args.priority } : {}),
    });
    return ideaOut(idea);
  }, VERSIONED));

  server.tool('update_idea', 'Change an idea in the idea bank: its topic, description, source link, rubric or priority, or drop it (status dropped: decided against; new brings it back). An idea that became a publication is changed on the publication instead. '
    + 'Send the version list_ideas gave: an idea changed meanwhile is refused.', {
    id: z.string().describe('The idea\'s id (list_ideas)'),
    version: z.number().int().describe('The version list_ideas gave'),
    topic: z.string().min(1).max(500).optional(),
    description: z.string().max(5000).optional(),
    sourceUrl: z.string().url().nullable().optional().describe('null clears it'),
    rubric: z.string().nullable().optional().describe('One of the brand\'s rubrics: name or id; null clears it'),
    priority: z.enum(CONTENT_IDEA_PRIORITIES).optional(),
    status: z.enum(['new', 'dropped']).optional().describe('dropped to set it aside, new to bring it back'),
  }, ({ id, version, rubric, ...fields }) => wrap(async () => {
    const body: Record<string, unknown> = { ...fields };
    if (rubric !== undefined) {
      if (rubric === null) body.rubricId = null;
      else {
        const idea = await client.get<Row>(apiPath`/content/ideas/${id}`);
        const brand = await client.get<Row>(apiPath`/content/brands/${idea.brand?.id}`);
        body.rubricId = resolveRubric(brand, rubric);
      }
    }
    if (!Object.keys(body).length) throw new Error('Nothing to change: name at least one field.');
    try {
      return ideaOut(await client.patch<Row>(apiPath`/content/ideas/${id}`, { ...body, version }));
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') throw new Error('[conflict] The idea changed after you read it. Read it again with list_ideas and apply your change to what it says now.');
      throw e;
    }
  }, VERSIONED));

  server.tool('delete_idea', 'Delete an idea from the idea bank. Only when you were asked to; to set one aside, drop it with update_idea (status dropped), which keeps it on record. '
    + 'Send the version list_ideas gave. From a run that asks before irreversible actions, the call waits for a person to approve it.', {
    id: z.string().describe('The idea\'s id (list_ideas)'),
    version: z.number().int().describe('The version list_ideas gave'),
  }, ({ id, version }) => wrap(async () => {
    try {
      await client.del(apiPath`/content/ideas/${id}${raw(`?version=${version}`)}`);
      return { action: 'deleted' as const, id };
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') throw new Error('[conflict] The idea changed after you read it. Read it again with list_ideas.');
      throw e;
    }
  }));

  server.tool('idea_to_content', 'Make a publication of an idea from the idea bank: a draft (or an idea-status publication) for one account of the idea\'s brand, with the idea\'s topic, rubric and source, and its description as the starting text. The idea is marked taken and points at the publication. '
    + 'Then write the text by the brand card with update_content, and submit_for_review when it is ready. ' + PLAN_BY_BALANCE + ' '
    + 'Send the version list_ideas gave: an idea changed meanwhile, or already taken, is refused.', {
    id: z.string().describe('The idea\'s id (list_ideas)'),
    version: z.number().int().describe('The version list_ideas gave'),
    account: z.string().optional().describe('The account it goes out from: handle (@ordi_one) or id. Needed when the brand has more than one active account.'),
    status: z.enum(['idea', 'draft']).optional().describe('draft (the default) or idea'),
    publishAt: z.string().optional().describe('When it goes out: 2026-12-03T10:00 with timezone, or with an offset'),
    timezone: z.string().optional().describe('The IANA zone publishAt is read in, e.g. Europe/Kyiv'),
  }, (args) => wrap(async () => {
    const idea = await client.get<Row>(apiPath`/content/ideas/${args.id}`);
    const body: Record<string, unknown> = { version: args.version };
    if (args.account) body.accountId = (await resolveAccount(client, args.account, String(idea.brand?.id))).account.id;
    if (args.status) body.status = args.status;
    if (args.publishAt) body.publishAt = toInstant(args.publishAt, args.timezone, 'publishAt');
    try {
      const out = await client.post<{ idea: Row; item: Row }>(apiPath`/content/ideas/${args.id}/to-content`, body);
      return writeReceipt(out.item, { fromIdea: { id: out.idea.id, url: contentIdeaPath(String(out.idea.id)), status: out.idea.status, version: out.idea.version } });
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'domain_rule' && Array.isArray((e.details as Row | undefined)?.accounts)) {
        const accounts = ((e.details as Row).accounts as Row[]).map((a) => `${a.handle} (id ${a.id})`).join(', ');
        throw new Error(`${e.message}. Pass account: ${accounts || '(none)'}.`);
      }
      if (e instanceof OrdiApiError && e.code === 'version_conflict') {
        throw new Error(`[conflict] The idea changed after you read it, or already became a publication. Read it again with list_ideas.`);
      }
      throw e;
    }
  }, VERSIONED));

  server.tool('get_rubric_balance', 'Check a brand\'s rubric balance for a period before you plan publications in it, and plan by it: for each rubric, its target share, how many of the brand\'s publications in the period are in it and their share, and the drift from the target in percentage points. '
    + 'Counted are published and planned publications (draft, in review, approved, or paused from those) by their publish time; ideas are not counted. '
    + 'underRepresented lists the rubrics furthest under their target: pick topics and ideas (list_ideas with rubric) from those first, and give every publication a rubric.', {
    brand: z.string().describe('Brand name or id'),
    from: z.string().describe('Start of the period, inclusive: a date (2026-12-01) or a date-time'),
    to: z.string().describe('End of the period: a date is inclusive (the whole day), a date-time exclusive'),
    timezone: z.string().optional().describe('The IANA zone dates are read in, e.g. Europe/Kyiv; UTC when left out'),
  }, (args) => wrap(async () => {
    const brands = (await client.get<{ data: Row[] }>('/content/brands')).data;
    const brand = pickBrand(brands, args.brand);
    if (!brand.card) throw new Error(`This token reaches ${brand.name} as a guest of its project: the rubric balance is not shared with guests.`);
    const zone = args.timezone ?? 'UTC';
    const day = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v.trim());
    const q = new URLSearchParams({
      from: toInstant(args.from, zone, 'from'),
      to: toInstant(day(args.to) ? nextDay(args.to.trim()) : args.to, zone, 'to'),
    });
    return balanceOut(await client.get<Row>(apiPath`/content/brands/${brand.id}/rubric-balance${raw(`?${q}`)}`));
  }));
}
