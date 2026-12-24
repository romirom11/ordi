---
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: conversation
created_at: 2026-12-24
title: Suggestions – ordi Notices and Proposes
topic: suggestions
type: feature
execution: code
---

# Suggestions: ordi Notices and Proposes - Plan

## Goal Capsule

- **Objective:** ordi notices by itself what has *not* happened (a reply nobody answered, a won deal with no project, hours nobody billed), says it in one card with the evidence and a ready action, and the person decides with one click. Around it: automations that keep quiet when they found nothing, several assistant chats at once, saved skills, and a person who stays responsible for a task an agent does.
- **Product authority:** Extends plan 2026-11-28-001 (assistant, automations, proposals). It keeps that plan's rules on approvals (KD3, KD4) and revises one: R37, every automation run leaves an Inbox item (now only a run with something to say, see U5).
- **Execution profile:** Additive, one PR per unit, in the order below. U5, U6 and U8 do not depend on the engine and may go first.
- **Stop conditions:** Stop before any of these becomes possible:
  - an action runs, or anything reaches a client, without the person's decision;
  - a suggestion names a record its reader cannot open, or shows money to someone without finance access;
  - accepting grants more than the person (or the token they accept with) has;
  - amounts in different currencies are added together;
  - a dismissed suggestion comes back while nothing has changed.
- **Open blockers:** U3 and U4 wait for correct money data: PR #305 on master, and #310 for the reminder.
- **Tail ownership:** Each unit owns its tests, its docs (PRD, `docs/features.md`) and its MCP tools.

---

## Product Contract

### Problem Frame

The owner: agents should be "not just executors, but help". Today ordi acts when asked, on a schedule someone wrote, or when an event fires. An event fires when something happens. What costs a small company money is mostly what does not happen, and nothing in ordi looks for that. An automation could, but the person has to think of it, write it, and then read a text report instead of getting something to press.

### Key Decisions

- **KD1. Detection is plain code.** A check is a database query with thresholds. It costs nothing, gives the same answer twice and works with no AI connected. A model only words things, and only when the person asks for it (a better draft, "why?"), so a morning's suggestions spend nothing.
- **KD2. A suggestion is not a proposal.** A proposal (plan 2026-11-28-001) is an agent's stored call that waits for approval; it is work already asked for. A suggestion is unasked, so it has rules a proposal does not need: a limit, snooze, silence after a dismissal, closing by itself. It has its own table and reuses the proposal's way of running a call as a person.
- **KD3. The action is an ordi MCP tool call.** Accepting runs it through the same catalog and the same short-lived token as an approved proposal, with the person's access. There is no second implementation of any action.
- **KD4. One suggestion, one person.** Each check names who it is for, in order of preference; the engine gives it to the first who is active and may open the record and run the action. Two people never race over the same hint.
- **KD5. A day has three places.** On the first run of a person's working day the three most important open suggestions take the places. What was not picked waits under "More" and competes again tomorrow. Deciding one does not pull in the next, so clearing the list means it is clear.
- **KD6. Seen is enough.** The Inbox number and the launcher's dot count only suggestions the person has not seen. Leaving one undecided is allowed and does not nag.
- **KD7. No bell, no email, no toast.** Suggestions live in Inbox and in the assistant's sidebar. Nothing opens by itself.
- **KD8. A check is one file:** its query, its words in English and Ukrainian, its action and its thresholds. The engine, the card, the settings and the MCP tools know nothing about any particular check.

### Requirements

**The suggestion**

