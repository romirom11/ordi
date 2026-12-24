/** Suggestion switches (R12, R13, R15): the workspace's and the person's own, stored as what they changed. */
import { getDb, schema, eq, sql } from '@ordi/db';
import {
  SUGGESTION_DAILY_LIMIT_DEFAULT, SUGGESTION_DAILY_LIMIT_MAX, SUGGESTION_FROM_HOUR_DEFAULT, SUGGESTION_TO_HOUR_DEFAULT,
  type SuggestionSettings, type SuggestionSettingsPatch, type SuggestionWorkspaceSettings, type SuggestionWorkspaceSettingsPatch,
} from '@ordi/shared';
import { err } from '../../lib/errors';
import { moduleEnabled } from '../../core/modules';
import type { SuggestionCheck } from './check';
import { checkOf } from './checks';

const { users, workspaceSettings } = schema;

type Stored = Record<string, unknown>;
const kindsOff = (v: unknown): string[] => (Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []);
const hour = (v: unknown, min: number, max: number, otherwise: number): number =>
  (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : otherwise);

export function personSettings(stored: unknown): SuggestionSettings {
  const s = (stored ?? {}) as Stored;
  return {
    enabled: s.enabled !== false,
    dailyLimit: hour(s.dailyLimit, 1, SUGGESTION_DAILY_LIMIT_MAX, SUGGESTION_DAILY_LIMIT_DEFAULT),
    fromHour: hour(s.fromHour, 0, 23, SUGGESTION_FROM_HOUR_DEFAULT),
    toHour: hour(s.toHour, 1, 24, SUGGESTION_TO_HOUR_DEFAULT),
    off: kindsOff(s.off),
  };
}

export interface WorkspaceRules extends SuggestionWorkspaceSettings {
  /** 1 Monday … 7 Sunday. */
  workingDays: number[];
}

export async function workspaceRules(): Promise<WorkspaceRules> {
  const [ws] = await getDb().db.select({ stored: workspaceSettings.suggestionSettings, workingDays: workspaceSettings.workingDays })
    .from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace'));
  const s = (ws?.stored ?? {}) as Stored;
  return {
    enabled: s.enabled !== false, off: kindsOff(s.off),
    workingDays: Array.isArray(ws?.workingDays) ? ws.workingDays as number[] : [1, 2, 3, 4, 5],
  };
}

export async function mySettings(userId: string): Promise<SuggestionSettings> {
  const [u] = await getDb().db.select({ stored: users.suggestionSettings }).from(users).where(eq(users.id, userId));
  return personSettings(u?.stored);
}

/** Whether the workspace runs this check at all: its switch and its modules. */
export async function checkRuns(check: SuggestionCheck, ws: SuggestionWorkspaceSettings): Promise<boolean> {
  if (!ws.enabled || ws.off.includes(check.kind)) return false;
  for (const m of check.modules) if (!(await moduleEnabled(m))) return false;
  return true;
}

function switched(off: string[], kinds: Record<string, boolean> | undefined): string[] {
  const next = new Set(off);
  for (const [kind, on] of Object.entries(kinds ?? {})) {
    if (!checkOf(kind)) throw err.validation(`Unknown kind of suggestion "${kind}"`, { field: 'kinds' });
    if (on) next.delete(kind); else next.add(kind);
  }
  return [...next];
}

const changed = (stored: Stored, patch: { kinds?: Record<string, boolean> }): Stored => {
  const { kinds, ...rest } = patch;
  const given = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  return { ...stored, ...given, ...(kinds ? { off: switched(kindsOff(stored.off), kinds) } : {}) };
};

export async function patchMySettings(userId: string, patch: SuggestionSettingsPatch): Promise<SuggestionSettings> {
  return getDb().db.transaction(async (tx) => {
    const [u] = await tx.select({ stored: users.suggestionSettings }).from(users).where(eq(users.id, userId)).for('update');
    const next = changed((u?.stored ?? {}) as Stored, patch);
    const read = personSettings(next);
    if (read.fromHour >= read.toHour) throw err.validation('The first hour has to be before the last one', { field: 'fromHour' });
    await tx.update(users).set({ suggestionSettings: next }).where(eq(users.id, userId));
    return read;
  });
}

export async function patchWorkspaceSettings(patch: SuggestionWorkspaceSettingsPatch): Promise<SuggestionWorkspaceSettings> {
  return getDb().db.transaction(async (tx) => {
    await tx.execute(sql`insert into workspace_settings (id) values ('workspace') on conflict do nothing`);
    const [ws] = await tx.select({ stored: workspaceSettings.suggestionSettings }).from(workspaceSettings).where(eq(workspaceSettings.id, 'workspace')).for('update');
    const next = changed((ws?.stored ?? {}) as Stored, patch);
    await tx.update(workspaceSettings).set({ suggestionSettings: next }).where(eq(workspaceSettings.id, 'workspace'));
    return { enabled: next.enabled !== false, off: kindsOff(next.off) };
  });
}
