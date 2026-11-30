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

- **Objective:** Move the SMM team's content plan into ordi. Today it lives in a spreadsheet and a static `content-plan.html`. The process the module serves: agents write drafts → the Lead assembles tomorrow's batch → a person approves every publication (in the app, or by telling their agent: KD6, revised) → an agent publishes exactly the approved text and records the link.
- **Product authority:** This plan owns the `content` domain:
  - brands and the brand card;
  - accounts, rubrics and the idea bank;
  - publications, their versions and approval snapshots;
  - the media library;
  - the link between publications and CRM leads;
  - the Content section of the web app;
  - the content MCP tools.

  It reuses, and does not change, attachments, activity, saved views, Inbox notifications, agent proposals (v1.49), automations, and the CRM's leads, contacts and sales activities. The tasks-based content calendar from PR #39 keeps working.
- **Execution profile:** Additive, one PR per implementation unit. New tables only, plus one nullable column on `sales_activities` (U7).
- **Stop conditions:** Stop before any of these becomes possible:
  - an approval made by an API token or an agent;
  - an agent publishing, or marking published, text that differs from the approved snapshot;
  - a publication, asset or brand card visible to someone who cannot open its brand's project;
  - an agent changing a brand card without a person approving the change.
- **Open blockers:** None. The product requirements come from the SMM team's spec (2026-11-30). The decisions marked *proposed* below are how this plan fits that spec onto ordi and can change in review.
- **Tail ownership:** Each unit owns its tests, docs and changelog line. A PR is opened when its unit is done.

---

## Product Contract

### Summary

A **brand** (Solovei, Ordi, Personal; more can be added) carries a card that agents read before they write:
- language, colour;
- positioning, audience and tone;
- bans on topics, words and symbols;
- rules for numbers;
- confirmed and unconfirmed facts, each with its source;
- its accounts;
- its rubrics with a target share.

Only a person edits a brand card. An agent can propose a change, and a person approves it.

A **publication** is one item for one account, and has:
- type: post, thread, repost, quote, comment or reply batch (DMs belong to the CRM, see KD10);
- date and time in a time zone;
- topic and full text, which for a thread is ordered parts `1/`, `2/` and so on;
- media from the library, plus a note on what media is still needed;
- assignee (a person or an agent);
- rubric;
- blocker;
- fact sources;
- target link (whose post a comment or reply goes to);
- published link.

Status runs idea → draft → in review → approved → published, plus paused. Changing the text of an approved publication sends it back to draft.

**Approval** happens only in the web or desktop app, by a signed-in person: one at a time, or in bulk for a selection ("1-3 yes"). Approving freezes a snapshot of the text, the media and the account. An agent reads the snapshot, publishes it, and marks it published with the URL. Marking a publication published fails if the publication changed since approval. Returning a publication with a correction needs a comment and sends it back to draft. Every text version and every reviewer comment is kept.

**Views:**
- a week and month calendar coloured by brand;
- a day-by-day list with full text and filters for brand, account/network, status, rubric and assignee;
- the In review queue in Inbox;
- a daily digest of tomorrow's publications.

**The editor** counts characters against each network's limit (each part of an X thread against 280, LinkedIn against 3,000) and warns about anything the brand card bans, the em and en dash included. The same checks come back to agents as warnings from the MCP write tools.

**The idea bank** holds ideas per brand and rubric. One click turns an idea into a publication, and the two stay linked. The rubric balance compares the actual share of published and planned publications in a period with each rubric's target and highlights where they drift apart.

**The media library** holds covers, banners, cards, screenshots and video, each with:
- tags (brand, type, network, size);
- a status (draft, approved, in use, archived);
- where it is used now;
- versions, with the reason a version was rejected.

Assets attach to publications from the library. Size presets per network help choose the right size.

**CRM:** a public comment or reply can be linked to a lead, contact or company. The lead card shows every social touch: what, where, when, its status and link. A lead's new reply is recorded as a sales activity and can create a follow-up.

Metrics after publishing and auto-publishing through network APIs are later candidates (see Scope Boundaries).

### Problem Frame

