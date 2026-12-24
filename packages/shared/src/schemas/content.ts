/**
 * Content planning (plan 2026-11-30-001): brands, the networks their accounts
 * live on, accounts and rubrics (U1); publications, their statuses and
 * approval (U2); the idea bank and the rubric balance (U5).
 *
 * A brand belongs to a project; the project decides who sees it (KD3).
 */
import { z } from 'zod';
import { idSchema } from './common';

export const CONTENT_ACCOUNT_KINDS = ['personal', 'page'] as const;
export type ContentAccountKind = (typeof CONTENT_ACCOUNT_KINDS)[number];

/** The network kinds ordi knows; "other" is anything else a workspace adds. */
export const CONTENT_NETWORK_KINDS = ['x', 'linkedin', 'instagram', 'telegram', 'threads', 'facebook', 'youtube', 'tiktok', 'other'] as const;
export type ContentNetworkKind = (typeof CONTENT_NETWORK_KINDS)[number];

const colorSchema = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'A colour like #1f6feb');
const nameSchema = z.string().trim().min(1).max(120);
const urlSchema = z.string().trim().max(2048).url()
  .refine((v) => /^https?:\/\//i.test(v), 'Only http(s) links');
/** A short list of strings, each trimmed and non-empty, duplicates dropped. */
const termListSchema = z.array(z.string().trim().min(1).max(200)).max(200)
  .transform((xs) => [...new Set(xs)]);
const longTextSchema = z.string().max(5000);

export const contentSizePresetSchema = z.object({
  label: z.string().trim().min(1).max(80),
  width: z.number().int().min(1).max(20000),
  height: z.number().int().min(1).max(20000),
});

export const contentNetworkInputSchema = z.object({
  kind: z.enum(CONTENT_NETWORK_KINDS),
  name: nameSchema,
  /** Characters per part (a post, or one part of a thread). Null: no limit. */
  charLimit: z.number().int().min(1).max(100000).nullable().optional(),
  sizePresets: z.array(contentSizePresetSchema).max(30).optional(),
});
export const contentNetworkPatchSchema = contentNetworkInputSchema.partial().extend({
  archived: z.boolean().optional(),
  position: z.number().int().min(0).optional(),
});

/** A fact a writer may lean on, with where it comes from; unconfirmed ones must not be published as fact. */
export const contentBrandFactSchema = z.object({
  id: z.string().min(1).max(40).optional(),
  text: z.string().trim().min(1).max(1000),
  sourceUrl: urlSchema.nullable().optional(),
  confirmed: z.boolean().default(false),
});
export type ContentBrandFact = z.infer<typeof contentBrandFactSchema> & { id: string };

/** The brand card's editable fields: what agents read before they write. */
const brandCardFields = {
  name: nameSchema,
  color: colorSchema,
  /** The language posts are written in, e.g. "uk" or "en". */
  language: z.string().trim().min(2).max(20),
  positioning: longTextSchema,
  audience: longTextSchema,
  tone: longTextSchema,
  bannedTopics: termListSchema,
  bannedWords: termListSchema,
  /** Characters a text must not contain, e.g. "—" (em dash). */
  bannedSymbols: termListSchema,
  /** Names or things never to mention, e.g. a past product. */
  neverMention: termListSchema,
  /** Which numbers may be published, how to round them, which never (revenue, margin). */
  numberRules: longTextSchema,
  facts: z.array(contentBrandFactSchema).max(300),
};

export const contentAccountInputSchema = z.object({
  networkId: idSchema,
  /** The handle or page name as people know it: "@ordi_one", "Solovei". */
  handle: z.string().trim().min(1).max(200),
  url: urlSchema.nullable().optional(),
  kind: z.enum(CONTENT_ACCOUNT_KINDS).default('page'),
});
export const contentRubricInputSchema = z.object({
  name: nameSchema,
  /** The share of the brand's publications this rubric aims for, in percent. */
  targetShare: z.number().int().min(0).max(100).nullable().optional(),
  color: colorSchema.optional(),
});

export const contentBrandInputSchema = z.object({
  projectId: idSchema,
  ...brandCardFields,
  color: colorSchema.default('#6b7280'),
  language: brandCardFields.language.default('uk'),
  /** Its first accounts and rubrics, created with it or not at all (plan 2026-12-24-004, R4). */
  accounts: z.array(contentAccountInputSchema).max(20),
  rubrics: z.array(contentRubricInputSchema).max(50),
}).partial({
  accounts: true, rubrics: true,
  positioning: true, audience: true, tone: true, bannedTopics: true, bannedWords: true,
  bannedSymbols: true, neverMention: true, numberRules: true, facts: true,
});

export const contentBrandPatchSchema = z.object({
  ...brandCardFields,
  /** Move the brand to another project (needs admin on both). */
  projectId: idSchema,
  position: z.number().int().min(0),
}).partial().extend({
  /** The version read: a card someone else changed meanwhile is a 409, not an overwrite. */
  version: z.number().int().min(1),
});

export const contentAccountPatchSchema = contentAccountInputSchema.partial().extend({
  position: z.number().int().min(0).optional(),
  /** Archived accounts stay on the publications that used them but take no new ones. */
  archived: z.boolean().optional(),
});

export const contentRubricPatchSchema = contentRubricInputSchema.partial().extend({
  position: z.number().int().min(0).optional(),
  archived: z.boolean().optional(),
});

/* ─────────────────────────────── Publications (U2) ─────────────────────────────── */

/** What a publication is on its network. A DM is not one: it is a CRM sales activity (KD10). */
export const CONTENT_ITEM_TYPES = ['post', 'thread', 'repost', 'quote', 'comment', 'reply_batch'] as const;
export type ContentItemType = (typeof CONTENT_ITEM_TYPES)[number];

/** Types that answer someone else's post, and so need the link to it before review. */
export const CONTENT_ITEM_TYPES_WITH_TARGET: readonly ContentItemType[] = ['comment', 'reply_batch'];

/**
 * A publication's statuses, fixed in code (KD5). "Returned with a correction"
 * is not a status: it is a draft with `returned` set until the next submit.
 */
export const CONTENT_ITEM_STATUSES = ['idea', 'draft', 'in_review', 'approved', 'published', 'paused'] as const;
export type ContentItemStatus = (typeof CONTENT_ITEM_STATUSES)[number];

/**
 * The moves between statuses, and only these. Each has its own route:
 * - idea ↔ draft, in_review → draft (withdraw), approved → draft: an edit of
 *   `status`; an approved publication also falls back to draft by itself when
 *   its text, account, type, time or target changes;
 * - draft → in_review: submit, with its preconditions;
 * - in_review → approved: approve, by a signed-in person only (KD6);
 * - in_review | approved → draft with a comment: return with a correction;
 * - approved → published: mark published, against the snapshot hash (KD7);
 * - any but published → paused, and paused back to the status it left.
 */
export const CONTENT_ITEM_TRANSITIONS: Readonly<Record<ContentItemStatus, readonly ContentItemStatus[]>> = {
  idea: ['draft', 'paused'],
  draft: ['idea', 'in_review', 'paused'],
  in_review: ['draft', 'approved', 'paused'],
  approved: ['draft', 'published', 'paused'],
  published: [],
  paused: ['idea', 'draft', 'in_review', 'approved'],
};

export function canMoveContentItem(from: ContentItemStatus, to: ContentItemStatus): boolean {
  return CONTENT_ITEM_TRANSITIONS[from].includes(to);
}

/** The statuses a guest of the brand's project sees (KD3): from review on, never ideas or drafts. */
export const CONTENT_GUEST_STATUSES: readonly ContentItemStatus[] = ['in_review', 'approved', 'published'];

/** Whether a guest sees a publication in this status; a paused one by the status it left. */
export function contentItemVisibleToGuest(status: string, pausedFrom: string | null | undefined): boolean {
  const s = status === 'paused' ? pausedFrom : status;
  return !!s && (CONTENT_GUEST_STATUSES as readonly string[]).includes(s);
}

/**
 * Linking a comment or reply to the CRM (KD10): exactly one of a lead, a
 * contact or a company. A contact or company is linked through its open
 * lead (or open deal), since a sales activity hangs on one of those.
 * `version` is the publication's, as the card showed it.
 */
export const contentCrmLinkSchema = z.object({
  leadId: idSchema.optional(),
  contactId: idSchema.optional(),
  companyId: idSchema.optional(),
  version: z.number().int().optional(),
}).superRefine((v, ctx) => {
  if ((v.leadId ? 1 : 0) + (v.contactId ? 1 : 0) + (v.companyId ? 1 : 0) !== 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Give exactly one of leadId, contactId or companyId' });
  }
});

/** Unlinking: `version` is the touch's (the sales activity's), as the card showed it. */
export const contentCrmUnlinkQuerySchema = z.object({
  version: z.coerce.number().int().optional(),
});

/** An IANA zone ("Europe/Kyiv"). */
const timeZoneSchema = z.string().trim().min(1).max(64).refine((tz) => {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
    return true;
  } catch {
    return false;
  }
}, 'Not a time zone');

