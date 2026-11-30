/**
 * The content plan's filters and view, as the URL carries them and as a
 * saved view stores them (plan 2026-11-30-001, R11). The URL is the one
 * source: a filter set from the bar, a saved view applied, or a link pasted
 * by a colleague all read the same way.
 */
import { CONTENT_ITEM_STATUSES, CONTENT_ITEM_TYPES, type ContentItemStatus, type ContentItemType } from '@ordi/shared';
import { parseDay, toDayValue } from '../../lib/dates';
import { CALENDAR_MODES, type CalendarMode } from './schedule';

export interface PlanFilters {
  brandId?: string;
  networkId?: string;
  accountId?: string;
  rubricId?: string;
  assigneeId?: string;
  status: ContentItemStatus[];
  type: ContentItemType[];
}

/** The single-value filters, in the order the bar shows them. */
export const SINGLE_FILTERS = ['brandId', 'networkId', 'accountId', 'rubricId', 'assigneeId'] as const;
type SingleKey = (typeof SINGLE_FILTERS)[number];

/** URL parameter of each filter: short, as people read and paste them. */
const PARAM: Record<SingleKey | 'status' | 'type', string> = {
  brandId: 'brand', networkId: 'network', accountId: 'account', rubricId: 'rubric', assigneeId: 'assignee', status: 'status', type: 'type',
};

const list = <T extends string>(raw: string | null, allowed: readonly T[]): T[] =>
  (raw ?? '').split(',').map((s) => s.trim()).filter((s): s is T => (allowed as readonly string[]).includes(s));

export function filtersFromParams(sp: URLSearchParams): PlanFilters {
  const f: PlanFilters = { status: list(sp.get(PARAM.status), CONTENT_ITEM_STATUSES), type: list(sp.get(PARAM.type), CONTENT_ITEM_TYPES) };
  for (const k of SINGLE_FILTERS) {
    const v = sp.get(PARAM[k]);
    if (v) f[k] = v;
  }
  return f;
}

/** A copy of `sp` with the filters written in; empty ones are taken out. */
export function withFilters(sp: URLSearchParams, f: PlanFilters): URLSearchParams {
  const out = new URLSearchParams(sp);
  for (const k of SINGLE_FILTERS) {
    if (f[k]) out.set(PARAM[k], f[k]!);
    else out.delete(PARAM[k]);
  }
  for (const k of ['status', 'type'] as const) {
    if (f[k].length) out.set(PARAM[k], f[k].join(','));
    else out.delete(PARAM[k]);
  }
  return out;
}

export function activeFilterCount(f: PlanFilters): number {
  return SINGLE_FILTERS.filter((k) => !!f[k]).length + (f.status.length ? 1 : 0) + (f.type.length ? 1 : 0);
}

/** The filters as GET /content/items takes them. */
export function filtersQuery(f: PlanFilters): Record<string, string | undefined> {
  return {
    brandId: f.brandId, networkId: f.networkId, accountId: f.accountId, rubricId: f.rubricId, assigneeId: f.assigneeId,
    status: f.status.length ? f.status.join(',') : undefined,
    type: f.type.length ? f.type.join(',') : undefined,
  };
}

export function modeFromParams(sp: URLSearchParams): CalendarMode {
  const m = sp.get('mode');
  return (CALENDAR_MODES as readonly string[]).includes(m ?? '') ? (m as CalendarMode) : 'month';
}

export function anchorFromParams(sp: URLSearchParams, today: Date): Date {
  return parseDay(sp.get('date')) ?? today;
}

/** What a saved view of the plan stores: the filters and the view mode. */
export interface PlanViewState { filters: PlanFilters; mode: CalendarMode }

/** The body `POST /saved-views` takes: `entityType` content_item, the mode inside the filters. */
export function savedViewBody(name: string, s: PlanViewState) {
  return {
    entityType: 'content_item',
    name,
    // The saved-view layouts are the task views; the plan's mode rides in the filters.
    layout: s.mode === 'list' ? 'list' : 'calendar',
    filters: { ...s.filters, mode: s.mode },
    isShared: false,
  };
}

/** A saved view read back into URL parameters; the date stays where the reader is. */
export function paramsFromSavedView(sp: URLSearchParams, stored: Record<string, unknown> | null | undefined): URLSearchParams {
  const raw = stored ?? {};
  const str = (k: string) => (typeof raw[k] === 'string' && raw[k] ? (raw[k] as string) : undefined);
  const arr = (k: string) => (Array.isArray(raw[k]) ? (raw[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []);
  const f: PlanFilters = {
    brandId: str('brandId'), networkId: str('networkId'), accountId: str('accountId'), rubricId: str('rubricId'), assigneeId: str('assigneeId'),
    status: arr('status').filter((s): s is ContentItemStatus => (CONTENT_ITEM_STATUSES as readonly string[]).includes(s)),
    type: arr('type').filter((s): s is ContentItemType => (CONTENT_ITEM_TYPES as readonly string[]).includes(s)),
  };
  const out = withFilters(sp, f);
  const mode = str('mode');
  if (mode && (CALENDAR_MODES as readonly string[]).includes(mode)) out.set('mode', mode);
  return out;
}

export const dayParam = (d: Date): string => toDayValue(d);