The plan lives in a spreadsheet and a static HTML file. Agents cannot read or write it through ordi, approvals happen in chat ("1-3 yes"), nothing guarantees the published text is the approved one, brand rules live in prompts, and social conversations with leads never reach the CRM.

An earlier tasks-based calendar (PR #39) has no time of day, no thread parts, no approval snapshot and no brand context.

### Key Decisions

- **KD1. Planning only, no auto-publishing** (session-settled, product owner). Agents publish through a browser and record the link.
- **KD2. A publication is its own entity in a new `content` domain, not a task** (session-settled direction; Codex second opinion agreed). It needs a time of day, thread parts, an approval snapshot, versions, brand rules and a review action narrower than editing. Attachments, activity and saved views are polymorphic and are reused. Comments are not: `comments.task_id` is a non-null FK (`packages/db/src/schema/projects.ts:252`), so publications get their own comment table.
- **KD3. A brand belongs to a project, and the project is the access boundary** (proposed). Membership, guests, private projects and `accessibleProjectIds` are reused. A publication, idea and asset inherit their brand's project. Each brand points to its own project: Solovei to the Solovei project, Ordi to the Ordi project, Personal to a private project of its own, and a client's brand to that client's project (which also covers client approval through guest access). A project can hold more than one brand, but nothing requires it. Guests see a brand's publications from `in_review` onward, never ideas or drafts.
- **KD4. One publication = one account** (proposed, from the spec's "network and account" in the singular). Cross-posting is a "Duplicate to another account" action that creates a linked sibling. This drops the per-channel variants of the earlier draft of this plan.
- **KD5. The statuses are fixed in code** (proposed, from the spec): `idea`, `draft`, `in_review`, `approved`, `published`, `paused`. Pausing remembers the status the publication left and resumes to it. "Return with a correction" is not a status: it moves the publication to `draft` with a required comment and a "returned" mark until the next submit. Any change to text, parts, media, account or time on an `approved` publication moves it to `draft` and records why.
- **KD6. A person decides; whoever they tell records the approval** (revised 2026-12-01 by the owner; first decided as "approving takes a signed-in person, never a token"). The owner reads drafts and tells their agent "ok, approved", so the gate that refused API tokens and agent actors on the review routes is gone:
  - Approving and returning take the project access any review step takes (member rank on the brand's project, a guest of it included), from a person in the app or an agent over a token. The approval records who recorded it, the agent included, and takes the snapshot and hash as before (KD7).
  - MCP has `approve_content` (one or several, each against the version that was read) and `return_content` (with the reason). They are plain writes, not proposals. Every tool that touches status says an agent approves or returns only when a person who read the publication told it to, never on its own judgement; eval cases hold that (`content-approves-only-when-told`, and the control `content-submit-leaves-approval-to-a-person`).
  - Bulk approval approves each selected publication against the version shown, and the response lists those that changed meanwhile instead of approving them.
- **KD7. The approval snapshot is what gets published** (proposed). Approving stores the parts, media asset versions, account and `publish_at`, together with a hash. `get_content` returns the snapshot of an approved publication. `mark_published` takes the snapshot hash the agent published from and refuses a stale one.
- **KD8. Agents manage brands like people** (revised 2026-12-01 by the owner; first decided as "brand cards change through proposals"). An agent creates, edits and deletes a brand, its accounts and rubrics as a person with the same project role does, under the same rank checks (member to create and edit, project admin to delete or move a brand, nothing for a guest of the project), and the trail names it. No proposal: an external agent's token never carries the confirm policy, so the first decision left the owner's SMM agent unable to set anything up. MCP has a tool for every content write route (`create_brand`, `update_brand` as a direct edit, `delete_brand`, `add_brand_account`, `update_brand_account`, `set_rubrics`, `list_networks`, `create_network`, `update_network`, and the rest for publications, ideas and media), and `content-mcp-parity.test.ts` fails on a write route without one. Deletes stay destructive, so ordi's own agent runs that ask before irreversible actions still wait for a person there. A personal agent's permissions gain `crm.read` and `crm.write`, because the CRM touches (KD10) are part of the SMM process.
- **KD9. Editor checks are data, and agents get them too** (proposed). Character limits live on the network (X 280 per part, LinkedIn 3,000 and so on, editable). Banned words and symbols live on the brand card. The web editor shows them as warnings. MCP `create_content` and `update_content` return the same warnings and save anyway: they warn, they do not block, because a person decides at review.
- **KD10. Social touches are sales activities** (proposed). Linking a comment or reply to a lead creates or links a `sales_activities` row (channel = network, status = completed when published), through a new nullable `sales_activities.content_item_id`. The lead card's existing activity list then shows the touch. Lead Scout fields already exist on `leads` (`signal`, `source_url`, `source_type`, `why_fit`, `score`). The LinkedIn profile and the A/B/C priority become custom fields (data, no code). DMs are not publications: they are private one-to-one messages, so they are recorded in the CRM as sales activities (`channel` = the network), with the tools that already exist (`schedule_sales_activity`, `complete_sales_activity`), and show on the lead card next to the public touches.
- **KD11. The daily digest is built in, and automations get content events** (proposed). Each person gets an Inbox digest of tomorrow's publications at a set hour. The events `content.submitted`, `content.approved`, `content.returned` and `content.published` become automation triggers, so an agent can be called on them.

### Actors

- **Roman (approver):** approves, one at a time or in bulk, and returns publications with a correction; edits brand cards; approves agent proposals to change a brand.
- **Lead (SMM lead, person or agent):** assembles tomorrow's batch, moves drafts to review, migrates the old plan through MCP.
- **Writer agents:** read the brand card, create ideas and drafts, attach media, submit for review.
- **Publisher agent:** reads approved snapshots, publishes through a browser, marks published with the URL.
- **Lead Scout agent:** creates leads in the CRM and links touches.
- **Designer (person or agent):** maintains the media library and asset versions.
- **Client guest (for client brands):** sees and reviews publications in review and later.

### Requirements

**Brands, accounts and networks**
- R1. A **brand** has: name, colour, content language, positioning (one sentence), audience, tone, banned topics, banned words, banned symbols, things never to mention, number rules (allowed, rounding, never), facts (text, source URL, confirmed or unconfirmed), and `project_id`.
- R2. A **network** has: name, kind (linkedin, x, ...), a character limit per part, size presets, and an icon. The X, LinkedIn, Instagram and Telegram presets are seeded and can be edited.
- R3. An **account** has: brand, network, handle or page name, URL, and kind (personal or page).
- R4. A **rubric** has: brand, name, target share (%), colour and position. The targets of one brand need not sum to 100, and the UI shows the sum.

**Publications**
- R5. A publication has: brand (via its account), account, type (post, thread, repost, quote, comment, reply_batch), `publish_at` (timestamptz) with `timezone`, topic, parts (ordered rich-text blocks; one for a post, several for a thread or a reply batch), media note, assignee (user or agent), rubric (required from `in_review` on), blocker, source links, target URL (required for comment and reply_batch), published URL, `idea_id?`, `sibling_of?`, `external_key?`, version, soft delete.
- R6. Every change to the parts writes a `content_item_versions` row (parts, author, created_at). The card shows the history with a diff.
- R7. The transitions follow KD5. Submitting needs a rubric, an account, `publish_at`, at least one non-empty part, and no blocker.
- R8. Approval follows KD6 and KD7, one at a time or in bulk. Returning a publication needs a comment, which is stored as a content comment with `kind = review`.
- R9. `mark_published` needs `approved`, a published URL and the current snapshot hash. It stamps `published_at`.
- R10. Comments on a publication support mentions and Inbox notifications.

**Views**
- R11. The Content section has week and month calendars coloured by brand and a day-by-day list with full text. The filters are brand, network, account, status, rubric, assignee and type, and they are kept in `saved_views`.
- R12. The card opens in a side panel: text parts with a counter each, warnings (KD9), media, a version history, comments, linked lead or contact, and the snapshot once approved.
- R13. The In review queue appears in Inbox for whoever may approve the brand's project, with checkboxes for bulk approval.
- R14. Dragging a publication on the calendar keeps its time of day. Dragging an approved publication sends it back to draft (KD5).

**Ideas and rubric balance**
- R15. An idea has: brand, rubric, topic, short description, source URL, priority, proposed_by (person or agent), and status (new, taken, dropped).
- R16. "Make a publication" from an idea creates a publication in `idea` or `draft`, linked to the idea, and marks the idea taken.
- R17. The rubric balance takes a brand and a period and compares each rubric's share of published plus planned publications with its target. A rubric drifts when its share differs from the target by more than 10 percentage points (a workspace setting).

**Media library**
- R18. An asset has: brand, type (cover, banner, card, screenshot, video, other), networks, size preset or width × height, tags, status (draft, approved, in use, archived), "used at" (free text, for example "X @romirom11 banner"), and versions. Each version is an attachment with a comment and an optional rejection reason.
- R19. A publication attaches assets from the library, pinned to a version. Attaching an asset in `draft` warns.

**CRM**
- R20. A comment or reply can be linked to a lead, contact or company (KD10). The lead and contact cards list their social touches.
- R21. Recording a lead's reply (`log_lead_reply`) creates a completed sales activity and optionally a follow-up activity or task.

**Digest and automations**
- R23. The tomorrow digest arrives in Inbox at a workspace-set hour, per person, for the brands they can open. It lists each publication with its status, and anything not approved stands out.
- R24. The events from KD11 are added to the event catalogue and the automation triggers.

**MCP**
- R25. Brands: `list_brands`, `get_brand` (the full card, rubrics with targets, accounts), `create_brand`, `update_brand`, `delete_brand`, `add_brand_account`, `update_brand_account`, `set_rubrics`, and the networks (`list_networks`, `create_network`, `update_network`), each a direct write (KD8, revised).
- R26. Publications: `list_content` (period, brand, account, status, rubric, assignee), `get_content` (with the snapshot when approved), `create_content`, `update_content` (text, parts, media, blocker, status up to `in_review`), `submit_for_review`, `mark_published` (URL + snapshot hash), `add_content_media`. Writes return the KD9 warnings. There was no approve tool until KD6 was revised; now `approve_content` and `return_content` record a person's decision. `upsert_content` with an `external_key` follows the contract of `upsert_task` (no duplicates on re-run, hand edits refused without `force`), for the migration and repeated generation runs.
- R27. Ideas: `list_ideas`, `create_idea`, `idea_to_content`, `get_rubric_balance`.
- R28. Media: `upload_asset`, `list_assets`, `attach_asset_to_content`.
- R29. CRM: `link_content_to_lead`, `list_lead_touches`, `log_lead_reply`. `create_lead` already exists.

### Acceptance Examples

- An agent drafts a five-part X thread for Ordi, and part 3 has 291 characters and an em dash. `create_content` saves it and returns two warnings. The agent fixes them and submits.
- Roman selects three publications in the Inbox queue and approves them in bulk. One was edited by an agent a minute earlier, so the response says so and leaves it in review. The other two are approved with snapshots.
- The publisher agent calls `mark_published` with a stale hash after the Lead tweaked an approved post. The call is refused: the post went back to draft and needs approval again.
- An agent token calls the review route directly and gets 403.
- An agent calls `update_brand` to add "AgentPass" to the banned list. The card changes at once, and the brand's trail names the agent (KD8, revised; before the revision the call waited in Inbox for Roman's approval).
- Solovei's rubric balance for December shows analytics at 55% against a target of 40%, highlighted.
- A comment from Roman's personal LinkedIn under a prospect's post is linked to their lead, and the lead card shows it.

### Success Criteria

The Lead migrates the whole current plan through MCP, the team stops using the spreadsheet, and for one month every published post matches its approved snapshot.

### Scope Boundaries

- Out:
  - metrics after publishing;
  - auto-publishing and network OAuth;
  - a public approval link;
  - image editing or resizing in ordi (presets only describe sizes);
  - migrating PR #39 task calendars.
- Later candidates: metrics (manual first, then from APIs); auto-publishing; recurring publication slots.

---

## Planning Contract

### Key Technical Decisions

- Domain folder `apps/api/src/domains/content/`; schema in `packages/db/src/schema/content.ts`. Each unit adds one additive migration.
- Tables:
  - `content_brands`;
  - `content_brand_facts`;
  - `content_networks`;
  - `content_accounts`;
  - `content_rubrics`;
  - `content_items`;
  - `content_item_parts` (item_id, position, body);
  - `content_item_versions`;
  - `content_item_approvals` (item_id, approver_id, snapshot JSONB, snapshot_hash, item_version, created_at; the latest row is the live snapshot);
  - `content_item_comments` (kind: comment or review);
  - `content_item_sources`;
  - `content_ideas`;
  - `content_assets`;
  - `content_asset_versions` (attachment_id, comment, rejected_reason);
  - `content_item_assets` (item_id, asset_version_id, position);
  - `sales_activities.content_item_id` (nullable, U7).
- One access helper, `assertContent(actor, kind, id, minRole)`, resolves brand → project, applies project access and the guest status rule (KD3), and is used by every read path: lists, cards, calendar, search, file access (`apps/api/src/core/file-access.ts` gains `content_asset` and `content_item` resolvers), notifications and MCP.
- The review routes `POST /content/items/:id/approve`, `/return` and `/content/items/approve-bulk` reject API tokens and agent actors, the same way proposal decisions do.
- The text checks live in one pure function in `@ordi/shared` (`checkContentText(parts, network, brand) → warnings[]`), which the web editor and the API share.
- The snapshot hash is the SHA-256 of a canonical JSON of the parts, asset version ids, account id and `publish_at`.

### Risks and Mitigations

- **Leaking across projects** through media, search, notifications or MCP. One helper, plus a test matrix with two projects, a guest in exactly one of them, and every status, run against every read path.
- **Approval racing an edit.** Approvals carry the version the person saw. An edit after approval resets the status in the same transaction that bumps the version.
- **The scope is large.** The units ship one at a time, and U1-U4 alone are enough to migrate (see Sequencing).

### Sequencing

U1 → U2 → (U3 ∥ U4) → U5 → U6 → U7 → U8. **U1-U4 are the migration point:** brands, publications, approval, calendar and MCP. The Lead can move the plan then. U5-U8 add ideas, media, CRM and the digest without blocking the move.

## Implementation Units

### U1. Brands, networks, accounts and rubrics
Schema, API, Settings → Content (networks), a Brands page with the brand card editor, the `get_brand`/`list_brands` MCP tools, `update_brand` behind proposals, and the access helper with its matrix tests.

### U2. Publications and approval
Items, parts, versions, sources, comments, transitions, the approve/return/bulk routes (session-only), snapshots, `mark_published`, the shared text checks, activity, events, and tests for the token refusal, stale hash, bulk partial result and guest visibility.

### U3. Web: Content section
Calendar (week and month, brand colours), the day list with full text, filters and saved views, the card panel with part editors, counters, warnings, history, snapshot and comments, drag to reschedule, the Inbox review queue with bulk approval. `pnpm check:query-shapes`; Playwright: draft → submit → bulk approve.

### U4. MCP for publications
The R26 tools with titles and kinds in `packages/shared/src/mcp-tools.ts`; annotation tests; eval cases: "draft a thread, fix the warnings, submit" and "publish only the approved snapshot", plus a control case. The migration runbook for the Lead.

### U5. Idea bank and rubric balance
Ideas, idea → publication, the balance endpoint and its UI widget, the R27 tools.

### U6. Media library
Assets, versions, presets, the library page, attaching from the library on the card, the R28 tools.

### U7. CRM touches
`sales_activities.content_item_id`, linking, touches on the lead and contact cards, `log_lead_reply`, the R29 tools, and the LinkedIn-profile and priority custom fields as seed data.

### U8. Digest, automation events and documentation
The tomorrow digest, the content events in automations, a PRD section, `docs/features.md`, and a team guide.

## Verification Contract

- API tests against a throwaway Postgres (AGENTS.md "How to verify") for U1, U2 and U5-U8. `pnpm --filter @ordi/mcp test` and the eval run for U4. Typecheck for every touched package.
- The access matrix passes for every read path. No route or MCP tool can approve with a token.

## Definition of Done

U1-U8 merged. The Lead has migrated the plan through MCP. An agent cannot approve, and cannot mark published anything other than the approved snapshot. Brand cards change only through a person. The PRD and the features register describe the module.
