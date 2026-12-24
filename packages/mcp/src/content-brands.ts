/**
 * Setting up the content plan over MCP (plan 2026-11-30-001, KD8 as revised
 * on 2026-12-01): create_brand, update_brand, delete_brand, the brand's
 * accounts (add_brand_account, update_brand_account), its rubrics
 * (set_rubrics), and the networks accounts live on (list_networks,
 * create_network, update_network).
 *
 * An agent sets a brand up the way a person with its project role does: the
 * API holds it to the same project-rank checks (a member creates and edits,
 * a project admin deletes or moves a brand, a guest of the project changes
 * nothing; networks are workspace settings and need settings.manage), and
 * logs its writes with the agent as the actor. None of these calls is a
 * proposal. delete_brand is destructive, as every delete is, so a run that
 * asks before irreversible actions still waits for a person there; it looks
 * the brand up first and proposes by its id, so the approved call deletes the
 * brand the agent found and no other the approver sees by the same name.
 *
 * update_brand carries changes, not a whole card: texts replace, lists and
 * facts change by add and remove against the card as it is when the call
 * runs, so nothing a person added in between is lost.
 *
 * Accounts and rubrics are never deleted: archiving takes one out of use and
 * keeps it on the publications that used it, as in the app.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CONTENT_ACCOUNT_KINDS, CONTENT_NETWORK_KINDS, contentBrandPath } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath, raw } from './paths';
import { proposeCall, type ConfirmPolicy } from './proposals';
import {
  accountOut, brandLabel, brandOut, brandPatch, factInput, isId, listChange, pickBrand, resolveBrand, same, type BrandCard,
} from './content';

type Row = Record<string, any>;

/** Where the workspace's networks are edited in the app: Settings → Content. */
export const CONTENT_NETWORKS_PAGE = '/settings/content';

const VERSIONED = { keep: ['version'] } as const;

