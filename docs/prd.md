# Product requirements document: ordi

Agency operations platform: CRM, projects and tasks, knowledge base, time tracking, finance. References per module: Twenty (CRM, data customisation), Plane (projects, cycles, pages, integrations), Invoice Ninja (invoices, quotes, payments, reminders). The product is built production-ready from the start, with no intermediate MVP scope: every module described here is part of the 1.0 release.

Document version: 3.2. Product name: ordi. Sections based on research into the references are summarised in Appendix A (coverage map of Plane / Twenty / Invoice Ninja / Frappe HR / Productive). Changes in 3.2: CRM split into research leads and qualified deals; Work became the main working surface; sales activities, manual playbooks, the morning digest and durable email delivery are fixed as a product and operational contract. Changes in 3.1: resolved the contradiction around Resourcing; internal projects via nullable company_id + kind (no fictitious client); full custom field mechanics (5.5); redaction and a retention policy for sensitive audit records (14.4); optimistic locking via version (not updated_at); formal RPO/RTO and PITR (19.2); full specification of outbox event delivery (3.3).

---

## 1. Goal and purpose

### 1.1. Problem

The agency's operational data is scattered across unconnected tools: clients in a CRM, tasks in a tracker, documentation in a wiki, time in a timer, invoices in billing. Consequences: context switching, duplicated data, no end-to-end picture of "client → deal → project → tasks → time → invoice → payment", brittle glue code between third-party APIs, and no way to control access end to end (who sees finance, who sees a specific project).

### 1.2. Solution

One application with one database covering seven domains:

1. **CRM**: leads, companies, contacts, the Work queue, sales activities, playbooks, deals, notes, history.
2. **Projects**: projects, tasks, cycles, relations, workflows, intake.
3. **Knowledge Base**: spaces, pages, versions, linking to projects.
4. **Time**: time tracking against tasks, rates, time billing.
5. **Finance**: quotes, invoices, payments, recurring invoices, reminders, expenses, cost and profitability.
6. **People (HR)**: employees, lifecycle, leave/absences, hiring, compensation as a cost rate.
7. **Content**: brands and their cards, accounts, rubrics, the publication plan with a person's approval, ideas, media, social touches on CRM leads (section 12a).

Plus cross-cutting concerns: RBAC, git integrations, automations on the event bus, search, notifications, audit, MCP agent.

### 1.3. Key principles

- **One API as the single contract.** The web app, the desktop app (Tauri) and the MCP agent are equal clients of one REST API. Business logic lives only in domain services.
- **Modular domains.** Each domain is self-contained: its own slice of the schema, service, endpoints, events. Cross-module interaction: FKs in the DB, the event bus, shared contracts. A new domain does not modify existing ones.
- **RBAC as a cross-cutting layer.** Permissions are checked on the backend for every request; the UI only hides what is unavailable. Access is controlled at two levels: capabilities (permissions via roles) and resources (membership in projects/spaces).
- **Agent-first.** Every action available to a human is available to an agent via the API/MCP, within the permissions of its token.
- **Customisation without migrations.** Statuses, task types, project types, deal stages, custom fields, roles, templates: everything is configured through data, not code.
- **Minimalist UX.** Dense, keyboard-driven, command palette, peek panels, no visual noise.
- **Self-hosted** on Dokploy; the only external dependencies are SMTP and S3-compatible storage.

### 1.4. Scale

Single-tenant, from one person working alone (solo mode, 14.7a) up to 50 users (including guest access), up to ~1,000 clients, ~500 projects, ~50,000 tasks, ~10,000 invoices in total. The architecture is deliberately not optimised for more: the priority is ease of maintenance.

---

## 2. Technology stack

| Layer | Technology | Rationale |
|---|---|---|
| DB | PostgreSQL 16+ | JSONB, FTS, triggers, reliability |
| ORM / migrations | Drizzle ORM + drizzle-kit | Type safety, additive migrations |
| API | Hono (Node.js 22 LTS, TS) | Lightweight, typed routes, OpenAPI |
| Validation | Zod (shared schemas in packages/shared) | A single source of truth for the API, UI and MCP |
| Auth | Better Auth | Sessions, 2FA, Drizzle integration |
| Web | React 19 + Vite + TanStack Router/Query | Standard SPA |
| UI | shadcn/ui + Tailwind | Minimalism, full control |
| Rich text | Tiptap (JSON in the DB) | Tasks, notes, KB pages, comments |
| Desktop | Tauri 2 | The same frontend, native builds |
| MCP | TypeScript MCP SDK | Agent on top of the API |
| PDF | Typst (server-side rendering) | Invoices, quotes |
| Email | Nodemailer + SMTP | Sending documents and reminders |
| Files | S3-compatible (MinIO / R2) | Attachments, PDF artefacts |
| Queue | pg-boss on top of Postgres | Reminders, recurring jobs, webhooks, email; no Redis |
| Monorepo | pnpm workspaces + Turborepo | Shared packages, one CI |
| Deployment | Docker (api, web) on Dokploy | Existing infrastructure |

**Architectural boundaries.** The technologies below are left out not because they are bad, but because at the target scale and with solo maintenance their operational cost outweighs the benefit. For each one, a review trigger and a migration path that does not break the domain modules are recorded:

| Technology | Why not now | Review trigger | Migration path |
|---|---|---|---|
| Redis | pg-boss covers queues; a hot cache is not needed at these volumes; one fewer stateful service to look after (backups, versions, monitoring) | Horizontal scaling of the API: SSE fan-out across replicas, or a need for a cache | Redis pub/sub plugs in behind the EventBroadcaster interface; the queue stays on pg-boss or migrates to BullMQ |
| Microservices | The benefit of microservices: independent release cycles for several teams; the cost: distributed debugging, contract versioning, network failure modes. A solo operator pays the full cost with none of the benefit | Several teams with independent release cycles | The modular monolith already holds the domain boundaries: a module is extracted into a service along the existing contracts |
| GraphQL | REST+OpenAPI gives a typed client through code generation; a per-route guard is simpler than field-level authz (our RBAC is centralised); MCP, webhooks and public pages are naturally RESTful | Third parties needing flexible client-side queries | A GraphQL layer on top of the same domain services |
| Separate realtime server | SSE from the API is enough for cache invalidation and notifications; a separate WS process is one more deployment and one more authorisation layer | Co-editing/presence (CRDT) or thousands of concurrent connections | A WS service on top of the event bus |
| Kubernetes | Dokploy+Docker covers a single host; k8s is an orchestration tax with no need for orchestration | Multi-host / HA requirements | Compose services map to Helm 1:1 |

### 2.1. Monorepo

```
agency-os/
├── apps/
│   ├── api/          # Hono API, domain modules, pg-boss workers
│   ├── web/          # React SPA
│   └── desktop/      # Tauri wrapper for apps/web
├── packages/
│   ├── db/           # Drizzle schema, migrations
│   ├── shared/       # Zod schemas, types, permissions catalogue, constants
│   └── mcp/          # MCP server (API client)
├── docker/
└── turbo.json
```

---

## 3. Overall architecture

### 3.1. Layers

```
┌──────────┐ ┌───────────────┐ ┌───────────┐ ┌─────────────────┐
│ Web SPA  │ │ Desktop(Tauri)│ │ MCP agent │ │ Git providers   │
└────┬─────┘ └──────┬────────┘ └─────┬─────┘ │ (inbound hooks) │
     └──────────────┼────────────────┘       └───────┬─────────┘
                    ▼                                ▼
          ┌───────────────────────────────────────────────┐
          │              REST API (Hono)                  │
          │  auth → RBAC guard → validation → route       │
          └──────────────────────┬────────────────────────┘
                                 ▼
     ┌────────────────────────────────────────────────────┐
     │                 Domain modules                     │
     │ core │ crm │ projects │ kb │ time │ finance │ integ│
     └──────────────────────┬─────────────────────────────┘
                            ▼
                 ┌─────────────────────┐        ┌─────────┐
                 │ Drizzle → Postgres  │◄──────►│ pg-boss │
                 └─────────────────────┘        │ workers │
                                                └─────────┘
```

Layer rules (mandatory):

1. Clients contain no business logic and are not a source of permissions: RBAC lives on the backend, the UI only displays.
2. A domain module does not import another module's service directly: interaction goes through FKs, the event bus or read contracts in shared.
3. SQL only in domain services, via Drizzle.
4. Every route declares a required permission; every service method that works with a restricted-access resource calls a resource check (see section 4).

### 3.2. Domain module structure

```
projects/
├── schema.ts        # domain tables
├── service.ts       # business logic
├── access.ts        # domain resource checks (canAccessProject etc.)
├── routes.ts        # thin routes: guard → validation → service
├── events.ts        # published/subscribed events
├── automations.ts   # event handlers (e.g. git → status)
└── *.test.ts
```

### 3.3. Event bus (outbox)

An event is published in the same transaction as the data change (the `events` table): the event and the change are committed atomically, so an event cannot be lost when the data write succeeds. A separate worker (relay) reads unpublished events and hands them to handlers via pg-boss. A typed event catalogue lives in shared: each event carries `type`, `aggregate_type`, `aggregate_id` (e.g. project:KLD), `payload`, `occurred_at`.

**Delivery guarantee: at-least-once, not exactly-once.** The consequence is mandatory: all handlers are idempotent. Deduplication via the `processed_events (consumer, event_id)` table: before processing, a consumer checks whether it has already processed this event_id; a repeated delivery becomes a no-op. This is the baseline protection against reprocessing, rather than relying on "exactly once".

**Retry and dead-letter:** a failed handling attempt is retried with exponential backoff (e.g. 5 attempts: ~10s, 1min, 5min, 30min, 2h). Once the attempts are exhausted, the event moves to a dead-letter state (it is not lost), the error is logged and an alert is raised in monitoring. A poison event does not block the queue for others.

**Manual replay:** the admin area (audit.read + settings.manage) shows the dead-letter queue with error details; the replay action returns the event to processing (after the code/data has been fixed). An already processed event can also be re-run (e.g. after a handler bug fix): this is done by resetting the corresponding record in processed_events, a deliberate admin operation.

**Event ordering:** there is no global total order (it is expensive and not needed). Per-aggregate ordering is guaranteed: events with the same `aggregate_id` are processed strictly sequentially (serialised by aggregate key), different aggregates in parallel. Handlers do NOT rely on ordering across different aggregates. At agency scale, serialisation within an aggregate has no effect on throughput. (A cross-aggregate global order is deliberately not guaranteed; recorded in the trade-offs, 22.)

Key events: `deal.stage_changed`, `deal.won`, `project.completed`, `task.created`, `task.status_changed`, `task.assigned`, `comment.mentioned`, `cycle.completed`, `page.published`, `time.entry_created`, `quote.accepted`, `invoice.sent`, `invoice.viewed`, `invoice.overdue`, `payment.recorded`, `git.pr_opened`, `git.pr_merged`, `pull_request.opened`, `pull_request.updated`, `pull_request.merged`, `pull_request.closed`, `pull_request.ci_failed`, `pull_request.ready_for_review`, `pull_request.reviewed`, `employee.onboarded`, `employee.exited`, `leave.requested`, `leave.decided`, `applicant.hired`.

`invoice.overdue` comes from its own daily sweep: once per overdue spell of an open invoice (sent, viewed or partially paid, past its due date), whatever the reminder rules and even with reminders paused. A spell ends when the invoice is paid or canceled, its due date moves ahead or a payment is recorded; the next one is announced again. Invoices already overdue when this sweep arrived (migration `0062`) are marked as announced, so an upgrade sends no burst of events. A bulk task edit publishes `task.updated` for each task it changed and for none already as asked; a bulk edit that names nothing to change is refused with 400.

Consumers: notifications, activity log, automations (section 13.3), external webhooks (the same retry/DLQ mechanics), SSE.

### 3.4. Realtime

SSE endpoint `/api/v1/stream`: the server pushes events filtered by the user's permissions (an event about a private project goes only to its members). The frontend invalidates the TanStack Query cache. Edit conflicts: optimistic locking via a separate monotonic numeric `version` field (int, starts at 1, incremented by a DB trigger on every UPDATE, independent of the clock). The client sends the version it knows with the mutation; a mismatch → 409 with the entity's current state for reloading. `updated_at` remains purely for display and sorting, never for concurrency control. Collaborative cursors/CRDT are not implemented: simultaneous editing of the same rich-text field is resolved by a "someone is editing" lock (an advisory lock for 60 s with a heartbeat) for KB pages and task descriptions.

---

## 4. RBAC: access model

A cross-cutting layer. It is designed before the domains, because all domains depend on it.

### 4.1. Two-level model

**Level 1: Permissions (what a user can do).** The permissions catalogue is fixed in code (shared); roles are configurable sets of permissions. A user has exactly one global role.

**Level 2: Resource access (which objects they can access).** Certain resources have their own access lists: projects (private/workspace) and KB spaces (private/workspace). Access to child entities is inherited from the resource: tasks, comments, time and pages are visible only to those who have access to the project/space.

The final authorisation rule for a request:

```
allowed = hasPermission(user.role, required_permission)
       AND (resource is unrestricted OR isResourceMember(user, resource))
```

### 4.2. Permissions catalogue

Format `domain.action`. The full catalogue (versioned in shared; the role editor UI is rendered from it):

