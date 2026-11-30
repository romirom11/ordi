---
artifact_contract: ce-unified-plan/v1
artifact_readiness: draft-for-review
product_contract_source: conversation
created_at: 2026-11-30
title: Content Planning
topic: content-planning
type: feature
execution: code
---

# Content Planning - Plan

## Goal Capsule

- **Objective:** Give the agency one place to plan social-media posts for its clients and for its own channels: a calendar of posts with a publish date and time, channels, text per channel, media, a status pipeline with client approval, and tools that let an agent plan a month without filing duplicates or overwriting hand edits.
- **Product authority:** This plan owns the `content` domain: posts, channels, rubrics, per-channel variants, post comments, the review (approval) flow, the Content section of the web app and the content MCP tools. It does not change tasks, task statuses, the task MCP tools or the tasks-based content calendar from PR #39. Those keep working as they are.
- **Execution profile:** Additive, one PR per implementation unit. New tables only; no existing table changes shape.
- **Stop conditions:** Stop before a post, its media, comments or search hits become visible to someone who cannot open the post's project. Stop before a guest can see a post that is still an idea or a draft. Stop before an agent's re-run can overwrite a post someone edited by hand without `force`.
- **Open blockers:** None. KD1-KD3 were settled with the product owner on 2026-11-30. The rest are proposed and can change in review.
- **Tail ownership:** Each unit owns its tests, docs and changelog line. A PR is opened when its unit is done.

---

## Product Contract

### Summary

A new **Content** module. A post belongs to a project: a client's project, or an internal project with no company for the agency's own channels. A post has a publish date and time in a time zone, one or more channels (Instagram, Telegram, LinkedIn and so on, configured as data), base text, an optional text variant per channel, media, a rubric, an assignee, and a status: Idea → Draft → In review → Approved or Changes requested → Scheduled → Published, or Cancelled. Once a post is published, each channel keeps its permalink. Production work such as design or copywriting stays in ordinary tasks, which the post links to.

The Content section shows posts from every project the person can open, on a month or week calendar and in a list, filtered by project, channel, rubric, status and assignee. A project also has a Content tab with the same views, narrowed to that project.

Clients approve through ordi's existing guest access. A guest who belongs to the project sees its posts once they reach review and can approve them or ask for changes with a comment. They never see ideas and drafts.

Agents plan through MCP the same way they plan tasks today. They read the calendar for a date window and write posts with their own key, so a re-run updates the same posts, and a post someone changed in ordi is refused until the caller passes `force`.

ordi does not publish to social networks. People publish; ordi records when and where.

### Problem Frame

Today a content plan lives in a project's tasks (PR #39): the due date stands in for the publish date, custom fields stand in for the platform and the rubric, and the status of a task stands in for approval. That works, but:
- it has no time of day;
- it cannot hold different text for Instagram and LinkedIn;
- it has no permalink per channel;
- it has no approval step a client can take without being able to edit the task;
- it is not one calendar across clients.

The product owner asked for a separate planning module.

### Key Decisions

- **KD1. Planning only, no auto-publishing** (session-settled: product owner, 2026-11-30). ordi stores the plan and the permalinks. Connecting to social networks is out of scope and may become a later plan.
- **KD2. Approval through guest access, not a public link** (session-settled: product owner, "if the client has guest access, they can see it anyway"). No tokenised public page. A client is a guest member of the project.
- **KD3. Plans for clients and for the agency's own channels** (session-settled: product owner). Resolved by KD4: own channels live in an internal project.
- **KD4. Every post belongs to a project** (proposed; second opinion from Codex agreed). Project membership, guests, visibility, `accessibleProjectIds`, activity and search scoping are reused as they are. An internal project with no company (`projects.company_id` is nullable) holds the agency's own channels.
- **KD5. A post is its own entity in a new `content` domain, not a task** (proposed; Codex review agreed). The reasons:
  - A post needs a time of day and a time zone, which a task's `due_date` (a date string) does not have.
  - It needs a variant and a permalink per channel.
  - Its review action must be narrower than task editing: a guest may approve without being able to rewrite the post.
  - A post's status pipeline is the same in every project, while task statuses are per project.

  The cost is that comments are rebuilt: `comments.task_id` is a non-null FK to tasks (`packages/db/src/schema/projects.ts:252`). Attachments, activity and saved views are already polymorphic by `entity_type` and are reused.