/**
 * One part of a publication: a post has one, a thread or a reply batch has
 * several. Plain text, as the network gets it: line breaks are kept.
 */
export const contentItemPartSchema = z.object({
  body: z.string().max(20000),
});
export type ContentItemPart = z.infer<typeof contentItemPartSchema>;

const contentItemFields = {
  /** The account it goes out from; the brand is the account's. */
  accountId: idSchema,
  type: z.enum(CONTENT_ITEM_TYPES),
  /** When it goes out. Null while it is an idea or not yet scheduled. */
  publishAt: z.string().datetime({ offset: true }).nullable(),
  /** The zone publishAt is planned in; the workspace's when left out. */
  timezone: timeZoneSchema,
  topic: z.string().trim().max(500),
  /** What media is still needed ("a chart of the funnel"). */
  mediaNote: z.string().max(2000).nullable(),
  /** Why it cannot go to review yet. Set: submit is refused. */
  blocker: z.string().trim().max(2000).nullable(),
  /** Where the facts in it come from. */
  sources: z.array(urlSchema).max(50),
  /** The post a comment or reply answers; required for those before review. */
  targetUrl: urlSchema.nullable(),
  /** A person or an agent user. */
  assigneeId: idSchema.nullable(),
  /** One of the brand's rubrics; required before review. */
  rubricId: idSchema.nullable(),
  /** The idea it came from: one of the same brand's (U5). */
  ideaId: z.string().trim().min(1).max(40).nullable(),
  /** A key of the caller's own, unique per brand, for repeated imports and generation runs. */
  externalKey: z.string().trim().min(1).max(200).nullable(),
  customFields: z.record(z.unknown()),
  /** The whole text, in order; replaces what was there. */
  parts: z.array(contentItemPartSchema).max(100),
};

