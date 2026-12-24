/**
 * What a check is (plan 2026-12-24-003, KD8): one file with its query, its
 * words in English and Ukrainian, its actions and its thresholds. A new check
 * is one file in checks/ and one line in checks/index.ts. The engine, the
 * card, the settings and the MCP tools know no kind by name, so nothing else
 * changes with it.
 *
 * checks/deal-won-no-project.ts is the example to copy.
 */
import type { Database } from '@ordi/db';
import type { DomainEvent, EventType, McpToolName, ModuleKey, Permission, SuggestionFieldKind, SuggestionPreview, SuggestionReason } from '@ordi/shared';

export type SuggestionLocale = 'en' | 'uk';
/** The same words in both languages. */
export type Bilingual = Record<SuggestionLocale, string>;

/** Reads only, through the connection it is given: a pass and an accept run find() inside their transaction. */
export type CheckReader = Pick<Database, 'select' | 'selectDistinct' | 'selectDistinctOn' | 'execute'>;

export interface FindInput {
  db: CheckReader;
  /** Use this, never the clock or SQL now(): the tests move it. */
  now: Date;
  /** Only these subjects, when given (an event, a read, an accept). Absent: every current match. */
  subjectIds?: readonly string[];
}

/** One thing that has not happened. `Facts` is plain JSON: dates as ISO strings, no undefined. */
export interface Match<Facts extends object> {
  subjectType: string;
  subjectId: string;
  /** Finer than the record when one record gives several suggestions, e.g. `${companyId}:EUR`. Defaults to subjectId. */
  subjectKey?: string;
  /** The project it belongs to: only someone who can open it now gets it. Null or absent: no project. */
  projectId?: string | null;
  /** The least role on that project the action needs. Defaults to viewer. */
  projectRole?: 'viewer' | 'member' | 'admin';
  /** Permissions this match needs beyond the check's own (a kind about leads and deals alike). */
  permissions?: readonly Permission[];
  /** Whose it is, in order of preference: the first who is active and has the access gets it. */
  people: readonly (string | null | undefined)[];
  facts: Facts;
  /**
   * What would be news. A dismissed or accepted suggestion stays silent until
   * this changes, so put in it only what should bring it back: the id of the
   * lead's last reply, never a count of days.
   */
  fingerprint: string;
  /** How much it matters, 0 to 100, from the one scale in scores.ts, which also says what may pass 100. */
  score: number;
}

export interface DescribeContext {
  locale: SuggestionLocale;
  /** The reader's time zone and the day it is there, YYYY-MM-DD. There is no clock here on purpose: see args. */
  timezone: string;
  today: string;
}

/** A value the person may change before the action runs ("Edit first"). */
export interface ActionField {
  key: string;
  /** text: one line. long_text: a draft. date: YYYY-MM-DD, a day in the reader's time zone. */
  kind: SuggestionFieldKind;
  label: string;
  value: string;
  /** May be left empty. Otherwise an empty value is refused. */
  optional?: boolean;
  /** What stands in brackets in `value` for the person to write themselves. Accepting is refused while it is still there. */
  fillIn?: string;
}

/** Field key -> its value, the person's edits applied. */
export type FieldValues = Readonly<Record<string, string>>;

/** Runs an MCP tool as the person who accepts. */
export interface ToolAction {
  /** Stable: the person's edits and the outcome are stored by it. */
  id: string;
  /** The button, a verb: "Create the project". */
  label: string;
  tool: McpToolName;
  /**
   * The tool's arguments. Only from facts, values and the day: the card's
   * `rev` is made of them, so anything that changes by the minute would
   * refuse every accept as out of date.
   */
  args(values: FieldValues): Record<string, unknown>;
  fields?: readonly ActionField[];
  /** What it will make or send, shown on the card before the click. */
  preview?(values: FieldValues): SuggestionPreview | null;
  /** The button opens the form instead of running: the person has to choose a value (a new deadline). */
  editFirst?: boolean;
  /** The form's button, when it says more than the card's: "Answer" opens, "Copy and record as sent" does it. */
  submitLabel?: string;
  /** The field whose text the form copies as it is sent. For what the person sends themselves; pair it with `done().copy`. */
  copyField?: string;
  /**
   * One line on what it did, and where that is. `copy`: a text the person now
   * takes elsewhere, a message ordi cannot send itself; the line has a button
   * for it. `result` is the tool's JSON answer (its text when it is not JSON).
   */
  done?(result: any, values: FieldValues): { text: string; href?: string; copy?: string };
}

/** Opens a page and decides nothing. */
export interface LinkAction {
  id: string;
  label: string;
  /** An app path. */
  href: string;
}

export type SuggestionAction = ToolAction | LinkAction;

export interface Description {
  /** One line with the client's or the record's name in it. */
  title: string;
  /** The record it is about, as an app path (record-paths.ts in @ordi/shared). */
  href: string;
  /** One or two short lines: the numbers and dates it rests on, each with a link when it is about a record. */
  reasons: readonly SuggestionReason[];
  /** One, at most two. The first is the button. */
  actions: readonly SuggestionAction[];
}

export interface SuggestionCheck<Facts extends object = any> {
  kind: string;
  /** All of them have to be on. */
  modules: readonly ModuleKey[];
  /** What its reader needs, to read what it names and to run its action. */
  permissions: readonly Permission[];
  /** Its name in the settings, and one line there on when it appears. */
  label: Bilingual;
  hint: Bilingual;
  /** Events that start a pass right away instead of within the hour, each with the ids of the subjects it touches. */
  events?: Partial<Record<EventType, (event: DomainEvent<any>) => (string | null | undefined)[]>>;
  /** One set-based query (or a fixed number of them): never a query per row. Skip what has been untouched for months. */
  find(input: FindInput): Promise<Match<Facts>[]>;
  /**
   * Every project the facts name, for a match about several: its reader has to
   * be able to open each of them, on every read and whatever its status. A
   * match about one project says so with `projectId`.
   */
  projectsOf?(facts: Facts): readonly string[];
  /** Pure: the words and the actions for facts as find() gave them. */
  describe(facts: Facts, ctx: DescribeContext): Description;
}

/** Keeps the facts' type between find() and describe(). */
export function defineCheck<Facts extends object>(check: SuggestionCheck<Facts>): SuggestionCheck {
  return check;
}

export const isLink = (action: SuggestionAction): action is LinkAction => 'href' in action;
