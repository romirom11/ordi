/**
 * Content planning (plan 2026-11-30-001): brands, the networks their accounts
 * live on, accounts and rubrics. Publications come in a later unit.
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

export const contentBrandInputSchema = z.object({
  projectId: idSchema,
  ...brandCardFields,
  color: colorSchema.default('#6b7280'),
  language: brandCardFields.language.default('uk'),
}).partial({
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

export const contentAccountInputSchema = z.object({
  networkId: idSchema,
  /** The handle or page name as people know it: "@ordi_one", "Solovei". */
  handle: z.string().trim().min(1).max(200),
  url: urlSchema.nullable().optional(),
  kind: z.enum(CONTENT_ACCOUNT_KINDS).default('page'),
});
export const contentAccountPatchSchema = contentAccountInputSchema.partial().extend({
  position: z.number().int().min(0).optional(),
  /** Archived accounts stay on the publications that used them but take no new ones. */
  archived: z.boolean().optional(),
});

export const contentRubricInputSchema = z.object({
  name: nameSchema,
  /** The share of the brand's publications this rubric aims for, in percent. */
  targetShare: z.number().int().min(0).max(100).nullable().optional(),
  color: colorSchema.optional(),
});
export const contentRubricPatchSchema = contentRubricInputSchema.partial().extend({
  position: z.number().int().min(0).optional(),
  archived: z.boolean().optional(),
});
