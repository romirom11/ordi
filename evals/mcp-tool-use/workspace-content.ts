/**
 * The content plan in the fake workspace (plan 2026-11-30-001, U4): brands
 * with their accounts and rubrics, and publications, played the way
 * apps/api/src/domains/content answers them – the same keys (ContentItemView,
 * BrandView; workspace.test.ts holds them to the API's types), the same text
 * checks (`checkContentText` from @ordi/shared), statuses, submit
 * preconditions, approval snapshot and hash, and the upsert's fingerprint.
 * The media library (U6) is read-only here: a publication's pinned media on
 * its card and in its snapshot, and the library's list and assets.
 * Setting a brand up (KD8, revised 2026-12-01) is served too: networks,
 * creating and editing a brand, its accounts and rubrics, as service.ts does;
 * and approving and returning a publication (KD6, revised), as items.ts does
 * for any reviewer on the project, a token included; and a publication's
 * comments, read and written; and the links a client approves by (review-links.ts).
 *
 * The workspace starts with no content; a case adds it with `seedContent`.
 * Everything here is invented.
 */
import { createHash } from 'node:crypto';
import { OrdiApiError } from '@ordi/mcp/client';
import {
  canonicalJson, canMoveContentItem, checkContentText, CONTENT_ITEM_TYPES_WITH_TARGET, CONTENT_UPSERT_FIELDS,
  contentItemActionSchema, contentItemDuplicateSchema, contentItemInputSchema, contentItemListQuerySchema,
  contentItemPatchSchema, contentItemPublishedSchema, contentPublishNowSchema, contentReviewLinkInputSchema, contentItemUpsertSchema, contentAssetListQuerySchema, type ContentItemStatus,
  contentAccountInputSchema, contentAccountPatchSchema, contentBrandInputSchema, contentBrandPatchSchema, contentItemApproveSchema,
  contentCommentInputSchema, contentItemBulkApproveSchema, contentItemReturnSchema, contentRubricInputSchema, contentRubricPatchSchema, contentWritingInputSchema, docToText,
  buildContentWritingRules, buildContentWritingTask, type ContentWritingBrand, type ContentWritingNetwork,
} from '@ordi/shared';

type Row = Record<string, any>;

/** What the content routes need of the workspace around them. */
export interface ContentContext {
  state: ContentState & { me: string; users: Row[]; projects: Row[] };
  /** The workspace's clock, at the moment of a write. */
  now(): string;
  nextId(): string;
  /** Whether the signed-in person can open the project. */
  visible(projectId: string): boolean;
  created(body: unknown): unknown;
}

export interface ContentState {
  /** content_brands rows; the card's lists as arrays. */
  contentBrands: Row[];
  /** content_networks rows. */
  contentNetworks: Row[];
  /** content_accounts rows; `channel` is the content_channels row of one ordi publishes to. */
  contentAccounts: Row[];
  /** content_rubrics rows. */
  contentRubrics: Row[];
  /**
   * content_items rows, with what the API keeps in other tables beside them:
   * `parts` (the text, a string per part), `textBy` (the newest version's
   * author), `approval` (the newest approval: snapshot, hash, approver) and
   * `assets` (content_item_assets: the pinned asset version ids, in order).
   */
  contentItems: Row[];
  /**
   * content_assets rows, each with `versions`: its content_asset_versions
   * rows, oldest first, each with `file` (the attachment it claims).
   */
  contentAssets: Row[];
  /** content_item_comments rows. */
  contentComments: Row[];
  /** content_review_links rows, each with the ids of its publications (`itemIds`) and its address. */
  contentReviewLinks: Row[];
}

export const emptyContent = (): ContentState => ({
  contentBrands: [], contentNetworks: [], contentAccounts: [], contentRubrics: [], contentItems: [], contentComments: [], contentAssets: [], contentReviewLinks: [],
});

const notFound = (what: string) => new OrdiApiError(404, 'not_found', `${what} not found`);
const domainRule = (message: string, details?: unknown) => new OrdiApiError(422, 'domain_rule', message, details);
const conflict = (message: string, details?: unknown) => new OrdiApiError(409, 'version_conflict', message, details);
const forbidden = (message: string) => new OrdiApiError(403, 'forbidden', message);

function parse<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { flatten(): unknown } } }, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) throw new OrdiApiError(400, 'validation_error', 'Validation failed', r.error.flatten());
  return r.data;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const iso = (v: string | null | undefined) => (v ? new Date(v).toISOString() : null);

/** The fields an upsert writes, as a row has them: what its fingerprint hashes (items.ts upsertStateOf). */
function upsertState(i: Row): Row {
  return {
    accountId: i.accountId, type: i.type, publishAt: iso(i.publishAt), timezone: i.timezone, topic: i.topic,
    rubricId: i.rubricId, targetUrl: i.targetUrl, mediaNote: i.mediaNote, sources: [...i.sources], assigneeId: i.assigneeId,
    parts: (i.parts as string[]).map((body) => ({ body })),
  };
}

/** `fingerprintOf` (items.ts): SHA-256 of the canonical JSON, the parts as their bodies. */
export function contentFingerprint(i: Row): string {
  const s = upsertState(i);
  return sha256(canonicalJson({ ...s, parts: (s.parts as Row[]).map((p) => p.body) }));
}

/** `snapshotOf` (items.ts): what a person approves, and its hash. */
export function contentSnapshot(i: Row, account: Row): { snapshot: Row; hash: string } {
  const snapshot = {
    accountId: account.id, accountHandle: account.handle, networkId: account.networkId, type: i.type,
    publishAt: iso(i.publishAt), targetUrl: i.targetUrl, parts: (i.parts as string[]).map((body) => ({ body })), assets: [...(i.assets ?? [])],
  };
  return { snapshot, hash: sha256(canonicalJson(snapshot)) };
}

/** A content_items row in the state's form, with the table's defaults. */
export function contentItemRow(fields: Row): Row {
  return {
    id: '', brandId: '', accountId: '', type: 'post', status: 'draft', pausedFrom: null, publishAt: null, timezone: 'Europe/Kyiv',
    topic: '', mediaNote: null, blocker: null, sources: [], targetUrl: null, publishedUrl: null, publishedAt: null,
    assigneeId: null, rubricId: null, ideaId: null, siblingOf: null, externalKey: null, upsertFingerprint: null, returned: false,
    firstSubmittedAt: null, customFields: {}, createdBy: null, createdAt: '', updatedAt: '', version: 1, deletedAt: null,
    parts: [], textBy: null, approval: null, assets: [],
    ...fields,
  };
}

