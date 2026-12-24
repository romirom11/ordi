/**
 * What a client's page shows (PRD §11.8). Whether it is on, and its token, are
 * on the company; a portal with no row here shows invoices and quotes and has
 * no end date, as every portal did before these settings.
 */
import { pgTable, text, jsonb, timestamp, index } from 'drizzle-orm/pg-core';
import { timestamps } from './_shared';
import { companies } from './crm';
import { projects } from './projects';

export const clientPortals = pgTable('client_portals', {
  companyId: text('company_id').primaryKey().references(() => companies.id, { onDelete: 'cascade' }),
  /** [CLIENT_PORTAL_SECTIONS, …] */
  sections: jsonb('sections').notNull(),
  /** en | uk; null: the language of the reader's browser. */
  language: text('language'),
  /** The last day the link works, YYYY-MM-DD in the workspace's time zone. Null: no end. */
  endsOn: text('ends_on'),
  /** When somebody outside the team last opened it. The time and nothing else. */
  lastOpenedAt: timestamp('last_opened_at', { withTimezone: true }),
  ...timestamps,
});

/**
 * The projects chosen for a client's page. A row is a choice, not a
 * permission: the page checks the project again on every read.
 */
export const clientPortalProjects = pgTable('client_portal_projects', {
  /** One client per project, so one page. */
  projectId: text('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  companyId: text('company_id').notNull().references(() => companies.id, { onDelete: 'cascade' }),
  /** What a person wrote for the client about this project, and when. */
  note: text('note'),
  noteAt: timestamp('note_at', { withTimezone: true }),
  ...timestamps,
}, (t) => ({
  companyIdx: index('client_portal_projects_company_idx').on(t.companyId),
}));