- R1. A suggestion says what was noticed (one line), why it matters with its evidence (one or two short lines: the numbers, dates and links it rests on), and offers one ready action, at most two. It is read in the person's language, resolved when it is read.
- R2. Buttons: the action, named by its verb ("Create the project"); "Edit first" where the action has text or values worth changing; "Later" (tomorrow, in 3 days, next week); "Not needed"; "Don't suggest this kind"; "Discuss" when the assistant is available.
- R3. An action may carry a preview (a draft's text, the lines and total of an invoice), shown in the card before the click.
- R4. After the action the card says what was done and links to the result. A failed action leaves the suggestion open with the reason.
- R5. Before it runs, the fact is checked again. If it is no longer true, nothing runs and the card says it was already taken care of.

**Who sees it**

- R6. A suggestion belongs to one person. On every read their access is checked as it is now: the project, the permissions the check needs, and the module being on. Losing any of them hides it.
- R7. Private projects, finance and HR need no exception: R6 covers them, because a check declares what it reads.
- R8. Agents get none. A person's own token reads and decides them as that person, within the token's scopes.

**Never noise**

- R9. One open suggestion per record and reason, enforced by the database.
- R10. When a check no longer finds the fact, the suggestion closes by itself, snoozed ones too.
- R11. A dismissed suggestion stays silent until its *fingerprint* changes: the check's own statement of what would be news (the lead's latest reply, the deal's stage, the month the hours belong to). Accepting silences the same way.
- R12. At most 3 a day by default; the person sets 1 to 10. The most important come first, at most 2 of one kind among them, so one neglected pipeline does not fill the morning. A suggestion ignored for several days loses weight and gives its place up.
- R13. New places are given out only on the workspace's working days and within the person's hours (09:00 to 18:00 in their time zone by default). What is already shown stays.
- R14. Each check skips ancient history: something untouched for months is a decision, not an oversight.
- R15. A switch per kind for the workspace (Settings) and for the person (Profile), and one for all of them. Off for the workspace wins.

**Where it lives**

- R16. Inbox shows the day's suggestions as its own section, "ordi noticed", and "More" under it, closed.
- R17. The launcher shows a quiet dot for unseen ones; an approval, an answer and a running turn come before it. The sidebar lists them above a new chat.
- R18. "Discuss" opens a new chat about that suggestion: the assistant can read it with its evidence, change its draft and carry out the decision the person tells it.
- R19. MCP: list, read, edit the draft, accept, snooze, dismiss, and the person's and workspace's settings. Under the confirm policy an accept whose action is irreversible waits for the person's approval like any irreversible call.

**The checks**

| Kind | Noticed | For | Action |
|---|---|---|---|
| `deal_won_no_project` | A deal was won and has no project | Deal owner | Create the project from the deal and link it |
| `lead_unanswered` | A lead replied, nobody answered or planned an answer for 2 days | Lead owner | Answer from a draft: copied and recorded as sent; or plan it |
| `sales_stalled` | A lead waits for a reply for 5 days, or a deal has had no activity and no next step for 10 | Owner | Write from a draft, as above; or plan the next step |
| `task_stuck_in_review` | A task is in a review status for 3 working days | Reporter | Its pull request is merged: mark it done. Otherwise ask the assignee in a comment with a draft |
| `task_due_not_started` | Due tomorrow (the next working day) and not started | Assignee | Start it, or move the deadline |
| `content_due_not_approved` | A publication goes out tomorrow and is not approved | The approver if it is in review, else its author | Approve, with the text shown; or send to review |
| `content_empty_week` | A brand that has been publishing has nothing next week | Brand's manager | Make a publication from the best free idea, or open the plan |
| `hours_not_invoiced` | Billable hours of a finished month, or 14 days old, on no invoice | Finance | Create the draft invoice, with its lines, rate and total shown |
| `invoice_overdue` | An invoice is past due and no reminder goes out by itself | Finance | Send the drafted reminder, with its text shown |

**Automations (U5)**

- R20. A run reports whether it found anything. A run that found nothing leaves no Inbox item by default; its log keeps it. A failure, a question and a waiting approval always show.
- R21. An automation whose owner wants every report, such as a weekly summary, keeps that choice. Existing automations keep the setting they have.

**Chats, skills, delegation (U6 to U8)**

- R22. Several chats run at once. Each shows working, new answer or needs you, in the list and in the sidebar's header. Titles and messages are searchable.
- R23. A skill is a named instruction made from a good chat or by hand, private or shared with the workspace, run again by name from the composer, the command palette or over MCP.
- R24. A skill becomes an automation in one step. A dry run shows what an automation would do and changes nothing: reads run, every write is recorded instead of executed.
- R25. A task given to an agent keeps a responsible person, who sees it among their own tasks.

### Acceptance Examples

- **AE1.** Given a deal won an hour ago with no project, its owner finds "Deal won, no project yet: Acme website, 12 000 EUR" in Inbox, presses "Create the project", and the project exists, linked to the deal and the company, created by them.
- **AE2.** Given the same card, when a colleague creates and links the project by hand, the card is gone at the next look, without a click.
- **AE3.** Given ten possible suggestions on the first morning, the person sees three of at least two kinds and "7 more" closed under them. The next day the undecided ones compete with new ones.
- **AE4.** Given a dismissed "lead unanswered", it does not return tomorrow. When the lead writes again and nobody answers for 2 days, it does.
- **AE5.** Given a member without finance access, no hours or invoice suggestion exists for them in Inbox, over MCP or in a count. If the holder of one loses finance access, it disappears for them.
- **AE6.** Given 18 hours at 50 USD and 6 hours at 40 EUR for one client, there are two suggestions, each with its own draft and total.
- **AE7.** Given Saturday, or 21:00, no new suggestion appears.
- **AE8.** Given the assistant asked to "accept the reminder", the email waits for the person's approval and is not sent.
- **AE9.** Given no Claude credential, everything above except "Discuss" and drafting with AI works.

### Scope Boundaries

**Deferred:** learning thresholds from what a person dismisses; digests to email, Slack or Telegram; suggestions from task agents; checks written by users (an automation is that); scope creep and project health (stage 5, on this engine).

**Outside:** acting without a decision, however sure the check is.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **One table, `suggestions`:** kind, subject (type, id, and a key for a reason finer than the record, such as the currency), user, facts (what the check found, as data), fingerprint, action edits the person saved, score, status (`open`, `snoozed`, `accepted`, `dismissed`, `resolved`), the project and permissions a read checks, shown/seen/snoozed times, outcome. A partial unique index on (kind, subject key) over open and snoozed rows enforces R9. Settings are a `jsonb` on `users` and on `workspace_settings`.
- KTD2. **Facts are stored, words are not.** `describe(facts, locale)` in the check's file writes the title, the reasons, the action's label and its preview. Changing a language or a wording needs no migration, and MCP and the web read the same text.
- KTD3. **A pass is set-based and idempotent.** `find({ now, subjectIds? })` returns every current match. The engine inserts new ones, refreshes the facts of open ones, resolves the rest and applies fingerprints of decided ones, per check, in one transaction under an advisory lock. It runs hourly and, for the event types a check names, shortly after the event, coalesced. A check that throws is logged and skips its own pass only: a failed query must not read as "nothing found" and close everything.
- KTD4. **Places are given by a separate step** (hourly, and after an event pass), per person, from stored rows: day, hours, limit, score, at most 2 per kind.
- KTD5. **Running as a person is extracted from `proposals.ts`** into one module used by both, taking the permissions to grant from the caller: for a suggestion, those of the request's actor, so a narrow token cannot widen itself. A read-only token cannot accept.
- KTD6. **Accept locks the row, checks the fact, marks it accepted, then runs the call.** Two clicks run it once. An outcome lost with the process is reported as unknown, as for proposals, and never retried by itself.
- KTD7. **Edit first is generic:** an action declares its editable fields (key, kind: text, long text, date; label). The API refuses any other key. The form, the MCP tool and the assistant use the same declaration.
- KTD8. **The kinds and their labels come from the API** (`GET /suggestions/kinds`), so a new check needs no change in the web app or MCP.

### Implementation Units

| Unit | What ships | Depends on |
|---|---|---|
| U1 | Engine, table, settings, Inbox section, launcher and sidebar, MCP tools, and the first check, `deal_won_no_project` | – |
| U2 | The sales, task and content checks | U1 |
| U3 | `hours_not_invoiced`: the invoice preview without writing one, the draft in one click | U1, #305 |
| U4 | `invoice_overdue`: a reminder a person writes and sends, also as an MCP tool | U1, #310 |
| U5 | Automations: no report when nothing was found, with an eval case and its control | – |
| U6 | Several chats at once with their states, and search | – |
| U7 | Skills, a skill turned into an automation, and the dry run | U5, U6 |
| U8 | The responsible person on an agent's task | – |

### Verification

- Engine tests on a throwaway Postgres: dedupe, resolve, fingerprint after dismissal and accept, places by day, hours, limit and kind, access lost after creation, narrow and read-only tokens, two accepts at once, a throwing check closing nothing.
- Per check: finds it, does not find it just under the threshold, closes when the fact changes, skips a private project's outsider.
- Model-facing text follows AGENTS.md: an eval case and a control for each change in behaviour, `annotations.test.ts` for tools.
- In a browser with seeded, realistic data, at desktop and phone width, light and dark: a first morning with ten possible suggestions.