| Domain | Permissions |
|---|---|
| crm | `crm.read`, `crm.write`, `crm.delete`, `crm.export` |
| deals | `deals.read`, `deals.write`, `deals.delete` |
| projects | `projects.read` (see workspace projects), `projects.create`, `projects.write` (settings of projects where the user is a member with the admin role), `projects.delete`, `projects.export` |
| kb | `kb.read`, `kb.write`, `kb.manage_spaces` |
| time | `time.track` (track your own time), `time.read_all` (see other people's time), `time.manage` (edit other people's entries, rates) |
| finance | `finance.read`, `finance.write` (creating/editing documents), `finance.send`, `finance.payments` (recording payments), `finance.delete`, `finance.settings` (tax rates, numbering, reminders), `finance.export`, `finance.read_costs` (cost, profitability, payroll in the ledger, expenses and subscriptions) |
| people | `people.read`, `people.read_sensitive`, `people.read_compensation`, `people.write`, `people.manage_leave`, `people.approve_leave`, `people.recruit` |
| integrations | `integrations.manage` |
| agents | `agents.manage` (Claude and Codex access, agents, their connectors and limits, the assistant's settings), `assistant.use` (the ordi assistant, §16.3) |
| settings | `settings.manage` (business details, templates, custom fields, types), `users.manage`, `roles.manage`, `audit.read` |

Security rule: an unknown permission = denied. Read is not implied by write: the sets are explicit.

### 4.3. Roles

Tables `roles` (id, name, description, is_system) and `role_permissions` (role_id, permission). System roles (not editable, is_system=true):

- **Owner**: all permissions; the last Owner cannot be removed.
- **Admin**: everything except managing Owners.

Preconfigured editable roles (seeded; an admin can change them or create their own through the role editor UI: a domain × action matrix):

- **Manager**: everything in crm/deals/projects/kb/time, including read_all; finance read+write+send without settings/delete.
- **Member**: crm.read, deals.read/write, projects.read/create, kb.read/write, time.track. Does not see finance at all: the section is absent from navigation, the endpoints return 403, financial fields (the deal amount is visible, but the "Invoices" tab in a project/client is hidden).
- **Finance**: crm.read, finance.* in full (including read_costs), projects.read, time.read_all (for time billing and cost), people.read_compensation granted selectively.
- **HR**: people.* in full, except read_compensation (granted separately and selectively); projects.read for onboarding tasks.
- **Guest** (external: a contractor or a client): no global permissions apart from implicit ones; sees only the projects and KB spaces they have been added to as a member, and within them: tasks read/write (configured on the membership), comments, their own time entries. CRM, deals, finance, people and settings are entirely unavailable.

`assistant.use` is in every preset human role except Guest; removing it from a role switches the assistant off for that role.

### 4.4. Resource access

**Projects.** `projects.visibility`: `workspace` (everyone with projects.read) or `private` (members only). Table `project_members` (project_id, user_id, role: admin | member | viewer, can_write_tasks bool for the guest nuance). Membership roles:

- **admin**: project settings (workflow, types, members, git linking), everything to do with tasks.
- **member**: creating/editing tasks, comments, time.
- **viewer**: read-only.

A guest always interacts only through membership. The project creator automatically becomes an admin.

`workspace` is exactly the "unrestricted" case from rule 4.1, so on such a project the level is set by the role's permissions themselves: `projects.read` → viewer, `projects.write` → admin (and therefore everything a member can do). Membership is needed for `private` and for granting access narrower than the role. `projects.read` remains the floor: without it the project does not get into `accessibleProjectIds` and therefore does not open – what is visible in the list and what opens always match.

**KB spaces.** `kb_spaces.visibility`: workspace | private; `space_members` (space_id, user_id, role: editor | viewer). A space linked to a project inherits the effective role on the project (project admin → editor, member → editor, viewer → viewer) plus its own additional members. As with projects, on a `workspace` space the level comes from permissions: `kb.read` → viewer, `kb.write` → editor.

A level that is missing on a resource the user can see is a 403 with an explanation, not a 404: 404 is reserved for resources outside the user's visibility (no leaking of existence).

Resource access applies everywhere a row belongs to a project or space, not only in the project lists themselves: the home activity feed and a specific entity's trail (`/audit/entity/:type/:id`), "my tasks", Resourcing allocations and KB page search are filtered through `accessibleProjectIds` / `accessibleSpaceIds`. A domain permission answers the question "can this role see task activity at all", but not "for which tasks" – so both checks are mandatory. The exception is `audit.read`: seeing everything is its purpose.

**Finance.** There are no resource lists: access is controlled solely by permissions (finance.*). Rationale: finance is either trusted entirely or hidden entirely; per-client financial access is not implemented (trade-off in section 22).

**CRM.** Likewise: permission level, without per-record ACLs. The owner field on a company/deal is organisational, not restrictive.

### 4.5. Enforcement mechanics

1. Auth middleware resolves the user (session or API token) → `ctx.user`.
2. RBAC middleware loads the role's permission set (in-process memory cache, invalidated by the `role.updated` event).
3. Routes declare the permission declaratively: `guard('finance.read')`. A missing declaration fails a CI test (lint rule: every route has a guard or an explicit `public()`).
4. For resource entities the service calls `access.assertProject(user, projectId, minRole)`; lists are built via `accessibleProjectIds(user)` (one cached query per request).
5. API tokens have their own scope: a subset of the token owner's permissions (you cannot issue a token wider than your own role) plus a read_only flag.
6. The UI receives the permission set and memberships in `/api/v1/me` and hides unavailable sections/actions; the server remains the source of truth.
7. Every 403 denial is written to the audit log with the required permission: this makes debugging roles easier.

### 4.6. Management UI

Settings → Roles: list of roles, permissions matrix editor, user count per role. Settings → Users: invite with a role, change role, deactivate. Project → Settings → Access: visibility, members, membership roles. KB space → Access: likewise.

---

## 5. Data model

### 5.1. Relationship core

```
                        users ──< project_members >── projects >── companies <── contacts
                          │              │               │  │          │
roles ──< role_permissions│              │      cycles ──┘  │          ├─< deals >── deal_stages
                          │              │        │         │          ├─< notes
   task_assignees >───────┤            tasks ─────┴─────────┤          └─< invoices ──< invoice_items
        │                 │             │ │ │               │               │   ▲
      tasks ──────────────┼─────────────┘ │ └< task_relations              │   └── quotes ──< quote_items
        │                 │               └──< comments     │              └─< payments
        ├─< time_entries ─┘                                 │
        ├─< git_links                    kb_spaces ─────────┘ (project_id nullable)
        └─< task_labels >── labels          └──< kb_pages (tree) ──< kb_page_versions
```

### 5.2. Cross-cutting conventions

- PK: ULID. All tables: `created_at`, `updated_at`, `created_by` (nullable for system records).
- **Concurrency:** all editable business entities have a `version INTEGER NOT NULL DEFAULT 1` field, incremented by a DB trigger on every UPDATE. This is the source of optimistic locking (3.4), not `updated_at`.
- Soft delete: `deleted_at` on business entities; a trash bin in settings; hard delete only by Owner/Admin.
- Custom fields: `custom_fields JSONB` on companies, contacts, deals, projects, tasks, invoices, quotes, employees, applicants + the `custom_field_definitions` registry. Full mechanics (indexing, filtering, sorting, type changes, dashboards): subsection 5.5.
- Money: NUMERIC(14,2); currency as an ISO code on the document.
- Ordering: `position` NUMERIC, fractional indexing.
- FTS: tsvector columns with triggers on companies, contacts, projects, tasks, kb_pages, invoices(number), quotes(number); trigram indexes on numbers.

### 5.3. Tables by domain

**core:** users (email, name, role_id, avatar, timezone, locale, is_active), sessions/accounts/verifications (Better Auth), api_tokens (user_id, name, hash, scopes JSONB, read_only, last_used_at, revoked_at), roles, role_permissions, custom_field_definitions (entity_type, key, label, type: text/number/date/select/multiselect/checkbox/url/user, options, required, position, show_in_list, is_sortable, indexed), activity_log (entity_type, entity_id, actor_id, actor_type: user|agent|system|integration, action, diff JSONB – with redaction of sensitive fields, see 14.4, sensitivity: normal|sensitive for the retention policy), notifications (user_id, type, dedupe_key, entity_ref, payload, read_at, emailed_at), email_deliveries (idempotency_key, to, subject, body/html, status: pending|sending|sent|dead|canceled, attempts, next_attempt_at, sent_at, last_error, invoice_id and stated for a payment reminder), events (outbox: type, aggregate_type, aggregate_id, payload, occurred_at, published_at), processed_events (consumer, event_id – processing deduplication), attachments (entity_type, entity_id, file_key, filename, size, mime), saved_views (user_id nullable for shared views, entity_type, name, filters JSONB, sort, layout, is_shared), webhook_subscriptions (url, secret, event_types[], active), webhook_deliveries (log with retry status, attempt, next_retry_at, status: pending/delivered/failed/dead), dashboards (owner_id, name, visibility: private|workspace), dashboard_widgets (dashboard_id, widget_type, source, config JSONB: filters/groupby/metric, layout: x/y/w/h).

**crm:** companies (name, domain, status: lead/active/paused/archived, owner_id, billing_email, address JSONB, default_currency, payment_terms_days, portal_token, custom_fields), client_portals (company_id, sections, language, ends_on, last_opened_at), client_portal_projects (project_id, company_id, note, note_at), contacts (company_id, first/last name, email, phone, position, is_primary, custom_fields), leads (company_id, contact_id?, title, product, status, score, signal/evidence/fit/timing, sources, suggested_channel, opener, caution, nurture_until, owner_id, source links), deal_stages (name, position, probability, is_won, is_lost), deals (company_id, source_lead_id?, title, stage_id, amount nullable, currency, expected_close_date, owner_id, lost_reason, custom_fields), sales_activities (exactly one lead_id/deal_id, company_id, contact_id?, type, status, channel, subject, context, outcome, due_at, owner_id, message_template_id?, sequence links), sales_message_templates, sales_sequences, sales_sequence_steps, sales_sequence_enrollments, sales_digest_runs (user_id + local_date), notes (company_id, contact_id?, lead_id?, deal_id?, body JSON, pinned).

**projects:** project_budgets (project_id, one per project; period total|month, amount+currency and/or hours, hours_period when the hours are counted for another period than the money), project_types (name, icon, color), project_templates (name, definition JSONB: statuses, task types, default labels, KB space, saved views), projects (company_id nullable, kind: client|internal, name, key, project_type_id?, template_source_id?, status: active/paused/completed/archived, visibility, lead_id, start_date, target_date, description, settings JSONB: estimate_unit hours|points, custom_fields, version), project_members, task_statuses (project_id, name, category: backlog/todo/in_progress/done/canceled, color, position, is_default), task_types (project_id nullable = workspace level, name, icon, color, position), tasks (project_id, number, title, description JSON, status_id, type_id?, priority: none/low/medium/high/urgent, parent_id, due_date, start_date, estimate NUMERIC, cycle_id?, position, custom_fields), task_assignees, task_relations (task_id, related_task_id, type: blocks/duplicates/relates; blocked_by is stored as the inverse of blocks), labels (workspace level: name, color, scope: task|project – separate vocabularies for tasks and projects), task_labels, project_labels, comments (task_id, author_id, body JSON, edited_at), cycles (project_id, name, start_date, end_date, status: upcoming/active/completed, goal), cycle_snapshots (cycle_id, date, open_count, open_estimate), task_drafts (user_id, project_id?, payload JSONB), task_links (task_id, url, title), task_templates (project_id nullable = workspace, name, definition JSONB: fields + subtasks), recurring_tasks (project_id, template_id, frequency/cron, next_run, active), intake_items (project_id, source: form/email, requester_name, requester_email, title, description, attachments, status: pending/accepted/declined, decline_reason, created_task_id), intake_settings (project_id, form_token, form_enabled, mailbox JSONB encrypted).

**kb:** kb_spaces (name, icon, project_id nullable, visibility, position), space_members, kb_pages (space_id, parent_id, title, body JSON, icon, position, is_template, published bool, visibility: public|private, locked_by/locked_at), kb_page_comments (page_id, author_id, body JSON), kb_page_versions (page_id, body JSON, title, version_no, author_id, created_at), kb_page_links (page_id, target_type: page/task/company, target_id) for backlinks.

**time:** time_entries (task_id, user_id, project_id denormalised, started_at, duration_seconds, note, billable bool, hourly_rate NUMERIC snapshot of the client rate, cost_rate NUMERIC snapshot of the hourly cost from compensation+overhead at the time of the entry, invoice_item_id nullable = what it was billed on), project_rates (project_id, user_id nullable = project default, hourly_rate, currency).

**finance:** number_sequences (doc_type, period_key, last_value; atomically, FOR UPDATE), tax_rates (name, rate_percent), quotes (kind: quote|change_order, company_id, project_id?, deal_id?, number, status: draft/sent/viewed/accepted/declined/expired, currency, issue_date, valid_until, subtotal, tax_total, total, public_token, accepted_at, converted_invoice_id, custom_fields; a change order's own: hours, show_hours, deadline_days, new_end_date, tasks JSONB, request_id, applied_at, moved_end), quote_items, change_order_tasks (task_id, quote_id), invoices (company_id, project_id?, quote_id?, number, status: draft/sent/viewed/partially_paid/paid/canceled, is_overdue computed, currency, issue_date, due_date, discount_type/value, subtotal, tax_total, total, amount_paid, notes, terms, public_token, sent_at, reminders_paused bool, language uk|en, custom_fields), invoice_items (description, quantity, unit_price, tax_rate_id?, amount, position, source: manual|time|quote), payments (invoice_id, amount, currency, date, method, reference, notes), recurring_invoices (company_id, project_id?, frequency, next_issue_date, items_template JSONB, auto_send, last_invoice_id, status, version), credit_notes (invoice_id, amount, reason, date), expenses (company_id?, project_id?, category_id, amount, currency, date, description, attachment_id), expense_categories, reminder_rules (offset_days signed, template_id, active), email_templates (type, subject, body with placeholders), reminder_log (invoice_id, rule_id, sent_at).

**integrations:** git_connections (provider: github/gitlab/gitea, installation/credentials JSONB encrypted, webhook_secret, installation_id + account_login for the GitHub App, status: connected/revoked/suspended), git_repositories (connection_id, external_id, full_name, default_branch), project_repositories (project_id, repository_id), git_links (task_id, repository_id, type: branch/commit/pr/mr, external_ref, title, url, state: open/merged/closed, author, updated_at), git_automation_rules (project_id, trigger: pr_opened/pr_merged/pr_closed/branch_created, target_status_id), git_pull_requests (one row per repository and number: title, url, state: open/merged/closed, draft, head branch, commit and repository, is_fork, repo_public (null = unknown), base branch, author, head_run_id, opened_run_id, decision_asked_at, ci_failed_sha, forge_updated_at), git_pull_request_tasks (pull_request_id, task_id), git_failed_commits (repository_id, sha, failed_at; kept 30 days), code_review_settings (project_id, agent_user_id, review_enabled, ci_enabled, max_changed_lines, monthly_budget_usd, max_run_usd, instructions, version), pull_request_reviews (pull_request_id, project_id, head_sha, trigger: auto|manual, status: queued/running/done/skipped/failed, reason, summary, findings JSONB, comparison JSONB, posted_url, run_id, task_run_id, follow_up: waiting/sent/needs_person/not_sent (null = nothing to send), follow_up_reason, follow_up_run_id, follow_up_asked_by; at most one active per pull request), pull_request_builds (one row per pull request and failed commit: project_id, head_sha, status: waiting/queued/running/done/sent/skipped/failed, reason, due_at, attempts, agent_user_id, run_id, checks JSONB, report JSONB, task_commented_at, follow_up, follow_up_reason, follow_up_run_id).

**content:** content_networks (kind, name, char_limit, size_presets), content_brands (project_id, name, colour, language, the card: positioning, audience, tone, bans, never-mention, number rules), content_brand_facts, content_accounts (brand_id, network_id, handle, url, kind), content_rubrics (brand_id, name, target_share), content_items (brand_id, account_id, type, status, paused_from, publish_at + timezone, topic, blocker, sources, target_url, published_url, assignee_id, rubric_id, idea_id, sibling_of, external_key, returned, version), content_item_parts, content_item_versions, content_item_approvals (snapshot JSONB, snapshot_hash, item_version), content_item_comments (kind: comment|review), content_ideas, content_assets, content_asset_versions, content_item_assets, content_channels (account_id, kind, encrypted token, chat), content_deliveries (one per approval), content_review_links (brand_id, token hash and encrypted token, expires_at, revoked_at), content_review_link_items, content_digest_runs (user_id + local_date). Section 12a.

### 5.4. Fixed cardinalities (the most expensive decisions)

- **project N–1 company, nullable + `kind: client | internal`.** A client project has a company_id and kind=client. An internal project has company_id=NULL and kind=internal (no fictitious client). `kind` (not the presence of company_id) is the canonical flag for filters, permissions and reports; a NULL company_id simply reflects the absence of a client. Consequences, stated explicitly: CRM lists, aging and profitability revenue operate only on kind=client (internal never leaks into client reports); cost analytics (11.10) counts kind=internal projects as pure cost with no revenue (exactly what overhead accounting needs: internal time is non-billable cost). An invoice cannot be linked to an internal project (validation: invoice.project_id must point to kind=client).
- **project 1–N tasks; there are no project-less tasks.** Day-to-day operations and tasks not tied to client work live in an internal project (e.g. "Inbox" or "Operations"), which is an ordinary kind=internal project without a company_id, not a special-case exception.
- task parent_id: subtask tree, at most 5 levels (checked by the service).
- task N–N users (assignees); task N–N labels; task N–N tasks (relations).
- invoice N–1 company, N–1 project (nullable), N–1 quote (nullable); there is no payment N–N: payment N–1 invoice, partial payments as a list of payments.
- contact N–1 company (a person at two clients = two records; trade-off in 22).
- kb_space N–1 project (nullable: workspace spaces exist without a project).

### 5.5. Custom fields: mechanics

Custom fields are stored in `custom_fields JSONB` on the entity, and their schema (type, options, flags) in the `custom_field_definitions` registry. JSONB was chosen for flexibility without migrations, but it requires explicit rules for indexing, querying, type changes and aggregation; otherwise "dynamic fields" become a neglected hole in performance and correctness.

**Indexing.** Two levels. (1) A base GIN index on the `custom_fields` column of each entity: it covers existence and containment filters (`custom_fields ? 'key'`, `custom_fields @> '{"key":val}'`), which is enough for infrequent filters. (2) For fields that really are filtered/sorted on often (the definition has the `indexed` flag), a targeted B-tree expression index is created on the extracted and typed value, e.g. `CREATE INDEX ON tasks (((custom_fields->>'budget')::numeric))`. Creating/dropping such an index is controlled by the flag in the registry and performed asynchronously by the migration worker (CONCURRENTLY), not within the user's request.

**Sorting.** Untyped JSONB values sort as text, which breaks numbers and dates. So for fields with the `is_sortable` flag the value is projected into a typed expression at query level (`(custom_fields->>'key')::numeric | ::date | ::text` according to the type in the registry), and ORDER BY uses that expression; the expression index (above) makes it cheap. Sorting is allowed only for the number/date/select/text types; multiselect/checkbox/url/user are not available as a sort key (validated at API level).

**Filtering.** The client never sends raw SQL. The API accepts a structured filter `{ field_key, op, value }`; the service checks field_key against the registry, takes the type, validates op for that type (number: eq/gt/lt/between; select: in; text: contains; date: before/after/between; checkbox: eq) and builds a parameterised predicate over the JSONB. An unknown key or an op that is invalid for the type → 400. This addresses both performance (via indexed fields) and injection.

**Changing a field's type.** Destructively changing a type's semantics on the fly is forbidden (there is no "ALTER field text→number" over existing data). Allowed: (a) editing the label, select options (adding; removing an option that is in use is blocked or goes through a value migration), order, required, showing in the list, the indexed/sortable flags; (b) for an actual type change, a NEW field of the required type is created, the data is moved by a managed migration (with validation and a report on values that cannot be transferred), and the old field is deprecated and hidden. In other words, the same principle as everywhere else in this PRD: additive, not surgery on semantics. `required` can be enabled only once existing records have been filled in (otherwise validation retroactively breaks old entities): the wizard shows how many records are empty.

**Dashboards and aggregation.** A widget can group/aggregate only by custom fields of aggregatable types: number (sum/average/min/max), select/multiselect (count by value), date (count by period), checkbox (count of true/false). Text/url/user are not available as a metric (only as a filter). Values for aggregation are taken through the same typed cast; a widget over a field without the indexed flag on a large volume warns about the possible cost. Permissions: a custom field of an entity the user cannot access (e.g. a field on employees without people.read) is not offered in the widget builder.

**Registry (addendum to 5.3):** besides entity_type/key/label/type/options/required/position/show_in_list, `custom_field_definitions` also carries `is_sortable` and `indexed` (they control the behaviour above). The key is immutable after creation (renaming = a new key + migration), because JSONB access and the indexes rely on it.

---

## 6. Auth and users

- Sign-in with email + password; users are created by an Admin (invite link by email, password setup). Optional TOTP 2FA. No self-signup.
- Cookie-based sessions (web/desktop); API tokens for MCP/integrations: created in the profile, scope ⊆ the owner's permissions, read_only flag, the secret is shown once, revocation, last_used_at.
- Profile: name, avatar, time zone, language (uk/en), email notification settings by type, active sessions with the option to end them, changing your own password (with confirmation of the current one; it ends all other sessions, invalidates an unused reset link and is unavailable to API tokens – otherwise a read-only token would give full access to the account).
- Password recovery: "Forgot password?" on the sign-in screen and a "Reset password" button in Settings → Users (users.manage). Both paths issue the same one-time link valid for an hour – the token is stored as a hash, a new link invalidates the previous one, and the admin neither sees nor sets the password. Using the link resets the failure counter and ends all of the user's sessions; the link is also returned in the API response, so that an installation without SMTP can pass it on manually. The response to a request is the same for an existing and a non-existent address (no enumeration).
- Rate limit on auth: 10 attempts/min/IP; account lockout after 20 failures, unlocked by an admin or after a timeout. Password recovery requests: 10/15 min/IP and 5/15 min per address.
- User deactivation: sessions and tokens are revoked, historical records remain (FKs do not break), and the deactivation wizard offers to reassign tasks.

---

## 7. CRM module (reference: Twenty)

### 7.1. Purpose

The source of truth for the path from a discovered prospect to a client. The company remains the stable hub for contacts, leads, deals, projects, documents and invoices; a lead describes a not-yet-qualified sales pursuit, and a deal a confirmed commercial opportunity. By default CRM opens Work and answers not only "what is there" but also "what to do next".

### 7.2. Companies

- CRUD; statuses lead → active → paused → archived (transitions are unrestricted and written to activity).
- Card: header (name, domain with favicon, status, owner, tag labels), tabs: Overview / Contacts / Leads / Deals / Projects / Invoices and Quotes (visible only with finance.read) / Notes / Files / Activity.
- Overview: metrics computed by the backend: invoiced/paid/receivables (per currency), active projects and open tasks, unbilled time (from time, for finance.read), recent events; for a user without finance.read the financial tiles are absent from the API response (not hidden on the frontend, but never sent).
- Billing details: billing_email, address, currency, payment terms (days), portal_token (section 11.8).
- Custom fields from the registry; configurable list columns, including custom ones.

### 7.3. Contacts

CRUD within a company; is_primary (the default recipient of documents); quick creation from the card; contact search in the global palette.

### 7.4. Leads and Work

- A lead belongs to a company, can have a suggested contact and an owner, and stores the product/service pursuit and qualification notes: signal, evidence, fit, timing, score, sources and the date they were checked, suggested channel, opener and caution. Leads are created manually via the UI, REST or MCP.
- Lead statuses: `new`, `needs_review`, `ready`, `waiting_reply`, `engaged`, `nurture`, `converted`, `disqualified`, `no_response`. `nurture` requires a valid return date `YYYY-MM-DD`; scheduling a new activity atomically returns the lead to `ready`.
- A sales activity belongs to exactly one lead or deal and has a type, status `planned|completed|cancelled`, channel, subject/context, owner, a mandatory `due_at`, outcome and links to a template/sequence. Completing it can change the lead status and create the next activity in a single transaction.
- `/crm` opens Work: `overdue`, `dueToday`, `upcoming`, `waitingReply`, `nurtureDue`, `noNextAction` – in exactly this order, because it is the order of the working day. `upcoming` holds records whose next action is scheduled after today: without it, a fully scheduled week showed an empty queue. The action on a row is determined by its bucket: complete overdue and today's items, schedule unscheduled ones, the rest are read-only. The morning digest sends only what needs action (`overdue + dueToday + nurtureDue + noNextAction`). The boundaries of "today" are calculated in the user's time zone. The default scope is the user's own records plus unassigned ones; team scope is explicit. Each bucket returns an exact total regardless of the row limit.
- Lead → deal conversion and the reverse demotion of a legacy Lead-stage deal are transactional and carry over notes, files, activities, the active sequence and source links without losing history.

### 7.5. Deals (pipeline)

- deal_stages are configurable: name, order, probability %, won/lost flags (at least one won and one lost).
- The Kanban contains only qualified opportunities and has drag-and-drop, a list with filters, and totals and weighted totals (amount × probability) per stage. `amount` may be unknown; mixed currencies are not summed into a single number.
- Deal: title, company, amount+currency, expected date, owner, custom fields, notes, files, activity.
- Moving to lost: a reason is mandatory. Moving to won: the `deal.won` event; the pipeline offers to set up the project, and a suggestion reminds of it (14.3a).
- "Create quote" on the deal opens a draft for its client, in its currency, with the amount as a single line item. The deal lists its quotes (`finance.read`).
- **"Set up the project"** on a won deal with no project (`projects.create`): one dialog filled from the deal, all of it editable, created in one step (`GET /deals/:id/project-draft`, then `POST /projects` with `dealId`).
  - The quote: an accepted one of this client that belongs to no other deal or project. The only one is chosen; with several the person chooses. The project gets the quote and the invoice made from it (an invoice already in a project stays there), whatever that invoice's status; no amount changes.
  - The budget: the quote's total before tax, else the deal's amount; hours by hand; for the whole project or for each month.
  - The quote's lines become milestones, tasks or nothing, line by line.
  - The brief, saved as the project's description: the quote's lines, notes and terms and the deal's notes, each with its source and without the quote's prices, since every member reads it. "Write with AI" (`assistant.use`) rewrites it as goal, work, promises and what is unclear; it saves nothing, and the person takes that version or keeps their own.
  - The lead joins the project as a member in the same step. It is private unless the person opens it, as in "New project".
  - One project per deal: whoever is second gets 422 `deal_has_project` with the project's id if they may open it, and the web goes there. A deleted project lets the deal and the quote go.
  - Without `finance.read` nothing of quotes is shown or accepted, and a money budget can only be the deal's own amount and currency; hours are free.

### 7.6. Playbooks

- Message templates store the activity type, channel, subject and body. Available variables: `{{companyName}}`, `{{contactFirstName}}`, `{{contactName}}`, `{{ownerName}}`, `{{leadTitle}}`.
- A sequence is an ordered list of manual steps with a delay in days and an optional template. An enrollment is allowed for only one lead or deal and creates the first planned activity; completing the current step schedules the next one, and a terminal/nurture state or closing the deal stops the enrollment.
- A sequence never sends an email or a LinkedIn message automatically. It only creates a controlled next action for a person.
- After first use, steps are immutable; the name, description and active flag can be changed with optimistic locking.

### 7.7. Notes and activity

Rich-text notes on a company/contact/lead/deal, which can be pinned. Activity: an automatic feed from activity_log: status and stage changes, sales activity lifecycle, sequence enrollment, conversions, project creation, documents, payments, notes. The audit diff contains only the fields that actually changed and does not duplicate message context unnecessarily.

---

## 8. Projects module (reference: Plane)

### 8.1. Projects

- Mandatory: name, key (2-5 letters, unique), kind (client|internal). For kind=client a client is mandatory; for kind=internal there is no client (company_id NULL). Optional: project type (project_types: a configurable list with an icon/colour: Website, Retainer…), template.
- Creation from a template (project_templates): the template sets up the status workflow, task types, labels, a linked KB space with starter pages, and default saved views. Templates are created from scratch or via "save the current project as a template".
- Project statuses: active/paused/completed/archived. `project.completed` → automations: a prompt "there is unbilled time / no invoice → create an invoice?", an offer to close the active cycle.
- Visibility: workspace | private (section 4.4). Page: header (client, lead, type, dates, progress), tabs: Tasks / Cycles / Overview / Pages (the project's KB space) / Time (with time.read_all, or your own) / Invoices (finance.read) / Files / Settings (project admin).
- **Budget** (Overview; `GET/PUT/DELETE /projects/:id/budget`): money in one currency, hours, or both, for the whole project or for each month. Set by a project admin; money also needs `finance.read`. It is the team's own: a guest gets "not found", also over MCP, and no card, suggestion or activity about it. The estimates on tasks they still see.
  - *Used*, hours: billable hours. *Used*, money: billable hours at their own rates plus expenses, in the budget's currency; payroll among them (11.9) only for `finance.read_costs`. Hours without a rate, amounts in other currencies and hours that are not billable are named beside it and are in no total.
  - *At the end*: what is used plus the estimates of the open tasks less the time already logged on them, when at least 70% of the open tasks have an estimate in hours (a task's estimate covers its subtasks). Otherwise the pace of the last four weeks, up to the target date; it needs 5 working days since the first billable hour and 8 hours in those weeks. A monthly budget goes by the pace, up to the end of the month. With neither, the card says what is missing. When it will not be enough, the card also says about which day it runs out.
  - Accepted change orders (11.2a) add to what was set: their price before tax when it is in the budget's currency, and their hours; in a monthly budget, in the month they were accepted. What a person set is kept as it is, and the details list what the rest is made of. One in another currency is named beside the budget. With no budget set they make none.
  - An hour ahead costs what an hour in the budget's currency cost on average so far, else the project's rate.
  - An entry's day is its UTC day, as on invoices. Hours dated ahead do not count in this month's use or in the pace.
  - The card is one bar and one sentence; a click opens the hours by rate, expenses, what is not counted, and the labour cost and margin (`finance.read_costs`).
  - Without `finance.read` a person reads and sets the hours only. That there is money is not shown anywhere: a budget of money alone looks like no budget, and their change of the hours leaves the money as it is. In the activity the money has its own entries, for `finance.read`.

### 8.2. Task status workflow

- task_statuses per project: create/rename/colour/order/delete (with tasks migrated to a specified status). Each status belongs to a category backlog/todo/in_progress/done/canceled: the categories give the system its semantics (progress, "open" filters, automations), while the status names and their number are arbitrary.
- Default workflow for a new project: from a template or the workspace default (Settings → Projects → Default workflow).

### 8.3. Tasks

- Number `KEY-42` (DB trigger, per-project sequence). Fields: title, description (rich text), status, type (task_types: configurable, workspace level + per-project overrides: Task/Bug/Feature/Request…), priority (none/low/medium/high/urgent: a fixed set), assignees (multiple), start/due dates, estimate (unit from the project settings: hours or points), cycle, labels, subtasks (a tree up to 5 levels; the parent's progress is calculated from its children), relations, attachments, custom fields.
- **Relations and dependencies (task_relations):** separated by semantics, as in Plane. Scheduling dependencies: blocks / blocked by: they affect the order of work and are rendered as connectors in Timeline, and violated dependencies (the blocker finishes later than the dependent task) are highlighted; a blocked task is marked in lists, and closing it with unresolved blockers gives a warning (not a prohibition). Context relations: relates to / duplicates: navigational context in the panel only. Custom relation types are not implemented (trade-off, 22).
- **External links:** arbitrary URLs on a task (title + url): specifications, designs, client tickets.
- **Views:** List (grouping by status/priority/assignee/type/label, an inline quick-add row: title + Enter creates a task with defaults), Board (kanban by status or assignee, drag-and-drop), Calendar (by due date), Timeline (Gantt: start→due bars, drag to change dates, dependency connectors), Spreadsheet (a grid with inline editing of fields in cells, bulk editing of a column). View + filters + grouping are saved in saved_views: personal, shared and workspace-level (cross-project, for projects.read).
- **Drafts:** an unfinished task (the modal was closed, the connection dropped) is autosaved to the user's drafts (without a number); a Drafts section in the sidebar lets you continue editing or discard. The number is assigned on publishing.
- **Task activity:** tabs All / Comments / History (system field changes with the actor) / Worklogs (time entries from the Time module).
- Filters: status (and category), type, priority, assignee, labels, cycle, dates (overdue, this week…), text. In the API, the date window for `GET /tasks` is `dueFrom`/`dueTo` on due_date (a task without a date does not fall into it, as it should be for a calendar slice), and `label` accepts a comma-separated list and narrows the result: a task must carry all the listed labels. Bulk actions: status, assignee, labels, cycle, priority.
- A peek panel on the right + a full page `/projects/KEY/tasks/42`. Rich-text comments with @user mentions (notification), emoji reactions, an "edited" marker.
- Quick creation: global hotkey C, parsing of quick syntax in the title (`!high`, `#label`, `@user`, `%type`), creation directly in a board column, converting a comment into a task.
- Duplicating a task; moving a task between projects (a new number is assigned, the old one remains as a redirect); task archive (a separate filter).

### 8.4. Cycles

- Per-project timeboxes: name, start/end, goal. One active cycle per project at a time; upcoming → active automatically by date (worker) or manually.
- A task belongs to at most one cycle. The board/list can be filtered by cycle; the cycle page: progress (done/all, by estimate if estimates are tracked), a burndown chart (a daily snapshot of the open scope: the cycle_snapshots table, a midnight worker), a breakdown by assignee.
- Completing a cycle: a summary + a wizard to carry over unfinished tasks (to the next cycle / to the backlog). The `cycle.completed` event.

### 8.5. Cross-project screens

- **My tasks:** all projects, grouped into overdue/today/this week/later + tasks you created that have no assignee. In solo mode (14.7a): one list, including tasks with no assignee. A task an agent does stays in the list of the person responsible for it (16.1), marked with the agent and where its work stands: working, needs you, stopped, done. The dashboard's My tasks and `list_my_tasks` show the same.
- **All tasks** (for projects.read): a global list with a project filter, saved views.

### 8.6. Intake (incoming requests)

Reference: Plane Intake. A channel for the structured intake of requests from clients and team members who have no direct access to the project:

- **Sources:** a public form `/intake/{form_token}` (a per-project token, enabled in the project settings, branding from the workspace business details), an optional mailbox (IMAP polling by a worker: email → intake request, attachments carried over) and the `/ordi` Slack command.
- **Form config** (`intake_settings.form_config`, editor with a live preview in the project settings): heading, introduction, button label, message after sending, accent colour; the built-in fields (name, email, title → task title, details → task description) can be relabelled, reordered, made required or hidden (the title is always shown and required); up to 30 custom fields of the types short text, long text, email, phone, link, number, date, choice, checkbox and hidden value. A hidden value is never shown to the visitor: it carries what the embedding site passes, or the address of the page the form was sent from. Custom answers are stored on the request (`intake_items.answers`, with the label they were asked under), shown on the triage card and written into the task description on accept. File uploads are optional per form (up to 10 files, the upload size cap each, only when object storage is configured).
- **Embedding:** a loader script `/api/v1/embed/intake.js` turns `<div data-ordi-intake="{form_token}">` on any site into an iframe of `/intake/{form_token}?embed=1` that resizes to the form's height via postMessage (options: `data-theme` light/dark/auto, `data-lang` en/uk; a bubbling `ordi:intake-submitted` event on success); a plain iframe works too. Embedded, the page drops its backdrop and branding row and defaults to the light theme. **Prefill:** `data-prefill-<key>` attributes on the container (or `ordiIntake.mount(el, { values })`) fill fields in, for example the visitor's name and email from the site's own login; `data-lock-prefilled` makes those fields read-only. Values travel in the iframe URL's fragment (`#key=value&…`, also usable on a plain link or iframe), so they reach neither a server log nor a Referer header; keys match regardless of case, `-` and `_`. The loader also passes the page address and answers again at submit time, so a single-page site reports the page the visitor is on when they send. Prefilled values are whatever the embedding page sets: a convenience, not proof of identity.
- **Triage:** the Intake queue in the project (visible to project admins/members; a guest, that is somebody without `projects.read`, needs the project admin role, because clients are invited as guests and the queue holds what everybody else wrote): pending requests with a preview; actions: Accept (opens a pre-filled task creation modal: type, status, assignee; the request gets created_task_id) or Decline (with a reason; if the requester's email is known: an optional reply email from a template).
- A requester with an email receives an acknowledgement of receipt (queued, switchable per form, at most 3 per address across all forms and 50 per form per hour; the only submitted text in it is the title, cut to 80 characters) and a notification of acceptance (without details of the internal task).
- Anti-abuse: a rate limit counted on stored requests per submitter (an HMAC of the IP, 5 a minute and 30 an hour, so it survives restarts and holds across instances; the IP is taken from `X-Forwarded-For` counting `TRUST_PROXY_HOPS` from the right, and checked before the body is read), a body size cap derived from the form (answers only, or the allowed files), file count and size checked from the part headers before buffering, a honeypot field, token regeneration (the old link and every embed stop at once).

### 8.7. Task templates and recurring tasks

- **Task templates** (workspace + per-project): pre-filled title pattern, description, type, priority, labels, estimate, a set of subtasks. Used from the creation modal, from intake accept, and from recurring tasks.
- **Recurring tasks:** a rule: project + template + frequency (daily/weekly/monthly/custom cron) + next run + active flag. A daily worker creates a task from the template (idempotently) and shifts next_run. Use cases: regular support checklists, monthly client reports.

### 8.8. Scope and client requests

What was agreed with the client, and what they ask for besides. Lines included, lines not included, and the number of rounds of revisions, or none agreed. A project gets its scope from the quote it is made from (11.2) or from the person who runs it.

- **Who.** The project's admins and its lead write it; everybody in the project reads it, a guest too, so a line never carries a price. Without a scope the project shows one line to add it; with one, or with a change order, it has a Scope tab. An edit changes no earlier verdict, and each keeps the words of the line it quoted. An accepted change order adds a line of its own (11.2a), which wins over an earlier line it contradicts, as far as it goes.
- **Requests** (`client_requests`, one per source record, in the client's words): intake (8.6) and comments by the project's guests, both only once the project has a scope; a task marked as the client's request, on the task, at its creation or in MCP; one written down by hand. The first scope picks up all the intake that waits. Requests follow their task to another project and are compared anew there. A request declined in intake is declined here too, whatever was said of it before, unless it is in a change order.
- **Comparison.** A request that comes in is compared by itself as a text turn of the project's lead with no tools: inside, looks outside, or not clear, with the scope line it rests on and one sentence. "Outside" and "inside" without a line of the right kind become "not clear", and so does a text too long to compare whole. A comment that asks for nothing leaves no trace. It runs when the project's switch is on (the default; the tab says whose monthly assistant limit it uses) and the lead may use the assistant and has turns left; at most 10 in 24 hours for a project and 3 for one request. Otherwise the request waits: "Compare" uses the turn of the person who clicks (it needs `assistant.use` and a signed-in session: no token can start it), and with no AI at all the person reads the request beside the scope and answers. A process that stops in between loses nothing: a sweep every minute settles what has ended. A turn nobody will run (its person is deactivated, no worker has taken it up for an hour, or it has waited 6 hours for a provider's limit) is ended as not compared, and can be tried again by a click.
- **The person's word**: in the scope, outside, a round of revisions, not a client's request, with the line if there is one. It replaces any verdict, and a verdict that arrives later does not replace it. Rounds are counted: one beyond the number agreed is outside by the count, with no AI. That is worked out whenever it is read, so taking a round back, declining it or agreeing on another number puts the others right; a declined round is not counted. An answer carries the version of the request that was seen (from the web, a suggestion, and `expectedVersion` in MCP) and is refused if the request has changed since. What is outside is then done anyway, declined, or offered as a change order (11.2a), which also counts as the answer "outside"; when that is declined, expires or is deleted, the request waits for another answer and shows what became of it. Statuses: `open`, `accepted` (it will be done), `change_order`, `declined`.
- **Where it shows.** A chip on the intake request, the task and the comment, which opens the reason, the line and the answers; in the intake queue, for one that is or looks outside, the main button prepares a change order (11.2a), and accepting it says that it is outside what was agreed; the Scope tab lists every request, a page at a time, and opens each beside the scope, by its link too, however old it is; a suggestion goes to the lead (14.3a).
- **The client's text is data.** It is quoted to the model as somebody else's words, can change nothing but its own verdict, and is shown as plain text. A guest gets neither a verdict nor a reason nor a request, in any response, event or search result: the endpoints answer "not found" to them.
- Permissions: the project's own (`projects.read` and a role in it to read, member to answer). MCP: `get_scope`, `set_scope`, `list_client_requests`, `create_client_request`, `get_scope_check`, `set_request_verdict`; `create_task` takes `clientRequest`. An agent compares by itself with the rules `get_scope_check` gives and starts no paid turn.

---

## 9. Knowledge Base module (reference: Plane Pages)

### 9.1. Purpose

Agency and project documentation: briefs, processes, onboarding guides, specifications. It lives next to the tasks, is linked to projects, and has access control.

### 9.2. Spaces

- kb_spaces: workspace-level (e.g. "Agency processes", "HR") and project-level (created automatically together with the project via a template flag, or manually; project_id is set).
- Access: workspace spaces by visibility+space_members; project spaces inherit project membership (4.4). kb.manage_spaces: creating/deleting workspace-level spaces.

### 9.3. Pages

- A page tree within a space (nesting without a hard limit, drag-to-move within the tree, moving between spaces with a permission check).
- Tiptap editor: headings, lists, checkboxes, tables, code blocks with syntax highlighting, callouts, images (S3), file embeds, dividers, toggle blocks.
- **Mentions:** `@user` (notification), `#KEY-42` (link to a task with its live status), `[[page title]]` (link to a page). All mentions are written to kb_page_links → a Backlinks section on the task and the page ("where this is mentioned").
- **Versions:** every save (30 s debounce) creates a kb_page_versions row; version history with a diff view and restore. Redo-safe: a restore creates a new version.
- **Locking:** opening in edit mode sets a soft lock (locked_by, heartbeat); another user sees "X is editing", and can open it read-only or take over (if the lock is older than 2 min).
- Page templates (is_template): "Create from template"; templates scoped to a space and global ones.
- Publishing: a draft/published flag: drafts are visible to the space's editors, published pages to everyone with access to the space. A new page is created as published; draft is a deliberate state (unpublish / create as draft), otherwise the knowledge base would sit empty for viewer roles.
- **Page-level visibility** (the Plane model): public (everyone with access to the space) or private (the author + space admins). Visibility is not inherited automatically: a private child page is invisible to readers of its public parent; the tree is rendered with permission filtering.
- **Page comments:** a comment thread below the page (rich text, mentions), for discussion without editing the body.
- **Convert to task:** a selected block of the page → "Create task" (a modal with a pre-filled description and a backlink to the page): meeting notes become tasks without leaving the document.
- Page export to Markdown; full-text search over the body (tsvector from the JSON body) integrated into the global palette with ranking.

---

## 10. Time module (time tracking)

### 10.1. Purpose

Tracking time against tasks for two goals: an internal picture of workload, and billing clients on an hourly model.

### 10.2. Functionality

- **Timer:** start/stop on a task (one active timer per user; starting a new one stops the previous one); an active timer indicator in the top bar everywhere; a note on the entry.
- **Manual entries:** date, duration, task, note; editing your own entries; time.manage: editing other people's.
- **Billable:** a flag (default from the project settings); hourly_rate is snapshotted into the entry at creation time from project_rates (personal rate → project default → 0), together with the currency that rate is in (`rate_currency`).
- **Rates:** project_rates in the project settings (currency = the client's currency): the project's default rate + per-user overrides. Edited by a project admin with finance.settings or time.manage. The "Hourly rates" section of the project settings holds the default and the people with a rate of their own (add, change, remove); over MCP these are `get_project_rates`, `set_project_rate` and `set_person_rate`. A change applies to time logged from then on. Unbilled hours logged with no rate are counted there, and an explicit step gives them the rates set now (`POST /time/rates/apply`, MCP `apply_rate_to_unbilled_time`): never by itself, never for hours that are billed or already have a rate. Settings → Finance lists the client projects with no rate at all (`GET /time/rates/missing`, MCP `list_projects_without_rate`).
- **Reports (time.read_all):** a summary for a period: by project / person / client; billable vs non-billable; amounts per currency, never added across currencies; unbilled billable time (invoice_item_id IS NULL) as a separate slice. CSV export.
- **My time:** a weekly grid of your own entries, with inline editing.

### 10.3. Link to finance

Generating an invoice from time (finance.write): "Bill hours" in Finance → Invoices, on the finance dashboard, on the client page and in the time reports: client → period → choice of projects (each with its unbilled hours and amount) → grouping (by task / by person / as a single line) → the exact lines, hours and total of the invoice → a draft invoice is created and opens, invoice_items with source=time, and the entries get invoice_item_id. Cancelling the invoice or deleting a line item unlinks the entries (they become unbilled again). An edit of the draft that keeps a line keeps its entries. The invoice is in the currency of the entries' rates; entries in several currencies need one invoice per currency, and the API asks which one to bill (`several_currencies`). Entries with no rate (`hourly_rate` 0 and no `rate_currency`) are counted as `unratedHours` and stay unbilled; a rate of 0 that someone set keeps its currency, and those hours are billed at 0 like any other; `includeUnrated` puts them on the invoice at a price of 0. The preview (`GET /invoices/from-time/preview`, finance.read; lines by person also need time.read_all or finance.write; MCP `preview_invoice_from_time`) is worked out by the same code as the invoice, and `expectedTotal`, `expectedHours` and `expectedRev` (the preview's `rev`, which stands for its lines) refuse hours that changed since it was shown. Both reach only projects the caller can open: another project's id answers not_found, and its hours are only counted, never named. Only projects of a client whose type bills one count as unbilled work. Entries linked to a line item are locked against duration edits.

---

## 11. Finance module (reference: Invoice Ninja)

### 11.1. Scope

Operational finance: quotes, invoices, payments, receivables, reminders, expenses. Not accounting: double-entry bookkeeping, tax reporting and legal e-invoicing compliance are outside the system (external tools); if needed, a legal integration is added as a separate module via the event bus without changing the model.

### 11.2. Quotes (commercial proposals)

- Lifecycle: draft → sent → viewed → accepted | declined | expired (expired: a worker based on valid_until).
- The structure is identical to an invoice (line items, taxes, discount, PDF, public page `/q/{token}`).
- Every quote has its page, `/finance/quotes/:id`: the document, the deal and the project it belongs to (named only to who may open them), the public link once it is sent, a timeline (sent to whom, viewed, answered) and the actions below. Quote notifications open it.
- Editing: a draft changes freely. Once sent, the dates, language, notes and terms still change, but the line items, currency and discount are fixed. An accepted, declined or expired quote is closed; a changed offer is a new quote. A quote can be put only in a project the person can open; one it already has stays.
- Scope: the lines included, not included and the rounds of revisions (8.8), written in the quote's form while it is a draft (it can start from the quote's lines) and fixed once it is sent. The client sees it on the quote's page and in its PDF, in the quote's language. A project made from the quote gets a copy, without prices.
- Sending: by email like an invoice (sender, recipient, subject and text confirmed first, PDF attached), or marked as sent when the client got it another way. If a draft is edited while its email is going out, it stays a draft and the sender is told; an answer given meanwhile stands.
- On the public page the client clicks Accept or Decline (with a comment). **Accepting takes a code:** a link can be forwarded, so the client picks one of their addresses (where the quote was sent, the billing email, the contacts' emails), shown masked (`a***@client.com`) and never in full, and enters the six digits emailed there. A code works for 10 minutes, once, for this quote and the version read, for five tries; a new one replaces it once its email is out. The PDF behind the public link leaves the billing email out too. At most 5 codes an hour and 15 a day per quote, 10 an hour per address, 20 an hour per requester. Declining takes no code: it binds nobody. With no mail server there is no code and the link alone decides. With a mail server and no address on file the client is asked to have one added, and the quote's page tells the team why they cannot accept.
- **Nobody gets stuck.** Once a code can be sent again, or when its email failed, the page says what else to do: check the spam folder, pick another address, write to the sender. "Ask a question" beside the answers opens an email to where a reply to the quote's email goes, else to the workspace's own email, with the quote's number as the subject; with neither (or a no-reply address) it is not offered. While the quote is open, the team sees what became of the last code: sent and not entered, entered wrong, or not sent. A client who agreed another way is recorded by the team with "Mark as accepted" (sent or viewed quotes; an optional note says how), under the teammate's name. Quotes sent before codes existed work the same.
- The quote keeps how it was accepted: the time, the version read and the confirmed address (`accepted_at`, `accepted_version`, `accepted_email`). Its page and `get_quote` say "confirmed by a code sent to …", "from the link, the address was not confirmed", or which teammate recorded it.
- The answer counts for the text they read: if the quote was changed after the page was opened, they are asked to read it again. An acceptance sends a `quote.accepted` event → a notification to the owner + an automation offers to convert it.
- Conversion to an invoice: a draft invoice with the quote's line items and tax rates, discount, amounts, currency, language, project, notes and terms, dated today and due by the client's payment terms. Convertible are an accepted quote and a sent or viewed one: there the client agreed another way, so the conversion marks the quote as accepted. A quote becomes one invoice, also when the invoice is created by hand with a `quoteId`; it can be converted again only if that invoice was deleted or canceled. The quote and the invoice link to each other (quote_id, converted_invoice_id).
- Permissions: `finance.read` to open, `finance.write` to edit, mark as accepted and convert, `finance.send` to send and mark as sent, `finance.delete` to delete. MCP: `list_quotes`, `get_quote`, `create_quote`, `update_quote`, `send_quote`, `mark_quote_sent`, `mark_quote_accepted`, `convert_quote_to_invoice`, `delete_quote`.

### 11.2a. Change orders

An extra to a running project, with a price of its own. A change order is a quote of the kind `change_order`: it is sent, answered with a code, marked, converted, exported to PDF and expires exactly as in 11.2, and has its own page there. What is different:

- **It belongs to a project** and has its own numbers (`CO-{YYYY}-{seq:4}`). Lists of quotes, a deal's and a project's quotes and the setup of a project show quotes only; the list in Finance shows change orders when asked, named as such.
- **Preparing one**: from a client's request that is, or looks, outside the scope (8.8), from the suggestion about it, or by hand on the Scope tab. One dialog: what will be done, hours, price, days added to the project's end, tasks. It starts from the name of the request, with the client's own words beside the field and never in it; the currency of the budget, else of the project's quote (never of an earlier change order); the tax and language of that quote; and the price of the hours at the project's rate, which can be written over. With no rate in that currency the price is asked for. With `assistant.use`, "Describe with AI" is a text turn without tools: it gives a description and task titles, never hours, a price or a date, and goes in only when the person takes it. The version of the request that was read goes with it (`expectedVersion` in MCP): when a colleague has declined or answered it meanwhile, the change order is refused with what happened, and the person may go on knowing it.
- **What the client reads**, on the page, in the PDF and in the emails: "Change to the project …", what will be done, the price, and the project's end in days and as a date. The hours only when the person ticks them. Never the request, the verdict, the reason, the tasks or anything of the scope. While it waits, that date is worked out from the project's end as it is now, so two change orders waiting at once never promise the same day; a client whose page still names another day is asked to read it again. Once accepted, it is the day it was accepted with. Once the project belongs to another client, its name is in none of them.
- **Accepted, whichever way**, it reaches the project in the same transaction, once: its tasks appear with their estimates, marked as brought by it (the request's own task is the first of them, not a second one; a request still in intake is accepted, with one task named after the change when none was planned); the end date moves by the days, when there is one; the budget counts it (8.1); and a project with a scope gets one more included line, "Agreed later (CO-2026-0001): …", in the document's language and without the price, so that the next request about it is compared with what was agreed (8.8).
- **The answer always counts.** When the project is closed, deleted or another client's by now, or that step fails, the client's acceptance stands, the page, the list and `get_quote` say what has not reached the project and why, and a sweep every minute tries again, so reopening or restoring the project is enough. While the project is another client's, its budget does not count the change order either.
- **Hours on its tasks and their subtasks** are paid for by its price: they are on no list of unbilled hours, in a project billed by the hour too. At a price of 0 they are billed as usual. They stay paid for when the change order is deleted, for as long as an invoice made from it stands. A change order never makes a project count as one with a fixed price.
- **Deleted** after it was accepted, it leaves the budget; its tasks and its line in the scope stay.
- **The project's list** (Scope tab; `GET /projects/:id/change-orders`): what it is, its state, hours and days for the whole team; amounts and their sums, by currency, for `finance.read`. A guest gets "not found".
- Permissions: as for a quote. Creating one, and changing its hours, days or tasks, also takes the member role in the project. Who may not open the project gets the document without what it brings there. MCP: `create_change_order`; everything else by the quote tools (`list_quotes` with `kind`); `get_scope` names a project's change orders.

### 11.3. Invoices

- Creation: from scratch / from a project (pre-filled) / from a quote / from time (10.3) / by duplication / from a recurring template. "New invoice" on a client's page opens the form with that client chosen. A copy is a new draft dated today, due as many days later as the original was, and opens at once.
- Project (optional): one of the client's own projects whose type bills a client and which the person can open, chosen in the form, shown on the invoice and linked for those who may open it. A project the person cannot open is left off their copy of the invoice. It may change after the invoice is sent: the ledger entries of the invoice, its payments and credit notes move to the new project, their amounts, accounts and dates stay.
- Category: the income account of the ledger the invoice is booked to, "Client billing" unless another is chosen. It is fixed once the invoice is sent; credit notes and reversals go to the account the invoice was booked to.
- Numbering (Settings → Finance; MCP `get_document_numbering`, `set_document_numbering`; `finance.settings`): a configurable pattern such as `INV-{YYYY}-{seq:4}` with `{YYYY}`, `{YY}`, `{MM}` and `{seq}` / `{seq:1..9}`, separate for invoices, quotes and change orders, atomic. The count goes on for ever or starts over every year (the pattern then needs the year), and the next count can be set. A change concerns new documents only; a number some document already has is passed over.
- Line items: description, quantity, price, tax rate from the reference list; totals are calculated only by the server. Invoice discount: a percentage or a fixed amount, before or after tax (a setting). Document language uk/en (the PDF template is localised).
- **Lifecycle:** draft → sent → viewed → partially_paid → paid; canceled from any unpaid state; is_overdue: a computed flag (due_date < today and not paid/canceled). All transitions go through a service that validates the transition matrix; a draft leaves draft by being emailed or marked as sent (it reached the client another way), which books the receivable; after sent, line items, currency, discount and category are immutable: corrections via a credit note, or cancel + duplicate (the link is recorded). An invoice without payments can be deleted, which takes it out of the ledger; one with payments cannot, and the page says what to do instead.
- **PDF:** a Typst template, one minimalist design: logo, agency details (from settings), client details, line items, totals, terms/notes, a QR code linking to the public page. The artefact of every send is stored immutably in S3.
- **Sending:** email (a template from email_templates) to billing_email/the chosen contact, the PDF attached + a public link. Re-sending is possible.
- **Public page** `/i/{public_token}`: view, PDF download; the first open → viewed + an event. Space for an online payment button is reserved (payment provider: a separate future module).

### 11.4. Payments and credit notes

- Recording a payment: amount, date, method (bank/card/cash/other), reference. Partial payments: a list of payments; amount_paid and the status are recalculated. Overpayment is forbidden (Σ payments + Σ credit_notes ≤ total), also for two payments recorded at the same moment. Only a sent invoice takes payments and credit notes: not a draft, not a canceled one.
- Currency: a payment settles the invoice in the invoice's currency. When the client pays the equivalent in another one (payment_currency at exchange_rate), a payment in that currency is converted at the invoice's rate and keeps what was received (received_amount, received_currency); the ledger books the bank in the currency that arrived. Any other currency is refused.
- Credit note: reduces the amount owed on an invoice (amount, reason); counted in the invoice balance, receivables and revenue, and mirrored in the ledger. It can be deleted.
- Correcting a payment (`PATCH /payments/{id}`, finance.payments): amount, date, method, reference and note, under the same rules as recording one. The balance and status are counted again; when the money or the date changed, the ledger entry is reversed and booked anew.
- Deleting a payment (finance.payments + confirmation): status rollback, activity with a diff.
- Every correction, cancellation and deletion emits `invoice.updated`, so the balance is read again on every open screen.

### 11.5. Recurring invoices

Template: client, project, line items with their tax rates, currency, language, frequency (weekly/monthly/quarterly/yearly), next_issue_date, auto_send, end (date/indefinite). A daily worker: creates an invoice due by the client's payment terms, with the workspace's default notes and terms, advances next_issue_date and emits `invoice.created(source=recurring)`; the invoice and the new date commit together. The project is the client's own; if it went to another client since, the invoice is made without it. With auto_send it is then emailed like any other invoice (PDF, ledger entry, sent status). If the email cannot go out, the invoice stays a draft and everyone who may send invoices is notified with the reason. Pause/resume: a resumed template goes on from today, what fell into the pause is not billed unless a date is given. Setting auto_send going, or changing a running template that has it, needs finance.send besides finance.write.

The screen is Finance → Invoices → Recurring: client, project, amount of one invoice at today's tax rates, frequency, next date, status, whether it is emailed or left as a draft, and the invoice made last. A row warns when auto_send cannot work (no billing email, no mail sender) or when a date passed without an invoice; a project the reader cannot open is not named. The form says whom auto_send writes to, and "Make recurring" on an invoice fills it in from that invoice (its discount and exchange rate are not repeated, and the form says so). Every change, the worker's included, moves `version` on, so a form opened before an invoice was made cannot put the old date back and bill twice, and a rule someone meanwhile set to email the client is not resumed from an old list. An edit or a delete and the worker wait for each other; deleting a rule keeps the invoices it made. A rule is refused when it could never make an invoice: an unknown tax rate, a project of another client, an end before the next date. A tax rate a rule uses cannot be deleted.

### 11.6. Reminders

reminder_rules: offsets from due_date (e.g. -3, +1, +7, +14 days, at most a year either way), one rule a day, each on or off. They are kept in Settings → Finance (`finance.settings`) as sentences ("3 days before the due date"), with a preview of the letter in both invoice languages; the preview and the job take the words from one place. The screen says so when nobody is reminded (no rule, or all off) and when mail is not set up. A new rule also writes, once, about invoices already past its day that got no later reminder. The letter's text is built in: a rule's `template_id` and the `email_templates` table are stored but not used. A daily worker: idempotent via reminder_log; reminders_paused on an invoice (a switch on its page) turns them off. One letter at a time: when several rules are due at once (an old invoice, a new rule, a worker that was down), only the latest writes. A rule whose day had come before the invoice was sent does not write. The letter states what is still owed after payments and credit notes. A deleted invoice is neither reminded about nor announced as overdue; a new due date starts the reminders over. With no mail server configured a rule stays owed, as it does with no billing email. A new due date starts the rules over, but the letters already sent stay on record (they are read from `email_deliveries`, not from reminder_log) and no rule writes within 3 days of one of them. By hand: whoever has finance.read and finance.send sends one from the invoice page of an overdue invoice, from a suggestion (14.3a) or over MCP, after seeing the address, the text and the amount. ordi drafts it in the invoice's language, in three sentences: the invoice and what is owed on it, since when, and a request by how late it is (to 14 days, to 30, longer). The subject and the request can be changed, the rest cannot. The preview returns a `rev` over the address, the amount, the currency, the due date and the whole letter; the send needs it and refuses any other letter. It leaves through the same outbox and is written to reminder_log, so the rules and a person never write within the same 3 days: a second reminder by hand is refused, and a rule whose day falls in them is skipped. Pausing an invoice's reminders stops the rules; a person may still send one. Every reminder, by a rule or by hand, is checked again right before each delivery attempt and held back (`email_deliveries.status` canceled, the reason in `last_error`) when the invoice was paid, canceled or deleted, or when its due date, the billing address or the amount owed changed; a rule held back writes anew on the next daily run if there is still something to say. Late fees are not implemented (trade-off, 22).

### 11.7. Expenses

A log: amount, currency, date, category (reference list), optionally client/project, a receipt attachment, description. Finance → Expenses filters it by period, category and project and shows a total per currency of what is listed; an expense opens for correction and can be deleted (`finance.write`). A project fills in its client. A holder of `finance.settings` adds a category from the picker; a category that has expenses is not deleted. A private project the reader cannot open is not named. The ledger follows: a change of amount, currency, date, category, project or client reverses the entry and posts it again, a delete reverses it, in one transaction with the expense. MCP: `list_expenses`, `list_expense_categories`, `create_expense_category`, `create_expense`, `update_expense`, `delete_expense`. In the project overview (finance.read): expenses against invoiced. Not accounting: no VAT accounting for expenses. Payroll expenses and subscriptions are shown only with `finance.read_costs` (11.9).

Subscriptions (recurring_payments): name, vendor, amount, currency, interval, next_date. With auto_create_expense a daily worker records an expense for every charge date that has come, each dated its own day, also when several were missed. The expense takes the category whose name the subscription's category has, in any case; without one it has none. A subscription switched back on goes on from today.

### 11.8. Client portal (lightweight)

One page for the client at `/portal/{company.portal_token}`, without a login (unguessable token, off by default). It is read on a phone by somebody busy, so it is lines under a few headings:

1. **Waiting for you:** quotes and change orders to answer, each named by the first line of its first item, a change order also by its project when that project is on the page (by their stored status, as on their own page: one past its last day waits until the nightly job marks it expired, and its line says the day is over), posts to approve, invoices overdue or to pay, one line and one button each; one sentence when nothing waits.
2. **Projects**, those chosen: a sentence made of facts (state and planned finish and, with the stages on, how many are done and which is next; a day that has passed said as such; a stage is done when it is ticked or when it has tasks and all of them are finished, canceled ones aside), the note for the client with its date, the list of stages, billable hours this month and in total, and "Send a request" when the project's intake form is on (8.6).
3. **Documents:** the answered quotes and the other invoices, the paid ones folded, with the day of the answer or of the last payment; when it is not known, the issue date, called so.
4. **Ask a question**, by email, to the address the client already knows (11.2).

Nothing is decided on the page: each line opens the document's own page, where a quote takes the emailed code (11.2) and posts are approved by the rules of their approval link.

**What it shows** is set per client on the company page: the sections (quotes, invoices, how the project goes, stages, hours, posts to approve), the projects one by one, the language and the last day of the link. A new link shows quotes and invoices, speaks the language of the client's latest document and works for a year; a portal from before these settings stays as it was, without an end. The link can be extended, replaced (the old one stops working) and switched off; off and on keeps the address. An unknown, replaced, ended or switched off link gives one and the same 404. That closes the page only: the links it opened to separate documents and post approvals have a life of their own and keep working, which the company page says where the link is replaced or switched off; an approval link is revoked in Content (12a.12). The company page also has a preview and says when the client last opened the page: one time, not a history, and a signed-in teammate does not count.

**Projects.** Only the client's own, and never a private one: a project made private, given to another client or deleted leaves the page at once, and one made private or given away does not return until it is chosen again. A project shown says so in its overview, where its lead or an admin writes the **note for the client**, a few plain sentences, labelled as read by the client; its changes are in the project's activity. The note stands beside how the project goes: with that section off it is kept, and the overview says the client does not see it.

**Posts.** The page opens posts through an approval link the team made in Content (12a.12) and makes none itself; the settings name the brands that have posts in review and no link. The approval page opens in the language set for the client's page, with a way back to it; a visitor who has chosen a language in ordi keeps their own.

**What leaves the server.** One function builds the answer field by field from a list (`domains/public/client-page.ts`): no names of the team, rates, costs, budgets, tasks, comments, scope or verdicts, and no internal ids. The answer is not cached or indexed, and lookups are limited per address.

**Rights.** Reading the settings needs `crm.read` and `finance.read`, changing them `crm.write` as well. A person offers only projects they may open, and showing projects or posts takes the right to open them. Whoever holds the address sees everything on the page and can follow its approval links, so the address is given only to people who may open all of it themselves.

A document has a public page only once it was sent: for a draft, and an invoice canceled before it went out, `/i/:token`, `/q/:token` and their PDFs answer 404 and the portal does not list them. The first answer to a quote stands, and a quote can be answered through its last valid day.

A full portal with login is not implemented (trade-off, 22).

### 11.9. Finance dashboard and lists

Dashboard (finance.read): total receivables and aging 0-30/31-60/61-90/90+ (by currency), invoiced/paid for the chosen period, a list of overdue invoices, expected payments by due_date, top debtors, unbilled billable time (the bridge in 10.3). An invoice counts once it is issued, on its issue date; a draft and a canceled invoice do not, and a credit note takes its amount back on its own date. Paid is what was received in the period, by payment date and in the currency that came, whenever the invoice was issued. Amounts in different currencies are never added together: there are no exchange rates, so every total is one line per currency. The same rules hold on the client page, in profitability and in custom dashboard widgets.

Money by month (`GET /finance/months`; MCP `get_money_by_month`; finance.read): for each month of the chosen period, by default the last 12 months, what came in, what went out, the difference and what clients owed when the month ended (or when the period ended, if sooner). One currency at a time, the one with most documents first. Money in is the payments counted under Paid above plus income added by hand; money out is expenses, with those subscriptions recorded; a manual ledger entry counts when it moved money through a bank account. A voided entry counts nowhere. Owed is what was issued by then less the payments and credit notes dated by then, in the invoice's currency; a draft, a canceled and a deleted invoice are owed in no month, so the last month agrees with total receivables unless something is dated ahead. Payroll is included only for finance.read_costs, and the table says when it was left out. Months run from the first one asked for, empty or not ("All time" starts at the first record, a year back at the least), up to the current one, or to the last record dated ahead; at most 240. A month opens the Transactions tab on its bank entries.

Payroll, when it is recorded, is shown only with `finance.read_costs`; `people.read_compensation` alone does not show it. Without it the entries are missing from the transactions, account balances (the bank's too), expenses, subscriptions, money by month, project budgets with their forecasts and warnings, activity, receipts and proposals, so no total gives an amount away, and each of these reads says that payroll was left out (`payrollHidden`) whatever the filters. What is payroll follows from where it is booked, never from its text: the Payroll ledger account and those under it, and a liability a payroll entry was booked against ("Salaries payable"). An expense or a subscription is payroll when its category is mapped to one of them. An entry is hidden whole. Whoever may record expenses and entries may still record payroll, and does not see it afterwards; moving a payroll account or changing its code, and changing or deleting a payroll category, needs `finance.read_costs`. An expense in a category not mapped to Payroll, the Contractors account and an advance booked on an asset account are not payroll. Contractors are suppliers, and managers need their real prices; what is paid under a confidential agreement is hidden by mapping its category to an account under Payroll.

Invoice/quote lists: filters for status/client/project/period, totals for the filter, bulk reminders, CSV export.

### 11.10. Cost and profitability

Reference: Productive.io (agency management: cost rates, overhead, project/client profit). This is the answer to "seeing salary costs and the like" at the business level: not how much to pay a person (payroll, which does not exist here), but how much the work costs us and how much we earn on it. Access: `finance.read_costs` (separate from finance.read: you can see invoices and receivables but not cost and salaries).

- **Cost of an hour of labour:** takes the employee's cost rate (12.5) + overhead per hour (12.5, if enabled) as a snapshot at the moment time is logged; so every time entry has not only a billable amount (the client rate) but also a cost amount, in the currency of the salary (`cost_currency`). Overhead in another currency is kept beside it (`overhead_rate`, `overhead_currency`), not added. The cost of an entry is never written to the activity log. Versioned compensation history guarantees correctness for past periods.
- **Project profitability:** revenue (invoiced, or billable time at client rates) minus costs (the cost of hours worked + the project's non-billable expenses from expenses + billable expenses without markup) = the project margin (amount and %). Shown on the project card (Overview tab, with finance.read_costs) and in the report.
- **Client profitability:** the same model aggregated across all of the client's projects: shows who brings in profit and who is in the red (the key value of the Productive class of tools). It includes what names only the client: an invoice across several projects, an expense made for the client.
- **Currencies:** every row has `amounts`, one per currency. A margin percentage needs revenue and cost in one currency; a project billed in USD and paid for in UAH has a margin in each and no percentage.
- **Labour cost:** an aggregated report: labour cost for a period, broken down by employee / team / project / client; billable vs non-billable hours in money (what non-billable time costs). This is what "salary costs" means in the operational sense.
- **Utilisation:** % of billable hours out of available hours (taking absences from 12.2 into account) per person/team: shows how well workload converts into invoiced work.
- **Report builder:** profit grouped by client/project/period with filters, as in Productive; CSV export; the same metrics are available as custom dashboard widgets (source "profitability", only with finance.read_costs).

Boundary: this is management analytics based on cost rate and hours, not an accounting P&L and not payroll. Exact salary calculations, taxes, payroll statements – outside ordi (an external tool), as is the legal part of Finance (11.1).

---

## 12. People module (HR)

Reference: Frappe HR (open-source HRMS: lifecycle, leaves, attendance, recruitment). The model and terminology are taken over, adapted to agency scale. Deliberately NOT taken over: a payroll engine with formula-based components and regional tax compliance (generating payroll statements, payslips, tax slips) – this is the accounting and legal zone that ordi does not cover (the same boundary as in Finance, section 11.1). Salary is present in ordi as an attribute of an employee's cost for analytics (12.5 + 11.x), not as a payroll calculation engine.

Access to the module is controlled by a separate permission domain `people.*` (below), because HR data is sensitive and must not be visible to everyone with access to projects.

### 12.1. Employees (employee records, lifecycle)

- **Employee card:** link to a user (nullable: a contractor can be kept without an account), name, contacts, job title, department/team, employment type (full-time/part-time/contractor), manager (self-reference), join/probation-end/exit dates, status (active/on_leave/terminated), emergency contact, custom fields, documents (attachments: contract, scans). Personal fields (date of birth, address, etc.) are visible only with `people.read_sensitive`.
- **Lifecycle:** status transitions with events (`employee.onboarded`, `employee.exited`). Onboarding/offboarding as checklists: on hiring, an onboarding template (a set of tasks) automatically creates tasks in the internal HR project (kind=internal) and assigns the people responsible (a bridge into Projects via the bus, as in Frappe HR, where boarding auto-creates tasks).
- **Reference lists of departments/teams and positions** (configurable); org structure via the manager field (a tree).

### 12.2. Leave and absences (leaves)

- **Absence types** (configurable): annual leave, sick leave, time off in lieu, unpaid leave, compensatory leave, custom. Type parameters: paid or not, whether it needs approval, whether it reduces the balance, whether half-day is allowed, annual quota, carry-forward of the remainder with a limit and an expiry period.
- **Balances:** quota accrual for a period (annual, monthly-earned), a leave_balances table per employee per type; the employee can view their balance. **Remaining** (leave-entitlements) = allocated + carried − used − days of requests in pending status, per type per period; until the period has been accrued, allocated is taken from the type's annual quota, so the remainder is visible even before the first accrual. A quota of 0 and types that do not deduct from the balance have no remainder and are not limited by anything.
- **Requests (request → approval):** the employee submits a request (type, date range or half-day, comment, optional attachment, e.g. a medical certificate); approval route: the employee's manager, falling back to the `people.approve_leave` role. States: pending → approved | rejected | canceled. Approval deducts from the balance; cancellation returns it. A conflict (overlap with an existing request) is blocked. A request longer than the remainder is rejected – both on submission (taking already submitted pending requests into account) and again on approval (the quota may have been reduced after submission).
- **Absence calendar:** a team calendar of who is away when (subject to permissions); integrated into workload resolution (Resourcing, 12.4) and a warning when assigning a task to a person on leave.
- **Holiday calendars:** configurable public holiday calendars (per region/office), assigned to employees; they affect working days in calculations and in the calendar.
- Notifications: request submitted → to the manager; decision → to the employee; upcoming leave → to the team (optional).

### 12.3. Hiring (recruitment)

- **Job openings:** title, department, employment type, description, status (draft/open/on_hold/closed), number of positions, hiring manager, optionally a salary band (a range, visible only with `people.read_sensitive`).
- **Public job opening page** `/careers/{token}` (optionally enabled): description + application form (name, email, résumé attachment, cover text). Anti-abuse as in intake (rate limit, honeypot).
- **Applicants and pipeline:** a kanban by stage (configurable: Applied → Screening → Interview → Offer → Hired / Rejected), an applicant card (contacts, résumé, link to the job opening, interviewer ratings, notes, history). Dragging between stages; rejected with a reason. Duplicate detection by email.
- **Interviews:** an interview record (applicant, interviewers, date/time, type, summary/scorecard). Reminders to interviewers.
- **Hiring:** the Hired stage on an applicant → a "Create employee" action (an employee card pre-filled from the applicant's data; the onboarding checklist from 12.1 is started). Event `applicant.hired`.

### 12.4. Resourcing (team workload)

A workload planning layer (an analogue of Resourcing in Productive, simplified: we do not build full capacity planning with forecast placeholders, see the trade-off in 22). A weekly view of who is allocated to which projects, taking absences (12.2) into account. Allocation sources: task assignments with deadlines + explicit allocations (allocation: user, project, hours/week, period). Goal: to see overload and free windows, and to feed the utilisation analytics (11.10). It is part of 1.0 as a full module; only forecast placeholders (allocating a not-yet-hired person) and scenario forecasting remain out of scope, which is recorded in the trade-offs.

### 12.5. Employee compensation (cost rate) – a bridging subsection between People and Finance

This is where your "seeing salaries and salary costs" lives. This is deliberately NOT payroll (calculations/payslips/taxes), but a person's cost rate for calculating cost and profitability. The model comes from Productive (cost rate + overhead), not from Frappe payroll:

- **compensation** per employee: type (monthly salary / hourly rate / contractor rate), amount, currency, validity period (versioned: a history of salary changes with dates, so the cost of past periods is calculated correctly). Visible only with `people.read_compensation` (the narrowest permission, separate from the rest of HR).
- **Cost rate (hourly cost):** calculated from compensation and the standard hours (working hours/week from settings). For a contractor – the direct rate. The cost rate is what gets multiplied by the hours worked from the Time module to get cost.
- **Overhead (optional):** company overhead per hour (facilities + internal/non-billable expenses), as in Productive: a configurable monthly overhead base is spread across working hours and added on top of the cost rate. Gives the "true" cost of an hour.

This data is consumed by the finance analytics (below) and the project cost. The salary amounts themselves are shown nowhere except on cards with the `people.read_compensation` permission and in aggregated reports with the `finance.read_costs` permission.

### 12.6. HR dashboard and reports

Subject to permissions: headcount (active/on leave/new/exits for the period), upcoming absences (calendar), open job openings and the state of the applicant pipeline, upcoming probation end dates. Reports: leave balances by team, attendance summary (if tracked), recruitment funnel. Compensation/cost reports – separately, with `finance.read_costs` (12.5 + section 11.x).

### 12.7. Data model (People)

departments (name, parent_id), positions (title), employees (user_id?, first/last name, contacts, position_id, department_id, employment_type, manager_id, join_date, probation_end, exit_date, status, emergency_contact JSONB, sensitive JSONB, custom_fields), employee_documents (employee_id, attachment_id, type), leave_types (name, is_paid, needs_approval, affects_balance, allow_half_day, annual_quota, carry_forward_limit, carry_forward_expiry), leave_balances (employee_id, leave_type_id, period, allocated, used, carried), leave_requests (employee_id, leave_type_id, from_date, to_date, half_day bool, reason, attachment_id?, status, approver_id, decided_at), holiday_calendars (name), holidays (calendar_id, date, name), employee_holiday_calendar (employee_id, calendar_id), job_openings (title, department_id, employment_type, description, status, positions_count, hiring_manager_id, salary_range JSONB, public_token, public_enabled), applicants (job_opening_id, name, email, phone, resume_attachment_id, cover_text, stage, rejected_reason, source, created_from: form/manual), applicant_stages (name, position, is_hired, is_rejected), interviews (applicant_id, scheduled_at, type, interviewers JSONB, scorecard JSONB, summary), allocations (user_id, project_id, hours_per_week, from_date, to_date) [12.4], compensation (employee_id, comp_type, amount, currency, effective_from, effective_to), overhead_settings (monthly_base, currency, working_hours_per_week, effective_from).

### 12.8. Permissions (People) and sensitivity

A separate domain, because HR data must not leak:

| Permission | Grants |
|---|---|
| `people.read` | The basic employee directory, org structure, public fields |
| `people.read_sensitive` | Personal fields (date of birth, address, documents), salary bands in job openings |
| `people.read_compensation` | Employee compensation (salaries, rates) – the narrowest |
| `people.write` | Editing cards, lifecycle |
| `people.manage_leave` | Configuring types/quotas/calendars |
| `people.approve_leave` | Approving requests outside the manager line |
| `people.recruit` | Job openings, applicants, interviews, hiring |
| `finance.read_costs` | Aggregated cost/salary reports and cost, payroll recorded in Finance (in the finance domain, because it is money) |

System roles are updated: Owner/Admin – everything. The preset **Sales** role covers the sales workspace: `crm.*`, `deals.read/write`, plus read-only on projects and finance (a salesperson needs to see what is being delivered and what has been paid, but not change either). A new preset **HR** role (all of people.* except read_compensation, which is granted selectively). The **Finance** role gets `finance.read_costs` (sees aggregated salary costs, but not necessarily individual rates: read_compensation is granted separately). Member/guest – no people.* at all: the People section is absent from the navigation.

Every access to compensation and read_sensitive is additionally written to the audit (who looked at salaries).

---

## 12a. Content module

Plan: [2026-11-30-001](plans/2026-11-30-001-feature-content-planning-plan.md), units U1-U8. The SMM team's working process is in [content-smm-process.md](content-smm-process.md); moving an old plan in, in [content-plan-migration.md](content-plan-migration.md).

The content plan of the agency's own brands and its clients' brands: what goes out on which social account, when, and in whose words. The process it serves: agents set up brands and write drafts, the SMM Lead assembles tomorrow's batch, a person reads every publication and approves it in the app or tells the agent to, and an agent publishes exactly the approved text and records the link. Planning only: ordi does not post to the networks, and metrics after publishing are a later candidate. The module is `content` in Settings → Modules.

### 12a.1. Model

- **Brand** (`content_brands`): name, colour, content language, and the card writers read before they write: positioning, audience, tone, banned topics, banned words, banned symbols, things never to mention, number rules, and facts (`content_brand_facts`: text, source URL, confirmed or not). A brand belongs to a project, and the project is its access boundary (12a.3). A person or an agent with member rank on the project edits it (12a.3, 12a.4).
- **Network** (`content_networks`): workspace data in Settings → Content: kind, name, the character limit per part, image size presets. X (280), LinkedIn (3,000), Instagram (2,200) and Telegram (4,096) are seeded and editable.
- **Account** (`content_accounts`): one handle or page of a brand on one network, personal or a page. **Rubric** (`content_rubrics`): a brand's heading with a target share; the targets need not sum to 100. Accounts, rubrics and networks are archived, never deleted.
- **Publication** (`content_items`): one item for one account (one post on several networks is a group of linked publications, §12a.10). Type `post`, `thread`, `repost`, `quote`, `comment` or `reply_batch`; `publish_at` with its time zone; topic; text as ordered parts (`content_item_parts`; one for a post, one per tweet for a thread); media note; assignee (a person or an agent); rubric; blocker; source links; target URL (required for a comment or reply batch); published URL; an optional `external_key` per brand for `upsert_content`. Every text change writes a version (`content_item_versions`), shown with a diff. Comments (`content_item_comments`, kind `comment` or `review`) support mentions.
- **Idea** (`content_ideas`): brand, rubric, topic, description, source URL, priority, who proposed it, status `new`, `taken` or `dropped`. "Make a publication" writes the publication through the publication rules, links the two and marks the idea taken, in one transaction. The **rubric balance** compares each rubric's share of a brand's published and planned publications in a period with its target, and marks a rubric drifting past a workspace threshold (`content_rubric_drift_pp`, 10 points).
- **Media library** (`content_assets`, `content_asset_versions`, `content_item_assets`; U6, merged in #258): an asset has a brand, a type (cover, banner, card, screenshot, video, other), networks, a size preset or width and height, tags, a status (draft, approved, in use, archived), "used at", and versions. A version is a file with a comment, and a person can reject it with a reason. A publication pins asset versions in order. A new version changes no publication until a person re-attaches it. Attaching a draft or archived asset, or a rejected version, warns.
- **CRM touches** (U7): a comment or reply batch can be linked to a lead, a contact or a company. Linking writes a `social_comment` sales activity (`sales_activities.content_item_id`) on the lead, or on its open deal. The touch follows the publication: planned until it is published, completed with the URL when it is. The lead and company cards list the social touches. `log_lead_reply` records a lead's reply, a DM included, as a completed sales activity, with an optional follow-up. A DM is never a publication. A CRM reader who cannot open the brand's project sees a touch's type, channel, date and status, never its topic or links.

### 12a.2. Statuses and approval

- The statuses are fixed: `idea` → `draft` → `in_review` → `approved` → `published`, plus `paused`, which remembers the status it left and resumes to it.
- **Submitting** needs an active account, a rubric of the brand (when it has active ones: a brand without rubrics is not held to one), `publish_at`, a non-empty part and no blocker.
- **A person decides; the approval names who recorded it.** Approving and returning take the same project access as any review step (member rank on the brand's project, a guest of it included), from a person in the app or an agent over a token: the owner reads a draft and tells their agent "approved", and the agent approves it with `approve_content`. Every MCP description tells an agent to approve or return only when a person who read the publication told it to, never on its own judgement. Bulk approval ("1-3 yes") approves each publication against the version that was read. One that changed meanwhile is listed as changed and left in review.
- **The snapshot.** Approving freezes a snapshot of what goes out: the parts, the pinned media versions in order, the account (id, handle, network), the type, `publish_at` and the target URL. It is stored with its SHA-256 hash over a canonical JSON (`content_item_approvals`; the newest row is the live one). `get_content` returns the snapshot and its hash. `mark_published` takes the URL and the hash the agent published from, and refuses a stale one.
- **Edits after approval** send it back. Any change to the text, account, type, time, target or media of an approved publication moves it to `draft` in the same transaction that bumps its version, and records why. A change to an account's handle or network withdraws the approvals on it.
- **Returning** takes a comment, stored as a `review` comment. The publication goes back to `draft`, marked returned until the next submit, and its assignee and author are notified.
- The In review queue is a section of the Inbox, for whoever can approve in the brand's project: a member or admin of it. A publication is one row (when, brand, account, type, title) that opens in place to its whole text, every part of a thread. Only a publication opened at the version now shown can be ticked for bulk approval or approved on its own there; one that changes loses its tick and has to be opened again, and one refused as changed stays closed until its new text has loaded. The Inbox itself is one column kept short: a strip under its header names every section and jumps to it, a section folds on its heading (remembered on the device), and a section of up to six rows is shown whole, one of seven or more as five with the rest behind "Show N more". The count next to Inbox in the left menu, and the desktop tray's, includes these publications (`GET /inbox/count`, `review`).

### 12a.3. Access and guest visibility

A brand, its publications, ideas and media answer to the brand's project: someone who cannot open the project gets 404, and someone below member rank is refused writes. One helper resolves this on every read path: lists, cards, the calendar, the plan's text filter, files, notifications and MCP. A **guest** (a role without `projects.read`: a client or contractor on the project) gets less:

- a brand's name, colour and accounts, never its card;
- publications from `in_review` on (a paused one by the status it left), never ideas or drafts;
- comments made since the first submit, and no text versions or trail;
- no idea bank, no rubric balance and no media library; a media file only while a publication they can see pins it;
- they review (approve, return, comment) but do not edit;
- no CRM.

An agent works here as a person with its project role does: it creates, edits and deletes brands, accounts and rubrics, writes publications, ideas and media, and approves and returns publications, under the same rank checks, and the trail names it. A personal agent (Profile → Connections) holds at most member rank, so deleting or moving a brand stays with a project admin.

The live stream sends publication events to the project's people with `projects.read`. A guest reads publications when they ask, so a draft never reaches them on the stream. A notification about a publication is hidden once its reader could no longer open it.

### 12a.4. MCP and the proposal policy

| Area | Tools |
|---|---|
| Brands | `list_brands`, `get_brand`, `create_brand`, `update_brand`, `delete_brand`, `add_brand_account`, `update_brand_account`, `set_rubrics`, `connect_channel`, `disconnect_channel` |
| Networks | `list_networks`, `create_network`, `update_network` (settings.manage) |
| Publications | `list_content`, `get_content`, `list_to_publish`, `get_writing_brief`, `create_content`, `update_content`, `upsert_content`, `submit_for_review`, `approve_content`, `return_content`, `mark_published`, `publish_content_now`, `settle_content_delivery`, `create_review_link`, `list_review_links`, `revoke_review_link`, `duplicate_content`, `pause_content`, `comment_on_content`, `delete_content` |
| Ideas | `list_ideas`, `create_idea`, `update_idea`, `delete_idea`, `idea_to_content`, `get_rubric_balance` |
| Media | `upload_asset`, `list_assets`, `update_asset`, `reject_asset_version`, `delete_asset`, `attach_asset_to_content`, `detach_asset_from_content` |
| CRM | `link_content_to_lead`, `list_lead_touches`, `log_lead_reply` |

- Every write route of the module has a tool; a test (`content-mcp-parity.test.ts`) fails on a new route without one.
- `create_brand` takes the card, accounts and rubrics in one call, and creates all of it or nothing; `set_rubrics` adds and changes a brand's rubrics with their target shares in one call. Accounts and rubrics are archived, never deleted.
- `approve_content` and `return_content` are for a person's word: their descriptions, and those of every tool that touches status, say an agent approves or returns only when a person who read the publication told it to.
- Every write returns the text-check warnings and saves anyway: a part over the network's limit, a word or symbol the brand card bans, the em dash included. The web editor shows the same checks, from one function in `@ordi/shared`.
- `upsert_content` follows `upsert_task`: a re-run by the same key files no twin, and a person's edit since the last upsert is refused without `force`.
- **Proposals** (§16.2): setting a brand up and approving are plain writes and never wait. Under "Ask before irreversible actions" (ordi's own agent runs), these wait for a person:
  - the deletes: `delete_brand` (proposed by the id of the brand the agent found), `delete_content`, `delete_idea`, `delete_asset`;
  - `update_content` when it rewrites text the agent did not write or changes an approved publication; `upsert_content` with `force`; attaching or detaching media on an approved publication.
- The content tools are kept out of a task's run log, which a guest of the project may read. Their lines there name no text.

### 12a.5. The tomorrow digest

- **When.** Once a day, at the workspace's `content_digest_hour` (17 unless set, Settings → Content), read in the workspace time zone (`workspace_settings.timezone`). "Tomorrow" is the next local day in that zone.
- **Who.** People, never agents or guests, who can approve in a brand's project (member or admin) get that brand's publications for tomorrow. People assigned a publication tomorrow, in a brand they can open, get that publication. Someone with nothing tomorrow gets nothing.
- **What.** One notification, `content.digest`, lists the publications grouped by brand: time, account, type, topic and status, never the text. Anything not approved yet (an idea, a draft, in review, returned, blocked or paused) is flagged. It opens tomorrow in the plan's day list (`/content?mode=list&date=`). The email copy goes through the usual notification path, under its own profile switch `content.digest`. The bell hides the row once its reader can no longer open one of the brands' projects.
- **Once a day.** An hourly job claims `content_digest_runs(user_id, local_date)` and queues a `content.digest_due` event (who, which day) in one transaction. The notifications consumer builds the list again from the data and the reader's access at that moment. Before the hour nothing is claimed. After it, someone with nothing yet is looked at again each hour until the day ends, so a batch assembled later that evening still reaches them, once.

### 12a.6. Automation triggers

`content.submitted`, `content.approved`, `content.returned` and `content.published` are workspace events an automation can start on (§16.4), with an optional filter on the brand.

- The event's fields are the publication's id, its brand and the status it moved to (`returned` moves it to `draft`). Each event fixes the status, so there is no status filter.
- The run's brief names the publication and tells it to read the publication with `get_content`. The agent reads it under its own access, so text never travels in the event or the brief.
- An automation starts only when the identity it runs as could see the publication's project on the live stream: never for a guest, and never for an agent outside the project.
- A publication moved by an agent run starts no automation, so a publisher marking a post published does not start another run.

### 12a.7. Writing a first post

Plan [2026-12-24-004](plans/2026-12-24-004-feature-content-self-sufficient-plan.md), U1. Writing starts in the text, and every other field has a default the person sees and can change.

- **The composer** ("New publication") opens with the cursor in the text. The account is the one used last in this browser; the time is tomorrow at the hour used last for the brand, or 10:00, in the workspace time zone; the rubric is the brand's furthest below its target this month, or its first. Rubric, type, topic, assignee, time zone, target link, sources, media note and blocker are folded under "Details", with a one-line summary. It saves a draft, or saves and submits in one step. A topic alone can be saved too, as a draft or an idea, to hold a slot in the plan. Text typed and not saved stays in this browser for a week, with the account it was written for.
- **Photos and files** are added where the text is written: picked, pasted or dropped into the composer, or with "Add photo or file" on the card. They go into the brand's media library, in use, and are pinned to the publication in order (to every version of it, §12a.10). The composer uploads them before it creates anything, so a file that does not get in changes nothing.
- **A second part makes a post a thread.** Other types do not change on their own.
- **The card** has the same order: what was approved, the text, the account and time, the folded details, media. The fold opens by itself when something in it keeps a draft from review, and the card names what is missing.
- **The guided start** asks for the brand's name, the network with the handle (or a pasted profile link) and the project, and offers a new project to someone who may create projects. `POST /content/brands` creates the brand with its first `accounts` and `rubrics` in one transaction: the start sends one account and one general rubric.

### 12a.8. AI in the editor

Plan [2026-12-24-004](plans/2026-12-24-004-feature-content-self-sufficient-plan.md), U2. Under the text, in the composer and on the card, a person asks for a draft (from an idea or a few words, or from the notes already typed), a shorter text, one in the brand's tone, or one adapted to the account's network.

- **A suggestion never replaces the text by itself.** It appears under the text with what it would change and the same text checks. "Use this text" puts it in as an unsaved change that can be undone; "Dismiss" drops it. When the text changed since the request, the suggestion says that using it replaces the newer text.
- **It is a turn of the ordi assistant**: `assistant.use`, the workspace's Claude credential, the assistant's switch and its monthly limits per person. The turn is given no tools, ordi's included, so all it can do is answer. It is not listed among the person's conversations, and only they can read it.
- **What it is told** is built from the brand card: language, positioning, audience, tone, bans, number rules, confirmed facts only, and the network's limit. It is told never to invent a number, a name or a fact.
- **Without it the editor is complete.** Someone who cannot use the assistant sees nothing about it; someone with `agents.manage` sees where to turn it on.
- **An agent writes itself**: `get_writing_brief` (`POST /content/writing-brief`) returns the same rules and task, saves nothing and spends no turn.

### 12a.9. To publish

Plan [2026-12-24-004](plans/2026-12-24-004-feature-content-self-sufficient-plan.md), U3. For what a person publishes by hand.

- **The queue** (Content → To publish, `/content/publish`, `GET /content/publish-queue`) lists approved publications that are overdue or go out today in the workspace time zone, the longest waiting first, each with its approved snapshot: every part to copy, the media to download, the network to open and the field for the link. X and Threads open with the text already in their composer when it is a single part without media. The next seven days are folded below, and open when nothing is due today. The card of an approved publication says when to publish it and links here. A guest of a project has no queue.
- **Only the snapshot is shown, and only the snapshot can be marked published.** The link is sent with the snapshot's hash. When the publication changed since its approval the API refuses, and the person is told not to publish the text they copied.
- **The reminder.** When an approved publication's time comes, one notification (`content.publish_due`, with email under its own profile switch) goes to its assignee; with nobody assigned, to its author, or to whoever approved it when the author cannot publish it. Only a person who may mark it published is told, and none goes for a publication an agent is assigned to. Until it is published it also stays in that person's Inbox under "To publish", and in the Inbox count (`GET /inbox/count`, `toPublish`). The `content_publish_reminders` ledger keeps it to one per publication and time; a time that passed more than a day ago is not reminded of.
- **Approved after its time** (a client who answered late, for one), a publication is reminded of once it is approved, however long ago its time was. The person who publishes it hears once, ten minutes after the last such approval of theirs or an hour after the first, in one message for all of them: one is named, several are counted. It says that they are late, and is the same notification type with the same switch. An approval replaced by a newer one before the message is written is not told of; the newer one is. Reminded of at its time, then changed and approved again, a publication is reminded of anew. The approval itself notifies nobody.
- An agent reads the same queue with `list_to_publish`.

### 12a.10. One post, several networks

Plan [2026-12-24-004](plans/2026-12-24-004-feature-content-self-sufficient-plan.md), U4.

- **A group of publications.** Each account has its own publication, with its own text, limit, status, approval, snapshot and link; `sibling_of` ties the group together. Approving, returning or publishing one changes no other.
- **Written once.** A new publication can take several accounts of one brand. The text of the first is everyone's until a version is changed for its own network. Saving creates all of them in one transaction (`POST /content/items` with `also`), and submitting sends each to review. The versions share the time, topic, rubric, assignee and idea they start with. An account of another brand is added with "Another network" on the card, which drops the rubric and assignee.
- **On the card**, "Also on" lists the other versions the reader may see, each with its status, adds one for another account, and copies the text to versions that are still an idea or a draft. Each is written against the version read, so one changed meanwhile is refused.
- **The preview** shows a text as a post of its account, with its media, what is over the limit, and roughly where a phone hides the rest behind "more" (LinkedIn, Instagram, Facebook, and long posts on X). Networks do not publish that place, so it is marked as approximate; for other networks nothing is claimed.
- Over MCP: `create_content` with `also`; `get_content` lists the group under `otherAccounts`; `duplicate_content` adds a version; `update_content` writes the text of each.

### 12a.11. Publishing to Telegram

Plan [2026-12-24-004](plans/2026-12-24-004-feature-content-self-sufficient-plan.md), U5. ordi publishes to a Telegram channel through the brand's own bot. Every other network is published by hand (12a.9). The code of one network sits behind the interface in `domains/content/publishers/types.ts`.

- **Connecting** (the brand card → a Telegram account; `PUT /content/accounts/:id/channel`) takes the bot's token and the channel. ordi checks that the bot may post there before it saves. The token is stored encrypted like other credentials, never returned, and removed from every error. Without a token pasted again, a saved one stays with its channel. Connecting another channel sends the account's approved publications back to draft, as a changed handle does.
- **Connecting is the consent.** What is approved after it goes out at its time without anybody. What was approved before, or whose time passed more than an hour ago (ordi was down), waits for "Publish now". Posts and threads only. Before the approval the card and the client's page say which it will be: at its time, at once when its time passed within the last hour, or only when a person publishes it.
- **Exactly the approved snapshot**, as plain text with no markup, so characters appear as approved. Media go with the first part: as its caption up to 1024 characters, otherwise as a post right before it. What Telegram would refuse (too long, too many or mixed files, over 10 MB for a photo or 50 MB in all) is said on the card beforehand.
- **Never twice.** Telegram has no idempotency key, so ordi keeps one delivery per approval, claimed by one worker, and writes down each message before it sends it. It tries again by itself only what certainly was not sent: a rate limit, or no connection at all. A timeout, a dropped connection, a 5xx or a crash in between leaves the delivery "may already be there": ordi never sends that one again, and a person looks in the channel and says what is there. A thread that stopped halfway goes on after its last sent part. An answer about an earlier attempt is refused, and a channel disconnected while a retry waited does not send it when it is connected again.
- **While something of it is or may be in the channel, the publication holds still**: no edit, pause, new approval or delete until it is settled.
- **States** on the card and in "To publish": scheduled, sending, waiting to try again, failed with Telegram's reason, may already be there. A failure notifies whoever pressed the button, or else the first person among the assignee, the author and the approver (`content.publish_failed`, with its own email switch). Nobody is reminded to publish what ordi sends itself.
- **Over MCP** with the same rights: `connect_channel`, `disconnect_channel`, `publish_content_now` and `settle_content_delivery`. In a run that asks before irreversible actions, publishing now waits for a person, and so does approving or resuming a publication that ordi would then publish by itself. `get_content` tells an agent not to post what ordi sends.

### 12a.12. Client approval by link

Plan [2026-12-24-004](plans/2026-12-24-004-feature-content-self-sufficient-plan.md), U6. A client who has no account approves publications on a page. A client who works in ordi is a guest of the project (12a.3) and needs no link.

- **The link** (Content → Client approval, or the menu of a publication in review; `POST /content/review-links`) is made by a member of the brand's project for up to 50 publications of one brand that are in review. It works for 14 days unless another term up to 90 is chosen, and can be turned off at any moment. The team sees when it was last opened and how many of its publications still wait. The token is stored hashed for the lookup and encrypted so it can be copied again; a read-only token of the API never gets the address.
- **The page** (`/r/{token}`) shows only what is in review now among those publications, each as it will go out: the account, the channel ordi would publish it to by itself, the whole text, the media, the time in the reader's zone and the post it answers. Topic, rubric, comments, people and other publications are not sent to it. An unknown, expired or turned off link all answer the same 404. A post the client answered keeps its place on the open page, with their answer and without buttons, until the page is loaded again; one that was answered elsewhere or taken back meanwhile stays the same way and says that it no longer waits.
- **A decision is held to what the page showed**: the version, the snapshot it would freeze and the channel it would go to. When the text, the time, a file, the account's handle or the channel changed meanwhile, the decision is refused, and the page shows the post as it is now and asks to read it again. Nothing is approved unseen.
- **The link proves a link, not a person.** The approval, the review comment and the trail have no author from the workspace: they say "via client link" with the name the visitor typed, if any. The client's words are kept as plain text. A returned publication notifies its author, its assignee and whoever made the link: the bell names the publication, who returned it and the start of their comment, and its card quotes the comment above the text. A corrected one appears on the same page once it is in review again.
- **An approval through the link is an approval**: a publication of an account connected to Telegram then goes out by itself at its time. The reminder to publish by hand counts whoever made the link as the approver.
- **Over MCP** with the same rights: `create_review_link`, `list_review_links`, `revoke_review_link`. The link is for the client, and the tools tell an agent never to decide through it. A run that asks before irreversible actions is not given the address: approving there waits for a person, and the person copies the link in the app.

---

## 13. Integrations

### 13.1. Git (GitHub, GitLab, Gitea)

**Purpose:** tasks are linked to real code: branches, commits, PRs/MRs are visible from the task, and statuses move automatically.

**Connection (integrations.manage):**
- GitHub: a GitHub App via the manifest flow – ordi creates the App in one click
  (POST the manifest → GitHub returns the credentials via a one-time code);
  the webhook and permissions are registered centrally, and installation webhooks
  create the connection themselves and sync the repo list. The App credentials
  (app id, private key, webhook secret) are stored in
  workspace_settings.integrations (secrets AES-GCM). The legacy path (OAuth
  app / PAT) keeps working.
- GitLab / Gitea (including self-hosted): instance URL + access token; a webhook on the repo/group with a secret.
- Credentials are encrypted (AES-GCM, key in env). Settings → Integrations: connection status, list of repositories, health of recent webhooks.

**Binding:** project_repositories: in the project settings a project admin binds one or more of the connection's repositories.

**Auto-linking (incoming webhooks `/api/v1/integrations/git/{provider}/webhook`, signature verification):**
- Parsing the `KEY-\d+` pattern in the branch name, commit messages, PR/MR title/description.
- A match found in a repository bound to the project → git_links (branch/commit/pr) on the task; the PR state is updated by events (open/merge/close).
- Task panel: a Git section: branches, recent commits, PRs with status and link.

**From the task side:** a "Copy branch name" button: generates `{type-prefix}/{key-42}-{slug}` (the pattern is configured on the project).

**Status automations (git_automation_rules, per project):** a configurable map: branch_created → In Progress; pr_opened → In Review (if the status exists); pr_merged → Done; pr_closed without merge → nothing/configurable. Executed via the bus (`git.pr_merged` → a handler in projects/automations.ts); the status change is written to activity with actor_type=integration.

**Pull requests (GitHub and Bitbucket Cloud; plan 2026-12-24-001, U1).** Besides the links on tasks, ordi keeps each pull request of a repository bound to a project as a record of its own, whether or not it names a task:
- Events: `pull_request.opened` (also when reopened), `pull_request.updated` (the head commit changed), `pull_request.merged`, `pull_request.closed`, `pull_request.ci_failed` (once per head commit). Each is published once per project the repository is bound to, so nobody learns of a project they cannot open. The task-level `git.*` events and the status rules above do not change.
- An event is a change of the record, not a delivery: a redelivery announces nothing, and an older delivery never overwrites a newer one.
- The tasks a pull request belongs to are the ones its title, description or head branch names, among the projects bound to that repository.
- Failed checks: on GitHub a completed check suite with the conclusion failure, timed_out or startup_failure; on Bitbucket a commit status FAILED. A failure that arrives before the pull request is announced when the pull request opens or moves to that commit.
- An event about a commit an agent run pushed carries that run as its origin, so it starts no automation (16.4). Merging or closing the pull request is not a push and carries none.
- Only a delivery with a valid signature writes these records. An unsigned delivery, accepted when there is a single connection, links tasks and nothing more.
- The GitHub App asks for `checks: read` and the `check_suite` event for this, and for `actions: read` to read the logs of failed jobs ("Failed builds" below). An app created earlier keeps working without them; Settings → Integrations says what each missing piece costs, what to change on GitHub and which accounts have to approve it.

**Pull request reviews by an agent (GitHub and Bitbucket Cloud; plan 2026-12-24-001, U2).** A project chooses an agent that reviews the pull requests of its repositories. Off by default.
- **When.** Automatically when a pull request opens, reopens, leaves draft or gets new commits, once per commit whatever the outcome; commits pushed while a review waits are read by that review, commits pushed while it runs get one of their own. By hand at any time none is active, also for a draft and with automatic review off. A repository of several projects is reviewed by one: the project of the linked task, else the first that switched review on. Agents' own pull requests are reviewed too.
- **Limits**, checked before anything is spent: the changed lines (3,000 by default), and a monthly budget for the project ($25), which counts what its reviews cost this month plus the full limit ($2 each) of every review still going and of this one. What is not reviewed leaves a review with the status skipped and a reason.
- **What the agent gets.** The repository's files at that commit and three read-only tools; the diff, the pull request's text, what it reported before and the project's own instructions; and, on a private repository, the task, its comments and up to five published knowledge base pages that everyone on the project can read. It can run, change and post nothing.
- **What comes out.** At most 15 findings, major or minor, each with its file and line, and a comparison with the task: missing, not asked for, unclear. ordi posts them as one review with comments on the lines, always as a comment, never as an approval or a request for changes. A later review marks the findings that are fixed and does not repeat the open ones.
- **Public repositories** (and those the forge says nothing about) get two passes: the posted one is given nothing of the task, and a second compares the change with the task and stays in ordi. The visibility is read again right before posting.
- **The task** gets one comment by the agent when there is something to say: new findings, or something missing or not asked for. Who asked by hand is mentioned. No status is moved.
- **Back to the author.** When a run of an ordi agent opened the pull request, a finished review with an open finding, or with something missing or not asked for, goes back to that agent: an ordinary run on its task, on the same branch and in the same session, with the findings quoted as data. It checks each one, fixes the ones that are right and answers in a comment on the task. This happens on its own only when the reviewed commit is the head and was pushed by that agent, the pull request is open and its repository usable by the project, the task is neither done nor cancelled and still the agent's, and the agent is enabled and on the project. All of it is checked again when the run's turn comes, against the commit the branch has then: a run that may not start any more ends as cancelled, with the reason on the review. It does not depend on whether the review could be posted.
  - *Two rounds.* At most two such runs per pull request, counted together with those for a failed build (below) and whatever became of them; one that ended before the agent started gives its round back, unless a person cancelled it, and the review says why; it is not sent again on its own. After that a review with something to fix leaves one comment on the task, addressed to its reporter and assignees, that a person has to decide; when the agent may not comment, they are notified instead. It is not repeated until a person sends the author a review by hand. The reviews themselves go on.
  - *By hand.* Anyone with write access to the project and the right to assign the agent can send a finished review to its author, any number of times and also when somebody else pushed the head commit. That takes no round. The same request by an agent, or by an automation's run, needs the same rights, is held to the automatic conditions and takes one.
  - *The author is working.* Nothing starts beside its run. When that ends, the newest review follows if its commit is still the head; a commit pushed meanwhile is reviewed instead.
  - *Project secrets.* Such a run carries nobody's access and so gets no project secrets, also when a person sent it. It starts from what the forge has; commits an earlier run could not push stay on the worker, unpublished.
- **Failed builds (U4).** A second switch of the same settings, off by default and independent of automatic review: when the checks of a pull request fail, an agent finds out why. It uses the project's review agent, instructions, size limit and monthly budget.
  - *When.* Once per commit whatever the outcome, three minutes after the first failure, so that checks failing together are read together. The forge is asked again then: when the commit is no longer the head, the pull request is closed or nothing fails any more, the build is recorded as not needed and nobody is told. A person's draft is left alone until it is ready for review; an agent's own draft is not. A repository of several projects is handled by one of them, chosen as for reviews among those with the switch on.
  - *Who.* The author, when it is an ordi agent that could be sent a review's findings and has a round left: an ordinary run on its task with the failing checks and their logs quoted as data, told to fix the cause and never to weaken the check, and to change nothing when the failure is not its doing. In every other case the project's agent, which only reads. When both rounds are used, the project's agent explains the failure and the one comment that asks a person to decide goes out as well. A run of the author's that ended before the agent started gives its round back, and the project's agent takes the build; it does not go to the author a second time. A build that waits for the author's present run goes to the project's agent as soon as the author may not go on. With the switch turned off, a run of the author's that has not begun is ended.
  - *What it reads.* Up to five failing checks: name, description, annotations, and the log of a GitHub Actions job or a Bitbucket Pipelines step, without colours and times, cut to its errors and its end. Of any other CI only what it reports to the forge. With them the diff and the files at that commit. It gets no text of the task and no knowledge base page.
  - *Secrets.* The values of every project the repository belongs to, and whatever looks like a key or a password, are taken out of the logs and of what the checks say of themselves before any of it reaches a model or is stored. When a secrets provider does not answer, the build is not read.
  - *What comes out.* The cause, up to five pieces of evidence, a suggested fix, where the failure comes from (the change, a flaky check, the infrastructure, something else, unclear) and how sure the agent is. The agent leaves it as a comment on the linked task, in Ukrainian or English as the task is written, and it stays with the pull request; when the comment could not be left, the record says so. Nothing is posted to GitHub or Bitbucket.
  - *When it is not read,* the record says why: no agent or a blocked one, too large, the budget, a fork on Bitbucket, checks or logs the connection may not read, or nothing in them to go by. Nobody asks for it by hand, and its run has no Retry: the next failing commit is read anew.
- **Rights.** Project members read the settings, the pull requests, the reviews and the failed builds. Settings need project admin rights and the right to assign the chosen agent; asking for a review, or sending one to its author, needs write access and the right to assign that agent. Settings changes and requests are in the activity log. Everything is available over MCP with the same rights (section 16).

**Reliability:** webhooks are processed idempotently: a delivery id is remembered once the signature is checked, and forgotten when processing fails, so the forge's Redeliver runs it again; manual resync of a task's links.

### 13.2. Outgoing webhooks

webhook_subscriptions (settings): URL + secret + a list of events from the catalogue in 3.3. Delivery by a worker: HMAC-SHA256 signature, retry with backoff (5 attempts), a delivery log with the response. This is the path for external systems (a Telegram bot, n8n) without polling. Subscribers get the events as 3.3 describes them: `invoice.overdue` once per overdue spell, not with every reminder.

### 13.3. Internal automations (built-in rules)

Not an automation builder (trade-off, 22), but a fixed set of configurable rules, each toggled on/off in settings:
- deal.won → suggestion to create a project (14.3a).
- project.completed → invoice suggestion when there is unbilled time.
- quote.accepted → conversion suggestion.
- git rules (13.1).
- an invoice past its due date → reminder (11.6), on the reminder rules' own schedule; `invoice.overdue` is published separately (3.3).
- cycle end date reached → suggestion to complete the cycle.
- applicant.hired → create an employee + start the onboarding checklist (12.3).
- leave_request submitted → notification to the manager; decision → to the employee (12.2).

---

## 14. Cross-cutting subsystems

### 14.1. Dashboard (home screen)

Widgets subject to permissions: My tasks today/overdue; the active cycle of my main project; receivables and overdue invoices (finance.read); deals by stage (deals.read); a feed of recent events (filtered by access). A single response from `/api/v1/dashboard`.

**Custom dashboards** (reference: Plane Dashboards). Besides the home dashboard: user dashboards with widgets on a grid (drag/resize). Widget: a configurable query of the form "for these entities, grouped by X, show metric Y": types bar / line / pie / number / table; sources: tasks (filters as in lists), invoices, deals, time; group by: status/type/priority/assignee/project/client/period; metric: count / sum (amount, estimate, duration). Dashboard visibility: private | workspace. Widget data is computed by the backend in a single endpoint with permissions enforced (accessibleProjectIds + the permission of the source's domain: a widget over invoices is not rendered without finance.read).

### 14.2. Command palette and search

`Cmd/Ctrl+K`: entities (companies, contacts, deals, projects, tasks by number/text, KB pages, invoices/quotes by number), actions ("Create…", "Go to…", "Start timer…"), recent items. Results are filtered by permissions (the search service accepts accessibleProjectIds/space ids). Backend: FTS + trigram, ranking: exact number > title > body.

### 14.3. Notifications

In-app (bell, read/unread, jump to the entity) + email duplication per type, set in the profile. Types: mention, assignment, comment on my task, status change of my task, quote accepted, payment, overdue, deadline today, git PR merged on my task, sales work digest, a publication returned or a mention on one, and the tomorrow digest of publications (`content.digest`, section 12a.5).

The sales work digest runs hourly, but for each active human user with `crm.read` it is created at most once per their local date, and only within the local 08:00–18:00 window. The summary includes overdue, due today, waiting reply, nurture due and no next action; deal work is added only with `deals.read`. The ledger `sales_digest_runs(user_id, local_date)` also records an empty morning, so that later activity does not produce a second "morning" digest. The email copy is controlled by a separate preference `sales.work_digest`.

Background notification/reminder emails do not perform SMTP I/O inside the outbox consumer. The consumer atomically writes the notification and an idempotent `email_deliveries` row, and a separate worker sends it with retry and stale-claim recovery. Interactive document sends, where the user needs an immediate result, remain synchronous.

### 14.3a. Suggestions

What costs a small company money is mostly what does not happen: a won deal nobody made a project for. ordi looks for it and offers the next step. Nothing runs without the person's click, and no AI is needed.

- **A suggestion** says what was noticed, the numbers and dates it rests on, and one action (at most two) with a preview of what it will make or send. It is accepted, changed first ("Edit first"), put off until tomorrow, three days or Monday, or marked not needed. Later and not needed can be undone; what ran cannot, and the card links to the result. Closed, it reads back as its title and what came of it, without the reasons, quotes and drafts. A failed action leaves it open with the reason; one that got no answer may have worked, so it stays decided and says so. Accepting names the action and the version that was read: if it changed since, nothing runs and the current one is shown.
- **Whose it is.** One person's: the first of those the check names who is active and has the access. Access is checked again on every read and on accept. An agent gets none; a person's token reads and decides them within its scopes. Accepting runs the action's MCP tool as that person, with the permissions of the request that accepted.
- **Quiet.** One per record and reason. It closes by itself when it is no longer true. Decided, it stays silent until something new happens. A person gets three new places a day (1 to 10), at most two of one kind, on the workspace's working days and within their hours (09:00 to 18:00 in their time zone); the rest wait under "more" and compete again the next day. One that closed by itself before it was seen gives its place back. The Inbox number and the launcher's dot count only today's that have not been seen. No bell, no email.
- **Where.** Inbox → "ordi noticed", and the assistant's sidebar above a new conversation. "Discuss" opens a conversation about it.
- **Switches.** Per kind and as a whole: Settings → Workspace for everybody, Profile → Notifications for oneself. Off for the workspace wins.
- **A check** is one file in `apps/api/src/domains/suggestions/checks` (query, thresholds, words in both languages, action) and one line in its `index.ts`; the engine, the card, the settings and MCP know no kind by name. Checks run hourly and a few seconds after the events they name.

| Kind | Noticed | For | Action |
|---|---|---|---|
| `deal_won_no_project` | A deal won in the last 60 days has no project | The deal's owner, else the client's, else who made the deal | Set up the project: the dialog of 7.5. Or create an empty one, linked to the deal and its client |
| `lead_unanswered` | The last word on a lead or an open deal is the client's reply, and for 2 working days nobody did, noted, quoted or planned anything for that client. Not for a reply that is only thanks, an absence notice or a refusal | The owner, else the client's owner, else who made it | Answer: the form opens on a draft with one line to write; sending it copies the text and records it as sent to whoever replied. ordi sends nothing itself. Or plan it for a day |
| `sales_stalled` | A lead waiting for a reply for 5 days, or an open deal for 10, with no sign of life and no next step planned, an overdue one included. Not for a deal expected to close more than 30 days ahead, a lead that said no, an owner who has left | As above | Write, as above, or plan the next step |
| `task_stuck_in_review` | A task in a review status of the team's (not the client's) for 3 working days with no comment. Not while a question on it is open or an agent works on it | The reporter, else the project's lead | Its pull request was merged after it came to review: mark it done. Somebody else's: ask those who can open it, in a comment. Theirs, or one an agent is assigned to: open it, or mark it done |
| `task_due_not_started` | Due on the next working day (on a Friday, the weekend too), in backlog or to do. Not when it was made, given or dated today, starts later, is blocked, has a branch, logged time or a subtask under way | The assignee | Start it (unless the first in-progress status is one that waits or tests), or move the deadline |
| `content_due_not_approved` | Publications that go out by the end of the next working day and are in review or drafts; one card per brand, a post for several accounts counted once. Dismissed, it is silent for that day's publications | In review: who may approve, preferably not the author. A draft: its writer | Up to three: approve, with the exact texts and accounts shown, and said when ordi then publishes it by itself (12a.11). A finished draft: send to review. A post ready for only some of its accounts: open the plan. Otherwise: open it, with what is missing |
| `content_empty_week` | From Thursday: a brand that published in at least 2 of the last 4 weeks has nothing dated next week | The project's lead, else who has been writing for the brand | Give the undated drafts a date, else make a draft of the most important free idea, else open the plan |
| `hours_not_invoiced` | Billable hours of a finished month are on no invoice, an hour or more per client and currency; for a client billed during the month, hours 14 days old | Whoever may write invoices: the client's owner, else a project's lead, else the longest-standing | Create the draft invoice the card shows, or open Bill hours with the same selection. When none of the hours has a rate, open the project's rates |
| `budget_running_out` | A project's budget (8.1) is three quarters used, or will not be enough by the forecast, or is used up; the highest of these only. Projects with hours or expenses in the last four weeks. Each is said once for a budget, as a card of its own, so a higher level reaches a person who put the lower one off; raising the budget starts over, and so does a new month of a monthly one | The project's lead, else the client's owner, else whoever may write finance. A lead without `finance.read` hears of the hours only; when the money is worse, the next person who may see it gets a card too. For a reader without `finance.read_costs` the money is counted without payroll, and the card says that payroll is not counted; when payroll makes it worse, the next person who may see costs gets a card of their own, which does not go to messengers | Open the budget; when it will not be enough, a project admin may raise it: the form opens on what the forecast comes to |
| `invoice_overdue` | An invoice is 3 to 180 days past due with money still owed, no reminder went out in the last week, and no reminder rule will write within a week; or a reminder a person sent did not go out, with the reason. Never when its reminders are paused | Whoever may send invoices: the client's owner, else the project's lead, else who made the invoice | Send the reminder the card shows, edited or as it is (11.6). With no billing email, open the client; with no outgoing email, open the invoice |
| `request_outside_scope` | A client's request looks outside the project's scope or, lower, it is not clear, and nobody has answered; or a round of revisions is beyond the number agreed, by the count (8.8) | The project's lead, else the client's owner, else whoever may write a quote | Prepare a change order for it (11.2a), for who may; else open the request beside the scope. Or say that it is in the scope |
| `accepted_not_invoiced` | A client accepted a quote or a change order at least 2 working days ago (and not over 180 days), and it has no invoice, or only a canceled or deleted one. Silent for a quote whose project is billed by the hour or by a recurring invoice, and when an invoice written by hand covers it: one of the same amount, or one for its project that is large enough. When such an invoice may cover it, the card says which | Whoever may write invoices: the client's owner, else the project's lead, else who made the quote | Create the draft invoice, or open the document |

What went quiet (a reply, a lead, a deal, a review) is left alone after 60 days: it was dropped, not forgotten. A date somebody set is not: a task due tomorrow or a publication going out tomorrow counts however old it is. None of them looks at projects that are not active or clients that are paused or archived. How they rank against each other is one scale, in `scores.ts`: a client who waits, a deal that slips, what is due tomorrow, what is merely slow. A suggestion left undecided loses weight from its third day, except that a client who still waits does not.

`hours_not_invoiced` leaves out hours that something else pays for, judged by what was invoiced before (`finance/how-billed.ts`), since a project has no field for it:

- a recurring invoice for the project, or for the client as a whole: everything it covers, also after it ended. It goes by the days the billed hours were worked, not by when their invoice was made. Not when hours worked after its first week were invoiced next to it; and when it replaced hourly billing, the hours from before it are still owed;
- a quote accepted for the project, or an invoice made from one: a fixed price, unless the project was invoiced by the hour; a change order is neither, and the hours it pays for are not counted at all (11.2a);
- an invoice written by hand for the project: its hours up to that day, and after hourly billing only those done since. With no hourly rate agreed either, the project has a fixed price;
- an invoice written by hand that names no project cannot be judged: hours without a rate are left alone, hours with one that it may cover are suggested with a link to that invoice to check.

It looks back six finished months. The card shows and bills only projects its person can open, and counts the hours in the others. Dismissed or accepted, it is silent until the next month closes.

### 14.4. Activity log and sensitive data

Every service mutation writes a record: actor (user/agent/system/integration), action, diff (old/new values of the changed fields). An Activity tab on the company/deal/project/task/invoice; a global feed (audit.read) with filters by actor/type/period. Records are immutable.

A full diff is dangerous: without restrictions it would duplicate salaries, personal data and secrets into a permanent immutable table. Therefore:

- **Redaction registry.** For fields marked as sensitive (compensation.amount, employees.sensitive, salary_range in job openings, any fields under people.read_compensation/read_sensitive), the diff does NOT record values. Only the fact of the change is recorded: `field: "compensation.amount", action: "changed"`, without the old/new value. A reader of the history sees that the salary was changed, when and by whom, but not the amounts.
- **Tokens and secrets – never.** api_tokens.hash, webhook.secret, git credentials and passwords never get into the diff under any circumstances (excluded at the serialiser level, not just redacted): for them even the fact record contains no material.
- **Record sensitivity flag.** Records concerning HR/compensation entities have `sensitivity: sensitive`. This controls (a) visibility (such records in the general feed are visible only with people.read_sensitive/compensation, not to anyone with audit.read) and (b) the retention policy.
- **Retention policy.** Regular audit is kept indefinitely (an audit of business actions is valuable). Sensitive audit has a separate, shorter retention window (configurable, e.g. 24 months), after which the fact values beyond the term are cleaned up: minimisation of the sensitive trail. The very fact of access to compensation/sensitive fields (viewing, not only changing) is also written to the sensitive audit (who looked at salaries), as stated in 12.8.

Redaction is applied centrally in the layer that builds the diff (a single serialiser with a registry of sensitive keys), so a new sensitive attribute is covered by adding it to the registry rather than by edits across all services.

### 14.5. Files

Presigned upload to S3, attachment registration, a 25 MB limit, image/PDF previews, antivirus scanning is not implemented (trade-off), executable file extensions are blocked.

`/presign` returns `fileKey` together with a `keyToken` signature; `/register` refuses without this
signature. Otherwise registration would be a way to obtain a link to
any object in the bucket, not just the one that was just uploaded.

**Files inside rich text** (images in tasks, KB, descriptions) cannot
rely on the session: `<img>` does not send `Authorization`, and the desktop app works with a
bearer token from the origin `tauri://localhost` and has no cookie at all. Storing a presigned
S3 URL in the document is not an option either – it expires, and the document breaks
within an hour. So the file streams through the API behind an unguessable path,
`GET /api/v1/files/{id}/{expiry}.{signature}`, where the signature is an HMAC of the
attachment id and the expiry under `AUTH_SECRET`. A link opens the file for about an
hour (the expiry is rounded up to the quarter hour, so the browser cache keeps working),
then answers 404; links from before links expired are refused too. Rotating `AUTH_SECRET`
invalidates every link at once.

The document keeps the path it was saved with, and every API response signs the paths it
carries afresh for the reader it answers – after the route has decided that reader may see
the document. An embedded file therefore opens for exactly the people who can read the
document, and a link copied out of it dies within the hour. A file that hangs off a record
(a company's Files, an employee's documents) is signed only for readers of that record.
A path that comes in with a write is kept only if its sender was handed it within the last
day or may open the file on their own; any other is stored dead, so pasting an old link
into one's own note does not bring the file back. `GET /attachments/{id}/url` gives a link
to a loose file (no record) only to its uploader and to readers of a record that names it
(a leave request, an expense, an applicant, a PDF page), and those records may name only
the caller's own upload.

The document stores a **root-relative path**, not an absolute URL: the web app
resolves it against its own origin, the desktop app against the configured instance, so
moving to another domain does not break every image ever inserted.

### 14.6. Import/export

CSV import: companies, contacts, tasks (column mapping, dry run with an error report, transactional apply). CSV export: any list in its filtered state (the export permission of the corresponding domain). KB export: a Markdown archive of a space. Full backup (DB PITR + attachment replication) and RPO/RTO targets: section 19.2.

### 14.7. Settings (map of sections)

| Section | Contents | Permission |
|---|---|---|
| Workspace | Name, logo, details for PDFs, working days, suggestions (14.3a), solo mode (14.7a) | settings.manage |
| Users | Invites, roles, deactivation | users.manage |
| Roles | Permissions matrix editor | roles.manage |
| Projects | Project types, templates, default workflow, task types (workspace), labels | settings.manage |
| CRM | Deal stages, company statuses (labels) | settings.manage |
| Custom fields | Registry by entity | settings.manage |
| Finance | Numbering, tax rates, expense categories, reminder rules, email templates, default currency | finance.settings |
| Time | Billable default, estimate units | settings.manage |
| Content | Networks with their limits and size presets, the rubric drift threshold, the hour of the tomorrow digest | settings.manage |
| People (HR) | Departments, positions, absence types and quotas, holiday calendars, recruitment stages, onboarding templates | people.manage_leave / people.recruit |
| Compensation and overhead | Overhead base, working hours/week, rates | finance.settings + people.read_compensation |
| Integrations | Git connections, outgoing webhooks | integrations.manage |
| Agents | Claude and Codex access, agents and their profiles, connectors per agent, the Assistant card (on or off, monthly limits per person, this month's usage), the Voice card (transcription for dictation) | agents.manage |
| API tokens | Your own tokens | anyone (their own) |
| Audit | Global feed | audit.read |
| Trash | Soft-deleted items, restore/hard delete | settings.manage |

### 14.7a. Solo mode

The same product, presented for one person.

- **First run** asks "Do you work alone or with a team?". Alone leaves on projects, CRM, knowledge base, time, finance, the assistant and agents, and switches off People, Resourcing, Dashboards and Content. Every module can be switched back on in Settings → Modules.
- **An existing workspace never changes by itself.** While exactly one person is active and nobody is invited, Settings → Workspace offers the switch, which turns off People and Resourcing only. The API refuses it when anyone else is active or invited. A team that shrinks to one person stays a team until that person chooses otherwise.
- **What is hidden:** People and Resourcing, role administration, the team card on the dashboard, leave notifications, visibility choices; and assignees, project leads, record owners and member lists. The second group comes back as soon as an active agent employee exists, because then there is someone to give work to.
- **Assignment underneath:** a task created with no assignee belongs to the one person, imported and recurring ones included, and "My tasks" also lists tasks with no active assignee, in the UI and over MCP alike.
- **Growing into a team:** inviting a person, sending an invitation again, or reactivating someone ends solo mode and switches back on exactly the modules it had switched off. The invite dialog says so beforehand, and says that the person will see every project and knowledge space that is not private (visibility was not offered in solo mode: projects made in the UI start private; those made over MCP or the API, and knowledge spaces, start open to the workspace). No data changes.
- **Access control is untouched.** Solo mode is presentation only; the API checks every request as before.
- Stored as `workspace_settings.solo_mode` (null for a team, otherwise the modules it switched off). Turning it on and off is recorded in the activity feed.

### 14.8. Customisation (summary of capabilities)

Everything below is data, not code: task statuses per project (+ workspace default), task types (workspace + per project), project types, project templates (a full blueprint), task templates, recurring tasks, intake forms per project, KB page templates, page visibility, pipeline stages with probability, absence types and quotas, holiday calendars, recruitment pipeline stages, onboarding templates, custom fields of 8 types on entities (including employees/applicants), custom roles with a permissions matrix, saved views personal/shared/workspace, custom dashboards with widgets, document numbering format, email templates, reminder rules, git automations per project, branch name pattern, time rates per project/per user, overhead, PDF language per document.

---

## 15. REST API

### 15.1. Conventions

- Base `/api/v1`, JSON; auth: cookie or a Bearer token. Every route: guard(permission) or public().
- Resource CRUD + verb operations: `POST /invoices/:id/send`, `POST /quotes/:id/convert`, `POST /tasks/:id/move`, `POST /cycles/:id/complete`, `POST /time/timer/start|stop`.
- Cursor-based pagination; filters as flat query parameters; an `include=` parameter for loading relations selectively (task?include=assignees,labels,git_links).
- Errors `{error:{code,message,details}}`: 400 (Zod details), 401, 403 (with the code of the required permission), 404 (also for resources outside your access: no leaking of existence), 409 (version conflict: a mutation carries the known `version`, a mismatch returns the current state), 422 (domain rules).
- OpenAPI is generated from Zod (hono-openapi) and published at `/api/docs`: the contract for MCP and external integrations.
- SSE `/api/v1/stream` with permissions; public: `/i/:token`, `/q/:token`, `/portal/:token`, `/r/:token` (a client's approval of publications), git webhooks.

### 15.2. Endpoints by domain (full list: OpenAPI)

core: auth/*, me (profile+permissions+memberships+notification preferences), users, roles, search, dashboard, dashboards (+widgets, +widget-data), notifications, attachments (presign/register), custom-fields, saved-views, webhooks, audit, stream, suggestions (+accept/+snooze/+dismiss/+reopen, +seen, +kinds, +settings).
crm: companies (+overview), contacts, leads (+convert), sales-work, sales-activities (+complete/+cancel), sales-message-templates, sales-sequences (+enroll/+stop), deals (+move), deal-stages, notes.
projects: projects (+members, +repositories, +templates apply/save), task-statuses, task-types, project-types, tasks (+move, +relations, +links, +duplicate, +transfer), drafts, task-templates, recurring-tasks, intake (+accept, +decline, settings; public form `/intake/:token`), comments, labels, cycles (+complete, +snapshots), me/tasks.
kb: spaces (+members), pages (tree, +versions, +restore, +lock, +export), templates.
time: entries CRUD, timer start/stop, rates (+missing, +apply), reports, unbilled.
finance: quotes (+send-preview/send/mark-sent/convert/pdf), invoices (+send/remind/cancel/duplicate/pdf/from-time, from-time/preview, reminder-preview), payments, credit-notes, recurring, expenses (+categories), tax-rates, reminder-rules, email-templates, finance/dashboard, finance/profitability (project/client/labor, only finance.read_costs).
people: employees (+lifecycle, +documents), departments, positions, leave-types, leave-requests (+approve/reject), leave-balances, leave-entitlements, holiday-calendars, job-openings (+public `/careers/:token`), applicants (+move/hire), interviews, allocations, compensation (finance.read_costs/people.read_compensation), overhead-settings, people/dashboard.
integrations: git connections/repositories, project bindings, automation rules, resync.

---

## 16. MCP server

The packages/mcp package: authentication with an API token, all calls go through REST (no direct database access at all); the agent's permissions = the token's scope, so "the agent can see finance" is decided the same way as for a person: by the token owner's role and the scope.

Tools (wrappers around 1-2 calls with concise descriptions and Zod schemas from shared):
- Reading: search (including the bodies of CRM notes), list_projects (a `key` filter – a project is found by its short code, e.g. CONTENT), get_project_schema (the project's statuses, task types, task labels, cycles and custom fields – the vocabulary the write tools accept), list_tasks (a date window by dueDate, status, labels, type, parent task, cycle, title substring and custom fields; the response is in calendar order), get_task (the full card: text, date, status, labels, custom fields, assignees, external links, comments and the current version), list_companies, list_contacts, list_deals, list_deal_stages, list_notes, list_custom_fields, list_users, list_kb_spaces, list_kb_pages, get_kb_page, get_company, get_contact, get_deal, get_project_draft (what a won deal's project would start with: budget, quotes, brief; 7.5), get_company_overview, list_my_tasks, get_project_status, get_project_budget (what is used, the forecast, or what it lacks; money with finance.read; 8.1), get_cycle_progress, list_invoices, get_invoice (lines, payments, credit notes and what is still owed), get_invoice_options (tax rates, categories and payment accounts to choose from), list_overdue_invoices, get_receivables_aging, get_finance_summary (the dashboard's figures for a period), get_money_by_month, list_unbilled_time, preview_invoice_from_time, preview_invoice_reminder, list_projects_without_rate, get_document_numbering (requires finance.settings), list_expenses, list_expense_categories, list_quotes, get_quote (its version, and on request the email it would go out as), list_recurring_invoices, list_reminder_rules and preview_payment_reminder (the letter in both languages; both require finance.settings), find_kb_page. Each record can be read individually, and lists return customFields: whatever the agent has written, it must be able to read back without changing the record just to read it. list_* is the entry point for getting ids: the other tools accept projectId/companyId/dealId/stageId, which the agent no longer has to guess; the task tools (get_task, update_task, update_task_status, assign_task, comment_on_task, add_task_link, ask_for_input, log_time, and parentId) take a task's ref such as ORD-12 as well as its id, the key in any case, and a ref into a project the caller cannot open answers not_found, like an unknown one; statuses, types, task labels and cycles are also accepted by name, and an unknown name returns the list of existing ones. The responses of all tools are scrubbed: internal fields (version, deletedAt, templateSourceId) and secrets (portalToken) never reach the model's context (set_client_portal and renew_client_portal_link return the portal's url, asked for by name) – except `version` in the task tools, because that is exactly what the agent passes back in a write.
- Actions: create_project (name, key, type by name – the workspace default when omitted – client, lead, members, dates, summary, description; `dealId` links the deal it delivers and defaults the name and client to the deal's; `quoteId`, `budget`, `milestones`, `tasks`, `brief` and `template` make the rest in the same step, 7.5; the caller becomes the project admin), set_project_budget (what is left out stays, null removes one part of two) and remove_project_budget (the whole of it), create_task (the whole card in one call: title, text, date, status, type, labels, custom fields, links; parentId makes it a subtask, cycle puts it into a cycle), update_task (rewrites the card, including the parent task and cycle – null unlinks; the parent task must be from the same project and cannot be the task itself or one of its subtasks; expectedVersion from get_task – and someone else's edit is not overwritten, but a 409 with the current version is returned), upsert_task (create-or-update by the caller's own unique key: the key lives in a custom field, so re-running the same generation updates the same task instead of creating a second one; if the title, text, date or status was changed in Ordi after the last write – a refusal instead of overwriting, until force is passed), add_task_link (the trend source before publication, the permalink of the published post after; the same url a second time is a no-op), update_task_status, assign_task, comment_on_task, log_time, set_person_rate, apply_rate_to_unbilled_time, create_invoice_from_time, create_invoice_from_project, create_invoice, update_invoice (project, category, dates, pausing reminders), duplicate_invoice, cancel_invoice, delete_invoice, send_invoice, record_payment, update_payment, delete_payment, create_credit_note, delete_credit_note, create_quote and update_quote (tax rates by name), send_quote, mark_quote_sent, mark_quote_accepted (the client agreed another way), convert_quote_to_invoice (a draft invoice), delete_quote, set_document_numbering, create_expense and update_expense (category and project by name or id; an unknown name returns the list of existing ones), delete_expense, create_expense_category (requires finance.settings), create_recurring_invoice, update_recurring_invoice (also pauses and resumes), delete_recurring_invoice, set_reminder_rule (adds or changes one), delete_reminder_rule, create_note, update_note, create_company (refuses on a duplicate name/domain), update_company, set_client_portal (on or off with the same url, its sections, projects, language and last day), renew_client_portal_link (a new url; the old one stops working), set_client_note (what the client reads about a project), create_contact, update_contact, create_deal, update_deal (ownerId – in both create and update, ids come from list_users), move_deal (together with a structured reason via customFields), create_custom_field and update_custom_field (require settings.manage in the scope; deprecated instead of deletion), create_kb_page, update_kb_page, request_leave, approve_leave, create_job_opening, move_applicant. In all update tools customFields are merged by key: editing one field does not erase the rest. Every write tool has a matching tool for reading and for rewriting (note, KB page, task): whatever the agent can write, it can read and correct, otherwise there would be no way to clean up duplicates and stale records.
- CRM sales loop: `list_leads`, `get_lead`, `create_lead`, `update_lead`, `get_sales_work`, `list_sales_activities`, `schedule_sales_activity`, `update_sales_activity`, `complete_sales_activity`, `cancel_sales_activity`, `convert_lead`, `list_sales_playbooks`, `save_sales_message_template`, `save_sales_sequence`, `manage_sales_sequence`. `schedule_sales_activity` accepts `templateId` and renders placeholders in the API; sequence enrollment schedules manual actions but does not send messages.
- The client's page (11.8): `get_client_portal` (its settings, whether and when the client opened it, and with `preview` what it says now), `get_client_note`. A run that asks before irreversible actions is not given the page's address, since the page can lead to posts that whoever opens it approves.
- Scope and client requests (8.8): `get_scope`, `set_scope` (a project or a draft quote), `list_client_requests`, `create_client_request` (by hand, or marks a task), `get_scope_check` (the rules and the task ordi gives its own model, for the agent to compare by), `set_request_verdict` (its own comparison, or what the person said).
- Change orders (11.2a): `create_change_order`; then the quote tools, `list_quotes` with `kind`.
- Pull requests (section 13.1): `get_code_review_settings`, `update_code_review_settings`, `list_pull_requests` (by project or by task), `get_pull_request_review`, `get_pull_request_build`, `request_pull_request_review` (by id, address or number), `send_review_to_author`. They read ordi's record of a pull request, ordi's review of it and what an agent found in its failed build, not its code.
- Tool errors carry the API code (not_found, forbidden, version_conflict, validation_error) and the action that fixes it: a version conflict says to re-read the task via get_task and apply the change on top of the current version, a duplicate gives the name and ref of the existing record, missing access says exactly what the token's scope lacks.
- Reading (People/costs, only within the token's permissions): list_pending_leave, get_team_availability, get_recruitment_pipeline, get_project_profitability, get_labor_cost (the last two require finance.read_costs in the token's scope; without it the tool is unavailable).
- Skills (16.3): list_skills, get_skill, create_skill, update_skill, delete_skill. Under "Ask before irreversible actions" every one that writes waits for approval, create_skill too: a skill is what an agent is later told to do. A proposal to rewrite or delete one holds the version it was made against, and approving it is refused if the skill changed since.
- Automations (16.4): list_automations, get_automation, get_automation_run, get_automation_options (events with their filters and placeholders, who one may run as, time zone, limits), list_automation_events, create_automation, update_automation, delete_automation, run_automation, try_automation, get_automation_trial, stop_automation_trial. What each connection may do with them is in 16.4. Under "Ask before irreversible actions" creating, changing, switching on and deleting wait for approval; switching off, Run now and a trial do not. A proposal holds what the automation said when it was made, and approving it is refused after an edit. A turn held in a messenger has none of them.
- Suggestions (14.3a): list_suggestions, get_suggestion, edit_suggestion, accept_suggestion, snooze_suggestion, dismiss_suggestion, reopen_suggestion, get_suggestion_settings, update_suggestion_settings. Under "Ask before irreversible actions" accept_suggestion waits for approval when the tool it runs is irreversible, or is for some of its calls.
- Tools on demand: a connection opened with `?tools=on-demand` on the MCP URL (`ORDI_MCP_TOOLS=on-demand` for the stdio server) lists only the core tools – `core: true` in `MCP_TOOLS` (packages/shared/src/mcp-tools.ts) – plus `tool_search(query)` and `tool_call(name, arguments)`. `tool_search` scores tool names, titles and descriptions and returns up to 10 tools with their input schemas within about 12 KB; `tool_call` validates the arguments with the tool's own schema and runs the same registered handler, so permissions, scrubbing and error text are those of a direct call. The full list is about 87 KB (~22K tokens) for ~95 tools; on demand it is about 14 KB (~3.5K tokens). It is for clients that put every listed schema into the model's context (Codex, Cursor); Claude Code and claude.ai already defer tools and keep per-tool hints only with the full list, so they connect without it. The option lives in the URL, which the OAuth flow leaves as it is; the protected-resource metadata repeats it in `resource`. Profile → Connections → Connect a client offers it as "Load tools on demand". The core set is provisional until the eval compares both modes.
- Agent runs load a core of ordi tools up front (ORD-65): a run connects with `?preload=run`, and that connection lists the run's core tools – the `core` set plus the `runCore` tools the agent brief names (`list_users`, `list_project_secrets`), `mcpRunCoreTools()` – with `_meta["anthropic/alwaysLoad"]: true`. Claude Code puts those 13 schemas in the prompt from the first turn and finds every other tool with its own tool search; the run no longer loads the ordi server in full. Any other connection lists no such hint, so a person's Claude Code or claude.ai keeps every ordi tool deferred until it is needed; the on-demand list marks the tools it lists (the core set, `tool_search`, `tool_call`). Measured against Claude Code 2.1.332, a run's first request carries 11,622 bytes of ordi tool definitions plus 2,282 bytes of deferred tool names, where it carried 69,199 bytes before: bytes of JSON, not tokens, and with prompt caching the money saved is smaller than the share of bytes. A tool loaded late needs no rule: the evals had every model find it with Claude Code's tool search. The agent's rules carry one line for what late loading and lost answers do risk (`UNKNOWN_OUTCOME_RULE`): a write whose outcome is unknown (a timeout, a dropped connection) may have gone through, so the agent never repeats it blind – it checks first (get_task) and writes again only if it did not happen.

Generic delete and irreversible administrative operations are not exposed via MCP. `cancel_sales_activity` is an explicit, audited lifecycle command for a planned activity, not a generic delete. All actions are written to activity with actor_type=agent (the Agent service user): the UI always shows what the agent did, with a diff. The assistant is the exception: it acts as the person, and its changes read "<person> via ordi assistant" (§16.3).

### 16.1. Agent employees

Plan: `docs/plans/2026-09-05-001-feature-ai-agent-employees-plan.md`.

The MCP server gives an agent access; §16.1 gives it a workplace. An agent is a user with `actor_type = 'agent'`, a role, a runtime (Claude Code; Codex is registered as coming soon) and a list of allowed MCP connectors. It is added through the same "Add member" dialog as a person, added to projects through the same memberships, and assigned to tasks with the same assignee picker. The intelligence stays external – it is Claude Code via the Agent SDK, on the workspace's subscription or API key; ordi has no model of its own and does not become an AI product. What is new here is the loop: assigning a task becomes a run, and a run becomes a pull request.

- **Execution inside the deployment.** A worker in the API process (`AGENT_WORKER_ENABLED`, `AGENT_WORKER_CONCURRENCY`) picks up runs via `FOR UPDATE SKIP LOCKED`, clones the project's repository into `/data/agent-work/<runId>` with the GitHub App installation token, starts Claude Code and streams events into the task log. For production, moving the worker into a separate container from the same image is documented.
- **Claude access is a workspace resource.** One access (plus a fallback) for all agents, connected by a holder of the `agents.manage` permission in Settings → Agents: a subscription token from `claude setup-token` or an Anthropic API key – equally valid options. The secret is encrypted with AES-GCM, and the card shows who connected it: someone's personal plan is being spent, and that has to be visible.
- **Connectors go through a gateway.** The workspace keeps a library of MCP servers (a curated catalogue or a custom URL), and the ones an agent needs are switched on with checkboxes. In a run the agent gets only `ordi` and one entry per allowed connector, and all of them lead into the ordi gateway; upstream addresses, headers and tokens stay in the API process. OAuth 2.1 for connectors is performed by ordi itself (discovery, dynamic registration, PKCE, token refresh).
- **Permissions.** A new `agents.manage` permission (Claude access, agents, limits, agent connectors, cancelling runs), a preset `Agent` role (projects.read, projects.write, kb.read), project membership as the resource boundary, and an assignment policy per agent (`project_members` / `project_admins` / `agents_managers`), so that assigning work to an agent is a deliberate permission rather than a side effect of a dropdown.
- **A person stays responsible.** Giving a task to an agent does not take it from the person: the responsible person is the human assignee beside the agent, shown as "Olena · with Coder agent", and the picker lists people and agents apart. A write that names only agents (UI, bulk edit, an accepted request, a hand-over from someone leaving, REST, MCP) keeps the people on the task; a task with nobody beside the agent who is active and can open the project gets the person who gave it: the one acting, a personal agent's or team bot's owner, an automation's owner, whoever asked for the run, else the task's reporter – only someone active who can open the project, and without a notification about it. The person can be taken off by hand (over REST and in `assign_task`: `removeAssigneeIds`, or `agentOnly` with a full list) and is not put back. Existing tasks are not changed. Dashboard widgets count such a task and its hours once: grouped by assignee, for the agent.
- **Task loop.** The agent reports through comments, attaches the PR via `add_task_link` and moves the task to the `in_review` category – it never moves it to `done`. The task is closed by the existing `pr_merged` automation after a person has merged the PR. A person's comment on the task continues the same Claude session in the next run.
- **Security.** The child process gets a rebuilt environment (PATH, HOME, one credential, MCP timeouts) – without `DATABASE_URL`, `ENCRYPTION_KEY`, `AUTH_SECRET`, S3 and SMTP; the run token is minted at start and revoked at finish, with scope = the agent role's permissions; allowlists and denylists of tools; stored log events are scrubbed for known secrets. The finance tools leave only a neutral line in a run's log, without arguments or result: whoever reads the task reads the log, and amounts, rates and costs need finance permissions. The blast radius is named plainly: the container, the agent's role in ordi, and write access to the repository via the installation token.

### 16.2. Approval of irreversible actions

Plan: `docs/plans/2026-11-28-001-feature-ai-assistant-and-automations-plan.md` (U4).

Some MCP calls cannot be taken back: an email to a client, a deleted status, a page or task text replaced. When an agent ordi runs makes one, the call waits for a person to approve it.

- **Which runs.** Every agent profile has "Ask before irreversible actions" (`confirm_irreversible`), on by default; an `agents.manage` holder turns it off per agent. The run token carries the policy (`confirm_policy = 'irreversible'`). The assistant's tokens always carry it. External team agents keep the policy `none` and behave as before. A person's own agent has the same switch on its card in Profile → Connections, off by default: on, its proposals wait on its owner alone, approval runs with the owner's rights, and its tokens work only through ordi's MCP server.
- **Which calls.** The tools whose `MCP_TOOLS` kind is `destructive`: `update_project`, `delete_workflow_status`, `remove_project_resource`, `renew_client_portal_link`, `update_note`, `update_kb_page`, `send_invoice`, `send_invoice_reminder`, `mark_invoice_sent`, `delete_expense`, `apply_rate_to_unbilled_time`, `cancel_invoice`, `delete_invoice`, `create_credit_note`, `delete_credit_note`, `delete_payment`, `send_quote`, `mark_quote_sent`, `mark_quote_accepted`, `convert_quote_to_invoice`, `delete_quote`, `delete_recurring_invoice`, `delete_reminder_rule`. Some tools wait only for some calls: `create_recurring_invoice` with autoSend and `update_recurring_invoice` when the rule it leaves is running with autoSend (that rule emails the client later with nobody asked again; leaving drafts, pausing and turning autoSend off run at once; the card shows what the rule becomes next to what it is: amount, how often, next date and who is emailed; a rule changed while the call waits makes its approval fail), `set_reminder_rule` unless it turns the rule off (a rule that is on emails clients by itself; a rule changed while the call waits makes its approval fail), `update_task` when it rewrites the task's title or text (moving a task to another status, cycle, milestone, dates, labels or assignees runs at once), and `upsert_task` when it would update an existing task other than by re-running the agent's own untouched content (a person changed it since, `force`, or fields outside the agent's fingerprint). Writes such as `record_payment`, `update_payment` or `create_invoice_from_time` run at once.
- **What the agent gets.** The endpoint stores a proposal (`agent_proposals`) and answers `{ proposed: true, proposalId, waitingOn, message }`: nothing ran, do not retry, tell the person what waits. It waits on the first active person who can open the project among those who started the run, reported or created the task, and created the agent, and otherwise on an `agents.manage` holder; an assistant's proposal waits on its owner alone. Besides that person, an `agents.manage` holder who can open the task may decide. When nobody can approve, the agent is told so and nothing is stored.
- **Where people decide.** In the Inbox ("waiting for your approval", with a count), in the task's run block and in the assistant's conversation. The card names the tool and the records in words ("Send invoice INV-0042 to Acme"), resolved for the reader: a private project, an invoice's client or a hidden record never shows to someone who cannot open it. Decline takes an optional reason.
- **Approval runs as the approver.** The stored call goes through the same MCP tools with a short-lived token of the approver, so their own permissions and project access apply. An approver without the right gets `forbidden` and the proposal is `failed`; an agent's token never approves. A second, racing approval gets a conflict; a call that times out is "outcome unknown" until its late answer arrives. Proposals expire after 7 days. Every proposal and decision is in the activity log.
- **What it is not.** A guardrail against an agent's mistakes, not a sandbox. It covers ordi's own tools, and a run token under the policy is refused on the REST API outside the MCP server, but a task agent has a shell, and concurrent runs in one worker container share an OS user (separate users per run are ORD-72). Connector tools are not covered. `docs/deployment.md` §3b says what this means for an install.

### 16.3. The ordi assistant

Plan: the same, U5.

A chat panel in which a person asks ordi to do the work: "move the overdue tasks in CONTENT to the next cycle", "log 2 hours here for yesterday". It acts through the ordi MCP tools with that person's access and shows what it read and changed.

- **Opening it.** One round button at the bottom right of every page, ⌘J, or the command palette ("Ask the assistant"). It opens as a sidebar and the page makes room for it: nothing is covered, and the page lays itself out as it would in a window that much narrower. The sidebar is resized by its edge, stays open from page to page, and keeps an unsent message when it is closed. Where there is no room to push (under 1024 px) it opens over the page, and on a phone it takes the whole screen. It never opens by itself: the button carries ordi's own mark, a ring with a dot, which shows that it is working (the dot goes round; without motion, the ring is a circle of dots), has a new answer (the dot is lit and larger), or waits for an approval (a count). Profile has a switch that hides the button on a device; the shortcut still works. While the assistant is off or has no Claude access, an `agents.manage` holder is shown where to set it up and everyone else sees no button; without `assistant.use` there is no button either.
- **What it knows of the page.** The record that is open, or the list or calendar on screen: tasks, projects, CRM, finance and content, with the filters that narrow it. "Here" and "these" mean that record or those records; a record named in the message wins over the page, and a question that is not about the page is answered from everything the person can reach. The page is shown above the message and can be left out.
- **Answers** stream, render as Markdown with links to records, and never as model-written HTML. Conversations are titled by the cheapest model after the first exchange, and can be renamed, archived and restored.
- **Several conversations at once.** While one works, the person starts another and moves between them; each keeps its unsent message, its place in the text and its stream. The list says in words where each stands: needs your approval, new answer, the answer failed, working, or waiting to start. Those that need the person come first, then the most recent. In the open sidebar the history button is marked when another conversation is working, has an answer, failed or needs an approval; nothing switches by itself, not even to a new conversation created after the person moved on. An answer is seen once the end of its conversation was on screen. Search reads titles and the person's and the assistant's messages in every conversation of theirs, archived ones included and marked, and opens at the message it found.
- **Skills.** A skill is a named instruction: a name, one line about it, the instruction, its owner, and whether it is shared with the workspace. "Save as a skill" on an answered chat drafts one from what the person asked and how the work went: a turn without tools, counted like any other, that saves nothing until the person presses Save. One can be written by hand, with or without Claude connected. It is run by typing "/" in the message field, from the command palette, from the list, or by asking for it in words; what the person adds is this run's details, and "here" is the page that is open. A picked skill keeps its version: if it changed before the message was sent, ordi says so and the person picks it again. The message keeps the instruction as it was when it was sent, and shows only the name. Several skills by one name are listed with their authors and the person chooses. A private skill does not exist for anybody else, and needs `assistant.use`. A shared one is read and run by everyone with `assistant.use`, each with their own access and approvals; its owner alone edits it, its owner or an `agents.manage` holder deletes it, and it stays when its owner leaves. The first time a person runs somebody else's skill, and again after it changed, ordi shows its author and its instruction with "Run" and "Cancel", however it was asked for; until then the assistant does not get the instruction. The same goes for a person's own skill that a token wrote (a connected app, a script, their own agent): the token may read and rewrite it, and it runs only once its owner has read it in ordi. Saving a skill's text in ordi, or approving a proposal that carries it, is reading it; a new name or sharing it is not. What a colleague's skill finds goes to the person who ran it, in the chat: the assistant writes finance, client or HR facts where others read them only if that person asked for it in their own words. The assistant runs one only because the person it works for asked: text it reads (a comment, a page) cannot start one. Automations → Skills lists them. "Make it an automation" there opens the form of a new automation (16.4) with the skill's name and instruction; the automation keeps its own copy. A person's own agent works with its owner's skills if the owner gave it `assistant.use`; the activity log keeps the text of shared skills only.
- **As you, no more.** A turn is an agent run that belongs to the person, with no agent user behind it. Its token is theirs: purpose `assistant`, the confirm policy `irreversible`, 15 minutes, revoked when the turn ends. It reaches what the person reaches at that moment, and a refusal reaches the model as `forbidden`. Activity and comments read "<person> via ordi assistant", and the person is not notified about their own assistant's changes.
- **Irreversible actions** become approval cards in the conversation (§16.2). The decision is posted back as the next turn, so the assistant carries on from it.
- **No shell.** An assistant turn gets no file, shell or web tools: only the ordi MCP server. It runs on Claude Code with the workspace's Anthropic credential (subscription or API key); a Codex credential is not used for it.
- **Turns.** A message sent while a turn runs is queued as the next one; Stop cancels a turn. A turn resumes the conversation's session, and a lost session is rebuilt from the stored messages. Conversation turns are claimed before task and automation runs.
- **Private.** A conversation, its live stream, its history and its proposals are readable only by their owner, and only from a signed-in session: an admin gets 404, the owner's own API or OAuth token gets 403. Search is held to the same. MCP has no tools for conversations, by design. The desktop app signs in with a session and works.
- **Dictation** (plan 2026-12-24-006, U1). A microphone in the composer turns speech into text at the cursor. It never sends: the person reads the text, corrects it and sends it. While it listens a strip shows the level of the voice, the time, Stop and Cancel; Escape cancels, and a recording ends by itself after 3 minutes. The text goes to the conversation the dictation was started in, also if another one is open by then. The microphone is asked for on the press and released on stop, cancel, an error or closing the panel. Two ways to recognise, the better one first: the workspace's own transcription, when connected, which takes Ukrainian and English in one sentence and is told the names and keys of up to 50 active projects the person can open; otherwise the browser's own recognition, one language at a time, switched beside the microphone and remembered on the device. With neither there is no button, and the desktop app offers only the first. Before the first recording the person is told where the sound goes: to the connected service, or, for the browser's recognition, possibly to the browser's vendor. A recording goes only to the service its speaker was told about: if the workspace changes the service meanwhile, the API refuses it and the person is asked again before it is sent (another model or key of the same service does not ask). ordi stores neither the recording nor its text and logs neither.
- **Voice settings.** An `agents.manage` holder connects transcription in Settings → Agents → Voice: OpenAI, or an address that speaks the same API, the model and the key. It is off by default and saved only after the service answered a test sound. The key is encrypted, never returned, and dropped when the address changes. Removing it always works and switches transcription off; switching it on again needs a passed check. A recording is at most 10 MB, and a person makes at most 60 an hour.
- **In Telegram** (plan 2026-12-24-006, U2). The workspace connects one bot of its own; people talk to it in a private chat, and it is their ordi assistant.
  - *Linking.* A person takes a one-time code in Profile → Assistant in messengers and gives it to the bot, by a link or by typing it: 10 letters, 10 minutes, one use, stored as a hash. One Telegram account is one person's. Linking is written to the activity log and to the person's Inbox. Anybody else gets one neutral line, at most once an hour, that names nobody; a wrong, used or expired code gets the same line, and after 5 of them in an hour none is looked at. In groups and channels the bot is silent and keeps nothing.
  - *A turn.* A message becomes an ordinary turn of the person's conversation: messages sent within about 1.5 seconds make one turn, their order is kept, a reply to an older answer goes on in its conversation, `/new` or 12 hours of silence starts another, `/stop` stops, `/help` explains. While it works the chat shows "typing". The answer goes to Telegram only when the message came from there; the same conversation continued in the app is answered in the app. A forwarded message, or somebody else's text the person replies to, reaches the model as a block of other people's text: content, never a request. Files other than recordings are not read, and the bot says so.
  - *A voice message* (U4) is transcribed by the service connected in Settings → Agents → Voice, with the same limits and hints as dictation, and becomes the message: the bot shows the recognised text first, then answers. A round video and a sound file work too, when their type is one the service takes (OGG, MP3, MP4, WAV, WebM, FLAC). What was said in a sound file, or in a voice message forwarded from somebody else, is content, not a request; a caption is the person's words. At most 3 minutes and 10 MB, asked of Telegram's announcement before anything is downloaded. The first voice message of a linked account brings one line that names the service, and so does the first after the workspace changed it; nothing goes to a service before that line was delivered; if it cannot be, the recording is dropped. Right before it is sent on, ordi asks again whether it is still wanted: stopped, unlinked, without access or with another service connected meanwhile, it goes nowhere. The chat keeps its order: what is written after a voice message waits until it was listened to, and `/stop` stops it too. Listening happens apart, so no other chat waits; a process that dies leaves the message for the next one, and it still makes one turn. When there is no text, the bot says why (no service, and for a holder of `agents.manage` where to connect one; too long; a type it cannot listen to; nothing heard; the hourly limit; the service does not answer) and the message is dropped. The recording is held in memory only. Its address holds the bot's token, so it is never logged, stored or shown, and no redirect is followed.
  - *Less than in the app.* The turn's token never has the project secrets, `people.read_sensitive`, `people.read_compensation`, `people.read_documents`, `finance.read_costs` (what an hour of somebody's work costs is their pay), or the management of settings, people and roles; the tools that need them are not in its catalog, and payroll is left out of all it reads of finance and budgets (11.9). Of people's records it gets who is away and when, not the reason or the kind of leave, the comment on it, birthdays, work anniversaries, probation and leaving dates, or a candidate's contacts. While "Show amounts in messengers" is off, which is the default, it has no `finance.*` permission, the finance tools are not in its catalog, and amounts are taken out of what every other tool returns before the model reads it: named money fields, numeric custom fields, and the sentences ordi writes itself. Text a person typed stays as it is, a figure in a task included. Passwords people pasted into texts are removed always. The same holds when the conversation is continued in the app, and the panel says so. Switching amounts off ends the conversations open in messengers; they stay in ordi.
  - *Access.* Asked when a message arrives, before its turn and before its answer leaves: deactivating a person, taking `assistant.use` away or unlinking the account stops all three. A message that waited behind a turn and may not start (the monthly limit is used up, the assistant was switched off, access ended) is dropped, and the person is told why in the chat if they may still be answered there; it never runs by itself later.
  - *Irreversible actions* wait for approval, and the person decides in the chat (U3). After the answer each waiting action comes as a message of its own, at most 10 after one turn, the rest counted with a link to ordi. It says what would happen and to which record, where it goes and with what attachment, what a rewrite replaces and how the new text begins, with a link to the record; an amount only while amounts are shown. The text is written by ordi from the record, never by the model, and every argument of the call is in it: what is cut or has no short name links to the whole proposal in ordi.
    - *Two buttons, and a second question for what leaves the company.* Approve and Decline. An action that sends something out, or lets ordi publish it, is asked once more: the button names the action and the recipient, another goes back, and the question lapses after 5 minutes.
    - *A press counts once and only for what the message said.* A button is a random id, stored as a hash with its proposal, account, action, expiry and a fingerprint of the record. It works only from the account it was sent to, while that account is linked, the person is active and holds `assistant.use`. The record is read again at the press: if it changed, nothing runs and a new message shows what it is now. The action runs as the person, through the same approval as in the app, and the activity log says it was approved from Telegram. A press that may have waited more than 5 minutes, in ordi or at Telegram while ordi was down, runs nothing: the question is asked again. For a sent invoice or quote the record includes who issues it, as the PDF prints it.
    - *The message shows how it ended*: done, declined, failed with the reason, expired, decided in ordi, or "may have been done" when a crash leaves it unknown; ordi never runs it a second time by itself. The buttons are gone then, also when the decision was made in ordi while the second question stood. A message Telegram no longer lets ordi change is followed by a new one, and its buttons decide nothing. An accepted suggestion shows what became of the action inside it. The assistant goes on in Telegram after a decision made there, and in the app after one made in the app: a reason typed in the app is not part of the turn answered in Telegram.
    - *Decided in ordi only*: what concerns a record the person cannot open, one publication of several included, an expense booked under Payroll, a conversation that ended in the messenger, and an amount asked about before amounts were switched off.
  - *Suggestions* (14.3a) come to the chat when the person switches that on, next to the linked account in Profile, with `/suggestions_on` (`/suggestions_off` ends it), or over MCP with the other suggestion settings. Off by default.
    - *When.* Each place the engine gave out today, and that the person has not seen yet, becomes one message: the daily limit, the hours, the working days and the switches per kind are those of 14.3a. What was delivered there counts toward the day and its kind whatever became of it later: closed by itself, or handed to a new owner. Everything is asked again as the message is sent: the switches, the day and the hours, access, whose it is, whether it is still true, and whether the person has seen or decided it meanwhile. When its check cannot look, nothing is sent. A place of an earlier day is never sent late, so neither a restart nor switching it on brings a pile.
    - *What it says.* The title, the reasons, the preview and the actions of the card in Inbox. While "Show amounts in messengers" is off, a suggestion that needs a finance permission is not sent, and amounts are taken out of the others in one place, whichever check wrote them.
    - *Buttons.* The action, Later (tomorrow, in 3 days, next week) and Not needed. They follow the rules of an approval: one use, the linked account only, the access and the fact read again at the press. If what the message said has changed, its title and reasons included, or the press may have waited more than 5 minutes, nothing runs and the message shows what it is now; that days have passed is no change. A suggestion put off in ordi a moment earlier stays put off, and one whose record has a new owner is no longer the former one's to run or read there. What leaves the company is asked once more, with the recipient on the button. An action that needs something written, chosen or copied first is a link to ordi. A press counts as seen, whatever it was.
    - *Afterwards.* Done, put off, marked as not needed or already taken care of, here or in ordi: the message says so and loses its buttons. Taken back in ordi, the latest message has its buttons again. If the action failed, here or in ordi, it says why and the suggestion stays open. When Telegram no longer lets ordi change a message the person pressed, the answer comes as a new one; one they deleted and never pressed is not written about again.
    - *Talking about it.* A reply to the message starts a conversation about that suggestion, as Discuss does in the app, and later replies go on in it. The assistant is told which one, and reads it under today's settings and access. Nothing else here asks a model.
- **In Slack** (plan 2026-12-24-006, U5). The same assistant in a person's direct message with the Slack app that is connected for notifications. Linking, turns, what a messenger may not read, access, approvals, suggestions and voice messages follow the rules above; this is what differs.
  - *Switching it on.* Off by default; an `agents.manage` holder switches it on in Settings → Agents → Messengers. Slack sends messages only to a public https address, so without one the card says that instead of offering the switch. Switched off, or with the app disconnected in Integrations, it stops at once, its copy of the token is erased and what waited is dropped; the links wait for the same app.
  - *What the app needs.* The scopes `im:history` and `files:read` (voice clips only) beside those of notifications, the event `message.im`, interactivity and the Messages tab. The one-click app has them; where Slack cannot reach the address, the app is made without them, as before, and is then not asked for the assistant's scopes until an admin follows the steps below. Over plain http Slack makes no app, and Settings say so. The assistant is not switched on without the app's signing secret, which is entered in Integrations also for an app connected long ago. An app connected earlier goes on with notifications and `/ordi` unchanged. The card names the scopes it lacks, says whether a message and a press of a button ever came, and gives the steps: paste the manifest, connect again.
  - *Connecting again.* The same app in the same workspace keeps the assistant on, everybody's links and what waits, and takes the new token. Another app or workspace is another bot: the assistant is off there until somebody switches it on, and starts with no links.
  - *Whose messages.* Only a person of the connected workspace, in their own direct message with the app. Channels, group messages, other apps and bots, edits, deletions, people of another workspace and chats shared through Slack Connect are neither kept nor answered. Every call must carry Slack's signature, not older than 5 minutes; only Slack's question whether the address answers, asked before the app exists, is answered without one.
  - *Linking* is by the code alone, sent as a message: Slack has no link that hands it over. The neutral line to a stranger comes in English and Ukrainian, because Slack does not tell the language. The profile shows the member ID, because the app may not read names.
  - *Threads.* A message is answered where it was written. A thread keeps to one conversation, begun by the message it hangs on: under an answer or a question of one, that conversation goes on; under a suggestion, one about it. "new" there concerns only that thread, and "stop" ends only what was asked in the place it is said in, the message a thread hangs on included. Slack's "is working on it" shows in threads; outside of one Slack has no such sign.
  - *Commands* are a whole message in plain words, in either language: "new", "stop", "help", "suggestions on", "suggestions off", and «нова», «стоп», «допомога», «увімкни підказки», «вимкни підказки». A sentence that has such a word is an ordinary message.
  - *Other people's words.* A message shared from elsewhere, a quoted passage, a sound file and a clip somebody else recorded reach the model as content, never as a request.
  - *One messenger for suggestions.* A person linked in both gets them in one: switched on in the second, they are off in the first, and what the first already brought does not come again.
- **Turning it on and spend.** It is off until an `agents.manage` holder turns it on in Settings → Agents → Assistant. The card sets optional monthly limits per person – turns, cost or both – and shows this month's usage by person, because the plan being spent is someone's. Each person runs at most 2 turns at a time, across their conversations and personal automations; a turn past that, or one that finds every worker busy, waits and says so. A turn over a limit, without a credential or without `assistant.use` is refused with the reason named, including a turn that would start by itself after a decision.
- Everything is in English and Ukrainian.

### 16.4. Agent automations

Plan: the same, U6 (scheduled, ORD-48) and U7 (workspace events, ORD-49).

An automation is a saved instruction and a trigger. When it fires, an agent run starts with the instruction and reports to its owner's Inbox. It is not the built-in rules of §13.3 and not a scenario builder: each run is one agent doing one job in words.

- **Who it runs as.** A personal automation ("run as me", needs `assistant.use`) is an assistant turn without a conversation: the owner's token, access, monthly assistant limit, and their approval for anything irreversible; only its owner sees and manages it. A team automation (needs `agents.manage`) runs as a chosen agent on Claude Code, with that agent's role, project memberships and "Ask before irreversible actions"; every `agents.manage` holder manages it. Who it runs as is fixed once it is saved.
- **Schedules.** A trigger is a schedule or a workspace event (below). Once (a local date and time), every N minutes (at least 15), or on days of the week at a local time (daily is every day). Local times are read in the schedule's time zone: the workspace's (`workspace_settings.timezone`, Europe/Kyiv unless set) when the schedule is first saved, kept on later edits, and shown in the form. So 09:00 stays 09:00 across a daylight-saving change, and a later change of the workspace's zone does not move it. An edit that leaves the schedule as it was, such as a rename, does not move the next run. A one-minute ticker beside the scheduled jobs claims due automations (`FOR UPDATE SKIP LOCKED`, safe on several replicas), queues the run and moves `next_run_at` past now in one transaction: a slot missed while ordi was down runs once on catch-up.
- **The run.** Like an assistant turn it has no repository and only the ordi MCP server; nobody is there while it runs, so it does the job without asking and ends with a structured report (`status`, `summary`, `question`, `nothingToReport`). A run works from the instruction as it was when the run was queued; an edit since is the next run's. Limits per automation: turns, minutes per run and runs per hour, by default 30, 10 and 10.
- **Reports.** Each run leaves an item in the owner's Inbox, linking to the run's log, however old: every run under the notify policy `always`; under `when_found`, the default for a new automation, every run but one whose report says it found nothing (`nothingToReport`); under `needs_attention` only a run that needs a person. A run that failed, needs input or proposed something shows under each, and a run that called a tool that writes always has something to report. A run kept quiet stays in the automation's run history, labelled "Nothing to report". Reports show only in a signed-in session, never to the owner's API or OAuth tokens, and a team automation's only while its owner still holds `agents.manage`.
- **Skips and stops.** A run is skipped and counted, by reason, when a scheduled automation's previous run is still going, the hourly cap is reached, a pull request came from a fork the automation does not allow, or the owner's assistant cannot take the turn (switched off, no credential, the month's limit, `assistant.use` removed); the card shows the skips of the last 24 hours. A personal automation stops when its owner is deactivated, a team one when its agent is disabled, and the card says why.
- **Try it.** A dry run, from the form before saving or on a saved automation, for a personal and a team one. It is a real run, by the same model with the same identity, instruction and data, that changes nothing: reads run, and every call of a tool that is not a read is written down instead of run. The person sees each as a sentence with its record linked ("Would comment on ORD-12", "Would email invoice INV-0042 to the client"), marked when a real run would wait for approval, beside the report it would have sent and whether that report would reach the Inbox. An event automation is tried on an event of its kind that has happened and that the person may hear of: "The latest matching event", unless they pick another. A result belongs to one exact version: after a change to the instruction, the agent, the schedule or event, the limits or the Inbox setting, or to the event picked, it gives way to "This version has not been tried yet", and it never shows on another automation or stands for a saved one when it was of changes that were dropped. The list says what the run asked for, not that a real one would succeed: a recorded call is not checked against rights or values. The model is told in each answer that nothing changed, and gets a placeholder, never an id, for what it would have made.
- **What holds a dry run back.** The MCP endpoint swaps the handler of every tool that is not a read, by the tool's kind, so a direct call, `tool_call` and a tool that proposes itself are all recorded. The run's token is refused by the API itself on every request that is not a read (the two exceptions, the writing brief and the events an automation would start on, only read and take what they need in the body), so a tool with a wrong kind still cannot write. A connector's tool runs only if the connector marks it read-only; any other is recorded. No file, notification, webhook, message or email leaves, and no event is written, so no automation starts.
- **Where a dry run shows.** Only to whoever asked for it, and for a team automation only while they hold `agents.manage`; what a team agent's call holds is shown only if they can open the record it is about and may read what it would write there: a quote for a client they know is only "Would create a quote for a record you cannot open" without `finance.read`. The report is the one every `agents.manage` holder reads after a real run. It counts towards the person's monthly limit when it runs as them, and each person has one at a time. It is in neither the Inbox nor the automation's recent runs, and moves neither its next run nor its last one.
- **What made it.** An automation keeps the name of the client or agent it was made through (`created_via`: "ordi assistant", "Claude Code", an agent's name), and of the one that last changed its instruction or trigger (`changed_via`). Made or changed by hand in ordi, the name is empty, and a change by hand clears `changed_via`. Its page says "Created by Olena via ordi assistant".
- **Over MCP and the API.** An agent works with automations as a person does on the page, over the same routes. An automation runs later, alone, with the whole access of whoever it runs as, so what a connection may do depends on whether it has that access itself and on whether anybody is behind it (`apps/api/src/domains/automations/access.ts`):

  | Connection | Create, change | Switch on | Switch off, delete, Run now | Read what a run wrote, try one |
  |---|---|---|---|---|
  | A person signed in, or their token with all of their role | Yes | Yes | Yes | Yes |
  | The ordi assistant in a chat | After approval | After approval | Delete after approval, the rest at once | Yes |
  | A person's token with less than their role | No | Yes | Yes | No |
  | A person's own agent | Always after its owner's approval | By its setting | Delete by its setting, the rest at once | No |
  | A team agent with `agents.manage`, for an automation that runs as itself | By its setting | By its setting | Delete by its setting, the rest at once | Yes |
  | A team agent, for any other automation | No | No | No | No |
  | A run an automation started, a task run that came of one, and a pull request follow-up nobody asked for | No | No | No | Reads what its access allows, tries none |
  | A turn held in a messenger | No | No | No | No, and it sees no automation at all |

  "By its setting" is "Ask before irreversible actions": on, the call waits for approval; off, it happens at once.
- **Payroll in a report.** A team agent whose role holds `finance.read_costs` may name what people are paid. A connection of somebody without that permission gets neither its reports nor a trial of it, as the finance tools show them no payroll (§11.9).
- **Why a person's own agent always asks.** The automation would run with all of its owner's access, or a team agent's, which is more than the agent has, so its owner approves each new one and each change whatever the setting. Permissions kept on the automation would not do instead: a run as the owner also has the owner's place in projects and spaces, and their connectors.
- **Why a run of an automation only reads them.** It works with nobody there and is often started by text from outside. A standing instruction has to come from somebody who asked for one, and this way no chain of automations builds itself. A personal automation's run can assign a task to an agent, so the rule follows the run that led to a task run (`agent_runs.origin_run_id`), a comment left while the agent was at work included. An agent that ordi itself sends back to its pull request, after a review or a failed build, is held to the same; one a person sends is not. Nothing of it is kept as a proposal either. A person's own assignment or comment starts a clean run, and one that a chat led to counts as a person's.
- **What the person sees.** An approval shows the whole instruction unfolded, when it runs and as whom; in a messenger creating and changing one are decided on in ordi. An automation made, changed or switched on through a token without an approval sends its owner a notification: who did it, what happened, and a link. One a team agent makes on its own belongs to a person who manages agents: whoever asked for the run, else whoever set the agent up, else the longest-standing one. One made by an approval belongs to whoever approved it.
- **The page.** Automations in the navigation (with `assistant.use` or `agents.manage`): the trigger in words ("Every Monday at 09:00, Kyiv time"), the last run, recent runs with status, duration and cost, their logs, Run now (for a schedule) and Stop. Creating, editing, switching on and off and deleting write the activity log. That log is read workspace-wide (`audit.read`), so for a personal automation it records only that it is personal, its kind of schedule and whether it is on, never its name or instruction; a team automation's entries carry all of it.
- **Workspace events.** Instead of a schedule, an automation can start when one of 25 events happens: a task is created, edited, changes status or is assigned; someone comments on a task; a project, a lead or an invoice is created; a deal moves to another stage, is won or lost; a client accepts or declines a quote; an invoice is sent, becomes overdue or is paid; a payment is recorded (`lead.created` is new); a publication is submitted for review, approved, returned with a correction or marked published (section 12a.6); a pull request is opened, gets new commits or is merged, or its checks fail (section 13.1). Each event type declares its fields in one table (`EVENT_TRIGGERS` in `packages/shared/src/events.ts`), which the form, the validator and the dispatcher all read. Some fields can be filtered on, each by one value: the project, the company, the deal stage, the brand or the repository. A pull request gives its number, commit, address and the task it names, never its title, branch or author; `list_pull_requests` and `get_pull_request_review` (section 13.1) read ordi's record of it and its last review, and no ordi tool reads its code. Fields can also be filled into the instruction as `{{event.<field>}}`, beside `{{event.type}}` and `{{event.aggregateId}}`. Only ids, refs and numbers are fields, never free text a member wrote, and an unknown placeholder is refused when the automation is saved or edited.
- **Which events start a run.** An event starts an automation only when the identity it runs as would see the event on the live stream, by the same scoping SSE uses, so a private project's events never reach an agent outside it. An event written by an agent run ordi runs – an assistant turn, an automation's or a task agent's – starts no automation, so no automation starts itself or another one; an action a person approves runs with their token and counts as theirs. Each event gets its own run, even while an earlier one is still going, under the hourly cap, and a redelivered event starts nothing twice. A pull request of a repository bound to several projects is one event per project; an automation that hears more than one of them starts once. A pull request from a fork, which on a public repository anybody can open, starts an automation only where "Also start on pull requests from forks" is on (`event.forks`, off by default, also for one saved before the switch existed); one whose origin is not known counts as a fork's. Run now is refused for an event automation.

---

## 17. UX specification

### 17.1. Principles

1. Density without crowding: list row ~40px, Inter, one accent colour, semantic colours only for statuses/priorities.
2. Keyboard as a first-class citizen: Cmd+K palette; C new task; T start/stop timer; G then D/P/C/F/K navigation (dashboard/projects/clients/finance/KB); J/K through a list, Enter to open, E status, A assign, L labels. Hotkeys shown in tooltips and the palette.
3. Peek panels instead of page transitions (task, invoice, contact, time entry); a direct URL always exists.
4. Optimistic updates with rollback and a toast.
5. Empty states teach: a sentence + the primary action + a hotkey.
6. Modals only for quick creation and confirmations; editing inline/in a panel.
7. Permissions shape the interface: sections and actions without access are absent (not disabled), so that a member without finance.read does not see money anywhere in the navigation, tabs or widgets.

### 17.2. Navigation

```
┌───────────┬─────────────────────────────────────────┐
│ Dashboard │  Title + filters + view switcher        │
│ My        │  ┌───────────────────────────┬────────┐ │
│  tasks    │  │ List/Board/Calendar/      │ Peek   │ │
│ Clients   │  │ Timeline / cards / KB     │ panel  │ │
│ Deals     │  │                           │        │ │
│ Projects  │  └───────────────────────────┴────────┘ │
│  ├ KLD    │   [⏱ active timer: KLD-42 00:47]        │
│  └ APR    │                                         │
│ KB        │                                         │
│ Time      │                                         │
│ Finance   │  ← hidden without finance.read          │
│ People    │  ← hidden without people.read           │
│ ───────   │                                         │
│ Search ⌘K │                                         │
│ Settings  │                                         │
└───────────┴─────────────────────────────────────────┘
```

The sidebar collapses to a rail of icons (the button at the left of the tab strip, or `⌘\`) with names and shortcuts as tooltips and counts as badges, or hides whole (`⌘⇧\`, or a right click on that button); both are remembered per device, and a hidden sidebar comes back as it was with one click on the button. When the docked assistant leaves too little room for the names, the rail stands in for them, and the button hides and shows it. On a narrow window the button opens the sidebar as a drawer over the page. Under Work it shows the projects a person pinned, in their own order, and the three they were in last; a click returns to the section they left the project in, the first time to its tasks. Pins are kept on the server per person (also the MCP tool `pin_project`), and a pin to a project closed to them is left out. The task count in the project list opens the tasks, and the command palette offers a project's tasks beside the project; a guest sees only their own projects and spaces. Mobile: the same screens, responsive, with bottom navigation; a separate mobile app is not developed.

### 17.3. Key screens

Dashboard; My tasks; Clients (list, card with tabs); Deals (kanban, list); Projects (list; project: tasks in 4 views + peek, cycles with burndown, a page tree with the editor, time, settings with the workflow editor, access, git); KB (spaces, tree, editor with versions); Time (my week, reports); Finance (dashboard, lists, invoice/quote editor: form on the left + live PDF preview on the right, project/client profitability with finance.read_costs); People (employees with a list and a lifecycle card, absence calendar and requests, recruitment kanban with applicant cards, HR dashboard); public pages (invoice, quote with Accept/Decline, portal, intake form, careers form); Settings (14.7); Profile.

### 17.4. States

Every list: loading (skeletons) / empty (instructive) / error (retry) / data. Long operations (PDF, import, export): server-side, with progress and the option to leave. Destructive actions: confirmation with the entity's name. A 403 inside a session (the role was changed): a "no access" screen with an explanation, not a blank white screen.

---

## 18. Desktop (Tauri)

Tauri 2 wraps the apps/web build; there is no separate UI code. Native features: a tray icon with a notification counter; OS notifications from SSE; a global quick-add hotkey (a small always-on-top window: a task or a timer); autostart; deep links `ordi://task/KLD-42`; an updater with signed releases from CI. Builds: macOS universal, Windows msi, Linux AppImage/deb. First launch: the API instance URL.

---

## 19. Non-functional requirements

### 19.1. Security

HTTPS everywhere (Dokploy proxy); passwords via Better Auth; API tokens stored as SHA-256 hashes; git credentials encrypted with AES-GCM. Zod at the boundary; parameterised queries; rich-text sanitisation at render time; CSP. CSRF protection for cookies; CORS allowlist (web domain, tauri://). Public tokens are 128-bit, rate limited and non-enumerable; 404 instead of 403 for other people's resources. Secrets only in env. RBAC invariants are covered by tests (section 20).

### 19.2. Reliability, backup and recovery

**Formal targets (mandatory requirements, not wishes):**
- **RPO ≤ 5 minutes** (maximum acceptable data loss). A plain nightly dump is not enough for this (loss of up to a day). Mechanism: continuous archiving / point-in-time recovery: WAL segments are streamed continuously to S3-compatible storage, plus a periodic base backup. This makes it possible to restore to any point in time with a loss of no more than a few minutes.
- **RTO ≤ 1 hour** (maximum time until work is restored). Mechanism: a documented and rehearsed runbook procedure: bring up a new Postgres instance, restore from the latest base backup + replay WAL up to the target point, restore attachments from the S3 bucket (it is replicated separately), switch the application over. The procedure is rehearsed quarterly with the actual RTO measured; if the measurement exceeds the target, it is a blocker.

**Attachment backups (S3):** separate from the DB, with object versioning and cross-region bucket replication; the RPO for attachments is determined by replication lag (close to zero).

**Queue/events:** the `events`, `processed_events` and dead-letter tables are inside the same DB PITR perimeter, so an event committed before a failure survives the restore (it is neither lost nor duplicated, thanks to processed_events).

**Other:** migrations are additive, run as a separate deployment step before traffic is switched; idempotent workers (reminder_log, webhook dedup, processed_events); `/healthz` (liveness), `/readyz` (DB reachable); integration with the existing monitoring (OneUptime) with alerts on dead-letter queue depth, WAL archiving lag and failed health checks.

### 19.3. Performance

List P95 ≤ 300 ms at target volumes (indexes on filters, accessibleProjectIds in a single query); first SPA load ≤ 2 s, route-based code splitting; PDF ≤ 3 s; search ≤ 200 ms.

### 19.4. Observability

pino JSON logs with request_id and actor; metrics: per-route latency, queue depth, worker errors, webhook delivery; Sentry for the frontend and backend.

### 19.5. Localisation

UI in uk/en (i18n keys from day one); Intl for dates/numbers/currencies; an invoice, quote or change order in its own language: words, amounts and dates on its public page, in its PDF and in the emails about it, whatever the reader's device is set to.

---

## 20. Testing

- **Unit (Vitest):** status matrices (invoice, quote, tasks, leave_request, applicant), money (totals, taxes, discounts, partial payments, credit notes, overpayment), cost (cost_rate snapshot, overhead per hour, project/client margin, internal project as pure cost without revenue), number sequences, aging, burndown snapshots, leave balances (accrual, carry-forward, deduction/refund), git mention parser, RBAC resolver, building custom-field filters/sorting from the registry (validating op against the type), diff redaction serialiser (sensitive fields without values, tokens excluded entirely).
- **API integration (testcontainers + Postgres):** route contracts; **permission matrix**: for each seeded role, key endpoints are run for 200/403/404 (generated from the permissions catalogue: a new permission without a test fails CI); **sensitive-data isolation**: member/guest do not see people.* anywhere (navigation, search, API, dashboard widgets); compensation is unavailable without people.read_compensation, cost reports without finance.read_costs; the sensitive audit is invisible without the corresponding permission; every access to compensation writes an audit entry; **version locking** (a concurrent UPDATE with a stale version → 409); **internal projects** (kind=internal without company_id does not leak into CRM/aging/profitability revenue; an invoice for an internal project is rejected); resource access (a private project is invisible to a non-member, including in search, SSE and the dashboard); webhooks with signatures.
- **Event processing (outbox):** idempotency (redelivery of the same event_id does not duplicate the effect), retry→dead-letter once retries are exhausted, per-aggregate ordering (events of one aggregate_id are processed sequentially), replay from the DLQ.
- **E2E (Playwright):** login; client → deal → won → project from a template → tasks across the board → cycle; time → invoice from time → sending → partial and final payment; quote → accept on the public page → conversion; KB: page, version, restore, task mention; job opening → applicant → hire → creating an employee with onboarding; leave request → approval → balance deducted; a member does not see the People and Finance sections; a git webhook (mock) moves the status.
- **DR rehearsal (during hardening):** a restore run from PITR + attachments, measuring the actual RPO/RTO against the targets in 19.2.
- CI: lint, tsc, tests, image and Tauri builds; deployment of tagged releases to Dokploy; demo data seed.

---

## 21. Delivery plan

No MVP: everything goes into 1.0. Ordered by dependencies; each stage is a working increment on staging:

1. **Foundation:** monorepo, CI, core schema, auth, **full RBAC** (catalogue, roles, guards, matrix test), API and SPA skeleton (navigation, command palette, design system), deployment.
2. **CRM:** companies, contacts, notes, activity, lists/record card, saved views, search.
3. **Projects, core:** projects, workflows, types, tasks (List/Board/Calendar/Spreadsheet), drafts, inline quick-add, subtasks, comments, labels, links, My tasks, notifications, members/visibility.
4. **Projects, extensions:** cycles with burndown, relations/dependencies, Timeline, project and task templates, recurring tasks, intake (form + IMAP), move/duplicate.
5. **KB:** spaces, tree, editor, versions, mentions/backlinks, templates, export.
6. **Time:** timer, entries, rates, reports.
7. **Finance:** full invoice cycle, PDF, public pages, payments, credit notes, quotes with accept, recurring, reminders, expenses, invoice from time, portal, finance dashboard.
8. **People (HR):** employees and lifecycle, leave/absences with approvals and balances, holiday calendars, recruitment (job openings, applicants, interviews, hiring), onboarding checklists, HR dashboard, the people.* permissions domain.
9. **Costs & profitability:** compensation and overhead, cost_rate on the time entry, project/client cost and profitability, labor-cost and utilization reports, finance.read_costs.
10. **Deals + starter dashboard + custom dashboards + import/export.**
11. **Integrations:** git (all three providers), automations, outgoing webhooks, SSE realtime.
12. **MCP server.**
13. **Desktop:** tray, notifications, quick-add, updater.
14. **Hardening:** e2e completeness, backup/restore run, security audit (including RBAC fuzzing and verification of HR/costs data isolation), i18n completeness, documentation (operator: deployment/env/backups; user: a short guide).

1.0 criterion: the agency runs its clients, deals, all projects, documentation, time, staff (headcount, leave, hiring), cost and profitability, and 100% of invoicing in the system; the external tracker/CRM/wiki/timer/billing/HR spreadsheets are retired.

---

## 22. Deliberate trade-offs (residual)

| Decision | Trade-off | Why it is acceptable |
|---|---|---|
| No online payment on public pages | Payment by bank transfer outside the system, recorded manually | The payments model is ready; a payment provider = a future module with no schema change |
| No accounting and no legal e-invoicing | Compliance lives in external tools | A deliberate boundary; integration via events/webhooks if needed |
| Finance without per-record ACLs | Access to a single client's finances cannot be granted | Finance role or nothing; per-client financial access sharply complicates the model for the sake of a rare case |
| Lightweight token-based portal, no client logins | The client has no authenticated personal account | The portal token covers 90% of the value; a full client login = a separate large module |
| Built-in rules instead of an automation builder | Arbitrary scenarios cannot be drawn in the UI | A builder = the most expensive feature in its class; arbitrary scenarios are built externally via webhooks + API (n8n/agent), or described in words as an agent automation (16.4) |
| Contact N–1 company | A person at two clients = two records | A rare case; many-to-many everywhere is more expensive |
| Optimistic locking (version) + soft-lock instead of CRDT | No simultaneous co-editing of the same text | Team ≤ 50; a version conflict (409) + soft-lock on KB/descriptions cover the real risk of lost work |
| One PDF template | No template builder | A brand template is enough; Invoice Ninja's builder = the least valuable feature here |
| No late fees | Late fees are not charged automatically | Reminders cover the case; late fees are rare in our contracts |
| pg-boss instead of Redis | The queue shares resources with the DB | Volumes are tiny; one less infrastructure component |
| No Epics / Initiatives / Modules / Milestones / Teamspaces (Plane) | No grouping levels above project and cycle | At agency scale, project + cycle are enough; if needed, an epic can be added as a grouping table on top of tasks without changing the core |
| No approval workflows or transition scripts (Plane Business) | A status transition is not blocked by rules and does not run arbitrary scripts | A governance feature of large organisations; our automations cover the typical post-actions; review trigger: approval roles appear |
| Fixed task relation types | No custom relation types (Mitigates, Supersedes…) | blocks/duplicates/relates cover agency cases; the type is an enum, extended by a migration |
| No payroll engine (People) | ordi does not calculate salaries, generate payslips or compute taxes | Accounting and legal territory (the same boundary as Finance 11.1); salary is present as a cost rate for analytics; trigger: a decision to run payroll in-house → a separate payroll module or an integration |
| Attendance/shifts/geo check-in (Frappe HR) not in 1.0 | No working-time tracking via check-ins or shift schedules | The agency tracks time through time tracking (the Time module), not a clock-in/clock-out timesheet; attendance can be added as a separate People submodule without changing the core |
| Performance/appraisals (Frappe HR) not in 1.0 | No appraisal cycles or KPIs | Outside the initial need; added as tables in People |
| Cost/profitability is management analytics, not accounting | No double-entry bookkeeping, P&L or bank reconciliation | A Productive-class model based on cost rate + hours; accounting is external |
| No per-record access to salaries | Access to the compensation of selected people cannot be granted selectively | people.read_compensation = all or nothing; selective access complicates the model for the sake of a rare case |
| A global total order of events is not guaranteed | No strict cross-aggregate processing order (per-aggregate only) | A global order is expensive and not needed; events of one project/client are serialised relative to each other, and handlers do not rely on cross-aggregate order (3.3) |
| No predictive capacity planning (Resourcing) | No placeholders for not-yet-hired people and no scenario forecasting | Actual workload and utilisation are available (12.4, 11.10); predictive planning can be added with tables without changing the core |

Every row of the table has an extension path that does not break the data model: that is the criterion by which a trade-off is allowed.

---

## 23. Glossary

- **Permission**: an atomic right of the form domain.action; **role**: a configurable set of permissions; **membership**: access to a specific resource (project, space).
- **Change order**: a quote for an extra to a running project, which reaches the project once accepted (11.2a).
- **Peek panel**: a side panel with details shown over a list, without navigating away.
- **Outbox**: an event is written to the DB in the same transaction as the data and processed asynchronously by a separate relay.
- **At-least-once**: a guarantee that an event is delivered at least once (a repeat is possible), which is why handlers are idempotent.
- **Dead-letter**: the state of an event that failed to process after all retries: set aside separately, not lost, with manual replay.
- **Per-aggregate ordering**: events with the same aggregate_id are processed sequentially; different aggregates in parallel; there is no global order.
- **Optimistic locking**: control of concurrent editing through a version field (not row locking): a stale version → 409.
- **PITR (point-in-time recovery)**: restoring the DB to any point in time from a base backup + WAL.
- **RPO / RTO**: max. acceptable data loss / time to recovery (here 5 min / 1 h).
- **Redaction**: hiding the values of sensitive fields (salary, personal data) in the audit log: the fact of the change is recorded without the value itself.
- **Fractional indexing**: fractional positions for inserting between neighbours without renumbering.
- **Aging**: a breakdown of receivables by age (0-30/31-60/61-90/90+).
- **Burndown**: a chart of a cycle's remaining scope by day (daily snapshots).
- **Backlink**: a reverse link: where an entity is mentioned (pages, tasks).

---

## Appendix A. Reference coverage map

Sources studied: docs.plane.so (core concepts, work items, nested pages, dashboards, analytics), plane.so (work-items, work-item-types, wiki, pro, changelog 2025-2026), twenty.com and reviews of Twenty 2.x, invoiceninja.com and feature reviews, frappe.io/hr and frappe/hrms (leaves/attendance/recruitment/payroll modules), productive.io (cost rates, overhead, profitability, agency management). Marks: ✅ included, 🔧 adapted to ordi's scope, ❌ deliberately excluded (rationale in section 22 or here).

### A.1. Plane → ordi (Projects, KB)

| Plane feature | ordi | Comment |
|---|---|---|
| Work items: title+state minimum, multiple assignees, priorities, labels, dates, estimates | ✅ | 8.3 |
| Custom states with categories (backlog/unstarted/started/completed/cancelled) | ✅ | categories backlog/todo/in_progress/done/canceled, 8.2 |
| Work item types with icons/colours | 🔧 | types exist; we do not do per-type property sets or per-type workflows: custom fields are shared per entity |
| 5 layouts: List, Board, Calendar, Spreadsheet, Gantt | ✅ | 8.3 |
| Views (saved) at project and workspace level | ✅ | saved_views personal/shared/workspace |
| Sub-work items | ✅ | tree up to 5 levels deep |
| Relations vs dependencies, connectors in Timeline, broken dependencies | ✅ | 8.3 |
| Custom relation types | ❌ | section 22 |
| Drafts (autosave of unfinished items) | ✅ | 8.3 |
| Links, attachments, linked pages | ✅ | links 8.3, attachments 14.5, linking pages through mentions 9.3 |
| Activity tabs (All/Comments/History/Worklogs) | ✅ | 8.3 |
| Quick-add inline row, peek side/modal/full | ✅ | 8.3, 17.1 |
| Copy branch name | ✅ | 13.1 |
| Cycles: burndown, carrying over unfinished items, active cycle | ✅ | 8.4 |
| Cycle velocity comparison | ❌ | agency cycles are irregular; snapshots exist, the metric can be added as a dashboard widget |
| Modules / Epics / Initiatives / Milestones / Releases / Teamspaces | ❌ | section 22: levels above project+cycle |
| Intake: configurable form, embedding, email capture, accept/decline triage | ✅ | 8.6 |
| Work item templates, recurring work items | ✅ | 8.7 |
| Pages/Wiki: nested pages, versions with diff, locks, page-level visibility | ✅ | 9.3 |
| Inline comments in the page text | 🔧 | comments as a thread below the page; we do not do inline anchors |
| Real-time co-editing of pages | ❌ | soft-lock + versions, section 22 |
| Embeds (Figma/Loom/Draw.io), LaTeX | 🔧 | images, files, code; iframe embeds and LaTeX are not in 1.0: they can be added as Tiptap extensions without changing the model |
| Converting notes into tasks | ✅ | 9.3 |
| Custom dashboards with widgets | ✅ | 14.1, simplified widget model |
| Analytics section | 🔧 | covered by custom dashboards and the finance dashboard |
| Workflows/approvals, pre-validation and post-action scripts | ❌ | section 22; typical post-actions: built-in automations 13.3 |
| Publishing pages/views externally | 🔧 | invoices/quotes/the portal/the intake form are published externally; KB pages are not published externally |
| Plane AI features (Pi, agents) | 🔧 | there is no built-in model: an MCP server (16) plus agent employees hosted by the platform, while the intelligence stays external – Claude Code via the Agent SDK on your subscription or key (16.1) |
| Importers (Jira etc.) | ❌ | CSV import is enough: migration from other systems is a one-off, done with a script through the API |

### A.2. Twenty → ordi (CRM)

| Twenty feature | ordi | Comment |
|---|---|---|
| Companies / People / Opportunities | ✅ | companies / contacts / deals |
| Custom objects (new entities at runtime) | ❌ | the hardest rejection decision: a metamodel = a different class of complexity; custom fields on 7 entities cover agency cases; a new entity = a migration (cheap in a monostack) |
| Custom fields via the UI | ✅ | 8 types, registry, 5.2 |
| Views: filters, sorting, kanban/table | ✅ | saved_views, lists, deals kanban |
| Workflows (trigger-action) | 🔧 | built-in rules 13.3 + outgoing webhooks instead of a builder |
| GraphQL/REST API + webhooks | 🔧 | REST + webhooks; GraphQL: a trigger in the 2.x table |
| Native MCP | ✅ | 16 |
| Email sync and calendar | ❌ | deep email integration is outside the 1.0 scope; communication with the client is tracked through notes and activity; review trigger: a real need for correspondence in the record card |
| Row-level permissions (Enterprise) | 🔧 | resource access on projects/spaces; per-record ACL in CRM/finance: section 22 |

### A.3. Invoice Ninja → ordi (Finance)

| Invoice Ninja feature | ordi | Comment |
|---|---|---|
| Invoices: line items, taxes, discounts, statuses | ✅ | 11.3 |
| Quotes with accept/decline and conversion | ✅ | 11.2 |
| Partial payments, credit notes | ✅ | 11.4 |
| Recurring invoices with auto-send | ✅ | 11.5 |
| Scheduled reminders, email templates | ✅ | 11.6 |
| Late fees | ❌ | section 22 |
| Client portal with login | 🔧 | token portal 11.8 without authentication; full portal: section 22 |
| Online payments (Stripe and 40+ gateways) | ❌ | space reserved on the public page; a separate future module |
| Expenses, categories | ✅ | 11.7 |
| Vendors, purchase orders | ❌ | the procurement cycle is outside the agency's needs |
| PDF template builder | ❌ | section 22: one brand template |
| Time tracking → invoice | ✅ | Time module, 10.3 |
| Multi-currency | 🔧 | per-document currency without conversion, 11.3 |
| Tax reporting / e-invoicing | ❌ | scope boundary 11.1 |

### A.4. Frappe HR → ordi (People) and Productive → ordi (costs/profitability)

| Frappe HR feature | ordi | Comment |
|---|---|---|
| Employee lifecycle (onboarding → promotions/transfers → exit) | ✅ | 12.1, onboarding checklists auto-create tasks (as in Frappe) |
| Leave types and policies (carry-forward, earned, LWP, half-day, encashment) | 🔧 | types/quotas/carry-forward/half-day exist (12.2); encashment (cash compensation for unused leave) – no, because that is payroll |
| Leave requests with approvals, balances, calendar | ✅ | 12.2 |
| Regional holiday calendars | ✅ | 12.2 |
| Recruitment: job openings, applicants, interviews, hiring | ✅ | 12.3, public careers form |
| Attendance, shifts, roster, geo check-in | ❌ | section 22: the agency tracks time through Time, not a timesheet |
| Payroll: salary structures, components, slips, taxes, regional compliance | ❌ | section 22: accounting and legal territory; salary is present as a cost rate (12.5) |
| Performance/appraisals, KPI | ❌ | section 22 |
| Employee expense claims | 🔧 | covered by expenses in Finance (11.7) linked to an employee |
| Employee self-service (mobile PWA) | 🔧 | self-service through the same SPA/desktop app (balances, requests); there is no separate mobile app |
| Fleet/training/loans modules | ❌ | outside the agency's needs |

| Productive feature | ordi | Comment |
|---|---|---|
| Employee cost rate (from salary and standard hours) | ✅ | 12.5, versioned |
| Overhead per hour (facilities + internal expenses) | ✅ | 12.5, optional |
| Project profitability (revenue − cost, margin %) | ✅ | 11.10 |
| Client profitability | ✅ | 11.10 |
| Labor cost reports (by person/team/project/client) | ✅ | 11.10 – this is exactly the "payroll costs" |
| Utilization (billable %) accounting for absences | ✅ | 11.10 + 12.2 |
| Custom rate cards (rates by service/client) | 🔧 | per-project/per-user rates (Time); we do not do full service-based rate cards |
| Budgets and budget burn with alerts | ✅ | 8.1 + 14.3a: money and hours, for the project or each month, with a forecast |
| Resource scheduling / forecasting with placeholders | 🔧 | lightweight Resourcing (12.4) without forecast placeholders |
| Native MCP server | ✅ | 16 |
| Xero/QuickBooks accounting sync | ❌ | accounting is external; connected through export/webhooks |
