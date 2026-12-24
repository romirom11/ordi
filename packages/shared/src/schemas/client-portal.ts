/** The client portal: its settings, and the page the client opens (PRD §11.8). */
import { z } from 'zod';
import { DOC_LANGUAGES } from '../constants';
import { idSchema } from './common';
import { dateOnlySchema } from './crm';

/** What can be on the page, each switched on its own. Status, milestones and hours are of the projects chosen. */
export const CLIENT_PORTAL_SECTIONS = ['decisions', 'invoices', 'status', 'milestones', 'hours', 'content'] as const;
export type ClientPortalSection = (typeof CLIENT_PORTAL_SECTIONS)[number];
/** What a portal shows until somebody chooses more. */
export const CLIENT_PORTAL_DEFAULT_SECTIONS: readonly ClientPortalSection[] = ['decisions', 'invoices'];
export const CLIENT_NOTE_MAX = 600;

/** What is left out stays as it is. */
export const clientPortalChangeSchema = z.object({
  enabled: z.boolean().optional(),
  sections: z.array(z.enum(CLIENT_PORTAL_SECTIONS)).max(CLIENT_PORTAL_SECTIONS.length).optional(),
  /** All of the projects shown; [] shows none. */
  projectIds: z.array(idSchema).max(100).optional(),
  /** null: the language of the client's browser. */
  language: z.enum(DOC_LANGUAGES).nullable().optional(),
  /** The last day the link works. */
  endsOn: dateOnlySchema.optional(),
});
export type ClientPortalChange = z.infer<typeof clientPortalChangeSchema>;

export const clientNoteSchema = z.object({ note: z.string().trim().max(CLIENT_NOTE_MAX).nullable() });

/** A client's portal as its team sees it. */
export interface ClientPortalView {
  /** Null, with the url, for who may not open all that the page opens. */
  portalToken: string | null;
  portalEnabled: boolean;
  url: string | null;
  /** Whether the link opens now: `ended` once its last day is over. */
  state: 'open' | 'off' | 'ended';
  sections: ClientPortalSection[];
  /** The client's projects this person may open. A private one is never on the page. */
  projects: { id: string; name: string; key: string; private: boolean; shown: boolean }[];
  /** How many more are on the page that this person may not open. */
  otherProjectsShown: number;
  language: (typeof DOC_LANGUAGES)[number] | null;
  endsOn: string | null;
  lastOpenedAt: string | null;
  /** With the content section on: posts in review the page cannot open, because no approval link holds them. */
  postsWithoutLink: { brand: string; posts: number }[];
}

/** How a project stands with its client's page, for the project's own page. */
export interface ClientNoteView {
  /** On a page the client can open now. */
  shown: boolean;
  note: { text: string; at: string } | null;
  /** Whether a note is on that page: it stands beside how the project goes, and is not there while that is off. */
  noteShown: boolean;
  canWrite: boolean;
  /** The client whose settings show it, for those who may open them. */
  settingsOf: string | null;
}

/**
 * The page itself: all that leaves for whoever holds the link. Every field is
 * here because the client may read it; nothing is added by spreading a row.
 */
export interface ClientPage {
  language: (typeof DOC_LANGUAGES)[number] | null;
  company: string;
  workspace: { name: string; logo: string | null };
  decisions: {
    kind: 'quote' | 'change_order'; number: string;
    /** What it is about: the first line of its first item, as the document itself says it. */
    about: string | null;
    /** The project a change order changes, when that project is on the page. */
    project: string | null;
    total: number; currency: string; validUntil: ClientPageDay | null; link: string | null;
  }[];
  posts: { brand: string; count: number; link: string | null }[];
  toPay: { number: string; amount: number; currency: string; dueDate: string | null; overdue: boolean; link: string | null }[];
  projects: ClientPageProject[];
  documents: {
    kind: 'quote' | 'change_order' | 'invoice'; number: string; status: string; total: number; currency: string; date: string;
    /** Which day `date` is: the client's answer, the last payment, or, when neither is known or it is something else, the issue. */
    dateOf: 'answer' | 'payment' | 'issue'; link: string | null;
  }[];
  questionsTo: string | null;
}

/** `past`: the day is over and the thing is not done. */
export interface ClientPageDay { day: string; past: boolean }

export interface ClientPageProject {
  name: string;
  status: {
    state: 'starting' | 'active' | 'paused' | 'finished' | 'closed';
    startsOn: string | null;
    /** Of the stages, so with their section on only; `next` too. */
    stages: { done: number; total: number } | null;
    next: { name: string; by: ClientPageDay | null } | null;
    finish: ClientPageDay | null;
    note: { text: string; at: string } | null;
  } | null;
  stages: { name: string; day: string | null; done: boolean }[] | null;
  /** Billable hours. */
  hours: { month: number; total: number } | null;
  requestLink: string | null;
}