- **KD6. The status pipeline is fixed in code, like invoices** (proposed). The statuses are `idea`, `draft`, `in_review`, `changes_requested`, `approved`, `scheduled`, `published` and `cancelled`, with a transition map in `@ordi/shared` (`CONTENT_POST_TRANSITIONS`). The approval logic, guest visibility and calendar colours depend on these states. The labels are translated, not configured. Channels and rubrics are data (KD7).
- **KD7. Channels and rubrics are workspace-level lists** (proposed). They are managed in Settings → Content (`settings.manage`): each channel has a name, an icon or network kind, a colour and a character limit; each rubric has a name and a colour. A project uses any of them. Per-project lists can come later if someone needs them.
- **KD8. No new global permission in the first slice** (proposed). Like task routes (`apps/api/src/domains/projects/tasks.routes.ts:48`), access is decided by the project:
  - viewer: reads and reviews;
  - member: creates, edits and moves posts;
  - admin: everything, including deleting.

  The workspace module toggle (Settings → Modules, `ModuleGate`) switches the whole section off. A `content.*` permission set can be added later if a role must be kept out of Content while still seeing tasks.
- **KD9. Guests see a post from `in_review` onward** (proposed). An actor whose access to the project comes only from membership and who lacks `projects.read` (the Guest role) does not see `idea`, `draft` or `cancelled` posts. This rule is enforced in the service for every read path: list, get, calendar, search, attachments, MCP.
- **KD10. Review is a separate action on the version that was read** (proposed). `POST /content/posts/:id/review { decision: approve | request_changes, comment?, version }` is open to any project role, including viewer. It only works on a post in `in_review`, and a stale version is a 409. This keeps a client from approving text that changed under them.

### Actors

- **Content manager / SMM (project member):** plans posts, writes text, sends posts to review, marks them scheduled and published, pastes permalinks.
- **Designer / copywriter (project member):** works in the linked production tasks and sees the post they serve.
- **Client (guest, project viewer or member):** sees posts in review and later, approves or requests changes, comments.
- **Agency lead (project admin, `settings.manage`):** configures channels and rubrics, deletes posts, sees every client's calendar.
- **Agent (MCP token or an ordi agent run):** reads the calendar and plans or updates posts within its token's access.

### Requirements