export const contentItemInputSchema = z.object({
  ...contentItemFields,
  type: contentItemFields.type.default('post'),
  /** A new publication starts as an idea or a draft; review and approval have their own routes. */
  status: z.enum(['idea', 'draft']).default('draft'),
  /**
   * The same publication for more accounts of the brand (plan 2026-12-24-004,
   * R11): one linked publication each, created together or not at all. A
   * version left without parts takes the text of the first.
   */
  also: z.array(z.object({
    accountId: idSchema,
    type: contentItemFields.type.optional(),
    parts: contentItemFields.parts.optional(),
  })).max(20),
}).partial({
  also: true,
  publishAt: true, timezone: true, topic: true, mediaNote: true, blocker: true, sources: true, targetUrl: true,
  assigneeId: true, rubricId: true, ideaId: true, externalKey: true, customFields: true, parts: true,
});

export const contentItemPatchSchema = z.object({
  ...contentItemFields,
  /** idea ↔ draft, or back to draft from review or approval; other moves have their own routes. */
  status: z.enum(['idea', 'draft']),
}).partial().extend({
  /** The version read: a publication someone changed meanwhile is a 409, not an overwrite. */
  version: z.number().int().min(1),
});

/**
 * The fields an upsert writes (U4, the content MCP plan's upsert_content), and
 * so the ones its fingerprint covers: whatever an upsert sets, it can later
 * tell whether someone changed since.
 */
