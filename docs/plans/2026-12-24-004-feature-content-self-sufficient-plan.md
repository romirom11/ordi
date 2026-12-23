---
artifact_contract: ce-unified-plan/v1
artifact_readiness: implementation-ready
product_contract_source: conversation
created_at: 2026-12-24
title: A Self-sufficient Content Module
topic: content-self-sufficient
type: feature
execution: code
---

# A Self-sufficient Content Module - Plan

## Goal Capsule

- **Objective:** One person with a brand can write a post, get it approved and get it out, inside ordi, without an external agent. The middle of the module stays as it is: brand cards, rubrics, the calendar, text versions, and approval that freezes a snapshot with its hash (plan 2026-11-30-001). This plan rebuilds the two ends: how a post starts, and how it leaves.
- **Product authority:** Extends plan 2026-11-30-001 and revises three of its decisions: KD1 (planning only) for Telegram, KD4 (cross-posting is a manual duplicate) and the scope line that left out a public approval link.
- **Execution profile:** Additive, one PR per unit, in the order below. Each unit is useful without the ones after it.
- **Stop conditions:** Stop before any of these becomes possible:
  - something goes out, or is marked published, that differs from the snapshot a person approved;
  - a publication is posted twice because ordi retried;
  - text the person wrote is replaced by a suggestion they did not accept;
  - a client link shows a draft, an idea, the brand card or another client's post;
  - a bot token leaves the API, in an answer, a log or an error.
- **Open blockers:** None.
- **Tail ownership:** Each unit owns its tests, its docs (PRD §12a, `docs/features.md`, `docs/content-smm-process.md`) and its MCP tools.

---

## Product Contract

### Problem Frame

The owner: "It isn't self-sufficient, it only works paired with an external agent, and the flow is not convenient."

- A new publication opens on seven fields before the text.
- The editor has no help with the text; help lives in an agent connected from outside.
- One publication is one account, so a second network means duplicating by hand and losing the link between the two.
- A new brand needs a project, an account, a rubric and a date before anything can go to review, each set up on its own screen.
- After approval a person opens each publication, copies each part, posts elsewhere, comes back and pastes the link. Nothing says it is time.
- A client can approve only with an account in the workspace.

### Key Decisions

- **KD1. Text first, everything else has a default.** Writing starts in the text field. The account, time and rubric are filled in and shown beside it; the rest is folded. A default is always visible before it is used, never applied silently at approval.
- **KD2. A rubric is required only where the brand has rubrics.** The guided start gives a new brand one general rubric, so the balance keeps working, but a brand without rubrics can still send a post to review.
- **KD3. The editor's AI is a turn of the existing run machinery, not a second stack.** The workspace's Claude credential, the assistant's on/off switch, its permission and its monthly limits apply. A text turn gets no tools: it reads what ordi puts in its prompt (the brand card, the text, the network's limits) and can change nothing. Its answer is a suggestion shown beside the text until a person accepts it.
- **KD4. A person publishing gets a queue, not a hunt.** What is approved and due sits in one list with the approved text to copy, the media to download, the network to open and the field for the link. The reminder comes at the publication's own time.
- **KD5. One post for several networks is a group of publications.** Each account keeps its own publication with its text, limits, status, approval and snapshot. The group is the existing `sibling_of` link. Writing for several accounts at once creates the group; a text is copied to the others only when a person says so.
- **KD6. Auto-publishing sends the snapshot or nothing.** A publisher reads only the approved snapshot, holds the publication still while it sends, and records each message as it goes. A send whose outcome is unknown is never retried by ordi: a person looks at the channel and says which it was. Losing a post is visible and fixable; posting twice is neither.
- **KD7. Connecting an account is the consent to publish on it.** A post that was approved long before the account was connected, or whose time passed while ordi was down, is not sent on its own: it stays in the queue with "Publish now".
- **KD8. A client link proves a link, not a person.** Approving through it is recorded as "via client link", with the name the visitor typed if any, never as a member of the workspace. The link shows only what is in review among the publications it was made for, and expires or is revoked.
- **KD9. Agents can do all of it.** Every write route gets an MCP tool under the same rank checks, as the parity test already requires.

