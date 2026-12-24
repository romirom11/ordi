/** The scope of a quote or a project and the client's requests (plan 2026-12-24-005, U3). */
import { z } from 'zod';
import { idSchema } from './common';

export const SCOPE_LINE_KINDS = ['included', 'excluded'] as const;
export type ScopeLineKind = (typeof SCOPE_LINE_KINDS)[number];
/** As much of a line as the comparison reads (scope-prompt.ts), so no agreed word is lost on the way. */
export const SCOPE_LINE_MAX = 500;

export const scopeInputSchema = z.object({
  /** In order. An id keeps the line it names; without one the line is new. */
  lines: z.array(z.object({
    id: idSchema.optional(),
    kind: z.enum(SCOPE_LINE_KINDS),
    text: z.string().trim().min(1).max(SCOPE_LINE_MAX),
  })).max(100).default([]),
  /** Rounds of revisions; null when no number was agreed. */
  revisions: z.number().int().min(0).max(99).nullable().default(null),
});
export type ScopeInput = z.infer<typeof scopeInputSchema>;

/** PATCH /projects/:id/scope: what is left out stays. Neither lines nor a number of revisions: there is no scope any more. */
export const projectScopePatchSchema = z.object({
  lines: scopeInputSchema.shape.lines.removeDefault().optional(),
  revisions: scopeInputSchema.shape.revisions.removeDefault().optional(),
  autoCheck: z.boolean().optional(),
  version: z.number().int().optional(),
}).strict();
export type ProjectScopePatch = z.infer<typeof projectScopePatchSchema>;

export const CLIENT_REQUEST_STATUSES = ['open', 'accepted', 'change_order', 'declined'] as const;
export type ClientRequestStatus = (typeof CLIENT_REQUEST_STATUSES)[number];

/** A request written down by hand. */
export const clientRequestInputSchema = z.object({
  title: z.string().trim().max(500).default(''),
  text: z.string().trim().min(1).max(20_000),
  /** Who asked, when it is worth keeping. */
  requester: z.string().trim().max(200).nullable().optional(),
}).strict();
export type ClientRequestInput = z.infer<typeof clientRequestInputSchema>;

export const taskClientRequestSchema = z.object({ marked: z.boolean() }).strict();

/** What a person may say a request is; `unclear` only as the result of a comparison. */
export const REQUEST_ANSWERS = ['inside', 'outside', 'revision', 'not_a_request', 'unclear'] as const;
export type RequestAnswer = (typeof REQUEST_ANSWERS)[number];

export const requestDecisionSchema = z.object({
  answer: z.enum(REQUEST_ANSWERS).optional(),
  /** person: somebody decided. comparison: an agent compared it, which never replaces what a person said. */
  basis: z.enum(['person', 'comparison']).default('person'),
  /** The scope line it rests on. */
  lineId: idSchema.nullable().optional(),
  reason: z.string().trim().max(2_000).optional(),
  /** accepted: it will be done as part of what was agreed, or for free. */
  status: z.enum(['open', 'accepted', 'declined']).optional(),
  version: z.number().int().optional(),
}).strict()
  .refine((v) => v.answer !== undefined || v.status !== undefined, 'Pass answer, status or both')
  .refine((v) => v.basis === 'person' ? v.answer !== 'unclear' : v.answer !== undefined && v.answer !== 'revision' && v.status === undefined,
    'A comparison ends in inside, outside, unclear or not_a_request; a person says inside, outside, revision or not_a_request');
export type RequestDecision = z.infer<typeof requestDecisionSchema>;