export const CONTENT_UPSERT_FIELDS = [
  'accountId', 'type', 'publishAt', 'timezone', 'topic', 'rubricId', 'targetUrl', 'mediaNote', 'sources', 'assigneeId', 'parts',
] as const;
export type ContentUpsertField = (typeof CONTENT_UPSERT_FIELDS)[number];

/**
 * POST /content/items/upsert: create or update the brand's publication with
 * this external key, the repeatable write a migration or a generation run
 * makes. The brand is the account's. A field left out keeps what is there.
 */
export const contentItemUpsertSchema = z.object({
  externalKey: contentItemFields.externalKey.unwrap(),
  accountId: contentItemFields.accountId,
  type: contentItemFields.type,
  publishAt: contentItemFields.publishAt,
  timezone: contentItemFields.timezone,
  topic: contentItemFields.topic,
  rubricId: contentItemFields.rubricId,
  targetUrl: contentItemFields.targetUrl,
  mediaNote: contentItemFields.mediaNote,
  sources: contentItemFields.sources,
  assigneeId: contentItemFields.assigneeId,
  parts: contentItemFields.parts,
  /** Only when it creates: an upsert never moves a publication's status. */
  status: z.enum(['idea', 'draft']),
  /** Write even over a change made another way since the last upsert, or a publication past draft. */
  force: z.boolean(),
  /** Decide, and say what it would do, without writing. */
  dryRun: z.boolean(),
  /**
   * The publication the key named when the call was decided (an approved
   * proposal's): refused when it now names another one, or none (null).
   */
  expectItemId: idSchema.nullable(),
  /**
   * The version the publication had when the call was decided (a dry run's,
   * or the one the agent read): refused when it moved since, so a forced
   * write never lands on an edit made after that read.
   */
  expectVersion: z.number().int().min(1),
}).partial({
  type: true, publishAt: true, timezone: true, topic: true, rubricId: true, targetUrl: true, mediaNote: true,
  sources: true, assigneeId: true, parts: true, status: true, force: true, dryRun: true, expectItemId: true, expectVersion: true,
});

/** The version the caller saw: a publication someone changed meanwhile is a 409, not a move it was not read for. */
export const contentItemActionSchema = z.object({
  version: z.number().int().min(1),
});

/** Approve exactly the version the person saw (KD6). */
export const contentItemApproveSchema = z.object({
  version: z.number().int().min(1),
});

/** DELETE /content/items/:id?version=: the version the confirmation showed. Optional; a stale one answers 409. */
export const contentItemDeleteQuerySchema = z.object({
  version: z.coerce.number().int().min(1).optional(),
});

export const contentItemBulkApproveSchema = z.object({
  items: z.array(z.object({ id: idSchema, version: z.number().int().min(1) })).min(1).max(100),
});

/** A comment's text: plain text, or a rich-text document like a task comment's. */
const commentBodySchema = z.union([z.string().trim().min(1).max(10000), z.record(z.unknown())]);

/** Return with a correction: the comment says what to fix, and is kept as a review comment. */
export const contentItemReturnSchema = z.object({
  comment: commentBodySchema,
  version: z.number().int().min(1),
});

/** What the publisher agent posted, and from which approved snapshot (KD7, R9). */
export const contentItemPublishedSchema = z.object({
  url: urlSchema,
  snapshotHash: z.string().trim().regex(/^[0-9a-f]{64}$/, 'The snapshot hash, 64 hex characters'),
});

/** Cross-post: a linked copy for another account, as a draft (KD4). */
/** The networks ordi can publish to by itself (plan 2026-12-24-004, U5). */
export const CONTENT_CHANNEL_KINDS = ['telegram'] as const;
export type ContentChannelKind = (typeof CONTENT_CHANNEL_KINDS)[number];

/** PUT /content/accounts/:id/channel. The token is left out to keep the one stored, when only the channel changes. */
export const contentChannelInputSchema = z.object({
  token: z.string().trim().regex(/^\d{5,20}:[A-Za-z0-9_-]{30,100}$/, 'A bot token from @BotFather looks like 123456789:AAE...').optional(),
  /** @name, a t.me link, or the numeric id of a private channel. */
  channel: z.string().trim().min(2).max(200),
});