### Requirements

**U1. An easy first post**
- R1. "New publication" opens a composer with the cursor in the text. The account is the one used last, or the first; the time is the next day at the hour the brand last used, or 10:00; the rubric is the brand's furthest below its target, or its first. Type, topic, time zone, assignee, target link, sources, media note and blocker are folded under "More".
- R2. The composer counts characters and shows the brand's checks as the card does. It saves a draft, or saves and sends to review in one step.
- R3. The card shows the text first, then the account and time, then the folded rest with a one-line summary. The fold opens by itself when something in it stops the publication from going to review.
- R4. With no brand yet, the plan offers a guided start: the brand's name, the network and handle, and the project, which is picked when there is one choice and can be created there. It creates the brand, its first account and one general rubric together, then opens the composer.
- R5. A brand without active rubrics can send a publication to review without one.

**U2. AI in the editor**
- R6. Four actions: draft from an idea (or a few words), shorten to the network's limit, rewrite in the brand's tone, adapt to a network.
- R7. The suggestion appears beside the text with a diff and the same checks. Accept puts it in the editor as an unsaved change; dismiss drops it. The person's text is untouched until they accept.
- R8. Without the assistant switched on, a Claude credential or the permission, the actions are absent or say what is missing, and the editor works as before.

**U3. To publish**
- R9. A "To publish" view lists approved publications that are overdue or due today, with what comes next folded: per part copy, media download, a link to the network, the field for the published link.
- R10. At a publication's time its assignee, or its author when nobody is assigned, gets one reminder in the Inbox. None for a publication an agent is assigned to or a connected account sends itself.

**U4. Several networks**
- R11. The composer takes several accounts and creates one publication for each, linked.
- R12. The card shows the group's versions with their statuses, adds one for another account, and copies the text to versions still being written.
- R13. A preview shows how the text and media read on each network, with its "see more" cut.

**U5. Telegram**
- R14. A brand editor connects a bot token and a channel to an account. ordi checks that the bot can post there, stores the token encrypted and never shows it again.
- R15. An approved publication of a connected account is sent at its time and marked published with the message's link. Its state (scheduled, sending, published, failed, unknown) and the error show on the card and in the queue.
- R16. ordi retries only what certainly was not sent. An approval is sent only to the channel that was connected when it was given: connecting the account to another one withdraws the approvals on it.

**U6. Client approval by link**
- R17. A member makes a link for a batch of publications in review, with an expiry, and can revoke it.
- R18. The page, without an account, shows each publication as it will go out, and approves it or returns it with a comment, against the version shown.
- R19. The decision is in the trail and on the approval as "via client link".

### Scope Boundaries

- Out: connectors for LinkedIn, X, Meta or TikTok, analytics, a Postiz integration, images made by AI.

---

## Planning Contract

- U1 needs no migration. `POST /content/brands` takes the brand's first accounts and rubrics in the same transaction; `create_brand` uses it.
- U2 adds a kind to the assistant's conversations, so a text turn is claimed, streamed, limited and counted as a turn, and is left out of the person's conversation list.
- U3 adds a ledger of reminders, claimed before sending, like the digest's.
- U5 adds the account's connection and a delivery per approval, unique, with the messages sent so far. The send holds the publication's row while it claims, and an edit of a publication being sent is refused.
- U6 adds the link, its publications and nullable authors on approvals and review comments.
- Migrations are regenerated on the newest master right before each merge.

## Verification Contract

- API tests on a throwaway Postgres for every unit; the Telegram publisher against a mocked Bot API only.
- Playwright for the paths a person walks, and a look at each screen at desktop and phone width, light and dark.
- Eval cases for a tool whose text changes what an agent decides.

## Definition of Done

U1-U6 merged. A person who opens an empty workspace writes, approves and publishes a post without connecting an agent. The PRD, the features register and the SMM guide describe it.