const colorArg = z.string().regex(/^#[0-9a-fA-F]{6}$/).describe('e.g. #1f6feb');

/** A project by id, key (any case) or name (any case), among those this token reaches. */
async function resolveProject(client: OrdiClient, ref: string): Promise<Row> {
  const wanted = ref.trim();
  if (isId(wanted)) return client.get<Row>(apiPath`/projects/${wanted}`);
  const res = await client.get<{ data: Row[] }>('/projects');
  const hits = res.data.filter((p) => same(String(p.key ?? ''), wanted));
  const byName = hits.length ? hits : res.data.filter((p) => same(String(p.name ?? ''), wanted));
  if (byName.length > 1) throw new Error(`More than one project is named "${ref}": ${byName.map((p) => `${p.name} (${p.key})`).join(', ')}. Pass its key.`);
  if (!byName.length) {
    const listed = res.data.map((p) => `${p.key} (${p.name})`).join(', ');
    throw new Error(`Project "${ref}" not found, or this token cannot see it. Projects it reaches: ${listed || '(none)'}.`);
  }
  return byName[0]!;
}

/** The workspace's networks, archived ones included. */
async function networks(client: OrdiClient): Promise<Row[]> {
  return (await client.get<{ data: Row[] }>(apiPath`/content/networks${raw('?archived=1')}`)).data;
}

/** A network by id, kind or name (any case); an archived one only when asked for. */
function pickNetwork(all: Row[], ref: string, opts: { archived?: boolean } = {}): Row {
  const wanted = ref.trim();
  const usable = opts.archived ? all : all.filter((n) => !n.archived);
  const hit = usable.find((n) => n.id === wanted)
    ?? usable.find((n) => same(String(n.name ?? ''), wanted))
    ?? (() => {
      const byKind = usable.filter((n) => same(String(n.kind ?? ''), wanted));
      if (byKind.length > 1) throw new Error(`More than one network is of kind "${ref}": ${byKind.map((n) => n.name).join(', ')}. Pass its name.`);
      return byKind[0];
    })();
  if (!hit) {
    const listed = all.filter((n) => !n.archived).map((n) => `${n.name} (${n.kind})`).join(', ');
    const archived = all.some((n) => n.archived && (same(String(n.name ?? ''), wanted) || same(String(n.kind ?? ''), wanted)));
    throw new Error(`No ${archived ? 'active ' : ''}network "${ref}". Networks: ${listed || '(none)'}. A workspace admin adds one with create_network.`);
  }
  return hit;
}

function networkOut(n: Row) {
  return {
    id: n.id, kind: n.kind, name: n.name, charLimit: n.charLimit ?? null,
    sizePresets: ((n.sizePresets ?? []) as Row[]).map((p) => ({ label: p.label, width: p.width, height: p.height })),
    archived: !!n.archived,
  };
}

/** Accounts of these brands that match by id or handle (with or without @, any case), archived ones included. */
function findAccounts(brands: Row[], ref: string): Array<{ brand: Row; account: Row }> {
  const wanted = ref.trim();
  const key = (h: string) => h.trim().replace(/^@/, '').toLowerCase();
  const hits: Array<{ brand: Row; account: Row }> = [];
  for (const b of brands) {
    for (const a of (b.accounts ?? []) as Row[]) {
      if (a.id === wanted) return [{ brand: b, account: a }];
      if (key(String(a.handle ?? '')) === key(wanted)) hits.push({ brand: b, account: a });
    }
  }
  return hits;
}

/** The one account a call names, or an error that says how to name it. */
async function accountOf(client: OrdiClient, args: { account: string; brand?: string }): Promise<{ brand: Row; account: Row }> {
  const all = (await client.get<{ data: Row[] }>('/content/brands')).data;
  const scoped = args.brand ? [pickBrand(all, args.brand)] : all;
  const hits = findAccounts(scoped, args.account);
  if (hits.length > 1) throw new Error(`More than one account is "${args.account}": ${hits.map((h) => `${h.account.handle} (${h.account.network?.name ?? '?'}) of ${brandLabel(h.brand)}, id ${h.account.id}`).join('; ')}. Pass brand, or the account id.`);
  if (!hits.length) {
    const listed = scoped.flatMap((b) => ((b.accounts ?? []) as Row[]).map((a) => `${a.handle} (${a.network?.name ?? '?'}) of ${b.name}`));
    throw new Error(`No account "${args.account}"${args.brand ? ` on ${scoped[0]!.name}` : ''} that this token can see. Accounts: ${listed.join(', ') || '(none)'}.`);
  }
  return hits[0]!;
}

/** What a rubric list answers: each rubric, and how the live targets add up. */
function rubricsOut(brand: Row) {
  const rubrics = ((brand.rubrics ?? []) as Row[]).map((r) => ({ id: r.id, name: r.name, targetShare: r.targetShare ?? null, color: r.color, archived: !!r.archived }));
  const live = rubrics.filter((r) => !r.archived);
  const sum = live.reduce((n, r) => n + (Number(r.targetShare) || 0), 0);
  return {
    rubrics, rubricTargetSum: sum,
    ...(live.length && sum !== 100 ? { warning: `The active rubrics' targets add up to ${sum}%, not 100%: the rubric balance measures each against its target, so adjust them with set_rubrics.` } : {}),
  };
}

const accountInput = z.object({
  network: z.string().describe('The network by name or kind (x, linkedin, instagram, telegram...), from list_networks'),
  handle: z.string().min(1).describe('The handle or page name as people know it: @ordi_one, "Solovei"'),
  profileUrl: z.string().url().optional().describe('The account\'s public profile link (http or https)'),
  kind: z.enum(CONTENT_ACCOUNT_KINDS).optional().describe('page (a brand or company page, the default) or personal (a person\'s own account)'),
}).strict();

const rubricInput = z.object({
  name: z.string().min(1).describe('The rubric\'s name; matches an existing one by name (any case) or id'),
  rename: z.string().min(1).optional().describe('A new name for an existing rubric'),
  targetShare: z.number().int().min(0).max(100).nullable().optional().describe('The share of the brand\'s publications this rubric aims for, in percent; null clears it'),
  color: colorArg.optional().describe('e.g. #1f6feb; the brand\'s colour when a new rubric leaves it out'),
  archived: z.boolean().optional().describe('true takes the rubric out of use (publications keep it; new ones cannot pick it); false brings it back'),
}).strict();

export function registerContentBrandTools(server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy } = {}) {
  const { confirm } = opts;

  server.tool('create_brand', 'Create a content brand in a project, with its card, and optionally its accounts and rubrics, in one call. '
    + 'The card is the rulebook every writer follows: language, positioning, audience, tone, banned topics, words and symbols, what never to mention, number rules and facts with their sources. '
    + 'Rubrics are the brand\'s content themes with the share of publications each aims for (targets that add up to 100). Accounts are where its publications go out, one per network handle; list_networks gives the valid networks. '
    + 'Needs member rank on the project. Never mark a fact confirmed unless a person confirmed it or its source shows it. Returns the brand as get_brand does.', {
    project: z.string().describe('The project the brand belongs to: its key (e.g. SOL), name or id. The project decides who sees the brand.'),
    name: z.string().min(1).max(120).describe('Unique within the project'),
    color: colorArg.optional().describe('The brand\'s colour in the calendar, e.g. #1f6feb'),
    language: z.string().min(2).optional().describe('The language posts are written in, e.g. uk or en (uk when left out)'),
    positioning: z.string().optional().describe('One sentence: what the brand is and for whom'),
    audience: z.string().optional(),
    tone: z.string().optional(),
    numberRules: z.string().optional().describe('Which numbers may be published, how to round them, which never'),
    bannedTopics: z.array(z.string().min(1)).optional(),
    bannedWords: z.array(z.string().min(1)).optional(),
    bannedSymbols: z.array(z.string().min(1)).optional().describe('Characters a text must not contain, e.g. the em dash (U+2014)'),
    neverMention: z.array(z.string().min(1)).optional().describe('Names or things never to mention'),
    facts: z.array(factInput).optional(),
    accounts: z.array(accountInput).optional().describe('Accounts to add to it right away'),
    rubrics: z.array(rubricInput.omit({ rename: true, archived: true })).optional().describe('Rubrics to add to it right away, with their target shares'),
  }, (args) => wrap(async () => {
    // Everything that can be checked is, before the brand exists: a wrong
    // project or network leaves nothing half made.
    const project = await resolveProject(client, args.project);
    const nets = args.accounts?.length ? await networks(client) : [];
    const accounts = (args.accounts ?? []).map((a) => ({ ...a, networkId: String(pickNetwork(nets, a.network).id) }));
    const { project: _p, accounts: _a, rubrics, ...card } = args;
    // One write: the brand is there with all of its accounts and rubrics, or not at all.
    const brand = await client.post<Row>('/content/brands', {
      ...card, projectId: project.id,
      ...(accounts.length ? {
        accounts: accounts.map((a) => ({ networkId: a.networkId, handle: a.handle, ...(a.profileUrl ? { url: a.profileUrl } : {}), ...(a.kind ? { kind: a.kind } : {}) })),
      } : {}),
      ...(rubrics?.length ? { rubrics } : {}),
    });
    const { warning } = rubricsOut(brand);
    return {
      action: 'created' as const, ...brandOut(brand),
      ...(warning ? { warning } : {}),
    };
  }, VERSIONED));

  server.tool('update_brand', 'Change a brand: its name, colour or card (language, positioning, audience, tone, bans, never-mention, number rules, facts), or move it to another project. '
    + 'Read the card with get_brand first and change only what you were asked to. Texts given here replace the current ones; lists and facts change by add and remove, applied to the card as it is now, so nothing someone else added is lost. '
    + 'Accounts are changed with add_brand_account and update_brand_account, rubrics with set_rubrics. Needs member rank on the brand\'s project; moving it needs admin on both projects. '
    + 'Never mark a fact confirmed unless a person confirmed it or its source shows it.', {
    brand: z.string().describe('The brand\'s name (any case) or id'),
    name: z.string().min(1).optional(),
    color: colorArg.optional(),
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
    project: z.string().optional().describe('Move the brand to this project: key, name or id'),
  }, (args) => wrap(async () => {
    const current = await resolveBrand(client, args.brand);
    if (!current.card) throw new Error('This token reaches the brand as a guest of its project and cannot change it.');
    const patch = brandPatch(current as { name: string; color: string; card: BrandCard }, args);
    if (args.project !== undefined) {
      const target = await resolveProject(client, args.project);
      if (target.id !== current.project?.id) patch.projectId = target.id;
    }
    if (!Object.keys(patch).length) throw new Error('Nothing to change: name at least one field.');
    const updated = await client.patch<Row>(apiPath`/content/brands/${current.id}`, { ...patch, version: current.version });
    return { action: 'updated' as const, ...brandOut(updated) };
  }, VERSIONED));

  server.tool('delete_brand', 'Delete a content brand. Its publications, ideas and media library go with it: none of them is listed or published any more, and the CRM touches its publications planned are cancelled. '
    + 'Needs admin rank on the brand\'s project. Only when you were asked to delete this brand; to stop using an account or a rubric, archive it instead (update_brand_account, set_rubrics). '
    + 'From a run that asks before irreversible actions, the call waits for a person to approve it.', {
    brand: z.string().describe('The brand\'s name (any case) or id'),
  }, ({ brand }) => wrap(async () => {
    const found = await resolveBrand(client, brand);
    // Proposed by the id found here, so the approved call deletes this brand and no other.
    if (confirm) return proposeCall(confirm, { tool: 'delete_brand', arguments: { brand: String(found.id) }, target: String(found.id) });
    await client.del(apiPath`/content/brands/${found.id}`);
    return { action: 'deleted' as const, id: found.id, name: found.name, project: found.project?.key ?? null };
  }));

  server.tool('list_networks', 'List the social networks a brand\'s accounts can be on, each with its character limit per part and its image size presets: the valid values for an account\'s network. '
    + 'A network that is not listed is added by a workspace admin with create_network.', {
    archived: z.boolean().optional().describe('Also list archived networks'),
  }, ({ archived }) => wrap(async () => {
    const all = await networks(client);
    return { url: CONTENT_NETWORKS_PAGE, data: all.filter((n) => archived || !n.archived).map(networkOut) };
  }));

  server.tool('create_network', 'Add a social network to the workspace, so brands can have accounts on it: its kind, name, the character limit of one part, and its image size presets. '
    + 'Networks are workspace settings: this needs the settings.manage permission. Check list_networks first; most networks are there already.', {
    kind: z.enum(CONTENT_NETWORK_KINDS).describe('x, linkedin, instagram, telegram, threads, facebook, youtube, tiktok, or other for anything else'),
    name: z.string().min(1).max(120).describe('As people call it, e.g. Bluesky'),
    charLimit: z.number().int().min(1).max(100000).nullable().optional().describe('Characters in one post or one part of a thread; null or left out: no limit'),
    sizePresets: z.array(z.object({ label: z.string().min(1), width: z.number().int().min(1), height: z.number().int().min(1) }).strict()).optional()
      .describe('Image sizes the network uses, e.g. {label: "Header", width: 1500, height: 500}'),
  }, (args) => wrap(async () => {
    const n = await client.post<Row>('/content/networks', args);
    return { action: 'created' as const, url: CONTENT_NETWORKS_PAGE, ...networkOut(n) };
  }));

  server.tool('update_network', 'Change a workspace network: its name, kind, character limit or image size presets, or archive it (its accounts stay; no new ones can be added). Needs the settings.manage permission.', {
    network: z.string().describe('The network by name, kind or id (list_networks)'),
    name: z.string().min(1).max(120).optional(),
    kind: z.enum(CONTENT_NETWORK_KINDS).optional(),
    charLimit: z.number().int().min(1).max(100000).nullable().optional().describe('null: no limit'),
    sizePresets: z.array(z.object({ label: z.string().min(1), width: z.number().int().min(1), height: z.number().int().min(1) }).strict()).optional()
      .describe('Replaces the presets there'),
    archived: z.boolean().optional(),
  }, ({ network, ...patch }) => wrap(async () => {
    const n = pickNetwork(await networks(client), network, { archived: true });
    if (!Object.keys(patch).length) throw new Error('Nothing to change: name at least one field.');
    const updated = await client.patch<Row>(apiPath`/content/networks/${n.id}`, patch);
    return { action: 'updated' as const, url: CONTENT_NETWORKS_PAGE, ...networkOut(updated) };
  }));

  server.tool('add_brand_account', 'Add a social account to a brand: the network, the handle, its profile link, and whether it is a page or a person\'s own account. Publications go out from one account each. '
    + 'list_networks gives the valid networks. Needs member rank on the brand\'s project.', {
    brand: z.string().describe('The brand\'s name (any case) or id'),
    ...accountInput.shape,
  }, (args) => wrap(async () => {
    const brand = await resolveBrand(client, args.brand);
    const network = pickNetwork(await networks(client), args.network);
    const a = await client.post<Row>(apiPath`/content/brands/${brand.id}/accounts`, {
      networkId: network.id, handle: args.handle, ...(args.profileUrl ? { url: args.profileUrl } : {}), ...(args.kind ? { kind: args.kind } : {}),
    });
    return { action: 'added' as const, brand: { id: brand.id, name: brand.name, url: contentBrandPath(String(brand.id)) }, account: accountOut(a) };
  }));

  server.tool('connect_channel', 'Connect a brand\'s Telegram account to its channel, so ordi publishes to it by itself: every publication approved from then on goes out at its time, exactly as approved, with nobody posting it. '
    + 'Only when a person asked for this and gave you the bot token: they create the bot with @BotFather and make it an administrator of the channel who can post messages. Never ask for the token of another service, and never repeat it back. '
    + 'ordi checks the bot and the channel before it saves, and keeps the token encrypted. Connecting another channel sends the account\'s approved publications back to draft. Telegram only; needs member rank on the brand\'s project.', {
    account: z.string().describe('The account\'s handle (with or without @) or id, from get_brand'),
    brand: z.string().optional().describe('The brand\'s name or id, when the handle is on more than one brand'),
    channel: z.string().min(2).describe('The channel: @name, its t.me link, or the numeric id of a private one (-100...)'),
    botToken: z.string().optional().describe('The bot\'s token from @BotFather. Left out: the one saved for this same channel'),
  }, (args) => wrap(async () => {
    const { brand, account } = await accountOf(client, args);
    const a = await client.put<Row>(apiPath`/content/accounts/${account.id}/channel`, { channel: args.channel, ...(args.botToken ? { token: args.botToken } : {}) });
    return {
      action: 'connected' as const, brand: { id: brand.id, name: brand.name, url: contentBrandPath(String(brand.id)) }, account: accountOut(a),
      note: 'ordi publishes to this channel by itself from now on. What was approved before the account was connected to it waits for publish_content_now: get_content says for each publication what happens to it.',
    };
  }));

  server.tool('disconnect_channel', 'Disconnect a brand\'s account from its channel and forget the bot token: ordi stops publishing to it, and its approved publications wait to be published by hand. Only when a person asked for it. Needs member rank on the brand\'s project.', {
    account: z.string().describe('The account\'s handle (with or without @) or id, from get_brand'),
    brand: z.string().optional().describe('The brand\'s name or id, when the handle is on more than one brand'),
  }, (args) => wrap(async () => {
    const { brand, account } = await accountOf(client, args);
    const a = await client.del<Row>(apiPath`/content/accounts/${account.id}/channel`);
    return { action: 'disconnected' as const, brand: { id: brand.id, name: brand.name, url: contentBrandPath(String(brand.id)) }, account: accountOut(a) };
  }));

  server.tool('update_brand_account', 'Change one of a brand\'s accounts: its network, handle, profile link or kind, or archive it to stop using it (it stays on the publications that used it; no new ones can pick it), and archived: false brings it back. Accounts are never deleted. '
    + 'Changing the handle or network of an account changes where its publications go out: an approved publication of it goes back to draft and needs a person\'s approval again. Needs member rank on the brand\'s project.', {
    account: z.string().describe('The account\'s handle (with or without @) or id, from get_brand'),
    brand: z.string().optional().describe('The brand\'s name or id, when the handle is on more than one brand'),
    network: z.string().optional().describe('Move it to another network: name, kind or id'),
    handle: z.string().min(1).optional(),
    profileUrl: z.string().url().nullable().optional().describe('null clears it'),
    kind: z.enum(CONTENT_ACCOUNT_KINDS).optional(),
    archived: z.boolean().optional(),
  }, (args) => wrap(async () => {
    const { brand, account } = await accountOf(client, args);
    const body: Record<string, unknown> = {};
    if (args.network !== undefined) body.networkId = pickNetwork(await networks(client), args.network).id;
    if (args.handle !== undefined) body.handle = args.handle;
    if (args.profileUrl !== undefined) body.url = args.profileUrl;
    if (args.kind !== undefined) body.kind = args.kind;
    if (args.archived !== undefined) body.archived = args.archived;
    if (!Object.keys(body).length) throw new Error('Nothing to change: name at least one field.');
    const a = await client.patch<Row>(apiPath`/content/accounts/${account.id}`, body);
    return { action: 'updated' as const, brand: { id: brand.id, name: brand.name, url: contentBrandPath(String(brand.id)) }, account: accountOut(a) };
  }));

  server.tool('set_rubrics', 'Add and change a brand\'s rubrics in one call: its content themes, each with the share of the brand\'s publications it aims for. '
    + 'Each entry is matched to an existing rubric by name (any case) or id and changes only what it gives; an entry with a new name adds a rubric. '
    + 'Rubrics you leave out stay as they are. To stop using one, set archived: true (rubrics are never deleted; publications keep theirs). '
    + 'Give target shares that add up to 100 across the active rubrics: the rubric balance measures each against its target. Needs member rank on the brand\'s project. Returns all of the brand\'s rubrics and their target sum.', {
    brand: z.string().describe('The brand\'s name (any case) or id'),
    rubrics: z.array(rubricInput).min(1),
  }, (args) => wrap(async () => {
    const brand = await resolveBrand(client, args.brand);
    if (!brand.card) throw new Error('This token reaches the brand as a guest of its project and cannot change its rubrics.');
    const existing = (brand.rubrics ?? []) as Row[];
    const changes: string[] = [];
    for (const r of args.rubrics) {
      const hit = existing.find((x) => x.id === r.name.trim()) ?? existing.find((x) => same(String(x.name ?? ''), r.name));
      if (!hit) {
        if (r.archived) throw new Error(`${brand.name} has no rubric "${r.name}" to archive. Its rubrics: ${existing.map((x) => x.name).join(', ') || '(none)'}.`);
        await client.post(apiPath`/content/brands/${brand.id}/rubrics`, {
          name: (r.rename ?? r.name).trim(), ...(r.targetShare !== undefined ? { targetShare: r.targetShare } : {}), ...(r.color ? { color: r.color } : {}),
        });
        changes.push(`added ${(r.rename ?? r.name).trim()}`);
        continue;
      }
      const patch: Record<string, unknown> = {};
      if (r.rename !== undefined && r.rename.trim() !== hit.name) patch.name = r.rename.trim();
      if (r.targetShare !== undefined && r.targetShare !== (hit.targetShare ?? null)) patch.targetShare = r.targetShare;
      if (r.color !== undefined && r.color !== hit.color) patch.color = r.color;
      if (r.archived !== undefined && r.archived !== !!hit.archived) patch.archived = r.archived;
      if (!Object.keys(patch).length) continue;
      await client.patch(apiPath`/content/rubrics/${hit.id}`, patch);
      changes.push(`changed ${hit.name}`);
    }
    const after = await client.get<Row>(apiPath`/content/brands/${brand.id}`);
    return {
      brand: { id: after.id, name: after.name, url: contentBrandPath(String(after.id)) },
      changes: changes.length ? changes : ['nothing: every rubric already was as given'],
      ...rubricsOut(after),
    };
  }));
}