/**
 * Sending an approved publication: sending; waiting to try again after
 * something that certainly did not go out; published; failed, with nothing
 * or a known part of it in the channel; unknown, when a request left and its
 * answer never came, which a person settles.
 */
export const CONTENT_DELIVERY_STATUSES = ['sending', 'waiting', 'published', 'failed', 'unknown'] as const;
export type ContentDeliveryStatus = (typeof CONTENT_DELIVERY_STATUSES)[number];

/**
 * POST /content/items/:id/delivery/settle: what a person found in the
 * channel. posted: the message in question is there (`url`: its link);
 * missing: it is not, so sending may go on from it; removed: nothing of the
 * publication is there, so it starts over.
 */
export const CONTENT_DELIVERY_OUTCOMES = ['posted', 'missing', 'removed'] as const;
export const contentDeliverySettleSchema = z.object({
  outcome: z.enum(CONTENT_DELIVERY_OUTCOMES), url: urlSchema.optional(),
  /** `delivery.attempt` of the card the person decided on. */
  attempt: idSchema,
});

/** POST /content/items/:id/publish-now: sends the approved snapshot with this hash, or goes on with one that failed. */
export const contentPublishNowSchema = z.object({ snapshotHash: z.string().regex(/^[0-9a-f]{64}$/) });

/** POST /content/review-links: a client's page for publications of one brand that are in review (U6). */
export const CONTENT_REVIEW_LINK_DAYS = { default: 14, max: 90 } as const;
export const contentReviewLinkInputSchema = z.object({
  itemIds: z.array(idSchema).min(1).max(50),
  expiresInDays: z.number().int().min(1).max(CONTENT_REVIEW_LINK_DAYS.max).default(CONTENT_REVIEW_LINK_DAYS.default),
  /** Whom it is for: the team's own note. */
  label: z.string().trim().max(120).optional(),
});

/** POST /r/:token/items/:id/decision, from the client's page: what it showed, and what they decided. */
export const contentClientDecisionSchema = z.object({
  decision: z.enum(['approve', 'return']),
  version: z.number().int().min(1),
  /** `shown` of the post as the page got it: its snapshot and where it goes out. */
  shown: z.string().regex(/^[0-9a-f]{64}$/),
  comment: z.string().trim().max(5000).optional(),
  name: z.string().trim().max(80).optional(),
}).refine((v) => v.decision === 'approve' || !!v.comment, { path: ['comment'], message: 'Say what to correct' });

export const contentItemDuplicateSchema = z.object({
  accountId: idSchema,
});

export const CONTENT_COMMENT_KINDS = ['comment', 'review'] as const;
export type ContentCommentKind = (typeof CONTENT_COMMENT_KINDS)[number];

export const contentCommentInputSchema = z.object({
  body: commentBodySchema,
  /** People to notify, on top of those @-mentioned in a rich-text body. */
  mentions: z.array(idSchema).max(50).default([]),
});

const csv = (v: unknown) => (typeof v === 'string' && v.trim() ? v.split(',').map((x) => x.trim()).filter(Boolean) : undefined);

/** GET /content/items: the calendar and the day list read through this. */
export const contentItemListQuerySchema = z.object({
  /** publishAt from (inclusive) and to (exclusive). */
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  brandId: idSchema.optional(),
  accountId: idSchema.optional(),
  networkId: idSchema.optional(),
  status: z.preprocess(csv, z.array(z.enum(CONTENT_ITEM_STATUSES)).optional()),
  rubricId: idSchema.optional(),
  assigneeId: idSchema.optional(),
  type: z.preprocess(csv, z.array(z.enum(CONTENT_ITEM_TYPES)).optional()),
  /** 1: include publications that have no publishAt yet. */
  undated: z.enum(['0', '1']).optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
});

/* ─────────────────────────────── Idea bank and rubric balance (U5) ─────────────────────────────── */

/** new: in the bank; taken: became a publication; dropped: decided against. */
export const CONTENT_IDEA_STATUSES = ['new', 'taken', 'dropped'] as const;
export type ContentIdeaStatus = (typeof CONTENT_IDEA_STATUSES)[number];