/** The columns of content_items as `select()` returns them: the row without what other tables hold. */
function itemColumns(i: Row): Row {
  const { parts, textBy, approval, assets, sending, ...row } = i;
  return row;
}

/**
 * A signed file path as `fileSrc` (lib/file-tokens) makes one: the shape the
 * API hands out, with a fixed expiry and a made-up signature.
 */
export const fakeFileSrc = (attachmentId: string): string => `/api/v1/files/${attachmentId}/4102444800.${sha256(`file:${attachmentId}`).slice(0, 32)}`;

const fileView = (f: Row): Row => ({ id: f.id, filename: f.filename, mime: f.mime, size: f.size, src: fakeFileSrc(f.id) });

const SNAPSHOT_FIELDS = ['parts', 'accountId', 'type', 'publishAt', 'targetUrl'] as const;
const RUBRIC_REQUIRED = ['in_review', 'approved', 'published'];
const CHANGED_SINCE_APPROVAL = 'This publication changed since it was approved: the snapshot you published from is not the approved one. Do not publish it; read the publication again, and it goes out only once a person approves it again.';

export class ContentRoutes {
  constructor(private readonly ctx: ContentContext) {}

  private get s() { return this.ctx.state; }

  private brand(id: string): Row {
    const b = this.s.contentBrands.find((x) => x.id === id && !x.deletedAt);
    if (!b || !this.ctx.visible(b.projectId)) throw notFound('Brand');
    return b;
  }

  private visibleBrands(): Row[] {
    return this.s.contentBrands.filter((b) => !b.deletedAt && this.ctx.visible(b.projectId)).sort((a, b) => a.position - b.position);
  }

  private network(id: string): Row {
    return this.s.contentNetworks.find((n) => n.id === id)!;
  }

  private accountView(a: Row): Row {
    const n = this.network(a.networkId);
    return {
      id: a.id, brandId: a.brandId, network: { id: n.id, kind: n.kind, name: n.name, charLimit: n.charLimit },
      handle: a.handle, url: a.url, kind: a.kind, position: a.position, archived: !!a.archived, channel: a.channel ?? null,
    };
  }

  /** `brandViews` (service.ts): Olena is a member of every project she opens, and not a guest. */
  brandView(b: Row): Row {
    const p = this.s.projects.find((x) => x.id === b.projectId)!;
    return {
      id: b.id, project: { id: p.id, key: p.key, name: p.name }, name: b.name, color: b.color, position: b.position, version: b.version,
      accounts: this.s.contentAccounts.filter((a) => a.brandId === b.id).sort((x, y) => x.position - y.position).map((a) => this.accountView(a)),
      rubrics: this.s.contentRubrics.filter((r) => r.brandId === b.id).sort((x, y) => x.position - y.position)
        .map((r) => ({ id: r.id, brandId: r.brandId, name: r.name, targetShare: r.targetShare, color: r.color, position: r.position, archived: !!r.archived })),
      card: {
        language: b.language, positioning: b.positioning, audience: b.audience, tone: b.tone,
        bannedTopics: [...b.bannedTopics], bannedWords: [...b.bannedWords], bannedSymbols: [...b.bannedSymbols], neverMention: [...b.neverMention],
        numberRules: b.numberRules, facts: [...b.facts],
      },
      access: { edit: true, admin: p.leadId === this.s.me },
      updatedAt: b.updatedAt,
    };
  }

  /** `itemViews` (items.ts), for Olena: a member of the project, never a guest. */
  itemView(i: Row, card: boolean): Row {
    const b = this.brand(i.brandId);
    const a = this.s.contentAccounts.find((x) => x.id === i.accountId)!;
    const n = this.network(a.networkId);
    const r = i.rubricId ? this.s.contentRubrics.find((x) => x.id === i.rubricId) : null;
    const person = (id: string) => this.s.users.find((u) => u.id === id);
    const assignee = i.assigneeId ? person(i.assigneeId) : null;
    const p = this.s.projects.find((x) => x.id === b.projectId)!;
    const admin = p.leadId === this.s.me;
    const view: Row = {
      id: i.id,
      brand: { id: b.id, name: b.name, color: b.color, projectId: b.projectId },
      account: { id: a.id, handle: a.handle, archived: !!a.archived, network: { id: n.id, kind: n.kind, name: n.name, charLimit: n.charLimit } },
      type: i.type, status: i.status, pausedFrom: i.pausedFrom, returned: i.returned, publishAt: iso(i.publishAt), timezone: i.timezone,
      topic: i.topic, mediaNote: i.mediaNote, blocker: i.blocker, sources: [...i.sources], targetUrl: i.targetUrl,
      publishedUrl: i.publishedUrl, publishedAt: i.publishedAt,
      assignee: assignee ? { id: assignee.id, name: assignee.name, actorType: assignee.actorType } : null,
      rubric: r ? { id: r.id, name: r.name, color: r.color, archived: !!r.archived } : null,
      ideaId: i.ideaId, siblingOf: i.siblingOf, externalKey: i.externalKey, customFields: { ...i.customFields },
      parts: (i.parts as string[]).map((body) => ({ body })),
      createdBy: i.createdBy, createdAt: i.createdAt, updatedAt: i.updatedAt, version: i.version,
      access: {
        edit: i.status !== 'published', review: i.status === 'in_review' || i.status === 'approved',
        delete: admin || (i.createdBy === this.s.me && (i.status === 'idea' || i.status === 'draft')), admin,
      },
    };
    if (card) {
      const stands = i.status === 'approved' || i.status === 'published' || (i.status === 'paused' && i.pausedFrom === 'approved');
      const ap = stands ? i.approval : null;
      view.snapshot = ap ? ap.snapshot : null;
      view.snapshotHash = ap ? ap.hash : null;
      view.approvedBy = ap ? { id: ap.approverId, name: person(ap.approverId)?.name ?? '', via: null } : null;
      view.approvedAt = ap ? ap.createdAt : null;
      view.assets = this.itemMedia(i);
      // delivery-state.ts, for text alone approved after its account was connected: before its time, or being sent.
      view.delivery = a.channel && i.status !== 'published' ? {
        state: i.sending ? 'sending' : i.status === 'approved' ? 'scheduled' : 'planned', channel: { title: a.channel.title, username: a.channel.username },
        reason: null, problem: null, error: null, sent: 0, steps: 1, nextAttemptAt: null, links: [], canPublishNow: i.status === 'approved' && !i.sending,
      } : null;
      const key = (x: Row) => x.siblingOf ?? x.id;
      const open = new Set(this.visibleBrands().map((x) => x.id));
      view.siblings = this.s.contentItems.filter((x) => !x.deletedAt && x.id !== i.id && key(x) === key(i) && open.has(x.brandId)).map((x) => {
        const v = this.itemView(x, false);
        return {
          id: v.id, brand: v.brand, account: v.account, type: v.type, status: v.status, returned: v.returned, publishAt: v.publishAt,
          publishedUrl: v.publishedUrl, version: v.version, sameText: canonicalJson(v.parts) === canonicalJson(view.parts), access: { edit: v.access.edit },
        };
      });
      view.warnings = checkContentText(view.parts, { name: n.name, charLimit: n.charLimit }, b);
      const author = i.textBy ? person(i.textBy) : null;
      view.textBy = author ? { id: author.id, name: author.name, actorType: author.actorType, you: author.id === this.s.me } : null;
    }
    return view;
  }

