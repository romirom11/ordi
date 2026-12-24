/**
 * The ordi assistant (plan 2026-11-28-001, R17-R28): conversations, the page
 * a message is sent from, and the workspace's assistant settings.
 */
import { z } from 'zod';
import { idSchema } from './common';

/**
 * The records a message can be sent from (R22): what "here" means in it.
 * content_item is a publication of the content plan, content_brand a brand
 * card, content_idea an idea in the idea bank, suggestion one ordi made to
 * this person ("Discuss" on its card).
 */
export const ASSISTANT_PAGE_ENTITY_TYPES = [
  'task', 'project', 'company', 'contact', 'deal', 'lead', 'invoice', 'quote', 'kb_page', 'employee',
  'content_item', 'content_brand', 'content_idea', 'suggestion',
] as const;
export type AssistantPageEntityType = (typeof ASSISTANT_PAGE_ENTITY_TYPES)[number];

/** The most characters of a page label the assistant keeps. */
export const ASSISTANT_PAGE_LABEL_MAX = 200;

const trimmed = (max: number) => z.string().trim().transform((s) => Array.from(s).slice(0, max).join('').trimEnd());

export const assistantRecordPageSchema = z.object({
  entityType: z.enum(ASSISTANT_PAGE_ENTITY_TYPES),
  entityId: idSchema,
  /**
   * The record's name as the page shows it ("ORD-42 Fix the login"). A longer
   * name (a 500-character topic, a KB title) is cut to the first 200
   * characters rather than refused, so it never blocks sending a message.
   */
  label: trimmed(ASSISTANT_PAGE_LABEL_MAX).nullable().optional(),
});
export type AssistantRecordPage = z.infer<typeof assistantRecordPageSchema>;

/** The lists and calendars a message can be sent from: "here" is what they show. */
export const ASSISTANT_VIEWS = [
  'my_tasks', 'project_tasks', 'projects',
  'crm_work', 'leads', 'deals', 'companies',
  'finance_overview', 'invoices', 'quotes', 'expenses', 'transactions',
  'content_plan', 'content_ideas', 'content_media', 'content_brands',
] as const;
export type AssistantView = (typeof ASSISTANT_VIEWS)[number];

/** The most filters of a list the assistant is told about. */
export const ASSISTANT_VIEW_FILTERS_MAX = 30;

export const assistantViewPageSchema = z.object({
  view: z.enum(ASSISTANT_VIEWS),
  /** How it is laid out: "board", "calendar", "month". */
  layout: trimmed(40).nullable().optional(),
  /** The project the list belongs to. */
  project: z.object({ id: idSchema, label: trimmed(ASSISTANT_PAGE_LABEL_MAX) }).nullable().optional(),
  /** The days a calendar shows, first and last. */
  period: z.object({ from: z.string().date(), to: z.string().date() }).nullable().optional(),
  /**
   * What narrows it, one entry per value: the filter ("status"), the value as
   * the person reads it, and its id or code. Cut like a label, never refused.
   */
  filters: z.array(z.object({
    name: trimmed(40),
    value: trimmed(ASSISTANT_PAGE_LABEL_MAX),
    key: trimmed(60).nullable().optional(),
  })).transform((list) => list.slice(0, ASSISTANT_VIEW_FILTERS_MAX)).optional(),
});
export type AssistantViewPage = z.infer<typeof assistantViewPageSchema>;

/** What the person has open: one record, or a list with its filters. */
export const assistantPageSchema = z.union([assistantRecordPageSchema, assistantViewPageSchema]);
export type AssistantPage = z.infer<typeof assistantPageSchema>;

/** The longest message a person sends, typed or spoken. */
export const ASSISTANT_MESSAGE_MAX = 8000;
export const assistantMessageInputSchema = z.object({
  text: z.string().trim().max(ASSISTANT_MESSAGE_MAX).default(''),
  page: assistantPageSchema.nullable().optional(),
  /** The skill this message runs; the text is then what the person adds for this run, and may be empty. */
  skillId: idSchema.nullable().optional(),
  /** The version the person picked: a skill edited since is not run in its place. */
  skillVersion: z.number().int().nullable().optional(),
}).refine((m) => m.text || m.skillId, { message: 'Write a message', path: ['text'] })
  .refine((m) => !m.skillId || m.skillVersion, { message: 'Say which version of the skill', path: ['skillVersion'] });
