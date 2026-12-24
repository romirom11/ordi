/**
 * Skills (plan 2026-12-24-003, R23): an instruction saved under a name, run
 * again by that name with the access of whoever runs it.
 */
import { z } from 'zod';
import { idSchema } from './common';

export const SKILL_NAME_MAX = 80;
export const SKILL_DESCRIPTION_MAX = 200;
/** As long as an automation's instruction: a skill can become one. */
export const SKILL_INSTRUCTION_MAX = 8000;

const line = (s: string) => s.replace(/\s+/g, ' ').trim();

const fields = {
  /** One line, and never opening with the "/" the composer finds it by. */
  name: z.string().transform((s) => line(s).replace(/^\/+\s*/, '')).pipe(z.string().min(1).max(SKILL_NAME_MAX)),
  description: z.string().transform(line).pipe(z.string().max(SKILL_DESCRIPTION_MAX)),
  instruction: z.string().trim().min(1).max(SKILL_INSTRUCTION_MAX),
  shared: z.boolean(),
};

export const skillInputSchema = z.object({
  name: fields.name,
  description: fields.description.default(''),
  instruction: fields.instruction,
  shared: fields.shared.default(false),
});
export type SkillInput = z.infer<typeof skillInputSchema>;

export const skillPatchSchema = z.object({
  name: fields.name.optional(),
  description: fields.description.optional(),
  instruction: fields.instruction.optional(),
  shared: fields.shared.optional(),
  version: z.number().int(),
});
export type SkillPatch = z.infer<typeof skillPatchSchema>;

/** The version of a skill a person has read and agrees to run. */
export const skillConfirmSchema = z.object({ version: z.number().int() });

/** Why a message that runs a skill was refused, in the error's `details.reason`. */
export type SkillRefusal = 'skill_changed' | 'skill_unconfirmed';

/** The conversation a skill is drafted from. */
export const skillDraftInputSchema = z.object({ conversationId: idSchema });

/** A skill as someone who may run it, or remove it, reads it. */
export interface SkillView {
  id: string;
  name: string;
  description: string;
  instruction: string;
  /** Everyone who may use the assistant can run it; otherwise its owner alone. */
  shared: boolean;
  owner: { id: string; name: string; active: boolean };
  mine: boolean;
  /**
   * A version the caller has not read yet, which does not run until they do:
   * somebody else's, or their own that a connected app wrote. The instruction
   * is then empty for the assistant's own turn, and for any token when it is
   * somebody else's.
   */
  needsConfirm: boolean;
  /** Its owner alone. */
  canEdit: boolean;
  /** Its owner, and for a shared one whoever manages agents. */
  canDelete: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}

/** A draft being written from a conversation: nothing is saved until the person saves it. */
export interface SkillDraftView {
  id: string;
  /** waiting: Claude's own limit was reached; it goes on when that resets, or is stopped. */
  status: 'working' | 'waiting' | 'ready' | 'failed' | 'cancelled';
  draft: { name: string; description: string; instruction: string } | null;
  error: string | null;
}
