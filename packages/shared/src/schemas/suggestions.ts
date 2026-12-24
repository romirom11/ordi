/**
 * Suggestions (plan 2026-12-24-003): what ordi noticed has not happened, with
 * a ready action. The API writes the words, so the web app and MCP know no
 * kind by name; what they share is the shape of a card and of a decision.
 */
import { z } from 'zod';

export const SUGGESTION_STATUSES = ['open', 'snoozed', 'accepted', 'dismissed', 'resolved'] as const;
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];

/** "Later": when the suggestion competes for a place again. */
export const SUGGESTION_SNOOZES = ['tomorrow', 'in_3_days', 'next_week'] as const;
export type SuggestionSnooze = (typeof SUGGESTION_SNOOZES)[number];

/** How many places a person's day has, and the hours new ones are given out in, until they choose otherwise. */
export const SUGGESTION_DAILY_LIMIT_DEFAULT = 3;
export const SUGGESTION_DAILY_LIMIT_MAX = 10;
export const SUGGESTION_FROM_HOUR_DEFAULT = 9;
export const SUGGESTION_TO_HOUR_DEFAULT = 18;
/** At most this many of one kind among a day's places. */
export const SUGGESTION_KIND_LIMIT = 2;
/** The most of "More" a read returns; the count is always whole. */
export const SUGGESTION_MORE_MAX = 20;

export const SUGGESTION_FIELD_KINDS = ['text', 'long_text', 'date'] as const;
export type SuggestionFieldKind = (typeof SUGGESTION_FIELD_KINDS)[number];

/** A line of a card, and the record it rests on when there is one. */
export interface SuggestionReason {
  text: string;
  /** An app path. */
  href?: string;
}

/** What the action will make or send, shown before the click. */
export type SuggestionPreview =
  | { kind: 'text'; text: string }
  | { kind: 'lines'; lines: { label: string; detail?: string; value?: string }[]; total?: { label: string; value: string } };

/** A value of the action the person may change first. */
export interface SuggestionFieldView {
  key: string;
  kind: SuggestionFieldKind;
  label: string;
  /** What the action uses now: the person's edit, else ordi's own value. */
  value: string;
  edited: boolean;
  optional: boolean;
  /** A line of the draft only the person can write, as it stands there in brackets: accepting is refused while it does. */
  fillIn: string | null;
}

export interface SuggestionActionView {
  id: string;
  label: string;
  /** Set: the action only opens this app path, and nothing is accepted. */
  href: string | null;
  /** The MCP tool accepting runs; null for a link. */
  tool: string | null;
  fields: SuggestionFieldView[];
  /** The button opens the form instead of running: a value has to be chosen by the person. */
  editFirst: boolean;
  /** The form's own button, when opening the form and sending it are not the same thing. */
  submitLabel: string | null;
  /** The field whose text is copied when the form is sent: the person takes it to where they write. */
  copyField: string | null;
  preview: SuggestionPreview | null;
  /** On a connection that asks before irreversible actions, accepting it waits for the person's approval. */
  needsApproval: boolean;
  /** What it would do, as one value: accepting with the one that was read refuses if it has changed since. */
  rev: string | null;
}

export interface SuggestionOutcome {
  /** running: the call has not answered. unknown: it may or may not have run, and is never tried again by itself. */
  state: 'running' | 'done' | 'unknown';
  /** "Project ACM created." */
  text: string | null;
  /** The record it made or changed. */
  href: string | null;
  /** A text the person now sends themselves: ordi writes to no client. */
  copy: string | null;
  at: string;
}

export interface SuggestionView {
  id: string;
  kind: string;
  kindLabel: string;
  status: SuggestionStatus;
  title: string;
  /** The record it is about, as an app path. */
  href: string;
  reasons: SuggestionReason[];
  actions: SuggestionActionView[];
  /** It has one of today's places; false: it waits under "More". */
  today: boolean;
  seen: boolean;
  createdAt: string;
  snoozedUntil: string | null;
  /** Why the last try failed; the suggestion is still open. */
  error: string | null;
  outcome: SuggestionOutcome | null;
  /** A later or a not-needed can be taken back; a run action cannot. */
  canUndo: boolean;
}

export interface SuggestionList {
  /** Off for the workspace or the person: the lists are then empty. */
  enabled: boolean;
  today: SuggestionView[];
  more: SuggestionView[];
  moreTotal: number;
  /** Of today's, how many the person has not seen. */
  unseen: number;
}

export interface SuggestionKindView {
  kind: string;
  label: string;
  /** One line on when it appears. */
  hint: string;
  /** Its switch in the workspace, and the person's own. Off in the workspace wins. */
  workspaceEnabled: boolean;
  enabled: boolean;
}

/** The person's own settings, every value filled in. */
export interface SuggestionSettings {
  enabled: boolean;
  dailyLimit: number;
  fromHour: number;
  toHour: number;
  /** Kinds they switched off. */
  off: string[];
}

export interface SuggestionWorkspaceSettings {
  enabled: boolean;
  off: string[];
}

/** field key -> text; null goes back to ordi's own value. */
const editsSchema = z.record(z.string().max(64), z.string().max(20_000).nullable())
  .refine((v) => Object.keys(v).length <= 20, 'Too many fields');

export const suggestionAcceptSchema = z.object({
  /** Which action, by its id. Never guessed: accepting runs something. */
  action: z.string().min(1).max(64),
  /** The action's `rev` as it was read: refused when what it would do has changed since. */
  rev: z.string().min(1).max(64),
  edits: editsSchema.optional(),
});
export type SuggestionAcceptInput = z.infer<typeof suggestionAcceptSchema>;

export const suggestionEditSchema = z.object({
  action: z.string().max(64).optional(),
  edits: editsSchema,
  /** The action's `rev` the edit started from: refused when somebody changed it since. */
  rev: z.string().min(1).max(64).optional(),
});
export type SuggestionEditInput = z.infer<typeof suggestionEditSchema>;

export const suggestionSnoozeSchema = z.object({ until: z.enum(SUGGESTION_SNOOZES) });
export const suggestionSeenSchema = z.object({ ids: z.array(z.string().max(64)).min(1).max(50) });

/** kind -> on or off; kinds left out keep their switch. */
const kindSwitches = z.record(z.string().max(64), z.boolean());

export const suggestionSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  dailyLimit: z.number().int().min(1).max(SUGGESTION_DAILY_LIMIT_MAX).optional(),
  fromHour: z.number().int().min(0).max(23).optional(),
  toHour: z.number().int().min(1).max(24).optional(),
  kinds: kindSwitches.optional(),
});
export type SuggestionSettingsPatch = z.infer<typeof suggestionSettingsPatchSchema>;

export const suggestionWorkspaceSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  kinds: kindSwitches.optional(),
});
export type SuggestionWorkspaceSettingsPatch = z.infer<typeof suggestionWorkspaceSettingsPatchSchema>;