export type AssistantMessageInput = z.infer<typeof assistantMessageInputSchema>;

/** The shortest text worth searching the conversations for. */
export const ASSISTANT_SEARCH_MIN = 2;

/** How far the owner has read: the last answer that was on their screen. */
export const assistantReadInputSchema = z.object({ upTo: z.string().min(1).max(64) });

/** Words to find in the owner's conversations: their titles and messages. */
export const assistantSearchInputSchema = z.object({ q: z.string().trim().min(ASSISTANT_SEARCH_MIN).max(200) });

export const assistantConversationPatchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  archived: z.boolean().optional(),
}).refine((v) => v.title !== undefined || v.archived !== undefined, { message: 'Nothing to change' });

/**
 * The Assistant card in Settings → Agents (R25). A limit is per person and
 * month; null is no limit. Cost counts for an API key, turns for a
 * subscription, whose spend has no price per call.
 */
export const assistantSettingsInputSchema = z.object({
  enabled: z.boolean().optional(),
  monthlyTurnLimit: z.number().int().min(1).max(100_000).nullable().optional(),
  monthlyCostLimitUsd: z.number().min(0.01).max(100_000).nullable().optional(),
  version: z.number().int().optional(),
});
export type AssistantSettingsInput = z.infer<typeof assistantSettingsInputSchema>;

/**
 * Dictation (plan 2026-12-24-006, U1). The workspace's transcription is
 * OpenAI, or an address that speaks the same API.
 */
export const VOICE_PROVIDERS = ['openai', 'custom'] as const;
export type VoiceProvider = (typeof VOICE_PROVIDERS)[number];
export const VOICE_DEFAULT_MODEL = 'gpt-transcribe';

/** The longest recording the composer makes, and the largest one the API takes. */
export const DICTATION_MAX_SECONDS = 180;
export const DICTATION_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Where a transcription server may be: https, as for a custom connector, or
 * http where nobody outside can listen – this machine, or a neighbour on the
 * container network, whose name has no dots ("http://whisper:8000/v1").
 */
export function isVoiceBaseUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  // It is shown in Settings: a password in it would be too.
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === 'https:') return true;
  const host = url.hostname;
  return url.protocol === 'http:' && (host === '127.0.0.1' || host === '[::1]' || host === 'host.docker.internal' || /^[a-z0-9_-]*[a-z][a-z0-9_-]*$/i.test(host));
}

export const assistantVoiceInputSchema = z.object({
  enabled: z.boolean().optional(),
  provider: z.enum(VOICE_PROVIDERS).optional(),
  baseUrl: z.string().trim().max(500).refine(isVoiceBaseUrl, 'Use an https address; http only for this machine or a container next to ordi').nullable().optional(),
  model: z.string().trim().min(1).max(100).regex(/^[\w./:@-]+$/, 'Use the model id, such as gpt-transcribe').optional(),
  /** Left out: the stored one stays. null removes it. */
  secret: z.string().trim().min(1).max(4096).regex(/^[\x21-\x7e]+$/, 'A key has no spaces').nullable().optional(),
  /** 0 before anyone saved the settings. */
  version: z.number().int().min(0),
});
export type AssistantVoiceInput = z.infer<typeof assistantVoiceInputSchema>;

/** Why a recording has no text, or why a provider did not pass its check: `details.reason` of the API's error. */
export const TRANSCRIPTION_REASONS = [
  'voice_off', 'destination_changed', 'too_large', 'bad_type', 'hourly_limit',
  'provider_key', 'provider_limit', 'provider_model', 'provider_refused', 'provider_unreachable', 'provider_timeout',
] as const;
export type TranscriptionReason = (typeof TRANSCRIPTION_REASONS)[number];