  /** `itemMediaViews` (media.ts), for Olena, never a guest: the pinned versions in order, with their files and the library's state. */
  private itemMedia(i: Row): Row[] {
    return (i.assets as string[]).map((versionId, position) => {
      const asset = this.s.contentAssets.find((a) => (a.versions as Row[]).some((v) => v.id === versionId))!;
      const v = (asset.versions as Row[]).find((x) => x.id === versionId)!;
      const latest = (asset.versions as Row[]).at(-1)!;
      return {
        assetVersionId: v.id, position, assetId: asset.id, title: asset.title, type: asset.type, versionNo: v.versionNo, file: fileView(v.file),
        assetStatus: asset.status, latestVersionNo: latest.versionNo, latestVersionId: latest.id, rejectedReason: v.rejectedReason, assetDeleted: !!asset.deletedAt,
      };
    });
  }

  /** `assetViews` (media.ts), for a member of the brand's project. */
  private assetView(a: Row, detail: boolean): Row {
    const b = this.brand(a.brandId);
    const person = (id: string | null) => (id ? { id, name: this.s.users.find((u) => u.id === id)?.name ?? '' } : null);
    const versionView = (v: Row): Row => ({
      id: v.id, versionNo: v.versionNo, comment: v.comment, rejectedReason: v.rejectedReason, rejectedAt: v.rejectedAt,
      rejectedBy: person(v.rejectedBy), createdBy: person(v.createdBy), createdAt: v.createdAt, file: fileView(v.file),
    });
    const versions = [...(a.versions as Row[])].reverse();
    const view: Row = {
      id: a.id, brand: { id: b.id, name: b.name, color: b.color, projectId: b.projectId }, title: a.title, type: a.type,
      networks: (a.networks as string[]).map((id) => this.network(id)).map((n) => ({ id: n.id, name: n.name, kind: n.kind, sizePresets: n.sizePresets })),
      sizePreset: a.sizePreset, width: a.width, height: a.height, tags: [...a.tags], status: a.status, usedAt: a.usedAt, description: a.description,
      createdBy: a.createdBy, createdAt: a.createdAt, updatedAt: a.updatedAt, version: a.version,
      latest: versions[0] ? versionView(versions[0]) : null, versionCount: versions.length,
      access: { edit: true, delete: a.createdBy === this.s.me },
    };
    if (detail) {
      view.versions = versions.map(versionView);
      view.usedIn = this.s.contentItems.filter((i) => !i.deletedAt && (i.assets as string[]).some((id) => versions.some((v) => v.id === id)))
        .map((i) => {
          const v = versions.find((x) => (i.assets as string[]).includes(x.id))!;
          return { itemId: i.id, topic: i.topic, status: i.status, publishAt: iso(i.publishAt), assetVersionId: v.id, versionNo: v.versionNo };
        });
    }
    return view;
  }

  /** `listAssets` (media.ts): the visible brands' live assets, by the filters, newest change first. */
  private listAssets(qs: URLSearchParams): Row[] {
    const q = parse(contentAssetListQuerySchema, Object.fromEntries(qs));
    const brands = new Set(this.visibleBrands().map((b) => b.id).filter((id) => !q.brandId || id === q.brandId));
    const text = q.q?.toLowerCase();
    return this.s.contentAssets
      .filter((a) => brands.has(a.brandId) && !a.deletedAt)
      .filter((a) => !q.type?.length || q.type.includes(a.type))
      .filter((a) => !q.status?.length || q.status.includes(a.status))
      .filter((a) => !q.networkId || (a.networks as string[]).includes(q.networkId))
      .filter((a) => !q.tags?.length || q.tags.every((t) => (a.tags as string[]).includes(t)))
      .filter((a) => !text || [a.title, a.description, a.usedAt ?? ''].some((f: string) => f.toLowerCase().includes(text)))
      .sort((x, y) => y.updatedAt.localeCompare(x.updatedAt) || y.id.localeCompare(x.id))
      .slice(0, q.limit)
      .map((a) => this.assetView(a, false));
  }

  private asset(id: string): Row {
    const a = this.s.contentAssets.find((x) => x.id === id && !x.deletedAt);
    if (!a || !this.visibleBrands().some((b) => b.id === a.brandId)) throw notFound('Asset');
    return a;
  }

  /** `writingBrief` (writing.ts): the rules and the task, built by the API's own functions. */
  private writingBrief(body: unknown): Row {
    const input = parse(contentWritingInputSchema, body);
    const account = this.account(input.accountId);
    const b = this.brand(account.brandId);
    const network = this.network(account.networkId);
    // The fake workspace holds no idea bank.
    if (input.action === 'draft' && input.ideaId) throw notFound('Idea');
    return {
      rules: buildContentWritingRules({ brand: b as ContentWritingBrand, network: network as ContentWritingNetwork }),
      task: buildContentWritingTask({
        action: input.action, brand: { language: b.language }, network: network as ContentWritingNetwork, parts: input.parts, about: input.about ?? null,
      }),
      brand: b.name, network: { name: network.name, charLimit: network.charLimit },
    };
  }

  private item(id: string): Row {
    const i = this.s.contentItems.find((x) => x.id === id && !x.deletedAt);
    if (!i) throw notFound('Publication');
    this.brand(i.brandId);
    return i;
  }

  private account(id: string): Row {
    const a = this.s.contentAccounts.find((x) => x.id === id);
    if (!a) throw notFound('Account');
    return a;
  }