export const CONTENT_IDEA_PRIORITIES = ['low', 'medium', 'high'] as const;
export type ContentIdeaPriority = (typeof CONTENT_IDEA_PRIORITIES)[number];

const ideaFields = {
  /** One of the brand's rubrics, or none yet. */
  rubricId: idSchema.nullable(),
  topic: z.string().trim().min(1).max(500),
  description: z.string().max(5000),
  /** Where the idea comes from: a post, an article, a thread. */
  sourceUrl: urlSchema.nullable(),
  priority: z.enum(CONTENT_IDEA_PRIORITIES),
  /** Who came up with it, a person or an agent user; the caller when left out. */
  proposedBy: idSchema.nullable(),
};

export const contentIdeaInputSchema = z.object({
  brandId: idSchema,
  ...ideaFields,
  priority: ideaFields.priority.default('medium'),
}).partial({ rubricId: true, description: true, sourceUrl: true, proposedBy: true });

export const contentIdeaPatchSchema = z.object({
  ...ideaFields,
  /** new ↔ dropped. An idea becomes taken only by turning into a publication. */
  status: z.enum(['new', 'dropped']),
}).partial().extend({
  /** The version read: an idea someone changed meanwhile is a 409, not an overwrite. */
  version: z.number().int().min(1),
});

/** POST /content/ideas/:id/to-content: make a publication of the idea. */
export const contentIdeaToContentSchema = z.object({
  /** The publication starts as an idea or a draft. */
  status: z.enum(['idea', 'draft']).default('draft'),
  /** The account it goes out from; needed when the brand has more than one active account. */
  accountId: idSchema.optional(),
  publishAt: z.string().datetime({ offset: true }).nullable().optional(),
  /** The idea's version as read. */
  version: z.number().int().min(1),
});

/** DELETE /content/ideas/:id?version=: the version the confirmation showed, required as for an edit. */
export const contentIdeaDeleteQuerySchema = z.object({
  version: z.coerce.number().int().min(1),
});

/** GET /content/ideas. */
export const contentIdeaListQuerySchema = z.object({
  brandId: idSchema.optional(),
  rubricId: idSchema.optional(),
  status: z.preprocess(csv, z.array(z.enum(CONTENT_IDEA_STATUSES)).optional()),
  priority: z.preprocess(csv, z.array(z.enum(CONTENT_IDEA_PRIORITIES)).optional()),
  proposedBy: idSchema.optional(),
  /** Words in the topic or the description, any case. */
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});

/**
 * The publications the rubric balance counts (R17): published, and planned –
 * a draft, one in review or approved, or one paused from any of these. An
 * idea, in the bank or as a publication in status idea, is not counted.
 */
export const CONTENT_BALANCE_STATUSES: readonly ContentItemStatus[] = ['draft', 'in_review', 'approved', 'published'];

/** Whether the rubric balance counts a publication in this status; a paused one by the status it left. */
export function contentItemCountsInBalance(status: string, pausedFrom: string | null | undefined): boolean {
  if (status === 'paused') return !!pausedFrom && (CONTENT_BALANCE_STATUSES as readonly string[]).includes(pausedFrom);
  return (CONTENT_BALANCE_STATUSES as readonly string[]).includes(status);
}

/** GET /content/brands/:id/rubric-balance?from&to: publish_at from (inclusive) to (exclusive). */
export const contentRubricBalanceQuerySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
}).refine((v) => new Date(v.to).getTime() > new Date(v.from).getTime(), { message: 'to must be after from', path: ['to'] })
  .refine((v) => new Date(v.to).getTime() - new Date(v.from).getTime() <= 400 * 86_400_000, { message: 'A period of at most 400 days', path: ['to'] });

/** The drift threshold's default, in percentage points: workspace setting contentRubricDriftPp. */
export const CONTENT_RUBRIC_DRIFT_PP_DEFAULT = 10;

/* ─────────────────────────────── Media library (U6) ─────────────────────────────── */

/** What an asset is. */
export const CONTENT_ASSET_TYPES = ['cover', 'banner', 'card', 'screenshot', 'video', 'other'] as const;
export type ContentAssetType = (typeof CONTENT_ASSET_TYPES)[number];

