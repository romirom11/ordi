/**
 * The media library over MCP (content plan 2026-11-30-001, U6, R28):
 * upload_asset, list_assets, update_asset, reject_asset_version,
 * delete_asset, attach_asset_to_content (the spec's add_content_media) and
 * detach_asset_from_content. attach_asset_to_content also moves media
 * already attached (position), which is how an agent reorders them.
 *
 * A file goes up the way upload_attachment sends one (attachments.ts), as a
 * loose upload, and a new asset or a new version of one claims it.
 *
 * A publication pins asset versions, in order, and an approval covers them
 * (KD7): attaching, detaching or moving media on an approved publication
 * takes it back to draft. Under the confirm policy such a call waits for a
 * person, as update_content does when it changes an approved publication
 * (MCP_SOMETIMES_APPROVAL_TOOLS); on a draft it runs at once. The handlers
 * decide after reading the publication, and propose by its id.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CONTENT_ASSET_STATUSES, CONTENT_ASSET_TYPES, contentAssetPath } from '@ordi/shared';
import { OrdiApiError, type OrdiClient } from './client';
import { readUploadBytes, uploadLoose } from './attachments';
import { pickBrand } from './content';
import { wrap } from './format';
import { apiPath, raw } from './paths';
import { proposeCall, type ConfirmPolicy } from './proposals';

type Row = Record<string, any>;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A signed path made absolute, so an agent can download the file. */
function absolute(client: OrdiClient, src: unknown): string | null {
  if (typeof src !== 'string' || !src) return null;
  return src.startsWith('/') ? `${client.publicUrl}${src}` : src;
}

/** Network ids for names, kinds or ids, against the workspace's networks. */
async function resolveNetworks(client: OrdiClient, refs: string[]): Promise<string[]> {
  if (!refs.length) return [];
  const nets = (await client.get<{ data: Row[] }>('/content/networks')).data;
  return refs.map((ref) => {
    const hit = nets.find((n) => n.id === ref.trim()) ?? nets.find((n) => same(String(n.kind ?? ''), ref) || same(String(n.name ?? ''), ref));
    if (!hit) throw new Error(`No network "${ref}". Networks: ${nets.map((n) => `${n.name} (${n.kind})`).join(', ') || '(none)'}.`);
    return String(hit.id);
  });
}

/**
 * One asset as an agent reads it: ids and what the file is, never a link to
 * it (its url is the asset's page in the library, which opens only for a
 * person who can see the brand). A signed link an agent holds can end up in a later command and so in
 * the run log, which a guest of the project reads; the library is not a
 * guest's. The file of a pinned version opens from get_content, on a
 * publication the caller can see.
 */
export function assetOut(a: Row) {
  const latest = a.latest as Row | null;
  return {
    id: a.id, url: contentAssetPath(String(a.id)), version: a.version, title: a.title, type: a.type, status: a.status,
    brand: a.brand?.name ?? null,
    networks: ((a.networks ?? []) as Row[]).map((n) => n.name),
    size: a.width && a.height ? `${a.width}×${a.height}` : null,
    ...(a.sizePreset ? { sizePreset: a.sizePreset } : {}),
    tags: a.tags ?? [],
    usedAt: a.usedAt ?? null,
    ...(a.description ? { description: a.description } : {}),
    versionCount: a.versionCount ?? 0,
    latest: latest
      ? {
        assetVersionId: latest.id, versionNo: latest.versionNo, comment: latest.comment ?? null,
        ...(latest.rejectedReason ? { rejected: latest.rejectedReason } : {}),
        filename: latest.file?.filename, mime: latest.file?.mime,
      }
      : null,
  };
}

/**
 * A publication's media as an agent reads them, in order. With `client`, each
 * with the file to download: get_content alone hands those out, for media
 * pinned on a publication the caller can see.
 */
export function mediaOut(client: OrdiClient | null, assets: Row[] | undefined) {
  return ((assets ?? []) as Row[]).map((m, i) => ({
    position: i + 1, assetVersionId: m.assetVersionId, assetId: m.assetId, title: m.title, type: m.type, versionNo: m.versionNo,
    filename: m.file?.filename, mime: m.file?.mime, ...(client ? { fileUrl: absolute(client, m.file?.src) } : {}),
    ...(m.latestVersionNo && m.latestVersionNo > m.versionNo ? { newerVersion: m.latestVersionNo } : {}),
    ...(m.rejectedReason ? { rejected: m.rejectedReason } : {}),
  }));
}

/** Whether a media change on this publication withdraws a person's approval, and so waits under the confirm policy. */
export function mediaChangeNeedsApproval(current: Row): boolean {
  return current.status === 'approved' || (current.status === 'paused' && current.pausedFrom === 'approved');
}

const REREAD = 'Read it again with get_content and apply your change to what it is now.';