**Posts**
- R1. A post has: `project_id` (required); `title` (a short working name); `body` (rich text, the base copy); `publish_at` (timestamptz, nullable until scheduled); `timezone` (IANA, default the workspace's); `status`; `rubric_id?`; `assignee_id?`; `external_key?`; `custom_fields`; `version`; soft delete.
- R2. A post has one or more channels. Each post/channel pair (`content_post_channels`) can carry `variant_body` (overrides the base text for that channel), `permalink` and `published_at`.
- R3. Media are attachments with `entity_type = 'content_post'`, reusing `attachments` and the upload flow. Reading a file resolves post → project and applies KD9.
- R4. A post links to production tasks (`content_post_tasks`). The post shows their status, and the task shows the posts it serves.
- R5. Post comments (`content_post_comments`) support mentions and notifications like task comments. A comment can be marked as the reason for a change request.
- R6. Every mutation writes activity (`entity_type = 'content_post'`) and moves through the outbox events `content_post.created`, `content_post.updated`, `content_post.status_changed` and `content_post.reviewed`. These events also become automation triggers.

**Status and review**
- R7. Transitions follow `CONTENT_POST_TRANSITIONS`. Moving to `scheduled` requires `publish_at` and at least one channel. Moving to `published` stamps `published_at` on the channels that have a permalink.
- R8. Sending a post to review notifies the project's reviewers: guests who belong to the project, plus anyone named on the post. A review decision notifies the assignee and the author.
- R9. `request_changes` requires a comment and moves the post to `changes_requested`. Editing the text of an approved post moves it back to `draft`, and the activity log records why.

**Calendar and list**
- R10. The Content section shows a month view (default), a week view with time slots, and a list. Filters cover project, channel, rubric, status and assignee and are kept in `saved_views` (`entity_type = 'content_post'`).
- R11. Dragging a post to another day keeps its time of day. In the week view, dragging also changes the time. Both use optimistic locking.
- R12. A post opens in a side panel (peek), like tasks. The panel has text with a tab per channel, a character count against each channel's limit, media, comments, linked tasks and activity.
- R13. A project's Content tab shows the same views, narrowed to that project.

**MCP**
- R14. The tools are `list_content_posts` (date window, project, channel, status, rubric), `get_content_post`, `create_content_post`, `update_content_post`, `upsert_content_post`, `review_content_post` and `get_content_schema` (channels, rubrics, statuses, transitions).
- R15. `upsert_content_post` follows the contract of `upsert_task` (`packages/mcp/src/tasks.ts`): a unique `(project_id, external_key)`, a fingerprint over every field it writes (title, body, publish_at, status, channels, variants, rubric), refusal when a person changed any of them unless `force`, and optimistic locking on update.

**Settings**
- R16. Settings → Content lets an admin add, rename, recolour, reorder and archive channels and rubrics. An archived channel stays on old posts.
- R17. Content is a workspace module in Settings → Modules, on by default.

### Acceptance Examples

- A content manager plans 12 posts for client "Kvitka" in December, sends four to review, and the guest from Kvitka sees exactly those four. The guest approves three and asks for changes on one with a comment, and the content manager is notified.
- The same guest opens the URL of a draft post directly and gets a 404.
- An agent runs "plan January for Kvitka" twice. The second run updates the same 12 posts. One post a person had moved to another day is refused with `edited_by_human` until the agent passes `force`.
- An approved post's Instagram text is edited, and the post moves back to draft with a line in its activity.
- The agency's own LinkedIn plan lives in the internal project "KDN" and shows on the same calendar, filtered by channel.

### Scope Boundaries

- Out: publishing to networks, OAuth to Meta, Telegram or LinkedIn, metrics pulled back from networks, a public approval link, per-project channel lists, a feed-style preview per network, migrating PR #39 task-based content calendars (they keep working, and a one-off import can be a follow-up).
- Later candidates: a `content.*` permission set; recurring post slots ("every Tuesday 10:00, rubric Tips"); an import of task-based calendars.

---

## Planning Contract

### Key Technical Decisions

- New domain `apps/api/src/domains/content/` (`routes.ts`, `service.ts`, `access.ts`), mounted beside the others. Schema in `packages/db/src/schema/content.ts`, with one additive migration.
- Tables:
  - `content_channels`: id, name, kind, color, char_limit, position, archived_at.
  - `content_rubrics`: id, name, color, position, archived_at.
  - `content_posts`: as in R1, plus the indexes `(project_id, publish_at)` and `(status)`, and a unique `(project_id, external_key) where deleted_at is null`.
  - `content_post_channels`: post_id, channel_id, variant_body, permalink, published_at; primary key (post_id, channel_id).
  - `content_post_comments`: post_id, author_id, via, body, reactions, edited_at, timestamps, version, soft delete.
  - `content_post_tasks`: post_id, task_id; primary key on both.
  - `content_post_reviews`: post_id, reviewer_id, decision, comment_id, post_version, created_at. This keeps the review history, not only the latest decision.
- One access helper, `assertPost(actor, postId, minRole)`, does project access plus the KD9 guest filter. Every read path calls it or a list equivalent (`visiblePostsWhere(actor)`) that combines `accessibleProjectIds` with the guest status filter. File access (`apps/api/src/core/file-access.ts`) gets a `content_post` resolver.
- Shared: Zod schemas, `CONTENT_POST_STATUSES`, `CONTENT_POST_TRANSITIONS`, event types, the `content_post` aggregate, the `content` module key, the MCP tool titles in `mcp-tools.ts`.

### Risks and Mitigations

- **Leaking a private project's post** through media, search, notifications or MCP (Codex: the biggest risk). Mitigation: one access helper, plus a test matrix with two projects, a guest in exactly one of them, and a post in each status, run against every read endpoint, file download, search and MCP read.
- **The time zone and the date on the calendar disagree.** `publish_at` is absolute. The calendar renders it in the viewer's time zone and shows the post's own zone when they differ. Tests cover dragging a post across a day boundary and across DST.
- **Comments rebuilt beside task comments drift in behaviour.** Mitigation: the rich-text editor, mention parsing and notification code are shared, and only the table differs.

### Sequencing

U1 → U2 → U3 → U4. U3 (MCP) needs only U1 and can run in parallel with U2.

## Implementation Units

### U1. Schema, API and review flow
Tables and migration; the content domain service and routes (posts CRUD, status transitions, review, channels and variants, task links, comments, settings for channels and rubrics); activity, events and notifications; the file-access resolver; the module key. Tests: the access matrix (KD9), transitions, review on a stale version, the upsert fingerprint helper, and `publish_at` and time-zone handling.

### U2. Web: the Content section
The sidebar entry and route behind `ModuleGate`; month, week and list views; filters and saved views; the post peek panel with channel tabs and character counts, media, comments, linked tasks and activity; drag to reschedule; the review bar for guests; the project's Content tab; Settings → Content. Run `pnpm check:query-shapes`, plus Playwright: plan, send to review, guest approves.

### U3. MCP tools
The tools from R14 with descriptions, titles and kinds in `packages/shared/src/mcp-tools.ts`; annotation tests; an eval case in `evals/mcp-tool-use` for "plan a month twice without duplicates", plus a control case. This is model-facing text, so it ships with the proof AGENTS.md asks for.

### U4. Documentation
A PRD section ("Content module"), `docs/features.md`, a short guide for setting up a client's guest access for approvals.

## Verification Contract

- API tests against a throwaway Postgres (AGENTS.md "How to verify") for U1. `pnpm --filter @ordi/mcp test` and the eval run for U3. Typecheck for every touched package.
- The guest access matrix passes for list, get, calendar, search, files, notifications and MCP.

## Definition of Done

All four units are merged; a guest can approve a post in review and sees nothing earlier; an agent can plan a month twice with no duplicates and no lost hand edits; and the PRD and features register describe the module.