  private checkRubric(brandId: string, rubricId: string): void {
    const r = this.s.contentRubrics.find((x) => x.id === rubricId);
    if (!r || r.brandId !== brandId) throw domainRule('The rubric is not one of this brand\'s', { field: 'rubricId' });
    if (r.archived) throw domainRule(`The rubric "${r.name}" is archived`, { field: 'rubricId' });
  }

  private touch(i: Row): void {
    i.version += 1;
    i.updatedAt = this.ctx.now();
  }

  route(method: string, seg: string[], qs: URLSearchParams, body: any): unknown {
    const [, kind, id, action] = seg;
    if (kind === 'brands' && method === 'GET') {
      if (!id) return { data: this.visibleBrands().map((b) => this.brandView(b)) };
      if (!action) return this.brandView(this.brand(id));
    }
    if (kind === 'assets' && method === 'GET') {
      if (!id) return { data: this.listAssets(qs) };
      if (!action) return this.assetView(this.asset(id), true);
    }
    if (kind === 'writing-brief' && method === 'POST' && !id) return this.writingBrief(body);
    if (kind === 'publish-queue' && method === 'GET' && !id) return this.publishQueue(qs);
    if (kind === 'review-links') {
      if (method === 'GET' && !id) return { data: this.s.contentReviewLinks.filter((l) => !qs.get('brandId') || l.brandId === qs.get('brandId')).map((l) => this.linkView(l)) };
      if (method === 'POST' && !id) return this.ctx.created(this.createLink(body));
      if (method === 'DELETE' && id && !action) return this.revokeLink(id);
      return undefined;
    }
    const setup = this.routeSetup(method, kind, id, action, qs, body);
    if (setup !== undefined) return setup;
    if (kind !== 'items') return undefined;
    if (method === 'GET' && !id) return { data: this.list(qs) };
    if (method === 'POST' && !id) return this.ctx.created(this.create(body));
    if (method === 'POST' && id === 'approve-bulk' && !action) return this.approveBulk(body);
    if (method === 'POST' && id === 'upsert' && !action) {
      const out = this.upsert(body);
      return out.action === 'created' ? this.ctx.created(out) : out;
    }
    if (!id) return undefined;
    if (method === 'GET' && !action) return this.itemView(this.item(id), true);
    if (method === 'GET' && action === 'comments') {
      this.item(id);
      return { data: this.s.contentComments.filter((c) => c.itemId === id && !c.deletedAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt)) };
    }
    if (method === 'POST' && action === 'comments') return this.ctx.created(this.comment(id, body));
    if (method === 'PATCH' && !action) return this.update(id, body);
    if (method === 'POST' && action === 'submit') return this.submit(id, body);
    if (method === 'POST' && action === 'published') return this.published(id, body);
    if (method === 'POST' && action === 'publish-now') return this.publishNow(id, body);
    if (method === 'POST' && action === 'duplicate') return this.ctx.created(this.duplicate(id, body));
    if (method === 'POST' && action === 'approve') return this.approve(id, parse(contentItemApproveSchema, body).version);
    if (method === 'POST' && action === 'return') return this.returnItem(id, body);
    return undefined;
  }

  // ── Setting a brand up (service.ts): networks, brands, accounts, rubrics ──

  private networkView(n: Row): Row {
    return { id: n.id, kind: n.kind, name: n.name, charLimit: n.charLimit, sizePresets: [...(n.sizePresets ?? [])], position: n.position, archived: !!n.archivedAt };
  }

  private liveNetwork(id: string): Row {
    const n = this.s.contentNetworks.find((x) => x.id === id);
    if (!n) throw notFound('Network');
    if (n.archivedAt) throw domainRule(`The network "${n.name}" is archived`);
    return n;
  }

  private nameTaken(projectId: string, name: string, except?: string): boolean {
    return this.s.contentBrands.some((b) => !b.deletedAt && b.projectId === projectId && b.id !== except && b.name.toLowerCase() === name.toLowerCase());
  }

  private addAccount(b: Row, input: { networkId: string; handle: string; url?: string | null; kind: string }): Row {
    const row = {
      id: this.ctx.nextId(), brandId: b.id, networkId: input.networkId, handle: input.handle, url: input.url ?? null, kind: input.kind,
      position: this.s.contentAccounts.filter((a) => a.brandId === b.id).length, archived: false,
    };
    this.s.contentAccounts.push(row);
    return row;
  }

  private addRubric(b: Row, input: { name: string; targetShare?: number | null; color?: string }): Row {
    const row = {
      id: this.ctx.nextId(), brandId: b.id, name: input.name, targetShare: input.targetShare ?? null, color: input.color ?? b.color,
      position: this.s.contentRubrics.filter((r) => r.brandId === b.id).length, archived: false,
    };
    this.s.contentRubrics.push(row);
    return row;
  }

  private routeSetup(method: string, kind: string | undefined, id: string | undefined, action: string | undefined, qs: URLSearchParams, body: any): unknown {
    if (kind === 'networks' && method === 'GET' && !id) {
      return { data: this.s.contentNetworks.filter((n) => qs.get('archived') === '1' || !n.archivedAt).sort((a, b) => a.position - b.position).map((n) => this.networkView(n)) };
    }
    if (kind === 'brands' && method === 'POST' && !id) {
      const input = parse(contentBrandInputSchema, body);
      if (!this.ctx.visible(input.projectId)) throw notFound('Project');
      if (this.nameTaken(input.projectId, input.name)) throw domainRule(`This project already has a brand named "${input.name}"`);
      // All of it or nothing: the networks are checked before anything is written.
      for (const a of input.accounts ?? []) this.liveNetwork(a.networkId);
      const row: Row = {
        id: this.ctx.nextId(), projectId: input.projectId, name: input.name, color: input.color, language: input.language,
        positioning: input.positioning ?? '', audience: input.audience ?? '', tone: input.tone ?? '',
        bannedTopics: input.bannedTopics ?? [], bannedWords: input.bannedWords ?? [], bannedSymbols: input.bannedSymbols ?? [],
        neverMention: input.neverMention ?? [], numberRules: input.numberRules ?? '',
        facts: (input.facts ?? []).map((f) => ({ id: f.id ?? this.ctx.nextId(), text: f.text, sourceUrl: f.sourceUrl ?? null, confirmed: !!f.confirmed })),
        position: this.s.contentBrands.length, version: 1, createdBy: this.s.me, createdAt: this.ctx.now(), updatedAt: this.ctx.now(), deletedAt: null,
      };
      this.s.contentBrands.push(row);
      for (const a of input.accounts ?? []) this.addAccount(row, a);
      for (const r of input.rubrics ?? []) this.addRubric(row, r);
      return this.ctx.created(this.brandView(row));
    }
    if (kind === 'brands' && id && !action && method === 'PATCH') {
      const input = parse(contentBrandPatchSchema, body);
      const b = this.brand(id);
      if (b.version !== input.version) throw conflict('The record was modified by someone else', this.brandView(b));
      const { version: _v, facts, projectId, ...fields } = input;
      if (fields.name !== undefined && this.nameTaken(b.projectId, fields.name, b.id)) throw domainRule(`This project already has a brand named "${fields.name}"`);
      Object.assign(b, Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)));
      if (facts !== undefined) b.facts = facts.map((f) => ({ id: f.id ?? this.ctx.nextId(), text: f.text, sourceUrl: f.sourceUrl ?? null, confirmed: !!f.confirmed }));
      if (projectId !== undefined && projectId !== b.projectId) {
        if (!this.ctx.visible(projectId)) throw notFound('Project');
        b.projectId = projectId;
      }
      b.version += 1;
      b.updatedAt = this.ctx.now();
      return this.brandView(b);
    }
    if (kind === 'brands' && id && !action && method === 'DELETE') {
      const b = this.brand(id);
      const p = this.s.projects.find((x) => x.id === b.projectId)!;
      if (p.leadId !== this.s.me) throw forbidden('Deleting a brand needs admin rank on its project');
      b.deletedAt = this.ctx.now();
      return { ok: true };
    }
    if (kind === 'brands' && id && method === 'POST' && action === 'accounts') {
      const input = parse(contentAccountInputSchema, body);
      const b = this.brand(id);
      this.liveNetwork(input.networkId);
      const row = this.addAccount(b, input);
      return this.ctx.created(this.accountView(row));
    }
    if (kind === 'accounts' && id && method === 'PATCH') {
      const input = parse(contentAccountPatchSchema, body);
      const a = this.account(id);
      this.brand(a.brandId);
      if (input.networkId !== undefined && input.networkId !== a.networkId) a.networkId = this.liveNetwork(input.networkId).id;
      for (const f of ['handle', 'url', 'kind', 'position', 'archived'] as const) if (input[f] !== undefined) a[f] = input[f];
      return this.accountView(a);
    }
    if (kind === 'brands' && id && method === 'POST' && action === 'rubrics') {
      const input = parse(contentRubricInputSchema, body);
      const b = this.brand(id);
      const row = this.addRubric(b, input);
      return this.ctx.created(this.rubricView(row));
    }
    if (kind === 'rubrics' && id && method === 'PATCH') {
      const input = parse(contentRubricPatchSchema, body);
      const r = this.s.contentRubrics.find((x) => x.id === id);
      if (!r) throw notFound('Rubric');
      this.brand(r.brandId);
      for (const f of ['name', 'targetShare', 'color', 'position', 'archived'] as const) if (input[f] !== undefined) r[f] = input[f];
      return this.rubricView(r);
    }
    return undefined;
  }

  private rubricView(r: Row): Row {
    return { id: r.id, brandId: r.brandId, name: r.name, targetShare: r.targetShare, color: r.color, position: r.position, archived: !!r.archived };
  }

  // ── Review (items.ts): any reviewer on the project, a token included (KD6, revised) ──

  /** `approveLoaded`: ready, then the snapshot and its hash, with the caller as the approver. */
  private approveRow(i: Row): void {
    const problems = this.problems(i);
    if (problems.length) throw domainRule(`This publication is not ready for review: ${problems.join('; ')}.`, { problems });
    const account = this.account(i.accountId);
    const { snapshot, hash } = contentSnapshot(i, account);
    i.status = 'approved';
    i.returned = false;
    i.approval = { snapshot, hash, approverId: this.s.me, createdAt: this.ctx.now() };
    this.touch(i);
  }

  private approve(id: string, version: number): Row {
    const i = this.item(id);
    if (i.version !== version) throw conflict('The record was modified by someone else', this.itemView(i, true));
    if (i.status !== 'in_review') throw domainRule(`Only a publication in review is approved; this one is ${i.status}`);
    this.approveRow(i);
    return this.itemView(i, true);
  }

  /** `approveBulk`: each against the version read; one moved meanwhile is changed, never approved. */
  private approveBulk(body: unknown): Row {
    const { items } = parse(contentItemBulkApproveSchema, body);
    const out: Row = { approved: [], changed: [], refused: [] };
    const seen = new Set<string>();
    for (const { id, version } of items) {
      if (seen.has(id)) continue;
      seen.add(id);
      try {
        const i = this.item(id);
        if (i.version !== version) { out.changed.push(id); continue; }
        if (i.status !== 'in_review') { out.refused.push({ id, reason: `It is ${i.status}, not in review` }); continue; }
        this.approveRow(i);
        out.approved.push(id);
      } catch (e) {
        const code = (e as OrdiApiError).code;
        if (code === 'not_found' || code === 'forbidden' || code === 'domain_rule') out.refused.push({ id, reason: (e as Error).message });
        else throw e;
      }
    }
    return out;
  }

  private returnItem(id: string, body: unknown): Row {
    const input = parse(contentItemReturnSchema, body);
    const i = this.item(id);
    if (i.version !== input.version) throw conflict('The record was modified by someone else', this.itemView(i, true));
    if (i.status !== 'in_review' && i.status !== 'approved') throw domainRule(`Only a publication in review or approved is returned; this one is ${i.status}`);
    const text = typeof input.comment === 'string' ? input.comment : docToText(input.comment);
    if (!text.trim()) throw new OrdiApiError(400, 'validation_error', 'Say what to correct: the comment is empty', { field: 'comment' });
    i.status = 'draft';
    i.returned = true;
    this.touch(i);
    // A content_item_comments row: the body as the rich-text document the API stores.
    this.s.contentComments.push({
      id: this.ctx.nextId(), itemId: i.id, authorId: this.s.me, via: null, kind: 'review', reactions: {}, editedAt: null,
      body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      createdAt: this.ctx.now(), updatedAt: this.ctx.now(), deletedAt: null,
    });
    return this.itemView(i, true);
  }

  /** `addComment`: plain text or a rich-text document, never empty. */
  private comment(id: string, body: unknown): Row {
    const input = parse(contentCommentInputSchema, body);
    this.item(id);
    const text = typeof input.body === 'string' ? input.body : docToText(input.body);
    if (!text.trim()) throw new OrdiApiError(400, 'validation_error', 'The comment is empty', { field: 'body' });
    const row = {
      id: this.ctx.nextId(), itemId: id, authorId: this.s.me, via: null, kind: 'comment', reactions: {}, editedAt: null,
      body: typeof input.body === 'string' ? { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } : input.body,
      createdAt: this.ctx.now(), updatedAt: this.ctx.now(), deletedAt: null,
    };
    this.s.contentComments.push(row);
    return { id: row.id };
  }

  /** `listItems`: the filters, dated ones only unless undated=1, by publishAt. */
  private list(qs: URLSearchParams): Row[] {
    const q = parse(contentItemListQuerySchema, Object.fromEntries(qs));
    const brands = this.visibleBrands().map((b) => b.id).filter((id) => !q.brandId || id === q.brandId);
    const network = q.networkId ? new Set(this.s.contentAccounts.filter((a) => a.networkId === q.networkId).map((a) => a.id)) : null;
    return this.s.contentItems
      .filter((i) => !i.deletedAt && brands.includes(i.brandId))
      .filter((i) => !q.accountId || i.accountId === q.accountId)
      .filter((i) => !network || network.has(i.accountId))
      .filter((i) => !q.status?.length || q.status.includes(i.status))
      .filter((i) => !q.type?.length || q.type.includes(i.type))
      .filter((i) => !q.rubricId || i.rubricId === q.rubricId)
      .filter((i) => !q.assigneeId || i.assigneeId === q.assigneeId)
      .filter((i) => {
        if (!i.publishAt) return q.undated === '1';
        const t = Date.parse(i.publishAt);
        return (!q.from || t >= Date.parse(q.from)) && (!q.to || t < Date.parse(q.to));
      })
      .sort((a, b) => (a.publishAt && b.publishAt ? a.publishAt.localeCompare(b.publishAt) : a.publishAt ? -1 : b.publishAt ? 1 : 0) || a.createdAt.localeCompare(b.createdAt))
      .slice(0, q.limit)
      .map((i) => this.itemView(i, false));
  }

  private insert(account: Row, v: Row, upsert: boolean): Row {
    if (account.archived) throw domainRule(`The account ${account.handle} is archived and takes no new publications`, { field: 'accountId' });
    if (v.rubricId) this.checkRubric(account.brandId, v.rubricId);
    if (v.externalKey && this.s.contentItems.some((x) => !x.deletedAt && x.brandId === account.brandId && x.externalKey === v.externalKey)) {
      throw domainRule(`This brand already has a publication with the external key "${v.externalKey}"`, { field: 'externalKey' });
    }
    const row = contentItemRow({
      ...v, id: this.ctx.nextId(), brandId: account.brandId, accountId: account.id, publishAt: iso(v.publishAt),
      timezone: v.timezone ?? 'Europe/Kyiv', createdBy: this.s.me, createdAt: this.ctx.now(), updatedAt: this.ctx.now(), textBy: this.s.me,
    });
    if (upsert) row.upsertFingerprint = contentFingerprint(row);
    this.s.contentItems.push(row);
    return row;
  }

  private create(body: unknown): Row {
    const input = parse(contentItemInputSchema, body);
    const account = this.account(input.accountId);
    this.brand(account.brandId);
    const also = input.also ?? [];
    if (new Set([account.id, ...also.map((v) => v.accountId)]).size !== also.length + 1) throw domainRule('Name each account once', { field: 'also' });
    const others = also.map((v) => ({ v, account: this.account(v.accountId) }));
    for (const o of others) {
      if (o.account.brandId !== account.brandId) throw domainRule('An account in also belongs to another brand: duplicate the publication to it instead', { field: 'also' });
      if (o.account.archived) throw domainRule(`The account ${o.account.handle} is archived and takes no new publications`, { field: 'accountId' });
    }
    const first = {
      status: input.status, type: input.type, publishAt: input.publishAt ?? null, timezone: input.timezone, topic: input.topic ?? '',
      mediaNote: input.mediaNote ?? null, blocker: input.blocker || null, sources: input.sources ?? [], targetUrl: input.targetUrl ?? null,
      assigneeId: input.assigneeId ?? null, rubricId: input.rubricId ?? null, externalKey: input.externalKey ?? null,
      parts: (input.parts ?? []).map((p) => p.body),
    };
    const row = this.insert(account, first, false);
    for (const { v, account: a } of others) {
      this.insert(a, { ...first, externalKey: null, siblingOf: row.id, type: v.type ?? first.type, parts: v.parts?.map((p) => p.body) ?? [...first.parts] }, false);
    }
    return this.itemView(row, true);
  }

  /** `updateItem`, its version guard, the approval fallback and the rubric rule. */
  private update(id: string, body: unknown, fingerprint?: (next: Row) => string): Row {
    const input = parse(contentItemPatchSchema, body);
    const i = this.item(id);
    if (i.version !== input.version) throw conflict('The record was modified by someone else', this.itemView(i, true));
    const next: Row = { ...i, parts: [...i.parts] };
    const changed = new Set<string>();
    if (input.accountId !== undefined && input.accountId !== i.accountId) {
      const a = this.account(input.accountId);
      if (a.brandId !== i.brandId) throw domainRule('The account belongs to another brand: duplicate the publication to it instead', { field: 'accountId' });
      if (a.archived) throw domainRule(`The account ${a.handle} is archived`, { field: 'accountId' });
      next.accountId = a.id; changed.add('accountId');
    }
    const set = (field: string, value: unknown, same: boolean) => { if (!same) { next[field] = value; changed.add(field); } };
    if (input.type !== undefined) set('type', input.type, input.type === i.type);
    if (input.publishAt !== undefined) set('publishAt', iso(input.publishAt), iso(input.publishAt) === iso(i.publishAt));
    if (input.targetUrl !== undefined) set('targetUrl', input.targetUrl, input.targetUrl === i.targetUrl);
    if (input.parts !== undefined) {
      const parts = input.parts.map((p) => p.body);
      set('parts', parts, parts.length === i.parts.length && parts.every((p: string, k: number) => p === i.parts[k]));
    }
    if (input.timezone !== undefined) set('timezone', input.timezone, input.timezone === i.timezone);
    if (input.topic !== undefined) set('topic', input.topic, input.topic === i.topic);
    if (input.mediaNote !== undefined) set('mediaNote', input.mediaNote, input.mediaNote === i.mediaNote);
    if (input.blocker !== undefined) set('blocker', input.blocker || null, (input.blocker || null) === i.blocker);
    if (input.sources !== undefined) set('sources', input.sources, JSON.stringify(input.sources) === JSON.stringify(i.sources));
    if (input.assigneeId !== undefined) set('assigneeId', input.assigneeId, input.assigneeId === i.assigneeId);
    if (input.rubricId !== undefined && input.rubricId !== i.rubricId) {
      if (input.rubricId) this.checkRubric(i.brandId, input.rubricId);
      next.rubricId = input.rubricId; changed.add('rubricId');
    }
    const snapshotChanged = SNAPSHOT_FIELDS.filter((f) => changed.has(f));
    if (i.status === 'published' && snapshotChanged.length) {
      throw domainRule(`This publication is already published; its ${snapshotChanged.join(', ')} can no longer change`);
    }
    if (input.status !== undefined && input.status !== i.status) {
      if (i.status === 'paused') throw domainRule('Resume the publication before changing its status');
      if (!canMoveContentItem(i.status as ContentItemStatus, input.status)) {
        throw domainRule(`A publication cannot move from ${i.status} to ${input.status} here`, { field: 'status' });
      }
      next.status = input.status; changed.add('status');
    }
    if (snapshotChanged.length && i.status === 'approved' && next.status === i.status) next.status = 'draft';
    if (snapshotChanged.length && i.status === 'paused' && i.pausedFrom === 'approved') next.pausedFrom = 'draft';
    const standing = next.status === 'paused' ? next.pausedFrom : next.status;
    if (i.rubricId && !next.rubricId && RUBRIC_REQUIRED.includes(standing)) {
      throw domainRule(`A publication that is ${String(standing).replace('_', ' ')} keeps its rubric; move it back to draft to clear it`, { field: 'rubricId' });
    }
    if (!changed.size) return this.itemView(i, true);
    if (changed.has('parts')) next.textBy = this.s.me;
    if (fingerprint) next.upsertFingerprint = fingerprint(next);
    Object.assign(i, next);
    this.touch(i);
    return this.itemView(i, true);
  }

  /** `upsertItem` (items.ts). */
  private upsert(body: unknown): Row {
    const input = parse(contentItemUpsertSchema, body);
    const account = this.account(input.accountId);
    this.brand(account.brandId);
    const existing = this.s.contentItems.find((x) => !x.deletedAt && x.brandId === account.brandId && x.externalKey === input.externalKey);
    if (input.expectItemId !== undefined && (existing?.id ?? null) !== input.expectItemId) {
      throw conflict('Not run: the key now names a different publication (or none) than when this was proposed. Nothing was changed; propose it again.', { itemId: existing?.id ?? null });
    }
    const given = CONTENT_UPSERT_FIELDS.filter((f) => input[f] !== undefined);
    if (!existing) {
      if (input.dryRun) return { action: 'would_create', itemId: null, changed: given };
      const row = this.insert(account, {
        status: input.status ?? 'draft', type: input.type ?? 'post', publishAt: input.publishAt ?? null, timezone: input.timezone,
        topic: input.topic ?? '', mediaNote: input.mediaNote ?? null, blocker: null, sources: input.sources ?? [],
        targetUrl: input.targetUrl ?? null, assigneeId: input.assigneeId ?? null, rubricId: input.rubricId ?? null,
        externalKey: input.externalKey, parts: (input.parts ?? []).map((p) => p.body),
      }, true);
      return { action: 'created', itemId: row.id, changed: given, item: this.itemView(row, true) };
    }
    if (input.expectVersion !== undefined && existing.version !== input.expectVersion) {
      throw conflict('The record was modified by someone else', { itemId: existing.id, version: existing.version });
    }
    const current = upsertState(existing);
    const next: Row = {
      ...current, accountId: account.id,
      ...Object.fromEntries(given.filter((f) => f !== 'accountId').map((f) => [f, f === 'publishAt' ? iso(input.publishAt) : f === 'parts' ? input.parts!.map((p) => ({ body: p.body })) : input[f]])),
    };
    const changed = CONTENT_UPSERT_FIELDS.filter((f) => canonicalJson(current[f]) !== canonicalJson(next[f]));
    if (!changed.length) return { action: 'unchanged', itemId: existing.id, changed: [], version: existing.version, item: this.itemView(existing, true) };
    if (!input.force) {
      if (!existing.upsertFingerprint || existing.upsertFingerprint !== contentFingerprint(existing)) {
        throw conflict(
          `The publication with the key "${input.externalKey}" ${existing.upsertFingerprint ? 'was changed in ordi since it was last written by upsert' : 'was not written by upsert'}: its text, time, account, rubric or another field differs from what the last upsert wrote. `
          + 'Read it with get_content and merge your change into it with update_content, or call again with force to replace it.',
          { itemId: existing.id, reason: 'edited' },
        );
      }
      if (existing.status !== 'idea' && existing.status !== 'draft') {
        throw conflict(
          `The publication with the key "${input.externalKey}" is ${String(existing.status).replace('_', ' ')}: a person has it for review or approved it, so an upsert does not change it. `
          + 'Read it with get_content; call again with force only if it must change (an approved one then goes back to draft).',
          { itemId: existing.id, reason: 'status', status: existing.status },
        );
      }
    }
    if (input.dryRun) return { action: 'would_update', itemId: existing.id, changed, version: existing.version };
    const patch: Row = { version: existing.version };
    for (const f of changed) patch[f] = next[f];
    const item = this.update(existing.id, patch, (row) => contentFingerprint(row));
    return { action: 'updated', itemId: existing.id, changed, version: item.version, item };
  }

  /** `readinessProblems` (items.ts). */
  private problems(i: Row): string[] {
    const out: string[] = [];
    const a = this.s.contentAccounts.find((x) => x.id === i.accountId);
    if (!a || a.archived) out.push('its account is archived: pick an active one');
    if (!i.rubricId) {
      // A brand with no rubrics in use is not held to one.
      if (this.s.contentRubrics.some((r) => r.brandId === i.brandId && !r.archived)) out.push('it has no rubric');
    } else {
      const r = this.s.contentRubrics.find((x) => x.id === i.rubricId);
      if (!r || r.brandId !== i.brandId) out.push('its rubric is not one of the brand\'s');
      else if (r.archived) out.push(`its rubric "${r.name}" is archived`);
    }
    if (!i.publishAt) out.push('it has no publish time');
    if (!(i.parts as string[]).some((p) => p.trim())) out.push('it has no text');
    if (i.blocker) out.push(`it is blocked: ${i.blocker}`);
    if ((CONTENT_ITEM_TYPES_WITH_TARGET as readonly string[]).includes(i.type) && !i.targetUrl) {
      out.push(`a ${i.type === 'comment' ? 'comment' : 'reply batch'} needs the link to the post it answers`);
    }
    return out;
  }

  private submit(id: string, body: unknown): Row {
    const { version } = parse(contentItemActionSchema, body);
    const i = this.item(id);
    if (i.version !== version) throw conflict('The record was modified by someone else', this.itemView(i, true));
    if (i.status !== 'draft') throw domainRule(`A publication goes to review from draft; this one is ${i.status}`);
    const problems = this.problems(i);
    if (problems.length) throw domainRule(`This publication is not ready for review: ${problems.join('; ')}.`, { problems });
    i.status = 'in_review';
    i.returned = false;
    i.firstSubmittedAt ??= this.ctx.now();
    this.touch(i);
    return this.itemView(i, true);
  }

  private published(id: string, body: unknown): Row {
    const input = parse(contentItemPublishedSchema, body);
    const i = this.item(id);
    if (i.status === 'published') throw conflict('This publication is already marked published', { status: i.status, publishedUrl: i.publishedUrl });
    if (i.status !== 'approved') throw conflict(`${CHANGED_SINCE_APPROVAL} (It is ${i.status} now.)`, { status: i.status });
    if (!i.approval || i.approval.hash !== input.snapshotHash) throw conflict(CHANGED_SINCE_APPROVAL, { status: i.status });
    i.status = 'published';
    i.publishedUrl = input.url;
    i.publishedAt = this.ctx.now();
    this.touch(i);
    return this.itemView(i, true);
  }

  /** `publishQueue` (publishing.ts): approved and due by the end of today, then the next seven days. */
  private publishQueue(qs: URLSearchParams): Row {
    const today = this.ctx.now().slice(0, 10);
    const open = new Set(this.visibleBrands().map((b) => b.id).filter((id) => !qs.get('brandId') || id === qs.get('brandId')));
    const waiting = this.s.contentItems.filter((i) => !i.deletedAt && i.status === 'approved' && i.publishAt && open.has(i.brandId))
      .sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
    const day = (i: Row) => iso(i.publishAt)!.slice(0, 10);
    const last = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
    return {
      date: today, timeZone: 'Europe/Kyiv', moreDue: false,
      due: waiting.filter((i) => day(i) <= today).map((i) => this.itemView(i, true)),
      later: waiting.filter((i) => day(i) > today && day(i) <= last).map((i) => this.itemView(i, true)),
    };
  }

  /** `publishNow` (deliveries.ts): answers while it is being sent. */
  private publishNow(id: string, body: unknown): Row {
    const input = parse(contentPublishNowSchema, body);
    const i = this.item(id);
    if (i.status !== 'approved' || i.approval?.hash !== input.snapshotHash) throw conflict(CHANGED_SINCE_APPROVAL, { status: i.status });
    if (!this.account(i.accountId).channel) throw domainRule('The account is not connected to a channel: connect it on the brand card, or publish by hand');
    if (i.sending) throw domainRule('ordi is publishing this right now');
    i.sending = true;
    return this.itemView(i, true);
  }

  /** `linkViews` (review-links.ts). */
  private linkView(l: Row): Row {
    const b = this.brand(l.brandId);
    const by = this.s.users.find((u) => u.id === l.createdBy);
    return {
      id: l.id, brand: { id: b.id, name: b.name, color: b.color }, label: l.label, url: l.revokedAt ? null : l.url, state: l.revokedAt ? 'revoked' : 'open',
      expiresAt: l.expiresAt, createdAt: l.createdAt, createdBy: by ? { id: by.id, name: by.name } : null, lastOpenedAt: null,
      items: (l.itemIds as string[]).map((x) => this.item(x)).map((i) => ({ id: i.id, title: i.topic || i.parts[0] || '', status: i.status })),
    };
  }

  /** `createReviewLink`: publications of one brand, all in review. */
  private createLink(body: unknown): Row {
    const input = parse(contentReviewLinkInputSchema, body);
    const items = [...new Set(input.itemIds)].map((x) => this.item(x));
    if (items.some((i) => i.brandId !== items[0]!.brandId)) throw domainRule('A link holds the publications of one brand: make one for each');
    const not = items.filter((i) => i.status !== 'in_review');
    if (not.length) throw domainRule(`Only publications in review go into a link; ${not.length === 1 ? 'one is' : `${not.length} are`} not`, { items: not.map((i) => ({ id: i.id, status: i.status })) });
    const id = this.ctx.nextId();
    const now = this.ctx.now();
    const row = {
      id, brandId: items[0]!.brandId, itemIds: items.map((i) => i.id), label: input.label ?? '', url: `https://ordi.example/r/${sha256(id).slice(0, 43)}`,
      expiresAt: new Date(Date.parse(now) + input.expiresInDays * 86_400_000).toISOString(), revokedAt: null, createdBy: this.s.me, createdAt: now,
    };
    this.s.contentReviewLinks.push(row);
    return this.linkView(row);
  }

  private revokeLink(id: string): Row {
    const l = this.s.contentReviewLinks.find((x) => x.id === id);
    if (!l) throw notFound('Link');
    l.revokedAt ??= this.ctx.now();
    return this.linkView(l);
  }

  private duplicate(id: string, body: unknown): Row {
    const { accountId } = parse(contentItemDuplicateSchema, body);
    const i = this.item(id);
    const account = this.account(accountId);
    this.brand(account.brandId);
    const same = account.brandId === i.brandId;
    const row = this.insert(account, {
      status: 'draft', type: i.type, publishAt: i.publishAt, timezone: i.timezone, topic: i.topic, mediaNote: i.mediaNote,
      blocker: i.blocker, sources: [...i.sources], targetUrl: i.targetUrl, assigneeId: same ? i.assigneeId : null,
      rubricId: same ? i.rubricId : null, ideaId: i.ideaId, siblingOf: i.siblingOf ?? i.id, customFields: { ...i.customFields },
      parts: [...i.parts],
    }, false);
    return this.itemView(row, true);
  }
}

export { itemColumns };