function mediaRefusal(e: unknown): never {
  if (e instanceof OrdiApiError && e.code === 'version_conflict') {
    const current = (e.details as { version?: unknown } | undefined)?.version;
    throw new Error(`[conflict] The publication changed after you read it.${typeof current === 'number' ? ` Its version is ${current} now.` : ''} ${REREAD}`);
  }
  throw e;
}

/** The answer to a media change: the publication's media now (no links: get_content has them), and what to look at. */
function mediaReceipt(item: Row, wasApproved: boolean) {
  const warnings = ((item.mediaWarnings ?? []) as Row[]).map((w) => String(w.message));
  return {
    id: item.id, version: item.version, status: item.status,
    media: mediaOut(null, item.assets),
    ...(wasApproved && item.approvalWithdrawn ? { approval: 'withdrawn: it is a draft again and needs a person\'s approval' } : {}),
    warnings,
  };
}

/** The id of an asset's newest version, as the library has it now. */
async function newestVersionOf(client: OrdiClient, assetId: string): Promise<string> {
  const asset = await client.get<Row>(apiPath`/content/assets/${assetId}`);
  const latest = asset.latest as Row | null;
  if (!latest?.id) throw new Error(`"${asset.title ?? assetId}" has no file yet: upload one with upload_asset first.`);
  return String(latest.id);
}