/** Where an asset stands. Set by people (or agents) by hand; nothing moves it on its own. */
export const CONTENT_ASSET_STATUSES = ['draft', 'approved', 'in_use', 'archived'] as const;
export type ContentAssetStatus = (typeof CONTENT_ASSET_STATUSES)[number];

/** The entity type an asset version's file hangs off (attachments.entity_type). */
export const CONTENT_ASSET_FILE_ENTITY = 'content_asset_version';

const assetDimension = z.number().int().min(1).max(20000);

const contentAssetFields = {
  title: z.string().trim().min(1).max(200),
  type: z.enum(CONTENT_ASSET_TYPES),
  /** The networks it is made for, by id. */
  networks: z.array(idSchema).max(20).transform((xs) => [...new Set(xs)]),
  /** The label of one of those networks' size presets. */
  sizePreset: z.string().trim().min(1).max(80).nullable(),
  width: assetDimension.nullable(),
  height: assetDimension.nullable(),
  tags: z.array(z.string().trim().min(1).max(60)).max(50).transform((xs) => [...new Set(xs)]),
  status: z.enum(CONTENT_ASSET_STATUSES),
  /** Where it is used now: "X @romirom11 banner". */
  usedAt: z.string().trim().max(500).nullable(),
  description: z.string().max(5000),
};

/** POST /content/assets: a new asset, and its first file when attachmentId names one (an upload of the caller's own). */
export const contentAssetInputSchema = z.object({
  brandId: idSchema,
  ...contentAssetFields,
  type: contentAssetFields.type.default('other'),
  status: contentAssetFields.status.default('draft'),
  attachmentId: idSchema.optional(),
  /** The first version's comment. */
  comment: z.string().trim().max(2000).optional(),
}).partial({
  networks: true, sizePreset: true, width: true, height: true, tags: true, usedAt: true, description: true,
});

export const contentAssetPatchSchema = z.object(contentAssetFields).partial().extend({
  /** The version read: an asset someone else changed meanwhile is a 409, not an overwrite. */
  version: z.number().int().min(1),
});

/** POST /content/assets/:id/versions: a new file for the asset, uploaded first through /attachments. */
export const contentAssetVersionInputSchema = z.object({
  attachmentId: idSchema,
  comment: z.string().trim().max(2000).optional(),
});

/** POST /content/asset-versions/:id/reject: why this file is not to be used. */
export const contentAssetRejectSchema = z.object({
  reason: z.string().trim().min(1).max(2000),
});

