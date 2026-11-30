/**
 * The ordi assistant (plan 2026-11-28-001, R17-R28): conversations, the page
 * a message is sent from, and the workspace's assistant settings.
 */
import { z } from 'zod';
import { idSchema } from './common';

/**
 * The records a message can be sent from (R22): what "here" means in it.
 * content_item is a publication of the content plan, content_brand a brand
 * card, content_idea an idea in the idea bank.
 */
export const ASSISTANT_PAGE_ENTITY_TYPES = [
  'task', 'project', 'company', 'contact', 'deal', 'lead', 'invoice', 'quote', 'kb_page', 'employee',
  'content_item', 'content_brand', 'content_idea',
] as const;
export type AssistantPageEntityType = (typeof ASSISTANT_PAGE_ENTITY_TYPES)[number];

/** The most characters of a page label the assistant keeps. */
export const ASSISTANT_PAGE_LABEL_MAX = 200;

export const assistantPageSchema = z.object({
  entityType: z.enum(ASSISTANT_PAGE_ENTITY_TYPES),
  entityId: idSchema,
  /**
   * The record's name as the page shows it ("ORD-42 Fix the login"). A longer
   * name (a 500-character topic, a KB title) is cut to the first 200
   * characters rather than refused, so it never blocks sending a message.
   */
  label: z.string().trim()
    .transform((s) => Array.from(s).slice(0, ASSISTANT_PAGE_LABEL_MAX).join('').trimEnd())
    .nullable().optional(),
});
export type AssistantPage = z.infer<typeof assistantPageSchema>;

export const assistantMessageInputSchema = z.object({
  text: z.string().trim().min(1).max(8000),
  page: assistantPageSchema.nullable().optional(),
});
export type AssistantMessageInput = z.infer<typeof assistantMessageInputSchema>;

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