export function registerContentMediaTools(server: McpServer, client: OrdiClient, opts: { confirm?: ConfirmPolicy } = {}) {
  const { confirm } = opts;

  server.tool('upload_asset', 'Put a file into a brand\'s media library: a cover, banner, card, screenshot or video. '
    + 'Without asset it creates a new asset (brand and title needed); with asset it uploads a new version of that asset, and publications that pinned an older version keep it until someone attaches the new one. '
    + 'Send the file as base64 data or a public url. Returns the asset with its newest version\'s assetVersionId; attach it to a publication with attach_asset_to_content.', {
    filename: z.string().min(1).describe('The file name with its extension, e.g. cover.png'),
    data: z.string().min(1).optional().describe('The file as base64 (a data: prefix is fine). One of data or url.'),
    url: z.string().url().optional().describe('A public URL to fetch the file from, instead of data'),
    mimeType: z.string().optional().describe('e.g. image/png; read from the file name when left out'),
    asset: z.string().optional().describe('The asset to add a version to, by id (list_assets). Leave out to create a new asset.'),
    comment: z.string().max(2000).optional().describe('What this version is or changes, e.g. "brighter, logo moved left"'),
    brand: z.string().optional().describe('New asset: the brand\'s name or id'),
    title: z.string().max(200).optional().describe('New asset: its title; the file name when left out'),
    type: z.enum(CONTENT_ASSET_TYPES).optional().describe('New asset: cover, banner, card, screenshot, video or other (the default)'),
    networks: z.array(z.string()).optional().describe('New asset: the networks it is made for, by kind or name (x, linkedin)'),
    sizePreset: z.string().optional().describe('New asset: the label of one of those networks\' size presets, e.g. Header'),
    tags: z.array(z.string()).optional(),
    status: z.enum(CONTENT_ASSET_STATUSES).optional().describe('New asset: draft (the default), approved, in_use or archived'),
    usedAt: z.string().optional().describe('New asset: where it is used now, e.g. "X @romirom11 banner"'),
    description: z.string().optional(),
  }, (args) => wrap(async () => {
    const newFields = (['brand', 'title', 'type', 'networks', 'sizePreset', 'tags', 'status', 'usedAt', 'description'] as const).filter((f) => args[f] !== undefined);
    if (args.asset && newFields.length) {
      throw new Error(`A new version takes only the file and a comment; ${newFields.join(', ')} describe a new asset. Leave asset out to create one.`);
    }
    if (!args.asset && !args.brand) throw new Error('Name the brand for a new asset, or the asset to add a version to.');
    const { bytes, mime } = await readUploadBytes(args);
    // Checked before the upload, so a wrong name leaves no stray file.
    let body: Record<string, unknown> | null = null;
    if (!args.asset) {
      const brand = pickBrand((await client.get<{ data: Row[] }>('/content/brands')).data, args.brand!);
      body = {
        brandId: brand.id, title: args.title?.trim() || args.filename.replace(/\.[^.]+$/, ''),
        ...(args.type ? { type: args.type } : {}),
        ...(args.networks ? { networks: await resolveNetworks(client, args.networks) } : {}),
        ...(args.sizePreset ? { sizePreset: args.sizePreset } : {}),
        ...(args.tags ? { tags: args.tags } : {}),
        ...(args.status ? { status: args.status } : {}),
        ...(args.usedAt ? { usedAt: args.usedAt } : {}),
        ...(args.description ? { description: args.description } : {}),
      };
    }
    const uploaded = await uploadLoose(client, args.filename, bytes, mime);
    const asset = body
      ? await client.post<Row>('/content/assets', { ...body, attachmentId: uploaded.id, ...(args.comment ? { comment: args.comment } : {}) })
      : await client.post<Row>(apiPath`/content/assets/${args.asset!.trim()}/versions`, { attachmentId: uploaded.id, ...(args.comment ? { comment: args.comment } : {}) });
    return { action: body ? 'created' as const : 'version_added' as const, ...assetOut(asset) };
  }, { keep: ['version'] }));

  server.tool('list_assets', 'List a brand\'s media library: covers, banners, cards, screenshots and video, each with its status, networks, size, tags, where it is used, and its newest version (its assetVersionId, file name and type). '
    + 'It gives no link to a file: once media are attached, get_content gives the publication\'s files. Filter by brand, type, network, status, tags and words in the title, description or "used at". A guest of a project sees no library.', {
    brand: z.string().optional().describe('Brand name or id'),
    type: z.array(z.enum(CONTENT_ASSET_TYPES)).optional(),
    network: z.string().optional().describe('Network kind or name: x, linkedin, ...'),
    status: z.array(z.enum(CONTENT_ASSET_STATUSES)).optional().describe('draft, approved, in_use, archived'),
    tags: z.array(z.string()).optional().describe('Only assets carrying every one of these tags'),
    text: z.string().optional().describe('Words in the title, description or "used at"'),
    limit: z.number().int().min(1).max(200).optional().describe('Most rows to return; default 50'),
  }, (args) => wrap(async () => {
    const q = new URLSearchParams();
    if (args.brand) q.set('brandId', String(pickBrand((await client.get<{ data: Row[] }>('/content/brands')).data, args.brand).id));
    if (args.network) q.set('networkId', (await resolveNetworks(client, [args.network]))[0]!);
    if (args.type?.length) q.set('type', args.type.join(','));
    if (args.status?.length) q.set('status', args.status.join(','));
    if (args.tags?.length) q.set('tags', args.tags.join(','));
    if (args.text) q.set('q', args.text);
    const limit = args.limit ?? 50;
    q.set('limit', String(limit + 1));
    const res = await client.get<{ data: Row[] }>(apiPath`/content/assets${raw(`?${q}`)}`);
    return {
      data: res.data.slice(0, limit).map((a) => assetOut(a)),
      ...(res.data.length > limit ? { more: `More than ${limit} match: narrow the filters or raise limit.` } : {}),
    };
  }, { keep: ['version'] }));

  server.tool('update_asset', 'Change an asset of the media library: its title, type, networks, size preset, tags, status (draft, approved, in_use, archived), where it is used, or its description. Its files stay as they are; a new file is a new version with upload_asset. '
    + 'Send the version list_assets or upload_asset gave: an asset changed meanwhile is refused.', {
    id: z.string().describe('The asset\'s id (list_assets)'),
    version: z.number().int().describe('The version list_assets or upload_asset gave'),
    title: z.string().min(1).max(200).optional(),
    type: z.enum(CONTENT_ASSET_TYPES).optional(),
    networks: z.array(z.string()).optional().describe('The networks it is made for, by kind or name; replaces the list'),
    sizePreset: z.string().nullable().optional(),
    tags: z.array(z.string()).optional().describe('Replaces the tags'),
    status: z.enum(CONTENT_ASSET_STATUSES).optional(),
    usedAt: z.string().nullable().optional().describe('Where it is used now, e.g. "X @romirom11 banner"; null clears it'),
    description: z.string().optional(),
  }, ({ id, version, networks, ...fields }) => wrap(async () => {
    const body: Record<string, unknown> = { ...fields };
    if (networks !== undefined) body.networks = await resolveNetworks(client, networks);
    if (!Object.keys(body).length) throw new Error('Nothing to change: name at least one field.');
    try {
      return { action: 'updated' as const, ...assetOut(await client.patch<Row>(apiPath`/content/assets/${id.trim()}`, { ...body, version })) };
    } catch (e) {
      if (e instanceof OrdiApiError && e.code === 'version_conflict') throw new Error('[conflict] The asset changed after you read it. Read it again with list_assets and apply your change to what it is now.');
      throw e;
    }
  }, { keep: ['version'] }));

  server.tool('reject_asset_version', 'Mark one version of an asset as not to be used, with the reason: a wrong crop, an old logo. It stays in the library and on any publication that has it, which then shows a warning; attach a better version in its place. Takes the assetVersionId from list_assets or get_content.', {
    assetVersionId: z.string().describe('The version\'s assetVersionId'),
    reason: z.string().min(1).max(2000).describe('Why it is not to be used'),
  }, ({ assetVersionId, reason }) => wrap(async () => (
    { action: 'rejected' as const, ...assetOut(await client.post<Row>(apiPath`/content/asset-versions/${assetVersionId.trim()}/reject`, { reason })) }
  ), { keep: ['version'] }));

  server.tool('delete_asset', 'Delete an asset from the media library. Only when you were asked to; to stop using one, set its status to archived with update_asset. '
    + 'Needs admin rank on the brand\'s project, or being the one who added it. Publications that pinned one of its versions keep it. Send the version list_assets gave. From a run that asks before irreversible actions, the call waits for a person to approve it.', {
    id: z.string().describe('The asset\'s id (list_assets)'),
    version: z.number().int().optional().describe('The version list_assets gave: refused if it changed since'),
  }, ({ id, version }) => wrap(async () => {
    await client.del(apiPath`/content/assets/${id.trim()}${raw(version !== undefined ? `?version=${version}` : '')}`);
    return { action: 'deleted' as const, id };
  }));

  server.tool('attach_asset_to_content', 'Attach media from the library to a publication: an asset (its newest version as of this call) or one version of it, pinned, so a newer version later changes nothing until someone attaches it. '
    + 'position puts it in that place among the publication\'s media (1 is first; the end when left out); an asset already attached moves there. With replaces, it takes the place of that attached version: the way to swap in a newer version. '
    + 'Send the version from get_content. The asset must be the publication\'s brand\'s. Attaching a draft asset or a rejected version is allowed and comes back with a warning. '
    + 'Changing the media of an approved publication takes it back to draft, to be approved again by a person, so such a call may wait for a person\'s approval.', {
    id: z.string().describe('The publication\'s id'),
    version: z.number().int().describe('The version get_content (or your last write) returned'),
    asset: z.string().optional().describe('The asset\'s id (list_assets): its newest version is attached'),
    assetVersionId: z.string().optional().describe('One version of an asset instead, by its assetVersionId'),
    position: z.number().int().min(1).max(100).optional().describe('1 is first'),
    replaces: z.string().optional().describe('The assetVersionId of attached media this replaces, in its place'),
  }, (input) => wrap(async () => {
    if (!input.asset === !input.assetVersionId) throw new Error('Name either asset or assetVersionId.');
    const current = await client.get<Row>(apiPath`/content/items/${input.id}`);
    if (current.version !== input.version) {
      throw new Error(`[conflict] The publication changed after you read it (version ${input.version}; it is ${current.version} now). ${REREAD}`);
    }
    // An asset becomes its newest version here, once: a proposal then pins
    // the version this call saw, not one uploaded while it waits.
    const assetVersionId = input.assetVersionId?.trim() || await newestVersionOf(client, input.asset!.trim());
    const { asset: _asset, ...rest } = input;
    const call = { ...rest, assetVersionId };
    const wasApproved = mediaChangeNeedsApproval(current);
    if (confirm && wasApproved) return proposeCall(confirm, { tool: 'attach_asset_to_content', arguments: call as Record<string, unknown>, target: input.id });
    try {
      const item = await client.post<Row>(apiPath`/content/items/${input.id}/assets`, {
        version: input.version, assetVersionId,
        ...(input.position ? { position: input.position - 1 } : {}),
        ...(input.replaces ? { replaces: input.replaces.trim() } : {}),
      });
      return mediaReceipt(item, wasApproved);
    } catch (e) {
      return mediaRefusal(e);
    }
  }, { keep: ['version'] }));

  server.tool('detach_asset_from_content', 'Take media off a publication, by its assetVersionId from get_content; the asset stays in the library. Send the version from get_content. '
    + 'Changing the media of an approved publication takes it back to draft, to be approved again by a person, so such a call may wait for a person\'s approval.', {
    id: z.string().describe('The publication\'s id'),
    version: z.number().int().describe('The version get_content (or your last write) returned'),
    assetVersionId: z.string().describe('The attached media\'s assetVersionId, as get_content lists it'),
  }, (input) => wrap(async () => {
    const current = await client.get<Row>(apiPath`/content/items/${input.id}`);
    if (current.version !== input.version) {
      throw new Error(`[conflict] The publication changed after you read it (version ${input.version}; it is ${current.version} now). ${REREAD}`);
    }
    const wasApproved = mediaChangeNeedsApproval(current);
    if (confirm && wasApproved) return proposeCall(confirm, { tool: 'detach_asset_from_content', arguments: input as Record<string, unknown>, target: input.id });
    try {
      const item = await client.del<Row>(apiPath`/content/items/${input.id}/assets/${input.assetVersionId.trim()}${raw(`?version=${input.version}`)}`);
      return mediaReceipt(item, wasApproved);
    } catch (e) {
      return mediaRefusal(e);
    }
  }, { keep: ['version'] }));
}