/** GET /content/assets: the library and the card's picker read through this. */
export const contentAssetListQuerySchema = z.object({
  brandId: idSchema.optional(),
  type: z.preprocess(csv, z.array(z.enum(CONTENT_ASSET_TYPES)).optional()),
  networkId: idSchema.optional(),
  status: z.preprocess(csv, z.array(z.enum(CONTENT_ASSET_STATUSES)).optional()),
  /** Assets carrying every one of these tags. */
  tags: z.preprocess(csv, z.array(z.string().trim().min(1).max(60)).optional()),
  /** Words in the title, description or "used at". */
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

/**
 * Attach to a publication: an asset (its latest version) or one version of
 * it. With `replaces`, the new version takes the place of that one: a swap.
 * Every media change sends the publication's version, as a text edit does.
 */
export const contentItemAssetAttachSchema = z.object({
  version: z.number().int().min(1),
  assetId: idSchema.optional(),
  assetVersionId: idSchema.optional(),
  /** 0-based place among the publication's media; the end when left out. */
  position: z.number().int().min(0).max(100).optional(),
  /** The pinned version this one replaces, in its place. */
  replaces: idSchema.optional(),
}).refine((v) => !!v.assetId !== !!v.assetVersionId, 'Name either assetId or assetVersionId');

/** PUT /content/items/:id/assets: the media in this order, the same versions as now (reorder). */
export const contentItemAssetOrderSchema = z.object({
  version: z.number().int().min(1),
  assetVersionIds: z.array(idSchema).max(100),
});

/** DELETE /content/items/:id/assets/:assetVersionId?version= */
export const contentItemAssetDetachQuerySchema = z.object({
  version: z.coerce.number().int().min(1),
});

/** A warning an attach answers with: it is attached anyway (R19). */
export type ContentMediaWarningCode = 'asset_draft' | 'asset_archived' | 'version_rejected' | 'not_latest';
export interface ContentMediaWarning {
  code: ContentMediaWarningCode;
  assetId: string;
  assetVersionId: string;
  message: string;
}

/**
 * Whether an image's pixel size matches a preset: the helper the library
 * shows next to a network's presets. Null when there is nothing to compare.
 */
export function assetSizeMatches(
  actual: { width: number; height: number } | null | undefined,
  wanted: { width: number | null; height: number | null } | null | undefined,
): boolean | null {
  if (!actual || !wanted || !wanted.width || !wanted.height) return null;
  return actual.width === wanted.width && actual.height === wanted.height;
}

/* ─────────────────────────── The tomorrow digest (U8, R23) ─────────────────────────── */

/** The local hour the digest of tomorrow's publications goes out: workspace setting contentDigestHour. */
export const CONTENT_DIGEST_HOUR_DEFAULT = 17;

/** Statuses a publication can go out in; anything else on tomorrow's list is flagged. */
export const CONTENT_DIGEST_READY_STATUSES: readonly ContentItemStatus[] = ['approved', 'published'];

/** One publication of tomorrow, as the digest lists it: what goes out when, never its text. */
export interface ContentDigestItem {
  id: string;
  publishAt: string;
  account: string;
  /** The account's network kind (CONTENT_NETWORK_KINDS). */
  network: string;
  type: ContentItemType;
  topic: string;
  status: ContentItemStatus;
  /** Back in draft with a correction to make. */
  returned: boolean;
  /** Has a blocker set. */
  blocked: boolean;
  /** Not approved yet: it cannot go out as it stands. */
  notApproved: boolean;
}

export interface ContentDigestBrand {
  id: string;
  name: string;
  color: string;
  items: ContentDigestItem[];
}

/**
 * The payload of a `content.digest` notification: one person's publications
 * of `date`, a local day in `timeZone` (the workspace's), grouped by brand.
 * `projectIds` are the brands' projects, for the bell to hide the row from
 * someone who has since lost one of them.
 */
export interface ContentDigestPayload {
  date: string;
  timeZone: string;
  total: number;
  notApproved: number;
  brands: ContentDigestBrand[];
  projectIds: string[];
}

/* ─────────────────────────────── AI in the editor (plan 2026-12-24-004, U2) ─────────────────────────────── */

/**
 * What a person may ask for in the editor: a text from an idea or a few
 * words, a shorter one, one in the brand's tone, one fit for the network.
 */
export const CONTENT_WRITING_ACTIONS = ['draft', 'shorten', 'tone', 'adapt'] as const;
export type ContentWritingAction = (typeof CONTENT_WRITING_ACTIONS)[number];

/**
 * POST /content/suggestions and /content/writing-brief. The text comes with
 * the request: the composer has no publication yet, and a card may hold
 * changes nobody saved. The account names the brand and the network.
 */
export const contentWritingInputSchema = z.object({
  action: z.enum(CONTENT_WRITING_ACTIONS),
  accountId: idSchema,
  parts: z.array(contentItemPartSchema).max(100).default([]),
  /** draft: what it should be about, in the person's own words. */
  about: z.string().trim().max(4000).optional(),
  /** draft: an idea of the same brand to write from. */
  ideaId: idSchema.nullable().optional(),
}).superRefine((v, ctx) => {
  const written = v.parts.some((p) => p.body.trim());
  if (v.action === 'draft' ? !written && !v.about && !v.ideaId : !written) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['parts'],
      message: v.action === 'draft' ? 'Say what to write about: about, ideaId or some text' : 'There is no text to rewrite yet',
    });
  }
  // The whole of it goes into one prompt.
  if (v.parts.reduce((n, p) => n + p.body.length, 0) > 60_000) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['parts'], message: 'The text is too long to rewrite at once' });
  }
});
export type ContentWritingInput = z.infer<typeof contentWritingInputSchema>;
